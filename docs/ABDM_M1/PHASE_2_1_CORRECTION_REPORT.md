# Medical365 HMS — ABDM HIE-CM v3 Milestone 1
# Phase 2.1 Correction & Regression Verification Report

- **Date:** 2026-12-02
- **Branch:** `main`
- **Scope:** Targeted remediation of Defects 1–5 from [PHASE_2_INDEPENDENT_REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_INDEPENDENT_REVIEW.md) (Phase 3 intentionally NOT started)
- **Entity Type & Tenant Coverage:** `PRIVATE` — ALL Hospitals (`User` + tenant DB `hms_hospital_<id>`) & ALL Simple Clinics (`ClinicPatient`)
- **Final Status:** **`PASS — PHASE 2.1 CORRECTIONS VERIFIED`** *(Isolated & static verification passed; **NOT ready for production cutover** until remaining operational/Phase 3–5 blockers are resolved — see Sections 8, 9, and 13)*

---

## 1. Original Five Defects & Root Causes

| # | Defect | Severity | Original Root Cause |
|---|---|---|---|
| **1** | Rate Limiter Startup Validation (`validateAbdmRateLimiterConfig()`) Never Called | **HIGH** | Defined & unit-tested in `rateLimiter.js`, but omitted from `server/server.js` boot validation and `abdm.config.js:validateSecurityStartup()`. Multi-instance prod clusters without a shared store silently fell back to per-worker `MemoryStore`. |
| **2** | `verifyCreate` / `verifyLink` Token Encryption Ordering Failure | **HIGH** | `_markTxnVerified()` encrypted ABDM user tokens **before** `this.persist()` saved the patient's ABHA link. Missing `ABDM_TOKEN_ENCRYPTION_KEY` in permitted non-prod (or an encryption error) threw HTTP `503` after ABDM already completed verification, losing the patient ABHA link and stranding `AbdmTxn` in `PROCESSING`. |
| **3** | Tenant-Wise MongoDB Index Strategy & Query-Update Gaps | **MEDIUM-HIGH** | `migrate-abdm-unique-indexes.js` only mutated `master.users` by two hardcoded `legacyNames`, skipped `master.clinicpatients`, skipped active tenant DBs (`hms_hospital_*`, where `tenantDb.js` sets `autoIndex: false`), did not detect global single-field unique conflicts, and query-based `findOneAndUpdate`/`updateOne`/`updateMany` bypassed schema `pre('save')` hooks. |
| **4** | Incomplete Consent Record Immutability | **MEDIUM** | `abdmConsentAgreement.model.js` blocked only `findOneAndUpdate` and `updateMany`, leaving `updateOne`, `replaceOne`, `findOneAndReplace`, `deleteOne`, `deleteMany`, `findOneAndDelete`, `findByIdAndDelete`, `bulkWrite`, and post-save in-memory `patientId` reassignment unprotected. |
| **5** | OTP Resend Enforcement Unwired, Non-Atomic & Bypassable via `/start` | **MEDIUM** | `assertAndTrackResend()` and `abdmOtpResendLimiter` had 0 runtime callers, `assertAndTrackResend()` used non-atomic `findOne` + `save`, repeated `/start` calls created new transactions resetting `resendCount: 0`, and key prioritization risked missing cross-transaction tracking. |

---

## 2. Exact Files Changed (Phase 2.1 Additions & Modifications)

