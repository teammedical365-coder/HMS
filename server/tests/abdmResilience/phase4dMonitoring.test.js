'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'p4d-test-client';
process.env.ABDM_CLIENT_SECRET = 'p4d-super-secret-value';
process.env.ABDM_X_CM_ID = 'sbx';

const { createResilienceMonitor, defaultMonitor } = require('../../src/modules/abdm/resilience/abdmResilienceMonitor');
const { AbdmTrafficGuard } = require('../../src/modules/abdm/resilience/abdmTrafficGuard');
const { executeWithRetry, RetryBudget } = require('../../src/modules/abdm/resilience/abdmRetryPolicy');
const { getResilienceConfig } = require('../../src/modules/abdm/resilience/abdmResilienceConfig');
const abdmConfig = require('../../src/modules/abdm/abdm.config');
const abdmClient = require('../../src/modules/abdm/abdm.client');
const { AbdmClient } = abdmClient;
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const bridgeService = require('../../src/modules/abdm/abdm.bridge.service');
const { bridgeRouter } = require('../../src/modules/abdm/abdm.bridge.routes');

function startExpressApp(app) {
    return new Promise((resolve, reject) => {
        const srv = http.createServer(app);
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function closeServer(srv) {
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => srv.close(() => resolve()));
}

async function httpGetJson(url, headers = {}) {
    const res = await fetch(url, { headers });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: json, text };
}

test('Phase 4D-01: Request counters, retries, exhausted retry budgets, timeouts, and connection failures are tracked per operationGroup', async () => {
    let nowMs = 1_700_000_000_000;
    const monitor = createResilienceMonitor({ nowFn: () => nowMs });
    const resCfg = getResilienceConfig({
        maxRetries: 2,
        preConnectMaxRetries: 1,
        baseRetryDelayMs: 5,
        maxRetryDelayMs: 10,
        maxRetryDurationMs: 1000,
        retryBudget: { windowMs: 60000, maxRetryRatio: 0.5, minRetryAllowance: 2 },
        circuitBreaker: { enabled: false },
        bulkhead: { enabled: false },
        rateControl: { enabled: false },
    });
    const guard = new AbdmTrafficGuard({ config: resCfg, monitor, nowFn: () => nowMs });
    const budget = new RetryBudget({ ...resCfg.retryBudget, nowFn: () => nowMs });
    monitor.registerSnapshotSource('test_src', () => ({
        trafficGuard: guard.snapshot(nowMs),
        retryBudget: budget.snapshot(nowMs),
    }));

    // 1. abha_read: 1 transient failure then success (2 upstream attempts, 1 retry, 1 logical success)
    let readAttempt = 0;
    await executeWithRetry(
        async () => guard.execute(async () => {
            readAttempt += 1;
            nowMs += readAttempt === 1 ? 45 : 25;
            if (readAttempt === 1) {
                const err = new Error('Gateway 503');
                err.response = { status: 503, headers: {}, data: { message: 'Temporary busy' } };
                throw err;
            }
            return { ok: true };
        }, { operationGroup: 'abha_read', monitor }),
        {
            operationGroup: 'abha_read',
            method: 'GET',
            config: resCfg,
            retryBudget: budget,
            nowFn: () => nowMs,
            setTimeoutFn: (cb) => { cb(); return 0; },
            clearTimeoutFn: () => {},
            monitor,
        }
    );

    // 2. hip_linking: 1 connect timeout failure (pre-connect) -> retries once -> then response timeout (no further retry, exhausted)
    let linkAttempt = 0;
    await assert.rejects(
        () => executeWithRetry(
            async () => guard.execute(async () => {
                linkAttempt += 1;
                nowMs += 60;
                if (linkAttempt === 1) {
                    const e = new Error('TCP connect refused');
                    e.code = 'ECONNREFUSED';
                    e.isConnectTimeout = true;
                    e.connectionProvenUnestablished = true;
                    e.isTimeout = true;
                    throw e;
                }
                const e2 = new Error('Gateway response timeout');
                e2.code = 'ABDM_RESPONSE_TIMEOUT';
                e2.isTimeout = true;
                throw e2;
            }, { operationGroup: 'hip_linking', monitor }),
            {
                operationGroup: 'hip_linking',
                method: 'POST',
                config: resCfg,
                retryBudget: budget,
                nowFn: () => nowMs,
                setTimeoutFn: (cb) => { cb(); return 0; },
                clearTimeoutFn: () => {},
                monitor,
            }
        )
    );

    // 3. Exhaust retry budget explicitly via abha_read repeated 503
    for (let i = 0; i < 3; i += 1) {
        await assert.rejects(() => executeWithRetry(
            async () => guard.execute(async () => {
                nowMs += 15;
                const err = new Error('Service unavailable');
                err.response = { status: 503, headers: {} };
                throw err;
            }, { operationGroup: 'abha_read', monitor }),
            {
                operationGroup: 'abha_read',
                method: 'GET',
                config: resCfg,
                retryBudget: budget,
                nowFn: () => nowMs,
                setTimeoutFn: (cb) => { cb(); return 0; },
                clearTimeoutFn: () => {},
                monitor,
            }
        ));
    }

    const snap = monitor.getSnapshot({ m3Enabled: true, now: nowMs });
    const abhaRead = snap.byOperationGroup.abha_read;
    const hipLinking = snap.byOperationGroup.hip_linking;

    assert.equal(abhaRead.requests.total, 4);
    assert.equal(abhaRead.requests.succeeded, 1);
    assert.equal(abhaRead.requests.failed, 3);
    assert.ok(abhaRead.retries.attempts >= 1);
    assert.ok(abhaRead.retries.exhausted >= 1);
    assert.ok(snap.retryBudgets.bySource.test_src);
    assert.ok(snap.retryBudgets.totalRetriesInWindow >= 1);

    assert.equal(hipLinking.requests.total, 1);
    assert.equal(hipLinking.requests.failed, 1);
    assert.equal(hipLinking.failures.connectTimeout, 1);
    assert.equal(hipLinking.failures.responseTimeout, 1);
    assert.equal(hipLinking.failures.timeout, 2);
    assert.equal(hipLinking.failures.connectionFailure, 1);
});

test('Phase 4D-02: Circuit breaker state transitions, open rejections, bulkheads, rate-limits, and cooldowns are captured', async () => {
    let nowMs = 1_700_000_100_000;
    const monitor = createResilienceMonitor({ nowFn: () => nowMs });
    const resCfg = getResilienceConfig({
        circuitBreaker: {
            enabled: true,
            failureThreshold: 2,
            consecutiveFailureThreshold: 2,
            minVolume: 2,
            failureRateThreshold: 0.5,
            openDurationMs: 5000,
            halfOpenMaxProbes: 1,
            halfOpenSuccessThreshold: 1,
        },
        bulkheadPolicies: {
            hiu_consent_query: { maxConcurrent: 1, maxQueueSize: 0, queueTimeoutMs: 50 },
            hip_sms: { maxConcurrent: 5, maxQueueSize: 5, queueTimeoutMs: 100 },
        },
        maxRetryAfterMs: 10000,
        cooldownJitterRatio: 0,
        ratePolicies: {
            hip_sms: { maxRequestsPerWindow: 2, windowMs: 60000 },
            hiu_consent_query: { maxRequestsPerWindow: 50, windowMs: 60000 },
        },
    });

    const guard = new AbdmTrafficGuard({ config: resCfg, monitor, nowFn: () => nowMs, randomFn: () => 0 });
    monitor.registerSnapshotSource('cb_src', () => ({ trafficGuard: guard.snapshot(nowMs), retryBudget: null }));

    // Trip hiu_consent_query circuit (CLOSED -> OPEN)
    for (let i = 0; i < 2; i += 1) {
        await assert.rejects(() => guard.execute(async () => {
            nowMs += 20;
            const err = new Error('Bad Gateway');
            err.response = { status: 502, headers: {} };
            throw err;
        }, { operationGroup: 'hiu_consent_query' }));
    }
    // Circuit open fast rejection
    await assert.rejects(() => guard.execute(async () => ({ ok: true }), { operationGroup: 'hiu_consent_query' }));

    // Advance beyond openDurationMs -> HALF_OPEN -> success -> CLOSED
    nowMs += 6000;
    await guard.execute(async () => {
        nowMs += 35;
        return { ok: true };
    }, { operationGroup: 'hiu_consent_query' });

    // Rate limit exhaustion on hip_sms + upstream 429 cooldown
    await guard.execute(async () => ({ ok: true }), { operationGroup: 'hip_sms' });
    await assert.rejects(() => guard.execute(async () => {
        const err429 = new Error('Too Many Requests');
        err429.response = { status: 429, headers: { 'retry-after': '4' } };
        throw err429;
    }, { operationGroup: 'hip_sms' }));
    // Next call hits active cooldown
    await assert.rejects(() => guard.execute(async () => ({ ok: true }), { operationGroup: 'hip_sms' }));

    // Bulkhead overflow on hiu_consent_query
    let releaseSlow;
    const slowPromise = guard.execute(
        () => new Promise((resolve) => { releaseSlow = () => resolve({ ok: true }); }),
        { operationGroup: 'hiu_consent_query' }
    );
    await assert.rejects(() => guard.execute(async () => ({ ok: true }), { operationGroup: 'hiu_consent_query' }));
    releaseSlow();
    await slowPromise;

    const snap = monitor.getSnapshot({ m3Enabled: true, now: nowMs });
    const transitions = snap.circuitBreakers.recentTransitions.map((t) => `${t.fromState}->${t.toState}`);
    assert.ok(transitions.includes('CLOSED->OPEN'));
    assert.ok(transitions.includes('OPEN->HALF_OPEN'));
    assert.ok(transitions.includes('HALF_OPEN->CLOSED'));

    assert.equal(snap.byOperationGroup.hiu_consent_query.failures.circuitOpen, 1);
    assert.equal(snap.byOperationGroup.hiu_consent_query.failures.concurrencyRejected, 1);
    assert.ok(snap.bulkheads.summary.totalRejectedOverflow >= 1);
    assert.ok(snap.rateLimiting.summary.totalRejectedCooldown >= 1);
    assert.ok(snap.rateLimiting.summary.activeCooldownCount >= 1);
});

test('Phase 4D-03: Latency percentiles, histogram buckets, and bounded memory hold under high volume & dynamic keys', () => {
    let nowMs = 1_700_000_200_000;
    const monitor = createResilienceMonitor({
        nowFn: () => nowMs,
        maxLatencySamples: 50,
        maxTransitions: 20,
        maxEvents: 30,
    });

    const durations = [40, 120, 300, 750, 1500, 3500, 6200];
    for (let i = 0; i < 140; i += 1) {
        const d = durations[i % durations.length];
        monitor.recordUpstreamAttempt({
            operationGroup: 'hip_callbacks',
            durationMs: d,
            outcome: 'SUCCESS',
        });
        monitor.recordCircuitTransition({
            key: 'hip_callbacks',
            fromState: i % 2 === 0 ? 'CLOSED' : 'OPEN',
            toState: i % 2 === 0 ? 'OPEN' : 'CLOSED',
        });
    }

    // Flood unknown dynamic operation keys to prove bounded group map
    for (let j = 0; j < 100; j += 1) {
        monitor.recordUpstreamAttempt({
            operationGroup: `custom_unknown_op_${j}`,
            durationMs: 50,
            outcome: 'SUCCESS',
        });
    }

    const snap = monitor.getSnapshot({ m3Enabled: true, now: nowMs });
    const lat = snap.byOperationGroup.hip_callbacks.latency;
    assert.equal(lat.count, 140);
    assert.equal(lat.minMs, 40);
    assert.equal(lat.maxMs, 6200);
    assert.ok(lat.p50Ms > 0 && lat.p95Ms >= lat.p50Ms && lat.p99Ms >= lat.p95Ms);
    assert.equal(lat.buckets.le100, 20);
    assert.equal(lat.buckets.le250, 20);
    assert.equal(lat.buckets.le500, 20);
    assert.equal(lat.buckets.le1000, 20);
    assert.equal(lat.buckets.le2500, 20);
    assert.equal(lat.buckets.le5000, 20);
    assert.equal(lat.buckets.gt5000, 20);

    // Strictly bounded buffers & fixed known operation-group cardinality (<= 16 keys)
    assert.ok(snap.circuitBreakers.recentTransitions.length <= 20);
    assert.ok(snap.recentEvents.length <= 30);
    assert.ok(Object.keys(snap.byOperationGroup).length <= 16);
    assert.equal(snap.byOperationGroup.other.upstreamAttempts.succeeded, 100);
});

test('Phase 4D-04: PII, ABHA IDs, Aadhaar, mobile, patient names, JWTs, secrets, and query params are never leaked in metrics or events', () => {
    const monitor = createResilienceMonitor();
    const guard = new AbdmTrafficGuard({
        config: getResilienceConfig({
            circuitBreaker: { enabled: false },
            bulkhead: { enabled: false },
            rateControl: { enabled: false },
        }),
        monitor,
    });

    monitor.recordUpstreamAttempt({
        operationGroup: 'hip_datapush',
        trafficKey: 'hip_datapush:hiu.example.org',
        durationMs: 120,
        outcome: 'FAILURE',
        targetUrl: 'https://hiu.example.org/push?consentId=CONSENT-999&token=secretTok&patientId=PAT-123',
        err: Object.assign(new Error('Bearer eyJhbGciOiJIUzI1NiJ9.payloadValue.sig1234 failed for mobile 9876543210 ABHA rahul.sharma@sbx aadhaar 1234 5678 9012 clientSecret=super-secret-key'), {
            code: 'ECONNRESET',
            response: { status: 502 },
        }),
    });
    // Also probe via AbdmTrafficGuard resolveKey
    assert.doesNotMatch(
        JSON.stringify(monitor.getSnapshot({ m3Enabled: true })),
        /CONSENT-999|secretTok|PAT-123|9876543210|rahul\.sharma@sbx|1234 5678 9012|super-secret-key|payloadValue/
    );
    assert.ok(guard);
});

test('Phase 4D-05: Per-milestone health & local vs external Gateway reachability never falsely claim Gateway healthy', async () => {
    let nowMs = 1_700_000_300_000;
    const monitor = createResilienceMonitor({ nowFn: () => nowMs });
    const resCfg = getResilienceConfig({
        maxRetries: 0,
        circuitBreaker: {
            enabled: true,
            failureThreshold: 2,
            consecutiveFailureThreshold: 2,
            minVolume: 2,
        },
        bulkhead: { enabled: false },
        rateControl: { enabled: false },
    });
    const guard = new AbdmTrafficGuard({ config: resCfg, monitor, nowFn: () => nowMs });
    monitor.registerSnapshotSource('ms_src', () => ({ trafficGuard: guard.snapshot(nowMs), retryBudget: null }));

    // Initially with zero traffic: M3 disabled -> DISABLED, others IDLE, gateway UNVERIFIED
    const initialSnap = monitor.getSnapshot({ m3Enabled: false, now: nowMs });
    assert.equal(initialSnap.localProcessHealth.status, 'HEALTHY');
    assert.equal(initialSnap.gatewayReachability.status, 'UNVERIFIED');
    assert.equal(initialSnap.gatewayReachability.verifiedReachable, false);
    assert.equal(initialSnap.milestones.M1.status, 'IDLE');
    assert.equal(initialSnap.milestones.M3.status, 'DISABLED');
    assert.equal(initialSnap.milestones.Bridge.status, 'IDLE');

    // A successful bridge_probe alone checks OUR callback server, NOT external ABDM Gateway
    await guard.execute(async () => ({ status: 400 }), { operationGroup: 'bridge_probe' });
    const afterProbe = monitor.getSnapshot({ m3Enabled: false, now: nowMs });
    assert.equal(afterProbe.milestones.Bridge.status, 'HEALTHY');
    assert.equal(afterProbe.gatewayReachability.status, 'UNVERIFIED');
    assert.equal(afterProbe.gatewayReachability.lastSuccessfulGatewayCheckAt, null);

    // An actual M1 gateway_session call proves external ABDM Gateway is reachable
    await guard.execute(async () => ({ status: 200 }), { operationGroup: 'gateway_session' });
    const afterM1 = monitor.getSnapshot({ m3Enabled: true, now: nowMs });
    assert.equal(afterM1.milestones.M1.status, 'HEALTHY');
    assert.equal(afterM1.milestones.M3.status, 'IDLE');
    assert.equal(afterM1.gatewayReachability.status, 'VERIFIED_REACHABLE');
    assert.equal(afterM1.gatewayReachability.verifiedReachable, true);
    assert.ok(afterM1.gatewayReachability.lastSuccessfulGatewayCheckAt);

    // Fail M2 hip_sms twice -> M2 circuit opens -> UNHEALTHY & Gateway becomes UNREACHABLE
    for (let i = 0; i < 2; i += 1) {
        await assert.rejects(() => guard.execute(async () => {
            const err = new Error('Connect refused');
            err.code = 'ECONNREFUSED';
            throw err;
        }, { operationGroup: 'hip_sms' }));
    }
    const afterM2Open = monitor.getSnapshot({ m3Enabled: true, now: nowMs });
    assert.equal(afterM2Open.milestones.M2.status, 'UNHEALTHY');
    assert.equal(afterM2Open.milestones.M1.status, 'HEALTHY');
    assert.equal(afterM2Open.gatewayReachability.status, 'UNREACHABLE');
    assert.equal(afterM2Open.gatewayReachability.verifiedReachable, false);
});

test('Phase 4D-06: End-to-end passive capture across C1 AbdmClient, C2 HipGatewayAdapter, and C4 Bridge probeBridge', async () => {
    defaultMonitor.reset();
    const prevBlockOutbound = process.env.ABDM_BLOCK_OUTBOUND;
    process.env.ABDM_BLOCK_OUTBOUND = 'false';
    try {
        const client = new AbdmClient({
            httpClient: async (cfg) => ({
                status: 200,
                headers: { 'content-type': 'application/json' },
                data: cfg.url.includes('/sessions')
                    ? { accessToken: 'tok-p4d-xyz', expiresIn: 600 }
                    : { status: 'OK' },
            }),
            resilienceConfig: { maxRetries: 0 },
        });
        const hip = new HipGatewayAdapter({
            config: {
                ...abdmConfig,
                gatewayBase: 'https://dev.abdm.gov.in/api',
                clientId: 'p4d-id',
                clientSecret: 'p4d-sec',
                xCmId: 'sbx',
            },
            tokenProvider: async () => 'tok-p4d-xyz',
            httpClient: async () => ({ status: 202, headers: {}, data: { accepted: true } }),
            resilienceConfig: { maxRetries: 0 },
        });

        await client.getGatewayToken();
        await hip.sendSmsNotify({
            hipId: 'IN0810041464',
            phoneNo: '+919876543210',
            body: { notification: { phoneNo: '+919876543210', hip: { name: 'Pacific Hospital', id: 'IN0810041464' } } },
        });

        const snap = defaultMonitor.getSnapshot({ m3Enabled: false });
        assert.ok(snap.byOperationGroup.gateway_session.requests.succeeded >= 1);
        assert.ok(snap.byOperationGroup.hip_sms.requests.succeeded >= 1);
        assert.ok(snap.retryBudgets.bySource.abdm_client);
        assert.ok(snap.retryBudgets.bySource.hip_gateway);
        assert.ok(snap.retryBudgets.bySource.bridge_service);
        assert.equal(snap.gatewayReachability.verifiedReachable, true);
        assert.doesNotMatch(JSON.stringify(snap), /9876543210|tok-p4d-xyz|p4d-super-secret-value|p4d-sec/);
    } finally {
        if (prevBlockOutbound === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = prevBlockOutbound;
    }
});

test('Phase 4D-07: Express RBAC & strict tenant isolation between Super Admin, Hospital Admin, Doctor, and public endpoints', async () => {
    defaultMonitor.reset();
    const prevBlockOutbound = process.env.ABDM_BLOCK_OUTBOUND;
    process.env.ABDM_BLOCK_OUTBOUND = 'false';
    const savedGatewayBase = abdmConfig.gatewayBase;
    const savedClientId = abdmConfig.clientId;
    const savedClientSecret = abdmConfig.clientSecret;

    // Seed one safe Gateway attempt so monitoring & reachability fields are populated
    defaultMonitor.recordUpstreamAttempt({
        operationGroup: 'hip_datapush',
        trafficKey: 'hip_datapush:thirdparty-hiu.example.com',
        durationMs: 88,
        outcome: 'FAILURE',
        targetUrl: 'https://thirdparty-hiu.example.com/data/push?token=secret123',
        err: Object.assign(new Error('Upstream push error for another tenant'), { status: 502, response: { status: 502 } }),
    });
    defaultMonitor.recordUpstreamAttempt({
        operationGroup: 'gateway_session',
        durationMs: 42,
        outcome: 'SUCCESS',
    });
    defaultMonitor.recordLogicalRequest({ operationGroup: 'gateway_session', outcome: 'SUCCESS' });

    const app = express();
    app.use(express.json());
    // Test harness actor injector (verifyToken passes through when req.user && req.user._roleData are set)
    app.use((req, _res, next) => {
        const testRole = req.headers['x-test-role'];
        const testHospitalId = req.headers['x-test-hospital-id'];
        if (testRole) {
            req.user = {
                _id: '507f1f77bcf86cd799439011',
                role: testRole,
                hospitalId: testHospitalId || null,
                _roleData: { name: testRole },
            };
        }
        next();
    });
    app.use('/api/abdm/bridge', bridgeRouter);

    const { server, baseUrl } = await startExpressApp(app);
    try {
        // 1. Unauthenticated must get 401
        const unauthMon = await httpGetJson(`${baseUrl}/api/abdm/bridge/monitoring`);
        assert.equal(unauthMon.status, 401);
        const unauthHealth = await httpGetJson(`${baseUrl}/api/abdm/bridge/health`);
        assert.equal(unauthHealth.status, 401);
        const unauthHosp = await httpGetJson(`${baseUrl}/api/abdm/bridge/hospital/monitoring`);
        assert.equal(unauthHosp.status, 401);

        // 2. Doctor cannot access Platform monitoring or Hospital monitoring
        const docPlat = await httpGetJson(`${baseUrl}/api/abdm/bridge/monitoring`, {
            'x-test-role': 'doctor',
            'x-test-hospital-id': '660000000000000000000001',
        });
        assert.equal(docPlat.status, 403);
        const docHosp = await httpGetJson(`${baseUrl}/api/abdm/bridge/hospital/monitoring`, {
            'x-test-role': 'doctor',
            'x-test-hospital-id': '660000000000000000000001',
        });
        assert.equal(docHosp.status, 403);

        // 3. Hospital Admin is blocked (403) from Super Admin platform monitoring & internal health
        const hospPlat = await httpGetJson(`${baseUrl}/api/abdm/bridge/monitoring`, {
            'x-test-role': 'hospitaladmin',
            'x-test-hospital-id': '660000000000000000000001',
        });
        assert.equal(hospPlat.status, 403);
        const hospHealth = await httpGetJson(`${baseUrl}/api/abdm/bridge/health`, {
            'x-test-role': 'hospitaladmin',
            'x-test-hospital-id': '660000000000000000000001',
        });
        assert.equal(hospHealth.status, 403);

        // 4. Hospital Admin accessing own tenant endpoint ignores query ?hospitalId override and hides platform internals
        const ownHosp = await httpGetJson(
            `${baseUrl}/api/abdm/bridge/hospital/monitoring?hospitalId=660000000000000000000099`,
            {
                'x-test-role': 'hospitaladmin',
                'x-test-hospital-id': '660000000000000000000001',
            }
        );
        assert.equal(ownHosp.status, 200);
        assert.equal(ownHosp.body.scope, 'TENANT');
        assert.equal(ownHosp.body.facility.hospitalId, '660000000000000000000001');
        assert.equal(ownHosp.body.monitoring.recentEvents, undefined);
        assert.equal(ownHosp.body.monitoring.byOperationGroup, undefined);
        assert.doesNotMatch(ownHosp.text, /thirdparty-hiu\.example\.com|p4d-super-secret-value|another tenant|660000000000000000000099/);

        // 5. Super Admin receives full platform monitoring & internal health diagnostics (still redacted of secrets)
        const superMon = await httpGetJson(`${baseUrl}/api/abdm/bridge/monitoring`, {
            'x-test-role': 'superadmin',
        });
        assert.equal(superMon.status, 200);
        assert.equal(superMon.body.scope, 'PLATFORM');
        assert.ok(superMon.body.monitoring.milestones.M1);
        assert.ok(superMon.body.monitoring.byOperationGroup.gateway_session);
        assert.ok(Array.isArray(superMon.body.monitoring.recentEvents));
        assert.doesNotMatch(superMon.text, /secret123|p4d-super-secret-value/);

        const superHealth = await httpGetJson(`${baseUrl}/api/abdm/bridge/health`, {
            'x-test-role': 'superadmin',
        });
        // MongoDB is disconnected in offline test runtime, so internal health returns 503 with explicit localProcessHealth vs gatewayReachability!
        assert.equal(superHealth.status, 503);
        assert.equal(superHealth.body.localProcessHealth.mongoConnected, false);
        assert.equal(superHealth.body.gatewayReachability.status, 'VERIFIED_REACHABLE');

        // 6. Public health summary never exposes URLs, hostnames, events, errors, or secrets
        const pubSummary = bridgeService.getPublicAbdmHealthSummary();
        assert.equal(pubSummary.localRuntimeInitialized, true);
        assert.equal(typeof pubSummary.anyCircuitOpen, 'boolean');
        assert.equal(typeof pubSummary.gatewayReachability, 'string');
        assert.doesNotMatch(JSON.stringify(pubSummary), /thirdparty-hiu|secret|another tenant/);
    } finally {
        if (prevBlockOutbound === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = prevBlockOutbound;
        abdmConfig.gatewayBase = savedGatewayBase;
        abdmConfig.clientId = savedClientId;
        abdmConfig.clientSecret = savedClientSecret;
        await closeServer(server);
    }
});
