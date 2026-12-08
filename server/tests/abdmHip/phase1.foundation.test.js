'use strict';
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

// Install strict outbound guard BEFORE importing ABDM modules
installOutboundGuard();

const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipConsentArtefact,
    HipDataTransferJob,
    HipSmsNotification,
} = require('../../src/models/abdmHip');

const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const {
    HipGatewayAdapter,
    AbdmOutboundBlockedError,
} = require('../../src/modules/abdmHip/hipGateway.adapter');
const { createPatientResolver } = require('../../src/modules/abdmHip/hipPatientResolver.service');

const oid = () => new mongoose.Types.ObjectId();

function getNested(obj, dotPath) {
    return String(dotPath).split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchesCondition(doc, query) {
    if (!query || typeof query !== 'object') return true;
    for (const [key, cond] of Object.entries(query)) {
        if (key === '$or') {
            if (!Array.isArray(cond) || !cond.some((sub) => matchesCondition(doc, sub))) return false;
            continue;
        }
        if (key === '$and') {
            if (!Array.isArray(cond) || !cond.every((sub) => matchesCondition(doc, sub))) return false;
            continue;
        }
        const val = getNested(doc, key);
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date)) {
            if ('$in' in cond) {
                const list = cond.$in.map(String);
                if (!list.includes(String(val))) return false;
                continue;
            }
            if ('$ne' in cond) {
                if (val === cond.$ne) return false;
                continue;
            }
        }
        if (String(val) !== String(cond)) return false;
    }
    return true;
}

function createMockModel(records) {
    return {
        findOne(query) {
            const match = records.find((r) => matchesCondition(r, query)) || null;
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(match ? { ...match } : null); },
                then(resolve, reject) { return Promise.resolve(match ? { ...match } : null).then(resolve, reject); },
            };
            return chain;
        },
        find(query) {
            const matches = records.filter((r) => matchesCondition(r, query)).map((r) => ({ ...r }));
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(matches); },
                then(resolve, reject) { return Promise.resolve(matches).then(resolve, reject); },
            };
            return chain;
        },
    };
}

