# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (M1) Test Case Traceability Matrix

- **Entity Type:** `PRIVATE`
- **Mandatory PRIVATE Scope:** Groups 1–7 (`31` unconditional + `1` conditional `CRT_ABHA_112` = `32` official test cases; plus `PROF_ABHA_601` mobile-update operations invoked during `VRFY_ABHA_101`/`VRFY_ABHA_201` Step 5)
- **Evidence Types (per official `run.md`):** `sandbox` (raw HTTP status, body, `REQUEST-ID`), `screen` (UI + DB evidence), `human` (tester-entered Aadhaar/mobile/OTP/PHR approval)

---

## 1. Mandatory PRIVATE Test Cases (Groups 1–7)

### Group 1 — ABHA Creation through Aadhaar OTP (`create-abha-aadhaar-otp`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `CRT_ABHA_101` | Create ABHA Option | Mandatory | `sandbox` & `screen` | `PARTIAL` | Create ABHA via Aadhaar OTP option shown at patient registration & profile; `enrol/byAadhaar` returns 200 (`tokens.token` + `ABHAProfile.ABHANumber`); `enrol/abha-address` 200; `profile/account` 200; also handles `isNew: false` ("This account already exist") cleanly without stopping. |
| `CRT_ABHA_104` | Aadhaar Collection and Error Handling | Mandatory | `screen` | `PARTIAL` | Pre-call strict client+server validation refuses `<12` digits, `>12` digits, letters, special chars with exact message `"Aadhaar Number is not valid"` and **zero** ABDM API calls sent; Aadhaar masked after entry. |
| `CRT_ABHA_102` | Consent collection | Mandatory | `screen` | `MISSING` | Word-for-word T&Cs (`abha-enrollment v1.4`) + 5 declaration checkboxes with `"government"` removed (PRIVATE entity) + 2 confirmations (logged-in healthcare worker name + beneficiary name); non-Aadhaar checkbox `#2` unchecked for Aadhaar flow; consent persisted (`who`, `when`, `language`, `declarations`) before OTP request. |
| `CRT_ABHA_105` | Aadhaar OTP Collection | Mandatory | `sandbox` -> `human` | `PARTIAL` | `request/otp` returns 200 with `txnId` and `message` carrying masked mobile (`*******XXXX`); displayed on OTP screen; OTP input strictly accepts 6 digits; verify enables at 6 digits; incomplete/expired shows exact API message. |
| `CRT_ABHA_106` | Resend OTP | Mandatory | `screen` | `MISSING` | Resend button disabled for 60s countdown (visible timer) after each send; enables after 60s; reuses SAME `txnId`; max 2 resends; 3rd resend attempt blocked client & server with `"Maximum OTP resend attempts reached. Please try again after 30 mins"` and **no** ABDM call. |
| `CRT_ABHA_107` | OTP based Aadhaar Authentication | Mandatory | `sandbox`, `human` | `PARTIAL` | Wrong OTP returns 422 (`ABDM-1204`), displays API error inline, retains Aadhaar & `txnId` for retry; valid OTP succeeds 200 (`ABHAProfile` + `tokens.token`). |
| `CRT_ABHA_108` | Communication Mobile Number Verification – I | Mandatory | `sandbox` | `MISSING` | When entered communication mobile matches Aadhaar-linked mobile, flow proceeds directly to ABHA address/completion with NO secondary `/v3/enrollment/auth/byAbdm` mobile OTP call. |
| `CRT_ABHA_109` | Communication Mobile Number verification-II | Mandatory | `sandbox`, `human` | `MISSING` | When communication mobile differs from Aadhaar mobile, sends secondary OTP (`scope: ["abha-enrol","mobile-verify"]`, `otpSystem: "abdm"`) and verifies via `/v3/enrollment/auth/byAbdm`; resend 60s/2-limit & retry rules enforced; communication mobile appears on ABHA card. |
| `CRT_ABHA_112` | Suggested ABHA Address | Conditional Mandatory | `sandbox` & `screen` | `MISSING` | Fetches >=3 suggestions (`GET /v3/enrollment/enrol/suggestion` with `TRANSACTION_ID`), renders live green/red checklist (`8-18 chars` incl. `@sbx`/`@abdm`, alphanumeric, <=1 `.` and <=1 `_`, neither first nor last), handles duplicate `"ABHA address already exists."` cleanly, persists via `POST /v3/enrollment/enrol/abha-address`. |
| `CRT_ABHA_113` | Display of ABHA Number | Mandatory | `screen` | `PARTIAL` | Displays full verified 14-digit ABHA Number (`healthIdNumber`) and ABHA Address together with profile details (`name`, `dob`, `gender`, `mobile`, `photo`, `address`) after creation, matching DB record. |
| `CRT_ABHA_114` | View and Download ABHA details. (Generating ABHA card) | Mandatory | `sandbox` & `screen` | `MISSING` | Fetches `GET /v3/profile/account/abha-card` (`image/png`, `X-token`), renders official card in modal/view and lets user download PNG/PDF cleanly (gated cleanly if non-KYC ABHA address). |
| `CRT_ABHA_116` | Returning patient | Mandatory | `screen` | `MISSING` | Matches existing HMS patient (`User` or `ClinicPatient`) in same tenant via mobile + name + gender + age/DOB (or MRN/UHID) BEFORE creating new patient ID; links visit/ABHA to existing beneficiary ID without creating duplicate rows; mismatch creates distinct record unless exact ABHA matches (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`). |

*(Note on optional Group 1 cases for Private: `CRT_ABHA_103` Multilingual Consent [optional; planned cleanly with English + Hindi template switcher], `CRT_ABHA_115` Integrator-printed card [fallback for systems without official card download — HMS implements official `CRT_ABHA_114`].)*

### Group 2 — Login via ABHA Number (`login-abha-number`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `VRFY_ABHA_101` | ABHA Number Verification using Aadhaar OTP | Mandatory | `sandbox`, `human`, `screen` | `PARTIAL` | 14-digit ABHA Number -> Aadhaar OTP (`scope: ["abha-login","aadhaar-verify"]`) -> resend 60s/2-limit -> verify 200 -> fetch profile/card (`X-token`) -> pre-fill registration (`name/dob/gender` **read-only**, `address/email/mobile/state/district/city` editable) -> if local mobile differs, Yes/No prompt calling `profile/account/request/otp` + `verify` -> save/link patient in tenant DB. |
| `VRFY_ABHA_201` | ABHA Number Verification using Mobile OTP | Mandatory | `sandbox`, `human`, `screen` | `PARTIAL` (**Bug**) | Same flow via `otpSystem: "abdm"` + **`scope: ["abha-login","mobile-verify"]`** (fixing current `abha.service.js:378` bug), wrong OTP retry, resend 60s/2-limit, read-only demographic auto-fill, Yes/No mobile update prompt. |

### Group 3 — Login via ABHA Address (`login-abha-address`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `VRFY_ABHA_102` | ABHA Address Verification using Aadhaar OTP | Mandatory | `sandbox`, `human`, `screen` | `MISSING` | Dynamic `POST /v3/phr/web/login/abha/search` -> render ONLY returned `authMethods` -> if `AADHAAR_OTP` supported, send/verify OTP -> fetch PHR profile/card/QR -> fill registration (`name/dob/gender` read-only) -> Yes/No mobile difference notice (never fakes update since no PHR update API exists) -> link patient. |
| `VRFY_ABHA_202` | ABHA address Verification using Mobile OTP | Mandatory | `sandbox`, `human`, `screen` | `MISSING` | Dynamic `search` -> select `MOBILE_OTP` (`otpSystem: "abdm"`, `scope: ["abha-address-login","mobile-verify"]`) -> verify OTP -> resend 60s/2-limit -> PHR profile/card/QR -> read-only registration auto-fill -> link patient. |

### Group 4 — Find Forgotten ABHA via Mobile Number (`find-abha-mobile`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `VRFY_ABHA_301` | Validate Communication Mobile Number Input | Mandatory | `screen` | `MISSING` | Rejects `<10` / `>10` digits / non-numeric with exact `"Please enter a valid mobile number."` before any API call. |
| `VRFY_ABHA_302` | Fetch Associated ABHA Profiles Using Communication Mobile | Mandatory | `sandbox` & `screen` | `MISSING` | Calls `POST /v3/profile/account/abha/search` (RSA encrypted mobile) and displays list of ALL linked ABHA accounts (`index`, masked/ABHA number, ABHA address, name) BEFORE sending any OTP. |
| `VRFY_ABHA_303` | No ABHA Profile Linked with Communication Mobile | Mandatory | `sandbox` & `screen` | `MISSING` | On empty / no-profile result, shows `"ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number."` + CTA to Create ABHA; NO OTP screen opened. |
| `VRFY_ABHA_304` | Select Required ABHA Profile and Trigger OTP | Mandatory | `sandbox`, `human` | `MISSING` | User selects specific profile -> `POST /v3/profile/login/request/otp` with `loginHint: "index"`, RSA-encrypted `index`, `searchTxnId` -> 2 resend max (`"Maximum OTP resend attempts reached. Please try again after 30 mins"`). |
| `VRFY_ABHA_305` | Verify OTP and Open Selected ABHA Profile | Mandatory | `sandbox`, `human` | `MISSING` | Verify OTP (`scope: ["abha-login","mobile-verify"]`) -> displays ONLY selected ABHA profile details (never non-selected accounts). |
| `VRFY_ABHA_306` | Auto-populate ABHA Profile Details in HMIS Form | Mandatory | `screen` | `MISSING` | Pre-fills registration form (`name`, `dob/age`, `gender` non-editable; `address/email/mobile/state/district/city` editable) -> saves & links ABHA number + ABHA address to tenant patient ID. |
| `VRFY_ABHA_307` | Incorrect OTP Handling | Mandatory | `sandbox`, `human` | `MISSING` | Wrong OTP displays `"Invalid OTP. Please enter a valid OTP."` / ABDM error, blocks profile reveal, preserves `txnId` for retry. |
| `VRFY_ABHA_308` | Selected ABHA Profile Already Linked in HMIS | Mandatory | `screen` | `MISSING` | When chosen ABHA is already linked in the current hospital/clinic DB, blocks duplicate creation and displays side-by-side Existing HMIS Record vs ABHA Profile comparison (`Update ABHA fields` / `Proceed with Existing Record`). |

### Group 5 — Login via Aadhaar OTP (`login-aadhaar-otp`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `VRFY_ABHA_401` | Fetch ABHA Details Using Aadhaar Number | Mandatory | `screen` | `MISSING` | Pre-call Aadhaar validation (`"Aadhaar Number is not valid"`); valid 12 digits triggers `/v3/profile/login/request/otp` (`loginHint: "aadhaar"`), displays masked mobile string. |
| `VRFY_ABHA_402` | Incorrect OTP | Mandatory | `sandbox`, `human` | `MISSING` | Wrong OTP shows API error & lets operator retry OTP without re-entering Aadhaar. |
| `VRFY_ABHA_403` | ABHA Details Not Found for Aadhaar Number | Mandatory | `sandbox`, `human` | `MISSING` | When `verify` returns `404 ABDM-1114` ("NO ABHA user registered with this Aadhaar Number"), displays `"NO ABHA user registered with this Aadhaar Number"` + seamless `"Proceed to Create ABHA"` action retaining Aadhaar value. |
| `VRFY_ABHA_404` | ABHA Details Exist for Aadhaar Number | Mandatory | `sandbox`, `human`, `screen` | `MISSING` | Verify 200 returns `ABHAProfile` -> pre-fills registration (`name/dob/gender` read-only) or opens linked patient (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`). |
| `VRFY_ABHA_405` | Resend OTP Functionality | Mandatory | `screen` | `MISSING` | Visible timer, 60s disable, max 2 resends reusing `txnId`, `"Maximum OTP resend attempts reached. Please try again after 30 mins"` on 3rd press. |

