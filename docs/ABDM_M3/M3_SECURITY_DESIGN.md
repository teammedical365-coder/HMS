# Medical365 HMS — ABDM M3 (HIU) Security, Privacy & Cryptographic Design

**Classification:** Security Architecture Baseline (Mandatory for M3-B..M3-H)  
**Zero-Trust Principle:** Patient clinical records retrieved from external HIPs are Protected Health Information (PHI) governed by strict tenant isolation, role-based least privilege, explicit ABDM consent validation, ephemeral ECDH cryptography, and mandatory `dataEraseAt` expiry.

---

## 1. Multi-Tenant Isolation

1. **Mandatory Tenant Key:** Every M3 Master DB model (`AbdmM3ConsentRequest`, `AbdmM3ConsentArtefact`, `AbdmM3HealthInfoRequest`, `AbdmM3DataPushTxn`, `AbdmM3RetrievedRecord`, `AbdmM3AuditEvent`) requires `hospitalId` (`ObjectId`, `required: true`).
2. **Unified Model Registration:** All 6 `AbdmM3*` models remain Master-DB bound and are exported via `server/src/db/tenantModels.js` (`getTenantModels`) alongside existing M1/M2 Master-DB ABDM models so root callbacks and tenant routes share consistent `hospitalId`-scoped access.
3. **Server-Derived Scope:** Every authenticated HIU route derives `req.effectiveHospitalId` strictly from `req.user.hospitalId`. Verified platform admins (`superadmin`/`centraladmin` with `hospitalId == null`) must provide an explicit `hospitalId` for administrative/consent governance and are blocked from decrypting clinical PHI without explicit tenant target. Hospital-scoped `superadmin`/`centraladmin` impersonators are rejected (`403`).
4. **Zero `.lean()` Secret Leakage:** Sensitive fields (`ephemeralPrivateKeyEncrypted`, `receiverNonceEncrypted`, `encryptedPayloadVault`, `rawArtefactEncrypted`, `artefactSignature`, `encryptedFhirBundle`) declare `select: false` at the Mongoose schema level AND are stripped in `.toJSON()`/`.toObject()`.
5. **Partial Unique Indexes:** Nullable correlation IDs (`consentRequestId`, `transactionId`) use `partialFilterExpression` (`{ $type: 'string' }`) and blank-to-`null` normalization to prevent `E11000` duplicate-null/empty-string errors.

---

## 2. Explicit Normalized Role-Based Access Control (RBAC)

`m3.validation.js` uses **explicit normalized role compacts and custom permissions** (zero unsafe substring matching such as `role.includes('lab')`, so `"labor nurse"` is never falsely denied):

| Role / Category | Initiate HIU Consent & Request Data | View Summary Metadata | Decrypt External FHIR Payload | Purge / Readiness Governance |
| :--- | :--- | :--- | :--- | :--- |
| `doctor`, `clinicdoctor`, `resident`, `residentdoctor`, `nurse`, `staffnurse`, `headnurse`, `labornurse`, `maternitynurse` | **ALLOW** (with patient-level access) | **ALLOW** (with patient-level access) | **ALLOW** (with patient-level access) | **DENY** unless explicit custom perm |
| `hospitaladmin`, `clinicadmin`, `admin` (with `admin_manage_roles` / `admin_view_stats`) | **ALLOW** (tenant-scoped) | **ALLOW** (tenant-scoped) | **DENY** (`403` — clinicians only) | **ALLOW** |
| Verified Custom Role (`_roleData.hospitalId == user.hospitalId`) | With `abdm_hiu_manage` / `abdm_manage` / `visit_diagnose` | With `abdm_hiu_view` / `abdm_hiu_manage` / `abdm_manage` / `visit_diagnose` | With `abdm_hiu_view` / `abdm_hiu_manage` / `visit_diagnose` | With `abdm_hiu_manage` / `abdm_manage` |
| Verified Platform Admin (`superadmin`, `centraladmin` with `hospitalId == null`) | **ALLOW** (explicit `hospitalId`) | **ALLOW** (explicit `hospitalId`) | **ALLOW only with explicit tenant target & audit** | **ALLOW** |
| `patient` (`roleCompact === 'patient'`) | **DENY** (`403`) | **SELF ONLY** (`hasPatientLevelAccess`) | **SELF ONLY** (`hasPatientLevelAccess` / `PatientAuth` verified) | **DENY** (`403`) |
| `reception`, `receptionist`, `accountant`, `billing`, `cashier`, `pharmacist`, `pharmacy`, `lab*`, `patholog*`, `phlebotom*`, `sample*`, `otmanager`, `otstaff`, `*assistant` | **DENY** (`403`) | **DENY** (`403`) | **DENY** (`403`) | **DENY** (`403`) |
| Demo accounts (`isPacificDemo`, `isDemoAccount`) | **DENY** (`403`) | **DENY** (`403`) | **DENY** (`403`) | **DENY** (`403`) |

