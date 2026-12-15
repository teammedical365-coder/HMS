'use strict';
/**
 * abdmBulkhead.js — Per-operation concurrency limits with bounded FIFO queueing,
 * abort-aware queue waiting, queue timeouts, and leak-free permit management.
 */

const { ERROR_CATEGORIES } = require('./abdmResilienceErrors');

function createOverloadError(message, { key, code = 'ABDM_CONCURRENCY_LIMIT', retryAfterMs = 1000 } = {}) {
    const err = new Error(message);
    err.code = code;
    err.abdmCode = code;
    err.category = ERROR_CATEGORIES.CONCURRENCY_LIMIT;
    err.status = 429;
    err.isConcurrencyLimit = true;
    err.operationKey = key;
    err.retryAfterMs = retryAfterMs;
    err.retryable = false;
    return err;
}

function createQueueAbortError(reason) {
    if (reason instanceof Error) {
        reason.isAborted = true;
        return reason;
    }
    if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        const err = new Error(reason.message || 'Queued request aborted');
        err.name = reason.name || 'AbortError';
        err.code = reason.code || 'ABORT_ERR';
        err.status = 499;
        err.isAborted = true;
        return err;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Queued ABDM request cancelled');
    err.code = 'ABORT_ERR';
    err.status = 499;
    err.isAborted = true;
    return err;
}

class Bulkhead {
    constructor(key, options = {}) {
        this.key = String(key || 'default');
        this.maxConcurrent = Math.max(1, Math.trunc(Number(options.maxConcurrent) || 10));
        this.maxQueueSize = Math.max(0, Math.trunc(Number(options.maxQueueSize ?? 20)));
        this.queueTimeoutMs = Math.max(10, Math.trunc(Number(options.queueTimeoutMs ?? 4000)));
        this.setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
        this.clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;

        this._active = 0;
        this._queue = [];
        this._completedCount = 0;
        this._rejectedOverflowCount = 0;
        this._rejectedTimeoutCount = 0;
        this._rejectedAbortCount = 0;
        this._lastAccessAtMs = Date.now();
    }

    _makeRelease() {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this._active = Math.max(0, this._active - 1);
            this._completedCount += 1;
            this._drainNext();
        };
    }

    _drainNext() {
        while (this._active < this.maxConcurrent && this._queue.length > 0) {
            const waiter = this._queue.shift();
            if (!waiter || waiter.settled) continue;
            waiter.cleanup();
            waiter.settled = true;
            this._active += 1;
            waiter.resolve(this._makeRelease());
            return;
        }
    }

    acquire({ signal = null } = {}) {
        this._lastAccessAtMs = Date.now();

        if (signal && signal.aborted) {
            this._rejectedAbortCount += 1;
            return Promise.reject(createQueueAbortError(signal.reason));
        }

        if (this._active < this.maxConcurrent) {
            this._active += 1;
            return Promise.resolve(this._makeRelease());
        }

        if (this.maxQueueSize <= 0 || this._queue.length >= this.maxQueueSize) {
            this._rejectedOverflowCount += 1;
            return Promise.reject(createOverloadError(
                `ABDM operation '${this.key}' concurrency/queue limit reached (active=${this._active}, queued=${this._queue.length})`,
                { key: this.key, code: 'ABDM_CONCURRENCY_LIMIT', retryAfterMs: 1000 }
            ));
        }

        return new Promise((resolve, reject) => {
            const waiter = {
                settled: false,
                resolve,
                reject,
                timer: null,
                onAbort: null,
                cleanup: () => {
                    if (waiter.timer !== null) {
                        this.clearTimeoutFn(waiter.timer);
                        waiter.timer = null;
                    }
                    if (signal && waiter.onAbort && typeof signal.removeEventListener === 'function') {
                        signal.removeEventListener('abort', waiter.onAbort);
                        waiter.onAbort = null;
                    }
                },
            };

            const removeFromQueue = () => {
                const idx = this._queue.indexOf(waiter);
                if (idx !== -1) this._queue.splice(idx, 1);
            };

            waiter.timer = this.setTimeoutFn(() => {
                if (waiter.settled) return;
                waiter.settled = true;
                waiter.cleanup();
                removeFromQueue();
                this._rejectedTimeoutCount += 1;
                reject(createOverloadError(
                    `ABDM operation '${this.key}' queue wait timed out after ${this.queueTimeoutMs}ms`,
                    { key: this.key, code: 'ABDM_QUEUE_TIMEOUT', retryAfterMs: 1000 }
                ));
            }, this.queueTimeoutMs);
            if (waiter.timer && typeof waiter.timer.unref === 'function') waiter.timer.unref();

            if (signal && typeof signal.addEventListener === 'function') {
                waiter.onAbort = () => {
                    if (waiter.settled) return;
                    waiter.settled = true;
                    waiter.cleanup();
                    removeFromQueue();
                    this._rejectedAbortCount += 1;
                    reject(createQueueAbortError(signal.reason || 'Caller cancelled queued ABDM request'));
                };
                signal.addEventListener('abort', waiter.onAbort, { once: true });
            }

            this._queue.push(waiter);
        });
    }

    async run(fn, { signal = null } = {}) {
        const release = await this.acquire({ signal });
        try {
            if (signal && signal.aborted) {
                throw createQueueAbortError(signal.reason || 'Caller aborted ABDM request');
            }
            return await fn();
        } finally {
            release();
        }
    }

    snapshot() {
        return {
            key: this.key,
            active: this._active,
            queued: this._queue.length,
            maxConcurrent: this.maxConcurrent,
            maxQueueSize: this.maxQueueSize,
            queueTimeoutMs: this.queueTimeoutMs,
            completedCount: this._completedCount,
            rejectedOverflowCount: this._rejectedOverflowCount,
            rejectedTimeoutCount: this._rejectedTimeoutCount,
            rejectedAbortCount: this._rejectedAbortCount,
        };
    }
}

