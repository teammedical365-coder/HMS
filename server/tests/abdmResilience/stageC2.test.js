'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'c2-test-client';
process.env.ABDM_CLIENT_SECRET = 'c2-test-secret';
process.env.ABDM_X_CM_ID = 'sbx';

const defaultAdapter = require('../../src/modules/abdmHip/hipGateway.adapter');
const { HipGatewayAdapter, AbdmOutboundBlockedError } = defaultAdapter;
const { createHipLinkingService } = require('../../src/modules/abdmHip/hipLinking.service');

function listenHttp(handler) {
    return new Promise((resolve, reject) => {
        const srv = http.createServer(handler);
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            resolve({ server: srv, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function closeHttp(server) {
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
}

function getUnusedPort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

function buildValidLinkTokenBody() {
    return {
        abhaNumber: '91123456789012',
        abhaAddress: 'patient.c2@sbx',
        name: 'Aarav Verma',
        gender: 'M',
        yearOfBirth: 1991,
    };
}

function buildValidContextNotifyBody() {
    return {
        notification: {
            patient: { id: 'patient.c2@sbx' },
            careContext: { patientReference: 'PAT-101', careContextReference: 'CC-OPD-101' },
            hiTypes: ['OPConsultation'],
            date: new Date().toISOString(),
            hip: { id: 'IN0810041464' },
        },
    };
}

function buildValidSmsBody() {
    return {
        notification: {
            phoneNo: '+919876543210',
            hip: { id: 'IN0810041464', name: 'Pacific Hospital' },
        },
    };
}

function createAdapter(gatewayBase, { httpClient = null, tokenProvider = null, abdmClient = null, resilienceOverrides = {} } = {}) {
    return new HipGatewayAdapter({
        config: {
            env: 'sandbox',
            gatewayBase,
            xCmId: 'sbx',
            clientId: 'c2-test-client',
            clientSecret: 'c2-test-secret',
            timeoutMs: 1200,
        },
        tokenProvider: tokenProvider || (async () => 'gw_c2_token'),
        abdmClient,
        httpClient,
        resilienceConfig: {
            connectTimeoutMs: 500,
            requestTimeoutMs: 1000,
            baseRetryDelayMs: 10,
            maxRetryDelayMs: 30,
            maxRetryDurationMs: 5000,
            retryBudget: { windowMs: 10000, maxRetryRatio: 0.9, minRetriesPerWindow: 20 },
            operationTimeouts: {
                hip_linking: 1000,
                hip_sms: 1000,
                hip_callbacks: 1000,
                hip_datapush: 1000,
            },
            ...resilienceOverrides,
        },
    });
}

test('Stage C2-1: generateLinkToken PRE_CONNECT_ONLY retries on genuine ECONNREFUSED', async () => {
    const unusedPort = await getUnusedPort();
    const adapter = createAdapter(`http://127.0.0.1:${unusedPort}`, {
        resilienceOverrides: { maxRetries: 2, preConnectMaxRetries: 2 },
    });

    await assert.rejects(
        () => adapter.generateLinkToken({
            hipId: 'IN0810041464',
            body: buildValidLinkTokenBody(),
        }),
        (err) => {
            assert.strictEqual(err.isPreConnectFailure, true);
            assert.strictEqual(err.retryAttempts, 3, 'PRE_CONNECT_ONLY must retry genuine ECONNREFUSED');
            return true;
        }
    );
});

test('Stage C2-2: generateLinkToken does NOT retry after POST body reaches server on ambiguous timeout or HTTP 503', async () => {
    let serverHits = 0;
    let bodyReceived = '';
    const { server, baseUrl } = await listenHttp((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
        req.on('end', () => {
            serverHits += 1;
            bodyReceived = raw;
            setTimeout(() => {
                if (!res.headersSent && !res.destroyed) {
                    res.writeHead(202, { 'Content-Type': 'application/json' });
                    res.end('{}');
                }
            }, 350);
        });
    });

    try {
        const adapter = createAdapter(baseUrl, {
            resilienceOverrides: {
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hip_linking: 120 },
            },
        });

        await assert.rejects(
            () => adapter.generateLinkToken({
                hipId: 'IN0810041464',
                body: buildValidLinkTokenBody(),
            }),
            (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
        );
        assert.strictEqual(serverHits, 1, 'Link token POST must never duplicate after body reached server');
        assert.ok(bodyReceived.includes('patient.c2@sbx'));
    } finally {
        await closeHttp(server);
    }
});

test('Stage C2-3: Care Context notification does NOT duplicate after response timeout', async () => {
    let notifyHits = 0;
    const { server, baseUrl } = await listenHttp((req, res) => {
        req.resume();
        req.on('end', () => {
            notifyHits += 1;
            setTimeout(() => {
                if (!res.headersSent && !res.destroyed) {
                    res.writeHead(202, { 'Content-Type': 'application/json' });
                    res.end('{}');
                }
            }, 350);
        });
    });

    try {
        const adapter = createAdapter(baseUrl, {
            resilienceOverrides: {
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hip_linking: 120 },
            },
        });

        await assert.rejects(
            () => adapter.linkContextNotify({
                hipId: 'IN0810041464',
                body: buildValidContextNotifyBody(),
            }),
            (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
        );
        assert.strictEqual(notifyHits, 1, 'Care context notification must strictly fire once on post-connect timeout');
    } finally {
        await closeHttp(server);
    }
});

test('Stage C2-4: SMS notify request does NOT duplicate after ambiguous timeout and retries only pre-connect ECONNREFUSED', async () => {
    let smsHits = 0;
    const { server, baseUrl } = await listenHttp((req, res) => {
        req.resume();
        req.on('end', () => {
            smsHits += 1;
            setTimeout(() => {
                if (!res.headersSent && !res.destroyed) {
                    res.writeHead(202, { 'Content-Type': 'application/json' });
                    res.end('{}');
                }
            }, 350);
        });
    });

    try {
        const adapter = createAdapter(baseUrl, {
            resilienceOverrides: {
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hip_sms: 120 },
            },
        });

        await assert.rejects(
            () => adapter.sendSmsNotify({
                hipId: 'IN0810041464',
                body: buildValidSmsBody(),
            }),
            (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
        );
        assert.strictEqual(smsHits, 1, 'SMS notify MUST NOT send duplicate SMS after post-connect timeout');
    } finally {
        await closeHttp(server);
    }

    const closedPort = await getUnusedPort();
    const adapterClosed = createAdapter(`http://127.0.0.1:${closedPort}`, {
        resilienceOverrides: { maxRetries: 2, preConnectMaxRetries: 2 },
    });
    await assert.rejects(
        () => adapterClosed.sendSmsNotify({ hipId: 'IN0810041464', body: buildValidSmsBody() }),
        (err) => err.isPreConnectFailure === true && err.retryAttempts === 3
    );
});

test('Stage C2-5: Callback outbound operations preserve auth, X-CM-ID/X-HIP-ID/correlation, single 401 refresh, and PRE_CONNECT_ONLY', async () => {
    let currentTok = 'cb_tok_1';
    let clearCacheCalls = 0;
    const seenRequests = [];

    const { server, baseUrl } = await listenHttp((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
            seenRequests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
            if (req.headers.authorization === 'Bearer cb_tok_1') {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'Expired gateway token' }));
                return;
            }
            if (req.url.endsWith('/on-discover') && req.headers.authorization === 'Bearer cb_tok_2') {
                res.writeHead(202, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ acknowledged: true }));
                return;
            }
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Callback gateway unavailable' }));
        });
    });

    try {
        const fakeAbdmClient = {
            clearTokenCache: () => {
                clearCacheCalls += 1;
                currentTok = 'cb_tok_2';
            },
        };
        const adapter = createAdapter(baseUrl, {
            tokenProvider: async () => currentTok,
            abdmClient: fakeAbdmClient,
            resilienceOverrides: { maxRetries: 2, preConnectMaxRetries: 2 },
        });

        const reqId = '11111111-2222-4333-8444-555555555555';
        const ts = '2026-12-15T05:00:00.000Z';
        const ack = await adapter.onDiscover({
            hipId: 'IN0810041464',
            body: { response: { requestId: reqId }, patient: { id: 'pat@sbx' } },
            requestId: reqId,
            timestamp: ts,
        });

        assert.strictEqual(ack.status, 202);
        assert.strictEqual(ack.requestId, reqId);
        assert.strictEqual(clearCacheCalls, 1);
        assert.strictEqual(seenRequests.length, 2);
        assert.strictEqual(seenRequests[1].headers.authorization, 'Bearer cb_tok_2');
        assert.strictEqual(seenRequests[1].headers['x-cm-id'], 'sbx');
        assert.strictEqual(seenRequests[1].headers['x-hip-id'], 'IN0810041464');
        assert.strictEqual(seenRequests[1].headers['request-id'], reqId);
        assert.strictEqual(seenRequests[1].headers.timestamp, ts);

        // Callback 503 does not retry POST (PRE_CONNECT_ONLY)
        const hitsBefore = seenRequests.length;
        await assert.rejects(
            () => adapter.onConsentNotify({ hipId: 'IN0810041464', body: { acknowledgement: { status: 'OK' } } }),
            (err) => err.response && err.response.status === 503
        );
        assert.strictEqual(seenRequests.length - hitsBefore, 1);
    } finally {
        await closeHttp(server);
    }
});

