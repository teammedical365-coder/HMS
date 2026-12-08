# Medical365 HMS — ABDM Milestone 2 (M2 / HIP V3) Technical Handoff Audit Report

> **Audit Mode:** Strictly read-only repository audit (zero application code modified).  
> **Target Milestone:** ABDM M2 — Health Information Provider (HIP) V3 APIs, built on top of completed M1 (ABHA V3 + Scan & Share).  
> **Security Note:** Zero secrets, passwords, connection strings, or private keys appear in this report; only environment variable key names and non-secret public/sandbox base URLs are listed.

---

## 1. Repository & Multi-Tenant Architecture Overview

### 1.1 Directory Structure (`server/` and `client/src/` ABDM Surface)

The repository has no root `package.json`; backend and frontend live in `server/` and `client/`.

```text
D:\HMS\
├── .env.local.example                  # Local clinic on-premise Docker config template
├── .github/workflows/
│   ├── deploy-backend.yml              # Hostinger backend deploy (SSH + tmp/restart.txt on server/** push)
│   ├── deploy-frontend.yml             # Hostinger Vite dist FTP deploy (VITE_API_URL build arg)
│   └── white-label-build.yml           # Android Capacitor/RN APK manual workflow
├── docker-compose.local.yml            # On-premise Mongo 7 + medical365/hms-server container (:3000)
├── ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md
├── scratch/abdm-bundle/INTEGRATION.md
├── postman/Medical365_ABDM_M1_Phase1A.postman_collection.json
├── server/
│   ├── package.json
│   ├── preload.js                      # DNS override + dotenv loader
│   ├── server.js                       # HTTP server + Socket.IO + ABDM startup checks + Inbox worker
│   ├── .env.example
│   ├── scripts/
│   │   └── migrate-abdm-unique-indexes.js
│   └── src/
│       ├── app.js                      # Express middleware chain, ABDM webhook mount, REST router mounts
│       ├── config/                     # demoConfig.js, jwt.js, pacificDemoConfig.js
│       ├── controllers/                # conflict, doctorOpd, freeOpdSignup, localAgent, localSync, migration, mobileBuild, search, vial
│       ├── db/
│       │   ├── db.js                   # Master MongoDB connection (DNS/DoH SRV resolver)
│       │   ├── tenantDb.js             # DB-per-tenant connection pool (`hms_hospital_<hospitalId>`)
│       │   └── tenantModels.js         # Per-tenant Mongoose model compiler (excludes Abdm* models)
│       ├── middleware/
│       │   ├── auth.middleware.js      # verifyToken, requirePermission, verifySuperAdmin, verifyPatientToken
│       │   ├── rateLimiter.js          # generalLimiter, authLimiter, 6 ABDM OTP/status/callback limiters
│       │   ├── tenantMiddleware.js     # resolveTenant / requireTenant (JWT hospitalId -> req.tenantDb)
│       │   ├── tenantResolver.js       # Host header slug/customDomain resolver (5-min LRU cache)
│       │   ├── audit.middleware.js, clinicSuspension.middleware.js, pacificDemoAls.middleware.js
│       ├── models/                     # 114 Mongoose models (including 10 abdm*.model.js files)
│       ├── modules/abdm/               # 14 ABDM M1/Bridge/Scan&Share/HIP-stub files
│       ├── routes/                     # 61 REST route files
│       ├── services/                   # 7 domain services + localAgent/, mobileBuild/
│       └── utils/                      # abdmMappingGuard.js, otpService.js, pdfReportGenerator.js, imagekit.js, etc.
└── client/
    ├── package.json                    # React 18.3.1, Vite 7.2.4, Capacitor 8
    ├── vercel.json                     # `/api/*` -> `https://api.medical365.in/api/$1` proxy + SPA fallback
    └── src/
        ├── components/abdm/            # 6 ABDM UI components + AbdmSection.css
        ├── pages/
        │   ├── admin/                  # CentralAdminDashboard.jsx, HospitalAdminDashboard.jsx, ConsentManagement.jsx
        │   ├── clinic/                 # ClinicDashboard.jsx, ClinicPatientProfile.jsx
        │   ├── patient/                # PatientDashboard.jsx
        │   ├── reception/              # ReceptionDashboard.jsx
        │   ├── UnifiedPatientProfile.jsx
        │   ├── doctor/, lab/, opd/
        ├── routes/Mainroutes.jsx
        └── utils/                      # abdmAccess.js, abdmApi.js, abdmValidation.js, api.js, *Pdf.js
```

### 1.2 Server Boot, Middleware Pipeline & Router Mounting

1. **Startup (`server/preload.js` & `server/server.js`):**
  - `preload.js` configures Node DNS and loads `server/.env`.
  - `server.js` calls `abdm.config.validateSecurityStartup()` and `validateAbdmRateLimiterConfig()` synchronously **before** binding the HTTP server (fails fast in production if `ABDM_TOKEN_ENCRYPTION_KEY`, `ABDM_BRIDGE_URL`, or unsigned-callback safety checks fail).
  - Initializes Socket.IO (`io`) with JWT handshake auth, joining sockets to `user_${uId}` and `hospital_${hospitalId}` rooms, and binds `app.set('io', io)`.
  - After `connectDB()` succeeds, starts `abdm.inbox.processor.startInboxWorker()` (30s polling interval).
  - In cloud mode, initializes `tunnelServer`; in `DEPLOYMENT_MODE=local`, starts `syncService` + `tunnelClient`.

2. **Express Pipeline (`server/src/app.js`):**
- Dynamic CORS (allowlisted domains + `Hospital.customDomain` DB lookup cache) + `trust proxy = 1` + `compression` + `helmet` CSP.
  - `express.json({ limit: '2mb' })`, `mongoSanitize`, `hpp`.
  - **Critical Mount Order:** `app.post(ABDM_CALLBACK_PATH, abdmCallbackLimiter, verifyAbdmCallback, abdmCallbackHandler)` is mounted at line 321 **BEFORE** `generalLimiter` (`/api/`) and **BEFORE** `tenantResolver`.
  - **ABDM Authenticated API Prefixes (`app.js:443-446`):**
    - `/api/abdm/abha` → `server/src/modules/abdm/abha.routes.js`
    - `/api/abdm/bridge` → `server/src/modules/abdm/abdm.bridge.routes.js` (`bridgeRouter`)
    - `/api/abdm/scan-share` → `server/src/modules/abdm/abdm.scanShare.routes.js`
  - **Clinical API Prefixes Relevant to M2 (`app.js`):**
    - `/api/doctor` (`doctor.routes.js`), `/api/clinical` (`clinical.routes.js`), `/api/appointments` (`appointment.routes.js`), `/api/clinic` (`clinic.routes.js`), `/api/simple-clinics` (`simpleClinic.routes.js`), `/api/voice-scribe` (`voiceScribe.routes.js`)
    - `/api/lab` (`lab.routes.js`), `/api/lab/results` (`labResult.routes.js`), `/api/lab/reports` (`labReport.routes.js`)
    - `/api/admissions` (`admission.routes.js`), `/api/ipd-clinical` (`ipdClinical.routes.js`), `/api/ipd-nursing` (`ipdNursing.routes.js`), `/api/ot` (`ot.routes.js`)
    - `/api/patients` (`patient.routes.js`), `/api/reports` (`report.routes.js`), `/api/upload` (`upload.routes.js`), `/api/consent` (`consent.routes.js`)
    - `/api/patient-auth` (`patientAuth.routes.js`), `/api/patient-app` (`patientApp.routes.js`)

### 1.3 Multi-Tenancy & Webhook Tenant Resolution (CRITICAL Architectural Nuance)

Medical365 HMS has a **three-way tenant & storage split**:

| Layer | How Tenant Is Resolved | Where Data Is Stored |
|---|---|---|
| **Facility Entity** (`Hospital`) | Central Master DB (`hospital._id`), differentiated by `clinicType: 'hospital' \| 'clinic'` | **Master DB only** (`Hospital.abdm.enabled`, `Hospital.abdm.hipId`) |
| **HTTP Staff / Patient APIs** | `verifyToken` (`auth.middleware.js`) decodes JWT (`decoded.hospitalId`, `decoded.role`, or `decoded.patientId` -> `PatientAuth.hospitalId`). `resolveTenant` (`tenantMiddleware.js`) attaches `req.tenantDb = getTenantConnection(String(hospitalId))` and `req.hospitalId`. | **Mixed!** See below. |
| **ABDM Webhooks (Unauthenticated)** | No user JWT and runs before `tenantResolver`. `abdm.callbacks.js` extracts `hipId` from `X-HIP-ID` header or `body.hipId` / `body.hip.id` / `body.metaData.hipId`, saves `AbdmInbox`, and `abdm.inbox.processor.js` resolves tenant via `Hospital.findOne({ 'abdm.hipId': doc.hipId, isActive: true })`. | **Master DB** (`AbdmInbox`, `Abdm*` models explicitly stay on Master DB per `tenantModels.js:490-497`). |

> [!WARNING]
> **Critical M2 Storage Split Finding (Master DB vs. Per-Hospital Tenant DB):**  
> Even though `tenantDb.js` creates per-hospital databases (`hms_hospital_<hospitalId>`), clinical routes do **NOT** uniformly write to `req.tenantDb`:
> - **Master DB writers (do NOT use `resolveTenant`):** `doctor.routes.js`, `doctorOpd.service.js`, `clinic.routes.js`, `clinical.routes.js`, `voiceScribe.routes.js`, `labReport.routes.js`, `labResult.routes.js`, `lab.routes.js`, `report.routes.js`.
> - **Hybrid (`resolveTenant` -> `req.tenantDb` + Master `User`):** `ipdClinical.routes.js` (`getModels(req)` uses `tenantModels` for `Admission`, `InpatientClinicalNote`, `InpatientProgressNote`, `InpatientOrder`, `InpatientDrugChart`, `MARRecord`, `IPDVitals`, `SurgeryPlan`, etc., while forcing `User: MasterUser` at line 56). `admission.routes.js` (`PUT /:id/discharge`) writes to `req.tenantDb` AND best-effort mirrors back to `MasterAdmission`, whereas `ipdClinical.routes.js` (`POST /admissions/:admissionId/discharge-summary`) writes **only** to `req.tenantDb` when `req.tenantDb` is active!
> - **Tenant DB writers:** `appointment.routes.js` (`POST /create`, `/reception/*`) writes `Appointment` into `req.tenantDb` (`hms_hospital_<id>`), though note `tenantModels.js` defines a simpler `Appointment` & `LabReport` schema than Master DB.
> - **Profile ABDM Sync:** `abha.service.js` reads/writes `MasterUser` (or `ClinicPatient`) and explicitly calls `_syncTenantUserAbdm()` (`getTenantModels(tdb).User`) to mirror `abdm.*` fields into `req.tenantDb`.
>
> **Implication for M2:** An unauthenticated ABDM worker handling `onHealthInfoRequest` (FHIR extraction) has only `hospitalId` + `AbdmCareContext.{sourceModel, sourceId}`. It **must** know how to resolve `Admission` / `Appointment` from `getTenantConnection(hospitalId)` -> `getTenantModels(tdb)` first, with Master DB fallback!

### 1.4 Public URL, Proxy & Deployment Topology

- **Production Backend Bridge (`server/.env`):** `ABDM_BRIDGE_URL=https://api.medical365.in`. `client/vercel.json` rewrites `/api/(.*)` to `https://api.medical365.in/api/$1`; `.github/workflows/deploy-backend.yml` deploys `server/` via SSH to Hostinger (`touch tmp/restart.txt`); `.github/workflows/deploy-frontend.yml` FTP-deploys `client/dist/` with `VITE_API_URL`; `client/.env` also references `https://hms-n6nk.onrender.com`.
- **Single-Instance In-Memory Caveats:** `server.js` runs in-memory Socket.IO and `AbdmClient` caches gateway JWT + RSA cert in JS heap; `rateLimiter.js` uses MemoryStore unless `ABDM_RATE_LIMIT_STORE_MODULE` + `ABDM_REDIS_URL` are configured (note: `ioredis`/`redis` are **not** in `server/package.json`). Local on-premise Docker deployments (`docker-compose.local.yml`) cannot receive public NHA webhooks unless tunneled/proxied via `https://api.medical365.in`.

---

## 2. Existing Audit Report (`ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md`) vs. Actual Code Verification

The existing report `ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md` (dated **2026-11-28**) scored overall ABDM readiness at **27% (M1: 47%, M2: 37%, M3: 0%, M4: 22%, Production Readiness: 10%)**. **Direct code inspection shows major M1 and security hardening shipped after Nov 28, 2026**, making several M1 audit findings obsolete, while almost all **M2 blockers remain unchanged**:

| Audit Claim (`ABDM_MEDICAL365_COMPLETE_AUDIT_REPORT.md`) | Actual Code Status Today | Evidence |
|---|---|---|
| **Callback regex broken** for `/token/on-generate-token` (`hip/v3/links/link/token` only) | **RESOLVED** — `ROUTES` matches BOTH `/\/hip\/v3\/links\/link\/token$/i` and `/\/token\/on-generate-token$/i` | [abdm.inbox.processor.js](file:///D:/HMS/server/src/modules/abdm/abdm.inbox.processor.js#L14-L16) |
| **`tok` null dereference crash** in `linkPendingForPatient()` | **RESOLVED** — Explicit guard `if (!tok \|\| !hospital \|\| !hospital.abdm \|\| !hospital.abdm.hipId)` returns `{ linked: 0, requested: 0 }` | [hip.service.js](file:///D:/HMS/server/src/modules/abdm/hip.service.js#L480) |
| **Hardcoded fallback key** (`'abdm-dev-fallback-secret'`) in `AbdmLinkToken` | **RESOLVED** — Fallback removed; rejects missing/short/default/`JWT_SECRET` keys, uses HKDF-SHA256 + AES-256-GCM (`v2`) | [abdmLinkToken.model.js](file:///D:/HMS/server/src/models/abdmLinkToken.model.js#L23-L66) |
| **`abha.routes.js` lacked RBAC & OTP rate limits** | **RESOLVED** — Role guards (`authorizeAbhaAccess` et al.), 6 express-rate-limiters, `AbdmOtpQuota` DB caps & lockouts | [abha.controller.js](file:///D:/HMS/server/src/modules/abdm/abha.controller.js), [rateLimiter.js](file:///D:/HMS/server/src/middleware/rateLimiter.js) |
| **M1 lacked search/suggestions/custom ABHA address, PHR login, find-mobile, Card/QR PNG, Resend OTP, Pre-Reg, Consent v1.4, Audit tool** | **RESOLVED (Implemented)** — Full V3 Group 1–5 APIs, immutable `AbdmConsentAgreement`, Pre-Reg OTP widget, Manual Review queue & audit script all present | [abha.service.js](file:///D:/HMS/server/src/modules/abdm/abha.service.js), [abdmConsentAgreement.model.js](file:///D:/HMS/server/src/models/abdmConsentAgreement.model.js) |
| **`ClinicPatient` unsupported & `ClinicPatientProfile.jsx` missing UI** | **RESOLVED** — `abha.service.js`, `hip.service.js`, `AbdmReadinessPanel`, `ScanShareDashboard`, and `ClinicPatientProfile.jsx` all support Simple Clinics | [ClinicPatientProfile.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicPatientProfile.jsx#L543), [ClinicDashboard.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicDashboard.jsx#L626-L627) |
| **`ABDM_JWKS_URL` unset in `server/.env`** | **RESOLVED** — `ABDM_JWKS_URL=https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs` is set in `server/.env` | [abdm.callbacks.js](file:///D:/HMS/server/src/modules/abdm/abdm.callbacks.js) |
| **M2 `onHealthInfoRequest` stubbed (`ERR.NOT_ENABLED`)** | **STILL UNBUILT** — Still rejects with `1003` or throws `"data push module is not installed"`; zero FHIR/Fidelius/push code | [hip.service.js](file:///D:/HMS/server/src/modules/abdm/hip.service.js#L348-L359) |
| **`createCareContext`, `requestLinking`, `linkPendingForPatient`, `setSmsSender` have 0 callers** | **STILL UNBUILT** — Repo-wide grep confirms zero runtime callers anywhere in `server/` (only `finalizePreRegAbhaLink` is wired in M1) | [hip.service.js](file:///D:/HMS/server/src/modules/abdm/hip.service.js#L410-L500) |
| **`onCareContextLinked` lacks `hospitalId` filter** | **STILL PRESENT** — Calls `AbdmCareContext.updateMany({ lastRequestId: corr }, ...)` without `hospitalId` | [hip.service.js](file:///D:/HMS/server/src/modules/abdm/hip.service.js#L398) |
| **Zero FHIR builders & zero `Doctor.hprId` / `LabTest.loincCode`** | **STILL PRESENT** — Verified in `doctor.model.js` and `labTest.model.js` | [doctor.model.js](file:///D:/HMS/server/src/models/doctor.model.js), [labTest.model.js](file:///D:/HMS/server/src/models/labTest.model.js) |
| **`AbdmCareContext.patientId` has `ref: 'User'` only (no `patientModel`)** | **STILL PRESENT** — Needed if clinics create Care Contexts for `ClinicPatient` IDs | [abdmCareContext.model.js](file:///D:/HMS/server/src/models/abdmCareContext.model.js#L1-L30) |

---

## 3. Complete Inventory of Existing ABDM Implementation (M1 + Partial M2)

### 3.1 Backend & Script File Inventory

| File | Responsibility | Status |
|---|---|---|
| [abdm.config.js](file:///D:/HMS/server/src/modules/abdm/abdm.config.js) | Env-driven config, sandbox/prod URL defaults, OTP limits, gateway V3 paths, startup security & readiness check | Prod-hardened M1 + M2 paths |
| [abdm.client.js](file:///D:/HMS/server/src/modules/abdm/abdm.client.js) | HTTP client (`AbdmClient` singleton), V3/V0.5 gateway session token, 6h RSA cert & OAEP encryption, M1 Group 1–5 APIs, Bridge/DevService, Scan & Share, M2 linkToken/careContext | M1 complete; M2 partial (no HI notify/push) |
| [abdm.callbacks.js](file:///D:/HMS/server/src/modules/abdm/abdm.callbacks.js) | Public callback ingestion, `X-CM-ID` check, Gateway JWT JWKS/`jose` signature + 15-min timestamp replay guard, `hipId` extraction, 200/202 ACK, idempotent `AbdmInbox` insert | Production-ready ingestion |
| [abdm.inbox.processor.js](file:///D:/HMS/server/src/modules/abdm/abdm.inbox.processor.js) | Regex route dispatcher, active `Hospital.abdm.hipId` lookup, 30s background retry & stuck-lock recovery worker | Ready for M2 handlers |
| [abha.routes.js](file:///D:/HMS/server/src/modules/abdm/abha.routes.js) | REST routes under `/api/abdm/abha` (auth, RBAC, M1 rate limiters) | Complete |
| [abha.controller.js](file:///D:/HMS/server/src/modules/abdm/abha.controller.js) | Request validation, RBAC guards (`authorizeAbha*`), pre-reg, card/QR binary piping, review/audit handlers | Complete |
| [abha.service.js](file:///D:/HMS/server/src/modules/abdm/abha.service.js) | Full M1 business logic for `User` + tenant sync + `ClinicPatient`, `AbdmOtpQuota`, `AbdmConsentAgreement`, encrypted `AbdmTxn`, Pre-Reg linking | Complete (3,564 lines) |
| [abdm.bridge.routes.js](file:///D:/HMS/server/src/modules/abdm/abdm.bridge.routes.js) | `/api/abdm/bridge` admin/hospital endpoints | Complete |
| [abdm.bridge.controller.js](file:///D:/HMS/server/src/modules/abdm/abdm.bridge.controller.js) | Thin controller delegating to `abdm.bridge.service` | Complete |
| [abdm.bridge.service.js](file:///D:/HMS/server/src/modules/abdm/abdm.bridge.service.js) | Bridge URL update, HIP HFR facility registration (`addUpdateServices`), readiness & callback health stats | Complete |
| [abdm.scanShare.routes.js](file:///D:/HMS/server/src/modules/abdm/abdm.scanShare.routes.js) | `/api/abdm/scan-share` counter QR PNG generator, queue list, manual accept/reject/retry + Socket.IO `abdmScanShareUpdate` | Complete |
| [hip.service.js](file:///D:/HMS/server/src/modules/abdm/hip.service.js) | M2 HIP callback handlers (`onLinkToken`, `onDiscover`, `onLinkInit`, `onLinkConfirm`, `onConsentNotify`, `onHealthInfoRequest`, `onAbhaDeactivate`, `onCareContextLinked`, `onPatientShare`) & unwired outbound helpers | **Core M2 Gap** (partial / stubbed) |
| [abdm.identity.service.js](file:///D:/HMS/server/src/modules/abdm/abdm.identity.service.js) | Deterministic Levenshtein + token-set name/DOB/gender matching, `AbdmReviewAudit` escalation, Master DB audit | Complete (Master DB scope) |
| [abdm.redisStore.js](file:///D:/HMS/server/src/modules/abdm/abdm.redisStore.js) | `express-rate-limit` v8 Redis adapter (`ioredis` / `redis`) | Ready (Redis pkg not installed) |
| [abdmMappingGuard.js](file:///D:/HMS/server/src/utils/abdmMappingGuard.js) | Mongoose `pre('save')` / `pre('findOneAndUpdate')` / `pre('updateOne')` / `pre('updateMany')` 1:1 ABHA-per-tenant uniqueness enforcement | Active on `User`, `TenantUser`, `ClinicPatient` |
| [migrate-abdm-unique-indexes.js](file:///D:/HMS/server/scripts/migrate-abdm-unique-indexes.js) | CLI audit/migration for duplicate ABHA numbers/addresses and partial unique indexes across Master + Tenant DBs | Ready script |

### 3.2 Gateway Base URLs, API Versions & Cryptography

- **Gateway Base (`ABDM_GATEWAY_BASE`):** Defaults to `https://dev.abdm.gov.in/api/hiecm` (sandbox) / `https://live.abdm.gov.in/api/hiecm` (prod). Legacy V0.5 base (`legacyGatewayBase`) defaults to `https://dev.abdm.gov.in/gateway` / `https://live.abdm.gov.in/gateway`.
- **Gateway Session Auth (`AbdmClient.getGatewayToken()`):**
  - Primary: **V3** `POST ${gatewayBase}/gateway/v3/sessions` with `{ clientId, clientSecret, grantType: 'client_credentials' }`.
  - Fallback (sandbox-only on HTTP 404): **V0.5** `POST ${legacyGatewayBase}/v0.5/sessions`.
  - Cached in memory (`this.gatewayToken`, 2-minute early expiry buffer; 401 triggers force-refresh + 1 retry).
- **ABHA M1 & PHR Base (`ABDM_ABHA_BASE` / `ABDM_PHR_WEB_BASE`):** Defaults to `https://abhasbx.abdm.gov.in/abha/api` (`https://phrsbx.abdm.gov.in`) in sandbox; `https://abha.abdm.gov.in/abha/api` (`https://phr.abdm.gov.in`) in prod. All M1 enrollment/profile/QR endpoints use **V3** (`/v3/...`), encrypted via 6-hour cached RSA public cert (`GET ${abhaBase}/v3/profile/public/certificate`, SHA-1 or SHA-256 OAEP per cert metadata).
- **Bridge Registration:** Uses **V3** `PATCH ${gatewayBase}/gateway/v3/bridge/url`, `GET ${gatewayBase}/gateway/v3/bridge-services`, and **Legacy DevService V1** `PUT/POST ${servicesUrl}/devservice/v1/bridges/addUpdateServices` (`https://dev.abdm.gov.in/devservice/v1/bridges/addUpdateServices`).
- **Configured M2 Gateway Paths (`abdm.config.js:191-201` — V3 under `gatewayBase`):**
  - `generateToken`: `'/v3/token/generate-token'` *(note: verify against NHA V3 Swagger `/hip/v3/link/token` or `/v3/hip/token/generate-token`)*
  - `linkCareContext`: `'/hip/v3/link/carecontext'` *(headers include `'X-HIP-ID'` and `'X-LINK-TOKEN'`)*
  - `onDiscover`: `'/user-initiated-linking/v3/patient/care-context/on-discover'`
  - `onLinkInit`: `'/user-initiated-linking/v3/link/care-context/on-init'`
  - `onLinkConfirm`: `'/user-initiated-linking/v3/link/care-context/on-confirm'`
  - `onConsentNotify`: `'/consent/v3/request/hip/on-notify'`
  - `onHealthInfoRequest`: `'/data-flow/v3/health-information/hip/on-request'`
  - `onShare`: `'/patient-share/v3/on-share'`
  - **Missing from `abdm.config.js`:** Data push **Notify** endpoint (`/data-flow/v3/health-information/notify` or `/v3/health-information/notify`) required after pushing FHIR bundles to HIU `dataPushUrl`.
- **Encrypted Token Vaults:** Both `AbdmLinkToken` and `AbdmTxn` encrypt tokens (X-Token, R-Token, T-Token, M2 Link Token) using **HKDF-SHA256 + AES-256-GCM (`v2`)** keyed from `ABDM_TOKEN_ENCRYPTION_KEY` (with `ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS` rotation support).

### 3.3 REST Endpoints & Callback Dispatcher Inventory

#### Authenticated REST Endpoints (`server/src/app.js` + `modules/abdm/`)

| Mount | Method & Path | Access Guard | Function |
|---|---|---|---|
| `/api/abdm/abha` | `GET /consent-template` | `authorizeAbhaConsentTemplateAccess` | Consent v1.4 disclosure text (EN/HI) |
| `/api/abdm/abha` | `POST /consent/withdraw`, `GET /consent/:patientId` | `authorizeAbhaAccess` / Consent | Record consent withdrawal / history |
| `/api/abdm/abha` | `POST /create/request-otp`, `/resend-otp`, `/create/verify-otp`, `/create/mobile-otp/request`, `/create/mobile-otp/verify`, `/create/email/request`, `/create/suggestions`, `/create/abha-address` | `authorizeAbhaAccess` + OTP Limiters | V3 Aadhaar enrollment, secondary mobile/email OTP, PHR address creation |
| `/api/abdm/abha` | `POST /link/request-otp`, `/link/verify-otp`, `/search-mobile`, `/link/phr-login`, `/find-mobile/request-otp`, `/find-mobile/verify-otp` | `authorizeAbhaAccess` + OTP Limiters | Link existing ABHA via Aadhaar / Mobile / ABHA Address OTP + recovery |
| `/api/abdm/abha` | `POST /pre-reg/initiate`, `/pre-reg/resend-otp`, `/pre-reg/verify` | `authorizeAbhaPreRegAccess` | Reception/Booking pre-registration ABHA (verified -> cached in `AbdmTxn`, finalized on `POST /clinic/patients` & `POST /reception/register-patient` via `finalizePreRegAbhaLink`) |
| `/api/abdm/abha` | `GET /status/:patientId`, `/card/:patientId`, `/qr/:patientId`, `POST /update-mobile/request-otp`, `/update-mobile/verify-otp`, `/lookup`, `DELETE /unlink/:patientId` | `authorizeAbhaAccess` | Status/QR/Card PNG, mobile update, lookup, unlink (with patient self-access via `PatientAuth.linkedPatientProfileId`) |
| `/api/abdm/abha` | `GET /facility/patients`, `/review-queue`, `POST /review-queue/:auditId/resolve`, `GET /mapping-audit` | `authorizeAbhaFacilityAccess` / Admin | Facility ABHA roster, manual review resolution, read-only mapping integrity audit |
| `/api/abdm/bridge` | `GET /config`, `/readiness`, `/services`, `PATCH /url`, `POST /register-hip` | `requirePlatformAdmin` / `requireHospitalAdmin` | Operational readiness, gateway bridge URL config, HIP facility registration |
| `/api/abdm/scan-share` | `GET /status`, `/qr`, `/queue`, `POST /queue/:id/accept`, `POST /queue/:id/reject`, `POST /queue/:id/retry` | Clinic/Hospital Admin, Reception, Doctor | Counter PHR QR (`${phrWebBase}/share-profile?hip-id=...&counter-id=...`), walk-in queue management |

#### Public Webhook Dispatcher (`abdm.callbacks.js` -> `abdm.inbox.processor.js`)

Matched at Express root regex `/^\/(?:(?:api\/)?(?:callbacks\/)?v3\/|v0\.5\/|hip\/|user-initiated-linking\/|consent\/v3\/|data-flow\/|patient-share\/)/`, verified via JWKS JWT (`jose`), timestamped, stored in `AbdmInbox`, and routed by path suffix:

| Path Suffix Regex | `hip.service.js` Handler | Current Behaviour |
|---|---|---|
| `/\/hip\/v3\/links\/link\/token$/i` & `/\/token\/on-generate-token$/i` | `onLinkToken` | Stores link token encrypted (`tokenEncrypted`, `status: 'READY'`, default 60-min TTL) in `AbdmLinkToken`, calls `linkPendingForPatient()` |
| `/\/patient\/share$/i` | `onPatientShare` | Matches `User`/`ClinicPatient` by `abhaNumber`/`abhaAddress`/mobile, runs `identity.service`, creates `AbdmScanShareQueue` (random 3-digit token `100-999`, `status: 'PROCESSED' \| 'MANUAL_REVIEW' \| 'FAILED'`), sends `/patient-share/v3/on-share`. *(Note: does not auto-create Appointment or emit Socket.IO here)* |
| `/\/patient\/care-context\/discover$/i` | `onDiscover` | Matches patient by `abhaAddress` / `mobile` + `name`+`gender`+`YOB` (`User` + `ClinicPatient`), returns `CREATED` careContexts from `AbdmCareContext` via `/user-initiated-linking/v3/patient/care-context/on-discover` |
| `/\/link\/care-context\/init$/i` | `onLinkInit` | Stores 10-min `AbdmTxn` (`flow: 'LINK'`, `otpHash`); **calls `sendLinkOtp` -> `_smsSender` (throws/fails when `ABDM_SANDBOX_FIXED_OTP` is unset because `setSmsSender` is never wired!)**, replies `on-init` |
| `/\/link\/care-context\/confirm$/i` | `onLinkConfirm` | Verifies OTP in `AbdmTxn` with atomic 5-attempt limit + 15-min `LOCKED` state, updates `AbdmCareContext.status = 'LINKED'`, replies `on-confirm` |
| `/\/request\/hip\/notify$/i` | `onConsentNotify` | Upserts **minimal** `AbdmConsent` (`hospitalId`, `consentId`, `status`, `patientAbhaAddress`, `detail`, `lastNotifiedAt`) & replies `on-notify` |
| `/\/health-information\/request$/i` | `onHealthInfoRequest` | **STUBBED** — replies `ERR.NOT_ENABLED (1003)` unless `ABDM_DATAPUSH_ENABLED=true`, in which case it **throws** `Error('ABDM_DATAPUSH_ENABLED=true but the data push module is not installed')` |
| `/\/abha\/deactivate$/i` | `onAbhaDeactivate` | Sets `abdm.isVerified = false, abdm.status = 'Not Linked'` on `User`/`ClinicPatient`, deletes `AbdmLinkToken`, resets `AbdmCareContext.status = 'CREATED'` |
| `/on[-_]carecontext$/i` | `onCareContextLinked` | Updates `AbdmCareContext` (`LINKED` / `FAILED`) by `lastRequestId` *(BUG: omits `hospitalId` filter)* |

---

## 4. Frontend ABDM & Consent UI Mapping

| File | Props / Purpose | API Calls (`abdmApi.js` / `api.js`) | Mounted In |
|---|---|---|---|
| [AbdmSection.jsx](file:///D:/HMS/client/src/components/abdm/AbdmSection.jsx) | Patient profile ABHA tab/card: create (Aadhaar + secondary mobile/email OTP + suggestions + custom PHR), link existing (Aadhaar/mobile/PHR), find-by-mobile, update mobile, PNG Card/QR download, unlink, consent audit log | Uses `abdmApi` (`/api/abdm/abha/*`) | [UnifiedPatientProfile.jsx](file:///D:/HMS/client/src/pages/UnifiedPatientProfile.jsx#L943), [ClinicPatientProfile.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicPatientProfile.jsx#L543) *(gated by `canAccessAbhaForUser`)* |
| [AbdmRegistrationWidget.jsx](file:///D:/HMS/client/src/components/abdm/AbdmRegistrationWidget.jsx) | Pre-registration Aadhaar/OTP widget returning `preRegToken` to attach to patient registration payload | `abdmPreRegInitiate`, `abdmPreRegResend`, `abdmPreRegVerify` | [ReceptionDashboard.jsx](file:///D:/HMS/client/src/pages/reception/ReceptionDashboard.jsx#L2653), [ClinicDashboard.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicDashboard.jsx#L1638) |
| [ScanShareDashboard.jsx](file:///D:/HMS/client/src/components/abdm/ScanShareDashboard.jsx) | Counter QR display/print, live queue list (`PENDING` / `PROCESSED` / `MANUAL_REVIEW` / `EXPIRED` / `FAILED` / `REJECTED`), accept/reject/retry actions, Socket.IO `abdmScanShareUpdate` listener | `getScanShareStatus`, `getScanShareQrUrl`, `getScanShareQueue`, accept/reject/retry | [HospitalAdminDashboard.jsx](file:///D:/HMS/client/src/pages/admin/HospitalAdminDashboard.jsx#L3420), [ClinicDashboard.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicDashboard.jsx#L627), [ReceptionDashboard.jsx](file:///D:/HMS/client/src/pages/reception/ReceptionDashboard.jsx#L3291) |
| [AbdmReadinessPanel.jsx](file:///D:/HMS/client/src/components/abdm/AbdmReadinessPanel.jsx) | Operational readiness checklist, callback/JWKS/inbox stats, bridge URL config (`mode="platform"`), HIP HFR facility registration, facility ABHA roster & Manual Identity Review resolver | `/api/abdm/bridge/*`, `/api/abdm/abha/facility/*`, `/review-queue/*`, `/mapping-audit` | [CentralAdminDashboard.jsx](file:///D:/HMS/client/src/pages/admin/CentralAdminDashboard.jsx#L4820), [HospitalAdminDashboard.jsx](file:///D:/HMS/client/src/pages/admin/HospitalAdminDashboard.jsx#L3419), [ClinicDashboard.jsx](file:///D:/HMS/client/src/pages/clinic/ClinicDashboard.jsx#L626) |
| [AbdmConsentBlock.jsx](file:///D:/HMS/client/src/components/abdm/AbdmConsentBlock.jsx) | Multilingual (EN/HI) ABDM Consent v1.4 disclosure & explicit checkbox | Loaded via `GET /api/abdm/abha/consent-template` | Embedded inside `AbdmSection.jsx` & `AbdmRegistrationWidget.jsx` |
| [AbdmAadhaarInput.jsx](file:///D:/HMS/client/src/components/abdm/AbdmAadhaarInput.jsx) | Masked 12-digit Verhoeff-validated Aadhaar input | None (uses `abdmValidation.js`) | `AbdmSection.jsx`, `AbdmRegistrationWidget.jsx` |
| [abdmAccess.js](file:///D:/HMS/client/src/utils/abdmAccess.js) | RBAC helper: `hasAbhaOperationalAccess`, `canAccessAbhaForUser` (blocks lab/pharmacy/billing/assistant; allows doctor/nurse/reception/hospitaladmin/patient self) | None | Patient profiles & ABHA widgets |
| [abdmApi.js](file:///D:/HMS/client/src/utils/abdmApi.js) & [api.js](file:///D:/HMS/client/src/utils/api.js#L2195-L2240) | Typed wrappers for `/api/abdm/abha/*`, `/api/abdm/bridge/*`, `/api/abdm/scan-share/*` | Axios instance `API` | ABDM components |

> [!NOTE]
> **`ConsentManagement.jsx` Clarification:** `client/src/pages/admin/ConsentManagement.jsx` (and backend `server/src/routes/consent.routes.js` mounted at `/api/consent`) exclusively manages **hospital procedural `.docx` consent form templates & categories** (`ConsentCategory`, `ConsentTemplate`, `/api/consent/templates/:id/download`). It has **zero overlap** with ABDM M1 disclosure consent (`AbdmConsentAgreement`) or ABDM M2 Health Information Consent Artefacts (`AbdmConsent`). Similarly, clinical PDF rendering currently happens primarily on the frontend (`client/src/utils/prescriptionPdf.js`, `dischargeSummaryPdf.js`, `labPdfActions.js`), whereas backend only has `server/src/utils/pdfReportGenerator.js` (for LMS `LabReport`).

---

## 5. Exact Database Schemas (Core, Clinical & ABDM)

### 5.1 Facility, Patient, Auth & Practitioner Models

| Model (File) | DB Scope | Key Fields, Refs, Types & Enums |
|---|---|---|
| **Hospital** ([hospital.model.js](file:///D:/HMS/server/src/models/hospital.model.js)) | Master DB | `name`, `slug` (unique sparse), `customDomain`, `address`, `city`, `state`, `phone`, `email`, `isActive`, `departments: [String]`, `clinicType: ['hospital','clinic']`, `hospitalCode` (unique sparse e.g. `APL`), `clinicCode`, `abdm: { enabled: Boolean, hipId: String (unique sparse — HFR ID) }`, `clinicApiKey`, `subscriptionPlan` |
| **User** ([user.model.js](file:///D:/HMS/server/src/models/user.model.js) & [tenantModels.js](file:///D:/HMS/server/src/db/tenantModels.js)) | Master DB + synced copy in `tenantDb.users` | `name`, `email`, `phone` (`^\d{10}$`), `role` (ObjectId `Role` or `'centraladmin'`/`'hospitaladmin'`/`'patient'`), `hospitalId` (ref `Hospital`), `patientId` (MRN), `uhid`, `dob` (`String`), `gender`, `bloodGroup`, `address`, `city`, `state`, `pinCode`, `aadhaarNumber`, `age` (`Number`), `fertilityProfile` (`Mixed` — stores uploaded `documents[]` & consents!), **`abdm`** subdoc (`abhaNumber`, `abhaAddress`, `abhaAddressList`, `abhaName`, `abhaGender`, `abhaYearOfBirth`, `dayOfBirth`, `monthOfBirth`, `fullDob`, `abhaMobile`, `kycVerified`, `isVerified`, `verifiedAt`, `linkedAt`, `lastSyncedAt`, `status: ['Not Linked','Verified','Pending','Failed']`, `identityStatus: ['MATCHED','MISMATCH','MANUAL_REVIEW','PENDING_VERIFICATION','UNVERIFIED']`, `matchScore`, `matchReasons`, `verifiedMethod`, `manualReviewId` ref `AbdmReviewAudit`). Guarded by `attachAbdmMappingGuards`. |
| **ClinicPatient** ([clinicPatient.model.js](file:///D:/HMS/server/src/models/clinicPatient.model.js)) | Master DB only | `clinicId` (ref `Hospital`), `patientUid` (e.g. `RAM-001`), `name`, `phone`, `email`, `age`, `gender: ['Male','Female','Other']`, `dob` (`Date`), `bloodGroup`, `address`, `allergies`, `chronicConditions`, `medicalNotes`, `vitals: { weight, height, bmi, bloodPressure, pulse, temperature, spo2, respiratoryRate, lastRecorded }`, `reports: [{ name, filename, mimetype, uploadedAt }]` *(local disk `/uploads/patient-reports`)*, identical `abdm` subdoc + `attachAbdmMappingGuards` + partial unique `{ clinicId, 'abdm.abhaNumber' }` & `{ clinicId, 'abdm.abhaAddress' }`. |
| **PatientAuth** ([patientAuth.model.js](file:///D:/HMS/server/src/models/patientAuth.model.js)) | Master DB | `name`, `email`, `mobile`, `hospitalId` (ref `Hospital`), `status: ['Active','Suspended','Unverified']`, `linkedPatientProfileId` (ref `'Patient'` — used at runtime to resolve `User._id` / `ClinicPatient._id` for ABHA self-access) |
| **Doctor** ([doctor.model.js](file:///D:/HMS/server/src/models/doctor.model.js)) | Master DB | `doctorId`, `userId` (ref `User`), `hospitalId` (ref `Hospital`), `name`, `email`, `phone`, `specialty`, `education`, `departments`, `consultationFee`, `status: ['Active','Inactive']`. **No `hprId` or NMC registration number field exists.** |

### 5.2 OPD, Prescription & Voice Models

| Model (File) | DB Scope | Key Fields & Clinical Content for FHIR M2 |
|---|---|---|
| **Appointment** ([appointment.model.js](file:///D:/HMS/server/src/models/appointment.model.js)) | Master DB (Doctor/Clinic routes) & `tenantDb` (`appointment.routes.js` only) | `userId` (`Mixed` ref `User`), `patientId` (String MRN), `clinicPatientId` (ref `ClinicPatient`), `hospitalId`, `doctorId` (ref `Doctor`), `doctorUserId` (ref `User`), `doctorName`, `department`, `visitType: ['New Consultation','Follow-up']`, `appointmentDate`, `appointmentTime`, `tokenNumber`, `status: ['pending','confirmed','in-consultation','completed','cancelled']`, `followUpDate`, `notes`, `doctorNotes`, `symptoms`, `diagnosis`, `labTests: [String]`, `dietPlan: [String]`, `pharmacy: [{ medicineName, saltName, dosage, frequency, duration, instructions }]`, `vitals: { weight, height, bmi, bp, temperature, pulse, spo2, rr }`, `prescription: String` (URL), `prescriptions: [{ url, fileId, name, uploadedAt, type }]` *(type `'prescription'` or `'lab_report'`)*. *(Note: `tenantModels.js` defines a reduced `Appointment` schema without `clinicPatientId`, `vitals`, `pharmacy`, `prescriptions[]`, `symptoms`, or `diagnosis`)* |
| **ClinicalVisit** ([clinicalVisit.model.js](file:///D:/HMS/server/src/models/clinicalVisit.model.js)) | Master DB | `patientId` (ref `User`), `appointmentId` (ref `Appointment`), `hospitalId`, `visitDate`, `visitType: ['primary','partner','joint']`, `intake: { filledBy, timestamp, vitals: { bp, pulse, temp, weight, bmi }, intervalHistory, chiefComplaint, completed }`, `doctorConsultation: { doctorId, timestamp, clinicalNotes, diagnosis: [String], procedureAdvice, prescription: [{ medicine, dosage, duration, instruction }], labTests: [String] }`, `status: ['check_in','with_nurse','ready_for_doctor','completed']` |
| **PharmacyOrder** ([pharmacyOrder.model.js](file:///D:/HMS/server/src/models/pharmacyOrder.model.js)) | Master DB + `tenantDb` | `appointmentId`, `patientId`, `userId`, `doctorId`, `hospitalId`, `items: [{ medicineName, frequency, duration, volumeMl, administrationTime, gapDays, startDate, dose, price, quantity, days }]`, `orderStatus: ['Upcoming','Completed','Cancelled']` |
| **VoiceScribe** ([voiceScribe.model.js](file:///D:/HMS/server/src/models/voiceScribe.model.js)) | Master DB | `hospitalId`, `patientId`, `doctorId`, `appointmentId`, `transcript`, `clinicalSummary: { chiefComplaint[], historyOfPresentIllness, symptoms[], duration[], medicationsMentioned[], allergiesMentioned[], examinationFindings[], assessment[], plan[], followUp }`, `soap: { subjective, objective, assessment, plan }`, `status: ['DRAFT','REVIEWED','APPROVED','DISCARDED']`, `approvedAt`, `mergedData: { diagnosis, notes }` |
| **Medicine** ([medicine.model.js](file:///D:/HMS/server/src/models/medicine.model.js)) | Master DB | `name`, `genericName`, `category`, `description` *(no SNOMED / NRCES drug code)* |
| **DoctorAssistantPreparation** ([doctorAssistantPreparation.model.js](file:///D:/HMS/server/src/models/doctorAssistantPreparation.model.js)) | Master DB | `hospitalId`, `assistantId`, `doctorId`, `patientId`, `appointmentId`, `status`, `vitals`, `preparation: { chiefComplaint, historyOfPresentIllness, pastMedicalHistory, allergies, currentMedicines }`, `draftClinicalNotes` |

### 5.3 IPD & Surgery Models (`tenantDb` primary via `ipdClinical`/`admission` routes + Master fallback)

| Model (File) | DB Scope | Key Fields & Clinical Content for FHIR M2 |
|---|---|---|
| **Admission** ([admission.model.js](file:///D:/HMS/server/src/models/admission.model.js)) | **Tenant DB** (primary) + partial sync to Master on `/discharge` | `hospitalId`, `patientId` (ref `User`), `appointmentId`, `doctorId`, `ipdNumber`, `admissionDate`, `admissionTime`, `dischargeDate`, `dischargeTime`, `status: ['Admitted','Discharged']`, `ward`, `bedNumber`, `dischargeReadiness`, **`dischargeSummary` (embedded `dischargeSummarySchema`)**: `{ diagnosis, admissionReason, clinicalHistory, clinicalExamination, hospitalCourse, proceduresSummary, keyInvestigationsSummary, treatmentSummary, vitalsSummary, conditionAtDischarge: ['STABLE','IMPROVED','RECOVERED','CRITICAL','TRANSFERRED','LAMA','EXPIRED'], dischargeMedications: [{ medicineName, composition, dosage, route, frequency, duration, quantity, instructions }], dischargeAdvice, followUpInstructions, returnPrecautions, followUpDate, doctorSignedAt, doctorId, status: ['DRAFT','FINALIZED'] }` |
| **InpatientClinicalNote** ([inpatientClinicalNote.model.js](file:///D:/HMS/server/src/models/inpatientClinicalNote.model.js)) | Tenant DB + Master fallback | `hospitalId`, `admissionId`, `patientId`, admission demographics, `historyAndComplaints`, `relevantPhysicalExamination`, `historyOfPresentIllness`, `pastMedicalSurgicalHistory`, `anyDrugAllergy`, `generalExamination: { bp, temp, pallor, pulse, spo2, pain }`, `systemicExamination`, `provisionalDiagnosis`, `investigations`, `dischargeAndFollowUp`, `continuationPages[]`, `aiScribeSessions[]` |
| **InpatientProgressNote** ([inpatientProgressNote.model.js](file:///D:/HMS/server/src/models/inpatientProgressNote.model.js)) | Tenant DB + Master fallback | `hospitalId`, `admissionId`, `patientId`, `recordedAt`, `note`, `authorId`, `authorName`, `authorRole`, `editHistory[]` |
| **InpatientOrder** ([inpatientOrder.model.js](file:///D:/HMS/server/src/models/inpatientOrder.model.js)) | Tenant DB + Master fallback | `hospitalId`, `admissionId`, `patientId`, `doctorId`, `diagnosis`, `medicineName`, `dosageValue`, `dosageUnit`, `route`, `frequency`, `scheduledTimes[]`, `startDate`, `endDate`, `duration`, `status: ['ACTIVE','COMPLETED','CANCELLED','ON_HOLD']` |
| **InpatientDrugChart** ([inpatientDrugChart.model.js](file:///D:/HMS/server/src/models/inpatientDrugChart.model.js)) | Tenant DB + Master fallback | `hospitalId`, `admissionId`, `patientId`, `drugAllergies`, `statDoses[]`, `ivFluids[]` |
| **IPDVitals** ([ipdVitals.model.js](file:///D:/HMS/server/src/models/ipdVitals.model.js)) | Tenant DB + Master fallback | `hospitalId`, `admissionId`, `patientId`, `recordedBy`, `recordedAt`, `systolicBP`, `diastolicBP`, `pulse`, `temperature`, `spo2`, `respiratoryRate`, `painScore`, `isCriticalAlert`, `criticalAlertReason` |
| **SurgeryPlan** ([surgeryPlan.model.js](file:///D:/HMS/server/src/models/surgeryPlan.model.js)) | Tenant DB / Master | `hospitalId`, `planId`, `patientId`, `doctorId`, `surgeonId`, `surgery`, `diagnosis`, `surgeryDate`, `anesthesia`, `status: ['PLANNED'..'COMPLETED','CANCELLED']` |
| **TreatmentPlan** / **Referral** | Master / Tenant | Clinic multi-visit treatment plans (`TreatmentPlan`) & inter-doctor referrals (`Referral`) |

### 5.4 Laboratory, Uploaded Document & Hospital Consent Models

| Model (File) | DB Scope | Key Fields & Clinical Content for FHIR M2 |
|---|---|---|
| **LabOrder** ([labOrder.model.js](file:///D:/HMS/server/src/models/labOrder.model.js)) | Master DB | `hospitalId`, `orderNumber`, `tokenNumber`, `patient` (ref `User`), `patientSnapshot`, `appointmentId`, `clinicalVisitId`, `legacyLabReportId`, `prescribingDoctorUserId`, `sourceModule: ['HMS_DOCTOR','HMS_RECEPTION','LMS_DIRECT']`, `tests[]`, `packages[]`, `status: ['Confirmed','In Progress','Completed','Cancelled']` |
| **LabTest** ([labTest.model.js](file:///D:/HMS/server/src/models/labTest.model.js)) | Master DB | `name`/`testName`, `hospitalId`, `code`/`testCode`, `department`, `category`, `specimenType`, `parameters[]` (reference ranges + units). **No LOINC / SNOMED code field exists.** |
| **LabTestResult** ([labTestResult.model.js](file:///D:/HMS/server/src/models/labTestResult.model.js)) | Master DB | `hospitalId`, `patientId`, `patientSnapshot`, `orderId`, `sampleId`, `barcode`, `testId`, `testCode`, `testName`, `department`, `resultStatus: ['PENDING','DRAFT','SUBMITTED','UNDER_REVIEW','CORRECTION_REQUESTED','REJECTED','VERIFIED','CANCELLED']`, `resultParameters: [{ parameterName, parameterCode, enteredValue, numericValue, unit, referenceRangeText, abnormalFlag, criticalFlag, remarks }]`, `clinicalFindings`, `verifiedBy`, `verifiedByName`, `verifiedAt`, `revisionNumber` |
| **LabReport** ([labReport.model.js](file:///D:/HMS/server/src/models/labReport.model.js)) | Master DB (LMS routes) | `hospitalId`, `orderId`, `orderNumber`, `reportNumber` (`REP-<CODE>-<YYYYMMDD>-<SEQ>`), `reportType`, `department`, `patientId`, `userId` (ref `User`), `patientSnapshot`, `referringDoctor`, `tests: [{ testResultId, testId, testCode, testName, department, methodology, sampleType, collectedAt, verifiedAt, verifiedByName, parameters[], overallRemarks, clinicalNotes }]`, `overallInterpretation`, `clinicalNotes`, **`finalizedSnapshot`** (immutable snapshot written on `/release`), `revisionNumber`, **`reportStatus: ['PENDING','GENERATED','UNDER_REVIEW','APPROVED','RELEASED','REJECTED','AMENDMENT_PENDING','SUPERSEDED','CANCELLED','UPLOADED']`**, `approvedBy`/`At`, `releasedBy`/`At`, `pdfUrl`, `pdfStorageKey`, `appointmentId`, `testNames[]`, `reportFile: { url, fileId, name, uploadedAt }` *(legacy upload)* |
| **Report** ([report.model.js](file:///D:/HMS/server/src/models/report.model.js)) | Master DB | `appointmentId`, `patientId` (ref `User`), `category`, `notes`, `fileName`, `url`, `fileId`, `mimeType`, `size`, `uploadedByRole: ['Doctor','Nurse','Receptionist','Admin','Staff','Patient','Other']`, `hospitalId`, `uploadedAt`, `extractedText`, `aiSummaryText` |
| **UploadedFile** ([uploadedFile.model.js](file:///D:/HMS/server/src/models/uploadedFile.model.js)) | Master DB | `fileName`, `url`, `fileId`, `mimeType`, `size`, `tags[]`, `uploadDate` |
| **ConsentCategory** / **ConsentTemplate** | Master DB | Procedural `.docx` hospital consent forms ONLY — **unrelated to ABDM M2 HI Consent Artefacts** |

### 5.5 Existing ABDM Collections (All 10 Master-DB Models)

| Model (File) | Purpose | Critical Fields & Notes |
|---|---|---|
| `AbdmBridge` (`abdmBridge.model.js`) | Bridge URL registration singleton | `clientId` (unique), `bridgeUrl`, `lastRegisteredAt`, `lastStatus`, `lastMessage`, `updatedBy` |
| `AbdmCareContext` (`abdmCareContext.model.js`) | **M2 Registry** — maps local visits/reports/summaries to ABDM care contexts | `hospitalId` (ref `Hospital`), `patientId` (`ref: 'User'` — **lacks `patientModel` ref for `ClinicPatient`!**), `referenceNumber` (unique `{hospitalId, referenceNumber}`), `hiType: ['OPConsultation','Prescription','DiagnosticReport','DischargeSummary','ImmunizationRecord','WellnessRecord','HealthDocumentRecord','Invoice']`, `sourceModel`, `sourceId`, `display`, `visitDate`, `status: ['CREATED','LINK_REQUESTED','LINKED','FAILED']`, `abhaAddress`, `linkedAt`, `lastRequestId`, `error` |
| `AbdmConsent` (`abdmConsent.model.js`) | **M2 Consent Stub** | **Minimal 15-line schema:** `{ hospitalId, consentId (unique {hospitalId, consentId}), status (default 'UNKNOWN'), patientAbhaAddress, detail: Mixed, lastNotifiedAt }`. Does not enforce structured expiry/dateRange/hiType validation in queries or track transfer runs. |
| `AbdmConsentAgreement` (`abdmConsentAgreement.model.js`) | Immutable M1 disclosure consent ledger (`v1.4`, EN/HI) | `hospitalId`, `patientId` (`patientModel: 'User' \| 'ClinicPatient'`), `sessionId`, `purpose`, `status: ['GRANTED','WITHDRAWN']`, `consentVersion`, `grantedAt`, `expiresAt`, `evidence` |
| `AbdmInbox` (`abdmInbox.model.js`) | Async webhook inbox + retry queue | `requestId`, `path` (unique `{requestId, path}`), `hipId`, `hospitalId`, `payload`, `status: ['RECEIVED','PROCESSING','PROCESSED','FAILED','UNHANDLED']`, `attempts`, `lockedAt`, `lastAttemptAt`, `processedAt`, `error`, `meta`, `receivedAt` (30d TTL) |
| `AbdmLinkToken` (`abdmLinkToken.model.js`) | Encrypted M2 HIP Link Token store | `hospitalId`, `patientId` (`refPath: 'patientModel'`), `patientModel`, `abhaAddress`, `requestId`, `tokenHash`, `tokenEncrypted` (HKDF+AES-256-GCM `v2`), `encryptionVersion`, `status: ['PENDING','READY','FAILED','REVOKED','EXPIRED','USED']`, `expiresAt`, `usedAt`, `revokedAt`, `error` |
| `AbdmOtpQuota` (`abdmOtpQuota.model.js`) | Atomic OTP rate/cooldown/lock tracker | `hospitalId`, `flow`, `scopeKey`, `sendCount`, `lastOtpSentAt`, `windowStartedAt`, `sendingLockUntil`, `resendLockedUntil`, `lastTxnId`, `expiresAt` (TTL) |
| `AbdmReviewAudit` (`abdmReviewAudit.model.js`) | Identity mismatch / manual review audit queue | `hospitalId`, `clinicType`, `patientId` (`refPath: 'patientModel'`), `scanShareQueueId`, `txnId`, `sessionId`, `flow`, `decision: ['MATCHED','MISMATCH','MANUAL_REVIEW','PENDING_VERIFICATION']`, `reviewStatus: ['NOT_REQUIRED','PENDING_REVIEW','APPROVED_LINK','REJECTED_LINK','RESOLVED']`, `fieldComparisons`, `pendingCandidateAbha` |
| `AbdmScanShareQueue` (`abdmScanShareQueue.model.js`) | Scan & Share walk-in queue | `hospitalId`, `hipId`, `requestId`, `context`, `tokenNumber` (`100-999`), `expiresAt`, `status: ['PENDING','PROCESSED','MANUAL_REVIEW','EXPIRED','FAILED','REJECTED']`, `acknowledgementStatus: ['PENDING','SUCCESS','FAILURE']`, `identityStatus`, `patientId` (`refPath: 'patientModel'`), `patientModel`, `patientMrn`, `sharedProfile`, `reviewId`, `receivedAt` |
| `AbdmTxn` (`abdmTxn.model.js`) | 15–35 min ephemeral M1/M2 transaction & encrypted X/R/T token store | `txnId`, `flow`, `hospitalId`, `patientId` (`refPath: 'patientModel'`), `patientModel`, `otpHash`, `status: ['ACTIVE','PROCESSING','VERIFIED','CONSUMED','LOCKED','EXPIRED','FAILED']`, `attempts`, `maxAttempts`, `resendCount`, `maxResends`, `encryptedXToken`, `encryptedRToken`, `encryptedTToken`, `expiresAt`, `meta`, `createdAt` (35m TTL) |

---

## 6. Clinical Lifecycle Hook Points for M2 HIP-Initiated Linking

Today, `hip.service.js` exports `createCareContext(...)`, `requestLinking(...)`, `linkPendingForPatient(...)`, and `setSmsSender(...)`, **none of which have any runtime caller in the clinical backend**. Below are the exact insertion points verified in code:

### 6.1 OPD Consultation Completion & Prescription Save

| Flow | Exact File & Route / Function | DB Written | Available Data (`IDs` & Payloads) | Recommended M2 Hook Trigger & Notes |
|---|---|---|---|---|
| **1. Doctor OPD Prescription / Diagnosis (`PATCH`)** | `POST/PATCH /api/doctor/appointments/:id/prescription` ([doctor.routes.js](file:///D:/HMS/server/src/routes/doctor.routes.js#L663-L911)) | **Master DB** (`Appointment`, `LabReport`, `PharmacyOrder`, `Notification`) | `hospitalId`, `appointment._id`, `appointment.userId` (`User`) or `appointment.clinicPatientId` (`ClinicPatient`), `appointment.diagnosis`, `appointment.doctorNotes`, `appointment.pharmacy[]`, `appointment.prescriptions[]`, `appointment.vitals`, `req.user.id` | Call after `await appointment.save()` (~line 734) & `PharmacyOrder` creation when `diagnosis \|\| pharmacy.length \|\| prescriptions.length \|\| status === 'completed'`. Existing Socket.IO emits to `io.to('lab')` only (`line 841`). |
| **2. Free OPD / Doctor Tray Complete & Save Rx** | `PATCH /api/doctor/tray/:appointmentId/complete` & `/appointments/:id/complete-consultation` -> `doctorOpd.controller.js:116` -> `doctorOpdService.completeConsultation` ([doctorOpd.service.js](file:///D:/HMS/server/src/services/doctorOpd.service.js#L489-L523)) & `POST /api/doctor/prescriptions` -> `savePrescription` ([doctorOpd.service.js](file:///D:/HMS/server/src/services/doctorOpd.service.js#L1211-L1288)) | **Master DB** (`Appointment`) | `hospitalId`, `appt._id`, `appt.userId`, `appt.clinicPatientId`, `doctorId`, `doctorUserId`, `appt.diagnosis`, `appt.pharmacy[]`, `appt.vitals` | Call immediately after `await appt.save()` in both `completeConsultation` (`line 521`) and `savePrescription` (`line 1286`). Currently zero Socket.IO or notification dispatch occurs here. |
| **3. Structured Clinical Visit Finalization** | `POST /api/clinical/diagnose/:visitId` ([clinical.routes.js](file:///D:/HMS/server/src/routes/clinical.routes.js#L54-L205)) | **Master DB** (`ClinicalVisit`, `PharmacyOrder`, `LabReport`, `Notification`) | `hospitalId`, `visit._id`, `visit.appointmentId`, `visit.patientId` (`User._id`), `req.user.id`, `visit.intake` (vitals/complaints), `visit.doctorConsultation` (diagnosis, prescription, labTests) | Call after `ClinicalVisit.findOneAndUpdate(..., { status: 'completed' })` (`line 78`). Dispatches notifications + Socket.IO (`pharmacy`, `lab`). |
| **4. Simple Clinic Consultation Complete / Update** | `PUT /api/clinic/appointments/:id/complete` & `PUT /api/clinic/appointments/:id/update-consultation` ([clinic.routes.js](file:///D:/HMS/server/src/routes/clinic.routes.js#L967-L1115)) | **Master DB** (`Appointment`, `ClinicPatient`, `LabOrder`) | `hospitalId = hid(req)`, `appt._id`, `appt.clinicPatientId` (`ClinicPatient._id`) / `appt.userId`, `appt.diagnosis`, `appt.pharmacy[]`, `appt.vitals`, `appt.labTests[]` | Call after `await appt.save()` (`line 988` / `1065`). Note `patientId` is `ClinicPatient._id`, requiring `patientModel: 'ClinicPatient'` on `AbdmCareContext`! |
| **5. Voice Scribe Clinical Note Merge** | `PUT /api/voice-scribe/:id/approve` ([voiceScribe.routes.js](file:///D:/HMS/server/src/routes/voiceScribe.routes.js#L185-L298)) | **Master DB** (`VoiceScribe`, `Appointment`, `AuditLog`) | `hospitalId`, `scribe._id`, `scribe.appointmentId`, `scribe.patientId`, `scribe.doctorId`, `scribe.clinicalSummary`, `scribe.soap` | Optionally trigger/update OPD Care Context after `await appointment.save()` (`line 260`) when SOAP summary merges into `Appointment`. |

### 6.2 Lab Report Verification & Release

| Flow | Exact File & Route / Function | DB Written | Available Data (`IDs` & Payloads) | Recommended M2 Hook Trigger & Notes |
|---|---|---|---|---|
| **1. Official Lab Report Release (Recommended Primary)** | `POST /api/lab/reports/:id/release` ([labReport.routes.js](file:///D:/HMS/server/src/routes/labReport.routes.js#L978-L1113)) | **Master DB** (`LabReport`, `LabOrder`) | `report.hospitalId`, `report._id`, `report.reportNumber`, `report.orderId`, **`report.userId` (`User._id`)**, `report.patientId` (MRN string), `report.patientSnapshot`, `report.tests[]`, `report.finalizedSnapshot`, `report.releasedAt`, `report.pdfUrl` | **Best single LMS hook** after `await report.save()` (`line 1080`). Official status becomes `RELEASED`, immutable `finalizedSnapshot` is populated, and `publicAccessUrl` token is created. *(Check `report.userId` vs `report.patientSnapshot` for walk-in/clinic linkage).* |
| **2. Pathologist Approval / Result Verify** | `POST /api/lab/reports/:id/approve` ([labReport.routes.js](file:///D:/HMS/server/src/routes/labReport.routes.js#L779-L899)) & `POST /api/lab/results/:id/verify` ([labResult.routes.js](file:///D:/HMS/server/src/routes/labResult.routes.js#L1707-L1900)) | **Master DB** (`LabTestResult`, `LabReport`) | `result.hospitalId`, `result._id`, `result.orderId`, `result.patientId` (`User._id`), `result.resultParameters[]`, `linkedReport._id` (`APPROVED` status) | Keep `APPROVED` as signed-awaiting-release; only push Care Context on `/release` (unless hospital policy shares immediately on `/approve`). Note `labResult.routes.js` `/verify` calls `upsertFinalizedLabReportForOrder` leaving `LabReport` in `APPROVED`. |
| **3. Legacy Lab PDF Upload** | `POST /api/lab/upload-report/:reportId` ([lab.routes.js](file:///D:/HMS/server/src/routes/lab.routes.js#L154-L230)) | **Master DB** (`LabReport`, `Appointment`, `Notification`) | `report.hospitalId`, `report._id`, `report.userId` (`User._id`), `report.appointmentId`, `report.reportFile.url` (ImageKit URL), `report.testNames[]` | Secondary hook after `await report.save()` (`line 187`) for facilities using file-upload lab reports instead of LMS parameter reports. Emits `io.to(doctorId).emit('new_notification')`. |

### 6.3 IPD Discharge Summary Finalization

| Flow | Exact File & Route / Function | DB Written | Available Data (`IDs` & Payloads) | Recommended M2 Hook Trigger & Notes |
|---|---|---|---|---|
| **1. Discharge Summary Signed & Finalized** | `POST /api/ipd-clinical/admissions/:admissionId/discharge-summary` ([ipdClinical.routes.js](file:///D:/HMS/server/src/routes/ipdClinical.routes.js#L1669-L1790)) | **`req.tenantDb` (Tenant DB primary)** or Master DB fallback | `hospitalId`, `admission._id`, `admission.ipdNumber`, **`admission.patientId` (Master `User._id`)**, `admission.dischargeSummary` (`status: 'FINALIZED'`, `doctorId`, `doctorSignedAt`, `dischargeMedications[]`, `diagnosis`, course, vitals, investigations) | Trigger **strictly when `status === 'FINALIZED'`** right after `await admission.save()` (`line 1756`). Emits `io.to('hospital_${hospitalId}').emit('discharge_summary_updated')`. Remember M2 reader must query **Tenant DB** for `Admission`! |
| **2. Administrative Bed / Billing Discharge** | `PUT /api/admissions/:id/discharge` ([admission.routes.js](file:///D:/HMS/server/src/routes/admission.routes.js#L1126-L1268)) | **Tenant DB** + best-effort mirror to Master DB | `hospitalId`, `admission._id`, `admission.patientId` (`User._id`), `admission.dischargeDate`, `admission.dischargeSummary` | Fallback check: if `admission.dischargeSummary?.status === 'FINALIZED'` and no `AbdmCareContext` (`hiType: 'DischargeSummary'`, `sourceId: admission._id`) exists yet, create/link at `line 1213`. |

### 6.4 Patient Clinical Document Uploads (`HealthDocumentRecord`)

| Flow | Exact File & Route / Function | DB Written | Available Data (`IDs` & Payloads) | Recommended M2 Hook Trigger & Notes |
|---|---|---|---|---|
| **1. Patient Profile Document Upload** | `POST /api/patients/:id/documents` ([patient.routes.js](file:///D:/HMS/server/src/routes/patient.routes.js#L652-L726)) | **Master DB** (`User.fertilityProfile.documents[]`) | `hid`, `user._id`, `docEntry: { fileName, docType, url (ImageKit), fileId, mimeType, extractedText }` | Hook after `await user.save()` (`line 719`) for `HealthDocumentRecord` *(caveat: array items do not specify `{ _id: true }`; give each subdoc an explicit `_id` or deterministic hash as `sourceId`)*. |
| **2. Appointment / Clinical Report Upload (with OCR)** | `POST /api/reports/upload` ([report.routes.js](file:///D:/HMS/server/src/routes/report.routes.js#L452-L620)) | **Master DB** (`Report`, `Appointment`, `User`) | `hospitalId`, `newReport._id`, `targetPatientId`, `appointmentId`, `newReport.category`, `newReport.url`, `mimeType`, `extractedText` | Hook after `await newReport.save()` (`line 556`) mapping `category` to `DiagnosticReport` or `HealthDocumentRecord`. |
| **3. Simple Clinic Patient Report Upload** | `POST /api/clinic/patients/:id/reports` ([clinic.routes.js](file:///D:/HMS/server/src/routes/clinic.routes.js#L592-L621)) | **Master DB** (`ClinicPatient.reports[]`, local disk `uploads/patient-reports/`) | `clinicId = hid(req)`, `patient._id`, created subdoc `patient.reports[last]._id`, `filename`, `mimetype` | Hook after `await patient.save()` (`line 614`) using `patientModel: 'ClinicPatient'` + local disk file reader on `onHealthInfoRequest`. |

### 6.5 Existing Notification & SMS Infrastructure for `hipService.setSmsSender`

- `server/src/utils/otpService.js` already supports **MSG91** (`POST https://control.msg91.com/api/v5/otp` using `MSG91_AUTH_KEY` / `MSG91_TEMPLATE_ID`) and **Twilio** (`TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_PHONE_NUMBER`) with demo-number safeguards (`isInPacificDemoSandbox()`), while `server/src/services/email.service.js` configures **Nodemailer** SMTP. Neither is wired to `hip.service.js` `setSmsSender(fn)` yet (`onLinkInit` throws if `_smsSender` is unset in non-sandbox mode).

---

## 7. Dependencies, Infra & Readiness Gaps for M2 (HIP V3)

### 7.1 `server/package.json` Capability Matrix

| Capability | Installed Packages | M2 Readiness Assessment |
|---|---|---|
| HTTP / Gateway REST | `axios ^1.6.0` | Ready |
| Gateway JWT Signature Verification | `jose ^6.2.12`, `jsonwebtoken ^9.0.2` | Ready (JWKS + SPKI PEM active) |
| **Fidelius Crypto (X25519 ECDH + HKDF-SHA256 + AES-256-GCM)** | **Node 18+/22 built-in `node:crypto`** | **Supported natively (`generateKeyPairSync('x25519')`, `diffieHellman`, `hkdfSync`, `createCipheriv('aes-256-gcm')`)** — *must verify Node version on Hostinger/Render* |
| **FHIR R4 Bundle Construction & Validation** | **NONE** (`fhir` / validator missing) | **Missing** — must build deterministic NRCES FHIR R4 Bundle/Composition/Resource builders (or install validator pkg + schema tests) |
| **Multi-Instance Rate Limiting / Caching** | `express-rate-limit ^8.5.1` (`abdm.redisStore.js` coded, **NO `ioredis`/`redis` installed**) | **Single-instance MemoryStore only** unless `redis` / `ioredis` is installed & configured |
| **Durable M2 Data Push Queue** | **NONE** (no Bull/BullMQ/Agenda; Mongo `AbdmInbox` 30s poller only) | **Gap** — long/heavy HI data transfers need Mongo-backed job state (`AbdmDataTransferRequest` / extended `AbdmInbox` + worker) |
| Clinical PDF Fallback Generation | `pdfkit ^0.19.1` (server LMS reports only), `imagekit ^6.0.0`, `libreoffice-convert`, `docxtemplater` | OPD Rx & IPD Discharge Summary PDFs are currently client-side (`jspdf`); server needs PDFkit/FHIR Binary builder or structured FHIR-only output |

### 7.2 Complete ABDM Environment Variable Key Inventory (Keys Only — Zero Secrets)

| Variable Key | Purpose / Example Non-Secret Value | Present in `server/.env` |
|---|---|---|
| `ABDM_ENV` | `sandbox` \| `prod` | Yes (`sandbox`) |
| `ABDM_CLIENT_ID`, `ABDM_CLIENT_SECRET` | NHA Gateway OAuth2 client credentials | Yes |
| `ABDM_X_CM_ID` | Gateway Consent Manager ID (`sbx` in sandbox / `abdm` in prod) | Yes |
| `ABDM_GATEWAY_BASE` | Example: `https://dev.abdm.gov.in/api/hiecm` | Yes |
| `ABDM_ABHA_BASE` | Example: `https://abhasbx.abdm.gov.in/abha/api` | Yes |
| `ABDM_PHR_WEB_BASE` | Example: `https://phrsbx.abdm.gov.in` (Scan & Share QR target) | Default in config (`.env.example`) |
| `ABDM_BRIDGE_URL` | Registered webhook base URL (`https://api.medical365.in`) | Yes |
| `ABDM_JWKS_URL` | Gateway public JWKS (`https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs`) | Yes |
| `ABDM_CALLBACK_PUBLIC_KEY` | Optional SPKI PEM fallback if JWKS unused | `.env.example` |
| `ABDM_ALLOW_UNSIGNED_CALLBACKS` | Dev/sandbox bypass only (blocked in prod) | Yes |
| `ABDM_SANDBOX_FIXED_OTP` | Sandbox test OTP (`123456`) | Yes |
| `ABDM_DATAPUSH_ENABLED` | M2 HI data push feature gate (currently `false`) | Yes (`false`) |
| `ABDM_TOKEN_ENCRYPTION_KEY`, `ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS` | 32+ byte base64/hex key for HKDF+AES-256-GCM vault (`AbdmTxn` & `AbdmLinkToken`) | `ABDM_TOKEN_ENCRYPTION_KEY` Yes |
| `ABDM_JWT_ISSUER`, `ABDM_JWT_AUDIENCE`, `ABDM_BLOCK_OUTBOUND` | Optional callback JWT checks & outbound test sandbox guard | `.env.example` |
| `ABDM_REQUEST_TIMEOUT_MS`, `ABDM_RETRY_COUNT` | Gateway HTTP client timeouts & GET retries (`15000`, `2`) | `.env.example` |
| `ABDM_OTP_RESEND_COOLDOWN_MS`, `ABDM_OTP_MAX_RESENDS`, `ABDM_OTP_RESEND_LOCK_MS`, `ABDM_OTP_MAX_ATTEMPTS`, `ABDM_TXN_TTL_MS` | OTP abuse & transaction TTL tuning | `.env.example` |
| `ABDM_MULTI_INSTANCE`, `ABDM_RATE_LIMIT_STORE_MODULE`, `ABDM_REDIS_URL`, `ABDM_REDIS_KEY_PREFIX`, `ABDM_CALLBACK_RATE_LIMIT_MAX` | Multi-instance rate limiter & Redis store controls | `.env.example` |

### 7.3 Consolidated M2 (HIP V3) Readiness Blockers & Recommendations

1. **Verify V3 Sandbox Endpoint Paths Before Coding (`abdm.config.js`):**
  - `generateToken: '/v3/token/generate-token'` and `linkCareContext: '/hip/v3/link/carecontext'` must be verified live against the NHA V3 sandbox OpenAPI spec (many V3 HIECM paths are `/hip/v3/link/token` or `/token/v3/generate-token`).
  - Add the missing HI Transfer completion **Notify** path (e.g. `healthInfoNotify: '/data-flow/v3/health-information/notify'`) and callback route patterns in `abdm.inbox.processor.js` if V3 HIECM sends version-prefixed callbacks (e.g. `/v3/hip/...`, `/consent/v3/request/hip/notify`, `/data-flow/v3/health-information/hip/request`).
2. **Harden `AbdmCareContext` & `AbdmConsent` Models:**
  - Extend `AbdmCareContext`: add `patientModel: { type: String, enum: ['User', 'ClinicPatient'], default: 'User' }` and `sourceDb: { type: String, enum: ['master', 'tenant'], default: 'master' }` so clinic & tenant-DB IPD/OPD records resolve cleanly without scanning both DBs blindly; fix `onCareContextLinked` (`hip.service.js:398`) to filter by `hospitalId`.
  - Expand `AbdmConsent`: store parsed NHA consent artefact (`patientId`, `abhaAddress`, `hiTypes[]`, `permission: { accessMode, dateRange: { from, to }, dataEraseAt }`, `careContexts[]`, `purpose`, `grantedAt`, `revokedAt`, `expiredAt`) and enforce consent validation (`GRANTED`, not expired/revoked, `careContext` & `hiType` & `visitDate` within `dateRange`) inside `onHealthInfoRequest`.
3. **Wire Clinical Hooks + SMS Sender + Async Auto-Linking:**
  - Connect `hipService.setSmsSender(...)` in `server.js` using a **transactional SMS template** (not OTP-only MSG91 `/v5/otp` if link-init sends free text, or use MSG91 OTP endpoint matching DLT template for ABDM link OTP). (`onLinkConfirm` already enforces 5-attempt + 15-min lockout via `AbdmTxn`.)
  - Add a non-blocking helper (e.g., `hipService.recordAndLinkCareContext(...)`) called safely (try/catch or background queue) at Section 6 hook sites (`Appointment` complete/prescription, `LabReport` `/release`, `Admission` `dischargeSummary` `FINALIZED`, patient document upload). Auto-link via `linkPendingForPatient` whenever a valid `AbdmLinkToken` exists, or invoke `on-generate-token` automatically when absent.
4. **Build FHIR R4 Mappers + NRCES Compliance Gap Mitigation:**
  - HMS clinical fields use free text for `diagnosis`, `symptoms`, `pharmacy[].medicineName`, and `LabTest.name` (with **no `Doctor.hprId`** and **no `LabTest.loincCode`**). M2 FHIR builders (`OPConsultRecord`, `Prescription`, `DiagnosticReport`, `DischargeSummary`, `HealthDocumentRecord`) must wrap free text into NRCES-valid `Composition` + `Patient` + `Practitioner` + `Organization` (`hipId`) + `Encounter` + `Condition`/`MedicationRequest`/`DiagnosticReport`/`Observation`/`DocumentReference` (using `text` / uncoded `CodeableConcept` + attached `Binary`/ImageKit/PDFkit PDF where applicable, and falling back to Hospital MRN/doctorId until HPR/LOINC fields are added).
5. **Implement Fidelius Encryption & Chunked Async `dataPushUrl` Delivery:**
  - Persist `AbdmDataRequest` job state (linked to `AbdmInbox`) containing `transactionId`, `consentId`, `dataPushUrl`, `receiverKeyMaterial`, `status`, and per-careContext page progress.
  - Generate ephemeral X25519 HIP keypair + nonce, derive AES-256-GCM key via HKDF-SHA256 (`crypto.diffieHellman` + `crypto.hkdfSync` + AES-256-GCM), `POST` encrypted `entries[]` + `keyMaterial` to `req.dataPushUrl`, and send NHA `/notify` (`DELIVERED` / `ERRORED`). Guard memory on large `ImageKit` PDF base64 attachments (`AbdmInbox` / Worker memory on Hostinger/Render).
6. **Close Scan & Share & UI Gaps:**
  - `onPatientShare` in `hip.service.js` should emit Socket.IO `abdmScanShareUpdate` to `hospital_${hospitalId}` immediately upon queue insertion (not only on manual `/accept` in `abdm.scanShare.routes.js`).
  - Build dedicated frontend M2 views (separate from procedural `.docx` `ConsentManagement.jsx`): an HIP **Consent Artefacts & HI Push Logs** panel in Hospital/Clinic Admin (`AbdmReadinessPanel.jsx` tab or subpage) and a Care Context link status badge + manual retry button on OPD/IPD/Lab views.