### Group 6 — One ABHA Number <-> One Unique Patient Record (`link-one-abha-per-patient`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER` | One ABHA Number Mapped to One Unique Patient ID in HMIS | Mandatory | `screen` | `PARTIAL` | Verifies 1:1 DB mapping inside tenant (`User` or `ClinicPatient`): creating/logging in twice with same ABHA opens/links existing Patient ID (MRN/UHID/patientUid) and blocks duplicate row creation (`409` / comparison flow), backed by unique partial indexes. |

### Group 7 — Scan and Share Patient Profile (`scan-and-share`)

| Case ID | Title (Official) | Mandatory (Private) | Mode | Current HMS Status | Planned Verification & Acceptance Criteria |
|---|---|---|---|---|---|
| `SHARE_PATIENT_PROFILE_701` | Share Patient Profile (New Patient) | Mandatory | `sandbox`, `human`, `screen` | `MISSING` | Patient scans Counter-1 QR (`https://phrsbx.abdm.gov.in/share-profile?hip-id=<hipId>&counter-id=<counterId>`) in PHR app -> inbound `POST /api/v3/hip/patient/share` verified (X-CM-ID, JWT, replay) -> immediate **HTTP `200`** -> auto-registers new tenant patient (`User` or `ClinicPatient`, zero typing/clicks) + issues token -> outbound `POST /patient-share/v3/on-share` (202) with `tokenNumber`, `expiry` (60 min), `response.requestId` -> PHR app shows token & Reception Queue shows new walk-in/Scan&Share entry live. |
| `SHARE_PATIENT_PROFILE_702` | Returning Patient & Counter Queue Handling | Mandatory | `sandbox`, `human`, `screen` | `MISSING` | 4 sub-checks: (1) After closing Counter-1 queue entry, revisit scan reuses SAME Patient ID & creates Visit/CareContext; (2) Revisit with a *second* ABHA address updates `abdm.abhaAddress` on SAME Patient ID (`User`/`ClinicPatient`) and answers `on-share` with new address; (3) Repeat scan of SAME QR + SAME ABHA address while Counter-1 entry active creates **NO duplicate queue entry**; (4) Scan of Counter-2 QR creates new queue entry for Counter-2 with SAME Patient ID and new counter token. |

