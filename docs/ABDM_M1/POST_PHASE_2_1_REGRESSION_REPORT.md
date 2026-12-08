# Medical365 HMS — Post Phase 2.1 Regression Investigation Report

- **Investigator Role:** Senior QA Automation Engineer & MERN/ABDM Integration Architect
- **Date:** 2026-12-02
- **Investigation Constraints Followed:** **Read-only audit + safe isolated verification only.** Zero edits to backend/frontend/env files, zero database writes or index migrations, zero Phase 3 implementation, zero commits/pushes.
- **Final Status:** **`NEW REGRESSION FOUND`** *(Two low-severity edge regressions discovered via empirical runtime probes on new Phase 2.1 code paths; zero regressions found across existing ABHA workflows, frontend/API contracts, or the 12 untouched LMS/AI files; live MongoDB/Atlas & live ABDM Sandbox paths remain `UNVERIFIED` / `BLOCKED`)*

---

## 1. Git Change Attribution (`HEAD` vs Working Tree)

Verified directly via `git branch --show-current` (`main`), `git status --short`, and `git diff --stat`:

### 1.1 Pre-Existing Unrelated LMS & AI Assistant Changes (Verified Untouched — `12` Modified Files)
`git diff --stat client/ server/src/models/report.model.js server/src/routes/ server/src/utils/pdfReportGenerator.js`:
- `client/src/pages/doctors/AIAssistant.css` (`+125`)
- `client/src/pages/doctors/AIAssistant.jsx` (`129 +-`)
- `client/src/pages/lab/LabBenchDashboard.css` (`+27`)
- `client/src/pages/lab/LabBenchDashboard.jsx` (`139 +-`)
- `client/src/pages/lab/LabResultEntry.css` (`+324`)
- `client/src/pages/lab/LabResultModal.jsx` (`1572 +-`)
- `client/src/pages/lab/LabVerificationDashboard.jsx` (`857 +-`)
- `client/src/utils/api.js` (`17 +-`; `abdmAPI` at lines 2207–2220 untouched)
- `server/src/models/report.model.js` (`+4`)
- `server/src/routes/patient.routes.js` (`30 +-`)
- `server/src/routes/report.routes.js` (`532 +-`)
- `server/src/utils/pdfReportGenerator.js` (`9 +-`)
- **Total:** `12 files changed, 2768 insertions(+), 997 deletions(-)` — **zero overlap with Phase 2 or Phase 2.1.**

### 1.2 ABDM M1 Phase 2 + Phase 2.1 Changes (`12` Modified Files, `6` Created Code/Test Files, + Docs)
- **Modified vs `HEAD` (`12 files changed, 1690 insertions(+), 123 deletions(-)`):**
  - **Phase 2 only (untouched by Phase 2.1):** `server/.env.example` (`17 +-`), `server/src/models/abdmTxn.model.js` (`204 +-`), `server/src/modules/abdm/abdm.client.js` (`441 +-`).
  - **Modified in Phase 2.1 (or Phase 2 + 2.1):** `server/server.js` (`6 +-`), `server/src/db/tenantModels.js` (`31 +`), `server/src/middleware/rateLimiter.js` (`142 +-`), `server/src/models/clinicPatient.model.js` (`14 +`), `server/src/models/user.model.js` (`17 +`), `server/src/modules/abdm/abdm.config.js` (`67 +-`), `server/src/modules/abdm/abha.service.js` (`863 +-`), plus newly modified in Phase 2.1: `server/src/modules/abdm/abha.controller.js` (`+8`), `server/src/modules/abdm/abha.routes.js` (`+3`).
- **Created in Phase 2:**
  - `server/src/models/abdmConsentAgreement.model.js` (also hardened in Phase 2.1)
  - `server/scripts/migrate-abdm-unique-indexes.js` (also extended in Phase 2.1)
  - `server/test/test_abdm_m1_phase2.js`
  - `docs/ABDM_M1/*`
- **Created in Phase 2.1:**
  - `server/src/models/abdmOtpQuota.model.js`
  - `server/src/utils/abdmMappingGuard.js`
  - `server/test/test_abdm_m1_phase2_1.js`
  - `docs/ABDM_M1/PHASE_2_1_CORRECTION_REPORT.md` + changelog additions to `IMPLEMENTATION-LOG.md`, `TEST-CASES.md`, `SECURITY-REVIEW.md`.

---

## 2. Classified Investigation Findings

