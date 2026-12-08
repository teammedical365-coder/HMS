'use strict';
/**
 * test_abdm_outbound_guard.js
 *
 * Isolated Automated Test Suite for the Local ABDM Outbound Safety Guard.
 * Verifies:
 *   1. Local test mode (NODE_ENV=test or hms_abdm_test DB) blocks every external ABDM HTTP
 *      request by default when ABDM_BLOCK_OUTBOUND is unset.
 *   2. Production/Staging (NODE_ENV=production/staging or ABDM_ENV=production when not in test)
 *      remains completely unchanged (unblocked by default).
 *   3. Configurable flag overrides: ABDM_BLOCK_OUTBOUND=false allows (tested via mocked adapter),
 *      ABDM_BLOCK_OUTBOUND=true enables in development, ABDM_BLOCK_OUTBOUND=all blocks even loopback.
 *   4. ZERO external HTTP requests leave the process across ALL AbdmClient methods, JWKS callback
 *      fetching, and Bridge probes/registrations (verified via http.request, https.request, and
 *      axios adapter spies).
 *   5. Blocked calls NEVER silently mock a successful Sandbox response and ALWAYS surface
 *      LOCAL_ABDM_OUTBOUND_BLOCKED (HTTP 503) cleanly across services & Express routes.
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const assert = require('assert');
const http = require('http');
const https = require('https');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const axios = require('axios');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const abdmConfig = require('../src/modules/abdm/abdm.config');
const abdmClient = require('../src/modules/abdm/abdm.client');
const { AbdmOutboundBlockedError } = abdmClient;
const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
const abdmBridgeService = require('../src/modules/abdm/abdm.bridge.service');
const { bridgeRouter } = require('../src/modules/abdm/abdm.bridge.routes');
const abhaRouter = require('../src/modules/abdm/abha.routes');
const abhaService = require('../src/modules/abdm/abha.service');
const { JWT_SECRET } = require('../src/config/jwt');

const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const TokenBlacklist = require('../src/models/tokenBlacklist.model');
const Session = require('../src/models/session.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmTxn = require('../src/models/abdmTxn.model');
const AbdmOtpQuota = require('../src/models/abdmOtpQuota.model');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  PASS [Outbound-Guard] ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`  FAIL [Outbound-Guard] ${name}\n       ${err.stack || err.message}`);
        failed += 1;
    }
}

function withExternalTransportTrap(fn) {
    const origHttpRequest = http.request;
    const origHttpGet = http.get;
    const origHttpsRequest = https.request;
    const origHttpsGet = https.get;
    const origAxiosAdapter = axios.defaults.adapter;

    const captured = {
        externalHttpRequests: [],
        externalAxiosCalls: [],
        loopbackCalls: [],
    };

    const isLoopbackTarget = (host) => {
        const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').split(':')[0];
        return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
    };

    const extractHost = (arg) => {
        if (!arg) return '';
        if (typeof arg === 'string' || arg instanceof URL) {
            try { return new URL(String(arg)).hostname; } catch (_) { return String(arg); }
        }
        return arg.hostname || arg.host || '';
    };

    http.request = function wrappedHttpRequest(...args) {
        const host = extractHost(args[0]);
        if (isLoopbackTarget(host)) {
            captured.loopbackCalls.push({ proto: 'http', host });
            return origHttpRequest.apply(this, args);
        }
        captured.externalHttpRequests.push({ proto: 'http', host });
        throw new Error(`TEST_ABORTED_EXTERNAL_HTTP: http.request attempted to ${host}`);
    };
    http.get = function wrappedHttpGet(...args) {
        const req = http.request.apply(this, args);
        req.end();
        return req;
    };
    https.request = function wrappedHttpsRequest(...args) {
        const host = extractHost(args[0]);
        captured.externalHttpRequests.push({ proto: 'https', host });
        throw new Error(`TEST_ABORTED_EXTERNAL_HTTPS: https.request attempted to ${host}`);
    };
    https.get = function wrappedHttpsGet(...args) {
        const req = https.request.apply(this, args);
        req.end();
        return req;
    };

    axios.defaults.adapter = async (cfg) => {
        const urlStr = String((cfg && cfg.url) || '');
        let host = '';
        try { host = new URL(urlStr).hostname; } catch (_) { host = urlStr; }
        if (isLoopbackTarget(host)) {
            captured.loopbackCalls.push({ proto: 'axios', host, url: urlStr });
            if (typeof origAxiosAdapter === 'function') {
                return origAxiosAdapter(cfg);
            }
            const adapterMod = axios.getAdapter(['http', 'xhr', 'fetch']);
            return adapterMod(cfg);
        }
        captured.externalAxiosCalls.push({ method: cfg && cfg.method, url: urlStr });
        throw new Error(`TEST_ABORTED_EXTERNAL_AXIOS: axios attempted ${cfg && cfg.method} ${urlStr}`);
    };

    return Promise.resolve()
        .then(() => fn(captured))
        .finally(() => {
            http.request = origHttpRequest;
            http.get = origHttpGet;
            https.request = origHttpsRequest;
            https.get = origHttpsGet;
            axios.defaults.adapter = origAxiosAdapter;
        });
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM OUTBOUND SAFETY GUARD VERIFICATION');
    console.log('================================================================\n');

    await runTest('Config defaults: blocks external ABDM hosts in local test mode while leaving production unchanged', () => {
        const saved = {
            NODE_ENV: process.env.NODE_ENV,
            ABDM_ENV: process.env.ABDM_ENV,
            MONGODB_URL: process.env.MONGODB_URL,
            ABDM_BLOCK_OUTBOUND: process.env.ABDM_BLOCK_OUTBOUND,
        };

        try {
            // 1. Default local test mode (NODE_ENV=test, flag unset)
            process.env.NODE_ENV = 'test';
            process.env.ABDM_ENV = 'sandbox';
            delete process.env.MONGODB_URL;
            delete process.env.ABDM_BLOCK_OUTBOUND;

            const testState = abdmConfig.getOutboundGuardStatus();
            assert.strictEqual(testState.blocked, true);
            assert.strictEqual(testState.isLocalTestMode, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://abhasbx.abdm.gov.in/abha/api/v3/profile/login/request/otp').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://phrsbx.abdm.gov.in/share-profile').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://apis.abdm.gov.in/api/hiecm/gateway/v3/sessions').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://abha.abdm.gov.in/api/abha/v3/enrollment/request/otp').blocked, true);
            // Relative or invalid URLs fail closed
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('/v3/profile/login/request/otp').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('').blocked, true);
            // Evil host prefixes that mimic localhost fail closed
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://localhost.attacker.example/test').blocked, true);
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://127.0.0.1.nip.io/test').blocked, true);
            // True loopback allowed unless ABDM_BLOCK_OUTBOUND=all
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('http://127.0.0.1:4099/gateway/v3/sessions').blocked, false);

            // 2. Local isolated test DB even if NODE_ENV=development
            process.env.NODE_ENV = 'development';
            process.env.MONGODB_URL = 'mongodb://127.0.0.1:27018/hms_abdm_test';
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://dev.abdm.gov.in/api/hiecm').blocked, true);

            // 3. Explicit opt-out override ABDM_BLOCK_OUTBOUND=false
            process.env.NODE_ENV = 'test';
            process.env.ABDM_BLOCK_OUTBOUND = 'false';
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions').blocked, false);

            // 4. Explicit opt-in in normal development mode
            process.env.NODE_ENV = 'development';
            process.env.MONGODB_URL = 'mongodb://127.0.0.1:27017/hms';
            delete process.env.ABDM_BLOCK_OUTBOUND;
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://dev.abdm.gov.in/api/hiecm').blocked, false);
            process.env.ABDM_BLOCK_OUTBOUND = 'true';
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('https://dev.abdm.gov.in/api/hiecm').blocked, true);

            // 5. Strict 'all' blocks even loopback
            process.env.ABDM_BLOCK_OUTBOUND = 'all';
            assert.strictEqual(abdmConfig.shouldBlockOutboundUrl('http://127.0.0.1:4099/test').blocked, true);

            // 6. Fresh subprocess verification of production behavior remaining completely unchanged
            const prodOut = execFileSync(
                process.execPath,
                [
                    '-e',
                    "const cfg = require('./src/modules/abdm/abdm.config'); console.log(JSON.stringify({ guard: cfg.getOutboundGuardStatus(), gw: cfg.shouldBlockOutboundUrl('https://apis.abdm.gov.in/api/hiecm/gateway/v3/sessions').blocked, abha: cfg.shouldBlockOutboundUrl('https://abha.abdm.gov.in/api/abha/v3/enrollment/request/otp').blocked }));",
                ],
                {
                    cwd: path.resolve(__dirname, '..'),
                    env: {
                        ...process.env,
                        NODE_ENV: 'production',
                        ABDM_ENV: 'production',
                        MONGODB_URL: 'mongodb+srv://cluster.example/hms',
                        ABDM_BLOCK_OUTBOUND: '',
                    },
                    encoding: 'utf8',
                }
            );
            const prodParsed = JSON.parse(prodOut.trim());
            assert.strictEqual(prodParsed.guard.blocked, false);
            assert.strictEqual(prodParsed.guard.isLocalTestMode, false);
            assert.strictEqual(prodParsed.gw, false);
            assert.strictEqual(prodParsed.abha, false);
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    await runTest('All 36 AbdmClient methods throw LOCAL_ABDM_OUTBOUND_BLOCKED with zero external HTTP/axios calls (even with cached token/cert)', async () => {
        const saved = {
            NODE_ENV: process.env.NODE_ENV,
            ABDM_BLOCK_OUTBOUND: process.env.ABDM_BLOCK_OUTBOUND,
            clientId: abdmConfig.clientId,
            clientSecret: abdmConfig.clientSecret,
            gatewayBase: abdmConfig.gatewayBase,
            legacyGatewayBase: abdmConfig.legacyGatewayBase,
            abhaBase: abdmConfig.abhaBase,
            servicesUrl: abdmConfig.servicesUrl,
            token: abdmClient.token,
            tokenExpiry: abdmClient.tokenExpiry,
            cert: abdmClient.cert,
            certAlgorithm: abdmClient.certAlgorithm,
            certOaepHash: abdmClient.certOaepHash,
            certExpiry: abdmClient.certExpiry,
        };

        try {
            process.env.NODE_ENV = 'test';
            delete process.env.ABDM_BLOCK_OUTBOUND;
            abdmConfig.clientId = 'SBXID_TEST';
            abdmConfig.clientSecret = 'secret-test';
            abdmConfig.gatewayBase = 'https://dev.abdm.gov.in/api/hiecm';
            abdmConfig.legacyGatewayBase = 'https://dev.abdm.gov.in/gateway';
            abdmConfig.abhaBase = 'https://abhasbx.abdm.gov.in/abha/api';
            abdmConfig.servicesUrl = 'https://dev.abdm.gov.in/devservice/v1/bridges/addUpdateServices';

            // Deliberately seed stale cached token + cert to prove the guard blocks before using cache or transport
            abdmClient.token = 'stale-cached-jwt';
            abdmClient.tokenExpiry = Date.now() + 600000;
            abdmClient.cert = '-----BEGIN PUBLIC KEY-----\nSTALE\n-----END PUBLIC KEY-----';
            abdmClient.certAlgorithm = 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding';
            abdmClient.certOaepHash = 'sha1';
            abdmClient.certExpiry = Date.now() + 600000;

            await withExternalTransportTrap(async (captured) => {
                const calls = [
                    () => abdmClient.getGatewayToken(),
                    () => abdmClient.call('get', 'https://abhasbx.abdm.gov.in/abha/api/v3/profile/public/certificate'),
                    () => abdmClient.getAbhaPublicKeyMaterial(),
                    () => abdmClient.getAbhaPublicKeyPem(),
                    () => abdmClient.rsaEncrypt('999988887777'),
                    () => abdmClient.requestEnrolOtp({ aadhaar: '999988887777' }),
                    () => abdmClient.enrolByAadhaar({ txnId: 't1', otp: '123456', mobile: '9876543210' }),
                    () => abdmClient.requestEnrolMobileOtp({ txnId: 't1', mobile: '9876543210' }),
                    () => abdmClient.verifyEnrolMobileOtp({ txnId: 't1', otp: '123456' }),
                    () => abdmClient.requestEnrolEmailOtp({ txnId: 't1', email: 'a@example.com' }),
                    () => abdmClient.verifyEnrolEmailOtp({ txnId: 't1', otp: '123456' }),
                    () => abdmClient.getEnrolAddressSuggestions({ txnId: 't1' }),
                    () => abdmClient.createAbhaAddress({ txnId: 't1', abhaAddress: 'testuser@sbx' }),
                    () => abdmClient.requestLoginOtp({ loginHint: 'aadhaar', loginId: '999988887777', otpSystem: 'aadhaar', scope: ['abha-login', 'aadhaar-verify'] }),
                    () => abdmClient.verifyLogin({ txnId: 't1', otp: '123456', scope: ['abha-login', 'aadhaar-verify'] }),
                    () => abdmClient.searchAbhaByMobile({ mobile: '9876543210' }),
                    () => abdmClient.getProfileAccount({ xToken: 'x-tok' }),
                    () => abdmClient.getQrCode({ xToken: 'x-tok' }),
                    () => abdmClient.getAbhaCard({ xToken: 'x-tok' }),
                    () => abdmClient.downloadAbhaCard({ xToken: 'x-tok' }),
                    () => abdmClient.refreshProfileToken({ rToken: 'r-tok' }),
                    () => abdmClient.requestUpdateMobileOtp({ xToken: 'x-tok', mobile: '9876543210' }),
                    () => abdmClient.verifyUpdateMobileOtp({ xToken: 'x-tok', txnId: 't1', otp: '123456' }),
                    () => abdmClient.searchPhrAbhaAddress({ abhaAddress: 'testuser@sbx' }),
                    () => abdmClient.requestPhrLoginOtp({ abhaAddress: 'testuser@sbx', otpSystem: 'abdm', scope: ['abha-address-login', 'mobile-verify'] }),
                    () => abdmClient.verifyPhrLogin({ txnId: 't1', otp: '123456', scope: ['abha-address-login', 'mobile-verify'] }),
                    () => abdmClient.getPhrProfile({ xToken: 'x-tok' }),
                    () => abdmClient.getPhrCard({ xToken: 'x-tok' }),
                    () => abdmClient.getPhrQrCode({ xToken: 'x-tok' }),
                    () => abdmClient.sendPatientOnShare({ hipId: 'HIP-1', body: { ok: true } }),
                    () => abdmClient.patchBridgeUrl('https://api.medical365.in'),
                    () => abdmClient.getBridgeServices(),
                    () => abdmClient.addUpdateServices([{ id: 'HIP-1', name: 'Test Hospital' }]),
                    () => abdmClient.generateLinkToken({ hipId: 'HIP-1', abhaNumber: 12345678901234, abhaAddress: 'u@sbx', name: 'A', gender: 'M', yearOfBirth: 1990 }),
                    () => abdmClient.linkCareContext({ hipId: 'HIP-1', linkToken: 'ltok', body: { ok: true } }),
                    () => abdmClient.reply('/v3/consent/hip/on-notify', { status: 'OK' }, { hipId: 'HIP-1' }),
                ];

                assert.strictEqual(calls.length, 36);
                for (const invoke of calls) {
                    await assert.rejects(
                        invoke,
                        (err) => err instanceof AbdmOutboundBlockedError
                            && err.status === 503
                            && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                            && err.abdmCode === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                            && err.isOutboundBlocked === true
                    );
                }

                assert.strictEqual(captured.externalHttpRequests.length, 0, 'Zero raw http/https external requests permitted');
                assert.strictEqual(captured.externalAxiosCalls.length, 0, 'Zero external axios calls permitted');
            });
        } finally {
            process.env.NODE_ENV = saved.NODE_ENV;
            if (saved.ABDM_BLOCK_OUTBOUND === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
            else process.env.ABDM_BLOCK_OUTBOUND = saved.ABDM_BLOCK_OUTBOUND;
            abdmConfig.clientId = saved.clientId;
            abdmConfig.clientSecret = saved.clientSecret;
            abdmConfig.gatewayBase = saved.gatewayBase;
            abdmConfig.legacyGatewayBase = saved.legacyGatewayBase;
            abdmConfig.abhaBase = saved.abhaBase;
            abdmConfig.servicesUrl = saved.servicesUrl;
            abdmClient.token = saved.token;
            abdmClient.tokenExpiry = saved.tokenExpiry;
            abdmClient.cert = saved.cert;
            abdmClient.certAlgorithm = saved.certAlgorithm;
            abdmClient.certOaepHash = saved.certOaepHash;
            abdmClient.certExpiry = saved.certExpiry;
        }
    });

    await runTest('Service & Express routes propagate LOCAL_ABDM_OUTBOUND_BLOCKED cleanly (never mock success or ABHA not-found) and roll back OTP quota', async () => {
        const origHospFindOne = Hospital.findOne;
        const origHospFindById = Hospital.findById;
        const origUserFindOne = User.findOne;
        const origUserFindById = User.findById;
        const origUserUpdateOne = User.updateOne;
        const origRoleFindById = Role.findById;
        const origRoleFindOne = Role.findOne;
        const origBlacklistExists = TokenBlacklist.exists;
        const origSessionFindOne = Session.findOne;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnCreate = AbdmTxn.create;
        const origQuotaUpdate = AbdmOtpQuota.findOneAndUpdate;
        const origConsentDb = Object.getOwnPropertyDescriptor(AbdmConsentAgreement, 'db');
        const origClientId = abdmConfig.clientId;
        const origClientSecret = abdmConfig.clientSecret;
        const origGatewayBase = abdmConfig.gatewayBase;
        const origAbhaBase = abdmConfig.abhaBase;
        const origJwksUrl = abdmConfig.jwksUrl;
        const origBridgeUrl = abdmConfig.bridgeUrl;
        const origNodeEnv = process.env.NODE_ENV;
        const origGuardFlag = process.env.ABDM_BLOCK_OUTBOUND;

        const hospId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();
        const staffId = new mongoose.Types.ObjectId();
        const adminId = new mongoose.Types.ObjectId();

        let txnCreateCalls = 0;

        try {
            process.env.NODE_ENV = 'test';
            delete process.env.ABDM_BLOCK_OUTBOUND;
            abdmConfig.clientId = 'SBXID_TEST';
            abdmConfig.clientSecret = 'secret-test';
            abdmConfig.gatewayBase = 'https://dev.abdm.gov.in/api/hiecm';
            abdmConfig.abhaBase = 'https://abhasbx.abdm.gov.in/abha/api';
            abdmConfig.jwksUrl = 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs';
            abdmConfig.bridgeUrl = 'https://api.medical365.in';

            const staffDoc = { _id: staffId, name: 'Receptionist Test', hospitalId: hospId, role: 'receptionist', isActive: true, tokenVersion: 0 };
            const adminDoc = { _id: adminId, name: 'Super Admin', role: 'superadmin', isActive: true, tokenVersion: 0 };
            const patDoc = { _id: patId, hospitalId: hospId, name: 'Test Patient', role: 'patient', abdm: {} };

            const recRoleId = new mongoose.Types.ObjectId();
            const recRoleDoc = { _id: recRoleId, name: 'receptionist', hospitalId: hospId, permissions: ['visit_intake'] };
            Object.defineProperty(AbdmConsentAgreement, 'db', { configurable: true, get: () => ({ readyState: 0 }) });
            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = async () => ({ modifiedCount: 0 });
            Role.findById = (id) => ({
                select: () => ({ lean: async () => (String(id) === String(recRoleId) ? recRoleDoc : null) }),
                lean: async () => (String(id) === String(recRoleId) ? recRoleDoc : null),
            });
            Role.findOne = () => ({ select: () => ({ lean: async () => recRoleDoc }), lean: async () => recRoleDoc });

            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', isActive: true }) }),
            });
            Hospital.findById = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', isActive: true }) }),
            });

            User.findById = (id) => {
                let rec = null;
                if (String(id) === String(staffId)) rec = staffDoc;
                else if (String(id) === String(adminId)) rec = adminDoc;
                else if (String(id) === String(patId)) rec = patDoc;
                return {
                    select: () => ({ lean: async () => rec }),
                    lean: async () => rec,
                };
            };
            User.findOne = (q) => {
                let doc = null;
                if (q && q._id && String(q._id) === String(staffId)) doc = staffDoc;
                else if (q && q._id && String(q._id) === String(adminId)) doc = adminDoc;
                else if (q && q._id && String(q._id) === String(patId)) doc = patDoc;
                const p = Promise.resolve(doc);
                p.select = () => ({ populate: () => Promise.resolve(doc), lean: async () => doc });
                return p;
            };
            AbdmTxn.findOne = () => ({
                sort: () => ({ lean: async () => null }),
                select: () => ({ lean: async () => null }),
            });
            AbdmTxn.create = async () => {
                txnCreateCalls += 1;
                throw new Error('AbdmTxn.create must never be called when outbound is blocked');
            };
            AbdmOtpQuota.findOneAndUpdate = () => ({ lean: async () => ({ windowStartedAt: new Date(), resendCount: 0 }) });

            abhaService.clearInMemoryOtpQuota();

            await withExternalTransportTrap(async (captured) => {
                // 1. Service direct calls must fail with 503 LOCAL_ABDM_OUTBOUND_BLOCKED
                // Including LOGIN_AADHAAR (notFoundFallback=true must NOT mask blocked error as accountExists:false)
                await assert.rejects(
                    () => abhaService.startAadhaarLogin(hospId, patId, staffId, { aadhaarNumber: '999988887777' }),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );
                await assert.rejects(
                    () => abhaService.startCreate(hospId, patId, staffId, { aadhaarNumber: '999988887777' }),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );
                await assert.rejects(
                    () => abhaService.initiatePreRegAbha(hospId, staffId, {
                        sessionId: 'sess-guard-prereg-1',
                        mode: 'aadhaar_login',
                        aadhaarNumber: '999988887777',
                    }),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );
                await assert.rejects(
                    () => abhaService.searchMobileAccounts(hospId, null, { mobile: '9876543210' }),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );

                // Memory OTP quota slot was rolled back so retrying after guard is turned off isn't falsely rate-limited
                assert.strictEqual(abhaService._memoryOtpQuota.size, 0);
                assert.strictEqual(txnCreateCalls, 0);

                // 2. Callback JWKS verification must block external JWKS fetch BEFORE hitting dev.abdm.gov.in
                await assert.rejects(
                    () => abdmCallbacks.verifySignature('header.payload.sig'),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );

                // 3. Bridge probe & registration must block outbound calls
                await assert.rejects(
                    () => abdmBridgeService.probeBridge('https://api.medical365.in'),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );
                await assert.rejects(
                    () => abdmBridgeService.registerBridgeUrl({ userId: adminId, skipProbe: true }),
                    (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
                );

                // 4. Full Express HTTP endpoints return 503 + code LOCAL_ABDM_OUTBOUND_BLOCKED
                const app = express();
                app.use(express.json());
                app.use('/api/abdm/abha', abhaRouter);
                app.use('/api/abdm/bridge', bridgeRouter);
                app.post('/v3/consent/hip/notify', abdmCallbacks.verifyAbdmCallback, abdmCallbacks.abdmCallbackHandler);

                const srv = await new Promise((resolve) => {
                    const s = app.listen(0, '127.0.0.1', () => resolve(s));
                });
                const baseUrl = `http://127.0.0.1:${srv.address().port}`;
                try {
                    const staffToken = jwt.sign({ userId: String(staffId), hospitalId: String(hospId), role: 'receptionist', tv: 0 }, JWT_SECRET, { expiresIn: '1h' });
                    const adminToken = jwt.sign({ userId: String(adminId), role: 'superadmin', tv: 0 }, JWT_SECRET, { expiresIn: '1h' });

                    const loginStartRes = await axios.post(
                        `${baseUrl}/api/abdm/abha/aadhaar-login/start`,
                        { patientId: String(patId), aadhaarNumber: '999988887777' },
                        { headers: { Authorization: `Bearer ${staffToken}` }, validateStatus: () => true }
                    );
                    assert.strictEqual(loginStartRes.status, 503);
                    assert.strictEqual(loginStartRes.data.success, false);
                    assert.strictEqual(loginStartRes.data.code, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                    assert.strictEqual(loginStartRes.data.abdmCode, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                    assert.strictEqual(loginStartRes.data.errorCategory, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                    assert(String(loginStartRes.data.message || '').includes('LOCAL_ABDM_OUTBOUND_BLOCKED'));

                    const bridgeProbeRes = await axios.get(
                        `${baseUrl}/api/abdm/bridge/probe`,
                        { headers: { Authorization: `Bearer ${adminToken}` }, validateStatus: () => true }
                    );
                    assert.strictEqual(bridgeProbeRes.status, 503);
                    assert.strictEqual(bridgeProbeRes.data.success, false);
                    assert.strictEqual(bridgeProbeRes.data.code, 'LOCAL_ABDM_OUTBOUND_BLOCKED');

                    const cbRes = await axios.post(
                        `${baseUrl}/v3/consent/hip/notify`,
                        { timestamp: new Date().toISOString() },
                        {
                            headers: {
                                'X-CM-ID': abdmConfig.xCmId,
                                Authorization: 'Bearer fake.jwt.token',
                                TIMESTAMP: new Date().toISOString(),
                            },
                            validateStatus: () => true,
                        }
                    );
                    assert.strictEqual(cbRes.status, 503);
                    assert.strictEqual(cbRes.data.error.errorCategory, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                    assert.strictEqual(cbRes.data.error.errorCode, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
                } finally {
                    await new Promise((resolve) => srv.close(resolve));
                }

                assert.strictEqual(captured.externalHttpRequests.length, 0);
                assert.strictEqual(captured.externalAxiosCalls.length, 0);
            });
        } finally {
            process.env.NODE_ENV = origNodeEnv;
            if (origGuardFlag === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
            else process.env.ABDM_BLOCK_OUTBOUND = origGuardFlag;
            abdmConfig.clientId = origClientId;
            abdmConfig.clientSecret = origClientSecret;
            abdmConfig.gatewayBase = origGatewayBase;
            abdmConfig.abhaBase = origAbhaBase;
            abdmConfig.jwksUrl = origJwksUrl;
            abdmConfig.bridgeUrl = origBridgeUrl;
            Hospital.findOne = origHospFindOne;
            Hospital.findById = origHospFindById;
            User.findOne = origUserFindOne;
            User.findById = origUserFindById;
            User.updateOne = origUserUpdateOne;
            Role.findById = origRoleFindById;
            Role.findOne = origRoleFindOne;
            TokenBlacklist.exists = origBlacklistExists;
            Session.findOne = origSessionFindOne;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.create = origTxnCreate;
            AbdmOtpQuota.findOneAndUpdate = origQuotaUpdate;
            if (origConsentDb) Object.defineProperty(AbdmConsentAgreement, 'db', origConsentDb);
            else delete AbdmConsentAgreement.db;
        }
    });

    await runTest('Strict mode (ABDM_BLOCK_OUTBOUND=all) blocks even local mock server, while ABDM_BLOCK_OUTBOUND=false allows local/mocked adapter without Sandbox call', async () => {
        const origGatewayBase = abdmConfig.gatewayBase;
        const origClientId = abdmConfig.clientId;
        const origClientSecret = abdmConfig.clientSecret;
        const origNodeEnv = process.env.NODE_ENV;
        const origGuardFlag = process.env.ABDM_BLOCK_OUTBOUND;
        const origAdapter = axios.defaults.adapter;

        let localStubHits = 0;
        const stubApp = express();
        stubApp.use(express.json());
        stubApp.post('/gateway/v3/sessions', (req, res) => {
            localStubHits += 1;
            res.json({ accessToken: 'local-stub-token', expiresIn: 600 });
        });
        const srv = await new Promise((resolve) => {
            const s = stubApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = srv.address().port;

        try {
            process.env.NODE_ENV = 'test';
            abdmConfig.clientId = 'SBXID_TEST';
            abdmConfig.clientSecret = 'secret-test';
            abdmConfig.gatewayBase = `http://127.0.0.1:${port}`;
            abdmClient.clearTokenCache();

            // 1. Default test mode allows explicit local loopback mock server
            delete process.env.ABDM_BLOCK_OUTBOUND;
            const tok = await abdmClient.getGatewayToken();
            assert.strictEqual(tok, 'local-stub-token');
            assert.strictEqual(localStubHits, 1);

            // 2. ABDM_BLOCK_OUTBOUND=all blocks even local loopback mock server with 0 hits
            abdmClient.clearTokenCache();
            process.env.ABDM_BLOCK_OUTBOUND = 'all';
            await assert.rejects(
                () => abdmClient.getGatewayToken(),
                (err) => err.status === 503 && err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED'
            );
            assert.strictEqual(localStubHits, 1);

            // 3. ABDM_BLOCK_OUTBOUND=false allows external URL via mocked axios adapter (never hitting real Sandbox)
            abdmClient.clearTokenCache();
            abdmConfig.gatewayBase = 'https://dev.abdm.gov.in/api/hiecm';
            process.env.ABDM_BLOCK_OUTBOUND = 'false';
            let mockedUrls = [];
            axios.defaults.adapter = async (cfg) => {
                mockedUrls.push(cfg.url);
                return { status: 200, data: { accessToken: 'mocked-ext-optout-tok', expiresIn: 600 }, headers: {} };
            };
            const tok2 = await abdmClient.getGatewayToken();
            assert.strictEqual(tok2, 'mocked-ext-optout-tok');
            assert.deepStrictEqual(mockedUrls, ['https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions']);
        } finally {
            axios.defaults.adapter = origAdapter;
            abdmConfig.gatewayBase = origGatewayBase;
            abdmConfig.clientId = origClientId;
            abdmConfig.clientSecret = origClientSecret;
            abdmClient.clearTokenCache();
            process.env.NODE_ENV = origNodeEnv;
            if (origGuardFlag === undefined) delete process.env.ABDM_BLOCK_OUTBOUND;
            else process.env.ABDM_BLOCK_OUTBOUND = origGuardFlag;
            await new Promise((resolve) => srv.close(resolve));
        }
    });

    console.log(`\n================================================================`);
    console.log(`  ABDM OUTBOUND GUARD SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
    console.log(`================================================================\n`);

    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('Fatal test suite error:', err);
    process.exit(1);
});
