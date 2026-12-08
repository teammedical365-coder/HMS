# Medical365 HMS — ABDM HIE-CM v3 Milestone 1: Phase 2 Implementation Report

- **Phase:** Phase 2 — Security Hardening, Config, HTTP Client, Transaction/Token Vault, Consent Model, Patient Mapping Foundation & Rate Limiting
- **Date:** 2026-12-02
- **Scope:** ALL hospitals (`User` + tenant DB sync) & ALL simple clinics (`ClinicPatient`), Entity Type `PRIVATE`
- **Status:** `READY FOR REVIEW (Isolated Suite: 13/13 Passed; Live Atlas Index Migration Pending Whitelist)`

---

## 1. Files Inspected
- **Documentation & Planning Baseline:** `docs/ABDM_M1/AUDIT-REPORT.md`, `INTEGRATION-PLAN.md`, `API-MAPPING.md`, `SECURITY-REVIEW.md`, `TEST-CASES.md`, `IMPLEMENTATION-LOG.md`, `FINAL-VERIFICATION-REPORT.md`.
- **Official M1 Spec Reference:** `references/foundations.md` (RSA/OAEP algorithm rules & headers), `create-abha-aadhaar-otp.md`, `login-abha-number.md`, `login-abha-address.md`, `update-mobile.md`, `find-abha-mobile.md`, `login-aadhaar-otp.md`, `scan-and-share.md`.
- **Repository Code & Config:** `server/.env.example`, `server/src/modules/abdm/abdm.config.js`, `abdm.client.js`, `abha.service.js`, `server/src/models/abdmTxn.model.js`, `abdmLinkToken.model.js`, `user.model.js`, `clinicPatient.model.js`, `consentTemplate.model.js`, `server/src/routes/consent.routes.js`, `server/src/db/tenantModels.js`, `server/src/db/db.js`, `server/src/middleware/rateLimiter.js`, `server/src/middleware/auth.middleware.js`, `server/scripts/migrate-package-id-index.js`, `docker-compose.local.yml`.

---

