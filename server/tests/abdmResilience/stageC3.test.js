'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_M3_ENABLED = 'true';
process.env.ABDM_HIU_ID = 'HIU-C3-TEST';
process.env.ABDM_CLIENT_ID = 'c3-test-client';
process.env.ABDM_CLIENT_SECRET = 'c3-test-secret';
process.env.ABDM_X_CM_ID = 'sbx';

const crypto = require('crypto');
const mongoose = require('mongoose');
const abdmConfig = require('../../src/modules/abdm/abdm.config');
const m3Config = require('../../src/modules/abdm/m3/m3.config');
const m3Crypto = require('../../src/modules/abdm/m3/m3.crypto.service');
const m3GatewaySingleton = require('../../src/modules/abdm/m3/m3.gateway.service');
const m3DataFlow = require('../../src/modules/abdm/m3/m3.dataflow.service');
const abdmClientSingleton = require('../../src/modules/abdm/abdm.client');
const Hospital = require('../../src/models/hospital.model');
const AbdmM3ConsentArtefact = require('../../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../../src/models/abdmM3DataPushTxn.model');
const AbdmM3AuditEvent = require('../../src/models/abdmM3AuditEvent.model');

const { AbdmClient } = abdmClientSingleton;
const { createM3GatewayService, sanitizeM3LogPayload, resolveM3OperationPolicy } = m3GatewaySingleton;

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
        m3EnabledEnv: process.env.ABDM_M3_ENABLED,
        hiuIdEnv: process.env.ABDM_HIU_ID,
        blockOutbound: process.env.ABDM_BLOCK_OUTBOUND,
        timeoutMs: abdmConfig.timeoutMs,
        retryCount: abdmConfig.retryCount,
        retryDelayMs: abdmConfig.retryDelayMs,
    };
    try {
        return await fn();
    } finally {
        abdmConfig.gatewayBase = saved.gatewayBase;
        abdmConfig.timeoutMs = saved.timeoutMs;
        abdmConfig.retryCount = saved.retryCount;
        abdmConfig.retryDelayMs = saved.retryDelayMs;
        if (saved.m3EnabledEnv === undefined) delete process.env.ABDM_M3_ENABLED;
        else process.env.ABDM_M3_ENABLED = saved.m3EnabledEnv;
        if (saved.hiuIdEnv === undefined) delete process.env.ABDM_HIU_ID;
        else process.env.ABDM_HIU_ID = saved.hiuIdEnv;
        if (saved.blockOutbound === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
        else process.env.ABDM_BLOCK_OUTBOUND = saved.blockOutbound;
        abdmClientSingleton.resetResilience();
    }
}

function createIsolatedGateway(overrides = {}) {
    const isolatedClient = new AbdmClient({
        resilienceConfig: {
            connectTimeoutMs: 500,
            requestTimeoutMs: 1200,
            baseRetryDelayMs: 15,
            maxRetryDelayMs: 50,
            maxRetryDurationMs: 5000,
            retryBudget: { windowMs: 10000, maxRetryRatio: 0.9, minRetriesPerWindow: 20 },
            operationTimeouts: {
                gateway_session: 1000,
                hiu_consent_write: 1000,
                hiu_consent_query: 1000,
                hiu_consent_ack: 1000,
                hiu_healthinfo_request: 1000,
                hiu_healthinfo_notify: 1000,
                abha_read: 1000,
            },
            ...overrides,
        },
    });
    const gw = createM3GatewayService({ abdmClient: isolatedClient });
    return { gw, client: isolatedClient };
}

function buildSampleKeyMaterial() {
    let d = 0n;
    while (d <= 2n || d >= m3Crypto.CURVE_N - 1n) {
        const b = crypto.randomBytes(32);
        b[0] &= 0x1f;
        d = BigInt(`0x${b.toString('hex')}`);
    }
    const pt = m3Crypto.mulPoint(d, m3Crypto.CURVE_G);
    return {
        cryptoAlg: 'ECDH',
        curve: 'Curve25519',
        dhPublicKey: {
            expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            parameters: 'Curve25519/32byte random key',
            keyValue: m3Crypto.encodeX509PublicKey(pt).toString('base64'),
        },
        nonce: crypto.randomBytes(32).toString('base64'),
    };
}

