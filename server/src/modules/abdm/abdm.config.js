'use strict';
/**
 * abdm.config.js - single source of truth for ABDM settings.
 * All values come from environment variables. Nothing secret is hardcoded.
 *
 * NOTE: every URL/path below is overridable by env because ABDM changes paths
 * between releases. Verify against the swagger/Postman collection on
 * https://sandbox.abdm.gov.in before go-live.
 */
const e = process.env;
const t = (v, d = '') => String(v === undefined || v === null ? d : v).trim();
const stripSlash = (s) => s.replace(/\/+$/, '');

const env = t(e.ABDM_ENV, 'sandbox').toLowerCase();
const nodeEnv = t(e.NODE_ENV, 'development').toLowerCase();
const isProdOrStaging = ['production', 'staging'].includes(env) || ['production', 'staging'].includes(nodeEnv);

function parseJwksUrl(raw) {
    const val = t(raw);
    if (!val) return { configured: false, valid: true, url: '' };
    let u;
    try {
        u = new URL(val);
    } catch (_) {
        return { configured: true, valid: false, url: val, reason: 'ABDM_JWKS_URL is not a valid URL' };
    }
    const isLocalHost = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !( !isProdOrStaging && isLocalHost && u.protocol === 'http:' )) {
        return {
            configured: true,
            valid: false,
            url: val,
            reason: 'ABDM_JWKS_URL must use HTTPS (localhost HTTP allowed only in non-production testing)'
        };
    }
    return { configured: true, valid: true, url: val };
}

const isAbdmProduction = env === 'production';
const defaults = isAbdmProduction
    ? {
        xCmId: 'abdm',
        gatewayBase: 'https://apis.abdm.gov.in/api/hiecm',
        legacyGatewayBase: '',
        abhaBase: 'https://abha.abdm.gov.in/api/abha',
        servicesUrl: '',
    }
    : {
        xCmId: 'sbx',
        gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
        legacyGatewayBase: 'https://dev.abdm.gov.in/gateway',
        abhaBase: 'https://abhasbx.abdm.gov.in/abha/api',
        servicesUrl: 'https://dev.abdm.gov.in/devservice/v1/bridges/addUpdateServices',
    };

const config = {
    env, // 'sandbox' | 'production'
    clientId: t(e.ABDM_CLIENT_ID),
    clientSecret: t(e.ABDM_CLIENT_SECRET),
    xCmId: t(e.ABDM_X_CM_ID, defaults.xCmId),

    // V3 gateway root (sessions, bridge url, HIP calls)
    // sandbox: https://dev.abdm.gov.in/api/hiecm | prod: https://apis.abdm.gov.in/api/hiecm
    gatewayBase: stripSlash(t(e.ABDM_GATEWAY_BASE, defaults.gatewayBase)),
    // Legacy gateway root: sandbox fallback only if V3 /gateway/v3/sessions returns 404
    legacyGatewayBase: stripSlash(t(e.ABDM_LEGACY_GATEWAY_BASE, defaults.legacyGatewayBase)),
    // ABHA V3 root
    // sandbox: https://abhasbx.abdm.gov.in/abha/api | prod: https://abha.abdm.gov.in/api/abha
    abhaBase: stripSlash(t(e.ABDM_ABHA_BASE, defaults.abhaBase)),
    // Sandbox facility (HIP) registration. In production this is done through HFR, not by API.
    servicesUrl: t(e.ABDM_SERVICES_URL, defaults.servicesUrl),

    // THE bridge URL: public HTTPS base of YOUR BACKEND (not the website). e.g. https://api.medical365.in
    bridgeUrl: stripSlash(t(e.ABDM_BRIDGE_URL)),
    // Hosts that must never be used as a bridge URL (your marketing site)
    forbiddenBridgeHosts: (t(e.ABDM_FORBIDDEN_BRIDGE_HOSTS, 'medical365.in,www.medical365.in'))
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // Callback signature verification: URL of ABDM's published signing keys (JWKS) or explicit SPKI PEM
    jwksUrl: t(e.ABDM_JWKS_URL),
    callbackPublicKey: t(e.ABDM_CALLBACK_PUBLIC_KEY).replace(/\\n/g, '\n'),
    jwtIssuers: t(e.ABDM_JWT_ISSUER).split(',').map((s) => s.trim()).filter(Boolean),
    jwtAudience: t(e.ABDM_JWT_AUDIENCE),
    // Disabled by default in ALL environments. Sandbox bypass only works if explicitly opted-in outside prod/staging.
    allowUnsignedCallbacks: t(e.ABDM_ALLOW_UNSIGNED_CALLBACKS) === 'true' &&
        env === 'sandbox' &&
        !isProdOrStaging,

    // Sandbox-only fixed OTP for care-context linking when no SMS provider is wired yet
    sandboxFixedOtp: env === 'sandbox' && /^\d{6}$/.test(t(e.ABDM_SANDBOX_FIXED_OTP)) ? t(e.ABDM_SANDBOX_FIXED_OTP) : '',

    // Data push (Fidelius + FHIR) is a separate module. Keep false until it is built and tested.
    dataPushEnabled: t(e.ABDM_DATAPUSH_ENABLED) === 'true',

    timeoutMs: 25000,
    userAgent: t(e.ABDM_USER_AGENT, 'Medical365-HMS/1.0'),

    // Paths relative to gatewayBase. VERIFY against the current swagger.
    paths: {
        generateToken: '/v3/token/generate-token',
        linkCareContext: '/hip/v3/link/carecontext',
        onDiscover: '/user-initiated-linking/v3/patient/care-context/on-discover',
        onLinkInit: '/user-initiated-linking/v3/link/care-context/on-init',
        onLinkConfirm: '/user-initiated-linking/v3/link/care-context/on-confirm',
        onConsentNotify: '/consent/v3/request/hip/on-notify',
        onHealthInfoRequest: '/data-flow/v3/health-information/hip/on-request',
    },
};

