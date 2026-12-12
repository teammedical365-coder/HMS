'use strict';
/**
 * hip.service.js - Medical365 as an ABDM HIP (Milestone 2): linking, discovery, consent.
 *
 * Inbound handlers (called by the inbox processor) all follow:
 *    resolve tenant by HIP ID -> do the work -> send the matching on-* reply
 *    with response.requestId = the callback's REQUEST-ID header.
 *
 * IMPORTANT: payload field names below follow the V3 samples published by ABDM/NHA and
 * integrator guides. VERIFY every request/reply shape against the current sandbox swagger.
 * Data push (Fidelius + FHIR) is intentionally NOT here: see INTEGRATION.md.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

const User = require('../../models/user.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const Hospital = require('../../models/hospital.model');
const AbdmTxn = require('../../models/abdmTxn.model');
const AbdmCareContext = require('../../models/abdmCareContext.model');
const AbdmLinkToken = require('../../models/abdmLinkToken.model');
const AbdmConsent = require('../../models/abdmConsent.model');
const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipConsentArtefact,
} = require('../../models/abdmHip');
const client = require('./abdm.client');
const config = require('./abdm.config');

const { HI_TYPES } = AbdmCareContext;

// Error codes used in on-* error replies. VERIFY against ABDM's error catalogue.
const ERR = {
    NOT_FOUND: { code: 1000, message: 'No matching patient found' },
    NO_RECORDS: { code: 1001, message: 'No care contexts available for this patient' },
    BAD_OTP: { code: 1002, message: 'Invalid or expired OTP' },
    NOT_ENABLED: { code: 1003, message: 'Health information transfer is not enabled at this facility yet' },
    INTERNAL: { code: 1999, message: 'Unable to process request' },
};

// ── small helpers ────────────────────────────────────────────────────────────
const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const norm = (s) => String(s || '').toLowerCase()
    .replace(/\b(mr|mrs|ms|dr|shri|smt)\.?\s/g, '')
    .replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
const yearOf = (dob) => { const m = String(dob || '').match(/(19|20)\d{2}/); return m ? Number(m[0]) : null; };
const g1 = (g) => (g ? String(g).trim()[0].toUpperCase() : null);
const sha = (txnId, otp) => crypto.createHash('sha256').update(`${txnId}:${otp}`).digest('hex');
const canRunModelWrite = (Model, opName) => Boolean(
    Model &&
    typeof Model[opName] === 'function' &&
    ((Model.db && Model.db.readyState === 1) || Object.prototype.hasOwnProperty.call(Model, opName))
);
const patientRef = (p) => p.patientUid || p.patientId || String(p._id);

async function findPatientByRef(hospitalId, ref, hospitalDoc = null) {
    const h = hospitalDoc || await Hospital.findById(hospitalId).select('_id clinicType').lean();
    if (!h) return null;

    if (h.clinicType === 'clinic') {
        const cpOr = [{ patientUid: String(ref) }];
        if (mongoose.isValidObjectId(String(ref))) cpOr.push({ _id: String(ref) });
        const cp = await ClinicPatient.findOne({ clinicId: h._id, isActive: { $ne: false }, $or: cpOr });
        if (cp) return cp;
    }

    const or = [{ patientId: String(ref) }];
    if (mongoose.isValidObjectId(String(ref))) or.push({ _id: String(ref) });
    return User.findOne({ hospitalId: h._id, $or: or });
}

async function findPatientByIdForTenant(hospitalId, patientId, hospitalDoc = null) {
    if (!mongoose.isValidObjectId(String(patientId))) return null;
    const h = hospitalDoc || await Hospital.findById(hospitalId).select('_id clinicType').lean();
    if (!h) return null;

    if (h.clinicType === 'clinic') {
        const cp = await ClinicPatient.findOne({ _id: patientId, clinicId: h._id, isActive: { $ne: false } })
            .select('name phone patientUid abdm')
            .lean();
        if (cp) return { ...cp, patientModel: 'ClinicPatient' };
    }
    const u = await User.findOne({ _id: patientId, hospitalId: h._id })
        .select('name phone patientId abdm')
        .lean();
    return u ? { ...u, patientModel: 'User' } : null;
}

function reply(hipId, path, requestId, body) {
    return client.reply(path, { response: { requestId }, ...body }, { hipId });
}

// ── pluggable SMS (wire your provider once) ──────────────────────────────────
let smsSender = null;
/** setSmsSender(async (phone10, text) => {...}) */
function setSmsSender(fn) { smsSender = fn; }

async function sendLinkOtp(phone, otp) {
    const { isInPacificDemoSandbox } = require('../../config/pacificDemoConfig');
    if (isInPacificDemoSandbox()) {
        console.log(`[ABDM-SMS] [DEMO SAFEGUARD] Suppressed external SMS in Pacific Demo sandbox for ${last10(phone)}`);
        return undefined;
    }
    if (smsSender) return smsSender(last10(phone), `Your Medical365 record-linking OTP is ${otp}. Valid for 10 minutes.`);
    if (config.sandboxFixedOtp) return undefined; // sandbox only
    throw new Error('SMS provider not configured for ABDM linking (call setSmsSender)');
}

// ═════════════════════════════════════════════════════════════════════════════
// INBOUND
// ═════════════════════════════════════════════════════════════════════════════

