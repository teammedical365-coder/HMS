# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 Implementation Log

This chronological log tracks every audit, planning, build, hardening, and verification step for **ABDM HIE-CM v3 Milestone 1 (M1 — PRIVATE Entity, All Hospitals & Clinics)**.

---

## Entry 1 — Phase 0 (Safety & Baseline) & Phase 1 (Source-to-Requirement Audit)
- **Date:** 2026-12-02
- **Status:** `COMPLETED (STOP GATE ACTIVE — Awaiting User Approval)`
- **Scope Verified:** All Medical365 HMS hospitals and simple clinics (`clinicType: 'hospital' | 'clinic'`), Entity Type `PRIVATE`, zero modification to application source files or database records.
- **Activities Performed:**
  1. Inspected repository layout (`d:\Medical365 Project\HMS`), git branch (`main`), and pre-existing uncommitted LMS/AI files (left completely untouched).
  2. Safely checked environment variable key names in `server/.env` & `client/.env` without reading or printing any secrets (`ABDM_JWKS_URL` flagged as missing in `server/.env`).
  3. Extracted and inspected official ABDM M1 documentation package (`docs.abdm.gov.in-docs-hiecm-v3-milestones-m1...` -> `abdm-m1.tar.gz`) in scratch directory (`SKILL.md`, `scripts/functionalities.json`, `references/foundations.md`, `errors.md`, `run.md`, `references/functionalities/*.md`, `M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx`).
  4. Audited all existing ABDM backend modules (`server/src/modules/abdm/*.js`), models (`abdm*.model.js`, `user.model.js`, `hospital.model.js`, `clinicPatient.model.js`, `tenantModels.js`, `appointment.model.js`, `dailyAppointmentQuota.model.js`), middleware (`auth.middleware.js`, `tenantResolver.js`, `rateLimiter.js`), patient registration endpoints (`reception.routes.js`, `clinic.routes.js`, `labReception.routes.js`, `patientAuth.routes.js`), frontend callers (`AbdmSection.jsx`, `UnifiedPatientProfile.jsx`, `ClinicPatientProfile.jsx`, `ReceptionDashboard.jsx`, `api.js`), and test suites (`server/test/test_abdm_*.js`, Postman Phase 1A collection).
  5. Verified syntax integrity across existing ABDM backend modules (`node --check` on 11 files in `server/src/modules/abdm/`: `SYNTAX_OK`); skipped DB-mutating `test_abdm_*.js` execution in Phase 0/1 to protect live MongoDB data.
- **Documentation Generated:**
  - `docs/ABDM_M1/AUDIT-REPORT.md`
  - `docs/ABDM_M1/INTEGRATION-PLAN.md`
  - `docs/ABDM_M1/API-MAPPING.md`
  - `docs/ABDM_M1/SECURITY-REVIEW.md`
  - `docs/ABDM_M1/TEST-CASES.md`
  - `docs/ABDM_M1/IMPLEMENTATION-LOG.md`
  - `docs/ABDM_M1/FINAL-VERIFICATION-REPORT.md` (initialized `PENDING`)
- **Application Code Changes:** None (strictly prohibited until user approves Phase 2+).

---

## Entry 2 — Phase 2 (Security Hardening, Config, Client, Transaction/Token Vault, Consent Model, Duplicate & Rate-Limit Foundation)
- **Date:** 2026-12-02
- **Status:** `COMPLETED — READY FOR REVIEW (Phase 3 Not Started)`
- **Scope Implemented:** Backend config, M1 v3 HTTP client, temporary token vault & transaction lifecycle, append-only Consent Agreement v1.4 model, Hospital (`User`) + Clinic (`ClinicPatient`) ABHA mapping guards, non-destructive index migration script, rate limiting, and `abha.service.js` security/scope/resend compatibility fixes.
- **Files Created:**
  - `server/src/models/abdmConsentAgreement.model.js`
  - `server/scripts/migrate-abdm-unique-indexes.js`
  - `server/test/test_abdm_m1_phase2.js`
  - `docs/ABDM_M1/PHASE_2_IMPLEMENTATION_REPORT.md`, `PHASE_2_FILE_CHANGELOG.md`, `PHASE_2_TEST_REPORT.md`
- **Files Modified:**
  - `server/.env.example`, `server/src/modules/abdm/abdm.config.js`, `server/src/modules/abdm/abdm.client.js`, `server/src/models/abdmTxn.model.js`, `server/src/models/user.model.js`, `server/src/models/clinicPatient.model.js`, `server/src/db/tenantModels.js`, `server/src/middleware/rateLimiter.js`, `server/src/modules/abdm/abha.service.js`
