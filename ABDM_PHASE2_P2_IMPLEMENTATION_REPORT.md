# Medical365 HMS — ABDM Phase 2 P2 Implementation Report

**Scope:** P2-1, P2-2, P2-3 (A–E), and P2-4 (A–D) — Reliability, Recovery, Audit & State Hygiene  
**Base Git HEAD:** `fdc37cc02517ee0a87d452694b128a94a833f56f` (`main`, uncommitted P0 & P1 work preserved)  
**Status:** **P2-1 through P2-4 Implemented & Verified Offline (P3/P4 Not Started)**

---

## 1. Summary of Implemented P2 Fixes

### P2-1 — M1 Pre-Registration, Manual Review & Tenant Sync Reliability
- **Lab Reception Pre-Registration & Tenant Isolation (`server/src/routes/labReception.routes.js`):**
  - Restricted `x-hospital-id` header fallback in `verifyReceptionAccess` exclusively to verified platform admins without a bound hospital ID.
  - Wired `abhaService.finalizePreRegAbhaLink` into `POST /api/lab/reception/patients` and `PUT /api/lab/reception/patients/:id` with strict `abdmPreRegSessionId` format validation (`400` on invalid format) while keeping non-ABHA patient workflows untouched.
- **Two-Phase Manual Review Locking (`server/src/models/abdmReviewAudit.model.js`, `server/src/modules/abdm/abha.service.js`):**
  - Added `'PROCESSING'` to `REVIEW_STATUSES` and `processingStartedAt` to `AbdmReviewAudit`.
  - Refactored `resolveManualReview()` to claim an atomic `'PROCESSING'` lock before calling `this.persist()` and only transition to `'APPROVED_LINK'` after persistence completes. Failures inside `this.persist()` or finalization roll the review back to `'PENDING_REVIEW'` and revert `patient.abdm` to its pre-approval snapshot.
- **Re-Verification Failure Hygiene & Tenant Sync Propagation (`server/src/modules/abdm/abha.service.js`):**
  - Routed `_assertSameLinkedAbhaIfReverify` failures (when `claimedTxn` is supplied) through `_markTxnFailed` so failed transactions clear temporary tokens and never remain stuck in `'PROCESSING'`.
  - Updated `_syncTenantUserAbdm` to obtain tenant connections/models via `tenantDb.getTenantConnection` and `tenantModels.getTenantModels`, perform bounded retry (`maxRetries = 1`), propagate persistent sync errors (`Tenant database ABHA sync failed`), and trigger Master DB `patient.abdm` rollback inside `persist()`.

### P2-2 — 15-Day Encrypted R-Token Vault & Complete 12-Language Consent v1.4
- **Dedicated Encrypted Token Vault (`server/src/models/abdmPatientTokenVault.model.js`, `server/src/models/abdmTxn.model.js`, `server/src/db/tenantModels.js`, `server/src/modules/abdm/abha.service.js`):**
  - Left `AbdmTxn` 35-minute TTL index (`2100s`) untouched while archiving AES-256-GCM encrypted X/R/T tokens in Master DB `AbdmPatientTokenVault` (unique `{ hospitalId, patientId }`, TTL on `expiresAt` up to 15-day R-token validity).
  - `_getLatestVerifiedTokenTxn()` reads vault first when active, preserving `rTokenExpiresAt` across X-token refreshes (`preserveExistingRExpiry: true`), failing closed with `409 ABHA_REAUTH_REQUIRED` when both tokens expire, redacting raw ciphertexts in `toJSON()`, and purging vault entries on `unlinkAbha`.
- **12-Language PRIVATE Consent v1.4 (`server/src/modules/abdm/abdm.consentTranslations.js`, `server/src/modules/abdm/abha.service.js`, `client/src/components/abdm/AbdmConsentBlock.jsx`):**
  - Implemented localized Consent v1.4 PRIVATE-entity terms, all 5 mandatory declaration keys (`aadhaarAuthVoluntary`, `alternateDocumentOptIn`, `legacyRecordLinking`, `healthRecordSharing`, `anonymizedPublicHealthUse`), and `workerTemplate` / `beneficiaryTemplate` placeholders across all 12 `AbdmConsentAgreement.SUPPORTED_LANGUAGES` (`en`, `hi`, `bn`, `ta`, `te`, `mr`, `gu`, `kn`, `ml`, `pa`, `or`, `as`), with unsupported codes falling back to `'en'`.

