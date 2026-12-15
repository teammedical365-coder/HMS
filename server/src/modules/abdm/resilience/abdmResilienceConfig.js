'use strict';
/**
 * abdmResilienceConfig.js — Centralized, environment-driven, bounded resilience configuration
 * for outbound ABDM M1, M2, M3, and Bridge HTTP communications.
 */

function clampInt(raw, fallback, min, max) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampFloat(raw, fallback, min, max) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function parseBool(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const s = String(raw).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
    return fallback;
}

const DEFAULT_OPERATION_TIMEOUTS = Object.freeze({
    gateway_session: 15000,
    abha_read: 15000,
    abha_otp_write: 25000,
    hip_linking: 25000,
    hip_sms: 20000,
    hip_callbacks: 20000,
    hip_datapush: 30000,
    hiu_consent_query: 20000,
    hiu_consent_write: 25000,
    hiu_consent_ack: 20000,
    hiu_healthinfo_request: 25000,
    hiu_healthinfo_notify: 20000,
    bridge_admin_read: 15000,
    bridge_admin_write: 20000,
    bridge_probe: 8000,
});

const DEFAULT_BULKHEAD_POLICIES = Object.freeze({
    gateway_session: Object.freeze({ maxConcurrent: 4, maxQueueSize: 16, queueTimeoutMs: 5000 }),
    abha_read: Object.freeze({ maxConcurrent: 15, maxQueueSize: 30, queueTimeoutMs: 4000 }),
    abha_otp_write: Object.freeze({ maxConcurrent: 12, maxQueueSize: 20, queueTimeoutMs: 4000 }),
    hip_linking: Object.freeze({ maxConcurrent: 10, maxQueueSize: 25, queueTimeoutMs: 5000 }),
    hip_sms: Object.freeze({ maxConcurrent: 8, maxQueueSize: 20, queueTimeoutMs: 4000 }),
    hip_callbacks: Object.freeze({ maxConcurrent: 15, maxQueueSize: 30, queueTimeoutMs: 4000 }),
    hip_datapush: Object.freeze({ maxConcurrent: 6, maxQueueSize: 12, queueTimeoutMs: 5000 }),
    hiu_consent_query: Object.freeze({ maxConcurrent: 10, maxQueueSize: 20, queueTimeoutMs: 4000 }),
    hiu_consent_write: Object.freeze({ maxConcurrent: 8, maxQueueSize: 16, queueTimeoutMs: 4000 }),
    hiu_consent_ack: Object.freeze({ maxConcurrent: 12, maxQueueSize: 25, queueTimeoutMs: 4000 }),
    hiu_healthinfo_request: Object.freeze({ maxConcurrent: 6, maxQueueSize: 12, queueTimeoutMs: 5000 }),
    hiu_healthinfo_notify: Object.freeze({ maxConcurrent: 8, maxQueueSize: 16, queueTimeoutMs: 4000 }),
    bridge_admin_read: Object.freeze({ maxConcurrent: 4, maxQueueSize: 8, queueTimeoutMs: 3000 }),
    bridge_admin_write: Object.freeze({ maxConcurrent: 4, maxQueueSize: 8, queueTimeoutMs: 3000 }),
    bridge_probe: Object.freeze({ maxConcurrent: 2, maxQueueSize: 2, queueTimeoutMs: 2000 }),
});

// Locally configured protective admission thresholds to shield HMS & upstream sockets.
// These are local protection defaults — NOT official NHA/ABDM published API quotas.
const DEFAULT_RATE_POLICIES = Object.freeze({
    gateway_session: Object.freeze({ maxRequestsPerWindow: 30, windowMs: 60000 }),
    abha_read: Object.freeze({ maxRequestsPerWindow: 150, windowMs: 60000 }),
    abha_otp_write: Object.freeze({ maxRequestsPerWindow: 90, windowMs: 60000 }),
    hip_linking: Object.freeze({ maxRequestsPerWindow: 90, windowMs: 60000 }),
    hip_sms: Object.freeze({ maxRequestsPerWindow: 60, windowMs: 60000 }),
    hip_callbacks: Object.freeze({ maxRequestsPerWindow: 150, windowMs: 60000 }),
    hip_datapush: Object.freeze({ maxRequestsPerWindow: 60, windowMs: 60000 }),
    hiu_consent_query: Object.freeze({ maxRequestsPerWindow: 120, windowMs: 60000 }),
    hiu_consent_write: Object.freeze({ maxRequestsPerWindow: 60, windowMs: 60000 }),
    hiu_consent_ack: Object.freeze({ maxRequestsPerWindow: 120, windowMs: 60000 }),
    hiu_healthinfo_request: Object.freeze({ maxRequestsPerWindow: 60, windowMs: 60000 }),
    hiu_healthinfo_notify: Object.freeze({ maxRequestsPerWindow: 90, windowMs: 60000 }),
    bridge_admin_read: Object.freeze({ maxRequestsPerWindow: 30, windowMs: 60000 }),
    bridge_admin_write: Object.freeze({ maxRequestsPerWindow: 20, windowMs: 60000 }),
    bridge_probe: Object.freeze({ maxRequestsPerWindow: 20, windowMs: 60000 }),
});

