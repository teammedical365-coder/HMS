# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 Phase D Audit & Remediation Report

**Classification:** Security & Concurrency Remediation Summary  
**Scope Audited:** M3-C (`m3.callback.service.js`, `m3.config.js`, `m3.controller.js`), M3-D (`m3.consent.service.js`, `m3.dataflow.service.js`, `m3.validation.js`, `abdmM3AuditEvent.model.js`), and M3 design documentation (`docs/ABDM_M3/M3_SECURITY_DESIGN.md`).  
**Outcome:** All identified High & Medium findings remediated and verified in offline tests (`server/test/test_abdm_m3_phase_e.js` — `[M3E-SEC-AUDIT-01]`, plus updated `M3-B`/`M3-C`/`M3-D` suites).

---

## 1. Audited Findings & Implemented Remediations

### `[HIGH-1]` Atomic Monotonic Consent State Transitions & Sticky `REVOKED` Protection
- **Risk Found:** `onConsentInit`, `onConsentStatus`, and `onConsentHiuNotify` read `AbdmM3ConsentRequest` with `findOne()`, mutated state in JS, and persisted with `.save()`, risking lost `artefactIds` updates or out-of-order state overwrites under concurrent Gateway callbacks. Additionally, `AbdmM3ConsentArtefact` updates in `onConsentStatus` / `onConsentHiuNotify` / `onConsentFetch` could allow a delayed `EXPIRED`/`DENIED`/`GRANTED` callback to overwrite an already-`REVOKED` artefact.
- **Remediation Implemented:**
  - Added `getAllowedPredecessorsForConsentStatus(targetStatus)` and exported `IRREVERSIBLE_CONSENT_STATES` in `server/src/modules/abdm/m3/m3.validation.js`.
  - Updated `onConsentInit`, `onConsentStatus`, and `onConsentHiuNotify` in `server/src/modules/abdm/m3/m3.callback.service.js` to perform conditional atomic `findOneAndUpdate` transitions guarded by `status: { $in: getAllowedPredecessorsForConsentStatus(nextStatus) }` and atomic `$addToSet: { artefactIds: { $each: ... } }` when running against connected MongoDB or atomic query mocks (`hasLiveOrMockedQuery`), preserving fallback `.save()` compatibility for lightweight offline mocks.
  - Enforced sticky `REVOKED` protection on `AbdmM3ConsentArtefact`: non-`REVOKED` terminal updates (`EXPIRED`, `DENIED`) include `{ status: { $ne: 'REVOKED' }, revokedAt: null }` in their filter; `onConsentFetch` uses guarded `findOneAndUpdate` on live Mongo connections so a delayed fetch cannot revive a concurrently revoked/expired artefact.

### `[HIGH-2]` Full `consentId` Cascade Discovery & Ephemeral Key Vault Purge on Consent Revocation
- **Risk Found:** `onConsentStatus` previously relied solely on `reqDoc.artefactIds` before cancelling active `AbdmM3HealthInfoRequest` records. If an orphan/out-of-order artefact had not yet been recorded into `reqDoc.artefactIds`, active health info requests could miss cancellation. Furthermore, `EPHEMERAL_KEY_VAULT` entries were left unpurged until TTL expiry after consent revocation/expiry or `HI_ON_REQUEST_FAILED`.
- **Remediation Implemented:**
  - `onConsentStatus` (`m3.callback.service.js`) now queries all matching `AbdmM3ConsentArtefact` rows (`$or: [{ consentId: { $in: initialIds } }, { consentRequestId }]`), merges their `consentId`s before failing active `AbdmM3HealthInfoRequest` rows (including `'RECEIVED'` pre-M3-F states), and calls `purgeKeyVaultsForConsentIds(...)`.
  - Added `purgeKeyVaultForHiReq` / `purgeKeyVaultsForConsentIds` helpers (`m3.callback.service.js`) invoked on `onConsentStatus` (`REVOKED`/`EXPIRED`/`DENIED`), `onConsentHiuNotify` (`REVOKED`/`EXPIRED`/`DENIED`), `onHealthInfoHiuRequest` (`FAILED`), and `handleDataPush` (`CONSENT_REVOKED_OR_EXPIRED`), immediately nullifying `ephemeralPrivateKeyEncrypted` and `receiverNonceEncrypted` and setting `decryptionStatus = 'PURGED'`.

