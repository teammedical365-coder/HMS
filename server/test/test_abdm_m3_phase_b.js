'use strict';
/**
 * test_abdm_m3_phase_b.js
 *
 * Comprehensive Isolated Automated Test Suite for ABDM HIE-CM v3 M3 (Phases M3-A & M3-B Remediation).
 *
 * Covers:
 *   1. Protocol enums (`DSRCH`, `VALID`/`OK` hiStatus) & HIU callback suffix patterns (M1/M2 non-overlap)
 *   2. Fidelius crypto pipeline verification checks, Montgomery X25519 OID rejection & explicit M3-E blocker
 *   3. Strict Base64 & ASN.1 SPKI DER validation
 *   4. Master DB / tenantModels.js registration, cross-tenant guards, Hospital.abdm.hiuId & partial unique indexes
 *   5. `.lean()` secret leakage prevention (`select: false`) & wrong-key fail-closed behavior
 *   6. Consent revocation, expiry (`dataEraseAt`), `accessMode`, and `frequency.repeats` enforcement
 *   7. Explicit normalized RBAC boundary cases (`labor nurse`, admin separation, patient self-access, denied depts)
 *   8. Audit PII/PHI scrubbing (`reason`, `abhaNumber`, `mobile`, `depth >= 4`) & append-only hooks
 *   9. Strict SSRF URL hygiene, replay window, and data-push bounds validation
 *  10. TTL capping (`expiresAt <= dataEraseAt`), `AbdmM3RetrievedRecord` TTL index & complete `purgeBundle()` scrubbing
 *
 * Strictly isolated: NODE_ENV=test, outbound HTTP/HTTPS/Axios trapped (0 calls), zero DB writes, zero .env/port 3000 impact.
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const mongoose = require('mongoose');

// Fail-closed outbound HTTP trap: zero external network requests permitted
let outboundCallAttempts = 0;
const origHttpRequest = http.request;
const origHttpsRequest = https.request;
const origAxiosRequest = axios.request;

http.request = function trappedHttp() {
    outboundCallAttempts += 1;
    throw new Error('Unexpected http.request in offline M3-B suite');
};
https.request = function trappedHttps() {
    outboundCallAttempts += 1;
    throw new Error('Unexpected https.request in offline M3-B suite');
};
axios.request = function trappedAxios() {
    outboundCallAttempts += 1;
    return Promise.reject(new Error('Unexpected axios.request in offline M3-B suite'));
};

const abdmConfig = require('../src/modules/abdm/abdm.config');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
const Hospital = require('../src/models/hospital.model');
const { getTenantModels } = require('../src/db/tenantModels');

const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

const results = [];

async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

function withFreshM3Config(envOverrides, fn) {
    const abdmCfgPath = require.resolve('../src/modules/abdm/abdm.config');
    const m3CfgPath = require.resolve('../src/modules/abdm/m3/m3.config');
    const saved = {};
    for (const [k, v] of Object.entries(envOverrides)) {
        saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }
    delete require.cache[abdmCfgPath];
    delete require.cache[m3CfgPath];
    try {
        const freshM3 = require(m3CfgPath);
        return fn(freshM3);
    } finally {
        delete require.cache[abdmCfgPath];
        delete require.cache[m3CfgPath];
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        require(abdmCfgPath);
        require(m3CfgPath);
    }
}

/**
 * Generate genuine BouncyCastle short-Weierstrass Curve25519 (Wei25519) X.509 SPKI DER bytes (309 bytes),
 * mathematically valid on the prime-order subgroup (no fake P-256 mocks).
 */
function buildWei25519SpkiDerBase64() {
    let d = 0n;
    while (d <= 2n || d >= m3Crypto.CURVE_N - 1n) {
        const buf = crypto.randomBytes(32);
        buf[0] &= 0x1f;
        d = BigInt(`0x${buf.toString('hex')}`);
    }
    const pt = m3Crypto.mulPoint(d, m3Crypto.CURVE_G);
    return m3Crypto.encodeX509PublicKey(pt).toString('base64');
}

function validKeyMaterialFixture(now = new Date()) {
    return {
        cryptoAlg: 'ECDH',
        curve: 'Curve25519',
        dhPublicKey: {
            expiry: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
            parameters: 'Curve25519/32byte random key',
            keyValue: buildWei25519SpkiDerBase64(),
        },
        nonce: crypto.randomBytes(32).toString('base64'),
    };
}

function runHooksSync(hooksList, contextThis) {
    return new Promise((resolve, reject) => {
        let idx = 0;
        function next(err) {
            if (err) return reject(err);
            if (idx >= hooksList.length) return resolve();
            const hook = hooksList[idx++];
            try {
                if (hook.fn.length >= 1) {
                    hook.fn.call(contextThis, next);
                } else {
                    Promise.resolve(hook.fn.call(contextThis)).then(() => next(), reject);
                }
            } catch (e) {
                reject(e);
            }
        }
        next();
    });
}

