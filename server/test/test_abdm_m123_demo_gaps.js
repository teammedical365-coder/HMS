'use strict';
/**
 * test_abdm_m123_demo_gaps.js — Targeted Regression Suite for M1 + M2 + M3 System Review Gap Fixes.
 *
 * Covers:
 * - GAP-M1-01: Live ABHA profile extraction, sync & magic-byte PDF/PNG card download + fallback
 * - GAP-M1-02: Pre-reg duplicate ABHA check blocking duplicate facility registration (409 ABHA_ALREADY_LINKED_IN_FACILITY)
 * - GAP-M1-03: Secondary mobile, email & update-mobile OTP resend delegation without leaking secrets
 * - GAP-M2-01: ABDM-1056 already-linked -> LINKED reconciliation, explicit invalid txn/token ABDM-1056 -> FAILED + expire token, unverified ABDM-1112 -> fail-safe FAILED
 * - GAP-M2-02: Non-colliding Care Context prefix (CC-CV-... vs CC-OPD-...) & SMS history isolation
 * - GAP-M2-03: All 8 HI Types FHIR R4 Bundle generation + NRCeS validation (incl. Invoice, Immunization, Wellness) & traversal guard
 * - GAP-M2-04: Zero matching Care Contexts fail-closed data push (jobStatus=FAILED, sessionStatus=FAILED, hiStatus=ERRORED)
 * - GAP-M3-01: Invoice vs SNOMED 371530004 & Wellness vital-signs HI-type inference in m3.validation.js
 * - GAP-M3-02: Automatic M3 consent expiry reconciliation & background sweep upon reaching dataEraseAt
 * - GAP-M3-03: Standalone REVOKED callback without consentRequestId revokes ConsentRequest + purges DATA_PUSH_PAGE & RetrievedRecord
 * - GAP-M3-04: Edit Consent versioning on onConsentFetch + immediate record access denial/redaction for removed HI types
 * - GAP-M3-05: M3 FHIR Viewer CarePlan, Observation.component[], Invoice net/lineItems, DiagnosticReport.result dedup, XSS attachment guard & timeline fix
 */

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'test_jwt_secret_m123_demo_gaps';
if (!process.env.ABDM_TOKEN_ENCRYPTION_KEY) {
    process.env.ABDM_TOKEN_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
}

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const mongoose = require('mongoose');

const identityService = require('../src/modules/abdm/abdm.identity.service');
const abhaService = require('../src/modules/abdm/abha.service');
const abdmClient = require('../src/modules/abdm/abdm.client');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmTxn = require('../src/models/abdmTxn.model');

const { createHipLinkingService } = require('../src/modules/abdmHip/hipLinking.service');
const hipFhirBuilder = require('../src/modules/abdmHip/hipFhirBuilder.service');
const { createHipDataFlowService } = require('../src/modules/abdmHip/hipDataFlow.service');

const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const m3Consent = require('../src/modules/abdm/m3/m3.consent.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');

const AbdmM3ConsentRequest = require('../src/modules/abdm/m3/../../../models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/modules/abdm/m3/../../../models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/modules/abdm/m3/../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/modules/abdm/m3/../../../models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/modules/abdm/m3/../../../models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/modules/abdm/m3/../../../models/abdmM3AuditEvent.model');

let passed = 0;
let failed = 0;

