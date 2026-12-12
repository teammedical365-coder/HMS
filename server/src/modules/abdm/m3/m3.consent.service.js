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
const AbdmM3HealthInfoRequest = require('../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../../../models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../../../models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const AbdmWorkerLock = require('../../../models/abdmWorkerLock.model');
const abdmConfig = require('../abdm.config');
const abdmRedisStore = require('../abdm.redisStore');
const m3Config = require('./m3.config');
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

function sameHiTypesSet(a = [], b = []) {
    const sa = new Set(Array.isArray(a) ? a : []);
    const sb = new Set(Array.isArray(b) ? b : []);
    if (sa.size !== sb.size) return false;
    for (const item of sa) {
        if (!sb.has(item)) return false;
    }
    return true;
}

function samePermissionScope(a, b) {
    if (!a || !b) return false;
    const normIso = (v) => {
        if (!v) return null;
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d.getTime();
    };
    if (String(a.accessMode || 'VIEW').toUpperCase() !== String(b.accessMode || 'VIEW').toUpperCase()) return false;
    if (normIso(a.dateRange && a.dateRange.from) !== normIso(b.dateRange && b.dateRange.from)) return false;
    if (normIso(a.dateRange && a.dateRange.to) !== normIso(b.dateRange && b.dateRange.to)) return false;
    if (normIso(a.dataEraseAt) !== normIso(b.dataEraseAt)) return false;
    const fa = a.frequency || {};
    const fb = b.frequency || {};
    if (String(fa.unit || 'HOUR').toUpperCase() !== String(fb.unit || 'HOUR').toUpperCase()) return false;
    if (Number(fa.value ?? 1) !== Number(fb.value ?? 1)) return false;
    if (Number(fa.repeats ?? 0) !== Number(fb.repeats ?? 0)) return false;
    return true;
}

function sanitizeConsentRequestForResponse(doc) {
    const json = typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
    const maskedAbha = maskAbhaAddress(json.patientAbhaAddress);
    const firstPrev = Array.isArray(json.previousVersions) && json.previousVersions.length > 0 ? json.previousVersions[0] : null;
    const requestedHiTypes = Array.isArray(json.requestedHiTypes) && json.requestedHiTypes.length > 0
        ? json.requestedHiTypes
        : (firstPrev && Array.isArray(firstPrev.hiTypes) && firstPrev.hiTypes.length > 0 ? firstPrev.hiTypes : (json.hiTypes || []));
    const requestedPermission = json.requestedPermission || (firstPrev && firstPrev.permission) || json.permission || null;
    const hasGrantOrArtefacts = Boolean(
        json.grantedAt ||
        json.status === 'GRANTED' ||
        (Array.isArray(json.artefactIds) && json.artefactIds.length > 0) ||
        (Number(json.version) || 1) > 1
    );
    const grantedHiTypes = hasGrantOrArtefacts ? (json.hiTypes || []) : [];
    const grantedPermission = hasGrantOrArtefacts ? (json.permission || null) : null;
    const scopeEdited = Boolean(
        (Number(json.version) || 1) > 1 ||
        (Array.isArray(json.previousVersions) && json.previousVersions.length > 0) ||
        (hasGrantOrArtefacts && (!sameHiTypesSet(requestedHiTypes, grantedHiTypes) || !samePermissionScope(requestedPermission, grantedPermission)))
    );

    return {
        ...json,
        patientAbhaAddress: maskedAbha,
        patientAbhaAddressMasked: maskedAbha,
        requestedHiTypes,
        requestedPermission,
        grantedHiTypes,
        grantedPermission,
        scopeEdited,
        callbackSummary: {
            onInitReceived: Boolean(json.consentRequestId),
            notifyReceived: Boolean(
                json.grantedAt ||
                json.deniedAt ||
                json.revokedAt ||
                json.expiredAt ||
                (Array.isArray(json.artefactIds) && json.artefactIds.length > 0)
            ),
            lastGatewayCallbackAt: json.lastGatewayCallbackAt || null,
            lastGatewayTimestamp: json.lastGatewayTimestamp || null,
            lastStatusSyncedAt: json.lastStatusSyncedAt || null,
        },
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
    if (!m3Config.isM3Enabled()) {
        throw createOrchestrationError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', { status: 503, code: 'ABDM_M3_DISABLED' });
    }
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
        requestedHiTypes: v.hiTypes,
        permission: v.permission,
        requestedPermission: v.permission,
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
    if (!m3Config.isM3Enabled()) {
        throw createOrchestrationError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', { status: 503, code: 'ABDM_M3_DISABLED' });
    }
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createOrchestrationError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const key = String(consentRequestIdOrId || '').trim();
    if (!key) {
        throw createOrchestrationError('consentRequestId is required', { status: 400, code: 'MISSING_CONSENT_REQUEST_ID' });
    }

    await reconcileExpiredConsents({ hospitalId, now: new Date() }).catch(() => null);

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
    if (!m3Config.isM3Enabled()) {
        throw createOrchestrationError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', { status: 503, code: 'ABDM_M3_DISABLED' });
    }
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

    await reconcileExpiredConsents({ hospitalId, now: new Date() }).catch(() => null);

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

    let hiRequests = [];
    if (hasLiveOrMockedModelMethod(AbdmM3HealthInfoRequest, 'find')) {
        const hiOr = [];
        if (Array.isArray(reqDoc.artefactIds) && reqDoc.artefactIds.length > 0) {
            hiOr.push({ consentId: { $in: reqDoc.artefactIds } });
        }
        if (artefacts.length > 0) {
            const ids = artefacts.map((a) => a && a.consentId).filter(Boolean);
            if (ids.length > 0) hiOr.push({ consentId: { $in: ids } });
            const refs = artefacts.map((a) => a && a._id).filter(Boolean);
            if (refs.length > 0) hiOr.push({ consentArtefactRef: { $in: refs } });
        }
        if (hiOr.length > 0) {
            const hiFilter = { hospitalId, $or: hiOr };
            if (patientIdFilter) hiFilter.patientId = patientIdFilter;
            const hq = AbdmM3HealthInfoRequest.find(hiFilter);
            const rawHi = (hq && typeof hq.sort === 'function')
                ? await hq.sort({ createdAt: -1 }).limit(25).lean()
                : (await hq) || [];
            hiRequests = (Array.isArray(rawHi) ? rawHi : []).map((hr) => ({
                _id: hr._id,
                requestId: hr.requestId || null,
                transactionId: hr.transactionId || null,
                consentId: hr.consentId || null,
                hipId: hr.hipId || null,
                status: hr.status || null,
                requestedHiTypes: hr.requestedHiTypes || [],
                dateRange: hr.dateRange || null,
                expectedPageCount: hr.expectedPageCount ?? null,
                receivedPages: Array.isArray(hr.receivedPages) ? hr.receivedPages : [],
                receivedEntryCount: hr.receivedEntryCount || 0,
                failedEntryCount: hr.failedEntryCount || 0,
                receiptStatus: hr.receiptStatus || 'NOT_SENT',
                receiptSentAt: hr.receiptSentAt || null,
                receiptErrorCode: hr.receiptErrorCode || null,
                errorCode: hr.errorCode || null,
                errorMessage: hr.errorMessage || null,
                createdAt: hr.createdAt || null,
                completedAt: hr.completedAt || null,
            }));
        }
    }

    const sanitizedReq = sanitizeConsentRequestForResponse(reqDoc);
    const sanitizedArts = artefacts.map((a) => {
        const j = typeof a.toJSON === 'function' ? a.toJSON() : { ...a };
        j.patientAbhaAddress = maskAbhaAddress(j.patientAbhaAddress);
        return j;
    });

    const fetchedArtefactsCount = sanitizedArts.filter((a) => Boolean(a && a.fetchedAt)).length;
    const callbackStatus = {
        onInitReceived: Boolean(reqDoc.consentRequestId),
        hiuNotifyReceived: Boolean(reqDoc.grantedAt || reqDoc.deniedAt || reqDoc.revokedAt || reqDoc.expiredAt || sanitizedArts.length > 0),
        onFetchReceivedCount: fetchedArtefactsCount,
        artefactsCount: sanitizedArts.length,
        lastGatewayCallbackAt: reqDoc.lastGatewayCallbackAt || null,
        lastGatewayTimestamp: reqDoc.lastGatewayTimestamp || null,
        lastStatusSyncedAt: reqDoc.lastStatusSyncedAt || null,
    };

    const reqSet = new Set(sanitizedReq.requestedHiTypes || []);
    const grantSet = new Set(sanitizedReq.grantedHiTypes || []);
    const addedHiTypes = Array.from(grantSet).filter((t) => !reqSet.has(t));
    const removedHiTypes = sanitizedReq.grantedHiTypes.length > 0
        ? Array.from(reqSet).filter((t) => !grantSet.has(t))
        : [];

    return {
        consentRequest: sanitizedReq,
        artefacts: sanitizedArts,
        timeline,
        hiRequests,
        callbackStatus,
        editSummary: {
            edited: Boolean(sanitizedReq.scopeEdited),
            version: reqDoc.version || 1,
            addedHiTypes,
            removedHiTypes,
            requestedHiTypes: sanitizedReq.requestedHiTypes,
            grantedHiTypes: sanitizedReq.grantedHiTypes,
            requestedPermission: sanitizedReq.requestedPermission,
            grantedPermission: sanitizedReq.grantedPermission,
        },
    };
}

function hasLiveOrMockedModelMethod(Model, methodName) {
    if (!Model || typeof Model[methodName] !== 'function') return false;
    const isMongooseModel = Boolean(Model.collection && Model.schema && typeof Model.db === 'object');
    if (!isMongooseModel) return true;
    const nativeProto = mongoose.Model && mongoose.Model[methodName];
    if (Model[methodName] !== nativeProto) return true;
    return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

let m3ConsentExpiryTimer = null;
let m3ConsentExpiryRunning = false;

/**
 * Reconcile consents/artefacts whose permission.dataEraseAt <= now so UI & enforcement see EXPIRED immediately.
 */
async function reconcileExpiredConsents({
    hospitalId = null,
    now = new Date(),
    actorRole = 'SYSTEM_CONSENT_EXPIRY',
    recordAudit = true,
} = {}) {
    const checkNow = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(checkNow.getTime())) {
        return { expiredRequestsCount: 0, expiredArtefactsCount: 0, purgedHiCount: 0 };
    }
    if (!hasLiveOrMockedModelMethod(AbdmM3ConsentRequest, 'updateMany') && !hasLiveOrMockedModelMethod(AbdmM3ConsentArtefact, 'updateMany')) {
        return { expiredRequestsCount: 0, expiredArtefactsCount: 0, purgedHiCount: 0 };
    }

    const reqFilter = {
        status: { $in: ['INITIATED', 'REQUESTED', 'GRANTED'] },
        revokedAt: null,
        'permission.dataEraseAt': { $lte: checkNow },
    };
    const artFilter = {
        status: 'GRANTED',
        revokedAt: null,
        'permission.dataEraseAt': { $lte: checkNow },
    };
    if (hospitalId && mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        reqFilter.hospitalId = hospitalId;
        artFilter.hospitalId = hospitalId;
    }

    let expiringArtefacts = [];
    if (hasLiveOrMockedModelMethod(AbdmM3ConsentArtefact, 'find')) {
        const fq = AbdmM3ConsentArtefact.find(artFilter);
        expiringArtefacts = fq && typeof fq.select === 'function'
            ? await fq.select('_id hospitalId consentId consentRequestId patientId patientModel').lean()
            : await fq;
        if (!Array.isArray(expiringArtefacts)) expiringArtefacts = [];
    }

    let expiredRequestsCount = 0;
    if (hasLiveOrMockedModelMethod(AbdmM3ConsentRequest, 'updateMany')) {
        const reqUpd = await AbdmM3ConsentRequest.updateMany(
            reqFilter,
            { $set: { status: 'EXPIRED', expiredAt: checkNow } }
        ).catch(() => null);
        expiredRequestsCount = Number(reqUpd && (reqUpd.modifiedCount ?? reqUpd.nModified)) || 0;
    }

    let expiredArtefactsCount = 0;
    if (hasLiveOrMockedModelMethod(AbdmM3ConsentArtefact, 'updateMany')) {
        const artUpd = await AbdmM3ConsentArtefact.updateMany(
            artFilter,
            { $set: { status: 'EXPIRED', expiredAt: checkNow } }
        ).catch(() => null);
        expiredArtefactsCount = Number(artUpd && (artUpd.modifiedCount ?? artUpd.nModified)) || 0;
    }

    let purgedHiCount = 0;
    const expiredIdsByHospital = new Map();
    for (const art of expiringArtefacts) {
        if (!art || !art.consentId || !art.hospitalId) continue;
        const hk = String(art.hospitalId);
        if (!expiredIdsByHospital.has(hk)) expiredIdsByHospital.set(hk, []);
        expiredIdsByHospital.get(hk).push(art.consentId);
    }

    for (const [hk, cIds] of expiredIdsByHospital.entries()) {
        if (hasLiveOrMockedModelMethod(AbdmM3HealthInfoRequest, 'updateMany')) {
            const hiUpd = await AbdmM3HealthInfoRequest.updateMany(
                {
                    hospitalId: hk,
                    consentId: { $in: cIds },
                    status: { $in: ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'] },
                },
                {
                    $set: {
                        status: 'FAILED',
                        errorCode: 'CONSENT_EXPIRED',
                        errorMessage: 'Governing consent reached dataEraseAt expiry',
                    },
                }
            ).catch(() => null);
            purgedHiCount += Number(hiUpd && (hiUpd.modifiedCount ?? hiUpd.nModified)) || 0;
        }
        if (hasLiveOrMockedModelMethod(AbdmM3HealthInfoRequest, 'find') && hasLiveOrMockedModelMethod(AbdmM3DataPushTxn, 'updateMany')) {
            const rq = AbdmM3HealthInfoRequest.find({ hospitalId: hk, consentId: { $in: cIds } });
            const reqDocs = rq && typeof rq.select === 'function' ? await rq.select('_id').lean() : await rq;
            const reqIds = Array.isArray(reqDocs) ? reqDocs.map((d) => d && d._id).filter(Boolean) : [];
            if (reqIds.length > 0) {
                await AbdmM3DataPushTxn.updateMany(
                    {
                        hospitalId: hk,
                        healthInfoRequestId: { $in: reqIds },
                        recordType: { $in: ['EPHEMERAL_KEY_VAULT', 'DATA_PUSH_PAGE'] },
                        decryptionStatus: { $ne: 'PURGED' },
                    },
                    {
                        $set: {
                            ephemeralPrivateKeyEncrypted: null,
                            receiverNonceEncrypted: null,
                            encryptedPayloadVault: null,
                            decryptionStatus: 'PURGED',
                            processingError: 'CONSENT_EXPIRED',
                        },
                    }
                ).catch(() => {});
            }
        }
        if (hasLiveOrMockedModelMethod(AbdmM3RetrievedRecord, 'updateMany')) {
            await AbdmM3RetrievedRecord.updateMany(
                { hospitalId: hk, consentId: { $in: cIds }, purgedAt: null },
                {
                    $set: {
                        encryptedFhirBundle: null,
                        checksumMd5: null,
                        fhirBundleId: null,
                        purgedAt: checkNow,
                        purgeReason: 'CONSENT_EXPIRED',
                        summary: { title: '', documentCount: 0, authorNames: [], sectionTitles: [], chiefComplaint: '' },
                    },
                }
            ).catch(() => {});
        }
        if (recordAudit) {
            await safeRecordAudit({
                hospitalId: hk,
                actorRole,
                action: 'CONSENT_AUTO_EXPIRED',
                consentId: cIds[0],
                outcome: 'SUCCESS',
                reason: `Auto-expired ${cIds.length} consent artefact(s) upon reaching dataEraseAt`,
                metadata: { consentCount: cIds.length, purgedHiCount },
            });
        }
    }

    return {
        expiredRequestsCount,
        expiredArtefactsCount,
        purgedHiCount,
    };
}

async function acquireConsentWorkerLock(lockName, { ownerId, ttlMs = 50000, now = new Date() } = {}) {
    if (abdmRedisStore && typeof abdmRedisStore.isRedisConfigured === 'function' && abdmRedisStore.isRedisConfigured()) {
        try {
            const res = await abdmRedisStore.acquireDistributedLock({
                namespace: 'm3:worker-lock',
                lockName,
                ttlMs,
                token: ownerId,
            });
            return { acquired: Boolean(res && res.acquired), backend: 'redis', ownerId };
        } catch (_) {
            if (typeof abdmRedisStore.isMultiInstanceCluster === 'function' && abdmRedisStore.isMultiInstanceCluster()) {
                return { acquired: false, backend: 'redis-error', ownerId };
            }
        }
    }

    if (hasLiveOrMockedModelMethod(AbdmWorkerLock, 'findOneAndUpdate')) {
        try {
            const lease = await AbdmWorkerLock.acquireLease(lockName, { ownerId, ttlMs, now });
            return { acquired: Boolean(lease && lease.acquired), backend: 'mongodb', ownerId };
        } catch (_) {
            return { acquired: false, backend: 'mongodb-error', ownerId };
        }
    }

    if (abdmRedisStore && typeof abdmRedisStore.isMultiInstanceCluster === 'function' && abdmRedisStore.isMultiInstanceCluster()) {
        return { acquired: false, backend: 'cluster-no-shared-lock', ownerId };
    }
    return { acquired: true, backend: 'local-single-instance', ownerId };
}

async function releaseConsentWorkerLock(lockName, lockResult) {
    if (!lockResult || !lockResult.ownerId) return;
    if (lockResult.backend === 'redis' && abdmRedisStore && typeof abdmRedisStore.releaseDistributedLock === 'function') {
        await abdmRedisStore.releaseDistributedLock({
            namespace: 'm3:worker-lock',
            lockName,
            token: lockResult.ownerId,
        }).catch(() => {});
        return;
    }
    if (lockResult.backend === 'mongodb' && hasLiveOrMockedModelMethod(AbdmWorkerLock, 'deleteOne')) {
        await AbdmWorkerLock.releaseLease(lockName, { ownerId: lockResult.ownerId }).catch(() => {});
    }
}

async function runM3ConsentExpirySweep({
    now = new Date(),
    lockTtlMs = 50000,
    ownerId = `pid:${process.pid}:${process.env.NODE_APP_INSTANCE || '0'}:${crypto.randomUUID().slice(0, 8)}`,
} = {}) {
    if (m3ConsentExpiryRunning) return { skipped: true, reason: 'already_running' };
    const dbReady = (mongoose.connection && mongoose.connection.readyState === 1) ||
        hasLiveOrMockedModelMethod(AbdmM3ConsentArtefact, 'updateMany');
    if (!dbReady) return { skipped: true, reason: 'db_not_connected' };
    if (!m3Config.isM3Enabled()) return { skipped: true, reason: 'm3_disabled' };

    m3ConsentExpiryRunning = true;
    const lockKey = 'm3_consent_expiry_sweep';
    let lock = null;
    try {
        const checkNow = now instanceof Date ? now : new Date(now);
        lock = await acquireConsentWorkerLock(lockKey, { ownerId, ttlMs: lockTtlMs, now: checkNow });
        if (!lock || !lock.acquired) {
            return {
                skipped: true,
                reason: 'lock_held_by_another_instance',
                backend: lock && lock.backend,
            };
        }
        const res = await reconcileExpiredConsents({ now: checkNow });
        return { skipped: false, backend: lock.backend, ...res };
    } catch (err) {
        return { skipped: false, error: (err && err.message) || 'consent_expiry_sweep_error' };
    } finally {
        await releaseConsentWorkerLock(lockKey, lock);
        m3ConsentExpiryRunning = false;
    }
}

function startM3ConsentExpiryWorker({ intervalMs = 60 * 1000, lockTtlMs = 50000, runOnStart = true } = {}) {
    if (m3ConsentExpiryTimer) return m3ConsentExpiryTimer;
    const ms = Math.max(5000, Number(intervalMs) || (60 * 1000));
    m3ConsentExpiryTimer = setInterval(() => {
        runM3ConsentExpirySweep({ lockTtlMs }).catch(() => {});
    }, ms);
    if (typeof m3ConsentExpiryTimer.unref === 'function') m3ConsentExpiryTimer.unref();
    if (runOnStart) {
        setImmediate(() => {
            runM3ConsentExpirySweep({ lockTtlMs }).catch(() => {});
        });
    }
    return m3ConsentExpiryTimer;
}

function stopM3ConsentExpiryWorker() {
    if (m3ConsentExpiryTimer) {
        clearInterval(m3ConsentExpiryTimer);
        m3ConsentExpiryTimer = null;
    }
}

module.exports = {
    maskAbhaAddress,
    resolveTenantPatientForConsent,
    sanitizeConsentRequestForResponse,
    createConsentRequest,
    syncConsentRequestStatus,
    fetchConsentArtefactDetail,
    getConsentRequestDetail,
    reconcileExpiredConsents,
    runM3ConsentExpirySweep,
    startM3ConsentExpiryWorker,
    stopM3ConsentExpiryWorker,
};
