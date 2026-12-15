'use strict';
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const defaultConfig = require('../abdm/abdm.config');
const defaultGateway = require('./hipGateway.adapter');
const {
    isMockLinkTokenEnabled,
    isMockCareContextLinkEnabled,
    isMockSmsNotifyEnabled,
    isMockPersistedLinkToken,
    hasConfiguredGatewayCredentials,
} = require('./hipGateway.adapter');
const { encryptToken } = require('../../models/abdmLinkToken.model');
const defaultPatientResolver = require('./hipPatientResolver.service');
const {
    HI_TYPES,
    formatAbdmTimestamp,
    normalizeAbhaNumber14,
    validateGenerateTokenPayload,
    validateLinkCareContextPayload,
    sanitizeAbdmText,
    sanitizeCareContextDisplay,
} = require('./hipConstants');

const HI_TYPE_PREFIX = Object.freeze({
    OPConsultation: 'OPD',
    Prescription: 'RX',
    DiagnosticReport: 'LAB',
    DischargeSummary: 'DS',
    HealthDocumentRecord: 'DOC',
    ImmunizationRecord: 'IMM',
    WellnessRecord: 'WEL',
    Invoice: 'INV',
});

const DEFAULT_LINK_TOKEN_PENDING_WINDOW_MS =
    Number(process.env.ABDM_LINK_TOKEN_PENDING_TTL_MS) > 0
        ? Number(process.env.ABDM_LINK_TOKEN_PENDING_TTL_MS)
        : 2 * 60 * 1000;
const DEFAULT_CARE_CONTEXT_PENDING_TTL_MS =
    Number(process.env.ABDM_CARE_CONTEXT_PENDING_TTL_MS) > 0
        ? Number(process.env.ABDM_CARE_CONTEXT_PENDING_TTL_MS)
        : 2 * 60 * 1000;
const DEFAULT_CARE_CONTEXT_RETRY_BASE_MS =
    process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS !== undefined && Number(process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS) >= 0
        ? Number(process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS)
        : 15 * 1000;
const MAX_CARE_CONTEXT_RETRY_BACKOFF_MS = 15 * 60 * 1000;
const DEFAULT_CARE_CONTEXT_MAX_RETRIES =
    Number(process.env.ABDM_CARE_CONTEXT_MAX_RETRIES) > 0
        ? Number(process.env.ABDM_CARE_CONTEXT_MAX_RETRIES)
        : 5;
const MAX_PENDING_REQUEST_ID_HISTORY = 10;

function isUnverifiedOrMockLinkedCareContext(cc) {
    if (!cc || typeof cc !== 'object') return true;
    const meta = cc.metadata && typeof cc.metadata === 'object' ? cc.metadata : {};
    if (meta.mockLinked === true || Boolean(meta.mockRequestId)) return true;
    if (meta.unverifiedLegacyLink === true) return true;
    if (cc.linkMethod === 'LOCAL_MOCK') return true;
    if (/^mock-/i.test(String(cc.lastRequestId || ''))) return true;
    if (cc.hipId && String(cc.hipId).trim().toUpperCase() === 'IN1234567890') return true;
    return false;
}

function computeCareContextRetryDelayMs(retryCount, baseMs = DEFAULT_CARE_CONTEXT_RETRY_BASE_MS) {
    const cleanBase = Number(baseMs);
    if (!Number.isFinite(cleanBase) || cleanBase <= 0) return 0;
    const exp = Math.min(8, Math.max(0, (Number(retryCount) || 1) - 1));
    return Math.min(MAX_CARE_CONTEXT_RETRY_BACKOFF_MS, cleanBase * (2 ** exp));
}

function computeCareContextStatusMeta(doc, {
    pendingWindowMs = DEFAULT_CARE_CONTEXT_PENDING_TTL_MS,
    maxRetries = DEFAULT_CARE_CONTEXT_MAX_RETRIES,
    nowMs = Date.now(),
} = {}) {
    const meta = doc && doc.metadata && typeof doc.metadata === 'object' ? doc.metadata : {};
    const retryCount = Math.max(0, Number(doc && doc.retryCount) || 0);
    const maxRetriesReached = retryCount >= maxRetries;
    const rawRequestedAt = doc && (doc.linkRequestedAt || (doc.linkStatus === 'LINK_REQUESTED' ? doc.updatedAt : null));
    const requestedAtMs = rawRequestedAt ? new Date(rawRequestedAt).getTime() : NaN;
    const nextRetryAtMs = doc && doc.nextRetryAt ? new Date(doc.nextRetryAt).getTime() : NaN;

    const isMockLinked = Boolean(
        meta.mockLinked === true
        || meta.mockRequestId
        || (doc && doc.linkMethod === 'LOCAL_MOCK')
        || /^mock-/i.test(String((doc && doc.lastRequestId) || ''))
    );
    const isUnverifiedLegacyLink = isUnverifiedOrMockLinkedCareContext(doc);

    const stalePending = Boolean(
        doc
        && doc.linkStatus === 'LINK_REQUESTED'
        && Number.isFinite(requestedAtMs)
        && (nowMs - requestedAtMs) >= pendingWindowMs
    );

    const retryAvailable = Boolean(
        doc && !maxRetriesReached && (
            (doc.linkStatus === 'LINK_REQUESTED' && stalePending)
            || (doc.linkStatus === 'FAILED' && (!Number.isFinite(nextRetryAtMs) || nowMs >= nextRetryAtMs))
        )
    );

    const pendingExpiresAt = (doc && doc.linkStatus === 'LINK_REQUESTED' && Number.isFinite(requestedAtMs))
        ? new Date(requestedAtMs + pendingWindowMs).toISOString()
        : null;

    const lastNotify = meta.lastContextNotify && typeof meta.lastContextNotify === 'object'
        ? meta.lastContextNotify
        : null;
    const notifyRequestedAtMs = lastNotify && lastNotify.requestedAt
        ? new Date(lastNotify.requestedAt).getTime()
        : NaN;
    const notifyStalePending = Boolean(
        lastNotify
        && lastNotify.status === 'PENDING'
        && Number.isFinite(notifyRequestedAtMs)
        && (nowMs - notifyRequestedAtMs) >= pendingWindowMs
    );

    return {
        retryAvailable,
        stalePending,
        retryCount,
        maxRetries,
        maxRetriesReached,
        nextRetryAt: Number.isFinite(nextRetryAtMs) ? new Date(nextRetryAtMs).toISOString() : null,
        linkRequestedAt: Number.isFinite(requestedAtMs) ? new Date(requestedAtMs).toISOString() : null,
        pendingExpiresAt,
        isMockLinked,
        isUnverifiedLegacyLink,
        notifyStalePending,
    };
}

function appendPendingRequestId(existingList, requestIds = []) {
    const out = [];
    const seen = new Set();
    const sources = [
        ...(Array.isArray(existingList) ? existingList : []),
        ...(Array.isArray(requestIds) ? requestIds : [requestIds]),
    ];
    for (const raw of sources) {
        const clean = raw ? String(raw).trim() : '';
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
    }
    if (out.length > MAX_PENDING_REQUEST_ID_HISTORY) {
        return out.slice(out.length - MAX_PENDING_REQUEST_ID_HISTORY);
    }
    return out;
}

function maskAbhaAddressForLog(rawAbhaAddress) {
    const str = String(rawAbhaAddress || '').trim();
    if (!str) return null;
    const atIdx = str.indexOf('@');
    if (atIdx <= 0) return '[REDACTED]';
    const local = str.slice(0, atIdx);
    const domain = str.slice(atIdx);
    return `${local.slice(0, Math.min(2, local.length))}***${domain}`;
}

function isAmbiguousGatewayTimeoutError(err) {
    if (!err) return false;
    const code = String(err.code || '').toUpperCase().trim();
    const httpStatus = (err.response && err.response.status) || err.status || null;
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
        return true;
    }
    if (httpStatus === 504) {
        return true;
    }
    // 503 with explicit message (e.g. Fix 5 ABDM Sandbox 503) is deterministic failure unless timeout phrasing
    const msg = String(err.message || '');
    if (httpStatus !== 400 && httpStatus !== 401 && httpStatus !== 403 && httpStatus !== 404 && httpStatus !== 422 && httpStatus !== 503) {
        if (/\b(?:timeout|timed out)\b/i.test(msg)) {
            return true;
        }
    }
    return false;
}

function isDuplicateLinkTokenError({ abdmCode, message } = {}) {
    if (String(abdmCode || '').toUpperCase().trim() === 'ABDM-1092') return true;
    return /duplicate\s+link\s+token/i.test(String(message || ''));
}

function getPendingStartedMs(doc) {
    if (!doc) return NaN;
    const raw = doc.activeRequestStartedAt || doc.lastRequestAttemptAt || doc.updatedAt || doc.createdAt;
    if (!raw) return NaN;
    return new Date(raw).getTime();
}

function isPendingDocActive(doc, windowMs = DEFAULT_LINK_TOKEN_PENDING_WINDOW_MS, nowMs = Date.now()) {
    if (!doc || doc.status !== 'PENDING') return false;
    if (typeof doc.isPendingActive === 'function') {
        return doc.isPendingActive(windowMs, nowMs);
    }
    const startedMs = getPendingStartedMs(doc);
    if (Number.isNaN(startedMs)) return true;
    const elapsed = nowMs - startedMs;
    return elapsed >= 0 && elapsed < windowMs;
}

function isTokenDocUsable(doc, { allowMockToken = false } = {}) {
    if (!doc || doc.status !== 'READY') return false;
    const persistedMock = isMockPersistedLinkToken(doc);
    if (!allowMockToken && persistedMock) return false;
    const notExpired = !doc.expiresAt || new Date(doc.expiresAt).getTime() > Date.now();
    if (!notExpired) return false;
    if (allowMockToken && persistedMock && doc.tokenHash) return true;
    if (typeof doc.isUsable === 'function') return doc.isUsable();
    return Boolean(doc.tokenEncrypted);
}

function buildPendingConflictError(pendingDoc, windowMs = DEFAULT_LINK_TOKEN_PENDING_WINDOW_MS) {
    const startedMs = getPendingStartedMs(pendingDoc);
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
    const remainingMs = Math.max(1000, windowMs - elapsedMs);
    const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
    const ambiguous = Boolean(pendingDoc && pendingDoc.ambiguousTimeout);
    const msg = ambiguous
        ? `Previous link token request timed out awaiting Gateway confirmation and may still be processing on ABDM (retry in ${retryAfterSeconds}s). Refresh status instead of re-sending to avoid ABDM-1092.`
        : `A 6-month link token request is already pending ABDM Gateway callback (retry in ${retryAfterSeconds}s).`;
    const err = createServiceError(msg, 409, 'LINK_TOKEN_PENDING');
    err.responseStatus = 'CONFLICT';
    err.conflictReason = ambiguous ? 'LINK_TOKEN_AMBIGUOUS_TIMEOUT' : 'LINK_TOKEN_PENDING';
    err.requestId = (pendingDoc && pendingDoc.requestId) || null;
    err.existingRequestId = (pendingDoc && pendingDoc.requestId) || null;
    err.existingStatus = 'PENDING';
    err.pendingSince = Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null;
    err.retryAfterSeconds = retryAfterSeconds;
    err.ambiguousTimeout = ambiguous;
    return err;
}

