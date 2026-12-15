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
const defaultAbdmConfig = require('../abdm.config');
const defaultAbdmClient = require('../abdm.client');
const defaultM3Config = require('./m3.config');
const defaultM3Validation = require('./m3.validation');
const { normalizeAbdmError, redactSensitiveText, safeUrlLabel } = require('../resilience/abdmResilienceErrors');
const { classifyOperation } = require('../resilience/abdmRetryPolicy');

const M3_SENSITIVE_LOG_KEY_RE = /^(?:clientsecret|accesstoken|refreshtoken|xtoken|linktoken|privatekey|otp|otpvalue|aadhaar|mobile|phoneno|phone|password|authorization|secret|token|jwt|patientname|firstname|lastname|fullname|abhanumber|abhaaddress|keyvalue|nonce|carecontexts|hiu)$/i;

function sanitizeM3LogPayload(value, parentKey = '', depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactSensitiveText(value);
    if (typeof value !== 'object') return value;
    if (depth > 5) return '[Truncated]';
    if (Array.isArray(value)) {
        return value.slice(0, 20).map((item) => sanitizeM3LogPayload(item, parentKey, depth + 1));
    }
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
        const keyStr = String(k);
        if (M3_SENSITIVE_LOG_KEY_RE.test(keyStr) || (keyStr.toLowerCase() === 'name' && parentKey.toLowerCase() !== 'hip')) {
            clean[k] = '[REDACTED]';
        } else if (keyStr.toLowerCase() === 'id' && /patient/i.test(parentKey)) {
            clean[k] = '[REDACTED]';
        } else {
            clean[k] = sanitizeM3LogPayload(v, keyStr, depth + 1);
        }
    }
    return clean;
}

