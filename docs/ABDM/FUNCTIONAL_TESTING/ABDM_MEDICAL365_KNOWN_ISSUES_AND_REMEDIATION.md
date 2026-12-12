# Known Issues, Open External Dependencies & Remediation Plan — Medical365 HMS

| Document Metadata | Value |
| :--- | :--- |
| **Document Version** | `1.0` |
| **Date** | `2026-12-10` |
| **Product** | Medical365 HMS (M1 ABHA, M2 HIP, M3 HIU) |
| **Primary Sandbox Facility** | **Pacific Hospital** (HIP ID: `IN0810041464`, BTH Jaipur, Rajasthan 302017) |
| **Gateway / Bridge** | `https://dev.abdm.gov.in/api/hiecm` (`X-CM-ID: sbx`) / `https://api.medical365.in` |

---

## 1. Path to Supervised Live Sandbox & M3-H Readiness

```mermaid
flowchart LR
    P1["Resolve Runtime Env & SMS Config\n(ISS-01: ABDM_MOCK_LINK_TOKEN=false,\nPersist HIP IN0810041464)"] --> P2["NHA Sandbox Investigations\n(ISS-02 PHR AS-1310,\nISS-06 Swagger YAML,\nISS-07 Gateway/Peer JWKS)"]
    P3["Infra & Repo Hygiene\n(ISS-04 Redis Driver/URL,\nISS-05 Atlas Index --apply,\nISS-08 Archive Postman HAR,\nISS-09 ESLint, ISS-10 M3-G Re-Audit)"] --> P4["Phase M3-H Supervised E2E\nLive M1 OTP + Scan & Share\nM2 HIP <-> M3 HIU Cross-Push\nLive Playwright Multi-Role Check"]
```

---

## 2. Detailed Issue & Remediation Register

### `ISS-01` — Medical365 UI SMS Deep-Link `HTTP 409 Conflict` & `Local Mock Mode` Fallback
- **Severity:** **HIGH** (Blocks live Sandbox UI demonstration of M2 `sms/notify2`)
- **Description:** Triggering SMS Deep-Link from the Medical365 HMS UI (`HipSmsDeepLinkModal.jsx` -> `POST /api/abdm/hip/patients/:patientId/sms-notify`) displayed **`Acknowledged (Local Mock Mode)`** and **`SMS deep-link queued (Local Mock Mode)`**, while Chrome DevTools recorded **`HTTP 409 Conflict`**.
- **Root Cause:**
  - *Confirmed in Code (`Local Mock Mode`):* `isMockLinkTokenEnabled` (`hipGateway.adapter.js:142-149`) returns `true` whenever `ABDM_MOCK_LINK_TOKEN === 'true'` outside `production`, causing `sendSmsDeepLink` (`hipLinking.service.js:963-1000`) to skip calling Gateway and return `200 { mocked: true }`.
  - *Confirmed in Code (`HTTP 409 Conflict`):* Returned deterministically under three triggers (`hipLinking.service.js:901-961`, `abdmHip.controller.js:46`): (1) `ABDM_NOT_ENABLED` (`hospital.abdm.enabled` false or `hipId` absent), (2) `SMS_NOTIFY_DUPLICATE` concurrent in-flight lock (`inFlightSmsKeys`), or (3) `SMS_NOTIFY_DUPLICATE` 30-second cooldown while an earlier `HipSmsNotification` stays `REQUESTED` without receiving `/patients/sms/on-notify`.
  - *Unconfirmed on Deployed Host:* Which specific one of the three `409` conditions triggered in the tester's DevTools browser session (requires archiving the exact `409` HTTP response body / HAR).
