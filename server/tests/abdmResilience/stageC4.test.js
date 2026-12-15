'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'c4-test-client';
process.env.ABDM_CLIENT_SECRET = 'c4-test-secret-xyz';
process.env.ABDM_X_CM_ID = 'sbx';

const abdmConfig = require('../../src/modules/abdm/abdm.config');
const abdmClient = require('../../src/modules/abdm/abdm.client');
const { AbdmClient } = abdmClient;
const bridgeService = require('../../src/modules/abdm/abdm.bridge.service');
const {
    probeBridge,
    createBridgeService,
    resetBridgeResilience,
    getBridgeResilienceSnapshot,
    validateBridgeUrl,
} = bridgeService;
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const m3Config = require('../../src/modules/abdm/m3/m3.config');
const { createM3GatewayService } = require('../../src/modules/abdm/m3/m3.gateway.service');
const AbdmBridge = require('../../src/models/abdmBridge.model');
const Hospital = require('../../src/models/hospital.model');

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

async function withSavedConfig(fn) {
    const saved = {
        gatewayBase: abdmConfig.gatewayBase,
        servicesUrl: abdmConfig.servicesUrl,
        bridgeUrl: abdmConfig.bridgeUrl,
        clientId: abdmConfig.clientId,
        clientSecret: abdmConfig.clientSecret,
        xCmId: abdmConfig.xCmId,
        blockOutbound: process.env.ABDM_BLOCK_OUTBOUND,
        m3Enabled: process.env.ABDM_M3_ENABLED,
        hiuId: process.env.ABDM_HIU_ID,
    };
    try {
        return await fn();
    } finally {
        abdmConfig.gatewayBase = saved.gatewayBase;
        abdmConfig.servicesUrl = saved.servicesUrl;
        abdmConfig.bridgeUrl = saved.bridgeUrl;
        abdmConfig.clientId = saved.clientId;
        abdmConfig.clientSecret = saved.clientSecret;
        abdmConfig.xCmId = saved.xCmId;
        if (saved.blockOutbound === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = saved.blockOutbound;
        if (saved.m3Enabled === undefined) delete process.env.ABDM_M3_ENABLED;
        else process.env.ABDM_M3_ENABLED = saved.m3Enabled;
        if (saved.hiuId === undefined) delete process.env.ABDM_HIU_ID;
        else process.env.ABDM_HIU_ID = saved.hiuId;
        abdmClient.resetResilience();
        resetBridgeResilience();
    }
}

test('Stage C4-1 & C4-3: Bridge probe handles timeout cleanly, validates callback JSON 4xx, and enforces NONE policy (no duplicate POST)', async () => {
    await withSavedConfig(async () => {
        let mode = 'timeout';
        let probeHits = 0;
        let seenMethod = null;
        let seenUrl = null;
        let seenBody = '';

        const { server, baseUrl } = await listenHttp((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c.toString('utf8'); });
            req.on('end', () => {
                probeHits += 1;
                seenMethod = req.method;
                seenUrl = req.url;
                seenBody = raw;
                if (mode === 'timeout') {
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'late' }));
                        }
                    }, 350);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 'ABDM-CB-CHECK', message: 'Missing REQUEST-ID' } }));
            });
        });

        try {
            const timeoutRes = await probeBridge(baseUrl, {
                resilienceConfig: {
                    connectTimeoutMs: 500,
                    maxRetries: 2,
                    preConnectMaxRetries: 2,
                    operationTimeouts: { bridge_probe: 120 },
                },
            });
            assert.strictEqual(probeHits, 1, 'NONE retry mode must send strictly 1 POST even when maxRetries=2');
            assert.strictEqual(seenMethod, 'POST');
            assert.strictEqual(seenUrl, '/v0.5/users/auth/on-init');
            assert.strictEqual(seenBody, '{}');
            assert.strictEqual(timeoutRes.reachable, false);
            assert.strictEqual(timeoutRes.reachesCallbackHandler, false);
            assert.strictEqual(timeoutRes.isTimeout, true);
            assert.strictEqual(timeoutRes.code, 'ABDM_RESPONSE_TIMEOUT');
            assert.match(timeoutRes.hint, /Not reachable/i);

            // Fast JSON 4xx callback handler response succeeds cleanly
            mode = 'callback_400';
            const okRes = await probeBridge(baseUrl, {
                resilienceConfig: { operationTimeouts: { bridge_probe: 500 } },
            });
            assert.strictEqual(okRes.reachable, true);
            assert.strictEqual(okRes.status, 400);
            assert.strictEqual(okRes.reachesCallbackHandler, true);
            assert.match(okRes.hint, /callback handler/i);
        } finally {
            await closeHttp(server);
        }

        // Closed port ECONNREFUSED also does not retry (NONE policy)
        const unusedPort = await getUnusedPort();
        const closedRes = await probeBridge(`http://127.0.0.1:${unusedPort}`, {
            resilienceConfig: { maxRetries: 2, preConnectMaxRetries: 2 },
        });
        assert.strictEqual(closedRes.reachable, false);
        assert.strictEqual(closedRes.retryAttempts, 1, 'bridge_probe NONE policy stops at 1 attempt on ECONNREFUSED');
    });
});

