'use strict';
/**
 * abdmTrafficGuard.js — Composable Subphase B traffic protection coordinator combining
 * independent per-operation Circuit Breakers, Rate Control, and Bulkhead/Bounded Queues.
 *
 * Isolation & Admission Guarantees:
 *  - Core ABDM operation keys remain pinned and cannot be evicted by dynamic HIU host bursts.
 *  - Third-party HIU Data Push (`hip_datapush:<normalizedHost>`) is isolated per destination host,
 *    normalizing case and trailing DNS dots, with excess active/open hosts routed safely to `_overflow`.
 *  - Rate window quota (`checkAndConsume`) is consumed ONLY after Bulkhead capacity AND valid
 *    Circuit Breaker admission/probe claim succeed (zero quota burn on overload/queue/probe rejects).
 *  - Upstream Retry-After cooldown is checked read-only before queuing so throttled traffic fails fast.
 */

const { getResilienceConfig } = require('./abdmResilienceConfig');
const { CircuitBreakerRegistry, createCircuitOpenError } = require('./abdmCircuitBreaker');
const { BulkheadRegistry, createQueueAbortError } = require('./abdmBulkhead');
const { RateControllerRegistry } = require('./abdmRateController');
const { ERROR_CATEGORIES, classifyAbdmError, normalizeAbdmError, safeUrlLabel } = require('./abdmResilienceErrors');
const { defaultMonitor } = require('./abdmResilienceMonitor');

function resolveTrafficKey(operationGroup = 'generic', targetUrl = null) {
    const cleanOp = String(operationGroup || 'generic').trim() || 'generic';
    if (cleanOp === 'hip_datapush' && targetUrl) {
        try {
            const parsed = new URL(String(targetUrl));
            const cleanHost = String(parsed.hostname || '')
                .trim()
                .toLowerCase()
                .replace(/^\[|\]$/g, '')
                .replace(/\.+$/, '');
            return cleanHost ? `hip_datapush:${cleanHost}` : 'hip_datapush:unknown_host';
        } catch (_) {
            return 'hip_datapush:unknown_host';
        }
    }
    return cleanOp;
}

class AbdmTrafficGuard {
    constructor({
        config = null,
        nowFn = Date.now,
        randomFn = Math.random,
        setTimeoutFn = setTimeout,
        clearTimeoutFn = clearTimeout,
        monitor = defaultMonitor,
    } = {}) {
        this.config = config || getResilienceConfig();
        this.nowFn = nowFn;
        this.monitor = monitor === undefined ? defaultMonitor : monitor;
        this.circuits = new CircuitBreakerRegistry({
            ...(this.config.circuitBreaker || {}),
            nowFn,
            onStateChange: (evt) => {
                if (this.monitor && typeof this.monitor.recordCircuitTransition === 'function') {
                    this.monitor.recordCircuitTransition(evt);
                }
            },
        });
        this.bulkheads = new BulkheadRegistry(this.config.bulkhead || {}, {
            setTimeoutFn,
            clearTimeoutFn,
        });
        this.rateLimiters = new RateControllerRegistry(this.config.rateControl || {}, {
            nowFn,
            randomFn,
        });
    }

