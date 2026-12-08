# Medical365 HMS â€” ABDM M1 Phase 6 Sandbox Readiness & Blocker Audit Report

**Audit Date:** 2026-12-08
**Method:** Static read-only code, route, environment key-presence, and Phase 5 baseline audit *(zero outbound ABDM HTTP calls, zero production `.env` edits, zero database writes, port `3000` untouched)*
**Current Baseline:** `3 PASS` | `11 PARTIAL` | `18 BLOCKED` | `0 FAIL` (`32` applicable `PRIVATE` cases; `1` optional spot-check `CRT_ABHA_103`: `PARTIAL`)
**Blocker Matrix:** [`ABDM_M1_SANDBOX_BLOCKER_MATRIX.md`](ABDM_M1_SANDBOX_BLOCKER_MATRIX.md)

---

## 1. Executive Readiness Verdict

- **Controlled OTP-Based ABHA Creation & Verification Tests (`CRT_ABHA_*`, `VRFY_ABHA_*`, `TAGGING_*` â€” 27 non-PASS cases):** **CODE & VAULT CONFIGURED â€” PENDING SANDBOX RUNBOOK EXECUTION & MINOR PRE-CERT UI FIXES.**
  Medical365 already has valid AES-256-GCM token encryption (`hex256`), Consent v1.4 PRIVATE schema/persistence, RSA-OAEP public-certificate encryption, OTP cooldown/resend caps/attempt locking, rate limiters, and MongoDB unique indexes. To run these against Sandbox, you **do not** need HIP registration or a public HTTPS webhookâ€”only an isolated `.env.abdm-sandbox` targeting `127.0.0.1:27018/hms_abdm_test` with `ABDM_BLOCK_OUTBOUND=false`, valid NHA Sandbox `clientId`/`clientSecret`, and human-owned Sandbox test Aadhaar/ABHA OTPs.
- **Controlled Scan & Share Counter Tests (`SHARE_PATIENT_PROFILE_701`, `SHARE_PATIENT_PROFILE_702`):** **BLOCKED ON EXTERNAL INFRASTRUCTURE & ROUTE/PATH VERIFICATION.**
  In addition to valid Sandbox gateway credentials, Scan & Share requires:
  1. A **public HTTPS backend callback URL (`ABDM_BRIDGE_URL`)** reachable from `dev.abdm.gov.in` (cannot point to `localhost`; `.env.abdm-test` has it blank and `server/.env` sets `https://api.medical365.in`),
  2. Successful Bridge URL registration (`PATCH /gateway/v3/bridge/url`, plus 5â€“15 min propagation),
  3. Facility **HIP registration** in ABDM Sandbox (`PUT /devservice/v1/bridges/addUpdateServices` or Sandbox HFR + `Hospital.abdm.hipId` saved on tenant),
  4. **Verification of `ABDM_CALLBACK_PATH` regex** (`server/src/modules/abdm/abdm.callbacks.js:23`) against ABDM Gateway's exact incoming path prefix (`/api/hiecm/patient-share/v3/share` vs `/patient-share/v3/share` â€” see Â§3.1 Finding #1),
  5. **ABHA PHR Sandbox Mobile App** on a phone to scan the counter QR and approve `"I Agree"`.

---

## 2. Verified Current ABDM Configuration Audit *(Zero Secrets Printed)*

Inspected safely in memory against `server/src/modules/abdm/abdm.config.js`, `server/.env`, and `server/.env.abdm-test`:

