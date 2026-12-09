# Medical365 HMS — ABDM HIE-CM v3 Milestone 3: Independent Security & Cryptographic Audit (M3-D Remediation + M3-E Fidelius)

**Audit Type:** Strict Read-Only Independent Verification (Code, Cryptography, Security, Concurrency, Tests)
**Scope Inspected:**
- `server/src/modules/abdm/m3/` (`m3.config.js`, `m3.validation.js`, `m3.crypto.service.js`, `m3.consent.service.js`, `m3.dataflow.service.js`, `m3.callback.service.js`, `m3.controller.js`, `m3.routes.js`, `m3.gateway.service.js`)
- `server/src/models/abdmM3*.model.js` (all 6 M3 models)
- `server/src/modules/abdm/abdm.callbacks.js`, `server/src/modules/abdm/abdm.inbox.processor.js`
- `server/test/test_abdm_m3_phase_b.js`, `test_abdm_m3_phase_c.js`, `test_abdm_m3_phase_d.js`, `test_abdm_m3_phase_e.js`
- `docs/ABDM_M3/` baseline specifications and developer implementation reports (audited against actual source code; developer claims not accepted without source verification)

**Untouched Scope Verified:** Zero edits to `.env`, M1/M2 logic, `hip.service.js`, deployment config, or M3-F/M3-G components.

---

## 1. Executive Verdict

> **VERDICT: `APPROVED WITH CONDITIONS`**
>
> **Summary Rationale:** Core M3-E Fidelius cryptography (`m3.crypto.service.js`) is mathematically accurate and verified **byte-for-byte** against the official `mgrmtech/fidelius-cli` reference algorithm and vector (`M3E-VEC-01`) with **0 CRITICAL findings**. Fail-closed blocks before M3-F (`M3_E_VERIFIED` encrypted storage boundary without plaintext persistence in `AbdmM3RetrievedRecord`), consent revocation guards, ephemeral key vault purging, and audit PHI scrubbing are genuinely implemented. However, **3 HIGH** and **4 MEDIUM** findings MUST be remediated before advancing to M3-F (FHIR bundle storage/mapping), M3-G (frontend), or production cutover.

> [!WARNING]
> **OFFLINE TEST DISCLAIMER:** Passing offline suites (`M3-B`, `M3-C`, `M3-D`, `M3-E`) does **NOT** prove ABDM Sandbox certification, live Gateway JWKS/API schema parity, live HIP peer interoperability across heterogeneous Java/BouncyCastle clients, or MongoDB runtime TTL/partial-unique index execution. Full Sandbox certification and live MongoDB verification remain required in M3-H.

---

## 2. Cryptographic Interoperability Audit (M3-E Fidelius — `m3.crypto.service.js`)

Line-by-line inspection of [m3.crypto.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.crypto.service.js) and independent mathematical/byte-level checks against `mgrmtech/fidelius-cli` (`Curve25519` / `Wei25519` Short Weierstrass over $\mathbb{F}_p$, $p = 2^{255}-19$):

