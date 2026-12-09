# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 (M3 Retrieve / HIU) Implementation Plan

**Status:** Phase M3-A (Architecture & Design) & Phase M3-B (Foundation Models/Config/Validation)  
**Scope:** Parallel development of Health Information User (HIU) capabilities without modifying or assuming completion of M2 (HIP).  
**Last Updated:** 2026-12-08

---

## 1. Objective & Architectural Principles

Milestone 3 (M3) enables Medical365 HMS hospitals and clinics (`clinicType: 'hospital' | 'clinic'`) to act as an **ABDM Health Information User (HIU)**:
1. Discover/select a patient with a verified ABHA address (`patient@sbx` / `patient@abdm`).
2. Initiate **HIE-CM v3 Consent Requests** on behalf of an authorized clinician.
3. Receive asynchronous Gateway notifications (`on-init`, `on-status`, `hiu/notify`, `on-fetch`) and persist validated **Consent Artefacts**.
4. Request encrypted health records (`data-flow/v3/health-information/request`) using ephemeral Curve25519 ECDH key material and a registered `dataPushUrl`.
5. Receive encrypted multi-page FHIR data pushes from participating HIPs, decrypt and validate them via **ABDM Fidelius cryptography** + **MD5 checksum** + **FHIR R4 structure validation**, persist retrieved records tenant-safely, and send HIU receipt notifications (`health-information/notify`).
6. Display retrieved longitudinal records in an isolated Doctor/Clinical HIU view (`ABDM_HIU_RETRIEVED` provenance, never mixed silently with local native HMS diagnoses).

### Non-Disruption & Parallel M2 Rules
- M1 files (`abha.service.js`, `abha.controller.js`, `abdm.config.js`, `abdm.callbacks.js`, `abdm.inbox.processor.js`) remain **untouched** during M3-A and M3-B.
- M2 files (`hip.service.js`, `abdmCareContext.model.js`, `abdmConsent.model.js`, `abdmLinkToken.model.js`) remain **untouched** throughout M3 unless coordinated through `M3_M2_INTEGRATION_CONTRACT.md`.
- All new M3 backend modules live cleanly under `server/src/modules/abdm/m3/` and new Master DB schemas under `server/src/models/abdmM3*.model.js`.

---

## 2. Existing Codebase Audit & Gap Analysis

Inspection of `server/src/` confirms the following baseline capabilities and exact gaps for M3:

| Component | Existing Baseline | Gap for M3 (HIU) | Resolution Strategy |
| :--- | :--- | :--- | :--- |
| **Gateway HTTP Client** (`server/src/modules/abdm/abdm.client.js`) | Provides `call(method, url, { body, extraHeaders, auth, responseType, correlationId, retryable })`, Gateway Bearer token cache, `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`, TLS agent, `maxRedirects: 0`, and `LOCAL_ABDM_OUTBOUND_BLOCKED` guard. | Needs HIU-specific `X-HIU-ID` header and M3 outbound wrapper calls (`/consent/v3/request/init`, `/status`, `/hiu/on-notify`, `/fetch`, `/data-flow/v3/health-information/request`, `/notify`). | **Reuse** `abdmClient.call(...)` inside a new `m3.gateway.service.js` in Phase M3-C without rewriting `abdm.client.js`. |
| **Root Callback Layer** (`server/src/modules/abdm/abdm.callbacks.js`) | Matches `ABDM_CALLBACK_PATH` (`/v3/...`, `/consent/v3/...`, `/data-flow/...`, `/api/hiecm/...`), verifies JWKS/SPKI JWT signatures fail-closed, checks timestamp drift (+/- 15 min), persists to `AbdmInbox`, replies `202`. | 1. Regex does not match root `/hiu/...` prefix if gateway sends `/hiu/consent/...` without `/v3/`.<br>2. Captures `X-HIP-ID` but does not extract `X-HIU-ID`.<br>3. Does not expose a dedicated HIU `dataPushUrl` route with payload-size & direct push validation. | **Phase M3-C:** Extend `ABDM_CALLBACK_PATH` carefully for `/hiu/` if required, extract `X-HIU-ID` safely, and mount a dedicated `POST /api/abdm/m3/data-push` (or configured `dataPushUrl` callback) with idempotent deduplication. |
| **Inbox Processor** (`server/src/modules/abdm/abdm.inbox.processor.js`) | Routes callback suffixes via `ROUTES` strictly to `hip[handlerName]`, resolving `hospital` strictly from `Hospital.abdm.hipId` (marks `UNHANDLED` if missing for most routes). | Has no M3 HIU handlers (`on-init`, `on-status`, `hiu/notify`, `on-fetch`, `hiu/on-request`). Furthermore, HIU callbacks correlate primarily via `requestId`, `consentRequestId`, or `transactionId` in addition to optional `X-HIU-ID`. | **Phase M3-C:** Add HIU suffix routes dispatching to `m3.callback.service` before falling back to `hip`, resolving tenant `hospitalId` from persisted M3 request/txn documents. |
| **Master vs Tenant DB** (`server/src/db/tenantModels.js`) | Line 490 registers all ABDM models in **Master DB** keyed strictly by `hospitalId` (`ObjectId`) so root unauthenticated webhooks resolve deterministically across hospitals & clinics. | Needed 6 M3 HIU Master-DB collections registered cleanly in `tenantModels.js` with `.lean()` `select: false` protection. | **Phase M3-B:** Created all 6 `AbdmM3*` models keyed by `hospitalId`, exported them in `tenantModels.js`, set `select: false` on encrypted secrets/PHI, and added `dataEraseAt` TTL & purge scrubbing. |
| **Hospital Facility Schema** (`server/src/models/hospital.model.js`) | Has `abdm: { enabled, hipId }` (`unique: true, sparse: true` on `hipId`). | Needed `abdm.hiuId` support without risking `E11000` on empty legacy docs under Mongoose `autoIndex`. | **Phase M3-B:** Added nullable `abdm.hiuId` (`default: null`, blank-to-`null` setter, no unsafe inline unique/sparse index) and `resolveHiuIdDetail()` resolution order in `m3.config.js`. |
| **Crypto / Encryption** (`server/src/models/abdmLinkToken.model.js`) | Has production-grade `encryptToken`, `decryptToken`, `validateEncryptionConfig` (AES-256-GCM `v2:<iv>:<tag>:<cipher>` using `ABDM_TOKEN_ENCRYPTION_KEY`, fail-closed). | Zero `*ecdh*` or `*fhir*` modules exist. Node v24.11.1 `crypto.getCurves()` lacks BouncyCastle short-Weierstrass `Curve25519` (native `x25519` uses Montgomery RFC 7748 and mismatches ABDM Fidelius `ABDM-9999`). | **Phase M3-B:** Reuse `AbdmLinkToken.encryptToken`/`decryptToken` for ephemeral private keys & stored FHIR bundles.<br>**Phase M3-E:** Implement verified short-Weierstrass Curve25519 ECDH (SPKI DER) + ByteXor + HKDF-SHA256 + AES-256-GCM + MD5 verification. |
| **RBAC Pattern** (`server/src/modules/abdm/abha.controller.js`) | Normalizes roles/custom permissions, enforces server-side `effectiveHospitalId`, blocks demo accounts, hospital-scoped `superadmin`/`centraladmin` impersonators, and non-clinical staff (`accountant`, `pharmacist`, `lab*`, `billing`, `cashier`, `ot*`, `assistant`). | Receptionists are allowed in M1 (`abha.controller.js`) for registration/ABHA verification, whereas external clinical FHIR record decryption must be restricted to clinical practitioners/admins. | **Phase M3-B:** Implement `m3.validation.js` clinical HIU access predicates separating clinical/admin HIU requesters/viewers from reception, billing, lab, pharmacy, and demo roles. |
| **Frontend UI** (`client/src/`) | Existing Reception ABHA verification/creation & Scan-Share flows exist. | No HIU Consent Request initiation form, consent tracker, health-info fetch status polling, or external FHIR clinical viewer exists. | **Phase M3-G:** Build isolated HIU components under `client/src/components/abdm/m3/` for Doctor/Clinical dashboards. |

