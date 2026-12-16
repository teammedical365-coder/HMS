'use strict';
const crypto = require('crypto');
const { formatAbdmTimestamp } = require('./hipConstants');

/**
 * Exact BouncyCastle `Curve25519.java` Short Weierstrass curve parameters used by ABDM Fidelius:
 *   y^2 = x^3 + a*x + b (mod p)
 */
const P = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffedn;
const A = 0x2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA984914A144n;
const B = 0x7B425ED097B425ED097B425ED097B425ED097B425ED097B4260B5E9C7710C864n;
const N = 0x1000000000000000000000000000000014DEF9DEA2F79CD65812631A5CF5D3EDn;
const GX = 0x2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD245An;
const GY = 0x20AE19A1B8A086B4E01EDD2C7748D14C923D4D7E6D7C61B229E9C5A27ECED3D9n;
const H = 8n;

// Standard ANSI X9.62 / BouncyCastle OIDs:
// id-ecPublicKey: 1.2.840.10045.2.1 -> 06 07 2A 86 48 CE 3D 02 01
// prime-field:    1.2.840.10045.1.1 -> 06 07 2A 86 48 CE 3D 01 01
const OID_ID_EC_PUBLIC_KEY = Buffer.from([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
const OID_PRIME_FIELD = Buffer.from([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x01, 0x01]);
const DER_OID_X25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x6e]);
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX_MD5_REGEX = /^[0-9a-f]{32}$/i;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function normalizeCurveName(curve) {
    const clean = String(curve || '').trim().toLowerCase();
    if (!clean) return null;
    if (clean === 'curve25519') return 'Curve25519';
    if (clean === 'x25519') return 'X25519';
    if (clean === 'p-256' || clean === 'p256' || clean === 'secp256r1' || clean === 'prime256v1') return 'P-256';
    return null;
}

function decodePublicKeyBuffer(encodedKey) {
    if (typeof encodedKey !== 'string' || !encodedKey.trim()) {
        throw new Error('Public key string is required');
    }
    const clean = encodedKey
        .replace(/-----BEGIN[^-]+-----/g, '')
        .replace(/-----END[^-]+-----/g, '')
        .replace(/\s+/g, '');

    let rawBuf;
    if (/^(?:04)[0-9a-f]{128}$/i.test(clean)) {
        rawBuf = Buffer.from(clean, 'hex');
    } else {
        if (clean.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(clean)) {
            throw new Error('Public key is not valid canonical Base64 or 65-byte uncompressed hex');
        }
        rawBuf = Buffer.from(clean, 'base64');
    }

    if (!rawBuf || rawBuf.length === 0) {
        throw new Error('Public key decoded to empty buffer');
    }
    return rawBuf;
}

function zeroizeBuffer(buf) {
    if (Buffer.isBuffer(buf)) {
        buf.fill(0);
    }
}

function mod(val, m = P) {
    const r = val % m;
    return r >= 0n ? r : r + m;
}

/**
 * Extended Euclidean modular inverse mod m.
 */
function modInv(a, m = P) {
    let t = 0n;
    let newT = 1n;
    let r = m;
    let newR = mod(a, m);

    if (newR === 0n) {
        throw new Error('Modular inverse does not exist for zero');
    }

    while (newR !== 0n) {
        const quotient = r / newR;
        [t, newT] = [newT, t - quotient * newT];
        [r, newR] = [newR, r - quotient * newR];
    }

    if (r > 1n) {
        throw new Error('Value is not invertible modulo prime');
    }
    return t < 0n ? t + m : t;
}

/**
 * Asserts affine point (x, y) lies cleanly on the Short Weierstrass Curve25519 curve.
 */
function verifyCurveEquation(x, y) {
    if (typeof x !== 'bigint' || typeof y !== 'bigint') return false;
    if (x < 0n || x >= P || y < 0n || y >= P) return false;
    const lhs = mod(y * y);
    const rhs = mod(x * x * x + A * x + B);
    return lhs === rhs;
}

function bigIntToFixedBuffer(num, byteLength = 32) {
    if (typeof num !== 'bigint' || num < 0n) {
        throw new Error('Expected non-negative BigInt for fixed-width encoding');
    }
    let hex = num.toString(16);
    if (hex.length > byteLength * 2) {
        throw new Error(`BigInt exceeds ${byteLength} bytes`);
    }
    hex = hex.padStart(byteLength * 2, '0');
    return Buffer.from(hex, 'hex');
}

