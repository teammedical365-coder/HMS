'use strict';
/**
 * abdm.config.js - single source of truth for ABDM settings.
 * All values come from environment variables. Nothing secret is hardcoded.
 *
 * NOTE: every URL/path below is overridable by env because ABDM changes paths
 * between releases. Verify against the swagger/Postman collection on
 * https://sandbox.abdm.gov.in before go-live.
 */
const net = require('net');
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
        phrWebBase: 'https://phr.abdm.gov.in',
        servicesUrl: '',
    }
    : {
        xCmId: 'sbx',
        gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
        legacyGatewayBase: 'https://dev.abdm.gov.in/gateway',
        abhaBase: 'https://abhasbx.abdm.gov.in/abha/api',
        phrWebBase: 'https://phrsbx.abdm.gov.in',
        servicesUrl: 'https://dev.abdm.gov.in/devservice/v1/bridges/addUpdateServices',
    };

function clampInt(raw, fallback, min, max) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function parseBoolFlag(raw) {
    const val = t(raw).toLowerCase();
    if (!val) return '';
    if (['true', '1', 'yes', 'on'].includes(val)) return 'true';
    if (['false', '0', 'no', 'off'].includes(val)) return 'false';
    return val;
}

function inspectBridgeUrl(raw) {
    const val = t(raw);
    if (!val) {
        return {
            configured: false,
            valid: false,
            https: false,
            publicDomain: false,
            normalized: '',
            reason: 'ABDM_BRIDGE_URL is not configured',
        };
    }
    let u;
    try {
        u = new URL(val);
    } catch (_) {
        return {
            configured: true,
            valid: false,
            https: false,
            publicDomain: false,
            normalized: '',
            reason: 'ABDM_BRIDGE_URL is not a valid URL',
        };
    }
    const https = u.protocol === 'https:';
    const host = u.hostname.toLowerCase();
    const forbiddenHosts = (t(e.ABDM_FORBIDDEN_BRIDGE_HOSTS, 'medical365.in,www.medical365.in'))
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const isPrivateOrLocal = isLoopbackHost(host) || host.endsWith('.local') || host.endsWith('.internal') || net.isIP(host) !== 0;
    const isForbidden = forbiddenHosts.includes(host);
    const publicDomain = !isPrivateOrLocal && !isForbidden;
    const normalized = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;

    if (!https) {
        return { configured: true, valid: false, https: false, publicDomain, normalized, reason: 'ABDM_BRIDGE_URL must use HTTPS' };
    }
    if (isPrivateOrLocal) {
        return {
            configured: true,
            valid: false,
            https: true,
            publicDomain: false,
            normalized,
            reason: 'ABDM_BRIDGE_URL must be a public domain name (no localhost, private host, or raw IP)',
        };
    }
    if (isForbidden) {
        return {
            configured: true,
            valid: false,
            https: true,
            publicDomain: false,
            normalized,
            reason: `ABDM_BRIDGE_URL cannot point to marketing host '${host}'`,
        };
    }
    return { configured: true, valid: true, https: true, publicDomain: true, normalized, reason: '' };
}

