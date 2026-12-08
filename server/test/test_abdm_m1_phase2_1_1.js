/**
 * Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (Phase 2.1.1)
 * Focused Verification Suite for:
 *   - REG-01: Zero duplicate/throwaway rate-limit store instantiation & single startup validation
 *   - REG-02: Reject OTP resend for FAILED transactions before quota consumption & atomically
 *   - PRE-01: Reject OTP resend for EXPIRED / past-expiresAt transactions before quota consumption & atomically
 *   - Concurrency guarantees across active, FAILED, and EXPIRED transactions
 *
 * Fully isolated: NO live MongoDB Atlas connections, NO live ABDM Sandbox calls, NO .env mutations.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const mongoose = require('mongoose');

const EPHEMERAL_KEY = crypto.randomBytes(32).toString('hex');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_ENTITY_TYPE = 'PRIVATE';
process.env.ABDM_CLIENT_ID = 'test_client_phase2_1_1';
process.env.ABDM_CLIENT_SECRET = 'test_secret_phase2_1_1';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_GATEWAY_BASE = 'https://dev.abdm.gov.in/api/hiecm';
process.env.ABDM_PHR_WEB_BASE = 'https://phrsbx.abdm.gov.in';
process.env.ABDM_BRIDGE_URL = 'https://api.example.invalid';
process.env.ABDM_ALLOW_UNSIGNED_CALLBACKS = 'false';
process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_KEY;

const results = [];

async function runTest(category, name, fn) {
    try {
        await fn();
        results.push({ category, name, passed: true });
        console.log(`  PASS [${category}] ${name}`);
    } catch (err) {
        results.push({ category, name, passed: false, error: err.message });
        console.error(`  FAIL [${category}] ${name}\n       ${err.stack || err.message}`);
    }
}

function createMockAbdmTxnDoc(overrides = {}) {
    const doc = {
        _id: new mongoose.Types.ObjectId(),
        hospitalId: overrides.hospitalId || new mongoose.Types.ObjectId(),
        patientId: overrides.patientId || new mongoose.Types.ObjectId(),
        userId: overrides.userId || null,
        txnId: overrides.txnId || 'txn-test-1',
        flow: overrides.flow || 'ENROL',
        status: overrides.status || 'OTP_SENT',
        resendCount: overrides.resendCount ?? 0,
        lastOtpSentAt: overrides.lastOtpSentAt || new Date(Date.now() - 65000),
        expiresAt: overrides.expiresAt !== undefined ? overrides.expiresAt : new Date(Date.now() + 5 * 60 * 1000),
        saveCalls: 0,
        async save() {
            this.saveCalls += 1;
            return this;
        },
        ...overrides,
    };
    return doc;
}

function createTempStoreFile(dir, filename, mode = 'counter') {
    const filePath = path.join(dir, filename);
    if (mode === 'counter') {
        const logFile = path.join(dir, `${filename}.calls.log`);
        fs.writeFileSync(filePath, `'use strict';
const fs = require('fs');
module.exports = function createStore(prefix) {
    fs.appendFileSync(${JSON.stringify(logFile)}, prefix + '\\n', 'utf8');
    const hits = new Map();
    return {
        async increment(key) {
            const k = prefix + ':' + key;
            const totalHits = (hits.get(k) || 0) + 1;
            hits.set(k, totalHits);
            return { totalHits, resetTime: new Date(Date.now() + 60000) };
        },
        async decrement(key) {
            const k = prefix + ':' + key;
            hits.set(k, Math.max(0, (hits.get(k) || 1) - 1));
        },
        async resetKey(key) {
            hits.delete(prefix + ':' + key);
        },
    };
};
`, 'utf8');
        return { filePath, logFile };
    }
    if (mode === 'invalid-export') {
        fs.writeFileSync(filePath, `'use strict';
module.exports = { invalid: true };
`, 'utf8');
        return { filePath };
    }
    fs.writeFileSync(filePath, `'use strict';
throw new Error('Failed connecting to redis://user:SecretPass123@10.0.0.9:6379/0');
`, 'utf8');
    return { filePath };
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 2.1.1 FOCUSED VERIFICATION');
    console.log('================================================================\n');

    // 0. Syntax verification on modified files
    await runTest('Syntax', 'All Phase 2.1.1 touched files and test file pass node --check', () => {
        const files = [
            '../server.js',
            '../src/middleware/rateLimiter.js',
            '../src/modules/abdm/abdm.config.js',
            '../src/modules/abdm/abha.service.js',
            './test_abdm_m1_phase2_1_1.js',
        ];
        for (const rel of files) {
            const abs = path.resolve(__dirname, rel);
            assert(fs.existsSync(abs), `Missing file: ${abs}`);
            execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
        }
    });

    const rateLimiter = require('../src/middleware/rateLimiter');
    const abdmConfig = require('../src/modules/abdm/abdm.config');
    const abhaService = require('../src/modules/abdm/abha.service');
    const AbdmTxn = require('../src/models/abdmTxn.model');
    const AbdmOtpQuota = require('../src/models/abdmOtpQuota.model');

    // ── REG-01 TESTS ───────────────────────────────────────────────────────────

    await runTest('REG-01', 'Startup validation instantiates 0 stores via factory and 0 throwaway abdm_startup_check stores', () => {
        const origEnv = { ...process.env };
        const factoryCalls = [];
        try {
            rateLimiter.setAbdmRateLimitStoreFactory((prefix) => {
                factoryCalls.push(prefix);
                return {
                    async increment() { return { totalHits: 1, resetTime: new Date(Date.now() + 60000) }; },
                    async decrement() {},
                    async resetKey() {},
                };
            });

            process.env.NODE_ENV = 'production';
            process.env.ABDM_ENV = 'production';
            process.env.ABDM_MULTI_INSTANCE = 'true';
            process.env.ABDM_CLIENT_ID = 'prod_client_id';
            process.env.ABDM_CLIENT_SECRET = 'prod_client_secret';
            process.env.ABDM_JWKS_URL = 'https://abdm.example.org/.well-known/jwks.json';

            const sec = abdmConfig.validateSecurityStartup();
            assert.strictEqual(sec.ok, true);
            assert.strictEqual(sec.rateLimiter.ok, true);
            assert.strictEqual(sec.rateLimiter.hasSharedStore, true);

            const rl = rateLimiter.validateAbdmRateLimiterConfig();
            assert.strictEqual(rl.ok, true);
            assert.strictEqual(factoryCalls.length, 0, `Expected 0 store instantiations during validation, got: ${factoryCalls.join(', ')}`);
            assert(!factoryCalls.includes('abdm_startup_check'), 'Must never create throwaway abdm_startup_check store');
        } finally {
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            for (const k of Object.keys(process.env)) {
                if (origEnv[k] === undefined) delete process.env[k];
                else process.env[k] = origEnv[k];
            }
            Object.assign(process.env, origEnv);
        }
    });

    await runTest('REG-01', 'Fresh module load + validateSecurityStartup creates strictly the 5 live limiter stores and never duplicates', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-reg01-'));
        try {
            const { filePath, logFile } = createTempStoreFile(tmpDir, 'sharedStore.js', 'counter');
            const script = `
                const cfg = require(${JSON.stringify(path.resolve(__dirname, '../src/modules/abdm/abdm.config.js'))});
                const rl = require(${JSON.stringify(path.resolve(__dirname, '../src/middleware/rateLimiter.js'))});
                const sec = cfg.validateSecurityStartup();
                const res = rl.validateAbdmRateLimiterConfig();
                console.log(JSON.stringify({ secOk: sec.ok, rlOk: res.ok, hasSharedStore: res.hasSharedStore }));
            `;
            const proc = spawnSync(process.execPath, ['-e', script], {
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ABDM_ENV: 'production',
                    ABDM_MULTI_INSTANCE: 'true',
                    ABDM_RATE_LIMIT_STORE_MODULE: filePath,
                    ABDM_CLIENT_ID: 'prod_client_id',
                    ABDM_CLIENT_SECRET: 'prod_client_secret',
                    ABDM_X_CM_ID: 'abdm',
                    ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
                    ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
                    ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
                    ABDM_JWKS_URL: 'https://abdm.example.org/.well-known/jwks.json',
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_KEY,
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(proc.status, 0, `Subprocess failed: ${proc.stderr}`);
            const parsed = JSON.parse(proc.stdout.trim().split('\n').pop());
            assert.strictEqual(parsed.secOk, true);
            assert.strictEqual(parsed.rlOk, true);
            assert.strictEqual(parsed.hasSharedStore, true);

            const createdPrefixes = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
            assert.strictEqual(createdPrefixes.length, 5, `Expected strictly 5 live limiter stores, got ${createdPrefixes.length}: ${createdPrefixes.join(', ')}`);
            assert(!createdPrefixes.includes('abdm_startup_check'), 'Must never create abdm_startup_check store');
            assert.strictEqual(new Set(createdPrefixes).size, 5, 'All 5 live limiter store prefixes must be distinct and non-duplicated');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await runTest('REG-01', 'server.js runs validateSecurityStartup + single validateAbdmRateLimiterConfig (no double execution) and passes local startup', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-srv01-'));
        try {
            const { filePath, logFile } = createTempStoreFile(tmpDir, 'sharedStoreSrv.js', 'counter');
            const serverPath = path.resolve(__dirname, '../server.js');
            const rateLimiterPath = path.resolve(__dirname, '../src/middleware/rateLimiter.js');
            const jwtSecret = crypto.randomBytes(32).toString('hex');
            const script = `
                const Module = require('module');
                const path = require('path');
                const http = require('http');
                let validateCount = 0;
                const rl = require(${JSON.stringify(rateLimiterPath)});
                const origValidate = rl.validateAbdmRateLimiterConfig;
                rl.validateAbdmRateLimiterConfig = function wrappedValidate(...args) {
                    validateCount += 1;
                    return origValidate.apply(this, args);
                };
                http.createServer = () => {
                    console.log(JSON.stringify({ validateCount, reachedHttpServer: true }));
                    process.exit(0);
                };
                const origLoad = Module._load;
                Module._load = function(request, parent, isMain) {
                    if (request === './src/app' || (parent && parent.filename === ${JSON.stringify(serverPath)} && request.endsWith('/app'))) {
                        const noop = () => {};
                        noop.use = () => {};
                        noop.set = () => {};
                        return noop;
                    }
                    if (request === './src/db/connection' || (parent && parent.filename === ${JSON.stringify(serverPath)} && request.includes('db/connection'))) {
                        return async () => {};
                    }
                    return origLoad.apply(this, arguments);
                };
                require(${JSON.stringify(serverPath)});
            `;
            const proc = spawnSync(process.execPath, ['-e', script], {
                cwd: path.resolve(__dirname, '../..'),
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ABDM_ENV: 'production',
                    ABDM_MULTI_INSTANCE: 'true',
                    ABDM_RATE_LIMIT_STORE_MODULE: filePath,
                    ABDM_CLIENT_ID: 'prod_client_id',
                    ABDM_CLIENT_SECRET: 'prod_client_secret',
                    ABDM_X_CM_ID: 'abdm',
                    ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
                    ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
                    ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
                    ABDM_JWKS_URL: 'https://abdm.example.org/.well-known/jwks.json',
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_KEY,
                    JWT_SECRET: jwtSecret,
                    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
                    PORT: '0',
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(proc.status, 0, `server.js mocked boot failed: ${proc.stderr}\n${proc.stdout}`);
            const outputLine = proc.stdout.trim().split('\n').filter((l) => l.includes('validateCount')).pop();
            assert(outputLine, `Expected startup telemetry line, got stdout: ${proc.stdout}`);
            const metrics = JSON.parse(outputLine);
            assert.strictEqual(metrics.reachedHttpServer, true);
            assert.strictEqual(metrics.validateCount, 1, `Expected validateAbdmRateLimiterConfig() to run once, ran ${metrics.validateCount} times`);

            const createdPrefixes = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
            assert.strictEqual(createdPrefixes.length, 5, 'server.js boot with shared store must still create only 5 live stores');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await runTest('REG-01', 'Invalid multi-instance prod & broken external store fail closed; local startup passes; resend limiter works', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-fail01-'));
        const origEnv = { ...process.env };
        try {
            // Invalid export module in production multi-instance throws cleanly without creating store
            const invalidExport = createTempStoreFile(tmpDir, 'badExport.js', 'invalid-export');
            process.env.NODE_ENV = 'production';
            process.env.ABDM_MULTI_INSTANCE = 'true';
            process.env.ABDM_RATE_LIMIT_STORE_MODULE = invalidExport.filePath;
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            assert.throws(() => rateLimiter.validateAbdmRateLimiterConfig(), /must export a factory function/i);

            // Credential redaction when loading bad external store module
            const throwingMod = createTempStoreFile(tmpDir, 'throwingStore.js', 'throw');
            process.env.ABDM_RATE_LIMIT_STORE_MODULE = throwingMod.filePath;
            assert.throws(
                () => rateLimiter.validateAbdmRateLimiterConfig(),
                (err) => err.message.includes('redis://***@10.0.0.9') && !err.message.includes('SecretPass123')
            );

            // Subprocess server.js fails closed BEFORE listening without shared store in multi-instance prod
            const serverPath = path.resolve(__dirname, '../server.js');
            const proc = spawnSync(process.execPath, [serverPath], {
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ABDM_ENV: 'production',
                    ABDM_MULTI_INSTANCE: 'true',
                    ABDM_CLIENT_ID: 'prod_client_id',
                    ABDM_CLIENT_SECRET: 'prod_client_secret',
                    ABDM_X_CM_ID: 'abdm',
                    ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
                    ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
                    ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
                    ABDM_JWKS_URL: 'https://abdm.example.org/.well-known/jwks.json',
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_KEY,
                    ABDM_RATE_LIMIT_STORE_MODULE: '',
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(proc.status, 1, `Expected exit 1 on missing shared store in multi-instance prod, got ${proc.status}`);
            assert(proc.stderr.includes('Multi-instance production deployment requires a shared ABDM rate-limit store'), `Unexpected stderr: ${proc.stderr}`);

            // Local/development startup passes cleanly
            process.env.NODE_ENV = 'development';
            process.env.ABDM_ENV = 'sandbox';
            delete process.env.ABDM_MULTI_INSTANCE;
            delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;
            const localSec = abdmConfig.validateSecurityStartup();
            assert.strictEqual(localSec.ok, true);

            // Live abdmOtpResendLimiter functional invocation check
            let nextCalled = false;
            const fakeReq = {
                ip: '127.0.0.1',
                headers: {},
                body: { txnId: 'functional-check-txn' },
                hospital: { _id: new mongoose.Types.ObjectId() },
                app: { get: () => false },
            };
            const fakeRes = {
                setHeader() {},
                getHeader() {},
                status() { return this; },
                json() { return this; },
                send() { return this; },
            };
            await new Promise((resolve, reject) => {
                rateLimiter.abdmOtpResendLimiter(fakeReq, fakeRes, (err) => {
                    if (err) reject(err);
                    else {
                        nextCalled = true;
                        resolve();
                    }
                });
            });
            assert.strictEqual(nextCalled, true, 'abdmOtpResendLimiter middleware should pass first request');
        } finally {
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            for (const k of Object.keys(process.env)) {
                if (origEnv[k] === undefined) delete process.env[k];
                else process.env[k] = origEnv[k];
            }
            Object.assign(process.env, origEnv);
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── REG-02 TESTS ───────────────────────────────────────────────────────────

    await runTest('REG-02', 'FAILED transaction resend rejected with 409 BEFORE quota reservation (quota untouched)', async () => {
        const origFindOne = AbdmTxn.findOne;
        const hospitalId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();
        const txnId = 'txn-failed-precheck';

        try {
            abhaService.clearInMemoryOtpQuota();
            // Seed pre-existing quota of 1 send from initial /start
            const quotaKey = `${String(hospitalId)}::ENROL::patient:${String(patientId)}`;
            abhaService._memoryOtpQuota.set(quotaKey, {
                sendCount: 1,
                lastOtpSentAt: new Date(Date.now() - 65000),
            });

            const failedDoc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId,
                flow: 'ENROL',
                status: 'FAILED',
                lastOtpSentAt: new Date(Date.now() - 65000),
            });

            AbdmTxn.findOne = async () => failedDoc;

            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId }),
                (err) => err.status === 409 && /failed/i.test(err.message)
            );

            // Quota must remain 1 (NOT incremented to 2)
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 1);
            assert.strictEqual(failedDoc.status, 'FAILED');
            assert.strictEqual(failedDoc.resendCount, 0);
        } finally {
            AbdmTxn.findOne = origFindOne;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    await runTest('REG-02', 'Mongo-mode AbdmTxn.findOneAndUpdate filter excludes FAILED & concurrent FAILED flips rollback quota with 409', async () => {
        const origTxnDb = Object.getOwnPropertyDescriptor(AbdmTxn, 'db');
        const origQuotaDb = Object.getOwnPropertyDescriptor(AbdmOtpQuota, 'db');
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnFindOneAndUpdate = AbdmTxn.findOneAndUpdate;
        const origQuotaFindOneAndUpdate = AbdmOtpQuota.findOneAndUpdate;
        const origQuotaUpdateOne = AbdmOtpQuota.updateOne;

        try {
            Object.defineProperty(AbdmTxn, 'db', { value: { readyState: 1 }, configurable: true });
            Object.defineProperty(AbdmOtpQuota, 'db', { value: { readyState: 1 }, configurable: true });

            const hospitalId = new mongoose.Types.ObjectId();
            const patientId = new mongoose.Types.ObjectId();
            const txnId = 'txn-mongo-failed-race';

            let quotaCount = 1;
            let rollbackCalled = 0;
            let capturedFilter = null;
            let findOneCalls = 0;
            const quotaDocId = new mongoose.Types.ObjectId();

            AbdmOtpQuota.findOneAndUpdate = () => ({
                lean: async () => {
                    const prevSnapshot = {
                        _id: quotaDocId,
                        hospitalId,
                        flow: 'ENROL',
                        scopeKey: `patient:${patientId}`,
                        sendCount: quotaCount,
                        lastOtpSentAt: new Date(Date.now() - 65000),
                        windowStartedAt: new Date(Date.now() - 120000),
                        resendLockedUntil: null,
                    };
                    quotaCount += 1;
                    return prevSnapshot;
                },
            });
            AbdmOtpQuota.updateOne = async (filter, update) => {
                if (filter && filter._id && String(filter._id) === String(quotaDocId) && update && update.$set && typeof update.$set.sendCount === 'number') {
                    rollbackCalled += 1;
                    quotaCount = update.$set.sendCount;
                    return { modifiedCount: 1 };
                }
                return { modifiedCount: 0 };
            };

            // First findOne (pre-check): sees OTP_SENT; second findOne (after atomic miss): sees FAILED!
            AbdmTxn.findOne = () => {
                findOneCalls += 1;
                const doc = {
                    _id: new mongoose.Types.ObjectId(),
                    hospitalId,
                    patientId,
                    txnId,
                    flow: 'ENROL',
                    status: findOneCalls === 1 ? 'OTP_SENT' : 'FAILED',
                    resendCount: 0,
                    lastOtpSentAt: new Date(Date.now() - 65000),
                    expiresAt: new Date(Date.now() + 300000),
                };
                return {
                    lean: async () => doc,
                    then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
                };
            };

            AbdmTxn.findOneAndUpdate = async (filter) => {
                capturedFilter = filter;
                return null; // Simulates Mongo rejecting match because concurrent writer marked txn FAILED
            };

            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId }),
                (err) => err.status === 409 && /failed/i.test(err.message)
            );

            assert(capturedFilter && capturedFilter.status && Array.isArray(capturedFilter.status.$nin), 'Atomic filter must check status.$nin');
            assert(capturedFilter.status.$nin.includes('FAILED'), 'Atomic filter status.$nin must exclude FAILED');
            assert.strictEqual(rollbackCalled, 1, 'Quota slot must be rolled back when atomic update misses due to FAILED race');
            assert.strictEqual(quotaCount, 1, 'Quota count must return to 1 after rollback');
        } finally {
            if (origTxnDb) Object.defineProperty(AbdmTxn, 'db', origTxnDb);
            if (origQuotaDb) Object.defineProperty(AbdmOtpQuota, 'db', origQuotaDb);
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.findOneAndUpdate = origTxnFindOneAndUpdate;
            AbdmOtpQuota.findOneAndUpdate = origQuotaFindOneAndUpdate;
            AbdmOtpQuota.updateOne = origQuotaUpdateOne;
        }
    });

    // ── PRE-01 TESTS ───────────────────────────────────────────────────────────

    await runTest('PRE-01', 'EXPIRED and past-expiresAt transactions reject with 410 BEFORE quota reservation & mark past-due EXPIRED', async () => {
        const origFindOne = AbdmTxn.findOne;
        const hospitalId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();

        try {
            abhaService.clearInMemoryOtpQuota();
            const quotaKey = `${String(hospitalId)}::LOGIN::patient:${String(patientId)}`;
            abhaService._memoryOtpQuota.set(quotaKey, {
                sendCount: 1,
                lastOtpSentAt: new Date(Date.now() - 65000),
            });

            // 1. Explicitly EXPIRED status
            const expiredStatusDoc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId: 'txn-status-expired',
                flow: 'LOGIN',
                status: 'EXPIRED',
                lastOtpSentAt: new Date(Date.now() - 65000),
            });
            AbdmTxn.findOne = async () => expiredStatusDoc;

            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId, txnId: 'txn-status-expired', flow: 'LOGIN', patientId }),
                (err) => err.status === 410 && /expired/i.test(err.message)
            );
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 1, 'Quota must remain 1 on EXPIRED status');

            // 2. OTP_SENT with expiresAt <= now
            const pastDueDoc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId: 'txn-past-expiresAt',
                flow: 'LOGIN',
                status: 'OTP_SENT',
                lastOtpSentAt: new Date(Date.now() - 65000),
                expiresAt: new Date(Date.now() - 2000),
            });
            AbdmTxn.findOne = async () => pastDueDoc;

            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId, txnId: 'txn-past-expiresAt', flow: 'LOGIN', patientId }),
                (err) => err.status === 410 && /expired/i.test(err.message)
            );
            assert.strictEqual(pastDueDoc.status, 'EXPIRED', 'Past-due txn must be marked EXPIRED');
            assert.strictEqual(pastDueDoc.saveCalls, 1, 'Past-due txn status change must be saved');
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 1, 'Quota must remain 1 on past-expiresAt');
        } finally {
            AbdmTxn.findOne = origFindOne;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    await runTest('PRE-01', 'Mongo-mode AbdmTxn.findOneAndUpdate filter excludes EXPIRED + past-expiresAt and rolls back quota on expiry race', async () => {
        const origTxnDb = Object.getOwnPropertyDescriptor(AbdmTxn, 'db');
        const origQuotaDb = Object.getOwnPropertyDescriptor(AbdmOtpQuota, 'db');
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnFindOneAndUpdate = AbdmTxn.findOneAndUpdate;
        const origTxnUpdateOne = AbdmTxn.updateOne;
        const origQuotaFindOneAndUpdate = AbdmOtpQuota.findOneAndUpdate;
        const origQuotaUpdateOne = AbdmOtpQuota.updateOne;

        try {
            Object.defineProperty(AbdmTxn, 'db', { value: { readyState: 1 }, configurable: true });
            Object.defineProperty(AbdmOtpQuota, 'db', { value: { readyState: 1 }, configurable: true });

            const hospitalId = new mongoose.Types.ObjectId();
            const patientId = new mongoose.Types.ObjectId();
            const txnId = 'txn-mongo-expired-race';

            let quotaCount = 1;
            let rollbackCalled = 0;
            let capturedFilter = null;
            let findOneCalls = 0;
            let txnMarkedExpired = false;
            const quotaDocId = new mongoose.Types.ObjectId();

            AbdmOtpQuota.findOneAndUpdate = () => ({
                lean: async () => {
                    const prevSnapshot = {
                        _id: quotaDocId,
                        hospitalId,
                        flow: 'ENROL',
                        scopeKey: `patient:${patientId}`,
                        sendCount: quotaCount,
                        lastOtpSentAt: new Date(Date.now() - 65000),
                        windowStartedAt: new Date(Date.now() - 120000),
                        resendLockedUntil: null,
                    };
                    quotaCount += 1;
                    return prevSnapshot;
                },
            });
            AbdmOtpQuota.updateOne = async (filter, update) => {
                if (filter && filter._id && String(filter._id) === String(quotaDocId) && update && update.$set && typeof update.$set.sendCount === 'number') {
                    rollbackCalled += 1;
                    quotaCount = update.$set.sendCount;
                    return { modifiedCount: 1 };
                }
                return { modifiedCount: 0 };
            };
            AbdmTxn.updateOne = async (filter, update) => {
                if (update && update.$set && update.$set.status === 'EXPIRED') txnMarkedExpired = true;
                return { modifiedCount: 1 };
            };

            // First findOne: valid expiresAt in future; second findOne (after atomic miss): expiresAt <= now!
            AbdmTxn.findOne = () => {
                findOneCalls += 1;
                const doc = {
                    _id: new mongoose.Types.ObjectId(),
                    hospitalId,
                    patientId,
                    txnId,
                    flow: 'ENROL',
                    status: 'OTP_SENT',
                    resendCount: 0,
                    lastOtpSentAt: new Date(Date.now() - 65000),
                    expiresAt: findOneCalls === 1 ? new Date(Date.now() + 200) : new Date(Date.now() - 500),
                };
                return {
                    lean: async () => doc,
                    then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
                };
            };

            AbdmTxn.findOneAndUpdate = async (filter) => {
                capturedFilter = filter;
                return null; // Simulates expiresAt <= txNow in atomic query!
            };

            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId }),
                (err) => err.status === 410 && /expired/i.test(err.message)
            );

            assert(capturedFilter.status.$nin.includes('EXPIRED'), 'Atomic filter status.$nin must exclude EXPIRED');
            assert(Array.isArray(capturedFilter.$and), 'Atomic filter must include $and for expiresAt guard');
            const expClause = capturedFilter.$and.find((c) => Array.isArray(c.$or) && c.$or.some((o) => o.expiresAt && o.expiresAt.$gt instanceof Date));
            assert(expClause, 'Atomic filter must enforce { expiresAt: null } OR { expiresAt: { $gt: txNow } }');
            assert.strictEqual(rollbackCalled, 1, 'Quota slot must be rolled back on expiry race');
            assert.strictEqual(quotaCount, 1, 'Quota count must return to 1 after expiry race rollback');
            assert.strictEqual(txnMarkedExpired, true, 'Past-due txn observed after atomic miss must be marked EXPIRED');
        } finally {
            if (origTxnDb) Object.defineProperty(AbdmTxn, 'db', origTxnDb);
            if (origQuotaDb) Object.defineProperty(AbdmOtpQuota, 'db', origQuotaDb);
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.findOneAndUpdate = origTxnFindOneAndUpdate;
            AbdmTxn.updateOne = origTxnUpdateOne;
            AbdmOtpQuota.findOneAndUpdate = origQuotaFindOneAndUpdate;
            AbdmOtpQuota.updateOne = origQuotaUpdateOne;
        }
    });

    // ── CONCURRENCY TESTS ──────────────────────────────────────────────────────

    await runTest('Concurrency', 'Concurrent resends on active txn allow strictly 1 per window and never exceed max 2 resends (3 sends total)', async () => {
        const origFindOne = AbdmTxn.findOne;
        const hospitalId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();
        const txnId = 'txn-concurrent-active';

        try {
            abhaService.clearInMemoryOtpQuota();
            const quotaKey = `${String(hospitalId)}::ENROL::patient:${String(patientId)}`;
            // Initial /start consumed 1 send, aged 65s ago
            abhaService._memoryOtpQuota.set(quotaKey, {
                sendCount: 1,
                lastOtpSentAt: new Date(Date.now() - 65000),
            });

            const doc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId,
                flow: 'ENROL',
                status: 'OTP_SENT',
                resendCount: 0,
                lastOtpSentAt: new Date(Date.now() - 65000),
            });
            AbdmTxn.findOne = async () => doc;

            // Burst 1: 5 concurrent resend attempts
            const burst1 = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId })
                )
            );
            assert.strictEqual(burst1.filter((r) => r.status === 'fulfilled').length, 1);
            assert.strictEqual(burst1.filter((r) => r.status === 'rejected' && r.reason.status === 429).length, 4);
            assert.strictEqual(doc.resendCount, 1);
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 2);

            // Age 65s and Burst 2: 5 concurrent resend attempts -> strictly 1 wins (hits max 2 resends / 3 total sends)
            doc.lastOtpSentAt = new Date(Date.now() - 65000);
            abhaService._memoryOtpQuota.get(quotaKey).lastOtpSentAt = new Date(Date.now() - 65000);

            const burst2 = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId })
                )
            );
            assert.strictEqual(burst2.filter((r) => r.status === 'fulfilled').length, 1);
            assert.strictEqual(burst2.filter((r) => r.status === 'rejected' && r.reason.status === 429).length, 4);
            assert.strictEqual(doc.resendCount, 2);
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 3);

            // Age 65s and Burst 3: quota exhausted -> ALL 5 reject cleanly
            doc.lastOtpSentAt = new Date(Date.now() - 65000);
            abhaService._memoryOtpQuota.get(quotaKey).lastOtpSentAt = new Date(Date.now() - 65000);

            const burst3 = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService.assertAndTrackResend({ hospitalId, txnId, flow: 'ENROL', patientId })
                )
            );
            assert.strictEqual(burst3.filter((r) => r.status === 'fulfilled').length, 0);
            assert.strictEqual(burst3.filter((r) => r.status === 'rejected' && r.reason.status === 429).length, 5);
            assert.strictEqual(doc.resendCount, 2);
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 3);
        } finally {
            AbdmTxn.findOne = origFindOne;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    await runTest('Concurrency', 'Concurrent resends on FAILED (409) and EXPIRED (410) txns reject 100% with 0 quota increment', async () => {
        const origFindOne = AbdmTxn.findOne;
        const hospitalId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();

        try {
            abhaService.clearInMemoryOtpQuota();
            const quotaKey = `${String(hospitalId)}::ENROL::patient:${String(patientId)}`;
            abhaService._memoryOtpQuota.set(quotaKey, {
                sendCount: 1,
                lastOtpSentAt: new Date(Date.now() - 65000),
            });

            // 1. Concurrent FAILED resends
            const failedDoc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId: 'txn-concurrent-failed',
                flow: 'ENROL',
                status: 'FAILED',
            });
            AbdmTxn.findOne = async () => failedDoc;

            const failedRes = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService.assertAndTrackResend({ hospitalId, txnId: 'txn-concurrent-failed', flow: 'ENROL', patientId })
                )
            );
            assert.strictEqual(failedRes.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 5);
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 1);

            // 2. Concurrent EXPIRED (past expiresAt) resends
            const expiredDoc = createMockAbdmTxnDoc({
                hospitalId,
                patientId,
                txnId: 'txn-concurrent-expired',
                flow: 'ENROL',
                status: 'OTP_SENT',
                expiresAt: new Date(Date.now() - 1000),
            });
            AbdmTxn.findOne = async () => expiredDoc;

            const expiredRes = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService.assertAndTrackResend({ hospitalId, txnId: 'txn-concurrent-expired', flow: 'ENROL', patientId })
                )
            );
            assert.strictEqual(expiredRes.filter((r) => r.status === 'rejected' && r.reason.status === 410).length, 5);
            assert.strictEqual(abhaService._memoryOtpQuota.get(quotaKey).sendCount, 1);
            assert.strictEqual(expiredDoc.status, 'EXPIRED');
        } finally {
            AbdmTxn.findOne = origFindOne;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    const passed = results.filter((r) => r.passed).length;
    const failed = results.filter((r) => !r.passed).length;
    console.log('\n----------------------------------------------------------------');
    console.log(`  PHASE 2.1.1 FOCUSED SUMMARY: ${passed} passed, ${failed} failed (Total: ${results.length})`);
    console.log('----------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal test runner error:', err);
    process.exit(1);
});
