'use strict';
/**
 * m3.controller.js — Express controllers and clinical RBAC guards for ABDM M3 (HIU) Phase M3-C & M3-D.
 *
 * Scope:
 * - Readiness & tenant-scoped inspection (GET /readiness, /consents, /consents/:id, /health-info/requests, /health-info/requests/:id, /audit-events).
 * - M3-D Consent & Health Information Orchestration (POST /consents, /consents/:id/sync, /artefacts/:consentId/fetch, /health-info/request).
 * - Fail-closed receipt preparation & M3-E crypto boundary enforcement (503 M3E_CRYPTO_BLOCKED / M3E_RECEIPT_NOT_AUTHORIZED).
 * - Public peer HIP -> HIU encrypted data-push intake (POST /data-push) without decryption/M3-E crypto.
 * - Zero trust of client-supplied hospitalId for hospital/clinic users.
 */
const mongoose = require('mongoose');
const Hospital = require('../../../models/hospital.model');
const PatientAuth = require('../../../models/patientAuth.model');
const AbdmM3ConsentRequest = require('../../../models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../../../models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const m3Config = require('./m3.config');
const m3Validation = require('./m3.validation');
const m3Callbacks = require('./m3.callback.service');
const m3Consent = require('./m3.consent.service');
const m3DataFlow = require('./m3.dataflow.service');

async function verifyPatientSelfOwnership(req, targetPatientId) {
    if (!targetPatientId || !req.user || !req.user.hospitalId) return false;
    const authUserId = req.user._id || req.user.id || req.user.userId;
    if (!authUserId) return false;
    if (String(authUserId) === String(targetPatientId)) return true;

    const patientAuth = await PatientAuth.findOne({
        _id: authUserId,
        hospitalId: req.user.hospitalId,
        status: 'Active',
    }).select('linkedPatientProfileId').lean();

    return Boolean(
        patientAuth &&
        patientAuth.linkedPatientProfileId &&
        String(patientAuth.linkedPatientProfileId) === String(targetPatientId)
    );
}

/**
 * Authorize M3 endpoints using strict explicit normalized RBAC and server-derived hospitalId.
 */
function authorizeM3(action = 'VIEW_SUMMARY') {
    return async (req, res, next) => {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Authentication required' });
            }

            const queryOrBodyPatientId =
                (req.params && req.params.patientId) ||
                (req.query && req.query.patientId) ||
                (req.body && req.body.patientId) ||
                null;
            if (queryOrBodyPatientId && !mongoose.Types.ObjectId.isValid(String(queryOrBodyPatientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }

            const isAdminPlatform = m3Validation.isPlatformAdmin(req.user);
            let targetHospitalId = null;
            if (isAdminPlatform) {
                const candidate =
                    (req.headers && req.headers['x-hospital-id']) ||
                    (req.query && req.query.hospitalId) ||
                    (req.body && req.body.hospitalId) ||
                    null;
                if (!candidate || !mongoose.Types.ObjectId.isValid(String(candidate).trim())) {
                    return res.status(400).json({ success: false, message: 'Valid hospitalId is required for platform admin M3 HIU access' });
                }
                targetHospitalId = String(candidate).trim();
            } else if (req.user.hospitalId) {
                targetHospitalId = String(req.user.hospitalId);
            }

            let hasPatientLevelAccess = true;
            const roleCompact = m3Validation.resolveNormalizedRole(req.user).replace(/[\s_&-]+/g, '');
            if (roleCompact === 'patient') {
                hasPatientLevelAccess = queryOrBodyPatientId
                    ? await verifyPatientSelfOwnership(req, queryOrBodyPatientId)
                    : false;
            }

            const decision = m3Validation.evaluateM3Access(req.user, {
                action,
                targetHospitalId,
                hasPatientLevelAccess,
            });
            if (!decision.allowed) {
                if (targetHospitalId && mongoose.Types.ObjectId.isValid(targetHospitalId)) {
                    AbdmM3AuditEvent.recordEvent({
                        hospitalId: targetHospitalId,
                        actorUserId: req.user._id || req.user.id || null,
                        actorRole: decision.role || m3Validation.resolveNormalizedRole(req.user),
                        patientId: queryOrBodyPatientId || null,
                        action: `RBAC_${String(action).toUpperCase()}_DENIED`,
                        outcome: 'DENIED',
                        reason: decision.reason || 'Access denied',
                    }).catch(() => {});
                }
                return res.status(decision.code || 403).json({
                    success: false,
                    message: decision.reason || 'Access denied for ABDM M3 operation',
                });
            }

            req.effectiveHospitalId = targetHospitalId;
            req.m3Access = decision;
            req.m3PatientIdFilter = queryOrBodyPatientId ? String(queryOrBodyPatientId) : null;
            return next();
        } catch (err) {
            return res.status(500).json({ success: false, message: 'M3 authorization check failed' });
        }
    };
}

async function getReadiness(req, res) {
    try {
        const hospital = req.effectiveHospitalId
            ? await Hospital.findById(req.effectiveHospitalId).select('_id name clinicType abdm').lean()
            : null;
        return res.json({
            success: true,
            data: m3Config.getM3ReadinessReport({ hospital }),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to inspect M3 HIU readiness' });
    }
}

function sendM3ServiceError(res, err, fallbackMessage) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    const body = {
        success: false,
        code: (err && err.code) || 'M3_ORCHESTRATION_ERROR',
        message: status === 500 ? fallbackMessage : (err && err.message) || fallbackMessage,
    };
    if (err && err.details && status !== 500) {
        body.details = err.details;
    }
    return res.status(status).json(body);
}

async function listConsentRequests(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        const limit = Math.min(100, Math.max(1, Number(req.query && req.query.limit) || 25));

        const [requests, artefacts] = await Promise.all([
            AbdmM3ConsentRequest.find(filter).sort({ createdAt: -1 }).limit(limit),
            AbdmM3ConsentArtefact.find(filter).sort({ createdAt: -1 }).limit(limit),
        ]);

        return res.json({
            success: true,
            data: {
                requests: requests.map((d) => m3Consent.sanitizeConsentRequestForResponse(d)),
                artefacts: artefacts.map((d) => {
                    const j = typeof d.toJSON === 'function' ? d.toJSON() : { ...d };
                    if (j.patientAbhaAddress) {
                        j.patientAbhaAddress = m3Consent.maskAbhaAddress(j.patientAbhaAddress);
                    }
                    return j;
                }),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 consent requests' });
    }
}

async function createConsentRequest(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.createConsentRequest({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
            payload: req.body || {},
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to create M3 consent request');
    }
}

async function getConsentRequestDetail(req, res) {
    try {
        const result = await m3Consent.getConsentRequestDetail({
            hospitalId: req.effectiveHospitalId,
            consentRequestIdOrId: req.params && req.params.consentRequestId,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 consent request detail');
    }
}

async function syncConsentRequestStatus(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.syncConsentRequestStatus({
            hospitalId: req.effectiveHospitalId,
            consentRequestIdOrId: req.params && req.params.consentRequestId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to synchronize M3 consent request status');
    }
}

async function fetchConsentArtefactDetail(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.fetchConsentArtefactDetail({
            hospitalId: req.effectiveHospitalId,
            consentId: req.params && req.params.consentId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 consent artefact');
    }
}

async function listHealthInfoRequests(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        const limit = Math.min(100, Math.max(1, Number(req.query && req.query.limit) || 25));

        const requests = await AbdmM3HealthInfoRequest.find(filter).sort({ createdAt: -1 }).limit(limit);
        return res.json({
            success: true,
            data: {
                requests: requests.map((d) => (typeof d.toJSON === 'function' ? d.toJSON() : d)),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 health info requests' });
    }
}

async function requestHealthInfoTransfer(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
            payload: req.body || {},
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to initiate M3 health information request');
    }
}

async function getHealthInfoRequestDetail(req, res) {
    try {
        const result = await m3DataFlow.getHealthInfoRequestDetail({
            hospitalId: req.effectiveHospitalId,
            requestIdOrId: req.params && req.params.requestId,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 health information request detail');
    }
}

async function prepareHealthInfoReceiptNotification(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const prep = await m3DataFlow.prepareHealthInfoReceiptNotification({
            hospitalId: req.effectiveHospitalId,
            transactionId: req.params && req.params.transactionId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({
            success: true,
            data: {
                ready: prep.ready,
                hiuId: prep.hiuId,
                notification: prep.notification,
            },
        });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to prepare M3 receipt notification');
    }
}

async function completeHealthInfoTransfer(req, res) {
    try {
        const overrideCheck = m3Validation.assertNoClientCompletionOverride(req.body || {});
        if (!overrideCheck.ok) {
            return res.status(400).json({
                success: false,
                code: 'CLIENT_STATUS_OVERRIDE_FORBIDDEN',
                message: overrideCheck.reason,
            });
        }
        let correlationId = null;
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'correlationId') && req.body.correlationId !== undefined && req.body.correlationId !== null) {
            if (typeof req.body.correlationId !== 'string' || !m3Validation.UUID_HEADER_REGEX.test(req.body.correlationId.trim())) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_CORRELATION_ID',
                    message: 'correlationId must be a valid RFC 4122 UUID when supplied',
                });
            }
            correlationId = req.body.correlationId.trim().toLowerCase();
        }
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.completeHealthInfoTransfer({
            hospitalId: req.effectiveHospitalId,
            transactionId: req.params && req.params.transactionId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
            correlationId,
        });
        return res.json({
            success: true,
            data: result,
        });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to complete M3 health information transfer');
    }
}

async function listRetrievedRecords(req, res) {
    try {
        const result = await m3DataFlow.listRetrievedRecords({
            hospitalId: req.effectiveHospitalId,
            patientIdFilter: req.m3PatientIdFilter || null,
            consentId: (req.query && req.query.consentId) || null,
            transactionId: (req.query && req.query.transactionId) || null,
            limit: (req.query && req.query.limit) || 25,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to list retrieved M3 clinical records');
    }
}

async function getRetrievedRecordDetail(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const accessType = (req.query && req.query.mode) || 'VIEW';
        const result = await m3DataFlow.getRetrievedRecordDetail({
            hospitalId: req.effectiveHospitalId,
            recordId: req.params && req.params.recordId,
            patientIdFilter: req.m3PatientIdFilter || null,
            accessType,
            actorUserId,
            actorRole,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to retrieve M3 FHIR record');
    }
}

async function purgeExpiredRecords(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.purgeExpiredRetrievedRecords({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to purge expired M3 clinical records');
    }
}

async function listAuditEvents(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        if (req.query && req.query.consentRequestId) {
            filter.consentRequestId = String(req.query.consentRequestId).trim();
        }
        if (req.query && req.query.consentId) {
            filter.consentId = String(req.query.consentId).trim();
        }
        if (req.query && req.query.transactionId) {
            filter.transactionId = String(req.query.transactionId).trim();
        }
        const limit = Math.min(100, Math.max(1, Number(req.query && req.query.limit) || 50));

        const events = await AbdmM3AuditEvent.find(filter).sort({ occurredAt: -1 }).limit(limit).lean();
        return res.json({ success: true, data: { events } });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 audit events' });
    }
}

/**
 * Middleware pre-check for direct peer HIP -> HIU dataPushUrl intake.
 * Authentication (cryptographic JWT/JWKS verification) + mandatory replay headers MUST run
 * before any transaction or page state mutation occurs.
 */
async function verifyM3DataPush(req, res, next) {
    const rawReqId = req.get('REQUEST-ID');
    const requestId = rawReqId ? String(rawReqId).trim() : null;
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'INVALID_DATA_PUSH_BODY',
                message: 'Malformed data-push JSON body',
                requestId,
            },
        });
    }

    try {
        req.m3DataPushAuth = await m3Callbacks.verifyDataPushBearerToken(req.get('Authorization'));
    } catch (authErr) {
        const status = authErr && Number.isInteger(authErr.status) ? authErr.status : 401;
        return res.status(status).json({
            error: {
                code: status,
                errorCode: (authErr && authErr.code) || 'INVALID_DATA_PUSH_TOKEN',
                message: status === 500 ? 'Peer data-push authentication check failed' : authErr.message,
                requestId,
            },
        });
    }

    const reqIdCheck = m3Validation.validatePushRequestId(rawReqId);
    if (!reqIdCheck.ok) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'MISSING_OR_INVALID_REQUEST_ID',
                message: reqIdCheck.reason,
                requestId,
            },
        });
    }

    const replayCheck = m3Validation.validateReplayWindow(req.get('TIMESTAMP'));
    if (!replayCheck.ok) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'DATA_PUSH_REPLAY_WINDOW',
                message: replayCheck.reason,
                requestId: reqIdCheck.value,
            },
        });
    }

    req.m3PushRequestId = reqIdCheck.value;
    req.m3PushTimestamp = replayCheck.timestamp;
    return next();
}