function createServiceError(message, status = 400, code = 'ABDM_HIP_ERROR') {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function getDefaultModels() {
    const {
        HipLinkToken,
        HipCareContext,
        HipSmsNotification,
    } = require('../../models/abdmHip');
    return { HipLinkToken, HipCareContext, HipSmsNotification };
}

function normalizeAbdmErrorCode(rawCode) {
    if (rawCode === undefined || rawCode === null || rawCode === '') return null;
    const str = String(rawCode).trim().replace(/[:\s]+$/g, '').toUpperCase();
    if (/^\d+$/.test(str)) return `ABDM-${str}`;
    return str;
}

function extractCallbackCorrRequestId(body) {
    if (!body || typeof body !== 'object') return null;
    const raw = (body.response && body.response.requestId) || (body.resp && body.resp.requestId) || null;
    const clean = raw ? String(raw).trim() : '';
    return clean || null;
}

function maskMobileLast4(phone10) {
    const clean = String(phone10 || '').replace(/\D/g, '').slice(-10);
    if (!clean) return '******';
    return `${'*'.repeat(Math.max(0, clean.length - 4))}${clean.slice(-4)}`;
}

function normalizeIndianMobile10(rawPhone) {
    let digits = String(rawPhone === undefined || rawPhone === null ? '' : rawPhone).replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
        digits = digits.slice(2);
    } else if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
    }
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

const AXIOS_GENERIC_STATUS_RE = /^Request failed with status code \d+$/i;

function pickDetailMessage(entry) {
    if (!entry) return '';
    if (typeof entry === 'string') return entry.trim();
    if (typeof entry === 'object') {
        const msg = (entry.error && (typeof entry.error === 'string' ? entry.error : (entry.error.message || entry.error.errorMessage || entry.error.description)))
            || entry.message
            || entry.errorMessage
            || entry.description
            || entry.detail
            || entry.title;
        if (msg) {
            return entry.field ? `${entry.field}: ${msg}` : String(msg).trim();
        }
    }
    return '';
}

function extractGatewayErrorDetails(err) {
    if (!err) return { abdmCode: null, message: null };
    const rawData = (err.response && err.response.data !== undefined)
        ? err.response.data
        : err.abdmDetails;

    let rawCode = (err && (err.abdmCode || err.code)) || null;
    let message = null;

    if (typeof rawData === 'string' && rawData.trim()) {
        message = rawData.trim();
    } else if (rawData && typeof rawData === 'object') {
        const primary = Array.isArray(rawData) ? rawData[0] : rawData;
        if (primary && typeof primary === 'object') {
            const firstErr = (Array.isArray(primary.errors) && primary.errors[0]) || primary.error || null;
            rawCode = (firstErr && typeof firstErr === 'object' && (firstErr.code || firstErr.errorCode))
                || primary.code
                || primary.errorCode
                || rawCode;

            const directMsg = (firstErr && pickDetailMessage(firstErr))
                || primary.message
                || primary.errorMessage
                || primary.description
                || primary.title;
            const detailList = Array.isArray(primary.details)
                ? primary.details.map(pickDetailMessage).filter(Boolean)
                : [];
            const detailMsg = detailList.length > 0 ? detailList.join('; ') : '';
            message = directMsg ? String(directMsg).trim() : (detailMsg || null);
        } else if (typeof primary === 'string' && primary.trim()) {
            message = primary.trim();
        }
    }

    if (!message && err.message && !AXIOS_GENERIC_STATUS_RE.test(String(err.message).trim())) {
        message = String(err.message).trim();
    }

    const abdmCode = normalizeAbdmErrorCode(rawCode) || (rawCode ? String(rawCode).trim() : null);
    return { abdmCode, message: message || null };
}

function extractGatewayErrorMessage(err) {
    if (!err) return null;
    const { message } = extractGatewayErrorDetails(err);
    if (message) return message;
    return err.message ? String(err.message) : null;
}

function enrichGatewayError(gwErr, { defaultMessage = 'ABDM gateway request failed', hipId = null } = {}) {
    const cleanHipId = hipId ? String(hipId).trim() : '';
    const { abdmCode, message } = extractGatewayErrorDetails(gwErr);
    const errCode = abdmCode || 'ABDM_GATEWAY_ERROR';
    const httpStatus = (gwErr && gwErr.response && gwErr.response.status) || (gwErr && gwErr.status) || null;

    let resolvedMsg = message;
    if (!resolvedMsg || AXIOS_GENERIC_STATUS_RE.test(resolvedMsg)) {
        const statusLabel = httpStatus ? `HTTP ${httpStatus}` : 'gateway error';
        const hipLabel = cleanHipId ? `, HIP ID: ${cleanHipId}` : '';
        resolvedMsg = `${defaultMessage} (${statusLabel}${hipLabel})`;
    }

    if (gwErr && typeof gwErr === 'object') {
        if (!gwErr.abdmCode && /^ABDM-/.test(errCode)) {
            gwErr.abdmCode = errCode;
        }
        if (cleanHipId && !gwErr.hipId) {
            gwErr.hipId = cleanHipId;
        }
        if (cleanHipId.toUpperCase() === 'IN1234567890' && !gwErr.diagnosticHint) {
            gwErr.diagnosticHint = 'Facility HIP ID is currently set to placeholder "IN1234567890", which is not registered on ABDM Gateway. Ask a Platform SuperAdmin to update the hospital HIP ID in Bridge Settings.';
        }
        try {
            gwErr.message = resolvedMsg;
        } catch (_) {
            // Preserve immutable Error instances
        }
    }

    return { errCode, errMsg: resolvedMsg };
}

async function execOne(model, query, sortObj = null) {
    if (!model || typeof model.findOne !== 'function') return null;
    let q = model.findOne(query);
    if (sortObj && q && typeof q.sort === 'function') q = q.sort(sortObj);
    return await q;
}

async function execMany(model, query, sortObj = null) {
    if (!model || typeof model.find !== 'function') return [];
    let q = model.find(query);
    if (sortObj && q && typeof q.sort === 'function') q = q.sort(sortObj);
    const res = await q;
    return Array.isArray(res) ? res : [];
}

function groupCareContextsByHiType(careContexts, patientReference, patientDisplay) {
    const byType = new Map();
    for (const cc of careContexts) {
        if (!byType.has(cc.hiType)) byType.set(cc.hiType, []);
        byType.get(cc.hiType).push({
            referenceNumber: cc.referenceNumber,
            display: cc.display,
        });
    }
    const groups = [];
    for (const [hiType, ccList] of byType.entries()) {
        groups.push({
            referenceNumber: patientReference,
            display: patientDisplay || patientReference,
            careContexts: ccList,
            hiType,
            count: ccList.length,
        });
    }
    return groups;
}

