'use strict';
/**
 * m3.dataflow.service.js — ABDM HIE-CM v3 Milestone 3 (M3-D) Health Information Request & Tracking Orchestration.
 *
 * Security & Boundary Invariants:
 * - Verified M3-E Fidelius Cryptography: Generates Wei25519 Curve25519 keyMaterial strictly through verified
 *   m3.crypto.service.js (or explicit test harness provider), NEVER substitutes RFC 7748 X25519 or placeholders, and
 *   ALWAYS fails closed (503 M3E_CRYPTO_BLOCKED) if ABDM_M3_FIDELIUS_ENABLED=false or key encryption is unavailable.
 * - Pre-Gateway Persistence & Atomic Quota Reservation: Atomically reserves HI repeat/cooldown quota on the artefact
 *   and stores HealthInfoRequest (INITIATED) + EPHEMERAL_KEY_VAULT (AES-256-GCM encrypted) BEFORE Gateway dispatch.
 * - Never marks RECEIVED/COMPLETED on Gateway request submission or acknowledgement callbacks.
 * - M3-E boundary stores decrypted verified payloads encrypted at rest (M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1) and stops
 *   before M3-F FHIR parsing; receipt preparation fails closed until M3-F verified AbdmM3RetrievedRecord storage.
 * - Live Sandbox Swagger protocol alignment (hiStatus VALID/OK, statusResponses/careContextStatus) remains pending M3-H.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Hospital = require('../../../models/hospital.model');
const AbdmM3ConsentArtefact = require('../../../models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../../../models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../../../models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const AbdmLinkToken = require('../../../models/abdmLinkToken.model');
const AbdmWorkerLock = require('../../../models/abdmWorkerLock.model');
const abdmRedisStore = require('../abdm.redisStore');
const m3Config = require('./m3.config');
const m3Crypto = require('./m3.crypto.service');
const m3Validation = require('./m3.validation');
const m3Gateway = require('./m3.gateway.service');

const ALLOWED_PUSH_MEDIA_TYPES = new Set(['application/fhir+json', 'application/json']);
const FREQUENCY_UNIT_MS = Object.freeze({
    HOUR: 60 * 60 * 1000,
    DAY: 24 * 60 * 60 * 1000,
    WEEK: 7 * 24 * 60 * 60 * 1000,
    MONTH: 30 * 24 * 60 * 60 * 1000,
});
const hiQuotaLocks = new Map();

function hasLiveOrMockedQuery(Model, methodName) {
    if (!Model || typeof Model[methodName] !== 'function') return false;
    if (mongoose.connection && mongoose.connection.readyState === 1) return true;
    return Model[methodName] !== mongoose.Model[methodName];
}

async function withHiQuotaLock(lockKey, fn) {
    const prev = hiQuotaLocks.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise((r) => { release = r; });
    const tail = prev.then(() => current, () => current);
    hiQuotaLocks.set(lockKey, tail);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (hiQuotaLocks.get(lockKey) === tail) {
            hiQuotaLocks.delete(lockKey);
        }
    }
}

async function reserveHealthInfoQuotaSlot({
    hospitalId,
    artefact,
    existingCount,
    maxAllowedFetches,
    cooldownMs,
    now,
}) {
    const lockKey = `${String(hospitalId)}:${String(artefact._id)}`;
    return withHiQuotaLock(lockKey, async () => {
        const cooldownCutoff = new Date(now.getTime() - cooldownMs);
        const atomicCap = Math.max(0, maxAllowedFetches - Math.max(0, existingCount - Number(artefact.activeFetchCount || 0)));
        const previousLastHiRequestAt = artefact && artefact.lastHiRequestAt
            ? new Date(artefact.lastHiRequestAt)
            : null;

        if (hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'findOneAndUpdate')) {
            const quotaFilter = {
                _id: artefact._id,
                hospitalId,
                status: 'GRANTED',
                revokedAt: null,
                'permission.dataEraseAt': { $gt: now },
                $and: [
                    {
                        $or: [
                            { activeFetchCount: { $exists: false } },
                            { activeFetchCount: null },
                            { activeFetchCount: { $lt: atomicCap } },
                        ],
                    },
                    {
                        $or: [
                            { lastHiRequestAt: { $exists: false } },
                            { lastHiRequestAt: null },
                            { activeFetchCount: { $lte: 0 } },
                            { lastHiRequestAt: { $lte: cooldownCutoff } },
                        ],
                    },
                ],
            };
            const reserved = await AbdmM3ConsentArtefact.findOneAndUpdate(
                quotaFilter,
                {
                    $inc: { activeFetchCount: 1 },
                    $set: { lastHiRequestAt: now },
                },
                { new: true }
            );
            return {
                reserved: Boolean(reserved),
                usedAtomicDb: true,
                reservedAt: now,
                previousLastHiRequestAt,
            };
        }

        // Single-process serialized fallback when findOneAndUpdate is not mocked (offline unit stubs)
        const latestFetches = await AbdmM3HealthInfoRequest.find({
            hospitalId,
            consentArtefactRef: artefact._id,
            status: { $ne: 'FAILED' },
        }).select('createdAt status').sort({ createdAt: -1 }).lean();
        const freshCount = Math.max(
            Array.isArray(latestFetches) ? latestFetches.length : 0,
            Number(artefact.activeFetchCount || 0)
        );
        if (freshCount >= maxAllowedFetches) {
            return { reserved: false, usedAtomicDb: false, reason: 'QUOTA_EXHAUSTED' };
        }
        const latestAt = latestFetches && latestFetches[0] && latestFetches[0].createdAt
            ? new Date(latestFetches[0].createdAt)
            : (artefact.lastHiRequestAt ? new Date(artefact.lastHiRequestAt) : null);
        if (freshCount > 0 && latestAt && !Number.isNaN(latestAt.getTime()) && latestAt.getTime() > cooldownCutoff.getTime()) {
            return { reserved: false, usedAtomicDb: false, reason: 'COOLDOWN_ACTIVE' };
        }
        artefact.activeFetchCount = Number(artefact.activeFetchCount || 0) + 1;
        artefact.lastHiRequestAt = now;
        return {
            reserved: true,
            usedAtomicDb: false,
            reservedAt: now,
            previousLastHiRequestAt: latestAt || previousLastHiRequestAt || null,
        };
    });
}

async function releaseHealthInfoQuotaSlot({
    hospitalId,
    artefact,
    usedAtomicDb,
    reservedAt = null,
    previousLastHiRequestAt = null,
}) {
    try {
        if (usedAtomicDb && hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'findOneAndUpdate')) {
            let updated = null;
            if (reservedAt) {
                updated = await AbdmM3ConsentArtefact.findOneAndUpdate(
                    {
                        _id: artefact._id,
                        hospitalId,
                        activeFetchCount: { $gt: 0 },
                        lastHiRequestAt: reservedAt,
                    },
                    {
                        $inc: { activeFetchCount: -1 },
                        $set: { lastHiRequestAt: previousLastHiRequestAt || null },
                    },
                    { new: true }
                );
            }
            if (!updated) {
                updated = await AbdmM3ConsentArtefact.findOneAndUpdate(
                    { _id: artefact._id, hospitalId, activeFetchCount: { $gt: 0 } },
                    { $inc: { activeFetchCount: -1 } },
                    { new: true }
                );
            }
            if (updated && artefact && artefact !== updated) {
                artefact.activeFetchCount = updated.activeFetchCount;
                artefact.lastHiRequestAt = updated.lastHiRequestAt;
            }
            return { rolledBack: Boolean(updated) };
        }
        if (Number(artefact.activeFetchCount || 0) > 0) {
            artefact.activeFetchCount = Math.max(0, Number(artefact.activeFetchCount || 0) - 1);
            if (!reservedAt || (artefact.lastHiRequestAt && new Date(artefact.lastHiRequestAt).getTime() === new Date(reservedAt).getTime())) {
                artefact.lastHiRequestAt = previousLastHiRequestAt || null;
            }
            return { rolledBack: true };
        }
        return { rolledBack: false };
    } catch (_) {
        return { rolledBack: false };
    }
}

function shouldRollbackQuotaOnGatewayError(gwErr, cleanErr) {
    if (!gwErr) return false;
    // 1. Pre-Gateway failures (never sent HTTP packet to ABDM Gateway): always roll back
    if (cleanErr && cleanErr.isOutboundBlocked) return true;
    const rawCode = String((gwErr && (gwErr.code || gwErr.abdmCode)) || '').toUpperCase();

    // 2. Ambiguous timeouts: request may have reached/executed at Gateway -> NEVER roll back quota
    if (
        (cleanErr && cleanErr.isTimeout) ||
        (gwErr && gwErr.isTimeout) ||
        ['ETIMEDOUT', 'ECONNABORTED', 'ESOCKETTIMEDOUT', 'ABDM_CONNECT_TIMEOUT', 'ABDM_RESPONSE_TIMEOUT', 'GATEWAY_TIMEOUT'].includes(rawCode)
    ) {
        return false;
    }

    // 3. Local Phase 4 traffic-guard rejections guaranteed to have occurred BEFORE any upstream dispatch:
    //    safe to release reserved HI quota slot.
    if (
        (gwErr && gwErr.isCircuitOpen) ||
        rawCode === 'ABDM_CIRCUIT_OPEN' ||
        (gwErr && gwErr.isConcurrencyLimit) ||
        (gwErr && gwErr.isQueueTimeout) ||
        ['ABDM_CONCURRENCY_LIMIT', 'ABDM_QUEUE_TIMEOUT'].includes(rawCode) ||
        (gwErr && gwErr.isRateLimited) ||
        rawCode === 'ABDM_RATE_LIMITED'
    ) {
        return true;
    }

    if (
        (gwErr && gwErr.isConfigError) ||
        ['ABDM_NOT_CONFIGURED', 'ABDM_M3_DISABLED', 'MISSING_HIU_ID', 'INVALID_GATEWAY_PATH', 'M3_GATEWAY_VALIDATION_ERROR', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(rawCode)
    ) {
        return true;
    }
    // 4. Post-Gateway explicit synchronous 4xx rejection (e.g. 400 Bad Request per existing contract) releases quota;
    //    post-Gateway 5xx errors MUST NOT silently roll back quota because the request already reached the Gateway.
    const status = (gwErr && Number.isInteger(gwErr.status)) ? gwErr.status : ((gwErr && gwErr.response && gwErr.response.status) || null);
    if (status && status >= 400 && status < 500) {
        return true;
    }
    return false;
}

function createDataFlowError(message, { status = 400, code = 'M3_DATAFLOW_ERROR', details = null } = {}) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    if (details) err.details = details;
    return err;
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
    const isTimeout = Boolean(err && err.isTimeout)
        || ['ETIMEDOUT', 'ECONNABORTED', 'ESOCKETTIMEDOUT', 'ABDM_CONNECT_TIMEOUT', 'ABDM_RESPONSE_TIMEOUT'].includes(String(rawCode).toUpperCase())
        || status === 504;
    return {
        status: isTimeout ? 504 : status,
        code: String(rawCode || (isTimeout ? 'GATEWAY_TIMEOUT' : 'GATEWAY_CALL_FAILED')).slice(0, 64),
        message: AbdmM3AuditEvent.sanitizeAuditString((err && err.message) || fallbackMsg, 260) || fallbackMsg,
        isOutboundBlocked: false,
        isTimeout,
    };
}

/**
 * Validate caller-selected HIP ID & care contexts against granted Consent Artefact.
 */
function validateHipAndCareContexts(artefact, payload = {}) {
    const requestedHipId = payload.hipId ? String(payload.hipId).trim() : '';
    const artefactHipId = artefact && artefact.hip && artefact.hip.id ? String(artefact.hip.id).trim() : '';

    if (requestedHipId && artefactHipId && requestedHipId !== artefactHipId) {
        return {
            ok: false,
            code: 'HIP_ID_MISMATCH',
            status: 403,
            reason: `Requested hipId '${requestedHipId}' does not match consented HIP '${artefactHipId}'`,
        };
    }

    const grantedContexts = Array.isArray(artefact && artefact.careContexts) ? artefact.careContexts : [];
    const requestedContexts = Array.isArray(payload.careContexts)
        ? payload.careContexts
        : (Array.isArray(payload.careContextReferences)
            ? payload.careContextReferences.map((ref) => ({ careContextReference: ref }))
            : []);

    let selectedCareContexts = [];
    if (requestedContexts.length > 0) {
        const cleanRefs = [];
        for (const item of requestedContexts) {
            const ref = typeof item === 'string'
                ? item.trim()
                : String((item && item.careContextReference) || '').trim();
            if (!ref) {
                return { ok: false, code: 'INVALID_CARE_CONTEXT', status: 400, reason: 'careContextReference must be non-empty' };
            }
            cleanRefs.push({
                patientReference: item && item.patientReference ? String(item.patientReference).trim() : undefined,
                careContextReference: ref,
            });
        }

        if (grantedContexts.length > 0) {
            const grantedMap = new Map(
                grantedContexts
                    .filter((c) => c && c.careContextReference)
                    .map((c) => [String(c.careContextReference).trim(), c])
            );
            for (const reqCtx of cleanRefs) {
                const match = grantedMap.get(reqCtx.careContextReference);
                if (!match) {
                    return {
                        ok: false,
                        code: 'UNAUTHORIZED_CARE_CONTEXT',
                        status: 403,
                        reason: `Care context '${reqCtx.careContextReference}' is not included in the granted consent artefact`,
                    };
                }
                if (reqCtx.patientReference && match.patientReference && reqCtx.patientReference !== String(match.patientReference).trim()) {
                    return {
                        ok: false,
                        code: 'UNAUTHORIZED_CARE_CONTEXT',
                        status: 403,
                        reason: `Patient reference mismatch for care context '${reqCtx.careContextReference}'`,
                    };
                }
            }
        }
        selectedCareContexts = cleanRefs;
    } else if (grantedContexts.length > 0) {
        selectedCareContexts = grantedContexts.map((c) => ({
            patientReference: c.patientReference || undefined,
            careContextReference: c.careContextReference,
        }));
    }

    return {
        ok: true,
        effectiveHipId: artefactHipId || requestedHipId || null,
        selectedCareContexts,
    };
}

/**
 * Resolve ephemeral Fidelius Curve25519 keyMaterial STRICTLY through the verified server-side M3-E crypto module
 * (or an explicit verified test harness provider). Fails closed (503 M3E_CRYPTO_BLOCKED) if disabled or unconfigured.
 */
async function resolveVerifiedEphemeralKeyMaterial({
    cryptoProvider = null,
    cryptoExpiryMinutes = m3Config.cryptoExpiryMinutes,
    now = new Date(),
} = {}) {
    const readiness = m3Config.getM3ReadinessReport();
    const provider = cryptoProvider || m3Crypto;
    const isUsingBuiltin = provider === m3Crypto;
    const providerApproved = Boolean(
        provider &&
        provider.isVerifiedFidelius === true &&
        typeof provider.generateEphemeralKeyMaterial === 'function' &&
        (isUsingBuiltin
            ? readiness.fideliusInteropVerified === true
            : (readiness.fideliusInteropVerified === true || provider.verifiedByHarness === true))
    );

    if (!providerApproved) {
        throw createDataFlowError(
            'M3-E Fidelius keyMaterial generation is blocked or disabled (verify ABDM_M3_FIDELIUS_ENABLED and ABDM_TOKEN_ENCRYPTION_KEY); cannot send health-information/request without verified ephemeral ECDH keys',
            {
                status: 503,
                code: 'M3E_CRYPTO_BLOCKED',
                details: {
                    blockedBy: 'M3E_FIDELIUS_CRYPTO',
                    fideliusInteropVerified: Boolean(readiness.fideliusInteropVerified),
                    tokenEncryptionReady: Boolean(readiness.tokenEncryptionReady),
                },
            }
        );
    }

    const generated = await provider.generateEphemeralKeyMaterial({
        expiryMinutes: cryptoExpiryMinutes,
        now,
    });
    if (!generated || !generated.keyMaterial || !generated.privateKeyPlain || !generated.receiverNonceBase64) {
        throw createDataFlowError('Approved M3-E crypto provider failed to supply complete ephemeral keyMaterial', {
            status: 503,
            code: 'INVALID_CRYPTO_PROVIDER_OUTPUT',
        });
    }

    const kmCheck = m3Validation.validateKeyMaterial(generated.keyMaterial, {
        now,
        requireFutureExpiry: true,
    });
    if (!kmCheck.ok) {
        throw createDataFlowError(`Generated keyMaterial rejected by validator: ${kmCheck.errors.join('; ')}`, {
            status: 400,
            code: 'INVALID_KEY_MATERIAL',
        });
    }

    return {
        keyMaterial: {
            cryptoAlg: kmCheck.value.cryptoAlg,
            curve: kmCheck.value.curve,
            dhPublicKey: {
                expiry: kmCheck.value.dhPublicKey.expiry.toISOString(),
                parameters: kmCheck.value.dhPublicKey.parameters,
                keyValue: kmCheck.value.dhPublicKey.keyValue,
            },
            nonce: kmCheck.value.nonce,
        },
        keyExpiry: kmCheck.value.dhPublicKey.expiry,
        privateKeyPlain: String(generated.privateKeyPlain),
        receiverNonceBase64: String(generated.receiverNonceBase64),
    };
}