| Verification Dimension | Audited Implementation & Source Lines | Independent Verification Result | Status |
| :--- | :--- | :--- | :---: |
| **Curve Constants (`Wei25519`)** | `m3.crypto.service.js:28-52` (`CURVE_P`, `CURVE_A`, `CURVE_B`, `CURVE_N`, `CURVE_H = 8n`, `CURVE_G`) | Independent birational transform from RFC 7748 Montgomery Curve25519 ($A=486662, p=2^{255}-19$) confirmed `P_MATCH: true`, `A_MATCH: true`, `B_MATCH: true`, `GX_MATCH: true`, `G_ON_CURVE: true`, `G_ORDER_N_IS_INFINITY: true`, `NEG_G_CHECK: true`, `EDGE_N_MINUS_1_SYMMETRY: true`. | **PASS** |
| **X.509 SPKI DER Encoding & Decoding** | `FIDELIUS_X509_SPKI_HEADER_HEX` (244-byte DER prefix $\to$ 309-byte X.509 SPKI DER); `parsePublicKey` (`lines 192-248`) | Rejects Montgomery X25519 OID `06 03 2b 65 6e` (`INCOMPATIBLE_MONTGOMERY_KEY`). Requires exact 244-byte BouncyCastle Wei25519 SPKI header (`UNSUPPORTED_PUBLIC_KEY_CURVE`) OR 65-byte uncompressed point `0x04 \|\| X \|\| Y`. *(Note: single hardcoded 244-byte header with explicit curve/cofactor `08` assumed; documented as `LOW-CRYPTO-02`.)* | **PASS (Note)** |
| **Subgroup & Invalid-Point Validation** | `parsePublicKey` (`lines 225-248`) | Verifies affine bounds/on-curve equation (`isPointOnCurve`) and rejects small-subgroup/torsion points (`mulPoint(CURVE_H, pt) === null \|\| mulPoint(CURVE_N, pt) !== null` $\to$ `INVALID_EC_SUBGROUP`). | **PASS** |
| **Key Generation & Private Key Validation** | `generateEphemeralKeyMaterial` (`lines 324-334`), `parsePrivateKey` (`lines 250-267`) | Samples 32 random bytes masked `& 0x1f`, enforces $2 < d < N - 1$ over 128 attempts; zeros intermediate `candidate`, `privBuf`, and `nonceBuf`. `parsePrivateKey` enforces `31 <= rawBuf.length <= 32` and $0 < d < N$. *(See `LOW-CRYPTO-02` for `<31B`/`33B` edge forms and V8 `BigInt`/string immutability.)* | **PASS (Note)** |
| **ECDH Shared Secret Derivation** | `deriveSharedSecret` (`lines 380-396`) | Scalar multiplication `[d]Q` via Jacobian Montgomery ladder (`jAdd`, `jDbl`, `toAffine`), left-pads `sharedPt.x` to 64 hex chars (`32` bytes), rejects infinity or `sharedPt.x === 0n`. *(See `LOW-CRYPTO-02` regarding `mulPoint` negative scalar handling.)* | **PASS** |
| **HKDF-SHA256 & XOR Nonce/IV** | `deriveAesKeyAndIv` (`lines 398-415`) | Computes `xor = nonceA ^ nonceB` (32 bytes); `salt = xor[0..20)` (20 bytes); `iv = xor[20..32)` (12 bytes); `crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.alloc(0), 32)` (empty info). Zeros `xor`, nonces, `salt`. | **PASS** |
| **AES-256-GCM & Authentication Tag** | `encryptPayload` / `decryptPayload` (`lines 420-543`) | Uses 256-bit derived key, 12-byte IV, trailing 16-byte GCM authentication tag (`setAuthTag`). Tag tamper/mismatch throws before plaintext release. | **PASS** |
| **MD5 Checksum & Exact Input Bytes** | `encryptPayload` / `decryptPayload` (`lines 420-543`) | MD5 computed strictly over raw UTF-8 `plaintext` bytes (NOT ciphertext); compared in lowercase 32-hex via `crypto.timingSafeEqual`. Empty string `''` (`d41d8cd98f00b204e9800998ecf8427e`) and multi-byte UTF-8 (`'Patient ₹100 — फ़ाइल UTF8'`) independently verified (`UTF8_MATCH: true`, `MD5_MATCH: true`, `EMPTY_MATCH: true`). | **PASS** |
| **Official Reference Vector (`mgrmtech/fidelius-cli`)** | `test_abdm_m3_phase_e.js:120-129, 236-304` (`M3E-VEC-01`) | Inspected real README vector from `mgrmtech/fidelius-cli`: plaintext `"Wormtail should never have been Potter cottage's secret keeper."` decrypts/matches expected ciphertext `'pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw=='` byte-for-byte without calling an external Java binary. Not a self-generated circular check. | **PASS** |
| **Secret Buffer Zeroization & UTF-8 Decoding** | `m3.crypto.service.js:250-543` | `.fill(0)` consistently called on `rawBuf`, `candidate`, `privBuf`, `nonceBuf`, `xor`, `salt`, `sharedSecret`, `aesKey`, `iv`, `plaintextBuffer`. However, `line 528` uses `plaintextBuffer.toString('utf8')` instead of fatal UTF-8 validation (`MED-CRYPTO-01`: invalid byte `0xFF` silently becomes `U+FFFD`), and JS immutable `privateKeyPlain` strings / `BigInt` values cannot be scrubbed from V8 heap. | **CONDITIONAL** |

