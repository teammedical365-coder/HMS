# Official ABDM Functional Testing & Implementation Report — Medical365 HMS

---

## 1. Document Control & Cover Page

| Attribute | Details |
| :--- | :--- |
| **Document Title** | Official ABDM Functional Testing & Implementation Report (Milestones 1, 2 & 3) |
| **Product Name** | Medical365 Hospital Management System (HMS) |
| **Organization / Entity Type** | Medical365 (`PRIVATE` Healthcare Entity; Sandbox Organisation Reference: `CHONEXA TECHNOLOGIES`, Sandbox App ID archived in `abdm-ft/meta.json`: `APP-2026-16011`) |
| **Document Version** | `1.0` |
| **Preparation Date** | `2026-12-10` |
| **Primary Sandbox Facility** | **Pacific Hospital**, BTH Jaipur, Jaipur, Rajasthan `302017` |
| **Assigned Sandbox HIP ID** | `IN0810041464` *(verified per Sandbox Bridge Services check; not stored as a hardcoded constant in source code)* |
| **ABDM Target Environment** | ABDM Sandbox (`X-CM-ID: sbx`) — Gateway Base URL: `https://dev.abdm.gov.in/api/hiecm`, ABHA v3 Base: `https://abhasbx.abdm.gov.in/abha/api`, PHR Web Base: `https://phrsbx.abdm.gov.in` |
| **Software Bridge Base URL** | `https://api.medical365.in` |
| **Testing Environments Covered** | 1. ABDM Sandbox (external Gateway probes & Postman/UI checks)<br>2. Local Isolated Backend Suite (`NODE_ENV=test`, HTTP outbound guard enabled, mocked/in-memory stores)<br>3. Isolated Local Browser Playwright Runs (`Sun Hospital` synthetic tenant & early `Pacific Hospital` UI screening) |
| **Testing Scope** | ABDM HIE-CM v3 — **Milestone 1** (ABHA Creation/Verification & Scan & Share), **Milestone 2** (HIP Linking, Discovery, Consent & Health Information Push), **Milestone 3** (HIU Consent Orchestration, Fidelius Cryptography, Receipt Notification & FHIR R4 Viewer) |
| **Confidentiality Classification** | **RESTRICTED — Official Technical Submission** for authorized National Health Authority (NHA), ABDM Technical Team, and Sandbox Support stakeholders. All credentials, JWTs, keys, Aadhaar numbers, OTPs, and PII have been redacted. |

---

## 2. Executive Summary

### 2.1 Medical365 HMS & ABDM Integration Objective
**Medical365 HMS** is a multi-tenant hospital and clinic management platform built on **React + Vite**, **Node.js + Express**, and **MongoDB / Mongoose**. It serves both multi-speciality hospitals (tenant-isolated clinical databases paired with a master tenant registry) and standalone clinics (`ClinicPatient` workflows), alongside Patient Portal self-service access.

The objective of Medical365's ABDM HIE-CM v3 integration is to support all three core interoperability milestones cleanly inside a single multi-tenant platform:
1. **Milestone 1 (M1):** ABHA number creation via Aadhaar OTP, ABHA verification (14-digit number, ABHA address/PHR login, mobile search, Aadhaar login), 12-language ABHA Consent v1.4 (`PRIVATE` entity), Scan & Share OPD counter QR workflows, and patient portal ABHA status/card/QR viewing.
2. **Milestone 2 (M2 — HIP):** HIP facility resolution, link-token generation & 180-day encrypted storage, HIP-initiated and user-initiated care-context discovery/linking, SMS deep-link invitation, inbound consent notification handling, NRCeS-aligned FHIR R4 bundle construction across 8 HI types, BouncyCastle short-Weierstrass Curve25519 (`Wei25519`) Fidelius encryption, and direct HIP-to-HIU encrypted health-information push.
3. **Milestone 3 (M3 — HIU):** HIU consent request orchestration (`consent/v3`), artefact fetching and monotonic lifecycle tracking (`GRANTED`, `DENIED`, `REVOKED`, `EXPIRED`), ephemeral key vaulting, Health Information requests, fail-closed peer HIP `/data-push` reception, verified M3-E Fidelius decryption (`mgrmtech/fidelius-cli` reference vector compliant), FHIR R4 validation, server-authoritative receipt notification (`POST /data-flow/v3/health-information/notify`), retention/purge workers, and a role-gated clinical FHIR R4 viewer.

### 2.2 Honest Current Testing Maturity & Sandbox Status
Medical365 HMS has completed extensive **local/offline automated engineering, cryptographic reference validation, and independent internal security audits**, while **live NHA Sandbox end-to-end interoperability remains partially verified and in active testing**:

| Scope / Stream | Current Maturity | Verified Evidence Summary | Honest Classification |
| :--- | :--- | :--- | :--- |
| **Offline Automated Regression Suite (M1 + M2 + M3 + Phase 2 P2)** | **24 / 24** active suites passing (`NODE_ENV=test`, 0 external HTTP calls); **17 / 17** backend syntax checks pass; Vite build **1,407** modules pass | Post-Phase 2 P2 execution (`ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`) | `UNIT TESTED` / `INTEGRATION TESTED (OFFLINE/MOCKED)` |
| **M3-E Fidelius Cryptography (`Wei25519`)** | Official `mgrmtech/fidelius-cli` reference vector `M3E-VEC-01` verified byte-for-byte + M2 ↔ M3 cross-encryption verified | `server/test/test_abdm_m3_phase_e.js`, `test_abdm_m3_phase_f.js`, `phase3.consentFhirDataFlow.test.js` | `UNIT TESTED (REFERENCE VECTOR)` — Live Java HIP peer interop pending |
| **M1 Isolated UI Execution (Phase 5 + Phase 7A/7B)** | Out of **32** Mandatory/Conditional `PRIVATE` cases: **3 PASS**, **11 PARTIAL**, **18 BLOCKED (awaiting live human OTP)**, **0 FAIL** | `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`, `ABDM_M1_PHASE7A_REMEDIATION_REPORT.md`, `.playwright-mcp/` | `INTEGRATION TESTED (LOCAL UI)` — Live OTP steps `BLOCKED` |
| **Sandbox Gateway Sessions API** | `POST https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions` returned `HTTP 200 OK` (externally reported) | Gateway session token code in `abdm.client.js`; live `GW_TOKEN_OK` observed Dec 3 (`m1-20261203-1752.md`) & later Postman run | `SANDBOX VERIFIED` (Connectivity) — Archived latest Postman JSON missing in repo |
| **Pacific Hospital Bridge Services** | Returned Facility **Pacific Hospital**, HIP ID **`IN0810041464`** | User/QA Sandbox Bridge Services verification (not yet codified in repo artifacts) | `SANDBOX VERIFIED` (Reported) — Pending Bridge JSON archive |
| **Direct Postman SMS (`sms/notify2`)** | Reported by tester as delivering SMS; **no archived request/response JSON or `/on-notify` callback log in repo** | Endpoint contract & `omitHipIdHeader: true` implemented in `hipGateway.adapter.js` | `NOT VERIFIED` (in repo artifacts) |
| **Medical365 UI SMS Deep-Link (`sms-notify`)** | UI rendered `Acknowledged (Local Mock Mode)` / `SMS deep-link queued (Local Mock Mode)`; DevTools observed `HTTP 409 Conflict` | `hipLinking.service.js` (`ABDM_MOCK_LINK_TOKEN=true` & 30s `REQUESTED` / in-flight dedup -> `409`); `HipSmsDeepLinkModal.jsx` | `FAIL` / `NOT VERIFIED` as real Gateway SMS transaction |
| **ABHA PHR Application Login** | Test user encountered `AS-1310 — User not found` | Reported external Sandbox PHR failure; root cause **unconfirmed** (Sandbox vs Prod identity mismatch is an unconfirmed investigation hypothesis only) | `FAIL` (External Investigation Open) |
| **M3 Live Sandbox Interoperability** | M3-D/E & M3-F passed independent read-only offline security audits; M3-G `LOW-M3G-01..03` remediated & awaiting final re-audit | Gateway Swagger field variants & peer HIP JWT claims require live Sandbox YAML + peer tests in M3-H | `PENDING EXTERNAL VERIFICATION` (`NOT VERIFIED` live) |
| **Repo Code Quality & Legacy Suite Caveats** | ESLint across 11 touched client files reports **25 problems (22 errors, 3 warnings)**; legacy `test_abdm_bundle_integration.js` shows **19 PASS, 3 FAIL** | Intentional 401 rejection on 3 legacy unsigned `/v0.5/users/auth/on-init` test fixtures; pre-existing/residual lint findings | Documented transparently for remediation |