/**
 * M3-D Step 5: Initiate Health Information Request against a granted, active, unexpired Consent Artefact.
 */
async function requestHealthInfoTransfer({
    hospitalId,
    actorUserId = null,
    actorRole = '',
    payload = {},
    cryptoProvider = null,
} = {}) {
    if (!m3Config.isM3Enabled()) {
        throw createDataFlowError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', {
            status: 503,
            code: 'ABDM_M3_DISABLED',
        });
    }
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createDataFlowError('Request payload must be an object', { status: 400, code: 'INVALID_PAYLOAD' });
    }
    if (payload.keyMaterial !== undefined) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: payload.patientId && mongoose.Types.ObjectId.isValid(String(payload.patientId))
                ? payload.patientId
                : null,
            action: 'HI_REQUEST_DENIED',
            consentId: payload.consentId ? String(payload.consentId).trim() : null,
            outcome: 'DENIED',
            reason: 'Client-supplied keyMaterial is prohibited',
            metadata: { errorCode: 'CLIENT_KEYMATERIAL_NOT_ALLOWED' },
        });
        throw createDataFlowError(
            'Client-supplied keyMaterial is prohibited; ephemeral Curve25519 keys must come from verified M3-E cryptography',
            { status: 400, code: 'CLIENT_KEYMATERIAL_NOT_ALLOWED' }
        );
    }

    const consentId = String(payload.consentId || '').trim();
    if (!consentId) {
        throw createDataFlowError('consentId is required', { status: 400, code: 'MISSING_CONSENT_ID' });
    }

    const hospital = await Hospital.findOne({ _id: hospitalId, isActive: { $ne: false } })
        .select('_id name clinicType abdm')
        .lean();
    if (!hospital) {
        throw createDataFlowError('Hospital or clinic not found', { status: 404, code: 'HOSPITAL_NOT_FOUND' });
    }
    const hiuId = m3Gateway.resolveFacilityHiuId(hospital);

    const artefact = await AbdmM3ConsentArtefact.findOne({ hospitalId, consentId });
    if (!artefact) {
        throw createDataFlowError('Consent artefact not found in authenticated tenant', {
            status: 404,
            code: 'CONSENT_ARTEFACT_NOT_FOUND',
        });
    }

    if (payload.patientId && artefact.patientId && String(payload.patientId) !== String(artefact.patientId)) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_DENIED',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: 'Requested patientId does not match Consent Artefact patient',
            metadata: { errorCode: 'PATIENT_CONSENT_MISMATCH' },
        });
        throw createDataFlowError('Requested patientId does not match the Consent Artefact patient', {
            status: 403,
            code: 'PATIENT_CONSENT_MISMATCH',
        });
    }

    const hipCtxCheck = validateHipAndCareContexts(artefact, payload);
    if (!hipCtxCheck.ok) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_DENIED',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: hipCtxCheck.reason,
            metadata: { errorCode: hipCtxCheck.code },
        });
        throw createDataFlowError(hipCtxCheck.reason, { status: hipCtxCheck.status, code: hipCtxCheck.code });
    }

    const existingFetches = await AbdmM3HealthInfoRequest.find({
        hospitalId,
        consentArtefactRef: artefact._id,
        status: { $ne: 'FAILED' },
    }).select('createdAt status').sort({ createdAt: -1 }).lean();

    const now = new Date();
    const accessMode = String((artefact.permission && artefact.permission.accessMode) || '').toUpperCase();
    if (!['VIEW', 'STORE'].includes(accessMode)) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_DENIED',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: `Access mode '${accessMode || 'UNKNOWN'}' does not permit HI transfer`,
        });
        throw createDataFlowError(
            `Consent Artefact accessMode '${accessMode || 'UNKNOWN'}' cannot initiate health-information transfer (VIEW or STORE required)`,
            { status: 403, code: 'UNSUPPORTED_ACCESS_MODE_FOR_TRANSFER' }
        );
    }

    const completedFetchCount = Math.max(
        Array.isArray(existingFetches) ? existingFetches.length : 0,
        Number(artefact.activeFetchCount || 0)
    );
    let lastFetchAt = completedFetchCount > 0 && existingFetches[0] ? existingFetches[0].createdAt : null;
    if (artefact.lastHiRequestAt) {
        const reservedTs = new Date(artefact.lastHiRequestAt);
        if (!lastFetchAt || reservedTs.getTime() > new Date(lastFetchAt).getTime()) {
            lastFetchAt = reservedTs;
        }
    }
    const resolvedPushUrl = m3Config.resolveDataPushUrl();
    const requestedHiTypesInput = payload.requestedHiTypes !== undefined
        ? payload.requestedHiTypes
        : (payload.hiTypes !== undefined ? payload.hiTypes : null);

    const hiCheck = m3Validation.validateHealthInfoRequestInput({
        consentArtefact: typeof artefact.toObject === 'function' ? artefact.toObject() : artefact,
        dateRange: payload.dateRange || null,
        dataPushUrl: resolvedPushUrl,
        keyMaterial: null,
        requestedHiTypes: requestedHiTypesInput,
        completedFetchCount,
        lastFetchAt,
        now,
    });
    if (!hiCheck.ok) {
        const joinedErrs = hiCheck.errors.join('; ');
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_DENIED',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: joinedErrs,
        });
        const isConsentBlocked = artefact.status !== 'GRANTED' || Boolean(artefact.revokedAt) || !artefact.isUsableAt(now);
        const isHiTypeBlocked = /not authorized by the Consent Artefact/i.test(joinedErrs);
        const isDateOutOfBounds = /permission start|permission end/i.test(joinedErrs);
        const errorCode = isConsentBlocked
            ? 'CONSENT_NOT_ELIGIBLE'
            : (isHiTypeBlocked ? 'UNCONSENTED_HI_TYPE' : (isDateOutOfBounds ? 'HI_DATE_RANGE_EXCEEDED' : 'INVALID_HI_REQUEST_INPUT'));
        throw createDataFlowError(joinedErrs, {
            status: (isConsentBlocked || isHiTypeBlocked || isDateOutOfBounds) ? 403 : 400,
            code: errorCode,
        });
    }

    let kmBundle;
    try {
        kmBundle = await resolveVerifiedEphemeralKeyMaterial({ cryptoProvider, now });
    } catch (kmErr) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_BLOCKED_M3E',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: kmErr.message,
            metadata: { errorCode: kmErr.code || 'M3E_CRYPTO_BLOCKED' },
        });
        throw kmErr;
    }

    const correlationRequestId = crypto.randomUUID();
    const requestedHiTypes = Array.isArray(requestedHiTypesInput) && requestedHiTypesInput.length > 0
        ? requestedHiTypesInput
        : (artefact.hiTypes || []);

    const permFreq = (artefact.permission && artefact.permission.frequency) || { unit: 'HOUR', value: 1, repeats: 0 };
    const maxRepeats = Number.isInteger(permFreq.repeats) ? permFreq.repeats : Number(permFreq.repeats || 0);
    const maxAllowedFetches = Math.max(1, maxRepeats + 1);
    const freqUnitMs = FREQUENCY_UNIT_MS[String(permFreq.unit || 'HOUR').trim().toUpperCase()] || FREQUENCY_UNIT_MS.HOUR;
    const cooldownMs = Math.max(1, Number(permFreq.value || 1)) * freqUnitMs;

    const quotaReservation = await reserveHealthInfoQuotaSlot({
        hospitalId,
        artefact,
        existingCount: Array.isArray(existingFetches) ? existingFetches.length : 0,
        maxAllowedFetches,
        cooldownMs,
        now,
    });
    if (!quotaReservation.reserved) {
        const denyReason = quotaReservation.reason === 'COOLDOWN_ACTIVE'
            ? 'Consent Artefact frequency cooldown interval has not elapsed since last request'
            : `Consent Artefact fetch quota exhausted or consent ineligible (${maxAllowedFetches} max fetches)`;
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_DENIED',
            consentId: artefact.consentId,
            outcome: 'DENIED',
            reason: denyReason,
            metadata: { errorCode: 'HI_FREQUENCY_QUOTA_EXCEEDED' },
        });
        throw createDataFlowError(denyReason, {
            status: 429,
            code: 'HI_FREQUENCY_QUOTA_EXCEEDED',
        });
    }

    const hiReq = new AbdmM3HealthInfoRequest({
        hospitalId: hospital._id,
        clinicType: hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
        patientId: artefact.patientId || null,
        patientModel: artefact.patientModel || 'User',
        consentArtefactRef: artefact._id,
        consentId: artefact.consentId,
        hiuId,
        hipId: hipCtxCheck.effectiveHipId,
        requestId: correlationRequestId,
        requestedByUserId: actorUserId || null,
        dateRange: hiCheck.value.dateRange,
        requestedHiTypes,
        selectedCareContexts: hipCtxCheck.selectedCareContexts,
        dataPushUrl: hiCheck.value.dataPushUrl,
        keyMaterialPublic: {
            cryptoAlg: kmBundle.keyMaterial.cryptoAlg,
            curve: kmBundle.keyMaterial.curve,
            keyExpiry: kmBundle.keyExpiry,
            keyParameters: kmBundle.keyMaterial.dhPublicKey.parameters,
        },
        status: 'INITIATED',
    });

    try {
        await hiReq.save();
    } catch (saveErr) {
        await releaseHealthInfoQuotaSlot({
            hospitalId,
            artefact,
            usedAtomicDb: quotaReservation.usedAtomicDb,
            reservedAt: quotaReservation.reservedAt,
            previousLastHiRequestAt: quotaReservation.previousLastHiRequestAt,
        });
        throw saveErr;
    }

    const vaultDoc = new AbdmM3DataPushTxn({
        hospitalId: hospital._id,
        healthInfoRequestId: hiReq._id,
        recordType: 'EPHEMERAL_KEY_VAULT',
        pageNumber: -1,
    });
    vaultDoc.setEphemeralSecrets({
        publicKeySpkiBase64: kmBundle.keyMaterial.dhPublicKey.keyValue,
        privateKeyPlain: kmBundle.privateKeyPlain,
        receiverNonceBase64: kmBundle.receiverNonceBase64,
    });
    vaultDoc.bindExpiresAtToDataEraseAt(artefact.permission.dataEraseAt, { now });

    try {
        await vaultDoc.save();
    } catch (vaultErr) {
        await releaseHealthInfoQuotaSlot({
            hospitalId,
            artefact,
            usedAtomicDb: quotaReservation.usedAtomicDb,
            reservedAt: quotaReservation.reservedAt,
            previousLastHiRequestAt: quotaReservation.previousLastHiRequestAt,
        });
        hiReq.status = 'FAILED';
        hiReq.errorCode = 'KEY_VAULT_PERSIST_FAILED';
        hiReq.errorMessage = 'Failed to persist encrypted ephemeral key vault';
        await hiReq.save().catch(() => {});
        throw createDataFlowError('Failed to persist encrypted ephemeral key vault', {
            status: 500,
            code: 'KEY_VAULT_PERSIST_FAILED',
        });
    }

    let gatewayDispatchAccepted = false;
    try {
        const gwRes = await m3Gateway.requestHealthInfo({
            hiuId,
            correlationId: correlationRequestId,
            hiRequest: {
                consent: { id: artefact.consentId },
                dateRange: {
                    from: hiCheck.value.dateRange.from.toISOString(),
                    to: hiCheck.value.dateRange.to.toISOString(),
                },
                dataPushUrl: hiCheck.value.dataPushUrl,
                keyMaterial: kmBundle.keyMaterial,
            },
        });
        gatewayDispatchAccepted = true;

        hiReq.status = 'REQUESTED';
        hiReq.errorCode = null;
        hiReq.errorMessage = null;
        await hiReq.save();

        await safeRecordAudit({
            hospitalId: hospital._id,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_SENT',
            consentId: artefact.consentId,
            outcome: 'SUCCESS',
            reason: 'Health information request submitted to Gateway awaiting hiu/on-request',
            metadata: {
                requestId: correlationRequestId,
                hiTypesCount: requestedHiTypes.length,
                gatewayStatus: gwRes.status,
            },
        });

        return {
            healthInfoRequest: typeof hiReq.toJSON === 'function' ? hiReq.toJSON() : hiReq,
            requestId: correlationRequestId,
            gatewayStatus: gwRes.status,
        };
    } catch (gwErr) {
        if (gatewayDispatchAccepted) {
            throw gwErr;
        }
        const cleanErr = sanitizeGatewayError(gwErr, 'Health information request failed at ABDM Gateway');
        hiReq.errorCode = cleanErr.code;
        hiReq.errorMessage = cleanErr.message;
        const allowQuotaRollback = shouldRollbackQuotaOnGatewayError(gwErr, cleanErr);
        if (allowQuotaRollback) {
            await releaseHealthInfoQuotaSlot({
                hospitalId,
                artefact,
                usedAtomicDb: quotaReservation.usedAtomicDb,
                reservedAt: quotaReservation.reservedAt,
                previousLastHiRequestAt: quotaReservation.previousLastHiRequestAt,
            });
        }
        if (!cleanErr.isOutboundBlocked && !cleanErr.isTimeout) {
            hiReq.status = 'FAILED';
            if (allowQuotaRollback && typeof vaultDoc.purgeSensitiveMaterial === 'function') {
                vaultDoc.purgeSensitiveMaterial();
                await vaultDoc.save().catch(() => {});
            }
        } else if (allowQuotaRollback) {
            hiReq.status = 'FAILED';
            if (typeof vaultDoc.purgeSensitiveMaterial === 'function') {
                vaultDoc.purgeSensitiveMaterial();
                await vaultDoc.save().catch(() => {});
            }
        }
        await hiReq.save().catch(() => {});

        await safeRecordAudit({
            hospitalId: hospital._id,
            actorUserId,
            actorRole,
            patientId: artefact.patientId || null,
            patientModel: artefact.patientModel || 'User',
            action: 'HI_REQUEST_FAILED',
            consentId: artefact.consentId,
            outcome: 'FAILURE',
            reason: cleanErr.message,
            metadata: {
                requestId: correlationRequestId,
                errorCode: cleanErr.code,
                preservedStatus: hiReq.status,
            },
        });

        throw createDataFlowError(cleanErr.message, {
            status: cleanErr.status,
            code: cleanErr.code,
            details: {
                healthInfoRequestId: hiReq._id ? String(hiReq._id) : null,
                requestId: correlationRequestId,
                preservedStatus: hiReq.status,
            },
        });
    }
}

