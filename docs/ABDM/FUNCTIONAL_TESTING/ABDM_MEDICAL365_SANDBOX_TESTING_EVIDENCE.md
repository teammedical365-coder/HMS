# ABDM Sandbox Testing & Automated Evidence Report — Medical365 HMS

| Document Metadata | Value |
| :--- | :--- |
| **Document Version** | `1.0` |
| **Date** | `2026-12-10` |
| **Product** | Medical365 Hospital Management System (HMS) |
| **Primary Sandbox Facility** | **Pacific Hospital** (HIP ID: `IN0810041464`, BTH Jaipur, Rajasthan 302017) |
| **ABDM Sandbox Gateway** | `https://dev.abdm.gov.in/api/hiecm` (`X-CM-ID: sbx`) |
| **Software Bridge URL** | `https://api.medical365.in` |

---

## 1. Evidence Governance & Classification Policy

This report documents every observed Sandbox probe, UI check, Playwright browser capture, and automated offline verification result available as of `2026-12-10`. Following strict QA and government audit integrity:
1. **No Fabricated Logs or Payloads:** Only archived files, verbatim error strings, and code-verified execution mechanics are reported. Missing Postman dumps or Chrome DevTools HAR captures are logged transparently as **evidence gaps**.
2. **Strict Mock vs Live Separation:** **`Local Mock Mode`** (`ABDM_MOCK_LINK_TOKEN=true`) is explicitly classified **`FAIL / NOT VERIFIED`** as a live ABDM Gateway integration.
3. **Offline Automated Scope Clarity:** All `NODE_ENV=test` test suites enforce `ABDM_BLOCK_OUTBOUND=true` (zero external network calls) and use mocked Gateway transports / Express loopback servers. They validate Medical365 internal software logic and cryptographic conformance (`M3E-VEC-01`), **not** live ABDM Sandbox interoperability.

### Evidence State Flow Diagram

```mermaid
flowchart TB
    subgraph LiveSandbox["Live ABDM Sandbox Probes (External Evidence)"]
        S1["POST /gateway/v3/sessions\n-> HTTP 200 OK (EVD-SBX-01)"]
        S2["GET /gateway/v3/bridge-services\n-> Pacific Hospital IN0810041464 (EVD-SBX-02)"]
        S3["Direct Postman sms/notify2\n-> Reported SMS / Unarchived (EVD-SBX-03: NOT VERIFIED)"]
        S4["Medical365 UI sms-notify\n-> Local Mock Mode + HTTP 409 (EVD-SBX-04: FAIL)"]
        S5["ABHA PHR App Login\n-> AS-1310 User not found (EVD-SBX-05: FAIL / OPEN)"]
    end

    subgraph OfflineLocal["Local & Offline Engineering Evidence (Not Live Interop)"]
        O1["24 / 24 Active Regression Suites PASS\n17 Backend Syntax PASS\nVite 1,407 Modules PASS (EVD-OFF-01)"]
        O2["Fidelius M3E-VEC-01 Reference Vector PASS\nM2 <-> M3 Cross-Crypto PASS (EVD-OFF-02)"]
        O3["Phase 5 Isolated UI Playwright Run\n32 PRIVATE Cases: 3 PASS, 11 PARTIAL, 18 BLOCKED (EVD-UI-01)"]
        O4["ESLint: 25 Findings (22 Err, 3 Warn)\nLegacy Unsigned Callback Suite: 19/22 PASS (EVD-OFF-03)"]
    end
```

---

## 2. Live ABDM Sandbox & External Application Evidence