function createHipLinkingService({
    models = null,
    gateway = defaultGateway,
    patientResolver = defaultPatientResolver,
    config = defaultConfig,
    idGenerator = uuidv4,
} = {}) {
    let cachedModels = null;
    const inFlightSmsKeys = new Set();
    const inFlightLinkTokenRequests = new Map();
    const inFlightCareContextLinkKeys = new Set();
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    const resolvePendingWindowMs = () => (
        config && Number.isFinite(Number(config.linkTokenPendingTtlMs)) && Number(config.linkTokenPendingTtlMs) > 0
            ? Number(config.linkTokenPendingTtlMs)
            : DEFAULT_LINK_TOKEN_PENDING_WINDOW_MS
    );

    const resolveCareContextPendingWindowMs = () => {
        if (config && Number.isFinite(Number(config.careContextPendingTtlMs)) && Number(config.careContextPendingTtlMs) > 0) {
            return Number(config.careContextPendingTtlMs);
        }
        if (Number(process.env.ABDM_CARE_CONTEXT_PENDING_TTL_MS) > 0) {
            return Number(process.env.ABDM_CARE_CONTEXT_PENDING_TTL_MS);
        }
        return DEFAULT_CARE_CONTEXT_PENDING_TTL_MS;
    };

    const resolveCareContextRetryBaseMs = () => {
        if (config && config.careContextRetryBaseMs !== undefined && Number.isFinite(Number(config.careContextRetryBaseMs)) && Number(config.careContextRetryBaseMs) >= 0) {
            return Number(config.careContextRetryBaseMs);
        }
        if (process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS !== undefined && Number(process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS) >= 0) {
            return Number(process.env.ABDM_CARE_CONTEXT_RETRY_BASE_MS);
        }
        return DEFAULT_CARE_CONTEXT_RETRY_BASE_MS;
    };

    const resolveCareContextMaxRetries = () => (
        config && Number.isFinite(Number(config.careContextMaxRetries)) && Number(config.careContextMaxRetries) > 0
            ? Number(config.careContextMaxRetries)
            : DEFAULT_CARE_CONTEXT_MAX_RETRIES
    );

    const acquireInFlightLinkTokenLock = (keys, entry) => {
        const cleanKeys = keys.filter(Boolean);
        for (const k of cleanKeys) {
            const active = inFlightLinkTokenRequests.get(k);
            if (active) {
                throw buildPendingConflictError(
                    {
                        requestId: active.requestId || null,
                        activeRequestStartedAt: active.startedAt,
                        ambiguousTimeout: false,
                    },
                    resolvePendingWindowMs()
                );
            }
        }
        for (const k of cleanKeys) {
            inFlightLinkTokenRequests.set(k, entry);
        }
        return () => {
            for (const k of cleanKeys) {
                if (inFlightLinkTokenRequests.get(k) === entry) {
                    inFlightLinkTokenRequests.delete(k);
                }
            }
        };
    };

    /**
     * Step 1: Register or idempotently upsert a single care context for a finalized clinical record.
     * Never downgrades an already LINKED or LINK_REQUESTED care context.
     */
    async function createOrUpsertCareContext({
        hospitalId,
        patientId,
        patientModel = 'User',
        hiType,
        sourceDb = 'master',
        sourceModel,
        sourceRecordId,
        recordDate,
        display,
        metadata = {},
    } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required', 400, 'VALIDATION_ERROR');
        if (!patientId) throw createServiceError('patientId is required', 400, 'VALIDATION_ERROR');
        if (!HI_TYPES.includes(hiType)) {
            throw createServiceError(`Unsupported hiType: '${hiType}'`, 400, 'INVALID_HI_TYPE');
        }
        if (!sourceModel || !sourceRecordId) {
            throw createServiceError('sourceModel and sourceRecordId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            const err = createServiceError(
                'ABDM is not enabled or HIP ID is missing for this facility',
                409,
                'ABDM_NOT_ENABLED'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'ABDM_NOT_ENABLED';
            throw err;
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }

        const parsedDate = recordDate ? new Date(recordDate) : new Date();
        if (Number.isNaN(parsedDate.getTime())) {
            throw createServiceError('Invalid recordDate provided', 400, 'VALIDATION_ERROR');
        }

        const shortPrefix = sourceModel === 'ClinicalVisit' ? 'CV' : (HI_TYPE_PREFIX[hiType] || 'REC');
        const referenceNumber = `CC-${shortPrefix}-${String(sourceRecordId).trim()}`;
        const defaultLabel = `${hiType} - ${parsedDate.toISOString().slice(0, 10)}`;
        const safeDisplay = sanitizeCareContextDisplay(display || defaultLabel);

        const { HipCareContext } = getModels();
        const existing = await execOne(HipCareContext, { hospitalId, referenceNumber });

        if (existing) {
            // Preserve existing linkStatus (never downgrade LINKED or LINK_REQUESTED)
            existing.display = safeDisplay;
            existing.recordDate = parsedDate;
            existing.patientReference = patient.patientReference;
            if (!existing.abhaAddress && patient.abhaAddress) {
                existing.abhaAddress = patient.abhaAddress;
            }
            if (metadata && typeof metadata === 'object' && Object.keys(metadata).length > 0) {
                existing.metadata = { ...(existing.metadata || {}), ...metadata };
            }
            await existing.save();
            return { careContext: existing, created: false };
        }

        const createdDoc = await HipCareContext.create({
            hospitalId,
            hipId: hospital.abdm.hipId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            patientReference: patient.patientReference,
            referenceNumber,
            display: safeDisplay,
            hiType,
            sourceDb,
            sourceModel: String(sourceModel).trim(),
            sourceRecordId: String(sourceRecordId).trim(),
            recordDate: parsedDate,
            linkStatus: 'CREATED',
            linkMethod: null,
            abhaAddress: patient.abhaAddress || null,
            metadata: metadata && typeof metadata === 'object' ? metadata : {},
        });

        return { careContext: createdDoc, created: true };
    }

    /**
     * Step 2: Generate (or reuse an existing 180-day READY) HIP Link Token for a verified ABHA patient.
     */
    async function generateLinkToken({
        hospitalId,
        patientId,
        patientModel = 'User',
        forceRefresh = false,
    } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            const err = createServiceError(
                'ABDM is not enabled or HIP ID is missing for this facility',
                409,
                'ABDM_NOT_ENABLED'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'ABDM_NOT_ENABLED';
            throw err;
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }
        if (!patient.abhaVerified || !patient.abhaAddress) {
            throw createServiceError('Patient does not have a verified ABHA address', 400, 'ABHA_NOT_VERIFIED');
        }

        const { HipLinkToken } = getModels();
        const allowMockToken = isMockLinkTokenEnabled(config);
        const pendingWindowMs = resolvePendingWindowMs();
        const normalizedAbhaAddress = String(patient.abhaAddress || '').trim().toLowerCase();

        if (!forceRefresh) {
            const existingReady = await execOne(
                HipLinkToken,
                { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, status: 'READY' },
                { issuedAt: -1, updatedAt: -1 }
            );
            if (isTokenDocUsable(existingReady, { allowMockToken })) {
                return {
                    reused: true,
                    status: 'READY',
                    tokenStatus: 'READY',
                    issuedAt: existingReady.issuedAt || null,
                    expiresAt: existingReady.expiresAt || null,
                    abhaAddress: existingReady.abhaAddress || patient.abhaAddress,
                };
            }
            if (existingReady && existingReady.expiresAt && new Date(existingReady.expiresAt).getTime() <= Date.now()) {
                await HipLinkToken.findOneAndUpdate(
                    { _id: existingReady._id, hospitalId, status: 'READY' },
                    { $set: { status: 'EXPIRED', expiredAt: new Date() } },
                    { new: true }
                ).catch(() => {});
            }
        }

        const tokenPayload = {
            abhaNumber: patient.abhaNumber ? normalizeAbhaNumber14(patient.abhaNumber) : patient.abhaNumber,
            abhaAddress: normalizedAbhaAddress,
            name: String(patient.name || '').trim(),
            gender: String(patient.gender || '').trim().toUpperCase(),
            yearOfBirth: Number.isFinite(Number(patient.yearOfBirth)) ? Math.trunc(Number(patient.yearOfBirth)) : patient.yearOfBirth,
        };
        validateGenerateTokenPayload(tokenPayload);

        const requestId = idGenerator();
        const startedAt = new Date();
        const releaseLock = acquireInFlightLinkTokenLock(
            [
                `patient:${String(hospitalId)}:${patient.patientModel}:${String(patient.patientId)}`,
                normalizedAbhaAddress ? `abha:${String(hospitalId)}:${normalizedAbhaAddress}` : null,
            ],
            { requestId, startedAt }
        );

        try {
            const existingDoc = await execOne(
                HipLinkToken,
                { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                { updatedAt: -1 }
            );
            const otherPendingByAbha = normalizedAbhaAddress
                ? await execOne(
                    HipLinkToken,
                    { hospitalId, abhaAddress: normalizedAbhaAddress, status: 'PENDING' },
                    { updatedAt: -1 }
                )
                : null;

            const activePendingCandidate = (existingDoc && existingDoc.status === 'PENDING')
                ? existingDoc
                : otherPendingByAbha;

            if (activePendingCandidate && isPendingDocActive(activePendingCandidate, pendingWindowMs)) {
                throw buildPendingConflictError(activePendingCandidate, pendingWindowMs);
            }

            const existingReadyUsableLive = Boolean(
                existingDoc &&
                !allowMockToken &&
                isTokenDocUsable(existingDoc, { allowMockToken: false })
            );

            if (allowMockToken) {
                const mockTtlDays = Number(HipLinkToken.DEFAULT_LINK_TOKEN_TTL_DAYS) || 180;
                const mockTtlMs = Number(HipLinkToken.DEFAULT_LINK_TOKEN_TTL_MS) || (mockTtlDays * 24 * 60 * 60 * 1000);
                const issuedAt = new Date();
                const expiresAt = new Date(issuedAt.getTime() + mockTtlMs);
                const mockPlainToken = `mock-abdm-link-token-${requestId}`;
                const tokenHash = crypto.createHash('sha256').update(mockPlainToken, 'utf8').digest('hex');

                let tokenEncrypted = null;
                try {
                    tokenEncrypted = encryptToken(mockPlainToken);
                } catch (encErr) {
                    console.warn(
                        '[ABDM-HIP LinkToken] [MOCK MODE] Skipping token encryption for local persistence:',
                        encErr.message
                    );
                }

                const nextMockPendingIds = appendPendingRequestId(
                    existingDoc && existingDoc.pendingRequestIds,
                    [existingDoc && existingDoc.requestId, requestId]
                );

                await HipLinkToken.findOneAndUpdate(
                    { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                    {
                        $set: {
                            hospitalId,
                            hipId: hospital.abdm.hipId,
                            patientId: patient.patientId,
                            patientModel: patient.patientModel,
                            abhaNumber: patient.abhaNumber || null,
                            abhaAddress: patient.abhaAddress,
                            requestId,
                            pendingRequestIds: nextMockPendingIds,
                            activeRequestStartedAt: null,
                            lastRequestAttemptAt: issuedAt,
                            ambiguousTimeout: false,
                            tokenHash,
                            tokenEncrypted,
                            encryptionVersion: 'v2',
                            issuedAt,
                            expiresAt,
                            revokedAt: null,
                            expiredAt: null,
                            status: 'READY',
                            error: { code: null, message: null },
                        },
                    },
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );

                console.log(
                    '[ABDM-HIP LinkToken] [MOCK MODE] Skipping outbound ABDM Sandbox generate-token call (ABDM_MOCK_LINK_TOKEN=true, NODE_ENV=%s)',
                    String(process.env.NODE_ENV || 'development'),
                    {
                        hospitalId: String(hospitalId),
                        hipId: hospital.abdm.hipId,
                        patientId: String(patient.patientId),
                        patientModel: patient.patientModel,
                        abhaAddress: maskAbhaAddressForLog(patient.abhaAddress),
                        requestId,
                        issuedAt: issuedAt.toISOString(),
                        expiresAt: expiresAt.toISOString(),
                        mocked: true,
                    }
                );

                return {
                    reused: false,
                    mocked: true,
                    note: 'Local development mock link token returned (ABDM_MOCK_LINK_TOKEN=true); outbound ABDM Sandbox call skipped.',
                    status: 'READY',
                    tokenStatus: 'READY',
                    token: mockPlainToken,
                    linkToken: mockPlainToken,
                    requestId,
                    hipId: hospital.abdm.hipId,
                    issuedAt: issuedAt.toISOString(),
                    expiresAt: expiresAt.toISOString(),
                    ttlDays: mockTtlDays,
                    abhaAddress: patient.abhaAddress,
                    abhaNumber: patient.abhaNumber,
                };
            }

            const priorReadySnapshot = existingReadyUsableLive
                ? {
                    requestId: existingDoc.requestId,
                    tokenHash: existingDoc.tokenHash,
                    tokenEncrypted: existingDoc.tokenEncrypted,
                    encryptionVersion: existingDoc.encryptionVersion,
                    issuedAt: existingDoc.issuedAt,
                    expiresAt: existingDoc.expiresAt,
                }
                : null;
            const priorStalePendingSnapshot = (existingDoc && existingDoc.status === 'PENDING')
                ? {
                    requestId: existingDoc.requestId,
                    activeRequestStartedAt: existingDoc.activeRequestStartedAt,
                    ambiguousTimeout: Boolean(existingDoc.ambiguousTimeout),
                }
                : null;

            const nextPendingRequestIds = appendPendingRequestId(
                existingDoc && existingDoc.pendingRequestIds,
                [existingDoc && existingDoc.requestId, requestId]
            );
            const pendingSetFields = {
                hospitalId,
                hipId: hospital.abdm.hipId,
                patientId: patient.patientId,
                patientModel: patient.patientModel,
                abhaNumber: patient.abhaNumber || null,
                abhaAddress: patient.abhaAddress,
                requestId,
                pendingRequestIds: nextPendingRequestIds,
                activeRequestStartedAt: startedAt,
                lastRequestAttemptAt: startedAt,
                ambiguousTimeout: false,
                revokedAt: null,
                expiredAt: null,
                status: 'PENDING',
                error: { code: null, message: null },
            };
            if (!priorReadySnapshot) {
                pendingSetFields.tokenHash = null;
                pendingSetFields.tokenEncrypted = null;
                pendingSetFields.issuedAt = null;
                pendingSetFields.expiresAt = null;
            }

            let lockedPendingDoc = null;
            if (existingDoc) {
                const atomicFilter = existingDoc.status === 'PENDING'
                    ? {
                        _id: existingDoc._id,
                        hospitalId,
                        status: 'PENDING',
                        requestId: existingDoc.requestId,
                    }
                    : {
                        _id: existingDoc._id,
                        hospitalId,
                        status: { $ne: 'PENDING' },
                    };
                lockedPendingDoc = await HipLinkToken.findOneAndUpdate(
                    atomicFilter,
                    { $set: pendingSetFields },
                    { new: true }
                );
                if (!lockedPendingDoc) {
                    const latest = await execOne(
                        HipLinkToken,
                        { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                        { updatedAt: -1 }
                    );
                    throw buildPendingConflictError(latest || existingDoc, pendingWindowMs);
                }
            } else {
                try {
                    lockedPendingDoc = await HipLinkToken.findOneAndUpdate(
                        { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                        { $set: pendingSetFields },
                        { upsert: true, new: true, setDefaultsOnInsert: true }
                    );
                } catch (upsertErr) {
                    if (upsertErr && upsertErr.code === 11000) {
                        const latest = await execOne(
                            HipLinkToken,
                            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                            { updatedAt: -1 }
                        );
                        throw buildPendingConflictError(latest, pendingWindowMs);
                    }
                    throw upsertErr;
                }
            }

            try {
                await gateway.generateLinkToken({
                    hipId: hospital.abdm.hipId,
                    body: tokenPayload,
                    requestId,
                });
            } catch (gwErr) {
                const { abdmCode, message } = extractGatewayErrorDetails(gwErr);
                const isAmbiguousTimeout = isAmbiguousGatewayTimeoutError(gwErr);
                const isDuplicate1092 = isDuplicateLinkTokenError({ abdmCode, message });

                if (isAmbiguousTimeout) {
                    await HipLinkToken.findOneAndUpdate(
                        { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                        {
                            $set: {
                                status: 'PENDING',
                                ambiguousTimeout: true,
                                error: {
                                    code: 'GATEWAY_TIMEOUT',
                                    message: String(message || gwErr.message || 'ABDM Gateway timeout; awaiting delayed callback').slice(0, 300),
                                },
                            },
                        }
                    ).catch(() => {});
                    if (gwErr && typeof gwErr === 'object') {
                        gwErr.status = gwErr.status || 504;
                        gwErr.code = gwErr.code || 'GATEWAY_TIMEOUT';
                        gwErr.ambiguousTimeout = true;
                        gwErr.retryAfterSeconds = Math.ceil(pendingWindowMs / 1000);
                    }
                    throw gwErr;
                }

                if (isDuplicate1092) {
                    if (priorReadySnapshot) {
                        await HipLinkToken.findOneAndUpdate(
                            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                            {
                                $set: {
                                    status: 'READY',
                                    requestId: priorReadySnapshot.requestId,
                                    tokenHash: priorReadySnapshot.tokenHash,
                                    tokenEncrypted: priorReadySnapshot.tokenEncrypted,
                                    encryptionVersion: priorReadySnapshot.encryptionVersion || 'v2',
                                    issuedAt: priorReadySnapshot.issuedAt,
                                    expiresAt: priorReadySnapshot.expiresAt,
                                    activeRequestStartedAt: null,
                                    ambiguousTimeout: false,
                                    error: { code: null, message: null },
                                },
                            }
                        ).catch(() => {});
                    } else if (priorStalePendingSnapshot && priorStalePendingSnapshot.requestId) {
                        await HipLinkToken.findOneAndUpdate(
                            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                            {
                                $set: {
                                    status: 'PENDING',
                                    requestId: priorStalePendingSnapshot.requestId,
                                    activeRequestStartedAt: priorStalePendingSnapshot.activeRequestStartedAt || startedAt,
                                    ambiguousTimeout: priorStalePendingSnapshot.ambiguousTimeout,
                                    error: {
                                        code: 'ABDM-1092',
                                        message: String(message || 'Duplicate Link token request').slice(0, 300),
                                    },
                                },
                            }
                        ).catch(() => {});
                    } else {
                        await HipLinkToken.findOneAndUpdate(
                            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                            {
                                $set: {
                                    status: 'FAILED',
                                    activeRequestStartedAt: null,
                                    ambiguousTimeout: false,
                                    error: {
                                        code: 'ABDM-1092',
                                        message: String(message || 'Duplicate Link token request').slice(0, 300),
                                    },
                                },
                            }
                        ).catch(() => {});
                    }

                    if (gwErr && typeof gwErr === 'object') {
                        gwErr.status = 409;
                        gwErr.code = 'ABDM-1092';
                        gwErr.abdmCode = 'ABDM-1092';
                        gwErr.hipId = gwErr.hipId || hospital.abdm.hipId;
                        gwErr.responseStatus = 'CONFLICT';
                        gwErr.conflictReason = 'ABDM_DUPLICATE_LINK_TOKEN';
                        gwErr.diagnosticHint = gwErr.diagnosticHint || 'ABDM Gateway already has an active or recent link token request for this patient ABHA address. Wait for callback or refresh token status before retrying.';
                        try {
                            gwErr.message = message || 'Duplicate Link token request';
                        } catch (_) {
                            // ignore immutable error message
                        }
                    }
                    throw gwErr;
                }

                if (priorReadySnapshot) {
                    await HipLinkToken.findOneAndUpdate(
                        { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                        {
                            $set: {
                                status: 'READY',
                                requestId: priorReadySnapshot.requestId,
                                tokenHash: priorReadySnapshot.tokenHash,
                                tokenEncrypted: priorReadySnapshot.tokenEncrypted,
                                encryptionVersion: priorReadySnapshot.encryptionVersion || 'v2',
                                issuedAt: priorReadySnapshot.issuedAt,
                                expiresAt: priorReadySnapshot.expiresAt,
                                activeRequestStartedAt: null,
                                ambiguousTimeout: false,
                                error: { code: null, message: null },
                            },
                        }
                    ).catch(() => {});
                } else {
                    await HipLinkToken.findOneAndUpdate(
                        { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                        {
                            $set: {
                                status: 'FAILED',
                                activeRequestStartedAt: null,
                                ambiguousTimeout: false,
                                error: {
                                    code: String(abdmCode || gwErr.code || 'GATEWAY_ERROR').slice(0, 64),
                                    message: String(message || gwErr.message || 'Gateway link-token request failed').slice(0, 300),
                                },
                            },
                        }
                    ).catch(() => {});
                }
                throw gwErr;
            }

            return {
                reused: false,
                status: 'PENDING',
                tokenStatus: 'PENDING',
                requestId,
                issuedAt: priorReadySnapshot ? priorReadySnapshot.issuedAt : null,
                expiresAt: priorReadySnapshot ? priorReadySnapshot.expiresAt : null,
                abhaAddress: patient.abhaAddress,
            };
        } finally {
            releaseLock();
        }
    }

    /**
     * Step 3: Callback handler for `/v3/hip/token/on-generate-token`.
     */
    async function handleOnGenerateToken({ hospitalId, hipId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        const abhaAddress = body.abhaAddress ? String(body.abhaAddress).toLowerCase().trim() : null;
        const plainToken = body.linkToken || body.token || null;
        const err = body.error || null;

        const { HipLinkToken } = getModels();
        let tokenDoc = corrRequestId
            ? await execOne(HipLinkToken, { hospitalId, requestId: corrRequestId })
            : null;
        if (!tokenDoc && corrRequestId) {
            tokenDoc = await execOne(HipLinkToken, { hospitalId, pendingRequestIds: corrRequestId });
        }
        if (!tokenDoc && corrRequestId) {
            const hospitalDocs = await execMany(HipLinkToken, { hospitalId });
            tokenDoc = hospitalDocs.find(
                (doc) => Array.isArray(doc.pendingRequestIds) && doc.pendingRequestIds.includes(corrRequestId)
            ) || null;
        }
        if (!tokenDoc && abhaAddress) {
            tokenDoc = await execOne(HipLinkToken, { hospitalId, abhaAddress, status: 'PENDING' }, { updatedAt: -1 });
        }
        if (!tokenDoc) {
            return { handled: false, result: 'TOKEN_RECORD_NOT_FOUND' };
        }

        const isCurrentRequest = Boolean(!corrRequestId || tokenDoc.requestId === corrRequestId);
        const alreadyUsableReady = isTokenDocUsable(tokenDoc, { allowMockToken: isMockLinkTokenEnabled(config) });

        if (err || !plainToken) {
            if (alreadyUsableReady && !isCurrentRequest) {
                return {
                    handled: true,
                    ignored: true,
                    reason: 'STALE_ERROR_CALLBACK_IGNORED',
                    status: tokenDoc.status,
                };
            }
            if (!isCurrentRequest && tokenDoc.status === 'PENDING') {
                return {
                    handled: true,
                    ignored: true,
                    reason: 'STALE_ERROR_CALLBACK_IGNORED',
                    status: tokenDoc.status,
                };
            }
            if (alreadyUsableReady) {
                return {
                    handled: true,
                    ignored: true,
                    reason: 'STALE_ERROR_CALLBACK_IGNORED',
                    status: tokenDoc.status,
                };
            }

            tokenDoc.status = 'FAILED';
            tokenDoc.activeRequestStartedAt = null;
            tokenDoc.ambiguousTimeout = false;
            tokenDoc.error = {
                code: normalizeAbdmErrorCode(err && err.code) || 'ABDM-1056',
                message: String((err && err.message) || 'No linkToken returned by ABDM gateway').slice(0, 300),
            };
            await tokenDoc.save();
            return { handled: true, status: 'FAILED', error: tokenDoc.error };
        }

        const incomingHash = crypto.createHash('sha256').update(String(plainToken).trim(), 'utf8').digest('hex');
        if (alreadyUsableReady && tokenDoc.tokenHash === incomingHash) {
            return {
                handled: true,
                duplicate: true,
                status: 'READY',
                expiresAt: tokenDoc.expiresAt,
                requestId: tokenDoc.requestId,
            };
        }
        if (alreadyUsableReady && !isCurrentRequest) {
            return {
                handled: true,
                ignored: true,
                reason: 'STALE_CALLBACK_IGNORED_NEWER_READY',
                status: 'READY',
                expiresAt: tokenDoc.expiresAt,
                requestId: tokenDoc.requestId,
            };
        }

        tokenDoc.encryptLinkToken(String(plainToken));
        if (corrRequestId) {
            tokenDoc.requestId = corrRequestId;
            tokenDoc.pendingRequestIds = appendPendingRequestId(tokenDoc.pendingRequestIds, corrRequestId);
        }
        tokenDoc.activeRequestStartedAt = null;
        tokenDoc.ambiguousTimeout = false;
        tokenDoc.expiredAt = null;
        if (hipId) tokenDoc.hipId = hipId;
        if (abhaAddress && !tokenDoc.abhaAddress) tokenDoc.abhaAddress = abhaAddress;
        await tokenDoc.save();

        return {
            handled: true,
            status: 'READY',
            expiresAt: tokenDoc.expiresAt,
            requestId: tokenDoc.requestId,
        };
    }

    /**
     * Step 4: Submit unlinked care contexts grouped by singular `hiType` to `/hip/v3/link/carecontext`.
     * Transitions care contexts ONLY to LINK_REQUESTED (never LINKED on HTTP 202).
     */
    async function linkCareContexts({
        hospitalId,
        patientId,
        patientModel = 'User',
        careContextRefs = null,
    } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            const err = createServiceError(
                'ABDM is not enabled or HIP ID is missing for this facility',
                409,
                'ABDM_NOT_ENABLED'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'ABDM_NOT_ENABLED';
            throw err;
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }
        if (!patient.abhaVerified || !patient.abhaAddress) {
            throw createServiceError('Patient does not have a verified ABHA address', 400, 'ABHA_NOT_VERIFIED');
        }

        const { HipLinkToken, HipCareContext } = getModels();
        const tokenDoc = await execOne(
            HipLinkToken,
            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, status: 'READY' },
            { issuedAt: -1, updatedAt: -1 }
        );
        const mockCareContextLink = isMockCareContextLinkEnabled(config);
        const persistedMockToken = isMockPersistedLinkToken(tokenDoc);
        const liveCredentialsConfigured = hasConfiguredGatewayCredentials(config);
        if (!mockCareContextLink && persistedMockToken && liveCredentialsConfigured) {
            throw createServiceError(
                'Stored HIP link token was simulated in Local Mock Mode and cannot be used with live ABDM Gateway. Click Force Refresh Token to generate a real ABDM link token.',
                409,
                'LINK_TOKEN_REQUIRED'
            );
        }
        const tokenNotExpired = Boolean(
            tokenDoc && (!tokenDoc.expiresAt || new Date(tokenDoc.expiresAt).getTime() > Date.now())
        );
        const mockUsable = Boolean(
            mockCareContextLink &&
            tokenDoc &&
            tokenDoc.status === 'READY' &&
            tokenNotExpired &&
            tokenDoc.tokenHash
        );
        const standardUsable = Boolean(
            tokenDoc && typeof tokenDoc.isUsable === 'function' && tokenDoc.isUsable()
        );

        if (!tokenDoc || (!standardUsable && !mockUsable)) {
            throw createServiceError(
                'Valid ABDM link token is required before linking care contexts; invoke generateLinkToken first',
                409,
                'LINK_TOKEN_REQUIRED'
            );
        }

        let decryptedLinkToken = standardUsable ? tokenDoc.decryptLinkToken() : null;
        if (!decryptedLinkToken && mockUsable) {
            decryptedLinkToken = `mock-abdm-link-token-${tokenDoc.requestId || 'local'}`;
        }
        if (!mockCareContextLink && liveCredentialsConfigured && typeof decryptedLinkToken === 'string' && decryptedLinkToken.startsWith('mock-abdm-link-token-')) {
            throw createServiceError(
                'Stored HIP link token was simulated in Local Mock Mode and cannot be used with live ABDM Gateway. Click Force Refresh Token to generate a real ABDM link token.',
                409,
                'LINK_TOKEN_REQUIRED'
            );
        }
        if (!decryptedLinkToken) {
            throw createServiceError('Unable to decrypt ABDM link token', 409, 'LINK_TOKEN_REQUIRED');
        }

        const ccQuery = {
            hospitalId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
        };
        if (Array.isArray(careContextRefs) && careContextRefs.length > 0) {
            ccQuery.referenceNumber = { $in: careContextRefs.map((r) => String(r).trim()) };
        }

        const inFlightLockKey = `${String(hospitalId)}:${patient.patientModel}:${String(patient.patientId)}`;
        if (inFlightCareContextLinkKeys.has(inFlightLockKey)) {
            const err = createServiceError(
                'A care context linking request is already in progress for this patient. Please wait before retrying.',
                409,
                'CARE_CONTEXT_LINK_PENDING'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'CARE_CONTEXT_LINK_IN_FLIGHT';
            err.retryAfterSeconds = 5;
            throw err;
        }
        inFlightCareContextLinkKeys.add(inFlightLockKey);

        try {
            const pendingWindowMs = resolveCareContextPendingWindowMs();
            const retryBaseMs = resolveCareContextRetryBaseMs();
            const maxRetries = resolveCareContextMaxRetries();
            const nowMs = Date.now();

            const candidateDocs = await execMany(HipCareContext, ccQuery, { recordDate: 1 });
            let activePendingCount = 0;
            let earliestPendingRemainingMs = pendingWindowMs;
            let coolingDownCount = 0;
            let earliestCooldownRemainingMs = Infinity;
            let maxRetryBlockedCount = 0;

            const contexts = [];
            for (const doc of candidateDocs) {
                const statusMeta = computeCareContextStatusMeta(doc, {
                    pendingWindowMs,
                    maxRetries,
                    nowMs,
                });

                if (doc.linkStatus === 'CREATED') {
                    contexts.push(doc);
                    continue;
                }
                if (!mockCareContextLink && doc.linkStatus === 'LINKED' && statusMeta.isUnverifiedLegacyLink) {
                    contexts.push(doc);
                    continue;
                }
                if (doc.linkStatus === 'LINK_REQUESTED') {
                    if (statusMeta.stalePending && !statusMeta.maxRetriesReached) {
                        contexts.push(doc);
                    } else if (statusMeta.maxRetriesReached) {
                        maxRetryBlockedCount += 1;
                    } else {
                        activePendingCount += 1;
                        const startedMs = statusMeta.linkRequestedAt ? new Date(statusMeta.linkRequestedAt).getTime() : nowMs;
                        const rem = Math.max(1000, pendingWindowMs - Math.max(0, nowMs - startedMs));
                        if (rem < earliestPendingRemainingMs) earliestPendingRemainingMs = rem;
                    }
                    continue;
                }
                if (doc.linkStatus === 'FAILED') {
                    if (statusMeta.maxRetriesReached) {
                        maxRetryBlockedCount += 1;
                    } else if (!statusMeta.nextRetryAt || nowMs >= new Date(statusMeta.nextRetryAt).getTime()) {
                        contexts.push(doc);
                    } else {
                        coolingDownCount += 1;
                        const rem = Math.max(1000, new Date(statusMeta.nextRetryAt).getTime() - nowMs);
                        if (rem < earliestCooldownRemainingMs) earliestCooldownRemainingMs = rem;
                    }
                }
            }

            if (contexts.length === 0) {
                if (activePendingCount > 0) {
                    const retryAfterSeconds = Math.max(1, Math.ceil(earliestPendingRemainingMs / 1000));
                    const err = createServiceError(
                        `Care context linking is already awaiting ABDM callback (${activePendingCount} pending). Retry in ${retryAfterSeconds}s if no callback arrives.`,
                        409,
                        'CARE_CONTEXT_LINK_PENDING'
                    );
                    err.responseStatus = 'CONFLICT';
                    err.conflictReason = 'CARE_CONTEXT_LINK_PENDING';
                    err.retryAfterSeconds = retryAfterSeconds;
                    throw err;
                }
                if (coolingDownCount > 0) {
                    const retryAfterSeconds = Math.max(1, Math.ceil(earliestCooldownRemainingMs / 1000));
                    const err = createServiceError(
                        `Care context linking retry is in backoff cooldown. Retry in ${retryAfterSeconds}s.`,
                        409,
                        'CARE_CONTEXT_RETRY_COOLDOWN'
                    );
                    err.responseStatus = 'CONFLICT';
                    err.conflictReason = 'CARE_CONTEXT_RETRY_COOLDOWN';
                    err.retryAfterSeconds = retryAfterSeconds;
                    throw err;
                }
                if (maxRetryBlockedCount > 0) {
                    const err = createServiceError(
                        `Care context linking reached maximum retry limit (${maxRetries}). Refresh clinical records or inspect Gateway logs before retrying.`,
                        409,
                        'CARE_CONTEXT_MAX_RETRIES'
                    );
                    err.responseStatus = 'CONFLICT';
                    err.conflictReason = 'CARE_CONTEXT_MAX_RETRIES';
                    throw err;
                }
                return {
                    accepted: false,
                    status: 'NO_CARE_CONTEXTS',
                    requested: 0,
                    careContextRefs: [],
                };
            }

            const patientGroups = groupCareContextsByHiType(contexts, patient.patientReference, patient.name);
            const body = {
                abhaNumber: patient.abhaNumber ? normalizeAbhaNumber14(patient.abhaNumber) : patient.abhaNumber,
                abhaAddress: String(patient.abhaAddress || '').trim().toLowerCase(),
                patient: patientGroups,
            };
            validateLinkCareContextPayload(body);

            const requestId = idGenerator();
            const sentRefs = contexts.map((c) => c.referenceNumber);

            if (isMockCareContextLinkEnabled(config)) {
                const now = new Date();
                await HipCareContext.updateMany(
                    { hospitalId, referenceNumber: { $in: sentRefs } },
                    {
                        $set: {
                            linkStatus: 'LINKED',
                            linkMethod: 'HIP_INITIATED',
                            linkedAt: now,
                            lastRequestId: requestId,
                            linkRequestedAt: null,
                            retryCount: 0,
                            nextRetryAt: null,
                            abhaAddress: patient.abhaAddress,
                            'metadata.mockLinked': true,
                            'metadata.mockRequestId': requestId,
                            error: { code: null, message: null },
                        },
                    }
                );

                tokenDoc.lastUsedAt = now;
                await tokenDoc.save();

                console.log(
                    '[ABDM-HIP LinkCareContext] [MOCK MODE] Skipping outbound ABDM Sandbox link/carecontext call (NODE_ENV=%s)',
                    String(process.env.NODE_ENV || 'development'),
                    {
                        hospitalId: String(hospitalId),
                        hipId: hospital.abdm.hipId,
                        patientId: String(patient.patientId),
                        patientModel: patient.patientModel,
                        abhaAddress: maskAbhaAddressForLog(patient.abhaAddress),
                        requestId,
                        linked: sentRefs.length,
                        careContextRefs: sentRefs,
                        linkedAt: now.toISOString(),
                        mocked: true,
                    }
                );

                return {
                    accepted: true,
                    mocked: true,
                    note: 'Local development mock care context linking completed; outbound ABDM Sandbox link call skipped.',
                    status: 'LINKED',
                    linkStatus: 'LINKED',
                    linkMethod: 'HIP_INITIATED',
                    linkedAt: now.toISOString(),
                    requestId,
                    requested: sentRefs.length,
                    linked: sentRefs.length,
                    careContextRefs: sentRefs,
                };
            }

            // Persist LINK_REQUESTED and request correlation IDs BEFORE outbound Gateway call
            // so fast async /on_carecontext callbacks arriving before HTTP return correlate safely.
            const requestStartedAt = new Date();
            for (const doc of contexts) {
                const nextPendingIds = appendPendingRequestId(
                    doc.pendingRequestIds,
                    [doc.lastRequestId, requestId]
                );
                await HipCareContext.findOneAndUpdate(
                    { hospitalId, referenceNumber: doc.referenceNumber },
                    {
                        $set: {
                            linkStatus: 'LINK_REQUESTED',
                            lastRequestId: requestId,
                            pendingRequestIds: nextPendingIds,
                            linkRequestedAt: requestStartedAt,
                            nextRetryAt: null,
                            abhaAddress: patient.abhaAddress,
                            'metadata.mockLinked': false,
                            'metadata.ambiguousTimeout': false,
                            error: { code: null, message: null },
                        },
                    }
                );
            }

            let gwRes = null;
            try {
                gwRes = await gateway.linkCareContext({
                    hipId: hospital.abdm.hipId,
                    linkToken: decryptedLinkToken,
                    body,
                    requestId,
                });
            } catch (gwErr) {
                enrichGatewayError(gwErr, {
                    defaultMessage: 'Care-context linking gateway request failed',
                    hipId: hospital.abdm.hipId,
                });
                const { abdmCode, message } = extractGatewayErrorDetails(gwErr);
                const sanitizedCode = String(abdmCode || gwErr.code || 'GATEWAY_ERROR').slice(0, 64);
                const sanitizedMsg = String(message || gwErr.message || 'Care-context linking gateway request failed').slice(0, 300);
                const isAmbiguousTimeout = isAmbiguousGatewayTimeoutError(gwErr);

                const latestDocs = await execMany(HipCareContext, {
                    hospitalId,
                    referenceNumber: { $in: sentRefs },
                });
                const failAt = new Date();
                for (const latestDoc of latestDocs) {
                    // Never clobber a callback that already confirmed LINKED during the HTTP call
                    if (latestDoc.linkStatus === 'LINKED' && !isUnverifiedOrMockLinkedCareContext(latestDoc)) {
                        continue;
                    }
                    if (isAmbiguousTimeout) {
                        await HipCareContext.findOneAndUpdate(
                            { hospitalId, referenceNumber: latestDoc.referenceNumber, linkStatus: 'LINK_REQUESTED' },
                            {
                                $set: {
                                    'metadata.ambiguousTimeout': true,
                                    error: {
                                        code: 'GATEWAY_TIMEOUT',
                                        message: sanitizedMsg,
                                    },
                                },
                            }
                        ).catch(() => {});
                    } else {
                        const nextRetryCount = (Number(latestDoc.retryCount) || 0) + 1;
                        const delayMs = computeCareContextRetryDelayMs(nextRetryCount, retryBaseMs);
                        const nextRetryAt = delayMs > 0 ? new Date(failAt.getTime() + delayMs) : null;
                        await HipCareContext.findOneAndUpdate(
                            { hospitalId, referenceNumber: latestDoc.referenceNumber, linkStatus: 'LINK_REQUESTED' },
                            {
                                $set: {
                                    linkStatus: 'FAILED',
                                    retryCount: nextRetryCount,
                                    nextRetryAt,
                                    'metadata.ambiguousTimeout': false,
                                    error: {
                                        code: sanitizedCode,
                                        message: sanitizedMsg,
                                    },
                                },
                            }
                        ).catch(() => {});
                    }
                }
                throw gwErr;
            }

            const sentRequestId = (gwRes && gwRes.requestId) || requestId;
            if (sentRequestId && sentRequestId !== requestId) {
                const currentDocs = await execMany(HipCareContext, {
                    hospitalId,
                    referenceNumber: { $in: sentRefs },
                });
                for (const latestDoc of currentDocs) {
                    if (latestDoc.linkStatus === 'LINKED' && !isUnverifiedOrMockLinkedCareContext(latestDoc)) {
                        continue;
                    }
                    const nextIds = appendPendingRequestId(latestDoc.pendingRequestIds, [sentRequestId]);
                    await HipCareContext.findOneAndUpdate(
                        { hospitalId, referenceNumber: latestDoc.referenceNumber, linkStatus: 'LINK_REQUESTED' },
                        {
                            $set: {
                                lastRequestId: sentRequestId,
                                pendingRequestIds: nextIds,
                            },
                        }
                    );
                }
            }

            tokenDoc.lastUsedAt = new Date();
            await tokenDoc.save();

            const finalDocs = await execMany(HipCareContext, {
                hospitalId,
                referenceNumber: { $in: sentRefs },
            });
            const allConfirmedLinked = finalDocs.length > 0 && finalDocs.every(
                (d) => d.linkStatus === 'LINKED' && !isUnverifiedOrMockLinkedCareContext(d)
            );

            return {
                accepted: true,
                status: allConfirmedLinked ? 'LINKED' : 'LINK_REQUESTED',
                requestId: sentRequestId,
                requested: sentRefs.length,
                careContextRefs: sentRefs,
            };
        } finally {
            inFlightCareContextLinkKeys.delete(inFlightLockKey);
        }
    }

    /**
     * Step 5: Callback handler for `/v3/link/on_carecontext`.
     * Strictly tenant-scoped by `{ hospitalId, lastRequestId }`.
     */
    async function handleOnCareContextLinked({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID', updated: 0 };
        }

        const { HipCareContext, HipLinkToken } = getModels();
        let matchedContexts = await execMany(HipCareContext, { hospitalId, lastRequestId: corrRequestId });
        if (matchedContexts.length === 0) {
            const hospitalContexts = await execMany(HipCareContext, { hospitalId });
            matchedContexts = hospitalContexts.filter(
                (doc) => Array.isArray(doc.pendingRequestIds) && doc.pendingRequestIds.includes(corrRequestId)
            );
        }
        if (matchedContexts.length === 0) {
            return { handled: true, result: 'NO_MATCHING_CONTEXTS', matched: 0, updated: 0 };
        }

        const errObj = body.error || null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && !/success|ok|accepted|linked/i.test(statusText);
        const now = new Date();

        if (!errObj && !explicitFailure) {
            let updatedCount = 0;
            for (const doc of matchedContexts) {
                const alreadyVerifiedLinked = doc.linkStatus === 'LINKED' && !isUnverifiedOrMockLinkedCareContext(doc);
                doc.linkStatus = 'LINKED';
                doc.linkMethod = 'HIP_INITIATED';
                doc.linkedAt = doc.linkedAt || now;
                doc.retryCount = 0;
                doc.nextRetryAt = null;
                doc.error = { code: null, message: null };
                doc.metadata = {
                    ...(doc.metadata || {}),
                    mockLinked: false,
                    ambiguousTimeout: false,
                    callbackVerifiedAt: (doc.metadata && doc.metadata.callbackVerifiedAt) || now.toISOString(),
                    confirmedRequestId: corrRequestId,
                };
                await doc.save();
                if (!alreadyVerifiedLinked) updatedCount += 1;
            }
            return {
                handled: true,
                result: 'LINKED',
                matched: matchedContexts.length,
                updated: updatedCount,
            };
        }

        const errCode = normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999';
        const errMsg = String((errObj && errObj.message) || statusText || 'Care context linking failed').slice(0, 300);

        // Official ABDM HIE-CM v3 docs define ABDM-1056 in linking as "This care context has been already linked".
        // Fail closed if the Gateway message explicitly reports an invalid/expired token or transaction ID.
        const isExplicitTokenOrTxnFailure = /(invalid\s*(transaction|link)\s*(id|token|ref)|link\s*token.*expired|transaction.*expired)/i.test(errMsg);
        if (errCode === 'ABDM-1056' && !isExplicitTokenOrTxnFailure) {
            for (const doc of matchedContexts) {
                doc.linkStatus = 'LINKED';
                doc.linkMethod = 'HIP_INITIATED';
                doc.linkedAt = doc.linkedAt || now;
                doc.retryCount = 0;
                doc.nextRetryAt = null;
                doc.error = { code: null, message: null };
                doc.metadata = {
                    ...(doc.metadata || {}),
                    mockLinked: false,
                    ambiguousTimeout: false,
                    reconciledFrom: 'ABDM-1056',
                    reconciledAt: now.toISOString(),
                    callbackVerifiedAt: (doc.metadata && doc.metadata.callbackVerifiedAt) || now.toISOString(),
                };
                await doc.save();
            }
            return {
                handled: true,
                result: 'LINKED',
                reconciledFrom: 'ABDM-1056',
                matched: matchedContexts.length,
                updated: matchedContexts.length,
            };
        }

        if (errCode === 'ABDM-1026' || errCode === 'ABDM-1038' || (errCode === 'ABDM-1056' && isExplicitTokenOrTxnFailure)) {
            const patientKeys = new Map();
            for (const c of matchedContexts) {
                patientKeys.set(`${c.patientId}:${c.patientModel}`, {
                    patientId: c.patientId,
                    patientModel: c.patientModel,
                });
            }
            for (const pKey of patientKeys.values()) {
                const tok = await execOne(
                    HipLinkToken,
                    {
                        hospitalId,
                        patientId: pKey.patientId,
                        patientModel: pKey.patientModel,
                        status: { $in: ['READY', 'PENDING'] },
                    },
                    { updatedAt: -1 }
                );
                if (tok) {
                    if (errCode === 'ABDM-1026' || errCode === 'ABDM-1056') {
                        tok.status = 'EXPIRED';
                        tok.error = { code: errCode, message: errMsg };
                    } else {
                        tok.status = 'REVOKED';
                        tok.revokedAt = now;
                        tok.error = { code: 'ABDM-1038', message: errMsg };
                    }
                    await tok.save();
                }
            }
        }

        const retryBaseMs = resolveCareContextRetryBaseMs();
        let failedCount = 0;
        let staleIgnoredCount = 0;
        for (const doc of matchedContexts) {
            const isVerifiedLinked = doc.linkStatus === 'LINKED' && !isUnverifiedOrMockLinkedCareContext(doc);
            const supersededByNewerRequest = Boolean(
                doc.lastRequestId
                && doc.lastRequestId !== corrRequestId
                && doc.linkStatus === 'LINK_REQUESTED'
            );
            if (isVerifiedLinked || supersededByNewerRequest) {
                staleIgnoredCount += 1;
                continue;
            }
            const nextRetryCount = (Number(doc.retryCount) || 0) + 1;
            const delayMs = computeCareContextRetryDelayMs(nextRetryCount, retryBaseMs);
            doc.linkStatus = 'FAILED';
            doc.retryCount = nextRetryCount;
            doc.nextRetryAt = delayMs > 0 ? new Date(now.getTime() + delayMs) : null;
            doc.error = { code: errCode, message: errMsg };
            doc.metadata = {
                ...(doc.metadata || {}),
                ambiguousTimeout: false,
            };
            await doc.save();
            failedCount += 1;
        }

        if (failedCount === 0 && staleIgnoredCount > 0) {
            return {
                handled: true,
                ignored: true,
                reason: 'STALE_ERROR_CALLBACK_IGNORED',
                matched: matchedContexts.length,
                updated: 0,
            };
        }

        return {
            handled: true,
            result: 'FAILED',
            errorCode: errCode,
            matched: matchedContexts.length,
            updated: failedCount,
        };
    }

    /**
     * Step 6A: Notify gateway when new clinical data is added to an existing LINKED care context.
     */
    async function notifyCareContextUpdated({ hospitalId, careContextReference, date } = {}) {
        if (!hospitalId || !careContextReference) {
            throw createServiceError('hospitalId and careContextReference are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            const err = createServiceError(
                'ABDM is not enabled or HIP ID is missing for this facility',
                409,
                'ABDM_NOT_ENABLED'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'ABDM_NOT_ENABLED';
            throw err;
        }

        const { HipCareContext } = getModels();
        const cc = await execOne(HipCareContext, {
            hospitalId,
            referenceNumber: String(careContextReference).trim(),
        });
        if (!cc) {
            throw createServiceError('Care context not found for this facility', 404, 'CARE_CONTEXT_NOT_FOUND');
        }
        if (cc.linkStatus !== 'LINKED') {
            throw createServiceError('Care context must be LINKED before sending context/notify', 409, 'CARE_CONTEXT_NOT_LINKED');
        }
        if (isUnverifiedOrMockLinkedCareContext(cc)) {
            const err = createServiceError(
                'Care context link was simulated locally or is unverified with ABDM Gateway. Re-link this care context with ABDM Gateway before sending context/notify.',
                409,
                'UNVERIFIED_CARE_CONTEXT_LINK'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'UNVERIFIED_CARE_CONTEXT_LINK';
            throw err;
        }

        const pendingWindowMs = resolveCareContextPendingWindowMs();
        const retryBaseMs = resolveCareContextRetryBaseMs();
        const prevNotify = cc.metadata && cc.metadata.lastContextNotify && typeof cc.metadata.lastContextNotify === 'object'
            ? cc.metadata.lastContextNotify
            : null;
        if (prevNotify && prevNotify.status === 'PENDING') {
            const requestedAtMs = prevNotify.requestedAt ? new Date(prevNotify.requestedAt).getTime() : NaN;
            const elapsedMs = Number.isFinite(requestedAtMs) ? Date.now() - requestedAtMs : 0;
            if (elapsedMs >= 0 && elapsedMs < pendingWindowMs) {
                const retryAfterSeconds = Math.max(1, Math.ceil((pendingWindowMs - elapsedMs) / 1000));
                const err = createServiceError(
                    `A context update notification is already pending acknowledgement for this care context (retry in ${retryAfterSeconds}s).`,
                    409,
                    'CARE_CONTEXT_NOTIFY_PENDING'
                );
                err.responseStatus = 'CONFLICT';
                err.conflictReason = 'CARE_CONTEXT_NOTIFY_PENDING';
                err.retryAfterSeconds = retryAfterSeconds;
                throw err;
            }
        }
        if (prevNotify && prevNotify.status === 'FAILED' && prevNotify.nextRetryAt) {
            const nextAtMs = new Date(prevNotify.nextRetryAt).getTime();
            if (Number.isFinite(nextAtMs) && Date.now() < nextAtMs) {
                const retryAfterSeconds = Math.max(1, Math.ceil((nextAtMs - Date.now()) / 1000));
                const err = createServiceError(
                    `Context update notification retry cooldown active (retry in ${retryAfterSeconds}s).`,
                    409,
                    'CARE_CONTEXT_NOTIFY_COOLDOWN'
                );
                err.responseStatus = 'CONFLICT';
                err.conflictReason = 'CARE_CONTEXT_NOTIFY_COOLDOWN';
                err.retryAfterSeconds = retryAfterSeconds;
                throw err;
            }
        }

        let patient = null;
        if (!cc.abhaAddress) {
            patient = await patientResolver.resolvePatientById({
                hospitalId,
                patientId: cc.patientId,
                patientModel: cc.patientModel,
            });
        }
        const abhaAddress = cc.abhaAddress || (patient && patient.abhaAddress);
        if (!abhaAddress) {
            throw createServiceError('Patient ABHA address is missing on linked care context', 409, 'ABHA_ADDRESS_MISSING');
        }

        const requestId = idGenerator();
        const requestedAtIso = new Date().toISOString();
        const notifyBody = {
            notification: {
                patient: { id: abhaAddress },
                careContext: {
                    patientReference: cc.patientReference,
                    careContextReference: cc.referenceNumber,
                },
                hiTypes: [cc.hiType],
                date: formatAbdmTimestamp(date || new Date()),
                hip: { id: hospital.abdm.hipId },
            },
        };

        // Persist lastNotifyRequestId + PENDING status BEFORE outbound Gateway call
        // so early /links/context/on-notify callbacks resolve without race conditions.
        const pendingNotifyRequestIds = appendPendingRequestId(
            cc.metadata && cc.metadata.pendingNotifyRequestIds,
            [cc.lastNotifyRequestId, requestId]
        );
        cc.lastNotifyRequestId = requestId;
        cc.metadata = {
            ...(cc.metadata || {}),
            pendingNotifyRequestIds,
            lastContextNotify: {
                status: 'PENDING',
                requestId,
                requestedAt: requestedAtIso,
                retryCount: Number(prevNotify && prevNotify.retryCount) || 0,
                nextRetryAt: null,
                error: null,
                acknowledgedAt: null,
            },
        };
        await cc.save();

        let gwRes = null;
        try {
            gwRes = await gateway.notifyContextUpdated({
                hipId: hospital.abdm.hipId,
                body: notifyBody,
                requestId,
            });
        } catch (gwErr) {
            enrichGatewayError(gwErr, {
                defaultMessage: 'Context update notification gateway request failed',
                hipId: hospital.abdm.hipId,
            });
            const { abdmCode, message } = extractGatewayErrorDetails(gwErr);
            const sanitizedCode = String(abdmCode || gwErr.code || 'GATEWAY_ERROR').slice(0, 64);
            const sanitizedMsg = String(message || gwErr.message || 'Context update notification gateway request failed').slice(0, 300);

            const latest = await execOne(HipCareContext, {
                hospitalId,
                referenceNumber: cc.referenceNumber,
            }).catch(() => null);
            const targetDoc = latest || cc;
            const latestNotify = targetDoc.metadata && targetDoc.metadata.lastContextNotify;
            if (!(latestNotify && latestNotify.requestId === requestId && latestNotify.status === 'ACKNOWLEDGED')) {
                const nextRetryCount = (Number(prevNotify && prevNotify.retryCount) || 0) + 1;
                const delayMs = computeCareContextRetryDelayMs(nextRetryCount, retryBaseMs);
                // Strictly preserve linkStatus='LINKED' — only record notify failure in metadata
                targetDoc.linkStatus = 'LINKED';
                targetDoc.metadata = {
                    ...(targetDoc.metadata || {}),
                    lastContextNotify: {
                        status: 'FAILED',
                        requestId,
                        requestedAt: requestedAtIso,
                        failedAt: new Date().toISOString(),
                        retryCount: nextRetryCount,
                        nextRetryAt: delayMs > 0 ? new Date(Date.now() + delayMs).toISOString() : null,
                        error: {
                            code: sanitizedCode,
                            message: sanitizedMsg,
                        },
                        acknowledgedAt: null,
                    },
                };
                await targetDoc.save().catch(() => {});
            }
            throw gwErr;
        }

        const sentRequestId = (gwRes && gwRes.requestId) || requestId;
        if (sentRequestId && sentRequestId !== requestId) {
            const latest = await execOne(HipCareContext, {
                hospitalId,
                referenceNumber: cc.referenceNumber,
            }).catch(() => null);
            if (latest) {
                const latestNotify = latest.metadata && latest.metadata.lastContextNotify;
                const updatedIds = appendPendingRequestId(
                    latest.metadata && latest.metadata.pendingNotifyRequestIds,
                    [sentRequestId]
                );
                latest.lastNotifyRequestId = sentRequestId;
                latest.metadata = {
                    ...(latest.metadata || {}),
                    pendingNotifyRequestIds: updatedIds,
                    lastContextNotify: (latestNotify && latestNotify.status === 'ACKNOWLEDGED')
                        ? latestNotify
                        : {
                            ...(latestNotify || {}),
                            status: 'PENDING',
                            requestId: sentRequestId,
                            requestedAt: requestedAtIso,
                        },
                };
                await latest.save();
            }
        }

        return {
            accepted: true,
            status: 'NOTIFY_REQUESTED',
            requestId: sentRequestId,
            careContextReference: cc.referenceNumber,
        };
    }

    /**
     * Step 6B: Callback handler for `/v3/hip/links/context/on-notify`.
     */
    async function handleOnContextNotify({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID' };
        }

        const { HipCareContext } = getModels();
        let cc = await execOne(HipCareContext, { hospitalId, lastNotifyRequestId: corrRequestId });
        if (!cc) {
            const hospitalContexts = await execMany(HipCareContext, { hospitalId });
            cc = hospitalContexts.find(
                (doc) => doc.metadata && Array.isArray(doc.metadata.pendingNotifyRequestIds) && doc.metadata.pendingNotifyRequestIds.includes(corrRequestId)
            ) || null;
        }
        if (!cc) {
            return { handled: true, result: 'NO_MATCHING_CONTEXT' };
        }

        const existingNotify = cc.metadata && cc.metadata.lastContextNotify && typeof cc.metadata.lastContextNotify === 'object'
            ? cc.metadata.lastContextNotify
            : null;
        if (existingNotify && existingNotify.requestId === corrRequestId && existingNotify.status === 'ACKNOWLEDGED') {
            return {
                handled: true,
                duplicate: true,
                result: 'ACKNOWLEDGED',
                careContextReference: cc.referenceNumber,
            };
        }

        const rawErr = body.error || null;
        const hasErrObj = Boolean(
            rawErr && (
                typeof rawErr === 'string'
                || (typeof rawErr === 'object' && (rawErr.code !== undefined && rawErr.code !== null || rawErr.message))
            )
        );
        const errObj = hasErrObj ? (typeof rawErr === 'string' ? { message: rawErr } : rawErr) : null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && /error|fail/i.test(statusText);
        const failed = Boolean(errObj || explicitFailure);

        if (failed && cc.lastNotifyRequestId && cc.lastNotifyRequestId !== corrRequestId && existingNotify && existingNotify.status === 'ACKNOWLEDGED') {
            return {
                handled: true,
                ignored: true,
                reason: 'STALE_ERROR_CALLBACK_IGNORED',
                careContextReference: cc.referenceNumber,
            };
        }

        const retryBaseMs = resolveCareContextRetryBaseMs();
        const nextRetryCount = failed ? ((Number(existingNotify && existingNotify.retryCount) || 0) + 1) : 0;
        const delayMs = failed ? computeCareContextRetryDelayMs(nextRetryCount, retryBaseMs) : 0;

        cc.metadata = {
            ...(cc.metadata || {}),
            lastContextNotify: {
                status: failed ? 'FAILED' : 'ACKNOWLEDGED',
                requestId: corrRequestId,
                requestedAt: (existingNotify && existingNotify.requestedAt) || new Date().toISOString(),
                retryCount: nextRetryCount,
                nextRetryAt: (failed && delayMs > 0) ? new Date(Date.now() + delayMs).toISOString() : null,
                error: failed
                    ? {
                        code: normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999',
                        message: String((errObj && errObj.message) || statusText || 'Notify failed').slice(0, 300),
                    }
                    : null,
                acknowledgedAt: new Date().toISOString(),
            },
        };
        await cc.save();

        return {
            handled: true,
            result: failed ? 'FAILED' : 'ACKNOWLEDGED',
            careContextReference: cc.referenceNumber,
        };
    }

    /**
     * Step 7A: Trigger ABDM SMS deep-link invitation (`POST /hip/v3/link/patient/links/sms/notify2`).
     */
    async function sendSmsDeepLink({ hospitalId, patientId, patientModel = 'User', careContextInfo, phoneNo = null, mobile = null } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            const err = createServiceError(
                'ABDM is not enabled or HIP ID is missing for this facility',
                409,
                'ABDM_NOT_ENABLED'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'ABDM_NOT_ENABLED';
            throw err;
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }

        const overrideRaw = (phoneNo !== undefined && phoneNo !== null && String(phoneNo).trim() !== '')
            ? phoneNo
            : mobile;
        const rawPhone = (overrideRaw !== undefined && overrideRaw !== null && String(overrideRaw).trim() !== '')
            ? overrideRaw
            : patient.phone;
        const phone10 = normalizeIndianMobile10(rawPhone);
        if (!phone10) {
            throw createServiceError(
                'Valid 10-digit Indian patient mobile number is required for SMS deep link',
                400,
                'PHONE_REQUIRED'
            );
        }

        const phoneE164 = `+91${phone10}`;
        const phoneNoMasked = maskMobileLast4(phone10);
        const safeHipName = sanitizeAbdmText(hospital.name, 255, 'Medical365 Facility');
        const safeCareContextInfo = sanitizeCareContextDisplay(careContextInfo || `${safeHipName} Health Records`);
        const requestId = idGenerator();

        const { HipSmsNotification } = getModels();
        const smsDedupKey = `${String(hospitalId)}:${String(patient.patientId)}:${phone10}`;
        if (inFlightSmsKeys.has(smsDedupKey)) {
            const err = createServiceError(
                'An SMS deep-link notification is already being dispatched for this patient mobile number',
                409,
                'SMS_NOTIFY_DUPLICATE'
            );
            err.responseStatus = 'CONFLICT';
            err.conflictReason = 'SMS_NOTIFY_IN_FLIGHT';
            throw err;
        }
        inFlightSmsKeys.add(smsDedupKey);
        try {

        const recentRequested = await execOne(
            HipSmsNotification,
            {
                hospitalId,
                patientId: patient.patientId,
                phoneNoMasked,
                status: 'REQUESTED',
            },
            { notifiedAt: -1 }
        );
        if (recentRequested && recentRequested.notifiedAt) {
            const elapsedMs = Date.now() - new Date(recentRequested.notifiedAt).getTime();
            if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < 30 * 1000) {
                const retryAfterSeconds = Math.max(1, Math.ceil((30 * 1000 - elapsedMs) / 1000));
                const err = createServiceError(
                    `An SMS deep-link notification was already queued for this number within the last 30 seconds (retry in ${retryAfterSeconds}s)`,
                    409,
                    'SMS_NOTIFY_DUPLICATE'
                );
                err.responseStatus = 'CONFLICT';
                err.conflictReason = 'SMS_NOTIFY_COOLDOWN';
                err.retryAfterSeconds = retryAfterSeconds;
                err.existingRequestId = recentRequested.requestId || null;
                err.existingStatus = recentRequested.status || 'REQUESTED';
                throw err;
            }
        }

        const buildMockSmsResult = async (existingDoc = null) => {
            const now = new Date();
            if (existingDoc) {
                existingDoc.status = 'MOCKED';
                existingDoc.error = { code: null, message: null };
                existingDoc.notifiedAt = now;
                await existingDoc.save();
            } else {
                await HipSmsNotification.create({
                    hospitalId,
                    hipId: hospital.abdm.hipId,
                    patientId: patient.patientId,
                    patientModel: patient.patientModel,
                    requestId,
                    phoneNoMasked,
                    careContextInfo: safeCareContextInfo,
                    status: 'MOCKED',
                    error: { code: null, message: null },
                    notifiedAt: now,
                });
            }

            console.log(
                '[ABDM-HIP SmsDeepLink] [MOCK MODE] Skipping outbound ABDM Sandbox sms/notify2 call (NODE_ENV=%s)',
                String(process.env.NODE_ENV || 'development'),
                {
                    hospitalId: String(hospitalId),
                    hipId: hospital.abdm.hipId,
                    patientId: String(patient.patientId),
                    patientModel: patient.patientModel,
                    requestId,
                    phoneNoMasked,
                    mocked: true,
                    deliveryMode: 'LOCAL_MOCK',
                }
            );

            return {
                accepted: false,
                mocked: true,
                deliveryMode: 'LOCAL_MOCK',
                responseStatus: 'MOCK_QUEUED',
                requestId,
                status: 'MOCKED',
                phoneNoMasked,
                message: 'Local Mock Mode active — SMS deep-link simulated locally (NO SMS sent via ABDM Gateway)',
            };
        };

        if (isMockSmsNotifyEnabled(config)) {
            return await buildMockSmsResult();
        }

        const smsDoc = await HipSmsNotification.create({
            hospitalId,
            hipId: hospital.abdm.hipId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            requestId,
            phoneNoMasked,
            careContextInfo: safeCareContextInfo,
            status: 'REQUESTED',
            notifiedAt: new Date(),
        });

        let gwRes = null;
        try {
            gwRes = await gateway.sendSmsNotify({
                hipId: hospital.abdm.hipId,
                requestId,
                body: {
                    notification: {
                        phoneNo: phoneE164,
                        hip: {
                            id: hospital.abdm.hipId,
                            name: safeHipName,
                        },
                    },
                },
            });
        } catch (gwErr) {
            const { errCode, errMsg } = enrichGatewayError(gwErr, {
                defaultMessage: 'SMS deep-link gateway request failed',
                hipId: hospital.abdm.hipId,
            });
            if (gwErr) {
                gwErr.responseStatus = 'GATEWAY_FAILED';
                gwErr.deliveryMode = 'LIVE_GATEWAY';
            }
            smsDoc.status = 'FAILED';
            smsDoc.error = {
                code: String(errCode).slice(0, 64),
                message: String(errMsg).slice(0, 300),
            };
            smsDoc.notifiedAt = new Date();
            try {
                await smsDoc.save();
            } catch (_) {
                // Preserve original gateway error if DB status update fails
            }
            throw gwErr;
        }

        if (gwRes && gwRes.mocked) {
            return await buildMockSmsResult(smsDoc);
        }

        return {
            accepted: true,
            mocked: false,
            deliveryMode: 'LIVE_GATEWAY',
            responseStatus: 'GATEWAY_ACCEPTED',
            gatewayStatus: (gwRes && gwRes.status) || 202,
            requestId,
            status: smsDoc.status,
            phoneNoMasked,
            message: 'SMS deep-link queued with ABDM Gateway — awaiting delivery callback',
        };
        } finally {
            inFlightSmsKeys.delete(smsDedupKey);
        }
    }

    /**
     * Step 7B: Callback handler for `/v3/hip/patients/sms/on-notify`.
     */
    async function handleOnSmsNotify({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID' };
        }

        const { HipSmsNotification } = getModels();
        const smsDoc = await execOne(HipSmsNotification, { hospitalId, requestId: corrRequestId });
        if (!smsDoc) {
            return { handled: true, result: 'NO_MATCHING_NOTIFICATION' };
        }

        const rawErr = body.error || null;
        const hasErrObj = Boolean(
            rawErr && (
                typeof rawErr === 'string'
                || (typeof rawErr === 'object' && (rawErr.code !== undefined && rawErr.code !== null || rawErr.message))
            )
        );
        const errObj = hasErrObj ? (typeof rawErr === 'string' ? { message: rawErr } : rawErr) : null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && /error|fail/i.test(statusText);

        if (errObj || explicitFailure) {
            smsDoc.status = 'FAILED';
            smsDoc.error = {
                code: normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999',
                message: String((errObj && errObj.message) || statusText || 'SMS deep-link notification failed').slice(0, 300),
            };
        } else {
            smsDoc.status = 'ACKNOWLEDGED';
            smsDoc.error = { code: null, message: null };
        }
        smsDoc.notifiedAt = new Date();
        await smsDoc.save();

        return {
            handled: true,
            result: smsDoc.status,
            requestId: corrRequestId,
        };
    }

    async function listPatientSmsNotifications({ hospitalId, patientId, patientModel = 'User', limit = 25 } = {}) {
        if (!hospitalId || !patientId) return [];
        const { HipSmsNotification } = getModels();
        const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
        const q = HipSmsNotification.find({ hospitalId, patientId, patientModel });
        if (q && typeof q.sort === 'function') q.sort({ createdAt: -1 });
        if (q && typeof q.limit === 'function') q.limit(safeLimit);
        if (q && typeof q.lean === 'function') return await q.lean();
        const docs = await q;
        return Array.isArray(docs) ? docs : [];
    }

    return {
        createOrUpsertCareContext,
        generateLinkToken,
        handleOnGenerateToken,
        linkCareContexts,
        handleOnCareContextLinked,
        notifyCareContextUpdated,
        handleOnContextNotify,
        sendSmsDeepLink,
        handleOnSmsNotify,
        listPatientSmsNotifications,
    };
}

const defaultService = createHipLinkingService();

module.exports = {
    createHipLinkingService,
    extractGatewayErrorDetails,
    extractGatewayErrorMessage,
    enrichGatewayError,
    computeCareContextStatusMeta,
    isUnverifiedOrMockLinkedCareContext,
    ...defaultService,
};
