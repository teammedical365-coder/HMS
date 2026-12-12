# ABDM API Integration & Technical Mapping Specification — Medical365 HMS

| Document Metadata | Value |
| :--- | :--- |
| **Document Version** | `1.0` |
| **Date** | `2026-12-10` |
| **Standard** | ABDM HIE-CM v3 (`consent/v3`, `data-flow/v3`, `hip/v3`, `user-initiated-linking/v3`, `patient-share/v3`) & ABHA v3 (`/v3/enrollment`, `/v3/profile`, `/v3/phr/web`) |
| **Sandbox / Prod Bases (`abdm.config.js`)** | Gateway: `https://dev.abdm.gov.in/api/hiecm` (`sbx`) / `https://apis.abdm.gov.in/api/hiecm` (`abdm`)<br>ABHA: `https://abhasbx.abdm.gov.in/abha/api` / `https://abha.abdm.gov.in/api/abha`<br>PHR Web: `https://phrsbx.abdm.gov.in` / `https://phr.abdm.gov.in`<br>Bridge: `https://api.medical365.in` |

> Every schema marked **`CONTRACT VERIFICATION REQUIRED`** reflects known ABDM HIE-CM v3 gateway/peer specification differences verified in project source code (`m3.gateway.service.js`, `M3_API_MAPPING.md`, `m3.callback.service.js`) that require live NHA Sandbox OpenAPI YAML / Gateway confirmation in **M3-H**.

---

## 1. End-to-End API & Async Callback Sequence

```mermaid
sequenceDiagram
    participant Client as Medical365 UI
    participant Express as Medical365 Backend (/api/abdm/*)
    participant GW as ABDM Gateway / ABHA v3
    participant Bridge as Medical365 Bridge Webhook + Peer Push

    Client->>Express: JWT + Endpoint Request (M1 / M2 / M3)
    Express->>Express: RBAC + Tenant JWT HospitalId + Validation
    Express->>GW: HTTPS + Gateway OAuth2 Bearer + REQUEST-ID + TIMESTAMP + X-CM-ID (+ X-HIP-ID / X-HIU-ID)
    GW-->>Express: Sync Response (200 / 202 Accepted)
    GW->>Bridge: Signed Webhook Callback (RS256/ES256 JWT + X-CM-ID + REQUEST-ID + TIMESTAMP)
    Bridge->>Bridge: verifyAbdmCallback + AbdmInbox Queue (200 Share / 202 Else)
    Bridge-->>Express: Async 3-Tier Processor (M3 -> M2 -> Legacy M1)
    Note over Express,Bridge: M2 HIP / M3 HIU data exchange also connects peer-to-peer over HTTPS dataPushUrl
```

---

## 2. Shared Authentication, Gateway Session & Bridge Admin Contracts

### 2.1 ABDM Gateway Session & Certificate

| Internal Usage / Caller | ABDM External Endpoint | Method | Auth Method | Outbound Headers | Request Schema | Response Schema | Transformation & Validation | Error Mapping | Source File |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `abdmClient.getGatewayToken()` / M2 token adapter | `{gatewayBase}/gateway/v3/sessions` *(Sandbox `404` fallback: `{legacyGatewayBase}/v0.5/sessions`)* | `POST` | Client credentials (`ABDM_CLIENT_ID`, `ABDM_CLIENT_SECRET`) | `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`, `Content-Type: application/json` | `{ clientId, clientSecret, grantType: "client_credentials" }` | `{ accessToken, expiresIn, tokenType }` | Caches token in memory; refreshes early & retries once on upstream HTTP `401` | Upstream `401` on user actions -> HTTP `502` (never leaks raw clientSecret) | `server/src/modules/abdm/abdm.client.js:199-245`; `hipGateway.adapter.js` |
| `abdmClient.getAbhaPublicKeyPem()` | `{abhaBase}/v3/profile/public/certificate` | `GET` | Gateway OAuth2 Bearer | Standard ABDM headers | None | `{ publicKey, encryptionAlgorithm }` | Wraps PEM if header absent; parses `encryptionAlgorithm` dynamically -> `sha1` vs `sha256` OAEP (**throws on unknown**); 6h cache | Unknown algorithm fails closed (`500`/`502`) | `server/src/modules/abdm/abdm.client.js:71-85,333-380` |

### 2.2 Facility Bridge Administration (`/api/abdm/bridge/*`)