function findAuditEvent(auditEvents = [], actionNames = [], outcome = null) {
    const names = new Set(Array.isArray(actionNames) ? actionNames : [actionNames]);
    for (let i = auditEvents.length - 1; i >= 0; i -= 1) {
        const ev = auditEvents[i];
        if (!ev || !names.has(ev.action)) continue;
        if (outcome && ev.outcome !== outcome) continue;
        return ev;
    }
    return null;
}

/**
 * Derives an honest 8-stage security & Fidelius pipeline view strictly from persisted DB/audit facts.
 * Never exposes keys, nonces, JWTs, or plaintext PHI.
 */
function buildHealthInfoSecurityStages({
    hiReq,
    artefact = null,
    stagedPages = [],
    retrievedCount = 0,
    auditEvents = [],
    now = new Date(),
} = {}) {
    const hiStatus = String((hiReq && hiReq.status) || 'INITIATED').toUpperCase();
    const pages = Array.isArray(stagedPages) ? stagedPages : [];
    const events = Array.isArray(auditEvents) ? auditEvents : [];
    const receivedCount = pages.length > 0
        ? pages.length
        : (Array.isArray(hiReq && hiReq.receivedPages) ? hiReq.receivedPages.length : 0);
    const expectedCount = (hiReq && hiReq.expectedPageCount) || null;
    const processedEntries = Number((hiReq && hiReq.processedEntryCount) || 0);
    const failedEntries = Number((hiReq && hiReq.failedEntryCount) || 0);

    const earliestPageAt = pages.reduce((minDt, p) => {
        const dt = p && p.createdAt ? new Date(p.createdAt) : null;
        if (!dt || Number.isNaN(dt.getTime())) return minDt;
        return (!minDt || dt < minDt) ? dt : minDt;
    }, null);
    const latestDecryptAt = pages.reduce((maxDt, p) => {
        const dt = p && (p.processedAt || p.createdAt) ? new Date(p.processedAt || p.createdAt) : null;
        if (!dt || Number.isNaN(dt.getTime())) return maxDt;
        return (!maxDt || dt > maxDt) ? dt : maxDt;
    }, null);

    const evPushDecrypted = findAuditEvent(events, ['DATA_PUSH_PAGE_DECRYPTED']);
    const evPushStaged = findAuditEvent(events, ['DATA_PUSH_STAGED_UNVERIFIED']);
    const evPushRejected = findAuditEvent(events, ['DATA_PUSH_REJECTED', 'DATA_PUSH_REPLAY_REJECTED', 'DATA_PUSH_PAGE_CONFLICT']);
    const evDecryptFailed = findAuditEvent(events, ['DATA_PUSH_DECRYPTION_FAILED']);
    const evCompleted = findAuditEvent(events, ['HEALTH_INFO_COMPLETED', 'HEALTH_INFO_PARTIAL_RECEIVED']);
    const evReceiptFail = findAuditEvent(events, ['HEALTH_INFO_RECEIPT_FAILED', 'HEALTH_INFO_RECEIPT_TRANSIENT_FAILURE', 'HEALTH_INFO_RECEIPT_ABORTED_REVOKED']);
    const evHiDenied = findAuditEvent(events, ['HI_REQUEST_DENIED']);
    const evHiSent = findAuditEvent(events, ['HI_REQUEST_SENT']);

    const checkNow = now instanceof Date ? now : new Date(now);
    const artefactUsable = artefact
        ? (typeof artefact.isUsableAt === 'function'
            ? artefact.isUsableAt(checkNow)
            : (artefact.status === 'GRANTED' && !artefact.revokedAt && artefact.permission && artefact.permission.dataEraseAt && new Date(artefact.permission.dataEraseAt) > checkNow))
        : false;

    const hasDecryptedPage = pages.some((p) => ['DECRYPTED', 'RECEIVED', 'PARTIAL'].includes(String(p && p.decryptionStatus || '').toUpperCase()));
    const hasStagedUnverified = hiStatus === 'STAGED_UNVERIFIED' || pages.some((p) => String(p && p.decryptionStatus || '').toUpperCase() === 'STAGED_UNVERIFIED');
    const hasAllPages = expectedCount ? (receivedCount >= expectedCount) : (receivedCount > 0 && ['RECEIVED', 'PARTIAL_RECEIVED', 'COMPLETED', 'STAGED_UNVERIFIED'].includes(hiStatus));

    // Stage 1: Data Received
    let stage1 = { status: 'PENDING', timestamp: null, detail: 'Awaiting encrypted push payload from peer HIP' };
    if (receivedCount > 0 || hiStatus === 'COMPLETED') {
        const ts = earliestPageAt || (evPushDecrypted && evPushDecrypted.occurredAt) || (evPushStaged && evPushStaged.occurredAt) || (hiReq && hiReq.updatedAt) || null;
        stage1 = {
            status: hasAllPages ? 'COMPLETED' : 'IN_PROGRESS',
            timestamp: ts,
            detail: expectedCount
                ? `Received ${receivedCount}/${expectedCount} data page(s)`
                : (hiStatus === 'COMPLETED' ? 'Transfer payload processed (transient staging purged)' : `Received ${receivedCount} data page(s)`),
        };
    } else if (hiStatus === 'FAILED' || hiStatus === 'EXPIRED') {
        stage1 = {
            status: 'FAILED',
            timestamp: (hiReq && hiReq.updatedAt) || null,
            detail: (hiReq && hiReq.errorMessage) ? AbdmM3AuditEvent.sanitizeAuditString(hiReq.errorMessage, 180) : `Transfer ended in ${hiStatus}`,
        };
    }

    // Stage 2: Sender Authentication
    let stage2 = { status: 'PENDING', timestamp: null, detail: 'Awaiting signed peer HIP data-push request' };
    if (receivedCount > 0 || evPushDecrypted || evPushStaged || hiStatus === 'COMPLETED') {
        stage2 = {
            status: 'COMPLETED',
            timestamp: earliestPageAt || (evPushDecrypted && evPushDecrypted.occurredAt) || (evPushStaged && evPushStaged.occurredAt) || null,
            detail: 'Peer Bearer JWT/JWKS, REQUEST-ID UUID & TIMESTAMP replay checks passed before page staging',
        };
    } else if (evPushRejected) {
        stage2 = {
            status: 'FAILED',
            timestamp: evPushRejected.occurredAt || null,
            detail: evPushRejected.reason || 'Data-push envelope rejected during verification',
        };
    }

    // Stage 3: Consent Verification
    let stage3 = { status: 'PENDING', timestamp: null, detail: 'Consent artefact validity pending' };
    if (evHiDenied) {
        stage3 = { status: 'FAILED', timestamp: evHiDenied.occurredAt || null, detail: evHiDenied.reason || 'Consent check denied HI request' };
    } else if (!artefact) {
        stage3 = { status: 'FAILED', timestamp: (hiReq && hiReq.updatedAt) || null, detail: 'Linked consent artefact not found' };
    } else if (!artefactUsable) {
        stage3 = {
            status: 'FAILED',
            timestamp: artefact.revokedAt || artefact.lastNotifiedAt || (artefact.permission && artefact.permission.dataEraseAt) || null,
            detail: `Consent status: ${artefact.status || 'INACTIVE'} (access blocked)`,
        };
    } else {
        stage3 = {
            status: 'COMPLETED',
            timestamp: (evHiSent && evHiSent.occurredAt) || artefact.fetchedAt || (hiReq && hiReq.createdAt) || null,
            detail: `Active GRANTED consent (${(artefact.permission && artefact.permission.accessMode) || 'VIEW'}) within dataEraseAt window`,
        };
    }

    // Stage 4: Payload Validation
    let stage4 = { status: 'PENDING', timestamp: null, detail: 'Awaiting payload schema & checksum verification' };
    if (evDecryptFailed && !hasDecryptedPage && hiStatus === 'FAILED') {
        stage4 = { status: 'FAILED', timestamp: evDecryptFailed.occurredAt || null, detail: evDecryptFailed.reason || 'Payload validation or MD5 checksum failed' };
    } else if (receivedCount > 0 || hiStatus === 'COMPLETED') {
        stage4 = {
            status: 'COMPLETED',
            timestamp: earliestPageAt || (evPushDecrypted && evPushDecrypted.occurredAt) || (evPushStaged && evPushStaged.occurredAt) || null,
            detail: hasStagedUnverified && !hasDecryptedPage
                ? 'Envelope schema validated (ciphertext staged unverified pending Fidelius decryption)'
                : 'Envelope payload bounds & entry MD5 checksums verified',
        };
    }

    // Stage 5: Fidelius Decryption
    let stage5 = { status: 'PENDING', timestamp: null, detail: 'Awaiting ephemeral Wei25519 key derivation' };
    if (evDecryptFailed && hiStatus === 'FAILED') {
        stage5 = { status: 'FAILED', timestamp: evDecryptFailed.occurredAt || null, detail: evDecryptFailed.reason || 'Fidelius Wei25519 / AES-GCM decryption failed' };
    } else if (hasDecryptedPage || evPushDecrypted || hiStatus === 'COMPLETED' || retrievedCount > 0) {
        stage5 = {
            status: 'COMPLETED',
            timestamp: latestDecryptAt || (evPushDecrypted && evPushDecrypted.occurredAt) || (hiReq && hiReq.completedAt) || null,
            detail: 'Wei25519 ECDH + HKDF-SHA256 + AES-256-GCM decryption verified (secrets purged/protected)',
        };
    } else if (hasStagedUnverified) {
        stage5 = {
            status: 'BLOCKED',
            timestamp: (evPushStaged && evPushStaged.occurredAt) || earliestPageAt || null,
            detail: 'Staged unverified — Fidelius M3-E crypto verification inactive or deferred',
        };
    }

    // Stage 6: FHIR R4 Validation
    let stage6 = { status: 'PENDING', timestamp: null, detail: 'Awaiting FHIR R4 Bundle & consent HI-type validation' };
    if (hiStatus === 'COMPLETED' || (hiStatus === 'PARTIAL_RECEIVED' && processedEntries > 0)) {
        stage6 = {
            status: failedEntries > 0 ? 'IN_PROGRESS' : 'COMPLETED',
            timestamp: (hiReq && hiReq.completedAt) || (evCompleted && evCompleted.occurredAt) || (hiReq && hiReq.updatedAt) || null,
            detail: failedEntries > 0
                ? `${processedEntries} valid, ${failedEntries} failed/unmapped FHIR entry(s)`
                : `${processedEntries || retrievedCount} FHIR R4 Bundle(s) validated against granted consent`,
        };
    } else if (hiStatus === 'FAILED' && failedEntries > 0) {
        stage6 = { status: 'FAILED', timestamp: (hiReq && hiReq.updatedAt) || null, detail: `${failedEntries} FHIR R4 entry(s) failed validation` };
    } else if (hasDecryptedPage) {
        stage6 = { status: 'IN_PROGRESS', timestamp: latestDecryptAt || null, detail: 'Decrypted pages awaiting M3-F FHIR completion' };
    }

    // Stage 7: Health Record Storage
    let stage7 = { status: 'PENDING', timestamp: null, detail: 'No decrypted clinical records committed yet' };
    const storedCount = retrievedCount > 0 ? retrievedCount : processedEntries;
    if (storedCount > 0 && artefactUsable) {
        stage7 = {
            status: 'COMPLETED',
            timestamp: (hiReq && hiReq.completedAt) || (evCompleted && evCompleted.occurredAt) || (hiReq && hiReq.updatedAt) || null,
            detail: `${storedCount} FHIR record(s) encrypted at rest (AES-256-GCM) within retention window`,
        };
    } else if (!artefactUsable && (hiStatus === 'FAILED' || storedCount === 0)) {
        stage7 = {
            status: 'FAILED',
            timestamp: (artefact && artefact.revokedAt) || (hiReq && hiReq.updatedAt) || null,
            detail: 'Records unavailable or purged due to revoked/expired consent',
        };
    }

    // Stage 8: Receipt Notification
    const receiptStatus = String((hiReq && hiReq.receiptStatus) || 'NOT_SENT').toUpperCase();
    let stage8 = { status: 'PENDING', timestamp: null, detail: 'Awaiting completion receipt dispatch to ABDM Gateway' };
    if (receiptStatus === 'SENT' && hiReq && hiReq.receiptSentAt) {
        stage8 = {
            status: 'COMPLETED',
            timestamp: hiReq.receiptSentAt,
            detail: `Sent ${hiReq.receiptSessionStatus || 'RECEIVED'} receipt via /data-flow/v3/health-information/notify`,
        };
    } else if (receiptStatus === 'PENDING_RETRY') {
        stage8 = {
            status: 'IN_PROGRESS',
            timestamp: (hiReq && hiReq.lastReceiptAttemptAt) || (evReceiptFail && evReceiptFail.occurredAt) || null,
            detail: `Transient receipt failure (${hiReq && hiReq.receiptErrorCode ? hiReq.receiptErrorCode : 'retryable'}); eligible for retry`,
        };
    } else if (receiptStatus === 'PERMANENT_FAILED') {
        stage8 = {
            status: 'FAILED',
            timestamp: (hiReq && hiReq.lastReceiptAttemptAt) || (evReceiptFail && evReceiptFail.occurredAt) || null,
            detail: `Permanent receipt failure (${(hiReq && hiReq.receiptErrorCode) || 'REJECTED'})`,
        };
    }

    return [
        { key: 'DATA_RECEIVED', label: 'Data Received', ...stage1 },
        { key: 'SENDER_AUTH', label: 'Sender Authentication', ...stage2 },
        { key: 'CONSENT_VERIFICATION', label: 'Consent Verification', ...stage3 },
        { key: 'PAYLOAD_VALIDATION', label: 'Payload Validation', ...stage4 },
        { key: 'FIDELIUS_DECRYPTION', label: 'Fidelius Decryption', ...stage5 },
        { key: 'FHIR_VALIDATION', label: 'FHIR R4 Validation', ...stage6 },
        { key: 'RECORD_STORAGE', label: 'Health Record Storage', ...stage7 },
        { key: 'RECEIPT_NOTIFICATION', label: 'Receipt Notification', ...stage8 },
    ];
}

/**
 * M3-D Step 6: Tenant-scoped and patient-ownership-safe Health Information Request tracking detail.
 */
