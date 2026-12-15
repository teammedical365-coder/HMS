'use strict';
/**
 * abdmResilienceMonitor.js — Bounded-memory, zero-PII passive observability & operational
 * health collector for Medical365 ABDM Resilience Engine (M1, M2, M3, Bridge).
 *
 * Security & Cardinality Guarantees:
 *  - Fixed, bounded operation-group keys only (excess unknown keys collapse to `other`).
 *  - Never accepts patient IDs, ABHA IDs, mobile numbers, consent IDs, tokens, query params,
 *    or patient names as metric labels or event payloads.
 *  - All messages and diagnostics pass through redactSensitiveText() and strip URL queries.
 *  - Bounded ring buffers for latency samples, circuit transitions, and technical events.
 */

const {
    ERROR_CATEGORIES,
    classifyAbdmError,
    redactSensitiveText,
    safeUrlLabel,
} = require('./abdmResilienceErrors');

const MILESTONE_GROUPS = Object.freeze({
    M1: Object.freeze(['gateway_session', 'abha_read', 'abha_otp_write']),
    M2: Object.freeze(['hip_linking', 'hip_sms', 'hip_callbacks', 'hip_datapush']),
    M3: Object.freeze([
        'hiu_consent_query',
        'hiu_consent_write',
        'hiu_consent_ack',
        'hiu_healthinfo_request',
        'hiu_healthinfo_notify',
    ]),
    Bridge: Object.freeze(['bridge_admin_read', 'bridge_admin_write', 'bridge_probe']),
});

const KNOWN_OPERATION_GROUPS = new Set([
    ...MILESTONE_GROUPS.M1,
    ...MILESTONE_GROUPS.M2,
    ...MILESTONE_GROUPS.M3,
    ...MILESTONE_GROUPS.Bridge,
]);

const GROUP_TO_MILESTONE = (() => {
    const map = {};
    for (const [ms, groups] of Object.entries(MILESTONE_GROUPS)) {
        for (const g of groups) {
            map[g] = ms;
        }
    }
    return Object.freeze(map);
})();

const GATEWAY_REACHABILITY_GROUPS = new Set([
    'gateway_session',
    'abha_read',
    'abha_otp_write',
    'hip_linking',
    'hip_sms',
    'hip_callbacks',
    'hiu_consent_query',
    'hiu_consent_write',
    'hiu_consent_ack',
    'hiu_healthinfo_request',
    'hiu_healthinfo_notify',
    'bridge_admin_read',
    'bridge_admin_write',
]);

const MAX_GROUP_BUCKETS = 24;
const DEFAULT_MAX_LATENCY_SAMPLES = 200;
const DEFAULT_MAX_TRANSITIONS = 100;
const DEFAULT_MAX_EVENTS = 100;

function resolveBaseGroup(operationGroup = 'other', trafficKey = null) {
    const raw = String(operationGroup || trafficKey || 'other').trim();
    const base = raw.includes(':') ? raw.split(':')[0] : raw;
    if (KNOWN_OPERATION_GROUPS.has(base)) return base;
    return 'other';
}

function createLatencyTracker(maxSamples = DEFAULT_MAX_LATENCY_SAMPLES) {
    return {
        maxSamples,
        samples: [],
        writeIdx: 0,
        count: 0,
        sumMs: 0,
        minMs: null,
        maxMs: null,
        buckets: {
            le100: 0,
            le250: 0,
            le500: 0,
            le1000: 0,
            le2500: 0,
            le5000: 0,
            gt5000: 0,
        },
    };
}

function recordLatencySample(tracker, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const ms = Math.round(durationMs);
    tracker.count += 1;
    tracker.sumMs += ms;
    tracker.minMs = tracker.minMs === null ? ms : Math.min(tracker.minMs, ms);
    tracker.maxMs = tracker.maxMs === null ? ms : Math.max(tracker.maxMs, ms);

    if (ms <= 100) tracker.buckets.le100 += 1;
    else if (ms <= 250) tracker.buckets.le250 += 1;
    else if (ms <= 500) tracker.buckets.le500 += 1;
    else if (ms <= 1000) tracker.buckets.le1000 += 1;
    else if (ms <= 2500) tracker.buckets.le2500 += 1;
    else if (ms <= 5000) tracker.buckets.le5000 += 1;
    else tracker.buckets.gt5000 += 1;

    if (tracker.samples.length < tracker.maxSamples) {
        tracker.samples.push(ms);
    } else {
        tracker.samples[tracker.writeIdx] = ms;
        tracker.writeIdx = (tracker.writeIdx + 1) % tracker.maxSamples;
    }
}

function computePercentile(sortedAsc, q) {
    if (!sortedAsc.length) return 0;
    const idx = Math.min(
        sortedAsc.length - 1,
        Math.max(0, Math.ceil(q * sortedAsc.length) - 1)
    );
    return sortedAsc[idx];
}

