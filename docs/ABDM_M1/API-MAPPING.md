# Medical365 HMS — ABDM HIE-CM v3 Milestone 1 (M1) API Mapping

- **Scope:** Mandatory PRIVATE Entity Scope (Groups 1–7) + Embedded Profile Mobile Update + Platform/Hospital Bridge Admin
- **ABDM Hosts (`abdm.config.js` / Official `foundations.md`):**
  - Sandbox Gateway: `https://dev.abdm.gov.in/api/hiecm` (`X-CM-ID: sbx`)
  - Sandbox ABHA v3: `https://abhasbx.abdm.gov.in/abha/api` (`X-CM-ID: sbx`)
  - Sandbox PHR Scan & Share QR Base: `https://phrsbx.abdm.gov.in/share-profile?hip-id=<HIP_ID>&counter-id=<COUNTER_ID>`
  - Production Gateway: `https://apis.abdm.gov.in/api/hiecm` (`X-CM-ID: abdm`)
  - Production ABHA v3: `https://abha.abdm.gov.in/api/abha` (`X-CM-ID: abdm`)
  - Production PHR QR Base (config-driven): `https://phr.abdm.gov.in/share-profile?hip-id=<HIP_ID>&counter-id=<COUNTER_ID>`
- **Mandatory Standard Headers on Every Outbound Call:**
  `Authorization: Bearer <GatewayAccessToken>`, `REQUEST-ID: <uuid-v4>`, `TIMESTAMP: <ISO-8601 UTC>`, `X-CM-ID: <sbx|abdm>`, `Content-Type: application/json` (plus `X-token: Bearer <jwt>`, `R-token: Bearer <jwt>`, `TRANSACTION_ID: <uuid>`, `X-HIP-ID: <hipId>` where specified).

---

## 1. Gateway Session & Encryption Keys

| Purpose | ABDM Official V3 Endpoint | Method | HMS Client / Service Method | Current Status |
|---|---|---|---|---|
| Gateway Access Token | `/gateway/v3/sessions` | `POST` | `abdm.client.js:getGatewayToken()` | `COMPLETE` |
| ABHA Public Key Certificate | `/v3/profile/public/certificate` | `GET` | `abdm.client.js:getAbhaPublicKeyPem()` | `PARTIAL` (must read `encryptionAlgorithm` dynamically; currently hardcodes SHA-1 OAEP) |

---