### Independent Edge-Case Proof Results Observed
- **`mulPoint(-1n, CURVE_G)` Defect:** `mulPoint` (`m3.crypto.service.js:157-175`) checks `if (k <= 0n || k >= CURVE_N * CURVE_H + 1n) { if (k === 0n) return null; }` without throwing on negative scalars, converting `'-'` via `k.toString(2).padStart(256, '0')` and returning an invalid arbitrary point `{ x: 31996542787837084749389369998208417873290338362623257813787100531446184304739n, y: 18782504731206017997790968374142055202547214238579664877619644464800823583275n }` instead of throwing (`LOW-CRYPTO-02`).
- **Validation Layer Curve Gap:** `m3Validation.validateKeyMaterial` (`m3.validation.js:204-250`) returns `ok: true` (`VALIDATE_KM_ACCEPTS_P256_SPKI: true`) for NIST P-256 (`prime256v1`) SPKI DER public keys (`HIGH-VAL-01`).
- **Non-UTF-8 Lossy Decoding:** Decryption of JSON containing raw binary `0xFF` via `plaintextBuffer.toString('utf8')` (`m3.crypto.service.js:528`) silently replaces invalid octets with `U+FFFD` (`NON_UTF8_CORRUPTED_TO_FFFD: true PARSED_JSON: {"n":""}`, `MED-CRYPTO-01`).

---

## 3. M3-D Remediation Verification Matrix

| Area | Source Citation | Verified Behaviour & Remaining Defect | Verdict |
| :--- | :--- | :--- | :---: |
| **1. `REVOKED` Sticky Monotonicity** | `m3.callback.service.js:609-648, 809-843` | Enforces atomic guard `status: { $ne: 'REVOKED' }, revokedAt: null`, prevents post-revocation downgrade to `GRANTED`, cancels associated HI requests (including `'RECEIVED'`), and invokes `purgeKeyVaultsForConsentIds`. | **VERIFIED** |
| **2. Consent `findOneAndUpdate` Race Window** | `m3.callback.service.js:713-797` (`onConsentHiuNotify`) | **DEFECT FOUND (`HIGH-CONC-01`):** When `AbdmM3ConsentRequest.findOneAndUpdate` returns `updated = null` because a concurrent `REVOKED`/`EXPIRED`/`DENIED` callback raced after line `684` (`findOne`), lines `727-735` fail to re-fetch `reqDoc` from DB. Stale in-memory `reqDoc.status` remains `'REQUESTED'`, causing line `758` (`reqAlreadyTerminal`) to evaluate `false` and lines `762-791` to upsert a `GRANTED` artefact (`upsert: true`) on a revoked consent request. | **DEFECT** |
| **3. Full `consentId` Merge & `fetch` Tenant Check** | `m3.callback.service.js:615-648, 895-915, 1005` | Merges across `AbdmM3ConsentArtefact.find(baseMatchFilter)` `consentId`s cleanly. `onConsentFetch` verifies `assertHiuTenantConsistency` (`403 HIU_ID_TENANT_MISMATCH`); atomic fetch guard at `line 1005` executes only when `mongoose.connection.readyState === 1`. | **VERIFIED** |
| **4. Patient-Role RBAC Isolation** | `m3.consent.service.js:340-367, 426-457, 531-575`; `m3.controller.js:290` | Enforces `patientIdFilter` on `syncConsentRequestStatus`, `fetchConsentArtefactDetail`, and `getConsentRequestDetail` (consent, artefacts, and audit timeline). `prepareHealthInfoReceiptNotification` (`m3.controller.js:290`) omits `patientIdFilter`, mitigated by `authorizeM3('INITIATE')` returning `403` to patient role. | **VERIFIED** |
| **5. Outbound vs. HTTP `cryptoProvider` Isolation** | `m3.dataflow.service.js:147-216`; `m3.controller.js:261` | HTTP controller `requestHealthInfoTransfer` (`m3.controller.js:261`) never passes custom `cryptoProvider`, restricting `verifiedByHarness` bypass solely to internal unit test invocations; fail-closed `503 M3E_CRYPTO_BLOCKED` enforced when M3-E crypto disabled/unverified. | **VERIFIED** |
| **6. Frequency Quotas & Audit Events** | `m3.dataflow.service.js:311-377` | `HI_REQUEST_DENIED` emitted across `CLIENT_KEYMATERIAL_NOT_ALLOWED`, `PATIENT_CONSENT_MISMATCH`, `validateHipAndCareContexts`, `accessMode`, and `hiCheck` denials. However, `completedFetchCount` query + `.save()` lacks atomic reservation against concurrent `requestHealthInfoTransfer` calls (`MED-CONC-02`). | **CONDITIONAL** |
| **7. Receipt `hiStatus` Preparation Gate** | `m3.dataflow.service.js:661-701` | Fail-closed `503 M3E_RECEIPT_NOT_AUTHORIZED` when `ABDM_M3_FIDELIUS_ENABLED=false` and `409 NO_VERIFIED_RECORDS_FOR_RECEIPT` when `AbdmM3RetrievedRecord.countDocuments === 0` (stops pre-M3-F). | **VERIFIED** |