### 2.3 Major Verified Achievements & Outstanding External Dependencies
**Achievements:**
- Strict server-authoritative tenant isolation (`req.user.hospitalId`), normalized explicit RBAC across staff, clinic, admin, patient self-ownership, and demo restrictions.
- Real cryptographic interoperability foundation on **short-Weierstrass Curve25519 (`Wei25519`)** rather than incompatible Montgomery X25519, proven byte-for-byte against `mgrmtech/fidelius-cli` (`M3E-VEC-01`).
- Three-tier webhook callback processor (`M3 HIU` -> `M2 HIP` -> `Legacy M1`) eliminating route collisions while preserving existing Scan & Share and ABHA deactivation cascades.
- Immutable consent logs (Consent v1.4 across 12 Indian languages), append-only PII/PHI-scrubbed M3 audit events, atomic OTP/resend quota locks, and crash-safe receipt recovery workers.

**Outstanding External / NHA Dependencies:**
1. Official NHA Sandbox Swagger / OpenAPI v3 YAML confirmation for M3 `health-information/notify` (`statusResponses` vs `careContextStatus`, `hiStatus`: `VALID` vs `OK`), `consent/v3/request/init` (`requester.identifier.type`, `purpose.refUri`), and gateway `consent.signature` verification keys.
2. Live Gateway callback JWKS (`ABDM_JWKS_URL`) and Peer HIP `/data-push` Bearer JWT issuer/audience/allowed-client/JWKS semantics (including whether HIP sends per-request `jti` vs reused OAuth session tokens).
3. Confirmation of Pacific Hospital (`IN0810041464`) live environment settings on `https://api.medical365.in` (specifically ensuring `ABDM_MOCK_LINK_TOKEN=false`, real `HIP_ID=IN0810041464` persistence, public HTTPS bridge binding replacing earlier `webhook.site`, and Atlas partial-unique/TTL index rollout).
4. Clarification / resolution of Sandbox PHR user registration state (`AS-1310 — User not found`) and supervised OTP/PHR interoperability test execution (`M3-H`).

---

## 3. System Architecture

### 3.1 Architecture Overview Across Application Tiers
1. **Frontend Architecture (`client/src/`):**
   - Built on **React 18+ + Vite** (`npm run build` outputs `1,407` transformed modules).
   - Shared API clients (`client/src/utils/api.js`) export both `apiClient` (staff JWT `localStorage.token`) and isolated `patientApiClient` (patient JWT `localStorage.patientToken` with fail-closed fallback, ensuring coexisting staff sessions never leak bearer tokens into Patient Portal calls).
   - ABDM UI modules live cleanly inside `client/src/utils/{abdmApi.js, abdmAccess.js, abdmValidation.js, m3FhirViewer.js}`, `client/src/components/abdm/{AbdmSection.jsx, AbdmRegistrationWidget.jsx, ScanShareDashboard.jsx, AbdmReadinessPanel.jsx}`, `client/src/components/abdm/hip/{AbdmHipDashboard.jsx, HipCareContextPanel.jsx, HipSmsDeepLinkModal.jsx, ...}`, and `client/src/components/abdm/m3/{AbdmHiuDashboard.jsx, AbdmHiuFhirViewer.jsx, AbdmHiuOverviewPanel.jsx, M3HiuRouteGuard.jsx}`.
2. **Backend Architecture (`server/`):**
   - **Node.js + Express** modularized into:
     - `server/src/modules/abdm/` (M1 ABHA, Bridge Admin, Scan & Share, Redis Store, Gateway Client, Callback JWKS Guard, 3-Tier Inbox Worker)
     - `server/src/modules/abdmHip/` (M2 HIP adapter, patient resolver, linking, SMS deep-link, discovery, consent, FHIR builder, Fidelius crypto, 10 clinical auto-hooks, callback dispatcher)
     - `server/src/modules/abdm/m3/` (M3 HIU config, validation, gateway service, consent service, Wei25519 Fidelius crypto service, data-flow/completion/viewer service, callback/push service, controller & routes)
   - `server/server.js` runs `abdm.config.validateSecurityStartup()` **before** binding ports (fail-closing production misconfigurations) and launches background workers post-DB connect (`startInboxWorker`, `startM3RecoveryWorker`, `startM3RetentionPurgeWorker`).
3. **Database & Multi-Tenant Architecture (`server/src/db/`):**
   - **Hybrid Master + Per-Tenant DB Model:** Tenant clinical operational collections live in dedicated databases (`hms_hospital_<id>`, managed by `tenantDb.js` with `autoIndex: false`), whereas Master DB holds `Hospital`, `User`, `ClinicPatient`, `PatientAuth`, and **all ABDM M1, M2, and M3 collections** (`tenantModels.js` exposes Master ABDM models alongside tenant models).
   - Every ABDM document is strictly keyed by `hospitalId` (`ObjectId`, required on M2/M3 and ABHA models), derived **server-side exclusively from the verified JWT** (`req.user.hospitalId`). For Patient Portal flows, `PatientAuth.linkedPatientProfileId` enforces self-only access (`User` or `ClinicPatient`). For M2 clinical source lookup, `Admission` queries tenant DB first (`hms_hospital_<id>`) with Master fallback, while OPD/Lab/Pharmacy/Clinic records resolve cleanly across both hospital (`User`) and simple clinic (`ClinicPatient`) schemas.
4. **ABDM Gateway, HIP/HIU Separation & Webhook Architecture:**
   - Outbound Gateway requests route through `abdm.client.js` (M1 & M3) and `hipGateway.adapter.js` (M2), injecting mandatory headers (`Authorization`, `REQUEST-ID` UUID v4, `TIMESTAMP` UTC ISO-8601, `X-CM-ID`, and `X-HIP-ID` / `X-HIU-ID` as required — intentionally omitting `X-HIP-ID` on `sms/notify2` per HIE-CM v3 spec).
   - Inbound webhooks bypass `generalLimiter` and `tenantResolver` in `server/src/app.js` and hit `/v3/...`, `/api/hiecm/...`, etc. (`ABDM_CALLBACK_PATH`), protected by `abdmCallbackLimiter`, `verifyAbdmCallback` (RS/ES/PS JWT + JWKS/PEM + `+/-15m` replay check), and `AbdmInbox` idempotent queue (`200` sync for `/patient/share`, `202` for Gateway callbacks). Peer HIP encrypted pushes arrive directly at configurable `ABDM_M3_DATA_PUSH_PATH` (default `/api/abdm/m3/data-push`, 15 MiB JSON limit) under fail-closed peer JWT authentication.