function summarizeLatencyTracker(tracker) {
    if (!tracker || tracker.count === 0) {
        return {
            count: 0,
            avgMs: 0,
            minMs: 0,
            maxMs: 0,
            p50Ms: 0,
            p95Ms: 0,
            p99Ms: 0,
            buckets: { ...tracker.buckets },
        };
    }
    const sorted = [...tracker.samples].sort((a, b) => a - b);
    return {
        count: tracker.count,
        avgMs: Math.round(tracker.sumMs / tracker.count),
        minMs: tracker.minMs ?? 0,
        maxMs: tracker.maxMs ?? 0,
        p50Ms: computePercentile(sorted, 0.5),
        p95Ms: computePercentile(sorted, 0.95),
        p99Ms: computePercentile(sorted, 0.99),
        buckets: { ...tracker.buckets },
    };
}

function createEmptyGroupMetrics(groupName, maxLatencySamples) {
    return {
        operationGroup: groupName,
        milestone: GROUP_TO_MILESTONE[groupName] || 'Other',
        requests: {
            total: 0,
            succeeded: 0,
            failed: 0,
        },
        upstreamAttempts: {
            total: 0,
            succeeded: 0,
            failed: 0,
        },
        retries: {
            attempts: 0,
            exhausted: 0,
            stopReasons: {
                MAX_RETRIES_EXCEEDED: 0,
                RETRY_BUDGET_EXHAUSTED: 0,
                MAX_RETRY_DURATION_EXCEEDED: 0,
                NON_RETRYABLE: 0,
                ABORTED: 0,
                OTHER: 0,
            },
        },
        failures: {
            timeout: 0,
            connectTimeout: 0,
            responseTimeout: 0,
            connectionFailure: 0,
            preConnectFailure: 0,
            gatewayUnavailable: 0,
            rateLimited: 0,
            circuitOpen: 0,
            concurrencyRejected: 0,
            queueTimeout: 0,
            aborted: 0,
            authError: 0,
            validationError: 0,
            duplicateRequest: 0,
            other: 0,
        },
        latency: createLatencyTracker(maxLatencySamples),
        lastActivityAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCode: null,
        lastErrorCategory: null,
    };
}

function sanitizeEventMessage(raw) {
    const clean = redactSensitiveText(raw || '', 220);
    return clean || null;
}

function pushBoundedRing(arr, item, maxLen) {
    arr.push(item);
    if (arr.length > maxLen) {
        arr.splice(0, arr.length - maxLen);
    }
}

function parseIsoMs(iso) {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
}

class AbdmResilienceMonitor {
    constructor({
        nowFn = Date.now,
        maxLatencySamples = DEFAULT_MAX_LATENCY_SAMPLES,
        maxTransitions = DEFAULT_MAX_TRANSITIONS,
        maxEvents = DEFAULT_MAX_EVENTS,
    } = {}) {
        this.nowFn = typeof nowFn === 'function' ? nowFn : Date.now;
        this.maxLatencySamples = Math.max(20, Math.trunc(Number(maxLatencySamples) || DEFAULT_MAX_LATENCY_SAMPLES));
        this.maxTransitions = Math.max(10, Math.trunc(Number(maxTransitions) || DEFAULT_MAX_TRANSITIONS));
        this.maxEvents = Math.max(10, Math.trunc(Number(maxEvents) || DEFAULT_MAX_EVENTS));
        this._startedAtMs = this.nowFn();
        this._snapshotSources = new Map();
        this._groups = new Map();
        this._circuitTransitions = [];
        this._recentEvents = [];
        this._gatewayState = {
            lastSuccessfulGatewayCheckAt: null,
            lastAttemptAt: null,
            lastFailureAt: null,
            lastFailureCode: null,
            lastFailureCategory: null,
            consecutiveAvailabilityFailures: 0,
            externalAttemptCount: 0,
            externalSuccessCount: 0,
        };
    }

    registerSnapshotSource(sourceName, getterFn) {
        const cleanName = String(sourceName || '').trim();
        if (!cleanName || typeof getterFn !== 'function') return;
        this._snapshotSources.set(cleanName, getterFn);
    }

    _getOrCreateGroup(operationGroup, trafficKey = null) {
        const group = resolveBaseGroup(operationGroup, trafficKey);
        let entry = this._groups.get(group);
        if (entry) return entry;
        const resolvedKey = (!KNOWN_OPERATION_GROUPS.has(group) && this._groups.size >= MAX_GROUP_BUCKETS)
            ? 'other'
            : group;
        entry = this._groups.get(resolvedKey);
        if (!entry) {
            entry = createEmptyGroupMetrics(resolvedKey, this.maxLatencySamples);
            this._groups.set(resolvedKey, entry);
        }
        return entry;
    }

    _pushEvent(evt) {
        pushBoundedRing(this._recentEvents, {
            timestamp: new Date(this.nowFn()).toISOString(),
            type: evt.type || 'RESILIENCE_EVENT',
            severity: evt.severity || 'INFO',
            milestone: evt.milestone || 'Other',
            operationGroup: evt.operationGroup || 'other',
            code: evt.code || null,
            category: evt.category || null,
            targetOrigin: evt.targetUrl ? safeUrlLabel(evt.targetUrl) : null,
            message: sanitizeEventMessage(evt.message),
        }, this.maxEvents);
    }

