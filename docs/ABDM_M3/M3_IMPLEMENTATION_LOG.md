# Medical365 HMS — ABDM M3 (HIU) Implementation Log

---

## Phase M3-A — Architecture, Spec Verification & Design Documentation
- **Date:** 2026-12-08
- **Status:** COMPLETED & REMEDIATED
- **Key Deliverables:** `M3_IMPLEMENTATION_PLAN.md`, `M3_API_MAPPING.md`, `M3_M2_INTEGRATION_CONTRACT.md`, `M3_SECURITY_DESIGN.md`, `M3_PHASE_AB_REVIEW_REPORT.md`.

---

## Phase M3-B — HIU Configuration, Validation, Models & Security Remediation
- **Date:** 2026-12-08
- **Status:** COMPLETED, REMEDIATED & VERIFIED (`13 PASS, 0 FAIL, 0 SKIPPED`)
- **Key Deliverables:** `m3.config.js`, `m3.validation.js`, Master-DB exports in `tenantModels.js`, nullable `Hospital.abdm.hiuId`, and 6 hardened `AbdmM3*` models (`ConsentRequest`, `ConsentArtefact`, `HealthInfoRequest`, `DataPushTxn`, `RetrievedRecord`, `AuditEvent`).

---

## Phase M3-C — HIU Gateway Client, Callback Routing & Secure Data-Push Intake
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`7 PASS, 0 FAIL, 0 SKIPPED`; `108 PASS, 0 FAIL` total across all 12 ABDM/HMS offline suites)
- **Implemented Deliverables:**
  - `server/src/modules/abdm/m3/m3.gateway.service.js`: Outbound HIU client over existing `abdmClient.call(...)` preserving Gateway session auth cache, `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`, `maxRedirects: 0`, TLS pinning, and `LOCAL_ABDM_OUTBOUND_BLOCKED`; attaches mandatory `X-HIU-ID` across `initConsentRequest`, `checkConsentRequestStatus`, `acknowledgeConsentHiuNotify` (array payload), `fetchConsentArtefact`, `requestHealthInfo`, and `sendHealthInfoReceiptNotify`.
  - `server/src/modules/abdm/m3/m3.callback.service.js`: Asynchronous HIU callback handlers (`onConsentInit`, `onConsentStatus`, `onConsentHiuNotify`, `onConsentFetch`, `onHealthInfoHiuRequest`), safe `X-HIU-ID` sanitization (`extractSafeHiuId`), persisted-record tenant correlation & `assertHiuTenantConsistency` mismatch denial, consent revocation propagation failing closed active `HealthInfoRequest` rows, and secure peer `handleDataPush` intake storing encrypted push envelopes idempotently into `AbdmM3DataPushTxn` (NO Fidelius decryption, NO `AbdmM3RetrievedRecord` writes).
  - `server/src/modules/abdm/m3/m3.controller.js` & `server/src/modules/abdm/m3/m3.routes.js`: Explicit normalized RBAC `authorizeM3` + patient self-ownership verification (`PatientAuth.linkedPatientProfileId`), tenant-scoped `/api/abdm/m3/readiness`, `/consents`, `/health-info/requests`, `/audit-events`, plus public `POST /api/abdm/m3/data-push` with dedicated shared-store `abdmM3DataPushLimiter`, Bearer auth validation, anti-replay timestamp checks, and schema bounds.
  - **Minimal Shared Routing Wiring:** Added `hiuId` field on `server/src/models/abdmInbox.model.js`, extended `ABDM_CALLBACK_PATH` (`/hiu\/|`) + `hiuId` capture in `abdm.callbacks.js`, added `HIU_ROUTES` dispatch in `abdm.inbox.processor.js` (zero modification to M1/M2 `ROUTES` or `hip.service.js`), and mounted `dataPushPath` before `generalLimiter` + `/api/abdm/m3` on `server/src/app.js`.
  - `server/test/test_abdm_m3_phase_c.js`: Comprehensive isolated offline verification of all M3-C components and app mounting.
- **M1/M2 Impact:** `hip.service.js` and M1/M2 business logic completely untouched; `.env` files, NHA workbook, production MongoDB, and port `3000` untouched.

---

