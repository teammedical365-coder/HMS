# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase D Implementation Report

**Date:** 2026-12-08  
**Phase:** M3-D — Consent & Health Information Orchestration  
**Boundary Respected:** Zero edits to `server/src/modules/abdm/hip.service.js`, `.env`, port `3000`, production MongoDB, or M1/M2 core workflows; M3-E Fidelius cryptography remains strictly `BLOCKED` and unimplemented.

---

## 1. M3-D Endpoints & Request/Response Contracts

All authenticated orchestration routes live under `/api/abdm/m3` protected by `verifyToken`, `authorizeM3(action)`, lazy shared-store `abdmM3WriteLimiter` / `abdmStatusLimiter`, and server-derived `req.effectiveHospitalId`:

| Method & Path | RBAC Action | Purpose & Sync HTTP Status | Failure / Block Codes |
| :--- | :--- | :--- | :--- |
| `POST /api/abdm/m3/consents` | `INITIATE` | Validate consent & `REGNO`/`NMC` practitioner ID, resolve tenant `User` / `ClinicPatient`, persist `INITIATED` before Gateway `/consent/v3/request/init` (`202` `{ success, data: { consentRequest, requestId, gatewayStatus } }`) | `400` validation/missing HIU ID, `403` RBAC, `404` patient not in tenant, `409` ABHA mismatch, `504` timeout (preserves `INITIATED`), `503` local outbound guard |
| `GET /api/abdm/m3/consents` | `VIEW_SUMMARY` | List tenant consent requests (ABHA masked) & redacted artefacts (`200`) | `403` RBAC / `patient` missing `?patientId` |
| `GET /api/abdm/m3/consents/:consentRequestId` | `VIEW_SUMMARY` | Fetch consent request detail, redacted artefacts, and chronological audit timeline (`200` `{ consentRequest, artefacts, timeline }`) | `403` RBAC / `patient` missing `?patientId`, `404` not found in tenant/patient scope |
| `POST /api/abdm/m3/consents/:consentRequestId/sync` | `INITIATE` | Trigger Gateway `/consent/v3/request/status` (`202` `{ consentRequest, syncRequestId, gatewayStatus }`) | `404` not found, `409 GATEWAY_CONSENT_REQUEST_ID_PENDING` before `on-init` |
| `POST /api/abdm/m3/artefacts/:consentId/fetch` | `INITIATE` | Trigger Gateway `/consent/v3/fetch` for active `GRANTED` artefact only (`202` `{ artefact, fetchRequestId, gatewayStatus }`) | `403 CONSENT_NOT_ACTIVE` (`REVOKED`/`EXPIRED`/`DENIED`), `403 HIU_ID_TENANT_MISMATCH`, `404` not found |
| `GET /api/abdm/m3/health-info/requests` | `VIEW_SUMMARY` | List tenant HIU health-information requests (`200`) | `403` RBAC / `patient` missing `?patientId` |
| `POST /api/abdm/m3/health-info/request` | `INITIATE` | Enforce consent/artefact/purpose/`hiTypes`/`VIEW`\|`STORE`/dateRange/erase/HIP/careContext eligibility, then fail closed on M3-E crypto gate (`503 M3E_CRYPTO_BLOCKED`); when M3-E provider verified, persists `INITIATED` + encrypted key vault before `/data-flow/v3/health-information/request` (`202`) | `400 CLIENT_KEYMATERIAL_NOT_ALLOWED`, `403` consent/HIP/HI-type/date/accessMode denied, `503 M3E_CRYPTO_BLOCKED` |
| `GET /api/abdm/m3/health-info/requests/:requestId` | `VIEW_SUMMARY` | Fetch HI request status, consent ref, HIP, dateRange, `requestedHiTypes`, `pageProgress`, redacted failure reason (`200`) | `403` RBAC, `404 HI_REQUEST_NOT_FOUND` |
| `POST /api/abdm/m3/health-info/requests/:transactionId/receipt-prepare` | `INITIATE` | Fail-closed preparation wrapper around `sendHealthInfoReceiptNotify` | `503 M3E_RECEIPT_NOT_AUTHORIZED` until M3-E/M3-F verify records |
| `GET /api/abdm/m3/audit-events` | `READINESS` | List sanitized M3 audit events (supports optional `consentRequestId`, `consentId`, `transactionId`, `patientId`) (`200`) | `403` RBAC (restricted to admins / `READINESS` perms) |