function bufferToBigInt(buf) {
    const hex = Buffer.from(buf).toString('hex');
    return hex ? BigInt(`0x${hex}`) : 0n;
}

// ── Jacobian Projective Arithmetic for Short Weierstrass Curve ────────────────
const INFINITY_JACOBIAN = Object.freeze({ X: 1n, Y: 1n, Z: 0n });

function isInfinityJacobian(pt) {
    return !pt || pt.Z === 0n;
}

function toJacobian(affinePt) {
    if (!affinePt || affinePt.infinity) return INFINITY_JACOBIAN;
    return { X: mod(affinePt.x), Y: mod(affinePt.y), Z: 1n };
}

function toAffine(jacPt) {
    if (isInfinityJacobian(jacPt)) {
        throw new Error('Point at infinity cannot be converted to affine coordinates');
    }
    const zInv = modInv(jacPt.Z, P);
    const zInv2 = mod(zInv * zInv);
    const zInv3 = mod(zInv2 * zInv);
    const x = mod(jacPt.X * zInv2);
    const y = mod(jacPt.Y * zInv3);
    return { x, y };
}

function pointDoubleJacobian(pt) {
    if (isInfinityJacobian(pt) || pt.Y === 0n) return INFINITY_JACOBIAN;
    const { X: X1, Y: Y1, Z: Z1 } = pt;

    const XX = mod(X1 * X1);
    const YY = mod(Y1 * Y1);
    const YYYY = mod(YY * YY);
    const ZZ = mod(Z1 * Z1);

    const S = mod(2n * (mod((X1 + YY) * (X1 + YY)) - XX - YYYY));
    const M = mod(3n * XX + A * mod(ZZ * ZZ));
    const T = mod(M * M - 2n * S);

    const X3 = T;
    const Y3 = mod(M * (S - T) - 8n * YYYY);
    const Z3 = mod(mod((Y1 + Z1) * (Y1 + Z1)) - YY - ZZ);

    return Z3 === 0n ? INFINITY_JACOBIAN : { X: X3, Y: Y3, Z: Z3 };
}

function pointAddJacobian(P1, P2) {
    if (isInfinityJacobian(P1)) return P2;
    if (isInfinityJacobian(P2)) return P1;

    const Z1Z1 = mod(P1.Z * P1.Z);
    const Z2Z2 = mod(P2.Z * P2.Z);
    const U1 = mod(P1.X * Z2Z2);
    const U2 = mod(P2.X * Z1Z1);
    const S1 = mod(P1.Y * P2.Z * Z2Z2);
    const S2 = mod(P2.Y * P1.Z * Z1Z1);

    if (U1 === U2) {
        if (S1 !== S2) return INFINITY_JACOBIAN;
        return pointDoubleJacobian(P1);
    }

    const Hval = mod(U2 - U1);
    const I = mod((2n * Hval) * (2n * Hval));
    const J = mod(Hval * I);
    const r = mod(2n * (S2 - S1));
    const V = mod(U1 * I);

    const X3 = mod(r * r - J - 2n * V);
    const Y3 = mod(r * (V - X3) - 2n * S1 * J);
    const Z3 = mod((mod((P1.Z + P2.Z) * (P1.Z + P2.Z)) - Z1Z1 - Z2Z2) * Hval);

    return Z3 === 0n ? INFINITY_JACOBIAN : { X: X3, Y: Y3, Z: Z3 };
}

function pointAdd(P1, P2) {
    const sumJac = pointAddJacobian(toJacobian(P1), toJacobian(P2));
    return toAffine(sumJac);
}

function scalarMulJacobian(k, point) {
    if (typeof k !== 'bigint' || k <= 0n || k > N * H) {
        throw new Error('Scalar must satisfy 0 < k <= n*h');
    }
    if (!point || !verifyCurveEquation(point.x, point.y)) {
        throw new Error('Point does not lie on Curve25519 Short Weierstrass curve');
    }

    let R0 = INFINITY_JACOBIAN;
    let R1 = toJacobian(point);
    const bitLen = k.toString(2).length;

    for (let i = bitLen - 1; i >= 0; i -= 1) {
        const bit = (k >> BigInt(i)) & 1n;
        if (bit === 0n) {
            R1 = pointAddJacobian(R0, R1);
            R0 = pointDoubleJacobian(R0);
        } else {
            R0 = pointAddJacobian(R0, R1);
            R1 = pointDoubleJacobian(R1);
        }
    }

    return R0;
}