## Phase M3-C Security Remediation (C1, C2, Pre-M3-E Staging, H1 & Hardening)
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`8 PASS, 0 FAIL, 0 SKIPPED` M3-C; `109 PASS, 0 FAIL, 0 SKIPPED` combined across all 12 offline suites; **`READY FOR READ-ONLY RE-AUDIT`**)
- **Key Security Fixes:**
  - `server/src/modules/abdm/m3/m3.config.js`: Added `validateDataPushPath()` collision guard, `resolveDataPushAuthConfig()` (`ABDM_M3_DATA_PUSH_JWKS_URL`, `ABDM_M3_DATA_PUSH_PUBLIC_KEY`, `ABDM_M3_DATA_PUSH_ISSUER`, `ABDM_M3_DATA_PUSH_AUDIENCE`), and `dataPushAuthConfigured` / unresolved-dependency reporting in `getM3ReadinessReport()`.
  - `server/src/modules/abdm/m3/m3.validation.js` & `server/src/models/abdmM3DataPushTxn.model.js`: Added `'STAGED_UNVERIFIED'` staging enum cleanly on both schemas, nullable `pushRequestId` partial unique index `{ transactionId, pushRequestId }`, RFC 4122 UUID `validatePushRequestId()`, and strict ISO-8601 `validateReplayWindow()`.
  - `server/src/models/abdmM3ConsentArtefact.model.js`: Added `{ consentId: 1, 'hiu.id': 1 }` unique index and partial unique `{ fetchRequestId: 1 }` index.
  - `server/src/modules/abdm/m3/m3.controller.js`, `m3.callback.service.js` & `m3.routes.js`: Removed `length >= 12` check completely; enforced fail-closed `jose` JWT verification (`verifyDataPushBearerToken`), mandatory `TIMESTAMP` + `REQUEST-ID` headers, SHA-256 payload + `pushRequestId` replay/conflict protection before any mutation, pre-M3-E `'STAGED_UNVERIFIED'` staging (never `'RECEIVED'`/`'COMPLETED'`), startup `dataPushPath` collision guard, and tenant/`hiu.id`-scoped consent artefact lookup.
  - `server/test/test_abdm_m3_phase_c.js`: Rebuilt `M3C-PUSH-01` and added `M3C-HARDENING-01` covering all negative JWT, replay, poisoning, and route hardening cases offline with zero external HTTP calls.

---

## Phase M3-D — Consent & Health Information Orchestration (Backend + UI)
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`9 PASS, 0 FAIL` M3-D suite; `118 PASS, 0 FAIL` across 13 offline ABDM/HMS suites; **`M3-D COMPLETED — READY FOR REVIEW`**)
- **Implemented Backend Deliverables:**
  - `server/src/modules/abdm/m3/m3.consent.service.js`: Tenant-scoped hospital (`User`) vs simple clinic (`ClinicPatient`) patient resolution, mandatory `REGNO`/`NMC` practitioner registration validation, persist-first local `AbdmM3ConsentRequest` creation (`INITIATED`, UUID `requestId`) before Gateway `/consent/v3/request/init`, timeout/failure correlation safety, ABHA address masking, tenant-scoped `syncConsentRequestStatus`, `getConsentRequestDetail` (with timeline and redacted artefacts), and `fetchConsentArtefactDetail` (active `GRANTED` artefacts only).
  - `server/src/modules/abdm/m3/m3.dataflow.service.js`: `validateHipAndCareContexts` subset enforcement, full consent/purpose/hiTypes/`accessMode` (`VIEW`/`STORE`)/`dateRange`/`dataEraseAt` eligibility validation, strict M3-E fail-closed gate (`503 M3E_CRYPTO_BLOCKED`) blocking `POST /api/abdm/m3/health-info/request` with zero Gateway calls or placeholder keys when verified Fidelius `keyMaterial` generation is unavailable, pre-Gateway persistence of encrypted `EPHEMERAL_KEY_VAULT` (`AbdmM3DataPushTxn`) for approved M3-E providers, `getHealthInfoRequestDetail` tracking (page progress + sanitized failures), and fail-closed `prepareHealthInfoReceiptNotification` (`503 M3E_RECEIPT_NOT_AUTHORIZED`).
  - `server/src/modules/abdm/m3/m3.validation.js`, `m3.callback.service.js`, `m3.controller.js`, `m3.routes.js` & Models: Enforced monotonic consent transitions (`canTransitionConsentStatus`) preventing `REVOKED`/`EXPIRED`/`DENIED` reversal and cascading revocations/expiries to artefacts + in-flight HI requests (`STAGED_UNVERIFIED` included); added non-secret `signatureVerificationStatus` (`UNVERIFIED_PENDING_SANDBOX_LOCK`) on `AbdmM3ConsentArtefact` (`rawArtefactEncrypted`/`artefactSignature` remain `select: false`); extended `AbdmM3AuditEvent.sanitizeAuditString` to redact inline `clientSecret`/`secret`/`token`/`password` pairs; added `requestedHiTypes`/`selectedCareContexts` fields on `AbdmM3HealthInfoRequest`; wired `/api/abdm/m3` M3-D endpoints with lazy `abdmM3WriteLimiter`, ABHA masking, and explicit M3 RBAC.
  - `server/test/test_abdm_m3_phase_d.js`: Isolated offline regression suite covering validation, practitioner registration, hospital/clinic patient isolation, timeout correlation recovery, monotonic callbacks, artefact fetch/redaction, eligibility rules, fail-closed `M3E_CRYPTO_BLOCKED`, verified M3-E provider flow, HTTP RBAC/patient ownership, and zero external HTTP calls.
