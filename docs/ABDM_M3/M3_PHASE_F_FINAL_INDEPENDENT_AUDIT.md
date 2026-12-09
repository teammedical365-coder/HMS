# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase F: Final Independent Security Audit

**Audit Classification:** Strict Read-Only Independent Security & Architecture Audit  
**Scope Audited:** M3-F Receipt Notification & Transaction Completion  
**Permitted Deliverable:** `docs/ABDM_M3/M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md` (zero edits to application source code, test suites, `.env`, secrets, `hip.service.js`, M1/M2 modules, or `client/`).

---

## 1. Executive Verdict

> **FINAL VERDICT: `B. APPROVED WITH CONDITIONS`**
>
> M3-F contains **0 Critical** and **0 High** security vulnerabilities: M3-E `Wei25519` Fidelius cryptography, FHIR R4 `Bundle` validation, multi-tenant (`hospitalId`) isolation, cross-patient access blocking, `VIEW` vs `DOWNLOAD` retention controls, `DECRYPT_FHIR` admin denial, encryption at rest, zero plaintext PHI/secret audit redaction, contiguous `0..pageCount-1` page completeness, transient vs permanent Gateway failure classification, and stale-lock crash recovery all verified cleanly across both source inspection and `20/20` M3-F + `57/57` M3-B..F tests (`0` external HTTP attempts).
>
> However, strict adversarial code inspection and standalone read-only probes identified **2 Medium** concurrency/idempotency gaps (`MED-M3F-01`, `MED-M3F-02`) and **2 Low** hardening gaps (`LOW-M3F-01`, `LOW-M3F-02`), plus live MongoDB partial/TTL index and NHA Sandbox Swagger verifications deferred to M3-H. Remediation of `MED-M3F-01` and `MED-M3F-02` (and recommended closure of `LOW-M3F-01`) is **REQUIRED** before M3-G integration or M3-H certification.

---

## 2. Audit Scope & Files Directly Inspected

- Documentation & Baseline: [M3_PHASE_F_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_IMPLEMENTATION_REPORT.md), [M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md), [M3_IMPLEMENTATION_LOG.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_LOG.md), [M3_TEST_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md), [M3_API_MAPPING.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md).
- Services, Controllers, Validators & Routes: [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js), [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js), [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js), [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js), [m3.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js), [m3.gateway.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.gateway.service.js).
- Schemas & Tests: [abdmM3HealthInfoRequest.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3HealthInfoRequest.model.js), [abdmM3RetrievedRecord.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js), [abdmM3DataPushTxn.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3DataPushTxn.model.js), [abdmM3ConsentArtefact.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js), [abdmM3AuditEvent.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3AuditEvent.model.js), [test_abdm_m3_phase_f.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_f.js).

---

## 3. Severity Summary & Security Findings Requiring Conditions

| Severity | Count | Identifiers |
| :--- | :---: | :--- |
| **CRITICAL** | **0** | — |
| **HIGH** | **0** | — |
| **MEDIUM** | **2** | `MED-M3F-01`, `MED-M3F-02` (Mandatory conditions prior to M3-G/M3-H progression) |
| **LOW** | **2** | `LOW-M3F-01`, `LOW-M3F-02` |

### Detailed Findings & Empirical Probe Evidence

1. **`MED-M3F-01` — Duplicate Completion Calls on `PARTIAL_RECEIVED` Dispatch Duplicate Gateway Receipts**
   - **Code Location:** `server/src/modules/abdm/m3/m3.dataflow.service.js:1338-1358, 1420`.
   - **Root Cause:** `completeHealthInfoTransfer()` short-circuits idempotently ONLY when `hiReq.status === 'COMPLETED' && hiReq.receiptSentAt` (`line 1338`). However, when a transaction finishes partially (`finalStatus === 'PARTIAL_RECEIVED'` with non-null `receiptSentAt` and `receiptStatus === 'SENT'`), the lock query at `line 1420` still matches `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }`. Calling `POST /complete` again re-processes the pages and sends a duplicate `/data-flow/v3/health-information/notify` request to ABDM Gateway.
   - **Probe Verification:** Executed standalone read-only probe (`PROBE_MED_M3F_01_PARTIAL_NOTIFY_COUNT=2`) confirming two calls to `POST /complete` on a `PARTIAL_RECEIVED` transaction fired Gateway notify twice.
   - **Condition to Close:** Short-circuit idempotently whenever `hiReq.receiptSentAt` is already set (`['COMPLETED', 'PARTIAL_RECEIVED', 'FAILED']` once `receiptStatus === 'SENT'`), allowing `PARTIAL_RECEIVED` re-entry ONLY when `receiptSentAt === null` (`PENDING_RETRY` / interrupted recovery). Add duplicate `PARTIAL_RECEIVED` regression test in `test_abdm_m3_phase_f.js`.

