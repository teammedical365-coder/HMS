# Medical365 HMS — 14 December 11:30 AM Live System Review Runbook & Recovery Playbook

**Event:** Official ABDM System Review (M1 + M2 + M3)  
**Date & Time:** 14 December, 11:30 AM  
**Facility Under Review:** Pacific Hospital (`_id: 6aaa0637ca3e7fc08c0d1f57`, `HIP/HIU ID: IN0810041464`)  
**Software Bridge URL:** `https://api.medical365.in`  
**ABDM PHR Sandbox Web Fallback:** `https://phrsbx.abdm.gov.in`

---

## 1. Mandatory Pre-Demo Deployment & Environment Checklist (T-24 Hours to T-1 Hour)

Run these deployment & configuration items on the **Sandbox Host (`api.medical365.in` / Vercel)** before 14 Dec 10:30 AM:

### Step A — Deploy Latest Verified Code
1. Push / deploy latest commits containing all M1, M2, and M3 fixes to the E2E backend server (`/opt/medical365`) and Vercel frontend (`client/dist` built cleanly).
2. Restart PM2 backend (`pm2 restart medical365-api --update-env`) and confirm health on port `3000`.

### Step B — Activate Required Backend `.env` Flags on Live Sandbox Host
Confirm these settings exist on the E2E production/sandbox host `.env` (never hardcode secrets in Git):
1. **`ABDM_DATAPUSH_ENABLED=true`** (required for M2 HIP health information push).
2. **`ABDM_M3_ENABLED=true`** (required for M3 HIU consent & health information UI/APIs; currently `false` in local dev `.env`).
3. **`ABDM_M3_FIDELIUS_ENABLED=true`** (enables verified Wei25519 Fidelius cryptography).
4. **M3 Peer HIP Data-Push Trust Variables** (obtain/confirm exact values from Sandbox peer exchange evidence before demo):
   - `ABDM_M3_DATA_PUSH_JWKS_URL` (or `ABDM_M3_DATA_PUSH_PUBLIC_KEY`)
   - `ABDM_M3_DATA_PUSH_ISSUER`
   - `ABDM_M3_DATA_PUSH_AUDIENCE`
   - `ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS`
5. **`REDIS_URL`** (if running multi-instance / clustered API workers — eliminates single-instance in-memory rate-limit warning).
6. **MongoDB Conflicting Index Cleanup (When Approved):**
   ```powershell
   # First re-run dry-run against intended DB and confirm 0 duplicates:
   node server/scripts/migrate-abdm-unique-indexes.js
   # After explicit confirmation, apply drop of the 2 legacy non-unique indexes ONLY:
   # hospitalId_1_abdm.abhaNumber_1 and hospitalId_1_abdm.abhaAddress_1
   node server/scripts/migrate-abdm-unique-indexes.js --apply
   ```

### Step C — T-60 Min Pre-Demo Smoke Check (In-Browser & UI)
1. Log in as **Super Admin** -> open ABDM Operational Readiness -> select **Pacific Hospital** -> verify:
   - Facility Context shows `Pacific Hospital (HOSPITAL) • HIP: IN0810041464 • HIU: IN0810041464 • REGISTERED`.
   - `ABDM_M3_ENABLED` disabled banner is **NOT** displayed.
   - `MongoDB ABHA Indexes` shows `PASS` (after Step B.6).
2. Create **1 Scan & Share Counter** under **Pacific Hospital** (`Counter 1 - OPD Reception`, Save, confirm QR renders).
3. Verify **Sandbox PHR App** on phone + **PHR Sandbox Web** (`https://phrsbx.abdm.gov.in`) in a secondary incognito browser tab as ready fallback.
4. Confirm Doctor (`Pacific Hospital`), Receptionist (`Pacific Hospital`), and Demo Patient Portal sessions open cleanly without console errors.

---

## 2. Click-by-Click Live Demonstration Script (14 December, 11:30 AM)