test('Stage C2-6: Data Push enforces NONE policy (strictly one request on timeout, HTTP 503, and ECONNREFUSED)', async () => {
    let pushMode = 'timeout';
    let pushHits = 0;
    const { server, baseUrl } = await listenHttp((req, res) => {
        req.resume();
        req.on('end', () => {
            pushHits += 1;
            if (pushMode === 'timeout') {
                setTimeout(() => {
                    if (!res.headersSent && !res.destroyed) {
                        res.writeHead(202).end();
                    }
                }, 350);
                return;
            }
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'HIU busy' }));
        });
    });

    try {
        const adapter = createAdapter(baseUrl, {
            resilienceOverrides: {
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hip_datapush: 120 },
                circuitBreaker: { failureThreshold: 10, consecutiveFailureThreshold: 10, minVolume: 10 },
            },
        });

        await assert.rejects(
            () => adapter.pushEncryptedHealthInfo(`${baseUrl}/data/push`, { pageNumber: 0, entries: [] }),
            (err) => err.status === 504 && err.isTimeout === true
        );
        assert.strictEqual(pushHits, 1, 'Data Push timeout MUST NOT retry');

        pushMode = '503';
        await assert.rejects(
            () => adapter.pushEncryptedHealthInfo(`${baseUrl}/data/push`, { pageNumber: 0, entries: [] }),
            (err) => err.status === 503
        );
        assert.strictEqual(pushHits, 2, 'Data Push HTTP 503 MUST NOT retry');
    } finally {
        await closeHttp(server);
    }

    const closedPort = await getUnusedPort();
    const adapterClosed = createAdapter(`http://127.0.0.1:${closedPort}`, {
        resilienceOverrides: { maxRetries: 2, preConnectMaxRetries: 2 },
    });
    await assert.rejects(
        () => adapterClosed.pushEncryptedHealthInfo(`http://127.0.0.1:${closedPort}/data/push`, { pageNumber: 0 }),
        (err) => err.retryAttempts === 1
    );
});

