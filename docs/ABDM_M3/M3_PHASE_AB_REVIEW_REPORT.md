# Medical365 HMS — ABDM M3 (HIU) Phase A & B Independent Technical Review Report (Post-Remediation)

**Review & Remediation Verification Date:** 2026-12-08  
**Review Scope:**
- `docs/ABDM_M3/` (`M3_IMPLEMENTATION_PLAN.md`, `M3_API_MAPPING.md`, `M3_M2_INTEGRATION_CONTRACT.md`, `M3_SECURITY_DESIGN.md`, `M3_IMPLEMENTATION_LOG.md`, `M3_TEST_REPORT.md`)
- `server/src/modules/abdm/m3/` (`m3.config.js`, `m3.validation.js`)
- `server/src/db/tenantModels.js`, `server/src/models/hospital.model.js`, and all six `server/src/models/abdmM3*.model.js` schemas
- `server/test/test_abdm_m3_phase_b.js` + full ABDM/HMS offline regression suites

---

## Executive Decision

> **FINAL GATE DECISION: `APPROVED FOR M3-C`** *(Subject to explicit `M3-E BLOCKED` Fidelius cryptographic interoperability gate & Sandbox Swagger verification gate)*

All Critical and High Phase M3-A / M3-B findings blocking Phase M3-C (protocol enums, callback path suffix matchers, SPKI/Base64 validation, peer `dataPushUrl` threat model & SSRF hardening, `tenantModels.js` Master DB registration, `Hospital.abdm.hiuId`, `.lean()` `select: false` protection, consent frequency/accessMode/purge rules, normalized RBAC, audit PII scrubbing, and expanded automated coverage) have been remediated and verified (`101 PASS, 0 FAIL, 0 SKIPPED` across 11 offline suites).

**Mandatory Downstream Gates Preserved (Never Bypassed):**
1. **Phase M3-E (`m3.crypto.service.js`) remains `BLOCKED`:** Node v24.11.1 OpenSSL lacks short-Weierstrass `Curve25519`, and offline environment lacks official `mgrmtech/fidelius-cli` Java BouncyCastle test vector execution. Custom elliptic-curve arithmetic or Node `x25519` substitution is strictly prohibited (`fideliusInteropVerified: false` in `m3.config.js`). M3-E must remain blocked until verified byte-for-byte against official Fidelius test vectors.
2. **Live ABDM HIE-CM v3 Swagger Verification (`BLOCKED` until Sandbox phase M3-H):** Optional/profile fields (`statusResponses` vs `careContextStatus`, `requester.identifier.type`, `purpose.refUri`, `VALID` vs `OK` single-value selection) are explicitly marked pending live NHA Sandbox OpenAPI YAML verification rather than guessed.
3. **Live MongoDB Runtime Index Check (`NOT VERIFIED` in offline M3-B):** Unique partial indexes, TTL reaping, and duplicate `E11000` runtime behavior are verified at the Mongoose schema/model level offline and must be verified against a live test MongoDB instance in M3-C/M3-H before deployment.

---

## Post-Remediation Check Summary Matrix

