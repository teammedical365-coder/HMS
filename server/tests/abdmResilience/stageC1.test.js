'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_GATEWAY_BASE = 'http://127.0.0.1:1';
process.env.ABDM_ABHA_BASE = 'http://127.0.0.1:1/abha';
process.env.ABDM_CLIENT_ID = 'test-client-id';
process.env.ABDM_CLIENT_SECRET = 'super-secret-client-value-xyz';
process.env.ABDM_X_CM_ID = 'sbx';

const config = require('../../src/modules/abdm/abdm.config');
const abdmClientSingleton = require('../../src/modules/abdm/abdm.client');
const { AbdmClient, AbdmOutboundBlockedError } = abdmClientSingleton;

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
    return new Promise((resolve) => {
        server.close(() => resolve());
    });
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
        env: config.env,
        gatewayBase: config.gatewayBase,
        legacyGatewayBase: config.legacyGatewayBase,
        abhaBase: config.abhaBase,
        servicesUrl: config.servicesUrl,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        xCmId: config.xCmId,
        timeoutMs: config.timeoutMs,
        retryCount: config.retryCount,
        retryDelayMs: config.retryDelayMs,
        blockOutbound: process.env.ABDM_BLOCK_OUTBOUND,
    };
    try {
        return await fn(saved);
    } finally {
        config.env = saved.env;
        config.gatewayBase = saved.gatewayBase;
        config.legacyGatewayBase = saved.legacyGatewayBase;
        config.abhaBase = saved.abhaBase;
        config.servicesUrl = saved.servicesUrl;
        config.clientId = saved.clientId;
        config.clientSecret = saved.clientSecret;
        config.xCmId = saved.xCmId;
        config.timeoutMs = saved.timeoutMs;
        config.retryCount = saved.retryCount;
        config.retryDelayMs = saved.retryDelayMs;
        if (saved.blockOutbound === undefined) {
            delete process.env.ABDM_BLOCK_OUTBOUND;
        } else {
            process.env.ABDM_BLOCK_OUTBOUND = saved.blockOutbound;
        }
        abdmClientSingleton.resetResilience();
    }
}

function createIsolatedClient(overrides = {}) {
    return new AbdmClient({
        resilienceConfig: {
            connectTimeoutMs: 500,
            requestTimeoutMs: 800,
            baseRetryDelayMs: 15,
            maxRetryDelayMs: 60,
            maxRetryDurationMs: 5000,
            retryBudget: { windowMs: 10000, maxRetryRatio: 0.9, minRetriesPerWindow: 20 },
            operationTimeouts: {
                gateway_session: 800,
                abha_read: 800,
                abha_otp_write: 800,
                hip_linking: 800,
                hip_callbacks: 800,
                bridge_admin_read: 800,
                bridge_admin_write: 800,
            },
            ...overrides,
        },
    });
}