async function getHealthInfoRequestDetail({ hospitalId, requestIdOrId, patientIdFilter = null } = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const key = String(requestIdOrId || '').trim();
    if (!key) {
        throw createDataFlowError('requestId is required', { status: 400, code: 'MISSING_REQUEST_ID' });
    }

    const queryOr = [{ requestId: key }, { transactionId: key }];
    if (mongoose.Types.ObjectId.isValid(key)) {
        queryOr.push({ _id: new mongoose.Types.ObjectId(key) });
    }
    const filter = { hospitalId, $or: queryOr };
    if (patientIdFilter) filter.patientId = patientIdFilter;

    const hiReq = await AbdmM3HealthInfoRequest.findOne(filter);
    if (!hiReq) {
        throw createDataFlowError('Health information request not found in authenticated tenant', {
            status: 404,
            code: 'HI_REQUEST_NOT_FOUND',
        });
    }

    const artefact = await AbdmM3ConsentArtefact.findOne({
        _id: hiReq.consentArtefactRef,
        hospitalId,
    });
    const stagedPages = await AbdmM3DataPushTxn.find({
        hospitalId,
        healthInfoRequestId: hiReq._id,
        recordType: 'DATA_PUSH_PAGE',
    }).sort({ pageNumber: 1 });

    let auditEvents = [];
    if (hasLiveOrMockedQuery(AbdmM3AuditEvent, 'find')) {
        try {
            const auditOr = [{ 'metadata.requestId': hiReq.requestId }];
            if (hiReq.transactionId) auditOr.push({ transactionId: hiReq.transactionId });
            const aq = AbdmM3AuditEvent.find({ hospitalId, $or: auditOr });
            const sortedAq = aq && typeof aq.sort === 'function' ? aq.sort({ occurredAt: 1 }) : aq;
            const limitedAq = sortedAq && typeof sortedAq.limit === 'function' ? sortedAq.limit(50) : sortedAq;
            const rows = await limitedAq;
            if (Array.isArray(rows)) auditEvents = rows;
        } catch (_) {
            auditEvents = [];
        }
    }

    let retrievedCount = 0;
    if (hiReq.transactionId && hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'countDocuments')) {
        try {
            retrievedCount = await AbdmM3RetrievedRecord.countDocuments({
                hospitalId,
                transactionId: hiReq.transactionId,
                purgedAt: null,
            });
        } catch (_) {
            retrievedCount = 0;
        }
    }

    const sanitizedPages = stagedPages.map((p) => {
        const j = typeof p.toJSON === 'function' ? p.toJSON() : { ...p };
        return {
            pageNumber: j.pageNumber,
            pageCount: j.pageCount,
            entryCount: j.entryCount,
            decryptionStatus: j.decryptionStatus,
            expiresAt: j.expiresAt || null,
            createdAt: j.createdAt || null,
        };
    });

    const securityStages = buildHealthInfoSecurityStages({
        hiReq,
        artefact,
        stagedPages: sanitizedPages,
        retrievedCount,
        auditEvents,
    });

    const hiJson = typeof hiReq.toJSON === 'function' ? hiReq.toJSON() : { ...hiReq };
    const effectiveHiTypes = (Array.isArray(hiJson.requestedHiTypes) && hiJson.requestedHiTypes.length > 0)
        ? hiJson.requestedHiTypes
        : (artefact && Array.isArray(artefact.hiTypes) ? artefact.hiTypes : []);

    return {
        request: {
            id: String(hiReq._id),
            requestId: hiJson.requestId,
            transactionId: hiJson.transactionId || null,
            status: hiJson.status,
            consentReference: {
                consentId: hiJson.consentId,
                consentArtefactRef: hiJson.consentArtefactRef ? String(hiJson.consentArtefactRef) : null,
                artefactStatus: artefact ? artefact.status : null,
                purpose: artefact ? artefact.purpose : null,
                accessMode: artefact && artefact.permission ? artefact.permission.accessMode : null,
                dataEraseAt: artefact && artefact.permission ? artefact.permission.dataEraseAt : null,
            },
            hip: {
                id: hiJson.hipId || (artefact && artefact.hip ? artefact.hip.id : null) || null,
                name: (artefact && artefact.hip ? artefact.hip.name : null) || null,
            },
            dateRange: hiJson.dateRange,
            requestedHiTypes: effectiveHiTypes,
            pageProgress: {
                expectedPageCount: hiJson.expectedPageCount || null,
                receivedPages: Array.isArray(hiJson.receivedPages) ? hiJson.receivedPages : [],
                receivedCount: Array.isArray(hiJson.receivedPages) ? hiJson.receivedPages.length : 0,
                stagedPages: sanitizedPages,
                processedEntryCount: hiJson.processedEntryCount || 0,
                failedEntryCount: hiJson.failedEntryCount || 0,
            },
            failure: hiJson.errorCode || hiJson.errorMessage
                ? {
                    errorCode: hiJson.errorCode || null,
                    errorMessage: AbdmM3AuditEvent.sanitizeAuditString(hiJson.errorMessage || '', 260) || null,
                }
                : null,
            receiptSentAt: hiJson.receiptSentAt || null,
            receiptSessionStatus: hiJson.receiptSessionStatus || null,
            receiptStatus: hiJson.receiptStatus || 'NOT_SENT',
            receiptRequestId: hiJson.receiptRequestId || null,
            receiptRetryCount: hiJson.receiptRetryCount || 0,
            lastReceiptAttemptAt: hiJson.lastReceiptAttemptAt || null,
            receiptErrorCode: hiJson.receiptErrorCode || null,
            completionPhase: hiJson.completionPhase || 'IDLE',
            completedAt: hiJson.completedAt || null,
            createdAt: hiJson.createdAt || null,
            updatedAt: hiJson.updatedAt || null,
            securityStages,
        },
        securityStages,
    };
}

const HI_STATUS_SEVERITY = Object.freeze({
    VALID: 1,
    OK: 1,
    BLANK: 2,
    ERRORED: 3,
    CORRUPTED: 4,
});

function aggregateStatusResponses(entries = []) {
    const byContext = new Map();
    for (const item of entries) {
        if (!item || !item.careContextReference) continue;
        const ref = String(item.careContextReference).trim();
        if (!ref) continue;
        const hiStatus = String(item.hiStatus || 'ERRORED').trim().toUpperCase();
        const severity = HI_STATUS_SEVERITY[hiStatus] || 3;
        const existing = byContext.get(ref);
        if (!existing || severity > existing._severity) {
            byContext.set(ref, {
                careContextReference: ref,
                hiStatus,
                description: AbdmM3AuditEvent.sanitizeAuditString(item.description || 'Processed by HIU', 200) || 'Processed by HIU',
                _severity: severity,
            });
        }
    }
    return Array.from(byContext.values()).map(({ careContextReference, hiStatus, description }) => ({
        careContextReference,
        hiStatus,
        description,
    }));
}

async function purgeTransactionStagingMaterial({ hospitalId, healthInfoRequestId = null, transactionId = null } = {}) {
    if (!hospitalId) return 0;
    const filter = { hospitalId };
    if (healthInfoRequestId && transactionId) {
        filter.$or = [{ healthInfoRequestId }, { transactionId }];
    } else if (healthInfoRequestId) {
        filter.healthInfoRequestId = healthInfoRequestId;
    } else if (transactionId) {
        filter.transactionId = transactionId;
    } else {
        return 0;
    }

    const docs = await AbdmM3DataPushTxn.find(filter);
    let purgedCount = 0;
    for (const doc of (Array.isArray(docs) ? docs : [])) {
        if (doc.decryptionStatus === 'PURGED' && !doc.ephemeralPrivateKeyEncrypted && !doc.encryptedPayloadVault) {
            continue;
        }
        if (typeof doc.purgeSensitiveMaterial === 'function') {
            doc.purgeSensitiveMaterial();
        } else {
            doc.ephemeralPrivateKeyEncrypted = null;
            doc.receiverNonceEncrypted = null;
            doc.encryptedPayloadVault = null;
            doc.decryptionStatus = 'PURGED';
        }
        if (typeof doc.save === 'function') {
            await doc.save();
        }
        purgedCount += 1;
    }
    return purgedCount;
}

async function scrubRecordsForTransaction({ hospitalId, transactionId, now = new Date() } = {}) {
    if (!hospitalId || !transactionId) return 0;
    const recs = await AbdmM3RetrievedRecord.find({ hospitalId, transactionId });
    let scrubbedCount = 0;
    for (const rec of (Array.isArray(recs) ? recs : [])) {
        if (typeof rec.purgeBundle === 'function') {
            rec.purgeBundle(now);
        } else {
            rec.encryptedFhirBundle = null;
            rec.fhirBundleId = null;
            rec.checksumMd5 = null;
            rec.purgedAt = now;
        }
        if (typeof rec.save === 'function') {
            await rec.save();
        }
        scrubbedCount += 1;
    }
    return scrubbedCount;
}

function classifyReceiptGatewayError(err) {
    if (!err) return { transient: true, status: 503, code: 'RECEIPT_NOTIFY_TRANSIENT_FAILURE' };
    if (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED') {
        return { transient: true, status: 503, code: 'LOCAL_ABDM_OUTBOUND_BLOCKED' };
    }
    if (err.isConfigError) {
        return { transient: true, status: 503, code: 'ABDM_NOT_CONFIGURED' };
    }
    const status = Number(err.status || (err.response && err.response.status) || 0);
    const errCode = String(err.code || '').toUpperCase();
    if (['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(errCode)) {
        return { transient: true, status: status || 503, code: 'RECEIPT_NOTIFY_NETWORK_TIMEOUT' };
    }
    if (!status || status === 408 || status === 429 || status >= 500) {
        return { transient: true, status: status || 503, code: err.abdmCode || 'RECEIPT_NOTIFY_TRANSIENT_FAILURE' };
    }
    if (status >= 400 && status < 500) {
        return { transient: false, status, code: err.abdmCode || 'RECEIPT_NOTIFY_PERMANENT_FAILURE' };
    }
    return { transient: true, status: status || 502, code: 'RECEIPT_NOTIFY_TRANSIENT_FAILURE' };
}

async function resolveHiReqByTxnOrId({ hospitalId, transactionIdOrId, patientIdFilter = null }) {
    const clean = String(transactionIdOrId || '').trim();
    if (!clean) return null;
    const byTxnFilter = { hospitalId, transactionId: clean };
    if (patientIdFilter) byTxnFilter.patientId = patientIdFilter;
    let hiReq = await AbdmM3HealthInfoRequest.findOne(byTxnFilter);
    if (!hiReq && mongoose.Types.ObjectId.isValid(clean)) {
        const byIdFilter = { hospitalId, _id: clean };
        if (patientIdFilter) byIdFilter.patientId = patientIdFilter;
        hiReq = await AbdmM3HealthInfoRequest.findOne(byIdFilter);
    }
    return hiReq;
}

/**
 * M3-D/M3-F Step 7: Receipt Notification Orchestration Preparation.
 * Fails closed unless M3-E Fidelius decryption & M3-F verified FHIR processing authorize a genuine receipt.
 */
async function prepareHealthInfoReceiptNotification({
    hospitalId,
    transactionId,
    actorUserId = null,
    actorRole = '',
    patientIdFilter = null,
    now = new Date(),
} = {}) {
    if (!m3Config.isM3Enabled()) {
        throw createDataFlowError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', {
            status: 503,
            code: 'ABDM_M3_DISABLED',
        });
    }
    const checkNow = now instanceof Date ? now : new Date(now);
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const cleanTxnId = String(transactionId || '').trim();
    if (!cleanTxnId) {
        throw createDataFlowError('transactionId is required', { status: 400, code: 'MISSING_TRANSACTION_ID' });
    }

    const hiReqFilter = { hospitalId, transactionId: cleanTxnId };
    if (patientIdFilter) hiReqFilter.patientId = patientIdFilter;
    const hiReq = await AbdmM3HealthInfoRequest.findOne(hiReqFilter);
    if (!hiReq) {
        throw createDataFlowError('Health information request transaction not found', {
            status: 404,
            code: 'HI_REQUEST_NOT_FOUND',
        });
    }

    const readiness = m3Config.getM3ReadinessReport();
    if (!readiness.fideliusInteropVerified) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'HI_RECEIPT_PREP_BLOCKED',
            consentId: hiReq.consentId,
            transactionId: cleanTxnId,
            outcome: 'DENIED',
            reason: 'Receipt notification blocked because M3-E Fidelius decryption and M3-F FHIR verification are not yet enabled',
        });
        throw createDataFlowError(
            'Receipt notification cannot proceed before M3-E Fidelius decryption and M3-F FHIR verification authorize actual VALID/RECEIVED status',
            {
                status: 503,
                code: 'M3E_RECEIPT_NOT_AUTHORIZED',
                details: {
                    transactionId: cleanTxnId,
                    preservedStatus: hiReq.status,
                    blockedBy: 'M3E_M3F_PROCESSING_PIPELINE',
                },
            }
        );
    }

    const artefact = await AbdmM3ConsentArtefact.findOne({ _id: hiReq.consentArtefactRef, hospitalId });
    if (!artefact || (typeof artefact.isUsableAt === 'function' && !artefact.isUsableAt(checkNow))) {
        throw createDataFlowError('Consent artefact is revoked, expired, or unusable for receipt preparation', {
            status: 403,
            code: 'CONSENT_REVOKED_OR_EXPIRED',
        });
    }

    const verifiedCount = await AbdmM3RetrievedRecord.countDocuments({
        hospitalId,
        healthInfoRequestRef: hiReq._id,
        transactionId: cleanTxnId,
        validationStatus: 'VALID',
    });
    if (!verifiedCount) {
        throw createDataFlowError('No verified decrypted FHIR records exist for receipt notification', {
            status: 409,
            code: 'NO_VERIFIED_RECORDS_FOR_RECEIPT',
            details: { transactionId: cleanTxnId, preservedStatus: hiReq.status },
        });
    }

    const recQ = AbdmM3RetrievedRecord.find({
        hospitalId,
        healthInfoRequestRef: hiReq._id,
        transactionId: cleanTxnId,
    });
    const recSelected = recQ && typeof recQ.select === 'function' ? recQ.select('careContextReference validationStatus') : recQ;
    const retrievedRecords = recSelected && typeof recSelected.lean === 'function' ? await recSelected.lean() : await recSelected;

    const statusResponses = aggregateStatusResponses(
        (Array.isArray(retrievedRecords) ? retrievedRecords : []).map((rec) => ({
            careContextReference: rec.careContextReference,
            hiStatus: rec.validationStatus === 'VALID' ? 'VALID' : 'ERRORED',
            description: rec.validationStatus === 'VALID' ? 'Verified FHIR bundle' : 'Validation failed',
        }))
    );

    const sessionStatus = statusResponses.every((s) => s.hiStatus === 'VALID') && !(hiReq.failedEntryCount > 0)
        ? 'RECEIVED'
        : 'PARTIAL_RECEIVED';

    return {
        ready: true,
        hiuId: hiReq.hiuId,
        notification: {
            consentId: hiReq.consentId,
            transactionId: cleanTxnId,
            doneAt: checkNow.toISOString(),
            statusNotification: {
                sessionStatus,
                hipId: hiReq.hipId || null,
                statusResponses,
            },
        },
        dispatch: (correlationId = null) => m3Gateway.sendHealthInfoReceiptNotify({
            hiuId: hiReq.hiuId,
            correlationId,
            notification: {
                consentId: hiReq.consentId,
                transactionId: cleanTxnId,
                doneAt: checkNow.toISOString(),
                statusNotification: {
                    sessionStatus,
                    hipId: hiReq.hipId || null,
                    statusResponses,
                },
            },
        }),
    };
}

/**
 * M3-F Unwrap + FHIR R4 Validation + Idempotent Encrypted Persistence.
 * Verifies every expected page (0..expectedPageCount-1) is DECRYPTED, validates FHIR R4 Bundles,
 * rejects unconsented HI types/careContexts, and persists verified clinical records encrypted at rest.
 */