- **Current Impact:** Live Sandbox UI SMS Deep-Link is **`FAIL / NOT VERIFIED`**.
- **Evidence:** Prompt Section 5D; `server/src/modules/abdmHip/hipLinking.service.js:895-1051`, `hipGateway.adapter.js:142-149,621-633`, `abdmHip.controller.js:46`, `client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx:188-210`; `0` occurrences of `IN0810041464` in repo seed files.
- **Remediation:**
  1. Ensure staging/Sandbox target server configures `ABDM_MOCK_LINK_TOKEN=false` and `ABDM_MOCK_CARE_CONTEXT_LINK=false`, and persists `Hospital.abdm = { enabled: true, hipId: 'IN0810041464' }` for Pacific Hospital.
  2. Verify Bridge webhook (`https://api.medical365.in`) receives `/patients/sms/on-notify` so `REQUESTED` rows transition cleanly instead of tripping 30s `409` cooldowns on retries.
  3. Capture and archive the HTTP `202` + callback JSON / screenshot in `docs/ABDM/`.
- **Responsible Dependency:** **Medical365** (runtime env, facility DB config, HAR capture) + **NHA Sandbox** (async callback delivery verification).
- **Verification Criteria:** UI displays `Queued / Pending Callback` (`HTTP 202`, zero `Local Mock Mode`), Gateway returns `202`, and `/patients/sms/on-notify` transitions `HipSmsNotification` to `ACKNOWLEDGED`.

---

### `ISS-02` — ABHA PHR Application Login Failure: `AS-1310 — User not found`
- **Severity:** **HIGH** (Blocks patient-facing Scan & Share and PHR consent testing)
- **Description:** Test user login to the ABHA PHR application failed with **`AS-1310 — User not found`**.
- **Root Cause:** **UNCONFIRMED (Investigation Open).** Repository inspection confirms zero local logs for `AS-1310`. *Unconfirmed Hypothesis:* Possible mismatch between ABHA accounts registered in Production (`phr.abdm.gov.in`) vs Sandbox (`phrsbx.abdm.gov.in`) or test account provisioning state in NHA Sandbox PHR directory — **not yet proven**.
- **Current Impact:** Blocks live Scan & Share QR scanning (`SHARE_PATIENT_PROFILE_701/702`), ABHA address PHR login (`VRFY_ABHA_102/202`), and live M2/M3 consent approval via PHR App.
- **Evidence:** Prompt Section 5E (`AS-1310 — User not found`); `abdm-ft/ABDM_M1_UI_TEST_REPORT.md` marking PHR scan steps `BLOCKED`.
- **Remediation:** Confirm with NHA Sandbox support whether the test ABHA address/account is provisioned inside Sandbox `phrsbx.abdm.gov.in`, or create a dedicated Sandbox ABHA account via Sandbox ABHA enrollment APIs before executing Scan & Share / Consent flows.
- **Responsible Dependency:** **NHA Sandbox** (PHR test directory guidance) & **Medical365** (QA test account verification).
- **Verification Criteria:** Successful test user login on Sandbox PHR App and successful scan of `https://phrsbx.abdm.gov.in/share-profile?hip-id=IN0810041464&counter-id=OPD-COUNTER-1` delivering signed webhook to Bridge.

---

### `ISS-03` — End-to-End HIP-to-HIU (M2 ↔ M3) Live Sandbox Interoperability Pending
- **Severity:** **HIGH** (Core M3 Milestone live sign-off dependency)
- **Description:** While M3-D/E and M3-F passed independent read-only offline security audits and `Wei25519` byte-for-byte reference vector verification (`M3E-VEC-01`), actual live Gateway exchange (`consent/v3` + `data-flow/v3`) and cross-push from an external Sandbox HIP (or Pacific Hospital M2 HIP) to `https://api.medical365.in/api/abdm/m3/data-push` have not yet executed.
- **Root Cause:** Project roadmap intentionally gated live Sandbox/Atlas execution behind **Phase M3-H** pending prior M1/M2 stabilization and M3 security audits.
- **Current Impact:** M3 cannot be claimed `SANDBOX VERIFIED` or `END-TO-END VERIFIED`.
- **Evidence:** `docs/ABDM_M3/M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md`, `M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md`, `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`.
- **Remediation:** Execute **Phase M3-H** end-to-end test protocol against NHA Sandbox with Pacific Hospital (`IN0810041464`) and an external Sandbox HIP/HIU peer.
- **Responsible Dependency:** **Medical365** + **NHA Sandbox** + **External HIP** / **External HIU**.
- **Verification Criteria:** Recorded Sandbox Consent Init -> PHR Grant -> Artefact Fetch -> HI Request -> Live `POST /api/abdm/m3/data-push` decrypt (`202` -> `RECEIVED`) -> `/health-information/notify` (`COMPLETED`) -> FHIR R4 viewer display.