async function runTest(id, description, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS [${id}] ${description}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL [${id}] ${description}`);
        console.error(err && err.stack ? err.stack : err);
    }
}

(async () => {
    console.log('\n=====================================================================');
    console.log(' ABDM M1 + M2 + M3 System Review Gap Fixes — Regression Test Suite');
    console.log('=====================================================================\n');

    // ── M1 TESTS ───────────────────────────────────────────────────────────
    await runTest('GAP-M1-01', 'extractAbdmProfileFields, PDF/PNG card fallback & live profile sync preserve full demographics', async () => {
        const extracted = identityService.extractAbdmProfileFields({
            name: 'Aarav Sharma',
            gender: 'M',
            dayOfBirth: '14',
            monthOfBirth: '08',
            yearOfBirth: '1992',
            ABHANumber: '91-1234-5678-9012',
            preferredAbhaAddress: 'aarav.92@sbx',
            phrAddress: ['aarav.92@sbx', 'aarav.alt@sbx'],
            mobile: '9876543210',
            email: 'aarav@example.com',
            address: '12 MG Road',
            stateName: 'Rajasthan',
            districtName: 'Jaipur',
            pincode: '302017',
            status: 'ACTIVE',
        });
        assert.strictEqual(extracted.dayOfBirth, '14');
        assert.strictEqual(extracted.monthOfBirth, '08');
        assert.strictEqual(String(extracted.yob), '1992');
        assert.strictEqual(extracted.isoDob, '1992-08-14');
        assert.strictEqual(extracted.abhaAddress, 'aarav.92@sbx');
        assert.deepStrictEqual(extracted.abhaAddressList, ['aarav.92@sbx', 'aarav.alt@sbx']);
        assert.strictEqual(extracted.stateName, 'Rajasthan');
        assert.strictEqual(extracted.districtName, 'Jaipur');
        assert.strictEqual(extracted.pincode, '302017');

        const origConfigured = abdmClient.isConfigured;
        const origGetAbhaCard = abdmClient.getAbhaCard;
        const origDownloadCard = abdmClient.downloadAbhaCard;
        const origGetProfile = abdmClient.getProfileAccount;
        const origResolve = abhaService._resolvePatientForTenant;
        const origExecX = abhaService._executeWithPatientXToken;
        const origSyncTenant = abhaService._syncTenantUserAbdm;

        try {
            abdmClient.isConfigured = () => true;
            const fakePat = {
                _id: new mongoose.Types.ObjectId(),
                abdm: { isVerified: true, abhaAddress: 'aarav.92@sbx', abhaNumber: '91-1234-5678-9012' },
                save: async () => fakePat,
            };
            abhaService._resolvePatientForTenant = async () => ({
                patient: fakePat,
                patientModel: 'User',
                tenantId: new mongoose.Types.ObjectId(),
            });
            abhaService._executeWithPatientXToken = async (_t, _p, fn) => fn('mock-x-token', { flow: 'ENROL' });
            abhaService._syncTenantUserAbdm = async () => {};

            // Simulate 406 on /profile/account/abha-card forcing fallback to downloadAbhaCard returning PDF bytes
            const pdfMagicBuf = Buffer.from('%PDF-1.4\n%fake pdf bytes', 'utf8');
            abdmClient.getAbhaCard = async () => {
                const e = new Error('Not acceptable');
                e.status = 406;
                throw e;
            };
            abdmClient.downloadAbhaCard = async () => ({ buffer: pdfMagicBuf, contentType: 'application/octet-stream' });

            const cardMeta = await abhaService.getPatientAbhaCard(new mongoose.Types.ObjectId(), fakePat._id, { format: 'pdf' });
            assert.strictEqual(cardMeta.contentType, 'application/pdf');
            assert.strictEqual(cardMeta.filename, 'abha-card.pdf');
            assert.strictEqual(cardMeta.format, 'pdf');

            abdmClient.getProfileAccount = async () => ({
                name: 'Aarav Sharma',
                ABHANumber: '91-1234-5678-9012',
                preferredAbhaAddress: 'aarav.92@sbx',
                phrAddress: ['aarav.92@sbx', 'aarav2@sbx'],
                dayOfBirth: '14',
                monthOfBirth: '08',
                yearOfBirth: '1992',
                email: 'aarav@example.com',
                stateName: 'Rajasthan',
                districtName: 'Jaipur',
                pincode: '302017',
                status: 'ACTIVE',
            });
            const live = await abhaService.getLiveAbhaProfile(new mongoose.Types.ObjectId(), fakePat._id);
            assert.strictEqual(live.success, true);
            assert.strictEqual(live.profile.dob, '1992-08-14');
            assert.strictEqual(live.profile.stateName, 'Rajasthan');
            assert.strictEqual(live.profile.emailVerified, true);
            assert.deepStrictEqual(live.profile.abhaAddressList, ['aarav.92@sbx', 'aarav2@sbx']);
        } finally {
            abdmClient.isConfigured = origConfigured;
            abdmClient.getAbhaCard = origGetAbhaCard;
            abdmClient.downloadAbhaCard = origDownloadCard;
            abdmClient.getProfileAccount = origGetProfile;
            abhaService._resolvePatientForTenant = origResolve;
            abhaService._executeWithPatientXToken = origExecX;
            abhaService._syncTenantUserAbdm = origSyncTenant;
        }
    });

    await runTest('GAP-M1-02', 'validatePreRegSessionBeforeRegistration rejects duplicate facility ABHA with 409 ABHA_ALREADY_LINKED_IN_FACILITY', async () => {
        const origTxnFindOne = AbdmTxn.findOne;
        const origHospFindById = Hospital.findById;
        const origUserFindOne = User.findOne;
        const origClinicFindOne = ClinicPatient.findOne;

        const hId = new mongoose.Types.ObjectId();
        const existingId = new mongoose.Types.ObjectId();
        try {
            AbdmTxn.findOne = () => ({
                sort: () => ({
                    lean: async () => ({
                        _id: new mongoose.Types.ObjectId(),
                        status: 'VERIFIED',
                        meta: {
                            verifiedAbdmProfile: {
                                ABHANumber: '91-4444-5555-6666',
                                preferredAbhaAddress: 'existing.pat@sbx',
                            },
                        },
                    }),
                }),
            });
            Hospital.findById = () => ({ select: () => ({ lean: async () => ({ _id: hId, clinicType: 'hospital' }) }) });
            User.findOne = () => ({
                select: () => ({
                    lean: async () => ({ _id: existingId, name: 'Existing Patient', patientId: 'MRN-1001' }),
                }),
            });

            await assert.rejects(
                () => abhaService.validatePreRegSessionBeforeRegistration({ hospitalId: hId, sessionId: 'sess-dup-1' }),
                (err) => err.status === 409 && err.code === 'ABHA_ALREADY_LINKED_IN_FACILITY' && err.existingPatient.mrn === 'MRN-1001'
            );

            // Different patient none found -> valid
            User.findOne = () => ({ select: () => ({ lean: async () => null }) });
            const okRes = await abhaService.validatePreRegSessionBeforeRegistration({ hospitalId: hId, sessionId: 'sess-dup-1' });
            assert.strictEqual(okRes.valid, true);
        } finally {
            AbdmTxn.findOne = origTxnFindOne;
            Hospital.findById = origHospFindById;
            User.findOne = origUserFindOne;
            ClinicPatient.findOne = origClinicFindOne;
        }
    });

    await runTest('GAP-M1-03', 'Secondary mobile, email & update-mobile OTP resends delegate cleanly without exposing OTPs', async () => {
        const origResendHelper = abhaService._resendPatientOtpFlow;
        const calls = [];
        try {
            abhaService._resendPatientOtpFlow = async (opts) => {
                calls.push({ flow: opts.flow, txnId: opts.txnId });
                return { success: true, txnId: 'resend-txn-1', message: 'OTP resent' };
            };
            const hId = new mongoose.Types.ObjectId();
            const pId = new mongoose.Types.ObjectId();
            const uId = new mongoose.Types.ObjectId();
            const r1 = await abhaService.resendCreateSecondaryMobileOtp(hId, pId, uId, { txnId: 't1', mobile: '9876543210' });
            const r2 = await abhaService.resendCreateEmailOtp(hId, pId, uId, { txnId: 't2', email: 'pat@example.com' });
            const r3 = await abhaService.resendUpdateMobileOtp(hId, pId, uId, { txnId: 't3', mobile: '9876543211' });
            assert.strictEqual(r1.success, true);
            assert.strictEqual(r2.success, true);
            assert.strictEqual(r3.success, true);
            assert.strictEqual(calls.length, 3);
            assert.deepStrictEqual(calls.map((c) => c.flow), ['ENROL_MOBILE', 'ENROL_EMAIL', 'UPDATE_MOBILE']);
            assert.strictEqual(r1.otp, undefined);
        } finally {
            abhaService._resendPatientOtpFlow = origResendHelper;
        }
    });

    // ── M2 TESTS ───────────────────────────────────────────────────────────
    await runTest('GAP-M2-01', 'ABDM-1056 already-linked reconciles as LINKED while explicit invalid-txn ABDM-1056 and unverified ABDM-1112 fail safely', async () => {
        const hId = new mongoose.Types.ObjectId();
        const pId = new mongoose.Types.ObjectId();
        const cc1056Linked = {
            hospitalId: hId,
            patientId: pId,
            patientModel: 'User',
            lastRequestId: 'req-1056-linked',
            linkStatus: 'LINK_REQUESTED',
            metadata: {},
            save: async function save() { return this; },
        };
        const cc1056Invalid = {
            hospitalId: hId,
            patientId: pId,
            patientModel: 'User',
            lastRequestId: 'req-1056-invalid',
            linkStatus: 'LINK_REQUESTED',
            metadata: {},
            save: async function save() { return this; },
        };
        const cc1112Unverified = {
            hospitalId: hId,
            patientId: pId,
            patientModel: 'User',
            lastRequestId: 'req-1112',
            linkStatus: 'LINK_REQUESTED',
            metadata: {},
            save: async function save() { return this; },
        };
        const tok1056 = {
            hospitalId: hId,
            patientId: pId,
            status: 'READY',
            save: async function save() { return this; },
        };

        const mockSvc = createHipLinkingService({
            models: {
                HipCareContext: {
                    find: async (q) => {
                        if (q.lastRequestId === 'req-1056-linked') return [cc1056Linked];
                        if (q.lastRequestId === 'req-1056-invalid') return [cc1056Invalid];
                        return [cc1112Unverified];
                    },
                    updateMany: async (filter, upd) => {
                        if (filter && filter.lastRequestId === 'req-1056-invalid' && upd && upd.$set) {
                            Object.assign(cc1056Invalid, upd.$set);
                        }
                        if (filter && filter.lastRequestId === 'req-1112' && upd && upd.$set) {
                            Object.assign(cc1112Unverified, upd.$set);
                        }
                        return { modifiedCount: 1 };
                    },
                },
                HipLinkToken: {
                    findOne: async () => tok1056,
                },
                HipSmsNotification: { find: async () => [] },
            },
        });

        // 1. Official ABDM-1056 ("already linked") -> LINKED
        const res1056Linked = await mockSvc.handleOnCareContextLinked({
            hospitalId: hId,
            payload: {
                response: { requestId: 'req-1056-linked' },
                error: { code: 'ABDM-1056', message: 'This care context has been already linked' },
            },
        });
        assert.strictEqual(res1056Linked.result, 'LINKED');
        assert.strictEqual(res1056Linked.reconciledFrom, 'ABDM-1056');
        assert.strictEqual(cc1056Linked.linkStatus, 'LINKED');
        assert.strictEqual(tok1056.status, 'READY');

        // 2. Unverified ABDM-1112 must fail safely (never blindly marked LINKED without Sandbox proof)
        const res1112 = await mockSvc.handleOnCareContextLinked({
            hospitalId: hId,
            payload: {
                response: { requestId: 'req-1112' },
                error: { code: 'ABDM-1112', message: 'Unverified linking code' },
            },
        });
        assert.strictEqual(res1112.result, 'FAILED');
        assert.strictEqual(cc1112Unverified.linkStatus, 'FAILED');

        // 3. Explicit invalid transaction / expired token message on ABDM-1056 -> fail-safe FAILED + token EXPIRED
        const res1056Invalid = await mockSvc.handleOnCareContextLinked({
            hospitalId: hId,
            payload: {
                response: { requestId: 'req-1056-invalid' },
                error: { code: 'ABDM-1056', message: 'Invalid transaction Id' },
            },
        });
        assert.strictEqual(res1056Invalid.result, 'FAILED');
        assert.strictEqual(cc1056Invalid.linkStatus, 'FAILED');
        assert.strictEqual(tok1056.status, 'EXPIRED');
    });

    await runTest('GAP-M2-02', 'ClinicalVisit gets non-colliding CC-CV prefix and SMS notification history stays tenant/patient scoped', async () => {
        const hId = new mongoose.Types.ObjectId();
        const pId = new mongoose.Types.ObjectId();
        const createdDocs = [];
        const mockSvc = createHipLinkingService({
            models: {
                HipCareContext: {
                    findOne: async () => null,
                    create: async (doc) => { createdDocs.push(doc); return doc; },
                },
                HipLinkToken: {},
                HipSmsNotification: {
                    find: (q) => {
                        assert.strictEqual(String(q.hospitalId), String(hId));
                        assert.strictEqual(String(q.patientId), String(pId));
                        return {
                            sort() { return this; },
                            limit() { return this; },
                            lean: async () => [{ _id: 'sms-1', phoneMasked: '******3210', status: 'SENT' }],
                        };
                    },
                },
            },
            patientResolver: {
                resolveActiveHospitalById: async () => ({ _id: hId, abdm: { hipId: 'IN0810041464' } }),
                resolvePatientById: async () => ({ patientId: pId, patientModel: 'User', patientReference: 'PAT-1', abhaAddress: 'a@sbx' }),
            },
        });

        await mockSvc.createOrUpsertCareContext({
            hospitalId: hId,
            patientId: pId,
            hiType: 'OPConsultation',
            sourceModel: 'ClinicalVisit',
            sourceRecordId: '65f000000000000000000011',
            display: 'Clinical Visit Cardiology',
        });
        await mockSvc.createOrUpsertCareContext({
            hospitalId: hId,
            patientId: pId,
            hiType: 'OPConsultation',
            sourceModel: 'OpdQueue',
            sourceRecordId: '65f000000000000000000011',
            display: 'OPD Visit Cardiology',
        });
        assert.strictEqual(createdDocs[0].referenceNumber, 'CC-CV-65f000000000000000000011');
        assert.strictEqual(createdDocs[1].referenceNumber, 'CC-OPD-65f000000000000000000011');

        const smsRows = await mockSvc.listPatientSmsNotifications({ hospitalId: hId, patientId: pId });
        assert.strictEqual(smsRows.length, 1);
        assert.strictEqual(smsRows[0].status, 'SENT');
    });

    await runTest('GAP-M2-03', 'All 8 HI Types generate valid NRCeS FHIR R4 Bundles & path-traversal attachments fail closed', async () => {
        const hospital = { _id: 'h1', name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } };
        const patient = { name: 'Riya Verma', gender: 'F', abhaAddress: 'riya@sbx' };
        const practitioner = { name: 'Dr. Mehta', registrationNumber: 'RMC-12345' };

        const payloads = {
            OPConsultation: { complaint: 'Fever', diagnosis: 'Viral URI', createdAt: '2026-12-01T10:00:00Z' },
            Prescription: { medicines: [{ name: 'Paracetamol 500mg', frequency: 'BD', duration: '3 days' }], createdAt: '2026-12-01T10:00:00Z' },
            DiagnosticReport: { testName: 'CBC', status: 'Completed', results: [{ parameter: 'Hb', value: '13.5', unit: 'g/dL' }], createdAt: '2026-12-01T10:00:00Z' },
            DischargeSummary: { dischargeDiagnosis: 'Dengue Fever Recovered', conditionAtDischarge: 'Stable', createdAt: '2026-12-01T10:00:00Z' },
            HealthDocumentRecord: { title: 'Scan Report', fileUrl: '../../.env', contentType: 'application/pdf', createdAt: '2026-12-01T10:00:00Z' },
            ImmunizationRecord: { vaccineName: 'Covishield Booster', doseNumber: 3, lotNumber: 'LOT-88', date: '2026-12-01T10:00:00Z' },
            WellnessRecord: { vitals: { systolicBp: 122, diastolicBp: 80, pulse: 74, bloodGlucose: 98 }, createdAt: '2026-12-01T10:00:00Z' },
            Invoice: { invoiceNumber: 'INV-99', totalAmount: 1450, netAmount: 1300, items: [{ testName: 'Lipid Profile', amount: 1450 }], date: '2026-12-01T10:00:00Z' },
        };

        for (const [hiType, src] of Object.entries(payloads)) {
            const bundle = hipFhirBuilder.buildFhirBundle({
                hiType,
                hospital,
                patient,
                practitioner,
                sourceRecord: src,
                careContext: { referenceNumber: `CC-${hiType}-1` },
            });
            assert.strictEqual(hipFhirBuilder.validateFhirBundle(bundle, hiType), true);
            // Path traversal attempt in HealthDocumentRecord must NEVER leak .env bytes (falls back to non-secret text/url)
            if (hiType === 'HealthDocumentRecord') {
                const rawJson = JSON.stringify(bundle);
                assert.ok(!rawJson.includes('JWT_SECRET'));
                const docRef = bundle.entry.find((e) => e.resource.resourceType === 'DocumentReference');
                const attDataB64 = docRef.resource.content[0].attachment.data;
                if (attDataB64) {
                    const decoded = Buffer.from(attDataB64, 'base64').toString('utf8');
                    assert.ok(!decoded.includes('JWT_SECRET'));
                }
            }
        }
    });

    await runTest('GAP-M2-04', 'Zero matching Care Contexts fail-closed data push sets jobStatus=FAILED, sessionStatus=FAILED & hiStatus=ERRORED', async () => {
        const hId = new mongoose.Types.ObjectId();
        const gwCalls = [];
        const job = {
            _id: new mongoose.Types.ObjectId(),
            hospitalId: hId,
            hipId: 'IN0810041464',
            consentId: 'c-zero-1',
            transactionId: 'txn-zero-1',
            requestId: 'req-zero-1',
            status: 'ACCEPTED',
            ackSentAt: new Date(),
            dateRange: { from: new Date('2026-12-01Z'), to: new Date('2026-12-05Z') },
            careContexts: [{ careContextReference: 'CC-OPD-MISSING' }],
            dataPushUrl: 'https://hiu.example.org/data/push',
            hiuKeyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { keyValue: 'x', parameters: 'p', expiry: '2027-01-01T00:00:00Z' }, nonce: 'abc' },
            save: async function save() { return this; },
        };
        const artefact = {
            hospitalId: hId,
            consentId: 'c-zero-1',
            status: 'GRANTED',
            patientAbhaAddress: 'patient@sbx',
            hiTypes: ['OPConsultation'],
            careContexts: [{ careContextReference: 'CC-OPD-MISSING' }],
            permission: { dateRange: { from: new Date('2026-12-01Z'), to: new Date('2026-12-05Z') }, dataEraseAt: new Date(Date.now() + 86400000) },
        };

        const dfSvc = createHipDataFlowService({
            config: { dataPushEnabled: true },
            models: {
                HipCareContext: { find: async () => [] },
                HipConsentArtefact: { findOne: async () => artefact },
                HipDataTransferJob: { findOne: async () => job },
            },
            patientResolver: {
                resolveActiveHospitalById: async () => ({ _id: hId, name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } }),
                resolvePatientById: async () => null,
                loadSourceRecordForCareContext: async () => null,
            },
            gateway: {
                sendHealthInfoNotify: async (arg) => { gwCalls.push(arg); return { status: 202 }; },
                pushHealthInfoBatch: async () => { throw new Error('Should not push'); },
            },
        });

        const res = await dfSvc.executeDataTransferJob({ hospitalId: hId, transactionId: job.transactionId });
        assert.strictEqual(res.status, 'FAILED');
        assert.strictEqual(res.sessionStatus, 'FAILED');
        assert.strictEqual(gwCalls.length, 1);
        assert.strictEqual(gwCalls[0].body.notification.statusNotification.sessionStatus, 'FAILED');
        assert.strictEqual(gwCalls[0].body.notification.statusNotification.statusResponses[0].hiStatus, 'ERRORED');
    });

    // ── M3 TESTS ───────────────────────────────────────────────────────────
    await runTest('GAP-M3-01', 'Invoice & Wellness vital-signs HI types infer accurately even when SNOMED 371530004 is present', async () => {
        const invoiceBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'Invoice',
            hospital: { name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } },
            patient: { name: 'Test', gender: 'M', abhaAddress: 't@sbx' },
            practitioner: { name: 'Dr. Billing' },
            sourceRecord: { invoiceNumber: 'INV-100', totalAmount: 500, items: [{ testName: 'CBC', amount: 500 }] },
            careContext: { referenceNumber: 'CC-INV-1' },
        });
        // Add SNOMED 371530004 coding alongside Invoice Record to verify Invoice still wins precedence
        invoiceBundle.entry[0].resource.type.coding.push({ system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation' });
        const invCheck = m3Validation.validateAndSummarizeFhirBundle(invoiceBundle, { allowedHiTypes: ['Invoice', 'OPConsultation'] });
        assert.strictEqual(invCheck.ok, true);
        assert.strictEqual(invCheck.hiType, 'Invoice');

        const wellBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'WellnessRecord',
            hospital: { name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } },
            patient: { name: 'Test', gender: 'M', abhaAddress: 't@sbx' },
            practitioner: { name: 'Dr. Well' },
            sourceRecord: { vitals: { systolicBp: 118, diastolicBp: 78, bloodGlucose: 95 } },
            careContext: { referenceNumber: 'CC-WEL-1' },
        });
        const wellCheck = m3Validation.validateAndSummarizeFhirBundle(wellBundle, { allowedHiTypes: ['WellnessRecord'] });
        assert.strictEqual(wellCheck.ok, true);
        assert.strictEqual(wellCheck.hiType, 'WellnessRecord');
    });

    await runTest('GAP-M3-02', 'reconcileExpiredConsents automatically transitions elapsed 5-min consents to EXPIRED and purges vault/records', async () => {
        const origReqUpdMany = AbdmM3ConsentRequest.updateMany;
        const origArtFind = AbdmM3ConsentArtefact.find;
        const origArtUpdMany = AbdmM3ConsentArtefact.updateMany;
        const origHIUpdMany = AbdmM3HealthInfoRequest.updateMany;
        const origHIFind = AbdmM3HealthInfoRequest.find;
        const origTxnUpdMany = AbdmM3DataPushTxn.updateMany;
        const origRecUpdMany = AbdmM3RetrievedRecord.updateMany;
        const origAudit = AbdmM3AuditEvent.recordEvent;

        const hId = new mongoose.Types.ObjectId();
        const updates = { req: [], art: [], hi: [], txn: [], rec: [] };
        try {
            AbdmM3ConsentArtefact.find = () => ({
                select: () => ({
                    lean: async () => [{ _id: new mongoose.Types.ObjectId(), hospitalId: hId, consentId: 'c-exp-5min' }],
                }),
            });
            AbdmM3ConsentRequest.updateMany = async (f, u) => { updates.req.push({ f, u }); return { modifiedCount: 1 }; };
            AbdmM3ConsentArtefact.updateMany = async (f, u) => { updates.art.push({ f, u }); return { modifiedCount: 1 }; };
            AbdmM3HealthInfoRequest.updateMany = async (f, u) => { updates.hi.push({ f, u }); return { modifiedCount: 1 }; };
            AbdmM3HealthInfoRequest.find = () => ({
                select: () => ({ lean: async () => [{ _id: new mongoose.Types.ObjectId() }] }),
            });
            AbdmM3DataPushTxn.updateMany = async (f, u) => { updates.txn.push({ f, u }); return { modifiedCount: 2 }; };
            AbdmM3RetrievedRecord.updateMany = async (f, u) => { updates.rec.push({ f, u }); return { modifiedCount: 1 }; };
            AbdmM3AuditEvent.recordEvent = async (e) => e;

            const fiveMinsAgo = new Date(Date.now() - 1000);
            const res = await m3Consent.reconcileExpiredConsents({ hospitalId: hId, now: fiveMinsAgo });
            assert.strictEqual(res.expiredRequestsCount, 1);
            assert.strictEqual(res.expiredArtefactsCount, 1);
            assert.strictEqual(res.purgedHiCount, 1);
            assert.strictEqual(updates.req[0].u.$set.status, 'EXPIRED');
            assert.strictEqual(updates.art[0].u.$set.status, 'EXPIRED');
            assert.strictEqual(updates.hi[0].u.$set.errorCode, 'CONSENT_EXPIRED');
            assert.deepStrictEqual(updates.txn[0].f.recordType.$in, ['EPHEMERAL_KEY_VAULT', 'DATA_PUSH_PAGE']);
            assert.strictEqual(updates.rec[0].u.$set.purgeReason, 'CONSENT_EXPIRED');
        } finally {
            AbdmM3ConsentRequest.updateMany = origReqUpdMany;
            AbdmM3ConsentArtefact.find = origArtFind;
            AbdmM3ConsentArtefact.updateMany = origArtUpdMany;
            AbdmM3HealthInfoRequest.updateMany = origHIUpdMany;
            AbdmM3HealthInfoRequest.find = origHIFind;
            AbdmM3DataPushTxn.updateMany = origTxnUpdMany;
            AbdmM3RetrievedRecord.updateMany = origRecUpdMany;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    await runTest('GAP-M3-03', 'Standalone REVOKED callback without consentRequestId revokes ConsentRequest via consentRequestRef and purges RetrievedRecord', async () => {
        const origCRFindOne = AbdmM3ConsentRequest.findOne;
        const origCRUpd = AbdmM3ConsentRequest.findOneAndUpdate;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtFind = AbdmM3ConsentArtefact.find;
        const origArtUpdMany = AbdmM3ConsentArtefact.updateMany;
        const origHIFind = AbdmM3HealthInfoRequest.find;
        const origHIUpdMany = AbdmM3HealthInfoRequest.updateMany;
        const origTxnUpdMany = AbdmM3DataPushTxn.updateMany;
        const origRecUpdMany = AbdmM3RetrievedRecord.updateMany;
        const origAudit = AbdmM3AuditEvent.recordEvent;

        const hId = new mongoose.Types.ObjectId();
        const crObjId = new mongoose.Types.ObjectId();
        let reqDoc = { _id: crObjId, hospitalId: hId, hiuId: 'IN0810041464', consentRequestId: 'cr-standalone', status: 'GRANTED', artefactIds: ['art-standalone'] };
        let artDoc = { _id: new mongoose.Types.ObjectId(), hospitalId: hId, hiu: { id: 'IN0810041464' }, consentRequestRef: crObjId, consentRequestId: 'cr-standalone', consentId: 'art-standalone', status: 'GRANTED' };
        const recPurges = [];
        const txnPurges = [];

        try {
            AbdmM3ConsentArtefact.findOne = async () => artDoc;
            AbdmM3ConsentRequest.findOne = async (f) => (f && String(f._id) === String(crObjId) ? reqDoc : null);
            AbdmM3ConsentRequest.findOneAndUpdate = async (_f, u) => {
                reqDoc = { ...reqDoc, ...(u.$set || {}) };
                return reqDoc;
            };
            AbdmM3ConsentArtefact.updateMany = async (_f, u) => { artDoc = { ...artDoc, ...(u.$set || {}) }; return { modifiedCount: 1 }; };
            AbdmM3ConsentArtefact.find = () => ({ select: () => ({ lean: async () => [{ consentId: 'art-standalone' }] }) });
            AbdmM3HealthInfoRequest.updateMany = async () => ({ modifiedCount: 1 });
            AbdmM3HealthInfoRequest.find = () => ({ select: () => ({ lean: async () => [{ _id: new mongoose.Types.ObjectId() }] }) });
            AbdmM3DataPushTxn.updateMany = async (f, u) => { txnPurges.push({ f, u }); return { modifiedCount: 2 }; };
            AbdmM3RetrievedRecord.updateMany = async (f, u) => { recPurges.push({ f, u }); return { modifiedCount: 1 }; };
            AbdmM3AuditEvent.recordEvent = async (e) => e;

            const res = await m3Callbacks.onConsentHiuNotify({
                hiuId: 'IN0810041464',
                autoAck: false,
                body: { notification: { status: 'REVOKED', consentArtefacts: [{ id: 'art-standalone' }] } },
            });
            assert.strictEqual(res.result, 'REVOKED');
            assert.strictEqual(reqDoc.status, 'REVOKED', 'ConsentRequest must transition to REVOKED even when callback omits consentRequestId');
            assert.strictEqual(artDoc.status, 'REVOKED');
            assert.strictEqual(txnPurges.length, 1);
            assert.deepStrictEqual(txnPurges[0].f.recordType.$in, ['EPHEMERAL_KEY_VAULT', 'DATA_PUSH_PAGE']);
            assert.strictEqual(recPurges.length, 1);
            assert.strictEqual(recPurges[0].u.$set.purgeReason, 'CONSENT_REVOKED');
        } finally {
            AbdmM3ConsentRequest.findOne = origCRFindOne;
            AbdmM3ConsentRequest.findOneAndUpdate = origCRUpd;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.find = origArtFind;
            AbdmM3ConsentArtefact.updateMany = origArtUpdMany;
            AbdmM3HealthInfoRequest.find = origHIFind;
            AbdmM3HealthInfoRequest.updateMany = origHIUpdMany;
            AbdmM3DataPushTxn.updateMany = origTxnUpdMany;
            AbdmM3RetrievedRecord.updateMany = origRecUpdMany;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    await runTest('GAP-M3-04', 'Edit Consent versioning bumps version + snapshots previousVersions and immediately restricts removed HI types', async () => {
        const origCRFindOne = AbdmM3ConsentRequest.findOne;
        const origCRUpdOne = AbdmM3ConsentRequest.updateOne;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtUpdMany = AbdmM3ConsentArtefact.updateMany;
        const origAudit = AbdmM3AuditEvent.recordEvent;

        const hId = new mongoose.Types.ObjectId();
        const existingArt = new AbdmM3ConsentArtefact({
            hospitalId: hId,
            consentRequestRef: new mongoose.Types.ObjectId(),
            consentRequestId: 'cr-edit-1',
            consentId: 'art-edit-1',
            status: 'GRANTED',
            fetchedAt: new Date(Date.now() - 60000),
            version: 1,
            hiu: { id: 'IN0810041464' },
            hiTypes: ['OPConsultation', 'DiagnosticReport'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') },
                dataEraseAt: new Date(Date.now() + 86400000),
            },
        });
        existingArt.save = async () => existingArt;
        let syncedParentUpdate = null;

        try {
            AbdmM3ConsentRequest.findOne = async () => ({ _id: existingArt.consentRequestRef, hospitalId: hId, hiuId: 'IN0810041464', consentRequestId: 'cr-edit-1', status: 'GRANTED', version: 1, hiTypes: ['OPConsultation', 'DiagnosticReport'], artefactIds: ['art-edit-1'] });
            AbdmM3ConsentRequest.updateOne = async (_f, u) => { syncedParentUpdate = u; return { modifiedCount: 1 }; };
            AbdmM3ConsentArtefact.findOne = async () => existingArt;
            AbdmM3ConsentArtefact.updateMany = async () => ({ modifiedCount: 0 });
            AbdmM3AuditEvent.recordEvent = async (e) => e;

            // Patient edits consent in PHR removing DiagnosticReport
            await m3Callbacks.onConsentFetch({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: 'fetch-edit-2' },
                    consent: {
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: 'art-edit-1',
                            hip: { id: 'IN0810041464', name: 'Pacific Hospital' },
                            hiTypes: ['OPConsultation'],
                            permission: {
                                accessMode: 'VIEW',
                                dateRange: { from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' },
                                dataEraseAt: new Date(Date.now() + 86400000).toISOString(),
                            },
                        },
                    },
                },
            });

            assert.strictEqual(existingArt.version, 2);
            assert.strictEqual(existingArt.previousVersions.length, 1);
            assert.deepStrictEqual(existingArt.previousVersions[0].hiTypes, ['OPConsultation', 'DiagnosticReport']);
            assert.deepStrictEqual(existingArt.hiTypes, ['OPConsultation']);
            assert.ok(syncedParentUpdate && syncedParentUpdate.$inc.version === 1);

            // validateRecordAccess must immediately deny previously fetched DiagnosticReport record
            const diagAccess = m3Validation.validateRecordAccess({
                consentArtefact: existingArt.toObject(),
                retrievedRecord: { hiType: 'DiagnosticReport', dataEraseAt: new Date(Date.now() + 86400000) },
                accessType: 'VIEW',
            });
            assert.strictEqual(diagAccess.ok, false);
            assert.ok(diagAccess.errors.some((e) => /no longer permitted/i.test(e)));
        } finally {
            AbdmM3ConsentRequest.findOne = origCRFindOne;
            AbdmM3ConsentRequest.updateOne = origCRUpdOne;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.updateMany = origArtUpdMany;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    await runTest('GAP-M3-05', 'm3FhirViewer parses CarePlan, Observation.component[], Invoice totalNet/lineItems, deduplicates Diagnostic obs & blocks XSS URLs', async () => {
        const viewerUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/m3FhirViewer.js')).href;
        const viewer = await import(viewerUrl);

        const bundle = {
            resourceType: 'Bundle',
            type: 'document',
            entry: [
                {
                    fullUrl: 'urn:uuid:comp-1',
                    resource: {
                        resourceType: 'Composition',
                        id: 'comp-1',
                        title: 'Wellness & Consultation Summary',
                        status: 'final',
                    },
                },
                {
                    fullUrl: 'urn:uuid:enc-1',
                    resource: {
                        resourceType: 'Encounter',
                        id: 'enc-1',
                        status: 'finished',
                        class: { code: 'AMB', display: 'Outpatient' },
                        period: { start: '2026-12-01T10:00:00Z' },
                        reasonCode: [{ text: 'Annual Health Check' }],
                    },
                },
                {
                    fullUrl: 'urn:uuid:pract-1',
                    resource: { resourceType: 'Practitioner', id: 'pract-1', name: [{ text: 'Dr. Kavita Rao' }] },
                },
                {
                    fullUrl: 'urn:uuid:obs-linked',
                    resource: {
                        resourceType: 'Observation',
                        id: 'obs-linked',
                        code: { text: 'Hemoglobin' },
                        valueQuantity: { value: 14.1, unit: 'g/dL' },
                        effectiveDateTime: '2026-12-01T10:05:00Z',
                    },
                },
                {
                    fullUrl: 'urn:uuid:obs-bp',
                    resource: {
                        resourceType: 'Observation',
                        id: 'obs-bp',
                        code: { text: 'Blood Pressure' },
                        effectiveDateTime: '2026-12-01T10:06:00Z',
                        component: [
                            { code: { text: 'Systolic' }, valueQuantity: { value: 122, unit: 'mmHg' } },
                            { code: { text: 'Diastolic' }, valueQuantity: { value: 82, unit: 'mmHg' } },
                        ],
                    },
                },
                {
                    fullUrl: 'urn:uuid:dr-1',
                    resource: {
                        resourceType: 'DiagnosticReport',
                        id: 'dr-1',
                        code: { text: 'CBC Panel' },
                        status: 'final',
                        effectiveDateTime: '2026-12-01T10:15:00Z',
                        result: [{ reference: 'urn:uuid:obs-linked' }],
                        presentedForm: [{ title: 'CBC.pdf', contentType: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') }],
                    },
                },
                {
                    fullUrl: 'urn:uuid:cp-1',
                    resource: {
                        resourceType: 'CarePlan',
                        id: 'cp-1',
                        title: 'Low Salt Diet Plan',
                        status: 'active',
                        intent: 'plan',
                        period: { start: '2026-12-01T10:30:00Z' },
                        activity: [{ detail: { description: 'Walk 30 min daily' } }],
                    },
                },
                {
                    fullUrl: 'urn:uuid:inv-1',
                    resource: {
                        resourceType: 'Invoice',
                        id: 'inv-1',
                        status: 'issued',
                        date: '2026-12-01T11:00:00Z',
                        totalNet: { value: 1200, currency: 'INR' },
                        totalGross: { value: 1400, currency: 'INR' },
                        lineItem: [{ sequence: 1, chargeItemCodeableConcept: { text: 'Consultation Fee' }, priceComponent: [{ amount: { value: 1200, currency: 'INR' } }] }],
                    },
                },
            ],
        };

        const parsed = viewer.parseFhirBundleForViewer(bundle, { hiType: 'WellnessRecord' });
        assert.strictEqual(parsed.valid, true);
        // Linked CBC obs appears inside DiagnosticReport and is deduplicated from top-level observations
        assert.strictEqual(parsed.diagnosticReports[0].observations.length, 1);
        assert.strictEqual(parsed.observations.length, 1);
        assert.strictEqual(parsed.observations[0].code, 'Blood Pressure');
        assert.ok(parsed.observations[0].value.includes('Systolic: 122 mmHg') && parsed.observations[0].value.includes('Diastolic: 82 mmHg'));
        assert.strictEqual(parsed.carePlans.length, 1);
        assert.strictEqual(parsed.carePlans[0].title, 'Low Salt Diet Plan');
        assert.strictEqual(parsed.invoices[0].totalNet, '1200 INR');
        assert.strictEqual(parsed.invoices[0].lineItems[0].description, 'Consultation Fee');

        const timeline = viewer.buildClinicalTimeline(parsed);
        const encEv = timeline.events.find((e) => e.id === 'encounter-start');
        assert.ok(encEv && encEv.title === 'Outpatient Started' && encEv.subtitle === 'Annual Health Check');
        assert.ok(timeline.events.some((e) => e.category === 'Care Plan'));

        // Attachment security check: block javascript: and image/svg+xml XSS, permit PDF/https
        assert.strictEqual(viewer.buildSafeAttachmentHref({ url: 'javascript:alert(1)', contentType: 'application/pdf' }), null);
        assert.strictEqual(viewer.buildSafeAttachmentHref({ data: 'abc', contentType: 'image/svg+xml' }), null);
        assert.ok(viewer.buildSafeAttachmentHref({ data: Buffer.from('%PDF').toString('base64'), contentType: 'application/pdf' }).href.startsWith('data:application/pdf;base64,'));
    });

    await runTest('GAP-M3-06', 'onConsentStatus imports Hospital cleanly & replacement PHR edit back to original HI types updates ConsentRequest without double-versioning', async () => {
        const m3Gateway = require('../src/modules/abdm/m3/m3.gateway.service');
        const m3CbSrc = fs.readFileSync(path.join(__dirname, '../src/modules/abdm/m3/m3.callback.service.js'), 'utf8');
        assert.ok(/require\(['"].*hospital\.model['"]\)/.test(m3CbSrc), 'm3.callback.service must import Hospital model');

        const hiuDashSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
        assert.ok(/patientAbhaAddress:\s*pat\.abhaAddress\s*\|\|\s*''/.test(hiuDashSrc), 'handleSelectPatientForConsent must never carry over prev patientAbhaAddress');

        const viewerMod = await import(pathToFileURL(path.join(__dirname, '../../client/src/utils/m3FhirViewer.js')).href);
        const stages = viewerMod.deriveSecurityStagesFallback({
            hiDetail: { request: { transactionId: 'tx-sec-1', status: 'FAILED', receiptStatus: 'PERMANENT_FAILED' } },
            auditEvents: [{ action: 'DATA_PUSH_REPLAY_REJECTED', outcome: 'FAILURE', correlation: { transactionId: 'tx-sec-1' } }],
        });
        assert.strictEqual(stages.find((s) => s.key === 'SENDER_AUTH').status, 'FAILED');
        assert.strictEqual(stages.find((s) => s.key === 'RECEIPT_NOTIFICATION').status, 'FAILED');

        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        const reqOid = new mongoose.Types.ObjectId();
        const origHospFindOne = Hospital.findOne;
        const origReqFindOne = AbdmM3ConsentRequest.findOne;
        const origReqFindOneAndUpdate = AbdmM3ConsentRequest.findOneAndUpdate;
        const origReqUpdateOne = AbdmM3ConsentRequest.updateOne;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtFindOneAndUpdate = AbdmM3ConsentArtefact.findOneAndUpdate;
        const origArtUpdateMany = AbdmM3ConsentArtefact.updateMany;
        const origAuditCreate = AbdmM3AuditEvent.create;
        const origFetch = m3Consent.fetchConsentArtefact;
        const origOnNotify = m3Gateway.sendConsentHiuOnNotify;

        try {
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hospId, abdm: { hiuId: 'IN0810041464' } }) }) });
            AbdmM3AuditEvent.create = async (d) => d;
            m3Consent.fetchConsentArtefact = async () => ({ skipped: true });
            m3Gateway.sendConsentHiuOnNotify = async () => ({ status: 202 });

            const reqDoc = {
                _id: reqOid,
                hospitalId: hospId,
                clinicType: 'hospital',
                patientId: patId,
                patientModel: 'User',
                patientAbhaAddress: 'patient@sbx',
                hiuId: 'IN0810041464',
                requestId: 'req-m3-edit-orig',
                consentRequestId: 'cr-m3-edit-orig',
                status: 'REQUESTED',
                requestedHiTypes: ['Prescription', 'DiagnosticReport'],
                hiTypes: ['Prescription', 'DiagnosticReport'],
                requestedPermission: { accessMode: 'VIEW', dateRange: { from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') }, dataEraseAt: new Date(Date.now() + 86400000), frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
                permission: { accessMode: 'VIEW', dateRange: { from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') }, dataEraseAt: new Date(Date.now() + 86400000), frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
                artefactIds: [],
                version: 1,
                previousVersions: [],
                save: async () => reqDoc,
            };
            const artStore = new Map();
            const makeArtDoc = (data) => ({
                ...data,
                setRawArtefact(obj) { this.rawArtefactEncrypted = JSON.stringify(obj); },
                save: async function () { artStore.set(this.consentId, this); return this; },
            });

            // 1. onConsentStatus GRANTED executes without ReferenceError: Hospital is not defined
            AbdmM3ConsentRequest.findOne = async () => reqDoc;
            AbdmM3ConsentArtefact.findOne = async (q) => (q && q.consentId ? (artStore.get(q.consentId) || null) : null);
            AbdmM3ConsentArtefact.findOneAndUpdate = async (q, u) => {
                const existing = artStore.get(q.consentId);
                const merged = makeArtDoc({ ...(u.$setOnInsert || {}), ...(existing || {}), ...(u.$set || {}) });
                artStore.set(q.consentId, merged);
                return merged;
            };
            AbdmM3ConsentArtefact.updateMany = async () => ({ modifiedCount: 1 });
            AbdmM3ConsentRequest.findOneAndUpdate = async (_q, u) => {
                if (u.$set) Object.assign(reqDoc, u.$set);
                if (u.$addToSet && u.$addToSet.artefactIds && u.$addToSet.artefactIds.$each) {
                    reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...u.$addToSet.artefactIds.$each])];
                }
                if (u.$inc && u.$inc.version) reqDoc.version = (reqDoc.version || 1) + u.$inc.version;
                if (u.$push && u.$push.previousVersions) reqDoc.previousVersions.push(u.$push.previousVersions);
                return reqDoc;
            };
            AbdmM3ConsentRequest.updateOne = async (_q, u) => {
                if (u.$set) Object.assign(reqDoc, u.$set);
                if (u.$inc && u.$inc.version) reqDoc.version = (reqDoc.version || 1) + u.$inc.version;
                if (u.$push && u.$push.previousVersions) reqDoc.previousVersions.push(u.$push.previousVersions);
                return { modifiedCount: 1 };
            };

            await m3Callbacks.onConsentStatus({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: 'status-req-1' },
                    consentRequest: { id: 'cr-m3-edit-orig', status: 'GRANTED', consentArtefacts: [{ id: 'art-1' }] },
                },
            });
            assert.strictEqual(reqDoc.status, 'GRANTED');
            assert.ok(artStore.get('art-1'));

            // Initial fetch narrows patient consent to [Prescription] (version 2)
            await m3Callbacks.onConsentFetch({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: 'fetch-1' },
                    consent: {
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: 'art-1',
                            patient: { id: 'patient@sbx' },
                            hip: { id: 'HIP-1', name: 'HIP 1' },
                            hiu: { id: 'IN0810041464' },
                            hiTypes: ['Prescription'],
                            permission: reqDoc.requestedPermission,
                        },
                    },
                },
            });
            assert.deepStrictEqual(reqDoc.hiTypes, ['Prescription']);
            assert.strictEqual(reqDoc.version, 2);

            // Replacement consent art-2 via hiu/notify + on-fetch restores [Prescription, DiagnosticReport]
            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'IN0810041464',
                body: {
                    notification: { consentRequestId: 'cr-m3-edit-orig', status: 'GRANTED', consentArtefacts: [{ id: 'art-2' }] },
                },
            });
            assert.strictEqual(reqDoc.version, 3);

            await m3Callbacks.onConsentFetch({
                hiuId: 'IN0810041464',
                body: {
                    response: { requestId: 'fetch-2' },
                    consent: {
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: 'art-2',
                            patient: { id: 'patient@sbx' },
                            hip: { id: 'HIP-1', name: 'HIP 1' },
                            hiu: { id: 'IN0810041464' },
                            hiTypes: ['Prescription', 'DiagnosticReport'],
                            permission: reqDoc.requestedPermission,
                        },
                    },
                },
            });
            assert.deepStrictEqual(reqDoc.hiTypes, ['Prescription', 'DiagnosticReport']);
            assert.strictEqual(reqDoc.version, 3, 'Replacement PHR edit must not double-increment ConsentRequest version');
        } finally {
            Hospital.findOne = origHospFindOne;
            AbdmM3ConsentRequest.findOne = origReqFindOne;
            AbdmM3ConsentRequest.findOneAndUpdate = origReqFindOneAndUpdate;
            AbdmM3ConsentRequest.updateOne = origReqUpdateOne;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.findOneAndUpdate = origArtFindOneAndUpdate;
            AbdmM3ConsentArtefact.updateMany = origArtUpdateMany;
            AbdmM3AuditEvent.create = origAuditCreate;
            m3Consent.fetchConsentArtefact = origFetch;
            m3Gateway.sendConsentHiuOnNotify = origOnNotify;
        }
    });

    console.log('\n=====================================================================');
    console.log(` Demo Gap Fixes Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    console.log('=====================================================================\n');

    if (failed > 0) process.exit(1);
})();
