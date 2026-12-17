'use strict';
const mongoose = require('mongoose');
const defaultLinkingService = require('./hipLinking.service');
const { extractGatewayErrorDetails, computeCareContextStatusMeta } = defaultLinkingService;
const defaultDataFlowService = require('./hipDataFlow.service');
const defaultFhirBuilder = require('./hipFhirBuilder.service');
const defaultPatientResolver = require('./hipPatientResolver.service');
const { isMockLinkTokenEnabled, isMockPersistedLinkToken, sanitizeHeaders } = require('./hipGateway.adapter');

const DENIED_ROLE_COMPACTS = new Set([
    'accountant', 'pharmacist', 'pharmacy', 'lab', 'labadmin', 'labmanager',
    'labreceptionist', 'labtechnician', 'technician', 'pathologist',
    'phlebotomist', 'samplecollector', 'samplecollection', 'labaccountant',
    'cashier', 'billing', 'otmanager', 'otstaff', 'doctorassistant', 'assistant',
    'clinicalassistant', 'patient',
]);

const ALLOWED_STAFF_ROLE_COMPACTS = new Set([
    'hospitaladmin', 'clinicadmin', 'doctor', 'clinicdoctor',
    'resident', 'residentdoctor', 'reception', 'receptionist',
    'nurse', 'staffnurse', 'headnurse',
]);

const CUSTOM_HIP_PERMISSIONS = [
    'abdm_manage', 'abha_manage', 'clinical_manage', 'visit_intake', 'visit_diagnose', 'appointment_manage',
];