### Category A — `NEW PHASE 2.1 REGRESSION`

#### Finding `REG-01` — Duplicate Unused Shared-Store Instantiation at Startup (`abdm_startup_check`)
- **Classification:** `NEW PHASE 2.1 REGRESSION`
- **Severity:** **Low** *(Medium operational leak risk only if an external `ABDM_RATE_LIMIT_STORE_MODULE` factory opens a dedicated TCP connection/timer per `createStore(prefix)` call without pooling)*
- **Exact File & Function:**
  - [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js#L20-L32)
  - [server/src/modules/abdm/abdm.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js#L205-L208) (`config.validateSecurityStartup`)
  - [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js#L228-L230) (`validateAbdmRateLimiterConfig` / `buildAbdmStore`)
- **Evidence:**
  - Live Node probe executing `abdmConfig.validateSecurityStartup()` followed by `rateLimiter.validateAbdmRateLimiterConfig()` printed:
    `validateSecurityStartup + validateAbdmRateLimiterConfig buildAbdmStore calls: [ 'abdm_startup_check', 'abdm_startup_check' ]`
  - Because Phase 2.1 added `buildAbdmStore('abdm_startup_check')` inside `validateAbdmRateLimiterConfig()` AND invoked `validateAbdmRateLimiterConfig()` inside both `abdm.config.js:validateSecurityStartup()` and `server/server.js`, booting with a configured external store calls the store factory 7 times (5 real limiters + 2 throwaway `'abdm_startup_check'` instances that are never attached to middleware or closed).
- **Root Cause:** Dual invocation (`server.js` calls `validateSecurityStartup()`, which calls `validateAbdmRateLimiterConfig()`, and `server.js` immediately calls `validateAbdmRateLimiterConfig()` again) combined with instantiating a new store inside validation rather than reusing/inspecting an already initialized store or only probing once.
- **Impact on Existing ABDM Workflow:** Zero impact in dev/single-instance/MemoryStore deployments and singleton-client Redis stores; only creates 2 extra unclosed store objects if a connection-per-store module is supplied.
- **Reproduction:** Register a spy via `rateLimiter.setAbdmRateLimitStoreFactory(fn)` and call `abdmConfig.validateSecurityStartup(); rateLimiter.validateAbdmRateLimiterConfig();`. Observe `fn` invoked twice with `'abdm_startup_check'`.
- **Test Result:** Reproduced empirically in local Node probe (`Command exited with code 0`).
- **Recommended Next Action:** Deduplicate the startup call (validate store once during `rateLimiter.js` initialization or pass `probeStore = false` after initial load) and avoid leaving extra `'abdm_startup_check'` instances open.

---

#### Finding `REG-02` — `assertAndTrackResend()` Permits Resending on `FAILED` Transactions (`status === 'FAILED'`)
- **Classification:** `NEW PHASE 2.1 REGRESSION` *(coupled with `PRE-EXISTING ISSUE` on `EXPIRED`)*
- **Severity:** **Low**
- **Exact File & Function:**
  - [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js#L481-L588) (`AbhaService.assertAndTrackResend`) vs [claimTxnForVerify](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js#L708-L710) & [bindTxn](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js#L628-L631)
- **Evidence:**
  - Phase 2.1 Defect 2 introduced `_markTxnFailed()` (`status: 'FAILED'`) when `this.persist()` fails post-verification (e.g. `409` duplicate ABHA mapping), and `claimTxnForVerify()` at line 708 rejects `status === 'FAILED'` with HTTP `409`.
  - However, `assertAndTrackResend()` (lines 497–505) only checks `['VERIFIED', 'CONSUMED', 'LOCKED']`, and line 554 filter only uses `status: { $nin: ['VERIFIED', 'CONSUMED', 'LOCKED'] }`.
  - Empirical Node probe against `abhaService.assertAndTrackResend` with a `status: 'FAILED'` transaction printed:
    `Probe assertAndTrackResend on FAILED txn: ALLOWED_WITH_RESEND_COUNT=1`
- **Root Cause:** `status: 'FAILED'` and `'EXPIRED'` were omitted from the early-rejection guard and atomic filter inside `assertAndTrackResend()`.
- **Impact on Existing ABDM Workflow:** Happy paths unaffected. However, calling `POST /api/abdm/abha/create/resend` or `/link/resend` with an already-failed `txnId` wastes a resend reservation/attempt against ABDM (though `_rollbackFailedResend` restores the quota if ABDM rejects the stale `txnId`).
- **Reproduction:** Verify OTP for a duplicate ABHA (`persist()` throws `409` -> txn moves to `FAILED`); after 61s call `assertAndTrackResend` / `/resend` with that `txnId`. It succeeds incrementing `resendCount` instead of returning `409`.
- **Test Result:** Reproduced empirically in Node probe.
- **Recommended Next Action:** Reject `existing.status === 'FAILED'` (`409`) and `existing.status === 'EXPIRED' || (existing.expiresAt && new Date(existing.expiresAt) <= now)` (`410`) at the top of `assertAndTrackResend()` and add `'FAILED'`, `'EXPIRED'` to `$nin` in the Mongo `findOneAndUpdate` filter.

---

### Category B — `PRE-EXISTING ISSUE`

| ID | File & Function | Summary & Evidence | Severity | Impact & Recommendation |
|---|---|---|---|---|
| **PRE-01** | `abha.service.js:497-505` (`assertAndTrackResend`) | Already present in Phase 2: does not reject `status === 'EXPIRED'` or `expiresAt <= now` (empirical Node probe: `ALLOWED_WITH_RESEND_COUNT=1` on expired txn). | Low | Add `EXPIRED` / `expiresAt <= now` guard (`410`) alongside `FAILED` fix above. |
| **PRE-02** | `user.model.js:167-168` (`userSchema`) | Master `users` still declares non-unique `{ sparse: true }` ABDM indexes until `migrate-abdm-unique-indexes.js --apply` runs on Atlas (Phase 2 deliberate deferment). | Medium-High | Uniqueness on `.save()`/`findOneAndUpdate`/`updateOne` enforced at app layer until DBA runs `--apply` on Atlas and updates `userSchema`. |
| **PRE-03** | `clinicPatient.model.js:33-34` & `tenantModels.js:41-42` | Schema fields `abdm.abhaNumber` / `abhaAddress` retain nested `{ sparse: true }` alongside compound partial unique indexes; `tenantModels.js` omits `ClinicPatient` and keeps stricter `email`/`aadhaarNumber` requirements. | Low | Benign while compound partial unique indexes exist; align during post-migration schema cleanup. |
| **PRE-04** | `abdmConsentAgreement.model.js` | Mongoose hooks cannot intercept direct MongoDB driver `.collection` operations outside Mongoose. | Low/Info | Documented; enforce DB-level RBAC on collection in Atlas. |
| **PRE-05** | `client/src/pages/patient/UnifiedPatientProfile.jsx:905` | Pre-existing `SEC-07`: `<AbdmSection />` mounted unconditionally (unlike `ClinicPatientProfile.jsx:47-60`); backend RBAC still enforces `403`. | Low | Keep scheduled for Phase 4 frontend alignment. |

---

### Category C — `PHASE 2.1 FIX` Verified Working Without Regression

1. **Startup Fail-Closed Rate Limiter Guard (`Defect 1`):** `server/server.js` subprocess exited with code `1` BEFORE opening a listening port when `NODE_ENV=production` + `ABDM_MULTI_INSTANCE=true` lacked a shared store, while local/single-instance/shared-store configs passed (`test_abdm_m1_phase2_1.js` Defect 1 tests `PASS`).
2. **`verifyCreate` & `verifyLink` Persistence Ordering (`Defect 2`):** Both Hospital (`User`) and Simple Clinic (`ClinicPatient`) persist patient ABHA mapping before `_markTxnVerified()`, work cleanly when `ABDM_TOKEN_ENCRYPTION_KEY` is omitted in non-prod (zero plaintext stored), fail closed pre-ABDM in prod, preserve patient links on post-persist encryption failures, transition cleanly to `FAILED` on duplicate `409` persistence errors, and allow bad-OTP retries while blocking replay (`test_abdm_m1_phase2_1.js` Defect 2 tests `PASS`).
3. **Tenant-Wise Index Migration Script & Query Update Guards (`Defect 3`):** `abdmMappingGuard.js` cleanly skips non-ABHA queries (`guard on non-abdm/null/$unset: touchesAbdmKeys: false`), normalizes empty ABHA strings on `findOneAndUpdate`/`updateOne`, blocks bulk ABHA assignments on `updateMany`, and leaves existing non-ABDM updates (`reception.routes.js:499`, `clinic.routes.js:461,961,1059`, `assistant.routes.js:820`, `cloudSyncReceiver.service.js:309,315`, `hip.service.js:380,383`) unaffected (`test_abdm_m1_phase2_1.js` Defect 3 tests `PASS`).
4. **Consent Immutability Hardening (`Defect 4`):** `AbdmConsentAgreement` blocks `findOneAndUpdate`, `findByIdAndUpdate`, `updateOne` (query & doc), `updateMany`, `replaceOne`, `findOneAndReplace`, `deleteOne` (query & doc), `deleteMany`, `findOneAndDelete`, `findByIdAndDelete`, and mutation/delete `bulkWrite` with `403 CONSENT_IMMUTABLE`, while preserving `recordGrant`, `recordWithdrawal`, `hasActiveGrantedConsent`, and validation errors only on disconnected driver for `bulkWrite([{ insertOne }])` (`test_abdm_m1_phase2_1.js` Defect 4 + Node probe `PASS`).
5. **OTP Resend Enforcement & Non-ABDM Isolation (`Defect 5`):** `/create/start`, `/link/start`, `/create/resend`, and `/link/resend` enforce 60s cooldown, max 2 resends, 30-min lockout, `Promise.all` concurrency lock, failed-send rollback, `txnId`-swap immunity, and tenant/patient isolation without touching `/api/auth/otp` or `/api/patient-auth` (`test_abdm_m1_phase2_1.js` Defect 5 tests `PASS`).

---

### Category D — `UNVERIFIED` (Cannot Confirm Without Live Infrastructure)

1. **`AbdmOtpQuota` & `AbdmTxn` MongoDB-Connected Path (`readyState === 1`):** Multi-process MongoDB `findOneAndUpdate({ new: false })`, `updateOne(..., { upsert: true })` race handling, and TTL expiry behavior could not execute against a live MongoDB server (`BLOCKED`: Atlas IP whitelist).
2. **`abdmMappingGuard.js` Live DB Uniqueness Lookup (`readyState === 1`):** `this.model.findOne(...)` resolution on `User.findByIdAndUpdate` / `ClinicPatient.findOneAndUpdate` / `tm.User.findByIdAndUpdate` and `hip.service.js:onAbhaDeactivate` verified statically; runtime execution against real MongoDB collections is `UNVERIFIED`.
3. **Live `migrate-abdm-unique-indexes.js` on Atlas Master + `hms_hospital_*` Tenant DBs:** Mock-tested only (`BLOCKED` on Atlas).
4. **Existing DB Integration Suites:** `test_abdm_m1_suite.js`, `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, `test_pacific_demo.js` require `.env` + Atlas `connectDB()` -> `BLOCKED`.
5. **Live ABDM Sandbox API Workflows:** All 13 end-to-end ABDM Sandbox API round-trips (enrol, login, PHR login, mobile search, callbacks, Scan & Share) -> `NOT RUN` (Phase 5 scope / sandbox infra).

---

### Category E — `NOT A BUG` (Intentional Phase 3+ Boundary)

1. `AbdmSection.jsx` (`client/src/components/abdm/AbdmSection.jsx`) & `client/src/utils/api.js` do not yet call `/api/abdm/abha/create/resend` or `/link/resend`, pre-registration ABHA session routes, or Consent v1.4 agreement UI — planned for Phase 3/4.
2. Scan & Share webhook (`POST /api/v3/hip/patient/share` synchronous HTTP `200`) and PHR Web Login / Mobile Search routes — planned for Phase 3.
3. No `vite build` executed on `client/` because zero frontend files were touched in Phase 2 or Phase 2.1.

---

## 3. Existing ABDM & HMS Functionality Impact Summary

| Functionality | Regression Verdict | Basis of Assessment |
|---|---|---|
| ABHA Creation (Aadhaar OTP) | No regression found (improved reliability in unkeyed dev) | Traced `startCreate`/`verifyCreate` + `AbdmSection.jsx` payloads/responses + Phase 2.1 isolated verifyCreate tests `PASS`; `REG-02` only affects invalid explicit resend on `FAILED` txn. |
| ABHA Number Login | No regression found | Traced `startLink`/`verifyLink` + `MOBILE_OTP` scope + Phase 2 & 2.1 tests `PASS`. |
| ABHA Address Login (client) | Untouched by Phase 2.1 | `abdm.client.js` untouched since Phase 2; syntax `SYNTAX_OK`. |
| Aadhaar OTP Login | No regression found | Shared `startLink`/`verifyLink` path `PASS` in isolated tests. |
| ABHA Patient Linking (`User` & `ClinicPatient`) | Hardened (no regression found in tested scope) | Query update guard returns O(1) for non-ABHA updates; verified `verifyCreate` on both `User` and `ClinicPatient`; `readyState === 1` DB path `UNVERIFIED`. |
| ClinicPatient & Hospital Registration | No regression found | Verified `clinic.routes.js`, `reception.routes.js`, `patient.routes.js`, `assistant.routes.js`, `cloudSyncReceiver.service.js` update shapes bypass `guardQueryUpdate` cleanly when not mutating `abdm.abha*`. |
| Consent Creation & Retrieval | No regression found | `recordGrant`, `recordWithdrawal`, `hasActiveGrantedConsent`, `validateGrantEvidence` preserved cleanly (`test_abdm_m1_phase2.js` + `phase2_1.js` `PASS`). |
| OTP Generation, Verification, Resend & Lockout | Improved (`REG-02` + `PRE-01` minor gap on `FAILED`/`EXPIRED` explicit resend) | Concurrency, cooldown, 2-resend/30m lock, `/start` bypass prevention, non-ABDM isolation `PASS`. |
| ABDM Transaction Lifecycle, Callbacks & Scan & Share | Untouched / backward-compatible | `abdm.callbacks.js`, `abdm.inbox.processor.js`, `hip.service.js`, `abdmTxn.model.js` pass `node --check`; live callbacks `BLOCKED`. |
| Multi-Tenant Isolation | Preserved (`User` vs `ClinicPatient` + `tenantModels` synced) | HTTP `403`/`404` isolation + `AbdmOtpQuota` scoping + `getTenantModels` verified in Node/tests. |

---

## 4. Verification & Test Evidence Executed During This Audit

| Check / Suite | Result | Details |
|---|---|---|
| `node --check` (24 backend JS files) | **PASS (`ALL_24_SYNTAX_OK`)** | `server.js`, `app.js`, all `modules/abdm/*.js`, `rateLimiter.js`, `abdmConsentAgreement.model.js`, `abdmOtpQuota.model.js`, `abdmTxn.model.js`, `user.model.js`, `clinicPatient.model.js`, `abdmMappingGuard.js`, `tenantModels.js`, `migrate-abdm-unique-indexes.js`, `test_abdm_m1_phase2.js`, `test_abdm_m1_phase2_1.js` |
| `node server/test/test_abdm_m1_phase2.js` | **PASS (`13 PASSED, 0 FAILED`)** | All Phase 2 baseline checks passed |
| `node server/test/test_abdm_m1_phase2_1.js` | **PASS (`9 PASSED, 0 FAILED`)** | All Phase 2.1 defect regression checks passed |
| Read-only Node runtime probes (`task-23174`, `task-23192`) | **2 Findings Revealed (`REG-01`, `REG-02`/`PRE-01`)** | Verified `tenantModels` Mongoose connection hooks, `abha.routes` (`7` endpoints), `Consent.bulkWrite` guard, `abdm_startup_check` double-call, and `assertAndTrackResend` behavior on `FAILED`/`EXPIRED` txns |
| `test_abdm_m1_suite.js`, `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, `test_pacific_demo.js` | **BLOCKED** | Require live `.env` + Atlas connection (IP whitelist & non-production DB protection rule) |
| Live ABDM Sandbox end-to-end suite | **NOT RUN** | Requires live Sandbox API credentials & callbacks (Phase 5) |

---

## 5. Recommended Next Action (If Approved)

No core ABDM M1 flow is broken, and the 12 unrelated LMS/AI changes remain completely untouched. Before starting Phase 3 (or alongside Phase 3 pre-flight):
1. Fix **`REG-01`** cleanly by eliminating duplicate `buildAbdmStore('abdm_startup_check')` instantiation during startup (`server/server.js` / `rateLimiter.js`).
2. Fix **`REG-02` + `PRE-01`** cleanly by rejecting `FAILED` (`409`) and `EXPIRED` (`410`) transactions in `abha.service.js:assertAndTrackResend()`.
3. Execute **`migrate-abdm-unique-indexes.js`** (dry-run -> `--apply`) and Mongo-connected `test_abdm_m1_*` integration suites once Atlas IP whitelist is available.
