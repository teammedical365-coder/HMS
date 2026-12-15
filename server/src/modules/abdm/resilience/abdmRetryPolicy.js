'use strict';
/**
 * abdmRetryPolicy.js — Idempotency-aware ABDM retry classifier, exponential backoff with jitter,
 * Retry-After enforcement, max retry duration bounds, and sliding-window retry budget.
 */

const { getResilienceConfig } = require('./abdmResilienceConfig');
const { ERROR_CATEGORIES, classifyAbdmError } = require('./abdmResilienceErrors');
const { defaultMonitor } = require('./abdmResilienceMonitor');

const RETRY_MODES = Object.freeze({
    NONE: 'NONE',                         // Never retry automatically inside transport
    PRE_CONNECT_ONLY: 'PRE_CONNECT_ONLY', // Retry ONLY proven pre-connect failures (DNS/TCP connect fail before HTTP bytes sent)
    TRANSIENT: 'TRANSIENT',               // Retry explicitly safe idempotent GET / read-equivalent / session calls on 429/5xx/timeouts
});

/**
 * Explicit ABDM HIE-CM v3 operation policies across M1, M2, M3, and Bridge.
 * Non-idempotent state-changing POST operations are NEVER classified as TRANSIENT.
 */
const OPERATION_POLICIES = Object.freeze({
    // Session / JWKS
    gateway_session: { retryMode: RETRY_MODES.TRANSIENT, idempotent: true },
    jwks_fetch: { retryMode: RETRY_MODES.TRANSIENT, idempotent: true },

    // M1 ABHA
    abha_read: { retryMode: RETRY_MODES.TRANSIENT, idempotent: true },
    abha_otp_write: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },

    // M1/Admin Bridge
    bridge_admin_read: { retryMode: RETRY_MODES.TRANSIENT, idempotent: true },
    bridge_admin_write: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    bridge_probe: { retryMode: RETRY_MODES.NONE, idempotent: false },

    // M2 HIP
    hip_linking: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    hip_sms: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    hip_callbacks: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    hip_datapush: { retryMode: RETRY_MODES.NONE, idempotent: false },

    // M3 HIU
    hiu_consent_query: { retryMode: RETRY_MODES.TRANSIENT, idempotent: true },
    hiu_consent_write: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    hiu_consent_ack: { retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false },
    hiu_healthinfo_request: { retryMode: RETRY_MODES.NONE, idempotent: false },
    hiu_healthinfo_notify: { retryMode: RETRY_MODES.NONE, idempotent: false },
});

function classifyOperation(operationGroup = null, method = 'GET', explicitRetryable = null) {
    const cleanGroup = operationGroup ? String(operationGroup).trim() : '';
    const cleanMethod = String(method || 'GET').trim().toUpperCase();

    if (cleanGroup && OPERATION_POLICIES[cleanGroup]) {
        const policy = OPERATION_POLICIES[cleanGroup];
        if (explicitRetryable === false) {
            return { operationGroup: cleanGroup, retryMode: RETRY_MODES.NONE, idempotent: policy.idempotent };
        }
        return { operationGroup: cleanGroup, retryMode: policy.retryMode, idempotent: policy.idempotent };
    }

    if (explicitRetryable === false) {
        return { operationGroup: cleanGroup || 'generic', retryMode: RETRY_MODES.NONE, idempotent: false };
    }
    if (explicitRetryable === true) {
        return { operationGroup: cleanGroup || 'generic', retryMode: RETRY_MODES.TRANSIENT, idempotent: true };
    }
    if (cleanMethod === 'GET' || cleanMethod === 'HEAD' || cleanMethod === 'OPTIONS') {
        return { operationGroup: cleanGroup || 'generic_read', retryMode: RETRY_MODES.TRANSIENT, idempotent: true };
    }

    // Fail safe for unclassified POST/PUT/PATCH: never retry ambiguously
    return { operationGroup: cleanGroup || 'generic_write', retryMode: RETRY_MODES.PRE_CONNECT_ONLY, idempotent: false };
}