---

### `ISS-04` — Redis Driver & Multi-Instance Configuration Requirements
- **Severity:** **MEDIUM-HIGH** (Deployment / Cluster Scale Gate)
- **Description:** `server/src/modules/abdm/abdm.redisStore.js` implements Lua-atomic shared rate limiting, M3 peer `jti` replay protection (`m3:jti:<sha256>`), and distributed worker locks, and `validateSecurityStartup()` fails closed (`exit 1`) in multi-instance production (`ABDM_MULTI_INSTANCE=true` / `WEB_CONCURRENCY > 1` / PM2 cluster) if missing. However, live Redis client packages (`ioredis` / `redis`) and `ABDM_REDIS_URL` remain an infrastructure deployment dependency (currently single-instance memory fallback only in non-cluster local).
- **Root Cause:** Confirmed in `abdm.redisStore.js:51-84` and `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md` (`P2-3A`).
- **Current Impact:** Works safely on single-instance deployments; clustering via PM2 without Redis driver + URL intentionally aborts startup (`exit 1`) rather than silently weakening security.
- **Evidence:** `server/src/modules/abdm/abdm.redisStore.js`, `server/src/modules/abdm/abdm.config.js:387`, `server/test/test_abdm_phase2_p2.js` (`P2-3A`).
- **Remediation:** Install `ioredis` (or `redis`) in `server/package.json` if scaling horizontally, configure `ABDM_REDIS_URL` (`redis://` or `rediss://`) and `ABDM_RATE_LIMIT_STORE_MODULE=./src/modules/abdm/abdm.redisStore.js`, and verify against live Redis before enabling PM2 cluster mode.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Boot with `ABDM_MULTI_INSTANCE=true` succeeds cleanly against live Redis and cross-worker OTP / JTI / worker lock tests pass.

---

### `ISS-05` — MongoDB Atlas ABHA Unique-Index Migration Not Yet Applied
- **Severity:** **MEDIUM-HIGH** (Multi-Tenant 1:1 Data Integrity in Live Atlas)
- **Description:** `User` and `ClinicPatient` partial unique ABHA indexes (`{ hospitalId: 1, 'abdm.abhaNumber': 1 }`, `{ hospitalId: 1, 'abdm.abhaAddress': 1 }`, `{ clinicId: ... }` with `{ $type: 'string', $gt: '' }`, plus `hms_hospital_*` tenant DBs) and migration script `server/scripts/migrate-abdm-unique-indexes.js` have been validated in **dry-run/test mode** only; `--apply` has NOT been executed against production MongoDB Atlas.
- **Root Cause:** Strict safety boundary prohibiting live production database mutations prior to maintenance sign-off.
- **Current Impact:** Live Atlas may still hold legacy sparse/non-partial or missing indexes until `--apply` runs cleanly (`tenantDb.js` configures `autoIndex: false`).
- **Evidence:** `server/scripts/migrate-abdm-unique-indexes.js`, `server/src/db/tenantDb.js`, `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`.
- **Remediation:** Run dry-run audit against Atlas (`node server/scripts/migrate-abdm-unique-indexes.js`), resolve any historical duplicate ABHA records if flagged, then execute `--apply` in a controlled window and verify `AbdmM3*` TTL + partial-unique indexes in Atlas.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Zero conflicting global single-field unique ABHA indexes, verified partial-unique & TTL indexes across Master + all `hms_hospital_*` DBs.