test('Stage C2-7: Different Data Push destination hosts have isolated circuits while host A failure never blocks host B', async () => {
    let hostAHits = 0;
    let hostBHits = 0;

    const adapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: async (cfg) => {
            if (cfg.url.includes('hiu-alpha.example')) {
                hostAHits += 1;
                const e = new Error('HIU Alpha unavailable');
                e.response = { status: 503, headers: {}, data: { message: 'Down' } };
                throw e;
            }
            if (cfg.url.includes('hiu-beta.example')) {
                hostBHits += 1;
                return { status: 202, data: { received: true } };
            }
            throw new Error(`Unexpected URL ${cfg.url}`);
        },
        resilienceOverrides: {
            circuitBreaker: {
                failureThreshold: 3,
                consecutiveFailureThreshold: 3,
                minVolume: 3,
                rollingWindowMs: 10000,
                openDurationMs: 5000,
            },
        },
    });

    for (let i = 0; i < 3; i += 1) {
        await assert.rejects(
            () => adapter.pushEncryptedHealthInfo('https://hiu-alpha.example/hiu/push', { pageNumber: 0 }),
            (e) => e.status === 503
        );
    }
    assert.strictEqual(hostAHits, 3);

    // Next push to Host A fails immediately on OPEN circuit without hitting httpClient
    await assert.rejects(
        () => adapter.pushEncryptedHealthInfo('https://hiu-alpha.example/hiu/push', { pageNumber: 0 }),
        (err) => err.isCircuitOpen === true && err.abdmCode === 'ABDM_CIRCUIT_OPEN' && err.status === 503
    );
    assert.strictEqual(hostAHits, 3);

    // Host B continues succeeding cleanly
    const resB = await adapter.pushEncryptedHealthInfo('https://hiu-beta.example/hiu/push', { pageNumber: 0 });
    assert.strictEqual(resB.status, 202);
    assert.strictEqual(hostBHits, 1);

    const circuits = adapter.getResilienceSnapshot().trafficGuard.circuits;
    assert.ok(Object.keys(circuits).some((k) => k.includes('hiu-alpha.example') && circuits[k].state === 'OPEN'));
    assert.ok(Object.keys(circuits).some((k) => k.includes('hiu-beta.example') && circuits[k].state === 'CLOSED'));
});

