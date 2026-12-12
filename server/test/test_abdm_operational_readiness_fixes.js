'use strict';
/**
 * Isolated unit & integration regression suite for:
 * ABDM Operational Readiness Fixes (Issues 1-4):
 *   1. HIP Bridge registration: preserves verified active mappings on failures, recovers legacy devservice 503 via authoritative GET /gateway/v3/bridge-services, syncs types:["HIP","HIU"] -> abdm.hiuId.
 *   2. MongoDB ABHA Indexes: reports exact conflicting index names & timestamps, dry-run/apply/idempotency + duplicate refusal.
 *   3. Redis / Rate Limiting: REDIS_URL auto-wiring for both ABDM & app limiters, shared cluster counting, tenant key isolation, live PING verification (CONNECTED / DISCONNECTED / AUTH_FAILED), password masking, never fake green, single-instance fallback & recovery.
 *   4. Gateway JWKS v3 customFetch headers (REQUEST-ID, TIMESTAMP, X-CM-ID) + M3 fail-closed checks + 9 check scope/checkedAt telemetry.
 */
process.env.NODE_ENV = 'test';
process.env.ABDM_BLOCK_OUTBOUND = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef_op_readiness_test_secret';
process.env.ABDM_TOKEN_ENCRYPTION_KEY =
    process.env.ABDM_TOKEN_ENCRYPTION_KEY || 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
process.env.ABDM_CLIENT_ID = process.env.ABDM_CLIENT_ID || 'SBXID_TEST_BRIDGE';
process.env.ABDM_CLIENT_SECRET = process.env.ABDM_CLIENT_SECRET || 'test_secret_op_readiness_32bytes';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_BRIDGE_URL = 'https://api.medical365.in';
process.env.ABDM_JWKS_URL = 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs';
process.env.ABDM_ALLOW_UNSIGNED_CALLBACKS = 'false';

const assert = require('assert');
const mongoose = require('mongoose');
const crypto = require('crypto');