| Evidence ID | Test Date (Available) | Environment | Request / Response Summary | HTTP Status | Expected Behavior | Actual Behavior | Result Classification | Source Screenshot / Log / Test Reference |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- | :--- | :--- |
| **`EVD-SBX-01`** | `2026-12-03` (baseline) & later external Postman run *(exact timestamp of later Postman run not archived)* | ABDM Sandbox Gateway (`https://dev.abdm.gov.in/api/hiecm`, `X-CM-ID: sbx`) | Postman `POST https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions` with Sandbox client credentials (values redacted) | `200 OK` | ABDM Gateway issues OAuth2 session access token (`accessToken` + TTL) | Gateway returned `HTTP 200 OK` session response; Dec 3 baseline script also logged `GW_TOKEN_OK: true` | **Sandbox API request successfully returned a response** *(Latest Postman JSON export should be archived)* | Prompt Section 5A; `abdm-ft/m1-20261203-1752.md` (`GW_TOKEN_OK`); `server/src/modules/abdm/abdm.client.js:199-245` |
| **`EVD-SBX-02`** | `2026-12-03` (historical negative baseline) & subsequent external Bridge Services check *(date unarchived)* | ABDM Sandbox Bridge Services (`dev.abdm.gov.in`, Facility: Pacific Hospital) | Query registered facility services (`GET /gateway/v3/bridge-services`) against Software Bridge registration | `200 OK` | Bridge Services lists **Pacific Hospital** with active HIP registration | Returned Facility **`Pacific Hospital`** and HIP ID **`IN0810041464`** *(Note: earlier Dec 3 run showed `SBXID_087160` bound to `webhook.site` with `services: []` prior to update)* | **Facility presence in the returned Bridge Services response verified** *(Raw JSON & HMS `Hospital.abdm.hipId` DB binding require archival)* | Prompt Section 5B; `abdm-ft/m1-20261203-1752.md`; `abdm.client.js:695`; `0` occurrences of `IN0810041464` in repo code |
| **`EVD-SBX-03`** | Not archived (external Postman run) | ABDM Sandbox Gateway (`/api/hiecm/hip/v3/link/patient/links/sms/notify2`) | Direct Postman call to ABDM Sandbox SMS notification endpoint reported as sending SMS to test user mobile | *(Unarchived — expected `202`)* | Gateway accepts valid `{ notification: { phoneNo, hip: { id, name } } }` without `X-HIP-ID` header, delivers SMS, and calls `/patients/sms/on-notify` | Tester reported SMS delivery via Postman; **however, zero Postman JSON collection/response capture, `REQUEST-ID`, HTTP code, or inbound `/on-notify` callback log exists in the repo** (`postman/` only holds local M1 Phase 1A collection) | **`NOT VERIFIED`** in repository artifacts *(Evidence gap: Postman request/response export & callback log required)* | Prompt Section 5C; `postman/Medical365_ABDM_M1_Phase1A.postman_collection.json`; `server/src/modules/abdmHip/hipGateway.adapter.js:585-635` |
| **`EVD-SBX-04`** | Not archived (external UI + Chrome DevTools observation) | Medical365 HMS UI (`HipSmsDeepLinkModal.jsx` -> `POST /api/abdm/hip/patients/:patientId/sms-notify`) | Staff triggered SMS Deep-Link from HMS UI. UI displayed **`Acknowledged (Local Mock Mode)`** and **`SMS deep-link queued (Local Mock Mode)`**; Chrome DevTools showed **`HTTP 409 Conflict`** | `200` (mock payload) / `409 Conflict` (DevTools) | Live non-mock flow creates `REQUESTED` record, dispatches Gateway `sms/notify2` (`202` queued), and awaits `/patients/sms/on-notify` callback | Live Gateway SMS was **never executed** by HMS UI: non-prod mock mode (`ABDM_MOCK_LINK_TOKEN=true`) bypassed Gateway (`mocked: true`), and `409` deduplication/config guards (`ABDM_NOT_ENABLED` or `SMS_NOTIFY_DUPLICATE` 30s `REQUESTED` cooldown / in-flight lock) rejected retries | **`FAIL / NOT VERIFIED`** as a real ABDM Gateway SMS transaction *(Local Mock Mode must never be presented as live integration)* | Prompt Section 5D; `server/src/modules/abdmHip/hipLinking.service.js:895-1051`; `hipGateway.adapter.js:142-149,621-633`; `abdmHip.controller.js:46`; `client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx:188-210` |
| **`EVD-SBX-05`** | Not archived (external PHR observation) | ABHA PHR Mobile / Web Application | Sandbox test user attempted PHR login to test patient-facing QR/linking | N/A | Sandbox test patient logs in to PHR application to run Scan & Share and User-Initiated Discovery | Encountered **`AS-1310 — User not found`**. Confirmed observed failure; **root cause is NOT confirmed** (Sandbox vs Production identity store mismatch is documented purely as an unconfirmed investigation item) | **`FAIL` (External Investigation Open)** | Prompt Section 5E; zero archived `.playwright-mcp` / repo screenshots of PHR screen |

