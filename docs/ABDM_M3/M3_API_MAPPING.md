# Medical365 HMS — ABDM HIE-CM v3 Milestone 3 (M3 Retrieve / HIU) API Mapping

**Standard:** ABDM HIE-CM v3 (`consent/v3` & `data-flow/v3`)  
**Gateway Base URL (`abdm.config.js`):**
- **Sandbox:** `https://dev.abdm.gov.in/api/hiecm` (`X-CM-ID: sbx`)
- **Production:** `https://apis.abdm.gov.in/api/hiecm` (`X-CM-ID: abdm`)

---

## 1. Mandatory Outbound Gateway Headers (HIU -> ABDM Gateway)

Every outbound HIE-CM v3 API call reuses `abdmClient.call(...)` plus `X-HIU-ID`:

| Header | Value / Source | Notes |
| :--- | :--- | :--- |
| `Authorization` | `Bearer <gatewaySessionToken>` | Managed automatically by `abdmClient.getGatewayToken()` |
| `REQUEST-ID` | UUID v4 (`crypto.randomUUID()`) | Unique per call; stored on M3 transaction record for async callback correlation |
| `TIMESTAMP` | UTC ISO-8601 (`new Date().toISOString()`) | Must satisfy ABDM gateway clock-skew checks |
| `X-CM-ID` | `sbx` (sandbox) / `abdm` (production) | From `abdm.config.js` |
| `X-HIU-ID` | Registered HIU facility ID (`m3.config.resolveHiuId(hospital)`) | Identifies the requesting hospital/clinic HIU |
| `Content-Type` | `application/json` | Required JSON payload |

---

## 2. Outbound HIU Gateway Endpoints (M3-C Target)

All outbound paths are relative to `config.gatewayBase` (`/api/hiecm` base). Asynchronous APIs return `HTTP 202 Accepted` synchronously and deliver results via registered Bridge callbacks.

### 2.1 Create Consent Request
- **Method & Path:** `POST {gatewayBase}/consent/v3/request/init`
- **Sync Response:** `202 Accepted` (empty or `{ status: "ACCEPTED" }`)
- **Request Body:**
```json
{
  "consent": {
    "purpose": {
      "text": "Care Management",
      "code": "CAREMGT",
      "refUri": "http://terminology.hl7.org/CodeSystem/v3-ActReason"
    },
    "patient": { "id": "patient@sbx" },
    "hiu": { "id": "MEDICAL365_HIU_ID" },
    "requester": {
      "name": "Dr. Anita Sharma",
      "identifier": {
        "type": "REGNO",
        "value": "MH-12345",
        "system": "https://www.nmc.org.in"
      }
    },
    "hiTypes": ["OPConsultation", "Prescription", "DiagnosticReport"],
    "permission": {
      "accessMode": "VIEW",
      "dateRange": {
        "from": "2025-01-01T00:00:00.000Z",
        "to": "2026-12-08T00:00:00.000Z"
      },
      "dataEraseAt": "2027-01-08T00:00:00.000Z",
      "frequency": { "unit": "HOUR", "value": 1, "repeats": 0 }
    }
  }
}
```
*(Note: `REQUEST-ID` and `TIMESTAMP` are sent in HIE-CM v3 HTTP headers; `abdmClient.call` attaches both automatically.)*

### 2.2 Check Consent Request Status
- **Method & Path:** `POST {gatewayBase}/consent/v3/request/status`
- **Sync Response:** `202 Accepted`
- **Request Body:**
```json
{
  "consentRequestId": "<uuid>"
}
```

### 2.3 Acknowledge HIU Consent Notification
- **Method & Path:** `POST {gatewayBase}/consent/v3/request/hiu/on-notify`
- **Sync Response:** `202 Accepted`
- **Request Body:**
```json
{
  "acknowledgement": [
    { "status": "OK", "consentId": "<consent-artefact-uuid>" }
  ],
  "response": { "requestId": "<callback-request-id>" }
}
```

### 2.4 Fetch Consent Artefact Detail
- **Method & Path:** `POST {gatewayBase}/consent/v3/fetch`
- **Sync Response:** `202 Accepted`
- **Request Body:**
```json
{
  "consentId": "<consent-artefact-uuid>"
}
```

