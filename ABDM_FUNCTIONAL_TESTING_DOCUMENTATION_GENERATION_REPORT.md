# ABDM Functional Testing Documentation Generation & Verification Report

| Report Metadata | Value |
| :--- | :--- |
| **Document Version** | `1.0` |
| **Generation Date** | `2026-12-10` |
| **Project / Repository** | Medical365 HMS (`d:\Medical365 Project\HMS`, `main` HEAD baseline `fdc37cc`) |
| **Primary Sandbox Facility** | **Pacific Hospital** (HIP ID: `IN0810041464`, BTH Jaipur, Rajasthan 302017) |
| **Documentation Output Directory** | `docs/ABDM/FUNCTIONAL_TESTING/` |

---

## 1. Documentation Workflow Overview

```mermaid
flowchart LR
    Inspect["1. Read-Only Code & Evidence Inspection\n(M1, M2, M3, Models, Routes, Tests,\nPostman, abdm-ft, .playwright-mcp, Audits)"] --> Author["2. Author 8 Submission Docs\nunder docs/ABDM/FUNCTIONAL_TESTING/\n(Consistent v1.0 / 2026-12-10 / Zero Secrets)"]
    Author --> Check["3. Consistency & Boundary Validation\n(Verify Exact Numbers, Honest Statuses,\nZero Source/Env/DB Edits)"]
    Check --> Manual["4. Pre-Submission Human Actions\n(Archive Postman JSON/HAR, Run Live OTP\n& PHR AS-1310 Check Before Emailing NHA)"]
```

---

## 2. Generated Files Inventory (`9` Markdown Files Created)