    _classifyFailureBucket(g, err, info) {
        const cat = (info && info.category) || (err && err.category) || ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR;
        if (err && err.isQueueTimeout) {
            g.failures.queueTimeout += 1;
            g.failures.timeout += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.CIRCUIT_OPEN) {
            g.failures.circuitOpen += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.CONCURRENCY_LIMIT) {
            g.failures.concurrencyRejected += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.RATE_LIMITED) {
            g.failures.rateLimited += 1;
            return;
        }
        if (err && err.isAborted && !err.isTimeout) {
            g.failures.aborted += 1;
            return;
        }
        if ((info && info.isTimeout) || (err && err.isTimeout)) {
            g.failures.timeout += 1;
            if ((err && err.isConnectTimeout) || (info && info.isPreConnectFailure)) {
                g.failures.connectTimeout += 1;
                g.failures.connectionFailure += 1;
                g.failures.preConnectFailure += 1;
            } else {
                g.failures.responseTimeout += 1;
            }
            return;
        }
        if (cat === ERROR_CATEGORIES.NETWORK_ERROR) {
            g.failures.connectionFailure += 1;
            if ((info && info.isPreConnectFailure) || (err && err.isPreConnectFailure)) {
                g.failures.preConnectFailure += 1;
            }
            return;
        }
        if (cat === ERROR_CATEGORIES.GATEWAY_UNAVAILABLE) {
            g.failures.gatewayUnavailable += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.AUTHENTICATION_ERROR || cat === ERROR_CATEGORIES.AUTHORIZATION_ERROR) {
            g.failures.authError += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.VALIDATION_ERROR) {
            g.failures.validationError += 1;
            return;
        }
        if (cat === ERROR_CATEGORIES.DUPLICATE_REQUEST) {
            g.failures.duplicateRequest += 1;
            return;
        }
        g.failures.other += 1;
    }

    recordUpstreamAttempt({
        operationGroup = 'other',
        trafficKey = null,
        durationMs = null,
        outcome = 'SUCCESS',
        errorInfo = null,
        err = null,
        targetUrl = null,
    } = {}) {
        try {
            const g = this._getOrCreateGroup(operationGroup, trafficKey);
            const isGatewayGroup = GATEWAY_REACHABILITY_GROUPS.has(g.operationGroup);
            const nowIso = new Date(this.nowFn()).toISOString();
            g.lastActivityAt = nowIso;
            g.upstreamAttempts.total += 1;
            if (isGatewayGroup) {
                this._gatewayState.lastAttemptAt = nowIso;
                this._gatewayState.externalAttemptCount += 1;
            }

            if (Number.isFinite(durationMs) && durationMs >= 0) {
                recordLatencySample(g.latency, durationMs);
            }

            if (outcome === 'SUCCESS') {
                g.upstreamAttempts.succeeded += 1;
                g.lastSuccessAt = nowIso;
                if (isGatewayGroup) {
                    this._gatewayState.lastSuccessfulGatewayCheckAt = nowIso;
                    this._gatewayState.externalSuccessCount += 1;
                    this._gatewayState.consecutiveAvailabilityFailures = 0;
                }
                return;
            }

            g.upstreamAttempts.failed += 1;
            const info = errorInfo || (err ? classifyAbdmError(err) : { category: ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR });
            const code = (err && (err.abdmCode || err.code)) || (info && info.abdmCode) || null;
            this._classifyFailureBucket(g, err, info);
            g.lastFailureAt = nowIso;
            g.lastErrorCode = code ? String(code).slice(0, 64) : null;
            g.lastErrorCategory = info.category || null;

            const isGatewayAvailFailure = (
                info.category === ERROR_CATEGORIES.GATEWAY_TIMEOUT ||
                info.category === ERROR_CATEGORIES.GATEWAY_UNAVAILABLE ||
                info.category === ERROR_CATEGORIES.NETWORK_ERROR
            );
            const isCleanGatewayResponse = !isGatewayAvailFailure && (err && (err.response || (err.status >= 400 && err.status < 500)));

            if (isGatewayGroup) {
                if (isCleanGatewayResponse) {
                    // 4xx JSON from Gateway proves network + Gateway reachability
                    this._gatewayState.lastSuccessfulGatewayCheckAt = nowIso;
                    this._gatewayState.consecutiveAvailabilityFailures = 0;
                } else if (isGatewayAvailFailure) {
                    this._gatewayState.lastFailureAt = nowIso;
                    this._gatewayState.lastFailureCode = g.lastErrorCode;
                    this._gatewayState.lastFailureCategory = info.category;
                    this._gatewayState.consecutiveAvailabilityFailures += 1;
                }
            }

            this._pushEvent({
                type: 'UPSTREAM_FAILURE',
                severity: isGatewayAvailFailure ? 'ERROR' : 'WARN',
                milestone: g.milestone,
                operationGroup: g.operationGroup,
                code: g.lastErrorCode,
                category: info.category,
                targetUrl,
                message: (err && err.message) || `${g.operationGroup} upstream failure (${info.category})`,
            });
        } catch (_) {
            // Never let passive telemetry throw into caller path
        }
    }