| Internal Endpoint | ABDM External Endpoint | Method | Internal Auth / RBAC | Outbound Request / Notes | Validation & Error Mapping | Source File |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- |
| `GET /api/abdm/bridge/config` | `GET {gatewayBase}/gateway/v3/bridge-services` | `GET` | `verifyToken` + `requirePlatformAdmin` | Probes registered services & operational readiness (redacts `clientSecret`, masks `clientId`) | `403` for tenant/demo admins | `abdm.bridge.routes.js`, `abdm.bridge.service.js` |
| `GET /api/abdm/bridge/readiness` | *(Local Diagnostics)* | `GET` | `verifyToken` + `requirePlatformAdmin` | Returns `getReadinessReport()` + DB indexes, Redis store, callback JWKS & M3 sub-report | Zero secret exposure | `abdm.config.js:424-540`, `abdm.bridge.controller.js` |
| `PATCH /api/abdm/bridge/url` | `PATCH {gatewayBase}/gateway/v3/bridge/url` | `PATCH` | `verifyToken` + `requirePlatformAdmin` | Ignores request body URL; uses `ABDM_BRIDGE_URL` (`https://api.medical365.in`), probes `/v0.5/users/auth/on-init` (`skipProbe` optional, else `409`) | Blocks `medical365.in`/`www.medical365.in`, HTTP, raw IPs | `abdm.bridge.service.js:215` |
| `GET /api/abdm/bridge/probe` & `/verify` | `GET {gatewayBase}/gateway/v3/bridge-services` | `GET` | `verifyToken` + `requirePlatformAdmin` | Live probe / Gateway service lookup | `403` non-platform admin; `503` if outbound blocked | `abdm.bridge.routes.js` |
| `PUT /api/abdm/bridge/hospitals/:hospitalId/hip` | `PUT {servicesUrl}` (`/devservice/v1/bridges/addUpdateServices`, `405` fallback `POST`) | `PUT` | `verifyToken` + `requirePlatformAdmin` | Body `[{ id, name, type: "HIP", active: true, alias }]` | Validates `^[A-Za-z0-9_-]{3,64}$`; duplicate `hipId` -> `409` | `abdm.bridge.service.js:257` |
| `GET /api/abdm/bridge/hospital` | *(Local Read)* | `GET` | `verifyToken` + `requireHospitalAdmin` | Returns own facility HIP/HIU/Scan & Share/readiness summary | `403` for clinicians & cross-tenant | `abdm.bridge.routes.js` |

---

## 3. Milestone 1 (M1 — ABHA & Scan & Share) API Mapping

All internal `/api/abdm/abha/*` and `/api/abdm/scan-share/*` routes enforce `verifyToken`, tenant-bound `hospitalId`, strict RBAC (`authorizeAbhaAccess` / `authorizeAbhaFacilityStaffOnly` / `authorizeAbhaPreRegAccess`), and Redis-compatible `rateLimiter` policies. Outbound PII fields (Aadhaar, mobile, email, OTP, ABHA address/index) are encrypted with ABHA RSA-OAEP public certificate prior to egress.