/**
 * Scalar multiplication k * point in Short Weierstrass Curve25519.
 * Rejects invalid scalars and off-curve or infinity points.
 */
function scalarMul(k, point) {
    if (typeof k !== 'bigint' || k <= 0n || k >= N) {
        throw new Error('Scalar must satisfy 0 < k < n');
    }
    const R0 = scalarMulJacobian(k, point);
    const affine = toAffine(R0);
    if (!verifyCurveEquation(affine.x, affine.y)) {
        throw new Error('Resulting ECDH point failed curve equation check');
    }
    return affine;
}

// ── ASN.1 DER Encoding & Decoding (BouncyCastle X.509 SubjectPublicKeyInfo) ────
function derLength(len) {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    let n = len;
    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag, contentBuf) {
    return Buffer.concat([Buffer.from([tag]), derLength(contentBuf.length), contentBuf]);
}

function derInteger(num) {
    if (num === 0n) return derWrap(0x02, Buffer.from([0x00]));
    let hex = num.toString(16);
    if (hex.length % 2 !== 0) hex = `0${hex}`;
    let buf = Buffer.from(hex, 'hex');
    if (buf[0] & 0x80) {
        buf = Buffer.concat([Buffer.from([0x00]), buf]);
    }
    return derWrap(0x02, buf);
}

function derOctetString(buf) {
    return derWrap(0x04, buf);
}

