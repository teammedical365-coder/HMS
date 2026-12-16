'use strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;

const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { JWT_SECRET } = require('../src/config/jwt');
const app = require('../src/app');
const abdmConfig = require('../src/modules/abdm/abdm.config');
const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const inboxProc = require('../src/modules/abdm/abdm.inbox.processor');
const hipDispatcher = require('../src/modules/abdmHip/hipCallback.dispatcher');
const hipLinking = require('../src/modules/abdmHip/hipLinking.service');

const AbdmInbox = require('../src/models/abdmInbox.model');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ConsentCategory = require('../src/models/consentCategory.model');

function makeChain(val) {
    return {
        select() { return this; },
        populate() { return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean() { return Promise.resolve(val); },
        then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
    };
}

function requestJson(baseUrl, method, reqPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const u = new URL(reqPath, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const req = http.request(
            {
                hostname: u.hostname,
                port: u.port,
                path: u.pathname + u.search,
                method,
                headers: {
                    ...headers,
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                },
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                    let parsed = null;
                    try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
                    resolve({ status: res.statusCode, body: parsed });
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function run() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const jose = await import('jose');
    const privKeyObj = await jose.importPKCS8(privateKey, 'RS256');

    const savedAbdmCfg = {
        clientId: abdmConfig.clientId,
        clientSecret: abdmConfig.clientSecret,
        xCmId: abdmConfig.xCmId,
        callbackPublicKey: abdmConfig.callbackPublicKey,
        jwksUrl: abdmConfig.jwksUrl,
        allowUnsignedCallbacks: abdmConfig.allowUnsignedCallbacks,
    };

    abdmConfig.clientId = 'SBX_TEST';
    abdmConfig.clientSecret = 'SBX_SECRET';
    abdmConfig.xCmId = 'sbx';
    abdmConfig.jwksUrl = '';
    abdmConfig.callbackPublicKey = publicKey;
    abdmConfig.allowUnsignedCallbacks = false;

    const superAdminId = new mongoose.Types.ObjectId();
    const hospId = new mongoose.Types.ObjectId();

    const origUserFindById = User.findById;
    const origCategoryFindOne = ConsentCategory.findOne;
    const origCategoryCreate = ConsentCategory.create;
    const origInboxCreate = AbdmInbox.create;
    const origInboxFindOneAndUpdate = AbdmInbox.findOneAndUpdate;
    const origInboxUpdateOne = AbdmInbox.updateOne;
    const origHospitalFindOne = Hospital.findOne;
    const origProcessInbox = inboxProc.processInbox;
    const origOnHealthInfoHiuRequest = m3Callbacks.onHealthInfoHiuRequest;
    const origHandleOnCareContextLinked = hipLinking.handleOnCareContextLinked;
    const origHandleOnContextNotify = hipLinking.handleOnContextNotify;

    User.findById = (id) => {
        if (String(id) === String(superAdminId)) {
            return makeChain({
                _id: superAdminId,
                name: 'Super Admin',
                role: 'superadmin',
                tokenVersion: 0,
            });
        }
        return makeChain(null);
    };

    ConsentCategory.findOne = () => makeChain(null);
    ConsentCategory.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    AbdmInbox.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    inboxProc.processInbox = async () => {};

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        // 1. Regex check: normal HMS Consent API paths must NEVER match ABDM_CALLBACK_PATH
        assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test('/api/consent/categories'), false);
        assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test('/api/consent/templates'), false);
        assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test('/api/consent/stats'), false);

        // 2. Regex check: legitimate ABDM consent & async callback paths MUST match
        for (const p of [
            '/consent/v3/request/hip/notify',
            '/consent/v3/request/hiu/notify',
            '/consent/v3/request/on-init',
            '/consent/v3/on-fetch',
            '/consent/request/hip/notify',
            '/consent/request/hiu/notify',
            '/consent/on-fetch',
            '/consent/hiu/on-fetch',
            '/api/hiecm/consent/v3/request/hiu/notify',
            '/hip/v3/link/on-carecontext',
            '/v3/hip/link/context/on-notify',
            '/api/v3/health-information/cm/on-request',
        ]) {
            assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test(p), true, `Expected ABDM_CALLBACK_PATH to match ${p}`);
        }

        // 3. HTTP test against full Express app: /api/consent/categories and /api/consent/templates reach consent.routes.js
        const unauthCat = await requestJson(baseUrl, 'POST', '/api/consent/categories', {}, { name: 'Surgical' });
        assert.strictEqual(unauthCat.status, 401);
        assert.strictEqual(unauthCat.body.message, 'No token provided', 'Expected consent.routes.js verifyToken, NOT ABDM callback 401');

        const unauthTpl = await requestJson(baseUrl, 'POST', '/api/consent/templates', {}, {});
        assert.strictEqual(unauthTpl.status, 401);
        assert.strictEqual(unauthTpl.body.message, 'No token provided', 'Expected consent.routes.js verifyToken, NOT ABDM callback 401');

        const saToken = jwt.sign({ userId: String(superAdminId) }, JWT_SECRET, { expiresIn: '1h' });
        const createdCat = await requestJson(
            baseUrl,
            'POST',
            '/api/consent/categories',
            { Authorization: `Bearer ${saToken}` },
            { name: 'IVF Consent', description: 'Standard form', isActive: true, sortOrder: 1 }
        );
        assert.strictEqual(createdCat.status, 201, `Expected 201 from consent.routes.js, got ${createdCat.status}: ${JSON.stringify(createdCat.body)}`);
        assert.strictEqual(createdCat.body.success, true);

        // 4. Signed callback auth checks over full Express app
        const validGwJwt = await new jose.SignJWT({ sub: 'abdm-gw' })
            .setProtectedHeader({ alg: 'RS256' })
            .setExpirationTime('5m')
            .sign(privKeyObj);
        const nowIso = new Date().toISOString();

        // 4a. Valid JWT + omitted X-CM-ID on eligible route -> 202
        const okOmitted = await requestJson(
            baseUrl,
            'POST',
            '/api/v3/health-information/cm/on-request',
            {
                Authorization: `Bearer ${validGwJwt}`,
                'REQUEST-ID': crypto.randomUUID(),
                TIMESTAMP: nowIso,
                'X-HIU-ID': 'IN0810041464',
            },
            { hiRequest: { transactionId: 'tx-cm-1' }, response: { requestId: crypto.randomUUID() } }
        );
        assert.strictEqual(okOmitted.status, 202);

        // 4b. Empty or incorrect X-CM-ID even with valid JWT -> 401
        const emptyCmRes = await requestJson(
            baseUrl,
            'POST',
            '/hip/v3/link/on-carecontext',
            {
                Authorization: `Bearer ${validGwJwt}`,
                'X-CM-ID': '',
                'REQUEST-ID': crypto.randomUUID(),
                TIMESTAMP: nowIso,
                'X-HIP-ID': 'IN0810041464',
            },
            { response: { requestId: crypto.randomUUID() } }
        );
        assert.strictEqual(emptyCmRes.status, 401);

        const wrongCmRes = await requestJson(
            baseUrl,
            'POST',
            '/v3/hip/link/context/on-notify',
            {
                Authorization: `Bearer ${validGwJwt}`,
                'X-CM-ID': 'wrong-cm',
                'REQUEST-ID': crypto.randomUUID(),
                TIMESTAMP: nowIso,
                'X-HIP-ID': 'IN0810041464',
            },
            { response: { requestId: crypto.randomUUID() } }
        );
        assert.strictEqual(wrongCmRes.status, 401);

        // 4c. Missing or invalid JWT rejected -> 401
        const badJwtRes = await requestJson(
            baseUrl,
            'POST',
            '/hip/v3/link/on-carecontext',
            {
                Authorization: 'Bearer forged.jwt.value',
                'REQUEST-ID': crypto.randomUUID(),
                TIMESTAMP: nowIso,
                'X-HIP-ID': 'IN0810041464',
            },
            { response: { requestId: crypto.randomUUID() } }
        );
        assert.strictEqual(badJwtRes.status, 401);

        // 4d. HIE-CM v3 async callback missing TIMESTAMP & REQUEST-ID fallback + 400 logging checks
        const origConsoleWarn = console.warn;
        const warnLogs = [];
        const createdInboxDocs = [];
        console.warn = (...args) => warnLogs.push(args.map((a) => String(a)).join(' '));
        AbdmInbox.create = async (doc) => {
            createdInboxDocs.push(doc);
            return { _id: new mongoose.Types.ObjectId(), ...doc };
        };
        try {
            // Valid JWT + omitted TIMESTAMP + omitted X-CM-ID on /api/v3/patients/sms/on-notify -> 202
            const smsCorrId = crypto.randomUUID();
            const smsNoTsRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/patients/sms/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-HIP-ID': 'IN0810041464',
                },
                { response: { requestId: smsCorrId } }
            );
            assert.strictEqual(smsNoTsRes.status, 202, `Expected 202 for sms/on-notify without TIMESTAMP, got ${smsNoTsRes.status}: ${JSON.stringify(smsNoTsRes.body)}`);

            // Valid JWT + omitted TIMESTAMP + X-CM-ID present + X-REQUEST-ID fallback on /api/v3/links/context/on-notify -> 202
            const linkXReqId = crypto.randomUUID();
            const linkNotifyNoTsRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/links/context/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-CM-ID': 'sbx',
                    'X-REQUEST-ID': linkXReqId,
                    'X-HIP-ID': 'IN0810041464',
                },
                { status: 'OK' }
            );
            assert.strictEqual(linkNotifyNoTsRes.status, 202, `Expected 202 for links/context/on-notify with X-REQUEST-ID, got ${linkNotifyNoTsRes.status}: ${JSON.stringify(linkNotifyNoTsRes.body)}`);

            // Fallbacks: body.resp.requestId, body.hiRequest.transactionId, body.transactionId
            const respReqId = crypto.randomUUID();
            const respFallbackRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/links/context/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-HIP-ID': 'IN0810041464',
                },
                { resp: { requestId: respReqId } }
            );
            assert.strictEqual(respFallbackRes.status, 202);

            const hiReqTxRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/health-information/cm/on-request',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-HIU-ID': 'IN0810041464',
                },
                { hiRequest: { transactionId: 'tx-hi-req-fallback' } }
            );
            assert.strictEqual(hiReqTxRes.status, 202);

            const topTxRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/links/context/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-HIP-ID': 'IN0810041464',
                },
                { transactionId: 'tx-top-fallback' }
            );
            assert.strictEqual(topTxRes.status, 202);

            assert.deepStrictEqual(
                createdInboxDocs.slice(-5).map((d) => d.requestId),
                [smsCorrId, linkXReqId, respReqId, 'tx-hi-req-fallback', 'tx-top-fallback']
            );

            // Missing all correlation IDs -> 400 and logged via deny()
            const missingReqIdRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/links/context/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'X-CM-ID': 'sbx',
                    'X-HIP-ID': 'IN0810041464',
                },
                { status: 'OK' }
            );
            assert.strictEqual(missingReqIdRes.status, 400);
            assert.ok(
                warnLogs.some((l) => l.includes('status=400') && l.includes('REQUEST-ID header is required')),
                'Expected console.warn log for 400 REQUEST-ID rejection'
            );

            // Valid timestamp within 6h window (5h30m IST offset) -> 202
            const fiveHalfHoursAheadIso = new Date(Date.now() + 330 * 60 * 1000).toISOString();
            const withinDriftRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/patients/sms/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: fiveHalfHoursAheadIso,
                    'X-HIP-ID': 'IN0810041464',
                },
                { response: { requestId: crypto.randomUUID() } }
            );
            assert.strictEqual(withinDriftRes.status, 202);

            // Stale timestamp outside 6h window (7h old) -> 400 + logged
            const sevenHoursAgoIso = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
            const staleTsRes = await requestJson(
                baseUrl,
                'POST',
                '/api/v3/patients/sms/on-notify',
                {
                    Authorization: `Bearer ${validGwJwt}`,
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: sevenHoursAgoIso,
                    'X-HIP-ID': 'IN0810041464',
                },
                { response: { requestId: crypto.randomUUID() } }
            );
            assert.strictEqual(staleTsRes.status, 400);
            assert.ok(
                warnLogs.some((l) => l.includes('status=400') && l.includes('Callback timestamp outside allowed window')),
                'Expected console.warn log for 400 stale timestamp rejection'
            );

            // Non-exempt unsigned callback (jwtVerified=false, allowOmittedCmHeader=false) without TIMESTAMP -> still 400
            abdmConfig.callbackPublicKey = '';
            abdmConfig.allowUnsignedCallbacks = true;
            const nonExemptNoTsRes = await requestJson(
                baseUrl,
                'POST',
                '/v3/consent/hip/notify',
                {
                    'X-CM-ID': 'sbx',
                    'REQUEST-ID': crypto.randomUUID(),
                },
                { notification: {} }
            );
            assert.strictEqual(nonExemptNoTsRes.status, 400);
            assert.strictEqual(nonExemptNoTsRes.body.error.message, 'Missing mandatory callback timestamp');
        } finally {
            console.warn = origConsoleWarn;
            abdmConfig.callbackPublicKey = publicKey;
            abdmConfig.allowUnsignedCallbacks = false;
            AbdmInbox.create = origInboxCreate;
        }

        // 5. Downstream inbox dispatch verification for cm/on-request, link/on-carecontext, link/context/on-notify
        assert.strictEqual(m3Config.callbackSuffixPatterns.onHealthInfoHiuRequest.test('/api/v3/health-information/cm/on-request'), true);

        const dispatchedCalls = [];
        const mockInboxDoc = (docPath, extra = {}) => ({
            _id: new mongoose.Types.ObjectId(),
            requestId: crypto.randomUUID(),
            path: docPath,
            hipId: extra.hipId || null,
            hiuId: extra.hiuId || null,
            payload: extra.payload || {},
            status: 'PROCESSING',
            attempts: 1,
        });

        AbdmInbox.updateOne = async (filter, update) => {
            dispatchedCalls.push({ type: 'inboxUpdate', id: String(filter._id), set: update.$set });
            return { modifiedCount: 1 };
        };
        Hospital.findOne = () => makeChain({ _id: hospId, abdm: { hipId: 'IN0810041464' } });

        // Restore real processInbox temporarily while stubbing downstream services
        inboxProc.processInbox = origProcessInbox;
        m3Callbacks.onHealthInfoHiuRequest = async (arg) => {
            dispatchedCalls.push({ type: 'onHealthInfoHiuRequest', hiuId: arg.hiuId });
            return { result: 'ACKNOWLEDGED', hospitalId: hospId };
        };
        hipLinking.handleOnCareContextLinked = async (arg) => {
            dispatchedCalls.push({ type: 'onCareContextLinked', hipId: arg.hipId });
            return { updated: 1 };
        };
        hipLinking.handleOnContextNotify = async (arg) => {
            dispatchedCalls.push({ type: 'onContextNotify', hipId: arg.hipId });
            return { notified: 1 };
        };

        const cmDoc = mockInboxDoc('/api/v3/health-information/cm/on-request', {
            hiuId: 'IN0810041464',
            payload: { response: { requestId: crypto.randomUUID() }, hiRequest: { transactionId: 'tx-cm-9' } },
        });
        AbdmInbox.findOneAndUpdate = async () => cmDoc;
        await inboxProc.processInbox(cmDoc._id);

        const linkedDoc = mockInboxDoc('/hip/v3/link/on-carecontext', {
            hipId: 'IN0810041464',
            payload: { response: { requestId: crypto.randomUUID() } },
        });
        AbdmInbox.findOneAndUpdate = async () => linkedDoc;
        await inboxProc.processInbox(linkedDoc._id);

        const notifyDoc = mockInboxDoc('/v3/hip/link/context/on-notify', {
            hipId: 'IN0810041464',
            payload: { response: { requestId: crypto.randomUUID() } },
        });
        AbdmInbox.findOneAndUpdate = async () => notifyDoc;
        await inboxProc.processInbox(notifyDoc._id);

        assert.ok(dispatchedCalls.some((c) => c.type === 'onHealthInfoHiuRequest'), 'cm/on-request must reach onHealthInfoHiuRequest');
        assert.ok(dispatchedCalls.some((c) => c.type === 'onCareContextLinked'), 'link/on-carecontext must reach handleOnCareContextLinked');
        assert.ok(dispatchedCalls.some((c) => c.type === 'onContextNotify'), 'link/context/on-notify must reach handleOnContextNotify');
        const statuses = dispatchedCalls.filter((c) => c.type === 'inboxUpdate').map((c) => c.set.status);
        assert.deepStrictEqual(statuses, ['PROCESSED', 'PROCESSED', 'PROCESSED']);

        // Also check short user-initiated-linking dispatcher routes
        assert.strictEqual(hipDispatcher.matchM2HipCallbackRoute('/user-initiated-linking/v3/discover')?.name, 'discover');
        assert.strictEqual(hipDispatcher.matchM2HipCallbackRoute('/user-initiated-linking/v3/init')?.name, 'linkInit');
        assert.strictEqual(hipDispatcher.matchM2HipCallbackRoute('/user-initiated-linking/v3/confirm')?.name, 'linkConfirm');

        console.log('ALL ABDM CALLBACK ROUTE ISOLATION & DISPATCH REGRESSION ASSERTIONS PASSED');
    } finally {
        Object.assign(abdmConfig, savedAbdmCfg);
        User.findById = origUserFindById;
        ConsentCategory.findOne = origCategoryFindOne;
        ConsentCategory.create = origCategoryCreate;
        AbdmInbox.create = origInboxCreate;
        AbdmInbox.findOneAndUpdate = origInboxFindOneAndUpdate;
        AbdmInbox.updateOne = origInboxUpdateOne;
        Hospital.findOne = origHospitalFindOne;
        inboxProc.processInbox = origProcessInbox;
        m3Callbacks.onHealthInfoHiuRequest = origOnHealthInfoHiuRequest;
        hipLinking.handleOnCareContextLinked = origHandleOnCareContextLinked;
        hipLinking.handleOnContextNotify = origHandleOnContextNotify;
        await new Promise((resolve) => server.close(resolve));
    }
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