## 2. Files Created
1. [abdmConsentAgreement.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmConsentAgreement.model.js) *(Placed under `server/src/models/` to match existing repository ABDM model structure rather than duplicating inside `modules/abdm/`)* — Append-only ABDM M1 Consent v1.4 (`PRIVATE`) agreement & withdrawal history model.
2. [migrate-abdm-unique-indexes.js](file:///d:/Medical365%20Project/HMS/server/scripts/migrate-abdm-unique-indexes.js) — Non-destructive dry-run-by-default audit & `--apply` compound unique partial index migration script for `users` and `clinicpatients` (ZERO PII logged).
3. [test_abdm_m1_phase2.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2.js) — Completely isolated Phase 2 test suite (`13/13` passing tests, zero `.env` or production DB access).
4. Phase 2 Reports in `docs/ABDM_M1/`: `PHASE_2_IMPLEMENTATION_REPORT.md`, `PHASE_2_FILE_CHANGELOG.md`, `PHASE_2_TEST_REPORT.md`.

---

## 3. Files Modified
1. [server/.env.example](file:///d:/Medical365%20Project/HMS/server/.env.example)
2. [server/src/modules/abdm/abdm.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js)
3. [server/src/modules/abdm/abdm.client.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.client.js)
4. [server/src/models/abdmTxn.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmTxn.model.js)
5. [server/src/models/user.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/user.model.js)
6. [server/src/models/clinicPatient.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/clinicPatient.model.js)
7. [server/src/db/tenantModels.js](file:///d:/Medical365%20Project/HMS/server/src/db/tenantModels.js)
8. [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js)
9. [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js) *(Minimum compatibility fixes ONLY for Section 5 #5/#6/#7: `'mobile-verify'` scope, 60s/2-resend policy, encrypted temporary token persistence)*

*(Note: Pre-existing uncommitted LMS and AI Assistant files on `main` were completely preserved untouched.)*

---

## 4. Features Implemented
- **Centralized Environment Config (`abdm.config.js`, `.env.example`):** Added `entityType: 'PRIVATE'`, `phrWebBase` (`phrsbx.abdm.gov.in` / `phr.abdm.gov.in`), configurable `timeoutMs`, `retryCount`, `otpPolicy` (`resendCooldownMs: 60000`, `maxResends: 2`, `resendLockMs: 1800000`, `maxVerifyAttempts: 5`, `txnTtlMs: 900000`), and `paths.onShare` (`/patient-share/v3/on-share`). Fail-closed startup checks prevent unsigned callbacks or sandbox/http URLs in production/staging.
- **Hardened & Complete M1 HTTP Client (`abdm.client.js`):**
  - Dynamic `encryptionAlgorithm` parsing from `/v3/profile/public/certificate` (SHA-1 OAEP, SHA-256 OAEP, strict refusal on unrecognized algorithm).
  - Controlled retry: single `401` gateway token refresh + transient retry strictly limited to idempotent `GET` calls (`retryCount`), zero redirect following (`maxRedirects: 0`), `ArrayBuffer` error decoding without exposing secrets/OTP/tokens.
  - Added full documented M1 v3 client surface (`enrol` mobile/email OTP + `auth/byAbdm`, `suggestion`, `abha-address`, `profile/account` + `qrCode`/`abha-card`/`download-abha-card`/`request/token` + `update-mobile`, `abha/search` by mobile, PHR web login suite `v3/phr/web/login/*`, and `sendPatientOnShare`), plus extracting `tokens` & `isNew` cleanly on `enrolByAadhaar` & `verifyLogin`.
- **Transaction & Encrypted Token Lifecycle (`abdmTxn.model.js`):**
  - Supports nullable `patientId` + `sessionId` for pre-registration workflows, expanded `flow` enum across all M1 journeys, `resendCount`/`maxResends`/`resendLockedUntil`, `consentAgreementId`, `sanitizedError`, `35`-minute TTL (temporary txn only), and AES-256-GCM temporary token vault (`setTemporaryTokens`, `getTemporaryToken`, `clearTemporaryTokens`) reusing `AbdmLinkToken.encryptToken`/`decryptToken` with expiry rejection & `toJSON`/`toObject` redaction.
- **Append-Only Consent Model (`abdmConsentAgreement.model.js`):**
  - Enforces official M1 `v1.4` (`PRIVATE`) terms + 5 declarations (`alternateDocumentOptIn === false` for Aadhaar OTP) + dynamic healthcare worker and beneficiary confirmations + language (`en`, `hi`, regional locales).
  - Prevents implicit grant defaults and blocks overwriting historical consent rows (allowing only one-time pre-reg `null -> patientId` link; withdrawals insert a linked `'WITHDRAWN'` child event referencing `parentConsentId`).
- **Patient ABHA Mapping Foundation (`user.model.js`, `clinicPatient.model.js`, `tenantModels.js`):**
  - Added optional M1 demographic/sync fields (`dayOfBirth`, `monthOfBirth`, `fullDob`, `abhaMobile`, `abhaAddressList`, `lastSyncedAt`) cleanly across Hospital `User`, Clinic `ClinicPatient`, and tenant DB `userSchema`.
  - Added normalization (`"" -> null`, lowercase address) and pre-save + static tenant-scoped 1:1 duplicate guards (`assertUniqueAbdmMapping`) across both Hospital and Clinic models.
  - Registered `AbdmTxn` & `AbdmConsentAgreement` (plus existing ABDM models) in `getTenantModels()`.
- **Minimum Compatibility Fixes (`abha.service.js`) & Rate Limiting (`rateLimiter.js`):**
  - Fixed `MOBILE_OTP` scope bug (`['abha-login', 'mobile-verify']`), aligned resend cooldown to `60s` + max `2` resends (`30m` lock with `"Maximum OTP resend attempts reached. Please try again after 30 mins"`), persisted returned `X-token`/`R-token` encrypted via `AbdmTxn`.
  - Updated ABDM rate limiter keys to scope cleanly by `${hospitalId}:${userId}:${patientOrSessionId}`, added `abdmOtpResendLimiter` (`2` per `30m`), and added `setAbdmRateLimitStoreFactory` + `validateAbdmRateLimiterConfig()` shared-store requirement check for multi-instance production.

---

## 5. Security Improvements Applied
1. Fail-closed validation if `ABDM_ALLOW_UNSIGNED_CALLBACKS=true` in production/staging (`rawAllowUnsignedCallbacks` snapshot check) or HTTPS base URLs missing.
2. Eliminated hardcoded SHA-1 assumption; dynamically matches certificate `encryptionAlgorithm` per official `foundations.md`.
3. Eliminated `X-token`/`R-token`/`T-token` discarding without leaking raw tokens: persisted encrypted via AES-256-GCM, redacted from `toJSON`/`toObject`, validated on expiry.
4. Enforced append-only non-overwritable consent audit history and mandatory affirmative declarations before `GRANTED`.
5. Fixed `MOBILE_OTP` scope omission and added `assertUniqueAbdmMapping` pre-save guard + non-destructive index migration script.
6. Added multi-instance production shared rate-limiter store guard (`validateAbdmRateLimiterConfig()`).

---

## 6. Database / Index & Duplicate Audit Findings
- **Live Atlas Audit Attempt (`scan_abdm_duplicates_readonly.cjs`):** Connection to configured MongoDB Atlas timed out (`IP whitelist / network access restriction` in this execution environment), so live production/dev `users` and `clinicpatients` collections could not be inspected.
- **Safety Decision (Rule 4E & Rule 3 Compliance):** Because live Atlas could not be scanned for existing duplicates or legacy non-unique index name collisions (`hospitalId_1_abdm.abhaNumber_1`), declaring `{ unique: true }` directly on `user.model.js` `autoIndex` was **deliberately deferred to [`migrate-abdm-unique-indexes.js`](file:///d:/Medical365%20Project/HMS/server/scripts/migrate-abdm-unique-indexes.js)** (`--apply` refuses execution if any duplicate exists and drops legacy non-unique indexes cleanly before creating `unique_hospital_abdm_abhaNumber` & `unique_hospital_abdm_abhaAddress`). Application-level 1:1 enforcement via `User.assertUniqueAbdmMapping` + `pre('save')` IS active immediately across both `User` and `ClinicPatient`.
- `tenantModels.js` now declares matching compound partial unique ABDM indexes for tenant DB `userSchema`.

---

## 7. Tests Executed & Summary Results
- **`node server/test/test_abdm_m1_phase2.js` (Isolated):** **13 PASSED, 0 FAILED** (syntax, imports/models, config fail-closed rules, dynamic RSA/OAEP SHA-256 + mock HTTP client redirect/retry, invalid key rejection, `AbdmTxn` token encryption/tamper/expiry/redaction, `AbdmConsentAgreement` v1.4 & immutability, `User`/`ClinicPatient` duplicate prevention, migration dry-run/apply guard, `abha.service` `'mobile-verify'` scope & 60s/2-resend lock, HTTP RBAC & Hospital/Clinic cross-tenant isolation, rate limiter multi-instance guard).
- **Existing `test_abdm_*.js` & Live Atlas Migration:** Not executed against Atlas due to Phase 2 non-destructive safety rules and Atlas IP restriction. Live ABDM Sandbox calls were **not** executed (Phase 5 scope).

---

## 8. Known Issues, Remaining Phase 2 Operational Items & Phase 3 Dependencies
1. **Remaining Operational Steps (Environment/DBA):**
   - Whitelist workstation/CI IP on MongoDB Atlas and run `node server/scripts/migrate-abdm-unique-indexes.js` (dry-run) followed by `--apply` if `0` duplicates confirmed.
   - Set `ABDM_JWKS_URL` in live `server/.env` once verified with sandbox/production gateway and flip `ABDM_ALLOW_UNSIGNED_CALLBACKS=false`.
   - If running multi-instance production workers, configure `ABDM_RATE_LIMIT_STORE_MODULE` (e.g. Redis store) and call `validateAbdmRateLimiterConfig()` at server boot.
2. **Phase 3 Dependencies Ready Now:**
   - Pre-registration ABHA routes & session state machine in `abha.service.js` / `abha.controller.js` / `abha.routes.js` can now consume `AbdmTxn.sessionId` + `setTemporaryTokens` + `AbdmConsentAgreement.recordGrant` + `abdm.client.js` M1 v3 methods.
   - Scan & Share webhook (`POST /api/v3/hip/patient/share` HTTP `200` ACK, `abdm.inbox.processor.js` routing, `hip.service.js:onPatientShare`, `abdm.client.sendPatientOnShare`) intentionally deferred to Phase 3.
