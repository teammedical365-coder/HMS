# Medical365 HMS — ABDM M1 Phase 7A Audit Findings Remediation Report

**Report Date:** 2026-12-08
**Scope:** Implementation and automated verification of the five technical findings identified in `abdm-ft/ABDM_M1_SANDBOX_BLOCKER_MATRIX.md` and `abdm-ft/ABDM_M1_SANDBOX_READINESS_REPORT.md`.
**Safety Compliance:** Zero live ABDM Sandbox/Gateway API calls executed; `server/.env`, `client/.env`, `server/.env.abdm-test`, and `abdm-ft/M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx` untouched; port `3000` (`PID 17892`) untouched; zero secrets/OTPs/tokens exposed.

---

## 1. Summary of Remediated Findings (`5 / 5`)

### Finding 1 — Callback URL Prefix Compatibility & Signature Integrity
- **Root Cause:** `ABDM_CALLBACK_PATH` in `server/src/modules/abdm/abdm.callbacks.js` matched `/v3/`, `/api/v3/`, `/api/callbacks/v3/`, `/v0.5/`, `/hip/`, `/user-initiated-linking/`, `/consent/v3/`, `/data-flow/`, and `/patient-share/`, but did not match the NHA workbook's `/api/hiecm/...` prefix (`{{callback_url}}/api/hiecm/patient-share/v3/share`). In addition, synchronous HTTP `200` ACK detection and `abdm.inbox.processor.js` `ROUTES` only checked `/\/patient\/share$/i`.
- **Implementation:**
  - Updated `ABDM_CALLBACK_PATH` in [`abdm.callbacks.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js) to accept optional `(?:callbacks|hiecm)/` prefixes under `/` and `/api/` (supporting `/api/hiecm/patient-share/v3/share`, `/hiecm/patient-share/v3/share`, `/api/hiecm/hip/...`, `/api/hiecm/consent/v3/...`, `/api/hiecm/data-flow/...`, `/api/hiecm/user-initiated-linking/...`, `/api/hiecm/v3/...`) while preserving strict non-matching of application routes (`/api/auth/login`, `/api/patients/list`, `/api/abdm/*`).
  - Added and exported `PATIENT_SHARE_CALLBACK_SUFFIX` (`/(?:\/patient\/share|\/patient-share\/v3\/share|\/patients\/profile\/share)$/i`) in `abdm.callbacks.js` so HIE-CM Scan & Share webhooks receive synchronous HTTP `200` ACK, while other callbacks receive `202`.
  - Updated `ROUTES` in [`abdm.inbox.processor.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.inbox.processor.js) to route `/patient-share/v3/share`, `/patient/share`, and `/patients/profile/share` to `hip.onPatientShare`.
  - Preserved JWKS/public-key JWT signature verification (`verifyAbdmCallback`) and fail-closed production enforcement (`ABDM_ALLOW_UNSIGNED_CALLBACKS` ignored in production/staging).

### Finding 2 — Pre-Registration ABHA Demographic Locking (`VRFY_ABHA_306`)
- **Root Cause:** `ReceptionDashboard.jsx` and `ClinicDashboard.jsx` supported `onApplyDemographics`, but verified demographic inputs remained editable after ABHA OTP verification, and users had to click a secondary button before demographics populated.
- **Implementation:**
  - Added `getAbdmLockedFields(abdmPreReg)` in [`abdmValidation.js`](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmValidation.js) to compute read-only flags strictly for demographic fields present in the verified ABHA response (`firstName`, `lastName`, `name`, `age`, `dob`, `gender`), remaining unlocked when no ABHA is verified, when an `existingPatient` duplicate is shown, or when an identity mismatch hold (`allowAutoLink === false`) occurs unless explicitly applied.
  - Updated [`AbdmRegistrationWidget.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmRegistrationWidget.jsx) to auto-apply `verifiedAbha.suggestedFormFill` upon successful non-conflicting verification (`_demographicsApplied: true`), provide explicit unlock via `"Clear ABHA"`, and allow manual `"Apply & Lock Verified Demographics"` override during mismatch resolution.
  - Updated [`ReceptionDashboard.jsx`](file:///d:/Medical365%20Project/HMS/client/src/pages/reception/ReceptionDashboard.jsx) to guard `handleInputChange`, apply `readOnly` on `firstName`, `lastName`, `age`, and `disabled` on Gender `CustomSelect`, with `(ABHA Verified · Locked)` indicators.
  - Updated [`ClinicDashboard.jsx`](file:///d:/Medical365%20Project/HMS/client/src/pages/hospitaladmin/ClinicDashboard.jsx) to lock `Full Name`, `Age`, `Date of Birth` (`MobileDatePicker`), and `Gender` (desktop select + mobile dropdown) based on `abdmLockedFields`.
  - Contact/unrelated fields (`mobile`/`phone`, `email`, `aadhaar`/`aadhaarNumber`, relative details, address, clinical fields) remain fully editable.

### Finding 3 — Operational Readiness Flag Consistency
- **Root Cause:** `config.getReadinessReport()` in `server/src/modules/abdm/abdm.config.js` could report `readyForLiveTraffic: true` alongside `outboundGuardBlocked: true`, did not distinguish configuration completeness (`configReady`) from Sandbox execution readiness (`sandboxReady`) vs live traffic readiness (`readyForLiveTraffic`), and accepted non-public/localhost/invalid Bridge URLs or invalid JWKS URLs without surfacing blockers.
- **Implementation:**
  - Added `inspectBridgeUrl(raw)` in [`abdm.config.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js) checking valid URL syntax, HTTPS, non-localhost/non-IP/non-internal domain, and non-forbidden marketing hosts (`medical365.in`).
  - Updated `config.getReadinessReport()` to validate encryption key, rate limiter status, `ABDM_JWKS_URL`, `ABDM_BRIDGE_URL`, environment/URL separation (`sandbox` vs `production`), and active `outboundGuard.blocked` status, pushing actionable blocker messages into `blockers`.
  - Clearly distinguished `configReady`, `sandboxReady`, and `readyForLiveTraffic`, plus `bridgeUrlValid`, `jwksConfigured`, and `jwksValid` fields so `readyForLiveTraffic` is strictly `false` whenever outbound traffic is blocked or any prerequisite is missing/invalid.
  - Updated [`AbdmReadinessPanel.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmReadinessPanel.jsx) to render an `Outbound Policy & Readiness` card (`Outbound Allowed/Blocked`, `Sandbox Ready` / `Live Ready` / `Config Ready (Blocked)`) and accurate invalid Bridge/JWKS pill labels.

### Finding 4 — ABHA Address Policy Rules & Already-Exists Handling (`CRT_ABHA_112`)
- **Root Cause:** Step 3 custom ABHA address creation in `AbdmSection.jsx` lacked visible NHA ABHA Address policy rules with green/red live indicators and explicit `"ABHA address already exists."` recovery choices, while backend `createCustomAbhaAddress` permitted characters/lengths outside official NHA rules.
- **Implementation:**
  - Added `ABHA_ADDRESS_POLICY_RULES`, `ABHA_ADDRESS_EXISTS_MESSAGE`, `validateAbhaAddressPolicy`, and `isAbhaAddressAlreadyExistsError` in [`abdmValidation.js`](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmValidation.js).
  - Updated `validateAbhaAddressFormat` and `createCustomAbhaAddress` in [`abha.service.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js) to enforce official NHA rules (8–18 chars including `@sbx`/`@abdm` when suffix specified, alphanumeric + max 1 `.` and/or max 1 `_`, cannot start or end with `.` or `_`) before any external call, and normalize upstream duplicate-address responses (`ABDM-1040` / `ABDM-1102` / `already exists`) into HTTP `409` (`code: 'ABHA_ADDRESS_ALREADY_EXISTS'`, message `'ABHA address already exists.'`) while preserving tenant collision checks (`409` across other patients).
  - Updated [`AbdmSection.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmSection.jsx) Step 3 custom ABHA address form to render all official ABHA Address policy criteria with live green (`✓`) / red (`✗`) indicators and handle `"ABHA address already exists."` with two explicit buttons: **`Proceed with Existing ABHA Address`** and **`Create New ABHA Address`**.

### Finding 5 — Empty Mobile Search Experience (`VRFY_ABHA_303`)
- **Root Cause:** Searching a valid 10-digit mobile number with zero linked ABHA accounts displayed `"No ABHA accounts were found for this mobile number."` without a direct Create ABHA action.
- **Implementation:**
  - Defined `ABHA_EMPTY_MOBILE_SEARCH_MESSAGE` (`"ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number."`) in [`abdmValidation.js`](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmValidation.js).
  - Updated both [`AbdmSection.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmSection.jsx) and [`AbdmRegistrationWidget.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmRegistrationWidget.jsx) to track `mobileSearchEmpty`, keep the OTP verification screen closed when zero accounts are returned, display the exact NHA wording, and show **`Create ABHA`** and **`Try Another Mobile`** CTA buttons.

---

## 2. Modified & Added Files

### Modified Backend Files
- [`server/src/modules/abdm/abdm.callbacks.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js)
- [`server/src/modules/abdm/abdm.inbox.processor.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.inbox.processor.js)
- [`server/src/modules/abdm/abdm.config.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js)
- [`server/src/modules/abdm/abha.service.js`](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js)

### Modified Frontend Files
- [`client/src/utils/abdmValidation.js`](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmValidation.js)
- [`client/src/components/abdm/AbdmReadinessPanel.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmReadinessPanel.jsx)
- [`client/src/components/abdm/AbdmRegistrationWidget.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmRegistrationWidget.jsx)
- [`client/src/components/abdm/AbdmSection.jsx`](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmSection.jsx)
- [`client/src/pages/reception/ReceptionDashboard.jsx`](file:///d:/Medical365%20Project/HMS/client/src/pages/reception/ReceptionDashboard.jsx)
- [`client/src/pages/hospitaladmin/ClinicDashboard.jsx`](file:///d:/Medical365%20Project/HMS/client/src/pages/hospitaladmin/ClinicDashboard.jsx)

### Added Automated Tests
- [`server/test/test_abdm_m1_phase7a.js`](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase7a.js)

---

## 3. Verification Results (Latest Post-Edit Run)

### 3.1 Backend Syntax, Frontend Lint & Production Build
- **Backend syntax (`node --check`):** Passed (`0` errors) on `abdm.callbacks.js`, `abdm.inbox.processor.js`, `abdm.config.js`, `abha.service.js`, and `test_abdm_m1_phase7a.js`.
- **ESLint (`client` ABDM modules):** Passed (`0` errors, `0` warnings) across `abdmValidation.js`, `AbdmReadinessPanel.jsx`, `AbdmRegistrationWidget.jsx`, and `AbdmSection.jsx`. *(Pre-existing non-ABDM lint errors exist in untouched sections of `ReceptionDashboard.jsx` and `ClinicDashboard.jsx`; `0` lint findings matched ABDM-added lines.)*
- **Vite Production Build (`npx vite build --outDir ../scratch_p7a_build`):** Passed (`1392` modules transformed, exit code `0`; temporary build output directory removed after build).

### 3.2 Consolidated Offline ABDM M1 Test Suites (`9` Suites Executed)
Executed sequentially in `D:\Medical365 Project\HMS\server` with `NODE_ENV=test` and `ABDM_BLOCK_OUTBOUND` unset (outbound guard enabled by default):

| # | Suite File | Passed | Failed | Skipped | Exit Code |
|---|---|---:|---:|---:|---:|
| 1 | `server/test/test_abdm_outbound_guard.js` | 4 | 0 | 0 | 0 |
| 2 | `server/test/test_abdm_m1_phase1_fixes.js` | 4 | 0 | 0 | 0 |
| 3 | `server/test/test_abdm_m1_phase2.js` | 13 | 0 | 0 | 0 |
| 4 | `server/test/test_abdm_m1_phase2_1.js` | 9 | 0 | 0 | 0 |
| 5 | `server/test/test_abdm_m1_phase2_1_1.js` | 11 | 0 | 0 | 0 |
| 6 | `server/test/test_abdm_m1_phase2_2.js` | 8 | 0 | 0 | 0 |
| 7 | `server/test/test_abdm_m1_phase2_2_1.js` | 8 | 0 | 0 | 0 |
| 8 | `server/test/test_abdm_m1_phase4.js` | 6 | 0 | 0 | 0 |
| 9 | `server/test/test_abdm_m1_phase7a.js` | 10 | 0 | 0 | 0 |
| **Total** | **9 Isolated Suites** | **73** | **0** | **0** | **0** |

*Note on Verification Scope:* Live browser DOM interaction against live Sandbox OTP/webhooks was not executed in Phase 7A (`NODE_ENV=test`, local outbound guard active, DB-dependent integration suites `test_abdm_admin_endpoints.js`, `test_abdm_bundle_integration.js`, and `test_abdm_m1_suite.js` unexecuted to keep primary DB untouched). Interactive UI behavior for Pre-Reg locking, Step 3 ABHA address conflict handling, and Scan & Share webhook receipt (`/api/hiecm/patient-share/v3/share`) should be confirmed during controlled Phase 7B Sandbox execution.