2. **`MED-M3F-02` — Mid-HTTP Consent `REVOKED` Webhook Overwritten Back to `COMPLETED` Post-Notify**
   - **Code Location:** `server/src/modules/abdm/m3/m3.dataflow.service.js:1682-1711` vs `m3.callback.service.js:908-921, 957-970`.
   - **Root Cause:** `completeHealthInfoTransfer()` re-checks `latestArtefact.isUsableAt(freshNow)` BEFORE calling `m3Gateway.sendHealthInfoReceiptNotify` (`line 1508`). While the outbound HTTP call suspends awaiting Gateway `202`, a concurrent `onConsentHiuNotify('REVOKED')` callback marks `artefact.status = 'REVOKED'` and sets `hiReq.status = 'FAILED'`. Once HTTP `202` resolves, `line 1682` runs `updateOne({ _id: hiReq._id, hospitalId, completionLockId: lockId }, { $set: { status: finalStatus, completedAt: finishedAt, ... } })` WITHOUT restricting `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }` or re-checking `AbdmM3ConsentArtefact.isUsableAt()`.
   - **Security Impact:** Clinical decryption via `GET /records/:recordId` remains blocked `403` because `validateRecordAccess()` and `getDecryptedFhirBundle()` check live `artefact.status`, so no decrypted PHI is exposed; however, `hiReq.status` erroneously becomes `'COMPLETED'` (`completedAt` set) after consent revocation, and newly saved `AbdmM3RetrievedRecord.purgedAt` stays `null` (list summary metadata remains visible until `/purge-expired` runs).
   - **Probe Verification:** Executed standalone read-only probe simulating `REVOKED` mid-`abdmClient.call()` (`PROBE_MED_M3F_02_FINAL_STATUS=COMPLETED,RETURNED_STATUS=COMPLETED,RECS_PURGED=false`).
   - **Condition to Close:** Prior to committing `COMPLETED` at `line 1682`, re-load `AbdmM3ConsentArtefact` and constrain the atomic `updateOne` filter to `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }`. If the conditional update modifies `0` docs or consent became unusable during the HTTP RTT, scrub records (`scrubRecordsForTransaction`), purge staging vaults, fail the request cleanly (`403 CONSENT_REVOKED_OR_EXPIRED`), and add a mid-HTTP-RTT revocation test case.

3. **`LOW-M3F-01` — Unvalidated Client `req.body.correlationId` Used as Globally Unique `receiptRequestId`**
   - **Code Location:** `server/src/modules/abdm/m3/m3.controller.js:322`, `m3.dataflow.service.js:1554-1556`, `abdmM3HealthInfoRequest.model.js:94-97`.
   - **Details:** `m3.controller.js:322` forwards arbitrary client-supplied `req.body.correlationId` without UUID validation into `receiptRequestId` (`PROBE_LOW_M3F_01_RECEIPT_REQUEST_ID=not-a-valid-uuid`). Non-UUID strings trigger Gateway schema rejection (`400` -> permanent `FAILED`), and identical user strings across tenants collide on the global unique `{ receiptRequestId: 1 }` partial index (`500`).
   - **Remediation:** Generate `receiptRequestId` strictly server-side (`crypto.randomUUID()`) for HTTP callers (or validate `UUID_HEADER_REGEX` before accepting).

4. **`LOW-M3F-02` — Composition-less `collection` Bundle `hiType` Fallback & Pre-Purge Summary Exposure on Revoked Consent**
   - **Code Location:** `server/src/modules/abdm/m3/m3.validation.js:1195-1212`, `abdmM3RetrievedRecord.model.js:18-24`.
   - **Details:** For FHIR `Bundle` with `type: 'collection'` lacking a `Composition` entry, `inferHiTypeFromFhirBundle` returns the first `preferredHiTypes`/`allowedHiTypes` value before checking `entry[].resource.resourceType` (`PROBE_LOW_M3F_02_COLLECTION_OK=true,DETECTED_HITYPE=OPConsultation` on a `DiagnosticReport` collection). Separately, after consent revocation on an already-completed transfer, `AbdmM3RetrievedRecord.toJSON()` checks `purgedAt` and `dataEraseAt` cleanly (leaving decryption `403`), but `GET /records` continues returning `summary` until `/records/purge-expired` runs (`onConsentHiuNotify` only purges `EPHEMERAL_KEY_VAULT`).