## 2. Group 1 — ABHA Creation via Aadhaar OTP (`CRT_ABHA_101..116`)

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response Keys Used | Proposed HMS Backend Endpoint (`/api/abdm/abha/...`) | Current Status |
|---|---|---|---|---|---|
| 1.0 Consent Record & Multilingual Text | *(Local HMS UI + DB)* | `language`, `declarations[5]`, `workerConfirmed`, `beneficiaryConfirmed`, `consentCode='abha-enrollment'`, `consentVersion='1.4'` | `consentRecordId`, timestamp | `GET /consent-template` & `POST /consent` (supports pre-reg session or `patientId`) | `MISSING` |
| 1.1 Request Aadhaar OTP (or Resend reusing `txnId`) | `POST {abhaBase}/v3/enrollment/request/otp` | `{ txnId: "" \| existingTxnId, scope: ["abha-enrol"], loginHint: "aadhaar", loginId: rsaEncrypt(aadhaar), otpSystem: "aadhaar" }` | `{ txnId, message }` (masked mobile `*******XXXX`) | `POST /session/create/request-otp` & `POST /session/:sessionId/resend-otp` (and updated `POST /create/start` for linked patient) | `PARTIAL` (missing resend reuse of `txnId`, 60s timer, 2-resend limit, consent check, masked mobile passthrough) |
| 1.2 Verify Aadhaar OTP & Enrol (`enrol/byAadhaar`) | `POST {abhaBase}/v3/enrollment/enrol/byAadhaar` | `{ authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp), mobile } }, consent: { code: "abha-enrollment", version: "1.4" } }` *(note: omit Aadhaar mobile OTP if mobile == Aadhaar linked)* | `{ txnId, message, isNew, tokens: { token (X-token), refreshToken (R-token), expiresIn }, ABHAProfile }` | `POST /session/create/verify-otp` (and updated `POST /create/verify`) | `PARTIAL` (`tokens` & `isNew` currently discarded; errors `ABDM-1204` must preserve `txnId` for retry) |
| 1.3 Secondary Mobile OTP Send (if different from Aadhaar mobile) | `POST {abhaBase}/v3/enrollment/request/otp` | `{ txnId, scope: ["abha-enrol", "mobile-verify"], loginHint: "mobile", loginId: rsaEncrypt(mobile), otpSystem: "abdm" }` | `{ txnId, message }` | `POST /session/create/mobile/request-otp` | `MISSING` |
| 1.4 Secondary Mobile OTP Verify | `POST {abhaBase}/v3/enrollment/auth/byAbdm` | `{ scope: ["abha-enrol", "mobile-verify"], authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp) } } }` | `{ txnId, authResult, message }` | `POST /session/create/mobile/verify-otp` | `MISSING` |
| 1.5 Optional Email OTP Send & Verify | `POST {abhaBase}/v3/enrollment/request/otp` & `auth/byAbdm` | `scope: ["abha-enrol", "email-verify"]`, `loginHint: "email"`, `otpSystem: "abdm"` | `{ txnId, authResult }` | `POST /session/create/email/request-otp` & `verify-otp` *(optional)* | `MISSING` |
| 1.6 Fetch ABHA Address Suggestions | `GET {abhaBase}/v3/enrollment/enrol/suggestion` | Header `TRANSACTION_ID: <txnId>` (+ Gateway Bearer) | `{ txnId, abhaAddressList: [...] }` | `GET /session/:sessionId/address-suggestions` | `MISSING` |
| 1.7 Create Custom / Preferred ABHA Address | `POST {abhaBase}/v3/enrollment/enrol/abha-address` | `{ txnId, abhaAddress, preferred: 1 }` | `{ txnId, healthIdNumber, preferredAbhaAddress }` | `POST /session/:sessionId/abha-address` | `MISSING` |
| 1.8 Fetch Profile, QR, Card PNG | `GET {abhaBase}/v3/profile/account`, `/qrCode`, `/abha-card`, `/download-abha-card` | Header `X-token: Bearer <token>` | JSON profile OR PNG/binary stream | `GET /session/:sessionId/profile`, `GET /session/:sessionId/card`, `GET /session/:sessionId/qr`, `GET /patients/:patientId/card` | `MISSING` |
| 1.9 Refresh `X-token` | `GET {abhaBase}/v3/profile/account/request/token` | Header `R-token: Bearer <refreshToken>` | `{ token, expiresIn }` | Server-side automatic refresh helper inside `abha.client/service` | `MISSING` |

---

## 3. Group 2 — Login with ABHA Number (`VRFY_ABHA_101`, `VRFY_ABHA_201`) & Embedded Mobile Update

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response Keys Used | Proposed HMS Backend Endpoint | Current Status |
|---|---|---|---|---|---|
| 2.1 Request OTP (Aadhaar OTP or ABHA Mobile OTP) | `POST {abhaBase}/v3/profile/login/request/otp` | **Aadhaar:** `scope: ["abha-login", "aadhaar-verify"]`, `loginHint: "abha-number"`, `loginId: rsaEncrypt(abhaNumber)`, `otpSystem: "aadhaar"`<br>**Mobile:** `scope: ["abha-login", "mobile-verify"]`, `otpSystem: "abdm"` | `{ txnId, message }` | `POST /session/login/abha-number/request-otp` & existing `POST /link/start` (fix bug!) | `PARTIAL` (**BUG** in `abha.service.js:378`: missing `'mobile-verify'` scope!) |
| 2.2 Verify OTP | `POST {abhaBase}/v3/profile/login/verify` | `{ scope: [...], authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp) } } }` | `{ txnId, authResult, token \| tokens, ABHAProfile, message }` (404 `ABDM-1114` = not found) | `POST /session/login/abha-number/verify-otp` & `POST /link/verify` | `PARTIAL` (discards `token`/`X-token`; does not return profile demographics for form auto-fill) |
| 2.3 Fetch Full Profile & Card (Post-Login) | `GET {abhaBase}/v3/profile/account`, `/abha-card`, `/qrCode` | `X-token: Bearer <token>` | Profile demographic JSON + card PNG | Via session profile/card endpoints above | `MISSING` |
| 2.4 Update Mobile Prompt (if HMS mobile != ABHA mobile) | `POST {abhaBase}/v3/profile/account/request/otp` & `POST .../verify` | `X-token: Bearer <token>`, `scope: ["abha-profile", "mobile-verify"]`, `loginHint: "mobile"`, `loginId: rsaEncrypt(newMobile)`, `otpSystem: "abdm"` | `{ txnId, message }` -> `{ authResult }` | `POST /session/:sessionId/update-mobile/request-otp` & `verify-otp` | `MISSING` |