function derBitString(buf) {
    return derWrap(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derSequence(parts) {
    return derWrap(0x30, Buffer.concat(parts));
}

function encodeUncompressedPoint(x, y) {
    if (!verifyCurveEquation(x, y)) {
        throw new Error('Cannot encode off-curve public key');
    }
    return Buffer.concat([
        Buffer.from([0x04]),
        bigIntToFixedBuffer(x, 32),
        bigIntToFixedBuffer(y, 32),
    ]);
}

function buildCurve25519EcParametersDer() {
    const fieldID = derSequence([
        OID_PRIME_FIELD,
        derInteger(P),
    ]);
    const curveSeq = derSequence([
        derOctetString(bigIntToFixedBuffer(A, 32)),
        derOctetString(bigIntToFixedBuffer(B, 32)),
    ]);
    const baseOctet = derOctetString(encodeUncompressedPoint(GX, GY));
    return derSequence([
        derInteger(1n),
        fieldID,
        curveSeq,
        baseOctet,
        derInteger(N),
        derInteger(H),
    ]);
}

const CURVE25519_EC_PARAMS_DER = buildCurve25519EcParametersDer();

/**
 * Encodes affine point (x, y) to base64 X.509 SubjectPublicKeyInfo DER with
 * explicit BouncyCastle Curve25519 ECParameters.
 */
function encodePublicKeySpkiBase64(point) {
    const algId = derSequence([OID_ID_EC_PUBLIC_KEY, CURVE25519_EC_PARAMS_DER]);
    const subjectPublicKey = derBitString(encodeUncompressedPoint(point.x, point.y));
    const spki = derSequence([algId, subjectPublicKey]);
    return spki.toString('base64');
}

function readDerTlv(buf, offset) {
    if (offset >= buf.length) throw new Error('Truncated DER buffer');
    const tag = buf[offset];
    let pos = offset + 1;
    if (pos >= buf.length) throw new Error('Truncated DER length');

    const lenByte = buf[pos++];
    let length = 0;
    if ((lenByte & 0x80) === 0) {
        length = lenByte;
    } else {
        const octets = lenByte & 0x7f;
        if (octets === 0 || octets > 4 || pos + octets > buf.length) {
            throw new Error('Invalid DER length encoding');
        }
        for (let i = 0; i < octets; i += 1) {
            length = (length << 8) | buf[pos++];
        }
    }

    if (pos + length > buf.length) {
        throw new Error('DER TLV extends past buffer end');
    }

    return {
        tag,
        value: buf.subarray(pos, pos + length),
        nextOffset: pos + length,
    };
}

/**
 * Decodes incoming HIU public key supporting BOTH:
 *  - Base64 X.509 SubjectPublicKeyInfo DER (BouncyCastle format)
 *  - Raw 65-byte uncompressed point (0x04 || X || Y) in base64 or hex
 * Validates curve equation on every parsed point.
 */
function decodePublicKey(encodedKey, options = {}) {
    if (options && (options.curve || options.allowExtendedFormats)) {
        return parsePeerEcdhPublicKey(encodedKey, options);
    }

    const rawBuf = decodePublicKeyBuffer(encodedKey);

    if (rawBuf.includes(DER_OID_X25519)) {
        throw new Error('Montgomery X25519 (OID 1.3.101.110) is unsupported for ABDM Fidelius Curve25519');
    }

    let pointBytes = null;
    if (rawBuf.length === 65 && rawBuf[0] === 0x04) {
        pointBytes = rawBuf;
    } else if (rawBuf[0] === 0x30) {
        // Parse X.509 SubjectPublicKeyInfo SEQUENCE -> [AlgorithmIdentifier, BIT STRING]
        const outer = readDerTlv(rawBuf, 0);
        if (outer.tag !== 0x30 || outer.nextOffset !== rawBuf.length) {
            throw new Error('Malformed SPKI DER sequence');
        }
        const algIdTlv = readDerTlv(outer.value, 0);
        if (algIdTlv.tag !== 0x30) {
            throw new Error('Malformed SPKI AlgorithmIdentifier');
        }
        const algOidTlv = readDerTlv(algIdTlv.value, 0);
        if (algOidTlv.tag !== 0x06) {
            throw new Error('Malformed SPKI algorithm OID');
        }
        if (!algOidTlv.value.equals(OID_ID_EC_PUBLIC_KEY.subarray(2))) {
            throw new Error('Unsupported public key OID (expected id-ecPublicKey 1.2.840.10045.2.1)');
        }
        const paramsSlice = algIdTlv.value.subarray(algOidTlv.nextOffset);
        if (!paramsSlice.equals(CURVE25519_EC_PARAMS_DER)) {
            throw new Error('Unsupported SPKI curve parameters (expected explicit BouncyCastle Curve25519 ECParameters)');
        }

        const bitStrTlv = readDerTlv(outer.value, algIdTlv.nextOffset);
        if (
            bitStrTlv.nextOffset !== outer.value.length ||
            bitStrTlv.tag !== 0x03 ||
            bitStrTlv.value.length !== 66 ||
            bitStrTlv.value[0] !== 0x00
        ) {
            throw new Error('Malformed SPKI subjectPublicKey BIT STRING');
        }
        pointBytes = bitStrTlv.value.subarray(1);
    } else {
        throw new Error('Unsupported public key encoding (expected X.509 SPKI DER or uncompressed 0x04 point)');
    }

    if (!pointBytes || pointBytes.length !== 65 || pointBytes[0] !== 0x04) {
        throw new Error('Expected 65-byte uncompressed EC point (0x04 || X || Y)');
    }

    const x = bufferToBigInt(pointBytes.subarray(1, 33));
    const y = bufferToBigInt(pointBytes.subarray(33, 65));

    if (!verifyCurveEquation(x, y)) {
        throw new Error('Decoded Curve25519 public point failed on-curve equation check');
    }

    const pt = { x, y };
    if (isInfinityJacobian(scalarMulJacobian(H, pt))) {
        throw new Error('Decoded Curve25519 public point lies in small cofactor subgroup');
    }
    if (!isInfinityJacobian(scalarMulJacobian(N, pt))) {
        throw new Error('Decoded Curve25519 public point failed prime-order subgroup check');
    }

    return pt;
}

/**
 * Curve-aware ECDH public key parser supporting all ABDM / Fidelius / SDK formats:
 * - BouncyCastle Curve25519 (Wei25519): 309-byte SPKI DER or 65-byte uncompressed 0x04||X||Y
 * - Montgomery X25519: 32-byte raw public key or 44-byte X.509 SPKI DER (trailing 32 bytes)
 * - NIST P-256 (prime256v1): 65-byte uncompressed 0x04||X||Y or 91-byte X.509 SPKI DER
 */
function parsePeerEcdhPublicKey(encodedKey, { curve = 'Curve25519' } = {}) {
    const curveNorm = curve ? normalizeCurveName(curve) : 'Curve25519';
    if (!curveNorm) {
        throw new Error(`Unsupported ECDH curve: '${curve}'`);
    }

    const rawBuf = decodePublicKeyBuffer(encodedKey);

    if (curveNorm === 'P-256') {
        let spkiBuf;
        let format;
        if (rawBuf.length === 65 && rawBuf[0] === 0x04) {
            spkiBuf = Buffer.concat([P256_SPKI_PREFIX, rawBuf]);
            format = 'p256-uncompressed';
        } else if (rawBuf[0] === 0x30) {
            spkiBuf = rawBuf;
            format = 'p256-spki';
        } else {
            throw new Error('Unsupported P-256 public key encoding (expected 65-byte 0x04 point or SPKI DER)');
        }
        const keyObject = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
        if (keyObject.asymmetricKeyType !== 'ec' || keyObject.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            throw new Error('Decoded SPKI key is not P-256 (prime256v1)');
        }
        const rawPoint = keyObject.export({ type: 'spki', format: 'der' }).subarray(-65);
        return {
            kind: 'p256',
            curve: 'P-256',
            format,
            keyObject,
            rawX: Buffer.from(rawPoint.subarray(1, 33)),
        };
    }

    // Montgomery X25519: 32-byte raw or 44-byte X.509 SPKI DER (accepted for X25519 and curve25519 aliases)
    if (rawBuf.length === 32) {
        if (rawBuf.every((b) => b === 0)) {
            throw new Error('Invalid all-zero X25519 public key');
        }
        const spkiBuf = Buffer.concat([X25519_SPKI_PREFIX, rawBuf]);
        const keyObject = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
        return {
            kind: 'x25519',
            curve: 'X25519',
            format: 'x25519-raw',
            keyObject,
            rawX: Buffer.from(rawBuf),
        };
    }

    if (rawBuf.length === 44 && rawBuf.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
        const trailing32 = Buffer.from(rawBuf.subarray(X25519_SPKI_PREFIX.length));
        if (trailing32.every((b) => b === 0)) {
            throw new Error('Invalid all-zero X25519 SPKI public key');
        }
        const keyObject = crypto.createPublicKey({ key: rawBuf, format: 'der', type: 'spki' });
        return {
            kind: 'x25519',
            curve: 'X25519',
            format: 'x25519-spki',
            keyObject,
            rawX: trailing32,
        };
    }

    // Standard ABDM Fidelius Short Weierstrass Curve25519 (309-byte SPKI or 65-byte 0x04||X||Y)
    const pt = decodePublicKey(encodedKey);
    return {
        kind: 'wei25519',
        curve: 'Curve25519',
        format: rawBuf.length === 65 ? 'wei25519-uncompressed' : 'wei25519-spki',
        point: pt,
        x: pt.x,
        y: pt.y,
        rawX: bigIntToFixedBuffer(pt.x, 32),
    };
}

function generateRandomScalar() {
    while (true) {
        const bytes = crypto.randomBytes(32);
        const candidate = bufferToBigInt(bytes);
        bytes.fill(0);
        if (candidate >= 1n && candidate < N) {
            return candidate;
        }
    }
}

/**
 * Generates ephemeral ECDH keypair + 32-byte nonce in ABDM Fidelius `keyMaterial` format.
 * When `peerKeyMaterial` (or `peerPublicKeyBase64` + `peerCurve`) uses X25519 or P-256, generates a
 * matching ephemeral keypair and `dhPublicKey.keyValue` format; otherwise uses canonical Curve25519 SPKI.
 */
function generateKeyMaterial({
    expiryMs = 15 * 60 * 1000,
    peerKeyMaterial = null,
    peerPublicKeyBase64 = null,
    peerCurve = null,
} = {}) {
    const nonceBase64 = crypto.randomBytes(32).toString('base64');
    const expiry = formatAbdmTimestamp(Date.now() + expiryMs);

    const resolvedPeerKey = peerPublicKeyBase64 || (peerKeyMaterial && peerKeyMaterial.dhPublicKey && peerKeyMaterial.dhPublicKey.keyValue) || null;
    const resolvedPeerCurve = peerCurve || (peerKeyMaterial && peerKeyMaterial.curve) || null;

    let peerDescriptor = null;
    if (resolvedPeerKey) {
        peerDescriptor = parsePeerEcdhPublicKey(resolvedPeerKey, { curve: resolvedPeerCurve || 'Curve25519' });
    } else if (resolvedPeerCurve) {
        const norm = normalizeCurveName(resolvedPeerCurve);
        if (norm === 'X25519') peerDescriptor = { kind: 'x25519', format: 'x25519-spki' };
        else if (norm === 'P-256') peerDescriptor = { kind: 'p256', format: 'p256-spki' };
    }

    if (peerDescriptor && peerDescriptor.kind === 'x25519') {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
        const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
        const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
        const publicKeyBase64 = peerDescriptor.format === 'x25519-raw'
            ? spkiDer.subarray(X25519_SPKI_PREFIX.length).toString('base64')
            : spkiDer.toString('base64');
        const outCurve = peerKeyMaterial && typeof peerKeyMaterial.curve === 'string' && peerKeyMaterial.curve.trim()
            ? peerKeyMaterial.curve.trim()
            : 'X25519';

        return {
            kind: 'x25519',
            privateKeyPem,
            publicKeyBase64,
            nonceBase64,
            expiry,
            keyMaterial: {
                cryptoAlg: 'ECDH',
                curve: outCurve,
                dhPublicKey: {
                    expiry,
                    parameters: 'Curve25519/32byte random key',
                    keyValue: publicKeyBase64,
                },
                nonce: nonceBase64,
            },
        };
    }

    if (peerDescriptor && peerDescriptor.kind === 'p256') {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
        const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
        const publicKeyBase64 = peerDescriptor.format === 'p256-uncompressed'
            ? spkiDer.subarray(-65).toString('base64')
            : spkiDer.toString('base64');

        return {
            kind: 'p256',
            privateKeyPem,
            publicKeyBase64,
            nonceBase64,
            expiry,
            keyMaterial: {
                cryptoAlg: 'ECDH',
                curve: 'P-256',
                dhPublicKey: {
                    expiry,
                    parameters: 'P-256/32byte random key',
                    keyValue: publicKeyBase64,
                },
                nonce: nonceBase64,
            },
        };
    }

    const priv = generateRandomScalar();
    const pubPoint = scalarMul(priv, { x: GX, y: GY });
    const publicKeyBase64 = encodePublicKeySpkiBase64(pubPoint);

    return {
        kind: 'wei25519',
        privateKeyHex: priv.toString(16).padStart(64, '0'),
        publicKeyBase64,
        nonceBase64,
        expiry,
        keyMaterial: {
            cryptoAlg: 'ECDH',
            curve: 'Curve25519',
            dhPublicKey: {
                expiry,
                parameters: 'Curve25519/32byte random key',
                keyValue: publicKeyBase64,
            },
            nonce: nonceBase64,
        },
    };
}

/**
 * Derives 32-byte AES-256-GCM key and 12-byte IV per Fidelius specification:
 *  - ECDH sharedSecret = x-coordinate of (priv * peerPub) [32 bytes BE]
 *  - xorNonce = senderNonce XOR receiverNonce [32 bytes]
 *  - salt = xorNonce[0..20] (20 bytes)
 *  - iv = xorNonce[20..32] (12 bytes)
 *  - aesKey = HKDF-SHA256(ikm=sharedSecret, salt=salt, info="", len=32)
 */
function deriveSessionKeyAndIv({
    privateKeyHex,
    privateKeyPem = null,
    peerPublicKeyBase64,
    peerCurve = null,
    senderNonceBase64,
    receiverNonceBase64,
} = {}) {
    let peerDescriptor;
    if (peerCurve) {
        peerDescriptor = parsePeerEcdhPublicKey(peerPublicKeyBase64, { curve: peerCurve });
    } else {
        // Auto-detect X25519 32-byte/44-byte SPKI if privateKeyPem is supplied without privateKeyHex
        const rawTry = privateKeyPem && !privateKeyHex ? parsePeerEcdhPublicKey(peerPublicKeyBase64, { curve: 'X25519' }) : null;
        if (rawTry) {
            peerDescriptor = rawTry;
        } else {
            const pt = decodePublicKey(peerPublicKeyBase64);
            peerDescriptor = { kind: 'wei25519', point: pt };
        }
    }

    let sharedSecret = null;
    let senderNonce = null;
    let receiverNonce = null;
    let xorNonce = null;
    let aesKey = null;

    try {
        if (peerDescriptor.kind === 'x25519' || peerDescriptor.kind === 'p256') {
            if (!privateKeyPem) {
                throw new Error(`privateKeyPem is required for ${peerDescriptor.curve} ECDH`);
            }
            const privKeyObj = crypto.createPrivateKey(privateKeyPem);
            sharedSecret = crypto.diffieHellman({
                privateKey: privKeyObj,
                publicKey: peerDescriptor.keyObject,
            });
            if (sharedSecret.every((b) => b === 0)) {
                throw new Error('Resulting ECDH shared secret is all zeros');
            }
        } else {
            if (!privateKeyHex || !/^[0-9a-f]{1,64}$/i.test(String(privateKeyHex).trim())) {
                throw new Error('Valid hex privateKeyHex is required');
            }
            const priv = BigInt(`0x${String(privateKeyHex).trim()}`);
            if (priv <= 0n || priv >= N) {
                throw new Error('Private key out of valid Curve25519 scalar range');
            }
            const sharedPoint = scalarMul(priv, peerDescriptor.point);
            sharedSecret = bigIntToFixedBuffer(sharedPoint.x, 32);
        }

        const sClean = String(senderNonceBase64 || '').trim();
        const rClean = String(receiverNonceBase64 || '').trim();
        if (!sClean || sClean.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(sClean)) {
            throw new Error('senderNonceBase64 must be valid canonical Base64');
        }
        if (!rClean || rClean.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(rClean)) {
            throw new Error('receiverNonceBase64 must be valid canonical Base64');
        }
        senderNonce = Buffer.from(sClean, 'base64');
        receiverNonce = Buffer.from(rClean, 'base64');
        if (senderNonce.length !== 32 || receiverNonce.length !== 32) {
            throw new Error('Both sender and receiver nonces must decode to exactly 32 bytes');
        }

        xorNonce = Buffer.alloc(32);
        for (let i = 0; i < 32; i += 1) {
            xorNonce[i] = senderNonce[i] ^ receiverNonce[i];
        }

        const salt = xorNonce.subarray(0, 20);
        const iv = xorNonce.subarray(20, 32);
        aesKey = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.alloc(0), 32));

        return {
            sharedSecret,
            xorNonce,
            salt,
            iv,
            aesKey,
        };
    } catch (err) {
        zeroizeBuffer(sharedSecret);
        zeroizeBuffer(xorNonce);
        zeroizeBuffer(aesKey);
        throw err;
    } finally {
        zeroizeBuffer(senderNonce);
        zeroizeBuffer(receiverNonce);
    }
}

