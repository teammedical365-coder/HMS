'use strict';
/**
 * m3.gateway.service.js — Outbound ABDM HIE-CM v3 HIU Gateway client.
 *
 * Strictly delegates HTTP transport, session tokens, REQUEST-ID, TIMESTAMP, X-CM-ID, TLS,
 * maxRedirects: 0, and LOCAL_ABDM_OUTBOUND_BLOCKED safety enforcement to abdmClient.call().
 * Attaches mandatory X-HIU-ID header for every HIU endpoint.
 * Fidelius ECDH cryptography and keyMaterial checks are delegated to M3-E (m3.crypto.service.js) and M3-D orchestration.
 * Live ABDM Sandbox Swagger field confirmation (statusResponses vs careContextStatus, VALID vs OK, requester.identifier.type)
 * remains tracked as an external M3-H onboarding dependency.
 */
const abdmConfig = require('../abdm.config');
const abdmClient = require('../abdm.client');
const m3Config = require('./m3.config');
const m3Validation = require('./m3.validation');

function createGatewayValidationError(message, status = 400, code = 'M3_GATEWAY_VALIDATION_ERROR') {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function assertValidHiuId(hiuId) {
    const clean = String(hiuId === undefined || hiuId === null ? '' : hiuId).trim();
    if (!clean || clean.length > 80) {
        throw createGatewayValidationError('Valid X-HIU-ID is required for outbound ABDM M3 Gateway calls', 400, 'MISSING_HIU_ID');
    }
    return clean;
}

/**
 * Resolve HIU ID from persisted Hospital metadata or configured environment without accepting arbitrary untrusted overrides.
 */
function resolveFacilityHiuId(hospital = null) {
    const detail = m3Config.resolveHiuIdDetail(hospital);
    return assertValidHiuId(detail.hiuId);
}

/**
 * Core authenticated HIU Gateway POST dispatcher via abdmClient.call().
 * Preserves outbound safety guard, Bearer session cache, X-CM-ID, REQUEST-ID, and TIMESTAMP headers.
 */
async function callHiuGateway(path, { hiuId, body, correlationId = null, extraHeaders = {}, retryable = false } = {}) {
    if (!m3Config.isM3Enabled()) {
        throw createGatewayValidationError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', 503, 'ABDM_M3_DISABLED');
    }
    const cleanHiuId = assertValidHiuId(hiuId);
    const cleanPath = String(path || '').trim();
    if (!cleanPath.startsWith('/')) {
        throw createGatewayValidationError('Gateway relative path must start with /', 500, 'INVALID_GATEWAY_PATH');
    }

    const url = `${abdmConfig.gatewayBase}${cleanPath}`;
    return abdmClient.call('post', url, {
        body,
        extraHeaders: {
            'X-HIU-ID': cleanHiuId,
            ...extraHeaders,
        },
        auth: true,
        correlationId,
        retryable,
    });
}

/**
 * POST /consent/v3/request/init
 */
async function initConsentRequest({ hiuId, consent, correlationId = null }) {
    if (!consent || typeof consent !== 'object') {
        throw createGatewayValidationError('consent payload object is required');
    }
    const cleanHiuId = assertValidHiuId(hiuId);
    const res = await callHiuGateway(m3Config.paths.consentRequestInit, {
        hiuId: cleanHiuId,
        correlationId,
        body: {
            consent: {
                ...consent,
                hiu: { id: cleanHiuId },
            },
        },
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

/**
 * POST /consent/v3/request/status
 */
async function checkConsentRequestStatus({ hiuId, consentRequestId, correlationId = null }) {
    const crId = String(consentRequestId || '').trim();
    if (!crId) {
        throw createGatewayValidationError('consentRequestId is required');
    }
    const res = await callHiuGateway(m3Config.paths.consentRequestStatus, {
        hiuId,
        correlationId,
        body: { consentRequestId: crId },
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

/**
 * POST /consent/v3/request/hiu/on-notify
 * Sends array-shaped acknowledgement + response.requestId referencing the incoming notification REQUEST-ID.
 */
async function acknowledgeConsentHiuNotify({ hiuId, callbackRequestId, acknowledgement = [], error = null, correlationId = null }) {
    const refReqId = String(callbackRequestId || '').trim();
    if (!refReqId) {
        throw createGatewayValidationError('callbackRequestId is required for response.requestId correlation');
    }
    if (!Array.isArray(acknowledgement) || acknowledgement.length === 0) {
        throw createGatewayValidationError('acknowledgement must be a non-empty array per HIE-CM v3 HIU specification');
    }

    const cleanAck = acknowledgement.map((item, idx) => {
        const consentId = String((item && item.consentId) || '').trim();
        const ackStatus = String((item && item.status) || 'OK').trim().toUpperCase();
        if (!consentId) {
            throw createGatewayValidationError(`acknowledgement[${idx}].consentId is required`);
        }
        return { status: ackStatus, consentId };
    });

    const body = {
        acknowledgement: cleanAck,
        response: { requestId: refReqId },
    };
    if (error && typeof error === 'object') {
        body.error = {
            code: String(error.code || 'ABDM-9999').slice(0, 64),
            message: String(error.message || 'Callback processing error').slice(0, 250),
        };
    }

    const res = await callHiuGateway(m3Config.paths.consentHiuOnNotify, {
        hiuId,
        correlationId,
        body,
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

/**
 * POST /consent/v3/fetch
 */
async function fetchConsentArtefact({ hiuId, consentId, correlationId = null }) {
    const cleanConsentId = String(consentId || '').trim();
    if (!cleanConsentId) {
        throw createGatewayValidationError('consentId is required');
    }
    const res = await callHiuGateway(m3Config.paths.consentFetch, {
        hiuId,
        correlationId,
        body: { consentId: cleanConsentId },
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

/**
 * POST /data-flow/v3/health-information/request
 * Expects pre-built public keyMaterial (ephemeral private key remains local/encrypted vault only).
 */
async function requestHealthInfo({ hiuId, hiRequest, correlationId = null }) {
    if (!hiRequest || typeof hiRequest !== 'object') {
        throw createGatewayValidationError('hiRequest payload object is required');
    }
    const consentId = String((hiRequest.consent && hiRequest.consent.id) || '').trim();
    if (!consentId) {
        throw createGatewayValidationError('hiRequest.consent.id is required');
    }
    const pushCheck = m3Config.inspectDataPushUrl(hiRequest.dataPushUrl);
    if (!pushCheck.valid) {
        throw createGatewayValidationError(pushCheck.reason || 'Invalid hiRequest.dataPushUrl');
    }
    const kmCheck = m3Validation.validateKeyMaterial(hiRequest.keyMaterial, { requireFutureExpiry: true });
    if (!kmCheck.ok) {
        throw createGatewayValidationError(kmCheck.errors.join('; '));
    }

    const res = await callHiuGateway(m3Config.paths.healthInfoRequest, {
        hiuId,
        correlationId,
        body: {
            hiRequest: {
                consent: { id: consentId },
                dateRange: hiRequest.dateRange,
                dataPushUrl: pushCheck.normalized,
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
            },
        },
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

/**
 * POST /data-flow/v3/health-information/notify
 * Reports HIU data-flow session receipt status after payload processing.
 */
async function sendHealthInfoReceiptNotify({ hiuId, notification, correlationId = null }) {
    if (!notification || typeof notification !== 'object') {
        throw createGatewayValidationError('notification payload object is required');
    }
    const cleanHiuId = assertValidHiuId(hiuId);
    const transactionId = String(notification.transactionId || '').trim();
    if (!transactionId) {
        throw createGatewayValidationError('notification.transactionId is required');
    }

    const statusNotif = notification.statusNotification || {};
    const check = m3Validation.validateReceiptNotification({
        sessionStatus: statusNotif.sessionStatus,
        hipId: statusNotif.hipId,
        statusResponses: statusNotif.statusResponses,
    });
    if (!check.ok) {
        throw createGatewayValidationError(check.errors.join('; '));
    }

    const payloadNotification = {
        consentId: notification.consentId ? String(notification.consentId).trim() : undefined,
        transactionId,
        doneAt: notification.doneAt || new Date().toISOString(),
        notifier: { type: 'HIU', id: cleanHiuId },
        statusNotification: {
            sessionStatus: check.value.sessionStatus,
            hipId: check.value.hipId || undefined,
            statusResponses: check.value.statusResponses,
        },
    };

    const res = await callHiuGateway(m3Config.paths.healthInfoNotify, {
        hiuId: cleanHiuId,
        correlationId,
        body: { notification: payloadNotification },
    });
    return { status: res.status, requestId: res.requestId, data: res.data || null };
}

module.exports = {
    assertValidHiuId,
    resolveFacilityHiuId,
    callHiuGateway,
    initConsentRequest,
    checkConsentRequestStatus,
    acknowledgeConsentHiuNotify,
    fetchConsentArtefact,
    requestHealthInfo,
    sendHealthInfoReceiptNotify,
};
