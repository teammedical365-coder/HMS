# Medical365 HMS â€” ABDM M1 Consolidated Regression Audit Report

**Audit Date & Execution Window:** `2026-12-05T12:26:21+05:30` to `2026-12-05T12:27:46+05:30` (IST, `+05:30`)
**Role:** Senior QA Automation Engineer
**Execution Mode:** Strictly isolated offline verification (`NODE_ENV=test`, `ABDM_BLOCK_OUTBOUND` unset -> local outbound guard active by default; mocked Mongoose models/in-memory stores; loopback `127.0.0.1` Express test servers only)

---

## 1. Executive Summary

All **8** isolated ABDM Milestone 1 test suites executed sequentially with **0 failures** (**63 passed, 0 failed, 0 skipped** inside the 8 suites; all 8 exited `0`). Both the **SEC-06** regression (`resendLinkOtp` `ReferenceError` -> HTTP `500` fix) and the **local ABDM outbound safety guard** (`LOCAL_ABDM_OUTBOUND_BLOCKED`, HTTP `503`) passed completely with **zero external ABDM HTTP/HTTPS/Axios calls**.

- No production `.env` files (`server/.env`, `client/.env`) or NHA workbook (`abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx`) were modified.
- Normal ports `3000` (`PID 10360`) and `5173` (`PID 15576`) remained untouched; no test backend (`:3001`), test frontend (`:5174`), or isolated MongoDB (`:27018`) was started or modified.
- **3** legacy/integration test files in `server/test/` (`test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, `test_abdm_m1_suite.js`) were **deliberately not executed** because they load `server/.env` and invoke `connectDB()` against Atlas/configured primary DB; they are reported transparently as **Unexecuted** (never counted as PASS).

---

## 2. Exact Test Commands & Environment

Working directory: `D:\Medical365 Project\HMS\server`

```powershell
$env:NODE_ENV = "test"
Remove-Item Env:ABDM_BLOCK_OUTBOUND -ErrorAction SilentlyContinue

node test/test_abdm_outbound_guard.js
node test/test_abdm_m1_phase1_fixes.js
node test/test_abdm_m1_phase2.js
node test/test_abdm_m1_phase2_1.js
node test/test_abdm_m1_phase2_1_1.js
node test/test_abdm_m1_phase2_2.js
node test/test_abdm_m1_phase2_2_1.js
node test/test_abdm_m1_phase4.js
```

---

## 3. Suite-Wise Regression Results

| # | Suite File | Passed | Failed | Skipped | Duration | Exit Code | Key Verified Scope |
|---|---|---:|---:|---:|---:|---:|---|
| 1 | `server/test/test_abdm_outbound_guard.js` | 4 | 0 | 0 | 4.50s | 0 | Local test default block (`NODE_ENV=test` / `hms_abdm_test`), prod unchanged, all 36 `AbdmClient` methods blocked with `0` HTTP/HTTPS/Axios calls, service & Express `503 LOCAL_ABDM_OUTBOUND_BLOCKED`, quota rollback, `all`/`false` overrides |
| 2 | `server/test/test_abdm_m1_phase1_fixes.js` | 4 | 0 | 0 | 3.08s | 0 | `CRT_ABHA_102` (PRIVATE v1.4 T&Cs, 5 declarations, confirmations), `CRT_ABHA_104` / `VRFY_ABHA_401` Aadhaar validation & masking, `VRFY_ABHA_301` mobile validation & `0` ABDM API calls on invalid input |
| 3 | `server/test/test_abdm_m1_phase2.js` | 13 | 0 | 0 | 8.37s | 0 | Syntax (10 files), Mongoose models, config fail-closed rules, RSA-OAEP SHA-1/SHA-256 against `127.0.0.1` stub, AES-256-GCM vault, Consent immutability, duplicate ABHA guards, migration dry-run, `MOBILE_OTP`, RBAC, rate limiters |
| 4 | `server/test/test_abdm_m1_phase2_1.js` | 9 | 0 | 0 | 12.62s | 0 | Syntax (17 files), Defect 1 multi-instance fail-closed & subprocess exit, Defect 2 persist-first token vault handling, Defect 3 index audit & query hooks, Defect 4 consent mutation block, Defect 5 OTP cooldown/lockout/concurrency/HTTP limiter |
| 5 | `server/test/test_abdm_m1_phase2_1_1.js` | 11 | 0 | 0 | 9.54s | 0 | Syntax, REG-01 zero startup store instantiation duplicates, REG-02 `409` on `FAILED` txn before quota reservation, PRE-01 `410` on `EXPIRED` txn, concurrent resend lock races |
| 6 | `server/test/test_abdm_m1_phase2_2.js` | 8 | 0 | 0 | 25.20s | 0 | Syntax, **SEC-06** full resend lifecycle (`startLink` + `resendLink` `200`, cooldown, `502`/`FAILED`/`EXPIRED` rollback, concurrency, flood limiter), **SEC-07** RBAC parity, Callback shared store, Dotenv loading, HMS regressions |
| 7 | `server/test/test_abdm_m1_phase2_2_1.js` | 8 | 0 | 0 | 18.55s | 0 | Syntax, Fix 1 superadmin/centraladmin & tenant isolation, Fix 2 34+ role RBAC matrix, Fix 3 pre/post-import shared stores, Fix 4 Store interface validation, Fix 5 `AbdmOtpQuota` sliding `expiresAt`, Fix 6 `server.js` dotenv edge cases, HMS regressions |
| 8 | `server/test/test_abdm_m1_phase4.js` | 6 | 0 | 0 | 2.57s | 0 | Identity mismatch & `MANUAL_REVIEW` engine, `AbhaService.persist` `409` conflict + redaction, `resolveManualReview` staff RBAC, read-only mapping audit, `finalizePreRegAbhaLink`, Scan & Share `clinicType` + phone collision routing |
| **Total** | **8 Executed Suites** | **63** | **0** | **0** | **84.43s** | **0** | **All 8 suites passed cleanly** |

---

## 4. Detailed Verification Findings

### 4.1 SEC-06 Verification (`resendLinkOtp`)
- **Result:** **PASS** (`test/test_abdm_m1_phase2_2.js`: `8 passed, 0 failed`, including both `SEC-06` cases).
- **Verified Behavior:**
  - `POST /api/abdm/abha/link/start` (`200`) followed by `POST /api/abdm/abha/link/resend` (`200`) succeeds in `test_abdm_m1_phase2_2.js` without throwing HTTP `500`.
  - Cooldown, simulated `502`, `FAILED` (`409`), and `EXPIRED` (`410`) resends do not burn OTP business quota; concurrent resend attempts allow strictly 1 per cooldown window; `abdmOtpResendFloodLimiter` blocks repeated failed spam after verify reset.
  - Note: Connected-DB consent enforcement (`403 CONSENT_WITHDRAWN`, `403 CONSENT_TENANT_MISMATCH`, `403 CONSENT_REQUIRED`) was verified earlier during SEC-06 implementation via isolated DB-ready stub; inside this 8-suite batch, `AbdmConsentAgreement.db.readyState` is disconnected (`0`), so `_assertConsentAuthorized` takes the offline non-DB return path (same as `startLink`).

### 4.2 Outbound Safety Guard & Zero External Calls Verification
- **Result:** **PASS** (`test/test_abdm_outbound_guard.js`: `4 PASSED, 0 FAILED`).
- **Proof of Zero External Network Traffic:**
  - `withExternalTransportTrap` wraps `http.request`, `http.get`, `https.request`, `https.get`, and `axios.defaults.adapter` and aborts immediately if any non-loopback target is attempted.
  - Under default local test mode (`NODE_ENV=test`, `ABDM_BLOCK_OUTBOUND` unset), all **36** `AbdmClient` methods (even with pre-seeded cached `token` and `cert`), `verifySignature()` remote JWKS fetch (`dev.abdm.gov.in`), `probeBridge()`, `registerBridgeUrl()`, service methods (`startAadhaarLogin`, `startCreate`, `initiatePreRegAbha`, `searchMobileAccounts`), and Express endpoints (`/api/abdm/abha/aadhaar-login/start`, `/api/abdm/bridge/probe`, `/v3/consent/hip/notify`) returned **HTTP `503`** with `LOCAL_ABDM_OUTBOUND_BLOCKED` and **`0` external HTTP/HTTPS/Axios calls**.
  - Blocked `startAadhaarLogin` did **not** trigger `notFoundFallback` (`accountExists: false`) and rolled back OTP quota slots with `0` `AbdmTxn` documents created.
  - Across the remaining 7 isolated suites, all `axios` requests target local ephemeral `127.0.0.1:<port>` test servers (`retry-get`, `no-retry-post`, `redirect-check`, Express route harnesses) with mocked `abdmClient` methods or loopback HTTP stubs.

### 4.3 Production & Protected File Integrity Audit
- **During This QA Audit Run:** Zero application source, test, `.env`, or workbook files were modified; only this report (`abdm-ft/ABDM_M1_CONSOLIDATED_REGRESSION_REPORT.md`) was written.
- **Protected `.env` & Official NHA Workbook Timestamps (Unmodified):**
  - `D:\Medical365 Project\HMS\server\.env` â€” `1885` bytes, `mtime=2026-12-03 16:17:41` (`git status` clean)
  - `D:\Medical365 Project\HMS\client\.env` â€” `101` bytes, `mtime=2026-09-18 10:31:03` (`git status` clean)
  - `D:\Medical365 Project\HMS\abdm-ft\M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx` â€” `53554` bytes, `mtime=2026-12-04 11:00:25`
  - `D:\Medical365 Project\HMS\abdm-ft\M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.before-abdm-run.xlsx` â€” `67187` bytes, `mtime=2026-11-19 15:42:45`
- **Prior M1 Context Note:** Earlier M1 implementation turns (prior to this QA regression run) modified ABDM module files in `server/src/modules/abdm/`, `client/src/`, `server/.env.abdm-test` (isolated test env only), and `server/.env.example`. Zero production `.env` files or non-ABDM runtime configs were changed.

### 4.4 Duplicate, Conditional, & Unexecuted Tests Audit
- **Skipped Tests Inside Executed Suites:** `0`.
  - Conditional `if (fs.existsSync(path.resolve(__dirname, '../.env')))` guards exist at `test_abdm_m1_phase2_2.js:904` and `test_abdm_m1_phase2_2_1.js:1058,1105`; all three evaluated `true` and executed (not skipped) because `server/.env` exists on disk.
- **Overlapping / Duplicate Coverage Across Suites:**
  - **Syntax checks:** Run repeatedly across `phase2` (10 files), `phase2_1` (17 files), `phase2_1_1`, `phase2_2`, and `phase2_2_1`.
  - **OTP resend lifecycle & limiters:** Covered across `phase2_1` (`Defect 5`), `phase2_1_1` (`REG-01`, `REG-02`, `PRE-01`, `Concurrency`), `phase2_2` (`SEC-06`), and `phase2_2_1` (`Fix 1`, `Fix 5`).
  - **RBAC & tenant isolation:** Covered across `phase2` (`RBAC & Tenant Isolation`), `phase2_2` (`SEC-07`), and `phase2_2_1` (`Fix 2`, `Regression`).
  - **Shared rate-limit store & `server.js` dotenv:** Covered in both `phase2_2` and `phase2_2_1`.
- **Unexecuted Test Files in `server/test/` (NOT Counted as PASS):**
  - `server/test/test_abdm_admin_endpoints.js` â€” Unexecuted (loads `server/.env` and calls `connectDB()` against configured Atlas/primary DB).
  - `server/test/test_abdm_bundle_integration.js` â€” Unexecuted (loads `server/.env` and calls `connectDB()` against configured Atlas/primary DB).
  - `server/test/test_abdm_m1_suite.js` â€” Unexecuted (loads `server/.env` and calls `connectDB()` against configured Atlas/primary DB).

---

## 5. Remaining Gaps

1. **Isolated Real-MongoDB UI Re-Verification With Outbound Guard Active:** Browser UI verification against `:3001` (`hms_abdm_test` on `127.0.0.1:27018`) + `:5174` needs a clean re-check under the new `LOCAL_ABDM_OUTBOUND_BLOCKED` guard so Playwright confirms clean `503` UI handling on valid-checksum submit attempts without reaching external Sandbox APIs.
2. **Real-MongoDB Consent + SEC-06 E2E:** In the 8 offline Jest/Node suites, Mongoose `AbdmConsentAgreement.db.readyState` is `0`; a real `hms_abdm_test` MongoDB run should verify live Mongo `AbdmConsentAgreement` -> `AbdmTxn.consentAgreementId` -> `resendLink` persistence end to end (using `ABDM_BLOCK_OUTBOUND=false` pointed only at a local loopback stub, or verifying live behavior with human Sandbox authorization later).
3. **Human-OTP M1 Test Cases (`26` Mandatory/Conditional Cases per `abdm-ft/meta.json`):** Offline unit tests cannot complete live UIDAI/ABDM OTP flows, ABHA creation (`CRT_ABHA_101`..`112`), ABHA verification (`VRFY_ABHA_*`), or profile updates without real Sandbox OTPs or a faithful local mock gateway.
4. **Scan & Share External Blockers (`SHARE_PATIENT_PROFILE_701` / `SHARE_PATIENT_PROFILE_702` per `abdm-ft/results-ui.json`):** Sandbox client `SBXID_087160` still requires approved Gateway Bridge URL configuration, registered HIP ID / HFR facility mapping, and physical ABDM Sandbox PHR App scanning by a human tester.
5. **Pre-existing Unexecuted DB-Bound Suites (`test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, `test_abdm_m1_suite.js`):** Currently hardcoded to load `server/.env`; cannot be run safely against an isolated test DB unless executed with explicit isolated test env overrides in a dedicated DB-test stage.