const abdmConfig = require('../src/modules/abdm/abdm.config');
const abdmClient = require('../src/modules/abdm/abdm.client');
const bridgeService = require('../src/modules/abdm/abdm.bridge.service');
const abdmRedisStore = require('../src/modules/abdm/abdm.redisStore');
const rateLimiter = require('../src/middleware/rateLimiter');
const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmInbox = require('../src/models/abdmInbox.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmScanShareQueue = require('../src/models/abdmScanShareQueue.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');
const { runAuditAndMigration, TARGET_INDEXES } = require('../scripts/migrate-abdm-unique-indexes');

let passed = 0;
let failed = 0;

async function runTest(id, name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL [${id}] ${name}:`, err && err.stack ? err.stack : err);
    }
}

function makeMockHospitalDoc({
    _id = new mongoose.Types.ObjectId(),
    name = 'Pacific Hospital',
    clinicType = 'hospital',
    isActive = true,
    abdm = {},
} = {}) {
    const doc = {
        _id,
        name,
        clinicType,
        isActive,
        abdm: {
            enabled: false,
            registrationStatus: 'NOT_REGISTERED',
            registrationHistory: [],
            ...abdm,
        },
        set(path, value) {
            const parts = String(path).split('.');
            let target = doc;
            for (let i = 0; i < parts.length - 1; i += 1) {
                if (!target[parts[i]] || typeof target[parts[i]] !== 'object') {
                    target[parts[i]] = {};
                }
                target = target[parts[i]];
            }
            target[parts[parts.length - 1]] = value;
        },
        async save() {
            return doc;
        },
        lean() {
            return doc;
        },
    };
    return doc;
}

function stubHospitalModel(storeMap) {
    const origFindById = Hospital.findById;
    const origFindOne = Hospital.findOne;
    const origFind = Hospital.find;

    Hospital.findById = (id) => {
        const doc = storeMap.get(String(id)) || null;
        return {
            select() { return this; },
            lean: async () => (doc ? JSON.parse(JSON.stringify(doc)) : null),
            then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
        };
    };

    Hospital.findOne = (filter = {}) => {
        let match = null;
        for (const doc of storeMap.values()) {
            if (filter._id && filter._id.$ne && String(doc._id) === String(filter._id.$ne)) continue;
            if (filter['abdm.hipId'] instanceof RegExp && (!doc.abdm?.hipId || !filter['abdm.hipId'].test(doc.abdm.hipId))) continue;
            if (filter['abdm.hiuId'] instanceof RegExp && (!doc.abdm?.hiuId || !filter['abdm.hiuId'].test(doc.abdm.hiuId))) continue;
            match = doc;
            break;
        }
        return {
            select() { return this; },
            lean: async () => (match ? JSON.parse(JSON.stringify(match)) : null),
            then: (resolve, reject) => Promise.resolve(match).then(resolve, reject),
        };
    };

    Hospital.find = () => {
        const list = Array.from(storeMap.values());
        return {
            select() { return this; },
            sort() { return this; },
            limit() { return this; },
            lean: async () => JSON.parse(JSON.stringify(list)),
            then: (resolve, reject) => Promise.resolve(list).then(resolve, reject),
        };
    };

    return () => {
        Hospital.findById = origFindById;
        Hospital.findOne = origFindOne;
        Hospital.find = origFind;
    };
}

function stubReadinessModels({ userIndexes = [], clinicIndexes = [] } = {}) {
    const desc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    const origUserColl = Object.getOwnPropertyDescriptor(User, 'collection');
    const origClinicColl = Object.getOwnPropertyDescriptor(ClinicPatient, 'collection');
    const origInboxFindOne = AbdmInbox.findOne;
    const origConsentCount = AbdmConsentAgreement.countDocuments;
    const origShareCount = AbdmScanShareQueue.countDocuments;

    Object.defineProperty(User, 'collection', {
        value: { indexes: async () => userIndexes },
        configurable: true,
    });
    Object.defineProperty(ClinicPatient, 'collection', {
        value: { indexes: async () => clinicIndexes },
        configurable: true,
    });
    AbdmInbox.findOne = () => ({ sort() { return this; }, select() { return this; }, lean: async () => null });
    AbdmConsentAgreement.countDocuments = async () => 0;
    AbdmScanShareQueue.countDocuments = async () => 0;

    return () => {
        if (desc) Object.defineProperty(mongoose.connection, 'readyState', desc);
        if (origUserColl) Object.defineProperty(User, 'collection', origUserColl);
        if (origClinicColl) Object.defineProperty(ClinicPatient, 'collection', origClinicColl);
        AbdmInbox.findOne = origInboxFindOne;
        AbdmConsentAgreement.countDocuments = origConsentCount;
        AbdmScanShareQueue.countDocuments = origShareCount;
    };
}

function makeInMemoryRedis() {
    const kv = new Map();
    const expiry = new Map();
    let forceError = null;

    const purgeIfExpired = (k) => {
        const exp = expiry.get(k);
        if (exp !== undefined && Date.now() >= exp) {
            kv.delete(k);
            expiry.delete(k);
        }
    };

    const client = {
        status: 'ready',
        setForceError(err) {
            forceError = err;
        },
        async ping() {
            if (forceError) throw forceError;
            return 'PONG';
        },
        async eval(_script, arg2, arg3, arg4) {
            if (forceError) throw forceError;
            const key = arg2 && typeof arg2 === 'object' && Array.isArray(arg2.keys) ? arg2.keys[0] : arg3;
            const winMsStr = arg2 && typeof arg2 === 'object' && Array.isArray(arg2.arguments) ? arg2.arguments[0] : arg4;
            const winMs = Number(winMsStr) || 60000;
            purgeIfExpired(key);
            const hits = (Number(kv.get(key)) || 0) + 1;
            kv.set(key, String(hits));
            if (hits === 1 || !expiry.has(key)) {
                expiry.set(key, Date.now() + winMs);
            }
            const ttl = Math.max(1, expiry.get(key) - Date.now());
            return [hits, ttl];
        },
        async incr(key) {
            if (forceError) throw forceError;
            purgeIfExpired(key);
            const next = (Number(kv.get(key)) || 0) + 1;
            kv.set(key, String(next));
            return next;
        },
        async pttl(key) {
            purgeIfExpired(key);
            const exp = expiry.get(key);
            return exp ? Math.max(1, exp - Date.now()) : -1;
        },
        async pexpire(key, ms) {
            expiry.set(key, Date.now() + Number(ms));
            return 1;
        },
        async decr(key) {
            if (forceError) throw forceError;
            purgeIfExpired(key);
            const next = (Number(kv.get(key)) || 0) - 1;
            kv.set(key, String(next));
            return next;
        },
        async del(...keys) {
            if (forceError) throw forceError;
            let count = 0;
            for (const k of keys) {
                if (kv.delete(k)) count += 1;
                expiry.delete(k);
            }
            return count;
        },
        _dumpKeys: () => Array.from(kv.keys()),
    };

    return client;
}

async function main() {
    console.log('\n================================================================');
    console.log('  ABDM OPERATIONAL READINESS FIXES — ISOLATED VERIFICATION SUITE');
    console.log('================================================================\n');

    const origAddUpdate = abdmClient.addUpdateServices;
    const origGetBridgeServices = abdmClient.getBridgeServices;
    const origAuditCreate = AbdmM3AuditEvent.create;
    AbdmM3AuditEvent.create = async () => ({});

    try {
        // 1. Issue 1: Verified mapping recovery via authoritative GET /gateway/v3/bridge-services when legacy devservice returns 503
        await runTest('OPR-01', 'Legacy devservice 503 recovers cleanly via Gateway v3 /bridge-services & syncs HIU from types:["HIP","HIU"]', async () => {
            const pacificId = new mongoose.Types.ObjectId();
            const pacDoc = makeMockHospitalDoc({
                _id: pacificId,
                name: 'Pacific Hospital',
                abdm: { hipId: 'IN0810041464', enabled: false, registrationStatus: 'FAILED' },
            });
            const restoreHosp = stubHospitalModel(new Map([[String(pacificId), pacDoc]]));
            abdmClient.addUpdateServices = async () => {
                const err = new Error('ABDM PUT call failed: Please make a valid request.');
                err.status = 503;
                throw err;
            };
            abdmClient.getBridgeServices = async () => ({
                status: 200,
                data: {
                    bridge: { id: 'SBXID_TEST_BRIDGE', url: 'https://api.medical365.in', active: true },
                    services: [{ id: 'IN0810041464', name: 'Pacific Hospital', types: ['HIP', 'HIU'], active: true }],
                },
            });

            try {
                const res = await bridgeService.registerHospitalHip(pacificId, { hipId: 'IN0810041464' }, null, { actorName: 'Super Admin' });
                assert.strictEqual(res.success, true);
                assert.strictEqual(res.verifiedViaBridgeServices, true);
                assert.strictEqual(res.registrationStatus, 'REGISTERED');
                assert.strictEqual(res.enabled, true);
                assert.strictEqual(res.hiuId, 'IN0810041464');
                assert.strictEqual(pacDoc.abdm.enabled, true);
                assert.strictEqual(pacDoc.abdm.registrationStatus, 'REGISTERED');
                assert.strictEqual(pacDoc.abdm.hiuId, 'IN0810041464');
            } finally {
                restoreHosp();
            }
        });

        // 2. Issue 1: Existing verified active mapping is NEVER overwritten to FAILED when Gateway & bridge-services both fail
        await runTest('OPR-02', 'Previously verified active HIP mapping is preserved if same-HIP re-registration & lookup both fail', async () => {
            const pacId = new mongoose.Types.ObjectId();
            const prevVerifiedAt = new Date('2026-12-10T10:00:00Z');
            const pacDoc = makeMockHospitalDoc({
                _id: pacId,
                name: 'Pacific Hospital',
                abdm: {
                    hipId: 'IN0810041464',
                    hiuId: 'IN0810041464',
                    enabled: true,
                    registrationStatus: 'REGISTERED',
                    lastVerifiedAt: prevVerifiedAt,
                },
            });
            const restoreHosp = stubHospitalModel(new Map([[String(pacId), pacDoc]]));
            abdmClient.addUpdateServices = async () => {
                const err = new Error('Please make a valid request.');
                err.status = 503;
                throw err;
            };
            abdmClient.getBridgeServices = async () => {
                const err = new Error('Upstream timeout');
                err.status = 504;
                throw err;
            };

            try {
                await assert.rejects(
                    () => bridgeService.registerHospitalHip(pacId, { hipId: 'IN0810041464' }),
                    (err) => err && err.mappingPreserved === true && err.verifiedStatePreserved === true
                );
                assert.strictEqual(pacDoc.abdm.enabled, true, 'Existing active facility must stay enabled=true');
                assert.strictEqual(pacDoc.abdm.registrationStatus, 'REGISTERED', 'Existing REGISTERED status must be preserved');
                assert.strictEqual(new Date(pacDoc.abdm.lastVerifiedAt).getTime(), prevVerifiedAt.getTime());
            } finally {
                restoreHosp();
            }
        });

        // 3. Issue 1: Unlinked facility MUST NOT fake success when not present in bridge-services
        await runTest('OPR-03', 'Unlinked facility HIP ID fails honestly with HFR Portal remediation and never marks REGISTERED', async () => {
            const otherId = new mongoose.Types.ObjectId();
            const otherDoc = makeMockHospitalDoc({ _id: otherId, name: 'Apollo Hospital' });
            const restoreHosp = stubHospitalModel(new Map([[String(otherId), otherDoc]]));
            abdmClient.addUpdateServices = async () => {
                const err = new Error('Please make a valid request.');
                err.status = 503;
                throw err;
            };
            abdmClient.getBridgeServices = async () => ({
                status: 200,
                data: {
                    bridge: { id: 'SBXID_TEST_BRIDGE', url: 'https://api.medical365.in', active: true },
                    services: [{ id: 'IN0810041464', name: 'Pacific Hospital', types: ['HIP', 'HIU'], active: true }],
                },
            });

            try {
                await assert.rejects(
                    () => bridgeService.registerHospitalHip(otherId, { hipId: 'IN9999999999' }),
                    (err) => err && err.mappingPreserved === true && /HFR\/Facility portal/i.test(err.message)
                );
                assert.strictEqual(otherDoc.abdm.hipId, 'IN9999999999');
                assert.strictEqual(otherDoc.abdm.enabled, false);
                assert.strictEqual(otherDoc.abdm.registrationStatus, 'FAILED');
            } finally {
                restoreHosp();
            }
        });

        // 4. Issue 2: MongoDB conflicting index diagnostics & isolated idempotent migration apply
        await runTest('OPR-04', 'MongoDB index readiness surfaces exact conflicting index names & isolated apply migration is idempotent', async () => {
            const compliantUserIndexes = TARGET_INDEXES.User.map((spec) => ({
                name: spec.options.name,
                key: spec.spec || spec.key,
                unique: true,
                partialFilterExpression: spec.options.partialFilterExpression,
            }));
            const compliantClinicIndexes = TARGET_INDEXES.ClinicPatient.map((spec) => ({
                name: spec.options.name,
                key: spec.spec || spec.key,
                unique: true,
                partialFilterExpression: spec.options.partialFilterExpression,
            }));

            let simulatedUserIndexes = [
                { name: '_id_', key: { _id: 1 } },
                { name: 'hospitalId_1_abdm.abhaNumber_1', key: { hospitalId: 1, 'abdm.abhaNumber': 1 }, unique: false, sparse: true },
                { name: 'hospitalId_1_abdm.abhaAddress_1', key: { hospitalId: 1, 'abdm.abhaAddress': 1 }, unique: false, sparse: true },
                ...compliantUserIndexes,
            ];

            const restoreReadiness = stubReadinessModels({
                userIndexes: simulatedUserIndexes,
                clinicIndexes: [{ name: '_id_', key: { _id: 1 } }, ...compliantClinicIndexes],
            });
            try {
                const readiness = await bridgeService.getDbIndexReadiness();
                assert.strictEqual(readiness.checked, true);
                assert.strictEqual(readiness.ready, false);
                assert.strictEqual(readiness.user.conflictingCount, 2);
                assert(readiness.conflictingDetails[0].includes('hospitalId_1_abdm.abhaNumber_1'));
                assert(readiness.conflictingDetails[0].includes('hospitalId_1_abdm.abhaAddress_1'));
                assert(readiness.checkedAt);
            } finally {
                restoreReadiness();
            }

            // Isolated migration apply + idempotency
            const desc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
            const origConnCol = mongoose.connection.collection;
            const origUserFind = User.find;
            const origClinicFind = ClinicPatient.find;
            const dropped = [];
            try {
                Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
                mongoose.connection.collection = (name) => ({
                    indexes: async () => (name === 'users'
                        ? [...simulatedUserIndexes]
                        : [{ name: '_id_', key: { _id: 1 } }, ...compliantClinicIndexes]),
                    countDocuments: async () => 0,
                    aggregate: () => ({ toArray: async () => [] }),
                    dropIndex: async (idxName) => {
                        dropped.push(`${name}.${idxName}`);
                        simulatedUserIndexes = simulatedUserIndexes.filter((idx) => idx.name !== idxName);
                    },
                    createIndex: async (key, opts) => {
                        simulatedUserIndexes.push({
                            name: opts.name,
                            key,
                            unique: Boolean(opts.unique),
                            partialFilterExpression: opts.partialFilterExpression,
                        });
                    },
                });
                User.find = () => ({ select() { return this; }, lean: async () => [] });
                ClinicPatient.find = () => ({ select() { return this; }, lean: async () => [] });

                const dry = await runAuditAndMigration({ apply: false });
                assert.strictEqual(dry.mode, 'DRY_RUN');
                assert.strictEqual(dry.totalConflictingIndexes, 2);
                assert.strictEqual(dry.safeToApplyUniqueIndexes, true);
                assert.strictEqual(dropped.length, 0, 'Dry-run must not drop any index');

                const applied = await runAuditAndMigration({ apply: true });
                assert.strictEqual(applied.mode, 'APPLY');
                assert.strictEqual(applied.actionsTaken.length, 2);
                assert.strictEqual(dropped.length, 2);
                assert(dropped.includes('users.hospitalId_1_abdm.abhaNumber_1'));
                assert(dropped.includes('users.hospitalId_1_abdm.abhaAddress_1'));

                // Second run must be completely idempotent
                const second = await runAuditAndMigration({ apply: true });
                assert.strictEqual(second.totalConflictingIndexes, 0);
                assert.strictEqual(second.actionsTaken.length, 0);
                assert.strictEqual(dropped.length, 2, 'Idempotent second run must perform 0 additional drops');
            } finally {
                if (desc) Object.defineProperty(mongoose.connection, 'readyState', desc);
                mongoose.connection.collection = origConnCol;
                User.find = origUserFind;
                ClinicPatient.find = origClinicFind;
            }
        });

        // 5. Issue 3: Shared Redis Rate Limiting via REDIS_URL auto-wiring + Tenant Isolation + Live Ping + Fallback
        await runTest('OPR-05', 'REDIS_URL auto-wires shared stores across ABDM & app limiters, enforces tenant isolation & safe fallback/ping', async () => {
            const origRedisUrl = process.env.REDIS_URL;
            const origMod = process.env.ABDM_RATE_LIMIT_STORE_MODULE;
            const origMulti = process.env.ABDM_MULTI_INSTANCE;
            const fakeRedis = makeInMemoryRedis();

            try {
                delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;
                process.env.REDIS_URL = 'redis://appuser:supersecretpass@10.20.30.40:6379/0';
                process.env.ABDM_MULTI_INSTANCE = 'false';

                abdmRedisStore.resetClientCache();
                abdmRedisStore.setRedisClientFactory(async () => fakeRedis);

                const cfgVal = rateLimiter.validateAbdmRateLimiterConfig();
                assert.strictEqual(cfgVal.hasSharedStore, true);
                assert.strictEqual(cfgVal.storeSource, 'REDIS_URL');

                // Multi-worker increment sharing
                const worker1Store = abdmRedisStore.createStore('abdm_cluster_test', { windowMs: 60000 });
                const worker2Store = abdmRedisStore.createStore('abdm_cluster_test', { windowMs: 60000 });
                const r1 = await worker1Store.increment('hosp:A:user1');
                const r2 = await worker2Store.increment('hosp:A:user1');
                const rOtherTenant = await worker2Store.increment('hosp:B:user1');
                assert.strictEqual(r1.totalHits, 1);
                assert.strictEqual(r2.totalHits, 2, 'Worker 2 must observe increment from Worker 1 via Redis');
                assert.strictEqual(rOtherTenant.totalHits, 1, 'Tenant B key must be strictly isolated from Tenant A');

                // General app limiter invokes shared Redis store cleanly without ABDM_RATE_LIMIT_STORE_MODULE
                rateLimiter.setAbdmRateLimitStoreFactory(null); // resets cached limiters so REDIS_URL takes effect cleanly
                await new Promise((resolve, reject) => {
                    const req = {
                        ip: '1.2.3.4',
                        originalUrl: '/api/patients',
                        user: { id: 'u1', hospitalId: 'hosp_alpha' },
                        headers: {},
                        app: { get: () => false },
                    };
                    const res = { setHeader: () => {}, status: () => res, json: () => res };
                    rateLimiter.generalLimiter(req, res, (err) => (err ? reject(err) : resolve()));
                });
                assert(fakeRedis._dumpKeys().some((k) => k.includes('app_general:hosp:hosp_alpha:u1')));

                // Live PING Connected
                const pingOk = await abdmRedisStore.verifyRedisConnectivity({ force: true });
                assert.strictEqual(pingOk.connected, true);
                assert.strictEqual(pingOk.status, 'CONNECTED');
                assert.strictEqual(pingOk.pingResult, 'PONG');
                assert.strictEqual(pingOk.target, 'redis://10.20.30.40:6379');
                assert(!JSON.stringify(pingOk).includes('supersecretpass'), 'Password must never appear in health status');

                // Simulate Redis unreachable -> readiness MUST be FAIL (never fake green), and single-instance fallback succeeds gracefully
                fakeRedis.setForceError(new Error('connect ECONNREFUSED redis://appuser:supersecretpass@10.20.30.40:6379'));
                const pingFail = await abdmRedisStore.verifyRedisConnectivity({ force: true });
                assert.strictEqual(pingFail.connected, false);
                assert.strictEqual(pingFail.status, 'DISCONNECTED');
                assert(!pingFail.reason.includes('supersecretpass'), 'Error reason must mask Redis credentials');

                const restoreReadiness = stubReadinessModels();
                try {
                    const readiness = await bridgeService.getOperationalReadiness();
                    assert.strictEqual(readiness.checks.redisRateLimit.status, 'FAIL', 'Unreachable Redis must FAIL, never fake green');
                    assert.strictEqual(readiness.checks.redisRateLimit.ready, false);
                    assert.strictEqual(readiness.redisReadiness.connected, false);
                } finally {
                    restoreReadiness();
                }

                // Graceful fallback on single instance
                const fb1 = await worker1Store.increment('fallback_key');
                const fb2 = await worker2Store.increment('fallback_key');
                assert.strictEqual(fb1.totalHits, 1);
                assert.strictEqual(abdmRedisStore.getRedisHealthStatus().fallbackActive, true);
                assert.strictEqual(fb2.totalHits, 1); // worker2 maintains its own bounded fallback memory while Redis down

                // WRONGPASS Auth Failure classification
                fakeRedis.setForceError(new Error('WRONGPASS invalid username-password pair'));
                const pingAuthFail = await abdmRedisStore.verifyRedisConnectivity({ force: true });
                assert.strictEqual(pingAuthFail.connected, false);
                assert.strictEqual(pingAuthFail.status, 'AUTH_FAILED');

                // Auto-recovery on reconnect
                fakeRedis.setForceError(null);
                const pingRecovered = await abdmRedisStore.verifyRedisConnectivity({ force: true });
                assert.strictEqual(pingRecovered.connected, true);
                assert.strictEqual(pingRecovered.fallbackActive, false);
            } finally {
                abdmRedisStore.setRedisClientFactory(null);
                abdmRedisStore.resetClientCache();
                if (origRedisUrl === undefined) delete process.env.REDIS_URL;
                else process.env.REDIS_URL = origRedisUrl;
                if (origMod === undefined) delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;
                else process.env.ABDM_RATE_LIMIT_STORE_MODULE = origMod;
                if (origMulti === undefined) delete process.env.ABDM_MULTI_INSTANCE;
                else process.env.ABDM_MULTI_INSTANCE = origMulti;
                rateLimiter.setAbdmRateLimitStoreFactory(null);
            }
        });

        // 6. Issue 4 + Gateway v3 /certs JWKS customFetch header verification (offline ephemeral JWK + fetch stub)
        await runTest('OPR-06', 'Gateway JWKS v3 customFetch sends REQUEST-ID, TIMESTAMP, X-CM-ID & cryptographically verifies RS256 callback JWT', async () => {
            const jose = await import('jose');
            const { publicKey, privateKey } = await jose.generateKeyPair('RS256');
            const jwk = await jose.exportJWK(publicKey);
            jwk.kid = 'op-readiness-test-kid-1';
            jwk.alg = 'RS256';
            jwk.use = 'sig';

            const signedJwt = await new jose.SignJWT({
                sub: 'gw-test-sub',
                azp: 'SBXID_TEST_BRIDGE',
                clientId: 'SBXID_TEST_BRIDGE',
            })
                .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
                .setIssuedAt()
                .setIssuer('https://dev.abdm.gov.in/auth/realms/central-registry')
                .setExpirationTime('5m')
                .sign(privateKey);

            const origFetch = globalThis.fetch;
            const origIss = process.env.ABDM_JWT_ISSUER;
            const capturedHeaders = [];

            // Temporarily allow localhost/mock token helper without real network calls
            const origGetToken = abdmClient.getGatewayToken;
            abdmClient.getGatewayToken = async () => 'ephemeral-gateway-session-token';
            process.env.ABDM_BLOCK_OUTBOUND = 'false';
            process.env.ABDM_JWT_ISSUER = 'https://dev.abdm.gov.in/auth/realms/central-registry';

            globalThis.fetch = async (url, init = {}) => {
                const h = init.headers ? new Headers(init.headers) : new Headers();
                const hdrObj = {
                    url: String(url),
                    requestId: h.get('REQUEST-ID'),
                    timestamp: h.get('TIMESTAMP'),
                    xCmId: h.get('X-CM-ID'),
                    auth: h.get('Authorization'),
                };
                capturedHeaders.push(hdrObj);
                // Enforce ABDM Gateway v3 /certs contract! Missing X-CM-ID/REQUEST-ID returns 401 just like Sandbox!
                if (!hdrObj.requestId || !hdrObj.timestamp || !hdrObj.xCmId) {
                    return new Response('', { status: 401 });
                }
                return new Response(JSON.stringify({ keys: [jwk] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            };

            try {
                // Force fresh remote JWKS construction with a cache-busting query param safely inside allowed origin
                const origJwks = abdmConfig.jwksUrl;
                abdmConfig.jwksUrl = `https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs?t=${crypto.randomUUID()}`;
                try {
                    const verified = await abdmCallbacks.verifySignature(signedJwt);
                    assert.strictEqual(verified.payload.sub, 'gw-test-sub');
                    assert.strictEqual(capturedHeaders.length >= 1, true);
                    assert(/^[0-9a-f-]{36}$/i.test(capturedHeaders[0].requestId), 'JWKS fetch must send UUID REQUEST-ID');
                    assert(!Number.isNaN(Date.parse(capturedHeaders[0].timestamp)), 'JWKS fetch must send ISO TIMESTAMP');
                    assert.strictEqual(capturedHeaders[0].xCmId, 'sbx', 'JWKS fetch must send X-CM-ID');

                    // Tampered token MUST fail even against valid JWKS
                    const tampered = `${signedJwt.slice(0, -4)}XXXX`;
                    await assert.rejects(() => abdmCallbacks.verifySignature(tampered));
                } finally {
                    abdmConfig.jwksUrl = origJwks;
                }
            } finally {
                globalThis.fetch = origFetch;
                abdmClient.getGatewayToken = origGetToken;
                process.env.ABDM_BLOCK_OUTBOUND = 'true';
                if (origIss === undefined) delete process.env.ABDM_JWT_ISSUER;
                else process.env.ABDM_JWT_ISSUER = origIss;
            }
        });

        // 7. Issue 4 & 9-Checks Telemetry: All 9 checks carry scope + checkedAt + honest M3 fail-closed status
        await runTest('OPR-07', 'All 9 operational readiness checks include scope, checkedAt & honest FAIL/WARN without fake greens', async () => {
            const origM3 = process.env.ABDM_M3_ENABLED;
            const origRedisUrl = process.env.REDIS_URL;
            delete process.env.ABDM_M3_ENABLED;
            delete process.env.REDIS_URL;
            abdmRedisStore.resetClientCache();
            const restoreReadiness = stubReadinessModels();
            const pacDoc = makeMockHospitalDoc({
                name: 'Pacific Hospital',
                abdm: { hipId: 'IN0810041464', hiuId: 'IN0810041464', enabled: true, registrationStatus: 'REGISTERED' },
            });
            try {
                process.env.ABDM_M3_ENABLED = 'false';
                const readinessDisabled = await bridgeService.getOperationalReadiness({ hospitalDoc: pacDoc });
                assert.strictEqual(readinessDisabled.checks.m3Configuration.status, 'FAIL');
                assert.strictEqual(readinessDisabled.checks.m3Configuration.ready, false);

                delete process.env.ABDM_M3_ENABLED;
                const readiness = await bridgeService.getOperationalReadiness({ hospitalDoc: pacDoc });
                assert.strictEqual(readiness.checksList.length, 9);
                for (const chk of readiness.checksList) {
                    assert(chk.key && chk.label && chk.detail, `Check ${chk.key} missing metadata`);
                    assert(['PLATFORM', 'FACILITY', 'PLATFORM / FACILITY'].includes(chk.scope), `Check ${chk.key} missing valid scope: ${chk.scope}`);
                    assert(chk.checkedAt && !Number.isNaN(Date.parse(chk.checkedAt)), `Check ${chk.key} missing checkedAt timestamp`);
                }
                assert(['WARN', 'FAIL'].includes(readiness.checks.m3Configuration.status));
                assert.strictEqual(readiness.checks.m3Configuration.ready, false);
                assert.strictEqual(readiness.checks.redisRateLimit.status, 'WARN');
                assert.strictEqual(readiness.checks.hipRegistration.status, 'PASS');
            } finally {
                restoreReadiness();
                if (origM3 === undefined) delete process.env.ABDM_M3_ENABLED;
                else process.env.ABDM_M3_ENABLED = origM3;
                if (origRedisUrl === undefined) delete process.env.REDIS_URL;
                else process.env.REDIS_URL = origRedisUrl;
            }
        });
    } finally {
        abdmClient.addUpdateServices = origAddUpdate;
        abdmClient.getBridgeServices = origGetBridgeServices;
        AbdmM3AuditEvent.create = origAuditCreate;
    }

    console.log('\n================================================================');
    console.log(`  OPERATIONAL READINESS SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
    console.log('================================================================\n');
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('Fatal test failure:', err);
    process.exit(1);
});
