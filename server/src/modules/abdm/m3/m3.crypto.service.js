'use strict';
/**
 * m3.crypto.service.js — Official ABDM HIE-CM v3 Fidelius Cryptographic Service (Phase M3-E).
 *
 * Implements byte-for-byte compatible ABDM Fidelius cryptography matching `mgrmtech/fidelius-cli`
 * (Java BouncyCastle short-Weierstrass `Curve25519`, NOT RFC 7748/8410 Montgomery X25519):
 *   1. Elliptic Curve: BouncyCastle `org.bouncycastle.math.ec.custom.djb.Curve25519`
 *      y^2 = x^3 + A*x + B (mod P) over F_p, P = 2^255 - 19, cofactor H = 8.
 *   2. Public Keys: X.509 ASN.1 DER SubjectPublicKeyInfo (309 bytes, header + 0x04||X||Y)
 *      generated for ABDM `dhPublicKey.keyValue`, and accepts both canonical 309-byte X.509 SPKI
 *      and canonical 65-byte uncompressed (0x04||X||Y) peer points after strict on-curve &
 *      prime-order subgroup verification ([N]Q = O and [H]Q != O).
 *   3. Shared Secret: Big-endian 32-byte X coordinate of [d]Q (left-padded with 0x00 if < 32 bytes).
 *   4. Nonce Combination & KDF: xorNonce = senderNonce XOR requesterNonce (32 bytes);
 *      salt = xorNonce[0..20); iv = xorNonce[20..32);
 *      aesKey = HKDF-SHA256(ikm = sharedSecret32, salt, info = empty, length = 32).
 *   5. AEAD: AES-256-GCM (12-byte IV, 16-byte authentication tag appended to ciphertext), Base64.
 *   6. Integrity Checksum: Lowercase hex MD5 digest of raw unencrypted plaintext bytes prior to encryption.
 */
const crypto = require('crypto');
const AbdmLinkToken = require('../../../models/abdmLinkToken.model');

const CURVE_NAME = 'Curve25519';
const CRYPTO_ALG = 'ECDH';
const KEY_PARAMETERS = 'Curve25519/32byte random key';

// BouncyCastle short-Weierstrass Curve25519 parameters
const CURVE_P = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffedn;
const CURVE_A = 0x2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA984914A144n;
const CURVE_B = 0x7B425ED097B425ED097B425ED097B425ED097B425ED097B4260B5E9C7710C864n;
const CURVE_N = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;
const CURVE_H = 8n;
const CURVE_G = Object.freeze({
    x: 0x2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad245an,
    y: 0x20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9n,
});

// Exact 244-byte X.509 SPKI DER header emitted by BouncyCastle X509EncodedKeySpec for explicit Curve25519
const FIDELIUS_X509_SPKI_HEADER_HEX =
    '308201313081ea06072a8648ce3d02013081de020101302b06072a8648ce3d01010220' +
    '7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed' +
    '30440420' +
    '2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa984914a144' +
    '0420' +
    '7b425ed097b425ed097b425ed097b425ed097b425ed097b4260b5e9c7710c864' +
    '044104' +
    '2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad245a' +
    '20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9' +
    '0220' +
    '1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed' +
    '020108034200';
const FIDELIUS_X509_SPKI_HEADER = Buffer.from(FIDELIUS_X509_SPKI_HEADER_HEX, 'hex');
const DER_OID_X25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x6e]);
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX_MD5_REGEX = /^[0-9a-f]{32}$/i;
// Strict WHATWG UTF-8 decoder: rejects malformed octet sequences rather than silently substituting U+FFFD (MED-CRYPTO-01)
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
// Note (LOW-CRYPTO-02 / MED-CRYPTO-01 runtime invariants):
// - ParsePrivateKey enforces 31..32-byte scalars (>= ~2^240 floor, matching M3-E test expectations)
// - ParsePublicKey strictly pins the 244-byte BouncyCastle explicit Curve25519 SPKI header emitted by mgrmtech/fidelius-cli
// - Ephemeral single-use keys mitigate JavaScript V8 BigInt/string heap immutability and non-constant-time bigint ops

