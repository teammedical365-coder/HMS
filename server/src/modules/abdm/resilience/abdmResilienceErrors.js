'use strict';
/**
 * abdmResilienceErrors.js — Standardized, zero-PII ABDM error classification and normalization
 * preserving existing M1/M2/M3 error contracts (.status, .abdmCode, .abdmDetails, .abdmDiagnostics).
 */

const ERROR_CATEGORIES = Object.freeze({
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    AUTHENTICATION_ERROR: 'AUTHENTICATION_ERROR',
    AUTHORIZATION_ERROR: 'AUTHORIZATION_ERROR',
    RATE_LIMITED: 'RATE_LIMITED',
    GATEWAY_TIMEOUT: 'GATEWAY_TIMEOUT',
    GATEWAY_UNAVAILABLE: 'GATEWAY_UNAVAILABLE',
    NETWORK_ERROR: 'NETWORK_ERROR',
    CIRCUIT_OPEN: 'CIRCUIT_OPEN',
    CONCURRENCY_LIMIT: 'CONCURRENCY_LIMIT',
    DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',
    UNKNOWN_GATEWAY_ERROR: 'UNKNOWN_GATEWAY_ERROR',
});

const PRE_CONNECT_ERROR_CODES = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ERR_CONNECT_TIMEOUT',
    'ABDM_CONNECT_TIMEOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
]);

const TIMEOUT_ERROR_CODES = new Set([
    'ETIMEDOUT',
    'ECONNABORTED',
    'ESOCKETTIMEDOUT',
    'ERR_CONNECT_TIMEOUT',
    'ABDM_CONNECT_TIMEOUT',
    'ABDM_RESPONSE_TIMEOUT',
    'GATEWAY_TIMEOUT',
]);

const POST_CONNECT_NETWORK_CODES = new Set([
    'ECONNRESET',
    'EPIPE',
    'ERR_STREAM_PREMATURE_CLOSE',
    'UND_ERR_SOCKET',
]);

const ABDM_AUTH_ERROR_CODES = new Set([
    'ABDM-1001',
    'ABDM-1004',
    'ABDM-1005',
    'ABDM-1010',
]);

const ABDM_DUPLICATE_CODES = new Set([
    'ABDM-1092',
    'ABDM-1056',
]);

function safeUrlLabel(rawUrl) {
    try {
        const u = new URL(String(rawUrl || ''));
        return `${u.origin}${u.pathname}`;
    } catch (_) {
        const str = String(rawUrl || '').split('?')[0];
        return str.slice(0, 200);
    }
}