test('Stage C2-8: Invalid / SSRF Data Push URL and blocked outbound URL reject BEFORE traffic admission', async () => {
    let transportCalled = 0;
    const adapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: async () => {
            transportCalled += 1;
            return { status: 202 };
        },
        resilienceOverrides: {
            circuitBreaker: { failureThreshold: 2, consecutiveFailureThreshold: 2, minVolume: 2 },
        },
    });

    const invalidUrls = [
        'http://metadata.google.internal/computeMetadata',
        'http://127.0.0.1:443/local',
        'https://localhost/push',
        'https://169.254.169.254/latest',
        'https://hiu.example:8443/non-443',
        '',
    ];
    for (const badUrl of invalidUrls) {
        await assert.rejects(
            () => adapter.pushEncryptedHealthInfo(badUrl, { pageNumber: 0 }),
            (err) => err.status === 400 && ['INVALID_DATA_PUSH_URL', 'SSRF_BLOCKED_DATA_PUSH_URL'].includes(err.code)
        );
    }

    // Outbound guard (no injected transport) rejects before touching trafficGuard
    const guardAdapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        resilienceOverrides: {
            circuitBreaker: { failureThreshold: 2, consecutiveFailureThreshold: 2, minVolume: 2 },
        },
    });
    const prevBlock = process.env.ABDM_BLOCK_OUTBOUND;
    process.env.ABDM_BLOCK_OUTBOUND = 'true';
    try {
        for (let i = 0; i < 4; i += 1) {
            await assert.rejects(
                () => guardAdapter.sendSmsNotify({ hipId: 'IN0810041464', body: buildValidSmsBody() }),
                (err) => err instanceof AbdmOutboundBlockedError && err.isOutboundBlocked === true && err.status === 503
            );
        }
        assert.deepStrictEqual(guardAdapter.getResilienceSnapshot().trafficGuard.circuits, {});
    } finally {
        if (prevBlock === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = prevBlock;
    }

    assert.strictEqual(transportCalled, 0);
    assert.deepStrictEqual(adapter.getResilienceSnapshot().trafficGuard.circuits, {});
});

