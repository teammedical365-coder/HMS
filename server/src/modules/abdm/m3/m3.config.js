'use strict';
/**
 * m3.config.js — Configuration, SSRF-safe dataPushUrl checks, and non-secret readiness inspection
 * for ABDM HIE-CM v3 Milestone 3 (M3 Retrieve / HIU).
 *
 * Reuses shared settings from abdm.config.js without altering M1/M2 behavior.
 * Never exposes clientSecret, encryption keys, private keys, or patient tokens.
 */
const crypto = require('crypto');
const net = require('net');
const abdmConfig = require('../abdm.config');
const AbdmLinkToken = require('../../../models/abdmLinkToken.model');

const e = process.env;
const t = (v, d = '') => String(v === undefined || v === null ? d : v).trim();
const stripTrailingSlashes = (s) => t(s).replace(/\/+$/, '');

function clampInt(raw, fallback, min, max) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizePath(raw, fallback) {
    const cleaned = stripTrailingSlashes(t(raw, fallback));
    if (!cleaned) return fallback;
    return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

const DNS_REBIND_OR_LOCAL_SUFFIXES = [
    '.local',
    '.internal',
    '.localhost',
    '.localdomain',
    '.home.arpa',
    '.nip.io',
    '.sslip.io',
    '.xip.io',
    '.localtest.me',
    '.lvh.me',
    '.traefik.me',
];

const FORBIDDEN_EXACT_HOSTS = new Set([
    'localhost',
    'localhost.localdomain',
    'metadata.google.internal',
    'metadata',
    'instance-data',
]);

const RESERVED_INTERNAL_ROUTE_PREFIXES = Object.freeze([
    '/api/abdm/m3/readiness',
    '/api/abdm/m3/consents',
    '/api/abdm/m3/health-info',
    '/api/abdm/m3/audit-events',
    '/api/abdm/m3/artefacts',
    '/api/abdm/m3/records',
    '/api/abdm/abha',
    '/api/abdm/bridge',
    '/api/abdm/scan-share',
    '/healthz',
]);

/**
 * Ensure custom ABDM_M3_DATA_PUSH_PATH cannot shadow internal authenticated M3, M1/M2, or health routes.
 */
function validateDataPushPath(rawPath) {
    const candidate = t(rawPath);
    if (!candidate) {
        return { valid: false, normalized: '', reason: 'ABDM_M3_DATA_PUSH_PATH cannot be empty' };
    }
    if (/\s|[?#*]/.test(candidate)) {
        return { valid: false, normalized: '', reason: 'ABDM_M3_DATA_PUSH_PATH cannot contain whitespace, wildcards, query, or fragment characters' };
    }
    const normalized = stripTrailingSlashes(candidate.startsWith('/') ? candidate : `/${candidate}`);
    if (!normalized || normalized === '/') {
        return { valid: false, normalized: '', reason: 'ABDM_M3_DATA_PUSH_PATH cannot be root /' };
    }
    const lower = normalized.toLowerCase();
    if (lower === '/api/abdm/m3' || lower === '/api') {
        return { valid: false, normalized: '', reason: `ABDM_M3_DATA_PUSH_PATH '${normalized}' collides with reserved API base path` };
    }
    for (const prefix of RESERVED_INTERNAL_ROUTE_PREFIXES) {
        if (lower === prefix || lower.startsWith(`${prefix}/`)) {
            return { valid: false, normalized: '', reason: `ABDM_M3_DATA_PUSH_PATH '${normalized}' collides with internal route '${prefix}'` };
        }
    }
    return { valid: true, normalized, reason: '' };
}

const dataPushPath = normalizePath(e.ABDM_M3_DATA_PUSH_PATH, '/api/abdm/m3/data-push');
const initialPushPathCheck = validateDataPushPath(dataPushPath);
if (e.ABDM_M3_DATA_PUSH_PATH && !initialPushPathCheck.valid) {
    throw new Error(`[ABDM M3 Config Error] ${initialPushPathCheck.reason}`);
}

const m3Config = {
    enabled: t(e.ABDM_M3_ENABLED, 'false').toLowerCase() === 'true',
    defaultHiuId: t(e.ABDM_HIU_ID),
    useHipIdAsHiuFallback: t(e.ABDM_M3_USE_HIP_FALLBACK, 'false').toLowerCase() === 'true',
    dataPushPath,
    explicitDataPushUrl: stripTrailingSlashes(t(e.ABDM_M3_DATA_PUSH_URL)),

    // Ephemeral key material, lookback, retention, replay window & bounded batch limits
    cryptoExpiryMinutes: clampInt(e.ABDM_M3_CRYPTO_EXPIRY_MINUTES, 60, 5, 1440),
    defaultLookbackDays: clampInt(e.ABDM_M3_DEFAULT_LOOKBACK_DAYS, 365, 1, 3650),
    maxLookbackDays: clampInt(e.ABDM_M3_MAX_LOOKBACK_DAYS, 3650, 30, 7300),
    defaultDataEraseDays: clampInt(e.ABDM_M3_DATA_ERASE_DAYS, 30, 1, 3650),
    maxDataEraseDays: clampInt(e.ABDM_M3_MAX_DATA_ERASE_DAYS, 3650, 30, 3650),
    maxPageCount: clampInt(e.ABDM_M3_MAX_PAGE_COUNT, 100, 1, 500),
    maxEntriesPerPage: clampInt(e.ABDM_M3_MAX_ENTRIES_PER_PAGE, 50, 1, 200),
    maxEntryCiphertextBytes: clampInt(e.ABDM_M3_MAX_ENTRY_CIPHERTEXT_BYTES, 2000000, 1024, 5000000),
    transientTxnTtlHours: clampInt(e.ABDM_M3_TRANSIENT_TXN_TTL_HOURS, 72, 1, 720),
    callbackReplayDriftMs: clampInt(e.ABDM_M3_CALLBACK_DRIFT_MS, 15 * 60 * 1000, 60 * 1000, 30 * 60 * 1000),

    // Outbound HIE-CM v3 HIU paths relative to abdmConfig.gatewayBase
    paths: {
        consentRequestInit: '/consent/v3/request/init',
        consentRequestStatus: '/consent/v3/request/status',
        consentHiuOnNotify: '/consent/v3/request/hiu/on-notify',
        consentFetch: '/consent/v3/fetch',
        healthInfoRequest: '/data-flow/v3/health-information/request',
        healthInfoNotify: '/data-flow/v3/health-information/notify',
    },

    // Inbound Gateway callback suffix matchers (linear-time regexes isolated from M2 HIP routes)
    callbackSuffixPatterns: {
        onConsentInit: /\/(?:hiu\/)?consent\/(?:v3\/)?request\/(?:hiu\/)?on-init$/i,
        onConsentStatus: /\/(?:hiu\/)?consent\/(?:v3\/)?request\/(?:hiu\/)?on-status$/i,
        onConsentHiuNotify: /\/consent\/(?:v3\/)?request\/hiu\/notify$|\/hiu\/consent\/(?:v3\/)?request\/notify$/i,
        onConsentFetch: /\/(?:hiu\/)?consent\/(?:v3\/)?(?:hiu\/)?on-fetch$/i,
        onHealthInfoHiuRequest: /\/(?:hiu\/)?(?:data-flow\/(?:v3\/)?)?health-information\/hiu\/on-request$|\/hiu\/(?:data-flow\/(?:v3\/)?)?health-information\/on-request$/i,
    },
};

/**
 * Resolve tenant HIU facility ID cleanly without accepting untrusted client input.
 * Priority: hospital.abdm.hiuId -> ABDM_HIU_ID -> optional hospital.abdm.hipId fallback.
 */
function resolveHiuIdDetail(hospital = null) {
    const hospitalHiu = hospital && hospital.abdm ? t(hospital.abdm.hiuId) : '';
    if (hospitalHiu) return { hiuId: hospitalHiu, source: 'hospital_hiu' };

    const envHiu = t(e.ABDM_HIU_ID, m3Config.defaultHiuId);
    if (envHiu) return { hiuId: envHiu, source: 'env_hiu' };

    const useFallback = t(e.ABDM_M3_USE_HIP_FALLBACK, '').toLowerCase() === 'true' || m3Config.useHipIdAsHiuFallback;
    if (useFallback) {
        const hospitalHip = hospital && hospital.abdm ? t(hospital.abdm.hipId) : '';
        if (hospitalHip) return { hiuId: hospitalHip, source: 'hospital_hip_fallback' };
    }

    return { hiuId: '', source: 'none' };
}

function resolveHiuId(hospital = null) {
    return resolveHiuIdDetail(hospital).hiuId;
}

/**
 * Resolve configured public HTTPS callback URL for HIP -> HIU encrypted data push.
 */
function resolveDataPushUrl() {
    const explicit = stripTrailingSlashes(t(e.ABDM_M3_DATA_PUSH_URL, m3Config.explicitDataPushUrl));
    if (explicit) return explicit;
    const bridge = stripTrailingSlashes(abdmConfig.bridgeUrl || t(e.ABDM_BRIDGE_URL));
    if (!bridge) return '';
    return `${bridge}${m3Config.dataPushPath}`;
}

function isDisallowedHostname(rawHost) {
    const host = t(rawHost).toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || !host.includes('.')) return 'Host must be a valid public domain name';
    if (FORBIDDEN_EXACT_HOSTS.has(host)) return `Forbidden local/metadata host '${host}'`;
    if (net.isIP(host) !== 0 || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
        return 'Raw numeric/hex/IP literal hosts are disallowed for dataPushUrl';
    }
    for (const suffix of DNS_REBIND_OR_LOCAL_SUFFIXES) {
        if (host === suffix.slice(1) || host.endsWith(suffix)) {
            return `Private/DNS-rebinding domain suffix '${suffix}' is disallowed for dataPushUrl`;
        }
    }
    return '';
}

/**
 * Strictly validate dataPushUrl against HTTPS, embedded credentials, query/fragment ambiguity,
 * non-standard ports, private/IP/DNS-rebinding domains, and forbidden marketing hosts.
 */
function inspectDataPushUrl(rawUrl = resolveDataPushUrl()) {
    const val = stripTrailingSlashes(t(rawUrl));
    if (!val) {
        return {
            configured: false,
            valid: false,
            https: false,
            publicDomain: false,
            normalized: '',
            reason: 'ABDM M3 dataPushUrl is not configured (set ABDM_BRIDGE_URL or ABDM_M3_DATA_PUSH_URL)',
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
            reason: 'ABDM M3 dataPushUrl is not a valid URL',
        };
    }

    if (u.username || u.password) {
        return {
            configured: true,
            valid: false,
            https: u.protocol === 'https:',
            publicDomain: false,
            normalized: '',
            reason: 'ABDM M3 dataPushUrl must not contain embedded userinfo credentials',
        };
    }
    if (u.search || u.hash) {
        return {
            configured: true,
            valid: false,
            https: u.protocol === 'https:',
            publicDomain: false,
            normalized: '',
            reason: 'ABDM M3 dataPushUrl must not contain query parameters or URL fragments',
        };
    }
    if (u.port && u.port !== '443') {
        return {
            configured: true,
            valid: false,
            https: u.protocol === 'https:',
            publicDomain: false,
            normalized: '',
            reason: 'ABDM M3 dataPushUrl must use default HTTPS port 443',
        };
    }

    const hostReason = isDisallowedHostname(u.hostname);
    if (hostReason) {
        return {
            configured: true,
            valid: false,
            https: u.protocol === 'https:',
            publicDomain: false,
            normalized: '',
            reason: hostReason,
        };
    }

    const baseCheck = abdmConfig.inspectBridgeUrl(val);
    if (!baseCheck.valid) return baseCheck;

    if (!u.pathname || u.pathname === '/') {
        return {
            configured: true,
            valid: false,
            https: baseCheck.https,
            publicDomain: baseCheck.publicDomain,
            normalized: baseCheck.normalized,
            reason: 'ABDM M3 dataPushUrl must include an explicit callback route path',
        };
    }

    return {
        ...baseCheck,
        normalized: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
    };
}

/**
 * Resolve dedicated HIP -> HIU peer data-push Bearer JWT verification settings dynamically.
 * Intentionally separated from Gateway callback verification (ABDM_JWKS_URL / ABDM_JWT_AUDIENCE)
 * so callback audiences/keys are never blindly assumed to apply to peer HIP session tokens.
 */
function resolveDataPushAuthConfig() {
    const nodeEnv = t(e.NODE_ENV).toLowerCase();
    const isStrictNonTest = nodeEnv !== 'test';
    const jwksRaw = t(e.ABDM_M3_DATA_PUSH_JWKS_URL);
    const jwksCheck = abdmConfig.parseJwksUrl(jwksRaw);
    const publicKeyPem = t(e.ABDM_M3_DATA_PUSH_PUBLIC_KEY).replace(/\\n/g, '\n');
    const pemConfigured = Boolean(publicKeyPem);
    let pemValid = !pemConfigured;
    let pemReason = '';
    if (pemConfigured) {
        try {
            crypto.createPublicKey(publicKeyPem);
            pemValid = true;
        } catch (_) {
            pemValid = false;
            pemReason = 'Invalid ABDM_M3_DATA_PUSH_PUBLIC_KEY PEM configuration';
        }
    }

    const issuers = t(e.ABDM_M3_DATA_PUSH_ISSUER)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const audiences = t(e.ABDM_M3_DATA_PUSH_AUDIENCE)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const audience = audiences.length === 1 ? audiences[0] : (audiences.length > 1 ? audiences : '');
    const allowedClients = t(e.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    // Opt-in single-use jti replay enforcement (set true once live Sandbox confirms per-request vs OAuth2 session jti semantics)
    const enforceSingleUseJti = t(e.ABDM_M3_DATA_PUSH_ENFORCE_JTI, 'false').toLowerCase() === 'true';

    const hasJwks = Boolean(jwksCheck.configured && jwksCheck.valid);
    const hasPem = Boolean(pemConfigured && pemValid);
    const hasKeySource = Boolean(hasJwks || hasPem);
    const keySourceValid = Boolean((!jwksCheck.configured || jwksCheck.valid) && (!pemConfigured || pemValid) && hasKeySource);
    const hasIssuers = issuers.length > 0;
    const hasAudience = audiences.length > 0;
    const hasAllowedClients = allowedClients.length > 0;

    const missingStrictFields = [];
    if (!hasKeySource) missingStrictFields.push('ABDM_M3_DATA_PUSH_JWKS_URL or ABDM_M3_DATA_PUSH_PUBLIC_KEY');
    if (!hasIssuers) missingStrictFields.push('ABDM_M3_DATA_PUSH_ISSUER');
    if (!hasAudience) missingStrictFields.push('ABDM_M3_DATA_PUSH_AUDIENCE');
    if (!hasAllowedClients) missingStrictFields.push('ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS');

    const strictValid = Boolean(keySourceValid && hasIssuers && hasAudience && hasAllowedClients);
    const valid = Boolean(isStrictNonTest ? strictValid : keySourceValid);

    return {
        jwksUrl: hasJwks ? jwksCheck.url : '',
        rawJwksUrl: jwksRaw,
        jwksConfigured: Boolean(jwksCheck.configured),
        jwksValid: Boolean(!jwksCheck.configured || jwksCheck.valid),
        jwksReason: jwksCheck.reason || '',
        publicKeyPem,
        pemConfigured,
        pemValid,
        pemReason,
        issuers,
        audiences,
        audience,
        allowedClients,
        hasIssuers,
        hasAudience,
        hasAllowedClients,
        enforceSingleUseJti,
        isStrictNonTest,
        strictValid,
        missingStrictFields,
        configured: Boolean(hasKeySource),
        keySourceValid,
        valid,
    };
}

/**
 * Non-secret readiness check for M3 HIU flows. Safe to expose to platform/hospital admins.
 */
function getM3ReadinessReport({ hospital = null } = {}) {
    const base = abdmConfig.getReadinessReport();
    let encStatus = { valid: false, configured: false, reason: 'ABDM_TOKEN_ENCRYPTION_KEY is invalid or unconfigured' };
    try {
        encStatus = AbdmLinkToken.validateEncryptionConfig({ requireKey: false });
    } catch (encErr) {
        encStatus = { valid: false, configured: false, reason: encErr && encErr.message ? encErr.message : 'ABDM_TOKEN_ENCRYPTION_KEY validation failed' };
    }
    const hiuDetail = resolveHiuIdDetail(hospital);
    const dataPushUrl = resolveDataPushUrl();
    const dataPushCheck = inspectDataPushUrl(dataPushUrl);
    const dataPushPathCheck = validateDataPushPath(m3Config.dataPushPath);
    const dataPushAuth = resolveDataPushAuthConfig();
    const blockers = [...base.blockers];
    const pendingExternal = [...base.pendingExternal];

    if (!hiuDetail.hiuId) {
        pendingExternal.push('ABDM_HIU_ID (or hospital.abdm.hiuId registration)');
    }
    if (!dataPushPathCheck.valid && !blockers.includes(dataPushPathCheck.reason)) {
        blockers.push(dataPushPathCheck.reason);
    }
    if (!dataPushCheck.configured) {
        pendingExternal.push('ABDM_M3_DATA_PUSH_URL (or ABDM_BRIDGE_URL)');
    } else if (!dataPushCheck.valid && !blockers.includes(dataPushCheck.reason)) {
        blockers.push(dataPushCheck.reason);
    }
    if (dataPushAuth.jwksConfigured && !dataPushAuth.jwksValid && !blockers.includes(dataPushAuth.jwksReason)) {
        blockers.push(dataPushAuth.jwksReason);
    }
    if (dataPushAuth.pemConfigured && !dataPushAuth.pemValid && !blockers.includes(dataPushAuth.pemReason)) {
        blockers.push(dataPushAuth.pemReason);
    }
    if (!dataPushAuth.configured) {
        const keyMsg = 'ABDM_M3_DATA_PUSH_JWKS_URL or ABDM_M3_DATA_PUSH_PUBLIC_KEY (peer HIP session token verification; fail-closed until verified against Sandbox)';
        pendingExternal.push(keyMsg);
        if (dataPushAuth.isStrictNonTest && !blockers.includes(keyMsg)) {
            blockers.push(keyMsg);
        }
    }
    if (dataPushAuth.isStrictNonTest && !dataPushAuth.strictValid) {
        if (!dataPushAuth.hasIssuers) {
            const msg = 'ABDM_M3_DATA_PUSH_ISSUER (required in non-test environments for peer HIP JWT verification; pending Sandbox verification)';
            pendingExternal.push(msg);
            blockers.push(msg);
        }
        if (!dataPushAuth.hasAudience) {
            const msg = 'ABDM_M3_DATA_PUSH_AUDIENCE (required in non-test environments for peer HIP JWT verification; pending Sandbox verification)';
            pendingExternal.push(msg);
            blockers.push(msg);
        }
        if (!dataPushAuth.hasAllowedClients) {
            const msg = 'ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS (required in non-test environments for peer HIP client authorization; pending Sandbox verification)';
            pendingExternal.push(msg);
            blockers.push(msg);
        }
    }
    if (!encStatus.configured && !blockers.some((b) => b.includes('ABDM_TOKEN_ENCRYPTION_KEY'))) {
        blockers.push(encStatus.reason || 'ABDM_TOKEN_ENCRYPTION_KEY (required for ephemeral private key and PHI bundle encryption)');
    }

    const enabled = e.ABDM_M3_ENABLED !== undefined
        ? t(e.ABDM_M3_ENABLED, '').toLowerCase() === 'true'
        : m3Config.enabled;
    const m3Crypto = require('./m3.crypto.service');
    const fideliusEnabledFlag = t(e.ABDM_M3_FIDELIUS_ENABLED, 'true').toLowerCase() !== 'false';
    const fideliusInteropVerified = Boolean(
        fideliusEnabledFlag &&
        m3Crypto.isVerifiedFidelius === true &&
        m3Crypto.isCryptoRuntimeReady()
    );
    if (!fideliusEnabledFlag && !blockers.some((b) => b.includes('ABDM_M3_FIDELIUS_ENABLED'))) {
        blockers.push('ABDM_M3_FIDELIUS_ENABLED is explicitly disabled (M3-E crypto fail-closed)');
    }

    return {
        enabled,
        env: base.env,
        xCmId: base.xCmId,
        gatewayBase: base.gatewayBase,
        hiuIdConfigured: Boolean(hiuDetail.hiuId),
        hiuIdSource: hiuDetail.source,
        dataPushUrlConfigured: Boolean(dataPushCheck.configured),
        dataPushUrlValid: Boolean(dataPushCheck.valid),
        dataPushPathValid: Boolean(dataPushPathCheck.valid),
        dataPushAuthConfigured: Boolean(dataPushAuth.valid),
        dataPushAuthStrictValid: Boolean(dataPushAuth.strictValid),
        dataPushAuthMissingFields: [...dataPushAuth.missingStrictFields],
        jtiReplayMode: dataPushAuth.enforceSingleUseJti ? 'STRICT_SINGLE_USE_JTI' : 'OAUTH_SESSION_BOUND_REQUEST_ID_REPLAY',
        tokenEncryptionReady: Boolean(encStatus.configured),
        callbackVerificationReady: Boolean(base.callbackVerificationReady),
        outboundGuardBlocked: Boolean(base.outboundGuardBlocked),
        outboundGuardMode: base.outboundGuardMode,
        fideliusInteropVerified,
        cryptoReadyForLiveFidelius: fideliusInteropVerified,
        paths: { ...m3Config.paths },
        blockers,
        pendingExternal,
        readyForSchemaAndValidation: true,
        readyForM3EGatewayCrypto: fideliusInteropVerified,
        readyForLiveHiuTraffic: Boolean(
            enabled &&
            fideliusInteropVerified &&
            hiuDetail.hiuId &&
            dataPushPathCheck.valid &&
            dataPushCheck.valid &&
            dataPushAuth.valid &&
            base.readyForLiveTraffic
        ),
    };
}

m3Config.validateDataPushPath = validateDataPushPath;
m3Config.resolveDataPushAuthConfig = resolveDataPushAuthConfig;
m3Config.resolveHiuIdDetail = resolveHiuIdDetail;
m3Config.resolveHiuId = resolveHiuId;
m3Config.resolveDataPushUrl = resolveDataPushUrl;
m3Config.inspectDataPushUrl = inspectDataPushUrl;
m3Config.getM3ReadinessReport = getM3ReadinessReport;

module.exports = m3Config;