describe('ABDM M2 (HIE-CM v3) Phase 1 Foundation', () => {
    const savedEnv = {};

    before(() => {
        installOutboundGuard();
    });

    after(() => {
        restoreOutboundGuard();
    });

    beforeEach(() => {
        savedEnv.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        savedEnv.ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS = process.env.ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS;
        savedEnv.JWT_SECRET = process.env.JWT_SECRET;
        savedEnv.ABDM_BLOCK_OUTBOUND = process.env.ABDM_BLOCK_OUTBOUND;
        process.env.ABDM_BLOCK_OUTBOUND = 'true';
    });

    afterEach(() => {
        for (const key of Object.keys(savedEnv)) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    it('Test 1: Outbound guard blocks real network calls & HipGatewayAdapter throws AbdmOutboundBlockedError without mock transport', async () => {
        assert.equal(process.env.ABDM_BLOCK_OUTBOUND, 'true');

        assert.throws(
            () => http.request('http://example.com/test'),
            (err) => err.code === 'OUTBOUND_GUARD_BLOCKED'
        );
        assert.throws(
            () => https.request('https://dev.abdm.gov.in/api/hiecm/v3/token/generate-token'),
            (err) => err.code === 'OUTBOUND_GUARD_BLOCKED'
        );
        await assert.rejects(
            () => global.fetch('https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions'),
            (err) => err.code === 'OUTBOUND_GUARD_BLOCKED'
        );

        let tokenFetched = false;
        const adapter = new HipGatewayAdapter({
            config: {
                gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
                xCmId: 'sbx',
                blockOutbound: true,
            },
            tokenProvider: async () => {
                tokenFetched = true;
                return 'should-not-be-called';
            },
        });

        await assert.rejects(
            () => adapter.generateLinkToken({
                hipId: 'HIP-SANDBOX-01',
                body: {
                    abhaNumber: '12345678901234',
                    abhaAddress: 'aarav.sharma@sbx',
                    name: 'Aarav Sharma',
                    gender: 'M',
                    yearOfBirth: 1990,
                },
            }),
            (err) => err instanceof AbdmOutboundBlockedError && err.status === 503 && err.code === 'ABDM_OUTBOUND_BLOCKED'
        );
        assert.equal(tokenFetched, false, 'Outbound guard must fail before requesting gateway token');

        await assert.rejects(
            () => adapter.pushEncryptedHealthInfo('https://hiu.example.org/data/push', { transactionId: 'txn-1' }),
            (err) => err instanceof AbdmOutboundBlockedError && err.status === 503 && err.code === 'ABDM_OUTBOUND_BLOCKED'
        );
    });

    it('Test 2: HipLinkToken 180-day TTL default, v2 HKDF+AES-256-GCM encryption, key rotation, strict key rejection, and patientModel validation', () => {
        const keyA = 'a'.repeat(40);
        const keyB = 'b'.repeat(64); // 64 hex chars (256-bit key)
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = keyA;
        delete process.env.ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS;

        const baseIssuedAt = new Date('2026-01-01T00:00:00.000Z');
        const tokenDoc = new HipLinkToken({
            hospitalId: oid(),
            hipId: 'HFR-001',
            patientId: oid(),
            patientModel: 'ClinicPatient',
            abhaAddress: 'meera.patel@sbx',
            issuedAt: baseIssuedAt,
        });

        assert.equal(tokenDoc.validateSync(), undefined);
        const expected180dMs = 180 * 24 * 60 * 60 * 1000;
        assert.equal(tokenDoc.expiresAt.getTime() - baseIssuedAt.getTime(), expected180dMs);

        // Encrypt & decrypt using v2 HKDF-SHA256 + AES-256-GCM
        tokenDoc.encryptLinkToken('secret-nha-link-token-value-123');
        assert.equal(tokenDoc.status, 'READY');
        assert.equal(tokenDoc.encryptionVersion, 'v2');
        assert.ok(tokenDoc.tokenEncrypted.startsWith('v2:'));
        assert.equal(tokenDoc.isUsable(), true);
        assert.equal(tokenDoc.decryptLinkToken(), 'secret-nha-link-token-value-123');

        // Key rotation support via ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = keyB;
        process.env.ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS = keyA;
        assert.equal(tokenDoc.decryptLinkToken(), 'secret-nha-link-token-value-123');

        // Reject missing or weak key or key matching JWT_SECRET
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = 'short-weak';
        assert.throws(() => tokenDoc.encryptLinkToken('another-token'), /ABDM_TOKEN_ENCRYPTION_KEY/);

        delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        assert.throws(() => tokenDoc.decryptLinkToken(), /ABDM_TOKEN_ENCRYPTION_KEY/);

        process.env.JWT_SECRET = 'z'.repeat(40);
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.JWT_SECRET;
        assert.throws(() => tokenDoc.encryptLinkToken('another-token'), /distinct from JWT_SECRET/);

        // Validates both 'User' and 'ClinicPatient' and rejects unknown patientModel
        const userDoc = new HipLinkToken({
            hospitalId: oid(),
            hipId: 'HFR-001',
            patientId: oid(),
            patientModel: 'User',
            abhaAddress: 'ravi@sbx',
        });
        assert.equal(userDoc.validateSync(), undefined);
        const badModelDoc = new HipLinkToken({
            hospitalId: oid(),
            hipId: 'HFR-001',
            patientId: oid(),
            patientModel: 'ExternalPatient',
            abhaAddress: 'ravi@sbx',
        });
        assert.ok(badModelDoc.validateSync().errors.patientModel);
    });

    it('Test 3: All 6 abdmHip Mongoose models validate good payloads and reject invalid hiType, sourceDb, consent status, or missing tenant fields', () => {
        const hospitalId = oid();
        const patientId = oid();

        const validDocs = [
            new HipLinkToken({ hospitalId, hipId: 'HFR-1', patientId, patientModel: 'User', abhaAddress: 'p@sbx' }),
            new HipCareContext({
                hospitalId,
                hipId: 'HFR-1',
                patientId,
                patientModel: 'User',
                patientReference: 'MRN-1001',
                referenceNumber: 'OPD-67890',
                display: 'OPD Visit - 08 Dec 2026',
                hiType: 'OPConsultation',
                sourceDb: 'master',
                sourceModel: 'Appointment',
                sourceRecordId: String(oid()),
                recordDate: new Date(),
            }),
            new HipDiscoverySession({
                hospitalId,
                hipId: 'HFR-1',
                transactionId: 'txn-disc-1',
                abhaAddress: 'p@sbx',
                matchedBy: ['MOBILE'],
            }),
            new HipConsentArtefact({
                hospitalId,
                hipId: 'HFR-1',
                consentId: 'consent-uuid-1',
                status: 'GRANTED',
                patientAbhaAddress: 'p@sbx',
                hiTypes: ['DiagnosticReport'],
            }),
            new HipDataTransferJob({
                hospitalId,
                hipId: 'HFR-1',
                transactionId: 'txn-df-1',
                consentId: 'consent-uuid-1',
                requestId: 'req-df-1',
                dataPushUrl: 'https://hiu.example.org/push',
            }),
            new HipSmsNotification({
                hospitalId,
                hipId: 'HFR-1',
                patientId,
                requestId: 'req-sms-1',
                phoneNoMasked: 'XXXXXX3210',
            }),
        ];

        for (const doc of validDocs) {
            assert.equal(doc.validateSync(), undefined, `Expected ${doc.constructor.modelName} to validate cleanly`);
        }

        const badHiType = new HipCareContext({
            hospitalId,
            hipId: 'HFR-1',
            patientId,
            patientReference: 'MRN-1001',
            referenceNumber: 'OPD-BAD',
            display: 'Invalid Type',
            hiType: 'DentalChart',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: '123',
            recordDate: new Date(),
        });
        assert.ok(badHiType.validateSync().errors.hiType);

        const badSourceDb = new HipCareContext({
            hospitalId,
            hipId: 'HFR-1',
            patientId,
            patientReference: 'MRN-1001',
            referenceNumber: 'OPD-BAD2',
            display: 'Invalid DB',
            hiType: 'Prescription',
            sourceDb: 'archive',
            sourceModel: 'Appointment',
            sourceRecordId: '123',
            recordDate: new Date(),
        });
        assert.ok(badSourceDb.validateSync().errors.sourceDb);

        const missingTenant = new HipCareContext({
            patientId,
            patientReference: 'MRN-1001',
            referenceNumber: 'OPD-NOTENANT',
            display: 'Missing Tenant',
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: '123',
            recordDate: new Date(),
        });
        const missingErrs = missingTenant.validateSync().errors;
        assert.ok(missingErrs.hospitalId);
        assert.ok(missingErrs.hipId);

        const badConsent = new HipConsentArtefact({
            hospitalId,
            hipId: 'HFR-1',
            consentId: 'c-bad',
            status: 'UNKNOWN',
            patientAbhaAddress: 'p@sbx',
        });
        assert.ok(badConsent.validateSync().errors.status);
    });

    it('Test 4: hipConstants contracts & HipGatewayAdapter with injected mock transport emit exact HIE-CM v3 paths and headers', async () => {
        const ts = hipConstants.formatAbdmTimestamp(new Date('2026-12-08T09:30:00.000Z'));
        assert.match(ts, hipConstants.ABDM_TIMESTAMP_REGEX);
        assert.equal(ts, '2026-12-08T09:30:00.000Z');

        // Singular hiType enforcement & count === careContexts.length
        assert.throws(
            () => hipConstants.validateCareContextGroup({
                hiTypes: ['OPConsultation'],
                careContexts: [{ referenceNumber: 'OPD-1', display: 'Visit 1' }],
                count: 1,
            }),
            /singular 'hiType'/
        );
        assert.throws(
            () => hipConstants.validateCareContextGroup({
                hiType: 'OPConsultation',
                careContexts: [{ referenceNumber: 'OPD-1', display: 'Visit 1' }],
                count: 2,
            }),
            /must equal careContexts\.length/
        );
        assert.equal(
            hipConstants.validateCareContextGroup({
                hiType: 'OPConsultation',
                careContexts: [{ referenceNumber: 'OPD-1', display: 'OPD Visit - 08 Dec 2026' }],
                count: 1,
            }),
            true
        );

        const sanitized = hipConstants.sanitizeCareContextDisplay('<b>OPD Visit</b> - 08 Dec 2026; Diagnosis: Sensitive Condition');
        assert.equal(sanitized, 'OPD Visit - 08 Dec 2026');
        assert.ok(hipConstants.sanitizeCareContextDisplay('x'.repeat(140)).length <= 100);

        const capturedCalls = [];
        const adapter = new HipGatewayAdapter({
            config: {
                gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
                xCmId: 'sbx',
                timeoutMs: 5000,
            },
            tokenProvider: async () => 'mock-gateway-jwt',
            httpClient: async (reqCfg) => {
                capturedCalls.push(reqCfg);
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });

        await adapter.generateLinkToken({
            hipId: 'HFR-TEST-01',
            requestId: '11111111-2222-4333-8444-555555555555',
            timestamp: ts,
            body: {
                abhaNumber: '12-3456-7890-1234',
                abhaAddress: 'patient@sbx',
                name: 'Patient One',
                gender: 'F',
                yearOfBirth: 1995,
            },
        });

        await adapter.linkCareContext({
            hipId: 'HFR-TEST-01',
            linkToken: 'user-link-token-xyz',
            body: {
                abhaNumber: '12345678901234',
                abhaAddress: 'patient@sbx',
                patient: [
                    {
                        referenceNumber: 'MRN-99',
                        display: 'Patient One',
                        hiType: 'OPConsultation',
                        count: 1,
                        careContexts: [{ referenceNumber: 'OPD-1', display: 'OPD Visit - 08 Dec 2026' }],
                    },
                ],
            },
        });

        await adapter.healthInfoNotify({
            hipId: 'HFR-TEST-01',
            body: {
                notification: {
                    consentId: 'consent-1',
                    transactionId: 'txn-1',
                    doneAt: ts,
                    notifier: { type: 'HIP', id: 'HFR-TEST-01' },
                    statusNotification: { sessionStatus: 'TRANSFERRED', hipId: 'HFR-TEST-01' },
                },
            },
        });

        await adapter.pushEncryptedHealthInfo('https://hiu.example.org/v3/push', {
            pageNumber: 1,
            pageCount: 1,
            transactionId: 'txn-1',
            entries: [],
        });

        assert.equal(capturedCalls.length, 4);

        const [genCall, linkCall, notifyCall, pushCall] = capturedCalls;
        assert.equal(genCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.GENERATE_LINK_TOKEN}`);
        assert.equal(genCall.headers.Authorization, 'Bearer mock-gateway-jwt');
        assert.equal(genCall.headers['X-CM-ID'], 'sbx');
        assert.equal(genCall.headers['X-HIP-ID'], 'HFR-TEST-01');
        assert.equal(genCall.headers['REQUEST-ID'], '11111111-2222-4333-8444-555555555555');
        assert.equal(genCall.headers.TIMESTAMP, ts);
        assert.equal(genCall.headers['Content-Type'], 'application/json');

        assert.equal(linkCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.LINK_CARE_CONTEXT}`);
        assert.equal(linkCall.headers['X-LINK-TOKEN'], 'user-link-token-xyz');
        assert.match(linkCall.headers['REQUEST-ID'], hipConstants.UUID_REGEX);
        assert.match(linkCall.headers.TIMESTAMP, hipConstants.ABDM_TIMESTAMP_REGEX);

        assert.equal(notifyCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.HEALTH_INFO_NOTIFY}`);
        assert.equal(pushCall.url, 'https://hiu.example.org/v3/push');
        assert.equal(pushCall.headers.Authorization, undefined);
    });

    it('Test 5: hipPatientResolver resolves User & ClinicPatient, enforces tenant isolation, and resolves Tenant DB + Master DB clinical sources', async () => {
        const hospA = oid();
        const hospB = oid();
        const userA1 = oid();
        const userA2 = oid();
        const clinicPatA1 = oid();
        const userB1 = oid();
        const admTenantId = oid();
        const admMasterId = oid();
        const labMasterId = oid();
        const apptMasterId = oid();

        const hospitals = [
            { _id: hospA, name: 'City Hospital', clinicType: 'hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-CITY' } },
            { _id: hospB, name: 'Other Hospital', clinicType: 'hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-OTHER' } },
        ];

        const users = [
            {
                _id: userA1,
                hospitalId: hospA,
                name: 'Ananya Rao',
                phone: '9876543210',
                gender: 'Female',
                dob: '1992-05-14',
                patientId: 'CTY-001',
                isActive: true,
                abdm: { abhaNumber: '11-2233-4455-6677', abhaAddress: 'ananya.rao@sbx', isVerified: true },
            },
            {
                _id: userA2,
                hospitalId: hospA,
                name: 'Rohan Verma',
                phone: '9123456789',
                gender: 'Male',
                dob: '1988-02-10',
                uhid: 'UHID-A2',
                isActive: true,
                abdm: { isVerified: false },
            },
            {
                _id: userB1,
                hospitalId: hospB,
                name: 'Ananya Rao',
                phone: '9876543210',
                gender: 'Female',
                dob: '1992-05-14',
                patientId: 'OTH-001',
                isActive: true,
                abdm: { abhaNumber: '11-2233-4455-6677', abhaAddress: 'ananya.rao@sbx', isVerified: true },
            },
        ];

        const clinicPatients = [
            {
                _id: clinicPatA1,
                clinicId: hospA,
                name: 'Kavita Nair',
                phone: '9988776655',
                gender: 'Female',
                age: 30,
                patientUid: 'CLN-009',
                isActive: true,
                abdm: { abhaAddress: 'kavita.nair@sbx', isVerified: true },
            },
        ];

        const tenantAdmissions = [
            {
                _id: admTenantId,
                hospitalId: hospA,
                patientId: userA1,
                ipdNumber: 'IPD-2026-01',
                dischargeSummary: { status: 'FINALIZED', diagnosis: 'Recovered' },
            },
        ];

        const masterAdmissions = [
            {
                _id: admMasterId,
                hospitalId: hospA,
                patientId: userA1,
                ipdNumber: 'IPD-MASTER-FALLBACK',
                dischargeSummary: { status: 'FINALIZED', diagnosis: 'Stable' },
            },
        ];

        const masterLabReports = [
            {
                _id: labMasterId,
                hospitalId: hospA,
                userId: userA1,
                patientId: 'CTY-001',
                reportNumber: 'REP-CTY-001',
                reportStatus: 'RELEASED',
            },
        ];

        const masterAppointments = [
            {
                _id: apptMasterId,
                hospitalId: hospA,
                clinicPatientId: clinicPatA1,
                diagnosis: 'Seasonal Flu',
                status: 'completed',
            },
        ];

        const resolver = createPatientResolver({
            models: {
                Hospital: createMockModel(hospitals),
                User: createMockModel(users),
                ClinicPatient: createMockModel(clinicPatients),
                Admission: createMockModel(masterAdmissions),
                LabReport: createMockModel(masterLabReports),
                Appointment: createMockModel(masterAppointments),
            },
            getTenantConnection: async (hid) => (String(hid) === String(hospA) ? { dbName: `hms_hospital_${hid}` } : null),
            getTenantModels: () => ({
                Admission: createMockModel(tenantAdmissions),
            }),
        });

        // Hospital lookup by HIP ID
        const resolvedHosp = await resolver.resolveActiveHospitalByHipId('HFR-CITY');
        assert.equal(String(resolvedHosp._id), String(hospA));

        // Direct User & ClinicPatient lookup with tenant boundary check
        const resolvedUser = await resolver.resolvePatientById({ hospitalId: hospA, patientId: userA1, patientModel: 'User' });
        assert.equal(resolvedUser.patientReference, 'CTY-001');
        assert.equal(resolvedUser.abhaAddress, 'ananya.rao@sbx');

        const resolvedCp = await resolver.resolvePatientById({ hospitalId: hospA, patientId: clinicPatA1, patientModel: 'ClinicPatient' });
        assert.equal(resolvedCp.patientReference, 'CLN-009');
        assert.equal(resolvedCp.patientModel, 'ClinicPatient');

        // Cross-tenant isolation: hospA patient cannot be resolved under hospB
        const crossTenantUser = await resolver.resolvePatientById({ hospitalId: hospB, patientId: userA1, patientModel: 'User' });
        assert.equal(crossTenantUser, null);

        // Discovery priority order: ABHA_ADDRESS -> ABHA_NUMBER -> MOBILE -> MR
        const discByAbha = await resolver.discoverMatchingPatient({
            hospitalId: hospA,
            abhaAddress: 'ANANYA.RAO@SBX',
        });
        assert.deepEqual(discByAbha.matchedBy, ['ABHA_ADDRESS']);
        assert.equal(discByAbha.patient.patientId, String(userA1));

        const discByAbhaNum = await resolver.discoverMatchingPatient({
            hospitalId: hospA,
            verifiedIdentifiers: [{ type: 'ABHA_NUMBER', value: '11223344556677' }],
        });
        assert.deepEqual(discByAbhaNum.matchedBy, ['ABHA_NUMBER']);

        const discByMobile = await resolver.discoverMatchingPatient({
            hospitalId: hospA,
            verifiedIdentifiers: [{ type: 'MOBILE', value: '+919988776655' }],
            name: 'Kavita Nair',
            gender: 'F',
        });
        assert.deepEqual(discByMobile.matchedBy, ['MOBILE']);
        assert.equal(discByMobile.patient.patientModel, 'ClinicPatient');

        const discByMr = await resolver.discoverMatchingPatient({
            hospitalId: hospA,
            unverifiedIdentifiers: [{ type: 'MR', value: 'UHID-A2' }],
            name: 'Rohan Verma',
            gender: 'M',
            yearOfBirth: 1988,
        });
        assert.deepEqual(discByMr.matchedBy, ['MR']);
        assert.equal(discByMr.patient.patientId, String(userA2));

        // Clinical source resolution: Tenant DB Admission, fallback to Master DB, and Master DB LabReport/Appointment
        const tenantAdm = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospA,
            sourceDb: 'tenant',
            sourceModel: 'Admission',
            sourceRecordId: String(admTenantId),
            patientId: userA1,
            patientModel: 'User',
        });
        assert.equal(tenantAdm._resolvedFrom, 'tenant');
        assert.equal(tenantAdm.ipdNumber, 'IPD-2026-01');

        const fallbackMasterAdm = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospA,
            sourceDb: 'tenant',
            sourceModel: 'Admission',
            sourceRecordId: String(admMasterId),
            patientId: userA1,
            patientModel: 'User',
        });
        assert.equal(fallbackMasterAdm._resolvedFrom, 'master');
        assert.equal(fallbackMasterAdm.ipdNumber, 'IPD-MASTER-FALLBACK');

        const masterLab = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospA,
            sourceDb: 'master',
            sourceModel: 'LabReport',
            sourceRecordId: String(labMasterId),
            patientId: userA1,
            patientModel: 'User',
        });
        assert.equal(masterLab._resolvedFrom, 'master');
        assert.equal(masterLab.reportNumber, 'REP-CTY-001');

        const masterClinicAppt = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospA,
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: String(apptMasterId),
            patientId: clinicPatA1,
            patientModel: 'ClinicPatient',
        });
        assert.equal(masterClinicAppt._resolvedFrom, 'master');
        assert.equal(masterClinicAppt.diagnosis, 'Seasonal Flu');

        // Cross-tenant clinical record lookup must return null
        const crossTenantLab = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospB,
            sourceDb: 'master',
            sourceModel: 'LabReport',
            sourceRecordId: String(labMasterId),
            patientId: userB1,
            patientModel: 'User',
        });
        assert.equal(crossTenantLab, null);
    });
});
