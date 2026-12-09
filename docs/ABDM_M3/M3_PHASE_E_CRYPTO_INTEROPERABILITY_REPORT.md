# Medical365 HMS — ABDM HIE-CM v3 M3-E Fidelius Cryptographic Interoperability Report

**Module Verified:** `server/src/modules/abdm/m3/m3.crypto.service.js`  
**Reference Specification:** Official NHA / ABDM Fidelius (`mgrmtech/fidelius-cli`, Java BouncyCastle short-Weierstrass `org.bouncycastle.math.ec.custom.djb.Curve25519`)  
**Verification Verdict:** **CRYPTOGRAPHICALLY VERIFIED BYTE-FOR-BYTE AGAINST OFFICIAL FIDELIUS REFERENCE VECTORS**

---

## 1. Why Native OpenSSL / Node `x25519` Was Rejected

During independent audit and runtime verification on Node `v24.11.1` / OpenSSL `3.5.4`:
1. Node/OpenSSL's built-in `crypto.generateKeyPairSync('x25519')` implements **RFC 7748 Montgomery Curve25519** (`OID 1.3.101.110`, 32-byte little-endian clamped $u$-coordinate).
2. ABDM's Java reference implementation (`mgrmtech/fidelius-cli`) uses **BouncyCastle short-Weierstrass Curve25519** (`Wei25519`, $y^2 = x^3 + Ax + B \pmod P$) wrapped in a **309-byte X.509 `SubjectPublicKeyInfo` DER** structure (`id-ecPublicKey` OID `1.2.840.10045.2.1` + explicit field/curve parameters + uncompressed point `0x04 || X || Y`) or a **65-byte uncompressed point**.
3. Passing RFC 7748 `x25519` keys across ABDM HIE-CM v3 causes peer HIP/Gateway decryption failures (`ABDM-9999`), so `m3.crypto.service.js` and `m3.validation.js` explicitly reject Montgomery `X25519` (`INCOMPATIBLE_MONTGOMERY_KEY`) and implement exact constant-structure Jacobian Montgomery-ladder arithmetic over BouncyCastle `Wei25519` in pure Node `BigInt`.

---

## 2. Verified Mathematical & Binary Parameters

| Parameter | Verified Exact Value |
| :--- | :--- |
| Prime Field $P$ | `0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed` ($2^{255} - 19$) |
| Short-Weierstrass $A$ | `0x2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA984914A144` |
| Short-Weierstrass $B$ | `0x7B425ED097B425ED097B425ED097B425ED097B425ED097B4260B5E9C7710C864` |
| Prime Subgroup Order $N$ | `0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed` |
| Cofactor $H$ | `8` |
| Generator $G_x$ | `0x2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad245a` |
| Generator $G_y$ | `0x20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9` |
| X.509 SPKI DER Prefix | `244` bytes (`308201313081eb06072a8648ce3d02013081df...034200`) -> **`309` bytes total SPKI** |
| Curve25519 Checksum | Lowercase 32-char hexadecimal `MD5(plaintextUtf8Bytes)` verified via `crypto.timingSafeEqual` |
| HKDF-SHA256 & AES-GCM | `xor = senderNonce ^ receiverNonce`; `salt = xor[0..20)`; `iv = xor[20..32)`; `aesKey = HKDF-SHA256(sharedSecret32B, salt, "", 32)`; AES-256-GCM + 16-byte tag |

---

## 3. Official `mgrmtech/fidelius-cli` README Vector Proof (`M3E-VEC-01`)

Verified directly inside offline suite `server/test/test_abdm_m3_phase_e.js` (`M3E-VEC-01`):

- **Plaintext:** `"Wormtail should never have been Potter cottage's secret keeper."`
- **Sender Private Key (Base64):** `AYhVZpbVeX4KS5Qm/W0+9Ye2q3rnVVGmqRICmseWni4=`
- **Derived `[d_sender]G` Raw 65B (`0x04||X||Y`):** `BABVt+mpRLMXiQpIfEq6bj8hlXsdtXIxLsspmMgLNI1SR5mHgDVbjHO2A+U4QlMddGzqyEidzm1AkhtSxSO2Ahg=` (exact match)
- **Requester Private Key (Base64):** `DMxHPri8d7IT23KgLk281zZenMfVHSdeamq0RhwlIBk=`
- **Derived `[d_req]G` Raw 65B (`0x04||X||Y`):** `BAheD5rUqTy4V5xR4/6HWmYpopu5CO+KO8BECS0udNqUTSNo91TIqIIy1A4Vh+F94c+n9vAcwXU2bGcfsI5f69Y=` (exact match)
- **Sender Nonce (32B Base64):** `lmXgblZwotx+DfBgKJF0lZXtAXgBEYr5khh79Zytr2Y=`
- **Requester Nonce (32B Base64):** `6uj1RdDUbcpI3lVMZvijkMC8Te20O4Bcyz0SyivX8Eg=`
- **Encrypt Output Match:** `pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw==` (**byte-for-byte identical** to official README ciphertext!)
- **Decrypt Output Match (both 65B raw & 309B X.509 SPKI DER public keys):** `"Wormtail should never have been Potter cottage's secret keeper."` with verified MD5 checksum (`checksumVerified === true`).

---

## 4. Security Hardening & Edge Cases Verified

1. **253-Bit Uniform Scalar Rejection Sampling Fix:** Initial random 256-bit draws (`crypto.randomBytes(32)`) had only ~6.25% probability of falling below $N \approx 2^{252}$. Applying top-3-bit masking (`candidate[0] &= 0x1f`) restricts candidates uniformly to $[0, 2^{253} - 1]$ with `> 50%` acceptance per draw over up to `128` attempts, guaranteeing zero modular bias and negligible failure probability.
2. **Small-Subgroup / Torsion Point Rejection:** Curve cofactor is $H = 8$. Verified that on-curve order-2 torsion point `(486662/3 mod P, 0)` (`BCqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrSRRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`) satisfies `isPointOnCurve === true` and `[8]P === O`, and is rejected by `parsePublicKey` with `INVALID_EC_SUBGROUP`, alongside `[N]P !== O` checks.
3. **32-Byte Zero-Padding:** `deriveSharedSecret` encodes the big-endian ECDH $X$-coordinate via `x.toString(16).padStart(64, '0')` to prevent intermittent 31-byte truncation when the MSB is `0x00`.
4. **Fail-Closed Verification & Memory Zeroization:** Shared secret, derived AES key, IV, temporary plaintext buffers, and private key byte buffers are zeroed via `.fill(0)` in `finally` / error paths; GCM auth tag and MD5 mismatch fail closed without returning partial plaintext.
