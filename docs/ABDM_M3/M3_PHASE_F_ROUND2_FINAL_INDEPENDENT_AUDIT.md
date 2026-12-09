# Medical365 HMS — M3-F Round 2 Final Independent Security Re-Audit

**Audit Classification:** Strict Read-Only Independent Re-Audit (Source Inspection, Concurrency & Adversarial Probing, Full Regression Verification)  
**Target Branch State:** Post-Round 2 M3-F Remediation  
**Permitted Deliverable:** `docs/ABDM_M3/M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md` (zero edits to application code, test suites, `.env`, secrets, `hip.service.js`, M1/M2 modules, or `client/`).

---

## 1. Executive Verdict

> **FINAL VERDICT: `A. APPROVED — M3-F READY FOR M3-G`**
>
> All **4** prior M3-F audit findings (**2 Medium**: `MED-M3F-01`, `MED-M3F-02`; **2 Low**: `LOW-M3F-01`, `LOW-M3F-02`) from [M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md) are independently verified **CLOSED** in current source code and confirmed empirically via standalone read-only adversarial probes (`ALL_ROUND2_ADVERSARIAL_PROBES=PASS`) and the offline M3-F regression suite (`24 PASS, 0 FAIL, 0 SKIPPED`). Zero **Critical**, **High**, **Medium**, or **Low** findings remain open against M3-F; **0** external HTTP requests were permitted across offline checks, and `M3E-VEC-01` remains byte-for-byte identical.

> [!CAUTION]
> **NO SANDBOX OR PRODUCTION CERTIFICATION CLAIM:** Offline mocked verification confirms server code, state transitions, cryptography parity, RBAC, and error-handling behavior in memory (`NODE_ENV=test`), **not** live ABDM Sandbox Swagger interoperability, heterogeneous Java HIP peer traffic, or live MongoDB partial-unique/TTL index execution (all deferred to **M3-H**).

---

## 2. Independent Closure Evidence for All 4 Previous Findings

