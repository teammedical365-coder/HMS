# Medical365 HMS — ABDM HIE-CM v3 M1 Phase 2.1.1 Correction Report

**Date:** 2026-12-02
**Branch:** `main`
**Scope:** Strictly targeted fixes for ONLY the three confirmed issues in [POST_PHASE_2_1_REGRESSION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/POST_PHASE_2_1_REGRESSION_REPORT.md): `REG-01`, `REG-02`, and `PRE-01`. Phase 3 was **not** started.

---

## 1. Executive Summary

All three confirmed Phase 2.1.1 issues (`REG-01`, `REG-02`, `PRE-01`) have been fixed cleanly without modifying any of the 12 pre-existing LMS/AI files, `.env` files, unrelated HMS modules, or live MongoDB Atlas data.
All three isolated ABDM test suites now pass (`33 / 33` total assertions/cases across Phase 2, Phase 2.1, and Phase 2.1.1 suites).

---

## 2. Root Causes & Targeted Fixes

### 2.1 `REG-01` — Duplicate Startup Rate-Limit Store Instantiation & Redundant Boot Check

- **Root Cause:**
  1. `validateAbdmRateLimiterConfig()` in `server/src/middleware/rateLimiter.js` previously validated an external shared rate-limit store by calling `buildAbdmStore('abdm_startup_check')`, instantiating an unnecessary throwaway store client/instance on boot in addition to the 5 live limiter stores.
  2. `server/server.js` invoked `abdm.config.validateSecurityStartup()` (which already executes `validateAbdmRateLimiterConfig()`) and then unconditionally called `validateAbdmRateLimiterConfig()` a second time during boot.
- **Fix Applied:**
  - `server/src/middleware/rateLimiter.js` (`lines 201-267`): Added `validateExternalStoreConfiguration(modPath)` and replaced `buildAbdmStore('abdm_startup_check')` inside `validateAbdmRateLimiterConfig()`. It validates either an in-process factory (`setAbdmRateLimitStoreFactory`) or resolves and loads the configured `ABDM_RATE_LIMIT_STORE_MODULE`, confirming it exports a factory function or `{ createStore }` function while redacting credentialed URLs via `sanitizeErrorText` on errors—without instantiating any store object.
  - `server/server.js` (`lines 20-32`): Guarded the explicit `validateAbdmRateLimiterConfig()` call behind `if (!abdmSecurity || !abdmSecurity.rateLimiter || abdmSecurity.rateLimiter.ok !== true)` so `server.js` validates rate-limit configuration once when `validateSecurityStartup()` succeeds, while still failing closed before `require('./src/app')` and `server.listen()` if startup validation flags an error.
- **Preserved Guarantees:** Multi-instance production deployments (`ABDM_MULTI_INSTANCE=true`, `WEB_CONCURRENCY > 1`, `NODE_APP_INSTANCE`) still fail closed before binding ports if no shared store is configured or if the external module fails to load/export a valid factory.

---

### 2.2 `REG-02` — Reject OTP Resends for `FAILED` Transactions Before Quota & Atomically

- **Root Cause:** `assertAndTrackResend()` in `server/src/modules/abdm/abha.service.js` checked cooldown/expiry and reserved an OTP send quota slot via `_acquireOtpSendSlot()` before excluding `FAILED` transactions from both pre-check and the atomic `AbdmTxn.findOneAndUpdate` filter, allowing `FAILED` transaction resends to burn OTP resend quota or emit `409`/`429` inconsistently under races.
- **Fix Applied:**
  - `server/src/modules/abdm/abha.service.js` (`lines 494-649`):
    1. Added early pre-check before `_acquireOtpSendSlot()`: rejects `existing.status === 'FAILED'` immediately with HTTP `409` (`'Previous verification attempt failed for this transaction. Please request a new OTP.'`), leaving OTP quota untouched.
    2. Added `'FAILED'` to `AbdmTxn.findOneAndUpdate` `status: { $nin: ['VERIFIED', 'CONSUMED', 'LOCKED', 'FAILED', 'EXPIRED'] }`.
    3. When `atomicUpdated` is `null`, immediately calls `_rollbackOtpSendSlot(reservation)` and re-reads the latest `AbdmTxn` document so concurrent transitions to `FAILED` return `409` cleanly with zero quota leak.
    4. Added synchronous re-verification of `existing.status === 'FAILED'` (with `_rollbackOtpSendSlot(reservation)`) immediately prior to mutating the transaction document in non-DB mock/standalone mode.

