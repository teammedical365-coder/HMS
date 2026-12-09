# Medical365 HMS — ABDM M3-C Security Remediation Report (C1, C2, Pre-M3-E, H1)

**Date:** 2026-12-08  
**Audit Reference:** [M3_PHASE_C_FINAL_SECURITY_AUDIT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_C_FINAL_SECURITY_AUDIT.md)  
**Test Environment:** Strictly offline (`NODE_ENV=test`, `MONGODB_URL` unset, outbound safety guard active, `0` external HTTP/HTTPS calls)

> ## REMEDIATION DECISION: **`READY FOR READ-ONLY RE-AUDIT`**
>
> All Critical (`C1`, `C2`), Pre-M3-E state/page-slot poisoning, High (`H1`), and additional hardening findings from the M3-C Final Security Audit have been remediated and verified across all 12 offline test suites (**`109 PASS, 0 FAIL, 0 SKIPPED`**). M3-D remains paused pending independent Read-Only Re-Audit sign-off.

---

## 1. Exact Files Changed

### Backend Code & Models
1. [m3.config.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js): Added `validateDataPushPath()` collision guard against internal M3/M1/M2/health routes, added isolated `resolveDataPushAuthConfig()` (`ABDM_M3_DATA_PUSH_JWKS_URL`, `ABDM_M3_DATA_PUSH_PUBLIC_KEY`, `ABDM_M3_DATA_PUSH_ISSUER`, `ABDM_M3_DATA_PUSH_AUDIENCE`), and updated `getM3ReadinessReport()` (`dataPushAuthConfigured`, `dataPushPathValid`, `pendingExternal` unresolved protocol flag).
2. [m3.validation.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js): Added `'STAGED_UNVERIFIED'` to `HEALTH_INFO_REQUEST_STATUSES`, added `validatePushRequestId()` (RFC 4122 UUID v1-5), and tightened `validateReplayWindow()` with `STRICT_ISO_DATETIME_REGEX` so missing, non-ISO, malformed, stale, and future timestamps all fail.
3. [abdmM3DataPushTxn.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3DataPushTxn.model.js): Added `'STAGED_UNVERIFIED'` to `decryptionStatus` (now default on page staging), added nullable `pushRequestId`, blank-to-`null` normalization, and unique partial index `{ transactionId: 1, pushRequestId: 1 }`.
4. [abdmM3ConsentArtefact.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js): Added `{ consentId: 1, 'hiu.id': 1 }` unique index and partial unique `{ fetchRequestId: 1 }` index (`hospitalId + consentId` preserved).
5. [m3.callback.service.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js): Replaced `length >= 12` auth with `verifyDataPushBearerToken()`, enforced mandatory `REQUEST-ID` + `TIMESTAMP`, added SHA-256 payload + `pushRequestId` + `pageNumber` anti-replay/conflict guards before state mutation, staged pre-M3-E pages as `'STAGED_UNVERIFIED'` (never `'RECEIVED'`/`'COMPLETED'`), and hardened `onConsentHiuNotify` / `onConsentFetch` lookups by `hospitalId` / `'hiu.id'`.
6. [m3.controller.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.controller.js): Converted `verifyM3DataPush` into async middleware calling `verifyDataPushBearerToken()`, `validatePushRequestId()`, and `validateReplayWindow()` before reaching `m3DataPushHandler`.
7. [m3.routes.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.routes.js): Added fail-closed startup check validating `m3Config.dataPushPath` against internal M3/HMS routes.

### Tests & Documentation
8. [test_abdm_m3_phase_c.js](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js): Upgraded `M3C-PUSH-01` (with real ephemeral RSA keys, local loopback `127.0.0.1` JWKS server, SPKI PEM test, and 16 negative/staging assertions) and added `M3C-HARDENING-01`.
9. [M3_PHASE_C_FINAL_SECURITY_AUDIT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_C_FINAL_SECURITY_AUDIT.md), [M3_TEST_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md), [M3_IMPLEMENTATION_LOG.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_LOG.md), and this report.

