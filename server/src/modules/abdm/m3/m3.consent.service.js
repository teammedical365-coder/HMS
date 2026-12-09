'use strict';
/**
 * m3.consent.service.js — ABDM HIE-CM v3 Milestone 3 (M3-D) Consent Request & Artefact Orchestration.
 *
 * Responsibilities:
 * - Tenant-scoped patient ownership & hospital/clinic model verification (User vs ClinicPatient).
 * - Persist-first local AbdmM3ConsentRequest creation with unique REQUEST-ID before Gateway /consent/v3/request/init.
 * - Gateway timeout/failure safety preserving requestId correlation & sanitized audit history.
 * - Tenant-scoped consent status sync (POST /consent/v3/request/status) & consent detail/timeline lookup.
 * - Tenant/HIU-scoped consent artefact fetch (POST /consent/v3/fetch) without fabricating signature checks.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Hospital = require('../../../models/hospital.model');
const User = require('../../../models/user.model');
const ClinicPatient = require('../../../models/clinicPatient.model');
const AbdmM3ConsentRequest = require('../../../models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../../../models/abdmM3ConsentArtefact.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const abdmConfig = require('../abdm.config');
const m3Validation = require('./m3.validation');
const m3Gateway = require('./m3.gateway.service');

const STAFF_ROLES = new Set([
    'hospitaladmin', 'hospital admin', 'superadmin', 'centraladmin', 'admin',
    'doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor',
    'reception', 'receptionist', 'nurse', 'staff nurse', 'head nurse',
    'accountant', 'pharmacist', 'lab', 'lab admin', 'lab manager',
    'lab technician', 'pathologist', 'phlebotomist', 'cashier', 'billing',
    'ot manager', 'doctor assistant',
]);

function createOrchestrationError(message, { status = 400, code = 'M3_CONSENT_ERROR', details = null } = {}) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    if (details) err.details = details;
    return err;
}

function maskAbhaAddress(raw) {
    const s = String(raw || '').trim();
    if (!s || !s.includes('@')) return '';
    const [local, domain] = s.split('@');
    if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
    return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

function safeRecordAudit(payload) {
    return AbdmM3AuditEvent.recordEvent(payload).catch(() => null);
}

function sanitizeGatewayError(err, fallbackMsg) {
    if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
        return {
            status: 503,
            code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
            message: err.message || 'Outbound ABDM HTTP requests are blocked by local safety guard',
            isOutboundBlocked: true,
            isTimeout: false,
        };
    }
    const rawCode = (err && (err.code || err.abdmCode)) || '';
    const status = (err && Number.isInteger(err.status)) ? err.status : 502;
    const isTimeout = ['ETIMEDOUT', 'ECONNABORTED', 'ESOCKETTIMEDOUT'].includes(String(rawCode).toUpperCase()) || status === 504;
    return {
        status: isTimeout ? 504 : status,
        code: String(rawCode || (isTimeout ? 'GATEWAY_TIMEOUT' : 'GATEWAY_CALL_FAILED')).slice(0, 64),
        message: AbdmM3AuditEvent.sanitizeAuditString((err && err.message) || fallbackMsg, 260) || fallbackMsg,
        isOutboundBlocked: false,
        isTimeout,
    };
}

function isHospitalPatientDoc(doc) {
    if (!doc) return false;
    if (typeof doc.role === 'string') {
        const lower = doc.role.toLowerCase().trim();
        if (lower === 'patient') return true;
        if (STAFF_ROLES.has(lower)) return false;
    }
    return Boolean(doc.patientId || doc.uhid || String(doc.role || '').toLowerCase() === 'patient');
}

/**
 * Resolve active hospital/clinic tenant, verify facility HIU registration, and resolve patient/model strictly inside tenant.
 */
