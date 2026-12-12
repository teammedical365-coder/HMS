# Government Submission Cover Letter — ABDM Functional Testing Documentation

| Document Metadata | Value |
| :--- | :--- |
| **Document Version** | `1.0` |
| **Date** | `2026-12-10` |
| **Product** | Medical365 Hospital Management System (HMS) (`PRIVATE` Entity) |
| **Primary Sandbox Facility** | **Pacific Hospital** (HIP ID: `IN0810041464`, BTH Jaipur, Rajasthan 302017) |
| **Submission Stage** | Pre-Review Technical & Functional Testing Documentation Submission (`Sandbox`) |

---

## 1. Email Envelope & Recipient Placeholder

- **To:** `[Authorized NHA / ABDM Technical & Sandbox Review Team Email]` *(intentionally left as a formal placeholder pending verified official NHA recipient selection)*
- **Cc:** `[Medical365 Engineering, Security & Facility Operations Leads]`
- **Subject:** `Submission of Medical365 HMS ABDM M1, M2 and M3 Functional Testing Documentation — Pacific Hospital Sandbox`

---

## 2. Submission Review Flow

```mermaid
flowchart LR
    Submit["Medical365 Submits v1.0 Package\n(Index + 7 Technical Docs + Evidence List)"] --> Review["NHA / ABDM Technical Team Reviews:\n1. Swagger Contract Queries (ISS-06)\n2. Gateway/Peer JWT Claims (ISS-07)\n3. PHR AS-1310 Inquiry (ISS-02)"]
    Review --> Remediation["Medical365 Resolves Runtime Items:\n- Disables Local Mock Mode & Fixes UI 409\n- Archives Postman/HAR Captures\n- Completes Atlas Index Rollout"]
    Remediation --> LiveFT["Supervised Sandbox & M3-H Interop:\n- M1 Aadhaar OTP & Scan & Share\n- M2 HIP Live SMS & Data Push\n- M3 HIU Cross-Peer Receipt & Viewer"]
```

---

## 3. Formal Cover Email Text

