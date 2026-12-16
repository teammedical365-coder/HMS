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
const m3Crypto = require('../../src/modules/abdm/m3/m3.crypto.service');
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
        assert.match(encrypted.checksum, /^[0-9a-f]{32}$/);
        assert.equal(
            encrypted.checksum,
            crypto.createHash('md5').update(Buffer.from(plaintextJson, 'utf8')).digest('hex')
        );

        const decrypted = hipCrypto.decryptFhirPayload({
            encryptedBase64: encrypted.encryptedBase64,
            receiverPrivateKeyHex: hiuKeys.privateKeyHex,
            receiverNonceBase64: hiuKeys.nonceBase64,
            senderPublicKeyBase64: hipKeys.publicKeyBase64,
            senderNonceBase64: hipKeys.nonceBase64,
            expectedChecksum: encrypted.checksum,
        });
        assert.equal(decrypted, plaintextJson);

        // 4b. Tampered MD5 checksum must fail closed
        const wrongChecksum = `${encrypted.checksum[0] === '0' ? '1' : '0'}${encrypted.checksum.slice(1)}`;
        assert.throws(
            () => hipCrypto.decryptFhirPayload({
                encryptedBase64: encrypted.encryptedBase64,
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: hiuKeys.nonceBase64,
                senderPublicKeyBase64: hipKeys.publicKeyBase64,
                senderNonceBase64: hipKeys.nonceBase64,
                expectedChecksum: wrongChecksum,
            }),
            /checksum mismatch/i
        );

        // 4c. Reject non-Wei25519 keys (P-256 SPKI, X25519 SPKI, torsion point)
        const p256Key = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const p256SpkiB64 = p256Key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        assert.throws(() => hipCrypto.decodePublicKey(p256SpkiB64), /Unsupported SPKI curve parameters/i);

        const x25519Key = crypto.generateKeyPairSync('x25519');
        const x25519SpkiB64 = x25519Key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        assert.throws(() => hipCrypto.decodePublicKey(x25519SpkiB64), /X25519|unsupported/i);

        const torsionB64 = 'BCqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrSRRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
        assert.throws(() => hipCrypto.decodePublicKey(torsionB64), /small cofactor subgroup/i);

        // 4d. Reject malformed non-UTF8 plaintext cleanly (fatal decoder)
        const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
        const badSession = hipCrypto.deriveSessionKeyAndIv({
            privateKeyHex: hipKeys.privateKeyHex,
            peerPublicKeyBase64: hiuKeys.publicKeyBase64,
            senderNonceBase64: hipKeys.nonceBase64,
            receiverNonceBase64: hiuKeys.nonceBase64,
        });
        const badCipher = crypto.createCipheriv('aes-256-gcm', badSession.aesKey, badSession.iv, { authTagLength: 16 });
        const badCombined = Buffer.concat([badCipher.update(invalidUtf8), badCipher.final(), badCipher.getAuthTag()]);
        badSession.sharedSecret.fill(0);
        badSession.aesKey.fill(0);
        badSession.xorNonce.fill(0);
        assert.throws(
            () => hipCrypto.decryptFhirPayload({
                encryptedBase64: badCombined.toString('base64'),
                receiverPrivateKeyHex: hiuKeys.privateKeyHex,
                receiverNonceBase64: hiuKeys.nonceBase64,
                senderPublicKeyBase64: hipKeys.publicKeyBase64,
                senderNonceBase64: hipKeys.nonceBase64,
            }),
            /encoded data was not valid|UTF-8/i
        );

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

    it('Test 1b: M2 hipCrypto <-> M3 m3Crypto bidirectional interoperability & official fidelius-cli reference vector', async () => {
        // Official mgrmtech/fidelius-cli reference vector
        const vec = {
            senderNonce: 'lmXgblZwotx+DfBgKJF0lZXtAXgBEYr5khh79Zytr2Y=',
            requesterNonce: '6uj1RdDUbcpI3lVMZvijkMC8Te20O4Bcyz0SyivX8Eg=',
            senderPrivateKeyHex: Buffer.from('AYhVZpbVeX4KS5Qm/W0+9Ye2q3rnVVGmqRICmseWni4=', 'base64').toString('hex'),
            senderPublicKeyRaw: 'BABVt+mpRLMXiQpIfEq6bj8hlXsdtXIxLsspmMgLNI1SR5mHgDVbjHO2A+U4QlMddGzqyEidzm1AkhtSxSO2Ahg=',
            requesterPrivateKeyHex: Buffer.from('DMxHPri8d7IT23KgLk281zZenMfVHSdeamq0RhwlIBk=', 'base64').toString('hex'),
            requesterPublicKeyRaw: 'BAheD5rUqTy4V5xR4/6HWmYpopu5CO+KO8BECS0udNqUTSNo91TIqIIy1A4Vh+F94c+n9vAcwXU2bGcfsI5f69Y=',
            plaintext: "Wormtail should never have been Potter cottage's secret keeper.",
            expectedCiphertext: 'pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw==',
        };
        const expectedMd5 = crypto.createHash('md5').update(vec.plaintext, 'utf8').digest('hex');

        const vecEnc = hipCrypto.encryptFhirPayload({
            plaintext: vec.plaintext,
            senderPrivateKeyHex: vec.senderPrivateKeyHex,
            senderNonceBase64: vec.senderNonce,
            receiverPublicKeyBase64: vec.requesterPublicKeyRaw,
            receiverNonceBase64: vec.requesterNonce,
        });
        assert.equal(vecEnc.encryptedBase64, vec.expectedCiphertext);
        assert.equal(vecEnc.checksum, expectedMd5);

        const vecDec = hipCrypto.decryptFhirPayload({
            encryptedBase64: vec.expectedCiphertext,
            receiverPrivateKeyHex: vec.requesterPrivateKeyHex,
            receiverNonceBase64: vec.requesterNonce,
            senderPublicKeyBase64: vec.senderPublicKeyRaw,
            senderNonceBase64: vec.senderNonce,
            expectedChecksum: vecEnc.checksum,
        });
        assert.equal(vecDec, vec.plaintext);

        // M2 HIP encrypts -> M3 HIU decrypts (and verifies MD5 checksum)
        const prevEncKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
        try {
            const m2Sender = hipCrypto.generateKeyMaterial({ expiryMs: 3600000 });
            const m3Requester = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
            const fhirSample = JSON.stringify({ resourceType: 'Bundle', id: 'm2-to-m3-interop' });

            const m2Enc = hipCrypto.encryptFhirPayload({
                plaintext: fhirSample,
                senderPrivateKeyHex: m2Sender.privateKeyHex,
                senderNonceBase64: m2Sender.nonceBase64,
                receiverPublicKeyBase64: m3Requester.x509PublicKeyBase64,
                receiverNonceBase64: m3Requester.keyMaterial.nonce,
            });
            const m3Dec = m3Crypto.decryptPayload({
                encryptedDataBase64: m2Enc.encryptedBase64,
                senderPublicKeyBase64: m2Sender.publicKeyBase64,
                requesterPrivateKeyBase64: m3Requester.privateKeyPlain,
                senderNonceBase64: m2Sender.nonceBase64,
                receiverNonceBase64: m3Requester.keyMaterial.nonce,
                expectedChecksumMd5: m2Enc.checksum,
            });
            assert.equal(m3Dec.plaintextUtf8, fhirSample);
            assert.equal(m3Dec.checksumVerified, true);

            // M3 encrypts -> M2 decrypts (and verifies MD5 checksum)
            const m2Receiver = hipCrypto.generateKeyMaterial({ expiryMs: 3600000 });
            const m3Sender = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
            const fhirSample2 = JSON.stringify({ resourceType: 'Bundle', id: 'm3-to-m2-interop' });
            const m3Enc = m3Crypto.encryptPayload({
                plaintext: fhirSample2,
                senderPrivateKeyBase64: m3Sender.privateKeyPlain,
                requesterPublicKeyBase64: m2Receiver.publicKeyBase64,
                senderNonceBase64: m3Sender.keyMaterial.nonce,
                receiverNonceBase64: m2Receiver.nonceBase64,
            });
            const m2Dec = hipCrypto.decryptFhirPayload({
                encryptedBase64: m3Enc.encryptedDataBase64,
                receiverPrivateKeyHex: m2Receiver.privateKeyHex,
                receiverNonceBase64: m2Receiver.nonceBase64,
                senderPublicKeyBase64: m3Sender.x509PublicKeyBase64,
                senderNonceBase64: m3Sender.keyMaterial.nonce,
                expectedChecksum: m3Enc.checksumMd5,
            });
            assert.equal(m2Dec, fhirSample2);
        } finally {
            if (prevEncKey === undefined) {
                delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
            } else {
                process.env.ABDM_TOKEN_ENCRYPTION_KEY = prevEncKey;
            }
        }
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

        // Direct HIU dataPushUrl POST MUST NOT contain gateway headers and MUST use 0-indexed pageNumber
        assert.equal(pushCall.url, 'https://hiu.hospitalviewer.org/api/v3/health-information/transfer');
        assert.equal(pushCall.headers.Authorization, undefined);
        assert.equal(pushCall.headers['X-CM-ID'], undefined);
        assert.equal(pushCall.headers['X-HIP-ID'], undefined);
        assert.match(pushCall.headers['REQUEST-ID'], hipConstants.UUID_REGEX);
        assert.match(pushCall.headers.TIMESTAMP, hipConstants.ABDM_TIMESTAMP_REGEX);
        assert.equal(pushCall.data.pageNumber, 0);
        assert.equal(pushCall.data.pageCount, 1);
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
                expectedChecksum: pushCall.data.entries[0].checksum,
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
                expectedChecksum: pushCall.data.entries[1].checksum,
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

    it('Test 4b: P0-2 DataPush 0-indexed pagination, peer header preservation, and HTTPS/SSRF rejection', async () => {
        const pushCalls = [];
        const peerGw = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'gateway-secret-token-never-sent-to-hiu',
            httpClient: async (cfg) => {
                pushCalls.push(cfg);
                return { status: 202, data: { status: 'ACK' } };
            },
        });

        // 1. SSRF and insecure URLs rejected before dispatch
        const blockedUrls = [
            'http://hiu.example.org/data/push',
            'https://169.254.169.254/latest/meta-data',
            'https://10.0.0.5/data/push',
            'https://localhost/data/push',
            'https://127.0.0.1/data/push',
            'https://metadata.google.internal/computeMetadata/v1',
            'https://hiu.internal/push',
            'https://user:pass@hiu.example.org/push',
            'https://hiu.example.org:8443/push',
        ];
        for (const badUrl of blockedUrls) {
            await assert.rejects(
                () => peerGw.pushEncryptedHealthInfo(badUrl, { transactionId: 'tx-ssrf' }),
                (err) => err && err.status === 400
            );
        }
        assert.equal(pushCalls.length, 0);

        // 2. Explicit peer Authorization, REQUEST-ID and TIMESTAMP preserved while gateway headers stripped
        await peerGw.pushEncryptedHealthInfo(
            'https://hiu.trusted.org/api/abdm/m3/data-push',
            { pageNumber: 0, pageCount: 1, transactionId: 'tx-hdr-1', entries: [] },
            {
                Authorization: 'Bearer peer-hiu-push-jwt',
                'X-CM-ID': 'sbx',
                'X-HIP-ID': 'HFR-LEAK',
            }
        );
        assert.equal(pushCalls.length, 1);
        assert.equal(pushCalls[0].headers.Authorization, 'Bearer peer-hiu-push-jwt');
        assert.equal(pushCalls[0].headers['X-CM-ID'], undefined);
        assert.equal(pushCalls[0].headers['X-HIP-ID'], undefined);
        assert.match(pushCalls[0].headers['REQUEST-ID'], hipConstants.UUID_REGEX);
        assert.match(pushCalls[0].headers.TIMESTAMP, hipConstants.ABDM_TIMESTAMP_REGEX);

        // 3. Multi-page executeDataTransferJob uses 0-indexed pageNumber (0, 1)
        const hospM = oid();
        const patM = oid();
        const adm1 = oid();
        const adm2 = oid();
        const admissionModelM = createPlainReadModel([
            {
                _id: adm1,
                hospitalId: hospM,
                patientId: patM,
                ipdNumber: 'IPD-P1',
                admissionDate: new Date('2026-12-03T10:00:00Z'),
                dischargeDate: new Date('2026-12-04T10:00:00Z'),
                dischargeSummary: { status: 'FINALIZED', diagnosis: 'Diag 1', conditionAtDischarge: 'STABLE' },
            },
            {
                _id: adm2,
                hospitalId: hospM,
                patientId: patM,
                ipdNumber: 'IPD-P2',
                admissionDate: new Date('2026-12-05T10:00:00Z'),
                dischargeDate: new Date('2026-12-06T10:00:00Z'),
                dischargeSummary: { status: 'FINALIZED', diagnosis: 'Diag 2', conditionAtDischarge: 'STABLE' },
            },
        ]);
        const modelsM = {
            Hospital: createPlainReadModel([{ _id: hospM, name: 'PageTest Hosp', isActive: true, abdm: { enabled: true, hipId: 'HFR-PAGE' } }]),
            User: createPlainReadModel([{ _id: patM, hospitalId: hospM, role: 'patient', name: 'Asha Devi', phone: '9000011111', gender: 'F', dob: '1990-01-01', patientId: 'MRN-P', isActive: true, abdm: { abhaAddress: 'asha.p@sbx', isVerified: true } }]),
            ClinicPatient: createPlainReadModel([]),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
        };
        await modelsM.HipCareContext.create({ hospitalId: hospM, hipId: 'HFR-PAGE', patientId: patM, patientModel: 'User', patientReference: 'MRN-P', abhaAddress: 'asha.p@sbx', hiType: 'DischargeSummary', referenceNumber: `CC-P1-${adm1}`, display: 'DS1', sourceDb: 'tenant', sourceModel: 'Admission', sourceRecordId: String(adm1), recordDate: new Date('2026-12-04T10:00:00Z'), linkStatus: 'LINKED' });
        await modelsM.HipCareContext.create({ hospitalId: hospM, hipId: 'HFR-PAGE', patientId: patM, patientModel: 'User', patientReference: 'MRN-P', abhaAddress: 'asha.p@sbx', hiType: 'DischargeSummary', referenceNumber: `CC-P2-${adm2}`, display: 'DS2', sourceDb: 'tenant', sourceModel: 'Admission', sourceRecordId: String(adm2), recordDate: new Date('2026-12-06T10:00:00Z'), linkStatus: 'LINKED' });
        const resolverM = createPatientResolver({
            models: modelsM,
            getTenantConnection: async (hid) => (String(hid) === String(hospM) ? { dbName: `hms_hospital_${hid}` } : null),
            getTenantModels: () => ({ Admission: admissionModelM }),
        });
        const consentSvcM = createHipConsentService({ models: modelsM, gateway: peerGw, patientResolver: resolverM });
        const dfSvcM = createHipDataFlowService({
            models: modelsM,
            gateway: peerGw,
            patientResolver: resolverM,
            consentService: consentSvcM,
            fhirBuilder: hipFhirBuilder,
            cryptoService: hipCrypto,
            config: { dataPushEnabled: true },
        });
        const hiuK = hipCrypto.generateKeyMaterial({ expiryMs: 15 * 24 * 60 * 60 * 1000 });
        await modelsM.HipConsentArtefact.create({
            hospitalId: hospM,
            hipId: 'HFR-PAGE',
            consentId: 'consent-multi-page',
            status: 'GRANTED',
            patientAbhaAddress: 'asha.p@sbx',
            hiTypes: ['DischargeSummary'],
            careContexts: [
                { patientReference: 'MRN-P', careContextReference: `CC-P1-${adm1}` },
                { patientReference: 'MRN-P', careContextReference: `CC-P2-${adm2}` },
            ],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-10T23:59:59Z') },
                dataEraseAt: new Date(Date.now() + 86400000),
            },
        });
        await modelsM.HipDataTransferJob.create({
            hospitalId: hospM,
            hipId: 'HFR-PAGE',
            transactionId: 'tx-multi-page',
            consentId: 'consent-multi-page',
            requestId: 'cccccccc-1111-4111-8111-111111111111',
            dateRange: { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-10T23:59:59Z') },
            dataPushUrl: 'https://hiu.trusted.org/api/abdm/m3/data-push',
            hiuKeyMaterial: hiuK.keyMaterial,
            status: 'ACKNOWLEDGED',
            slaDeadlineAt: new Date(Date.now() + 20 * 60 * 1000),
        });

        pushCalls.length = 0;
        const pageRes = await dfSvcM.executeDataTransferJob({ hospitalId: hospM, transactionId: 'tx-multi-page', pageSize: 1 });
        assert.equal(pageRes.status, 'TRANSFERRED');
        assert.equal(pageRes.pagesPushed, 2);
        const multiPushes = pushCalls.filter((c) => c.url === 'https://hiu.trusted.org/api/abdm/m3/data-push');
        assert.equal(multiPushes.length, 2);
        assert.deepEqual(multiPushes.map((c) => c.data.pageNumber), [0, 1]);
        assert.deepEqual(multiPushes.map((c) => c.data.pageCount), [2, 2]);
        assert.notEqual(multiPushes[0].headers['REQUEST-ID'], multiPushes[1].headers['REQUEST-ID']);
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

    it('Test 7: NHA PHR App 65B uncompressed curve25519, 32B/44B X25519 & P-256 keyMaterial validate without ABDM-1112 and encrypt/decrypt cleanly', async () => {
        const consentModels = {
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
        };
        const hospA = oid();
        const patId = oid();
        const { createHipConsentService } = require('../../src/modules/abdmHip/hipConsent.service');
        const { createHipDataFlowService } = require('../../src/modules/abdmHip/hipDataFlow.service');

        const consentService = createHipConsentService({
            models: consentModels,
            gateway: { sendConsentOnNotify: async () => ({ status: 202 }) },
            cryptoService: hipCrypto,
        });

        await consentModels.HipConsentArtefact.create({
            hospitalId: hospA,
            hipId: 'IN0810041464',
            consentId: 'nha-phr-consent-1',
            status: 'GRANTED',
            patientAbhaAddress: 'manish.kumar@sbx',
            patientId: patId,
            patientModel: 'User',
            hiTypes: ['OPConsultation'],
            careContexts: [{ patientReference: 'MRN-PHR-1', careContextReference: 'CC-PHR-1' }],
            permission: {
                dateRange: { from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.000Z') },
                dataEraseAt: new Date('2027-12-31T23:59:59.000Z'),
            },
        });

        await consentModels.HipCareContext.create({
            hospitalId: hospA,
            hipId: 'IN0810041464',
            patientId: patId,
            patientModel: 'User',
            patientReference: 'MRN-PHR-1',
            abhaAddress: 'manish.kumar@sbx',
            referenceNumber: 'CC-PHR-1',
            display: 'OPD Visit — PHR Test',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: String(oid()),
            linkStatus: 'LINKED',
            linkMethod: 'HIP_INITIATED',
            recordDate: new Date('2026-06-15T10:00:00.000Z'),
        });

        const nhaPhrKeyValue = 'BCMd/7Jui41g9grPbaWmhSwe0tso6MzHx/4eUucKhcE0YGGIoKH7FBEayB4Y6ZznEdEL7z8cIdMDlGhblw1PByQ=';
        const receiverNonce = crypto.randomBytes(32).toString('base64');
        const futureExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();

        // 1. Case-insensitive curve25519 + exact NHA PHR App 65-byte keyValue passes validateConsentForDataRequest
        for (const curveVariant of ['curve25519', 'Curve25519', 'CURVE25519']) {
            const check = await consentService.validateConsentForDataRequest({
                hospitalId: hospA,
                consentId: 'nha-phr-consent-1',
                requestedDateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
                keyMaterial: {
                    cryptoAlg: 'ECDH',
                    curve: curveVariant,
                    dhPublicKey: { keyValue: nhaPhrKeyValue, expiry: futureExpiry, parameters: 'Curve25519/32byte random key' },
                    nonce: receiverNonce,
                },
            });
            assert.equal(check.valid, true, `Expected valid=true for curve=${curveVariant}, got ${check.code}: ${check.message}`);
        }

        // Direct encryptFhirPayload with exact NHA PHR App keyValue succeeds cleanly
        const nhaKeyMaterial = {
            cryptoAlg: 'ECDH',
            curve: 'curve25519',
            dhPublicKey: { keyValue: nhaPhrKeyValue, expiry: futureExpiry },
            nonce: receiverNonce,
        };
        const senderKeysForNha = hipCrypto.generateKeyMaterial({ peerKeyMaterial: nhaKeyMaterial });
        const encNha = hipCrypto.encryptFhirPayload({
            plaintext: JSON.stringify({ resourceType: 'Bundle', id: 'nha-phr-1' }),
            senderPrivateKeyHex: senderKeysForNha.privateKeyHex,
            senderPrivateKeyPem: senderKeysForNha.privateKeyPem,
            senderNonceBase64: senderKeysForNha.nonceBase64,
            receiverPublicKeyBase64: nhaPhrKeyValue,
            receiverCurve: 'curve25519',
            receiverNonceBase64: receiverNonce,
        });
        assert.ok(encNha.encryptedBase64);
        assert.match(encNha.checksum, /^[0-9a-f]{32}$/);

        // End-to-end HipDataFlowService transfer with exact NHA PHR App keyMaterial succeeds without ABDM-1112
        const gatewayPushes = [];
        const gatewayOnReq = [];
        const dataFlowService = createHipDataFlowService({
            models: consentModels,
            consentService,
            cryptoService: hipCrypto,
            fhirBuilder: hipFhirBuilder,
            config: { dataPushEnabled: true },
            patientResolver: {
                resolveActiveHospitalById: async () => ({ _id: hospA, name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } }),
                resolvePatientById: async () => ({ patientId: String(patId), patientReference: 'MRN-PHR-1', name: 'Manish Kumar', gender: 'M', dob: '1994-05-01', abhaAddress: 'manish.kumar@sbx' }),
                resolveClinicalSourceRecord: async () => ({ _id: 'apt-phr-1', appointmentDate: '2026-06-15', chiefComplaint: 'Follow-up', notes: 'Stable' }),
            },
            gateway: {
                sendOnHealthInfoRequest: async (arg) => { gatewayOnReq.push(arg); return { status: 202 }; },
                pushEncryptedHealthInfo: async (url, payload) => { gatewayPushes.push({ url, payload }); return { status: 202 }; },
                sendHealthInfoNotify: async () => ({ status: 202 }),
            },
        });

        const dfRes = await dataFlowService.handleHealthInfoRequest({
            hospitalId: hospA,
            hipId: 'IN0810041464',
            requestId: 'req-nha-phr-65b',
            payload: {
                transactionId: 'tx-nha-phr-65b',
                hiRequest: {
                    consent: { id: 'nha-phr-consent-1' },
                    dateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
                    dataPushUrl: 'https://apissbx.abdm.gov.in/abha/api/v3/patient-hiu/app/v0.5/health-information/transfer',
                    keyMaterial: nhaKeyMaterial,
                },
            },
        });
        assert.equal(dfRes.accepted, true);
        assert.equal(dfRes.status, 'TRANSFERRED');
        assert.equal(gatewayOnReq[0].body.hiRequest.sessionStatus, 'ACKNOWLEDGED');
        assert.equal(gatewayPushes.length, 1);
        assert.equal(gatewayPushes[0].payload.entries.length, 1);

        // 2. 32-byte raw X25519 & 44-byte X.509 SPKI DER X25519 keys validate + round-trip encrypt/decrypt
        const xPair = crypto.generateKeyPairSync('x25519');
        const xSpkiDer = xPair.publicKey.export({ type: 'spki', format: 'der' });
        const xSpkiB64 = xSpkiDer.toString('base64');
        const xRaw32B64 = xSpkiDer.subarray(12).toString('base64');
        const xPrivPem = xPair.privateKey.export({ type: 'pkcs8', format: 'pem' });

        for (const [label, peerPubB64, expectedOutBytes] of [
            ['x25519-raw-32', xRaw32B64, 32],
            ['x25519-spki-44', xSpkiB64, 44],
        ]) {
            const xCheck = await consentService.validateConsentForDataRequest({
                hospitalId: hospA,
                consentId: 'nha-phr-consent-1',
                requestedDateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
                keyMaterial: {
                    cryptoAlg: 'ECDH',
                    curve: 'X25519',
                    dhPublicKey: { keyValue: peerPubB64, expiry: futureExpiry },
                    nonce: receiverNonce,
                },
            });
            assert.equal(xCheck.valid, true, `Expected valid=true for ${label}`);

            const senderX = hipCrypto.generateKeyMaterial({
                peerPublicKeyBase64: peerPubB64,
                peerCurve: 'X25519',
            });
            assert.equal(Buffer.from(senderX.publicKeyBase64, 'base64').length, expectedOutBytes);
            const encX = hipCrypto.encryptFhirPayload({
                plaintext: `{"mode":"${label}"}`,
                senderPrivateKeyPem: senderX.privateKeyPem,
                senderNonceBase64: senderX.nonceBase64,
                receiverPublicKeyBase64: peerPubB64,
                receiverCurve: 'X25519',
                receiverNonceBase64: receiverNonce,
            });
            const decX = hipCrypto.decryptFhirPayload({
                encryptedBase64: encX.encryptedBase64,
                receiverPrivateKeyPem: xPrivPem,
                receiverNonceBase64: receiverNonce,
                senderPublicKeyBase64: senderX.publicKeyBase64,
                senderCurve: 'X25519',
                senderNonceBase64: senderX.nonceBase64,
                expectedChecksum: encX.checksum,
            });
            assert.equal(decX, `{"mode":"${label}"}`);
        }

        // 3. 65-byte uncompressed P-256 point validates + round-trip encrypt/decrypt
        const p256Pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const p256Raw65B64 = p256Pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('base64');
        const p256PrivPem = p256Pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
        const pCheck = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'nha-phr-consent-1',
            requestedDateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
            keyMaterial: {
                cryptoAlg: 'ECDH',
                curve: 'P-256',
                dhPublicKey: { keyValue: p256Raw65B64, expiry: futureExpiry },
                nonce: receiverNonce,
            },
        });
        assert.equal(pCheck.valid, true);
        const senderP256 = hipCrypto.generateKeyMaterial({ peerPublicKeyBase64: p256Raw65B64, peerCurve: 'P-256' });
        assert.equal(Buffer.from(senderP256.publicKeyBase64, 'base64').length, 65);
        const encP256 = hipCrypto.encryptFhirPayload({
            plaintext: '{"mode":"p256"}',
            senderPrivateKeyPem: senderP256.privateKeyPem,
            senderNonceBase64: senderP256.nonceBase64,
            receiverPublicKeyBase64: p256Raw65B64,
            receiverCurve: 'P-256',
            receiverNonceBase64: receiverNonce,
        });
        const decP256 = hipCrypto.decryptFhirPayload({
            encryptedBase64: encP256.encryptedBase64,
            receiverPrivateKeyPem: p256PrivPem,
            receiverNonceBase64: receiverNonce,
            senderPublicKeyBase64: senderP256.publicKeyBase64,
            senderCurve: 'P-256',
            senderNonceBase64: senderP256.nonceBase64,
            expectedChecksum: encP256.checksum,
        });
        assert.equal(decP256, '{"mode":"p256"}');

        // 4. Unsupported curve & all-zero 32B X25519 still reject with ABDM-1112
        const badCurveRes = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'nha-phr-consent-1',
            requestedDateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
            keyMaterial: { cryptoAlg: 'ECDH', curve: 'secp256k1', dhPublicKey: { keyValue: nhaPhrKeyValue, expiry: futureExpiry }, nonce: receiverNonce },
        });
        assert.equal(badCurveRes.code, 'ABDM-1112');

        const zeroX25519Res = await consentService.validateConsentForDataRequest({
            hospitalId: hospA,
            consentId: 'nha-phr-consent-1',
            requestedDateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
            keyMaterial: { cryptoAlg: 'ECDH', curve: 'X25519', dhPublicKey: { keyValue: Buffer.alloc(32).toString('base64'), expiry: futureExpiry }, nonce: receiverNonce },
        });
        assert.equal(zeroX25519Res.code, 'ABDM-1112');
    });
});