---

## 6. Recommended Next Steps for UI & Official NHA Functional Testing

1. **Safe Isolated UI + Real-MongoDB Check (`127.0.0.1:27018` / `:3001` / `:5174`):**
   - Start isolated MongoDB (`127.0.0.1:27018`, `hms_abdm_test`) and isolated backend (`DOTENV_CONFIG_PATH=.env.abdm-test`, where `ABDM_BLOCK_OUTBOUND=true` and `NODE_ENV=test`) + frontend (`:5174`).
   - Re-verify `CRT_ABHA_102`, `CRT_ABHA_104`, `VRFY_ABHA_301`, and `VRFY_ABHA_401` in Chromium, confirming zero outbound ABDM Sandbox calls leave `:3001` even on valid-format inputs (expected clean UI display of `503 LOCAL_ABDM_OUTBOUND_BLOCKED`), then shut down `:27018`/`:3001`/`:5174` and inspect `hms_abdm_test` collections to confirm clean rollback.
2. **Pre-Live Sandbox Stage (Explicit Authorization Required):**
   - Configure public HTTPS backend bridge URL (`ABDM_BRIDGE_URL`, avoiding `webhook.site` or marketing hosts) in the NHA Sandbox portal and register facility HIP service ID on `SBXID_087160`.
   - Only when performing approved live NHA Sandbox FT with a human tester holding real Sandbox test Aadhaar/ABHA credentials and the Sandbox PHR app, run in an approved sandbox environment with explicit `ABDM_BLOCK_OUTBOUND=false` (never in unit-test automation) to execute the 26 human-OTP cases and `SHARE_PATIENT_PROFILE_701/702`.
3. **Official Workbook Sign-Off:**
   - Update `abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx` only from verified UI + live NHA Sandbox FT evidence and screenshots (never mark workbook rows `PASS` from mocked unit suites alone).
