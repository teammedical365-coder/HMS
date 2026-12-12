'use strict';
/**
 * test_abdm_m3_phase_c.js
 *
 * Isolated Automated Test Suite for ABDM HIE-CM v3 M3 (Phase M3-C):
 *   - m3.gateway.service.js (all 6 HIU APIs via abdmClient.call + X-HIU-ID + outbound guard)
 *   - Safe X-HIU-ID extraction & persisted-record tenant correlation (mismatch rejection)
 *   - ABDM callback path matching & inbox processor HIU dispatch (preserving 100% M1/M2 routes)
 *   - All 5 HIU callbacks (onConsentInit, onConsentStatus, onConsentHiuNotify, onConsentFetch, onHealthInfoHiuRequest)
 *   - Secure direct peer dataPushUrl intake (Bearer auth, replay window, size/schema bounds, consent/expiry fail-closed,
 *     idempotent page deduplication, NO Fidelius decryption / NO RetrievedRecord creation)
 *   - Authenticated /api/abdm/m3 routes & RBAC/tenant/patient-ownership isolation
 *   - Real app.js route mounting verification (pre-generalLimiter POST /api/abdm/m3/data-push + authenticated /api/abdm/m3)
 *
 * Strictly offline: NODE_ENV=test, outbound HTTP/HTTPS/Axios trapped (0 external calls), zero DB writes, zero .env/port 3000 edits.
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_CLIENT_ID = 'sbx_m3c_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_m3c_secret';
process.env.ABDM_HIU_ID = 'HOSP_A_HIU';
process.env.ABDM_BRIDGE_URL = 'https://bridge.example.org';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Stub tenant middleware before app/route import so zero live Mongo sockets open
const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

// Outbound network guard trap: allow ONLY 127.0.0.1 ephemeral Express calls made by this test client
let externalOutboundAttempts = 0;
const origHttpRequest = http.request;
const origHttpsRequest = https.request;
const origAxiosRequest = axios.request;

function isLocalhostTarget(optionsOrUrl) {
    const raw = typeof optionsOrUrl === 'string'
        ? optionsOrUrl
        : (optionsOrUrl && (optionsOrUrl.href || optionsOrUrl.host || optionsOrUrl.hostname || ''));
    return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(String(raw)) || raw === '127.0.0.1' || raw === 'localhost';
}

http.request = function guardedHttp(urlOrOpts, ...rest) {
    if (!isLocalhostTarget(urlOrOpts)) {
        externalOutboundAttempts += 1;
        throw new Error(`Blocked external http.request: ${String(urlOrOpts)}`);
    }
    return origHttpRequest.call(this, urlOrOpts, ...rest);
};
https.request = function guardedHttps(urlOrOpts, ...rest) {
    externalOutboundAttempts += 1;
    throw new Error(`Blocked external https.request: ${String(urlOrOpts)}`);
};
axios.request = function guardedAxios(cfg) {
    if (!isLocalhostTarget(cfg && cfg.url)) {
        externalOutboundAttempts += 1;
        return Promise.reject(new Error(`Blocked external axios.request: ${cfg && cfg.url}`));
    }
    return origAxiosRequest.call(this, cfg);
};

const { JWT_SECRET } = require('../src/config/jwt');
const abdmConfig = require('../src/modules/abdm/abdm.config');
const abdmClient = require('../src/modules/abdm/abdm.client');
const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
const abdmInboxProcessor = require('../src/modules/abdm/abdm.inbox.processor');
const hipService = require('../src/modules/abdm/hip.service');

const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Gateway = require('../src/modules/abdm/m3/m3.gateway.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3Routes = require('../src/modules/abdm/m3/m3.routes');

const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const PatientAuth = require('../src/models/patientAuth.model');
const AbdmInbox = require('../src/models/abdmInbox.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

const results = [];

async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

function buildWei25519SpkiBase64() {
    let d = 0n;
    while (d <= 2n || d >= m3Crypto.CURVE_N - 1n) {
        const b = crypto.randomBytes(32);
        bufMask(b);
        d = BigInt(`0x${b.toString('hex')}`);
    }
    const pt = m3Crypto.mulPoint(d, m3Crypto.CURVE_G);
    return m3Crypto.encodeX509PublicKey(pt).toString('base64');
}

function bufMask(b) {
    b[0] &= 0x1f;
    return b;
}

function buildKeyMaterial(now = new Date()) {
    return {
        cryptoAlg: 'ECDH',
        curve: 'Curve25519',
        dhPublicKey: {
            expiry: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
            parameters: 'Curve25519/32byte random key',
            keyValue: buildWei25519SpkiBase64(),
        },
        nonce: crypto.randomBytes(32).toString('base64'),
    };
}

function signAuthUser(payload) {
    if (payload.role === 'patient') {
        return jwt.sign({ patientId: payload._id, hospitalId: payload.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
    }
    return jwt.sign({ userId: payload._id, hospitalId: payload.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
}

function httpPostJson(port, path, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = JSON.stringify(body);
        const req = origHttpRequest({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(raw),
                ...headers,
            },
        }, (res) => {
            let chunks = '';
            res.on('data', (c) => { chunks += c; });
            res.on('end', () => {
                let parsed = chunks;
                try { parsed = JSON.parse(chunks); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        req.write(raw);
        req.end();
    });
}

function httpGetJson(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = origHttpRequest({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'GET',
            headers,
        }, (res) => {
            let chunks = '';
            res.on('data', (c) => { chunks += c; });
            res.on('end', () => {
                let parsed = chunks;
                try { parsed = JSON.parse(chunks); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 (HIU) Phase M3-C — Gateway, Callbacks, DataPush & RBAC Suite');
    console.log('=====================================================================\n');

    // ── 1. m3.gateway.service.js OUTBOUND CALLS & X-HIU-ID ─────────────────────
    await runTest('M3C-GW-01', 'm3.gateway propagates LOCAL_ABDM_OUTBOUND_BLOCKED cleanly & rejects missing X-HIU-ID', async () => {
        await assert.rejects(
            () => m3Gateway.initConsentRequest({ hiuId: '', consent: {} }),
            (e) => e.code === 'MISSING_HIU_ID' && e.status === 400
        );

        await assert.rejects(
            () => m3Gateway.initConsentRequest({
                hiuId: 'HIU_TEST_1',
                consent: { patient: { id: 'p1@sbx' } },
            }),
            (e) => e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED' && e.isOutboundBlocked === true
        );
        assert.strictEqual(externalOutboundAttempts, 0);
    });

    await runTest('M3C-GW-02', 'All 6 HIU Gateway methods delegate to abdmClient.call() with exact endpoints, X-HIU-ID & validation', async () => {
        const calls = [];
        const origCall = abdmClient.call.bind(abdmClient);
        abdmClient.call = async (method, url, opts) => {
            calls.push({ method, url, opts });
            return { status: 202, requestId: opts.correlationId || 'gw-req-id', data: { status: 'ACCEPTED' } };
        };

        try {
            const now = new Date('2026-12-08T10:00:00.000Z');
            await m3Gateway.initConsentRequest({
                hiuId: 'HIU_99',
                correlationId: 'cid-init',
                consent: { patient: { id: 'p1@sbx' }, hiTypes: ['OPConsultation'] },
            });
            await m3Gateway.checkConsentRequestStatus({ hiuId: 'HIU_99', consentRequestId: 'cr-1', correlationId: 'cid-stat' });
            await m3Gateway.acknowledgeConsentHiuNotify({
                hiuId: 'HIU_99',
                callbackRequestId: 'cb-req-1',
                acknowledgement: [{ status: 'OK', consentId: 'art-1' }],
            });
            await m3Gateway.fetchConsentArtefact({ hiuId: 'HIU_99', consentId: 'art-1' });
            await m3Gateway.requestHealthInfo({
                hiuId: 'HIU_99',
                hiRequest: {
                    consent: { id: 'art-1' },
                    dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
                    dataPushUrl: 'https://bridge.example.org/api/abdm/m3/data-push',
                    keyMaterial: buildKeyMaterial(new Date(Date.now() + 1000)),
                },
            });
            await m3Gateway.sendHealthInfoReceiptNotify({
                hiuId: 'HIU_99',
                notification: {
                    consentId: 'art-1',
                    transactionId: 'tx-1',
                    doneAt: now.toISOString(),
                    statusNotification: {
                        sessionStatus: 'RECEIVED',
                        hipId: 'HIP_1',
                        statusResponses: [{ careContextReference: 'OPD-1', hiStatus: 'VALID' }],
                    },
                },
            });

            assert.strictEqual(calls.length, 6);
            assert.strictEqual(calls[0].url, `${abdmConfig.gatewayBase}/consent/v3/request/init`);
            assert.strictEqual(calls[0].opts.extraHeaders['X-HIU-ID'], 'HIU_99');
            assert.strictEqual(calls[0].opts.body.consent.hiu.id, 'HIU_99');

            assert.strictEqual(calls[1].url, `${abdmConfig.gatewayBase}/consent/v3/request/status`);
            assert.strictEqual(calls[1].opts.body.consentRequestId, 'cr-1');

            assert.strictEqual(calls[2].url, `${abdmConfig.gatewayBase}/consent/v3/request/hiu/on-notify`);
            assert.ok(Array.isArray(calls[2].opts.body.acknowledgement));
            assert.strictEqual(calls[2].opts.body.response.requestId, 'cb-req-1');

            assert.strictEqual(calls[3].url, `${abdmConfig.gatewayBase}/consent/v3/fetch`);
            assert.strictEqual(calls[3].opts.body.consentId, 'art-1');

            assert.strictEqual(calls[4].url, `${abdmConfig.gatewayBase}/data-flow/v3/health-information/request`);
            assert.strictEqual(calls[4].opts.body.hiRequest.dataPushUrl, 'https://bridge.example.org/api/abdm/m3/data-push');

            assert.strictEqual(calls[5].url, `${abdmConfig.gatewayBase}/data-flow/v3/health-information/notify`);
            assert.deepStrictEqual(calls[5].opts.body.notification.notifier, { type: 'HIU', id: 'HIU_99' });

            // Invalid array / bad key rejected locally BEFORE gateway call
            await assert.rejects(
                () => m3Gateway.acknowledgeConsentHiuNotify({ hiuId: 'HIU_99', callbackRequestId: 'c1', acknowledgement: {} }),
                (e) => e.status === 400
            );
            assert.strictEqual(calls.length, 6);
        } finally {
            abdmClient.call = origCall;
        }
    });

    // ── 2. X-HIU-ID EXTRACTION & CALLBACK TENANT CORRELATION ───────────────────
    await runTest('M3C-CB-01', 'extractSafeHiuId sanitizes unsafe strings; callbacks correlate strictly via persisted M3 records & reject X-HIU-ID mismatch', async () => {
        assert.strictEqual(m3Callbacks.extractSafeHiuId({ get: () => 'HOSP_HIU-1', body: {} }), 'HOSP_HIU-1');
        assert.strictEqual(m3Callbacks.extractSafeHiuId({ get: () => '', body: { hiu: { id: 'HIU_BODY_2' } } }), 'HIU_BODY_2');
        assert.strictEqual(m3Callbacks.extractSafeHiuId({ get: () => '<script>alert(1)</script>', body: {} }), null);
        assert.strictEqual(m3Callbacks.extractSafeHiuId({ get: () => 'bad $hiu', body: {} }), null);

        const origFindCR = AbdmM3ConsentRequest.findOne;
        const origRecordAudit = AbdmM3AuditEvent.recordEvent;
        const hA = new mongoose.Types.ObjectId();
        const auditLogs = [];

        const mockReqDoc = new AbdmM3ConsentRequest({
            hospitalId: hA,
            patientAbhaAddress: 'p1@sbx',
            hiuId: 'HOSP_A_HIU',
            requestId: 'req-init-001',
            requester: { name: 'Dr. Roy' },
            hiTypes: ['OPConsultation'],
            permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
        });
        mockReqDoc.save = async () => mockReqDoc;

        AbdmM3AuditEvent.recordEvent = async (ev) => {
            auditLogs.push(ev);
            return ev;
        };

        try {
            // Mismatched X-HIU-ID rejected fail-closed with 403 HIU_ID_TENANT_MISMATCH
            AbdmM3ConsentRequest.findOne = async () => mockReqDoc;
            await assert.rejects(
                () => m3Callbacks.onConsentInit({
                    hiuId: 'ROGUE_HIU_99',
                    body: { response: { requestId: 'req-init-001' }, consentRequest: { id: 'cr-gw-1' } },
                }),
                (e) => e.code === 'HIU_ID_TENANT_MISMATCH' && e.status === 403
            );
            assert.strictEqual(auditLogs[0].outcome, 'DENIED');

            // Unmatched requestId marked unhandled
            AbdmM3ConsentRequest.findOne = async () => null;
            await assert.rejects(
                () => m3Callbacks.onConsentInit({
                    hiuId: 'HOSP_A_HIU',
                    body: { response: { requestId: 'unknown-req' }, consentRequest: { id: 'cr-gw-1' } },
                }),
                (e) => e.code === 'UNKNOWN_M3_CORRELATION' && e.unhandled === true
            );

            // Matching tenant succeeds cleanly even when body lies about hospitalId
            AbdmM3ConsentRequest.findOne = async () => mockReqDoc;
            const res = await m3Callbacks.onConsentInit({
                hiuId: 'HOSP_A_HIU',
                body: { hospitalId: new mongoose.Types.ObjectId().toString(), response: { requestId: 'req-init-001' }, consentRequest: { id: 'cr-gw-1' } },
            });
            assert.strictEqual(res.hospitalId, hA);
            assert.strictEqual(res.consentRequestId, 'cr-gw-1');
            assert.strictEqual(mockReqDoc.status, 'REQUESTED');
        } finally {
            AbdmM3ConsentRequest.findOne = origFindCR;
            AbdmM3AuditEvent.recordEvent = origRecordAudit;
        }
    });

    await runTest('M3C-CB-02', 'onConsentHiuNotify REVOKED flips artefacts & cancels in-flight HealthInfoRequests; onConsentFetch encrypts artefact', async () => {
        const hA = new mongoose.Types.ObjectId();
        const crDoc = new AbdmM3ConsentRequest({
            hospitalId: hA,
            patientAbhaAddress: 'p1@sbx',
            hiuId: 'HOSP_A_HIU',
            requestId: 'req-1',
            consentRequestId: 'cr-notify-1',
            status: 'GRANTED',
            requester: { name: 'Dr. Roy' },
            hiTypes: ['OPConsultation'],
            permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
        });
        crDoc.save = async () => crDoc;

        let cancelledQueries = [];
        let updatedArtefacts = [];
        let upsertedArtefact = null;
        let fetchedSaved = null;

        const origCRFindOne = AbdmM3ConsentRequest.findOne;
        const origArtUpdMany = AbdmM3ConsentArtefact.updateMany;
        const origArtFind = AbdmM3ConsentArtefact.find;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origArtUpd = AbdmM3ConsentArtefact.findOneAndUpdate;
        const origHIFindUpd = AbdmM3HealthInfoRequest.updateMany;
        const origAudit = AbdmM3AuditEvent.recordEvent;

        AbdmM3AuditEvent.recordEvent = async (e) => e;
        AbdmM3ConsentRequest.findOne = async () => crDoc;
        AbdmM3ConsentArtefact.findOneAndUpdate = async (_f, upd) => { upsertedArtefact = upd; return { consentId: 'art-1' }; };
        AbdmM3ConsentArtefact.updateMany = async (f, u) => { updatedArtefacts.push({ f, u }); return { modifiedCount: 1 }; };
        AbdmM3ConsentArtefact.find = () => ({ select: () => ({ lean: async () => [{ consentId: 'art-1' }] }) });
        AbdmM3HealthInfoRequest.updateMany = async (f, u) => { cancelledQueries.push({ f, u }); return { modifiedCount: 1 }; };

        try {
            const grantRes = await m3Callbacks.onConsentHiuNotify({
                hiuId: 'HOSP_A_HIU',
                requestId: 'cb-grant-1',
                autoAck: false,
                body: { notification: { consentRequestId: 'cr-notify-1', status: 'GRANTED', consentArtefacts: [{ id: 'art-1' }] } },
            });
            assert.strictEqual(grantRes.result, 'GRANTED');
            assert.ok(upsertedArtefact);

            // Subsequent REVOKED flips artefacts & terminates active HealthInfoRequests
            const revRes = await m3Callbacks.onConsentHiuNotify({
                hiuId: 'HOSP_A_HIU',
                requestId: 'cb-rev-1',
                autoAck: false,
                body: { notification: { consentRequestId: 'cr-notify-1', status: 'REVOKED', consentArtefacts: [{ id: 'art-1' }] } },
            });
            assert.strictEqual(revRes.result, 'REVOKED');
            assert.strictEqual(updatedArtefacts[0].u.$set.status, 'REVOKED');
            assert.strictEqual(cancelledQueries[0].u.$set.errorCode, 'CONSENT_REVOKED');

            // onConsentFetch stores raw artefact encrypted via AbdmLinkToken
            const existingArt = new AbdmM3ConsentArtefact({
                hospitalId: hA,
                consentRequestId: 'cr-notify-1',
                consentId: 'art-1',
                status: 'GRANTED',
                hiu: { id: 'HOSP_A_HIU' },
                hiTypes: ['OPConsultation'],
                permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
            });
            existingArt.save = async () => { fetchedSaved = existingArt; return existingArt; };
            AbdmM3ConsentArtefact.findOne = async () => existingArt;

            const fetchRes = await m3Callbacks.onConsentFetch({
                hiuId: 'HOSP_A_HIU',
                body: {
                    response: { requestId: 'fetch-req-1' },
                    consent: {
                        status: 'GRANTED',
                        signature: 'jws-sig',
                        consentDetail: {
                            consentId: 'art-1',
                            hip: { id: 'HIP_EXT', name: 'City Lab' },
                            hiTypes: ['OPConsultation'],
                            careContexts: [{ patientReference: 'P1', careContextReference: 'V1' }],
                        },
                    },
                },
            });
            assert.strictEqual(fetchRes.result, 'ARTEFACT_STORED');
            assert.ok(fetchedSaved.rawArtefactEncrypted.startsWith('v2:'));
            assert.strictEqual(fetchedSaved.toJSON().rawArtefactEncrypted, undefined);
        } finally {
            AbdmM3ConsentRequest.findOne = origCRFindOne;
            AbdmM3ConsentArtefact.updateMany = origArtUpdMany;
            AbdmM3ConsentArtefact.find = origArtFind;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3ConsentArtefact.findOneAndUpdate = origArtUpd;
            AbdmM3HealthInfoRequest.updateMany = origHIFindUpd;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    // ── 3. INBOX ROUTING PRESERVES M1/M2 & DISPATCHES HIU SAFELY ────────────────
    await runTest('M3C-INBOX-01', 'abdm.callbacks captures hiuId & abdm.inbox.processor routes HIU paths cleanly while leaving M1/M2 intact', async () => {
        // Check ABDM_CALLBACK_PATH covers /hiu/ while keeping M1/M2 patterns
        assert.ok(abdmCallbacks.ABDM_CALLBACK_PATH.test('/hiu/consent/request/notify'));
        assert.ok(abdmCallbacks.ABDM_CALLBACK_PATH.test('/api/v3/hiu/health-information/on-request'));
        assert.ok(abdmCallbacks.ABDM_CALLBACK_PATH.test('/api/hiecm/patient-share/v3/share'));
        assert.ok(abdmCallbacks.ABDM_CALLBACK_PATH.test('/consent/v3/request/hip/notify'));

        const hipConsentService = require('../src/modules/abdmHip/hipConsent.service');
        const origInboxFindUpd = AbdmInbox.findOneAndUpdate;
        const origInboxUpd = AbdmInbox.updateOne;
        const origHospFindOne = Hospital.findOne;
        const origOnHiReq = m3Callbacks.onHealthInfoHiuRequest;
        const origHipConsent = hipService.onConsentNotify;
        const origHipShare = hipService.onPatientShare;
        const origM2ConsentNotify = hipConsentService.handleConsentNotify;
        const origHIFindOne = AbdmM3HealthInfoRequest.findOne;
        const origTxnUpdOne = AbdmM3DataPushTxn.updateOne;
        const origAudit = AbdmM3AuditEvent.recordEvent;

        const inboxUpdates = [];
        const m2Calls = [];
        const m1ShareCalls = [];
        const hiReqId = new mongoose.Types.ObjectId();
        const hA = new mongoose.Types.ObjectId();

        try {
            // 1. Test M3 HIU route in inbox processor (/api/v3/hiu/health-information/on-request)
            const hiReqDoc = new AbdmM3HealthInfoRequest({
                _id: hiReqId,
                hospitalId: hA,
                consentArtefactRef: new mongoose.Types.ObjectId(),
                consentId: 'art-1',
                hiuId: 'HOSP_A_HIU',
                requestId: 'hi-corr-1',
                dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') },
                dataPushUrl: 'https://bridge.example.org/api/abdm/m3/data-push',
            });
            hiReqDoc.save = async () => hiReqDoc;
            let vaultBoundTxn = null;

            AbdmM3HealthInfoRequest.findOne = async () => hiReqDoc;
            AbdmM3DataPushTxn.updateOne = async (_f, u) => { vaultBoundTxn = u.$set.transactionId; return { modifiedCount: 1 }; };
            AbdmM3AuditEvent.recordEvent = async (e) => e;

            AbdmInbox.findOneAndUpdate = async () => ({
                _id: new mongoose.Types.ObjectId(),
                path: '/api/v3/hiu/health-information/on-request',
                hiuId: 'HOSP_A_HIU',
                hipId: null,
                requestId: 'gw-cb-1',
                payload: { response: { requestId: 'hi-corr-1' }, hiRequest: { transactionId: 'tx-live-99', sessionStatus: 'ACKNOWLEDGED' } },
                attempts: 1,
            });
            AbdmInbox.updateOne = async (_f, u) => { inboxUpdates.push(u.$set); return { modifiedCount: 1 }; };

            await abdmInboxProcessor.processInbox(new mongoose.Types.ObjectId());
            assert.strictEqual(hiReqDoc.transactionId, 'tx-live-99');
            assert.strictEqual(vaultBoundTxn, 'tx-live-99');
            assert.strictEqual(inboxUpdates[0].status, 'PROCESSED');
            assert.strictEqual(inboxUpdates[0].lockedAt, null);
            assert.strictEqual(inboxUpdates[0].hospitalId, hA);

            // 2. Verify M2 HIP path routes through hipCallback.dispatcher -> hipConsentService without M1 fallthrough
            inboxUpdates.length = 0;
            AbdmInbox.findOneAndUpdate = async () => ({
                _id: new mongoose.Types.ObjectId(),
                path: '/consent/v3/request/hip/notify',
                hipId: 'HIP_M2',
                hiuId: null,
                requestId: 'gw-hip-1',
                payload: { notification: { status: 'GRANTED', consentId: 'c1' } },
                attempts: 1,
            });
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hA, abdm: { hipId: 'HIP_M2' } }) }) });
            hipConsentService.handleConsentNotify = async (arg) => { m2Calls.push(arg); return { result: 'CONSENT_STORED' }; };

            await abdmInboxProcessor.processInbox(new mongoose.Types.ObjectId());
            assert.strictEqual(m2Calls.length, 1);
            assert.strictEqual(m2Calls[0].hipId, 'HIP_M2');
            assert.strictEqual(inboxUpdates[0].status, 'PROCESSED');
            assert.strictEqual(inboxUpdates[0].lockedAt, null);
            assert.strictEqual(inboxUpdates[0].meta.route, 'consentNotify');

            // 3. Verify M1 legacy Scan & Share path continues routing to hip.service.onPatientShare
            inboxUpdates.length = 0;
            AbdmInbox.findOneAndUpdate = async () => ({
                _id: new mongoose.Types.ObjectId(),
                path: '/api/hiecm/patient-share/v3/share',
                hipId: 'HIP_M1',
                hiuId: null,
                requestId: 'gw-m1-share-1',
                payload: { profile: { patient: { healthId: 'pat@sbx' } } },
                attempts: 1,
            });
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hA, abdm: { hipId: 'HIP_M1' } }) }) });
            hipService.onPatientShare = async (arg) => { m1ShareCalls.push(arg); return { result: 'SHARED' }; };

            await abdmInboxProcessor.processInbox(new mongoose.Types.ObjectId());
            assert.strictEqual(m1ShareCalls.length, 1);
            assert.strictEqual(m1ShareCalls[0].hipId, 'HIP_M1');
            assert.strictEqual(inboxUpdates[0].status, 'PROCESSED');
            assert.strictEqual(inboxUpdates[0].lockedAt, null);
        } finally {
            AbdmInbox.findOneAndUpdate = origInboxFindUpd;
            AbdmInbox.updateOne = origInboxUpd;
            Hospital.findOne = origHospFindOne;
            m3Callbacks.onHealthInfoHiuRequest = origOnHiReq;
            hipService.onConsentNotify = origHipConsent;
            hipService.onPatientShare = origHipShare;
            hipConsentService.handleConsentNotify = origM2ConsentNotify;
            AbdmM3HealthInfoRequest.findOne = origHIFindOne;
            AbdmM3DataPushTxn.updateOne = origTxnUpdOne;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    // ── 4. DATA PUSH AUTHENTICATION, REPLAY, STAGING & HARDENING TESTS ─────────
    await runTest('M3C-PUSH-01', 'Secure dataPushUrl rejects arbitrary/bad/expired JWTs, enforces mandatory UUID REQUEST-ID & TIMESTAMP replay window, stages STAGED_UNVERIFIED without RECEIVED/COMPLETED & blocks slot/replay poisoning', async () => {
        const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const { privateKey: roguePriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const jwkPub = rsaPub.export({ format: 'jwk' });
        jwkPub.kid = 'm3-hip-key-1';
        jwkPub.use = 'sig';
        jwkPub.alg = 'RS256';
        const spkiPem = rsaPub.export({ format: 'pem', type: 'spki' });

        // Local loopback JWKS server (127.0.0.1 only — zero external HTTP)
        const jwksServer = http.createServer((req, res) => {
            if (req.url === '/certs') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ keys: [jwkPub] }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
        const jwksPort = jwksServer.address().port;
        const localJwksUrl = `http://127.0.0.1:${jwksPort}/certs`;

        const app = express();
        app.use(express.json({ limit: '2mb' }));
        app.post(m3Routes.dataPushPath, m3Routes.abdmM3DataPushLimiter, m3Routes.verifyM3DataPush, m3Routes.m3DataPushHandler);

        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = server.address().port;

        const savedPushJwks = process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
        const savedPushPem = process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
        const savedPushIss = process.env.ABDM_M3_DATA_PUSH_ISSUER;
        const savedPushAud = process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
        const savedFideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;

        const origHIFind = AbdmM3HealthInfoRequest.findOne;
        const origHIFindUpd = AbdmM3HealthInfoRequest.findOneAndUpdate;
        const origHIUpd = AbdmM3HealthInfoRequest.updateOne;
        const origArtFind = AbdmM3ConsentArtefact.findOne;
        const origTxnFind = AbdmM3DataPushTxn.findOne;
        const origTxnSave = AbdmM3DataPushTxn.prototype.save;
        const origAudit = AbdmM3AuditEvent.recordEvent;
        const origRecCreate = AbdmM3RetrievedRecord.create;

        let retrievedRecordAttempts = 0;
        let dbMutationCount = 0;
        AbdmM3RetrievedRecord.create = async () => { retrievedRecordAttempts += 1; return {}; };
        AbdmM3AuditEvent.recordEvent = async (e) => e;

        const hA = new mongoose.Types.ObjectId();
        const artId = new mongoose.Types.ObjectId();
        const hiReqId = new mongoose.Types.ObjectId();
        const now = new Date();
        const eraseAt = new Date(now.getTime() + 48 * 60 * 60 * 1000);

        const makeHiReq = (overrides = {}) => Object.assign(new AbdmM3HealthInfoRequest({
            _id: hiReqId,
            hospitalId: hA,
            consentArtefactRef: artId,
            consentId: 'art-push-1',
            hiuId: 'HOSP_A_HIU',
            requestId: 'hi-req-push-1',
            transactionId: 'tx-push-100',
            status: 'ACKNOWLEDGED',
            dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') },
            dataPushUrl: 'https://bridge.example.org/api/abdm/m3/data-push',
        }), overrides);

        const activeArtefact = new AbdmM3ConsentArtefact({
            _id: artId,
            hospitalId: hA,
            consentId: 'art-push-1',
            status: 'GRANTED',
            hiu: { id: 'HOSP_A_HIU' },
            hiTypes: ['OPConsultation'],
            careContexts: [{ patientReference: 'P1', careContextReference: 'CC1' }],
            permission: { accessMode: 'VIEW', dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: eraseAt },
        });

        const storedPages = [];
        const pageSlotKeys = new Set();
        const reqIdKeys = new Set();
        let hiReqState = makeHiReq();
        hiReqState.save = async () => { dbMutationCount += 1; return hiReqState; };

        const hiuKm = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        const hipKm = await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        const vaultDoc = new AbdmM3DataPushTxn({
            _id: new mongoose.Types.ObjectId(),
            hospitalId: hA,
            healthInfoRequestId: hiReqId,
            transactionId: 'tx-push-100',
            recordType: 'EPHEMERAL_KEY_VAULT',
            pageNumber: -1,
        });
        vaultDoc.setEphemeralSecrets({
            publicKeySpkiBase64: hiuKm.keyMaterial.dhPublicKey.keyValue,
            privateKeyPlain: hiuKm.privateKeyPlain,
            receiverNonceBase64: hiuKm.receiverNonceBase64,
        });

        const signPeerJwt = (claims = {}, opts = {}, key = rsaPriv) => jwt.sign(
            { clientId: 'HIP_EXT_CLIENT', iss: 'https://dev.abdm.gov.in/auth', aud: 'abdm-hiecm', ...claims },
            key,
            { algorithm: 'RS256', expiresIn: '5m', keyid: 'm3-hip-key-1', ...opts }
        );

        try {
            delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
            delete process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
            delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
            delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
            delete process.env.ABDM_M3_FIDELIUS_ENABLED;

            AbdmM3HealthInfoRequest.findOne = async ({ transactionId }) => (
                transactionId === hiReqState.transactionId ? hiReqState : null
            );
            AbdmM3ConsentArtefact.findOne = async () => activeArtefact;
            AbdmM3DataPushTxn.findOne = async (filter = {}) => {
                if (filter.recordType === 'EPHEMERAL_KEY_VAULT') {
                    return vaultDoc;
                }
                if (filter.recordType === 'DATA_PUSH_PAGE') {
                    if (filter.pushRequestId) {
                        return storedPages.find((p) => p.transactionId === filter.transactionId && p.pushRequestId === filter.pushRequestId) || null;
                    }
                    if (filter.pageNumber !== undefined) {
                        return storedPages.find((p) => p.transactionId === filter.transactionId && p.pageNumber === filter.pageNumber) || null;
                    }
                }
                return null;
            };
            AbdmM3DataPushTxn.prototype.save = async function () {
                const slotKey = `${this.transactionId}:${this.pageNumber}`;
                const reqKey = `${this.transactionId}:req:${this.pushRequestId}`;
                if (pageSlotKeys.has(slotKey) || (this.pushRequestId && reqIdKeys.has(reqKey))) {
                    const dupErr = new Error('Duplicate key');
                    dupErr.code = 11000;
                    throw dupErr;
                }
                pageSlotKeys.add(slotKey);
                if (this.pushRequestId) reqIdKeys.add(reqKey);
                storedPages.push(this);
                dbMutationCount += 1;
                return this;
            };
            AbdmM3HealthInfoRequest.findOneAndUpdate = async (_f, u) => {
                dbMutationCount += 1;
                if (u.$set && u.$set.expectedPageCount !== undefined) hiReqState.expectedPageCount = u.$set.expectedPageCount;
                if (u.$addToSet && u.$addToSet.receivedPages !== undefined && !hiReqState.receivedPages.includes(u.$addToSet.receivedPages)) {
                    hiReqState.receivedPages.push(u.$addToSet.receivedPages);
                }
                return hiReqState;
            };
            AbdmM3HealthInfoRequest.updateOne = async (_f, u) => {
                dbMutationCount += 1;
                if (u.$set && u.$set.status) hiReqState.status = u.$set.status;
                return { modifiedCount: 1 };
            };

            const buildEncryptedBody = (overrides = {}) => {
                const pageNum = overrides.pageNumber !== undefined ? overrides.pageNumber : 0;
                const bundlePlain = JSON.stringify({ resourceType: 'Bundle', id: `m3c-bundle-${pageNum}`, type: 'collection' });
                const enc = m3Crypto.encryptPayload({
                    plaintext: bundlePlain,
                    senderPrivateKeyBase64: hipKm.privateKeyPlain,
                    requesterPublicKeyBase64: hiuKm.keyMaterial.dhPublicKey.keyValue,
                    senderNonceBase64: hipKm.keyMaterial.nonce,
                    receiverNonceBase64: hiuKm.receiverNonceBase64,
                });
                return {
                    transactionId: 'tx-push-100',
                    pageNumber: 0,
                    pageCount: 2,
                    keyMaterial: hipKm.keyMaterial,
                    entries: [{
                        content: enc.encryptedDataBase64,
                        checksum: enc.checksumMd5,
                        careContextReference: 'CC1',
                        media: 'application/fhir+json',
                    }],
                    ...overrides,
                };
            };
            const validBody = buildEncryptedBody;

            // 1. Missing Bearer auth -> 401
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', { transactionId: 'tx-push-100' })).status, 401);

            // 2. Arbitrary non-JWT Bearer string (old vulnerability) -> 401 even when verifier unconfigured
            const arbitraryRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: 'Bearer valid_hip_gateway_token_123456',
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(arbitraryRes.status, 401);
            assert.strictEqual(arbitraryRes.body.error.errorCode, 'INVALID_DATA_PUSH_TOKEN_FORMAT');

            // 3. Syntactically valid JWT when no trusted key/JWKS configured -> fail closed 503 DATA_PUSH_AUTH_UNCONFIGURED
            const signedWhenUnconfigured = await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${signPeerJwt()}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(signedWhenUnconfigured.status, 503);
            assert.strictEqual(signedWhenUnconfigured.body.error.errorCode, 'DATA_PUSH_AUTH_UNCONFIGURED');

            // Configure dedicated loopback JWKS + issuer/audience for peer data-push verification
            process.env.ABDM_M3_DATA_PUSH_JWKS_URL = localJwksUrl;
            process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://dev.abdm.gov.in/auth';
            process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'abdm-hiecm';

            // 4. Unsigned / alg=none or HMAC HS256 JWT -> 401
            const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
            const noneBody = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
            const noneRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${noneHeader}.${noneBody}.sig`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(noneRes.status, 401);

            const hsJwt = jwt.sign({ sub: 'bad' }, 'symmetric-secret-key', { algorithm: 'HS256', expiresIn: '5m' });
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${hsJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 401);

            // 5. Invalid RSA signature (wrong key) -> 401
            const rogueToken = signPeerJwt({}, {}, roguePriv);
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${rogueToken}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 401);

            // 6. Expired JWT -> 401
            const expiredToken = signPeerJwt({}, { expiresIn: '-120s' });
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${expiredToken}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 401);

            // 7. Wrong issuer / audience -> 401
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${signPeerJwt({ iss: 'https://rogue.example.com' })}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 401);

            // 8. Missing REQUEST-ID / invalid non-UUID REQUEST-ID -> 400
            const validJwt = signPeerJwt();
            const noReqIdRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
            });
            assert.strictEqual(noReqIdRes.status, 400);
            assert.strictEqual(noReqIdRes.body.error.errorCode, 'MISSING_OR_INVALID_REQUEST_ID');

            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': 'push-req-0',
            })).status, 400);

            // 9. Missing TIMESTAMP / malformed TIMESTAMP / stale / future -> 400
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 400);
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: '2026-12-08',
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 400);
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 400);
            assert.strictEqual((await httpPostJson(port, '/api/abdm/m3/data-push', validBody(), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            })).status, 400);

            // Assert ZERO DB mutations, page-slot claims, or status changes occurred during all invalid checks!
            assert.strictEqual(dbMutationCount, 0);
            assert.strictEqual(storedPages.length, 0);
            assert.strictEqual(hiReqState.status, 'ACKNOWLEDGED');
            assert.strictEqual(hiReqState.receivedPages.length, 0);
            assert.strictEqual(hiReqState.expectedPageCount, null);

            // 10. Authenticated multi-page push page 0 of 2 -> M3-E DECRYPTED + TRANSFERRING (stops cleanly before M3-F)
            const page0Body = validBody({ pageNumber: 0 });
            const page0ReqId = crypto.randomUUID();
            const validHeaders0 = {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': page0ReqId,
            };
            const p0Res = await httpPostJson(port, '/api/abdm/m3/data-push', page0Body, validHeaders0);
            assert.strictEqual(p0Res.status, 202);
            assert.strictEqual(p0Res.body.duplicate, false);
            assert.strictEqual(p0Res.body.state, 'TRANSFERRING');
            assert.strictEqual(p0Res.body.decryptionStatus, 'DECRYPTED');
            assert.strictEqual(p0Res.body.fideliusStatus, 'DECRYPTED_VERIFIED');
            assert.strictEqual(p0Res.body.fhirValidationStatus, 'PENDING_M3F_FHIR_VALIDATION');
            assert.strictEqual(hiReqState.status, 'TRANSFERRING');
            assert.strictEqual(storedPages[0].decryptionStatus, 'DECRYPTED');
            assert.ok(storedPages[0].encryptedPayloadVault.startsWith('v2:'));
            assert.ok(storedPages[0].expiresAt instanceof Date && storedPages[0].expiresAt.getTime() <= eraseAt.getTime());
            assert.strictEqual(retrievedRecordAttempts, 0);

            // 11. Exact idempotent retry of page 0 (same payload + same REQUEST-ID) -> 202 duplicate without overwrite
            const p0Dup = await httpPostJson(port, '/api/abdm/m3/data-push', page0Body, validHeaders0);
            assert.strictEqual(p0Dup.status, 202);
            assert.strictEqual(p0Dup.body.duplicate, true);
            assert.strictEqual(storedPages.length, 1);

            // 12. Replayed REQUEST-ID with DIFFERENT pageNumber -> 409 REPLAYED_REQUEST_ID (no state poison)
            const replayReqIdRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({ pageNumber: 1 }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': page0ReqId,
            });
            assert.strictEqual(replayReqIdRes.status, 409);
            assert.strictEqual(replayReqIdRes.body.error.errorCode, 'REPLAYED_REQUEST_ID');
            assert.strictEqual(storedPages.length, 1);

            // 13. Conflicting content claiming already-staged pageNumber 0 with fresh REQUEST-ID -> 409 PAGE_CONFLICT_OR_REPLAY
            const conflictPageRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({
                entries: [{ content: 'TAMPERED_CIPHERTEXT', checksum: 'd41d8cd98f00b204e9800998ecf8427e', careContextReference: 'CC1', media: 'application/fhir+json' }],
            }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(conflictPageRes.status, 409);
            assert.strictEqual(conflictPageRes.body.error.errorCode, 'PAGE_CONFLICT_OR_REPLAY');

            // 14. Push page 1 of 2 -> all pages decrypted/verified -> RECEIVED (never COMPLETED before M3-F!), 0 RetrievedRecord writes
            const p1Res = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({ pageNumber: 1 }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(p1Res.status, 202);
            assert.strictEqual(p1Res.body.state, 'RECEIVED');
            assert.strictEqual(p1Res.body.decryptionStatus, 'DECRYPTED');
            assert.strictEqual(p1Res.body.fideliusStatus, 'DECRYPTED_VERIFIED');
            assert.strictEqual(p1Res.body.fhirValidationStatus, 'PENDING_M3F_FHIR_VALIDATION');
            assert.strictEqual(hiReqState.status, 'RECEIVED');
            assert.notStrictEqual(hiReqState.status, 'COMPLETED');
            assert.strictEqual(retrievedRecordAttempts, 0);

            // 14b. When ABDM_M3_FIDELIUS_ENABLED='false', incoming push stages strictly as STAGED_UNVERIFIED without RECEIVED
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            hiReqState = makeHiReq({ transactionId: 'tx-push-disabled', status: 'ACKNOWLEDGED' });
            hiReqState.save = async () => { dbMutationCount += 1; return hiReqState; };
            const pDisabledRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({
                transactionId: 'tx-push-disabled',
                pageNumber: 0,
                pageCount: 1,
            }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(pDisabledRes.status, 202);
            assert.strictEqual(pDisabledRes.body.state, 'STAGED_UNVERIFIED');
            assert.strictEqual(pDisabledRes.body.decryptionStatus, 'STAGED_UNVERIFIED');
            assert.notStrictEqual(hiReqState.status, 'RECEIVED');
            assert.notStrictEqual(hiReqState.status, 'COMPLETED');
            // 14c. Even when ABDM_M3_FIDELIUS_ENABLED='false', P-256 & X25519 keys are rejected 400 BEFORE staging (HIGH-VAL-01)
            const p256KeyPush = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
            const x25519KeyPush = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
            const badCurveKm = (k) => ({ ...hipKm.keyMaterial, dhPublicKey: { ...hipKm.keyMaterial.dhPublicKey, keyValue: k } });
            const storedBeforeBadCurves = storedPages.length;
            const p256DisabledRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({
                transactionId: 'tx-push-disabled',
                pageNumber: 0,
                pageCount: 1,
                keyMaterial: badCurveKm(p256KeyPush),
            }), { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(p256DisabledRes.status, 400);
            assert.strictEqual(p256DisabledRes.body.error.errorCode, 'INVALID_DATA_PUSH_PAYLOAD');

            const x25519DisabledRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({
                transactionId: 'tx-push-disabled',
                pageNumber: 0,
                pageCount: 1,
                keyMaterial: badCurveKm(x25519KeyPush),
            }), { Authorization: `Bearer ${validJwt}`, TIMESTAMP: new Date().toISOString(), 'REQUEST-ID': crypto.randomUUID() });
            assert.strictEqual(x25519DisabledRes.status, 400);
            assert.strictEqual(x25519DisabledRes.body.error.errorCode, 'INVALID_DATA_PUSH_PAYLOAD');
            assert.strictEqual(storedPages.length, storedBeforeBadCurves, 'Invalid curves must NEVER enter STAGED_UNVERIFIED');
            delete process.env.ABDM_M3_FIDELIUS_ENABLED;

            // 14d. Mismatched X-HIU-ID on HTTP POST /api/abdm/m3/data-push fails closed 403 HIU_ID_TENANT_MISMATCH
            const wrongHiuPushRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({
                transactionId: 'tx-push-disabled',
                pageNumber: 0,
                pageCount: 1,
            }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
                'X-HIU-ID': 'ROGUE_OTHER_HIU',
            });
            assert.strictEqual(wrongHiuPushRes.status, 403);
            assert.strictEqual(wrongHiuPushRes.body.error.errorCode, 'HIU_ID_TENANT_MISMATCH');

            // 15. Also verify SPKI PEM verification works (without JWKS) and wrong PEM rejects 401
            delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
            process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = spkiPem;
            const pemAuthRes = await m3Callbacks.verifyDataPushBearerToken(`Bearer ${validJwt}`);
            assert.strictEqual(pemAuthRes.clientId, 'HIP_EXT_CLIENT');
            await assert.rejects(
                () => m3Callbacks.verifyDataPushBearerToken(`Bearer ${rogueToken}`),
                (e) => e.status === 401 && e.code === 'INVALID_DATA_PUSH_TOKEN'
            );

            // 16. Revoked consent fails closed with 403 CONSENT_REVOKED_OR_EXPIRED
            hiReqState = makeHiReq();
            hiReqState.save = async () => { dbMutationCount += 1; return hiReqState; };
            activeArtefact.status = 'REVOKED';
            activeArtefact.revokedAt = new Date();
            const revPushRes = await httpPostJson(port, '/api/abdm/m3/data-push', validBody({ pageNumber: 1 }), {
                Authorization: `Bearer ${validJwt}`,
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(revPushRes.status, 403);
            assert.strictEqual(revPushRes.body.error.errorCode, 'CONSENT_REVOKED_OR_EXPIRED');
            assert.strictEqual(hiReqState.status, 'FAILED');
        } finally {
            server.close();
            jwksServer.close();
            if (savedPushJwks === undefined) delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
            else process.env.ABDM_M3_DATA_PUSH_JWKS_URL = savedPushJwks;
            if (savedPushPem === undefined) delete process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY;
            else process.env.ABDM_M3_DATA_PUSH_PUBLIC_KEY = savedPushPem;
            if (savedPushIss === undefined) delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
            else process.env.ABDM_M3_DATA_PUSH_ISSUER = savedPushIss;
            if (savedPushAud === undefined) delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
            else process.env.ABDM_M3_DATA_PUSH_AUDIENCE = savedPushAud;
            if (savedFideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = savedFideliusFlag;

            AbdmM3HealthInfoRequest.findOne = origHIFind;
            AbdmM3HealthInfoRequest.findOneAndUpdate = origHIFindUpd;
            AbdmM3HealthInfoRequest.updateOne = origHIUpd;
            AbdmM3ConsentArtefact.findOne = origArtFind;
            AbdmM3DataPushTxn.findOne = origTxnFind;
            AbdmM3DataPushTxn.prototype.save = origTxnSave;
            AbdmM3AuditEvent.recordEvent = origAudit;
            AbdmM3RetrievedRecord.create = origRecCreate;
        }
    });

    await runTest('M3C-HARDENING-01', 'validateDataPushPath blocks route collisions, readiness reflects unconfigured push auth, and onConsentFetch scopes by tenant/HIU', async () => {
        for (const badPath of ['/', '/api', '/api/abdm/m3', '/api/abdm/m3/consents', '/api/abdm/m3/readiness/extra', '/api/abdm/m3/audit-events', '/api/abdm/abha/otp', '/healthz', '/api/abdm/m3/push?x=1']) {
            assert.strictEqual(m3Config.validateDataPushPath(badPath).valid, false, `Expected collision path rejected: ${badPath}`);
        }
        assert.strictEqual(m3Config.validateDataPushPath('/api/abdm/m3/data-push').valid, true);
        assert.strictEqual(m3Config.validateDataPushPath('/api/hiecm/data-flow/push').valid, true);

        const rep = m3Config.getM3ReadinessReport();
        assert.strictEqual(rep.dataPushPathValid, true);
        assert.strictEqual(rep.dataPushAuthConfigured, false);
        assert.strictEqual(rep.fideliusInteropVerified, true);

        // Verify onConsentFetch passes hiu.id tenant filter & rejects mismatched detail.hiu.id
        const origCRFindOne = AbdmM3ConsentRequest.findOne;
        const origArtFindOne = AbdmM3ConsentArtefact.findOne;
        const origAudit = AbdmM3AuditEvent.recordEvent;
        const observedArtQueries = [];
        const hA = new mongoose.Types.ObjectId();

        try {
            AbdmM3AuditEvent.recordEvent = async (e) => e;
            AbdmM3ConsentRequest.findOne = async () => null;
            AbdmM3ConsentArtefact.findOne = async (q) => {
                observedArtQueries.push(q);
                return new AbdmM3ConsentArtefact({
                    hospitalId: hA,
                    consentId: 'art-scoped-1',
                    status: 'GRANTED',
                    hiu: { id: 'HOSP_A_HIU' },
                    hiTypes: ['OPConsultation'],
                    permission: { dateRange: { from: new Date('2026-01-01Z'), to: new Date('2026-12-01Z') }, dataEraseAt: new Date('2027-01-01Z') },
                });
            };

            await assert.rejects(
                () => m3Callbacks.onConsentFetch({
                    hiuId: 'HOSP_A_HIU',
                    body: {
                        response: { requestId: 'fetch-req-scoped' },
                        consent: {
                            consentDetail: {
                                consentId: 'art-scoped-1',
                                hiu: { id: 'ROGUE_BODY_HIU' },
                            },
                        },
                    },
                }),
                (e) => e.status === 403 && e.code === 'HIU_ID_TENANT_MISMATCH'
            );
            assert.strictEqual(observedArtQueries[0].consentId, 'art-scoped-1');
            assert.strictEqual(observedArtQueries[0]['hiu.id'], 'HOSP_A_HIU');
        } finally {
            AbdmM3ConsentRequest.findOne = origCRFindOne;
            AbdmM3ConsentArtefact.findOne = origArtFindOne;
            AbdmM3AuditEvent.recordEvent = origAudit;
        }
    });

    // ── 5. AUTHENTICATED /api/abdm/m3 ROUTES, RBAC & TENANT ISOLATION ───────────
    await runTest('M3C-ROUTES-01', 'Authenticated /api/abdm/m3 routes enforce RBAC, patient ownership, and ignore spoofed cross-tenant hospitalId', async () => {
        const mainApp = require('../src/app');
        const server = await new Promise((resolve) => {
            const s = mainApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = server.address().port;

        const origUserFind = User.findById;
        const origUserUpdateOne = User.updateOne;
        const origRoleFind = Role.findOne;
        const origRoleFindById = Role.findById;
        const origHospFind = Hospital.findById;
        const origPatFind = PatientAuth.findOne;
        const origPatFindById = PatientAuth.findById;
        const origCRFind = AbdmM3ConsentRequest.find;
        const origCAFind = AbdmM3ConsentArtefact.find;
        const origHIFind = AbdmM3HealthInfoRequest.find;
        const origAuditFind = AbdmM3AuditEvent.find;
        const origAuditRecord = AbdmM3AuditEvent.recordEvent;

        const hA = new mongoose.Types.ObjectId();
        const hB = new mongoose.Types.ObjectId();
        const patAuthId = new mongoose.Types.ObjectId();
        const linkedPatId = new mongoose.Types.ObjectId();
        const otherPatId = new mongoose.Types.ObjectId();

        const usersMap = new Map();
        const recordedConsentFilters = [];
        AbdmM3AuditEvent.recordEvent = async (e) => e;

        User.findById = (id) => ({
            lean: async () => usersMap.get(String(id)) || null,
            select: () => ({ lean: async () => usersMap.get(String(id)) || null }),
        });
        User.updateOne = async () => ({ modifiedCount: 0 });
        const roleDocFor = (name, hosp) => ({ _id: new mongoose.Types.ObjectId(), name, hospitalId: hosp || null, permissions: [] });
        Role.findOne = (q) => ({
            lean: async () => {
                const raw = q && q.name && q.name.$regex ? q.name.$regex.source : '';
                const cleanName = raw.replace(/^\^|\$$/g, '') || 'doctor';
                return roleDocFor(cleanName, (q && q.hospitalId) || hA);
            },
        });
        Role.findById = () => ({ lean: async () => roleDocFor('doctor', hA) });
        Hospital.findById = (id) => ({
            select: () => ({ lean: async () => ({ _id: id, clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_A_HIU' } }) }),
        });
        PatientAuth.findById = (id) => ({
            lean: async () => (String(id) === String(patAuthId)
                ? { _id: patAuthId, name: 'Pat Test', email: 'pat@example.org', hospitalId: hA }
                : null),
        });
        PatientAuth.findOne = (q) => ({
            select: () => ({
                lean: async () => (String(q._id) === String(patAuthId)
                    ? { _id: patAuthId, hospitalId: hA, linkedPatientProfileId: linkedPatId }
                    : null),
            }),
        });
        AbdmM3ConsentRequest.find = (filter) => {
            recordedConsentFilters.push(filter);
            return { sort: () => ({ limit: async () => [] }) };
        };
        AbdmM3ConsentArtefact.find = () => ({ sort: () => ({ limit: async () => [] }) });
        AbdmM3HealthInfoRequest.find = () => ({ sort: () => ({ limit: async () => [] }) });
        AbdmM3AuditEvent.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });

        try {
            const docId = new mongoose.Types.ObjectId();
            const recepId = new mongoose.Types.ObjectId();
            const adminId = new mongoose.Types.ObjectId();
            const superId = new mongoose.Types.ObjectId();

            usersMap.set(String(docId), { _id: docId, role: 'doctor', hospitalId: hA, isActive: true });
            usersMap.set(String(recepId), { _id: recepId, role: 'receptionist', hospitalId: hA, isActive: true });
            usersMap.set(String(adminId), { _id: adminId, role: 'hospitaladmin', hospitalId: hA, isActive: true });
            usersMap.set(String(superId), { _id: superId, role: 'superadmin', hospitalId: null, isActive: true });
            usersMap.set(String(patAuthId), { _id: patAuthId, role: 'patient', hospitalId: hA, isActive: true });

            // Unauthenticated -> 401
            assert.strictEqual((await httpGetJson(port, '/api/abdm/m3/consents')).status, 401);

            // Doctor spoofing ?hospitalId=hB stays strictly locked to hA!
            const docRes = await httpGetJson(port, `/api/abdm/m3/consents?hospitalId=${hB}`, {
                Authorization: `Bearer ${signAuthUser({ _id: docId, role: 'doctor', hospitalId: hA })}`,
            });
            assert.strictEqual(docRes.status, 200);
            assert.strictEqual(String(recordedConsentFilters[0].hospitalId), String(hA));

            // Receptionist denied on M3 clinical routes -> 403
            const recRes = await httpGetJson(port, '/api/abdm/m3/consents', {
                Authorization: `Bearer ${signAuthUser({ _id: recepId, role: 'receptionist', hospitalId: hA })}`,
            });
            assert.strictEqual(recRes.status, 403);

            // Doctor denied READINESS (admin/manage only), hospitaladmin allowed READINESS (200)
            assert.strictEqual((await httpGetJson(port, '/api/abdm/m3/readiness', {
                Authorization: `Bearer ${signAuthUser({ _id: docId, role: 'doctor', hospitalId: hA })}`,
            })).status, 403);
            const adminReady = await httpGetJson(port, '/api/abdm/m3/readiness', {
                Authorization: `Bearer ${signAuthUser({ _id: adminId, role: 'hospitaladmin', hospitalId: hA })}`,
            });
            assert.strictEqual(adminReady.status, 200);
            assert.strictEqual(adminReady.body.data.fideliusInteropVerified, true);

            // Patient self-only access check
            assert.strictEqual((await httpGetJson(port, '/api/abdm/m3/consents', {
                Authorization: `Bearer ${signAuthUser({ _id: patAuthId, role: 'patient', hospitalId: hA })}`,
            })).status, 403);
            assert.strictEqual((await httpGetJson(port, `/api/abdm/m3/consents?patientId=${otherPatId}`, {
                Authorization: `Bearer ${signAuthUser({ _id: patAuthId, role: 'patient', hospitalId: hA })}`,
            })).status, 403);
            assert.strictEqual((await httpGetJson(port, `/api/abdm/m3/consents?patientId=${linkedPatId}`, {
                Authorization: `Bearer ${signAuthUser({ _id: patAuthId, role: 'patient', hospitalId: hA })}`,
            })).status, 200);

            // Platform admin requires explicit valid hospitalId
            assert.strictEqual((await httpGetJson(port, '/api/abdm/m3/readiness', {
                Authorization: `Bearer ${signAuthUser({ _id: superId, role: 'superadmin', hospitalId: null })}`,
            })).status, 400);
            assert.strictEqual((await httpGetJson(port, `/api/abdm/m3/readiness?hospitalId=${hA}`, {
                Authorization: `Bearer ${signAuthUser({ _id: superId, role: 'superadmin', hospitalId: null })}`,
            })).status, 200);

            // Mounted POST /api/abdm/m3/data-push on main app executes BEFORE verifyToken & generalLimiter (401 from data-push handler, not JWT missing error)
            const appPushCheck = await httpPostJson(port, '/api/abdm/m3/data-push', { transactionId: 't1' });
            assert.strictEqual(appPushCheck.status, 401);
            assert.ok(appPushCheck.body && appPushCheck.body.error && appPushCheck.body.error.message.includes('peer data push'));

            // P0-5a: Route-scoped >2MB JSON body allowed on POST /api/abdm/m3/data-push while generic /api/abdm/m3/consents enforces 2mb cap
            const bigPayload = { transactionId: 't-big', blob: 'x'.repeat(2_600_000) };
            const bigPushRes = await httpPostJson(port, '/api/abdm/m3/data-push', bigPayload);
            assert.strictEqual(bigPushRes.status, 401, `Expected 401 auth check (not 413 PayloadTooLarge) on data-push >2MB, got ${bigPushRes.status}`);
            const bigConsentsRes = await httpPostJson(port, '/api/abdm/m3/consents', bigPayload, {
                Authorization: `Bearer ${signAuthUser({ _id: docId, role: 'doctor', hospitalId: hA })}`,
            });
            assert.strictEqual(bigConsentsRes.status, 413, `Expected 413 PayloadTooLarge on standard /consents >2MB, got ${bigConsentsRes.status}`);

            // P0-5b: Runtime ABDM_M3_ENABLED=false fail-closed gate (readiness stays inspectable; operational routes & data-push return 503)
            const prevM3Flag = process.env.ABDM_M3_ENABLED;
            process.env.ABDM_M3_ENABLED = 'false';
            try {
                assert.strictEqual(m3Config.isM3Enabled(), false);
                const readyWhenDisabled = await httpGetJson(port, '/api/abdm/m3/readiness', {
                    Authorization: `Bearer ${signAuthUser({ _id: adminId, role: 'hospitaladmin', hospitalId: hA })}`,
                });
                assert.strictEqual(readyWhenDisabled.status, 200);
                assert.strictEqual(readyWhenDisabled.body.data.enabled, false);
                assert.strictEqual(readyWhenDisabled.body.data.runtimeActive, false);

                const disabledConsents = await httpGetJson(port, '/api/abdm/m3/consents', {
                    Authorization: `Bearer ${signAuthUser({ _id: docId, role: 'doctor', hospitalId: hA })}`,
                });
                assert.strictEqual(disabledConsents.status, 503);
                assert.strictEqual(disabledConsents.body.code, 'ABDM_M3_DISABLED');

                const disabledPush = await httpPostJson(port, '/api/abdm/m3/data-push', { transactionId: 't-dis' });
                assert.strictEqual(disabledPush.status, 503);
                assert.strictEqual(disabledPush.body.error.errorCode, 'ABDM_M3_DISABLED');
            } finally {
                if (prevM3Flag === undefined) delete process.env.ABDM_M3_ENABLED;
                else process.env.ABDM_M3_ENABLED = prevM3Flag;
            }

            // P0-5c: CORS_ORIGIN env var honored alongside CORS_ALLOWED_ORIGINS; rogue origins blocked
            const appModPath = require.resolve('../src/app');
            const prevAppCached = require.cache[appModPath];
            const prevCorsOrigin = process.env.CORS_ORIGIN;
            process.env.CORS_ORIGIN = 'https://pacific.hms.example.org/';
            delete require.cache[appModPath];
            let corsSrv = null;
            try {
                const corsApp = require('../src/app');
                corsSrv = await new Promise((resolve) => {
                    const s = corsApp.listen(0, '127.0.0.1', () => resolve(s));
                });
                const cPort = corsSrv.address().port;
                const sendOptions = (originHeader) => new Promise((resolve, reject) => {
                    const r = origHttpRequest({
                        hostname: '127.0.0.1',
                        port: cPort,
                        path: '/healthz',
                        method: 'OPTIONS',
                        headers: { Origin: originHeader, 'Access-Control-Request-Method': 'GET' },
                    }, (res) => {
                        res.resume();
                        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
                    });
                    r.on('error', reject);
                    r.end();
                });
                const okCors = await sendOptions('https://pacific.hms.example.org');
                assert.strictEqual(okCors.headers['access-control-allow-origin'], 'https://pacific.hms.example.org');
                const badCors = await sendOptions('https://evil.attacker.example');
                assert.strictEqual(badCors.headers['access-control-allow-origin'], undefined);
            } finally {
                if (corsSrv) await new Promise((resolve) => corsSrv.close(resolve));
                if (prevCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
                else process.env.CORS_ORIGIN = prevCorsOrigin;
                delete require.cache[appModPath];
                if (prevAppCached) require.cache[appModPath] = prevAppCached;
            }
        } finally {
            server.close();
            User.findById = origUserFind;
            User.updateOne = origUserUpdateOne;
            Role.findOne = origRoleFind;
            Role.findById = origRoleFindById;
            Hospital.findById = origHospFind;
            PatientAuth.findOne = origPatFind;
            PatientAuth.findById = origPatFindById;
            AbdmM3ConsentRequest.find = origCRFind;
            AbdmM3ConsentArtefact.find = origCAFind;
            AbdmM3HealthInfoRequest.find = origHIFind;
            AbdmM3AuditEvent.find = origAuditFind;
            AbdmM3AuditEvent.recordEvent = origAuditRecord;
        }
    });

    // Restore network traps before reporting
    http.request = origHttpRequest;
    https.request = origHttpsRequest;
    axios.request = origAxiosRequest;

    const passCount = results.filter((r) => r.status === 'PASS').length;
    const failCount = results.filter((r) => r.status === 'FAIL').length;

    console.log('\n=====================================================================');
    console.log(` M3-C Summary: ${passCount} PASS, ${failCount} FAIL, 0 SKIPPED`);
    console.log(` External Outbound HTTP Attempts Trapped: ${externalOutboundAttempts}`);
    console.log('=====================================================================\n');

    if (failCount > 0 || externalOutboundAttempts > 0) process.exit(1);
    process.exit(0);
})();