### Phase 0: Platform Architecture & Readiness Overview (3 mins)
1. Open **Super Admin -> ABDM HIE-CM v3 Platform Readiness**.
2. Select **Pacific Hospital** from the dynamic DB directory dropdown (showClinic vs Hospital isolation).
3. Point out live checks: Client Credentials (`sandbox / X-CM-ID: sbx`), HTTPS Callback Bridge (`https://api.medical365.in`), JWKS Verification, Encrypted Token Vault, and Verified `HIP + HIU` Facility Identity (`IN0810041464`).
4. Show **RBAC Separation**: switch briefly to **Hospital Admin** -> show read-only readiness view (cannot overwrite platform bridge settings and gets blocked from M3 raw clinical decryption).

---

### Phase 1: Milestone 1 — ABHA Creation, Profile Sync & 4 Verification Modes (7 mins)
1. **Reception Pre-Registration Step 3 + Duplicate Guard:**
   - Open **Reception -> Register New Patient -> Verify / Create ABHA**.
   - Show Aadhaar OTP creation / Pre-Reg Step 3: load **ABHA Address Suggestions**, test custom ABHA address creation without modal closing, show secondary mobile/email OTP fields + resend cooldown timer, and download **Pre-Reg ABHA Card / QR**.
   - Click **Apply Demographics** -> verify email, address, state, and pincode auto-populate in the HMS registration form.
   - Demonstrate duplicate prevention: attempting to register an ABHA already linked in Pacific Hospital returns **`409 ABHA_ALREADY_LINKED_IN_FACILITY`**.
2. **Existing Patient 4 Verification Modes & Patient Portal:**
   - Open **Patient 1 -> ABDM tab** (and briefly show **Patient Portal -> My ABHA**, proving staff-only widget is absent while Patient `address` / `link` / `aadhaar_login` / `find_mobile` tabs work with isolated patient auth).
   - Walk through:
     - **Mode 1:** 14-Digit ABHA Number (`AADHAAR_OTP` / `MOBILE_OTP` dynamic selector)
     - **Mode 2:** ABHA Address (`@sbx`) with `Lookup Patient` check
     - **Mode 3:** Aadhaar Check / Login
     - **Mode 4:** Find / Recover by Mobile (`OTP masked destination hint`)
3. **Live ABHA Profile & Card Download:**
   - Click **`Sync Live Profile`** -> show live ABHA demographics (DOB `DD/MM/YYYY`, State, District, Pincode, Verified Mobile/Email badges, ABHA Address list).
   - Open **ABHA Card Modal** -> show live **PDF `<iframe>` preview** + **`Download PDF`** + **`Download PNG`** + **ABHA QR**.

---

### Phase 2: Milestone 2 — Scan & Share, HIP Linking & All 8 HI Types (10 mins)
1. **Scan & Share OPD Counter Queue (`Reception -> Scan & Share`):**
   - Select saved `Counter 1 - OPD Reception`, click **Print Counter Poster** (show Facility + Counter + ABHA QR layout).
   - Scan Counter QR with **Sandbox PHR App** -> share Patient 1 profile.
   - Observe queue row arrive automatically with **sequential daily Token Number** and **30-min Expiry timer** -> click **Accept & Link (Issue Token)** -> verify token confirmation.
   - Show **Unverified Phone-Mismatch Safety (`Patient 2`)**: point out why unmatched/unverified shares land in **`MANUAL_REVIEW`** rather than blindly auto-linking, and demonstrate **Manual Patient Search** + Accept/Reject (`AbdmReviewAudit`).