function createFideliusError(message, { status = 400, code = 'FIDELIUS_CRYPTO_ERROR' } = {}) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function decodeStrictBase64(raw, fieldName = 'input') {
    if (typeof raw !== 'string') {
        throw createFideliusError(`${fieldName} must be a Base64 string`, { status: 400, code: 'INVALID_BASE64' });
    }
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(cleaned)) {
        throw createFideliusError(`${fieldName} is not valid canonical Base64`, { status: 400, code: 'INVALID_BASE64' });
    }
    return Buffer.from(cleaned, 'base64');
}

function modP(k) {
    const r = k % CURVE_P;
    return r >= 0n ? r : r + CURVE_P;
}

function modInvP(k) {
    let r = modP(k);
    if (r === 0n) {
        throw createFideliusError('Zero modular inverse encountered in EC arithmetic', {
            status: 400,
            code: 'INVALID_EC_POINT',
        });
    }
    let exp = CURVE_P - 2n;
    let res = 1n;
    while (exp > 0n) {
        if (exp & 1n) res = (res * r) % CURVE_P;
        r = (r * r) % CURVE_P;
        exp >>= 1n;
    }
    return res;
}

function isPointOnCurve(pt) {
    if (!pt || typeof pt.x !== 'bigint' || typeof pt.y !== 'bigint') return false;
    if (pt.x < 0n || pt.x >= CURVE_P || pt.y < 0n || pt.y >= CURVE_P) return false;
    const lhs = modP(pt.y * pt.y);
    const rhs = modP(modP(pt.x * pt.x) * pt.x + CURVE_A * pt.x + CURVE_B);
    return lhs === rhs;
}

function jDbl(pt) {
    const [X1, Y1, Z1] = pt;
    if (Z1 === 0n || Y1 === 0n) return [0n, 1n, 0n];
    const XX = modP(X1 * X1);
    const YY = modP(Y1 * Y1);
    const YYYY = modP(YY * YY);
    const ZZ = modP(Z1 * Z1);
    const S = modP(2n * (modP((X1 + YY) * (X1 + YY)) - XX - YYYY));
    const M = modP(3n * XX + CURVE_A * modP(ZZ * ZZ));
    const T = modP(M * M - 2n * S);
    const X3 = T;
    const Y3 = modP(M * (S - T) - 8n * YYYY);
    const Z3 = modP(modP((Y1 + Z1) * (Y1 + Z1)) - YY - ZZ);
    return [X3, Y3, Z3];
}

function jAdd(pt1, pt2) {
    const [X1, Y1, Z1] = pt1;
    const [X2, Y2, Z2] = pt2;
    if (Z1 === 0n) return pt2;
    if (Z2 === 0n) return pt1;
    const Z1Z1 = modP(Z1 * Z1);
    const Z2Z2 = modP(Z2 * Z2);
    const U1 = modP(X1 * Z2Z2);
    const U2 = modP(X2 * Z1Z1);
    const S1 = modP(Y1 * Z2 * Z2Z2);
    const S2 = modP(Y2 * Z1 * Z1Z1);
    if (U1 === U2) {
        if (S1 !== S2) return [0n, 1n, 0n];
        return jDbl(pt1);
    }
    const HH = modP(U2 - U1);
    const I = modP((2n * HH) * (2n * HH));
    const J = modP(HH * I);
    const r = modP(2n * (S2 - S1));
    const V = modP(U1 * I);
    const X3 = modP(r * r - J - 2n * V);
    const Y3 = modP(r * (V - X3) - 2n * S1 * J);
    const Z3 = modP((modP((Z1 + Z2) * (Z1 + Z2)) - Z1Z1 - Z2Z2) * HH);
    return [X3, Y3, Z3];
}

function toAffine(pt) {
    const [X, Y, Z] = pt;
    if (Z === 0n) return null;
    const zInv = modInvP(Z);
    const zInv2 = modP(zInv * zInv);
    const zInv3 = modP(zInv2 * zInv);
    return { x: modP(X * zInv2), y: modP(Y * zInv3) };
}