/**
 * Encrypts FHIR JSON string/object with AES-256-GCM (no AAD),
 * returning base64(ciphertext || 16B tag) and official lowercase hex MD5 checksum
 * of raw unencrypted UTF-8 plaintext bytes.
 */
function encryptFhirPayload({
    plaintext,
    senderPrivateKeyHex,
    senderPrivateKeyPem = null,
    senderNonceBase64,
    receiverPublicKeyBase64,
    receiverCurve = null,
    receiverNonceBase64,
} = {}) {
    const rawStr = typeof plaintext === 'string'
        ? plaintext
        : JSON.stringify(plaintext === undefined ? '' : plaintext);
    const plaintextBuf = Buffer.from(rawStr, 'utf8');
    let session = null;

    try {
        const checksum = crypto.createHash('md5').update(plaintextBuf).digest('hex');

        session = deriveSessionKeyAndIv({
            privateKeyHex: senderPrivateKeyHex,
            privateKeyPem: senderPrivateKeyPem,
            peerPublicKeyBase64: receiverPublicKeyBase64,
            peerCurve: receiverCurve,
            senderNonceBase64,
            receiverNonceBase64,
        });

        const cipher = crypto.createCipheriv('aes-256-gcm', session.aesKey, session.iv, { authTagLength: 16 });
        const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
        const authTag = cipher.getAuthTag();
        const combined = Buffer.concat([ciphertext, authTag]);

        return {
            encryptedBase64: combined.toString('base64'),
            checksum,
        };
    } finally {
        zeroizeBuffer(plaintextBuf);
        if (session) {
            zeroizeBuffer(session.sharedSecret);
            zeroizeBuffer(session.aesKey);
            zeroizeBuffer(session.xorNonce);
        }
    }
}