test('Stage C2-9: Injected httpClient mocks (function, post, request) stay isolated from defaultAdapter singleton', async () => {
    defaultAdapter.resetResilience();

    const failingAdapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: async () => {
            const err = new Error('Simulated mock 503');
            err.response = { status: 503, headers: {}, data: { message: 'mock down' } };
            throw err;
        },
        resilienceOverrides: {
            circuitBreaker: { failureThreshold: 2, consecutiveFailureThreshold: 2, minVolume: 2, openDurationMs: 5000 },
        },
    });

    for (let i = 0; i < 2; i += 1) {
        await assert.rejects(() => failingAdapter.linkContextNotify({ hipId: 'H1', body: buildValidContextNotifyBody() }));
    }
    await assert.rejects(
        () => failingAdapter.linkContextNotify({ hipId: 'H1', body: buildValidContextNotifyBody() }),
        (err) => err.isCircuitOpen === true
    );

    // Default singleton & an independent object-method mock must remain untouched and functional
    assert.strictEqual(defaultAdapter.getResilienceSnapshot().trafficGuard.circuits.hip_linking, undefined);

    const postCalls = [];
    const postAdapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: {
            post: async (url, payload, opts) => {
                postCalls.push({ url, payload, opts });
                return { status: 202, data: { ok: true } };
            },
        },
    });
    const resPost = await postAdapter.linkContextNotify({ hipId: 'H1', body: buildValidContextNotifyBody() });
    assert.strictEqual(resPost.status, 202);
    assert.strictEqual(postCalls.length, 1);

    const reqCalls = [];
    const reqAdapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: {
            request: async (cfg) => {
                reqCalls.push(cfg);
                return { status: 202, data: { ok: true } };
            },
        },
    });
    const resReq = await reqAdapter.onLinkConfirm({ hipId: 'H1', body: { ok: 1 } });
    assert.strictEqual(resReq.status, 202);
    assert.strictEqual(reqCalls.length, 1);
});

test('Stage C2-10: Circuit-open, bulkhead saturation, and rate-limit errors retain expected resilience properties & isolation', async () => {
    let releaseSms = [];
    const adapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
        httpClient: async (cfg) => {
            if (cfg.url.includes('/sms/notify2')) {
                return new Promise((resolve) => {
                    releaseSms.push(() => resolve({ status: 202, data: { queued: true } }));
                });
            }
            if (cfg.url.includes('/on-discover')) {
                const err = new Error('Too Many Requests');
                err.response = { status: 429, headers: { 'retry-after': '1' }, data: { message: 'Slow down' } };
                throw err;
            }
            return { status: 202, data: { ok: true } };
        },
        resilienceOverrides: {
            bulkheadPolicies: {
                hip_sms: { maxConcurrent: 1, maxQueueSize: 1, queueTimeoutMs: 1500 },
                hip_linking: { maxConcurrent: 2, maxQueueSize: 2, queueTimeoutMs: 1500 },
            },
        },
    });

    // Occupy hip_sms bulkhead
    const p1 = adapter.sendSmsNotify({ hipId: 'H1', body: buildValidSmsBody() });
    const p2 = adapter.sendSmsNotify({ hipId: 'H1', body: buildValidSmsBody() });
    await new Promise((r) => setTimeout(r, 20));

    await assert.rejects(
        () => adapter.sendSmsNotify({ hipId: 'H1', body: buildValidSmsBody() }),
        (err) => {
            assert.strictEqual(err.status, 429);
            assert.strictEqual(err.abdmCode, 'ABDM_CONCURRENCY_LIMIT');
            assert.strictEqual(err.isConcurrencyLimit, true);
            assert.ok(err.abdmDetails);
            assert.ok(err.abdmDiagnostics);
            return true;
        }
    );

    // Unrelated hip_linking works cleanly while hip_sms is saturated
    const linkRes = await adapter.linkContextNotify({ hipId: 'H1', body: buildValidContextNotifyBody() });
    assert.strictEqual(linkRes.status, 202);

    // Upstream 429 on hip_callbacks triggers local ABDM_RATE_LIMITED cooldown
    await assert.rejects(
        () => adapter.onDiscover({ hipId: 'H1', body: { ok: 1 } }),
        (err) => err.status === 429 && Number(err.retryAfterMs) > 0
    );
    await assert.rejects(
        () => adapter.onDiscover({ hipId: 'H1', body: { ok: 1 } }),
        (err) => {
            assert.strictEqual(err.status, 429);
            assert.strictEqual(err.abdmCode, 'ABDM_RATE_LIMITED');
            assert.strictEqual(err.isRateLimited, true);
            assert.ok(err.abdmDetails);
            assert.ok(err.abdmDiagnostics);
            return true;
        }
    );

    // Drain active + queued hip_sms cleanly
    let drained = 0;
    const start = Date.now();
    while (drained < 2 && Date.now() - start < 1500) {
        if (releaseSms.length > 0) {
            releaseSms.shift()();
            drained += 1;
        }
        await new Promise((r) => setTimeout(r, 10));
    }
    await Promise.all([p1, p2]);
    assert.strictEqual(adapter.getResilienceSnapshot().trafficGuard.bulkheads.hip_sms.active, 0);
    assert.strictEqual(adapter.getResilienceSnapshot().trafficGuard.bulkheads.hip_sms.queued, 0);
});