### 2.5 Initiate Health Information Request (Data Flow)
- **Method & Path:** `POST {gatewayBase}/data-flow/v3/health-information/request`
- **Sync Response:** `202 Accepted`
- **Request Body:**
```json
{
  "hiRequest": {
    "consent": { "id": "<consent-artefact-uuid>" },
    "dateRange": {
      "from": "2025-01-01T00:00:00.000Z",
      "to": "2026-12-08T00:00:00.000Z"
    },
    "dataPushUrl": "https://bridge.example.org/api/abdm/m3/data-push",
    "keyMaterial": {
      "cryptoAlg": "ECDH",
      "curve": "Curve25519",
      "dhPublicKey": {
        "expiry": "2026-12-08T18:00:00.000Z",
        "parameters": "Curve25519/32byte random key",
        "keyValue": "<X.509-SPKI-DER-Base64-PublicKey>"
      },
      "nonce": "<Base64-32-byte-random-nonce>"
    }
  }
}
```

### 2.6 Send HIU Receipt Notification
- **Method & Path:** `POST {gatewayBase}/data-flow/v3/health-information/notify`
- **Sync Response:** `202 Accepted`
- **Request Body:**
```json
{
  "notification": {
    "consentId": "<consent-artefact-uuid>",
    "transactionId": "<dataflow-transaction-uuid>",
    "doneAt": "2026-12-08T12:15:00.000Z",
    "notifier": { "type": "HIU", "id": "MEDICAL365_HIU_ID" },
    "statusNotification": {
      "sessionStatus": "RECEIVED",
      "hipId": "SOURCE_HIP_ID",
      "statusResponses": [
        {
          "careContextReference": "VISIT-101",
          "hiStatus": "VALID",
          "description": "Decrypted and validated FHIR bundle"
        }
      ]
    }
  }
}
```
> **[BLOCKED / PENDING LIVE SANDBOX SWAGGER VERIFICATION]:** Public ABDM v3 documentation shows slight schema variations across gateway revisions (`statusResponses` vs `careContextStatus`, optional vs required `notifier` / `consentId` / `hipId`, and `hiStatus`: `VALID` vs `OK`). Likewise `requester.identifier.type` (`REGNO` vs `NMC`) and `purpose.refUri` in Section 2.1 must be locked directly against live NHA Sandbox OpenAPI YAML during M3-H Sandbox testing before go-live.

---

## 3. Inbound Callbacks & Direct Data Push Endpoints

ABDM Gateway sends signed asynchronous callbacks (RS256/ES256 JWT via `ABDM_JWKS_URL`) to the Bridge URL (`ABDM_BRIDGE_URL`). Path matching handles `/api/v3/hiu/...`, `/v3/hiu/...`, `/consent/v3/...`, `/data-flow/...`, and `/api/hiecm/...` forms. Direct **HIP -> HIU** peer data push arrives at `dataPushUrl` carrying `Authorization: Bearer <token>`, verified fail-closed via dedicated `jose` JWKS/PEM verification (`ABDM_M3_DATA_PUSH_JWKS_URL` / `ABDM_M3_DATA_PUSH_PUBLIC_KEY` + optional `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS`), UUID `REQUEST-ID`, `TIMESTAMP` replay window, session correlation, and M3-E Fidelius Wei25519 ECDH + HKDF-SHA256 + AES-256-GCM + MD5 verification:

| Flow Step | Gateway Callback Path Suffix(es) | Key Correlation Field(s) | Sync ACK |
| :--- | :--- | :--- | :--- |
| Consent Request Init ACK | `/consent/v3/request/on-init`, `/hiu/consent/request/on-init`, `/api/v3/hiu/consent/request/on-init` | `response.requestId` -> `consentRequest.id` | `202` |
| Consent Request Status Reply | `/consent/v3/request/on-status`, `/hiu/consent/request/on-status`, `/api/v3/hiu/consent/request/on-status` | `response.requestId` / `consentRequest.id` | `202` |
| Consent Granted / Denied / Revoked / Expired Notification | `/consent/v3/request/hiu/notify`, `/hiu/consent/request/notify`, `/api/v3/hiu/consent/request/notify` | `notification.consentRequestId`, `notification.consentArtefacts[].id` | `202` |
| Consent Artefact Fetch Reply | `/consent/v3/on-fetch`, `/hiu/consent/on-fetch`, `/api/v3/hiu/consent/on-fetch` | `response.requestId` / `consent.id` | `202` |
| Health Info Request ACK | `/data-flow/v3/health-information/hiu/on-request`, `/hiu/health-information/on-request`, `/api/v3/hiu/health-information/on-request` | `response.requestId`, `hiRequest.transactionId`, `hiRequest.sessionStatus` | `202` |
| **HIP -> HIU Direct Data Push** | Configured `dataPushUrl` (e.g. `POST /api/abdm/m3/data-push`) | `transactionId` + `pageNumber` / `pageCount` | `202` |