### 3.2 Mermaid Architecture Diagrams

#### Diagram 1 — Medical365 Multi-Tenant, Portal & Database Topology

```mermaid
flowchart TB
    subgraph Clients["Frontend React + Vite (client/src)"]
        StaffUI["Staff Portals: Doctor / Reception / Hospital & Clinic Admin\n(apiClient -> localStorage.token)"]
        PatientUI["Patient Portal: PatientDashboard / Medical Records\n(patientApiClient -> localStorage.patientToken)"]
        FhirUI["Clinical FHIR R4 Viewer & Consent UI\n(AbdmHiuDashboard + AbdmHiuFhirViewer)"]
    end

    subgraph ExpressEdge["Express Middleware Edge (server/src/app.js)"]
        PubCallbacks["Public ABDM Webhooks (ABDM_CALLBACK_PATH)\nverifyAbdmCallback + AbdmInbox"]
        PeerPush["Public Peer HIP Data Push (/api/abdm/m3/data-push)\nverifyM3DataPush + 15 MiB Parser"]
        AuthApi["Authenticated API Routes (/api/abdm/*)\nverifyToken + tenantResolver + RBAC"]
    end

    subgraph Services["Backend ABDM Modules"]
        M1Svc["M1 Module: abha.service, abdm.bridge, scanShare"]
        M2Svc["M2 HIP Module: hipLinking, hipDiscovery, hipConsent, hipDataFlow, 10 AutoHooks"]
        M3Svc["M3 HIU Module: m3.consent, m3.dataflow, m3.crypto (Wei25519), m3.callback"]
    end

    subgraph Storage["MongoDB Topology"]
        MasterDB[("Master MongoDB\nHospital, User, ClinicPatient, PatientAuth,\nAbdm*, Hip*, AbdmM3*, AbdmWorkerLock")]
        TenantDB[("Tenant DBs (hms_hospital_<id>)\nAdmissions, IPD Clinical, Encounters")]
        Redis[("Optional Redis Cluster\nabdm.redisStore.js (Rate Limits + JTI + Worker Locks)")]
    end

    Gateway(("ABDM Gateway\nhttps://dev.abdm.gov.in/api/hiecm\n& abhasbx.abdm.gov.in"))
    PeerHIP(("External HIP Peer\nDirect Push Client"))

    StaffUI --> AuthApi
    PatientUI --> AuthApi
    StaffUI --> FhirUI
    Gateway -->|Signed JWT Callbacks| PubCallbacks
    PeerHIP -->|Peer Bearer JWT + Wei25519 Encrypted FHIR| PeerPush

    AuthApi --> M1Svc & M2Svc & M3Svc
    PubCallbacks --> M1Svc & M2Svc & M3Svc
    PeerPush --> M3Svc

    M1Svc <--> MasterDB
    M2Svc <--> MasterDB
    M2Svc <--> TenantDB
    M3Svc <--> MasterDB
    AuthApi -.->|Multi-Instance Shared Store| Redis
    M3Svc -.->|JTI Replay / Locks| Redis
    M1Svc & M2Svc & M3Svc -->|OAuth2 Bearer + REQUEST-ID + TIMESTAMP| Gateway
```

#### Diagram 2 — 3-Tier Callback Routing & Asynchronous Inbox Architecture

```mermaid
flowchart LR
    Inbound["POST Bridge Webhook\n(ABDM_CALLBACK_PATH)"] --> Limiter["abdmCallbackLimiter\n(600 req/min)"]
    Limiter --> Verifier["verifyAbdmCallback\n1. X-CM-ID exact match\n2. jose JWKS/PEM RS/ES/PS JWT\n3. TIMESTAMP +/- 15 min\n4. Body schema check"]
    Verifier -->|Fail| Reject["HTTP 400 / 401 / 503"]
    Verifier -->|Pass| Enqueue["Persist AbdmInbox\nUnique Key: requestId + path"]
    Enqueue -->|Duplicate 11000| AckDup["HTTP 200 / 202 ACK (duplicate: true)"]
    Enqueue -->|Saved| AckSync["HTTP 200 (Scan & Share)\nor HTTP 202 (All Other Callbacks)"]
    Enqueue -.->|Async 30s Worker + Crash Recovery| Proc["abdm.inbox.processor.js\nClaim PROCESSING lock"]

    Proc --> T1{"Tier 1: M3 HIU_ROUTES?\n(hiu/notify, on-init, on-status, on-fetch, hiu/on-request)"}
    T1 -->|Yes| M3CB["m3.callback.service.js\nTenant Check via Persisted M3 Txn"]
    T1 -->|No| T2{"Tier 2: M2 isM2HipCallbackPath?\n(9 HIP routes incl. sms/on-notify, request/hip/notify)"}
    T2 -->|Yes| M2CB["hipCallback.dispatcher.js\n3-Tier HipId/RequestId Resolution"]
    T2 -->|No| T3{"Tier 3: Legacy M1 ROUTES?\n(/patient/share, /abha/deactivate)"}
    T3 -->|Yes| M1CB["hip.service.js\nScan & Share / M1+M2 Deactivate Cascade"]
    T3 -->|No| Unhandled["Mark UNHANDLED / Failed per policy"]
```

#### Diagram 3 — M2 HIP ↔ M3 HIU Fidelius End-to-End Cryptographic Security Flow

```mermaid
sequenceDiagram
    autonumber
    participant HIU as Medical365 M3 HIU (or External HIU)
    participant GW as ABDM Gateway (Sandbox)
    participant HIP as Medical365 M2 HIP (or External HIP)

    HIU->>HIU: Generate Ephemeral Wei25519 Keypair (309B SPKI) & 32B Nonce\nVault Private Key + Nonce in AES-256-GCM (select:false)
    HIU->>GW: POST /data-flow/v3/health-information/request (X-HIU-ID + keyMaterial + dataPushUrl)
    GW-->>HIU: HTTP 202 Accepted
    GW->>HIP: Signed Callback: /data-flow/v3/health-information/request (X-HIP-ID)
    HIP-->>GW: HTTP 202 ACK -> Inbox Processes & Validates Consent DateRange/HI Types/CareContexts
    HIP->>GW: POST /data-flow/v3/health-information/hip/on-request (sessionStatus: ACKNOWLEDGED)
    HIP->>HIP: Build NRCeS FHIR R4 Bundle + MD5(rawUTF8)\nGenerate Sender Wei25519 Keypair + Nonce\nECDH(d_hip, Q_hiu) + HKDF-SHA256(xorNonce[0..20]) + AES-256-GCM(xorNonce[20..32])
    HIP->>HIU: POST dataPushUrl (Bearer Peer-JWT, UUID REQUEST-ID, TIMESTAMP, NO X-CM-ID/X-HIP-ID)
    HIU->>HIU: Verify Peer JWT (JWKS/PEM, iss, aud, allowedClients) + Replay + Consent Usability\nDecrypt Page -> Verify GCM Tag + Fatal UTF-8 + Timing-Safe MD5 -> Vault Boundary v1
    HIU-->>HIP: HTTP 202 Accepted (never marks COMPLETED during push)
    HIP->>GW: POST /data-flow/v3/health-information/notify (sessionStatus: TRANSFERRED)
    HIU->>HIU: Authorize HIU Clinician/Self-Patient -> Validate FHIR R4 -> Atomic Completion Lease
    HIU->>GW: POST /data-flow/v3/health-information/notify (sessionStatus: RECEIVED, statusResponses)
    HIU->>HIU: Re-verify Consent Post-RTT -> Commit COMPLETED & Encrypted AbdmM3RetrievedRecord
```

