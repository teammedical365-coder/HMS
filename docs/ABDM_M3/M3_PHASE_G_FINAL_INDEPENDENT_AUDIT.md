# Medical365 HMS — ABDM M3-G Final Independent Security Audit

**Audit Classification:** Strict Read-Only Independent Security & Regression Audit  
**Scope Audited:** Phase M3-G Frontend HIU Dashboard, Consent Orchestration, Completion Controls & Clinical FHIR R4 Health Information Viewer  
**Permitted Deliverable:** [M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md) (zero edits to frontend/backend source files, test suites, `.env`, secrets, `hip.service.js`, or M1/M2 modules).

---

## 1. Executive Verdict

> **FINAL VERDICT: `B. APPROVED WITH CONDITIONS`**
>
> M3-G contains **0 Critical**, **0 High**, and **0 Medium** security vulnerabilities. Role-based UI gating and dedicated route protection (`/doctor/abdm-hiu`, `/abdm/hiu`) accurately prevent privilege escalation across excluded non-clinical roles, demo accounts, patients attempting staff access, and hospital/clinic administrators attempting `DECRYPT_FHIR`. The FHIR R4 viewer rejects fabricated clinical attributes, strips HTML scripts/tags before React text rendering, isolates unmapped or unconsented resources inside Composition-less `collection`/`searchset` bundles, suppresses redacted/revoked/expired summaries, and relies authoritatively on server `authorizeM3` and `getRetrievedRecordDetail`. All active offline verification checks pass (**`161 PASS, 0 FAIL, 0 SKIPPED`** across M3-G + 15 active backend suites, Vite production build `EXIT=0`, `test_abdm_admin_endpoints.js` `EXIT=0`, and **`0`** external ABDM HTTP calls).
>
> Three non-blocking **`LOW`** defense-in-depth / parity items (`LOW-M3G-01`..`LOW-M3G-03`) and one **`INFO`** offline test limitation (`INFO-M3G-01`) are recorded below as explicit conditions to address and validate during **M3-H** end-to-end verification.