async function unwrapAndPersistTransactionPages({
    hiReq,
    artefact,
    checkNow = new Date(),
} = {}) {
    const hospitalId = hiReq.hospitalId;
    const cleanTxnId = String(hiReq.transactionId || '').trim();

    const q = AbdmM3DataPushTxn.find({
        hospitalId,
        healthInfoRequestId: hiReq._id,
        transactionId: cleanTxnId,
        recordType: 'DATA_PUSH_PAGE',
    });
    const sorted = q && typeof q.sort === 'function' ? q.sort({ pageNumber: 1 }) : q;
    const rawPages = sorted && typeof sorted.select === 'function'
        ? await sorted.select('+encryptedPayloadVault')
        : await sorted;

    const pageDocs = (Array.isArray(rawPages) ? rawPages : []).slice().sort((a, b) => Number(a.pageNumber) - Number(b.pageNumber));
    const expectedPageCount = Number(hiReq.expectedPageCount || (pageDocs[0] && pageDocs[0].pageCount) || 0);
    if (!Number.isInteger(expectedPageCount) || expectedPageCount < 1) {
        throw createDataFlowError('Incomplete health info transfer: expectedPageCount is unavailable', {
            status: 409,
            code: 'INCOMPLETE_HEALTH_INFO_PAGES',
        });
    }

    const pageByIndex = new Map();
    for (const p of pageDocs) {
        pageByIndex.set(Number(p.pageNumber), p);
    }
    for (let idx = 0; idx < expectedPageCount; idx += 1) {
        const pageDoc = pageByIndex.get(idx);
        if (!pageDoc) {
            throw createDataFlowError(`Missing health info data-push page ${idx} of ${expectedPageCount}`, {
                status: 409,
                code: 'INCOMPLETE_HEALTH_INFO_PAGES',
                details: { missingPage: idx, expectedPageCount },
            });
        }
        if (pageDoc.decryptionStatus === 'STAGED_UNVERIFIED') {
            throw createDataFlowError(`Page ${idx} holds unverified staged ciphertext awaiting M3-E Fidelius decryption`, {
                status: 409,
                code: 'UNVERIFIED_ENCRYPTED_PAYLOADS',
            });
        }
        if (pageDoc.decryptionStatus !== 'DECRYPTED' || !pageDoc.encryptedPayloadVault) {
            throw createDataFlowError(`Page ${idx} is unavailable or not verified for M3-F completion (status: ${pageDoc.decryptionStatus})`, {
                status: 409,
                code: 'INVALID_STAGED_PAGE_STATE',
            });
        }
        if (pageDoc.expiresAt && new Date(pageDoc.expiresAt).getTime() <= checkNow.getTime()) {
            throw createDataFlowError(`Staged page ${idx} retention/vault expiry has elapsed`, {
                status: 410,
                code: 'STAGED_PAGE_EXPIRED',
            });
        }
    }

    const allowedCareContexts = new Set();
    const hiSelected = Array.isArray(hiReq.selectedCareContexts) ? hiReq.selectedCareContexts : [];
    const artContexts = Array.isArray(artefact.careContexts) ? artefact.careContexts : [];
    for (const ctx of (hiSelected.length > 0 ? hiSelected : artContexts)) {
        if (ctx && ctx.careContextReference) {
            allowedCareContexts.add(String(ctx.careContextReference).trim());
        }
    }

    const allowedHiTypes = Array.isArray(artefact.hiTypes) ? artefact.hiTypes : [];
    const preferredHiTypes = (Array.isArray(hiReq.requestedHiTypes) && hiReq.requestedHiTypes.length > 0)
        ? hiReq.requestedHiTypes
        : allowedHiTypes;

    const statusResponseCandidates = [];
    const persistedRecordIds = [];
    let validCount = 0;
    let failedCount = 0;

    for (let pageNumber = 0; pageNumber < expectedPageCount; pageNumber += 1) {
        const pageDoc = pageByIndex.get(pageNumber);
        let boundaryRaw;
        let boundary;
        try {
            boundaryRaw = AbdmLinkToken.decryptToken(pageDoc.encryptedPayloadVault);
            boundary = boundaryRaw ? JSON.parse(boundaryRaw) : null;
        } catch (_) {
            boundary = null;
        }

        if (
            !boundary ||
            boundary.schemaVersion !== 'M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1' ||
            String(boundary.transactionId || '').trim() !== cleanTxnId ||
            Number(boundary.pageNumber) !== pageNumber ||
            Number(boundary.pageCount) !== expectedPageCount ||
            !Array.isArray(boundary.entries) ||
            boundary.entries.length === 0
        ) {
            throw createDataFlowError(`Corrupted or tampered M3-E plaintext boundary envelope on page ${pageNumber}`, {
                status: 422,
                code: 'CORRUPTED_M3E_BOUNDARY_ENVELOPE',
            });
        }

        for (let entryIndex = 0; entryIndex < boundary.entries.length; entryIndex += 1) {
            const entry = boundary.entries[entryIndex] || {};
            const careContextReference = String(entry.careContextReference || '').trim();
            if (!careContextReference || (allowedCareContexts.size > 0 && !allowedCareContexts.has(careContextReference))) {
                failedCount += 1;
                statusResponseCandidates.push({
                    careContextReference: careContextReference || `PAGE-${pageNumber}-ENTRY-${entryIndex}`,
                    hiStatus: 'ERRORED',
                    description: 'Care context outside active consent scope',
                });
                continue;
            }

            if (entry.checksumVerified !== true || !entry.checksumMd5) {
                failedCount += 1;
                statusResponseCandidates.push({
                    careContextReference,
                    hiStatus: 'CORRUPTED',
                    description: 'Entry checksum verification failed',
                });
                continue;
            }

            const fhirCheck = m3Validation.validateAndSummarizeFhirBundle(entry.payload, {
                allowedHiTypes,
                preferredHiTypes,
            });
            if (!fhirCheck.ok) {
                failedCount += 1;
                statusResponseCandidates.push({
                    careContextReference,
                    hiStatus: fhirCheck.hiStatus || 'CORRUPTED',
                    description: (fhirCheck.errors && fhirCheck.errors[0]) || 'Invalid FHIR R4 Bundle payload',
                });
                continue;
            }

            let recordDoc = await AbdmM3RetrievedRecord.findOne({
                hospitalId,
                transactionId: cleanTxnId,
                pageNumber,
                entryIndex,
            });
            if (!recordDoc) {
                recordDoc = new AbdmM3RetrievedRecord({
                    hospitalId,
                    clinicType: hiReq.clinicType || 'hospital',
                    patientId: hiReq.patientId || null,
                    patientModel: hiReq.patientModel || 'User',
                    consentArtefactRef: artefact._id,
                    consentId: artefact.consentId,
                    healthInfoRequestRef: hiReq._id,
                    transactionId: cleanTxnId,
                    pageNumber,
                    entryIndex,
                    sourceHipId: hiReq.hipId || (artefact.hip && artefact.hip.id) || null,
                    sourceHipName: (artefact.hip && artefact.hip.name) || null,
                    careContextReference,
                    hiType: fhirCheck.hiType,
                    fhirResourceType: fhirCheck.fhirResourceType || 'Bundle',
                    fhirBundleId: fhirCheck.fhirBundleId,
                    clinicalDate: fhirCheck.clinicalDate,
                    dataEraseAt: artefact.permission.dataEraseAt,
                    validationStatus: 'VALID',
                    checksumMd5: String(entry.checksumMd5),
                    summary: fhirCheck.summary,
                });
            } else {
                recordDoc.sourceHipId = hiReq.hipId || (artefact.hip && artefact.hip.id) || recordDoc.sourceHipId || null;
                recordDoc.sourceHipName = (artefact.hip && artefact.hip.name) || recordDoc.sourceHipName || null;
                recordDoc.careContextReference = careContextReference;
                recordDoc.hiType = fhirCheck.hiType;
                recordDoc.fhirResourceType = fhirCheck.fhirResourceType || 'Bundle';
                recordDoc.fhirBundleId = fhirCheck.fhirBundleId;
                recordDoc.clinicalDate = fhirCheck.clinicalDate;
                recordDoc.dataEraseAt = artefact.permission.dataEraseAt;
                recordDoc.validationStatus = 'VALID';
                recordDoc.checksumMd5 = String(entry.checksumMd5);
                recordDoc.summary = fhirCheck.summary;
            }
            recordDoc.setFhirBundle(entry.payload);
            await recordDoc.save();

            validCount += 1;
            persistedRecordIds.push(String(recordDoc._id));
            statusResponseCandidates.push({
                careContextReference,
                hiStatus: 'VALID',
                description: 'Verified FHIR bundle received',
            });
        }
    }

    return {
        expectedPageCount,
        validCount,
        failedCount,
        persistedRecordIds,
        statusResponses: aggregateStatusResponses(statusResponseCandidates),
        processedAt: checkNow,
    };
}

/**
 * M3-F End-to-End Receipt Notification & Atomic Transaction Completion.
 */
