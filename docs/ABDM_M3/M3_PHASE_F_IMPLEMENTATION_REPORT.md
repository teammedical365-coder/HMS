# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase F Implementation Report

**Phase:** M3-F — Receipt Notification & Transaction Completion  
**Date:** 2026-12-08  
**Scope:** Backend M3-F ONLY (No M3-G Frontend UI, No M3-H Live Sandbox/MongoDB, Zero changes to M1, M2, `hip.service.js`, `.env`, or `client/`)

---

## 1. Executive Summary

Phase M3-F completes the server-side ABDM HIE-CM v3 HIU Data Flow lifecycle cleanly from verified `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` encrypted staging vaults in `AbdmM3DataPushTxn` to FHIR R4 Bundle validation, encrypted `AbdmM3RetrievedRecord` storage, server-authoritative receipt notification via `POST {gatewayBase}/data-flow/v3/health-information/notify` (`X-HIU-ID`), atomic completion state transitions (`COMPLETED` / `PARTIAL_RECEIVED` / `FAILED`), transient retry and crash-restart recovery, and strictly gated clinical record retrieval and retention scrubbing.

---

## 2. Official ABDM HIE-CM v3 Protocol & Continuity Preservation

1. **Outbound Receipt Endpoint:** Uses existing `m3Gateway.sendHealthInfoReceiptNotify` calling `POST {gatewayBase}/data-flow/v3/health-information/notify` (`m3Config.paths.healthInfoNotify`) via `abdmClient.call('post', ...)`, sending `X-HIU-ID`, `REQUEST-ID` (persistent `receiptRequestId`), `TIMESTAMP`, `X-CM-ID`, and Bearer session token with payload `{ notification: { consentId, transactionId, doneAt, notifier: { type: 'HIU', id }, statusNotification: { sessionStatus, hipId?, statusResponses } } }`.
2. **Synchronous 202 Contract (Zero Invented Callbacks):** `POST /data-flow/v3/health-information/notify` returns synchronous `202 Accepted` in HIE-CM v3. No undocumented secondary Gateway receipt callback route (`hiu/on-notify`) was invented.
3. **Preserved M3-E Separation:** `POST /api/abdm/m3/data-push` (`handleDataPush`) continues to stop strictly at `RECEIVED` (`decryptionStatus: 'DECRYPTED'`, `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1`) with `0` `AbdmM3RetrievedRecord` writes during push intake, keeping M3-C/M3-E guarantees intact while adding contiguous `0..pageCount-1` page completeness verification.
4. **Known Sandbox Swagger Verification Items Deferred to M3-H:** Minor ABDM NHA Sandbox Swagger profile nuances (`statusResponses` vs `careContextStatus`, `VALID` vs `OK` HI status alias, `hipId`/`consentId` optionality) remain explicitly documented for M3-H live Swagger certification.

---

## 3. Files Modified & Created

| File | M3-F Change Summary |
| :--- | :--- |
| [abdmM3HealthInfoRequest.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3HealthInfoRequest.model.js) | Added `receiptRequestId` (partial unique string index), `receiptStatus` (`NOT_SENT`, `PENDING_RETRY`, `SENT`, `PERMANENT_FAILED`), `receiptRetryCount`, `lastReceiptAttemptAt`, `receiptErrorCode`, `completionLockId` (stripped in `redactHealthInfoRequest`), `completionLockedAt`, `completionPhase`, and compound `{ hospitalId: 1, status: 1, completionLockedAt: 1 }` index. |
| [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js) | Added `FHIR_VALIDATION_STATUSES`, `CLIENT_FORBIDDEN_COMPLETION_FIELDS`, `assertNoClientCompletionOverride()`, `validateAndSummarizeFhirBundle()` (FHIR R4 `Bundle` + `Composition` validation, Composition-prioritized `hiType` detection, consent `hiTypes` check, non-PHI `summary` metadata extraction), and `inferHiTypeFromFhirBundle()`. |
| [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js) | Added `unwrapAndPersistTransactionPages()`, `completeHealthInfoTransfer()`, `recoverPendingCompletions()`, `listRetrievedRecords()`, `getRetrievedRecordDetail()`, `purgeExpiredRetrievedRecords()`, `purgeTransactionStagingMaterial()`, `scrubRecordsForTransaction()`, `aggregateStatusResponses()`, and `classifyReceiptGatewayError()`; updated `prepareHealthInfoReceiptNotification()` and `getHealthInfoRequestDetail()`. |
| [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js) | Guarded `onHealthInfoHiuRequest()` against late callbacks regressing `COMPLETED` (`IGNORED_ALREADY_COMPLETED`); hardened `handleDataPush()` to require all contiguous pages `0..pageCount-1` before `RECEIVED`. |
| [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js) | Added `completeHealthInfoTransfer`, `listRetrievedRecords`, `getRetrievedRecordDetail`, and `purgeExpiredRecords`; passed `patientIdFilter` in `prepareHealthInfoReceiptNotification`. |
| [m3.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js) | Mounted `POST /health-info/requests/:transactionId/complete`, `GET /records`, `POST /records/purge-expired`, and `GET /records/:recordId` behind `verifyToken`, explicit M3 RBAC, and tenant limiters. |
| [test_abdm_m3_phase_f.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_f.js) | Added 20 offline automated integration, crypto, concurrency, crash-recovery, and security tests (`20 PASS, 0 FAIL, 0 SKIPPED`). |

