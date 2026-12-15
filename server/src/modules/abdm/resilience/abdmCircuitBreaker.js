'use strict';
/**
 * abdmCircuitBreaker.js — Independent, bounded-memory per-operation Circuit Breakers
 * with CLOSED / OPEN / HALF_OPEN states, probe admission limits, and strict availability-only failure tracking.
 */

const { ERROR_CATEGORIES, classifyAbdmError } = require('./abdmResilienceErrors');

const CIRCUIT_STATES = Object.freeze({
    CLOSED: 'CLOSED',
    OPEN: 'OPEN',
    HALF_OPEN: 'HALF_OPEN',
});

function isAvailabilityFailure(err) {
    if (!err) return false;
    if (err.isAborted && !err.isTimeout) return false;
    const info = classifyAbdmError(err);
    return (
        info.category === ERROR_CATEGORIES.GATEWAY_TIMEOUT ||
        info.category === ERROR_CATEGORIES.GATEWAY_UNAVAILABLE ||
        info.category === ERROR_CATEGORIES.NETWORK_ERROR
    );
}

function createCircuitOpenError(key, retryAfterMs = 0, reason = 'CIRCUIT_OPEN') {
    const waitSec = Math.max(1, Math.ceil(Math.max(0, retryAfterMs) / 1000));
    const message = reason === 'HALF_OPEN_PROBE_LIMIT_REACHED'
        ? `ABDM operation '${key}' is recovering (HALF_OPEN probe capacity reached; retry in ${waitSec}s)`
        : `ABDM operation '${key}' circuit breaker is OPEN (retry in ${waitSec}s)`;
    const err = new Error(message);
    err.code = 'ABDM_CIRCUIT_OPEN';
    err.abdmCode = 'ABDM_CIRCUIT_OPEN';
    err.category = ERROR_CATEGORIES.CIRCUIT_OPEN;
    err.status = 503;
    err.isCircuitOpen = true;
    err.circuitKey = key;
    err.circuitReason = reason;
    err.retryAfterMs = Math.max(0, Math.trunc(retryAfterMs));
    err.retryable = false;
    return err;
}

class CircuitBreaker {
    constructor(key, options = {}) {
        this.key = String(key || 'default');
        this.failureThreshold = Math.max(1, Number(options.failureThreshold) || 5);
        this.consecutiveFailureThreshold = Math.max(1, Number(options.consecutiveFailureThreshold) || 5);
        this.failureRateThreshold = Math.min(1, Math.max(0.05, Number(options.failureRateThreshold) || 0.5));
        this.minVolume = Math.max(1, Number(options.minVolume) || 5);
        this.rollingWindowMs = Math.max(200, Number(options.rollingWindowMs) || 60000);
        this.openDurationMs = Math.max(50, Number(options.openDurationMs) || 15000);
        this.halfOpenMaxProbes = Math.max(1, Number(options.halfOpenMaxProbes) || 2);
        this.halfOpenSuccessThreshold = Math.min(
            this.halfOpenMaxProbes,
            Math.max(1, Number(options.halfOpenSuccessThreshold) || 2)
        );
        this.bucketCount = Math.min(120, Math.max(4, Math.trunc(Number(options.bucketCount) || 60)));
        this.bucketDurationMs = Math.max(10, Math.ceil(this.rollingWindowMs / this.bucketCount));
        this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

        this.state = CIRCUIT_STATES.CLOSED;
        this._openedAtMs = 0;
        this._consecutiveFailures = 0;
        this._halfOpenInFlight = 0;
        this._halfOpenDispatched = 0;
        this._halfOpenSuccesses = 0;
        this._lastBucketIdx = null;
        this._successBuckets = new Int32Array(this.bucketCount);
        this._failureBuckets = new Int32Array(this.bucketCount);
        this._windowSuccesses = 0;
        this._windowFailures = 0;
        this._tripCount = 0;
        this._rejectedCount = 0;
        this._lastStateChangeAtMs = this.nowFn();
        this._lastAccessAtMs = this._lastStateChangeAtMs;
    }