test('Stage C1: assertOutboundAllowed rejects BEFORE traffic admission and does not consume circuit or rate quota', async () => {
    await withSavedConfig(async () => {
        const client = createIsolatedClient({
            circuitBreaker: { failureThreshold: 2, consecutiveFailureThreshold: 2, minVolume: 2, openDurationMs: 1000 },
            rateControl: { policies: { abha_read: { maxRequestsPerWindow: 5, windowMs: 1000 } } },
        });
        process.env.ABDM_BLOCK_OUTBOUND = 'true';
        config.gatewayBase = 'https://dev.abdm.gov.in/api/hiecm';
        config.abhaBase = 'https://abhasbx.abdm.gov.in/abha/api';

        for (let i = 0; i < 6; i += 1) {
            await assert.rejects(
                () => client.call('get', `${config.abhaBase}/v3/profile/account`, { auth: false }),
                (err) => {
                    assert.ok(err instanceof AbdmOutboundBlockedError);
                    assert.strictEqual(err.isOutboundBlocked, true);
                    assert.strictEqual(err.code, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                    return true;
                }
            );
        }

        const snap = client.getResilienceSnapshot();
        const abhaCb = snap.trafficGuard.circuits.abha_read;
        const abhaRate = snap.trafficGuard.rateLimiters.abha_read;
        assert.strictEqual(abhaCb ? abhaCb.state : 'CLOSED', 'CLOSED');
        assert.strictEqual(abhaRate ? abhaRate.used : 0, 0);
    });
});

test('Stage C1: getGatewayToken coalesces concurrent requests and supports sandbox v0.5 fallback on 404', async () => {
    await withSavedConfig(async () => {
        let v3Hits = 0;
        let v05Hits = 0;
        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                v3Hits += 1;
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 'ABDM-404', message: 'Not Found' }));
                return;
            }
            if (req.url === '/v0.5/sessions') {
                v05Hits += 1;
                setTimeout(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'gw_tok_coalesced', expiresIn: 1200 }));
                }, 40);
                return;
            }
            res.writeHead(500).end();
        });

        try {
            config.env = 'sandbox';
            config.gatewayBase = baseUrl;
            config.legacyGatewayBase = baseUrl;
            const client = createIsolatedClient();

            const tokens = await Promise.all([
                client.getGatewayToken(),
                client.getGatewayToken(),
                client.getGatewayToken(),
            ]);

            assert.deepStrictEqual(tokens, ['gw_tok_coalesced', 'gw_tok_coalesced', 'gw_tok_coalesced']);
            assert.strictEqual(v3Hits, 1, 'Concurrent getGatewayToken calls must coalesce into 1 V3 request');
            assert.strictEqual(v05Hits, 1, 'Legacy v0.5 fallback must also happen once');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C1: gateway_session and ABHA OTP / linking POST writes never duplicate after ambiguous post-connect timeouts', async () => {
    await withSavedConfig(async () => {
        let sessionHits = 0;
        let enrolOtpHits = 0;
        let linkTokenHits = 0;
        let sessionReceivedBody = '';

        const { server, baseUrl } = await listenHttp((req, res) => {
            let body = '';
            req.on('data', (chunk) => { body += chunk.toString('utf8'); });
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    sessionHits += 1;
                    sessionReceivedBody = body;
                    // Delay headers past requestTimeoutMs (120ms) after TCP connect & POST body receipt
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ accessToken: 'late_tok' }));
                        }
                    }, 350);
                    return;
                }
                if (req.url === '/abha/v3/enrollment/request/otp') {
                    enrolOtpHits += 1;
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ txnId: 'late-txn' }));
                        }
                    }, 350);
                    return;
                }
                if (req.url === config.paths.generateToken) {
                    linkTokenHits += 1;
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) {
                            res.writeHead(202, { 'Content-Type': 'application/json' });
                            res.end('{}');
                        }
                    }, 350);
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            config.gatewayBase = baseUrl;
            config.legacyGatewayBase = '';
            config.abhaBase = `${baseUrl}/abha`;
            const client = createIsolatedClient({
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: {
                    gateway_session: 120,
                    abha_otp_write: 120,
                    hip_linking: 120,
                },
            });

            // 1. Bounded transient retry on idempotent gateway_session timeout (1 + maxRetries = 3, coalesced)
            await assert.rejects(
                () => client.getGatewayToken(),
                (err) => {
                    assert.strictEqual(err.status, 504);
                    assert.strictEqual(err.isTimeout, true);
                    assert.strictEqual(err.isPreConnectFailure, false);
                    return true;
                }
            );
            assert.strictEqual(sessionHits, 3, 'Idempotent gateway_session performs bounded 1 + maxRetries attempts');
            assert.ok(sessionReceivedBody.includes('test-client-id'));

            // Seed cached token & fake cert to test abha_otp_write & hip_linking directly
            client.token = 'seeded_tok';
            client.tokenExpiry = Date.now() + 600000;
            const { publicKey } = require('crypto').generateKeyPairSync('rsa', {
                modulusLength: 2048,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            client.cert = publicKey;
            client.certAlgorithm = 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding';
            client.certOaepHash = 'sha1';
            client.certExpiry = Date.now() + 600000;

            await assert.rejects(
                () => client.requestEnrolOtp({ aadhaar: '123412341234' }),
                (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
            );
            assert.strictEqual(enrolOtpHits, 1, 'ABHA OTP POST MUST NOT duplicate after post-connect timeout');

            await assert.rejects(
                () => client.generateLinkToken({
                    hipId: 'HIP-1',
                    abhaNumber: '12345678901234',
                    abhaAddress: 'user@sbx',
                    name: 'Test Patient',
                    gender: 'M',
                    yearOfBirth: 1990,
                }),
                (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
            );
            assert.strictEqual(linkTokenHits, 1, 'HIP link token POST MUST NOT duplicate after post-connect timeout');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C1: PRE_CONNECT_ONLY operations DO retry on genuine ECONNREFUSED pre-connect failures', async () => {
    await withSavedConfig(async () => {
        const closedPort = await getUnusedPort();
        config.gatewayBase = `http://127.0.0.1:${closedPort}`;
        config.abhaBase = `http://127.0.0.1:${closedPort}/abha`;

        const client = createIsolatedClient({
            maxRetries: 2,
            preConnectMaxRetries: 2,
            baseRetryDelayMs: 10,
            maxRetryDelayMs: 20,
        });
        client.token = 'seeded_tok';
        client.tokenExpiry = Date.now() + 600000;

        await assert.rejects(
            () => client.sendPatientOnShare({ hipId: 'HIP-1', body: { test: 1 } }),
            (err) => {
                assert.strictEqual(err.isPreConnectFailure, true);
                assert.strictEqual(err.retryAttempts, 3, 'PRE_CONNECT_ONLY should attempt 1 + 2 retries on ECONNREFUSED');
                return true;
            }
        );
    });
});

test('Stage C1: GET reads retry transient 503 and recover; single-use NONE operations never retry even on ECONNREFUSED or 503', async () => {
    await withSavedConfig(async () => {
        let profileHits = 0;
        let refreshHits = 0;
        let searchHits = 0;
        let badReqHits = 0;

        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: 'gw_ok', expiresIn: 1200 }));
                return;
            }
            if (req.url === '/abha/v3/profile/account') {
                profileHits += 1;
                if (profileHits < 3) {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: 'Temporarily unavailable' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ABHANumber: '91-0000-0000-0001' }));
                return;
            }
            if (req.url === '/abha/v3/profile/account/request/token') {
                refreshHits += 1;
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'Down' }));
                return;
            }
            if (req.url === '/abha/v3/phr/web/login/abha/search') {
                searchHits += 1;
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'Down' }));
                return;
            }
            if (req.url === '/abha/v3/enrollment/enrol/suggestion') {
                badReqHits += 1;
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 'ABDM-100', message: 'Invalid txnId' }));
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            config.abhaBase = `${baseUrl}/abha`;
            const client = createIsolatedClient({
                maxRetries: 2,
                baseRetryDelayMs: 10,
                maxRetryDelayMs: 25,
                circuitBreaker: { abha_read: { failureThreshold: 20 } },
            });

            // GET transient recovery
            const prof = await client.getProfileAccount({ xToken: 'x_tok_1' });
            assert.strictEqual(prof.profile.ABHANumber, '91-0000-0000-0001');
            assert.strictEqual(profileHits, 3);

            // Permanent 400 on GET never retries
            await assert.rejects(
                () => client.getEnrolAddressSuggestions({ txnId: 'bad' }),
                (err) => err.status === 400
            );
            assert.strictEqual(badReqHits, 1);

            // Single-use token rotation (NONE) never retries on 503
            await assert.rejects(
                () => client.refreshProfileToken({ rToken: 'r_tok_1' }),
                (err) => err.status === 503
            );
            assert.strictEqual(refreshHits, 1, 'refreshProfileToken must never retry');

            // Search POST (NONE) never retries on 503
            await assert.rejects(
                () => client.searchPhrAbhaAddress({ abhaAddress: 'test@sbx' }),
                (err) => err.status === 503
            );
            assert.strictEqual(searchHits, 1, 'searchPhrAbhaAddress must never retry');
        } finally {
            await closeHttp(server);
        }

        // Single-use NONE also never retries on ECONNREFUSED
        const unusedPort = await getUnusedPort();
        config.abhaBase = `http://127.0.0.1:${unusedPort}/abha`;
        const client2 = createIsolatedClient({ maxRetries: 2, preConnectMaxRetries: 2 });
        client2.token = 'seeded';
        client2.tokenExpiry = Date.now() + 600000;
        await assert.rejects(
            () => client2.refreshProfileToken({ rToken: 'r_tok_2' }),
            (err) => {
                assert.strictEqual(err.retryAttempts, 1, 'NONE retry mode must stop after 1 attempt even on ECONNREFUSED');
                return true;
            }
        );
    });
});