function redactSensitiveText(raw, maxLen = 300) {
    let text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!text) return '';
    // Mask Bearer JWTs, bare JWTs, quoted/unquoted JSON secret & PHI keys, Aadhaar/ABHA/mobile numbers, DB URIs, and ABHA addresses
    text = text
        .replace(/\bBearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/gi, 'Bearer [REDACTED]')
        .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{4,}\b/g, '[REDACTED_JWT]')
        .replace(
            /(["']?(?:clientSecret|client_secret|password|authorization|x-link-token|x-token|r-token|t-token|accessToken|access_token|refreshToken|refresh_token|xToken|tToken|rToken|linkToken|link_token|privateKey|private_key|encryptionKey|apiKey|api_key|secret|otpValue|otp|mobile|phoneNo|phone|aadhaar|aadhar|tokenEncrypted)["']?\s*[:=]\s*["']?)([^\s"',}\]]+)(["']?)/gi,
            '$1[REDACTED]$3'
        )
        .replace(/(mongodb(?:\+srv)?|rediss?|https?):\/\/[^@\s]+@/gi, '$1://***@')
        .replace(/\b\d{4}[-\s]?\d{4}[-\s]?\d{4}(?:[-\s]?\d{2})?\b/g, (m) => `${'*'.repeat(Math.max(4, m.replace(/\D/g, '').length - 4))}${m.replace(/\D/g, '').slice(-4)}`)
        .replace(/(^|[^\dA-Za-z])(?:\+?91[-\s]?)?[6-9]\d{9}(?![\dA-Za-z])/g, (m, prefix) => `${prefix}******${m.slice(-4)}`)
        .replace(/\b[A-Za-z0-9._%+-]{1,64}@(?:abdm|sbx|ndhm)\b/gi, (m) => {
            const atIdx = m.indexOf('@');
            const head = m.slice(0, atIdx);
            return `${head.slice(0, Math.min(2, head.length))}***${m.slice(atIdx)}`;
        });
    if (text.length > maxLen) {
        return `${text.slice(0, maxLen)}...`;
    }
    return text;
}

function normalizeAbdmCodeValue(rawCode) {
    if (rawCode === undefined || rawCode === null || rawCode === '') return null;
    const clean = String(rawCode).trim().toUpperCase();
    if (!clean) return null;
    if (/^\d{3,5}$/.test(clean)) return `ABDM-${clean}`;
    return clean.slice(0, 64);
}

function extractAbdmErrorCode(err) {
    if (!err) return null;
    const direct = normalizeAbdmCodeValue(err.abdmCode);
    if (direct && direct !== 'ABDM_API_ERROR') return direct;
    const data = (err.response && err.response.data) || err.abdmDetails || err.responseData;
    if (data && typeof data === 'object') {
        const primary = Array.isArray(data) ? data[0] : data;
        if (primary && typeof primary === 'object') {
            const firstErr = (Array.isArray(primary.errors) && primary.errors[0]) || primary.error || null;
            const nested = (firstErr && typeof firstErr === 'object' && (firstErr.code || firstErr.errorCode))
                || primary.code
                || primary.errorCode;
            const norm = normalizeAbdmCodeValue(nested);
            if (norm) return norm;
        }
    }
    if (err.abdmCode) return normalizeAbdmCodeValue(err.abdmCode);
    if (err.code) return String(err.code).trim().toUpperCase().slice(0, 64);
    return null;
}

function parseRetryAfterHeader(headers, nowMs = Date.now(), maxRetryAfterMs = 10000) {
    if (!headers || typeof headers !== 'object') return null;
    const raw = headers['retry-after'] ?? headers['Retry-After'] ?? headers['RETRY-AFTER'];
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (/^\d+(?:\.\d+)?$/.test(str)) {
        const ms = Math.ceil(Number(str) * 1000);
        if (!Number.isFinite(ms) || ms < 0) return null;
        return Math.min(maxRetryAfterMs, ms);
    }
    const targetMs = Date.parse(str);
    if (Number.isFinite(targetMs)) {
        const delta = Math.max(0, targetMs - nowMs);
        return Math.min(maxRetryAfterMs, delta);
    }
    return null;
}

function resolveHttpStatus(err) {
    if (!err) return null;
    const resStatus = err.response && Number(err.response.status);
    if (Number.isInteger(resStatus) && resStatus >= 100 && resStatus <= 599) return resStatus;
    const directStatus = Number(err.status ?? err.statusCode);
    if (Number.isInteger(directStatus) && directStatus >= 100 && directStatus <= 599) return directStatus;
    return null;
}

function classifyAbdmError(err, ctx = {}) {
    if (!err) {
        return {
            category: ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR,
            httpStatus: 502,
            abdmCode: null,
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: 'Unknown ABDM error',
        };
    }

    const rawCode = String(err.code || '').trim().toUpperCase();
    const httpStatus = resolveHttpStatus(err);
    const hasHttpResponse = Boolean(err.response && Number.isInteger(err.response.status));
    const abdmCode = extractAbdmErrorCode(err);
    const retryAfterMs = Number.isFinite(err.retryAfterMs)
        ? Math.min(ctx.maxRetryAfterMs ?? 10000, Math.max(0, err.retryAfterMs))
        : parseRetryAfterHeader(err.response && err.response.headers, ctx.nowMs ?? Date.now(), ctx.maxRetryAfterMs ?? 10000);

    const safeMsg = redactSensitiveText(
        err.message || (err.abdmDetails && err.abdmDetails.message) || 'ABDM Gateway request failed',
        300
    );

    // Explicitly non-retryable local guards / circuit / concurrency controls
    if (err.isOutboundBlocked || rawCode === 'LOCAL_ABDM_OUTBOUND_BLOCKED' || rawCode === 'ABDM_OUTBOUND_BLOCKED') {
        return {
            category: ERROR_CATEGORIES.AUTHORIZATION_ERROR,
            httpStatus: httpStatus || 503,
            abdmCode: abdmCode || rawCode || 'LOCAL_ABDM_OUTBOUND_BLOCKED',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (err.isCircuitOpen || rawCode === 'ABDM_CIRCUIT_OPEN' || err.category === ERROR_CATEGORIES.CIRCUIT_OPEN) {
        return {
            category: ERROR_CATEGORIES.CIRCUIT_OPEN,
            httpStatus: httpStatus || 503,
            abdmCode: abdmCode || 'ABDM_CIRCUIT_OPEN',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : null,
            message: safeMsg,
        };
    }

    if (err.isConcurrencyLimit || rawCode === 'ABDM_CONCURRENCY_LIMIT' || rawCode === 'ABDM_QUEUE_FULL' || err.category === ERROR_CATEGORIES.CONCURRENCY_LIMIT) {
        return {
            category: ERROR_CATEGORIES.CONCURRENCY_LIMIT,
            httpStatus: httpStatus || 429,
            abdmCode: abdmCode || rawCode || 'ABDM_CONCURRENCY_LIMIT',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : null,
            message: safeMsg,
        };
    }

    if (err.isAborted || rawCode === 'ABORT_ERR' || rawCode === 'ERR_CANCELED') {
        const isTimeoutAbort = Boolean(err.isTimeout || TIMEOUT_ERROR_CODES.has(rawCode));
        if (!isTimeoutAbort) {
            return {
                category: ERROR_CATEGORIES.NETWORK_ERROR,
                httpStatus: httpStatus || 499,
                abdmCode: rawCode || 'REQUEST_ABORTED',
                retryable: false,
                isPreConnectFailure: Boolean(err.isConnectTimeout),
                isTimeout: false,
                retryAfterMs: null,
                message: safeMsg || 'ABDM request aborted',
            };
        }
    }

    // Timeout checks
    const isConnectTimeout = Boolean(
        err.isConnectTimeout || rawCode === 'ERR_CONNECT_TIMEOUT' || rawCode === 'ABDM_CONNECT_TIMEOUT'
    );
    const isTimeout = Boolean(
        err.isTimeout
        || isConnectTimeout
        || TIMEOUT_ERROR_CODES.has(rawCode)
        || httpStatus === 408
        || httpStatus === 504
        || (err.name === 'AxiosError' && /timeout/i.test(safeMsg))
    );
    if (isTimeout) {
        // Fail closed: unless socket/connection monitor explicitly proved connection never succeeded,
        // never mark a timeout as pre-connect (prevents duplicate writes when TTFB exceeds connectTimeoutMs).
        const provenUnestablished = Boolean(
            isConnectTimeout
            && !hasHttpResponse
            && err.socketConnected !== true
            && (err.connectionProvenUnestablished === true || rawCode === 'ERR_CONNECT_TIMEOUT')
        );
        return {
            category: ERROR_CATEGORIES.GATEWAY_TIMEOUT,
            httpStatus: httpStatus || (httpStatus === 408 ? 408 : 504),
            abdmCode: abdmCode || (httpStatus === 408 ? 'HTTP_408' : (isConnectTimeout ? 'ABDM_CONNECT_TIMEOUT' : 'GATEWAY_TIMEOUT')),
            retryable: true,
            isPreConnectFailure: provenUnestablished,
            isTimeout: true,
            retryAfterMs,
            message: safeMsg || 'ABDM Gateway request timed out',
        };
    }

    // Pre-connect DNS / TCP failure (safe because zero HTTP bytes were written to peer)
    if (!hasHttpResponse && PRE_CONNECT_ERROR_CODES.has(rawCode) && err.socketConnected !== true) {
        return {
            category: ERROR_CATEGORIES.NETWORK_ERROR,
            httpStatus: httpStatus || 503,
            abdmCode: rawCode,
            retryable: true,
            isPreConnectFailure: true,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg || `Network connect failure (${rawCode})`,
        };
    }

    // Post-connect TCP reset / socket close (ambiguous — packet may have reached peer)
    if (!hasHttpResponse && POST_CONNECT_NETWORK_CODES.has(rawCode)) {
        return {
            category: ERROR_CATEGORIES.NETWORK_ERROR,
            httpStatus: httpStatus || 502,
            abdmCode: rawCode,
            retryable: true,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg || `Network socket error (${rawCode})`,
        };
    }

    // Rate limit (429)
    if (httpStatus === 429) {
        return {
            category: ERROR_CATEGORIES.RATE_LIMITED,
            httpStatus: 429,
            abdmCode: abdmCode || 'ABDM_RATE_LIMITED',
            retryable: true,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs,
            message: safeMsg || 'ABDM Gateway rate limit exceeded',
        };
    }

    // Auth / Authz / Config
    if (err.isConfigError) {
        return {
            category: ERROR_CATEGORIES.AUTHENTICATION_ERROR,
            httpStatus: httpStatus || 503,
            abdmCode: abdmCode || 'ABDM_NOT_CONFIGURED',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (httpStatus === 401 || ABDM_AUTH_ERROR_CODES.has(abdmCode)) {
        return {
            category: ERROR_CATEGORIES.AUTHENTICATION_ERROR,
            httpStatus: httpStatus || 401,
            abdmCode: abdmCode || 'ABDM_UNAUTHORIZED',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (httpStatus === 403) {
        return {
            category: ERROR_CATEGORIES.AUTHORIZATION_ERROR,
            httpStatus: 403,
            abdmCode: abdmCode || 'ABDM_FORBIDDEN',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (ABDM_DUPLICATE_CODES.has(abdmCode) || /duplicate/i.test(safeMsg) || rawCode.includes('DUPLICATE')) {
        return {
            category: ERROR_CATEGORIES.DUPLICATE_REQUEST,
            httpStatus: httpStatus || 409,
            abdmCode: abdmCode || 'DUPLICATE_REQUEST',
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (httpStatus === 400 || httpStatus === 404 || httpStatus === 405 || httpStatus === 409 || httpStatus === 415 || httpStatus === 422) {
        return {
            category: ERROR_CATEGORIES.VALIDATION_ERROR,
            httpStatus,
            abdmCode: abdmCode || `HTTP_${httpStatus}`,
            retryable: false,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs: null,
            message: safeMsg,
        };
    }

    if (httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || (httpStatus && httpStatus >= 500)) {
        return {
            category: ERROR_CATEGORIES.GATEWAY_UNAVAILABLE,
            httpStatus,
            abdmCode: abdmCode || `HTTP_${httpStatus}`,
            retryable: httpStatus === 502 || httpStatus === 503 || httpStatus === 500,
            isPreConnectFailure: false,
            isTimeout: false,
            retryAfterMs,
            message: safeMsg,
        };
    }

    return {
        category: ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR,
        httpStatus: httpStatus || 502,
        abdmCode: abdmCode || null,
        retryable: false,
        isPreConnectFailure: false,
        isTimeout: false,
        retryAfterMs: null,
        message: safeMsg || 'Unknown ABDM gateway error',
    };
}

/**
 * Enrich an Error in-place with normalized resilience metadata without discarding original response/ABDM fields.
 */
function normalizeAbdmError(err, ctx = {}) {
    const base = err instanceof Error ? err : new Error(redactSensitiveText(err && err.message ? err.message : String(err || 'ABDM error')));
    const info = classifyAbdmError(base, ctx);
    try {
        base.category = info.category;
        if (!base.status && info.httpStatus) base.status = info.httpStatus;
        if ((!base.abdmCode || base.abdmCode === 'ABDM_API_ERROR') && info.abdmCode) base.abdmCode = info.abdmCode;
        base.retryable = Boolean(info.retryable);
        base.isTimeout = Boolean(info.isTimeout);
        base.isPreConnectFailure = Boolean(info.isPreConnectFailure);
        if (info.retryAfterMs !== null) base.retryAfterMs = info.retryAfterMs;
        if (ctx.requestId && !base.requestId) base.requestId = String(ctx.requestId);
        if (ctx.operationGroup && !base.operationGroup) base.operationGroup = String(ctx.operationGroup);
        base.abdmDiagnostics = {
            ...(base.abdmDiagnostics && typeof base.abdmDiagnostics === 'object' ? base.abdmDiagnostics : {}),
            category: info.category,
            status: base.status || info.httpStatus || null,
            url: (base.abdmDiagnostics && base.abdmDiagnostics.url) || (ctx.url ? safeUrlLabel(ctx.url) : null),
            requestId: (base.abdmDiagnostics && base.abdmDiagnostics.requestId) || ctx.requestId || base.requestId || null,
            operationGroup: ctx.operationGroup || base.operationGroup || null,
            retryable: Boolean(info.retryable),
            isTimeout: Boolean(info.isTimeout),
            isPreConnectFailure: Boolean(info.isPreConnectFailure),
            retryAfterMs: info.retryAfterMs,
        };
    } catch (_) {
        // Ignore frozen/non-extensible error objects
    }
    return base;
}

function toSafeErrorResponse(err, ctx = {}) {
    const normalized = normalizeAbdmError(err, ctx);
    const status = resolveHttpStatus(normalized) || 502;
    return {
        success: false,
        category: normalized.category || ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR,
        code: normalized.abdmCode || normalized.code || 'ABDM_API_ERROR',
        status,
        message: redactSensitiveText(normalized.message, 300) || 'ABDM request failed',
        requestId: normalized.requestId || null,
        retryable: Boolean(normalized.retryable),
        retryAfterMs: Number.isFinite(normalized.retryAfterMs) ? normalized.retryAfterMs : null,
    };
}

module.exports = {
    ERROR_CATEGORIES,
    PRE_CONNECT_ERROR_CODES,
    TIMEOUT_ERROR_CODES,
    POST_CONNECT_NETWORK_CODES,
    safeUrlLabel,
    redactSensitiveText,
    extractAbdmErrorCode,
    parseRetryAfterHeader,
    resolveHttpStatus,
    classifyAbdmError,
    normalizeAbdmError,
    toSafeErrorResponse,
};
