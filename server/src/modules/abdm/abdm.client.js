'use strict';
/**
 * abdm.client.js - ABDM V3 client (gateway, ABHA, bridge, HIP calls).
 *
 * Rules:
 *  - NEVER log Aadhaar, OTPs, tokens, secrets or request bodies.
 *  - Aadhaar / mobile / OTP are RSA-encrypted with ABDM's public key before leaving this server.
 *  - Every call carries REQUEST-ID + TIMESTAMP + X-CM-ID (required by V3).
 */
const axios = require('axios');
const crypto = require('crypto');
const dns = require('dns');
const https = require('https');
const { v4: uuidv4 } = require('uuid');
const config = require('./abdm.config');
const { getResilienceConfig, resolveOperationTimeoutMs } = require('./resilience/abdmResilienceConfig');
const { normalizeAbdmError, redactSensitiveText } = require('./resilience/abdmResilienceErrors');
const { executeWithTimeouts, attachTimeoutSignalsToAxiosConfig } = require('./resilience/abdmTimeout');
const { RetryBudget, executeWithRetry } = require('./resilience/abdmRetryPolicy');
const { AbdmTrafficGuard } = require('./resilience/abdmTrafficGuard');
const { defaultMonitor } = require('./resilience/abdmResilienceMonitor');

try { dns.setDefaultResultOrder('ipv4first'); } catch (_) { /* older Node */ }
const ipv4HttpsAgent = new https.Agent({ family: 4, keepAlive: true });

function safeUrlLabel(rawUrl) {
    try {
        const u = new URL(String(rawUrl || ''));
        return `${u.origin}${u.pathname}`;
    } catch (_) {
        return String(rawUrl || '');
    }
}

const SENSITIVE_DETAIL_KEY_RE = /^(?:clientsecret|accesstoken|refreshtoken|xtoken|linktoken|privatekey|otp|otpvalue|aadhaar|mobile|phoneno|password|authorization|secret|token|jwt)$/i;

function sanitizeAbdmErrorDetails(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactSensitiveText(value);
    if (typeof value !== 'object') return value;
    if (depth > 5) return '[Truncated]';
    if (Array.isArray(value)) {
        return value.slice(0, 25).map((item) => sanitizeAbdmErrorDetails(item, depth + 1));
    }
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_DETAIL_KEY_RE.test(String(k))) {
            clean[k] = '[REDACTED]';
        } else {
            clean[k] = sanitizeAbdmErrorDetails(v, depth + 1);
        }
    }
    return clean;
}

function extractNonJsonErrorMessage(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    // WSO2 APIM XML fault (<ams:fault>...<ams:message> / <ams:description>)
    const xmlMsg = trimmed.match(/<(?:\w+:)?description>([^<]+)<\/(?:\w+:)?description>/i)
        || trimmed.match(/<(?:\w+:)?message>([^<]+)<\/(?:\w+:)?message>/i);
    if (xmlMsg && xmlMsg[1]) return xmlMsg[1].trim();
    // HTML error pages (e.g., AWS CloudFront / WAF 403 block: <TITLE> + <H2>)
    const titleMatch = trimmed.match(/<title>([^<]+)<\/title>/i);
    const h2Match = trimmed.match(/<h2[^>]*>([^<]+)<\/h2>/i);
    const title = titleMatch && titleMatch[1] ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
    const h2 = h2Match && h2Match[1] ? h2Match[1].replace(/\s+/g, ' ').trim() : '';
    if (title && h2 && h2.toLowerCase() !== title.toLowerCase()) {
        return `${title} (${h2})`;
    }
    if (title) return title;
    if (h2) return h2;
    return trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220) || null;
}

function formatBearer(rawToken) {
    const clean = String(rawToken || '').trim();
    if (!clean) return '';
    return /^Bearer\s+/i.test(clean) ? clean : `Bearer ${clean}`;
}

function normalizeErrorBody(raw) {
    if (raw === null || raw === undefined) return raw;
    if (Buffer.isBuffer(raw) || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
        try {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            const str = buf.toString('utf8').trim();
            if (!str) return null;
            try { return JSON.parse(str); } catch (_) { return str; }
        } catch (_) {
            return null;
        }
    }
    return raw;
}

