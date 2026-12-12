'use strict';
/**
 * test_abdm_phase2_p2.js — Dedicated Regression Suite for ABDM Phase 2 P2 (P2-1, P2-2, P2-3A..C)
 *
 * Verifies:
 *   [P2-1] LabReception POST/PUT finalizePreRegAbhaLink + platform-admin x-hospital-id hardening
 *   [P2-1] resolveManualReview 2-phase PROCESSING lock, persist/post-persist rollback, _assertSameLinkedAbhaIfReverify
 *   [P2-1] _syncTenantUserAbdm bounded retry, non-silent error propagation & Master DB rollback
 *   [P2-2] AbdmPatientTokenVault 15-day R-token survival across 35-min AbdmTxn expiry, refresh expiry preservation, unlink cleanup, redaction
 *   [P2-2] Complete PRIVATE-entity Consent v1.4 translations across all 12 SUPPORTED_LANGUAGES
 *   [P2-3A] Cluster-safe Redis SET NX PX JTI replay, fail-closed multi-instance 503 without Redis, readiness reporting
 *   [P2-3B] Conditional HI request quota rollback (pre-Gateway & 4xx rollback vs post-Gateway timeout/5xx/202 preserve) + concurrency
 *   [P2-3C] Scheduled M3 retention purge worker with MongoDB & Redis distributed lease locks, idempotency, revoke/expiry purge
 *
 * Strictly offline (NODE_ENV=test, 0 external HTTP requests, 0 Atlas connections).
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_CLIENT_ID = 'sbx_p2_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_p2_secret';
process.env.ABDM_HIU_ID = 'HOSP_P2_HIU';
process.env.ABDM_M3_DATA_PUSH_URL = 'https://hms.example.org/api/abdm/m3/data-push';
process.env.ABDM_M3_DATA_PUSH_PATH = '/api/abdm/m3/data-push';
process.env.ABDM_BRIDGE_URL = 'https://bridge.example.org';
process.env.ABDM_M3_ENABLED = 'true';
process.env.ABDM_M3_FIDELIUS_ENABLED = 'true';

const assert = require('assert');
const http = require('http');
const https = require('https');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Outbound network guard: permit only loopback ephemeral test servers (127.0.0.1)
const origHttpRequest = http.request;
const origHttpsRequest = https.request;
let blockedExternalHttpCount = 0;
function checkOutboundHost(opts) {
    const raw = typeof opts === 'string' ? opts : `${opts?.hostname || opts?.host || ''}`;
    if (!raw) return true;
    return raw.includes('127.0.0.1') || raw.includes('localhost');
}
http.request = function guardedHttp(opts, ...rest) {
    if (!checkOutboundHost(opts)) {
        blockedExternalHttpCount += 1;
        throw new Error(`TEST_OUTBOUND_BLOCKED:${typeof opts === 'string' ? opts : opts?.hostname}`);
    }
    return origHttpRequest.call(this, opts, ...rest);
};
https.request = function guardedHttps(opts, ...rest) {
    if (!checkOutboundHost(opts)) {
        blockedExternalHttpCount += 1;
        throw new Error(`TEST_OUTBOUND_BLOCKED:${typeof opts === 'string' ? opts : opts?.hostname}`);
    }
    return origHttpsRequest.call(this, opts, ...rest);
};

// Suppress noisy Mongoose buffering on offline mock models
const tenantDb = require('../src/db/tenantDb');
const tenantModels = require('../src/db/tenantModels');
const AbdmTxn = require('../src/models/abdmTxn.model');
const AbdmPatientTokenVault = require('../src/models/abdmPatientTokenVault.model');
const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmReviewAudit = require('../src/models/abdmReviewAudit.model');
const AbdmWorkerLock = require('../src/models/abdmWorkerLock.model');
const LabCounter = require('../src/models/labCounter.model');
const User = require('../src/models/user.model');
const Hospital = require('../src/models/hospital.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');
const abdmRedisStore = require('../src/modules/abdm/abdm.redisStore');
const abhaService = require('../src/modules/abdm/abha.service');
const identityService = require('../src/modules/abdm/abdm.identity.service');
const abdmClient = require('../src/modules/abdm/abdm.client');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3CallbackService = require('../src/modules/abdm/m3/m3.callback.service');
const m3Gateway = require('../src/modules/abdm/m3/m3.gateway.service');
const m3Dataflow = require('../src/modules/abdm/m3/m3.dataflow.service');

const results = [];
async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err?.message || String(err) });
        console.error(`  FAIL [${id}] ${name}\n       ${err?.stack || err}`);
    }
}

function makeChainable(value) {
    const p = Promise.resolve(value);
    p.select = () => p;
    p.sort = () => p;
    p.limit = () => p;
    p.lean = () => p;
    return p;
}

function makeHttpCall(server, method, reqPath, { body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: addr.port,
            path: reqPath,
            method,
            headers: {
                'content-type': 'application/json',
                connection: 'close',
                ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
                ...headers,
            },
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                let parsed = data;
                try { parsed = JSON.parse(data); } catch (_) {}
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function runSuite() {
    console.log('\n=====================================================================');
    console.log('  MEDICAL365 HMS — ABDM PHASE 2 P2 REGRESSION SUITE');
    console.log('=====================================================================\n');

    // =========================================================================
    // P2-1: Lab Reception Pre-Reg ABHA Finalization, Review Locking & Tenant Sync
    // =========================================================================
    await runTest('P2-1A', 'Lab Reception POST/PUT /patients finalizes ABHA pre-reg & enforces platform-admin x-hospital-id', async () => {
        const authMod = require('../src/middleware/auth.middleware');
        const origVerify = authMod.verifyToken;
        const origUserFindOne = User.findOne;
        const origUserFindById = User.findById;
        const origUserCountDocs = User.countDocuments;
        const origUserSave = User.prototype.save;
        const origHospFindById = Hospital.findById;
        const origHospFindOne = Hospital.findOne;
        const origHospCode = Hospital.ensureHospitalCode;
        const origLabSeq = LabCounter.getNextSequence;
        const origFinalize = abhaService.finalizePreRegAbhaLink;

        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const finalizeCalls = [];
        let reqRole = 'receptionist';

        authMod.verifyToken = (req, _res, next) => {
            req.user = {
                _id: new mongoose.Types.ObjectId(),
                id: 'staff-1',
                role: reqRole,
                hospitalId: reqRole === 'superadmin' ? null : String(hospA),
            };
            next();
        };

        delete require.cache[require.resolve('../src/routes/labReception.routes')];
        const labReceptionRouter = require('../src/routes/labReception.routes');
        const app = express();
        app.use(express.json());
        app.use('/api/lab/reception', labReceptionRouter);
        const srv = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });

        try {
            const existingPatient = {
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospA,
                patientId: 'LAB-1001',
                name: 'Existing Lab Patient',
                phone: '9876543210',
                save: async function saveMock() { return this; },
            };
            User.findOne = (q) => {
                if (q && q._id && String(q._id) === String(existingPatient._id)) return makeChainable(existingPatient);
                return makeChainable(null);
            };
            User.findById = (id) => makeChainable(String(id) === String(existingPatient._id) ? existingPatient : null);
            User.countDocuments = async () => 5;
            User.prototype.save = async function mockSave() {
                if (!this._id) this._id = new mongoose.Types.ObjectId();
                return this;
            };
            Hospital.findById = (id) => {
                const targetId = String(id) === String(hospB) ? hospB : hospA;
                return makeChainable({ _id: targetId, clinicType: 'hospital', name: 'Pacific Lab', isActive: true });
            };
            Hospital.findOne = (q) => {
                const targetId = q && q._id && String(q._id) === String(hospB) ? hospB : hospA;
                return makeChainable({ _id: targetId, clinicType: 'hospital', name: 'Pacific Lab', isActive: true, hospitalCode: 'PAC' });
            };
            Hospital.ensureHospitalCode = async () => 'PAC';
            let seqNum = 100;
            LabCounter.getNextSequence = async () => ++seqNum;
            abhaService.finalizePreRegAbhaLink = async (args) => {
                finalizeCalls.push(args);
                if (args.sessionId === 'mismatch_session') {
                    return { linked: false, status: 'MISMATCH', message: 'Identity mismatch queued' };
                }
                return { linked: true, status: 'MATCHED', abha: { isVerified: true, maskedAbhaNumber: 'XX-XXXX-XXXX-1234' } };
            };

            // 1. Non-admin receptionist cannot override tenant with x-hospital-id header
            const res1 = await makeHttpCall(srv, 'POST', '/api/lab/reception/patients', {
                headers: { 'x-hospital-id': String(hospB) },
                body: { name: 'Rohan Test', phone: '9898989898', gender: 'Male', abdmPreRegSessionId: 'pre_sess_001' },
            });
            assert.strictEqual(res1.status, 201);
            assert.strictEqual(res1.body.success, true);
            assert.strictEqual(res1.body.abdmLinkResult.linked, true);
            assert.strictEqual(String(finalizeCalls[0].hospitalId), String(hospA), 'Non-admin MUST NOT use x-hospital-id override');
            assert.strictEqual(finalizeCalls[0].sessionId, 'pre_sess_001');

            // 2. Superadmin without fixed hospitalId CAN target x-hospital-id
            reqRole = 'superadmin';
            const res2 = await makeHttpCall(srv, 'POST', '/api/lab/reception/patients', {
                headers: { 'x-hospital-id': String(hospB) },
                body: { name: 'Rohan Admin', phone: '9898989897', gender: 'Male', abdmPreRegSessionId: 'pre_sess_002' },
            });
            assert.strictEqual(res2.status, 201);
            assert.strictEqual(String(finalizeCalls[1].hospitalId), String(hospB));
            reqRole = 'receptionist';

            // 3. Invalid preRegSessionId format rejected with 400
            const res3 = await makeHttpCall(srv, 'POST', '/api/lab/reception/patients', {
                body: { name: 'Bad Sess', phone: '9898989896', abdmPreRegSessionId: 'bad!session*' },
            });
            assert.strictEqual(res3.status, 400);

            // 4. PUT /patients/:id finalizes pre-reg session on existing patient update too
            const res4 = await makeHttpCall(srv, 'PUT', `/api/lab/reception/patients/${existingPatient._id}`, {
                body: { name: 'Updated Lab Patient', abdmPreRegSessionId: 'mismatch_session' },
            });
            assert.strictEqual(res4.status, 200);
            assert.strictEqual(res4.body.abdmLinkResult.linked, false);
            assert.strictEqual(res4.body.abdmLinkResult.status, 'MISMATCH');

            // 5. Non-ABHA patient creation still works cleanly
            const beforeCount = finalizeCalls.length;
            const res5 = await makeHttpCall(srv, 'POST', '/api/lab/reception/patients', {
                body: { name: 'Normal Walkin', phone: '9123456780', gender: 'Female' },
            });
            assert.strictEqual(res5.status, 201);
            assert.strictEqual(finalizeCalls.length, beforeCount);
        } finally {
            if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
            await new Promise((resolve) => srv.close(resolve));
            authMod.verifyToken = origVerify;
            User.findOne = origUserFindOne;
            User.findById = origUserFindById;
            User.countDocuments = origUserCountDocs;
            User.prototype.save = origUserSave;
            Hospital.findById = origHospFindById;
            Hospital.findOne = origHospFindOne;
            Hospital.ensureHospitalCode = origHospCode;
            LabCounter.getNextSequence = origLabSeq;
            abhaService.finalizePreRegAbhaLink = origFinalize;
            delete require.cache[require.resolve('../src/routes/labReception.routes')];
        }
    });

    await runTest('P2-1B', 'resolveManualReview 2-phase PROCESSING lock rolls back cleanly on persist & post-persist errors + _assertSameLinkedAbhaIfReverify marks txn FAILED', async () => {
        const origHospFind = Hospital.findById;
        const origHospFindOne = Hospital.findOne;
        const origReviewFindOne = AbdmReviewAudit.findOne;
        const origReviewFindOneAndUpdate = AbdmReviewAudit.findOneAndUpdate;
        const origReviewUpdateOne = AbdmReviewAudit.updateOne;
        const origConsentHas = AbdmConsentAgreement.hasActiveGrantedConsent;
        const origUserFindOne = User.findOne;
        const origPersist = abhaService.persist;
        const origTxnFindOneAndUpdate = AbdmTxn.findOneAndUpdate;
        const origTxnUpdateOne = AbdmTxn.updateOne;

        const hospId = new mongoose.Types.ObjectId();
        const revId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        let reviewState = 'PENDING_REVIEW';
        let sawProcessingDuringPersist = false;
        let savedAbdmHistory = [];
        let txnUpdates = [];

        try {
            Hospital.findById = () => makeChainable({ _id: hospId, name: 'Test Hosp', clinicType: 'hospital', abdm: { hipId: 'HIP1' } });
            Hospital.findOne = () => makeChainable({ _id: hospId, name: 'Test Hosp', clinicType: 'hospital', abdm: { hipId: 'HIP1' } });
            AbdmConsentAgreement.hasActiveGrantedConsent = async () => true;

            const mockReview = {
                _id: revId,
                hospitalId: hospId,
                patientId: patId,
                reviewStatus: 'PENDING_REVIEW',
                pendingCandidateAbha: { abhaNumber: '91-1111-2222-3333', abhaAddress: 'user@sbx', abhaName: 'Aarav', abhaGender: 'M' },
                toJSON() { return { ...this }; },
            };
            AbdmReviewAudit.findOne = () => makeChainable(reviewState === 'PENDING_REVIEW' ? mockReview : null);

            AbdmReviewAudit.findOneAndUpdate = async (filter, update) => {
                if (update?.$set?.reviewStatus === 'PROCESSING') {
                    if (filter.reviewStatus !== reviewState) return null;
                    reviewState = 'PROCESSING';
                    return { ...mockReview, reviewStatus: 'PROCESSING' };
                }
                if (update?.$set?.reviewStatus === 'PENDING_REVIEW') {
                    if (filter.reviewStatus !== reviewState) return null;
                    reviewState = 'PENDING_REVIEW';
                    return { ...mockReview, reviewStatus: 'PENDING_REVIEW' };
                }
                if (update?.$set?.reviewStatus === 'APPROVED_LINK') {
                    if (globalThis.__P2_FAIL_POST_PERSIST) return null;
                    if (filter.reviewStatus !== reviewState) return null;
                    reviewState = 'APPROVED_LINK';
                    return { ...mockReview, reviewStatus: 'APPROVED_LINK', toJSON() { return this; } };
                }
                return null;
            };
            AbdmReviewAudit.updateOne = async (filter, update) => {
                const allowedPrev = filter?.reviewStatus?.$in || (filter?.reviewStatus ? [filter.reviewStatus] : [reviewState]);
                if (update?.$set?.reviewStatus && allowedPrev.includes(reviewState)) {
                    reviewState = update.$set.reviewStatus;
                    return { modifiedCount: 1 };
                }
                return { modifiedCount: 0 };
            };

            const mockPatient = {
                _id: patId,
                hospitalId: hospId,
                role: 'patient',
                abdm: { isVerified: false, status: 'Unlinked' },
                save: async function savePat() {
                    savedAbdmHistory.push(JSON.parse(JSON.stringify(this.abdm || null)));
                    return this;
                },
            };
            User.findOne = () => makeChainable(mockPatient);

            // Case 1: While persist() executes, DB record MUST be PROCESSING, and persist failure rolls back to PENDING_REVIEW
            abhaService.persist = async () => {
                assert.strictEqual(reviewState, 'PROCESSING');
                sawProcessingDuringPersist = true;
                throw Object.assign(new Error('DB write error during persist'), { status: 500 });
            };
            await assert.rejects(
                () => abhaService.resolveManualReview(hospId, revId, 'doc1', { decision: 'APPROVED', reason: 'Verified ID card manually' }),
                /DB write error during persist/
            );
            assert.strictEqual(sawProcessingDuringPersist, true);
            assert.strictEqual(reviewState, 'PENDING_REVIEW', 'Failed persist must roll PROCESSING back to PENDING_REVIEW');

            // Case 2: Post-persist FINALIZATION failure rolls back patient.abdm & review status
            globalThis.__P2_FAIL_POST_PERSIST = true;
            abhaService.persist = async (pat) => {
                pat.abdm = { isVerified: true, status: 'Verified', abhaNumber: '91-1111-2222-3333' };
                await pat.save();
                return { status: 'Verified', isVerified: true };
            };
            await assert.rejects(
                () => abhaService.resolveManualReview(hospId, revId, 'doc1', { decision: 'APPROVED', reason: 'Verified ID card manually' }),
                /Review status changed unexpectedly/
            );
            assert.strictEqual(reviewState, 'PENDING_REVIEW');
            assert.strictEqual(mockPatient.abdm.isVerified, false, 'Patient ABHA snapshot must roll back on finalization failure');
            delete globalThis.__P2_FAIL_POST_PERSIST;

            // Case 3: _assertSameLinkedAbhaIfReverify mismatch routes via _markTxnFailed with cleared tokens
            AbdmTxn.updateOne = async (filter, upd) => { txnUpdates.push({ filter, upd }); return { modifiedCount: 1 }; };
            AbdmTxn.findOneAndUpdate = async (filter, upd) => { txnUpdates.push({ filter, upd }); return { txnId: 't1', status: 'FAILED' }; };
            const reverifyPat = { _id: patId, abdm: { isVerified: true, abhaNumber: '91-1111-2222-9999', abhaAddress: 'orig@sbx' } };
            await assert.rejects(
                () => abhaService._assertSameLinkedAbhaIfReverify(
                    reverifyPat,
                    { ABHANumber: '91-8888-7777-6666', preferredAbhaAddress: 'other@sbx' },
                    true,
                    { claimedTxn: { _id: 'txn-reverify-id-1', txnId: 'txn-reverify-1', status: 'PROCESSING' } }
                ),
                (e) => e && e.code === 'REVERIFY_ABHA_MISMATCH' && /does not match this patient's linked ABHA/.test(e.message)
            );
            const failedWrite = txnUpdates.find((x) => x.upd?.$set?.status === 'FAILED');
            assert(failedWrite, '_assertSameLinkedAbhaIfReverify failure must mark AbdmTxn FAILED cleanly');
            assert.strictEqual(failedWrite.upd.$set.encryptedXToken, null);
        } finally {
            delete globalThis.__P2_FAIL_POST_PERSIST;
            Hospital.findById = origHospFind;
            Hospital.findOne = origHospFindOne;
            AbdmReviewAudit.findOne = origReviewFindOne;
            AbdmReviewAudit.findOneAndUpdate = origReviewFindOneAndUpdate;
            AbdmReviewAudit.updateOne = origReviewUpdateOne;
            AbdmConsentAgreement.hasActiveGrantedConsent = origConsentHas;
            User.findOne = origUserFindOne;
            abhaService.persist = origPersist;
            AbdmTxn.findOneAndUpdate = origTxnFindOneAndUpdate;
            AbdmTxn.updateOne = origTxnUpdateOne;
        }
    });

    await runTest('P2-1C', '_syncTenantUserAbdm retries transient failures, propagates persistent failures, and persist() rolls back Master patient.abdm', async () => {
        const origGetTenantConn = tenantDb.getTenantConnection;
        const origGetTenantModels = tenantModels.getTenantModels;
        const origUserFindOne = User.findOne;
        const origIdentity = abhaService._assertIdentityAndMaybeRecordReview;
        const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');

        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        let tenantAttempt = 0;
        let tenantMode = 'RETRY_SUCCEEDS';

        Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
        tenantDb.getTenantConnection = async () => ({ readyState: 1 });
        tenantModels.getTenantModels = () => ({
            User: {
                findByIdAndUpdate: async () => {
                    tenantAttempt += 1;
                    if (tenantMode === 'RETRY_SUCCEEDS' && tenantAttempt === 1) {
                        throw new Error('Transient tenant socket reset');
                    }
                    if (tenantMode === 'ALWAYS_FAIL') {
                        throw new Error('Tenant DB write error');
                    }
                    return { _id: patId };
                },
            },
        });
        User.findOne = () => makeChainable(null);
        abhaService._assertIdentityAndMaybeRecordReview = async () => ({
            identityResult: { decision: 'MATCHED', reasons: [], fieldComparisons: { score: 100 } },
        });

        try {
            const pat = {
                _id: patId,
                hospitalId: hospId,
                name: 'Sita',
                abdm: { isVerified: false, status: 'Unlinked' },
                save: async function s() { return this; },
            };

            // 1. Retries transient error and succeeds on 2nd attempt
            const outOk = await abhaService._syncTenantUserAbdm(pat, 'User', { isVerified: true });
            assert.strictEqual(outOk.synced, true);
            assert.strictEqual(outOk.attempt, 2);

            // 2. Persistent tenant sync failure MUST NOT be swallowed -> persist() rolls back Master patient.abdm
            tenantMode = 'ALWAYS_FAIL';
            await assert.rejects(
                () => abhaService.persist(pat, {
                    ABHANumber: '91-2222-3333-4444',
                    preferredAbhaAddress: 'sita@sbx',
                    name: 'Sita',
                    gender: 'F',
                    yearOfBirth: 1992,
                }, { tenantId: hospId, patientModel: 'User', flow: 'ABHA_VERIFY' }),
                /Tenant database ABHA sync failed/
            );
            assert.strictEqual(pat.abdm.isVerified, false, 'Master patient.abdm must roll back when tenant sync fails');
        } finally {
            if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
            else delete mongoose.connection.readyState;
            tenantDb.getTenantConnection = origGetTenantConn;
            tenantModels.getTenantModels = origGetTenantModels;
            User.findOne = origUserFindOne;
            abhaService._assertIdentityAndMaybeRecordReview = origIdentity;
        }
    });

    // =========================================================================
    // P2-2: 15-Day R-Token Vault + 12-Language Consent v1.4 Completeness
    // =========================================================================
    await runTest('P2-2A', 'AbdmPatientTokenVault preserves 15-day R-token across 35m AbdmTxn expiry, refresh & unlink cleanup', async () => {
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnUpdateMany = AbdmTxn.updateMany;
        const origVaultFindOne = AbdmPatientTokenVault.findOne;
        const origVaultDeleteMany = AbdmPatientTokenVault.deleteMany;
        const origUserFindOne = User.findOne;
        const origUserUpdateOne = User.updateOne;
        const origHospFindById = Hospital.findById;
        const origHospFindOne = Hospital.findOne;
        const origLinkRevoke = AbdmLinkToken.revokeAllForPatient;
        const origConsentRevoke = AbdmConsentAgreement.updateMany;

        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        const now = new Date('2026-12-01T10:00:00.000Z');
        let deletedVaultQueries = 0;

        // Verify AbdmTxn TTL schema index remains 2100s (35 mins)
        const txnTtlIdx = AbdmTxn.schema.indexes().find(([, opts]) => opts && typeof opts.expireAfterSeconds === 'number');
        assert.strictEqual(txnTtlIdx[1].expireAfterSeconds, 2100, 'AbdmTxn TTL must stay 35 minutes');

        const vaultDoc = new AbdmPatientTokenVault({
            hospitalId: hospId,
            patientId: patId,
            patientModel: 'User',
            flow: 'LINK',
            txnId: 'txn-vault-1',
            expiresAt: new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000),
        });
        vaultDoc.setTemporaryTokens({
            xToken: 'secret-x-token-initial',
            rToken: 'secret-r-token-15d',
            expiresIn: 1800,
            refreshExpiresIn: 1296000,
            txnId: 'txn-vault-1',
        }, now);

        const initialRExpiry = vaultDoc.rTokenExpiresAt.getTime();
        assert.strictEqual(initialRExpiry - now.getTime(), 1296000 * 1000);
        assert.strictEqual(vaultDoc.isExpired(now), false);

        // Secret redaction in toJSON()
        const safeJson = vaultDoc.toJSON();
        assert.strictEqual(safeJson.encryptedXToken, undefined);
        assert.strictEqual(safeJson.encryptedRToken, undefined);
        assert.strictEqual(safeJson.hasXToken, true);
        assert.strictEqual(safeJson.hasRToken, true);

        // Even 2 hours later (after AbdmTxn 35m expiry & X-token 30m expiry), R-token in vault keeps session valid
        const twoHoursLater = new Date(now.getTime() + 2 * 60 * 60 * 1000);
        assert.strictEqual(vaultDoc.isExpired(twoHoursLater), false);

        // Refreshing X-token preserves existing 15-day rTokenExpiresAt
        vaultDoc.setTemporaryTokens({
            xToken: 'secret-x-token-refreshed',
            rToken: 'secret-r-token-15d',
            expiresIn: 1800,
            refreshExpiresIn: 1296000,
            preserveExistingRExpiry: true,
        }, twoHoursLater);
        assert.strictEqual(vaultDoc.rTokenExpiresAt.getTime(), initialRExpiry, 'Refresh MUST preserve original 15-day R-token expiry');

        // Past 15 days -> fail closed
        const sixteenDaysLater = new Date(now.getTime() + 16 * 24 * 60 * 60 * 1000);
        assert.strictEqual(vaultDoc.isExpired(sixteenDaysLater), true);

        try {
            // Simulate AbdmTxn already evicted (returns null), vault returns valid record
            AbdmTxn.findOne = () => makeChainable(null);
            AbdmPatientTokenVault.findOne = () => makeChainable(vaultDoc);

            const foundAtTwoHours = await abhaService._getLatestVerifiedTokenTxn(hospId, patId, { now: twoHoursLater });
            assert(foundAtTwoHours, 'Vault MUST supply session even after 35-min AbdmTxn eviction');
            assert.strictEqual(AbdmLinkToken.decryptToken(foundAtTwoHours.encryptedRToken), 'secret-r-token-15d');

            await assert.rejects(
                () => abhaService._getLatestVerifiedTokenTxn(hospId, patId, { now: sixteenDaysLater }),
                (err) => err && err.code === 'ABHA_REAUTH_REQUIRED' && err.status === 409
            );

            // Verify unlinkAbha purges vault entries cleanly
            Hospital.findById = () => makeChainable({ _id: hospId, clinicType: 'hospital', name: 'Test Hosp' });
            Hospital.findOne = () => makeChainable({ _id: hospId, clinicType: 'hospital', name: 'Test Hosp' });
            User.findOne = () => makeChainable({
                _id: patId,
                hospitalId: hospId,
                role: 'patient',
                abdm: { isVerified: true, abhaNumber: '91-1111-2222-3333', abhaAddress: 'u@sbx' },
                async save() { return this; },
            });
            User.updateOne = async () => ({ modifiedCount: 1 });
            AbdmLinkToken.revokeAllForPatient = async () => ({ modifiedCount: 0 });
            AbdmConsentAgreement.updateMany = async () => ({ modifiedCount: 0 });
            AbdmTxn.updateMany = async () => ({ modifiedCount: 0 });
            AbdmPatientTokenVault.deleteMany = async () => { deletedVaultQueries += 1; return { deletedCount: 1 }; };

            await abhaService.unlinkAbha(hospId, patId, 'admin1', { actorRole: 'hospitaladmin', reason: 'Patient request' });
            assert.strictEqual(deletedVaultQueries, 1, 'unlinkAbha must purge AbdmPatientTokenVault');
        } finally {
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.updateMany = origTxnUpdateMany;
            AbdmPatientTokenVault.findOne = origVaultFindOne;
            AbdmPatientTokenVault.deleteMany = origVaultDeleteMany;
            User.findOne = origUserFindOne;
            User.updateOne = origUserUpdateOne;
            Hospital.findById = origHospFindById;
            Hospital.findOne = origHospFindOne;
            AbdmLinkToken.revokeAllForPatient = origLinkRevoke;
            AbdmConsentAgreement.updateMany = origConsentRevoke;
        }
    });

    await runTest('P2-2B', 'Consent v1.4 templates exist and conform to PRIVATE rules across all 12 SUPPORTED_LANGUAGES', () => {
        const expectedKeys = [
            'aadhaarAuthVoluntary',
            'alternateDocumentOptIn',
            'legacyRecordLinking',
            'healthRecordSharing',
            'anonymizedPublicHealthUse',
        ];
        assert.strictEqual(AbdmConsentAgreement.SUPPORTED_LANGUAGES.length, 12);

        for (const lang of AbdmConsentAgreement.SUPPORTED_LANGUAGES) {
            const tpl = abhaService.getConsentTemplate({ language: lang });
            assert.strictEqual(tpl.success, true, `Template failed for ${lang}`);
            assert.strictEqual(tpl.language, lang);
            assert.strictEqual(tpl.entityType, 'PRIVATE');
            assert.strictEqual(typeof tpl.termsAndConditions, 'string');
            assert(tpl.termsAndConditions.length > 50, `Empty terms for ${lang}`);
            assert(!/\bgovernment\b/i.test(tpl.termsAndConditions), `PRIVATE rule violated in ${lang} terms`);
            assert.deepStrictEqual(tpl.declarations.map((d) => d.key), expectedKeys, `Declaration key mismatch in ${lang}`);
            for (const d of tpl.declarations) {
                assert(typeof d.label === 'string' && d.label.length > 10, `Missing label for ${lang}:${d.key}`);
                assert(!/\bgovernment\b/i.test(d.label), `PRIVATE rule violated in ${lang}:${d.key}`);
            }
            assert(tpl.confirmations.workerTemplate.includes('{{workerName}}'), `${lang} missing {{workerName}}`);
            assert(tpl.confirmations.beneficiaryTemplate.includes('{{beneficiaryName}}'), `${lang} missing {{beneficiaryName}}`);
        }

        // Unsupported language gracefully falls back to English
        const fallbackTpl = abhaService.getConsentTemplate({ language: 'xx' });
        assert.strictEqual(fallbackTpl.language, 'en');
    });

    // =========================================================================
    // P2-3A: Cluster-Safe Redis JTI Replay Protection
    // =========================================================================
    await runTest('P2-3A', 'Cluster Redis SET NX PX JTI replay, multi-instance fail-closed 503 without Redis & single-instance memory fallback', async () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
        const origEnv = {
            AUTH_MODE: process.env.ABDM_M3_DATA_PUSH_AUTH_MODE,
            PEM: process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY,
            ISS: process.env.ABDM_M3_DATA_PUSH_ISSUER,
            AUD: process.env.ABDM_M3_DATA_PUSH_AUDIENCE,
            CLIENTS: process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS,
            JTI: process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI,
            REDIS_URL: process.env.REDIS_URL,
            INST: process.env.NODE_APP_INSTANCE,
            MULTI: process.env.ABDM_MULTI_INSTANCE,
            PORT: process.env.PORT,
        };

        const redisKeyStore = new Map();
        const fakeRedisClient = {
            status: 'ready',
            isOpen: true,
            async set(key, val, arg3, ttlMs, arg5) {
                const isNx = arg3 === 'NX' || arg5 === 'NX' || (arg3 && arg3.NX);
                if (isNx && redisKeyStore.has(key)) return null;
                redisKeyStore.set(key, { val, ttlMs });
                return 'OK';
            },
            async get(k) { return redisKeyStore.has(k) ? redisKeyStore.get(k).val : null; },
            async del(k) { return redisKeyStore.delete(k) ? 1 : 0; },
        };

        const signPeerJwt = (jti) => jwt.sign(
            { clientId: 'hip-peer-1', jti },
            privateKey,
            { algorithm: 'RS256', issuer: 'https://abdm.peer.example', audience: 'HOSP_P2_HIU', expiresIn: '5m' }
        );

        try {
            process.env.ABDM_M3_DATA_PUSH_AUTH_MODE = 'JWT_PUBLIC_KEY';
            process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = pubPem;
            process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://abdm.peer.example';
            process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'HOSP_P2_HIU';
            process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = 'hip-peer-1';
            process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI = 'true';
            m3CallbackService.clearDataPushJtiReplayCache();

            // 1. Multi-instance cluster WITH Redis -> REDIS_CLUSTER & rejects duplicate JTI
            process.env.ABDM_MULTI_INSTANCE = 'true';
            process.env.REDIS_URL = 'redis://localhost:6379';
            abdmRedisStore.setRedisClientFactory(async () => fakeRedisClient);

            const readinessRedis = m3Config.getM3ReadinessReport();
            assert.strictEqual(readinessRedis.jtiReplayMode, 'STRICT_SINGLE_USE_JTI_REDIS_CLUSTER');
            assert.strictEqual(readinessRedis.jtiClusterSafe, true);

            const tok1 = signPeerJwt('jti-cluster-001');
            const v1 = await m3CallbackService.verifyDataPushBearerToken(`Bearer ${tok1}`);
            assert.strictEqual(v1.jtiReplayMode, 'REDIS_CLUSTER');
            assert.strictEqual(v1.clientId, 'hip-peer-1');

            await assert.rejects(
                () => m3CallbackService.verifyDataPushBearerToken(`Bearer ${tok1}`),
                (err) => err && err.status === 401 && err.code === 'DATA_PUSH_TOKEN_REPLAYED'
            );

            // 2. Multi-instance cluster WITHOUT Redis -> MUST fail closed 503 DATA_PUSH_REPLAY_STORE_UNAVAILABLE
            delete process.env.REDIS_URL;
            abdmRedisStore.setRedisClientFactory(null);
            const readinessNoRedis = m3Config.getM3ReadinessReport();
            assert.strictEqual(readinessNoRedis.jtiClusterSafe, false);
            assert.strictEqual(readinessNoRedis.readyForLiveHiuTraffic, false);

            await assert.rejects(
                () => m3CallbackService.verifyDataPushBearerToken(`Bearer ${signPeerJwt('jti-cluster-002')}`),
                (err) => err && err.status === 503 && err.code === 'DATA_PUSH_REPLAY_STORE_UNAVAILABLE'
            );

            // 3. Single-instance WITHOUT Redis -> SINGLE_INSTANCE_MEMORY & still blocks duplicate JTI locally
            process.env.ABDM_MULTI_INSTANCE = 'false';
            delete process.env.NODE_APP_INSTANCE;
            delete process.env.PORT;
            const tokSingle = signPeerJwt('jti-single-001');
            const vSingle = await m3CallbackService.verifyDataPushBearerToken(`Bearer ${tokSingle}`);
            assert.strictEqual(vSingle.jtiReplayMode, 'SINGLE_INSTANCE_MEMORY');
            await assert.rejects(
                () => m3CallbackService.verifyDataPushBearerToken(`Bearer ${tokSingle}`),
                (err) => err && err.status === 401 && err.code === 'DATA_PUSH_TOKEN_REPLAYED'
            );
        } finally {
            abdmRedisStore.setRedisClientFactory(null);
            m3CallbackService.clearDataPushJtiReplayCache();
            const map = {
                ABDM_M3_DATA_PUSH_AUTH_MODE: origEnv.AUTH_MODE,
                ABDM_M3_DATA_PUSH_PUBLIC_KEY: origEnv.PEM,
                ABDM_M3_DATA_PUSH_ISSUER: origEnv.ISS,
                ABDM_M3_DATA_PUSH_AUDIENCE: origEnv.AUD,
                ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS: origEnv.CLIENTS,
                ABDM_M3_DATA_PUSH_ENFORCE_JTI: origEnv.JTI,
                REDIS_URL: origEnv.REDIS_URL,
                NODE_APP_INSTANCE: origEnv.INST,
                ABDM_MULTI_INSTANCE: origEnv.MULTI,
                PORT: origEnv.PORT,
            };
            for (const [k, v] of Object.entries(map)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    // =========================================================================
    // P2-3B: Conditional HI Request Quota Rollback & Concurrency Reservation
    // =========================================================================
    await runTest('P2-3B', 'requestHealthInfoTransfer rolls back lastHiRequestAt on pre-Gateway/4xx failures only, never post-Gateway timeout/5xx/202', async () => {
        const origHospFind = Hospital.findOne;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtFindOneAndUpdate = AbdmM3ConsentArtefact.findOneAndUpdate;
        const origTxnSave = AbdmM3DataPushTxn.prototype.save;
        const origHiReqFind = AbdmM3HealthInfoRequest.find;
        const origHiReqSave = AbdmM3HealthInfoRequest.prototype.save;
        const origHiReqUpdateOne = AbdmM3HealthInfoRequest.updateOne;
        const origAuditRecord = AbdmM3AuditEvent.recordEvent;
        const origGwReq = m3Gateway.requestHealthInfo;

        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        const artId = new mongoose.Types.ObjectId();
        const prevTs = new Date('2026-12-01T09:00:00.000Z');
        let currentLastHiRequestAt = prevTs;
        let currentActiveFetchCount = 0;
        let throwVaultSave = false;
        let gwBehavior = 'OK';

        const makeArtefact = () => {
            const doc = new AbdmM3ConsentArtefact({
                _id: artId,
                hospitalId: hospId,
                clinicType: 'hospital',
                consentId: 'consent-quota-1',
                status: 'GRANTED',
                patientId: patId,
                patientModel: 'User',
                patientAbhaAddress: 'patient@sbx',
                hip: { id: 'HIP_1', name: 'Test HIP' },
                hiu: { id: 'HOSP_P2_HIU' },
                purpose: { code: 'CAREMGT', text: 'Care Management' },
                hiTypes: ['DiagnosticReport'],
                careContexts: [{ patientReference: 'P1', careContextReference: 'CC1' }],
                permission: {
                    accessMode: 'VIEW',
                    dateRange: {
                        from: new Date('2026-01-01T00:00:00.000Z'),
                        to: new Date('2026-12-01T12:00:00.000Z'),
                    },
                    dataEraseAt: new Date(Date.now() + 86400000),
                    frequency: { unit: 'HOUR', value: 1, repeats: 5 },
                },
                activeFetchCount: currentActiveFetchCount,
                lastHiRequestAt: currentLastHiRequestAt,
            });
            doc.save = async function saveArt() { return this; };
            return doc;
        };

        try {
            Hospital.findOne = () => makeChainable({ _id: hospId, name: 'Test Hosp', clinicType: 'hospital', abdm: { hiuId: 'HOSP_P2_HIU' } });
            AbdmM3ConsentArtefact.findOne = async () => makeArtefact();
            AbdmM3ConsentArtefact.findOneAndUpdate = async (filter, update) => {
                // Reservation query ($and with activeFetchCount & lastHiRequestAt cooldown clauses)
                if (update?.$set?.lastHiRequestAt && !filter.lastHiRequestAt) {
                    const cooldownClause = filter.$and?.find((c) => Array.isArray(c.$or) && c.$or.some((o) => Object.prototype.hasOwnProperty.call(o, 'lastHiRequestAt')));
                    const cutoff = cooldownClause?.$or?.find((o) => o.lastHiRequestAt?.$lte)?.lastHiRequestAt?.$lte;
                    if (currentLastHiRequestAt && cutoff && currentLastHiRequestAt.getTime() > cutoff.getTime()) {
                        return null; // cooldown active -> concurrent request blocked
                    }
                    currentLastHiRequestAt = update.$set.lastHiRequestAt;
                    currentActiveFetchCount += (update?.$inc?.activeFetchCount || 0);
                    return makeArtefact();
                }
                // Rollback query matching exact reservedTs
                if (filter.lastHiRequestAt && update?.$set && Object.prototype.hasOwnProperty.call(update.$set, 'lastHiRequestAt')) {
                    if (currentLastHiRequestAt && new Date(filter.lastHiRequestAt).getTime() === currentLastHiRequestAt.getTime()) {
                        currentLastHiRequestAt = update.$set.lastHiRequestAt;
                        currentActiveFetchCount = Math.max(0, currentActiveFetchCount + (update?.$inc?.activeFetchCount || 0));
                        return makeArtefact();
                    }
                    return null;
                }
                return makeArtefact();
            };

            AbdmM3HealthInfoRequest.find = () => makeChainable([]);
            AbdmM3DataPushTxn.prototype.save = async function sVault() {
                if (throwVaultSave) throw Object.assign(new Error('Vault persistence failed'), { code: 'VAULT_SAVE_ERR' });
                return this;
            };
            AbdmM3HealthInfoRequest.prototype.save = async function sHi() { return this; };
            AbdmM3HealthInfoRequest.updateOne = async () => ({ modifiedCount: 1 });
            AbdmM3AuditEvent.recordEvent = async () => null;
            m3Gateway.requestHealthInfo = async () => {
                if (gwBehavior === 'OUTBOUND_BLOCKED') {
                    throw Object.assign(new Error('Blocked'), { code: 'LOCAL_ABDM_OUTBOUND_BLOCKED', isOutboundBlocked: true });
                }
                if (gwBehavior === '400') {
                    throw Object.assign(new Error('Invalid date range'), { status: 400, code: 'ABDM_400' });
                }
                if (gwBehavior === 'TIMEOUT') {
                    throw Object.assign(new Error('Gateway timeout'), { status: 504, code: 'ETIMEDOUT' });
                }
                if (gwBehavior === '502') {
                    throw Object.assign(new Error('Bad Gateway'), { status: 502, code: 'BAD_GATEWAY' });
                }
                return { status: 202, requestId: 'gw-req-1', acknowledgement: { status: 'OK' } };
            };

            const basePayload = {
                consentId: 'consent-quota-1',
                patientId: String(patId),
                hipId: 'HIP_1',
                dateRange: {
                    from: '2026-06-01T00:00:00.000Z',
                    to: '2026-06-15T00:00:00.000Z',
                },
                careContexts: [{ patientReference: 'P1', careContextReference: 'CC1' }],
            };

            // 1. Pre-Gateway Vault save failure -> rolls back lastHiRequestAt to prevTs
            throwVaultSave = true;
            await assert.rejects(
                () => m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                (e) => e && e.code === 'KEY_VAULT_PERSIST_FAILED'
            );
            assert.strictEqual(currentLastHiRequestAt.getTime(), prevTs.getTime(), 'Pre-Gateway vault error must restore quota');
            throwVaultSave = false;

            // 2. Pre-Gateway OUTBOUND_BLOCKED -> rolls back
            gwBehavior = 'OUTBOUND_BLOCKED';
            await assert.rejects(
                () => m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                (e) => e && e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
            );
            assert.strictEqual(currentLastHiRequestAt.getTime(), prevTs.getTime(), 'Pre-Gateway outbound block must restore quota');

            // 3. Explicit Gateway 400 -> rolls back per contract
            gwBehavior = '400';
            await assert.rejects(
                () => m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                (e) => e && e.code === 'ABDM_400' && e.status === 400
            );
            assert.strictEqual(currentLastHiRequestAt.getTime(), prevTs.getTime(), 'Explicit Gateway 400 must restore quota');

            // 4. Post-Gateway TIMEOUT -> MUST NOT roll back
            gwBehavior = 'TIMEOUT';
            await assert.rejects(
                () => m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                (e) => e && e.code === 'ETIMEDOUT' && e.status === 504
            );
            assert.notStrictEqual(currentLastHiRequestAt.getTime(), prevTs.getTime(), 'Post-Gateway timeout must NOT roll back quota');

            // 5. Reset to prevTs, Post-Gateway 502 -> MUST NOT roll back
            currentLastHiRequestAt = prevTs;
            gwBehavior = '502';
            await assert.rejects(
                () => m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                (e) => e && e.code === 'BAD_GATEWAY' && e.status === 502
            );
            assert.notStrictEqual(currentLastHiRequestAt.getTime(), prevTs.getTime(), 'Post-Gateway 502 must NOT roll back quota');

            // 6. Concurrency: reset to prevTs & 2 simultaneous OK requests -> 1 succeeds, 1 gets 429 HI_REQUEST_COOLDOWN
            currentLastHiRequestAt = prevTs;
            gwBehavior = 'OK';
            const [r1, r2] = await Promise.allSettled([
                m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
                m3Dataflow.requestHealthInfoTransfer({ hospitalId: hospId, actorUserId: 'doc1', actorRole: 'doctor', payload: basePayload }),
            ]);
            const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
            const rejected = [r1, r2].filter((r) => r.status === 'rejected');
            assert.strictEqual(fulfilled.length, 1);
            assert.strictEqual(rejected.length, 1);
            assert.strictEqual(rejected[0].reason.code, 'HI_FREQUENCY_QUOTA_EXCEEDED');
            assert.strictEqual(rejected[0].reason.status, 429);
        } finally {
            Hospital.findOne = origHospFind;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.findOneAndUpdate = origArtFindOneAndUpdate;
            AbdmM3DataPushTxn.prototype.save = origTxnSave;
            AbdmM3HealthInfoRequest.find = origHiReqFind;
            AbdmM3HealthInfoRequest.prototype.save = origHiReqSave;
            AbdmM3HealthInfoRequest.updateOne = origHiReqUpdateOne;
            AbdmM3AuditEvent.recordEvent = origAuditRecord;
            m3Gateway.requestHealthInfo = origGwReq;
        }
    });

    await runTest('P2-3C', 'Scheduled retention purge worker enforces distributed Mongo/Redis lock, idempotency & purges expired/revoked records', async () => {
        const origRecDistinct = AbdmM3RetrievedRecord.distinct;
        const origRecFind = AbdmM3RetrievedRecord.find;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origLockFindOneAndUpdate = AbdmWorkerLock.findOneAndUpdate;
        const origLockDeleteOne = AbdmWorkerLock.deleteOne;
        const origAuditRecord = AbdmM3AuditEvent.recordEvent;

        const hospId = new mongoose.Types.ObjectId();
        const revArtId = new mongoose.Types.ObjectId();
        const actArtId = new mongoose.Types.ObjectId();
        const now = new Date('2026-12-10T10:00:00.000Z');
        const locks = new Map();

        const records = [
            {
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                consentArtefactRef: actArtId,
                dataEraseAt: new Date(now.getTime() - 1000), // expired retention
                encryptedFhirBundle: { ciphertext: 'c1' },
                purgedAt: null,
                purgeBundle(d) { this.encryptedFhirBundle = null; this.purgedAt = d; },
                async save() { return this; },
            },
            {
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                consentArtefactRef: revArtId,
                dataEraseAt: new Date(now.getTime() + 86400000), // not yet erased, but consent revoked
                encryptedFhirBundle: { ciphertext: 'c2' },
                purgedAt: null,
                purgeBundle(d) { this.encryptedFhirBundle = null; this.purgedAt = d; },
                async save() { return this; },
            },
            {
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                consentArtefactRef: actArtId,
                dataEraseAt: new Date(now.getTime() + 86400000), // still active & valid
                encryptedFhirBundle: { ciphertext: 'c3' },
                purgedAt: null,
                purgeBundle(d) { this.encryptedFhirBundle = null; this.purgedAt = d; },
                async save() { return this; },
            },
        ];

        try {
            AbdmWorkerLock.findOneAndUpdate = async (filter, update) => {
                const cur = locks.get(filter._id);
                const expiredOrSame = !cur || cur.lockedUntil.getTime() <= now.getTime() || cur.ownerId === update.$set.ownerId;
                if (!expiredOrSame) return null;
                const doc = { _id: filter._id, ...update.$set };
                locks.set(filter._id, doc);
                return doc;
            };
            AbdmWorkerLock.deleteOne = async (filter) => {
                const cur = locks.get(filter._id);
                if (cur && cur.ownerId === filter.ownerId) {
                    locks.delete(filter._id);
                    return { deletedCount: 1 };
                }
                return { deletedCount: 0 };
            };
            AbdmM3RetrievedRecord.distinct = async () => records.filter((r) => !r.purgedAt).map((r) => r.hospitalId);
            AbdmM3RetrievedRecord.find = async (q) => records.filter((r) =>
                (!q.hospitalId || String(r.hospitalId) === String(q.hospitalId)) && r.purgedAt === null
            );
            AbdmM3ConsentArtefact.findOne = async ({ _id }) => {
                if (String(_id) === String(revArtId)) return { _id: revArtId, status: 'REVOKED', isUsableAt: () => false };
                return { _id: actArtId, status: 'GRANTED', isUsableAt: () => true };
            };
            AbdmM3AuditEvent.recordEvent = async () => null;

            // 1. Pre-held lease by another instance blocks concurrent sweep
            locks.set('m3_expired_records_purge', {
                _id: 'm3_expired_records_purge',
                ownerId: 'other-pm2-instance',
                lockedUntil: new Date(now.getTime() + 60000),
            });
            const blockedSweep = await m3Dataflow.runM3RetentionPurgeSweep({ now, ownerId: 'worker-a' });
            assert.strictEqual(blockedSweep.skipped, true);
            assert.strictEqual(blockedSweep.reason, 'lock_held_by_another_instance');
            locks.clear();

            // 2. Sweep acquires Mongo lease, purges expired + revoked (2 of 3), keeps active (1), releases lease
            const res1 = await m3Dataflow.runM3RetentionPurgeSweep({ now, ownerId: 'worker-a' });
            assert.strictEqual(res1.skipped, false);
            assert.strictEqual(res1.backend, 'mongodb');
            assert.strictEqual(res1.totalPurged, 2);
            assert.strictEqual(records[0].encryptedFhirBundle, null);
            assert.strictEqual(records[1].encryptedFhirBundle, null);
            assert.deepStrictEqual(records[2].encryptedFhirBundle, { ciphertext: 'c3' });
            assert.strictEqual(locks.has('m3_expired_records_purge'), false, 'Lease must be released after sweep');

            // 3. Idempotent second run purges 0
            const res2 = await m3Dataflow.runM3RetentionPurgeSweep({ now, ownerId: 'worker-b' });
            assert.strictEqual(res2.totalPurged, 0);

            // 4. Start & stop worker lifecycle safely without open interval handle
            const timer = m3Dataflow.startM3RetentionPurgeWorker({ intervalMs: 60000, runOnStart: false });
            assert(timer);
            m3Dataflow.stopM3RetentionPurgeWorker();
        } finally {
            m3Dataflow.stopM3RetentionPurgeWorker();
            AbdmM3RetrievedRecord.distinct = origRecDistinct;
            AbdmM3RetrievedRecord.find = origRecFind;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmWorkerLock.findOneAndUpdate = origLockFindOneAndUpdate;
            AbdmWorkerLock.deleteOne = origLockDeleteOne;
            AbdmM3AuditEvent.recordEvent = origAuditRecord;
        }
    });

    assert.strictEqual(blockedExternalHttpCount, 0, 'Zero external HTTP requests permitted');

    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    console.log('\n---------------------------------------------------------------------');
    console.log(`ABDM Phase 2 P2 Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    console.log('---------------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
    console.error(err);
    process.exit(1);
});