async function completeHealthInfoTransfer({
    hospitalId,
    transactionId,
    actorUserId = null,
    actorRole = '',
    patientIdFilter = null,
    correlationId = null,
    now = new Date(),
    staleLockMs = 5 * 60 * 1000,
} = {}) {
    if (!m3Config.isM3Enabled()) {
        throw createDataFlowError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', {
            status: 503,
            code: 'ABDM_M3_DISABLED',
        });
    }
    const checkNow = now instanceof Date ? now : new Date(now);
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const cleanTxnId = String(transactionId || '').trim();
    if (!cleanTxnId) {
        throw createDataFlowError('transactionId is required', { status: 400, code: 'MISSING_TRANSACTION_ID' });
    }

    if (correlationId !== undefined && correlationId !== null) {
        if (typeof correlationId !== 'string' || !m3Validation.UUID_HEADER_REGEX.test(correlationId.trim())) {
            throw createDataFlowError('correlationId must be a valid RFC 4122 UUID when supplied', {
                status: 400,
                code: 'INVALID_CORRELATION_ID',
            });
        }
    }

    const readiness = m3Config.getM3ReadinessReport();
    if (!readiness.fideliusInteropVerified) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            action: 'HI_COMPLETION_BLOCKED',
            transactionId: cleanTxnId,
            outcome: 'DENIED',
            reason: 'M3-E Fidelius cryptography is disabled or not verified; cannot complete HIU transfer',
        });
        throw createDataFlowError('M3-E Fidelius cryptography is disabled or unavailable; ABDM receipt notification is blocked', {
            status: 503,
            code: 'M3E_RECEIPT_NOT_AUTHORIZED',
        });
    }

    const hiReq = await resolveHiReqByTxnOrId({
        hospitalId,
        transactionIdOrId: cleanTxnId,
        patientIdFilter,
    });
    if (!hiReq || !hiReq.transactionId) {
        throw createDataFlowError('Health information request transaction not found', {
            status: 404,
            code: 'HI_REQUEST_NOT_FOUND',
        });
    }
    const resolvedTxnId = String(hiReq.transactionId).trim();

    // MED-M3F-01: Any transaction whose ABDM receipt was already successfully sent (COMPLETED, PARTIAL_RECEIVED, FAILED)
    // must short-circuit idempotently and NEVER dispatch a duplicate receipt notification.
    if (hiReq.receiptSentAt || hiReq.receiptStatus === 'SENT') {
        const persistedCount = await AbdmM3RetrievedRecord.countDocuments({
            hospitalId,
            transactionId: resolvedTxnId,
            validationStatus: 'VALID',
        });
        return {
            duplicate: true,
            idempotent: true,
            transactionId: resolvedTxnId,
            status: hiReq.status,
            completedAt: hiReq.completedAt || null,
            receiptSentAt: hiReq.receiptSentAt,
            receiptSessionStatus: hiReq.receiptSessionStatus,
            receiptRequestId: hiReq.receiptRequestId || null,
            persistedCount,
            failedCount: hiReq.failedEntryCount || 0,
            statusResponses: [],
            recordIds: [],
        };
    }

    if (hiReq.status === 'EXPIRED') {
        throw createDataFlowError('Health info transaction has already expired', {
            status: 410,
            code: 'HEALTH_INFO_REQUEST_EXPIRED',
        });
    }
    if (hiReq.status === 'FAILED' && hiReq.receiptStatus === 'PERMANENT_FAILED') {
        throw createDataFlowError('Health info transaction permanently failed and cannot be completed', {
            status: 409,
            code: 'HEALTH_INFO_TRANSFER_FAILED',
        });
    }

    const artefact = await AbdmM3ConsentArtefact.findOne({ _id: hiReq.consentArtefactRef, hospitalId });
    const artefactUsable = Boolean(
        artefact && (typeof artefact.isUsableAt === 'function'
            ? artefact.isUsableAt(checkNow)
            : (artefact.status === 'GRANTED' && !artefact.revokedAt))
    );
    if (!artefact || !artefactUsable) {
        await scrubRecordsForTransaction({ hospitalId, transactionId: resolvedTxnId, now: checkNow });
        await purgeTransactionStagingMaterial({ hospitalId, healthInfoRequestId: hiReq._id, transactionId: resolvedTxnId });
        await AbdmM3HealthInfoRequest.updateOne(
            { _id: hiReq._id, hospitalId, status: { $ne: 'COMPLETED' } },
            {
                $set: {
                    status: 'FAILED',
                    completedAt: null,
                    completionPhase: 'ABORTED',
                    completionLockId: null,
                    completionLockedAt: null,
                    errorCode: 'CONSENT_REVOKED_OR_EXPIRED',
                    errorMessage: 'Governing consent artefact revoked or expired before M3-F completion',
                },
            }
        );
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            consentId: hiReq.consentId,
            transactionId: resolvedTxnId,
            action: 'HEALTH_INFO_COMPLETION_ABORTED',
            outcome: 'DENIED',
            reason: 'Consent artefact revoked or expired before M3-F completion; scrubbed staged data',
        });
        throw createDataFlowError('Consent artefact is revoked, expired, or unusable for M3-F completion', {
            status: 403,
            code: 'CONSENT_REVOKED_OR_EXPIRED',
        });
    }

    const staleBefore = new Date(checkNow.getTime() - Math.max(1000, Number(staleLockMs) || 300000));
    const lockId = crypto.randomUUID();
    const lockedHiReq = await AbdmM3HealthInfoRequest.findOneAndUpdate(
        {
            _id: hiReq._id,
            hospitalId,
            status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] },
            receiptSentAt: null,
            receiptStatus: { $in: ['NOT_SENT', 'PENDING_RETRY'] },
            $or: [
                { completionLockId: null },
                { completionLockId: { $exists: false } },
                { completionLockedAt: { $lte: staleBefore } },
            ],
        },
        {
            $set: {
                completionLockId: lockId,
                completionLockedAt: checkNow,
                completionPhase: 'PROCESSING_RECORDS',
            },
        },
        { new: true }
    );

    if (!lockedHiReq) {
        const latest = await AbdmM3HealthInfoRequest.findOne({ _id: hiReq._id, hospitalId });
        if (latest && (latest.receiptSentAt || latest.receiptStatus === 'SENT')) {
            const persistedCount = await AbdmM3RetrievedRecord.countDocuments({
                hospitalId,
                transactionId: resolvedTxnId,
                validationStatus: 'VALID',
            });
            return {
                duplicate: true,
                idempotent: true,
                transactionId: resolvedTxnId,
                status: latest.status,
                completedAt: latest.completedAt || null,
                receiptSentAt: latest.receiptSentAt,
                receiptSessionStatus: latest.receiptSessionStatus,
                receiptRequestId: latest.receiptRequestId || null,
                persistedCount,
                failedCount: latest.failedEntryCount || 0,
                statusResponses: [],
                recordIds: [],
            };
        }
        if (latest && latest.completionLockId) {
            throw createDataFlowError('M3-F completion is already in progress for this transactionId', {
                status: 409,
                code: 'COMPLETION_IN_PROGRESS',
            });
        }
        if (latest && latest.status === 'STAGED_UNVERIFIED') {
            throw createDataFlowError('Transaction contains unverified staged ciphertexts awaiting M3-E decryption', {
                status: 409,
                code: 'UNVERIFIED_ENCRYPTED_PAYLOADS',
            });
        }
        if (latest && ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING'].includes(latest.status)) {
            throw createDataFlowError(`Cannot complete health info transfer while pages are incomplete (status: ${latest.status})`, {
                status: 409,
                code: 'INCOMPLETE_HEALTH_INFO_PAGES',
            });
        }
        throw createDataFlowError(`Health info transaction cannot complete from status '${latest ? latest.status : hiReq.status}'`, {
            status: 409,
            code: 'INVALID_HEALTH_INFO_COMPLETION_STATE',
        });
    }

    let lockOwned = true;
    const releaseLockSafe = async (extraSet = {}) => {
        if (!lockOwned) return;
        lockOwned = false;
        await AbdmM3HealthInfoRequest.updateOne(
            { _id: hiReq._id, hospitalId, completionLockId: lockId },
            {
                $set: {
                    completionLockId: null,
                    completionLockedAt: null,
                    ...extraSet,
                },
            }
        ).catch(() => {});
    };

    try {
        const unwrapResult = await unwrapAndPersistTransactionPages({
            hiReq: lockedHiReq,
            artefact,
            checkNow,
        });

        const freshNow = new Date();
        const latestArtefact = await AbdmM3ConsentArtefact.findOne({ _id: artefact._id, hospitalId });
        const latestUsable = Boolean(
            latestArtefact && (typeof latestArtefact.isUsableAt === 'function'
                ? latestArtefact.isUsableAt(freshNow)
                : (latestArtefact.status === 'GRANTED' && !latestArtefact.revokedAt))
        );
        if (!latestUsable) {
            await scrubRecordsForTransaction({ hospitalId, transactionId: resolvedTxnId, now: freshNow });
            await purgeTransactionStagingMaterial({ hospitalId, healthInfoRequestId: hiReq._id, transactionId: resolvedTxnId });
            await releaseLockSafe({
                status: 'FAILED',
                completedAt: null,
                completionPhase: 'ABORTED',
                errorCode: 'CONSENT_REVOKED_MID_COMPLETION',
                errorMessage: 'Governing consent artefact revoked or expired before receipt dispatch',
            });
            await safeRecordAudit({
                hospitalId,
                actorUserId,
                actorRole,
                patientId: hiReq.patientId || null,
                patientModel: hiReq.patientModel || 'User',
                consentId: hiReq.consentId,
                transactionId: resolvedTxnId,
                action: 'HEALTH_INFO_COMPLETION_ABORTED',
                outcome: 'DENIED',
                reason: 'Consent revoked or expired mid-completion; scrubbed persisted records and vault',
            });
            throw createDataFlowError('Consent artefact revoked or expired mid-completion; aborted receipt notification', {
                status: 403,
                code: 'CONSENT_REVOKED_OR_EXPIRED',
            });
        }

        const derivedSessionStatus = (unwrapResult.validCount > 0 && unwrapResult.failedCount === 0)
            ? 'RECEIVED'
            : (unwrapResult.validCount > 0 ? 'PARTIAL_RECEIVED' : 'FAILED');

        if (!Array.isArray(unwrapResult.statusResponses) || unwrapResult.statusResponses.length === 0) {
            await releaseLockSafe({ completionPhase: 'ABORTED', errorCode: 'EMPTY_RECEIPT_RESPONSES' });
            throw createDataFlowError('Cannot build ABDM receipt notification without entry status responses', {
                status: 422,
                code: 'EMPTY_RECEIPT_RESPONSES',
            });
        }

        let receiptRequestId = lockedHiReq.receiptRequestId || null;
        if (!receiptRequestId) {
            if (correlationId) {
                const normalizedCorrId = correlationId.trim().toLowerCase();
                const collision = await AbdmM3HealthInfoRequest.findOne({
                    receiptRequestId: normalizedCorrId,
                    _id: { $ne: hiReq._id },
                });
                if (collision) {
                    await releaseLockSafe({
                        completionPhase: 'IDLE',
                        errorCode: 'DUPLICATE_CORRELATION_ID',
                    });
                    throw createDataFlowError('Supplied correlationId collides with an existing receipt requestId', {
                        status: 409,
                        code: 'DUPLICATE_CORRELATION_ID',
                    });
                }
                receiptRequestId = normalizedCorrId;
            } else {
                receiptRequestId = crypto.randomUUID();
            }
        }
        const dispatchTimestamp = new Date();

        try {
            await AbdmM3HealthInfoRequest.updateOne(
                {
                    _id: hiReq._id,
                    hospitalId,
                    completionLockId: lockId,
                    status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] },
                    receiptSentAt: null,
                },
                {
                    $set: {
                        receiptRequestId,
                        processedEntryCount: unwrapResult.validCount,
                        failedEntryCount: unwrapResult.failedCount,
                        completionPhase: 'DISPATCHING_RECEIPT',
                        lastReceiptAttemptAt: dispatchTimestamp,
                    },
                }
            );
        } catch (preDispatchErr) {
            if (preDispatchErr && preDispatchErr.code === 11000) {
                await releaseLockSafe({ completionPhase: 'IDLE', errorCode: 'DUPLICATE_CORRELATION_ID' });
                throw createDataFlowError('Supplied correlationId collides with an existing receipt requestId', {
                    status: 409,
                    code: 'DUPLICATE_CORRELATION_ID',
                });
            }
            throw preDispatchErr;
        }

        const notificationPayload = {
            consentId: lockedHiReq.consentId,
            transactionId: resolvedTxnId,
            doneAt: dispatchTimestamp.toISOString(),
            statusNotification: {
                sessionStatus: derivedSessionStatus,
                hipId: lockedHiReq.hipId || (latestArtefact.hip && latestArtefact.hip.id) || null,
                statusResponses: unwrapResult.statusResponses,
            },
        };

        try {
            await m3Gateway.sendHealthInfoReceiptNotify({
                hiuId: lockedHiReq.hiuId,
                correlationId: receiptRequestId,
                notification: notificationPayload,
            });
        } catch (gwErr) {
            const cls = classifyReceiptGatewayError(gwErr);
            const safeErrMsg = AbdmM3AuditEvent.sanitizeAuditString((gwErr && gwErr.message) || 'Gateway receipt notify failed', 260);
            if (cls.transient) {
                const preservedStatus = unwrapResult.validCount > 0 && unwrapResult.failedCount > 0 ? 'PARTIAL_RECEIVED' : lockedHiReq.status;
                await AbdmM3HealthInfoRequest.updateOne(
                    { _id: hiReq._id, hospitalId, completionLockId: lockId },
                    {
                        $inc: { retryCount: 1, receiptRetryCount: 1 },
                        $set: {
                            status: preservedStatus === 'COMPLETED' ? 'RECEIVED' : preservedStatus,
                            completedAt: null,
                            receiptStatus: 'PENDING_RETRY',
                            receiptErrorCode: cls.code,
                            errorCode: cls.code,
                            errorMessage: safeErrMsg,
                            completionPhase: 'IDLE',
                            completionLockId: null,
                            completionLockedAt: null,
                        },
                    }
                );
                lockOwned = false;
                await safeRecordAudit({
                    hospitalId,
                    actorUserId,
                    actorRole,
                    patientId: hiReq.patientId || null,
                    patientModel: hiReq.patientModel || 'User',
                    consentId: hiReq.consentId,
                    transactionId: resolvedTxnId,
                    action: 'HEALTH_INFO_RECEIPT_RETRY_SCHEDULED',
                    outcome: 'FAILURE',
                    reason: `Transient receipt notification failure (${cls.code}); retained verified state for safe retry`,
                    metadata: {
                        receiptRequestId,
                        status: cls.status,
                        derivedSessionStatus,
                        validCount: unwrapResult.validCount,
                        failedCount: unwrapResult.failedCount,
                    },
                });
                throw createDataFlowError(safeErrMsg || 'Transient failure dispatching ABDM receipt notification', {
                    status: cls.status,
                    code: cls.code,
                    details: { retryable: true, receiptRequestId, preservedStatus },
                });
            }

            await AbdmM3HealthInfoRequest.updateOne(
                { _id: hiReq._id, hospitalId, completionLockId: lockId },
                {
                    $inc: { retryCount: 1, receiptRetryCount: 1 },
                    $set: {
                        status: 'FAILED',
                        completedAt: null,
                        receiptStatus: 'PERMANENT_FAILED',
                        receiptErrorCode: cls.code,
                        errorCode: cls.code,
                        errorMessage: safeErrMsg,
                        completionPhase: 'ABORTED',
                        completionLockId: null,
                        completionLockedAt: null,
                    },
                }
            );
            lockOwned = false;
            await purgeTransactionStagingMaterial({ hospitalId, healthInfoRequestId: hiReq._id, transactionId: resolvedTxnId });
            await safeRecordAudit({
                hospitalId,
                actorUserId,
                actorRole,
                patientId: hiReq.patientId || null,
                patientModel: hiReq.patientModel || 'User',
                consentId: hiReq.consentId,
                transactionId: resolvedTxnId,
                action: 'HEALTH_INFO_RECEIPT_PERMANENT_FAILED',
                outcome: 'FAILURE',
                reason: `Permanent Gateway rejection on receipt notify (${cls.code})`,
                metadata: { receiptRequestId, status: cls.status },
            });
            throw createDataFlowError(safeErrMsg || 'Permanent failure dispatching ABDM receipt notification', {
                status: cls.status,
                code: cls.code,
                details: { retryable: false, receiptRequestId },
            });
        }

        // MED-M3F-02: Re-read authoritative consent artefact & transaction state AFTER Gateway HTTP RTT
        // so concurrent REVOKED/EXPIRED/DENIED callbacks are NEVER overwritten back to COMPLETED.
        const postNotifyNow = new Date();
        const [postArtefact, postHiReq] = await Promise.all([
            AbdmM3ConsentArtefact.findOne({ _id: artefact._id, hospitalId }),
            AbdmM3HealthInfoRequest.findOne({ _id: hiReq._id, hospitalId }),
        ]);
        const postConsentUsable = Boolean(
            postArtefact && (typeof postArtefact.isUsableAt === 'function'
                ? postArtefact.isUsableAt(postNotifyNow)
                : (postArtefact.status === 'GRANTED' && !postArtefact.revokedAt))
        );
        const postHiOpen = Boolean(
            postHiReq &&
            ['RECEIVED', 'PARTIAL_RECEIVED'].includes(postHiReq.status) &&
            !postHiReq.receiptSentAt
        );

        const finishedAt = new Date();
        const finalStatus = derivedSessionStatus === 'RECEIVED'
            ? 'COMPLETED'
            : (derivedSessionStatus === 'PARTIAL_RECEIVED' ? 'PARTIAL_RECEIVED' : 'FAILED');

        let commitRes = { modifiedCount: 0 };
        if (postConsentUsable && postHiOpen) {
            commitRes = await AbdmM3HealthInfoRequest.updateOne(
                {
                    _id: hiReq._id,
                    hospitalId,
                    completionLockId: lockId,
                    status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] },
                    receiptSentAt: null,
                },
                {
                    $set: {
                        status: finalStatus,
                        completedAt: finalStatus === 'COMPLETED' ? finishedAt : null,
                        receiptSentAt: finishedAt,
                        receiptSessionStatus: derivedSessionStatus,
                        receiptStatus: 'SENT',
                        receiptRequestId,
                        receiptErrorCode: null,
                        processedEntryCount: unwrapResult.validCount,
                        failedEntryCount: unwrapResult.failedCount,
                        errorCode: unwrapResult.failedCount > 0 ? 'FHIR_VALIDATION_ISSUES' : null,
                        errorMessage: unwrapResult.failedCount > 0 ? `${unwrapResult.failedCount} entry payload(s) failed FHIR validation` : null,
                        completionPhase: finalStatus === 'COMPLETED' ? 'COMPLETED' : (finalStatus === 'FAILED' ? 'ABORTED' : 'IDLE'),
                        completionLockId: null,
                        completionLockedAt: null,
                    },
                }
            );
        }

        const committedCleanly = Boolean(commitRes && (commitRes.modifiedCount === 1 || (commitRes.matchedCount === 1 && postConsentUsable && postHiOpen)));
        if (!postConsentUsable || !postHiOpen || !committedCleanly) {
            await scrubRecordsForTransaction({ hospitalId, transactionId: resolvedTxnId, now: postNotifyNow });
            await purgeTransactionStagingMaterial({ hospitalId, healthInfoRequestId: hiReq._id, transactionId: resolvedTxnId });
            const latestPost = await AbdmM3HealthInfoRequest.findOne({ _id: hiReq._id, hospitalId });
            const preserveTerminal = latestPost && ['FAILED', 'EXPIRED'].includes(latestPost.status) && latestPost.status;
            await AbdmM3HealthInfoRequest.updateOne(
                { _id: hiReq._id, hospitalId, completionLockId: lockId },
                {
                    $set: {
                        status: preserveTerminal || 'FAILED',
                        completedAt: null,
                        completionPhase: 'ABORTED',
                        completionLockId: null,
                        completionLockedAt: null,
                        errorCode: (latestPost && latestPost.errorCode) || 'CONSENT_REVOKED_DURING_NOTIFY',
                        errorMessage: (latestPost && latestPost.errorMessage) || 'Consent revoked, expired, or transaction closed while Gateway receipt was in flight',
                    },
                }
            );
            lockOwned = false;
            await safeRecordAudit({
                hospitalId,
                actorUserId,
                actorRole,
                patientId: hiReq.patientId || null,
                patientModel: hiReq.patientModel || 'User',
                consentId: hiReq.consentId,
                transactionId: resolvedTxnId,
                action: 'HEALTH_INFO_COMPLETION_ABORTED',
                outcome: 'DENIED',
                reason: 'Consent revoked/expired or transaction halted during Gateway notify RTT; aborted COMPLETED and scrubbed data',
                metadata: { receiptRequestId, postConsentUsable, postHiStatus: postHiReq ? postHiReq.status : null },
            });
            throw createDataFlowError('Consent artefact revoked, expired, or transaction closed during receipt dispatch; aborted completion', {
                status: 403,
                code: 'CONSENT_REVOKED_OR_EXPIRED',
            });
        }
        lockOwned = false;

        if (finalStatus === 'COMPLETED' || finalStatus === 'FAILED') {
            await purgeTransactionStagingMaterial({
                hospitalId,
                healthInfoRequestId: hiReq._id,
                transactionId: resolvedTxnId,
            });
        }

        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            consentId: hiReq.consentId,
            transactionId: resolvedTxnId,
            action: finalStatus === 'COMPLETED'
                ? 'HEALTH_INFO_COMPLETED'
                : (finalStatus === 'PARTIAL_RECEIVED' ? 'HEALTH_INFO_PARTIAL_COMPLETED' : 'HEALTH_INFO_VALIDATION_FAILED'),
            outcome: finalStatus === 'COMPLETED' ? 'SUCCESS' : 'FAILURE',
            reason: finalStatus === 'COMPLETED'
                ? `Verified ${unwrapResult.validCount} FHIR bundle(s) across ${unwrapResult.expectedPageCount} page(s) and dispatched ABDM receipt`
                : `Completed processing with status ${finalStatus} (valid=${unwrapResult.validCount}, failed=${unwrapResult.failedCount})`,
            metadata: {
                finalStatus,
                receiptSessionStatus: derivedSessionStatus,
                receiptRequestId,
                expectedPageCount: unwrapResult.expectedPageCount,
                persistedCount: unwrapResult.validCount,
                failedCount: unwrapResult.failedCount,
            },
        });

        return {
            duplicate: false,
            idempotent: false,
            transactionId: resolvedTxnId,
            status: finalStatus,
            completedAt: finalStatus === 'COMPLETED' ? finishedAt : null,
            receiptSentAt: finishedAt,
            receiptSessionStatus: derivedSessionStatus,
            receiptRequestId,
            persistedCount: unwrapResult.validCount,
            failedCount: unwrapResult.failedCount,
            expectedPageCount: unwrapResult.expectedPageCount,
            recordIds: unwrapResult.persistedRecordIds,
            statusResponses: unwrapResult.statusResponses,
        };
    } catch (err) {
        if (lockOwned) {
            await releaseLockSafe({
                completionPhase: err && err.code === 'INCOMPLETE_HEALTH_INFO_PAGES' ? 'IDLE' : 'ABORTED',
                errorCode: (err && err.code) || 'COMPLETION_ERROR',
                errorMessage: AbdmM3AuditEvent.sanitizeAuditString((err && err.message) || 'M3-F completion failed', 260),
            });
        }
        throw err;
    }
}

/**
 * M3-F Crash / Restart Recovery Sweep.
 */
