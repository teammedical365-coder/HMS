# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 (M3-C) Final Security & Architecture Audit

**Audit Date:** 2026-12-08  
**Audit Scope:** Strictly Read-Only Security & Architecture Gate after Phase M3-C (`m3.gateway.service.js`, `m3.callback.service.js`, `m3.controller.js`, `m3.routes.js`, shared bridge/inbox/app wiring, M3 config/validation/models, and offline test coverage)  
**Target Decision:** Approve or Block Progression to Phase M3-D (Consent & Health-Info Orchestration)

> ## EXECUTIVE GATE DECISION: **`NOT APPROVED FOR M3-D`**
>
> Phase M3-C has **strong** Gateway callback verification, HIU tenant correlation, clinical RBAC, SSRF hardening, M1/M2 non-regression (`108 PASS, 0 FAIL, 0 SKIPPED` across 12 offline suites), and clean enforcement of the `M3-E` Fidelius `BLOCKED` boundary on clinical record storage.  
> However, **Check 1 (`HIP -> HIU Data Push Authentication`) FAILS with a `CRITICAL BLOCKER`**: `POST /api/abdm/m3/data-push` accepts **any arbitrary string with length `>= 12`** in `Authorization: Bearer <token>`, makes `TIMESTAMP` replay protection **optional**, omits mandatory `REQUEST-ID` tracking/deduplication, and allows an unauthenticated caller who knows an active `transactionId` to poison `{ transactionId, pageNumber }` slots and advance `AbdmM3HealthInfoRequest.status` to `'TRANSFERRING'` / `'RECEIVED'` while M3-E Fidelius GCM authentication is `BLOCKED`.
>
> **Do not begin M3-D until all Mandatory Remediation items below are implemented and re-verified.**

---

## 1. Files Inspected (Read-Only)

### M3 Modules (`server/src/modules/abdm/m3/`)
- [m3.gateway.service.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.gateway.service.js) (full, `1-255`)
- [m3.callback.service.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js) (full, `1-645`)
- [m3.controller.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js) (full, `1-243`)
- [m3.routes.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js) (full, `1-58`)
- [m3.config.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js) (full, `1-300`)
- [m3.validation.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js) (`1-200`, `340-1023`)

