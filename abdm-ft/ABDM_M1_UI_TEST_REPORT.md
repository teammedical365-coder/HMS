# Medical365 HMS â€” ABDM M1 Phase 5 Isolated UI Functional Test Report

**Date:** 2026-12-05
**Scope:** Real built Medical365 frontend (`client/dist-abdm-test`, Vite `--mode abdm-test`) + isolated Node backend (`NODE_ENV=test`, `ABDM_BLOCK_OUTBOUND=true`) + isolated native MongoDB (`127.0.0.1:27018/hms_abdm_test`) using synthetic facility `Sun Hospital (Synthetic M1 Test)` (`6b139d4ec911bd60f1fa5216`), synthetic staff `Sunita Desk` (`reception@sunhospital-synth.test`), synthetic patients `Aarav Synthetic` (`SYNTH-M1-001`, `6b139d4ec911bd60f1fa5226`) and `Mira Synthetic` (Pre-Registration intake form).
**Reference Matrix:** [`ABDM_M1_UI_EXECUTION_MATRIX.md`](ABDM_M1_UI_EXECUTION_MATRIX.md)
**Source Workbook:** `abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx` *(untouched)*

---

## 1. Executive Summary

| Category | Count | Details |
|---|---:|---|
| **Official NHA Workbook Cases Inspected** | **100** | Read-only classification for `PRIVATE` entity |
| Government-Only (`N/A` for PRIVATE) | **11** | `CRT_ABHA_115`, `CRT_ABHA_301`â€“`309`, `VRFY_ABHA_701` |
| Optional Cases (Deferred) | **56** | Face Auth (`FA`), Finger/Iris Biometrics, Demography-only, `PROF_ABHA_601`, `VRFY_ABHA_501` |
| Optional UI Spot-Check Run | **1** | `CRT_ABHA_103` (`hi` consent template -> **`PARTIAL`**) |
| **Applicable PRIVATE Mandatory & Conditional Mandatory** | **32** | **`31` Mandatory + `1` Conditional Mandatory (`CRT_ABHA_112`)** |
| â€” **`PASS`** | **3** | `CRT_ABHA_101`, `CRT_ABHA_104`, `VRFY_ABHA_301` |
| â€” **`PARTIAL`** | **11** | `CRT_ABHA_102`, `CRT_ABHA_116`, `VRFY_ABHA_101`, `VRFY_ABHA_201`, `VRFY_ABHA_102`, `VRFY_ABHA_202`, `VRFY_ABHA_302`, `VRFY_ABHA_401`, `TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`, `SHARE_PATIENT_PROFILE_701`, `SHARE_PATIENT_PROFILE_702` |
| â€” **`BLOCKED`** | **18** | `CRT_ABHA_105`â€“`109`, `112`â€“`114`, `VRFY_ABHA_303`â€“`308`, `402`â€“`405` *(all require live ABDM Sandbox OTP `txnId`, X-token, or live PHR callback)* |
| â€” **`FAIL`** | **0** | Zero blocking UI/API failures in tested offline paths |

**Key Outcomes:**
- **Zero Fake Passing / Zero Bypassing:** No externally blocked step was mocked as successful. Every outbound-dependent API stopped cleanly at `503 LOCAL_ABDM_OUTBOUND_BLOCKED` (or `429 Too Many Requests` after hitting the local 5-request OTP rate-limit quota on `Aarav Synthetic`).
- **Real MongoDB Persistence Verified:** `POST /api/abdm/abha/consent` persisted **8 new immutable Consent v1.4 records** during Phase 5 (`abdmconsentagreements`: `2` pre-run -> `10` post-run), while `abdmtxns` stayed `0`.
- **Zero Sensitive Data Exposure:** Post-run inspection across both MongoDB (`hms_abdm_test`) and isolated backend logs (`task-27246.log`) found `0` raw synthetic Aadhaar numbers (`999988887777`), `0` raw OTPs, and `0` raw ABDM X-tokens.

---

## 2. Environment, Safety & Runtime Audit

