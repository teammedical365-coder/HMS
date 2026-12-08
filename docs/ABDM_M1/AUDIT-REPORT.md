# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (M1) Audit Report

- **Project Scope:** ALL hospitals & simple clinics (multi-tenant HMS — never restricted to any single tenant)
- **Entity Type:** `PRIVATE`
- **Official Source Baseline:** `C:\Users\win10\Downloads\docs.abdm.gov.in-docs-hiecm-v3-milestones-m1-1796105332885\` (`documents\abdm-m1.tar.gz`, Portal Snapshot `2026-09-16`, extracted to scratch for inspection)
- **Workspace Root:** `d:\Medical365 Project\HMS` (Git branch: `main`)
- **Phase Status:** Phase 0 (Safety & Baseline) & Phase 1 (Source-to-Requirement Audit) Completed — **STOP GATE ACTIVE (No application code modified)**
- **Audit Date:** 2026-12-02

---

## 1. Executive Summary & Overall M1 Readiness

Medical365 HMS already contains a solid foundational **ABDM v3 Gateway + Callback + Encryption + M2 HIP** backend skeleton (`server/src/modules/abdm/*` and `server/src/models/abdm*.model.js`), strict `AbdmLinkToken` AES-256-GCM encryption, RBAC guards on existing ABHA & Bridge routes, and a basic post-registration `AbdmSection.jsx` widget on `UnifiedPatientProfile.jsx` and `ClinicPatientProfile.jsx`.

However, against the official **ABDM HIE-CM v3 Milestone 1 (PRIVATE Entity)** specification (**7 mandatory groups; 31 unconditional + 1 conditional = 32 mandatory test cases**), only **1 sub-flow is PARTIAL** and most of M1 is **MISSING or INCOMPLETE**:

| Functional Group / Area | Official PRIVATE Scope | Current HMS Status | Key Audit Finding |
|---|---|---|---|
| **Baseline: Gateway Auth, Encryption Config, Bridge Admin APIs** | Foundation | `PARTIAL` | `abdm.client.js` & `abdm.bridge.*` implemented on backend, **0 UI screens** call Bridge/HIP APIs (`client/src/utils/api.js` methods unused); `ABDM_JWKS_URL` missing in `server/.env`. |
| **1. Create ABHA by Aadhaar OTP** (`CRT_ABHA_101..116`) | 12 cases (11 mandatory + `112` conditional; `103`, `115` optional) | `PARTIAL` | Only basic Aadhaar+mobile OTP -> create for an *already-existing* `patientId`. Missing: verbatim consent & 5 checkboxes (`v1.4`), strict pre-call validation message, 60s/2-resend cooldown UI & `txnId` reuse, secondary mobile OTP (`CRT_ABHA_109`), `isNew: false` continuation, `enrol/suggestion` + custom ABHA address creation (`CRT_ABHA_112`), `X-token` persistence, ABHA card/QR view & download (`CRT_ABHA_114`), pre-registration form auto-fill & returning patient match (`CRT_ABHA_116`). |
| **2. Login with ABHA Number** (`VRFY_ABHA_101`, `VRFY_ABHA_201`) | 2 mandatory cases | `PARTIAL` | Only works post-registration (`AbdmSection.jsx`). **Protocol bug** at `abha.service.js:378`: `MOBILE_OTP` sends `scope: ['abha-login']` instead of `['abha-login', 'mobile-verify']`. Missing: pre-registration demographic read-only form fill (`name`, `dob`, `gender`), `X-token`/card view, and Yes/No mobile update (`profile/account/request/otp` + `verify`). |
| **3. Login with ABHA Address** (`VRFY_ABHA_102`, `VRFY_ABHA_202`) | 2 mandatory cases | `MISSING` | Explicitly blocked in `abha.service.js:366` and `AbdmSection.jsx:339` (`"ABHA-address login is not implemented yet"`). No `/v3/phr/web/login/abha/search`, `request/otp`, `verify`, `abha-profile`, `phr-card`, or `qr-code`. |
| **4. Find Forgotten ABHA by Mobile** (`VRFY_ABHA_301..308`) | 8 mandatory cases | `MISSING` | No `/v3/profile/account/abha/search`, no account selector list, no `loginHint: 'index'` OTP login, no missing-ABHA error UI (`VRFY_ABHA_303`), no side-by-side comparison on conflict (`VRFY_ABHA_308`). |
| **5. Login with Aadhaar OTP** (`VRFY_ABHA_401..405`) | 5 mandatory cases | `MISSING` | No `/v3/profile/login/request/otp` (`loginHint: 'aadhaar'`), no `ABDM-1114` seamless fallback into Create ABHA without re-entering Aadhaar (`VRFY_ABHA_403`), no pre-registration form fill. |
| **6. One ABHA Number <-> One Unique Patient Record** (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`) | 1 mandatory case | `PARTIAL` | Checked only in `abha.service.js` per tenant (`ClinicPatient` has compound unique partial indexes, but `user.model.js:158-159` only has non-unique `{ sparse: true }` indexes; `tenantModels.js` has no ABDM unique indexes and diverges from `user.model.js`; patient registration endpoints do not support ABHA uniqueness enforcement when registering via ABHA flow). |
| **7. Scan and Share at a Counter** (`SHARE_PATIENT_PROFILE_701..702`) | 2 mandatory cases | `MISSING` | `abdm.callbacks.js` matches `/api/v3/hip/patient/share` regex ONLY generically and returns `202` (official spec mandates HTTP `200` ACK); `abdm.inbox.processor.js` has **no** route for `/patient/share$`; `abdm.config.js` lacks `onShare` path; `hip.service.js` has no `onPatientShare` handler, no counter QR generation, no revisit ABHA address update, and no queue deduplication per counter. |
| **8–15. Optional Private Flows** | 0 mandatory (`none`) | `MISSING` (except M1 Update-Mobile inside #2) | Standalone update-mobile (`PROF_ABHA_601`), ABHA QR scanner (`VRFY_ABHA_501`), face auth, biometrics, driving licence (`CRT_ABHA_401..411`). Out of mandatory scope unless explicitly requested (note: update-mobile calls *are* needed inside `VRFY_ABHA_101`/`201`). |
| **16–17. Government-Only Flows** | N/A (`government only`) | N/A | Demographic auth (`CRT_ABHA_301..309`) & Benefit linking (`VRFY_ABHA_701`). Explicitly excluded for PRIVATE entities. |

---

## 2. Phase 0 Safety & Repository Baseline

### 2.1 Entry Points, Package Managers & Scripts
- **Backend Entry (`server/`):**
  - Entry file: `server/server.js` (lines 1–272) -> validates ABDM startup config (`abdm.config.js:validateSecurityStartup()`), attaches Socket.IO + tunnel relay, connects MongoDB, starts ABDM inbox recovery worker (`abdm.inbox.processor.js:startInboxWorker()`).
  - Express app: `server/src/app.js` (lines 1–485) -> CORS, Helmet CSP, `express.json({ limit: '2mb' })`, `mongoSanitize()`, `hpp()`, root-mounted `ABDM_CALLBACK_PATH`, global `/api/` rate limiter, `tenantResolver`, route mounts (`/api/abdm/abha` at line 443, `/api/abdm/bridge` at line 445).
  - `server/package.json` scripts: `start` (`node server.js`), `dev` (`node --watch server.js`), `clean:port`, `seed:demo`, `test` (`echo "Error: no test specified" && exit 1`).
  - Installed ABDM-relevant packages: `axios` (`^1.6.0`), `jose` (`^6.2.12`), `qrcode` (`^1.5.4`), `uuid` (`^14.0.1`), `express-rate-limit` (`^8.5.1`), `mongoose` (`^8.0.0`), `jsonwebtoken` (`^9.0.2`), `bcryptjs` (`^2.4.3`).
- **Frontend Entry (`client/`):**
  - React + Vite (`react` `^18.3.1`, `vite` `^7.2.4`, `axios` `^1.13.2`, `react-router-dom` `^7.10.1`, `react-hot-toast` `^2.6.0`, `jspdf` `^4.1.0`).
  - `client/package.json` scripts: `dev`, `start`, `shivam`, `build`, `lint`, `preview`.
  - ABDM API client: `client/src/utils/api.js` lines 2206–2220 (`abdmAPI`).

### 2.2 Git Working Tree Baseline (Pre-Existing Uncommitted Changes)
The repository is on branch `main` with pre-existing uncommitted work from LMS & AI Assistant tasks (must remain untouched):
- `client/src/pages/doctors/AIAssistant.css`, `AIAssistant.jsx`
- `client/src/pages/lab/LabBenchDashboard.css`, `LabBenchDashboard.jsx`, `LabResultEntry.css`, `LabResultModal.jsx`, `LabVerificationDashboard.jsx`
- `client/src/utils/api.js`
- `server/src/models/report.model.js`, `server/src/routes/patient.routes.js`, `server/src/routes/report.routes.js`, `server/src/utils/pdfReportGenerator.js`

### 2.3 Environment Configuration Baseline (Keys Only — Zero Secret Exposure)
- `server/.env`:
  - `ABDM_ENV [SET]`
  - `ABDM_CLIENT_ID [SET]`
  - `ABDM_CLIENT_SECRET [SET]`
  - `ABDM_X_CM_ID [SET]`
  - `ABDM_GATEWAY_BASE [SET]`
  - `ABDM_ABHA_BASE [SET]`
  - `ABDM_BRIDGE_URL [SET]`
  - `ABDM_ALLOW_UNSIGNED_CALLBACKS [SET]`
  - `ABDM_SANDBOX_FIXED_OTP [SET]`
  - `ABDM_DATAPUSH_ENABLED [SET]`
  - `ABDM_TOKEN_ENCRYPTION_KEY [SET]`
  - **`ABDM_JWKS_URL` [MISSING]** (present in `server/.env.example`, absent in `server/.env`)
  - **`ABDM_CALLBACK_PUBLIC_KEY` / `ABDM_JWT_ISSUER` / `ABDM_JWT_AUDIENCE` [NOT SET]**
- `client/.env`: `VITE_API_URL [SET]`, `VITE_ADMIN_HOST [SET]`, `VITE_BASE_DOMAIN [SET]`.

---

## 3. Existing ABDM Architecture & File-by-File Audit

### 3.1 Backend Modules (`server/src/modules/abdm/`)
1. `abdm.config.js` (167 lines) — **STATUS: `PARTIAL`**
   - Good: Clean sandbox vs production guardrails (`validateSecurityStartup()`), HTTPS checks on `parseJwksUrl()`, blocks `allowUnsignedCallbacks` automatically if `isProdOrStaging` is true.
   - Gaps: Missing `paths.onShare` (`/patient-share/v3/on-share`), PHR card/QR helpers, and configurable counter QR PHR web URL (`phrsbx.abdm.gov.in` vs `phr.abdm.gov.in`).
2. `abdm.client.js` (395 lines) — **STATUS: `PARTIAL`**
   - Good: V3 gateway session token (`POST ${gatewayBase}/gateway/v3/sessions`) with concurrency lock (`_tokenPromise`) and 1-retry on 401; IPv4 HTTPS agent; sanitized `fail()` diagnostics without logging bodies/OTPs/Aadhaar.
   - Gaps:
     - `getAbhaPublicKeyPem()` / `rsaEncrypt()` (`lines 203–221`) hardcodes `oaepHash: 'sha1'` without inspecting the `encryptionAlgorithm` field from `/v3/profile/public/certificate`.
     - `enrolByAadhaar()` (`lines 232–245`) discards `data.tokens` (`token` = `X-token`, `refreshToken` = `R-token`, `expiresIn`) and `data.txnId` / `data.message` (`This account already exist`).
     - `verifyLogin()` (`lines 257–266`) discards `data.token` / `data.tokens` / `T-token`, so profile/card/QR/mobile-update calls cannot be executed.
     - Missing M1 v3 methods: `verifyMobileOtp`/`verifyEmailOtp` (`/v3/enrollment/auth/byAbdm`), `getAddressSuggestions` (`/v3/enrollment/enrol/suggestion`), `createAbhaAddress` (`/v3/enrollment/enrol/abha-address`), `getProfile` (`/v3/profile/account`), `getQrCode`, `getAbhaCard`, `downloadAbhaCard`, `refreshUserToken`, `searchAbhaByMobile` (`/v3/profile/account/abha/search`), `requestUpdateMobileOtp` + `verifyUpdateMobileOtp` (`/v3/profile/account/request/otp`, `verify`), entire PHR web login suite (`/v3/phr/web/login/abha/search`, `request/otp`, `verify`, `profile/abha-profile`, `profile/abha/phr-card`, `profile/abha/qr-code`), and outbound Scan & Share reply (`/patient-share/v3/on-share`).
3. `abha.routes.js` (32 lines) & `abha.controller.js` (189 lines) — **STATUS: `PARTIAL`**
   - Good: `verifyToken` + strong `authorizeAbhaAccess` (explicitly denies accountant/lab/pharmacist/billing/OT roles, isolates tenants via token `hospitalId`, allows patient self-access via `PatientAuth.linkedPatientProfileId`, validates platform admins), dedicated rate limiters (`abdmOtpGenerateLimiter`, `abdmOtpGenerateUserLimiter`, `abdmOtpVerifyLimiter`, `abdmStatusLimiter`).
   - Gaps:
     - `getTargetPatientId()` (`lines 39–41, 84–87`) forces EVERY ABHA route to carry an existing MongoDB `patientId`. This architectural constraint makes **pre-registration ABHA creation/verification + demographic auto-fill + duplicate prevention before saving a patient impossible**.
     - No routes for consent recording/retrieval, multilingual consent text, OTP resend, secondary mobile verification, ABHA address suggestion/creation, ABHA card/QR download, Find by Mobile, Login by Aadhaar OTP, Login by ABHA Address, Mobile Update prompt confirmation, or Scan & Share counters/queue.
4. `abha.service.js` (496 lines) — **STATUS: `PARTIAL`**
   - Good: Dual support for Hospital (`User`) and Simple Clinic (`ClinicPatient`), atomic `AbdmTxn` claim (`ACTIVE` -> `PROCESSING`, attempt cap `5`, 45s cooldown, 15m lock, 10m TTL), non-storage of Aadhaar, tenant DB sync (`tm.User.findByIdAndUpdate`), masked ABHA returns.
   - Gaps:
     - **Protocol bug (`line 378`)**: `MOBILE_OTP` on ABHA number sets `scope = ['abha-login']` instead of `['abha-login', 'mobile-verify']` required by M1 docs.
     - **OTP Resend semantics (`lines 119–140, 151–172`)**: Official M1 mandates **60-second** cooldown (current default `45s`), **max 2 resends per flow session** (`3rd` press refuses without calling ABDM and shows `"Maximum OTP resend attempts reached. Please try again after 30 mins"`), and **resend MUST reuse the same `txnId`** (while current `startCreate`/`startLink` always generate a new `txnId` and pass `txnId: ''` on enrol OTP!).
     - **`verifyCreate` (`lines 317–321`)**: Requires mobile upfront in Step 1/2 even before UIDAI OTP verifies whether user wants Aadhaar-linked mobile or another mobile; skips secondary mobile OTP (`CRT_ABHA_109`), ignores `isNew: false`, skips `X-token` & ABHA card, skips custom ABHA address step (`CRT_ABHA_112`).
     - **`persist` (`lines 439–493`)**: Only stores `abhaNumber`, `abhaAddress`, `abhaName`, `abhaGender`, `abhaYearOfBirth`, `kycVerified` — loses `dayOfBirth`/`monthOfBirth`/`dateOfBirth`, `mobile`, `email`, `address`/`stateName`/`districtName`/`pincode`, `profilePhoto` needed to pre-fill registration forms and detect returning patients accurately (`CRT_ABHA_116`, `VRFY_ABHA_101..405`). Also if patient already exists in registration form, ABHA-sourced `name/dob/gender` are not returned as read-only demographics for UI binding.
5. `abdm.callbacks.js` (231 lines) & `abdm.inbox.processor.js` (105 lines) — **STATUS: `PARTIAL` (M1 Scan & Share `MISSING`)**
   - Good: Mounted in `app.js:321` BEFORE `generalLimiter` and `tenantResolver`; validates `X-CM-ID`, JWKS/SPKI JWT signature (via `jose`), `15m` timestamp replay window, idempotent `AbdmInbox` storage (`{ requestId, path }` unique index), and background retry worker (`startInboxWorker`).
   - Gaps:
     - `ABDM_ALLOW_UNSIGNED_CALLBACKS` is `[SET]` in `server/.env` and `ABDM_JWKS_URL` is `[MISSING]` — callback cryptographic signature verification is currently bypassed in local sandbox mode.
     - `abdmCallbackHandler` (`line 223`) always responds `202`. Official Scan & Share (`POST /api/v3/hip/patient/share`) expects **HTTP 200 ACK** before sending async `POST /api/hiecm/patient-share/v3/on-share` (202).
     - `abdm.inbox.processor.js` `ROUTES` (`lines 14–24`) does NOT handle `/\/patient\/share$/i` -> Scan & Share callbacks currently become `UNHANDLED`.
6. `hip.service.js` (541 lines) — **STATUS: `PARTIAL` (M2 oriented, M1 Scan & Share `MISSING`)**
   - Good: Supports `User` + `ClinicPatient` in `onDiscover`, `onLinkInit`, `onLinkConfirm`, `onConsentNotify`, `onAbhaDeactivate`, `onCareContextLinked`, and `AbdmLinkToken` AES-256-GCM encryption.
   - Gaps: Contains NO `onPatientShare` handler, NO Scan & Share patient auto-registration (`User` / `ClinicPatient`), NO ABHA-address revisit update logic, NO counter queue management (`metaData.context`), and NO `on-share` emission.
7. `abdm.bridge.routes.js` (60 lines), `abdm.bridge.controller.js` (36 lines), `abdm.bridge.service.js` (135 lines) — **STATUS: `PARTIAL` (Backend OK, Frontend `MISSING`)**
   - Strictly isolates platform-level Bridge URL / HIP ID management to `superadmin` / `centraladmin` (never `isPacificDemo` / hospital-scoped roles) and gives hospital admins read-only status (`GET /api/abdm/bridge/hospital`). No UI components call these endpoints yet.

### 3.2 Data Models & Tenant Isolation
1. `server/src/models/abdmTxn.model.js` — Has `flow` enum `['ENROL', 'LOGIN', 'LINK']` and `patientId` `required: true`! Blocks pre-registration ABHA flows (`patientId: null`), `SEARCH` / `MOBILE_OTP` / `PHR_LOGIN` / `UPDATE_MOBILE` flows, resend-attempt tracking (`resendCount`, `resendLockedUntil`), consent audit metadata, and encrypted temporary storage of `X-token` / `R-token` / `T-token`.
2. `server/src/models/user.model.js` (`lines 84–95, 158–159`) — Indexes `{ hospitalId: 1, 'abdm.abhaNumber': 1 }` and `{ hospitalId: 1, 'abdm.abhaAddress': 1 }` are **only `{ sparse: true }`**, NOT `{ unique: true, partialFilterExpression: { ... $type: 'string', $gt: '' } }` (unlike `clinicPatient.model.js:103-116`, which properly uses compound unique partial indexes scoped to `clinicId`).
3. `server/src/db/tenantModels.js` (`lines 19–56`) — Tenant DB `userSchema` has NO `abdm` unique partial indexes, and diverges from `user.model.js` by still declaring `email` & `aadhaarNumber` as `required: true, unique: true`, while `tenantDb.js:85` sets `autoIndex: false` (meaning master DB `User` is the primary source of truth queried by `reception.routes.js`, `labReception.routes.js`, and `patientAuth.routes.js`, with best-effort sync to tenant DB in `abha.service.js:478-486`).
4. Missing Models:
   - `AbdmConsentAgreement` (or embedded/standalone M1 registration consent audit storing exact text version, language, declarations, healthcare worker ID/name, beneficiary confirmation, timestamp, tenantId, patientId/txnId per `CRT_ABHA_102`).
   - `AbdmScanShareCounter` / `AbdmScanShareQueue` (per-hospital & per-clinic counter QR definitions `hipId + counterId`, counter URL `https://phrsbx.abdm.gov.in/share-profile?...`, active 60-minute queue entries enforcing `SHARE_PATIENT_PROFILE_702` dedup per `(hospitalId, patientId, counterId)`).

### 3.3 Patient Registration, OPD Queue & Frontend (`client/src/`)
- `ReceptionDashboard.jsx` (`lines 1991–2042, 2697–2790`):
  - Walk-in form marks **Aadhaar Number `required`** (`line 2697`) instead of keeping Aadhaar/ABHA optional/non-blocking!
  - Has **no ABHA pre-registration gateway** before Patient Identity & KYC card (`Create ABHA` | `Login with ABHA Number` | `Login with ABHA Address` | `Find ABHA by Mobile` | `Login with Aadhaar OTP` | `Skip ABHA`), does not pre-fill demographics (`firstName, lastName, dob/age, gender, mobile, address`), and does not lock `name/dob/gender` read-only when ABHA-populated.
- `client/src/pages/patient/UnifiedPatientProfile.jsx` (`line 905`) & `ClinicPatientProfile.jsx` (`lines 45–135, 555`):
  - Render `<AbdmSection />` post-registration. Note: `UnifiedPatientProfile.jsx` lacks the client-side RBAC check wrapper present on `ClinicPatientProfile.jsx:47-60` (relying on backend `403`, which isn't hidden on UI for denied roles on `UnifiedPatientProfile`).
- `client/src/components/abdm/AbdmSection.jsx` (`471 lines`):
  - Only offers `Link Existing ABHA` (14-digit ABHA number only) and `Create ABHA` (simplified 2-step form).
  - Completely lacks M1 mandatory UX contracts (verbatim consent, masked Aadhaar preview, invalid Aadhaar pre-call check `"Aadhaar Number is not valid"`, 60s countdown + max 2 resends + lock message `"Maximum OTP resend attempts reached. Please try again after 30 mins"`, inline ABDM error retry on same OTP screen, secondary mobile verification, ABHA address suggestions + live rule indicators + `"ABHA address already exists."`, `isNew: false` continuation, ABHA Card/QR viewer & PNG/PDF download, Mobile Yes/No update modal, Find-by-Mobile list, Login-by-Aadhaar `ABDM-1114` redirect, Login-by-ABHA-Address dynamic `authMethods`, and Scan & Share Queue/Counter QR monitor).
- **Simple Clinic Integration (`clinic.routes.js:394` & clinic registration UI):**
  - `ClinicPatient` already supports ABHA schema & unique partial indexes (`clinicPatient.model.js:31-43, 103-116`), and `abha.service.js` / `hip.service.js` handle `ClinicPatient`, but **clinic walk-in registration & queue (`POST /api/clinic/patients`)** need the same pre-registration ABHA gateway + Scan & Share routing when `hospital.clinicType === 'clinic'`.

### 3.4 Existing Tests & Verification Baseline
- `server/test/test_abdm_m1_suite.js`, `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`:
  - Inspected via source read: all 3 scripts call `await connectDB()` against `server/.env` `MONGODB_URL` and mutate documents (e.g. `test_abdm_bundle_integration.js:66-125` creates `'ABDM Test Hospital'`, test users, and runs `AbdmInbox.deleteMany`). Per Phase 0 safety constraints ("NEVER delete or reset MongoDB"), **DB-mutating test scripts were NOT executed during Phase 0/1**.
  - Read-only syntax check run on all 11 files in `server/src/modules/abdm/`: `SYNTAX_OK 11 abdm files`.
- `postman/Medical365_ABDM_M1_Phase1A.postman_collection.json`: Covers RBAC/cooldown/lockout checks for the initial `/api/abdm/abha/*` and `/api/abdm/bridge/*` foundation only; lacks M1 Groups 1–7 end-to-end collection coverage.

---

## 4. Blockers Identified Before Phase 2+ Implementation & Sandbox Run
1. **No Live Gateway / UIDAI / PHR App Testing in Phase 0–1 (Environment/Human Dependency):** Live M1 sandbox verification requires a human tester with real Aadhaar OTP + ABDM Sandbox PHR App (official `run.md` rule) and a public HTTPS URL (`ABDM_BRIDGE_URL`) reachable by ABDM gateway for `/api/v3/hip/patient/share` callbacks.
2. **Missing `ABDM_JWKS_URL` in `server/.env`:** While `ABDM_ALLOW_UNSIGNED_CALLBACKS` is currently `[SET]` for local sandbox tests, production/staging requires `ABDM_JWKS_URL` (or `ABDM_CALLBACK_PUBLIC_KEY`). Sandbox JWKS URL must be confirmed during bridge verification before enabling strict callback verification in sandbox/prod.
3. **Database Migration Consideration (`user.model.js`):** Upgrading `{ hospitalId: 1, 'abdm.abhaNumber': 1 }` and `abhaAddress` on `User` from `{ sparse: true }` to compound `{ unique: true, partialFilterExpression }` requires checking whether existing dev/test databases already hold duplicate/null strings on `abdm.abhaNumber` / `abdm.abhaAddress`.
4. **Confirming `expiry` unit on `/patient-share/v3/on-share`:** Official `scan-and-share.md` states `expiry` is a number representing 60-minute validity (unit — seconds `3600` vs epoch ms vs minutes `60` — must be confirmed against ABDM Sandbox Swagger / onboarding test response when live sandbox testing runs in Phase 5).
