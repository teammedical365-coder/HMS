# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase E Implementation Report

**Scope Completed:** M3-D Audit Remediation + M3-E Fidelius Cryptography (`Wei25519` ECDH + HKDF-SHA256 + AES-256-GCM + MD5 verification) + Secure Data-Push Decryption Boundary (`M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1`)  
**Boundary Enforced:** Stops cleanly after verified page decryption & encrypted boundary storage at rest; **M3-F** (FHIR parsing & `AbdmM3RetrievedRecord` persistence), **M3-G** (clinical UI record viewer), and **M3-H** (live ABDM Sandbox/Mongo verification) remain strictly deferred.

---

## 1. Architecture & Dataflow Summary

1. **Cryptographic Core (`server/src/modules/abdm/m3/m3.crypto.service.js`):**
   - Pure Node `BigInt` Jacobian Montgomery-ladder implementation over BouncyCastle short-Weierstrass `Curve25519` (`Wei25519`).
   - `generateEphemeralKeyMaterial({ expiryMinutes, now })`: generates uniform 253-bit private scalars via masked rejection sampling, encodes 309-byte X.509 SPKI DER `x509PublicKey`, generates 32-byte CSRNG nonce, and formats HIU `keyMaterial`.
   - `parsePublicKey`, `parsePrivateKey`, `deriveSharedSecret`, `deriveAesKeyAndIv`, `encryptPayload`, `decryptPayload`: strict Base64 checks, ASN.1 SPKI DER verification, Montgomery `X25519` rejection, off-curve/subgroup `[8]P != O` & `[N]P == O` validation, zero-padded 32B ECDH secret, nonce XOR HKDF-SHA256 (`salt[0..20)`, `iv[20..32)`), AES-256-GCM 16B tag check, timing-safe UTF-8 plaintext MD5 check, and sensitive buffer zeroization.
2. **Configuration & Runtime Gates (`server/src/modules/abdm/m3/m3.config.js`, `m3.validation.js`):**
   - Added `maxEntryCiphertextBytes` (`ABDM_M3_MAX_ENTRY_CIPHERTEXT_BYTES`, default `2000000`) and `allowedClients` (`ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS`).
   - Safely wraps `AbdmLinkToken.validateEncryptionConfig({ requireKey: false })` inside `getM3ReadinessReport()` so misconfigured keys fail closed without throwing.
   - Computes `fideliusInteropVerified` dynamically from `ABDM_M3_FIDELIUS_ENABLED` (`!== 'false'`), `m3Crypto.isVerifiedFidelius`, and `m3Crypto.isCryptoRuntimeReady()`.
   - Updated `inspectSpkiDerPublicKey` (`m3.validation.js`) to accept verified 309-byte SPKI DER & 65-byte `0x04` Wei25519 points while preserving Montgomery `X25519` and synthetic invalid buffer rejections.
3. **HI Request & Decryption Boundary (`server/src/modules/abdm/m3/m3.dataflow.service.js`):**
   - `resolveVerifiedEphemeralKeyMaterial` uses `m3.crypto.service.js` by default when `readiness.fideliusInteropVerified === true` and fails closed (`503 M3E_CRYPTO_BLOCKED`) when disabled (`ABDM_M3_FIDELIUS_ENABLED=false`) or missing `ABDM_TOKEN_ENCRYPTION_KEY`.
   - Added `decryptAndVerifyDataPushPage({ hiReq, artefact, keyVault, body, now })`:
     - Re-validates consent usability (`artefact.isUsableAt(now)`), HIU `keyExpiry`, sender `dhPublicKey.expiry`, vaulted ephemeral private key + nonce, care-context membership, allowed media types (`application/fhir+json`, `application/json`), `maxEntryCiphertextBytes`, mandatory 32-hex MD5 `checksum`, AEAD GCM decryption, and valid JSON object parsing.
     - Produces `{ schemaVersion: 'M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1', fhirValidationStatus: 'PENDING_M3F_FHIR_VALIDATION', entries: [...] }` without creating `AbdmM3RetrievedRecord` entries.