---

### `ISS-06` — Remaining Sandbox Swagger Contract Confirmations (`M3-H` OpenAPI Lock)
- **Severity:** **MEDIUM** (Interoperability Schema Risk)
- **Description:** Several ABDM HIE-CM v3 fields exhibit minor schema variations across NHA public docs/revisions and remain flagged in source code as pending live Sandbox OpenAPI YAML confirmation:
  1. Receipt notification (`POST /data-flow/v3/health-information/notify`): `statusResponses` vs `careContextStatus`, canonical `hiStatus` success literal (`VALID` vs `OK`), optionality of `notifier`, `consentId`, and `hipId`.
  2. Consent init (`POST /consent/v3/request/init`): `requester.identifier.type` (`REGNO` vs `NMC`), exact `purpose.refUri`.
  3. Gateway `consent.signature` cryptographic key/algorithm on `/consent/v3/on-fetch` (`signatureVerificationStatus: 'UNVERIFIED_PENDING_SANDBOX_LOCK'`).
  4. Bridge callback URL path variants without `/v3/` or with `/api/hiecm/` prefixes.
- **Root Cause:** Intentional anti-hallucination engineering policy (`M3_API_MAPPING.md:151`, `m3.gateway.service.js`, `m3.callback.service.js`) waiting on official NHA Sandbox OpenAPI specification.
- **Current Impact:** Potential HTTP `400` validation rejections from Sandbox Gateway if NHA Sandbox strictly enforces the alternate enum/key name.
- **Evidence:** `docs/ABDM_M3/M3_API_MAPPING.md:151,226`, `M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md`.
- **Remediation:** Request / inspect official NHA Sandbox HIE-CM v3 OpenAPI YAML and test live calls in Phase M3-H, locking exact field names and consent signature verification.
- **Responsible Dependency:** **NHA Sandbox** (OpenAPI YAML & signing spec) + **Medical365** (final field lock).
- **Verification Criteria:** Live Sandbox Gateway returns `HTTP 202` on `/consent/v3/request/init` & `/data-flow/v3/health-information/notify` and gateway `consent.signature` verifies cryptographically.

---

### `ISS-07` — Gateway Callback & Peer Data-Push JWT / JWKS Configuration Dependencies
- **Severity:** **MEDIUM** (Live Runtime Blocking Safeguard)
- **Description:** Production/Staging startup & request handling strictly fail closed (`503`) unless:
  1. `ABDM_JWKS_URL` (or `ABDM_CALLBACK_PUBLIC_KEY`), `ABDM_JWT_ISSUER`, and `ABDM_JWT_AUDIENCE` match live NHA Gateway signing tokens.
  2. M3 `POST /api/abdm/m3/data-push` receives separate non-empty `ABDM_M3_DATA_PUSH_JWKS_URL` (or `PUBLIC_KEY`), `ISSUER`, `AUDIENCE`, `ALLOWED_CLIENTS`, plus confirmation whether sending HIPs attach unique `jti` per push vs reusing OAuth2 session tokens (`ABDM_M3_DATA_PUSH_ENFORCE_JTI`).
- **Root Cause:** Intentional fail-closed C1/HIGH-AUTH-01 security remediation (`m3.config.js`, `abdm.callbacks.js`).
- **Current Impact:** Live M3 `/data-push` rejects all pushes (`503 DATA_PUSH_AUTH_UNCONFIGURED`) until peer trust metadata is provisioned.
- **Evidence:** `server/src/modules/abdm/m3/m3.config.js`, `abdm.config.js:310-328,397-405`, `M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md`.
- **Remediation:** Confirm exact Gateway & Peer HIP Bearer token headers/claims (`kid`, `iss`, `aud`, `azp`/`clientId`, `jti`) during NHA Sandbox onboarding and populate server `.env` securely.
- **Responsible Dependency:** **NHA Sandbox** + **External HIP** + **Medical365**.
- **Verification Criteria:** Live signed Gateway callbacks & Peer HIP `/data-push` requests verify cleanly without lowering security checks.