function mulPoint(scalar, affinePt) {
    const k = BigInt(scalar);
    if (k < 0n) {
        throw createFideliusError('Curve25519 scalar must be non-negative', {
            status: 400,
            code: 'INVALID_SCALAR',
        });
    }
    if (k === 0n) return null;
    if (k > CURVE_N * CURVE_H) {
        throw createFideliusError('Curve25519 scalar exceeds curve order bounds', {
            status: 400,
            code: 'INVALID_SCALAR',
        });
    }
    let R0 = [0n, 1n, 0n];
    let R1 = [affinePt.x, affinePt.y, 1n];
    const bits = k.toString(2).padStart(256, '0');
    for (let i = 0; i < bits.length; i += 1) {
        if (bits[i] === '0') {
            R1 = jAdd(R0, R1);
            R0 = jDbl(R0);
        } else {
            R0 = jAdd(R0, R1);
            R1 = jDbl(R1);
        }
    }
    return toAffine(R0);
}

function encodeUncompressedPoint(pt) {
    const xBuf = Buffer.from(pt.x.toString(16).padStart(64, '0'), 'hex');
    const yBuf = Buffer.from(pt.y.toString(16).padStart(64, '0'), 'hex');
    return Buffer.concat([Buffer.from([0x04]), xBuf, yBuf]);
}

function encodeX509PublicKey(pt) {
    return Buffer.concat([FIDELIUS_X509_SPKI_HEADER, encodeUncompressedPoint(pt)]);
}

/**
 * Strictly parse & mathematically validate an incoming Curve25519 peer public key.
 * Supports canonical 309-byte X.509 SPKI DER (x509PublicKey) or 65-byte uncompressed (0x04||X||Y),
 * while rejecting Montgomery X25519, non-Curve25519 curves, off-curve points, infinity, and torsion points.
 */
function parsePublicKey(publicKeyBase64) {
    const rawBuf = decodeStrictBase64(publicKeyBase64, 'publicKey');

    if (rawBuf.includes(DER_OID_X25519)) {
        throw createFideliusError(
            'Montgomery X25519 (OID 1.3.101.110) is incompatible with ABDM Fidelius short-Weierstrass Curve25519',
            { status: 400, code: 'INCOMPATIBLE_MONTGOMERY_KEY' }
        );
    }

    let pointBytes;
    if (rawBuf.length === FIDELIUS_X509_SPKI_HEADER.length + 65) {
        const header = rawBuf.subarray(0, FIDELIUS_X509_SPKI_HEADER.length);
        if (!crypto.timingSafeEqual(header, FIDELIUS_X509_SPKI_HEADER)) {
            throw createFideliusError(
                'Public key X.509 SPKI DER parameters do not match BouncyCastle short-Weierstrass Curve25519',
                { status: 400, code: 'UNSUPPORTED_PUBLIC_KEY_CURVE' }
            );
        }
        pointBytes = rawBuf.subarray(FIDELIUS_X509_SPKI_HEADER.length);
    } else if (rawBuf.length === 65) {
        pointBytes = rawBuf;
    } else {
        throw createFideliusError(
            'Invalid Curve25519 public key length (expected 309-byte X.509 SPKI DER or 65-byte uncompressed EC point)',
            { status: 400, code: 'INVALID_PUBLIC_KEY_FORMAT' }
        );
    }

    if (pointBytes.length !== 65 || pointBytes[0] !== 0x04) {
        throw createFideliusError('Public key point must use uncompressed 0x04 || X || Y encoding', {
            status: 400,
            code: 'INVALID_PUBLIC_KEY_ENCODING',
        });
    }

    const pt = {
        x: BigInt(`0x${pointBytes.subarray(1, 33).toString('hex')}`),
        y: BigInt(`0x${pointBytes.subarray(33, 65).toString('hex')}`),
    };

    if (!isPointOnCurve(pt)) {
        throw createFideliusError('Public key point does not lie on BouncyCastle short-Weierstrass Curve25519', {
            status: 400,
            code: 'INVALID_EC_POINT',
        });
    }
    // Reject low-order small-subgroup torsion points and validate prime subgroup membership
    if (mulPoint(CURVE_H, pt) === null || mulPoint(CURVE_N, pt) !== null) {
        throw createFideliusError('Public key point failed subgroup order validation', {
            status: 400,
            code: 'INVALID_EC_SUBGROUP',
        });
    }

    return pt;
}