config.isConfigured = () => Boolean(config.clientId && config.clientSecret);
config.parseJwksUrl = parseJwksUrl;

config.validateSecurityStartup = () => {
    const AbdmLinkToken = require('../../models/abdmLinkToken.model');
    const warnings = [];

    // 1. Validate encryption key strictly if set (throws immediately if weak/JWT_SECRET/default)
    const encCheck = AbdmLinkToken.validateEncryptionConfig({
        requireKey: isProdOrStaging && config.isConfigured()
    });
    if (!encCheck.configured) {
        warnings.push('ABDM_TOKEN_ENCRYPTION_KEY is not configured; ABDM link-token encryption/decryption will fail closed.');
    }

    // 2. Validate ABDM_JWKS_URL syntax/protocol when provided
    const jwksCheck = parseJwksUrl(config.jwksUrl);
    if (!jwksCheck.valid) {
        throw new Error(`[ABDM Config Error] ${jwksCheck.reason}`);
    }

    // 3. Enforce callback verification configuration in production / staging when ABDM is enabled
    if (isProdOrStaging && config.isConfigured() && !config.jwksUrl && !config.callbackPublicKey) {
        throw new Error('[ABDM Config Error] ABDM_JWKS_URL (or ABDM_CALLBACK_PUBLIC_KEY) is required in production/staging.');
    }
    if (!config.jwksUrl && !config.callbackPublicKey) {
        warnings.push('ABDM_JWKS_URL is not set; inbound ABDM callbacks will fail closed unless explicitly isolated in sandbox.');
    }

    // 4. Enforce strict sandbox vs production configuration separation
    if (!['sandbox', 'production'].includes(env)) {
        throw new Error(`[ABDM Config Error] ABDM_ENV must be 'sandbox' or 'production' (got '${env}').`);
    }
    if (config.isConfigured()) {
        if (isAbdmProduction) {
            if (/^sbx/i.test(config.clientId)) {
                throw new Error('[ABDM Config Error] Sandbox ABDM_CLIENT_ID cannot be used when ABDM_ENV=production.');
            }
            if (String(config.xCmId || '').toLowerCase() !== 'abdm') {
                throw new Error(`[ABDM Config Error] ABDM_X_CM_ID must be 'abdm' when ABDM_ENV=production (got '${config.xCmId}').`);
            }
            if (/dev\.abdm\.gov\.in|abhasbx\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase}`)) {
                throw new Error('[ABDM Config Error] Sandbox ABDM gateway/ABHA URLs cannot be used when ABDM_ENV=production.');
            }
            if (/abha\.abdm\.gov\.in\/abha\/api/i.test(config.abhaBase)) {
                throw new Error('[ABDM Config Error] Production ABDM_ABHA_BASE must use /api/abha (https://abha.abdm.gov.in/api/abha), not /abha/api.');
            }
        } else {
            if (/apis\.abdm\.gov\.in|abha\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase}`)) {
                throw new Error('[ABDM Config Error] Production ABDM URLs cannot be used when ABDM_ENV=sandbox.');
            }
        }
    }

    return { ok: true, isProdOrStaging, encryption: encCheck, jwks: jwksCheck, warnings };
};

module.exports = config;