---

## 4. HIP-to-HIU Data Push Security & Privacy Boundary Review

Inspected [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js) (`lines 165-275, 1126-1464`), [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js) (`lines 748-931`), and [m3.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js) (`lines 341-350`):

1. **Bearer JWT Verification (`HIGH-AUTH-01`, `LOW-AUTH-02`):** `verifyDataPushBearerToken` (`m3.callback.service.js:246-258`) verifies compact JWT signature with `jose` against `ABDM_M3_DATA_PUSH_JWKS_URL` / configured public key (`RS256..PS256`) and requires `exp`. However, `ABDM_M3_DATA_PUSH_ISSUER`, `ABDM_M3_DATA_PUSH_AUDIENCE`, and `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS` are optional (`m3.config.js:341-350`), and JWT `jti` (`line 265`) is extracted without single-use replay cache checks beyond `REQUEST-ID`/`TIMESTAMP`.
2. **Transport Replay, Sizing & Correlation:** `handleDataPush` (`lines 1126-1464`) mandates UUID `REQUEST-ID`, `TIMESTAMP` within `+/-15m`, `validateDataPushPayload`, `transactionId` resolution, `X-HIU-ID` tenant consistency, and `artefact.isUsableAt(now)`. Expired/revoked consent during push marks the HI request revoked and purges keys (`purgeKeyVaultForHiReq`). Replay/page idempotency preserves `payloadChecksumSha256` (`line 1372`).
3. **Ephemeral Vault Retrieval & Key Purge Boundary:** Loads private/nonce secrets explicitly via `.select('+ephemeralPrivateKeyEncrypted +receiverNonceEncrypted')` (`line 1309`). Key vault lookup enforces `AbdmM3HealthInfoRequest.getDecryptedEphemeralSecrets()` and fails closed (`409 MISSING_OR_PURGED_KEY_VAULT`).
4. **Decryption Before State Progression & M3-E Storage Boundary:** When Fidelius is enabled/verified, `decryptAndVerifyDataPushPage` (`m3.dataflow.service.js:748-931`) validates key material, `hiuKeyExpiry` (`403 HIU_KEY_EXPIRED`), media types (`application/fhir+json`, `application/json`), max ciphertext size (`413 ENTRY_PAYLOAD_TOO_LARGE`), mandatory non-empty MD5 `checksum` (`400 MISSING_ENTRY_CHECKSUM`), `m3Crypto.decryptPayload`, and strict JSON object parsing (`422 INVALID_DECRYPTED_JSON_PAYLOAD`) **before** saving `DATA_PUSH_PAGE` (`DECRYPTED`) or `$addToSet` `receivedPages`. HI request transitions only `'TRANSFERRING'` $\to$ `'RECEIVED'` (never `'COMPLETED'`), writes `0` `AbdmM3RetrievedRecord` rows, and wraps verified plaintext entries inside `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` encrypted via `AbdmLinkToken` (`fail-closed`). When `ABDM_M3_FIDELIUS_ENABLED=false`, payloads remain `'STAGED_UNVERIFIED'` only.
5. **Minor Edge Gaps (`MED-DATA-01`):** `decryptAndVerifyDataPushPage:810-844` skips care-context membership check (`UNAUTHORIZED_CARE_CONTEXT`) when **both** `hiReq.selectedCareContexts` and `artefact.careContexts` are empty `[]`. Additionally, `m3.validation.js:852` validates `keyMaterial.expiry` early with `400 INVALID_DATA_PUSH_PAYLOAD` before `decryptAndVerifyDataPushPage:806` (`403 SENDER_KEY_EXPIRED`) executes.