    recordGuardRejection({
        operationGroup = 'other',
        trafficKey = null,
        reason = 'REJECTED',
        err = null,
        targetUrl = null,
    } = {}) {
        try {
            const g = this._getOrCreateGroup(operationGroup, trafficKey);
            const nowIso = new Date(this.nowFn()).toISOString();
            g.lastActivityAt = nowIso;
            const info = err ? classifyAbdmError(err) : { category: ERROR_CATEGORIES.CONCURRENCY_LIMIT };
            const code = (err && (err.abdmCode || err.code)) || reason;
            this._classifyFailureBucket(g, err, info);
            g.lastFailureAt = nowIso;
            g.lastErrorCode = code ? String(code).slice(0, 64) : null;
            g.lastErrorCategory = info.category || reason;

            this._pushEvent({
                type: 'GUARD_REJECTION',
                severity: 'WARN',
                milestone: g.milestone,
                operationGroup: g.operationGroup,
                code: g.lastErrorCode,
                category: info.category,
                targetUrl,
                message: (err && err.message) || `${g.operationGroup} rejected by guard (${reason})`,
            });
        } catch (_) {}
    }

    recordRetryScheduled({
        operationGroup = 'other',
        method = 'GET',
        attempt = 1,
        delayMs = 0,
        reason = null,
    } = {}) {
        try {
            const g = this._getOrCreateGroup(operationGroup);
            g.retries.attempts += 1;
            this._pushEvent({
                type: 'RETRY_SCHEDULED',
                severity: 'INFO',
                milestone: g.milestone,
                operationGroup: g.operationGroup,
                code: reason || 'RETRY',
                message: `${String(method).toUpperCase()} attempt #${attempt} failed; retry in ${Math.round(delayMs || 0)}ms (${reason || 'transient'})`,
            });
        } catch (_) {}
    }

    recordLogicalRequest({
        operationGroup = 'other',
        outcome = 'SUCCESS',
        attempts = 1,
        retryStopReason = null,
        err = null,
    } = {}) {
        try {
            const g = this._getOrCreateGroup(operationGroup);
            const nowIso = new Date(this.nowFn()).toISOString();
            g.requests.total += 1;
            g.lastActivityAt = nowIso;
            if (outcome === 'SUCCESS') {
                g.requests.succeeded += 1;
                g.lastSuccessAt = nowIso;
                return;
            }
            g.requests.failed += 1;
            const stop = String(retryStopReason || (err && err.retryStopReason) || 'NON_RETRYABLE');
            if (stop === 'RETRY_BUDGET_EXHAUSTED' || stop === 'MAX_RETRIES_EXCEEDED' || stop === 'MAX_RETRY_DURATION_EXCEEDED') {
                g.retries.exhausted += 1;
                g.retries.stopReasons[stop] = (g.retries.stopReasons[stop] || 0) + 1;
                this._pushEvent({
                    type: 'RETRY_EXHAUSTED',
                    severity: 'WARN',
                    milestone: g.milestone,
                    operationGroup: g.operationGroup,
                    code: stop,
                    message: `${g.operationGroup} retry stopped after ${attempts} attempt(s): ${stop}`,
                });
            } else if (stop === 'NON_RETRYABLE' || stop === 'ABORTED') {
                g.retries.stopReasons[stop] = (g.retries.stopReasons[stop] || 0) + 1;
            } else {
                g.retries.stopReasons.OTHER += 1;
            }
        } catch (_) {}
    }

    recordCircuitTransition({
        key = 'default',
        fromState = 'CLOSED',
        toState = 'OPEN',
        consecutiveFailures = 0,
        tripCount = 0,
        trigger = null,
        timestamp = null,
    } = {}) {
        try {
            const group = resolveBaseGroup(key);
            const milestone = GROUP_TO_MILESTONE[group] || 'Other';
            const ts = timestamp || new Date(this.nowFn()).toISOString();
            const entry = {
                timestamp: ts,
                key: String(key || 'default').slice(0, 120),
                operationGroup: group,
                milestone,
                fromState,
                toState,
                consecutiveFailures: Number(consecutiveFailures) || 0,
                tripCount: Number(tripCount) || 0,
                trigger: trigger || null,
            };
            pushBoundedRing(this._circuitTransitions, entry, this.maxTransitions);
            this._pushEvent({
                type: 'CIRCUIT_TRANSITION',
                severity: toState === 'OPEN' ? 'ERROR' : (toState === 'HALF_OPEN' ? 'WARN' : 'INFO'),
                milestone,
                operationGroup: group,
                code: `CIRCUIT_${toState}`,
                message: `Circuit '${entry.key}' transitioned ${fromState} -> ${toState} (failures=${entry.consecutiveFailures}, trips=${entry.tripCount})`,
            });
        } catch (_) {}
    }

