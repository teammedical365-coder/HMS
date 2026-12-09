'use strict';
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

installOutboundGuard();

const {
    HipCareContext,
    HipConsentArtefact,
    HipDataTransferJob,
} = require('../../src/models/abdmHip');

const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const hipCrypto = require('../../src/modules/abdmHip/hipCrypto.service');
const hipFhirBuilder = require('../../src/modules/abdmHip/hipFhirBuilder.service');
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const { createPatientResolver } = require('../../src/modules/abdmHip/hipPatientResolver.service');
const { createHipConsentService } = require('../../src/modules/abdmHip/hipConsent.service');
const { createHipDataFlowService } = require('../../src/modules/abdmHip/hipDataFlow.service');
const {
    createHipCallbackDispatcher,
    isM2HipCallbackPath,
} = require('../../src/modules/abdmHip/hipCallback.dispatcher');
const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');

const oid = () => new mongoose.Types.ObjectId();

function getNested(obj, dotPath) {
    return String(dotPath).split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setNested(obj, dotPath, value) {
    const parts = String(dotPath).split('.');
    let curr = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        if (!curr[key] || typeof curr[key] !== 'object') curr[key] = {};
        curr = curr[key];
    }
    curr[parts[parts.length - 1]] = value;
}

function matchesQuery(doc, query) {
    if (!query || typeof query !== 'object') return true;
    const raw = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
    for (const [key, cond] of Object.entries(query)) {
        if (key === '$or') {
            if (!Array.isArray(cond) || !cond.some((sub) => matchesQuery(raw, sub))) return false;
            continue;
        }
        if (key === '$and') {
            if (!Array.isArray(cond) || !cond.every((sub) => matchesQuery(raw, sub))) return false;
            continue;
        }
        const val = getNested(raw, key);
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date)) {
            if ('$in' in cond) {
                const list = cond.$in.map(String);
                if (!list.includes(String(val))) return false;
                continue;
            }
            if ('$ne' in cond) {
                if (String(val) === String(cond.$ne)) return false;
                continue;
            }
        }
        if (String(val) !== String(cond)) return false;
    }
    return true;
}

function createInMemoryMongooseModel(RealModel) {
    const store = [];

    function attachSave(doc) {
        doc.save = async function () {
            const err = doc.validateSync();
            if (err) throw err;
            const idx = store.findIndex((item) => String(item._id) === String(doc._id));
            if (idx === -1) store.push(doc);
            else store[idx] = doc;
            return doc;
        };
        return doc;
    }

    return {
        _store: store,
        async create(data) {
            const doc = attachSave(new RealModel(data));
            const err = doc.validateSync();
            if (err) throw err;
            store.push(doc);
            return doc;
        },
        findOne(query) {
            let leanFlag = false;
            const chain = {
                select() { return chain; },
                sort() { return chain; },
                lean() { leanFlag = true; return chain; },
                async then(resolve, reject) {
                    try {
                        const hit = store.find((d) => matchesQuery(d, query)) || null;
                        if (!hit) return resolve(null);
                        return resolve(leanFlag ? hit.toObject() : hit);
                    } catch (e) {
                        return reject(e);
                    }
                },
            };
            return chain;
        },
        find(query) {
            let leanFlag = false;
            const chain = {
                select() { return chain; },
                sort() { return chain; },
                skip() { return chain; },
                limit() { return chain; },
                lean() { leanFlag = true; return chain; },
                async then(resolve, reject) {
                    try {
                        const hits = store.filter((d) => matchesQuery(d, query));
                        return resolve(leanFlag ? hits.map((m) => m.toObject()) : hits);
                    } catch (e) {
                        return reject(e);
                    }
                },
            };
            return chain;
        },
        async findOneAndUpdate(query, update, opts = {}) {
            let doc = store.find((d) => matchesQuery(d, query)) || null;
            if (!doc && opts.upsert) {
                const initData = { ...query, ...(update && update.$set ? update.$set : {}) };
                doc = attachSave(new RealModel(initData));
                const err = doc.validateSync();
                if (err) throw err;
                store.push(doc);
                return doc;
            }
            if (!doc) return null;
            if (update && update.$set) {
                for (const [k, v] of Object.entries(update.$set)) {
                    setNested(doc, k, v);
                }
            }
            const err = doc.validateSync();
            if (err) throw err;
            return doc;
        },
    };
}

function createPlainReadModel(records) {
    return {
        findOne(query) {
            const hit = records.find((r) => matchesQuery(r, query)) || null;
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(hit ? { ...hit } : null); },
                then(resolve, reject) { return Promise.resolve(hit ? { ...hit } : null).then(resolve, reject); },
            };
            return chain;
        },
        find(query) {
            const hits = records.filter((r) => matchesQuery(r, query)).map((r) => ({ ...r }));
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(hits); },
                then(resolve, reject) { return Promise.resolve(hits).then(resolve, reject); },
            };
            return chain;
        },
    };
}

