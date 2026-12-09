'use strict';
/**
 * test_abdm_m1_phase7a.js
 *
 * Isolated Automated Test Suite for ABDM M1 Phase 7A Remediation (Findings 1-5):
 *   Finding 1: Callback URL prefix compatibility (/api/hiecm/patient-share/v3/share etc.) + fail-closed JWKS/JWT
 *   Finding 2: Pre-Registration ABHA demographic field locking (verified KYC fields locked; contact fields editable)
 *   Finding 3: Operational readiness flag consistency (configReady vs sandboxReady vs readyForLiveTraffic)
 *   Finding 4: Official NHA ABHA Address policy rules + "ABHA address already exists." handling
 *   Finding 5: Exact empty mobile search message (VRFY_ABHA_303) + Create ABHA action
 *
 * Runs completely offline without live MongoDB, without port 3000, and with zero external HTTP calls.
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  PASS [Phase7A] ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`  FAIL [Phase7A] ${name}\n       ${err.stack || err.message}`);
        failed += 1;
    }
}

function withFreshAbdmConfig(envOverrides, fn) {
    const configPath = require.resolve('../src/modules/abdm/abdm.config');
    const saved = {};
    for (const [k, v] of Object.entries(envOverrides)) {
        saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }
    delete require.cache[configPath];
    try {
        const freshConfig = require(configPath);
        return fn(freshConfig);
    } finally {
        delete require.cache[configPath];
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        require(configPath);
    }
}

async function withEphemeralCallbackServer(overridesEnv, fn) {
    const callbacksPath = require.resolve('../src/modules/abdm/abdm.callbacks');
    const configPath = require.resolve('../src/modules/abdm/abdm.config');
    const processorPath = require.resolve('../src/modules/abdm/abdm.inbox.processor');
    const AbdmInbox = require('../src/models/abdmInbox.model');

    const origCreate = AbdmInbox.create;
    const origProcessInbox = require(processorPath).processInbox;
    const recordedInbox = [];

    const saved = {};
    for (const [k, v] of Object.entries(overridesEnv)) {
        saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
    }

    delete require.cache[configPath];
    delete require.cache[callbacksPath];

    let server;
    try {
        AbdmInbox.create = async (doc) => {
            recordedInbox.push(doc);
            return { _id: `inbox_${recordedInbox.length}`, ...doc };
        };
        require(processorPath).processInbox = async () => {};

        const cb = require(callbacksPath);
        const app = express();
        app.use(express.json());
        app.post(cb.ABDM_CALLBACK_PATH, cb.verifyAbdmCallback, cb.abdmCallbackHandler);
        app.use((req, res) => res.status(404).json({ error: { message: 'Route not matched by ABDM_CALLBACK_PATH' } }));

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        const baseUrl = `http://127.0.0.1:${port}`;
        return await fn({ baseUrl, cb, recordedInbox });
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        AbdmInbox.create = origCreate;
        require(processorPath).processInbox = origProcessInbox;
        delete require.cache[callbacksPath];
        delete require.cache[configPath];
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        require(configPath);
        require(callbacksPath);
    }
}

async function main() {
    console.log('\n============================================================');
    console.log('Medical365 ABDM M1 - Phase 7A Remediation Verification Suite');
    console.log('============================================================\n');

    const abdmCallbacks = require('../src/modules/abdm/abdm.callbacks');
    const AbdmInbox = require('../src/models/abdmInbox.model');
    const Hospital = require('../src/models/hospital.model');
    const processor = require('../src/modules/abdm/abdm.inbox.processor');
    const hip = require('../src/modules/abdm/hip.service');

    // Load client ES module utility directly via file URL (zero bundler required)
    const validationUrl = pathToFileURL(path.resolve(__dirname, '../../client/src/utils/abdmValidation.js')).href;
    const clientValidation = await import(validationUrl);

    // ── FINDING 1: Callback URL Prefix Compatibility & Signature Safety ─────
    await runTest('F1-01 ABDM_CALLBACK_PATH matches /api/hiecm/patient-share/v3/share and all documented HIE-CM prefixes', () => {
        const mustMatch = [
            '/api/hiecm/patient-share/v3/share',
            '/hiecm/patient-share/v3/share',
            '/patient-share/v3/share',
            '/api/v3/hip/patient/share',
            '/api/hiecm/hip/v3/links/link/token',
            '/api/hiecm/user-initiated-linking/v3/patient/care-context/discover',
            '/api/hiecm/consent/v3/request/hip/notify',
            '/api/hiecm/data-flow/v3/health-information/request',
            '/api/hiecm/v3/token/on-generate-token',
            '/v0.5/users/auth/on-init',
            '/v3/users/auth/on-init',
            '/api/callbacks/v3/users/auth/on-init',
            '/hip/v3/links/link/token',
            '/consent/v3/request/hip/notify',
            '/data-flow/v3/health-information/request',
        ];
        for (const p of mustMatch) {
            assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test(p), true, `Expected ABDM_CALLBACK_PATH to match '${p}'`);
        }

        const mustNotMatch = [
            '/api/auth/login',
            '/api/patients/list',
            '/api/abdm/bridge/readiness',
            '/api/hiecm/unknown-route',
            '/health',
        ];
        for (const p of mustNotMatch) {
            assert.strictEqual(abdmCallbacks.ABDM_CALLBACK_PATH.test(p), false, `Expected ABDM_CALLBACK_PATH NOT to match '${p}'`);
        }
    });

    await runTest('F1-02 /api/hiecm/patient-share/v3/share returns signed 200 ACK and fails closed without valid signature', async () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });

        await withEphemeralCallbackServer({
            ABDM_ENV: 'sandbox',
            NODE_ENV: 'test',
            ABDM_X_CM_ID: 'sbx',
            ABDM_CLIENT_ID: 'sbx_test_client',
            ABDM_CLIENT_SECRET: 'sbx_test_secret',
            ABDM_JWKS_URL: '',
            ABDM_CALLBACK_PUBLIC_KEY: publicKey,
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'false',
        }, async ({ baseUrl, recordedInbox }) => {
            const signedToken = jwt.sign({ iss: 'abdm-sbx', sub: 'gateway' }, privateKey, { algorithm: 'RS256', expiresIn: '5m' });
            const reqId = crypto.randomUUID();
            const res200 = await axios.post(`${baseUrl}/api/hiecm/patient-share/v3/share`, {
                timestamp: new Date().toISOString(),
                metaData: { hipId: 'HIP_TEST_1', context: 'OPD-COUNTER-1' },
                profile: { patient: { abhaNumber: '91-1111-2222-3333', name: 'Test' } },
            }, {
                validateStatus: () => true,
                headers: {
                    'X-CM-ID': 'sbx',
                    'REQUEST-ID': reqId,
                    TIMESTAMP: new Date().toISOString(),
                    Authorization: `Bearer ${signedToken}`,
                },
            });
            assert.strictEqual(res200.status, 200, 'HIE-CM Scan & Share callback must return HTTP 200 ACK');
            assert.strictEqual(res200.data.status, 'ACK');
            assert.strictEqual(recordedInbox.length, 1);
            assert.strictEqual(recordedInbox[0].path, '/api/hiecm/patient-share/v3/share');

            // Consent notify callback still returns HTTP 202 ACK
            const res202 = await axios.post(`${baseUrl}/api/hiecm/consent/v3/request/hip/notify`, {
                timestamp: new Date().toISOString(),
            }, {
                validateStatus: () => true,
                headers: {
                    'X-CM-ID': 'sbx',
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: new Date().toISOString(),
                    Authorization: `Bearer ${signedToken}`,
                },
            });
            assert.strictEqual(res202.status, 202);

            // Missing signature fails closed with 401
            const resNoSig = await axios.post(`${baseUrl}/api/hiecm/patient-share/v3/share`, {
                timestamp: new Date().toISOString(),
            }, {
                validateStatus: () => true,
                headers: {
                    'X-CM-ID': 'sbx',
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: new Date().toISOString(),
                },
            });
            assert.strictEqual(resNoSig.status, 401);
        });

        // Production environment must NEVER allow unsigned callbacks even if env flag is 'true'
        await withEphemeralCallbackServer({
            ABDM_ENV: 'production',
            NODE_ENV: 'production',
            ABDM_X_CM_ID: 'abdm',
            ABDM_CLIENT_ID: 'prod_test_client',
            ABDM_CLIENT_SECRET: 'prod_test_secret',
            ABDM_JWKS_URL: '',
            ABDM_CALLBACK_PUBLIC_KEY: '',
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'true',
        }, async ({ baseUrl }) => {
            const resProd = await axios.post(`${baseUrl}/api/hiecm/patient-share/v3/share`, {
                timestamp: new Date().toISOString(),
            }, {
                validateStatus: () => true,
                headers: {
                    'X-CM-ID': 'abdm',
                    'REQUEST-ID': crypto.randomUUID(),
                    TIMESTAMP: new Date().toISOString(),
                },
            });
            assert.strictEqual(resProd.status, 503, 'Production without JWKS/key must fail closed even when ABDM_ALLOW_UNSIGNED_CALLBACKS=true');
        });
    });

    await runTest('F1-03 abdm.inbox.processor routes /api/hiecm/patient-share/v3/share to hip.onPatientShare', async () => {
        const origFindUpdate = AbdmInbox.findOneAndUpdate;
        const origUpdateOne = AbdmInbox.updateOne;
        const origHospFindOne = Hospital.findOne;
        const origOnPatientShare = hip.onPatientShare;

        const updates = [];
        let handled = false;
        try {
            AbdmInbox.findOneAndUpdate = async () => ({
                _id: 'inbox_share_1',
                requestId: 'req-share-1',
                path: '/api/hiecm/patient-share/v3/share',
                hipId: 'HIP_TEST_1',
                payload: { metaData: { hipId: 'HIP_TEST_1' } },
                status: 'PROCESSING',
            });
            Hospital.findOne = () => ({
                select: () => ({
                    lean: async () => ({ _id: 'hosp_1', name: 'Test Hosp', abdm: { hipId: 'HIP_TEST_1', enabled: true } }),
                }),
            });
            hip.onPatientShare = async ({ path: _p, requestId }) => {
                handled = requestId === 'req-share-1';
                return { queued: true };
            };
            AbdmInbox.updateOne = async (_q, u) => {
                updates.push(u);
                return { acknowledged: true };
            };

            await processor.processInbox('inbox_share_1');
            assert.strictEqual(handled, true, 'hip.onPatientShare must handle /api/hiecm/patient-share/v3/share');
            assert.strictEqual(updates[0].$set.status, 'PROCESSED');
        } finally {
            AbdmInbox.findOneAndUpdate = origFindUpdate;
            AbdmInbox.updateOne = origUpdateOne;
            Hospital.findOne = origHospFindOne;
            hip.onPatientShare = origOnPatientShare;
        }
    });

    // ── FINDING 3: Operational Readiness Flag Consistency ───────────────────
    await runTest('F3-01 Local test mode outbound guard blocks readyForLiveTraffic & sandboxReady while distinguishing configReady', () => {
        withFreshAbdmConfig({
            NODE_ENV: 'test',
            ABDM_ENV: 'sandbox',
            ABDM_BLOCK_OUTBOUND: undefined,
            ABDM_CLIENT_ID: 'sbx_client_test',
            ABDM_CLIENT_SECRET: 'sbx_secret_test',
            ABDM_X_CM_ID: 'sbx',
            ABDM_BRIDGE_URL: 'https://api.example.org',
            ABDM_JWKS_URL: 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs',
            ABDM_GATEWAY_BASE: 'https://dev.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abhasbx.abdm.gov.in/abha/api',
            ABDM_PHR_WEB_BASE: 'https://phrsbx.abdm.gov.in',
        }, (cfg) => {
            const report = cfg.getReadinessReport();
            assert.strictEqual(report.outboundGuardBlocked, true);
            assert.strictEqual(report.configReady, true);
            assert.strictEqual(report.sandboxReady, false, 'sandboxReady must be false when outbound guard is active');
            assert.strictEqual(report.readyForLiveTraffic, false, 'readyForLiveTraffic must be false when outbound guard is active');
            assert(report.blockers.some((b) => /outbound/i.test(b)), 'blockers must surface outbound guard active');
        });
    });

    await runTest('F3-02 Sandbox unblocked vs Production vs Invalid Bridge/JWKS/Encryption readiness flags behave consistently', () => {
        // Explicit Sandbox unblocked -> configReady=true, sandboxReady=true, readyForLiveTraffic=true
        withFreshAbdmConfig({
            NODE_ENV: 'test',
            ABDM_ENV: 'sandbox',
            ABDM_BLOCK_OUTBOUND: 'false',
            ABDM_CLIENT_ID: 'sbx_client_test',
            ABDM_CLIENT_SECRET: 'sbx_secret_test',
            ABDM_X_CM_ID: 'sbx',
            ABDM_BRIDGE_URL: 'https://api.example.org',
            ABDM_JWKS_URL: 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs',
            ABDM_GATEWAY_BASE: 'https://dev.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abhasbx.abdm.gov.in/abha/api',
            ABDM_PHR_WEB_BASE: 'https://phrsbx.abdm.gov.in',
        }, (cfg) => {
            const r = cfg.getReadinessReport();
            assert.strictEqual(r.configReady, true);
            assert.strictEqual(r.sandboxReady, true);
            assert.strictEqual(r.readyForLiveTraffic, true);
            assert.strictEqual(r.blockers.length, 0);
        });

        // Production unblocked -> configReady=true, sandboxReady=false, readyForLiveTraffic=true
        withFreshAbdmConfig({
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_BLOCK_OUTBOUND: undefined,
            ABDM_CLIENT_ID: 'prod_client_test',
            ABDM_CLIENT_SECRET: 'prod_secret_test',
            ABDM_X_CM_ID: 'abdm',
            ABDM_BRIDGE_URL: 'https://api.example.org',
            ABDM_JWKS_URL: 'https://apis.abdm.gov.in/api/hiecm/gateway/v3/certs',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
        }, (cfg) => {
            const r = cfg.getReadinessReport();
            assert.strictEqual(r.configReady, true);
            assert.strictEqual(r.sandboxReady, false);
            assert.strictEqual(r.readyForLiveTraffic, true);
        });

        // Invalid bridge URL (localhost) & invalid JWKS URL -> configReady/sandboxReady/readyForLiveTraffic all false
        withFreshAbdmConfig({
            NODE_ENV: 'test',
            ABDM_ENV: 'sandbox',
            ABDM_BLOCK_OUTBOUND: 'false',
            ABDM_CLIENT_ID: 'sbx_client_test',
            ABDM_CLIENT_SECRET: 'sbx_secret_test',
            ABDM_X_CM_ID: 'sbx',
            ABDM_BRIDGE_URL: 'https://localhost:3001',
            ABDM_JWKS_URL: 'http://insecure.example.com/certs',
        }, (cfg) => {
            const r = cfg.getReadinessReport();
            assert.strictEqual(r.httpsBridge, false);
            assert.strictEqual(r.bridgeUrlValid, false);
            assert.strictEqual(r.jwksValid, false);
            assert.strictEqual(r.configReady, false);
            assert.strictEqual(r.sandboxReady, false);
            assert.strictEqual(r.readyForLiveTraffic, false);
            assert(r.blockers.some((b) => /BRIDGE_URL/i.test(b)));
            assert(r.blockers.some((b) => /JWKS_URL/i.test(b)));
        });

        // Forbidden marketing host & missing encryption key -> blockers + readyForLiveTraffic=false
        withFreshAbdmConfig({
            NODE_ENV: 'test',
            ABDM_ENV: 'sandbox',
            ABDM_BLOCK_OUTBOUND: 'false',
            ABDM_CLIENT_ID: 'sbx_client_test',
            ABDM_CLIENT_SECRET: 'sbx_secret_test',
            ABDM_BRIDGE_URL: 'https://medical365.in',
            ABDM_JWKS_URL: 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/certs',
            ABDM_TOKEN_ENCRYPTION_KEY: '',
        }, (cfg) => {
            const r = cfg.getReadinessReport();
            assert.strictEqual(r.tokenEncryptionReady, false);
            assert.strictEqual(r.httpsBridge, false);
            assert.strictEqual(r.configReady, false);
            assert.strictEqual(r.sandboxReady, false);
            assert.strictEqual(r.readyForLiveTraffic, false);
            assert(r.blockers.some((b) => /TOKEN_ENCRYPTION_KEY/i.test(b)));
            assert(r.blockers.some((b) => /marketing host/i.test(b)));
        });
    });

    // ── FINDING 2: Pre-Registration ABHA Demographic Locking ──────────────────
    await runTest('F2-01 getAbdmLockedFields locks only verified demographic fields and unlocks on clear', () => {
        assert.deepStrictEqual(clientValidation.getAbdmLockedFields(null).locked, false);

        // Full verified response -> firstName, lastName, name, age, dob, gender locked
        const fullVerified = {
            verified: true,
            _demographicsApplied: true,
            verifiedAbha: {
                abhaName: 'Aarav Synthetic',
                gender: 'Male',
                dob: '1992-05-14',
                age: '34',
                suggestedFormFill: {
                    firstName: 'Aarav',
                    lastName: 'Synthetic',
                    fullName: 'Aarav Synthetic',
                    gender: 'Male',
                    dob: '1992-05-14',
                    age: '34',
                    mobile: '9876543210',
                },
            },
        };
        const lockedFull = clientValidation.getAbdmLockedFields(fullVerified);
        assert.strictEqual(lockedFull.locked, true);
        assert.strictEqual(lockedFull.firstName, true);
        assert.strictEqual(lockedFull.lastName, true);
        assert.strictEqual(lockedFull.name, true);
        assert.strictEqual(lockedFull.age, true);
        assert.strictEqual(lockedFull.dob, true);
        assert.strictEqual(lockedFull.gender, true);

        // Verified response without exact DOB -> dob stays unlocked, name/age/gender locked
        const partialVerified = {
            verified: true,
            verifiedAbha: {
                abhaName: 'Aarav',
                gender: 'Male',
                dob: '',
                age: '34',
                suggestedFormFill: { firstName: 'Aarav', lastName: '', fullName: 'Aarav', gender: 'Male', dob: '', age: '34' },
            },
        };
        const lockedPartial = clientValidation.getAbdmLockedFields(partialVerified);
        assert.strictEqual(lockedPartial.firstName, true);
        assert.strictEqual(lockedPartial.lastName, true);
        assert.strictEqual(lockedPartial.age, true);
        assert.strictEqual(lockedPartial.gender, true);
        assert.strictEqual(lockedPartial.dob, false);

        // Mismatch hold (allowAutoLink=false) does NOT lock until staff applies verified demographics
        const mismatchUnapplied = {
            verified: true,
            identityCheck: { decision: 'MANUAL_REVIEW', allowAutoLink: false },
            verifiedAbha: fullVerified.verifiedAbha,
        };
        assert.strictEqual(clientValidation.getAbdmLockedFields(mismatchUnapplied).locked, false);
        assert.strictEqual(clientValidation.getAbdmLockedFields({ ...mismatchUnapplied, _demographicsApplied: true }).locked, true);
    });

    await runTest('F2-02 ReceptionDashboard & ClinicDashboard bind lock state to demographic inputs only (leaving contact fields editable)', () => {
        const receptionSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
        const clinicSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/pages/hospitaladmin/ClinicDashboard.jsx'), 'utf8');
        const widgetSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/abdm/AbdmRegistrationWidget.jsx'), 'utf8');

        assert(receptionSrc.includes('abdmLockedFields = useMemo(() => getAbdmLockedFields(abdmPreReg)'), 'ReceptionDashboard must derive abdmLockedFields');
        assert(receptionSrc.includes('readOnly={abdmLockedFields.firstName}'));
        assert(receptionSrc.includes('readOnly={abdmLockedFields.lastName}'));
        assert(receptionSrc.includes('readOnly={abdmLockedFields.age}'));
        assert(receptionSrc.includes('disabled={abdmLockedFields.gender}'));
        assert(!receptionSrc.includes('abdmLockedFields.mobile'), 'Mobile contact field must stay editable');
        assert(!receptionSrc.includes('abdmLockedFields.email'), 'Email contact field must stay editable');
        assert(!receptionSrc.includes('abdmLockedFields.aadhaar'), 'Aadhaar field must stay editable');

        assert(clinicSrc.includes('abdmLockedFields = useMemo(() => getAbdmLockedFields(abdmPreReg)'), 'ClinicDashboard must derive abdmLockedFields');
        assert(clinicSrc.includes('readOnly={abdmLockedFields.name}'));
        assert(clinicSrc.includes('readOnly={abdmLockedFields.age}'));
        assert(clinicSrc.includes('disabled={abdmLockedFields.dob}'));
        assert(clinicSrc.includes('disabled={abdmLockedFields.gender}'));
        assert(!clinicSrc.includes('abdmLockedFields.phone'), 'Phone field in ClinicDashboard must stay editable');

        assert(widgetSrc.includes('_demographicsApplied: true'), 'Widget auto-applies verified demographics on OTP verification');
    });

    // ── FINDING 4: Official NHA ABHA Address Policy & Already-Exists Handling ─
    await runTest('F4-01 validateAbhaAddressPolicy enforces 8-18 chars, <=1 dot, <=1 underscore, edge & charset rules', () => {
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('patient1').valid, true);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('patient1@sbx').valid, true);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('pat.1_abc@abdm').valid, true);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('abcdefghijklmn@sbx').valid, true); // 18 total
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('abcdefghijklm@abdm').valid, true); // 18 total

        // Min length 8
        const tooShort = clientValidation.validateAbhaAddressPolicy('user123');
        assert.strictEqual(tooShort.valid, false);
        assert.strictEqual(tooShort.rules.lengthOk, false);

        // Max length 18 including @sbx/@abdm
        const tooLong = clientValidation.validateAbhaAddressPolicy('abcdefghijklmno@sbx'); // 19 total
        assert.strictEqual(tooLong.valid, false);
        assert.strictEqual(tooLong.rules.lengthOk, false);

        // At most 1 dot & 1 underscore
        const twoDots = clientValidation.validateAbhaAddressPolicy('a.b.c123@sbx');
        assert.strictEqual(twoDots.valid, false);
        assert.strictEqual(twoDots.rules.specialCountOk, false);

        const twoUnderscores = clientValidation.validateAbhaAddressPolicy('a_b_c123@sbx');
        assert.strictEqual(twoUnderscores.valid, false);
        assert.strictEqual(twoUnderscores.rules.specialCountOk, false);

        // Edge dot / underscore forbidden
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('.patient1@sbx').rules.noEdgeSpecialOk, false);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('patient1.@sbx').rules.noEdgeSpecialOk, false);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('_patient1@sbx').rules.noEdgeSpecialOk, false);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('patient1_@sbx').rules.noEdgeSpecialOk, false);

        // Disallowed chars & non-ABHA domains
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('pat-ient1@sbx').rules.allowedCharsOk, false);
        assert.strictEqual(clientValidation.validateAbhaAddressPolicy('patient1@gmail.com').rules.allowedCharsOk, false);

        // Conflict matcher
        assert.strictEqual(clientValidation.isAbhaAddressAlreadyExistsError({ response: { data: { code: 'ABHA_ADDRESS_ALREADY_EXISTS', message: 'ABHA address already exists.' } } }), true);
        assert.strictEqual(clientValidation.isAbhaAddressAlreadyExistsError({ response: { data: { message: 'ABDM POST call failed: ABHA address already exists' } } }), true);
        assert.strictEqual(clientValidation.isAbhaAddressAlreadyExistsError({ message: 'Network timeout' }), false);
    });

    await runTest('F4-02 Backend createCustomAbhaAddress validates NHA policy and maps ABHA_ADDRESS_ALREADY_EXISTS cleanly', async () => {
        const abhaService = require('../src/modules/abdm/abha.service');
        const abdmClient = require('../src/modules/abdm/abdm.client');
        const AbdmTxn = require('../src/models/abdmTxn.model');
        const User = require('../src/models/user.model');

        const origIsConfigured = abdmClient.isConfigured;
        const origResolve = abhaService._resolvePatientForTenant;
        const origTxnFindOne = AbdmTxn.findOne;
        const origClientCreateAddr = abdmClient.createAbhaAddress;
        const origUserFindOne = User.findOne;

        try {
            abdmClient.isConfigured = () => true;
            abhaService._resolvePatientForTenant = async () => ({
                patient: { _id: 'pat_1', abdm: {}, save: async () => {} },
                patientModel: 'User',
                tenantId: 'hosp_1',
            });
            AbdmTxn.findOne = () => ({ select: () => ({ lean: async () => ({ _id: 'txn_doc_1', txnId: 'txn_enrol_1' }) }) });

            // Invalid formats rejected at API level with 400 BEFORE calling ABDM client
            let clientCalled = false;
            abdmClient.createAbhaAddress = async () => {
                clientCalled = true;
                return {};
            };
            for (const bad of ['short1', 'toolongaddress123@sbx', 'two.dots.1@sbx', '_leading1@sbx', 'bad-dash1@sbx']) {
                let err = null;
                try {
                    await abhaService.createCustomAbhaAddress('hosp_1', 'pat_1', 'user_1', { txnId: 'txn_enrol_1', abhaAddress: bad });
                } catch (e) {
                    err = e;
                }
                assert(err && err.status === 400, `Expected 400 validation error for '${bad}'`);
            }
            assert.strictEqual(clientCalled, false, 'Backend validation must reject invalid ABHA addresses before external client call');

            // Existing address error from ABDM mapped cleanly to 409 ABHA_ADDRESS_ALREADY_EXISTS
            abdmClient.createAbhaAddress = async () => {
                const e = new Error('ABDM POST call failed: ABHA address already exists');
                e.status = 400;
                e.abdmCode = 'ABDM-1040';
                throw e;
            };
            let dupErr = null;
            try {
                await abhaService.createCustomAbhaAddress('hosp_1', 'pat_1', 'user_1', { txnId: 'txn_enrol_1', abhaAddress: 'patient12@sbx' });
            } catch (e) {
                dupErr = e;
            }
            assert(dupErr && dupErr.status === 409);
            assert.strictEqual(dupErr.code, 'ABHA_ADDRESS_ALREADY_EXISTS');
            assert.strictEqual(dupErr.message, 'ABHA address already exists.');
        } finally {
            abdmClient.isConfigured = origIsConfigured;
            abhaService._resolvePatientForTenant = origResolve;
            AbdmTxn.findOne = origTxnFindOne;
            abdmClient.createAbhaAddress = origClientCreateAddr;
            User.findOne = origUserFindOne;
        }
    });

    // ── FINDING 5: Empty Mobile Search Experience (VRFY_ABHA_303) ───────────
    await runTest('F5-01 Empty mobile search displays exact VRFY_ABHA_303 wording and Create ABHA / Try Another actions', () => {
        const expectedCopy = 'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.';
        assert.strictEqual(clientValidation.ABHA_EMPTY_MOBILE_SEARCH_MESSAGE, expectedCopy);

        const sectionSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/abdm/AbdmSection.jsx'), 'utf8');
        const widgetSrc = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/abdm/AbdmRegistrationWidget.jsx'), 'utf8');

        for (const [label, src] of [['AbdmSection', sectionSrc], ['AbdmRegistrationWidget', widgetSrc]]) {
            assert(src.includes('ABHA_EMPTY_MOBILE_SEARCH_MESSAGE'), `${label} must render exact VRFY_ABHA_303 not-found wording`);
            assert(src.includes('mobileSearchEmpty'), `${label} must track empty mobile search state`);
            assert(src.includes('Create ABHA'), `${label} must provide Create ABHA action on empty search`);
            assert(src.includes('Try Another Mobile'), `${label} must provide Try Another Mobile action on empty search`);
        }

        // Also confirm AbdmSection includes Step 3 policy checklist & already-exists action options
        assert(sectionSrc.includes('ABHA_ADDRESS_POLICY_RULES'), 'AbdmSection must render ABHA Address policy rules');
        assert(sectionSrc.includes('Proceed with Existing ABHA Address'), 'AbdmSection must offer Proceed with Existing ABHA Address');
        assert(sectionSrc.includes('Create New ABHA Address'), 'AbdmSection must offer Create New ABHA Address');
    });

    console.log('\n------------------------------------------------------------');
    console.log(`Phase 7A Summary: ${passed} PASS, ${failed} FAIL`);
    console.log('------------------------------------------------------------\n');
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
