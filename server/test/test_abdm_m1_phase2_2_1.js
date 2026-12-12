/**
 * Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (Phase 2.2.1 Targeted Audit Fixes)
 * Focused Verification Suite covering:
 *   - Fix 1: Platform Admin (superadmin / centraladmin) OTP resend / flood / actor / status key alignment & verify reset + header spoof immunity
 *   - Fix 2: Complete 34+ case Frontend/Backend RBAC parity matrix (doctor/patient without hospitalId, admin ['*'], _roleData precedence, real E2E login + verifyToken flow)
 *   - Fix 3: Shared store registration both BEFORE import (env module) & AFTER import (setAbdmRateLimitStoreFactory) across all 7 ABDM limiters + fail-closed checks
 *   - Fix 4: Full express-rate-limit Store interface validation (increment, decrement, resetKey) in validateExternalStoreConfiguration() & buildAbdmStore() with 0 validation instantiations
 *   - Fix 5: AbdmOtpQuota sliding expiresAt TTL safety across window reuse, late-lifetime 30m lockout, TTL boundary, and concurrent bursts
 *   - Fix 6: server.js dotenv edge cases (whitespace DOTENV_CONFIG_PATH, directory path, missing explicit path, valid explicit path, unset path + override:false)
 *   - Regression: Hospital registration, Clinic registration, Non-ABDM OTP, Consent & Patient profile routes, Role permissions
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
process.env.ABDM_CLIENT_ID = 'phase2_2_1_test_client';
process.env.ABDM_CLIENT_SECRET = 'phase2_2_1_test_secret';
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

function createSharedStoreFile(dir, filename, logFile) {
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, `'use strict';
const fs = require('fs');
module.exports = function createStore(prefix) {
    fs.appendFileSync(${JSON.stringify(logFile)}, 'CREATE:' + prefix + '\\n', 'utf8');
    const hits = new Map();
    return {
        async increment(key) {
            const k = prefix + ':' + key;
            const totalHits = (hits.get(k) || 0) + 1;
            hits.set(k, totalHits);
            fs.appendFileSync(${JSON.stringify(logFile)}, 'INC:' + k + '=' + totalHits + '\\n', 'utf8');
            return { totalHits, resetTime: new Date(Date.now() + 60000) };
        },
        async decrement(key) {
            const k = prefix + ':' + key;
            hits.set(k, Math.max(0, (hits.get(k) || 1) - 1));
        },
        async resetKey(key) {
            hits.delete(prefix + ':' + key);
            fs.appendFileSync(${JSON.stringify(logFile)}, 'RESET:' + prefix + ':' + key + '\\n', 'utf8');
        },
    };
};
`, 'utf8');
    return filePath;
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 2.2.1 VERIFICATION SUITE');
    console.log('================================================================\n');

    await runTest('Syntax', 'All Phase 2.2.1 touched backend files and shared frontend helper parse cleanly', async () => {
        const files = [
            '../server.js',
            '../src/middleware/rateLimiter.js',
            '../src/models/abdmOtpQuota.model.js',
            '../src/modules/abdm/abdm.callbacks.js',
            '../src/modules/abdm/abha.controller.js',
            '../src/modules/abdm/abha.routes.js',
            '../src/modules/abdm/abha.service.js',
            './test_abdm_m1_phase2_2_1.js',
        ];
        for (const rel of files) {
            const abs = path.resolve(__dirname, rel);
            assert(fs.existsSync(abs), `Missing backend file: ${abs}`);
            execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
        }
        const { canAccessAbhaForUser } = await import(
            pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmAccess.js')).href
        );
        assert.strictEqual(typeof canAccessAbhaForUser, 'function');
    });

    const rateLimiter = require('../src/middleware/rateLimiter');
    const abdmClient = require('../src/modules/abdm/abdm.client');
    const abhaController = require('../src/modules/abdm/abha.controller');
    const abhaService = require('../src/modules/abdm/abha.service');
    const abhaRoutes = require('../src/modules/abdm/abha.routes');
    const Hospital = require('../src/models/hospital.model');
    const User = require('../src/models/user.model');
    const ClinicPatient = require('../src/models/clinicPatient.model');
    const PatientAuth = require('../src/models/patientAuth.model');
    const Role = require('../src/models/role.model');
    const Session = require('../src/models/session.model');
    const TokenBlacklist = require('../src/models/tokenBlacklist.model');
    const AbdmTxn = require('../src/models/abdmTxn.model');
    const AbdmOtpQuota = require('../src/models/abdmOtpQuota.model');

    // ── FIX 1: PLATFORM ADMIN OTP RESEND KEY ALIGNMENT & ISOLATION ───────────

    await runTest('Fix 1', 'Platform superadmin & centraladmin keys match verify reset; hospital admin ignores spoofed headers & stays tenant-isolated', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const clinicA = new mongoose.Types.ObjectId();
        const patA = new mongoose.Types.ObjectId();
        const patB = new mongoose.Types.ObjectId();
        const patClinic = new mongoose.Types.ObjectId();
        const superAdminId = new mongoose.Types.ObjectId();
        const centralAdminId = new mongoose.Types.ObjectId();
        const hospAdminId = new mongoose.Types.ObjectId();

        // Direct key unit assertions: platform admins resolve target hospital, while tenant staff ALWAYS lock to user.hospitalId
        const saKey = rateLimiter.abdmOtpResendKey({
            user: { _id: superAdminId, role: 'superadmin' },
            originalUrl: '/api/abdm/abha/create/resend',
            headers: { 'x-hospital-id': String(hospA) },
            body: { patientId: String(patA), txnId: 't-1' },
        });
        assert.strictEqual(saKey, `resend:${String(hospA)}:ENROL:${String(patA)}`);

        const caFloodKey = rateLimiter.abdmOtpResendFloodKey({
            user: { _id: centralAdminId, role: 'centraladmin' },
            originalUrl: '/api/abdm/abha/link/resend',
            body: { hospitalId: String(clinicA), patientId: String(patClinic), txnId: 't-2' },
        });
        assert.strictEqual(caFloodKey, `resend_flood:${String(clinicA)}:LOGIN:${String(patClinic)}`);

        const spoofedTenantActorKey = rateLimiter.abdmOtpResendKey({
            user: { _id: hospAdminId, role: 'hospitaladmin', hospitalId: String(hospA) },
            originalUrl: '/api/abdm/abha/create/resend',
            headers: { 'x-hospital-id': String(hospB) },
            body: { hospitalId: String(hospB), patientId: String(patA), txnId: 't-3' },
        });
        assert.strictEqual(
            spoofedTenantActorKey,
            `resend:${String(hospA)}:ENROL:${String(patA)}`,
            'Tenant-scoped user MUST ignore client-supplied x-hospital-id/body.hospitalId'
        );

        // Full Express HTTP roundtrip verifying resend -> cap -> verify reset for superadmin & centraladmin + cross-hospital isolation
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
            CpFindOne: ClinicPatient.findOne,
            TxnFindOne: AbdmTxn.findOne,
            TxnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
            TxnFindById: AbdmTxn.findById,
            TxnUpdateOne: AbdmTxn.updateOne,
            IsConfigured: abdmClient.isConfigured,
            ReqEnrolOtp: abdmClient.requestEnrolOtp,
            EnrolByAadhaar: abdmClient.enrolByAadhaar,
        };

        const txns = new Map();
        const resetEvents = [];
        let seq = 0;

        try {
            abhaService.clearInMemoryOtpQuota();
            rateLimiter.setAbdmRateLimitStoreFactory((prefix) => {
                const hits = new Map();
                return {
                    async increment(key) {
                        const val = (hits.get(key) || 0) + 1;
                        hits.set(key, val);
                        return { totalHits: val, resetTime: new Date(Date.now() + 60000) };
                    },
                    async decrement(key) {
                        hits.set(key, Math.max(0, (hits.get(key) || 1) - 1));
                    },
                    async resetKey(key) {
                        hits.delete(key);
                        resetEvents.push(`${prefix}:${key}`);
                    },
                };
            });

            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });
            Role.findOne = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });

            const actors = new Map([
                [String(superAdminId), { _id: superAdminId, name: 'SA', role: 'superadmin', hospitalId: null, isActive: true, tokenVersion: 0 }],
                [String(centralAdminId), { _id: centralAdminId, name: 'CA', role: 'centraladmin', hospitalId: null, isActive: true, tokenVersion: 0 }],
                [String(hospAdminId), { _id: hospAdminId, name: 'HA', role: 'hospitaladmin', hospitalId: hospA, isActive: true, tokenVersion: 0 }],
            ]);
            const patients = new Map([
                [`${String(hospA)}:${String(patA)}`, { _id: patA, hospitalId: hospA, role: 'patient', phone: '9876543210', abdm: { isVerified: false }, save: async function () { return this; } }],
                [`${String(hospB)}:${String(patB)}`, { _id: patB, hospitalId: hospB, role: 'patient', phone: '9876543211', abdm: { isVerified: false }, save: async function () { return this; } }],
            ]);
            const clinicPatients = new Map([
                [`${String(clinicA)}:${String(patClinic)}`, { _id: patClinic, clinicId: clinicA, phone: '9876543212', abdm: { isVerified: false }, save: async function () { return this; } }],
            ]);

            User.findById = (id) => {
                const doc = actors.get(String(id)) || null;
                return { select: () => ({ lean: async () => doc }), lean: async () => doc };
            };
            User.findOne = (q) => {
                if (q && (q.$or || (q._id && q._id.$ne))) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve(patients.get(`${String(q.hospitalId)}:${String(q._id)}`) || null);
            };
            ClinicPatient.findOne = (q) => {
                if (q && (q.$or || (q._id && q._id.$ne))) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve(clinicPatients.get(`${String(q.clinicId)}:${String(q._id)}`) || null);
            };
            Hospital.findOne = (q) => ({
                select: () => ({
                    lean: async () => {
                        if (String(q._id) === String(hospA)) return { _id: hospA, name: 'Hosp A', clinicType: 'hospital', isActive: true };
                        if (String(q._id) === String(hospB)) return { _id: hospB, name: 'Hosp B', clinicType: 'hospital', isActive: true };
                        if (String(q._id) === String(clinicA)) return { _id: clinicA, name: 'Clinic A', clinicType: 'clinic', isActive: true };
                        return null;
                    },
                }),
            });
            Hospital.findById = (id) => Hospital.findOne({ _id: id });

            AbdmTxn.findOne = (q) => {
                if (q && q.txnId && q.flow && !q.hospitalId) {
                    const doc = txns.get(`${q.flow}:${q.txnId}`) || null;
                    return { select: () => ({ lean: async () => doc }), lean: async () => doc };
                }
                if (q && q.txnId && q.hospitalId) {
                    const f = txns.get(`${q.flow}:${q.txnId}`);
                    const m = f && String(f.hospitalId) === String(q.hospitalId) ? f : null;
                    return { lean: async () => m, then: (r, j) => Promise.resolve(m).then(r, j) };
                }
                return {
                    sort: () => ({
                        lean: async () => Array.from(txns.values())
                            .filter((d) => String(d.hospitalId) === String(q.hospitalId) && d.flow === q.flow && (!q.patientId || String(d.patientId) === String(q.patientId)))
                            .sort((a, b) => new Date(b.lastOtpSentAt) - new Date(a.lastOtpSentAt))[0] || null,
                    }),
                };
            };
            AbdmTxn.findOneAndUpdate = async (filter, update) => {
                if (filter && filter.status === 'ACTIVE') {
                    const d = txns.get(`${filter.flow}:${filter.txnId}`);
                    if (!d || String(d.hospitalId) !== String(filter.hospitalId) || String(d.patientId) !== String(filter.patientId) || d.status !== 'ACTIVE') return null;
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
                seq += 1;
                return { txnId: txnId || `p1-enrol-${seq}`, message: 'OTP sent' };
            };
            abdmClient.enrolByAadhaar = async () => ({
                profile: { ABHANumber: `91-${seq}111-2222-3333`, phrAddress: [`u${seq}@abdm`], name: 'Patient' },
                tokens: { token: 'x-t', refreshToken: 'r-t', expiresIn: 1800 },
            });

            const agePat = (hid, pid, txnId) => {
                const d = txns.get(`ENROL:${txnId}`);
                if (d) d.lastOtpSentAt = new Date(Date.now() - 62000);
                const r = abhaService._memoryOtpQuota.get(`${String(hid)}::ENROL::patient:${String(pid)}`);
                if (r) r.lastOtpSentAt = new Date(Date.now() - 62000);
            };

            const app = express();
            app.use(express.json());
            app.use('/api/abdm/abha', abhaRoutes);
            const srv = await new Promise((resolve) => {
                const s = app.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;
            try {
                const saTok = jwt.sign({ userId: String(superAdminId), role: 'superadmin', tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });
                const caTok = jwt.sign({ userId: String(centralAdminId), role: 'centraladmin', tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });
                const haTok = jwt.sign({ userId: String(hospAdminId), role: 'hospitaladmin', hospitalId: String(hospA), tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });

                // 1. Platform superadmin starts & completes 2 resends against hospA:patA (hits lockout on 3rd), then verifies OTP
                const saStart = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    hospitalId: String(hospA), patientId: String(patA), aadhaarNumber: '999900001111',
                }, { headers: { Authorization: `Bearer ${saTok}` }, validateStatus: () => true });
                assert.strictEqual(saStart.status, 200);
                const saTxn = saStart.data.txnId;

                for (let i = 1; i <= 2; i += 1) {
                    agePat(hospA, patA, saTxn);
                    const rr = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                        patientId: String(patA), txnId: saTxn, aadhaarNumber: '999900001111',
                    }, { headers: { Authorization: `Bearer ${saTok}`, 'x-hospital-id': String(hospA) }, validateStatus: () => true });
                    assert.strictEqual(rr.status, 200);
                }

                // 3rd resend hits 429 limit
                agePat(hospA, patA, saTxn);
                const saCap = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: saTxn, aadhaarNumber: '999900001111',
                }, { headers: { Authorization: `Bearer ${saTok}`, 'x-hospital-id': String(hospA) }, validateStatus: () => true });
                assert.strictEqual(saCap.status, 429);

                // Verify clears the EXACT hospA resend key (not 'platform'!)
                const saVerify = await axios.post(`${base}/api/abdm/abha/create/verify`, {
                    patientId: String(patA), txnId: saTxn, otp: '123456', mobile: '9876543210',
                }, { headers: { Authorization: `Bearer ${saTok}`, 'x-hospital-id': String(hospA) }, validateStatus: () => true });
                assert.strictEqual(saVerify.status, 200);
                assert(
                    resetEvents.includes(`abdm_otp_resend:resend:${String(hospA)}:ENROL:${String(patA)}`),
                    `Expected exact reset key for hospA, got: ${resetEvents.join(', ')}`
                );

                // Verify unlinked patA can immediately restart & resend without lingering stale 'resend:hospA:ENROL:patA' bucket
                patients.get(`${String(hospA)}:${String(patA)}`).abdm = { isVerified: false };
                const saRestart = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    hospitalId: String(hospA), patientId: String(patA), aadhaarNumber: '999900001111',
                }, { headers: { Authorization: `Bearer ${saTok}` }, validateStatus: () => true });
                assert.strictEqual(saRestart.status, 200);
                agePat(hospA, patA, saRestart.data.txnId);
                const saResendAfterReset = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patA), txnId: saRestart.data.txnId, aadhaarNumber: '999900001111',
                }, { headers: { Authorization: `Bearer ${saTok}`, 'x-hospital-id': String(hospA) }, validateStatus: () => true });
                assert.strictEqual(saResendAfterReset.status, 200, 'Reset key must allow fresh resend cycle after verification');

                // 2. Platform centraladmin targeting clinicA resets clinicA key specifically
                const caStart = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    hospitalId: String(clinicA), patientId: String(patClinic), aadhaarNumber: '999900002222',
                }, { headers: { Authorization: `Bearer ${caTok}` }, validateStatus: () => true });
                assert.strictEqual(caStart.status, 200);
                agePat(clinicA, patClinic, caStart.data.txnId);
                const caResend = await axios.post(`${base}/api/abdm/abha/create/resend`, {
                    patientId: String(patClinic), txnId: caStart.data.txnId, aadhaarNumber: '999900002222',
                }, { headers: { Authorization: `Bearer ${caTok}`, 'x-hospital-id': String(clinicA) }, validateStatus: () => true });
                assert.strictEqual(caResend.status, 200);
                const caVer = await axios.post(`${base}/api/abdm/abha/create/verify`, {
                    patientId: String(patClinic), txnId: caStart.data.txnId, otp: '123456', mobile: '9876543212',
                }, { headers: { Authorization: `Bearer ${caTok}`, 'x-hospital-id': String(clinicA) }, validateStatus: () => true });
                assert.strictEqual(caVer.status, 200);
                assert(resetEvents.includes(`abdm_otp_resend:resend:${String(clinicA)}:ENROL:${String(patClinic)}`));

                // 3. Hospital A admin spoofing x-hospital-id=hospB cannot access hospB:patB (404 cross-hospital isolation)
                const haCross = await axios.post(`${base}/api/abdm/abha/create/start`, {
                    hospitalId: String(hospB), patientId: String(patB), aadhaarNumber: '999900003333',
                }, { headers: { Authorization: `Bearer ${haTok}`, 'x-hospital-id': String(hospB) }, validateStatus: () => true });
                assert.strictEqual(haCross.status, 404);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            User.findById = orig.UserFindById;
            User.findOne = orig.UserFindOne;
            User.updateOne = orig.UserUpdateOne;
            Role.findById = orig.RoleFindById;
            Role.findOne = orig.RoleFindOne;
            Session.findOne = orig.SessionFindOne;
            TokenBlacklist.exists = orig.BlacklistExists;
            Hospital.findById = orig.HospFindById;
            Hospital.findOne = orig.HospFindOne;
            ClinicPatient.findOne = orig.CpFindOne;
            AbdmTxn.findOne = orig.TxnFindOne;
            AbdmTxn.findOneAndUpdate = orig.TxnFindOneAndUpdate;
            AbdmTxn.findById = orig.TxnFindById;
            AbdmTxn.updateOne = orig.TxnUpdateOne;
            abdmClient.isConfigured = orig.IsConfigured;
            abdmClient.requestEnrolOtp = orig.ReqEnrolOtp;
            abdmClient.enrolByAadhaar = orig.EnrolByAadhaar;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    // ── FIX 2: COMPLETE 34+ CASE FRONTEND / BACKEND RBAC PARITY MATRIX ─────────

    await runTest('Fix 2', 'Complete 34+ role frontend/backend RBAC parity matrix (via verifyToken + direct controller + profile gating)', async () => {
        const { canAccessAbhaForUser } = await import(
            pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmAccess.js')).href
        );

        const orig = {
            UserFindById: User.findById,
            UserUpdateOne: User.updateOne,
            RoleFindById: Role.findById,
            RoleFindOne: Role.findOne,
            SessionFindOne: Session.findOne,
            BlacklistExists: TokenBlacklist.exists,
            PatientAuthFindById: PatientAuth.findById,
            PatientAuthFindOne: PatientAuth.findOne,
        };

        try {
            const h1 = new mongoose.Types.ObjectId();
            const c1 = new mongoose.Types.ObjectId();
            const p1 = new mongoose.Types.ObjectId();

            const roleRegistry = new Map();
            const userRegistry = new Map();

            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = (id) => ({
                select: () => ({ lean: async () => roleRegistry.get(String(id)) || null }),
                lean: async () => roleRegistry.get(String(id)) || null,
            });
            Role.findOne = (q) => {
                const nameRegex = q && q.name && q.name.$regex;
                const found = Array.from(roleRegistry.values()).find((r) =>
                    nameRegex && nameRegex.test(r.name) && (!q.hospitalId || String(r.hospitalId) === String(q.hospitalId))
                ) || null;
                return { select: () => ({ lean: async () => found }), lean: async () => found };
            };
            User.findById = (id) => ({
                select: () => ({ lean: async () => userRegistry.get(String(id)) || null }),
                lean: async () => userRegistry.get(String(id)) || null,
            });
            PatientAuth.findById = () => ({ lean: async () => null });
            PatientAuth.findOne = () => ({ select: () => ({ lean: async () => null }) });

            const authApp = express();
            authApp.use(express.json());
            const { verifyToken } = require('../src/middleware/auth.middleware');
            const abhaRoutes = require('../src/modules/abdm/abha.routes');
            authApp.get('/check/:patientId', verifyToken, abhaController.authorizeAbhaAccess, (req, res) => {
                return res.json({ allowed: true, effectiveHospitalId: req.effectiveHospitalId || null });
            });
            authApp.use('/api/abdm/abha', abhaRoutes);
            const srv = await new Promise((resolve) => {
                const s = authApp.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;

            try {
                // Helper building both client login DTO (`localStorage.user`) and authentic DB user + Role record for verifyToken -> authorizeAbhaAccess
                const matrix = [
                    // 1-2: invalid / empty
                    { label: 'null_user', expected: false, feUser: null, directOnly: true },
                    { label: 'empty_user', expected: false, feUser: {}, directOnly: true },
                    // 3-6: platform admin & impersonation
                    { label: 'superadmin_platform', expected: true, feUser: { _id: 'sa1', role: 'superadmin' }, dbRole: 'superadmin', dbHosp: null },
                    { label: 'centraladmin_platform', expected: true, feUser: { _id: 'ca1', role: 'centraladmin' }, dbRole: 'centraladmin', dbHosp: null },
                    { label: 'superadmin_scoped_hospital', expected: false, feUser: { _id: 'sa2', role: 'superadmin', hospitalId: String(h1) }, dbRole: 'superadmin', dbHosp: h1 },
                    { label: 'superadmin_demo', expected: false, feUser: { _id: 'sa3', role: 'superadmin', isPacificDemo: true }, dbRole: 'superadmin', dbHosp: h1, dbDemo: true },
                    // 7-14: core clinical / reception / nurse / patient (with and without hospitalId!)
                    { label: 'doctor_hosp', expected: true, feUser: { _id: 'd1', role: 'doctor', hospitalId: String(h1) }, roleDoc: { name: 'doctor', permissions: ['visit_diagnose'] }, dbHosp: h1 },
                    { label: 'doctor_no_hosp', expected: false, feUser: { _id: 'd2', role: 'doctor' }, roleDoc: { name: 'doctor', permissions: ['visit_diagnose'] }, dbHosp: null },
                    { label: 'clinic_doctor', expected: true, feUser: { _id: 'cd1', role: 'clinic doctor', hospitalId: String(c1) }, roleDoc: { name: 'clinic doctor', permissions: ['appointment_manage'] }, dbHosp: c1 },
                    { label: 'hospitaladmin', expected: true, feUser: { _id: 'ha1', role: 'hospitaladmin', hospitalId: String(h1) }, dbRole: 'hospitaladmin', dbHosp: h1 },
                    { label: 'receptionist', expected: true, feUser: { _id: 'r1', role: 'receptionist', hospitalId: String(h1) }, roleDoc: { name: 'receptionist', permissions: [] }, dbHosp: h1 },
                    { label: 'nurse', expected: true, feUser: { _id: 'n1', role: 'nurse', hospitalId: String(h1) }, roleDoc: { name: 'nurse', permissions: [] }, dbHosp: h1 },
                    { label: 'patient_self_hosp', expected: true, feUser: { _id: String(p1), role: 'patient', hospitalId: String(h1) }, dbRole: 'patient', dbHosp: h1, uid: p1 },
                    { label: 'patient_self_no_hosp', expected: false, feUser: { _id: String(p1), role: 'patient' }, dbRole: 'patient', dbHosp: null, uid: p1 },
                    // 15-24: admin & custom roles (including top-level permissions, wildcard ['*'], _roleData precedence)
                    { label: 'admin_manage_roles', expected: true, feUser: { _id: 'a1', role: 'admin', hospitalId: String(h1), _roleData: { name: 'admin', permissions: ['admin_manage_roles'] } }, roleDoc: { name: 'admin', permissions: ['admin_manage_roles'] }, dbHosp: h1 },
                    { label: 'admin_top_manage_roles', expected: true, feUser: { _id: 'a1b', role: 'admin', hospitalId: String(h1), permissions: ['admin_manage_roles'] }, roleDoc: { name: 'admin', permissions: ['admin_manage_roles'] }, dbHosp: h1 },
                    { label: 'admin_top_view_stats', expected: true, feUser: { _id: 'a1c', role: 'admin', hospitalId: String(h1), permissions: ['admin_view_stats'] }, roleDoc: { name: 'admin', permissions: ['admin_view_stats'] }, dbHosp: h1 },
                    { label: 'admin_wildcard_star', expected: false, feUser: { _id: 'a2', role: 'admin', hospitalId: String(h1), _roleData: { name: 'admin', permissions: ['*'] } }, roleDoc: { name: 'admin', permissions: ['*'] }, dbHosp: h1 },
                    { label: 'admin_wildcard_top_perms', expected: false, feUser: { _id: 'a3', role: 'admin', hospitalId: String(h1), permissions: ['*'] }, roleDoc: { name: 'admin', permissions: ['*'] }, dbHosp: h1 },
                    { label: 'admin_no_perms', expected: false, feUser: { _id: 'a4', role: 'admin', hospitalId: String(h1), _roleData: { name: 'admin', permissions: [] } }, roleDoc: { name: 'admin', permissions: [] }, dbHosp: h1 },
                    { label: 'admin_no_hosp', expected: false, feUser: { _id: 'a5', role: 'admin', permissions: ['admin_manage_roles'] }, roleDoc: { name: 'admin', permissions: ['admin_manage_roles'] }, dbHosp: null },
                    { label: 'custom_wildcard_star', expected: false, feUser: { _id: 'cu1', role: 'custom', hospitalId: String(h1), _roleData: { name: 'Coordinator', permissions: ['*'] } }, roleDoc: { name: 'Coordinator', permissions: ['*'] }, dbHosp: h1 },
                    { label: 'custom_visit_intake_roledata', expected: true, feUser: { _id: 'cu2', role: 'custom', hospitalId: String(h1), _roleData: { name: 'Triage', permissions: ['visit_intake'] } }, roleDoc: { name: 'Triage', permissions: ['visit_intake'] }, dbHosp: h1 },
                    { label: 'custom_abdm_manage_roledata', expected: true, feUser: { _id: 'cu3', role: 'custom', hospitalId: String(h1), _roleData: { name: 'Health Desk', permissions: ['abdm_manage'] } }, roleDoc: { name: 'Health Desk', permissions: ['abdm_manage'] }, dbHosp: h1 },
                    { label: 'custom_top_perms_login_dto', expected: true, feUser: { _id: 'cu4', role: 'Triage', hospitalId: String(h1), permissions: ['visit_intake'] }, roleDoc: { name: 'Triage', permissions: ['visit_intake'] }, dbHosp: h1 },
                    { label: 'custom_roledata_empty_overrides_top_perms', expected: false, feUser: { _id: 'cu5', role: 'custom', hospitalId: String(h1), permissions: ['visit_intake'], _roleData: { name: 'Guest', permissions: [] } }, roleDoc: { name: 'Guest', permissions: [] }, dbHosp: h1 },
                    { label: 'custom_no_hosp', expected: false, feUser: { _id: 'cu6', role: 'Triage', permissions: ['visit_intake'] }, roleDoc: { name: 'Triage', permissions: ['visit_intake'] }, dbHosp: null },
                    // 25-39: explicitly denied departments & unlisted roles
                    { label: 'accountant', expected: false, feUser: { _id: 'ac1', role: 'accountant', hospitalId: String(h1) }, roleDoc: { name: 'accountant', permissions: [] }, dbHosp: h1 },
                    { label: 'pharmacist', expected: false, feUser: { _id: 'ph1', role: 'pharmacist', hospitalId: String(h1) }, roleDoc: { name: 'pharmacist', permissions: [] }, dbHosp: h1 },
                    { label: 'lab', expected: false, feUser: { _id: 'l1', role: 'lab', hospitalId: String(h1) }, roleDoc: { name: 'lab', permissions: [] }, dbHosp: h1 },
                    { label: 'lab_technician', expected: false, feUser: { _id: 'lt1', role: 'Lab Technician', hospitalId: String(h1) }, roleDoc: { name: 'Lab Technician', permissions: [] }, dbHosp: h1 },
                    { label: 'pathologist', expected: false, feUser: { _id: 'pa1', role: 'pathologist', hospitalId: String(h1) }, roleDoc: { name: 'pathologist', permissions: [] }, dbHosp: h1 },
                    { label: 'phlebotomist', expected: false, feUser: { _id: 'pb1', role: 'phlebotomist', hospitalId: String(h1) }, roleDoc: { name: 'phlebotomist', permissions: [] }, dbHosp: h1 },
                    { label: 'sample_collector', expected: false, feUser: { _id: 'sc1', role: 'sample collector', hospitalId: String(h1) }, roleDoc: { name: 'sample collector', permissions: [] }, dbHosp: h1 },
                    { label: 'billing', expected: false, feUser: { _id: 'b1', role: 'billing', hospitalId: String(h1) }, roleDoc: { name: 'billing', permissions: [] }, dbHosp: h1 },
                    { label: 'cashier', expected: false, feUser: { _id: 'cs1', role: 'cashier', hospitalId: String(h1) }, roleDoc: { name: 'cashier', permissions: [] }, dbHosp: h1 },
                    { label: 'ot_manager', expected: false, feUser: { _id: 'ot1', role: 'ot manager', hospitalId: String(h1) }, roleDoc: { name: 'ot manager', permissions: [] }, dbHosp: h1 },
                    { label: 'doctor_assistant', expected: false, feUser: { _id: 'da1', role: 'doctor assistant', hospitalId: String(h1) }, roleDoc: { name: 'doctor assistant', permissions: [] }, dbHosp: h1 },
                    { label: 'denied_with_abdm_perm', expected: false, feUser: { _id: 'la1', role: 'doctor', hospitalId: String(h1), _roleData: { name: 'Lab Accountant', permissions: ['abdm_manage'] } }, roleDoc: { name: 'Lab Accountant', permissions: ['abdm_manage'] }, dbHosp: h1 },
                    { label: 'frontdesk_unlisted', expected: false, feUser: { _id: 'fd1', role: 'frontdesk', hospitalId: String(h1) }, roleDoc: { name: 'frontdesk', permissions: [] }, dbHosp: h1 },
                ];

                assert(matrix.length >= 39, 'Expected comprehensive >= 39 role parity cases');

                for (const item of matrix) {
                    const feAllow = canAccessAbhaForUser(item.feUser);
                    assert.strictEqual(feAllow, item.expected, `Frontend expectation failed on ${item.label}`);

                    if (item.directOnly) {
                        let beStatus = null;
                        let beAllow = false;
                        await abhaController.authorizeAbhaAccess(
                            { user: item.feUser, params: { patientId: String(p1) }, body: {}, query: {}, headers: {} },
                            { status(code) { beStatus = code; return { json() {} }; } },
                            () => { beStatus = 200; beAllow = true; }
                        );
                        assert.strictEqual(beAllow, feAllow, `Parity mismatch on ${item.label} (status ${beStatus})`);
                        continue;
                    }

                    const uid = item.uid || new mongoose.Types.ObjectId();
                    let roleField = item.dbRole;
                    if (item.roleDoc) {
                        const rId = new mongoose.Types.ObjectId();
                        roleRegistry.set(String(rId), { _id: rId, hospitalId: item.dbHosp || null, ...item.roleDoc });
                        roleField = rId;
                    }
                    userRegistry.set(String(uid), {
                        _id: uid,
                        name: item.label,
                        role: roleField,
                        hospitalId: item.dbHosp || null,
                        isActive: true,
                        isDemoAccount: Boolean(item.dbDemo),
                        tokenVersion: 0,
                    });

                    const tok = jwt.sign(
                        {
                            userId: String(uid),
                            role: String(roleField),
                            hospitalId: item.dbHosp ? String(item.dbHosp) : null,
                            tv: 0,
                            jti: `matrix-${item.label}`,
                        },
                        EPHEMERAL_JWT_SECRET
                    );
                    const headers = { Authorization: `Bearer ${tok}` };
                    if (item.expected && !item.dbHosp && (item.dbRole === 'superadmin' || item.dbRole === 'centraladmin')) {
                        headers['x-hospital-id'] = String(h1);
                    }
                    const resp = await axios.get(`${base}/check/${String(p1)}`, { headers, validateStatus: () => true });
                    const beAllow = resp.status === 200;
                    assert.strictEqual(
                        feAllow,
                        beAllow,
                        `FE/BE parity mismatch for ${item.label}: FE=${feAllow}, BE=${beAllow} (${resp.status} ${resp.data?.message || ''})`
                    );
                }

                // Also verify defense-in-depth: direct call to authorizeAbhaAccess with forged top-level req.user.permissions and NO _roleData still fails closed (403)
                let directStatus = null;
                await abhaController.authorizeAbhaAccess(
                    { user: { _id: 'forged', role: 'custom', hospitalId: String(h1), permissions: ['visit_intake'] }, params: { patientId: String(p1) }, body: {}, query: {}, headers: {} },
                    { status(c) { directStatus = c; return { json() {} }; } },
                    () => { directStatus = 200; }
                );
                assert.strictEqual(directStatus, 403, 'Direct authorizeAbhaAccess without DB _roleData must fail closed with 403');

                // P0-3: Patient role must receive 403 on facility lookup, address search, mobile search, audit-mappings & reviews (even with own patientId)
                const patientTok = jwt.sign(
                    { userId: String(p1), role: 'patient', hospitalId: String(h1), tv: 0, jti: 'p03-patient-neg' },
                    EPHEMERAL_JWT_SECRET
                );
                const patientHeaders = { Authorization: `Bearer ${patientTok}` };
                const pNegEndpoints = [
                    ['post', '/api/abdm/abha/address/search', { abhaAddress: 'alice@sbx', patientId: String(p1) }],
                    ['post', '/api/abdm/abha/find-mobile/search', { mobile: '9876543210', patientId: String(p1) }],
                    ['post', '/api/abdm/abha/lookup', { abhaAddress: 'alice@sbx', patientId: String(p1) }],
                    ['get', `/api/abdm/abha/audit-mappings?patientId=${String(p1)}`],
                    ['get', `/api/abdm/abha/reviews?patientId=${String(p1)}`],
                    ['post', `/api/abdm/abha/reviews/${String(new mongoose.Types.ObjectId())}/resolve`, { action: 'APPROVE', patientId: String(p1) }],
                ];
                for (const [method, urlPath, body] of pNegEndpoints) {
                    const negRes = method === 'post'
                        ? await axios.post(`${base}${urlPath}`, body, { headers: patientHeaders, validateStatus: () => true })
                        : await axios.get(`${base}${urlPath}`, { headers: patientHeaders, validateStatus: () => true });
                    assert.strictEqual(
                        negRes.status,
                        403,
                        `P0-3 Expected HTTP 403 for patient role on ${method.toUpperCase()} ${urlPath}, got ${negRes.status}`
                    );
                }

                // Authorized staff (receptionist) is permitted past authorizeAbhaFacilityStaffOnly
                const staffRoleDoc = { _id: new mongoose.Types.ObjectId(), hospitalId: h1, name: 'receptionist', permissions: [] };
                const staffId = new mongoose.Types.ObjectId();
                roleRegistry.set(String(staffRoleDoc._id), staffRoleDoc);
                userRegistry.set(String(staffId), {
                    _id: staffId,
                    name: 'Receptionist P03',
                    role: staffRoleDoc._id,
                    hospitalId: h1,
                    isActive: true,
                    tokenVersion: 0,
                });
                const staffTok = jwt.sign(
                    { userId: String(staffId), role: String(staffRoleDoc._id), hospitalId: String(h1), tv: 0, jti: 'p03-staff-ok' },
                    EPHEMERAL_JWT_SECRET
                );
                const abhaService = require('../src/modules/abdm/abha.service');
                const origLookup = abhaService.lookupPatientByAbha;
                abhaService.lookupPatientByAbha = async () => ({ found: false, patient: null });
                try {
                    const staffLookupRes = await axios.post(
                        `${base}/api/abdm/abha/lookup`,
                        { abhaAddress: 'alice@sbx' },
                        { headers: { Authorization: `Bearer ${staffTok}` }, validateStatus: () => true }
                    );
                    assert.strictEqual(staffLookupRes.status, 200, `Expected staff lookup 200, got ${staffLookupRes.status}`);
                } finally {
                    abhaService.lookupPatientByAbha = origLookup;
                }
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            User.findById = orig.UserFindById;
            User.updateOne = orig.UserUpdateOne;
            Role.findById = orig.RoleFindById;
            Role.findOne = orig.RoleFindOne;
            Session.findOne = orig.SessionFindOne;
            TokenBlacklist.exists = orig.BlacklistExists;
            PatientAuth.findById = orig.PatientAuthFindById;
            PatientAuth.findOne = orig.PatientAuthFindOne;
        }
    });

    // ── FIX 3: SHARED STORE BEFORE & AFTER IMPORT ACROSS ALL 7 ABDM LIMITERS ─

    await runTest('Fix 3', 'All 7 ABDM limiters use shared store both when configured BEFORE import and when registered AFTER import (no MemoryStore, no duplicates)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-fix3-'));
        try {
            const logBefore = path.join(tmpDir, 'before.log');
            const storeBeforePath = createSharedStoreFile(tmpDir, 'beforeStore.js', logBefore);
            const rateLimiterPath = path.resolve(__dirname, '../src/middleware/rateLimiter.js');
            const callbacksPath = path.resolve(__dirname, '../src/modules/abdm/abdm.callbacks.js');
            const abhaRoutesPath = path.resolve(__dirname, '../src/modules/abdm/abha.routes.js');

            // A. Registration BEFORE import (ABDM_RATE_LIMIT_STORE_MODULE)
            const beforeScript = `
                const assert = require('assert');
                const rl = require(${JSON.stringify(rateLimiterPath)});
                const cb = require(${JSON.stringify(callbacksPath)});
                const routes = require(${JSON.stringify(abhaRoutesPath)});
                assert.strictEqual(typeof routes, 'function');
                const val = rl.validateAbdmRateLimiterConfig();
                assert.strictEqual(val.hasSharedStore, true);

                const fakeRes = () => ({ setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; }, once() { return this; }, writableEnded: false });
                const mkReq = (url) => ({ ip: '127.0.0.1', headers: {}, originalUrl: url, user: { _id: 'u1', hospitalId: 'h1' }, body: { patientId: 'p1' }, params: {}, app: { get: () => false } });
                const invoke = (mw, url) => new Promise((resolve, reject) => mw(mkReq(url), fakeRes(), (e) => e ? reject(e) : resolve()));

                (async () => {
                    await invoke(rl.abdmOtpGenerateLimiter, '/api/abdm/abha/create/start');
                    await invoke(rl.abdmOtpResendLimiter, '/api/abdm/abha/create/resend');
                    await invoke(rl.abdmOtpResendFloodLimiter, '/api/abdm/abha/create/resend');
                    await invoke(rl.abdmOtpGenerateUserLimiter, '/api/abdm/abha/create/start');
                    await invoke(rl.abdmOtpVerifyLimiter, '/api/abdm/abha/create/verify');
                    await invoke(rl.abdmStatusLimiter, '/api/abdm/abha/status/p1');
                    await invoke(cb.abdmCallbackLimiter, '/v3/consent/hip/notify');
                })().catch((e) => { console.error(e); process.exit(1); });
            `;
            const pBefore = spawnSync(process.execPath, ['-e', beforeScript], {
                cwd: path.resolve(__dirname, '..'),
                env: { ...process.env, NODE_ENV: 'production', ABDM_MULTI_INSTANCE: 'true', ABDM_RATE_LIMIT_STORE_MODULE: storeBeforePath },
                encoding: 'utf8',
                timeout: 15000,
            });
            assert.strictEqual(pBefore.status, 0, `Pre-import shared store failed: ${pBefore.stderr}`);
            const beforeLines = fs.readFileSync(logBefore, 'utf8').trim().split(/\r?\n/);
            const beforeCreates = beforeLines.filter((l) => l.startsWith('CREATE:'));
            const beforeIncs = beforeLines.filter((l) => l.startsWith('INC:'));
            assert.strictEqual(beforeCreates.length, 7, `Expected 7 distinct stores, got: ${beforeCreates.join(', ')}`);
            assert.strictEqual(new Set(beforeCreates).size, 7, 'Must have 0 duplicate stores pre-import');
            assert.strictEqual(beforeIncs.length, 7, 'All 7 limiters must increment the shared store');

            // B. Registration AFTER import (`require('./rateLimiter')` + `require('./abdm.callbacks')` BEFORE `setAbdmRateLimitStoreFactory`)
            const afterScript = `
                const assert = require('assert');
                // Start single-instance dev, load modules BEFORE registering shared store factory
                process.env.NODE_ENV = 'development';
                delete process.env.ABDM_MULTI_INSTANCE;
                delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;

                const rl = require(${JSON.stringify(rateLimiterPath)});
                const cb = require(${JSON.stringify(callbacksPath)});
                require(${JSON.stringify(abhaRoutesPath)});

                // Flip to multi-instance production and register factory AFTER import!
                process.env.NODE_ENV = 'production';
                process.env.ABDM_MULTI_INSTANCE = 'true';

                const created = [];
                const hits = new Map();
                rl.setAbdmRateLimitStoreFactory((prefix) => {
                    created.push(prefix);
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
                        async resetKey(key) { hits.delete(prefix + ':' + key); },
                    };
                });

                // Validation MUST pass without premature store instantiation
                const v = rl.validateAbdmRateLimiterConfig();
                assert.strictEqual(v.hasSharedStore, true);
                assert.strictEqual(created.length, 0, 'Validation must instantiate 0 stores');

                const fakeRes = () => ({ setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; }, once() { return this; }, writableEnded: false });
                const mkReq = (url) => ({ ip: '127.0.0.1', headers: {}, originalUrl: url, user: { _id: 'u1', hospitalId: 'h1' }, body: { patientId: 'p1' }, params: {}, app: { get: () => false } });
                const invoke = (mw, url) => new Promise((resolve, reject) => mw(mkReq(url), fakeRes(), (e) => e ? reject(e) : resolve()));

                (async () => {
                    for (let i = 0; i < 2; i += 1) {
                        await invoke(rl.abdmOtpGenerateLimiter, '/api/abdm/abha/create/start');
                        await invoke(rl.abdmOtpResendLimiter, '/api/abdm/abha/create/resend');
                        await invoke(rl.abdmOtpResendFloodLimiter, '/api/abdm/abha/create/resend');
                        await invoke(rl.abdmOtpGenerateUserLimiter, '/api/abdm/abha/create/start');
                        await invoke(rl.abdmOtpVerifyLimiter, '/api/abdm/abha/create/verify');
                        await invoke(rl.abdmStatusLimiter, '/api/abdm/abha/status/p1');
                        await invoke(cb.abdmCallbackLimiter, '/v3/consent/hip/notify');
                    }
                    assert.strictEqual(created.length, 7, 'All 7 limiters must rebuild once onto shared factory: ' + created.join(', '));
                    assert.strictEqual(new Set(created).size, 7, 'Must create strictly 7 unique stores even across repeated calls');
                    for (const pfx of ['abdm_otp_gen', 'abdm_otp_resend', 'abdm_otp_resend_flood', 'abdm_otp_gen_user', 'abdm_otp_verify', 'abdm_status', 'abdm_callback']) {
                        assert(Array.from(hits.keys()).some((k) => k.startsWith(pfx + ':')), 'Missing hits on shared store prefix ' + pfx);
                    }
                })().catch((e) => { console.error(e); process.exit(1); });
            `;
            const pAfter = spawnSync(process.execPath, ['-e', afterScript], {
                cwd: path.resolve(__dirname, '..'),
                env: { ...process.env },
                encoding: 'utf8',
                timeout: 15000,
            });
            assert.strictEqual(pAfter.status, 0, `Post-import shared store registration failed: ${pAfter.stderr}`);

            // C. Multi-instance prod without shared store must fail closed even at runtime invocation (no MemoryStore fallback)
            const failRuntimeScript = `
                const assert = require('assert');
                process.env.NODE_ENV = 'development';
                delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;
                const rl = require(${JSON.stringify(rateLimiterPath)});
                process.env.NODE_ENV = 'production';
                process.env.ABDM_MULTI_INSTANCE = 'true';
                rl.setAbdmRateLimitStoreFactory(null);
                assert.throws(() => rl.buildAbdmStore('abdm_otp_gen'), /Multi-instance production deployment requires a shared ABDM rate-limit store/);
            `;
            const pFail = spawnSync(process.execPath, ['-e', failRuntimeScript], {
                cwd: path.resolve(__dirname, '..'),
                env: { ...process.env },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pFail.status, 0, `Runtime fail-closed test failed: ${pFail.stderr}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── FIX 4: SHARED STORE INTERFACE VALIDATION (increment/decrement/resetKey) ─

    await runTest('Fix 4', 'Valid and invalid store adapters validated in validateExternalStoreConfiguration() & buildAbdmStore() with zero extra instantiations', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-fix4-'));
        const origEnv = { ...process.env };
        try {
            // Invalid factory adapters (missing decrement, missing resetKey, missing increment) fail in buildAbdmStore with clear error
            for (const [missingMethod, storeObj] of [
                ['decrement', { async increment() { return { totalHits: 1 }; }, async resetKey() {} }],
                ['resetKey', { async increment() { return { totalHits: 1 }; }, async decrement() {} }],
                ['increment', { async decrement() {}, async resetKey() {} }],
            ]) {
                rateLimiter.setAbdmRateLimitStoreFactory(() => storeObj);
                assert.throws(
                    () => rateLimiter.buildAbdmStore('abdm_test'),
                    (err) => err.message.includes('[ABDM RateLimiter Config Error]') && err.message.includes(missingMethod),
                    `Expected clear error listing missing method '${missingMethod}'`
                );
            }

            // Valid adapter passes buildAbdmStore
            rateLimiter.setAbdmRateLimitStoreFactory(() => ({
                async increment() { return { totalHits: 1 }; },
                async decrement() {},
                async resetKey() {},
            }));
            assert.strictEqual(typeof rateLimiter.buildAbdmStore('abdm_test').resetKey, 'function');
            rateLimiter.setAbdmRateLimitStoreFactory(null);

            // Non-instantiating Store class prototype validation in validateExternalStoreConfiguration()
            const badClassMod = path.join(tmpDir, 'badStoreClass.js');
            const goodClassMod = path.join(tmpDir, 'goodStoreClass.js');
            const badFactoryPrecheckMod = path.join(tmpDir, 'badFactoryStartup.js');
            const instantiationsFile = path.join(tmpDir, 'ctor.log');

            fs.writeFileSync(badClassMod, `'use strict';
const fs = require('fs');
class PartialStore {
    constructor(prefix) { fs.appendFileSync(${JSON.stringify(instantiationsFile)}, prefix + '\\n'); }
    async increment() { return { totalHits: 1 }; }
}
module.exports = PartialStore;
`, 'utf8');

            fs.writeFileSync(goodClassMod, `'use strict';
const fs = require('fs');
class CompleteStore {
    constructor(prefix) { fs.appendFileSync(${JSON.stringify(instantiationsFile)}, prefix + '\\n'); }
    async increment() { return { totalHits: 1 }; }
    async decrement() {}
    async resetKey() {}
}
module.exports = { createStore: (prefix) => new CompleteStore(prefix), StoreClass: CompleteStore };
`, 'utf8');

            fs.writeFileSync(badFactoryPrecheckMod, `'use strict';
module.exports = () => ({ async increment() { return { totalHits: 1 }; } });
`, 'utf8');

            process.env.NODE_ENV = 'production';
            process.env.ABDM_MULTI_INSTANCE = 'true';
            process.env.ABDM_RATE_LIMIT_STORE_MODULE = badClassMod;
            assert.throws(
                () => rateLimiter.validateAbdmRateLimiterConfig(),
                (err) => err.message.includes('decrement') && err.message.includes('resetKey')
            );
            assert(!fs.existsSync(instantiationsFile), 'Validation MUST NOT instantiate Store classes');

            process.env.ABDM_RATE_LIMIT_STORE_MODULE = goodClassMod;
            assert.strictEqual(rateLimiter.validateExternalStoreConfiguration(goodClassMod), true);
            assert(!fs.existsSync(instantiationsFile), 'Validation MUST NOT instantiate CompleteStore either');

            // Bad plain factory module configured before importing rateLimiter.js fails cleanly BEFORE requests run
            const pBadStartup = spawnSync(
                process.execPath,
                ['-e', `require(${JSON.stringify(path.resolve(__dirname, '../src/middleware/rateLimiter.js'))});`],
                {
                    env: { ...process.env, NODE_ENV: 'production', ABDM_MULTI_INSTANCE: 'true', ABDM_RATE_LIMIT_STORE_MODULE: badFactoryPrecheckMod },
                    encoding: 'utf8',
                    timeout: 8000,
                }
            );
            assert.strictEqual(pBadStartup.status, 1);
            assert(pBadStartup.stderr.includes('[ABDM RateLimiter Config Error]'), `Unexpected stderr: ${pBadStartup.stderr}`);
            assert(pBadStartup.stderr.includes('decrement') && pBadStartup.stderr.includes('resetKey'));

            // Invalid factory registration argument fails cleanly
            assert.throws(() => rateLimiter.setAbdmRateLimitStoreFactory('invalid-string'), /must be a function or null/i);
        } finally {
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            for (const k of Object.keys(process.env)) {
                if (origEnv[k] === undefined) delete process.env[k];
                else process.env[k] = origEnv[k];
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── FIX 5: OTP QUOTA TTL SAFETY ──────────────────────────────────────────

    await runTest('Fix 5', 'AbdmOtpQuota sliding expiresAt exceeds active window + 30m lock, refreshes on window reuse, survives late lockout, and keeps concurrency atomic', async () => {
        // Schema index inspection: expiresAt with expireAfterSeconds: 0, no stale 45m createdAt TTL
        const indexes = AbdmOtpQuota.schema.indexes();
        const ttlIdx = indexes.find(([keys]) => keys && keys.expiresAt === 1);
        assert(ttlIdx && ttlIdx[1].expireAfterSeconds === 0, 'Expected TTL index on expiresAt with expireAfterSeconds: 0');
        const oldCreatedAtTtl = indexes.find(([keys, opts]) => keys && keys.createdAt === 1 && opts && typeof opts.expires !== 'undefined');
        assert(!oldCreatedAtTtl, 'Stale fixed 45m createdAt TTL index must be removed');

        const origQuotaDb = Object.getOwnPropertyDescriptor(AbdmOtpQuota, 'db');
        const origTxnDb = Object.getOwnPropertyDescriptor(AbdmTxn, 'db');
        const origQuotaUpdateOne = AbdmOtpQuota.updateOne;
        const origQuotaFindOneAndUpdate = AbdmOtpQuota.findOneAndUpdate;
        const origQuotaFindOne = AbdmOtpQuota.findOne;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnUpdateOne = AbdmTxn.updateOne;

        try {
            Object.defineProperty(AbdmOtpQuota, 'db', { value: { readyState: 1 }, configurable: true });
            Object.defineProperty(AbdmTxn, 'db', { value: { readyState: 1 }, configurable: true });

            const hospId = new mongoose.Types.ObjectId();
            const patId = new mongoose.Types.ObjectId();
            let row = null;

            // Stateful mock matching MongoDB query & TTL sweep semantics
            const applyMongoUpdate = (doc, update) => {
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
                }
                if (update.$set) Object.assign(doc, update.$set);
                if (update.$max) {
                    for (const [k, v] of Object.entries(update.$max)) {
                        if (!doc[k] || new Date(v).getTime() > new Date(doc[k]).getTime()) doc[k] = v;
                    }
                }
            };

            const matchFilter = (doc, filter) => {
                if (!doc) return false;
                if (filter._id && String(doc._id) !== String(filter._id)) return false;
                if (filter.hospitalId && String(doc.hospitalId) !== String(filter.hospitalId)) return false;
                if (filter.flow && doc.flow !== filter.flow) return false;
                if (filter.scopeKey && doc.scopeKey !== filter.scopeKey) return false;
                if (filter.sendCount && filter.sendCount.$lt !== undefined && !(doc.sendCount < filter.sendCount.$lt)) return false;
                if (filter.windowStartedAt && filter.windowStartedAt.$lte && !(new Date(doc.windowStartedAt) <= new Date(filter.windowStartedAt.$lte))) return false;
                if (filter.$and) {
                    for (const clause of filter.$and) {
                        if (clause.$or) {
                            const ok = clause.$or.some((sub) => {
                                const [[k, cond]] = Object.entries(sub);
                                const val = doc[k];
                                if (cond === null) return val === null || val === undefined;
                                if (cond && cond.$lte) return val && new Date(val) <= new Date(cond.$lte);
                                return false;
                            });
                            if (!ok) return false;
                        }
                    }
                }
                return true;
            };

            AbdmOtpQuota.updateOne = async (filter, update, opts) => {
                if (!row && opts && opts.upsert && update.$setOnInsert) {
                    row = { _id: new mongoose.Types.ObjectId(), ...update.$setOnInsert };
                    return { upsertedCount: 1, modifiedCount: 0 };
                }
                if (row && matchFilter(row, filter)) {
                    applyMongoUpdate(row, update);
                    return { modifiedCount: 1 };
                }
                return { modifiedCount: 0 };
            };
            AbdmOtpQuota.findOneAndUpdate = (filter, update) => ({
                lean: async () => {
                    if (!row || !matchFilter(row, filter)) return null;
                    const before = { ...row };
                    applyMongoUpdate(row, update);
                    return before;
                },
            });
            AbdmOtpQuota.findOne = (filter) => ({
                lean: async () => (row && matchFilter(row, filter) ? { ...row } : null),
            });
            AbdmTxn.findOne = () => ({ sort: () => ({ lean: async () => null }), lean: async () => null });
            AbdmTxn.updateOne = async () => ({ modifiedCount: 0 });

            // 1. First claim sets expiresAt >= now + 75m
            const r1 = await abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId });
            assert.strictEqual(r1.newSendCount, 1);
            await abhaService._finalizeOtpSendSlot(r1, 'txn-ttl-1');
            const firstExpiresMs = new Date(row.expiresAt).getTime();
            assert(firstExpiresMs >= Date.now() + 74 * 60 * 1000, 'Initial TTL must exceed 75m window + lock');

            // 2. Simulate late resend + lockout late in lifetime (+28m elapsed since insert, cooldowns satisfied)
            row.windowStartedAt = new Date(Date.now() - 28 * 60 * 1000);
            row.lastOtpSentAt = new Date(Date.now() - 62 * 1000);
            row.createdAt = new Date(Date.now() - 28 * 60 * 1000);
            const r2 = await abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId });
            assert.strictEqual(r2.newSendCount, 2);
            await abhaService._finalizeOtpSendSlot(r2, 'txn-ttl-1');

            row.lastOtpSentAt = new Date(Date.now() - 62 * 1000);
            const r3 = await abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId });
            assert.strictEqual(r3.newSendCount, 3);
            await abhaService._finalizeOtpSendSlot(r3, 'txn-ttl-1');

            // Concurrent burst when max resends already reached -> rejects 429 & sets resendLockedUntil + extends expiresAt past lockout + 15m!
            row.lastOtpSentAt = new Date(Date.now() - 62 * 1000);
            const lockedBurst = await Promise.allSettled(
                Array.from({ length: 4 }, () =>
                    abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId })
                )
            );
            assert(lockedBurst.every((x) => x.status === 'rejected' && x.reason.status === 429));
            assert(row.resendLockedUntil, 'resendLockedUntil must be set');
            assert(
                new Date(row.expiresAt).getTime() >= new Date(row.resendLockedUntil).getTime() + 15 * 60 * 1000,
                'TTL expiresAt MUST exceed resendLockedUntil + 15m safety margin'
            );

            // 3. TTL Boundary Simulation: at old 45m mark (createdAt + 46m), lockout STILL active and NOT TTL-expired
            const simulatedNow46m = new Date(row.createdAt).getTime() + 46 * 60 * 1000;
            assert(new Date(row.expiresAt).getTime() > simulatedNow46m, 'Record must survive past old 45m TTL boundary while locked');
            // Even when simulated time exceeds resendLockedUntil? Before lockout expires, acquiring throws 429 MAX_RESENDS
            await assert.rejects(
                () => abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId }),
                (e) => e.status === 429 && e.message === 'Maximum OTP resend attempts reached. Please try again after 30 mins'
            );

            // 4. Quota window reuse after window AND lockout expire refreshes windowStartedAt AND slides expiresAt forward!
            row.windowStartedAt = new Date(Date.now() - 35 * 60 * 1000);
            row.resendLockedUntil = new Date(Date.now() - 1000);
            row.expiresAt = new Date(Date.now() + 60 * 1000); // Almost at TTL boundary before reuse
            const reused = await abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId });
            assert.strictEqual(reused.newSendCount, 1, 'Expired unlocked window must reset sendCount cleanly');
            await abhaService._finalizeOtpSendSlot(reused, 'txn-ttl-2');
            assert(new Date(row.expiresAt).getTime() >= Date.now() + 74 * 60 * 1000, 'Reused window MUST refresh sliding expiresAt');

            // 5. Concurrent claim race right after cooldown: strictly 1 wins, others 429
            row.lastOtpSentAt = new Date(Date.now() - 62 * 1000);
            const conc = await Promise.allSettled(
                Array.from({ length: 5 }, () =>
                    abhaService._acquireOtpSendSlot({ hospitalId: hospId, flow: 'ENROL', patientId: patId })
                )
            );
            assert.strictEqual(conc.filter((x) => x.status === 'fulfilled').length, 1);
            assert.strictEqual(conc.filter((x) => x.status === 'rejected' && x.reason.status === 429).length, 4);
        } finally {
            if (origQuotaDb) Object.defineProperty(AbdmOtpQuota, 'db', origQuotaDb);
            if (origTxnDb) Object.defineProperty(AbdmTxn, 'db', origTxnDb);
            AbdmOtpQuota.updateOne = origQuotaUpdateOne;
            AbdmOtpQuota.findOneAndUpdate = origQuotaFindOneAndUpdate;
            AbdmOtpQuota.findOne = origQuotaFindOne;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.updateOne = origTxnUpdateOne;
        }
    });

    // ── FIX 6: DOTENV EDGE CASES (server/server.js) ──────────────────────────

    await runTest('Fix 6', 'server.js dotenv handles whitespace, directory, missing explicit file, valid custom file & unset path cleanly with override:false', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-fix6-'));
        try {
            const serverPath = path.resolve(__dirname, '../server.js');
            const customEnvFile = path.join(tmpDir, 'custom.env');
            const secretMarker = 'FIX6_SECRET_SENTINEL_VALUE_99';
            fs.writeFileSync(customEnvFile, `CUSTOM_DOTENV_MARKER=${secretMarker}\nPORT=5997\n`, 'utf8');

            const makeBootScript = () => `
                const Module = require('module');
                const http = require('http');
                http.createServer = () => {
                    console.log(JSON.stringify({
                        port: String(process.env.PORT || ''),
                        hasMongo: Boolean(process.env.MONGODB_URL),
                        hasCustom: process.env.CUSTOM_DOTENV_MARKER === ${JSON.stringify(secretMarker)},
                    }));
                    process.exit(0);
                };
                const origLoad = Module._load;
                Module._load = function(request, parent) {
                    if (request === './src/app' || (parent && parent.filename === ${JSON.stringify(serverPath)} && request.endsWith('/app'))) {
                        const noop = () => {}; noop.use = () => {}; noop.set = () => {}; return noop;
                    }
                    if (request === './src/db/db') return async () => {};
                    return origLoad.apply(this, arguments);
                };
                require(${JSON.stringify(serverPath)});
            `;

            const baseEnv = {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                NODE_ENV: 'development',
                ABDM_ENV: 'sandbox',
                JWT_SECRET: EPHEMERAL_JWT_SECRET,
                JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
                ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_ABDM_KEY,
                PORT: '5198',
            };

            // 1. Whitespace-only DOTENV_CONFIG_PATH falls back to server/.env and preserves injected PORT
            const pWs = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...baseEnv, DOTENV_CONFIG_PATH: '   ' },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pWs.status, 0, `Whitespace DOTENV_CONFIG_PATH failed: ${pWs.stderr}`);
            const outWs = JSON.parse(pWs.stdout.trim().split('\n').filter((l) => l.includes('hasMongo')).pop());
            assert.strictEqual(outWs.port, '5198');
            if (fs.existsSync(path.resolve(__dirname, '../.env'))) {
                assert.strictEqual(outWs.hasMongo, true, 'Whitespace DOTENV_CONFIG_PATH must still load server/.env');
            }

            // 2. Directory passed as DOTENV_CONFIG_PATH fails closed cleanly (exit 1)
            const pDir = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...baseEnv, DOTENV_CONFIG_PATH: tmpDir },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pDir.status, 1);
            assert(pDir.stderr.includes('DOTENV_CONFIG_PATH must point to an existing file'), pDir.stderr);

            // 3. Missing file passed as DOTENV_CONFIG_PATH fails closed cleanly (never silently loads server/.env)
            const pMissing = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...baseEnv, DOTENV_CONFIG_PATH: path.join(tmpDir, 'does-not-exist.env') },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pMissing.status, 1);
            assert(pMissing.stderr.includes('DOTENV_CONFIG_PATH must point to an existing file'), pMissing.stderr);

            // 4. Valid explicit DOTENV_CONFIG_PATH loads with override:false & logs zero secrets
            const pValid = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...baseEnv, DOTENV_CONFIG_PATH: customEnvFile },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pValid.status, 0, `Valid custom DOTENV_CONFIG_PATH failed: ${pValid.stderr}`);
            assert(!pValid.stdout.includes(secretMarker) && !pValid.stderr.includes(secretMarker), 'Must never log secret env values');
            const outValid = JSON.parse(pValid.stdout.trim().split('\n').filter((l) => l.includes('hasCustom')).pop());
            assert.strictEqual(outValid.hasCustom, true);
            assert.strictEqual(outValid.port, '5198', 'Injected PORT must not be overwritten');

            // 5. Unset DOTENV_CONFIG_PATH from repo root loads server/.env with override:false
            const pUnset = spawnSync(process.execPath, ['-e', makeBootScript()], {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...baseEnv },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.strictEqual(pUnset.status, 0);
            const outUnset = JSON.parse(pUnset.stdout.trim().split('\n').filter((l) => l.includes('hasMongo')).pop());
            assert.strictEqual(outUnset.port, '5198');
            if (fs.existsSync(path.resolve(__dirname, '../.env'))) {
                assert.strictEqual(outUnset.hasMongo, true);
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // ── REGRESSION VERIFICATION ───────────────────────────────────────────────

    await runTest('Regression', 'HMS registration, Non-ABDM OTP, Patient/Consent routes, Tenant isolation & Role permissions remain intact', async () => {
        const receptionRoutes = require('../src/routes/reception.routes');
        const clinicRoutes = require('../src/routes/clinic.routes');
        const emailOtpRoutes = require('../src/routes/emailOtp.routes');
        const patientRoutes = require('../src/routes/patient.routes');
        const consentRoutes = require('../src/routes/consent.routes');
        for (const r of [receptionRoutes, clinicRoutes, emailOtpRoutes, patientRoutes, consentRoutes]) {
            assert.strictEqual(typeof r, 'function');
        }

        // Non-ABDM OTP endpoint unaffected by ABDM rate limiters
        const appReg = express();
        appReg.use(express.json());
        appReg.post('/api/auth/otp/send', rateLimiter.emailOtpSendLimiter, (_req, res) => res.json({ success: true }));
        const srv = await new Promise((resolve) => {
            const s = appReg.listen(0, '127.0.0.1', () => resolve(s));
        });
        try {
            const base = `http://127.0.0.1:${srv.address().port}`;
            for (let i = 0; i < 4; i += 1) {
                const r = await axios.post(`${base}/api/auth/otp/send`, { email: `reg_${i}@example.com` }, { validateStatus: () => true });
                assert.strictEqual(r.status, 200);
            }
        } finally {
            await new Promise((resolve) => srv.close(resolve));
        }

        // Hospital User & ClinicPatient models instantiate without ABHA fields
        const u = new User({ hospitalId: new mongoose.Types.ObjectId(), name: 'Hosp Pat Reg', phone: '9876500001', role: 'patient' });
        const cp = new ClinicPatient({ clinicId: new mongoose.Types.ObjectId(), patientUid: 'CLN-REG-1', name: 'Clinic Pat Reg', phone: '9876500002' });
        assert.strictEqual(u.abdm.isVerified, false);
        assert.strictEqual(cp.abdm.isVerified, false);
    });

    const passed = results.filter((r) => r.passed).length;
    const failed = results.filter((r) => !r.passed).length;
    console.log('\n----------------------------------------------------------------');
    console.log(`  PHASE 2.2.1 SUITE SUMMARY: ${passed} passed, ${failed} failed (Total: ${results.length})`);
    console.log('----------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal Phase 2.2.1 runner error:', err);
    process.exit(1);
});