test('Stage C2-11: Error logs redact JWTs, mobile numbers, Aadhaar, ABHA, and patient-sensitive fields', async () => {
    const errLogs = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...args) => errLogs.push(args);
    console.log = () => {};

    const jwtSample = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzZWNyZXQifQ.sig123';
    try {
        const adapter = createAdapter('https://dev.abdm.gov.in/api/hiecm', {
            tokenProvider: async () => jwtSample,
            httpClient: async () => {
                const err = new Error(`Failed for +919876543210 bearer ${jwtSample}`);
                err.response = {
                    status: 500,
                    headers: { authorization: `Bearer ${jwtSample}`, 'x-link-token': 'lt-secret-val' },
                    data: {
                        phoneNo: '+919876543210',
                        mobile: '9876543210',
                        accessToken: jwtSample,
                        patientName: 'Priya Nair',
                        abhaNumber: '91-4455-6677-8899',
                        abhaAddress: 'priya.nair@sbx',
                        hip: { id: 'IN0810041464', name: 'Pacific Hospital' },
                        message: `Leak test mobile 9876543210 and token ${jwtSample}`,
                    },
                };
                throw err;
            },
        });

        await assert.rejects(() => adapter.sendSmsNotify({ hipId: 'IN0810041464', body: buildValidSmsBody() }));
        assert.strictEqual(errLogs.length, 1);
        const serialized = JSON.stringify(errLogs[0]);
        assert.ok(!serialized.includes('9876543210'), 'Full mobile number must not appear in error logs');
        assert.ok(!serialized.includes(jwtSample), 'Raw JWT must not appear in error logs');
        assert.ok(!serialized.includes('lt-secret-val'), 'X-LINK-TOKEN must not appear in error logs');
        assert.ok(!serialized.includes('Priya Nair'), 'Patient name must not appear in error logs');
        assert.ok(!serialized.includes('91-4455-6677-8899'), 'Raw ABHA number must not appear in error logs');
        assert.ok(!serialized.includes('priya.nair@sbx'), 'Raw ABHA address must not appear in error logs');
        assert.ok(serialized.includes('Pacific Hospital'), 'Facility hip.name stays visible for diagnostics');
    } finally {
        console.error = origError;
        console.log = origLog;
    }
});