---

## 4. ABDM Milestone 1 — M1 Functional Testing

### 4.1 Scope & Feature Summary
Medical365 M1 supports `PRIVATE` healthcare entities across hospitals (`User`) and clinics (`ClinicPatient`), implementing:
- **Consent v1.4 Enforcement (`AbdmConsentAgreement`):** Append-only, immutable declarations in **12 languages** (`en, hi, bn, ta, te, mr, gu, kn, ml, pa, or, as` in `abdm.consentTranslations.js`), with `"government"` language stripped for `PRIVATE` entity rules and non-Aadhaar checkbox blocking Aadhaar OTP creation.
- **ABHA Creation & Verification Workflows:** Creation by Aadhaar OTP (`/create/*`, optional secondary mobile/email, ABHA suggestions, custom address creation), Login by 14-digit ABHA Number (`/link/*`), Login by ABHA Address via dynamic PHR `authMethods` (`/address/*`), Forgotten ABHA discovery & selection via Mobile (`/find-mobile/*`), Aadhaar Login with `404 ABDM-1114` seamless Create fallback (`/aadhaar-login/*`), and Pre-Registration flows (`/pre-reg/*`) wired non-blocking into Reception, Clinic, and Lab Reception patient intake routes (`finalizePreRegAbhaLink`).
- **ABHA Profile, Address, Card, QR & Linking:** Token vaulting (15-day `AbdmPatientTokenVault` AES-256-GCM `v2` + auto X-token refresh via `R-token`), strict 1:1 ABHA-to-Patient mapping per tenant (`abdmMappingGuard` + manual review queue `/reviews`), Scan & Share counter QR generation & live Socket.IO walk-in queue (`/api/abdm/scan-share/*`), inbound `/patient/share` synchronous HTTP `200` ACK + `/on-share` reply, and Patient Portal self-only ABHA view via `patientApiClient`.
- **Legacy vs M2 Care-Context Creation/Linking:** Legacy `hip.service.js` retains **only** `/patient/share` and `/abha/deactivate` (cascading cleanup across M1 and M2); all active M1/M2 care-context creation, link tokens, and notifications run through `/api/abdm/hip/*` (Milestone 2).

### 4.2 Feature-by-Feature Functional Test Results