---

## 4. Verification of All 17 Mandatory Security Checks

| # | Audit Control | Result & Source Evidence |
| :---: | :--- | :--- |
| **1** | **Receipt Payload vs Repo Spec** | **PASS.** `m3.gateway.service.js:227-243` and `m3.dataflow.service.js:1572-1581` construct `{ notification: { consentId, transactionId, doneAt, notifier: { type: 'HIU', id: cleanHiuId }, statusNotification: { sessionStatus, hipId?, statusResponses } } }` matching `docs/ABDM_M3/M3_API_MAPPING.md:126-149`, with `X-HIU-ID`, `REQUEST-ID`, `TIMESTAMP`, and `X-CM-ID` via `abdmClient.call('post', ...)`. |
| **2** | **No Invented Endpoints/Status** | **PASS.** Uses official synchronous `202` `POST /data-flow/v3/health-information/notify` (`m3Config.paths.healthInfoNotify`); no fabricated `hiu/on-notify` route; `M3-H` Swagger locks (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, optional fields) preserved in docs. |
| **3** | **All Pages & FHIR Verified Pre-Notify** | **PASS.** `unwrapAndPersistTransactionPages` (`m3.dataflow.service.js:1109-1136`) requires every contiguous page index `0..expectedPageCount-1` to exist, have `decryptionStatus === 'DECRYPTED'`, non-expired `expiresAt`, valid AES-GCM decryption of `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1`, verified MD5 flag, and FHIR validation before notify dispatch. |
| **4** | **No False `COMPLETED` State** | **PASS.** Missing pages throw `409 INCOMPLETE_HEALTH_INFO_PAGES`, staged unverified throws `409 UNVERIFIED_ENCRYPTED_PAYLOADS`, malformed FHIR sets `FAILED`/`PARTIAL_RECEIVED` (`completedAt: null`). Only `validCount > 0 && failedCount === 0` after 2xx Gateway notify sets `COMPLETED`. |
| **5** | **Atomic Completion Locking** | **PASS.** `m3.dataflow.service.js:1414-1435` claims a conditional `findOneAndUpdate` lock (`completionLockId`, `completionLockedAt`) restricting `status` to `['RECEIVED', 'PARTIAL_RECEIVED']` and either null or expired (`<= staleBefore`) locks; active contenders reject `409 COMPLETION_IN_PROGRESS`. (`M3F-07` verified max 1 notify & 1 record). |
| **6** | **Idempotent Duplicate Handling** | **CONDITIONAL PASS (`MED-M3F-01`).** Duplicate `POST /complete` on `COMPLETED` (`receiptSentAt` set) returns idempotent `{ duplicate: true }` with `0` notifies (`M3F-06`), and late Gateway `onHealthInfoHiuRequest` ignores `COMPLETED` cleanly (`IGNORED_ALREADY_COMPLETED`). However, duplicate `POST /complete` on `PARTIAL_RECEIVED` re-dispatches notify (`MED-M3F-01`). |
| **7** | **Crash Recovery Idempotency** | **PASS.** `receiptRequestId` is durably persisted (`line 1563`) BEFORE Gateway HTTP call; `recoverPendingCompletions` (`lines 1768-1830`) sweeps `receiptSentAt: null` rows with expired stale locks, skips `PERMANENT_FAILED`, and reuses `hiReq.receiptRequestId` (`M3F-11`). |
| **8** | **Consent Lifecycle Enforcement** | **CONDITIONAL PASS (`MED-M3F-02`).** Pre-processing (`line 1379`) and pre-notify (`line 1514`) check `isUsableAt()`, abort `403 CONSENT_REVOKED_OR_EXPIRED`, mark `FAILED`, scrub records & vaults (`M3F-12`). Concurrent `REVOKED` during HTTP notify RTT lacks post-HTTP conditional guard (`MED-M3F-02`). |
| **9** | **Cross-Tenant & Cross-Patient Block** | **PASS.** `authorizeM3` (`m3.controller.js:47-118`) binds `req.effectiveHospitalId` strictly from `req.user.hospitalId` for tenant staff/patients; `resolveHiReqByTxnOrId`, `listRetrievedRecords`, `getRetrievedRecordDetail`, and `purgeExpiredRetrievedRecords` enforce `{ hospitalId }` and `patientIdFilter`. Cross-tenant returns `404`; patients cannot call `/complete` (`403`) or other patients' `/records*` (`403`/`404`). |
| **10** | **`VIEW_SUMMARY`/`DECRYPT_FHIR`/`VIEW`/`DOWNLOAD`** | **PASS.** Routes enforce `VIEW_SUMMARY` (`GET /records`), `INITIATE` (`POST /complete`, `POST /receipt-prepare`), `ADMIN_PURGE` (`POST /records/purge-expired`), `DECRYPT_FHIR` (`GET /records/:recordId`). Admins are denied `403` from `DECRYPT_FHIR`; `VIEW`-only artefacts reject `?mode=DOWNLOAD` with `403 ACCESS_MODE_VIEW_ONLY`. |
| **11** | **FHIR Encrypted at Rest** | **PASS.** `AbdmM3RetrievedRecord.setFhirBundle()` encrypts JSON using AES-256-GCM (`AbdmLinkToken.encryptToken`, `v2:`); `encryptedFhirBundle` has `select: false` and is removed in `redactRecordSecrets()` on `.toJSON()`/`.toObject()`. |
| **12** | **Zero PHI / Secrets in Audit Logs** | **PASS.** `AbdmM3AuditEvent` is append-only (`save`, `update*`, `delete*`, `bulkWrite` hooks fail closed `403 AUDIT_IMMUTABLE`), regex-scrubs PEM/Bearer/tokens/secrets/ABHA/Aadhaar/mobiles, and M3-F metadata logs counts/IDs/statuses only (`M3F-20`). |
| **13** | **Transient vs Permanent Failures** | **PASS.** `classifyReceiptGatewayError()` (`m3.dataflow.service.js:905-925`) classifies `5xx`, `429`, `408`, network timeouts, and `LOCAL_ABDM_OUTBOUND_BLOCKED` as transient (`PENDING_RETRY`, preserves `RECEIVED`/`PARTIAL_RECEIVED`, increments counters, retains `receiptRequestId`) and `4xx` non-429/408 as terminal `FAILED` / `PERMANENT_FAILED`. |
| **14** | **DB Failure Consistency** | **PASS.** Record persistence errors release `completionLockId` cleanly in `catch`, never invoke Gateway notify, never mark `COMPLETED`, and recover cleanly via idempotent upserts on retry (`M3F-10`). Post-202 DB commit error leaves `receiptSentAt: null` with `receiptRequestId` preserved for `recoverPendingCompletions`. |
| **15** | **Retention & Secret Purge** | **PASS.** `COMPLETED` and terminal `FAILED` purge `EPHEMERAL_KEY_VAULT` & staging `DATA_PUSH_PAGE` via `purgeSensitiveMaterial()`; expired `dataEraseAt`/`purgedAt` fail reads (`410`) and `/records/purge-expired` scrubs bundle + `summary` via `purgeBundle()`. |
| **16** | **M3-E Crypto Unchanged** | **PASS.** `git status --short server/src/modules/abdm/m3/m3.crypto.service.js` confirms `m3.crypto.service.js` was untouched in M3-F; `M3E-VEC-01` and all `5/5` M3-E tests pass unchanged. |
| **17** | **M3-B..M3-F Regression** | **PASS.** Observed live execution in this audit: `M3-B` (`13/13`), `M3-C` (`8/8`), `M3-D` (`11/11`), `M3-E` (`5/5`), `M3-F` (`20/20`) all exit `0` offline (`0` external HTTP attempts). |

