# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 (M3-D / M3-E): Final Independent Security Re-Audit

**Audit Classification:** Strict Read-Only Independent Verification (Code, Cryptography, Auth, Concurrency, Tests)  
**Target Branch State:** Round 2 Security Audit Remediation (`M3-D` + `M3-E` Fidelius)  
**Permitted Deliverable:** `docs/ABDM_M3/M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md` (zero edits to application code, tests, `.env`, secrets, `hip.service.js`, M1/M2, or M3-F/M3-G).

---

## 1. Executive Verdict

> **FINAL VERDICT: `A. APPROVED — M3-D/M3-E READY FOR M3-F`**
>
> All **10** prior findings (`3 HIGH`, `4 MEDIUM`, `3 LOW`) from [M3_PHASE_DE_M3E_INDEPENDENT_SECURITY_AUDIT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_DE_M3E_INDEPENDENT_SECURITY_AUDIT.md) are independently verified **CLOSED** in current source code and validated via both existing regression suites (`125 PASS, 0 FAIL, 0 SKIPPED` across 14 counted active offline suites + admin check `EXIT=0`) and standalone in-memory adversarial security probes (`ADVERSARIAL_PROBES_OK=ALL_PASSED`). Zero **Critical**, **High**, **Medium**, or **Low** security findings remain open against M3-D/M3-E; three non-blocking **Informational (`INFO`)** observations and mandatory **M3-H** live Sandbox/MongoDB onboarding prerequisites are recorded below.

> [!CAUTION]
> **NO SANDBOX OR PRODUCTION CERTIFICATION CLAIM:** Offline, unit, and in-memory mocked verification proves code-level correctness and official `mgrmtech/fidelius-cli` vector parity, NOT live ABDM Sandbox certification, heterogeneous Java HIP peer compatibility, or MongoDB runtime TTL/partial-unique/replica-set execution. Live Sandbox & database verification in **M3-H** remain mandatory before enabling production/live traffic.

---

## 2. Audit Scope & Methodology