- **Implemented Frontend Deliverables:**
  - `client/src/utils/abdmAccess.js` & `client/src/utils/abdmApi.js`: Added `canAccessM3HiuAction`, `canAccessM3HiuSummary`, `canInitiateM3Hiu`, `canInspectM3Readiness`, and `abdmM3API`.
  - `client/src/components/abdm/m3/AbdmHiuDashboard.jsx` & `.css`: Responsive 8-view HIU orchestration interface (consent list, create form, detail + lifecycle timeline + sync, artefacts + fetch, HI request list + fail-closed `M3-E` blocker UI + request detail/page progress, and `READINESS`-gated audit/readiness view) cleanly embedded into `AbdmHiuPage.jsx`, `DoctorDashboard.jsx`, `DashboardLayout.jsx`, `Mainroutes.jsx` (`/doctor/abdm-hiu`, `/abdm/hiu`), `HospitalAdminDashboard.jsx`, `ClinicDashboard.jsx`, `UnifiedPatientProfile.jsx`, and `ClinicPatientProfile.jsx`.

---

## Phase M3-D Remediation & Phase M3-E — Fidelius Cryptography (Short-Weierstrass `Wei25519`)
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`5 PASS, 0 FAIL` M3-E suite; `123 PASS, 0 FAIL` combined across 14 counted active offline ABDM/HMS suites + `test_abdm_admin_endpoints.js` `EXIT=0`)
- **Implemented Deliverables:**
  - `server/src/modules/abdm/m3/m3.crypto.service.js`: Pure Node `BigInt` Jacobian Montgomery-ladder ECDH over BouncyCastle short-Weierstrass `Curve25519` (`Wei25519`) with uniform 253-bit scalar sampling, 309-byte X.509 SPKI DER wrapping, RFC 8410 Montgomery `X25519` & torsion subgroup `[8]P == O` rejection, nonce XOR HKDF-SHA256, AES-256-GCM 16B tag verification, timing-safe UTF-8 plaintext MD5 verification, and buffer zeroization — proven byte-for-byte against official `mgrmtech/fidelius-cli` reference vectors.
  - **M3-D & M3-C Audit Remediations:** Atomic `findOneAndUpdate` monotonic consent transitions, sticky `REVOKED` artefact protection, full `onConsentStatus` `consentId` discovery & `EPHEMERAL_KEY_VAULT` purge on consent revocation/expiry/failure, `patientIdFilter` enforcement on `syncConsentRequestStatus`, `fetchConsentArtefactDetail`, and `getConsentRequestDetail` audit timeline, `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS` verification, `HI_REQUEST_DENIED` audits, expanded `AbdmM3AuditEvent` key/PEM scrubbing, and reconciled `M3_SECURITY_DESIGN.md` & `M3_API_MAPPING.md`.
  - **M3-E Data-Push Boundary Integration (`m3.dataflow.service.js`, `m3.callback.service.js`, `m3.controller.js`, `m3.config.js`):** Active internal Fidelius keygen/decryption gated fail-closed by `ABDM_M3_FIDELIUS_ENABLED` and `ABDM_TOKEN_ENCRYPTION_KEY`; `handleDataPush` verifies AEAD tag + MD5 checksum before saving `DATA_PUSH_PAGE` (`DECRYPTED`, `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` encrypted at rest, preserving inbound envelope SHA-256) and transitions HI requests to `'TRANSFERRING'` -> `'RECEIVED'` (never `'COMPLETED'`, `0` `AbdmM3RetrievedRecord` writes).
  - `server/test/test_abdm_m3_phase_e.js` (+ updated `phase_b/c/d`): Verified official vectors, curve/tag/checksum/size/media/key-expiry attacks, peer JWT allow-list, vault purge, leakage checks, and M3-D concurrency/isolation fixes offline with `0` external calls.

