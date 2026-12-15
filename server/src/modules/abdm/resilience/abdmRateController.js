'use strict';
/**
 * abdmRateController.js — Per-operation local admission rate control with fixed-bucket O(1)
 * sliding windows, upstream Retry-After cooldown honoring, and jittered anti-thundering-herd spread.
 */

const { ERROR_CATEGORIES, parseRetryAfterHeader } = require('./abdmResilienceErrors');

function createRateLimitError(key, retryAfterMs, reason = 'RATE_LIMIT_EXCEEDED') {
    const cleanMs = Math.max(0, Math.trunc(Number(retryAfterMs) || 0));
    const waitSec = Math.max(1, Math.ceil(cleanMs / 1000));
    const message = reason === 'UPSTREAM_RETRY_AFTER_COOLDOWN'
        ? `ABDM operation '${key}' is cooling down from upstream Retry-After throttling (retry in ${waitSec}s)`
        : `ABDM operation '${key}' local admission rate limit exceeded (retry in ${waitSec}s)`;
    const err = new Error(message);
    err.code = 'ABDM_RATE_LIMITED';
    err.abdmCode = 'ABDM_RATE_LIMITED';
    err.category = ERROR_CATEGORIES.RATE_LIMITED;
    err.status = 429;
    err.isRateLimited = true;
    err.operationKey = key;
    err.rateReason = reason;
    err.retryAfterMs = cleanMs;
    err.retryable = false;
    return err;
}

class OperationRateLimiter {
    constructor(key, options = {}) {
        this.key = String(key || 'default');
        this.maxRequestsPerWindow = Math.max(1, Math.trunc(Number(options.maxRequestsPerWindow) || 120));
        this.windowMs = Math.max(100, Math.trunc(Number(options.windowMs) || 60000));
        this.maxRetryAfterMs = Math.max(0, Math.trunc(Number(options.maxRetryAfterMs ?? 10000)));
        this.cooldownJitterRatio = Math.min(0.5, Math.max(0, Number(options.cooldownJitterRatio ?? 0.1)));
        this.bucketCount = Math.min(120, Math.max(4, Math.trunc(Number(options.bucketCount) || 60)));
        this.bucketDurationMs = Math.max(10, Math.ceil(this.windowMs / this.bucketCount));
        this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
        this.randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;

        this._buckets = new Int32Array(this.bucketCount);
        this._windowTotal = 0;
        this._lastBucketIdx = null;
        this._cooldownUntilMs = 0;
        this._admittedCount = 0;
        this._rejectedLocalCount = 0;
        this._rejectedCooldownCount = 0;
        this._lastAccessAtMs = this.nowFn();
    }

    _advanceTo(now) {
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
            this._buckets.fill(0);
            this._windowTotal = 0;
        } else {
            for (let step = 1; step <= delta; step += 1) {
                const slot = (((this._lastBucketIdx + step) % this.bucketCount) + this.bucketCount) % this.bucketCount;
                this._windowTotal -= this._buckets[slot];
                this._buckets[slot] = 0;
            }
            if (this._windowTotal < 0) this._windowTotal = 0;
        }
        this._lastBucketIdx = idx;
        return idx;
    }

    /**
     * Read-only pre-check for upstream Retry-After cooldown (never consumes window quota).
     */
    checkCooldown(now = this.nowFn()) {
        this._lastAccessAtMs = now;
        if (this._cooldownUntilMs > now) {
            const remMs = this._cooldownUntilMs - now;
            this._rejectedCooldownCount += 1;
            throw createRateLimitError(this.key, remMs, 'UPSTREAM_RETRY_AFTER_COOLDOWN');
        }
        return { cooledDown: false };
    }

    /**
     * Calculate exact milliseconds until the oldest populated bucket rolls out of the window.
     */
    _computeRetryAfterMs(now) {
        if (this._lastBucketIdx === null || this._windowTotal <= 0) {
            return this.bucketDurationMs;
        }
        const oldestIdx = this._lastBucketIdx - this.bucketCount + 1;
        for (let step = 0; step < this.bucketCount; step += 1) {
            const candidateIdx = oldestIdx + step;
            const slot = ((candidateIdx % this.bucketCount) + this.bucketCount) % this.bucketCount;
            if (this._buckets[slot] > 0) {
                const expiresAtMs = (candidateIdx + this.bucketCount) * this.bucketDurationMs;
                return Math.max(1, expiresAtMs - now);
            }
        }
        return this.bucketDurationMs;
    }

    /**
     * Admit or fail fast with explicit controlled overload error (HTTP 429).
     */
    checkAndConsume(now = this.nowFn()) {
        this._lastAccessAtMs = now;
        if (this._cooldownUntilMs > now) {
            const remMs = this._cooldownUntilMs - now;
            this._rejectedCooldownCount += 1;
            throw createRateLimitError(this.key, remMs, 'UPSTREAM_RETRY_AFTER_COOLDOWN');
        }

        const idx = this._advanceTo(now);
        if (this._windowTotal >= this.maxRequestsPerWindow) {
            this._rejectedLocalCount += 1;
            const retryAfterMs = this._computeRetryAfterMs(now);
            throw createRateLimitError(this.key, retryAfterMs, 'LOCAL_RATE_LIMIT_EXCEEDED');
        }

        const slot = ((idx % this.bucketCount) + this.bucketCount) % this.bucketCount;
        this._buckets[slot] += 1;
        this._windowTotal += 1;
        this._admittedCount += 1;
        return { admitted: true, remaining: Math.max(0, this.maxRequestsPerWindow - this._windowTotal) };
    }

    /**
     * Record upstream HTTP 429 (or Retry-After response) to protect upstream Gateway & desynchronize retries.
     */
    recordUpstreamThrottle({ retryAfterMs = null, headers = null, now = this.nowFn() } = {}) {
        this._lastAccessAtMs = now;
        const parsedMs = Number.isFinite(retryAfterMs)
            ? Math.min(this.maxRetryAfterMs, Math.max(0, retryAfterMs))
            : parseRetryAfterHeader(headers, now, this.maxRetryAfterMs);
        const baseCooldownMs = (parsedMs !== null && parsedMs > 0)
            ? parsedMs
            : Math.min(this.maxRetryAfterMs, 1000);
        if (baseCooldownMs <= 0) return 0;

        const rand = Number(this.randomFn());
        const unit = Number.isFinite(rand) ? Math.min(1, Math.max(0, rand)) : 0.5;
        const jitterMs = Math.trunc(baseCooldownMs * this.cooldownJitterRatio * unit);
        const finalMs = Math.min(this.maxRetryAfterMs > 0 ? this.maxRetryAfterMs : baseCooldownMs + jitterMs, baseCooldownMs + jitterMs);
        this._cooldownUntilMs = Math.max(this._cooldownUntilMs, now + finalMs);
        return finalMs;
    }

    snapshot(now = this.nowFn()) {
        this._advanceTo(now);
        return {
            key: this.key,
            windowMs: this.windowMs,
            maxRequestsPerWindow: this.maxRequestsPerWindow,
            currentInWindow: this._windowTotal,
            cooldownRemainingMs: Math.max(0, this._cooldownUntilMs - now),
            admittedCount: this._admittedCount,
            rejectedLocalCount: this._rejectedLocalCount,
            rejectedCooldownCount: this._rejectedCooldownCount,
        };
    }

    reset() {
        this._buckets.fill(0);
        this._windowTotal = 0;
        this._lastBucketIdx = null;
        this._cooldownUntilMs = 0;
        this._admittedCount = 0;
        this._rejectedLocalCount = 0;
        this._rejectedCooldownCount = 0;
    }
}