### Backend Code Modified for Defects 1–5
1. [server.js](file:///d:/Medical365%20Project/HMS/server/server.js) — Invokes `validateAbdmRateLimiterConfig()` before `require('./src/app')`, DB init, and `server.listen()`, with credential sanitization in startup error output.
2. [abdm.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js) — Exposes dynamic `isStrictSecurityEnv()` & `isProdOrStaging`, and calls `validateAbdmRateLimiterConfig()` inside `validateSecurityStartup()`.
3. [rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js) — Hardens `buildAbdmStore()` (server-root path resolution, `.increment` store contract check, URL/secret credential masking), adds flow/patient-scoped `abdmOtpResendKey`, validates store loading inside `validateAbdmRateLimiterConfig()`.
4. [abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js) — Implements Defects 2 & 5 fixes across `verifyCreate`, `verifyLink`, `startCreate`, `startLink`, `resendCreateOtp`, `resendLinkOtp`, `_acquireOtpSendSlot`, `_rollbackOtpSendSlot`, `_rollbackFailedResend`, `_markTxnFailed`, `_markTxnVerified`, and offline-safe `persist()` tenant sync guard.
5. [abha.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.controller.js) — Adds `resendLink` and `resendCreate` handlers preserving existing error contracts.
6. [abha.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.routes.js) — Wires `POST /link/resend` and `POST /create/resend` with `authorizeAbhaAccess`, `abdmOtpGenerateUserLimiter`, and `abdmOtpResendLimiter`.
7. [abdmConsentAgreement.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmConsentAgreement.model.js) — Hooks `findOneAndUpdate`, `updateOne` (query + document), `updateMany`, `replaceOne`, `findOneAndReplace`, `deleteOne` (query + document), `deleteMany`, `findOneAndDelete`, `bulkWrite` mutations/deletes (`403 CONSENT_IMMUTABLE`), plus `post('save')` `_initialPatientId` lock.
8. [user.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/user.model.js) — Adopts shared `attachAbdmMappingGuards` covering `.save()`, `findOneAndUpdate`, `updateOne`, and `updateMany` while keeping safe `{ sparse: true }` index declaration until Atlas migration executes.
9. [clinicPatient.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/clinicPatient.model.js) — Adopts shared `attachAbdmMappingGuards` covering `.save()`, `findOneAndUpdate`, `updateOne`, and `updateMany` scoped to `clinicId`.
10. [tenantModels.js](file:///d:/Medical365%20Project/HMS/server/src/db/tenantModels.js) — Attaches shared `attachAbdmMappingGuards` to tenant DB `userSchema` (`hospitalId`).
11. [migrate-abdm-unique-indexes.js](file:///d:/Medical365%20Project/HMS/server/scripts/migrate-abdm-unique-indexes.js) — Extends `DRY_RUN` audit & `--apply` migration to `master.users`, `master.clinicpatients`, active tenant DBs (`hms_hospital_*`), arbitrary conflicting same-key names, empty-string scans on both collections, global single-field unique ABHA conflict detection, and safe unavailable-DB error handling.

### Newly Created Files (Phase 2.1)
1. [abdmOtpQuota.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmOtpQuota.model.js) — Atomic per-tenant + flow + patient/session OTP quota/lockout tracker (`45m` TTL, zero PII/tokens).
2. [abdmMappingGuard.js](file:///d:/Medical365%20Project/HMS/server/src/utils/abdmMappingGuard.js) — Shared ABHA normalization and query/save uniqueness guard reused across `User`, `ClinicPatient`, and `tenantModels.js`.
3. [test_abdm_m1_phase2_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_1.js) — Comprehensive isolated regression suite (`9` test suites covering Defects 1–5 + syntax across `17` JS files).

### Documentation Updated / Created
- Updated [IMPLEMENTATION-LOG.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/IMPLEMENTATION-LOG.md), [TEST-CASES.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/TEST-CASES.md), and [SECURITY-REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/SECURITY-REVIEW.md) (historical entries preserved intact; [PHASE_2_INDEPENDENT_REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_INDEPENDENT_REVIEW.md) preserved untouched).
- Created `docs/ABDM_M1/PHASE_2_1_CORRECTION_REPORT.md` (this report).

---

## 3. Implementation Details Per Defect

- **Defect 1:** `server/server.js` validates BOTH `abdm.config.validateSecurityStartup()` and `rateLimiter.validateAbdmRateLimiterConfig()` before requiring `./src/app` or connecting MongoDB/HTTP listeners. Single-instance deployments do not require Redis; multi-instance production (`ABDM_MULTI_INSTANCE=true`, `WEB_CONCURRENCY > 1`, or `NODE_APP_INSTANCE > 0`) without a shared store fails immediately (`exit 1`) with credential-sanitized errors.
- **Defect 2:** Both `verifyCreate` and `verifyLink` run `_assertEncryptionConfigBeforeVerify()` *prior* to claiming or calling ABDM (failing closed on missing key in prod/staging or malformed key in any env). After ABDM returns a verified profile, `this.persist()` executes *first*. If `persist()` fails (e.g. `409` duplicate ABHA), `_markTxnFailed()` transitions `AbdmTxn` cleanly to `FAILED`. Once `persist()` succeeds, `_markTxnVerified()` stores AES-256-GCM encrypted temporary tokens if a key is configured, or safely skips archival with `clearTemporaryTokens()` (zero plaintext!) and marks `VERIFIED` if key is absent in permitted non-prod or runtime encryption throws.
- **Defect 3:** Shared `attachAbdmMappingGuards()` normalizes blank/whitespace ABHA values to `null` and checks tenant-scoped uniqueness across `.save()`, `findOneAndUpdate`, `updateOne`, and blocks bulk ABHA assignment in `updateMany` across `User`, `ClinicPatient`, and tenant DB `userSchema`. `migrate-abdm-unique-indexes.js` performs key-shape + options compliance matching (without disturbing existing compliant indexes like `clinicId_1_abdm.abhaNumber_1`), detects arbitrary conflicting names and global single-field unique hazards, counts empty strings on both `users` and `clinicpatients`, audits active `hms_hospital_*` collections that actually exist (`autoIndex: false` safe), remains strict `DRY_RUN` by default, and refuses `--apply` on any duplicate group.
- **Defect 4:** `abdmConsentAgreement.model.js` blocks direct query & document mutations/deletions across `findOneAndUpdate`, `updateOne` (`document` & `query`), `updateMany`, `replaceOne`, `findOneAndReplace`, `deleteOne` (`document` & `query`), `deleteMany`, `findOneAndDelete`, and mutation/deletion `bulkWrite` calls with `403 CONSENT_IMMUTABLE`, while locking `_initialPatientId` after initial `.save()`. `recordGrant()`, `recordWithdrawal()`, `hasActiveGrantedConsent()`, and reads operate normally.
- **Defect 5:** `_acquireOtpSendSlot()` reserves cooldown/resend capacity atomically via conditional `AbdmOtpQuota.findOneAndUpdate(..., { new: false })` in MongoDB (and synchronous CAS fallback when `AbdmOtpQuota.db.readyState !== 1` in isolated tests), rolling back cleanly (`_rollbackOtpSendSlot`, `_rollbackFailedResend`) whenever validation or outbound ABDM `/request/otp` fails. Both `/create/start`, `/link/start`, `/create/resend`, and `/link/resend` consume the same tenant+flow+patient quota window (preventing new `txnId` or `txnId`-swap bypasses), `abdmOtpResendLimiter` keys by `${hospitalId}:${flow}:${patientId|sessionId}`, and non-ABDM OTP routes (`/api/auth/otp`, `/api/patient-auth`) remain untouched.

---

## 4. Tests Added, Commands & Actual Outputs

### Commands Run & Observed Output

1. **Syntax verification (`node --check` on 17 Phase 2/2.1 JS files + 6 remaining ABDM modules = 23 files):**
   - `OTHER_ABDM_SYNTAX_OK (6 files)` (`abdm.callbacks.js`, `abdm.inbox.processor.js`, `hip.service.js`, `abdm.bridge.routes.js`, `abdm.bridge.controller.js`, `abdm.bridge.service.js`)
   - `SYNTAX_OK (17 files)` (exit code `0`)

2. **Existing Baseline Phase 2 Suite — `node server/test/test_abdm_m1_phase2.js`:**
   - Output: **`PHASE 2 TEST SUMMARY: 13 PASSED, 0 FAILED (Total: 13)`** (exit code `0`).

3. **New Phase 2.1 Regression Suite — `node server/test/test_abdm_m1_phase2_1.js`:**
   - Output: **`PHASE 2.1 REGRESSION SUMMARY: 9 PASSED, 0 FAILED (Total: 9)`** (exit code `0`):
     - `PASS [Syntax] All 17 modified/created JS files pass node --check`
     - `PASS [Defect 1] Startup validation fails closed on multi-instance prod without shared store & passes single/shared-store configs`
     - `PASS [Defect 1] Real server/server.js subprocess exits 1 BEFORE listening when multi-instance prod lacks shared store`
     - `PASS [Defect 2] verifyCreate & verifyLink handle encrypted key, missing non-prod key, prod fail-closed, encryption error, persist failure & retries`
     - `PASS [Defect 3] Tenant-wise index audit covers users, clinicpatients, conflicting names, global unique conflict & unavailable DB`
     - `PASS [Defect 3] Query-based update hooks (findOneAndUpdate / updateOne / updateMany) normalize empty ABHA and block bulk duplicate assignment`
     - `PASS [Defect 4] AbdmConsentAgreement blocks ALL query/doc mutation & delete hooks plus bulkWrite, while preserving creation & revocation`
     - `PASS [Defect 5] OTP resend enforces 60s cooldown, max 2 resends, /start bypass lock, concurrency safety, rollback & tenant/patient isolation`
     - `PASS [Defect 5] HTTP /link/resend ignores txnId swapping in abdmOtpResendLimiter & emailOtp non-ABDM limiter stays isolated`

4. **Live-Atlas Database Integration Suites (`server/test/test_abdm_m1_suite.js`, `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, `test_pacific_demo.js`):**
   - Status: **`BLOCKED`** — All 4 load `.env` and call `connectDB()` directly against MongoDB Atlas (network IP whitelist restriction in current workstation + policy strictly forbidding production DB mutation).

---

## 5. ABDM End-to-End Workflows Regression Checklist

| Workflow | Code / Route Traced | Isolated Automated Test | Live Sandbox Verification |
|---|---|---|---|
| Aadhaar OTP ABHA Creation (`create/start`, `create/verify`) | `abha.routes.js`, `abha.controller.js`, `abha.service.js`, `abdm.client.js` | `PASS` (mocked ABDM & DB) | `NOT RUN` (out of Phase 2.1 scope) |
| ABHA Number Login (`link/start`, `link/verify`) | `abha.routes.js`, `abha.service.js`, `abdm.client.js` (`MOBILE_OTP` scope verified) | `PASS` (mocked ABDM & DB) | `NOT RUN` |
| ABHA Address Login (PHR Web client layer) | `abdm.client.js:searchPhrAbhaAddress`, `requestPhrLoginOtp`, `verifyPhrLogin` | Code/syntax traced `OK` (client transport tested Phase 2) | `NOT RUN` |
| Find Forgotten ABHA via Mobile | `abdm.client.js:searchAbhaByMobile` | Code/syntax traced `OK` | `NOT RUN` |
| Login using Aadhaar OTP | `abha.service.js:startLink` / `verifyLink` (`aadhaar-verify`) | `PASS` (mocked) | `NOT RUN` |
| ABHA Linking to Hospital Patient (`User`) | `abha.service.js`, `user.model.js`, `tenantModels.js`, `abdmMappingGuard.js` | `PASS` (mocked + query guards) | `NOT RUN` |
| ABHA Linking to Clinic Patient (`ClinicPatient`) | `abha.service.js`, `clinicPatient.model.js`, `abdmMappingGuard.js` | `PASS` (mocked + ClinicPatient HTTP RBAC) | `NOT RUN` |
| Scan & Share Counter (`sendPatientOnShare`) | `abdm.config.js:paths.onShare`, `abdm.client.js:sendPatientOnShare` | Code/syntax traced `OK` (Phase 3 webhook pending) | `NOT RUN` |
| Transaction Lifecycle & Callbacks | `abdm.callbacks.js`, `abdm.inbox.processor.js`, `hip.service.js`, `abdmTxn.model.js` | Syntax `SYNTAX_OK` + `AbdmTxn` states verified | `BLOCKED` (live Atlas/sandbox) |
| Consent Creation, Retrieval & Withdrawal | `abdmConsentAgreement.model.js` (`recordGrant`, `recordWithdrawal`, `hasActiveGrantedConsent`) | `PASS` (full immutability & revocation suite) | `BLOCKED` (live Atlas) |
| OTP Resend, 60s Cooldown, 2-Resend Cap & 30m Lockout | `abha.routes.js`, `abha.service.js`, `abdmOtpQuota.model.js`, `rateLimiter.js` | `PASS` (concurrent `Promise.all`, `/start` & `txnId` bypass, HTTP limiter) | `NOT RUN` |
| Multi-Tenant Isolation (Hospitals & Clinics) | `authorizeAbhaAccess`, `_resolvePatientForTenant`, `AbdmTxn`, `AbdmOtpQuota` | `PASS` (`403`/`404` HTTP + quota + index tests) | `BLOCKED` (live Atlas) |
| Token Encryption & Redaction | `abdmLinkToken.model.js`, `abdmTxn.model.js`, `abha.service.js` | `PASS` (AES-256-GCM, tamper, expiry, JSON redaction, missing-key handling) | `N/A` |

---

## 6. Database Migration Status & Remaining Blockers

- **Database Migration Status:** **`DRY_RUN` Verified Locally (Mocked) / Live Atlas Migration `PENDING (BLOCKED)`**.
  - Zero production/Atlas DB connections or writes executed (`DRY_RUN` default preserved; `user.model.js` keeps non-unique `{ sparse: true }` declaration safely until Atlas `--apply` runs).
- **Remaining Operational / Pre-Phase-3 Blockers:**
  1. **Atlas Whitelist & Index Migration (`DBA / Ops`):** Whitelist runner IP on Atlas and run `node server/scripts/migrate-abdm-unique-indexes.js` (dry-run) followed by `--apply` if `safeToApplyUniqueIndexes === true` across `master.users`, `master.clinicpatients`, and active `hms_hospital_*` tenant collections; then align `user.model.js` schema indexes.
  2. **Production Secrets & Rate-Limit Store Configuration:** Configure `ABDM_TOKEN_ENCRYPTION_KEY`, `ABDM_JWKS_URL`, `ABDM_ALLOW_UNSIGNED_CALLBACKS=false`, HTTPS `ABDM_BRIDGE_URL`, and `ABDM_RATE_LIMIT_STORE_MODULE` (if running multi-instance) in live deployment environments.
  3. **Live DB & Sandbox Certification:** Re-run `test_abdm_m1_suite.js`, `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js` on whitelisted non-production Atlas, and execute ABDM Sandbox certification after Phase 3–5 completion.

---

## 7. Security Considerations

1. **Consent Store Limitation Note (Non-Overstatement):** Mongoose hooks and `bulkWrite` interception in `abdmConsentAgreement.model.js` block application-layer Mongoose updates/deletions, **not** direct low-level MongoDB driver calls (`AbdmConsentAgreement.collection.updateOne(...)`) or direct database-shell writes. Database-level RBAC (append-only collection permissions where supported) remains recommended for defence in depth.
2. **Permitted Non-Prod Unkeyed Mode:** When `ABDM_TOKEN_ENCRYPTION_KEY` is intentionally unset outside `production`/`staging`, `verifyCreate`/`verifyLink` preserve patient linkage without storing plaintext tokens. Future Phase 3 workflows that *require* temporary `X-token` reuse (e.g. suggested ABHA address or card download) should invoke `_assertEncryptionConfigBeforeVerify({ requireTokenArchival: true })` up-front.
3. **Zero Credential/PHI Leakage:** Startup/store configuration errors scrub connection URLs/passwords/tokens; `AbdmTxn` redacts `otpHash` and `encrypted*Token` fields from `toJSON`/`toObject`; `migrate-abdm-unique-indexes.js` logs zero ABHA numbers/addresses.

---

## 8. Git Diff Summary & Unrelated LMS/AI Isolation Confirmation

- **Modified ABDM / Phase 2+2.1 Files (`12 files changed, 1690 insertions(+), 123 deletions(-)` cumulative vs `HEAD`):**
  `server/.env.example`, `server/server.js`, `server/src/db/tenantModels.js`, `server/src/middleware/rateLimiter.js`, `server/src/models/abdmTxn.model.js`, `server/src/models/clinicPatient.model.js`, `server/src/models/user.model.js`, `server/src/modules/abdm/abdm.client.js`, `server/src/modules/abdm/abdm.config.js`, `server/src/modules/abdm/abha.controller.js`, `server/src/modules/abdm/abha.routes.js`, `server/src/modules/abdm/abha.service.js`.
- **Untracked Phase 2/2.1 Code/Test Files Created:**
  `server/scripts/migrate-abdm-unique-indexes.js`, `server/src/models/abdmConsentAgreement.model.js`, `server/src/models/abdmOtpQuota.model.js`, `server/src/utils/abdmMappingGuard.js`, `server/test/test_abdm_m1_phase2.js`, `server/test/test_abdm_m1_phase2_1.js`, plus `docs/ABDM_M1/`.
- **Unrelated LMS & AI Assistant Changes Verified Untouched:**
  `git diff --stat` confirms the exact **12 pre-existing modified files** (`2768 insertions(+), 997 deletions(-)` across `client/src/pages/doctors/AIAssistant.{css,jsx}`, `client/src/pages/lab/Lab{BenchDashboard.{css,jsx},ResultEntry.css,ResultModal.jsx,VerificationDashboard.jsx}`, `client/src/utils/api.js`, `server/src/models/report.model.js`, `server/src/routes/{patient,report}.routes.js`, `server/src/utils/pdfReportGenerator.js`) were completely untouched.

---

## 9. Production Readiness Assessment

- **Phase 2.1 Code Quality & Defect Closure Status:** **`PASS — PHASE 2.1 CORRECTIONS VERIFIED`** (Ready to begin **Phase 3** once approved).
- **Production Cutover Status:** **NOT READY FOR PRODUCTION** — live Atlas index migration, live DB integration suites, Phase 3–4 buildout, and Phase 5 ABDM Sandbox testing are still required before any production deployment.