async function recoverPendingCompletions({
    hospitalId = null,
    staleLockMs = 5 * 60 * 1000,
    limit = 25,
    now = new Date(),
} = {}) {
    if (!m3Config.isM3Enabled()) {
        return { scanned: 0, completed: 0, failed: 0, skipped: 0, disabled: true, results: [] };
    }
    const checkNow = now instanceof Date ? now : new Date(now);
    const staleBefore = new Date(checkNow.getTime() - Math.max(1000, Number(staleLockMs) || 300000));
    const filter = {
        status: { $in: ['RECEIVED', 'PARTIAL_RECEIVED'] },
        receiptSentAt: null,
        $or: [
            { completionLockId: null },
            { completionLockId: { $exists: false } },
            { completionLockedAt: { $lte: staleBefore } },
        ],
    };
    if (hospitalId) filter.hospitalId = hospitalId;

    const q = AbdmM3HealthInfoRequest.find(filter);
    const ordered = q && typeof q.sort === 'function' ? q.sort({ updatedAt: 1 }) : q;
    const limited = ordered && typeof ordered.limit === 'function' ? ordered.limit(Math.max(1, Number(limit) || 25)) : ordered;
    const candidates = await limited;

    const results = [];
    let completed = 0;
    let failed = 0;
    let skipped = 0;

    for (const hiReq of (Array.isArray(candidates) ? candidates : [])) {
        if (!hiReq || !hiReq.transactionId || hiReq.receiptStatus === 'PERMANENT_FAILED') {
            skipped += 1;
            continue;
        }
        try {
            const res = await completeHealthInfoTransfer({
                hospitalId: hiReq.hospitalId,
                transactionId: hiReq.transactionId,
                now: checkNow,
                staleLockMs,
            });
            if (res.status === 'COMPLETED') completed += 1;
            else failed += 1;
            results.push({ transactionId: hiReq.transactionId, ok: true, status: res.status });
        } catch (err) {
            failed += 1;
            results.push({
                transactionId: hiReq.transactionId,
                ok: false,
                code: (err && err.code) || 'RECOVERY_FAILED',
                status: (err && err.status) || 500,
            });
        }
    }

    return {
        scanned: Array.isArray(candidates) ? candidates.length : 0,
        completed,
        failed,
        skipped,
        results,
    };
}

async function listRetrievedRecords({
    hospitalId,
    patientIdFilter = null,
    consentId = null,
    transactionId = null,
    hiType = null,
    validationStatus = null,
    sourceHipId = null,
    accessibleOnly = null,
    search = null,
    dateFrom = null,
    dateTo = null,
    page = 1,
    limit = 25,
    now = new Date(),
} = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    const filter = { hospitalId };
    if (patientIdFilter) filter.patientId = patientIdFilter;
    if (consentId && String(consentId).trim()) filter.consentId = String(consentId).trim();
    if (transactionId && String(transactionId).trim()) filter.transactionId = String(transactionId).trim();
    if (hiType && m3Validation.ALL_HI_TYPES.includes(String(hiType).trim())) {
        filter.hiType = String(hiType).trim();
    }
    if (validationStatus && m3Validation.FHIR_VALIDATION_STATUSES.includes(String(validationStatus).trim().toUpperCase())) {
        filter.validationStatus = String(validationStatus).trim().toUpperCase();
    }
    if (sourceHipId && String(sourceHipId).trim()) {
        filter.sourceHipId = String(sourceHipId).trim();
    }
    if (dateFrom || dateTo) {
        const dtRange = {};
        if (dateFrom instanceof Date && !Number.isNaN(dateFrom.getTime())) dtRange.$gte = dateFrom;
        if (dateTo instanceof Date && !Number.isNaN(dateTo.getTime())) dtRange.$lte = dateTo;
        if (Object.keys(dtRange).length > 0) filter.clinicalDate = dtRange;
    }

    const cleanSearch = search ? String(search).trim().toLowerCase() : '';
    const hasPostFilter = accessibleOnly === true || accessibleOnly === false || Boolean(cleanSearch);
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (safePage - 1) * safeLimit;

    const q = AbdmM3RetrievedRecord.find(filter);
    const sorted = q && typeof q.sort === 'function' ? q.sort({ clinicalDate: -1, createdAt: -1 }) : q;
    const queried = hasPostFilter
        ? (sorted && typeof sorted.limit === 'function' ? sorted.limit(1500) : sorted)
        : (() => {
            const skipped = sorted && typeof sorted.skip === 'function' ? sorted.skip(skip) : sorted;
            return skipped && typeof skipped.limit === 'function' ? skipped.limit(safeLimit) : skipped;
        })();

    const [docs, total] = await Promise.all([
        queried,
        hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'countDocuments')
            ? AbdmM3RetrievedRecord.countDocuments(filter)
            : Promise.resolve(null),
    ]);

    const checkNow = now instanceof Date ? now : new Date(now);
    const artefactCache = new Map();
    const items = [];
    for (const d of (Array.isArray(docs) ? docs : [])) {
        let consentValid = false;
        const artKey = d && (d.consentArtefactRef ? String(d.consentArtefactRef) : (d.consentId ? `cid:${d.consentId}` : ''));
        if (artKey) {
            if (!artefactCache.has(artKey)) {
                const artFilter = d.consentArtefactRef
                    ? { _id: d.consentArtefactRef, hospitalId }
                    : { consentId: d.consentId, hospitalId };
                const art = await AbdmM3ConsentArtefact.findOne(artFilter);
                artefactCache.set(artKey, art || null);
            }
            const art = artefactCache.get(artKey);
            const artUsable = Boolean(
                art && (typeof art.isUsableAt === 'function'
                    ? art.isUsableAt(checkNow)
                    : (art.status === 'GRANTED' && !art.revokedAt && !art.supersededByConsentId && art.permission && art.permission.dataEraseAt && new Date(art.permission.dataEraseAt) > checkNow))
            );
            const hiTypeAllowed = Boolean(
                !art ||
                !Array.isArray(art.hiTypes) ||
                art.hiTypes.length === 0 ||
                !d.hiType ||
                art.hiTypes.includes(d.hiType)
            );
            consentValid = artUsable && hiTypeAllowed;
        }

        const expired = typeof d.isExpiredAt === 'function'
            ? d.isExpiredAt(checkNow)
            : Boolean(d.purgedAt || !d.dataEraseAt || new Date(d.dataEraseAt) <= checkNow);
        const accessible = !expired && consentValid;

        const j = typeof d.toJSON === 'function' ? d.toJSON() : { ...d };
        delete j.encryptedFhirBundle;
        j.expired = expired;
        j.consentValid = consentValid;
        j.accessible = accessible;
        if (!accessible) {
            delete j.summary;
            delete j.fhirBundleId;
            delete j.checksumMd5;
            j.redacted = true;
        }
        items.push(j);
    }

    if (hasPostFilter) {
        const filtered = items.filter((item) => {
            if (accessibleOnly === true && !item.accessible) return false;
            if (accessibleOnly === false && item.accessible) return false;
            if (cleanSearch) {
                const hay = [
                    item.hiType,
                    item.sourceHipName,
                    item.sourceHipId,
                    item.transactionId,
                    item.consentId,
                    item.accessible ? item.summary?.title : '',
                    item.accessible ? item.careContextReference : '',
                    item.accessible ? item.fhirBundleId : '',
                ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                if (!hay.includes(cleanSearch)) return false;
            }
            return true;
        });
        const filteredTotal = filtered.length;
        const pagedItems = filtered.slice(skip, skip + safeLimit);
        return {
            records: pagedItems,
            pagination: {
                page: safePage,
                limit: safeLimit,
                total: filteredTotal,
                totalPages: Math.max(1, Math.ceil(filteredTotal / safeLimit)),
                hasMore: skip + pagedItems.length < filteredTotal,
            },
        };
    }

    const resolvedTotal = Number.isFinite(total) ? total : items.length;
    const totalPages = Math.max(1, Math.ceil(resolvedTotal / safeLimit));
    const hasMore = Number.isFinite(total) ? (skip + items.length < total) : false;
    return {
        records: items,
        pagination: {
            page: safePage,
            limit: safeLimit,
            total: resolvedTotal,
            totalPages,
            hasMore,
        },
    };
}

async function getRetrievedRecordDetail({
    hospitalId,
    recordId,
    patientIdFilter = null,
    accessType = 'VIEW',
    actorUserId = null,
    actorRole = '',
    now = new Date(),
} = {}) {
    const checkNow = now instanceof Date ? now : new Date(now);
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }
    if (!recordId || !mongoose.Types.ObjectId.isValid(String(recordId))) {
        throw createDataFlowError('Valid recordId is required', { status: 400, code: 'INVALID_RECORD_ID' });
    }
    const normalizedAccess = String(accessType || 'VIEW').trim().toUpperCase();
    if (!['VIEW', 'DOWNLOAD'].includes(normalizedAccess)) {
        throw createDataFlowError('accessType must be VIEW or DOWNLOAD', { status: 400, code: 'INVALID_ACCESS_TYPE' });
    }

    const filter = { hospitalId, _id: recordId };
    if (patientIdFilter) filter.patientId = patientIdFilter;
    const rec = await AbdmM3RetrievedRecord.findOneWithBundle(filter);
    if (!rec) {
        throw createDataFlowError('Retrieved record not found', { status: 404, code: 'RECORD_NOT_FOUND' });
    }

    const artefact = await AbdmM3ConsentArtefact.findOne({ _id: rec.consentArtefactRef, hospitalId });
    const accessCheck = m3Validation.validateRecordAccess({
        consentArtefact: artefact,
        retrievedRecord: rec,
        accessType: normalizedAccess,
        now: checkNow,
    });

    if (!accessCheck.ok) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            patientId: rec.patientId || null,
            patientModel: rec.patientModel || 'User',
            consentId: rec.consentId,
            transactionId: rec.transactionId,
            action: normalizedAccess === 'DOWNLOAD' ? 'RECORD_DOWNLOAD_DENIED' : 'RECORD_VIEW_DENIED',
            outcome: 'DENIED',
            reason: AbdmM3AuditEvent.sanitizeAuditString(accessCheck.errors.join('; '), 250),
        });
        const isExpiredOrPurged = Boolean(rec.purgedAt || (rec.dataEraseAt && new Date(rec.dataEraseAt) <= checkNow));
        const hasConsentBlock = Boolean(!artefact || artefact.status !== 'GRANTED' || artefact.revokedAt || (normalizedAccess === 'DOWNLOAD' && artefact.permission && artefact.permission.accessMode === 'VIEW'));
        throw createDataFlowError(accessCheck.errors[0] || 'Access denied to retrieved record', {
            status: hasConsentBlock ? 403 : (isExpiredOrPurged ? 410 : 403),
            code: hasConsentBlock
                ? (normalizedAccess === 'DOWNLOAD' && artefact && artefact.permission && artefact.permission.accessMode === 'VIEW' ? 'ACCESS_MODE_VIEW_ONLY' : 'CONSENT_NOT_ACTIVE')
                : 'RECORD_RETENTION_EXPIRED',
        });
    }

    let fhirBundle;
    try {
        fhirBundle = rec.getDecryptedFhirBundle(checkNow, {
            consentArtefact: artefact,
            accessType: normalizedAccess,
        });
    } catch (decErr) {
        throw createDataFlowError(decErr.message || 'Unable to decrypt stored FHIR Bundle', {
            status: decErr.status || 403,
            code: decErr.code || 'RECORD_DECRYPT_DENIED',
        });
    }
    if (!fhirBundle) {
        throw createDataFlowError('Encrypted FHIR bundle is missing or purged', {
            status: 410,
            code: 'RECORD_RETENTION_EXPIRED',
        });
    }

    await safeRecordAudit({
        hospitalId,
        actorUserId,
        actorRole,
        patientId: rec.patientId || null,
        patientModel: rec.patientModel || 'User',
        consentId: rec.consentId,
        transactionId: rec.transactionId,
        action: normalizedAccess === 'DOWNLOAD' ? 'RECORD_DOWNLOADED' : 'RECORD_VIEWED',
        outcome: 'SUCCESS',
        reason: `Authorized ${normalizedAccess.toLowerCase()} of retrieved FHIR record (${rec.hiType})`,
        metadata: {
            recordId: String(rec._id),
            hiType: rec.hiType,
            accessType: normalizedAccess,
        },
    });

    const sanitizedMeta = typeof rec.toJSON === 'function' ? rec.toJSON() : { ...rec };
    delete sanitizedMeta.encryptedFhirBundle;

    return {
        record: sanitizedMeta,
        accessType: normalizedAccess,
        fhirBundle,
    };
}

async function purgeExpiredRetrievedRecords({
    hospitalId,
    now = new Date(),
    actorUserId = null,
    actorRole = '',
    suppressZeroAudit = false,
} = {}) {
    const checkNow = now instanceof Date ? now : new Date(now);
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw createDataFlowError('Valid hospitalId is required', { status: 400, code: 'INVALID_HOSPITAL_ID' });
    }

    const candidates = await AbdmM3RetrievedRecord.find({
        hospitalId,
        purgedAt: null,
    });
    const artefactCache = new Map();
    let purgedCount = 0;

    for (const rec of (Array.isArray(candidates) ? candidates : [])) {
        const eraseExpired = !rec.dataEraseAt || new Date(rec.dataEraseAt).getTime() <= checkNow.getTime();
        let consentInactive = false;
        if (!eraseExpired && rec.consentArtefactRef) {
            const key = String(rec.consentArtefactRef);
            if (!artefactCache.has(key)) {
                const art = await AbdmM3ConsentArtefact.findOne({ _id: rec.consentArtefactRef, hospitalId });
                artefactCache.set(key, art || null);
            }
            const cachedArt = artefactCache.get(key);
            consentInactive = Boolean(!cachedArt || (typeof cachedArt.isUsableAt === 'function' ? !cachedArt.isUsableAt(checkNow) : cachedArt.status !== 'GRANTED'));
        }
        if (!eraseExpired && !consentInactive) continue;

        if (typeof rec.purgeBundle === 'function') {
            rec.purgeBundle(checkNow);
        } else {
            rec.encryptedFhirBundle = null;
            rec.purgedAt = checkNow;
        }
        if (typeof rec.save === 'function') {
            await rec.save();
        }
        purgedCount += 1;
    }

    if (purgedCount > 0 || !suppressZeroAudit) {
        await safeRecordAudit({
            hospitalId,
            actorUserId,
            actorRole,
            action: 'EXPIRED_RECORDS_PURGED',
            outcome: 'SUCCESS',
            reason: `Purged ${purgedCount} expired or consent-revoked M3 retrieved record(s)`,
            metadata: { purgedCount },
        });
    }

    return { purgedCount, purgedAt: checkNow.toISOString() };
}

/**
 * M3-E Decryption Boundary: Decrypt and cryptographically authenticate every HIP data-push page entry
 * using stored HIU ephemeral secrets, Wei25519 ECDH, HKDF-SHA256, AES-256-GCM tag, and plaintext MD5 verification.
 * Stops cleanly before M3-F FHIR parsing; returns an envelope ready for encrypted rest storage.
 */
