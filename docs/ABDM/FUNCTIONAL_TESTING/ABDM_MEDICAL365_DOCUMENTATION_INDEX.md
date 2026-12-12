# Master Documentation Index — Medical365 HMS ABDM Functional Testing Package

| Package Metadata | Value |
| :--- | :--- |
| **Package Version** | `1.0` |
| **Preparation Date** | `2026-12-10` |
| **Product / Entity** | Medical365 Hospital Management System (HMS) — `PRIVATE` Healthcare Entity |
| **Milestones Covered** | Milestone 1 (ABHA & Scan & Share), Milestone 2 (HIP), Milestone 3 (HIU) — ABDM HIE-CM v3 |
| **Primary Sandbox Facility** | **Pacific Hospital** (HIP ID: `IN0810041464`, BTH Jaipur, Rajasthan 302017) |
| **Gateway / Software Bridge** | `https://dev.abdm.gov.in/api/hiecm` (`X-CM-ID: sbx`) / `https://api.medical365.in` |

---

## 1. Documentation Package Architecture & Reading Map

```mermaid
flowchart TB
    Index["ABDM_MEDICAL365_DOCUMENTATION_INDEX.md\n(Master Submission Index - v1.0)"] --> Email["1. ABDM_MEDICAL365_GOVERNMENT_SUBMISSION_EMAIL.md\n(Cover Letter & Clarifications Request)"]
    Index --> FT["2. ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md\n(Executive Summary, Architecture & M1/M2/M3 Report)"]
    Index --> Matrix["3. ABDM_MEDICAL365_TEST_CASE_MATRIX.md\n(11-Section Detailed Test Matrix)"]
    Index --> Evd["4. ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md\n(Sandbox Probes vs Offline Suite Evidence Log)"]
    Index --> Api["5. ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md\n(Internal-to-ABDM Contracts & Swagger Flags)"]
    Index --> Sec["6. ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md\n(19 Security Controls & Env Structure)"]
    Index --> Issues["7. ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md\n(Known Defects, Blockers & M3-H Plan)"]
```

---

## 2. Official Document Inventory & Recommended Submission Order

All deliverables below share **`Version 1.0`** and **`Date 2026-12-10`**, reside under `docs/ABDM/FUNCTIONAL_TESTING/` (plus an internal generation summary at the repository root), and enforce strict honesty boundaries between **Offline Automated** verification and **Live Sandbox** verification.