---

## 5. Completion API Ownership & MongoDB M3-H Index Matrix

### Completion API Authorization (`POST /api/abdm/m3/health-info/requests/:transactionId/complete`)
- Protected by `verifyToken` -> `authorizeM3('INITIATE')` -> `abdmM3WriteLimiter` -> `completeHealthInfoTransfer`.
- Patients (`role: 'patient'`) are unconditionally denied `403` by `evaluateM3Access` (`'Patients cannot perform provider HIU actions'`), preventing self-abuse or cross-patient completion.
- Non-patient hospital/clinic users are locked to `req.user.hospitalId` (cross-tenant transactions return `404`), client status overrides return `400`, and if `patientId` is passed in query/body, `resolveHiReqByTxnOrId` restricts lookup to that `patientId`.

### MongoDB Index Verification Checklist Mandatory for M3-H (Live Database)
Offline tests use in-memory stores that cannot execute MongoDB storage-engine constraints. Live MongoDB / Atlas verification in **M3-H** MUST verify:
1. `AbdmM3HealthInfoRequest`: `{ transactionId: 1 }` and `{ receiptRequestId: 1 }` partial unique indexes (`partialFilterExpression: { $type: 'string' }`) allow multiple pre-ACK / pre-receipt `null` documents without `E11000` while rejecting duplicate non-null IDs; `{ hospitalId: 1, status: 1, completionLockedAt: 1 }` supports lock sweep queries.
2. `AbdmM3RetrievedRecord`: `{ hospitalId: 1, transactionId: 1, pageNumber: 1, entryIndex: 1 }` unique compound index prevents concurrent duplicate records; `{ dataEraseAt: 1 }` (`expireAfterSeconds: 0`) TTL background task deletes expired records automatically.
3. `AbdmM3DataPushTxn`: `{ transactionId: 1, pageNumber: 1 }`, `{ transactionId: 1, pushRequestId: 1 }`, and `{ healthInfoRequestId: 1, recordType: 1 }` partial unique indexes + `{ expiresAt: 1 }` TTL index (`expireAfterSeconds: 0`).
4. `AbdmM3ConsentArtefact` & `AbdmM3ConsentRequest`: `{ hospitalId: 1, consentId: 1 }`, `{ consentId: 1, 'hiu.id': 1 }`, `{ fetchRequestId: 1 }`, and `{ consentRequestId: 1 }` partial unique indexes; `AbdmM3AuditEvent` `{ hospitalId: 1, occurredAt: -1 }`.