---

## 3. Consent Enforcement, Access Mode, Frequency & Data Retention

1. **Pre-Request Artefact Checks (`validateHealthInfoRequestInput`):** Every `health-information/request` MUST verify:
   - `status === 'GRANTED'` and `revokedAt == null`
   - `permission.dataEraseAt > now`
   - Requested `dateRange` within `artefact.permission.dateRange`
   - Requested `hiTypes` subset of `artefact.hiTypes`
   - `frequency.repeats` quota (`completedFetchCount < repeats + 1`) and `frequency` cooldown window
2. **Per-Read, View & Download Enforcement (`validateRecordAccess` / `AbdmM3ConsentArtefact.canServeAccess`):**
   - Every read, view, or download MUST re-verify that the governing `AbdmM3ConsentArtefact` is still `GRANTED`, unrevoked, and unexpired **AND** that the record itself has not reached `dataEraseAt` or `purgedAt`.
   - `permission.accessMode === 'VIEW'` blocks `'DOWNLOAD'` offline exports while permitting ephemeral in-app viewing within `dataEraseAt`.
3. **Retention Expiry & Complete Purge:**
   - `AbdmM3DataPushTxn.bindExpiresAtToDataEraseAt` caps transient encrypted push/key TTL strictly at `<= min(72h, dataEraseAt)`.
   - `AbdmM3RetrievedRecord` enforces a MongoDB TTL index on `dataEraseAt` (`{ expireAfterSeconds: 0 }`).
   - `purgeBundle()` wipes `encryptedFhirBundle`, `fhirBundleId`, `checksumMd5`, and clears `summary` (`title`, `authorName`, `encounterType`, `sectionTitles`, `resourceCount`); `.toJSON()` hides `summary`, `fhirBundleId`, and `checksumMd5` automatically once expired.

---

## 4. Cryptography, Key Vault & Fidelius Interoperability Gate

### 4.1 At-Rest Secret & PHI Encryption
- Reuses `AbdmLinkToken.encryptToken` / `decryptToken` (`AES-256-GCM`, `v2:<iv>:<tag>:<cipher>` via `ABDM_TOKEN_ENCRYPTION_KEY`), failing closed on missing/weak keys.
- `validateKeyMaterial` rejects non-canonical Base64 strings, validates both canonical 309-byte X.509 `SubjectPublicKeyInfo` DER (`244`-byte BouncyCastle `Wei25519` header + `65`-byte `0x04||X||Y`) and verified `65`-byte uncompressed short-Weierstrass Curve25519 points (`[8]P != O` and `[N]P == O`), while **explicitly rejecting RFC 8410 Montgomery `X25519` (OID `1.3.101.110`)**, P-256/unknown OIDs, compressed points, off-curve points, and torsion points.

### 4.2 Fidelius Transit Decryption (`m3.crypto.service.js` — Phase M3-E **IMPLEMENTED & VERIFIED**)
- **Verified Specification Parameters (`mgrmtech/fidelius-cli` Byte-for-Byte Proof):**
  - Curve: BouncyCastle short-Weierstrass `Curve25519` (`Wei25519`, $y^2 = x^3 + Ax + B$), implemented in pure Node BigInt Jacobian Montgomery-ladder arithmetic (`server/src/modules/abdm/m3/m3.crypto.service.js`), because OpenSSL 3.x / Node `x25519` lacks short-Weierstrass Curve25519 parameter support.
  - Ephemeral Keys: Uniform 253-bit private scalar sampling in `[2, N - 2]` (`candidate[0] &= 0x1f` with rejection sampling), encoded as 309-byte X.509 SPKI DER `x509PublicKey` for ABDM HIU `keyMaterial.dhPublicKey.keyValue`, plus 32-byte CSRNG nonce.
  - Dual-Nonce Derivation: `xorNonce = senderNonce XOR receiverNonce` (32 bytes); `salt = xorNonce[0..20)` (20 bytes); `iv = xorNonce[20..32)` (12 bytes).
  - KDF & AEAD: `sharedSecret` (32-byte zero-padded big-endian ECDH $X$-coordinate); `aesKey = HKDF-SHA256(ikm = sharedSecret, salt, info = empty, length = 32)`; `AES-256-GCM` ciphertext with 16-byte appended auth tag.
  - Payload Integrity & Boundary: `entries[].checksum` MUST match the 32-char lowercase hex **MD5 digest of raw unencrypted UTF-8 plaintext bytes** via `crypto.timingSafeEqual`. Validated decrypted JSON entries are wrapped in `M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1` and re-encrypted at rest (`AbdmM3DataPushTxn.encryptedPayloadVault`, `decryptionStatus = 'DECRYPTED'`) pending M3-F FHIR parsing; raw plaintext is never written to logs, audit events, or `AbdmM3RetrievedRecord`.
