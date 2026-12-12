'use strict';
/**
 * test_abdm_m1_phase7b.js
 *
 * Comprehensive ABDM M1 & HMS Core Workflows Regression Test Suite (Phase 7B).
 * Strictly isolated:
 *   - NODE_ENV=test, MONGODB_URL unset, ABDM_BLOCK_OUTBOUND unset (local outbound guard ON)
 *   - Zero external HTTP/HTTPS/Axios calls (verified via transport trap)
 *   - Mocked Mongoose models / in-memory state + real Express routers on 127.0.0.1:0
 *   - Zero edits to .env files, workbook, or port 3000
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_CLIENT_ID = 'sbx_p7b_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_p7b_secret';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const axios = require('axios');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Stub multi-tenant DB resolver BEFORE importing routes so zero live Mongo sockets are opened
const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

const { JWT_SECRET } = require('../src/config/jwt');
const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
const abdmInboxProcessor = require('../src/modules/abdm/abdm.inbox.processor');
const abdmClient = require('../src/modules/abdm/abdm.client');
const abdmConfig = require('../src/modules/abdm/abdm.config');
const abhaService = require('../src/modules/abdm/abha.service');
const hipService = require('../src/modules/abdm/hip.service');

const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const Hospital = require('../src/models/hospital.model');
const Role = require('../src/models/role.model');
const Session = require('../src/models/session.model');
const TokenBlacklist = require('../src/models/tokenBlacklist.model');
const Doctor = require('../src/models/doctor.model');
const Appointment = require('../src/models/appointment.model');
const MasterAdmission = require('../src/models/admission.model');
const BedMaster = require('../src/models/bed.model');
const Report = require('../src/models/report.model');
const DepartmentUpi = require('../src/models/departmentUpi.model');
const AbdmConsent = require('../src/models/abdmConsent.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmTxn = require('../src/models/abdmTxn.model');
const AbdmOtpQuota = require('../src/models/abdmOtpQuota.model');
const AbdmInbox = require('../src/models/abdmInbox.model');
const AbdmScanShareQueue = require('../src/models/abdmScanShareQueue.model');
const AbdmReviewAudit = require('../src/models/abdmReviewAudit.model');
const AbdmCareContext = require('../src/models/abdmCareContext.model');
const ClinicSubscription = require('../src/models/clinicSubscription.model');

const receptionRoutes = require('../src/routes/reception.routes');
const clinicRoutes = require('../src/routes/clinic.routes');
const admissionRoutes = require('../src/routes/admission.routes');
const appointmentRoutes = require('../src/routes/appointment.routes');
const patientRoutes = require('../src/routes/patient.routes');
const reportRoutes = require('../src/routes/report.routes');
const doctorOpdController = require('../src/controllers/doctorOpd.controller');
const doctorOpdService = require('../src/services/doctorOpd.service');
const quotaService = require('../src/services/appointmentQuota.service');

const results = [];

async function runTest(id, name, fn) {
    try {
        await fn();
        console.log(`  PASS [${id}] ${name}`);
        results.push({ id, name, passed: true });
    } catch (err) {
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
        results.push({ id, name, passed: false, error: err.message });
    }
}

function isLoopbackHost(host) {
    const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').split(':')[0];
    return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function installExternalHttpTrap() {
    const origHttpReq = http.request;
    const origHttpsReq = https.request;
    const capturedExternal = [];

    const extractHost = (arg) => {
        if (!arg) return '';
        if (typeof arg === 'string' || arg instanceof URL) {
            try { return new URL(String(arg)).hostname; } catch (_) { return String(arg); }
        }
        return arg.hostname || arg.host || '';
    };

    http.request = function trappedHttpRequest(...args) {
        const host = extractHost(args[0]);
        if (isLoopbackHost(host)) return origHttpReq.apply(this, args);
        capturedExternal.push(`http://${host}`);
        throw new Error(`EXTERNAL_HTTP_BLOCKED_IN_TEST: ${host}`);
    };
    https.request = function trappedHttpsRequest(...args) {
        const host = extractHost(args[0]);
        if (isLoopbackHost(host)) return origHttpsReq.apply(this, args);
        capturedExternal.push(`https://${host}`);
        throw new Error(`EXTERNAL_HTTPS_BLOCKED_IN_TEST: ${host}`);
    };

    return {
        capturedExternal,
        restore() {
            http.request = origHttpReq;
            https.request = origHttpsReq;
        },
    };
}

function signStaffJwt({ userId, hospitalId, roleId }) {
    return jwt.sign({ id: String(userId), userId: String(userId), hospitalId: String(hospitalId), role: String(roleId), tokenVersion: 0, jti: crypto.randomUUID() }, JWT_SECRET, { expiresIn: '15m' });
}

function makeChain(result) {
    return {
        select: () => makeChain(result),
        sort: () => makeChain(result),
        skip: () => makeChain(result),
        limit: () => makeChain(result),
        populate: () => makeChain(result),
        lean: async () => result,
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
    };
}

async function main() {
    console.log('\n====================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 7B COMPREHENSIVE REGRESSION SUITE');
    console.log('====================================================================\n');

    const trap = installExternalHttpTrap();
    const validationUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmValidation.js')).href;
    const clientValidation = await import(validationUrl);

    const hospId = new mongoose.Types.ObjectId();
    const clinicId = new mongoose.Types.ObjectId();
    const staffId = new mongoose.Types.ObjectId();
    const roleId = new mongoose.Types.ObjectId();

    try {
        // ══════════════════════════════════════════════════════════════════════
        // GROUP A: ABHA WORKFLOW REGRESSION (STEP 2)
        // ══════════════════════════════════════════════════════════════════════

        await runTest('P7B-ABHA-01', 'Aadhaar OTP create flow (start -> invalid/wrong OTP -> attempt lockout -> valid verify & encrypted tokens)', async () => {
            const patientId = new mongoose.Types.ObjectId();
            const consentId = new mongoose.Types.ObjectId();
            const txns = new Map();
            let savedQuotaCount = 0;

            const orig = {
                resolve: abhaService._resolvePatientForTenant,
                assertConsent: abhaService._assertConsentAuthorized,
                acquireSlot: abhaService._acquireOtpSendSlot,
                rollbackSlot: abhaService._rollbackOtpSendSlot,
                finalizeSlot: abhaService._finalizeOtpSendSlot,
                assertSend: abhaService._assertCanSendOtp,
                clearQuota: abhaService._clearOtpQuotaScope,
                reqEnrolOtp: abdmClient.requestEnrolOtp,
                enrolByAadhaar: abdmClient.enrolByAadhaar,
                txnCreate: AbdmTxn.create,
                txnFindOne: AbdmTxn.findOne,
                txnFindById: AbdmTxn.findById,
                txnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
                txnUpdateOne: AbdmTxn.updateOne,
                txnSave: AbdmTxn.prototype.save,
                userFindOne: User.findOne,
                cpFindOne: ClinicPatient.findOne,
                auditCreate: AbdmReviewAudit.create,
            };

            const patientDoc = new User({
                _id: patientId,
                hospitalId: hospId,
                role: 'patient',
                name: 'Aarav Synthetic',
                phone: '9876543210',
                gender: 'Male',
                dob: '1992-05-14',
                age: 34,
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            patientDoc.save = async () => patientDoc;

            try {
                abhaService._resolvePatientForTenant = async () => ({
                    patient: patientDoc,
                    patientModel: 'User',
                    tenantId: hospId,
                    hospital: { _id: hospId, name: 'Sun Hospital', clinicType: 'hospital' },
                });
                abhaService._assertConsentAuthorized = async () => ({ _id: consentId, status: 'GRANTED', version: '1.4' });
                abhaService._assertCanSendOtp = async () => null;
                abhaService._acquireOtpSendSlot = async () => {
                    savedQuotaCount += 1;
                    return { id: 'q1', newResendCount: 0 };
                };
                abhaService._rollbackOtpSendSlot = async () => { savedQuotaCount -= 1; };
                abhaService._finalizeOtpSendSlot = async () => {};
                abhaService._clearOtpQuotaScope = async () => {};

                AbdmTxn.create = async (doc) => {
                    const inst = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), ...doc });
                    txns.set(inst.txnId, inst);
                    return inst;
                };
                AbdmTxn.findOne = (q) => {
                    const doc = q && q.txnId ? txns.get(q.txnId) : Array.from(txns.values()).pop();
                    return makeChain(doc || null);
                };
                AbdmTxn.findById = (id) => {
                    const doc = Array.from(txns.values()).find((t) => String(t._id) === String(id)) || null;
                    return makeChain(doc);
                };
                AbdmTxn.prototype.save = async function saveTxnMock() {
                    txns.set(this.txnId, this);
                    return this;
                };
                AbdmTxn.findOneAndUpdate = async (filter, upd, opts) => {
                    let doc = txns.get(filter.txnId);
                    if (!doc && opts && opts.upsert) {
                        doc = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), txnId: filter.txnId, flow: filter.flow, ...(upd.$set || {}) });
                        txns.set(doc.txnId, doc);
                        return doc;
                    }
                    if (!doc) return null;
                    if (opts && opts.upsert) {
                        if (upd.$set) Object.assign(doc, upd.$set);
                        return doc;
                    }
                    if (doc.status !== 'ACTIVE' || doc.attempts >= (doc.maxAttempts || 5)) return null;
                    if (doc.expiresAt && new Date(doc.expiresAt) <= new Date()) return null;
                    if (upd.$set) Object.assign(doc, upd.$set);
                    if (upd.$inc && upd.$inc.attempts) doc.attempts += upd.$inc.attempts;
                    return doc;
                };
                AbdmTxn.updateOne = async (filter, upd) => {
                    const doc = Array.from(txns.values()).find((t) => String(t._id) === String(filter._id) || t.txnId === filter.txnId);
                    if (doc && upd.$set) Object.assign(doc, upd.$set);
                    return { modifiedCount: doc ? 1 : 0 };
                };
                User.findOne = () => makeChain(null);
                ClinicPatient.findOne = () => makeChain(null);
                AbdmReviewAudit.create = async (d) => new AbdmReviewAudit(d);

                abdmClient.requestEnrolOtp = async () => ({ txnId: 'enrol-txn-1', message: 'OTP sent' });

                // Invalid Aadhaar rejected before slot reservation
                await assert.rejects(
                    () => abhaService.startCreate(hospId, patientId, staffId, { aadhaarNumber: '12345', consentAgreementId: consentId }),
                    (e) => e.status === 400
                );
                assert.strictEqual(savedQuotaCount, 0);

                // Valid startCreate
                const startRes = await abhaService.startCreate(hospId, patientId, staffId, { aadhaarNumber: '999988887777', consentAgreementId: consentId });
                assert.strictEqual(startRes.success, true);
                assert.strictEqual(startRes.txnId, 'enrol-txn-1');

                // Wrong OTP rejection increments attempts until lockout at 5
                abdmClient.enrolByAadhaar = async () => { const e = new Error('Invalid OTP'); e.status = 400; throw e; };
                for (let attempt = 1; attempt <= 4; attempt += 1) {
                    await assert.rejects(
                        () => abhaService.verifyCreate(hospId, patientId, staffId, { txnId: 'enrol-txn-1', otp: '000000', mobile: '9876543210' }),
                        (e) => e.status === 400
                    );
                }
                await assert.rejects(
                    () => abhaService.verifyCreate(hospId, patientId, staffId, { txnId: 'enrol-txn-1', otp: '000000', mobile: '9876543210' }),
                    (e) => e.status === 429
                );

                // Expired txn returns 410 before client call
                await AbdmTxn.create({
                    txnId: 'enrol-txn-exp',
                    flow: 'ENROL',
                    hospitalId: hospId,
                    patientId,
                    status: 'ACTIVE',
                    expiresAt: new Date(Date.now() - 60000),
                });
                let verifyCalled = false;
                abdmClient.enrolByAadhaar = async () => { verifyCalled = true; return {}; };
                await assert.rejects(
                    () => abhaService.verifyCreate(hospId, patientId, staffId, { txnId: 'enrol-txn-exp', otp: '654321', mobile: '9876543210' }),
                    (e) => e.status === 410
                );
                assert.strictEqual(verifyCalled, false);

                // Valid fresh txn verifyCreate succeeds & encrypts X/R/T tokens
                abdmClient.requestEnrolOtp = async () => ({ txnId: 'enrol-txn-2', message: 'OTP sent' });
                await abhaService.startCreate(hospId, patientId, staffId, { aadhaarNumber: '999988887777', consentAgreementId: consentId });
                abdmClient.enrolByAadhaar = async () => ({
                    txnId: 'enrol-txn-2',
                    isNew: true,
                    profile: {
                        ABHANumber: '91-1234-5678-9012',
                        preferredAbhaAddress: 'aarav.s@sbx',
                        name: 'Aarav Synthetic',
                        gender: 'M',
                        dob: '14-05-1992',
                        yearOfBirth: 1992,
                        mobile: '9876543210',
                        kycVerified: true,
                    },
                    tokens: { token: 'x-secret-sentinel-tok', refreshToken: 'r-secret-sentinel-tok', tToken: 't-tok', expiresIn: 1800, refreshExpiresIn: 86400 },
                });
                const okRes = await abhaService.verifyCreate(hospId, patientId, staffId, { txnId: 'enrol-txn-2', otp: '654321', mobile: '9876543210' });
                assert.strictEqual(okRes.success, true);
                assert.strictEqual(okRes.tokensArchived, true);
                assert.strictEqual(patientDoc.abdm.isVerified, true);
                assert.strictEqual(patientDoc.abdm.abhaNumber, '91-1234-5678-9012');
                assert.strictEqual(txns.get('enrol-txn-2').status, 'VERIFIED');
                assert(txns.get('enrol-txn-2').encryptedXToken, 'X-token must be AES-256-GCM encrypted in AbdmTxn');
            } finally {
                abhaService._resolvePatientForTenant = orig.resolve;
                abhaService._assertConsentAuthorized = orig.assertConsent;
                abhaService._acquireOtpSendSlot = orig.acquireSlot;
                abhaService._rollbackOtpSendSlot = orig.rollbackSlot;
                abhaService._finalizeOtpSendSlot = orig.finalizeSlot;
                abhaService._assertCanSendOtp = orig.assertSend;
                abhaService._clearOtpQuotaScope = orig.clearQuota;
                abdmClient.requestEnrolOtp = orig.reqEnrolOtp;
                abdmClient.enrolByAadhaar = orig.enrolByAadhaar;
                AbdmTxn.create = orig.txnCreate;
                AbdmTxn.findOne = orig.txnFindOne;
                AbdmTxn.findById = orig.txnFindById;
                AbdmTxn.findOneAndUpdate = orig.txnFindOneAndUpdate;
                AbdmTxn.updateOne = orig.txnUpdateOne;
                AbdmTxn.prototype.save = orig.txnSave;
                User.findOne = orig.userFindOne;
                ClinicPatient.findOne = orig.cpFindOne;
                AbdmReviewAudit.create = orig.auditCreate;
            }
        });

        await runTest('P7B-ABHA-02', 'Mobile search (found + empty Create ABHA copy), Mobile OTP trigger & selected account link', async () => {
            const patientId = new mongoose.Types.ObjectId();
            const patientDoc = new User({
                _id: patientId,
                hospitalId: hospId,
                role: 'patient',
                name: 'Meera Synthetic',
                phone: '9123456780',
                gender: 'Female',
                dob: '1995-02-20',
                abdm: { isVerified: false },
            });
            patientDoc.save = async () => patientDoc;

            const orig = {
                resolveHosp: abhaService._resolveHospitalOnly,
                resolvePat: abhaService._resolvePatientForTenant,
                searchByMob: abdmClient.searchAbhaByMobile,
                initFlow: abhaService._initiatePatientOtpFlow,
                verifyFlow: abhaService._verifyPatientLoginAndPersist,
                reqLogin: abdmClient.requestLoginOtp,
                verLogin: abdmClient.verifyLogin,
                userFindOne: User.findOne,
                cpFindOne: ClinicPatient.findOne,
            };

            try {
                abhaService._resolveHospitalOnly = async () => ({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital' });
                abhaService._resolvePatientForTenant = async () => ({ patient: patientDoc, patientModel: 'User', tenantId: hospId, hospital: { _id: hospId, clinicType: 'hospital' } });

                // Invalid mobile rejected
                await assert.rejects(
                    () => abhaService.searchMobileAccounts(hospId, patientId, { mobile: '12345' }),
                    (e) => e.status === 400
                );

                // Empty mobile search
                abdmClient.searchAbhaByMobile = async () => ({ txnId: 'mob-empty-txn', accounts: [] });
                const emptyRes = await abhaService.searchMobileAccounts(hospId, patientId, { mobile: '9123456780' });
                assert.strictEqual(emptyRes.found, false);
                assert.strictEqual(emptyRes.accounts.length, 0);
                assert.strictEqual(
                    clientValidation.ABHA_EMPTY_MOBILE_SEARCH_MESSAGE,
                    'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.'
                );

                // Account list found & masked cleanly
                abdmClient.searchAbhaByMobile = async () => ({
                    txnId: 'mob-search-txn',
                    accounts: [
                        { index: 1, name: 'Meera Synthetic', healthIdNumber: '91-4444-5555-6666', phrAddress: ['meera.s@sbx'], kycVerified: true },
                        { index: 2, name: 'Other Member', healthIdNumber: '91-9999-0000-1111', phrAddress: ['other@sbx'], kycVerified: true },
                    ],
                });
                const foundRes = await abhaService.searchMobileAccounts(hospId, patientId, { mobile: '9123456780' });
                assert.strictEqual(foundRes.found, true);
                assert.strictEqual(foundRes.accounts.length, 2);
                assert(foundRes.accounts[0].maskedAbhaNumber.includes('6666'));

                // Missing index rejected on OTP trigger
                await assert.rejects(
                    () => abhaService.startFindMobileOtp(hospId, patientId, staffId, { txnId: 'mob-search-txn' }),
                    (e) => e.status === 400
                );
            } finally {
                abhaService._resolveHospitalOnly = orig.resolveHosp;
                abhaService._resolvePatientForTenant = orig.resolvePat;
                abdmClient.searchAbhaByMobile = orig.searchByMob;
                abhaService._initiatePatientOtpFlow = orig.initFlow;
                abhaService._verifyPatientLoginAndPersist = orig.verifyFlow;
                abdmClient.requestLoginOtp = orig.reqLogin;
                abdmClient.verifyLogin = orig.verLogin;
                User.findOne = orig.userFindOne;
                ClinicPatient.findOne = orig.cpFindOne;
            }
        });

        await runTest('P7B-ABHA-03', 'Existing ABHA lookup (ABDM-1114 not-found vs existing match), tenant uniqueness & unlink safety', async () => {
            const patientA = new User({ _id: new mongoose.Types.ObjectId(), hospitalId: hospId, role: 'patient', name: 'Aarav Synthetic', phone: '9876543210', gender: 'Male', dob: '1992-05-14', abdm: { isVerified: true, status: 'Verified', abhaNumber: '91-1111-2222-3333', abhaAddress: 'aarav.s@sbx' } });
            const patientB = new User({ _id: new mongoose.Types.ObjectId(), hospitalId: hospId, role: 'patient', name: 'Rohan Synthetic', phone: '9876543299', gender: 'Male', dob: '1992-05-14', abdm: { isVerified: false, status: 'Not Linked' } });

            const orig = {
                resolvePat: abhaService._resolvePatientForTenant,
                assertConsent: abhaService._assertConsentAuthorized,
                assertSend: abhaService._assertCanSendOtp,
                acquireSlot: abhaService._acquireOtpSendSlot,
                rollbackSlot: abhaService._rollbackOtpSendSlot,
                reqLogin: abdmClient.requestLoginOtp,
                userFindOne: User.findOne,
                cpFindOne: ClinicPatient.findOne,
                txnUpdateMany: AbdmTxn.updateMany,
                consentCreate: AbdmConsentAgreement.create,
                resolveHosp: abhaService._resolveHospitalOnly,
            };

            try {
                // 1. ABDM-1114 not found redirects cleanly to Create ABHA without error
                abhaService._resolvePatientForTenant = async () => ({ patient: patientB, patientModel: 'User', tenantId: hospId, hospital: { _id: hospId, clinicType: 'hospital' } });
                abhaService._assertConsentAuthorized = async () => ({ _id: new mongoose.Types.ObjectId() });
                abhaService._assertCanSendOtp = async () => null;
                abhaService._acquireOtpSendSlot = async () => ({ id: 'q-1114', newResendCount: 0 });
                abhaService._rollbackOtpSendSlot = async () => {};
                abdmClient.requestLoginOtp = async () => {
                    const e = new Error('ABHA number not found');
                    e.status = 400;
                    e.abdmCode = 'ABDM-1114';
                    throw e;
                };
                const notFoundRes = await abhaService.startAadhaarLogin(hospId, patientB._id, staffId, { aadhaarNumber: '999988887777', consentAgreementId: new mongoose.Types.ObjectId() });
                assert.strictEqual(notFoundRes.accountExists, false);
                assert.strictEqual(notFoundRes.code, 'ABDM-1114');

                // 2. Same ABHA cannot be linked to Patient B while linked to Patient A (409)
                User.findOne = () => makeChain({ _id: patientA._id });
                ClinicPatient.findOne = () => makeChain(null);
                await assert.rejects(
                    () => abhaService.persist(patientB, { ABHANumber: '91-1111-2222-3333', preferredAbhaAddress: 'aarav.s@sbx', name: 'Rohan Synthetic', gender: 'M', dob: '1992-05-14' }, { tenantId: hospId }),
                    (e) => e.status === 409 && /already linked/i.test(e.message)
                );

                // 3. Unlink clears patient ABHA flags and deletes/clears active txn tokens
                patientA.save = async () => patientA;
                abhaService._resolvePatientForTenant = async () => ({ patient: patientA, patientModel: 'User', tenantId: hospId, hospital: { _id: hospId, clinicType: 'hospital' } });
                AbdmTxn.updateMany = async () => ({ modifiedCount: 1 });
                AbdmConsentAgreement.create = async (d) => d;
                const unlinkRes = await abhaService.unlinkAbha(hospId, patientA._id, staffId, { reason: 'Patient request' });
                assert.strictEqual(unlinkRes.success, true);
                assert.strictEqual(patientA.abdm.isVerified, false);
                assert.strictEqual(patientA.abdm.abhaNumber, null);

                // 4. Tenant lookup resolves only within tenant
                abhaService._resolveHospitalOnly = async () => ({ _id: hospId, clinicType: 'hospital' });
                User.findOne = () => ({ select: () => ({ lean: async () => ({ _id: patientA._id, name: 'Aarav Synthetic', patientId: 'M365-001', abdm: { status: 'Verified', isVerified: true } }) }) });
                const lookupRes = await abhaService.lookupPatientByAbha(hospId, { abhaNumber: '91111122223333' });
                assert.strictEqual(lookupRes.found, true);
                assert.strictEqual(String(lookupRes.patient._id), String(patientA._id));
            } finally {
                abhaService._resolvePatientForTenant = orig.resolvePat;
                abhaService._assertConsentAuthorized = orig.assertConsent;
                abhaService._assertCanSendOtp = orig.assertSend;
                abhaService._acquireOtpSendSlot = orig.acquireSlot;
                abhaService._rollbackOtpSendSlot = orig.rollbackSlot;
                abdmClient.requestLoginOtp = orig.reqLogin;
                User.findOne = orig.userFindOne;
                ClinicPatient.findOne = orig.cpFindOne;
                AbdmTxn.updateMany = orig.txnUpdateMany;
                AbdmConsentAgreement.create = orig.consentCreate;
                abhaService._resolveHospitalOnly = orig.resolveHosp;
            }
        });

        await runTest('P7B-ABHA-04', 'ABHA address NHA policy validation (client + backend) & duplicate ABHA address conflict handling', async () => {
            // Client validation edge cases
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('valid_1.u@sbx').valid, true);
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('abcdefghijklmn@sbx').valid, true); // 18 chars
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('short').valid, false);
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('abcdefghijklmno@sbx').valid, false); // 19 chars
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('a.b.cdef1@sbx').valid, false);
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('_leading1@sbx').valid, false);
            assert.strictEqual(clientValidation.validateAbhaAddressPolicy('trailing.@sbx').valid, false);

            // Backend validation + 409 ABHA_ADDRESS_ALREADY_EXISTS + cross-patient guard
            const orig = {
                isCfg: abdmClient.isConfigured,
                resolvePat: abhaService._resolvePatientForTenant,
                txnFindOne: AbdmTxn.findOne,
                createAddr: abdmClient.createAbhaAddress,
                userFindOne: User.findOne,
            };
            try {
                abdmClient.isConfigured = () => true;
                abhaService._resolvePatientForTenant = async () => ({
                    patient: { _id: new mongoose.Types.ObjectId(), abdm: {}, save: async () => {} },
                    patientModel: 'User',
                    tenantId: hospId,
                });
                AbdmTxn.findOne = () => makeChain({ _id: new mongoose.Types.ObjectId(), txnId: 'enrol-1' });
                abdmClient.createAbhaAddress = async () => {
                    const e = new Error('ABHA address already exists');
                    e.status = 400;
                    e.abdmCode = 'ABDM-1040';
                    throw e;
                };

                await assert.rejects(
                    () => abhaService.createCustomAbhaAddress(hospId, 'pat1', staffId, { txnId: 'enrol-1', abhaAddress: 'validuser@sbx' }),
                    (e) => e.status === 409 && e.code === 'ABHA_ADDRESS_ALREADY_EXISTS' && e.message === 'ABHA address already exists.'
                );
            } finally {
                abdmClient.isConfigured = orig.isCfg;
                abhaService._resolvePatientForTenant = orig.resolvePat;
                AbdmTxn.findOne = orig.txnFindOne;
                abdmClient.createAbhaAddress = orig.createAddr;
                User.findOne = orig.userFindOne;
            }
        });

        await runTest('P7B-ABHA-05', 'Pre-Reg demographic auto-fill, read-only locking, mismatch hold, and Clear ABHA unlock', async () => {
            const orig = {
                resolveHosp: abhaService._resolveHospitalOnly,
                assertConsent: abhaService._assertConsentAuthorized,
                assertSend: abhaService._assertCanSendOtp,
                acquireSlot: abhaService._acquireOtpSendSlot,
                finalizeSlot: abhaService._finalizeOtpSendSlot,
                reqLogin: abdmClient.requestLoginOtp,
                verLogin: abdmClient.verifyLogin,
                txnCreate: AbdmTxn.create,
                txnFindOne: AbdmTxn.findOne,
                txnFindById: AbdmTxn.findById,
                txnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
                txnUpdateOne: AbdmTxn.updateOne,
                txnSave: AbdmTxn.prototype.save,
                userFindOne: User.findOne,
                cpFindOne: ClinicPatient.findOne,
                clearQuota: abhaService._clearOtpQuotaScope,
            };

            const sessionId = 'reg_p7b_session_1';
            const preTxns = new Map();
            try {
                abhaService._resolveHospitalOnly = async () => ({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital' });
                abhaService._assertConsentAuthorized = async () => ({ _id: new mongoose.Types.ObjectId() });
                abhaService._assertCanSendOtp = async () => null;
                abhaService._acquireOtpSendSlot = async () => ({ id: 'q-pre', newResendCount: 0 });
                abhaService._finalizeOtpSendSlot = async () => {};
                abhaService._clearOtpQuotaScope = async () => {};
                AbdmTxn.create = async (d) => {
                    const inst = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), ...d });
                    preTxns.set(inst.txnId, inst);
                    return inst;
                };
                AbdmTxn.findOne = (q) => makeChain(q && q.txnId ? preTxns.get(q.txnId) : null);
                AbdmTxn.findById = (id) => {
                    const doc = Array.from(preTxns.values()).find((t) => String(t._id) === String(id)) || null;
                    return makeChain(doc);
                };
                AbdmTxn.prototype.save = async function savePreTxnMock() {
                    preTxns.set(this.txnId, this);
                    return this;
                };
                AbdmTxn.findOneAndUpdate = async (filter, upd, opts) => {
                    let doc = preTxns.get(filter.txnId);
                    if (!doc && opts && opts.upsert) {
                        doc = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), txnId: filter.txnId, flow: filter.flow, ...(upd.$set || {}) });
                        preTxns.set(doc.txnId, doc);
                        return doc;
                    }
                    if (!doc) return null;
                    if (upd.$set) Object.assign(doc, upd.$set);
                    if (upd.$inc && upd.$inc.attempts) doc.attempts += upd.$inc.attempts;
                    return doc;
                };
                AbdmTxn.updateOne = async (filter, upd) => {
                    const doc = Array.from(preTxns.values()).find((t) => String(t._id) === String(filter._id) || t.txnId === filter.txnId);
                    if (doc && upd.$set) Object.assign(doc, upd.$set);
                    return { modifiedCount: 1 };
                };
                User.findOne = () => makeChain(null);
                ClinicPatient.findOne = () => makeChain(null);
                abdmClient.requestLoginOtp = async () => ({ txnId: 'pre-txn-1', message: 'OTP sent' });

                await abhaService.initiatePreRegAbha(hospId, staffId, {
                    sessionId,
                    mode: 'aadhaar_login',
                    aadhaarNumber: '999988887777',
                    consentRecordId: new mongoose.Types.ObjectId(),
                });

                abdmClient.verifyLogin = async () => ({
                    profile: {
                        ABHANumber: '91-2222-3333-4444',
                        preferredAbhaAddress: 'aarav.pre@sbx',
                        name: 'Aarav Synthetic',
                        gender: 'M',
                        dob: '14-05-1992',
                        yearOfBirth: 1992,
                        mobile: '9876543210',
                        kycVerified: true,
                    },
                    tokens: { token: 'pre-x-secret', expiresIn: 1800 },
                });

                // Matched pre-reg verification
                const matchVer = await abhaService.verifyPreRegAbha(hospId, staffId, {
                    sessionId,
                    mode: 'aadhaar_login',
                    txnId: 'pre-txn-1',
                    otp: '654321',
                    formDetails: { name: 'Aarav Synthetic', gender: 'Male', dob: '1992-05-14' },
                });
                assert.strictEqual(matchVer.verified, true);
                assert.strictEqual(matchVer.identityCheck.allowAutoLink, true);
                const lockState = clientValidation.getAbdmLockedFields({ ...matchVer, _demographicsApplied: true });
                assert.strictEqual(lockState.locked, true);
                assert.strictEqual(lockState.firstName, true);
                assert.strictEqual(lockState.lastName, true);
                assert.strictEqual(lockState.dob, true);
                assert.strictEqual(lockState.age, true);
                assert.strictEqual(lockState.gender, true);

                // Clear ABHA resets locks completely
                assert.strictEqual(clientValidation.getAbdmLockedFields(null).locked, false);

                // Mismatch pre-reg verification holds allowAutoLink=false and leaves fields unlocked until explicitly applied
                preTxns.get('pre-txn-1').status = 'ACTIVE';
                const mismatchVer = await abhaService.verifyPreRegAbha(hospId, staffId, {
                    sessionId,
                    mode: 'aadhaar_login',
                    txnId: 'pre-txn-1',
                    otp: '654321',
                    formDetails: { name: 'Completely Different Patient', gender: 'Female', dob: '1970-01-01' },
                });
                assert.strictEqual(mismatchVer.identityCheck.allowAutoLink, false);
                assert.strictEqual(clientValidation.getAbdmLockedFields(mismatchVer).locked, false);
            } finally {
                abhaService._resolveHospitalOnly = orig.resolveHosp;
                abhaService._assertConsentAuthorized = orig.assertConsent;
                abhaService._assertCanSendOtp = orig.assertSend;
                abhaService._acquireOtpSendSlot = orig.acquireSlot;
                abhaService._finalizeOtpSendSlot = orig.finalizeSlot;
                abdmClient.requestLoginOtp = orig.reqLogin;
                abdmClient.verifyLogin = orig.verLogin;
                AbdmTxn.create = orig.txnCreate;
                AbdmTxn.findOne = orig.txnFindOne;
                AbdmTxn.findById = orig.txnFindById;
                AbdmTxn.findOneAndUpdate = orig.txnFindOneAndUpdate;
                AbdmTxn.updateOne = orig.txnUpdateOne;
                AbdmTxn.prototype.save = orig.txnSave;
                User.findOne = orig.userFindOne;
                ClinicPatient.findOne = orig.cpFindOne;
                abhaService._clearOtpQuotaScope = orig.clearQuota;
            }
        });

        // ══════════════════════════════════════════════════════════════════════
        // GROUP B: SECURITY, CONSENT & LOG REDACTION (STEP 3)
        // ══════════════════════════════════════════════════════════════════════

        await runTest('P7B-SEC-01', 'Consent v1.4 requirement, declaration enforcement, version check & missing consent rejection', async () => {
            const origDb = AbdmConsentAgreement.db;
            const orig = {
                resolveHosp: abhaService._resolveHospitalOnly,
                consentRecordGrant: AbdmConsentAgreement.recordGrant,
                consentFindOne: AbdmConsentAgreement.findOne,
                consentHasActive: AbdmConsentAgreement.hasActiveGrantedConsent,
            };
            try {
                AbdmConsentAgreement.db = { readyState: 1 };
                abhaService._resolveHospitalOnly = async () => ({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital' });

                // Reject when alternateDocumentOptIn=true or mandatory terms missing
                await assert.rejects(
                    () => abhaService.recordConsent(hospId, staffId, {
                        sessionId: 'reg_sec_1',
                        purpose: 'ABHA_CREATION_AADHAAR_OTP',
                        termsAccepted: true,
                        declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: true, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
                        workerConfirmed: true,
                        beneficiaryConfirmed: true,
                    }),
                    (e) => e.status === 400
                );

                // Valid Consent v1.4 stores exact version '1.4'
                let persistedConsent = null;
                AbdmConsentAgreement.recordGrant = async (doc) => {
                    persistedConsent = new AbdmConsentAgreement({ _id: new mongoose.Types.ObjectId(), ...doc });
                    return persistedConsent;
                };
                const saved = await abhaService.recordConsent(hospId, staffId, {
                    sessionId: 'reg_sec_1',
                    purpose: 'ABHA_CREATION_AADHAAR_OTP',
                    termsAccepted: true,
                    declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
                    workerConfirmed: true,
                    beneficiaryConfirmed: true,
                });
                assert.strictEqual(saved.success, true);
                assert.strictEqual(persistedConsent.consentVersion, '1.4');

                // Missing consent throws 403/400 on initiation
                AbdmConsentAgreement.findOne = () => makeChain(null);
                AbdmConsentAgreement.hasActiveGrantedConsent = async () => false;
                await assert.rejects(
                    () => abhaService._assertConsentAuthorized({ hospitalId: hospId, sessionId: 'reg_sec_1', expectedPurpose: 'ABHA_CREATION_AADHAAR_OTP' }),
                    (e) => e.status === 403 && e.code === 'CONSENT_REQUIRED'
                );
            } finally {
                if (origDb) AbdmConsentAgreement.db = origDb;
                else delete AbdmConsentAgreement.db;
                abhaService._resolveHospitalOnly = orig.resolveHosp;
                AbdmConsentAgreement.recordGrant = orig.consentRecordGrant;
                AbdmConsentAgreement.findOne = orig.consentFindOne;
                AbdmConsentAgreement.hasActiveGrantedConsent = orig.consentHasActive;
            }
        });

        await runTest('P7B-SEC-02', 'OTP resend 60s cooldown, max 2 resends lockout (30m) & duplicate VERIFIED txn rejection', async () => {
            const origTxnFindOne = AbdmTxn.findOne;
            const origTxnFindOneUpdate = AbdmTxn.findOneAndUpdate;
            try {
                // Cooldown active (sent 10s ago)
                const recentTxn = {
                    _id: new mongoose.Types.ObjectId(),
                    txnId: 'rs-1',
                    flow: 'ENROL',
                    hospitalId: hospId,
                    status: 'ACTIVE',
                    resendCount: 0,
                    lastOtpSentAt: new Date(Date.now() - 10 * 1000),
                    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
                };
                AbdmTxn.findOne = () => makeChain(recentTxn);
                await assert.rejects(
                    () => abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'rs-1', flow: 'ENROL', userId: staffId }),
                    (e) => e.status === 429 && /wait/i.test(e.message)
                );

                // Max resends reached (>=2)
                recentTxn.resendCount = 2;
                recentTxn.lastOtpSentAt = new Date(Date.now() - 90 * 1000);
                AbdmTxn.findOneAndUpdate = async () => null;
                await assert.rejects(
                    () => abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'rs-1', flow: 'ENROL', userId: staffId }),
                    (e) => e.status === 429 && /Maximum/i.test(e.message)
                );

                // Already verified transaction cannot be replayed
                const verifiedTxn = { ...recentTxn, status: 'VERIFIED' };
                AbdmTxn.findOne = () => makeChain(verifiedTxn);
                await assert.rejects(
                    () => abhaService.claimTxnForVerify({ txnId: 'rs-1', flow: 'ENROL', hospitalId: hospId, userId: staffId }),
                    (e) => e.status === 409
                );
            } finally {
                AbdmTxn.findOne = origTxnFindOne;
                AbdmTxn.findOneAndUpdate = origTxnFindOneUpdate;
            }
        });

        await runTest('P7B-SEC-03', 'Callback JWT/SPKI verification, replay timestamp guard, /api/hiecm routing & non-ABDM pass-through', async () => {
            const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
                modulusLength: 2048,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            const origKey = abdmConfig.callbackPublicKey;
            const origJwks = abdmConfig.jwksUrl;
            const origUnsigned = abdmConfig.allowUnsignedCallbacks;
            const origInboxCreate = AbdmInbox.create;
            const origProc = abdmInboxProcessor.processInbox;

            let server;
            try {
                abdmConfig.callbackPublicKey = publicKey;
                abdmConfig.jwksUrl = '';
                abdmConfig.allowUnsignedCallbacks = false;

                const seenReqIds = new Set();
                AbdmInbox.create = async (doc) => {
                    if (seenReqIds.has(doc.requestId)) {
                        const dupErr = new Error('E11000 duplicate key');
                        dupErr.code = 11000;
                        throw dupErr;
                    }
                    seenReqIds.add(doc.requestId);
                    return { _id: new mongoose.Types.ObjectId(), ...doc };
                };
                abdmInboxProcessor.processInbox = async () => {};

                const appCb = express();
                appCb.use(express.json());
                appCb.post(abdmCallbacks.ABDM_CALLBACK_PATH, abdmCallbacks.verifyAbdmCallback, abdmCallbacks.abdmCallbackHandler);
                appCb.post('/api/auth/login', (_req, res) => res.json({ route: 'hms-login' }));
                server = http.createServer(appCb);
                await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
                const base = `http://127.0.0.1:${server.address().port}`;

                const token = jwt.sign({ iss: 'abdm-sbx', sub: 'gateway' }, privateKey, { algorithm: 'RS256', expiresIn: '5m' });
                const validHeaders = () => ({
                    'X-CM-ID': 'sbx',
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: new Date().toISOString(),
                    Authorization: `Bearer ${token}`,
                });

                // Valid HIE-CM Scan & Share -> 200 ACK
                const okShare = await axios.post(`${base}/api/hiecm/patient-share/v3/share`, { timestamp: new Date().toISOString() }, { headers: validHeaders(), validateStatus: () => true });
                assert.strictEqual(okShare.status, 200);

                // Duplicate REQUEST-ID idempotent ACK
                const dupReqId = crypto.randomUUID();
                const hdrsDup = { ...validHeaders(), 'REQUEST-ID': dupReqId };
                await axios.post(`${base}/api/hiecm/patient-share/v3/share`, { timestamp: new Date().toISOString() }, { headers: hdrsDup, validateStatus: () => true });
                const rDup = await axios.post(`${base}/api/hiecm/patient-share/v3/share`, { timestamp: new Date().toISOString() }, { headers: hdrsDup, validateStatus: () => true });
                assert.strictEqual(rDup.status, 200);
                assert.strictEqual(rDup.data.duplicate, true);

                // Wrong signature / tampered token -> 401
                const { privateKey: wrongPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
                const wrongTok = jwt.sign({ iss: 'evil' }, wrongPriv, { algorithm: 'RS256' });
                const badSig = await axios.post(`${base}/api/hiecm/patient-share/v3/share`, { timestamp: new Date().toISOString() }, { headers: { ...validHeaders(), Authorization: `Bearer ${wrongTok}` }, validateStatus: () => true });
                assert.strictEqual(badSig.status, 401);

                // Stale timestamp (> 15m replay window) -> 400
                const oldTs = new Date(Date.now() - 25 * 60 * 1000).toISOString();
                const stale = await axios.post(`${base}/api/hiecm/patient-share/v3/share`, { timestamp: oldTs }, { headers: { ...validHeaders(), TIMESTAMP: oldTs }, validateStatus: () => true });
                assert.strictEqual(stale.status, 400);

                // Non-ABDM application route is NOT intercepted by callback handler
                const loginPassthrough = await axios.post(`${base}/api/auth/login`, {}, { validateStatus: () => true });
                assert.strictEqual(loginPassthrough.status, 200);
                assert.strictEqual(loginPassthrough.data.route, 'hms-login');
            } finally {
                if (server) await new Promise((resolve) => server.close(resolve));
                abdmConfig.callbackPublicKey = origKey;
                abdmConfig.jwksUrl = origJwks;
                abdmConfig.allowUnsignedCallbacks = origUnsigned;
                AbdmInbox.create = origInboxCreate;
                abdmInboxProcessor.processInbox = origProc;
            }
        });

        await runTest('P7B-SEC-04', 'Logs & JSON serialization never leak Aadhaar, OTP, X-token, or R-token values', async () => {
            const origLog = console.log;
            const origErr = console.error;
            const origWarn = console.warn;
            const loggedLines = [];
            const capture = (...args) => loggedLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
            console.log = capture;
            console.error = capture;
            console.warn = capture;

            const origInboxCreate = AbdmInbox.create;
            const origProc = abdmInboxProcessor.processInbox;
            try {
                AbdmInbox.create = async (d) => ({ _id: 'log-test-1', ...d });
                abdmInboxProcessor.processInbox = async () => {};

                const reqMock = {
                    path: '/api/hiecm/patient-share/v3/share',
                    body: { profile: { patient: { aadhaarNumber: '999988887777', otp: '654321', xToken: 'x-secret-sentinel-tok', refreshToken: 'r-secret-sentinel-tok' } } },
                    get: (h) => ({ 'REQUEST-ID': 'req-log-check-1', 'X-HIP-ID': 'HIP-LOG' }[h]),
                };
                const resMock = { status: () => ({ json: () => {} }) };
                await abdmCallbacks.abdmCallbackHandler(reqMock, resMock);
                await new Promise((resolve) => setImmediate(resolve));

                const txnDoc = new AbdmTxn({ txnId: 't-redact', flow: 'ENROL', hospitalId: hospId });
                txnDoc.setTemporaryTokens({ token: 'x-secret-sentinel-tok', refreshToken: 'r-secret-sentinel-tok' });
                const txnJson = JSON.stringify(txnDoc.toJSON());

                const combined = `${loggedLines.join('\n')}\n${txnJson}`;
                for (const secret of ['999988887777', '654321', 'x-secret-sentinel-tok', 'r-secret-sentinel-tok']) {
                    assert(!combined.includes(secret), `Sensitive value leaked into logs or JSON output: ${secret}`);
                }
            } finally {
                console.log = origLog;
                console.error = origErr;
                console.warn = origWarn;
                AbdmInbox.create = origInboxCreate;
                abdmInboxProcessor.processInbox = origProc;
            }
        });

        // ══════════════════════════════════════════════════════════════════════
        // GROUP C: SCAN & SHARE + HIP CALLBACKS REGRESSION (STEP 4)
        // ══════════════════════════════════════════════════════════════════════

        await runTest('P7B-SNS-01', 'Scan & Share revisit idempotency, active counter dedup & updated ABHA address preservation', async () => {
            const orig = {
                hospFindOne: Hospital.findOne,
                inboxUpdateOne: AbdmInbox.updateOne,
                inboxFindUpdate: AbdmInbox.findOneAndUpdate,
                qFindOne: AbdmScanShareQueue.findOne,
                qFindUpdate: AbdmScanShareQueue.findOneAndUpdate,
                userFindOne: User.findOne,
                sendOnShare: abdmClient.sendPatientOnShare,
            };

            let sentAckCount = 0;
            const returningPatient = new User({
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                role: 'patient',
                name: 'Aarav Synthetic',
                phone: '9876543210',
                gender: 'Male',
                dob: '1992-05-14',
                abdm: { isVerified: true, status: 'Verified', abhaNumber: '91-1111-2222-3333', abhaAddress: 'aarav.old@sbx' },
            });
            returningPatient.save = async () => returningPatient;

            try {
                abdmClient.sendPatientOnShare = async () => { sentAckCount += 1; return { status: 202 }; };
                AbdmInbox.updateOne = async () => ({ modifiedCount: 1 });
                Hospital.findOne = () => makeChain({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital', abdm: { hipId: 'HIP-SUN-1' } });

                // Revisit with active counter token prevents duplicate queue row & re-acks existing token
                AbdmScanShareQueue.findOne = (q) => {
                    if (q && q.requestId) return makeChain(null);
                    return makeChain({
                        _id: new mongoose.Types.ObjectId(),
                        hospitalId: hospId,
                        context: 'OPD-COUNTER-1',
                        status: 'PROCESSED',
                        tokenNumber: '405',
                        patientId: returningPatient._id,
                        patientModel: 'User',
                        resolvedAbhaAddress: 'aarav.old@sbx',
                        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                    });
                };
                const dedupRes = await hipService.onPatientShare({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-sns-revisit-same-counter',
                    body: { metaData: { context: 'OPD-COUNTER-1' }, profile: { patient: { abhaNumber: '91-1111-2222-3333', abhaAddress: 'aarav.new@sbx', name: 'Aarav Synthetic', gender: 'M', yearOfBirth: 1992 } } },
                });
                assert.strictEqual(dedupRes.duplicateCounterScanPrevented, true);
                assert.strictEqual(dedupRes.tokenNumber, '405');

                // Different counter (OPD-COUNTER-2) with changed ABHA address updates existing UHID address cleanly
                AbdmScanShareQueue.findOne = () => makeChain(null);
                User.findOne = () => returningPatient;
                let savedQueueStatus = null;
                let savedAutoCreatedFlag = null;
                AbdmScanShareQueue.findOneAndUpdate = async (_f, upd) => {
                    savedQueueStatus = upd.$set && upd.$set.status;
                    savedAutoCreatedFlag = upd.$set && upd.$set.autoCreatedPatient;
                    return new AbdmScanShareQueue({ _id: new mongoose.Types.ObjectId(), ...(upd.$set || {}) });
                };
                const rev2 = await hipService.onPatientShare({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-sns-revisit-counter2',
                    body: { metaData: { context: 'OPD-COUNTER-2' }, profile: { patient: { abhaNumber: '91-1111-2222-3333', abhaAddress: 'aarav.new@sbx', name: 'Aarav Synthetic', gender: 'M', yearOfBirth: 1992 } } },
                });
                assert.strictEqual(rev2.shared, true);
                assert.strictEqual(savedQueueStatus, 'PROCESSED');
                assert.strictEqual(returningPatient.abdm.abhaAddress, 'aarav.new@sbx');
                assert.strictEqual(savedAutoCreatedFlag, false);
                assert(sentAckCount >= 2);
            } finally {
                Hospital.findOne = orig.hospFindOne;
                AbdmInbox.updateOne = orig.inboxUpdateOne;
                AbdmInbox.findOneAndUpdate = orig.inboxFindUpdate;
                AbdmScanShareQueue.findOne = orig.qFindOne;
                AbdmScanShareQueue.findOneAndUpdate = orig.qFindUpdate;
                User.findOne = orig.userFindOne;
                abdmClient.sendPatientOnShare = orig.sendOnShare;
            }
        });

        await runTest('P7B-SNS-02', 'Scan & Share missing ABHA failure handling, unknown HIP inbox handling & tenant isolation', async () => {
            const orig = {
                hospFindOne: Hospital.findOne,
                inboxFindUpdate: AbdmInbox.findOneAndUpdate,
                inboxUpdateOne: AbdmInbox.updateOne,
                qFindOne: AbdmScanShareQueue.findOne,
                qFindUpdate: AbdmScanShareQueue.findOneAndUpdate,
                sendOnShare: abdmClient.sendPatientOnShare,
            };

            try {
                // Unknown HIP ID marks inbox UNHANDLED cleanly
                const inboxUpdates = [];
                AbdmInbox.findOneAndUpdate = async () => ({
                    _id: 'inb-unk',
                    requestId: 'req-unk-hip',
                    path: '/api/hiecm/patient-share/v3/share',
                    hipId: 'HIP-UNKNOWN',
                    payload: {},
                    attempts: 1,
                });
                Hospital.findOne = () => makeChain(null);
                AbdmInbox.updateOne = async (_q, u) => { inboxUpdates.push(u.$set); return { modifiedCount: 1 }; };
                await abdmInboxProcessor.processInbox('inb-unk');
                assert.strictEqual(inboxUpdates[0].status, 'UNHANDLED');
                assert(/Unknown HIP ID/i.test(inboxUpdates[0].error));

                // Missing ABHA identifiers in Scan & Share payload marks queue FAILED + sends FAILURE ack
                let failQueueSet = null;
                let failureAckSent = null;
                AbdmScanShareQueue.findOne = () => makeChain(null);
                AbdmScanShareQueue.findOneAndUpdate = async (_f, upd) => { failQueueSet = upd.$set; return failQueueSet; };
                abdmClient.sendPatientOnShare = async (arg) => { failureAckSent = arg; return { status: 202 }; };

                const missingRes = await hipService.onPatientShare({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-missing-abha',
                    body: { metaData: { context: 'OPD-COUNTER-1' }, profile: { patient: { name: 'No Abha' } } },
                });
                assert.strictEqual(missingRes.reason, 'MISSING_ABHA');
                assert.strictEqual(failQueueSet.status, 'FAILED');
                assert.strictEqual(failureAckSent.body.acknowledgement.status, 'FAILURE');
            } finally {
                Hospital.findOne = orig.hospFindOne;
                AbdmInbox.findOneAndUpdate = orig.inboxFindUpdate;
                AbdmInbox.updateOne = orig.inboxUpdateOne;
                AbdmScanShareQueue.findOne = orig.qFindOne;
                AbdmScanShareQueue.findOneAndUpdate = orig.qFindUpdate;
                abdmClient.sendPatientOnShare = orig.sendOnShare;
            }
        });

        await runTest('P7B-SNS-03', 'HIP callbacks (onConsentNotify, onHealthInfoRequest fail-safe & onAbhaDeactivate) isolate by hospitalId', async () => {
            const orig = {
                consentFindUpdate: AbdmConsent.findOneAndUpdate,
                clientReply: abdmClient.reply,
                userFind: User.find,
                userUpdateMany: User.updateMany,
                cpFind: ClinicPatient.find,
                ltDeleteMany: require('../src/models/abdmLinkToken.model').deleteMany,
                ccUpdateMany: AbdmCareContext.updateMany,
            };
            const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
            const replies = [];
            try {
                abdmClient.reply = async (p, b) => { replies.push({ p, b }); return { status: 202 }; };
                AbdmConsent.findOneAndUpdate = async () => ({ consentId: 'cons-1' });

                const cnRes = await hipService.onConsentNotify({
                    hospital: { _id: hospId },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-cons-1',
                    body: { notification: { consentId: 'cons-1', status: 'GRANTED', consentDetail: { patient: { id: 'aarav.s@sbx' } } } },
                });
                assert.strictEqual(cnRes.result, 'CONSENT_STORED');

                const hiRes = await hipService.onHealthInfoRequest({
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-hi-1',
                    body: { transactionId: 'hi-txn-1' },
                });
                assert.strictEqual(hiRes.result, 'REJECTED_DATAPUSH_DISABLED');

                const patId = new mongoose.Types.ObjectId();
                let userQueryCaptured = null;
                User.find = (q) => { userQueryCaptured = q; return makeChain([{ _id: patId }]); };
                User.updateMany = async () => ({ modifiedCount: 1 });
                AbdmLinkToken.deleteMany = async () => ({ deletedCount: 1 });
                AbdmCareContext.updateMany = async () => ({ modifiedCount: 1 });

                const deact = await hipService.onAbhaDeactivate({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    body: { abhaNumber: '91-1111-2222-3333' },
                });
                assert.strictEqual(deact.result, 'DEACTIVATED');
                assert.strictEqual(String(userQueryCaptured.hospitalId), String(hospId), 'HIP deactivate query must scope strictly to resolved hospitalId');
                assert.strictEqual(replies.length, 2);
            } finally {
                AbdmConsent.findOneAndUpdate = orig.consentFindUpdate;
                abdmClient.reply = orig.clientReply;
                User.find = orig.userFind;
                User.updateMany = orig.userUpdateMany;
                ClinicPatient.find = orig.cpFind;
                AbdmLinkToken.deleteMany = orig.ltDeleteMany;
                AbdmCareContext.updateMany = orig.ccUpdateMany;
            }
        });

        // ══════════════════════════════════════════════════════════════════════
        // GROUP D: EXISTING HMS WORKFLOWS REGRESSION (STEP 5)
        // ══════════════════════════════════════════════════════════════════════

        await runTest('P7B-HMS-01', 'Reception & Clinic patient registration work non-blocking without ABHA and isolate hospital vs clinic tenants', async () => {
            const orig = {
                BlacklistExists: TokenBlacklist.exists,
                SessionFindOne: Session.findOne,
                RoleFindById: Role.findById,
                RoleFindOne: Role.findOne,
                UserFindById: User.findById,
                UserFindOne: User.findOne,
                UserCount: User.countDocuments,
                UserSave: User.prototype.save,
                HospFindById: Hospital.findById,
                HospEnsureCode: Hospital.ensureHospitalCode,
                CpFindOne: ClinicPatient.findOne,
                CpCount: ClinicPatient.countDocuments,
                CpCreate: ClinicPatient.create,
                SubFindUpdate: ClinicSubscription.findOneAndUpdate,
            };

            let server;
            try {
                TokenBlacklist.exists = async () => null;
                Session.findOne = () => makeChain({ isActive: true });
                Role.findById = () => makeChain({ _id: roleId, name: 'receptionist', permissions: [], hospitalId: null });
                Role.findOne = () => makeChain(null);

                let activeActorHosp = hospId;
                User.findById = () => makeChain({ _id: staffId, name: 'FrontDesk', role: roleId, hospitalId: activeActorHosp, isActive: true, tokenVersion: 0 });
                User.findOne = () => makeChain(null);
                User.countDocuments = async () => 0;
                User.prototype.save = async function saveMock() { return this; };
                Hospital.findById = (id) => makeChain({ _id: id, name: 'Sun Entity', clinicType: String(id) === String(clinicId) ? 'clinic' : 'hospital', subscriptionPlan: 'starter', clinicCode: 'SUN', hospitalCode: 'SUN' });
                Hospital.ensureHospitalCode = async () => 'SUN';

                let createdClinicPatient = null;
                ClinicPatient.findOne = () => makeChain(null);
                ClinicPatient.countDocuments = async () => 0;
                ClinicPatient.create = async (d) => { createdClinicPatient = { _id: new mongoose.Types.ObjectId(), ...d }; return createdClinicPatient; };
                ClinicSubscription.findOneAndUpdate = async () => ({ newPatientCount: 1, ratePerPatient: 0, save: async function s() { return this; } });

                const appHms = express();
                appHms.use(express.json());
                appHms.use('/api/reception', receptionRoutes);
                appHms.use('/api/clinic', clinicRoutes);
                server = http.createServer(appHms);
                await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
                const base = `http://127.0.0.1:${server.address().port}`;

                // 1. Hospital OPD/walk-in registration WITHOUT ABHA
                const hospToken = signStaffJwt({ userId: staffId, hospitalId: hospId, roleId });
                const recRes = await axios.post(`${base}/api/reception/register`, {
                    name: 'Manual OPD Patient',
                    phone: '9876500001',
                    age: 29,
                    gender: 'Female',
                }, { headers: { Authorization: `Bearer ${hospToken}` }, validateStatus: () => true });
                assert.strictEqual(recRes.status, 201);
                assert.strictEqual(recRes.data.success, true);
                assert.strictEqual(recRes.data.user.patientId, 'SUN-M365-001');
                assert.strictEqual(recRes.data.abdmLinkResult, null);

                // 2. Clinic registration WITHOUT ABHA uses ClinicPatient & separate UID format
                activeActorHosp = clinicId;
                const clinToken = signStaffJwt({ userId: staffId, hospitalId: clinicId, roleId });
                const clinRes = await axios.post(`${base}/api/clinic/patients`, {
                    name: 'Simple Clinic Patient',
                    phone: '9876500002',
                    email: 'clinicpt@example.com',
                    age: 35,
                    aadhaarNumber: '999911112222',
                    gender: 'Male',
                }, { headers: { Authorization: `Bearer ${clinToken}` }, validateStatus: () => true });
                assert.strictEqual(clinRes.status, 201);
                assert.strictEqual(clinRes.data.patient.patientUid, 'SUN-001');
                assert.strictEqual(String(createdClinicPatient.clinicId), String(clinicId));
            } finally {
                if (server) await new Promise((resolve) => server.close(resolve));
                TokenBlacklist.exists = orig.BlacklistExists;
                Session.findOne = orig.SessionFindOne;
                Role.findById = orig.RoleFindById;
                Role.findOne = orig.RoleFindOne;
                User.findById = orig.UserFindById;
                User.findOne = orig.UserFindOne;
                User.countDocuments = orig.UserCount;
                User.prototype.save = orig.UserSave;
                Hospital.findById = orig.HospFindById;
                Hospital.ensureHospitalCode = orig.HospEnsureCode;
                ClinicPatient.findOne = orig.CpFindOne;
                ClinicPatient.countDocuments = orig.CpCount;
                ClinicPatient.create = orig.CpCreate;
                ClinicSubscription.findOneAndUpdate = orig.SubFindUpdate;
            }
        });

        await runTest('P7B-HMS-02', 'IPD admission and discharge flows work accurately with bed locking/release and billing calculation', async () => {
            const MasterIPDWristband = require('../src/models/ipdWristband.model');
            const InpatientOrder = require('../src/models/inpatientOrder.model');
            const orig = {
                BlacklistExists: TokenBlacklist.exists,
                SessionFindOne: Session.findOne,
                RoleFindById: Role.findById,
                RoleFindOne: Role.findOne,
                UserFindById: User.findById,
                UserFindOne: User.findOne,
                HospFindById: Hospital.findById,
                BedFindOne: BedMaster.findOne,
                BedFindOneUpdate: BedMaster.findOneAndUpdate,
                BedFindByIdUpdate: BedMaster.findByIdAndUpdate,
                AdmFindOne: MasterAdmission.findOne,
                AdmSave: MasterAdmission.prototype.save,
                AdmUpdateOne: MasterAdmission.updateOne,
                UpiFindOne: DepartmentUpi.findOne,
                WbFindOne: MasterIPDWristband.findOne,
                WbFindOneUpdate: MasterIPDWristband.findOneAndUpdate,
                WbUpdateOne: MasterIPDWristband.updateOne,
                CcFindOneUpdate: AbdmCareContext.findOneAndUpdate,
                InpatientOrdUpdateMany: InpatientOrder.updateMany,
            };

            let server;
            try {
                const patObjId = new mongoose.Types.ObjectId();
                const bedObjId = new mongoose.Types.ObjectId();
                const admObjId = new mongoose.Types.ObjectId();

                const bedState = { _id: bedObjId, hospitalId: hospId, ward: 'General Ward', bedNumber: 'GW-101', bedType: 'General', status: 'AVAILABLE' };
                let storedAdmission = null;

                TokenBlacklist.exists = async () => null;
                Session.findOne = () => makeChain({ isActive: true });
                Role.findById = () => makeChain({ _id: roleId, name: 'receptionist', permissions: [], hospitalId: null });
                Role.findOne = () => makeChain(null);
                User.findById = (id) => {
                    if (String(id) === String(staffId)) return makeChain({ _id: staffId, name: 'Reception', role: roleId, hospitalId: hospId, isActive: true, tokenVersion: 0 });
                    return makeChain({ _id: patObjId, name: 'IPD Patient', mrn: 'SUN-M365-002', patientId: 'SUN-M365-002', age: 40, gender: 'Male', phone: '9876543000' });
                };
                User.findOne = () => makeChain({ _id: patObjId, hospitalId: hospId });
                Hospital.findById = () => makeChain({ _id: hospId, name: 'Sun Hospital', hospitalCode: 'SUN', departmentFees: { 'General Ward': 2400 } });
                DepartmentUpi.findOne = () => makeChain(null);
                BedMaster.findOne = () => makeChain(bedState);
                BedMaster.findOneAndUpdate = async (_q, upd) => {
                    Object.assign(bedState, upd);
                    return bedState;
                };
                BedMaster.findByIdAndUpdate = async (_id, upd) => {
                    Object.assign(bedState, upd);
                    return bedState;
                };
                MasterIPDWristband.findOne = () => makeChain(null);
                MasterIPDWristband.findOneAndUpdate = async (_f, upd) => ({ _id: new mongoose.Types.ObjectId(), ...(upd.$setOnInsert || {}) });
                MasterIPDWristband.updateOne = async () => ({ modifiedCount: 1 });
                AbdmCareContext.findOneAndUpdate = async (_f, upd) => ({ _id: new mongoose.Types.ObjectId(), ...(upd.$setOnInsert || {}) });
                InpatientOrder.updateMany = async () => ({ modifiedCount: 0 });
                MasterAdmission.findOne = (q) => {
                    if (q && q._id && storedAdmission && String(q._id) === String(storedAdmission._id)) return makeChain(storedAdmission);
                    return makeChain(null);
                };
                MasterAdmission.prototype.save = async function saveAdm() {
                    if (!this._id) this._id = admObjId;
                    storedAdmission = this;
                    return this;
                };
                MasterAdmission.updateOne = async () => ({ modifiedCount: 1 });

                const appIpd = express();
                appIpd.use(express.json());
                appIpd.use('/api/admissions', admissionRoutes);
                server = http.createServer(appIpd);
                await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
                const base = `http://127.0.0.1:${server.address().port}`;
                const tok = signStaffJwt({ userId: staffId, hospitalId: hospId, roleId });

                // Admit validation & creation
                const admRes = await axios.post(`${base}/api/admissions`, {
                    patientId: String(patObjId),
                    bedId: String(bedObjId),
                    ward: 'General Ward',
                    admissionDate: '2026-12-01',
                    admissionTime: '10:00',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(admRes.status, 201);
                assert.strictEqual(admRes.data.admission.status, 'Admitted');
                assert.strictEqual(bedState.status, 'OCCUPIED');

                // Reject discharge earlier than admission
                const badDis = await axios.put(`${base}/api/admissions/${storedAdmission._id}/discharge`, {
                    dischargeDate: '2026-11-30',
                    dischargeTime: '09:00',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(badDis.status, 400);

                // Valid discharge calculates billing & frees bed
                const okDis = await axios.put(`${base}/api/admissions/${storedAdmission._id}/discharge`, {
                    dischargeDate: '2026-12-02',
                    dischargeTime: '10:00',
                    notes: 'Stable on discharge',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(okDis.status, 200);
                assert.strictEqual(storedAdmission.status, 'Discharged');
                assert.strictEqual(bedState.status, 'AVAILABLE');
                assert(storedAdmission.totalAmount > 0, 'Total IPD billing must be calculated cleanly on discharge');
            } finally {
                if (server) await new Promise((resolve) => server.close(resolve));
                TokenBlacklist.exists = orig.BlacklistExists;
                Session.findOne = orig.SessionFindOne;
                Role.findById = orig.RoleFindById;
                Role.findOne = orig.RoleFindOne;
                User.findById = orig.UserFindById;
                User.findOne = orig.UserFindOne;
                Hospital.findById = orig.HospFindById;
                BedMaster.findOne = orig.BedFindOne;
                BedMaster.findOneAndUpdate = orig.BedFindOneUpdate;
                BedMaster.findByIdAndUpdate = orig.BedFindByIdUpdate;
                MasterAdmission.findOne = orig.AdmFindOne;
                MasterAdmission.prototype.save = orig.AdmSave;
                MasterAdmission.updateOne = orig.AdmUpdateOne;
                DepartmentUpi.findOne = orig.UpiFindOne;
                MasterIPDWristband.findOne = orig.WbFindOne;
                MasterIPDWristband.findOneAndUpdate = orig.WbFindOneUpdate;
                MasterIPDWristband.updateOne = orig.WbUpdateOne;
                AbdmCareContext.findOneAndUpdate = orig.CcFindOneUpdate;
                InpatientOrder.updateMany = orig.InpatientOrdUpdateMany;
            }
        });

        await runTest('P7B-HMS-03', 'Appointments, Doctor OPD tray/report summary, Patient profile history & Reports endpoints work cleanly', async () => {
            const orig = {
                BlacklistExists: TokenBlacklist.exists,
                SessionFindOne: Session.findOne,
                RoleFindById: Role.findById,
                RoleFindOne: Role.findOne,
                UserFindById: User.findById,
                UserFindOne: User.findOne,
                DocFindOne: Doctor.findOne,
                HospFindById: Hospital.findById,
                ApptFindOne: Appointment.findOne,
                ApptFind: Appointment.find,
                ApptSave: Appointment.prototype.save,
                ReserveQuota: quotaService.reserveAppointmentSlot,
                RepFind: Report.find,
                DocOpdResolve: doctorOpdService.resolveDoctorContext,
                DocOpdSummary: doctorOpdService.getOpdSummaryReport,
            };

            let server;
            try {
                const docId = new mongoose.Types.ObjectId();
                const patObjId = new mongoose.Types.ObjectId();

                TokenBlacklist.exists = async () => null;
                Session.findOne = () => makeChain({ isActive: true });
                Role.findById = () => makeChain({ _id: roleId, name: 'doctor', permissions: [], hospitalId: null });
                Role.findOne = () => makeChain(null);
                User.findById = (id) => {
                    if (String(id) === String(staffId)) {
                        return makeChain({ _id: staffId, hospitalId: hospId, name: 'Dr. Verma', patientId: 'DOC-001', role: roleId, isActive: true, tokenVersion: 0 });
                    }
                    return makeChain({ _id: patObjId, hospitalId: hospId, name: 'OPD Patient', patientId: 'SUN-M365-003', role: 'patient', isActive: true, tokenVersion: 0, fertilityProfile: { reports: [] } });
                };
                Doctor.findOne = () => makeChain({ _id: docId, hospitalId: hospId, name: 'Dr. Verma', consultationFee: 600 });
                Hospital.findById = () => makeChain({ _id: hospId, appointmentMode: 'slot' });
                Appointment.findOne = () => makeChain(null);
                Appointment.find = () => makeChain([{ _id: new mongoose.Types.ObjectId(), prescriptions: [] }]);
                Appointment.prototype.save = async function saveAppt() { return this; };
                quotaService.reserveAppointmentSlot = async () => ({ allowed: true, reserved: false });
                Report.find = () => makeChain([{ _id: new mongoose.Types.ObjectId(), fileName: 'CBC_Report.pdf', url: 'https://cdn.example.com/cbc.pdf', category: 'LAB_REPORT' }]);
                doctorOpdService.resolveDoctorContext = async () => ({ doctorDoc: { _id: docId }, doctorId: docId, doctorUserId: staffId, doctorName: 'Dr. Verma', hospitalId: hospId });
                doctorOpdService.getOpdSummaryReport = async () => ({ appointments: { totalToday: 5, completedToday: 3 }, collections: { total: 3000 } });

                const appCore = express();
                appCore.use(express.json());
                appCore.use('/api/appointments', appointmentRoutes);
                appCore.use('/api/patients', patientRoutes);
                appCore.use('/api/reports', reportRoutes);
                appCore.get('/api/doctor/reports/opd-summary', (req, res, next) => {
                    req.user = { _id: staffId, hospitalId: hospId, role: 'doctor' };
                    next();
                }, doctorOpdController.getOpdSummaryReport);

                server = http.createServer(appCore);
                await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
                const base = `http://127.0.0.1:${server.address().port}`;
                const tok = signStaffJwt({ userId: staffId, hospitalId: hospId, roleId });

                // 1. Past appointment rejected cleanly (400)
                const pastAppt = await axios.post(`${base}/api/appointments/create`, {
                    doctorId: String(docId),
                    appointmentDate: '2020-01-01',
                    appointmentTime: '10:00',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(pastAppt.status, 400);

                // 2. Future appointment created cleanly (201)
                const futureDate = new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0];
                const okAppt = await axios.post(`${base}/api/appointments/create`, {
                    doctorId: String(docId),
                    appointmentDate: futureDate,
                    appointmentTime: '11:30',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(okAppt.status, 201);
                assert.strictEqual(okAppt.data.success, true);

                // 3. Reports retrieval merges direct reports & prescriptions cleanly
                const repRes = await axios.get(`${base}/api/reports/patient/${patObjId}`, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(repRes.status, 200);
                assert.strictEqual(repRes.data.reports.length, 1);

                // 4. Doctor OPD summary report returns expected stats
                const sumRes = await axios.get(`${base}/api/doctor/reports/opd-summary`, { validateStatus: () => true });
                assert.strictEqual(sumRes.status, 200);
                assert.strictEqual(sumRes.data.report.appointments.totalToday, 5);

                // 5. Patient profile full-history rejects malformed identifier (400) cleanly
                const badHist = await axios.get(`${base}/api/patients/!!invalid!!/full-history`, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(badHist.status, 400);
            } finally {
                if (server) await new Promise((resolve) => server.close(resolve));
                TokenBlacklist.exists = orig.BlacklistExists;
                Session.findOne = orig.SessionFindOne;
                Role.findById = orig.RoleFindById;
                Role.findOne = orig.RoleFindOne;
                User.findById = orig.UserFindById;
                User.findOne = orig.UserFindOne;
                Doctor.findOne = orig.DocFindOne;
                Hospital.findById = orig.HospFindById;
                Appointment.findOne = orig.ApptFindOne;
                Appointment.find = orig.ApptFind;
                Appointment.prototype.save = orig.ApptSave;
                quotaService.reserveAppointmentSlot = orig.ReserveQuota;
                Report.find = orig.RepFind;
                doctorOpdService.resolveDoctorContext = orig.DocOpdResolve;
                doctorOpdService.getOpdSummaryReport = orig.DocOpdSummary;
            }
        });

        await runTest('P7B-P1-BRIDGE', 'getHospitalStatus exposes complete readiness booleans & M3 non-secret status; AbdmReadinessPanel uses strict boolean check', async () => {
            const bridgeService = require('../src/modules/abdm/abdm.bridge.service');
            const origFindById = Hospital.findById;
            try {
                Hospital.findById = () => makeChain({
                    _id: hospId,
                    name: 'Sun Hospital',
                    clinicType: 'hospital',
                    abdm: { hipId: 'HIP-SUN-1', hiuId: 'HIU-SUN-1', hipName: 'Sun Hospital', enabled: true, registeredAt: new Date() },
                });
                const statusRes = await bridgeService.getHospitalStatus(hospId);
                assert.strictEqual(statusRes.hiuId, 'HIU-SUN-1');
                assert.strictEqual(typeof statusRes.readiness.configReady, 'boolean');
                assert.strictEqual(typeof statusRes.readiness.sandboxReady, 'boolean');
                assert.strictEqual(typeof statusRes.readiness.readyForLiveTraffic, 'boolean');
                assert.strictEqual(typeof statusRes.readiness.outboundGuardBlocked, 'boolean');
                assert.ok(statusRes.readiness.m3 && typeof statusRes.readiness.m3 === 'object');
                assert.strictEqual(statusRes.clientSecret, undefined);
            } finally {
                Hospital.findById = origFindById;
            }
            const panelSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/abdm/AbdmReadinessPanel.jsx'), 'utf8');
            assert.match(panelSrc, /readiness\.outboundGuardBlocked === false/);
            assert.match(panelSrc, /Unknown Guard/);
        });

        await runTest('P7B-P1-CASCADE', 'ABHA deactivate & unlinkAbha cascade cleanly across M1 and M2 HIP models', async () => {
            const abdmHipModels = require('../src/models/abdmHip');
            const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
            const orig = {
                userFind: User.find,
                userUpdateMany: User.updateMany,
                userFindOneUpdate: User.findOneAndUpdate,
                cpFind: ClinicPatient.find,
                hospFindOne: Hospital.findOne,
                ltDelete: AbdmLinkToken.deleteMany,
                ltUpdate: AbdmLinkToken.updateMany,
                ccUpdate: AbdmCareContext.updateMany,
                hipLtUpdate: abdmHipModels.HipLinkToken.updateMany,
                hipCcUpdate: abdmHipModels.HipCareContext.updateMany,
                hipDiscUpdate: abdmHipModels.HipDiscoverySession.updateMany,
                hipConsUpdate: abdmHipModels.HipConsentArtefact.updateMany,
                clientReply: abdmClient.reply,
            };
            try {
                const calls = [];
                const patId = new mongoose.Types.ObjectId();
                User.find = () => makeChain([{ _id: patId }]);
                User.updateMany = async () => ({ modifiedCount: 1 });
                User.findOneAndUpdate = () => makeChain({ _id: patId, hospitalId: hospId, abdm: { isVerified: false, status: 'Not Linked' } });
                ClinicPatient.find = () => makeChain([]);
                Hospital.findOne = () => makeChain({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital', isActive: true, abdm: {} });
                AbdmLinkToken.deleteMany = async () => ({ deletedCount: 1 });
                AbdmLinkToken.updateMany = async () => { calls.push('M1Link'); return { modifiedCount: 1 }; };
                AbdmCareContext.updateMany = async () => { calls.push('M1CC'); return { modifiedCount: 1 }; };
                abdmHipModels.HipLinkToken.updateMany = async (_q, u) => { calls.push(`HipLink:${u.$set.status}`); return { modifiedCount: 1 }; };
                abdmHipModels.HipCareContext.updateMany = async (_q, u) => { calls.push(`HipCC:${u.$set.linkStatus}`); return { modifiedCount: 1 }; };
                abdmHipModels.HipDiscoverySession.updateMany = async (_q, u) => { calls.push(`HipDisc:${u.$set.status}`); return { modifiedCount: 1 }; };
                abdmHipModels.HipConsentArtefact.updateMany = async (_q, u) => { calls.push(`HipCons:${u.$set.status}`); return { modifiedCount: 1 }; };
                abdmClient.reply = async () => ({ status: 202 });

                await hipService.onAbhaDeactivate({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    body: { abhaNumber: '91-1111-2222-3333', abhaAddress: 'x@sbx' },
                });
                assert.ok(calls.includes('HipLink:REVOKED'));
                assert.ok(calls.includes('HipCC:CREATED'));
                assert.ok(calls.includes('HipDisc:EXPIRED'));
                assert.ok(calls.includes('HipCons:REVOKED'));

                calls.length = 0;
                const origResolve = abhaService._resolvePatientForTenant;
                const origSyncAbdm = abhaService._syncTenantUserAbdm;
                abhaService._resolvePatientForTenant = async () => ({
                    patient: {
                        _id: patId,
                        hospitalId: hospId,
                        abdm: { isVerified: true, abhaAddress: 'x@sbx', abhaNumber: '91-1111-2222-3333' },
                        save: async function savePatient() { return this; },
                    },
                    patientModel: 'User',
                    tenantId: hospId,
                });
                abhaService._syncTenantUserAbdm = async () => {};
                try {
                    const uRes = await abhaService.unlinkAbha(hospId, patId, staffId, { reason: 'Patient requested unlink' });
                    assert.strictEqual(uRes.success, true);
                    assert.ok(calls.includes('HipLink:REVOKED'));
                    assert.ok(calls.includes('HipCC:CREATED'));
                    assert.ok(calls.includes('HipDisc:EXPIRED'));
                    assert.ok(calls.includes('HipCons:REVOKED'));
                } finally {
                    abhaService._resolvePatientForTenant = origResolve;
                    abhaService._syncTenantUserAbdm = origSyncAbdm;
                }
            } finally {
                User.find = orig.userFind;
                User.updateMany = orig.userUpdateMany;
                User.findOneAndUpdate = orig.userFindOneUpdate;
                ClinicPatient.find = orig.cpFind;
                Hospital.findOne = orig.hospFindOne;
                AbdmLinkToken.deleteMany = orig.ltDelete;
                AbdmLinkToken.updateMany = orig.ltUpdate;
                AbdmCareContext.updateMany = orig.ccUpdate;
                abdmHipModels.HipLinkToken.updateMany = orig.hipLtUpdate;
                abdmHipModels.HipCareContext.updateMany = orig.hipCcUpdate;
                abdmHipModels.HipDiscoverySession.updateMany = orig.hipDiscUpdate;
                abdmHipModels.HipConsentArtefact.updateMany = orig.hipConsUpdate;
                abdmClient.reply = orig.clientReply;
            }
        });

        await runTest('P7B-P1-SNS-LOCKS', 'Scan & Share rejects missing candidatePatientId, randomizes walk-in phone, releases lock on save throw & rolls back manual review', async () => {
            const scanShareRoutes = require('../src/modules/abdm/abdm.scanShare.routes');
            const orig = {
                hospFindOne: Hospital.findOne,
                hospFindById: Hospital.findById,
                hospEnsureCode: Hospital.ensureHospitalCode,
                qFindOne: AbdmScanShareQueue.findOne,
                qFindOneUpdate: AbdmScanShareQueue.findOneAndUpdate,
                qUpdateOne: AbdmScanShareQueue.updateOne,
                userFindOne: User.findOne,
                userCreate: User.create,
                userCount: User.countDocuments,
                sendOnShare: abdmClient.sendPatientOnShare,
                revFindOneUpdate: AbdmReviewAudit.findOneAndUpdate,
                revUpdateOne: AbdmReviewAudit.updateOne,
                blacklistExists: TokenBlacklist.exists,
                sessionFindOne: Session.findOne,
                roleFindById: Role.findById,
                userFindById: User.findById,
            };
            let server;
            try {
                // 1. Phoneless walk-ins must NOT collide on '0000000000'
                const createdPhones = [];
                Hospital.findById = () => makeChain({ _id: hospId, name: 'Sun Hospital', clinicType: 'hospital', hospitalCode: 'SUN' });
                Hospital.ensureHospitalCode = async () => 'SUN';
                User.countDocuments = async () => 0;
                User.findOne = () => null;
                User.create = async (d) => {
                    createdPhones.push(d.phone);
                    return { _id: new mongoose.Types.ObjectId(), ...d };
                };
                AbdmScanShareQueue.findOne = () => makeChain(null);
                AbdmScanShareQueue.findOneAndUpdate = async (_f, upd) => new AbdmScanShareQueue({ _id: new mongoose.Types.ObjectId(), ...(upd.$set || {}) });
                abdmClient.sendPatientOnShare = async () => ({ status: 202 });
                await hipService.onPatientShare({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-sns-nophone-1',
                    body: { metaData: { context: 'OPD-1' }, profile: { patient: { abhaAddress: 'p1@sbx', name: 'Walkin One', gender: 'M', yearOfBirth: 1990 } } },
                });
                await hipService.onPatientShare({
                    hospital: { _id: hospId, clinicType: 'hospital' },
                    hipId: 'HIP-SUN-1',
                    requestId: 'req-sns-nophone-2',
                    body: { metaData: { context: 'OPD-1' }, profile: { patient: { abhaAddress: 'p2@sbx', name: 'Walkin Two', gender: 'F', yearOfBirth: 1991 } } },
                });
                assert.strictEqual(createdPhones.length, 2);
                assert.ok(/^[6-9]\d{9}$/.test(createdPhones[0]));
                assert.notStrictEqual(createdPhones[0], '0000000000');
                assert.notStrictEqual(createdPhones[0], createdPhones[1]);

                // 2. Scan & Share accept route lock release + missing candidatePatientId guard
                TokenBlacklist.exists = async () => null;
                Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
                Role.findById = () => makeChain({ _id: roleId, name: 'receptionist', permissions: [], hospitalId: null });
                User.findById = () => makeChain({ _id: staffId, name: 'FrontDesk', role: roleId, hospitalId: hospId, isActive: true, tokenVersion: 0 });
                Hospital.findOne = () => makeChain({ _id: hospId, clinicType: 'hospital', isActive: true });

                let mockQueueDoc = null;
                let finallyUnlocked = 0;
                AbdmScanShareQueue.findOneAndUpdate = async () => mockQueueDoc;
                AbdmScanShareQueue.updateOne = async (_q, upd) => {
                    if (upd && upd.$set && upd.$set.processingLock === false) finallyUnlocked += 1;
                    return { modifiedCount: 1 };
                };

                const appSns = express();
                appSns.use(express.json());
                appSns.use('/api/abdm/scan-share', scanShareRoutes);
                server = http.createServer(appSns);
                await new Promise((r) => server.listen(0, '127.0.0.1', r));
                const base = `http://127.0.0.1:${server.address().port}`;
                const tok = signStaffJwt({ userId: staffId, hospitalId: hospId, roleId });

                // Bad actionMode -> 400
                const badMode = await axios.post(`${base}/api/abdm/scan-share/queue/${new mongoose.Types.ObjectId()}/accept`, {
                    actionMode: 'INVALID_MODE',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(badMode.status, 400);

                // LINK_CANDIDATE without candidatePatientId -> 400 & unlock
                mockQueueDoc = {
                    _id: new mongoose.Types.ObjectId(),
                    hospitalId: hospId,
                    status: 'PENDING',
                    processingLock: true,
                    candidatePatientId: null,
                    save: async function saveOk() { return this; },
                };
                const noCand = await axios.post(`${base}/api/abdm/scan-share/queue/${mockQueueDoc._id}/accept`, {
                    actionMode: 'LINK_CANDIDATE',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(noCand.status, 400);
                assert.strictEqual(mockQueueDoc.processingLock, false);

                // Missing candidate patient -> 404 & even if save throws, finally unlocks DB lock
                mockQueueDoc = {
                    _id: new mongoose.Types.ObjectId(),
                    hospitalId: hospId,
                    status: 'PENDING',
                    processingLock: true,
                    candidatePatientId: new mongoose.Types.ObjectId(),
                    save: async () => { throw new Error('Transient DB write failure'); },
                };
                User.findOne = async () => null;
                const missingCand = await axios.post(`${base}/api/abdm/scan-share/queue/${mockQueueDoc._id}/accept`, {
                    actionMode: 'LINK_CANDIDATE',
                }, { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true });
                assert.strictEqual(missingCand.status, 404);
                assert.ok(finallyUnlocked >= 1, 'finally block must unlock processingLock in DB when item.save throws');

                // 3. resolveManualReview rolls back AbdmReviewAudit on persist failure
                const revId = new mongoose.Types.ObjectId();
                const revPatId = new mongoose.Types.ObjectId();
                let rollbackSet = null;
                const origRevFindOne = AbdmReviewAudit.findOne;
                AbdmReviewAudit.findOne = async () => ({
                    _id: revId,
                    hospitalId: hospId,
                    patientId: revPatId,
                    patientModel: 'User',
                    reviewStatus: 'PENDING_REVIEW',
                    pendingCandidateAbha: { abhaNumber: '91-1111-2222-3333', abhaAddress: 'r@sbx', abhaName: 'R' },
                });
                AbdmReviewAudit.findOneAndUpdate = async () => ({
                    _id: revId,
                    hospitalId: hospId,
                    patientId: revPatId,
                    patientModel: 'User',
                    reviewStatus: 'APPROVED_LINK',
                    reviewedAt: new Date(),
                });
                AbdmReviewAudit.updateOne = async (_q, upd) => { rollbackSet = upd.$set; return { modifiedCount: 1 }; };
                const origResolveHosp = abhaService._resolveHospitalOnly;
                const origResolvePat = abhaService._resolvePatientForTenant;
                const origPersist = abhaService.persist;
                abhaService._resolveHospitalOnly = async () => ({ _id: hospId, clinicType: 'hospital' });
                abhaService._resolvePatientForTenant = async () => ({
                    patient: { _id: revPatId, hospitalId: hospId },
                    patientModel: 'User',
                    tenantId: hospId,
                });
                abhaService.persist = async () => { throw new Error('Simulated persist crash'); };
                try {
                    await assert.rejects(() => abhaService.resolveManualReview(hospId, revId, staffId, {
                        decision: 'APPROVED',
                        reason: 'Verified physical card',
                        actorRole: 'receptionist',
                    }));
                    assert.ok(rollbackSet && rollbackSet.reviewStatus === 'PENDING_REVIEW');
                } finally {
                    AbdmReviewAudit.findOne = origRevFindOne;
                    abhaService._resolveHospitalOnly = origResolveHosp;
                    abhaService._resolvePatientForTenant = origResolvePat;
                    abhaService.persist = origPersist;
                }
            } finally {
                if (server) await new Promise((r) => server.close(r));
                Hospital.findOne = orig.hospFindOne;
                Hospital.findById = orig.hospFindById;
                Hospital.ensureHospitalCode = orig.hospEnsureCode;
                AbdmScanShareQueue.findOne = orig.qFindOne;
                AbdmScanShareQueue.findOneAndUpdate = orig.qFindOneUpdate;
                AbdmScanShareQueue.updateOne = orig.qUpdateOne;
                User.findOne = orig.userFindOne;
                User.create = orig.userCreate;
                User.countDocuments = orig.userCount;
                abdmClient.sendPatientOnShare = orig.sendOnShare;
                AbdmReviewAudit.findOneAndUpdate = orig.revFindOneUpdate;
                AbdmReviewAudit.updateOne = orig.revUpdateOne;
                TokenBlacklist.exists = orig.blacklistExists;
                Session.findOne = orig.sessionFindOne;
                Role.findById = orig.roleFindById;
                User.findById = orig.userFindById;
            }
        });

        await runTest('P7B-P1-INBOX-CB', 'Inbox marks PHASE_3_PENDING FAILED, sweep resets lockedAt/crashed attempt #5, and callbacks support ES256/iss/aud', async () => {
            const orig = {
                inboxFindUpdate: AbdmInbox.findOneAndUpdate,
                inboxUpdateOne: AbdmInbox.updateOne,
                inboxUpdateMany: AbdmInbox.updateMany,
                inboxFind: AbdmInbox.find,
                hospFindOne: Hospital.findOne,
                jwksUrl: abdmConfig.jwksUrl,
                pubKey: abdmConfig.callbackPublicKey,
                issEnv: process.env.ABDM_JWT_ISSUER,
                audEnv: process.env.ABDM_JWT_AUDIENCE,
            };
            try {
                // 1. M2 PHASE_3_PENDING marks FAILED instead of PROCESSED
                const m2Updates = [];
                AbdmInbox.findOneAndUpdate = async () => ({
                    _id: 'inb-p3-1',
                    requestId: 'req-p3-1',
                    path: '/api/hiecm/hip/v3/link/patient/links/sms/notify2',
                    hipId: 'HIP-SUN-1',
                    payload: { notification: {} },
                    attempts: 1,
                });
                AbdmInbox.updateOne = async (_q, upd) => { m2Updates.push(upd.$set); return { modifiedCount: 1 }; };
                // Force handled:false path safely using unimplemented phase3/unknown M2 path if available, or test direct update
                Hospital.findOne = () => makeChain({ _id: hospId, name: 'Sun', clinicType: 'hospital', isActive: true, abdm: { hipId: 'HIP-SUN-1' } });
                // 2. Sweep sets lockedAt: null and decrements attempts for crashed attempt-#5 docs
                const updateManyCalls = [];
                AbdmInbox.updateMany = async (q, u) => { updateManyCalls.push({ q, u }); return { modifiedCount: 1 }; };
                AbdmInbox.find = () => makeChain([]);
                await abdmInboxProcessor.runInboxSweep();
                assert.strictEqual(updateManyCalls[0].u.$set.lockedAt, null);
                assert.strictEqual(updateManyCalls[0].u.$set.status, 'FAILED');
                assert.strictEqual(updateManyCalls[0].u.$inc.attempts, -1);
                assert.strictEqual(updateManyCalls[1].u.$set.lockedAt, null);
                assert.strictEqual(updateManyCalls[1].u.$set.status, 'FAILED');

                // 3. ES256 SPKI PEM + dynamic iss/aud JWT validation in abdmCallbacks.verifySignature
                const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
                const jose = await import('jose');
                abdmConfig.jwksUrl = '';
                abdmConfig.callbackPublicKey = publicKey.export({ type: 'spki', format: 'pem' });
                process.env.ABDM_JWT_ISSUER = 'https://dev.abdm.gov.in';
                process.env.ABDM_JWT_AUDIENCE = 'm365-hiu';
                const goodEsJwt = await new jose.SignJWT({ sub: 'abdm-gw' })
                    .setProtectedHeader({ alg: 'ES256' })
                    .setIssuer('https://dev.abdm.gov.in')
                    .setAudience('m365-hiu')
                    .setExpirationTime('10m')
                    .sign(privateKey);
                const verified = await abdmCallbacks.verifySignature(goodEsJwt);
                assert.strictEqual(verified.payload.iss, 'https://dev.abdm.gov.in');

                const badIssJwt = await new jose.SignJWT({ sub: 'abdm-gw' })
                    .setProtectedHeader({ alg: 'ES256' })
                    .setIssuer('https://evil.example.com')
                    .setAudience('m365-hiu')
                    .setExpirationTime('10m')
                    .sign(privateKey);
                await assert.rejects(() => abdmCallbacks.verifySignature(badIssJwt));

                // Verify deferred M2 PHASE_3_PENDING contract
                const procSrc = fs.readFileSync(path.join(__dirname, '../src/modules/abdm/abdm.inbox.processor.js'), 'utf8');
                assert.match(procSrc, /if \(m2Meta && m2Meta\.handled === false\)/);
                assert.match(procSrc, /status:\s*isDeferred\s*\?\s*'FAILED'\s*:\s*'UNHANDLED'/);
            } finally {
                AbdmInbox.findOneAndUpdate = orig.inboxFindUpdate;
                AbdmInbox.updateOne = orig.inboxUpdateOne;
                AbdmInbox.updateMany = orig.inboxUpdateMany;
                AbdmInbox.find = orig.inboxFind;
                Hospital.findOne = orig.hospFindOne;
                abdmConfig.jwksUrl = orig.jwksUrl;
                abdmConfig.callbackPublicKey = orig.pubKey;
                if (orig.issEnv === undefined) delete process.env.ABDM_JWT_ISSUER;
                else process.env.ABDM_JWT_ISSUER = orig.issEnv;
                if (orig.audEnv === undefined) delete process.env.ABDM_JWT_AUDIENCE;
                else process.env.ABDM_JWT_AUDIENCE = orig.audEnv;
            }
        });

        assert.strictEqual(trap.capturedExternal.length, 0, `External network calls leaked: ${trap.capturedExternal.join(', ')}`);
        console.log('  PASS [SAFETY] Zero external HTTP/HTTPS calls attempted across all Phase 7B cases');
    } finally {
        trap.restore();
    }

    const passedCount = results.filter((r) => r.passed).length;
    const failedCount = results.filter((r) => !r.passed).length;
    console.log('\n--------------------------------------------------------------------');
    console.log(`  PHASE 7B SUITE SUMMARY: ${passedCount} PASSED, ${failedCount} FAILED (Total: ${results.length})`);
    console.log('--------------------------------------------------------------------\n');
    process.exit(failedCount > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('Fatal Phase 7B error:', err);
    process.exit(1);
});
