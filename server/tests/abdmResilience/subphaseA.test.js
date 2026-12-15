'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const axios = require('axios');

const { getResilienceConfig, resolveOperationTimeoutMs } = require('../../src/modules/abdm/resilience/abdmResilienceConfig');
const {
    ERROR_CATEGORIES,
    redactSensitiveText,
    parseRetryAfterHeader,
    classifyAbdmError,
    normalizeAbdmError,
    toSafeErrorResponse,
} = require('../../src/modules/abdm/resilience/abdmResilienceErrors');
const {
    executeWithTimeouts,
    attachTimeoutSignalsToAxiosConfig,
    attachSocketMonitorToRequest,
} = require('../../src/modules/abdm/resilience/abdmTimeout');
const {
    RETRY_MODES,
    classifyOperation,
    computeRetryDelayMs,
    RetryBudget,
    executeWithRetry,
} = require('../../src/modules/abdm/resilience/abdmRetryPolicy');

function createFakeTimers() {
    let nextId = 1;
    let now = 1000000;
    const timers = new Map();

    return {
        nowFn: () => now,
        activeCount: () => timers.size,
        setTimeoutFn(fn, ms) {
            const id = nextId++;
            timers.set(id, { id, runAt: now + ms, fn });
            return { id, unref() {} };
        },
        clearTimeoutFn(handle) {
            if (!handle) return;
            timers.delete(handle.id ?? handle);
        },
        async advanceBy(ms) {
            const target = now + ms;
            const flush = async () => {
                for (let i = 0; i < 6; i += 1) await Promise.resolve();
            };
            await flush();
            while (true) {
                let earliest = null;
                for (const t of timers.values()) {
                    if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
                        earliest = t;
                    }
                }
                if (!earliest) break;
                now = earliest.runAt;
                timers.delete(earliest.id);
                earliest.fn();
                await flush();
            }
            now = target;
        },
    };
}