function createGatewayValidationError(message, status = 400, code = 'M3_GATEWAY_VALIDATION_ERROR') {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function createM3GatewayService(deps = {}) {
    const getAbdmConfig = () => deps.abdmConfig || defaultAbdmConfig;
    const getAbdmClient = () => deps.abdmClient || defaultAbdmClient;
    const getM3Config = () => deps.m3Config || defaultM3Config;
    const getM3Validation = () => deps.m3Validation || defaultM3Validation;

    function resolveOperationGroupByPath(cleanPath) {
        const m3Cfg = getM3Config();
        const paths = (m3Cfg && m3Cfg.paths) || {};
        if (cleanPath === paths.consentRequestInit) return 'hiu_consent_write';
        if (cleanPath === paths.consentRequestStatus) return 'hiu_consent_query';
        if (cleanPath === paths.consentFetch) return 'hiu_consent_query';
        if (cleanPath === paths.consentHiuOnNotify) return 'hiu_consent_ack';
        if (cleanPath === paths.healthInfoRequest) return 'hiu_healthinfo_request';
        if (cleanPath === paths.healthInfoNotify) return 'hiu_healthinfo_notify';
        return 'hiu_consent_write';
    }

    function resolveDefaultRetryableForGroup(operationGroup) {
        if (operationGroup === 'hiu_healthinfo_request' || operationGroup === 'hiu_healthinfo_notify') {
            return false;
        }
        if (operationGroup === 'hiu_consent_query') {
            return null;
        }
        return null;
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
        const detail = getM3Config().resolveHiuIdDetail(hospital);
        return assertValidHiuId(detail.hiuId);
    }

    /**
     * Core authenticated HIU Gateway POST dispatcher via abdmClient.call().
     * Delegates single-layer retry, timeout, circuit breaker, bulkhead, rate limit,
     * Bearer session cache, X-CM-ID, REQUEST-ID, and TIMESTAMP headers to abdmClient.call().
     */
    async function callHiuGateway(path, {
        hiuId,
        body,
        correlationId = null,
        extraHeaders = {},
        retryable = undefined,
        operationGroup = null,
        signal = null,
    } = {}) {
        const m3Cfg = getM3Config();
        const abdmCfg = getAbdmConfig();
        const client = getAbdmClient();

        if (!m3Cfg.isM3Enabled()) {
            throw createGatewayValidationError('ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)', 503, 'ABDM_M3_DISABLED');
        }
        const cleanHiuId = assertValidHiuId(hiuId);
        const cleanPath = String(path || '').trim();
        if (!cleanPath.startsWith('/')) {
            throw createGatewayValidationError('Gateway relative path must start with /', 500, 'INVALID_GATEWAY_PATH');
        }

        const resolvedOperationGroup = operationGroup || resolveOperationGroupByPath(cleanPath);
        const resolvedRetryable = retryable !== undefined
            ? retryable
            : resolveDefaultRetryableForGroup(resolvedOperationGroup);
        const url = `${abdmCfg.gatewayBase}${cleanPath}`;

        try {
            return await client.call('post', url, {
                body,
                extraHeaders: {
                    'X-HIU-ID': cleanHiuId,
                    ...extraHeaders,
                },
                auth: true,
                correlationId,
                retryable: resolvedRetryable,
                operationGroup: resolvedOperationGroup,
                signal,
            });
        } catch (err) {
            if (err && (err.isConfigError || err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                throw err;
            }
            if (err && !err.abdmDiagnostics) {
                normalizeAbdmError(err, {
                    method: 'POST',
                    url: safeUrlLabel(url),
                    requestId: correlationId || err.requestId || null,
                    xCmId: abdmCfg.xCmId || null,
                    operationGroup: resolvedOperationGroup,
                });
            }
            if (err && typeof err.message === 'string') {
                err.message = redactSensitiveText(err.message);
            }
            throw err;
        }
    }

    /**
     * POST /consent/v3/request/init
     * Non-idempotent PRE_CONNECT_ONLY. Never retries after ambiguous post-connect timeout.
     */
    async function initConsentRequest({ hiuId, consent, correlationId = null, signal = null }) {
        if (!consent || typeof consent !== 'object') {
            throw createGatewayValidationError('consent payload object is required');
        }
        const cleanHiuId = assertValidHiuId(hiuId);
        const res = await callHiuGateway(getM3Config().paths.consentRequestInit, {
            hiuId: cleanHiuId,
            correlationId,
            operationGroup: 'hiu_consent_write',
            retryable: null,
            signal,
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
     * Read-equivalent POST -> TRANSIENT with bounded retries for approved transient failures.
     */
    async function checkConsentRequestStatus({ hiuId, consentRequestId, correlationId = null, signal = null }) {
        const crId = String(consentRequestId || '').trim();
        if (!crId) {
            throw createGatewayValidationError('consentRequestId is required');
        }
        const res = await callHiuGateway(getM3Config().paths.consentRequestStatus, {
            hiuId,
            correlationId,
            operationGroup: 'hiu_consent_query',
            retryable: null,
            signal,
            body: { consentRequestId: crId },
        });
        return { status: res.status, requestId: res.requestId, data: res.data || null };
    }

    /**
     * POST /consent/v3/request/hiu/on-notify
     * Sends array-shaped acknowledgement + response.requestId referencing the incoming notification REQUEST-ID.
     * Non-idempotent PRE_CONNECT_ONLY.
     */
    async function acknowledgeConsentHiuNotify({ hiuId, callbackRequestId, acknowledgement = [], error = null, correlationId = null, signal = null }) {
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
                message: redactSensitiveText(String(error.message || 'Callback processing error')).slice(0, 250),
            };
        }

        const res = await callHiuGateway(getM3Config().paths.consentHiuOnNotify, {
            hiuId,
            correlationId,
            operationGroup: 'hiu_consent_ack',
            retryable: null,
            signal,
            body,
        });
        return { status: res.status, requestId: res.requestId, data: res.data || null };
    }

    /**
     * POST /consent/v3/fetch
     * Read-equivalent fetch POST -> TRANSIENT (429/502/503/504, Retry-After, total deadline).
     */
    async function fetchConsentArtefact({ hiuId, consentId, correlationId = null, signal = null }) {
        const cleanConsentId = String(consentId || '').trim();
        if (!cleanConsentId) {
            throw createGatewayValidationError('consentId is required');
        }
        const res = await callHiuGateway(getM3Config().paths.consentFetch, {
            hiuId,
            correlationId,
            operationGroup: 'hiu_consent_query',
            retryable: null,
            signal,
            body: { consentId: cleanConsentId },
        });
        return { status: res.status, requestId: res.requestId, data: res.data || null };
    }

    /**
     * POST /data-flow/v3/health-information/request
     * Policy: NONE (never retries on ambiguous timeout, network failure, or 5xx).
     */
    async function requestHealthInfo({ hiuId, hiRequest, correlationId = null, signal = null }) {
        if (!hiRequest || typeof hiRequest !== 'object') {
            throw createGatewayValidationError('hiRequest payload object is required');
        }
        const consentId = String((hiRequest.consent && hiRequest.consent.id) || '').trim();
        if (!consentId) {
            throw createGatewayValidationError('hiRequest.consent.id is required');
        }
        const pushCheck = getM3Config().inspectDataPushUrl(hiRequest.dataPushUrl);
        if (!pushCheck.valid) {
            throw createGatewayValidationError(pushCheck.reason || 'Invalid hiRequest.dataPushUrl');
        }
        const kmCheck = getM3Validation().validateKeyMaterial(hiRequest.keyMaterial, { requireFutureExpiry: true });
        if (!kmCheck.ok) {
            throw createGatewayValidationError(kmCheck.errors.join('; '));
        }

        const res = await callHiuGateway(getM3Config().paths.healthInfoRequest, {
            hiuId,
            correlationId,
            operationGroup: 'hiu_healthinfo_request',
            retryable: false,
            signal,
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
     * Policy: NONE at HTTP transport level (recovery & idempotency handled atomically in m3.dataflow.service.js).
     */
    async function sendHealthInfoReceiptNotify({ hiuId, notification, correlationId = null, signal = null }) {
        if (!notification || typeof notification !== 'object') {
            throw createGatewayValidationError('notification payload object is required');
        }
        const cleanHiuId = assertValidHiuId(hiuId);
        const transactionId = String(notification.transactionId || '').trim();
        if (!transactionId) {
            throw createGatewayValidationError('notification.transactionId is required');
        }

        const statusNotif = notification.statusNotification || {};
        const check = getM3Validation().validateReceiptNotification({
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

        const res = await callHiuGateway(getM3Config().paths.healthInfoNotify, {
            hiuId: cleanHiuId,
            correlationId,
            operationGroup: 'hiu_healthinfo_notify',
            retryable: false,
            signal,
            body: { notification: payloadNotification },
        });
        return { status: res.status, requestId: res.requestId, data: res.data || null };
    }

    function resolveM3OperationPolicy(operationName) {
        const map = {
            initConsentRequest: classifyOperation('hiu_consent_write', 'POST', null),
            checkConsentRequestStatus: classifyOperation('hiu_consent_query', 'POST', null),
            fetchConsentArtefact: classifyOperation('hiu_consent_query', 'POST', null),
            acknowledgeConsentHiuNotify: classifyOperation('hiu_consent_ack', 'POST', null),
            requestHealthInfo: classifyOperation('hiu_healthinfo_request', 'POST', false),
            sendHealthInfoReceiptNotify: classifyOperation('hiu_healthinfo_notify', 'POST', false),
        };
        return map[operationName] || null;
    }

    return {
        assertValidHiuId,
        resolveFacilityHiuId,
        callHiuGateway,
        initConsentRequest,
        checkConsentRequestStatus,
        acknowledgeConsentHiuNotify,
        fetchConsentArtefact,
        requestHealthInfo,
        sendHealthInfoReceiptNotify,
        resolveM3OperationPolicy,
        sanitizeM3LogPayload,
    };
}

const defaultService = createM3GatewayService();

module.exports = {
    ...defaultService,
    createM3GatewayService,
};