    async execute(fn, {
        operationGroup = 'generic',
        targetUrl = null,
        signal = null,
        requestId = null,
        monitor = undefined,
    } = {}) {
        if (typeof fn !== 'function') {
            throw new Error('AbdmTrafficGuard.execute requires an async fn');
        }
        const activeMonitor = monitor === undefined ? this.monitor : monitor;
        const safeUrl = targetUrl ? safeUrlLabel(targetUrl) : null;
        if (signal && signal.aborted) {
            const abortErr = createQueueAbortError(signal.reason || 'Caller aborted ABDM request');
            if (activeMonitor) {
                activeMonitor.recordGuardRejection({ operationGroup, reason: 'ABORTED', err: abortErr, targetUrl: safeUrl });
            }
            throw abortErr;
        }

        const trafficKey = resolveTrafficKey(operationGroup, targetUrl);
        const cbEnabled = Boolean(this.config.circuitBreaker && this.config.circuitBreaker.enabled !== false);
        const bhEnabled = Boolean(this.config.bulkhead && this.config.bulkhead.enabled !== false);
        const rlEnabled = Boolean(this.config.rateControl && this.config.rateControl.enabled !== false);

        const breaker = cbEnabled ? this.circuits.get(trafficKey) : null;
        const limiter = rlEnabled ? this.rateLimiters.get(trafficKey) : null;
        const bulkhead = bhEnabled ? this.bulkheads.get(trafficKey) : null;

        // 1. Fast pre-check circuit state BEFORE queuing or billing rate budget
        if (breaker) {
            const pre = breaker.canAttempt();
            if (!pre.allowed) {
                const openErr = createCircuitOpenError(breaker.key || trafficKey, pre.retryAfterMs, pre.reason);
                breaker.recordRejected(this.nowFn(), openErr);
                const normOpen = normalizeAbdmError(openErr, { requestId, operationGroup, url: safeUrl });
                if (activeMonitor) {
                    activeMonitor.recordGuardRejection({ operationGroup, trafficKey, reason: 'CIRCUIT_OPEN', err: normOpen, targetUrl: safeUrl });
                }
                throw normOpen;
            }
        }

        // 2. Read-only upstream Retry-After cooldown check BEFORE queuing (no token burned)
        if (limiter) {
            try {
                limiter.checkCooldown();
            } catch (cooldownErr) {
                const normCooldown = normalizeAbdmError(cooldownErr, { requestId, operationGroup, url: safeUrl });
                if (activeMonitor) {
                    activeMonitor.recordGuardRejection({ operationGroup, trafficKey, reason: 'RATE_LIMITED', err: normCooldown, targetUrl: safeUrl });
                }
                throw normCooldown;
            }
        }

        // 3. Acquire bounded bulkhead permit (aborts & queue timeouts never burn rate quota or probes)
        let release = null;
        if (bulkhead) {
            try {
                release = await bulkhead.acquire({ signal });
            } catch (bhErr) {
                const normBh = normalizeAbdmError(bhErr, { requestId, operationGroup, url: safeUrl });
                if (activeMonitor) {
                    activeMonitor.recordGuardRejection({ operationGroup, trafficKey, reason: normBh.code || 'CONCURRENCY_LIMIT', err: normBh, targetUrl: safeUrl });
                }
                throw normBh;
            }
        }
        let probeToken = null;
        let invokedUpstream = false;
        let attemptStartedMs = null;

        try {
            // Re-check abort signal immediately after permit handoff before claiming probe or starting work
            if (signal && signal.aborted) {
                throw createQueueAbortError(signal.reason || 'Caller aborted after permit acquisition');
            }

            // 4. Atomically claim Circuit Breaker / HALF_OPEN probe slot once permit is held
            if (breaker) {
                probeToken = breaker.claimExecution();
            }

            // 5. Consume local rate window quota ONLY after Circuit + Bulkhead admission succeed
            if (limiter) {
                try {
                    limiter.checkAndConsume();
                } catch (rateErr) {
                    if (breaker && probeToken) {
                        breaker.releaseNeutral(probeToken);
                        probeToken = null;
                    }
                    throw rateErr;
                }
            }

            invokedUpstream = true;
            attemptStartedMs = this.nowFn();
            const result = await fn({ trafficKey });
            const durationMs = Math.max(0, this.nowFn() - attemptStartedMs);
            if (breaker) {
                breaker.recordSuccess(probeToken);
            }
            if (activeMonitor) {
                activeMonitor.recordUpstreamAttempt({
                    operationGroup,
                    trafficKey,
                    durationMs,
                    outcome: 'SUCCESS',
                    targetUrl: safeUrl,
                });
            }
            return result;
        } catch (err) {
            const durationMs = attemptStartedMs !== null ? Math.max(0, this.nowFn() - attemptStartedMs) : null;
            const normalized = normalizeAbdmError(err, {
                requestId,
                operationGroup,
                url: safeUrl,
                maxRetryAfterMs: this.config.rateControl && this.config.rateControl.maxRetryAfterMs,
            });
            const cls = classifyAbdmError(normalized, {
                nowMs: this.nowFn(),
                maxRetryAfterMs: this.config.rateControl && this.config.rateControl.maxRetryAfterMs,
            });

            if (invokedUpstream && limiter && (cls.category === ERROR_CATEGORIES.RATE_LIMITED || (cls.httpStatus === 503 && cls.retryAfterMs > 0))) {
                limiter.recordUpstreamThrottle({
                    retryAfterMs: cls.retryAfterMs,
                    headers: normalized.response && normalized.response.headers,
                });
            }
            if (breaker && probeToken) {
                breaker.recordFailure(normalized, probeToken);
            }
            if (activeMonitor) {
                if (invokedUpstream) {
                    activeMonitor.recordUpstreamAttempt({
                        operationGroup,
                        trafficKey,
                        durationMs,
                        outcome: 'FAILURE',
                        errorInfo: cls,
                        err: normalized,
                        targetUrl: safeUrl,
                    });
                } else {
                    activeMonitor.recordGuardRejection({
                        operationGroup,
                        trafficKey,
                        reason: cls.category || normalized.code || 'REJECTED',
                        err: normalized,
                        targetUrl: safeUrl,
                    });
                }
            }
            throw normalized;
        } finally {
            if (release) release();
        }
    }

    snapshot(now = this.nowFn()) {
        return {
            circuits: this.circuits.snapshotAll(now),
            bulkheads: this.bulkheads.snapshotAll(),
            rateLimiters: this.rateLimiters.snapshotAll(now),
            registryStats: {
                circuits: this.circuits.stats(),
                bulkheads: this.bulkheads.stats(),
                rateLimiters: this.rateLimiters.stats(),
            },
        };
    }

    resetAll() {
        this.circuits.resetAll();
        this.bulkheads.resetAll();
        this.rateLimiters.resetAll();
    }
}

module.exports = {
    AbdmTrafficGuard,
    resolveTrafficKey,
};