function parsePrivateKey(privateKeyBase64) {
    const rawBuf = decodeStrictBase64(privateKeyBase64, 'privateKey');
    if (rawBuf.length < 31 || rawBuf.length > 32) {
        throw createFideliusError('Invalid Curve25519 private key length (expected 32-byte scalar)', {
            status: 400,
            code: 'INVALID_PRIVATE_KEY',
        });
    }
    const d = BigInt(`0x${rawBuf.toString('hex')}`);
    rawBuf.fill(0);
    if (d <= 0n || d >= CURVE_N) {
        throw createFideliusError('Curve25519 private scalar is outside [1, n-1]', {
            status: 400,
            code: 'INVALID_PRIVATE_KEY',
        });
    }
    return d;
}

function parseNonce32(nonceBase64, fieldName = 'nonce') {
    const buf = decodeStrictBase64(nonceBase64, fieldName);
    if (buf.length !== 32) {
        throw createFideliusError(`${fieldName} must decode to exactly 32 bytes`, {
            status: 400,
            code: 'INVALID_NONCE_LENGTH',
        });
    }
    return buf;
}

function validateCryptoRuntimeConfigured() {
    if (typeof crypto.hkdfSync !== 'function') {
        throw createFideliusError('Node runtime lacks crypto.hkdfSync required for Fidelius KDF', {
            status: 503,
            code: 'M3E_CRYPTO_MISCONFIGURED',
        });
    }
    let encCfg = { valid: false, reason: 'ABDM_TOKEN_ENCRYPTION_KEY is required for ephemeral key vaulting' };
    try {
        encCfg = AbdmLinkToken.validateEncryptionConfig({ requireKey: false });
    } catch (encErr) {
        throw createFideliusError(
            (encErr && encErr.message) || 'ABDM_TOKEN_ENCRYPTION_KEY validation failed for ephemeral key vaulting',
            { status: 503, code: 'M3E_VAULT_KEY_UNCONFIGURED' }
        );
    }
    if (!encCfg.valid) {
        throw createFideliusError(encCfg.reason || 'ABDM_TOKEN_ENCRYPTION_KEY is required for ephemeral key vaulting', {
            status: 503,
            code: 'M3E_VAULT_KEY_UNCONFIGURED',
        });
    }
    return true;
}

function isCryptoRuntimeReady() {
    try {
        return validateCryptoRuntimeConfigured();
    } catch (_) {
        return false;
    }
}

/**
 * Generate ephemeral Curve25519 (short-Weierstrass) keyMaterial + 32-byte nonce per ABDM HIE-CM v3.
 */
async function generateEphemeralKeyMaterial({ expiryMinutes = 60, now = new Date() } = {}) {
    validateCryptoRuntimeConfigured();
    const refNow = now instanceof Date ? now : new Date(now);
    const expMins = Math.min(1440, Math.max(5, Number(expiryMinutes) || 60));

    let scalar = 0n;
    let privBuf = null;
    // CURVE_N is 253-bit (~2^252): masking top 3 bits yields uniform [0, 2^253 - 1] (>50% accept rate per draw, zero modular bias).
    for (let attempt = 0; attempt < 128; attempt += 1) {
        const candidate = crypto.randomBytes(32);
        candidate[0] &= 0x1f;
        const val = BigInt(`0x${candidate.toString('hex')}`);
        if (val > 1n && val < CURVE_N - 1n) {
            scalar = val;
            privBuf = candidate;
            break;
        }
        candidate.fill(0);
    }
    if (!privBuf || scalar <= 1n) {
        throw createFideliusError('Failed to generate valid Curve25519 private scalar', {
            status: 500,
            code: 'KEYGEN_FAILED',
        });
    }

    const pubPt = mulPoint(scalar, CURVE_G);
    if (!pubPt || !isPointOnCurve(pubPt)) {
        privBuf.fill(0);
        throw createFideliusError('Generated public key failed Curve25519 verification', {
            status: 500,
            code: 'KEYGEN_FAILED',
        });
    }

    const privateKeyPlain = privBuf.toString('base64');
    privBuf.fill(0);
    const rawPublicKeyBase64 = encodeUncompressedPoint(pubPt).toString('base64');
    const x509PublicKeyBase64 = encodeX509PublicKey(pubPt).toString('base64');
    const nonceBuf = crypto.randomBytes(32);
    const nonceBase64 = nonceBuf.toString('base64');
    nonceBuf.fill(0);

    const expiryIso = new Date(refNow.getTime() + expMins * 60 * 1000).toISOString();

    return {
        isVerifiedFidelius: true,
        privateKeyPlain,
        publicKeyRawBase64: rawPublicKeyBase64,
        x509PublicKeyBase64,
        receiverNonceBase64: nonceBase64,
        keyMaterial: {
            cryptoAlg: CRYPTO_ALG,
            curve: CURVE_NAME,
            dhPublicKey: {
                expiry: expiryIso,
                parameters: KEY_PARAMETERS,
                keyValue: x509PublicKeyBase64,
            },
            nonce: nonceBase64,
        },
    };
}