### Data Push Payload Shape (`POST dataPushUrl`)
Headers: `Authorization: Bearer <Peer-HIP-JWT>`, `REQUEST-ID: <uuid>`, `TIMESTAMP: <ISO-8601>`, `Content-Type: application/json`
```json
{
  "pageNumber": 0,
  "pageCount": 1,
  "transactionId": "<uuid>",
  "keyMaterial": {
    "cryptoAlg": "ECDH",
    "curve": "Curve25519",
    "dhPublicKey": {
      "expiry": "2026-12-08T18:00:00.000Z",
      "parameters": "Curve25519/32byte random key",
      "keyValue": "<X.509-SPKI-DER-Base64-PublicKey>"
    },
    "nonce": "<Base64-32-byte-sender-nonce>"
  },
  "entries": [
    {
      "content": "<Base64 encrypted FHIR payload>",
      "media": "application/fhir+json",
      "checksum": "<Hex MD5 digest of raw unencrypted content before encryption>",
      "careContextReference": "VISIT-101"
    }
  ]
}
```

---

## 4. Supported Enums & State Machines

### 4.1 Health Information Types (`hiTypes`)
Matches canonical NHA / `abdmCareContext.model.js` list:
- **Core Clinical M3 Types (`CLINICAL_HI_TYPES`):**
  `OPConsultation`, `Prescription`, `DiagnosticReport`, `DischargeSummary`, `ImmunizationRecord`, `WellnessRecord`, `HealthDocumentRecord`
- **Extended Optional Type (`ALL_HI_TYPES`):** adds `Invoice` (supported by schema/validator; excluded from default clinical retrieval requests unless explicitly permitted).

### 4.2 Purpose Codes (`purpose.code`) — Official HL7 v3 ActReason
- `CAREMGT` (Care Management — default clinical lookup)
- `BTG` (Break the Glass — emergency clinical override; audited with mandatory justification)
- `PUBHLTH` (Public Health)
- `HPAYMT` (Healthcare Payment)
- `DSRCH` (Disease Specific Healthcare Research)
- `PATRQT` (Self Requested)

### 4.3 Access Modes (`permission.accessMode`) & Frequency Units (`permission.frequency.unit`)
- `accessMode`: `VIEW` | `STORE` | `QUERY` | `STREAM` (`VIEW` default; `STORE` retains within `dataEraseAt` policy)
- `frequency.unit`: `HOUR` | `DAY` | `WEEK` | `MONTH` | `YEAR`

### 4.4 Lifecycle State Machines
- **Consent Request (`AbdmM3ConsentRequest.status`):**
  `INITIATED` -> `REQUESTED` -> (`GRANTED` | `DENIED` | `EXPIRED` | `REVOKED` | `FAILED`)
- **Consent Artefact (`AbdmM3ConsentArtefact.status`):**
  `GRANTED` -> (`REVOKED` | `EXPIRED` | `DENIED`)
- **Health Info Request (`AbdmM3HealthInfoRequest.status`):**
  `INITIATED` -> `REQUESTED` -> `ACKNOWLEDGED` -> `TRANSFERRING` -> (`PARTIAL_RECEIVED` | `RECEIVED` | `COMPLETED` | `FAILED` | `EXPIRED`)
- **HIU Receipt `sessionStatus`:** `RECEIVED` | `PARTIAL_RECEIVED` | `FAILED`
- **Per-Context Receipt `hiStatus`:** `VALID` | `OK` | `ERRORED` | `CORRUPTED` | `BLANK` *(confirm exact single token against live Sandbox OpenAPI YAML in M3-H)*

