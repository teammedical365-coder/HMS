'use strict';
/**
 * test_abdm_m1_phase2.js — Isolated Automated Verification Suite for ABDM HIE-CM v3 M1 Phase 2
 *
 * Strictly isolated:
 *  - NEVER loads server/.env or connects to production/staging MongoDB Atlas.
 *  - Generates ephemeral non-secret test keys at runtime.
 *  - Verifies syntax, imports, config fail-closed rules, dynamic RSA/OAEP algorithm handling,
 *    AES-256-GCM temporary token encryption/expiry/redaction, Consent Agreement v1.4 immutability,
 *    User & ClinicPatient 1:1 ABHA duplicate prevention, safe index migration script (dry-run & guard),
 *    abha.service MOBILE_OTP scope & 60s/2-resend enforcement, multi-tenant RBAC, and rate limiting.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const mongoose = require('mongoose');
const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');

// Initialize isolated ephemeral test env BEFORE loading app modules (never reads server/.env)
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_ABDM_KEY = crypto.randomBytes(32).toString('hex');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = EPHEMERAL_JWT_SECRET;
process.env.JWT_REFRESH_SECRET = EPHEMERAL_REFRESH_SECRET;
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'sbx_isolated_test_client';
process.env.ABDM_CLIENT_SECRET = 'isolated_ephemeral_test_secret_value';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_GATEWAY_BASE = 'https://dev.abdm.gov.in/api/hiecm';
process.env.ABDM_ABHA_BASE = 'https://abhasbx.abdm.gov.in/abha/api';
process.env.ABDM_PHR_WEB_BASE = 'https://phrsbx.abdm.gov.in';
process.env.ABDM_BRIDGE_URL = 'https://api.example.invalid';
process.env.ABDM_ALLOW_UNSIGNED_CALLBACKS = 'false';
process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_ABDM_KEY;

const results = [];
async function runTest(category, name, fn) {
    try {
        await fn();
        results.push({ category, name, passed: true });
        console.log(`  PASS [${category}] ${name}`);
    } catch (err) {
        results.push({ category, name, passed: false, error: err.message });
        console.error(`  FAIL [${category}] ${name}\n       ${err.stack || err.message}`);
    }
}

function loadFreshModule(relPathFromTest, envOverrides = {}) {
    const absPath = path.resolve(__dirname, relPathFromTest);
    const saved = {};
    for (const [k, v] of Object.entries(envOverrides)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    delete require.cache[absPath];
    try {
        return require(absPath);
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 2 ISOLATED VERIFICATION SUITE');
    console.log('================================================================\n');

    // 1. Syntax checks across all modified/new Phase 2 backend files
    const phase2Files = [
        '../src/modules/abdm/abdm.config.js',
        '../src/modules/abdm/abdm.client.js',
        '../src/modules/abdm/abha.service.js',
        '../src/models/abdmTxn.model.js',
        '../src/models/abdmConsentAgreement.model.js',
        '../src/models/user.model.js',
        '../src/models/clinicPatient.model.js',
        '../src/db/tenantModels.js',
        '../src/middleware/rateLimiter.js',
        '../scripts/migrate-abdm-unique-indexes.js',
    ];

    await runTest('Syntax', 'All 10 Phase 2 backend/script files pass node --check', () => {
        for (const rel of phase2Files) {
            const p = path.resolve(__dirname, rel);
            assert(fs.existsSync(p), `Missing file: ${p}`);
            execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
        }
    });

    // 2. Module imports & model registration
    const config = require('../src/modules/abdm/abdm.config');
    const abdmClient = require('../src/modules/abdm/abdm.client');
    const AbdmTxn = require('../src/models/abdmTxn.model');
    const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
    const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
    const User = require('../src/models/user.model');
    const ClinicPatient = require('../src/models/clinicPatient.model');
    const { getTenantModels } = require('../src/db/tenantModels');
    const rateLimiter = require('../src/middleware/rateLimiter');
    const abhaService = require('../src/modules/abdm/abha.service');
    const abhaController = require('../src/modules/abdm/abha.controller');
    const abhaRoutes = require('../src/modules/abdm/abha.routes');
    const Hospital = require('../src/models/hospital.model');
    const Role = require('../src/models/role.model');
    const Session = require('../src/models/session.model');
    const TokenBlacklist = require('../src/models/tokenBlacklist.model');
    const { runAuditAndMigration } = require('../scripts/migrate-abdm-unique-indexes');

    await runTest('Imports & Models', 'Phase 2 Mongoose models and tenantModels helper register cleanly', () => {
        assert.strictEqual(AbdmTxn.modelName, 'AbdmTxn');
        assert.strictEqual(AbdmConsentAgreement.modelName, 'AbdmConsentAgreement');
        assert(AbdmTxn.ABDM_TXN_FLOWS.includes('LOGIN_PHR'));
        assert(AbdmTxn.ABDM_TXN_FLOWS.includes('SEARCH_MOBILE'));

        // Simulate isolated tenant connection using MongooseSchema/model map
        const modelMap = new Map();
        const fakeTenantDb = {
            model(name, schema) {
                if (!schema) {
                    if (!modelMap.has(name)) throw new Error('MissingModelError');
                    return modelMap.get(name);
                }
                const compiled = { modelName: name, schema };
                modelMap.set(name, compiled);
                return compiled;
            },
        };
        const tModels = getTenantModels(fakeTenantDb);
        assert(tModels.User.schema.path('abdm.fullDob'), 'tenantModels User schema includes new abdm fields');
        assert(tModels.User.schema.indexes().some(([spec, opts]) => spec['abdm.abhaNumber'] === 1 && opts.unique === true), 'tenantModels User has compound unique partial index on abdm.abhaNumber');
        assert.strictEqual(tModels.AbdmTxn, AbdmTxn);
        assert.strictEqual(tModels.AbdmConsentAgreement, AbdmConsentAgreement);
    });

    // 3. Configuration validation tests
    await runTest('Config', 'Valid sandbox configuration & OTP policy defaults (60s cooldown, max 2 resends)', () => {
        const res = config.validateSecurityStartup();
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.entityType, 'PRIVATE');
        assert.strictEqual(config.otpPolicy.resendCooldownMs, 60000);
        assert.strictEqual(config.otpPolicy.maxResends, 2);
        assert.strictEqual(config.otpPolicy.resendLockMs, 30 * 60 * 1000);
        assert.strictEqual(config.paths.onShare, '/patient-share/v3/on-share');
    });

    await runTest('Config', 'Fail-closed in production when JWKS URL is missing or unsigned bypass enabled', () => {
        const cfgMissingJwks = loadFreshModule('../src/modules/abdm/abdm.config.js', {
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_CLIENT_ID: 'prod_client_123',
            ABDM_X_CM_ID: 'abdm',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
            ABDM_JWKS_URL: '',
            ABDM_CALLBACK_PUBLIC_KEY: '',
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'false',
        });
        assert.throws(() => cfgMissingJwks.validateSecurityStartup(), /ABDM_JWKS_URL/);

        const cfgUnsignedInProd = loadFreshModule('../src/modules/abdm/abdm.config.js', {
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_CLIENT_ID: 'prod_client_123',
            ABDM_X_CM_ID: 'abdm',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
            ABDM_JWKS_URL: 'https://apis.abdm.gov.in/.well-known/jwks.json',
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'true',
        });
        assert.throws(() => cfgUnsignedInProd.validateSecurityStartup(), /cannot be enabled in production/);

        const cfgSandboxMixedInProd = loadFreshModule('../src/modules/abdm/abdm.config.js', {
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_CLIENT_ID: 'prod_client_123',
            ABDM_X_CM_ID: 'abdm',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phrsbx.abdm.gov.in',
            ABDM_JWKS_URL: 'https://apis.abdm.gov.in/.well-known/jwks.json',
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'false',
        });
        assert.throws(() => cfgSandboxMixedInProd.validateSecurityStartup(), /Sandbox ABDM URLs/);

        // Restore clean test cache
        loadFreshModule('../src/modules/abdm/abdm.config.js');
    });

    // 4. RSA OAEP certificate encryption & HTTP client tests
    await runTest('HTTP Client', 'Dynamic certificate encryptionAlgorithm parsing (SHA-1, SHA-256 & strict unknown rejection)', async () => {
        const { resolveOaepHashFromAlgorithm, extractUserTokens } = abdmClient.constructor ? require('../src/modules/abdm/abdm.client') : {};
        assert.strictEqual(resolveOaepHashFromAlgorithm('RSA/ECB/OAEPWithSHA-1AndMGF1Padding').oaepHash, 'sha1');
        assert.strictEqual(resolveOaepHashFromAlgorithm('RSA/ECB/OAEPWithSHA-256AndMGF1Padding').oaepHash, 'sha256');
        assert.throws(() => resolveOaepHashFromAlgorithm('RSA/ECB/PKCS1Padding'), /Unsupported ABDM public certificate encryptionAlgorithm/);

        // Live test HTTP mock server for certificate + token extraction
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const pubDerB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

        let certCalls = 0;
        let transientGetCalls = 0;
        let nonRetryPostCalls = 0;
        let lastAuthHeader = null;
        let sawRedirectFollow = true;
        const mockServer = express();
        mockServer.use(express.json());
        mockServer.post('/gateway/v3/sessions', (req, res) => {
            res.json({ accessToken: 'gw_jwt_test', expiresIn: 1200 });
        });
        mockServer.get('/abha/v3/profile/public/certificate', (req, res) => {
            certCalls += 1;
            lastAuthHeader = req.get('Authorization');
            res.json({ publicKey: pubDerB64, encryptionAlgorithm: 'RSA/ECB/OAEPWithSHA-256AndMGF1Padding' });
        });
        mockServer.post('/abha/v3/enrollment/enrol/byAadhaar', (req, res) => {
            res.json({
                txnId: 'txn-999',
                isNew: false,
                message: 'This account already exist',
                tokens: { token: 'x_tok_secret', refreshToken: 'r_tok_secret', expiresIn: 1800, refreshExpiresIn: 86400 },
                ABHAProfile: { ABHANumber: '12-3456-7890-1234', preferredAbhaAddress: 'user@sbx', name: 'Asha' },
            });
        });
        mockServer.get('/retry-get', (req, res) => {
            transientGetCalls += 1;
            if (transientGetCalls === 1) return res.status(503).json({ message: 'Temporary busy' });
            return res.json({ ok: true, attempt: transientGetCalls });
        });
        mockServer.post('/no-retry-post', (req, res) => {
            nonRetryPostCalls += 1;
            return res.status(500).json({ message: 'Server error' });
        });
        mockServer.get('/redirect-check', (req, res) => {
            res.redirect(302, '/should-not-follow');
        });
        mockServer.get('/should-not-follow', (req, res) => {
            sawRedirectFollow = false;
            res.json({ unexpected: true });
        });

        const srv = await new Promise((resolve) => {
            const s = mockServer.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = srv.address().port;

        const savedGw = config.gatewayBase;
        const savedLegacyGw = config.legacyGatewayBase;
        const savedAbha = config.abhaBase;
        try {
            config.gatewayBase = `http://127.0.0.1:${port}`;
            config.legacyGatewayBase = '';
            config.abhaBase = `http://127.0.0.1:${port}/abha`;
            abdmClient.clearTokenCache();
            abdmClient.clearCertCache();

            const ciphertext = await abdmClient.rsaEncrypt('999988887777');
            assert.strictEqual(certCalls, 1);
            assert.strictEqual(lastAuthHeader, 'Bearer gw_jwt_test');

            const decrypted = crypto.privateDecrypt(
                { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
                Buffer.from(ciphertext, 'base64')
            ).toString('utf8');
            assert.strictEqual(decrypted, '999988887777');

            const enrolRes = await abdmClient.enrolByAadhaar({ txnId: 'txn-999', otp: '123456', mobile: '9876543210' });
            assert.strictEqual(enrolRes.isNew, false);
            assert.strictEqual(enrolRes.tokens.token, 'x_tok_secret');
            assert.strictEqual(enrolRes.tokens.refreshToken, 'r_tok_secret');

            // Idempotent GET retries on 503
            const retriedGet = await abdmClient.call('get', `http://127.0.0.1:${port}/retry-get`, { auth: false });
            assert.strictEqual(transientGetCalls, 2);
            assert.strictEqual(retriedGet.data.ok, true);

            // Non-idempotent POST does NOT retry on 500
            await assert.rejects(
                () => abdmClient.call('post', `http://127.0.0.1:${port}/no-retry-post`, { auth: false, body: { a: 1 } }),
                (err) => err.status === 500
            );
            assert.strictEqual(nonRetryPostCalls, 1);

            await assert.rejects(
                () => abdmClient.call('get', `http://127.0.0.1:${port}/redirect-check`, { auth: false }),
                (err) => err.status === 302
            );
            assert.strictEqual(sawRedirectFollow, true, 'Must NOT follow HTTP redirects');

            const extracted = extractUserTokens({ token: 't1', refreshToken: 'r1', expiresIn: 900 });
            assert.strictEqual(extracted.token, 't1');
            assert.strictEqual(extracted.refreshToken, 'r1');
        } finally {
            config.gatewayBase = savedGw;
            config.legacyGatewayBase = savedLegacyGw;
            config.abhaBase = savedAbha;
            abdmClient.clearTokenCache();
            abdmClient.clearCertCache();
            await new Promise((resolve) => srv.close(resolve));
        }
    });

    // 5. Encryption / Decryption / Invalid Key / Expiry / Redaction tests
    await runTest('Token Crypto', 'Invalid encryption keys fail closed (missing, short, placeholder, JWT_SECRET reuse)', () => {
        const origKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        try {
            delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
            assert.throws(() => AbdmLinkToken.validateEncryptionKey(), /required/);

            process.env.ABDM_TOKEN_ENCRYPTION_KEY = 'short';
            assert.throws(() => AbdmLinkToken.validateEncryptionKey(), /at least 32 characters/);

            process.env.ABDM_TOKEN_ENCRYPTION_KEY = 'medical365-default-abdm-secret-key-32b';
            assert.throws(() => AbdmLinkToken.validateEncryptionKey(), /insecure placeholder/);

            process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_JWT_SECRET;
            assert.throws(() => AbdmLinkToken.validateEncryptionKey(), /distinct from JWT_SECRET/);
        } finally {
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = origKey;
        }
    });

    await runTest('Token Vault', 'AbdmTxn encrypts temporary X/R/T tokens, detects tampering, enforces expiry, redacts JSON', () => {
        const hid = new mongoose.Types.ObjectId();
        const txn = new AbdmTxn({
            txnId: 'txn-vault-1',
            sessionId: 'sess-vault-1',
            flow: 'LOGIN_AADHAAR',
            hospitalId: hid,
            clinicType: 'clinic',
        });

        txn.setTemporaryTokens({
            token: 'x-secret-jwt-value',
            refreshToken: 'r-secret-jwt-value',
            tToken: 't-secret-jwt-value',
            expiresIn: 1200,
            refreshExpiresIn: 86400,
            scope: ['abha-login', 'aadhaar-verify'],
        });

        assert(txn.encryptedXToken.startsWith('v2:'), 'Stored X-token must use v2 AES-256-GCM envelope');
        assert(!txn.encryptedXToken.includes('x-secret-jwt-value'), 'Plaintext X-token must never appear in stored ciphertext');
        assert.strictEqual(txn.getTemporaryToken('x'), 'x-secret-jwt-value');
        assert.strictEqual(txn.getTemporaryToken('r'), 'r-secret-jwt-value');
        assert.strictEqual(txn.getTemporaryToken('t'), 't-secret-jwt-value');

        const serialized = JSON.stringify(txn.toJSON());
        assert(!serialized.includes('x-secret-jwt-value'));
        assert(!serialized.includes('encryptedXToken'));
        assert(!serialized.includes('otpHash'));

        // Expired token check
        txn.xTokenExpiresAt = new Date(Date.now() - 5000);
        assert.throws(() => txn.getTemporaryToken('x'), /expired/i);

        // Tamper detection check
        txn.xTokenExpiresAt = new Date(Date.now() + 60000);
        const parts = txn.encryptedXToken.split(':');
        parts[2] = parts[2].replace(/^./, parts[2][0] === 'a' ? 'b' : 'a');
        txn.encryptedXToken = parts.join(':');
        assert.throws(() => txn.getTemporaryToken('x'), /decrypt/i);
    });

    // 6. Consent Agreement Model checks
    await runTest('Consent Model', 'Consent enforces mandatory declarations, blocks invalid grants & preserves append-only history', async () => {
        const hid = new mongoose.Types.ObjectId();
        const workerId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();

        // Reject missing T&Cs or missing declaration or alternate doc opt-in during Aadhaar flow
        const badTerms = new AbdmConsentAgreement({
            hospitalId: hid,
            clinicType: 'hospital',
            purpose: 'ABHA_CREATION_AADHAAR_OTP',
            status: 'GRANTED',
            termsAccepted: { accepted: false },
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: false, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmation: { workerUserId: workerId, workerName: 'Nurse Priya', confirmed: true },
            beneficiaryConfirmation: { beneficiaryName: 'Ravi Kumar', confirmed: true },
        });
        await assert.rejects(() => badTerms.save(), /Explicit acceptance/);

        const badAltDoc = new AbdmConsentAgreement({
            hospitalId: hid,
            clinicType: 'clinic',
            purpose: 'ABHA_CREATION_AADHAAR_OTP',
            status: 'GRANTED',
            termsAccepted: { accepted: true },
            declarations: { aadhaarAuthVoluntary: true, alternateDocumentOptIn: true, legacyRecordLinking: true, healthRecordSharing: true, anonymizedPublicHealthUse: true },
            workerConfirmation: { workerUserId: workerId, workerName: 'Dr Clinic', confirmed: true },
            beneficiaryConfirmation: { beneficiaryName: 'Asha', confirmed: true },
        });
        await assert.rejects(() => badAltDoc.save(), /Alternate-document declaration must remain unchecked/);

        // Validate evidence on valid GRANT payload
        const grantDoc = new AbdmConsentAgreement({
            hospitalId: hid,
            clinicType: 'clinic',
            sessionId: 'sess-consent-1',
            purpose: 'ABHA_CREATION_AADHAAR_OTP',
            language: 'hi',
            consentCode: 'abha-enrollment',
            consentVersion: '1.4',
            entityType: 'PRIVATE',
            status: 'GRANTED',
            termsAccepted: { accepted: true },
            declarations: {
                aadhaarAuthVoluntary: true,
                alternateDocumentOptIn: false,
                legacyRecordLinking: true,
                healthRecordSharing: true,
                anonymizedPublicHealthUse: true,
            },
            workerConfirmation: { workerUserId: workerId, workerName: 'Dr. Mehta', confirmed: true, confirmedAt: new Date() },
            beneficiaryConfirmation: { beneficiaryName: 'Sita Devi', confirmed: true, confirmedAt: new Date() },
        });
        assert.doesNotThrow(() => AbdmConsentAgreement.validateGrantEvidence(grantDoc));

        // Verify immutable post-save guard on hydrated persisted record prevents reassigning patientId or mutating core evidence
        const persistedGrant = AbdmConsentAgreement.hydrate({
            _id: new mongoose.Types.ObjectId(),
            hospitalId: hid,
            clinicType: 'clinic',
            patientId: patientId,
            patientModel: 'ClinicPatient',
            sessionId: 'sess-consent-1',
            purpose: 'ABHA_CREATION_AADHAAR_OTP',
            language: 'hi',
            consentCode: 'abha-enrollment',
            consentVersion: '1.4',
            entityType: 'PRIVATE',
            status: 'GRANTED',
            termsAccepted: { accepted: true, acceptedAt: new Date() },
            declarations: {
                aadhaarAuthVoluntary: true,
                alternateDocumentOptIn: false,
                legacyRecordLinking: true,
                healthRecordSharing: true,
                anonymizedPublicHealthUse: true,
            },
            workerConfirmation: { workerUserId: workerId, workerName: 'Dr. Mehta', confirmed: true, confirmedAt: new Date() },
            beneficiaryConfirmation: { beneficiaryName: 'Sita Devi', confirmed: true, confirmedAt: new Date() },
        });
        persistedGrant.patientId = new mongoose.Types.ObjectId();
        await assert.rejects(() => persistedGrant.save(), /cannot be reassigned/);

        persistedGrant.patientId = patientId;
        persistedGrant.unmarkModified('patientId');
        persistedGrant.status = 'WITHDRAWN';
        await assert.rejects(() => persistedGrant.save(), /immutable/);

        await assert.rejects(
            () => AbdmConsentAgreement.findOneAndUpdate({ _id: persistedGrant._id }, { $set: { status: 'WITHDRAWN' } }),
            /prohibited/
        );
    });

    // 7. Duplicate ABHA Mapping Guard & Non-Destructive Index Migration Tests
    await runTest('Duplicate Guard', 'User & ClinicPatient normalize blank strings and block duplicate ABHA within same tenant', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const p1Id = new mongoose.Types.ObjectId();
        const p2Id = new mongoose.Types.ObjectId();

        const userDoc = new User({ name: 'Test User', phone: '9876543210', hospitalId: hospA, abdm: { abhaNumber: '', abhaAddress: '  USER@SBX ' } });
        User.normalizeAbdmSubdoc(userDoc.abdm);
        assert.strictEqual(userDoc.abdm.abhaNumber, null);
        assert.strictEqual(userDoc.abdm.abhaAddress, 'user@sbx');

        // Fake lookup model representing Hosp A already linking 14-1111-2222-3333 to p1Id
        const fakeUserCol = {
            findOne(q) {
                const sameHosp = String(q.hospitalId) === String(hospA);
                const matchesNum = q.$or.some((c) => c['abdm.abhaNumber'] === '14-1111-2222-3333');
                const excludedSame = q._id && q._id.$ne && String(q._id.$ne) === String(p1Id);
                return {
                    select: () => ({
                        lean: async () => (sameHosp && matchesNum && !excludedSame ? { _id: p1Id, patientId: 'APL-M365-001' } : null),
                    }),
                };
            },
        };

        // Different patient in Hospital A -> blocked (409 / 11000)
        await assert.rejects(
            () => User.assertUniqueAbdmMapping({ hospitalId: hospA, excludePatientId: p2Id, abhaNumber: '14-1111-2222-3333', lookupModel: fakeUserCol }),
            (e) => e.status === 409 && e.code === 11000 && e.existingMrn === 'APL-M365-001'
        );

        // Same ABHA in Hospital B -> allowed (multi-tenant isolation)
        await User.assertUniqueAbdmMapping({ hospitalId: hospB, excludePatientId: p2Id, abhaNumber: '14-1111-2222-3333', lookupModel: fakeUserCol });

        // ClinicPatient duplicate check
        const clinicA = new mongoose.Types.ObjectId();
        const fakeCpCol = {
            findOne(q) {
                const sameClinic = String(q.clinicId) === String(clinicA);
                const matchesAddr = q.$or.some((c) => c['abdm.abhaAddress'] === 'patient@sbx');
                return {
                    select: () => ({
                        lean: async () => (sameClinic && matchesAddr ? { _id: p1Id, patientUid: 'CLN-001' } : null),
                    }),
                };
            },
        };
        await assert.rejects(
            () => ClinicPatient.assertUniqueAbdmMapping({ clinicId: clinicA, excludePatientId: p2Id, abhaAddress: 'patient@sbx', lookupModel: fakeCpCol }),
            (e) => e.status === 409 && e.existingPatientUid === 'CLN-001'
        );
    });

    await runTest('Migration Script', 'migrate-abdm-unique-indexes validates non-destructive dry-run, duplicate refusal, schema alignment, and safe apply', async () => {
        const { TARGET_USER_INDEXES, TARGET_INDEXES, analyzeCollectionIndexes } = require('../scripts/migrate-abdm-unique-indexes');
        const UserModel = require('../src/models/user.model');
        const ClinicPatientModel = require('../src/models/clinicPatient.model');
        const { getTenantModels } = require('../src/db/tenantModels');
        assert.strictEqual(TARGET_USER_INDEXES.length, 2);
        assert.strictEqual(TARGET_USER_INDEXES[0].options.unique, true);
        assert.deepStrictEqual(TARGET_USER_INDEXES[0].options.partialFilterExpression, { 'abdm.abhaNumber': { $type: 'string', $gt: '' } });
        assert.deepStrictEqual(TARGET_USER_INDEXES[1].options.partialFilterExpression, { 'abdm.abhaAddress': { $type: 'string', $gt: '' } });

        // P0-6: Master User, ClinicPatient & Tenant User schemas declare partial unique compound indexes and NO inline sparse ABHA indexes
        assert.ok(TARGET_INDEXES && Array.isArray(TARGET_INDEXES.User) && Array.isArray(TARGET_INDEXES.ClinicPatient));
        assert.strictEqual(UserModel.schema.path('abdm.abhaNumber').options.sparse, undefined);
        assert.strictEqual(UserModel.schema.path('abdm.abhaAddress').options.sparse, undefined);
        assert.strictEqual(ClinicPatientModel.schema.path('abdm.abhaNumber').options.sparse, undefined);
        assert.strictEqual(ClinicPatientModel.schema.path('abdm.abhaAddress').options.sparse, undefined);

        const toPseudoDbIndexes = (schemaIndexes) => schemaIndexes.map(([key, opts]) => ({
            name: (opts && opts.name) || Object.entries(key).map(([k, v]) => `${k}_${v}`).join('_'),
            key,
            unique: Boolean(opts && opts.unique),
            sparse: Boolean(opts && opts.sparse),
            partialFilterExpression: (opts && opts.partialFilterExpression) || undefined,
        }));
        const userSchemaCheck = analyzeCollectionIndexes(toPseudoDbIndexes(UserModel.schema.indexes()), TARGET_INDEXES.User);
        assert.strictEqual(userSchemaCheck.missingTargets.length, 0, 'User.schema must declare all partial unique ABHA indexes');
        assert.strictEqual(userSchemaCheck.conflicting.length, 0, 'User.schema must have zero sparse/conflicting ABHA indexes');

        const clinicSchemaCheck = analyzeCollectionIndexes(toPseudoDbIndexes(ClinicPatientModel.schema.indexes()), TARGET_INDEXES.ClinicPatient);
        assert.strictEqual(clinicSchemaCheck.missingTargets.length, 0);
        assert.strictEqual(clinicSchemaCheck.conflicting.length, 0);

        const tenantFakeConn = { models: {}, model(n, s) { if (!s) throw new Error('missing'); this.models[n] = { schema: s }; return this.models[n]; } };
        const tModels = getTenantModels(tenantFakeConn);
        const tenantUserCheck = analyzeCollectionIndexes(toPseudoDbIndexes(tModels.User.schema.indexes()), TARGET_INDEXES.User);
        assert.strictEqual(tenantUserCheck.missingTargets.length, 0);
        assert.strictEqual(tenantUserCheck.conflicting.length, 0);

        const origConnCol = mongoose.connection.collection;
        let dropped = [];
        let created = [];
        let simDup = true;
        try {
            mongoose.connection.collection = (name) => ({
                indexes: async () => (name === 'users'
                    ? [{ name: 'hospitalId_1_abdm.abhaNumber_1', key: { hospitalId: 1, 'abdm.abhaNumber': 1 }, unique: false }]
                    : []),
                countDocuments: async () => 0,
                aggregate: () => ({
                    toArray: async () => (simDup && name === 'users'
                        ? [{ tenantId: 't1', count: 2, docIds: ['id1', 'id2'] }]
                        : []),
                }),
                dropIndex: async (n) => { dropped.push(n); },
                createIndex: async (spec, opts) => { created.push(opts.name); },
            });

            // 1. Dry run reports duplicate cleanly without calling drop/create and exposes zero ABHA values
            const dryReport = await runAuditAndMigration({ apply: false });
            assert.strictEqual(dryReport.mode, 'DRY_RUN');
            assert.strictEqual(dryReport.safeToApplyUniqueIndexes, false);
            assert.strictEqual(dropped.length, 0);
            assert.strictEqual(created.length, 0);

            // 2. Apply refuses when duplicate group exists
            await assert.rejects(() => runAuditAndMigration({ apply: true }), /Refusing to apply/);

            // 3. Apply succeeds when 0 duplicates exist
            simDup = false;
            const applyReport = await runAuditAndMigration({ apply: true });
            assert.strictEqual(applyReport.mode, 'APPLY');
            assert.strictEqual(applyReport.safeToApplyUniqueIndexes, true);
            assert(dropped.includes('hospitalId_1_abdm.abhaNumber_1'));
            assert(created.includes('unique_hospital_abdm_abhaNumber'));
            assert(created.includes('unique_hospital_abdm_abhaAddress'));
        } finally {
            mongoose.connection.collection = origConnCol;
        }
    });

    // 8. ABHA Service Scope Fix, 60s Cooldown & Max 2 Resends (Mocked Persistence)
    await runTest('ABHA Service', 'startLink MOBILE_OTP uses [abha-login, mobile-verify] and enforces 60s / 2-resend lock', async () => {
        const hospId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        // Stub Hospital, ClinicPatient, AbdmTxn, client cleanly & restore in finally
        const origHospFindOne = Hospital.findOne;
        const origUserFindOne = User.findOne;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnUpsert = AbdmTxn.findOneAndUpdate;
        const origReqLoginOtp = abdmClient.requestLoginOtp;
        const origIsConfigured = abdmClient.isConfigured;

        let capturedLoginArgs = null;
        let fakeTxnDoc = null;

        try {
            abdmClient.isConfigured = () => true;
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', abdm: {} }) }) });
            User.findOne = async (q) => {
                if (q && q.$or) return null; // duplicate check helper -> null
                if (q && q._id && String(q._id) === String(patientId)) {
                    return { _id: patientId, hospitalId: hospId, role: 'patient', abdm: {} };
                }
                return null;
            };
            // Fix User.findOne chain (.select().lean() for dup check vs plain await for patient load)
            User.findOne = (q) => {
                if (q && q.$or) {
                    return { select: () => ({ lean: async () => null }) };
                }
                if (q && q._id && q._id.$ne) {
                    return { select: () => ({ lean: async () => null }) };
                }
                return Promise.resolve({ _id: patientId, hospitalId: hospId, role: 'patient', abdm: {} });
            };
            AbdmTxn.findOne = (q) => {
                if (q && q.txnId && q.flow && !q.hospitalId) {
                    return { select: () => ({ lean: async () => null }) };
                }
                if (q && q.txnId && q.hospitalId) {
                    // For assertAndTrackResend direct await
                    return Promise.resolve(fakeTxnDoc);
                }
                return { sort: () => ({ lean: async () => null }) };
            };
            AbdmTxn.findOneAndUpdate = async (filter, update) => {
                fakeTxnDoc = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), txnId: filter.txnId, flow: filter.flow, ...update.$set });
                fakeTxnDoc.save = async () => fakeTxnDoc;
                return fakeTxnDoc;
            };
            abdmClient.requestLoginOtp = async (args) => {
                capturedLoginArgs = args;
                return { txnId: 'txn-mobile-verify-test', message: 'OTP sent' };
            };

            const r = await abhaService.startLink(hospId, patientId, userId, {
                abhaIdentifier: '91-1234-5678-9012',
                authMethod: 'MOBILE_OTP',
            });
            assert.strictEqual(r.success, true);
            assert.deepStrictEqual(capturedLoginArgs.scope, ['abha-login', 'mobile-verify']);
            assert.strictEqual(capturedLoginArgs.otpSystem, 'abdm');

            // Immediate resend must fail with 60s wait
            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'txn-mobile-verify-test', flow: 'LOGIN', userId }),
                (e) => e.status === 429 && /Please wait \d+ seconds/.test(e.message)
            );

            // Simulate 61s elapsed -> resend #1 & #2 succeed -> resend #3 locks with exact M1 message
            fakeTxnDoc.lastOtpSentAt = new Date(Date.now() - 61000);
            await abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'txn-mobile-verify-test', flow: 'LOGIN', userId });
            assert.strictEqual(fakeTxnDoc.resendCount, 1);

            fakeTxnDoc.lastOtpSentAt = new Date(Date.now() - 61000);
            await abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'txn-mobile-verify-test', flow: 'LOGIN', userId });
            assert.strictEqual(fakeTxnDoc.resendCount, 2);

            fakeTxnDoc.lastOtpSentAt = new Date(Date.now() - 61000);
            await assert.rejects(
                () => abhaService.assertAndTrackResend({ hospitalId: hospId, txnId: 'txn-mobile-verify-test', flow: 'LOGIN', userId }),
                (e) => e.status === 429 && e.message === 'Maximum OTP resend attempts reached. Please try again after 30 mins'
            );
        } finally {
            Hospital.findOne = origHospFindOne;
            User.findOne = origUserFindOne;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.findOneAndUpdate = origTxnUpsert;
            abdmClient.requestLoginOtp = origReqLoginOtp;
            abdmClient.isConfigured = origIsConfigured;
        }
    });

    // 9. Multi-Tenant & RBAC HTTP Verification (Isolated Express App on 127.0.0.1:0)
    await runTest('RBAC & Tenant Isolation', 'HTTP /api/abdm/abha rejects denied roles, enforces cross-tenant block & supports ClinicPatient', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const clinicA = new mongoose.Types.ObjectId();
        const docAId = new mongoose.Types.ObjectId();
        const labUserId = new mongoose.Types.ObjectId();
        const hospBDocId = new mongoose.Types.ObjectId();
        const patAId = new mongoose.Types.ObjectId();
        const clinicPatId = new mongoose.Types.ObjectId();
        const clinicDocId = new mongoose.Types.ObjectId();

        const origUserFindById = User.findById;
        const origUserFindOne = User.findOne;
        const origHospFindById = Hospital.findById;
        const origHospFindOne = Hospital.findOne;
        const origUserUpdateOne = User.updateOne;
        const origCpFindOne = ClinicPatient.findOne;
        const origRoleFindById = Role.findById;
        const origRoleFindOne = Role.findOne;
        const origBlacklistExists = TokenBlacklist.exists;
        const origSessionFindOne = Session.findOne;

        const roleDocId = new mongoose.Types.ObjectId();
        const roleLabId = new mongoose.Types.ObjectId();
        const roleClinicDocId = new mongoose.Types.ObjectId();
        const roleMap = new Map([
            [String(roleDocId), { _id: roleDocId, name: 'doctor', permissions: ['visit_diagnose'], hospitalId: null }],
            [String(roleLabId), { _id: roleLabId, name: 'labtechnician', permissions: ['lab_access'], hospitalId: null }],
            [String(roleClinicDocId), { _id: roleClinicDocId, name: 'clinic doctor', permissions: ['appointment_manage'], hospitalId: clinicA }],
        ]);

        try {
            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = (id) => ({
                select: () => ({ lean: async () => roleMap.get(String(id)) || null }),
                lean: async () => roleMap.get(String(id)) || null,
            });
            Role.findOne = () => ({
                select: () => ({ lean: async () => null }),
                lean: async () => null,
            });

            const userMap = new Map([
                [String(docAId), { _id: docAId, name: 'Dr A', role: roleDocId, hospitalId: hospA, isActive: true, tokenVersion: 0 }],
                [String(labUserId), { _id: labUserId, name: 'Tech A', role: roleLabId, hospitalId: hospA, isActive: true, tokenVersion: 0 }],
                [String(hospBDocId), { _id: hospBDocId, name: 'Dr B', role: roleDocId, hospitalId: hospB, isActive: true, tokenVersion: 0 }],
                [String(clinicDocId), { _id: clinicDocId, name: 'Dr Clinic', role: roleClinicDocId, hospitalId: clinicA, isActive: true, tokenVersion: 0 }],
                [String(patAId), { _id: patAId, name: 'Patient A', role: 'patient', patientId: 'HOPA-M365-001', hospitalId: hospA, isActive: true, abdm: { isVerified: true, status: 'Verified', abhaNumber: '12-3456-7890-1111', abhaAddress: 'pata@sbx' } }],
            ]);

            User.findById = (id) => {
                const record = userMap.get(String(id)) || null;
                return {
                    select: () => ({
                        lean: async () => record,
                    }),
                    lean: async () => record,
                };
            };
            User.findOne = async (q) => {
                if (q && q._id && q.hospitalId) {
                    const u = userMap.get(String(q._id));
                    return (u && String(u.hospitalId) === String(q.hospitalId)) ? u : null;
                }
                return null;
            };
            Hospital.findById = (id) => ({
                select: () => ({
                    lean: async () => {
                        if (String(id) === String(hospA)) return { _id: hospA, name: 'Hosp A', clinicType: 'hospital', isActive: true };
                        if (String(id) === String(hospB)) return { _id: hospB, name: 'Hosp B', clinicType: 'hospital', isActive: true };
                        if (String(id) === String(clinicA)) return { _id: clinicA, name: 'Clinic A', clinicType: 'clinic', isActive: true };
                        return null;
                    },
                }),
            });
            Hospital.findOne = (q) => ({
                select: () => ({
                    lean: async () => {
                        if (String(q._id) === String(hospA)) return { _id: hospA, name: 'Hosp A', clinicType: 'hospital', isActive: true };
                        if (String(q._id) === String(hospB)) return { _id: hospB, name: 'Hosp B', clinicType: 'hospital', isActive: true };
                        if (String(q._id) === String(clinicA)) return { _id: clinicA, name: 'Clinic A', clinicType: 'clinic', isActive: true };
                        return null;
                    },
                }),
            });
            ClinicPatient.findOne = async (q) => {
                if (q && String(q._id) === String(clinicPatId) && String(q.clinicId) === String(clinicA)) {
                    return { _id: clinicPatId, clinicId: clinicA, name: 'Clinic Pat', patientUid: 'CLN-001', abdm: { isVerified: false, status: 'Not Linked' } };
                }
                return null;
            };

            const miniApp = express();
            miniApp.use(express.json());
            miniApp.use('/api/abdm/abha', abhaRoutes);
            const srv = await new Promise((resolve) => {
                const s = miniApp.listen(0, '127.0.0.1', () => resolve(s));
            });
            const baseUrl = `http://127.0.0.1:${srv.address().port}`;

            const signTok = (u) => jwt.sign({ userId: String(u._id), role: u.role, hospitalId: String(u.hospitalId), tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });

            try {
                // 1. Hospital doctor reads own hospital patient ABHA status -> 200 masked
                const okHosp = await axios.get(`${baseUrl}/api/abdm/abha/status/${patAId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(docAId)))}` },
                });
                assert.strictEqual(okHosp.status, 200);
                assert.strictEqual(okHosp.data.abdm.maskedAbhaNumber, '**-****-****-1111');
                assert(!JSON.stringify(okHosp.data).includes('12-3456-7890-1111'), 'Full ABHA number must stay masked in status endpoint');

                // 2. Denied role (labtechnician) -> 403
                const denied = await axios.get(`${baseUrl}/api/abdm/abha/status/${patAId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(labUserId)))}` },
                    validateStatus: () => true,
                });
                assert.strictEqual(denied.status, 403);

                // 3. Cross-tenant doctor (Hospital B) trying Hospital A patient -> 404 (not visible across tenant)
                const cross = await axios.get(`${baseUrl}/api/abdm/abha/status/${patAId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(hospBDocId)))}` },
                    validateStatus: () => true,
                });
                assert.strictEqual(cross.status, 404);

                // 4. Clinic doctor reading own ClinicPatient -> 200 patientType: 'clinic'
                const okClinic = await axios.get(`${baseUrl}/api/abdm/abha/status/${clinicPatId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(clinicDocId)))}` },
                });
                assert.strictEqual(okClinic.status, 200);
                assert.strictEqual(okClinic.data.patientType, 'clinic');

                // 5. Cross-tenant Clinic <-> Hospital isolation -> 404
                const crossClinicFromHosp = await axios.get(`${baseUrl}/api/abdm/abha/status/${clinicPatId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(docAId)))}` },
                    validateStatus: () => true,
                });
                assert.strictEqual(crossClinicFromHosp.status, 404);
                const crossHospFromClinic = await axios.get(`${baseUrl}/api/abdm/abha/status/${patAId}`, {
                    headers: { Authorization: `Bearer ${signTok(userMap.get(String(clinicDocId)))}` },
                    validateStatus: () => true,
                });
                assert.strictEqual(crossHospFromClinic.status, 404);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            User.findById = origUserFindById;
            User.findOne = origUserFindOne;
            User.updateOne = origUserUpdateOne;
            Hospital.findById = origHospFindById;
            Hospital.findOne = origHospFindOne;
            ClinicPatient.findOne = origCpFindOne;
            Role.findById = origRoleFindById;
            Role.findOne = origRoleFindOne;
            TokenBlacklist.exists = origBlacklistExists;
            Session.findOne = origSessionFindOne;
        }
    });

    // 10. Rate Limiter Configuration, Tenant Keys & Multi-Instance Prod Guard Tests
    await runTest('Rate Limiter', 'Tenant-scoped key generator, max 2 resends limiter & multi-instance prod guard work', async () => {
        const key1 = rateLimiter.abdmActorPatientKey({ user: { hospitalId: 'h1', _id: 'u1' }, body: { sessionId: 's1' } });
        const key2 = rateLimiter.abdmActorPatientKey({ user: { hospitalId: 'h2', _id: 'u1' }, body: { sessionId: 's1' } });
        assert.strictEqual(key1, 'h1:u1:s1');
        assert.strictEqual(key2, 'h2:u1:s1');
        assert.notStrictEqual(key1, key2);

        const origNodeEnv = process.env.NODE_ENV;
        const origMulti = process.env.ABDM_MULTI_INSTANCE;
        try {
            process.env.NODE_ENV = 'production';
            process.env.ABDM_MULTI_INSTANCE = 'true';
            assert.throws(() => rateLimiter.validateAbdmRateLimiterConfig(), /Multi-instance production deployment requires a shared ABDM rate-limit store/);
        } finally {
            process.env.NODE_ENV = origNodeEnv;
            process.env.ABDM_MULTI_INSTANCE = origMulti;
        }

        // Verify abdmOtpResendLimiter allows 2 resends then blocks 3rd with exact M1 message
        const appLim = express();
        appLim.post('/resend-test', (req, res, next) => {
            req.user = { _id: 'test-actor', hospitalId: 'hosp-rate-test' };
            req.body = { sessionId: 'sess-rate-1' };
            next();
        }, rateLimiter.abdmOtpResendLimiter, (req, res) => res.json({ success: true }));

        const srv = await new Promise((resolve) => {
            const s = appLim.listen(0, '127.0.0.1', () => resolve(s));
        });
        const base = `http://127.0.0.1:${srv.address().port}`;
        try {
            const r1 = await axios.post(`${base}/resend-test`, {}, { validateStatus: () => true });
            const r2 = await axios.post(`${base}/resend-test`, {}, { validateStatus: () => true });
            const r3 = await axios.post(`${base}/resend-test`, {}, { validateStatus: () => true });
            assert.strictEqual(r1.status, 200);
            assert.strictEqual(r2.status, 200);
            assert.strictEqual(r3.status, 429);
            assert.strictEqual(r3.data.message, 'Maximum OTP resend attempts reached. Please try again after 30 mins');
        } finally {
            await new Promise((resolve) => srv.close(resolve));
        }
    });

    const passed = results.filter((r) => r.passed).length;
    const failed = results.length - passed;
    console.log('\n================================================================');
    console.log(`  PHASE 2 TEST SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${results.length})`);
    console.log('================================================================\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal suite error:', err);
    process.exit(1);
});