### P2-3 — M2/M3 Scale, Quota Rollback, Retention Worker & UI Pagination
- **Cluster-Safe Redis JTI Replay Protection (`server/src/modules/abdm/abdm.redisStore.js`, `server/src/modules/abdm/m3/m3.callback.service.js`, `server/src/modules/abdm/m3/m3.config.js`):**
  - Added Redis `SET NX PX` replay claims (`acquireReplayNonce`) and distributed lock primitives (`acquireDistributedLock`, `releaseDistributedLock`) plus test-injectable `setRedisClientFactory`.
  - Updated `verifyDataPushBearerToken` to use `REDIS_CLUSTER` when configured, fail closed (`503 DATA_PUSH_REPLAY_STORE_UNAVAILABLE`) in multi-instance mode when Redis is missing/unavailable, and retain `SINGLE_INSTANCE_MEMORY` in single-instance mode.
  - Fixed `m3.config.js` readiness inspection to evaluate `rv && rv.ok === true` from `validateRedisConfig()` instead of non-existent `rv.configured && rv.hasDriver`, accurately reporting `STRICT_SINGLE_USE_JTI_REDIS_CLUSTER` and `jtiClusterSafe`.
- **Conditional HI Request Quota Rollback (`server/src/modules/abdm/m3/m3.dataflow.service.js`):**
  - Implemented `shouldRollbackQuotaOnGatewayError` + `releaseHealthInfoQuotaSlot` so `lastHiRequestAt` and `activeFetchCount` roll back on pre-Gateway failures (`KEY_VAULT_PERSIST_FAILED`, `LOCAL_ABDM_OUTBOUND_BLOCKED`, config/network errors) and explicit synchronous Gateway `4xx` rejections, while preserving quota on post-Gateway timeouts (`ETIMEDOUT`/`504`), `5xx` errors, and `202` acceptances.
- **Scheduled Retention Purge Worker (`server/src/models/abdmWorkerLock.model.js`, `server/src/modules/abdm/m3/m3.dataflow.service.js`, `server/server.js`):**
  - Added distributed lease lock model `AbdmWorkerLock` (MongoDB atomic `findOneAndUpdate` lease) + Redis distributed lock preference in `runM3RetentionPurgeSweep()` and `startM3RetentionPurgeWorker()` / `stopM3RetentionPurgeWorker()`, wired into `server/server.js` for idempotent cleanup of expired (`dataEraseAt <= now`) and consent-inactive (`REVOKED`/`EXPIRED`) M3 retrieved records.
- **HIU Facility Filter & Pagination (`client/src/pages/abdm/AbdmHiuPage.jsx`, `client/src/components/abdm/m3/AbdmHiuDashboard.jsx`, `server/src/modules/abdm/m3/m3.controller.js`, `server/src/modules/abdm/m3/m3.dataflow.service.js`):**
  - Updated `AbdmHiuPage.jsx` to separate `draftHospitalId` and `appliedHospitalId` via an Apply/Clear form validating 24-character ObjectIds (`isValidHospitalObjectId`) before triggering HIU API fetches.
  - Exposed server `page`/`limit`/`pagination` metadata across M3 list endpoints, multi-page `fetchAllPaginatedPages` loading in `AbdmHiuDashboard.jsx`, explicit `allowInvoice` opt-in toggle (`toggleAllowInvoice`), and `requestedHiTypes` subset selection.

### P2-4 — Frontend CSS, Safe Storage Parsing, Scan & Share Rejected Filter & Transient State Hygiene
- **Missing ABDM CSS & Responsive Breakpoints (`client/src/components/abdm/AbdmSection.css`):**
  - Defined `.abdm-card`, `.abdm-card-header`, `.abdm-title-row`, `.abdm-icon-shield`, `.abdm-consent-card`, `.abdm-address-policy-box`, `.abdm-action-row`, and `.abdm-btn-danger` plus `@media (max-width: 768px)` and `@media (max-width: 480px)` rules.
- **Safe `localStorage` JSON Parsing (`client/src/utils/abdmAccess.js`, `client/src/utils/abdmValidation.js` & 8 ABDM UI/routing files):**
  - Exported `safeReadStorageJson(key, fallback)` in `abdmAccess.js` and replaced unguarded `JSON.parse(localStorage...)` calls across `abdmValidation.js`, `ClinicDashboard.jsx`, `HospitalAdminDashboard.jsx`, `ClinicPatientProfile.jsx`, `UnifiedPatientProfile.jsx`, `DashboardLayout.jsx`, `Mainroutes.jsx`, `RoleDashboard.jsx`, and `ReceptionDashboard.jsx`.
- **Scan & Share `REJECTED` Visibility (`server/src/modules/abdm/abdm.scanShare.routes.js`, `server/src/modules/abdm/abdm.bridge.service.js`, `client/src/components/abdm/ScanShareDashboard.jsx`):**
  - Added `rejected` / `scanShareRejected` counts and added the `REJECTED` filter tab and Rejected count card in `ScanShareDashboard.jsx`.
