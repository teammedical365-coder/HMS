/**
 * Focused Verification Suite for the 4 M1 Phase 1 Mandatory FT Fixes:
 *   1. CRT_ABHA_102 — ABDM consent v1.4 (PRIVATE entity verbatim T&Cs, 5 declarations, visible worker & beneficiary confirmations + timestamps)
 *   2. CRT_ABHA_104 — Aadhaar validation ('Aadhaar Number is not valid'), masking, zero silent truncation, zero ABDM API requests on invalid input
 *   3. VRFY_ABHA_301 — Mobile validation ('Please enter a valid mobile number.'), zero silent truncation, zero ABDM API requests on invalid input
 *   4. VRFY_ABHA_401 — Aadhaar login validation before consent or pre-reg/ABDM calls, masking, exact message, zero ABDM API requests
 *
 * Uses isolated mocks + real ES module import of client/src/utils/abdmValidation.js (no DB, no network, no .env mutations).
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const mongoose = require('mongoose');

const abhaService = require('../src/modules/abdm/abha.service');
const abdmClient = require('../src/modules/abdm/abdm.client');
const abdmConfig = require('../src/modules/abdm/abdm.config');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmTxn = require('../src/models/abdmTxn.model');
const AbdmOtpQuota = require('../src/models/abdmOtpQuota.model');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  PASS [M1-Fixes] ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`  FAIL [M1-Fixes] ${name}\n       ${err.stack || err.message}`);
        failed += 1;
    }
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — M1 PHASE 1 FIXES FOCUSED TEST SUITE');
    console.log('================================================================\n');

    const validationUrl = pathToFileURL(
        path.resolve(__dirname, '../../client/src/utils/abdmValidation.js')
    ).href;
    const v = await import(validationUrl);

    // 1. CRT_ABHA_102: Consent template + client validation + server recordConsent enforcement & timestamps
    await runTest('CRT_ABHA_102: PRIVATE v1.4 verbatim T&Cs, 5 declarations (no government in declarations), worker & beneficiary confirmations + timestamps', async () => {
        const tpl = abhaService.getConsentTemplate({ language: 'en' });
        assert.strictEqual(tpl.entityType, 'PRIVATE');
        assert.strictEqual(tpl.consentCode, 'abha-enrollment');
        assert.strictEqual(tpl.consentVersion, '1.4');
        assert(tpl.termsAndConditions.includes('I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI'));
        assert(tpl.termsAndConditions.includes('I reserve the right to revoke the given consent at any point of time'));
        assert.strictEqual(tpl.declarations.length, 5);
        assert.strictEqual(tpl.declarations[1].key, 'alternateDocumentOptIn');
        assert.strictEqual(tpl.declarations[1].mustRemainFalseForAadhaarOtp, true);

        // Verify PRIVATE rule: word "government" removed from declarations 3 & 5
        assert(!/\bgovernment\b/i.test(tpl.declarations[2].label));
        assert(!/\bgovernment\b/i.test(tpl.declarations[4].label));
        assert(tpl.declarations[2].label.includes('legacy (past) health records'));
        assert(tpl.declarations[4].label.includes('use of my health records for public health purposes'));

        // Client consent validator matches identically
        assert.strictEqual(v.ABDM_PRIVATE_DECLARATIONS_EN.length, 5);
        assert.strictEqual(v.ABDM_PRIVATE_TERMS_EN, tpl.termsAndConditions);
        assert.strictEqual(v.isAbdmConsentComplete({
            termsAccepted: true,
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmed: true,
            beneficiaryConfirmed: true,
        }), true);
        // Unchecked terms / unchecked confirmation / checked alternate doc MUST block
        assert.strictEqual(v.isAbdmConsentComplete({
            termsAccepted: false,
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmed: true,
            beneficiaryConfirmed: true,
        }), false);
        assert.strictEqual(v.isAbdmConsentComplete({
            termsAccepted: true,
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: true, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmed: true,
            beneficiaryConfirmed: true,
        }), false);
        assert.strictEqual(v.isAbdmConsentComplete({
            termsAccepted: true,
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmed: false,
            beneficiaryConfirmed: true,
        }), false);

        // Server recordConsent rejects omitted workerConfirmed / beneficiaryConfirmed / termsAccepted and stores explicit timestamps when valid
        const origHospFindOne = Hospital.findOne;
        const origRecordGrant = AbdmConsentAgreement.recordGrant;
        const hospId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();
        let savedPayload = null;
        try {
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, clinicType: 'hospital' }) }),
            });
            AbdmConsentAgreement.recordGrant = async (p) => {
                savedPayload = p;
                return {
                    _id: new mongoose.Types.ObjectId(),
                    ...p,
                    status: 'GRANTED',
                    entityType: 'PRIVATE',
                    grantedAt: p.grantedAt,
                    expiresAt: new Date(Date.now() + 86400000),
                };
            };

            await assert.rejects(
                () => abhaService.recordConsent(hospId, userId, {
                    sessionId: 'sess-consent-neg-1',
                    purpose: 'ABHA_CREATION_AADHAAR_OTP',
                    termsAccepted: true,
                    declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
                    beneficiaryConfirmed: true,
                }, { actorName: 'Priya Sharma' }),
                (err) => err.status === 400
            );

            await assert.rejects(
                () => abhaService.recordConsent(hospId, userId, {
                    sessionId: 'sess-consent-neg-2',
                    purpose: 'ABHA_CREATION_AADHAAR_OTP',
                    termsAccepted: true,
                    declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: true, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
                    workerConfirmed: true,
                    beneficiaryConfirmed: true,
                }, { actorName: 'Priya Sharma' }),
                (err) => err.status === 400
            );

            const rec = await abhaService.recordConsent(hospId, userId, {
                sessionId: 'sess-consent-ok-1',
                purpose: 'ABHA_CREATION_AADHAAR_OTP',
                language: 'en',
                termsAccepted: true,
                declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
                workerConfirmed: true,
                beneficiaryName: 'Aarav Verma',
                beneficiaryConfirmed: true,
            }, { actorName: 'Sun Receptionist' });

            assert.strictEqual(rec.success, true);
            assert.strictEqual(rec.entityType, 'PRIVATE');
            assert.strictEqual(rec.consentCode, 'abha-enrollment');
            assert.strictEqual(rec.consentVersion, '1.4');
            assert.strictEqual(rec.workerName, 'Sun Receptionist');
            assert.strictEqual(rec.beneficiaryName, 'Aarav Verma');
            assert(rec.termsAcceptedAt instanceof Date);
            assert(rec.workerConfirmedAt instanceof Date);
            assert(rec.beneficiaryConfirmedAt instanceof Date);
            assert(rec.grantedAt instanceof Date);
            assert.strictEqual(savedPayload.workerConfirmation.confirmed, true);
            assert.strictEqual(savedPayload.beneficiaryConfirmation.confirmed, true);
        } finally {
            Hospital.findOne = origHospFindOne;
            AbdmConsentAgreement.recordGrant = origRecordGrant;
        }
    });

    // 2. CRT_ABHA_104 & VRFY_ABHA_401: Client + Server Aadhaar validation, masking, exact message, zero outbound ABDM calls
    await runTest('CRT_ABHA_104 & VRFY_ABHA_401: Client rejects <12, >12, letters, specials with "Aadhaar Number is not valid" & masks valid 12 digits', async () => {
        const badInputs = ['', '   ', '12345', '12345678901', '1234567890123', 'abcd12345678', '1234@5678#90', '1234-5678-9012'];
        for (const bad of badInputs) {
            const res = v.validateAadhaarNumber(bad);
            assert.strictEqual(res.valid, false, `Expected invalid for ${bad}`);
            assert.strictEqual(res.error, 'Aadhaar Number is not valid');
        }
        assert.strictEqual(v.hasLiveAadhaarError('1234567890123'), true);
        assert.strictEqual(v.hasLiveAadhaarError('1234abc'), true);
        assert.strictEqual(v.hasLiveAadhaarError('1234@56'), true);
        assert.strictEqual(v.hasLiveAadhaarError('123456'), false);

        const ok = v.validateAadhaarNumber('999988887777');
        assert.strictEqual(ok.valid, true);
        assert.strictEqual(v.formatMaskedAadhaarPreview('999988887777'), 'XXXX XXXX 7777');
        assert.strictEqual(v.formatMaskedAadhaarPreview('12345'), '');
    });

    await runTest('CRT_ABHA_104 & VRFY_ABHA_401: Server rejects invalid Aadhaar with zero outbound ABDM API calls & permits valid flow', async () => {
        const origHospFindOne = Hospital.findOne;
        const origUserFindOne = User.findOne;
        const origReqEnrolOtp = abdmClient.requestEnrolOtp;
        const origReqLoginOtp = abdmClient.requestLoginOtp;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnFindOneAndUpdate = AbdmTxn.findOneAndUpdate;
        const origTxnCreate = AbdmTxn.create;
        const origQuotaUpdate = AbdmOtpQuota.findOneAndUpdate;
        const origClientId = abdmConfig.clientId;
        const origClientSecret = abdmConfig.clientSecret;
        const origConsentDb = Object.getOwnPropertyDescriptor(AbdmConsentAgreement, 'db');

        let abdmCalls = 0;
        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        try {
            abdmConfig.clientId = 'SBXID_TEST';
            abdmConfig.clientSecret = 'secret-test';
            Object.defineProperty(AbdmConsentAgreement, 'db', { configurable: true, get: () => ({ readyState: 0 }) });
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, clinicType: 'hospital' }) }),
            });
            User.findOne = async () => ({ _id: patId, hospitalId: hospId, name: 'Test Patient', role: 'patient', abdm: {} });
            AbdmTxn.findOne = () => ({
                sort: () => ({ lean: async () => null }),
                select: () => ({ lean: async () => null }),
            });
            AbdmTxn.findOneAndUpdate = async (q, u) => ({ _id: new mongoose.Types.ObjectId(), ...q, ...(u && u.$set ? u.$set : {}) });
            AbdmTxn.create = async (d) => ({ _id: new mongoose.Types.ObjectId(), ...d });
            AbdmOtpQuota.findOneAndUpdate = () => ({ lean: async () => ({ windowStartedAt: new Date(), resendCount: 0 }) });
            abdmClient.requestEnrolOtp = async () => {
                abdmCalls += 1;
                return { txnId: 'txn-enrol-ok', message: 'OTP sent' };
            };
            abdmClient.requestLoginOtp = async () => {
                abdmCalls += 1;
                return { txnId: 'txn-login-ok', message: 'OTP sent' };
            };

            abhaService.clearInMemoryOtpQuota();

            for (const bad of ['', '12345', '1234567890123', '1234abcd5678', '1234@5678#90']) {
                await assert.rejects(
                    () => abhaService.startCreate(hospId, patId, userId, { aadhaarNumber: bad }),
                    (err) => err.status === 400 && err.message === 'Aadhaar Number is not valid'
                );
                await assert.rejects(
                    () => abhaService.startAadhaarLogin(hospId, patId, userId, { aadhaarNumber: bad }),
                    (err) => err.status === 400 && err.message === 'Aadhaar Number is not valid'
                );
                await assert.rejects(
                    () => abhaService.initiatePreRegAbha(hospId, userId, { sessionId: 'sess-invalid-aadh', mode: 'create', aadhaarNumber: bad }),
                    (err) => err.status === 400 && err.message === 'Aadhaar Number is not valid'
                );
                await assert.rejects(
                    () => abhaService.initiatePreRegAbha(hospId, userId, { sessionId: 'sess-invalid-aadh', mode: 'aadhaar_login', aadhaarNumber: bad }),
                    (err) => err.status === 400 && err.message === 'Aadhaar Number is not valid'
                );
            }
            assert.strictEqual(abdmCalls, 0, 'Zero ABDM calls allowed on invalid Aadhaar');

            // Valid Aadhaar continues cleanly through existing secure flow
            const okCreate = await abhaService.initiatePreRegAbha(hospId, userId, {
                sessionId: 'sess-valid-create-1',
                mode: 'create',
                aadhaarNumber: '999988887777',
            });
            assert.strictEqual(okCreate.success, true);
            assert.strictEqual(okCreate.txnId, 'txn-enrol-ok');

            const okLogin = await abhaService.initiatePreRegAbha(hospId, userId, {
                sessionId: 'sess-valid-login-1',
                mode: 'aadhaar_login',
                aadhaarNumber: '999988887777',
            });
            assert.strictEqual(okLogin.success, true);
            assert.strictEqual(okLogin.txnId, 'txn-login-ok');
            assert.strictEqual(abdmCalls, 2);
        } finally {
            abdmConfig.clientId = origClientId;
            abdmConfig.clientSecret = origClientSecret;
            if (origConsentDb) Object.defineProperty(AbdmConsentAgreement, 'db', origConsentDb);
            else delete AbdmConsentAgreement.db;
            Hospital.findOne = origHospFindOne;
            User.findOne = origUserFindOne;
            abdmClient.requestEnrolOtp = origReqEnrolOtp;
            abdmClient.requestLoginOtp = origReqLoginOtp;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.findOneAndUpdate = origTxnFindOneAndUpdate;
            AbdmTxn.create = origTxnCreate;
            AbdmOtpQuota.findOneAndUpdate = origQuotaUpdate;
        }
    });

    // 3. VRFY_ABHA_301: Client + Server mobile validation, zero truncation/slicing, exact message, zero outbound calls
    await runTest('VRFY_ABHA_301: Rejects blank, <10, >10, alpha, special mobile with "Please enter a valid mobile number." & zero ABDM calls', async () => {
        const badMobiles = ['', '   ', '12345', '123456789', '98765432101', 'abcdefghij', '9876@432!0', '98765 43210'];
        for (const bad of badMobiles) {
            const res = v.validateMobileNumber(bad);
            assert.strictEqual(res.valid, false, `Expected invalid for ${bad}`);
            assert.strictEqual(res.error, 'Please enter a valid mobile number.');
        }
        assert.strictEqual(v.hasLiveMobileError('98765432101'), true);
        assert.strictEqual(v.hasLiveMobileError('9876abc'), true);
        assert.strictEqual(v.hasLiveMobileError('9876@43'), true);
        assert.strictEqual(v.hasLiveMobileError('987654'), false);
        assert.strictEqual(v.validateMobileNumber('9876543210').valid, true);

        const origHospFindOne = Hospital.findOne;
        const origSearchMobile = abdmClient.searchAbhaByMobile;
        const origClientId = abdmConfig.clientId;
        const origClientSecret = abdmConfig.clientSecret;
        const hospId = new mongoose.Types.ObjectId();
        let searchCalls = 0;

        try {
            abdmConfig.clientId = 'SBXID_TEST';
            abdmConfig.clientSecret = 'secret-test';
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, clinicType: 'clinic' }) }),
            });
            abdmClient.searchAbhaByMobile = async ({ mobile }) => {
                searchCalls += 1;
                return { txnId: 'txn-mob-search-1', accounts: [{ index: 1, name: 'Test User', healthIdNumber: '91-1111-2222-3333' }], echoedMobile: mobile };
            };

            for (const bad of badMobiles) {
                await assert.rejects(
                    () => abhaService.searchMobileAccounts(hospId, null, { mobile: bad }),
                    (err) => err.status === 400 && err.message === 'Please enter a valid mobile number.'
                );
            }
            assert.strictEqual(searchCalls, 0, 'Zero ABDM search calls allowed on invalid mobile');

            const validSearch = await abhaService.searchMobileAccounts(hospId, null, { mobile: '9876543210' });
            assert.strictEqual(validSearch.success, true);
            assert.strictEqual(validSearch.txnId, 'txn-mob-search-1');
            assert.strictEqual(searchCalls, 1);
        } finally {
            abdmConfig.clientId = origClientId;
            abdmConfig.clientSecret = origClientSecret;
            Hospital.findOne = origHospFindOne;
            abdmClient.searchAbhaByMobile = origSearchMobile;
        }
    });

    console.log(`\n================================================================`);
    console.log(`  M1 PHASE 1 FIXES SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
    console.log(`================================================================\n`);

    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('Fatal test suite error:', err);
    process.exit(1);
});