---

### 2.3 `PRE-01` — Reject `EXPIRED` & Past-`expiresAt` Transactions Before Quota & Atomically

- **Root Cause:** `assertAndTrackResend()` did not enforce `status === 'EXPIRED'` or `expiresAt <= now` prior to `_acquireOtpSendSlot()` and did not include `'EXPIRED'` and `$or: [{ expiresAt: null }, { expiresAt: { $gt: txNow } }]` in the atomic MongoDB `AbdmTxn.findOneAndUpdate` filter.
- **Fix Applied:**
  - `server/src/modules/abdm/abha.service.js` (`lines 494-649`):
    1. Added early pre-check before `_acquireOtpSendSlot()`: if `existing.status === 'EXPIRED'` or `existing.expiresAt && new Date(existing.expiresAt) <= now`, marks `existing.status = 'EXPIRED'` (persisting via `AbdmTxn.updateOne` or `existing.save`) and rejects with HTTP `410` (`'ABDM transaction expired. Please start again.'`) without consuming OTP quota.
    2. Excluded `'EXPIRED'` in `AbdmTxn.findOneAndUpdate` `status.$nin` and added `{ $or: [{ expiresAt: null }, { expiresAt: { $gt: txNow } }] }` using a fresh `txNow = new Date()`.
    3. On atomic miss (`!atomicUpdated`), calls `_rollbackOtpSendSlot(reservation)` and re-inspects latest transaction state: if `EXPIRED` or `expiresAt <= txNow`, persists `status = 'EXPIRED'` if needed and throws `410`.
    4. Added synchronous `EXPIRED` / `expiresAt <= memNow` check with `_rollbackOtpSendSlot(reservation)` prior to mutating in non-DB mock/standalone mode.

---

## 3. Files Modified & Created in Phase 2.1.1

### Source Files Modified
1. [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js) — Replaced throwaway `buildAbdmStore('abdm_startup_check')` validation with non-instantiating `validateExternalStoreConfiguration(modPath)`.
2. [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js) — Guarded secondary `validateAbdmRateLimiterConfig()` call so startup validation executes once cleanly while preserving fail-closed boot enforcement.
3. [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js) — Added `FAILED` (`409`) and `EXPIRED`/past-`expiresAt` (`410`) pre-checks, atomic MongoDB filter exclusions, race rollbacks, and standalone re-checks inside `assertAndTrackResend()`.

### Tests & Documentation Created / Updated
4. [server/test/test_abdm_m1_phase2_1_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_1_1.js) — New 11-case isolated regression & concurrency suite covering `REG-01`, `REG-02`, `PRE-01`, and concurrency guarantees.
5. [docs/ABDM_M1/IMPLEMENTATION-LOG.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/IMPLEMENTATION-LOG.md) — Appended Entry 4 for Phase 2.1.1.
6. [docs/ABDM_M1/SECURITY-REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/SECURITY-REVIEW.md) — Appended Phase 2.1.1 security remediation summary & verification boundaries.
7. [docs/ABDM_M1/PHASE_2_1_1_CORRECTION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_1_1_CORRECTION_REPORT.md) — This report.

---

## 4. Verification & Test Evidence

### Syntax & Static Checks
- `node --check` passed on:
  - `server/server.js`
  - `server/src/middleware/rateLimiter.js`
  - `server/src/modules/abdm/abdm.config.js`
  - `server/src/modules/abdm/abha.service.js`
  - `server/test/test_abdm_m1_phase2_1_1.js`
  - Plus all 17 files checked inside `test_abdm_m1_phase2_1.js` and 10 files checked inside `test_abdm_m1_phase2.js`.