Direct line-by-line inspection and adversarial execution covered:
- [m3.config.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js) (`resolveDataPushAuthConfig`, `getM3ReadinessReport`, SSRF/path guards)
- [m3.validation.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js) (`inspectSpkiDerPublicKey`, `validateKeyMaterial`, `validateDataPushPayload`, lifecycle & RBAC validators)
- [m3.crypto.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.crypto.service.js) (Wei25519 constants, Jacobian ladder `mulPoint`, `parsePublicKey`, `parsePrivateKey`, `HKDF-SHA256`, `AES-256-GCM`, `MD5`, `UTF8_FATAL_DECODER`)
- [m3.callback.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.callback.service.js) (`verifyDataPushBearerToken`, opt-in JTI cache, `onConsentHiuNotify` concurrency barriers, `handleDataPush`, `assertHiuTenantConsistency`)
- [m3.dataflow.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.dataflow.service.js) (`reserveHealthInfoQuotaSlot`, `releaseHealthInfoQuotaSlot`, `requestHealthInfoTransfer`, `decryptAndVerifyDataPushPage`)
- [m3.gateway.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.gateway.service.js) & [abdmM3ConsentArtefact.model.js](file:///d:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js)
- Suites [test_abdm_m3_phase_b.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_b.js), [test_abdm_m3_phase_c.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_c.js), [test_abdm_m3_phase_d.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_d.js), [test_abdm_m3_phase_e.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_e.js), and [M3_PHASE_DE_M3E_REMEDIATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_DE_M3E_REMEDIATION_REPORT.md).

---

## 3. Independent Closure Verification of All 10 Previous Findings

| ID | Orig. Sev. | Source Verification Evidence | Adversarial & Regression Proof | Audit Status |
| :--- | :---: | :--- | :--- | :---: |
| **`HIGH-VAL-01`** | HIGH | `m3.validation.js:206-285` validates ASN.1 DER framing, rejects `DER_OID_X25519`, enforces 309-byte length & `crypto.timingSafeEqual` against `m3Crypto.FIDELIUS_X509_SPKI_HEADER`, and unconditionally invokes `m3Crypto.parsePublicKey` regardless of `ABDM_M3_FIDELIUS_ENABLED`. | Adversarial probe (`ABDM_M3_FIDELIUS_ENABLED="false"`): P-256 (`prime256v1`/`secp256r1`), P-384 (`secp384r1`), X25519, RSA, 309B off-curve SPKI, and 309B order-2 torsion point (`x = 486662 * 3^-1 mod P, y = 0`) all rejected before staging (`M3B-CRYPTO-01`, `M3C-PUSH-01` `14c`, `M3E-PUSH-01` `4g-ii`). | **CLOSED** |
| **`HIGH-CONC-01`** | HIGH | `m3.callback.service.js:763-930` reloads authoritative `reqDoc` from `AbdmM3ConsentRequest.findOne` whenever conditional `findOneAndUpdate` returns `null` (and after non-atomic `.save()`), then enforces both pre-upsert (`line 825`) and post-upsert (`line 897`) DB checks that immediately demote artefacts, fail HI requests, and purge key vaults if `REVOKED`/`EXPIRED`/`DENIED` landed concurrently. | `M3D-CONC-01` interleaved concurrency tests (`REVOKED` winning request update, `REVOKED` with `consentArtefacts: []` landing between request update & artefact upsert, `EXPIRED` vs `GRANTED`, delayed `GRANTED` after `DENIED`) all left `0` active `GRANTED` artefacts. | **CLOSED** |
| **`HIGH-AUTH-01`** | HIGH | `m3.config.js:286-363, 395-424` and `m3.callback.service.js:160-192, 266-287`: when `NODE_ENV !== 'test'`, missing or invalid JWKS/SPKI PEM or empty `ISSUER`, `AUDIENCE`, or `ALLOWED_CLIENTS` fail closed `503 DATA_PUSH_AUTH_UNCONFIGURED`/`MISCONFIGURED` and set `dataPushAuthConfigured: false`; `requiredClaims: ['exp', 'iss', 'aud']` plus consistent `clientId`/`azp`/`sub` validation (`403 DATA_PUSH_CLIENT_FORBIDDEN`). | Fresh `NODE_ENV="production"` module reload confirmed `http://` JWKS rejection (`jwksValid: false`), mixed `clientId`/`azp` spoofing rejection (`403`), `sub`-only authorized token pass, and missing `ISSUER`/`AUDIENCE`/`ALLOWED_CLIENTS` / bad PEM `503` blocking (`M3E-PUSH-01` sec `9`). | **CLOSED** |
| **`MED-CRYPTO-01`** | MEDIUM | `m3.crypto.service.js:57, 544-555`: `UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })` validates decoded bytes after MD5 verification and throws `422 INVALID_UTF8_PLAINTEXT` while zeroizing `plaintextBuffer`. V8 heap immutability/timing limits remain documented & mitigated via single-use ephemeral keys. | Adversarial probe encrypted raw `[0xff]`, `[0xc3,0x28]`, `[0xc0,0xaf]`, `[0xed,0xa0,0x80]` with valid GCM tags & matching MD5 digests -> all 4 threw `422 INVALID_UTF8_PLAINTEXT` (`M3E-CURVE-01`). | **CLOSED** |
| **`MED-CONC-02`** | MEDIUM | `abdmM3ConsentArtefact.model.js:73-74` & `m3.dataflow.service.js:44-152, 537-680`: `reserveHealthInfoQuotaSlot` serializes via `withHiQuotaLock` and executes atomic `AbdmM3ConsentArtefact.findOneAndUpdate` checking `activeFetchCount < atomicCap` and `lastHiRequestAt <= cooldownCutoff` (or `activeFetchCount <= 0`), releasing via `releaseHealthInfoQuotaSlot` on pre-Gateway/permanent errors. | `M3D-HI-QUOTA-01` executed 5-way `Promise.allSettled` against `repeats=0` (1 accepted, 4 rejected), concurrent cooldown burst against `repeats=1` (1 accepted, 1 rejected), and Gateway `400` slot release + retry. | **CLOSED** |
| **`MED-DATA-01`** | MEDIUM | `m3.dataflow.service.js:995-1027` & `m3.callback.service.js:1285, 1453-1486` require `allowedCareContexts.size > 0` across both verified decryption and `STAGED_UNVERIFIED` paths (`403 UNAUTHORIZED_CARE_CONTEXT`); `validateDataPushPayload` takes `requireFutureKeyExpiry: false` in `handleDataPush` so structural/Wei25519 checks still return `400` while valid expired sender keys reach `403 SENDER_KEY_EXPIRED` before staging/decryption. | Verified in `M3E-PUSH-01` (`4g` -> `403 SENDER_KEY_EXPIRED`, `4g-iv` empty contexts -> `403 UNAUTHORIZED_CARE_CONTEXT`) and `M3C-PUSH-01` (`activeArtefact` explicit `careContexts`). | **CLOSED** |
| **`MED-TEST-01`** | MEDIUM | Replaced `prime256v1` & `'test-ecdh-private-secret'` fixtures across `phase_b/c/d` with real Wei25519 SPKI/ephemeral keys; upgraded `phase_d` `matchesFilter`/`applyAtomicUpdate` to evaluate `$and`, `$lt`, `$lte`, `$gt`, `$exists`, `null`, and `$inc`; added P-256/X25519 disabled-flag, race, burst, `0xFF`, partial-page, and `X-HIU-ID` tests. | Observed `M3-B` (`13/13`), `M3-C` (`8/8`), `M3-D` (`11/11`), `M3-E` (`5/5`), all `EXIT=0`, `0` external HTTP attempts. | **CLOSED** |
| **`LOW-CRYPTO-02`** | LOW | `m3.crypto.service.js:163-177` throws `400 INVALID_SCALAR` for `k < 0n` and `k > CURVE_N * CURVE_H`; `0n -> null`. `[31..32]`B key floor & pinned 244B BouncyCastle SPKI header verified & documented. | Adversarial probe confirmed `mulPoint(-1n)`, `mulPoint(-CURVE_N)`, and `mulPoint(8*N + 1n)` throw `INVALID_SCALAR`; `0n -> null`. | **CLOSED** |
| **`LOW-AUTH-02`** | LOW | `m3.config.js:319` & `m3.callback.service.js:289-308, 1605` implement bounded (`5000`) expiry-pruned single-use `jti` replay cache under `ABDM_M3_DATA_PUSH_ENFORCE_JTI=true` (`401 DATA_PUSH_TOKEN_REPLAYED`; missing `jti` -> `401 INVALID_DATA_PUSH_TOKEN`) plus `jtiDigest` audit logging without breaking OAuth2 session tokens by default. | Verified duplicate `jti` rejection (`DATA_PUSH_TOKEN_REPLAYED`), missing `jti` rejection (`INVALID_DATA_PUSH_TOKEN`), and multi-page session JWT flow (`M3E-PUSH-01`). | **CLOSED** |
| **`LOW-DOC-01`** | LOW | `m3.dataflow.service.js:6-14` and `m3.gateway.service.js:8-10` updated to reflect active M3-E Wei25519 Fidelius cryptography, M3-F boundaries, and explicit M3-H Sandbox Swagger dependencies. | Verified directly in source comments & docs. | **CLOSED** |

---

## 4. Verification of All 15 Critical Security Controls

1. **Invalid Curves Unconditionally Rejected:** Real P-256 (`prime256v1` / `secp256r1`), P-384, X25519, and RSA SPKI keys rejected cleanly (`400`) in `m3.validation.js` & `m3.crypto.service.js`.
2. **Feature Flag Bypass Closed:** With `ABDM_M3_FIDELIUS_ENABLED="false"`, P-256, X25519, off-curve 309B SPKI, and order-2 torsion 309B SPKI keys all failed validation before `STAGED_UNVERIFIED`.
3. **Consent `GRANTED` vs `REVOKED` Race Safety:** Atomic conditional updates, null-update DB reload, and pre/post-upsert artefact barriers prevented active `GRANTED` artefacts under all tested race interleavings (`M3D-CONC-01`).
4. **Revocation / Expiry / Denial Cascade:** Verified cascade to `AbdmM3ConsentArtefact`, active/received `AbdmM3HealthInfoRequest`, and `EPHEMERAL_KEY_VAULT` scrubbing (`ephemeralPrivateKeyEncrypted = null`, `decryptionStatus = 'PURGED'`).
5. **Production Peer JWT Fail-Closed Config:** Verified fail-closed `503` when key source, issuer, audience, or `allowedClients` missing under `NODE_ENV="production"` (including rejection of `http://` JWKS URLs on fresh production module reload).
6. **Signature / Claims / Client Rejection:** Verified bad signatures, `alg=none`, `HS256`, wrong `iss`/`aud`, expired `exp`, and rogue or mixed `clientId`/`azp` spoofing all rejected (`401`/`403`).
7. **JTI Replay Mode:** Verified `401 DATA_PUSH_TOKEN_REPLAYED` and missing-`jti` rejection when `ABDM_M3_DATA_PUSH_ENFORCE_JTI="true"`.
8. **Invalid UTF-8 Rejection:** Verified invalid UTF-8 sequences (`0xff`, `0xc3 0x28`, `0xc0 0xaf`, `0xed 0xa0 0x80`) rejected `422 INVALID_UTF8_PLAINTEXT`.
9. **Scalar Bounds:** Verified negative (`-1n`, `-CURVE_N`) and `> CURVE_N * 8` scalars rejected with `INVALID_SCALAR`; `0n -> null`; `parsePrivateKey` bounds enforced.
10. **Atomic HI Quota Reservation:** Verified 5-way concurrent burst against `repeats=0`, cooldown burst against `repeats=1`, and rollback on permanent `400` Gateway error (`M3D-HI-QUOTA-01`).
11. **Care-Context Scope Enforcement:** Empty effective `allowedCareContexts` and mismatched `careContextReference` rejected `403 UNAUTHORIZED_CARE_CONTEXT` across both decrypted and disabled staging paths.
12. **Sender-Key Expiry Precedence:** Verified structurally valid expired sender key returns `403 SENDER_KEY_EXPIRED` (instead of masking behind `400 INVALID_DATA_PUSH_PAYLOAD` or entering `STAGED_UNVERIFIED`).
13. **Multi-Entry Page Atomicity:** Verified corrupted second entry on a multi-entry page aborts with `422 CHECKSUM_MISMATCH`, zero `DATA_PUSH_PAGE` documents written, and `receivedPages` unchanged.
14. **`X-HIU-ID` Mismatch & Sanitization:** Verified mismatched `X-HIU-ID` on `POST /data-push` returns `403 HIU_ID_TENANT_MISMATCH` and unsafe header chars are rejected by `extractSafeHiuId`.
15. **Official `M3E-VEC-01` Parity:** Verified exact byte-for-byte match against `mgrmtech/fidelius-cli` README reference vector (`"Wormtail should never have been Potter cottage's secret keeper."`).

---

## 5. Newly Observed Informational Items & Remaining Limitations

No Critical, High, Medium, or Low security findings were identified. Three **Informational (`INFO`)** notes and external **M3-H** dependencies remain documented:
- **`INFO-CONC-01` (Benign Cooldown Side-Effect on Failed Retry):** In live MongoDB mode, if `repeats >= 1` and >= 1 prior request already succeeded, a Gateway `400` rollback in `releaseHealthInfoQuotaSlot` decrements `activeFetchCount` without restoring prior `lastHiRequestAt`, causing an immediate retry to wait out cooldown (over-conservative availability behavior, zero security bypass).
- **`INFO-AUTH-01` (Single-Use JTI Scope Under Multi-Instance):** When optional `ABDM_M3_DATA_PUSH_ENFORCE_JTI=true` is enabled, `jti` values are truncated at 128 chars (`trimOrNull`) and cached in a single-process `5000`-entry Map; multi-instance strict JTI mode (if needed after Sandbox inspection) would require Redis-backed deduplication and retry interaction testing.
- **`INFO-DOC-01` (Legacy Test Label String):** Test case name string in `test_abdm_m3_phase_b.js` `M3B-CRYPTO-02` still contains `"M3-E Curve25519 interop remains BLOCKED"` in its text label while verifying active/disabled `ABDM_M3_FIDELIUS_ENABLED`.
- **External `M3-H` Certification Dependencies:** Live ABDM Sandbox Swagger field confirmation (`VALID` vs `OK`, `statusResponses` vs `careContextStatus`, `requester.identifier.type`), live peer HIP JWT signing JWKS/`iss`/`aud`/`clientId`/`jti` semantics, live heterogeneous Java `fidelius-cli` end-to-end exchange, and live MongoDB replica-set partial-unique / TTL index execution remain deferred to `M3-H`.

---

## 6. Observed Verification Matrix (`NODE_ENV=test`, Directly Executed During Final Re-Audit)

| Suite / Check | Exact Command | Exit Code | PASS | FAIL | SKIPPED | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| Adversarial Security Probes | `NODE_ENV=test` inline `node -` verification | `0` | ALL | 0 | 0 | `ADVERSARIAL_PROBES_OK=ALL_PASSED` |
| **M3-B Suite** | `NODE_ENV=test node server/test/test_abdm_m3_phase_b.js` | **`0`** | **13** | **0** | **0** | `0` external outbound HTTP calls |
| **M3-C Suite** | `NODE_ENV=test node server/test/test_abdm_m3_phase_c.js` | **`0`** | **8** | **0** | **0** | `0` external outbound HTTP calls |
| **M3-D Suite** | `NODE_ENV=test node server/test/test_abdm_m3_phase_d.js` | **`0`** | **11** | **0** | **0** | Includes `M3D-CONC-01` & `M3D-HI-QUOTA-01` |
| **M3-E Suite** | `NODE_ENV=test node server/test/test_abdm_m3_phase_e.js` | **`0`** | **5** | **0** | **0** | Includes official `M3E-VEC-01`; `0` external calls |
| Outbound Guard | `NODE_ENV=test node server/test/test_abdm_outbound_guard.js` | `0` | 4 | 0 | 0 | `ABDM_BLOCK_OUTBOUND` enforced |
| Admin Endpoints | `NODE_ENV=test node server/test/test_abdm_admin_endpoints.js` | `0` | — | 0 | — | Config `200`, Clinic `200`, Admin RBAC `403` |
| M1 Phase 1 Fixes | `NODE_ENV=test node server/test/test_abdm_m1_phase1_fixes.js` | `0` | 4 | 0 | 0 | Passed |
| M1 Phase 2 | `NODE_ENV=test node server/test/test_abdm_m1_phase2.js` | `0` | 13 | 0 | 0 | Passed |
| M1 Phase 2.1 | `NODE_ENV=test node server/test/test_abdm_m1_phase2_1.js` | `0` | 9 | 0 | 0 | Passed |
| M1 Phase 2.1.1 | `NODE_ENV=test node server/test/test_abdm_m1_phase2_1_1.js` | `0` | 11 | 0 | 0 | Passed |
| M1 Phase 2.2 | `NODE_ENV=test node server/test/test_abdm_m1_phase2_2.js` | `0` | 8 | 0 | 0 | Passed |
| M1 Phase 2.2.1 | `NODE_ENV=test node server/test/test_abdm_m1_phase2_2_1.js` | `0` | 8 | 0 | 0 | Passed |
| M1 Phase 4 | `NODE_ENV=test node server/test/test_abdm_m1_phase4.js` | `0` | 6 | 0 | 0 | Passed |
| M1 Phase 7A | `NODE_ENV=test node server/test/test_abdm_m1_phase7a.js` | `0` | 10 | 0 | 0 | Passed |
| M1 Phase 7B | `NODE_ENV=test node server/test/test_abdm_m1_phase7b.js` | `0` | 15 | 0 | 0 | Passed |
| **Active Counted Total** | — | **`0`** | **125** | **0** | **0** | **`+ test_abdm_admin_endpoints.js EXIT=0`** |

### Historical Legacy Scripts Analysis (Unweakened Auth Preserved)
- `NODE_ENV=test node server/test/test_abdm_bundle_integration.js`: exited **`1`** (`19 PASSED, 3 FAILED (Total: 22)`). All 3 failures execute unsigned callback `POST /v0.5/users/auth/on-init` requests expecting `202`/`400` and are rejected with HTTP **`401`** by mandatory Phase 2 callback JWT authentication.
- `NODE_ENV=test node server/test/test_abdm_m1_suite.js`: exited **`1`** (`Passed: 8 | Failed: 7`). Inspection confirms `[Suite E]` (6 unsigned callback endpoints expecting `202`) and `[Suite F]` (`POST /v0.5/users/auth/on-init` missing `REQUEST-ID` expecting `400`) all execute without gateway JWTs and properly fail HTTP **`401`** before validation.

---

## 7. Final Severity Summary

| Severity | Open Count (M3-D / M3-E Scope) |
| :--- | :---: |
| **CRITICAL** | **0** |
| **HIGH** | **0** |
| **MEDIUM** | **0** |
| **LOW** | **0** |
| **INFORMATIONAL (`INFO`)** | **3** (`INFO-CONC-01`, `INFO-AUTH-01`, `INFO-DOC-01`) |

**Decision:** **`A. APPROVED — M3-D/M3-E READY FOR M3-F`** (offline engineering approval to build M3-F; live ABDM Sandbox & production certification remain gated until M3-H).