test('Stage C3-1: Consent init retries ONLY on genuine pre-connect ECONNREFUSED', async () => {
    await withSavedConfig(async () => {
        const closedPort = await getUnusedPort();
        abdmConfig.gatewayBase = `http://127.0.0.1:${closedPort}`;
        const { gw, client } = createIsolatedGateway({ maxRetries: 2, preConnectMaxRetries: 2 });
        client.token = 'seeded_c3_tok';
        client.tokenExpiry = Date.now() + 600000;

        await assert.rejects(
            () => gw.initConsentRequest({
                hiuId: 'HIU-C3-TEST',
                consent: { patient: { id: 'p1@sbx' }, hiTypes: ['Prescription'] },
            }),
            (err) => {
                assert.strictEqual(err.isPreConnectFailure, true);
                assert.strictEqual(err.retryAttempts, 3, 'PRE_CONNECT_ONLY should attempt 1 + 2 retries on ECONNREFUSED');
                return true;
            }
        );
    });
});

test('Stage C3-2: Consent init does NOT duplicate after ambiguous post-connect timeout or HTTP 503', async () => {
    await withSavedConfig(async () => {
        let initHits = 0;
        let receivedHiuId = null;
        const { server, baseUrl } = await listenHttp((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_c3_init', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.consentRequestInit) {
                    initHits += 1;
                    receivedHiuId = req.headers['x-hiu-id'];
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) {
                            res.writeHead(202).end();
                        }
                    }, 350);
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw } = createIsolatedGateway({
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hiu_consent_write: 120 },
            });

            await assert.rejects(
                () => gw.initConsentRequest({
                    hiuId: 'HIU-C3-TEST',
                    consent: { patient: { id: 'p1@sbx' }, hiTypes: ['OPConsultation'] },
                }),
                (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
            );
            assert.strictEqual(initHits, 1, 'Consent init MUST NOT duplicate after post-connect timeout');
            assert.strictEqual(receivedHiuId, 'HIU-C3-TEST');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C3-3: Status check performs bounded transient retries and stops on permanent 4xx', async () => {
    await withSavedConfig(async () => {
        let statusHits = 0;
        let badReqHits = 0;
        const { server, baseUrl } = await listenHttp((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c.toString('utf8'); });
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_c3_status', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.consentRequestStatus) {
                    const parsed = JSON.parse(raw || '{}');
                    if (parsed.consentRequestId === 'cr-bad') {
                        badReqHits += 1;
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ message: 'Invalid consentRequestId' }));
                        return;
                    }
                    statusHits += 1;
                    if (statusHits < 3) {
                        res.writeHead(503, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ message: 'Gateway busy' }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ consentRequest: { id: 'cr-1', status: 'GRANTED' } }));
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw } = createIsolatedGateway({ maxRetries: 2, baseRetryDelayMs: 10, maxRetryDelayMs: 20 });

            const ok = await gw.checkConsentRequestStatus({ hiuId: 'HIU-C3-TEST', consentRequestId: 'cr-1' });
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.data.consentRequest.status, 'GRANTED');
            assert.strictEqual(statusHits, 3);

            await assert.rejects(
                () => gw.checkConsentRequestStatus({ hiuId: 'HIU-C3-TEST', consentRequestId: 'cr-bad' }),
                (err) => err.status === 400
            );
            assert.strictEqual(badReqHits, 1, 'Permanent 400 must not retry');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C3-4 & C3-5: Artefact fetch handles 429 Retry-After, 502/503/504 recovery, and enforces total retry deadline', async () => {
    await withSavedConfig(async () => {
        let fetchHits = 0;
        let deadlineHits = 0;
        let mode = 'recover_429';

        const { server, baseUrl } = await listenHttp((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_c3_fetch', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.consentFetch) {
                    if (mode === 'recover_429') {
                        fetchHits += 1;
                        if (fetchHits === 1) {
                            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
                            res.end(JSON.stringify({ message: 'Rate limited' }));
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ consent: { consentDetail: { consentId: 'art-429-ok' }, status: 'GRANTED' } }));
                        return;
                    }
                    if (mode === 'recover_5xx') {
                        fetchHits += 1;
                        if (fetchHits === 1) {
                            res.writeHead(502, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ message: 'Bad Gateway' }));
                            return;
                        }
                        if (fetchHits === 2) {
                            res.writeHead(503, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ message: 'Unavailable' }));
                            return;
                        }
                        if (fetchHits === 3) {
                            res.writeHead(504, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ message: 'Gateway Timeout' }));
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ consent: { consentDetail: { consentId: 'art-5xx-ok' }, status: 'GRANTED' } }));
                        return;
                    }
                    deadlineHits += 1;
                    setTimeout(() => {
                        res.writeHead(503, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ message: 'Still slow 503' }));
                    }, 45);
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw } = createIsolatedGateway({
                maxRetries: 3,
                baseRetryDelayMs: 10,
                maxRetryDelayMs: 30,
                maxRetryDurationMs: 5000,
                respectRetryAfter: true,
                circuitBreaker: { failureThreshold: 20, consecutiveFailureThreshold: 20, minVolume: 20 },
            });

            // Part A: 429 Retry-After: 1 recovery
            const started = Date.now();
            const fetched429 = await gw.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'art-429-ok' });
            const elapsedMs = Date.now() - started;

            assert.strictEqual(fetched429.status, 200);
            assert.strictEqual(fetched429.data.consent.consentDetail.consentId, 'art-429-ok');
            assert.strictEqual(fetchHits, 2);
            assert.ok(elapsedMs >= 850, `Expected Retry-After=1s delay before retry (elapsed=${elapsedMs}ms)`);

            // Part B: 502 -> 503 -> 504 -> 200 recovery across approved transient statuses
            mode = 'recover_5xx';
            fetchHits = 0;
            const { gw: gw5xx } = createIsolatedGateway({
                maxRetries: 3,
                baseRetryDelayMs: 10,
                maxRetryDelayMs: 30,
                maxRetryDurationMs: 5000,
                circuitBreaker: { failureThreshold: 20, consecutiveFailureThreshold: 20, minVolume: 20 },
            });
            const fetched5xx = await gw5xx.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'art-5xx-ok' });
            assert.strictEqual(fetched5xx.status, 200);
            assert.strictEqual(fetched5xx.data.consent.consentDetail.consentId, 'art-5xx-ok');
            assert.strictEqual(fetchHits, 4, 'Must recover across 502 -> 503 -> 504 -> 200');

            // Now enforce tight total retry deadline
            mode = 'deadline';
            const { gw: gwDeadline } = createIsolatedGateway({
                maxRetries: 5,
                baseRetryDelayMs: 50,
                maxRetryDelayMs: 50,
                maxRetryDurationMs: 80,
                circuitBreaker: { failureThreshold: 20, consecutiveFailureThreshold: 20, minVolume: 20 },
            });

            await assert.rejects(
                () => gwDeadline.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'art-slow' }),
                (err) => err.status === 503 && err.retryStopReason === 'MAX_RETRY_DURATION_EXCEEDED'
            );
            assert.ok(deadlineHits <= 2, `Total retry deadline must cap attempts (got ${deadlineHits})`);
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C3-6 & C3-13: Consent acknowledgement preserves requestId correlation and never duplicates after timeout', async () => {
    await withSavedConfig(async () => {
        let ackHits = 0;
        let seenBody = null;
        let seenHeaders = null;

        const { server, baseUrl } = await listenHttp((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c.toString('utf8'); });
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_c3_ack', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.consentHiuOnNotify) {
                    ackHits += 1;
                    seenHeaders = req.headers;
                    seenBody = JSON.parse(raw || '{}');
                    if (seenBody.response && seenBody.response.requestId === 'cb-timeout-id') {
                        setTimeout(() => {
                            if (!res.headersSent && !res.destroyed) {
                                res.writeHead(202).end();
                            }
                        }, 350);
                        return;
                    }
                    res.writeHead(202, { 'Content-Type': 'application/json' });
                    res.end('{}');
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw } = createIsolatedGateway({
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hiu_consent_ack: 120 },
            });

            const okAck = await gw.acknowledgeConsentHiuNotify({
                hiuId: 'HIU-C3-TEST',
                callbackRequestId: 'cb-corr-001',
                correlationId: 'ack-req-001',
                acknowledgement: [{ status: 'OK', consentId: 'art-101' }],
            });
            assert.strictEqual(okAck.status, 202);
            assert.strictEqual(okAck.requestId, 'ack-req-001');
            assert.strictEqual(seenHeaders['request-id'], 'ack-req-001');
            assert.strictEqual(seenHeaders['x-hiu-id'], 'HIU-C3-TEST');
            assert.strictEqual(seenBody.response.requestId, 'cb-corr-001');

            const hitsBeforeTimeout = ackHits;
            await assert.rejects(
                () => gw.acknowledgeConsentHiuNotify({
                    hiuId: 'HIU-C3-TEST',
                    callbackRequestId: 'cb-timeout-id',
                    acknowledgement: [{ status: 'OK', consentId: 'art-102' }],
                }),
                (err) => err.status === 504 && err.isTimeout === true && err.isPreConnectFailure === false
            );
            assert.strictEqual(ackHits - hitsBeforeTimeout, 1, 'Acknowledgement MUST NOT duplicate after post-connect timeout');
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C3-7 & C3-8: HI request and Receipt notify enforce NONE retry policy across timeout, 5xx, and ECONNREFUSED', async () => {
    await withSavedConfig(async () => {
        let hiHits = 0;
        let receiptHits = 0;
        let mode = 'timeout';

        const { server, baseUrl } = await listenHttp((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_c3_hi', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.healthInfoRequest) {
                    hiHits += 1;
                } else if (req.url === m3Config.paths.healthInfoNotify) {
                    receiptHits += 1;
                }
                if (mode === 'timeout') {
                    setTimeout(() => {
                        if (!res.headersSent && !res.destroyed) res.writeHead(202).end();
                    }, 350);
                    return;
                }
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'Gateway down' }));
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw } = createIsolatedGateway({
                requestTimeoutMs: 120,
                maxRetries: 2,
                preConnectMaxRetries: 2,
                operationTimeouts: { hiu_healthinfo_request: 120, hiu_healthinfo_notify: 120 },
                circuitBreaker: { failureThreshold: 20, consecutiveFailureThreshold: 20, minVolume: 20 },
            });

            const validHiReq = {
                consent: { id: 'art-hi-1' },
                dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-06-01T00:00:00.000Z' },
                dataPushUrl: 'https://hms.example.org/api/abdm/m3/data-push',
                keyMaterial: buildSampleKeyMaterial(),
            };
            const validReceipt = {
                consentId: 'art-hi-1',
                transactionId: 'txn-hi-1',
                statusNotification: {
                    sessionStatus: 'RECEIVED',
                    hipId: 'HIP-1',
                    statusResponses: [{ careContextReference: 'CC-1', hiStatus: 'OK' }],
                },
            };

            // Ambiguous timeouts -> strictly 1 attempt each
            await assert.rejects(() => gw.requestHealthInfo({ hiuId: 'HIU-C3-TEST', hiRequest: validHiReq }), (e) => e.status === 504);
            assert.strictEqual(hiHits, 1);

            await assert.rejects(() => gw.sendHealthInfoReceiptNotify({ hiuId: 'HIU-C3-TEST', notification: validReceipt }), (e) => e.status === 504);
            assert.strictEqual(receiptHits, 1);

            // HTTP 503 -> strictly 1 attempt each
            mode = '503';
            await assert.rejects(() => gw.requestHealthInfo({ hiuId: 'HIU-C3-TEST', hiRequest: validHiReq }), (e) => e.status === 503);
            assert.strictEqual(hiHits, 2);

            await assert.rejects(() => gw.sendHealthInfoReceiptNotify({ hiuId: 'HIU-C3-TEST', notification: validReceipt }), (e) => e.status === 503);
            assert.strictEqual(receiptHits, 2);

            // Closed port ECONNREFUSED -> NONE still stops after 1 attempt
            const closedPort = await getUnusedPort();
            abdmConfig.gatewayBase = `http://127.0.0.1:${closedPort}`;
            const { gw: gwClosed, client: clientClosed } = createIsolatedGateway({ maxRetries: 2, preConnectMaxRetries: 2 });
            clientClosed.token = 'seeded';
            clientClosed.tokenExpiry = Date.now() + 600000;

            await assert.rejects(() => gwClosed.requestHealthInfo({ hiuId: 'HIU-C3-TEST', hiRequest: validHiReq }), (e) => e.retryAttempts === 1);
            await assert.rejects(() => gwClosed.sendHealthInfoReceiptNotify({ hiuId: 'HIU-C3-TEST', notification: validReceipt }), (e) => e.retryAttempts === 1);
        } finally {
            await closeHttp(server);
        }
    });
});