describe('Phase 4 Subphase A — Error Normalization, Timeouts & Retry Primitives', () => {
    it('A1. Normalizes all 11 error categories while preserving existing ABDM fields & redacting secrets/ABHA/stacks', () => {
        const cases = [
            { err: Object.assign(new Error('Invalid field'), { response: { status: 400, data: { error: { code: 'ABDM-1002' } } } }), expected: ERROR_CATEGORIES.VALIDATION_ERROR, pre: false, retryable: false },
            { err: Object.assign(new Error('Unauthorized Bearer eyJhbGciOi.aaaa.bbbb clientSecret=supersec'), { response: { status: 401 } }), expected: ERROR_CATEGORIES.AUTHENTICATION_ERROR, pre: false, retryable: false },
            { err: Object.assign(new Error('Forbidden'), { response: { status: 403 } }), expected: ERROR_CATEGORIES.AUTHORIZATION_ERROR, pre: false, retryable: false },
            { err: Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '2' } } }), expected: ERROR_CATEGORIES.RATE_LIMITED, pre: false, retryable: true },
            { err: Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }), expected: ERROR_CATEGORIES.GATEWAY_TIMEOUT, pre: false, retryable: true },
            { err: Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }), expected: ERROR_CATEGORIES.GATEWAY_UNAVAILABLE, pre: false, retryable: true },
            { err: Object.assign(new Error('Connect refused'), { code: 'ECONNREFUSED' }), expected: ERROR_CATEGORIES.NETWORK_ERROR, pre: true, retryable: true },
            { err: Object.assign(new Error('Circuit open'), { isCircuitOpen: true, status: 503 }), expected: ERROR_CATEGORIES.CIRCUIT_OPEN, pre: false, retryable: false },
            { err: Object.assign(new Error('Bulkhead full'), { isConcurrencyLimit: true, status: 429 }), expected: ERROR_CATEGORIES.CONCURRENCY_LIMIT, pre: false, retryable: false },
            { err: Object.assign(new Error('Duplicate link token'), { response: { status: 400, data: { error: { code: 'ABDM-1092' } } } }), expected: ERROR_CATEGORIES.DUPLICATE_REQUEST, pre: false, retryable: false },
            { err: new Error('Unexpected shape'), expected: ERROR_CATEGORIES.UNKNOWN_GATEWAY_ERROR, pre: false, retryable: false },
        ];

        for (const c of cases) {
            const cls = classifyAbdmError(c.err);
            assert.equal(cls.category, c.expected);
            assert.equal(cls.isPreConnectFailure, c.pre);
            assert.equal(cls.retryable, c.retryable);
        }

        // Preserve existing fields & redact secrets + ABHA identifiers
        const rawErr = new Error('Failed for 91-1234-5678-9012 manish.kumar@sbx with Bearer abc.def.ghi clientSecret=secret123');
        rawErr.status = 401;
        rawErr.abdmCode = 'ABDM-1001';
        rawErr.abdmDetails = { custom: 'preserved' };
        const normalized = normalizeAbdmError(rawErr, {
            requestId: 'req-subphase-a',
            operationGroup: 'abha_read',
            url: 'https://dev.abdm.gov.in/api/hiecm/v3/token?secret=xyz',
        });
        assert.equal(normalized.status, 401);
        assert.equal(normalized.abdmCode, 'ABDM-1001');
        assert.deepEqual(normalized.abdmDetails, { custom: 'preserved' });
        assert.equal(normalized.abdmDiagnostics.url, 'https://dev.abdm.gov.in/api/hiecm/v3/token');

        const safeJson = toSafeErrorResponse(normalized);
        assert.equal(safeJson.category, ERROR_CATEGORIES.AUTHENTICATION_ERROR);
        assert.equal('stack' in safeJson, false);
        assert.doesNotMatch(safeJson.message, /abc\.def\.ghi|secret123|91-1234-5678-9012|manish\.kumar@sbx/);

        const redacted = redactSensitiveText('mongodb+srv://admin:pass@cluster0.mongodb.net/hms Bearer tok123');
        assert.doesNotMatch(redacted, /pass|tok123/);

        // Priority 2: JSON-quoted secrets, bare JWTs, sensitive ABDM/PHI keys, Indian mobiles, single-char ABHA
        const jsonPayloadStr = JSON.stringify({
            clientSecret: 'secVal987',
            accessToken: 'eyJabcdef12.ghijkl34.mnopqr56',
            refreshToken: 'refVal111',
            xToken: 'xtok222',
            linkToken: 'ltok333',
            privateKey: 'pkey444',
            otp: '654321',
            mobile: '+919876543210',
            phoneNo: '9876543211',
            aadhaar: '912345678901',
        }) + ' bare eyJzzzzzzzz.yyyyyyyy.xxxxxxxx a@sbx';
        const redactedJson = redactSensitiveText(jsonPayloadStr, 800);
        for (const forbidden of ['secVal987', 'eyJabcdef12', 'refVal111', 'xtok222', 'ltok333', 'pkey444', '654321', '9876543210', '9876543211', '912345678901', 'eyJzzzzzzzz', 'a@sbx']) {
            assert.equal(redactedJson.includes(forbidden), false, 'Redacted string must not contain sensitive token/identifier');
        }
        assert.match(redactedJson, /a\*\*\*@sbx/);

        // Priority 4: Upgrade placeholder ABDM_API_ERROR & classify HTTP 408 as GATEWAY_TIMEOUT
        const placeholderErr = Object.assign(new Error('Upstream ABDM failed'), {
            status: 400,
            abdmCode: 'ABDM_API_ERROR',
            abdmDetails: { error: { code: 'ABDM-1056', message: 'Already linked' } },
        });
        const upgraded = normalizeAbdmError(placeholderErr);
        assert.equal(upgraded.abdmCode, 'ABDM-1056');
        assert.equal(upgraded.category, ERROR_CATEGORIES.DUPLICATE_REQUEST);

        const http408 = classifyAbdmError({ response: { status: 408 } });
        assert.equal(http408.category, ERROR_CATEGORIES.GATEWAY_TIMEOUT);
        assert.equal(http408.isTimeout, true);
        assert.equal(http408.isPreConnectFailure, false);
    });

    it('A2. Timeout manager enforces connection timeout vs response timeout, AbortSignal cancellation, and cleans up all timers', async () => {
        const fake = createFakeTimers();

        // 1. Connect timeout triggers when trackConnectLifecycle is active & markConnected() is not called
        let capturedSignal = null;
        const connectPromise = executeWithTimeouts(
            ({ signal }) => {
                capturedSignal = signal;
                return new Promise(() => {});
            },
            {
                connectTimeoutMs: 100,
                requestTimeoutMs: 500,
                operationGroup: 'abha_read',
                trackConnectLifecycle: true,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        connectPromise.catch(() => {});
        await fake.advanceBy(105);
        await assert.rejects(
            () => connectPromise,
            (err) => err.code === 'ABDM_CONNECT_TIMEOUT' && err.isTimeout === true && err.isConnectTimeout === true && err.connectionProvenUnestablished === true
        );
        assert.equal(capturedSignal.aborted, true);
        assert.equal(fake.activeCount(), 0);

        // 1b. Fail closed when connection state is uncertain (no trackConnectLifecycle) -> isPreConnectFailure MUST be false
        const uncertainPromise = executeWithTimeouts(
            () => new Promise(() => {}),
            {
                connectTimeoutMs: 100,
                requestTimeoutMs: 500,
                operationGroup: 'hip_linking',
                trackConnectLifecycle: false,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        uncertainPromise.catch(() => {});
        await fake.advanceBy(105);
        await assert.rejects(
            () => uncertainPromise,
            (err) => classifyAbdmError(err).isPreConnectFailure === false && err.connectionProvenUnestablished === false
        );
        assert.equal(fake.activeCount(), 0);

        // 2. Response timeout triggers after markConnected() clears connect timer
        const responsePromise = executeWithTimeouts(
            ({ markConnected }) => {
                markConnected();
                return new Promise(() => {});
            },
            {
                connectTimeoutMs: 100,
                requestTimeoutMs: 500,
                operationGroup: 'hip_linking',
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        responsePromise.catch(() => {});
        await fake.advanceBy(150); // past connectTimeoutMs — should NOT fail yet
        assert.equal(fake.activeCount(), 1); // only requestTimer remains
        await fake.advanceBy(400); // past requestTimeoutMs (500)
        await assert.rejects(
            () => responsePromise,
            (err) => err.code === 'ABDM_RESPONSE_TIMEOUT' && err.isTimeout === true && err.isConnectTimeout === false
        );
        assert.equal(fake.activeCount(), 0);

        // 3. External AbortSignal cancels immediately with zero leaked timers
        const ext = new AbortController();
        const cancelPromise = executeWithTimeouts(
            () => new Promise(() => {}),
            {
                connectTimeoutMs: 100,
                requestTimeoutMs: 500,
                signal: ext.signal,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        cancelPromise.catch(() => {});
        ext.abort('user_navigated_away');
        await assert.rejects(
            () => cancelPromise,
            (err) => err.isAborted === true && /user_navigated_away/.test(err.message)
        );
        assert.equal(fake.activeCount(), 0);

        // 4. Default empty DOMException abort() preserves clean AbortError with zero leaks
        const domCtrl = new AbortController();
        const domPromise = executeWithTimeouts(
            () => new Promise(() => {}),
            {
                connectTimeoutMs: 100,
                requestTimeoutMs: 500,
                signal: domCtrl.signal,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        domPromise.catch(() => {});
        domCtrl.abort();
        await assert.rejects(
            () => domPromise,
            (err) => err.isAborted === true && Boolean(err.message)
        );
        assert.equal(fake.activeCount(), 0);
    });

    it('A3. Retry policy retries 503 & 429 (honoring Retry-After & jitter) on idempotent operations only', async () => {
        const cfg = getResilienceConfig({
            maxRetries: 2,
            baseRetryDelayMs: 100,
            maxRetryDelayMs: 1000,
            maxRetryAfterMs: 5000,
            maxRetryDurationMs: 10000,
        });

        let calls = 0;
        const fake = createFakeTimers();
        const retryPromise = executeWithRetry(
            async () => {
                calls += 1;
                if (calls === 1) {
                    const e = new Error('503 Unavailable');
                    e.response = { status: 503 };
                    throw e;
                }
                if (calls === 2) {
                    const e = new Error('429 Too Many Requests');
                    e.response = { status: 429, headers: { 'retry-after': '1' } };
                    throw e;
                }
                return { ok: true };
            },
            {
                operationGroup: 'abha_read',
                method: 'GET',
                config: cfg,
                randomFn: () => 0.5,
                nowFn: fake.nowFn,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );

        await fake.advanceBy(1500);
        const outcome = await retryPromise;
        assert.equal(outcome.result.ok, true);
        assert.equal(outcome.attempts, 3);
        assert.equal(outcome.retryCount, 2);
        assert.equal(outcome.delaysMs[0], 50);   // full jitter 0.5 * 100ms
        assert.equal(outcome.delaysMs[1], 1000); // honored Retry-After: 1s (>= jittered 100ms)
        assert.equal(fake.activeCount(), 0);

        // Parse HTTP-date Retry-After (1-second IMF-fixdate resolution)
        const futureDate = new Date(50000 + 2000).toUTCString();
        assert.equal(parseRetryAfterHeader({ 'Retry-After': futureDate }, 50000, 10000), 2000);
    });

    it('A4. Non-idempotent POST operations NEVER retry on 503, 429, or ambiguous timeout; retry ONLY pre-connect ECONNREFUSED', async () => {
        const cfg = getResilienceConfig({ maxRetries: 2, preConnectMaxRetries: 1, baseRetryDelayMs: 10 });

        for (const opGroup of ['abha_otp_write', 'hip_linking', 'hip_sms', 'hiu_consent_write']) {
            assert.equal(classifyOperation(opGroup, 'POST').retryMode, RETRY_MODES.PRE_CONNECT_ONLY);

            // Ambiguous 503 / 504 / ETIMEDOUT / 429 must NEVER retry
            for (const errSpec of [
                Object.assign(new Error('503'), { response: { status: 503 } }),
                Object.assign(new Error('429'), { response: { status: 429 } }),
                Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
                Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
            ]) {
                let count = 0;
                await assert.rejects(() => executeWithRetry(async () => {
                    count += 1;
                    throw errSpec;
                }, { operationGroup: opGroup, method: 'POST', config: cfg }));
                assert.equal(count, 1, `${opGroup} should execute only once on ${errSpec.code || errSpec.response?.status}`);
            }

            // Strictly pre-connect ECONNREFUSED retries once safely
            let preCount = 0;
            const res = await executeWithRetry(async () => {
                preCount += 1;
                if (preCount === 1) {
                    const e = new Error('ECONNREFUSED');
                    e.code = 'ECONNREFUSED';
                    throw e;
                }
                return 'recovered';
            }, { operationGroup: opGroup, method: 'POST', config: cfg });
            assert.equal(res.result, 'recovered');
            assert.equal(preCount, 2);
        }

        // Critical state-machine transfers (hiu_healthinfo_request, hiu_healthinfo_notify, hip_datapush) NEVER auto-retry even on ECONNREFUSED
        for (const sensitiveOp of ['hiu_healthinfo_request', 'hiu_healthinfo_notify', 'hip_datapush']) {
            assert.equal(classifyOperation(sensitiveOp, 'POST').retryMode, RETRY_MODES.NONE);
            let n = 0;
            await assert.rejects(() => executeWithRetry(async () => {
                n += 1;
                const e = new Error('ECONNREFUSED');
                e.code = 'ECONNREFUSED';
                throw e;
            }, { operationGroup: sensitiveOp, method: 'POST', config: cfg }));
            assert.equal(n, 1);
        }
    });

    it('A5. Permanent 400/401/403 never retry, retry exhaustion & RetryBudget cap amplification, and abort wakes sleep', async () => {
        const cfg = getResilienceConfig({
            maxRetries: 2,
            baseRetryDelayMs: 20,
            retryBudgetMaxRatio: 0.25,
            retryBudgetMinAllowance: 2,
            retryBudgetWindowMs: 60000,
        });

        // Permanent 400 / 401
        for (const status of [400, 401, 403]) {
            let n = 0;
            await assert.rejects(() => executeWithRetry(async () => {
                n += 1;
                const e = new Error(`HTTP ${status}`);
                e.response = { status };
                throw e;
            }, { operationGroup: 'abha_read', method: 'GET', config: cfg }));
            assert.equal(n, 1);
        }

        // Retry exhaustion stops cleanly at maxRetries + 1 attempts
        let exhaustedCalls = 0;
        await assert.rejects(
            () => executeWithRetry(async () => {
                exhaustedCalls += 1;
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }, { operationGroup: 'hiu_consent_query', method: 'POST', config: cfg }),
            (err) => err.retryStopReason === 'RETRY_EXHAUSTED'
        );
        assert.equal(exhaustedCalls, 3);

        // RetryBudget stops retry storm after minRetryAllowance (2 retries across low volume)
        let now = 500000;
        const budget = new RetryBudget({ windowMs: 60000, maxRetryRatio: 0.25, minRetryAllowance: 2, nowFn: () => now });
        assert.equal(budget.consumeRetry(), true);
        assert.equal(budget.consumeRetry(), true);
        assert.equal(budget.consumeRetry(), false); // exhausted without sufficient successful volume

        // Retry sleep aborts cleanly without leaked timer
        const fake = createFakeTimers();
        const abortCtrl = new AbortController();
        const sleepTask = executeWithRetry(
            async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            },
            {
                operationGroup: 'gateway_session',
                method: 'POST',
                config: { ...cfg, baseRetryDelayMs: 500 },
                signal: abortCtrl.signal,
                randomFn: () => 1,
                nowFn: fake.nowFn,
                setTimeoutFn: fake.setTimeoutFn,
                clearTimeoutFn: fake.clearTimeoutFn,
            }
        );
        sleepTask.catch(() => {});
        await Promise.resolve();
        await Promise.resolve();
        abortCtrl.abort();
        await assert.rejects(() => sleepTask, (err) => err.isAborted === true);
        assert.equal(fake.activeCount(), 0);

        // Validate delay jitter bounds & operation timeout override clamping (Priority 5)
        const delay = computeRetryDelayMs({ attempt: 2, baseDelayMs: 100, maxDelayMs: 500, randomFn: () => 0.75 });
        assert.equal(delay, 150);
        const clampedCfg = getResilienceConfig({
            operationTimeouts: { abha_read: -50, bridge_probe: 999999 },
        });
        assert.equal(resolveOperationTimeoutMs('abha_read', clampedCfg), 100);
        assert.equal(resolveOperationTimeoutMs('bridge_probe', clampedCfg), 30000);
        assert.equal(resolveOperationTimeoutMs('hip_datapush', clampedCfg), 30000);
    });

    it('A6. Real local HTTP socket lifecycle & TLS secureConnect verify no duplicate POST after connection', async () => {
        // Verify HTTPS socket monitor waits for TLS secureConnect (raw TCP connect is not enough)
        let tlsConnected = false;
        const mockReq = new EventEmitter();
        const mockSocket = new EventEmitter();
        mockSocket.connecting = true;
        mockSocket.pending = true;
        mockSocket.destroyed = false;
        attachSocketMonitorToRequest(mockReq, {
            isHttps: true,
            markConnected: () => { tlsConnected = true; },
        });
        mockReq.emit('socket', mockSocket);
        mockSocket.emit('connect');
        assert.equal(tlsConnected, false, 'HTTPS must wait for TLS secureConnect');
        mockSocket.emit('secureConnect');
        assert.equal(tlsConnected, true);

        // 1. Closed port / ECONNREFUSED on PRE_CONNECT_ONLY retries safely
        const closedSrv = net.createServer();
        await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
        const closedPort = closedSrv.address().port;
        await new Promise((r) => closedSrv.close(r));

        const cfg = getResilienceConfig({ maxRetries: 2, preConnectMaxRetries: 1, baseRetryDelayMs: 10 });
        let refusedAttempts = 0;
        await assert.rejects(() => executeWithRetry(
            () => executeWithTimeouts(
                (tCtx) => axios(attachTimeoutSignalsToAxiosConfig({
                    method: 'post',
                    url: `http://127.0.0.1:${closedPort}/v3/hip/link/carecontext`,
                    data: { ping: true },
                }, tCtx)),
                { connectTimeoutMs: 500, requestTimeoutMs: 1500 }
            ),
            { operationGroup: 'hip_linking', method: 'POST', config: cfg }
        ));
        // Wrap counter explicitly around executeWithRetry to verify 2 attempts (1 initial + 1 pre-connect retry)
        await assert.rejects(() => executeWithRetry(
            () => {
                refusedAttempts += 1;
                return executeWithTimeouts(
                    (tCtx) => axios(attachTimeoutSignalsToAxiosConfig({
                        method: 'post',
                        url: `http://127.0.0.1:${closedPort}/v3/hip/link/carecontext`,
                        data: { ping: true },
                    }, tCtx)),
                    { connectTimeoutMs: 500, requestTimeoutMs: 1500 }
                );
            },
            { operationGroup: 'hip_linking', method: 'POST', config: cfg }
        ));
        assert.equal(refusedAttempts, 2);

        // 2 & 3. Healthy TCP connect with delayed response headers (slow TTFB > connectTimeoutMs)
        let receivedPostCount = 0;
        let receivedGetCount = 0;
        const slowSrv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                if (req.method === 'POST') {
                    receivedPostCount += 1;
                    // Delay response past requestTimeoutMs (180ms) while TCP connect finished in <10ms
                    setTimeout(() => {
                        if (!res.writableEnded) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: true }));
                        }
                    }, 300);
                } else {
                    receivedGetCount += 1;
                    // Slow TTFB (150ms) > connectTimeoutMs (60ms), < requestTimeoutMs (600ms) -> MUST succeed!
                    setTimeout(() => {
                        if (!res.writableEnded) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: true }));
                        }
                    }, 150);
                }
            });
        });
        await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${slowSrv.address().port}`;

        try {
            // GET: slow TTFB > connectTimeoutMs succeeds because socket 'connect' cleared connectTimer
            const getRes = await executeWithRetry(
                () => executeWithTimeouts(
                    (tCtx) => axios(attachTimeoutSignalsToAxiosConfig({
                        method: 'get',
                        url: `${base}/v3/profile`,
                    }, tCtx)),
                    { connectTimeoutMs: 60, requestTimeoutMs: 600 }
                ),
                { operationGroup: 'abha_read', method: 'GET', config: cfg }
            );
            assert.equal(getRes.result.status, 200);
            assert.equal(receivedGetCount, 1);

            // POST: body received, response delayed past requestTimeoutMs -> ABDM_RESPONSE_TIMEOUT, zero duplicate POST!
            let postAttempts = 0;
            await assert.rejects(
                () => executeWithRetry(
                    () => {
                        postAttempts += 1;
                        return executeWithTimeouts(
                            (tCtx) => axios(attachTimeoutSignalsToAxiosConfig({
                                method: 'post',
                                url: `${base}/v3/hip/link/carecontext`,
                                data: { ref: 'CC-1' },
                            }, tCtx)),
                            { connectTimeoutMs: 60, requestTimeoutMs: 180 }
                        );
                    },
                    { operationGroup: 'hip_linking', method: 'POST', config: cfg }
                ),
                (err) => err.code === 'ABDM_RESPONSE_TIMEOUT' && err.isPreConnectFailure !== true
            );
            assert.equal(postAttempts, 1);
            assert.equal(receivedPostCount, 1);
        } finally {
            slowSrv.closeAllConnections?.();
            await new Promise((r) => slowSrv.close(r));
        }
    });

    it('A7. RetryBudget window rollover, concurrent storm cap, mixed ratio, and maxRetryDurationMs=0', async () => {
        // 1. maxRetryDurationMs = 0 strictly stops all retries
        const zeroBudgetCfg = getResilienceConfig({ maxRetries: 3, maxRetryDurationMs: 0, baseRetryDelayMs: 10 });
        let zeroCalls = 0;
        await assert.rejects(
            () => executeWithRetry(async () => {
                zeroCalls += 1;
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }, { operationGroup: 'abha_read', method: 'GET', config: zeroBudgetCfg }),
            (err) => err.retryStopReason === 'MAX_RETRY_DURATION_EXCEEDED'
        );
        assert.equal(zeroCalls, 1);

        // 2. Concurrent burst sharing one RetryBudget respects allowance & rolls over across windows
        let clock = 100000;
        const sharedBudget = new RetryBudget({
            windowMs: 1000,
            bucketCount: 10,
            maxRetryRatio: 0.25,
            minRetryAllowance: 2,
            nowFn: () => clock,
        });

        // Mix 12 requests first -> allowed retries = floor(12 * 0.25) = 3 (strictly > minRetryAllowance 2)
        for (let i = 0; i < 12; i += 1) sharedBudget.recordRequest(clock);
        const fastCfg = getResilienceConfig({ maxRetries: 2, baseRetryDelayMs: 10 });
        const stormResults = await Promise.allSettled(
            Array.from({ length: 10 }, () => executeWithRetry(
                async () => {
                    const e = new Error('503');
                    e.response = { status: 503 };
                    throw e;
                },
                { operationGroup: 'abha_read', method: 'GET', config: fastCfg, retryBudget: sharedBudget, nowFn: () => clock }
            ))
        );
        const snapMid = sharedBudget.snapshot(clock);
        assert.equal(stormResults.length, 10);
        // After 22 total requests in window, floor(22 * 0.25) = 5 max retries allowed
        assert.ok(snapMid.retriesInWindow <= Math.floor(snapMid.requestsInWindow * 0.25));
        assert.ok(snapMid.retriesInWindow >= 3);

        // Advance clock past windowMs -> previous buckets roll off cleanly to 0
        clock += 1200;
        const snapRolled = sharedBudget.snapshot(clock);
        assert.equal(snapRolled.requestsInWindow, 0);
        assert.equal(snapRolled.retriesInWindow, 0);
        assert.equal(sharedBudget.canRetry(clock), true);
    });
});