---

### `ISS-08` — Unarchived Sandbox Postman Exports & Hardcoded Facility Check Gaps
- **Severity:** **LOW-MEDIUM** (Documentation & Audit Traceability Gap)
- **Description:** Direct Postman tests for `gateway/v3/sessions`, Bridge Services returning Pacific Hospital (`IN0810041464`), and `sms/notify2` were executed externally, and DevTools `409` on UI SMS was observed externally, but none of those raw Postman JSON exports, HAR files, or callback logs are archived inside `postman/` or `docs/ABDM/`.
- **Root Cause:** Repository contains only local M1 Phase 1A Postman collection (`postman/Medical365_ABDM_M1_Phase1A.postman_collection.json`).
- **Current Impact:** Reviewer cannot independently inspect raw `REQUEST-ID`, HTTP status codes, or response payloads for external Postman runs (`EVD-SBX-03` remains `NOT VERIFIED`).
- **Evidence:** Inspection of `postman/`, `abdm-ft/`, `.playwright-mcp/`, and codebase `grep` for `IN0810041464` (`0` hits in non-secret repo files).
- **Remediation:** Export sanitized Postman M2/Gateway collections and archived Sandbox JSON captures/DevTools HAR logs (secrets stripped) into `docs/ABDM/SANDBOX_ARCHIVES/`.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Archived sanitized request/response logs match every reported `EVD-SBX-*` item.

---

### `ISS-09` — Frontend ESLint Findings (`25` Problems Across `11` Client Files)
- **Severity:** **LOW** (Code Hygiene — Non-Breaking)
- **Description:** While Vite builds cleanly (`1,407` modules, Exit `0`), ESLint across the 11 recently touched client files returned `Exit 1` (`22` errors, `3` warnings), involving `react-hooks/set-state-in-effect` / `exhaustive-deps` (`AbdmSection.jsx:183,197`), `react-refresh/only-export-components` (`AbdmHiuPage.jsx:8`), and pre-existing hooks/vars in `AbdmHiuDashboard.jsx`, `DashboardLayout.jsx`, `RoleDashboard.jsx`, and `Mainroutes.jsx`.
- **Root Cause:** Pre-existing/residual lint findings verified during post-P2 check.
- **Current Impact:** No build or runtime impact; fails strict CI lint gate until cleaned.
- **Evidence:** `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md` (`EVD-OFF-03A`).
- **Remediation:** Refactor `AbdmSection.jsx` reset effects / export utility from `AbdmHiuPage.jsx` cleanly without breaking behavior.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** `eslint` across all ABDM client files returns `0` errors.

---

### `ISS-10` — Pending Independent Re-Audit Sign-Off for `LOW-M3G-01..03` & Post-Audit Test Additions
- **Severity:** **LOW** (Governance Gate)
- **Description:** M3-G independent audit issued `APPROVED WITH CONDITIONS` for `LOW-M3G-01..03`. All 3 were fixed and reported in `M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md`, alongside subsequent P2 edits & tests (`M3B-P05-01`, `M3F-25`, `M3G-P*`), awaiting final independent sign-off before M3-H live promotion.
- **Root Cause:** Documentation/re-audit sequencing.
- **Current Impact:** Process gate only; tests already pass (`24/24`).
- **Evidence:** `docs/ABDM_M3/{M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md}`.
- **Remediation:** Perform quick read-only independent re-audit alongside M3-H live testing sign-off.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Updated `APPROVED` status recorded in `docs/ABDM_M3/`.

---