test('Stage C3-9, C3-10 & C3-11: Quota rollback occurs on ABDM_CIRCUIT_OPEN and ABDM_CONCURRENCY_LIMIT, NEVER on ambiguous timeout or post-connect 5xx', async () => {
    const { shouldRollbackQuotaOnGatewayError, sanitizeGatewayError } = m3DataFlow;

    // 1. Direct unit checks on shouldRollbackQuotaOnGatewayError + sanitizeGatewayError
    const cbErr = Object.assign(new Error('Circuit open'), {
        status: 503,
        code: 'ABDM_CIRCUIT_OPEN',
        abdmCode: 'ABDM_CIRCUIT_OPEN',
        isCircuitOpen: true,
    });
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(cbErr, sanitizeGatewayError(cbErr, 'fail')), true);

    const concErr = Object.assign(new Error('Concurrency limit'), {
        status: 429,
        code: 'ABDM_CONCURRENCY_LIMIT',
        abdmCode: 'ABDM_CONCURRENCY_LIMIT',
        isConcurrencyLimit: true,
    });
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(concErr, sanitizeGatewayError(concErr, 'fail')), true);

    const queueErr = Object.assign(new Error('Queue timeout'), {
        status: 429,
        code: 'ABDM_QUEUE_TIMEOUT',
        abdmCode: 'ABDM_QUEUE_TIMEOUT',
        isQueueTimeout: true,
    });
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(queueErr, sanitizeGatewayError(queueErr, 'fail')), true);

    const timeoutErr = Object.assign(new Error('Response timeout'), {
        status: 504,
        code: 'ABDM_RESPONSE_TIMEOUT',
        abdmCode: 'ABDM_RESPONSE_TIMEOUT',
        isTimeout: true,
        isPreConnectFailure: false,
    });
    const cleanTimeout = sanitizeGatewayError(timeoutErr, 'fail');
    assert.strictEqual(cleanTimeout.isTimeout, true);
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(timeoutErr, cleanTimeout), false);

    const connectTimeoutErr = Object.assign(new Error('Connect timeout'), {
        status: 504,
        code: 'ABDM_CONNECT_TIMEOUT',
        abdmCode: 'ABDM_CONNECT_TIMEOUT',
        isTimeout: true,
    });
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(connectTimeoutErr, sanitizeGatewayError(connectTimeoutErr, 'fail')), false);

    const upstream503Err = Object.assign(new Error('Gateway 503'), {
        status: 503,
        abdmCode: 'ABDM_API_ERROR',
        response: { status: 503 },
    });
    assert.strictEqual(shouldRollbackQuotaOnGatewayError(upstream503Err, sanitizeGatewayError(upstream503Err, 'fail')), false);

    // 2. End-to-end requestHealthInfoTransfer quota & vault behavior using stubbed Mongoose models
    const origHospitalFindOne = Hospital.findOne;
    const origArtFindOne = AbdmM3ConsentArtefact.findOne;
    const origArtFindOneAndUpdate = AbdmM3ConsentArtefact.findOneAndUpdate;
    const origHiReqFind = AbdmM3HealthInfoRequest.find;
    const origHiReqFindOne = AbdmM3HealthInfoRequest.findOne;
    const origHiReqSave = AbdmM3HealthInfoRequest.prototype.save;
    const origTxnSetSecrets = AbdmM3DataPushTxn.prototype.setEphemeralSecrets;
    const origTxnBindErase = AbdmM3DataPushTxn.prototype.bindExpiresAtToDataEraseAt;
    const origTxnPurge = AbdmM3DataPushTxn.prototype.purgeSensitiveMaterial;
    const origTxnSave = AbdmM3DataPushTxn.prototype.save;
    const origAuditRecord = AbdmM3AuditEvent.recordEvent;
    const origGwReqHealthInfo = m3GatewaySingleton.requestHealthInfo;
    const origResolveHiuId = m3GatewaySingleton.resolveFacilityHiuId;
    const origM3FideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;
    const origDataPushUrlEnv = process.env.ABDM_M3_DATA_PUSH_URL;
    const origDataPushPubKey = process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;

    const hospId = new mongoose.Types.ObjectId();
    const patId = new mongoose.Types.ObjectId();
    const artObjId = new mongoose.Types.ObjectId();
    const docId = new mongoose.Types.ObjectId();
    const priorLastReq = new Date(Date.now() - 120000);
    let currentArtefactState = {
        _id: artObjId,
        hospitalId: hospId,
        patientId: patId,
        patientModel: 'User',
        consentId: 'consent-c3-quota',
        hiuId: 'HIU-C3-TEST',
        hip: { id: 'HIP-1', name: 'Sample HIP' },
        status: 'GRANTED',
        purpose: { code: 'CAREMGT' },
        hiTypes: ['Prescription'],
        careContexts: [{ patientReference: 'P1', careContextReference: 'CC-1' }],
        permission: {
            accessMode: 'VIEW',
            dateRange: { from: new Date(Date.now() - 86400000), to: new Date(Date.now() - 1000) },
            dataEraseAt: new Date(Date.now() + 864000000),
            frequency: { unit: 'HOUR', value: 1, repeats: 1 },
        },
        activeFetchCount: 0,
        lastHiRequestAt: priorLastReq,
        isUsableAt() { return true; },
    };

    const createdReqs = [];
    const createdVaults = [];

    Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', abdm: { hiuId: 'HIU-C3-TEST' } }) }) });
    AbdmM3ConsentArtefact.findOne = async () => currentArtefactState;
    AbdmM3ConsentArtefact.findOneAndUpdate = async (_filter, update) => {
        if (update.$inc && update.$inc.activeFetchCount === 1) {
            currentArtefactState.activeFetchCount += 1;
            currentArtefactState.lastHiRequestAt = update.$set.lastHiRequestAt;
            return currentArtefactState;
        }
        if (update.$inc && update.$inc.activeFetchCount === -1) {
            currentArtefactState.activeFetchCount = Math.max(0, currentArtefactState.activeFetchCount - 1);
            if (update.$set && 'lastHiRequestAt' in update.$set) {
                currentArtefactState.lastHiRequestAt = update.$set.lastHiRequestAt;
            }
            return currentArtefactState;
        }
        return currentArtefactState;
    };
    AbdmM3HealthInfoRequest.find = () => ({
        select: () => ({
            sort: () => ({
                lean: async () => createdReqs.filter((r) => r.status !== 'FAILED'),
            }),
        }),
    });
    AbdmM3HealthInfoRequest.findOne = async () => null;
    AbdmM3HealthInfoRequest.prototype.save = async function saveStub() {
        if (!createdReqs.includes(this)) createdReqs.push(this);
        return this;
    };
    AbdmM3DataPushTxn.prototype.setEphemeralSecrets = function setStub() {
        this._purged = false;
        if (!createdVaults.includes(this)) createdVaults.push(this);
    };
    AbdmM3DataPushTxn.prototype.bindExpiresAtToDataEraseAt = function bindStub() {};
    AbdmM3DataPushTxn.prototype.purgeSensitiveMaterial = function purgeStub() {
        this._purged = true;
    };
    AbdmM3DataPushTxn.prototype.save = async function saveVaultStub() {
        return this;
    };
    AbdmM3AuditEvent.recordEvent = async () => null;
    m3GatewaySingleton.resolveFacilityHiuId = () => 'HIU-C3-TEST';

    try {
        await withSavedConfig(async () => {
            abdmConfig.gatewayBase = 'https://dev.abdm.gov.in/api/hiecm';
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'true';
            process.env.ABDM_M3_DATA_PUSH_URL = 'https://hms.example.org/api/abdm/m3/data-push';
            process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = 'unused-in-test';

            const stubCryptoProvider = {
                isVerifiedFidelius: true,
                verifiedByHarness: true,
                isEnabled: () => true,
                generateEphemeralKeyMaterial: () => {
                    const km = buildSampleKeyMaterial();
                    return {
                        keyMaterial: km,
                        privateKeyPlain: crypto.randomBytes(32).toString('hex'),
                        receiverNonceBase64: km.nonce,
                        keyExpiry: new Date(Date.now() + 3600000),
                    };
                },
            };

            // Case A: ABDM_CIRCUIT_OPEN rolls back quota and purges vault
            m3GatewaySingleton.requestHealthInfo = async () => { throw cbErr; };
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: hospId,
                    actorUserId: docId,
                    actorRole: 'doctor',
                    payload: { consentId: 'consent-c3-quota' },
                    cryptoProvider: stubCryptoProvider,
                }),
                (err) => err.status === 503 && err.code === 'ABDM_CIRCUIT_OPEN'
            );
            assert.strictEqual(currentArtefactState.activeFetchCount, 0, 'Circuit open must roll back reserved quota');
            assert.strictEqual(currentArtefactState.lastHiRequestAt.getTime(), priorLastReq.getTime());
            assert.strictEqual(createdReqs[0].status, 'FAILED');
            assert.strictEqual(createdVaults[0]._purged, true);

            // Case B: ABDM_CONCURRENCY_LIMIT rolls back quota and purges vault
            m3GatewaySingleton.requestHealthInfo = async () => { throw concErr; };
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: hospId,
                    actorUserId: docId,
                    actorRole: 'doctor',
                    payload: { consentId: 'consent-c3-quota' },
                    cryptoProvider: stubCryptoProvider,
                }),
                (err) => err.status === 429 && err.code === 'ABDM_CONCURRENCY_LIMIT'
            );
            assert.strictEqual(currentArtefactState.activeFetchCount, 0, 'Concurrency limit must roll back reserved quota');
            assert.strictEqual(currentArtefactState.lastHiRequestAt.getTime(), priorLastReq.getTime());
            assert.strictEqual(createdReqs[1].status, 'FAILED');
            assert.strictEqual(createdVaults[1]._purged, true);

            // Case C: Ambiguous timeout after upstream handoff PRESERVES quota, INITIATED status, and key vault
            m3GatewaySingleton.requestHealthInfo = async () => { throw timeoutErr; };
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: hospId,
                    actorUserId: docId,
                    actorRole: 'doctor',
                    payload: { consentId: 'consent-c3-quota' },
                    cryptoProvider: stubCryptoProvider,
                }),
                (err) => err.status === 504 && err.code === 'ABDM_RESPONSE_TIMEOUT'
            );
            assert.strictEqual(currentArtefactState.activeFetchCount, 1, 'Ambiguous timeout MUST preserve reserved quota');
            assert.notStrictEqual(currentArtefactState.lastHiRequestAt.getTime(), priorLastReq.getTime());
            assert.strictEqual(createdReqs[2].status, 'INITIATED', 'Pending HI request must stay INITIATED on timeout');
            assert.strictEqual(createdVaults[2]._purged, false, 'Ephemeral keys must stay intact for delayed data push');
        });
    } finally {
        Hospital.findOne = origHospitalFindOne;
        AbdmM3ConsentArtefact.findOne = origArtFindOne;
        AbdmM3ConsentArtefact.findOneAndUpdate = origArtFindOneAndUpdate;
        AbdmM3HealthInfoRequest.find = origHiReqFind;
        AbdmM3HealthInfoRequest.findOne = origHiReqFindOne;
        AbdmM3HealthInfoRequest.prototype.save = origHiReqSave;
        AbdmM3DataPushTxn.prototype.setEphemeralSecrets = origTxnSetSecrets;
        AbdmM3DataPushTxn.prototype.bindExpiresAtToDataEraseAt = origTxnBindErase;
        AbdmM3DataPushTxn.prototype.purgeSensitiveMaterial = origTxnPurge;
        AbdmM3DataPushTxn.prototype.save = origTxnSave;
        AbdmM3AuditEvent.recordEvent = origAuditRecord;
        m3GatewaySingleton.requestHealthInfo = origGwReqHealthInfo;
        m3GatewaySingleton.resolveFacilityHiuId = origResolveHiuId;
        if (origM3FideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
        else process.env.ABDM_M3_FIDELIUS_ENABLED = origM3FideliusFlag;
        if (origDataPushUrlEnv === undefined) delete process.env.ABDM_M3_DATA_PUSH_URL;
        else process.env.ABDM_M3_DATA_PUSH_URL = origDataPushUrlEnv;
        if (origDataPushPubKey === undefined) delete process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
        else process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = origDataPushPubKey;
    }
});