---

## 2. Consent Lifecycle & Tenant/Patient Isolation Guarantees

1. **Persist-First & Timeout Correlation Safety (`m3.consent.service.js`):**
   - `AbdmM3ConsentRequest` is saved with `status: 'INITIATED'` and UUID `requestId` **before** calling `m3Gateway.initConsentRequest(...)`.
   - On `ETIMEDOUT` / `504` / `LOCAL_ABDM_OUTBOUND_BLOCKED`, `status` stays `INITIATED` with `requestId` intact so delayed `on-init` callbacks can bind `consentRequestId` safely; non-timeout rejections record `FAILED` with sanitized error details.
2. **Practitioner Registration & Patient Isolation:**
   - `validateConsentRequestInput(..., { requirePractitionerReg: true })` enforces non-empty `requester.identifier.value` and `type` in `['REGNO', 'NMC']`.
   - `resolveTenantPatientForConsent` derives facility `hiuId` server-side from `Hospital` (`hospitalId`), verifies Hospital `User` vs Simple Clinic `ClinicPatient` ownership inside tenant (blocking cross-tenant references and model mismatches), and masks returned `patientAbhaAddress` (`patientAbhaAddressMasked`).
3. **Monotonic Transitions & Cascading Revocation (`m3.validation.js`, `m3.callback.service.js`):**
   - `canTransitionConsentStatus(currentStatus, nextStatus)` prevents irreversible `REVOKED`, `EXPIRED`, and `DENIED` states from reverting to active states (`GRANTED`/`REQUESTED`) and prevents `GRANTED` from regressing to `INITIATED`/`REQUESTED`/`FAILED`.
   - `findOneAndUpdate` upsert filters exclude terminal states (`$nin: ['REVOKED', 'EXPIRED', 'DENIED']`) and catch `11000` race collisions cleanly.
   - `onConsentStatus` and `onConsentHiuNotify` propagate `REVOKED`/`EXPIRED`/`DENIED` updates to linked `AbdmM3ConsentArtefact` records and transition active/in-flight `AbdmM3HealthInfoRequest` records (including `STAGED_UNVERIFIED`) to `FAILED`.

---

## 3. Artefact Handling & Signature Honesty

- `fetchConsentArtefactDetail` accepts only active, unexpired, non-revoked `GRANTED` artefacts within the tenant and `hiu.id` scope (`403 CONSENT_NOT_ACTIVE` otherwise).
- `onConsentFetch` stores `rawArtefactEncrypted` (AES-256-GCM) and `artefactSignature` with schema `select: false` so list/detail API responses and `.toJSON()` never expose encrypted blobs or raw signatures.
- `AbdmM3ConsentArtefact` records non-secret `signaturePresent` (`Boolean`) and `signatureVerificationStatus` (`'NONE' | 'UNVERIFIED_PENDING_SANDBOX_LOCK'`), explicitly reflecting that Gateway CM signature cryptographic verification is deferred rather than inventing unverified crypto algorithms.

---

## 4. Enforcement of M3-E Fidelius BLOCKED Boundary (`m3.dataflow.service.js`)

1. Eligibility checks run first (`GRANTED`, active `dataEraseAt`, frequency/repeats quota, valid `purpose`, `requestedHiTypes`/`hiTypes` subset, `VIEW`/`STORE` `accessMode`, `dateRange` within consent window, `hipId` match, `careContextReferences` subset).
2. Caller-supplied `req.body.keyMaterial` is unconditionally rejected (`400 CLIENT_KEYMATERIAL_NOT_ALLOWED`).
3. When verified Fidelius `keyMaterial` generation is unavailable (`fideliusInteropVerified === false` and no verified M3-E provider), `resolveVerifiedEphemeralKeyMaterial` fails closed with **HTTP `503 M3E_CRYPTO_BLOCKED`**, performs **zero** Gateway calls, generates zero fake/placeholder/X25519 keys, and appends an immutable `HI_REQUEST_BLOCKED_M3E` denied audit entry.
4. When tested with an injected harness provider (`isVerifiedFidelius: true`), `requestHealthInfoTransfer` persists `INITIATED` + AES-256-GCM `EPHEMERAL_KEY_VAULT` (`AbdmM3DataPushTxn`) before calling Gateway and never sets `'RECEIVED'` or `'COMPLETED'` prematurely.
5. `prepareHealthInfoReceiptNotification` fails closed with **HTTP `503 M3E_RECEIPT_NOT_AUTHORIZED`** until M3-E/M3-F verify genuine decrypted FHIR bundles.