    recordGatewayVerification({
        reachable = false,
        status = null,
        operationGroup = 'bridge_probe',
        message = null,
        timestamp = null,
    } = {}) {
        try {
            const nowIso = timestamp || new Date(this.nowFn()).toISOString();
            this._gatewayState.lastAttemptAt = nowIso;
            if (reachable) {
                this._gatewayState.lastSuccessfulGatewayCheckAt = nowIso;
                this._gatewayState.consecutiveAvailabilityFailures = 0;
            } else {
                this._gatewayState.lastFailureAt = nowIso;
                this._gatewayState.lastFailureCode = status ? `HTTP_${status}` : 'UNREACHABLE';
                this._gatewayState.consecutiveAvailabilityFailures += 1;
            }
            const g = this._getOrCreateGroup(operationGroup);
            this._pushEvent({
                type: 'GATEWAY_VERIFICATION',
                severity: reachable ? 'INFO' : 'WARN',
                milestone: g.milestone,
                operationGroup: g.operationGroup,
                code: reachable ? 'GATEWAY_REACHABLE' : 'GATEWAY_UNREACHABLE',
                message: message || (reachable ? 'Gateway verification succeeded' : 'Gateway verification failed'),
            });
        } catch (_) {}
    }

    _collectSourcesSnapshot(now) {
        const circuitsItems = [];
        const bulkheadsItems = [];
        const rateLimitersItems = [];
        const retryBudgetsBySource = {};
        let totalBudgetReqs = 0;
        let totalBudgetRetries = 0;

        for (const [sourceName, getter] of this._snapshotSources.entries()) {
            let snap = null;
            try {
                snap = getter(now);
            } catch (_) {
                snap = null;
            }
            if (!snap || typeof snap !== 'object') continue;

            const tg = snap.trafficGuard || {};
            if (tg.circuits && typeof tg.circuits === 'object') {
                for (const [key, item] of Object.entries(tg.circuits)) {
                    const baseGroup = resolveBaseGroup(key);
                    circuitsItems.push({
                        source: sourceName,
                        key,
                        operationGroup: baseGroup,
                        milestone: GROUP_TO_MILESTONE[baseGroup] || 'Other',
                        ...item,
                    });
                }
            }
            if (tg.bulkheads && typeof tg.bulkheads === 'object') {
                for (const [key, item] of Object.entries(tg.bulkheads)) {
                    const baseGroup = resolveBaseGroup(key);
                    bulkheadsItems.push({
                        source: sourceName,
                        key,
                        operationGroup: baseGroup,
                        milestone: GROUP_TO_MILESTONE[baseGroup] || 'Other',
                        ...item,
                    });
                }
            }
            if (tg.rateLimiters && typeof tg.rateLimiters === 'object') {
                for (const [key, item] of Object.entries(tg.rateLimiters)) {
                    const baseGroup = resolveBaseGroup(key);
                    rateLimitersItems.push({
                        source: sourceName,
                        key,
                        operationGroup: baseGroup,
                        milestone: GROUP_TO_MILESTONE[baseGroup] || 'Other',
                        ...item,
                    });
                }
            }
            if (snap.retryBudget && typeof snap.retryBudget === 'object') {
                retryBudgetsBySource[sourceName] = { ...snap.retryBudget };
                totalBudgetReqs += Number(snap.retryBudget.requestsInWindow) || 0;
                totalBudgetRetries += Number(snap.retryBudget.retriesInWindow) || 0;
            }
        }

        const circuitSummary = circuitsItems.reduce((acc, c) => {
            acc.total += 1;
            if (c.state === 'OPEN') acc.open += 1;
            else if (c.state === 'HALF_OPEN') acc.halfOpen += 1;
            else acc.closed += 1;
            acc.totalTrips += Number(c.tripCount) || 0;
            acc.totalRejected += Number(c.rejectedCount) || 0;
            return acc;
        }, { total: 0, closed: 0, open: 0, halfOpen: 0, totalTrips: 0, totalRejected: 0 });

        const bulkheadSummary = bulkheadsItems.reduce((acc, b) => {
            acc.totalActive += Number(b.active) || 0;
            acc.totalQueued += Number(b.queued) || 0;
            acc.totalCompleted += Number(b.completedCount) || 0;
            acc.totalRejectedOverflow += Number(b.rejectedOverflowCount) || 0;
            acc.totalRejectedTimeout += Number(b.rejectedTimeoutCount) || 0;
            acc.totalRejectedAbort += Number(b.rejectedAbortCount) || 0;
            return acc;
        }, {
            totalActive: 0,
            totalQueued: 0,
            totalCompleted: 0,
            totalRejectedOverflow: 0,
            totalRejectedTimeout: 0,
            totalRejectedAbort: 0,
        });

        const rateSummary = rateLimitersItems.reduce((acc, r) => {
            acc.totalAdmitted += Number(r.admittedCount) || 0;
            acc.totalRejectedLocal += Number(r.rejectedLocalCount) || 0;
            acc.totalRejectedCooldown += Number(r.rejectedCooldownCount) || 0;
            const cooldownRem = Number(r.cooldownRemainingMs) || 0;
            if (cooldownRem > 0) {
                acc.activeCooldownCount += 1;
                acc.maxCooldownRemainingMs = Math.max(acc.maxCooldownRemainingMs, cooldownRem);
            }
            return acc;
        }, {
            totalAdmitted: 0,
            totalRejectedLocal: 0,
            totalRejectedCooldown: 0,
            activeCooldownCount: 0,
            maxCooldownRemainingMs: 0,
        });

        return {
            circuitBreakers: {
                summary: circuitSummary,
                items: circuitsItems,
                recentTransitions: [...this._circuitTransitions].reverse(),
            },
            bulkheads: {
                summary: bulkheadSummary,
                items: bulkheadsItems,
            },
            rateLimiting: {
                summary: rateSummary,
                items: rateLimitersItems,
            },
            retryBudgets: {
                bySource: retryBudgetsBySource,
                totalRequestsInWindow: totalBudgetReqs,
                totalRetriesInWindow: totalBudgetRetries,
            },
        };
    }