test('Stage C3-12 & C3-14: Preserves M3 policy contracts, isolates M3 from M1 circuits, and redacts sensitive fields', async () => {
    // 1. Policy mapping checks
    assert.strictEqual(resolveM3OperationPolicy('initConsentRequest').retryMode, 'PRE_CONNECT_ONLY');
    assert.strictEqual(resolveM3OperationPolicy('checkConsentRequestStatus').retryMode, 'TRANSIENT');
    assert.strictEqual(resolveM3OperationPolicy('fetchConsentArtefact').retryMode, 'TRANSIENT');
    assert.strictEqual(resolveM3OperationPolicy('acknowledgeConsentHiuNotify').retryMode, 'PRE_CONNECT_ONLY');
    assert.strictEqual(resolveM3OperationPolicy('requestHealthInfo').retryMode, 'NONE');
    assert.strictEqual(resolveM3OperationPolicy('sendHealthInfoReceiptNotify').retryMode, 'NONE');

    // 2. Log sanitization removes ABHA, patient name, mobile, JWT, keyValue, nonce
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2Nzg';
    const sanitized = sanitizeM3LogPayload({
        patient: { id: 'patient.secret@sbx', name: 'Sonia Kapoor' },
        mobile: '9876543210',
        abhaNumber: '91-1122-3344-5566',
        authorization: `Bearer ${jwt}`,
        keyMaterial: { dhPublicKey: { keyValue: 'base64-pub-key' }, nonce: 'secret-nonce' },
        note: `Consent failed for 9876543210 with ${jwt}`,
    });
    const txt = JSON.stringify(sanitized);
    assert.ok(!txt.includes('patient.secret@sbx'));
    assert.ok(!txt.includes('Sonia Kapoor'));
    assert.ok(!txt.includes('9876543210'));
    assert.ok(!txt.includes('91-1122-3344-5566'));
    assert.ok(!txt.includes(jwt));
    assert.ok(!txt.includes('base64-pub-key'));
    assert.ok(!txt.includes('secret-nonce'));

    // 3. M3 hiu_consent_query circuit open does NOT trip M1 abha_read on same client
    await withSavedConfig(async () => {
        const { server, baseUrl } = await listenHttp((req, res) => {
            req.resume();
            req.on('end', () => {
                if (req.url === '/gateway/v3/sessions') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ accessToken: 'tok_iso', expiresIn: 1200 }));
                    return;
                }
                if (req.url === m3Config.paths.consentFetch) {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: 'Consent service out' }));
                    return;
                }
                if (req.url === '/abha/v3/profile/account') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ABHANumber: '91-0000-0000-0002' }));
                    return;
                }
                res.writeHead(404).end();
            });
        });

        try {
            abdmConfig.gatewayBase = baseUrl;
            const { gw, client } = createIsolatedGateway({
                maxRetries: 0,
                circuitBreaker: { failureThreshold: 2, consecutiveFailureThreshold: 2, minVolume: 2, openDurationMs: 5000 },
            });

            await assert.rejects(() => gw.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'a1' }), (e) => e.status === 503);
            await assert.rejects(() => gw.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'a2' }), (e) => e.status === 503);
            await assert.rejects(
                () => gw.fetchConsentArtefact({ hiuId: 'HIU-C3-TEST', consentId: 'a3' }),
                (e) => e.isCircuitOpen === true && e.abdmCode === 'ABDM_CIRCUIT_OPEN'
            );

            // Unrelated M1 abha_read call stays unaffected
            const m1Out = await client.call('get', `${baseUrl}/abha/v3/profile/account`, { operationGroup: 'abha_read' });
            assert.strictEqual(m1Out.status, 200);
            assert.strictEqual(m1Out.data.ABHANumber, '91-0000-0000-0002');
        } finally {
            await closeHttp(server);
        }
    });
});
