# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (Phase 2.2.1 Implementation Report)

**Date:** 2026-12-03
**Branch:** `main`
**Scope:** Targeted remediation of the six findings reproduced in the Phase 2.2 independent read-only audit (`Fix 1`–`Fix 6`). Zero Phase 3 work, `.env` changes, live MongoDB Atlas connections/migrations, commits, or deployments were performed.

---

## 1. Six Audit Findings & Implemented Fixes

### Fix 1 — Platform Admin OTP Resend Key Mismatch (`MEDIUM`)
* **Root Cause:** `abdmOtpResendKey`, `abdmOtpResendFloodKey`, `abdmActorPatientKey`, and the per-user/status key generators read `req.user?.hospitalId || req.tenant?._id || 'platform'`, whereas `abha.controller.js:authorizeAbhaAccess` resolved target hospitals for platform `superadmin`/`centraladmin` via `effectiveHospitalId(req)` without attaching `req.effectiveHospitalId`. On verify completion, `abhaService._clearOtpQuotaScope()` reset `resend:${tenantId}:${flow}:${patientId}`, leaving `resend:platform:...` un-reset in `abdmOtpResendLimiter`.
* **Implemented Fix:**
  * [server/src/modules/abdm/abha.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.controller.js): `authorizeAbhaAccess` now validates and sets `req.effectiveHospitalId` cleanly for both verified platform admins (`effectiveHospitalId(req)`) and tenant-scoped patients/staff (`String(req.user.hospitalId)`).
  * [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js): Added `resolveAbdmRateLimitHospitalId(req)` + `isPlatformAdminForRateLimit(user)` used uniformly across `abdmActorPatientKey`, `abdmOtpResendKey`, `abdmOtpResendFloodKey`, `abdmOtpGenerateUserLimiter`, and `abdmStatusLimiter`. Tenant-scoped users and demo accounts always lock strictly to `req.user.hospitalId` and ignore client headers/body/query; only verified platform admins resolve explicit target `hospitalId`.

### Fix 2 — Frontend / Backend RBAC Parity (`MEDIUM`)
* **Root Cause:** `client/src/utils/abdmAccess.js` diverged from backend authorization on 5 reproduced cases: allowing `doctor` and `patient` without `hospitalId`, granting `admin` wildcard `['*']`, reading fallback `user.permissions` when `_roleData` was omitted, and checking `_roleData` precedence inconsistently.
* **Implemented Fix:**
  * [client/src/utils/abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js):
    1. Added `if (!user.hospitalId) return false;` for all non-platform-admin roles (fixing `doctor` without `hospitalId` and `patient` without `hospitalId`).
    2. Removed `perms.includes('*')` from `isAllowedAdminRole` (treating backend `abha.controller.js:139-140` `admin_manage_roles || admin_view_stats` rule as authoritative).
    3. Made `_roleData` strictly authoritative whenever `user._roleData` is an object (never falling back to stale top-level `user.permissions`), while continuing to read login-response top-level `user.permissions` when `_roleData` is absent (matching `auth.routes.js` / `emailOtp.routes.js` login DTOs so DB `admin` and custom clinical roles work end-to-end).
  * [client/src/pages/patient/UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx) & [client/src/pages/patient/ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx): Replaced stale initial `useState(canAccessAbha)` with derived `abhaVisible = canAccessAbha && !abhaDeniedByServer` (zero cascading renders, zero flash) and guarded `onPatientUpdate` `fetchAbhaStatus` behind `canAccessAbha`, eliminating UI flash and wasted `403` requests.
  * **Authoritative Defense-in-Depth Preserved:** [server/src/modules/abdm/abha.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.controller.js) continues requiring DB-hydrated `req.user._roleData` (`verifyToken` -> `authorizeAbhaAccess`) and was **not** weakened to accept un-hydrated `req.user.permissions` on direct controller calls.