- **Transient Wizard State Hygiene (`client/src/components/abdm/AbdmSection.jsx`, `client/src/components/abdm/AbdmRegistrationWidget.jsx`):**
  - Added `[patientId]` `useEffect` reset in `AbdmSection.jsx`, `handleBackToInputStep` / `handleBackToStep1` handlers clearing OTP/txn/cooldown/error/conflict/loading state on Back (`step 2 -> 1`), tab-switch input cleanup, and OTP clearance on completion and collapse (`handleToggleExpanded`).

---

## 2. Files Created & Modified in P2

### Created (4)
- `server/src/models/abdmPatientTokenVault.model.js`
- `server/src/models/abdmWorkerLock.model.js`
- `server/src/modules/abdm/abdm.consentTranslations.js`
- `server/test/test_abdm_phase2_p2.js`

### Modified — Backend (13)
- `server/server.js`
- `server/src/db/tenantModels.js`
- `server/src/models/abdmReviewAudit.model.js`
- `server/src/models/abdmTxn.model.js`
- `server/src/routes/labReception.routes.js`
- `server/src/modules/abdm/abha.service.js`
- `server/src/modules/abdm/abdm.redisStore.js`
- `server/src/modules/abdm/abdm.scanShare.routes.js`
- `server/src/modules/abdm/abdm.bridge.service.js`
- `server/src/modules/abdm/m3/m3.config.js`
- `server/src/modules/abdm/m3/m3.callback.service.js`
- `server/src/modules/abdm/m3/m3.dataflow.service.js`
- `server/src/modules/abdm/m3/m3.controller.js`

### Modified — Frontend & Test Updates (18)
- `client/src/components/abdm/AbdmConsentBlock.jsx`
- `client/src/components/abdm/AbdmRegistrationWidget.jsx`
- `client/src/components/abdm/AbdmSection.css`
- `client/src/components/abdm/AbdmSection.jsx`
- `client/src/components/abdm/ScanShareDashboard.jsx`
- `client/src/components/abdm/m3/AbdmHiuDashboard.jsx`
- `client/src/components/layouts/DashboardLayout.jsx`
- `client/src/pages/RoleDashboard.jsx`
- `client/src/pages/abdm/AbdmHiuPage.jsx`
- `client/src/pages/hospitaladmin/ClinicDashboard.jsx`
- `client/src/pages/hospitaladmin/HospitalAdminDashboard.jsx`
- `client/src/pages/patient/ClinicPatientProfile.jsx`
- `client/src/pages/patient/UnifiedPatientProfile.jsx`
- `client/src/pages/reception/ReceptionDashboard.jsx`
- `client/src/routes/Mainroutes.jsx`
- `client/src/utils/abdmAccess.js`
- `client/src/utils/abdmValidation.js`
- `server/test/test_abdm_m3_phase_g.mjs`

*Note: Prior uncommitted P0/P1 edits on top of `fdc37cc` remain preserved alongside P2. `server/src/modules/abdm/hip.service.js`, `server/.env`, `client/.env`, and `server/uploads/migrations/` received zero P2 edits.*

---

## 3. Verification Results (Post-Final-Edit)

All test runs executed locally with `NODE_ENV=test` and zero external ABDM HTTP calls.