/**
 * Decrypts AES-256-GCM Fidelius ciphertext (verifies 16-byte GCM auth tag, optional MD5 checksum,
 * fatal UTF-8 validation, and secret-buffer zeroization).
 */
function decryptFhirPayload({
    encryptedBase64,
    receiverPrivateKeyHex,
    receiverPrivateKeyPem = null,
    receiverNonceBase64,
    senderPublicKeyBase64,
    senderCurve = null,
    senderNonceBase64,
    expectedChecksum = null,
    checksum = null,
} = {}) {
    const expected = expectedChecksum !== null && expectedChecksum !== undefined ? expectedChecksum : checksum;
    let cleanExpected = null;
    if (expected !== null && expected !== undefined) {
        cleanExpected = String(expected).trim().toLowerCase();
        if (!HEX_MD5_REGEX.test(cleanExpected)) {
            throw new Error('Expected checksum must be a 32-character hexadecimal MD5 digest');
        }
    }

    const cleanedCipher = String(encryptedBase64 || '').trim();
    if (!cleanedCipher || cleanedCipher.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(cleanedCipher)) {
        throw new Error('Encrypted payload is not valid canonical Base64');
    }
    const combined = Buffer.from(cleanedCipher, 'base64');
    if (combined.length < 16) {
        throw new Error('Encrypted payload too short to contain GCM authentication tag');
    }

    const ciphertext = combined.subarray(0, combined.length - 16);
    const authTag = combined.subarray(combined.length - 16);

    let session = null;
    let plainBuf = null;
    try {
        session = deriveSessionKeyAndIv({
            privateKeyHex: receiverPrivateKeyHex,
            privateKeyPem: receiverPrivateKeyPem,
            peerPublicKeyBase64: senderPublicKeyBase64,
            peerCurve: senderCurve,
            senderNonceBase64,
            receiverNonceBase64,
        });

        const decipher = crypto.createDecipheriv('aes-256-gcm', session.aesKey, session.iv, { authTagLength: 16 });
        decipher.setAuthTag(authTag);
        plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

        if (cleanExpected !== null) {
            const actualMd5 = crypto.createHash('md5').update(plainBuf).digest('hex');
            const expectedBuf = Buffer.from(cleanExpected, 'utf8');
            const actualBuf = Buffer.from(actualMd5, 'utf8');
            if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
                throw new Error('Decrypted FHIR payload MD5 checksum mismatch');
            }
        }

        return UTF8_FATAL_DECODER.decode(plainBuf);
    } finally {
        zeroizeBuffer(plainBuf);
        if (session) {
            zeroizeBuffer(session.sharedSecret);
            zeroizeBuffer(session.aesKey);
            zeroizeBuffer(session.xorNonce);
        }
    }
}

function createCryptoProvider({ mode = 'native', cliPath = null } = {}) {
    if (!['native', 'fidelius-cli'].includes(mode)) {
        throw new Error(`Unsupported crypto provider mode: '${mode}'`);
    }
    return {
        mode,
        cliPath: cliPath || null,
        P,
        A,
        B,
        N,
        GX,
        GY,
        H,
        verifyCurveEquation,
        scalarMul,
        pointAdd,
        encodePublicKeySpkiBase64,
        decodePublicKey,
        parsePeerEcdhPublicKey,
        normalizeCurveName,
        generateKeyMaterial,
        deriveSessionKeyAndIv,
        encryptFhirPayload,
        decryptFhirPayload,
    };
}

module.exports = {
    P,
    A,
    B,
    N,
    GX,
    GY,
    H,
    verifyCurveEquation,
    modInv,
    pointAdd,
    scalarMul,
    encodePublicKeySpkiBase64,
    decodePublicKey,
    parsePeerEcdhPublicKey,
    normalizeCurveName,
    generateKeyMaterial,
    deriveSessionKeyAndIv,
    encryptFhirPayload,
    decryptFhirPayload,
    createCryptoProvider,
};
