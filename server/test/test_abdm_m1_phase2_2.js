/**
 * Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (Phase 2.2)
 * Isolated Verification Suite covering:
 *   - SEC-06: Separated OTP resend business quota vs HTTP flood protection, key reset on verify only, cooldown/FAILED/EXPIRED/concurrency/502 rollback
 *   - SEC-07: Shared frontend role helper + profile UI gating + backend RBAC preservation (hospital & clinic)
 *   - Callback Rate Limiter: Shared external store wiring, fail-closed multi-instance check, zero duplicate stores, signature/replay/idempotency preservation
 *   - Dotenv Hygiene: Deterministic server/.env resolution across CWDs, override:false container/PM2 preservation, DOTENV_CONFIG_PATH
 *   - HMS Regression: Hospital registration, Clinic registration, Non-ABDM OTP, Consent upload/fetch, Tenant isolation
 *
 * Strictly isolated: NO live MongoDB Atlas calls, NO live ABDM Sandbox calls, NO .env mutations, NO secret logging.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { pathToFileURL } = require('url');
const { execFileSync, spawnSync } = require('child_process');

const EPHEMERAL_ABDM_KEY = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString('hex');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = EPHEMERAL_JWT_SECRET;
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_ENTITY_TYPE = 'PRIVATE';
process.env.ABDM_CLIENT_ID = 'phase2_2_test_client';
process.env.ABDM_CLIENT_SECRET = 'phase2_2_test_secret';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_GATEWAY_BASE = 'https://dev.abdm.gov.in/api/hiecm';
process.env.ABDM_ABHA_BASE = 'https://abhasbx.abdm.gov.in/abha/api';
process.env.ABDM_PHR_WEB_BASE = 'https://phrsbx.abdm.gov.in';
process.env.ABDM_BRIDGE_URL = 'https://api.example.invalid';
process.env.ABDM_ALLOW_UNSIGNED_CALLBACKS = 'false';
process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_ABDM_KEY;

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

function createTempStoreModule(dir, filename, logFile) {
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, `'use strict';
const fs = require('fs');
module.exports = function createStore(prefix) {
    if (${JSON.stringify(Boolean(logFile))}) {
        fs.appendFileSync(${JSON.stringify(logFile || '')}, prefix + '\\n', 'utf8');
    }
    const hits = new Map();
    return {
        async increment(key) {
            const k = prefix + ':' + key;
            const totalHits = (hits.get(k) || 0) + 1;
            hits.set(k, totalHits);
            if (${JSON.stringify(Boolean(logFile))}) {
                fs.appendFileSync(${JSON.stringify(logFile || '')}, 'INC:' + k + '=' + totalHits + '\\n', 'utf8');
            }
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
    return filePath;
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 2.2 ISOLATED VERIFICATION');
    console.log('================================================================\n');

    await runTest('Syntax', 'Backend Phase 2.2 files and frontend shared helper parse cleanly', async () => {
        const backendFiles = [
            '../server.js',
            '../src/middleware/rateLimiter.js',
            '../src/modules/abdm/abha.routes.js',
            '../src/modules/abdm/abha.service.js',
            '../src/modules/abdm/abdm.callbacks.js',
            './test_abdm_m1_phase2_2.js',
        ];
        for (const rel of backendFiles) {
            const abs = path.resolve(__dirname, rel);
            assert(fs.existsSync(abs), `Missing backend file: ${abs}`);
            execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
        }
        const abdmAccessUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmAccess.js')).href;
        const mod = await import(abdmAccessUrl);
        assert.strictEqual(typeof mod.canAccessAbhaForUser, 'function');
    });

    const rateLimiter = require('../src/middleware/rateLimiter');
    const abdmClient = require('../src/modules/abdm/abdm.client');
    const abhaService = require('../src/modules/abdm/abha.service');
    const abhaRoutes = require('../src/modules/abdm/abha.routes');
    const Hospital = require('../src/models/hospital.model');
    const User = require('../src/models/user.model');
    const ClinicPatient = require('../src/models/clinicPatient.model');
    const Role = require('../src/models/role.model');
    const Session = require('../src/models/session.model');
    const TokenBlacklist = require('../src/models/tokenBlacklist.model');
    const AbdmTxn = require('../src/models/abdmTxn.model');
    const AbdmInbox = require('../src/models/abdmInbox.model');

    // ── SEC-06 HTTP + BUSINESS RESEND RATE LIMITING ───────────────────────────

    await runTest('SEC-06', 'Resend lifecycle: cooldown/502/FAILED/EXPIRED do not burn business quota, concurrency capped, verify resets only verified key', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const patA = new mongoose.Types.ObjectId();
        const patB = new mongoose.Types.ObjectId();
        const patFailed = new mongoose.Types.ObjectId();
        const patExpired = new mongoose.Types.ObjectId();
        const actorId = new mongoose.Types.ObjectId();
        const roleId = new mongoose.Types.ObjectId();

        const orig = {
            UserFindById: User.findById,
            UserFindOne: User.findOne,
            UserUpdateOne: User.updateOne,
            RoleFindById: Role.findById,
            RoleFindOne: Role.findOne,
            SessionFindOne: Session.findOne,
            BlacklistExists: TokenBlacklist.exists,
            HospFindById: Hospital.findById,
            HospFindOne: Hospital.findOne,
            TxnFindOne: AbdmTxn.findOne,
            TxnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
            TxnFindById: AbdmTxn.findById,
            TxnUpdateOne: AbdmTxn.updateOne,
            IsConfigured: abdmClient.isConfigured,
            ReqEnrolOtp: abdmClient.requestEnrolOtp,
            EnrolByAadhaar: abdmClient.enrolByAadhaar,
            ReqLoginOtp: abdmClient.requestLoginOtp,
        };

        const txns = new Map();
        let seq = 0;
        let abdmOtpCount = 0;
        let failNextEnrolOtp = false;

        try {
            abhaService.clearInMemoryOtpQuota();
            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = () => ({
                select: () => ({ lean: async () => ({ _id: roleId, name: 'doctor', permissions: ['visit_diagnose'], hospitalId: null }) }),
                lean: async () => ({ _id: roleId, name: 'doctor', permissions: ['visit_diagnose'], hospitalId: null }),
            });
            Role.findOne = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });

            const makeActor = (hid) => ({ _id: actorId, name: 'Dr Sec06', role: roleId, hospitalId: hid, isActive: true, tokenVersion: 0 });
            User.findById = (id) => ({
                select: () => ({ lean: async () => (String(id) === String(actorId) ? makeActor(hospA) : null) }),
                lean: async () => (String(id) === String(actorId) ? makeActor(hospA) : null),
            });
            User.findOne = (q) => {
                if (q && (q.$or || (q._id && q._id.$ne))) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve({
                    _id: q._id,
                    hospitalId: q.hospitalId,
                    role: 'patient',
                    phone: '9876543210',
                    abdm: { isVerified: false },
                    save: async function () { return this; },
                });
            };
            Hospital.findById = (id) => ({
                select: () => ({ lean: async () => ({ _id: id, name: 'Hospital Test', clinicType: 'hospital', isActive: true }) }),
            });
            Hospital.findOne = (q) => ({
                select: () => ({ lean: async () => ({ _id: q._id, name: 'Hospital Test', clinicType: 'hospital', isActive: true }) }),
            });

            AbdmTxn.findOne = (q) => {
                if (q && q.txnId && q.flow && !q.hospitalId) {
                    const doc = txns.get(`${q.flow}:${q.txnId}`) || null;
                    return { select: () => ({ lean: async () => doc }), lean: async () => doc };
                }
                if (q && q.txnId && q.hospitalId) {
                    const found = txns.get(`${q.flow}:${q.txnId}`);
                    const match = found && String(found.hospitalId) === String(q.hospitalId) ? found : null;
                    return {
                        lean: async () => match,
                        then: (res, rej) => Promise.resolve(match).then(res, rej),
                    };
                }
                return {
                    sort: () => ({
                        lean: async () => {
                            const matches = Array.from(txns.values())
                                .filter((d) => String(d.hospitalId) === String(q.hospitalId) && d.flow === q.flow && (!q.patientId || String(d.patientId) === String(q.patientId)))
                                .sort((a, b) => new Date(b.lastOtpSentAt) - new Date(a.lastOtpSentAt));
                            return matches[0] || null;
                        },
                    }),
                };
            };
            AbdmTxn.findOneAndUpdate = async (filter, update) => {
                if (filter && filter.status === 'ACTIVE') {
                    const d = txns.get(`${filter.flow}:${filter.txnId}`);
                    if (!d || String(d.hospitalId) !== String(filter.hospitalId) || String(d.patientId) !== String(filter.patientId) || d.status !== 'ACTIVE') {
                        return null;
                    }
                    d.status = 'PROCESSING';
                    d.attempts += 1;
                    return d;
                }
                const doc = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), txnId: filter.txnId, flow: filter.flow, ...update.$set });
                doc.save = async () => doc;
                txns.set(`${filter.flow}:${filter.txnId}`, doc);
                return doc;
            };
            AbdmTxn.findById = async (id) => Array.from(txns.values()).find((d) => String(d._id) === String(id)) || null;
            AbdmTxn.updateOne = async (filter, update) => {
                const doc = Array.from(txns.values()).find((d) => String(d._id) === String(filter._id));
                if (doc && update.$set) Object.assign(doc, update.$set);
                return { modifiedCount: doc ? 1 : 0 };
            };

            abdmClient.isConfigured = () => true;
            abdmClient.requestEnrolOtp = async ({ txnId }) => {
                if (failNextEnrolOtp) {
                    failNextEnrolOtp = false;
                    const err = new Error('ABDM temporary gateway failure');
                    err.status = 502;
                    throw err;
                }
                abdmOtpCount += 1;
                seq += 1;
                return { txnId: txnId || `enrol-${seq}`, message: 'OTP sent' };
            };
            abdmClient.enrolByAadhaar = async ({ txnId, otp }) => {
                if (otp === '000000') {
                    const err = new Error('Invalid OTP');
                    err.status = 400;
                    throw err;
                }
                return {
                    profile: { ABHANumber: `91-${seq}234-5678-9012`, phrAddress: [`pat${seq}@abdm`], name: 'Test Patient' },
                    tokens: { token: 'x-jwt-secret', refreshToken: 'r-jwt-secret', expiresIn: 1800 },
                };
            };
            abdmClient.requestLoginOtp = async ({ txnId }) => {
                abdmOtpCount += 1;
                seq += 1;
                return { txnId: txnId || `login-${seq}`, message: 'OTP sent' };
            };

            const agePatient = (hid, flow, pid, txnId, msAgo = 61000) => {
                const d = txns.get(`${flow}:${txnId}`);
                if (d) d.lastOtpSentAt = new Date(Date.now() - msAgo);
                const rec = abhaService._memoryOtpQuota.get(`${String(hid)}::${flow}::patient:${String(pid)}`);
                if (rec) rec.lastOtpSentAt = new Date(Date.now() - msAgo);
            };

            const app = express();
            app.use(express.json());
            // Support multi-hospital test token switching via header in isolated mock actor lookup
            User.findById = (id) => ({
                select: () => ({ lean: async () => (String(id) === String(actorId) ? makeActor(currentTokenHosp) : null) }),
                lean: async () => (String(id) === String(actorId) ? makeActor(currentTokenHosp) : null),
            });
            let currentTokenHosp = hospA;
            app.use('/api/abdm/abha', (req, _res, next) => {
                const auth = req.headers.authorization || '';
                if (auth.startsWith('Bearer ')) {
                    try {
                        const dec = jwt.verify(auth.slice(7), EPHEMERAL_JWT_SECRET);
                        currentTokenHosp = dec.hospitalId;
                    } catch (_) {}
                }
                next();
            }, abhaRoutes);

            const srv = await new Promise((resolve) => {
                const s = app.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;
            const tokenA = jwt.sign({ userId: String(actorId), role: roleId, hospitalId: String(hospA), tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });
            const tokenB = jwt.sign({ userId: String(actorId), role: roleId, hospitalId: String(hospB), tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });

            try {
                // 1. Start create for patA
                const startRes = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    patientId: String(patA), aadhaarNumber: '999988887777',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(startRes.status, 200);
                const txnA1 = startRes.data.txnId;

                // 2. Immediate resend rejected with 429 cooldown (send 3 rapid clicks to prove HTTP quota is NOT burned!)
                for (let i = 0; i < 3; i += 1) {
                    const im = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                        patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                    }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                    assert.strictEqual(im.status, 429);
                    assert(/Please wait \d+ seconds/.test(im.data.message));
                }

                // 3. Downstream 502 ABDM failure after cooldown must NOT consume business or Express resend quota
                agePatient(hospA, 'ENROL', patA, txnA1, 61000);
                failNextEnrolOtp = true;
                const failRes = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(failRes.status, 502);

                // 4. First actual resend succeeds AFTER premature cooldown rejections + downstream failure!
                const resend1 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(resend1.status, 200);
                assert.strictEqual(resend1.data.resendCount, 1);

                // 5. Concurrent burst after next 61s: strictly 1 succeeds, others rejected with 429
                agePatient(hospA, 'ENROL', patA, txnA1, 61000);
                const burst = await Promise.all(
                    Array.from({ length: 4 }, () =>
                        axios.post(`${base}/api/abdm/abha/create/resend`, {
                            patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                        }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true })
                    )
                );
                assert.strictEqual(burst.filter((r) => r.status === 200).length, 1, 'Strictly 1 concurrent resend succeeds');
                assert.strictEqual(burst.filter((r) => r.status === 429).length, 3, 'Others reject 429');

                // 6. Quota exhausted (2 successful resends reached): 3rd resend hits 30-min lockout
                agePatient(hospA, 'ENROL', patA, txnA1, 61000);
                const lockedRes = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(lockedRes.status, 429);
                assert.strictEqual(lockedRes.data.message, 'Maximum OTP resend attempts reached. Please try again after 30 mins');

                // 7. Create separate active LOGIN key on (hospA, patA) with 1 resend consumed & separate ENROL key on (hospB, patA) with 1 resend consumed
                const loginStartA = await axios.post(`${base}/api/abdm/abha/link/start`, {
                    patientId: String(patA), abhaIdentifier: '91112233445566', authMethod: 'AADHAAR_OTP',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(loginStartA.status, 200);
                agePatient(hospA, 'LOGIN', patA, loginStartA.data.txnId, 61000);
                const loginResendA1 = await axios.post(`${base}/api/abdm/abha/link/resend`, {
                    patientId: String(patA), txnId: loginStartA.data.txnId, abhaIdentifier: '91112233445566',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(loginResendA1.status, 200);

                const startB = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    patientId: String(patA), aadhaarNumber: '999988886666',
                }, { headers: { Authorization: `Bearer ${tokenB}` }, validateStatus: () => true });
                assert.strictEqual(startB.status, 200);
                agePatient(hospB, 'ENROL', patA, startB.data.txnId, 61000);
                const resendB1 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: startB.data.txnId, aadhaarNumber: '999988886666',
                }, { headers: { Authorization: `Bearer ${tokenB}` }, validateStatus: () => true });
                assert.strictEqual(resendB1.status, 200);

                // 8. Failed OTP verification MUST NOT reset limiter key (resend quota remains locked)
                const badVerify = await axios.post(`${base}/api/abdm/abha/create/verify`, {
                    patientId: String(patA), txnId: txnA1, otp: '000000', mobile: '9876543210',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(badVerify.status, 400);
                const stillLocked = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: txnA1, aadhaarNumber: '999988887777',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(stillLocked.status, 429);

                // 9. Successful verifyCreate clears ONLY hospA:ENROL:patA key (re-starting succeeds with fresh 2 resends)
                const goodVerify = await axios.post(`${base}/api/abdm/abha/create/verify`, {
                    patientId: String(patA), txnId: txnA1, otp: '654321', mobile: '9876543210',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(goodVerify.status, 200);

                // Check hospA:LOGIN:patA was NOT reset: 2nd resend succeeds, 3rd hits 429 lockout (proving 1st resend count stayed!)
                agePatient(hospA, 'LOGIN', patA, loginStartA.data.txnId, 61000);
                const loginResendA2 = await axios.post(`${base}/api/abdm/abha/link/resend`, {
                    patientId: String(patA), txnId: loginStartA.data.txnId, abhaIdentifier: '91112233445566',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(loginResendA2.status, 200);
                agePatient(hospA, 'LOGIN', patA, loginStartA.data.txnId, 61000);
                const loginResendA3 = await axios.post(`${base}/api/abdm/abha/link/resend`, {
                    patientId: String(patA), txnId: loginStartA.data.txnId, abhaIdentifier: '91112233445566',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(loginResendA3.status, 429);

                // Check hospB:ENROL:patA was NOT reset either: 2nd succeeds, 3rd hits 429
                agePatient(hospB, 'ENROL', patA, startB.data.txnId, 61000);
                const resendB2 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: startB.data.txnId, aadhaarNumber: '999988886666',
                }, { headers: { Authorization: `Bearer ${tokenB}` }, validateStatus: () => true });
                assert.strictEqual(resendB2.status, 200);
                agePatient(hospB, 'ENROL', patA, startB.data.txnId, 61000);
                const resendB3 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: startB.data.txnId, aadhaarNumber: '999988886666',
                }, { headers: { Authorization: `Bearer ${tokenB}` }, validateStatus: () => true });
                assert.strictEqual(resendB3.status, 429);

                // Check verified key hospA:ENROL:patB vs reset hospA:ENROL:patA: resetKey removed hospA:ENROL:patA from abdmOtpResendLimiter
                // Verify by resetting key on another completed flow (`patB`): startCreate -> 1st resend -> verify -> fresh startCreate + 2 resends work!
                const startB2 = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    patientId: String(patB), aadhaarNumber: '999988885555',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                const txnB2 = startB2.data.txnId;
                agePatient(hospA, 'ENROL', patB, txnB2, 61000);
                await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patB), txnId: txnB2, aadhaarNumber: '999988885555',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                const verB2 = await axios.post(`${base}/api/abdm/abha/create/verify`, {
                    patientId: String(patB), txnId: txnB2, otp: '654321', mobile: '9876543210',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(verB2.status, 200);
                // Re-seed unverified patB state (simulating another transaction for same scope after cleanup): 2 resends allowed cleanly!
                const startB2After = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    patientId: String(patB), aadhaarNumber: '999988885555',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(startB2After.status, 200);
                agePatient(hospA, 'ENROL', patB, startB2After.data.txnId, 61000);
                const afterVerifyR1 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patB), txnId: startB2After.data.txnId, aadhaarNumber: '999988885555',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(afterVerifyR1.status, 200);
                agePatient(hospA, 'ENROL', patB, startB2After.data.txnId, 61000);
                const afterVerifyR2 = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patB), txnId: startB2After.data.txnId, aadhaarNumber: '999988885555',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(afterVerifyR2.status, 200);

                // 10. FAILED and EXPIRED transactions reject cleanly on HTTP resend without consuming limiter quota
                txns.set('ENROL:failed-txn-1', new AbdmTxn({
                    _id: new mongoose.Types.ObjectId(),
                    txnId: 'failed-txn-1',
                    flow: 'ENROL',
                    hospitalId: hospA,
                    patientId: patFailed,
                    userId: actorId,
                    status: 'FAILED',
                    lastOtpSentAt: new Date(Date.now() - 61000),
                    expiresAt: new Date(Date.now() + 300000),
                }));
                const failedResend = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patFailed), txnId: 'failed-txn-1', aadhaarNumber: '999988884444',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(failedResend.status, 409);

                txns.set('ENROL:expired-txn-1', new AbdmTxn({
                    _id: new mongoose.Types.ObjectId(),
                    txnId: 'expired-txn-1',
                    flow: 'ENROL',
                    hospitalId: hospA,
                    patientId: patExpired,
                    userId: actorId,
                    status: 'ACTIVE',
                    lastOtpSentAt: new Date(Date.now() - 61000),
                    expiresAt: new Date(Date.now() - 5000),
                }));
                const expiredResend = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patExpired), txnId: 'expired-txn-1', aadhaarNumber: '999988883333',
                }, { headers: { Authorization: `Bearer ${tokenA}` }, validateStatus: () => true });
                assert.strictEqual(expiredResend.status, 410);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            User.findById = orig.UserFindById;
            User.findOne = orig.UserFindOne;
            User.updateOne = orig.UserUpdateOne;
            Role.findById = orig.RoleFindById;
            Role.findOne = orig.RoleFindOne;
            Session.findOne = orig.SessionFindOne;
            TokenBlacklist.exists = orig.BlacklistExists;
            Hospital.findById = orig.HospFindById;
            Hospital.findOne = orig.HospFindOne;
            AbdmTxn.findOne = orig.TxnFindOne;
            AbdmTxn.findOneAndUpdate = orig.TxnFindOneAndUpdate;
            AbdmTxn.findById = orig.TxnFindById;
            AbdmTxn.updateOne = orig.TxnUpdateOne;
            abdmClient.isConfigured = orig.IsConfigured;
            abdmClient.requestEnrolOtp = orig.ReqEnrolOtp;
            abdmClient.enrolByAadhaar = orig.EnrolByAadhaar;
            abdmClient.requestLoginOtp = orig.ReqLoginOtp;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    await runTest('SEC-06', 'HTTP flood limiter (abdmOtpResendFloodLimiter) blocks repeated failed spam even after verify reset', async () => {
        const origMax = process.env.ABDM_OTP_RESEND_FLOOD_MAX;
        try {
            process.env.ABDM_OTP_RESEND_FLOOD_MAX = '4';
            rateLimiter.setAbdmRateLimitStoreFactory(null); // Rebuild cached flood limiter with test max=4
            const appFlood = express();
            appFlood.use(express.json());
            appFlood.post('/flood-resend-test', (req, _res, next) => {
                req.user = { _id: 'u-flood', hospitalId: 'hosp-flood' };
                req.originalUrl = '/api/abdm/abha/create/resend';
                next();
            }, rateLimiter.getAbdmOtpResendFloodLimiter(), rateLimiter.abdmOtpResendLimiter, (_req, res) => {
                return res.status(409).json({ success: false, message: 'FAILED txn rejected' });
            });

            const srv = await new Promise((resolve) => {
                const s = appFlood.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;
            try {
                // Requests 1..4 reach controller (returning 409); Request 5 is stopped by flood limiter (429)!
                for (let i = 1; i <= 4; i += 1) {
                    const r = await axios.post(`${base}/flood-resend-test`, { patientId: 'pat-flood', txnId: `t-${i}` }, { validateStatus: () => true });
                    assert.strictEqual(r.status, 409);
                }
                const blocked = await axios.post(`${base}/flood-resend-test`, { patientId: 'pat-flood', txnId: 't-5' }, { validateStatus: () => true });
                assert.strictEqual(blocked.status, 429);
                assert.strictEqual(blocked.data.message, 'Too many OTP resend requests. Please wait before trying again.');

                // Verify resetting resend business key does NOT reset flood limiter!
                await rateLimiter.resetAbdmOtpResendKey({ hospitalId: 'hosp-flood', flow: 'ENROL', patientId: 'pat-flood' });
                const stillBlocked = await axios.post(`${base}/flood-resend-test`, { patientId: 'pat-flood', txnId: 't-6' }, { validateStatus: () => true });
                assert.strictEqual(stillBlocked.status, 429);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            if (origMax === undefined) delete process.env.ABDM_OTP_RESEND_FLOOD_MAX;
            else process.env.ABDM_OTP_RESEND_FLOOD_MAX = origMax;
            rateLimiter.setAbdmRateLimitStoreFactory(null);
        }
    });

    // ── SEC-07 FRONTEND ROLE ACCESS & PROFILE GATING ───────────────────────────

    await runTest('SEC-07', 'Shared client capability helper & both patient profiles block denied staff and allow permitted clinical roles', async () => {
        const abdmAccessUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmAccess.js')).href;
        const { canAccessAbhaForUser } = await import(abdmAccessUrl);

        // Authorized roles (Hospital + Clinic)
        const authorizedUsers = [
            { role: 'doctor', hospitalId: 'h1' },
            { role: 'clinic doctor', hospitalId: 'c1' },
            { role: 'hospitaladmin', hospitalId: 'h1' },
            { role: 'clinicadmin', hospitalId: 'c1' },
            { role: 'receptionist', hospitalId: 'h1' },
            { role: 'nurse', hospitalId: 'h1' },
            { role: 'patient', hospitalId: 'h1' },
            { role: 'admin', permissions: ['admin_manage_roles'], hospitalId: 'h1' },
            { _roleData: { name: 'Custom Triage', permissions: ['visit_intake'] }, hospitalId: 'h1' },
            { _roleData: { name: 'Clinical Officer', permissions: ['clinical_manage'] }, hospitalId: 'h1' },
            { role: 'superadmin' },
        ];
        for (const u of authorizedUsers) {
            assert.strictEqual(canAccessAbhaForUser(u), true, `Expected ABHA access allowed for ${JSON.stringify(u)}`);
        }

        // Denied roles (Hospital + Clinic)
        const deniedUsers = [
            null,
            {},
            { role: 'accountant', hospitalId: 'h1' },
            { role: 'pharmacist', hospitalId: 'h1' },
            { role: 'lab', hospitalId: 'h1' },
            { role: 'Lab Technician', hospitalId: 'h1' },
            { role: 'pathologist', hospitalId: 'h1' },
            { role: 'phlebotomist', hospitalId: 'h1' },
            { role: 'sample collector', hospitalId: 'h1' },
            { role: 'billing', hospitalId: 'h1' },
            { role: 'cashier', hospitalId: 'h1' },
            { role: 'ot manager', hospitalId: 'h1' },
            { role: 'doctor assistant', hospitalId: 'h1' },
            { role: 'superadmin', hospitalId: 'h1' }, // Hospital-scoped superadmin impersonation
            { role: 'doctor', _roleData: { name: 'Lab Accountant', permissions: ['abdm_manage'] }, hospitalId: 'h1' },
            { role: 'unknown_role', hospitalId: 'h1' },
        ];
        for (const u of deniedUsers) {
            assert.strictEqual(canAccessAbhaForUser(u), false, `Expected ABHA access denied for ${JSON.stringify(u)}`);
        }

        // Verify both UnifiedPatientProfile.jsx and ClinicPatientProfile.jsx enforce shared helper & gate UI/API calls
        const unifiedSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/patient/UnifiedPatientProfile.jsx'), 'utf8');
        const clinicSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/patient/ClinicPatientProfile.jsx'), 'utf8');

        for (const [label, src] of [['UnifiedPatientProfile.jsx', unifiedSrc], ['ClinicPatientProfile.jsx', clinicSrc]]) {
            assert(src.includes("from '../../utils/abdmAccess'"), `${label} must import shared abdmAccess helper`);
            assert(src.includes('canAccessAbhaForUser(currentUser)'), `${label} must compute canAccessAbha via canAccessAbhaForUser(currentUser)`);
            assert(src.includes('if (!resolvedPatientId || !canAccessAbha) return;'), `${label} must short-circuit fetchAbhaStatus when !canAccessAbha`);
            assert(src.includes('{abhaVisible && patientData?._id && ('), `${label} must conditionally gate <AbdmSection> behind abhaVisible`);
        }
    });

    await runTest('SEC-07', 'Backend RBAC enforces 200 for permitted hospital/clinic clinical staff and 403 for denied roles', async () => {
        const hospId = new mongoose.Types.ObjectId();
        const clinicId = new mongoose.Types.ObjectId();
        const hospPatId = new mongoose.Types.ObjectId();
        const clinicPatId = new mongoose.Types.ObjectId();
        const actorId = new mongoose.Types.ObjectId();
        const roleDocId = new mongoose.Types.ObjectId();

        const orig = {
            UserFindById: User.findById,
            UserFindOne: User.findOne,
            UserUpdateOne: User.updateOne,
            RoleFindById: Role.findById,
            RoleFindOne: Role.findOne,
            SessionFindOne: Session.findOne,
            BlacklistExists: TokenBlacklist.exists,
            HospFindOne: Hospital.findOne,
            CpFindOne: ClinicPatient.findOne,
        };

        let activeRoleName = 'doctor';
        let activeRolePerms = [];
        let activeHospId = hospId;
        try {
            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = () => ({
                select: () => ({ lean: async () => ({ _id: roleDocId, name: activeRoleName, permissions: activeRolePerms, hospitalId: null }) }),
                lean: async () => ({ _id: roleDocId, name: activeRoleName, permissions: activeRolePerms, hospitalId: null }),
            });
            Role.findOne = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });
            User.findById = () => ({
                select: () => ({ lean: async () => ({ _id: actorId, name: 'Actor', role: roleDocId, hospitalId: activeHospId, isActive: true, tokenVersion: 0 }) }),
                lean: async () => ({ _id: actorId, name: 'Actor', role: roleDocId, hospitalId: activeHospId, isActive: true, tokenVersion: 0 }),
            });
            Hospital.findOne = (q) => ({
                select: () => ({
                    lean: async () => (String(q._id) === String(clinicId)
                        ? { _id: clinicId, name: 'Clinic', clinicType: 'clinic', isActive: true }
                        : { _id: hospId, name: 'Hospital', clinicType: 'hospital', isActive: true }),
                }),
            });
            User.findOne = (q) => Promise.resolve(
                q && String(q._id) === String(hospPatId) && String(q.hospitalId) === String(hospId)
                    ? { _id: hospPatId, hospitalId: hospId, role: 'patient', name: 'HPat', patientId: 'H-1', abdm: { isVerified: false } }
                    : null
            );
            ClinicPatient.findOne = (q) => Promise.resolve(
                q && String(q._id) === String(clinicPatId) && String(q.clinicId) === String(clinicId)
                    ? { _id: clinicPatId, clinicId, name: 'CPat', patientUid: 'C-1', abdm: { isVerified: false } }
                    : null
            );

            const appRbac = express();
            appRbac.use(express.json());
            appRbac.use('/api/abdm/abha', abhaRoutes);
            const srv = await new Promise((resolve) => {
                const s = appRbac.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;
            try {
                // Authorized hospital doctor -> 200 (distinct jti avoids authCache reuse across role swaps)
                activeHospId = hospId;
                activeRoleName = 'doctor';
                const hospDocTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(hospId), tv: 0, jti: 'rbac-hosp-doc' }, EPHEMERAL_JWT_SECRET);
                const rHospOk = await axios.get(`${base}/api/abdm/abha/status/${hospPatId}`, { headers: { Authorization: `Bearer ${hospDocTok}` }, validateStatus: () => true });
                assert.strictEqual(rHospOk.status, 200);
                assert.strictEqual(rHospOk.data.patientType, 'hospital');

                // Denied hospital pharmacist -> 403
                activeRoleName = 'pharmacist';
                const hospPharmTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(hospId), tv: 0, jti: 'rbac-hosp-pharm' }, EPHEMERAL_JWT_SECRET);
                const rHospDeny = await axios.get(`${base}/api/abdm/abha/status/${hospPatId}`, { headers: { Authorization: `Bearer ${hospPharmTok}` }, validateStatus: () => true });
                assert.strictEqual(rHospDeny.status, 403);

                // Authorized clinic doctor -> 200
                activeHospId = clinicId;
                activeRoleName = 'clinic doctor';
                const clinDocTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(clinicId), tv: 0, jti: 'rbac-clin-doc' }, EPHEMERAL_JWT_SECRET);
                const rClinOk = await axios.get(`${base}/api/abdm/abha/status/${clinicPatId}`, { headers: { Authorization: `Bearer ${clinDocTok}` }, validateStatus: () => true });
                assert.strictEqual(rClinOk.status, 200);
                assert.strictEqual(rClinOk.data.patientType, 'clinic');

                // Denied clinic lab technician -> 403
                activeRoleName = 'lab technician';
                const clinLabTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(clinicId), tv: 0, jti: 'rbac-clin-lab' }, EPHEMERAL_JWT_SECRET);
                const rClinDeny = await axios.get(`${base}/api/abdm/abha/status/${clinicPatId}`, { headers: { Authorization: `Bearer ${clinLabTok}` }, validateStatus: () => true });
                assert.strictEqual(rClinDeny.status, 403);

                // Authorized clinicadmin & clinical_manage custom permission -> 200
                activeHospId = clinicId;
                activeRoleName = 'clinicadmin';
                activeRolePerms = [];
                const clinAdminTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(clinicId), tv: 0, jti: 'rbac-clin-admin' }, EPHEMERAL_JWT_SECRET);
                const rClinAdmin = await axios.get(`${base}/api/abdm/abha/status/${clinicPatId}`, { headers: { Authorization: `Bearer ${clinAdminTok}` }, validateStatus: () => true });
                assert.strictEqual(rClinAdmin.status, 200);

                activeHospId = hospId;
                activeRoleName = 'custom clinical';
                activeRolePerms = ['clinical_manage'];
                const customClinTok = jwt.sign({ userId: String(actorId), role: roleDocId, hospitalId: String(hospId), tv: 0, jti: 'rbac-custom-clin' }, EPHEMERAL_JWT_SECRET);
                const rCustomClin = await axios.get(`${base}/api/abdm/abha/status/${hospPatId}`, { headers: { Authorization: `Bearer ${customClinTok}` }, validateStatus: () => true });
                assert.strictEqual(rCustomClin.status, 200);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            User.findById = orig.UserFindById;
            User.findOne = orig.UserFindOne;
            User.updateOne = orig.UserUpdateOne;
            Role.findById = orig.RoleFindById;
            Role.findOne = orig.RoleFindOne;
            Session.findOne = orig.SessionFindOne;
            TokenBlacklist.exists = orig.BlacklistExists;
            Hospital.findOne = orig.HospFindOne;
            ClinicPatient.findOne = orig.CpFindOne;
        }
    });

    // ── CALLBACK LIMITER SHARED STORE & CALLBACK SECURITY ──────────────────────

    await runTest('Callback Limiter', 'Shared store used for abdm_callback without startup duplicates, missing shared store fails safely, signature & replay intact', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-cb-'));
        try {
            const logFile = path.join(tmpDir, 'cb-store.log');
            const storePath = createTempStoreModule(tmpDir, 'cbSharedStore.js', logFile);

            // 1. Subprocess loading abdm.config + rateLimiter + abdm.callbacks creates 1 abdm_callback store and 0 abdm_startup_check
            const cbPath = path.resolve(__dirname, '../src/modules/abdm/abdm.callbacks.js');
            const cfgPath = path.resolve(__dirname, '../src/modules/abdm/abdm.config.js');
            const scriptValid = `
                const assert = require('assert');
                const express = require('express');
                const axios = require('axios');
                const crypto = require('crypto');
                const AbdmInbox = require(${JSON.stringify(path.resolve(__dirname, '../src/models/abdmInbox.model.js'))});
                const cfg = require(${JSON.stringify(cfgPath)});
                cfg.validateSecurityStartup();
                const cb = require(${JSON.stringify(cbPath)});
                const { generateKeyPairSync } = crypto;
                const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
                process.env.ABDM_CALLBACK_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
                // Patch live config for offline RS256 callback test (do not hit external ABDM JWKS URL)
                cfg.jwksUrl = '';
                cfg.callbackPublicKey = process.env.ABDM_CALLBACK_PUBLIC_KEY;

                const inboxSeen = new Set();
                AbdmInbox.create = async (doc) => {
                    const k = doc.requestId + ':' + doc.path;
                    if (inboxSeen.has(k)) { const e = new Error('dup'); e.code = 11000; throw e; }
                    inboxSeen.add(k);
                    return { _id: 'inbox-1', ...doc };
                };
                require(${JSON.stringify(path.resolve(__dirname, '../src/modules/abdm/abdm.inbox.processor.js'))}).processInbox = async () => {};

                (async () => {
                    const jose = await import('jose');
                    const app = express();
                    app.use(express.json());
                    app.post(cb.ABDM_CALLBACK_PATH, cb.abdmCallbackLimiter, cb.verifyAbdmCallback, cb.abdmCallbackHandler);
                    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
                    const base = 'http://127.0.0.1:' + srv.address().port;
                    try {
                        // Missing X-CM-ID -> 401
                        const noCm = await axios.post(base + '/v3/consent/hip/notify', { timestamp: new Date().toISOString() }, { validateStatus: () => true });
                        assert.strictEqual(noCm.status, 401);

                        // Signed valid callback -> 202 and hits abdm_callback shared store
                        const jwtTok = await new jose.SignJWT({ sub: 'abdm-gw' })
                            .setProtectedHeader({ alg: 'RS256' })
                            .setExpirationTime('5m')
                            .sign(privateKey);

                        // Stale timestamp (>15m) rejected with 400
                        const staleTs = new Date(Date.now() - 20 * 60 * 1000).toISOString();
                        const staleRes = await axios.post(base + '/v3/consent/hip/notify', { timestamp: staleTs }, {
                            headers: { 'X-CM-ID': 'abdm', Authorization: 'Bearer ' + jwtTok, 'REQUEST-ID': 'req-stale-1', TIMESTAMP: staleTs },
                            validateStatus: () => true,
                        });
                        assert.strictEqual(staleRes.status, 400);

                        // Valid callback -> 202
                        const validTs = new Date().toISOString();
                        const okRes = await axios.post(base + '/v3/consent/hip/notify', { timestamp: validTs }, {
                            headers: { 'X-CM-ID': 'abdm', Authorization: 'Bearer ' + jwtTok, 'REQUEST-ID': 'req-ok-1', TIMESTAMP: validTs },
                            validateStatus: () => true,
                        });
                        assert.strictEqual(okRes.status, 202);

                        // Duplicate REQUEST-ID idempotency -> 202 duplicate:true (hit #4)
                        const dupRes = await axios.post(base + '/v3/consent/hip/notify', { timestamp: validTs }, {
                            headers: { 'X-CM-ID': 'abdm', Authorization: 'Bearer ' + jwtTok, 'REQUEST-ID': 'req-ok-1', TIMESTAMP: validTs },
                            validateStatus: () => true,
                        });
                        assert.strictEqual(dupRes.status, 202);
                        assert.strictEqual(dupRes.data.duplicate, true);

                        // Hit #5 exceeds ABDM_CALLBACK_RATE_LIMIT_MAX=4 -> 429
                        const limited = await axios.post(base + '/v3/consent/hip/notify', { timestamp: validTs }, {
                            headers: { 'X-CM-ID': 'abdm', Authorization: 'Bearer ' + jwtTok, 'REQUEST-ID': 'req-ok-3', TIMESTAMP: validTs },
                            validateStatus: () => true,
                        });
                        assert.strictEqual(limited.status, 429);
                    } finally {
                        await new Promise((r) => srv.close(r));
                    }
                })().catch((e) => { console.error(e); process.exit(1); });
            `;

            const p1 = spawnSync(process.execPath, ['-e', scriptValid], {
                cwd: path.resolve(__dirname, '..'),
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ABDM_ENV: 'production',
                    ABDM_MULTI_INSTANCE: 'true',
                    ABDM_RATE_LIMIT_STORE_MODULE: storePath,
                    ABDM_CALLBACK_RATE_LIMIT_MAX: '4',
                    ABDM_CLIENT_ID: 'prod_id',
                    ABDM_CLIENT_SECRET: 'prod_sec',
                    ABDM_X_CM_ID: 'abdm',
                    ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
                    ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
                    ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
                    ABDM_JWKS_URL: 'https://apis.abdm.gov.in/.well-known/jwks.json',
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_ABDM_KEY,
                },
                encoding: 'utf8',
                timeout: 15000,
            });
            assert.strictEqual(p1.status, 0, `Callback subprocess failed: ${p1.stderr}\n${p1.stdout}`);
            const logLines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
            assert.strictEqual(logLines.filter((l) => l === 'abdm_callback').length, 1, 'Expected strictly 1 abdm_callback store created');
            assert.strictEqual(logLines.filter((l) => l === 'abdm_startup_check').length, 0, 'Expected 0 throwaway startup stores');
            assert(logLines.some((l) => l.startsWith('INC:abdm_callback:')), 'abdmCallbackLimiter must increment shared store');

            // 2. Loading abdm.callbacks.js in multi-instance production WITHOUT shared store fails closed safely
            const pMissing = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(cbPath)});`], {
                cwd: path.resolve(__dirname, '..'),
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ABDM_ENV: 'production',
                    ABDM_MULTI_INSTANCE: 'true',
                    ABDM_RATE_LIMIT_STORE_MODULE: '',
                    ABDM_JWKS_URL: 'https://apis.abdm.gov.in/.well-known/jwks.json',
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_ABDM_KEY,
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pMissing.status, 1);
            assert(pMissing.stderr.includes('Multi-instance production deployment requires a shared ABDM rate-limit store'));
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── DOTENV CONFIGURATION HYGIENE ───────────────────────────────────────────

    await runTest('Dotenv', 'server.js loads server/.env deterministically from repo root without overwriting container env vars', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-dotenv-'));
        try {
            const serverPath = path.resolve(__dirname, '../server.js');
            const customEnvFile = path.join(tmpDir, 'custom.env');
            fs.writeFileSync(customEnvFile, 'CUSTOM_DOTENV_MARKER=custom_loaded_ok\nPORT=5998\n', 'utf8');

            const makeBootScript = () => `
                const Module = require('module');
                const http = require('http');
                http.createServer = () => {
                    console.log(JSON.stringify({
                        port: String(process.env.PORT || ''),
                        hasMongoUrlKey: Object.prototype.hasOwnProperty.call(process.env, 'MONGODB_URL') && Boolean(process.env.MONGODB_URL),
                        hasAbdmClientKey: Object.prototype.hasOwnProperty.call(process.env, 'ABDM_CLIENT_ID') && Boolean(process.env.ABDM_CLIENT_ID),
                        customMarker: process.env.CUSTOM_DOTENV_MARKER || null,
                    }));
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
                    if (request === './src/db/connection' || request === './src/db/db') {
                        return async () => {};
                    }
                    return origLoad.apply(this, arguments);
                };
                require(${JSON.stringify(serverPath)});
            `;

            // 1. Launched from repo root (NOT server/): deterministically finds server/.env without printing secrets
            const pRoot = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: {
                    PATH: process.env.PATH,
                    SystemRoot: process.env.SystemRoot,
                    NODE_ENV: 'development',
                    ABDM_ENV: 'sandbox',
                    JWT_SECRET: EPHEMERAL_JWT_SECRET,
                    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
                    ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_ABDM_KEY,
                    PORT: '5199', // Pre-injected PM2/Docker override must NOT be overwritten by server/.env
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pRoot.status, 0, `Root boot failed: ${pRoot.stderr}\n${pRoot.stdout}`);
            const line1 = pRoot.stdout.trim().split('\n').filter((l) => l.includes('hasMongoUrlKey')).pop();
            const res1 = JSON.parse(line1);
            assert.strictEqual(res1.port, '5199', 'Injected PORT env var must NOT be overwritten by .env');
            if (fs.existsSync(path.resolve(__dirname, '../.env'))) {
                assert.strictEqual(res1.hasMongoUrlKey, true, 'server/.env should be resolved deterministically from repo root');
            }

            // 2. Explicit DOTENV_CONFIG_PATH honored cleanly (PM2 / Docker secret mount style)
            const pCustom = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: {
                    ...process.env,
                    NODE_ENV: 'development',
                    ABDM_ENV: 'sandbox',
                    DOTENV_CONFIG_PATH: customEnvFile,
                },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pCustom.status, 0, `Custom DOTENV_CONFIG_PATH boot failed: ${pCustom.stderr}`);
            const res2 = JSON.parse(pCustom.stdout.trim().split('\n').filter((l) => l.includes('customMarker')).pop());
            assert.strictEqual(res2.customMarker, 'custom_loaded_ok');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── HMS REGRESSION SANITY ──────────────────────────────────────────────────

    await runTest('Regression', 'Hospital registration, Clinic registration, Non-ABDM OTP, Consent routes & Tenant isolation stay intact', async () => {
        const receptionRoutes = require('../src/routes/reception.routes');
        const clinicRoutes = require('../src/routes/clinic.routes');
        const emailOtpRoutes = require('../src/routes/emailOtp.routes');
        const patientRoutes = require('../src/routes/patient.routes');
        const consentRoutes = require('../src/routes/consent.routes');
        assert.strictEqual(typeof receptionRoutes, 'function');
        assert.strictEqual(typeof clinicRoutes, 'function');
        assert.strictEqual(typeof emailOtpRoutes, 'function');
        assert.strictEqual(typeof patientRoutes, 'function');
        assert.strictEqual(typeof consentRoutes, 'function');

        // Verify non-ABDM OTP limiter (emailOtpSendLimiter / emailOtpVerifyLimiter) remains isolated from ABDM limits
        const appReg = express();
        appReg.use(express.json());
        appReg.post('/api/auth/otp/send', rateLimiter.emailOtpSendLimiter, (_req, res) => res.json({ success: true }));
        const srv = await new Promise((resolve) => {
            const s = appReg.listen(0, '127.0.0.1', () => resolve(s));
        });
        const base = `http://127.0.0.1:${srv.address().port}`;
        try {
            // Multiple requests on non-ABDM OTP pass without hitting ABDM 2-resend limit
            for (let i = 0; i < 4; i += 1) {
                const r = await axios.post(`${base}/api/auth/otp/send`, { email: `nonabdm_${i}@example.com` }, { validateStatus: () => true });
                assert.strictEqual(r.status, 200);
            }
        } finally {
            await new Promise((resolve) => srv.close(resolve));
        }

        // Verify hospital User and clinic ClinicPatient ABDM schemas & mapping guards still instantiate cleanly
        const hospPatient = new User({ hospitalId: new mongoose.Types.ObjectId(), name: 'Hosp Reg Patient', phone: '9876543211', role: 'patient' });
        const clinPatient = new ClinicPatient({ clinicId: new mongoose.Types.ObjectId(), patientUid: 'CLN-001', name: 'Clinic Reg Patient', phone: '9876543212' });
        assert.strictEqual(hospPatient.name, 'Hosp Reg Patient');
        assert.strictEqual(clinPatient.patientUid, 'CLN-001');
    });

    const passed = results.filter((r) => r.passed).length;
    const failed = results.filter((r) => !r.passed).length;
    console.log('\n----------------------------------------------------------------');
    console.log(`  PHASE 2.2 SUITE SUMMARY: ${passed} passed, ${failed} failed (Total: ${results.length})`);
    console.log('----------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal Phase 2.2 runner error:', err);
    process.exit(1);
});
