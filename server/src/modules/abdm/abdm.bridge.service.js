'use strict';
/**
 * abdm.bridge.service.js - PLATFORM-level bridge management.
 * ABDM has ONE bridge URL per client ID, so this is not per hospital.
 * The URL comes only from the ABDM_BRIDGE_URL env var (never from a request body).
 */
const net = require('net');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const client = require('./abdm.client');
const config = require('./abdm.config');
const mongoose = require('mongoose');
const { getResilienceConfig, resolveOperationTimeoutMs } = require('./resilience/abdmResilienceConfig');
const { normalizeAbdmError, redactSensitiveText, safeUrlLabel } = require('./resilience/abdmResilienceErrors');
const { executeWithTimeouts, attachTimeoutSignalsToAxiosConfig } = require('./resilience/abdmTimeout');
const { RetryBudget, executeWithRetry } = require('./resilience/abdmRetryPolicy');
const { AbdmTrafficGuard } = require('./resilience/abdmTrafficGuard');
const { defaultMonitor } = require('./resilience/abdmResilienceMonitor');
const AbdmBridge = require('../../models/abdmBridge.model');
const AbdmInbox = require('../../models/abdmInbox.model');
const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');
const AbdmConsentAgreement = require('../../models/abdmConsentAgreement.model');
const AbdmScanShareQueue = require('../../models/abdmScanShareQueue.model');
const Hospital = require('../../models/hospital.model');
const User = require('../../models/user.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const AbdmM3AuditEvent = require('../../models/abdmM3AuditEvent.model');
const callbacks = require('./abdm.callbacks');
const { analyzeCollectionIndexes, TARGET_INDEXES } = require('../../../scripts/migrate-abdm-unique-indexes');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const maskId = (s) => (s ? `${s.slice(0, 4)}...${s.slice(-4)}` : null);
const VALID_REGISTRATION_STATUSES = Object.freeze([
    'NOT_REGISTERED',
    'PENDING',
    'REGISTERED',
    'FAILED',
    'VERIFICATION_REQUIRED',
]);

function escapeRegex(raw) {
    return String(raw || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveEffectiveRegistrationStatus(abdm = null) {
    if (!abdm) return 'NOT_REGISTERED';
    const explicit = abdm.registrationStatus ? String(abdm.registrationStatus).trim().toUpperCase() : '';
    const hasHip = Boolean(abdm.hipId && String(abdm.hipId).trim());
    const enabled = Boolean(abdm.enabled);
    if (explicit && VALID_REGISTRATION_STATUSES.includes(explicit)) {
        if (explicit === 'NOT_REGISTERED' && hasHip && enabled) return 'REGISTERED';
        return explicit;
    }
    if (hasHip && enabled) return 'REGISTERED';
    if (hasHip && !enabled) return 'VERIFICATION_REQUIRED';
    return 'NOT_REGISTERED';
}

function sanitizeGatewaySummary(resData, status = null) {
    if (!resData && status == null) return null;
    if (Array.isArray(resData)) {
        return {
            status,
            serviceCount: resData.length,
            serviceIds: resData.slice(0, 10).map((s) => (s && s.id ? String(s.id) : null)).filter(Boolean),
        };
    }
    if (resData && typeof resData === 'object') {
        const services = Array.isArray(resData.services) ? resData.services : null;
        const rawMsg = resData.message || resData.detail || null;
        return {
            status,
            message: rawMsg ? redactSensitiveText(String(rawMsg)).slice(0, 300) : null,
            code: resData.code || null,
            serviceCount: services ? services.length : undefined,
        };
    }
    return { status, message: redactSensitiveText(String(resData)).slice(0, 200) };
}

function extractBridgeServiceList(rawData) {
    if (Array.isArray(rawData)) return rawData;
    if (rawData && Array.isArray(rawData.services)) return rawData.services;
    return [];
}

function extractServiceTypes(match) {
    if (!match || typeof match !== 'object') return [];
    if (Array.isArray(match.types)) {
        return match.types.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean);
    }
    if (match.type) {
        return [String(match.type).trim().toUpperCase()];
    }
    return [];
}

function pushRegistrationHistory(hospital, entry) {
    const existing = Array.isArray(hospital.abdm?.registrationHistory)
        ? hospital.abdm.registrationHistory
        : [];
    const next = [...existing, {
        status: entry.status,
        hipId: entry.hipId || null,
        hiuId: entry.hiuId || null,
        facilityName: entry.facilityName || hospital.name || null,
        environment: entry.environment || null,
        action: entry.action || 'REGISTER',
        gatewayStatus: entry.gatewayStatus ?? null,
        gatewayResponse: entry.gatewayResponse ?? null,
        message: entry.message || null,
        error: entry.error || null,
        actorId: entry.actorId || null,
        actorName: entry.actorName || null,
        actorEmail: entry.actorEmail || null,
        requestedAt: entry.requestedAt || null,
        verifiedAt: entry.verifiedAt || null,
        timestamp: entry.timestamp || new Date(),
    }].slice(-25);
    hospital.set('abdm.registrationHistory', next);
}

async function recordBridgeAudit({ hospitalId, actorUserId = null, actorRole = 'superadmin', action, outcome = 'SUCCESS', reason = '', metadata = {} }) {
    if (!hospitalId || !mongoose.connection || mongoose.connection.readyState !== 1) return;
    try {
        await AbdmM3AuditEvent.create({
            hospitalId,
            actorUserId: actorUserId || null,
            actorRole: String(actorRole || 'superadmin'),
            action,
            outcome,
            reason: String(reason || '').slice(0, 300),
            metadata,
        });
    } catch (_) {
        // Non-blocking audit persistence
    }
}

function buildNextRequiredAction({ hipId, enabled, registrationStatus, readiness }) {
    if (registrationStatus === 'FAILED') {
        return {
            step: 'RETRY_HIP_REGISTRATION',
            title: 'Retry HIP Facility Registration',
            description: 'Previous ABDM Bridge facility registration failed. Ask the Platform Super Admin to inspect the Gateway error and re-register this facility HIP ID.',
            actor: 'PLATFORM_ADMIN',
        };
    }
    if (registrationStatus === 'VERIFICATION_REQUIRED') {
        return {
            step: 'VERIFY_HIP_REGISTRATION',
            title: 'Verify Facility Registration on ABDM Bridge',
            description: 'This facility HIP ID requires verification against ABDM Gateway/HFR before live HIP/HIU workflows can operate.',
            actor: 'PLATFORM_ADMIN',
        };
    }
    if (registrationStatus === 'PENDING') {
        return {
            step: 'AWAIT_BRIDGE_PROPAGATION',
            title: 'Registration Pending Verification',
            description: 'ABDM Bridge registration was submitted. Verify registered services on Gateway once propagation completes.',
            actor: 'PLATFORM_ADMIN',
        };
    }
    if (!hipId) {
        return {
            step: 'ASSIGN_HIP_ID',
            title: 'HIP ID Not Assigned',
            description: 'This facility does not have an assigned ABDM HIP ID. Ask the Platform Super Admin to manually enter and save the official ABDM HIP ID.',
            actor: 'PLATFORM_ADMIN',
        };
    }
    if (!enabled || registrationStatus !== 'REGISTERED') {
        return {
            step: 'REGISTER_ON_BRIDGE',
            title: 'HIP Mapping Saved — Registration/Verification Pending',
            description: `Facility HIP ID ${hipId} is saved locally (${registrationStatus}). Verify on ABDM Gateway or Register/Update HIP on Bridge before live traffic.`,
            actor: 'PLATFORM_ADMIN',
        };
    }
    if (readiness && readiness.checks && !readiness.checks.m3Configuration.ready) {
        return {
            step: 'ENABLE_M3_RUNTIME',
            title: 'ABDM M3 HIU Workflows Disabled or Incomplete',
            description: readiness.checks.m3Configuration.remediation || 'Enable ABDM_M3_ENABLED=true and verify HIU/Fidelius environment prerequisites on the server.',
            actor: 'PLATFORM_ADMIN',
        };
    }
    return {
        step: 'NONE',
        title: 'Facility Ready',
        description: 'Facility HIP registration and configured readiness checks are in good standing.',
        actor: 'NONE',
    };
}

function buildOperationalChecks({ base = {}, indexReadiness = {}, redisHealth = null, hospitalDoc = null, m3Readiness = null, facilityCounts = null }) {
    const checkedAt = new Date().toISOString();
    const hasClientCreds = Boolean(base.configured);
    const hasTokenKey = Boolean(base.tokenEncryptionReady);
    const hasCallbackUrl = Boolean(base.bridgeUrlConfigured && base.bridgeUrlValid && base.httpsBridge);
    const hasValidJwks = Boolean(base.jwksConfigured && base.jwksValid && base.callbackVerificationReady && !base.allowUnsignedCallbacks);
    const hasIndexes = Boolean(indexReadiness && indexReadiness.checked && indexReadiness.ready);
    const isRedisUrlMode = Boolean(redisHealth && redisHealth.configured);
    const hasVerifiedRedis = Boolean(isRedisUrlMode && redisHealth.connected === true && !redisHealth.fallbackActive);
    const hasCustomSharedStore = Boolean(!isRedisUrlMode && base.sharedRateLimitStoreConfigured);
    const outboundAllowed = !base.outboundGuardBlocked;

    let hipStatus = 'FAIL';
    let hipReady = false;
    let hipDetail = 'No facility selected to inspect HIP registration';
    let hipRemediation = 'Select a hospital or clinic from the directory and register a valid ABDM HIP ID.';
    let hipCheckedAt = checkedAt;

    if (hospitalDoc) {
        const effStatus = resolveEffectiveRegistrationStatus(hospitalDoc.abdm);
        const hipId = hospitalDoc.abdm?.hipId || null;
        const hiuId = hospitalDoc.abdm?.hiuId || null;
        const enabled = Boolean(hospitalDoc.abdm?.enabled);
        if (hospitalDoc.abdm?.lastVerifiedAt || hospitalDoc.abdm?.lastRegisteredAt) {
            hipCheckedAt = new Date(hospitalDoc.abdm.lastVerifiedAt || hospitalDoc.abdm.lastRegisteredAt).toISOString();
        }
        if (effStatus === 'REGISTERED' && hipId && enabled) {
            hipStatus = 'PASS';
            hipReady = true;
            hipDetail = `Verified HIP ID ${hipId} is active for ${hospitalDoc.name}${hiuId ? ` (HIU: ${hiuId})` : ''}`;
            hipRemediation = null;
        } else if (effStatus === 'PENDING' || effStatus === 'VERIFICATION_REQUIRED') {
            hipStatus = 'WARN';
            hipDetail = hipId
                ? `HIP ID ${hipId} status is ${effStatus.replace(/_/g, ' ')} (enabled=${enabled})`
                : `Facility registration status is ${effStatus.replace(/_/g, ' ')}`;
            hipRemediation = 'Run ABDM Gateway service verification or complete HFR linking before enabling live facility traffic.';
        } else if (effStatus === 'FAILED') {
            hipStatus = 'FAIL';
            hipDetail = hospitalDoc.abdm?.lastRegistrationError || 'Last HIP registration attempt failed on ABDM Bridge';
            hipRemediation = 'Resolve the Gateway error and re-register a valid ABDM HIP ID for this facility.';
        } else {
            hipStatus = 'FAIL';
            hipDetail = 'Facility has not registered an ABDM HIP ID yet';
            hipRemediation = 'Register an official ABDM HIP ID via Platform Bridge management (Super Admin).';
        }
    } else if (facilityCounts && facilityCounts.total > 0) {
        hipStatus = facilityCounts.registered > 0 ? 'WARN' : 'FAIL';
        hipReady = false;
        hipDetail = `${facilityCounts.registered}/${facilityCounts.total} active facilities have REGISTERED HIP IDs (select a facility for details)`;
        hipRemediation = facilityCounts.registered === facilityCounts.total
            ? 'Select a facility above to verify individual HIP/HIU service status.'
            : 'Select each unregistered facility and assign/verify its ABDM HIP ID.';
    }

    let m3Status = 'FAIL';
    let m3Ready = false;
    let m3Detail = 'M3 readiness could not be evaluated';
    let m3Remediation = 'Set ABDM_M3_ENABLED=true and verify DB, encryption, Fidelius, and HIU trust settings.';
    if (m3Readiness) {
        if (!m3Readiness.runtimeActive) {
            m3Status = 'FAIL';
            const extraMissing = Array.isArray(m3Readiness.dataPushAuthMissingFields) && m3Readiness.dataPushAuthMissingFields.length > 0
                ? `; peer trust pending: ${m3Readiness.dataPushAuthMissingFields.join(', ')}`
                : '';
            m3Detail = `M3 HIU workflows are disabled (ABDM_M3_ENABLED is not enabled in this runtime)${extraMissing}`;
            m3Remediation = 'Verify HIU ID, ABDM_TOKEN_ENCRYPTION_KEY, ABDM_M3_FIDELIUS_ENABLED=true, and Sandbox/Production peer data-push JWKS/issuer/audience/allowed-clients before setting ABDM_M3_ENABLED=true.';
        } else if (!m3Readiness.readyForLiveHiuTraffic) {
            m3Status = 'WARN';
            m3Detail = `M3 runtime enabled, but prerequisites incomplete: ${(m3Readiness.blockers || []).slice(0, 3).join('; ') || 'check blockers'}`;
            m3Remediation = 'Resolve all reported M3 HIU blockers (HIU ID, Fidelius M3-E flag, token encryption key, and peer data-push JWKS/URL) before live traffic.';
        } else {
            m3Status = 'PASS';
            m3Ready = true;
            m3Detail = `M3 HIU active (${m3Readiness.hiuIdSource || 'configured'}), Fidelius & peer trust ready`;
            m3Remediation = null;
        }
    }

    const checks = {
        clientCredentials: {
            key: 'clientCredentials',
            label: 'Client Credentials',
            scope: 'PLATFORM',
            status: hasClientCreds ? 'PASS' : 'FAIL',
            ready: hasClientCreds,
            checkedAt,
            detail: hasClientCreds
                ? `ABDM client credentials configured (${base.env || 'sandbox'} / X-CM-ID: ${base.xCmId || 'sbx'})`
                : 'ABDM_CLIENT_ID and/or ABDM_CLIENT_SECRET missing',
            remediation: hasClientCreds ? null : 'Configure ABDM_CLIENT_ID and ABDM_CLIENT_SECRET in server environment variables.',
        },
        tokenEncryption: {
            key: 'tokenEncryption',
            label: 'Token Encryption',
            scope: 'PLATFORM',
            status: hasTokenKey ? 'PASS' : 'FAIL',
            ready: hasTokenKey,
            checkedAt,
            detail: hasTokenKey
                ? 'ABDM token vault AES-256 encryption key configured'
                : 'ABDM_TOKEN_ENCRYPTION_KEY is missing or invalid',
            remediation: hasTokenKey ? null : 'Configure a valid 64-hex (32-byte) ABDM_TOKEN_ENCRYPTION_KEY on the backend server.',
        },
        callbackUrl: {
            key: 'callbackUrl',
            label: 'Callback Bridge URL',
            scope: 'PLATFORM',
            status: hasCallbackUrl ? 'PASS' : 'FAIL',
            ready: hasCallbackUrl,
            checkedAt,
            detail: hasCallbackUrl
                ? 'HTTPS public callback bridge URL validated'
                : (!base.bridgeUrlConfigured
                    ? 'ABDM_BRIDGE_URL is not configured'
                    : 'ABDM_BRIDGE_URL failed HTTPS/public backend domain validation'),
            remediation: hasCallbackUrl ? null : 'Set ABDM_BRIDGE_URL to your HTTPS API origin (e.g. https://api.medical365.in) and register it on ABDM Gateway.',
        },
        jwks: {
            key: 'jwks',
            label: 'Gateway JWKS / JWT Verification',
            scope: 'PLATFORM',
            status: hasValidJwks ? 'PASS' : (base.allowUnsignedCallbacks ? 'WARN' : 'FAIL'),
            ready: hasValidJwks,
            checkedAt,
            detail: base.allowUnsignedCallbacks
                ? 'Unsigned callback bypass is enabled — JWT verification not strictly enforced'
                : (hasValidJwks
                    ? 'ABDM Gateway JWKS / public key signature verification enabled'
                    : (!base.jwksConfigured ? 'ABDM_JWKS_URL / ABDM_CALLBACK_PUBLIC_KEY not configured' : 'ABDM JWKS configuration is invalid')),
            remediation: hasValidJwks ? null : 'Set a valid HTTPS ABDM_JWKS_URL (or ABDM_CALLBACK_PUBLIC_KEY) and ensure ABDM_ALLOW_UNSIGNED_CALLBACKS=false.',
        },
        mongoIndexes: {
            key: 'mongoIndexes',
            label: 'MongoDB ABHA Indexes',
            scope: 'PLATFORM',
            status: hasIndexes ? 'PASS' : 'FAIL',
            ready: hasIndexes,
            checkedAt: indexReadiness.checkedAt || null,
            detail: !indexReadiness.checked
                ? (indexReadiness.reason || 'MongoDB disconnected — ABHA indexes could not be checked')
                : (indexReadiness.ready
                    ? 'User & ClinicPatient ABHA partial unique indexes verified (0 missing, 0 conflicting)'
                    : `ABHA index issue: ${(indexReadiness.user?.missingTargets?.length || 0) + (indexReadiness.clinicPatient?.missingTargets?.length || 0)} missing, ${(indexReadiness.user?.conflictingCount || 0) + (indexReadiness.clinicPatient?.conflictingCount || 0)} conflicting${Array.isArray(indexReadiness.conflictingDetails) && indexReadiness.conflictingDetails.length ? ` [${indexReadiness.conflictingDetails.join('; ')}]` : ''}`),
            remediation: hasIndexes ? null : 'Run dry-run audit `node server/scripts/migrate-abdm-unique-indexes.js`, confirm 0 duplicates, then apply index remediation when approved.',
        },
        redisRateLimit: (() => {
            const checkedAt = (redisHealth && redisHealth.checkedAt) || null;
            if (isRedisUrlMode) {
                if (redisHealth.connected && !redisHealth.fallbackActive) {
                    return {
                        key: 'redisRateLimit',
                        label: 'Redis / Rate Limiting',
                        scope: 'PLATFORM',
                        status: 'PASS',
                        ready: true,
                        checkedAt,
                        detail: `Distributed Redis store verified (${redisHealth.target || 'redis'}) — PING ${redisHealth.pingResult || 'PONG'} (${redisHealth.latencyMs ?? 0}ms)`,
                        remediation: null,
                    };
                }
                return {
                    key: 'redisRateLimit',
                    label: 'Redis / Rate Limiting',
                    scope: 'PLATFORM',
                    status: 'FAIL',
                    ready: false,
                    checkedAt,
                    detail: `Redis configured (${redisHealth.target || 'redis'}) but ${redisHealth.status || 'UNAVAILABLE'}${redisHealth.reason ? `: ${redisHealth.reason}` : ''}${redisHealth.fallbackActive ? ' (single-instance memory fallback active)' : ''}`,
                    remediation: 'Verify REDIS_URL host, port, password, TLS scheme (rediss://), and network connectivity so PING succeeds.',
                };
            }
            if (hasCustomSharedStore) {
                return {
                    key: 'redisRateLimit',
                    label: 'Redis / Rate Limiting',
                    scope: 'PLATFORM',
                    status: 'PASS',
                    ready: true,
                    checkedAt,
                    detail: 'Distributed shared rate-limit store module configured',
                    remediation: null,
                };
            }
            return {
                key: 'redisRateLimit',
                label: 'Redis / Rate Limiting',
                scope: 'PLATFORM',
                status: base.multiInstanceMode ? 'FAIL' : 'WARN',
                ready: false,
                checkedAt,
                detail: base.multiInstanceMode
                    ? 'Multi-instance deployment detected without REDIS_URL shared store'
                    : 'Redis not configured — running in-memory single-instance rate limiter only (not multi-instance safe)',
                remediation: 'Configure REDIS_URL for shared distributed rate limiting across multiple API workers/instances.',
            };
        })(),
        outboundPolicy: {
            key: 'outboundPolicy',
            label: 'Outbound Policy Guard',
            scope: 'PLATFORM',
            status: outboundAllowed ? 'PASS' : 'WARN',
            ready: outboundAllowed,
            checkedAt,
            detail: outboundAllowed
                ? `Outbound ABDM requests allowed (${base.outboundGuardMode || 'allowlist'})`
                : `Outbound ABDM HTTP guard is blocking external Gateway calls (${base.outboundGuardMode || 'blocked'})`,
            remediation: outboundAllowed ? null : 'Unset ABDM_BLOCK_OUTBOUND only when authorized for Sandbox or Production Gateway calls.',
        },
        hipRegistration: {
            key: 'hipRegistration',
            label: 'HIP Facility Registration',
            scope: 'FACILITY',
            status: hipStatus,
            ready: hipReady,
            checkedAt: hipCheckedAt,
            detail: hipDetail,
            remediation: hipRemediation,
        },
        m3Configuration: {
            key: 'm3Configuration',
            label: 'M3 HIU Configuration',
            scope: 'PLATFORM / FACILITY',
            status: m3Status,
            ready: m3Ready,
            checkedAt,
            detail: m3Detail,
            remediation: m3Remediation,
        },
    };

    const checksList = [
        checks.clientCredentials,
        checks.tokenEncryption,
        checks.callbackUrl,
        checks.jwks,
        checks.mongoIndexes,
        checks.redisRateLimit,
        checks.outboundPolicy,
        checks.hipRegistration,
        checks.m3Configuration,
    ];

    return { checks, checksList };
}

function validateBridgeUrl(raw) {
    if (!raw) throw httpError(400, 'ABDM_BRIDGE_URL is not set on the server (use your backend host, e.g. https://api.medical365.in)');
    let u;
    try { u = new URL(raw); } catch (_) { throw httpError(400, 'ABDM_BRIDGE_URL is not a valid URL'); }
    if (u.protocol !== 'https:') throw httpError(400, 'Bridge URL must be HTTPS');
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || net.isIP(host)) {
        throw httpError(400, 'Bridge URL must be a public domain name (no localhost or raw IP)');
    }
    if (config.forbiddenBridgeHosts.includes(host)) {
        throw httpError(400, `"${host}" is your website, not your backend. Use the host that runs the Node API (e.g. https://api.medical365.in).`);
    }
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${path}`;
}

const defaultBridgeResilienceConfig = getResilienceConfig();
let defaultBridgeTrafficGuard = new AbdmTrafficGuard({ config: defaultBridgeResilienceConfig });
let defaultBridgeRetryBudget = new RetryBudget(defaultBridgeResilienceConfig.retryBudget);

function resetBridgeResilience() {
    defaultBridgeTrafficGuard = new AbdmTrafficGuard({ config: defaultBridgeResilienceConfig });
    defaultBridgeRetryBudget = new RetryBudget(defaultBridgeResilienceConfig.retryBudget);
}

function getBridgeResilienceSnapshot() {
    return {
        trafficGuard: defaultBridgeTrafficGuard.snapshot(),
        retryBudget: typeof defaultBridgeRetryBudget.snapshot === 'function' ? defaultBridgeRetryBudget.snapshot() : null,
    };
}

function assertValidProbeTargetUrl(rawBaseUrl, abdmCfg = config) {
    const cleanBase = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!cleanBase) {
        throw httpError(400, 'Bridge probe baseUrl is required');
    }
    let parsed;
    try {
        parsed = new URL(`${cleanBase}/v0.5/users/auth/on-init`);
    } catch (_) {
        throw httpError(400, 'Bridge probe baseUrl is not a valid URL');
    }
    if (parsed.username || parsed.password) {
        throw httpError(400, 'Bridge URL must not include embedded credentials');
    }
    const host = String(parsed.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    const isTestEnv = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test';
    const isLoopback = host === '127.0.0.1' || host === 'localhost';
    const allowLocalTestHttp = isTestEnv && host === '127.0.0.1' && parsed.protocol === 'http:';

    if (!allowLocalTestHttp) {
        if (parsed.protocol !== 'https:') {
            throw httpError(400, 'Bridge URL must be HTTPS');
        }
        if (isLoopback || host.endsWith('.local') || host.endsWith('.internal') || net.isIP(host)) {
            throw httpError(400, 'Bridge URL must be a public domain name (no localhost or raw IP)');
        }
        const forbidden = (abdmCfg && Array.isArray(abdmCfg.forbiddenBridgeHosts)) ? abdmCfg.forbiddenBridgeHosts : [];
        if (forbidden.includes(host)) {
            throw httpError(400, `"${host}" is your website, not your backend. Use the host that runs the Node API.`);
        }
    }
    return { cleanBase, url: parsed.toString() };
}

async function dispatchProbeHttp(transport, url, timeoutCtx, effectiveTimeoutMs) {
    const baseCfg = {
        method: 'post',
        url,
        data: {},
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
        },
        timeout: effectiveTimeoutMs,
        maxRedirects: 0,
        validateStatus: () => true,
    };
    const axiosCfg = timeoutCtx ? attachTimeoutSignalsToAxiosConfig(baseCfg, timeoutCtx) : baseCfg;

    if (typeof transport === 'function') {
        return await transport(axiosCfg);
    }
    if (transport && typeof transport.post === 'function') {
        return await transport.post(url, {}, {
            headers: axiosCfg.headers,
            timeout: axiosCfg.timeout,
            maxRedirects: axiosCfg.maxRedirects,
            validateStatus: axiosCfg.validateStatus,
            ...(axiosCfg.signal ? { signal: axiosCfg.signal } : {}),
            ...(axiosCfg.httpAgent ? { httpAgent: axiosCfg.httpAgent } : {}),
            ...(axiosCfg.httpsAgent ? { httpsAgent: axiosCfg.httpsAgent } : {}),
        });
    }
    if (transport && typeof transport.request === 'function') {
        return await transport.request(axiosCfg);
    }
    throw new Error('Invalid httpClient supplied to probeBridge');
}

/** Does the public URL actually reach OUR callback handler (JSON 4xx), not a static site? */
async function probeBridge(baseUrl, options = {}) {
    const activeClient = (options && options.abdmClient) || client;
    const activeCfg = (options && options.abdmConfig) || config;
    const { url } = assertValidProbeTargetUrl(baseUrl, activeCfg);

    const hasInjectedHttpClient = Boolean(options && options.httpClient);
    const blockAll = String(process.env.ABDM_BLOCK_OUTBOUND || '').trim().toLowerCase();
    if (!hasInjectedHttpClient || blockAll === 'all' || blockAll === 'strict') {
        activeClient.assertOutboundAllowed(url, { method: 'POST', operation: 'probeBridge' });
    }

    const resCfg = getResilienceConfig((options && options.resilienceConfig) || {});
    const operationGroup = 'bridge_probe';
    const requestTimeoutMs = resolveOperationTimeoutMs(operationGroup, resCfg);
    const connectTimeoutMs = resCfg.connectTimeoutMs;
    const guard = (options && options.trafficGuard)
        || ((hasInjectedHttpClient || (options && options.resilienceConfig))
            ? new AbdmTrafficGuard({ config: resCfg })
            : defaultBridgeTrafficGuard);
    const budget = (options && options.retryBudget)
        || ((hasInjectedHttpClient || (options && options.resilienceConfig))
            ? new RetryBudget(resCfg.retryBudget)
            : defaultBridgeRetryBudget);
    const transport = (options && options.httpClient) || axios;
    const requestId = uuidv4();
    const signal = (options && options.signal) || null;

    try {
        const retryOut = await executeWithRetry(
            async () => guard.execute(
                () => executeWithTimeouts(
                    (timeoutCtx) => dispatchProbeHttp(transport, url, timeoutCtx, requestTimeoutMs),
                    {
                        connectTimeoutMs,
                        requestTimeoutMs,
                        signal,
                        operationGroup,
                        urlLabel: safeUrlLabel(url),
                    }
                ),
                {
                    operationGroup,
                    targetUrl: url,
                    signal,
                    requestId,
                }
            ),
            {
                operationGroup,
                method: 'POST',
                explicitRetryable: false,
                config: resCfg,
                retryBudget: budget,
                signal,
            }
        );

        const r = retryOut.result;
        const headers = (r && r.headers) || {};
        const isJson = /json/i.test(String(headers['content-type'] || ''));
        const ours = isJson && r.data && typeof r.data === 'object' && 'error' in r.data;
        return {
            reachable: true,
            status: r.status,
            reachesCallbackHandler: Boolean(ours),
            hint: ours ? 'OK: request reached the Node callback handler.'
                : 'This URL answered, but NOT with the callback handler. It is probably the website/static host or a proxy without the API route.',
        };
    } catch (err) {
        if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;
        const normalized = normalizeAbdmError(err, {
            method: 'POST',
            url: safeUrlLabel(url),
            requestId,
            xCmId: (activeCfg && activeCfg.xCmId) || null,
            operationGroup,
        });
        const safeHintMsg = redactSensitiveText(normalized.message || (err && (err.code || err.message)) || 'unknown error');
        const safeCode = normalized.abdmCode || normalized.code || (err && err.code) || 'BRIDGE_PROBE_ERROR';
        const result = {
            reachable: false,
            status: null,
            reachesCallbackHandler: false,
            hint: `Not reachable: ${safeHintMsg}`,
            code: safeCode,
            abdmCode: safeCode,
            category: normalized.category,
            isTimeout: Boolean((err && err.isTimeout) || normalized.isTimeout),
            isPreConnectFailure: Boolean((err && err.isPreConnectFailure) || normalized.isPreConnectFailure),
            isCircuitOpen: Boolean((err && err.isCircuitOpen) || normalized.isCircuitOpen),
            isConcurrencyLimit: Boolean((err && err.isConcurrencyLimit) || normalized.isConcurrencyLimit),
            isQueueTimeout: Boolean((err && err.isQueueTimeout) || normalized.isQueueTimeout),
            isRateLimited: Boolean((err && err.isRateLimited) || normalized.isRateLimited),
            retryAfterMs: (err && err.retryAfterMs !== undefined) ? err.retryAfterMs : (normalized.retryAfterMs ?? null),
            retryAttempts: (err && err.retryAttempts) || 1,
            abdmDiagnostics: normalized.abdmDiagnostics || null,
        };
        if (options && options.throwOnError) {
            normalized.message = safeHintMsg;
            throw normalized;
        }
        return result;
    }
}

async function getDbIndexReadiness() {
    const checkedAt = new Date().toISOString();
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        return { checked: false, ready: false, checkedAt, reason: 'MongoDB not connected in current runtime' };
    }
    try {
        const [userIdx, clinicIdx] = await Promise.all([
            User.collection.indexes().catch(() => []),
            ClinicPatient.collection.indexes().catch(() => []),
        ]);
        const userAnalysis = analyzeCollectionIndexes(userIdx, TARGET_INDEXES.User);
        const clinicAnalysis = analyzeCollectionIndexes(clinicIdx, TARGET_INDEXES.ClinicPatient);
        const userConflicting = userAnalysis.conflicting.map((c) => ({ name: c.name, reason: c.reason || 'Conflicting index' }));
        const clinicConflicting = clinicAnalysis.conflicting.map((c) => ({ name: c.name, reason: c.reason || 'Conflicting index' }));
        const conflictingDetails = [];
        if (userConflicting.length) {
            conflictingDetails.push(`users: ${userConflicting.map((c) => c.name).join(', ')}`);
        }
        if (clinicConflicting.length) {
            conflictingDetails.push(`clinicpatients: ${clinicConflicting.map((c) => c.name).join(', ')}`);
        }
        const ready =
            userAnalysis.missingTargets.length === 0 &&
            userConflicting.length === 0 &&
            clinicAnalysis.missingTargets.length === 0 &&
            clinicConflicting.length === 0;
        return {
            checked: true,
            ready,
            checkedAt,
            user: {
                compliantCount: userAnalysis.compliant.length,
                missingTargets: userAnalysis.missingTargets.map((t) => t.name),
                conflictingCount: userConflicting.length,
                conflictingIndexes: userConflicting,
            },
            clinicPatient: {
                compliantCount: clinicAnalysis.compliant.length,
                missingTargets: clinicAnalysis.missingTargets.map((t) => t.name),
                conflictingCount: clinicConflicting.length,
                conflictingIndexes: clinicConflicting,
            },
            conflictingDetails,
        };
    } catch (err) {
        return { checked: false, ready: false, checkedAt, reason: err.message };
    }
}

async function getOperationalReadiness({ hospitalId = null, hospitalDoc = null } = {}) {
    const abdmRedisStore = require('./abdm.redisStore');
    const base = typeof config.getReadinessReport === 'function' ? config.getReadinessReport() : {};
    const [indexReadiness, redisHealth] = await Promise.all([
        getDbIndexReadiness(),
        abdmRedisStore.verifyRedisConnectivity({ timeoutMs: 1500 }),
    ]);
    const callbackStats = typeof callbacks.getLastCallbackStats === 'function' ? callbacks.getLastCallbackStats() : null;

    let resolvedHospital = hospitalDoc || null;
    let facilityCounts = null;
    let latestInbox = null;
    let monitoring = {
        pendingReviews: 0,
        consentGrants: 0,
        consentWithdrawals: 0,
        scanSharePending: 0,
        scanShareManualReview: 0,
        scanShareProcessed: 0,
        scanShareFailed: 0,
        scanShareRejected: 0,
    };

    if (mongoose.connection && mongoose.connection.readyState === 1) {
        if (!resolvedHospital && hospitalId && mongoose.Types.ObjectId.isValid(String(hospitalId))) {
            resolvedHospital = await Hospital.findById(hospitalId).select('_id name clinicType hospitalCode clinicCode isActive abdm').lean().catch(() => null);
        }
        const effectiveHospitalId = resolvedHospital ? resolvedHospital._id : hospitalId;
        const reviewFilter = effectiveHospitalId ? { hospitalId: effectiveHospitalId, reviewStatus: 'PENDING_REVIEW' } : { reviewStatus: 'PENDING_REVIEW' };
        const consentBase = effectiveHospitalId ? { hospitalId: effectiveHospitalId } : {};
        const queueBase = effectiveHospitalId ? { hospitalId: effectiveHospitalId } : {};

        let hipFilter = {};
        if (effectiveHospitalId) {
            if (resolvedHospital?.abdm?.hipId) hipFilter = { hipId: resolvedHospital.abdm.hipId };
            else hipFilter = { _id: null };
        }

        const [inboxDoc, pendingReviews, consentGrants, consentWithdrawals, sPending, sManual, sProcessed, sFailed, sRejected, allFacilities] = await Promise.all([
            AbdmInbox.findOne(hipFilter).sort({ createdAt: -1 }).select('path hipId status receivedAt lastError createdAt').lean().catch(() => null),
            AbdmReviewAudit.countDocuments(reviewFilter).catch(() => 0),
            AbdmConsentAgreement.countDocuments({ ...consentBase, status: 'GRANTED' }).catch(() => 0),
            AbdmConsentAgreement.countDocuments({ ...consentBase, status: 'WITHDRAWN' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'PENDING' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'MANUAL_REVIEW' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'PROCESSED' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'FAILED' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'REJECTED' }).catch(() => 0),
            !resolvedHospital
                ? Hospital.find({ isActive: { $ne: false } }).select('clinicType abdm.enabled abdm.hipId abdm.registrationStatus').lean().catch(() => [])
                : Promise.resolve(null),
        ]);
        if (Array.isArray(allFacilities)) {
            facilityCounts = allFacilities.reduce((acc, f) => {
                acc.total += 1;
                if (resolveEffectiveRegistrationStatus(f.abdm) === 'REGISTERED' && f.abdm?.hipId && f.abdm?.enabled) {
                    acc.registered += 1;
                }
                return acc;
            }, { total: 0, registered: 0 });
        }
        latestInbox = inboxDoc ? {
            path: inboxDoc.path,
            hipId: inboxDoc.hipId || null,
            status: inboxDoc.status,
            at: inboxDoc.receivedAt || inboxDoc.createdAt,
            lastError: inboxDoc.lastError || null,
        } : null;
        monitoring = {
            pendingReviews,
            consentGrants,
            consentWithdrawals,
            scanSharePending: sPending,
            scanShareManualReview: sManual,
            scanShareProcessed: sProcessed,
            scanShareFailed: sFailed,
            scanShareRejected: sRejected,
        };
    }

    const m3Config = require('./m3/m3.config');
    const m3Readiness = typeof m3Config.getM3ReadinessReport === 'function'
        ? m3Config.getM3ReadinessReport({ hospital: resolvedHospital })
        : null;

    const { checks, checksList } = buildOperationalChecks({
        base,
        indexReadiness,
        redisHealth,
        hospitalDoc: resolvedHospital,
        m3Readiness,
        facilityCounts,
    });

    const overallHealth = (base.blockers && base.blockers.length > 0)
        ? 'BLOCKED'
        : (base.readyForLiveTraffic && indexReadiness.ready === true && (!resolvedHospital || checks.hipRegistration.ready))
            ? 'READY'
            : 'CONFIGURATION_PENDING';

    return {
        ...base,
        healthStatus: overallHealth,
        databaseIndexes: indexReadiness,
        redisReadiness: {
            configured: Boolean(redisHealth?.configured || base.redisUrlConfigured || base.sharedRateLimitStoreConfigured),
            connected: Boolean(redisHealth?.connected),
            status: redisHealth?.status || (base.sharedRateLimitStoreConfigured ? 'CUSTOM_STORE' : 'NOT_CONFIGURED'),
            latencyMs: redisHealth?.latencyMs ?? null,
            checkedAt: redisHealth?.checkedAt || null,
            target: redisHealth?.target || null,
            reason: redisHealth?.reason || null,
            fallbackActive: Boolean(redisHealth?.fallbackActive),
            lastFallbackAt: redisHealth?.lastFallbackAt || null,
            lastFallbackError: redisHealth?.lastFallbackError || null,
            multiInstanceMode: Boolean(base.multiInstanceMode),
            sharedStoreActive: Boolean((redisHealth?.configured && redisHealth?.connected) || (!redisHealth?.configured && base.sharedRateLimitStoreConfigured)),
        },
        callbacks: {
            inMemoryStats: callbackStats,
            lastInboxCallback: latestInbox,
        },
        monitoring,
        checks,
        checksList,
        facilityContext: resolvedHospital ? {
            hospitalId: String(resolvedHospital._id),
            name: resolvedHospital.name,
            facilityType: resolvedHospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
            hipId: resolvedHospital.abdm?.hipId || null,
            hiuId: resolvedHospital.abdm?.hiuId || null,
            abdmEnabled: Boolean(resolvedHospital.abdm?.enabled),
            registrationStatus: resolveEffectiveRegistrationStatus(resolvedHospital.abdm),
        } : null,
        m3: m3Readiness,
    };
}

async function listBridgeFacilities({ search = '', clinicType = 'all', registrationStatus = 'all', includeInactive = false, limit = 100 } = {}) {
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        throw httpError(503, 'Database unavailable while loading facilities');
    }
    const boundedLimit = Math.max(1, Math.min(250, Number(limit) || 100));
    const filter = {};
    if (!includeInactive) {
        filter.isActive = { $ne: false };
    }
    const normalizedType = String(clinicType || 'all').toLowerCase().trim();
    if (normalizedType === 'clinic') {
        filter.clinicType = 'clinic';
    } else if (normalizedType === 'hospital') {
        filter.$or = [{ clinicType: 'hospital' }, { clinicType: { $exists: false } }, { clinicType: null }, { clinicType: '' }];
    }

    const q = String(search || '').trim();
    if (q) {
        const rx = new RegExp(escapeRegex(q), 'i');
        const searchOr = [
            { name: rx },
            { hospitalCode: rx },
            { clinicCode: rx },
            { 'abdm.hipId': rx },
            { 'abdm.hiuId': rx },
        ];
        if (mongoose.Types.ObjectId.isValid(q)) {
            searchOr.push({ _id: q });
        }
        if (filter.$or) {
            filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
            delete filter.$or;
        } else {
            filter.$or = searchOr;
        }
    }

    const docs = await Hospital.find(filter)
        .select('_id name clinicType hospitalCode clinicCode isActive isDemoEnabled abdm createdAt updatedAt')
        .sort({ name: 1 })
        .lean();

    const mapped = docs.map((h) => {
        const effStatus = resolveEffectiveRegistrationStatus(h.abdm);
        const fType = h.clinicType === 'clinic' ? 'clinic' : 'hospital';
        return {
            hospitalId: String(h._id),
            _id: String(h._id),
            name: h.name,
            facilityType: fType,
            clinicType: h.clinicType || 'hospital',
            code: h.hospitalCode || h.clinicCode || null,
            isActive: h.isActive !== false,
            isDemoEnabled: Boolean(h.isDemoEnabled),
            abdmEnabled: Boolean(h.abdm && h.abdm.enabled),
            hipId: (h.abdm && h.abdm.hipId) || null,
            hiuId: (h.abdm && h.abdm.hiuId) || null,
            registrationStatus: effStatus,
            environment: (h.abdm && h.abdm.environment) || config.env || 'sandbox',
            lastMappedAt: (h.abdm && h.abdm.lastMappedAt) || null,
            lastMappedByName: (h.abdm && h.abdm.lastMappedByName) || null,
            lastRegisteredAt: (h.abdm && h.abdm.lastRegisteredAt) || null,
            lastVerifiedAt: (h.abdm && h.abdm.lastVerifiedAt) || null,
            lastRegistrationError: (h.abdm && h.abdm.lastRegistrationError) || null,
        };
    });

    const wantedReg = String(registrationStatus || 'all').toUpperCase().trim();
    const filtered = (wantedReg && wantedReg !== 'ALL' && VALID_REGISTRATION_STATUSES.includes(wantedReg))
        ? mapped.filter((f) => f.registrationStatus === wantedReg)
        : mapped;

    const counts = mapped.reduce((acc, f) => {
        acc.total += 1;
        if (f.facilityType === 'clinic') acc.clinics += 1;
        else acc.hospitals += 1;
        if (f.registrationStatus === 'REGISTERED') acc.registered += 1;
        else if (f.registrationStatus === 'PENDING') acc.pending += 1;
        else if (f.registrationStatus === 'FAILED') acc.failed += 1;
        else if (f.registrationStatus === 'VERIFICATION_REQUIRED') acc.verificationRequired += 1;
        else acc.notRegistered += 1;
        return acc;
    }, { total: 0, hospitals: 0, clinics: 0, registered: 0, pending: 0, failed: 0, verificationRequired: 0, notRegistered: 0 });

    return {
        success: true,
        environment: config.env || 'sandbox',
        total: filtered.length,
        counts,
        facilities: filtered.slice(0, boundedLimit),
    };
}

async function getBridgeConfig({ hospitalId = null } = {}) {
    const stored = await AbdmBridge.findOne({ clientId: config.clientId }).lean().catch(() => null);
    let live = null;
    let liveError = null;
    if (client.isConfigured()) {
        try { live = (await client.getBridgeServices()).data; } catch (e) { liveError = e.message; }
    }
    const readiness = await getOperationalReadiness({ hospitalId });
    return {
        success: true,
        isConfigured: client.isConfigured(),
        environment: config.env,
        clientId: maskId(config.clientId),
        configuredBridgeUrl: config.bridgeUrl || null,
        readiness,
        lastRegistered: stored ? { at: stored.lastRegisteredAt, status: stored.lastStatus, message: stored.lastMessage } : null,
        live, liveError,
        note: 'ABDM can take 5-15 minutes to start using a new bridge URL.',
    };
}

async function getPlatformReadiness({ hospitalId = null } = {}) {
    let hospitalDoc = null;
    if (hospitalId) {
        if (!mongoose.Types.ObjectId.isValid(String(hospitalId))) {
            throw httpError(400, 'Invalid facility ID');
        }
        hospitalDoc = await Hospital.findById(hospitalId).select('_id name clinicType hospitalCode clinicCode isActive abdm').lean();
        if (!hospitalDoc) throw httpError(404, 'Facility not found');
    }
    const readiness = await getOperationalReadiness({ hospitalId: hospitalDoc ? hospitalDoc._id : null, hospitalDoc });
    return {
        success: true,
        facility: hospitalDoc ? await getHospitalStatus(hospitalDoc._id, { existingReadiness: readiness, hospitalDoc }) : null,
        readiness,
    };
}

async function registerBridgeUrl({ userId = null, skipProbe = false } = {}) {
    client.assertConfigured();
    const url = validateBridgeUrl(config.bridgeUrl);

    const probe = await probeBridge(url);
    if (!skipProbe && !probe.reachesCallbackHandler) {
        throw httpError(409, `Refusing to register: ${probe.hint} (pass skipProbe=true only if this server cannot reach its own public URL)`);
    }

    let status = 'ACCEPTED';
    let message = 'Accepted by ABDM. It can take 5-15 minutes to apply.';
    let gateway = null;
    try {
        gateway = await client.patchBridgeUrl(url);
    } catch (err) {
        if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;
        status = 'FAILED';
        message = err.message;
    }

    try {
        await AbdmBridge.findOneAndUpdate(
            { clientId: config.clientId },
            { $set: { bridgeUrl: url, lastRegisteredAt: new Date(), lastStatus: status, lastMessage: message, updatedBy: userId } },
            { upsert: true }
        );
    } catch (err) {
        console.error('[ABDM] could not persist bridge state:', err.message);
    }

    if (status === 'FAILED') throw httpError(502, message);
    return { success: true, bridgeUrl: url, probe, gatewayStatus: gateway && gateway.status, message };
}

async function verifyServices() {
    client.assertConfigured();
    const res = await client.getBridgeServices();
    return { success: true, services: res.data };
}

const inFlightFacilityRegistrations = new Set();

function resolveEnrichedGatewayErrorMessage(err, fallbackMsg = 'ABDM Gateway rejected HIP registration', facilityName = '') {
    const data = err?.responseData || err?.response?.data || null;
    let baseMsg = '';
    let detailStr = '';
    if (Array.isArray(data) && data[0]?.error?.message) {
        baseMsg = String(data[0].error.message);
    } else if (data && typeof data === 'object') {
        baseMsg = String(data.error?.message || data.message || '');
        if (Array.isArray(data.details) && data.details.length > 0) {
            detailStr = data.details
                .map((d) => [d?.attribute?.key, d?.message].filter(Boolean).join(': '))
                .filter(Boolean)
                .join('; ');
        }
    }
    if (!baseMsg) {
        baseMsg = String(err?.message || fallbackMsg);
    }
    if (detailStr && !baseMsg.includes(detailStr)) {
        baseMsg = `${baseMsg} (${detailStr})`;
    }
    if (/please make a valid request/i.test(baseMsg) && !/HFR/i.test(baseMsg)) {
        const facHint = facilityName ? ` for "${facilityName}"` : '';
        const bridgeHint = config.clientId ? ` (Bridge ID: ${config.clientId})` : '';
        baseMsg = `${baseMsg} — Legacy /devservice/v1/bridges/addUpdateServices rejected/unavailable${facHint}. Link the official HFR Facility/HIP ID under Bridge${bridgeHint} in the ABDM HFR/Facility portal or verify via Gateway services (PATCH /gateway/v3/bridge/url & GET /gateway/v3/bridge-services).`;
    }
    return redactSensitiveText(baseMsg).slice(0, 500);
}

async function saveHospitalHipMapping(
    hospitalId,
    { hipId, hiuId = undefined, expectedFacilityType = null, confirmReplace = false } = {},
    userId = null,
    actorMeta = {}
) {
    if (!mongoose.Types.ObjectId.isValid(String(hospitalId || ''))) {
        throw httpError(400, 'Invalid facility ID');
    }

    const id = String(hipId || '').trim();
    if (!id) {
        throw httpError(400, 'Official ABDM HIP ID is required');
    }
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) {
        throw httpError(400, 'hipId must be 3-64 chars: letters, digits, _ or -');
    }

    const hasHiuField = hiuId !== undefined;
    const trimmedHiu = hasHiuField && hiuId !== null ? String(hiuId).trim() : '';
    const cleanHiuId = trimmedHiu ? trimmedHiu : null;
    if (cleanHiuId && !/^[A-Za-z0-9_-]{3,64}$/.test(cleanHiuId)) {
        throw httpError(400, 'hiuId must be 3-64 chars: letters, digits, _ or -');
    }

    const hospital = await Hospital.findById(hospitalId).select('_id name clinicType hospitalCode clinicCode isActive abdm');
    if (!hospital) throw httpError(404, 'Facility not found');
    if (hospital.isActive === false) {
        throw httpError(400, 'Inactive facilities cannot be mapped to ABDM');
    }

    const actualType = hospital.clinicType === 'clinic' ? 'clinic' : 'hospital';
    if (expectedFacilityType && String(expectedFacilityType).toLowerCase().trim() !== actualType) {
        throw httpError(409, `Selected facility type mismatch: expected ${expectedFacilityType}, found ${actualType}`);
    }

    const hipRegex = new RegExp(`^${escapeRegex(id)}$`, 'i');
    const clash = await Hospital.findOne({ 'abdm.hipId': hipRegex, _id: { $ne: hospital._id } })
        .select('_id name clinicType abdm.hipId')
        .lean();
    if (clash) {
        throw httpError(409, `HIP ID "${id}" is already assigned to another facility (${clash.name})`);
    }

    if (cleanHiuId) {
        const hiuRegex = new RegExp(`^${escapeRegex(cleanHiuId)}$`, 'i');
        const hiuClash = await Hospital.findOne({ 'abdm.hiuId': hiuRegex, _id: { $ne: hospital._id } })
            .select('_id name')
            .lean();
        if (hiuClash) {
            throw httpError(409, `HIU ID "${cleanHiuId}" is already assigned to another facility (${hiuClash.name})`);
        }
    }

    const previousHipId = hospital.abdm?.hipId ? String(hospital.abdm.hipId).trim() : null;
    const previousHiuId = hospital.abdm?.hiuId ? String(hospital.abdm.hiuId).trim() : null;
    const previousStatus = resolveEffectiveRegistrationStatus(hospital.abdm);
    const hipChanged = !previousHipId || previousHipId.toLowerCase() !== id.toLowerCase();
    const hiuChanged = hasHiuField && ((previousHiuId || null) !== cleanHiuId);

    if (previousHipId && previousHipId.toLowerCase() !== id.toLowerCase() && confirmReplace !== true) {
        throw httpError(409, `Facility "${hospital.name}" already has HIP ID ${previousHipId}. Confirm replacement before updating.`);
    }

    const now = new Date();
    const envName = config.env || 'sandbox';
    // Saving a mapping locally MUST NEVER automatically mark Gateway registration succeeded.
    const nextStatus = hipChanged
        ? 'NOT_REGISTERED'
        : (previousStatus === 'REGISTERED' ? (hiuChanged ? 'VERIFICATION_REQUIRED' : 'REGISTERED') : 'NOT_REGISTERED');
    const nextEnabled = nextStatus === 'REGISTERED' && Boolean(hospital.abdm?.enabled);
    const nextHiu = hasHiuField ? cleanHiuId : previousHiuId;

    hospital.set('abdm.hipId', id);
    if (hasHiuField) {
        hospital.set('abdm.hiuId', cleanHiuId);
    }
    hospital.set('abdm.enabled', nextEnabled);
    hospital.set('abdm.registrationStatus', nextStatus);
    hospital.set('abdm.environment', envName);
    hospital.set('abdm.lastMappedAt', now);
    hospital.set('abdm.lastMappedBy', userId || null);
    hospital.set('abdm.lastMappedByName', actorMeta.actorName || null);
    hospital.set('abdm.lastMappedByEmail', actorMeta.actorEmail || null);
    if (hipChanged) {
        hospital.set('abdm.lastVerifiedAt', null);
        hospital.set('abdm.lastRegisteredAt', null);
        hospital.set('abdm.lastRegistrationError', null);
        hospital.set('abdm.lastGatewayStatus', null);
        hospital.set('abdm.lastGatewayResponse', null);
    }

    pushRegistrationHistory(hospital, {
        status: nextStatus,
        hipId: id,
        hiuId: nextHiu,
        facilityName: hospital.name,
        environment: envName,
        action: previousHipId && hipChanged ? 'MAPPING_REPLACED' : 'MAPPING_SAVED',
        message: 'Local HIP/HIU facility mapping saved (ABDM Bridge registration/verification pending)',
        actorId: userId || null,
        actorName: actorMeta.actorName || null,
        actorEmail: actorMeta.actorEmail || null,
        requestedAt: now,
        verifiedAt: null,
        timestamp: now,
    });
    await hospital.save();

    await recordBridgeAudit({
        hospitalId: hospital._id,
        actorUserId: userId,
        actorRole: actorMeta.actorRole || 'superadmin',
        action: 'BRIDGE_HIP_MAPPING_SAVED',
        outcome: 'SUCCESS',
        reason: `Saved local HIP mapping ${id} (${previousStatus} -> ${nextStatus})`,
        metadata: { hipId: id, previousHipId, hiuId: nextHiu, registrationStatus: nextStatus },
    });

    return {
        success: true,
        hospitalId: String(hospital._id),
        facilityName: hospital.name,
        facilityType: actualType,
        hipId: id,
        hiuId: nextHiu,
        enabled: nextEnabled,
        registrationStatus: nextStatus,
        environment: envName,
        lastMappedAt: now,
        lastMappedBy: userId || null,
        lastMappedByName: actorMeta.actorName || null,
        lastMappedByEmail: actorMeta.actorEmail || null,
        message: 'Facility ABDM mapping saved locally. Verify on Gateway or Register/Update HIP on Bridge next.',
    };
}

async function registerHospitalHip(
    hospitalId,
    { hipId, hiuId, name, alias, expectedFacilityType, confirmReplace = false, registerHiu = false } = {},
    userId = null,
    actorMeta = {}
) {
    client.assertConfigured();
    if (!mongoose.Types.ObjectId.isValid(String(hospitalId || ''))) {
        throw httpError(400, 'Invalid facility ID');
    }
    const lockKey = String(hospitalId);
    if (inFlightFacilityRegistrations.has(lockKey)) {
        throw httpError(409, 'A Bridge registration request is already in progress for this facility. Please wait for it to finish.');
    }

    inFlightFacilityRegistrations.add(lockKey);
    try {
        const hospital = await Hospital.findById(hospitalId).select('_id name clinicType hospitalCode clinicCode isActive abdm');
        if (!hospital) throw httpError(404, 'Facility not found');
        if (hospital.isActive === false) {
            throw httpError(400, 'Inactive facilities cannot be registered on ABDM Bridge');
        }

        const rawHipId = (hipId !== undefined && hipId !== null && String(hipId).trim() !== '')
            ? String(hipId).trim()
            : (hospital.abdm?.hipId ? String(hospital.abdm.hipId).trim() : '');
        const id = rawHipId;
        if (!id) {
            throw httpError(400, 'Official ABDM HIP ID is required');
        }
        if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) {
            throw httpError(400, 'hipId must be 3-64 chars: letters, digits, _ or -');
        }

        const hasExplicitHiu = hiuId !== undefined && hiuId !== null && String(hiuId).trim() !== '';
        const cleanHiuId = hasExplicitHiu ? String(hiuId).trim() : null;
        if (cleanHiuId && !/^[A-Za-z0-9_-]{3,64}$/.test(cleanHiuId)) {
            throw httpError(400, 'hiuId must be 3-64 chars: letters, digits, _ or -');
        }

        const actualType = hospital.clinicType === 'clinic' ? 'clinic' : 'hospital';
        if (expectedFacilityType && String(expectedFacilityType).toLowerCase().trim() !== actualType) {
            throw httpError(409, `Selected facility type mismatch: expected ${expectedFacilityType}, found ${actualType}`);
        }

        const hipRegex = new RegExp(`^${escapeRegex(id)}$`, 'i');
        const clash = await Hospital.findOne({ 'abdm.hipId': hipRegex, _id: { $ne: hospital._id } })
            .select('_id name clinicType abdm.hipId')
            .lean();
        if (clash) {
            throw httpError(409, `HIP ID "${id}" is already assigned to another facility (${clash.name})`);
        }

        const effectiveHiuId = hasExplicitHiu ? cleanHiuId : (hospital.abdm?.hiuId || null);
        if (cleanHiuId) {
            const hiuRegex = new RegExp(`^${escapeRegex(cleanHiuId)}$`, 'i');
            const hiuClash = await Hospital.findOne({ 'abdm.hiuId': hiuRegex, _id: { $ne: hospital._id } })
                .select('_id name')
                .lean();
            if (hiuClash) {
                throw httpError(409, `HIU ID "${cleanHiuId}" is already assigned to another facility (${hiuClash.name})`);
            }
        }

        const previousHipId = hospital.abdm?.hipId ? String(hospital.abdm.hipId).trim() : null;
        if (previousHipId && previousHipId.toLowerCase() !== id.toLowerCase() && confirmReplace !== true) {
            throw httpError(409, `Facility "${hospital.name}" already has HIP ID ${previousHipId}. Confirm replacement before updating.`);
        }

        const requestedAt = new Date();
        const envName = config.env || 'sandbox';
        const previousStatus = resolveEffectiveRegistrationStatus(hospital.abdm);
        const previousEnabled = Boolean(hospital.abdm?.enabled);
        const previousVerifiedAt = hospital.abdm?.lastVerifiedAt || null;
        const wasPreviouslyVerifiedSameHip = Boolean(
            previousHipId &&
            previousHipId.toLowerCase() === id.toLowerCase() &&
            previousStatus === 'REGISTERED' &&
            previousEnabled === true
        );
        const cleanName = String(name || hospital.name || '').trim();
        const rawAliasList = Array.isArray(alias)
            ? alias.map((a) => String(a || '').trim()).filter(Boolean)
            : (typeof alias === 'string' && alias.trim() ? [alias.trim()] : []);
        const finalAlias = rawAliasList.length ? rawAliasList : [cleanName];

        // Preserve existing verified state for same HIP until Gateway confirms otherwise; only stage PENDING for new/unverified mappings
        hospital.set('abdm.hipId', id);
        if (hasExplicitHiu) {
            hospital.set('abdm.hiuId', cleanHiuId);
        }
        if (!wasPreviouslyVerifiedSameHip) {
            hospital.set('abdm.enabled', false);
            hospital.set('abdm.registrationStatus', 'PENDING');
        }
        hospital.set('abdm.environment', envName);
        if (!hospital.abdm?.lastMappedAt || previousHipId?.toLowerCase() !== id.toLowerCase()) {
            hospital.set('abdm.lastMappedAt', requestedAt);
            hospital.set('abdm.lastMappedBy', userId || null);
            hospital.set('abdm.lastMappedByName', actorMeta.actorName || null);
            hospital.set('abdm.lastMappedByEmail', actorMeta.actorEmail || null);
        }
        if (!wasPreviouslyVerifiedSameHip) {
            hospital.set('abdm.lastRegistrationError', null);
        }
        pushRegistrationHistory(hospital, {
            status: wasPreviouslyVerifiedSameHip ? previousStatus : 'PENDING',
            hipId: id,
            hiuId: effectiveHiuId,
            facilityName: hospital.name,
            environment: envName,
            action: previousHipId && previousHipId.toLowerCase() !== id.toLowerCase() ? 'UPDATE_ATTEMPT' : 'REGISTER_ATTEMPT',
            message: 'Submitting facility HIP registration to ABDM Gateway Bridge',
            actorId: userId || null,
            actorName: actorMeta.actorName || null,
            actorEmail: actorMeta.actorEmail || null,
            requestedAt,
            verifiedAt: wasPreviouslyVerifiedSameHip ? previousVerifiedAt : null,
            timestamp: requestedAt,
        });
        await hospital.save();

        const servicesPayload = [{
            id,
            name: cleanName,
            type: 'HIP',
            active: true,
            alias: finalAlias,
        }];
        if (registerHiu === true && effectiveHiuId) {
            servicesPayload.push({
                id: effectiveHiuId,
                name: cleanName,
                type: 'HIU',
                active: true,
                alias: finalAlias,
            });
        }

        let svc;
        let legacyDevserviceError = null;
        let verifiedViaBridgeServices = false;
        try {
            // Sandbox: PUT /devservice/v1/bridges/addUpdateServices. Production links via HFR.
            svc = await client.addUpdateServices(servicesPayload);
        } catch (err) {
            const isOutboundBlocked = Boolean(err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'));
            const gatewayStatus = Number(err?.status || err?.response?.status || 502) || 502;
            const errMsg = resolveEnrichedGatewayErrorMessage(err, 'ABDM Gateway rejected HIP registration', cleanName);

            // When legacy devservice returns 503/404/405 in ABDM Sandbox v3, inspect authoritative GET /gateway/v3/bridge-services
            if (!isOutboundBlocked && (gatewayStatus >= 500 || gatewayStatus === 404 || gatewayStatus === 405)) {
                const liveServicesRes = await client.getBridgeServices().catch(() => null);
                const liveServices = extractBridgeServiceList(liveServicesRes?.data);
                const liveMatch = liveServices.find(
                    (s) => s && s.id && String(s.id).trim().toLowerCase() === id.toLowerCase() && s.active !== false
                );
                if (liveMatch) {
                    verifiedViaBridgeServices = true;
                    legacyDevserviceError = `Legacy addUpdateServices returned HTTP ${gatewayStatus}; verified active on ABDM Gateway /bridge-services`;
                    const matchedTypes = extractServiceTypes(liveMatch);
                    svc = {
                        status: liveServicesRes?.status || 200,
                        services: liveServices,
                        data: {
                            verifiedViaBridgeServices: true,
                            legacyDevserviceStatus: gatewayStatus,
                            bridge: liveServicesRes?.data?.bridge || null,
                            matchedService: {
                                id: liveMatch.id,
                                name: liveMatch.name,
                                type: liveMatch.type || matchedTypes[0] || 'HIP',
                                types: matchedTypes,
                                active: liveMatch.active,
                            },
                        },
                    };
                }
            }

            if (!svc) {
                const rawErrData = err?.responseData || err?.response?.data || { message: errMsg };
                const gatewaySummary = sanitizeGatewaySummary(rawErrData, gatewayStatus);

                // Preserve entered mapping; ALSO never destroy an existing verified same-HIP registration
                hospital.set('abdm.hipId', id);
                if (hasExplicitHiu) {
                    hospital.set('abdm.hiuId', cleanHiuId);
                }
                if (wasPreviouslyVerifiedSameHip) {
                    hospital.set('abdm.enabled', true);
                    hospital.set('abdm.registrationStatus', 'REGISTERED');
                    if (previousVerifiedAt) hospital.set('abdm.lastVerifiedAt', previousVerifiedAt);
                } else {
                    hospital.set('abdm.enabled', false);
                    hospital.set('abdm.registrationStatus', 'FAILED');
                }
                hospital.set('abdm.environment', envName);
                hospital.set('abdm.lastGatewayStatus', gatewayStatus);
                hospital.set('abdm.lastRegistrationError', errMsg);
                hospital.set('abdm.lastGatewayResponse', gatewaySummary);
                pushRegistrationHistory(hospital, {
                    status: wasPreviouslyVerifiedSameHip ? 'REGISTERED' : 'FAILED',
                    hipId: id,
                    hiuId: effectiveHiuId,
                    facilityName: hospital.name,
                    environment: envName,
                    action: 'REGISTER_FAILED',
                    gatewayStatus,
                    gatewayResponse: gatewaySummary,
                    message: wasPreviouslyVerifiedSameHip
                        ? 'ABDM Bridge update call failed; previously verified active HIP mapping preserved'
                        : 'ABDM Bridge call failed; entered facility mapping preserved',
                    error: errMsg,
                    actorId: userId || null,
                    actorName: actorMeta.actorName || null,
                    actorEmail: actorMeta.actorEmail || null,
                    requestedAt,
                    verifiedAt: wasPreviouslyVerifiedSameHip ? previousVerifiedAt : null,
                });
                await hospital.save();
                await recordBridgeAudit({
                    hospitalId: hospital._id,
                    actorUserId: userId,
                    actorRole: actorMeta.actorRole || 'superadmin',
                    action: 'BRIDGE_HIP_REGISTER_FAILED',
                    outcome: 'FAILURE',
                    reason: errMsg,
                    metadata: {
                        attemptedHipId: id,
                        previousHipId,
                        previousStatus,
                        gatewayStatus,
                        mappingPreserved: true,
                        verifiedStatePreserved: wasPreviouslyVerifiedSameHip,
                    },
                });
                const propagateStatus = isOutboundBlocked
                    ? (err.status || 503)
                    : (gatewayStatus >= 400 && gatewayStatus < 500 ? gatewayStatus : 502);
                const thrownErr = httpError(propagateStatus, errMsg);
                thrownErr.gatewayStatus = gatewayStatus;
                thrownErr.gatewayResponse = gatewaySummary;
                thrownErr.abdmCode = err?.abdmCode || null;
                thrownErr.abdmDetails = err?.abdmDetails || null;
                thrownErr.abdmDiagnostics = err?.abdmDiagnostics || null;
                thrownErr.isCircuitOpen = Boolean(err?.isCircuitOpen);
                thrownErr.isConcurrencyLimit = Boolean(err?.isConcurrencyLimit);
                thrownErr.isQueueTimeout = Boolean(err?.isQueueTimeout);
                thrownErr.isRateLimited = Boolean(err?.isRateLimited);
                thrownErr.isTimeout = Boolean(err?.isTimeout);
                thrownErr.retryAfterMs = err?.retryAfterMs ?? null;
                thrownErr.hipId = id;
                thrownErr.hiuId = effectiveHiuId;
                thrownErr.mappingPreserved = true;
                thrownErr.verifiedStatePreserved = wasPreviouslyVerifiedSameHip;
                throw thrownErr;
            }
        }

        const svcStatus = Number(svc && svc.status);
        if (!svc || ![200, 201, 202, 204].includes(svcStatus)) {
            throw httpError(502, `Unexpected HTTP ${svcStatus || 'unknown'} response from ABDM Bridge service endpoint`);
        }

        const verifiedAt = new Date();
        const nextStatus = envName === 'production' && !verifiedViaBridgeServices
            ? 'VERIFICATION_REQUIRED'
            : (svcStatus === 202 ? 'PENDING' : 'REGISTERED');
        const isNowActive = nextStatus === 'REGISTERED';
        const gatewaySummary = verifiedViaBridgeServices
            ? svc.data
            : sanitizeGatewaySummary(svc.data ? svc.data : { services: svc.services }, svcStatus);
        const syncedTypes = svc?.data?.matchedService?.types || [];
        if (!hasExplicitHiu && !hospital.abdm?.hiuId && syncedTypes.includes('HIU')) {
            hospital.set('abdm.hiuId', id);
        }

        hospital.set('abdm.enabled', isNowActive);
        hospital.set('abdm.hipId', id);
        if (hasExplicitHiu) {
            hospital.set('abdm.hiuId', cleanHiuId);
        }
        hospital.set('abdm.registrationStatus', nextStatus);
        hospital.set('abdm.environment', envName);
        hospital.set('abdm.lastRegisteredAt', requestedAt);
        hospital.set('abdm.lastRegistrationError', null);
        hospital.set('abdm.lastGatewayStatus', svcStatus);
        hospital.set('abdm.lastGatewayResponse', gatewaySummary);
        if (isNowActive) {
            hospital.set('abdm.lastVerifiedAt', verifiedAt);
        }
        pushRegistrationHistory(hospital, {
            status: nextStatus,
            hipId: id,
            hiuId: hospital.abdm?.hiuId || null,
            facilityName: hospital.name,
            environment: envName,
            action: verifiedViaBridgeServices
                ? 'VERIFY_SERVICES_FALLBACK'
                : (previousHipId && previousHipId.toLowerCase() !== id.toLowerCase() ? 'HIP_REPLACED' : 'HIP_REGISTERED'),
            gatewayStatus: svcStatus,
            gatewayResponse: gatewaySummary,
            message: verifiedViaBridgeServices
                ? `Verified active on ABDM Gateway bridge-services (${syncedTypes.join('/') || 'HIP'}); ${legacyDevserviceError}`
                : (envName === 'production'
                    ? 'Submitted — verify HFR bridge service linkage before enabling live traffic'
                    : (isNowActive ? 'Registered with ABDM Bridge Gateway' : 'Accepted by ABDM Bridge Gateway (pending service verification)')),
            actorId: userId || null,
            actorName: actorMeta.actorName || null,
            actorEmail: actorMeta.actorEmail || null,
            requestedAt,
            verifiedAt: isNowActive ? verifiedAt : null,
            timestamp: verifiedAt,
        });
        await hospital.save();

        await recordBridgeAudit({
            hospitalId: hospital._id,
            actorUserId: userId,
            actorRole: actorMeta.actorRole || 'superadmin',
            action: 'BRIDGE_HIP_REGISTER',
            outcome: 'SUCCESS',
            reason: `HIP ${id} transition: ${previousStatus} -> ${nextStatus}${verifiedViaBridgeServices ? ' (verified via bridge-services)' : ''}`,
            metadata: {
                hipId: id,
                previousHipId,
                registrationStatus: nextStatus,
                gatewayStatus: svcStatus,
                verifiedViaBridgeServices,
            },
        });

        return {
            success: true,
            hospitalId: String(hospital._id),
            facilityName: hospital.name,
            facilityType: actualType,
            hipId: id,
            hiuId: hospital.abdm?.hiuId || null,
            enabled: isNowActive,
            registrationStatus: nextStatus,
            environment: envName,
            gatewayStatus: svcStatus,
            gatewayResponse: gatewaySummary,
            verifiedViaBridgeServices,
            legacyDevserviceError,
            lastRegisteredAt: requestedAt,
            lastVerifiedAt: isNowActive ? verifiedAt : (hospital.abdm?.lastVerifiedAt || null),
            registeredBy: userId,
            registeredByName: actorMeta.actorName || null,
        };
    } finally {
        inFlightFacilityRegistrations.delete(lockKey);
    }
}

async function verifyHospitalHip(hospitalId, userId = null, actorMeta = {}) {
    client.assertConfigured();
    if (!mongoose.Types.ObjectId.isValid(String(hospitalId || ''))) {
        throw httpError(400, 'Invalid facility ID');
    }
    const hospital = await Hospital.findById(hospitalId).select('_id name clinicType isActive abdm');
    if (!hospital) throw httpError(404, 'Facility not found');
    const hipId = hospital.abdm?.hipId ? String(hospital.abdm.hipId).trim() : null;
    if (!hipId) {
        throw httpError(400, 'No HIP ID is assigned to this facility yet');
    }

    const requestedAt = new Date();
    const envName = config.env || 'sandbox';
    let res;
    try {
        res = await client.getBridgeServices();
    } catch (err) {
        const errMsg = resolveEnrichedGatewayErrorMessage(err, 'Failed to verify services on ABDM Gateway', hospital.name);
        const gatewayStatus = Number(err?.status || err?.response?.status || 502) || 502;
        const gatewaySummary = sanitizeGatewaySummary(err?.responseData || err?.response?.data || { error: errMsg }, gatewayStatus);
        hospital.set('abdm.lastRegistrationError', errMsg);
        hospital.set('abdm.lastGatewayStatus', gatewayStatus);
        hospital.set('abdm.lastGatewayResponse', gatewaySummary);
        pushRegistrationHistory(hospital, {
            status: 'FAILED',
            hipId,
            hiuId: hospital.abdm?.hiuId || null,
            facilityName: hospital.name,
            environment: envName,
            action: 'VERIFY_FAILED',
            gatewayStatus,
            gatewayResponse: gatewaySummary,
            error: errMsg,
            actorId: userId || null,
            actorName: actorMeta.actorName || null,
            actorEmail: actorMeta.actorEmail || null,
            requestedAt,
            verifiedAt: null,
        });
        await hospital.save();
        await recordBridgeAudit({
            hospitalId: hospital._id,
            actorUserId: userId,
            actorRole: actorMeta.actorRole || 'superadmin',
            action: 'BRIDGE_HIP_VERIFY',
            outcome: 'FAILURE',
            reason: errMsg,
            metadata: { hipId, gatewayStatus },
        });
        const propagateStatus = (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'))
            ? (err.status || 503)
            : (gatewayStatus >= 400 && gatewayStatus < 500 ? gatewayStatus : 502);
        const thrownErr = httpError(propagateStatus, errMsg);
        thrownErr.gatewayStatus = gatewayStatus;
        thrownErr.gatewayResponse = gatewaySummary;
        thrownErr.abdmCode = err?.abdmCode || null;
        thrownErr.abdmDetails = err?.abdmDetails || null;
        thrownErr.abdmDiagnostics = err?.abdmDiagnostics || null;
        thrownErr.isCircuitOpen = Boolean(err?.isCircuitOpen);
        thrownErr.isConcurrencyLimit = Boolean(err?.isConcurrencyLimit);
        thrownErr.isQueueTimeout = Boolean(err?.isQueueTimeout);
        thrownErr.isRateLimited = Boolean(err?.isRateLimited);
        thrownErr.isTimeout = Boolean(err?.isTimeout);
        thrownErr.retryAfterMs = err?.retryAfterMs ?? null;
        throw thrownErr;
    }

    const verifiedAt = new Date();
    const services = extractBridgeServiceList(res?.data);
    const match = services.find((s) => s && s.id && String(s.id).trim().toLowerCase() === hipId.toLowerCase());
    const matchedTypes = extractServiceTypes(match);
    const verifiedActive = Boolean(match && match.active !== false);
    const nextStatus = verifiedActive ? 'REGISTERED' : 'VERIFICATION_REQUIRED';
    const message = verifiedActive
        ? `Verified active on ABDM Bridge services (${match.name || hipId}${matchedTypes.length ? ` — ${matchedTypes.join('/')}` : ''})`
        : (match ? 'Found on ABDM Bridge but marked inactive' : `HIP ID ${hipId} not yet listed under ABDM Bridge registered services`);

    const gatewaySummary = {
        status: res?.status || 200,
        bridgeUrl: res?.data?.bridge?.url || null,
        bridgeActive: res?.data?.bridge?.active ?? null,
        matchedService: match ? {
            id: match.id,
            name: match.name,
            type: match.type || matchedTypes[0] || null,
            types: matchedTypes,
            active: match.active,
        } : null,
        totalBridgeServices: services.length,
    };

    if (verifiedActive && matchedTypes.includes('HIU') && !hospital.abdm?.hiuId) {
        hospital.set('abdm.hiuId', hipId);
    }
    hospital.set('abdm.registrationStatus', nextStatus);
    hospital.set('abdm.enabled', verifiedActive);
    hospital.set('abdm.environment', envName);
    hospital.set('abdm.lastVerifiedAt', verifiedAt);
    hospital.set('abdm.lastRegistrationError', verifiedActive ? null : message);
    hospital.set('abdm.lastGatewayStatus', res?.status || 200);
    hospital.set('abdm.lastGatewayResponse', gatewaySummary);
    pushRegistrationHistory(hospital, {
        status: nextStatus,
        hipId,
        hiuId: hospital.abdm?.hiuId || null,
        facilityName: hospital.name,
        environment: envName,
        action: 'VERIFY_SERVICES',
        gatewayStatus: res?.status || 200,
        gatewayResponse: gatewaySummary,
        message,
        error: verifiedActive ? null : message,
        actorId: userId || null,
        actorName: actorMeta.actorName || null,
        actorEmail: actorMeta.actorEmail || null,
        requestedAt,
        verifiedAt,
        timestamp: verifiedAt,
    });
    await hospital.save();

    await recordBridgeAudit({
        hospitalId: hospital._id,
        actorUserId: userId,
        actorRole: actorMeta.actorRole || 'superadmin',
        action: 'BRIDGE_HIP_VERIFY',
        outcome: verifiedActive ? 'SUCCESS' : 'FAILURE',
        reason: message,
        metadata: { hipId, verifiedActive, nextStatus },
    });

    return {
        success: true,
        hospitalId: String(hospital._id),
        facilityName: hospital.name,
        hipId,
        hiuId: hospital.abdm?.hiuId || null,
        verified: verifiedActive,
        registrationStatus: nextStatus,
        enabled: verifiedActive,
        lastVerifiedAt: verifiedAt,
        gatewayStatus: res?.status || 200,
        gatewayResponse: gatewaySummary,
        message,
        matchedService: gatewaySummary.matchedService,
    };
}

async function getHospitalStatus(hospitalId, { existingReadiness = null, hospitalDoc = null } = {}) {
    if (!mongoose.Types.ObjectId.isValid(String(hospitalId || ''))) {
        throw httpError(400, 'Invalid facility ID');
    }
    const h = hospitalDoc || await Hospital.findById(hospitalId).select('name clinicType hospitalCode clinicCode isActive abdm').lean();
    if (!h) throw httpError(404, 'Hospital not found');
    const hipId = (h.abdm && h.abdm.hipId) || null;
    const hiuId = (h.abdm && h.abdm.hiuId) || null;
    const enabled = Boolean(h.abdm && h.abdm.enabled);
    const registrationStatus = resolveEffectiveRegistrationStatus(h.abdm);
    const readiness = existingReadiness || await getOperationalReadiness({ hospitalId: h._id, hospitalDoc: h });
    const m3Readiness = readiness.m3 || null;
    const nextRequiredAction = buildNextRequiredAction({ hipId, enabled, registrationStatus, readiness });

    return {
        success: true,
        hospitalId: String(h._id),
        hospital: h.name,
        facilityName: h.name,
        facilityType: h.clinicType === 'clinic' ? 'clinic' : 'hospital',
        clinicType: h.clinicType || 'hospital',
        facilityCode: h.hospitalCode || h.clinicCode || null,
        isActive: h.isActive !== false,
        enabled,
        hipId,
        hiuId,
        registrationStatus,
        environment: (h.abdm && h.abdm.environment) || readiness.env || 'sandbox',
        lastMappedAt: (h.abdm && h.abdm.lastMappedAt) || null,
        lastMappedBy: (h.abdm && h.abdm.lastMappedBy) || null,
        lastMappedByName: (h.abdm && h.abdm.lastMappedByName) || null,
        lastMappedByEmail: (h.abdm && h.abdm.lastMappedByEmail) || null,
        lastRegisteredAt: (h.abdm && h.abdm.lastRegisteredAt) || null,
        lastVerifiedAt: (h.abdm && h.abdm.lastVerifiedAt) || null,
        lastRegistrationError: (h.abdm && h.abdm.lastRegistrationError) || null,
        lastGatewayStatus: (h.abdm && h.abdm.lastGatewayStatus) || null,
        lastGatewayResponse: (h.abdm && h.abdm.lastGatewayResponse) || null,
        registrationHistory: Array.isArray(h.abdm?.registrationHistory)
            ? [...h.abdm.registrationHistory].reverse()
            : [],
        nextRequiredAction,
        scanShareReady: Boolean(enabled && hipId),
        readiness: {
            env: readiness.env,
            entityType: readiness.entityType,
            xCmId: readiness.xCmId,
            healthStatus: readiness.healthStatus,
            configured: readiness.configured,
            configReady: Boolean(readiness.configReady),
            sandboxReady: Boolean(readiness.sandboxReady),
            readyForLiveTraffic: Boolean(readiness.readyForLiveTraffic),
            tokenEncryptionReady: Boolean(readiness.tokenEncryptionReady),
            callbackVerificationReady: Boolean(readiness.callbackVerificationReady),
            bridgeUrlConfigured: Boolean(readiness.bridgeUrlConfigured),
            bridgeUrlValid: Boolean(readiness.bridgeUrlValid),
            httpsBridge: Boolean(readiness.httpsBridge),
            jwksConfigured: Boolean(readiness.jwksConfigured),
            jwksValid: Boolean(readiness.jwksValid),
            outboundGuardBlocked: Boolean(readiness.outboundGuardBlocked),
            outboundGuardMode: readiness.outboundGuardMode,
            allowUnsignedCallbacks: Boolean(readiness.allowUnsignedCallbacks),
            databaseIndexes: readiness.databaseIndexes,
            redisReadiness: readiness.redisReadiness,
            callbacks: readiness.callbacks,
            monitoring: readiness.monitoring,
            pendingExternal: readiness.pendingExternal,
            blockers: readiness.blockers,
            checks: readiness.checks,
            checksList: readiness.checksList,
            m3: m3Readiness ? {
                enabled: Boolean(m3Readiness.enabled),
                runtimeActive: Boolean(m3Readiness.runtimeActive),
                blockers: m3Readiness.blockers || [],
                prerequisiteChecks: m3Readiness.prerequisiteChecks || null,
                remediation: m3Readiness.remediation || [],
                hiuIdConfigured: Boolean(m3Readiness.hiuIdConfigured),
                hiuIdSource: m3Readiness.hiuIdSource,
                fideliusInteropVerified: Boolean(m3Readiness.fideliusInteropVerified),
                dataPushUrlConfigured: Boolean(m3Readiness.dataPushUrlConfigured),
                dataPushUrlValid: Boolean(m3Readiness.dataPushUrlValid),
                dataPushAuthConfigured: Boolean(m3Readiness.dataPushAuthConfigured),
                readyForLiveHiuTraffic: Boolean(m3Readiness.readyForLiveHiuTraffic),
            } : null,
        },
    };
}

function createBridgeService({ httpClient = null, resilienceConfig = null, abdmClient = null, abdmConfig = null } = {}) {
    const instCfg = getResilienceConfig(resilienceConfig || {});
    const instGuard = new AbdmTrafficGuard({ config: instCfg });
    const instBudget = new RetryBudget(instCfg.retryBudget);

    const boundProbeBridge = (baseUrl, extraOpts = {}) => probeBridge(baseUrl, {
        httpClient: extraOpts.httpClient || httpClient,
        resilienceConfig: extraOpts.resilienceConfig || resilienceConfig,
        abdmClient: extraOpts.abdmClient || abdmClient,
        abdmConfig: extraOpts.abdmConfig || abdmConfig,
        trafficGuard: extraOpts.trafficGuard || instGuard,
        retryBudget: extraOpts.retryBudget || instBudget,
        signal: extraOpts.signal || null,
        throwOnError: extraOpts.throwOnError,
    });

    const boundRegisterBridgeUrl = async ({ userId = null, skipProbe = false } = {}) => {
        const activeClient = abdmClient || client;
        const activeCfg = abdmConfig || config;
        activeClient.assertConfigured();
        const url = validateBridgeUrl(activeCfg.bridgeUrl);
        const probe = await boundProbeBridge(url);
        if (!skipProbe && !probe.reachesCallbackHandler) {
            throw httpError(409, `Refusing to register: ${probe.hint} (pass skipProbe=true only if this server cannot reach its own public URL)`);
        }
        let status = 'ACCEPTED';
        let message = 'Accepted by ABDM. It can take 5-15 minutes to apply.';
        let gateway = null;
        try {
            gateway = await activeClient.patchBridgeUrl(url);
        } catch (err) {
            if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;
            status = 'FAILED';
            message = redactSensitiveText(err.message || 'Bridge registration failed');
        }
        try {
            await AbdmBridge.findOneAndUpdate(
                { clientId: activeCfg.clientId },
                { $set: { bridgeUrl: url, lastRegisteredAt: new Date(), lastStatus: status, lastMessage: message, updatedBy: userId } },
                { upsert: true }
            );
        } catch (err) {
            console.error('[ABDM] could not persist bridge state:', redactSensitiveText(err.message || ''));
        }
        if (status === 'FAILED') throw httpError(502, message);
        return { success: true, bridgeUrl: url, probe, gatewayStatus: gateway && gateway.status, message };
    };

    return {
        validateBridgeUrl,
        probeBridge: boundProbeBridge,
        getBridgeConfig,
        getPlatformReadiness,
        getOperationalReadiness,
        getDbIndexReadiness,
        listBridgeFacilities,
        registerBridgeUrl: boundRegisterBridgeUrl,
        verifyServices,
        saveHospitalHipMapping,
        registerHospitalHip,
        verifyHospitalHip,
        getHospitalStatus,
        resolveEffectiveRegistrationStatus,
        resetResilience: () => instGuard.resetAll(),
        getResilienceSnapshot: () => ({
            trafficGuard: instGuard.snapshot(),
            retryBudget: typeof instBudget.snapshot === 'function' ? instBudget.snapshot() : null,
        }),
    };
}

async function collectTenantOperationalCounts(hospitalId, hipId = null) {
    const counts = {
        pendingReviews: 0,
        consentGrants: 0,
        consentWithdrawals: 0,
        scanSharePending: 0,
        scanShareProcessed: 0,
        scanShareFailed: 0,
        m3ConsentRequests: 0,
        m3HealthInfoRequests: 0,
        m3RetrievedRecords: 0,
        lastInboxAt: null,
        lastInboxStatus: null,
    };
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        return counts;
    }
    const scope = hospitalId ? { hospitalId } : {};
    const hipScope = hospitalId
        ? (hipId ? { hipId } : { _id: null })
        : {};

    let M3ConsentReq = null;
    let M3HiReq = null;
    let M3Record = null;
    try { M3ConsentReq = require('../../models/abdmM3ConsentRequest.model'); } catch (_) {}
    try { M3HiReq = require('../../models/abdmM3HealthInfoRequest.model'); } catch (_) {}
    try { M3Record = require('../../models/abdmM3RetrievedRecord.model'); } catch (_) {}

    const [
        pendingReviews,
        consentGrants,
        consentWithdrawals,
        scanSharePending,
        scanShareProcessed,
        scanShareFailed,
        inboxDoc,
        m3ConsentRequests,
        m3HealthInfoRequests,
        m3RetrievedRecords,
    ] = await Promise.all([
        AbdmReviewAudit.countDocuments({ ...scope, reviewStatus: 'PENDING_REVIEW' }).catch(() => 0),
        AbdmConsentAgreement.countDocuments({ ...scope, status: 'GRANTED' }).catch(() => 0),
        AbdmConsentAgreement.countDocuments({ ...scope, status: 'WITHDRAWN' }).catch(() => 0),
        AbdmScanShareQueue.countDocuments({ ...scope, status: 'PENDING' }).catch(() => 0),
        AbdmScanShareQueue.countDocuments({ ...scope, status: 'PROCESSED' }).catch(() => 0),
        AbdmScanShareQueue.countDocuments({ ...scope, status: 'FAILED' }).catch(() => 0),
        AbdmInbox.findOne(hipScope).sort({ createdAt: -1 }).select('status receivedAt createdAt').lean().catch(() => null),
        M3ConsentReq ? M3ConsentReq.countDocuments(scope).catch(() => 0) : Promise.resolve(0),
        M3HiReq ? M3HiReq.countDocuments(scope).catch(() => 0) : Promise.resolve(0),
        M3Record ? M3Record.countDocuments(scope).catch(() => 0) : Promise.resolve(0),
    ]);

    return {
        pendingReviews,
        consentGrants,
        consentWithdrawals,
        scanSharePending,
        scanShareProcessed,
        scanShareFailed,
        m3ConsentRequests,
        m3HealthInfoRequests,
        m3RetrievedRecords,
        lastInboxAt: inboxDoc ? (inboxDoc.receivedAt || inboxDoc.createdAt || null) : null,
        lastInboxStatus: inboxDoc ? (inboxDoc.status || null) : null,
    };
}

function resolveRuntimeMonitoringFlags(abdmCfg = config) {
    let m3Enabled = false;
    try {
        const m3Config = require('./m3/m3.config');
        m3Enabled = Boolean(typeof m3Config.isM3Enabled === 'function' && m3Config.isM3Enabled());
    } catch (_) {}

    let outboundBlocked = false;
    try {
        const blockCheck = typeof abdmCfg.shouldBlockOutboundUrl === 'function'
            ? abdmCfg.shouldBlockOutboundUrl(abdmCfg.gatewayBase || 'https://dev.abdm.gov.in')
            : { blocked: false };
        outboundBlocked = Boolean(blockCheck && blockCheck.blocked);
    } catch (_) {}

    return { m3Enabled, outboundBlocked };
}

async function getPlatformMonitoring({ hospitalId = null, monitor = defaultMonitor } = {}) {
    const activeMonitor = monitor || defaultMonitor;
    const { m3Enabled, outboundBlocked } = resolveRuntimeMonitoringFlags(config);
    const snapshot = activeMonitor.getSnapshot({ m3Enabled, outboundBlocked });

    let facilityScope = null;
    let tenantCounts = null;
    if (hospitalId) {
        if (!mongoose.Types.ObjectId.isValid(String(hospitalId))) {
            throw httpError(400, 'Invalid facility ID');
        }
        if (mongoose.connection && mongoose.connection.readyState === 1) {
            const h = await Hospital.findById(hospitalId)
                .select('_id name clinicType abdm.hipId abdm.hiuId abdm.enabled abdm.registrationStatus')
                .lean();
            if (!h) throw httpError(404, 'Facility not found');
            facilityScope = {
                hospitalId: String(h._id),
                facilityName: h.name,
                facilityType: h.clinicType === 'clinic' ? 'clinic' : 'hospital',
                registrationStatus: resolveEffectiveRegistrationStatus(h.abdm),
                enabled: Boolean(h.abdm && h.abdm.enabled),
                hipId: (h.abdm && h.abdm.hipId) || null,
                hiuId: (h.abdm && h.abdm.hiuId) || null,
            };
            tenantCounts = await collectTenantOperationalCounts(h._id, facilityScope.hipId);
        }
    } else if (mongoose.connection && mongoose.connection.readyState === 1) {
        tenantCounts = await collectTenantOperationalCounts(null, null);
    }

    const baseConfigReport = typeof config.getReadinessReport === 'function' ? config.getReadinessReport() : {};
    const callbacks = require('./abdm.callbacks');
    const callbackStats = typeof callbacks.getLastCallbackStats === 'function' ? callbacks.getLastCallbackStats() : null;

    return {
        success: true,
        scope: 'PLATFORM',
        environment: config.env || 'sandbox',
        configuration: {
            configured: Boolean(baseConfigReport.configured),
            tokenEncryptionReady: Boolean(baseConfigReport.tokenEncryptionReady),
            bridgeUrlValid: Boolean(baseConfigReport.bridgeUrlValid && baseConfigReport.httpsBridge),
            callbackVerificationReady: Boolean(baseConfigReport.callbackVerificationReady),
            m3Enabled,
            outboundBlocked,
        },
        callbackStats,
        facilityScope,
        operationalCounts: tenantCounts,
        monitoring: snapshot,
    };
}

async function getInternalAbdmHealth({ monitor = defaultMonitor } = {}) {
    const activeMonitor = monitor || defaultMonitor;
    const { m3Enabled, outboundBlocked } = resolveRuntimeMonitoringFlags(config);
    const snap = activeMonitor.getSnapshot({ m3Enabled, outboundBlocked });
    const mongoReadyState = mongoose.connection ? mongoose.connection.readyState : 0;
    const mongoConnected = mongoReadyState === 1;
    const baseCfg = typeof config.getReadinessReport === 'function' ? config.getReadinessReport() : {};

    let overallStatus = 'HEALTHY';
    if (!mongoConnected || snap.circuitBreakers.summary.open > 0 || snap.gatewayReachability.status === 'UNREACHABLE') {
        overallStatus = 'DEGRADED';
    } else if (snap.gatewayReachability.status === 'UNVERIFIED' || snap.gatewayReachability.status === 'OUTBOUND_BLOCKED') {
        overallStatus = 'UNVERIFIED';
    } else if (snap.circuitBreakers.summary.halfOpen > 0 || snap.gatewayReachability.status === 'DEGRADED') {
        overallStatus = 'DEGRADED';
    }

    return {
        success: true,
        checkedAt: new Date().toISOString(),
        status: overallStatus,
        localProcessHealth: {
            status: mongoConnected ? 'healthy' : 'degraded',
            mongoConnected,
            uptimeSeconds: snap.localProcessHealth.uptimeSeconds,
        },
        configuration: {
            configured: Boolean(baseCfg.configured),
            readyForLiveTraffic: Boolean(baseCfg.readyForLiveTraffic),
            m3RuntimeActive: m3Enabled,
            outboundBlocked,
        },
        gatewayReachability: snap.gatewayReachability,
        milestones: snap.milestones,
        circuitBreakers: snap.circuitBreakers.summary,
    };
}

async function getHospitalMonitoring(hospitalId, { monitor = defaultMonitor, hospitalDoc = null } = {}) {
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
        throw httpError(400, 'Invalid facility ID');
    }
    let h = hospitalDoc;
    if (!h && mongoose.connection && mongoose.connection.readyState === 1) {
        h = await Hospital.findById(hospitalId)
            .select('_id name clinicType hospitalCode clinicCode isActive abdm.enabled abdm.hipId abdm.hiuId abdm.registrationStatus abdm.environment')
            .lean();
    }
    if (!h && mongoose.connection && mongoose.connection.readyState === 1) {
        throw httpError(404, 'Hospital not found');
    }

    const { m3Enabled, outboundBlocked } = resolveRuntimeMonitoringFlags(config);
    const activeMonitor = monitor || defaultMonitor;
    const sanitizedSummary = activeMonitor.getSanitizedTenantSummary({ m3Enabled, outboundBlocked });
    const hipId = (h && h.abdm && h.abdm.hipId) || null;
    const regStatus = h ? resolveEffectiveRegistrationStatus(h.abdm) : 'NOT_REGISTERED';
    const operationalCounts = await collectTenantOperationalCounts(h ? h._id : hospitalId, hipId);

    return {
        success: true,
        scope: 'TENANT',
        facility: {
            hospitalId: String((h && h._id) || hospitalId),
            facilityName: (h && h.name) || null,
            facilityType: (h && h.clinicType === 'clinic') ? 'clinic' : 'hospital',
            environment: (h && h.abdm && h.abdm.environment) || config.env || 'sandbox',
            registrationStatus: regStatus,
            enabled: Boolean(h && h.abdm && h.abdm.enabled),
            hipId,
            hiuId: (h && h.abdm && h.abdm.hiuId) || null,
            m3EnabledForFacility: Boolean(m3Enabled && h && h.abdm && h.abdm.enabled && regStatus === 'REGISTERED'),
        },
        operationalCounts,
        monitoring: sanitizedSummary,
    };
}

function getPublicAbdmHealthSummary() {
    const { m3Enabled, outboundBlocked } = resolveRuntimeMonitoringFlags(config);
    return defaultMonitor.getPublicSafeSummary({ m3Enabled, outboundBlocked });
}

defaultMonitor.registerSnapshotSource('bridge_service', () => getBridgeResilienceSnapshot());

module.exports = {
    validateBridgeUrl,
    probeBridge,
    createBridgeService,
    resetBridgeResilience,
    getBridgeResilienceSnapshot,
    getPlatformMonitoring,
    getInternalAbdmHealth,
    getHospitalMonitoring,
    getPublicAbdmHealthSummary,
    getBridgeConfig,
    getPlatformReadiness,
    getOperationalReadiness,
    getDbIndexReadiness,
    listBridgeFacilities,
    registerBridgeUrl,
    verifyServices,
    saveHospitalHipMapping,
    registerHospitalHip,
    verifyHospitalHip,
    getHospitalStatus,
    resolveEffectiveRegistrationStatus,
};
