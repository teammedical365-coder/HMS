# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase G Implementation Report

**Phase:** M3-G — HIU Dashboard, Consent Orchestration, Completion Controls & Clinical Health Information Viewer  
**Date:** 2026-12-09  
**Scope:** Frontend M3-G ONLY (Zero backend logic changes, Zero changes to `m3.crypto.service.js`, `hip.service.js`, M1/M2 logic, `.env`, or production database; M3-H not started).

---

## 1. Executive Summary

Phase M3-G completes the Medical365 HMS frontend interface for ABDM HIE-CM v3 HIU orchestration and retrieved FHIR R4 health information viewing. The UI strictly mirrors backend RBAC, tenant isolation, patient self-ownership, M3-F server-authoritative completion/retry controls, consent retention redaction, and validated FHIR R4 bundle structures without fabricating clinical data or exposing internal encrypted payloads/checksums.

---

## 2. Files Created & Modified

| File | Change Type | Summary |
| :--- | :---: | :--- |
| [m3FhirViewer.js](file:///d:/Medical365%20Project/HMS/client/src/utils/m3FhirViewer.js) | Created | Pure FHIR R4 Bundle parser (`document`, `collection`, `searchset`), `VERIFIED_COLLECTION_RESOURCE_TO_HI_TYPE`, HTML-to-text XSS sanitizer, secret/checksum state stripper (`FORBIDDEN_UI_FIELDS`), 7-metric KPI calculator, completion/retry eligibility gate, and `VIEW` vs `DOWNLOAD` evaluator. |
| [AbdmHiuOverviewPanel.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuOverviewPanel.jsx) | Created | 7-card Overview KPI grid (Total Consents, Active, Pending, Revoked/Expired, Health Info Requests, Received Records, Failed/Incomplete Transfers) + interactive work queues for attention transfers, pending consents, and recent records. |
| [AbdmHiuFhirViewer.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuFhirViewer.jsx) | Created | Modal/drawer clinical FHIR R4 Health Information Viewer (`data-lenis-prevent="true"`) rendering Patient & Encounter context, Discharge Summary highlight, Composition clinical sections, Diagnostic Reports & Observations, Medications/Prescriptions, Procedures, Conditions, Allergies, Immunizations, Documents, Invoices (when consented), Unsupported/Unmapped warnings, loading/error/redacted/restricted states, and consent-gated FHIR JSON download. |
| [M3HiuRouteGuard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/M3HiuRouteGuard.jsx) | Created | Dedicated route guard for `/doctor/abdm-hiu` and `/abdm/hiu` enforcing `canAccessM3HiuStaffRoute` parity (blocking demo accounts, excluded non-clinical roles, and patients on staff workspace; rendering explicit `403 — Unauthorized ABDM HIU Access` panel instead of blank screen on unauthorized direct URL access). |
| [abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js) | Modified | Added `DECRYPT_FHIR`, `VIEW_RECORDS`, `ADMIN_PURGE` custom permission sets, `canDecryptM3Fhir()`, `canAdminPurgeM3()`, `canAccessM3HiuStaffRoute()`, `getM3UserRoleProfile()`, and `getCurrentAuthUser()` (supporting both `'user'` and Patient Portal `'patientUser'`). Explicitly blocks governance admins from clinical `DECRYPT_FHIR`. |
| [abdmApi.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmApi.js) | Modified | Added `completeHealthInfoTransfer()` (stripping forged status overrides, allowing only optional `correlationId`), `listRecords()`, `getRecordDetail()`, and `purgeExpiredRecords()`. |
| [AbdmHiuDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.jsx) | Modified | Upgraded to complete 5-tab responsive Medical365 HIU workspace (`Overview`, `Consents & Artefacts`, `Health Info Requests`, `Retrieved Records`, `Audit & Readiness`) with search, status/type/access filters, pagination, `confirmToast` dialogs for completion dispatch and admin purge, automatic clearing of open decrypted views upon revocation/expiry refresh, and explicit unauthorized/loading/empty/error states. |
| [AbdmHiuDashboard.css](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/m3/AbdmHiuDashboard.css) | Modified | Added KPI cards, search/filter pills, pagination, completion bar, Clinical FHIR R4 Viewer modal/table styles, and mobile/tablet responsive breakpoints (`900px` and `640px`). |
| [AbdmHiuPage.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/abdm/AbdmHiuPage.jsx) | Modified | Updated to read `getCurrentAuthUser()` cleanly while preserving Platform Admin `hospitalIdOverride` target scope selector. |
| [Mainroutes.jsx](file:///d:/Medical365%20Project/HMS/client/src/routes/Mainroutes.jsx) | Modified | Wired `<M3HiuRouteGuard><AbdmHiuPage /></M3HiuRouteGuard>` onto `doctor/abdm-hiu` and `abdm/hiu` without disturbing any existing LMS, OT, Reception, Patient, Doctor, Hospital Admin, or Central Admin routes. |
| [DashboardLayout.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/layouts/DashboardLayout.jsx) | Modified | Added `canAccessHiuMenu` gating for Doctor & Nurse `ABDM HIU` navigation links (`/doctor/abdm-hiu` and `/abdm/hiu`) and topbar page title `'ABDM HIU Dashboard'`. |
| [PatientDashboard.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/PatientDashboard.jsx) | Modified | Mounted lazy `<AbdmHiuDashboard patient={effectiveSelfPatient} compact={true} />` inside `renderMedicalRecords()` so patients can view their own external ABDM consents and retrieved records within `PatientProtectedRoute`. |
| [test_abdm_m3_phase_g.mjs](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_g.mjs) | Created | Offline M3-G frontend verification suite (`12 PASS, 0 FAIL, 0 SKIPPED`). |

---

## 3. Route, Permission & Portal Integration Mapping

| Route / Host Surface | UI Role Guard & Permissions | Backend Authority |
| :--- | :--- | :--- |
| `/doctor/abdm-hiu` & `/abdm/hiu` (`Mainroutes.jsx` -> `M3HiuRouteGuard`) | Allows `doctor`, `clinicdoctor`, `resident`, `residentdoctor`, `nurse`, `staffnurse`, `headnurse`, `hospitaladmin`, `clinicadmin`, governance `admin`, `superadmin`/`centraladmin`, and explicit `abdm_hiu_*`/`abdm_manage`/`visit_diagnose` custom roles. Blocks `patient`, `isPacificDemo`, `isDemoAccount`, `receptionist`, `pharmacist`, `accountant`, `lab*`, `doctor_assistant`, `ot*` with `403 — Unauthorized ABDM HIU Access` panel; unauthenticated redirects to `/login`. | `verifyToken` + `authorizeM3(...)` |
| `/hospitaladmin` (`ABDM` tab) & `ClinicDashboard` (`abdm` mode) | Governance admins get `VIEW_SUMMARY`, `INITIATE`, `READINESS`, `ADMIN_PURGE`; **`DECRYPT_FHIR` blocked cleanly** on both client UI banner and server (`403`). | `authorizeM3('READINESS' / 'ADMIN_PURGE')` & `authorizeM3('DECRYPT_FHIR')` `403` |
| `UnifiedPatientProfile` & `ClinicPatientProfile` | Tenant clinicians view & orchestrate patient-scoped consents, HI requests, completion, and clinical FHIR viewer. | `hospitalId` + `patientId` tenant scoping |
| `/patient/dashboard` -> `Medical Records` (`PatientDashboard.jsx`) | Read-only patient self-only view (`canAccessM3HiuSummary` + `canDecryptM3Fhir`, zero provider initiation/purge/readiness controls) bound strictly to `profileData._id` / `linkedPatientProfileId`. | `verifyPatientSelfOwnership` + `authorizeM3` |

---

## 4. API Integration (`abdmM3API`)

- `GET /api/abdm/m3/readiness` (`list` gated by `READINESS`; clinicians who lack `READINESS` do not trigger false `403` polls on load)
- `GET /api/abdm/m3/consents` / `POST /api/abdm/m3/consents` / `GET /api/abdm/m3/consents/:consentRequestId` / `POST /api/abdm/m3/consents/:consentRequestId/sync` / `POST /api/abdm/m3/artefacts/:consentId/fetch`
  *(Note: Backend does not implement HIU Grant/Deny/Revoke mutations because Patient PHR App / Consent Manager controls those decisions via `hiu/notify`; UI reflects this boundary without invented buttons.)*
- `GET /api/abdm/m3/health-info/requests` / `POST /api/abdm/m3/health-info/request` / `GET /api/abdm/m3/health-info/requests/:requestId` / `POST /api/abdm/m3/health-info/requests/:transactionId/receipt-prepare`
- `POST /api/abdm/m3/health-info/requests/:transactionId/complete` — enabled ONLY when `status` is `RECEIVED` or `PARTIAL_RECEIVED`, `receiptSentAt` is null, `receiptStatus` is `NOT_SENT` or `PENDING_RETRY`, user has `INITIATE`, and M3-E Fidelius runtime is available. Never sends client status/sessionStatus/completedAt overrides.
- `GET /api/abdm/m3/records` (`VIEW_SUMMARY`) & `GET /api/abdm/m3/records/:recordId?mode=VIEW|DOWNLOAD` (`DECRYPT_FHIR` + `VIEW` vs `DOWNLOAD` consent `accessMode` check)
- `POST /api/abdm/m3/records/purge-expired` (`ADMIN_PURGE` behind `confirmToast`)
- `GET /api/abdm/m3/audit-events` (`READINESS`)

---

## 5. Supported FHIR R4 Structures & Security Controls

1. **Supported Bundle Types:** `document` (`Composition` required at `entry[0]`), `collection`, and `searchset`.
2. **Supported Clinical Views:** Patient & Encounter context, Discharge Summary highlight (`Encounter.period`, `hospitalization.dischargeDisposition`), Composition clinical sections & plain-text narrative extraction (`stripHtmlToText`), `DiagnosticReport` + linked `Observation` results + `ImagingStudy`, `MedicationRequest`/`MedicationDispense`/`MedicationStatement`, `Procedure`, `Condition`, `AllergyIntolerance`, `Immunization`, `DocumentReference`/`Binary` (metadata only), and `Invoice`/`ChargeItem` (when consented).
3. **Composition-less Collection Allow-Listing:** Enforces exact mirror of backend `COLLECTION_RESOURCE_TO_HI_TYPE`; any unmapped or unconsented resource inside a Composition-less `collection`/`searchset` bundle is isolated into `unsupportedEntries` with explicit warning badges and zero fabricated values.
4. **XSS & Secret Protection:** Zero `dangerouslySetInnerHTML`; `<script>`/`<style>`/tags stripped before React text rendering; `FORBIDDEN_UI_FIELDS` (`encryptedFhirBundle`, `checksumMd5`, `hasEncryptedBundle`, `rawArtefactEncrypted`, `artefactSignature`, `completionLockId`, `ephemeralPrivateKeyEncrypted`, `encryptedPayloadVault`, etc.) stripped prior to `setState`; ABHA addresses masked in display; open decrypted viewer state wiped cleanly whenever a refresh indicates revoked/expired/purged status.

---

## 6. Build, Frontend Verification & Backend Regression Summary

- **Vite Production Build (`npm --prefix client run build`):** Exit `0` (`✓ 1399 modules transformed.`).
- **M3-G Frontend Verification (`node server/test/test_abdm_m3_phase_g.mjs`):** **`12 PASS, 0 FAIL, 0 SKIPPED`** (`EXIT=0`).
- **M3 Backend + Outbound Guard + M1/M2 Active Suites (`NODE_ENV=test`):** **`149 PASS, 0 FAIL, 0 SKIPPED`** across all **15** counted active backend offline suites (`M3-B`: `13/13`, `M3-C`: `8/8`, `M3-D`: `11/11`, `M3-E`: `5/5`, `M3-F`: `24/24`, `Outbound Guard`: `4/4`, `M1/M2`: `84/84` including `M1 Phase 2.1`: `9/9` & `M1 Phase 2.2.1`: `8/8`; `0` external outbound HTTP attempts).
- **Combined Active Offline Total (16 suites + Vite build):** **`161 PASS, 0 FAIL, 0 SKIPPED` (`EXIT=0`)**.

---

## 7. Remaining Limitations (Deferred to M3-H)

1. Live authenticated end-to-end Playwright browser walkthrough against a live local/staging backend + MongoDB Atlas replica set and real NHA Sandbox gateway flows remains scheduled for **M3-H**.
2. Live Sandbox Swagger schema confirmation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, optional fields) and live MongoDB partial-unique/TTL index verification remain scheduled for **M3-H**.

**Final Status:** **`M3-G IMPLEMENTED — BUILD AND TESTS PASSED`**