---

## 4. Group 3 — Login with ABHA Address (`VRFY_ABHA_102`, `VRFY_ABHA_202`)

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response Keys Used | Proposed HMS Backend Endpoint | Current Status |
|---|---|---|---|---|---|
| 3.1 Dynamic Auth Methods Search | `POST {abhaBase}/v3/phr/web/login/abha/search` | `{ abhaAddress }` *(Headers: Gateway/no extra user token + `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`)* | `{ healthIdNumber, abhaAddress, authMethods: ["AADHAAR_OTP" \| "MOBILE_OTP" \| ...], status }` | `POST /session/login/abha-address/search` | `MISSING` |
| 3.2 Request OTP (selected from `authMethods`) | `POST {abhaBase}/v3/phr/web/login/abha/request/otp` | `scope: ["abha-address-login", "aadhaar-verify" \| "mobile-verify"]`, `loginHint: "abha-address"`, `loginId: rsaEncrypt(abhaAddress)`, `otpSystem: "aadhaar" \| "abdm"` | `{ txnId, message }` | `POST /session/login/abha-address/request-otp` | `MISSING` |
| 3.3 Verify OTP | `POST {abhaBase}/v3/phr/web/login/abha/verify` | `{ scope: ["abha-address-login", ...], authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp) } } }` | `{ txnId, tokens / token (X-token), ABHAProfile / authResult }` | `POST /session/login/abha-address/verify-otp` | `MISSING` |
| 3.4 PHR Profile, PHR Card & QR | `GET {abhaBase}/v3/phr/web/login/profile/abha-profile`, `/abha/phr-card`, `/abha/qr-code` | `X-token: Bearer <jwt>` | Profile JSON, card image, QR image | `GET /session/:sessionId/profile`, `/card`, `/qr` (routed cleanly by PHR vs Profile flow) | `MISSING` |

---

## 5. Group 4 — Find Forgotten ABHA by Mobile (`VRFY_ABHA_301..308`)

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response Keys Used | Proposed HMS Backend Endpoint | Current Status |
|---|---|---|---|---|---|
| 4.1 Search Associated ABHA Accounts by Mobile | `POST {abhaBase}/v3/profile/account/abha/search` | `{ scope: ["search-abha"], mobile: rsaEncrypt(mobile10) }` | `[{ txnId, ABHA: [{ index, ABHANumber, abhaAddress, name, gender, ... }] }]` *(Empty list / 404 -> no ABHA linked)* | `POST /session/find-mobile/search` | `MISSING` |
| 4.2 Select Account Index & Trigger OTP | `POST {abhaBase}/v3/profile/login/request/otp` | `{ scope: ["abha-login", "search-abha", "mobile-verify"], loginHint: "index", loginId: rsaEncrypt(index), otpSystem: "abdm", txnId: searchTxnId }` | `{ txnId, message }` | `POST /session/find-mobile/request-otp` | `MISSING` |
| 4.3 Verify OTP & Open Selected Profile Only | `POST {abhaBase}/v3/profile/login/verify` | `{ scope: ["abha-login", "mobile-verify"], authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp) } } }` | `{ token \| tokens, ABHAProfile }` -> HMS checks DB conflict for side-by-side comparison (`VRFY_ABHA_308`) | `POST /session/find-mobile/verify-otp` | `MISSING` |

---

## 6. Group 5 — Login with Aadhaar OTP (`VRFY_ABHA_401..405`)

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response Keys Used | Proposed HMS Backend Endpoint | Current Status |
|---|---|---|---|---|---|
| 5.1 Send Aadhaar OTP | `POST {abhaBase}/v3/profile/login/request/otp` | `{ scope: ["abha-login", "aadhaar-verify"], loginHint: "aadhaar", loginId: rsaEncrypt(aadhaar), otpSystem: "aadhaar" }` | `{ txnId, message }` (`OTP sent to Aadhaar linked mobile number ending with ******XXXX`) | `POST /session/login/aadhaar/request-otp` | `MISSING` |
| 5.2 Verify Aadhaar OTP & Handle `ABDM-1114` | `POST {abhaBase}/v3/profile/login/verify` | `{ scope: ["abha-login", "aadhaar-verify"], authData: { authMethods: ["otp"], otp: { txnId, otpValue: rsaEncrypt(otp) } } }` | **200:** `{ token, ABHAProfile }` -> auto-fill registration!<br>**404 `ABDM-1114`:** Return `{ code: 'ABDM-1114', accountExists: false }` so UI seamlessly offers Create ABHA without re-typing Aadhaar! | `POST /session/login/aadhaar/verify-otp` | `MISSING` |