async function resolveTenantPatientForConsent({ hospitalId, patientId, requestedPatientModel = null }) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createOrchestrationError('Valid hospital or clinic ID is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    if (!patientId || !mongoose.Types.ObjectId.isValid(String(patientId))) {
        throw createOrchestrationError('Valid patientId is required for HIU consent initiation', { status: 400, code: 'INVALID_PATIENT_ID' });
    }

    const hospital = await Hospital.findOne({ _id: hospitalId, isActive: { $ne: false } })
        .select('_id name clinicType abdm')
        .lean();
    if (!hospital) {
        throw createOrchestrationError('Hospital or clinic not found or inactive', { status: 404, code: 'HOSPITAL_NOT_FOUND' });
    }

    let hiuId;
    try {
        hiuId = m3Gateway.resolveFacilityHiuId(hospital);
    } catch (hiuErr) {
        throw createOrchestrationError(hiuErr.message || 'Facility HIU ID is not configured', {
            status: 400,
            code: 'MISSING_HIU_ID',
        });
    }

    let patient = null;
    let resolvedModel = null;
    if (hospital.clinicType === 'clinic') {
        const clinicPat = await ClinicPatient.findOne({
            _id: patientId,
            clinicId: hospital._id,
            isActive: { $ne: false },
        }).select('_id name clinicId abdm').lean();
        if (clinicPat) {
            patient = clinicPat;
            resolvedModel = 'ClinicPatient';
        } else {
            const legacyUser = await User.findOne({
                _id: patientId,
                hospitalId: hospital._id,
                isActive: { $ne: false },
            }).select('_id name hospitalId role patientId uhid abdm').lean();
            if (legacyUser && isHospitalPatientDoc(legacyUser)) {
                patient = legacyUser;
                resolvedModel = 'User';
            }
        }
    } else {
        const hospitalUser = await User.findOne({
            _id: patientId,
            hospitalId: hospital._id,
            isActive: { $ne: false },
        }).select('_id name hospitalId role patientId uhid abdm').lean();
        if (hospitalUser && isHospitalPatientDoc(hospitalUser)) {
            patient = hospitalUser;
            resolvedModel = 'User';
        }
    }

    if (!patient || !resolvedModel) {
        throw createOrchestrationError('Patient record not found inside authenticated hospital or clinic tenant', {
            status: 404,
            code: 'PATIENT_NOT_FOUND_IN_TENANT',
        });
    }

    if (requestedPatientModel && String(requestedPatientModel).trim() !== resolvedModel) {
        throw createOrchestrationError(
            `patientModel '${requestedPatientModel}' does not match tenant patient type '${resolvedModel}'`,
            { status: 400, code: 'PATIENT_MODEL_MISMATCH' }
        );
    }

    return {
        hospital,
        clinicType: hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
        hiuId,
        patient,
        patientModel: resolvedModel,
    };
}

function sanitizeConsentRequestForResponse(doc) {
    const json = typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
    const maskedAbha = maskAbhaAddress(json.patientAbhaAddress);
    return {
        ...json,
        patientAbhaAddress: maskedAbha,
        patientAbhaAddressMasked: maskedAbha,
    };
}

/**
 * M3-D Step 1: Validate, persist-first with unique REQUEST-ID, and initiate HIU Consent Request via Gateway.
 */