*Preserved untouched:* `hip.service.js`, M1/M2 modules, `abdm.callbacks.js`, `abdm.config.js`, `.env`, NHA workbook, production MongoDB, port `3000`.

---

## 2. Before / After Authentication Behavior (`POST /api/abdm/m3/data-push`)

| Case | Before Remediation | After Remediation |
| :--- | :--- | :--- |
| Arbitrary string (`Bearer valid_hip_gateway_token_123456`) | **202 Accepted** (`length >= 12` check) | **401 `INVALID_DATA_PUSH_TOKEN_FORMAT`** |
| Syntactically valid JWT without configured trust key/JWKS | Accepted if length `>= 12` | **503 `DATA_PUSH_AUTH_UNCONFIGURED`** (fails closed) |
| Missing `Authorization` or non-Bearer header | 401 `MISSING_DATA_PUSH_AUTH` | **401 `MISSING_DATA_PUSH_AUTH`** |
| `alg: "none"` or symmetric `HS256` JWT | Accepted if length `>= 12` | **401 `UNSUPPORTED_DATA_PUSH_TOKEN_ALG`** |
| Invalid signature / wrong key / expired `exp` / wrong `iss` or `aud` | Accepted if length `>= 12` | **401 `INVALID_DATA_PUSH_TOKEN`** |
| Valid RS/ES/PS JWT matching dedicated `ABDM_M3_DATA_PUSH_JWKS_URL` or SPKI PEM | N/A | **Verified via `jose.jwtVerify`** (`requiredClaims: ['exp']`, `algorithms` allowlist) |

---

## 3. Token Verification Mechanism & Trusted Key Source

- **Protocol Findings (Official ABDM HIE-CM v3):** Participating HIPs authenticate to ABDM Gateway `POST {gatewayBase}/gateway/v3/sessions` (`grantType: "client_credentials"`) to obtain an `accessToken` JWT, and pass `Authorization: Bearer <accessToken>` on direct `POST {dataPushUrl}` calls. ABDM exposes Gateway OAuth/JWKS public certificates at `GET {gatewayBase}/gateway/v3/certs`.
- **Intentional Separation from Gateway Callback Keys:** Gateway webhook callbacks (`abdm.callbacks.js`) verify against `ABDM_JWKS_URL` + optional `ABDM_JWT_ISSUER` / `ABDM_JWT_AUDIENCE`. Peer HIP `/sessions` tokens target the HIP client rather than HIU webhook audiences and may originate from a distinct realm/JWKS profile.
- **Fail-Closed Design (No Invented Claims):** `m3.config.js` (`resolveDataPushAuthConfig()`) reads dedicated environment variables **`ABDM_M3_DATA_PUSH_JWKS_URL`**, **`ABDM_M3_DATA_PUSH_PUBLIC_KEY`**, **`ABDM_M3_DATA_PUSH_ISSUER`**, and **`ABDM_M3_DATA_PUSH_AUDIENCE`** without falling back to `ABDM_JWKS_URL` or `ABDM_JWT_AUDIENCE` and without hardcoding issuer/audience strings. Until NHA Sandbox verifies the live peer-HIP session signing keyset, `/data-push` **fails closed `503 DATA_PUSH_AUTH_UNCONFIGURED`**.
- Both `verifyM3DataPush` middleware (`m3.controller.js`) and `handleDataPush` (`m3.callback.service.js`) enforce verification using an internal module-private `Symbol` marker so direct service invocations cannot bypass middleware auth.

---

## 4. Replay & Idempotency Behavior

