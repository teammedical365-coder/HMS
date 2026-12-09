# Medical365 HMS — M3 (HIU) & M2 (HIP) Parallel Integration Contract

**Purpose:** Enable Team M2 (HIP) and Team M3 (HIU) to build concurrently on the Medical365 HMS repository with zero merge conflicts, schema collisions, or broken dependencies.

---

## 1. Strict Isolation Boundaries

| Resource Area | Team M2 (HIP) Ownership | Team M3 (HIU) Ownership | Parallel Rule |
| :--- | :--- | :--- | :--- |
| **Backend Modules** | `server/src/modules/abdm/hip.service.js`, HIP controllers/helpers | `server/src/modules/abdm/m3/*` | **Never modify** `hip.service.js` from M3 until M3-C callback hookup, and only add suffix routes in `abdm.inbox.processor.js` without editing HIP handlers. |
| **Master DB Collections** | `AbdmCareContext`, `AbdmConsent`, `AbdmLinkToken`, `AbdmInbox`, `AbdmBridge` | `AbdmM3ConsentRequest`, `AbdmM3ConsentArtefact`, `AbdmM3HealthInfoRequest`, `AbdmM3DataPushTxn`, `AbdmM3RetrievedRecord`, `AbdmM3AuditEvent` (all registered on Master DB in `tenantModels.js`) | Separate collections. M2's `AbdmConsent` caches **inbound HIP-side** consents where Medical365 is the provider; M3's `AbdmM3ConsentArtefact` caches **outbound HIU-side** consents where Medical365 is the consumer. |
| **Shared Core Services Reused Read-Only** | `abdm.config.js`, `abdm.client.js`, `abdm.callbacks.js`, `abdmLinkToken.model.js` (`encryptToken`/`decryptToken`) | Same (consumed via public exports) | M3 must **not** alter `encryptToken`/`decryptToken` format (`v2:...`), gateway auth headers, or `LOCAL_ABDM_OUTBOUND_BLOCKED` guard behavior. |
| **Frontend UI** | HIP Care Context / Linking components | `client/src/components/abdm/m3/*` | Isolated routes/tabs inside Doctor & Clinical portals; zero changes to M1 Reception/Scan&Share flows. |

---

## 2. Hospital & Facility Identity Contract

In `server/src/models/hospital.model.js`:
```js
abdm: {
    enabled: { type: Boolean, default: false },
    hipId:   { type: String, trim: true, unique: true, sparse: true },
    hiuId:   { type: String, trim: true, default: null }, // nullable without inline unique/sparse index (avoids autoIndex E11000)
}
```
- **Rule 1 (Safe Nullable `abdm.hiuId` Schema Addition):** `hospital.model.js` adds `abdm.hiuId` nullable (`default: null`, blank strings normalized to `null`) **without** inline `unique`/`sparse` index so startup `autoIndex` cannot raise `E11000` on existing hospitals (consistent with `appConfig.androidPackageId` convention). Existing `abdm.hipId` index remains untouched for M2.
- **Rule 2 (HIU ID Resolution Order):** `m3.config.js` resolves a facility's HIU ID deterministically:
  1. Explicit `hospital?.abdm?.hiuId` (if present in DB / HFR metadata)
  2. Explicit override passed/mapped for platform HIU testing (`process.env.ABDM_HIU_ID`)
  3. Facility's registered `hospital?.abdm?.hipId` only when configured (`useHipIdAsFallback`, e.g., unified HFR facility acts as both HIP & HIU).
- Neither M2 nor M3 may allow empty string `""` in indexed ID fields.

---

## 3. Patient Identity Contract (Hospital & Clinic Unified)

Medical365 supports both multi-department hospitals (`patientModel: 'User'`) and single/multi-doctor clinics (`patientModel: 'ClinicPatient'`):
- Every M3 document referencing a patient stores **both** `patientId` (`ObjectId`) and `patientModel` (`'User' | 'ClinicPatient'`) alongside `hospitalId` (`ObjectId`) and `clinicType` (`'hospital' | 'clinic'`).
- ABHA address resolution follows M1 verified fields (`patient.abdm.abhaAddress` / `patient.abhaAddress`), validated strictly by `m3.validation.js` (`@sbx` in sandbox, `@abdm` in production unless explicitly permitted).

---

## 4. Shared HI Types & FHIR R4 / Fidelius Payload Contract

- Both M2 (`abdmCareContext.model.js`) and M3 (`m3.validation.js`) share NHA's canonical `HI_TYPES` vocabulary (`OPConsultation`, `Prescription`, `DiagnosticReport`, `DischargeSummary`, `ImmunizationRecord`, `WellnessRecord`, `HealthDocumentRecord`, `Invoice`).
- When M2 completes HIP data encryption/push AND M3 completes HIU decryption/data-push reception, interoperability only requires conformance to **official ABDM HIE-CM v3 + NRCeS FHIR R4 + Fidelius specifications**:
  - Public keys encoded as **X.509 SPKI DER Base64** over **Curve25519 (short Weierstrass form)** (`cryptoAlg: "ECDH"`, `curve: "Curve25519"`).
  - Nonce = Base64 32-byte random; AES key via `HKDF-SHA256` on ECDH shared secret with 20-byte salt (`xorNonce[0..20)`) and 12-byte GCM IV (`xorNonce[20..32)`).
  - `entries[].content` decrypts to UTF-8 JSON conforming to FHIR R4 `Bundle` (`resourceType: "Bundle"`, `type: "document"`, `entry[].resource`) with optional `entries[].checksum` matching the hex MD5 digest of raw unencrypted entry content before encryption.
  - **Interoperability Gate:** M3-E Fidelius decryption stays `BLOCKED` until short-Weierstrass Curve25519 SPKI/ECDH interop is verified directly against official `mgrmtech/fidelius-cli` reference vectors.
- **Zero Blocking Guarantee:** During offline development and tests, M3 uses synthetic test fixtures matching this exact HIE-CM v3 contract, so M3 does **not** wait on M2 completion and M2 is **not** required to exist locally for M3 tests to pass.

---

## 5. Coordination Checklist Before Shared Sandbox Integration (Future M3-C / M3-H)

1. Confirm `abdm.inbox.processor.js` dispatches `/consent/v3/request/hiu/*`, `/consent/v3/on-fetch`, and `/data-flow/v3/health-information/hiu/on-request` to M3 without altering `/consent/v3/request/hip/*` or `/data-flow/v3/health-information/request` HIP routes owned by M2.
2. Confirm Gateway Bridge registration (`ABDM_BRIDGE_URL`) serves both HIP and HIU roles under NHA Sandbox/HFR registration.
3. Run end-to-end M2 HIP -> M3 HIU cross-push smoke test in isolated sandbox environment once both teams merge.