> [!CAUTION]
> **NO SANDBOX OR PRODUCTION CERTIFICATION CLAIM:** Offline SSR unit verification, mocked ES-module rendering, and in-memory backend regression tests validate frontend RBAC parity, bundle parsing, XSS hygiene, and build integrity, **not** authenticated interactive Playwright browser workflows against live MongoDB Atlas replica sets, live ABDM Sandbox Swagger payloads (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`), or live HIP peer traffic. All live validations remain mandatory in **M3-H** before any Staging/Production enablement.

---

## 2. Audit Scope & Files Directly Inspected

- **Documentation Baseline:** [M3_PHASE_G_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_G_IMPLEMENTATION_REPORT.md), [M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md), [M3_SECURITY_DESIGN.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_SECURITY_DESIGN.md), [M3_API_MAPPING.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md), [M3_IMPLEMENTATION_LOG.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_LOG.md), [M3_TEST_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md).
- **M3-G Client Source Code:**
  - [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js)
  - [abdmApi.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmApi.js) and [api.js](file:///d:/Medical365%20Project/HMS/client/src/utils/api.js)
  - [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js)
  - [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx) and [AbdmHiuDashboard.css](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.css)
  - [AbdmHiuFhirViewer.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuFhirViewer.jsx)
  - [AbdmHiuOverviewPanel.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuOverviewPanel.jsx)
  - [M3HiuRouteGuard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/M3HiuRouteGuard.jsx)
  - [AbdmHiuPage.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/abdm/AbdmHiuPage.jsx)
- **HMS Routing, Layouts & Mount Surfaces:**
  - [Mainroutes.jsx](file:///d:/Medical365%20Project/HMS/client/src/routes/Mainroutes.jsx)
  - [DashboardLayout.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/layouts/DashboardLayout.jsx)
  - [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx) and [PatientProtectedRoute.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/PatientProtectedRoute.jsx)
  - [DoctorDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/doctors/DoctorDashboard.jsx), [HospitalAdminDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/hospitaladmin/HospitalAdminDashboard.jsx), [ClinicDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/hospitaladmin/ClinicDashboard.jsx), [UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx), [ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx)
- **Authoritative Backend Cross-Checks:**
  - [m3.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js), [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js), [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js), [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js), [abdmM3RetrievedRecord.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js), [auth.middleware.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/auth.middleware.js), [patientAuth.routes.js](file:///d:/Medical365%20Project/HMS/server/src/routes/patientAuth.routes.js)
- **Frontend Verification Suite:** [test_abdm_m3_phase_g.mjs](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_g.mjs)

---

## 3. Section-by-Section Independent Security Verification

### 3.1 RBAC & Route Security — **PASS** *(with `LOW-M3G-01` & `LOW-M3G-02`)*

- **Clinical Practitioner Access (`Doctor` / `Nurse`):** [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js#L173-L366) grants `VIEW_SUMMARY`, `INITIATE`, and `DECRYPT_FHIR` to `doctor`, `clinicdoctor`, `resident`, `residentdoctor`, `nurse`, `staffnurse`, `headnurse`, `labornurse`, and `maternitynurse` when `hospitalId` is present, matching [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L1066-L1089).
- **Governance Admin Separation (`Hospital Admin` / `Clinic Admin`):** `hospitaladmin` and `clinicadmin` are blocked from `DECRYPT_FHIR` and `VIEW_RECORDS` in `canAccessM3HiuAction` even when wildcard `permissions: ['*']` is attached to the session object (`PROBE1`, `M3G-01`). `AbdmHiuDashboard` hides `View FHIR` / `Download` actions (`!canDecrypt`) and shows `abdm-hiu-admin-clinical-restriction`, while `AbdmHiuFhirViewer` fails closed (`fhir-viewer-restricted`). Backend `GET /api/abdm/m3/records/:recordId` enforces `authorizeM3('DECRYPT_FHIR')` ([m3.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js#L86)).
- **Excluded Roles & Demo Accounts:** `M3_DENIED_ROLE_COMPACTS` blocks `receptionist`, `pharmacist`, `accountant`, `lab*`, `pathologist`, `phlebotomist`, `doctor_assistant`, `assistant`, `clinicalassistant`, `billing`, `cashier`, and `ot*` roles unconditionally. `isPacificDemo` / `isDemoAccount` users return `false` across every helper (`abdmAccess.js:259, 292`).
- **Direct URL Guard (`M3HiuRouteGuard.jsx`):** [Mainroutes.jsx](file:///d:/Medical365%20Project/HMS/client/src/routes/Mainroutes.jsx#L591-L592) wraps `doctor/abdm-hiu` and `abdm/hiu` in `<M3HiuRouteGuard>`. Unauthenticated visits redirect to `/login`; unauthorized staff or `patient` accounts hitting the URL render `data-testid="abdm-hiu-unauthorized"` (`403 — Unauthorized ABDM HIU Access`) and never mount `<AbdmHiuPage />` (`PROBE5`, `M3G-02`).
- **Patient Self-Only Portal Binding:** [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx#L1030-L1043) renders `<AbdmHiuDashboard patient={effectiveSelfPatient} compact={true} />` only when `effectiveSelfPatient._id` (`profileData._id` or `linkedPatientProfileId`) exists. Unlinked patients hit `missingSelfPatientLink` ([AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx#L139,L929-L936)). Every API call attaches `patientId: effectivePatientId`, and backend [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js#L25-L42,L80-L85) + [auth.middleware.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/auth.middleware.js#L192-L206) enforce `verifyPatientSelfOwnership`.

### 3.2 FHIR Viewer Security — **PASS** *(with `LOW-M3G-03`)*

- **No Fabricated Clinical Fields:** [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L395-L746) maps only explicit fields parsed from validated R4 resources (`Patient`, `Encounter`, `Composition`, `DiagnosticReport`, `ImagingStudy`, `Observation`, `MedicationRequest`/`MedicationDispense`/`MedicationStatement`, `Procedure`, `Condition`, `AllergyIntolerance`, `Immunization`, `DocumentReference`, `Binary`, `Invoice`/`ChargeItem`). Missing attributes remain `null` and render as `'—'`.
- **Composition-less Collection Allow-List & Unsupported Resources:** For `collection` / `searchset` Bundles without a `Composition`, `parseFhirBundleForViewer` enforces `VERIFIED_COLLECTION_RESOURCE_TO_HI_TYPE` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L20-L32,L545-L572)) mirroring backend `COLLECTION_RESOURCE_TO_HI_TYPE` ([m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L1157-L1169)). Both unmapped resources (e.g., standalone `Procedure` / `Observation` / `Claim` / custom types) and unconsented HI types (`Invoice` without `Invoice` consent) are excluded from clinical tables and reported in `unsupportedEntries` (`fhir-viewer-unsupported`). In `document` Bundles, non-supported types similarly land in `UNSUPPORTED_RESOURCE_TYPE` (`PROBE6`).
- **XSS Neutralization:** Static code scan and live SSR probe (`PROBE3`) confirm **zero** uses of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval`, `new Function`, or clickable `DocumentReference` URLs (`javascript:` links are not rendered at all — only metadata `title`, `resourceType`, `contentType`, `date`). `stripHtmlToText` strips `<script>`/`<style>` blocks and tags into plain text rendered inside React JSX `<pre>`/`<td>` elements (`PROBE3_RAW_SCRIPT_TAG=false`, `PROBE3_RAW_ONERROR_TAG=false`, `PROBE3_JAVASCRIPT_URI=false`).
- **Secrets, Redacted Records & Viewer Refresh:** Top-level `FORBIDDEN_UI_FIELDS` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L57-L71)) strips `encryptedFhirBundle`, `hasEncryptedBundle`, `checksumMd5`, `rawArtefactEncrypted`, `artefactSignature`, `completionLockId`, `ephemeralPrivateKeyEncrypted`, `receiverNonceEncrypted`, `encryptedPayloadVault`, and debug blobs before UI state assignment (`PROBE3_SECRET_IN_HTML=false`). Redacted, revoked, retention-expired, and purged records suppress `summary` and `fhirBundleId` (`sanitizeRecordSummaryForUi`), and `AbdmHiuFhirViewer` renders `fhir-viewer-redacted` (`M3G-04`, `M3G-10`). `AbdmHiuDashboard` lines `328-336` automatically wipe open `viewerDetail` on refresh when the refreshed `records` entry becomes inaccessible/revoked/expired/purged.

