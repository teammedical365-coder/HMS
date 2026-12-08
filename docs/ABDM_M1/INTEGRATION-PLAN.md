# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (M1) Integration Plan

- **Entity Type:** `PRIVATE`
- **Multi-Tenant Scope:** ALL hospitals (`clinicType: 'hospital'`, `User`) & ALL simple clinics (`clinicType: 'clinic'`, `ClinicPatient`) — never restricted to any single tenant
- **Official Specification Source:** `C:\Users\win10\Downloads\docs.abdm.gov.in-docs-hiecm-v3-milestones-m1-1796105332885\` (`documents\abdm-m1.tar.gz`, catalogue snapshot `2026-09-16`)
- **Current Gate:** Phase 0 & Phase 1 Complete — **STOPPED awaiting explicit user approval before modifying any code**
- **Tracker File Path:** `docs/ABDM_M1/INTEGRATION-PLAN.md` (alongside companion docs in `docs/ABDM_M1/`)

---

## 1. Executive Summary

Medical365 HMS has an existing ABDM v3 foundation (`server/src/modules/abdm/*`, `server/src/models/abdm*.model.js`, `AbdmSection.jsx`), including Gateway session authentication, `AbdmLinkToken` AES-256-GCM encryption, RBAC guards on ABHA & Bridge routes, root-mounted callback verification + `AbdmInbox`, and basic post-registration link/create for an existing `patientId`.

To achieve full **ABDM HIE-CM v3 Milestone 1 (PRIVATE Entity)** certification readiness across **all Medical365 hospitals and clinics**, we must close the gap across **all 7 mandatory PRIVATE groups (31 unconditional + 1 conditional = 32 test cases)**:
1. Introduce **pre-registration ABHA session flows** (Create ABHA, Login with ABHA Number, Login with ABHA Address, Find by Mobile, Login with Aadhaar OTP) before creating a `User` or `ClinicPatient`, auto-filling registration forms with **read-only** Aadhaar-derived fields (`name`, `dob`, `gender`) while keeping ABHA non-blocking.
2. Add compliant **verbatim v1.4 Consent**, multilingual toggle, strict pre-call validation, **60s / 2-resend OTP timer with `txnId` reuse**, secondary communication-mobile OTP, **`isNew: false` continuation**, ABHA address suggestions + validation, ABHA Card/QR retrieval & download, and Yes/No ABHA mobile update.
3. Enforce strict **1:1 ABHA <-> Patient ID uniqueness per tenant** across `User` (upgrading non-unique sparse indexes to compound unique partial indexes) and `ClinicPatient`, including returning-patient & side-by-side comparison screens.
4. Implement **Scan and Share (`/api/v3/hip/patient/share` HTTP `200` ACK + `/patient-share/v3/on-share` `202`)** with per-counter QR codes, zero-click patient auto-registration, revisit ABHA-address updates, and counter queue deduplication.
5. Add **Central Admin & Hospital Admin Bridge/HIP/Scan-Share management UI**, preserving tenant isolation and white-label hospital branding.

---

## 2. Repository & Environment Baseline (Phase 0 Findings)

- **Workspace Root:** `d:\Medical365 Project\HMS` (`main` branch; pre-existing uncommitted LMS & AI Assistant changes exist in `server/` and `client/` and must remain untouched).
- **Backend Entry (`server/server.js`, `server/src/app.js`):**
  - Express `4.18.2`, Mongoose `8.0.0`, `jose` `^6.2.12`, `qrcode` `^1.5.4`, `axios` `^1.6.0`, `uuid` `^14.0.1`, `express-rate-limit` `^8.5.1`.
  - Scripts in `server/package.json`: `start`, `dev`, `clean:port`, `seed:demo`, `test` (placeholder exit 1; custom scripts live in `server/test/`).
  - ABDM Startup Guard: `abdm.config.js:validateSecurityStartup()` runs before Express/Mongo start (`server.js:21`).
  - ABDM Inbox Worker: `abdm.inbox.processor.js:startInboxWorker()` runs after Mongo connects (`server.js:199`).
  - Route Mounts (`app.js:321, 443, 445`): Callbacks at root `ABDM_CALLBACK_PATH` (before `generalLimiter` and `tenantResolver`); `/api/abdm/abha`; `/api/abdm/bridge`.
- **Frontend Entry (`client/`):**
  - React `18.3.1`, Vite `7.2.4`, `axios` `^1.13.2`, `react-hot-toast` `^2.6.0`, `jspdf` `^4.1.0`.
  - `client/src/utils/api.js` (`abdmAPI`), `client/src/components/abdm/AbdmSection.jsx`, `client/src/pages/patient/UnifiedPatientProfile.jsx`, `client/src/pages/patient/ClinicPatientProfile.jsx`, `client/src/pages/reception/ReceptionDashboard.jsx`.
- **Environment Variable Presence (Keys Only — Zero Secret Exposure):**
  - `server/.env`: `ABDM_ENV`, `ABDM_CLIENT_ID`, `ABDM_CLIENT_SECRET`, `ABDM_X_CM_ID`, `ABDM_GATEWAY_BASE`, `ABDM_ABHA_BASE`, `ABDM_BRIDGE_URL`, `ABDM_ALLOW_UNSIGNED_CALLBACKS`, `ABDM_SANDBOX_FIXED_OTP`, `ABDM_DATAPUSH_ENABLED`, `ABDM_TOKEN_ENCRYPTION_KEY` = **[SET]**.
  - **Gap:** `ABDM_JWKS_URL` is **[MISSING]** from `server/.env` (required in staging/production, fallback bypass currently opted in for local sandbox).
  - `client/.env`: `VITE_API_URL`, `VITE_ADMIN_HOST`, `VITE_BASE_DOMAIN` = **[SET]**.

---

## 3. Official ABDM M1 Scope Matrix (PRIVATE Entity)

### 3.1 Mandatory PRIVATE Functionalities (Groups 1–7)

| # | Functionality Group | Official Test Case IDs | Mandatory Count | HMS Audit Status |
|---|---|---|---|---|
| 1 | Create ABHA by Aadhaar OTP | `CRT_ABHA_101`, `102`, `104`, `105`, `106`, `107`, `108`, `109`, `112` (conditional), `113`, `114`, `116` | 11 + 1 cond. | `PARTIAL` |
| 2 | Log in with ABHA Number *(+ embedded mobile update in `VRFY_ABHA_101`/`201`)* | `VRFY_ABHA_101`, `VRFY_ABHA_201` | 2 | `PARTIAL` (**Bug** at `abha.service.js:378`) |
| 3 | Log in with ABHA Address | `VRFY_ABHA_102`, `VRFY_ABHA_202` | 2 | `MISSING` |
| 4 | Find a Forgotten ABHA by Mobile | `VRFY_ABHA_301`, `302`, `303`, `304`, `305`, `306`, `307`, `308` | 8 | `MISSING` |
| 5 | Log in with Aadhaar OTP | `VRFY_ABHA_401`, `402`, `403`, `404`, `405` | 5 | `MISSING` |
| 6 | Link One ABHA Number to One Unique Patient Record | `TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER` | 1 | `PARTIAL` |
| 7 | Scan and Share at a Counter | `SHARE_PATIENT_PROFILE_701`, `SHARE_PATIENT_PROFILE_702` | 2 | `MISSING` |
| — | **TOTAL MANDATORY PRIVATE** | **Groups 1–7** | **31 unconditional + 1 conditional = 32** | **`0 COMPLETE / 3 PARTIAL / 4 MISSING`** |

### 3.2 Optional Functionalities (`applies: all`, `mandatory: none` for PRIVATE)
- Group 1 optional subsets: `CRT_ABHA_103` (Multilingual consent — recommended/easy to include for Hindi/English toggle), `CRT_ABHA_115` (Integrator custom card fallback — HMS passes via `CRT_ABHA_114` official ABHA card).
- Group 8: `update-mobile` (`PROF_ABHA_601`) standalone — optional standalone, though its exact `/v3/profile/account/request/otp` + `verify` endpoints ARE required inside mandatory `VRFY_ABHA_101` & `VRFY_ABHA_201`.
- Groups 9–15: `read-abha-qr` (`VRFY_ABHA_501`), Face Auth (`create`/`find`), Biometric (`create`/`find`/`login`), Driving Licence (`create-abha-driving-licence`). Excluded from core M1 private mandate unless requested separately.

### 3.3 Out-of-Scope Functionalities (`not applicable: government only`)
- Group 16: `create-abha-demo-auth` (`CRT_ABHA_301..309`) -> `NA (Government Only)`
- Group 17: `find-abha-benefit` (`VRFY_ABHA_701`) -> `NA (Government Only)`

---

## 4. Module-by-Module Implementation Tracker

| Workstream ID | Module / Capability | Target Status Now | Exit Condition |
|---|---|---|---|
| **WS-01** | Core Client Fixes & Token Vault (`abdm.config.js`, `abdm.client.js`, `abdmTxn.model.js`) | `COMPLETE` (Phase 2) | Dynamic `encryptionAlgorithm` in `rsaEncrypt`; `X-token`/`R-token` encrypted storage; `'mobile-verify'` scope fix; `paths.onShare` & all M1 v3 client methods implemented + unit-tested (isolated `13/13` pass; live sandbox calls remain Phase 5). |
| **WS-02** | Consent Architecture & Storage (`AbdmConsentAgreement`, multilingual v1.4 consent UI) | `PARTIAL` (Backend Model `COMPLETE`, Phase 4 UI `MISSING`) | `abdmConsentAgreement.model.js` implemented & tested for v1.4 `PRIVATE` immutability; HTTP consent endpoints & multilingual frontend screen remain Phase 3/4. |
| **WS-03** | Pre-Registration & Linked ABHA Service + Controller (`abha.service.js`, `abha.controller.js`, `abha.routes.js`, `rateLimiter.js`) | `PARTIAL` (Phase 2 Hardening `COMPLETE`, Phase 3 Endpoints Pending) | Fixed `MOBILE_OTP` scope, `60s` cooldown / `2` resend cap (`30m` lock), session-scoped rate limits & encrypted token persistence; pre-registration routes & M1 Groups 3–5 handlers remain Phase 3. |
| **WS-04** | Database Uniqueness & 1:1 Enforcement (`user.model.js`, `clinicPatient.model.js`, `tenantModels.js`, `migrate-abdm-unique-indexes.js`) | `PARTIAL` (App Guards & Migration Script `COMPLETE`, Live Atlas `--apply` Pending IP Whitelist) | App-layer 1:1 `pre('save')` + `assertUniqueAbdmMapping` active across `User` & `ClinicPatient`; `migrate-abdm-unique-indexes.js` ready to drop legacy sparse indexes and create partial unique indexes after live Atlas duplicate scan; registration route hooks remain Phase 3. |
| **WS-05** | Scan and Share Engine (`abdm.callbacks.js`, `abdm.inbox.processor.js`, `hip.service.js`, `AbdmScanShareCounter`, `AbdmScanShareQueue`, `abdm.scanShare.routes.js`) | `MISSING` | HTTP `200` ACK on `/api/v3/hip/patient/share`; async patient match / auto-create (`User` or `ClinicPatient`) + ABHA address revisit update; counter-scoped active queue dedup; outbound `on-share` `202` with `tokenNumber`, `expiry`, `requestId`; counter QR generator API. |
| **WS-06** | Frontend ABHA Wizard, Registration Pre-Fill, Profile Cards, Scan & Share Queue, Admin Bridge UI | `PARTIAL` | Reusable `<AbdmGatewayWidget />` integrated BEFORE manual entry in Reception Walk-In & Clinic Registration (with non-blocking Skip + read-only `name/dob/gender`), enhanced `<AbdmSection />` with Card/QR download, Scan & Share Counter QR & Live Queue panel, Central/Hospital Admin Bridge & HIP setup panels, RBAC parity on `UnifiedPatientProfile`. |
| **WS-07** | Automated M1 Test Suite, Security Regression, Postman Collection, Workbook/Verification Run | `UNVERIFIED` | Automated mocked unit/integration tests pass with 0 failures; Postman updated; human-assisted live sandbox test log completed when tester + public callback are available. |

---

## 5. Multi-Tenant & Clinic Architecture Design

1. **Tenant Resolution & Strict Context Isolation:**
   - Authenticated routes (`/api/abdm/abha/*`, `/api/abdm/scan-share/*`, `/api/abdm/bridge/*`) derive `hospitalId` strictly from the verified JWT (`req.user.hospitalId` — never `req.body.hospitalId` except for verified platform admins with `!req.user.hospitalId && !req.user.isPacificDemo && !req.user.isDemoAccount`).
   - Pre-registration `AbdmTxn` sessions bind `{ sessionId, txnId, flow, hospitalId, clinicType, actorUserId, patientModel, consentRecordId }`. All session lookup/verify/card/resolve endpoints query by `{ sessionId, hospitalId }` + ownership/role checks so cross-tenant session hijacking is impossible.
2. **Hospital (`User`) vs Simple Clinic (`ClinicPatient`) Parity:**
   - Every ABHA service helper checks `hospital.clinicType === 'clinic'`:
     - Hospitals use `User` (`hospitalId`), generate MRN via hospital smart MRN (`<CODE>-M365-NNN`), and mirror `abdm` updates into `getTenantModels(tenantDb).User`.
     - Simple Clinics use `ClinicPatient` (`clinicId`), generate `patientUid` (`<CLINIC_CODE>-NNN`), with legacy fallback only when `User` holds clinic patient records.
   - Scan & Share auto-registration uses `Hospital.findOne({ 'abdm.hipId': hipId, isActive: true })` to resolve tenant AND routes new/returning patient creation to `ClinicPatient` when `hospital.clinicType === 'clinic'` or `User` when `clinicType === 'hospital'`.
3. **White-Label Branding Preservation:**
   - New frontend ABHA/Scan&Share/Bridge components use existing Medical365 CSS variables (`BrandingContext` / card styling) without hardcoding `"Pacific Hospital"` or overriding tenant themes. Displayed QR posters use each hospital's own `hipId`, facility name, logo, and counter label.

---

## 6. Database Schema & Index Plan

1. **`server/src/models/user.model.js`:**
   - Extend `abdm` subdocument cleanly (non-breaking optional fields) with `dayOfBirth`, `monthOfBirth`, `fullDob`, `abhaMobile`, `abhaAddressList: [String]`, `profilePhotoUrl`, `lastSyncedAt`.
   - Upgrade indexes (`lines 158–159`) from `{ sparse: true }` to:
     - `userSchema.index({ hospitalId: 1, 'abdm.abhaNumber': 1 }, { unique: true, partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } } });`
     - `userSchema.index({ hospitalId: 1, 'abdm.abhaAddress': 1 }, { unique: true, partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } } });`
   - Run non-destructive duplicate check script on target DB before creating unique index (`E11000` safety).
2. **`server/src/models/clinicPatient.model.js`:**
   - Keep existing compound unique partial indexes (`lines 103–116`); add matching optional metadata fields (`dayOfBirth`, `monthOfBirth`, `abhaMobile`, `lastSyncedAt`).
3. **`server/src/db/tenantModels.js`:**
   - Sync `abdm` subdocument shape so `tm.User.findByIdAndUpdate` preserves all synced metadata cleanly without validation errors.
4. **`server/src/models/abdmTxn.model.js`:**
   - Make `patientId` optional (`default: null`) to allow pre-registration ABHA sessions (`sessionId` unique index + TTL auto-cleanup `20m`).
   - Expand `flow` enum: `['ENROL', 'ENROL_MOBILE', 'ENROL_EMAIL', 'LOGIN', 'LOGIN_AADHAAR', 'LOGIN_MOBILE', 'LOGIN_PHR', 'SEARCH_MOBILE', 'UPDATE_MOBILE', 'LINK']`.
   - Add fields: `sessionId`, `resendCount` (`default: 0`), `maxResends` (`default: 2`), `resendLockedUntil` (`Date`), `encryptedXToken` (`String`, AES-256-GCM), `encryptedRToken` (`String`, AES-256-GCM), `tokenExpiresAt`, `consentAgreementId`, `profileSnapshot` (sanitized non-Aadhaar demographic summary returned after OTP verify).
5. **New Model `server/src/models/abdmConsentAgreement.model.js`:**
   - Stores `{ hospitalId, patientId, patientModel, sessionId, flow, language, consentCode: 'abha-enrollment', consentVersion: '1.4', entityType: 'PRIVATE', declarations: [Boolean x5], workerUserId, workerName, workerConfirmed, workerConfirmedAt, beneficiaryName, beneficiaryConfirmed, beneficiaryConfirmedAt, ipAddress, userAgent }`.
6. **New Models `server/src/models/abdmScanShareCounter.model.js` & `abdmScanShareQueue.model.js`:**
   - `AbdmScanShareCounter`: `{ hospitalId, hipId, counterId, counterName, department, isActive, qrUrl, createdBy }` with unique `{ hospitalId: 1, counterId: 1 }` and `{ hipId: 1, counterId: 1 }`.
   - `AbdmScanShareQueue`: `{ hospitalId, hipId, counterId, patientId, patientModel, abhaNumber, abhaAddress, tokenNumber, shareRequestId, status: ['ACTIVE','COMPLETED','CANCELLED','EXPIRED'], issuedAt, expiresAt, patientSnapshot }` with active lookup index `{ hospitalId: 1, patientId: 1, counterId: 1, status: 1 }`.

---

## 7. Backend Refactor & New Route Design (`server/src/modules/abdm/`)

1. **`abdm.config.js` & `abdm.client.js`:**
   - Add `paths.onShare: '/patient-share/v3/on-share'` and `phrWebBase` (`https://phrsbx.abdm.gov.in` in sandbox vs `https://phr.abdm.gov.in` in production).
   - Parse `encryptionAlgorithm` from `/v3/profile/public/certificate` response and select OAEP hash dynamically (`sha1` default / `sha256` if specified).
   - Return `tokens` (`X-token`, `R-token`, `T-token`, `expiresIn`), `txnId`, `isNew`, and `message` in `enrolByAadhaar()` and `verifyLogin()`.
   - Fix `scope` for ABHA-number Mobile OTP (`['abha-login', 'mobile-verify']`).
   - Implement missing M1 client calls (mobile/email secondary OTP & verify, `getAddressSuggestions`, `createAbhaAddress`, `getAbhaProfile`, `getAbhaQrCode`, `getAbhaCard`, `downloadAbhaCard`, `refreshUserToken`, `searchAbhaByMobile`, `requestUpdateMobileOtp`, `verifyUpdateMobileOtp`, `searchPhrAbhaAddress`, `requestPhrLoginOtp`, `verifyPhrLogin`, `getPhrProfile`, `getPhrCard`, `getPhrQrCode`, `sendPatientOnShare`).
2. **`abha.service.js`, `abha.controller.js`, `abha.routes.js`:**
   - Keep existing `/status/:patientId`, `/link/start`, `/link/verify`, `/create/start`, `/create/verify` routes working cleanly for backward compatibility while fixing the `MOBILE_OTP` scope bug and 60s/2-resend contract.
   - Add pre-registration & M1 full-workflow endpoints under `/api/abdm/abha/` (protected by `verifyToken`, RBAC excluding patient-id requirement ONLY for staff registration/self-onboarding roles):
     - `GET /consent-template` & `POST /consent`
     - `POST /session/create/request-otp`, `POST /session/create/verify-otp`, `POST /session/create/mobile/request-otp`, `POST /session/create/mobile/verify-otp`, `GET /session/:sessionId/address-suggestions`, `POST /session/:sessionId/abha-address`
     - `POST /session/login/abha-number/request-otp`, `POST /session/login/abha-number/verify-otp`
     - `POST /session/login/abha-address/search`, `POST /session/login/abha-address/request-otp`, `POST /session/login/abha-address/verify-otp`
     - `POST /session/find-mobile/search`, `POST /session/find-mobile/request-otp`, `POST /session/find-mobile/verify-otp`
     - `POST /session/login/aadhaar/request-otp`, `POST /session/login/aadhaar/verify-otp`
     - `POST /session/:sessionId/resend-otp` (enforces 60s wait, max 2 resends reusing `txnId`, `"Maximum OTP resend attempts reached. Please try again after 30 mins"`)
     - `GET /session/:sessionId/card`, `GET /session/:sessionId/qr`, `POST /session/:sessionId/update-mobile/request-otp`, `POST /session/:sessionId/update-mobile/verify-otp`, `POST /session/:sessionId/resolve-patient` (returning match / 1:1 check / side-by-side comparison / link-on-save)
     - `GET /patients/:patientId/card` (for already linked patients if fresh `X-token` active or clean prompt)
3. **Registration Uniqueness Guard (`reception.routes.js`, `clinic.routes.js`, `labReception.routes.js`):**
   - Accept optional verified `abdmSessionId` during walk-in / clinic registration (`POST /api/reception/register`, `POST /api/clinic/patients`) so when a patient registers via ABHA pre-fill:
     - Server verifies the claimed `abdmSessionId` belongs to the operator & tenant and is `VERIFIED`.
     - Server looks up `(hospitalId/clinicId, abdm.abhaNumber)` FIRST (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`).
     - If already linked, returns existing patient ID cleanly rather than creating a duplicate row.
     - Otherwise creates patient with ABHA credentials + read-only Aadhaar demographics (`name`, `dob`, `gender`) and marks the `abdmSessionId` consumed.
4. **Scan and Share Engine (`abdm.callbacks.js`, `abdm.inbox.processor.js`, `hip.service.js`, `abdm.scanShare.routes.js`):**
   - Update `abdmCallbackHandler` so `/\/patient\/share$/i` returns HTTP `200` `{ status: 'ACK', requestId }` immediately after validating signature/headers/timestamp and persisting idempotent `AbdmInbox`.
   - Add `/\/patient\/share$/i -> 'onPatientShare'` in `abdm.inbox.processor.js`.
   - Implement `hip.service.js:onPatientShare({ hospital, hipId, requestId, body })`:
     - Extract `intent`, `metaData.context` (`counterId`), `profile.patient` (`abhaNumber`, `abhaAddress`, `name`, `gender`, `yearOfBirth`, `monthOfBirth`, `dayOfBirth`, `phoneNumber`, `address`).
     - Match within `hospital._id` ONLY (`User` or `ClinicPatient` based on `hospital.clinicType`): match on `abhaNumber`, `(phone + name + gender)`, or `abhaAddress`.
     - If found: reuse existing Patient ID; if `abhaAddress` differs from stored address, update `abdm.abhaAddress` on SAME patient record (`SHARE_PATIENT_PROFILE_702` step 2).
     - If not found: auto-create `User` (via smart MRN) or `ClinicPatient` (via `patientUid`) with zero manual input (`SHARE_PATIENT_PROFILE_701`).
     - Queue handling (`AbdmScanShareQueue`): check active entry for `(hospitalId, patient._id, counterId)` where `status: 'ACTIVE'` and `expiresAt > now`. If active on SAME counter -> keep existing queue association (no duplicate queue row; per rules issue/keep counter token). If new or DIFFERENT counter -> issue sequential daily counter `tokenNumber` & create queue entry with 60-minute `expiresAt`.
     - Reply `POST {gatewayBase}/patient-share/v3/on-share` with `X-HIP-ID: hipId`, `acknowledgement: { status: 'SUCCESS', abhaAddress, profile: { context: counterId, tokenNumber, expiry } }`, `response: { requestId }` (`202` expected).
     - Emit live tenant Socket.IO update (`hospital_${hospital._id}`, event `abdm:scan_share_checkin`).

---

## 8. Frontend UI / UX Plan (`client/src/`)

1. **`AbdmConsentStep.jsx`:**
   - Displays official verbatim T&Cs (`code: 'abha-enrollment'`, `version: '1.4'`) + consent language with `"government"` removed (PRIVATE) + 5 individual declaration checkboxes + 2 dynamic confirmations (logged-in staff username + patient name) + English/Hindi toggle (`CRT_ABHA_103`). Disables Aadhaar submission until explicitly agreed. Note on checkbox `#2`: informs user if alternate document (DL) optional mode is unavailable in current workflow.
2. **`AbdmOtpPanel.jsx`:**
   - Shared reusable OTP component implementing: masked mobile prompt from API (`*******XXXX`), strict 6-digit numeric validation enabling Verify at 6 chars, inline ABDM error display keeping Aadhaar/`txnId` intact, **60s countdown timer** disabling Resend, max **2 resends**, and exact lock alert `"Maximum OTP resend attempts reached. Please try again after 30 mins"` on 3rd attempt.
3. **`AbdmGatewayModal.jsx` & Registration Integration (`ReceptionDashboard.jsx` & Clinic Registration):**
   - Places non-blocking **ABDM / ABHA Quick-Start Bar** BEFORE Step 1 in Patient Walk-In Registration & Clinic Patient Registration (`Create ABHA` | `Login via ABHA Number` | `Login via ABHA Address` | `Find by Mobile` | `Login via Aadhaar OTP` | `Skip ABHA`).
   - Makes Aadhaar input optional on walk-in registration (preserving non-blocking registration rule!).
   - When ABHA creation/login returns a verified `ABHAProfile`:
     - Auto-populates `firstName`, `lastName`, `dob`/`age`, `gender`, `mobile`, `address`, `city`, `state`, `zipCode`, `avatar/photo`.
     - Locks `firstName`/`lastName`/`dob`/`age`/`gender` **read-only** (`readOnly` / disabled with clear verified badge) while leaving `address`, `email`, `mobile`, `state`, `district`, `city` editable.
     - Displays side-by-side comparison modal (`VRFY_ABHA_308` / `TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`) if matching `abhaNumber` or returning-patient match already exists in HMIS, allowing operator to open/link the existing Patient ID instead of duplicating.
     - Displays Yes/No Mobile Update dialog (`VRFY_ABHA_101`/`201`) when HMS mobile differs from ABHA mobile.
4. **Enhanced `AbdmSection.jsx` & `UnifiedPatientProfile.jsx` / `ClinicPatientProfile.jsx`:**
   - Adds all 5 M1 journeys post-registration too + **View & Download Official ABHA Card (PNG/PDF)** + QR display (`CRT_ABHA_114`) + non-KYC clear message + client-side RBAC visibility helper on `UnifiedPatientProfile.jsx`.
5. **Scan & Share Panel (`ScanShareDesk.jsx`) & Admin Bridge Setup Panel (`AbdmBridgeAdminPanel.jsx`):**
   - Reception/Clinic Desk tab: Counter management (Counter 1, Counter 2, etc.), printable counter QR posters (`qrcode` PNG), live incoming Scan & Share token queue with Complete / Close Queue Entry button (to support `SHARE_PATIENT_PROFILE_702` revisit testing) and 1-click "Start Consultation / Book Visit" linking to patient.
   - Central Admin panel: Configure/Verify Bridge URL (`probe`, `patch /url`, `verify`), assign per-hospital & per-clinic `hipId` (`PUT /hospitals/:hospitalId/hip`).
   - Hospital Admin panel: Read-only HIP status + Scan & Share counter configuration for own hospital only.

---

## 9. Security & Privacy Hardening Plan

- **SEC-01:** Add `ABDM_JWKS_URL` checklist & sandbox verification test; fail closed in prod/staging if missing (`already enforced in abdm.config.js`).
- **SEC-02:** Parse `encryptionAlgorithm` dynamically from `/v3/profile/public/certificate` before running `crypto.publicEncrypt`.
- **SEC-03:** Upgrade `user.model.js` ABDM indexes to unique compound partial indexes (`hospitalId`, `abdm.abhaNumber`) and (`hospitalId`, `abdm.abhaAddress`) with pre-migration duplicate scan.
- **SEC-04:** Encrypt all temporary M1 user `X-token`/`R-token`/`T-token` inside `AbdmTxn` using AES-256-GCM (`AbdmLinkToken.encryptToken`) and NEVER send raw tokens to the browser.
- **SEC-05:** Fix `scope: ['abha-login', 'mobile-verify']` on ABHA-number Mobile OTP.
- **SEC-06:** Enforce server-side `60s` cooldown + `2` max resends (`30m` lock) + session-scoped rate limiting (`hospitalId:userId:sessionId`).
- **SEC-07:** Unify RBAC UI visibility check across `UnifiedPatientProfile`, `ClinicPatientProfile`, and `ReceptionDashboard`.
- **SEC-08 / SEC-09:** HTTP `200` ACK on verified `/api/v3/hip/patient/share` callbacks after full JWT + `X-CM-ID` + replay + idempotency checks; zero logging/storage of raw Aadhaar or OTPs from ABHA flows.

---

## 10. Official Error Handling & Exact UI Contract Rules

- **Strict Pre-Call Validation Messages:**
  - Bad Aadhaar -> `"Aadhaar Number is not valid"` (no ABDM call).
  - Bad Mobile -> `"Please enter a valid mobile number."` (no ABDM call).
  - 3rd OTP Resend -> `"Maximum OTP resend attempts reached. Please try again after 30 mins"` (no ABDM call).
  - Find-by-mobile empty -> `"ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number."`
  - Duplicate ABHA address -> `"ABHA address already exists."` (with choices: proceed with existing or pick new).
  - Duplicate ABHA link in HMIS -> `"This ABHA profile is already linked to HMIS Beneficiary ID."` (showing existing MRN/UID & comparison card).
- **ABDM Error Passthrough:** Never mask official gateway error descriptions (`ABDM-1204` invalid OTP, `ABDM-1114` user not found on verify, expired OTP, etc.) behind generic `"Something went wrong"` alerts; always allow retry on the same screen keeping `txnId` intact.
- **`ABDM-1114` Rule:** Only treated as "no ABHA exists" -> triggers smooth Create ABHA option keeping the already-entered Aadhaar number intact.

---

## 11. Documentation & Deliverables Inventory (`docs/ABDM_M1/`)

- `docs/ABDM_M1/AUDIT-REPORT.md` — `COMPLETE` (Phase 0 & 1)
- `docs/ABDM_M1/INTEGRATION-PLAN.md` — `COMPLETE` (this 16-section master plan & status tracker)
- `docs/ABDM_M1/API-MAPPING.md` — `COMPLETE` (official M1 v3 URLs, bodies, headers -> HMS endpoints)
- `docs/ABDM_M1/SECURITY-REVIEW.md` — `COMPLETE` (9 security/privacy findings & mitigations)
- `docs/ABDM_M1/TEST-CASES.md` — `COMPLETE` (all 32 mandatory PRIVATE cases + negative/tenant/clinic cases)
- `docs/ABDM_M1/IMPLEMENTATION-LOG.md` — `COMPLETE` (Phase 0 & 1 recorded; Phase 2–6 log entries queued)
- `docs/ABDM_M1/FINAL-VERIFICATION-REPORT.md` — `PENDING` (initialized for Phase 5 & 6 execution)

---

## 12. Phased Implementation Roadmap (Post-Approval)

1. **Phase 2 — Security Hardening, Config & Core Client/Schema Upgrades:**
   - Update `abdm.config.js`, `abdm.client.js` (dynamic cert algo, token extraction, `'mobile-verify'` fix, all missing M1 v3 endpoints), `abdmTxn.model.js`, `user.model.js` unique partial indexes (with duplicate scan script), `clinicPatient.model.js`, `tenantModels.js`, `abdmConsentAgreement.model.js`, `rateLimiter.js`.
2. **Phase 3 — Backend Pre-Reg & Linked ABHA Services/Routes (Groups 1–6) + Scan & Share Engine (Group 7):**
   - Expand `abha.service.js`, `abha.controller.js`, `abha.routes.js`; wire uniqueness checks into `reception.routes.js`, `clinic.routes.js`, `labReception.routes.js`; implement `abdm.callbacks.js` (`200` ACK for share), `abdm.inbox.processor.js` (`/patient/share$`), `hip.service.js:onPatientShare()`, `AbdmScanShareCounter`, `AbdmScanShareQueue`, and `abdm.scanShare.routes.js`.
3. **Phase 4 — Frontend UI Components & Integrations:**
   - Build Consent step, OTP timer/resend component, 5-flow ABHA Gateway wizard, read-only registration pre-fill in `ReceptionDashboard.jsx` & Clinic patient registration, ABHA Card/QR viewer & downloader in `AbdmSection.jsx`, `ScanShareDesk.jsx`, `AbdmBridgeAdminPanel.jsx`.
4. **Phase 5 — Automated Tests, Postman & Controlled Sandbox/Human Verification:**
   - Write & run mocked/isolated unit & HTTP integration tests covering all 32 mandatory scenarios, tenant isolation, ClinicPatient, security redaction, and Scan & Share replay/revisit rules (without deleting production DB data!); update Postman collections; run live sandbox tests alongside tester (human OTP / PHR app) where public callback URL is active.
5. **Phase 6 — Final Documentation & Verification Sign-Off:**
   - Update `FINAL-VERIFICATION-REPORT.md`, `AUDIT-REPORT.md`, `IMPLEMENTATION-LOG.md`, and `INTEGRATION-PLAN.md` statuses with exact command outputs and coverage metrics.

---

## 13. Verification Strategy & Acceptance Criteria

- **Static & Unit Tests (Mocked ABDM Gateway / Isolated Express + Memory or Dedicated Test DB):**
  - Validate RSA dynamic OAEP selection, encrypted `X-token`/`R-token` roundtrip, scope payloads, pre-call Aadhaar/mobile validation, 60s resend cooldown + 2-resend lock, `ABDM-1114` handling, `isNew: false` continuation, 1:1 ABHA DB uniqueness (`User` & `ClinicPatient`), RBAC (`403` for denied roles), tenant isolation, and Scan & Share HTTP `200` ACK + `on-share` `202` + revisit ABHA address update + counter queue dedup.
- **Frontend Verification:**
  - `npm run build` (`vite build`) and `npm run lint` clean in `client/`; interactive browser verification across Reception Walk-In, Clinic Profile, Unified Patient Profile, Central Admin Bridge Panel, and Scan & Share Queue (across >1 hospital/clinic tenant).
- **Official Sandbox + Human Run (per `run.md`):**
  - Requires live tester for real Aadhaar/mobile OTPs & ABDM Sandbox PHR app QR scan; record raw non-secret `REQUEST-ID`, HTTP status, and masked evidence per case (`passed` vs `needs-human` only if human input unavailable).

---

## 14. Dependencies, External Blockers & Assumptions

1. Live UIDAI / ABDM OTPs & PHR App actions CANNOT be mocked during official certification testing (`run.md`).
2. `ABDM_BRIDGE_URL` must route publicly over HTTPS to this Express backend so ABDM can reach `/api/v3/hip/patient/share` for `SHARE_PATIENT_PROFILE_701/702`.
3. `ABDM_JWKS_URL` (or `ABDM_CALLBACK_PUBLIC_KEY`) should be verified and set in `server/.env` before disabling sandbox unsigned-callback bypass.
4. `expiry` unit (`3600` seconds vs epoch ms vs `60` minutes) in `/patient-share/v3/on-share` `acknowledgement.profile.expiry` will be made configurable via env (`ABDM_SCAN_SHARE_EXPIRY_UNIT`) and verified during sandbox onboarding run per `scan-and-share.md:84`.

---

## 15. Risk Mitigation & Rollback Strategy

- **Additive & Backward-Compatible:** Preserve all existing `/api/abdm/abha/status|link|create` endpoints and `AbdmCareContext` M2 helpers so zero existing functionality breaks.
- **No Destructive DB Operations:** Inspect existing `User` documents for conflicting `abdm.abhaNumber`/`abdm.abhaAddress` values BEFORE applying compound unique partial indexes; schema field additions are purely optional (`default: null`).
- **Pre-Existing Dirty Files Protection:** Isolate ABDM changes from the pre-existing uncommitted LMS & AI Assistant files on `main`. `git diff` checks before commit/review ensure clean separation.

---

## 16. Approval Gate Checklist (Phase 0 & Phase 1 Stop Point)

- [x] **Phase 0:** Repository structure, entry points, scripts, env variable keys (zero secrets printed), git baseline, and existing test suites inspected.
- [x] **Phase 1:** Official ABDM M1 docs extracted & all 7 mandatory PRIVATE functionalities + optional/N/A exclusions mapped against actual HMS code.
- [x] **Deliverables Written:** `AUDIT-REPORT.md`, `INTEGRATION-PLAN.md`, `API-MAPPING.md`, `SECURITY-REVIEW.md`, `TEST-CASES.md`, `IMPLEMENTATION-LOG.md`, `FINAL-VERIFICATION-REPORT.md` created under `docs/ABDM_M1/`.
- [x] **Zero Code Modified:** No application `.js`, `.jsx`, `.css`, `.env`, or DB documents modified yet.
- [ ] **NEXT ACTION — WAITING FOR USER APPROVAL:** Do you approve proceeding to **Phase 2 (Security Hardening, Core Client & Schema Upgrades)** starting with `abdm.config.js`, `abdm.client.js`, `abdmTxn.model.js`, `user.model.js`, `clinicPatient.model.js`, `tenantModels.js`, and `abdmConsentAgreement.model.js`?