    _advanceBuckets(now) {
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
            this._successBuckets.fill(0);
            this._failureBuckets.fill(0);
            this._windowSuccesses = 0;
            this._windowFailures = 0;
        } else {
            for (let s = 1; s <= delta; s += 1) {
                const slot = (((this._lastBucketIdx + s) % this.bucketCount) + this.bucketCount) % this.bucketCount;
                this._windowSuccesses -= this._successBuckets[slot];
                this._windowFailures -= this._failureBuckets[slot];
                this._successBuckets[slot] = 0;
                this._failureBuckets[slot] = 0;
            }
            if (this._windowSuccesses < 0) this._windowSuccesses = 0;
            if (this._windowFailures < 0) this._windowFailures = 0;
        }
        this._lastBucketIdx = idx;
        return idx;
    }

    _resetWindow(now) {
        this._successBuckets.fill(0);
        this._failureBuckets.fill(0);
        this._windowSuccesses = 0;
        this._windowFailures = 0;
        this._consecutiveFailures = 0;
        this._lastBucketIdx = Math.floor(now / this.bucketDurationMs);
    }

    _emitStateChange(prevState, nextState, now, trigger = null) {
        if (!this.onStateChange || prevState === nextState || trigger === 'RESET') return;
        try {
            this.onStateChange({
                key: this.key,
                fromState: prevState,
                toState: nextState,
                consecutiveFailures: this._consecutiveFailures,
                tripCount: this._tripCount,
                trigger,
                timestamp: new Date(now).toISOString(),
            });
        } catch (_) {}
    }

    _transitionToOpen(now, { trigger = 'FAILURE_THRESHOLD' } = {}) {
        const prevState = this.state;
        this.state = CIRCUIT_STATES.OPEN;
        this._openedAtMs = now;
        this._halfOpenInFlight = 0;
        this._halfOpenDispatched = 0;
        this._halfOpenSuccesses = 0;
        this._tripCount += 1;
        this._lastStateChangeAtMs = now;
        this._emitStateChange(prevState, this.state, now, trigger);
    }

    _transitionToHalfOpen(now, { trigger = 'OPEN_DURATION_ELAPSED' } = {}) {
        const prevState = this.state;
        this.state = CIRCUIT_STATES.HALF_OPEN;
        this._halfOpenInFlight = 0;
        this._halfOpenDispatched = 0;
        this._halfOpenSuccesses = 0;
        this._lastStateChangeAtMs = now;
        this._emitStateChange(prevState, this.state, now, trigger);
    }

    _transitionToClosed(now, { trigger = 'PROBE_SUCCESS' } = {}) {
        const prevState = this.state;
        this.state = CIRCUIT_STATES.CLOSED;
        this._openedAtMs = 0;
        this._halfOpenInFlight = 0;
        this._halfOpenDispatched = 0;
        this._halfOpenSuccesses = 0;
        this._lastStateChangeAtMs = now;
        this._resetWindow(now);
        this._emitStateChange(prevState, this.state, now, trigger);
    }

    getState(now = this.nowFn()) {
        if (this.state === CIRCUIT_STATES.OPEN && (now - this._openedAtMs) >= this.openDurationMs) {
            this._transitionToHalfOpen(now);
        }
        return this.state;
    }

    /**
     * Quick non-claiming gate check (never claims a HALF_OPEN probe).
     */
    canAttempt(now = this.nowFn()) {
        this._lastAccessAtMs = now;
        const st = this.getState(now);
        if (st === CIRCUIT_STATES.CLOSED) return { allowed: true, state: st };
        if (st === CIRCUIT_STATES.OPEN) {
            const rem = Math.max(0, this.openDurationMs - (now - this._openedAtMs));
            return { allowed: false, state: st, retryAfterMs: rem, reason: 'CIRCUIT_OPEN' };
        }
        if (this._halfOpenDispatched >= this.halfOpenMaxProbes || this._halfOpenInFlight >= this.halfOpenMaxProbes) {
            return { allowed: false, state: st, retryAfterMs: 1000, reason: 'HALF_OPEN_PROBE_LIMIT_REACHED' };
        }
        return { allowed: true, state: st };
    }

    /**
     * Atomically claim an execution slot right before invoking the upstream call.
     */
    claimExecution(now = this.nowFn()) {
        this._lastAccessAtMs = now;
        const st = this.getState(now);
        if (st === CIRCUIT_STATES.CLOSED) {
            return { isHalfOpenProbe: false };
        }
        if (st === CIRCUIT_STATES.OPEN) {
            this._rejectedCount += 1;
            const rem = Math.max(0, this.openDurationMs - (now - this._openedAtMs));
            throw createCircuitOpenError(this.key, rem, 'CIRCUIT_OPEN');
        }
        if (this._halfOpenDispatched >= this.halfOpenMaxProbes || this._halfOpenInFlight >= this.halfOpenMaxProbes) {
            this._rejectedCount += 1;
            throw createCircuitOpenError(this.key, 1000, 'HALF_OPEN_PROBE_LIMIT_REACHED');
        }
        this._halfOpenInFlight += 1;
        this._halfOpenDispatched += 1;
        return { isHalfOpenProbe: true };
    }

    recordRejected(now = this.nowFn(), err = null) {
        this._lastAccessAtMs = now;
        this._rejectedCount += 1;
        return err;
    }

    /**
     * Neutrally release an in-flight probe (e.g. caller abort or local admission rejection)
     * without counting it as either Gateway recovery or Gateway failure.
     */
    releaseNeutral(token = {}, now = this.nowFn()) {
        this._lastAccessAtMs = now;
        const wasProbe = Boolean(token && token.isHalfOpenProbe);
        if (wasProbe) {
            if (this._halfOpenInFlight > 0) this._halfOpenInFlight -= 1;
            if (this._halfOpenDispatched > 0) this._halfOpenDispatched -= 1;
        }
    }

    recordSuccess(token = {}, now = this.nowFn()) {
        this._lastAccessAtMs = now;
        const wasProbe = Boolean(token && token.isHalfOpenProbe);
        if (wasProbe) {
            if (this._halfOpenInFlight > 0) this._halfOpenInFlight -= 1;
            if (this.state === CIRCUIT_STATES.HALF_OPEN) {
                this._halfOpenSuccesses += 1;
                if (this._halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
                    this._transitionToClosed(now);
                }
            }
            return;
        }

        const idx = this._advanceBuckets(now);
        const slot = ((idx % this.bucketCount) + this.bucketCount) % this.bucketCount;
        this._successBuckets[slot] += 1;
        this._windowSuccesses += 1;
        this._consecutiveFailures = 0;
    }

    /**
     * Record execution outcome.
     * - Permanent 4xx / validation / auth errors prove Gateway reachability and do NOT trip the circuit.
     * - HTTP 429 RATE_LIMITED is handled by RateController cooldown; in HALF_OPEN it releases neutrally
     *   without promoting circuit closure or penalizing availability metrics.
     * - Caller aborts release HALF_OPEN probes neutrally.
     */
    recordFailure(err, token = {}, now = this.nowFn()) {
        this._lastAccessAtMs = now;
        const wasProbe = Boolean(token && token.isHalfOpenProbe);
        const isAbort = Boolean(err && err.isAborted && !err.isTimeout);

        if (isAbort) {
            this.releaseNeutral(token, now);
            return;
        }

        const info = classifyAbdmError(err);
        if (info.category === ERROR_CATEGORIES.RATE_LIMITED) {
            this.releaseNeutral(token, now);
            return;
        }

        if (!isAvailabilityFailure(err)) {
            // Gateway responded cleanly with 4xx / validation / auth -> Gateway is reachable
            this.recordSuccess(token, now);
            return;
        }

        if (wasProbe) {
            if (this._halfOpenInFlight > 0) this._halfOpenInFlight -= 1;
            if (this.state === CIRCUIT_STATES.HALF_OPEN) {
                this._transitionToOpen(now);
            }
            return;
        }

        const idx = this._advanceBuckets(now);
        const slot = ((idx % this.bucketCount) + this.bucketCount) % this.bucketCount;
        this._failureBuckets[slot] += 1;
        this._windowFailures += 1;
        this._consecutiveFailures += 1;

        if (this.state === CIRCUIT_STATES.CLOSED) {
            const total = this._windowSuccesses + this._windowFailures;
            const rate = total > 0 ? this._windowFailures / total : 0;
            const trippedByVolume = total >= this.minVolume && this._windowFailures >= this.failureThreshold && rate >= this.failureRateThreshold;
            const trippedByConsecutive = this._consecutiveFailures >= this.consecutiveFailureThreshold;
            if (trippedByVolume || trippedByConsecutive) {
                this._transitionToOpen(now);
            }
        }
    }

    async execute(fn) {
        const token = this.claimExecution();
        try {
            const res = await fn();
            this.recordSuccess(token);
            return res;
        } catch (err) {
            this.recordFailure(err, token);
            throw err;
        }
    }

    snapshot(now = this.nowFn()) {
        const state = this.getState(now);
        this._advanceBuckets(now);
        return {
            key: this.key,
            state,
            windowSuccesses: this._windowSuccesses,
            windowFailures: this._windowFailures,
            consecutiveFailures: this._consecutiveFailures,
            halfOpenInFlight: this._halfOpenInFlight,
            halfOpenSuccesses: this._halfOpenSuccesses,
            tripCount: this._tripCount,
            rejectedCount: this._rejectedCount,
            retryAfterMs: state === CIRCUIT_STATES.OPEN
                ? Math.max(0, this.openDurationMs - (now - this._openedAtMs))
                : 0,
            lastStateChangeAt: new Date(this._lastStateChangeAtMs).toISOString(),
        };
    }

    reset() {
        this._transitionToClosed(this.nowFn(), { trigger: 'RESET' });
        this._tripCount = 0;
        this._rejectedCount = 0;
    }
}

