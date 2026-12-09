# Medical365 HMS — ABDM M3-F Round 2 Security Audit Remediation Report

**Date:** 2026-12-08  
**Scope:** Remediation of all 4 findings (`2 MEDIUM`, `2 LOW`) identified in [M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_F_FINAL_INDEPENDENT_AUDIT.md) without starting M3-G or M3-H and without modifying M1/M2, `hip.service.js`, `.env`, or `client/`.  
**Status:** **`M3-F REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`**

---

## 1. Remediated Security & Correctness Fixes

### `MED-M3F-01` — Duplicate Receipt Notification on `PARTIAL_RECEIVED` (CLOSED)
- **File:** [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js)
- **Fix:**
  - Updated `completeHealthInfoTransfer()` idempotent short-circuit guard from `hiReq.status === 'COMPLETED' && hiReq.receiptSentAt` to `hiReq.receiptSentAt || hiReq.receiptStatus === 'SENT'`, covering `COMPLETED`, `PARTIAL_RECEIVED`, and `FAILED` transactions whose receipt was already dispatched while returning preserved `receiptRequestId` and counts cleanly without calling Gateway notify.
  - Constrained the atomic `AbdmM3HealthInfoRequest.findOneAndUpdate` lock filter (and null-lock fallback check) to require `receiptSentAt: null` and `receiptStatus: { $in: ['NOT_SENT', 'PENDING_RETRY'] }`, ensuring concurrent `/complete` calls on `PARTIAL_RECEIVED` never double-notify while legitimate retries after transient failures (`PENDING_RETRY` with `receiptSentAt === null`) still succeed using the preserved `receiptRequestId`.
- **Verification:** `M3F-21` proves transient `503` retry recovery on `PARTIAL_RECEIVED`, identical `receiptRequestId` reuse, `receiptStatus: 'SENT'`, and duplicate/concurrent `/complete` calls returning `duplicate: true` with zero extra Gateway notify calls.

### `MED-M3F-02` — Consent Revocation During Gateway HTTP Request (CLOSED)
- **File:** [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js)
- **Fix:**
  - After `m3Gateway.sendHealthInfoReceiptNotify` resolves, `completeHealthInfoTransfer()` freshly queries both `AbdmM3ConsentArtefact` (`isUsableAt(postNotifyNow)`) and `AbdmM3HealthInfoRequest` (`status` still in `['RECEIVED', 'PARTIAL_RECEIVED']` and `receiptSentAt === null`).
  - Constrains the final atomic `AbdmM3HealthInfoRequest.updateOne` commit filter with `status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] }` and `receiptSentAt: null` in addition to `completionLockId`.
  - If consent became unusable or a concurrent webhook halted/failed the transaction during Gateway RTT (`!postConsentUsable || !postHiOpen || !committedCleanly`), immediately scrubs `AbdmM3RetrievedRecord` entries (`scrubRecordsForTransaction` -> `purgeBundle()`), purges `AbdmM3DataPushTxn` staging vaults (`purgeTransactionStagingMaterial`), preserves terminal `FAILED`/`EXPIRED` status without overwriting to `COMPLETED`, releases `completionLockId`, emits `HEALTH_INFO_COMPLETION_ABORTED`, and rejects `403 CONSENT_REVOKED_OR_EXPIRED`.
- **Verification:** `M3F-22` simulates concurrent `REVOKED` + `FAILED` webhook transitions inside the mocked `abdmClient.call()` await window and verifies `403 CONSENT_REVOKED_OR_EXPIRED`, preserved `FAILED` state (`completedAt: null`), purged record bundles/summaries, purged vaults, and `HEALTH_INFO_COMPLETION_ABORTED` audit emission.

### `LOW-M3F-01` — Strict Receipt `correlationId` Validation & Server UUID Default (CLOSED)
- **Files:** [m3.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js), [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js)
- **Fix:**
  - Enforces strict RFC 4122 UUID validation (`m3Validation.UUID_HEADER_REGEX`) on `correlationId` whenever supplied in `POST /complete` or `completeHealthInfoTransfer()`, rejecting malformed/empty/non-string values with HTTP `400 INVALID_CORRELATION_ID`.
  - Checks for cross-transaction uniqueness collision against existing `AbdmM3HealthInfoRequest.receiptRequestId` and traps DB `E11000` errors on pre-dispatch update to fail cleanly with `409 DUPLICATE_CORRELATION_ID` rather than HTTP `500`.
  - Defaults to server-generated `crypto.randomUUID()` whenever `correlationId` is omitted and preserves existing `lockedHiReq.receiptRequestId` across retries.