| Config Field | Value in `server/.env` | Value in `server/.env.abdm-test` | Readiness Assessment |
|---|---|---|---|
| `ABDM_ENV` | `sandbox` | `sandbox` | Correctly isolated from `production` (`config.validateSecurityStartup()` blocks mixing Sandbox/Prod URLs or `xCmId`). |
| `NODE_ENV` | `test` | `test` | **Attention:** Because `NODE_ENV=test` triggers `isLocalTestMode=true`, `server/.env` also defaults to blocking outbound calls! |
| `ABDM_BLOCK_OUTBOUND` | *(unset â†’ default blocked in `NODE_ENV=test`)* | `true` | Guard active in both files (`default-local-test-block` / explicit `true`). Must be explicitly set `false` **only** in a dedicated isolated Sandbox run. |
| Gateway Base URL (`ABDM_GATEWAY_BASE`) | `https://dev.abdm.gov.in/api/hiecm` | `https://dev.abdm.gov.in/api/hiecm` | Matches NHA HIE-CM v3 Sandbox root *(legacy fallback `https://dev.abdm.gov.in/gateway/v0.5/sessions` enabled only on V3 `404` in Sandbox)*. |
| ABHA Base URL (`ABDM_ABHA_BASE`) | `https://abhasbx.abdm.gov.in/abha/api` | `https://abhasbx.abdm.gov.in/abha/api` | Matches NHA ABHA v3 Sandbox root. |
| PHR Web Base URL (`ABDM_PHR_WEB_BASE`) | *(default)* `https://phrsbx.abdm.gov.in` | `https://phrsbx.abdm.gov.in` | Matches Sandbox Scan & Share QR target root (`share-profile?hip-id=...&counter-id=...`). |
| `ABDM_X_CM_ID` | `sbx` | `sbx` | Correct for ABDM Sandbox (`abdm` enforced for production). |
| Credentials (`ABDM_CLIENT_ID` / `ABDM_CLIENT_SECRET`) | Present (`set: true`, unverified live) | Present (`set: true`, unverified live) | Presence confirmed without reading/printing secrets. Live session authentication & WAF reachability remain unverified until `POST /gateway/v3/sessions` runs. |
| Token Vault (`ABDM_TOKEN_ENCRYPTION_KEY`) | Present (`format: hex256`, `valid: true`) | Present (`format: hex256`, `valid: true`) | Passes `AbdmLinkToken.validateEncryptionConfig()`. Ready for AES-256-GCM storage of `X-token`/`R-token`. |
| JWKS Verification (`ABDM_JWKS_URL`) | `https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs` | `https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs` | Syntax/HTTPS validated (`valid: true`). Note: `abdm.callbacks.js:120` checks `assertOutboundAllowed(jwksUrl)` and exchanges a Gateway token for `abdm.gov.in` JWKS fetches, so `ABDM_BLOCK_OUTBOUND=false` + valid creds are needed during callback testing. |
| Unsigned Callbacks Bypass (`ABDM_ALLOW_UNSIGNED_CALLBACKS`) | `false` | `false` | Secure fail-closed default preserved (`ABDM_CALLBACK_PUBLIC_KEY` unset; `ABDM_JWT_ISSUER`/`AUDIENCE` unset). |
| Callback / Bridge URL (`ABDM_BRIDGE_URL`) | `https://api.medical365.in` | `""` *(empty)* | `https://api.medical365.in` targets remote cloud host rather than local workstation `:3001`; `.env.abdm-test` leaves bridge unset. Requires dedicated public HTTPS URL routing to the active test backend for callback testing. |
| Shared Rate-Limit Store (`REDIS_URL` / `ABDM_RATE_LIMIT_STORE_MODULE`) | Unset (`multiInstanceMode: false`) | Unset (`multiInstanceMode: false`) | Acceptable for single-process Sandbox verification; external store required only for multi-worker/cluster mode. |
| Database Target (`MONGODB_URL`) | Shared / non-isolated *(never use for tests)* | Isolated `127.0.0.1:27018/hms_abdm_test` | Controlled Sandbox runs from local workstation **must** use isolated `127.0.0.1:27018/hms_abdm_test` (never shared Atlas). |

---

## 3. Critical Technical Findings Discovered in Code Audit *(No Code Modified)*

Before running NHA functional sign-off tests in Sandbox, review these 5 verified code-level findings (observed directly during Phase 6 file inspection):

1. **HIGH â€” Callback Path Regex vs HIE-CM v3 `/api/hiecm/...` Prefix Risk (`abdm.callbacks.js:23` vs NHA Workbook):**
   - NHA workbook (`SHARE_PATIENT_PROFILE_701`) lists the incoming Scan & Share webhook URL as `{{callback_url}}/api/hiecm/patient-share/v3/share`.
   - `server/src/modules/abdm/abdm.callbacks.js:23` mounts `ABDM_CALLBACK_PATH` as:
     `/^\/(?:(?:api\/)?(?:callbacks\/)?v3\/|v0\.5\/|hip\/|user-initiated-linking\/|consent\/v3\/|data-flow\/|patient-share\/)/`
   - That regex **does not match `/api/hiecm/...`** (it expects paths starting at `/v3/`, `/api/v3/`, `/patient-share/`, etc.). If ABDM Sandbox posts `/api/hiecm/patient-share/v3/share` directly onto `ABDM_BRIDGE_URL` (and no reverse-proxy rewrite strips `/api/hiecm`), requests will fall through to `tenantResolver` and fail with 404/tenant error. Confirm actual gateway path or update regex before live Scan & Share runs.