const OVERFLOW_HOST_KEY = 'hip_datapush:_overflow';

function isDynamicHostKey(key) {
    return typeof key === 'string' && key.startsWith('hip_datapush:') && key !== OVERFLOW_HOST_KEY;
}

/**
 * Two-tier RateControllerRegistry:
 *  - `_core`: Pinned non-evictable operation rate limiters + `_overflow` bucket.
 *  - `_dynamic`: Bounded LRU map for dynamic `hip_datapush:<host>` origins. Never evicts
 *    active upstream cooldowns or exhausted local windows; routes excess hosts safely to `_overflow`.
 */
class RateControllerRegistry {
    constructor(config = {}, deps = {}) {
        this.config = config;
        this.nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : Date.now;
        this.randomFn = typeof deps.randomFn === 'function' ? deps.randomFn : Math.random;
        this.maxEntries = Math.max(4, Number(config.maxEntries) || 64);
        this._core = new Map();
        this._dynamic = new Map();
        this._overflowRoutedCount = 0;
    }

    _resolvePolicy(key) {
        const clean = String(key || 'default');
        const baseKey = clean.includes(':') ? clean.split(':')[0] : clean;
        const policies = (this.config && this.config.policies) || {};
        return policies[clean] || policies[baseKey] || (this.config && this.config.defaultPolicy) || {};
    }

    _createLimiter(cleanKey, perKeyOverrides = {}) {
        const policy = this._resolvePolicy(cleanKey);
        return new OperationRateLimiter(cleanKey, {
            ...policy,
            maxRetryAfterMs: this.config && this.config.maxRetryAfterMs,
            cooldownJitterRatio: this.config && this.config.cooldownJitterRatio,
            ...perKeyOverrides,
            nowFn: this.nowFn,
            randomFn: this.randomFn,
        });
    }

    _touchDynamicLru(cleanKey, limiter) {
        this._dynamic.delete(cleanKey);
        this._dynamic.set(cleanKey, limiter);
    }

    _evictIdleDynamic() {
        const now = this.nowFn();
        for (const [k, l] of this._dynamic.entries()) {
            l._advanceTo(now);
            const activeCooldown = l._cooldownUntilMs > now;
            const windowExhausted = l._windowTotal >= l.maxRequestsPerWindow;
            if (!activeCooldown && !windowExhausted) {
                this._dynamic.delete(k);
                return true;
            }
        }
        return false;
    }

    get(key, perKeyOverrides = {}) {
        const clean = String(key || 'default').slice(0, 120);
        if (!isDynamicHostKey(clean)) {
            let limiter = this._core.get(clean);
            if (!limiter) {
                limiter = this._createLimiter(clean, perKeyOverrides);
                this._core.set(clean, limiter);
            }
            return limiter;
        }

        let limiter = this._dynamic.get(clean);
        if (limiter) {
            this._touchDynamicLru(clean, limiter);
            return limiter;
        }

        if (this._dynamic.size >= this.maxEntries) {
            const freed = this._evictIdleDynamic();
            if (!freed) {
                this._overflowRoutedCount += 1;
                return this.get(OVERFLOW_HOST_KEY, perKeyOverrides);
            }
        }

        limiter = this._createLimiter(clean, perKeyOverrides);
        this._dynamic.set(clean, limiter);
        return limiter;
    }

    has(key) {
        const clean = String(key || 'default').slice(0, 120);
        return this._core.has(clean) || this._dynamic.has(clean);
    }

    snapshotAll(now = this.nowFn()) {
        const out = {};
        for (const [k, l] of this._core.entries()) {
            out[k] = l.snapshot(now);
        }
        for (const [k, l] of this._dynamic.entries()) {
            out[k] = l.snapshot(now);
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
    OperationRateLimiter,
    RateControllerRegistry,
    createRateLimitError,
};