    _buildMilestoneHealth({ byGroup, sourcesSnap, m3Enabled = null, outboundBlocked = false }) {
        const out = {};
        for (const [milestone, groups] of Object.entries(MILESTONE_GROUPS)) {
            const isEnabled = milestone === 'M3' ? (m3Enabled !== false) : true;
            let requestsTotal = 0;
            let succeededCount = 0;
            let failureCount = 0;
            let timeoutCount = 0;
            let retryAttempts = 0;
            let retryExhausted = 0;
            let openCircuits = 0;
            let halfOpenCircuits = 0;
            let activeCooldowns = 0;
            let lastSuccessMs = 0;
            let lastFailureMs = 0;
            let latencyCount = 0;
            let weightedLatencySum = 0;
            let maxP95Ms = 0;

            for (const gName of groups) {
                const gm = byGroup[gName];
                if (!gm) continue;
                requestsTotal += Math.max(gm.requests.total, gm.upstreamAttempts.total);
                succeededCount += Math.max(gm.requests.succeeded, gm.upstreamAttempts.succeeded);
                failureCount += Math.max(gm.requests.failed, gm.upstreamAttempts.failed);
                timeoutCount += gm.failures.timeout;
                retryAttempts += gm.retries.attempts;
                retryExhausted += gm.retries.exhausted;
                lastSuccessMs = Math.max(lastSuccessMs, parseIsoMs(gm.lastSuccessAt));
                lastFailureMs = Math.max(lastFailureMs, parseIsoMs(gm.lastFailureAt));
                if (gm.latency.count > 0) {
                    latencyCount += gm.latency.count;
                    weightedLatencySum += gm.latency.avgMs * gm.latency.count;
                    maxP95Ms = Math.max(maxP95Ms, gm.latency.p95Ms);
                }
            }

            for (const cb of sourcesSnap.circuitBreakers.items) {
                if (cb.milestone !== milestone) continue;
                if (cb.state === 'OPEN') openCircuits += 1;
                else if (cb.state === 'HALF_OPEN') halfOpenCircuits += 1;
            }
            for (const rl of sourcesSnap.rateLimiting.items) {
                if (rl.milestone !== milestone) continue;
                if ((Number(rl.cooldownRemainingMs) || 0) > 0) activeCooldowns += 1;
            }

            let status = 'IDLE';
            let reason = 'No outbound traffic recorded yet in current runtime window';
            if (!isEnabled) {
                status = 'DISABLED';
                reason = `${milestone} workflows are disabled in runtime configuration`;
            } else if (outboundBlocked) {
                status = 'OUTBOUND_BLOCKED';
                reason = 'Outbound ABDM HTTP guard is blocking external Gateway traffic';
            } else if (openCircuits > 0) {
                status = 'UNHEALTHY';
                reason = `${openCircuits} circuit breaker(s) currently OPEN`;
            } else if (halfOpenCircuits > 0 || activeCooldowns > 0) {
                status = 'DEGRADED';
                reason = halfOpenCircuits > 0
                    ? `${halfOpenCircuits} circuit breaker(s) recovering in HALF_OPEN state`
                    : `${activeCooldowns} operation(s) in upstream Retry-After cooldown`;
            } else if (requestsTotal > 0) {
                const failureRate = failureCount / requestsTotal;
                if (failureCount > 0 && lastFailureMs >= lastSuccessMs && failureRate >= 0.5) {
                    status = 'DEGRADED';
                    reason = `Elevated recent failures (${failureCount}/${requestsTotal} failed)`;
                } else {
                    status = 'HEALTHY';
                    reason = 'Operations completing normally';
                }
            }

            out[milestone] = {
                milestone,
                enabled: isEnabled,
                status,
                reason,
                requestsTotal,
                succeededCount,
                failureCount,
                timeoutCount,
                retryAttempts,
                retryExhausted,
                openCircuits,
                halfOpenCircuits,
                activeCooldowns,
                avgLatencyMs: latencyCount > 0 ? Math.round(weightedLatencySum / latencyCount) : 0,
                p95LatencyMs: maxP95Ms,
                lastSuccessAt: lastSuccessMs > 0 ? new Date(lastSuccessMs).toISOString() : null,
                lastFailureAt: lastFailureMs > 0 ? new Date(lastFailureMs).toISOString() : null,
            };
        }
        return out;
    }