| ID | Orig. Sev. | Verified Source Evidence | Independent Adversarial & Regression Proof | Audit Status |
| :--- | :---: | :--- | :--- | :---: |
| **`MED-M3F-01`** | MEDIUM | [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L1347-L1472): `completeHealthInfoTransfer()` short-circuits idempotently whenever `hiReq.receiptSentAt \|\| hiReq.receiptStatus === 'SENT'` (both before and inside `lockedHiReq` null fallback), covering `COMPLETED`, `PARTIAL_RECEIVED`, and already-notified `FAILED`. Atomic `findOneAndUpdate` lock query restricts entry to `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }`, `receiptSentAt: null`, and `receiptStatus: { $in: ['NOT_SENT', 'PENDING_RETRY'] }`. Transient retries reuse persisted `hiReq.receiptRequestId`. | Probe ran 5-way concurrent `/complete` against `PARTIAL_RECEIVED` (`PENDING_RETRY`, fixed `receiptRequestId`) -> sent **exactly 1** notify with preserved `receiptRequestId`; subsequent 5-way concurrent `/complete` on `SENT` `PARTIAL_RECEIVED` -> **0** extra notifies; already-`SENT` `FAILED` duplicate -> **0** extra notifies (`PROBE_MED_M3F_01=PASS`). Verified in `M3F-21` & `M3F-11`. | **CLOSED** |
| **`MED-M3F-02`** | MEDIUM | [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L1727-L1819): Post-Gateway-HTTP RTT checks reload `AbdmM3ConsentArtefact` (`isUsableAt(postNotifyNow)`) and `AbdmM3HealthInfoRequest` (`status` in `['RECEIVED', 'PARTIAL_RECEIVED']`, `!receiptSentAt`), and constrain final `updateOne` commit to `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }`, `receiptSentAt: null`, `completionLockId: lockId`. On mid-RTT revocation/expiry/denial or `0` modified docs, runs `scrubRecordsForTransaction()`, `purgeTransactionStagingMaterial()`, preserves `FAILED`/`EXPIRED` without setting `COMPLETED`, releases `completionLockId`, audits `HEALTH_INFO_COMPLETION_ABORTED`, and rejects `403 CONSENT_REVOKED_OR_EXPIRED`. | Probe invoked real `m3Callbacks.onConsentHiuNotify()` inside pending `abdmClient.call()` await window across all three terminal states (`REVOKED`, `EXPIRED`, `DENIED`): all 3 rejected `403`, preserved `hi.status === 'FAILED'`, `completedAt === null`, `completionLockId === null`, purged retrieved records (`purgedAt` set, `encryptedFhirBundle: null`, `summary.title === ''`), purged staging pages, and hid subsequent `listRetrievedRecords` summaries (`PROBE_MED_M3F_02=PASS`). Verified in `M3F-22`. | **CLOSED** |
| **`LOW-M3F-01`** | LOW | [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js#L320-L330) & [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L1309-L1316,L1567-L1620): Validates optional client `correlationId` strictly against `m3Validation.UUID_HEADER_REGEX` (HTTP `400 INVALID_CORRELATION_ID` on malformed, empty, or non-string values), checks pre-dispatch `receiptRequestId` uniqueness (`409 DUPLICATE_CORRELATION_ID`), catches MongoDB `11000` errors cleanly (`409`), and generates server-side `crypto.randomUUID()` when omitted. | `M3F-23` verified valid uppercase UUID normalization, `400` malformed/empty/non-string rejection, `409` sequential duplicate rejection, and server UUID generation. Standalone `Promise.allSettled` concurrent probe with identical UUID across 2 distinct transactions trapped `E11000` cleanly -> 1 succeeded, 1 rejected `409 DUPLICATE_CORRELATION_ID`, `completionLockId` released, only 1 Gateway notify sent (`PROBE_LOW_M3F_01_CONCURRENT=PASS`). | **CLOSED** |
| **`LOW-M3F-02`** | LOW | [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L1157-L1255), [abdmM3RetrievedRecord.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js#L14-L28), & [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L1971-L2012): `inferHiTypeFromFhirBundle()` maps clinical resources inside Composition-less `collection`/`searchset` Bundles via `COLLECTION_RESOURCE_TO_HI_TYPE` against `allowedHiTypes` before falling back (`ERRORED` if any mapped entry resource is unconsented). `redactRecordSecrets()` deletes `summary`, `fhirBundleId`, `checksumMd5`, and `encryptedFhirBundle` when `expired \|\| consentValid === false \|\| _consentInvalid === true`. `listRetrievedRecords()` queries governing `AbdmM3ConsentArtefact` (`isUsableAt`) + `isExpiredAt()` and strips `summary`/`fhirBundleId`/`checksumMd5` whenever revoked, expired, or purged (`accessible: false, redacted: true`). | Verified `DiagnosticReport` collection accepted under `['DiagnosticReport']` consent, `DiagnosticReport`+`Invoice` collection rejected `ERRORED` under `['DiagnosticReport']` consent (`PROBE_LOW_M3F_02_AND_VEC01=PASS`), and `M3F-24` confirmed summary/ID redaction across revoked consent, expired consent, expired `dataEraseAt`, purged records, direct `.toJSON()`, and `listRetrievedRecords` / `getRetrievedRecordDetail` (`403`/`410`). | **CLOSED** |

---

## 3. Additional M3-F Security & Reliability Review

- **Completion API Authorization & Ownership (`m3.routes.js:83`, `m3.controller.js:25-118, 310-348`):** `POST /api/abdm/m3/health-info/requests/:transactionId/complete` enforces `verifyToken` -> `authorizeM3('INITIATE')` -> `abdmM3WriteLimiter`. `patient` roles are unconditionally blocked `403` from provider `INITIATE`; tenant staff are locked strictly to `req.user.hospitalId` (cross-tenant requests fail `404`); optional query/body `patientId` binds `resolveHiReqByTxnOrId` to that `patientId`; client completion overrides fail `400 CLIENT_STATUS_OVERRIDE_FORBIDDEN`.
- **Role / AccessMode / Encryption / Audit Controls:** `GET /records` (`VIEW_SUMMARY`) excludes `encryptedFhirBundle` (`select: false`) and redacts inaccessible summaries; `GET /records/:recordId` (`DECRYPT_FHIR`) blocks admins (`403`), enforces self-patient ownership (`403`/`404`), blocks `?mode=DOWNLOAD` on `VIEW` consents (`403 ACCESS_MODE_VIEW_ONLY`), blocks revoked/expired records (`403`/`410`), and decrypts AES-256-GCM bundles; `AbdmM3AuditEvent` remains append-only and scrubbed of PHI/keys (`M3F-20`).
- **MongoDB Indexes Checked (M3-H Live Verification Prerequisite):** `{ transactionId: 1 }` and `{ receiptRequestId: 1 }` partial unique indexes (`AbdmM3HealthInfoRequest`), `{ hospitalId: 1, status: 1, completionLockedAt: 1 }`, `{ hospitalId: 1, transactionId: 1, pageNumber: 1, entryIndex: 1 }` (`AbdmM3RetrievedRecord`), partial unique push indexes (`AbdmM3DataPushTxn`), and TTL indexes (`dataEraseAt`, `expiresAt`) are correctly declared in Mongoose schemas and require live MongoDB/Atlas execution in **M3-H**.
- **M3-E Cryptography Preservation:** `m3.crypto.service.js` remained unmodified in M3-F; `M3E-VEC-01` matched byte-for-byte in both `test_abdm_m3_phase_e.js` (`5/5`), `test_abdm_m3_phase_f.js` (`24/24`), and standalone probe verification.

---

## 4. Severity Summary & Newly Discovered Notes

| Severity | Open Count | Notes |
| :--- | :---: | :--- |
| **CRITICAL** | **0** | — |
| **HIGH** | **0** | — |
| **MEDIUM** | **0** | All M3-F Medium findings closed |
| **LOW** | **0** | All M3-F Low findings closed |
| **INFORMATIONAL (`INFO`)** | **2** | Non-blocking architectural notes below |

- **`INFO-M3F-01` (Generic Non-Mapped FHIR Resources in Composition-less Collections):** Composition-less `collection` Bundles containing solely generic FHIR resources outside `COLLECTION_RESOURCE_TO_HI_TYPE` (e.g., `Observation`/`Condition`) fall back cleanly to `preferredHiTypes`/`allowedHiTypes` (`WellnessRecord`/`OPConsultation`), whereas all ABDM document-specific types (`DiagnosticReport`, `ImagingStudy`, `MedicationRequest`, `MedicationDispense`, `MedicationStatement`, `Immunization`, `DocumentReference`, `Binary`, `Invoice`, `ChargeItem`, `Encounter`) are strictly checked against consent `hiTypes`.
- **`INFO-M3F-02` (Foreign Consent Reference Separation on Direct Model Serialization):** Synchronous Mongoose `.toJSON()` / `.toObject()` on an unpurged `AbdmM3RetrievedRecord` enforces `purgedAt` and `dataEraseAt` directly and respects `_consentInvalid`/`consentValid` when populated by service queries (`listRetrievedRecords()`, `getRetrievedRecordDetail()`), because `AbdmM3ConsentArtefact` status lives in its own normalized collection.

---

## 5. Observed Round 2 Adversarial Probe & Regression Results (`NODE_ENV=test`)

| Suite / Check | Command | Exit Code | PASS | FAIL | SKIPPED | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Round 2 Adversarial Probes** | Inline `node -` script (`ALL_ROUND2_ADVERSARIAL_PROBES=PASS`) | `0` | ALL | 0 | 0 | Concurrent `PARTIAL_RECEIVED`, mid-RTT `REVOKED`/`EXPIRED`/`DENIED`, concurrent `correlationId` `E11000`, collection resources, `M3E-VEC-01` |
| **M3-B Foundation** | `node server/test/test_abdm_m3_phase_b.js` | **`0`** | **13** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-C Gateway/Callbacks/Push** | `node server/test/test_abdm_m3_phase_c.js` | **`0`** | **8** | **0** | **0** | `0` external outbound HTTP attempts |
| **M3-D Consent & HI Flow** | `node server/test/test_abdm_m3_phase_d.js` | **`0`** | **11** | **0** | **0** | Consent, HI orchestration, race/quota & fail-closed checks |
| **M3-E Fidelius Crypto** | `node server/test/test_abdm_m3_phase_e.js` | **`0`** | **5** | **0** | **0** | Official `M3E-VEC-01`; `0` external HTTP attempts |
| **M3-F Completion & Receipts** | `node server/test/test_abdm_m3_phase_f.js` | **`0`** | **24** | **0** | **0** | Original 20 + `M3F-21..24`; `0` external HTTP attempts |
| Outbound Safety Guard | `node server/test/test_abdm_outbound_guard.js` | `0` | 4 | 0 | 0 | `LOCAL_ABDM_OUTBOUND_BLOCKED` verified |
| M1 Phase 1 Fixes | `node server/test/test_abdm_m1_phase1_fixes.js` | `0` | 4 | 0 | 0 | Passed |
| M1 Phase 2 | `node server/test/test_abdm_m1_phase2.js` | `0` | 13 | 0 | 0 | Passed |
| M1 Phase 2.1 | `node server/test/test_abdm_m1_phase2_1.js` | `0` | 9 | 0 | 0 | Passed |
| M1 Phase 2.1.1 | `node server/test/test_abdm_m1_phase2_1_1.js` | `0` | 11 | 0 | 0 | Passed |
| M1 Phase 2.2 | `node server/test/test_abdm_m1_phase2_2.js` | `0` | 8 | 0 | 0 | Passed |
| M1 Phase 2.2.1 | `node server/test/test_abdm_m1_phase2_2_1.js` | `0` | 8 | 0 | 0 | Passed |
| M1 Phase 4 | `node server/test/test_abdm_m1_phase4.js` | `0` | 6 | 0 | 0 | Passed |
| M1 Phase 7A | `node server/test/test_abdm_m1_phase7a.js` | `0` | 10 | 0 | 0 | Passed |
| M1 Phase 7B | `node server/test/test_abdm_m1_phase7b.js` | `0` | 15 | 0 | 0 | Passed |
| **Active Offline Counted Total** | — | **`0`** | **149** | **0** | **0** | **`0` failures across 15 active offline suites** |
| Admin Endpoints (`test_abdm_admin_endpoints.js`) | `node server/test/test_abdm_admin_endpoints.js` | **`0`** | — | **0** | — | Config `200`, Clinic `200`, Admin RBAC `403` (`EXIT_ADMIN=0` cleanly verified after prior transient DB timeout) |

---

## 6. Remaining Limitations & M3-G / M3-H Prerequisites

1. **M3-G UI Scope:** Retrieved Record UI viewer and completion actions remain unstarted (scheduled next in M3-G).
2. **M3-H Live Integration Requirements:** Live ABDM Sandbox Swagger reconciliation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, optional fields), live peer push JWT/JWKS/JTI exchange, heterogeneous Java Fidelius interoperability test, and live MongoDB partial-unique/TTL verification remain mandatory before any Staging/Production enablement.

**Final Verdict:** **`A. APPROVED — M3-F READY FOR M3-G`**