| Test Case ID | Feature Area | Functional Description | Preconditions | Test Steps | Expected Result | Actual Result | Evidence Reference | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CRT_ABHA_104` | Aadhaar Input Validation & Masking | Reject invalid Aadhaar before calling Gateway & mask UI input | User on Pre-Reg or Patient Profile ABHA modal | 1. Enter `<12` digits or non-numeric text.<br>2. Inspect inline message & network panel. | Displays `"Aadhaar Number is not valid"` with **0** ABDM outbound calls; masks stored digits. | Local UI & backend enforce `"Aadhaar Number is not valid"`; zero network calls on invalid input. | `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`; `screenshots/phase5-ui/04_profile_crt_104_invalid_aadhaar.png`; `abdmValidation.js` | `PASS (LOCAL UI + UNIT)` *(Live Aadhaar OTP blocked until human test)* |
| `CRT_ABHA_102`, `CRT_ABHA_103` | ABHA Consent v1.4 (`PRIVATE`) | Multilingual T&Cs, 5 declarations, worker/beneficiary confirmation & immutable DB save | Authenticated staff/patient; `Consent v1.4` modal open | 1. Switch language (`en`/`hi`).<br>2. Check mandatory declarations (leave alt-doc unchecked).<br>3. Submit `POST /api/abdm/abha/consent`. | Records immutable `AbdmConsentAgreement` row; blocks `400` if checkbox #2 checked for Aadhaar OTP. | **10** consent rows verified in isolated MongoDB (`8` new); `en` & `hi` templates verified UI-side; **12** language templates unit-tested in P2. | `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`; `screenshots/phase5-ui/06_profile_crt_103_hindi_consent.png`; `test_abdm_phase2_p2.js` (`P2-2B`) | `PARTIAL (UI CONSENT + P2 UNIT PASS; LIVE OTP BLOCKED)` |
| `CRT_ABHA_101`, `105–109` | ABHA Creation via Aadhaar OTP | Send Aadhaar OTP, enforce 60s/2-resend cap, verify `enrol/byAadhaar`, secondary mobile OTP | Consent v1.4 recorded; valid Aadhaar & human OTP required for live Gateway | 1. `POST /create/start` -> inspect txn & masked mobile.<br>2. Test cooldown & 3rd resend.<br>3. `POST /create/verify` + secondary mobile if mismatched. | 60s timer, max 2 resends -> 30m lock (`429`), retains `txnId` on wrong OTP (`422`), vaults `X/R` tokens on `200`. | Local UI guarded cleanly (`503 LOCAL_ABDM_OUTBOUND_BLOCKED`); concurrency/lockout/vault ordering verified in M1 Phase 2.1/2.2/P2 suites. Live OTP execution **not yet run**. | `server/test/test_abdm_m1_phase2_1.js`; `test_abdm_m1_phase2_2.js`; `screenshots/phase5-ui/08_profile_crt_102_recorded_and_503_guard.png` | `BLOCKED (AWAITING LIVE SANDBOX HUMAN OTP)` / `UNIT TESTED` |
| `CRT_ABHA_112`, `113`, `114`, `116` | ABHA Suggestions, Address, Card, QR & Returning Match | Fetch suggestions, validate 8–18 char address rule, display/download card PNG/QR, match returning patient | Verified ABHA session (`X-token`) & patient profile | 1. `GET /create/suggestions/:patientId`.<br>2. Validate live checklist & `POST /create/abha-address`.<br>3. `GET /card/:patientId` & `/qr/:patientId`. | Checklist matches NHA rules; handles `409` duplicate address; downloads PNG card; returning patient matches 1:1. | Client/server validation, `409` duplicate recovery, X-token auto-refresh via 15-day R-token (`P2-2A`), and Card/QR streaming (`P2` & Phase 2.2) pass offline. Live Sandbox run pending. | `client/src/utils/abdmValidation.js`; `server/test/test_abdm_phase2_p2.js`; `test_abdm_m1_phase2_2.js` | `PARTIAL (UNIT TESTED; LIVE SANDBOX PENDING)` |
| `VRFY_ABHA_101`, `201`, `102`, `202` | ABHA Verification (Number & Address) | Verify via 14-digit ABHA Number or PHR dynamic `authMethods`, auto-fill read-only demographics, update mobile | Consent v1.4 recorded; Gateway + human OTP | 1. Submit `14`-digit `/link/start` (`AADHAAR_OTP`/`MOBILE_OTP`) or `/address/search` -> `/address/start`.<br>2. Verify & inspect auto-fill lock. | `mobile-verify` scope sent correctly; PHR `search` filters `authMethods`; demographics locked (`firstName`/`dob`/`gender`) post-verify. | Offline suites & Phase 7A field locking verified; live OTP verification blocked until supervised Sandbox run. | `abdm-ft/ABDM_M1_PHASE7A_REMEDIATION_REPORT.md`; `screenshots/phase5-ui/09_profile_vrfy_101_201_guarded.png`, `10_profile_vrfy_102_202_guarded.png` | `BLOCKED (LIVE HUMAN OTP)` / `UNIT TESTED` |
| `VRFY_ABHA_301..308` | Forgotten ABHA Discovery via Mobile | Validate 10-digit mobile (`"Please enter a valid mobile number."`), list index accounts, select & handle collision | Staff user; valid 10-digit mobile for live `search` | 1. Test blank/invalid mobile (`VRFY_ABHA_301`).<br>2. Valid mobile -> `/find-mobile/search` -> `/start` (`index`) -> `/verify`. | Invalid mobile blocked pre-call (`VRFY_ABHA_301`); empty search prompts Create CTA (`VRFY_ABHA_303`); DB collision opens side-by-side comparison (`VRFY_ABHA_308`). | `VRFY_ABHA_301` passed in live browser UI & backend; `302–308` logic/UI guarded & unit tested offline; live Sandbox OTP pending. | `screenshots/phase5-ui/11_profile_vrfy_301_invalid.png`, `12_profile_vrfy_302_guarded.png`; `test_abdm_m1_phase7b.js` | `VRFY_ABHA_301: PASS (UI)` / `302..308: BLOCKED (LIVE OTP)` |
| `VRFY_ABHA_401..405` | Aadhaar Login & `ABDM-1114` Create Fallback | Aadhaar OTP login retaining Aadhaar seamlessly if `404 ABDM-1114` (no ABHA exists) | Aadhaar number + human OTP for live `login/verify` | 1. Enter invalid Aadhaar (`VRFY_ABHA_401`).<br>2. Valid Aadhaar -> `/aadhaar-login/start` -> `/verify`. | Pre-call rejects invalid Aadhaar; `ABDM-1114` offers Create ABHA preserving Aadhaar; 60s/2-resend rule applied. | UI validation & outbound guard verified (`screenshots/phase5-ui/13_profile_vrfy_401_invalid.png`, `14_profile_vrfy_401_guarded.png`); `ABDM-1114` transition unit tested. | `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`; `screenshots/phase5-ui/15–17`; `test_abdm_m1_phase2_2.js` | `BLOCKED (LIVE HUMAN OTP)` / `UNIT TESTED` |
| `TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER` & Pre-Reg | 1:1 Patient-ABHA Tagging & Intake Hooks | Lookup existing `User`/`ClinicPatient` before registration; enforce partial unique indexes; wire Pre-Reg in Reception, Clinic & Lab | Pre-Reg session verified or ABHA link request; valid tenant staff role | 1. Finalize Pre-Reg on Reception/Clinic/Lab patient registration (`finalizePreRegAbhaLink`).<br>2. Attempt linking same ABHA to second patient in same hospital. | 1st links or updates cleanly (attaching consent `patientId`); 2nd blocks `409` / triggers `AbdmReviewAudit` manual review (`P2-1` prevents orphaned `PROCESSING`). | Partial unique indexes + pre-hooks + Lab Reception P2-1 wiring (`P2-1A/B/C`) pass in offline tests; live Atlas `--apply` index migration pending (`dry-run` ready). | `server/test/test_abdm_phase2_p2.js`; `server/test/test_abdm_m1_phase2_1.js`; `server/scripts/migrate-abdm-unique-indexes.js` | `UNIT TESTED (OFFLINE PASS)` — Atlas `--apply` pending |
| `SHARE_PATIENT_PROFILE_701..702` | Scan & Share Counter QR & Queue | Generate HIP counter QR, process inbound `/patient/share` (`200`), reuse/dedup queue, emit Socket.IO & `/on-share` (`202`) | Active facility `hipId`; public HTTPS bridge & PHR mobile scan for live | 1. `GET /api/abdm/scan-share/status?counterId=OPD-COUNTER-1`.<br>2. Inbound `POST /api/v3/hip/patient/share`.<br>3. Check `AbdmScanShareQueue` & `/on-share`. | Returns QR DataURL (`phrsbx.abdm.gov.in`); HTTP `200` ACK; deduplicates repeat active counter scans (`702`); isolates tenants. | Counter UI, QR image, queue accept/reject, HTTP `200` ACK, `701/702` queue reuse & `hip.service.js` handler verified offline; live PHR scan requires human mobile run + Bridge URL verification. | `screenshots/phase5-ui/18_scanshare_counter_ui.png`; `screenshots/SHARE_PATIENT_PROFILE_701/01-counter-qr-status.png`; `test_abdm_m1_phase4.js` | `PARTIAL (UI QR + OFFLINE PIPELINE PASS; LIVE PHR SCAN BLOCKED)` |
| `M1-PAT-PORTAL` & `M1-CB` | Patient Portal ABHA & Callback Handling | Patient self-only view in `PatientDashboard`; mandatory JWKS/JWT callback verification & `AbdmInbox` recovery | Patient logged into `/patient/dashboard` (`patientToken`); JWKS/PEM for live Gateway callbacks | 1. Patient opens ABHA section (`authScope: 'patient'`).<br>2. Staff-only pre-reg widget hidden.<br>3. Unsigned callback hits Bridge. | Patient sees self ABHA status/card/QR only (zero facility search routes `403`); unsigned callbacks rejected (`401`/`503`). | Verified P0 patient restriction, `patientApiClient` token separation, and P1 callback JWT alg/iss/aud/inbox recovery in offline suites. | `server/test/test_abdm_m1_phase7b.js`; `server/test/test_abdm_phase2_p2.js`; `postman/Medical365_ABDM_M1_Phase1A.postman_collection.json` | `UNIT TESTED (OFFLINE PASS)` |

---

## 5. ABDM Milestone 2 — M2 HIP Functional Testing

### 5.1 Facility Context & Implementation Architecture
- **Primary Sandbox Facility:** **Pacific Hospital** (`HIP ID: IN0810041464`, BTH Jaipur, Jaipur, Rajasthan 302017; Software Bridge: `https://api.medical365.in`).
- **Architectural Boundary:** All M2 logic resides in `server/src/modules/abdmHip/` (routes mounted at `/api/abdm/hip`) and Master-DB models under `server/src/models/abdmHip/` (`HipCareContext`, `HipConsentArtefact`, `HipDataTransferJob`, `HipDiscoverySession`, `HipLinkToken`, `HipSmsNotification`). M2 deliberately avoids mutating legacy M1 `hip.service.js`, except both perform coordinated deactivation cleanup when ABHA is unlinked/deactivated.
- **Clinical Auto-Hooks (`hipAutoHook.service.js`):** Ten fail-safe clinical hooks across Clinic reports/appointments (`clinic.routes.js`), HMS outpatient diagnosis (`clinical.routes.js`), Doctor prescriptions/OPD (`doctor.routes.js`, `doctorOpd.service.js`), IPD finalized discharge summaries (`ipdClinical.routes.js`), and Lab/Document releases (`labReport.routes.js`, `report.routes.js`) automatically create care contexts and submit `POST /hip/v3/link/carecontext` whenever an active verified ABHA and usable `HipLinkToken` exist.