- **Tests Verified:** `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED** (isolated infrastructure, zero `.env` / production DB mutation).
- **Live Atlas Read-Only Duplicate Scan:** Blocked in this environment due to MongoDB Atlas IP whitelist restriction; `migrate-abdm-unique-indexes.js` deferred safely rather than forcing `unique: true` on `autoIndex`.

---

---

## Entry 3 — Phase 2.1 (Critical Defect Fixes #1–#5 with Zero Regression)
- **Date:** 2026-12-02
- **Status:** `COMPLETED — PASS — PHASE 2.1 CORRECTIONS VERIFIED (Phase 3 Not Started)`
- **Trigger:** Independent Phase 2 review ([PHASE_2_INDEPENDENT_REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_INDEPENDENT_REVIEW.md)) identified 5 defects requiring targeted correction before Phase 3.
- **Changes Applied:**
  1. **Defect 1 (Rate Limiter Startup Validation):** Wired `validateAbdmRateLimiterConfig()` into `server/server.js` (before `app` initialization and `server.listen`) and inside `abdm.config.js:validateSecurityStartup()`; added credential redaction and module resolution hardening in `server/src/middleware/rateLimiter.js`.
  2. **Defect 2 (`verifyCreate` / `verifyLink` Token Archival Ordering):** Refactored `verifyCreate` and `verifyLink` in `server/src/modules/abdm/abha.service.js` to validate encryption key policy up-front in strict prod/staging environments (`_assertEncryptionConfigBeforeVerify`), persist the patient ABHA record (`this.persist`) **before** optional temporary token archival (`_markTxnVerified`), gracefully skip token archival in permitted non-prod environments without storing plaintext tokens, and transition `AbdmTxn` cleanly to `FAILED` (on `persist` failure) or `VERIFIED` (never stuck in `PROCESSING`).
  3. **Defect 3 (Tenant-Wise Index Audit & Query Update Guards):** Extracted shared normalization & query-update guard helper (`server/src/utils/abdmMappingGuard.js`) across `User`, `ClinicPatient`, and `tenantModels.js:userSchema` (including `pre('findOneAndUpdate')`, `pre('updateOne')`, `pre('updateMany')`); upgraded `server/scripts/migrate-abdm-unique-indexes.js` to remain dry-run by default while auditing `master.users`, `master.clinicpatients`, active per-tenant `hms_hospital_*` DB collections (`autoIndex: false` safe), arbitrary conflicting index names by key shape, and global single-field unique ABHA index risks.
  4. **Defect 4 (Consent Record Immutability):** Added `updateOne` (query + doc), `replaceOne`, `findOneAndReplace`, `deleteOne` (query + doc), `deleteMany`, `findOneAndDelete` hooks, static `bulkWrite` mutation/delete interception, and `post('save')` `_initialPatientId` lock in `server/src/models/abdmConsentAgreement.model.js` returning controlled `403 CONSENT_IMMUTABLE` errors.
  5. **Defect 5 (Concurrency-Safe OTP Resend Enforcement):** Added `server/src/models/abdmOtpQuota.model.js` and atomic `_acquireOtpSendSlot` / `_rollbackOtpSendSlot` / `_finalizeOtpSendSlot` / `_rollbackFailedResend` tracking across both `/start` and dedicated `/create/resend` + `/link/resend` routes (`abha.routes.js`, `abha.controller.js`, `abha.service.js`), updated `abdmOtpResendLimiter` to use flow+patient/session `abdmOtpResendKey`, prevented `/start` and `txnId`-swapping bypasses, and left non-ABDM OTP flows untouched.
- **Verification:**
  - `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED**
  - `node server/test/test_abdm_m1_phase2_1.js` -> **9 PASSED, 0 FAILED**
  - All 17 modified/created JS files + 6 additional ABDM backend modules passed `node --check`.
  - Pre-existing 12 LMS/AI working-tree files verified untouched via `git diff --stat`.

---

## Entry 4 — Phase 2.1.1 (Targeted Regression & Hardening Corrections: REG-01, REG-02, PRE-01)
- **Date:** 2026-12-02
- **Status:** `COMPLETED — PASS — PHASE 2.1.1 VERIFIED (Phase 3 Not Started)`
- **Trigger:** Post-Phase 2.1 regression investigation ([POST_PHASE_2_1_REGRESSION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/POST_PHASE_2_1_REGRESSION_REPORT.md)) confirmed three narrowly scoped issues (`REG-01`, `REG-02`, `PRE-01`).
- **Changes Applied:**
  1. **REG-01 (Zero Throwaway Startup Store & Single Startup Validation):** Replaced `buildAbdmStore('abdm_startup_check')` in `server/src/middleware/rateLimiter.js` (`validateAbdmRateLimiterConfig()`) with non-instantiating `validateExternalStoreConfiguration(modPath)` (validates registered factory or resolves and validates module export is a factory function or `{ createStore }` with `sanitizeErrorText` credential redaction), and guarded the fallback `validateAbdmRateLimiterConfig()` call in `server/server.js` behind `!abdmSecurity?.rateLimiter?.ok` so startup validates once and instantiates only the 5 live limiter stores.
  2. **REG-02 (Reject `FAILED` Transaction Resends Before Quota & Atomically):** Updated `assertAndTrackResend()` in `server/src/modules/abdm/abha.service.js` to reject `status === 'FAILED'` with HTTP `409` prior to `_acquireOtpSendSlot()`, added `'FAILED'` to `AbdmTxn.findOneAndUpdate` `status.$nin`, added `_rollbackOtpSendSlot()` + latest state re-inspection on atomic miss, and re-checked status synchronously before non-DB doc mutation.
  3. **PRE-01 (Reject `EXPIRED` & Past-`expiresAt` Transaction Resends Before Quota & Atomically):** Updated `assertAndTrackResend()` in `server/src/modules/abdm/abha.service.js` to reject `status === 'EXPIRED'` or `expiresAt <= now` with HTTP `410` (persisting `status = 'EXPIRED'`) prior to `_acquireOtpSendSlot()`, enforced `'EXPIRED'` in `status.$nin` and `{ $or: [{ expiresAt: null }, { expiresAt: { $gt: txNow } }] }` inside the atomic `AbdmTxn.findOneAndUpdate` filter, and rolled back quota cleanly on expiry races.
  4. **Focused Regression & Concurrency Suite:** Created `server/test/test_abdm_m1_phase2_1_1.js` covering `REG-01`, `REG-02`, `PRE-01`, mocked Mongo atomic filter/rollback behavior, and concurrent burst safety.