| # | Mandatory Check | Status After Fix | Unresolved / Gated Scope | Evidence & File/Line References |
| :--- | :--- | :--- | :--- | :--- |
| **1** | ABDM HIE-CM v3 API, Payloads, Headers, Callbacks & Enums | **PASS (for M3-C)** | Live Swagger lock of `statusResponses` vs `careContextStatus`, `VALID` vs `OK`, `REGNO` vs `NMC` flagged `BLOCKED` pending M3-H | [m3.validation.js:24-66](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L24-L66) (`DSRCH`, `VALID`/`OK`), [m3.config.js:58-74](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js#L58-L74), [M3_API_MAPPING.md:140-231](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md#L140-L231) |
| **2** | Fidelius Cryptographic Design & Validation | **PASS (Validation) / M3-E `BLOCKED`** | Runtime short-Weierstrass `Curve25519` ECDH (`m3.crypto.service.js`) remains **BLOCKED** pending official `fidelius-cli` reference vectors | `entry.checksum` fixed to raw plaintext hex MD5 per ABDM spec; strict Base64 + ASN.1 SPKI DER validator rejects RFC 8410 X25519 ([m3.validation.js:176-235,442-503](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L176-L235)), [M3_SECURITY_DESIGN.md:53-77](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_SECURITY_DESIGN.md#L53-L77) |
| **3** | DB Connection, Tenant Isolation, Indexes, TTL & Registration | **PASS (Offline Schema Verified)** | Live MongoDB engine execution (`E11000` / TTL daemon) deferred to isolated DB integration tests | All 6 `AbdmM3*` models registered on Master DB in [tenantModels.js:498-504](file:///D:/Medical365%20Project/HMS/server/src/db/tenantModels.js#L498-L504); nullable `abdm.hiuId` in [hospital.model.js:132-146](file:///D:/Medical365%20Project/HMS/server/src/models/hospital.model.js#L132-L146); `select: false` on all encrypted secret/PHI fields; TTL & `pageNumber` invariants verified |
| **4** | Consent Lifecycle (`GRANTED`/`REVOKED`/`EXPIRED`/`DENIED` & `dataEraseAt`) | **PASS** | Runtime webhook revocation state propagation implemented in M3-D/F | [m3.validation.js:509-648](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L509-L648) enforces status, `revokedAt`, `accessMode` (`VIEW` blocks `DOWNLOAD`), `frequency` repeats/cooldown & `dataEraseAt`; [abdmM3RetrievedRecord.model.js:75-133](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js#L75-L133) scrubs `summary` & ciphertext on `purgeBundle()` |
| **5** | Non-Disruption & Zero Regression to M1/M2 & HMS | **PASS** | — | Added only nullable `abdm.hiuId` (no index change) & Master exports in `tenantModels.js`; M1/M2 logic untouched; 88/88 M1/HMS regression cases pass |
| **6** | RBAC, Ownership, Clinic/Hospital Separation, Audit & Redaction | **PASS** | Route-level DB lookup of `PatientAuth.linkedPatientProfileId` wired in M3-C controllers | Substring `'lab'` bug removed; explicit role sets separate practitioners (`DECRYPT_FHIR` + patient-level access) from `hospitaladmin`/`clinicadmin` ([m3.validation.js:80-128,743-825](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js#L80-L128)); [abdmM3AuditEvent.model.js:12-119](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3AuditEvent.model.js#L12-L119) scrubs ABHA, Aadhaar, mobile, tokens, deep keys & `reason` |
| **7** | Data-Push URL / SSRF Protection, Callback Auth, Replay & Idempotency | **PASS (Design & Validators)** | Runtime HTTP endpoints / Express rate limits / DB index deduplication built & integration-tested in M3-C & M3-F | Actual HIP → HIU `dataPushUrl` Bearer-token + defense-in-depth security documented ([M3_SECURITY_DESIGN.md:79-97](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_SECURITY_DESIGN.md#L79-L97)); [m3.config.js:126-205](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js#L126-L205) rejects credentials/queries/fragments/non-443 ports/numeric IPs/DNS rebinding; `validateReplayWindow` & `validateDataPushPayload` implemented |
| **8** | Regression & Expanded M3-B Test Suite | **PASS (Offline Scope)** | Not Sandbox or production certification | [test_abdm_m3_phase_b.js](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_b.js): 13/13 PASS (`0` outbound HTTP calls); total 101 PASS, 0 FAIL, 0 SKIPPED across all 11 executed ABDM suites |

---

## Summary of Files Changed in Remediation
- **Documentation (`docs/ABDM_M3/`):** [M3_IMPLEMENTATION_PLAN.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_PLAN.md), [M3_API_MAPPING.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_API_MAPPING.md), [M3_M2_INTEGRATION_CONTRACT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_M2_INTEGRATION_CONTRACT.md), [M3_SECURITY_DESIGN.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_SECURITY_DESIGN.md), [M3_IMPLEMENTATION_LOG.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_IMPLEMENTATION_LOG.md), [M3_TEST_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_TEST_REPORT.md), and [M3_PHASE_AB_REVIEW_REPORT.md](file:///D:/Medical365%20Project/HMS/docs/ABDM_M3/M3_PHASE_AB_REVIEW_REPORT.md).
- **Config & Validators:** [m3.config.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.config.js), [m3.validation.js](file:///D:/Medical365%20Project/HMS/server/src/modules/abdm/m3/m3.validation.js).
- **Models & DB Registry:** [hospital.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/hospital.model.js) (`abdm.hiuId` nullable field only), [tenantModels.js](file:///D:/Medical365%20Project/HMS/server/src/db/tenantModels.js) (Master-DB M3 model exports), [abdmM3ConsentArtefact.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3ConsentArtefact.model.js), [abdmM3DataPushTxn.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3DataPushTxn.model.js), [abdmM3RetrievedRecord.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3RetrievedRecord.model.js), [abdmM3AuditEvent.model.js](file:///D:/Medical365%20Project/HMS/server/src/models/abdmM3AuditEvent.model.js).
- **Tests:** [test_abdm_m3_phase_b.js](file:///D:/Medical365%20Project/HMS/server/test/test_abdm_m3_phase_b.js).

---

## Primary Specification References Cited
- HL7 Terminology `v3-ActReason` / `v3-PurposeOfUse` (`terminology.hl7.org`): confirms **`DSRCH`** (Disease Specific Healthcare Research), alongside `CAREMGT`, `PATRQT`, `HPAYMT`, `PUBHLTH`, `BTG`.
- ABDM HIE-CM v3 Gateway & Direct Data Push references (`abdm.gov.in`, `abdm-docs.dev.eka.care`, `care_abdm`): confirms `POST /api/hiecm/consent/v3/request/init`, `status`, `hiu/on-notify` (array `acknowledgement`), `fetch`, `data-flow/v3/health-information/request` (`cryptoAlg`/`dhPublicKey`), `notify`, peer HIP → HIU `dataPushUrl` `Authorization: Bearer <Gateway-Token>`, and MD5 hex checksum of raw unencrypted content prior to Fidelius encryption.
- ABDM Fidelius (`mgrmtech/fidelius-cli`, `eka-care/abdm-ecdh`): BouncyCastle short-Weierstrass `Curve25519`, `X509EncodedKeySpec` SPKI DER Base64 (distinct from RFC 8410/7748 Montgomery `X25519`), `xorNonce = senderNonce ^ receiverNonce` split into `salt` (20B) + `iv` (12B), `HKDF-SHA256` (`info = empty`, `len = 32B`), and `AES-256-GCM` ciphertext with 16-byte auth tag.
