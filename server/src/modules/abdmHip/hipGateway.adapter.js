'use strict';
const crypto = require('crypto');
const net = require('net');
const https = require('https');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const defaultConfig = require('../abdm/abdm.config');
const defaultAbdmClient = require('../abdm/abdm.client');
const ipv4HttpsAgent = new https.Agent({ family: 4, keepAlive: true });
const {
    HIP_V3_PATHS,
    HI_TYPE_SET,
    UUID_REGEX,
    ABDM_TEXT_REGEX,
    ABDM_PHONE_E164_REGEX,
    formatAbdmTimestamp,
    buildGatewayHeaders,
    validateGenerateTokenPayload,
    validateLinkCareContextPayload,
} = require('./hipConstants');

const FORBIDDEN_DATA_PUSH_HOSTS = new Set([
    'localhost',
    'localhost.localdomain',
    'metadata',
    'metadata.google.internal',
    'instance-data',
]);
const FORBIDDEN_DATA_PUSH_SUFFIXES = Object.freeze([
    '.local',
    '.internal',
    '.localhost',
    '.localdomain',
    '.home',
    '.lan',
    '.arpa',
    '.corp',
    '.intranet',
    '.private',
]);

function validateDataPushUrl(rawUrl, { allowTestLoopback = true } = {}) {
    const url = String(rawUrl || '').trim();
    if (!url) {
        const err = new Error('HIU dataPushUrl is required');
        err.status = 400;
        err.code = 'INVALID_DATA_PUSH_URL';
        throw err;
    }

    let parsed;
    try {
        parsed = new URL(url);
    } catch (_) {
        const err = new Error(`Invalid HIU dataPushUrl: '${url}'`);
        err.status = 400;
        err.code = 'INVALID_DATA_PUSH_URL';
        throw err;
    }

    if (parsed.username || parsed.password) {
        const err = new Error('HIU dataPushUrl must not contain embedded userinfo credentials');
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    const cleanHost = String(parsed.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    const isTestEnv = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test';
    const portNum = parsed.port ? Number(parsed.port) : null;
    const isTestLoopbackTarget =
        allowTestLoopback &&
        isTestEnv &&
        parsed.protocol === 'http:' &&
        cleanHost === '127.0.0.1' &&
        Number.isInteger(portNum) &&
        portNum >= 1024 &&
        portNum <= 65535;

    if (isTestLoopbackTarget) {
        return { parsed, url, isTestLoopback: true };
    }

    if (parsed.protocol !== 'https:') {
        const err = new Error(`HIU dataPushUrl must use https:// (got '${parsed.protocol}')`);
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    if (parsed.port && parsed.port !== '443') {
        const err = new Error('HIU dataPushUrl must use standard HTTPS port 443');
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    if (!cleanHost || cleanHost.endsWith('.') || !cleanHost.includes('.')) {
        const err = new Error(`SSRF protection blocked invalid/non-public HIU dataPushUrl host '${cleanHost}'`);
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    if (FORBIDDEN_DATA_PUSH_HOSTS.has(cleanHost)) {
        const err = new Error(`SSRF protection blocked forbidden HIU dataPushUrl host '${cleanHost}'`);
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    for (const suffix of FORBIDDEN_DATA_PUSH_SUFFIXES) {
        if (cleanHost === suffix.slice(1) || cleanHost.endsWith(suffix)) {
            const err = new Error(`SSRF protection blocked internal domain suffix '${suffix}' in dataPushUrl`);
            err.status = 400;
            err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
            throw err;
        }
    }

    const ipFamily = net.isIP(cleanHost);
    if (
        ipFamily !== 0 ||
        /^\d+$/.test(cleanHost) ||
        /^0x[0-9a-f]+$/i.test(cleanHost) ||
        /^0[0-7]+\./.test(cleanHost) ||
        cleanHost.split('.').every((seg) => /^0x[0-9a-f]+$|^\d+$/i.test(seg))
    ) {
        const err = new Error('SSRF protection blocked raw/numeric IP literal in HIU dataPushUrl');
        err.status = 400;
        err.code = 'SSRF_BLOCKED_DATA_PUSH_URL';
        throw err;
    }

    return { parsed, url, isTestLoopback: false };
}

const stripTrailingSlash = (s) => String(s || '').replace(/\/+$/, '');

const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-client-secret|client-secret|x-auth-token|x-link-token)$/i;
const SENSITIVE_HEADER_FRAGMENT_RE = /authorization|secret|password|token/i;

function isMockLinkTokenEnabled(abdmConfig = defaultConfig) {
    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    const cfgEnv = String(process.env.ABDM_ENV || (abdmConfig && abdmConfig.env) || '').trim().toLowerCase();
    if (nodeEnv === 'production' || cfgEnv === 'production' || (abdmConfig && abdmConfig.env === 'production')) {
        return false;
    }
    // Never allow ABDM_MOCK_LINK_TOKEN=true to hijack live Gateway calls when ABDM credentials are configured
    if (hasConfiguredGatewayCredentials(abdmConfig)) {
        return false;
    }
    return process.env.ABDM_MOCK_LINK_TOKEN === 'true';
}

function isMockCareContextLinkEnabled(abdmConfig = defaultConfig) {
    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    const cfgEnv = String(process.env.ABDM_ENV || (abdmConfig && abdmConfig.env) || '').trim().toLowerCase();
    if (nodeEnv === 'production' || cfgEnv === 'production' || (abdmConfig && abdmConfig.env === 'production')) {
        return false;
    }
    // Never allow mock care-context linking when live ABDM Gateway credentials are configured
    if (hasConfiguredGatewayCredentials(abdmConfig)) {
        return false;
    }
    const rawFlag = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
    if (rawFlag !== undefined && String(rawFlag).trim() !== '') {
        return rawFlag === 'true';
    }
    return isMockLinkTokenEnabled(abdmConfig);
}

/**
 * Identifies whether a persisted HipLinkToken record was generated locally in mock mode
 * (`mock-abdm-link-token-<requestId>`) so it is never replayed as X-LINK-TOKEN to live ABDM Gateway.
 */
function isMockPersistedLinkToken(tokenDoc) {
    if (!tokenDoc) return false;
    if (tokenDoc.encryptionVersion === 'mock' || tokenDoc.mocked === true) return true;
    if (tokenDoc.requestId && tokenDoc.tokenHash) {
        const expectedMockHash = crypto
            .createHash('sha256')
            .update(`mock-abdm-link-token-${tokenDoc.requestId}`, 'utf8')
            .digest('hex');
        if (tokenDoc.tokenHash === expectedMockHash) return true;
    }
    if (tokenDoc.tokenEncrypted && typeof tokenDoc.decryptLinkToken === 'function') {
        try {
            const plain = tokenDoc.decryptLinkToken();
            if (typeof plain === 'string' && plain.startsWith('mock-abdm-link-token-')) {
                return true;
            }
        } catch (_) {
            // Ignore decryption errors if encryption key is absent or ciphertext invalid
        }
    }
    return false;
}

function hasConfiguredGatewayCredentials(abdmConfig = defaultConfig) {
    if (abdmConfig && typeof abdmConfig.isConfigured === 'function') {
        return Boolean(abdmConfig.isConfigured());
    }
    return Boolean(
        abdmConfig &&
        String(abdmConfig.clientId || '').trim() &&
        String(abdmConfig.clientSecret || '').trim()
    );
}

function isMockSmsNotifyEnabled(abdmConfig = defaultConfig) {
    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    const cfgEnv = String(process.env.ABDM_ENV || (abdmConfig && abdmConfig.env) || '').trim().toLowerCase();
    if (nodeEnv === 'production' || cfgEnv === 'production' || (abdmConfig && abdmConfig.env === 'production')) {
        return false;
    }
    const rawFlag = process.env.ABDM_MOCK_SMS_NOTIFY;
    if (rawFlag !== undefined && String(rawFlag).trim() !== '') {
        return rawFlag.trim().toLowerCase() === 'true';
    }
    // Never let ABDM_MOCK_LINK_TOKEN=true hijack SMS Deep-Link when ABDM Gateway credentials are configured
    if (hasConfiguredGatewayCredentials(abdmConfig)) {
        return false;
    }
    return isMockLinkTokenEnabled(abdmConfig);
}

function maskAbhaNumberForLog(rawAbhaNumber) {
    const digits = String(rawAbhaNumber || '').replace(/\D/g, '');
    if (!digits) return null;
    if (digits.length <= 4) return '*'.repeat(digits.length);
    return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

function maskAbhaAddressForLog(rawAbhaAddress) {
    const str = String(rawAbhaAddress || '').trim();
    if (!str) return null;
    const atIdx = str.indexOf('@');
    if (atIdx <= 0) return '[REDACTED]';
    const local = str.slice(0, atIdx);
    const domain = str.slice(atIdx);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}***${domain}`;
}

function sanitizeOutboundLogBody(path, body) {
    if (!body || typeof body !== 'object') return body;
    if (path === HIP_V3_PATHS.SMS_NOTIFY && body.notification) {
        return {
            notification: {
                phoneNo: body.notification.phoneNo
                    ? `******${String(body.notification.phoneNo).slice(-4)}`
                    : null,
                hip: body.notification.hip,
            },
        };
    }
    if (path === HIP_V3_PATHS.GENERATE_LINK_TOKEN) {
        return {
            abhaNumber: maskAbhaNumberForLog(body.abhaNumber),
            abhaAddress: maskAbhaAddressForLog(body.abhaAddress),
            name: body.name ? '[REDACTED]' : null,
            gender: body.gender || null,
            yearOfBirth: body.yearOfBirth ?? null,
        };
    }
    return body;
}

function sanitizeHeaders(headers) {
    if (headers === undefined || headers === null) return null;
    if (typeof headers !== 'object') return headers;
    const raw = typeof headers.toJSON === 'function' ? headers.toJSON() : headers;
    const sanitized = {};
    for (const [key, value] of Object.entries(raw)) {
        if (SENSITIVE_HEADER_RE.test(key) || SENSITIVE_HEADER_FRAGMENT_RE.test(key)) {
            if (/^authorization$/i.test(key) && typeof value === 'string' && /^Bearer\s+/i.test(value.trim())) {
                sanitized[key] = 'Bearer [REDACTED]';
            } else {
                sanitized[key] = '[REDACTED]';
            }
        } else {
            sanitized[key] = value;
        }
    }
    return sanitized;
}

function safeStringify(val) {
    if (val === undefined) return undefined;
    if (typeof val === 'string') return val;
    try {
        return JSON.stringify(val);
    } catch (_) {
        return String(val);
    }
}

function logUpstreamHttpError(err, {
    method = 'POST',
    url = null,
    requestUrl = null,
    requestHeaders = undefined,
    requestData = undefined,
    includeOutboundRequest = false,
} = {}) {
    if (!err) return;
    const hasUpstreamHttp = Boolean(err.response || err.abdmDiagnostics);
    if (!hasUpstreamHttp && !includeOutboundRequest) return;

    const status = err.response ? err.response.status : err.status;
    const headers = err.response && err.response.headers ? sanitizeHeaders(err.response.headers) : undefined;
    const data = err.response ? err.response.data : err.abdmDetails;
    const reqMethod = (err.config && err.config.method ? String(err.config.method).toUpperCase() : null)
        || (err.abdmDiagnostics && err.abdmDiagnostics.method)
        || String(method || 'POST').toUpperCase();
    const reqUrl = (err.config && err.config.url)
        || (err.abdmDiagnostics && err.abdmDiagnostics.url)
        || url
        || null;

    const logPayload = {
        method: reqMethod,
        url: reqUrl,
        message: err.message,
        status,
        headers,
        headersJson: safeStringify(headers),
        data,
        dataJson: safeStringify(data),
    };

    if (includeOutboundRequest) {
        logPayload.outboundRequest = {
            method: String(method || 'POST').toUpperCase(),
            url: requestUrl || url || null,
            headers: sanitizeHeaders(requestHeaders),
            data: requestData !== undefined ? requestData : null,
        };
    }

    const prefix = hasUpstreamHttp
        ? '[ABDM-HIP Gateway] Upstream HTTP error response:'
        : '[ABDM-HIP Gateway] Outbound request error:';
    console.error(prefix, logPayload);

    try {
        Object.defineProperty(err, '_abdmHipUpstreamLogged', {
            value: true,
            configurable: true,
        });
    } catch (_) {
        // ignore non-extensible errors
    }
}

class AbdmOutboundBlockedError extends Error {
    constructor(message = 'Outbound ABDM HTTP request is blocked in offline/test mode.', details = null) {
        super(message);
        this.name = 'AbdmOutboundBlockedError';
        this.status = 503;
        this.code = 'ABDM_OUTBOUND_BLOCKED';
        this.isOutboundBlocked = true;
        this.details = details || { blocked: true, code: 'ABDM_OUTBOUND_BLOCKED' };
    }
}

/**
 * Throws AbdmOutboundBlockedError before any token fetch or network I/O
 * when outbound blocking is active and no explicit test mock transport is injected.
 */
function assertOutboundAllowed({ url, hasInjectedTransport = false, config = defaultConfig } = {}) {
    if (hasInjectedTransport) {
        return { allowed: true, mocked: true };
    }

    const envFlag = String(process.env.ABDM_BLOCK_OUTBOUND || '').trim().toLowerCase();
    const configFlag = Boolean(config && config.blockOutbound === true);
    const shouldBlockUrlState = config && typeof config.shouldBlockOutboundUrl === 'function'
        ? config.shouldBlockOutboundUrl(url)
        : null;

    let blocked = false;
    let reason = '';

    if (envFlag === 'all' || envFlag === 'strict') {
        blocked = true;
        reason = `ABDM_BLOCK_OUTBOUND=${envFlag}`;
    } else if (shouldBlockUrlState && typeof shouldBlockUrlState.blocked === 'boolean') {
        blocked = shouldBlockUrlState.blocked;
        reason = shouldBlockUrlState.reason || 'config.shouldBlockOutboundUrl';
    } else if (envFlag === 'true' || configFlag) {
        blocked = true;
        reason = envFlag === 'true'
            ? 'ABDM_BLOCK_OUTBOUND=true'
            : 'config.blockOutbound=true';
    }

    if (blocked) {
        throw new AbdmOutboundBlockedError(
            `ABDM_OUTBOUND_BLOCKED: Blocked outbound request to ${String(url || 'external endpoint')} (${reason})`,
            { url: String(url || ''), reason }
        );
    }

    return { allowed: true, mocked: false };
}

class HipGatewayAdapter {
    constructor({ config, abdmClient, httpClient, tokenProvider } = {}) {
        this.config = config || defaultConfig;
        this.abdmClient = abdmClient || defaultAbdmClient;
        this.httpClient = httpClient || null;
        this.tokenProvider = typeof tokenProvider === 'function' ? tokenProvider : null;
    }

    _hasInjectedTransport() {
        return Boolean(this.httpClient);
    }

    _gatewayUrl(path) {
        const base = stripTrailingSlash(this.config && this.config.gatewayBase);
        if (!base) {
            throw new Error('ABDM gatewayBase is not configured');
        }
        return `${base}${path}`;
    }

    async _resolveAccessToken() {
        if (this.tokenProvider) {
            return await this.tokenProvider();
        }
        if (this.abdmClient && typeof this.abdmClient.getGatewayToken === 'function') {
            return await this.abdmClient.getGatewayToken();
        }
        throw new Error('No gateway tokenProvider or abdmClient.getGatewayToken() available');
    }

    _agentFor(url) {
        return String(url || '').startsWith('https://') ? ipv4HttpsAgent : undefined;
    }

    async _dispatchPost(url, payload, headers) {
        const transport = this.httpClient || axios;
        const httpsAgent = !this.httpClient ? this._agentFor(url) : undefined;
        if (typeof transport === 'function') {
            return await transport({
                method: 'post',
                url,
                data: payload,
                headers,
                timeout: (this.config && this.config.timeoutMs) || 25000,
                maxRedirects: 0,
                ...(httpsAgent ? { httpsAgent } : {}),
            });
        }
        if (typeof transport.post === 'function') {
            return await transport.post(url, payload, {
                headers,
                timeout: (this.config && this.config.timeoutMs) || 25000,
                maxRedirects: 0,
                ...(httpsAgent ? { httpsAgent } : {}),
            });
        }
        if (typeof transport.request === 'function') {
            return await transport.request({
                method: 'post',
                url,
                data: payload,
                headers,
                timeout: (this.config && this.config.timeoutMs) || 25000,
                maxRedirects: 0,
                ...(httpsAgent ? { httpsAgent } : {}),
            });
        }
        throw new Error('Invalid httpClient supplied to HipGatewayAdapter');
    }

    async _sendGatewayPost({ path, hipId, body, linkToken, requestId, timestamp, validator, omitHipIdHeader = false }) {
        const url = this._gatewayUrl(path);

        // Enforce outbound network guard BEFORE fetching token or hitting transport
        assertOutboundAllowed({
            url,
            hasInjectedTransport: this._hasInjectedTransport(),
            config: this.config,
        });

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new Error('Gateway request body must be a non-null object');
        }
        if (typeof validator === 'function') {
            validator(body);
        }

        const isGenerateToken = path === HIP_V3_PATHS.GENERATE_LINK_TOKEN;
        const shouldLogSanitizedOutbound = isGenerateToken || path === HIP_V3_PATHS.SMS_NOTIFY;
        let headers;
        let retriedAuth = false;

        while (true) {
            try {
                const accessToken = await this._resolveAccessToken();
                headers = buildGatewayHeaders({
                    accessToken,
                    cmId: this.config && this.config.xCmId,
                    hipId,
                    requestId,
                    timestamp,
                    linkToken,
                    omitHipIdHeader,
                });

                if (shouldLogSanitizedOutbound) {
                    const logData = sanitizeOutboundLogBody(path, body);
                    console.log('[ABDM-HIP Gateway] Outbound request:', {
                        method: 'POST',
                        url,
                        headers: sanitizeHeaders(headers),
                        data: logData,
                    });
                }

                const response = await this._dispatchPost(url, body, headers);
                return {
                    status: (response && response.status) || 202,
                    requestId: headers['REQUEST-ID'],
                    timestamp: headers.TIMESTAMP,
                    url,
                    headers,
                    data: response ? response.data : null,
                };
            } catch (err) {
                const status = (err && err.response && err.response.status) || (err && err.status);
                if (status === 401 && !retriedAuth) {
                    retriedAuth = true;
                    if (this.abdmClient) {
                        if (typeof this.abdmClient.clearTokenCache === 'function') {
                            this.abdmClient.clearTokenCache();
                        } else {
                            this.abdmClient.token = null;
                            this.abdmClient.tokenExpiry = 0;
                        }
                    }
                    continue;
                }
                logUpstreamHttpError(err, {
                    method: 'POST',
                    url,
                    requestUrl: url,
                    requestHeaders: shouldLogSanitizedOutbound ? headers : undefined,
                    requestData: shouldLogSanitizedOutbound
                        ? sanitizeOutboundLogBody(path, body)
                        : undefined,
                    includeOutboundRequest: shouldLogSanitizedOutbound,
                });
                throw err;
            }
        }
    }

    _mockGatewayPost({ path, hipId, linkToken = null, body, requestId, timestamp, validator, omitHipIdHeader = false, note, mockData }) {
        const url = this._gatewayUrl(path);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new Error('Gateway request body must be a non-null object');
        }
        if (typeof validator === 'function') {
            validator(body);
        }

        const headers = buildGatewayHeaders({
            accessToken: null,
            cmId: this.config && this.config.xCmId,
            hipId,
            requestId,
            timestamp,
            linkToken,
            omitHipIdHeader,
        });

        console.log(
            `[ABDM-HIP Gateway] [MOCK MODE] Skipping outbound ${path} request (NODE_ENV=%s)`,
            String(process.env.NODE_ENV || 'development'),
            {
                method: 'POST',
                url,
                headers: sanitizeHeaders(headers),
                data: sanitizeOutboundLogBody(path, body),
                mocked: true,
            }
        );

        return {
            status: 200,
            mocked: true,
            note,
            requestId: headers['REQUEST-ID'],
            timestamp: headers.TIMESTAMP,
            url,
            headers,
            data: typeof mockData === 'function' ? mockData(headers) : mockData,
        };
    }

    async generateLinkToken({ hipId, body, requestId, timestamp }) {
        if (isMockLinkTokenEnabled(this.config)) {
            return this._mockGatewayPost({
                path: HIP_V3_PATHS.GENERATE_LINK_TOKEN,
                hipId,
                body,
                requestId,
                timestamp,
                validator: validateGenerateTokenPayload,
                note: 'Local development mock generate-token response (ABDM_MOCK_LINK_TOKEN=true); outbound HTTP call skipped.',
                mockData: (headers) => ({
                    status: 'MOCK_ACCEPTED',
                    mocked: true,
                    linkToken: `mock-abdm-link-token-${headers['REQUEST-ID']}`,
                }),
            });
        }

        return this._sendGatewayPost({
            path: HIP_V3_PATHS.GENERATE_LINK_TOKEN,
            hipId,
            body,
            requestId,
            timestamp,
            validator: validateGenerateTokenPayload,
        });
    }

    async linkCareContext({ hipId, linkToken, body, requestId, timestamp }) {
        if (!linkToken || typeof linkToken !== 'string' || !linkToken.trim()) {
            throw new Error("'linkToken' (X-LINK-TOKEN) is required for linkCareContext");
        }
        if (isMockCareContextLinkEnabled(this.config)) {
            return this._mockGatewayPost({
                path: HIP_V3_PATHS.LINK_CARE_CONTEXT,
                hipId,
                linkToken,
                body,
                requestId,
                timestamp,
                validator: validateLinkCareContextPayload,
                note: 'Local development mock link/carecontext response; outbound HTTP call skipped.',
                mockData: { status: 'MOCK_LINKED', mocked: true },
            });
        }
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.LINK_CARE_CONTEXT,
            hipId,
            linkToken,
            body,
            requestId,
            timestamp,
            validator: validateLinkCareContextPayload,
        });
    }

    async linkContextNotify({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.LINK_CONTEXT_NOTIFY,
            hipId,
            body,
            requestId,
            timestamp,
            validator: (payload) => {
                const n = payload && payload.notification;
                if (!n || typeof n !== 'object' || Array.isArray(n)) {
                    throw new Error("linkContextNotify requires a 'notification' payload object");
                }
                if (!n.patient || typeof n.patient.id !== 'string' || !n.patient.id.trim()) {
                    throw new Error('linkContextNotify requires notification.patient.id (ABHA address)');
                }
                const cc = n.careContext;
                if (!cc || typeof cc.patientReference !== 'string' || !cc.patientReference.trim() ||
                    typeof cc.careContextReference !== 'string' || !cc.careContextReference.trim()) {
                    throw new Error('linkContextNotify requires notification.careContext.{patientReference, careContextReference}');
                }
                if (!Array.isArray(n.hiTypes) || n.hiTypes.length === 0 || !n.hiTypes.every((ht) => HI_TYPE_SET.has(ht))) {
                    throw new Error('linkContextNotify requires notification.hiTypes as a non-empty array of valid HI types');
                }
                if (!n.hip || typeof n.hip.id !== 'string' || !n.hip.id.trim()) {
                    throw new Error('linkContextNotify requires notification.hip.id');
                }
            },
        });
    }

    async sendSmsNotify({ hipId, body, requestId, timestamp }) {
        const validateSmsNotifyPayload = (payload) => {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new Error('sendSmsNotify requires an object payload');
            }
            const n = payload.notification;
            if (!n || typeof n !== 'object' || Array.isArray(n)) {
                throw new Error("sendSmsNotify requires a 'notification' payload object");
            }
            if (!n.phoneNo || typeof n.phoneNo !== 'string' || !ABDM_PHONE_E164_REGEX.test(n.phoneNo.trim())) {
                throw new Error('sendSmsNotify requires notification.phoneNo in valid E.164 format (+91XXXXXXXXXX)');
            }
            if (!n.hip || typeof n.hip.id !== 'string' || !n.hip.id.trim()) {
                throw new Error('sendSmsNotify requires notification.hip.id');
            }
            if (n.hip.name !== undefined && n.hip.name !== null) {
                if (typeof n.hip.name !== 'string' || !ABDM_TEXT_REGEX.test(n.hip.name.trim())) {
                    const err = new Error('sendSmsNotify notification.hip.name contains invalid characters or exceeds 255 characters');
                    err.status = 400;
                    err.code = 'INVALID_HIP_NAME';
                    throw err;
                }
            }
            if (Object.prototype.hasOwnProperty.call(n, 'careContextInfo') ||
                Object.prototype.hasOwnProperty.call(n, 'receiverName')) {
                throw new Error('HIE-CM v3 sms/notify2 must not include legacy receiverName or careContextInfo fields');
            }
        };

        if (isMockSmsNotifyEnabled(this.config)) {
            return this._mockGatewayPost({
                path: HIP_V3_PATHS.SMS_NOTIFY,
                hipId,
                body,
                requestId,
                timestamp,
                omitHipIdHeader: true,
                validator: validateSmsNotifyPayload,
                note: 'Local simulation mock sms/notify2 response; outbound ABDM HTTP call skipped.',
                mockData: { status: 'MOCK_QUEUED', mocked: true, deliveryMode: 'LOCAL_MOCK' },
            });
        }

        return this._sendGatewayPost({
            path: HIP_V3_PATHS.SMS_NOTIFY,
            hipId,
            body,
            requestId,
            timestamp,
            omitHipIdHeader: true,
            validator: validateSmsNotifyPayload,
        });
    }

    async notifyContextUpdated(params) {
        return this.linkContextNotify(params);
    }

    async onDiscover({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.ON_DISCOVER,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendOnDiscover(params) {
        return this.onDiscover(params);
    }

    async onLinkInit({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.ON_LINK_INIT,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendOnLinkInit(params) {
        return this.onLinkInit(params);
    }

    async onLinkConfirm({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.ON_LINK_CONFIRM,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendOnLinkConfirm(params) {
        return this.onLinkConfirm(params);
    }

    async onConsentNotify({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.ON_CONSENT_NOTIFY,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendOnConsentNotify(params) {
        return this.onConsentNotify(params);
    }

    async onHealthInfoRequest({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.ON_HEALTH_INFO_REQUEST,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendOnHealthInfoRequest(params) {
        return this.onHealthInfoRequest(params);
    }

    async healthInfoNotify({ hipId, body, requestId, timestamp }) {
        return this._sendGatewayPost({
            path: HIP_V3_PATHS.HEALTH_INFO_NOTIFY,
            hipId,
            body,
            requestId,
            timestamp,
        });
    }

    async sendHealthInfoNotify(params) {
        return this.healthInfoNotify(params);
    }

    /**
     * Pushes Fidelius-encrypted health information directly to the HIU's `dataPushUrl`
     * with HTTPS/SSRF enforcement, ABDM correlation headers, and NEVER attaching Gateway tokens.
     */
    async pushEncryptedHealthInfo(dataPushUrl, payload, extraHeaders = {}) {
        const { url } = validateDataPushUrl(dataPushUrl, { allowTestLoopback: true });

        assertOutboundAllowed({
            url,
            hasInjectedTransport: this._hasInjectedTransport(),
            config: this.config,
        });

        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('Encrypted health info push payload must be a non-null object');
        }

        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
        };
        for (const [k, v] of Object.entries(extraHeaders || {})) {
            if (v === undefined || v === null) continue;
            // Never forward ABDM Gateway routing/session identity headers to a third-party HIU
            if (/^(x-cm-id|x-hip-id)$/i.test(k)) continue;
            if (/^authorization$/i.test(k)) {
                const trimmedAuth = String(v).trim();
                if (trimmedAuth) {
                    headers.Authorization = trimmedAuth;
                }
                continue;
            }
            if (/^request-id$/i.test(k)) {
                headers['REQUEST-ID'] = String(v).trim();
                continue;
            }
            if (/^timestamp$/i.test(k)) {
                headers.TIMESTAMP = String(v).trim();
                continue;
            }
            headers[k] = v;
        }

        if (!headers['REQUEST-ID']) {
            headers['REQUEST-ID'] = uuidv4();
        } else if (!UUID_REGEX.test(headers['REQUEST-ID'])) {
            throw new Error(`REQUEST-ID must be a valid UUID string (got '${headers['REQUEST-ID']}')`);
        }

        if (!headers.TIMESTAMP) {
            headers.TIMESTAMP = formatAbdmTimestamp();
        }

        const response = await this._dispatchPost(url, payload, headers);
        return {
            status: (response && response.status) || 202,
            url,
            headers,
            data: response ? response.data : null,
        };
    }
}

const defaultAdapter = new HipGatewayAdapter();

module.exports = defaultAdapter;
module.exports.HipGatewayAdapter = HipGatewayAdapter;
module.exports.AbdmOutboundBlockedError = AbdmOutboundBlockedError;
module.exports.assertOutboundAllowed = assertOutboundAllowed;
module.exports.validateDataPushUrl = validateDataPushUrl;
module.exports.sanitizeHeaders = sanitizeHeaders;
module.exports.sanitizeOutboundLogBody = sanitizeOutboundLogBody;
module.exports.isMockLinkTokenEnabled = isMockLinkTokenEnabled;
module.exports.isMockCareContextLinkEnabled = isMockCareContextLinkEnabled;
module.exports.isMockSmsNotifyEnabled = isMockSmsNotifyEnabled;
module.exports.isMockPersistedLinkToken = isMockPersistedLinkToken;
module.exports.hasConfiguredGatewayCredentials = hasConfiguredGatewayCredentials;