---

## 3. Isolated Local Browser / Playwright UI Evidence (Milestone 1)

All browser captures in `abdm-ft/` and `.playwright-mcp/` executed locally without live UIDAI OTP completion:

| Evidence ID | Test Date | Environment | Scope & Case Coverage | Summary of Result | Artifact References |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`EVD-UI-01`** | `2026-12-05` | Isolated Local HMS (`http://sunhospital.localhost:5174` UI / `:3001` API / `hms_abdm_test` DB, `ABDM_BLOCK_OUTBOUND=true`) | **NHA Workbook 100 cases:** `11` Gov-only (`NA`), `56` Optional (deferred), `1` Optional spot-check (`CRT_ABHA_103` Hindi consent -> `PARTIAL`), **`32` Mandatory/Conditional PRIVATE cases** | **`3 PASS`** (`CRT_ABHA_101`, `CRT_ABHA_104`, `VRFY_ABHA_301`), **`11 PARTIAL`**, **`18 BLOCKED`** (awaiting human Sandbox OTP / PHR QR scan), **`0 FAIL`**. Post-run DB check verified `10` `abdmconsentagreements` (`8` new), `5` `abdmotpquotas`, `0` sensitive PII leaks in DB or `evidence_network_console.json`. | `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`, `ABDM_M1_UI_EXECUTION_MATRIX.md`, `abdm-ft/screenshots/phase5-ui/01..19*.png`, `abdm-ft/screenshots/phase5-ui/evidence_network_console.json`, `.playwright-mcp/console-*.log` |
| **`EVD-UI-02`** | `2026-12-03` – `2026-12-04` | Early pre-Phase-7A Pacific Hospital UI screening (`pacifichospital.localhost:5173`) & Option-B real-DB probe | Pre-remediation UI check prior to Phase 7A fixes (`CRT_ABHA_104`, `102`, `VRFY_ABHA_301`, `401`) | Initial pre-7A baseline found 4 UI copy/guard defects and `HIP Not Registered` (`SBXID_087160` pointed to `webhook.site`, `services: []`); all 4 UI defects were subsequently fixed in Phase 7A (`ABDM_M1_PHASE7A_REMEDIATION_REPORT.md`). | `abdm-ft/m1-20261203-1752.md`, `results-ui.json`, `meta.json`, `abdm-ft/ABDM_M1_PHASE7A_REMEDIATION_REPORT.md` |
| **`EVD-UI-03`** | Archived baseline | Postman Environment Specification (`Medical365_ABDM_M1_Phase1A`) | **40** variables covering Folders `00–06` (Auth, RBAC, Tenant/Clinic isolation, OTP cooldown/resends, OTP verify/lockout, Bridge admin, Callback JWT/JWKS/replay) | Local API verification suite structured for `localhost:3000` with secrets left blank and forged/expired test JWT placeholders. | `postman/Medical365_ABDM_M1_Phase1A.postman_collection.json`, `postman/Medical365_ABDM_M1_Phase1A.postman_environment.json` |