- **Verification:**
  - `node server/test/test_abdm_m1_phase2_1_1.js` -> **11 passed, 0 failed**
  - `node server/test/test_abdm_m1_phase2_1.js` -> **9 PASSED, 0 FAILED**
  - `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED**
  - `node --check` passed on all modified/created backend/test JS files.
  - Pre-existing 12 LMS/AI files and `.env` files verified untouched via `git status --short` / `git diff --stat`.
- **Report:** [PHASE_2_1_1_CORRECTION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_1_1_CORRECTION_REPORT.md)

---

## Entry 5 — Phase 2.2 (Approved Remediation Patch: SEC-06, SEC-07, Callback Shared Store, Dotenv Hygiene)
- **Date:** 2026-12-03
- **Status:** `COMPLETED — PASS — PHASE 2.2 VERIFIED (Phase 3 Not Started)`
- **Trigger:** Approved remediation scope from [PHASE_2_1_2_INDEPENDENT_AUDIT_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_1_2_INDEPENDENT_AUDIT_REPORT.md).
- **Changes Applied:**
  1. **SEC-06 (Separated OTP Resend Flood Guard & Scoped Key Reset):** Added `abdmOtpResendFloodLimiter` (`15m`, max `10`, counts all HTTP attempts regardless of failure status) ahead of `abdmOtpResendLimiter` (`30m`, max `2`, `skipFailedRequests: true` with mock-safe `res.once` guard) across `/api/abdm/abha/{link,create}/resend`; wired `resetAbdmOtpResendKey()` into `_clearOtpQuotaScope()` so successful verification resets only the verified `resend:${hospitalId}:${flow}:${target}` key while keeping flood and other keys intact; aligned in-memory `syncTxnLastSentAt` so completed `VERIFIED`/`CONSUMED` transactions do not re-seed cooldowns.
  2. **SEC-07 (Shared Client Role Capability Helper & Profile Gating):** Created `client/src/utils/abdmAccess.js` (`canAccessAbhaForUser`) aligned with `abha.controller.js`, refactored `ClinicPatientProfile.jsx` to consume it, and gated `<AbdmSection>` + `fetchAbhaStatus` in `UnifiedPatientProfile.jsx` without modifying `client/src/utils/api.js`.
  3. **Callback Rate Limiter Shared Store:** Wired `abdmCallbackLimiter` in `server/src/modules/abdm/abdm.callbacks.js` to `buildAbdmStore('abdm_callback')` + `validateAbdmRateLimiterConfig()` with zero duplicate startup stores and full signature/replay/idempotency preservation.
  4. **Dotenv Hygiene:** Replaced `dotenv.config()` in `server/server.js` with deterministic `loadServerEnvironment()` (`DOTENV_CONFIG_PATH` -> `server/.env` -> CWD `.env`, `override: false`, zero secret logging).
  5. **Isolated Verification Suite:** Created `server/test/test_abdm_m1_phase2_2.js` and updated `ABDM_ABHA_BASE` in the two `ABDM_ENV=production` subprocess fixtures in `server/test/test_abdm_m1_phase2_1_1.js`.
- **Verification:**
  - `node server/test/test_abdm_m1_phase2_2.js` -> **8 passed, 0 failed**
  - `node server/test/test_abdm_m1_phase2_1_1.js` -> **11 passed, 0 failed**
  - `node server/test/test_abdm_m1_phase2_1.js` -> **9 PASSED, 0 FAILED**
  - `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED**
  - `client` `npm run build` (`vite build`) -> **PASSED (`1385 modules transformed`)**
  - `node --check` passed on all modified/created backend/test JS files; 12 LMS/AI files & `.env` files untouched.
- **Report:** [PHASE_2_2_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_2_IMPLEMENTATION_REPORT.md)

---

*(Future Phase 3–6 entries will be appended chronologically after explicit user approval.)*