function shouldRetryError(err, {
    retryMode = RETRY_MODES.PRE_CONNECT_ONLY,
    attempt = 1,
    maxRetries = 1,
    preConnectMaxRetries = 1,
    maxRetryAfterMs = 10000,
    nowMs = Date.now(),
} = {}) {
    if (!err) return { retry: false, reason: 'NO_ERROR' };
    if (retryMode === RETRY_MODES.NONE) return { retry: false, reason: 'POLICY_NONE' };
    if (err.isAborted && !err.isTimeout) return { retry: false, reason: 'CALLER_ABORTED' };

    const info = classifyAbdmError(err, { maxRetryAfterMs, nowMs });

    if (
        info.category === ERROR_CATEGORIES.VALIDATION_ERROR ||
        info.category === ERROR_CATEGORIES.AUTHENTICATION_ERROR ||
        info.category === ERROR_CATEGORIES.AUTHORIZATION_ERROR ||
        info.category === ERROR_CATEGORIES.DUPLICATE_REQUEST ||
        info.category === ERROR_CATEGORIES.CIRCUIT_OPEN ||
        info.category === ERROR_CATEGORIES.CONCURRENCY_LIMIT ||
        info.category === ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR
    ) {
        return { retry: false, reason: `NON_RETRYABLE_${info.category}`, classification: info };
    }

    if (retryMode === RETRY_MODES.PRE_CONNECT_ONLY) {
        if (!info.isPreConnectFailure) {
            return { retry: false, reason: 'AMBIGUOUS_POST_CONNECT_FAILURE', classification: info };
        }
        if (attempt > preConnectMaxRetries) {
            return { retry: false, reason: 'PRE_CONNECT_RETRY_EXHAUSTED', classification: info };
        }
        return { retry: true, reason: 'PRE_CONNECT_SAFE_RETRY', classification: info };
    }

    if (!info.retryable) {
        return { retry: false, reason: `NON_RETRYABLE_${info.category}`, classification: info };
    }
    if (attempt > maxRetries) {
        return { retry: false, reason: 'RETRY_EXHAUSTED', classification: info };
    }
    return { retry: true, reason: `TRANSIENT_${info.category}`, classification: info };
}

/**
 * Exponential backoff with full jitter: random in [0, min(maxDelayMs, baseDelayMs * 2^(attempt-1))],
 * honoring Retry-After when present (capped at maxRetryAfterMs).
 */
function computeRetryDelayMs({
    attempt = 1,
    baseDelayMs = 350,
    maxDelayMs = 5000,
    retryAfterMs = null,
    maxRetryAfterMs = 10000,
    respectRetryAfter = true,
    randomFn = Math.random,
} = {}) {
    const expCap = Math.min(maxDelayMs, Math.max(0, baseDelayMs) * (2 ** Math.max(0, attempt - 1)));
    const r = Number(randomFn());
    const boundedRand = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
    let delayMs = expCap > 0 ? Math.max(Math.min(10, expCap), Math.floor(boundedRand * expCap)) : 0;

    if (respectRetryAfter && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
        const cappedHeader = Math.min(maxRetryAfterMs, retryAfterMs);
        delayMs = Math.max(delayMs, cappedHeader);
    }
    return Math.max(0, Math.trunc(delayMs));
}

/**
 * Fixed-bucket sliding-window retry budget: strictly O(1) bounded memory & constant time
 * preventing retry amplification storms under sustained high concurrency.
 */
class RetryBudget {
    constructor({
        windowMs = 60000,
        maxRetryRatio = 0.25,
        minRetryAllowance = 3,
        bucketCount = 60,
        nowFn = Date.now,
    } = {}) {
        this.windowMs = Math.max(100, Number(windowMs) || 60000);
        this.maxRetryRatio = maxRetryRatio;
        this.minRetryAllowance = Math.max(0, Number(minRetryAllowance) || 0);
        this.bucketCount = Math.min(120, Math.max(4, Math.trunc(Number(bucketCount) || 60)));
        this.bucketDurationMs = Math.max(10, Math.ceil(this.windowMs / this.bucketCount));
        this.nowFn = nowFn;
        this._requestBuckets = new Int32Array(this.bucketCount);
        this._retryBuckets = new Int32Array(this.bucketCount);
        this._totalRequests = 0;
        this._totalRetries = 0;
        this._lastBucketIdx = null;
    }