| Internal Endpoint (`/api/abdm/abha/...`) | External ABDM v3 Endpoint | Method | Internal / Gateway Auth | Request Schema (Internal -> External) | Response Schema | Validation & Transformation | Error Mapping | Source File |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET /consent-template?language=` | *(Local Immutable v1.4 Template)* | `GET` | `authorizeAbhaConsentTemplateAccess` + `StatusLimiter` | Query `language` (`en,hi,bn,ta,te,mr,gu,kn,ml,pa,or,as`) | `{ code: 'abha-enrollment', version: '1.4', entityType: 'PRIVATE', declarations[5] }` | Strips `"government"` terminology per `PRIVATE` mandate | `200` (`403` denied roles) | `abdm.consentTranslations.js` |
| `POST /consent` & `POST /consent/withdraw` | *(Local Append-Only DB)* | `POST` | `authorizeAbhaTemplateAccess` / `Access` | `{ patientId\|sessionId, language, declarations, workerConfirmed, beneficiaryConfirmed }` | `{ success: true, consentRecordId }` | Blocks mutation via `pre` hooks (`403 CONSENT_IMMUTABLE`); alt-doc checkbox #2 must be `false` for Aadhaar OTP | `400` invalid declarations | `abdmConsentAgreement.model.js` |
| `POST /create/start` & `/create/resend` | `POST {abhaBase}/v3/enrollment/request/otp` | `POST` | `authorizeAbhaAccess` + OTP Gen/Resend limiters | Int `{ patientId, aadhaar }` -> Ext `{ txnId, scope: ["abha-enrol"], loginHint: "aadhaar", loginId: rsa(aadhaar), otpSystem: "aadhaar" }` | `{ txnId, maskedMobile, resendRemaining }` | Consent v1.4 required (`403`); `^\d{12}$` check (`"Aadhaar Number is not valid"`); `AbdmOtpQuota` 60s / max 2 resends (`30m` lock) | `400`, `403`, `429` lock, `503` guard | `abha.service.js`, `abdmValidation.js` |
| `POST /create/verify` | `POST {abhaBase}/v3/enrollment/enrol/byAadhaar` | `POST` | `authorizeAbhaAccess` + `VerifyLimiter` | Int `{ patientId, txnId, otp, mobile? }` -> Ext `{ authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsa(otp), mobile } }, consent: { code, version } }` | `{ success: true, abha, isNew, requiresMobileUpdate }` | Persists ABHA (`User`/`ClinicPatient`) **before** vaulting `X/R` tokens in `AbdmPatientTokenVault` (AES-256-GCM `v2`); 5-wrong OTP -> 15m lock | `409` dup/replay, `410` expired, `422 ABDM-1204` retains `txnId` | `abha.service.js` |
| `POST /create/mobile/{start,verify}` & `/email/{start,verify}` | `POST {abhaBase}/v3/enrollment/{request/otp,auth/byAbdm}` | `POST` | `authorizeAbhaAccess` | `scope: ["abha-enrol","mobile-verify"\|"email-verify"]`, `otpSystem: "abdm"` | `{ txnId, authResult, message }` | Only triggered when communication mobile/email requires secondary verification | `400`, `429`, `502` | `abha.routes.js`, `abha.service.js` |
| `GET /create/suggestions/:patientId` & `POST /create/abha-address` | `GET /v3/enrollment/enrol/suggestion` & `POST /v3/enrollment/enrol/abha-address` | `GET`/`POST` | `authorizeAbhaAccess` + `StatusLimiter` | Header `TRANSACTION_ID: <txnId>` / Body `{ txnId, abhaAddress, preferred: 1 }` | `{ abhaAddressList }` / `{ preferredAbhaAddress }` | Validates 8–18 char NHA handle rule (`@sbx`/`@abdm`, max 1 `.` & 1 `_`, no edge punctuation) | `409 ABHA_ADDRESS_ALREADY_EXISTS` (`ABDM-1040`/`1102`) | `abha.service.js:2402` |
| `POST /link/{start,resend,verify}` | `POST /v3/profile/login/request/otp` & `/verify` | `POST` | `authorizeAbhaAccess` + OTP limiters | `loginHint: "abha-number"`, `scope: ["abha-login"]` (`AADHAAR_OTP`) OR `["abha-login","mobile-verify"]` (`MOBILE_OTP`) | `{ txnId, message }` / `{ abha, authResult }` | Validates 14-digit ABHA; auto-detects mobile mismatch; archives `X/R` tokens | `400`, `403`, `409` | `abha.service.js` |
| `POST /address/search`, `/address/{start,resend,verify}` | `POST /v3/phr/web/login/abha/{search,request/otp,verify}` + `/phr/web/login/profile/abha-profile` | `POST` | `/search`: `FacilityStaffOnly`; `/start+verify`: `AbhaAccess` | `{ abhaAddress }` -> `{ authMethods, healthIdNumber }` -> OTP w/ `scope: ["abha-address-login", ...]` | `{ authMethods }` / verified PHR profile | Renders ONLY Gateway-returned `authMethods`; patients denied `/address/search` (`403`) | `403` patient on search, `409` dup | `abha.routes.js:47-50` |
| `POST /find-mobile/search`, `/find-mobile/{start,resend,verify}` | `POST /v3/profile/account/abha/search` & `/v3/profile/login/{request/otp,verify}` | `POST` | `/search`: `FacilityStaffOnly`; `/start+verify`: `AbhaAccess` | `mobile: rsa(mobile10)` -> `index: rsa(index)` + `searchTxnId` | Masked index list / verified selected ABHA only | Pre-call `^\d{10}$` check; prompts Create CTA on empty; conflict opens comparison (`VRFY_ABHA_308`) | `400`, `403` patient blocked on search | `abha.routes.js:53-56` |
| `POST /aadhaar-login/{start,resend,verify}` | `POST /v3/profile/login/{request/otp,verify}` | `POST` | `authorizeAbhaAccess` | `loginHint: "aadhaar"`, `scope: ["abha-login"]` | `{ txnId }` / `{ abha }` OR `{ accountExists: false, fallbackSuggested: 'CREATE' }` | Upstream `404 ABDM-1114` transitions cleanly to Create flow retaining Aadhaar | `404 -> 200 fallback` flag / `422` wrong OTP | `abha.routes.js:59-61` |
| `GET /card/:id`, `GET /qr/:id`, `POST /profile/update-mobile/*` | `GET /v3/profile/account/{abha-card,qrCode}` (or PHR equivalents); `GET /request/token` | `GET`/`POST` | `authorizeAbhaAccess` + Patient `X-token` (auto-refreshed via 15d `R-token`) | `X-token: Bearer ...` / `R-token: Bearer ...` | Binary `image/png` (`Cache-Control: no-store`) | Transparently refreshes expired `X-token` using vaulted `R-token` (`P2-2A`); streams `no-store` | `409 ABDM_R_TOKEN_EXPIRED` if 15d vault elapsed | `abha.routes.js:64-67`, `abha.controller.js:220` |
| `POST /lookup`, `POST /unlink`, `/pre-reg/*`, `/reviews/*`, `/audit-mappings` | *(Local Master + Tenant DB & Pre-Reg v3 Flows)* | `GET`/`POST` | `/lookup` & `/reviews/*`: `FacilityStaffOnly`; `/pre-reg`: `PreRegAccess` | Pre-reg `sessionId` finalized via `finalizePreRegAbhaLink` in Reception, Clinic & Lab Reception routes | `{ abha, reviewStatus, suggestedFormFill }` | Atomic `AbdmReviewAudit` lock (`P2-1`), dual M1+M2 cleanup on `unlink` | `409` dup/mismatch; `resolveManualReview` won't approve on persist error | `abha.routes.js:68-80`, `labReception.routes.js` |
| `GET /api/abdm/scan-share/{status,queue}`, `POST /queue/:id/{accept,reject,retry}` | `POST {gatewayBase}/patient-share/v3/on-share` *(Callback: `POST /patient/share`)* | `GET`/`POST` | `FacilityStaffOnly` + `StatusLimiter` | Callback `profile.patient` -> Queue -> Outbound `{ acknowledgement: { status: "SUCCESS"\|"FAILURE", abhaAddress, profile: { context, tokenNumber, expiry } }, response: { requestId } }` | Sync `200` ACK for inbound share; Gateway `202` on `on-share` | Reuses active counter token (`SHARE_PATIENT_PROFILE_702`), creates/matches 1:1 `User`/`ClinicPatient`, emits Socket.IO | `403`, `409`, `502` | `abdm.scanShare.routes.js`, `hip.service.js:588-941` |

---

## 4. Milestone 2 (M2 — HIP) API Mapping

### 4.1 Internal M2 REST APIs (`/api/abdm/hip/*`)

All 12 endpoints use `verifyToken` + `controller.authorizeHipAccess`, strictly enforce `req.user.hospitalId`, block excluded/demo/patient roles (`403`), and support both `User` and `ClinicPatient` (`patientModel`).

| Internal Endpoint (`/api/abdm/hip/...`) | External Gateway Trigger | Method | Request Body / Params | Response Schema | Validation & Transformation | Error Mapping | Source File |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- |
| `GET /patients/:patientId/care-contexts` & `/source-records` | None (Local Read) | `GET` | `?patientModel=User\|ClinicPatient&sourceDb=&sourceModel=&limit=` | `{ success: true, data/records }` | Validates 24-char ObjectId & model parity; resolves tenant `Admission` | `400`, `403`, `404` | `abdmHip.routes.js:15-16` |
| `POST /care-contexts` | None (Creates `CREATED` record; link separately or via auto-hook) | `POST` | `{ patientId, patientModel, hiType, sourceDb, sourceModel, sourceRecordId, recordDate, display, metadata }` | `201` / `200` `{ success: true, created, data }` | Whitelists 8 HI types & 9 source models; truncates `display` <= 100 | `400`, `403`, `404` | `abdmHip.routes.js:17` |
| `GET /patients/:id/link-token/status` & `POST /link-token/generate` | `POST /v3/token/generate-token` | `GET`/`POST` | `{ patientModel, forceRefresh }` | `200` (reused/mocked) / `202 { status: 'PENDING' }` | Requires verified ABHA & ABHA address (`409` if missing); 180d `HipLinkToken` | `409 ABDM_NOT_ENABLED`, `ABHA_NOT_VERIFIED`, `ABHA_ADDRESS_MISSING`; `502` | `hipLinking.service.js` |
| `POST /patients/:id/care-contexts/link` & `POST /care-contexts/:ref/notify` | `POST /hip/v3/link/carecontext` & `/hip/v3/link/context/notify` | `POST` | `{ patientModel, careContextRefs }` / `{ date }` | `200` (empty/mocked) / `202` (`LINK_REQUESTED` / `NOTIFY_REQUESTED`) | Requires usable `READY` token (`X-LINK-TOKEN`) or `LINKED` status for notify | `409 LINK_TOKEN_REQUIRED` / `CARE_CONTEXT_NOT_LINKED`; `502` | `hipLinking.service.js` |
| `POST /patients/:patientId/sms-notify` | `POST /hip/v3/link/patient/links/sms/notify2` | `POST` | `{ patientModel, careContextInfo?, phoneNo\|mobile\|phone }` | `200` (mocked) / `202` (`REQUESTED`) | Validates 10-digit/+91 mobile, non-empty `hip.name`, strips disallowed `careContextInfo` before GW; 30s dedup + mutex; stores masked mobile | `400 PHONE_REQUIRED`/`INVALID_HIP_NAME`, `409 ABDM_NOT_ENABLED`/`SMS_NOTIFY_DUPLICATE`, `502 ABDM-9999`/`ABDM-1024` | `hipLinking.service.js:895-1051`, `abdmHip.controller.js:46` |
| `GET /consents`, `GET /data-transfers`, `GET /patients/:id/fhir-preview/:ref`, `POST /data-transfers/:txnId/retry` | Retry triggers HIU data push + `POST /data-flow/v3/health-information/notify` | `GET`/`POST` | Paginated query / `:referenceNumber` / `:transactionId` | Paginated arrays / `{ valid, validationErrors, bundle }` / transfer result | Builds & validates NRCeS FHIR R4; retry checks consent validity + 20m SLA + `ABDM_DATAPUSH_ENABLED` | `409 ALREADY_TRANSFERRED` / `SLA_EXPIRED` / `CONSENT_NOT_VALID`; `503 ABDM_DATA_PUSH_DISABLED` | `hipDataFlow.service.js`, `hipFhirBuilder.service.js` |

### 4.2 Outbound M2 ABDM HIE-CM v3 Gateway & Peer Calls (`hipConstants.js` + `hipGateway.adapter.js`)

| Flow | External ABDM / Peer URL | Headers | Outbound Request Schema | Expected Response | Notes / Transformation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Generate Link Token | `POST {gatewayBase}/v3/token/generate-token` | Gateway Bearer, `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`, `X-HIP-ID` | `{ abhaNumber?, abhaAddress, name, gender, yearOfBirth }` | `202 Accepted` | Async token delivered via Gateway callback |
| HIP Care-Context Link | `POST {gatewayBase}/hip/v3/link/carecontext` | Standard + **`X-LINK-TOKEN`** | `{ abhaNumber, abhaAddress, patient: [{ referenceNumber, display, careContexts: [{ referenceNumber, display }], hiType, count }] }` | `202 Accepted` | Strictly singular `hiType` & `count === careContexts.length` |
| HIP Context Notify | `POST {gatewayBase}/hip/v3/link/context/notify` | Standard (`X-HIP-ID`) | `{ notification: { patient: { id }, careContext: { patientReference, careContextReference }, hiTypes: [hiType], date, hip: { id } } }` | `202 Accepted` | Marks `lastNotifyRequestId` |
| **SMS Deep-Link Notify** | `POST {gatewayBase}/hip/v3/link/patient/links/sms/notify2` | Standard **WITHOUT `X-HIP-ID` (`omitHipIdHeader: true`)** | `{ notification: { phoneNo: "+91XXXXXXXXXX", hip: { id, name } } }` | `202 Accepted` | Strictly strips `careContextInfo`/`receiverName` before Gateway |
| Discovery / Init / Confirm Replies | `POST {gatewayBase}/user-initiated-linking/v3/{patient/care-context/on-discover, link/care-context/on-init, link/care-context/on-confirm}` | Standard (`X-HIP-ID`) | Standard HIE-CM `transactionId`, `patient[]` / `link{referenceNumber, authenticationType: 'DIRECT', meta}` / `response: { requestId }` | `202 Accepted` | 10m OTP / 5-attempt lockout on `/on-init` & `/on-confirm` |
| Consent & Health Info ACKs | `POST {gatewayBase}/consent/v3/request/hip/on-notify` & `/data-flow/v3/health-information/hip/on-request` | Standard (`X-HIP-ID`) | `{ acknowledgement: { status: 'OK', consentId }, response }` / `{ hiRequest: { transactionId, sessionStatus: 'ACKNOWLEDGED'\|'ERRORED' }, response }` | `202 Accepted` | Rejects wide dates / expired / empty careContexts (`hipConsent.service.js`) |
| **Direct Peer HIU Push** | `POST <consent/hiRequest.dataPushUrl>` | **`Content-Type`, `Accept`, `REQUEST-ID`, `TIMESTAMP` ONLY (strips `X-CM-ID`, `X-HIP-ID`, Gateway JWT)** | `{ pageNumber (0-indexed), pageCount, transactionId, entries: [{ content, media: "application/fhir+json", checksum: md5Hex, careContextReference }], keyMaterial }` | `200`/`202` | HTTPS:443 SSRF validated (`validateDataPushUrl`); `pageSize=5`; `Wei25519` ECDH + GCM |
| HIP Transfer Notify | `POST {gatewayBase}/data-flow/v3/health-information/notify` | Standard (`X-HIP-ID`) | `{ notification: { consentId, transactionId, doneAt, notifier: { type: 'HIP', id }, statusNotification: { sessionStatus: 'TRANSFERRED'\|'FAILED', hipId, statusResponses: [{ careContextReference, hiStatus: 'DELIVERED'\|'ERRORED', description }] } } }` | `202 Accepted` | Sent after all pages push cleanly or transfer errors |

---

## 5. Milestone 3 (M3 — HIU) API Mapping

### 5.1 Internal M3 REST APIs (`/api/abdm/m3/*`) & Peer Push Endpoint (`m3.routes.js`)

All routes under `/api/abdm/m3` enforce `verifyToken`, `authorizeM3(...)`, and `requireM3Enabled` (except `GET /readiness`). Write endpoints apply `abdmM3WriteLimiter` (`60 req/min`).

| Internal Endpoint | Auth / Permission Required | Method | Request Schema | Response Schema | Validation & Security Controls | Error Mapping | Source File |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- |
| `GET /api/abdm/m3/readiness` | `READINESS` (Admins / Platform Admin) | `GET` | Optional `?hospitalId=` (platform admin only) | `{ enabled, runtimeActive, hiuIdConfigured, dataPushUrlValid, fideliusInteropVerified, blockers, pendingExternal }` | Never returns env secrets; reports `jtiReplayMode` | `403` | `m3.config.js`, `m3.controller.js` |
| `GET /api/abdm/m3/consents` & `/:consentRequestId` | `VIEW_SUMMARY` (`patient` self-only, clinicians, governance admins) | `GET` | `?patientId=&status=&limit=` | Paginated consent requests (masked ABHA) + redacted artefacts (`hasEncryptedRawArtefact`) + patient timeline | Tenant JWT authority; cross-patient returns `403`/`404` | `403`, `404` | `m3.controller.js`, `m3.consent.service.js` |
| `POST /api/abdm/m3/consents` | `INITIATE` (Clinicians, Admins, explicit custom perm; `patient` `403`) | `POST` | `{ patientId, patientModel?, purposeCode, hiTypes[], accessMode, dateRange, dataEraseAt, frequency, requester }` | `202 { consentRequest }` | Validates `hiTypes`, `HL7 ActReason`, `REGNO`/`NMC`, persists `INITIATED` **before** calling Gateway | `400`, `403`, `503 M3_DISABLED` | `m3.consent.service.js`, `m3.validation.js` |
| `POST /api/abdm/m3/consents/:id/sync` & `POST /artefacts/:consentId/fetch` | `INITIATE` + patient/tenant scope | `POST` | None | `202` | Sync requires Gateway-assigned `consentRequestId`; Fetch requires active `GRANTED` & matching `hiu.id` | `409`, `404`, `502` | `m3.consent.service.js` |
| `GET /api/abdm/m3/health-info/requests` & `/:requestId` | `VIEW_SUMMARY` | `GET` | `?patientId=&status=` | Paginated / detailed requests (strips `completionLockId` & secrets) | Patient self-ownership enforced | `403`, `404` | `m3.dataflow.service.js` |
| `POST /api/abdm/m3/health-info/request` | `INITIATE` | `POST` | `{ consentId, patientId, patientModel, dateRange, hiTypes[], selectedCareContexts? }` (**`keyMaterial` forbidden!**) | `202 { healthInfoRequest }` | Forbids client `keyMaterial` (`400`), checks expiry/quota/empty-contexts, generates `Wei25519` keypair + vaults private key/nonce (`select:false`), atomic quota + pre-GW rollback | `400`, `403`, `409`, `503 M3E_CRYPTO_BLOCKED` | `m3.dataflow.service.js`, `m3.crypto.service.js` |
| **`POST {ABDM_M3_DATA_PUSH_PATH}`** *(default `/api/abdm/m3/data-push`)* | **Public Edge:** `verifyM3DataPush` (**Dedicated Peer JWKS/PEM JWT**, `iss`/`aud`/`allowedClients`, optional JTI replay, UUID `REQUEST-ID`, +/-15m `TIMESTAMP`) | `POST` | `{ pageNumber, pageCount, transactionId, keyMaterial, entries: [{ content, media, checksum, careContextReference }] }` (`<= 15 MiB`) | `202 { status: 'ACCEPTED', decryptionStatus: 'DECRYPTED'\|'STAGED_UNVERIFIED' }` | Validates `Wei25519` SPKI unconditionally, `X-HIU-ID` consistency, live consent usability, atomic `{ transactionId, pageNumber }` uniqueness; decrypts & vaults encrypted Boundary V1 | `401`, `403 DATA_PUSH_CLIENT_FORBIDDEN`, `409 PAGE_CONFLICT_OR_REPLAY`, `422 INVALID_UTF8_PLAINTEXT`, `503 DATA_PUSH_AUTH_UNCONFIGURED` | `app.js:280`, `m3.callback.service.js:128-357`, `m3.crypto.service.js` |
| `POST /health-info/requests/:txnId/receipt-prepare` & `/complete` | `INITIATE` (Patient `403`) | `POST` | `/complete`: Optional `{ correlationId }` (UUID v4); **forbids** status overrides | `200` transfer/completion result | Lease lock (`completionLockId`), FHIR R4 bundle validation (`document`/`collection`/`searchset`), dispatches `/data-flow/v3/health-information/notify`, re-checks consent post-RTT (`MED-M3F-02`) | `400 CLIENT_STATUS_OVERRIDE_FORBIDDEN` / `INVALID_CORRELATION_ID`, `403 CONSENT_REVOKED_OR_EXPIRED`, `409`, `503` | `m3.dataflow.service.js`, `m3.controller.js` |
| `GET /records`, `GET /records/:id?mode=VIEW\|DOWNLOAD`, `POST /records/purge-expired`, `GET /audit-events` | `VIEW_SUMMARY` (`list`), `DECRYPT_FHIR` (`detail` -> **Clinician & Self-Patient ONLY; Admins `403`**), `ADMIN_PURGE`, `READINESS` | `GET`/`POST` | `mode=VIEW \| DOWNLOAD` | Redacted summaries / decrypted FHIR Bundle / purge count / scrubbed audit logs | Enforces consent usability & `dataEraseAt` on **every** read; `VIEW` consent blocks `DOWNLOAD` (`403 ACCESS_MODE_VIEW_ONLY`); redacts summaries on expired/purged/revoked | `403`, `410 EXPIRED_OR_PURGED` | `abdmM3RetrievedRecord.model.js`, `m3.dataflow.service.js` |

### 5.2 Outbound M3 Gateway Endpoints & Contract Verification Flags

| Method | External Endpoint (`{gatewayBase}...`) | Outbound Payload & Header Notes | Contract Verification Status |
| :---: | :--- | :--- | :--- |
| `POST` | `/consent/v3/request/init` | Sends `X-HIU-ID`, `purpose`, `patient.id`, `hiu.id`, `requester.identifier`, `hiTypes`, `permission` | **`CONTRACT VERIFICATION REQUIRED`** (`requester.identifier.type`: `REGNO` vs `NMC`; `purpose.refUri` value in live Sandbox OpenAPI YAML) |
| `POST` | `/consent/v3/request/status` | `{ consentRequestId }` + `X-HIU-ID` | Verified against HIE-CM v3 baseline; confirm live Sandbox async latency |
| `POST` | `/consent/v3/request/hiu/on-notify` | `{ acknowledgement: [{ status: "OK", consentId }], response: { requestId } }` + `X-HIU-ID` | Auto-sent by `onConsentHiuNotify` |
| `POST` | `/consent/v3/fetch` | `{ consentId }` + `X-HIU-ID` | **`CONTRACT VERIFICATION REQUIRED`** for cryptographic verification of returned `consent.signature` (`signatureVerificationStatus: 'UNVERIFIED_PENDING_SANDBOX_LOCK'`) |
| `POST` | `/data-flow/v3/health-information/request` | `{ hiRequest: { consent: { id }, dateRange, dataPushUrl, keyMaterial (Wei25519 309B SPKI) } }` + `X-HIU-ID` | Verified against `M3E-VEC-01`; confirm third-party HIP parsing |
| `POST` | `/data-flow/v3/health-information/notify` | `{ notification: { consentId, transactionId, doneAt, notifier: { type: "HIU", id }, statusNotification: { sessionStatus: "RECEIVED"\|"PARTIAL_RECEIVED"\|"FAILED", hipId, statusResponses: [{ careContextReference, hiStatus: "VALID", description }] } } }` | **`CONTRACT VERIFICATION REQUIRED`** (`statusResponses` vs `careContextStatus`, canonical `hiStatus` `VALID` vs `OK`, optionality of `notifier`/`consentId`/`hipId` per `M3_API_MAPPING.md:151`) |

---

## 6. Inbound Gateway Callback Routing Matrix (`abdm.callbacks.js` + `abdm.inbox.processor.js`)

Public route regex `ABDM_CALLBACK_PATH` enforces `X-CM-ID`, JWKS/PEM asymmetric JWT + `exp`, `TIMESTAMP` `+/-15m`, and unique `{ requestId, path }` `AbdmInbox` queueing (`200` ACK for Scan & Share, `202` ACK for all others), dispatched in strict 3-tier order:

| Dispatch Tier | Callback Path Patterns Matched | Target Handler & Tenant Correlation | Ambiguity / Verification Flag |
| :---: | :--- | :--- | :--- |
| **Tier 1: M3 HIU** (`HIU_ROUTES`) | `/consent/v3/request/on-init`, `/consent/v3/request/on-status`, `/consent/v3/request/hiu/notify`, `/consent/v3/on-fetch`, `/data-flow/v3/health-information/hiu/on-request` *(plus `/hiu/...` & `/api/v3/hiu/...` variants)* | `m3.callback.service.js` — Correlates persisted M3 txn by `requestId`/`consentRequestId`/`consentId`/`transactionId` + `assertHiuTenantConsistency` (`403`/`404` on mismatch) | **`CONTRACT VERIFICATION REQUIRED`** for any Sandbox path variants lacking `/v3/` or using `/api/hiecm/...` prefixes |
| **Tier 2: M2 HIP** (`isM2HipCallbackPath`) | `/hip/v3/links/link/token` or `/token/on-generate-token`, `/on[-_]carecontext`, `/links/context/on-notify`, `/patients/sms/on-notify`, `/patient/care-context/discover`, `/link/care-context/init`, `/link/care-context/confirm`, `/request/hip/notify`, `/health-information/request` *(shadows 7 legacy M1 regexes)* | `hipCallback.dispatcher.js` — Resolves tenant via `X-HIP-ID`/`consentDetail.hip.id` -> `Hospital`, falling back across `HipLinkToken`, `HipCareContext`, `HipSmsNotification`, `HipDiscoverySession`, `HipConsentArtefact` | Live Gateway JWT JWKS URL (`ABDM_JWKS_URL`) + Sandbox callback path delivery verification pending M3-H |
| **Tier 3: Legacy M1** (`ROUTES`) | `/patient/share` (`/patient-share/v3/share`, `/patients/profile/share`) and `/v3/abha/deactivate` (`/abha/deactivate`) | `hip.service.js` — `onPatientShare` (queues `AbdmScanShareQueue` + emits Socket.IO + calls `/on-share`) & `onAbhaDeactivate` (cascading M1+M2 cleanup) | Any unmatched unknown path enters `UNHANDLED` safely without dropping inbox locks |

---

## 7. Abbreviations & ABDM Glossary

- **Abbreviations:** ABDM (Ayushman Bharat Digital Mission), ABHA (Ayushman Bharat Health Account), FHIR (Fast Healthcare Interoperability Resources), GCM (Galois/Counter Mode), HIP (Health Information Provider), HIU (Health Information User), HKDF (HMAC-based Key Derivation Function), HMS (Hospital Management System), HTTP (Hypertext Transfer Protocol), JWKS (JSON Web Key Set), JWT (JSON Web Token), MD5 (Message-Digest 5), NHA (National Health Authority), OAEP (Optimal Asymmetric Encryption Padding), OID (Object Identifier), OTP (One-Time Password), PEM (Privacy-Enhanced Mail), PHR (Personal Health Record), RBAC (Role-Based Access Control), RSA (Rivest-Shamir-Adleman), SPKI (SubjectPublicKeyInfo), SSRF (Server-Side Request Forgery), UUID (Universally Unique Identifier).
- **Glossary Highlights:**
  - *`CONTRACT VERIFICATION REQUIRED`*: Designation indicating that while Medical365 implements a clean, validated payload schema based on published ABDM v3 specs, minor gateway revision ambiguities (field naming or enum literals) must be locked directly against live NHA Sandbox OpenAPI YAML during **M3-H**.
  - *`persist-first` Pattern*: Creating durable MongoDB state (`INITIATED`) before initiating outbound Gateway calls so timeouts or crashes never orphan correlation IDs.

---

## 8. References

1. `docs/ABDM_M1/API-MAPPING.md` and `docs/ABDM_M3/M3_API_MAPPING.md`
2. `server/src/modules/abdm/{abdm.config.js, abdm.client.js, abdm.callbacks.js, abdm.inbox.processor.js, abha.routes.js, abha.controller.js, abdm.bridge.routes.js, abdm.scanShare.routes.js}`
3. `server/src/modules/abdmHip/{abdmHip.routes.js, abdmHip.controller.js, hipConstants.js, hipGateway.adapter.js, hipLinking.service.js, hipCallback.dispatcher.js}`
4. `server/src/modules/abdm/m3/{m3.config.js, m3.routes.js, m3.controller.js, m3.gateway.service.js, m3.callback.service.js, m3.consent.service.js, m3.dataflow.service.js, m3.validation.js, m3.crypto.service.js}`
5. Official ABDM Docs: https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/first-fifteen-minutes