async function createConsentRequest({
    hospitalId,
    actorUserId = null,
    actorRole = '',
    payload = {},
} = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createOrchestrationError('Request payload must be an object', { status: 400, code: 'INVALID_PAYLOAD' });
    }

    const ctx = await resolveTenantPatientForConsent({
        hospitalId,
        patientId: payload.patientId,
        requestedPatientModel: payload.patientModel || null,
    });

    const linkedAbha = ctx.patient.abdm && ctx.patient.abdm.abhaAddress
        ? String(ctx.patient.abdm.abhaAddress).trim().toLowerCase()
        : '';
    const suppliedAbha = payload.patientAbhaAddress
        ? String(payload.patientAbhaAddress).trim().toLowerCase()
        : '';

    if (linkedAbha && suppliedAbha && linkedAbha !== suppliedAbha) {
        throw createOrchestrationError('Supplied ABHA address does not match patient linked ABHA address', {
            status: 409,
            code: 'PATIENT_ABHA_MISMATCH',
        });
    }

    const effectiveAbha = suppliedAbha || linkedAbha;
    const validationInput = {
        ...payload,
        patientId: String(ctx.patient._id),
        patientModel: ctx.patientModel,
        patientAbhaAddress: effectiveAbha,
    };
    const check = m3Validation.validateConsentRequestInput(validationInput, {
        env: abdmConfig.env,
        allowInvoice: Boolean(payload.allowInvoice),
        requirePractitionerReg: true,
    });
    if (!check.ok) {
        throw createOrchestrationError(check.errors.join('; '), {
            status: 400,
            code: 'INVALID_CONSENT_REQUEST_INPUT',
        });
    }

    const v = check.value;
    const correlationRequestId = crypto.randomUUID();
    const consentDoc = new AbdmM3ConsentRequest({
        hospitalId: ctx.hospital._id,
        clinicType: ctx.clinicType,
        patientId: ctx.patient._id,
        patientModel: ctx.patientModel,
        patientAbhaAddress: v.patientAbhaAddress,
        hiuId: ctx.hiuId,
        hipId: v.hipId || null,
        requestId: correlationRequestId,
        status: 'INITIATED',
        requestedByUserId: actorUserId || null,
        requester: v.requester,
        purpose: v.purpose,
        hiTypes: v.hiTypes,
        permission: v.permission,
    });

    // Persist local record BEFORE calling ABDM Gateway so async callback / timeout correlation is never lost
    await consentDoc.save();

    try {
        const gwRes = await m3Gateway.initConsentRequest({
            hiuId: ctx.hiuId,
            correlationId: correlationRequestId,
            consent: {
                purpose: v.purpose,
                patient: { id: v.patientAbhaAddress },
                hiu: { id: ctx.hiuId },
                requester: v.requester,
                hiTypes: v.hiTypes,
                permission: {
                    accessMode: v.permission.accessMode,
                    dateRange: {
                        from: v.permission.dateRange.from.toISOString(),
                        to: v.permission.dateRange.to.toISOString(),
                    },
                    dataEraseAt: v.permission.dataEraseAt.toISOString(),
                    frequency: v.permission.frequency,
                },
            },
        });

        await safeRecordAudit({
            hospitalId: ctx.hospital._id,
            actorUserId,
            actorRole,
            patientId: ctx.patient._id,
            patientModel: ctx.patientModel,
            action: 'CONSENT_REQUEST_INITIATED',
            outcome: 'SUCCESS',
            reason: 'HIU consent request submitted to ABDM Gateway awaiting on-init',
            metadata: {
                requestId: correlationRequestId,
                purposeCode: v.purpose.code,
                hiTypeCount: v.hiTypes.length,
                accessMode: v.permission.accessMode,
                gatewayStatus: gwRes.status,
            },
        });

        return {
            consentRequest: sanitizeConsentRequestForResponse(consentDoc),
            requestId: correlationRequestId,
            gatewayStatus: gwRes.status,
        };
    } catch (gwErr) {
        const cleanErr = sanitizeGatewayError(gwErr, 'Failed to submit consent request to ABDM Gateway');
        consentDoc.errorCode = cleanErr.code;
        consentDoc.errorMessage = cleanErr.message;
        // Preserve INITIATED on outbound guard or timeout so correlation remains intact for recovery/callback
        if (!cleanErr.isOutboundBlocked && !cleanErr.isTimeout) {
            consentDoc.status = 'FAILED';
        }
        await consentDoc.save().catch(() => {});

        await safeRecordAudit({
            hospitalId: ctx.hospital._id,
            actorUserId,
            actorRole,
            patientId: ctx.patient._id,
            patientModel: ctx.patientModel,
            action: 'CONSENT_REQUEST_INIT_FAILED',
            outcome: 'FAILURE',
            reason: cleanErr.message,
            metadata: {
                requestId: correlationRequestId,
                errorCode: cleanErr.code,
                preservedStatus: consentDoc.status,
            },
        });

        throw createOrchestrationError(cleanErr.message, {
            status: cleanErr.status,
            code: cleanErr.code,
            details: {
                consentRequestId: consentDoc._id ? String(consentDoc._id) : null,
                requestId: correlationRequestId,
                preservedStatus: consentDoc.status,
            },
        });
    }
}

/**
 * M3-D Step 2: Synchronize Consent Request status with ABDM Gateway (POST /consent/v3/request/status).
 */