---

## Remaining Gate / Next Steps
- **Independent Technical & Security Review:** **`M3-D REMEDIATED & VERIFIED — M3-E IMPLEMENTED & CRYPTOGRAPHICALLY VERIFIED — READY FOR INDEPENDENT REVIEW`**
- **Phase M3-F & M3-G (`DEFERRED` / Out of Current Scope):** FHIR R4 bundle validation, `AbdmM3RetrievedRecord` persistence, `COMPLETED` session transitions, `/health-info/notify` receipt dispatch, and clinical record viewer UI in `AbdmHiuDashboard.jsx`.
- **Phase M3-H (`BLOCKED` Pending Sandbox & DB Access):** Live ABDM Sandbox Swagger confirmation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, `requester.identifier.type`), live HIP push JWKS verification, live UI E2E Playwright walkthrough, and live MongoDB/Atlas index execution remain deferred until Sandbox & DB credentials are authorized.

---

## Phase M3-D / M3-E Security Audit Remediation (Round 2)
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`M3-B` `13/13`, `M3-C` `8/8`, `M3-D` `11/11`, `M3-E` `5/5`; **`125 PASS, 0 FAIL, 0 SKIPPED`** across 14 counted active offline suites + `test_abdm_admin_endpoints.js` `EXIT=0`; **`M3-D/M3-E REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`**)
- **Remediated Items (See [M3_PHASE_DE_M3E_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_DE_M3E_REMEDIATION_REPORT.md)):**
  - `HIGH-VAL-01`: `m3.validation.js` (`inspectSpkiDerPublicKey`) enforces unconditional Wei25519 SPKI header & subgroup validation even when `ABDM_M3_FIDELIUS_ENABLED=false` (rejecting P-256/secp256r1/X25519 before `STAGED_UNVERIFIED`).
  - `HIGH-CONC-01`: `m3.callback.service.js` (`onConsentHiuNotify`) reloads authoritative `AbdmM3ConsentRequest` state whenever conditional `findOneAndUpdate` returns `null` and wraps artefact upserts with pre/post barriers so concurrent `REVOKED`/`EXPIRED`/`DENIED` transitions never yield active `GRANTED` artefacts.
  - `HIGH-AUTH-01` & `LOW-AUTH-02`: `m3.config.js` and `m3.callback.service.js` require valid JWKS/PEM + non-empty `ABDM_M3_DATA_PUSH_ISSUER`, `AUDIENCE`, and `ALLOWED_CLIENTS` fail-closed in non-test environments, enforce multi-claim client authorization, and add opt-in single-use `jti` replay protection (`ABDM_M3_DATA_PUSH_ENFORCE_JTI`).
  - `MED-CRYPTO-01` & `LOW-CRYPTO-02`: `m3.crypto.service.js` uses fatal `TextDecoder('utf-8', { fatal: true })` (rejecting `0xFF` with `422 INVALID_UTF8_PLAINTEXT`) and throws `INVALID_SCALAR` for negative/over-bound scalars in `mulPoint`.
  - `MED-CONC-02` & `MED-DATA-01`: Atomic HI quota & cooldown reservation (`AbdmM3ConsentArtefact.activeFetchCount` + `lastHiRequestAt` + `withHiQuotaLock` with rollback on permanent failures); empty care-context bypass closed; `403 SENDER_KEY_EXPIRED` precedence restored in `/data-push`.
  - `MED-TEST-01` & `LOW-DOC-01`: Replaced fake P-256/`'test-ecdh-private-secret'` fixtures in `phase_b/c/d` with genuine Wei25519 keys, upgraded `phase_d` atomic store operators, added concurrency/precedence/partial-page/X-HIU-ID/strict-auth tests, and cleaned stale comments.