const OVERFLOW_HOST_KEY = 'hip_datapush:_overflow';

function isDynamicHostKey(key) {
    return typeof key === 'string' && key.startsWith('hip_datapush:') && key !== OVERFLOW_HOST_KEY;
}

/**
 * Two-tier BulkheadRegistry:
 *  - `_core`: Pinned non-evictable operation bulkheads + overflow dynamic-host bulkhead.
 *  - `_dynamic`: Bounded LRU map for dynamic `hip_datapush:<host>` entries. Never evicts entries
 *    with active permits or waiting queued requests; routes overflow to `_overflow`.
 */
class BulkheadRegistry {
    constructor(config = {}, deps = {}) {
        this.config = config;
        this.deps = deps;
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

    _createBulkhead(cleanKey, perKeyOverrides = {}) {
        const policy = this._resolvePolicy(cleanKey);
        return new Bulkhead(cleanKey, {
            ...policy,
            ...perKeyOverrides,
            setTimeoutFn: this.deps.setTimeoutFn,
            clearTimeoutFn: this.deps.clearTimeoutFn,
        });
    }

    _touchDynamicLru(cleanKey, bh) {
        this._dynamic.delete(cleanKey);
        this._dynamic.set(cleanKey, bh);
    }

    _evictIdleDynamic() {
        for (const [k, bh] of this._dynamic.entries()) {
            if (bh._active === 0 && bh._queue.length === 0) {
                this._dynamic.delete(k);
                return true;
            }
        }
        return false;
    }

    get(key, perKeyOverrides = {}) {
        const clean = String(key || 'default').slice(0, 120);
        if (!isDynamicHostKey(clean)) {
            let bh = this._core.get(clean);
            if (!bh) {
                bh = this._createBulkhead(clean, perKeyOverrides);
                this._core.set(clean, bh);
            }
            return bh;
        }

        let bh = this._dynamic.get(clean);
        if (bh) {
            this._touchDynamicLru(clean, bh);
            return bh;
        }

        if (this._dynamic.size >= this.maxEntries) {
            const freed = this._evictIdleDynamic();
            if (!freed) {
                this._overflowRoutedCount += 1;
                return this.get(OVERFLOW_HOST_KEY, perKeyOverrides);
            }
        }

        bh = this._createBulkhead(clean, perKeyOverrides);
        this._dynamic.set(clean, bh);
        return bh;
    }

    has(key) {
        const clean = String(key || 'default').slice(0, 120);
        return this._core.has(clean) || this._dynamic.has(clean);
    }

    snapshotAll() {
        const out = {};
        for (const [k, bh] of this._core.entries()) {
            out[k] = bh.snapshot();
        }
        for (const [k, bh] of this._dynamic.entries()) {
            out[k] = bh.snapshot();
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
        const clearQueue = (bh) => {
            while (bh._queue.length > 0) {
                const w = bh._queue.shift();
                if (w && !w.settled) {
                    w.settled = true;
                    w.cleanup();
                    w.reject(createQueueAbortError('Bulkhead registry reset'));
                }
            }
        };
        for (const bh of this._core.values()) clearQueue(bh);
        for (const bh of this._dynamic.values()) clearQueue(bh);
        this._core.clear();
        this._dynamic.clear();
        this._overflowRoutedCount = 0;
    }
}

module.exports = {
    Bulkhead,
    BulkheadRegistry,
    createOverloadError,
    createQueueAbortError,
};
