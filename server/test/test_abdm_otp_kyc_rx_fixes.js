'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { pathToFileURL } = require('url');

// Ensure offline safe test env
process.env.NODE_ENV = 'test';
process.env.ABDM_BLOCK_OUTBOUND = 'true';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'test-client';
process.env.ABDM_CLIENT_SECRET = 'test-secret';
process.env.ABDM_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`PASS: ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`FAIL: ${name}`);
        console.error(err && err.stack ? err.stack : err);
        failed += 1;
    }
}

function makeObjectId(seed = '1') {
    const hex = String(seed).replace(/[^0-9a-f]/gi, '') || '1';
    return hex.padStart(24, 'a').slice(0, 24);
}

// Helper to test doctor.routes.js in isolation using mock dependencies in require cache
function loadIsolatedDoctorRouter(mockState) {
    const routePath = require.resolve('../src/routes/doctor.routes');
    const authPath = require.resolve('../src/middleware/auth.middleware');
    const apptPath = require.resolve('../src/models/appointment.model');
    const userPath = require.resolve('../src/models/user.model');
    const clinicPatientPath = require.resolve('../src/models/clinicPatient.model');
    const hospitalPath = require.resolve('../src/models/hospital.model');
    const hipHookPath = require.resolve('../src/modules/abdmHip/hipAutoHook.service');
    const labReportPath = require.resolve('../src/models/labReport.model');
    const doctorModelPath = require.resolve('../src/models/doctor.model');
    const opdCtrlPath = require.resolve('../src/controllers/doctorOpd.controller');
    const pharmacyOrderPath = require.resolve('../src/models/pharmacyOrder.model');
    const inventoryPath = require.resolve('../src/models/inventory.model');
    const notificationPath = require.resolve('../src/models/notification.model');
    const lmsSyncPath = require.resolve('../src/services/lmsOrderSync.service');

    const keysToRestore = [
        routePath, authPath, apptPath, userPath, clinicPatientPath,
        hospitalPath, hipHookPath, labReportPath, doctorModelPath, opdCtrlPath,
        pharmacyOrderPath, inventoryPath, notificationPath, lmsSyncPath,
    ];
    const origCache = new Map(keysToRestore.map((k) => [k, require.cache[k]]));

    const setMock = (resolvedPath, exportsObj) => {
        require.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports: exportsObj };
    };

    setMock(authPath, {
        verifyToken: (req, res, next) => {
            req.user = mockState.currentUser;
            next();
        },
        requirePermission: () => (req, res, next) => next(),
        invalidateAuthCache: () => {},
    });

    const UserMock = {
        findOne: async (query) => {
            const p = mockState.userDoc;
            if (!p) return null;
            if (query._id && String(p._id) !== String(query._id)) return null;
            if (query.hospitalId && String(p.hospitalId) !== String(query.hospitalId)) return null;
            return p;
        },
        findById: async (id) => (mockState.userDoc && String(mockState.userDoc._id) === String(id) ? mockState.userDoc : null),
    };
    setMock(userPath, UserMock);

    const ClinicPatientMock = {
        findOne: async () => null,
        findById: async () => null,
    };
    setMock(clinicPatientPath, ClinicPatientMock);

    const AppointmentMock = {
        findOne: (query) => {
            const doc = mockState.appointmentDoc;
            const matched = doc &&
                (!query._id || String(doc._id) === String(query._id)) &&
                (!query.hospitalId || String(doc.hospitalId) === String(query.hospitalId)) &&
                (!query.userId || String(doc.userId) === String(query.userId))
                ? doc
                : null;
            const chain = {
                sort: () => chain,
                select: () => chain,
                lean: async () => (matched ? JSON.parse(JSON.stringify(matched)) : null),
                then: (resolve, reject) => Promise.resolve(matched).then(resolve, reject),
            };
            return chain;
        },
    };
    setMock(apptPath, AppointmentMock);
    setMock(hospitalPath, {
        findById: () => ({ select: () => ({ lean: async () => ({ clinicType: 'hospital' }) }) }),
    });
    setMock(hipHookPath, {
        onOpdConsultationCompleted: async () => ({ skipped: true }),
    });
    setMock(labReportPath, {
        findOne: async () => null,
        create: async (x) => ({ _id: 'lr1', ...x }),
        deleteOne: async () => ({ deletedCount: 0 }),
    });
    setMock(doctorModelPath, { findOne: async () => null });
    setMock(pharmacyOrderPath, { findOne: async () => null, create: async (x) => ({ _id: 'po1', ...x }) });
    setMock(inventoryPath, { findOne: async () => null, find: () => ({ sort: () => ({ lean: async () => [] }) }) });
    setMock(notificationPath, { create: async () => ({ _id: 'n1' }) });
    setMock(lmsSyncPath, { syncPrescribedTestsToLmsOrder: async () => ({ skipped: true }) });
    const dummyHandler = (req, res) => res.json({ ok: true });
    setMock(opdCtrlPath, new Proxy({}, { get: () => dummyHandler }));

    delete require.cache[routePath];
    const router = require('../src/routes/doctor.routes');

    const cleanup = () => {
        for (const k of keysToRestore) {
            const prev = origCache.get(k);
            if (prev) require.cache[k] = prev;
            else delete require.cache[k];
        }
    };

    return { router, cleanup };
}

async function callRouter(router, { method, url, body }) {
    const app = express();
    app.use(express.json());
    app.use('/api/doctor', router);

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const port = server.address().port;
        return await new Promise((resolve, reject) => {
            const payload = body !== undefined ? JSON.stringify(body) : null;
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: `/api/doctor${url}`,
                method,
                headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
            }, (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    let parsed = null;
                    try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
                    resolve({ status: res.statusCode, data: parsed });
                });
            });
            req.on('error', reject);
            if (payload) req.write(payload);
            req.end();
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function main() {
    // ── ISSUE 1 TESTS: ABHA Scopes (Find by Mobile start/resend/verify + LOGIN) ──
    await runTest('ISSUE 1.1: initiatePreRegAbha SEARCH_MOBILE uses exact Sandbox scope order [abha-login, search-abha, mobile-verify]', async () => {
        const client = require('../src/modules/abdm/abdm.client');
        const AbdmTxn = require('../src/models/abdmTxn.model');
        const Hospital = require('../src/models/hospital.model');
        const abhaService = require('../src/modules/abdm/abha.service');

        const capturedCalls = [];
        const savedTxns = [];
        const origIsConf = client.isConfigured;
        const origReqLoginOtp = client.requestLoginOtp;
        const origVerifyLogin = client.verifyLogin;
        const origHospFindById = Hospital.findById;
        const origHospFindOne = Hospital.findOne;
        const origTxnCount = AbdmTxn.countDocuments;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnCreate = AbdmTxn.create;
        const origTxnFindOneAndUpdate = AbdmTxn.findOneAndUpdate;
        const origTxnUpdateOne = AbdmTxn.updateOne;
        const origCheckPreRegConsent = abhaService._resolvePreRegConsent;
        const origConsumeOtpQuota = abhaService._consumeOtpQuota;
        const origAssertResend = abhaService.assertAndTrackResend;
        const origBindTxn = abhaService.bindTxn;

        try {
            client.isConfigured = () => true;
            const hospDoc = { _id: makeObjectId('11'), name: 'Pacific Hospital', clinicType: 'hospital', abdm: { enabled: true } };
            const makeHospChain = () => {
                const chain = {
                    select: () => chain,
                    lean: async () => hospDoc,
                    then: (r, j) => Promise.resolve(hospDoc).then(r, j),
                };
                return chain;
            };
            Hospital.findById = makeHospChain;
            Hospital.findOne = makeHospChain;
            AbdmTxn.countDocuments = async () => 0;
            AbdmTxn.findOne = () => {
                const chain = {
                    sort: () => chain,
                    select: () => chain,
                    lean: async () => null,
                    then: (r, j) => Promise.resolve(null).then(r, j),
                };
                return chain;
            };
            AbdmTxn.findOneAndUpdate = async () => null;
            AbdmTxn.updateOne = async () => ({ modifiedCount: 1 });
            AbdmTxn.create = async (doc) => {
                const row = { _id: makeObjectId('22'), status: 'ACTIVE', attempts: 0, maxAttempts: 5, resendCount: 0, maxResends: 2, ...doc };
                savedTxns.push(row);
                return row;
            };
            abhaService.bindTxn = async (doc) => {
                const row = { _id: makeObjectId('22'), status: 'ACTIVE', attempts: 0, maxAttempts: 5, resendCount: 0, maxResends: 2, ...doc };
                savedTxns.push(row);
                return row;
            };
            abhaService._resolvePreRegConsent = async () => ({ consentId: 'c-1', agreementId: makeObjectId('33') });
            abhaService._consumeOtpQuota = async () => ({ allowed: true });
            abhaService.assertAndTrackResend = async ({ txnId, flow }) => {
                const found = savedTxns.find((t) => t.txnId === txnId && t.flow === flow);
                assert.ok(found, 'trackTxn must have stored transaction before resend');
                found.resendCount = (found.resendCount || 0) + 1;
                return found;
            };

            client.requestLoginOtp = async (args) => {
                capturedCalls.push({ op: 'requestLoginOtp', args });
                return { txnId: args.txnId || 'search-txn-001', message: 'OTP sent to registered mobile' };
            };
            client.verifyLogin = async (args) => {
                capturedCalls.push({ op: 'verifyLogin', args });
                return {
                    profile: { ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'user1@sbx', name: 'Test User', gender: 'M', yearOfBirth: '1994', mobile: '9876543210' },
                    tokens: { xToken: 'x-tok' },
                };
            };

            const hospId = makeObjectId('11');
            const actorId = makeObjectId('44');

            // Test index '0' handling (index 0 must NOT fallback to '1')
            const startRes = await abhaService.initiatePreRegAbha(hospId, actorId, {
                sessionId: 'sess-find-mob-1',
                mode: 'find_mobile',
                txnId: 'search-txn-001',
                index: '0',
                consentRecordId: 'c-1',
            });
            assert.strictEqual(startRes.success, true);
            assert.strictEqual(capturedCalls[0].op, 'requestLoginOtp');
            assert.deepStrictEqual(capturedCalls[0].args.scope, ['abha-login', 'search-abha', 'mobile-verify']);
            assert.strictEqual(capturedCalls[0].args.loginHint, 'index');
            assert.strictEqual(capturedCalls[0].args.loginId, '0');

            // Resend preserves index '0' and exact scope order
            await abhaService.resendPreRegAbha(hospId, actorId, {
                sessionId: 'sess-find-mob-1',
                txnId: 'search-txn-001',
                mode: 'find_mobile',
                index: 0,
            });
            assert.strictEqual(capturedCalls[1].op, 'requestLoginOtp');
            assert.deepStrictEqual(capturedCalls[1].args.scope, ['abha-login', 'search-abha', 'mobile-verify']);
            assert.strictEqual(capturedCalls[1].args.loginId, '0');

            // Verify SEARCH_MOBILE passes verify scope ['abha-login', 'mobile-verify'] (never 'search-abha')
            await abhaService._verifyPatientIdentityCheck?.({ _id: hospId });
            const origClaim = abhaService.claimTxnForVerify;
            const origMarkVer = abhaService._markTxnVerified;
            const origClearQuota = abhaService._clearOtpQuotaScope;
            const UserModel = require('../src/models/user.model');
            const origUserFind = UserModel.findOne;
            try {
                UserModel.findOne = () => ({ select: () => ({ lean: async () => null }) });
                abhaService.claimTxnForVerify = async () => savedTxns[0];
                abhaService._markTxnVerified = async () => ({ tokensArchived: false });
                abhaService._clearOtpQuotaScope = async () => {};
                const verifyRes = await abhaService.verifyPreRegAbha(hospId, actorId, {
                    sessionId: 'sess-find-mob-1',
                    txnId: 'search-txn-001',
                    otp: '123456',
                    mode: 'find_mobile',
                });
                assert.strictEqual(verifyRes.verified, true);
                assert.strictEqual(capturedCalls[2].op, 'verifyLogin');
                assert.deepStrictEqual(capturedCalls[2].args.scope, ['abha-login', 'mobile-verify']);
            } finally {
                UserModel.findOne = origUserFind;
                abhaService.claimTxnForVerify = origClaim;
                abhaService._markTxnVerified = origMarkVer;
                abhaService._clearOtpQuotaScope = origClearQuota;
            }
        } finally {
            client.isConfigured = origIsConf;
            client.requestLoginOtp = origReqLoginOtp;
            client.verifyLogin = origVerifyLogin;
            Hospital.findById = origHospFindById;
            Hospital.findOne = origHospFindOne;
            AbdmTxn.countDocuments = origTxnCount;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.create = origTxnCreate;
            AbdmTxn.findOneAndUpdate = origTxnFindOneAndUpdate;
            AbdmTxn.updateOne = origTxnUpdateOne;
            abhaService._resolvePreRegConsent = origCheckPreRegConsent;
            abhaService._consumeOtpQuota = origConsumeOtpQuota;
            abhaService.assertAndTrackResend = origAssertResend;
            abhaService.bindTxn = origBindTxn;
        }
    });

    await runTest('ISSUE 1.2: startFindMobileOtp & verifyFindMobileOtp use correct split request/verify scopes', async () => {
        const abhaService = require('../src/modules/abdm/abha.service');
        const client = require('../src/modules/abdm/abdm.client');
        const calls = [];
        const origInit = abhaService._initiatePatientOtpFlow;
        const origVerifyPersist = abhaService._verifyPatientLoginAndPersist;
        const origReq = client.requestLoginOtp;
        const origVer = client.verifyLogin;

        try {
            let storedMeta = null;
            abhaService._initiatePatientOtpFlow = async ({ meta, requestFn }) => {
                storedMeta = meta;
                return requestFn();
            };
            abhaService._verifyPatientLoginAndPersist = async ({ fallbackScope, verifyFn }) => {
                return verifyFn({ claimed: { meta: storedMeta }, otp: '654321', scopeUsed: (storedMeta && storedMeta.scope) || fallbackScope });
            };
            client.requestLoginOtp = async (args) => { calls.push({ op: 'req', args }); return { txnId: 't-fm-1' }; };
            client.verifyLogin = async (args) => { calls.push({ op: 'ver', args }); return { profile: { name: 'Riya' }, tokens: null }; };

            await abhaService.startFindMobileOtp('h1', 'p1', 'u1', { txnId: 't-fm-1', index: '0' });
            await abhaService.verifyFindMobileOtp('h1', 'p1', 'u1', { txnId: 't-fm-1', otp: '654321' });

            assert.deepStrictEqual(calls[0].args.scope, ['abha-login', 'search-abha', 'mobile-verify']);
            assert.strictEqual(calls[0].args.loginId, '0');
            assert.deepStrictEqual(calls[1].args.scope, ['abha-login', 'mobile-verify']);
        } finally {
            abhaService._initiatePatientOtpFlow = origInit;
            abhaService._verifyPatientLoginAndPersist = origVerifyPersist;
            client.requestLoginOtp = origReq;
            client.verifyLogin = origVer;
        }
    });

    await runTest('ISSUE 1.3: ABHA upstream Invalid Scope / invalid OTP error is never masked with fake success', async () => {
        const abhaService = require('../src/modules/abdm/abha.service');
        const client = require('../src/modules/abdm/abdm.client');
        const origReq = client.requestLoginOtp;
        const origInit = abhaService._initiatePatientOtpFlow;
        try {
            abhaService._initiatePatientOtpFlow = async ({ requestFn }) => requestFn();
            client.requestLoginOtp = async () => {
                const e = new Error('ABDM POST call failed: Invalid Scope');
                e.status = 400;
                throw e;
            };
            await assert.rejects(
                () => abhaService.startFindMobileOtp('h1', 'p1', 'u1', { txnId: 't1', index: '0' }),
                (err) => err.status === 400 && /Invalid Scope/.test(err.message)
            );
        } finally {
            client.requestLoginOtp = origReq;
            abhaService._initiatePatientOtpFlow = origInit;
        }
    });

    // ── ISSUE 2 TESTS: Aadhaar Extraction & Frontend Auto-Fill Safety ──
    await runTest('ISSUE 2.1: extractAbdmProfileFields extracts authorized 12-digit Aadhaar and handles masked/ABHA safely', async () => {
        const { extractAbdmProfileFields } = require('../src/modules/abdm/abdm.identity.service');

        const full = extractAbdmProfileFields({
            ABHANumber: '91-1234-5678-9012',
            preferredAbhaAddress: 'rajesh@sbx',
            aadhaarNumber: '4567 8901 2345',
            name: 'Rajesh Sharma',
            gender: 'M',
            dob: '1990-05-10',
            mobile: '9876543210',
        });
        assert.strictEqual(full.aadhaarNumber, '456789012345');
        assert.strictEqual(full.maskedAadhaar, 'XXXX XXXX 2345');

        const maskedOnly = extractAbdmProfileFields({
            ABHANumber: '91-1234-5678-9012',
            preferredAbhaAddress: 'rajesh@sbx',
            aadhaarNumber: 'XXXX-XXXX-2345',
            name: 'Rajesh Sharma',
        });
        assert.strictEqual(maskedOnly.aadhaarNumber, null);
        assert.strictEqual(maskedOnly.maskedAadhaar, 'XXXX XXXX 2345');

        // Must never treat 14-digit ABHA number or ABHA address as Aadhaar
        const abhaSpoof = extractAbdmProfileFields({
            ABHANumber: '91-1234-5678-9012',
            aadhaarNumber: '91123456789012',
            uid: 'rajesh@sbx',
            name: 'Rajesh Sharma',
        });
        assert.strictEqual(abhaSpoof.aadhaarNumber, null);
        assert.strictEqual(abhaSpoof.maskedAadhaar, null);
    });

    await runTest('ISSUE 2.2: resolveAuthorizedAadhaarFill handles full Aadhaar, masked Aadhaar, ABHA spoofs, and manual preservation', async () => {
        const modUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmValidation.js')).href;
        // Stub minimal browser globals if needed during module load
        const origLocalStorage = global.localStorage;
        global.localStorage = { getItem: () => null };
        try {
            const { resolveAuthorizedAadhaarFill } = await import(modUrl);

            // 1. Authorized 12-digit Aadhaar populates field
            const okFill = resolveAuthorizedAadhaarFill({ aadhaarNumber: '555566667777', isAadhaarVerified: true }, '');
            assert.strictEqual(okFill.aadhaar, '555566667777');
            assert.strictEqual(okFill.isAadhaarVerified, true);
            assert.strictEqual(okFill.maskedAadhaarHint, '');

            // 2. Masked Aadhaar never enters 12-digit input and preserves manual value
            const maskedFill = resolveAuthorizedAadhaarFill({ maskedAadhaar: 'XXXX XXXX 7777', aadhaarNumber: 'XXXX XXXX 7777' }, '123412341234');
            assert.strictEqual(maskedFill.aadhaar, '123412341234');
            assert.strictEqual(maskedFill.isAadhaarVerified, false);
            assert.strictEqual(maskedFill.maskedAadhaarHint, 'XXXX XXXX 7777');

            // 3. ABHA number (14 digits) or ABHA address must never populate Aadhaar
            const spoofFill = resolveAuthorizedAadhaarFill({ aadhaarNumber: '91123456789012', abhaNumber: '91-1234-5678-9012' }, '');
            assert.strictEqual(spoofFill.aadhaar, '');
            assert.strictEqual(spoofFill.isAadhaarVerified, false);

            const addrSpoof = resolveAuthorizedAadhaarFill({ aadhaarNumber: 'testuser@sbx' }, '999988887777');
            assert.strictEqual(addrSpoof.aadhaar, '999988887777');
        } finally {
            global.localStorage = origLocalStorage;
        }
    });

    // ── ISSUE 3 TESTS: Granular Doctor Prescription vs Nurse Vitals Authorization ──
    await runTest('ISSUE 3.1: clinicalAuthorization helper separates doctor prescribing, nurse vitals, and excluded roles', async () => {
        const {
            getClinicalActorContext,
            hasActualVitalsChange,
            stripVitalsKeys,
        } = require('../src/utils/clinicalAuthorization');

        const doc = getClinicalActorContext({ role: 'doctor', _roleData: { name: 'Doctor', permissions: ['visit_diagnose', 'prescription_write'] } });
        assert.strictEqual(doc.isDoctorOrPrescriber, true);
        assert.strictEqual(doc.isNurse, false);
        assert.strictEqual(doc.isClinicalProfileEditor, true);

        const nurse = getClinicalActorContext({ role: 'nurse', _roleData: { name: 'Staff Nurse', permissions: ['nurse_access', 'vitals_write'] } });
        assert.strictEqual(nurse.isNurse, true);
        assert.strictEqual(nurse.isDoctorOrPrescriber, false);

        const recep = getClinicalActorContext({ role: 'receptionist', _roleData: { name: 'Receptionist', permissions: ['patient_register'] } });
        assert.strictEqual(recep.isClinicalProfileEditor, false);
        assert.strictEqual(recep.isDoctorOrPrescriber, false);
        assert.strictEqual(recep.isNurse, false);

        const baseline = { height: '170', weight: '68', vitals: { bp: '120/80', spo2: '99' } };
        assert.strictEqual(hasActualVitalsChange({ complaints: 'Fever', height: '170', weight: '68', vitals: { bp: '120/80', spo2: '99' } }, baseline, {}), false);
        assert.strictEqual(hasActualVitalsChange({ complaints: 'Fever', vitals: { bp: '150/95' } }, baseline, {}), true);
        assert.strictEqual(hasActualVitalsChange({ height: '175' }, baseline, {}), true);

        const cleaned = stripVitalsKeys({ complaints: 'Headache', height: '170', vitals: { bp: '120/80' }, allergies: 'None' });
        assert.deepStrictEqual(cleaned, { complaints: 'Headache', allergies: 'None' });
    });

    await runTest('ISSUE 3.2: Doctor saves clinical intake/draft + prescription medicines & diagnosis cleanly; modified vitals rejected; cross-tenant/receptionist blocked', async () => {
        const hospId = makeObjectId('100');
        const otherHospId = makeObjectId('200');
        const patId = makeObjectId('300');
        const apptId = makeObjectId('400');

        let userSavedCount = 0;
        let apptSavedCount = 0;
        const mockState = {
            currentUser: { _id: 'doc1', name: 'Dr. Ramesh', role: 'doctor', hospitalId: hospId, _roleData: { name: 'Doctor', permissions: ['prescription_write', 'visit_diagnose'] } },
            userDoc: {
                _id: patId,
                hospitalId: hospId,
                fertilityProfile: {
                    height: '172',
                    weight: '70',
                    vitals: { height: '172', weight: '70', bloodPressure: '120/80', pulse: '76' },
                    vitalsHistory: [{ bloodPressure: '120/80', recordedByName: 'Nurse Asha' }],
                    complaints: 'Initial fever',
                },
                markModified: () => {},
                save: async () => { userSavedCount += 1; },
            },
            appointmentDoc: {
                _id: apptId,
                hospitalId: hospId,
                userId: patId,
                vitals: { height: '172', weight: '70', bp: '120/80', pulse: '76' },
                pharmacy: [],
                labTests: [],
                save: async () => { apptSavedCount += 1; },
            },
        };

        const { router, cleanup } = loadIsolatedDoctorRouter(mockState);
        try {
            // 1. Doctor clicks Save Draft / Finish Consultation with pre-loaded unchanged vitals + clinical note
            const draftRes = await callRouter(router, {
                method: 'PUT',
                url: `/patients/${patId}/profile`,
                body: { complaints: 'Updated fever history', allergies: 'Penicillin', height: '172', weight: '70', vitals: { height: '172', weight: '70', bloodPressure: '120/80', pulse: '76' } },
            });
            assert.strictEqual(draftRes.status, 200);
            assert.strictEqual(draftRes.data.success, true);
            assert.strictEqual(userSavedCount, 1);
            assert.strictEqual(mockState.userDoc.fertilityProfile.complaints, 'Updated fever history');
            assert.strictEqual(mockState.userDoc.fertilityProfile.vitals.bloodPressure, '120/80');

            // 2. Doctor saves medicines + diagnosis + notes via PATCH /appointments/:id/prescription
            const rxRes = await callRouter(router, {
                method: 'PATCH',
                url: `/appointments/${apptId}/prescription`,
                body: {
                    status: 'completed',
                    diagnosis: 'Viral Fever',
                    notes: 'Hydration & rest',
                    pharmacy: [{ medicineName: 'Paracetamol 650mg', frequency: '1-0-1', duration: '3 days' }],
                },
            });
            assert.strictEqual(rxRes.status, 200);
            assert.strictEqual(apptSavedCount, 1);
            assert.strictEqual(mockState.appointmentDoc.pharmacy.length, 1);
            assert.strictEqual(mockState.appointmentDoc.diagnosis, 'Viral Fever');

            // 3. Doctor without vitals permission CANNOT modify vitals
            const badVitalsRes = await callRouter(router, {
                method: 'PUT',
                url: `/patients/${patId}/profile`,
                body: { complaints: 'Check', vitals: { bloodPressure: '150/95' } },
            });
            assert.strictEqual(badVitalsRes.status, 403);
            assert.match(badVitalsRes.data.message, /nursing staff/i);

            // 4. Nurse CAN update vitals, CANNOT prescribe medicines
            mockState.currentUser = { _id: 'nurse1', name: 'Nurse Asha', role: 'nurse', hospitalId: hospId, _roleData: { name: 'Nurse', permissions: ['nurse_access', 'vitals_write'] } };
            const nurseVitalsRes = await callRouter(router, {
                method: 'PUT',
                url: `/patients/${patId}/profile`,
                body: { vitals: { height: '172', weight: '71', bloodPressure: '118/78', pulse: '74' } },
            });
            assert.strictEqual(nurseVitalsRes.status, 200);
            assert.strictEqual(mockState.userDoc.fertilityProfile.vitals.weight, '71');

            const nurseRxRes = await callRouter(router, {
                method: 'PATCH',
                url: `/appointments/${apptId}/prescription`,
                body: { pharmacy: [{ medicineName: 'Amoxicillin' }] },
            });
            assert.strictEqual(nurseRxRes.status, 403);

            // 5. Nurse CAN still send nursing note only (preserved behavior)
            const nurseNoteRes = await callRouter(router, {
                method: 'PATCH',
                url: `/appointments/${apptId}/prescription`,
                body: { notes: 'Chief Complaint: Mild headache' },
            });
            assert.strictEqual(nurseNoteRes.status, 200);

            // 6. Receptionist CANNOT prescribe OR edit clinical profile
            mockState.currentUser = { _id: 'rec1', name: 'Front Desk', role: 'receptionist', hospitalId: hospId, _roleData: { name: 'Receptionist', permissions: ['patient_register'] } };
            const recProfileRes = await callRouter(router, {
                method: 'PUT',
                url: `/patients/${patId}/profile`,
                body: { complaints: 'Tamper' },
            });
            assert.strictEqual(recProfileRes.status, 403);

            const recRxRes = await callRouter(router, {
                method: 'PATCH',
                url: `/appointments/${apptId}/prescription`,
                body: { diagnosis: 'Fake Dx', pharmacy: [{ medicineName: 'Steroid' }] },
            });
            assert.strictEqual(recRxRes.status, 403);

            // 7. Cross-tenant Doctor is isolated
            mockState.currentUser = { _id: 'doc2', name: 'Other Hosp Doc', role: 'doctor', hospitalId: otherHospId, _roleData: { name: 'Doctor', permissions: ['prescription_write'] } };
            const crossRes = await callRouter(router, {
                method: 'PATCH',
                url: `/appointments/${apptId}/prescription`,
                body: { diagnosis: 'Cross Tenant', pharmacy: [{ medicineName: 'Med X' }] },
            });
            assert.strictEqual(crossRes.status, 404);
        } finally {
            cleanup();
        }
    });

    // ── Frontend & Backend Wiring Verification ──
    await runTest('WIRING: DoctorPatientDetails strips vitals when !canEditVitals & dashboards use resolveAuthorizedAadhaarFill', async () => {
        const docPage = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/doctors/DoctorPatientDetails.jsx'), 'utf8');
        assert.ok(docPage.includes('buildProfilePayload'), 'buildProfilePayload must exist in DoctorPatientDetails.jsx');
        assert.ok(docPage.includes('canEditVitals'), 'canEditVitals check must exist in DoctorPatientDetails.jsx');

        const recPage = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
        assert.ok(recPage.includes('resolveAuthorizedAadhaarFill'), 'ReceptionDashboard must use resolveAuthorizedAadhaarFill');

        const clinicPage = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/hospitaladmin/ClinicDashboard.jsx'), 'utf8');
        assert.ok(clinicPage.includes('resolveAuthorizedAadhaarFill'), 'ClinicDashboard must use resolveAuthorizedAadhaarFill');
    });

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