---

## 3. Target Module Structure

### Backend (`server/src/`)
- **Configuration & Validation (Phase M3-B):**
  - `server/src/modules/abdm/m3/m3.config.js`
  - `server/src/modules/abdm/m3/m3.validation.js`
- **Master DB Models (Phase M3-B):**
  - `server/src/models/abdmM3ConsentRequest.model.js`
  - `server/src/models/abdmM3ConsentArtefact.model.js`
  - `server/src/models/abdmM3HealthInfoRequest.model.js`
  - `server/src/models/abdmM3DataPushTxn.model.js`
  - `server/src/models/abdmM3RetrievedRecord.model.js`
  - `server/src/models/abdmM3AuditEvent.model.js`
- **Services, Callbacks & Routes (Phases M3-C to M3-F — NOT implemented before M3-B review):**
  - `server/src/modules/abdm/m3/m3.gateway.service.js`
  - `server/src/modules/abdm/m3/m3.callback.service.js`
  - `server/src/modules/abdm/m3/m3.consent.service.js`
  - `server/src/modules/abdm/m3/m3.crypto.service.js`
  - `server/src/modules/abdm/m3/m3.fhir.service.js`
  - `server/src/modules/abdm/m3/m3.dataflow.service.js`
  - `server/src/modules/abdm/m3/m3.retention.service.js`
  - `server/src/modules/abdm/m3/m3.controller.js`
  - `server/src/modules/abdm/m3/m3.routes.js`

---

## 4. Phased Implementation Roadmap

1. **Phase M3-A — Architecture, Spec Verification & Design Docs (Current):**
   Deliver `M3_IMPLEMENTATION_PLAN.md`, `M3_API_MAPPING.md`, `M3_M2_INTEGRATION_CONTRACT.md`, `M3_SECURITY_DESIGN.md`, `M3_IMPLEMENTATION_LOG.md`, and `M3_TEST_REPORT.md`.
2. **Phase M3-B — Core Config, Validators & 6 Master DB Models (Current):**
   Deliver `m3.config.js`, `m3.validation.js`, 6 Master-DB models, and comprehensive offline isolated unit test suite `server/test/test_abdm_m3_phase_b.js`.
   > **Review Gate:** Stop after M3-A and M3-B verification before writing M3-C..M3-H.
3. **Phase M3-C — Gateway Client & Callback Routing:**
   Wire outbound HIU calls via `abdmClient.call(...)`, extend inbox processor routing for HIU callbacks, mount `/api/abdm/m3` and secure `dataPushUrl`.
4. **Phase M3-D — Consent Request & Artefact Lifecycle Service:**
   Consent init, status sync, HIU notify acknowledgement, artefact fetch, expiry/revocation state enforcement.
5. **Phase M3-E — Fidelius ECDH/HKDF/AES-GCM Crypto & FHIR R4 Validator/Parser (`BLOCKED PENDING REFERENCE TEST VECTORS`):**
   Remains **BLOCKED** until official `mgrmtech/fidelius-cli` short-Weierstrass Curve25519 test vectors are verified byte-for-byte. Will deliver `m3.crypto.service.js` and clinical FHIR bundle parsing only once interoperability is proven.
6. **Phase M3-F — Data Push Receiver, Record Vault & Receipt Notification:**
   Multi-page idempotent ingestion, `health-information/notify` delivery ACK (`RECEIVED`/`PARTIAL_RECEIVED`/`FAILED`), `dataEraseAt` retention purge job.
7. **Phase M3-G — Clinical UI Components (Frontend):**
   Doctor/Clinical HIU tab showing consented requests, external record retrieval triggers, and clearly badged `ABDM Retrieved Record` clinical viewer.
8. **Phase M3-H — Full End-to-End Offline Regression & Controlled Sandbox Checklist:**
   Simulate multi-page encrypted HIP pushes, verify zero regressions across M1/M2/HMS, prepare Sandbox certification runbook.