| Submission Order | Document Filename | Version & Date | Primary Purpose | Recommended Audience |
| :---: | :--- | :---: | :--- | :--- |
| **0 (Cover)** | [ABDM_MEDICAL365_GOVERNMENT_SUBMISSION_EMAIL.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_GOVERNMENT_SUBMISSION_EMAIL.md) | `v1.0` (`2026-12-10`) | Formal cover letter introducing Medical365 HMS, Pacific Hospital (`IN0810041464`), testing status, open blockers, and NHA guidance requests | NHA / ABDM Technical Review & Sandbox Support Team |
| **1 (Index)** | [ABDM_MEDICAL365_DOCUMENTATION_INDEX.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_DOCUMENTATION_INDEX.md) | `v1.0` (`2026-12-10`) | Package roadmap, document inventory, status summary, and pre-submission QA checklist | All Authorized Reviewers |
| **2 (Core)** | [ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md) | `v1.0` (`2026-12-10`) | Master functional report: cover page, executive summary, Mermaid architecture, M1 features, M2 HIP (Postman vs UI vs Offline), and M3 HIU classification | NHA Integration Architects & Functional QA Leads |
| **3 (Matrix)** | [ABDM_MEDICAL365_TEST_CASE_MATRIX.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_TEST_CASE_MATRIX.md) | `v1.0` (`2026-12-10`) | Structured 12-column functional, RBAC, callback, security, multi-tenancy, error, recovery, audit & UI matrix across 11 categories | NHA Functional Evaluators & Internal QA |
| **4 (Evidence)** | [ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md) | `v1.0` (`2026-12-10`) | Verbatim record of Sandbox Gateway `200`, Bridge Services (`IN0810041464`), UI SMS `Local Mock Mode`/`409`, PHR `AS-1310`, unarchived Postman SMS gap, & `24/24` offline suites | NHA Sandbox Support & Audit Reviewers |
| **5 (API Spec)** | [ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md) | `v1.0` (`2026-12-10`) | Complete internal-to-ABDM API specification across M1, M2, M3 & callbacks, explicitly flagging items marked `CONTRACT VERIFICATION REQUIRED` | ABDM Gateway API Engineers |
| **6 (Security)** | [ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md) | `v1.0` (`2026-12-10`) | Evidence-backed evaluation of 19 ABDM security, `Wei25519` Fidelius crypto, JWT/JWKS, tenancy, PII/PHI protection & secret-management controls | NHA Infosec / Privacy Assessors |
| **7 (Issues)** | [ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md) | `v1.0` (`2026-12-10`) | Transparent register of `ISS-01..12` with root causes, responsible dependencies, verification criteria, and `M3-H` transition roadmap | NHA Support & Medical365 Engineering Leads |
| **Internal Ref** | [ABDM_FUNCTIONAL_TESTING_DOCUMENTATION_GENERATION_REPORT.md](file:///d:/Medical365%20Project/HMS/ABDM_FUNCTIONAL_TESTING_DOCUMENTATION_GENERATION_REPORT.md) | `v1.0` (`2026-12-10`) | Internal audit summary listing source files inspected, evidence gaps, non-modification confirmation, and pre-email checklist | Medical365 Project Team Only *(optional internal ref)* |

---

## 3. At-a-Glance Honest Package Status Summary (`2026-12-10`)

| Area | Summary Status | Key Verified Numbers / Notes |
| :--- | :--- | :--- |
| **Offline Automated Verification (`NODE_ENV=test`)** | **24 / 24 Active Suites PASS** | `0 FAIL`; `17` backend syntax checks PASS; Vite build `1,407` modules PASS; M3-E Fidelius `M3E-VEC-01` byte-for-byte PASS |
| **ESLint & Legacy Fixtures** | **Documented Caveats Open** | Client ESLint: `25` findings (`22` errors, `3` warnings); Legacy `test_abdm_bundle_integration.js`: `19 PASS, 3 FAIL` (unsigned callback rejection) |
| **M1 Isolated Playwright UI (`Phase 5`)** | **3 PASS / 11 PARTIAL / 18 BLOCKED / 0 FAIL** | Covers `32` Applicable `PRIVATE` cases; human UIDAI OTP & live PHR QR scan pending |
| **Sandbox Gateway & Bridge (`Pacific Hospital`)** | **Connectivity & Facility ID Observed** | `POST /gateway/v3/sessions` `200 OK`; Bridge Services returned `Pacific Hospital` / `IN0810041464` |
| **SMS Deep-Link (`sms/notify2`)** | **Direct Postman `NOT VERIFIED` / UI `FAIL`** | Direct Postman export missing in repo; HMS UI rendered `Local Mock Mode` + Chrome DevTools `HTTP 409 Conflict` |
| **PHR App Login (`AS-1310`) & M3 Live Interop** | **Open External Blockers (`M3-H`)** | `AS-1310 — User not found` under investigation; M3 Swagger confirmations & live cross-peer push scheduled for `M3-H` |

---

## 4. Abbreviations & ABDM Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), API (Application Programming Interface), HAR (HTTP Archive), HIE-CM (Health Information Exchange & Consent Manager), HIP (Health Information Provider), HIU (Health Information User), HMS (Hospital Management System), JSON (JavaScript Object Notation), JWKS (JSON Web Key Set), JWT (JSON Web Token), NHA (National Health Authority), OTP (One-Time Password), PDF (Portable Document Format), PHR (Personal Health Record), QA (Quality Assurance), RBAC (Role-Based Access Control), UI (User Interface).
- **Glossary:** *`PRIVATE` Entity*: Private hospital or standalone clinic healthcare entity under ABDM Consent v1.4 and Functional Testing specifications (requiring `32` Mandatory/Conditional M1 cases vs Government-only workflows).

---

## 5. References

1. `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`
2. `docs/ABDM_M1/` & `docs/ABDM_M3/` Architecture, Mapping, Security, and Independent Audit Reports
3. `abdm-ft/` (Phase 5 UI Test Reports, Execution Matrix & Screenshots)
4. Official ABDM Portal: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