test('Stage C1: Single-attempt 401 token refresh succeeds once and stops without looping on repeated 401', async () => {
    await withSavedConfig(async () => {
        let sessionCount = 0;
        let apiCalls = [];
        let always401Calls = 0;

        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                sessionCount += 1;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: `tok_v${sessionCount}`, expiresIn: 1200 }));
                return;
            }
            if (req.url === '/gateway/v3/bridge-services') {
                const auth = req.headers.authorization;
                apiCalls.push(auth);
                if (auth === 'Bearer tok_v1') {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: 'Expired token' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([{ id: 'svc1' }]));
                return;
            }
            if (req.url === '/abha/v3/profile/account') {
                always401Calls += 1;
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'Unauthorized' }));
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            config.abhaBase = `${baseUrl}/abha`;
            const client = createIsolatedClient({ maxRetries: 2 });

            const ok = await client.getBridgeServices();
            assert.strictEqual(ok.status, 200);
            assert.deepStrictEqual(apiCalls, ['Bearer tok_v1', 'Bearer tok_v2']);
            assert.strictEqual(sessionCount, 2);

            // Repeated 401 stops after exactly 1 refresh attempt (never infinite loop)
            await assert.rejects(
                () => client.getProfileAccount({ xToken: 'x_tok' }),
                (err) => err.status === 401
            );
            assert.strictEqual(always401Calls, 2);
            assert.strictEqual(sessionCount, 3);
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C1: Circuit breaker trips on sustained abha_read 503s while leaving bridge_admin_read completely operational', async () => {
    await withSavedConfig(async () => {
        let abhaHits = 0;
        let bridgeHits = 0;

        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: 'tok_cb', expiresIn: 1200 }));
                return;
            }
            if (req.url.startsWith('/abha/')) {
                abhaHits += 1;
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'ABHA out' }));
                return;
            }
            if (req.url === '/gateway/v3/bridge-services') {
                bridgeHits += 1;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            config.abhaBase = `${baseUrl}/abha`;
            const client = createIsolatedClient({
                maxRetries: 0,
                circuitBreaker: {
                    failureThreshold: 3,
                    consecutiveFailureThreshold: 3,
                    minVolume: 3,
                    openDurationMs: 5000,
                    rollingWindowMs: 10000,
                },
            });

            for (let i = 0; i < 3; i += 1) {
                await assert.rejects(() => client.getProfileAccount({ xToken: 'x' }), (e) => e.status === 503);
            }
            assert.strictEqual(abhaHits, 3);

            // 4th call must be blocked locally by OPEN circuit without hitting server
            await assert.rejects(
                () => client.getProfileAccount({ xToken: 'x' }),
                (err) => {
                    assert.strictEqual(err.isCircuitOpen, true);
                    assert.strictEqual(err.abdmCode, 'ABDM_CIRCUIT_OPEN');
                    assert.strictEqual(err.status, 503);
                    return true;
                }
            );
            assert.strictEqual(abhaHits, 3, 'OPEN circuit must short-circuit without network call');

            // Unrelated bridge_admin_read must remain completely unaffected
            const bridgeRes = await client.getBridgeServices();
            assert.strictEqual(bridgeRes.status, 200);
            assert.strictEqual(bridgeHits, 1);
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C1: Bulkhead saturation isolates groups, releases permits cleanly, and upstream 429 triggers Retry-After cooldown', async () => {
    await withSavedConfig(async () => {
        let bridgeRelease = [];
        let abhaHits = 0;

        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: 'tok_bh', expiresIn: 1200 }));
                return;
            }
            if (req.url === '/gateway/v3/bridge-services') {
                bridgeRelease.push(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                });
                return;
            }
            if (req.url === '/abha/v3/profile/account') {
                abhaHits += 1;
                res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
                res.end(JSON.stringify({ message: 'Rate limited upstream' }));
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            config.abhaBase = `${baseUrl}/abha`;
            const client = createIsolatedClient({
                maxRetries: 0,
                requestTimeoutMs: 2500,
                operationTimeouts: {
                    bridge_admin_read: 2500,
                    abha_read: 2500,
                },
                bulkheadPolicies: {
                    bridge_admin_read: { maxConcurrent: 1, maxQueueSize: 1, queueTimeoutMs: 2500 },
                    abha_read: { maxConcurrent: 5, maxQueueSize: 5, queueTimeoutMs: 2500 },
                },
            });
            await client.getGatewayToken();

            // Occupy 1 active + 1 queued on bridge_admin_read
            const p1 = client.getBridgeServices();
            const p2 = client.getBridgeServices();
            await new Promise((r) => setTimeout(r, 30));

            // 3rd concurrent bridge_admin_read exceeds maxQueue -> rejected with ABDM_CONCURRENCY_LIMIT
            await assert.rejects(
                () => client.getBridgeServices(),
                (err) => err.status === 429 && err.isConcurrencyLimit === true
            );

            // Meanwhile abha_read hits upstream 429 Retry-After: 1
            await assert.rejects(
                () => client.getProfileAccount({ xToken: 'x' }),
                (err) => err.status === 429 && Number(err.retryAfterMs) > 0
            );
            assert.strictEqual(abhaHits, 1);

            // Subsequent abha_read call during cooldown is stopped locally by rate limiter
            await assert.rejects(
                () => client.getProfileAccount({ xToken: 'x' }),
                (err) => err.status === 429 && err.isRateLimited === true
            );
            assert.strictEqual(abhaHits, 1, 'Active Retry-After cooldown must block local burst without calling server');

            // Unblock queued & active bridge requests cleanly as each arrives at server
            const expectedBridgeCount = 2;
            let releasedCount = 0;
            const drainStart = Date.now();
            while (releasedCount < expectedBridgeCount && Date.now() - drainStart < 2000) {
                if (bridgeRelease.length > 0) {
                    const rel = bridgeRelease.shift();
                    rel();
                    releasedCount += 1;
                }
                await new Promise((r) => setTimeout(r, 15));
            }
            const [r1, r2] = await Promise.all([p1, p2]);
            assert.strictEqual(r1.status, 200);
            assert.strictEqual(r2.status, 200);

            const snap = client.getResilienceSnapshot();
            assert.strictEqual(snap.trafficGuard.bulkheads.bridge_admin_read.active, 0);
            assert.strictEqual(snap.trafficGuard.bulkheads.bridge_admin_read.queued, 0);
        } finally {
            for (const rel of bridgeRelease) rel();
            await closeHttp(server);
        }
    });
});