---

## 6. Observed Verification Results During Audit (`NODE_ENV=test`)

| Check / Suite | Exit Code | Result Summary |
| :--- | :---: | :--- |
| **`test_abdm_m3_phase_b.js`** | `0` | `13 PASS, 0 FAIL, 0 SKIPPED` (`External Outbound HTTP Attempts Trapped: 0`) |
| **`test_abdm_m3_phase_c.js`** | `0` | `8 PASS, 0 FAIL, 0 SKIPPED` (`External Outbound HTTP Attempts Trapped: 0`) |
| **`test_abdm_m3_phase_d.js`** | `0` | `11 PASS, 0 FAIL` |
| **`test_abdm_m3_phase_e.js`** | `0` | `5 PASS, 0 FAIL` (`M3E-VEC-01` intact, `External Outbound HTTP Attempts Trapped: 0`) |
| **`test_abdm_m3_phase_f.js`** | `0` | `20 PASS, 0 FAIL, 0 SKIPPED` (`External Outbound HTTP Attempts Trapped: 0`) |
| **Read-only Adversarial Probes** | `0` | Replicated `MED-M3F-01` (`NOTIFY_COUNT=2`), `MED-M3F-02` (`FINAL_STATUS=COMPLETED,RECS_PURGED=false`), `LOW-M3F-01` (`not-a-valid-uuid`), `LOW-M3F-02` (`COLLECTION_OK=true`) |

**Prior baseline suites recorded unchanged in [M3_TEST_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md#L77-L80):** Outbound guard (`4/4`), Admin check (`EXIT=0`), and 9 active M1/M2 suites (`84/84`) passed without edits since verified; historical pre-Phase-2 legacy scripts (`test_abdm_m1_suite.js`, `test_abdm_bundle_integration.js`) intentionally reject unsigned callbacks (`401`).

---

## 7. Unresolved Items & Conditions Before M3-G / M3-H

1. **Mandatory Pre-M3-G/H Conditions:** Remediate **`MED-M3F-01`** (idempotency guard for already-notified `PARTIAL_RECEIVED` / `FAILED` receipts) and **`MED-M3F-02`** (post-HTTP-RTT consent re-check + conditional `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }` commit barrier & scrub on concurrent revocation), plus validate/generate server-side UUID `receiptRequestId` (**`LOW-M3F-01`**) and harden `collection` bundle `hiType` detection (**`LOW-M3F-02`**).
2. **Deferred M3-H Live Dependencies:** NHA Sandbox OpenAPI Swagger reconciliation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, optional fields) and live MongoDB replica-set partial-unique/TTL verification.

**Final Verdict:** **`B. APPROVED WITH CONDITIONS`**

---

## 8. Post-Audit Round 2 Remediation Status (2026-12-08)

All 4 findings above have been implemented and verified offline with **`149 PASS, 0 FAIL, 0 SKIPPED`** (`24/24` in `test_abdm_m3_phase_f.js` + `test_abdm_admin_endpoints.js` `EXIT=0`) in [M3_PHASE_F_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_REMEDIATION_REPORT.md) (`M3-F REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`), pending independent Round 2 re-audit confirmation.