    _resolveGatewayReachability({ sourcesSnap, outboundBlocked = false }) {
        if (outboundBlocked) {
            return {
                status: 'OUTBOUND_BLOCKED',
                verifiedReachable: false,
                reason: 'Outbound ABDM requests are blocked locally via ABDM_BLOCK_OUTBOUND',
                lastSuccessfulGatewayCheckAt: this._gatewayState.lastSuccessfulGatewayCheckAt,
                lastAttemptAt: this._gatewayState.lastAttemptAt,
                lastFailureAt: this._gatewayState.lastFailureAt,
                lastFailureCode: this._gatewayState.lastFailureCode,
                consecutiveAvailabilityFailures: this._gatewayState.consecutiveAvailabilityFailures,
            };
        }

        const coreOpen = sourcesSnap.circuitBreakers.items.filter(
            (c) => c.state === 'OPEN' && c.operationGroup !== 'hip_datapush'
        ).length;
        const coreHalfOpen = sourcesSnap.circuitBreakers.items.filter(
            (c) => c.state === 'HALF_OPEN' && c.operationGroup !== 'hip_datapush'
        ).length;

        const lastSuccessMs = parseIsoMs(this._gatewayState.lastSuccessfulGatewayCheckAt);
        const lastFailMs = parseIsoMs(this._gatewayState.lastFailureAt);

        let status = 'UNVERIFIED';
        let reason = 'No outbound ABDM Gateway call or verification probe has completed in this runtime';
        if (coreOpen > 0) {
            status = 'UNREACHABLE';
            reason = `${coreOpen} core ABDM circuit breaker(s) are OPEN due to upstream availability failures`;
        } else if (lastFailMs > lastSuccessMs && this._gatewayState.consecutiveAvailabilityFailures > 0) {
            status = lastSuccessMs > 0 ? 'DEGRADED' : 'UNREACHABLE';
            reason = `Latest external ABDM attempt failed (${this._gatewayState.lastFailureCode || this._gatewayState.lastFailureCategory || 'UPSTREAM_ERROR'})`;
        } else if (coreHalfOpen > 0 || sourcesSnap.rateLimiting.summary.activeCooldownCount > 0) {
            status = 'DEGRADED';
            reason = coreHalfOpen > 0
                ? 'Core Gateway circuit is recovering (HALF_OPEN)'
                : 'Upstream rate-limit Retry-After cooldown is active';
        } else if (lastSuccessMs > 0) {
            status = 'VERIFIED_REACHABLE';
            reason = 'External ABDM Gateway responded cleanly to the most recent verified attempt';
        }

        return {
            status,
            verifiedReachable: status === 'VERIFIED_REACHABLE',
            reason,
            lastSuccessfulGatewayCheckAt: this._gatewayState.lastSuccessfulGatewayCheckAt,
            lastAttemptAt: this._gatewayState.lastAttemptAt,
            lastFailureAt: this._gatewayState.lastFailureAt,
            lastFailureCode: this._gatewayState.lastFailureCode,
            consecutiveAvailabilityFailures: this._gatewayState.consecutiveAvailabilityFailures,
        };
    }

