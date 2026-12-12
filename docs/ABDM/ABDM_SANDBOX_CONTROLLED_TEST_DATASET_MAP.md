# Medical365 HMS — Controlled ABDM Sandbox Test Dataset Map (Pacific Hospital)

**Environment:** ABDM Sandbox (`X-CM-ID: sbx`, `https://dev.abdm.gov.in/api/hiecm`)  
**Facility:** Pacific Hospital  
**Database `_id`:** `6aaa0637ca3e7fc08c0d1f57`  
**Verified ABDM HIP ID / HIU ID:** `IN0810041464`  
**Bridge ID & URL:** `SBXID_087160` (`https://api.medical365.in`)  
**Existing Verified DB State (`2026-12-11`):** `enabled: true`, `registrationStatus: REGISTERED`, `4` verified ABHA patient records in `users`, `0` saved Scan & Share counters yet.

> **Important Guardrail:** Never invent or hardcode fake ABHA numbers/addresses in application source code or documentation. During the live demonstration, use real Sandbox ABHA test identities registered in the ABHA Sandbox PHR App (mobile / web `https://phrsbx.abdm.gov.in`) alongside fresh HMS records seeded under Pacific Hospital (`6aaa0637ca3e7fc08c0d1f57`).

---

## 1. Facility & Actor Accounts Required Before Demo

| Actor / Account Role | HMS Route / Portal | Purpose in 14 Dec Demo | Pre-Demo Verification Check |
|---|---|---|---|
| **Super Admin** | `/super-admin` -> ABDM Readiness | Show dynamic facility selector (`Pacific Hospital`), live `REGISTERED` status, M3 readiness, and DB/Redis checks | Confirm `Pacific Hospital` shows `HIP: IN0810041464` (`Types: HIP, HIU`, `Active`) |
| **Hospital Admin (`Pacific Hospital`)** | `/hospital-admin` -> Reception / Scan & Share / ABDM HIU | Show tenant-scoped M1, Scan & Share counters, and Consent overview without clinical FHIR decryption (`DECRYPT_FHIR` blocked) | Confirm Hospital Admin can view M3 metadata summaries but is denied raw FHIR decryption (`403`) |
| **Receptionist (`Pacific Hospital`)** | `/reception` -> Patients / Pre-Reg / Scan & Share | Demo M1 Pre-Registration Step 3, Duplicate ABHA `409` Guard, Scan & Share Queue, and Walk-in Manual Review | Create 1 Scan & Share Counter (`Counter 1 - OPD Reception`) in UI before review |
| **Doctor (`Pacific Hospital`)** | `/doctor` & `/abdm/hiu` & Patient Profile -> ABDM HIP / HIU | Create clinical records for all 8 HI types, Link Care Contexts, Send SMS Deep-Link, Create M3 Consents, Request HI, and View Decrypted FHIR R4 Bundles | Confirm logged-in doctor has non-empty `registrationNumber` / `nmcId` on `User` profile |
| **Nurse (`Pacific Hospital`)** | IPD / Vitals / Immunization | Demo `WellnessRecord` (IPD/OPD vitals), `ImmunizationRecord`, and clinical M3 HIU Viewer access | Verify nurse account exists under `6aaa0637ca3e7fc08c0d1f57` |
| **Patient Portal User (`Pacific Hospital`)** | `/patient` -> My ABHA / External Consents | Show self-only M1 ABHA Number & ABHA Address linking, Card PDF/PNG download, and self-only M3 consent/record view | Confirm `PatientAuth.linkedPatientProfileId` points to Demo Patient A |

---

## 2. Controlled Test Patients & Pre-Seeded Clinical Records (Under `Pacific Hospital`)