---

## 2. Optional vs Not-Applicable Official M1 Scope

- **Optional for Private (`applies: all`, `mandatory: none`):**
  - Group 8: `update-mobile` (`PROF_ABHA_601`) standalone profile module *(Note: update-mobile calls ARE implemented as part of `VRFY_ABHA_101`/`VRFY_ABHA_201` Step 5)*.
  - Group 9: `read-abha-qr` (`VRFY_ABHA_501`) — Optional.
  - Groups 10–14: Face Auth & Biometric (Fingerprint/Iris) creation/find/login — Optional.
  - Group 15: Create ABHA by Driving Licence (`CRT_ABHA_401..411`) — Optional (consent checkbox #2 in `CRT_ABHA_102` shows clear `"Optional Driving Licence mode not enabled"` / non-blocking notice unless explicitly requested).
- **Not Applicable for Private (`government only`):**
  - Group 16: `create-abha-demo-auth` (`CRT_ABHA_301..309`) -> Marked `NA (Government Only)`.
  - Group 17: `find-abha-benefit` (`VRFY_ABHA_701`) -> Marked `NA (Government Only)`.

---

## 3. HMS Multi-Tenant, Clinic, Security & Negative Test Cases (Added to Suite)

| Test ID | Category | Assertion |
|---|---|---|
| `M365-SEC-01` | RBAC Negative | Denied roles (`accountant`, `pharmacist`, `labtechnician`, `pathologist`, `phlebotomist`, `cashier`, `otmanager`) receive HTTP `403` on all new `/api/abdm/abha/session/*` and `/api/abdm/scan-share/*` routes. |
| `M365-SEC-02` | Tenant Isolation | Hospital A staff cannot resolve/commit/download Card/QR for Hospital B's `sessionId` or `patientId` (HTTP `403`/`404`). Same ABHA Number CAN be linked independently in Hospital A and Hospital B (different tenants), while strictly 1:1 *within* each tenant. |
| `M365-CLINIC-01` | Clinic Support (`ClinicPatient`) | Pre-reg ABHA create/verify, returning patient match, 1:1 ABHA enforcement, and Scan & Share auto-registration all work cleanly for `clinicType === 'clinic'` (`ClinicPatient` + `clinicId`) as well as multi-speciality hospitals (`User` + `hospitalId`). |
| `M365-SEC-03` | Token & Secret Redaction | Browser API responses, MongoDB `AbdmTxn` metadata, and server logs NEVER expose raw Aadhaar numbers, OTPs, `clientSecret`, raw `X-token`/`R-token`, or `ABDM_TOKEN_ENCRYPTION_KEY`. `X-token`/`R-token` stored exclusively encrypted via AES-256-GCM. |
| `M365-SEC-04` | Callback Signature & Replay | `/api/v3/hip/patient/share` rejects invalid `X-CM-ID` (`401`), bad JWT signature (`401` when JWKS/PEM active), timestamp outside 15m (`400`), missing `REQUEST-ID` (`400`), and deduplicates replays on `{ requestId, path }` (`200` duplicate ACK without double registration or double `on-share`). |
| `M365-SEC-05` | OTP Cooldown & 2-Resend Cap | Server enforces 60s interval between sends (`429`) and rejects 3rd resend without calling ABDM (`429`, `"Maximum OTP resend attempts reached. Please try again after 30 mins"`), while preserving `txnId` on valid resends and wrong-OTP retries. |
| `M365-REG-01` | Non-Blocking ABHA & Existing Walk-In | Reception walk-in registration & Clinic patient registration succeed cleanly even when user skips ABHA completely or does not have Aadhaar, preserving all existing branding, MRN generation (`<CODE>-M365-001` / `<CLINIC>-001`), and slot/token appointments. |

---

## 4. Phase 2.1 Defect Regression Matrix (`server/test/test_abdm_m1_phase2_1.js`)

| Test ID | Target Defect | Assertion & Execution Mode | Status |
|---|---|---|---|
| `M365-P21-D1-CFG` | Defect 1 | Single-instance/local & shared-store configs pass; multi-instance prod (`ABDM_MULTI_INSTANCE=true`, `WEB_CONCURRENCY=4`, `NODE_APP_INSTANCE=1`) fails closed without shared store; credentialed error messages sanitize secrets (`redis://***@...`). | `PASS (Isolated)` |
| `M365-P21-D1-BOOT` | Defect 1 | Subprocess `node server/server.js` exits with code `1` BEFORE binding port or accepting requests when multi-instance production lacks `ABDM_RATE_LIMIT_STORE_MODULE`. | `PASS (Isolated)` |
| `M365-P21-D2-VRFY` | Defect 2 | `verifyCreate` (hospital `User` & `ClinicPatient`) & `verifyLink` persist ABHA before encrypted token archival, allow unkeyed non-prod safely with zero plaintext tokens, fail closed pre-ABDM in prod without key, preserve verified ABHA on post-persist runtime encryption errors, transition `AbdmTxn` to `FAILED` on duplicate `409` persist error, and release `ACTIVE` on bad OTP retry. | `PASS (Isolated)` |
| `M365-P21-D3-IDX` | Defect 3 | `migrate-abdm-unique-indexes.js` `DRY_RUN` inspects `master.users`, `master.clinicpatients`, active `hms_hospital_*` tenant DBs, arbitrary conflicting index names, and global non-tenant unique ABHA index collisions; blocks `--apply` on any duplicate group; fails safely when DB unavailable. | `PASS (Isolated)` |
| `M365-P21-D3-HOOK` | Defect 3 | `findOneAndUpdate`, `updateOne`, and `updateMany` hooks on `User`, `ClinicPatient`, and `tenantModels.userSchema` normalize blank ABHA strings to `null` and block bulk ABHA assignments (`409` / `11000`). | `PASS (Isolated)` |
| `M365-P21-D4-CONS` | Defect 4 | `AbdmConsentAgreement` blocks `updateOne` (query & doc), `updateMany`, `findOneAndUpdate`, `findByIdAndUpdate`, `replaceOne`, `findOneAndReplace`, `deleteOne` (query & doc), `deleteMany`, `findOneAndDelete`, `findByIdAndDelete`, and mutation `bulkWrite` with `CONSENT_IMMUTABLE`, while preserving `recordGrant`, `recordWithdrawal`, multi-record retrieval, and tenant isolation. | `PASS (Isolated)` |
| `M365-P21-D5-OTP` | Defect 5 | Enforces 60s cooldown, max 2 resends, 30m lockout across both `/start` and `/resend`, atomic `Promise.all` concurrency lock (`1` wins / `4` rejected `429`), rollback on downstream ABDM errors, immunity to `txnId` swapping, and multi-patient / multi-tenant isolation. | `PASS (Isolated)` |
| `M365-P21-D5-HTTP` | Defect 5 | HTTP `POST /api/abdm/abha/link/resend` enforces role RBAC (`403`) & `abdmOtpResendLimiter` patient-scoped limits regardless of `txnId` changes, while non-ABDM `/api/auth/otp` limiter stays isolated. | `PASS (Isolated)` |