/** Callback: link token issued after generate-token */
async function onLinkToken({ body }) {
    const corr = body.response && body.response.requestId;
    const token = body.linkToken || body.token;
    const abhaAddress = body.abhaAddress || null;

    let doc = corr ? await AbdmLinkToken.findOne({ requestId: corr }) : null;
    if (!doc && abhaAddress) doc = await AbdmLinkToken.findOne({ abhaAddress, status: 'PENDING' });
    if (!doc) return { result: 'NO_PENDING_TOKEN' };

    if (!token || body.error) {
        await AbdmLinkToken.updateOne({ _id: doc._id }, { $set: { status: 'FAILED', error: String((body.error && body.error.message) || 'No token returned').slice(0, 300) } });
        return { result: 'TOKEN_FAILED' };
    }
    // Secure cryptographic storage (FINDING-15 Remediation): Hash + AES-256-GCM encrypt
    doc.setSecureToken(token, 60);
    await doc.save();

    // token arrived: now link everything waiting for this patient
    await linkPendingForPatient({ hospitalId: doc.hospitalId, patientId: doc.patientId });
    return { result: 'TOKEN_READY' };
}

/** Callback: patient searched for records at this facility (V3 is async: answer via on-discover) */
async function onDiscover({ hospital, hipId, requestId, body }) {
    const p = body.patient || {};
    const txn = body.transactionId;

    const verified = Array.isArray(p.verifiedIdentifiers) ? p.verifiedIdentifiers : [];
    const mobiles = verified.filter((i) => /mobile/i.test(String(i.type))).map((i) => last10(i.value)).filter(Boolean);
    const abhaAddress = String(p.id || '').trim().toLowerCase();

    // 1) STRONG identifier required
    const or = [];
    if (mobiles.length) or.push({ phone: { $in: mobiles } });
    if (abhaAddress) or.push({ 'abdm.abhaAddress': abhaAddress });
    if (!or.length) {
        await reply(hipId, config.paths.onDiscover, requestId, { transactionId: txn, error: ERR.NOT_FOUND });
        return { match: 'NO_STRONG_IDENTIFIER' };
    }

    let candidates = [];
    if (hospital.clinicType === 'clinic') {
        candidates = await ClinicPatient.find({ clinicId: hospital._id, isActive: { $ne: false }, $or: or })
            .select('name phone gender dob patientUid abdm')
            .lean();
    }
    if (!candidates.length) {
        candidates = await User.find({ hospitalId: hospital._id, $or: or }).select('name phone gender dob patientId abdm').lean();
    }

    // 2) WEAK identifiers must agree (name, gender, year of birth)
    const wantName = norm(p.name);
    const wantGender = g1(p.gender);
    const wantYob = Number(p.yearOfBirth) || null;
    const matches = candidates.filter((c) => {
        const n = norm(c.name);
        const nameOk = !wantName || n === wantName || n.includes(wantName) || wantName.includes(n);
        const gOk = !wantGender || !c.gender || g1(c.gender) === wantGender;
        const y = yearOf(c.dob);
        const yOk = !wantYob || !y || y === wantYob;
        return nameOk && gOk && yOk;
    });

    // 3) NEVER guess between two patients
    if (matches.length !== 1) {
        await reply(hipId, config.paths.onDiscover, requestId, { transactionId: txn, error: ERR.NOT_FOUND });
        return { match: matches.length === 0 ? 'NO_MATCH' : 'DUPLICATE' };
    }
    const m = matches[0];

    // 4) only THIS facility's not-yet-linked care contexts
    const ccs = await AbdmCareContext.find({ hospitalId: hospital._id, patientId: m._id, status: 'CREATED' }).lean();
    if (!ccs.length) {
        await reply(hipId, config.paths.onDiscover, requestId, { transactionId: txn, error: ERR.NO_RECORDS });
        return { match: 'MATCHED_NO_RECORDS' };
    }

    const byType = {};
    ccs.forEach((c) => { (byType[c.hiType] = byType[c.hiType] || []).push({ referenceNumber: c.referenceNumber, display: c.display }); });
    const patient = Object.entries(byType).map(([hiType, careContexts]) => ({
        referenceNumber: patientRef(m),
        display: m.name,
        careContexts,
        hiType,
        count: careContexts.length,
    }));

    await reply(hipId, config.paths.onDiscover, requestId, {
        transactionId: txn,
        patient,
        matchedBy: mobiles.length ? ['MOBILE'] : ['ABHA_ADDRESS'],
    });
    return { match: 'MATCHED', careContexts: ccs.length };
}

/** Callback: patient tapped "Link" -> send OTP, reply on-init */
async function onLinkInit({ hospital, hipId, requestId, body }) {
    const pr = body.patient || {};
    const abdmTxnId = body.transactionId;
    const refs = (Array.isArray(pr.careContexts) ? pr.careContexts : []).map((c) => String(c.referenceNumber));

    const patient = await findPatientByRef(hospital._id, pr.referenceNumber, hospital);
    const owned = patient && refs.length
        ? await AbdmCareContext.countDocuments({ hospitalId: hospital._id, patientId: patient._id, referenceNumber: { $in: refs }, status: 'CREATED' })
        : 0;
    if (!patient || owned !== refs.length) {
        await reply(hipId, config.paths.onLinkInit, requestId, { transactionId: abdmTxnId, error: ERR.NOT_FOUND });
        return { result: 'NOT_FOUND' };
    }

    const linkRef = uuidv4();
    const otp = config.sandboxFixedOtp || String(crypto.randomInt(100000, 1000000));
    await sendLinkOtp(patient.phone, otp);

    await AbdmTxn.create({
        txnId: linkRef,
        flow: 'LINK',
        hospitalId: hospital._id,
        patientId: patient._id,
        patientModel: hospital.clinicType === 'clinic' && patient.clinicId ? 'ClinicPatient' : 'User',
        otpHash: sha(linkRef, otp),
        status: 'ACTIVE',
        attempts: 0,
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        lastOtpSentAt: new Date(),
        meta: { careContexts: refs, abdmTransactionId: abdmTxnId, abhaAddress: String(pr.id || '').toLowerCase() || null, expiresAt: Date.now() + 10 * 60 * 1000 },
    });

    await reply(hipId, config.paths.onLinkInit, requestId, {
        transactionId: abdmTxnId,
        link: {
            referenceNumber: linkRef,
            authenticationType: 'DIRECT',
            meta: {
                communicationMedium: 'MOBILE',
                communicationHint: `XXXXXX${last10(patient.phone).slice(-4)}`,
                communicationExpiry: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
            },
        },
    });
    return { result: 'OTP_SENT' };
}