---

## 5. Frontend HIU Orchestration UI Integration

- **Client Access & API Helpers:**
  - `client/src/utils/abdmAccess.js`: Added `canAccessM3HiuAction`, `canAccessM3HiuSummary`, `canInitiateM3Hiu`, `canInspectM3Readiness` aligned 1:1 with `m3.validation.js` (`evaluateM3Access`).
  - `client/src/utils/abdmApi.js`: Added `abdmM3API` covering all M3-C / M3-D endpoints.
- **Components & HMS Integration:**
  - `client/src/components/abdm/m3/AbdmHiuDashboard.jsx` & `AbdmHiuDashboard.css`: Responsive 4-tab layout (`Consents & Timeline`, `Consent Artefacts`, `Health Info Requests`, and `READINESS`-gated `Audit Events & Readiness`) covering all 8 required views, masking secrets, displaying an honest fail-closed `M3-E` blocker banner, and hiding initiation/admin actions from `patient` and non-clinical roles.
  - `client/src/pages/abdm/AbdmHiuPage.jsx` + routes `/doctor/abdm-hiu` & `/abdm/hiu` in `client/src/routes/Mainroutes.jsx`, Doctor sidebar item in `client/src/components/layouts/DashboardLayout.jsx`, Quick Access card in `client/src/pages/doctors/DoctorDashboard.jsx`, ABDM tab embeds in `HospitalAdminDashboard.jsx` & `ClinicDashboard.jsx`, and patient-profile embeds (`m3HiuVisible && patientData?._id`) in `UnifiedPatientProfile.jsx` & `ClinicPatientProfile.jsx` without modifying M1 ABHA pre-registration demographic locking components.

---

## 6. Verification Results Summary (Post-Final Edits)

- **Backend syntax (`node --check`):** 10 modified/created JS files -> **PASS** (`0` errors).
- **Client Vite Production Build (`npm --prefix client run build`):** **PASS** (`1395 modules transformed`, built in `2m 54s`, exit `0`).
- **Offline Test Suites (13 suites, `NODE_ENV=test`, `MONGODB_URL` unset, `0` external HTTP/HTTPS calls):**
  - `test_abdm_m3_phase_d.js`: **9 PASS, 0 FAIL**
  - `test_abdm_m3_phase_c.js`: **8 PASS, 0 FAIL, 0 SKIPPED**
  - `test_abdm_m3_phase_b.js`: **13 PASS, 0 FAIL, 0 SKIPPED**
  - 10 existing M1/M2/Outbound suites (`test_abdm_outbound_guard.js` through `test_abdm_m1_phase7b.js`): **88 PASS, 0 FAIL**
  - **Combined Total across 13 current suites:** **118 PASS, 0 FAIL, 0 SKIPPED**

---

## 7. Remaining Dependencies & Gate Status

- **Blocked (`M3-E`):** `m3.crypto.service.js` short-Weierstrass Curve25519 keygen & ECDH decryption against `mgrmtech/fidelius-cli` reference vectors.
- **Blocked (`M3-F` / `M3-G`):** Encrypted FHIR decryption, schema/checksum verification, `AbdmM3RetrievedRecord` storage, authorized receipt notification dispatch, and retrieved clinical record viewer UI.
- **Deferred (`M3-H`):** Live Sandbox OpenAPI payload field locking (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`), live peer-HIP `dataPushUrl` JWKS signature validation, live MongoDB index verification, and live Sandbox/browser end-to-end QA.

**M3-D COMPLETED — READY FOR REVIEW**
