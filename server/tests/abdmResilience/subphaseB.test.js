'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('perf_hooks');

const { getResilienceConfig } = require('../../src/modules/abdm/resilience/abdmResilienceConfig');
const { CIRCUIT_STATES, CircuitBreaker } = require('../../src/modules/abdm/resilience/abdmCircuitBreaker');
const { Bulkhead } = require('../../src/modules/abdm/resilience/abdmBulkhead');
const { OperationRateLimiter } = require('../../src/modules/abdm/resilience/abdmRateController');
const { AbdmTrafficGuard, resolveTrafficKey } = require('../../src/modules/abdm/resilience/abdmTrafficGuard');
const { ERROR_CATEGORIES } = require('../../src/modules/abdm/resilience/abdmResilienceErrors');

function createFakeTimers() {
    let nextId = 1;
    let now = 2000000;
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

describe('Phase 4 Subphase B — Circuit Breakers, Bulkhead, Bounded Queue & Rate Control', () => {
    it('B1. CircuitBreaker transitions CLOSED -> OPEN -> HALF_OPEN -> OPEN (on fail) -> HALF_OPEN -> CLOSED', async () => {
        let now = 100000;
        const cb = new CircuitBreaker('hip_linking', {
            failureThreshold: 3,
            consecutiveFailureThreshold: 3,
            minVolume: 3,
            openDurationMs: 5000,
            halfOpenMaxProbes: 2,
            halfOpenSuccessThreshold: 2,
            nowFn: () => now,
        });

        assert.equal(cb.getState(), CIRCUIT_STATES.CLOSED);

        // Permanent 400 / 401 / 403 / caller abort must NEVER trip the circuit
        for (const err of [
            Object.assign(new Error('400'), { response: { status: 400 } }),
            Object.assign(new Error('401'), { response: { status: 401 } }),
            Object.assign(new Error('403'), { response: { status: 403 } }),
            Object.assign(new Error('aborted'), { code: 'ABORT_ERR', isAborted: true }),
        ]) {
            await assert.rejects(() => cb.execute(async () => { throw err; }));
        }
        assert.equal(cb.getState(), CIRCUIT_STATES.CLOSED);
        assert.equal(cb.snapshot().windowFailures, 0);

        // 3 Gateway 503 availability failures open the circuit
        for (let i = 0; i < 3; i += 1) {
            await assert.rejects(() => cb.execute(async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }));
        }
        assert.equal(cb.getState(), CIRCUIT_STATES.OPEN);

        // OPEN rejects fast without executing fn
        let executedWhileOpen = false;
        await assert.rejects(
            () => cb.execute(async () => { executedWhileOpen = true; }),
            (e) => e.category === ERROR_CATEGORIES.CIRCUIT_OPEN && e.isCircuitOpen === true && e.retryAfterMs === 5000
        );
        assert.equal(executedWhileOpen, false);

        // Advance past openDurationMs -> HALF_OPEN
        now += 5000;
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN);

        // Probe fails in HALF_OPEN -> re-opens immediately
        await assert.rejects(() => cb.execute(async () => {
            const e = new Error('ETIMEDOUT');
            e.code = 'ETIMEDOUT';
            throw e;
        }));
        assert.equal(cb.getState(), CIRCUIT_STATES.OPEN);

        // Advance past second cooldown -> HALF_OPEN -> 2 successful probes close it
        now += 5000;
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN);
        assert.equal(await cb.execute(async () => 'p1'), 'p1');
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN);
        assert.equal(await cb.execute(async () => 'p2'), 'p2');
        assert.equal(cb.getState(), CIRCUIT_STATES.CLOSED);
    });

    it('B2. CircuitBreaker bounds concurrent HALF_OPEN probes strictly to halfOpenMaxProbes', async () => {
        let now = 200000;
        const cb = new CircuitBreaker('abha_read', {
            consecutiveFailureThreshold: 2,
            openDurationMs: 1000,
            halfOpenMaxProbes: 2,
            halfOpenSuccessThreshold: 2,
            nowFn: () => now,
        });

        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => cb.execute(async () => {
                const e = new Error('502');
                e.response = { status: 502 };
                throw e;
            }));
        }
        assert.equal(cb.getState(), CIRCUIT_STATES.OPEN);
        now += 1000;
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN);

        let resolveProbe1;
        let resolveProbe2;
        const gate1 = new Promise((r) => { resolveProbe1 = r; });
        const gate2 = new Promise((r) => { resolveProbe2 = r; });

        let started = 0;
        const p1 = cb.execute(async () => { started += 1; await gate1; return 1; });
        const p2 = cb.execute(async () => { started += 1; await gate2; return 2; });

        // Launch 8 extra concurrent callers while 2 probes are still in flight
        const overflowResults = await Promise.allSettled(
            Array.from({ length: 8 }, () => cb.execute(async () => { started += 1; return 99; }))
        );
        assert.equal(started, 2);
        for (const r of overflowResults) {
            assert.equal(r.status, 'rejected');
            assert.equal(r.reason.category, ERROR_CATEGORIES.CIRCUIT_OPEN);
            assert.equal(r.reason.circuitReason, 'HALF_OPEN_PROBE_LIMIT_REACHED');
        }

        resolveProbe1();
        resolveProbe2();
        assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
        assert.equal(cb.getState(), CIRCUIT_STATES.CLOSED);
    });

    it('B3. Independent operation-group & third-party HIU isolation prevents cross-milestone cascading failure', async () => {
        let now = 300000;
        const cfg = getResilienceConfig({
            cbFailureThreshold: 2,
            cbConsecutiveFailureThreshold: 2,
            cbMinVolume: 2,
            cbOpenDurationMs: 10000,
            cbHalfOpenMaxProbes: 1,
            cbHalfOpenSuccessThreshold: 1,
        });
        const guard = new AbdmTrafficGuard({ config: cfg, nowFn: () => now });

        // 1. Trip abha_otp_write
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => guard.execute(async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }, { operationGroup: 'abha_otp_write' }));
        }
        await assert.rejects(
            () => guard.execute(async () => 'blocked', { operationGroup: 'abha_otp_write' }),
            (e) => e.category === ERROR_CATEGORIES.CIRCUIT_OPEN
        );

        // HIP linking, HIP SMS, and M3 consent remain 100% healthy
        assert.equal(await guard.execute(async () => 'hip-ok', { operationGroup: 'hip_linking' }), 'hip-ok');
        assert.equal(await guard.execute(async () => 'sms-ok', { operationGroup: 'hip_sms' }), 'sms-ok');
        assert.equal(await guard.execute(async () => 'm3-ok', { operationGroup: 'hiu_consent_write' }), 'm3-ok');

        // 2. Trip third-party HIU A Data Push without touching HIU B or ABDM Gateway
        assert.equal(resolveTrafficKey('hip_datapush', 'https://hiu-a.example.org/push'), 'hip_datapush:hiu-a.example.org');
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => guard.execute(async () => {
                const e = new Error('ETIMEDOUT');
                e.code = 'ETIMEDOUT';
                throw e;
            }, { operationGroup: 'hip_datapush', targetUrl: 'https://hiu-a.example.org/data-push' }));
        }
        await assert.rejects(
            () => guard.execute(async () => 'blocked', { operationGroup: 'hip_datapush', targetUrl: 'https://hiu-a.example.org/data-push' }),
            (e) => e.category === ERROR_CATEGORIES.CIRCUIT_OPEN
        );
        // Distinct HIU B host succeeds cleanly
        assert.equal(
            await guard.execute(async () => 'hiu-b-ok', { operationGroup: 'hip_datapush', targetUrl: 'https://hiu-b.example.org/data-push' }),
            'hiu-b-ok'
        );

        // 3. Trip bridge_probe cleanly without affecting Gateway M1/M2/M3
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => guard.execute(async () => {
                const e = new Error('ECONNREFUSED');
                e.code = 'ECONNREFUSED';
                throw e;
            }, { operationGroup: 'bridge_probe' }));
        }
        assert.equal(await guard.execute(async () => 'abha-still-up', { operationGroup: 'abha_read' }), 'abha-still-up');
    });

    it('B4. Bulkhead enforces maxConcurrent, bounded FIFO queue, queue timeout, queue abort cleanup, and zero permit leaks', async () => {
        const fake = createFakeTimers();
        const bh = new Bulkhead('hip_linking', {
            maxConcurrent: 2,
            maxQueueSize: 2,
            queueTimeoutMs: 100,
            setTimeoutFn: fake.setTimeoutFn,
            clearTimeoutFn: fake.clearTimeoutFn,
        });

        let release1; let release2;
        const p1 = bh.run(() => new Promise((r) => { release1 = () => r('r1'); }));
        const p2 = bh.run(() => new Promise((r) => { release2 = () => r('r2'); }));

        // Queue slots 1 & 2 fill cleanly
        const qCtrl = new AbortController();
        const q1 = bh.run(async () => 'q1');
        const qAbort = bh.run(async () => 'never', { signal: qCtrl.signal });
        qAbort.catch(() => {});

        // 5th concurrent caller overflows maxQueueSize=2 immediately
        await assert.rejects(
            () => bh.run(async () => 'overflow'),
            (e) => e.category === ERROR_CATEGORIES.CONCURRENCY_LIMIT && e.code === 'ABDM_CONCURRENCY_LIMIT'
        );
        assert.equal(bh.snapshot().active, 2);
        assert.equal(bh.snapshot().queued, 2);

        // Cancelling qAbort mid-queue cleans queue slot and timer cleanly
        qCtrl.abort('cancelled_waiter');
        await assert.rejects(() => qAbort, (e) => e.isAborted === true);
        assert.equal(bh.snapshot().queued, 1);

        // Releasing active slots runs remaining queued waiter (q1) FIFO & resets active/queued to 0
        release1();
        release2();
        assert.equal(await p1, 'r1');
        assert.equal(await p2, 'r2');
        assert.equal(await q1, 'q1');

        // Verify queue timeout independently when both active permits stay held > 100ms
        let relHoldA; let relHoldB;
        const holdA = bh.run(() => new Promise((r) => { relHoldA = () => r('a'); }));
        const holdB = bh.run(() => new Promise((r) => { relHoldB = () => r('b'); }));
        const qTimeout = bh.run(async () => 'timed_out');
        qTimeout.catch(() => {});
        await fake.advanceBy(110);
        await assert.rejects(
            () => qTimeout,
            (e) => e.category === ERROR_CATEGORIES.CONCURRENCY_LIMIT && e.code === 'ABDM_QUEUE_TIMEOUT'
        );
        assert.equal(fake.activeCount(), 0);
        relHoldA();
        relHoldB();
        await Promise.all([holdA, holdB]);

        // Verify exceptions & manual double-release safety never leak or corrupt active count
        const directRelease = await bh.acquire();
        directRelease();
        directRelease();
        await assert.rejects(() => bh.run(async () => { throw new Error('boom'); }));
        assert.equal(bh.snapshot().active, 0);
        assert.equal(bh.snapshot().queued, 0);
        assert.equal(fake.activeCount(), 0);
    });

    it('B5. RateController enforces local window limit, honors 429 Retry-After cooldown with jitter, and recovers cleanly', async () => {
        let now = 400000;
        const rl = new OperationRateLimiter('hip_sms', {
            maxRequestsPerWindow: 3,
            windowMs: 1000,
            bucketCount: 10,
            maxRetryAfterMs: 5000,
            cooldownJitterRatio: 0.1,
            nowFn: () => now,
            randomFn: () => 0.5, // +5% jitter
        });

        assert.equal(rl.checkAndConsume().remaining, 2);
        assert.equal(rl.checkAndConsume().remaining, 1);
        assert.equal(rl.checkAndConsume().remaining, 0);

        await assert.rejects(
            async () => rl.checkAndConsume(),
            (e) => e.category === ERROR_CATEGORIES.RATE_LIMITED && e.status === 429 && e.rateReason === 'LOCAL_RATE_LIMIT_EXCEEDED'
        );

        // Advance past window -> recovered
        now += 1100;
        assert.equal(rl.checkAndConsume().admitted, true);

        // Record upstream 429 with Retry-After: 2 -> sets cooldown 2000 + 100ms jitter = 2100ms
        const appliedMs = rl.recordUpstreamThrottle({ headers: { 'retry-after': '2' } });
        assert.equal(appliedMs, 2100);
        await assert.rejects(
            async () => rl.checkAndConsume(),
            (e) => e.category === ERROR_CATEGORIES.RATE_LIMITED && e.rateReason === 'UPSTREAM_RETRY_AFTER_COOLDOWN' && e.retryAfterMs === 2100
        );

        // Advance past cooldown -> admitted cleanly
        now += 2105;
        assert.equal(rl.checkAndConsume().admitted, true);
    });

    it('B6. Bulkhead overload and local rate rejection never trip the upstream CircuitBreaker & memory remains strictly bounded', async () => {
        let now = 500000;
        const cfg = getResilienceConfig({
            cbFailureThreshold: 2,
            cbConsecutiveFailureThreshold: 2,
            cbMaxEntries: 12,
            bulkheadMaxConcurrent: 1,
            bulkheadMaxQueueSize: 0,
            bulkheadMaxEntries: 12,
            rateMaxEntries: 12,
            rateMaxPerWindow: 5000,
        });
        const guard = new AbdmTrafficGuard({ config: cfg, nowFn: () => now });

        let releaseHold;
        const busyCall = guard.execute(() => new Promise((r) => { releaseHold = () => r('done'); }), {
            operationGroup: 'hiu_consent_query',
        });

        // Fire 10 concurrent calls while bulkhead maxConcurrent=1 & maxQueueSize=0 -> all 10 fail CONCURRENCY_LIMIT
        const overload = await Promise.allSettled(
            Array.from({ length: 10 }, () => guard.execute(async () => 'nope', { operationGroup: 'hiu_consent_query' }))
        );
        for (const r of overload) {
            assert.equal(r.status, 'rejected');
            assert.equal(r.reason.category, ERROR_CATEGORIES.CONCURRENCY_LIMIT);
        }
        releaseHold();
        assert.equal(await busyCall, 'done');

        // Circuit MUST remain CLOSED because bulkhead rejections are local backpressure, not Gateway outages!
        assert.equal(guard.circuits.get('hiu_consent_query').getState(), CIRCUIT_STATES.CLOSED);

        // High-traffic / multi-host memory bound stress test: 3000 calls across 80 distinct dynamic HIU hosts
        const heapBefore = process.memoryUsage().heapUsed;
        const t0 = performance.now();
        for (let i = 0; i < 3000; i += 1) {
            const hostIdx = i % 80;
            await guard.execute(async () => 'ok', {
                operationGroup: 'hip_datapush',
                targetUrl: `https://hiu-${hostIdx}.example.org/data-push`,
            });
        }
        const elapsedMs = performance.now() - t0;
        const heapAfter = process.memoryUsage().heapUsed;
        const snap = guard.snapshot();

        assert.ok(snap.registryStats.circuits.dynamicCount <= 12, 'Dynamic CircuitBreaker map must stay bounded at maxEntries=12');
        assert.ok(snap.registryStats.bulkheads.dynamicCount <= 12, 'Dynamic Bulkhead map must stay bounded at maxEntries=12');
        assert.ok(snap.registryStats.rateLimiters.dynamicCount <= 12, 'Dynamic RateLimiter map must stay bounded at maxEntries=12');

        console.log('[SubphaseB Benchmark]', JSON.stringify({
            iterations: 3000,
            distinctHosts: 80,
            registryCap: 12,
            totalMs: Number(elapsedMs.toFixed(2)),
            avgUsPerCall: Number(((elapsedMs * 1000) / 3000).toFixed(2)),
            heapDeltaBytes: heapAfter - heapBefore,
        }));
    });

    it('B7. HIGH-B01: Dynamic HIU flood cannot evict core OPEN circuits, active Bulkheads, or active Cooldowns; excess hosts route to overflow', async () => {
        const now = 600000;
        const cfg = getResilienceConfig({
            cbFailureThreshold: 2,
            cbConsecutiveFailureThreshold: 2,
            cbOpenDurationMs: 30000,
            cbMaxEntries: 4,
            bulkheadMaxConcurrent: 1,
            bulkheadMaxQueueSize: 2,
            bulkheadMaxEntries: 4,
            rateMaxEntries: 4,
            rateMaxPerWindow: 20,
        });
        const guard = new AbdmTrafficGuard({ config: cfg, nowFn: () => now });

        // 1. Trip core hip_linking OPEN
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => guard.execute(async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }, { operationGroup: 'hip_linking' }));
        }
        assert.equal(guard.circuits.get('hip_linking').getState(), CIRCUIT_STATES.OPEN);

        // 2. Flood 6 distinct dynamic hosts, each tripped OPEN -> 4 fill _dynamic, hosts 4 & 5 route to _overflow
        for (let h = 0; h < 6; h += 1) {
            for (let i = 0; i < 2; i += 1) {
                await assert.rejects(() => guard.execute(async () => {
                    const e = new Error('503');
                    e.response = { status: 503 };
                    throw e;
                }, { operationGroup: 'hip_datapush', targetUrl: `https://hiu-flood-${h}.org/push` }));
            }
        }
        assert.equal(guard.circuits.get('hip_linking').getState(), CIRCUIT_STATES.OPEN, 'Core hip_linking must remain OPEN');
        assert.ok(guard.circuits.stats().dynamicCount <= 4);
        assert.ok(guard.circuits.stats().overflowRoutedCount > 0);
        assert.equal(guard.circuits.has('hip_datapush:_overflow'), true);

        // 3. Active Bulkhead permits & queued waiters on first 4 hosts cannot be evicted by 5th/6th hosts
        const bhGuard = new AbdmTrafficGuard({
            config: getResilienceConfig({
                bulkheadMaxConcurrent: 1,
                bulkheadMaxQueueSize: 2,
                bulkheadMaxEntries: 4,
            }),
            nowFn: () => now,
        });
        let openGate;
        const gate = new Promise((r) => { openGate = r; });
        const activePromises = [];
        // Fill 4 dynamic bulkheads each with 1 active permit + 1 queued waiter
        for (let h = 0; h < 4; h += 1) {
            activePromises.push(
                bhGuard.execute(() => gate, {
                    operationGroup: 'hip_datapush',
                    targetUrl: `https://bh-busy-${h}.org/push`,
                })
            );
            activePromises.push(
                bhGuard.execute(async () => 'queued-ok', {
                    operationGroup: 'hip_datapush',
                    targetUrl: `https://bh-busy-${h}.org/push`,
                })
            );
        }
        // Now trigger excess dynamic hosts 4 & 5 -> cannot evict bh-busy-0..3 because they have active/queued work
        for (let h = 4; h < 6; h += 1) {
            activePromises.push(
                bhGuard.execute(() => gate, {
                    operationGroup: 'hip_datapush',
                    targetUrl: `https://bh-busy-${h}.org/push`,
                })
            );
        }
        await Promise.resolve();
        assert.ok(bhGuard.bulkheads.has('hip_datapush:bh-busy-0.org'), 'Active & queued bulkhead must never be evicted');
        assert.equal(bhGuard.bulkheads.stats().dynamicCount, 4);
        assert.ok(bhGuard.bulkheads.stats().overflowRoutedCount >= 2);
        openGate('ok');
        await Promise.all(activePromises);

        // 4. Active Retry-After cooldown on dynamic hosts cannot be evicted to bypass throttling
        const cdGuard = new AbdmTrafficGuard({
            config: getResilienceConfig({ rateMaxEntries: 4, rateMaxRetryAfterMs: 10000 }),
            nowFn: () => now,
        });
        for (let h = 0; h < 6; h += 1) {
            await assert.rejects(() => cdGuard.execute(async () => {
                const e = new Error('429');
                e.response = { status: 429, headers: { 'retry-after': '5' } };
                throw e;
            }, { operationGroup: 'hip_datapush', targetUrl: `https://cd-host-${h}.org/push` }));
        }
        // Host 0 cooldown MUST still reject cleanly (was NOT evicted by hosts 4 & 5!)
        await assert.rejects(
            () => cdGuard.execute(async () => 'bypassed', { operationGroup: 'hip_datapush', targetUrl: 'https://cd-host-0.org/push' }),
            (e) => e.category === ERROR_CATEGORIES.RATE_LIMITED && e.rateReason === 'UPSTREAM_RETRY_AFTER_COOLDOWN'
        );

        // 5. Hostname trailing DNS dot normalization
        assert.equal(
            resolveTrafficKey('hip_datapush', 'https://HIU-A.Example.ORG./push'),
            'hip_datapush:hiu-a.example.org'
        );
    });

    it('B8. HIGH-B02: Rejected Bulkhead and HALF_OPEN callers never consume local RateController window quota', async () => {
        let now = 700000;
        const guard = new AbdmTrafficGuard({
            config: getResilienceConfig({
                cbConsecutiveFailureThreshold: 2,
                cbOpenDurationMs: 1000,
                cbHalfOpenMaxProbes: 2,
                cbHalfOpenSuccessThreshold: 2,
                bulkheadMaxConcurrent: 1,
                bulkheadMaxQueueSize: 0,
                rateMaxPerWindow: 25,
            }),
            nowFn: () => now,
        });

        // 1. Reject 5 callers at Bulkhead (maxConcurrent=1, maxQueueSize=0) -> only 1 admitted token consumed!
        let rel;
        const activeCall = guard.execute(() => new Promise((r) => { rel = r; }), { operationGroup: 'abha_read' });
        for (let i = 0; i < 5; i += 1) {
            await assert.rejects(() => guard.execute(async () => 'never', { operationGroup: 'abha_read' }));
        }
        rel('done');
        await activeCall;
        assert.equal(guard.rateLimiters.get('abha_read').snapshot().currentInWindow, 1);

        // 2. Reject 8 callers at HALF_OPEN probe cap -> strictly 2 tokens consumed for the 2 actual probes!
        const hoGuard = new AbdmTrafficGuard({
            config: getResilienceConfig({
                cbConsecutiveFailureThreshold: 2,
                cbOpenDurationMs: 1000,
                cbHalfOpenMaxProbes: 2,
                cbHalfOpenSuccessThreshold: 2,
                bulkheadMaxConcurrent: 10,
                bulkheadMaxQueueSize: 10,
                rateMaxPerWindow: 25,
            }),
            nowFn: () => now,
        });
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => hoGuard.execute(async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }, { operationGroup: 'hip_linking' }));
        }
        now += 1000; // HALF_OPEN
        let rel1; let rel2; let hits = 0;
        const hoCalls = Array.from({ length: 10 }, () => hoGuard.execute(async () => {
            hits += 1;
            if (hits === 1) await new Promise((r) => { rel1 = r; });
            else if (hits === 2) await new Promise((r) => { rel2 = r; });
            return 'ok';
        }, { operationGroup: 'hip_linking' }).catch((e) => e.code));
        await Promise.resolve();
        await Promise.resolve();
        if (rel1) rel1();
        if (rel2) rel2();
        await Promise.all(hoCalls);
        // Exactly 2 initial failed + 2 HALF_OPEN probes = 4 consumed (8 rejected calls did NOT burn quota!)
        assert.equal(hits, 2);
        assert.equal(hoGuard.rateLimiters.get('hip_linking').snapshot().currentInWindow, 4);
    });

    it('B9. MED-B01 & MED-B02 & MED-B03: Exact window roll-off retryAfterMs, HTTP 429 in HALF_OPEN stays HALF_OPEN, and post-handoff abort skips fn', async () => {
        // 1. Accurate retryAfterMs across sliding-window boundaries (MED-B01)
        let now = 400000;
        const rl = new OperationRateLimiter('hiu_consent_query', {
            maxRequestsPerWindow: 3,
            windowMs: 1000,
            bucketCount: 10, // 100ms buckets
            nowFn: () => now,
        });
        rl.checkAndConsume(400020); // bucket 4000
        rl.checkAndConsume(400020);
        rl.checkAndConsume(400520); // bucket 4005
        // At now=400520, bucket 4000 expires at (4000+10)*100 = 401000 -> wait = 480ms!
        now = 400520;
        await assert.rejects(
            async () => rl.checkAndConsume(now),
            (e) => e.rateReason === 'LOCAL_RATE_LIMIT_EXCEEDED' && e.retryAfterMs === 480
        );
        // Advance exactly 480ms -> oldest bucket rolls off -> admitted immediately!
        now = 401000;
        assert.equal(rl.checkAndConsume(now).admitted, true);

        // 2. HTTP 429 in HALF_OPEN must NOT promote probe success or close breaker (MED-B02)
        const cb = new CircuitBreaker('hip_sms', {
            consecutiveFailureThreshold: 2,
            openDurationMs: 100,
            halfOpenMaxProbes: 1,
            halfOpenSuccessThreshold: 1,
            nowFn: () => now,
        });
        for (let i = 0; i < 2; i += 1) {
            await assert.rejects(() => cb.execute(async () => {
                const e = new Error('503');
                e.response = { status: 503 };
                throw e;
            }));
        }
        now += 100;
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN);
        await assert.rejects(() => cb.execute(async () => {
            const e = new Error('429');
            e.response = { status: 429, headers: { 'retry-after': '1' } };
            throw e;
        }));
        assert.equal(cb.getState(), CIRCUIT_STATES.HALF_OPEN, '429 in HALF_OPEN must NOT close circuit');
        assert.equal(cb.snapshot().halfOpenSuccesses, 0);

        // 3. Post-handoff AbortSignal race never starts fn & always releases permit (MED-B03)
        const bh = new Bulkhead('handoff_race', { maxConcurrent: 1, maxQueueSize: 2, queueTimeoutMs: 1000 });
        const ctrl = new AbortController();
        // Stub acquire() resolving with already-aborted signal to exercise the post-handoff branch deterministically
        let origAcquire = bh.acquire.bind(bh);
        let ranFn = false;
        bh.acquire = async (opts) => {
            const rel = await origAcquire({ signal: null });
            ctrl.abort('aborted_during_handoff');
            return rel;
        };
        await assert.rejects(
            () => bh.run(async () => { ranFn = true; }, { signal: ctrl.signal }),
            (e) => e.isAborted === true
        );
        assert.equal(ranFn, false);
        assert.equal(bh.snapshot().active, 0);

        // 4. CircuitBreaker overrides via config.circuitBreaker are strictly clamped (LOW)
        const clamped = getResilienceConfig({
            circuitBreaker: { openDurationMs: -10, failureThreshold: 1, halfOpenMaxProbes: 99 },
        });
        assert.equal(clamped.circuitBreaker.openDurationMs, 100);
        assert.equal(clamped.circuitBreaker.failureThreshold, 2);
        assert.equal(clamped.circuitBreaker.halfOpenMaxProbes, 5);
    });
});