### Archived Screenshot Inventory (`abdm-ft/screenshots/` — 26 PNG + 1 JSON file)
- **Phase 5 UI (`phase5-ui/`):** `01_reception_dashboard.png`, `02_patient_profile_abdm_unlinked.png`, `03_profile_crt_101_create_modal.png`, `04_profile_crt_104_invalid_aadhaar.png`, `05_profile_crt_104_masked_and_consent_required.png`, `06_profile_crt_103_hindi_consent.png`, `07_profile_crt_102_altdoc_blocked.png`, `08_profile_crt_102_recorded_and_503_guard.png`, `09_profile_vrfy_101_201_guarded.png`, `10_profile_vrfy_102_202_guarded.png`, `11_profile_vrfy_301_invalid.png`, `12_profile_vrfy_302_guarded.png`, `13_profile_vrfy_401_invalid.png`, `14_profile_vrfy_401_guarded.png`, `15_prereg_crt_104_102.png`, `16_prereg_vrfy_301_invalid.png`, `17_prereg_vrfy_401_invalid_and_guarded.png`, `18_scanshare_counter_ui.png`, `19_scanshare_audit.png`, `evidence_network_console.json`.
- **Standalone M1 Case Captures:** `CRT_ABHA_102/01–02.png`, `CRT_ABHA_104/01–02.png`, `SHARE_PATIENT_PROFILE_701/01-counter-qr-status.png`, `VRFY_ABHA_301/01–03.png`, `VRFY_ABHA_401/01–02.png`.

---

## 4. Local / Offline Automated Testing Evidence (`2026-12-10`, Post-Phase 2 P2)

> **CRITICAL DISCLAIMER:** All checks below executed in **LOCAL / OFFLINE AUTOMATED** mode (`NODE_ENV=test`, mocked ABDM HTTP adapters / localhost Express servers, `0` external Gateway calls). They **DO NOT** represent live ABDM Sandbox certification or third-party interoperability.

### 4.1 Complete Active Regression Matrix (`24 / 24 Suites PASSED`, `0 FAIL`) — Evidence ID: `EVD-OFF-01`