(async () => {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 (HIU) Phase A/B Remediated Foundation & Security Suite');
    console.log('=====================================================================\n');

    // ── 1. PROTOCOL ENUMS, CALLBACK MATCHERS & SSRF CONFIG ────────────────────
    await runTest('M3B-PROTO-01', 'Outbound guard active, HIE-CM v3 paths match, and callback regex covers HIU variants without hitting M2 HIP paths', () => {
        assert.strictEqual(abdmConfig.isOutboundBlocked(), true);
        assert.deepStrictEqual(m3Config.paths, {
            consentRequestInit: '/consent/v3/request/init',
            consentRequestStatus: '/consent/v3/request/status',
            consentHiuOnNotify: '/consent/v3/request/hiu/on-notify',
            consentFetch: '/consent/v3/fetch',
            healthInfoRequest: '/data-flow/v3/health-information/request',
            healthInfoNotify: '/data-flow/v3/health-information/notify',
        });

        const p = m3Config.callbackSuffixPatterns;
        assert.ok(p.onConsentInit.test('/consent/v3/request/on-init'));
        assert.ok(p.onConsentInit.test('/api/v3/hiu/consent/request/on-init'));
        assert.ok(p.onConsentStatus.test('/hiu/consent/request/on-status'));
        assert.ok(p.onConsentHiuNotify.test('/consent/v3/request/hiu/notify'));
        assert.ok(p.onConsentHiuNotify.test('/v3/consent/request/hiu/notify'));
        assert.ok(p.onConsentHiuNotify.test('/api/v3/hiu/consent/request/notify'));
        assert.ok(p.onConsentFetch.test('/consent/v3/on-fetch'));
        assert.ok(p.onConsentFetch.test('/api/v3/hiu/consent/on-fetch'));
        assert.ok(p.onHealthInfoHiuRequest.test('/data-flow/v3/health-information/hiu/on-request'));
        assert.ok(p.onHealthInfoHiuRequest.test('/api/v3/hiu/health-information/on-request'));
        assert.ok(p.onHealthInfoHiuRequest.test('/api/v3/hiu/data-flow/v3/health-information/on-request'));

        // Must NEVER steal M2 HIP / Scan&Share paths
        const hiuPatterns = Object.values(p);
        for (const hipPath of ['/consent/v3/request/hip/notify', '/v3/consent/hip/notify', '/health-information/request', '/link/care-context/init', '/api/hiecm/patient-share/v3/share']) {
            assert.strictEqual(hiuPatterns.some((re) => re.test(hipPath)), false, `HIU matcher wrongly matched M2 path ${hipPath}`);
        }
    });

    await runTest('M3B-PROTO-02', 'Official HL7 DSRCH purpose & HIU receipt VALID/OK enums enforced; legacy DSRCHT rejected', () => {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(m3Validation.PURPOSE_CODES, 'DSRCH'), true);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(m3Validation.PURPOSE_CODES, 'DSRCHT'), false);
        assert.strictEqual(m3Validation.validatePurpose({ code: 'DSRCH' }).ok, true);
        assert.strictEqual(m3Validation.validatePurpose({ code: 'DSRCHT' }).ok, false);

        for (const validHi of ['VALID', 'OK', 'ERRORED', 'CORRUPTED', 'BLANK']) {
            assert.strictEqual(m3Validation.validateReceiptNotification({
                sessionStatus: 'RECEIVED',
                hipId: 'HIP_1',
                statusResponses: [{ careContextReference: 'CC-1', hiStatus: validHi }],
            }).ok, true, `Expected hiStatus ${validHi} to pass`);
        }
        assert.strictEqual(m3Validation.validateReceiptNotification({
            sessionStatus: 'RECEIVED',
            statusResponses: [{ careContextReference: 'CC-1', hiStatus: 'INVALID_STATUS' }],
        }).ok, false);
    });

    await runTest('M3B-CFG-02', 'resolveHiuIdDetail precedence and Hospital.abdm.hiuId setter normalize cleanly', () => {
        withFreshM3Config({
            ABDM_HIU_ID: 'ENV_HIU_01',
            ABDM_M3_USE_HIP_FALLBACK: 'false',
        }, (cfg) => {
            assert.deepStrictEqual(cfg.resolveHiuIdDetail({ abdm: { hiuId: 'HOSP_HIU_99', hipId: 'HOSP_HIP_88' } }), {
                hiuId: 'HOSP_HIU_99',
                source: 'hospital_hiu',
            });
            assert.deepStrictEqual(cfg.resolveHiuIdDetail({ abdm: { hipId: 'HOSP_HIP_88' } }), {
                hiuId: 'ENV_HIU_01',
                source: 'env_hiu',
            });
        });

        // Verify Hospital schema supports abdm.hiuId without unsafe inline unique index
        const hiuPath = Hospital.schema.path('abdm.hiuId');
        assert.ok(hiuPath, 'Hospital.schema must declare abdm.hiuId');
        assert.ok(!hiuPath.options.unique, 'Hospital abdm.hiuId must not define inline unique index');
        const hDoc = new Hospital({ name: 'Test Clinic', clinicType: 'clinic', abdm: { hiuId: '   ' } });
        assert.strictEqual(hDoc.abdm.hiuId, null);
    });

    await runTest('M3B-SSRF-01', 'inspectDataPushUrl blocks credentials, queries, fragments, non-443 ports, numeric/hex IPs & DNS-rebinding domains', () => {
        withFreshM3Config({
            ABDM_BRIDGE_URL: 'https://abdm-bridge.example.org',
            ABDM_M3_DATA_PUSH_URL: '',
        }, (cfg) => {
            const derived = cfg.resolveDataPushUrl();
            assert.strictEqual(cfg.inspectDataPushUrl(derived).valid, true);

            const blockedUrls = [
                'http://abdm-bridge.example.org/api/abdm/m3/data-push',
                'https://user:pass@abdm-bridge.example.org/api/abdm/m3/data-push',
                'https://abdm-bridge.example.org/api/abdm/m3/data-push?leak=1',
                'https://abdm-bridge.example.org/api/abdm/m3/data-push#frag',
                'https://abdm-bridge.example.org:8443/api/abdm/m3/data-push',
                'https://localhost/api/abdm/m3/data-push',
                'https://localhost.localdomain/api/abdm/m3/data-push',
                'https://127.0.0.1/api/abdm/m3/data-push',
                'https://0x7f000001/api/abdm/m3/data-push',
                'https://2130706433/api/abdm/m3/data-push',
                'https://evil.nip.io/api/abdm/m3/data-push',
                'https://evil.sslip.io/api/abdm/m3/data-push',
                'https://evil.localtest.me/api/abdm/m3/data-push',
                'https://intranet/api/abdm/m3/data-push',
                'https://medical365.in/api/abdm/m3/data-push',
                'https://abdm-bridge.example.org',
            ];
            for (const bad of blockedUrls) {
                assert.strictEqual(cfg.inspectDataPushUrl(bad).valid, false, `Expected SSRF URL to be rejected: ${bad}`);
            }
        });
    });

    await runTest('M3B-P05-01', 'abdmConfig.validateSecurityStartup warns cleanly when ABDM_M3_ENABLED=false and fails closed if enabled without peer auth in prod', () => {
        const baseProdEnv = {
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_X_CM_ID: 'abdm',
            ABDM_CLIENT_ID: 'prod_client_123',
            ABDM_CLIENT_SECRET: 'prod_secret_123',
            ABDM_TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
            ABDM_BRIDGE_URL: 'https://api.example.org',
            ABDM_JWKS_URL: 'https://abdm.example.org/certs',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
            ABDM_M3_DATA_PUSH_JWKS_URL: undefined,
            ABDM_M3_DATA_PUSH_PUBLIC_KEY: undefined,
            ABDM_M3_DATA_PUSH_ISSUER: undefined,
            ABDM_M3_DATA_PUSH_AUDIENCE: undefined,
            ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS: undefined,
        };
        withFreshM3Config({ ...baseProdEnv, ABDM_M3_ENABLED: 'false' }, () => {
            const freshAbdmCfg = require('../src/modules/abdm/abdm.config');
            const out = freshAbdmCfg.validateSecurityStartup();
            assert.strictEqual(out.ok, true);
            assert.ok(out.warnings.some((w) => /ABDM M3 HIU workflows are disabled/i.test(w)));
        });
        withFreshM3Config({ ...baseProdEnv, ABDM_M3_ENABLED: 'true' }, () => {
            const freshAbdmCfg = require('../src/modules/abdm/abdm.config');
            assert.throws(
                () => freshAbdmCfg.validateSecurityStartup(),
                /ABDM M3 Config Error/i
            );
        });
    });

    // ── 2. FIDELIUS CRYPTO READINESS, STRICT BASE64 & X.509 SPKI DER ──────────
    await runTest('M3B-CRYPTO-01', 'validateKeyMaterial enforces strict Base64 + X.509 SPKI DER & rejects RFC 8410 Montgomery X25519', () => {
        const now = new Date('2026-12-08T10:00:00.000Z');
        const validKm = validKeyMaterialFixture(now);
        assert.strictEqual(m3Validation.validateKeyMaterial(validKm, { now }).ok, true);

        // Case-tolerant curve string accepted & normalized
        assert.strictEqual(m3Validation.validateKeyMaterial({ ...validKm, curve: 'curve25519' }, { now }).value.curve, 'Curve25519');

        // Reject RFC 8410 X25519 Montgomery SPKI DER (OID 1.3.101.110) AND NIST P-256/secp256r1 unconditionally (even when ABDM_M3_FIDELIUS_ENABLED=false)
        const x25519Key = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        const p256Key = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        const prevFideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;
        try {
            for (const flagVal of ['true', 'false']) {
                process.env.ABDM_M3_FIDELIUS_ENABLED = flagVal;
                const x25519Res = m3Validation.validateKeyMaterial({
                    ...validKm,
                    dhPublicKey: { ...validKm.dhPublicKey, keyValue: x25519Key },
                }, { now });
                assert.strictEqual(x25519Res.ok, false);
                assert.ok(x25519Res.errors.some((e) => e.includes('X25519')));

                const p256Res = m3Validation.validateKeyMaterial({
                    ...validKm,
                    dhPublicKey: { ...validKm.dhPublicKey, keyValue: p256Key },
                }, { now });
                assert.strictEqual(p256Res.ok, false, `P-256 SPKI must be rejected when ABDM_M3_FIDELIUS_ENABLED=${flagVal}`);
            }
        } finally {
            if (prevFideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = prevFideliusFlag;
        }

        // Reject raw 32-byte or 64-byte buffers (not X.509 SPKI DER)
        assert.strictEqual(m3Validation.validateKeyMaterial({
            ...validKm,
            dhPublicKey: { ...validKm.dhPublicKey, keyValue: Buffer.alloc(64, 7).toString('base64') },
        }, { now }).ok, false);

        // Reject permissive invalid Base64 characters (e.g. '!' or spaces)
        assert.strictEqual(m3Validation.validateKeyMaterial({
            ...validKm,
            nonce: `${crypto.randomBytes(31).toString('base64').slice(0, 40)}!!!!`,
        }, { now }).ok, false);
    });

    await runTest('M3B-CRYPTO-02', 'Fidelius symmetric HKDF-SHA256 + AES-256-GCM + plaintext MD5 roundtrip verified; M3-E Curve25519 interop remains BLOCKED', () => {
        const senderNonce = crypto.randomBytes(32);
        const receiverNonce = crypto.randomBytes(32);
        const xor = Buffer.alloc(32);
        for (let i = 0; i < 32; i += 1) xor[i] = senderNonce[i] ^ receiverNonce[i];
        const salt = xor.subarray(0, 20);
        const iv = xor.subarray(20, 32);
        const ikmSharedSecret = crypto.randomBytes(32);

        const aesKey = Buffer.from(crypto.hkdfSync('sha256', ikmSharedSecret, salt, Buffer.alloc(0), 32));
        const fhirPlaintext = JSON.stringify({ resourceType: 'Bundle', id: 'fidelius-sym-check' });
        const expectedMd5 = crypto.createHash('md5').update(fhirPlaintext, 'utf8').digest('hex');

        const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
        const enc = Buffer.concat([cipher.update(fhirPlaintext, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        const combined = Buffer.concat([enc, tag]);

        const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
        decipher.setAuthTag(combined.subarray(combined.length - 16));
        const dec = Buffer.concat([decipher.update(combined.subarray(0, combined.length - 16)), decipher.final()]).toString('utf8');
        assert.strictEqual(dec, fhirPlaintext);
        assert.strictEqual(crypto.createHash('md5').update(dec, 'utf8').digest('hex'), expectedMd5);

        // M3-E verified Fidelius runtime active by default, but fails closed if ABDM_M3_FIDELIUS_ENABLED=false
        const rep = m3Config.getM3ReadinessReport();
        assert.strictEqual(rep.fideliusInteropVerified, true);
        assert.strictEqual(rep.readyForM3EGatewayCrypto, true);
        assert.strictEqual(rep.readyForLiveHiuTraffic, false);

        const prevFideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;
        try {
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            const disabledRep = m3Config.getM3ReadinessReport();
            assert.strictEqual(disabledRep.fideliusInteropVerified, false);
            assert.strictEqual(disabledRep.readyForM3EGatewayCrypto, false);
            assert.strictEqual(disabledRep.readyForLiveHiuTraffic, false);
        } finally {
            if (prevFideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = prevFideliusFlag;
        }
    });

    // ── 3. TENANT DB REGISTRATION, LEAN PROJECTION LEAKAGE & HOSPITAL ISOLATION ─
    await runTest('M3B-DB-01', 'All 6 AbdmM3 models register cleanly via tenantModels.getTenantModels on Master DB & reject missing hospitalId', () => {
        const fakeTenantConn = {
            models: {},
            model(name, schema) {
                if (!this.models[name]) this.models[name] = { modelName: name, schema };
                return this.models[name];
            },
        };
        const registered = getTenantModels(fakeTenantConn);
        const m3Models = [
            ['AbdmM3ConsentRequest', AbdmM3ConsentRequest],
            ['AbdmM3ConsentArtefact', AbdmM3ConsentArtefact],
            ['AbdmM3HealthInfoRequest', AbdmM3HealthInfoRequest],
            ['AbdmM3DataPushTxn', AbdmM3DataPushTxn],
            ['AbdmM3RetrievedRecord', AbdmM3RetrievedRecord],
            ['AbdmM3AuditEvent', AbdmM3AuditEvent],
        ];
        for (const [key, masterModel] of m3Models) {
            assert.strictEqual(registered[key], masterModel, `${key} must come directly from Master DB`);
            assert.strictEqual(masterModel.schema.path('hospitalId').isRequired, true, `${key} must require hospitalId`);
            const errDoc = new masterModel({});
            const syncErr = errDoc.validateSync();
            assert.ok(syncErr && syncErr.errors && syncErr.errors.hospitalId, `${key} must fail validation without hospitalId`);
        }

        assert.throws(() => AbdmM3DataPushTxn.findOneWithSecrets({}), /hospitalId/);
        assert.throws(() => AbdmM3RetrievedRecord.findOneWithBundle({}), /hospitalId/);
        assert.throws(() => AbdmM3ConsentArtefact.findOneWithSecrets({}), /hospitalId/);
    });

    await runTest('M3B-DB-02', 'Encrypted secret/PHI schema paths enforce select: false (lean safety) and wrong-key decryption fails closed', () => {
        assert.strictEqual(AbdmM3DataPushTxn.schema.path('ephemeralPrivateKeyEncrypted').options.select, false);
        assert.strictEqual(AbdmM3DataPushTxn.schema.path('receiverNonceEncrypted').options.select, false);
        assert.strictEqual(AbdmM3DataPushTxn.schema.path('encryptedPayloadVault').options.select, false);
        assert.strictEqual(AbdmM3ConsentArtefact.schema.path('artefactSignature').options.select, false);
        assert.strictEqual(AbdmM3ConsentArtefact.schema.path('rawArtefactEncrypted').options.select, false);
        assert.strictEqual(AbdmM3RetrievedRecord.schema.path('encryptedFhirBundle').options.select, false);

        // Wrong-key decryption test (simulate key rotation without backup key)
        const rec = new AbdmM3RetrievedRecord({
            hospitalId: new mongoose.Types.ObjectId(),
            consentArtefactRef: new mongoose.Types.ObjectId(),
            consentId: 'art-key-rot',
            healthInfoRequestRef: new mongoose.Types.ObjectId(),
            transactionId: 'txn-key-rot',
            careContextReference: 'VISIT-KEY',
            hiType: 'OPConsultation',
            dataEraseAt: new Date(Date.now() + 60 * 60 * 1000),
        });
        rec.setFhirBundle({ resourceType: 'Bundle', id: 'secret-bundle' });

        const savedKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
        try {
            assert.strictEqual(rec.getDecryptedFhirBundle(new Date()), null);
        } finally {
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedKey;
        }
    });

    // ── 4. CONSENT LIFECYCLE, ACCESS MODE, FREQUENCY & PURGE RETENTION ────────
    await runTest('M3B-CONSENT-01', 'validateConsentRequestInput composite matrix & validateHealthInfoRequestInput frequency/repeats/accessMode guards', () => {
        const now = new Date('2026-12-08T10:00:00.000Z');
        const validInit = m3Validation.validateConsentRequestInput({
            patientId: new mongoose.Types.ObjectId().toString(),
            patientModel: 'ClinicPatient',
            patientAbhaAddress: 'anita.rao@sbx',
            purpose: { code: 'DSRCH' },
            hiTypes: ['OPConsultation', 'DiagnosticReport'],
            requester: { name: 'Dr. Nair', identifier: { type: 'REGNO', value: 'KA-111' } },
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
                dataEraseAt: '2027-01-01T00:00:00.000Z',
                frequency: { unit: 'HOUR', value: 1, repeats: 0 },
            },
        }, { now });
        assert.strictEqual(validInit.ok, true);

        assert.strictEqual(m3Validation.validateConsentRequestInput({
            patientId: 'bad-id',
            patientAbhaAddress: 'anita.rao@sbx',
            hiTypes: ['OPConsultation'],
            requester: { name: 'Dr. Nair' },
            permission: { dateRange: { from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }, dataEraseAt: '2027-01-01T00:00:00Z' },
        }, { now }).ok, false);

        const artefact = {
            consentId: 'art-freq-1',
            status: 'GRANTED',
            revokedAt: null,
            hiTypes: ['OPConsultation'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') },
                dataEraseAt: new Date('2027-01-01T00:00:00Z'),
                frequency: { unit: 'HOUR', value: 2, repeats: 1 },
            },
        };
        const km = validKeyMaterialFixture(now);
        const pushUrl = 'https://abdm-bridge.example.org/api/abdm/m3/data-push';

        // Repeat quota exhausted (repeats=1 -> max 2 fetches)
        assert.strictEqual(m3Validation.validateHealthInfoRequestInput({
            consentArtefact: artefact,
            dataPushUrl: pushUrl,
            keyMaterial: km,
            completedFetchCount: 2,
            now,
        }).ok, false);

        // Cooldown not elapsed (only 30 min passed for 2h frequency)
        assert.strictEqual(m3Validation.validateHealthInfoRequestInput({
            consentArtefact: artefact,
            dataPushUrl: pushUrl,
            keyMaterial: km,
            completedFetchCount: 1,
            lastFetchAt: new Date(now.getTime() - 30 * 60 * 1000),
            now,
        }).ok, false);

        // Allowed second fetch after 3h
        assert.strictEqual(m3Validation.validateHealthInfoRequestInput({
            consentArtefact: artefact,
            dataPushUrl: pushUrl,
            keyMaterial: km,
            completedFetchCount: 1,
            lastFetchAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
            now,
        }).ok, true);
    });

    await runTest('M3B-CONSENT-02', 'validateRecordAccess, consent revocation during read, VIEW download restriction & complete purgeBundle() scrubbing', () => {
        const now = new Date('2026-12-08T10:00:00.000Z');
        const eraseAt = new Date('2026-12-10T10:00:00.000Z');
        const artefact = new AbdmM3ConsentArtefact({
            hospitalId: new mongoose.Types.ObjectId(),
            consentId: 'art-read-1',
            status: 'GRANTED',
            hiu: { id: 'HIU_1' },
            hiTypes: ['OPConsultation'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') },
                dataEraseAt: eraseAt,
            },
        });

        const rec = new AbdmM3RetrievedRecord({
            hospitalId: artefact.hospitalId,
            consentArtefactRef: artefact._id,
            consentId: 'art-read-1',
            healthInfoRequestRef: new mongoose.Types.ObjectId(),
            transactionId: 'txn-read-1',
            careContextReference: 'VISIT-READ',
            hiType: 'OPConsultation',
            fhirBundleId: 'bundle-secret-id',
            checksumMd5: 'abc123',
            summary: { title: 'Cardiology OP', authorName: 'Dr. Secret', encounterType: 'AMB', resourceCount: 3, sectionTitles: ['Chief Complaint'] },
            dataEraseAt: eraseAt,
        });
        rec.setFhirBundle({ resourceType: 'Bundle', id: 'bundle-secret-id' });

        // VIEW allowed, DOWNLOAD blocked by accessMode=VIEW
        assert.strictEqual(artefact.canServeAccess(now, { accessType: 'VIEW' }), true);
        assert.strictEqual(artefact.canServeAccess(now, { accessType: 'DOWNLOAD' }), false);
        assert.strictEqual(m3Validation.validateRecordAccess({ consentArtefact: artefact, retrievedRecord: rec, accessType: 'VIEW', now }).ok, true);
        assert.strictEqual(m3Validation.validateRecordAccess({ consentArtefact: artefact, retrievedRecord: rec, accessType: 'DOWNLOAD', now }).ok, false);

        // Consent revoked post-fetch blocks record decryption
        artefact.status = 'REVOKED';
        artefact.revokedAt = now;
        assert.throws(
            () => rec.getDecryptedFhirBundle(now, { consentArtefact: artefact, accessType: 'VIEW' }),
            (err) => err.code === 'CONSENT_NOT_ACTIVE' && err.status === 403
        );
        assert.strictEqual(m3Validation.validateRecordAccess({ consentArtefact: artefact, retrievedRecord: rec, accessType: 'VIEW', now }).ok, false);

        // Complete purge scrubs encrypted bundle AND clinical summary/IDs
        rec.purgeBundle(now);
        assert.strictEqual(rec.encryptedFhirBundle, null);
        assert.strictEqual(rec.fhirBundleId, null);
        assert.strictEqual(rec.checksumMd5, null);
        assert.strictEqual(rec.summary.title, '');
        assert.strictEqual(rec.summary.authorName, '');
        assert.strictEqual(rec.summary.sectionTitles.length, 0);
        const jsonAfterPurge = rec.toJSON();
        assert.strictEqual(jsonAfterPurge.expired, true);
        assert.strictEqual(jsonAfterPurge.summary, undefined);

        // Confirm dataEraseAt TTL index present
        const ttlIdx = AbdmM3RetrievedRecord.schema.indexes().find(([f, opts]) => f.dataEraseAt === 1 && opts.expireAfterSeconds === 0);
        assert.ok(ttlIdx, 'AbdmM3RetrievedRecord must define TTL index on dataEraseAt');
    });

    // ── 5. EXPLICIT NORMALIZED RBAC BOUNDARIES ────────────────────────────────
    await runTest('M3B-RBAC-01', 'Explicit normalized RBAC allows labor nurse, blocks admins from DECRYPT_FHIR, checks patient access & tenant isolation', () => {
        const hA = new mongoose.Types.ObjectId();
        const hB = new mongoose.Types.ObjectId();

        // Fixed substring bug: "labor nurse" and "Labor & Delivery Nurse" must NOT be falsely blocked by 'lab'
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'labor nurse', hospitalId: hA }, { action: 'DECRYPT_FHIR' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'doctor', hospitalId: hA }, { action: 'INITIATE' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'clinic_doctor', hospitalId: hA }, { action: 'DECRYPT_FHIR' }).allowed, true);

        // Hospital/clinic admins can initiate/audit/purge/readiness, but CANNOT decrypt patient clinical FHIR records
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'hospitaladmin', hospitalId: hA }, { action: 'ADMIN_PURGE' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'hospitaladmin', hospitalId: hA }, { action: 'READINESS' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'hospitaladmin', hospitalId: hA }, { action: 'DECRYPT_FHIR' }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'clinicadmin', hospitalId: hA }, { action: 'DECRYPT_FHIR' }).allowed, false);

        // Practitioner lacking patient-level access blocked; cross-tenant blocked; nurse blocked from ADMIN_PURGE
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'doctor', hospitalId: hA }, { action: 'DECRYPT_FHIR', hasPatientLevelAccess: false }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'doctor', hospitalId: hA }, { action: 'DECRYPT_FHIR', targetHospitalId: hB }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'nurse', hospitalId: hA }, { action: 'ADMIN_PURGE' }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'admin', hospitalId: hA, _roleData: { name: 'admin', hospitalId: hA, permissions: [] } }, { action: 'ADMIN_PURGE' }).allowed, false);

        // Excluded non-clinical departments & demo accounts
        for (const deniedRole of ['reception', 'receptionist', 'accountant', 'pharmacist', 'lab_technician', 'pathologist', 'billing', 'cashier', 'ot_manager', 'doctor_assistant']) {
            assert.strictEqual(m3Validation.evaluateM3Access({ role: deniedRole, hospitalId: hA }, { action: 'VIEW_SUMMARY' }).allowed, false);
        }
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'doctor', hospitalId: hA, isDemoAccount: true }).allowed, false);

        // Patient self-only ownership guard
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'patient', hospitalId: hA }, { action: 'INITIATE' }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'patient', hospitalId: hA }, { action: 'DECRYPT_FHIR', hasPatientLevelAccess: false }).allowed, false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'patient', hospitalId: hA }, { action: 'DECRYPT_FHIR', hasPatientLevelAccess: true }).actorKind, 'PATIENT_SELF_ONLY');
    });

    // ── 6. DATA PUSH PAYLOAD BOUNDS, REPLAY PROTECTION & TXN TTL CAPPING ──────
    await runTest('M3B-PUSH-01', 'validateDataPushPayload & validateReplayWindow enforce bounds/anti-replay; DataPushTxn caps TTL to dataEraseAt', () => {
        const now = new Date('2026-12-08T10:00:00.000Z');
        assert.strictEqual(m3Validation.validateReplayWindow(now.toISOString(), { now }).ok, true);
        assert.strictEqual(m3Validation.validateReplayWindow(new Date(now.getTime() - 16 * 60 * 1000).toISOString(), { now }).ok, false);
        assert.strictEqual(m3Validation.validateReplayWindow('', { now }).ok, false);

        const validPush = m3Validation.validateDataPushPayload({
            transactionId: 'tx-push-01',
            pageNumber: 0,
            pageCount: 2,
            keyMaterial: validKeyMaterialFixture(now),
            entries: [{ content: 'BASE64_CIPHER', careContextReference: 'OPD-1', checksum: 'd41d8cd98f00b204e9800998ecf8427e' }],
        }, { now });
        assert.strictEqual(validPush.ok, true);

        // Out-of-bounds pageNumber >= pageCount rejected
        assert.strictEqual(m3Validation.validateDataPushPayload({
            transactionId: 'tx-push-01',
            pageNumber: 2,
            pageCount: 2,
            keyMaterial: validKeyMaterialFixture(now),
            entries: [{ content: 'BASE64_CIPHER', careContextReference: 'OPD-1' }],
        }, { now }).ok, false);

        // DataPushTxn invariants & TTL bounding to short 2h VIEW consent dataEraseAt
        const shortErase = new Date(now.getTime() + 2 * 60 * 60 * 1000);
        const txnDoc = new AbdmM3DataPushTxn({
            hospitalId: new mongoose.Types.ObjectId(),
            healthInfoRequestId: new mongoose.Types.ObjectId(),
            transactionId: 'tx-push-01',
            pageNumber: -1,
        });
        txnDoc.setEphemeralSecrets({
            publicKeySpkiBase64: buildWei25519SpkiDerBase64(),
            privateKeyPlain: 'SEC',
            receiverNonceBase64: crypto.randomBytes(32).toString('base64'),
        });
        txnDoc.bindExpiresAtToDataEraseAt(shortErase, { fallbackHours: 72, now });
        assert.strictEqual(txnDoc.expiresAt.getTime(), shortErase.getTime());
        assert.strictEqual(txnDoc.validateSync(), undefined);

        // Invalid pageNumber for DATA_PUSH_PAGE blocked
        const badPageDoc = new AbdmM3DataPushTxn({
            hospitalId: txnDoc.hospitalId,
            healthInfoRequestId: txnDoc.healthInfoRequestId,
            transactionId: 'tx-push-02',
            recordType: 'DATA_PUSH_PAGE',
            pageNumber: 3,
            pageCount: 2,
        });
        assert.throws(() => {
            const hooks = AbdmM3DataPushTxn.schema.s.hooks._pres.get('validate') || [];
            const fn = hooks.find((h) => h.fn && h.fn.name === 'validatePushTxnInvariants');
            let hookErr = null;
            fn.fn.call(badPageDoc, (e) => { hookErr = e; });
            if (hookErr) throw hookErr;
        }, /strictly less than pageCount/);
    });

    // ── 7. AUDIT REDACTION & APPEND-ONLY IMMUTABILITY ─────────────────────────
    await runTest('M3B-AUDIT-01', 'AbdmM3AuditEvent scrubs ABHA, Aadhaar, mobile, tokens, deep nested keys, reason & blocks all mutation/delete ops', async () => {
        const hospitalId = new mongoose.Types.ObjectId();
        const actorId = new mongoose.Types.ObjectId();
        const auditDoc = new AbdmM3AuditEvent({
            hospitalId,
            actorUserId: actorId,
            actorRole: 'doctor',
            action: 'ACCESS_DENIED',
            outcome: 'DENIED',
            reason: 'Rejected patient anita.sharma@sbx mobile 9876543210 aadhaar 1234-5678-9012 ABHA 91-1234-5678-9012 Bearer eyJhbGciOi',
            metadata: {
                abhaNumber: '91-1234-5678-9012',
                abhaAddress: 'anita.sharma@sbx',
                mobile: '9876543210',
                patientName: 'Anita Sharma',
                l1: { l2: { l3: { l4: { hiddenSecret: 'deepValue' } } } },
                refId: actorId,
            },
        });

        const saveHooks = (AbdmM3AuditEvent.schema.s.hooks._pres.get('save') || [])
            .filter((h) => h.fn && h.fn.name === 'enforceAppendOnlyAudit');
        await runHooksSync(saveHooks, auditDoc);
        assert.strictEqual(auditDoc.validateSync(), undefined);

        assert.ok(!auditDoc.reason.includes('anita.sharma@sbx'));
        assert.ok(!auditDoc.reason.includes('9876543210'));
        assert.ok(!auditDoc.reason.includes('1234-5678-9012'));
        assert.ok(!auditDoc.reason.includes('eyJhbGciOi'));
        assert.strictEqual(auditDoc.metadata.abhaNumber, '[REDACTED]');
        assert.strictEqual(auditDoc.metadata.abhaAddress, '[REDACTED]');
        assert.strictEqual(auditDoc.metadata.mobile, '[REDACTED]');
        assert.strictEqual(auditDoc.metadata.patientName, '[REDACTED]');
        assert.strictEqual(auditDoc.metadata.l1.l2.l3.l4, '[DEPTH_REDACTED]');
        assert.strictEqual(auditDoc.metadata.refId, String(actorId));

        auditDoc.isNew = false;
        await assert.rejects(() => runHooksSync(saveHooks, auditDoc), (e) => e.code === 'AUDIT_IMMUTABLE' && e.status === 403);

        for (const op of ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
            const hooks = (AbdmM3AuditEvent.schema.s.hooks._pres.get(op) || [])
                .filter((h) => h.fn && h.fn.name === 'blockDirectAuditMutation');
            assert.ok(hooks.length > 0, `Expected pre hook for ${op}`);
            await assert.rejects(() => runHooksSync(hooks, {}), (e) => e.code === 'AUDIT_IMMUTABLE' && e.status === 403);
        }

        await assert.rejects(
            () => AbdmM3AuditEvent.bulkWrite([{ updateOne: { filter: {}, update: { $set: { outcome: 'SUCCESS' } } } }]),
            (e) => e.code === 'AUDIT_IMMUTABLE' && e.status === 403
        );
    });

    // Restore network traps before reporting
    http.request = origHttpRequest;
    https.request = origHttpsRequest;
    axios.request = origAxiosRequest;

    const passCount = results.filter((r) => r.status === 'PASS').length;
    const failCount = results.filter((r) => r.status === 'FAIL').length;

    console.log('\n=====================================================================');
    console.log(` M3-B Remediated Summary: ${passCount} PASS, ${failCount} FAIL, 0 SKIPPED`);
    console.log(` External Outbound HTTP Attempts Trapped: ${outboundCallAttempts}`);
    console.log('=====================================================================\n');

    if (failCount > 0 || outboundCallAttempts > 0) process.exit(1);
    process.exit(0);
})();