1. **Mandatory `REQUEST-ID` Header (`400 MISSING_OR_INVALID_REQUEST_ID`):** Must be present as HTTP `REQUEST-ID` header matching RFC 4122 UUID (`v1`–`v5`).
2. **Mandatory `TIMESTAMP` Header (`400 DATA_PUSH_REPLAY_WINDOW`):** Must be present as strict ISO-8601 datetime (`YYYY-MM-DDTHH:mm:ss(.sss)(Z|±HH:MM)`) within `+/- 15 min` (`callbackReplayDriftMs`); date-only strings, malformed dates, stale timestamps, and future timestamps outside the window are rejected.
3. **Request-ID & Page-Slot Idempotency / Conflict Rules:**
   - Computes canonical SHA-256 digest of the incoming body.
   - Reused `(transactionId, pushRequestId)` with identical `pageNumber` & SHA-256 digest -> returns idempotent `202 { duplicate: true }` with zero overwrite.
   - Reused `(transactionId, pushRequestId)` across a different `pageNumber` or modified payload -> logs `DATA_PUSH_REPLAY_REJECTED` audit and rejects **`409 REPLAYED_REQUEST_ID`**.
   - Different `REQUEST-ID` for an already-staged `pageNumber` with identical payload SHA-256 & `pageCount` -> safe idempotent `202 { duplicate: true }`; modified payload or `pageCount` -> logs `DATA_PUSH_PAGE_CONFLICT` and rejects **`409 PAGE_CONFLICT_OR_REPLAY`**.
   - Concurrent save collisions (`E11000`) re-query cleanly and fail closed `409` on mismatch.

---

## 5. Pre-M3-E Page & Status Poisoning Prevention Evidence

- **Execution Order:** All rejected auth (`401`/`503`) and replay (`400`) requests fail in `verifyM3DataPush` / top of `handleDataPush` **before** calling `AbdmM3HealthInfoRequest.findOne`, `AbdmM3DataPushTxn.save`, `findOneAndUpdate`, or `updateOne`. Verified in `M3C-PUSH-01` via explicit assertion `dbMutationCount === 0`, `storedPages.length === 0`, `hiReqState.status === 'ACKNOWLEDGED'`, `receivedPages.length === 0`, `expectedPageCount === null`.
- **Non-Clinical Staging Status Only:** While `m3Config.getM3ReadinessReport().fideliusInteropVerified === false` (`M3-E BLOCKED`), valid authenticated pushes write `decryptionStatus: 'STAGED_UNVERIFIED'` into `AbdmM3DataPushTxn` and advance `AbdmM3HealthInfoRequest.status` only to `'TRANSFERRING'` -> **`'STAGED_UNVERIFIED'`** (never `'RECEIVED'` or `'COMPLETED'`). Zero `AbdmM3RetrievedRecord` entries are created and zero decryption runs.
- **Retention Bound Preserved:** `pageDoc.bindExpiresAtToDataEraseAt(artefact.permission.dataEraseAt)` keeps encrypted staged blobs bounded by consent `dataEraseAt` and `72h` max TTL (`assert(storedPages[0].expiresAt <= eraseAt)`).

---

## 6. New Security Test Results (`test_abdm_m3_phase_c.js` — `8 PASS, 0 FAIL, 0 SKIPPED`)

| Case ID | Covered Verifications | Result |
| :--- | :--- | :--- |
| `M3C-GW-01` | `m3.gateway` propagates `LOCAL_ABDM_OUTBOUND_BLOCKED` & rejects missing `X-HIU-ID` | PASS |
| `M3C-GW-02` | All 6 HIU Gateway methods delegate to `abdmClient.call()` cleanly | PASS |
| `M3C-CB-01` | `extractSafeHiuId` sanitization, persisted correlation & `403 HIU_ID_TENANT_MISMATCH` | PASS |
| `M3C-CB-02` | `onConsentHiuNotify` (`REVOKED`) & `onConsentFetch` AES-256-GCM vaulting | PASS |
| `M3C-INBOX-01` | `abdm.callbacks` `hiuId` capture & `abdm.inbox.processor` HIU vs M2 isolation | PASS |
| `M3C-PUSH-01` | Missing/arbitrary Bearer (`401`), unconfigured key fail-closed (`503`), `alg:none`/`HS256`/`rogue RSA sig`/expired/wrong iss+aud (`401`), missing/bad `REQUEST-ID` (`400`), missing/date-only/stale/future `TIMESTAMP` (`400`), `dbMutationCount === 0`, local JWKS + SPKI PEM valid verification, `'TRANSFERRING'` -> `'STAGED_UNVERIFIED'` (never `'RECEIVED'`/`'COMPLETED'`), exact retry `202 duplicate`, replayed `REQUEST-ID` `409`, conflicting page overwrite `409`, TTL `<= dataEraseAt`, revoked consent `403`, zero decryption | PASS |
| `M3C-HARDENING-01` | `validateDataPushPath` collision guard, `getM3ReadinessReport()` `dataPushAuthConfigured: false`, and tenant/HIU-scoped `onConsentFetch` artefact lookup (`403` on body `detail.hiu.id` mismatch) | PASS |
| `M3C-ROUTES-01` | Mounted `app.js` `/api/abdm/m3` RBAC, patient self-ownership, tenant pinning, pre-limiter push gate | PASS |