test('Stage C4-2: Bridge probe circuit failure does not affect M1, M2, or M3 circuits', async () => {
    await withSavedConfig(async () => {
        process.env.ABDM_M3_ENABLED = 'true';
        process.env.ABDM_HIU_ID = 'HIU-C4-ISO';

        const { server, baseUrl } = await listenHttp((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_iso_c4', expiresIn: 1200 }));
                    return;
                }
                if (req.url === '/abha/v3/profile/account') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ABHANumber: '91-1111-2222-3333' }));
                    return;
                }
                if (req.url === '/hip/v3/link/context/notify' || req.url === m3Config.paths.consentFetch) {
                    res.writeHead(202, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ACCEPTED' }));
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const unusedPort = await getUnusedPort();

            const bridgeSvc = createBridgeService({
                resilienceConfig: {
                    circuitBreaker: {
                        failureThreshold: 2,
                        consecutiveFailureThreshold: 2,
                        minVolume: 2,
                        openDurationMs: 5000,
                    },
                },
            });

            // Trip bridge_probe circuit open
            const f1 = await bridgeSvc.probeBridge(`http://127.0.0.1:${unusedPort}`);
            const f2 = await bridgeSvc.probeBridge(`http://127.0.0.1:${unusedPort}`);
            const openProbe = await bridgeSvc.probeBridge(`http://127.0.0.1:${unusedPort}`);
            assert.strictEqual(f1.reachable, false);
            assert.strictEqual(f2.reachable, false);
            assert.strictEqual(openProbe.reachable, false);
            assert.strictEqual(openProbe.isCircuitOpen, true);
            assert.strictEqual(openProbe.code, 'ABDM_CIRCUIT_OPEN');

            // M1, M2, M3 stay completely operational
            const m1Client = new AbdmClient();
            const m1Res = await m1Client.call('get', `${baseUrl}/abha/v3/profile/account`, { operationGroup: 'abha_read' });
            assert.strictEqual(m1Res.status, 200);

            const m2Adapter = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: baseUrl, xCmId: 'sbx', timeoutMs: 2000 },
                tokenProvider: async () => 'm2_tok',
            });
            const m2Res = await m2Adapter.linkContextNotify({
                hipId: 'IN0810041464',
                body: {
                    notification: {
                        patient: { id: 'p@sbx' },
                        careContext: { patientReference: 'P1', careContextReference: 'CC1' },
                        hiTypes: ['OPConsultation'],
                        hip: { id: 'IN0810041464' },
                    },
                },
            });
            assert.strictEqual(m2Res.status, 202);

            const m3Gw = createM3GatewayService({ abdmClient: m1Client });
            const m3Res = await m3Gw.fetchConsentArtefact({ hiuId: 'HIU-C4-ISO', consentId: 'art-c4-1' });
            assert.strictEqual(m3Res.status, 202);
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C4-4 & C4-5: Circuit-open isolation from singleton and Bulkhead saturation + clean permit release', async () => {
    await withSavedConfig(async () => {
        resetBridgeResilience();
        let releaseProbes = [];

        const isolatedBridge = createBridgeService({
            httpClient: async () => new Promise((resolve) => {
                releaseProbes.push(() => resolve({
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                    data: { error: { message: 'ok' } },
                }));
            }),
            resilienceConfig: {
                operationTimeouts: { bridge_probe: 2000 },
                bulkheadPolicies: {
                    bridge_probe: { maxConcurrent: 1, maxQueueSize: 1, queueTimeoutMs: 2000 },
                },
            },
        });

        const p1 = isolatedBridge.probeBridge('https://api.example.org');
        const p2 = isolatedBridge.probeBridge('https://api.example.org');
        await new Promise((r) => setTimeout(r, 20));

        // 3rd concurrent probe rejected locally by bulkhead
        const overloaded = await isolatedBridge.probeBridge('https://api.example.org');
        assert.strictEqual(overloaded.reachable, false);
        assert.strictEqual(overloaded.isConcurrencyLimit, true);
        assert.strictEqual(overloaded.code, 'ABDM_CONCURRENCY_LIMIT');

        // Singleton state stays completely clean
        assert.deepStrictEqual(getBridgeResilienceSnapshot().trafficGuard.circuits, {});

        // Drain active + queued probes
        let drained = 0;
        const start = Date.now();
        while (drained < 2 && Date.now() - start < 1500) {
            if (releaseProbes.length > 0) {
                releaseProbes.shift()();
                drained += 1;
            }
            await new Promise((r) => setTimeout(r, 15));
        }
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.strictEqual(r1.reachesCallbackHandler, true);
        assert.strictEqual(r2.reachesCallbackHandler, true);

        const snap = isolatedBridge.getResilienceSnapshot();
        assert.strictEqual(snap.trafficGuard.bulkheads.bridge_probe.active, 0);
        assert.strictEqual(snap.trafficGuard.bulkheads.bridge_probe.queued, 0);
    });
});