async function syncConsentRequestStatus({
    hospitalId,
    consentRequestIdOrId,
    actorUserId = null,
    actorRole = '',
    patientIdFilter = null,
} = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createOrchestrationError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const key = String(consentRequestIdOrId || '').trim();
    if (!key) {
        throw createOrchestrationError('consentRequestId is required', { status: 400, code: 'MISSING_CONSENT_REQUEST_ID' });
    }

    const queryOr = [{ consentRequestId: key }, { requestId: key }];
    if (mongoose.Types.ObjectId.isValid(key)) {
        queryOr.push({ _id: new mongoose.Types.ObjectId(key) });
    }
    const filter = { hospitalId, $or: queryOr };
    if (patientIdFilter) filter.patientId = patientIdFilter;
    const reqDoc = await AbdmM3ConsentRequest.findOne(filter);
    if (!reqDoc) {
        throw createOrchestrationError('Consent request not found in authenticated tenant', {
            status: 404,
            code: 'CONSENT_REQUEST_NOT_FOUND',
        });
    }
    if (!reqDoc.consentRequestId) {
        throw createOrchestrationError(
            'Gateway consentRequestId is not assigned yet (awaiting on-init callback)',
            { status: 409, code: 'GATEWAY_CONSENT_REQUEST_ID_PENDING' }
        );
    }

    const correlationId = crypto.randomUUID();
    try {
        const gwRes = await m3Gateway.checkConsentRequestStatus({
            hiuId: reqDoc.hiuId,
            consentRequestId: reqDoc.consentRequestId,
            correlationId,
        });
        reqDoc.lastStatusSyncedAt = new Date();
        reqDoc.errorCode = null;
        reqDoc.errorMessage = null;
        await reqDoc.save();

        await safeRecordAudit({
            hospitalId: reqDoc.hospitalId,
            actorUserId,
            actorRole,
            patientId: reqDoc.patientId || null,
            patientModel: reqDoc.patientModel || 'User',
            action: 'CONSENT_STATUS_SYNC_REQUESTED',
            consentRequestId: reqDoc.consentRequestId,
            outcome: 'SUCCESS',
            reason: 'Triggered Gateway consent request status synchronization',
            metadata: { correlationId, currentStatus: reqDoc.status, gatewayStatus: gwRes.status },
        });

        return {
            consentRequest: sanitizeConsentRequestForResponse(reqDoc),
            syncRequestId: correlationId,
            gatewayStatus: gwRes.status,
        };
    } catch (gwErr) {
        const cleanErr = sanitizeGatewayError(gwErr, 'Consent status synchronization failed');
        await safeRecordAudit({
            hospitalId: reqDoc.hospitalId,
            actorUserId,
            actorRole,
            patientId: reqDoc.patientId || null,
            patientModel: reqDoc.patientModel || 'User',
            action: 'CONSENT_STATUS_SYNC_FAILED',
            consentRequestId: reqDoc.consentRequestId,
            outcome: 'FAILURE',
            reason: cleanErr.message,
            metadata: { correlationId, errorCode: cleanErr.code },
        });
        throw createOrchestrationError(cleanErr.message, { status: cleanErr.status, code: cleanErr.code });
    }
}

/**
 * M3-D Step 4: Trigger Gateway consent/v3/fetch for an active, GRANTED, non-revoked/unexpired Consent Artefact.
 */
async function fetchConsentArtefactDetail({
    hospitalId,
    consentId,
    actorUserId = null,
    actorRole = '',
    patientIdFilter = null,
} = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createOrchestrationError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const cleanConsentId = String(consentId || '').trim();
    if (!cleanConsentId) {
        throw createOrchestrationError('consentId is required', { status: 400, code: 'MISSING_CONSENT_ID' });
    }

    const hospital = await Hospital.findOne({ _id: hospitalId, isActive: { $ne: false } })
        .select('_id name clinicType abdm')
        .lean();
    if (!hospital) {
        throw createOrchestrationError('Hospital or clinic not found', { status: 404, code: 'HOSPITAL_NOT_FOUND' });
    }
    const facilityHiuId = m3Gateway.resolveFacilityHiuId(hospital);

    const artFilter = { hospitalId, consentId: cleanConsentId };
    if (patientIdFilter) artFilter.patientId = patientIdFilter;
    const artefact = await AbdmM3ConsentArtefact.findOne(artFilter);
    if (!artefact) {
        throw createOrchestrationError('Consent artefact not found in authenticated tenant', {
            status: 404,
            code: 'CONSENT_ARTEFACT_NOT_FOUND',
        });
    }

    const artefactHiuId = String((artefact.hiu && artefact.hiu.id) || '').trim();
    if (artefactHiuId && artefactHiuId.toLowerCase() !== facilityHiuId.toLowerCase()) {
        throw createOrchestrationError('Consent artefact HIU ID mismatch for facility', {
            status: 403,
            code: 'HIU_ID_TENANT_MISMATCH',
        });
    }

    const now = new Date();
    if (artefact.status !== 'GRANTED' || artefact.revokedAt || !artefact.isUsableAt(now)) {
        throw createOrchestrationError(
            `Consent artefact cannot be fetched (status: ${artefact.revokedAt ? 'REVOKED' : artefact.status})`,
            { status: 403, code: 'CONSENT_NOT_ACTIVE' }
        );
    }

    const fetchRequestId = crypto.randomUUID();
    artefact.fetchRequestId = fetchRequestId;
    await artefact.save();

    try {
        const gwRes = await m3Gateway.fetchConsentArtefact({
            hiuId: facilityHiuId,
            consentId: cleanConsentId,
            correlationId: fetchRequestId,
        });

        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'CONSENT_ARTEFACT_FETCH_REQUESTED',
            consentRequestId: artefact.consentRequestId || null,
            consentId: artefact.consentId,
            outcome: 'SUCCESS',
            reason: 'Triggered Gateway consent artefact fetch awaiting on-fetch callback',
            metadata: { fetchRequestId, gatewayStatus: gwRes.status },
        });

        return {
            artefact: typeof artefact.toJSON === 'function' ? artefact.toJSON() : artefact,
            fetchRequestId,
            gatewayStatus: gwRes.status,
        };
    } catch (gwErr) {
        const cleanErr = sanitizeGatewayError(gwErr, 'Consent artefact fetch failed at ABDM Gateway');
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'CONSENT_ARTEFACT_FETCH_FAILED',
            consentRequestId: artefact.consentRequestId || null,
            consentId: artefact.consentId,
            outcome: 'FAILURE',
            reason: cleanErr.message,
            metadata: { fetchRequestId, errorCode: cleanErr.code },
        });
        throw createOrchestrationError(cleanErr.message, {
            status: cleanErr.status,
            code: cleanErr.code,
            details: { fetchRequestId, consentId: artefact.consentId },
        });
    }
}