function resolveNormalizedRole(user) {
    if (!user) return '';
    return String((user._roleData && user._roleData.name) || user.role || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

function isPlatformAdmin(user) {
    if (!user) return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (user.hospitalId) return false;
    if (user._roleData && user._roleData.hospitalId) return false;
    const role = resolveNormalizedRole(user);
    return role === 'superadmin' || role === 'centraladmin';
}

function resolveHttpErrorStatus(err) {
    const raw = (err && (err.status || err.statusCode)) || 500;
    if (
        err && (
            err.code === 'LINK_TOKEN_REQUIRED' ||
            err.code === 'LINK_TOKEN_PENDING' ||
            err.code === 'ABDM-1092' ||
            err.code === 'CARE_CONTEXT_NOT_LINKED' ||
            err.code === 'SMS_NOTIFY_DUPLICATE'
        )
    ) {
        return 409;
    }
    if (err && err.abdmDiagnostics && raw === 401) return 502;
    const d = err && err.response && err.response.data;
    const upstreamCode = String(
        (d && typeof d === 'object' && ((d.error && d.error.code) || d.code)) ||
        (err && err.abdmCode) ||
        ''
    ).toUpperCase().trim();
    if (upstreamCode === 'ABDM-1092') {
        return 409;
    }
    if (upstreamCode === 'ABDM-9999' || upstreamCode === 'ABDM-1024') {
        return 502;
    }
    return Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;
}

function getDefaultModels() {
    const {
        HipLinkToken,
        HipCareContext,
        HipConsentArtefact,
        HipDataTransferJob,
    } = require('../../models/abdmHip');
    return { HipLinkToken, HipCareContext, HipConsentArtefact, HipDataTransferJob };
}

function authorizeHipAccess(req, res, next) {
    try {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }

        const role = resolveNormalizedRole(req.user);
        const roleCompact = role.replace(/[\s_]+/g, '');
        const perms = (req.user._roleData && Array.isArray(req.user._roleData.permissions))
            ? req.user._roleData.permissions
            : [];

        if (isPlatformAdmin(req.user)) {
            const targetHospitalId = req.headers['x-hospital-id']
                || (req.query && req.query.hospitalId)
                || (req.body && req.body.hospitalId)
                || null;
            if (!targetHospitalId || !mongoose.Types.ObjectId.isValid(String(targetHospitalId))) {
                return res.status(400).json({ success: false, message: 'Valid hospitalId is required for platform admin HIP access' });
            }
            req.effectiveHospitalId = String(targetHospitalId).trim();
            return next();
        }

        if (roleCompact === 'superadmin' || roleCompact === 'centraladmin') {
            return res.status(403).json({ success: false, message: 'Invalid tenant role configuration' });
        }

        const isExplicitlyDenied =
            DENIED_ROLE_COMPACTS.has(roleCompact) ||
            role.includes('accountant') ||
            role.includes('pharmac') ||
            role.includes('patholog') ||
            role.includes('phlebotom') ||
            role.includes('lab') ||
            role.includes('sample') ||
            role.includes('billing') ||
            role.includes('cashier');

        if (isExplicitlyDenied) {
            return res.status(403).json({ success: false, message: 'Access denied: Your role is not authorized for ABDM HIP operations' });
        }

        if (!req.user.hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital or clinic tenant context is required' });
        }

        const userHospitalId = String(req.user.hospitalId);
        const bodyHospitalId = req.body && req.body.hospitalId ? String(req.body.hospitalId).trim() : null;
        const queryHospitalId = req.query && req.query.hospitalId ? String(req.query.hospitalId).trim() : null;
        if ((bodyHospitalId && bodyHospitalId !== userHospitalId) || (queryHospitalId && queryHospitalId !== userHospitalId)) {
            return res.status(403).json({ success: false, message: 'Forbidden: Cross-tenant HIP access is not allowed' });
        }

        const isAllowedCoreRole = ALLOWED_STAFF_ROLE_COMPACTS.has(roleCompact);
        const isAllowedAdminRole = roleCompact === 'admin' &&
            (perms.includes('*') || perms.includes('admin_manage_roles') || perms.includes('admin_view_stats'));
        const isAllowedCustomClinicalRole = Boolean(
            req.user._roleData &&
            CUSTOM_HIP_PERMISSIONS.some((p) => perms.includes(p))
        );

        if (!isAllowedCoreRole && !isAllowedAdminRole && !isAllowedCustomClinicalRole) {
            return res.status(403).json({ success: false, message: 'Access denied: Authorized clinical, reception, or facility admin role required' });
        }

        req.effectiveHospitalId = userHospitalId;
        return next();
    } catch (_) {
        return res.status(500).json({ success: false, message: 'Authorization check failed' });
    }
}

function createAbdmHipController({
    linkingService = defaultLinkingService,
    dataFlowService = defaultDataFlowService,
    fhirBuilder = defaultFhirBuilder,
    patientResolver = defaultPatientResolver,
    models = null,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    const resolvePatientModel = (raw) => (String(raw || '').trim() === 'ClinicPatient' ? 'ClinicPatient' : 'User');

    const setNoStoreHeaders = (res) => {
        if (!res) return;
        if (typeof res.set === 'function') {
            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, private',
                Pragma: 'no-cache',
                Expires: '0',
            });
        } else if (typeof res.setHeader === 'function') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    };

    async function listPatientCareContexts(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel(req.query.patientModel);
            const { HipCareContext } = getModels();
            const rawItems = await HipCareContext.find({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
            }).sort({ recordDate: -1, createdAt: -1 }).lean();

            const statusComputer = (linkingService && typeof linkingService.computeCareContextStatusMeta === 'function')
                ? linkingService.computeCareContextStatusMeta
                : computeCareContextStatusMeta;
            const items = (Array.isArray(rawItems) ? rawItems : []).map((doc) => ({
                ...doc,
                ...statusComputer(doc),
            }));

            setNoStoreHeaders(res);
            return res.json({ success: true, data: items });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function listPatientSourceRecords(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel(req.query.patientModel);
            const rawDb = String(req.query.sourceDb || 'master').trim().toLowerCase();
            if (!['master', 'tenant'].includes(rawDb)) {
                return res.status(400).json({ success: false, message: "Invalid sourceDb; expected 'master' or 'tenant'" });
            }
            const sourceModel = String(req.query.sourceModel || 'Appointment').trim();
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));

            if (typeof patientResolver.listPatientSourceRecords !== 'function') {
                return res.json({ success: true, records: [], data: [] });
            }

            const records = await patientResolver.listPatientSourceRecords({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
                sourceDb: rawDb,
                sourceModel,
                limit,
            });

            if (records === null) {
                return res.status(404).json({ success: false, message: 'Patient not found within this facility' });
            }

            return res.json({ success: true, records, data: records });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function createCareContext(req, res) {
        try {
            const {
                patientId,
                patientModel = 'User',
                hiType,
                sourceDb = 'master',
                sourceModel,
                sourceRecordId,
                recordDate,
                display,
                metadata,
            } = req.body || {};

            if (!mongoose.Types.ObjectId.isValid(String(patientId || ''))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }

            const result = await linkingService.createOrUpsertCareContext({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel: resolvePatientModel(patientModel),
                hiType,
                sourceDb,
                sourceModel,
                sourceRecordId,
                recordDate,
                display,
                metadata,
            });

            return res.status(result.created ? 201 : 200).json({
                success: true,
                created: result.created,
                data: result.careContext,
            });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function getLinkTokenStatus(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel(req.query.patientModel);
            const { HipLinkToken } = getModels();
            const tokenDoc = await HipLinkToken.findOne({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
            }).sort({ issuedAt: -1, updatedAt: -1 });

            if (!tokenDoc) {
                return res.json({
                    success: true,
                    data: {
                        status: 'NOT_REQUESTED',
                        isUsable: false,
                        abhaAddress: null,
                        requestId: null,
                        issuedAt: null,
                        expiresAt: null,
                        lastUsedAt: null,
                        revokedAt: null,
                        error: null,
                    },
                });
            }

            const allowMockToken = isMockLinkTokenEnabled();
            const persistedMockToken = isMockPersistedLinkToken(tokenDoc);
            const mockUsable = Boolean(
                allowMockToken &&
                tokenDoc.status === 'READY' &&
                tokenDoc.tokenHash &&
                (!tokenDoc.expiresAt || new Date(tokenDoc.expiresAt).getTime() > Date.now())
            );
            const realUsable = Boolean(
                !persistedMockToken &&
                (typeof tokenDoc.isUsable === 'function' ? tokenDoc.isUsable() : false)
            );
            const simulatedInLiveMode = Boolean(!allowMockToken && persistedMockToken);
            const isExpiredReady = Boolean(
                !simulatedInLiveMode &&
                tokenDoc.status === 'READY' &&
                tokenDoc.expiresAt &&
                new Date(tokenDoc.expiresAt).getTime() <= Date.now()
            );
            const resolvedStatus = simulatedInLiveMode
                ? 'MOCKED'
                : (isExpiredReady ? 'EXPIRED' : (tokenDoc.status || 'NOT_REQUESTED'));

            const responseData = {
                status: resolvedStatus,
                isUsable: !isExpiredReady && (realUsable || mockUsable),
                mocked: persistedMockToken || undefined,
                abhaAddress: tokenDoc.abhaAddress || null,
                requestId: tokenDoc.requestId || null,
                issuedAt: tokenDoc.issuedAt || null,
                expiresAt: tokenDoc.expiresAt || null,
                lastUsedAt: tokenDoc.lastUsedAt || null,
                revokedAt: tokenDoc.revokedAt || null,
                error: tokenDoc.error || null,
            };
            if (resolvedStatus === 'PENDING' && tokenDoc.ambiguousTimeout) {
                responseData.ambiguousTimeout = true;
                if (tokenDoc.activeRequestStartedAt) {
                    responseData.pendingSince = tokenDoc.activeRequestStartedAt;
                }
            }

            setNoStoreHeaders(res);
            return res.json({
                success: true,
                data: responseData,
            });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    const sendHipUpstreamError = (res, err, contextLabel) => {
        if (err && (err.response || err.abdmDiagnostics) && !err._abdmHipUpstreamLogged) {
            const upstreamHeaders = err.response ? err.response.headers : undefined;
            const upstreamData = err.response ? err.response.data : err.abdmDetails;
            let dataJson = upstreamData;
            if (upstreamData !== undefined && upstreamData !== null && typeof upstreamData !== 'string') {
                try {
                    dataJson = JSON.stringify(upstreamData);
                } catch (_) {
                    dataJson = String(upstreamData);
                }
            }
            console.error(`[ABDM-HIP ${contextLabel}] Upstream ABDM HTTP error:`, {
                method: (err.config && err.config.method ? String(err.config.method).toUpperCase() : null)
                    || (err.abdmDiagnostics && err.abdmDiagnostics.method)
                    || 'POST',
                url: (err.config && err.config.url)
                    || (err.abdmDiagnostics && err.abdmDiagnostics.url)
                    || undefined,
                message: err.message,
                status: err.response ? err.response.status : err.status,
                headers: sanitizeHeaders(upstreamHeaders),
                data: upstreamData,
                dataJson,
            });
        }

        const httpStatus = resolveHttpErrorStatus(err);
        const includeSmsMeta = contextLabel === 'sms-notify';
        const { abdmCode: extractedAbdmCode, message: extractedMsg } = extractGatewayErrorDetails(err);
        const effectiveAbdmCode = (err && err.abdmCode)
            || (extractedAbdmCode && /^ABDM-/.test(extractedAbdmCode) ? extractedAbdmCode : null);
        const isLinkTokenConflict = contextLabel === 'link-token/generate' && Boolean(
            err && (err.code === 'LINK_TOKEN_PENDING' || err.code === 'ABDM-1092' || effectiveAbdmCode === 'ABDM-1092')
        );
        const isCareContextConflict = Boolean(
            err && (
                err.code === 'CARE_CONTEXT_LINK_PENDING'
                || err.code === 'CARE_CONTEXT_RETRY_COOLDOWN'
                || err.code === 'CARE_CONTEXT_MAX_RETRIES'
                || err.code === 'CARE_CONTEXT_NOTIFY_PENDING'
                || err.code === 'CARE_CONTEXT_NOTIFY_COOLDOWN'
                || err.code === 'UNVERIFIED_CARE_CONTEXT_LINK'
            )
        );
        const preserveLegacyTokenShape = contextLabel === 'link-token/generate' && !isLinkTokenConflict;
        const rawMsg = err && err.message ? String(err.message).trim() : '';
        const cleanMsg = preserveLegacyTokenShape
            ? err.message
            : ((rawMsg && !/^Request failed with status code \d+$/i.test(rawMsg))
                ? rawMsg
                : (extractedMsg || rawMsg || `ABDM ${contextLabel || 'HIP'} gateway request failed`));

        const errorBody = {
            success: false,
            code: preserveLegacyTokenShape
                ? (err.code || 'HIP_ERROR')
                : ((err && err.code) || effectiveAbdmCode || 'HIP_ERROR'),
            message: cleanMsg,
        };
        if (!preserveLegacyTokenShape) {
            if (effectiveAbdmCode) errorBody.abdmCode = effectiveAbdmCode;
            if (err && err.hipId) errorBody.hipId = err.hipId;
            if (err && (err.diagnosticHint || err.hint)) {
                errorBody.hint = err.diagnosticHint || err.hint;
            }
        }
        if (includeSmsMeta || isLinkTokenConflict || isCareContextConflict) {
            errorBody.responseStatus = (err && err.responseStatus)
                || (httpStatus === 409 ? 'CONFLICT'
                    : (err && (err.response || err.abdmDiagnostics || effectiveAbdmCode))
                        ? 'GATEWAY_FAILED'
                        : (httpStatus === 400 ? 'VALIDATION_ERROR' : 'ERROR'));
            if (err && err.deliveryMode) errorBody.deliveryMode = err.deliveryMode;
            if (err && err.conflictReason) errorBody.conflictReason = err.conflictReason;
            if (err && Number.isFinite(err.retryAfterSeconds)) errorBody.retryAfterSeconds = err.retryAfterSeconds;
            if (err && err.existingRequestId) errorBody.existingRequestId = err.existingRequestId;
            if (err && err.requestId) errorBody.requestId = err.requestId;
            if (err && err.existingStatus) errorBody.existingStatus = err.existingStatus;
            if (err && err.pendingSince) errorBody.pendingSince = err.pendingSince;
            if (err && err.ambiguousTimeout) errorBody.ambiguousTimeout = true;
        }
        const abdmStatus = err?.response?.status ?? (err?.abdmDiagnostics ? err.status : undefined);
        const abdmError = err?.response?.data ?? err?.abdmDetails;
        if (abdmStatus !== undefined) errorBody.abdmStatus = abdmStatus;
        if (abdmError !== undefined) errorBody.abdmError = abdmError;
        return res.status(httpStatus).json(errorBody);
    };

    async function generateLinkToken(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel((req.body && req.body.patientModel) || req.query.patientModel);
            const forceRefresh = Boolean(req.body && req.body.forceRefresh === true);

            const result = await linkingService.generateLinkToken({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
                forceRefresh,
            });

            const deliveryMode = result.mocked ? 'LOCAL_MOCK' : 'LIVE_GATEWAY';
            const responseStatus = result.mocked
                ? 'MOCK_ACCEPTED'
                : (result.reused ? 'REUSED' : 'GATEWAY_ACCEPTED');
            return res.status(result.reused || result.mocked ? 200 : 202).json({
                success: true,
                deliveryMode,
                responseStatus,
                ...result,
            });
        } catch (err) {
            return sendHipUpstreamError(res, err, 'link-token/generate');
        }
    }

    async function linkPatientCareContexts(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel((req.body && req.body.patientModel) || req.query.patientModel);
            const careContextRefs = Array.isArray(req.body && req.body.careContextRefs)
                ? req.body.careContextRefs
                : null;

            const result = await linkingService.linkCareContexts({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
                careContextRefs,
            });

            if (result.requested === 0) {
                return res.status(200).json({ success: true, ...result });
            }
            if (result.mocked) {
                return res.status(200).json({
                    success: true,
                    deliveryMode: 'LOCAL_MOCK',
                    responseStatus: 'MOCK_LINKED',
                    linkStatus: result.linkStatus || 'LINKED',
                    ...result,
                });
            }
            return res.status(202).json({
                success: true,
                deliveryMode: 'LIVE_GATEWAY',
                responseStatus: 'GATEWAY_ACCEPTED',
                linkStatus: (result && result.status) || 'LINK_REQUESTED',
                ...result,
            });
        } catch (err) {
            return sendHipUpstreamError(res, err, 'care-contexts/link');
        }
    }

    async function notifyContextUpdate(req, res) {
        try {
            const { referenceNumber } = req.params;
            if (!referenceNumber || !String(referenceNumber).trim()) {
                return res.status(400).json({ success: false, message: 'referenceNumber is required' });
            }

            const result = await linkingService.notifyCareContextUpdated({
                hospitalId: req.effectiveHospitalId,
                careContextReference: referenceNumber,
                date: req.body && req.body.date,
            });

            return res.status(202).json({ success: true, ...result });
        } catch (err) {
            return sendHipUpstreamError(res, err, 'care-contexts/notify');
        }
    }

    async function sendSmsDeepLink(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel((req.body && req.body.patientModel) || req.query.patientModel);
            const careContextInfo = (req.body && req.body.careContextInfo) || '';
            const phoneNo = req.body && (req.body.phoneNo ?? req.body.mobile ?? req.body.phone);

            const result = await linkingService.sendSmsDeepLink({
                hospitalId: req.effectiveHospitalId,
                patientId,
                patientModel,
                careContextInfo,
                phoneNo,
            });

            const isMock = Boolean(result && result.mocked);
            return res.status(isMock ? 200 : 202).json({
                success: true,
                responseStatus: (result && result.responseStatus) || (isMock ? 'MOCK_QUEUED' : 'GATEWAY_ACCEPTED'),
                deliveryMode: (result && result.deliveryMode) || (isMock ? 'LOCAL_MOCK' : 'LIVE_GATEWAY'),
                ...result,
            });
        } catch (err) {
            return sendHipUpstreamError(res, err, 'sms-notify');
        }
    }

    async function listConsents(req, res) {
        try {
            const { HipConsentArtefact } = getModels();
            const query = { hospitalId: req.effectiveHospitalId };
            if (req.query.status) query.status = String(req.query.status).toUpperCase().trim();
            if (req.query.abhaAddress) query.patientAbhaAddress = String(req.query.abhaAddress).toLowerCase().trim();

            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

            const [items, total] = await Promise.all([
                HipConsentArtefact.find(query)
                    .sort({ createdAt: -1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .lean(),
                HipConsentArtefact.countDocuments(query),
            ]);

            return res.json({ success: true, data: items, pagination: { page, limit, total } });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function listDataTransfers(req, res) {
        try {
            const { HipDataTransferJob } = getModels();
            const query = { hospitalId: req.effectiveHospitalId };
            if (req.query.status) query.status = String(req.query.status).toUpperCase().trim();
            if (req.query.consentId) query.consentId = String(req.query.consentId).trim();

            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

            const [items, total] = await Promise.all([
                HipDataTransferJob.find(query)
                    .sort({ createdAt: -1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .lean(),
                HipDataTransferJob.countDocuments(query),
            ]);

            return res.json({ success: true, data: items, pagination: { page, limit, total } });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function previewFhirBundle(req, res) {
        try {
            const { patientId, referenceNumber } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            if (!referenceNumber || !String(referenceNumber).trim()) {
                return res.status(400).json({ success: false, message: 'referenceNumber is required' });
            }

            const { HipCareContext } = getModels();
            const ccQuery = {
                hospitalId: req.effectiveHospitalId,
                patientId,
                referenceNumber: String(referenceNumber).trim(),
            };
            if (req.query && req.query.patientModel) {
                ccQuery.patientModel = resolvePatientModel(req.query.patientModel);
            }
            const cc = await HipCareContext.findOne(ccQuery);
            if (!cc) {
                return res.status(404).json({ success: false, code: 'CARE_CONTEXT_NOT_FOUND', message: 'Care context not found for patient' });
            }

            const hospital = await patientResolver.resolveActiveHospitalById(req.effectiveHospitalId);
            const patient = await patientResolver.resolvePatientById({
                hospitalId: req.effectiveHospitalId,
                patientId: cc.patientId,
                patientModel: cc.patientModel,
            });
            if (!patient) {
                return res.status(404).json({ success: false, code: 'PATIENT_NOT_FOUND', message: 'Patient record not found' });
            }

            const sourceRecord = await patientResolver.resolveClinicalSourceRecord({
                hospitalId: req.effectiveHospitalId,
                sourceDb: cc.sourceDb,
                sourceModel: cc.sourceModel,
                sourceRecordId: cc.sourceRecordId,
                patientId: cc.patientId,
                patientModel: cc.patientModel,
            });
            if (!sourceRecord) {
                return res.status(404).json({ success: false, code: 'SOURCE_RECORD_NOT_FOUND', message: 'Clinical source record not found' });
            }

            const bundle = await fhirBuilder.buildFhirBundleWithAttachments({
                hiType: cc.hiType,
                hospital: hospital || { _id: req.effectiveHospitalId, abdm: { hipId: cc.hipId } },
                patient,
                practitioner: {
                    name: sourceRecord.doctorName || sourceRecord.referringDoctor?.name || undefined,
                    doctorId: sourceRecord.doctorId || undefined,
                },
                sourceRecord,
                careContext: cc,
            });

            let valid = true;
            let validationErrors = [];
            try {
                fhirBuilder.validateFhirBundle(bundle, cc.hiType);
            } catch (valErr) {
                valid = false;
                validationErrors = valErr.details && valErr.details.length ? valErr.details : [valErr.message];
            }

            return res.json({
                success: true,
                valid,
                validationErrors,
                hiType: cc.hiType,
                referenceNumber: cc.referenceNumber,
                bundle,
            });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function retryDataTransfer(req, res) {
        try {
            const { transactionId } = req.params;
            if (!transactionId || !String(transactionId).trim()) {
                return res.status(400).json({ success: false, message: 'transactionId is required' });
            }

            const { HipDataTransferJob, HipConsentArtefact } = getModels();
            const job = await HipDataTransferJob.findOne({
                hospitalId: req.effectiveHospitalId,
                transactionId: String(transactionId).trim(),
            });
            if (!job) {
                return res.status(404).json({ success: false, code: 'TRANSFER_JOB_NOT_FOUND', message: 'Data transfer job not found' });
            }

            if (job.status === 'TRANSFERRED') {
                return res.status(409).json({ success: false, code: 'ALREADY_TRANSFERRED', message: 'Data transfer job already completed' });
            }

            if (job.slaDeadlineAt && Date.now() > new Date(job.slaDeadlineAt).getTime()) {
                return res.status(409).json({ success: false, code: 'SLA_EXPIRED', message: 'Data transfer SLA deadline (20 minutes) has expired' });
            }

            const artefact = await HipConsentArtefact.findOne({
                hospitalId: req.effectiveHospitalId,
                consentId: job.consentId,
            });
            const now = new Date();
            if (!artefact || artefact.status !== 'GRANTED' || (artefact.permission?.dataEraseAt && now > new Date(artefact.permission.dataEraseAt))) {
                return res.status(409).json({ success: false, code: 'CONSENT_NOT_VALID', message: 'Consent artefact is no longer GRANTED or has expired' });
            }

            const result = await dataFlowService.executeDataTransferJob({
                hospitalId: req.effectiveHospitalId,
                transactionId: job.transactionId,
            });

            if (result && result.errorCode === 'ABDM_DATA_PUSH_DISABLED') {
                return res.status(503).json({
                    success: false,
                    code: result.errorCode,
                    message: result.message,
                    transactionId: job.transactionId,
                    data: result,
                });
            }

            return res.status(200).json({
                success: true,
                transactionId: job.transactionId,
                ...result,
            });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function listPatientSmsNotifications(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel(req.query.patientModel);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
            const items = typeof linkingService.listPatientSmsNotifications === 'function'
                ? await linkingService.listPatientSmsNotifications({
                    hospitalId: req.effectiveHospitalId,
                    patientId,
                    patientModel,
                    limit,
                })
                : [];
            setNoStoreHeaders(res);
            return res.json({ success: true, data: items });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    async function addPatientClinicalRecord(req, res) {
        try {
            const { patientId } = req.params;
            if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            const patientModel = resolvePatientModel(req.body?.patientModel || req.query?.patientModel);
            const recordType = String(req.body?.recordType || '').trim();
            if (!['ImmunizationRecord', 'WellnessRecord'].includes(recordType)) {
                return res.status(400).json({ success: false, message: 'recordType must be ImmunizationRecord or WellnessRecord' });
            }

            const UserModel = require('../../models/user.model');
            const ClinicPatientModel = require('../../models/clinicPatient.model');
            const patientDoc = patientModel === 'ClinicPatient'
                ? await ClinicPatientModel.findOne({ _id: patientId, clinicId: req.effectiveHospitalId })
                : await UserModel.findOne({ _id: patientId, hospitalId: req.effectiveHospitalId });
            if (!patientDoc) {
                return res.status(404).json({ success: false, message: 'Patient not found within this facility' });
            }

            const actorId = (req.user && (req.user._id || req.user.id)) || null;
            let savedEntry = null;
            let sourceModel = '';
            let display = '';
            let recordDate = new Date();

            if (recordType === 'ImmunizationRecord') {
                const vaccineName = String(req.body?.vaccineName || '').trim();
                if (!vaccineName) {
                    return res.status(400).json({ success: false, message: 'vaccineName is required for ImmunizationRecord' });
                }
                const adminDate = req.body?.administeredAt ? new Date(req.body.administeredAt) : new Date();
                if (Number.isNaN(adminDate.getTime())) {
                    return res.status(400).json({ success: false, message: 'Invalid administeredAt date' });
                }
                const newEntry = {
                    vaccineName,
                    vaccineCode: String(req.body?.vaccineCode || '').trim(),
                    doseNumber: String(req.body?.doseNumber || '').trim(),
                    administeredAt: adminDate,
                    lotNumber: String(req.body?.lotNumber || '').trim(),
                    site: String(req.body?.site || '').trim(),
                    practitionerName: String(req.body?.practitionerName || '').trim(),
                    notes: String(req.body?.notes || '').trim(),
                    recordedBy: actorId,
                };
                patientDoc.immunizations = Array.isArray(patientDoc.immunizations) ? patientDoc.immunizations : [];
                patientDoc.immunizations.push(newEntry);
                await patientDoc.save();
                savedEntry = patientDoc.immunizations[patientDoc.immunizations.length - 1];
                sourceModel = 'ImmunizationEntry';
                display = `${vaccineName}${newEntry.doseNumber ? ` (Dose ${newEntry.doseNumber})` : ''}`;
                recordDate = adminDate;
            } else {
                const bpRaw = String(req.body?.bloodPressure || '').trim();
                const hasAnyVital = Boolean(
                    bpRaw || req.body?.systolicBP || req.body?.diastolicBP || req.body?.pulse ||
                    req.body?.temperature || req.body?.spo2 || req.body?.weight || req.body?.height ||
                    req.body?.bmi || req.body?.respiratoryRate || req.body?.bloodGlucose || req.body?.notes
                );
                if (!hasAnyVital) {
                    return res.status(400).json({ success: false, message: 'Provide at least one vital sign or wellness measurement' });
                }
                const recDate = req.body?.recordedAt ? new Date(req.body.recordedAt) : new Date();
                if (Number.isNaN(recDate.getTime())) {
                    return res.status(400).json({ success: false, message: 'Invalid recordedAt date' });
                }
                const toNum = (v) => (v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
                const newEntry = {
                    bloodPressure: bpRaw,
                    systolicBP: toNum(req.body?.systolicBP),
                    diastolicBP: toNum(req.body?.diastolicBP),
                    pulse: toNum(req.body?.pulse),
                    temperature: toNum(req.body?.temperature),
                    spo2: toNum(req.body?.spo2),
                    weight: toNum(req.body?.weight),
                    height: toNum(req.body?.height),
                    bmi: toNum(req.body?.bmi),
                    respiratoryRate: toNum(req.body?.respiratoryRate),
                    bloodGlucose: toNum(req.body?.bloodGlucose),
                    notes: String(req.body?.notes || '').trim(),
                    recordedAt: recDate,
                    recordedBy: actorId,
                };
                patientDoc.wellnessRecords = Array.isArray(patientDoc.wellnessRecords) ? patientDoc.wellnessRecords : [];
                patientDoc.wellnessRecords.push(newEntry);
                await patientDoc.save();
                savedEntry = patientDoc.wellnessRecords[patientDoc.wellnessRecords.length - 1];
                sourceModel = 'WellnessEntry';
                display = `Wellness & Vitals (${bpRaw ? `BP ${bpRaw}` : recDate.toISOString().slice(0, 10)})`;
                recordDate = recDate;
            }

            return res.status(201).json({
                success: true,
                recordType,
                sourceModel,
                sourceRecordId: String(savedEntry._id),
                recordDate: recordDate.toISOString().slice(0, 10),
                display,
                entry: savedEntry,
            });
        } catch (err) {
            return res.status(resolveHttpErrorStatus(err)).json({ success: false, code: err.code || 'HIP_ERROR', message: err.message });
        }
    }

    return {
        authorizeHipAccess,
        listPatientCareContexts,
        listPatientSourceRecords,
        createCareContext,
        getLinkTokenStatus,
        generateLinkToken,
        linkPatientCareContexts,
        notifyContextUpdate,
        listPatientSmsNotifications,
        sendSmsDeepLink,
        addPatientClinicalRecord,
        listConsents,
        listDataTransfers,
        previewFhirBundle,
        retryDataTransfer,
    };
}

const defaultController = createAbdmHipController();

module.exports = {
    createAbdmHipController,
    authorizeHipAccess,
    ...defaultController,
};