- **Fail-Closed Control:** Controlled dynamically by `ABDM_M3_FIDELIUS_ENABLED` (defaults active when `m3Crypto.isVerifiedFidelius && m3Crypto.isCryptoRuntimeReady()`, fails closed with `503 M3E_CRYPTO_BLOCKED` if `'false'` or if `ABDM_TOKEN_ENCRYPTION_KEY` is invalid/missing).

---

## 5. Callback, Direct HIP → HIU Data Push Auth, SSRF & Audit Protections

1. **Gateway Webhooks vs Direct Peer HIP `dataPushUrl` Authentication:**
   - **ABDM Gateway Callbacks** (`on-init`, `on-status`, `hiu/notify`, `on-fetch`, `hiu/on-request`) arrive from ABDM Gateway bearing RS256/ES256 JWTs verified fail-closed via `ABDM_JWKS_URL` (`verifyAbdmCallback`), plus `+/- 15 min` `TIMESTAMP` anti-replay and unique `requestId` idempotency.
   - **Direct Peer HIP → HIU `dataPushUrl` (`POST /api/abdm/m3/data-push`):** Per ABDM HIE-CM v3 architecture, encrypted FHIR pages arrive directly from the participating HIP with `Authorization: Bearer <token>`. Medical365 enforces fail-closed multi-layer verification before accepting or mutating any transfer state:
     1. **Cryptographic JWT/JWKS Verification (`verifyDataPushBearerToken` via `jose`):** Compact 3-segment JWT only, asymmetric allowed algorithms (`RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `PS256`; blocks `none` and `HS*`), mandatory `exp` claim, signature verification against dedicated `ABDM_M3_DATA_PUSH_JWKS_URL` or `ABDM_M3_DATA_PUSH_PUBLIC_KEY` (with optional `ABDM_M3_DATA_PUSH_ISSUER`, `ABDM_M3_DATA_PUSH_AUDIENCE`, and `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS` enforcement -> `403 DATA_PUSH_CLIENT_FORBIDDEN`). Fails closed `503 DATA_PUSH_AUTH_UNCONFIGURED` when unconfigured; zero length-based trust.
     2. **Anti-Replay & Bounds (`verifyM3DataPush`):** Mandatory UUID `REQUEST-ID`, strict ISO-8601 `TIMESTAMP` within `+/- 15 min`, TLS HTTPS, shared-store `abdmM3DataPushLimiter`, and strict size caps (`maxPageCount`, `maxEntriesPerPage`, `maxEntryCiphertextBytes`).
     3. **Persisted Correlation & Idempotency:** Lookup of persisted `AbdmM3HealthInfoRequest` by `transactionId`, `X-HIU-ID` consistency check, live usability check on governing `AbdmM3ConsentArtefact` (`isUsableAt(now)`), and duplicate/conflict protection via `{ transactionId, pageNumber }` + `{ transactionId, pushRequestId }` unique indexes preserving the inbound envelope SHA-256.
     4. **End-to-End Fidelius Verification (`M3-E`):** Decrypts and authenticates every entry using the tenant's vaulted `EPHEMERAL_KEY_VAULT` private key + nonce, ECDH + HKDF-SHA256 + **AES-256-GCM 16-byte authentication tag**, mandatory UTF-8 plaintext **MD5 checksum**, media whitelist (`application/fhir+json` / `application/json`), JSON object integrity, and HIU/sender `dhPublicKey.expiry` bounds before storing encrypted boundary state (`DECRYPTED` -> `RECEIVED`; never `COMPLETED` prior to M3-F). When `ABDM_M3_FIDELIUS_ENABLED=false`, payloads remain quarantined strictly as `STAGED_UNVERIFIED`.
2. **SSRF Protection (`inspectDataPushUrl`):** Enforces HTTPS port `443` only on public non-marketing domains; rejects embedded credentials (`user:pass@`), query strings, fragments, raw/numeric/hex IP literals, `.local`/`.internal`/`localhost.localdomain`/metadata hosts, wildcard DNS-rebinding domains (`nip.io`, `sslip.io`, `xip.io`, `localtest.me`, `lvh.me`, `traefik.me`), and root `/`. `dataPushUrl` sent in outbound HIE-CM requests is always server-derived (`resolveDataPushUrl()`), never caller-supplied.
3. **Immutable PII/PHI-Scrubbed Audit (`AbdmM3AuditEvent`):** Append-only Mongoose hooks block `update*`/`delete*`/`bulkWrite` (`403 AUDIT_IMMUTABLE`); `pre('save')` and `recordEvent` sanitize both `metadata` (including `abhaNumber`, `abhaAddress`, `mobile`, `phone`, `dob`, `patientName`, `fhir`, `privateKey`, `sharedSecret`, `aesKey`, `keyMaterial`, `nonce`, `plaintext`, deep nesting `>= 4` -> `'[DEPTH_REDACTED]'`) and `reason` against leaked PEM key blocks, JWTs/Bearer headers, inline secrets, Aadhaar/ABHA IDs, and phone numbers.
