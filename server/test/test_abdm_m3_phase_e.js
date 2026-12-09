'use strict';
/**
 * test_abdm_m3_phase_e.js
 *
 * Comprehensive Offline Automated Test Suite for ABDM HIE-CM v3 Milestone 3 Phase E
 * (Fidelius Cryptography & M3-D Audit Remediation).
 *
 * Covers:
 *   1. Official mgrmtech/fidelius-cli README reference vector verification (sender/requester pubkeys,
 *      ECDH shared secret, nonce XOR HKDF-SHA256 + AES-256-GCM ciphertext, decryption & MD5 checksum,
 *      244-byte BouncyCastle short-Weierstrass Curve25519 X.509 SPKI DER wrapping)
 *   2. Public-key validation: canonical 309B SPKI & 65B raw uncompressed points; rejection of Montgomery
 *      X25519 OID 1.3.101.110, wrong SPKI OIDs, compressed points, off-curve points, infinity & order-8 torsion
 *   3. Private-scalar validation, 32B zero-padded ECDH shared secret, nonce XOR bounds & random trials
 *   4. AES-256-GCM auth tag verification, tampered ciphertext/tag/nonce, MD5 mismatch & invalid format
 *   5. Envelope validation & decryption boundary: missing checksum, bad media, non-JSON payload,
 *      oversized entry ciphertext, unauthorized care context, expired HIU/sender keys, purged key vault
 *   6. Config/runtime fail-closed gates: missing/invalid ABDM_TOKEN_ENCRYPTION_KEY, ABDM_M3_FIDELIUS_ENABLED=false,
 *      ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS authorization check
 *   7. Full Express HTTP POST /api/abdm/m3/data-push end-to-end encrypted intake -> M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1
 *      encrypted at rest, status RECEIVED (never COMPLETED), 0 AbdmM3RetrievedRecord writes, duplicate idempotency,
 *      cross-tenant txn isolation, consent revocation mid-transfer + key vault purge
 *   8. Zero plaintext/key leakage across responses, .toJSON(), .toObject(), .lean(), and AbdmM3AuditEvent
 *   9. M3-D Audit Remediations: atomic monotonic consent transitions, sticky REVOKED protection,
 *      onConsentStatus full artefactIds cascade & vault purge, patientIdFilter enforcement on
 *      sync/fetch/timeline, HI_REQUEST_DENIED audit emission, M1/M2 hip.service.js untouched
 *
 * Strictly offline: NODE_ENV=test, external HTTP/HTTPS/Axios trapped (0 external calls), zero DB connections.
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
process.env.ABDM_CLIENT_ID = 'sbx_m3e_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_m3e_secret';
process.env.ABDM_HIU_ID = 'HOSP_A_HIU';
process.env.ABDM_BRIDGE_URL = 'https://bridge.example.org';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Stub tenant DB middleware before route/app imports so zero Mongo connections open
const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

// Outbound HTTP/HTTPS/Axios network trap — ONLY 127.0.0.1 ephemeral local Express/JWKS requests allowed
let externalOutboundAttempts = 0;
const origHttpRequest = http.request;
const origHttpsRequest = https.request;
const origAxiosRequest = axios.request;

function isLocalhostTarget(optionsOrUrl) {
    const raw = typeof optionsOrUrl === 'string'
        ? optionsOrUrl
        : (optionsOrUrl && (optionsOrUrl.href || optionsOrUrl.host || optionsOrUrl.hostname || ''));
    return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(String(raw)) || raw === '127.0.0.1' || raw === 'localhost';
}

http.request = function guardedHttp(urlOrOpts, ...rest) {
    if (!isLocalhostTarget(urlOrOpts)) {
        externalOutboundAttempts += 1;
        throw new Error(`Blocked external http.request: ${typeof urlOrOpts === 'string' ? urlOrOpts : (urlOrOpts && urlOrOpts.host)}`);
    }
    return origHttpRequest.call(this, urlOrOpts, ...rest);
};
https.request = function guardedHttps(urlOrOpts, ...rest) {
    externalOutboundAttempts += 1;
    throw new Error(`Blocked external https.request: ${typeof urlOrOpts === 'string' ? urlOrOpts : (urlOrOpts && urlOrOpts.host)}`);
};
axios.request = function guardedAxios(cfg) {
    if (!isLocalhostTarget(cfg && cfg.url)) {
        externalOutboundAttempts += 1;
        return Promise.reject(new Error(`Blocked external axios.request: ${cfg && cfg.url}`));
    }
    return origAxiosRequest.call(this, cfg);
};

const { JWT_SECRET } = require('../src/config/jwt');
const abdmClient = require('../src/modules/abdm/abdm.client');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const m3Gateway = require('../src/modules/abdm/m3/m3.gateway.service');
const m3Consent = require('../src/modules/abdm/m3/m3.consent.service');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3Routes = require('../src/modules/abdm/m3/m3.routes');

const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const PatientAuth = require('../src/models/patientAuth.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

// Official mgrmtech/fidelius-cli README reference test vectors (BouncyCastle Curve25519 Wei25519)
const FIDELIUS_CLI_OFFICIAL_VECTOR = Object.freeze({
    senderNonce: 'lmXgblZwotx+DfBgKJF0lZXtAXgBEYr5khh79Zytr2Y=',
    requesterNonce: '6uj1RdDUbcpI3lVMZvijkMC8Te20O4Bcyz0SyivX8Eg=',
    senderPrivateKey: 'AYhVZpbVeX4KS5Qm/W0+9Ye2q3rnVVGmqRICmseWni4=',
    senderPublicKeyRaw: 'BABVt+mpRLMXiQpIfEq6bj8hlXsdtXIxLsspmMgLNI1SR5mHgDVbjHO2A+U4QlMddGzqyEidzm1AkhtSxSO2Ahg=',
    requesterPrivateKey: 'DMxHPri8d7IT23KgLk281zZenMfVHSdeamq0RhwlIBk=',
    requesterPublicKeyRaw: 'BAheD5rUqTy4V5xR4/6HWmYpopu5CO+KO8BECS0udNqUTSNo91TIqIIy1A4Vh+F94c+n9vAcwXU2bGcfsI5f69Y=',
    plaintext: "Wormtail should never have been Potter cottage's secret keeper.",
    expectedCiphertext: 'pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw==',
});

// Order-2 torsion point on Wei25519 mapped from Montgomery u=0, v=0 (x = A_mont/3 mod P, y = 0)
const WEI25519_TORSION_POINT_B64 = 'BCqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrSRRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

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

function makeQuery(resolver) {
    const q = {
        _selectFields: null,
        _lean: false,
        select(fields) { q._selectFields = fields; return q; },
        sort() { return q; },
        limit() { return q; },
        lean() { q._lean = true; return q; },
        then(resolve, reject) {
            return Promise.resolve().then(() => resolver({ selectFields: q._selectFields, lean: q._lean })).then(resolve, reject);
        },
        catch(reject) {
            return Promise.resolve().then(() => resolver({ selectFields: q._selectFields, lean: q._lean })).catch(reject);
        },
    };
    return q;
}

function httpJson(port, method, reqPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : '';
        const hdrs = { ...headers };
        if (body !== null) {
            hdrs['Content-Type'] = 'application/json';
            hdrs['Content-Length'] = Buffer.byteLength(raw);
        }
        const req = origHttpRequest({
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers: hdrs,
        }, (res) => {
            let chunks = '';
            res.on('data', (c) => { chunks += c; });
            res.on('end', () => {
                let parsed = chunks;
                try { parsed = JSON.parse(chunks); } catch (_) {}
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(raw);
        req.end();
    });
}

function signAuthUser(user) {
    if (user.role === 'patient') {
        return jwt.sign({ patientId: user._id, hospitalId: user.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
    }
    return jwt.sign({ userId: user._id, hospitalId: user.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
}

function matchFilter(doc, filter = {}) {
    if (!filter || typeof filter !== 'object') return true;
    for (const [k, v] of Object.entries(filter)) {
        if (k === '$or') {
            if (!Array.isArray(v) || !v.some((sub) => matchFilter(doc, sub))) return false;
            continue;
        }
        const docVal = k.includes('.') ? k.split('.').reduce((acc, part) => (acc ? acc[part] : undefined), doc) : doc[k];
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
            if (Array.isArray(v.$in)) {
                if (!v.$in.map(String).includes(String(docVal))) return false;
            }
            if (Array.isArray(v.$nin)) {
                if (v.$nin.map(String).includes(String(docVal))) return false;
            }
            if (Object.prototype.hasOwnProperty.call(v, '$ne')) {
                if (String(docVal) === String(v.$ne)) return false;
            }
            continue;
        }
        if (v === null) {
            if (docVal !== null && docVal !== undefined) return false;
        } else if (String(docVal) !== String(v)) {
            return false;
        }
    }
    return true;
}

async function main() {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 (HIU) Phase E — Fidelius Cryptography & M3-D Audit Suite');
    console.log('=====================================================================\n');

    // ── 1. OFFICIAL FIDELIUS-CLI REFERENCE VECTORS ───────────────────────────
    await runTest('M3E-VEC-01', 'Official mgrmtech/fidelius-cli README vectors match byte-for-byte across raw 65B and 309B X.509 SPKI DER keys', () => {
        const vec = FIDELIUS_CLI_OFFICIAL_VECTOR;
        assert.strictEqual(m3Crypto.isVerifiedFidelius, true);
        assert.strictEqual(m3Crypto.FIDELIUS_X509_SPKI_HEADER.length, 244);

        // Derive sender & requester public points directly from reference private scalars
        const senderD = m3Crypto.parsePrivateKey(vec.senderPrivateKey);
        const reqD = m3Crypto.parsePrivateKey(vec.requesterPrivateKey);
        const senderPt = m3Crypto.mulPoint(senderD, m3Crypto.CURVE_G);
        const reqPt = m3Crypto.mulPoint(reqD, m3Crypto.CURVE_G);

        assert.strictEqual(m3Crypto.mulPoint(m3Crypto.CURVE_N, senderPt), null, '[N]senderPt must equal point at infinity');
        assert.notStrictEqual(m3Crypto.mulPoint(m3Crypto.CURVE_H, senderPt), null, '[H]senderPt must not vanish');

        assert.strictEqual(m3Crypto.encodeUncompressedPoint(senderPt).toString('base64'), vec.senderPublicKeyRaw);
        assert.strictEqual(m3Crypto.encodeUncompressedPoint(reqPt).toString('base64'), vec.requesterPublicKeyRaw);

        // X.509 SPKI DER wrapping must yield exact 309-byte Base64 accepted by validateKeyMaterial
        const senderX509 = m3Crypto.encodeX509PublicKey(senderPt).toString('base64');
        const reqX509 = m3Crypto.encodeX509PublicKey(reqPt).toString('base64');
        assert.strictEqual(Buffer.from(senderX509, 'base64').length, 309);
        assert.strictEqual(Buffer.from(reqX509, 'base64').length, 309);

        const futureIso = new Date(Date.now() + 3600000).toISOString();
        const kmCheck = m3Validation.validateKeyMaterial({
            cryptoAlg: 'ECDH',
            curve: 'Curve25519',
            dhPublicKey: { expiry: futureIso, parameters: m3Crypto.KEY_PARAMETERS, keyValue: reqX509 },
            nonce: vec.requesterNonce,
        });
        assert.strictEqual(kmCheck.ok, true, `X.509 SPKI public key failed validateKeyMaterial: ${kmCheck.errors.join('; ')}`);

        // Reference ECDH symmetry: [senderD]reqPt == [reqD]senderPt
        const ssSender = m3Crypto.deriveSharedSecret({
            privateKeyBase64: vec.senderPrivateKey,
            peerPublicKeyBase64: vec.requesterPublicKeyRaw,
        });
        const ssReq = m3Crypto.deriveSharedSecret({
            privateKeyBase64: vec.requesterPrivateKey,
            peerPublicKeyBase64: senderX509,
        });
        assert.strictEqual(ssSender.length, 32);
        assert.strictEqual(Buffer.compare(ssSender, ssReq), 0, 'Shared secret symmetry failed');

        // Exact ciphertext match against official fidelius-cli output
        const encOut = m3Crypto.encryptPayload({
            plaintext: vec.plaintext,
            senderPrivateKeyBase64: vec.senderPrivateKey,
            requesterPublicKeyBase64: reqX509,
            senderNonceBase64: vec.senderNonce,
            receiverNonceBase64: vec.requesterNonce,
        });
        assert.strictEqual(encOut.encryptedDataBase64, vec.expectedCiphertext, 'Ciphertext must match mgrmtech/fidelius-cli byte-for-byte');
        assert.strictEqual(encOut.checksumMd5, crypto.createHash('md5').update(vec.plaintext, 'utf8').digest('hex'));

        // Exact decryption match from both raw 65B and 309B X.509 SPKI sender keys
        for (const sPub of [vec.senderPublicKeyRaw, senderX509]) {
            const decOut = m3Crypto.decryptPayload({
                encryptedDataBase64: vec.expectedCiphertext,
                senderPublicKeyBase64: sPub,
                requesterPrivateKeyBase64: vec.requesterPrivateKey,
                senderNonceBase64: vec.senderNonce,
                receiverNonceBase64: vec.requesterNonce,
                expectedChecksumMd5: encOut.checksumMd5,
            });
            assert.strictEqual(decOut.plaintextUtf8, vec.plaintext);
            assert.strictEqual(decOut.checksumVerified, true);
        }
    });

    // ── 2. CURVE25519 KEY VALIDATION, FORMAT ERRORS & EPHEMERAL ROUNDTRIPS ───
    await runTest('M3E-CURVE-01', 'Validates Wei25519 keygen, rejects X25519, wrong OIDs, compressed/off-curve/torsion points & bad scalars', async () => {
        // Run 6 fresh keypair generations & roundtrips to verify 253-bit scalar mask + leading-zero 32B padding
        for (let i = 0; i < 6; i += 1) {
            const a = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
            const b = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
            assert.strictEqual(a.isVerifiedFidelius, true);
            assert.strictEqual(Buffer.from(a.x509PublicKeyBase64, 'base64').length, 309);
            assert.strictEqual(Buffer.from(a.publicKeyRawBase64, 'base64').length, 65);
            assert.notStrictEqual(a.privateKeyPlain, b.privateKeyPlain);

            const sampleJson = JSON.stringify({ resourceType: 'Bundle', trial: i });
            const enc = m3Crypto.encryptPayload({
                plaintext: sampleJson,
                senderPrivateKeyBase64: b.privateKeyPlain,
                requesterPublicKeyBase64: a.keyMaterial.dhPublicKey.keyValue,
                senderNonceBase64: b.keyMaterial.nonce,
                receiverNonceBase64: a.receiverNonceBase64,
            });
            const dec = m3Crypto.decryptPayload({
                encryptedDataBase64: enc.encryptedDataBase64,
                senderPublicKeyBase64: b.publicKeyRawBase64,
                requesterPrivateKeyBase64: a.privateKeyPlain,
                senderNonceBase64: b.keyMaterial.nonce,
                receiverNonceBase64: a.receiverNonceBase64,
                expectedChecksumMd5: enc.checksumMd5,
            });
            assert.strictEqual(dec.plaintextUtf8, sampleJson);
        }

        // Montgomery X25519 SPKI (OID 1.3.101.110) must be rejected
        const { publicKey: x25519Pub } = crypto.generateKeyPairSync('x25519');
        const x25519B64 = x25519Pub.export({ format: 'der', type: 'spki' }).toString('base64');
        assert.throws(() => m3Crypto.parsePublicKey(x25519B64), (e) => e.code === 'INCOMPATIBLE_MONTGOMERY_KEY');

        // Prime256v1 (P-256) SPKI has wrong length -> INVALID_PUBLIC_KEY_FORMAT
        const { publicKey: p256Pub } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const p256B64 = p256Pub.export({ format: 'der', type: 'spki' }).toString('base64');
        assert.throws(() => m3Crypto.parsePublicKey(p256B64), (e) => e.code === 'INVALID_PUBLIC_KEY_FORMAT');

        // 309-byte SPKI with mutated curve parameter header -> UNSUPPORTED_PUBLIC_KEY_CURVE
        const validSpkiBuf = Buffer.concat([m3Crypto.FIDELIUS_X509_SPKI_HEADER, Buffer.from(FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw, 'base64')]);
        validSpkiBuf[12] ^= 0xff;
        assert.throws(() => m3Crypto.parsePublicKey(validSpkiBuf.toString('base64')), (e) => e.code === 'UNSUPPORTED_PUBLIC_KEY_CURVE');

        // Compressed point (prefix 0x02) -> INVALID_PUBLIC_KEY_ENCODING
        const compressed65 = Buffer.from(FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw, 'base64');
        compressed65[0] = 0x02;
        assert.throws(() => m3Crypto.parsePublicKey(compressed65.toString('base64')), (e) => e.code === 'INVALID_PUBLIC_KEY_ENCODING');

        // Off-curve 65-byte uncompressed point -> INVALID_EC_POINT
        const offCurve = Buffer.from(FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw, 'base64');
        offCurve[64] ^= 0x01;
        assert.throws(() => m3Crypto.parsePublicKey(offCurve.toString('base64')), (e) => e.code === 'INVALID_EC_POINT');

        // On-curve order-2 torsion point [H]P === O -> INVALID_EC_SUBGROUP
        assert.throws(() => m3Crypto.parsePublicKey(WEI25519_TORSION_POINT_B64), (e) => e.code === 'INVALID_EC_SUBGROUP');

        // Negative / out-of-range scalar checks (LOW-CRYPTO-02)
        assert.throws(() => m3Crypto.mulPoint(-1n, m3Crypto.CURVE_G), (e) => e.code === 'INVALID_SCALAR');
        assert.throws(() => m3Crypto.mulPoint(m3Crypto.CURVE_N * m3Crypto.CURVE_H + 1n, m3Crypto.CURVE_G), (e) => e.code === 'INVALID_SCALAR');
        assert.strictEqual(m3Crypto.mulPoint(0n, m3Crypto.CURVE_G), null);

        // Multi-byte UTF-8 and empty string MD5 parity
        const multiUtf8 = 'Patient ₹100 — फ़ाइल UTF8';
        const encUtf8 = m3Crypto.encryptPayload({
            plaintext: multiUtf8,
            senderPrivateKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderPrivateKey,
            requesterPublicKeyBase64: m3Crypto.encodeX509PublicKey(m3Crypto.mulPoint(m3Crypto.parsePrivateKey(FIDELIUS_CLI_OFFICIAL_VECTOR.requesterPrivateKey), m3Crypto.CURVE_G)).toString('base64'),
            senderNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderNonce,
            receiverNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterNonce,
        });
        const decUtf8 = m3Crypto.decryptPayload({
            encryptedDataBase64: encUtf8.encryptedDataBase64,
            senderPublicKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw,
            requesterPrivateKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterPrivateKey,
            senderNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderNonce,
            receiverNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterNonce,
            expectedChecksumMd5: encUtf8.checksumMd5,
        });
        assert.strictEqual(decUtf8.plaintextUtf8, multiUtf8);

        // Fatal UTF-8 rejection (MED-CRYPTO-01): invalid binary octet 0xFF must throw INVALID_UTF8_PLAINTEXT rather than corrupting to U+FFFD
        const badUtf8Buf = Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
        const sharedSecUtf8 = m3Crypto.deriveSharedSecret({
            privateKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderPrivateKey,
            peerPublicKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterPublicKeyRaw,
        });
        const { aesKey: badUtf8Key, iv: badUtf8Iv } = m3Crypto.deriveAesKeyAndIv({
            sharedSecret: sharedSecUtf8,
            senderNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderNonce,
            receiverNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterNonce,
        });
        const badCipher = crypto.createCipheriv('aes-256-gcm', badUtf8Key, badUtf8Iv);
        const badEncCombined = Buffer.concat([badCipher.update(badUtf8Buf), badCipher.final(), badCipher.getAuthTag()]);
        const badMd5 = crypto.createHash('md5').update(badUtf8Buf).digest('hex');
        sharedSecUtf8.fill(0); badUtf8Key.fill(0); badUtf8Iv.fill(0);
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: badEncCombined.toString('base64'),
            senderPublicKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw,
            requesterPrivateKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterPrivateKey,
            senderNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderNonce,
            receiverNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterNonce,
            expectedChecksumMd5: badMd5,
        }), (e) => e.status === 422 && e.code === 'INVALID_UTF8_PLAINTEXT');

        // Private key bounds: 0, >= CURVE_N, wrong length, invalid Base64
        const zeroPriv = Buffer.alloc(32, 0).toString('base64');
        const overNPriv = Buffer.alloc(32, 0xff).toString('base64');
        assert.throws(() => m3Crypto.parsePrivateKey(zeroPriv), (e) => e.code === 'INVALID_PRIVATE_KEY');
        assert.throws(() => m3Crypto.parsePrivateKey(overNPriv), (e) => e.code === 'INVALID_PRIVATE_KEY');
        assert.throws(() => m3Crypto.parsePrivateKey(Buffer.alloc(16, 1).toString('base64')), (e) => e.code === 'INVALID_PRIVATE_KEY');
        assert.throws(() => m3Crypto.parsePrivateKey('not!valid!base64'), (e) => e.code === 'INVALID_BASE64');
    });

    // ── 3. AEAD AUTH TAG, NONCE BOUNDS, CHECKSUMS & ENV FAIL-CLOSED GATES ────
    await runTest('M3E-CRYPTO-02', 'Rejects tampered ciphertext/GCM tag/nonces, MD5 mismatches & missing ABDM_TOKEN_ENCRYPTION_KEY', async () => {
        const hiU = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        const hiP = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        const msg = JSON.stringify({ resourceType: 'Bundle', id: 'auth-test' });
        const enc = m3Crypto.encryptPayload({
            plaintext: msg,
            senderPrivateKeyBase64: hiP.privateKeyPlain,
            requesterPublicKeyBase64: hiU.x509PublicKeyBase64,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
        });

        // Corrupted ciphertext byte -> DECRYPTION_AUTH_FAILED
        const bufCipherTamper = Buffer.from(enc.encryptedDataBase64, 'base64');
        bufCipherTamper[0] ^= 0x01;
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: bufCipherTamper.toString('base64'),
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: enc.checksumMd5,
        }), (e) => e.code === 'DECRYPTION_AUTH_FAILED');

        // Corrupted 16-byte GCM auth tag -> DECRYPTION_AUTH_FAILED
        const bufTagTamper = Buffer.from(enc.encryptedDataBase64, 'base64');
        bufTagTamper[bufTagTamper.length - 1] ^= 0x80;
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: bufTagTamper.toString('base64'),
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: enc.checksumMd5,
        }), (e) => e.code === 'DECRYPTION_AUTH_FAILED');

        // Wrong receiver nonce -> DECRYPTION_AUTH_FAILED
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: enc.encryptedDataBase64,
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: crypto.randomBytes(32).toString('base64'),
            expectedChecksumMd5: enc.checksumMd5,
        }), (e) => e.code === 'DECRYPTION_AUTH_FAILED');

        // Wrong requester private key -> DECRYPTION_AUTH_FAILED
        const wrongKey = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: enc.encryptedDataBase64,
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: wrongKey.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: enc.checksumMd5,
        }), (e) => e.code === 'DECRYPTION_AUTH_FAILED');

        // Invalid nonce length (!= 32 bytes) -> INVALID_NONCE_LENGTH
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: enc.encryptedDataBase64,
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: crypto.randomBytes(16).toString('base64'),
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: enc.checksumMd5,
        }), (e) => e.code === 'INVALID_NONCE_LENGTH');

        // Too-short ciphertext (< 16 bytes) -> INVALID_CIPHERTEXT_LENGTH
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: crypto.randomBytes(12).toString('base64'),
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
        }), (e) => e.code === 'INVALID_CIPHERTEXT_LENGTH');

        // Wrong MD5 checksum -> CHECKSUM_MISMATCH; malformed checksum -> INVALID_CHECKSUM_FORMAT
        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: enc.encryptedDataBase64,
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: '0'.repeat(32),
        }), (e) => e.code === 'CHECKSUM_MISMATCH');

        assert.throws(() => m3Crypto.decryptPayload({
            encryptedDataBase64: enc.encryptedDataBase64,
            senderPublicKeyBase64: hiP.x509PublicKeyBase64,
            requesterPrivateKeyBase64: hiU.privateKeyPlain,
            senderNonceBase64: hiP.keyMaterial.nonce,
            receiverNonceBase64: hiU.receiverNonceBase64,
            expectedChecksumMd5: 'not-md5',
        }), (e) => e.code === 'INVALID_CHECKSUM_FORMAT');

        // Missing ABDM_TOKEN_ENCRYPTION_KEY in non-dev or disabled ABDM_M3_FIDELIUS_ENABLED -> fail closed
        const savedEncKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        const savedFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;
        try {
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = 'short';
            assert.strictEqual(m3Crypto.isCryptoRuntimeReady(), false);
            assert.strictEqual(m3Config.getM3ReadinessReport().fideliusInteropVerified, false);

            process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedEncKey;
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            assert.strictEqual(m3Config.getM3ReadinessReport().fideliusInteropVerified, false);
        } finally {
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedEncKey;
            if (savedFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = savedFlag;
        }
    });

    // ── 4. END-TO-END HTTP DATA PUSH DECRYPTION & NEGATIVE BOUNDARY CASES ────
    await runTest('M3E-PUSH-01', 'End-to-end M3 HI request -> callback -> Fidelius push decryption -> boundary rest storage & negative gates', async () => {
        const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const jwkPub = rsaPub.export({ format: 'jwk' });
        jwkPub.kid = 'm3e-hip-k1';
        jwkPub.use = 'sig';
        jwkPub.alg = 'RS256';

        const jwksServer = http.createServer((req, res) => {
            if (req.url === '/certs') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ keys: [jwkPub] }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((r) => jwksServer.listen(0, '127.0.0.1', r));
        const localJwksUrl = `http://127.0.0.1:${jwksServer.address().port}/certs`;

        const app = express();
        app.use(express.json({ limit: '5mb' }));
        app.post(m3Routes.dataPushPath, m3Routes.verifyM3DataPush, m3Routes.m3DataPushHandler);
        app.use('/api/abdm/m3', m3Routes.m3Router);
        const apiServer = await new Promise((r) => {
            const s = app.listen(0, '127.0.0.1', () => r(s));
        });
        const port = apiServer.address().port;

        const hospAId = new mongoose.Types.ObjectId();
        const hospBId = new mongoose.Types.ObjectId();
        const patientAId = new mongoose.Types.ObjectId();
        const docA = { _id: new mongoose.Types.ObjectId(), role: 'doctor', hospitalId: hospAId, name: 'Dr M3E', registrationNumber: 'NMC-M3E-1', status: 'Active', isActive: true };
        const docB = { _id: new mongoose.Types.ObjectId(), role: 'doctor', hospitalId: hospBId, name: 'Dr Other', registrationNumber: 'NMC-M3E-2', status: 'Active', isActive: true };

        let artStore = [];
        let hiReqStore = [];
        let txnStore = [];
        let auditStore = [];
        let retrievedCreates = 0;

        const origHospFindOne = Hospital.findOne;
        const origHospFindById = Hospital.findById;
        const origUserFindOne = User.findOne;
        const origUserFindById = User.findById;
        const origUserUpdateOne = User.updateOne;
        const origRoleFindById = Role.findById;
        const origRoleFindOne = Role.findOne;
        const origPatAuthFindOne = PatientAuth.findOne;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtSave = AbdmM3ConsentArtefact.prototype.save;
        const origHIFindOne = AbdmM3HealthInfoRequest.findOne;
        const origHIFind = AbdmM3HealthInfoRequest.find;
        const origHIFindOneAndUpdate = AbdmM3HealthInfoRequest.findOneAndUpdate;
        const origHIUpdateOne = AbdmM3HealthInfoRequest.updateOne;
        const origHISave = AbdmM3HealthInfoRequest.prototype.save;
        const origTxnFindOne = AbdmM3DataPushTxn.findOne;
        const origTxnSave = AbdmM3DataPushTxn.prototype.save;
        const origTxnUpdateOne = AbdmM3DataPushTxn.updateOne;
        const origTxnUpdateMany = AbdmM3DataPushTxn.updateMany;
        const origAuditCreate = AbdmM3AuditEvent.recordEvent;
        const origAuditFind = AbdmM3AuditEvent.find;
        const origRecCount = AbdmM3RetrievedRecord.countDocuments;
        const origRecCreate = AbdmM3RetrievedRecord.create;
        const origAbdmCall = abdmClient.call;

        const savedPushJwks = process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
        const savedPushIss = process.env.ABDM_M3_DATA_PUSH_ISSUER;
        const savedPushAud = process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
        const savedAllowedClients = process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;

        try {
            process.env.ABDM_M3_DATA_PUSH_JWKS_URL = localJwksUrl;
            process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://dev.abdm.gov.in/auth';
            process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'abdm-hiecm';
            process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = 'TRUSTED_HIP_PUSH_CLIENT';

            const docRoleA = { _id: new mongoose.Types.ObjectId(), name: 'doctor', hospitalId: hospAId, permissions: ['patient_view', 'abdm_hiu_manage'] };
            const docRoleB = { _id: new mongoose.Types.ObjectId(), name: 'doctor', hospitalId: hospBId, permissions: ['patient_view', 'abdm_hiu_manage'] };
            Hospital.findOne = (q = {}) => makeQuery(() => {
                const hid = String(q._id || '');
                if (hid === String(hospAId)) return { _id: hospAId, name: 'City Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_A_HIU' } };
                if (hid === String(hospBId)) return { _id: hospBId, name: 'Other Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_B_HIU' } };
                return null;
            });
            Hospital.findById = (id) => makeQuery(() => {
                const hid = String(id || '');
                if (hid === String(hospAId)) return { _id: hospAId, name: 'City Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_A_HIU' } };
                if (hid === String(hospBId)) return { _id: hospBId, name: 'Other Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_B_HIU' } };
                return null;
            });
            User.findOne = (q = {}) => makeQuery(() => {
                if (String(q._id) === String(docA._id)) return docA;
                if (String(q._id) === String(docB._id)) return docB;
                return null;
            });
            User.findById = (id) => makeQuery(() => {
                if (String(id) === String(docA._id)) return docA;
                if (String(id) === String(docB._id)) return docB;
                return null;
            });
            User.updateOne = async () => ({ modifiedCount: 1 });
            Role.findById = (id) => makeQuery(() => {
                if (String(id) === String(docRoleA._id)) return docRoleA;
                if (String(id) === String(docRoleB._id)) return docRoleB;
                return docRoleA;
            });
            Role.findOne = (q = {}) => makeQuery(() => (
                String(q.hospitalId || '') === String(hospBId) ? docRoleB : docRoleA
            ));
            PatientAuth.findOne = () => makeQuery(() => null);

            AbdmM3ConsentArtefact.findOne = (filter = {}) => makeQuery(() => artStore.find((d) => matchFilter(d, filter)) || null);
            AbdmM3ConsentArtefact.prototype.save = async function () {
                const idx = artStore.findIndex((d) => String(d._id) === String(this._id));
                if (idx >= 0) artStore[idx] = this;
                else artStore.push(this);
                return this;
            };
            AbdmM3HealthInfoRequest.findOne = (filter = {}) => makeQuery(() => hiReqStore.find((d) => matchFilter(d, filter)) || null);
            AbdmM3HealthInfoRequest.find = (filter = {}) => makeQuery(() => hiReqStore.filter((d) => matchFilter(d, filter)));
            AbdmM3HealthInfoRequest.findOneAndUpdate = async (filter = {}, update = {}) => {
                const doc = hiReqStore.find((d) => matchFilter(d, filter));
                if (!doc) return null;
                if (update.$set) Object.assign(doc, update.$set);
                if (update.$addToSet && update.$addToSet.receivedPages !== undefined && !doc.receivedPages.includes(update.$addToSet.receivedPages)) {
                    doc.receivedPages.push(update.$addToSet.receivedPages);
                }
                return doc;
            };
            AbdmM3HealthInfoRequest.updateOne = async (filter = {}, update = {}) => {
                const doc = hiReqStore.find((d) => matchFilter(d, filter));
                if (!doc) return { modifiedCount: 0 };
                if (update.$set) Object.assign(doc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3HealthInfoRequest.prototype.save = async function () {
                const idx = hiReqStore.findIndex((d) => String(d._id) === String(this._id));
                if (idx >= 0) hiReqStore[idx] = this;
                else hiReqStore.push(this);
                return this;
            };
            AbdmM3DataPushTxn.findOne = (filter = {}) => makeQuery(() => txnStore.find((d) => matchFilter(d, filter)) || null);
            AbdmM3DataPushTxn.prototype.save = async function () {
                if (this.recordType === 'DATA_PUSH_PAGE') {
                    const conflict = txnStore.find((p) => p.recordType === 'DATA_PUSH_PAGE' && p.transactionId === this.transactionId && (p.pageNumber === this.pageNumber || (this.pushRequestId && p.pushRequestId === this.pushRequestId)));
                    if (conflict) {
                        const err = new Error('Duplicate key');
                        err.code = 11000;
                        throw err;
                    }
                }
                txnStore.push(this);
                return this;
            };
            AbdmM3DataPushTxn.updateOne = async (filter = {}, update = {}) => {
                const doc = txnStore.find((t) => matchFilter(t, filter));
                if (!doc) return { modifiedCount: 0 };
                if (update.$set) Object.assign(doc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3DataPushTxn.updateMany = async (filter = {}, update = {}) => {
                let count = 0;
                for (const t of txnStore) {
                    if (matchFilter(t, filter)) {
                        if (update.$set) Object.assign(t, update.$set);
                        count += 1;
                    }
                }
                return { modifiedCount: count };
            };
            AbdmM3AuditEvent.recordEvent = async (evt) => {
                const doc = new AbdmM3AuditEvent({
                    ...evt,
                    reason: AbdmM3AuditEvent.sanitizeAuditString(evt.reason, 500),
                    metadata: AbdmM3AuditEvent.sanitizeAuditMetadata(evt.metadata) || {},
                    occurredAt: new Date(),
                });
                auditStore.push(doc);
                return doc;
            };
            AbdmM3AuditEvent.find = (filter = {}) => makeQuery(() => auditStore.filter((e) => matchFilter(e, filter)));
            AbdmM3RetrievedRecord.countDocuments = async () => retrievedCreates;
            AbdmM3RetrievedRecord.create = async () => { retrievedCreates += 1; return {}; };
            abdmClient.call = async () => ({ status: 202, data: {} });

            const now = Date.now();
            const art = new AbdmM3ConsentArtefact({
                hospitalId: hospAId,
                patientId: patientAId,
                patientModel: 'User',
                consentId: 'art-m3e-1',
                hiu: { id: 'HOSP_A_HIU' },
                hip: { id: 'HIP_LAB_1', name: 'Metro Lab' },
                status: 'GRANTED',
                purpose: { code: 'CAREMGT' },
                hiTypes: ['OPConsultation', 'DiagnosticReport'],
                careContexts: [{ patientReference: 'PAT-1', careContextReference: 'OPD-VISIT-1' }],
                permission: {
                    accessMode: 'VIEW',
                    dateRange: { from: new Date(now - 7 * 86400000), to: new Date(now - 1000) },
                    dataEraseAt: new Date(now + 10 * 86400000),
                    frequency: { unit: 'DAY', value: 1, repeats: 5 },
                },
            });
            await art.save();

            // 1. Initiate HI Transfer using default verified M3-E Fidelius crypto (NO injected provider!)
            const hiRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/request', {
                consentId: 'art-m3e-1',
                requestedHiTypes: ['OPConsultation'],
                careContextReferences: ['OPD-VISIT-1'],
            }, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(hiRes.status, 202);
            assert.strictEqual(hiRes.body.data.healthInfoRequest.status, 'REQUESTED');
            const correlationId = hiRes.body.data.requestId;

            const vault = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT');
            assert.ok(vault, 'EPHEMERAL_KEY_VAULT saved encrypted');
            assert.ok(vault.ephemeralPrivateKeyEncrypted.startsWith('v2:'));
            assert.ok(vault.receiverNonceEncrypted.startsWith('v2:'));
            const vaultSecrets = vault.getDecryptedEphemeralSecrets();
            assert.ok(vaultSecrets && vaultSecrets.privateKeyPlain && vaultSecrets.receiverNonceBase64);

            // 2. Callback assigns Gateway transactionId
            await m3Callbacks.onHealthInfoHiuRequest({
                hiuId: 'HOSP_A_HIU',
                body: {
                    response: { requestId: correlationId },
                    hiRequest: { transactionId: 'txn-m3e-100', sessionStatus: 'ACKNOWLEDGED' },
                },
            });
            assert.strictEqual(hiReqStore[0].status, 'ACKNOWLEDGED');
            assert.strictEqual(hiReqStore[0].transactionId, 'txn-m3e-100');

            // Helper to sign HIP push JWTs
            const signHipJwt = (clientId = 'TRUSTED_HIP_PUSH_CLIENT') => jwt.sign(
                { clientId, iss: 'https://dev.abdm.gov.in/auth', aud: 'abdm-hiecm' },
                rsaPriv,
                { algorithm: 'RS256', expiresIn: '5m', keyid: 'm3e-hip-k1' }
            );
            const validJwt = signHipJwt('TRUSTED_HIP_PUSH_CLIENT');
            const rogueClientJwt = signHipJwt('UNTRUSTED_ROGUE_CLIENT');

            // Peer HIP generates its ephemeral Wei25519 key pair & encrypts 2 FHIR Bundles across 2 pages
            const hipKm = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
            const bundle0Plain = JSON.stringify({ resourceType: 'Bundle', id: 'm3e-op-bundle-0', type: 'document', secretMarker: 'SENSITIVE_PHI_DIAGNOSIS_XYZ' });
            const bundle1Plain = JSON.stringify({ resourceType: 'Bundle', id: 'm3e-op-bundle-1', type: 'document', secretMarker: 'SENSITIVE_PHI_MEDICATION_ABC' });
            const enc0 = m3Crypto.encryptPayload({
                plaintext: bundle0Plain,
                senderPrivateKeyBase64: hipKm.privateKeyPlain,
                requesterPublicKeyBase64: vault.ephemeralPublicKeySpkiBase64,
                senderNonceBase64: hipKm.keyMaterial.nonce,
                receiverNonceBase64: vaultSecrets.receiverNonceBase64,
            });
            const enc1 = m3Crypto.encryptPayload({
                plaintext: bundle1Plain,
                senderPrivateKeyBase64: hipKm.privateKeyPlain,
                requesterPublicKeyBase64: vault.ephemeralPublicKeySpkiBase64,
                senderNonceBase64: hipKm.keyMaterial.nonce,
                receiverNonceBase64: vaultSecrets.receiverNonceBase64,
            });

            // 3. Unauthorized clientId in allowedClients rejected 403 DATA_PUSH_CLIENT_FORBIDDEN
            const badClientRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${rogueClientJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(badClientRes.status, 403);
            assert.strictEqual(badClientRes.body.error.errorCode, 'DATA_PUSH_CLIENT_FORBIDDEN');

            // 4. Negative envelope validation cases BEFORE clean push (zero pages stored, request stays ACKNOWLEDGED)
            // 4a. Missing checksum -> 400 MISSING_ENTRY_CHECKSUM
            const noChecksumRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(noChecksumRes.status, 400);
            assert.strictEqual(noChecksumRes.body.error.errorCode, 'MISSING_ENTRY_CHECKSUM');

            // 4b. Checksum mismatch -> 422 CHECKSUM_MISMATCH
            const badChecksumRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: 'f'.repeat(32), careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(badChecksumRes.status, 422);
            assert.strictEqual(badChecksumRes.body.error.errorCode, 'CHECKSUM_MISMATCH');

            // 4c. Unsupported media type -> 422 INVALID_MEDIA_TYPE
            const badMediaRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'text/html' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(badMediaRes.status, 422);
            assert.strictEqual(badMediaRes.body.error.errorCode, 'INVALID_MEDIA_TYPE');

            // 4d. Non-JSON decrypted content -> 422 INVALID_DECRYPTED_JSON_PAYLOAD
            const encNotJson = m3Crypto.encryptPayload({
                plaintext: 'not-valid-json-fhir',
                senderPrivateKeyBase64: hipKm.privateKeyPlain,
                requesterPublicKeyBase64: vault.ephemeralPublicKeySpkiBase64,
                senderNonceBase64: hipKm.keyMaterial.nonce,
                receiverNonceBase64: vaultSecrets.receiverNonceBase64,
            });
            const nonJsonRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: encNotJson.encryptedDataBase64, checksum: encNotJson.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(nonJsonRes.status, 422);
            assert.strictEqual(nonJsonRes.body.error.errorCode, 'INVALID_DECRYPTED_JSON_PAYLOAD');

            // 4e. Unauthorized care context -> 403 UNAUTHORIZED_CARE_CONTEXT
            const badCcRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'UNCONSENTED-VISIT-99', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(badCcRes.status, 403);
            assert.strictEqual(badCcRes.body.error.errorCode, 'UNAUTHORIZED_CARE_CONTEXT');

            // 4f. Entry ciphertext size overflow -> 413 ENTRY_PAYLOAD_TOO_LARGE
            const origMaxCipher = m3Config.maxEntryCiphertextBytes;
            m3Config.maxEntryCiphertextBytes = 24;
            const bigPayloadRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            m3Config.maxEntryCiphertextBytes = origMaxCipher;
            assert.strictEqual(bigPayloadRes.status, 413);
            assert.strictEqual(bigPayloadRes.body.error.errorCode, 'ENTRY_PAYLOAD_TOO_LARGE');

            // 4g. Expired sender dhPublicKey.expiry -> 403 SENDER_KEY_EXPIRED (MED-DATA-01 precedence fix)
            const expiredSenderKm = JSON.parse(JSON.stringify(hipKm.keyMaterial));
            expiredSenderKm.dhPublicKey.expiry = new Date(Date.now() - 10000).toISOString();
            const expSenderRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: expiredSenderKm,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(expSenderRes.status, 403);
            assert.strictEqual(expSenderRes.body.error.errorCode, 'SENDER_KEY_EXPIRED');

            // 4g-ii. Real P-256 / X25519 keys still rejected 400 INVALID_DATA_PUSH_PAYLOAD unconditionally (HIGH-VAL-01)
            const p256SenderKm = JSON.parse(JSON.stringify(hipKm.keyMaterial));
            p256SenderKm.dhPublicKey.keyValue = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
            const badCurveRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: p256SenderKm,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(badCurveRes.status, 400);
            assert.strictEqual(badCurveRes.body.error.errorCode, 'INVALID_DATA_PUSH_PAYLOAD');

            // 4g-iii. Partial multi-entry page failure (1 valid entry + 1 corrupted checksum entry) -> 422 CHECKSUM_MISMATCH with 0 partial storage
            const partialFailRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [
                    { content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' },
                    { content: enc1.encryptedDataBase64, checksum: 'a'.repeat(32), careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' },
                ],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(partialFailRes.status, 422);
            assert.strictEqual(partialFailRes.body.error.errorCode, 'CHECKSUM_MISMATCH');
            assert.strictEqual(txnStore.filter((t) => t.recordType === 'DATA_PUSH_PAGE').length, 0);
            assert.strictEqual(hiReqStore[0].receivedPages.length, 0);

            // 4g-iv. Empty effective careContext scope (artefact.careContexts=[] & hiReq.selectedCareContexts=[]) -> 403 UNAUTHORIZED_CARE_CONTEXT (MED-DATA-01)
            const savedArtCcs = art.careContexts;
            const savedHiCcs = hiReqStore[0].selectedCareContexts;
            art.careContexts = [];
            hiReqStore[0].selectedCareContexts = [];
            const emptyCcRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            art.careContexts = savedArtCcs;
            hiReqStore[0].selectedCareContexts = savedHiCcs;
            assert.strictEqual(emptyCcRes.status, 403);
            assert.strictEqual(emptyCcRes.body.error.errorCode, 'UNAUTHORIZED_CARE_CONTEXT');

            // 4h. Expired HIU ephemeral keyExpiry -> 403 HIU_KEY_EXPIRED
            const origHiuExpiry = hiReqStore[0].keyMaterialPublic.keyExpiry;
            hiReqStore[0].keyMaterialPublic.keyExpiry = new Date(Date.now() - 5000);
            const expHiuRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            hiReqStore[0].keyMaterialPublic.keyExpiry = origHiuExpiry;
            assert.strictEqual(expHiuRes.status, 403);
            assert.strictEqual(expHiuRes.body.error.errorCode, 'HIU_KEY_EXPIRED');

            // Assert no DATA_PUSH_PAGE stored during negative failure checks!
            assert.strictEqual(txnStore.filter((t) => t.recordType === 'DATA_PUSH_PAGE').length, 0);

            // 5. Push real encrypted Page 0 of 2 -> 202 TRANSFERRING + DECRYPTED boundary stored encrypted at rest
            const p0ReqId = crypto.randomUUID();
            const p0Body = {
                transactionId: 'txn-m3e-100',
                pageNumber: 0,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            };
            const p0Res = await httpJson(port, 'POST', m3Routes.dataPushPath, p0Body, {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': p0ReqId,
            });
            assert.strictEqual(p0Res.status, 202);
            assert.strictEqual(p0Res.body.state, 'TRANSFERRING');
            assert.strictEqual(p0Res.body.decryptionStatus, 'DECRYPTED');
            assert.strictEqual(p0Res.body.fideliusStatus, 'DECRYPTED_VERIFIED');
            assert.strictEqual(p0Res.body.fhirValidationStatus, 'PENDING_M3F_FHIR_VALIDATION');
            assert.strictEqual(p0Res.body.verifiedEntryCount, 1);

            // Idempotent retry of Page 0 matches raw inbound envelope SHA-256 cleanly
            const p0Dup = await httpJson(port, 'POST', m3Routes.dataPushPath, p0Body, {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': p0ReqId,
            });
            assert.strictEqual(p0Dup.status, 202);
            assert.strictEqual(p0Dup.body.duplicate, true);
            assert.strictEqual(p0Dup.body.fideliusStatus, 'DECRYPTED_VERIFIED');

            // 6. Push real encrypted Page 1 of 2 -> 202 RECEIVED (never COMPLETED!) and 0 AbdmM3RetrievedRecord writes
            const p1Res = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-100',
                pageNumber: 1,
                pageCount: 2,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc1.encryptedDataBase64, checksum: enc1.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/json' }],
            }, {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(p1Res.status, 202);
            assert.strictEqual(p1Res.body.state, 'RECEIVED');
            assert.strictEqual(p1Res.body.decryptionStatus, 'DECRYPTED');
            assert.strictEqual(p1Res.body.verifiedEntryCount, 1);
            assert.strictEqual(hiReqStore[0].status, 'RECEIVED');
            assert.notStrictEqual(hiReqStore[0].status, 'COMPLETED');
            assert.strictEqual(retrievedCreates, 0, 'M3-E MUST stop strictly before AbdmM3RetrievedRecord / M3-F persistence');

            // Verify boundary storage in DB is encrypted via AbdmLinkToken & holds M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1
            const page0Doc = txnStore.find((t) => t.recordType === 'DATA_PUSH_PAGE' && t.pageNumber === 0);
            assert.ok(page0Doc && page0Doc.encryptedPayloadVault.startsWith('v2:'));
            const decryptedEnvelope = JSON.parse(AbdmLinkToken.decryptToken(page0Doc.encryptedPayloadVault));
            assert.strictEqual(decryptedEnvelope.schemaVersion, 'M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1');
            assert.strictEqual(decryptedEnvelope.fhirValidationStatus, 'PENDING_M3F_FHIR_VALIDATION');
            assert.strictEqual(decryptedEnvelope.entries[0].payload.id, 'm3e-op-bundle-0');
            assert.strictEqual(decryptedEnvelope.entries[0].checksumVerified, true);

            // 7. Cross-tenant access to hospA's txn-m3e-100 from hospB doctor -> 404
            const crossTenantDetail = await httpJson(port, 'GET', '/api/abdm/m3/health-info/requests/txn-m3e-100', null, {
                Authorization: `Bearer ${signAuthUser(docB)}`,
            });
            assert.strictEqual(crossTenantDetail.status, 404);

            // 7b. Consent revocation on fresh in-flight transaction rejects push 403 & purges EPHEMERAL_KEY_VAULT
            const art2 = new AbdmM3ConsentArtefact({
                hospitalId: hospAId,
                patientId: patientAId,
                patientModel: 'User',
                consentId: 'art-m3e-rev-1',
                hiu: { id: 'HOSP_A_HIU' },
                hip: { id: 'HIP_LAB_1', name: 'Metro Lab' },
                status: 'GRANTED',
                purpose: { code: 'CAREMGT' },
                hiTypes: ['OPConsultation'],
                permission: {
                    accessMode: 'VIEW',
                    dateRange: { from: new Date(now - 7 * 86400000), to: new Date(now - 1000) },
                    dataEraseAt: new Date(now + 10 * 86400000),
                    frequency: { unit: 'DAY', value: 1, repeats: 5 },
                },
            });
            await art2.save();
            const hiRes2 = await httpJson(port, 'POST', '/api/abdm/m3/health-info/request', {
                consentId: 'art-m3e-rev-1',
            }, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(hiRes2.status, 202);
            await m3Callbacks.onHealthInfoHiuRequest({
                hiuId: 'HOSP_A_HIU',
                body: { response: { requestId: hiRes2.body.data.requestId }, hiRequest: { transactionId: 'txn-m3e-rev-1', sessionStatus: 'ACKNOWLEDGED' } },
            });
            art2.status = 'REVOKED';
            art2.revokedAt = new Date();
            const revPushRes = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3e-rev-1',
                pageNumber: 0,
                pageCount: 1,
                keyMaterial: hipKm.keyMaterial,
                entries: [{ content: enc0.encryptedDataBase64, checksum: enc0.checksumMd5, careContextReference: 'OPD-VISIT-1', media: 'application/fhir+json' }],
            }, { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(revPushRes.status, 403);
            assert.strictEqual(revPushRes.body.error.errorCode, 'CONSENT_REVOKED_OR_EXPIRED');
            const purgedVault2 = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(hiRes2.body.data.healthInfoRequest._id));
            assert.ok(purgedVault2 && purgedVault2.decryptionStatus === 'PURGED');
            assert.strictEqual(purgedVault2.ephemeralPrivateKeyEncrypted, null);

            // 8. Verify zero leakage in API responses, .toJSON(), .toObject() & audit logs
            const serializedCheck = JSON.stringify({
                hiRes: hiRes.body,
                p0Res: p0Res.body,
                p1Res: p1Res.body,
                vaultJson: vault.toJSON(),
                pageJson: page0Doc.toJSON(),
                audits: auditStore.map((a) => a.toJSON()),
            });
            assert.ok(!serializedCheck.includes('SENSITIVE_PHI_DIAGNOSIS_XYZ'), 'Decrypted PHI must NEVER appear in API responses/toJSON/audits');
            assert.ok(!serializedCheck.includes('SENSITIVE_PHI_MEDICATION_ABC'), 'Decrypted PHI must NEVER appear in API responses/toJSON/audits');
            assert.ok(!serializedCheck.includes(vaultSecrets.privateKeyPlain), 'Ephemeral private key must NEVER appear in serialized/audit outputs');
            assert.ok(!serializedCheck.includes(vaultSecrets.receiverNonceBase64), 'Receiver nonce must NEVER appear in serialized/audit outputs');

            // 9. HIGH-AUTH-01 & LOW-AUTH-02: Strict non-test trust enforcement & opt-in single-use JTI replay check
            const prevNodeEnv = process.env.NODE_ENV;
            const prevEnforceJti = process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI;
            const prevAllowClients = process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
            const prevAud = process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
            const prevIss = process.env.ABDM_M3_DATA_PUSH_ISSUER;
            try {
                process.env.NODE_ENV = 'production';
                // Strict readiness & verifier require all trust parameters in non-test environments
                assert.strictEqual(m3Config.getM3ReadinessReport().dataPushAuthConfigured, true);

                delete process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
                assert.strictEqual(m3Config.getM3ReadinessReport().dataPushAuthConfigured, false);
                await assert.rejects(
                    () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${validJwt}`),
                    (e) => e.status === 503 && e.code === 'DATA_PUSH_AUTH_UNCONFIGURED'
                );

                process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = 'TRUSTED_HIP_PUSH_CLIENT';
                delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
                await assert.rejects(
                    () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${validJwt}`),
                    (e) => e.status === 503 && e.code === 'DATA_PUSH_AUTH_UNCONFIGURED'
                );

                process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'abdm-hiecm';
                delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
                await assert.rejects(
                    () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${validJwt}`),
                    (e) => e.status === 503 && e.code === 'DATA_PUSH_AUTH_UNCONFIGURED'
                );

                process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://dev.abdm.gov.in/auth';
                // Malformed PEM public key fails closed 503 DATA_PUSH_AUTH_MISCONFIGURED
                const prevPem = process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
                const prevJwksInside = process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
                try {
                    delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
                    process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = 'NOT_A_VALID_PEM';
                    assert.strictEqual(m3Config.getM3ReadinessReport().dataPushAuthConfigured, false);
                    await assert.rejects(
                        () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${validJwt}`),
                        (e) => e.status === 503 && e.code === 'DATA_PUSH_AUTH_MISCONFIGURED'
                    );
                } finally {
                    if (prevJwksInside === undefined) delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
                    else process.env.ABDM_M3_DATA_PUSH_JWKS_URL = prevJwksInside;
                    if (prevPem === undefined) delete process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
                    else process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = prevPem;
                }

                // Opt-in single-use jti replay enforcement (LOW-AUTH-02)
                process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI = 'true';
                const singleUseJti = `jti-${crypto.randomUUID()}`;
                const jtiJwt = jwt.sign(
                    { clientId: 'TRUSTED_HIP_PUSH_CLIENT', iss: 'https://dev.abdm.gov.in/auth', aud: 'abdm-hiecm', jti: singleUseJti },
                    rsaPriv,
                    { algorithm: 'RS256', expiresIn: '5m', keyid: 'm3e-hip-k1' }
                );
                const firstJtiRes = await m3Callbacks.verifyDataPushBearerToken(`Bearer ${jtiJwt}`);
                assert.strictEqual(firstJtiRes.jti, singleUseJti);
                await assert.rejects(
                    () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${jtiJwt}`),
                    (e) => e.status === 401 && e.code === 'DATA_PUSH_TOKEN_REPLAYED'
                );
            } finally {
                process.env.NODE_ENV = prevNodeEnv;
                if (prevEnforceJti === undefined) delete process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI;
                else process.env.ABDM_M3_DATA_PUSH_ENFORCE_JTI = prevEnforceJti;
                if (prevAllowClients === undefined) delete process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
                else process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = prevAllowClients;
                if (prevAud === undefined) delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
                else process.env.ABDM_M3_DATA_PUSH_AUDIENCE = prevAud;
                if (prevIss === undefined) delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
                else process.env.ABDM_M3_DATA_PUSH_ISSUER = prevIss;
            }
        } finally {
            apiServer.close();
            jwksServer.close();
            if (savedPushJwks === undefined) delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
            else process.env.ABDM_M3_DATA_PUSH_JWKS_URL = savedPushJwks;
            if (savedPushIss === undefined) delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
            else process.env.ABDM_M3_DATA_PUSH_ISSUER = savedPushIss;
            if (savedPushAud === undefined) delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
            else process.env.ABDM_M3_DATA_PUSH_AUDIENCE = savedPushAud;
            if (savedAllowedClients === undefined) delete process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
            else process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = savedAllowedClients;

            Hospital.findOne = origHospFindOne;
            Hospital.findById = origHospFindById;
            User.findOne = origUserFindOne;
            User.findById = origUserFindById;
            User.updateOne = origUserUpdateOne;
            Role.findById = origRoleFindById;
            Role.findOne = origRoleFindOne;
            PatientAuth.findOne = origPatAuthFindOne;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.prototype.save = origArtSave;
            AbdmM3HealthInfoRequest.findOne = origHIFindOne;
            AbdmM3HealthInfoRequest.find = origHIFind;
            AbdmM3HealthInfoRequest.findOneAndUpdate = origHIFindOneAndUpdate;
            AbdmM3HealthInfoRequest.updateOne = origHIUpdateOne;
            AbdmM3HealthInfoRequest.prototype.save = origHISave;
            AbdmM3DataPushTxn.findOne = origTxnFindOne;
            AbdmM3DataPushTxn.prototype.save = origTxnSave;
            AbdmM3DataPushTxn.updateOne = origTxnUpdateOne;
            AbdmM3DataPushTxn.updateMany = origTxnUpdateMany;
            AbdmM3AuditEvent.recordEvent = origAuditCreate;
            AbdmM3AuditEvent.find = origAuditFind;
            AbdmM3RetrievedRecord.countDocuments = origRecCount;
            AbdmM3RetrievedRecord.create = origRecCreate;
            abdmClient.call = origAbdmCall;
        }
    });

    // ── 5. M3-D AUDIT REMEDIATION + LOGGING/LEAKAGE SAFETY VERIFICATION ──────
    await runTest('M3E-SEC-AUDIT-01', 'Verifies atomic sticky REVOKED guard, onConsentStatus full artefactIds vault purge, patientIdFilter scoping, HI_REQUEST_DENIED audits & PEM scrub', async () => {
        const origCRFindOne = AbdmM3ConsentRequest.findOne;
        const origCRFindOneAndUpd = AbdmM3ConsentRequest.findOneAndUpdate;
        const origCRUpdOne = AbdmM3ConsentRequest.updateOne;
        const origArtFind = AbdmM3ConsentArtefact.find;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtUpdMany = AbdmM3ConsentArtefact.updateMany;
        const origHIFind = AbdmM3HealthInfoRequest.find;
        const origHIUpdMany = AbdmM3HealthInfoRequest.updateMany;
        const origTxnUpdMany = AbdmM3DataPushTxn.updateMany;
        const origAuditRec = AbdmM3AuditEvent.recordEvent;
        const origAuditFind = AbdmM3AuditEvent.find;
        const origHospFindOne = Hospital.findOne;
        const origAbdmCall = abdmClient.call;

        const hospA = new mongoose.Types.ObjectId();
        const patA = new mongoose.Types.ObjectId();
        const patB = new mongoose.Types.ObjectId();
        const crId = new mongoose.Types.ObjectId();
        const hiReqId = new mongoose.Types.ObjectId();

        const reqDoc = new AbdmM3ConsentRequest({
            _id: crId,
            hospitalId: hospA,
            patientId: patA,
            patientModel: 'User',
            hiuId: 'HOSP_A_HIU',
            requestId: 'req-audit-1',
            consentRequestId: 'cr-audit-1',
            patientAbhaAddress: 'p1@sbx',
            status: 'GRANTED',
            artefactIds: [], // Intentionally empty prior to out-of-order status revocation!
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
        });
        const artDoc = new AbdmM3ConsentArtefact({
            hospitalId: hospA,
            patientId: patA,
            patientModel: 'User',
            consentRequestId: 'cr-audit-1',
            consentId: 'art-audit-orphan-1',
            hiu: { id: 'HOSP_A_HIU' },
            status: 'GRANTED',
            revokedAt: null,
            hiTypes: ['Prescription'],
            permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
        });
        const hiDoc = new AbdmM3HealthInfoRequest({
            _id: hiReqId,
            hospitalId: hospA,
            patientId: patA,
            consentId: 'art-audit-orphan-1',
            hiuId: 'HOSP_A_HIU',
            requestId: 'hi-req-audit-1',
            transactionId: 'txn-audit-1',
            status: 'ACKNOWLEDGED',
            dataPushUrl: 'https://bridge.example.org/api/abdm/m3/data-push',
            dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') },
        });
        const vaultDoc = new AbdmM3DataPushTxn({
            hospitalId: hospA,
            healthInfoRequestId: hiReqId,
            recordType: 'EPHEMERAL_KEY_VAULT',
            pageNumber: -1,
            ephemeralPrivateKeyEncrypted: 'v2:enc-priv',
            receiverNonceEncrypted: 'v2:enc-nonce',
            decryptionStatus: 'AWAITING_PUSH',
        });

        const audits = [];
        const recordedAuditQueries = [];

        try {
            AbdmM3ConsentRequest.findOne = (filter = {}) => makeQuery(() => matchFilter(reqDoc, filter) ? reqDoc : null);
            AbdmM3ConsentRequest.findOneAndUpdate = async (filter = {}, update = {}) => {
                if (!matchFilter(reqDoc, filter)) return null;
                if (update.$set) Object.assign(reqDoc, update.$set);
                if (update.$addToSet && update.$addToSet.artefactIds && update.$addToSet.artefactIds.$each) {
                    reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...update.$addToSet.artefactIds.$each])];
                }
                return reqDoc;
            };
            AbdmM3ConsentRequest.updateOne = async () => ({ modifiedCount: 1 });
            AbdmM3ConsentArtefact.find = (filter = {}) => makeQuery(() => matchFilter(artDoc, filter) ? [artDoc] : []);
            AbdmM3ConsentArtefact.findOne = (filter = {}) => makeQuery(() => matchFilter(artDoc, filter) ? artDoc : null);
            AbdmM3ConsentArtefact.updateMany = async (filter = {}, update = {}) => {
                if (!matchFilter(artDoc, filter)) return { modifiedCount: 0 };
                if (update.$set) Object.assign(artDoc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3HealthInfoRequest.find = (filter = {}) => makeQuery(() => matchFilter(hiDoc, filter) ? [hiDoc] : []);
            AbdmM3HealthInfoRequest.updateMany = async (filter = {}, update = {}) => {
                if (!matchFilter(hiDoc, filter)) return { modifiedCount: 0 };
                if (update.$set) Object.assign(hiDoc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3DataPushTxn.updateOne = async (filter = {}, update = {}) => {
                const doc = txnStore.find((t) => matchFilter(t, filter));
                if (!doc) return { modifiedCount: 0 };
                if (update.$set) Object.assign(doc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3DataPushTxn.updateMany = async (filter = {}, update = {}) => {
                if (!matchFilter(vaultDoc, filter)) return { modifiedCount: 0 };
                if (update.$set) Object.assign(vaultDoc, update.$set);
                return { modifiedCount: 1 };
            };
            AbdmM3AuditEvent.recordEvent = async (evt) => {
                const d = new AbdmM3AuditEvent({ ...evt, occurredAt: new Date() });
                audits.push(d);
                return d;
            };
            AbdmM3AuditEvent.find = (filter = {}) => {
                recordedAuditQueries.push(filter);
                return makeQuery(() => audits);
            };
            Hospital.findOne = () => makeQuery(() => ({ _id: hospA, clinicType: 'hospital', abdm: { hiuId: 'HOSP_A_HIU' } }));
            abdmClient.call = async () => ({ status: 202, data: {} });

            // [HIGH-2] Even with empty reqDoc.artefactIds, onConsentStatus REVOKED must find orphan artefact by consentRequestId, fail hiDoc, and PURGE vaultDoc!
            const statusRevRes = await m3Callbacks.onConsentStatus({
                hiuId: 'HOSP_A_HIU',
                body: {
                    response: { requestId: 'req-audit-1' },
                    consentRequest: { id: 'cr-audit-1', status: 'REVOKED' },
                },
            });
            assert.strictEqual(statusRevRes.result, 'REVOKED');
            assert.strictEqual(artDoc.status, 'REVOKED');
            assert.ok(artDoc.revokedAt instanceof Date);
            assert.strictEqual(hiDoc.status, 'FAILED');
            assert.strictEqual(hiDoc.errorCode, 'CONSENT_REVOKED');
            assert.strictEqual(vaultDoc.decryptionStatus, 'PURGED');
            assert.strictEqual(vaultDoc.ephemeralPrivateKeyEncrypted, null);
            assert.strictEqual(vaultDoc.receiverNonceEncrypted, null);

            // [HIGH-1] Sticky REVOKED guard: late EXPIRED onConsentStatus or onConsentHiuNotify MUST NOT overwrite REVOKED!
            await m3Callbacks.onConsentStatus({
                hiuId: 'HOSP_A_HIU',
                body: { response: { requestId: 'req-audit-1' }, consentRequest: { id: 'cr-audit-1', status: 'EXPIRED' } },
            });
            assert.strictEqual(reqDoc.status, 'REVOKED');
            assert.strictEqual(artDoc.status, 'REVOKED');

            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'HOSP_A_HIU',
                requestId: 'cb-exp-late',
                autoAck: false,
                body: { notification: { consentRequestId: 'cr-audit-1', status: 'EXPIRED', consentArtefacts: [{ id: 'art-audit-orphan-1' }] } },
            });
            assert.strictEqual(reqDoc.status, 'REVOKED');
            assert.strictEqual(artDoc.status, 'REVOKED');

            // [HIGH-3] patientIdFilter must restrict syncConsentRequestStatus, fetchConsentArtefactDetail & getConsentRequestDetail timeline
            await assert.rejects(
                () => m3Consent.syncConsentRequestStatus({
                    hospitalId: hospA,
                    consentRequestIdOrId: 'cr-audit-1',
                    patientIdFilter: patB,
                }),
                (e) => e.status === 404 && e.code === 'CONSENT_REQUEST_NOT_FOUND'
            );
            await assert.rejects(
                () => m3Consent.fetchConsentArtefactDetail({
                    hospitalId: hospA,
                    consentId: 'art-audit-orphan-1',
                    patientIdFilter: patB,
                }),
                (e) => e.status === 404 && e.code === 'CONSENT_ARTEFACT_NOT_FOUND'
            );
            const detailRes = await m3Consent.getConsentRequestDetail({
                hospitalId: hospA,
                consentRequestIdOrId: 'cr-audit-1',
                patientIdFilter: patA,
            });
            assert.ok(detailRes.consentRequest);
            assert.strictEqual(String(recordedAuditQueries[recordedAuditQueries.length - 1].patientId), String(patA));

            // [MEDIUM-1] Client keyMaterial rejection emits HI_REQUEST_DENIED audit
            const preAudits = audits.length;
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: hospA,
                    actorUserId: new mongoose.Types.ObjectId(),
                    actorRole: 'doctor',
                    payload: { consentId: 'art-audit-orphan-1', keyMaterial: { bad: true } },
                }),
                (e) => e.code === 'CLIENT_KEYMATERIAL_NOT_ALLOWED'
            );
            assert.ok(audits.slice(preAudits).some((a) => a.action === 'HI_REQUEST_DENIED' && a.outcome === 'DENIED'));

            // Audit sanitizer scrubs PEM blocks, sharedSecret, aesKey, plaintext, nonce keys
            const scrubbedReason = AbdmM3AuditEvent.sanitizeAuditString(
                'Failed near -----BEGIN PRIVATE KEY----- MIIEvQ...secret... -----END PRIVATE KEY-----',
                500
            );
            const scrubbedMeta = AbdmM3AuditEvent.sanitizeAuditMetadata({
                sharedSecret: 'leak1',
                aesKey: 'leak2',
                plaintext: 'leak3',
                nonce: 'leak4',
                safeTag: 'OK',
            });
            assert.ok(!scrubbedReason.includes('MIIEvQ'), 'Audit reason must scrub PEM key material');
            assert.ok(scrubbedReason.includes('[REDACTED_PEM_KEY]'));
            assert.strictEqual(scrubbedMeta.sharedSecret, '[REDACTED]');
            assert.strictEqual(scrubbedMeta.aesKey, '[REDACTED]');
            assert.strictEqual(scrubbedMeta.plaintext, '[REDACTED]');
            assert.strictEqual(scrubbedMeta.nonce, '[REDACTED]');
            assert.strictEqual(scrubbedMeta.safeTag, 'OK');
        } finally {
            AbdmM3ConsentRequest.findOne = origCRFindOne;
            AbdmM3ConsentRequest.findOneAndUpdate = origCRFindOneAndUpd;
            AbdmM3ConsentRequest.updateOne = origCRUpdOne;
            AbdmM3ConsentArtefact.find = origArtFind;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.updateMany = origArtUpdMany;
            AbdmM3HealthInfoRequest.find = origHIFind;
            AbdmM3HealthInfoRequest.updateMany = origHIUpdMany;
            AbdmM3DataPushTxn.updateMany = origTxnUpdMany;
            AbdmM3AuditEvent.recordEvent = origAuditRec;
            AbdmM3AuditEvent.find = origAuditFind;
            Hospital.findOne = origHospFindOne;
            abdmClient.call = origAbdmCall;
        }
    });

    assert.strictEqual(externalOutboundAttempts, 0, 'Offline test suite MUST make ZERO external network calls');
    const failed = results.filter((r) => r.status === 'FAIL');
    console.log(`\n=== M3-E Test Summary: ${results.length - failed.length} PASS, ${failed.length} FAIL ===`);
    console.log(`=== External Outbound HTTP Attempts Trapped: ${externalOutboundAttempts} ===\n`);
    if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal M3-E test runner error:', err);
    process.exit(1);
});