function isLoopbackHost(hostname) {
    const host = t(hostname).toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isExternalAbdmUrl(rawUrl) {
    const val = t(rawUrl);
    if (!val) return true;
    let parsed;
    try {
        parsed = new URL(val);
    } catch (_) {
        return true;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return true;
    return !isLoopbackHost(parsed.hostname);
}

function resolveOutboundGuardStatus() {
    const abdmEnvNow = t(process.env.ABDM_ENV, env).toLowerCase();
    const nodeEnvNow = t(process.env.NODE_ENV, nodeEnv).toLowerCase();
    const mongoUrlNow = t(process.env.MONGODB_URL || process.env.MONGO_URI);
    const isIsolatedTestDb = /\bhms_abdm_test\b/i.test(mongoUrlNow);
    const isProdOrStagingRuntime = ['production', 'staging'].includes(nodeEnvNow) ||
        (['production', 'staging'].includes(abdmEnvNow) && nodeEnvNow !== 'test' && !isIsolatedTestDb);
    const isLocalTestMode = !isProdOrStagingRuntime && (nodeEnvNow === 'test' || isIsolatedTestDb);
    const explicitFlag = parseBoolFlag(process.env.ABDM_BLOCK_OUTBOUND);

    let blocked = false;
    let blockAll = false;
    let reason = 'Outbound ABDM HTTP requests are allowed';

    if (explicitFlag === 'all' || explicitFlag === 'strict') {
        blocked = true;
        blockAll = true;
        reason = 'ABDM_BLOCK_OUTBOUND=all is enabled (all ABDM HTTP requests blocked including loopback)';
    } else if (explicitFlag === 'true') {
        blocked = true;
        reason = 'ABDM_BLOCK_OUTBOUND=true is enabled';
    } else if (explicitFlag === 'false') {
        blocked = false;
        reason = 'ABDM_BLOCK_OUTBOUND=false explicitly allows external ABDM HTTP requests';
    } else if (isLocalTestMode) {
        blocked = true;
        reason = `External ABDM HTTP requests are blocked by default in local test mode (${nodeEnvNow === 'test' ? 'NODE_ENV=test' : 'local test database'}; set ABDM_BLOCK_OUTBOUND=false to allow)`;
    } else if (explicitFlag) {
        blocked = true;
        reason = `Unrecognized ABDM_BLOCK_OUTBOUND value '${explicitFlag}' treated as fail-closed (use 'false' to allow)`;
    }

    return {
        blocked,
        blockAll,
        isLocalTestMode,
        isProdOrStaging: isProdOrStagingRuntime,
        explicitFlag: explicitFlag || null,
        reason,
    };
}

const config = {
    env, // 'sandbox' | 'production'
    isProdOrStaging,
    entityType: 'PRIVATE',
    clientId: t(e.ABDM_CLIENT_ID),
    clientSecret: t(e.ABDM_CLIENT_SECRET),
    xCmId: t(e.ABDM_X_CM_ID, defaults.xCmId),

    // V3 gateway root (sessions, bridge url, HIP calls, Scan & Share on-share)
    // sandbox: https://dev.abdm.gov.in/api/hiecm | prod: https://apis.abdm.gov.in/api/hiecm
    gatewayBase: stripSlash(t(e.ABDM_GATEWAY_BASE, defaults.gatewayBase)),
    // Legacy gateway root: sandbox fallback only if V3 /gateway/v3/sessions returns 404
    legacyGatewayBase: stripSlash(t(e.ABDM_LEGACY_GATEWAY_BASE, defaults.legacyGatewayBase)),
    // ABHA V3 root
    // sandbox: https://abhasbx.abdm.gov.in/abha/api | prod: https://abha.abdm.gov.in/api/abha
    abhaBase: stripSlash(t(e.ABDM_ABHA_BASE, defaults.abhaBase)),
    // PHR Web URL root (used for Scan & Share counter QR codes)
    phrWebBase: stripSlash(t(e.ABDM_PHR_WEB_BASE, defaults.phrWebBase)),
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
    rawAllowUnsignedCallbacks: t(e.ABDM_ALLOW_UNSIGNED_CALLBACKS) === 'true',
    allowUnsignedCallbacks: t(e.ABDM_ALLOW_UNSIGNED_CALLBACKS) === 'true' &&
        env === 'sandbox' &&
        !isProdOrStaging,

    // Sandbox-only fixed OTP for care-context linking when no SMS provider is wired yet
    sandboxFixedOtp: env === 'sandbox' && /^\d{6}$/.test(t(e.ABDM_SANDBOX_FIXED_OTP)) ? t(e.ABDM_SANDBOX_FIXED_OTP) : '',

    // Data push (Fidelius + FHIR) is a separate module. Keep false until it is built and tested.
    dataPushEnabled: t(e.ABDM_DATAPUSH_ENABLED) === 'true',

    // Outbound HTTP transport & controlled retry policy
    timeoutMs: clampInt(e.ABDM_REQUEST_TIMEOUT_MS, 25000, 3000, 60000),
    retryCount: clampInt(e.ABDM_RETRY_COUNT, 1, 0, 2),
    retryDelayMs: clampInt(e.ABDM_RETRY_DELAY_MS, 350, 100, 3000),
    userAgent: t(e.ABDM_USER_AGENT, 'Medical365-HMS/1.0'),

    // Official M1 OTP cooldown, resend cap (max 2 resends -> 30 min lock), and transaction TTL
    otpPolicy: {
        resendCooldownMs: clampInt(e.ABDM_OTP_RESEND_COOLDOWN_MS, 60 * 1000, 15 * 1000, 300 * 1000),
        maxResends: clampInt(e.ABDM_OTP_MAX_RESENDS, 2, 1, 5),
        resendLockMs: clampInt(e.ABDM_OTP_RESEND_LOCK_MS, 30 * 60 * 1000, 60 * 1000, 120 * 60 * 1000),
        maxVerifyAttempts: clampInt(e.ABDM_OTP_MAX_ATTEMPTS, 5, 1, 10),
        txnTtlMs: clampInt(e.ABDM_TXN_TTL_MS, 15 * 60 * 1000, 60 * 1000, 60 * 60 * 1000),
    },

    // Paths relative to gatewayBase (official ABDM HIE-CM v3 specification)
    paths: {
        generateToken: '/v3/token/generate-token',
        linkCareContext: '/hip/v3/link/carecontext',
        onDiscover: '/user-initiated-linking/v3/patient/care-context/on-discover',
        onLinkInit: '/user-initiated-linking/v3/link/care-context/on-init',
        onLinkConfirm: '/user-initiated-linking/v3/link/care-context/on-confirm',
        onConsentNotify: '/consent/v3/request/hip/on-notify',
        onHealthInfoRequest: '/data-flow/v3/health-information/hip/on-request',
        onShare: '/patient-share/v3/on-share',
    },
};

config.isConfigured = () => Boolean(config.clientId && config.clientSecret);
config.isStrictSecurityEnv = () => (
    ['production', 'staging'].includes(t(process.env.ABDM_ENV, env).toLowerCase()) ||
    ['production', 'staging'].includes(t(process.env.NODE_ENV, nodeEnv).toLowerCase())
);
config.parseJwksUrl = parseJwksUrl;
config.inspectBridgeUrl = inspectBridgeUrl;
config.isLoopbackHost = isLoopbackHost;
config.isExternalAbdmUrl = isExternalAbdmUrl;
config.getOutboundGuardStatus = resolveOutboundGuardStatus;
config.isOutboundBlocked = () => resolveOutboundGuardStatus().blocked;
config.shouldBlockOutboundUrl = (targetUrl) => {
    const state = resolveOutboundGuardStatus();
    const external = isExternalAbdmUrl(targetUrl);
    if (!state.blocked) return { ...state, blocked: false, isExternal: external };
    if (state.blockAll) return { ...state, blocked: true, isExternal: external };
    if (!external) {
        return {
            ...state,
            blocked: false,
            isExternal: false,
            reason: 'Local loopback HTTP test target allowed',
        };
    }
    return { ...state, blocked: true, isExternal: true };
};

config.validateSecurityStartup = () => {
    const AbdmLinkToken = require('../../models/abdmLinkToken.model');
    const warnings = [];

    // 1. Validate encryption key strictly (mandatory in production/staging if configured; always validated if set)
    const encCheck = AbdmLinkToken.validateEncryptionConfig({
        requireKey: isProdOrStaging && config.isConfigured()
    });
    if (!encCheck.configured) {
        warnings.push('ABDM_TOKEN_ENCRYPTION_KEY is not configured; ABDM token encryption/decryption will fail closed.');
    }

    // 2. Validate ABDM_JWKS_URL syntax/protocol when provided
    const jwksCheck = parseJwksUrl(config.jwksUrl);
    if (!jwksCheck.valid) {
        throw new Error(`[ABDM Config Error] ${jwksCheck.reason}`);
    }

    // 3. Enforce callback verification configuration in production / staging when ABDM is enabled
    if (isProdOrStaging && config.rawAllowUnsignedCallbacks) {
        throw new Error('[ABDM Config Error] ABDM_ALLOW_UNSIGNED_CALLBACKS cannot be enabled in production or staging.');
    }
    if (isProdOrStaging && config.isConfigured() && !config.jwksUrl && !config.callbackPublicKey) {
        throw new Error('[ABDM Config Error] ABDM_JWKS_URL (or ABDM_CALLBACK_PUBLIC_KEY) is required in production/staging.');
    }
    if (!config.jwksUrl && !config.callbackPublicKey) {
        warnings.push('ABDM_JWKS_URL is not set; inbound ABDM callbacks will fail closed unless explicitly isolated in sandbox.');
    }
    const activeIssuers = process.env.ABDM_JWT_ISSUER !== undefined
        ? t(process.env.ABDM_JWT_ISSUER).split(',').map((s) => s.trim()).filter(Boolean)
        : config.jwtIssuers;
    const activeAudience = process.env.ABDM_JWT_AUDIENCE !== undefined
        ? t(process.env.ABDM_JWT_AUDIENCE)
        : config.jwtAudience;
    if (isProdOrStaging && config.isConfigured() && (!activeIssuers.length || !activeAudience)) {
        warnings.push('ABDM_JWT_ISSUER and ABDM_JWT_AUDIENCE should be configured in production/staging so callback JWT issuer/audience claims are enforced.');
    }

    // 4. Enforce strict sandbox vs production configuration separation (all base URLs + xCmId + clientId)
    if (!['sandbox', 'production'].includes(env)) {
        throw new Error(`[ABDM Config Error] ABDM_ENV must be 'sandbox' or 'production' (got '${env}').`);
    }
    if (String(config.entityType || '').toUpperCase() !== 'PRIVATE') {
        throw new Error(`[ABDM Config Error] ABDM_ENTITY_TYPE must be 'PRIVATE' (got '${config.entityType}').`);
    }
    if (isProdOrStaging && config.isConfigured() && !config.bridgeUrl) {
        throw new Error('[ABDM Config Error] ABDM_BRIDGE_URL is required in production/staging for gateway callbacks.');
    }
    if (config.bridgeUrl) {
        let parsedBridge;
        try {
            parsedBridge = new URL(config.bridgeUrl);
        } catch (_) {
            throw new Error('[ABDM Config Error] ABDM_BRIDGE_URL is not a valid URL.');
        }
        if (isProdOrStaging && parsedBridge.protocol !== 'https:') {
            throw new Error('[ABDM Config Error] ABDM_BRIDGE_URL must use HTTPS in production/staging.');
        }
        const bHost = parsedBridge.hostname.toLowerCase();
        if (config.forbiddenBridgeHosts.includes(bHost)) {
            throw new Error(`[ABDM Config Error] ABDM_BRIDGE_URL cannot point to marketing host '${bHost}'; use backend API host.`);
        }
    }
    for (const [label, rawUrl] of [['ABDM_GATEWAY_BASE', config.gatewayBase], ['ABDM_ABHA_BASE', config.abhaBase], ['ABDM_PHR_WEB_BASE', config.phrWebBase]]) {
        let parsedBase;
        try {
            parsedBase = new URL(rawUrl);
        } catch (_) {
            throw new Error(`[ABDM Config Error] ${label} is not a valid URL.`);
        }
        if (isProdOrStaging && parsedBase.protocol !== 'https:') {
            throw new Error(`[ABDM Config Error] ${label} must use HTTPS in production/staging.`);
        }
    }
    if (config.isConfigured()) {
        if (isAbdmProduction) {
            if (/^sbx/i.test(config.clientId)) {
                throw new Error('[ABDM Config Error] Sandbox ABDM_CLIENT_ID cannot be used when ABDM_ENV=production.');
            }
            if (String(config.xCmId || '').toLowerCase() !== 'abdm') {
                throw new Error(`[ABDM Config Error] ABDM_X_CM_ID must be 'abdm' when ABDM_ENV=production (got '${config.xCmId}').`);
            }
            if (/dev\.abdm\.gov\.in|abhasbx\.abdm\.gov\.in|phrsbx\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase} ${config.phrWebBase}`)) {
                throw new Error('[ABDM Config Error] Sandbox ABDM URLs cannot be used when ABDM_ENV=production.');
            }
            if (/abha\.abdm\.gov\.in\/abha\/api/i.test(config.abhaBase)) {
                throw new Error('[ABDM Config Error] Production ABDM_ABHA_BASE must use /api/abha (https://abha.abdm.gov.in/api/abha), not /abha/api.');
            }
        } else {
            if (/apis\.abdm\.gov\.in|abha\.abdm\.gov\.in|phr\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase} ${config.phrWebBase}`)) {
                throw new Error('[ABDM Config Error] Production ABDM URLs cannot be used when ABDM_ENV=sandbox.');
            }
        }
    }

    const { validateAbdmRateLimiterConfig } = require('../../middleware/rateLimiter');
    const rateLimiterCheck = validateAbdmRateLimiterConfig();

    let m3Readiness = null;
    try {
        const m3Config = require('./m3/m3.config');
        const m3RuntimeActive = m3Config.isM3Enabled();
        if (!m3RuntimeActive) {
            warnings.push('ABDM M3 HIU workflows are disabled (ABDM_M3_ENABLED=false); HIU endpoints and data-push will fail closed with 503.');
        } else {
            const pushAuth = m3Config.resolveDataPushAuthConfig();
            const pushUrlCheck = m3Config.inspectDataPushUrl();
            m3Readiness = m3Config.getM3ReadinessReport();
            if (isProdOrStaging && !pushAuth.strictValid) {
                throw new Error(`[ABDM M3 Config Error] ABDM_M3_ENABLED=true requires peer data-push auth configuration: ${pushAuth.missingStrictFields.join(', ')}`);
            }
            if (isProdOrStaging && (!m3Readiness.tokenEncryptionReady || !m3Readiness.fideliusInteropVerified)) {
                throw new Error('[ABDM M3 Config Error] ABDM_M3_ENABLED=true requires valid ABDM_TOKEN_ENCRYPTION_KEY and verified M3-E Fidelius cryptography.');
            }
            if (pushUrlCheck.configured && !pushUrlCheck.valid) {
                throw new Error(`[ABDM M3 Config Error] ${pushUrlCheck.reason}`);
            }
            if (!isProdOrStaging && Array.isArray(m3Readiness.blockers) && m3Readiness.blockers.length > 0) {
                warnings.push(`ABDM M3 readiness blockers detected: ${m3Readiness.blockers.join('; ')}`);
            }
        }
    } catch (m3Err) {
        if (m3Err && /ABDM M3 Config Error/i.test(m3Err.message)) {
            throw m3Err;
        }
        warnings.push(`ABDM M3 startup readiness check warning: ${m3Err.message}`);
    }

    return { ok: true, isProdOrStaging, env: config.env, entityType: config.entityType, encryption: encCheck, jwks: jwksCheck, rateLimiter: rateLimiterCheck, m3Readiness, warnings };
};