| # | Milestone / Category | Test Script Path | Observed PASS | FAIL | SKIPPED | Exit Code | Key Verified Scope |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| 1 | Phase 2 P2 | `server/test/test_abdm_phase2_p2.js` | `8` | `0` | `0` | `0` | Lab pre-reg finalize, `resolveManualReview` safety, `_syncTenantUserAbdm`, 15d R-token vault, 12 languages, Redis JTI, HI quota rollback, stale crash lock recovery |
| 2 | M3-B Foundation | `server/test/test_abdm_m3_phase_b.js` | `14` | `0` | `0` | `0` | Protocols, SSRF URLs, boot guards (`M3B-P05-01`), SPKI validation, DB schemas, consent rules, RBAC, audit immutability |
| 3 | M3-C Gateway & Push | `server/test/test_abdm_m3_phase_c.js` | `8` | `0` | `0` | `0` | HIU outbound headers, 3-tier callback routing, peer data-push JWT/replay auth, route collision guards |
| 4 | M3-D Consent & HI | `server/test/test_abdm_m3_phase_d.js` | `11` | `0` | `0` | `0` | Persist-first consents, sync, monotonic race barriers, artefact fetch, crypto gate, HTTP routes, HI quota mutex |
| 5 | M3-E Fidelius Crypto | `server/test/test_abdm_m3_phase_e.js` | `5` | `0` | `0` | `0` | Official **`mgrmtech/fidelius-cli` `M3E-VEC-01` byte-for-byte match**, `Wei25519` torsion/P-256/X25519 reject, push decryption, audit scrub |
| 6 | M3-F Receipt & Complete | `server/test/test_abdm_m3_phase_f.js` | `25` | `0` | `0` | `0` | `M3E-VEC-01`, atomic completion, duplicate `PARTIAL_RECEIVED` block, mid-RTT revoke abort, UUID `correlationId`, FHIR collection validate, `M3F-25` worker |
| 7 | M3-G Frontend UI | `server/test/test_abdm_m3_phase_g.mjs` | `21` | `0` | `0` | `0` | Compiled JSX SSR rendering, **125/125** FE↔BE RBAC parity, XSS stripping, deep secret scrubbing, viewer auto-clear, P2 UI state hygiene |
| 8 | M2 Phase 1 | `server/tests/abdmHip/phase1.foundation.test.js` | `5` | `0` | `0` | `0` | Outbound guard, 180d `HipLinkToken` encryption, 6 M2 models, `HipGatewayAdapter` validators, `User`/`ClinicPatient` resolver |
| 9 | M2 Phase 2 | `server/tests/abdmHip/phase2.linkingDiscovery.test.js` | `7` | `0` | `0` | `0` | Link token + care context linking, SMS masking, user-initiated discovery/init/confirm 5-attempt lockout |
| 10 | M2 Phase 3 | `server/tests/abdmHip/phase3.consentFhirDataFlow.test.js` | `7` | `0` | `0` | `0` | M2↔M3 crypto interop & `fidelius-cli` vector, consent enforcement, 8 HI FHIR builders, 0-indexed SSRF push |
| 11 | M2 Phase 4 | `server/tests/abdmHip/phase4.autoHookAndCallbackRegex.test.js` | `6` | `0` | `0` | `0` | 10 clinical auto-hooks (`Appointment`, `Admission` tenant DB, `LabReport`, `ClinicPatientReport`) & callback regexes |
| 12 | M2 Phase 4B | `server/tests/abdmHip/phase4b.wiring.test.js` | `7` | `0` | `0` | `0` | Inbox M2 precedence & 3-tier request correlation, stale lock recovery, M1 Scan & Share + Deactivate retention |
| 13 | M2 Phase 5 | `server/tests/abdmHip/phase5.contractRegressions.test.js` | `21` | `0` | `0` | `0` | `sms/notify2` contract (`omitHipIdHeader`, no `careContextInfo`, `409` dedup, `ABDM-9999`->502, mock mode guard), LOINC/SNOMED, modal lock |
| 14 | M2 Stage 2 E2E | `server/tests/abdmHip/stage2.httpPipelineE2e.test.js` | `4` | `0` | `0` | `0` | Full local Express HTTP pipeline: callback middleware, JWT RBAC, HIP encrypt -> HIU decrypt -> notify |
| 15 | M1 Phase 1 Fixes | `server/test/test_abdm_m1_phase1_fixes.js` | `4` | `0` | `0` | `0` | RBAC & baseline security fixes |
| 16 | M1 Phase 2 | `server/test/test_abdm_m1_phase2.js` | `13` | `0` | `0` | `0` | M1 consent, OTP, verification, Vault & Bridge admin checks |
| 17 | M1 Phase 2.1 | `server/test/test_abdm_m1_phase2_1.js` | `9` | `0` | `0` | `0` | Defects 1–5 (rate limiter boot, persist-first verify, index dry-run, consent immutability, atomic OTP resend) |
| 18 | M1 Phase 2.1.1 | `server/test/test_abdm_m1_phase2_1_1.js` | `11` | `0` | `0` | `0` | Startup store count & Pre-Reg finalize safety |
| 19 | M1 Phase 2.2 | `server/test/test_abdm_m1_phase2_2.js` | `8` | `0` | `0` | `0` | Full M1 v3 flows (secondary mobile/email, suggestions, PHR login, `find-mobile`, `ABDM-1114`) |
| 20 | M1 Phase 2.2.1 | `server/test/test_abdm_m1_phase2_2_1.js` | `8` | `0` | `0` | `0` | Phase 2.2 security audit remediation |
| 21 | M1 Phase 4 | `server/test/test_abdm_m1_phase4.js` | `6` | `0` | `0` | `0` | Pre-Reg Intake (`User` & `ClinicPatient`), Manual Review & Scan & Share workflows |
| 22 | M1 Phase 7B | `server/test/test_abdm_m1_phase7b.js` | `19` | `0` | `0` | `0` | P0/P1 clinical + HMS walk-in non-regression + inbox `PHASE_3_PENDING` + `/find-mobile/search` patient block |
| 23 | Outbound Guard | `server/test/test_abdm_outbound_guard.js` | `4` | `0` | `0` | `0` | All `36` `AbdmClient` outbound methods fail closed with `LOCAL_ABDM_OUTBOUND_BLOCKED` in test mode |
| 24 | Admin Endpoints | `server/test/test_abdm_admin_endpoints.js` | DB RBAC | `0` | `0` | `0` | MongoDB-backed admin endpoint checks (`Config 200`, `Clinic 200`, `HospitalAdmin 403`) |