### 5.2 Separation of Evidence Channels (Critical Distinction)
To ensure government submission transparency, Milestone 2 testing evidence is explicitly segregated across three channels:

1. **Channel A — Direct External Sandbox / Postman Probes (External Tools):**
   - `POST https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions` — Observed `HTTP 200 OK` (Gateway access token issued).
   - `GET /gateway/v3/bridge-services` — Returned Pacific Hospital facility entry with HIP ID **`IN0810041464`**.
   - Direct Postman call to Sandbox `/hip/v3/link/patient/links/sms/notify2` — Tester reported SMS arrival, **but no archived Postman collection export, request/response JSON, HTTP status, `REQUEST-ID`, or `/patients/sms/on-notify` callback log exists in this repository (`NOT VERIFIED` in repo artifacts)**.
2. **Channel B — Medical365 Application UI Live / Staging Checks (Observed Failure / Mock Behavior):**
   - Triggering SMS Deep-Link from the HMS UI (`HipSmsDeepLinkModal.jsx` -> `POST /api/abdm/hip/patients/:patientId/sms-notify`) displayed **`Acknowledged (Local Mock Mode)`** and **`SMS deep-link queued (Local Mock Mode)`**, while Chrome DevTools recorded **`HTTP 409 Conflict`**.
   - **Code-Verified Mechanisms (`hipGateway.adapter.js:142-149`, `hipLinking.service.js:895-1051`, `abdmHip.controller.js:46`):**
     - `ABDM_MOCK_LINK_TOKEN=true` in non-production environments bypasses ABDM Gateway, immediately writes `HipSmsNotification` as `ACKNOWLEDGED`, and returns HTTP `200 { mocked: true, message: "SMS deep-link queued (Local Mock Mode)" }`, which `HipSmsDeepLinkModal.jsx` renders verbatim.
     - HTTP `409 Conflict` occurs deterministically under **three** conditions: (a) missing/disabled facility `hospital.abdm.enabled`/`hipId` (`409 ABDM_NOT_ENABLED`), (b) concurrent double submission caught by `inFlightSmsKeys` (`409 SMS_NOTIFY_DUPLICATE`), or (c) retry within `30,000 ms` of a `REQUESTED` `HipSmsNotification` row whose `/patients/sms/on-notify` callback has not arrived (`409 SMS_NOTIFY_DUPLICATE`). Furthermore, upstream Gateway `ABDM-9999` / `ABDM-1024` maps to HTTP `502 Bad Gateway`.
   - **Classification:** **`FAIL / NOT VERIFIED`** as a real ABDM Gateway SMS transaction.
3. **Channel C — Offline Automated M2 Regression Suites (`server/tests/abdmHip/`, `NODE_ENV=test`):**
   - All **7** M2 offline suites (**57 tests total**) execute against local Express/Mongoose mocks & localhost HTTP pipelines with `ABDM_BLOCK_OUTBOUND=true`.

### 5.3 M2 Feature Coverage Matrix

| Feature Area | Implemented Components | Offline Automated Evidence | Live Sandbox / UI Status |
| :--- | :--- | :--- | :--- |
| **HIP Facility Config & Bridge Linkage** | `GET /api/abdm/bridge/{config,readiness,probe,verify,hospital}`, `PATCH /url`, `PUT /hospitals/:hospitalId/hip` | `test_abdm_admin_endpoints.js`, `phase1.foundation.test.js` (`5/5 PASS`) | Sandbox Bridge Services reportedly returns Pacific Hospital (`IN0810041464`); historical Dec 3 run showed `webhook.site` (`services: []`) before update; Pacific demo user blocked (`isPacificDemo`) |
| **HIP ID Resolution & Patient Correlation** | `hipPatientResolver.service.js` (`User` + `ClinicPatient`, tenant `Admission` lookup), `abdm.inbox.processor.js` 3-tier resolution (`HipLinkToken`, `HipCareContext`, `HipSmsNotification`, `HipDiscoverySession`, `HipConsentArtefact`) | `phase1.foundation.test.js`, `phase4b.wiring.test.js` (`7/7 PASS`) | `IN0810041464` not yet confirmed saved on Hospital record in archived repo DB dump |
| **Link Token Lifecycle** | `POST /link-token/generate` (`/v3/token/generate-token`), `GET /link-token/status`, `HipLinkToken` 180d AES-256-GCM `v2` + SHA-256 hash | `phase1`, `phase2`, `phase5.contractRegressions.test.js` (`21/21 PASS`) | Live callback `/hip/v3/links/link/token` or `/token/on-generate-token` **not yet archived** |
| **SMS Deep-Link Notification (`sms/notify2`)** | `POST /patients/:id/sms-notify` -> `/hip/v3/link/patient/links/sms/notify2` (`omitHipIdHeader: true`, strict `{ phoneNo, hip: { id, name } }`), 30s dedup + in-flight mutex | `phase2.linkingDiscovery.test.js` (`7/7 PASS`), `phase5` (`ABDM-9999`->502, `409` dedup, mock guard) | **Postman:** Reportedly succeeded (unarchived/`NOT VERIFIED`); **HMS UI:** **`FAIL / NOT VERIFIED`** (`Local Mock Mode` + DevTools `409`) |
| **Care Context Creation & Linking (HIP & Auto-Hook)** | Manual picker `POST /care-contexts`, `POST /care-contexts/link` (`/hip/v3/link/carecontext`), `POST /notify` (`/hip/v3/link/context/notify`), 10 clinical auto-hooks | `phase2`, `phase4.autoHookAndCallbackRegex.test.js` (`6/6 PASS`), `phase5` | Offline pass only; live end-to-end auto-hook -> Gateway ACK pending |
| **User-Initiated Patient Discovery & Linking** | Callbacks `discover`, `link/init`, `link/confirm`; 10m OTP, 5 attempts / 15m lock, `HipDiscoverySession` 24h TTL | `phase2.linkingDiscovery.test.js`, `stage2.httpPipelineE2e.test.js` (`4/4 PASS`) | Live PHR app discovery pending (`AS-1310` PHR user login failure open) |
| **Consent Artefact & HI Request Handling** | Callbacks `request/hip/notify`, `health-information/request`, `on-request`, strict `dateRange`/expiry/empty-`careContexts` rejection, retry endpoint | `phase3.consentFhirDataFlow.test.js` (`7/7 PASS`), `phase5` | Offline pass only; live HIU-to-HIP push pending M3-H |
| **FHIR R4 Bundle Generation** | `hipFhirBuilder.service.js` across 8 HI types (`OPConsultation`, `Prescription`, `DiagnosticReport`, `DischargeSummary`, `ImmunizationRecord`, `WellnessRecord`, `HealthDocumentRecord`, `Invoice`) & 9 clinical models | `phase3`, `GET /patients/:id/fhir-preview/:ref` | Structural NRCeS profiles & SNOMED/LOINC checked in unit suite; external NHA FHIR validator run not archived |
| **Fidelius Encryption & Direct Data Push** | `hipCrypto.service.js` (`Wei25519` ECDH, HKDF-SHA256, AES-256-GCM, raw UTF-8 MD5); `hipDataFlow.service.js` (0-indexed `pageNumber`, HTTPS:443 SSRF guard, strips `X-CM-ID`/`X-HIP-ID`) | `phase3` (M2↔M3 crypto + `fidelius-cli` vector), `stage2.httpPipelineE2e.test.js` | Offline & loopback HTTP pipeline verified; external Sandbox HIU interop pending |