---

## 7. Group 6 — One ABHA Number <-> One Unique Patient Record (`TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER`)

| Rule / Check | Official Specification Requirement | Current HMS Endpoint / Behavior | Target HMS Design | Current Status |
|---|---|---|---|---|
| 6.1 Lookup before creating new patient ID | Lookup `(hospitalId/clinicId, abhaNumber)` BEFORE patient registration across ALL flows | Missing on `POST /api/reception/register` & `POST /api/clinic/patients`; exists only inside `abha.service.js:370,460` | `POST /api/abdm/abha/session/:sessionId/resolve-patient` + server guard in `reception.routes.js`, `clinic.routes.js`, `labReception.routes.js` + compound unique partial indexes on `User` & `ClinicPatient` | `PARTIAL` |

---

## 8. Group 7 — Scan and Share at a Counter (`SHARE_PATIENT_PROFILE_701..702`)

| Step | Official ABDM V3 Endpoint | Request Headers / Body Keys | Response / ACK Contract | Proposed HMS Endpoint / Handler | Current Status |
|---|---|---|---|---|---|
| 7.0 Generate Counter QR Codes (Per Counter / Hospital / Clinic) | Official PHR App URL format | `https://<phrHost>/share-profile?hip-id=<HIP_ID>&counter-id=<COUNTER_ID>` | Printable QR PNG/DataURL (`qrcode` lib) + counter queue rules | `GET /api/abdm/scan-share/counters`, `POST /api/abdm/scan-share/counters`, `GET /api/abdm/scan-share/counters/:counterId/qr`, `GET /api/abdm/scan-share/queue` | `MISSING` |
| 7.1 Inbound Patient Share Webhook | `POST <bridgeUrl>/api/v3/hip/patient/share` | Headers: `Authorization: Bearer <gatewayJwt>`, `X-CM-ID`, `REQUEST-ID`, `TIMESTAMP`<br>Body: `intent: 'PROFILE_SHARE'`, `metaData: { hipId, context }`, `profile.patient: { abhaNumber, abhaAddress, name, gender, yearOfBirth, dayOfBirth, monthOfBirth, phoneNumber, address, identifiers }` | **Must return HTTP `200`** `{ status: 'ACK', requestId }` immediately; persist idempotently in `AbdmInbox` & route `/\/patient\/share$/i` | `abdm.callbacks.js` (200 response for share path) + `abdm.inbox.processor.js` + `hip.service.js:onPatientShare()` | `MISSING` |
| 7.2 Outbound `on-share` Reply | `POST {gatewayBase}/patient-share/v3/on-share` | Headers: `Authorization: Bearer <gatewayToken>`, `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`, `X-HIP-ID`<br>Body: `{ acknowledgement: { status: "SUCCESS", abhaAddress, profile: { context: counterId, tokenNumber, expiry } }, response: { requestId: inboundRequestId } }` | ABDM Gateway responds **HTTP `202`**; HMS creates/updates patient + active counter queue + emits Socket.IO event `hospital_<hospitalId>` for live Reception queue update | `abdm.client.js:onPatientShare()` + `hip.service.js:onPatientShare()` | `MISSING` |

---

## 9. Platform & Hospital Bridge Admin Endpoints (Existing Backend -> Missing UI)

| HMS Backend Route | Method | Role | UI Wiring Needed | Status |
|---|---|---|---|---|
| `/api/abdm/bridge/config` | `GET` | `centraladmin` / `superadmin` | Central Admin ABDM Bridge Panel | `PARTIAL` (API exists, UI missing) |
| `/api/abdm/bridge/url` | `PATCH` | `centraladmin` / `superadmin` | Central Admin Bridge Register Button | `PARTIAL` |
| `/api/abdm/bridge/probe` & `/verify` | `GET` | `centraladmin` / `superadmin` | Central Admin Bridge Diagnostics | `PARTIAL` |
| `/api/abdm/bridge/hospitals/:hospitalId/hip` | `PUT` | `centraladmin` / `superadmin` | Central Admin Hospital/Clinic HIP Assignment | `PARTIAL` |
| `/api/abdm/bridge/hospital` | `GET` | `hospitaladmin` | Hospital Admin ABDM / Scan & Share Counter Status | `PARTIAL` |