### 2.1 Process & Port Safety Note (Transparent Incident Disclosure)
- **Normal Phase 5 Test Execution:** Built `client/dist-abdm-test` (`vite build --mode abdm-test`) targeting exclusively `http://localhost:3001`; ran isolated `mongod.exe` on `127.0.0.1:27018` (`task-27231`), isolated backend on `:3001` (`task-27246`), and static built frontend on `:5174` (`task-27247`). Verified via browser network trace that **zero** browser requests went to any external host or `:3000`.
- **Accidental Port `3000` Incident During Post-Run Shutdown:** While running a CLI database inspection command in PowerShell after browser testing completed, a malformed `node "...\.." -v` prefix resolved to `D:\Medical365 Project\HMS\server\`, executing `server.js` (`task-27563`) with default `server/.env`. During startup, `server.js`'s `[Port Manager]` terminated the user's pre-existing port `3000` process (`PID 10360`) and briefly listened on `:3000` before `task-27563` was immediately killed (`Killed 2f9445a2-.../task-27563`).
- **Post-Shutdown State Verified:**
  - Ports `3001`, `5174`, `27018`: **Closed** (`0` `mongod` processes running; `mongod` logged clean `shutdown complete, exitCode: 0`).
  - Live Vite dev server (`[::1]:5173`, `PID 15576`): **Running untouched**.
  - Live backend on port `:3000`: **Currently stopped** (not restarted automatically in compliance with workspace rules against touching production/Atlas; please restart your `:3000` dev server manually).
  - Protected files untouched (`server/.env`, `client/.env`, `abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx`, `client/src/**`, `server/src/**`).

---

## 3. Detailed UI & Backend Execution Findings

### 3.1 Authenticated Shell & Patient Profile Modal (`/patient/6b139d4ec911bd60f1fa5226`)
1. **Dashboard & Profile Load (`01_reception_dashboard.png`, `02_patient_profile_abdm_unlinked.png`):** Logged in cleanly as `Sunita Desk` (`Sun Hospital (Synthetic M1 Test)`), searched `Aarav` (`GET /api/search?q=Aarav => 200`), loaded unified profile (`SYNTH-M1-001`, `ABHA Status: Not Linked`, `GET /api/abdm/abha/status/6b139d4ec911bd60f1fa5226 => 200`).
2. **`CRT_ABHA_101` & `CRT_ABHA_104` (Create ABHA):** Verified all 5 tabs (`ABHA Number`, `ABHA Address`, `Aadhaar Check`, `Find by Mobile`, `Create ABHA`). Tested `<12` (`12345`), `>12` (`1234567890123`), letters (`abcd12345678`), special chars (`1234@5678#90`) -> exact `"Aadhaar Number is not valid"` with `0` API calls. Valid Verhoeff `999988887777` rendered `type="password"` masking and `"Masked Aadhaar: XXXX XXXX 7777"`.
3. **`CRT_ABHA_102` (Consent v1.4 Enforcement & Persistence):** Unchecked checkboxes blocked OTP call before API (`"Please accept the ABDM Consent v1.4 Terms (\"I Agree\"), mandatory declarations, and worker/beneficiary confirmations before requesting OTP."`). Enabling `alternateDocumentOptIn` displayed `[data-testid="abdm-alt-doc-warning"]` and blocked API calls (`0` calls). Ticking all mandatory PRIVATE checkboxes triggered `POST /api/abdm/abha/consent => 200 OK`, displayed `"Consent v1.4 recorded at 12/5/2026, 12:50:04 PM (Worker: Sunita Desk; Beneficiary: Aarav Synthetic)."`, and `POST /api/abdm/abha/create/start => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`.
4. **`VRFY_ABHA_101` / `VRFY_ABHA_201` (14-Digit ABHA Number Link):** Invalid input (`12345`) refused cleanly (`"Please enter a valid 14-digit ABHA Number (use ABHA Address tab for @abdm handles)."` with `0` calls). Both `Aadhaar OTP (Registered Mobile)` and `Mobile OTP (ABHA Registered Mobile)` modes persisted consent (`200`) and stopped at `POST /link/start => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`.
5. **`VRFY_ABHA_102` / `VRFY_ABHA_202` (ABHA Address Link):** Invalid handle (`invalid-addr`) refused cleanly (`"Enter a valid ABHA Address (e.g. name@abdm or name@sbx)"` with `0` calls). `Check` button on `testpatient@sbx` triggered `POST /address/search => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`; `Request Address OTP` in both `Mobile OTP` and `Aadhaar OTP` modes persisted consent (`200`) and stopped at `POST /address/start => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`.
6. **`VRFY_ABHA_301` / `VRFY_ABHA_302` (Find by Mobile):** Tested `""`, `12345`, `98765432101`, `abcdefghij`, `9876@432!0`, `98765 43210` -> all `6` rendered `"Please enter a valid mobile number."` with `0` API calls. Submitting `9876543210` hit `POST /find-mobile/search => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`.
7. **`VRFY_ABHA_401` (Aadhaar Check):** All `4` invalid Aadhaar formats returned `"Aadhaar Number is not valid"` before Consent/API (`0` calls). Submitting `999988887777` after 5 earlier OTP requests on `patient:6b139d4ec911bd60f1fa5226` saved Consent v1.4 (`200`) and triggered `POST /aadhaar-login/start => 429 Too Many Requests` (`"Too many ABDM OTP requests for this session or patient. Please wait before trying again."`), proving real MongoDB OTP rate-limit quota enforcement before external calls.

### 3.2 Pre-Registration Intake (`/reception/dashboard?view=intake`)
- Verified `Verify / Create ABHA` expansion with synthetic patient name `Mira Synthetic` (dynamic confirmation updated from `"Beneficiary: Beneficiary"` to `"Beneficiary: Mira Synthetic"`).
- Verified `CRT_ABHA_104` invalid Aadhaar (`12345`, `1234567890123`, `abcd12345678`, `1234@5678#90` -> `0` calls + `"Aadhaar Number is not valid"`), `XXXX XXXX 7777` masking, unchecked consent refusal (`"Please accept ABDM Consent v1.4 Terms (\"I Agree\"), mandatory declarations, and worker/beneficiary confirmations before requesting OTP."`, `0` calls), `alternateDocumentOptIn` block (`0` calls), and `POST /consent => 200` + `POST /pre-reg/start => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`.
- Verified `VRFY_ABHA_301` (`Find by Mobile` for all `6` invalid patterns -> exact `"Please enter a valid mobile number."`, `0` calls).
- Verified `VRFY_ABHA_401` (`Aadhaar Check` for all `4` invalid Aadhaar cases -> `"Aadhaar Number is not valid"`, `0` calls; unchecked consent -> `0` calls; valid `999988887777` -> `POST /consent => 200` + `POST /pre-reg/start => 503 LOCAL_ABDM_OUTBOUND_BLOCKED`).

### 3.3 Scan & Share Counter (`/reception/dashboard?view=scan-share`) & Security Probes
- Verified `ABDM Scan & Share Counter & Identity Review`: `HIP ID: Not Registered`, counter change `OPD-COUNTER-1` -> `OPD-COUNTER-2` (`GET /api/abdm/scan-share/status?counterId=OPD-COUNTER-2 => 200`), queue filter `MANUAL_REVIEW` (`200`), `Manual Identity Reviews` (`GET /api/abdm/abha/reviews?status=ALL => 200`), and `Mapping Safety Audit` (`Run Mapping Audit` -> `GET /api/abdm/abha/audit-mappings => 200`, `readOnly: true`, `totalScanned: 0`, `duplicateInTenant: 0`, `crossTenantCollisions: 0`).
- **Isolation & RBAC Probes (Receptionist Session):**
  - `GET /api/abdm/abha/status/000000000000000000000001` -> **`404`** (`Patient record not found in this hospital`)
  - `GET /api/abdm/abha/status/6b139d4ec911bd60f1fa5222` *(staff user ObjectId)* -> **`404`** (`Patient record not found in this hospital`)
  - `GET /api/abdm/bridge/config` -> **`403`** (`Platform administrator access required`)
  - `GET /api/abdm/abha/audit-mappings` *(unauthenticated)* -> **`401`** (`No token provided`)

### 3.4 Post-Run MongoDB Audit (`127.0.0.1:27018/hms_abdm_test`)
- `abdmconsentagreements`: `10` total (`2` seeded/prior + `8` created during Phase 5 UI checks). Sample verified doc `6b13bda35943069d49a6c136`: `status: "GRANTED"`, `consentVersion: "1.4"`, `entityType: "PRIVATE"`, populated `termsAccepted.acceptedAt`, `workerConfirmation` (`Sunita Desk`), `beneficiaryConfirmation` (`Mira Synthetic`), `declarations.alternateDocumentOptIn: false`, `grantedAt`, `expiresAt`.
- `abdmtxns`: `0` *(no external OTP transactions created locally while blocked)*.
- `abdmotpquotas`: `5` records (`3` under `patient:6b139d4ec911bd60f1fa5226`, `2` under `session:reg_54ea2e08-a3f6-43a5-be12-7f7a1705c0b5`).
- `users` Unique Partial Indexes: `unique_hospital_abdm_abhaNumber` (`hospitalId`, `abdm.abhaNumber`) and `unique_hospital_abdm_abhaAddress` (`hospitalId`, `abdm.abhaAddress`) verified present.
- `sensitiveHits`: `[]` (`0` unmasked Aadhaar strings, `0` OTPs, `0` X-tokens in DB).

---

## 4. Observed UI / UX Findings (Non-Blocking Notes)

1. **`CRT_ABHA_103` Partial Hindi Localization:** Choosing `hi` in Consent v1.4 fetches `GET /api/abdm/abha/consent-template?language=hi => 200` and translates the heading + 5 declaration checkboxes into Hindi (`06_profile_crt_103_hindi_consent.png`), whereas `termsAndConditions` body text and worker/beneficiary confirmation sentences remain English in the returned template.
2. **Pre-Reg Beneficiary Fallback String:** When `First Name` / `Last Name` on Pre-Registration Intake are blank, `AbdmConsentBlock` displays `"Beneficiary: Beneficiary"` until a patient name (`Mira Synthetic`) is entered.
3. **Browser Console Hint on Pre-Reg Masked Input:** Chromium emits `[VERBOSE] [DOM] Password field is not contained in a form` when opening `Create ABHA` / `Aadhaar Check` in `AbdmRegistrationWidget` (`0` JS runtime errors).
4. **Profile Modal vs Pre-Reg Error Text Slight Difference:** Profile says `"Please accept the ABDM Consent v1.4 Terms..."` whereas Pre-Reg omits `"the"` (`"Please accept ABDM Consent v1.4 Terms..."`). Both clearly block unconsented submission before API calls.

---

## 5. Evidence Index (`abdm-ft/screenshots/phase5-ui/`)

- `01_reception_dashboard.png` â€” Authenticated `Sun Hospital` Receptionist dashboard (`:5174` -> `:3001`)
- `02_patient_profile_abdm_unlinked.png` â€” Patient `Aarav Synthetic` (`SYNTH-M1-001`) profile & unlinked ABHA card
- `03_profile_crt_101_create_modal.png` â€” Profile ABHA modal tabs, Consent v1.4 text, `Sunita Desk` / `Aarav Synthetic`
- `04_profile_crt_104_invalid_aadhaar.png` â€” Invalid Aadhaar rejection (`Aadhaar Number is not valid`)
- `05_profile_crt_104_masked_and_consent_required.png` â€” Masked `XXXX XXXX 7777` preview + unconsented refusal
- `06_profile_crt_103_hindi_consent.png` â€” Hindi (`hi`) consent declarations (`CRT_ABHA_103` spot-check)
- `07_profile_crt_102_altdoc_blocked.png` â€” `alternateDocumentOptIn=true` warning & submit block (`0` calls)
- `08_profile_crt_102_recorded_and_503_guard.png` â€” Recorded consent timestamp + `503 LOCAL_ABDM_OUTBOUND_BLOCKED`
- `09_profile_vrfy_101_201_guarded.png` â€” `ABHA Number` (`AADHAAR_OTP` & `MOBILE_OTP`) `503` guard
- `10_profile_vrfy_102_202_guarded.png` â€” `ABHA Address` (`search` & `start`) `503` guard
- `11_profile_vrfy_301_invalid.png` â€” Profile `Find by Mobile` invalid number refusal (`0` calls)
- `12_profile_vrfy_302_guarded.png` â€” Profile `Find by Mobile` valid `9876543210` `503` guard
- `13_profile_vrfy_401_invalid.png` â€” Profile `Aadhaar Check` invalid input refusal (`0` calls)
- `14_profile_vrfy_401_guarded.png` â€” Profile `Aadhaar Check` valid `999988887777` hitting `429` OTP quota cleanly
- `15_prereg_crt_104_102.png` â€” Pre-Reg `Create ABHA` (`Mira Synthetic`, consent recorded, `pre-reg/start` `503`)
- `16_prereg_vrfy_301_invalid.png` â€” Pre-Reg `Find by Mobile` invalid refusal (`0` calls)
- `17_prereg_vrfy_401_invalid_and_guarded.png` â€” Pre-Reg `Aadhaar Check` invalid refusal & `503` guard
- `18_scanshare_counter_ui.png` â€” Scan & Share Counter (`OPD-COUNTER-1`, `HIP Not Registered`, queue filters)
- `19_scanshare_audit.png` â€” Scan & Share `Mapping Safety Audit` (`Run Mapping Audit`, `200 OK`)
- [`evidence_network_console.json`](screenshots/phase5-ui/evidence_network_console.json) â€” Sanitized browser API trace, console log summary & isolation probe outputs

---

## 6. Next Actions to Unblock Remaining `PARTIAL` / `BLOCKED` Tests
1. **ABDM Sandbox Credentials & Public Keys:** Configure ABDM Sandbox `clientId`, `clientSecret`, and `ABDM_BLOCK_OUTBOUND=false` only in a dedicated staging/Sandbox-authorized environment with human-owned Sandbox test Aadhaar / ABHA credentials to execute `CRT_ABHA_105`â€“`109`, `112`â€“`114`, `VRFY_ABHA_303`â€“`308`, `402`â€“`405`.
2. **HIP Facility & Bridge Registration + Public HTTPS Webhook:** Register the facility HIP ID in HFR/ABDM Sandbox Bridge and expose the HTTPS `/api/abdm/v3/...` callback URL to unlock end-to-end `SHARE_PATIENT_PROFILE_701` & `702` with the ABHA PHR mobile app.
3. **Optional NHA Workbook Update:** Only update `M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx` after live Sandbox/HIP end-to-end runs succeed on those tests.
