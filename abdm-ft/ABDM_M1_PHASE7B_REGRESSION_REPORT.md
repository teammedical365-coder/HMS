# Medical365 HMS — ABDM M1 Phase 7B Comprehensive Regression Report

**Report Date:** 2026-12-08
**Baseline:** Completed Phase 7A remediation ([`ABDM_M1_PHASE7A_REMEDIATION_REPORT.md`](file:///d:/Medical365%20Project/HMS/abdm-ft/ABDM_M1_PHASE7A_REMEDIATION_REPORT.md))
**Execution Mode:** Strictly isolated offline verification (`NODE_ENV=test`, `MONGODB_URL` unset, `ABDM_BLOCK_OUTBOUND` unset -> outbound guard active by default, `http.request`/`https.request` trap active, mocked Mongoose models / in-memory state, and `127.0.0.1:0` loopback Express servers only).
**Safety Compliance:** Zero live ABDM Sandbox/Gateway API calls; zero writes to primary/Atlas MongoDB; zero changes to `server/.env`, `client/.env`, `server/.env.abdm-test`, or `abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx`; port `3000` (`PID 17892`) untouched; zero PM2/Nginx/Docker/git operations; zero secrets/OTPs/tokens exposed.

---

## 1. Executive Test Summary & Exact Counts

| Verification Group | Passed | Failed | Blocked | Not Tested / Unexecuted | Notes |
|---|---:|---:|---:|---:|---|
| New Phase 7B Suite ([`test_abdm_m1_phase7b.js`](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase7b.js)) | 15 | 0 | 0 | 0 | Executed post-Phase 7A fixes (`15/15 PASS`, `0` external HTTP calls) |
| Phase 7A Targeted Suite ([`test_abdm_m1_phase7a.js`](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase7a.js)) | 10 | 0 | 0 | 0 | Executed in batch (`10/10 PASS`) |
| Existing Isolated ABDM Suites (`8` suites) | 63 | 0* | 0 | 0 | `7/8` passed in full batch; `test_abdm_m1_phase2_1_1.js` hit a `10000ms` subprocess timeout on 1 cold-boot test in batch (`10/11`, `REG-01`) and **passed `11/11` (exit `0`)** on immediate standalone re-run |
| **Total Isolated Automated Cases (`10` suites)** | **88** | **0** *(after `phase2_1_1` standalone pass)* | **0** | **0** | All 10 suites pass individually; sequential batch had `1` Windows cold-boot timing failure (`phase2_1_1` line 336 `timeout: 10000`) before standalone pass |
| Client ABDM ESLint (`abdmValidation.js`, `abdmApi.js`, `components/abdm/*.jsx`) | 1 *(check)* | 0 | 0 | — | Exit `0`, `0` errors / `0` warnings (`ESLINT_ABDM_ALL=0`) |
| Vite Client Production Build (`vite build`) | 1 *(build)* | 0 | 0 | — | Transformed `1392` modules, exit `0`, temporary `scratch_p7b_build` cleaned up |
| Live External Sandbox / PHR App / Live Browser DOM Cases | 0 | 0 | **4** | **2** | **Never marked PASS:** blocked by offline/safety rules (no real Gateway/Sandbox calls, no live browser OTP run) + `3` DB-dependent integration scripts unexecuted by design |

> **Honest Accounting Note:** During the single-script sequential loop (`task-28072`), `test_abdm_m1_phase2_1_1.js` exited `1` because one child-process cold-boot test (`server/test/test_abdm_m1_phase2_1_1.js:336`, `timeout: 10000`) returned `null` (timed out at 10s under Windows module-load latency). Immediate standalone execution of `node test/test_abdm_m1_phase2_1_1.js` (`task-28079`) passed `11 passed, 0 failed` (`exit 0`). Both batch and standalone outcomes are reported transparently.

---

## 2. Detailed Regression Test Matrix (`Phase 7B` + Consolidated + Live Gateways)

### 2.1 Phase 7B ABHA Workflow Regression Cases (`P7B-ABHA-*`)

| Test Case ID | Test Description | Expected Result | Actual Result | Status | Evidence / Notes |
|---|---|---|---|---|---|
| `P7B-ABHA-01` | Aadhaar OTP create workflow (`startCreate` invalid input refusal -> `ACTIVE` txn -> 4x wrong OTP + 5th lockout -> expired txn `410` -> valid `verifyCreate` persisting `User.abdm` & AES-256-GCM X/R/T tokens) | Invalid `<12` Aadhaar fails `400` with zero quota/client calls; 5 wrong OTPs lock txn (`429`); expired txn fails `410`; valid OTP links ABHA & archives encrypted tokens (`tokensArchived: true`) | Matched expected behavior across all stages (`startCreate`, `400`, `429`, `410`, `verifyCreate`, `encryptedXToken` set) | **PASS** | `server/test/test_abdm_m1_phase7b.js` |
| `P7B-ABHA-02` | Mobile search & recovery (`searchMobileAccounts` invalid mobile refusal, empty search + `VRFY_ABHA_303` wording verification, masked multi-account list, `startFindMobileOtp` index check) | Invalid `<10` mobile rejects `400`; empty result sets `found: false` and aligns with exact `"ABHA details not found..."` copy + `Create ABHA` action; multi-account search masks ABHA numbers & requires account index | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase7a.js` (`F5-01`) |
| `P7B-ABHA-03` | Existing ABHA lookup & unlink (`ABDM-1114` Aadhaar no-ABHA redirect, cross-patient `409` duplicate ABHA block, `unlinkAbha` state reset, tenant `lookupPatientByAbha`) | `ABDM-1114` returns `accountExists: false` without failing; linking already-mapped ABHA to Patient B rejects `409`; `unlinkAbha` sets `isVerified: false`, `abhaNumber: null`; lookup respects `hospitalId` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js` |
| `P7B-ABHA-04` | ABHA address NHA policy validation & duplicate handling (`validateAbhaAddressPolicy` boundaries `8–18` chars, max `1` `.` / `1` `_`, no edge special chars + `createCustomAbhaAddress` `409 ABHA_ADDRESS_ALREADY_EXISTS`) | Valid boundary handles pass; `<8`, `>18`, `>1` dot/underscore, leading/trailing `.`/`_` fail on client and backend; upstream `ABDM-1040` maps cleanly to `409` `'ABHA address already exists.'` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase7a.js` (`F4-01`, `F4-02`) |
| `P7B-ABHA-05` | Pre-Reg verified demographic auto-fill, read-only locking, mismatch hold (`MANUAL_REVIEW`), & `Clear ABHA` unlock (`initiatePreRegAbha` -> `verifyPreRegAbha` -> `getAbdmLockedFields`) | Matched verification returns `allowAutoLink: true` and locks verified `firstName`, `lastName`, `dob`, `age`, `gender`; mismatch returns `allowAutoLink: false` keeping fields unlocked until applied; `null` clear unlocks all fields | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase7a.js` (`F2-01`, `F2-02`) |

### 2.2 Security, Consent & Privacy Regression Cases (`P7B-SEC-*`)

| Test Case ID | Test Description | Expected Result | Actual Result | Status | Evidence / Notes |
|---|---|---|---|---|---|
| `P7B-SEC-01` | Consent v1.4 enforcement (`recordConsent` alt-document block, `consentVersion: '1.4'`, `_assertConsentAuthorized` `403 CONSENT_REQUIRED` when missing) | Checking alternate-document box fails `400`; valid PRIVATE consent persists `consentVersion: '1.4'`; OTP initiation without active consent rejects `403 CONSENT_REQUIRED` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase1_fixes.js`, `test_abdm_m1_phase2.js` |
| `P7B-SEC-02` | OTP resend 60s cooldown, max 2 resends lockout (30m), attempt cap & duplicate `VERIFIED` txn replay prevention | Resend within `<60s` rejects `429`; 3rd resend rejects `429 Maximum...`; replay claim on `VERIFIED` txn rejects `409` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase2_1.js`, `test_abdm_m1_phase2_1_1.js`, `test_abdm_m1_phase2_2.js` |
| `P7B-SEC-03` | Callback JWT/SPKI verification, replay timestamp drift (`>15m` -> `400`), tampered JWT (`401`), `/api/hiecm/patient-share/v3/share` (`200 ACK` + `11000` idempotent duplicate ACK) & non-ABDM route isolation (`/api/auth/login`) | Signed `/api/hiecm/patient-share/v3/share` returns `200 ACK`; duplicate `REQUEST-ID` returns `{ duplicate: true }` without reprocessing; wrong signature rejects `401`; stale timestamp rejects `400`; `/api/auth/login` unaffected | Matched expected behavior *(and `F1-02` confirms prod fail-closed `503` even when `ABDM_ALLOW_UNSIGNED_CALLBACKS='true'`)* | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase7a.js` (`F1-01`, `F1-02`) |
| `P7B-SEC-04` | Sensitive value redaction across logs (`console.log/warn/error`) and `AbdmTxn.toJSON()` | Sentinel Aadhaar (`999988887777`), OTP (`654321`), `X-token`, and `R-token` never appear in console logs or serialized `AbdmTxn` JSON | Zero sensitive sentinel strings leaked | **PASS** | `test_abdm_m1_phase7b.js` |

### 2.3 Scan & Share & HIP Callbacks Regression Cases (`P7B-SNS-*`)

| Test Case ID | Test Description | Expected Result | Actual Result | Status | Evidence / Notes |
|---|---|---|---|---|---|
| `P7B-SNS-01` | Scan & Share revisit idempotency, active counter deduplication & changed ABHA address update on returning UHID | Same counter within active window returns `duplicateCounterScanPrevented: true` with existing token `'405'`; different counter (`OPD-COUNTER-2`) updates `abdm.abhaAddress` on existing UHID with `autoCreatedPatient: false` and sends `SUCCESS` ACK | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase4.js` |
| `P7B-SNS-02` | Scan & Share failure handling (missing ABHA payload -> `FAILED` + `FAILURE` on-share ACK) & unknown `hipId` (`UNHANDLED`) | Unknown `hipId` marks inbox `UNHANDLED` (`Unknown HIP ID`); missing ABHA marks queue `FAILED` and sends `FAILURE` acknowledgement | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase7a.js` (`F1-03`) |
| `P7B-SNS-03` | Core HIP callbacks (`onConsentNotify`, `onHealthInfoRequest` with `dataPushEnabled=false`, `onAbhaDeactivate`) & hospital tenant isolation | `onConsentNotify` upserts grant scoped to `hospital._id`; `onHealthInfoRequest` returns `REJECTED_DATAPUSH_DISABLED` with `NOT_ENABLED`; `onAbhaDeactivate` queries strictly by `hospital._id` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js` |

### 2.4 Existing Medical365 HMS Workflows Regression Cases (`P7B-HMS-*`)

| Test Case ID | Test Description | Expected Result | Actual Result | Status | Evidence / Notes |
|---|---|---|---|---|---|
| `P7B-HMS-01` | Non-blocking OPD / Walk-in registration (`/api/reception/register`) & Clinic patient registration (`/api/clinic/patients`) without ABHA, plus hospital vs clinic model separation (`User` vs `ClinicPatient`) | Both registrations return `201` without `abdmPreRegSessionId`; Hospital generates `SUN-M365-001` (`User`), Clinic generates `SUN-001` (`ClinicPatient`) isolated by `clinicId` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase2_2.js` |
| `P7B-HMS-02` | IPD admission (`POST /api/admissions`) & discharge (`PUT /api/admissions/:id/discharge`) with bed locking/release & non-overlapping stay billing | Admission locks bed `'OCCUPIED'` (`201`); discharge earlier than admission rejects `400`; valid discharge releases bed `'AVAILABLE'`, sets `'Discharged'`, and computes positive `totalAmount` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js` |
| `P7B-HMS-03` | Appointments (`POST /api/appointments/create`), Doctor OPD summary report (`/api/doctor/reports/opd-summary`), Reports retrieval (`/api/reports/patient/:patientId`), & Patient history validation (`GET /api/patients/:id/full-history`) | Past date rejects `400`; future slot returns `201`; merged patient reports return `200`; Doctor OPD summary returns `200` metrics; malformed history ID rejects `400` | Matched expected behavior | **PASS** | `test_abdm_m1_phase7b.js`, `test_abdm_m1_phase2_2_1.js` |

### 2.5 Consolidated Automated Suite Pass/Fail Verification (`10` Isolated Suites)

Executed in `D:\Medical365 Project\HMS\server` with `NODE_ENV=test` and `ABDM_BLOCK_OUTBOUND` unset (`task-28072` batch + `task-28079` standalone re-run):

| # | Suite File | Batch Run (`task-28072`) | Re-Run (`task-28079`) | Final Status | Scope Verified |
|---|---|---|---|---|---|
| 1 | `test/test_abdm_outbound_guard.js` | `4 passed, 0 failed` (exit `0`) | — | **PASS** | Local outbound guard defaults, all 36 `AbdmClient` methods blocked cleanly, `0` external calls |
| 2 | `test/test_abdm_m1_phase1_fixes.js` | `4 passed, 0 failed` (exit `0`) | — | **PASS** | Consent v1.4 PRIVATE schema, Aadhaar/mobile client+server rejections |
| 3 | `test/test_abdm_m1_phase2.js` | `13 passed, 0 failed` (exit `0`) | — | **PASS** | RSA-OAEP crypto, AES-256-GCM vault, unique indexes, `MOBILE_OTP`, RBAC, rate limiters |
| 4 | `test/test_abdm_m1_phase2_1.js` | `9 passed, 0 failed` (exit `0`) | — | **PASS** | Multi-instance rate-limiter fail-closed, persist-first vault, query hooks, resend caps |
| 5 | `test/test_abdm_m1_phase2_1_1.js` | `10 passed, 1 failed` (`REG-01` `spawnSync` `10000ms` timeout returning `null` on Windows cold boot) | `11 passed, 0 failed` (exit `0`) | **PASS** *(timing-sensitive subprocess in batch)* | Startup store deduplication, `FAILED`/`EXPIRED` TXN rejections, concurrent resend locks |
| 6 | `test/test_abdm_m1_phase2_2.js` | `8 passed, 0 failed` (exit `0`) | — | **PASS** | `SEC-06` (`resendLinkOtp`), `SEC-07` RBAC parity, callback shared store, dotenv loading |
| 7 | `test/test_abdm_m1_phase2_2_1.js` | `8 passed, 0 failed` (exit `0`) | — | **PASS** | 34+ role RBAC matrix, 7 limiters shared stores, sliding `AbdmOtpQuota` TTL |
| 8 | `test/test_abdm_m1_phase4.js` | `6 passed, 0 failed` (exit `0`) | — | **PASS** | Identity matching engine, manual review overrides, mapping audit, `finalizePreRegAbhaLink`, Scan & Share |
| 9 | `test/test_abdm_m1_phase7a.js` | `10 passed, 0 failed` (exit `0`) | — | **PASS** | All 5 Phase 7A fixes (`F1-01..F5-01`) |
| 10 | `test/test_abdm_m1_phase7b.js` | `15 passed, 0 failed` (exit `0`) | — | **PASS** | Full Phase 7B ABHA, Security/Consent, Scan & Share, HIP & core HMS regression (`P7B-*`) |

### 2.6 Frontend Lint & Production Build Verification

| Check ID | Description | Expected Result | Actual Result | Status |
|---|---|---|---|---|
| `P7B-FE-LINT` | `npx eslint src/utils/abdmValidation.js src/utils/abdmApi.js src/components/abdm/*.jsx` | Exit `0`, zero lint errors/warnings | `ESLINT_ABDM_ALL=0` (`0` errors, `0` warnings across all ABDM utilities & components). *(Full dashboard lint in Phase 7A showed pre-existing non-ABDM errors in untouched sections of `ClinicDashboard.jsx` & `ReceptionDashboard.jsx`, with `0` findings on Phase 7A ABDM edits.)* | **PASS** *(ABDM scope)* |
| `P7B-FE-BUILD` | `npx vite build --outDir ../scratch_p7b_build` (cleaned up afterward) | Clean bundle build with exit `0` | Transformed `1392` modules, `VITE_BUILD=0` (`1m 17s`); `Test-Path scratch_p7b_build => False` | **PASS** |

### 2.7 Unexecuted / External-Blocked Verification Cases (`BLOCKED` / `NOT TESTED`)

| Verification ID | Description | Reason / Prerequisite Missing | Status |
|---|---|---|---|
| `EXT-SBX-OTP` | Live NHA Sandbox Aadhaar OTP / Mobile OTP / UIDAI e-KYC / Custom ABHA Address API round-trip (`dev.abdm.gov.in`, `abhasbx.abdm.gov.in`) | Requires explicit `ABDM_BLOCK_OUTBOUND=false` in isolated Sandbox run + human-controlled Sandbox Aadhaar/mobile OTPs (prohibited in Phase 7B) | **BLOCKED** |
| `EXT-SBX-JWKS` | Live ABDM Gateway JWKS key fetch (`https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs`) & real Gateway JWT signature verification | Blocked by local outbound guard & zero external HTTP rule | **BLOCKED** |
| `EXT-SBX-SNS-E2E` | Live PHR App Scan & Share QR scan (`phrsbx.abdm.gov.in`) hitting public HTTPS `ABDM_BRIDGE_URL/api/hiecm/patient-share/v3/share` for registered Facility `hipId` | Requires public HTTPS tunnel/bridge registered via `PATCH /gateway/v3/bridge/url`, Sandbox HIP ID (`addUpdateServices`/HFR), and physical PHR Sandbox app scan | **BLOCKED** |
| `EXT-BRW-DOM` | Interactive headless browser DOM click/typing test of Pre-Reg field locking (`ReceptionDashboard` & `ClinicDashboard`), Step 3 conflict recovery buttons, and empty search `"Create ABHA"` button switch | Not executed in isolated React DOM/Playwright harness in Phase 7B (covered instead by unit logic tests + ESLint + source-binding checks + Vite production bundle build) | **NOT TESTED** |
| `DB-INT-SUITES` | Legacy DB-connected scripts: `server/test/test_abdm_admin_endpoints.js`, `server/test/test_abdm_bundle_integration.js`, `server/test/test_abdm_m1_suite.js` | Deliberately skipped because they load `server/.env` and invoke `connectDB()` against primary MongoDB | **NOT TESTED** *(Skipped for safety)* |

---

## 3. Regression Risks Identified

1. **Sequential Subprocess Cold-Boot Timeout (`test_abdm_m1_phase2_1_1.js`):**
   `server/test/test_abdm_m1_phase2_1_1.js:336` uses a strict `10000ms` timeout when spawning `node server/server.js`. Under heavy sequential I/O or Windows Defender scanning, cold-boot require time can border on `10s`, causing intermittent `null` exit timeout in long multi-suite loops even though the underlying guard fails closed (`exit 1`) deterministically (`11/11 PASS` when run directly).
2. **Pre-Existing ESLint Technical Debt in Legacy Dashboards:**
   Untouched lines in `ClinicDashboard.jsx` and `ReceptionDashboard.jsx` contain pre-existing lint violations (unused variables, `react-hooks/set-state-in-effect`, `react-hooks/purity` `Date.now()`). They did not fail the Vite build or affect Phase 7A ABDM code (`0` lint findings on ABDM additions), but block running `eslint .` cleanly across the entire `client/` folder until refactored separately.
3. **Mocked Persistence vs Live MongoDB Index Constraints:**
   All 10 isolated suites mock Mongoose models / queries or use in-memory state (`MONGODB_URL` unset). Real MongoDB partial unique index behavior (`unique_hospital_abdm_abhaNumber`, `unique_hospital_abdm_abhaAddress`) and `AbdmConsentAgreement` schema immutability middleware were verified in code and isolated model/hook suites, and still require an isolated `127.0.0.1:27018/hms_abdm_test` DB run before NHA certification sign-off.

---

## 4. Remaining Blockers Before Live NHA Sandbox Execution (Phase 7C)

1. **Isolated Sandbox Configuration (`.env.abdm-sandbox`, never editing `.env`):** Needs valid Sandbox `ABDM_CLIENT_ID`/`ABDM_CLIENT_SECRET`, `ABDM_BLOCK_OUTBOUND=false`, valid `ABDM_TOKEN_ENCRYPTION_KEY`, and isolated `127.0.0.1:27018/hms_abdm_test` database.
2. **Human Sandbox Test Assets:** Test Aadhaar with no ABHA, test Aadhaar with existing ABHA, separate/same communication mobiles, unlinked mobile, and human OTP entry.
3. **Scan & Share Infrastructure (`701`/`702`):** Public HTTPS `ABDM_BRIDGE_URL` pointing to the isolated test server, Sandbox `PATCH /gateway/v3/bridge/url` registration + propagation wait, registered Sandbox `Hospital.abdm.hipId` + `abdm.enabled: true`, and ABHA PHR Sandbox mobile app.
4. **Admin Test User Seeded in `hms_abdm_test`:** Seed a platform admin (`superadmin`/`centraladmin` with `hospitalId: null`) in `hms_abdm_test` to exercise `/api/abdm/bridge/*` and `/api/abdm/bridge/readiness` UI end-to-end before live tests.