2. **HIP Care Context Linking Across All 8 HI Types:**
   - Open **Patient 1 Profile -> ABDM HIP Care Context Panel**.
   - Seed any missing quick record via **`Record Vitals / Immunization`** modal (e.g., `WellnessRecord` BP `120/80` + Blood Glucose `98 mg/dL`, and `ImmunizationRecord`).
   - Select source records across all **8 HI Types** (`OPConsultation`, `Prescription`, `DiagnosticReport`, `DischargeSummary`, `HealthDocumentRecord`, `ImmunizationRecord`, `WellnessRecord`, `Invoice`) -> click **Generate Link Token / Link Selected Care Contexts**.
   - Show non-colliding `CC-CV-...` vs `CC-OPD-...` references, and explain `ABDM-1056` ("Already Linked") automatic reconciliation vs fail-safe handling for invalid/expired token or unresolved `ABDM-1112` (pending live Sandbox payload confirmation).
3. **SMS Deep-Link (`notify2`) & History:**
   - Click **Send SMS Deep-Link** -> submit valid `+91` 10-digit mobile -> point out explicit backend status (**Acknowledged via Gateway** vs explicit `MOCKED` vs `409` duplicate cooldown banner with countdown).
   - Expand **`PHR SMS Deep-Link Delivery History`** table showing tenant-scoped audit trail.
4. **FHIR R4 Bundle Preview (`HIP`):**
   - Click **Preview FHIR R4 JSON** on DiagnosticReport / Invoice / WellnessRecord / HealthDocumentRecord -> show NRCeS-compliant Composition + Base64 PDF attachment (`uploads/` safe path-confined) + Blood Glucose/BP LOINC coding.

---

### Phase 3: Milestone 3 — HIU Consents, Fidelius Decrypt & Clinical Viewer (12 mins)
1. **Navigate to `/abdm/hiu` (as Doctor under Pacific Hospital).**
   - Point out **Overview KPIs** & working **"Request Health Info"** navigation button (`health-info` tab).
2. **Create Full 8-HI-Type Consent Request (`Consents` tab -> `New Consent Request`):**
   - Enter Patient 1 ID & `@sbx` address.
   - Click **`Select All 8 HI Types`** preset (`allowInvoice` automatically toggles ON + all 8 boxes checked) -> click **`Today Range`** preset (shows `datetime-local` preventing IST future-time rejection) -> set Access Mode **`STORE`** -> submit.
   - Show status **`REQUESTED`** + **Auto-Sync: ON (Active)** badge in header.
3. **Approve in PHR App -> Auto-Fetch -> Guided HI Request:**
   - In **Sandbox PHR App**, **Approve / Grant** the consent request.
   - Within seconds, Auto-Sync (or `Sync Status`) updates status to **`GRANTED`** with `grantedAt` timestamp and automatically fetches the Consent Artefact (`careContexts[]` hydrated!).
   - Click **`Request Health Info`** on the granted artefact -> inspect the **Guided Step-by-Step Workflow** -> submit **Health Info Request**.
4. **Data Transfer -> Receipt -> Clinical FHIR R4 Viewer:**
   - As peer HIP pushes encrypted pages -> Wei25519 Fidelius decryption + MD5 checksum + `M3F` NRCeS Bundle validation execute -> click **Complete / Receipt** if manual retry needed (`RECEIVED` -> **`COMPLETED`**).
   - Click **Received Health Records -> View FHIR**:
     - Show **Clinical Sections** across all HI types: Diagnosis, Medications, `DiagnosticReport` + deduplicated Observations + Downloadable `presentedForm` PDF, **`CarePlan` table**, `Observation.component[]` (Systolic / Diastolic BP), **`Invoice` Net/Gross & Line Items**, **`DocumentReference` attachment**, and **Chronological Timeline**.
     - Click **`Download FHIR JSON`** (succeeds under **`STORE`** mode).
