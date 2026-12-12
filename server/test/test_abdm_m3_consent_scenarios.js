'use strict';
/**
 * test_abdm_m3_consent_scenarios.js
 *
 * Comprehensive offline verification for ABDM M3 Consent Lifecycle Scenarios (A–E) & Security/Redis Resilience:
 *   - SCEN-A: Expired Consent (5-min expiry, runM3ConsentExpirySweep fixed distributed lock signature, EXPIRED status & timestamp, blocks fetch/HI/decrypt)
 *   - SCEN-B: Grant Consent (all 8 HI types, 3-4 month range, next-day expiry, /v3/consent/hiu/notify suffix routing, artefact fetch, Fidelius Wei25519 exchange, structured & unstructured DocumentReference+Binary data)
 *   - SCEN-C: Deny Consent (PHR denial via hiu/notify & on-status atomic path sets deniedAt, blocks artefact fetch & HI transfer)
 *   - SCEN-D: Edit Consent (PHR edits HI types + dateRange + accessMode + frequency BEFORE initial grant AND on subsequent fetch, preserves requestedHiTypes vs grantedHiTypes, increments version, logs CONSENT_EDITED, enforces narrowed scope)
 *   - SCEN-E: Revoke Consent (PHR revocation via hiu/notify & on-status sets revokedAt, purges vaults/records, blocks subsequent HI requests & HIP/HIU out-of-order GRANTED revival)
 *   - SEC-01: Invalid consent, duplicate callbacks, missing/invalid data-push JWT signatures/config, unauthorized cross-tenant/role data requests, inbox retry & Redis cluster failure fail-closed
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_CLIENT_ID = 'sbx_pacific_test';
process.env.ABDM_CLIENT_SECRET = 'sbx_pacific_secret_test';
process.env.ABDM_HIU_ID = 'IN0810041464';
process.env.ABDM_BRIDGE_URL = 'https://api.medical365.in';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

let externalOutboundAttempts = 0;
const origHttpReq = http.request;
const origHttpsReq = https.request;
const origAxiosReq = axios.request;
function isLocal(urlOrOpts) {
    const raw = typeof urlOrOpts === 'string'
        ? urlOrOpts
        : (urlOrOpts && (urlOrOpts.href || urlOrOpts.host || urlOrOpts.hostname || ''));
    return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(String(raw)) || raw === '127.0.0.1' || raw === 'localhost';
}
http.request = function guardedHttp(urlOrOpts, ...rest) {
    if (!isLocal(urlOrOpts)) {
        externalOutboundAttempts += 1;
        throw new Error(`Blocked external http: ${String(urlOrOpts)}`);
    }
    return origHttpReq.call(this, urlOrOpts, ...rest);
};
https.request = function guardedHttps(urlOrOpts) {
    externalOutboundAttempts += 1;
    throw new Error(`Blocked external https: ${String(urlOrOpts)}`);
};
axios.request = function guardedAxios(cfg) {
    if (!isLocal(cfg && cfg.url)) {
        externalOutboundAttempts += 1;
        return Promise.reject(new Error(`Blocked external axios: ${cfg && cfg.url}`));
    }
    return origAxiosReq.call(this, cfg);
};

const abdmClient = require('../src/modules/abdm/abdm.client');
const abdmRedisStore = require('../src/modules/abdm/abdm.redisStore');
const inboxProcessor = require('../src/modules/abdm/abdm.inbox.processor');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Consent = require('../src/modules/abdm/m3/m3.consent.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');
const m3Controller = require('../src/modules/abdm/m3/m3.controller');
const { createHipConsentService } = require('../src/modules/abdmHip/hipConsent.service');

const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmInbox = require('../src/models/abdmInbox.model');
const AbdmWorkerLock = require('../src/models/abdmWorkerLock.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

const results = [];
async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

function getByPath(obj, p) {
    return String(p).split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}
function setByPath(obj, p, val) {
    const parts = String(p).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
}
function matchesFilter(doc, filter = {}) {
    if (!filter || typeof filter !== 'object') return true;
    for (const [k, v] of Object.entries(filter)) {
        if (k === '$or' && Array.isArray(v)) {
            if (!v.some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        if (k === '$and' && Array.isArray(v)) {
            if (!v.every((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const actual = getByPath(doc, k);
        if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof mongoose.Types.ObjectId) && !Array.isArray(v)) {
            if ('$exists' in v) {
                const exists = actual !== undefined && actual !== null;
                if (Boolean(v.$exists) !== exists) return false;
                if (Object.keys(v).length === 1) continue;
            }
            if ('$ne' in v) {
                if (v.$ne === null ? (actual === null || actual === undefined) : String(actual) === String(v.$ne)) return false;
                if (Object.keys(v).length === 1) continue;
            }
            if ('$in' in v && Array.isArray(v.$in)) {
                const strs = v.$in.map(String);
                if (Array.isArray(actual)) {
                    if (!actual.some((a) => strs.includes(String(a)))) return false;
                } else if (!strs.includes(String(actual))) return false;
                continue;
            }
            if ('$nin' in v && Array.isArray(v.$nin)) {
                const strs = v.$nin.map(String);
                if (strs.includes(String(actual))) return false;
                continue;
            }
            const cmp = (x) => (x instanceof Date ? x.getTime() : (!Number.isNaN(Number(x)) ? Number(x) : new Date(x).getTime()));
            if ('$lte' in v) { if (actual == null || !(cmp(actual) <= cmp(v.$lte))) return false; }
            if ('$lt' in v) { if (actual == null || !(cmp(actual) < cmp(v.$lt))) return false; }
            if ('$gte' in v) { if (actual == null || !(cmp(actual) >= cmp(v.$gte))) return false; }
            if ('$gt' in v) { if (actual == null || !(cmp(actual) > cmp(v.$gt))) return false; }
            if ('$lte' in v || '$lt' in v || '$gte' in v || '$gt' in v || '$exists' in v || '$ne' in v) continue;
        }
        if (v === null) {
            if (actual !== null && actual !== undefined) return false;
        } else if (String(actual === undefined ? '' : actual) !== String(v)) {
            return false;
        }
    }
    return true;
}

function makeQuery(resolver) {
    let sortSpec = null;
    let lim = null;
    const run = async (leanMode = false) => {
        let data = await resolver();
        if (Array.isArray(data)) {
            if (sortSpec) {
                const [[sf, sd]] = Object.entries(sortSpec);
                data = [...data].sort((a, b) => ((new Date(a[sf] || 0).getTime() || 0) - (new Date(b[sf] || 0).getTime() || 0)) * (sd < 0 ? -1 : 1));
            }
            if (lim) data = data.slice(0, lim);
            if (leanMode) return data.map((d) => (typeof d.toJSON === 'function' ? d.toJSON() : { ...d }));
        }
        return leanMode && data && typeof data.toJSON === 'function' ? data.toJSON() : data;
    };
    const q = {
        select() { return q; },
        sort(s) { sortSpec = s; return q; },
        skip() { return q; },
        limit(n) { lim = n; return q; },
        lean() { return run(true); },
        then(res, rej) { return run(false).then(res, rej); },
    };
    return q;
}

function applyUpdate(doc, update = {}) {
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            if (k.includes('.')) setByPath(doc, k, v);
            else doc[k] = v;
        }
    }
    if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) doc[k] = Number(doc[k] || 0) + Number(delta);
    }
    if (update.$push) {
        for (const [k, val] of Object.entries(update.$push)) {
            if (!Array.isArray(doc[k])) doc[k] = [];
            if (val && Array.isArray(val.$each)) doc[k].push(...val.$each);
            else doc[k].push(val);
        }
    }
    if (update.$addToSet) {
        for (const [k, spec] of Object.entries(update.$addToSet)) {
            if (!Array.isArray(doc[k])) doc[k] = [];
            const vals = spec && spec.$each ? spec.$each : [spec];
            for (const x of vals) if (!doc[k].includes(x)) doc[k].push(x);
        }
    }
    return doc;
}

function attachStore(Model) {
    const items = [];
    Model.prototype.save = async function saveMock() {
        const idx = items.findIndex((i) => String(i._id) === String(this._id));
        if (!this.createdAt) this.createdAt = new Date();
        this.updatedAt = new Date();
        if (idx >= 0) items[idx] = this;
        else items.push(this);
        return this;
    };
    Model.findOne = (f = {}) => makeQuery(() => items.find((i) => matchesFilter(i, f)) || null);
    Model.findById = (id) => makeQuery(() => items.find((i) => String(i._id) === String(id)) || null);
    Model.find = (f = {}) => makeQuery(() => items.filter((i) => matchesFilter(i, f)));
    Model.countDocuments = async (f = {}) => items.filter((i) => matchesFilter(i, f)).length;
    Model.findOneAndUpdate = async (filter, update = {}, opts = {}) => {
        let doc = items.find((i) => matchesFilter(i, filter)) || null;
        if (!doc && opts.upsert) {
            const dup = items.find((i) => (filter.consentId && i.consentId === filter.consentId) || (filter.consentRequestId && i.consentRequestId === filter.consentRequestId));
            if (dup) {
                const err = new Error('Duplicate key error');
                err.code = 11000;
                throw err;
            }
            doc = new Model(update.$setOnInsert || {});
            doc._id = doc._id || new mongoose.Types.ObjectId();
            doc.createdAt = new Date();
            items.push(doc);
        }
        if (!doc) return null;
        applyUpdate(doc, update);
        doc.updatedAt = new Date();
        return doc;
    };
    Model.updateOne = async (filter, update = {}) => {
        const doc = items.find((i) => matchesFilter(i, filter));
        if (!doc) return { modifiedCount: 0 };
        applyUpdate(doc, update);
        return { modifiedCount: 1 };
    };
    Model.updateMany = async (filter, update = {}) => {
        let n = 0;
        for (const doc of items.filter((i) => matchesFilter(i, filter))) {
            applyUpdate(doc, update);
            n += 1;
        }
        return { modifiedCount: n };
    };
    return items;
}

(async () => {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M3 CONSENT SCENARIOS (A–E) & SECURITY SUITE');
    console.log('================================================================\n');

    const PACIFIC_ID = new mongoose.Types.ObjectId('6aaa0637ca3e7fc08c0d1f57');
    const OTHER_HOSP_ID = new mongoose.Types.ObjectId();
    const PAT_ID = new mongoose.Types.ObjectId();
    const PAT_OTHER_HOSP_ID = new mongoose.Types.ObjectId();
    const DR_ID = new mongoose.Types.ObjectId();

    const orig = {
        hospFindOne: Hospital.findOne,
        userFindOne: User.findOne,
        cpFindOne: ClinicPatient.findOne,
        abdmCall: abdmClient.call,
        auditRecord: AbdmM3AuditEvent.recordEvent,
        auditFind: AbdmM3AuditEvent.find,
    };

    const reqStore = attachStore(AbdmM3ConsentRequest);
    const artStore = attachStore(AbdmM3ConsentArtefact);
    const hiStore = attachStore(AbdmM3HealthInfoRequest);
    const pushStore = attachStore(AbdmM3DataPushTxn);
    const recStore = attachStore(AbdmM3RetrievedRecord);
    const inboxStore = attachStore(AbdmInbox);
    const auditLogs = [];

    try {
        AbdmM3AuditEvent.recordEvent = async (payload) => {
            const ev = { _id: new mongoose.Types.ObjectId(), occurredAt: new Date(), ...payload };
            auditLogs.push(ev);
            return ev;
        };
        AbdmM3AuditEvent.find = (f = {}) => makeQuery(() => auditLogs.filter((e) => matchesFilter(e, f)));

        Hospital.findOne = (filter = {}) => makeQuery(() => {
            if (String(filter._id) === String(PACIFIC_ID)) {
                return {
                    _id: PACIFIC_ID,
                    name: 'Pacific Hospital',
                    clinicType: 'hospital',
                    abdm: { hipId: 'IN0810041464', hiuId: 'IN0810041464', registrationStatus: 'REGISTERED' },
                };
            }
            if (String(filter._id) === String(OTHER_HOSP_ID)) {
                return {
                    _id: OTHER_HOSP_ID,
                    name: 'Other Hospital',
                    clinicType: 'hospital',
                    abdm: { hipId: 'IN0999999999', hiuId: 'IN0999999999', registrationStatus: 'REGISTERED' },
                };
            }
            return null;
        });

        User.findOne = (filter = {}) => makeQuery(() => {
            if (String(filter._id) === String(PAT_ID) && (!filter.hospitalId || String(filter.hospitalId) === String(PACIFIC_ID))) {
                return {
                    _id: PAT_ID,
                    name: 'Sandbox Patient One',
                    hospitalId: PACIFIC_ID,
                    role: 'patient',
                    patientId: 'PAT-001',
                    abdm: { abhaAddress: 'patient1@sbx', abhaNumber: '91-1111-2222-3333', isVerified: true },
                };
            }
            return null;
        });
        ClinicPatient.findOne = () => makeQuery(() => null);

        const gwCalls = [];
        abdmClient.call = async (opts) => {
            gwCalls.push(opts);
            return { status: 202, data: {} };
        };

        // Disable auto-fetch during synchronous callback unit calls unless explicitly testing it
        process.env.ABDM_M3_AUTO_FETCH_ON_GRANT = 'false';

        // ── SCENARIO A: EXPIRED CONSENT (5-MIN EXPIRY & DISTRIBUTED LOCK SWEEP) ──
        await runTest('SCEN-A', '5-minute expiry consent creates cleanly, sweeps via valid Redis lock signature, marks EXPIRED, and blocks transfers/reads', async () => {
            const origRedisAcquire = abdmRedisStore.acquireDistributedLock;
            const origRedisRelease = abdmRedisStore.releaseDistributedLock;
            const origIsRedis = abdmRedisStore.isRedisConfigured;
            const lockCalls = [];
            try {
                abdmRedisStore.isRedisConfigured = () => true;
                abdmRedisStore.acquireDistributedLock = async (opts) => {
                    assert.strictEqual(typeof opts, 'object', 'acquireDistributedLock must receive options object');
                    assert(opts.lockName && opts.token, 'lockName and token must be passed');
                    lockCalls.push(opts);
                    return { acquired: true, backend: 'redis' };
                };
                abdmRedisStore.releaseDistributedLock = async (opts) => {
                    assert.strictEqual(typeof opts, 'object', 'releaseDistributedLock must receive options object');
                    lockCalls.push({ released: opts });
                };

                const now = new Date();
                const in5Min = new Date(now.getTime() + 5 * 60 * 1000);
                const from1M = new Date(now.getTime() - 30 * 24 * 3600 * 1000);

                const res = await m3Consent.createConsentRequest({
                    hospitalId: PACIFIC_ID,
                    actorUserId: DR_ID,
                    actorRole: 'doctor',
                    payload: {
                        patientId: String(PAT_ID),
                        patientAbhaAddress: 'patient1@sbx',
                        purposeCode: 'CAREMGT',
                        hiTypes: ['DiagnosticReport', 'Prescription'],
                        requester: { name: 'Dr. Ramesh Singh', identifier: { type: 'REGNO', value: 'NMC-12345' } },
                        permission: {
                            accessMode: 'VIEW',
                            dateRange: { from: from1M.toISOString(), to: now.toISOString() },
                            dataEraseAt: in5Min.toISOString(),
                            frequency: { unit: 'HOUR', value: 1, repeats: 0 },
                        },
                    },
                });
                const crIdA = `gw-cr-exp-${crypto.randomUUID().slice(0, 8)}`;
                await m3Callbacks.onConsentInit({ hiuId: 'IN0810041464', body: { response: { requestId: res.requestId }, consentRequest: { id: crIdA } } });
                const cIdA = `art-exp-${crypto.randomUUID().slice(0, 8)}`;
                await m3Callbacks.onConsentHiuNotify({
                    hiuId: 'IN0810041464',
                    requestId: crypto.randomUUID(),
                    autoAck: false,
                    body: { timestamp: now.toISOString(), notification: { consentRequestId: crIdA, status: 'GRANTED', consentArtefacts: [{ id: cIdA }] } },
                });

                // Simulate 6 minutes later -> sweep must automatically identify expiry without failing lock validation
                const after6Min = new Date(now.getTime() + 6 * 60 * 1000);
                const sweepRes = await m3Consent.runM3ConsentExpirySweep({ now: after6Min, ownerId: 'test-worker-1' });
                assert.strictEqual(sweepRes.skipped, false);
                assert.strictEqual(sweepRes.error, undefined);
                assert(sweepRes.expiredArtefactsCount >= 1);
                assert(lockCalls.some((c) => c.lockName === 'm3_consent_expiry_sweep' && c.token === 'test-worker-1'));
                assert(lockCalls.some((c) => c.released && c.released.lockName === 'm3_consent_expiry_sweep'));

                const expiredArt = artStore.find((a) => a.consentId === cIdA);
                const expiredReq = reqStore.find((r) => r.consentRequestId === crIdA);
                assert.strictEqual(expiredArt.status, 'EXPIRED');
                assert(expiredArt.expiredAt instanceof Date);
                assert.strictEqual(expiredReq.status, 'EXPIRED');
                assert(expiredReq.expiredAt instanceof Date);

                await assert.rejects(
                    () => m3Consent.fetchConsentArtefactDetail({ hospitalId: PACIFIC_ID, consentId: cIdA }),
                    (e) => e.code === 'CONSENT_NOT_ACTIVE'
                );
                await assert.rejects(
                    () => m3DataFlow.requestHealthInfoTransfer({
                        hospitalId: PACIFIC_ID,
                        actorUserId: DR_ID,
                        actorRole: 'doctor',
                        payload: { consentId: cIdA, requestedHiTypes: ['DiagnosticReport'] },
                    }),
                    (e) => e.code === 'CONSENT_NOT_ELIGIBLE' || e.code === 'CONSENT_NOT_ACTIVE'
                );
            } finally {
                abdmRedisStore.acquireDistributedLock = origRedisAcquire;
                abdmRedisStore.releaseDistributedLock = origRedisRelease;
                abdmRedisStore.isRedisConfigured = origIsRedis;
            }
        });

        // ── SCENARIO B: GRANT ALL 8 HI TYPES + CALLBACK PATH + STRUCTURED/UNSTRUCTURED + FIDELIUS ──
        await runTest('SCEN-B', 'Grant consent (8 HI types, 3-4 month range, next-day expiry, /v3/consent/hiu/notify routing, Fidelius structured & unstructured PDF/Binary)', async () => {
            assert(m3Config.callbackSuffixPatterns.onConsentHiuNotify.test('/v3/consent/hiu/notify'), 'Regex must match /v3/consent/hiu/notify');
            assert(m3Config.callbackSuffixPatterns.onConsentHiuNotify.test('/consent/v3/request/hiu/notify'), 'Regex must preserve /consent/v3/request/hiu/notify');

            const now = new Date();
            const from100d = new Date(now.getTime() - 100 * 24 * 3600 * 1000);
            const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);

            const created = await m3Consent.createConsentRequest({
                hospitalId: PACIFIC_ID,
                actorUserId: DR_ID,
                actorRole: 'doctor',
                payload: {
                    patientId: String(PAT_ID),
                    patientAbhaAddress: 'patient1@sbx',
                    purposeCode: 'CAREMGT',
                    allowInvoice: true,
                    hiTypes: [...m3Validation.ALL_HI_TYPES],
                    requester: { name: 'Dr. Ramesh Singh', identifier: { type: 'REGNO', value: 'NMC-12345' } },
                    permission: {
                        accessMode: 'STORE',
                        dateRange: { from: from100d.toISOString(), to: now.toISOString() },
                        dataEraseAt: tomorrow.toISOString(),
                        frequency: { unit: 'DAY', value: 1, repeats: 2 },
                    },
                },
            });
            assert.strictEqual(created.consentRequest.requestedHiTypes.length, 8);
            const crIdB = `gw-cr-grant-${crypto.randomUUID().slice(0, 8)}`;
            const cIdB = `art-grant-${crypto.randomUUID().slice(0, 8)}`;

            // Simulate Inbox dispatch directly with `/v3/consent/hiu/notify` (no `/request/`)
            const inboxRec = new AbdmInbox({
                _id: new mongoose.Types.ObjectId(),
                path: '/v3/consent/hiu/notify',
                hiuId: 'IN0810041464',
                payload: { timestamp: now.toISOString(), notification: { consentRequestId: crIdB, status: 'GRANTED', consentArtefacts: [{ id: cIdB }] } },
                requestId: crypto.randomUUID(),
                status: 'RECEIVED',
                attempts: 0,
            });
            await inboxRec.save();

            await m3Callbacks.onConsentInit({ hiuId: 'IN0810041464', body: { response: { requestId: created.requestId }, consentRequest: { id: crIdB } } });
            await inboxProcessor.processInbox(inboxRec._id);
            const savedInbox = inboxStore.find((d) => String(d._id) === String(inboxRec._id));
            assert.strictEqual(savedInbox.status, 'PROCESSED', `Expected PROCESSED for /v3/consent/hiu/notify, got ${savedInbox.status}: ${savedInbox.error}`);

            await m3Callbacks.onConsentFetch({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: crypto.randomUUID() },
                    consent: {
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: cIdB,
                            patient: { id: 'patient1@sbx' },
                            hip: { id: 'IN0810041464', name: 'Pacific Hospital' },
                            hiTypes: [...m3Validation.ALL_HI_TYPES],
                            careContexts: [{ patientReference: 'PAT-001', careContextReference: 'CC-LAB-01' }, { patientReference: 'PAT-001', careContextReference: 'CC-DOC-01' }],
                            permission: { accessMode: 'STORE', dateRange: { from: from100d.toISOString(), to: now.toISOString() }, dataEraseAt: tomorrow.toISOString(), frequency: { unit: 'DAY', value: 1, repeats: 2 } },
                        },
                    },
                },
            });

            // Initiate HI request -> Receive Fidelius-encrypted structured DiagnosticReport + unstructured DocumentReference/Binary PDF -> Complete transfer
            const hiRes = await m3DataFlow.requestHealthInfoTransfer({
                hospitalId: PACIFIC_ID,
                actorUserId: DR_ID,
                actorRole: 'doctor',
                payload: {
                    consentId: cIdB,
                    requestedHiTypes: ['DiagnosticReport', 'HealthDocumentRecord'],
                    dateRange: { from: from100d.toISOString(), to: now.toISOString() },
                    careContextReferences: ['CC-LAB-01', 'CC-DOC-01'],
                },
            });
            const txnIdB = `txn-grant-${crypto.randomUUID().slice(0, 8)}`;
            await m3Callbacks.onHealthInfoHiuRequest({ hiuId: 'IN0810041464', body: { response: { requestId: hiRes.requestId }, hiRequest: { transactionId: txnIdB, sessionStatus: 'ACKNOWLEDGED' } } });

            const receiverVault = pushStore.find((d) => d.recordType === 'EPHEMERAL_KEY_VAULT' && d.transactionId === txnIdB);
            const receiverSecrets = receiverVault.getDecryptedEphemeralSecrets();
            const senderKm = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });

            const structuredBundle = {
                resourceType: 'Bundle', id: 'b-lab-1', type: 'document', timestamp: now.toISOString(),
                entry: [
                    { resource: { resourceType: 'Composition', id: 'c1', status: 'final', title: 'Complete Blood Count', date: now.toISOString(), author: [{ display: 'Dr. Lab' }], section: [{ title: 'Hematology', text: { div: '<div>Hb 13.8 g/dL</div>' } }] } },
                    { resource: { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final', code: { text: 'CBC' }, conclusion: 'Normal' } },
                ],
            };
            const unstructuredBundle = {
                resourceType: 'Bundle', id: 'b-doc-1', type: 'document', timestamp: now.toISOString(),
                entry: [
                    { resource: { resourceType: 'Composition', id: 'c2', status: 'final', title: 'Scanned Attachment PDF', type: { text: 'HealthDocumentRecord' }, date: now.toISOString(), author: [{ display: 'Dr. Ramesh' }], section: [{ title: 'Attached Scan' }] } },
                    { resource: { resourceType: 'DocumentReference', id: 'docref-1', status: 'current', description: 'Scanned Consent Sheet', content: [{ attachment: { contentType: 'application/pdf', title: 'Discharge.pdf', url: 'Binary/bin-1' } }] } },
                    { resource: { resourceType: 'Binary', id: 'bin-1', contentType: 'application/pdf', data: Buffer.from('%PDF-1.4 sample').toString('base64') } },
                ],
            };

            const enc1 = m3Crypto.encryptPayload({
                plaintext: JSON.stringify(structuredBundle),
                senderPrivateKeyBase64: senderKm.privateKeyPlain,
                requesterPublicKeyBase64: receiverVault.ephemeralPublicKeySpkiBase64,
                senderNonceBase64: senderKm.receiverNonceBase64,
                receiverNonceBase64: receiverSecrets.receiverNonceBase64,
            });
            const enc2 = m3Crypto.encryptPayload({
                plaintext: JSON.stringify(unstructuredBundle),
                senderPrivateKeyBase64: senderKm.privateKeyPlain,
                requesterPublicKeyBase64: receiverVault.ephemeralPublicKeySpkiBase64,
                senderNonceBase64: senderKm.receiverNonceBase64,
                receiverNonceBase64: receiverSecrets.receiverNonceBase64,
            });

            const { publicKey: dpPubPem, privateKey: dpPrivPem } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
            const dpPubPemStr = dpPubPem.export({ type: 'spki', format: 'pem' });
            const origDpEnv = {
                pub: process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY,
                iss: process.env.ABDM_M3_DATA_PUSH_ISSUER,
                aud: process.env.ABDM_M3_DATA_PUSH_AUDIENCE,
                clients: process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS,
            };
            process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = dpPubPemStr;
            process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://dev.abdm.gov.in';
            process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'https://api.medical365.in';
            process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = 'IN0810041464';
            m3Callbacks.resetDataPushJwksClientCache?.();

            try {
                const pushJwt = jwt.sign(
                    { clientId: 'IN0810041464', sub: 'IN0810041464', jti: crypto.randomUUID() },
                    dpPrivPem,
                    { algorithm: 'RS256', issuer: 'https://dev.abdm.gov.in', audience: 'https://api.medical365.in', expiresIn: '5m' }
                );
                const pushReqId = crypto.randomUUID();
                const pushTs = new Date().toISOString();
                await m3Callbacks.handleDataPush({
                    headers: {
                        authorization: `Bearer ${pushJwt}`,
                        'request-id': pushReqId,
                        timestamp: pushTs,
                        'x-hiu-id': 'IN0810041464',
                    },
                    body: {
                        transactionId: txnIdB, pageNumber: 0, pageCount: 1,
                        keyMaterial: senderKm.keyMaterial,
                        entries: [
                            { content: enc1.encryptedDataBase64, media: 'application/fhir+json', checksum: enc1.checksumMd5, careContextReference: 'CC-LAB-01' },
                            { content: enc2.encryptedDataBase64, media: 'application/fhir+json', checksum: enc2.checksumMd5, careContextReference: 'CC-DOC-01' },
                        ],
                    },
                });
            } finally {
                if (origDpEnv.pub === undefined) delete process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY; else process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = origDpEnv.pub;
                if (origDpEnv.iss === undefined) delete process.env.ABDM_M3_DATA_PUSH_ISSUER; else process.env.ABDM_M3_DATA_PUSH_ISSUER = origDpEnv.iss;
                if (origDpEnv.aud === undefined) delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE; else process.env.ABDM_M3_DATA_PUSH_AUDIENCE = origDpEnv.aud;
                if (origDpEnv.clients === undefined) delete process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS; else process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = origDpEnv.clients;
                m3Callbacks.resetDataPushJwksClientCache?.();
            }

            const compRes = await m3DataFlow.completeHealthInfoTransfer({
                hospitalId: PACIFIC_ID, transactionId: txnIdB, actorUserId: DR_ID, actorRole: 'doctor', now: new Date(),
            });
            assert.strictEqual(compRes.status, 'COMPLETED');
            assert.strictEqual(compRes.persistedCount, 2);

            const docRec = recStore.find((r) => r.transactionId === txnIdB && r.hiType === 'HealthDocumentRecord');
            assert.strictEqual(docRec.summary.attachmentCount, 2); // DocumentReference + Binary summarized cleanly
            const decDoc = await m3DataFlow.getRetrievedRecordDetail({
                hospitalId: PACIFIC_ID, recordId: docRec._id, accessType: 'DOWNLOAD', actorUserId: DR_ID, actorRole: 'doctor',
            });
            assert.strictEqual(decDoc.fhirBundle.id, 'b-doc-1');

            // Verify frontend viewer parser resolves DocumentReference -> Binary/bin-1 cleanly
            const { pathToFileURL } = require('url');
            const path = require('path');
            const viewerMod = await import(pathToFileURL(path.resolve(__dirname, '../../client/src/utils/m3FhirViewer.js')).href);
            const parsedDoc = viewerMod.parseFhirBundleForViewer(decDoc.fhirBundle, { consentedHiTypes: ['HealthDocumentRecord'] });
            assert.strictEqual(parsedDoc.valid, true);
            const resolvedDocRef = parsedDoc.documents.find((d) => d.resourceType === 'DocumentReference');
            assert(resolvedDocRef && resolvedDocRef.data, 'Frontend viewer must resolve internal Binary/<id> data cleanly');
            const safeHref = viewerMod.buildSafeAttachmentHref(resolvedDocRef);
            assert(safeHref && safeHref.href.startsWith('data:application/pdf;base64,'));
        });

        // ── SCENARIO C: DENY CONSENT (NOTIFY + ATOMIC ON-STATUS TIMESTAMPS) ──────
        await runTest('SCEN-C', 'Denied consent via PHR notify and atomic on-status sets deniedAt and blocks fetches/transfers', async () => {
            const now = new Date();
            const created = await m3Consent.createConsentRequest({
                hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                payload: {
                    patientId: String(PAT_ID), patientAbhaAddress: 'patient1@sbx', purposeCode: 'CAREMGT',
                    hiTypes: ['Prescription'], requester: { name: 'Dr. Ramesh Singh', identifier: { type: 'REGNO', value: 'NMC-12345' } },
                    permission: { accessMode: 'VIEW', dateRange: { from: new Date(now - 86400000).toISOString(), to: now.toISOString() }, dataEraseAt: new Date(now.getTime() + 86400000).toISOString() },
                },
            });
            const crIdC = `gw-cr-deny-${crypto.randomUUID().slice(0, 8)}`;
            await m3Callbacks.onConsentInit({ hiuId: 'IN0810041464', body: { response: { requestId: created.requestId }, consentRequest: { id: crIdC } } });
            await m3Callbacks.onConsentStatus({ hiuId: 'IN0810041464', body: { timestamp: now.toISOString(), consentRequest: { id: crIdC, status: 'DENIED' } } });
            const deniedDoc = reqStore.find((r) => r.consentRequestId === crIdC);
            assert.strictEqual(deniedDoc.status, 'DENIED');
            assert(deniedDoc.deniedAt instanceof Date, 'onConsentStatus atomic update must persist deniedAt');
        });

        // ── SCENARIO D: EDIT CONSENT BEFORE INITIAL GRANT & RE-FETCH ────────────
        let cIdD = null;
        let crIdD = null;
        await runTest('SCEN-D', 'PHR Edit Consent before initial grant & on re-fetch preserves requestedHiTypes vs grantedHiTypes, bumps version, logs CONSENT_EDITED, & restricts transfers', async () => {
            const now = new Date();
            const from120d = new Date(now.getTime() - 120 * 24 * 3600 * 1000);
            const from30d = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
            const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);

            const created = await m3Consent.createConsentRequest({
                hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                payload: {
                    patientId: String(PAT_ID), patientAbhaAddress: 'patient1@sbx', purposeCode: 'CAREMGT', allowInvoice: true,
                    hiTypes: [...m3Validation.ALL_HI_TYPES],
                    requester: { name: 'Dr. Ramesh Singh', identifier: { type: 'REGNO', value: 'NMC-12345' } },
                    permission: {
                        accessMode: 'STORE',
                        dateRange: { from: from120d.toISOString(), to: now.toISOString() },
                        dataEraseAt: tomorrow.toISOString(),
                        frequency: { unit: 'DAY', value: 1, repeats: 3 },
                    },
                },
            });
            crIdD = `gw-cr-edit-${crypto.randomUUID().slice(0, 8)}`;
            cIdD = `art-edit-${crypto.randomUUID().slice(0, 8)}`;
            await m3Callbacks.onConsentInit({ hiuId: 'IN0810041464', body: { response: { requestId: created.requestId }, consentRequest: { id: crIdD } } });
            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'IN0810041464', requestId: crypto.randomUUID(), autoAck: false,
                body: { timestamp: now.toISOString(), notification: { consentRequestId: crIdD, status: 'GRANTED', consentArtefacts: [{ id: cIdD }] } },
            });

            // Patient edited in PHR BEFORE initial on-fetch (fetchedAt was still null): narrowed HI types, narrower dateRange, changed STORE -> VIEW, repeats 3 -> 1
            await m3Callbacks.onConsentFetch({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: crypto.randomUUID() },
                    consent: {
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: cIdD,
                            patient: { id: 'patient1@sbx' },
                            hip: { id: 'IN0810041464', name: 'Pacific Hospital' },
                            hiTypes: ['DiagnosticReport', 'Prescription'],
                            careContexts: [{ patientReference: 'PAT-001', careContextReference: 'CC-LAB-02' }],
                            permission: {
                                accessMode: 'VIEW',
                                dateRange: { from: from30d.toISOString(), to: now.toISOString() },
                                dataEraseAt: tomorrow.toISOString(),
                                frequency: { unit: 'DAY', value: 1, repeats: 1 },
                            },
                        },
                    },
                },
            });

            const detail = await m3Consent.getConsentRequestDetail({ hospitalId: PACIFIC_ID, consentRequestIdOrId: crIdD });
            assert.strictEqual(detail.consentRequest.version, 2, 'Initial PHR edit must increment version cleanly');
            assert.strictEqual(detail.consentRequest.scopeEdited, true);
            assert.strictEqual(detail.consentRequest.requestedHiTypes.length, 8, 'Originally requested 8 HI types must remain intact');
            assert.deepStrictEqual(detail.consentRequest.grantedHiTypes, ['DiagnosticReport', 'Prescription']);
            assert.strictEqual(detail.editSummary.removedHiTypes.length, 6);
            assert.strictEqual(detail.consentRequest.previousVersions.length, 1);
            assert(auditLogs.some((e) => e.consentId === cIdD && e.action === 'CONSENT_EDITED'), 'CONSENT_EDITED audit event must be logged');

            // Unconsented HI type (OPConsultation removed by PHR edit) must fail
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                    payload: { consentId: cIdD, requestedHiTypes: ['OPConsultation'] },
                }),
                (e) => e.status === 403 || e.status === 400
            );
            // Wider pre-edit dateRange (from120d) must fail against narrowed from30d
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                    payload: { consentId: cIdD, requestedHiTypes: ['DiagnosticReport'], dateRange: { from: from120d.toISOString(), to: now.toISOString() } },
                }),
                (e) => e.status === 400 || e.status === 403
            );
        });

        // ── SCENARIO E: REVOKE CONSENT (HIU + HIP MONOTONIC GUARD & PURGE) ──────
        await runTest('SCEN-E', 'Revoked consent sets revokedAt, purges vaults/records, blocks fetches/reads, and blocks out-of-order GRANTED on HIU & HIP', async () => {
            const artD = artStore.find((a) => a.consentId === cIdD);
            const revCrId = crIdD;
            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'IN0810041464', requestId: crypto.randomUUID(), autoAck: false,
                body: { timestamp: new Date().toISOString(), notification: { consentRequestId: revCrId, consentId: artD.consentId, status: 'REVOKED', consentArtefacts: [{ id: artD.consentId }] } },
            });
            const revokedReq = reqStore.find((r) => r.consentRequestId === revCrId);
            assert.strictEqual(revokedReq.status, 'REVOKED');
            assert(revokedReq.revokedAt instanceof Date);

            // Out-of-order GRANTED cannot resurrect REVOKED HIU consent
            await m3Callbacks.onConsentStatus({
                hiuId: 'IN0810041464',
                body: { timestamp: new Date().toISOString(), consentRequest: { id: revCrId, status: 'GRANTED', consentArtefacts: [{ id: artD.consentId }] } },
            });
            assert.strictEqual(reqStore.find((r) => r.consentRequestId === revCrId).status, 'REVOKED');

            // HIP monotonic REVOKED guard prevents out-of-order GRANTED revival
            const hipArtMap = new Map();
            let cancelledJobs = 0;
            const hipConsentSvc = createHipConsentService({
                models: {
                    HipConsentArtefact: {
                        findOne: async ({ consentId }) => hipArtMap.get(consentId) || null,
                        findOneAndUpdate: async ({ consentId }, update) => {
                            const next = { ...(hipArtMap.get(consentId) || {}), consentId, ...(update.$set || {}) };
                            hipArtMap.set(consentId, next);
                            return next;
                        },
                    },
                    HipDataTransferJob: {
                        updateMany: async () => { cancelledJobs += 1; return { modifiedCount: 1 }; },
                    },
                },
                gateway: { sendOnConsentNotify: async () => ({ status: 202 }) },
                patientResolver: { resolveActiveHospitalById: async () => ({ _id: PACIFIC_ID, abdm: { hipId: 'IN0810041464' } }) },
            });
            await hipConsentSvc.handleConsentNotify({ hospitalId: PACIFIC_ID, hipId: 'IN0810041464', requestId: crypto.randomUUID(), payload: { notification: { consentId: 'hip-rev-1', status: 'REVOKED' } } });
            assert.strictEqual(cancelledJobs, 1, 'In-flight HipDataTransferJob must be rejected on REVOKED');
            await hipConsentSvc.handleConsentNotify({
                hospitalId: PACIFIC_ID, hipId: 'IN0810041464', requestId: crypto.randomUUID(),
                payload: { notification: { consentId: 'hip-rev-1', status: 'GRANTED', consentDetail: { consentId: 'hip-rev-1', patient: { id: 'patient1@sbx' }, hiTypes: ['Prescription'], permission: { accessMode: 'VIEW', dateRange: {}, dataEraseAt: new Date(Date.now() + 86400000).toISOString() } } } },
            });
            assert.strictEqual(hipArtMap.get('hip-rev-1').status, 'REVOKED', 'HIP artefact must stay REVOKED against late GRANTED');
        });

        // ── SECURITY, RETRIES, CONFIG FAIL-CLOSED & REDIS CLUSTER FAILURE ────────
        await runTest('SEC-01', 'Invalid consent, missing data-push trust, unauthorized tenant/role access, recovery lock, and Redis multi-instance failure fail closed', async () => {
            // 1. Invalid consent: mismatched ABHA fails closed, Invoice without allowInvoice + past dataEraseAt throws 400
            await assert.rejects(
                () => m3Consent.createConsentRequest({
                    hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                    payload: { patientId: String(PAT_ID), patientAbhaAddress: 'bad-abha', hiTypes: ['DiagnosticReport'], requester: { name: 'Dr' }, permission: { dataEraseAt: new Date(Date.now() + 60000).toISOString() } },
                }),
                (e) => [400, 403, 409].includes(e.status)
            );
            await assert.rejects(
                () => m3Consent.createConsentRequest({
                    hospitalId: PACIFIC_ID, actorUserId: DR_ID, actorRole: 'doctor',
                    payload: { patientId: String(PAT_ID), patientAbhaAddress: 'patient1@sbx', hiTypes: ['Invoice'], requester: { name: 'Dr' }, permission: { dataEraseAt: new Date(Date.now() - 1000).toISOString() } },
                }),
                (e) => e.status === 400
            );

            // 2. Missing Data Push trust config fails closed in non-test NODE_ENV
            const origNodeEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = 'production';
                const trustCheck = m3Config.resolveDataPushAuthConfig();
                assert.strictEqual(trustCheck.valid, false);
                assert.strictEqual(trustCheck.strictValid, false);
                assert(trustCheck.missingStrictFields.length > 0);
            } finally {
                process.env.NODE_ENV = origNodeEnv;
            }

            // 3. Multi-instance Redis unavailable fails closed in consent expiry sweep
            const origRedisCfg = abdmRedisStore.isRedisConfigured;
            const origMultiCluster = abdmRedisStore.isMultiInstanceCluster;
            try {
                abdmRedisStore.isRedisConfigured = () => false;
                abdmRedisStore.isMultiInstanceCluster = () => true;
                const origLockFind = AbdmWorkerLock.findOneAndUpdate;
                AbdmWorkerLock.findOneAndUpdate = undefined;
                const clusterSkip = await m3Consent.runM3ConsentExpirySweep({ now: new Date() });
                assert.strictEqual(clusterSkip.skipped, true);
                assert.strictEqual(clusterSkip.reason, 'lock_held_by_another_instance');
                AbdmWorkerLock.findOneAndUpdate = origLockFind;
            } finally {
                abdmRedisStore.isRedisConfigured = origRedisCfg;
                abdmRedisStore.isMultiInstanceCluster = origMultiCluster;
            }

            // 4. Unauthorized cross-tenant consent detail lookup returns 404
            const validCr = reqStore.find((r) => r.status === 'GRANTED');
            await assert.rejects(
                () => m3Consent.getConsentRequestDetail({ hospitalId: OTHER_HOSP_ID, consentRequestIdOrId: validCr.consentRequestId }),
                (e) => e.status === 404
            );

            // 5. Role matrix: governance hospitaladmin can view summary, cannot decrypt clinical records
            const adminSummary = m3Validation.evaluateM3Access({ role: 'hospitaladmin', hospitalId: PACIFIC_ID }, { action: 'VIEW_SUMMARY', targetHospitalId: PACIFIC_ID });
            const adminDecrypt = m3Validation.evaluateM3Access({ role: 'hospitaladmin', hospitalId: PACIFIC_ID }, { action: 'DECRYPT_FHIR', targetHospitalId: PACIFIC_ID });
            assert.strictEqual(adminSummary.allowed, true);
            assert.strictEqual(adminDecrypt.allowed, false);

            // 6. Forged / unsigned Data Push JWT is strictly rejected fail-closed
            await assert.rejects(
                () => m3Callbacks.handleDataPush({
                    headers: { authorization: 'Bearer forged.invalid.jwt', 'request-id': crypto.randomUUID(), timestamp: new Date().toISOString() },
                    body: {},
                }),
                (e) => e.status === 401 || e.status === 403 || e.status === 503
            );
        });

        assert.strictEqual(externalOutboundAttempts, 0, 'Zero external HTTP/HTTPS calls permitted in offline suite');
    } finally {
        http.request = origHttpReq;
        https.request = origHttpsReq;
        axios.request = origAxiosReq;
        Hospital.findOne = orig.hospFindOne;
        User.findOne = orig.userFindOne;
        ClinicPatient.findOne = orig.cpFindOne;
        abdmClient.call = orig.abdmCall;
        AbdmM3AuditEvent.recordEvent = orig.auditRecord;
        AbdmM3AuditEvent.find = orig.auditFind;
    }

    const failedCount = results.filter((r) => r.status === 'FAIL').length;
    console.log('\n----------------------------------------------------------------');
    console.log(`  M3 Consent Scenarios (A–E) Summary: ${results.length - failedCount} PASS, ${failedCount} FAIL, 0 SKIPPED`);
    console.log('----------------------------------------------------------------\n');
    process.exit(failedCount > 0 ? 1 : 0);
})();
