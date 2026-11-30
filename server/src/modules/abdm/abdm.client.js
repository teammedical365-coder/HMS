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

class AbdmConfigError extends Error {
    constructor(message = 'ABDM is not configured. Set ABDM_CLIENT_ID and ABDM_CLIENT_SECRET in the server environment.') {
        super(message);
        this.name = 'AbdmConfigError';
        this.status = 503;
        this.isConfigError = true;
    }
}

class AbdmClient {
    constructor() {
        this.token = null;
        this.tokenExpiry = 0;
        this._tokenPromise = null;
        this.cert = null;
        this.certExpiry = 0;
    }

    isConfigured() { return config.isConfigured(); }
    get clientId() { return config.clientId; }

    assertConfigured() { if (!this.isConfigured()) throw new AbdmConfigError(); }

    clearTokenCache() {
        this.token = null;
        this.tokenExpiry = 0;
        this._tokenPromise = null;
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
        this.assertConfigured();
        const now = Date.now();
        if (this.token && now < this.tokenExpiry - 60000) return this.token;
        if (this._tokenPromise) return this._tokenPromise;

        this._tokenPromise = (async () => {
            const v3Url = `${config.gatewayBase}/gateway/v3/sessions`;
            const v3ReqHeaders = this.headers(null);
            try {
                const res = await axios.post(
                    v3Url,
                    { clientId: config.clientId, clientSecret: config.clientSecret, grantType: 'client_credentials' },
                    { headers: v3ReqHeaders, timeout: config.timeoutMs, maxRedirects: 0, httpsAgent: this._agentFor(v3Url) }
                );
                const data = res.data || {};
                const token = data.accessToken || data.token;
                if (!token) throw new Error('Gateway did not return an accessToken');
                this.token = token;
                this.tokenExpiry = Date.now() + (Number(data.expiresIn) || 1200) * 1000;
                return token;
            } catch (v3Err) {
                const v3Status = v3Err && v3Err.response && v3Err.response.status;
                // Only fall back to legacy v0.5 in sandbox if the V3 route itself returns 404.
                // Never overwrite a V3 400/401/403 or hit sandbox legacy URLs in production.
                const canFallbackLegacy = config.env === 'sandbox' && v3Status === 404 && Boolean(config.legacyGatewayBase);
                if (!canFallbackLegacy) {
                    this.fail(v3Err, 'ABDM gateway session authentication failed', {
                        method: 'POST',
                        url: v3Url,
                        requestId: v3ReqHeaders['REQUEST-ID'],
                        xCmId: config.xCmId,
                    });
                }

                const legacyUrl = `${config.legacyGatewayBase}/v0.5/sessions`;
                const legacyReqHeaders = this.headers(null);
                try {
                    const res = await axios.post(
                        legacyUrl,
                        { clientId: config.clientId, clientSecret: config.clientSecret },
                        { headers: legacyReqHeaders, timeout: config.timeoutMs, maxRedirects: 0, httpsAgent: this._agentFor(legacyUrl) }
                    );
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
     * Generic authenticated call. Returns { data, status, requestId }.
     * Retries once on 401 with a fresh token.
     */
    async call(method, url, { body, extraHeaders = {}, auth = true } = {}) {
        this.assertConfigured();
        const requestId = uuidv4();

        const attempt = async () => {
            const token = auth ? await this.getGatewayToken() : null;
            const res = await axios({
                method,
                url,
                data: body,
                headers: this.headers(token, { 'REQUEST-ID': requestId, ...extraHeaders }),
                timeout: config.timeoutMs,
                maxRedirects: 0,
                httpsAgent: this._agentFor(url),
            });
            return { data: res.data, status: res.status, requestId };
        };

        try {
            return await attempt();
        } catch (err) {
            if (err.response && err.response.status === 401 && auth) {
                this.clearTokenCache();
                try {
                    return await attempt();
                } catch (err2) {
                    this.fail(err2, `ABDM ${method.toUpperCase()} call failed`, { method: method.toUpperCase(), url, requestId, xCmId: config.xCmId });
                }
            }
            this.fail(err, `ABDM ${method.toUpperCase()} call failed`, { method: method.toUpperCase(), url, requestId, xCmId: config.xCmId });
        }
    }

    // ── Encryption (Aadhaar / mobile / OTP) ──────────────────────────────────
    async getAbhaPublicKeyPem() {
        const now = Date.now();
        if (this.cert && now < this.certExpiry) return this.cert;
        const { data } = await this.call('get', `${config.abhaBase}/v3/profile/public/certificate`);
        const b64 = String((data && data.publicKey) || '').replace(/\s+/g, '');
        if (!b64) throw new Error('ABDM did not return a public key');
        this.cert = `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
        this.certExpiry = now + 6 * 60 * 60 * 1000;
        return this.cert;
    }

    /** RSA/ECB/OAEPWithSHA-1AndMGF1Padding, base64 */
    async rsaEncrypt(plain) {
        const pem = await this.getAbhaPublicKeyPem();
        return crypto.publicEncrypt(
            { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
            Buffer.from(String(plain), 'utf8')
        ).toString('base64');
    }

    // ── ABHA V3: create ──────────────────────────────────────────────────────
    async requestEnrolOtp({ aadhaar }) {
        const loginId = await this.rsaEncrypt(aadhaar);
        const { data } = await this.call('post', `${config.abhaBase}/v3/enrollment/request/otp`, {
            body: { txnId: '', scope: ['abha-enrol'], loginHint: 'aadhaar', loginId, otpSystem: 'aadhaar' },
        });
        return { txnId: data && data.txnId, message: data && data.message };
    }

    async enrolByAadhaar({ txnId, otp, mobile }) {
        const otpBlock = { txnId, otpValue: await this.rsaEncrypt(otp) };
        if (mobile) otpBlock.mobile = String(mobile).replace(/\D/g, '').slice(-10);
        const { data } = await this.call('post', `${config.abhaBase}/v3/enrollment/enrol/byAadhaar`, {
            body: {
                txnId,
                scope: ['abha-enrol'],
                authData: { authMethods: ['otp'], otp: otpBlock },
                consent: { code: 'abha-enrollment', version: '1.4' },
            },
        });
        const profile = (data && (data.ABHAProfile || data.profile || data)) || null;
        return { profile, isNew: Boolean(data && data.isNew) };
    }


    // ── ABHA V3: verify / link existing ──────────────────────────────────────
    async requestLoginOtp({ loginHint, loginId, otpSystem, scope }) {
        const encrypted = await this.rsaEncrypt(loginId);
        const { data } = await this.call('post', `${config.abhaBase}/v3/profile/login/request/otp`, {
            body: { scope, loginHint, loginId: encrypted, otpSystem },
        });
        return { txnId: data && data.txnId, message: data && data.message };
    }

    async verifyLogin({ txnId, otp, scope }) {
        const { data } = await this.call('post', `${config.abhaBase}/v3/profile/login/verify`, {
            body: {
                txnId,
                scope,
                authData: { authMethods: ['otp'], otp: { txnId, otpValue: await this.rsaEncrypt(otp) } },
            },
        });
        return { profile: (data && data.ABHAProfile) || null, authResult: data && data.authResult };
    }

    // ── Bridge ───────────────────────────────────────────────────────────────
    async patchBridgeUrl(url) {
        const res = await this.call('patch', `${config.gatewayBase}/gateway/v3/bridge/url`, { body: { url } });
        return { status: res.status, data: res.data || null };
    }

    async getBridgeServices() {
        const res = await this.call('get', `${config.gatewayBase}/gateway/v3/bridge-services`);
        return { status: res.status, data: res.data || null };
    }

    /** Sandbox facility (HIP) registration. In production, link the facility via HFR instead. */
    async addUpdateServices(services) {
        const body = (Array.isArray(services) ? services : [services]).map((s) => ({
            id: String(s.id).trim(),
            name: String(s.name).trim(),
            type: String(s.type || 'HIP').toUpperCase(),
            active: s.active !== false,
            alias: Array.isArray(s.alias) ? s.alias : [String(s.alias || s.name)],
        }));
        try {
            const res = await this.call('put', config.servicesUrl, { body });
            return { status: res.status, services: body };
        } catch (err) {
            if (err.status === 405) {
                const res = await this.call('post', config.servicesUrl, { body });
                return { status: res.status, services: body };
            }
            throw err;
        }
    }

    // ── HIP (M2) outbound ────────────────────────────────────────────────────
    async generateLinkToken({ hipId, abhaNumber, abhaAddress, name, gender, yearOfBirth }) {
        const res = await this.call('post', `${config.gatewayBase}${config.paths.generateToken}`, {
            extraHeaders: { 'X-HIP-ID': hipId },
            body: { abhaNumber, abhaAddress, name, gender, yearOfBirth },
        });
        return { requestId: res.requestId, status: res.status };
    }

    async linkCareContext({ hipId, linkToken, body }) {
        const res = await this.call('post', `${config.gatewayBase}${config.paths.linkCareContext}`, {
            extraHeaders: { 'X-HIP-ID': hipId, 'X-LINK-TOKEN': linkToken },
            body,
        });
        return { requestId: res.requestId, status: res.status };
    }

    /** Send an on-* reply. body.response.requestId MUST equal the callback's REQUEST-ID header. */
    async reply(path, body, { hipId }) {
        const res = await this.call('post', `${config.gatewayBase}${path}`, {
            extraHeaders: { 'X-HIP-ID': hipId },
            body,
        });
        return { requestId: res.requestId, status: res.status };
    }

    /** Sanitised error: never leaks credentials, tokens, Aadhaar, OTPs or request payloads. */
    fail(err, defaultMessage, ctx = {}) {
        if (err && err.isConfigError) throw err;

        // Preserve sanitized error & diagnostics if err was already normalized by getGatewayToken()
        if (err && !err.response && err.abdmDiagnostics) {
            const out = new Error(`${defaultMessage}: ${err.message}`);
            out.status = err.status || 502;
            out.abdmCode = err.abdmCode || 'ABDM_API_ERROR';
            out.abdmDetails = err.abdmDetails || null;
            out.abdmDiagnostics = err.abdmDiagnostics;
            throw out;
        }

        const status = (err && err.response && err.response.status) || (err && err.status) || 502;
        const d = err && err.response && err.response.data;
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

        if (!msg) msg = (err && err.message) || 'unknown error';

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
        out.abdmCode = (d && typeof d === 'object' && (d.code || (d.error && d.error.code))) || 'ABDM_API_ERROR';
        out.abdmDetails = (d && typeof d === 'object') ? d : (msg ? { rawMessage: msg } : null);
        out.abdmDiagnostics = diagnostics;
        throw out;
    }
}

module.exports = new AbdmClient();
module.exports.AbdmConfigError = AbdmConfigError;