    getSnapshot({ m3Enabled = null, outboundBlocked = false, now = this.nowFn() } = {}) {
        const sourcesSnap = this._collectSourcesSnapshot(now);
        const byOperationGroup = {};
        const totals = {
            requests: 0,
            succeeded: 0,
            failed: 0,
            upstreamAttempts: 0,
            retryAttempts: 0,
            retryExhausted: 0,
            timeoutCount: 0,
            connectTimeoutCount: 0,
            responseTimeoutCount: 0,
            connectionFailureCount: 0,
            preConnectFailureCount: 0,
            gatewayUnavailableCount: 0,
            rateLimitRejections: 0,
            circuitOpenRejections: 0,
            concurrencyRejections: 0,
            queueTimeoutCount: 0,
            abortedCount: 0,
        };

        const orderedGroups = [...KNOWN_OPERATION_GROUPS];
        for (const k of this._groups.keys()) {
            if (!KNOWN_OPERATION_GROUPS.has(k)) orderedGroups.push(k);
        }

        for (const gKey of orderedGroups) {
            const raw = this._groups.get(gKey) || createEmptyGroupMetrics(gKey, this.maxLatencySamples);
            const latency = summarizeLatencyTracker(raw.latency);
            byOperationGroup[gKey] = {
                operationGroup: raw.operationGroup,
                milestone: raw.milestone,
                requests: { ...raw.requests },
                upstreamAttempts: { ...raw.upstreamAttempts },
                retries: {
                    attempts: raw.retries.attempts,
                    exhausted: raw.retries.exhausted,
                    stopReasons: { ...raw.retries.stopReasons },
                },
                failures: { ...raw.failures },
                latency,
                lastActivityAt: raw.lastActivityAt,
                lastSuccessAt: raw.lastSuccessAt,
                lastFailureAt: raw.lastFailureAt,
                lastErrorCode: raw.lastErrorCode,
                lastErrorCategory: raw.lastErrorCategory,
            };

            totals.requests += raw.requests.total;
            totals.succeeded += raw.requests.succeeded;
            totals.failed += raw.requests.failed;
            totals.upstreamAttempts += raw.upstreamAttempts.total;
            totals.retryAttempts += raw.retries.attempts;
            totals.retryExhausted += raw.retries.exhausted;
            totals.timeoutCount += raw.failures.timeout;
            totals.connectTimeoutCount += raw.failures.connectTimeout;
            totals.responseTimeoutCount += raw.failures.responseTimeout;
            totals.connectionFailureCount += raw.failures.connectionFailure;
            totals.preConnectFailureCount += raw.failures.preConnectFailure;
            totals.gatewayUnavailableCount += raw.failures.gatewayUnavailable;
            totals.rateLimitRejections += raw.failures.rateLimited;
            totals.circuitOpenRejections += raw.failures.circuitOpen;
            totals.concurrencyRejections += raw.failures.concurrencyRejected;
            totals.queueTimeoutCount += raw.failures.queueTimeout;
            totals.abortedCount += raw.failures.aborted;
        }

        const milestones = this._buildMilestoneHealth({
            byGroup: byOperationGroup,
            sourcesSnap,
            m3Enabled,
            outboundBlocked,
        });
        const gatewayReachability = this._resolveGatewayReachability({
            sourcesSnap,
            outboundBlocked,
        });

        return {
            generatedAt: new Date(now).toISOString(),
            uptimeSeconds: Math.max(0, Math.floor((now - this._startedAtMs) / 1000)),
            localProcessHealth: {
                status: 'HEALTHY',
                uptimeSeconds: Math.max(0, Math.floor((now - this._startedAtMs) / 1000)),
            },
            gatewayReachability,
            totals,
            byOperationGroup,
            milestones,
            ...sourcesSnap,
            recentEvents: [...this._recentEvents].reverse(),
            bounds: {
                maxOperationGroups: MAX_GROUP_BUCKETS,
                maxLatencySamplesPerGroup: this.maxLatencySamples,
                maxTransitions: this.maxTransitions,
                maxEvents: this.maxEvents,
            },
        };
    }

    /**
     * Tenant-safe summary for Hospital/Clinic Admins: omits platform URLs, third-party host keys,
     * raw gateway error texts, cross-tenant event streams, and internal configuration fields.
     */
    getSanitizedTenantSummary({ m3Enabled = null, outboundBlocked = false, now = this.nowFn() } = {}) {
        const snap = this.getSnapshot({ m3Enabled, outboundBlocked, now });
        const safeMilestones = {};
        for (const [k, m] of Object.entries(snap.milestones)) {
            safeMilestones[k] = {
                milestone: m.milestone,
                enabled: m.enabled,
                status: m.status,
                anyCircuitOpen: m.openCircuits > 0,
                lastSuccessAt: m.lastSuccessAt,
            };
        }
        return {
            generatedAt: snap.generatedAt,
            localProcessHealth: {
                status: snap.localProcessHealth.status,
            },
            gatewayReachability: {
                status: snap.gatewayReachability.status,
                verifiedReachable: snap.gatewayReachability.verifiedReachable,
                lastSuccessfulGatewayCheckAt: snap.gatewayReachability.lastSuccessfulGatewayCheckAt,
            },
            anyCircuitOpen: snap.circuitBreakers.summary.open > 0,
            milestones: safeMilestones,
        };
    }

    /**
     * Minimal public-safe indicator for unauthenticated liveness endpoints (never leaks internals).
     */
    getPublicSafeSummary({ m3Enabled = null, outboundBlocked = false, now = this.nowFn() } = {}) {
        const snap = this.getSnapshot({ m3Enabled, outboundBlocked, now });
        const anyOpen = snap.circuitBreakers.summary.open > 0;
        return {
            localRuntimeInitialized: true,
            anyCircuitOpen: anyOpen,
            gatewayReachability: snap.gatewayReachability.status,
        };
    }

    reset() {
        this._startedAtMs = this.nowFn();
        this._groups.clear();
        this._circuitTransitions = [];
        this._recentEvents = [];
        this._gatewayState = {
            lastSuccessfulGatewayCheckAt: null,
            lastAttemptAt: null,
            lastFailureAt: null,
            lastFailureCode: null,
            lastFailureCategory: null,
            consecutiveAvailabilityFailures: 0,
            externalAttemptCount: 0,
            externalSuccessCount: 0,
        };
    }
}

const defaultMonitor = new AbdmResilienceMonitor();

function createResilienceMonitor(options = {}) {
    return new AbdmResilienceMonitor(options);
}

module.exports = {
    MILESTONE_GROUPS,
    KNOWN_OPERATION_GROUPS,
    GROUP_TO_MILESTONE,
    AbdmResilienceMonitor,
    createResilienceMonitor,
    defaultMonitor,
    resolveBaseGroup,
};