describe('ABDM M2 (HIE-CM v3) Phase 3 Consent, FHIR R4, Fidelius & HI Data Flow', () => {
    const savedBlockFlag = process.env.ABDM_BLOCK_OUTBOUND;

    before(() => {
        installOutboundGuard();
    });

    after(() => {
        restoreOutboundGuard();
    });

    beforeEach(() => {
        process.env.ABDM_BLOCK_OUTBOUND = 'true';
    });

    afterEach(() => {
        if (savedBlockFlag === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = savedBlockFlag;
    });

    it('Test 1: Fidelius Curve25519 Short Weierstrass math, X.509 SPKI DER codec, 20B/12B XOR split & AES-256-GCM round-trip + tamper checks', () => {
        // 1. Curve equation on G and rejection of tampered off-curve points
        assert.equal(hipCrypto.verifyCurveEquation(hipCrypto.GX, hipCrypto.GY), true);
        assert.equal(hipCrypto.verifyCurveEquation(hipCrypto.GX, hipCrypto.GY + 1n), false);
        assert.throws(() => hipCrypto.scalarMul(7n, { x: hipCrypto.GX, y: hipCrypto.GY + 1n }), /does not lie on Curve25519/);

        // 2. SPKI DER encode -> decode round-trip + raw 65B point decode + off-curve SPKI tamper rejection
        const hipKeys = hipCrypto.generateKeyMaterial();
        const hiuKeys = hipCrypto.generateKeyMaterial();

        const decodedSpki = hipCrypto.decodePublicKey(hipKeys.publicKeyBase64);
        assert.equal(hipCrypto.verifyCurveEquation(decodedSpki.x, decodedSpki.y), true);

        const raw65 = Buffer.concat([
            Buffer.from([0x04]),
            Buffer.from(decodedSpki.x.toString(16).padStart(64, '0'), 'hex'),
            Buffer.from(decodedSpki.y.toString(16).padStart(64, '0'), 'hex'),
        ]).toString('base64');
        const decodedRaw = hipCrypto.decodePublicKey(raw65);
        assert.equal(decodedRaw.x, decodedSpki.x);
        assert.equal(decodedRaw.y, decodedSpki.y);

        // Tamper Y-coordinate inside raw 65B point -> fails on-curve check
        const rawBuf = Buffer.from(raw65, 'base64');
        rawBuf[64] ^= 0x01;
        assert.throws(() => hipCrypto.decodePublicKey(rawBuf.toString('base64')), /on-curve equation check/);

        // 3. Verify symmetric ECDH shared secret + 20-byte salt / 12-byte IV + empty HKDF info
        const senderKdf = hipCrypto.deriveSessionKeyAndIv({
            privateKeyHex: hipKeys.privateKeyHex,
            peerPublicKeyBase64: hiuKeys.publicKeyBase64,
            senderNonceBase64: hipKeys.nonceBase64,
            receiverNonceBase64: hiuKeys.nonceBase64,
        });
        const receiverKdf = hipCrypto.deriveSessionKeyAndIv({
            privateKeyHex: hiuKeys.privateKeyHex,
            peerPublicKeyBase64: hipKeys.publicKeyBase64,
            senderNonceBase64: hipKeys.nonceBase64,
            receiverNonceBase64: hiuKeys.nonceBase64,
        });
        assert.equal(senderKdf.salt.length, 20);
        assert.equal(senderKdf.iv.length, 12);
        assert.equal(senderKdf.aesKey.length, 32);
        assert.deepEqual(senderKdf.sharedSecret, receiverKdf.sharedSecret);
        assert.deepEqual(senderKdf.aesKey, receiverKdf.aesKey);
        assert.deepEqual(senderKdf.iv, receiverKdf.iv);

        // Manually verify empty HKDF info matches Node hkdfSync
        const manualAesKey = Buffer.from(crypto.hkdfSync('sha256', senderKdf.sharedSecret, senderKdf.salt, Buffer.alloc(0), 32));
        assert.deepEqual(senderKdf.aesKey, manualAesKey);

        // 4. Encrypt & decrypt a full FHIR Bundle JSON
        const sampleBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'WellnessRecord',
            hospital: { _id: oid(), name: 'Apollo Wellness', abdm: { hipId: 'HFR-001' } },
            patient: { patientId: 'P1', patientReference: 'MRN-1', name: 'Riya Sen', gender: 'F', dob: '1994-03-11' },
            sourceRecord: { vitals: { bp: '118/78', pulse: '72', spo2: '99' } },
            careContext: { referenceNumber: 'CC-WEL-1', display: 'Wellness Vitals', recordDate: new Date() },
        });
        const plaintextJson = JSON.stringify(sampleBundle);

        const encrypted = hipCrypto.encryptFhirPayload({
            plaintext: plaintextJson,
            senderPrivateKeyHex: hipKeys.privateKeyHex,
            senderNonceBase64: hipKeys.nonceBase64,
            receiverPublicKeyBase64: hiuKeys.publicKeyBase64,
            receiverNonceBase64: hiuKeys.nonceBase64,
        });
        assert.match(encrypted.checksum, /^[0-9a-f]{64}$/);

        const decrypted = hipCrypto.decryptFhirPayload({
            encryptedBase64: encrypted.encryptedBase64,
            receiverPrivateKeyHex: hiuKeys.privateKeyHex,
            receiverNonceBase64: hiuKeys.nonceBase64,
            senderPublicKeyBase64: hipKeys.publicKeyBase64,
            senderNonceBase64: hipKeys.nonceBase64,
        });
        assert.equal(decrypted, plaintextJson);

        // 5. GCM auth tag failure when 1 byte of ciphertext OR nonce is tampered
        const tamperedBuf = Buffer.from(encrypted.encryptedBase64, 'base64');
        tamperedBuf[0] ^= 0xff;
        assert.throws(
            () => hipCrypto.decryptFhirPayload({
                encryptedBase64: tamperedBuf.toString('base64'),
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: hiuKeys.nonceBase64,
                senderPublicKeyBase64: hipKeys.publicKeyBase64,
                senderNonceBase64: hipKeys.nonceBase64,
            })
        );

        const wrongNonceBuf = Buffer.from(hiuKeys.nonceBase64, 'base64');
        wrongNonceBuf[31] ^= 0x01;
        assert.throws(
            () => hipCrypto.decryptFhirPayload({
                encryptedBase64: encrypted.encryptedBase64,
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: wrongNonceBuf.toString('base64'),
                senderPublicKeyBase64: hipKeys.publicKeyBase64,
                senderNonceBase64: hipKeys.nonceBase64,
            })
        );
    });

    it('Test 2: Consent Notification (single ack, REVOKED/EXPIRED blocking, refuse wider dateRange without trimming, keyMaterial validation)', async () => {
        const hospA = oid();
        const consentModels = {
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
        };
        const patientResolver = createPatientResolver({
            models: {
                Hospital: createPlainReadModel([
                    { _id: hospA, name: 'Test Hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-CONSENT-01' } },
                ]),
            },
        });
        const captured = [];
        const gateway = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'jwt-consent',
            httpClient: async (cfg) => { captured.push(cfg); return { status: 202, data: {} }; },
        });
        const consentService = createHipConsentService({ models: consentModels, gateway, patientResolver });

        const hiuKeys = hipCrypto.generateKeyMaterial({ expiryMs: 15 * 24 * 60 * 60 * 1000 });
        const consentFrom = '2026-12-01T00:00:00.000Z';
        const consentTo = '2026-12-10T23:59:59.000Z';

        // 1. GRANTED notification -> single acknowledgement object & stored fields
        const notifyRes = await consentService.handleConsentNotify({
            hospitalId: hospA,
            hipId: 'HFR-CONSENT-01',
            requestId: '11111111-1111-4111-8111-111111111111',
            payload: {
                notification: {
                    status: 'GRANTED',
                    consentId: 'consent-artefact-1',
                    consentDetail: {
                        consentId: 'consent-artefact-1',
                        patient: { id: 'patient@sbx' },
                        hiTypes: ['DiagnosticReport', 'DischargeSummary'],
                        careContexts: [
                            { patientReference: 'MRN-1', careContextReference: 'CC-LAB-1' },
                            { patientReference: 'MRN-1', careContextReference: 'CC-DS-1' },
                        ],
                        permission: {
                            accessMode: 'VIEW',
                            dateRange: { from: consentFrom, to: consentTo },
                            dataEraseAt: '2026-12-30T00:00:00.000Z',
                            frequency: { unit: 'HOUR', value: 1, repeats: 0 },
                        },
                        purpose: { text: 'Care Management', code: 'CAREMGT' },
                        hiu: { id: 'HIU-01', name: 'Viewer HIU' },
                        hip: { id: 'HFR-CONSENT-01', name: 'Test Hospital' },
                    },
                },
            },
        });
        assert.equal(notifyRes.handled, true);
        assert.equal(notifyRes.status, 'GRANTED');
        assert.equal(captured.length, 1);
        assert.equal(Array.isArray(captured[0].data.acknowledgement), false);
        assert.deepEqual(captured[0].data.acknowledgement, { status: 'OK', consentId: 'consent-artefact-1' });

        // 2. Valid window passes
        const validCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: '2026-12-02T00:00:00.000Z', to: '2026-12-09T00:00:00.000Z' },
            keyMaterial: hiuKeys.keyMaterial,
            now: new Date('2026-12-11T00:00:00.000Z'),
        });
        assert.equal(validCheck.valid, true);

        // 3. CRITICAL: 1 day BEFORE consentFrom OR 1 day AFTER consentTo -> REFUSED ABDM-1063
        const tooEarlyCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: '2026-11-30T00:00:00.000Z', to: '2026-12-05T00:00:00.000Z' },
            keyMaterial: hiuKeys.keyMaterial,
            now: new Date('2026-12-11T00:00:00.000Z'),
        });
        assert.equal(tooEarlyCheck.valid, false);
        assert.equal(tooEarlyCheck.code, 'ABDM-1063');

        const tooLateCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: '2026-12-05T00:00:00.000Z', to: '2026-12-11T23:59:59.000Z' },
            keyMaterial: hiuKeys.keyMaterial,
            now: new Date('2026-12-11T00:00:00.000Z'),
        });
        assert.equal(tooLateCheck.valid, false);
        assert.equal(tooLateCheck.code, 'ABDM-1063');

        // 4. Expired keyMaterial rejected with ABDM-1112
        const badKeyCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: consentFrom, to: consentTo },
            keyMaterial: { ...hiuKeys.keyMaterial, dhPublicKey: { ...hiuKeys.keyMaterial.dhPublicKey, expiry: '2026-12-01T00:00:00.000Z' } },
            now: new Date('2026-12-11T00:00:00.000Z'),
        });
        assert.equal(badKeyCheck.valid, false);
        assert.equal(badKeyCheck.code, 'ABDM-1112');

        // 5. Past dataEraseAt -> auto-marks EXPIRED & refuses with ABDM-1062
        const erasedCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: consentFrom, to: consentTo },
            keyMaterial: hiuKeys.keyMaterial,
            now: new Date('2027-01-02T00:00:00.000Z'),
        });
        assert.equal(erasedCheck.valid, false);
        assert.equal(erasedCheck.code, 'ABDM-1062');
        const autoExpired = await consentModels.HipConsentArtefact.findOne({ hospitalId: hospA, consentId: 'consent-artefact-1' });
        assert.equal(autoExpired.status, 'EXPIRED');

        // 6. REVOKED notification retains record & refuses subsequent requests with ABDM-1062
        await consentService.handleConsentNotify({
            hospitalId: hospA,
            hipId: 'HFR-CONSENT-01',
            requestId: '22222222-2222-4222-8222-222222222222',
            payload: { notification: { status: 'REVOKED', consentId: 'consent-artefact-1' } },
        });
        const revokedDoc = await consentModels.HipConsentArtefact.findOne({ hospitalId: hospA, consentId: 'consent-artefact-1' });
        assert.equal(revokedDoc.status, 'REVOKED');
        assert.ok(revokedDoc.revokedAt);

        const revokedCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'consent-artefact-1',
            requestedDateRange: { from: consentFrom, to: consentTo },
            keyMaterial: hiuKeys.keyMaterial,
            now: new Date('2026-12-11T00:00:00.000Z'),
        });
        assert.equal(revokedCheck.valid, false);
        assert.equal(revokedCheck.code, 'ABDM-1062');
    });

    it('Test 3: NRCeS FHIR R4 Builders generate valid Bundles for ALL 8 official HI Types & validateFhirBundle rejects broken bundles', () => {
        const hospital = {
            _id: oid(),
            name: 'Medical365 Multi-Specialty',
            phone: '9800000000',
            email: 'care@medical365.in',
            city: 'Bengaluru',
            abdm: { hipId: 'HFR-BLR-01' },
        };
        const patient = {
            patientId: oid(),
            patientReference: 'BLR-901',
            name: 'Priya Menon',
            gender: 'F',
            dob: '1991-07-22',
            phone: '9876543210',
            abhaNumber: '12-3456-7890-1234',
            abhaAddress: 'priya.menon@sbx',
        };
        const practitioner = { name: 'Dr. Arjun Kulkarni', hprId: 'HPR-10023' };

        const fixturesByHiType = {
            OPConsultation: {
                symptoms: 'Fever, body ache',
                diagnosis: 'Viral Pyrexia',
                doctorNotes: 'Hydration & rest for 3 days',
                vitals: { bp: '120/80', pulse: '84', temperature: '100.4', spo2: '98' },
                pharmacy: [{ medicineName: 'Paracetamol 650mg', dosage: '1 tab', frequency: 'TID', duration: '3 days' }],
            },
            Prescription: {
                pharmacy: [
                    { medicineName: 'Amoxicillin 500mg', dosage: '1 cap', frequency: 'BID', duration: '5 days', instructions: 'After food' },
                ],
                prescription: 'https://cdn.example.org/rx-1.pdf',
            },
            DiagnosticReport: {
                reportNumber: 'REP-BLR-001',
                department: 'Hematology',
                overallInterpretation: 'Mild anemia',
                tests: [{
                    testName: 'Complete Blood Count',
                    testCode: 'CBC',
                    department: 'Hematology',
                    parameters: [{ parameterName: 'Hemoglobin', parameterCode: 'HB', numericValue: 10.8, unit: 'g/dL', referenceRangeText: '12.0 - 15.5', abnormalFlag: 'LOW' }],
                }],
            },
            DischargeSummary: {
                ipdNumber: 'IPD-2026-88',
                admissionDate: '2026-12-01T08:00:00.000Z',
                dischargeDate: '2026-12-05T14:00:00.000Z',
                dischargeSummary: {
                    diagnosis: 'Acute Appendicitis (post-op)',
                    admissionReason: 'RIF pain',
                    hospitalCourse: 'Laparoscopic appendectomy performed smoothly',
                    conditionAtDischarge: 'STABLE',
                    dischargeMedications: [{ medicineName: 'Cefixime 200mg', dosage: '1 tab', frequency: 'BD', duration: '5 days' }],
                    followUpInstructions: 'Review in Surgery OPD after 7 days',
                },
            },
            HealthDocumentRecord: {
                fileName: 'MRI_Brain_Scan.pdf',
                mimeType: 'application/pdf',
                url: 'https://cdn.example.org/mri.pdf',
                extractedText: 'Normal brain study',
            },
            WellnessRecord: {
                vitals: { height: '165', weight: '62', bmi: '22.8', systolicBP: 118, diastolicBP: 76, pulse: '72', spo2: '99' },
            },
            ImmunizationRecord: {
                vaccines: [{ vaccineName: 'Hepatitis B Booster', occurrenceDateTime: '2026-12-08T09:00:00.000Z', lotNumber: 'HB-991' }],
            },
            Invoice: {
                serviceName: 'OPD Specialist Consultation',
                totalAmount: 850,
                lineItems: [
                    { name: 'Consultation Fee', amount: 600 },
                    { name: 'ECG Strip', amount: 250 },
                ],
            },
        };

        for (const hiType of hipConstants.HI_TYPES) {
            const bundle = hipFhirBuilder.buildFhirBundle({
                hiType,
                hospital,
                patient,
                practitioner,
                sourceRecord: fixturesByHiType[hiType],
                careContext: { referenceNumber: `CC-${hiType}-1`, display: `${hiType} Record`, recordDate: new Date('2026-12-08T10:00:00.000Z') },
            });

            assert.equal(bundle.resourceType, 'Bundle');
            assert.equal(bundle.type, 'document');
            assert.equal(bundle.entry[0].resource.resourceType, 'Composition');
            assert.equal(hipFhirBuilder.validateFhirBundle(bundle, hiType), true);
        }

        // Verify DischargeSummary Encounter is IMP
        const dsBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'DischargeSummary',
            hospital,
            patient,
            practitioner,
            sourceRecord: fixturesByHiType.DischargeSummary,
            careContext: { referenceNumber: 'CC-DS-1', display: 'IPD Discharge' },
        });
        const dsEncounter = dsBundle.entry.find((e) => e.resource.resourceType === 'Encounter').resource;
        assert.equal(dsEncounter.class.code, 'IMP');

        // Broken bundle: wrong entry[0] (missing Composition)
        const noComp = { ...dsBundle, entry: dsBundle.entry.slice(1) };
        assert.throws(() => hipFhirBuilder.validateFhirBundle(noComp), hipFhirBuilder.FhirValidationError);

        // Broken bundle: dangling urn:uuid reference inside section
        const dangling = JSON.parse(JSON.stringify(dsBundle));
        dangling.entry[0].resource.section[0].entry[0].reference = 'urn:uuid:00000000-0000-0000-0000-000000000000';
        assert.throws(() => hipFhirBuilder.validateFhirBundle(dangling), hipFhirBuilder.FhirValidationError);
    });

    it('Test 4: End-to-End Journey 3 HI Data Transfer across Master DB LabReport + Tenant DB Admission, Fidelius decryption & transfer notify', async () => {
        const hospA = oid();
        const patientA = oid();
        const labRecordId = oid();
        const admRecordId = oid();

        const models = {
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
        };

        // Pre-seed two LINKED care contexts: 1 Master LabReport + 1 Tenant Admission DischargeSummary
        await models.HipCareContext.create({
            hospitalId: hospA,
            hipId: 'HFR-M2-01',
            patientId: patientA,
            patientModel: 'User',
            patientReference: 'MRN-555',
            referenceNumber: `CC-LAB-${labRecordId}`,
            display: 'CBC Diagnostic Report',
            hiType: 'DiagnosticReport',
            sourceDb: 'master',
            sourceModel: 'LabReport',
            sourceRecordId: String(labRecordId),
            recordDate: new Date('2026-12-03T10:00:00.000Z'),
            linkStatus: 'LINKED',
            linkMethod: 'HIP_INITIATED',
            abhaAddress: 'vikas.k@sbx',
        });

        await models.HipCareContext.create({
            hospitalId: hospA,
            hipId: 'HFR-M2-01',
            patientId: patientA,
            patientModel: 'User',
            patientReference: 'MRN-555',
            referenceNumber: `CC-DS-${admRecordId}`,
            display: 'IPD Discharge Summary',
            hiType: 'DischargeSummary',
            sourceDb: 'tenant',
            sourceModel: 'Admission',
            sourceRecordId: String(admRecordId),
            recordDate: new Date('2026-12-05T16:00:00.000Z'),
            linkStatus: 'LINKED',
            linkMethod: 'HIP_INITIATED',
            abhaAddress: 'vikas.k@sbx',
        });

        const patientResolver = createPatientResolver({
            models: {
                Hospital: createPlainReadModel([
                    { _id: hospA, name: 'Lotus Hospital', phone: '9888877777', email: 'care@lotus.in', isActive: true, abdm: { enabled: true, hipId: 'HFR-M2-01' } },
                ]),
                User: createPlainReadModel([
                    { _id: patientA, hospitalId: hospA, name: 'Vikas Khanna', phone: '9876543210', gender: 'Male', dob: '1989-01-15', patientId: 'MRN-555', isActive: true, abdm: { abhaNumber: '12-3456-7890-1234', abhaAddress: 'vikas.k@sbx', isVerified: true } },
                ]),
                LabReport: createPlainReadModel([
                    {
                        _id: labRecordId,
                        hospitalId: hospA,
                        userId: patientA,
                        reportNumber: 'REP-LOT-2026-01',
                        department: 'Pathology',
                        overallInterpretation: 'All parameters within reference range',
                        releasedAt: new Date('2026-12-03T11:00:00.000Z'),
                        tests: [{
                            testName: 'Blood Glucose Fasting',
                            testCode: 'FBS',
                            parameters: [{ parameterName: 'Glucose Fasting', numericValue: 92, unit: 'mg/dL', referenceRangeText: '70 - 100', abnormalFlag: 'NORMAL' }],
                        }],
                    },
                ]),
            },
            getTenantConnection: async (hid) => (String(hid) === String(hospA) ? { dbName: `hms_hospital_${hid}` } : null),
            getTenantModels: () => ({
                Admission: createPlainReadModel([
                    {
                        _id: admRecordId,
                        hospitalId: hospA,
                        patientId: patientA,
                        ipdNumber: 'IPD-9901',
                        admissionDate: new Date('2026-12-02T09:00:00.000Z'),
                        dischargeDate: new Date('2026-12-05T16:00:00.000Z'),
                        dischargeSummary: {
                            status: 'FINALIZED',
                            diagnosis: 'Dengue Fever - Recovered',
                            admissionReason: 'High fever & thrombocytopenia',
                            hospitalCourse: 'Managed with IV fluids & platelet monitoring',
                            conditionAtDischarge: 'RECOVERED',
                            dischargeMedications: [{ medicineName: 'Paracetamol 500mg', dosage: '500 mg', frequency: 'SOS', duration: '3 days' }],
                            followUpInstructions: 'Repeat CBC after 5 days',
                        },
                    },
                ]),
            }),
        });

        const gatewayCalls = [];
        const gateway = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'mock-gateway-token',
            httpClient: async (cfg) => {
                gatewayCalls.push(cfg);
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });

        const consentService = createHipConsentService({ models, gateway, patientResolver });
        const dataFlowService = createHipDataFlowService({
            models,
            gateway,
            patientResolver,
            consentService,
            fhirBuilder: hipFhirBuilder,
            cryptoService: hipCrypto,
            config: { dataPushEnabled: true },
        });

        // 1. Grant consent via handleConsentNotify
        await consentService.handleConsentNotify({
            hospitalId: hospA,
            hipId: 'HFR-M2-01',
            requestId: 'aaaa1111-1111-4111-8111-111111111111',
            payload: {
                notification: {
                    status: 'GRANTED',
                    consentId: 'consent-m2-flow',
                    consentDetail: {
                        consentId: 'consent-m2-flow',
                        patient: { id: 'vikas.k@sbx' },
                        hiTypes: ['DiagnosticReport', 'DischargeSummary'],
                        careContexts: [
                            { patientReference: 'MRN-555', careContextReference: `CC-LAB-${labRecordId}` },
                            { patientReference: 'MRN-555', careContextReference: `CC-DS-${admRecordId}` },
                        ],
                        permission: {
                            accessMode: 'VIEW',
                            dateRange: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-10T23:59:59.000Z' },
                            dataEraseAt: '2027-01-30T00:00:00.000Z',
                        },
                    },
                },
            },
        });

        // 2. Receive HIU data request with TOP-LEVEL transactionId + fresh HIU Curve25519 keys
        const hiuKeys = hipCrypto.generateKeyMaterial({ expiryMs: 15 * 24 * 60 * 60 * 1000 });
        const txId = 'hi-txn-2026-0001';

        const flowRes = await dataFlowService.handleHealthInfoRequest({
            hospitalId: hospA,
            hipId: 'HFR-M2-01',
            requestId: 'bbbb2222-2222-4222-8222-222222222222',
            payload: {
                transactionId: txId,
                hiRequest: {
                    consent: { id: 'consent-m2-flow' },
                    dateRange: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-10T23:59:59.000Z' },
                    dataPushUrl: 'https://hiu.hospitalviewer.org/api/v3/health-information/transfer',
                    keyMaterial: hiuKeys.keyMaterial,
                },
            },
        });

        assert.equal(flowRes.accepted, true);
        assert.equal(flowRes.status, 'TRANSFERRED');
        assert.equal(flowRes.pagesPushed, 1);

        // Expect 4 outbound HTTP calls: on-notify, on-request ACK, direct dataPushUrl POST, health-information/notify
        assert.equal(gatewayCalls.length, 4);
        const [, onRequestCall, pushCall, notifyCall] = gatewayCalls;

        // on-request ACK
        assert.equal(onRequestCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.ON_HEALTH_INFO_REQUEST}`);
        assert.equal(onRequestCall.data.hiRequest.transactionId, txId);
        assert.equal(onRequestCall.data.hiRequest.sessionStatus, 'ACKNOWLEDGED');

        // Direct HIU dataPushUrl POST MUST NOT contain gateway headers
        assert.equal(pushCall.url, 'https://hiu.hospitalviewer.org/api/v3/health-information/transfer');
        assert.equal(pushCall.headers.Authorization, undefined);
        assert.equal(pushCall.headers['X-CM-ID'], undefined);
        assert.equal(pushCall.headers['X-HIP-ID'], undefined);
        assert.equal(pushCall.data.transactionId, txId);
        assert.equal(pushCall.data.entries.length, 2);

        const refsPushed = pushCall.data.entries.map((e) => e.careContextReference);
        assert.deepEqual(refsPushed, [`CC-LAB-${labRecordId}`, `CC-DS-${admRecordId}`]);

        // Decrypt EVERY pushed entry using HIU private key and verify valid FHIR R4 Bundles
        const hipSenderPub = pushCall.data.keyMaterial.dhPublicKey.keyValue;
        const hipSenderNonce = pushCall.data.keyMaterial.nonce;

        const decryptedLabBundle = JSON.parse(
            hipCrypto.decryptFhirPayload({
                encryptedBase64: pushCall.data.entries[0].content,
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: hiuKeys.nonceBase64,
                senderPublicKeyBase64: hipSenderPub,
                senderNonceBase64: hipSenderNonce,
            })
        );
        assert.equal(hipFhirBuilder.validateFhirBundle(decryptedLabBundle, 'DiagnosticReport'), true);
        const labDr = decryptedLabBundle.entry.find((e) => e.resource.resourceType === 'DiagnosticReport').resource;
        assert.match(labDr.code.text || labDr.code.coding[0].display, /Blood Glucose Fasting/);

        const decryptedDsBundle = JSON.parse(
            hipCrypto.decryptFhirPayload({
                encryptedBase64: pushCall.data.entries[1].content,
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: hiuKeys.nonceBase64,
                senderPublicKeyBase64: hipSenderPub,
                senderNonceBase64: hipSenderNonce,
            })
        );
        assert.equal(hipFhirBuilder.validateFhirBundle(decryptedDsBundle, 'DischargeSummary'), true);
        const dsCond = decryptedDsBundle.entry.find((e) => e.resource.resourceType === 'Condition').resource;
        assert.match(dsCond.code.text, /Dengue Fever - Recovered/);

        // Final HIE-CM /health-information/notify
        assert.equal(notifyCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.HEALTH_INFO_NOTIFY}`);
        assert.equal(notifyCall.data.notification.notifier.type, 'HIP');
        assert.equal(notifyCall.data.notification.notifier.id, 'HFR-M2-01');
        assert.equal(notifyCall.data.notification.statusNotification.sessionStatus, 'TRANSFERRED');
        assert.deepEqual(
            notifyCall.data.notification.statusNotification.statusResponses.map((r) => ({ ref: r.careContextReference, st: r.hiStatus })),
            [
                { ref: `CC-LAB-${labRecordId}`, st: 'DELIVERED' },
                { ref: `CC-DS-${admRecordId}`, st: 'DELIVERED' },
            ]
        );

        // Also test controller previewFhirBundle offline
        const controller = createAbdmHipController({
            models,
            patientResolver,
            fhirBuilder: hipFhirBuilder,
            dataFlowService,
        });
        const out = { statusCode: 200, body: null };
        const res = {
            status(c) { out.statusCode = c; return this; },
            json(p) { out.body = p; return out; },
        };
        await controller.previewFhirBundle({
            effectiveHospitalId: hospA,
            params: { patientId: String(patientA), referenceNumber: `CC-DS-${admRecordId}` },
        }, res);
        assert.equal(out.statusCode, 200);
        assert.equal(out.body.valid, true);
        assert.equal(out.body.bundle.entry[0].resource.title, 'Discharge Summary');
    });

    it('Test 5: Callback Dispatcher Full M2 Coverage (routes all 9 M2 callbacks while keeping M1 paths isolated)', async () => {
        const calls = [];
        const dispatcher = createHipCallbackDispatcher({
            linkingService: {
                handleOnGenerateToken: async (c) => { calls.push(['onGenerateToken', c]); return { ok: 1 }; },
                handleOnCareContextLinked: async (c) => { calls.push(['onCareContextLinked', c]); return { ok: 2 }; },
                handleOnContextNotify: async (c) => { calls.push(['onContextNotify', c]); return { ok: 3 }; },
                handleOnSmsNotify: async (c) => { calls.push(['onSmsNotify', c]); return { ok: 4 }; },
            },
            discoveryService: {
                handleDiscover: async (c) => { calls.push(['discover', c]); return { ok: 5 }; },
                handleLinkInit: async (c) => { calls.push(['linkInit', c]); return { ok: 6 }; },
                handleLinkConfirm: async (c) => { calls.push(['linkConfirm', c]); return { ok: 7 }; },
            },
            consentService: {
                handleConsentNotify: async (c) => { calls.push(['consentNotify', c]); return { ok: 8 }; },
            },
            dataFlowService: {
                handleHealthInfoRequest: async (c) => { calls.push(['healthInfoRequest', c]); return { ok: 9 }; },
            },
        });

        const paths = [
            '/api/v3/hip/token/on-generate-token',
            '/api/v3/link/on_carecontext',
            '/api/v3/hip/links/context/on-notify',
            '/api/v3/hip/patients/sms/on-notify',
            '/api/v3/hip/patient/care-context/discover',
            '/api/v3/hip/link/care-context/init',
            '/api/v3/hip/link/care-context/confirm',
            '/api/v3/consent/request/hip/notify',
            '/api/v3/health-information/request',
        ];

        for (const p of paths) {
            assert.equal(isM2HipCallbackPath(p), true);
            const r = await dispatcher.dispatch({ path: p, hospitalId: 'H1', hipId: 'HFR1', requestId: 'r1', payload: {} });
            assert.equal(r.handled, true);
        }

        assert.deepEqual(
            calls.map(([name]) => name),
            [
                'onGenerateToken',
                'onCareContextLinked',
                'onContextNotify',
                'onSmsNotify',
                'discover',
                'linkInit',
                'linkConfirm',
                'consentNotify',
                'healthInfoRequest',
            ]
        );

        // Verify M1 paths remain isolated
        assert.equal(isM2HipCallbackPath('/api/v3/hip/patient/share'), false);
        assert.equal(isM2HipCallbackPath('/api/v3/abha/deactivate'), false);
        const m1Res = await dispatcher.dispatch({ path: '/api/v3/hip/patient/share', hospitalId: 'H1' });
        assert.equal(m1Res.handled, false);
        assert.equal(m1Res.reason, 'UNMATCHED_PATH');
    });
});