| # | Deliverable Path | Role in Submission Package |
| :---: | :--- | :--- |
| 1 | [ABDM_MEDICAL365_DOCUMENTATION_INDEX.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_DOCUMENTATION_INDEX.md) | Master Index, package map, submission order, and pre-submission QA checklist |
| 2 | [ABDM_MEDICAL365_GOVERNMENT_SUBMISSION_EMAIL.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_GOVERNMENT_SUBMISSION_EMAIL.md) | Formal NHA / ABDM technical cover email (no invented recipient address) |
| 3 | [ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_FUNCTIONAL_TESTING_REPORT.md) | Official master functional report (Cover Page, Executive Summary, Architecture + 3 Mermaid diagrams, M1, M2 HIP, M3 HIU) |
| 4 | [ABDM_MEDICAL365_TEST_CASE_MATRIX.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_TEST_CASE_MATRIX.md) | 12-column structured test case matrix covering all 11 required categories |
| 5 | [ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_SANDBOX_TESTING_EVIDENCE.md) | Structured Sandbox probe ledger (`EVD-SBX-01..05`), UI captures (`EVD-UI-*`), & offline automated counts (`EVD-OFF-*`) |
| 6 | [ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_API_INTEGRATION_MAPPING.md) | Verified M1, M2, M3 & Callback internal-to-ABDM API mappings with `CONTRACT VERIFICATION REQUIRED` markers |
| 7 | [ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_SECURITY_AND_PRIVACY_REPORT.md) | Assessment of all 19 security & privacy controls, env var names table (zero values), and non-certification disclaimer |
| 8 | [ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md](file:///d:/Medical365%20Project/HMS/docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_KNOWN_ISSUES_AND_REMEDIATION.md) | Comprehensive defect & blocker register (`ISS-01..12`) with dependency owners and verification criteria |
| 9 | [ABDM_FUNCTIONAL_TESTING_DOCUMENTATION_GENERATION_REPORT.md](file:///d:/Medical365%20Project/HMS/ABDM_FUNCTIONAL_TESTING_DOCUMENTATION_GENERATION_REPORT.md) | This generation, inspection, validation & pre-submission readiness summary |

---

## 3. Source Files, Documentation & Evidence Inspected

- **Project Audit & Implementation Reports:** `ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md`, `ABDM_M2_HANDOFF_REPORT.md`, `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`, `docs/ABDM_M1/{API-MAPPING.md, TEST-CASES.md, SECURITY-REVIEW.md, FINAL-VERIFICATION-REPORT.md, PHASE_2_1_CORRECTION_REPORT.md}`, `docs/ABDM_M3/{M3_API_MAPPING.md, M3_SECURITY_DESIGN.md, M3_TEST_REPORT.md, M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_F_IMPLEMENTATION_REPORT.md, M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_IMPLEMENTATION_REPORT.md, M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md}`.
- **Backend Code & Config:** `server/server.js`, `server/src/app.js`, `server/src/db/{tenantDb.js, tenantModels.js}`, `server/src/models/{hospital.model.js, user.model.js, clinicPatient.model.js, abdm*.model.js}`, `server/src/models/abdmHip/*`, `server/src/middleware/rateLimiter.js`, `server/src/modules/abdm/*`, `server/src/modules/abdmHip/*`, `server/src/modules/abdm/m3/*`, clinical caller routes (`reception`, `clinic`, `labReception`, `clinical`, `doctor`, `ipdClinical`, `labReport`, `report`), and `server/scripts/migrate-abdm-unique-indexes.js`.
- **Frontend Code:** `client/src/utils/{api.js, abdmApi.js, abdmAccess.js, abdmValidation.js, m3FhirViewer.js}`, `client/src/components/abdm/**` (M1, M2 HIP, M3 HIU), `client/src/pages/{abdm/AbdmHiuPage.jsx, patient/PatientDashboard.jsx, patient/*Profile.jsx, hospitaladmin/*Dashboard.jsx}`, `client/src/routes/Mainroutes.jsx`, and `client/src/components/layouts/DashboardLayout.jsx`.
- **Tests, Postman & Browser Artifacts:** `server/test/test_abdm_*.js*`, `server/tests/abdmHip/*.test.js`, `postman/Medical365_ABDM_M1_Phase1A.postman_{collection,environment}.json`, `abdm-ft/{ABDM_M1_UI_TEST_REPORT.md, ABDM_M1_UI_EXECUTION_MATRIX.md, ABDM_M1_CONSOLIDATED_REGRESSION_REPORT.md, ABDM_M1_SANDBOX_BLOCKER_MATRIX.md, ABDM_M1_SANDBOX_READINESS_REPORT.md, ABDM_M1_PHASE7A_REMEDIATION_REPORT.md, ABDM_M1_PHASE7B_REGRESSION_REPORT.md, m1-20261203-1752.md, meta.json, results-ui.json, screenshots/**}`, and `.playwright-mcp/{console-*.log, page-*.yml}`.

---

## 4. Verification Baselines & Identified Evidence Gaps

### 4.1 Verified Numbers Referenced Consistently Across All Documents
- **Post-P2 Active Regression Matrix (`2026-12-10`):** `24 / 24` active suites passed (`0 FAIL`, `0 SKIPPED`, Exit `0`, `NODE_ENV=test`, 0 external HTTP calls).
- **Syntax & Build:** `17 / 17` P2 backend files passed `node --check`; Client Vite production build passed (`1,407` modules transformed, Exit `0`).
- **Known Non-Regression Caveats Explicitly Included:** Client ESLint (`11` files -> `25` problems: `22` errors, `3` warnings); Legacy `test_abdm_bundle_integration.js` (`19 PASS, 3 FAIL` on unsigned `/v0.5/users/auth/on-init` fixtures intentionally rejected `401`).
- **M1 Phase 5 Isolated UI Screening (`Sun Hospital`):** Out of `32` Applicable `PRIVATE` cases -> `3 PASS`, `11 PARTIAL`, `18 BLOCKED` (awaiting human OTP / PHR QR), `0 FAIL`.

### 4.2 Unverified Items & Repository Evidence Gaps Flagged Honestly
1. **`IN0810041464` Repository Presence:** Not stored in non-secret source/seed files (`0` code matches); attributed accurately to external Sandbox Bridge Services response observation.
2. **Direct Postman SMS Delivery (`EVD-SBX-03`):** Classified **`NOT VERIFIED`** in repository artifacts because no raw Postman SMS request/response capture or `/patients/sms/on-notify` log is committed (`postman/` only holds local M1 Phase 1A endpoints).
3. **Medical365 UI SMS Deep-Link (`EVD-SBX-04`):** Classified **`FAIL / NOT VERIFIED`** because UI rendered `Local Mock Mode` (`ABDM_MOCK_LINK_TOKEN=true`) while Chrome DevTools observed `HTTP 409 Conflict` (`ABDM_NOT_ENABLED` / 30s `SMS_NOTIFY_DUPLICATE`).
4. **ABHA PHR `AS-1310 — User not found` (`EVD-SBX-05`):** Documented strictly as an observed external failure with **unconfirmed root cause** (Sandbox vs Prod directory mismatch listed only as an unconfirmed hypothesis).
5. **M3 Live Interoperability & Audit Follow-Ups:** No live Sandbox HIP-to-HIU exchange executed yet (`M3-H` pending); Swagger field variants (`statusResponses` vs `careContextStatus`, `VALID` vs `OK`, `REGNO` vs `NMC`, peer JWT claims/JWKS/`jti`, gateway `consent.signature`) remain marked `CONTRACT VERIFICATION REQUIRED`; M3-G `LOW-M3G-01..03` remediation awaits final independent re-audit sign-off.

---

## 5. Non-Modification & Safety Boundary Confirmation

- **Application Code:** Zero edits to `server/src/`, `client/src/`, `server/test/`, `server/tests/`, or `server/package.json`.
- **Secrets & Environment:** Zero `.env` modifications, zero `.env` values read/printed, and zero secrets, passwords, private keys, OTPs, or Aadhaar numbers included in documentation (environment variable **names only**).
- **Infrastructure & Git:** Zero live ABDM Sandbox requests executed during documentation generation, zero MongoDB/Atlas data/index mutations, zero Git commits/pushes, and zero PM2/Vercel deployments.

---

## 6. Recommended Pre-Submission Manual Actions Before Emailing NHA

1. **Archive Sanitized Live Captures:** Save redacted Postman exports for `gateway/v3/sessions` (`200 OK`), `bridge-services` (showing `Pacific Hospital` / `IN0810041464`), and `sms/notify2` (`202` + callback log), plus the UI DevTools HAR trace (`ISS-01`), into `docs/ABDM/SANDBOX_ARCHIVES/`.
2. **Verify Staging/Sandbox Runtime Env & DB State:** Confirm `ABDM_MOCK_LINK_TOKEN=false`, `ABDM_MOCK_CARE_CONTEXT_LINK=false`, `Hospital.abdm = { enabled: true, hipId: 'IN0810041464' }` for Pacific Hospital, and resolve `ISS-02` (`AS-1310`) with NHA Sandbox support so UI SMS Deep-Link re-tests cleanly with HTTP `202` + async callback.
3. **Complete Pre-M3-H Cleanups (Optional / Parallel):** Run `migrate-abdm-unique-indexes.js --apply` on Atlas after maintenance approval, clear remaining `25` ESLint findings, and record independent re-audit sign-off on `LOW-M3G-01..03` remediation.

---

## 7. Abbreviations & Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), HAR (HTTP Archive), HIP (Health Information Provider), HIU (Health Information User), HMS (Hospital Management System), NHA (National Health Authority), OTP (One-Time Password), PHR (Personal Health Record), PII (Personally Identifiable Information), QA (Quality Assurance).
- **Glossary:** *Documentation Package Integrity*: Strict policy forbidding synthetic logs, fabricated HTTP statuses, unverified certification claims, or presenting offline/mock passes as live NHA Sandbox interoperability.

---

## 8. References

1. All 8 deliverables in `docs/ABDM/FUNCTIONAL_TESTING/ABDM_MEDICAL365_*.md`
2. `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`
3. Official ABDM Portal: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