5. **Security & Lifecycle Demonstrations:**
   - **`VIEW`-Only Consent:** Show another record fetched under `Access Mode: VIEW` -> **`Download FHIR JSON` & PDF download buttons are disabled** (`VIEW-Only Consent` banner enforced by both UI and API `403 ACCESS_MODE_VIEW_ONLY`).
   - **5-Minute Auto Expiry:** Use **`+5 Min Expiry`** preset -> approve in PHR -> show `EXPIRED` automatic reconciliation & disabled request buttons once `dataEraseAt` passes.
   - **PHR Edit Consent (`v2`):** In PHR App, **Edit Consent** to remove `DiagnosticReport` -> Sync/Fetch -> show **`v2 (Edited)`** badge & prior version diff banner, and confirm `DiagnosticReport` records become redacted (`accessible: false`).
   - **PHR Revocation + Immediate Purge:** With an open record in the FHIR Viewer, **Revoke** the consent in Sandbox PHR App -> upon callback & refresh, both `ConsentArtefact` AND parent `ConsentRequest` flip to **`REVOKED`**, **`EPHEMERAL_KEY_VAULT` + `DATA_PUSH_PAGE` + `RetrievedRecord` scrub immediately**, and the open viewer auto-clears with a security banner!

---

## 3. Live Failure Recovery Playbook (During Review)

| Live Issue / Symptom | Root Cause | Immediate Recovery Action During Demo |
|---|---|---|
| **Consent Request Submit shows `Permission dateRange.to cannot extend into the future`** | Browser local date typed manually into tomorrow / ahead of UTC | Click **`Today Range`** preset in Consent Form — automatically clamps `dateTo` cleanly to `now - 1s`. |
| **PHR App push notification didn't arrive on phone** | FCM Sandbox push delay | Open `https://phrsbx.abdm.gov.in` in Incognito browser logged in with the same `@sbx` user -> Consents tab -> Grant/Edit/Revoke directly from PHR Web! |
| **Consent shows `GRANTED`, but Care Contexts are empty (`0 Care Context(s)`)** | Auto-fetch callback slightly delayed or blocked transiently | Expand Consent Detail -> click **`Fetch Artefact`** manually -> wait 3s -> click Refresh. |
| **Care Context link shows `ABDM-1056` ("Already Linked")** | Context already linked on Sandbox earlier | Refresh panel — `handleOnCareContextLinked` automatically reconciles official `ABDM-1056` ("already linked") as **`LINKED`** (not `FAILED`), while failing safely if the message reports an invalid/expired token or unresolved `ABDM-1112`. Mint a fresh Link Token if token expired and retry. |
| **SMS Deep-Link shows `409 Conflict` / cooldown** | Repeated click for same patient within cooldown window | Point out intentional idempotency / rate protection; check **`PHR SMS Deep-Link Delivery History`** for prior sent SMS or wait until `retryAfter` countdown clears. |
| **SMS Modal shows `Local Mock Mode`** | Sandbox Gateway SMS route returned fallback / `ABDM_MOCK_SMS_NOTIFY=true` | Clarify honestly it is explicit Mock Mode; verify `ABDM_MOCK_SMS_NOTIFY=false` on host `.env`. |
| **M3 HI Request fails with `503 M3E_CRYPTO_BLOCKED` or `ABDM_M3_DISABLED`** | Runtime `.env` missing `ABDM_M3_ENABLED=true` or `ABDM_M3_FIDELIUS_ENABLED=true` | Check Operational Readiness panel -> run `pm2 env` / `.env` verification on host -> restart `medical365-api`. |
| **Scan & Share Queue row stays `PENDING` instead of auto-linking** | Unverified mobile collision (`MANUAL_REVIEW`) or Gateway `on-share` hiccup | Search patient manually in Queue row search box -> click **`Accept & Link`**, or click **`Reject`** with reason. |
| **HIP Data Transfer fails with `ERRORED` (`No matching linked care contexts`)** | Requested consent `dateRange` missed record `recordDate` or `careContext` not `LINKED` | Check Care Context status in HIP panel (`LINKED`), widen Consent `dateRange` (`-30 days` to `Now`), and create a new HI Request. |
