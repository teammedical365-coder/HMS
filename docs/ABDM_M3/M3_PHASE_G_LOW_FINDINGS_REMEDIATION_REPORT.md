# Medical365 HMS — ABDM M3-G LOW Findings Remediation Report

**Scope:** Remediation of all **3** documented `LOW` findings (`LOW-M3G-01`, `LOW-M3G-02`, `LOW-M3G-03`) from [M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md)  
**Target Status:** Ready for Independent M3-G Re-Audit (M3-H **not** started)  
**Preservation Verified:** Zero changes to ABDM M1/M2 modules, `hip.service.js`, `m3.crypto.service.js`, M3-B through M3-F backend logic, `.env`, or production database.

---

## 1. Executive Summary

All three `LOW` findings raised in the M3-G Independent Security Audit have been reproduced offline, remediated across the frontend M3-G layer without weakening backend controls or altering existing HMS portals, and covered with deterministic offline regression tests (`M3G-13`, `M3G-14`, `M3G-15` in [test_abdm_m3_phase_g.mjs](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_g.mjs)):

1. **`LOW-M3G-01` (Closed):** Dual `localStorage` staff/patient identity & bearer-token precedence eliminated across Patient Portal and Staff routes without altering staff workflows.
2. **`LOW-M3G-02` (Closed):** Frontend M3 RBAC (`getM3UserRoleProfile`, `canAccessM3HiuAction`) now evaluates governance `admin` (`admin_manage_roles` / `admin_view_stats`), custom M3 permissions, and `_roleData.hospitalId` tenant consistency using `_roleData` identically to backend `evaluateM3Access`, achieving **125/125** parity across the `25 × 5` matrix while preserving wildcard `DECRYPT_FHIR` blocking.
3. **`LOW-M3G-03` (Closed):** `stripForbiddenUiFields` now performs cycle-safe deep recursive stripping across nested objects, arrays, and `Date` values without mutating source objects; `sanitizeRecordDetailForUi` suppresses `fhirBundle` whenever a record is inaccessible/expired/revoked/purged; and `evaluateOpenViewerAutoClear` wipes open clinical viewer state even when the record disappears from the refreshed/paginated list.

---

## 2. Exact Files Changed