---

## Phase M3-F — Receipt Notification & Transaction Completion (Backend Only)
- **Date:** 2026-12-08
- **Status:** COMPLETED & VERIFIED (`20 PASS, 0 FAIL, 0 SKIPPED` M3-F suite; `145 PASS, 0 FAIL, 0 SKIPPED` across 15 counted active offline suites + `test_abdm_admin_endpoints.js` `EXIT=0`; **`M3-F IMPLEMENTED — TESTS PASSED`**)
- **Report:** `docs/ABDM_M3/M3_PHASE_F_IMPLEMENTATION_REPORT.md`
- **Implemented Backend Deliverables:**
  - `server/src/models/abdmM3HealthInfoRequest.model.js`: Added `receiptRequestId` (partial unique string index), `receiptStatus` (`NOT_SENT`, `PENDING_RETRY`, `SENT`, `PERMANENT_FAILED`), `receiptRetryCount`, `lastReceiptAttemptAt`, `receiptErrorCode`, `completionLockId` (stripped in `redactHealthInfoRequest`), `completionLockedAt`, `completionPhase`, and `{ hospitalId: 1, status: 1, completionLockedAt: 1 }`.
  - `server/src/modules/abdm/m3/m3.validation.js`: Added `FHIR_VALIDATION_STATUSES`, `CLIENT_FORBIDDEN_COMPLETION_FIELDS`, `assertNoClientCompletionOverride()`, `validateAndSummarizeFhirBundle()`, and `inferHiTypeFromFhirBundle()`.
  - `server/src/modules/abdm/m3/m3.dataflow.service.js`: Implemented `unwrapAndPersistTransactionPages()`, `completeHealthInfoTransfer()` (atomic `completionLockId`, server-authoritative receipt notify via `m3Gateway.sendHealthInfoReceiptNotify`, transient vs permanent error handling, mid-completion consent revocation scrub, `COMPLETED`/`PARTIAL_RECEIVED`/`FAILED` state commits, and ephemeral/staging purge), `recoverPendingCompletions()` (stale-lock crash recovery), `listRetrievedRecords()`, `getRetrievedRecordDetail()` (active consent + `DECRYPT_FHIR` + `VIEW`/`DOWNLOAD` + `dataEraseAt`), and `purgeExpiredRetrievedRecords()`.
  - `server/src/modules/abdm/m3/m3.callback.service.js`: Guarded `onHealthInfoHiuRequest()` against regressing `COMPLETED` (`IGNORED_ALREADY_COMPLETED`) and checked contiguous `0..pageCount-1` page completeness in `handleDataPush()` while preserving M3-E intake stop at `RECEIVED`.
  - `server/src/modules/abdm/m3/m3.controller.js` & `m3.routes.js`: Mounted `POST /api/abdm/m3/health-info/requests/:transactionId/complete`, `GET /api/abdm/m3/records`, `POST /api/abdm/m3/records/purge-expired`, and `GET /api/abdm/m3/records/:recordId`.
  - `server/test/test_abdm_m3_phase_f.js`: Isolated 20-case M3-F test suite (`20 PASS, 0 FAIL, 0 SKIPPED`, `0` external outbound HTTP attempts); preserved `M3E-VEC-01`, `M1`/`M2` (`hip.service.js` untouched), `.env` untouched, and `client/` untouched.

---