---

## 4. Security & Reliability Guarantees

- **Strict Server-Authoritative Completion:** Client requests supplying `status`, `sessionStatus`, `statusResponses`, `hiStatus`, `completed`, `completedAt`, `receiptSentAt`, or `receiptStatus` are rejected with HTTP `400 CLIENT_STATUS_OVERRIDE_FORBIDDEN`.
- **Fail-Closed M3-E Gate:** Completion and receipt preparation fail closed (`503 M3E_RECEIPT_NOT_AUTHORIZED`) whenever `ABDM_M3_FIDELIUS_ENABLED=false` or `ABDM_TOKEN_ENCRYPTION_KEY` is missing/invalid.
- **Atomic Concurrency & Crash Recovery:** `completeHealthInfoTransfer` acquires an atomic MongoDB lease (`completionLockId` + `completionLockedAt`) restricting transitions to `['RECEIVED', 'PARTIAL_RECEIVED']`. Already-completed requests short-circuit idempotently without re-notifying Gateway; active locks reject `409 COMPLETION_IN_PROGRESS`; crashed/stale locks are safely reclaimed by `recoverPendingCompletions` reusing the persisted `receiptRequestId`.
- **Mid-Completion Consent Revocation & Expiry Defense:** Governing `AbdmM3ConsentArtefact` (`isUsableAt`) and staged page TTL (`expiresAt`) are re-verified before unwrapping AND immediately prior to dispatching Gateway notify. Revocation mid-completion aborts notification, marks `FAILED` (`CONSENT_REVOKED_MID_COMPLETION`), scrubs newly stored `AbdmM3RetrievedRecord` bundles (`purgeBundle`), and purges ephemeral key & page staging vaults (`purgeSensitiveMaterial`).
- **Transient vs Permanent Gateway Failure Handling:** `5xx`, `429`, `408`, network timeouts, and `LOCAL_ABDM_OUTBOUND_BLOCKED` preserve `RECEIVED`/`PARTIAL_RECEIVED` with `receiptStatus: 'PENDING_RETRY'`, increment retry counters, keep `completedAt: null`/`receiptSentAt: null`, and preserve `receiptRequestId`. Permanent `4xx` rejections mark terminal `FAILED` / `PERMANENT_FAILED` and block retry (`409 HEALTH_INFO_TRANSFER_FAILED`).
- **Clinical RBAC, Retention & Zero PHI Leakage:** `GET /records/:recordId` requires `DECRYPT_FHIR` (clinical practitioners or verified self-patient only; `hospitaladmin`/`clinicadmin` denied `403`), enforces `VIEW` vs `DOWNLOAD` consent `accessMode`, and blocks revoked/expired records (`403`/`410`). `POST /records/purge-expired` requires `ADMIN_PURGE`. Clinical plaintext and private keys never appear in logs, error payloads, `.toJSON()`, list summaries, or `AbdmM3AuditEvent`.