| File | Finding(s) | Change Summary |
| :--- | :---: | :--- |
| [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js) | `LOW-M3G-01`, `LOW-M3G-02` | Added `getPatientAuthUser()`, `getStaffAuthUser()`, context-aware `getCurrentAuthUser({ context, fallbackUser })` (rejecting non-patient/staff/demo objects in `'patient'` context), `getTrustedM3RolePermissions()`, and `_roleData.hospitalId` cross-tenant check matching backend `m3.validation.js`. |
| [api.js](file:///d:/Medical365%20Project/HMS/client/src/utils/api.js) | `LOW-M3G-01` | Exported `patientApiClient` (with `timeout: 25000`); updated `patientApiClient` request interceptor to prefer `patientToken`, only fall back to `token` if stored `user` has `role === 'patient'`, and fail closed without attaching any leftover staff bearer token. |
| [abdmApi.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmApi.js) | `LOW-M3G-01` | Added internal `getM3HttpClient(requestOpts)` selector across all `abdmM3API` methods so `authScope: 'patient'` routes HTTP requests via `patientApiClient` while staff calls and existing test mocks continue using `apiClient`. |
| [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx) | `LOW-M3G-01` | Resolved `authSelfUser` explicitly via `getCurrentAuthUser({ context: 'patient', fallbackUser: patient })` and passed `portalContext="patient"` and `authUser={authSelfUser}` to `<AbdmHiuDashboard>`. |
| [AbdmHiuPage.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/abdm/AbdmHiuPage.jsx) | `LOW-M3G-01` | Scoped platform-admin check explicitly to `getCurrentAuthUser({ context: 'staff' })`. |
| [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js) | `LOW-M3G-03` | Replaced shallow `stripForbiddenUiFields` with deep recursive, cycle-safe, non-mutating clone/sanitizer (preserving `Date` and `null`, blocking `__proto__`); hardened `sanitizeRecordDetailForUi` to redact `fhirBundle` when revoked/expired/purged; added `evaluateOpenViewerAutoClear()`. |
| [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx) | `LOW-M3G-01`, `LOW-M3G-03` | Supported `portalContext`/`authUser` props and propagated `apiRequestOptions` (`{ authScope: 'patient' }` for patient mode); tracked `recordsSyncCount` (including error reset to `[]`), replaced `useEffect` auto-clear with `evaluateOpenViewerAutoClear`, reset open viewer on `effectivePatientId`/`hospitalIdOverride` changes, and passed `{ artefactByConsentId }` into `sanitizeRecordDetailForUi`. |
| [test_abdm_m3_phase_g.mjs](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_g.mjs) | All (`M3G-13..15`) | Added regression suites `[M3G-13]`, `[M3G-14]`, and `[M3G-15]` plus `patientApiClient` mock verification (`15 PASS, 0 FAIL, 0 SKIPPED`). |
| [M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md) | Report | Created this remediation report. |

---

## 3. Finding-by-Finding Root Cause, Security Impact & Remediation

### 3.1 `LOW-M3G-01` — Dual Staff / Patient Identity & Bearer Token Precedence
- **Root Cause:** [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js#L195-L263) (`getCurrentAuthUser`) checked `['user', 'patientUser']` unconditionally in fixed order, while [api.js](file:///d:/Medical365%20Project/HMS/client/src/utils/api.js#L24-L30) (`apiClient`) sent `localStorage.token` ahead of `localStorage.patientToken`. When a leftover staff session (`user` + `token`, e.g., `receptionist` or `doctor`) coexisted in browser storage alongside a Patient Portal login (`patientUser` + `patientToken`), `/patient/dashboard` resolved the leftover staff identity (`REPRO_LOW_M3G_01_currentUser_role: receptionist`) and would transmit the staff JWT instead of `patientToken`.
- **Security Impact:** Low — backend `verifyToken` (`auth.middleware.js`) remained authoritative for tenant and role enforcement, preventing cross-tenant access, but dual-session browsers risked persona mismatch, suppressed patient records, or wrong-token requests.
- **Remediation:**
  1. Implemented `isVerifiedPatientCandidate`, `getPatientAuthUser`, `getStaffAuthUser`, and context-aware `getCurrentAuthUser({ context: 'patient' | 'staff' | 'auto', fallbackUser })` in `abdmAccess.js`. `'patient'` context strictly accepts `role === 'patient'` (non-demo, `hospitalId` present), never interprets any staff role as a patient, and returns `null` (fails closed) when patient identity cannot be established. `'staff'` context reads `localStorage.user` only. `'auto'` resolves patient identity automatically on `/patient/dashboard` and `/patient/book-appointment` routes while preserving `'user'` priority on staff routes (including `/patient/:id` staff profile).
  2. [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx#L1030-L1048) passes `portalContext="patient"` and `authUser={authSelfUser}` explicitly; [AbdmHiuPage.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/abdm/AbdmHiuPage.jsx#L8) requests `{ context: 'staff' }`.
  3. Exported `patientApiClient` from [api.js](file:///d:/Medical365%20Project/HMS/client/src/utils/api.js#L1627-L1650) using `patientToken` first (falling back to `token` **only** if stored `user` has `role === 'patient'`, never attaching a staff JWT), and wired [abdmApi.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmApi.js#L182-L227) (`getM3HttpClient`) + [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx#L131-L134) so Patient Portal requests authenticate through `patientApiClient`.
- **Test Proof (`M3G-13`):** Verified coexisting `receptionist` + `patientUser` resolves `patientUser` cleanly; staff-only `doctor` returns `null` and fails closed on `AbdmHiuDashboard` (`''` in compact, `403` panel in full mode); patient missing `hospitalId` or flagged `isDemoAccount` returns `null`; `abdmM3API` sends `authScope: 'patient'` via `patientApiClient`; and real `api.js` `patientApiClient` interceptor attaches `patientToken` when both tokens coexist and attaches `undefined` (zero staff token leak) when only staff credentials exist.

### 3.2 `LOW-M3G-02` — Synthetic `admin` Permission Parity Mismatch
- **Root Cause:** Backend `evaluateM3Access()` ([m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L1027-L1029,L1062-L1070)) reads permissions strictly from `user._roleData.permissions` (preventing untrusted top-level `user.permissions` spoofing, aligned with HMS M1 security rules in `test_abdm_m1_phase2_2_1.js:582-589`). Prior frontend `abdmAccess.js` fell back to top-level `user.permissions` when `_roleData` was absent, producing `FE=true / BE=false` on synthetic `{ role: 'admin', permissions: ['admin_view_stats'] }` without `_roleData` (`REPRO_LOW_M3G_02_BE_allowed: false`, `FE_allowed: true`), and lacked the `_roleData.hospitalId !== user.hospitalId` guard.
- **Security Impact:** Low — server `authorizeM3` always failed closed with `403`, preventing unauthorized actions, but UI controls could appear enabled when a client object carried legacy unverified `user.permissions` without `_roleData`.
- **Remediation:** Updated `getTrustedM3RolePermissions()`, `getM3UserRoleProfile()`, and `canAccessM3HiuAction()` ([abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js#L265-L362)) to read M3 permissions strictly from `user._roleData.permissions` (zero fallback to untrusted top-level `user.permissions`, while preserving `canAccessAbhaForUser` M1 compatibility) and enforce `user._roleData.hospitalId !== user.hospitalId` rejection. Governance roles (`hospitaladmin`, `clinicadmin`, and `admin` with `_roleData`) remain permitted for governance actions while strictly denied `DECRYPT_FHIR` even with `['*']`.
- **Test Proof (`M3G-14`):** Executed direct parity comparison between real backend `m3Validation.evaluateM3Access` and frontend `abdmAccess.canAccessM3HiuAction` across **25** role fixtures × **5** actions (**125** assertions), confirming `125/125` exact agreement including synthetic `admin` without `_roleData` (`false`), `_roleData`-hydrated `admin` (`true` for governance, `false` for `DECRYPT_FHIR`), wildcard `['*']` decryption block (`false`), custom permission `_roleData` enforcement, cross-tenant `_roleData.hospitalId` mismatch (`false`), and excluded/demo roles.

### 3.3 `LOW-M3G-03` — Shallow Secret Stripping & Refresh Auto-Clear Beyond List Boundaries
- **Root Cause:** `stripForbiddenUiFields` in [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js) previously removed `FORBIDDEN_UI_FIELDS` only at top-level properties, leaving nested sub-objects untouched (`REPRO_LOW_M3G_03_nested_leaked: {"md5":"SECRET_MD5","cipher":"CIPHER","secret":"SEC"}`); `sanitizeRecordDetailForUi` passed `fhirBundle` unsanitized without enforcing redaction on invalid records; and `AbdmHiuDashboard.jsx` auto-clear only triggered if the open record remained inside the refreshed `records` array (`limit: 100`).
- **Security Impact:** Low — backend models/services omit secrets (`select: false` / `.toJSON()`) and block revoked/expired `GET /records/:recordId`, so server leakage did not occur, but client-side defense-in-depth and UI stale-state clearing were incomplete.
- **Remediation:**
  1. Upgraded `stripForbiddenUiFields` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L82-L109)) to recursively strip `FORBIDDEN_UI_FIELDS` across all nested objects and arrays without mutating original inputs, safely preserving primitives, `null`, and `Date` instances while guarding against `__proto__` and circular references via `WeakSet`.
  2. Hardened `sanitizeRecordDetailForUi` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L168-L189)) to run `sanitizeRecordSummaryForUi` on `record`, strip forbidden keys inside `fhirBundle`, and force `fhirBundle: null` whenever a record is inaccessible, redacted, expired, consent-invalid, or purged.
  3. Added `evaluateOpenViewerAutoClear()` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L195-L243)) and integrated `recordsSyncCount` + patient/hospital reset in [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx#L163,L340-L367) so open clinical viewer content is cleared immediately on revocation, expiry, purge, refresh auth error, tenant/patient switch, or disappearance of the open record from the latest refreshed list.
- **Test Proof (`M3G-15`):** Verified nested secrets across 4+ object/array depths, shared DAG refs, circular refs, `Date` and `null` handling, zero mutation of original objects (`deepStrictEqual` snapshot), redaction of `summary` + `fhirBundle` in `sanitizeRecordDetailForUi` for revoked/expired records, and all `evaluateOpenViewerAutoClear` states including empty/missing record after refresh (`shouldClear: true`).

---

## 4. Complete Post-Remediation Verification Results

All tests below were executed sequentially **after** final edits (`NODE_ENV=test` for backend suites; **0** external HTTP requests attempted):

| Suite / Check | Command | Exit Code | PASS | FAIL | SKIPPED | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **M3-G Frontend Verification** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_g.mjs"` | **`0`** | **15** | **0** | **0** | Original 12 + new `M3G-13`, `M3G-14`, `M3G-15` |
| **Client Vite Production Build** | `npm --prefix "d:\Medical365 Project\HMS\client" run build` | **`0`** | — | **0** | — | `✓ 1399 modules transformed.`, built in `12m 9s` |
| **Client Modified File Parse** | Inline `esbuild.transformSync` on all 7 edited client `.js`/`.jsx` files | **`0`** | **7** | **0** | **0** | `PARSE_OK` across all 7 edited files |
| **M3-B Foundation** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_b.js"` | **`0`** | **13** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-C Gateway/Callbacks/Push** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_c.js"` | **`0`** | **8** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-D Consent & HI Flow** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_d.js"` | **`0`** | **11** | **0** | **0** | Concurrency & quota checks intact |
| **M3-E Fidelius Cryptography** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_e.js"` | **`0`** | **5** | **0** | **0** | Official `M3E-VEC-01`; `0` external HTTP attempts |
| **M3-F Completion & Receipts** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_f.js"` | **`0`** | **24** | **0** | **0** | `M3F-01..24` + `M3E-VEC-01`; `0` external HTTP attempts |
| **ABDM Outbound Safety Guard** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_outbound_guard.js"` | **`0`** | **4** | **0** | **0** | All 36 `AbdmClient` methods blocked cleanly |
| **M1 Phase 1 Fixes** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase1_fixes.js"` | **`0`** | **4** | **0** | **0** | Zero outbound ABDM calls |
| **M1 Phase 2** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2.js"` | **`0`** | **13** | **0** | **0** | Passed |
| **M1 Phase 2.1** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_1.js"` | **`0`** | **9** | **0** | **0** | Passed |
| **M1 Phase 2.1.1 (standalone)** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_1_1.js"` | **`0`** | **11** | **0** | **0** | Standalone re-run after initial batch `task-30611` 10s subprocess timeout (`10/11`, `REG-01` `null !== 0` under concurrent dev servers) |
| **M1 Phase 2.2** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_2.js"` | **`0`** | **8** | **0** | **0** | Passed |
| **M1 Phase 2.2.1** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_2_1.js"` | **`0`** | **8** | **0** | **0** | Passed |
| **M1 Phase 4** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase4.js"` | **`0`** | **6** | **0** | **0** | Passed |
| **M1 Phase 7A** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase7a.js"` | **`0`** | **10** | **0** | **0** | Passed |
| **M1 Phase 7B** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase7b.js"` | **`0`** | **15** | **0** | **0** | Clinical + HMS OPD/IPD/Patient flows verified |
| **Combined Active Offline Total** | **16 counted offline suites + Vite build** | **`0`** | **164** | **0** | **0** | `15` M3-G + `65` M3-B..F/Guard + `84` M1/M2 active |
| **ABDM Admin Endpoints** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_admin_endpoints.js"` | **`0`** | — | **0** | — | Config `200`, Clinic `200`, Hospital Admin RBAC `403` against MongoDB |

---

## 5. Remaining Limitations (Deferred to M3-H)

1. **`INFO-M3G-01` (Interactive Browser E2E):** Offline frontend tests compile and render real modules via `esbuild` + `ReactDOMServer.renderToStaticMarkup`; interactive headless Playwright browser tests against a live backend + MongoDB instance across all roles, dual-storage browser state, and mobile viewports remain scheduled for **M3-H**.
2. **Auth Login DTO Shape & Custom DB Role UI Note:** Because login responses (`server/src/routes/auth.routes.js`) populate top-level `user.permissions` without `_roleData` whereas backend `verifyToken` hydrates `_roleData`, custom DB roles named strictly `'admin'` or custom M3 permission roles that rely solely on `_roleData` in M3 helpers will see restricted UI buttons unless `_roleData` is hydrated on client profile/auth DTOs (core roles `doctor`, `clinicdoctor`, `resident`, `nurse`, `hospitaladmin`, `clinicadmin`, `patient`, and `superadmin`/`centraladmin` do not depend on `_roleData` and operate identically across both). Server authorization remains authoritative.
3. **Live Sandbox & Atlas Verification:** Live NHA Sandbox Swagger reconciliation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, peer push JWT/JWKS/JTI validation, heterogeneous Java HIP Fidelius traffic) and MongoDB Atlas partial-unique/TTL indexes remain gated on **M3-H**.

---

**Remediation Status:** **`M3-G LOW FINDINGS REMEDIATED — READY FOR INDEPENDENT RE-AUDIT`**