---

## 5. Internal Medical365 M3 REST Routes (Phase Status)

Base mount: `/api/abdm/m3` (authenticated via `verifyToken` + explicit M3 RBAC; public `dataPushUrl` mounted before `generalLimiter` and verified via peer auth/replay/session/idempotency controls):
- `GET /api/abdm/m3/readiness` — **Implemented (M3-C):** Safe M3 HIU readiness status (non-secret config check)
- `GET /api/abdm/m3/consents` — **Implemented (M3-C):** List tenant consent requests & redacted artefacts (patient/limit filtered)
- `GET /api/abdm/m3/health-info/requests` — **Implemented (M3-C):** List tenant HIU data requests & page progress
- `GET /api/abdm/m3/audit-events` — **Implemented (M3-C):** List PII-scrubbed tenant M3 audit events
- `POST /api/abdm/m3/data-push` — **Implemented (M3-C + M3-E):** Public peer HIP encrypted push receiver (`202 Accepted`): enforces fail-closed JWT/JWKS + `allowedClients`, UUID `REQUEST-ID`, replay window, consent usability, idempotent slot locking, and **M3-E Fidelius Wei25519 + AES-256-GCM + MD5 decryption** into encrypted `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` rest storage (`decryptionStatus: 'DECRYPTED'`, HI request `'RECEIVED'`, stops strictly before M3-F FHIR parsing/`AbdmM3RetrievedRecord`; stages `'STAGED_UNVERIFIED'` only when `ABDM_M3_FIDELIUS_ENABLED=false`)
- `POST /api/abdm/m3/consents` — **Implemented (M3-D):** Validate HIU consent request + practitioner registration (`REGNO`/`NMC`), resolve tenant `User` / `ClinicPatient`, persist `INITIATED` record before Gateway call, submit `/consent/v3/request/init` (`202 Accepted`) with masked ABHA response
- `GET /api/abdm/m3/consents/:consentRequestId` — **Implemented (M3-D + Remediation):** Tenant- & patient-ownership-scoped consent detail, redacted artefacts, and patient-scoped chronological audit timeline (`200 OK`)
- `POST /api/abdm/m3/consents/:consentRequestId/sync` — **Implemented (M3-D + Remediation):** Tenant- & patient-ownership-scoped Gateway `/consent/v3/request/status` trigger (`202 Accepted`)
- `POST /api/abdm/m3/artefacts/:consentId/fetch` — **Implemented (M3-D + Remediation):** Tenant-, patient-ownership-, & HIU-scoped Gateway `/consent/v3/fetch` for active `GRANTED` artefacts only (`202 Accepted`)
- `POST /api/abdm/m3/health-info/request` — **Implemented (M3-D + M3-E):** Enforces consent eligibility, purpose, hiTypes subset, `VIEW`/`STORE` `accessMode`, `dateRange`, `dataEraseAt`, `hipId`/`careContexts`; uses verified internal `m3.crypto.service.js` Wei25519 ephemeral keygen (failing closed `503 M3E_CRYPTO_BLOCKED` when `ABDM_M3_FIDELIUS_ENABLED=false` or `ABDM_TOKEN_ENCRYPTION_KEY` is missing), persists `INITIATED` + encrypted `EPHEMERAL_KEY_VAULT` before Gateway `/data-flow/v3/health-information/request` (`202 Accepted`)
- `GET /api/abdm/m3/health-info/requests/:requestId` — **Implemented (M3-D):** Tenant- & patient-ownership-scoped HI request detail, page progress, encrypted stage metadata, and redacted failures (`200 OK`)
- `POST /api/abdm/m3/health-info/requests/:transactionId/receipt-prepare` — **Implemented (M3-D Receipt Foundation):** Fails closed (`409 NO_VERIFIED_RECORDS_FOR_RECEIPT` prior to M3-F FHIR verification, or `503 M3E_RECEIPT_NOT_AUTHORIZED` when `ABDM_M3_FIDELIUS_ENABLED=false`)
- `GET /api/abdm/m3/records`, `GET /api/abdm/m3/records/:recordId`, `DELETE /api/abdm/m3/records/expired` — **Deferred (M3-F / M3-G — strictly after M3-E boundary)**