function resolveOaepHashFromAlgorithm(encryptionAlgorithm) {
    const raw = String(encryptionAlgorithm || '').trim();
    if (!raw) {
        // Fallback only when ABDM omits the field; matches documented RSA/ECB/OAEPWithSHA-1AndMGF1Padding
        return { algorithm: 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding', oaepHash: 'sha1' };
    }
    const upper = raw.toUpperCase();
    if (upper === 'RSA/ECB/OAEPWITHSHA-1ANDMGF1PADDING' || (upper.includes('OAEP') && /SHA-?1\b/.test(upper))) {
        return { algorithm: raw, oaepHash: 'sha1' };
    }
    if (upper === 'RSA/ECB/OAEPWITHSHA-256ANDMGF1PADDING' || (upper.includes('OAEP') && /SHA-?256\b/.test(upper))) {
        return { algorithm: raw, oaepHash: 'sha256' };
    }
    throw new Error(`Unsupported ABDM public certificate encryptionAlgorithm: ${raw}`);
}

function extractUserTokens(data) {
    if (!data || typeof data !== 'object') return null;
    const t = data.tokens && typeof data.tokens === 'object' ? data.tokens : data;
    const token = t.token || data.token || null;
    const refreshToken = t.refreshToken || data.refreshToken || null;
    const tToken = t.tToken || data.tToken || null;
    const expiresIn = Number(t.expiresIn || data.expiresIn) || null;
    const refreshExpiresIn = Number(t.refreshExpiresIn || data.refreshExpiresIn) || null;
    if (!token && !refreshToken && !tToken) return null;
    return { token, refreshToken, tToken, expiresIn, refreshExpiresIn };
}

class AbdmConfigError extends Error {
    constructor(message = 'ABDM is not configured. Set ABDM_CLIENT_ID and ABDM_CLIENT_SECRET in the server environment.') {
        super(message);
        this.name = 'AbdmConfigError';
        this.status = 503;
        this.isConfigError = true;
    }
}

class AbdmOutboundBlockedError extends Error {
    constructor(message = 'External ABDM HTTP requests are blocked in local test mode (set ABDM_BLOCK_OUTBOUND=false to allow).', diagnostics = null) {
        super(message);
        this.name = 'AbdmOutboundBlockedError';
        this.status = 503;
        this.code = 'LOCAL_ABDM_OUTBOUND_BLOCKED';
        this.abdmCode = 'LOCAL_ABDM_OUTBOUND_BLOCKED';
        this.isOutboundBlocked = true;
        this.abdmDiagnostics = diagnostics || {
            blocked: true,
            code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
        };
    }
}

class AbdmClient {
    constructor(options = {}) {
        this.token = null;
        this.tokenExpiry = 0;
        this._tokenPromise = null;
        this.cert = null;
        this.certAlgorithm = null;
        this.certOaepHash = null;
        this.certExpiry = 0;
        this._certPromise = null;
        this._resilienceOverrides = (options && options.resilienceConfig && typeof options.resilienceConfig === 'object')
            ? { ...options.resilienceConfig }
            : null;
        this._httpClient = (options && typeof options.httpClient === 'function') ? options.httpClient : axios;
        this._initialConfigValues = {
            retryCount: config.retryCount,
            retryDelayMs: config.retryDelayMs,
            timeoutMs: config.timeoutMs,
        };
        this.resilienceConfig = this._buildResilienceConfig();
        this.trafficGuard = new AbdmTrafficGuard({ config: this.resilienceConfig });
        this.retryBudget = new RetryBudget(this.resilienceConfig.retryBudget);
    }

    _buildResilienceConfig() {
        return getResilienceConfig(this._resilienceOverrides || {});
    }

    _getEffectiveResilienceConfig(operationGroup = 'default') {
        const runtimeOverrides = {};
        if (config.timeoutMs !== this._initialConfigValues.timeoutMs && Number.isFinite(Number(config.timeoutMs))) {
            const t = Math.max(1, Number(config.timeoutMs));
            runtimeOverrides.requestTimeoutMs = t;
            runtimeOverrides.operationTimeouts = {
                ...((this.resilienceConfig && this.resilienceConfig.operationTimeouts) || {}),
                [operationGroup]: t,
            };
        }
        if (config.retryCount !== this._initialConfigValues.retryCount && Number.isFinite(Number(config.retryCount))) {
            runtimeOverrides.maxRetries = Math.max(0, Number(config.retryCount));
        }
        if (config.retryDelayMs !== this._initialConfigValues.retryDelayMs && Number.isFinite(Number(config.retryDelayMs))) {
            runtimeOverrides.baseRetryDelayMs = Math.max(1, Number(config.retryDelayMs));
        }
        if (Object.keys(runtimeOverrides).length === 0) {
            return this.resilienceConfig;
        }
        return getResilienceConfig({
            ...(this._resilienceOverrides || {}),
            ...runtimeOverrides,
        });
    }

    resetResilience() {
        this.clearTokenCache();
        this.clearCertCache();
        this.resilienceConfig = this._buildResilienceConfig();
        this.trafficGuard.resetAll();
        if (typeof this.retryBudget.reset === 'function') {
            this.retryBudget.reset();
        } else {
            this.retryBudget = new RetryBudget(this.resilienceConfig.retryBudget);
        }
    }

    getResilienceSnapshot() {
        return {
            trafficGuard: this.trafficGuard.snapshot(),
            retryBudget: typeof this.retryBudget.snapshot === 'function' ? this.retryBudget.snapshot() : null,
        };
    }

    async _executeResilientHttp({
        method,
        url,
        data,
        headers,
        responseType = 'json',
        operationGroup = 'default',
        requestId = null,
        explicitRetryable = null,
        signal = null,
    }) {
        const httpMethod = String(method || 'GET').toUpperCase();
        const resCfg = this._getEffectiveResilienceConfig(operationGroup);
        const connectTimeoutMs = resCfg.connectTimeoutMs;
        const requestTimeoutMs = resolveOperationTimeoutMs(operationGroup, resCfg);
        const httpClient = this._httpClient || axios;

        const retryOutcome = await executeWithRetry(
            async ({ signal: attemptSignal }) => {
                const effectiveSignal = attemptSignal || signal || null;
                return this.trafficGuard.execute(
                    () => executeWithTimeouts(
                        async (timeoutCtx) => {
                            const axiosCfg = attachTimeoutSignalsToAxiosConfig({
                                method: httpMethod.toLowerCase(),
                                url,
                                data,
                                headers,
                                maxRedirects: 0,
                                responseType,
                                httpsAgent: this._agentFor(url),
                            }, timeoutCtx);
                            return httpClient(axiosCfg);
                        },
                        {
                            connectTimeoutMs,
                            requestTimeoutMs,
                            signal: effectiveSignal,
                            operationGroup,
                            urlLabel: safeUrlLabel(url),
                        }
                    ),
                    {
                        operationGroup,
                        targetUrl: url,
                        signal: effectiveSignal,
                        requestId,
                    }
                );
            },
            {
                operationGroup,
                method: httpMethod,
                explicitRetryable,
                config: resCfg,
                retryBudget: this.retryBudget,
                signal,
            }
        );

        return retryOutcome.result;
    }

    isConfigured() { return config.isConfigured(); }
    get clientId() { return config.clientId; }

    assertConfigured() { if (!this.isConfigured()) throw new AbdmConfigError(); }

    assertOutboundAllowed(url, ctx = {}) {
        const guard = typeof config.shouldBlockOutboundUrl === 'function'
            ? config.shouldBlockOutboundUrl(url)
            : { blocked: false };
        if (!guard.blocked) return;

        const safeTarget = safeUrlLabel(url);
        const method = ctx.method ? String(ctx.method).toUpperCase() : 'HTTP';
        const diagnostics = {
            method,
            url: safeTarget || null,
            status: 503,
            blocked: true,
            code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
            operation: ctx.operation || null,
            reason: guard.reason || null,
            requestId: ctx.requestId || null,
            xCmId: config.xCmId || null,
        };
        throw new AbdmOutboundBlockedError(
            `LOCAL_ABDM_OUTBOUND_BLOCKED: ${guard.reason} (blocked ${method} request to ${safeTarget || 'external ABDM endpoint'})`,
            diagnostics
        );
    }

    clearTokenCache() {
        this.token = null;
        this.tokenExpiry = 0;
        this._tokenPromise = null;
    }

    clearCertCache() {
        this.cert = null;
        this.certAlgorithm = null;
        this.certOaepHash = null;
        this.certExpiry = 0;
        this._certPromise = null;
    }

    _agentFor(url) {
        return String(url || '').startsWith('https://') ? ipv4HttpsAgent : undefined;
    }

    headers(token, extra = {}) {
        const h = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': config.userAgent || 'Medical365-HMS/1.0',
            'REQUEST-ID': uuidv4(),
            TIMESTAMP: new Date().toISOString(),
            'X-CM-ID': config.xCmId,
            ...extra,
        };
        if (token) h.Authorization = `Bearer ${token}`;
        return h;
    }

    /** Gateway session token (HIE-CM V3 primary; legacy v0.5 only in sandbox if V3 returns 404). */
    async getGatewayToken() {
        const v3Url = `${config.gatewayBase}/gateway/v3/sessions`;
        this.assertOutboundAllowed(v3Url, { method: 'POST', operation: 'getGatewayToken' });
        this.assertConfigured();
        const now = Date.now();
        if (this.token && now < this.tokenExpiry - 60000) return this.token;
        if (this._tokenPromise) return this._tokenPromise;

        this._tokenPromise = (async () => {
            const v3ReqHeaders = this.headers(null);
            try {
                const res = await this._executeResilientHttp({
                    method: 'POST',
                    url: v3Url,
                    data: { clientId: config.clientId, clientSecret: config.clientSecret, grantType: 'client_credentials' },
                    headers: v3ReqHeaders,
                    operationGroup: 'gateway_session',
                    requestId: v3ReqHeaders['REQUEST-ID'],
                });
                const data = res.data || {};
                const token = data.accessToken || data.token;
                if (!token) throw new Error('Gateway did not return an accessToken');
                this.token = token;
                this.tokenExpiry = Date.now() + (Number(data.expiresIn) || 1200) * 1000;
                return token;
            } catch (v3Err) {
                if (v3Err && (v3Err.isOutboundBlocked || v3Err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                    throw v3Err;
                }
                const v3Status = (v3Err && v3Err.response && v3Err.response.status) || (v3Err && v3Err.status);
                // Only fall back to legacy v0.5 in sandbox if the V3 route itself returns 404.
                // Never overwrite a V3 400/401/403 or hit sandbox legacy URLs in production.
                const canFallbackLegacy = config.env === 'sandbox' && v3Status === 404 && Boolean(config.legacyGatewayBase);
                if (!canFallbackLegacy) {
                    this.fail(v3Err, 'ABDM gateway session authentication failed', {
                        method: 'POST',
                        url: v3Url,
                        requestId: v3ReqHeaders['REQUEST-ID'],
                        xCmId: config.xCmId,
                        operationGroup: 'gateway_session',
                    });
                }

                const legacyUrl = `${config.legacyGatewayBase}/v0.5/sessions`;
                this.assertOutboundAllowed(legacyUrl, { method: 'POST', operation: 'getGatewayTokenLegacy' });
                const legacyReqHeaders = this.headers(null);
                try {
                    const res = await this._executeResilientHttp({
                        method: 'POST',
                        url: legacyUrl,
                        data: { clientId: config.clientId, clientSecret: config.clientSecret },
                        headers: legacyReqHeaders,
                        operationGroup: 'gateway_session',
                        requestId: legacyReqHeaders['REQUEST-ID'],
                    });
                    const data = res.data || {};
                    const token = data.accessToken || data.token;
                    if (!token) throw new Error('Gateway did not return an accessToken');
                    this.token = token;
                    this.tokenExpiry = Date.now() + (Number(data.expiresIn) || 1200) * 1000;
                    return token;
                } catch (legacyErr) {
                    this.fail(legacyErr, 'ABDM gateway session authentication failed', {
                        method: 'POST',
                        url: legacyUrl,
                        requestId: legacyReqHeaders['REQUEST-ID'],
                        xCmId: config.xCmId,
                        operationGroup: 'gateway_session',
                    });
                }
            }
        })();

        try {
            return await this._tokenPromise;
        } finally {
            this._tokenPromise = null;
        }
    }

    /**
     * Generic authenticated call. Returns { data, status, requestId, contentType }.
     * - Disables automatic redirects (maxRedirects: 0).
     * - Retries once on 401 by refreshing the gateway session token.
     * - Controlled retry ONLY for safe idempotent GET calls on transient 5xx/429/network errors.
     */
    async call(method, url, {
        body,
        extraHeaders = {},
        auth = true,
        responseType = 'json',
        correlationId = null,
        retryable = null,
        operationGroup = null,
        signal = null,
    } = {}) {
        const httpMethod = String(method || 'get').toUpperCase();
        const requestId = correlationId ? String(correlationId).trim() : uuidv4();
        const resolvedOperationGroup = operationGroup || (httpMethod === 'GET' ? 'abha_read' : 'default');
        this.assertOutboundAllowed(url, { method: httpMethod, requestId, operation: resolvedOperationGroup || 'call' });
        this.assertConfigured();

        let refreshedAuth = false;
        while (true) {
            let tokenFetched = !auth;
            try {
                const token = auth ? await this.getGatewayToken() : null;
                tokenFetched = true;
                const res = await this._executeResilientHttp({
                    method: httpMethod,
                    url,
                    data: body,
                    headers: this.headers(token, { 'REQUEST-ID': requestId, ...extraHeaders }),
                    responseType,
                    operationGroup: resolvedOperationGroup,
                    requestId,
                    explicitRetryable: retryable,
                    signal,
                });
                return {
                    data: res.data,
                    status: res.status,
                    requestId,
                    contentType: (res.headers && res.headers['content-type']) || null,
                };
            } catch (err) {
                if (err && (err.isConfigError || err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                    throw err;
                }
                const status = (err && err.response && err.response.status) || (err && err.status);
                if (tokenFetched && status === 401 && auth && !refreshedAuth) {
                    refreshedAuth = true;
                    this.clearTokenCache();
                    continue;
                }
                this.fail(err, `ABDM ${httpMethod} call failed`, {
                    method: httpMethod,
                    url,
                    requestId,
                    xCmId: config.xCmId,
                    operationGroup: resolvedOperationGroup,
                });
            }
        }
    }

    // ── Encryption (Aadhaar / mobile / OTP) ──────────────────────────────────
    async getAbhaPublicKeyMaterial() {
        const certUrl = `${config.abhaBase}/v3/profile/public/certificate`;
        this.assertOutboundAllowed(certUrl, { method: 'GET', operation: 'getAbhaPublicKeyMaterial' });
        const now = Date.now();
        if (this.cert && this.certOaepHash && now < this.certExpiry) {
            return {
                pem: this.cert,
                encryptionAlgorithm: this.certAlgorithm,
                oaepHash: this.certOaepHash,
            };
        }
        if (this._certPromise) return this._certPromise;

        this._certPromise = (async () => {
            const { data } = await this.call('get', `${config.abhaBase}/v3/profile/public/certificate`, {
                operationGroup: 'abha_read',
            });
            const b64 = String((data && data.publicKey) || '').replace(/\s+/g, '');
            if (!b64) throw new Error('ABDM did not return a public key');
            const { algorithm, oaepHash } = resolveOaepHashFromAlgorithm(data && data.encryptionAlgorithm);
            this.cert = `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
            this.certAlgorithm = algorithm;
            this.certOaepHash = oaepHash;
            this.certExpiry = Date.now() + 6 * 60 * 60 * 1000;
            return { pem: this.cert, encryptionAlgorithm: this.certAlgorithm, oaepHash: this.certOaepHash };
        })();

        try {
            return await this._certPromise;
        } finally {
            this._certPromise = null;
        }
    }

    async getAbhaPublicKeyPem() {
        const mat = await this.getAbhaPublicKeyMaterial();
        return mat.pem;
    }

    /** Encrypts sensitive value using the algorithm named by /v3/profile/public/certificate (base64). */
    async rsaEncrypt(plain) {
        if (plain === undefined || plain === null || plain === '') {
            throw new Error('Cannot RSA-encrypt empty value');
        }
        const { pem, oaepHash } = await this.getAbhaPublicKeyMaterial();
        return crypto.publicEncrypt(
            { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash },
            Buffer.from(String(plain), 'utf8')
        ).toString('base64');
    }

    // ── ABHA V3: Group 1 — Create ABHA by Aadhaar OTP ────────────────────────
    async requestEnrolOtp({ aadhaar, txnId = '' }) {
        const loginId = await this.rsaEncrypt(aadhaar);
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/request/otp`, {
            operationGroup: 'abha_otp_write',
            body: {
                txnId: txnId ? String(txnId).trim() : '',
                scope: ['abha-enrol'],
                loginHint: 'aadhaar',
                loginId,
                otpSystem: 'aadhaar',
            },
        });
        return { txnId: data && data.txnId, message: data && data.message, requestId };
    }

    async enrolByAadhaar({ txnId, otp, mobile }) {
        const otpBlock = { txnId, otpValue: await this.rsaEncrypt(otp) };
        if (mobile) otpBlock.mobile = String(mobile).replace(/\D/g, '').slice(-10);
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/enrol/byAadhaar`, {
            operationGroup: 'abha_otp_write',
            body: {
                authData: { authMethods: ['otp'], otp: otpBlock },
                consent: { code: 'abha-enrollment', version: '1.4' },
            },
        });
        const profile = (data && (data.ABHAProfile || data.profile || data)) || null;
        return {
            profile,
            isNew: Boolean(data && data.isNew),
            txnId: (data && data.txnId) || txnId,
            message: (data && data.message) || '',
            tokens: extractUserTokens(data),
            requestId,
        };
    }

    async requestEnrolMobileOtp({ txnId, mobile }) {
        const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);
        const loginId = await this.rsaEncrypt(cleanMobile);
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/request/otp`, {
            operationGroup: 'abha_otp_write',
            body: {
                txnId: String(txnId || '').trim(),
                scope: ['abha-enrol', 'mobile-verify'],
                loginHint: 'mobile',
                loginId,
                otpSystem: 'abdm',
            },
        });
        return { txnId: (data && data.txnId) || txnId, message: data && data.message, requestId };
    }

    async verifyEnrolMobileOtp({ txnId, otp }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/auth/byAbdm`, {
            operationGroup: 'abha_otp_write',
            body: {
                scope: ['abha-enrol', 'mobile-verify'],
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return {
            txnId: (data && data.txnId) || txnId,
            authResult: data && data.authResult,
            message: (data && data.message) || '',
            accounts: (data && data.accounts) || [],
            requestId,
        };
    }

    async requestEnrolEmailOtp({ txnId, email }) {
        const loginId = await this.rsaEncrypt(String(email || '').trim().toLowerCase());
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/request/otp`, {
            operationGroup: 'abha_otp_write',
            body: {
                txnId: String(txnId || '').trim(),
                scope: ['abha-enrol', 'email-verify'],
                loginHint: 'email',
                loginId,
                otpSystem: 'abdm',
            },
        });
        return { txnId: (data && data.txnId) || txnId, message: data && data.message, requestId };
    }

    async verifyEnrolEmailOtp({ txnId, otp }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/auth/byAbdm`, {
            operationGroup: 'abha_otp_write',
            body: {
                scope: ['abha-enrol', 'email-verify'],
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return {
            txnId: (data && data.txnId) || txnId,
            authResult: data && data.authResult,
            message: (data && data.message) || '',
            requestId,
        };
    }

    async getEnrolAddressSuggestions({ txnId }) {
        const { data, requestId } = await this.call('get', `${config.abhaBase}/v3/enrollment/enrol/suggestion`, {
            extraHeaders: { TRANSACTION_ID: String(txnId || '').trim() },
            operationGroup: 'abha_read',
        });
        return {
            txnId: (data && data.txnId) || txnId,
            abhaAddressList: (data && Array.isArray(data.abhaAddressList) ? data.abhaAddressList : []),
            requestId,
        };
    }

    async createAbhaAddress({ txnId, abhaAddress, preferred = 1 }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/enrollment/enrol/abha-address`, {
            operationGroup: 'abha_otp_write',
            body: {
                txnId: String(txnId || '').trim(),
                abhaAddress: String(abhaAddress || '').trim(),
                preferred: Number(preferred) === 0 ? 0 : 1,
            },
        });
        return {
            txnId: (data && data.txnId) || txnId,
            healthIdNumber: data && data.healthIdNumber,
            preferredAbhaAddress: data && data.preferredAbhaAddress,
            requestId,
        };
    }

    // ── ABHA V3: Groups 2, 4, 5 — Profile Login, Find by Mobile, Card & Update Mobile ──
    async requestLoginOtp({ loginHint, loginId, otpSystem, scope, txnId = null }) {
        const encrypted = await this.rsaEncrypt(loginId);
        const body = { scope, loginHint, loginId: encrypted, otpSystem };
        if (txnId) body.txnId = String(txnId).trim();
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/profile/login/request/otp`, {
            body,
            operationGroup: 'abha_otp_write',
        });
        return { txnId: (data && data.txnId) || txnId, message: data && data.message, requestId };
    }

    async verifyLogin({ txnId, otp, scope }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/profile/login/verify`, {
            operationGroup: 'abha_otp_write',
            body: {
                scope,
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return {
            profile: (data && (data.ABHAProfile || (Array.isArray(data.accounts) && data.accounts.length === 1 ? data.accounts[0] : null))) || null,
            accounts: (data && Array.isArray(data.accounts)) ? data.accounts : [],
            authResult: data && data.authResult,
            message: (data && data.message) || '',
            txnId: (data && data.txnId) || txnId,
            tokens: extractUserTokens(data),
            requestId,
        };
    }

    async searchAbhaByMobile({ mobile }) {
        const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);
        const encryptedMobile = await this.rsaEncrypt(cleanMobile);
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/profile/account/abha/search`, {
            operationGroup: 'abha_read',
            retryable: false,
            body: { scope: ['search-abha'], mobile: encryptedMobile },
        });
        const list = Array.isArray(data) ? data : (data ? [data] : []);
        const first = list[0] || {};
        return {
            txnId: first.txnId || (data && data.txnId) || null,
            accounts: Array.isArray(first.ABHA) ? first.ABHA : (Array.isArray(first.accounts) ? first.accounts : []),
            raw: list,
            requestId,
        };
    }

    async getProfileAccount({ xToken }) {
        const { data, requestId } = await this.call('get', `${config.abhaBase}/v3/profile/account`, {
            extraHeaders: { 'X-token': formatBearer(xToken) },
            operationGroup: 'abha_read',
        });
        return { profile: data || null, requestId };
    }

    async getQrCode({ xToken }) {
        const { data, contentType, requestId } = await this.call('get', `${config.abhaBase}/v3/profile/account/qrCode`, {
            extraHeaders: { 'X-token': formatBearer(xToken), Accept: 'image/png, application/json, */*' },
            responseType: 'arraybuffer',
            operationGroup: 'abha_read',
        });
        return { buffer: Buffer.from(data), contentType: contentType || 'image/png', requestId };
    }

    async getAbhaCard({ xToken, format = 'auto' }) {
        const fmt = String(format || 'auto').toLowerCase();
        if (fmt === 'pdf') {
            try {
                return await this.downloadAbhaCard({ xToken });
            } catch (err) {
                if (![404, 405, 406, 415].includes(err && err.status)) throw err;
            }
        }
        const acceptHeader = fmt === 'png'
            ? 'image/png, application/pdf, application/json, */*'
            : 'application/pdf, image/png, application/json, */*';
        const { data, contentType, requestId } = await this.call('get', `${config.abhaBase}/v3/profile/account/abha-card`, {
            extraHeaders: { 'X-token': formatBearer(xToken), Accept: acceptHeader },
            responseType: 'arraybuffer',
            operationGroup: 'abha_read',
        });
        return { buffer: Buffer.from(data), contentType: contentType || 'image/png', requestId };
    }

    async downloadAbhaCard({ xToken }) {
        const { data, contentType, requestId } = await this.call('get', `${config.abhaBase}/v3/profile/account/download-abha-card`, {
            extraHeaders: { 'X-token': formatBearer(xToken), Accept: 'application/pdf, image/png, application/json, */*' },
            responseType: 'arraybuffer',
            operationGroup: 'abha_read',
        });
        return { buffer: Buffer.from(data), contentType: contentType || 'application/pdf', requestId };
    }

    async refreshProfileToken({ rToken }) {
        const { data, requestId } = await this.call('get', `${config.abhaBase}/v3/profile/account/request/token`, {
            extraHeaders: { 'R-token': formatBearer(rToken) },
            operationGroup: 'abha_read',
            retryable: false,
        });
        return { tokens: extractUserTokens(data), requestId };
    }

    async requestUpdateMobileOtp({ xToken, mobile }) {
        const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);
        const loginId = await this.rsaEncrypt(cleanMobile);
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/profile/account/request/otp`, {
            extraHeaders: { 'X-token': formatBearer(xToken) },
            operationGroup: 'abha_otp_write',
            body: {
                scope: ['abha-profile', 'mobile-verify'],
                loginHint: 'mobile',
                loginId,
                otpSystem: 'abdm',
            },
        });
        return { txnId: data && data.txnId, message: data && data.message, requestId };
    }

    async verifyUpdateMobileOtp({ xToken, txnId, otp }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/profile/account/verify`, {
            extraHeaders: { 'X-token': formatBearer(xToken) },
            operationGroup: 'abha_otp_write',
            body: {
                scope: ['abha-profile', 'mobile-verify'],
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return {
            txnId: (data && data.txnId) || txnId,
            authResult: data && data.authResult,
            message: (data && data.message) || '',
            accounts: (data && data.accounts) || [],
            requestId,
        };
    }

    // ── ABHA V3: Group 3 — PHR Web Login via ABHA Address ────────────────────
    async searchPhrAbhaAddress({ abhaAddress }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/phr/web/login/abha/search`, {
            operationGroup: 'abha_read',
            retryable: false,
            body: { abhaAddress: String(abhaAddress || '').trim() },
        });
        return {
            healthIdNumber: data && data.healthIdNumber,
            abhaAddress: (data && data.abhaAddress) || abhaAddress,
            authMethods: (data && Array.isArray(data.authMethods)) ? data.authMethods : [],
            status: data && data.status,
            requestId,
        };
    }

    async requestPhrLoginOtp({ abhaAddress, otpSystem, scope, txnId = null }) {
        const loginId = await this.rsaEncrypt(String(abhaAddress || '').trim());
        const body = { scope, loginHint: 'abha-address', loginId, otpSystem };
        if (txnId) body.txnId = String(txnId).trim();
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/phr/web/login/abha/request/otp`, {
            body,
            operationGroup: 'abha_otp_write',
        });
        return { txnId: (data && data.txnId) || txnId, message: data && data.message, requestId };
    }

    async verifyPhrLogin({ txnId, otp, scope }) {
        const { data, requestId } = await this.call('post', `${config.abhaBase}/v3/phr/web/login/abha/verify`, {
            operationGroup: 'abha_otp_write',
            body: {
                scope,
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return {
            authResult: data && data.authResult,
            message: (data && data.message) || '',
            txnId: (data && data.txnId) || txnId,
            tokens: extractUserTokens(data),
            profile: (data && data.ABHAProfile) || null,
            requestId,
        };
    }

    async getPhrProfile({ xToken }) {
        const { data, requestId } = await this.call('get', `${config.abhaBase}/v3/phr/web/login/profile/abha-profile`, {
            extraHeaders: { 'X-token': formatBearer(xToken) },
            operationGroup: 'abha_read',
        });
        return { profile: data || null, requestId };
    }

    async getPhrCard({ xToken, format = 'auto' }) {
        const fmt = String(format || 'auto').toLowerCase();
        const acceptHeader = fmt === 'png'
            ? 'image/png, application/pdf, application/json, */*'
            : 'application/pdf, image/png, application/json, */*';
        const { data, contentType, requestId } = await this.call('get', `${config.abhaBase}/v3/phr/web/login/profile/abha/phr-card`, {
            extraHeaders: { 'X-token': formatBearer(xToken), Accept: acceptHeader },
            responseType: 'arraybuffer',
            operationGroup: 'abha_read',
        });
        return { buffer: Buffer.from(data), contentType: contentType || 'image/png', requestId };
    }

    async getPhrQrCode({ xToken }) {
        const { data, contentType, requestId } = await this.call('get', `${config.abhaBase}/v3/phr/web/login/profile/abha/qr-code`, {
            extraHeaders: { 'X-token': formatBearer(xToken), Accept: 'image/png, application/json, */*' },
            responseType: 'arraybuffer',
            operationGroup: 'abha_read',
        });
        return { buffer: Buffer.from(data), contentType: contentType || 'image/png', requestId };
    }

    // ── Gateway / Scan & Share (Phase 3 helper) ──────────────────────────────
    async sendPatientOnShare({ hipId, body }) {
        const res = await this.call('post', `${config.gatewayBase}${config.paths.onShare}`, {
            extraHeaders: { 'X-HIP-ID': hipId },
            body,
            operationGroup: 'hip_callbacks',
        });
        return { requestId: res.requestId, status: res.status };
    }

    // ── Bridge ───────────────────────────────────────────────────────────────
    async patchBridgeUrl(url) {
        const res = await this.call('patch', `${config.gatewayBase}/gateway/v3/bridge/url`, {
            body: { url },
            operationGroup: 'bridge_admin_write',
        });
        return { status: res.status, data: res.data || null };
    }

    async getBridgeServices() {
        const res = await this.call('get', `${config.gatewayBase}/gateway/v3/bridge-services`, {
            operationGroup: 'bridge_admin_read',
        });
        return { status: res.status, data: res.data || null };
    }

    /** Sandbox facility (HIP/HIU) registration. In production, link the facility via HFR instead. */
    async addUpdateServices(services) {
        if (!config.servicesUrl || typeof config.servicesUrl !== 'string') {
            const err = new Error('ABDM_SERVICES_URL is not configured');
            err.status = 400;
            err.abdmCode = 'ABDM_SERVICES_URL_MISSING';
            throw err;
        }
        const isLocalTestEndpoint = process.env.NODE_ENV === 'test' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(config.servicesUrl);
        if (!/^https:\/\//i.test(config.servicesUrl) && !isLocalTestEndpoint) {
            const err = new Error('ABDM_SERVICES_URL must be a valid HTTPS URL');
            err.status = 400;
            err.abdmCode = 'ABDM_SERVICES_URL_INVALID';
            throw err;
        }
        if (config.env === 'production' && /\/devservice\//i.test(config.servicesUrl)) {
            const err = new Error('Sandbox /devservice/v1/bridges/addUpdateServices cannot be used in production; link facility HIP/HIU via official ABDM HFR portal.');
            err.status = 400;
            err.abdmCode = 'ABDM_PRODUCTION_HFR_REQUIRED';
            throw err;
        }

        const rawList = Array.isArray(services) ? services : [services];
        if (!rawList.length) {
            const err = new Error('At least one facility service entry is required for ABDM Bridge registration');
            err.status = 400;
            err.abdmCode = 'ABDM_BRIDGE_INVALID_PAYLOAD';
            throw err;
        }

        const body = rawList.map((s, idx) => {
            if (!s || typeof s !== 'object') {
                const err = new Error(`Invalid bridge service payload at index ${idx}`);
                err.status = 400;
                err.abdmCode = 'ABDM_BRIDGE_INVALID_PAYLOAD';
                throw err;
            }
            const id = s.id !== undefined && s.id !== null ? String(s.id).trim() : '';
            const name = s.name !== undefined && s.name !== null ? String(s.name).trim() : '';
            const type = String(s.type || 'HIP').trim().toUpperCase();
            if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) {
                const err = new Error(`Invalid ABDM service ID "${id}" at index ${idx}; expected 3-64 alphanumeric/underscore/hyphen characters`);
                err.status = 400;
                err.abdmCode = 'ABDM_BRIDGE_INVALID_SERVICE_ID';
                throw err;
            }
            if (!name || name.length < 2 || name.length > 200) {
                const err = new Error(`Facility name (2-200 characters) is required for ABDM service ${id}`);
                err.status = 400;
                err.abdmCode = 'ABDM_BRIDGE_INVALID_SERVICE_NAME';
                throw err;
            }
            if (!['HIP', 'HIU'].includes(type)) {
                const err = new Error(`Unsupported ABDM service type "${type}" for ${id}; expected HIP or HIU`);
                err.status = 400;
                err.abdmCode = 'ABDM_BRIDGE_INVALID_SERVICE_TYPE';
                throw err;
            }
            let aliasList = [];
            if (Array.isArray(s.alias)) {
                aliasList = s.alias.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 10);
            } else if (typeof s.alias === 'string' && s.alias.trim()) {
                aliasList = [s.alias.trim()];
            }
            if (!aliasList.length) {
                aliasList = [name];
            }
            return {
                id,
                name,
                type,
                active: s.active !== false,
                alias: aliasList,
            };
        });

        let usedMethod = 'PUT';
        try {
            const res = await this.call('put', config.servicesUrl, {
                body,
                operationGroup: 'bridge_admin_write',
            });
            if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
                const embeddedErr = res.data.error || (String(res.data.status || '').toUpperCase() === 'FAILED' ? res.data : null);
                if (embeddedErr) {
                    const msg = (embeddedErr.message || res.data.message || 'ABDM Bridge service update rejected by Gateway');
                    const err = new Error(String(msg));
                    err.status = 400;
                    err.abdmCode = embeddedErr.code ? String(embeddedErr.code) : 'ABDM_BRIDGE_REJECTED';
                    err.responseData = res.data;
                    throw err;
                }
            }
            return { status: res.status, method: usedMethod, services: body, data: res.data || null };
        } catch (err) {
            if (err.status === 405) {
                usedMethod = 'POST';
                const res = await this.call('post', config.servicesUrl, {
                    body,
                    operationGroup: 'bridge_admin_write',
                });
                return { status: res.status, method: usedMethod, services: body, data: res.data || null };
            }
            throw err;
        }
    }

    // ── HIP (M2) outbound ────────────────────────────────────────────────────
    async generateLinkToken({ hipId, abhaNumber, abhaAddress, name, gender, yearOfBirth }) {
        const cleanAbha = abhaNumber ? String(abhaNumber).replace(/\D/g, '') : abhaNumber;
        const res = await this.call('post', `${config.gatewayBase}${config.paths.generateToken}`, {
            extraHeaders: { 'X-HIP-ID': hipId },
            operationGroup: 'hip_linking',
            body: {
                abhaNumber: cleanAbha,
                abhaAddress: abhaAddress ? String(abhaAddress).trim().toLowerCase() : abhaAddress,
                name: name ? String(name).trim() : name,
                gender: gender ? String(gender).trim().toUpperCase() : gender,
                yearOfBirth: Number.isFinite(Number(yearOfBirth)) ? Math.trunc(Number(yearOfBirth)) : yearOfBirth,
            },
        });
        return { requestId: res.requestId, status: res.status };
    }

    async linkCareContext({ hipId, linkToken, body }) {
        const res = await this.call('post', `${config.gatewayBase}${config.paths.linkCareContext}`, {
            extraHeaders: { 'X-HIP-ID': hipId, 'X-LINK-TOKEN': linkToken },
            body,
            operationGroup: 'hip_linking',
        });
        return { requestId: res.requestId, status: res.status };
    }

    /** Send an on-* reply. body.response.requestId MUST equal the callback's REQUEST-ID header. */
    async reply(path, body, { hipId }) {
        const res = await this.call('post', `${config.gatewayBase}${path}`, {
            extraHeaders: { 'X-HIP-ID': hipId },
            body,
            operationGroup: 'hip_callbacks',
        });
        return { requestId: res.requestId, status: res.status };
    }

    /** Sanitised error: never leaks credentials, tokens, Aadhaar, OTPs or request payloads. */
    fail(err, defaultMessage, ctx = {}) {
        if (err && (err.isConfigError || err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;

        const normalized = normalizeAbdmError(err, {
            method: ctx.method || (err && err.config && err.config.method ? String(err.config.method).toUpperCase() : null),
            url: ctx.url ? safeUrlLabel(ctx.url) : (err && err.config && err.config.url ? safeUrlLabel(err.config.url) : null),
            requestId: ctx.requestId || (err && err.config && err.config.headers && err.config.headers['REQUEST-ID']) || null,
            xCmId: ctx.xCmId || config.xCmId || null,
            operationGroup: ctx.operationGroup || (err && err.operationGroup) || null,
        });

        const attachResilienceMetadata = (out, diagBase) => {
            out.category = normalized.category;
            out.code = (err && err.code) || normalized.code || out.abdmCode;
            out.retryable = Boolean(normalized.retryable);
            out.isRetryable = Boolean(normalized.retryable);
            out.isTimeout = Boolean((err && err.isTimeout) || normalized.isTimeout);
            out.timeoutType = (err && err.timeoutType) || normalized.timeoutType || null;
            out.isPreConnectFailure = Boolean((err && err.isPreConnectFailure) || normalized.isPreConnectFailure);
            out.isCircuitOpen = Boolean((err && err.isCircuitOpen) || normalized.isCircuitOpen);
            out.isConcurrencyLimit = Boolean((err && err.isConcurrencyLimit) || normalized.isConcurrencyLimit);
            out.isQueueTimeout = Boolean((err && err.isQueueTimeout) || normalized.isQueueTimeout);
            out.isRateLimited = Boolean((err && err.isRateLimited) || normalized.isRateLimited);
            out.isAborted = Boolean((err && err.isAborted) || normalized.isAborted);
            out.retryAfterMs = (err && err.retryAfterMs !== undefined) ? err.retryAfterMs : (normalized.retryAfterMs ?? null);
            out.retryAttempts = err && err.retryAttempts !== undefined ? err.retryAttempts : undefined;
            out.retryStopReason = (err && err.retryStopReason) || null;
            out.operationGroup = ctx.operationGroup || (err && err.operationGroup) || normalized.operationGroup || null;
            out.abdmDiagnostics = {
                ...(normalized.abdmDiagnostics || {}),
                ...(diagBase || {}),
                category: normalized.category,
                operationGroup: out.operationGroup,
                retryable: out.retryable,
                isTimeout: out.isTimeout,
                isPreConnectFailure: out.isPreConnectFailure,
                retryAfterMs: out.retryAfterMs,
                retryAttempts: out.retryAttempts,
                retryStopReason: out.retryStopReason,
            };
            return out;
        };

        // Preserve sanitized error & diagnostics if err was already normalized by getGatewayToken() or resilience guard
        if (err && !err.response && err.abdmDiagnostics) {
            const safeMsg = redactSensitiveText(err.message || '');
            const out = new Error(`${defaultMessage}: ${safeMsg}`);
            out.status = err.status || normalized.status || 502;
            out.abdmCode = err.abdmCode || normalized.abdmCode || err.code || 'ABDM_API_ERROR';
            out.abdmDetails = sanitizeAbdmErrorDetails(err.abdmDetails || normalized.abdmDetails || null);
            throw attachResilienceMetadata(out, err.abdmDiagnostics);
        }

        const status = (err && err.response && err.response.status) || (err && err.status) || normalized.status || 502;
        const d = normalizeErrorBody(err && err.response && err.response.data);
        const resHeaders = (err && err.response && err.response.headers) || {};
        let msg = null;

        if (d && typeof d === 'object') {
            msg = d.description || (d.error && (typeof d.error === 'string' ? d.error : d.error.message)) || d.message
                || (d.details && d.details[0] && (d.details[0].message || d.details[0].description));
            if (!msg && !Array.isArray(d)) {
                const entries = Object.entries(d).filter(([k]) => k !== 'timestamp');
                if (entries.length > 0) {
                    msg = entries.map(([k, v]) => (typeof v === 'string' ? v : `${k}: ${JSON.stringify(v)}`)).join('; ');
                }
            }
        } else if (typeof d === 'string') {
            msg = extractNonJsonErrorMessage(d);
        }

        if (!msg) msg = (normalized && normalized.message) || (err && err.message) || 'unknown error';
        msg = redactSensitiveText(msg);

        const diagnostics = {
            method: ctx.method || (err && err.config && err.config.method ? String(err.config.method).toUpperCase() : null),
            url: ctx.url ? safeUrlLabel(ctx.url) : (err && err.config && err.config.url ? safeUrlLabel(err.config.url) : null),
            status,
            contentType: resHeaders['content-type'] || null,
            requestId: ctx.requestId || (err && err.config && err.config.headers && err.config.headers['REQUEST-ID']) || null,
            xCmId: ctx.xCmId || config.xCmId || null,
            server: resHeaders.server || null,
            xCache: resHeaders['x-cache'] || null,
            cfPop: resHeaders['x-amz-cf-pop'] || null,
            cfId: resHeaders['x-amz-cf-id'] || null,
            cfRay: resHeaders['cf-ray'] || null,
            gatewayRequestId: resHeaders['x-request-id'] || resHeaders.activityid || null,
        };

        if (err && err.response) {
            console.error('[ABDM Outbound Error]', JSON.stringify(diagnostics));
        }

        // Add concise edge hint for HTTP 403 without exposing secrets
        if (status === 403 && !d) {
            const edgeTag = diagnostics.xCache || diagnostics.server || 'edge/WAF';
            msg = `${msg} (${edgeTag} at ${diagnostics.url || 'ABDM gateway'}${diagnostics.cfId ? `, cf-id: ${diagnostics.cfId}` : ''})`;
        }

        const out = new Error(`${defaultMessage}: ${msg}`);
        out.status = status;
        out.abdmCode = (d && typeof d === 'object' && (d.code || (d.error && d.error.code))) || normalized.abdmCode || 'ABDM_API_ERROR';
        out.abdmDetails = (d && typeof d === 'object') ? sanitizeAbdmErrorDetails(d) : (msg ? { rawMessage: msg } : null);
        throw attachResilienceMetadata(out, diagnostics);
    }
}

const defaultAbdmClient = new AbdmClient();
defaultMonitor.registerSnapshotSource('abdm_client', () => defaultAbdmClient.getResilienceSnapshot());

module.exports = defaultAbdmClient;
module.exports.AbdmClient = AbdmClient;
module.exports.AbdmConfigError = AbdmConfigError;
module.exports.AbdmOutboundBlockedError = AbdmOutboundBlockedError;
module.exports.resolveOaepHashFromAlgorithm = resolveOaepHashFromAlgorithm;
module.exports.extractUserTokens = extractUserTokens;