---

## 6. ABDM Milestone 3 — M3 HIU Functional Testing

### 6.1 Implementation Architecture & Verification Boundaries
Medical365 M3 implements a multi-tenant HIU subsystem under `/api/abdm/m3` (`server/src/modules/abdm/m3/`), governed by independent Phase M3-D/E and M3-F Round 2 read-only security audits (both **`APPROVED`** for next phase) and Phase M3-G (`APPROVED WITH CONDITIONS` -> 3 `LOW` findings remediated in `M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md` pending final independent re-audit + Phase 2 P2 cluster/quota/recovery enhancements).

### 6.2 Strict Verification Classification Table

| M3 Capability Area | Actual Medical365 Implementation (`server/src/modules/abdm/m3/`, `client/src/`) | Implemented & Locally Tested | Sandbox Tested | Interoperability Tested (External Peer) | Pending External Peer / Swagger Confirmation | Not Yet Verified |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **HIU Configuration & Feature Gating** | `m3.config.js`: `ABDM_M3_ENABLED` fail-closed outside test, `resolveHiuId`, `GET /readiness`, SSRF-safe `dataPushUrl`, route-collision check | **Yes** (`M3-B/C`, `M3F-25`, `M3G-P1`) | **No** | **No** | Live Pacific Hospital `abdm.hiuId` provisioning | Prod/Staging boot with real Sandbox keys & MongoDB |
| **Consent Request Creation & Status Sync** | `POST /consents` (persist-first `INITIATED`, HL7 ActReason, `REGNO`/`NMC`, masked ABHA), `POST /consents/:id/sync`, `/consent/v3/request/{init,status}` | **Yes** (`M3-D`, `M3C-GW-01`, `M3G`) | **No** | **No** | Swagger check: `requester.identifier.type` (`REGNO` vs `NMC`), `purpose.refUri` | Live CM routing & Gateway `on-init`/`on-status` timing |
| **Consent Notification, Artefact Fetch & Monotonic Lifecycle** | `onConsentHiuNotify` + auto `/hiu/on-notify`, `POST /artefacts/:id/fetch`, atomic transitions (`GRANTED` cannot overrule `REVOKED`/`EXPIRED`/`DENIED`), race barriers | **Yes** (`M3-D` concurrency probes) | **No** | **No** | Cryptographic verify of Gateway `consent.signature` (`signatureVerificationStatus: 'UNVERIFIED_PENDING_SANDBOX_LOCK'`) | Live CM artefact signature format & JWKS key |
| **Health Information Request & Quota Control** | `POST /health-info/request` (rejects client `keyMaterial`, checks purpose/hiTypes/dates/`VIEW\|STORE`/empty `careContexts`, atomic `withHiQuotaLock` + P2 rollback on pre-GW failure) | **Yes** (`M3-D`, `M3-F`, `P2-3B`) | **No** | **No** | Live HIP care-context catalogue response compatibility | Live Gateway `/data-flow/v3/health-information/request` RTT |
| **Peer HIP Direct Data Push Intake & Auth** | `POST /api/abdm/m3/data-push` (`verifyM3DataPush`: dedicated JWKS/PEM JWT verify, `iss`/`aud`/`allowedClients`, optional Redis JTI replay, UUID `REQUEST-ID`, +/-15m `TIMESTAMP`, idempotency) | **Yes** (`M3-C`, `M3-E`, `P2-3A`) | **No** | **No** | Peer HIP Bearer token format (`jti` single-use vs reused session JWT, actual peer JWKS URL & claims) | Live cross-organization HIP push to `https://api.medical365.in/api/abdm/m3/data-push` |
| **ECDH / Fidelius Crypto (`Wei25519`)** | `m3.crypto.service.js`: Jacobian short-Weierstrass Curve25519, 309B SPKI DER, subgroup check, HKDF-SHA256, AES-256-GCM, fatal UTF-8, MD5 checksum, buffer zeroing | **Yes** (`M3E-VEC-01` byte-for-byte + `M2↔M3`) | **No** | **Offline Mock Only** | Cross-vendor heterogeneous Java `fidelius-cli` push test in Sandbox | Live external Java HIP payload decryption |
| **FHIR R4 Validation & Retrieved Storage** | `validateAndSummarizeFhirBundle` (`document` w/ `Composition`, allow-listed `collection`/`searchset`), encrypted `AbdmM3RetrievedRecord` + `select:false` | **Yes** (`M3-F` `25/25`, `M3G` composition-less checks) | **No** | **No** | Clinical bundle diversity from third-party HIPs | Live third-party HIP FHIR bundle variance |
| **Receipt Notification, Atomic Completion & Recovery** | `POST /health-info/requests/:txnId/complete`, lease lock, `POST /health-information/notify`, post-RTT revocation guard, 60s crash-recovery worker | **Yes** (`M3-F` atomic & crash probes, `P2-3C`) | **No** | **No** | Swagger check: `statusResponses` vs `careContextStatus`, `hiStatus` `VALID` vs `OK` | Live CM receipt acceptance callback/status |
| **Clinical Health Record Viewer, Retention & Purge** | `AbdmHiuDashboard.jsx`, `AbdmHiuFhirViewer.jsx`, `m3FhirViewer.js`, XSS text stripping, deep secret scrubbing, `VIEW` vs `DOWNLOAD`, TTL indexes & 5m purge worker | **Yes** (`M3-G` `21/21`, Vite build `1407` modules) | **No** | **No** | Independent re-audit sign-off on `LOW-M3G-01..03` remediation; Playwright live E2E | Live MongoDB Atlas replica-set TTL & partial-unique index execution (`M3-H`) |
| **Audit Logging & Expiration/Revocation** | Immutable `AbdmM3AuditEvent` (blocks updates/deletes `403`, scrubs PEM/JWT/ABHA/Aadhaar/mobile & depth>=4), cascading key vault & record purge on revoke/expire | **Yes** (`M3-B..F`, `MED-M3F-02`) | **No** | **No** | Live operational log monitoring verification | Production PM2 + MongoDB Atlas sustained soak test |

> **Explicit Interoperability Statement:** Medical365 HMS **does NOT claim** live ABDM Sandbox certification, production approval, or live end-to-end M3 interoperability based on offline automated tests. Full Sandbox certification and heterogeneous HIP-to-HIU interoperability remain scheduled for **Phase M3-H**.

---

## 7. Abbreviations