### Shared ABDM, App, Middleware & Models (`server/src/`)
- [abdm.callbacks.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js) (full, `1-326`) & git diff
- [abdm.inbox.processor.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.inbox.processor.js) (full, `1-140`) & git diff
- [abdm.client.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.client.js) (`1-390`)
- [abdm.config.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.config.js) (full, `1-519`)
- [hip.service.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/hip.service.js) (git status / git diff = clean; targeted grep lines `346-361`, `893-898`)
- [app.js](file:///D:/Medical365%20Project/HMS/server/src/app.js) (`265-340`, `435-475`) & git diff
- [tenantModels.js](file:///D:/Medical365%20Project/HMS/server/src/db/tenantModels.js) & [hospital.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/hospital.model.js) (git diff)
- [abdmInbox.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmInbox.model.js) (full, `1-32`)
- [abdmM3ConsentRequest.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentRequest.model.js) (full, `1-98`)
- [abdmM3ConsentArtefact.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js) (full, `1-121`)
- [abdmM3HealthInfoRequest.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3HealthInfoRequest.model.js) (full, `1-75`)
- [abdmM3DataPushTxn.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3DataPushTxn.model.js) (full, `1-152`)
- [abdmM3RetrievedRecord.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js) (full, `1-139`)
- [abdmM3AuditEvent.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3AuditEvent.model.js) (full, `1-129`)
- [auth.middleware.js](file:///D:/Medical365%20Project/HMS/server/src/middleware/auth.middleware.js) (`1-200`), [tenantResolver.js](file:///D:/Medical365%20Project/HMS/server/src/middleware/tenantResolver.js) (`1-100`), [rateLimiter.js](file:///D:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js) (`1-100`, `480-601`)

### Documentation & Automated Tests
- [M3_API_MAPPING.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md), [M3_SECURITY_DESIGN.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_SECURITY_DESIGN.md), [M3_PHASE_AB_REVIEW_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_AB_REVIEW_REPORT.md), [M3_M2_INTEGRATION_CONTRACT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_M2_INTEGRATION_CONTRACT.md), [M3_IMPLEMENTATION_LOG.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_LOG.md), [M3_TEST_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md)
- [test_abdm_m3_phase_c.js](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js) (`460-865`) + live offline execution of all 12 ABDM/HMS suites

---

## 2. Mandatory Audit Check Verdicts

| # | Mandatory Audit Check | Verdict | Blocking Status | Key Summary |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **HIP -> HIU Data Push Authentication & Anti-Replay** | **`FAIL`** | **`BLOCKER`** | Treats `Bearer <token>` header presence + `length >= 12` as auth (`M3C-PUSH-01` uses `Bearer valid_hip_gateway_token_123456`); makes `TIMESTAMP` optional; allows unauthenticated `(transactionId, pageNumber)` poisoning & `HealthInfoRequest` status transition to `RECEIVED` before M3-E AEAD exists. |
| **2** | **Gateway Callback Security (JWKS, Replay, Tenant Correlation)** | **`PASS`** | Hardening Note | All 5 HIU callbacks run behind fail-closed `verifyAbdmCallback` (JWKS/SPKI JWT, mandatory `TIMESTAMP`, unique `AbdmInbox {requestId, path}`). `assertHiuTenantConsistency` correlates strictly from persisted M3 records & denies `X-HIU-ID` mismatch (`403`). Minor hardening: compound-unique `consentId` lookup & Gateway signature verification on `consent/on-fetch`. |
| **3** | **Internal Routes, RBAC, Ownership & Tenant Isolation** | **`PASS`** | Hardening Note | `authorizeM3` pins `hospitalId` strictly from `req.user.hospitalId` (blocks cross-tenant query/header spoofing), isolates clinical practitioners vs governance admins, denies excluded roles & demos, verifies `PatientAuth.linkedPatientProfileId` ownership. |
| **4** | **M3-E Crypto / PHI Boundary & Outbound Gateway Hardening** | **`PASS`** | `M3-E BLOCKED` Gate Held | Outbound calls use `abdmClient.call()` (`maxRedirects: 0`, `LOCAL_ABDM_OUTBOUND_BLOCKED`, no POST 5xx retries); `fideliusInteropVerified: false`; zero decryption & zero `AbdmM3RetrievedRecord` writes; push vault encrypts with AES-256-GCM (`v2:`) and caps TTL to `dataEraseAt` (see Check 1 for unauthenticated staging risk). |
| **5** | **M1/M2 Regression & Parallel Isolation** | **`PASS`** | None | `hip.service.js` has `0` diff lines; M3 collections isolated in `AbdmM3*` Master DB models; minimal additive hooks in `abdm.callbacks.js`, `abdm.inbox.processor.js`, `abdmInbox.model.js`, `hospital.model.js`, `app.js`; all 12 offline suites pass (`108 PASS, 0 FAIL, 0 SKIPPED`). |
| **6** | **HIE-CM v3 Protocol Locks, Swagger Gates & Test Fidelity** | **`PARTIAL / BLOCKED`** | Sandbox & Pre-M3-D Test Fix | `M3C-PUSH-01` synthetic non-JWT Bearer string masked Check 1 failure; live NHA Sandbox Swagger locks (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, `REGNO` vs `NMC`, live HIP `/data-push` token issuer) & live MongoDB index execution remain `BLOCKED` until Sandbox/DB testing. |

---

## 3. Detailed Evidence & Technical Findings

### Check 1: HIP -> HIU Data Push Authentication — `FAIL` (`BLOCKER`)

#### Critical Finding C1 — Bearer Header Presence & `length >= 12` Accepted as Authentication (`BLOCKER`)
- **Locations:**
  - [m3.controller.js:187-202](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js#L187-L202) (`verifyM3DataPush`)
  - [m3.callback.service.js:485-493](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L485-L493) (`handleDataPush`)
  - [test_abdm_m3_phase_c.js:647-664](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js#L647-L664)
- **Observed Code Evidence:**
  - `verifyM3DataPush` checks only:
    ```js
    const authHeader = String(req.get('Authorization') || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || token.length < 12) {
        return res.status(401).json(...);
    }
    ```
  - `handleDataPush` repeats the exact same `bearerToken.length < 12` check (`m3.callback.service.js:486-493`).
  - Neither middleware nor service parses a JWT, verifies a signature via `ABDM_JWKS_URL` / configured Gateway public key, validates `exp`/`iss`/`aud`, or calls any trusted Gateway session/certificate introspection source.
  - Empirically confirmed by [test_abdm_m3_phase_c.js:648-659](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js#L648-L659): passing `Authorization: 'Bearer valid_hip_gateway_token_123456'` (an arbitrary non-JWT string) yields `HTTP 202 Accepted` (`p0Res.status === 202`).

#### Critical Finding C2 — Optional Anti-Replay `TIMESTAMP`, Missing `REQUEST-ID`, and Pre-M3-E State/Page-Slot Poisoning (`BLOCKER`)
- **Locations:**
  - [m3.callback.service.js:495-501,558-610](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L495-L501)
  - [abdmM3DataPushTxn.model.js:84-90](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3DataPushTxn.model.js#L84-L90)
- **Observed Code Evidence & Exploit Path:**
  1. `m3.callback.service.js:495-501` guards replay **only if** `rawTs` is supplied (`if (rawTs) { m3Validation.validateReplayWindow(rawTs); }`). Omitting `TIMESTAMP` completely bypasses replay checks. `REQUEST-ID` is not required or deduplicated.
  2. In Phase M3-C, Fidelius M3-E cryptography (`ECDH + HKDF-SHA256 + AES-256-GCM` 128-bit auth tag check) is `BLOCKED` and does not run. Consequently, `/api/abdm/m3/data-push` currently has **neither** transport Bearer authentication **nor** AEAD ciphertext authentication.
  3. Any unauthenticated internet client knowing an active `transactionId` in `'ACKNOWLEDGED'` / `'TRANSFERRING'` state can send any syntactically valid `validateDataPushPayload` JSON (any valid EC SPKI DER public key + 32-byte nonce + `entries: [{ content: 'X', careContextReference: 'CC1' }]`) with `Authorization: Bearer 123456789012` and no `TIMESTAMP`. `handleDataPush` will:
     - Persist a fraudulent `DATA_PUSH_PAGE` with `decryptionStatus: 'RECEIVED'`, permanently claiming unique index `{ transactionId, pageNumber }` (`abdmM3DataPushTxn.model.js:84-90`) and causing the real HIP's legitimate push for that page to hit `E11000` (`duplicate: true`) and be ignored (**Denial-of-Service / page-slot poisoning**).
     - Set `hiReq.expectedPageCount = v.pageCount`, add `pageNumber` to `hiReq.receivedPages`, and transition `AbdmM3HealthInfoRequest.status` to `'TRANSFERRING'` or `'RECEIVED'`!
- **Positive Controls Observed (Keep & Preserve):**
  - `handleDataPush` rejects revoked/expired artefacts (`403 CONSENT_REVOKED_OR_EXPIRED`), checks `AbdmM3HealthInfoRequest` status, verifies vault key existence (`EPHEMERAL_KEY_VAULT`), writes **zero** `AbdmM3RetrievedRecord` rows, runs zero decryption, wraps stored encrypted payloads via `AbdmLinkToken.encryptToken` (`v2:...`), binds TTL to `artefact.permission.dataEraseAt`, and explicitly returns `fideliusStatus: 'PENDING_M3E_CRYPTO'` (never misrepresenting unverified ciphertexts as clinical FHIR records).

---

### Check 2: Gateway Callback Security — `PASS` *(with Low/Medium Hardening Notes)*

- **Verified Controls:**
  1. **JWKS / SPKI Signature Mandatory & Fail-Closed:** [app.js:319-321](file:///D:/Medical365%20Project/HMS/server/src/app.js#L319-L321) routes all Gateway callbacks through `abdmCallbackLimiter -> verifyAbdmCallback -> abdmCallbackHandler`. [abdm.callbacks.js:225-264](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js#L225-L264) enforces matching `X-CM-ID` (`401`), verifies Bearer JWTs via `jose.jwtVerify` against remote `ABDM_JWKS_URL` or configured `ABDM_CALLBACK_PUBLIC_KEY` (`RS256/RS384/RS512/ES256/ES384/PS256`, `requiredClaims: ['exp']`, optional issuer/audience, kid-cooldown refresh on `ERR_JWKS_NO_MATCHING_KEY`), and fails closed `503` whenever verification keys are absent in production/staging or when `!config.allowUnsignedCallbacks`.
  2. **Replay & Anti-Tampering:** `TIMESTAMP` header or `body.timestamp` is strictly **mandatory** (`abdm.callbacks.js:272-276`, `+/- 15 min` window). `abdmCallbackHandler` requires `REQUEST-ID` (`286-287`) and enforces idempotency via unique `AbdmInbox` index `{ requestId: 1, path: 1 }` ([abdmInbox.model.js:29](file:///D:/Medical365%20Project/HMS/server/src/models/abdmInbox.model.js#L29)).
  3. **Untrusted `X-HIU-ID` Cannot Override Tenant Scope:** [abdm.callbacks.js:290](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js#L290) sanitizes incoming header via `extractSafeHiuId(req)` (`^[A-Za-z0-9._:@/-]{2,128}$`). In [m3.callback.service.js:61-89,99-478](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L61-L89), all 5 HIU handlers resolve the persisted record first by `requestId`, `consentRequestId`, `fetchRequestId`, `consentId`, or `transactionId` and run `assertHiuTenantConsistency`: missing correlation rejects with `404 UNKNOWN_M3_CORRELATION` (`err.unhandled = true` -> `AbdmInbox.status = 'UNHANDLED'`), and mismatched `X-HIU-ID` fails closed `403 HIU_ID_TENANT_MISMATCH` + writes a tenant-scoped `CALLBACK_TENANT_MISMATCH` audit event.
  4. **Consent Revocation Propagation:** `onConsentHiuNotify` (`REVOKED`/`DENIED`/`EXPIRED`) updates artefacts (`revokedAt`), fails in-flight `AbdmM3HealthInfoRequest` records (`INITIATED`/`REQUESTED`/`ACKNOWLEDGED`/`TRANSFERRING` -> `FAILED`), and records audit history.
- **Hardening Notes (Non-Blocker for M3-C, Address Before Go-Live / M3-D):**
  - **[Medium M1] `consentId` Lookup Uniqueness:** [abdmM3ConsentArtefact.model.js:77](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js#L77) indexes `{ hospitalId: 1, consentId: 1 }` uniquely, while [m3.callback.service.js:206,337](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L206) calls `AbdmM3ConsentArtefact.findOne({ consentId })`. While ABDM CM generates globally unique UUIDs, adding `{ consentId: 1 }` global uniqueness or filtering `{ consentId, ...(hiuId ? { 'hiu.id': hiuId } : {}) }` prevents cross-tenant ambiguity even with non-UUID synthetic IDs.
  - **[Low L1] Gateway Artefact Signature Verification:** `onConsentFetch` stores `consent.signature` into `artefactSignature` (`select: false`) without verifying the Gateway signature over the fetched artefact yet (`M3-D/M3-E` item).

---

### Check 3: Internal Route Security, RBAC, Ownership & Tenant Isolation — `PASS` *(with Low Hardening Note)*

- **Verified Controls:**
  1. **Strict JWT + Session Middleware:** [m3.routes.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js) gates `m3Router` with `verifyToken` ([auth.middleware.js:73-200](file:///D:/Medical365%20Project/HMS/server/src/middleware/auth.middleware.js#L73-L200), checking JWT signature, `TokenBlacklist`, `tokenVersion`, and active `Session`) plus `abdmStatusLimiter`.
  2. **Tenant Pinning & Hospital/Clinic Isolation:** [m3.controller.js:43-114](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js#L43-L114) (`authorizeM3`) derives `targetHospitalId` strictly from `req.user.hospitalId` for hospital/clinic actors (only verified `isPlatformAdmin` with `hospitalId == null` can select an explicit ObjectId `hospitalId`, preventing cross-tenant query/header spoofing — verified in `M3C-ROUTES-01`). Hospital-scoped `superadmin`/`centraladmin` accounts are denied (`403 Invalid tenant role configuration`), as are demo accounts (`isPacificDemo || isDemoAccount`, `403`).
  3. **Normalized Role Matrix:** [m3.validation.js:82-140,883-987](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L82-L140) avoids unsafe `.includes('lab')` matching, denies non-clinical staff (`reception*`, `accountant`, `billing`, `cashier`, `pharmac*`, `lab*`, `patholog*`, `phlebotom*`, `ot*`, `*assistant`), separates clinical practitioners (`DECRYPT_FHIR`) from governance admins (`READINESS`, `ADMIN_PURGE`), and audits denials (`RBAC_<ACTION>_DENIED`).
  4. **Patient Self-Ownership Verification:** `verifyPatientSelfOwnership` (`m3.controller.js:21-38`) verifies `authUserId === targetPatientId` or `PatientAuth.findOne({ _id: authUserId, hospitalId, status: 'Active' }).linkedPatientProfileId === targetPatientId`, blocking `patient` role without matching `patientId` (`403`) or provider `READINESS` (`403`).
  5. **Audit & Secret Exposure Hygiene:** `AbdmM3AuditEvent` ([abdmM3AuditEvent.model.js:12-127](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3AuditEvent.model.js#L12-L127)) scrubs `FORBIDDEN_METADATA_KEY_RE`, bearer tokens, ABHA, Aadhaar, and mobile numbers in `pre('save')` and `recordEvent()`, and blocks `update*`/`delete*`/`bulkWrite` (`403 AUDIT_IMMUTABLE`). Encrypted fields in `ConsentArtefact`, `DataPushTxn`, and `RetrievedRecord` declare `select: false` and redact in `.toJSON()`.
- **Low Hardening Note (`L2`):** When `patient` filters `listConsentRequests`/`listHealthInfoRequests` by `patientId`, also filtering `patientModel` from `hospital.clinicType` (`'clinic' ? 'ClinicPatient' : 'User'`) avoids relying solely on ObjectId disjointness across patient collections.

---

### Check 4: M3-E Crypto / PHI Boundary & Outbound Gateway Hardening — `PASS` *(with `M3-E BLOCKED` Preserved; Subject to Check 1)*

- **Verified Controls:**
  1. **Outbound Gateway Client:** [m3.gateway.service.js:42-60,230-243](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.gateway.service.js#L42-L60) delegates all 6 outbound HIU endpoints to `abdmClient.call('post', ...)` ([abdm.client.js:276-330](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.client.js#L276-L330)), enforcing `assertOutboundAllowed` (`LOCAL_ABDM_OUTBOUND_BLOCKED` in local `NODE_ENV=test`), `maxRedirects: 0`, `ipv4HttpsAgent`, `REQUEST-ID`/`TIMESTAMP`/`X-CM-ID`/`X-HIU-ID`, controlled single auth refresh on `401`, and `retryable: false` on POST mutations.
  2. **SSRF-Safe `dataPushUrl` Validation:** [m3.config.js:118-233](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js#L118-L233) computes `dataPushUrl` server-side only and rejects non-HTTPS, userinfo credentials, queries/fragments, non-443 ports, raw/numeric/hex IPs, metadata/local domains, marketing hosts, DNS-rebinding suffixes (`nip.io`, `sslip.io`, `xip.io`, etc.), and `/` root paths.
  3. **M3-E Crypto Isolation:** [m3.config.js:262,277-290](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js#L262) locks `fideliusInteropVerified: false` (`readyForLiveHiuTraffic: false`). `m3.callback.service.js` contains zero Fidelius ECDH/HKDF/GCM decryption and writes zero `AbdmM3RetrievedRecord` entries. Encrypted incoming bundles use `AbdmLinkToken.encryptToken` (`v2:...`) with TTL capped by `bindExpiresAtToDataEraseAt`.
  4. **Pre-Limiter Middleware Placement:** `POST dataPushPath` ([app.js:323-328](file:///D:/Medical365%20Project/HMS/server/src/app.js#L323-L328)) mounts before `generalLimiter` and `tenantResolver` behind `express.json({ limit: '2mb' })`, `mongoSanitize()`, `hpp()`, and distributed `abdmM3DataPushLimiter` (`buildAbdmStore('abdm_m3_data_push')`). *(Low hardening note: validate at startup that custom `ABDM_M3_DATA_PUSH_PATH` never shadows `/api/abdm/m3/(readiness|consents|health-info|audit-events)`.)*

---

### Check 5: M1/M2 Regression & Parallel Isolation — `PASS`

- **Observed `git status` & `git diff` Verification:**
  - [hip.service.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/hip.service.js) has **zero** modifications (`git diff` empty).
  - Shared integration changes are minimal and additive:
    - [hospital.model.js:132-146](file:///D:/Medical365%20Project/HMS/server/src/models/hospital.model.js#L132-L146): nullable `abdm.hiuId` without unsafe inline unique/sparse index (`abdm.hipId` untouched).
    - [tenantModels.js:498-504](file:///D:/Medical365%20Project/HMS/server/src/db/tenantModels.js#L498-L504): Master DB registration of the 6 `AbdmM3*` collections alongside untouched M1/M2 collections.
    - [abdmInbox.model.js:10](file:///D:/Medical365%20Project/HMS/server/src/models/abdmInbox.model.js#L10): added nullable indexed `hiuId`.
    - [abdm.callbacks.js:25-26,290-296](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js#L25-L26): extended `ABDM_CALLBACK_PATH` for `/hiu/` prefixes and `hiuId` extraction while preserving `PATIENT_SHARE_CALLBACK_SUFFIX` (HTTP `200`) and all M1/M2 routes.
    - [abdm.inbox.processor.js:16-22,46-64,100-103](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.inbox.processor.js#L16-L22): dispatches `HIU_ROUTES` cleanly and leaves `ROUTES` -> `hip[handlerName]` untouched; sets `UNHANDLED` on `err.unhandled`.
    - *(Pre-existing uncommitted M1 Phase 7A updates in `abha.service.js` and `abdm.config.js` remain intact and pass all Phase 7A/7B checks.)*
- **Live Offline Test Execution Results (Run During Audit, `NODE_ENV=test`, `0` External HTTP Calls):**
  - `test_abdm_m3_phase_b.js`: **13 PASS, 0 FAIL, 0 SKIPPED**
  - `test_abdm_m3_phase_c.js`: **7 PASS, 0 FAIL, 0 SKIPPED** *(see Check 1 & High H1 regarding `M3C-PUSH-01`)*
  - `test_abdm_m1_phase7b.js`: **15 PASS, 0 FAIL** (M1 ABHA + M2 HIP callbacks + HMS core)
  - 9 remaining M1 suites (`outbound_guard`, `phase1_fixes`, `phase2`, `phase2_1`, `phase2_1_1`, `phase2_2`, `phase2_2_1`, `phase4`, `phase7a`): **73 PASS, 0 FAIL**
  - **Combined Total:** **108 PASS, 0 FAIL, 0 SKIPPED** across 12 suites.

---

### Check 6: HIE-CM v3 Protocol Locks & Test Fidelity — `PARTIAL / BLOCKED`

- **High Finding H1 — Test Case `M3C-PUSH-01` Validated Arbitrary Bearer Strings:**
  - [test_abdm_m3_phase_c.js:647-664](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js#L647-L664) sent `Authorization: 'Bearer valid_hip_gateway_token_123456'` without `REQUEST-ID` replay checks or JWT/JWKS validation and asserted `202 Accepted`, masking Critical Findings `C1` and `C2`. It also omitted a missing-`TIMESTAMP` negative test case.
- **Preserved External Verification Gates (`BLOCKED` Until Sandbox / DB Stage):**
  1. **Live NHA Sandbox OpenAPI/Token Inspection (`M3-H`):** Confirm exact Gateway field choices flagged in [M3_API_MAPPING.md:151](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md#L151) (`statusResponses` vs `careContextStatus`, `hiStatus` `'VALID'` vs `'OK'`, `requester.identifier.type` `'REGNO'` vs `'NMC'`, callback prefix variants `/api/hiecm/consent/...` without `/v3/` vs `ABDM_CALLBACK_PATH`, and exact token claims/signing JWKS sent by ABDM Sandbox HIPs on peer `dataPushUrl`).
  2. **Fidelius Crypto (`M3-E`):** Remains strictly `BLOCKED` (`fideliusInteropVerified: false`) until short-Weierstrass `Curve25519` ECDH + HKDF-SHA256 + AES-256-GCM + MD5 are verified byte-for-byte against official `mgrmtech/fidelius-cli` reference vectors.
  3. **Live MongoDB Indexes:** Partial unique indexes and TTL index reaping have only been inspected at the Mongoose schema level (`M3-C` unit tests mocked static Mongoose queries) and must run against an isolated test MongoDB instance before Sandbox/Staging.

---

## 4. Required Remediation Before Approving M3-D

1. **[MUST FIX — BLOCKER C1] Remove `bearerToken.length >= 12` Heuristic & Enforce Real Peer Data-Push Token Verification:**
   - Replace the length check in `verifyM3DataPush` (`m3.controller.js`) and `handleDataPush` (`m3.callback.service.js`) with fail-closed token verification:
     - Verify incoming Bearer JWT cryptographically (`RS256`/`ES256`/`PS256`) using ABDM's public JWKS (`ABDM_DATA_PUSH_JWKS_URL` or `ABDM_JWKS_URL` / configured `ABDM_CALLBACK_PUBLIC_KEY` via `verifySignature`), enforcing `exp` and configured `iss`/`aud` claims, failing closed (`401`/`503`) on missing, non-JWT, expired, or invalid tokens (and blocking unsigned bypasses outside explicit `NODE_ENV=test` test keys — never accepting arbitrary strings).
     - *(Note for Sandbox testing M3-H: verify live Sandbox HIP `dataPushUrl` Bearer tokens directly against `ABDM_JWKS_URL` / Gateway cert endpoint; if NHA uses a separate Keycloak client realm JWKS for `/sessions` vs callback JWTs, configure `ABDM_DATA_PUSH_JWKS_URL` explicitly — never fall back to header-presence auth.)*
2. **[MUST FIX — BLOCKER C2] Make `TIMESTAMP` & `REQUEST-ID` Mandatory and Block Pre-M3-E Page/Status Poisoning:**
   - Reject `/api/abdm/m3/data-push` with `400` whenever `TIMESTAMP` or `REQUEST-ID` is missing, malformed, or outside `validateReplayWindow()` (no `if (rawTs)` bypass).
   - Do **not** let unauthenticated or non-Fidelius-verified pushes permanently occupy `{ transactionId, pageNumber }` slots or advance `AbdmM3HealthInfoRequest.status` to `'RECEIVED'`/`'TRANSFERRING'`: while `!m3Config.fideliusInteropVerified`, either fail closed `503 FIDELIUS_CRYPTO_NOT_ENABLED` unless an explicit isolated staging flag is enabled with cryptographic Bearer verification, OR use a separate staging status (`'STAGED_UNVERIFIED'`) that never marks a request `'RECEIVED'` before `M3-E` GCM tag verification succeeds.
3. **[MUST FIX — HIGH H1] Update `test_abdm_m3_phase_c.js` Security Gate Tests:**
   - Assert that arbitrary non-JWT Bearer tokens (`'Bearer valid_hip_gateway_token_123456'`), invalid/expired JWT signatures, missing `TIMESTAMP`, and missing `REQUEST-ID` fail closed (`401`/`400`), and test valid JWT verification using a local ephemeral RSA/EC JWK keypair (zero outbound calls).
4. **[RECOMMENDED — MEDIUM M1 / LOW L1–L3]:**
   - Make `AbdmM3ConsentArtefact.consentId` globally unique (or scope `findOne({ consentId, ...(hiuId ? { 'hiu.id': hiuId } : {}) })` in `m3.callback.service.js`).
   - Add startup validation ensuring `m3Config.dataPushPath` does not collide with `/api/abdm/m3/(readiness|consents|health-info|audit-events)`.
   - Plan live MongoDB integration tests (unique partial indexes, `E11000` concurrency, TTL expiry) and Gateway `artefactSignature` verification alongside M3-D/M3-E.

---

## 5. Initial Audit Sign-Off

- **Initial M3-C Status (Pre-Remediation):** **HOLD — `NOT APPROVED FOR M3-D`**
- **Re-Audit Trigger:** Remediate Items 1–3 above (`verifyM3DataPush`, `handleDataPush`, and `test_abdm_m3_phase_c.js`), confirm all 12 offline suites + new cryptographic Bearer/replay rejection tests pass (`0 FAIL`), and re-run the M3-C Security Gate before starting Phase M3-D.

---

## 6. Post-Remediation Status Update (2026-12-08)

- **Remediation Report:** [M3_PHASE_C_SECURITY_REMEDIATION_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_C_SECURITY_REMEDIATION_REPORT.md)
- **Findings Addressed:**
  - **C1 (`verifyM3DataPush` / `handleDataPush`):** Removed `length >= 12` heuristic; implemented fail-closed `jose` JWT verification (`verifyDataPushBearerToken`) using dedicated `ABDM_M3_DATA_PUSH_JWKS_URL` / `ABDM_M3_DATA_PUSH_PUBLIC_KEY` (failing closed `503 DATA_PUSH_AUTH_UNCONFIGURED` when unconfigured; never blindly reusing callback JWKS/audience).
  - **C2 (`TIMESTAMP` / `REQUEST-ID` Replay & Poisoning):** Both headers are now mandatory with strict UUID and ISO-8601 validation (`+/- 15 min` drift), SHA-256 payload + `pushRequestId` replay/conflict enforcement (`409 REPLAYED_REQUEST_ID` / `409 PAGE_CONFLICT_OR_REPLAY`), and pre-M3-E staging strictly isolated in `STAGED_UNVERIFIED` (never `'RECEIVED'`/`'COMPLETED'`).
  - **H1 (`M3C-PUSH-01`) & Hardening (`M3C-HARDENING-01`):** Verified all 16 negative/positive security cases offline (`8 PASS, 0 FAIL, 0 SKIPPED` on M3-C; `109 PASS, 0 FAIL, 0 SKIPPED` across all 12 offline suites), plus path collision blocking (`validateDataPushPath`) and tenant/HIU-scoped `AbdmM3ConsentArtefact` lookup.
- **Current Gate Status:** **`READY FOR READ-ONLY RE-AUDIT`** *(M3-D remains unapproved until independent Re-Audit sign-off completes.)*