### 3.3 Consent & Record Access Controls — **PASS**

- **Server-Authoritative Lifecycle:** No forged `/grant`, `/deny`, or `/revoke` endpoints exist in the UI (`M3G-12`). `AbdmHiuDashboard` explicitly documents that Patient PHR / Gateway `hiu/notify` governs grant/deny/revoke decisions.
- **Completion & Retry Boundaries:** [abdmApi.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmApi.js#L203-L216) strips any client `status`, `sessionStatus`, `receiptSentAt`, or `completedAt` overrides in `completeHealthInfoTransfer()`, forwarding only an optional RFC-4122 UUID `correlationId` validated via `validateCorrelationUuid` (`M3G-07`, `M3G-11`). Duplicate completion is blocked once `receiptSentAt` is set or `receiptStatus === 'SENT'` (including `PARTIAL_RECEIVED`).
- **Permission & Access-Mode Separation:** `VIEW_SUMMARY` (`GET /records`) vs `DECRYPT_FHIR` (`GET /records/:recordId`) remain separated across UI and backend. `canDownloadRecord` ([m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L224-L244)) disables `Download FHIR JSON` whenever `accessMode === 'VIEW'`, backed authoritatively by server `403 ACCESS_MODE_VIEW_ONLY` ([m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L2063-L2070)).

### 3.4 Existing HMS Regression Inspection — **PASS**

- [Mainroutes.jsx](file:///d:/Medical365%20Project/HMS/client/src/routes/Mainroutes.jsx#L535-L635): Added only `doctor/abdm-hiu` and `abdm/hiu` behind `<M3HiuRouteGuard>` inside authenticated `<DashboardLayout>`; existing `doctor/*`, `opd/*`, `admin/*`, `hospitaladmin`, `nurse/*`, and `patient/*` routes are preserved untouched.
- [DashboardLayout.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/layouts/DashboardLayout.jsx#L29,L126-L184,L488): Added conditional `ABDM HIU` link strictly inside `canAccessHiuMenu` branches for Doctor and Nurse menus plus TopBar breadcrumb title `'ABDM HIU Dashboard'`; all non-clinical department menus remain untouched.
- [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx#L1030-L1043): Appended lazy `<AbdmHiuDashboard>` block inside `renderMedicalRecords()` without altering existing hospital document cards, filters, appointments, or billing sections.

---

## 4. Independent Adversarial Probes & Findings

Executed read-only in-memory probes against compiled M3-G modules and backend `m3.validation.js`:

| Probe ID | Scenario Tested | Observed Empirical Result |
| :--- | :--- | :--- |
| **`PROBE1`** | Backend `evaluateM3Access` vs frontend `canAccessM3HiuAction` across `21` role fixtures × `5` actions (`105` checks) | `101/105` exact matches; **`0` privilege escalations**; `4` UI-only mismatches on `admin` lacking `_roleData` (`LOW-M3G-02`) |
| **`PROBE2`** | Nested `checksumMd5` / `encryptedFhirBundle` inside `sanitizeRecordSummaryForUi` | Top-level keys stripped (`PROBE2_TOP_DELETED=true`); nested object keys retained (`LOW-M3G-03`) |
| **`PROBE3`** | `<script>`, `<img onerror>`, `<svg onload>`, `javascript:alert` XSS + `checksumMd5`/`encryptedFhirBundle` secrets rendered through `AbdmHiuFhirViewer` | `RAW_SCRIPT_TAG=false`, `RAW_ONERROR_TAG=false`, `JAVASCRIPT_URI=false`, `SECRET_IN_HTML=false` |
| **`PROBE4`** | Dual `localStorage` keys (`user` = leftover `receptionist`, `patientUser` = active `patient`) calling `getCurrentAuthUser()` | Resolved `'receptionist'` (`summaryAllowed=false`) before `'patientUser'` (`LOW-M3G-01`) |
| **`PROBE5`** | Direct URL rendering of `<M3HiuRouteGuard>` for `role: 'patient'` with active staff/user storage | Rendered explicit `403 — Unauthorized` UI and blocked child mount (`true`) |
| **`PROBE6`** | `document` Bundle with `WeirdResource` + `searchset` Composition-less Bundle under `WellnessRecord` consent | `WeirdResource:UNSUPPORTED_RESOURCE_TYPE`; unmapped `Observation`/`Claim` and unconsented `Immunization` isolated cleanly |

### Detailed Findings

1. **`LOW-M3G-01` — Dual-Session `localStorage` Precedence (`user` vs `patientUser`)**
   - **Location:** [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js#L227-L242) (`getCurrentAuthUser`), [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx#L1034), and HMS global [api.js](file:///d:/Medical365%20Project/HMS/client/src/utils/api.js#L24-L30).
   - **Finding:** `getCurrentAuthUser()` checks `['user', 'patientUser']` in priority order (matching `apiClient` choosing `token` before `patientToken`). If a prior staff session (`localStorage.user` + `token`, e.g., `receptionist` or `doctor`) remains present when a user opens `/patient/dashboard` as `patientUser`, `AbdmHiuDashboard` resolves the leftover staff role rather than `patientUser` (`PROBE4`).
   - **Security Impact:** **Low** — backend `verifyToken` authenticates whichever JWT `apiClient` transmits, so no cross-tenant leak or unauthorized privilege gain is possible, though UX confusion or unexpected suppression can occur in dual-session browsers.
   - **Condition:** In M3-H, verify/support passing explicit `authUserOverride` (from `patientUser`) inside `PatientDashboard` or ensure staff/patient token isolation is tested.

2. **`LOW-M3G-02` — Legacy `user.permissions` Fallback Parity for Generic `admin` Without `_roleData`**
   - **Location:** [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js#L262-L265,L314-L318) vs [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L1027-L1029).
   - **Finding:** On a synthetic `{ role: 'admin', permissions: ['admin_view_stats'] }` payload **without** `_roleData`, `abdmAccess.js` returns `true` for `VIEW_SUMMARY`/`INITIATE`/`ADMIN_PURGE`/`READINESS`, whereas backend `evaluateM3Access` inspects only `_roleData.permissions` and returns `403` (`PROBE1`).
   - **Security Impact:** **Low** — fails closed server-side (`403`); normal HMS logins hydrate `_roleData` via auth responses, so only incomplete client objects lacking `_roleData` experience UI-to-403 mismatch.

3. **`LOW-M3G-03` — Shallow `stripForbiddenUiFields` & Refresh-Time Viewer Clear Coverage Beyond Page Limit / TTL Hard-Delete**
   - **Location:** [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js#L82-L93), [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx#L328-L336).
   - **Finding:** `stripForbiddenUiFields` removes `FORBIDDEN_UI_FIELDS` at top level / top-level arrays without deep recursive traversal (`PROBE2`). Currently safe because backend models/services omit all secrets prior to JSON response. Additionally, the `useEffect` auto-clear in `AbdmHiuDashboard.jsx:328-336` clears open `viewerDetail` when `openRecId` is returned in `records` with `!accessible`/`expired`/`consentValid === false`/`purgedAt`; if a record is hard-deleted by MongoDB TTL or beyond `limit: 100`, `freshRec` is `undefined` and clearance relies on backend `404`/`410` on subsequent interaction.

4. **`INFO-M3G-01` — Static SSR Component Verification vs Interactive Browser E2E**
   - **Location:** [test_abdm_m3_phase_g.mjs](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_g.mjs).
   - **Observation:** `test_abdm_m3_phase_g.mjs` tests real compiled ES modules/JSX (`esbuild` + `ReactDOMServer.renderToStaticMarkup`), helper logic, API wrapper contracts, and CSS breakpoints without mounting a headless DOM (`jsdom`/Playwright) or executing live authenticated API calls. Full interactive Playwright verification is mandatory in **M3-H**.

---

## 5. Exact Regression, Build & Read-Only Verification Results

All commands were executed sequentially post-inspection (`NODE_ENV=test` for all offline backend suites; zero source/test/env modifications verified by clean diff against `hip.service.js`, `m3/`, and `server/test/`):

| Suite / Check | Command Executed | Exit Code | PASS | FAIL | SKIPPED | Verified Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **M3-G Frontend Verification** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_g.mjs"` | **`0`** | **12** | **0** | **0** | `M3G-01..M3G-12` (`abdmAccess`, `M3HiuRouteGuard`, `m3FhirViewer`, `AbdmHiuOverviewPanel`, `AbdmHiuFhirViewer`, `AbdmHiuDashboard`, `abdmM3API`, CSS/routes) |
| **Client Vite Production Build** | `npm --prefix "d:\Medical365 Project\HMS\client" run build` | **`0`** | — | **0** | — | `✓ 1399 modules transformed.`, built cleanly in `1m 54s` |
| **M3-B Foundation** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_b.js"` | **`0`** | **13** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-C Gateway/Callbacks/Push** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_c.js"` | **`0`** | **8** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-D Consent & HI Flow** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_d.js"` | **`0`** | **11** | **0** | **0** | Race/quota & fail-closed checks intact |
| **M3-E Fidelius Cryptography** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_e.js"` | **`0`** | **5** | **0** | **0** | Official `M3E-VEC-01`; `0` external HTTP attempts |
| **M3-F Completion & Receipts** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m3_phase_f.js"` | **`0`** | **24** | **0** | **0** | `M3F-01..24` + `M3E-VEC-01`; `0` external HTTP attempts |
| **ABDM Outbound Safety Guard** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_outbound_guard.js"` | **`0`** | **4** | **0** | **0** | `LOCAL_ABDM_OUTBOUND_BLOCKED` verified across all 36 `AbdmClient` methods |
| **M1 Phase 1 Fixes** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase1_fixes.js"` | **`0`** | **4** | **0** | **0** | Zero outbound ABDM calls |
| **M1 Phase 2** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2.js"` | **`0`** | **13** | **0** | **0** | Passed |
| **M1 Phase 2.1** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_1.js"` | **`0`** | **9** | **0** | **0** | Passed |
| **M1 Phase 2.1.1** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_1_1.js"` | **`0`** | **11** | **0** | **0** | Passed |
| **M1 Phase 2.2** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_2.js"` | **`0`** | **8** | **0** | **0** | Passed |
| **M1 Phase 2.2.1** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase2_2_1.js"` | **`0`** | **8** | **0** | **0** | Passed |
| **M1 Phase 4** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase4.js"` | **`0`** | **6** | **0** | **0** | Passed |
| **M1 Phase 7A** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase7a.js"` | **`0`** | **10** | **0** | **0** | Passed |
| **M1 Phase 7B** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_m1_phase7b.js"` | **`0`** | **15** | **0** | **0** | Clinical + HMS OPD/IPD/Patient flows verified |
| **Combined Active Offline Total** | **16 counted offline suites + Vite build** | **`0`** | **161** | **0** | **0** | **`0` failures across all active offline M3 & M1/M2 suites** |
| **ABDM Admin Endpoints** | `node "d:\Medical365 Project\HMS\server\test\test_abdm_admin_endpoints.js"` | **`0`** | — | **0** | — | Config `200`, Clinic `200`, Hospital Admin RBAC `403` against MongoDB |

---

## 6. Remaining Conditions for M3-H Progression

1. **Address or Confirm Low Hardening Items (`LOW-M3G-01`, `LOW-M3G-02`, `LOW-M3G-03`):**
   - Prefer `patientUser` context explicitly inside `PatientDashboard` or validate clean single-session isolation between `token`/`user` and `patientToken`/`patientUser`.
   - Align `admin` custom-permission / `_roleData` check between `abdmAccess.js` and `m3.validation.js` (`evaluateM3Access`).
   - Make `stripForbiddenUiFields` recursive across nested objects and clear open `viewerDetail` defensively if governing `artefactByConsentId` shows `REVOKED`/`EXPIRED` or the active record disappears on refresh.
2. **Mandatory Live M3-H Verification Gates (Before Staging/Sandbox Enablement):**
   - Execute authenticated headless Playwright E2E tests across `/doctor/abdm-hiu`, `/abdm/hiu`, `/hospitaladmin`, `/patient/dashboard`, unauthorized URL access (`403` screen), and mobile viewports against a running server + DB.
   - Verify NHA Sandbox Swagger v3 contract parity (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, peer push JWT/JWKS/JTI claims, and heterogeneous Java HIP Fidelius interoperability) and verify live MongoDB partial-unique and TTL index execution.

---

**Final Audit Verdict:** **`B. APPROVED WITH CONDITIONS`**