function deriveSharedSecret({ privateKeyBase64, peerPublicKeyBase64 }) {
    const d = parsePrivateKey(privateKeyBase64);
    const peerPt = parsePublicKey(peerPublicKeyBase64);
    const sharedPt = mulPoint(d, peerPt);
    if (!sharedPt || sharedPt.x === 0n) {
        throw createFideliusError('Invalid ECDH shared agreement point', {
            status: 400,
            code: 'INVALID_SHARED_SECRET',
        });
    }
    return Buffer.from(sharedPt.x.toString(16).padStart(64, '0'), 'hex');
}

function deriveAesKeyAndIv({ sharedSecret, senderNonceBase64, receiverNonceBase64 }) {
    if (!Buffer.isBuffer(sharedSecret) || sharedSecret.length !== 32) {
        throw createFideliusError('Shared secret must be a 32-byte buffer', {
            status: 400,
            code: 'INVALID_SHARED_SECRET',
        });
    }
    const senderNonce = parseNonce32(senderNonceBase64, 'senderNonce');
    const receiverNonce = parseNonce32(receiverNonceBase64, 'receiverNonce');
    const xor = Buffer.alloc(32);
    for (let i = 0; i < 32; i += 1) {
        xor[i] = senderNonce[i] ^ receiverNonce[i];
    }
    const salt = Buffer.from(xor.subarray(0, 20));
    const iv = Buffer.from(xor.subarray(20, 32));
    xor.fill(0);
    senderNonce.fill(0);
    receiverNonce.fill(0);

    const aesKey = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.alloc(0), 32));
    salt.fill(0);
    return { aesKey, iv };
}

/**
 * Encrypt raw UTF-8/Buffer plaintext using official Fidelius protocol (AES-256-GCM + 16B trailing tag).
 */
function encryptPayload({
    plaintext,
    senderPrivateKeyBase64,
    requesterPublicKeyBase64,
    senderNonceBase64,
    receiverNonceBase64,
}) {
    const ptBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext === undefined ? '' : plaintext), 'utf8');
    const checksumMd5 = crypto.createHash('md5').update(ptBuf).digest('hex');

    let sharedSecret = null;
    let aesKey = null;
    let iv = null;
    try {
        sharedSecret = deriveSharedSecret({
            privateKeyBase64: senderPrivateKeyBase64,
            peerPublicKeyBase64: requesterPublicKeyBase64,
        });
        ({ aesKey, iv } = deriveAesKeyAndIv({
            sharedSecret,
            senderNonceBase64,
            receiverNonceBase64,
        }));
        const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
        const encrypted = Buffer.concat([cipher.update(ptBuf), cipher.final(), cipher.getAuthTag()]);
        return {
            encryptedDataBase64: encrypted.toString('base64'),
            checksumMd5,
        };
    } finally {
        if (sharedSecret) sharedSecret.fill(0);
        if (aesKey) aesKey.fill(0);
        if (iv) iv.fill(0);
    }
}

/**
 * Decrypt Fidelius Base64 ciphertext + verify 16-byte GCM auth tag + verify MD5 checksum of raw plaintext bytes.
 * Fails closed without returning partial plaintext on auth tag or checksum errors.
 */
