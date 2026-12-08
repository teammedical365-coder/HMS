# Medical365 HMS — ABDM HIE-CM v3 M1 Phase 2.2 Implementation Report

**Date:** 2026-12-03
**Branch:** `main`
**Scope:** Approved Phase 2.2 remediation patches from [PHASE_2_1_2_INDEPENDENT_AUDIT_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_1_2_INDEPENDENT_AUDIT_REPORT.md) (`SEC-06`, `SEC-07`, `abdmCallbackLimiter` shared store, `server.js` dotenv hygiene). Phase 3 was **not** started and zero live functional/Atlas/Sandbox operations were performed.

---

## 1. Files Inspected

### Backend & Configuration Inspected
- [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js)
- [server/package.json](file:///d:/Medical365%20Project/HMS/server/package.json)
- [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js)
- [server/src/middleware/auth.middleware.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/auth.middleware.js)
- [server/src/modules/abdm/abha.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.routes.js)
- [server/src/modules/abdm/abha.controller.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.controller.js)
- [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js)
- [server/src/modules/abdm/abdm.callbacks.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js)
- [server/test/test_abdm_m1_phase2.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2.js)
- [server/test/test_abdm_m1_phase2_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_1.js)
- [server/test/test_abdm_m1_phase2_1_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_1_1.js)

### Frontend Inspected
- [client/package.json](file:///d:/Medical365%20Project/HMS/client/package.json)
- [client/src/pages/patient/UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx)
- [client/src/pages/patient/ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx)
- [client/src/components/abdm/AbdmSection.jsx](file:///d:/Medical365%20Project/HMS/client/src/components/abdm/AbdmSection.jsx)

---

## 2. Files Changed

### Source Modified / Created
1. [server/src/middleware/rateLimiter.js](file:///d:/Medical365%20Project/HMS/server/src/middleware/rateLimiter.js) — Separated HTTP flood protection (`abdmOtpResendFloodLimiter` / `getAbdmOtpResendFloodLimiter()` counting ALL attempts) from successful business resend quota (`abdmOtpResendLimiter` with `skipFailedRequests: true` and mock-safe `res.once` guard), added `resetAbdmOtpResendKey()`, and exported `buildAbdmStore`.
2. [server/src/modules/abdm/abha.routes.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.routes.js) — Mounted `abdmOtpResendFloodLimiter` (instantiated at router init) immediately ahead of `abdmOtpResendLimiter` on `POST /link/resend` and `POST /create/resend`.
3. [server/src/modules/abdm/abha.service.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abha.service.js) — Updated `_clearOtpQuotaScope()` (invoked upon successful `verifyCreate` / `verifyLink`) to reset ONLY the verified `resend:${hospitalId}:${flow}:${patientId}` key in `abdmOtpResendLimiter`; aligned in-memory `syncTxnLastSentAt` so completed `VERIFIED`/`CONSUMED` transactions do not re-seed stale cooldowns after verified reset.
4. [server/src/modules/abdm/abdm.callbacks.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js) — Wired `abdmCallbackLimiter` to `buildAbdmStore('abdm_callback')` and added standalone startup validation via `validateAbdmRateLimiterConfig()`.
5. [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js) — Replaced CWD-dependent `require('dotenv').config()` with explicit deterministic `loadServerEnvironment()` (`DOTENV_CONFIG_PATH` -> `path.resolve(__dirname, '.env')` -> CWD `.env`, `override: false`, zero values logged).
6. [client/src/utils/abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js) *(New)* — Shared frontend RBAC capability helper `canAccessAbhaForUser(user)` aligned with `abha.controller.js`.
7. [client/src/pages/patient/ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx) — Refactored inline ABHA role logic to consume shared `canAccessAbhaForUser(currentUser)`.
8. [client/src/pages/patient/UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx) — Applied shared `canAccessAbhaForUser(currentUser)`, added role-gated `fetchAbhaStatus(resolvedPatientId)` (short-circuiting on `!canAccessAbha` and hiding on `401`/`403`), and gated `<AbdmSection>` behind `{abhaVisible && patientData?._id}`.

### Tests & Documentation Added / Updated
9. [server/test/test_abdm_m1_phase2_1_1.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_1_1.js) — Added explicit `ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha'` in the two `ABDM_ENV=production` `server.js` subprocess env fixtures (matching `test_abdm_m1_phase2_1.js`) now that `server.js` deterministically loads `server/.env` from any CWD; zero assertions altered or relaxed.
10. [server/test/test_abdm_m1_phase2_2.js](file:///d:/Medical365%20Project/HMS/server/test/test_abdm_m1_phase2_2.js) *(New)* — 8-test isolated verification suite covering all Phase 2.2 changes and HMS regression paths.
11. [docs/ABDM_M1/PHASE_2_2_IMPLEMENTATION_REPORT.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/PHASE_2_2_IMPLEMENTATION_REPORT.md) *(New)*, [docs/ABDM_M1/IMPLEMENTATION-LOG.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/IMPLEMENTATION-LOG.md), and [docs/ABDM_M1/SECURITY-REVIEW.md](file:///d:/Medical365%20Project/HMS/docs/ABDM_M1/SECURITY-REVIEW.md).

---

## 3. Resolution Details

### 3.1 `SEC-06` — OTP Resend Rate Limiting
- **Separated Abuse Flood Protection vs Business Quota:**
  - `abdmOtpResendFloodLimiter` (`windowMs: 15m`, `max: 10` configurable via `ABDM_OTP_RESEND_FLOOD_MAX`, `skipFailedRequests: false`, key `resend_flood:${hid}:${flow}:${scopeTarget}`) runs before `abdmOtpResendLimiter` on `/create/resend` and `/link/resend` alongside `abdmOtpGenerateUserLimiter`, hard-capping repeated HTTP flood spam regardless of response status.
  - `abdmOtpResendLimiter` (`windowMs: 30m`, `max: 2`, `skipFailedRequests: true`, key `resend:${hid}:${flow}:${scopeTarget}`) tracks only successful (`2xx/3xx`) resends so cooldown rejections (`429 Please wait Xs`), terminal `FAILED` (`409`), `EXPIRED` (`410`), validation errors (`400`), or downstream ABDM failures (`502`) do not burn legitimate resend allowance.
- **Scoped Key Reset on Successful OTP Verification:** `abhaService._clearOtpQuotaScope()` invokes `resetAbdmOtpResendKey({ hospitalId, flow, patientId, sessionId, txnId })` only after OTP verification + patient persistence succeed, clearing ONLY the matching `resend:${hospitalId}:${flow}:${target}` key while leaving flood keys, other flows, other patients, and other tenants intact. Failed verifications never reset quota or limiter keys.
- **Preserved Guarantees:** 60-second cooldown, max 2 resends per transaction, 30-minute lockout, `txnId`-swap immunity, concurrency safety, and `FAILED`/`EXPIRED` atomic DB guards remain enforced in `abha.service.js` and `AbdmOtpQuota`.

### 3.2 `SEC-07` — Frontend Role-Based ABDM Access
- Created shared [client/src/utils/abdmAccess.js](file:///d:/Medical365%20Project/HMS/client/src/utils/abdmAccess.js) matching backend `abha.controller.js:authorizeAbhaAccess`: explicitly blocks `accountant`, `pharmacist`, `lab*`, `patholog*`, `phlebotom*`, `sample*`, `billing`, `cashier`, `otmanager`, `doctorassistant`, hospital-scoped `superadmin`/`centraladmin` impersonation, and unprivileged custom roles while preserving access for `doctor`, `clinic doctor`, `hospitaladmin`, `resident`, `reception`, `nurse`, `patient`, authorized `admin`, and custom roles with `abdm_manage` / `abha_manage` / `visit_intake` / `visit_diagnose` / `appointment_manage`.
- Applied `canAccessAbhaForUser(currentUser)` uniformly across both [ClinicPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/ClinicPatientProfile.jsx) and [UnifiedPatientProfile.jsx](file:///d:/Medical365%20Project/HMS/client/src/pages/patient/UnifiedPatientProfile.jsx), preventing denied staff from seeing `<AbdmSection>` or firing `abdmAPI.getStatus` calls from the UI while preserving authoritative backend `403` enforcement.

### 3.3 Callback Rate Limiter (`abdmCallbackLimiter`) Shared Store
- Wired `abdmCallbackLimiter` in [server/src/modules/abdm/abdm.callbacks.js](file:///d:/Medical365%20Project/HMS/server/src/modules/abdm/abdm.callbacks.js) to `store: buildAbdmStore('abdm_callback')` and validated shared-store config on module load via non-instantiating `validateAbdmRateLimiterConfig()`.
- Preserved `windowMs: 60 * 1000`, `limit: 600` (overridable via `ABDM_CALLBACK_RATE_LIMIT_MAX`), zero duplicate startup stores, and all existing `verifyAbdmCallback` (`X-CM-ID`, JWKS/PEM JWT signatures, `15m` replay check, `REQUEST-ID`, `AbdmInbox` `11000` idempotency) controls.

### 3.4 Dotenv Configuration Hygiene (`server/server.js`)
- Added `loadServerEnvironment()` in [server/server.js](file:///d:/Medical365%20Project/HMS/server/server.js) checking `DOTENV_CONFIG_PATH` -> `path.resolve(__dirname, '.env')` -> `path.resolve(process.cwd(), '.env')` with `override: false`. Ensures deterministic loading whether launched from `server/`, repo root, PM2, or custom container secret paths without overwriting container-injected env vars or printing any environment values.

---

## 4. Verification, Build & Test Results

### Syntax & Frontend Build Checks
- `node --check` passed (**9 / 9** Phase 2.2 modified backend & test JS files + dynamic ESM import check of `client/src/utils/abdmAccess.js`).
- `client` Vite production build (`npm run build` in `client/`): **PASSED** (`1385 modules transformed`, exit code `0`, `UnifiedPatientProfile` & `ClinicPatientProfile` & `abdmAccess.js` bundled cleanly).
- ESLint (`npx eslint src/utils/abdmAccess.js src/pages/patient/ClinicPatientProfile.jsx src/pages/patient/UnifiedPatientProfile.jsx`): `0` issues on `abdmAccess.js` and `0` new issues introduced on modified lines; pre-existing React hook/unused-var lint errors in `UnifiedPatientProfile.jsx` / `ClinicPatientProfile.jsx` were left untouched per strict no-unrelated-refactor rules.

### Automated Isolated Test Suites (All Executed After Final Code Edit)
1. `node server/test/test_abdm_m1_phase2_2.js` -> **8 passed, 0 failed (Total: 8)**
   - `PASS [Syntax]` Backend Phase 2.2 files and frontend shared helper parse cleanly
   - `PASS [SEC-06]` Resend lifecycle: cooldown/502/FAILED/EXPIRED do not burn business quota, concurrency capped, verify resets only verified key
   - `PASS [SEC-06]` HTTP flood limiter (`abdmOtpResendFloodLimiter`) blocks repeated failed spam even after verify reset
   - `PASS [SEC-07]` Shared client capability helper & both patient profiles block denied staff and allow permitted clinical roles
   - `PASS [SEC-07]` Backend RBAC enforces `200` for permitted hospital/clinic clinical staff and `403` for denied roles
   - `PASS [Callback Limiter]` Shared store used for `abdm_callback` without startup duplicates, missing shared store fails safely, signature & replay intact
   - `PASS [Dotenv]` `server.js` loads `server/.env` deterministically from repo root without overwriting container env vars
   - `PASS [Regression]` Hospital registration, Clinic registration, Non-ABDM OTP, Consent routes & Tenant isolation stay intact
2. `node server/test/test_abdm_m1_phase2_1_1.js` -> **11 passed, 0 failed (Total: 11)**
3. `node server/test/test_abdm_m1_phase2_1.js` -> **9 PASSED, 0 FAILED (Total: 9)**
4. `node server/test/test_abdm_m1_phase2.js` -> **13 PASSED, 0 FAILED (Total: 13)**

- **Skipped / Not Executed (Out of Scope / Environment Blocked):** Live ABDM Sandbox API tests, live Redis multi-worker cluster tests, and live MongoDB Atlas connections/`migrate-abdm-unique-indexes.js --apply` were **not** run in this phase.

---

## 5. Remaining Risks & Blockers

1. **Configuration / External (`SEC-01`):** `ABDM_JWKS_URL` and `ABDM_CALLBACK_PUBLIC_KEY` remain absent from local `server/.env` while `ABDM_ALLOW_UNSIGNED_CALLBACKS=false` (live ABDM JWKS endpoint required before staging/prod boot and webhook receipt).
2. **Database (`SEC-03`):** Legacy non-unique `{ sparse: true }` compound ABDM indexes remain declared in `user.model.js:167-168` until `migrate-abdm-unique-indexes.js --apply` runs against an authorized Atlas environment; `tenantModels.js:userSchema` schema mismatches remain deferred outside Phase 2.2 scope.
3. **Infrastructure:** Live Redis / external shared-store module (`ABDM_RATE_LIMIT_STORE_MODULE`) and live HTTPS reverse proxy routing to `ABDM_BRIDGE_URL` remain unverified externally.
4. **Feature Phases Pending (Phase 3–5):** Scan & Share `POST /api/v3/hip/patient/share` (`200` ACK + handler, `SEC-08`), Consent v1.4 runtime routes/UI (`AbdmConsentAgreement`), pre-registration `X-token`/`R-token` M1 flows (`SEC-04`), ABHA Address login, and frontend Resend OTP UI controls (`AbdmSection.jsx` + `api.js`).

---

## 6. Safety Verification Confirmation

Confirmed via `git status --short` and `git diff --stat`:
- **Production DB / Indexes:** Not connected or modified (`--apply` never run).
- **`.env` Files / Secrets:** `server/.env` and `server/.env.example` untouched; zero secret values printed or committed.
- **12 Pre-Existing LMS/AI Files:** Untouched (`client/src/pages/doctors/AIAssistant.{css,jsx}`, `client/src/pages/lab/...`, `client/src/utils/api.js`, `server/src/models/report.model.js`, `server/src/routes/{patient,report}.routes.js`, `server/src/utils/pdfReportGenerator.js`).
- **Git / Deployment / Phase 3:** Zero commits, pushes, resets, deployments, or Phase 3 edits performed.