| Abbreviation | Full Term |
| :--- | :--- |
| **ABDM** | Ayushman Bharat Digital Mission |
| **ABHA** | Ayushman Bharat Health Account |
| **AAD** | Additional Authenticated Data (GCM mode) |
| **AEAD** | Authenticated Encryption with Associated Data |
| **CM** | Consent Manager |
| **CSRNG** | Cryptographically Secure Random Number Generator |
| **DER** | Distinguished Encoding Rules (ASN.1 binary key encoding) |
| **ECDH** | Elliptic Curve Diffie-Hellman |
| **FHIR** | Fast Healthcare Interoperability Resources (HL7 R4) |
| **GCM** | Galois/Counter Mode (AES-256-GCM) |
| **HFR** | Health Facility Registry |
| **HI** | Health Information |
| **HIE-CM** | Health Information Exchange and Consent Manager |
| **HIP** | Health Information Provider |
| **HIU** | Health Information User |
| **HKDF** | HMAC-based Extract-and-Expand Key Derivation Function |
| **HMS** | Hospital Management System |
| **HPR** | Healthcare Professionals Registry |
| **IDOR** | Insecure Direct Object Reference |
| **JWKS** | JSON Web Key Set |
| **JWT** | JSON Web Token |
| **KYC** | Know Your Customer (UIDAI Aadhaar e-KYC) |
| **MD5** | Message-Digest Algorithm 5 |
| **MRN** | Medical Record Number |
| **NDHE** | National Digital Health Ecosystem |
| **NHA** | National Health Authority |
| **NMC** | National Medical Commission |
| **NRCeS** | National Resource Centre for EHR Standards |
| **OAEP** | Optimal Asymmetric Encryption Padding |
| **OID** | Object Identifier |
| **OTP** | One-Time Password |
| **PEM** | Privacy-Enhanced Mail (key encoding) |
| **PHI** | Protected Health Information |
| **PHR** | Personal Health Record |
| **PII** | Personally Identifiable Information |
| **RBAC** | Role-Based Access Control |
| **SPKI** | SubjectPublicKeyInfo |
| **SSRF** | Server-Side Request Forgery |
| **TTL** | Time-To-Live |
| **UHID** | Unique Health Identification Number |
| **UIDAI** | Unique Identification Authority of India |
| **UUID** | Universally Unique Identifier (RFC 4122) |
| **`Wei25519`** | Short-Weierstrass representation of Curve25519 used by Java BouncyCastle / ABDM Fidelius |

---

## 8. Glossary of ABDM Terms

| Term | Definition in Medical365 ABDM Context |
| :--- | :--- |
| **ABHA Number** | Unique 14-digit health identifier issued by NHA upon Aadhaar or alternate KYC authentication. Mapped strictly 1:1 per hospital/clinic tenant (`User` or `ClinicPatient`). |
| **ABHA Address** | Human-readable PHR handle (`<username>@sbx` in Sandbox or `<username>@abdm` in Production) adhering to 8–18 alphanumeric chars with at most one `.` and one `_` (never edge-positioned). |
| **Care Context** | A discrete clinical encounter or document reference (e.g., an OPD Visit, IPD Admission, Lab Report, or Pharmacy Order) registered with ABDM Gateway by an HIP so patients and HIUs can consent to its exchange. |
| **Consent Artefact** | Signed electronic consent object generated by the Consent Manager after patient approval, governing `purpose`, `hiTypes`, `dateRange`, `accessMode` (`VIEW`/`STORE`/`QUERY`/`STREAM`), `frequency`, and mandatory `dataEraseAt`. |
| **Data Push URL (`dataPushUrl`)** | HTTPS endpoint hosted by the HIU (`https://api.medical365.in/api/abdm/m3/data-push`) to receive encrypted paginated FHIR R4 payloads directly from an HIP. |
| **Fidelius Cryptography** | ABDM's official end-to-end health data encryption protocol (`mgrmtech/fidelius-cli`), combining short-Weierstrass Curve25519 (`Wei25519`) ECDH, dual-nonce XOR salt/IV slicing (`[0..20]` salt, `[20..32]` IV), HKDF-SHA256 (`info=""`), AES-256-GCM, and raw UTF-8 MD5 checksum. |
| **Link Token (`X-LINK-TOKEN`)** | Time-bound authorization token (up to 180 days in `HipLinkToken`) issued by ABDM Gateway (`/v3/token/generate-token`) authorizing HIP-initiated care-context linking for a verified patient. |
| **R-token / X-token** | Short-lived session access JWT (`X-token`) and long-lived refresh JWT (`R-token`, 15-day TTL vaulted in `AbdmPatientTokenVault`) issued upon patient ABHA authentication. |
| **Scan & Share** | Counter-based OPD express registration workflow where a patient scans a facility QR code (`share-profile?hip-id=...&counter-id=...`) via PHR app, pushing demographic profile webhooks (`HTTP 200` sync ACK) and receiving a counter token (`on-share`). |
| **Software Bridge (`ABDM_BRIDGE_URL`)** | Public HTTPS backend domain registered with ABDM Gateway (`https://api.medical365.in`) to receive asynchronous Gateway webhooks. |

---

## 9. References

1. **Repository Architecture, Regression & Audit Reports:**
   - `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md` (Root — Post-Phase 2 P2 24/24 regression matrix, Vite build `1,407` modules, ESLint `25` findings, legacy bundle integration `19/22`)
   - `ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md` (Historical baseline audit)
   - `ABDM_M2_HANDOFF_REPORT.md` (Master/Tenant DB split & deployment architecture)
   - `docs/ABDM_M1/{API-MAPPING.md, TEST-CASES.md, SECURITY-REVIEW.md, FINAL-VERIFICATION-REPORT.md, PHASE_2_1_CORRECTION_REPORT.md}`
   - `docs/ABDM_M3/{M3_API_MAPPING.md, M3_SECURITY_DESIGN.md, M3_TEST_REPORT.md, M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md}`
   - `abdm-ft/{ABDM_M1_UI_TEST_REPORT.md, ABDM_M1_CONSOLIDATED_REGRESSION_REPORT.md, ABDM_M1_PHASE7A_REMEDIATION_REPORT.md, ABDM_M1_PHASE7B_REGRESSION_REPORT.md, m1-20261203-1752.md, meta.json, results-ui.json}`
2. **Core Implementation & Test Files Inspected:**
   - Backend: `server/server.js`, `server/src/app.js`, `server/src/db/tenantModels.js`, `server/src/modules/abdm/*`, `server/src/modules/abdmHip/*`, `server/src/modules/abdm/m3/*`, `server/src/models/abdmHip/*`, `server/src/models/abdmM3*.model.js`, `server/src/middleware/rateLimiter.js`, `server/scripts/migrate-abdm-unique-indexes.js`
   - Frontend: `client/src/utils/{api.js, abdmApi.js, abdmAccess.js, abdmValidation.js, m3FhirViewer.js}`, `client/src/components/abdm/**`, `client/src/pages/{abdm/AbdmHiuPage.jsx, patient/PatientDashboard.jsx}`, `client/src/routes/Mainroutes.jsx`, `client/src/components/layouts/DashboardLayout.jsx`
   - Tests & Postman: `server/test/test_abdm_*.js*`, `server/tests/abdmHip/*.test.js`, `postman/Medical365_ABDM_M1_Phase1A.postman_collection.json`
3. **Verified Official External Specifications (referenced inside repository documentation & code):**
   - ABDM HIE-CM v3 Sandbox API Portal: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
   - Official Fidelius Reference Implementation: `mgrmtech/fidelius-cli` (BouncyCastle short-Weierstrass `Wei25519` reference vector `M3E-VEC-01`)
   - NRCeS FHIR R4 Profiles for ABDM: https://nrces.in/ndhm/fhir/r4