4. **Peer Data Push Intake & Callback Security (`server/src/modules/abdm/m3/m3.callback.service.js`, `m3.controller.js`):**
   - `verifyDataPushBearerToken` enforces optional `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS` allow-list (`403 DATA_PUSH_CLIENT_FORBIDDEN`) in addition to fail-closed JWT/JWKS validation.
   - `handleDataPush` loads `EPHEMERAL_KEY_VAULT` with `+ephemeralPrivateKeyEncrypted +receiverNonceEncrypted`, executes `decryptAndVerifyDataPushPage` **before** storing `DATA_PUSH_PAGE` (`decryptionStatus = 'DECRYPTED'`) or adding to `receivedPages`, stores `canonicalBoundaryJson` encrypted at rest via `pageDoc.setEncryptedPushPayload(...)` while preserving raw envelope `payloadChecksumSha256` for idempotent duplicate retries, transitions `AbdmM3HealthInfoRequest` cleanly to `'TRANSFERRING'` -> `'RECEIVED'` (never `'COMPLETED'`), and records `DATA_PUSH_DECRYPTION_FAILED` / `DATA_PUSH_PAGE_DECRYPTED` without leaking plaintext or key material.
   - `ABDM_M3_FIDELIUS_ENABLED=false` preserves fail-closed `'STAGED_UNVERIFIED'` quarantine (never `'RECEIVED'` or `'COMPLETED'`).

---

## 2. Modified & Created Files Inventory

| File | Purpose |
| :--- | :--- |
| `server/src/modules/abdm/m3/m3.crypto.service.js` | **Created** — Verified BouncyCastle `Wei25519` ECDH + HKDF-SHA256 + AES-256-GCM + MD5 implementation |
| `server/src/modules/abdm/m3/m3.config.js` | Added `maxEntryCiphertextBytes`, `allowedClients`, safe encryption check & `ABDM_M3_FIDELIUS_ENABLED` readiness wiring |
| `server/src/modules/abdm/m3/m3.validation.js` | Added verified `Wei25519` point acceptance, `purpose.code` check in HI validation, monotonic predecessor helpers |
| `server/src/modules/abdm/m3/m3.consent.service.js` | Enforced `patientIdFilter` on `syncConsentRequestStatus`, `fetchConsentArtefactDetail`, and timeline audit query |
| `server/src/modules/abdm/m3/m3.dataflow.service.js` | Integrated `m3.crypto.service.js`, `HI_REQUEST_DENIED` audit logging, and `decryptAndVerifyDataPushPage` boundary |
| `server/src/modules/abdm/m3/m3.callback.service.js` | Enforced `allowedClients`, atomic monotonic consent guards, sticky `REVOKED`, key vault purge & M3-E `handleDataPush` |
| `server/src/modules/abdm/m3/m3.controller.js` | Passed `patientIdFilter` on sync/fetch & surfaced `fhirValidationStatus`/`verifiedEntryCount` in data-push response |
| `server/src/models/abdmM3AuditEvent.model.js` | Scrubs `sharedSecret`, `aesKey`, `keyMaterial`, `nonce`, `plaintext`, and PEM key blocks |
| `server/test/test_abdm_m3_phase_e.js` | **Created** — Dedicated offline M3-E Fidelius vector, crypto attack, data-push & M3-D audit test suite |
| `server/test/test_abdm_m3_phase_b/c/d.js` | Updated assertions from pre-M3-E `BLOCKED` defaults to M3-E active + `ABDM_M3_FIDELIUS_ENABLED=false` gate checks |

---

## 3. Strictly Deferred After M3-E Boundary
- **M3-F (FHIR Validation & Clinical Storage):** Reading `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` from `AbdmM3DataPushTxn`, validating FHIR R4/NRCES resources, writing `AbdmM3RetrievedRecord`, transitioning HI requests to `COMPLETED`, and dispatching live `/data-flow/v3/health-information/notify`.
- **M3-G (UI Clinical Record Viewer):** Decrypted longitudinal patient health record rendering in `AbdmHiuDashboard.jsx`.
- **M3-H (Live Sandbox & MongoDB Verification):** Live ABDM Sandbox Swagger verification, live HIP push JWKS certification, and Atlas/MongoDB unique/TTL execution.