```text
Subject: Submission of Medical365 HMS ABDM M1, M2 and M3 Functional Testing Documentation — Pacific Hospital Sandbox

Respected NHA / ABDM Technical & Sandbox Support Team,

Greetings from the Medical365 Healthcare Technology Team.

We respectfully submit the attached ABDM HIE-CM v3 Functional Testing and Implementation Documentation Package (Version 1.0, dated 2026-12-10) for **Medical365 Hospital Management System (HMS)**, covering our integration architecture, implementation details, security controls, offline test results, and preliminary Sandbox testing observations for our primary Sandbox facility, **Pacific Hospital**.

1. Integration & Facility Profile
- Product: Medical365 HMS (Multi-Tenant MERN Platform — React + Vite, Node.js + Express, MongoDB)
- Entity Category: PRIVATE Healthcare Facility Software (Hospital & Standalone Clinic Support)
- Primary Sandbox Facility: Pacific Hospital, BTH Jaipur, Jaipur, Rajasthan 302017
- Sandbox HIP ID: IN0810041464
- ABDM Sandbox Gateway Base URL: https://dev.abdm.gov.in/api/hiecm (X-CM-ID: sbx)
- Registered Software Bridge Base URL: https://api.medical365.in

2. Scope of Documentation Package
We have designed and implemented engineering foundations across all three ABDM HIE-CM v3 milestones:
- Milestone 1 (M1): ABHA creation (Aadhaar OTP), ABHA verification (14-digit number, ABHA address/PHR login, mobile search, Aadhaar login with ABDM-1114 fallback), Consent v1.4 across 12 languages, pre-registration intake, and OPD Scan & Share counter QR flows.
- Milestone 2 (M2 — HIP): 180-day encrypted Link Tokens, manual & 10 clinical auto-hook Care Context linking workflows, SMS Deep-Link notifications, user-initiated discovery/linking, consent verification, NRCeS FHIR R4 bundle generation across 8 HI types, BouncyCastle short-Weierstrass Curve25519 (Wei25519) Fidelius encryption, and direct HIP-to-HIU data push.
- Milestone 3 (M3 — HIU): HIU consent orchestration, monotonic lifecycle state management, ephemeral Wei25519 ECDH key vaulting, peer data-push intake authentication, verified Fidelius decryption (matched byte-for-byte against official mgrmtech/fidelius-cli reference vector M3E-VEC-01), FHIR R4 validation, receipt notifications, crash-recovery workers, and a role-gated clinical Health Information Viewer.

3. Summary of Completed Testing & Current Status
To maintain full transparency, our attached documentation strictly separates offline automated engineering verification from live Sandbox observations:
- Offline Automated Regression Suites (Local / Isolated Mode): 24 of 24 active test suites pass (0 failures, NODE_ENV=test, outbound network blocked), alongside 17 backend syntax checks, Vite production client compilation (1,407 modules), and M3-E Wei25519 cryptographic validation against official reference vector M3E-VEC-01.
- Isolated M1 UI Playwright Runs: Executed across the 32 Mandatory/Conditional PRIVATE cases (3 PASS, 11 PARTIAL, 18 BLOCKED pending supervised human OTP/PHR input, 0 FAIL).
- Live Sandbox Observations Reported to Date:
  * Gateway Session API (`POST https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions`) returned HTTP 200 OK.
  * Sandbox Bridge Services lookup returned Pacific Hospital (HIP ID: IN0810041464).
  * A direct Postman request to the Sandbox SMS Deep-Link endpoint was reported as delivering an SMS during testing (raw Postman export and gateway callback logs are currently being archived for formal attachment).

4. Transparent Disclosure of Open Sandbox Issues & Technical Clarifications Requested
Medical365 HMS does not claim NHA certification, production approval, or live end-to-end Milestone 3 interoperability at this stage. We are actively working through the following verified findings and respectfully request NHA technical guidance on items requiring Sandbox alignment:
1) Medical365 UI SMS Deep-Link (`sms-notify`): In application UI testing, the interface displayed Local Mock Mode messages (`Acknowledged (Local Mock Mode)` / `SMS deep-link queued (Local Mock Mode)`) and Chrome DevTools recorded HTTP 409 Conflict (which our code triggers for disabled facility HIP config or duplicate 30-second/in-flight submission locks when callback completion is pending). This is classified as FAIL / NOT VERIFIED as a live UI transaction, and we are aligning runtime environment variables (`ABDM_MOCK_LINK_TOKEN=false`) and Pacific Hospital HIP persistence alongside archived DevTools HAR captures.
2) ABHA PHR App Login (`AS-1310 — User not found`): During patient-side testing, the test user encountered "AS-1310 — User not found" in the PHR application. Root cause is not yet confirmed; we kindly request NHA Sandbox support confirmation on Sandbox PHR user account provisioning and environment alignment (`phrsbx.abdm.gov.in`).
3) Pending M3 Sandbox Swagger Contract Confirmations: Before finalizing live HIU-to-HIP exchange, we respectfully seek authoritative confirmation on minor NHA Sandbox OpenAPI v3 specification variants flagged in our code:
   - Health Information Receipt Notification (`POST /data-flow/v3/health-information/notify`): canonical `statusResponses` vs `careContextStatus` key naming, `hiStatus` success enum (`VALID` vs `OK`), and required/optional status of `notifier`, `consentId`, and `hipId`.
   - Consent Request Init (`POST /consent/v3/request/init`): `requester.identifier.type` (`REGNO` vs `NMC`) and canonical `purpose.refUri`.
   - Consent Artefact Signature Verification (`consent.signature` from `/consent/v3/on-fetch`): recommended public key/JWKS verification method.
   - Peer HIP Direct Data Push Bearer JWT: authoritative JWKS URI, `iss`/`aud`/`clientId` claim formats, and whether peer HIP tokens include unique `jti` claims per push request or reuse gateway session tokens.
4) Multi-Tenant / Infrastructure Rollout: Finalizing production Redis dependency setup for multi-instance rate limiting/replay protection and applying MongoDB partial-unique ABHA indexes across tenant databases prior to live traffic.

5. Attached Documentation Index (Version 1.0 — 2026-12-10)
1. ABDM_MEDICAL365_DOCUMENTATION_INDEX.md — Package index & reading order
2. ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md — Master technical & functional testing report (M1, M2, M3)
3. ABDM_MEDICAL365_TEST_CASE_MATRIX.md — Detailed feature, security, multi-tenancy & UI test case matrix
4. ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md — Evidence log distinguishing live Sandbox vs offline tests
5. ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md — Exact internal-to-ABDM API schemas & contract verification flags
6. ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md — Evaluation of 19 ABDM security, cryptographic & privacy controls
7. ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md — Transparent defect register & remediation ownership plan

We would be grateful for your technical review of these documents, guidance on the pending Swagger/JWKS/PHR clarifications, and instructions on scheduling supervised Sandbox functional verification for Pacific Hospital (IN0810041464) across Milestones 1, 2, and 3.

Thank you for your time and support.

Warm regards,

[Authorized Signatory Name]
[Title — Lead ABDM Integration Architect / Authorized Medical365 Representative]
Medical365 Hospital Management System
Primary Sandbox Facility: Pacific Hospital (HIP ID: IN0810041464)
Bridge URL: https://api.medical365.in
```

---

## 4. Pre-Dispatch Attachments Checklist (Manual Preparation)

| # | Item | Source Location | Status Before Emailing |
| :---: | :--- | :--- | :--- |
| 1 | Master Index + 7 Documentation Files (`.md` or exported `.pdf`) | `docs/ABDM/FUNCTIONAL_TESTING/` | **Generated Ready (`v1.0`, `2026-12-10`)** |
| 2 | Isolated M1 UI Playwright Screenshots (`26` PNGs + network JSON) | `abdm-ft/screenshots/` | Available locally; zip & attach with submission if requested |
| 3 | Postman Exports for `gateway/v3/sessions`, `bridge-services`, & `sms/notify2` | *(External Tester Archive Needed)* | **Manual Action Needed:** Export sanitized JSONs (remove credentials/tokens) before sending |
| 4 | Chrome DevTools HAR / UI SMS Screenshot for `ISS-01` & PHR `AS-1310` Capture | *(External Tester Archive Needed)* | **Manual Action Needed:** Attach archived redacted capture demonstrating reproduction/resolution |

---

## 5. Abbreviations & ABDM Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), HAR (HTTP Archive), HIE-CM (Health Information Exchange & Consent Manager), HIP (Health Information Provider), HIU (Health Information User), HMS (Hospital Management System), JWKS (JSON Web Key Set), JWT (JSON Web Token), NHA (National Health Authority), NMC (National Medical Commission), NHA/ABDM (Review Authorities), OTP (One-Time Password), PHR (Personal Health Record).
- **Glossary:** *Sandbox Verification*: Formal review and live API/UI execution supervised or accepted by NHA Sandbox teams against `dev.abdm.gov.in` prior to Production onboarding (`apis.abdm.gov.in`).

---

## 6. References

1. `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_DOCUMENTATION_INDEX.md`
2. `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md`
3. `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md`
4. `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md`
5. `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md`
6. Official ABDM Portal: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