/**
 * Tenant-scoped and patient-ownership-safe detail view (consent request, redacted artefacts, lifecycle audit timeline).
 */
async function getConsentRequestDetail({ hospitalId, consentRequestIdOrId, patientIdFilter = null } = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createOrchestrationError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const key = String(consentRequestIdOrId || '').trim();
    if (!key) {
        throw createOrchestrationError('consentRequestId is required', { status: 400, code: 'MISSING_CONSENT_REQUEST_ID' });
    }

    const queryOr = [{ consentRequestId: key }, { requestId: key }];
    if (mongoose.Types.ObjectId.isValid(key)) {
        queryOr.push({ _id: new mongoose.Types.ObjectId(key) });
    }
    const filter = { hospitalId, $or: queryOr };
    if (patientIdFilter) filter.patientId = patientIdFilter;

    const reqDoc = await AbdmM3ConsentRequest.findOne(filter);
    if (!reqDoc) {
        throw createOrchestrationError('Consent request not found', { status: 404, code: 'CONSENT_REQUEST_NOT_FOUND' });
    }

    const artMatch = { hospitalId };
    const artOr = [{ consentRequestRef: reqDoc._id }];
    if (reqDoc.consentRequestId) artOr.push({ consentRequestId: reqDoc.consentRequestId });
    if (Array.isArray(reqDoc.artefactIds) && reqDoc.artefactIds.length > 0) {
        artOr.push({ consentId: { $in: reqDoc.artefactIds } });
    }
    artMatch.$or = artOr;
    if (patientIdFilter) artMatch.patientId = patientIdFilter;

    const artefacts = await AbdmM3ConsentArtefact.find(artMatch).sort({ createdAt: -1 });

    const auditOr = [];
    if (reqDoc.consentRequestId) auditOr.push({ consentRequestId: reqDoc.consentRequestId });
    if (Array.isArray(reqDoc.artefactIds) && reqDoc.artefactIds.length > 0) {
        auditOr.push({ consentId: { $in: reqDoc.artefactIds } });
    }
    if (reqDoc.requestId) auditOr.push({ 'metadata.requestId': reqDoc.requestId });

    const auditQuery = { hospitalId, $or: auditOr };
    if (patientIdFilter) auditQuery.patientId = patientIdFilter;
    const timeline = auditOr.length > 0
        ? await AbdmM3AuditEvent.find(auditQuery).sort({ occurredAt: 1 }).limit(50).lean()
        : [];

    return {
        consentRequest: sanitizeConsentRequestForResponse(reqDoc),
        artefacts: artefacts.map((a) => {
            const j = typeof a.toJSON === 'function' ? a.toJSON() : { ...a };
            j.patientAbhaAddress = maskAbhaAddress(j.patientAbhaAddress);
            return j;
        }),
        timeline,
    };
}

module.exports = {
    maskAbhaAddress,
    resolveTenantPatientForConsent,
    sanitizeConsentRequestForResponse,
    createConsentRequest,
    syncConsentRequestStatus,
    fetchConsentArtefactDetail,
    getConsentRequestDetail,
};