const OVERFLOW_HOST_KEY = 'hip_datapush:_overflow';

function isDynamicHostKey(key) {
    return typeof key === 'string' && key.startsWith('hip_datapush:') && key !== OVERFLOW_HOST_KEY;
}

/**
 * Two-tier CircuitBreakerRegistry:
 *  - `_core`: Pinned, never-evicted core ABDM operation groups + overflow host bucket.
 *  - `_dynamic`: Bounded LRU map exclusively for dynamic third-party `hip_datapush:<host>` origins.
 *    Never evicts OPEN or active HALF_OPEN circuits; routes excess dynamic hosts safely to `_overflow`.
 */
class CircuitBreakerRegistry {
    constructor(options = {}) {
        this.options = options;
        this.maxEntries = Math.max(4, Number(options.maxEntries) || 64);
        this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
        this._core = new Map();
        this._dynamic = new Map();
        this._overflowRoutedCount = 0;
    }

    _touchDynamicLru(cleanKey, breaker) {
        this._dynamic.delete(cleanKey);
        this._dynamic.set(cleanKey, breaker);
    }

    _evictIdleDynamic() {
        const now = this.nowFn();
        for (const [k, b] of this._dynamic.entries()) {
            const st = b.getState(now);
            if (st === CIRCUIT_STATES.CLOSED && b._halfOpenInFlight === 0) {
                this._dynamic.delete(k);
                return true;
            }
        }
        return false;
    }