### Automated Isolated Test Suites (All Passed After Final Code Edits)
1. **Focused Phase 2.1.1 Suite (`node server/test/test_abdm_m1_phase2_1_1.js`):** **11 passed, 0 failed**
   - `PASS [Syntax]` Modified files and test suite syntax
   - `PASS [REG-01]` Startup validation instantiates 0 stores via factory and 0 throwaway `abdm_startup_check` stores
   - `PASS [REG-01]` Fresh module load + `validateSecurityStartup()` creates strictly the 5 live limiter stores and never duplicates
   - `PASS [REG-01]` `server.js` runs `validateSecurityStartup()` + single `validateAbdmRateLimiterConfig()` (telemetry count = `1`) and reaches server setup
   - `PASS [REG-01]` Invalid export module, credentialed load error redaction, subprocess fail-closed boot without shared store, local startup pass, and live `abdmOtpResendLimiter` invocation
   - `PASS [REG-02]` `FAILED` transaction resend rejects `409` before quota reservation (quota remains `1`)
   - `PASS [REG-02]` Mocked MongoDB (`readyState === 1`) `AbdmTxn.findOneAndUpdate` filter includes `'FAILED'` in `$nin`, and concurrent `FAILED` transition rolls back quota (`rollbackCalled === 1`) and rejects `409`
   - `PASS [PRE-01]` `EXPIRED` and past-`expiresAt` transactions reject `410` before quota reservation and persist `status = 'EXPIRED'`
   - `PASS [PRE-01]` Mocked MongoDB (`readyState === 1`) `AbdmTxn.findOneAndUpdate` filter excludes `'EXPIRED'` and enforces `{ expiresAt: null }` OR `{ expiresAt: { $gt: txNow } }`, rolling back quota and persisting `EXPIRED` on expiry race
   - `PASS [Concurrency]` Concurrent active bursts allow strictly 1 per window and enforce max 2 resends / 3 sends total
   - `PASS [Concurrency]` Concurrent resends on `FAILED` (`409`) and `EXPIRED` (`410`) reject 100% with 0 quota increment
2. **Phase 2.1 Regression Suite (`node server/test/test_abdm_m1_phase2_1.js`):** **9 PASSED, 0 FAILED**
3. **Phase 2 Suite (`node server/test/test_abdm_m1_phase2.js`):** **13 PASSED, 0 FAILED**

---

## 5. Safety & Preservation Verification

Verified via `git status --short` and `git diff --stat`:
- **12 pre-existing LMS/AI files remain untouched:** `client/src/pages/doctors/AIAssistant.{css,jsx}`, `client/src/pages/lab/LabBenchDashboard.{css,jsx}`, `client/src/pages/lab/LabResultEntry.css`, `client/src/pages/lab/LabResultModal.jsx`, `client/src/pages/lab/LabVerificationDashboard.jsx`, `client/src/utils/api.js`, `server/src/models/report.model.js`, `server/src/routes/{patient,report}.routes.js`, `server/src/utils/pdfReportGenerator.js`.
- **No `.env` or secret files modified.**
- **No `git reset`, `git checkout`, `git clean`, commit, or push performed.**
- **Phase 3 was NOT started.**

---

## 6. Verification Boundaries & Remaining Unverified Environments

| Area | Verification Status | Details |
| :--- | :--- | :--- |
| `REG-01`, `REG-02`, `PRE-01` logic & concurrency | **Locally Verified** | In-process Node tests + isolated child processes (`test_abdm_m1_phase2_1_1.js`, `test_abdm_m1_phase2_1.js`, `test_abdm_m1_phase2.js`) |
| MongoDB atomic filters & quota rollback paths | **Verified via Mocked DB (`readyState === 1`)** | Verified exact filter shapes and race rollback logic using Mongoose model stubs without connecting to Atlas |
| Live MongoDB Atlas cluster & `migrate-abdm-unique-indexes.js --apply` | **Not Verified (Environment Blocked / Prohibited)** | Live database connections and writes remain out of scope for this patch |
| Live Redis/shared external store adapter under multi-worker PM2/cluster | **Not Verified** | Tested with temporary CommonJS shared store modules, not a live Redis server |
| Live ABDM HIE-CM v3 Sandbox APIs & signed webhook callbacks | **Not Verified** | No outbound ABDM Sandbox calls made from local workspace |