test('Stage C1: Preserves addUpdateServices 405 PUT-to-POST fallback and redacts sensitive secrets from errors', async () => {
    await withSavedConfig(async () => {
        const seenMethods = [];
        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: 'tok_bridge_1', expiresIn: 1200 }));
                return;
            }
            if (req.url === '/bridge/services') {
                seenMethods.push(req.method);
                if (req.method === 'PUT') {
                    res.writeHead(405, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: 'Method Not Allowed' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ updated: true }));
                return;
            }
            if (req.url === '/leak-check') {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    message: 'upstream failed',
                    clientSecret: 'SECRET_SHOULD_BE_REDACTED',
                    accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig',
                }));
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            config.servicesUrl = `${baseUrl}/bridge/services`;
            const client = createIsolatedClient({ maxRetries: 0 });

            const updated = await client.addUpdateServices([{
                id: 'IN0810041464',
                name: 'Pacific Hospital',
                types: ['HIP', 'HIU'],
                endpoints: { hipEndpoints: [{ use: 'data-push', connectionType: 'HTTPS', address: 'https://example.com' }] },
            }]);
            assert.strictEqual(updated.method, 'POST');
            assert.deepStrictEqual(seenMethods, ['PUT', 'POST']);

            let caught = null;
            try {
                await client.call('get', `${baseUrl}/leak-check`, { auth: false });
            } catch (e) {
                caught = e;
            }
            assert.ok(caught);
            assert.strictEqual(caught.status, 500);
            const serialized = JSON.stringify({
                message: caught.message,
                diagnostics: caught.abdmDiagnostics,
                details: caught.abdmDetails,
            });
            assert.ok(!serialized.includes('SECRET_SHOULD_BE_REDACTED'), 'Diagnostics must never expose clientSecret');
            assert.ok(!serialized.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'Must never expose bare JWT');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C1: Preserves REQUEST-ID, TIMESTAMP, X-CM-ID, maxRedirects=0, and does not trigger 401 refresh loop on session auth failure', async () => {
    await withSavedConfig(async () => {
        const seenHeaders = [];
        let sessionHits = 0;
        let redirectTargetHits = 0;

        const { server, baseUrl } = await listenHttp((req, res) => {
            if (req.url === '/gateway/v3/sessions') {
                sessionHits += 1;
                if (req.headers['x-force-401'] === '1' || sessionHits > 1) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ code: 'ABDM-401', message: 'Invalid client credentials' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ accessToken: 'tok_hdr_1', expiresIn: 1200 }));
                return;
            }
            if (req.url === '/echo-headers') {
                seenHeaders.push(req.headers);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            if (req.url === '/redirect') {
                res.writeHead(302, { Location: `${baseUrl}/redirect-target` });
                res.end();
                return;
            }
            if (req.url === '/redirect-target') {
                redirectTargetHits += 1;
                res.writeHead(200).end('should not follow');
                return;
            }
            res.writeHead(404).end();
        });

        try {
            config.gatewayBase = baseUrl;
            const client = createIsolatedClient({ maxRetries: 0 });

            const out = await client.call('get', `${baseUrl}/echo-headers`, { correlationId: 'corr-c1-123' });
            assert.strictEqual(out.status, 200);
            assert.strictEqual(out.requestId, 'corr-c1-123');
            assert.strictEqual(seenHeaders[0]['request-id'], 'corr-c1-123');
            assert.strictEqual(seenHeaders[0]['x-cm-id'], 'sbx');
            assert.ok(!Number.isNaN(Date.parse(seenHeaders[0].timestamp)));
            assert.strictEqual(seenHeaders[0].authorization, 'Bearer tok_hdr_1');

            await assert.rejects(
                () => client.call('get', `${baseUrl}/redirect`, { auth: false }),
                (err) => err.status === 302
            );
            assert.strictEqual(redirectTargetHits, 0, 'maxRedirects: 0 must remain enforced');

            // Force /sessions to return 401 -> call() must NOT loop refreshing /sessions
            client.clearTokenCache();
            await assert.rejects(
                () => client.call('get', `${baseUrl}/echo-headers`),
                (err) => err.status === 401
            );
            assert.strictEqual(sessionHits, 2, 'Session 401 failure must happen only once for that call (not loop)');
        } finally {
            await closeHttp(server);
        }
    });
});