/** Safe non-secret infrastructure readiness status report for admins & diagnostics. */
config.getReadinessReport = () => {
    const AbdmLinkToken = require('../../models/abdmLinkToken.model');
    const { validateAbdmRateLimiterConfig } = require('../../middleware/rateLimiter');

    const pendingExternal = [];
    const blockers = [];

    let encStatus = { configured: false };
    try {
        encStatus = AbdmLinkToken.validateEncryptionConfig({ requireKey: false });
    } catch (err) {
        blockers.push(err.message);
    }

    let rateLimitStatus = { ok: false, hasSharedStore: false, isMultiInstance: false };
    try {
        rateLimitStatus = validateAbdmRateLimiterConfig();
        if (!rateLimitStatus.ok) {
            blockers.push('ABDM distributed rate limiter configuration is invalid (shared store required in multi-instance mode)');
        }
    } catch (err) {
        blockers.push(err.message);
    }

    const credentialsConfigured = config.isConfigured();
    if (!credentialsConfigured) {
        pendingExternal.push('ABDM_CLIENT_ID / ABDM_CLIENT_SECRET');
    }

    const jwksCheck = parseJwksUrl(config.jwksUrl);
    if (jwksCheck.configured && !jwksCheck.valid) {
        blockers.push(jwksCheck.reason);
    }
    const callbackSignatureVerified = Boolean((jwksCheck.configured && jwksCheck.valid) || config.callbackPublicKey);
    if (!callbackSignatureVerified && !(jwksCheck.configured && !jwksCheck.valid)) {
        pendingExternal.push('ABDM_JWKS_URL (or ABDM_CALLBACK_PUBLIC_KEY) — callbacks remain fail-closed when unsigned bypass is disabled');
    }

    const bridgeCheck = inspectBridgeUrl(config.bridgeUrl);
    if (!bridgeCheck.configured) {
        pendingExternal.push('ABDM_BRIDGE_URL');
    } else if (!bridgeCheck.valid) {
        blockers.push(bridgeCheck.reason);
    }

    if (!encStatus.configured) {
        blockers.push('ABDM_TOKEN_ENCRYPTION_KEY (required for X-token/R-token encrypted storage)');
    }

    const envErrors = [];
    if (!['sandbox', 'production'].includes(config.env)) {
        envErrors.push(`ABDM_ENV must be 'sandbox' or 'production' (got '${config.env}')`);
    }
    if (String(config.entityType || '').toUpperCase() !== 'PRIVATE') {
        envErrors.push(`ABDM_ENTITY_TYPE must be 'PRIVATE' (got '${config.entityType}')`);
    }
    if (credentialsConfigured) {
        if (config.env === 'production') {
            if (/^sbx/i.test(config.clientId)) {
                envErrors.push('Sandbox ABDM_CLIENT_ID cannot be used when ABDM_ENV=production');
            }
            if (String(config.xCmId || '').toLowerCase() !== 'abdm') {
                envErrors.push(`ABDM_X_CM_ID must be 'abdm' when ABDM_ENV=production (got '${config.xCmId}')`);
            }
            if (/dev\.abdm\.gov\.in|abhasbx\.abdm\.gov\.in|phrsbx\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase} ${config.phrWebBase}`)) {
                envErrors.push('Sandbox ABDM URLs cannot be used when ABDM_ENV=production');
            }
        } else if (config.env === 'sandbox') {
            if (/apis\.abdm\.gov\.in|abha\.abdm\.gov\.in|phr\.abdm\.gov\.in/i.test(`${config.gatewayBase} ${config.abhaBase} ${config.phrWebBase}`)) {
                envErrors.push('Production ABDM URLs cannot be used when ABDM_ENV=sandbox');
            }
        }
    }
    for (const msg of envErrors) blockers.push(msg);

    const httpsBridge = Boolean(bridgeCheck.valid);
    const outboundGuard = resolveOutboundGuardStatus();
    if (outboundGuard.blocked) {
        blockers.push(`ABDM outbound traffic blocked (${outboundGuard.reason})`);
    }

    const envConfigValid = envErrors.length === 0;
    const configReady = Boolean(
        credentialsConfigured &&
        encStatus.configured &&
        rateLimitStatus.ok &&
        envConfigValid &&
        callbackSignatureVerified &&
        httpsBridge
    );
    const sandboxReady = Boolean(
        config.env === 'sandbox' &&
        configReady &&
        !outboundGuard.blocked
    );
    const readyForLiveTraffic = Boolean(
        blockers.length === 0 &&
        pendingExternal.length === 0 &&
        configReady &&
        callbackSignatureVerified &&
        httpsBridge &&
        !outboundGuard.blocked
    );

    return {
        env: config.env,
        entityType: config.entityType,
        configured: credentialsConfigured,
        xCmId: config.xCmId,
        gatewayBase: config.gatewayBase,
        abhaBase: config.abhaBase,
        phrWebBase: config.phrWebBase,
        bridgeUrlConfigured: bridgeCheck.configured,
        bridgeUrlValid: bridgeCheck.valid,
        httpsBridge,
        jwksConfigured: Boolean(jwksCheck.configured || config.callbackPublicKey),
        jwksValid: Boolean((!jwksCheck.configured || jwksCheck.valid) && (jwksCheck.configured || config.callbackPublicKey)),
        callbackVerificationReady: callbackSignatureVerified,
        allowUnsignedCallbacks: Boolean(config.allowUnsignedCallbacks),
        outboundGuardBlocked: Boolean(outboundGuard.blocked),
        outboundGuardMode: outboundGuard.explicitFlag || (outboundGuard.isLocalTestMode ? 'default-local-test-block' : 'unrestricted'),
        tokenEncryptionReady: Boolean(encStatus.configured),
        xAndRTokenVaultSupported: true,
        sharedRateLimitStoreConfigured: Boolean(rateLimitStatus.hasSharedStore),
        multiInstanceMode: Boolean(rateLimitStatus.isMultiInstance),
        redisUrlConfigured: Boolean(String(process.env.ABDM_REDIS_URL || process.env.REDIS_URL || '').trim()),
        pendingExternal,
        blockers,
        configReady,
        sandboxReady,
        readyForLiveTraffic,
    };
};

module.exports = config;