---

## 5. Findings Register (All Severities)

| ID | Severity | Location | Exact Vulnerability / Defect & Verification Evidence |
| :--- | :---: | :--- | :--- |
| **`HIGH-VAL-01`** | **HIGH** | [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L204-L250) | `inspectSpkiDerPublicKey` delegates to `m3Crypto.parsePublicKey` only for 65-byte raw `0x04` keys; ASN.1 DER `0x30` keys only check SPKI SEQUENCE + `ecPublicKey` OID `1.2.840.10045.2.1` + `!X25519` OID. Independently verified: `VALIDATE_KM_ACCEPTS_P256_SPKI: true` (NIST P-256 `prime256v1` SPKI accepted; enters `STAGED_UNVERIFIED` when `ABDM_M3_FIDELIUS_ENABLED=false`). |
| **`HIGH-CONC-01`** | **HIGH** | [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L713-L797) | In `onConsentHiuNotify`, when `findOneAndUpdate` returns `null` due to a concurrent terminal `REVOKED`/`EXPIRED`/`DENIED` write between `line 684` and `line 713`, `reqDoc` is never re-queried (`lines 727-735`). Stale `reqDoc.status === 'REQUESTED'` causes `reqAlreadyTerminal` (`line 758`) to evaluate `false`, allowing `lines 762-791` to upsert a new `GRANTED` `AbdmM3ConsentArtefact` (`upsert: true`). |
| **`HIGH-AUTH-01`** | **HIGH** | [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L246-L258), [m3.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js#L341-L350) | `ABDM_M3_DATA_PUSH_ISSUER`, `AUDIENCE`, and `ALLOWED_CLIENTS` are optional in config readiness (`dataPushAuthConfigured` only checks JWKS/public key presence). Any unexpired compact JWT signed by a shared multi-tenant JWKS passes push authentication if deployment omits claim allow-lists. |
| **`MED-CRYPTO-01`** | **MEDIUM** | [m3.crypto.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.crypto.service.js#L528) | Uses lossy `plaintextBuffer.toString('utf8')` instead of `new TextDecoder('utf-8', { fatal: true })`, silently corrupting invalid UTF-8 bytes into `U+FFFD` (`NON_UTF8_CORRUPTED_TO_FFFD: true`). Also pure JS `BigInt` modular arithmetic is non-constant-time in V8, and JS `privateKeyPlain` strings / `BigInt` scalars remain in V8 heap until GC. |
| **`MED-CONC-02`** | **MEDIUM** | [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L311-L377) | Concurrent `requestHealthInfoTransfer` invocations perform `completedFetchCount` check followed asynchronously by `.save()`, creating a TOCTOU race that can exceed `frequency.repeats` quota or cooldown windows under parallel calls. |
| **`MED-DATA-01`** | **MEDIUM** | [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L810-L844), [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L852) | Care-context restriction is bypassed if both `hiReq.selectedCareContexts` and `artefact.careContexts` are empty `[]`. Early `m3.validation.js:852` returns `400 INVALID_DATA_PUSH_PAYLOAD` before `403 SENDER_KEY_EXPIRED` in `decryptAndVerifyDataPushPage:806` can trigger via HTTP `/data-push`. |
| **`MED-TEST-01`** | **MEDIUM** | `server/test/test_abdm_m3_phase_{b,c,d,e}.js` | `phase_b/c/d` use non-Wei25519 NIST P-256 (`prime256v1`) SPKI keys and stubbed `'test-ecdh-private-secret'`; M3 test harnesses mock Mongoose (`readyState !== 1`), so partial unique indexes, TTL purge (`expiresAt`), and `+ephemeralPrivateKeyEncrypted` DB projection exclusions are unverified on real MongoDB; missing negative tests for concurrent `REVOKED` vs `GRANTED`, partial-entry page failure rollback, non-UTF-8 `0xFF` rejection, empty/multi-byte vector variants, and HTTP `X-HIU-ID` mismatch on `/data-push`. |
| **`LOW-CRYPTO-02`** | **LOW** | [m3.crypto.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.crypto.service.js#L157-L267) | `mulPoint` lacks negative scalar validation (`mulPoint(-1n, CURVE_G)` returns a bogus affine point instead of throwing); `parsePrivateKey` requires `31..32` byte lengths (rare unpadded `<31B` Java `BigInteger` or `33B` signed representation would fail); `parsePublicKey` accepts only one hardcoded 244-byte BouncyCastle SPKI DER header. |
| **`LOW-AUTH-02`** | **LOW** | [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js#L265) | Extracts JWT `jti` without single-use replay deduplication (partially mitigated by mandatory UUID `REQUEST-ID`, `+/-15m` `TIMESTAMP`, and unique push indexes). |
| **`LOW-DOC-01`** | **LOW** | [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js#L6-L8), [m3.gateway.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.gateway.service.js#L8) | Stale pre-M3-E comments state `"M3-E remains BLOCKED"` / `"NEVER implements custom Curve25519"`; Sandbox endpoint/header schemas (including `"READINESS"` / `"VIEW_SUMMARY"` / `requester.identifier.type`) remain offline-simulated pending Sandbox confirmation in M3-H. |

**Severity Totals:** `0 CRITICAL` | `3 HIGH` | `4 MEDIUM` | `3 LOW`

---

## 6. Test Suite Quality & Executed Verification Results

All tests below were executed read-only under `$env:NODE_ENV='test'` during this audit.

### 6.1 M3 Syntax & Regression Suites

| Suite / Check | Exit Code | Observed Output Summary | Outbound HTTP |
| :--- | :---: | :--- | :---: |
| `node --check` (all 9 `m3/*.js` + `test_abdm_m3_phase_e.js`) | `0` | `SYNTAX_OK=ALL_10_FILES` | N/A |
| `node --check` (all 6 `abdmM3*.model.js`) | `0` | `MODELS_SYNTAX_OK=ALL_6` | N/A |
| `node server/test/test_abdm_m3_phase_b.js` | `0` | `13 PASS, 0 FAIL, 0 SKIPPED` | `0` trapped |
| `node server/test/test_abdm_m3_phase_c.js` | `0` | `8 PASS, 0 FAIL, 0 SKIPPED` | `0` trapped |
| `node server/test/test_abdm_m3_phase_d.js` | `0` | `9 PASS, 0 FAIL` | `0` external |
| `node server/test/test_abdm_m3_phase_e.js` | `0` | `5 PASS, 0 FAIL` *(includes official `M3E-VEC-01` reference vector)* | `0` trapped |

### 6.2 M1/M2 & Outbound Guard Regression Suites

| Suite | Exit Code | Observed Output Summary | Notes |
| :--- | :---: | :--- | :--- |
| `test_abdm_outbound_guard.js` | `0` | `4 PASSED, 0 FAILED (Total: 4)` | Offline guard enforced |
| `test_abdm_admin_endpoints.js` | `0` | Live DB admin config (`200`), clinic status (`200`), hospital admin RBAC block (`403`) verified | Passed |
| `test_abdm_m1_phase1_fixes.js` | `0` | `4 PASSED, 0 FAILED (Total: 4)` | Passed |
| `test_abdm_m1_phase2.js` | `0` | `13 PASSED, 0 FAILED (Total: 13)` | Passed |
| `test_abdm_m1_phase2_1.js` | `0` | `9 PASSED, 0 FAILED (Total: 9)` | Passed |
| `test_abdm_m1_phase2_1_1.js` | `0` | `11 passed, 0 failed (Total: 11)` | Passed |
| `test_abdm_m1_phase2_2.js` | `0` | `8 passed, 0 failed (Total: 8)` | Passed |
| `test_abdm_m1_phase2_2_1.js` | `0` | `8 passed, 0 failed (Total: 8)` | Passed |
| `test_abdm_m1_phase4.js` | `0` | `6 PASSED, 0 FAILED (Total: 6)` | Passed |
| `test_abdm_m1_phase7a.js` | `0` | `10 PASS, 0 FAIL` | Passed |
| `test_abdm_m1_phase7b.js` | `0` | `15 PASSED, 0 FAILED (Total: 15)` | Passed |
| `test_abdm_bundle_integration.js` | **`1`** | `19 PASSED, 3 FAILED (Total: 22)` | 3 pre-Phase-2 unauthenticated callback assertions fail with HTTP `401` due to mandatory JWT callback verification |
| `test_abdm_m1_suite.js` | **`1`** | `Passed: 8 \| Failed: 7` | Pre-Phase-2 legacy suite; observed 6 `[Suite E]` unauthenticated callback requests fail with HTTP `401` |

---

## 7. Mandatory Remediation Conditions & Remaining Blockers

### Conditions Required for Approval Before M3-F / M3-G
1. **Fix `HIGH-VAL-01`:** Update `inspectSpkiDerPublicKey` (`m3.validation.js:204-250`) to enforce exact Wei25519 SPKI / curve validation consistently (rejecting NIST P-256 and non-Wei25519 keys unconditionally, even when `ABDM_M3_FIDELIUS_ENABLED=false`).
2. **Fix `HIGH-CONC-01`:** In `onConsentHiuNotify` (`m3.callback.service.js:727-765`), re-query `AbdmM3ConsentRequest` after a missed conditional `findOneAndUpdate` so terminal `REVOKED`/`EXPIRED`/`DENIED` states strictly block any late `GRANTED` artefact upsert.
3. **Harden `HIGH-AUTH-01`:** Require non-empty issuer/audience/client allow-list enforcement for production/non-test data-push JWT validation when configured against shared JWKS endpoints.
4. **Harden Crypto & Concurrency (`MED-CRYPTO-01`, `MED-CONC-02`, `MED-DATA-01`, `LOW-CRYPTO-02`):** Replace `toString('utf8')` with `new TextDecoder('utf-8', { fatal: true })`; guard `mulPoint` against `k < 0n`; enforce atomic frequency/cooldown reservation in `requestHealthInfoTransfer`; require non-empty effective care context scope during data-push decryption; fix `m3.validation.js` expiry check order vs `403 SENDER_KEY_EXPIRED`.
5. **Expand Negative & Concurrency Tests (`MED-TEST-01`):** Replace fake P-256 SPKI mocks in `phase_b/c/d` (or isolate legacy mocks clearly), add interleaved `REVOKED` + `GRANTED` concurrency tests, partial-failure multi-entry page atomicity tests, `0xFF` non-UTF-8 rejection tests, and HTTP `/data-push` `X-HIU-ID` mismatch tests.

### Downstream Phase Blockers (Out of Audit Scope — Remaining Work)
- **M3-F (FHIR Storage, Unwrapping & Clinical Viewer):** Remains unimplemented (`0` `AbdmM3RetrievedRecord` writes; `prepareHealthInfoReceiptNotification` stops at `409 NO_VERIFIED_RECORDS_FOR_RECEIPT`).
- **M3-G (Frontend Consent & Record UI):** Remains unimplemented.
- **M3-H (Live MongoDB & ABDM Sandbox Certification):** Live `mongod` execution of partial unique indexes, TTL deletion, `+ephemeralPrivateKeyEncrypted` query projections, live ABDM Gateway JWKS & Swagger schema alignment (`v3`), and end-to-end Sandbox Java `fidelius-cli` / HIP interoperability testing remain mandatory before Go-Live.

---

## 8. Post-Audit Remediation Status Addendum (Round 2 — 2026-12-08)

All **10** findings above (`3 HIGH`, `4 MEDIUM`, `3 LOW`) were subsequently addressed in Round 2 remediation and documented in full in [M3_PHASE_DE_M3E_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_DE_M3E_REMEDIATION_REPORT.md):

| Finding ID | Severity | Post-Remediation Developer Status | Verification Summary |
| :--- | :---: | :--- | :--- |
| `HIGH-VAL-01` | HIGH | **REMEDIATED** | Unconditional Wei25519 SPKI/point validation in `m3.validation.js`; verified in `M3B-CRYPTO-01`, `M3C-PUSH-01`, `M3E-PUSH-01` (`ABDM_M3_FIDELIUS_ENABLED=false` rejects P-256 & X25519 `400`). |
| `HIGH-CONC-01` | HIGH | **REMEDIATED** | DB reload on missed conditional `findOneAndUpdate` + pre/post-upsert barrier in `onConsentHiuNotify`; verified via interleaved races in `M3D-CONC-01`. |
| `HIGH-AUTH-01` | HIGH | **REMEDIATED** | Non-test (`NODE_ENV !== 'test'`) fail-closed enforcement for JWKS/PEM + non-empty `ISSUER`, `AUDIENCE`, `ALLOWED_CLIENTS` in `m3.config.js` / `m3.callback.service.js`; verified in `M3E-PUSH-01`. |
| `MED-CRYPTO-01` | MEDIUM | **REMEDIATED (Runtime Note)** | Fatal `TextDecoder('utf-8', { fatal: true })` throws `422 INVALID_UTF8_PLAINTEXT` on `0xFF`; JS V8 immutable strings/BigInt limits documented. |
| `MED-CONC-02` | MEDIUM | **REMEDIATED** | Atomic `activeFetchCount` + `lastHiRequestAt` quota/cooldown reservation with lock & rollback in `m3.dataflow.service.js`; verified via 5-way `Promise.allSettled` burst in `M3D-HI-QUOTA-01`. |
| `MED-DATA-01` | MEDIUM | **REMEDIATED** | Empty effective care-context rejection (`403 UNAUTHORIZED_CARE_CONTEXT`) + `403 SENDER_KEY_EXPIRED` precedence fixed and verified in `M3E-PUSH-01`. |
| `MED-TEST-01` | MEDIUM | **REMEDIATED (Offline Scope)** | Replaced fake P-256 & stub secret fixtures with Wei25519 keys; added concurrency, partial-page `422`, `0xFF`, and `X-HIU-ID` tests (`M3-B` 13/13, `M3-C` 8/8, `M3-D` 11/11, `M3-E` 5/5). Live `mongod` index runtime check deferred to `M3-H`. |
| `LOW-CRYPTO-02` | LOW | **REMEDIATED (Pinned Invariant)** | `mulPoint` rejects `k < 0n` / over-bound scalars (`INVALID_SCALAR`); pinned 244B BouncyCastle SPKI header & 31..32B key floor retained & documented. |
| `LOW-AUTH-02` | LOW | **REMEDIATED (Opt-In Flag)** | Added opt-in single-use `jti` replay cache (`ABDM_M3_DATA_PUSH_ENFORCE_JTI=true`) + `jtiDigest` audit logging pending `M3-H` Sandbox token inspection. |
| `LOW-DOC-01` | LOW | **REMEDIATED** | Cleaned stale pre-M3-E comments in `m3.dataflow.service.js` and `m3.gateway.service.js`; `M3-H` Swagger locks preserved. |

> **Round 2 State:** **`M3-D/M3-E REMEDIATED — READY FOR FINAL INDEPENDENT RE-AUDIT`** (`125 PASS, 0 FAIL, 0 SKIPPED` active offline suites + `test_abdm_admin_endpoints.js` `EXIT=0`).