### Fix 3 — Shared Store Post-Import Registration Gap (`MEDIUM`)
* **Root Cause:** Eager `rateLimit({ store: buildAbdmStore(...) })` module-level construction meant calling `setAbdmRateLimitStoreFactory()` after importing `rateLimiter.js` left 5 OTP limiters and `abdmCallbackLimiter` bound to `MemoryStore` while `validateAbdmRateLimiterConfig()` reported `hasSharedStore: true`.
* **Implemented Fix:**
  * [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js): Converted all 6 ABDM limiters (`abdmOtpGenerateLimiter`, `abdmOtpResendLimiter`, `abdmOtpResendFloodLimiter`, `abdmOtpGenerateUserLimiter`, `abdmOtpVerifyLimiter`, `abdmStatusLimiter`) to dynamic epoch-tracked proxy limiters (`getOrCreateAbdmLimiter` + `createDynamicLimiterProxy`) with shared store reset listeners (`registerAbdmStoreResetListener`) invoked by `setAbdmRateLimitStoreFactory()`. Eager initialization at `rateLimiter.js` load runs only when `ABDM_RATE_LIMIT_STORE_MODULE` is set before import; `buildAbdmStore()` also fails closed if multi-instance production ever attempts `MemoryStore` fallback.
  * [server/src/modules/abdm/abdm.callbacks.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js): Updated `abdmCallbackLimiter` to `getAbdmCallbackLimiter()` subscribed to `registerAbdmStoreResetListener`.
  * [server/src/modules/abdm/abha.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.routes.js): Switched `/link/resend` and `/create/resend` to mount the dynamic `abdmOtpResendFloodLimiter` proxy directly.

### Fix 4 — Shared Store Interface Validation (`LOW`)
* **Root Cause:** `buildAbdmStore()` validated only `increment()`, omitting `decrement()` and `resetKey()` required by `express-rate-limit` (`skipFailedRequests` & `resetKey`).
* **Implemented Fix:**
  * [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js): Added `assertValidAbdmStoreInterface(store, prefix)` and non-instantiating `assertValidExternalDescriptorInterface(exported, label)` enforcing `increment()`, `decrement()`, and `resetKey()` (plus optional `init`/`resetAll` type checks) across both `buildAbdmStore()` and `validateExternalStoreConfiguration()` with zero premature store instantiations.

### Fix 5 — OTP Quota TTL Safety (`LOW`)
* **Root Cause:** `AbdmOtpQuota` used fixed `createdAt` TTL (`expires: 45 * 60`) which could evict an active quota/lockout record if a 30-min lockout occurred late in a 30-min window or after window reuse.
* **Implemented Fix:**
  * [server/src/models/abdmOtpQuota.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmOtpQuota.model.js): Replaced fixed `createdAt` TTL with dedicated sliding `expiresAt` (`default: +75m`) and MongoDB TTL index `schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })`.
  * [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js): `_getOtpPolicy()` computes `quotaTtlMs = Math.max(2 * lockMs + 15m, 75m)`. `_acquireOtpSendSlot()` sets/refreshes `expiresAt` on initial upsert, expired window reuse, atomic slot claim, and extends `expiresAt` beyond `resendLockedUntil + 15m` on both `AbdmOtpQuota` and `AbdmTxn` lockout paths while preserving cooldown/resend-cap/atomic concurrency and rollback fidelity.

### Fix 6 — Dotenv Edge Cases (`LOW`)
* **Root Cause:** `server/server.js:loadServerEnvironment()` trimmed `DOTENV_CONFIG_PATH` after truthiness checks and checked `fs.existsSync()` without verifying `.isFile()`, causing whitespace values to treat CWD directory as `.env` and missing explicit files to silently fall back to `server/.env`.
* **Implemented Fix:**
  * [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js): Added `isReadableEnvFile()` (`fs.existsSync && fs.statSync().isFile()`), trimmed `DOTENV_CONFIG_PATH` first (ignoring whitespace-only values so standard `server/.env` -> `cwd/.env` resolution runs), failed closed with exit `1` when a non-empty explicit `DOTENV_CONFIG_PATH` does not reference a readable file, and placed `loadServerEnvironment()` inside the startup error boundary with `override: false` and zero secret output.

---

## 2. Files Changed & Created in Phase 2.2.1

### Modified
1. [server/src/modules/abdm/abha.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.controller.js)
2. [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js)
3. [server/src/modules/abdm/abdm.callbacks.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js)
4. [server/src/modules/abdm/abha.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.routes.js)
5. [server/src/models/abdmOtpQuota.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmOtpQuota.model.js)
6. [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js)
7. [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js)
8. [client/src/utils/abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js)
9. [client/src/pages/patient/UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx)
10. [client/src/pages/patient/ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx)

### Created
11. [server/test/test_abdm_m1_phase2_2_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_2_1.js) — 8-case isolated verification suite covering Fixes 1–6 and HMS regression paths.
12. [docs/ABDM_M1/PHASE_2_2_1_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_2_1_IMPLEMENTATION_REPORT.md) *(This report)*

---

## 3. Verification, Regression & Build Results

All isolated suites, syntax checks, ESLint checks, and client build were executed **after the final code & test edit**:

### Syntax & Frontend Build Checks
* `node --check` passed on all 8 touched backend/test JS files (`server.js`, `rateLimiter.js`, `abdmOtpQuota.model.js`, `abdm.callbacks.js`, `abha.controller.js`, `abha.routes.js`, `abha.service.js`, `test_abdm_m1_phase2_2_1.js`) + dynamic ESM import check of `client/src/utils/abdmAccess.js`.
* Frontend production Vite build (`npm run build` in `client/`): **PASSED** (`1385 modules transformed`, exit code `0`).
* ESLint (`npx eslint src/utils/abdmAccess.js` in `client/`): **PASSED** (`0` issues, exit code `0`).

### Automated Isolated Test Suites (**49 / 49 Passing**)
1. `node server/test/test_abdm_m1_phase2_2_1.js` -> **8 passed, 0 failed (Total: 8)**
   * `PASS [Syntax]` All Phase 2.2.1 touched backend files and shared frontend helper parse cleanly
   * `PASS [Fix 1]` Platform superadmin & centraladmin keys match verify reset; hospital admin ignores spoofed headers & stays tenant-isolated
   * `PASS [Fix 2]` Complete 34+ role (40-row matrix) frontend/backend RBAC parity matrix (via `verifyToken` + direct controller fail-closed check + profile gating)
   * `PASS [Fix 3]` All 7 ABDM limiters use shared store both when configured BEFORE import and when registered AFTER import (no MemoryStore, no duplicates)
   * `PASS [Fix 4]` Valid and invalid store adapters validated in `validateExternalStoreConfiguration()` & `buildAbdmStore()` with zero extra instantiations
   * `PASS [Fix 5]` `AbdmOtpQuota` sliding `expiresAt` exceeds active window + 30m lock, refreshes on window reuse, survives late lockout, and keeps concurrency atomic
   * `PASS [Fix 6]` `server.js` dotenv handles whitespace, directory, missing explicit file, valid custom file & unset path cleanly with `override:false`
   * `PASS [Regression]` HMS registration, Non-ABDM OTP, Patient/Consent routes, Tenant isolation & Role permissions remain intact
2. `node server/test/test_abdm_m1_phase2_2.js` -> **8 passed, 0 failed (Total: 8)**
3. `node server/test/test_abdm_m1_phase2_1_1.js` -> **11 passed, 0 failed (Total: 11)**
4. `node server/test/test_abdm_m1_phase2_1.js` -> **9 PASSED, 0 FAILED (Total: 9)**
5. `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED (Total: 13)**

*(Skipped / Environment Blocked: Live MongoDB Atlas connections & `migrate-abdm-unique-indexes.js --apply`, live Redis cluster adapters, and live ABDM Sandbox API/JWKS roundtrips remain unexecuted in this offline isolated verification pass.)*

---

## 4. Remaining Pre-Existing Blockers (Unchanged Outside Phase 2.2.1 Scope)

1. **Configuration (`SEC-01`):** `ABDM_JWKS_URL` and `ABDM_CALLBACK_PUBLIC_KEY` remain absent in local `server/.env` while `ABDM_ALLOW_UNSIGNED_CALLBACKS=false`.
2. **Database (`SEC-03`):** Legacy non-unique `{ sparse: true }` compound ABDM indexes remain declared in `user.model.js:167-168` awaiting authorized execution of `migrate-abdm-unique-indexes.js --apply`; `tenantModels.js:userSchema` legacy schema mismatches remain deferred.
3. **Infrastructure / External:** Live Redis shared store adapter and HTTPS reverse-proxy ingress to `ABDM_BRIDGE_URL` remain unverified externally.
4. **Future Phase Scope (Phase 3+):** Scan & Share `POST /api/v3/hip/patient/share` `200` ACK + handler (`SEC-08`), pre-registration `sessionId` endpoints + `X-token`/`R-token` flows (`SEC-04`), Consent v1.4 runtime routes/UI, and `AbdmSection.jsx` + `api.js` Resend OTP controls.

---

## 5. Safety & Change-Control Confirmation

Confirmed via `git status --short` and `git diff --stat`:
* **`.env` / Secrets:** `server/.env` and `client/.env` untouched; zero secret values printed or committed.
* **Production DB / Migrations:** Not connected; no index migration or `--apply` executed.
* **12 Pre-Existing LMS/AI Files:** Untouched (`client/src/pages/doctors/AIAssistant.{css,jsx}`, `client/src/pages/lab/{LabBenchDashboard.{css,jsx},LabResultEntry.css,LabResultModal.jsx,LabVerificationDashboard.jsx}`, `client/src/utils/api.js`, `server/src/models/report.model.js`, `server/src/routes/{patient,report}.routes.js`, `server/src/utils/pdfReportGenerator.js`).
* **Deployment / Git / Phase 3:** Zero deployments, commits, pushes, resets, or Phase 3 work performed.