### `ISS-11` — Client Login DTO Omission of `_roleData` for Strict `'admin'` / Custom DB Roles
- **Severity:** **LOW** (UX Visibility Edge Case)
- **Description:** Backend `verifyToken` hydrates `req.user._roleData.permissions`, whereas `/api/auth/login` response returns top-level `user.permissions` without `_roleData`. Consequently, `abdmAccess.js` (`LOW-M3G-02` fix requiring `_roleData` for custom/generic `'admin'` roles) hides M3 UI buttons for strictly `'admin'` custom DB roles (core clinical/hospitaladmin/clinicadmin/patient roles do NOT depend on `_roleData` and work normally; backend `authorizeM3` stays authoritative).
- **Root Cause:** Confirmed in `docs/ABDM_M3/M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md` Section 5.2.
- **Current Impact:** Generic `'admin'`/custom-permission DB roles see restricted M3 UI controls unless `_roleData` is included in login/profile DTOs.
- **Evidence:** `M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md:95`.
- **Remediation:** Hydrate sanitized `_roleData: { name, permissions, hospitalId }` in auth login/profile DTO when custom ABDM roles are assigned in production.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Custom ABDM roles render identically across UI (`abdmAccess`) and API (`authorizeM3`).

---

### `ISS-12` — Legacy Unsigned Callback Test Fixtures (`test_abdm_bundle_integration.js`)
- **Severity:** **INFO / LOW** (Stale Test Fixtures Only)
- **Description:** `server/test/test_abdm_bundle_integration.js` finishes `19 PASSED, 3 FAILED` because 3 legacy tests hit `/v0.5/users/auth/on-init` without Bearer JWTs, triggering HTTP `401 Missing bearer token`.
- **Root Cause:** Deliberate security enforcement (`ABDM_ALLOW_UNSIGNED_CALLBACKS=false` default); test fixture predates mandatory callback JWT verification.
- **Current Impact:** Expected failure confirming unsigned webhooks are blocked; must never be "fixed" by disabling callback JWT auth.
- **Evidence:** `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`, `M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md`.
- **Remediation:** Archive/retire legacy fixture or update its 3 assertions to expect `401` on unsigned requests and `202` with signed test JWTs.
- **Responsible Dependency:** **Medical365**.
- **Verification Criteria:** Suite passes without weakening callback security.

---

## 3. Abbreviations & ABDM Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), DB (Database), DTO (Data Transfer Object), E2E (End-to-End), ESLint (ECMAScript Linter), HAR (HTTP Archive), HIP (Health Information Provider), HIU (Health Information User), HMS (Hospital Management System), JWKS (JSON Web Key Set), JWT (JSON Web Token), NHA (National Health Authority), PHR (Personal Health Record), PM2 (Process Manager 2), RBAC (Role-Based Access Control), TTL (Time-To-Live), UI (User Interface), YAML (YAML Ain't Markup Language).
- **Glossary Highlights:**
  - *`AS-1310`*: External ABHA PHR application error string reported as `"AS-1310 — User not found"` during test login; root cause remains unconfirmed pending NHA Sandbox support check.
  - *`ABDM-9999`*: ABDM Gateway dependent-service error code that `abdmHip.controller.js` elevates safely to HTTP `502 Bad Gateway` with masked diagnostic metadata.

---

## 4. References

1. `ABDM_PHASE2_P2_IMPLEMENTATION_REPORT.md`
2. `docs/ABDM_M3/{M3_API_MAPPING.md, M3_PHASE_DE_M3E_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_F_ROUND2_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_FINAL_INDEPENDENT_AUDIT.md, M3_PHASE_G_LOW_FINDINGS_REMEDIATION_REPORT.md}`
3. `server/src/modules/abdm/{abdm.config.js, abdm.redisStore.js, abdm.callbacks.js}`
4. `server/src/modules/abdmHip/{hipLinking.service.js, hipGateway.adapter.js, abdmHip.controller.js}`
5. `server/scripts/migrate-abdm-unique-indexes.js`
6. `server/test/test_abdm_bundle_integration.js`