### `[HIGH-3]` Patient Self-Ownership (`patientIdFilter`) Enforcement Across Sync, Artefact Fetch & Timeline Queries
- **Risk Found:** `syncConsentRequestStatus`, `fetchConsentArtefactDetail`, and the `AbdmM3AuditEvent.find` timeline query inside `getConsentRequestDetail` (`server/src/modules/abdm/m3/m3.consent.service.js`) omitted `patientIdFilter`.
- **Remediation Implemented:**
  - Added `patientIdFilter = null` support to `syncConsentRequestStatus` and `fetchConsentArtefactDetail` (`m3.consent.service.js`), passed cleanly by `m3.controller.js` (`req.m3PatientIdFilter || null`).
  - Added `if (patientIdFilter) auditQuery.patientId = patientIdFilter;` to the audit timeline query inside `getConsentRequestDetail`.

### `[HIGH-4]` Stale Security Documentation Reconciliation (`M3_SECURITY_DESIGN.md`)
- **Risk Found:** Section 5.1 of `docs/ABDM_M3/M3_SECURITY_DESIGN.md` still described an outdated Bearer-presence description from initial planning rather than the active M3-C remediated JWT/JWKS verifier and optional client allow-list.
- **Remediation Implemented:**
  - Added `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS` enforcement (`allowedClients` -> `403 DATA_PUSH_CLIENT_FORBIDDEN`) in `m3.config.js` (`resolveDataPushAuthConfig`) and `m3.callback.service.js` (`verifyDataPushBearerToken`), alongside `maxEntryCiphertextBytes`.
  - Reconciled `docs/ABDM_M3/M3_SECURITY_DESIGN.md` Sections 4 and 5 and `docs/ABDM_M3/M3_API_MAPPING.md` to accurately reflect fail-closed peer JWT/JWKS + `allowedClients` verification and verified M3-E Fidelius cryptography.

### `[MEDIUM-1]` Denied HI Request Audit Emission & Expanded Secret Scrubbing
- **Risk Found:** `requestHealthInfoTransfer` rejected `CLIENT_KEYMATERIAL_NOT_ALLOWED`, `PATIENT_CONSENT_MISMATCH`, and `validateHipAndCareContexts` failures without emitting `HI_REQUEST_DENIED` audit records; `AbdmM3AuditEvent` needed explicit key scrubbing for Fidelius secret identifiers (`sharedSecret`, `aesKey`, `keyMaterial`, `nonce`, `plaintext`, PEM private key blocks).
- **Remediation Implemented:**
  - Added `safeRecordAudit({ action: 'HI_REQUEST_DENIED', outcome: 'DENIED', ... })` before throwing `CLIENT_KEYMATERIAL_NOT_ALLOWED`, `PATIENT_CONSENT_MISMATCH`, and `validateHipAndCareContexts` rejections in `server/src/modules/abdm/m3/m3.dataflow.service.js`.
  - Expanded `FORBIDDEN_METADATA_KEY_RE` and `sanitizeAuditString` in `server/src/models/abdmM3AuditEvent.model.js` to scrub `sharedsecret`, `aeskey`, `keymaterial`, `nonce`, `plaintext`, quoted JSON secret fields, and PEM `-----BEGIN ... KEY-----` blocks.

---

## 2. Verification Summary
- Verified all M3-D audit fixes automatically in `server/test/test_abdm_m3_phase_e.js` (`[M3E-SEC-AUDIT-01]` & `[M3E-PUSH-01]`) with `0` external calls and full regression pass on `test_abdm_m3_phase_d.js` (`9 PASS, 0 FAIL`) and `test_abdm_m3_phase_c.js` (`8 PASS, 0 FAIL`).