    _advanceTo(now = this.nowFn()) {
        const idx = Math.floor(now / this.bucketDurationMs);
        if (this._lastBucketIdx === null) {
            this._lastBucketIdx = idx;
            return idx;
        }
        if (idx <= this._lastBucketIdx) {
            return this._lastBucketIdx;
        }
        const delta = idx - this._lastBucketIdx;
        if (delta >= this.bucketCount) {
            this._requestBuckets.fill(0);
            this._retryBuckets.fill(0);
            this._totalRequests = 0;
            this._totalRetries = 0;
        } else {
            for (let step = 1; step <= delta; step += 1) {
                const slot = (((this._lastBucketIdx + step) % this.bucketCount) + this.bucketCount) % this.bucketCount;
                this._totalRequests -= this._requestBuckets[slot];
                this._totalRetries -= this._retryBuckets[slot];
                this._requestBuckets[slot] = 0;
                this._retryBuckets[slot] = 0;
            }
            if (this._totalRequests < 0) this._totalRequests = 0;
            if (this._totalRetries < 0) this._totalRetries = 0;
        }
        this._lastBucketIdx = idx;
        return idx;
    }

    recordRequest(now = this.nowFn()) {
        const idx = this._advanceTo(now);
        const slot = ((idx % this.bucketCount) + this.bucketCount) % this.bucketCount;
        this._requestBuckets[slot] += 1;
        this._totalRequests += 1;
    }

    canRetry(now = this.nowFn()) {
        this._advanceTo(now);
        const total = this._totalRequests;
        const retries = this._totalRetries;
        if (retries < this.minRetryAllowance) return true;
        if (total === 0) return retries < this.minRetryAllowance;
        const allowed = Math.floor(total * this.maxRetryRatio);
        return retries < Math.max(this.minRetryAllowance, allowed);
    }

    consumeRetry(now = this.nowFn()) {
        const idx = this._advanceTo(now);
        const total = this._totalRequests;
        const retries = this._totalRetries;
        const allowed = retries < this.minRetryAllowance
            || (total > 0 && retries < Math.max(this.minRetryAllowance, Math.floor(total * this.maxRetryRatio)));
        if (!allowed) return false;
        const slot = ((idx % this.bucketCount) + this.bucketCount) % this.bucketCount;
        this._retryBuckets[slot] += 1;
        this._totalRetries += 1;
        return true;
    }

    snapshot(now = this.nowFn()) {
        this._advanceTo(now);
        return {
            windowMs: this.windowMs,
            bucketCount: this.bucketCount,
            requestsInWindow: this._totalRequests,
            retriesInWindow: this._totalRetries,
            maxRetryRatio: this.maxRetryRatio,
        };
    }

    reset() {
        this._requestBuckets.fill(0);
        this._retryBuckets.fill(0);
        this._totalRequests = 0;
        this._totalRetries = 0;
        this._lastBucketIdx = null;
    }
}