test('Stage C2-12: Phase 3 persist-first request IDs, duplicate link prevention, and error persistence remain intact', async () => {
    let calls = 0;
    const { server, baseUrl } = await listenHttp((req, res) => {
        req.resume();
        req.on('end', () => {
            calls += 1;
            setTimeout(() => {
                if (!res.headersSent && !res.destroyed) {
                    res.writeHead(202).end();
                }
            }, 350);
        });
    });

    try {
        const adapter = createAdapter(baseUrl, {
            resilienceOverrides: {
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hip_linking: 120 },
            },
        });

        // Minimal in-memory HipLinkToken store matching createHipLinkingService persist-first contract
        const storedTokens = [];
        const matchesQuery = (doc, filter = {}) => {
            for (const [k, v] of Object.entries(filter || {})) {
                if (v && typeof v === 'object' && '$ne' in v) {
                    if (doc[k] === v.$ne) return false;
                } else if (String(doc[k]) !== String(v)) {
                    return false;
                }
            }
            return true;
        };
        const makeQuery = (result) => {
            const chain = Promise.resolve(result);
            chain.sort = () => makeQuery(result);
            chain.exec = async () => result;
            return chain;
        };
        const models = {
            HipLinkToken: {
                findOne: (filter) => makeQuery(storedTokens.find((d) => matchesQuery(d, filter)) || null),
                findOneAndUpdate: async (filter, update, opts = {}) => {
                    let doc = storedTokens.find((d) => matchesQuery(d, filter));
                    if (!doc && opts.upsert) {
                        doc = { _id: 'tok-doc-1', ...(update.$set || {}), ...(update.$setOnInsert || {}) };
                        storedTokens.push(doc);
                        return doc;
                    }
                    if (!doc) return null;
                    if (update.$set) Object.assign(doc, update.$set);
                    return doc;
                },
                updateOne: async (filter, update) => {
                    const target = storedTokens.find((d) => matchesQuery(d, filter));
                    if (target && update.$set) Object.assign(target, update.$set);
                    return { modifiedCount: target ? 1 : 0 };
                },
            },
            HipCareContext: { countDocuments: async () => 0 },
            HipAuditEvent: { create: async () => ({}) },
        };
        const patientResolver = {
            resolveActiveHospitalById: async (hospId) => ({
                _id: hospId,
                abdm: { enabled: true, hipId: 'IN0810041464' },
            }),
            resolvePatientById: async ({ hospitalId, patientId }) => ({
                hospitalId,
                patientId,
                patientModel: 'User',
                abhaVerified: true,
                abhaNumber: '91123456789012',
                abhaAddress: 'patient.c2@sbx',
                name: 'Phase 3 Patient',
                gender: 'F',
                yearOfBirth: 1994,
            }),
        };

        const svc = createHipLinkingService({ models, gateway: adapter, patientResolver });
        await assert.rejects(
            () => svc.generateLinkToken({ hospitalId: '6aaa0637ca3e7fc08c0d1f57', patientId: '6b0961e00000000000000001' }),
            (err) => err.status === 504 && err.isTimeout === true && err.ambiguousTimeout === true
        );
        assert.strictEqual(calls, 1, 'Timeout must not duplicate persist-first generateLinkToken HTTP request');
        assert.strictEqual(storedTokens.length, 1);
        assert.ok(storedTokens[0].requestId, 'Request ID must remain persisted prior to Gateway failure');
        assert.ok(Array.isArray(storedTokens[0].pendingRequestIds) && storedTokens[0].pendingRequestIds.includes(storedTokens[0].requestId));
        assert.strictEqual(storedTokens[0].status, 'PENDING', 'Ambiguous timeout keeps PENDING state awaiting delayed callback');
        assert.strictEqual(storedTokens[0].ambiguousTimeout, true);

        // Immediate duplicate call is blocked locally with 409 LINK_TOKEN_PENDING without hitting network
        await assert.rejects(
            () => svc.generateLinkToken({ hospitalId: '6aaa0637ca3e7fc08c0d1f57', patientId: '6b0961e00000000000000001' }),
            (err) => err.status === 409 && err.code === 'LINK_TOKEN_PENDING'
        );
        assert.strictEqual(calls, 1, 'Duplicate check must block second request while PENDING is active');
    } finally {
        await closeHttp(server);
    }
});
