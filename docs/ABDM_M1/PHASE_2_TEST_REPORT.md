# Medical365 HMS — ABDM HIE-CM v3 Milestone 1: Phase 2 Test Report

- **Date:** 2026-12-02
- **Test Runner:** `node server/test/test_abdm_m1_phase2.js`
- **Database Safety:** Strictly isolated — never loads `server/.env`, never connects to Atlas MongoDB, never drops/modifies collections. Runtime ephemeral keys generated in-memory via `crypto.randomBytes`.

---

## Summary

| Check / Suite | Environment | Total | Passed | Failed | Blocked / Not Run |
|---|---|---|---|---|---|
| **Phase 2 Automated Suite (`test_abdm_m1_phase2.js`)** | Isolated Node + Local Express (`127.0.0.1:0`) + Mock ABDM HTTP + Stubbed Mongoose Models | **13** | **13** | **0** | 0 |
| **Live Atlas Duplicate & Index Scan (`scan_abdm_duplicates_readonly.cjs`)** | Read-Only Atlas query attempt | 1 | 0 | 0 | **1 (`TIMEOUT`: Atlas IP whitelist restriction)** |
| **Legacy DB Test Suites (`test_abdm_*.js`) & Live Sandbox** | Shared Atlas DB / Live ABDM Gateway | — | — | — | Intentionally Not Executed in Phase 2 |

---

## Detailed Case Results (`node server/test/test_abdm_m1_phase2.js`)

| # | Category | Test Case Name | Result | Infrastructure Used | Key Assertions Verified |
|---|---|---|---|---|---|
| 1 | Syntax | All 10 Phase 2 backend/script files pass `node --check` | **PASS** | Local Node `execFileSync` | Verified clean syntax on all 10 created/modified JS files. |
| 2 | Imports & Models | Phase 2 Mongoose models and `tenantModels` helper register cleanly | **PASS** | Isolated Node + Fake `tenantDb` | Verified `AbdmTxn`, `AbdmConsentAgreement`, `getTenantModels` ABDM schema parity, unique partial index declaration, and model exports. |
| 3 | Config | Valid sandbox configuration & OTP policy defaults (`60s` cooldown, max `2` resends) | **PASS** | Isolated Env | `entityType === 'PRIVATE'`, `resendCooldownMs === 60000`, `maxResends === 2`, `resendLockMs === 1800000`, `paths.onShare` set. |
| 4 | Config | Fail-closed in production when JWKS URL is missing or unsigned bypass enabled | **PASS** | Reloaded `abdm.config.js` snapshots | Rejects missing `ABDM_JWKS_URL`, rejects `ABDM_ALLOW_UNSIGNED_CALLBACKS=true` in production, rejects mixed `phrsbx` URL in production. |
| 5 | HTTP Client | Dynamic certificate `encryptionAlgorithm` parsing (SHA-1, SHA-256 & strict unknown rejection), redirect block & retry | **PASS** | Local HTTP Mock Server (`127.0.0.1:0`) + Real RSA 2048 Keypair | Verifies dynamic OAEP SHA-256 encryption & private-key decrypt, unknown algorithm refusal (`PKCS1Padding`), `enrolByAadhaar` returning `isNew: false` & `tokens`, GET `503 -> 200` retry, POST `500` single attempt (no retry), and `302` redirect block (`maxRedirects: 0`). |
| 6 | Token Crypto | Invalid encryption keys fail closed (missing, short, placeholder, `JWT_SECRET` reuse) | **PASS** | Isolated `AbdmLinkToken.validateEncryptionKey` | All 4 weak/missing/colliding key configurations rejected deterministically. |
| 7 | Token Vault | `AbdmTxn` encrypts temporary X/R/T tokens, detects tampering, enforces expiry, redacts JSON | **PASS** | Isolated `AbdmTxn` instance + AES-256-GCM | Ciphertext uses `v2:` prefix without plaintext; decrypted match verified; authTag tamper rejected; expired `xTokenExpiresAt` throws expiry error; `toJSON()` excludes tokens and `otpHash`. |
| 8 | Consent Model | Consent enforces mandatory declarations, blocks invalid grants & preserves append-only history | **PASS** | Isolated `AbdmConsentAgreement` schema + `hydrate()` pre-hooks | Rejects `termsAccepted: false`, rejects `alternateDocumentOptIn: true` during Aadhaar flow, validates `GRANTED` evidence, blocks reassigning `patientId` after init, blocks `status` mutation and `findOneAndUpdate`. |
| 9 | Duplicate Guard | `User` & `ClinicPatient` normalize blank strings and block duplicate ABHA within same tenant | **PASS** | Isolated models + Mocked `findOne` lookup | Blank ABHA strings normalize to `null`; same ABHA blocked within Hospital A (`409` / `11000`), allowed in Hospital B, blocked within Clinic A (`409` returning `patientUid`). |
| 10 | Migration Script | `migrate-abdm-unique-indexes` validates non-destructive dry-run, duplicate refusal, and safe apply | **PASS** | Mocked `mongoose.connection.collection` | Dry-run reports duplicate group without DB mutation or PII; `--apply` throws with `>0` duplicates; `--apply` drops legacy sparse index and creates partial unique indexes when `0` duplicates exist. |
| 11 | ABHA Service | `startLink MOBILE_OTP` uses `['abha-login', 'mobile-verify']` and enforces `60s` / `2`-resend lock | **PASS** | Mocked Mongoose + Mocked `abdmClient` | Verified exact scope array `['abha-login', 'mobile-verify']`, `429` cooldown reject before `60s`, resend #1 & #2 increment `resendCount`, resend #3 throws `"Maximum OTP resend attempts reached. Please try again after 30 mins"`. |
| 12 | RBAC & Tenant Isolation | HTTP `/api/abdm/abha` rejects denied roles, enforces cross-tenant block & supports `ClinicPatient` | **PASS** | In-Memory Express (`127.0.0.1:0`) + Real JWT & `auth.middleware` | Hospital doctor `200` (masked ABHA); `labtechnician` `403`; Hospital B doctor on Hospital A patient `404`; Clinic doctor on `ClinicPatient` `200`; cross-tenant Hospital <-> Clinic rejected `404`. |
| 13 | Rate Limiter | Tenant-scoped key generator, max 2 resends limiter & multi-instance prod guard work | **PASS** | In-Memory Express + `rateLimiter.js` | Distinct keys across tenants (`h1:u1:s1` vs `h2:u1:s1`), production multi-instance check throws without shared store, `abdmOtpResendLimiter` returns `429` with exact M1 message on 3rd attempt. |