2. **HIGH â€” `VRFY_ABHA_306` Pre-Registration KYC Field Locking (`ReceptionDashboard.jsx:2662-2785`):**
   - `ReceptionDashboard.jsx` auto-populates `firstName`, `lastName`, `gender`, `dob`, `age`, `mobile` via `onApplyDemographics`, **but `intakeForm` inputs for `firstName`, `age`, etc. are not locked `readOnly`/`disabled` when `abdmPreReg?.verifiedAbha` is set**.
   - NHA workbook cases `VRFY_ABHA_101/201/102/202` & `VRFY_ABHA_306` require verified KYC fields (`Name`, `DoB/Age`, `Gender`) to be **non-editable**, while communication fields remain editable.
3. **MEDIUM â€” `getReadinessReport().readyForLiveTraffic` Ignores Outbound Guard (`abdm.config.js:367-376`):**
   - With `NODE_ENV=test`, `getReadinessReport()` currently reports `outboundGuardBlocked: true` AND `readyForLiveTraffic: true` simultaneously because `readyForLiveTraffic` does not check `!outboundGuard.blocked`.
4. **MEDIUM â€” Missing ABHA Address Policy Rules Checklist & `"ABHA address already exists."` Flow (`CRT_ABHA_112`, `AbdmSection.jsx:1718-1750`):**
   - UI renders suggestion chips and input box, whereas `CRT_ABHA_112` explicitly expects displaying the ABHA Address policy validation criteria (8â€“18 chars, max 1 `.`/`_`, start/end rules with green/red indicators) beside the field plus the `"ABHA address already exists."` option to proceed with existing vs create new.
5. **LOW â€” Exact Not-Found Copy & Create Shortcut (`VRFY_ABHA_303`, `AbdmSection.jsx:788`) & Partial Hindi Template (`CRT_ABHA_103`):**
   - `AbdmSection.jsx:788` prints `"No ABHA accounts were found for this mobile number."` instead of the exact NHA wording `"ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number."` + Create shortcut.
   - Consent `?language=hi` translates heading + 5 declarations while leaving `termsAndConditions` and worker/beneficiary confirmations English.

---

## 4. Sandbox Prerequisites Checklist (Ownership Split)

### A. What Medical365 Can Configure & Prepare Independently (Local / Admin Control)
- [ ] **Create Isolated Sandbox Runtime Config (`server/.env.abdm-sandbox`, never modifying `.env`):**
  - Target `MONGODB_URL=mongodb://127.0.0.1:27018/hms_abdm_test` (isolated `mongod` instance only), `PORT=3001`, `NODE_ENV=test`, `ABDM_ENV=sandbox`, `ABDM_X_CM_ID=sbx`, `ABDM_BLOCK_OUTBOUND=false`, `ABDM_ALLOW_UNSIGNED_CALLBACKS=false`, `ABDM_JWKS_URL=https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs`, and valid `ABDM_TOKEN_ENCRYPTION_KEY`.
- [ ] **Seed Platform Admin User in Isolated `hms_abdm_test`:**
  - `abdm.bridge.routes.js:23-36` restricts `/api/abdm/bridge/config|readiness|url|probe|verify|hospitals/:hospitalId/hip` strictly to users with `hospitalId: null` and role `superadmin` or `centraladmin`. Currently `hms_abdm_test` only has Receptionist + Patient accounts.
- [ ] **Verify/Resolve Code Gaps Before Certification Run (with prior approval):**
  - Verify `ABDM_CALLBACK_PATH` handles `/api/hiecm/...` prefix if sent by Sandbox Gateway; lock `Name`/`DoB`/`Age`/`Gender` after Pre-Reg ABHA auto-fill (`VRFY_ABHA_306`); add policy rules hints for `CRT_ABHA_112`; include `!outboundGuard.blocked` in `readyForLiveTraffic`.
- [ ] **Prepare Public HTTPS Ingress (Only for Scan & Share / Callback Tests `701` & `702`):**
  - Provision a public HTTPS endpoint (dedicated staging backend or controlled HTTPS tunnel forwarding to isolated `:3001`) and set it as `ABDM_BRIDGE_URL`. Never point local tests at production hosts.