async function decryptAndVerifyDataPushPage({
    hiReq,
    artefact,
    keyVault,
    body = {},
    now = new Date(),
} = {}) {
    const checkNow = now instanceof Date ? now : new Date(now);
    const readiness = m3Config.getM3ReadinessReport();
    if (!readiness.fideliusInteropVerified) {
        throw createDataFlowError(
            'M3-E Fidelius decryption is disabled or vault encryption key is missing (ABDM_M3_FIDELIUS_ENABLED / ABDM_TOKEN_ENCRYPTION_KEY)',
            { status: 503, code: 'M3E_CRYPTO_BLOCKED' }
        );
    }

    if (!hiReq || !hiReq.hospitalId) {
        throw createDataFlowError('Valid healthInfoRequest record is required', { status: 400, code: 'INVALID_HI_REQUEST' });
    }
    if (!artefact || typeof artefact.isUsableAt !== 'function' || !artefact.isUsableAt(checkNow)) {
        throw createDataFlowError('Consent artefact is revoked, expired, or unusable for decryption', {
            status: 403,
            code: 'CONSENT_REVOKED_OR_EXPIRED',
        });
    }

    const hiuKeyExpiry = hiReq.keyMaterialPublic && hiReq.keyMaterialPublic.keyExpiry
        ? new Date(hiReq.keyMaterialPublic.keyExpiry)
        : null;
    if (hiuKeyExpiry && !Number.isNaN(hiuKeyExpiry.getTime()) && hiuKeyExpiry.getTime() <= checkNow.getTime()) {
        throw createDataFlowError('HIU ephemeral decryption key has expired (keyExpiry exceeded)', {
            status: 403,
            code: 'HIU_KEY_EXPIRED',
        });
    }

    if (!keyVault || keyVault.decryptionStatus === 'PURGED') {
        throw createDataFlowError('Missing or purged HIU ephemeral key vault for transactionId', {
            status: 409,
            code: 'MISSING_OR_PURGED_KEY_VAULT',
        });
    }
    const secrets = typeof keyVault.getDecryptedEphemeralSecrets === 'function'
        ? keyVault.getDecryptedEphemeralSecrets()
        : null;
    if (!secrets || !secrets.privateKeyPlain || !secrets.receiverNonceBase64) {
        throw createDataFlowError('Ephemeral private key material is unavailable, expired, or corrupted', {
            status: 409,
            code: 'MISSING_OR_PURGED_KEY_VAULT',
        });
    }

    const senderKm = body && body.keyMaterial ? body.keyMaterial : {};
    const kmCheck = m3Validation.validateKeyMaterial(senderKm, { now: checkNow, requireFutureExpiry: true });
    if (!kmCheck.ok) {
        const isExpiredErr = kmCheck.errors.some((e) => /future|expired/i.test(e));
        throw createDataFlowError(kmCheck.errors.join('; '), {
            status: isExpiredErr ? 403 : 400,
            code: isExpiredErr ? 'SENDER_KEY_EXPIRED' : 'INVALID_KEY_MATERIAL',
        });
    }

    const allowedCareContexts = new Set();
    const hiSelected = Array.isArray(hiReq.selectedCareContexts) ? hiReq.selectedCareContexts : [];
    const artContexts = Array.isArray(artefact.careContexts) ? artefact.careContexts : [];
    for (const ctx of (hiSelected.length > 0 ? hiSelected : artContexts)) {
        if (ctx && ctx.careContextReference) {
            allowedCareContexts.add(String(ctx.careContextReference).trim());
        }
    }
    if (allowedCareContexts.size === 0) {
        throw createDataFlowError('Consent artefact or health info request lacks authorized care contexts for data-push decryption', {
            status: 403,
            code: 'UNAUTHORIZED_CARE_CONTEXT',
        });
    }

    const entries = Array.isArray(body && body.entries) ? body.entries : [];
    if (entries.length === 0) {
        throw createDataFlowError('Data push page contains no entries to decrypt', {
            status: 400,
            code: 'EMPTY_DATA_PUSH_ENTRIES',
        });
    }

    const maxCipherBytes = Number(m3Config.maxEntryCiphertextBytes) || 2000000;
    const decryptedEntries = [];

    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] || {};
        const careContextReference = String(entry.careContextReference || '').trim();
        if (!careContextReference) {
            throw createDataFlowError(`entries[${i}].careContextReference is required`, {
                status: 400,
                code: 'INVALID_CARE_CONTEXT',
            });
        }
        if (!allowedCareContexts.has(careContextReference)) {
            throw createDataFlowError(`Care context '${careContextReference}' is not covered by active consent/request`, {
                status: 403,
                code: 'UNAUTHORIZED_CARE_CONTEXT',
            });
        }

        const rawMedia = entry.media !== undefined && entry.media !== null ? String(entry.media).trim().toLowerCase() : 'application/fhir+json';
        if (!ALLOWED_PUSH_MEDIA_TYPES.has(rawMedia)) {
            throw createDataFlowError(`Unsupported encrypted entry media type '${rawMedia}'`, {
                status: 422,
                code: 'INVALID_MEDIA_TYPE',
            });
        }

        const cipherStr = String(entry.content || '').trim();
        if (!cipherStr) {
            throw createDataFlowError(`entries[${i}].content is required`, {
                status: 400,
                code: 'MISSING_ENCRYPTED_CONTENT',
            });
        }
        if (Buffer.byteLength(cipherStr, 'utf8') > maxCipherBytes) {
            throw createDataFlowError(`entries[${i}].content exceeds maximum ciphertext limit (${maxCipherBytes} bytes)`, {
                status: 413,
                code: 'ENTRY_PAYLOAD_TOO_LARGE',
            });
        }

        const expectedChecksum = entry.checksum !== undefined && entry.checksum !== null
            ? String(entry.checksum).trim()
            : '';
        if (!expectedChecksum) {
            throw createDataFlowError(`entries[${i}].checksum (MD5 digest) is mandatory for Fidelius verification`, {
                status: 400,
                code: 'MISSING_ENTRY_CHECKSUM',
            });
        }

        const dec = m3Crypto.decryptPayload({
            encryptedDataBase64: cipherStr,
            senderPublicKeyBase64: kmCheck.value.dhPublicKey.keyValue,
            requesterPrivateKeyBase64: secrets.privateKeyPlain,
            senderNonceBase64: kmCheck.value.nonce,
            receiverNonceBase64: secrets.receiverNonceBase64,
            expectedChecksumMd5: expectedChecksum,
        });

        let parsedPayload;
        try {
            parsedPayload = JSON.parse(dec.plaintextUtf8);
        } catch (_) {
            throw createDataFlowError(`Decrypted payload for entries[${i}] is not valid UTF-8 JSON`, {
                status: 422,
                code: 'INVALID_DECRYPTED_JSON_PAYLOAD',
            });
        }
        if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
            throw createDataFlowError(`Decrypted payload for entries[${i}] must decode to a JSON object`, {
                status: 422,
                code: 'INVALID_DECRYPTED_JSON_PAYLOAD',
            });
        }

        decryptedEntries.push({
            careContextReference,
            media: rawMedia,
            checksumMd5: dec.checksumMd5,
            checksumVerified: dec.checksumVerified,
            byteLength: dec.byteLength,
            payload: parsedPayload,
        });
    }

    const boundaryEnvelope = {
        schemaVersion: 'M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1',
        transactionId: String(body.transactionId || hiReq.transactionId || '').trim(),
        pageNumber: Number(body.pageNumber),
        pageCount: Number(body.pageCount),
        decryptedAt: checkNow.toISOString(),
        entryCount: decryptedEntries.length,
        fhirValidationStatus: 'PENDING_M3F_FHIR_VALIDATION',
        entries: decryptedEntries,
    };

    return {
        boundaryEnvelope,
        canonicalBoundaryJson: JSON.stringify(boundaryEnvelope),
        verifiedEntryCount: decryptedEntries.length,
        careContextReferences: decryptedEntries.map((e) => e.careContextReference),
        fhirValidationStatus: 'PENDING_M3F_FHIR_VALIDATION',
    };
}

let m3RecoveryTimer = null;
let m3RecoveryRunning = false;

async function runM3RecoverySweep({
    staleLockMs = 5 * 60 * 1000,
    batchLimit = 25,
    lockTtlMs = 55000,
    ownerId = `pid:${process.pid}:${process.env.NODE_APP_INSTANCE || '0'}:${crypto.randomUUID().slice(0, 8)}`,
} = {}) {
    if (m3RecoveryRunning) return { skipped: true, reason: 'already_running' };
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        return { skipped: true, reason: 'db_not_connected' };
    }
    if (!m3Config.isM3Enabled()) {
        return { skipped: true, reason: 'm3_disabled' };
    }
    m3RecoveryRunning = true;
    const lockName = 'm3_pending_completion_recovery';
    let lock = null;
    try {
        lock = await acquireWorkerDistributedLock(lockName, { ownerId, ttlMs: lockTtlMs, now: new Date() });
        if (!lock || !lock.acquired) {
            return {
                skipped: true,
                reason: 'lock_held_by_another_instance',
                backend: lock && lock.backend,
            };
        }
        const res = await recoverPendingCompletions({ staleLockMs, limit: batchLimit });
        if (res && res.scanned > 0) {
            console.log(`[ABDM M3] Recovery sweep scanned=${res.scanned} completed=${res.completed} failed=${res.failed} skipped=${res.skipped}`);
        }
        return res;
    } catch (err) {
        console.warn('[ABDM M3] Recovery sweep warning:', err && err.message ? err.message : 'sweep_error');
        return { skipped: false, error: err && err.message ? err.message : 'sweep_error' };
    } finally {
        await releaseWorkerDistributedLock(lockName, lock);
        m3RecoveryRunning = false;
    }
}

function startM3RecoveryWorker({ intervalMs = 60000, staleLockMs = 5 * 60 * 1000, batchLimit = 25 } = {}) {
    if (m3RecoveryTimer) return m3RecoveryTimer;
    const ms = Math.max(5000, Number(intervalMs) || 60000);
    m3RecoveryTimer = setInterval(() => {
        runM3RecoverySweep({ staleLockMs, batchLimit }).catch(() => {});
    }, ms);
    if (typeof m3RecoveryTimer.unref === 'function') m3RecoveryTimer.unref();
    setImmediate(() => {
        runM3RecoverySweep({ staleLockMs, batchLimit }).catch(() => {});
    });
    return m3RecoveryTimer;
}

function stopM3RecoveryWorker() {
    if (m3RecoveryTimer) {
        clearInterval(m3RecoveryTimer);
        m3RecoveryTimer = null;
    }
}

let m3RetentionPurgeTimer = null;
let m3RetentionPurgeRunning = false;

async function acquireWorkerDistributedLock(lockName, {
    ownerId,
    ttlMs = 120000,
    now = new Date(),
} = {}) {
    if (abdmRedisStore.isRedisConfigured()) {
        try {
            const res = await abdmRedisStore.acquireDistributedLock({
                namespace: 'm3:worker-lock',
                lockName,
                ttlMs,
                token: ownerId,
            });
            return { acquired: Boolean(res && res.acquired), backend: 'redis', ownerId };
        } catch (_) {
            if (abdmRedisStore.isMultiInstanceCluster()) {
                return { acquired: false, backend: 'redis-error', ownerId };
            }
        }
    }

    if (hasLiveOrMockedQuery(AbdmWorkerLock, 'findOneAndUpdate')) {
        try {
            const lease = await AbdmWorkerLock.acquireLease(lockName, { ownerId, ttlMs, now });
            return { acquired: Boolean(lease && lease.acquired), backend: 'mongodb', ownerId };
        } catch (_) {
            return { acquired: false, backend: 'mongodb-error', ownerId };
        }
    }

    if (abdmRedisStore.isMultiInstanceCluster()) {
        return { acquired: false, backend: 'cluster-no-shared-lock', ownerId };
    }
    return { acquired: true, backend: 'local-single-instance', ownerId };
}

async function releaseWorkerDistributedLock(lockName, lockResult) {
    if (!lockResult || !lockResult.ownerId) return;
    if (lockResult.backend === 'redis') {
        await abdmRedisStore.releaseDistributedLock({
            namespace: 'm3:worker-lock',
            lockName,
            token: lockResult.ownerId,
        }).catch(() => {});
        return;
    }
    if (lockResult.backend === 'mongodb' && hasLiveOrMockedQuery(AbdmWorkerLock, 'deleteOne')) {
        await AbdmWorkerLock.releaseLease(lockName, { ownerId: lockResult.ownerId }).catch(() => {});
    }
}

async function runM3RetentionPurgeSweep({
    now = new Date(),
    batchHospitalLimit = 50,
    lockTtlMs = 120000,
    ownerId = `pid:${process.pid}:${process.env.NODE_APP_INSTANCE || '0'}:${crypto.randomUUID().slice(0, 8)}`,
} = {}) {
    if (m3RetentionPurgeRunning) return { skipped: true, reason: 'already_running', totalPurged: 0 };
    const dbReady = (mongoose.connection && mongoose.connection.readyState === 1) ||
        hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'distinct') ||
        hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'find');
    if (!dbReady) {
        return { skipped: true, reason: 'db_not_connected', totalPurged: 0 };
    }
    if (!m3Config.isM3Enabled()) {
        return { skipped: true, reason: 'm3_disabled', totalPurged: 0 };
    }

    m3RetentionPurgeRunning = true;
    const lockName = 'm3_expired_records_purge';
    let lock = null;
    try {
        const checkNow = now instanceof Date ? now : new Date(now);
        lock = await acquireWorkerDistributedLock(lockName, { ownerId, ttlMs: lockTtlMs, now: checkNow });
        if (!lock || !lock.acquired) {
            return {
                skipped: true,
                reason: 'lock_held_by_another_instance',
                backend: lock && lock.backend,
                totalPurged: 0,
            };
        }

        let hospitalIds = [];
        if (hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'distinct')) {
            hospitalIds = await AbdmM3RetrievedRecord.distinct('hospitalId', { purgedAt: null });
        } else {
            const rows = await AbdmM3RetrievedRecord.find({ purgedAt: null });
            const seen = new Set();
            for (const r of (Array.isArray(rows) ? rows : [])) {
                if (r && r.hospitalId) {
                    const s = String(r.hospitalId);
                    if (!seen.has(s)) {
                        seen.add(s);
                        hospitalIds.push(r.hospitalId);
                    }
                }
            }
        }

        const safeCap = Math.max(1, Number(batchHospitalLimit) || 50);
        const targetHospitals = (Array.isArray(hospitalIds) ? hospitalIds : []).slice(0, safeCap);
        let totalPurged = 0;
        const perHospital = [];

        for (const hid of targetHospitals) {
            if (!hid || !mongoose.Types.ObjectId.isValid(String(hid))) continue;
            const res = await purgeExpiredRetrievedRecords({
                hospitalId: hid,
                now: checkNow,
                actorRole: 'SYSTEM_RETENTION_WORKER',
                suppressZeroAudit: true,
            });
            totalPurged += Number(res && res.purgedCount) || 0;
            perHospital.push({ hospitalId: String(hid), purgedCount: (res && res.purgedCount) || 0 });
        }

        if (totalPurged > 0) {
            console.log(`[ABDM M3] Retention purge worker purged ${totalPurged} expired/revoked record(s) across ${perHospital.length} tenant(s)`);
        }
        return {
            skipped: false,
            backend: lock.backend,
            tenantsScanned: perHospital.length,
            totalPurged,
            perHospital,
        };
    } catch (err) {
        console.warn('[ABDM M3] Retention purge sweep warning:', err && err.message ? err.message : 'purge_sweep_error');
        return { skipped: false, error: err && err.message ? err.message : 'purge_sweep_error', totalPurged: 0 };
    } finally {
        await releaseWorkerDistributedLock(lockName, lock);
        m3RetentionPurgeRunning = false;
    }
}

function startM3RetentionPurgeWorker({
    intervalMs = 5 * 60 * 1000,
    batchHospitalLimit = 50,
    lockTtlMs = 120000,
    runOnStart = true,
} = {}) {
    if (m3RetentionPurgeTimer) return m3RetentionPurgeTimer;
    const ms = Math.max(5000, Number(intervalMs) || (5 * 60 * 1000));
    m3RetentionPurgeTimer = setInterval(() => {
        runM3RetentionPurgeSweep({ batchHospitalLimit, lockTtlMs }).catch(() => {});
    }, ms);
    if (typeof m3RetentionPurgeTimer.unref === 'function') m3RetentionPurgeTimer.unref();
    if (runOnStart) {
        setImmediate(() => {
            runM3RetentionPurgeSweep({ batchHospitalLimit, lockTtlMs }).catch(() => {});
        });
    }
    return m3RetentionPurgeTimer;
}

function stopM3RetentionPurgeWorker() {
    if (m3RetentionPurgeTimer) {
        clearInterval(m3RetentionPurgeTimer);
        m3RetentionPurgeTimer = null;
    }
}

module.exports = {
    validateHipAndCareContexts,
    resolveVerifiedEphemeralKeyMaterial,
    buildHealthInfoSecurityStages,
    requestHealthInfoTransfer,
    getHealthInfoRequestDetail,
    prepareHealthInfoReceiptNotification,
    decryptAndVerifyDataPushPage,
    completeHealthInfoTransfer,
    recoverPendingCompletions,
    runM3RecoverySweep,
    startM3RecoveryWorker,
    stopM3RecoveryWorker,
    runM3RetentionPurgeSweep,
    startM3RetentionPurgeWorker,
    stopM3RetentionPurgeWorker,
    listRetrievedRecords,
    getRetrievedRecordDetail,
    purgeExpiredRetrievedRecords,
    purgeTransactionStagingMaterial,
    shouldRollbackQuotaOnGatewayError,
    sanitizeGatewayError,
};