### Active Backend & Frontend Regression Matrix (`TOTAL=24, PASSED=24, FAILED=0`, Exit `0`)
| Suite | Command | Result | Exit Code |
|---|---|---|---|
| P2 Regression Suite | `node server/test/test_abdm_phase2_p2.js` | `8 PASS, 0 FAIL, 0 SKIPPED` | `0` |
| M3-B Schema, Validation & Audit | `node server/test/test_abdm_m3_phase_b.js` | `14 PASS, 0 FAIL, 0 SKIPPED` | `0` |
| M3-C Gateway & Data-Push Auth | `node server/test/test_abdm_m3_phase_c.js` | `8 PASS, 0 FAIL, 0 SKIPPED` | `0` |
| M3-D Consent & HI Orchestration | `node server/test/test_abdm_m3_phase_d.js` | `11 PASS, 0 FAIL` | `0` |
| M3-E Fidelius Cryptography | `node server/test/test_abdm_m3_phase_e.js` | `5 PASS, 0 FAIL` | `0` |
| M3-F Receipt & Completion | `node server/test/test_abdm_m3_phase_f.js` | `25 PASS, 0 FAIL, 0 SKIPPED` | `0` |
| M3-G Frontend & P2 UI/Storage | `node server/test/test_abdm_m3_phase_g.mjs` | `21 PASS, 0 FAIL, 0 SKIPPED` | `0` |
| M2 HIP Phase 1 Foundation | `node server/tests/abdmHip/phase1.foundation.test.js` | `5 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Phase 2 Linking/Discovery | `node server/tests/abdmHip/phase2.linkingDiscovery.test.js` | `7 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Phase 3 Consent/FHIR/DataFlow | `node server/tests/abdmHip/phase3.consentFhirDataFlow.test.js` | `7 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Phase 4 Auto-Hook/Regex | `node server/tests/abdmHip/phase4.autoHookAndCallbackRegex.test.js` | `6 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Phase 4B Wiring | `node server/tests/abdmHip/phase4b.wiring.test.js` | `7 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Phase 5 Contract Regressions | `node server/tests/abdmHip/phase5.contractRegressions.test.js` | `21 pass, 0 fail, 0 skipped` | `0` |
| M2 HIP Stage 2 HTTP E2E | `node server/tests/abdmHip/stage2.httpPipelineE2e.test.js` | `4 pass, 0 fail, 0 skipped` | `0` |
| M1 Phase 1 Fixes | `node server/test/test_abdm_m1_phase1_fixes.js` | `4 PASSED, 0 FAILED` | `0` |
| M1 Phase 2 | `node server/test/test_abdm_m1_phase2.js` | `13 PASSED, 0 FAILED` | `0` |
| M1 Phase 2.1 | `node server/test/test_abdm_m1_phase2_1.js` | `9 PASSED, 0 FAILED` | `0` |
| M1 Phase 2.1.1 | `node server/test/test_abdm_m1_phase2_1_1.js` | `11 passed, 0 failed` | `0` |
| M1 Phase 2.2 | `node server/test/test_abdm_m1_phase2_2.js` | `8 passed, 0 failed` | `0` |
| M1 Phase 2.2.1 | `node server/test/test_abdm_m1_phase2_2_1.js` | `8 passed, 0 failed` | `0` |
| M1 Phase 4 | `node server/test/test_abdm_m1_phase4.js` | `6 PASSED, 0 FAILED` | `0` |
| M1 Phase 7B | `node server/test/test_abdm_m1_phase7b.js` | `19 PASSED, 0 FAILED` | `0` |
| Outbound Network Guard | `node server/test/test_abdm_outbound_guard.js` | `4 PASSED, 0 FAILED` | `0` |
| ABDM Admin Endpoints | `node server/test/test_abdm_admin_endpoints.js` | Verified (3 scenarios, DB-backed read checks) | `0` |

### Additional Checks & Historical Script Status
- **Backend Syntax (`node --check`):** Passed across all 17 modified/created backend `.js` files (`SYNTAX PASS: 17 files`, exit `0`).
- **Frontend Production Build (`$env:GOMAXPROCS='1'; npm --prefix client run build`):** Passed (`✓ 1407 modules transformed`, exit `0`).
- **Frontend ESLint (`eslint` on 11 modified client files):** Exit `1` — 25 findings (22 errors, 3 warnings): pre-existing `react-hooks/*` / `no-unused-vars` issues in `AbdmHiuDashboard.jsx`, `DashboardLayout.jsx`, `RoleDashboard.jsx`, `Mainroutes.jsx`, plus `react-hooks/set-state-in-effect` / `exhaustive-deps` on `AbdmSection.jsx`'s `[patientId]` reset effect and `react-refresh/only-export-components` on `isValidHospitalObjectId` in `AbdmHiuPage.jsx`. Build and runtime tests are unaffected.
- **Historical Legacy Script (`server/test/test_abdm_bundle_integration.js`):** `19 PASSED, 3 FAILED (Total: 22)`, exit `1`. The 3 failing cases send unsigned legacy `/v0.5/users/auth/on-init` requests without a Gateway JWT, which mandatory Gateway authentication rejects with `401 Missing bearer token` (intentionally preserved).

---

## 4. External Dependencies, Blockers & Safety Confirmation

- **Cluster Redis Driver & Environment:** Multi-instance cluster JTI replay protection and Redis-backed worker locks require `ABDM_REDIS_URL` / `REDIS_URL` and an installed `ioredis` or `redis` runtime package in deployment; otherwise `m3.config.js` readiness and `verifyDataPushBearerToken` fail closed in multi-instance mode, while `AbdmWorkerLock` provides a MongoDB fallback lock for the scheduled M3 retention worker.
- **Live Sandbox Confirmation Pending:** End-to-end ABDM Gateway v3 callbacks, peer HIP data-push JWKS/issuer/audience/allowed-client values, and live M1/M2/M3 traffic remain unverified offline pending live Sandbox credentials/connectivity.
- **Safety Boundaries Preserved:** Zero `.env` edits, zero production MongoDB Atlas schema/data migrations, zero live ABDM Sandbox/Production calls, zero E2E Networks deployments, zero PM2 restarts, zero Git commits/pushes, and zero P3/P4 changes were performed.