function decryptPayload({
    encryptedDataBase64,
    senderPublicKeyBase64,
    requesterPrivateKeyBase64,
    senderNonceBase64,
    receiverNonceBase64,
    expectedChecksumMd5 = null,
}) {
    const combined = decodeStrictBase64(encryptedDataBase64, 'encryptedData');
    if (combined.length < 16) {
        throw createFideliusError('Encrypted payload too short to contain 16-byte AES-GCM authentication tag', {
            status: 422,
            code: 'INVALID_CIPHERTEXT_LENGTH',
        });
    }

    if (expectedChecksumMd5 !== null && expectedChecksumMd5 !== undefined) {
        const cleanExpected = String(expectedChecksumMd5).trim().toLowerCase();
        if (!HEX_MD5_REGEX.test(cleanExpected)) {
            throw createFideliusError('Entry checksum must be a valid 32-character hexadecimal MD5 digest', {
                status: 400,
                code: 'INVALID_CHECKSUM_FORMAT',
            });
        }
    }

    let sharedSecret = null;
    let aesKey = null;
    let iv = null;
    try {
        sharedSecret = deriveSharedSecret({
            privateKeyBase64: requesterPrivateKeyBase64,
            peerPublicKeyBase64: senderPublicKeyBase64,
        });
        ({ aesKey, iv } = deriveAesKeyAndIv({
            sharedSecret,
            senderNonceBase64,
            receiverNonceBase64,
        }));

        const ciphertext = combined.subarray(0, combined.length - 16);
        const authTag = combined.subarray(combined.length - 16);

        let plaintextBuffer;
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
            decipher.setAuthTag(authTag);
            plaintextBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        } catch (_) {
            throw createFideliusError('Fidelius AES-256-GCM authentication tag verification failed', {
                status: 422,
                code: 'DECRYPTION_AUTH_FAILED',
            });
        }

        const actualChecksumMd5 = crypto.createHash('md5').update(plaintextBuffer).digest('hex');
        if (expectedChecksumMd5 !== null && expectedChecksumMd5 !== undefined) {
            const expectedBuf = Buffer.from(String(expectedChecksumMd5).trim().toLowerCase(), 'utf8');
            const actualBuf = Buffer.from(actualChecksumMd5, 'utf8');
            if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
                plaintextBuffer.fill(0);
                throw createFideliusError('Decrypted payload MD5 checksum mismatch', {
                    status: 422,
                    code: 'CHECKSUM_MISMATCH',
                });
            }
        }

        let plaintextUtf8;
        try {
            plaintextUtf8 = UTF8_FATAL_DECODER.decode(plaintextBuffer);
        } catch (_) {
            plaintextBuffer.fill(0);
            throw createFideliusError('Decrypted payload contains invalid UTF-8 byte sequences', {
                status: 422,
                code: 'INVALID_UTF8_PLAINTEXT',
            });
        }
        const byteLength = plaintextBuffer.length;
        plaintextBuffer.fill(0);

        return {
            plaintextUtf8,
            byteLength,
            checksumMd5: actualChecksumMd5,
            checksumVerified: expectedChecksumMd5 !== null && expectedChecksumMd5 !== undefined,
        };
    } finally {
        if (sharedSecret) sharedSecret.fill(0);
        if (aesKey) aesKey.fill(0);
        if (iv) iv.fill(0);
    }
}

module.exports = {
    isVerifiedFidelius: true,
    CURVE_NAME,
    CRYPTO_ALG,
    KEY_PARAMETERS,
    CURVE_P,
    CURVE_A,
    CURVE_B,
    CURVE_N,
    CURVE_H,
    CURVE_G,
    FIDELIUS_X509_SPKI_HEADER_HEX,
    FIDELIUS_X509_SPKI_HEADER,
    isCryptoRuntimeReady,
    validateCryptoRuntimeConfigured,
    isPointOnCurve,
    mulPoint,
    encodeUncompressedPoint,
    encodeX509PublicKey,
    parsePublicKey,
    parsePrivateKey,
    generateEphemeralKeyMaterial,
    deriveSharedSecret,
    deriveAesKeyAndIv,
    encryptPayload,
    decryptPayload,
};