test('Stage C4-6: Supports injected function, post, and request httpClient mocks without polluting singleton', async () => {
    await withSavedConfig(async () => {
        const fnCalls = [];
        const rFn = await probeBridge('https://api.example.org', {
            httpClient: async (cfg) => {
                fnCalls.push(cfg);
                return { status: 400, headers: { 'content-type': 'application/json' }, data: { error: 'ok' } };
            },
        });
        assert.strictEqual(rFn.reachesCallbackHandler, true);
        assert.strictEqual(fnCalls.length, 1);

        const postCalls = [];
        const rPost = await probeBridge('https://api.example.org', {
            httpClient: {
                post: async (url, data, opts) => {
                    postCalls.push({ url, data, opts });
                    return { status: 200, headers: { 'content-type': 'text/html' }, data: '<html></html>' };
                },
            },
        });
        assert.strictEqual(rPost.reachable, true);
        assert.strictEqual(rPost.reachesCallbackHandler, false);
        assert.strictEqual(postCalls.length, 1);

        const reqCalls = [];
        const rReq = await probeBridge('https://api.example.org', {
            httpClient: {
                request: async (cfg) => {
                    reqCalls.push(cfg);
                    return { status: 404, headers: { 'content-type': 'application/json' }, data: { error: 'not found' } };
                },
            },
        });
        assert.strictEqual(rReq.reachesCallbackHandler, true);
        assert.strictEqual(reqCalls.length, 1);
        assert.deepStrictEqual(getBridgeResilienceSnapshot().trafficGuard.circuits, {});
    });
});