## Phase M3-F Round 2 Security Audit & Remediation
- **Date:** 2026-12-08
- **Status:** REMEDIATED & VERIFIED (`24 PASS, 0 FAIL, 0 SKIPPED` M3-F suite; `149 PASS, 0 FAIL, 0 SKIPPED` across all 15 counted active offline suites + `test_abdm_admin_endpoints.js` `EXIT=0`; **`M3-F REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`**)
- **Audit & Remediation Reports:** [M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md), [M3_PHASE_F_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_REMEDIATION_REPORT.md)
- **Remediated Items:**
  - `MED-M3F-01`: Extended `completeHealthInfoTransfer()` idempotency check to `receiptSentAt || receiptStatus === 'SENT'` and constrained lock filter to `receiptSentAt: null` & `receiptStatus: { $in: ['NOT_SENT', 'PENDING_RETRY'] }`, blocking duplicate receipts on `PARTIAL_RECEIVED` while preserving transient retry recovery (`M3F-21`).
  - `MED-M3F-02`: Re-loaded `AbdmM3ConsentArtefact` + `AbdmM3HealthInfoRequest` after Gateway HTTP response and restricted final atomic commit to `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }` & `receiptSentAt: null`, scrubbing records/vaults on concurrent mid-RTT revocation without overwriting `FAILED` to `COMPLETED` (`M3F-22`).
  - `LOW-M3F-01`: Validated optional client `correlationId` as strict RFC 4122 UUID (`400 INVALID_CORRELATION_ID`), trapped `receiptRequestId` collisions (`409 DUPLICATE_CORRELATION_ID`), and defaulted to server-generated UUIDs (`M3F-23`).
  - `LOW-M3F-02`: Validated Composition-less `collection` Bundle clinical resource types against granted consent (`COLLECTION_RESOURCE_TO_HI_TYPE`) and enforced live consent + retention summary redaction across `toJSON()` and `listRetrievedRecords()` (`M3F-24`).

---

## Phase M3-G — HIU Dashboard, Consent Orchestration & Clinical Health Information Viewer (Frontend)
- **Date:** 2026-12-09
- **Status:** COMPLETED & VERIFIED (`12 PASS, 0 FAIL, 0 SKIPPED` M3-G frontend suite; Vite production build `EXIT=0` transforming `1399` modules; `161 PASS, 0 FAIL, 0 SKIPPED` across all 16 combined active offline suites; **`M3-G IMPLEMENTED — BUILD AND TESTS PASSED`**)
- **Report:** [M3_PHASE_G_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_G_IMPLEMENTATION_REPORT.md)
- **Implemented Frontend Deliverables:**
  - `client/src/utils/abdmAccess.js` & `client/src/utils/abdmApi.js`: Added `DECRYPT_FHIR`, `VIEW_RECORDS`, `ADMIN_PURGE`, `canDecryptM3Fhir`, `canAdminPurgeM3`, `canAccessM3HiuStaffRoute`, `getCurrentAuthUser`, and M3-F/M3-G API methods (`completeHealthInfoTransfer`, `listRecords`, `getRecordDetail`, `purgeExpiredRecords`).
  - `client/src/utils/m3FhirViewer.js`: Pure FHIR R4 Bundle parser (`document`, `collection`, `searchset`), exact Composition-less `VERIFIED_COLLECTION_RESOURCE_TO_HI_TYPE` consent mapping allow-list, plain-text narrative XSS neutralization (`stripHtmlToText`), secret/checksum/staging stripper (`FORBIDDEN_UI_FIELDS`), 7-metric KPI calculator, completion/retry eligibility evaluator, and `VIEW` vs `DOWNLOAD` consent gate.
  - `client/src/components/abdm/m3/AbdmHiuOverviewPanel.jsx`, `AbdmHiuFhirViewer.jsx`, `M3HiuRouteGuard.jsx`, `AbdmHiuDashboard.jsx`, & `AbdmHiuDashboard.css`: Complete 5-tab Medical365 HIU workspace (Overview KPIs, Consent Orchestration/Artefacts/Timeline, Health Info Requests + server-authoritative Completion & Retry actions, Searchable/Paginated Retrieved Records + Governance Purge, and Readiness/Audit view) plus modal Clinical FHIR R4 Viewer Drawer, responsive mobile/tablet styles, `confirmToast` destructive/dispatch confirmations, automatic wiping of open decrypted views upon revocation/expiry refresh, and explicit `403` Unauthorized UI guard on direct URL access.
  - `client/src/routes/Mainroutes.jsx`, `AbdmHiuPage.jsx`, `DashboardLayout.jsx`, & `PatientDashboard.jsx`: Wired `M3HiuRouteGuard` onto `doctor/abdm-hiu` & `abdm/hiu`, gated Doctor/Nurse HIU navigation links & topbar titles, and mounted lazy self-only external ABDM records panel in `PatientDashboard.jsx` (`Medical Records` tab).
- **Remaining Dependencies (Deferred to M3-H):** Live browser Playwright E2E walkthrough against live backend, live ABDM Sandbox Swagger field confirmation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`), live peer push JWKS verification, and live MongoDB partial-unique/TTL index execution.