### 4.2 Additional Build, Lint & Legacy Checks (`EVD-OFF-02` / `EVD-OFF-03`)

| Evidence ID | Check | Command Summary | Exact Observed Output | Classification |
| :--- | :--- | :--- | :--- | :--- |
| **`EVD-OFF-02A`** | Backend JS Syntax Verification | `node --check` on `17` P2 modified/created `.js` files | `SYNTAX PASS: 17 files`, Exit `0` | **LOCAL CHECK PASS** |
| **`EVD-OFF-02B`** | Client Vite Production Build | `$env:GOMAXPROCS='1'; npm --prefix client run build` | `EXIT=0`, `✓ 1407 modules transformed.` | **LOCAL BUILD PASS** |
| **`EVD-OFF-03A`** | Client ESLint (`11` touched files) | `eslint` across touched JSX/JS files | `EXIT=1` — **`25` problems (`22` errors, `3` warnings)** (pre-existing/residual React hook & export rules; zero runtime failure) | **LOCAL LINT FAIL (NON-BLOCKING CLEANUP QUEUED)** |
| **`EVD-OFF-03B`** | Legacy Bundle Integration Script | `node server/test/test_abdm_bundle_integration.js` | `EXIT=1` — **`19 PASSED, 3 FAILED (Total: 22)`** (3 legacy unsigned `/v0.5/users/auth/on-init` test assertions fail `401 Missing bearer token` against mandatory JWT callback auth) | **INTENTIONAL SECURITY REJECTION ON LEGACY FIXTURES** |

---

## 5. Abbreviations & ABDM Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), DEV (Development/Sandbox Gateway `dev.abdm.gov.in`), HAR (HTTP Archive), HIP (Health Information Provider), HIU (Health Information User), HMS (Hospital Management System), JWT (JSON Web Token), NHA (National Health Authority), OTP (One-Time Password), PHR (Personal Health Record), PII (Personally Identifiable Information), QA (Quality Assurance), RBAC (Role-Based Access Control), SSRF (Server-Side Request Forgery), UI (User Interface).
- **Key Glossary Notes:**
  - *Archived Evidence*: A raw capture (JSON dump, HAR, timestamped screenshot, or server callback log) committed or preserved for independent third-party audit.
  - *`AS-1310 — User not found`*: Exact error string reported during Sandbox PHR login testing (`EVD-SBX-05`); treated conservatively as an open external investigation until reproduced with Gateway/PHR logs.

---

## 6. References

1. `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md` — Verified 24/24 matrix counts, Vite `1,407` modules, ESLint `25` findings, `test_abdm_bundle_integration.js` `19/22`.
2. `abdm-ft/ABDM_M1_UI_TEST_REPORT.md`, `ABDM_M1_UI_EXECUTION_MATRIX.md`, `m1-20261203-1752.md`, `screenshots/phase5-ui/*`.
3. `server/src/modules/abdm/abdm.client.js`, `server/src/modules/abdmHip/{hipLinking.service.js, hipGateway.adapter.js, abdmHip.controller.js}`, `client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx`.
4. `server/test/*` and `server/tests/abdmHip/*`.
5. Official ABDM Sandbox Gateway Documentation: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