async function m3DataPushHandler(req, res) {
    const requestId = req.m3PushRequestId || req.get('REQUEST-ID') || null;
    try {
        const result = await m3Callbacks.handleDataPush({
            headers: req.headers,
            body: req.body,
            correlationRequestId: requestId,
            _verifiedAuth: req.m3DataPushAuth || null,
        });
        return res.status(202).json({
            status: 'ACK',
            duplicate: Boolean(result.duplicate),
            requestId: result.requestId || requestId,
            transactionId: result.transactionId,
            pageNumber: result.pageNumber,
            pageCount: result.pageCount,
            state: result.status || null,
            decryptionStatus: result.decryptionStatus || null,
            fideliusStatus: result.fideliusStatus,
            fhirValidationStatus: result.fhirValidationStatus || null,
            verifiedEntryCount: Number.isInteger(result.verifiedEntryCount) ? result.verifiedEntryCount : null,
        });
    } catch (err) {
        const status = err && Number.isInteger(err.status) ? err.status : 500;
        return res.status(status).json({
            error: {
                code: status,
                errorCode: (err && err.code) || 'M3_DATA_PUSH_ERROR',
                message: status === 500 ? 'Failed to process ABDM data push envelope' : err.message,
                requestId,
            },
        });
    }
}

module.exports = {
    authorizeM3,
    verifyPatientSelfOwnership,
    getReadiness,
    listConsentRequests,
    createConsentRequest,
    getConsentRequestDetail,
    syncConsentRequestStatus,
    fetchConsentArtefactDetail,
    listHealthInfoRequests,
    requestHealthInfoTransfer,
    getHealthInfoRequestDetail,
    prepareHealthInfoReceiptNotification,
    completeHealthInfoTransfer,
    listRetrievedRecords,
    getRetrievedRecordDetail,
    purgeExpiredRecords,
    listAuditEvents,
    verifyM3DataPush,
    m3DataPushHandler,
};