    _createBreaker(key, perKeyOverrides = {}) {
        return new CircuitBreaker(key, {
            ...this.options,
            ...perKeyOverrides,
            nowFn: this.nowFn,
            onStateChange: this.onStateChange,
        });
    }

    get(key, perKeyOverrides = {}) {
        const cleanKey = String(key || 'default').slice(0, 120);
        if (!isDynamicHostKey(cleanKey)) {
            let breaker = this._core.get(cleanKey);
            if (!breaker) {
                breaker = this._createBreaker(cleanKey, perKeyOverrides);
                this._core.set(cleanKey, breaker);
            }
            return breaker;
        }

        let breaker = this._dynamic.get(cleanKey);
        if (breaker) {
            this._touchDynamicLru(cleanKey, breaker);
            return breaker;
        }

        if (this._dynamic.size >= this.maxEntries) {
            const freed = this._evictIdleDynamic();
            if (!freed) {
                this._overflowRoutedCount += 1;
                return this.get(OVERFLOW_HOST_KEY, perKeyOverrides);
            }
        }

        breaker = this._createBreaker(cleanKey, perKeyOverrides);
        this._dynamic.set(cleanKey, breaker);
        return breaker;
    }

    has(key) {
        const cleanKey = String(key || 'default').slice(0, 120);
        return this._core.has(cleanKey) || this._dynamic.has(cleanKey);
    }

    snapshotAll(now = this.nowFn()) {
        const out = {};
        for (const [k, b] of this._core.entries()) {
            out[k] = b.snapshot(now);
        }
        for (const [k, b] of this._dynamic.entries()) {
            out[k] = b.snapshot(now);
        }
        return out;
    }

    stats() {
        return {
            coreCount: this._core.size,
            dynamicCount: this._dynamic.size,
            maxDynamicEntries: this.maxEntries,
            overflowRoutedCount: this._overflowRoutedCount,
        };
    }

    resetAll() {
        this._core.clear();
        this._dynamic.clear();
        this._overflowRoutedCount = 0;
    }
}

module.exports = {
    CIRCUIT_STATES,
    OVERFLOW_HOST_KEY,
    isDynamicHostKey,
    CircuitBreaker,
    CircuitBreakerRegistry,
    isAvailabilityFailure,
    createCircuitOpenError,
};