- **Verification:** `M3F-23` covers malformed/empty/non-string rejection (`400`), valid uppercase-normalized UUID acceptance, duplicate UUID collision rejection (`409`), and automatic server-side UUID generation.

### `LOW-M3F-02` — Composition-less FHIR `collection` Validation & Summary Redaction (CLOSED)
- **Files:** [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js), [abdmM3RetrievedRecord.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js), [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js)
- **Fix:**
  - Updated `inferHiTypeFromFhirBundle()` with `COLLECTION_RESOURCE_TO_HI_TYPE` so Composition-less `collection`/`searchset` Bundles inspect entry `resourceType`s (`DiagnosticReport`, `ImagingStudy`, `MedicationRequest`, `MedicationDispense`, `MedicationStatement`, `Immunization`, `DocumentReference`, `Binary`, `Invoice`, `ChargeItem`, `Encounter`) before falling back, rejecting unconsented resource types with `hiStatus: 'ERRORED'`.
  - Updated `redactRecordSecrets()` (`toJSON()`/`toObject()`) to scrub `summary`, `fhirBundleId`, `checksumMd5`, and `encryptedFhirBundle` whenever `expired || consentValid === false || _consentInvalid === true`.
  - Updated `listRetrievedRecords()` to evaluate governing `AbdmM3ConsentArtefact.isUsableAt()` alongside `isExpiredAt()`, preserving `summary` only when consent AND retention remain active, and deleting `summary`, `fhirBundleId`, and `checksumMd5` when revoked, expired, or purged (`accessible: false, redacted: true`).
- **Verification:** `M3F-24` validates rejection of unconsented Composition-less `DiagnosticReport` collection bundles and verifies zero summary exposure across revoked consent, expired consent, expired `dataEraseAt`, and purged records while preserving valid active summary retrieval.

---

## 2. Full Verification Matrix (`NODE_ENV=test`)

| Suite / Check | Exit Code | Passed | Failed | Skipped | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Syntax Check (`node --check`) | `0` | **5 modified M3-F files** | 0 | 0 | Zero syntax errors |
| **`test_abdm_m3_phase_f.js`** | **`0`** | **24** | **0** | **0** | All 20 original + 4 remediation suites (`M3F-21`..`M3F-24`) + `M3E-VEC-01`; **`0` external HTTP calls** |
| **`test_abdm_m3_phase_e.js`** | **`0`** | **5** | **0** | **0** | Official `M3E-VEC-01` & crypto/audit gates (`0` external HTTP calls) |
| **`test_abdm_m3_phase_d.js`** | **`0`** | **11** | **0** | **0** | Consent, HI orchestration, race/quota & fail-closed checks |
| **`test_abdm_m3_phase_c.js`** | **`0`** | **8** | **0** | **0** | Gateway, callbacks, JWT push & RBAC (`0` external HTTP calls) |
| **`test_abdm_m3_phase_b.js`** | **`0`** | **13** | **0** | **0** | Foundation, schema, validation & RBAC (`0` external HTTP calls) |
| `test_abdm_outbound_guard.js` | `0` | 4 | 0 | 0 | Outbound guard enforced |
| `test_abdm_admin_endpoints.js` | `0` | — | 0 | — | Passed clean after transient MongoDB reset on prior run |
| 9 Active M1/M2 Suites (`phase1_fixes`, `phase2`, `2_1`, `2_1_1`, `2_2`, `2_2_1`, `phase4`, `phase7a`, `phase7b`) | `0` | **84** | **0** | **0** | Full M1/M2 & HMS non-regression |
| **Combined Active Total Post-Remediation** | **`0`** | **149** | **0** | **0** | **`+ test_abdm_admin_endpoints.js EXIT=0`** |

---

## 3. Remaining Limitations (Deferred to M3-H)

- All offline M3 suites mock MongoDB persistence and Gateway HTTP transport (`0` external HTTP calls). Live MongoDB replica-set partial unique index (`transactionId`, `receiptRequestId`, `AbdmM3DataPushTxn`) and TTL execution (`dataEraseAt`, `expiresAt`), plus NHA Sandbox Swagger schema confirmation (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`), remain deferred to M3-H.
- **Ready Status:** **`M3-F REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`**