- [ ] **Reset / Check Local OTP Quota & Fresh Test Patient (`hms_abdm_test`):**
  - Note Phase 5 left `5` `abdmotpquotas` docs for `Aarav Synthetic` (`patient:6b139d4ec911bd60f1fa5226`) + `reg_54ea...` (1-hour rate window). Wait for window expiry or create fresh synthetic test patients in `hms_abdm_test` before starting OTP batch runs.

### B. What Requires NHA / ABDM Sandbox Portal / Facility / Human Tester
- [ ] **Active NHA Sandbox API Credentials:** Validated `ABDM_CLIENT_ID` & `ABDM_CLIENT_SECRET` with ABHA V3 and HIE-CM V3 scopes active and reachable without CloudFront/WAF `403` blocks from test server IP.
- [ ] **Human-Owned Sandbox Test Credentials:**
  - Sandbox Aadhaar number(s) (both **with no existing ABHA** for `CRT_ABHA_105â€“114` / `VRFY_ABHA_403` and **with existing ABHA** for `VRFY_ABHA_404`).
  - Communication mobile number(s) (matching Aadhaar mobile for `CRT_ABHA_108`, different mobile for `CRT_ABHA_109`, unlinked mobile for `VRFY_ABHA_303`, multi-ABHA/linked mobile for `VRFY_ABHA_302â€“308`).
  - Sandbox 14-digit ABHA Number (`VRFY_ABHA_101/201`) and `@sbx` ABHA Address (`VRFY_ABHA_102/202`) + live human entry of 6-digit UIDAI/ABDM OTPs.
- [ ] **Sandbox Bridge URL & Facility HIP ID Registration (Required ONLY for `SHARE_PATIENT_PROFILE_701` & `702`):**
  - Register public `ABDM_BRIDGE_URL` with NHA Sandbox via `PATCH /api/abdm/bridge/url` (`PATCH /gateway/v3/bridge/url`) and allow 5â€“15 minutes for ABDM gateway propagation.
  - Register Sandbox HIP facility via `PUT /api/abdm/bridge/hospitals/:hospitalId/hip` (`PUT https://dev.abdm.gov.in/devservice/v1/bridges/addUpdateServices` with unique Sandbox `hipId`), or HFR Sandbox linkage. *(Do NOT invent an HIP ID; obtain/approve a unique Sandbox HIP ID for `Sun Hospital (Synthetic M1 Test)`).*
- [ ] **ABHA PHR Sandbox Mobile App:** Installed on a test phone signed in as the Sandbox test patient to scan `https://phrsbx.abdm.gov.in/share-profile?hip-id=<HIP_ID>&counter-id=OPD-COUNTER-1` (`701`) and `OPD-COUNTER-2` (`702`), tap `Get Token`, and tap `I Agree`.

---

## 5. Controlled Sandbox Test Execution Plan (Blocked & Partial Cases)

> **Execution Sequence Rule:** Run **Group A** (Connectivity & Bridge Sanity) first, then **Group B** (OTP & Verification Cases â€” 27 non-PASS cases), and only after HIP + HTTPS callback propagation complete **Group C** (`SHARE_PATIENT_PROFILE_701` & `702`). Never connect to shared Atlas or port `3000`.

### Group A: Controlled Pre-Flight Verification (`abdm-test` Sandbox Isolate `:27018 / :3001 / :5174`)
1. **Preflight Config & Connectivity Check:** As seeded Platform Admin on `:3001`, call `GET /api/abdm/bridge/config` and `GET /api/abdm/bridge/readiness` â†’ confirm `env: "sandbox"`, `outboundGuardBlocked: false`, `tokenEncryptionReady: true`, and `getGatewayToken` + `/v3/profile/public/certificate` return HTTP `200` without WAF `403`.
2. **Pre-Flight Bridge Callback Probe (Before Group C):** Call `GET /api/abdm/bridge/probe` â†’ confirm public HTTPS URL reaches Node `abdmCallbackHandler` (JSON `401`/`400`, not HTML).

### Group B: Aadhaar, Mobile, ABHA Number, ABHA Address & Tagging Plan