/**
 * Resolve resilience configuration dynamically (supports env + explicit DI overrides in tests).
 */
function getResilienceConfig(overrides = {}) {
    const e = process.env;
    const requestTimeoutMs = clampInt(
        overrides.requestTimeoutMs ?? e.ABDM_REQUEST_TIMEOUT_MS,
        25000,
        100,
        60000
    );
    const connectTimeoutMs = clampInt(
        overrides.connectTimeoutMs ?? e.ABDM_CONNECT_TIMEOUT_MS,
        8000,
        50,
        30000
    );

    const operationTimeouts = {
        gateway_session: clampInt(overrides.sessionTimeoutMs ?? e.ABDM_SESSION_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.gateway_session, 100, 60000),
        abha_read: clampInt(overrides.abhaTimeoutMs ?? e.ABDM_ABHA_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.abha_read, 100, 60000),
        abha_otp_write: clampInt(overrides.abhaWriteTimeoutMs ?? e.ABDM_ABHA_WRITE_TIMEOUT_MS, requestTimeoutMs, 100, 60000),
        hip_linking: clampInt(overrides.hipTimeoutMs ?? e.ABDM_HIP_TIMEOUT_MS, requestTimeoutMs, 100, 60000),
        hip_sms: clampInt(overrides.hipSmsTimeoutMs ?? e.ABDM_HIP_SMS_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hip_sms, 100, 60000),
        hip_callbacks: clampInt(overrides.hipCallbackTimeoutMs ?? e.ABDM_HIP_CALLBACK_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hip_callbacks, 100, 60000),
        hip_datapush: clampInt(overrides.dataPushTimeoutMs ?? e.ABDM_DATAPUSH_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hip_datapush, 100, 60000),
        hiu_consent_query: clampInt(overrides.m3ConsentTimeoutMs ?? e.ABDM_M3_CONSENT_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hiu_consent_query, 100, 60000),
        hiu_consent_write: clampInt(overrides.m3ConsentWriteTimeoutMs ?? e.ABDM_M3_CONSENT_WRITE_TIMEOUT_MS, requestTimeoutMs, 100, 60000),
        hiu_consent_ack: clampInt(overrides.m3ConsentAckTimeoutMs ?? e.ABDM_M3_CONSENT_ACK_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hiu_consent_ack, 100, 60000),
        hiu_healthinfo_request: clampInt(overrides.m3DataFlowTimeoutMs ?? e.ABDM_M3_DATAFLOW_TIMEOUT_MS, requestTimeoutMs, 100, 60000),
        hiu_healthinfo_notify: clampInt(overrides.m3NotifyTimeoutMs ?? e.ABDM_M3_NOTIFY_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.hiu_healthinfo_notify, 100, 60000),
        bridge_admin_read: clampInt(overrides.bridgeTimeoutMs ?? e.ABDM_BRIDGE_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.bridge_admin_read, 100, 60000),
        bridge_admin_write: clampInt(overrides.bridgeWriteTimeoutMs ?? e.ABDM_BRIDGE_WRITE_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.bridge_admin_write, 100, 60000),
        bridge_probe: clampInt(overrides.bridgeProbeTimeoutMs ?? e.ABDM_BRIDGE_PROBE_TIMEOUT_MS, DEFAULT_OPERATION_TIMEOUTS.bridge_probe, 100, 30000),
    };
    if (overrides.operationTimeouts && typeof overrides.operationTimeouts === 'object') {
        for (const [k, rawVal] of Object.entries(overrides.operationTimeouts)) {
            const cleanKey = String(k || '').trim();
            if (!cleanKey) continue;
            const fallbackVal = Number.isFinite(operationTimeouts[cleanKey])
                ? operationTimeouts[cleanKey]
                : requestTimeoutMs;
            const maxBound = cleanKey === 'bridge_probe' ? 30000 : 60000;
            operationTimeouts[cleanKey] = clampInt(rawVal, fallbackVal, 100, maxBound);
        }
    }

    const maxRetries = clampInt(overrides.maxRetries ?? overrides.retryCount ?? e.ABDM_RETRY_COUNT, 1, 0, 3);
    const preConnectMaxRetries = clampInt(
        overrides.preConnectMaxRetries ?? e.ABDM_PRECONNECT_RETRY_COUNT,
        Math.min(1, maxRetries),
        0,
        2
    );
    const baseRetryDelayMs = clampInt(overrides.baseRetryDelayMs ?? overrides.retryDelayMs ?? e.ABDM_RETRY_DELAY_MS, 350, 10, 5000);
    const maxRetryDelayMs = clampInt(overrides.maxRetryDelayMs ?? e.ABDM_RETRY_MAX_DELAY_MS, 5000, baseRetryDelayMs, 30000);
    const maxRetryAfterMs = clampInt(overrides.maxRetryAfterMs ?? e.ABDM_MAX_RETRY_AFTER_MS, 10000, 0, 60000);
    const maxRetryDurationMs = clampInt(overrides.maxRetryDurationMs ?? e.ABDM_MAX_RETRY_DURATION_MS, 15000, 0, 120000);
    const respectRetryAfter = parseBool(overrides.respectRetryAfter ?? e.ABDM_RESPECT_RETRY_AFTER, true);

    const retryBudget = {
        windowMs: clampInt(overrides.retryBudgetWindowMs ?? e.ABDM_RETRY_BUDGET_WINDOW_MS, 60000, 1000, 300000),
        maxRetryRatio: clampFloat(overrides.retryBudgetMaxRatio ?? e.ABDM_RETRY_BUDGET_RATIO, 0.25, 0.05, 1.0),
        minRetryAllowance: clampInt(overrides.retryBudgetMinAllowance ?? e.ABDM_RETRY_BUDGET_MIN_ALLOWANCE, 3, 0, 50),
    };

    const cbOverrides = overrides.circuitBreaker && typeof overrides.circuitBreaker === 'object' ? overrides.circuitBreaker : {};
    const circuitBreaker = {
        enabled: parseBool(cbOverrides.enabled ?? overrides.cbEnabled ?? e.ABDM_CB_ENABLED, true),
        failureThreshold: clampInt(cbOverrides.failureThreshold ?? overrides.cbFailureThreshold ?? e.ABDM_CB_FAILURE_THRESHOLD, 5, 2, 50),
        consecutiveFailureThreshold: clampInt(cbOverrides.consecutiveFailureThreshold ?? overrides.cbConsecutiveFailureThreshold ?? e.ABDM_CB_CONSECUTIVE_FAILURES, 5, 2, 50),
        failureRateThreshold: clampFloat(cbOverrides.failureRateThreshold ?? overrides.cbFailureRateThreshold ?? e.ABDM_CB_FAILURE_RATE, 0.5, 0.1, 1.0),
        minVolume: clampInt(cbOverrides.minVolume ?? overrides.cbMinVolume ?? e.ABDM_CB_MIN_VOLUME, 5, 1, 100),
        rollingWindowMs: clampInt(cbOverrides.rollingWindowMs ?? overrides.cbWindowMs ?? e.ABDM_CB_WINDOW_MS, 60000, 500, 300000),
        openDurationMs: clampInt(cbOverrides.openDurationMs ?? overrides.cbOpenDurationMs ?? e.ABDM_CB_OPEN_MS, 15000, 100, 120000),
        halfOpenMaxProbes: clampInt(cbOverrides.halfOpenMaxProbes ?? overrides.cbHalfOpenMaxProbes ?? e.ABDM_CB_HALF_OPEN_PROBES, 2, 1, 5),
        halfOpenSuccessThreshold: clampInt(cbOverrides.halfOpenSuccessThreshold ?? overrides.cbHalfOpenSuccessThreshold ?? e.ABDM_CB_HALF_OPEN_SUCCESSES, 2, 1, 5),
        maxEntries: clampInt(cbOverrides.maxEntries ?? overrides.cbMaxEntries ?? e.ABDM_CB_MAX_ENTRIES, 64, 4, 256),
    };
    circuitBreaker.halfOpenSuccessThreshold = Math.min(
        circuitBreaker.halfOpenMaxProbes,
        Math.max(1, circuitBreaker.halfOpenSuccessThreshold)
    );

    const bulkheadDefaultConcurrent = clampInt(overrides.bulkheadMaxConcurrent ?? e.ABDM_BULKHEAD_MAX_CONCURRENT, 10, 1, 100);
    const bulkheadDefaultQueue = clampInt(overrides.bulkheadMaxQueueSize ?? e.ABDM_BULKHEAD_MAX_QUEUE, 20, 0, 200);
    const bulkheadDefaultQueueTimeout = clampInt(overrides.bulkheadQueueTimeoutMs ?? e.ABDM_BULKHEAD_QUEUE_TIMEOUT_MS, 4000, 20, 60000);
    const bulkheadOverrides = (overrides.bulkheadPolicies && typeof overrides.bulkheadPolicies === 'object') ? overrides.bulkheadPolicies : {};
    const bulkheadPolicies = {};
    for (const [k, def] of Object.entries(DEFAULT_BULKHEAD_POLICIES)) {
        const custom = bulkheadOverrides[k] && typeof bulkheadOverrides[k] === 'object' ? bulkheadOverrides[k] : {};
        bulkheadPolicies[k] = {
            maxConcurrent: clampInt(custom.maxConcurrent ?? overrides.bulkheadMaxConcurrent, def.maxConcurrent, 1, 100),
            maxQueueSize: clampInt(custom.maxQueueSize ?? overrides.bulkheadMaxQueueSize, def.maxQueueSize, 0, 200),
            queueTimeoutMs: clampInt(custom.queueTimeoutMs ?? overrides.bulkheadQueueTimeoutMs, def.queueTimeoutMs, 20, 60000),
        };
    }
    const bulkhead = {
        enabled: parseBool(overrides.bulkheadEnabled ?? e.ABDM_BULKHEAD_ENABLED, true),
        defaultPolicy: {
            maxConcurrent: bulkheadDefaultConcurrent,
            maxQueueSize: bulkheadDefaultQueue,
            queueTimeoutMs: bulkheadDefaultQueueTimeout,
        },
        policies: bulkheadPolicies,
        maxEntries: clampInt(overrides.bulkheadMaxEntries ?? e.ABDM_BULKHEAD_MAX_ENTRIES, 64, 4, 256),
    };

    const defaultRateMax = clampInt(overrides.rateMaxPerWindow ?? e.ABDM_RATE_MAX_PER_WINDOW, 120, 1, 10000);
    const defaultRateWindow = clampInt(overrides.rateWindowMs ?? e.ABDM_RATE_WINDOW_MS, 60000, 100, 300000);
    const rateOverrides = (overrides.ratePolicies && typeof overrides.ratePolicies === 'object') ? overrides.ratePolicies : {};
    const ratePolicies = {};
    for (const [k, def] of Object.entries(DEFAULT_RATE_POLICIES)) {
        const custom = rateOverrides[k] && typeof rateOverrides[k] === 'object' ? rateOverrides[k] : {};
        ratePolicies[k] = {
            maxRequestsPerWindow: clampInt(custom.maxRequestsPerWindow ?? overrides.rateMaxPerWindow, def.maxRequestsPerWindow, 1, 10000),
            windowMs: clampInt(custom.windowMs ?? overrides.rateWindowMs, def.windowMs, 100, 300000),
        };
    }
    const rateControl = {
        enabled: parseBool(overrides.rateControlEnabled ?? e.ABDM_RATE_CONTROL_ENABLED, true),
        defaultPolicy: {
            maxRequestsPerWindow: defaultRateMax,
            windowMs: defaultRateWindow,
        },
        policies: ratePolicies,
        maxRetryAfterMs: clampInt(overrides.rateMaxRetryAfterMs ?? e.ABDM_MAX_RETRY_AFTER_MS, maxRetryAfterMs, 0, 60000),
        cooldownJitterRatio: clampFloat(overrides.cooldownJitterRatio ?? e.ABDM_RATE_COOLDOWN_JITTER_RATIO, 0.1, 0, 0.5),
        maxEntries: clampInt(overrides.rateMaxEntries ?? e.ABDM_RATE_MAX_ENTRIES, 64, 4, 256),
    };

    return {
        connectTimeoutMs,
        requestTimeoutMs,
        operationTimeouts,
        maxRetries,
        preConnectMaxRetries,
        baseRetryDelayMs,
        maxRetryDelayMs,
        maxRetryAfterMs,
        maxRetryDurationMs,
        respectRetryAfter,
        retryBudget,
        circuitBreaker,
        bulkhead,
        rateControl,
    };
}

function resolveOperationTimeoutMs(operationGroup, cfg = getResilienceConfig()) {
    const clean = String(operationGroup || '').trim();
    if (clean && cfg && cfg.operationTimeouts && Number.isFinite(cfg.operationTimeouts[clean])) {
        return cfg.operationTimeouts[clean];
    }
    return (cfg && cfg.requestTimeoutMs) || 25000;
}

module.exports = {
    DEFAULT_OPERATION_TIMEOUTS,
    DEFAULT_BULKHEAD_POLICIES,
    DEFAULT_RATE_POLICIES,
    getResilienceConfig,
    resolveOperationTimeoutMs,
    clampInt,
    clampFloat,
};