test('Stage C4-7, C4-9 & C4-10: Bridge admin operations delegate with no nested retries and preserve payloads/responses', async () => {
    await withSavedConfig(async () => {
        let sessionHits = 0;
        let getServicesHits = 0;
        let patchHits = 0;
        let seenPatchBody = null;
        let seenPatchHeaders = null;

        const { server, baseUrl } = await listenHttp((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c.toString('utf8'); });
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    sessionHits += 1;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_bridge_c4', expiresIn: 1200 }));
                    return;
                }
                if (req.url === '/gateway/v3/bridge-services') {
                    getServicesHits += 1;
                    // Return 503 on 1st attempt, recover on 2nd (verifies C1 retry=1 -> 2 total calls, NO nested multiplication)
                    if (getServicesHits === 1) {
                        res.writeHead(503, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ message: 'Transient 503' }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        bridge: { id: 'c4-test-client', url: 'https://api.medical365.in', active: true },
                        services: [{ id: 'IN0810041464', name: 'Pacific Hospital', types: ['HIP', 'HIU'], active: true }],
                    }));
                    return;
                }
                if (req.url === '/gateway/v3/bridge/url' && req.method === 'PATCH') {
                    patchHits += 1;
                    seenPatchBody = JSON.parse(raw || '{}');
                    seenPatchHeaders = req.headers;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ updated: true }));
                    return;
                }
                res.writeHead(404).end();
            });
        });

        const origBridgeFindOne = AbdmBridge.findOne;
        const origBridgeFindOneAndUpdate = AbdmBridge.findOneAndUpdate;
        const origHospFindById = Hospital.findById;
        AbdmBridge.findOneAndUpdate = async () => ({});

        try {
            abdmConfig.gatewayBase = baseUrl;
            abdmConfig.bridgeUrl = 'https://api.medical365.in';
            abdmClient.resetResilience();

            // 1. verifyServices() uses C1 bounded retry once (2 hits, zero nested retry multiplication)
            const verified = await bridgeService.verifyServices();
            assert.strictEqual(verified.success, true);
            assert.strictEqual(getServicesHits, 2, 'C1 bridge_admin_read must perform single-layer retry without nested multiplication');
            assert.strictEqual(verified.services.bridge.id, 'c4-test-client');

            // 2. registerBridgeUrl() validates URL, probes via injected mock or skipProbe, sends exact PATCH headers & body
            const isolatedReg = createBridgeService({
                httpClient: async () => ({
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                    data: { error: 'handler ok' },
                }),
            });
            const regRes = await isolatedReg.registerBridgeUrl({ userId: null, skipProbe: false });
            assert.strictEqual(regRes.success, true);
            assert.strictEqual(regRes.gatewayStatus, 200);
            assert.strictEqual(regRes.probe.reachesCallbackHandler, true);
            assert.strictEqual(patchHits, 1);
            assert.deepStrictEqual(seenPatchBody, { url: validateBridgeUrl('https://api.medical365.in') });
            assert.strictEqual(seenPatchHeaders.authorization, 'Bearer tok_bridge_c4');
            assert.strictEqual(seenPatchHeaders['x-cm-id'], 'sbx');
            assert.ok(seenPatchHeaders['request-id']);
            assert.ok(seenPatchHeaders.timestamp);

            // 3. getBridgeConfig() returns clean compatibility shape
            AbdmBridge.findOne = () => ({ lean: () => ({ catch: async () => null }) });
            const cfgRes = await bridgeService.getBridgeConfig();
            assert.strictEqual(cfgRes.success, true);
            assert.strictEqual(cfgRes.isConfigured, true);
            assert.ok(cfgRes.readiness);
            assert.ok(sessionHits >= 1);
        } finally {
            AbdmBridge.findOne = origBridgeFindOne;
            AbdmBridge.findOneAndUpdate = origBridgeFindOneAndUpdate;
            Hospital.findById = origHospFindById;
            await closeHttp(server);
        }
    });
});

test('Stage C4-8: Outbound & SSRF URL errors fail before traffic admission and sensitive data is redacted', async () => {
    await withSavedConfig(async () => {
        resetBridgeResilience();
        const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJicmlkZ2UifQ.c2lnbmF0dXJlMTIzNDU2Nzg';

        // Invalid & SSRF URLs fail with 400 before trafficGuard
        const badTargets = ['', 'not-a-url', 'http://169.254.169.254/latest', 'https://localhost/cb', 'https://evil.internal'];
        for (const bad of badTargets) {
            await assert.rejects(() => probeBridge(bad), (err) => err.status === 400);
        }
        assert.deepStrictEqual(getBridgeResilienceSnapshot().trafficGuard.circuits, {});

        // ABDM_BLOCK_OUTBOUND rejects external hosts before trafficGuard
        process.env.ABDM_BLOCK_OUTBOUND = 'true';
        await assert.rejects(
            () => probeBridge('https://api.medical365.in'),
            (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
        );
        assert.deepStrictEqual(getBridgeResilienceSnapshot().trafficGuard.circuits, {});
        delete process.env.ABDM_BLOCK_OUTBOUND;

        // Sensitive JWT / mobile inside thrown error message is redacted in probe hint
        const leakyRes = await probeBridge('https://api.example.org', {
            httpClient: async () => {
                throw new Error(`Probe failed mobile 9876543210 bearer ${jwt}`);
            },
        });
        assert.strictEqual(leakyRes.reachable, false);
        assert.ok(!leakyRes.hint.includes('9876543210'), 'Mobile must be redacted from probe hint');
        assert.ok(!leakyRes.hint.includes(jwt), 'JWT must be redacted from probe hint');
    });
});