/** Callback: patient entered the OTP -> verify, mark LINKED, reply on-confirm */
async function onLinkConfirm({ hospital, hipId, requestId, body }) {
    const c = body.confirmation || {};
    const linkRef = String(c.linkRefNumber || '').trim();
    const otp = String(c.token || '').trim();

    if (!linkRef || !otp) {
        await reply(hipId, config.paths.onLinkConfirm, requestId, { error: ERR.BAD_OTP });
        return { result: 'BAD_OTP' };
    }

    const now = new Date();
    const txn = await AbdmTxn.findOneAndUpdate(
        {
            txnId: linkRef,
            flow: 'LINK',
            hospitalId: hospital._id,
            status: 'ACTIVE',
            attempts: { $lt: 5 },
            $and: [
                { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
                { $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
                { $or: [{ 'meta.expiresAt': { $exists: false } }, { 'meta.expiresAt': { $gt: Date.now() } }] }
            ]
        },
        {
            $set: { status: 'PROCESSING', processingStartedAt: now },
            $inc: { attempts: 1 }
        },
        { new: true }
    );

    if (!txn) {
        const existing = await AbdmTxn.findOne({ txnId: linkRef, flow: 'LINK', hospitalId: hospital._id }).lean();
        const expired = !existing || (existing.meta && existing.meta.expiresAt && Date.now() > existing.meta.expiresAt);
        await reply(hipId, config.paths.onLinkConfirm, requestId, { error: ERR.BAD_OTP });
        return { result: expired ? 'EXPIRED' : 'LOCKED' };
    }

    const a = Buffer.from(sha(linkRef, otp));
    const b = Buffer.from(String(txn.otpHash || ''));
    const ok = a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
    if (!ok) {
        const locked = txn.attempts >= (txn.maxAttempts || 5);
        await AbdmTxn.updateOne(
            { _id: txn._id },
            locked
                ? { $set: { status: 'LOCKED', lockedUntil: new Date(Date.now() + 15 * 60 * 1000), processingStartedAt: null } }
                : { $set: { status: 'ACTIVE', processingStartedAt: null } }
        );
        await reply(hipId, config.paths.onLinkConfirm, requestId, { error: ERR.BAD_OTP });
        return { result: locked ? 'LOCKED' : 'BAD_OTP' };
    }

    await AbdmTxn.updateOne({ _id: txn._id }, { $set: { status: 'VERIFIED', verifiedAt: new Date(), processingStartedAt: null } });

    const refs = txn.meta.careContexts || [];
    await AbdmCareContext.updateMany(
        { hospitalId: hospital._id, patientId: txn.patientId, referenceNumber: { $in: refs } },
        { $set: { status: 'LINKED', linkedAt: new Date(), abhaAddress: txn.meta.abhaAddress || null, error: null } }
    );
    const patient = await findPatientByIdForTenant(hospital._id, txn.patientId, hospital);
    const ccs = await AbdmCareContext.find({ hospitalId: hospital._id, referenceNumber: { $in: refs } }).select('referenceNumber display').lean();

    await reply(hipId, config.paths.onLinkConfirm, requestId, {
        patient: {
            referenceNumber: patientRef({ patientUid: patient && patient.patientUid, patientId: patient && patient.patientId, _id: txn.patientId }),
            display: patient ? patient.name : '',
            careContexts: ccs.map((x) => ({ referenceNumber: x.referenceNumber, display: x.display })),
        },
    });
    return { result: 'LINKED', careContexts: refs.length };
}

/** Callback: consent granted / revoked / expired */
async function onConsentNotify({ hospital, hipId, requestId, body }) {
    const n = body.notification || {};
    const consentId = n.consentId || (n.consentDetail && n.consentDetail.consentId);
    if (!consentId) throw new Error('Consent notification without consentId');

    await AbdmConsent.findOneAndUpdate(
        { hospitalId: hospital._id, consentId: String(consentId) },
        {
            $set: {
                status: String(n.status || 'UNKNOWN').toUpperCase(),
                patientAbhaAddress: (n.consentDetail && n.consentDetail.patient && n.consentDetail.patient.id) || null,
                detail: n.consentDetail || {},
                lastNotifiedAt: new Date(),
            },
        },
        { upsert: true }
    );

    await reply(hipId, config.paths.onConsentNotify, requestId, { acknowledgement: { status: 'OK', consentId: String(consentId) } });
    return { result: 'CONSENT_STORED', status: n.status || null };
}

/** Callback: HIU asks for data. Fidelius + FHIR push is a separate module (not built here). */
async function onHealthInfoRequest({ hipId, requestId, body }) {
    if (!config.dataPushEnabled) {
        // Be honest to the network: do not ACK a transfer we cannot complete.
        await reply(hipId, config.paths.onHealthInfoRequest, requestId, {
            hiRequest: { transactionId: body.transactionId || null },
            error: ERR.NOT_ENABLED,
        });
        return { result: 'REJECTED_DATAPUSH_DISABLED' };
    }
    // TODO (next module): validate consent, build NRCeS FHIR bundles, Fidelius-encrypt, push, notify.
    throw new Error('ABDM_DATAPUSH_ENABLED=true but the data push module is not installed');
}

/** Callback: patient deactivated their ABHA -> remove linkage, keep clinical data */
async function onAbhaDeactivate({ hospital, body }) {
    const address = String(body.abhaAddress || '').toLowerCase();
    const number = String(body.abhaNumber || '').trim();
    const or = [];
    if (address) or.push({ 'abdm.abhaAddress': address });
    if (number) or.push({ 'abdm.abhaNumber': number });
    if (!or.length) return { result: 'NO_IDENTIFIER' };

    const patients = await User.find({ hospitalId: hospital._id, $or: or }).select('_id').lean();
    const userIds = patients.map((p) => p._id);
    const clinicPatients = hospital.clinicType === 'clinic'
        ? await ClinicPatient.find({ clinicId: hospital._id, $or: or }).select('_id').lean()
        : [];
    const cpIds = clinicPatients.map((p) => p._id);
    const allIds = [...userIds, ...cpIds];
    if (!allIds.length) return { result: 'NO_PATIENT' };

    if (userIds.length) {
        await User.updateMany({ _id: { $in: userIds } }, { $set: { 'abdm.isVerified': false, 'abdm.status': 'Not Linked' } });
    }
    if (cpIds.length) {
        await ClinicPatient.updateMany({ clinicId: hospital._id, _id: { $in: cpIds } }, { $set: { 'abdm.isVerified': false, 'abdm.status': 'Not Linked' } });
    }
    await AbdmLinkToken.deleteMany({ hospitalId: hospital._id, patientId: { $in: allIds } });
    await AbdmCareContext.updateMany({ hospitalId: hospital._id, patientId: { $in: allIds } }, { $set: { status: 'CREATED', linkedAt: null, abhaAddress: null } });

    // M2 ABDM HIP cascade cleanup: revoke M2 link tokens, unlink M2 care contexts, expire active discovery sessions & revoke M2 consent artefacts
    const now = new Date();
    const m2TargetOr = [{ patientId: { $in: allIds } }];
    if (address) m2TargetOr.push({ abhaAddress: address });

    if (canRunModelWrite(HipLinkToken, 'updateMany')) {
        await HipLinkToken.updateMany(
            { hospitalId: hospital._id, $or: m2TargetOr, status: { $ne: 'REVOKED' } },
            {
                $set: {
                    status: 'REVOKED',
                    revokedAt: now,
                    tokenEncrypted: null,
                    tokenHash: null,
                    error: { code: 'ABHA_DEACTIVATED', message: 'ABHA deactivated by patient' },
                },
            }
        );
    }
    if (canRunModelWrite(HipCareContext, 'updateMany')) {
        await HipCareContext.updateMany(
            { hospitalId: hospital._id, $or: m2TargetOr },
            { $set: { linkStatus: 'CREATED', linkedAt: null, abhaAddress: null, linkMethod: null, linkTokenId: null } }
        );
    }
    if (canRunModelWrite(HipDiscoverySession, 'updateMany')) {
        await HipDiscoverySession.updateMany(
            { hospitalId: hospital._id, $or: m2TargetOr, status: { $in: ['DISCOVERED', 'INIT_SENT', 'LOCKED'] } },
            { $set: { status: 'EXPIRED', otpHash: null, otpSalt: null } }
        );
    }
    if (address && canRunModelWrite(HipConsentArtefact, 'updateMany')) {
        await HipConsentArtefact.updateMany(
            { hospitalId: hospital._id, patientAbhaAddress: address, status: 'GRANTED' },
            { $set: { status: 'REVOKED', revokedAt: now } }
        );
    }

    return { result: 'DEACTIVATED', patients: allIds.length };
}

/** Callback: result of our HIP-initiated carecontext link call */
async function onCareContextLinked({ body }) {
    const corr = body.response && body.response.requestId;
    if (!corr) return { result: 'NO_CORRELATION' };
    const ok = !body.error && (!body.acknowledgement || /success|ok/i.test(String(body.acknowledgement.status || 'ok')));
    const upd = ok
        ? { status: 'LINKED', linkedAt: new Date(), error: null }
        : { status: 'FAILED', error: String((body.error && body.error.message) || 'Link failed').slice(0, 300) };
    const r = await AbdmCareContext.updateMany({ lastRequestId: corr }, { $set: upd });
    return { result: ok ? 'LINKED' : 'FAILED', updated: r.modifiedCount };
}

// ═════════════════════════════════════════════════════════════════════════════
// OUTBOUND (call these from your clinical code)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Register an encounter/document as a care context (idempotent per source record).
 * Call after an OPD visit, prescription, lab report, discharge or bill is FINALISED.
 */
async function createCareContext({ hospitalId, patientId, hiType, sourceModel, sourceId, display, visitDate }) {
    if (!HI_TYPES.includes(hiType)) throw new Error(`Unsupported hiType: ${hiType}`);
    const prefix = { OPConsultation: 'OPD', Prescription: 'RX', DiagnosticReport: 'LAB', DischargeSummary: 'DS', ImmunizationRecord: 'IMM', WellnessRecord: 'WEL', HealthDocumentRecord: 'DOC', Invoice: 'INV' }[hiType];
    const referenceNumber = `${prefix}-${String(sourceId)}`;
    return AbdmCareContext.findOneAndUpdate(
        { hospitalId, referenceNumber },
        { $setOnInsert: { hospitalId, patientId, referenceNumber, display, hiType, sourceModel: sourceModel || null, sourceId: String(sourceId), visitDate: visitDate || new Date(), status: 'CREATED' } },
        { upsert: true, new: true }
    );
}

/** Ensure a link token exists (requesting one if needed), then link pending care contexts. */
async function requestLinking({ hospitalId, patientId }) {
    const hospital = await Hospital.findById(hospitalId).select('_id clinicType abdm').lean();
    if (!hospital || !hospital.abdm || !hospital.abdm.enabled || !hospital.abdm.hipId) {
        const e = new Error('ABDM is not enabled for this hospital'); e.status = 409; throw e;
    }
    const patient = await findPatientByIdForTenant(hospitalId, patientId, hospital);
    if (!patient || !patient.abdm || !patient.abdm.isVerified || !patient.abdm.abhaAddress) {
        const e = new Error('Patient has no verified ABHA'); e.status = 409; throw e;
    }

    const tok = await AbdmLinkToken.findOne({ hospitalId, patientId });
    let activeToken = null;
    if (tok && tok.status === 'READY') {
        try {
            activeToken = tok.getDecryptedToken ? tok.getDecryptedToken() : tok.token;
        } catch (err) {
            // Preserve existing ciphertext without overwriting when encryption config/key differs
            throw err;
        }
    }
    if (tok && tok.status === 'READY' && activeToken) {
        await linkPendingForPatient({ hospitalId, patientId });
        return { status: 'LINKING' };
    }
    if (tok && tok.status === 'PENDING') return { status: 'TOKEN_PENDING' };

    const a = patient.abdm;
    if (!a.abhaNumber || !a.abhaName || !a.abhaGender || !a.abhaYearOfBirth) {
        const e = new Error('ABHA profile incomplete (name/gender/year of birth). Re-verify the ABHA first.'); e.status = 409; throw e;
    }
    const { requestId } = await client.generateLinkToken({
        hipId: hospital.abdm.hipId,
        abhaNumber: Number(String(a.abhaNumber).replace(/\D/g, '')),
        abhaAddress: a.abhaAddress,
        name: a.abhaName,            // MUST match Aadhaar exactly, including middle name
        gender: a.abhaGender,
        yearOfBirth: Number(a.abhaYearOfBirth),
    });
    await AbdmLinkToken.findOneAndUpdate(
        { hospitalId, patientId },
        {
            $set: {
                patientModel: patient.patientModel || 'User',
                abhaAddress: a.abhaAddress,
                requestId,
                status: 'PENDING',
                error: null
            }
        },
        { upsert: true }
    );
    return { status: 'TOKEN_REQUESTED' };
}

/** Link each CREATED care context, ONE PER CALL (batched calls have been seen to lose records). */
async function linkPendingForPatient({ hospitalId, patientId }) {
    const hospital = await Hospital.findById(hospitalId).select('_id clinicType abdm').lean();
    const tok = await AbdmLinkToken.findOne({ hospitalId, patientId, status: 'READY' });
    if (!tok || !hospital || !hospital.abdm || !hospital.abdm.hipId) {
        return { linked: 0, requested: 0 };
    }
    const patient = await findPatientByIdForTenant(hospitalId, patientId, hospital);
    if (!patient || !patient.abdm || !patient.abdm.abhaAddress) {
        return { linked: 0, requested: 0 };
    }
    const ccs = await AbdmCareContext.find({ hospitalId, patientId, status: 'CREATED' }).limit(20);
    if (tok.isExpired && tok.isExpired()) {
        tok.status = 'EXPIRED';
        await tok.save();
        return { linked: 0, requested: 0 };
    }
    let bearerLinkToken = null;
    try {
        bearerLinkToken = tok.getDecryptedToken ? tok.getDecryptedToken() : tok.token;
    } catch (err) {
        throw err;
    }
    if (!bearerLinkToken) return { linked: 0, requested: 0 };

    let requested = 0;
    for (const cc of ccs) {
        try {
            const { requestId } = await client.linkCareContext({
                hipId: hospital.abdm.hipId,
                linkToken: bearerLinkToken,
                body: {
                    abhaNumber: Number(String(patient.abdm.abhaNumber).replace(/\D/g, '')),
                    abhaAddress: patient.abdm.abhaAddress,
                    patient: [{
                        referenceNumber: patientRef(patient),
                        display: patient.name,
                        careContexts: [{ referenceNumber: cc.referenceNumber, display: cc.display }],
                        hiType: cc.hiType,
                        count: 1,
                    }],
                },
            });
            cc.status = 'LINK_REQUESTED';
            cc.lastRequestId = requestId;
            cc.abhaAddress = patient.abdm.abhaAddress;
            cc.error = null;
            requested += 1;
        } catch (err) {
            cc.status = 'FAILED';
            cc.error = String(err.message).slice(0, 300);
        }
        await cc.save();
    }
    return { requested };
}

/**
 * Scan & Share inbound profile handler (`POST /api/v3/hip/patient/share`).
 * Resolves tenant patient strictly within the resolved Hospital/Clinic (`User` vs `ClinicPatient`),
 * preserves existing MRNs/patient IDs, assigns a counter token, and acknowledges via `on-share`.
 */
async function onPatientShare({ hospital, hipId, requestId, body }) {
    const AbdmScanShareQueue = require('../../models/abdmScanShareQueue.model');
    const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');
    const identityService = require('./abdm.identity.service');

    if (!hospital || !hospital._id) {
        const e = new Error('Hospital context required for Scan & Share');
        e.status = 400;
        throw e;
    }

    const existingReq = await AbdmScanShareQueue.findOne({ requestId }).lean().catch(() => null);
    if (existingReq && existingReq.acknowledgementStatus === 'SUCCESS') {
        return {
            shared: true,
            idempotent: true,
            patientId: existingReq.patientId ? String(existingReq.patientId) : null,
            patientModel: existingReq.patientModel,
            context: existingReq.context,
            tokenNumber: existingReq.tokenNumber,
        };
    }

    const p = (body && body.profile && body.profile.patient) || (body && body.patient) || {};
    const context = String((body && body.metaData && body.metaData.context) || (body && body.context) || 'OPD-COUNTER-1').trim();
    const isClinic = hospital.clinicType === 'clinic';
    const patientModel = isClinic ? 'ClinicPatient' : 'User';

    const abhaNumber = (p.abhaNumber || p.healthIdNumber) ? String(p.abhaNumber || p.healthIdNumber).trim() : null;
    const abhaAddress = p.abhaAddress ? String(p.abhaAddress).trim().toLowerCase() : (p.healthId ? String(p.healthId).trim().toLowerCase() : null);

    if (!abhaNumber && !abhaAddress) {
        await AbdmScanShareQueue.findOneAndUpdate(
            { requestId },
            {
                $set: {
                    hospitalId: hospital._id,
                    clinicType: hospital.clinicType || 'hospital',
                    hipId,
                    requestId,
                    context,
                    status: 'FAILED',
                    acknowledgementStatus: 'FAILURE',
                    identityStatus: 'PENDING_VERIFICATION',
                    identityReasons: ['Patient ABHA identifier missing in share payload'],
                    patientModel,
                    sharedProfile: { name: String(p.name || '').trim() },
                    lastError: 'Patient ABHA identifier missing in share payload',
                    receivedAt: new Date(),
                },
            },
            { upsert: true }
        ).catch(() => {});
        await client.sendPatientOnShare({
            hipId,
            body: {
                acknowledgement: { status: 'FAILURE', abhaAddress: abhaAddress || '' },
                error: { code: ERR.NOT_FOUND.code, message: 'Patient ABHA identifier missing in share payload' },
                response: { requestId },
            },
        });
        return { shared: false, reason: 'MISSING_ABHA' };
    }

    const phone = last10(p.phoneNumber || p.mobile);
    const scanNow = new Date();
    const activeMatchOr = [];
    if (abhaNumber) activeMatchOr.push({ resolvedAbhaNumber: abhaNumber });
    if (abhaAddress) activeMatchOr.push({ resolvedAbhaAddress: abhaAddress });

    if (activeMatchOr.length > 0 && context) {
        let activeSameCounter = null;
        try {
            const q = AbdmScanShareQueue.findOne(
                {
                    hospitalId: hospital._id,
                    context,
                    status: { $in: ['PENDING', 'PROCESSED', 'MANUAL_REVIEW'] },
                    expiresAt: { $gt: scanNow },
                    $or: activeMatchOr,
                },
                null,
                { sort: { receivedAt: -1 } }
            );
            activeSameCounter = q && typeof q.lean === 'function' ? await q.lean() : await q;
        } catch (_) {
            activeSameCounter = null;
        }

        if (activeSameCounter) {
            if (activeSameCounter.status === 'PROCESSED' && activeSameCounter.tokenNumber && client.isConfigured()) {
                await client.sendPatientOnShare({
                    hipId,
                    body: {
                        acknowledgement: {
                            status: 'SUCCESS',
                            abhaAddress: abhaAddress || activeSameCounter.resolvedAbhaAddress || '',
                            profile: {
                                context: activeSameCounter.context,
                                tokenNumber: activeSameCounter.tokenNumber,
                                expiry: new Date(activeSameCounter.expiresAt).toISOString(),
                            },
                        },
                        response: { requestId },
                    },
                });
            }
            return {
                shared: activeSameCounter.status === 'PROCESSED',
                idempotent: true,
                duplicateCounterScanPrevented: true,
                status: activeSameCounter.status,
                patientId: activeSameCounter.patientId ? String(activeSameCounter.patientId) : null,
                patientModel: activeSameCounter.patientModel,
                context: activeSameCounter.context,
                tokenNumber: activeSameCounter.tokenNumber || null,
            };
        }
    }

    const abdmProfile = {
        ABHANumber: abhaNumber,
        preferredAbhaAddress: abhaAddress,
        name: p.name || '',
        gender: p.gender || '',
        yearOfBirth: Number(p.yearOfBirth) || yearOf(p.dob) || null,
        dayOfBirth: p.dayOfBirth || null,
        monthOfBirth: p.monthOfBirth || null,
        fullDob: p.dob || null,
        mobile: phone || null,
        kycVerified: true,
    };

    const orClauses = [];
    if (abhaNumber) orClauses.push({ 'abdm.abhaNumber': abhaNumber });
    if (abhaAddress) orClauses.push({ 'abdm.abhaAddress': abhaAddress });

    let patient = isClinic
        ? await ClinicPatient.findOne({ clinicId: hospital._id, $or: orClauses })
        : await User.findOne({ hospitalId: hospital._id, $or: orClauses });

    let candidatePatient = null;
    let queueStatus = 'PROCESSED';
    let identityStatus = 'MATCHED';
    let identityReasons = [];
    let autoCreatedPatient = false;
    let reviewId = null;
    const now = new Date();

    const abdmPatch = {
        abhaNumber: abhaNumber || (patient?.abdm?.abhaNumber || null),
        abhaAddress: abhaAddress || (patient?.abdm?.abhaAddress || null),
        abhaName: p.name || patient?.abdm?.abhaName || patient?.name || null,
        abhaGender: g1(p.gender) || patient?.abdm?.abhaGender || null,
        abhaYearOfBirth: Number(p.yearOfBirth) || yearOf(p.dob) || patient?.abdm?.abhaYearOfBirth || null,
        fullDob: identityService.parseFullIsoDate(p.dob) || patient?.abdm?.fullDob || null,
        abhaMobile: phone || patient?.abdm?.abhaMobile || null,
        kycVerified: true,
        isVerified: true,
        verifiedAt: patient?.abdm?.verifiedAt || now,
        linkedAt: patient?.abdm?.linkedAt || now,
        lastSyncedAt: now,
        status: 'Verified',
        identityStatus: 'MATCHED',
        verifiedMethod: 'SCAN_SHARE_CALLBACK',
    };

    if (patient) {
        const idCheck = identityService.verifyIdentityMatch({ patient, abdmProfile, isEnrolmentNew: false });
        identityStatus = idCheck.decision;
        identityReasons = idCheck.reasons || [];
        if (idCheck.allowAutoLink) {
            abdmPatch.identityStatus = 'MATCHED';
            abdmPatch.matchScore = idCheck.fieldComparisons.score;
            patient.abdm = { ...(patient.abdm || {}), ...abdmPatch };
            await patient.save();
        } else {
            queueStatus = 'MANUAL_REVIEW';
            candidatePatient = patient;
            patient = null;
        }
    } else {
        // Search by phone within the same tenant to prevent duplicate patients OR wrong-person auto-link
        const phoneMatch = phone
            ? (isClinic
                ? await ClinicPatient.findOne({ clinicId: hospital._id, phone })
                : await User.findOne({ hospitalId: hospital._id, phone, role: 'patient' }))
            : null;

        if (phoneMatch) {
            const hasDifferentNumber = Boolean(phoneMatch.abdm?.abhaNumber && abhaNumber && phoneMatch.abdm.abhaNumber !== abhaNumber);
            const hasDifferentAddressOnly = Boolean(!abhaNumber && phoneMatch.abdm?.abhaAddress && abhaAddress && phoneMatch.abdm.abhaAddress !== abhaAddress);
            const hasDifferentAbha = hasDifferentNumber || hasDifferentAddressOnly;
            const idCheck = identityService.verifyIdentityMatch({ patient: phoneMatch, abdmProfile, isEnrolmentNew: false });

            // Never auto-link solely on an unverified mobile match; require explicit reception desk confirmation
            queueStatus = 'MANUAL_REVIEW';
            candidatePatient = phoneMatch;
            identityStatus = hasDifferentAbha ? 'MISMATCH' : (idCheck.decision === 'MISMATCH' ? 'MISMATCH' : 'MANUAL_REVIEW');
            identityReasons = hasDifferentAbha
                ? ['Existing patient with this mobile number already has a different ABHA linked.']
                : [...(idCheck.reasons || []), 'Phone-only match found on unverified record; staff confirmation required before linking ABHA.'];
        } else {
            // Safe auto-registration via tenant-scoped workflow when no demographic/ABHA collision exists
            const safeGender = g1(p.gender) === 'F' ? 'Female' : (g1(p.gender) === 'M' ? 'Male' : 'Other');
            const parsedDob = identityService.parseFullIsoDate(p.dob);
            const safeAge = (Number(p.yearOfBirth) || yearOf(p.dob))
                ? Math.max(1, new Date().getFullYear() - (Number(p.yearOfBirth) || yearOf(p.dob)))
                : undefined;
            const syntheticWalkInPhone = () => `9${crypto.randomInt(100000000, 999999999)}`;
            if (isClinic) {
                const uid = `SNS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
                patient = await ClinicPatient.create({
                    clinicId: hospital._id,
                    patientUid: uid,
                    name: String(p.name || 'ABDM Walk-In Patient').trim(),
                    phone: phone || syntheticWalkInPhone(),
                    age: safeAge || 18,
                    dob: parsedDob ? new Date(parsedDob) : null,
                    gender: safeGender,
                    abdm: abdmPatch,
                });
            } else {
                let mrn = `SNS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
                try {
                    const recRouter = require('../../routes/reception.routes');
                    if (recRouter && typeof recRouter.generateSmartMRN === 'function') {
                        mrn = await recRouter.generateSmartMRN(hospital._id, hospital, User);
                    }
                } catch (_) {}
                patient = await User.create({
                    hospitalId: hospital._id,
                    role: 'patient',
                    patientId: mrn,
                    mrn,
                    name: String(p.name || 'ABDM Walk-In Patient').trim(),
                    phone: phone || syntheticWalkInPhone(),
                    age: safeAge,
                    dob: parsedDob || undefined,
                    gender: safeGender,
                    abdm: abdmPatch,
                });
            }
            autoCreatedPatient = true;
            identityStatus = 'MATCHED';
        }
    }

    if (queueStatus === 'MANUAL_REVIEW' && candidatePatient) {
        const auditDoc = await AbdmReviewAudit.create({
            hospitalId: hospital._id,
            clinicType: hospital.clinicType || 'hospital',
            patientId: candidatePatient._id,
            patientModel,
            txnId: requestId,
            flow: 'SCAN_SHARE',
            maskedAbhaNumber: identityService.maskAbhaNumber(abhaNumber || ''),
            maskedAbhaAddress: identityService.maskAbhaAddress(abhaAddress || ''),
            candidateAbhaHash: identityService.hashAbhaIdentity(abhaNumber, abhaAddress),
            decision: identityStatus,
            reasons: identityReasons,
            patientSnapshot: {
                name: candidatePatient.name || '',
                gender: identityService.normalizeGender(candidatePatient.gender),
                maskedPhone: identityService.maskMobile(candidatePatient.phone),
            },
            abdmSnapshot: {
                name: abdmProfile.name || '',
                gender: identityService.normalizeGender(abdmProfile.gender),
                dob: abdmPatch.fullDob || '',
                yearOfBirth: abdmPatch.abhaYearOfBirth || null,
                maskedPhone: identityService.maskMobile(phone),
                kycVerified: true,
            },
            pendingCandidateAbha: abdmPatch,
            reviewStatus: 'PENDING_REVIEW',
        }).catch(() => null);
        reviewId = auditDoc ? auditDoc._id : null;
    }

    let tokenNumber = null;
    if (queueStatus === 'PROCESSED') {
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        try {
            const issuedToday = typeof AbdmScanShareQueue.countDocuments === 'function'
                ? await AbdmScanShareQueue.countDocuments({
                    hospitalId: hospital._id,
                    tokenNumber: { $ne: null },
                    receivedAt: { $gte: dayStart },
                })
                : 0;
            tokenNumber = String(101 + Number(issuedToday || 0));
        } catch (_) {
            tokenNumber = String(crypto.randomInt(100, 999));
        }
    }
    const expiresAtDate = new Date(Date.now() + 30 * 60 * 1000);

    let onShareErrorMsg = null;
    let ackStatus = 'PENDING';
    if (queueStatus === 'PROCESSED') {
        try {
            await client.sendPatientOnShare({
                hipId,
                body: {
                    acknowledgement: {
                        status: 'SUCCESS',
                        abhaAddress: abhaAddress || '',
                        profile: { context, tokenNumber, expiry: expiresAtDate.toISOString() },
                    },
                    response: { requestId },
                },
            });
            ackStatus = 'SUCCESS';
        } catch (cbErr) {
            queueStatus = 'FAILED';
            ackStatus = 'FAILURE';
            onShareErrorMsg = cbErr.message || 'on-share callback failed';
        }
    }

    await AbdmScanShareQueue.findOneAndUpdate(
        { requestId },
        {
            $set: {
                hospitalId: hospital._id,
                clinicType: hospital.clinicType || 'hospital',
                hipId,
                requestId,
                context,
                tokenNumber,
                expiresAt: expiresAtDate,
                status: queueStatus,
                acknowledgementStatus: ackStatus,
                lastError: onShareErrorMsg,
                identityStatus,
                identityReasons,
                patientId: patient ? patient._id : null,
                patientModel,
                candidatePatientId: candidatePatient ? candidatePatient._id : null,
                patientMrn: patient ? (patient.patientUid || patient.patientId || patient.mrn || '') : '',
                autoCreatedPatient,
                sharedProfile: {
                    name: String(p.name || '').trim(),
                    maskedAbhaNumber: identityService.maskAbhaNumber(abhaNumber || ''),
                    maskedAbhaAddress: identityService.maskAbhaAddress(abhaAddress || ''),
                    gender: g1(p.gender) || '',
                    yearOfBirth: abdmPatch.abhaYearOfBirth,
                    dob: abdmPatch.fullDob || '',
                    maskedPhone: identityService.maskMobile(phone),
                },
                resolvedAbhaNumber: abhaNumber,
                resolvedAbhaAddress: abhaAddress,
                resolvedPhone: phone || null,
                reviewId,
                receivedAt: now,
            },
        },
        { upsert: true }
    );

    if (onShareErrorMsg) {
        return {
            shared: false,
            status: 'FAILED',
            error: onShareErrorMsg,
            identityStatus,
            patientId: patient ? String(patient._id) : null,
            candidatePatientId: candidatePatient ? String(candidatePatient._id) : null,
            patientModel,
            context,
            tokenNumber,
        };
    }

    return {
        shared: queueStatus === 'PROCESSED',
        status: queueStatus,
        identityStatus,
        patientId: patient ? String(patient._id) : null,
        candidatePatientId: candidatePatient ? String(candidatePatient._id) : null,
        patientModel,
        context,
        tokenNumber,
    };
}

module.exports = {
    // inbound
    onLinkToken, onDiscover, onLinkInit, onLinkConfirm, onConsentNotify,
    onHealthInfoRequest, onAbhaDeactivate, onCareContextLinked, onPatientShare,
    // outbound
    createCareContext, requestLinking, linkPendingForPatient,
    setSmsSender,
    HI_TYPES,
};