---

## 7. Complete M1 / M2 / M3 Offline Regression Battery (`109 PASS, 0 FAIL, 0 SKIPPED`)

- Syntax checks (`node --check` on all 8 touched M3 files): `PASS`
- `test_abdm_m3_phase_b.js`: **13 PASS, 0 FAIL, 0 SKIPPED** (`0` outbound calls)
- `test_abdm_m3_phase_c.js`: **8 PASS, 0 FAIL, 0 SKIPPED** (`0` outbound calls)
- `test_abdm_outbound_guard.js`: **4 PASS, 0 FAIL**
- `test_abdm_m1_phase1_fixes.js`: **4 PASS, 0 FAIL**
- `test_abdm_m1_phase2.js`: **13 PASS, 0 FAIL**
- `test_abdm_m1_phase2_1.js`: **9 PASS, 0 FAIL**
- `test_abdm_m1_phase2_1_1.js`: **11 PASS, 0 FAIL**
- `test_abdm_m1_phase2_2.js`: **8 PASS, 0 FAIL**
- `test_abdm_m1_phase2_2_1.js`: **8 PASS, 0 FAIL**
- `test_abdm_m1_phase4.js`: **6 PASS, 0 FAIL**
- `test_abdm_m1_phase7a.js`: **10 PASS, 0 FAIL**
- `test_abdm_m1_phase7b.js`: **15 PASS, 0 FAIL** (M1 ABHA + M2 HIP callbacks + HMS workflows)
- **Combined Total:** **109 PASS, 0 FAIL, 0 SKIPPED** across all 12 offline suites (`ALL_12_SUITES_EXIT_0`).

---

## 8. Remaining `BLOCKED` Items (Unchanged External Dependencies)

1. **Peer HIP Data-Push Signing Authority / JWKS (`BLOCKED` Until Sandbox Verification):** Verify live Sandbox HIP `POST dataPushUrl` session JWT header/claims and confirm exact JWKS URL (`GET {gatewayBase}/gateway/v3/certs` vs Keycloak realm certs), `iss`, and `aud` before setting `ABDM_M3_DATA_PUSH_JWKS_URL`.
2. **Fidelius Cryptography (`M3-E` `BLOCKED`):** `m3.crypto.service.js` short-Weierstrass `Curve25519` ECDH + HKDF-SHA256 + AES-256-GCM + MD5 remains strictly blocked (`fideliusInteropVerified: false`) until verified byte-for-byte against official `mgrmtech/fidelius-cli` reference test vectors.
3. **Live Sandbox Swagger & MongoDB Indexes (`BLOCKED` Until `M3-H`):** Confirm `statusResponses` vs `careContextStatus`, `hiStatus` (`VALID` vs `OK`), `requester.identifier.type` (`REGNO` vs `NMC`), and verify partial unique/TTL indexes against a live isolated MongoDB engine.

---

> **FINAL STATUS:** **`READY FOR READ-ONLY RE-AUDIT`** *(M3-D remains unapproved until independent Read-Only Re-Audit verification completes.)*