| Sequence & Case IDs | Preconditions | Exact UI Steps (`http://sunhospital.localhost:5174`) | Expected Sandbox API & UI Response | Evidence to Capture *(Redact All PII/OTPs/Tokens)* | Cleanup / Reset Actions |
|---|---|---|---|---|---|
| **B1. Create ABHA Flow (`CRT_ABHA_102`, `105`â€“`109`, `112`â€“`114`)** | Fresh synthetic patient `Test Enrol` (`Not Linked`); human Aadhaar **without ABHA** + two mobile numbers (`M_same` and `M_diff`). | 1. Open `Test Enrol` profile â†’ `Create ABHA` (`CRT_ABHA_102`).<br>2. Enter Sandbox Aadhaar + `M_diff`, accept Consent v1.4, click `Generate Aadhaar OTP` (`105`).<br>3. Wait `60s`, click `Resend OTP` (`1/2`), wait `60s`, click `Resend OTP` (`2/2`); confirm button disables at `2/2` (`106`).<br>4. Enter wrong OTP (`000000`) â†’ confirm error (`107`). Enter latest valid OTP â†’ `Verify OTP` (`107`, `109`).<br>5. In Step 3, test custom ABHA address + duplicate handle test (`112`) and verify `M_diff` OTP (`109`).<br>6. Repeat flow cleanly with `M_same` on a second synthetic patient to confirm `108` skips secondary mobile OTP.<br>7. On Verified card confirm 14-digit masked ABHA + address (`113`), then click `View ABHA Card` & `View ABHA QR` (`114`). | `create/start => 200` (`txnId` + masked mobile hint); resend `200` x2 then disabled/locked; invalid OTP rejected cleanly; `enrol/byAadhaar => 200`; `getCreateSuggestions => >=3`; `create/abha-address => 200`; card & QR PNG `200`. | Masked UI screenshots (Aadhaar/mobile/OTPs hidden or redacted), sanitized HAR showing `200`/`400` status codes, DB count & masked doc verify (`AbdmConsentAgreement`, `Patient.abdm.isVerified: true`, `0` plaintext OTPs/tokens). | Click `Unlink ABHA` (`POST /unlink`) before re-testing; clear temporary `AbdmTxn`/`AbdmOtpQuota` in `hms_abdm_test` if re-running same patient inside 60 mins. |
| **B2. Aadhaar Login (`VRFY_ABHA_401`â€“`405`)** | One Aadhaar **without** ABHA (`403`) + one Aadhaar **with** ABHA (`404`); synthetic unlinked patient `Test Login`. | 1. Open `Test Login` profile â†’ `Aadhaar Check` tab.<br>2. First test Aadhaar without ABHA + Consent v1.4 â†’ verify `ABDM-1114` switch banner to `Create ABHA` (`403`).<br>3. Switch to Aadhaar with existing ABHA â†’ verify Step 2 opens (`401`), wait 60s & test resend x2 + >2 lockout (`405`), submit wrong OTP (`402`), then submit valid OTP â†’ verify profile displayed, linked & card downloadable (`404`). | No-ABHA returns `accountExists: false` (`ABDM-1114`) switching tab; existing-ABHA returns `200` profile + card PNG; wrong OTP rejects cleanly; resend enforces 60s/2x cap. | Screenshots of `ABDM-1114` switch banner, resend timer, invalid OTP error, linked card + PNG card modal; network trace. | Unlink test patient via UI (`POST /unlink`); purge `AbdmTxn` & Consent rows inside `hms_abdm_test` when finished. |
| **B3. Find by Mobile (`VRFY_ABHA_302`â€“`308`, `CRT_ABHA_116`)** | 1 unlinked mobile (`303`) + 1 ABHA-linked mobile (`302`, `304`â€“`308`); synthetic Patient A & Patient B. | 1. On `Find by Mobile`, search unlinked mobile â†’ confirm empty message + no Step 2 (`303`).<br>2. Search linked mobile â†’ inspect masked radio list (`302`).<br>3. Select account, accept Consent, click `Send Recovery OTP` (`304`).<br>4. Test wrong OTP (`307`), then valid OTP â†’ confirm ONLY selected ABHA opened/linked to Patient A (`305`).<br>5. Re-run on Patient B (`308`) with SAME ABHA â†’ confirm `"already linked"` conflict rejection (`409`).<br>6. Open Intake `?view=intake`, run `Find by Mobile` verified ABHA (`306`) â†’ test `"Fill Verified Demographics into Form"` & duplicate returning-patient search (`CRT_ABHA_116`). | Search returns masked accounts list; wrong OTP blocked (`307`); valid OTP links Patient A (`305`); Patient B rejected (`409`) without creating duplicate UHID (`308`/`116`); Intake fills fields (`306`). | Screenshots of empty-mobile UI, radio account list, wrong OTP error, linked Patient A, conflict alert on Patient B (`409`), Pre-Reg auto-fill state. | `POST /unlink` on Patient A; delete any test `AbdmReviewAudit` rows created during mismatch tests in `hms_abdm_test`. |
| **B4. Link by 14-Digit ABHA Number & ABHA Address (`VRFY_ABHA_101`, `201`, `102`, `202`)** | Unlinked synthetic patient matching Sandbox ABHA holder demographics (or review override test). | 1. On `ABHA Number` tab, link with `AADHAAR_OTP` (`101`) â†’ Verify OTP â†’ Unlink â†’ re-link with `MOBILE_OTP` (`201`).<br>2. On `ABHA Address` tab, click `Check` on `@sbx` handle (`address/search`), then test both `AADHAAR_OTP` (`102`) & `MOBILE_OTP` (`202`). | Both auth methods retrieve full profile, enforce identity matching/manual review if mismatch, store encrypted X-token, & display card PNG. | Screenshots of `Check` status line (`ACTIVE`), both OTP flows completing, verified card, & sanitized network log. | Unlink ABHA after each mode permutation; ensure zero leftover `encryptedXToken` (`unlink` clears tokens). |
| **B5. Uniqueness Tagging (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`)** | Patient 1 linked with Sandbox ABHA + unlinked Patient 2 in `hms_abdm_test`. | 1. Inspect Patient 1 profile MRN + masked linked ABHA.<br>2. Attempt linking SAME Sandbox ABHA via `Aadhaar Check` / `ABHA Number` to Patient 2.<br>3. Open `?view=scan-share` â†’ `Mapping Safety Audit` â†’ `Run Mapping Audit`. | Patient 2 attempt returns `409` duplicate ABHA error; Audit returns `matched >= 1`, `duplicateInTenant: 0`, `crossTenantCollisions: 0`. | Screenshots of `409` duplicate block & non-zero `Run Mapping Audit` summary; DB uniqueness check. | Unlink Patient 1 when done. |

### Group C: Scan & Share Callback Plan (`SHARE_PATIENT_PROFILE_701` & `702`)
1. **Preconditions:** Public HTTPS `ABDM_BRIDGE_URL` registered & propagated; `Hospital.abdm.hipId` registered & `abdm.enabled: true` on `Sun Hospital (Synthetic M1 Test)`; `ABDM_BLOCK_OUTBOUND=false`; `ABDM_CALLBACK_PATH` verified compatible with Sandbox webhook path.
2. **Execution (`701`):**
   - Open `http://sunhospital.localhost:5174/reception/dashboard?view=scan-share` (`OPD-COUNTER-1`) â†’ confirm badge shows `HIP Registered` and official Scan & Share QR PNG renders.
   - Using ABHA PHR Sandbox App, scan `OPD-COUNTER-1` QR â†’ tap `Get Token` â†’ review profile & tap `I Agree`.
   - Observe incoming Gateway `POST .../share` webhook returning synchronous HTTP `200`, `AbdmInbox` processing `onPatientShare`, `POST /patient-share/v3/on-share` delivering counter token + 60-min expiry back to PHR App, and queue table showing patient row + MRN/token.
3. **Execution (`702` Revisit Permutations):**
   - **702a (Same ABHA, Same Counter `OPD-COUNTER-1` within 60m):** Re-scan `OPD-COUNTER-1` QR â†’ confirm `onPatientShare` reuses active queue/token without creating duplicate queue row or duplicate patient UHID.
   - **702b (Same ABHA, Different Counter `OPD-COUNTER-2`):** Switch counter to `OPD-COUNTER-2`, scan `OPD-COUNTER-2` QR â†’ confirm new token number & queue entry associated with existing UHID (`SYNTH-M1-...`).
   - **702c (Changed ABHA Address Revisit):** Update/scan with alternate PHR ABHA address sharing same ABHA number â†’ confirm existing UHID updates `abdm.abhaAddress` instead of registering a duplicate patient.
4. **Evidence & Cleanup:** Capture Counter QR screenshot, PHR App token screenshot, Queue UI screenshot (all redacting raw mobile/ABHA strings as appropriate), `AbdmInbox` + `AbdmScanShareQueue` DB states, and clean up temporary `AbdmInbox`, `AbdmScanShareQueue`, `AbdmReviewAudit`, and `User.abdm` state inside isolated `hms_abdm_test` after exporting test artifacts.