function sleepWithAbort(ms, signal = null, { setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
    if (ms <= 0) return Promise.resolve();
    if (signal && signal.aborted) {
        const err = new Error('Retry sleep aborted');
        err.code = 'ABORT_ERR';
        err.isAborted = true;
        return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
        let onAbort = null;
        const timer = setTimeoutFn(() => {
            if (signal && onAbort && typeof signal.removeEventListener === 'function') {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, ms);
        if (timer && typeof timer.unref === 'function') timer.unref();

        if (signal && typeof signal.addEventListener === 'function') {
            onAbort = () => {
                clearTimeoutFn(timer);
                const err = new Error('Retry sleep aborted by caller');
                err.code = 'ABORT_ERR';
                err.isAborted = true;
                reject(err);
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

/**
 * Execute an operation with policy-governed retries, Retry-After support, jitter,
 * retry budget enforcement, and max retry duration ceiling.
 */
async function executeWithRetry(attemptFn, {
    operationGroup = null,
    method = 'GET',
    explicitRetryable = null,
    config = null,
    retryBudget = null,
    signal = null,
    nowFn = Date.now,
    randomFn = Math.random,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    monitor = defaultMonitor,
} = {}) {
    if (typeof attemptFn !== 'function') {
        throw new Error('executeWithRetry requires an async attemptFn');
    }

    const activeMonitor = monitor === undefined ? defaultMonitor : monitor;
    const cfg = config || getResilienceConfig();
    const policy = classifyOperation(operationGroup, method, explicitRetryable);
    const startMs = nowFn();
    const delaysMs = [];
    let attempt = 0;

    if (retryBudget) {
        retryBudget.recordRequest(startMs);
    }

    while (true) {
        if (signal && signal.aborted) {
            const abortErr = new Error('Operation aborted before retry attempt');
            abortErr.code = 'ABORT_ERR';
            abortErr.isAborted = true;
            if (activeMonitor) {
                activeMonitor.recordLogicalRequest({
                    operationGroup,
                    outcome: 'FAILURE',
                    attempts: attempt,
                    retryStopReason: 'ABORTED',
                    err: abortErr,
                });
            }
            throw abortErr;
        }
        attempt += 1;
        try {
            const result = await attemptFn({ attempt, operationPolicy: policy });
            if (activeMonitor) {
                activeMonitor.recordLogicalRequest({
                    operationGroup,
                    outcome: 'SUCCESS',
                    attempts: attempt,
                });
            }
            return {
                result,
                attempts: attempt,
                retryCount: attempt - 1,
                delaysMs,
                operationPolicy: policy,
            };
        } catch (err) {
            const now = nowFn();
            const decision = shouldRetryError(err, {
                retryMode: policy.retryMode,
                attempt,
                maxRetries: cfg.maxRetries,
                preConnectMaxRetries: cfg.preConnectMaxRetries,
                maxRetryAfterMs: cfg.maxRetryAfterMs,
                nowMs: now,
            });

            if (!decision.retry) {
                try {
                    err.retryAttempts = attempt;
                    err.retryStopReason = decision.reason;
                } catch (_) {}
                if (activeMonitor) {
                    activeMonitor.recordLogicalRequest({
                        operationGroup,
                        outcome: 'FAILURE',
                        attempts: attempt,
                        retryStopReason: decision.reason,
                        err,
                    });
                }
                throw err;
            }

            const delayMs = computeRetryDelayMs({
                attempt,
                baseDelayMs: cfg.baseRetryDelayMs,
                maxDelayMs: cfg.maxRetryDelayMs,
                retryAfterMs: decision.classification ? decision.classification.retryAfterMs : null,
                maxRetryAfterMs: cfg.maxRetryAfterMs,
                respectRetryAfter: cfg.respectRetryAfter,
                randomFn,
            });

            const elapsedMs = Math.max(0, now - startMs);
            if (cfg.maxRetryDurationMs === 0 || (Number.isFinite(cfg.maxRetryDurationMs) && elapsedMs + delayMs > cfg.maxRetryDurationMs)) {
                try {
                    err.retryAttempts = attempt;
                    err.retryStopReason = 'MAX_RETRY_DURATION_EXCEEDED';
                } catch (_) {}
                if (activeMonitor) {
                    activeMonitor.recordLogicalRequest({
                        operationGroup,
                        outcome: 'FAILURE',
                        attempts: attempt,
                        retryStopReason: 'MAX_RETRY_DURATION_EXCEEDED',
                        err,
                    });
                }
                throw err;
            }

            if (retryBudget && !retryBudget.consumeRetry(now)) {
                try {
                    err.retryAttempts = attempt;
                    err.retryStopReason = 'RETRY_BUDGET_EXHAUSTED';
                } catch (_) {}
                if (activeMonitor) {
                    activeMonitor.recordLogicalRequest({
                        operationGroup,
                        outcome: 'FAILURE',
                        attempts: attempt,
                        retryStopReason: 'RETRY_BUDGET_EXHAUSTED',
                        err,
                    });
                }
                throw err;
            }

            delaysMs.push(delayMs);
            if (activeMonitor) {
                activeMonitor.recordRetryScheduled({
                    operationGroup,
                    method,
                    attempt,
                    delayMs,
                    reason: decision.reason,
                });
            }
            try {
                await sleepWithAbort(delayMs, signal, { setTimeoutFn, clearTimeoutFn });
            } catch (sleepAbortErr) {
                if (activeMonitor) {
                    activeMonitor.recordLogicalRequest({
                        operationGroup,
                        outcome: 'FAILURE',
                        attempts: attempt,
                        retryStopReason: 'ABORTED',
                        err: sleepAbortErr,
                    });
                }
                throw sleepAbortErr;
            }
        }
    }
}

module.exports = {
    RETRY_MODES,
    OPERATION_POLICIES,
    classifyOperation,
    shouldRetryError,
    computeRetryDelayMs,
    RetryBudget,
    sleepWithAbort,
    executeWithRetry,
};