### Patient 1 — Primary End-to-End Hero Patient (`M1 + M2 + M3 Full 8-HI-Type Showcase`)
- **Identity Link:** Real Sandbox Aadhaar / Sandbox ABHA (e.g., presenter's Sandbox ABHA `@sbx` logged into the ABHA Sandbox PHR App on the phone/browser for live QR scan and Consent approvals).
- **HMS Profile Type:** Hospital `User` (`role: 'patient'`, `hospitalId: '6aaa0637ca3e7fc08c0d1f57'`).
- **Clinical Records to Seed Inside Pacific Hospital for Patient 1:**

| # | ABDM HI Type | Source Creation Path in HMS | Expected Care Context Prefix | Key FHIR Content Rendered in M3 Viewer |
|---|---|---|---|---|
| 1 | `OPConsultation` | Doctor OPD Queue OR `ClinicalVisit` | `CC-OPD-<id>` / `CC-CV-<id>` | Composition, Chief Complaint, `Condition`, `Encounter` timeline |
| 2 | `Prescription` | Doctor OPD Rx (`medications[]`) | `CC-RX-<id>` | `MedicationRequest` table with dosage instructions & reason |
| 3 | `DiagnosticReport` | Lab Order + Completed/Verified Lab Report + PDF in `uploads/` | `CC-LAB-<id>` | `DiagnosticReport`, linked `Observation` table (deduplicated), downloadable PDF `presentedForm` |
| 4 | `DischargeSummary` | IPD Discharge (`IPDAdmission`) | `CC-DS-<id>` | Inpatient `Encounter` period, discharge disposition, follow-up `CarePlan` |
| 5 | `HealthDocumentRecord` | Clinical Document Upload (`uploads/*.pdf`) | `CC-DOC-<id>` | `DocumentReference` / `Binary` attachment with Download button (when `STORE` mode) |
| 6 | `ImmunizationRecord` | Patient HIP Panel -> `Record Vitals / Immunization` Modal | `CC-IMM-<id>` | `Immunization` table (vaccine name, dose, lot number, site, route) |
| 7 | `WellnessRecord` | Patient HIP Panel -> `Record Vitals / Immunization` Modal (BP 120/80, SpO2, Temp, Blood Glucose) or `IPDVitals` | `CC-WEL-<id>` | `Observation` table including `component[]` (Systolic / Diastolic BP) + Blood Glucose LOINC |
| 8 | `Invoice` | Lab Billing Invoice (`LabInvoice`) or OP/IPD Payment Transaction (`PaymentTransaction`) | `CC-INV-<id>` | `Invoice` table showing `totalNet`, `totalGross`, itemized `lineItem[]` |

---

### Patient 2 — Unverified / Phone-Collision Scan & Share Patient
- **Setup:** Register a walk-in HMS patient (`Patient 2`) with a **mobile number matching an unlinked Sandbox PHR user**, **without** verified ABHA (`abdm.isVerified = false`).
- **Expected Behaviour During Live Scan & Share Demo:**
  - When PHR scans Counter 1 QR, `hip.service.js` (`onPatientShare`) MUST route the queue row to **`MANUAL_REVIEW`** instead of auto-linking!
  - Receptionist uses **Manual Patient Search**, reviews identity details, and either confirms **Accept & Link (Token Issued)** or clicks **Reject (`AbdmReviewAudit` logged)**.

### Patient 3 — Duplicate ABHA Pre-Registration Guard Patient
- **Setup:** Pre-reg receptionist starts Aadhaar/Mobile ABHA verification for an ABHA that is **already linked** to `Patient 1` in Pacific Hospital.
- **Expected Behaviour During Demo:** Submitting Reception/Clinic new patient form triggers `validatePreRegSessionBeforeRegistration` and returns **`409 ABHA_ALREADY_LINKED_IN_FACILITY`**, preventing duplicate patient creation.

---

## 3. Consent Scenarios Matrix (M3 — Pacific HIU)

| Scenario | Form Setup in `AbdmHiuConsentsPanel` | Live Action in Sandbox PHR App | Expected UI & Backend Outcome |
|---|---|---|---|
| **Scenario 1: Happy Path (All 8 HI Types, STORE mode)** | Click `Select All 8 HI Types`, choose `Today Range`, `Access Mode: STORE`, default `+30d` expiry -> Submit | Approve consent in Sandbox PHR App | `hiu/notify (GRANTED)` -> Auto `/consent/v3/fetch` -> Guided 8-Step HI Request -> Fidelius Decrypt -> All 8 HI types readable & downloadable in Viewer (`v1`) |
| **Scenario 2: VIEW-Only Access Restriction** | `Access Mode: VIEW`, select `OPConsultation`, `Prescription` -> Submit | Approve in PHR App | Viewer opens cleanly, **Download FHIR JSON / Print / Attachment Download buttons remain disabled** with `VIEW-Only Consent` banner (`403 ACCESS_MODE_VIEW_ONLY` if tested via API) |
| **Scenario 3: 5-Minute Automatic Expiry** | Click `+5 Min Expiry` preset (sets `dataEraseAt = now + 5m`) -> Submit | Approve in PHR App -> wait `> 5 mins` (or until `dataEraseAt` elapses) | `AbdmHiuConsentsPanel` shows countdown/expired state, `reconcileExpiredConsents` / `consentExpiryWorker` marks `EXPIRED`, Fetch/Request buttons lock, open viewer clears & stored bundles purge |
| **Scenario 4: PHR Edit Consent (Scope Narrowing)** | Create Consent with `[OPConsultation, DiagnosticReport]` (`v1`) -> Approve in PHR | In PHR App, **Edit Consent** removing `DiagnosticReport` -> Grant update | `onConsentFetch` increments `version` to `2`, snapshots `previousVersions[0]`, shows `v2 (Edited)` badge & diff banner, and `DiagnosticReport` records become immediately redacted/blocked (`403`) |
| **Scenario 5: PHR Consent Revocation** | Active granted consent with open record in FHIR Viewer -> Click Refresh / Auto-Sync ON | In PHR App, **Revoke** the active consent | `hiu/notify (REVOKED)` transitions both `ConsentArtefact` AND parent `ConsentRequest` to `REVOKED`, immediately purges `EPHEMERAL_KEY_VAULT`, `DATA_PUSH_PAGE` & `RetrievedRecord`, and auto-clears open viewer |
| **Scenario 6: Patient Denied Consent** | Submit consent request -> Patient clicks **Reject / Deny** in PHR App | Reject in PHR App | Status transitions irreversibly to `DENIED` with `deniedAt` timestamp; late `GRANTED` cannot revive it; `Sync Status` button hidden |
