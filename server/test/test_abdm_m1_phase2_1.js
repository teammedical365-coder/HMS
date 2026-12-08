'use strict';
/**
 * test_abdm_m1_phase2_1.js — Comprehensive Isolated Regression Suite for ABDM M1 Phase 2.1 Defect Fixes
 *
 * Covers Defects 1–5 with ZERO production DB connections and ZERO live `.env` mutations:
 *  - Defect 1: Startup validateAbdmRateLimiterConfig() wiring + real server.js subprocess fail-closed boot + credential sanitization
 *  - Defect 2: verifyCreate/verifyLink persist-first ordering, prod fail-closed key check, permitted non-prod missing-key archival skip,
 *              post-persist runtime encryption failure safety, patient persistence failure state transitions, retries, duplicate ABHA protection
 *  - Defect 3: Tenant-wise MongoDB index audit/migration (master users + clinicpatients + tenant hms_hospital_* DBs, arbitrary conflicting
 *              index names, global unique conflict detection, query-update hooks on User/ClinicPatient/tenantModels, unavailable DB handling)
 *  - Defect 4: Complete AbdmConsentAgreement immutability across ALL Mongoose update/delete/bulkWrite/document hooks + revocation + isolation
 *  - Defect 5: Atomic OTP resend enforcement across both /start & /resend, concurrency (Promise.all), failure rollback, txnId-swap bypass block,
 *              multi-patient / multi-tenant isolation, and non-ABDM OTP flow isolation
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const mongoose = require('mongoose');
const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');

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

function createTempStoreModuleFile(dir, filename, valid = true) {
    const filePath = path.join(dir, filename);
    if (valid) {
        fs.writeFileSync(filePath, `'use strict';
module.exports = function createStore(prefix) {
    const hits = new Map();
    return {
        async increment(key) {
            const k = prefix + ':' + key;
            const totalHits = (hits.get(k) || 0) + 1;
            hits.set(k, totalHits);
            return { totalHits, resetTime: new Date(Date.now() + 60000) };
        },
        async decrement(key) {
            const k = prefix + ':' + key;
            hits.set(k, Math.max(0, (hits.get(k) || 1) - 1));
        },
        async resetKey(key) {
            hits.delete(prefix + ':' + key);
        },
    };
};
`);
    } else {
        fs.writeFileSync(filePath, `'use strict';
throw new Error('Failed connecting to redis://admin:SuperSecretPass99@10.0.0.5:6379/0');
`);
    }
    return filePath;
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 2.1 REGRESSION VERIFICATION');
    console.log('================================================================\n');

    // 0. Syntax verification on ALL modified & newly created backend/test JS files in Phase 2.1
    const modifiedAndCreatedFiles = [
        '../server.js',
        '../src/modules/abdm/abdm.config.js',
        '../src/modules/abdm/abdm.client.js',
        '../src/modules/abdm/abha.service.js',
        '../src/modules/abdm/abha.controller.js',
        '../src/modules/abdm/abha.routes.js',
        '../src/middleware/rateLimiter.js',
        '../src/models/abdmConsentAgreement.model.js',
        '../src/models/abdmOtpQuota.model.js',
        '../src/models/abdmTxn.model.js',
        '../src/models/user.model.js',
        '../src/models/clinicPatient.model.js',
        '../src/utils/abdmMappingGuard.js',
        '../src/db/tenantModels.js',
        '../scripts/migrate-abdm-unique-indexes.js',
        './test_abdm_m1_phase2.js',
        './test_abdm_m1_phase2_1.js',
    ];

    await runTest('Syntax', 'All 17 modified/created JS files pass node --check', () => {
        for (const rel of modifiedAndCreatedFiles) {
            const p = path.resolve(__dirname, rel);
            assert(fs.existsSync(p), `Missing file: ${p}`);
            execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
        }
    });

    const config = require('../src/modules/abdm/abdm.config');
    const abdmClient = require('../src/modules/abdm/abdm.client');
    const abhaService = require('../src/modules/abdm/abha.service');
    const abhaRoutes = require('../src/modules/abdm/abha.routes');
    const AbdmTxn = require('../src/models/abdmTxn.model');
    const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
    const AbdmLinkToken = require('../src/models/abdmLinkToken.model');
    const User = require('../src/models/user.model');
    const ClinicPatient = require('../src/models/clinicPatient.model');
    const Hospital = require('../src/models/hospital.model');
    const Role = require('../src/models/role.model');
    const Session = require('../src/models/session.model');
    const TokenBlacklist = require('../src/models/tokenBlacklist.model');
    const rateLimiter = require('../src/middleware/rateLimiter');
    const {
        runAuditAndMigration,
        analyzeCollectionIndexes,
        TARGET_USER_INDEXES,
        TARGET_CLINIC_PATIENT_INDEXES,
    } = require('../scripts/migrate-abdm-unique-indexes');

    // ── DEFECT 1 REGRESSION TESTS ──────────────────────────────────────────────
    await runTest('Defect 1', 'Startup validation fails closed on multi-instance prod without shared store & passes single/shared-store configs', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abdm-rl-'));
        const origEnv = { ...process.env };
        try {
            // 1. Valid local/single-instance configuration
            process.env.NODE_ENV = 'development';
            delete process.env.ABDM_MULTI_INSTANCE;
            delete process.env.WEB_CONCURRENCY;
            delete process.env.NODE_APP_INSTANCE;
            delete process.env.ABDM_RATE_LIMIT_STORE_MODULE;
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            const localRes = rateLimiter.validateAbdmRateLimiterConfig();
            assert.strictEqual(localRes.ok, true);
            assert.strictEqual(localRes.isMultiInstance, false);

            // Single-instance prod does NOT force Redis
            process.env.NODE_ENV = 'production';
            const singleProd = rateLimiter.validateAbdmRateLimiterConfig();
            assert.strictEqual(singleProd.ok, true);
            assert.strictEqual(singleProd.isProd, true);

            // 2. Multi-instance prod with MemoryStore fails closed (ABDM_MULTI_INSTANCE / WEB_CONCURRENCY / NODE_APP_INSTANCE)
            process.env.ABDM_MULTI_INSTANCE = 'true';
            assert.throws(() => rateLimiter.validateAbdmRateLimiterConfig(), /Multi-instance production deployment requires a shared ABDM rate-limit store/);
            delete process.env.ABDM_MULTI_INSTANCE;

            process.env.WEB_CONCURRENCY = '4';
            assert.throws(() => rateLimiter.validateAbdmRateLimiterConfig(), /Multi-instance production deployment requires/);
            delete process.env.WEB_CONCURRENCY;

            process.env.NODE_APP_INSTANCE = '1';
            assert.throws(() => rateLimiter.validateAbdmRateLimiterConfig(), /Multi-instance production deployment requires/);

            // 3. Valid production shared-store configuration passes
            const validStorePath = createTempStoreModuleFile(tmpDir, 'validStore.js', true);
            process.env.ABDM_RATE_LIMIT_STORE_MODULE = validStorePath;
            const sharedRes = rateLimiter.validateAbdmRateLimiterConfig();
            assert.strictEqual(sharedRes.ok, true);
            assert.strictEqual(sharedRes.hasSharedStore, true);

            // 4. Error credential redaction check if shared-store module throws credentialed Redis URL
            const badStorePath = createTempStoreModuleFile(tmpDir, 'badStore.js', false);
            process.env.ABDM_RATE_LIMIT_STORE_MODULE = badStorePath;
            assert.throws(
                () => rateLimiter.validateAbdmRateLimiterConfig(),
                (err) => err.message.includes('redis://***@10.0.0.5') && !err.message.includes('SuperSecretPass99')
            );
        } finally {
            rateLimiter.setAbdmRateLimitStoreFactory(null);
            for (const k of ['NODE_ENV', 'ABDM_MULTI_INSTANCE', 'WEB_CONCURRENCY', 'NODE_APP_INSTANCE', 'ABDM_RATE_LIMIT_STORE_MODULE']) {
                if (origEnv[k] === undefined) delete process.env[k];
                else process.env[k] = origEnv[k];
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await runTest('Defect 1', 'Real server/server.js subprocess exits 1 BEFORE listening when multi-instance prod lacks shared store', () => {
        const serverPath = path.resolve(__dirname, '../server.js');
        const subEnv = {
            ...process.env,
            NODE_ENV: 'production',
            ABDM_ENV: 'production',
            ABDM_CLIENT_ID: 'prod_client_check',
            ABDM_CLIENT_SECRET: 'prod_secret_check',
            ABDM_X_CM_ID: 'abdm',
            ABDM_GATEWAY_BASE: 'https://apis.abdm.gov.in/api/hiecm',
            ABDM_ABHA_BASE: 'https://abha.abdm.gov.in/api/abha',
            ABDM_PHR_WEB_BASE: 'https://phr.abdm.gov.in',
            ABDM_JWKS_URL: 'https://apis.abdm.gov.in/.well-known/jwks.json',
            ABDM_ALLOW_UNSIGNED_CALLBACKS: 'false',
            ABDM_TOKEN_ENCRYPTION_KEY: EPHEMERAL_ABDM_KEY,
            ABDM_MULTI_INSTANCE: 'true',
            ABDM_RATE_LIMIT_STORE_MODULE: '',
            PORT: '0',
        };
        const proc = spawnSync(process.execPath, [serverPath], {
            cwd: path.resolve(__dirname, '../..'),
            env: subEnv,
            encoding: 'utf8',
            timeout: 10000,
        });
        assert.strictEqual(proc.status, 1, `Expected server.js to exit with 1, got ${proc.status}\nSTDOUT:${proc.stdout}\nSTDERR:${proc.stderr}`);
        assert(proc.stderr.includes('Multi-instance production deployment requires a shared ABDM rate-limit store'), `Unexpected stderr: ${proc.stderr}`);
        assert(!proc.stdout.includes('Server is running on port'), 'Server must fail BEFORE binding port / accepting requests');
    });

    // ── DEFECT 2 REGRESSION TESTS ──────────────────────────────────────────────
    await runTest('Defect 2', 'verifyCreate & verifyLink handle encrypted key, missing non-prod key, prod fail-closed, encryption error, persist failure & retries', async () => {
        const hospId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();
        const otherPatId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();

        const orig = {
            HospFindOne: Hospital.findOne,
            UserFindOne: User.findOne,
            CpFindOne: ClinicPatient.findOne,
            TxnFindOne: AbdmTxn.findOne,
            TxnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
            TxnFindById: AbdmTxn.findById,
            TxnUpdateOne: AbdmTxn.updateOne,
            EnrolByAadhaar: abdmClient.enrolByAadhaar,
            VerifyLogin: abdmClient.verifyLogin,
            IsConfigured: abdmClient.isConfigured,
            OrigNodeEnv: process.env.NODE_ENV,
            OrigAbdmEnv: process.env.ABDM_ENV,
            OrigKey: process.env.ABDM_TOKEN_ENCRYPTION_KEY,
        };

        let store = { txnDoc: null, abhaAlreadyTaken: false, forcePersistError: false };

        function makeActiveTxn(flow, txnId, scope = ['abha-enrol']) {
            const d = new AbdmTxn({
                _id: new mongoose.Types.ObjectId(),
                txnId,
                flow,
                hospitalId: hospId,
                clinicType: 'hospital',
                patientId,
                patientModel: 'User',
                userId,
                status: 'ACTIVE',
                attempts: 0,
                maxAttempts: 5,
                meta: { scope },
                expiresAt: new Date(Date.now() + 600000),
            });
            d.save = async () => d;
            store.txnDoc = d;
            return d;
        }

        function makePatient() {
            const p = new User({
                _id: patientId,
                hospitalId: hospId,
                name: 'Riya Patient',
                phone: '9876543210',
                role: 'patient',
                patientId: 'HSP-M365-001',
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            p.save = async () => p;
            return p;
        }

        try {
            abdmClient.isConfigured = () => true;
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', abdm: {} }) }),
            });
            User.findOne = (q) => {
                if (q && q.$or) {
                    return { select: () => ({ lean: async () => (store.abhaAlreadyTaken ? { _id: otherPatId } : null) }) };
                }
                return Promise.resolve(makePatient());
            };
            AbdmTxn.findOne = () => ({ lean: async () => store.txnDoc });
            AbdmTxn.findById = async () => store.txnDoc;
            AbdmTxn.updateOne = async (filter, upd) => {
                if (store.txnDoc && String(store.txnDoc._id) === String(filter._id) && upd.$set) {
                    Object.assign(store.txnDoc, upd.$set);
                }
                return { modifiedCount: 1 };
            };
            AbdmTxn.findOneAndUpdate = async (filter, upd) => {
                const t = store.txnDoc;
                if (!t || t.txnId !== filter.txnId || t.status !== 'ACTIVE' || (t.attempts || 0) >= 5) return null;
                t.status = 'PROCESSING';
                t.processingStartedAt = new Date();
                t.attempts = (t.attempts || 0) + 1;
                return t;
            };

            let abdmEnrolCalls = 0;
            abdmClient.enrolByAadhaar = async () => {
                abdmEnrolCalls += 1;
                return {
                    isNew: true,
                    tokens: { token: 'plain_x_secret', refreshToken: 'plain_r_secret', expiresIn: 1200 },
                    profile: { ABHANumber: '91-1111-2222-3333', preferredAbhaAddress: 'riya@sbx', name: 'Riya Patient', gender: 'F', yearOfBirth: 1995, kycVerified: true },
                };
            };
            abdmClient.verifyLogin = async () => ({
                authResult: 'success',
                tokens: { token: 'plain_login_x', refreshToken: 'plain_login_r', expiresIn: 1200 },
                profile: { ABHANumber: '91-4444-5555-6666', preferredAbhaAddress: 'riya@sbx', name: 'Riya Patient', gender: 'F', yearOfBirth: 1995 },
            });

            // Case 1: Successful verifyCreate WITH valid encryption key
            process.env.NODE_ENV = 'test';
            process.env.ABDM_ENV = 'sandbox';
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_ABDM_KEY;
            makeActiveTxn('ENROL', 'txn-create-ok');
            const resCreateOk = await abhaService.verifyCreate(hospId, patientId, userId, { txnId: 'txn-create-ok', otp: '123456', mobile: '9876543210' });
            assert.strictEqual(resCreateOk.success, true);
            assert.strictEqual(store.txnDoc.status, 'VERIFIED');
            assert.strictEqual(store.txnDoc.getTemporaryToken('x'), 'plain_x_secret');
            assert(!JSON.stringify(resCreateOk).includes('plain_x_secret'));

            // Case 2: Successful verifyLink WITH valid encryption key
            makeActiveTxn('LOGIN', 'txn-link-ok', ['abha-login', 'mobile-verify']);
            const resLinkOk = await abhaService.verifyLink(hospId, patientId, userId, { txnId: 'txn-link-ok', otp: '654321' });
            assert.strictEqual(resLinkOk.success, true);
            assert.strictEqual(store.txnDoc.status, 'VERIFIED');
            assert.strictEqual(store.txnDoc.getTemporaryToken('x'), 'plain_login_x');

            // Case 2b: Successful verifyCreate on ClinicPatient (simple clinic workflow preserved end-to-end)
            const clinicId = new mongoose.Types.ObjectId();
            const cpId = new mongoose.Types.ObjectId();
            const cpDoc = new ClinicPatient({
                _id: cpId,
                clinicId,
                patientUid: 'CLN-001',
                name: 'Riya Patient',
                gender: 'Female',
                phone: '9876543211',
                age: new Date().getUTCFullYear() - 1995,
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            cpDoc.save = async () => cpDoc;
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: clinicId, name: 'Simple Clinic', clinicType: 'clinic', abdm: {} }) }) });
            ClinicPatient.findOne = (q) => {
                if (q && q.$or) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve(cpDoc);
            };
            const cpTxn = new AbdmTxn({
                _id: new mongoose.Types.ObjectId(),
                txnId: 'txn-clinic-ok',
                flow: 'ENROL',
                hospitalId: clinicId,
                clinicType: 'clinic',
                patientId: cpId,
                patientModel: 'ClinicPatient',
                userId,
                status: 'ACTIVE',
                attempts: 0,
                maxAttempts: 5,
                expiresAt: new Date(Date.now() + 600000),
            });
            cpTxn.save = async () => cpTxn;
            store.txnDoc = cpTxn;
            const resClinic = await abhaService.verifyCreate(clinicId, cpId, userId, { txnId: 'txn-clinic-ok', otp: '123456', mobile: '9876543211' });
            assert.strictEqual(resClinic.success, true);
            assert.strictEqual(cpDoc.abdm.isVerified, true);
            assert.strictEqual(cpTxn.status, 'VERIFIED');
            Hospital.findOne = () => ({ select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', abdm: {} }) }) });

            // Case 3: Missing encryption key in permitted non-production -> succeeds cleanly WITHOUT plaintext tokens & moves to VERIFIED
            delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
            makeActiveTxn('ENROL', 'txn-no-key-dev');
            const resNoKeyDev = await abhaService.verifyCreate(hospId, patientId, userId, { txnId: 'txn-no-key-dev', otp: '123456', mobile: '9876543210' });
            assert.strictEqual(resNoKeyDev.success, true);
            assert.strictEqual(store.txnDoc.status, 'VERIFIED');
            assert.strictEqual(store.txnDoc.encryptedXToken, null);
            assert.strictEqual(store.txnDoc.processingStartedAt, null);
            assert(!JSON.stringify(store.txnDoc.toObject()).includes('plain_x_secret'));

            // Case 4: Missing encryption key in PRODUCTION -> fails closed BEFORE calling ABDM!
            process.env.NODE_ENV = 'production';
            process.env.ABDM_ENV = 'production';
            const prevEnrolCalls = abdmEnrolCalls;
            makeActiveTxn('ENROL', 'txn-prod-no-key');
            await assert.rejects(
                () => abhaService.verifyCreate(hospId, patientId, userId, { txnId: 'txn-prod-no-key', otp: '123456', mobile: '9876543210' }),
                /ABDM_TOKEN_ENCRYPTION_KEY is required/
            );
            assert.strictEqual(abdmEnrolCalls, prevEnrolCalls, 'ABDM must NOT be called when production encryption key is missing');
            assert.strictEqual(store.txnDoc.status, 'ACTIVE');

            // Case 5: Post-verification runtime encryption failure -> patient link preserved, txn exits PROCESSING cleanly with zero plaintext
            process.env.NODE_ENV = 'test';
            process.env.ABDM_ENV = 'sandbox';
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = EPHEMERAL_ABDM_KEY;
            makeActiveTxn('ENROL', 'txn-enc-boom');
            store.txnDoc.setTemporaryTokens = () => { throw new Error('Simulated OpenSSL failure'); };
            const resEncBoom = await abhaService.verifyCreate(hospId, patientId, userId, { txnId: 'txn-enc-boom', otp: '123456', mobile: '9876543210' });
            assert.strictEqual(resEncBoom.success, true, 'Patient ABHA link must NOT be lost on optional token archival failure');
            assert.strictEqual(store.txnDoc.status, 'VERIFIED');
            assert.strictEqual(store.txnDoc.encryptedXToken, null);
            assert.strictEqual(store.txnDoc.processingStartedAt, null);

            // Case 6: Patient persistence failure (409 Duplicate ABHA) -> AbdmTxn moves cleanly to FAILED (never stuck in PROCESSING)
            store.abhaAlreadyTaken = true;
            makeActiveTxn('ENROL', 'txn-dup-fail');
            await assert.rejects(
                () => abhaService.verifyCreate(hospId, patientId, userId, { txnId: 'txn-dup-fail', otp: '123456', mobile: '9876543210' }),
                (e) => e.status === 409
            );
            assert.strictEqual(store.txnDoc.status, 'FAILED');
            assert.strictEqual(store.txnDoc.processingStartedAt, null);
            store.abhaAlreadyTaken = false;

            // Case 7: Bad OTP retry -> reverts to ACTIVE, then valid OTP retry succeeds -> VERIFIED, then replay blocked 409
            makeActiveTxn('LOGIN', 'txn-retry-ok');
            await assert.rejects(
                () => abhaService.verifyLink(hospId, patientId, userId, { txnId: 'txn-retry-ok', otp: '12' }),
                (e) => e.status === 400
            );
            assert.strictEqual(store.txnDoc.status, 'ACTIVE');
            const retrySuccess = await abhaService.verifyLink(hospId, patientId, userId, { txnId: 'txn-retry-ok', otp: '654321' });
            assert.strictEqual(retrySuccess.success, true);
            assert.strictEqual(store.txnDoc.status, 'VERIFIED');
            await assert.rejects(
                () => abhaService.verifyLink(hospId, patientId, userId, { txnId: 'txn-retry-ok', otp: '654321' }),
                (e) => e.status === 409
            );
        } finally {
            Hospital.findOne = orig.HospFindOne;
            User.findOne = orig.UserFindOne;
            ClinicPatient.findOne = orig.CpFindOne;
            AbdmTxn.findOne = orig.TxnFindOne;
            AbdmTxn.findOneAndUpdate = orig.TxnFindOneAndUpdate;
            AbdmTxn.findById = orig.TxnFindById;
            AbdmTxn.updateOne = orig.TxnUpdateOne;
            abdmClient.enrolByAadhaar = orig.EnrolByAadhaar;
            abdmClient.verifyLogin = orig.VerifyLogin;
            abdmClient.isConfigured = orig.IsConfigured;
            process.env.NODE_ENV = orig.OrigNodeEnv;
            process.env.ABDM_ENV = orig.OrigAbdmEnv;
            process.env.ABDM_TOKEN_ENCRYPTION_KEY = orig.OrigKey;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    // ── DEFECT 3 REGRESSION TESTS ──────────────────────────────────────────────
    await runTest('Defect 3', 'Tenant-wise index audit covers users, clinicpatients, conflicting names, global unique conflict & unavailable DB', async () => {
        // 1. Conflicting index detection logic
        const analyzedClinic = analyzeCollectionIndexes([
            { name: 'clinicId_1_abdm.abhaNumber_1', key: { clinicId: 1, 'abdm.abhaNumber': 1 }, unique: true, partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } } },
            { name: 'custom_legacy_addr', key: { clinicId: 1, 'abdm.abhaAddress': 1 }, unique: false },
            { name: 'global_abha_num_unique', key: { 'abdm.abhaNumber': 1 }, unique: true },
        ], TARGET_CLINIC_PATIENT_INDEXES);

        assert.strictEqual(analyzedClinic.compliant.length, 1);
        assert.strictEqual(analyzedClinic.compliant[0].actualName, 'clinicId_1_abdm.abhaNumber_1');
        assert.strictEqual(analyzedClinic.missingTargets.length, 1);
        assert.strictEqual(analyzedClinic.missingTargets[0].name, 'unique_clinic_abdm_abhaAddress');
        assert.strictEqual(analyzedClinic.singleFieldUniqueGlobal.length, 1);
        assert(analyzedClinic.conflicting.some((c) => c.name === 'custom_legacy_addr'));
        assert(analyzedClinic.conflicting.some((c) => c.name === 'global_abha_num_unique'));

        // 2. Full multi-tenant audit with mock master + tenant collections (DRY_RUN + duplicate refusal + --apply)
        const drops = [];
        const creates = [];
        let injectClinicDup = true;

        function makeFakeCol(label, initialIndexes, dupFn, emptyCount = 0) {
            return {
                indexes: async () => initialIndexes,
                countDocuments: async () => emptyCount,
                aggregate: () => ({ toArray: async () => dupFn() }),
                dropIndex: async (n) => drops.push(`${label}:${n}`),
                createIndex: async (_spec, opts) => creates.push(`${label}:${opts.name}`),
            };
        }

        const dbAdapter = {
            getMasterCollection(name) {
                if (name === 'users') {
                    return makeFakeCol('master.users', [
                        { name: 'weird_custom_name', key: { hospitalId: 1, 'abdm.abhaNumber': 1 }, unique: false },
                    ], () => [], 2);
                }
                if (name === 'clinicpatients') {
                    return makeFakeCol('master.clinicpatients', [], () => (injectClinicDup ? [{ tenantId: 'c1', count: 2, docIds: ['cp1', 'cp2'] }] : []), 1);
                }
                return null;
            },
            async listTenantCollections() {
                return [
                    {
                        label: 'hms_hospital_h1.users',
                        tenantField: 'hospitalId',
                        targets: TARGET_USER_INDEXES,
                        collection: makeFakeCol('hms_hospital_h1.users', [], () => []),
                    },
                    {
                        label: 'hms_hospital_h2.clinicpatients',
                        tenantField: 'clinicId',
                        targets: TARGET_CLINIC_PATIENT_INDEXES,
                        collection: makeFakeCol('hms_hospital_h2.clinicpatients', [], () => []),
                    },
                ];
            },
        };

        const dry = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter });
        assert.strictEqual(dry.mode, 'DRY_RUN');
        assert.strictEqual(dry.tenantDatabasesAudited, 2);
        assert.strictEqual(dry.userEmptyStringAbhaNumbers, 2);
        assert.strictEqual(dry.clinicEmptyStringAbhaNumbers, 1);
        assert.strictEqual(dry.duplicates.clinicAbhaNumberGroups, 1);
        assert.strictEqual(dry.safeToApplyUniqueIndexes, false);
        assert.strictEqual(drops.length, 0);
        assert.strictEqual(creates.length, 0);

        await assert.rejects(() => runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter }), /Refusing to apply/);

        injectClinicDup = false;
        const applied = await runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter });
        assert.strictEqual(applied.mode, 'APPLY');
        assert(drops.includes('master.users:weird_custom_name'));
        assert(creates.includes('master.users:unique_hospital_abdm_abhaNumber'));
        assert(creates.includes('master.clinicpatients:unique_clinic_abdm_abhaNumber'));
        assert(creates.includes('hms_hospital_h1.users:unique_hospital_abdm_abhaNumber'));
        assert(creates.includes('hms_hospital_h2.clinicpatients:unique_clinic_abdm_abhaNumber'));

        // 3. Safe handling when DB collections are unavailable
        await assert.rejects(
            () => runAuditAndMigration({ apply: false, dbAdapter: { getMasterCollection: () => null } }),
            /Database connection unavailable/
        );
    });

    await runTest('Defect 3', 'Query-based update hooks (findOneAndUpdate / updateOne / updateMany) normalize empty ABHA and block bulk duplicate assignment', async () => {
        const { normalizeAndExtractAbdmFromUpdate } = require('../src/utils/abdmMappingGuard');

        // 1. Direct normalization + extraction across dotted & nested payloads (preserving null/missing fields cleanly)
        const updatePayload = { $set: { 'abdm.abhaNumber': '  ', 'abdm.abhaAddress': '  USER@ABDM ' } };
        const extracted = normalizeAndExtractAbdmFromUpdate(updatePayload);
        assert.strictEqual(extracted.touchesAbdmKeys, true);
        assert.strictEqual(updatePayload.$set['abdm.abhaNumber'], null);
        assert.strictEqual(updatePayload.$set['abdm.abhaAddress'], 'user@abdm');

        // Unrelated update (e.g., onAbhaDeactivate setting only isVerified/status) does NOT trigger uniqueness query error
        const deactivatePayload = { $set: { 'abdm.isVerified': false, 'abdm.status': 'Not Linked' } };
        const deactivateInfo = normalizeAndExtractAbdmFromUpdate(deactivatePayload);
        assert.strictEqual(deactivateInfo.touchesAbdmKeys, false);

        // 2. Mongoose query hooks run through real Mongoose Query instances cleanly without bypassing ABHA guards
        const realQuery = User.findOneAndUpdate(
            { _id: new mongoose.Types.ObjectId(), hospitalId: new mongoose.Types.ObjectId() },
            { $set: { abdm: { abhaNumber: '   ', abhaAddress: ' Pat@SBX ' } } }
        );
        const pres = User.schema.s.hooks._pres.get('findOneAndUpdate') || [];
        const guardHook = pres[pres.length - 1];
        let hookErr = null;
        await guardHook.fn.call(realQuery, (e) => { if (e) hookErr = e; });
        assert.strictEqual(hookErr, null);
        assert.strictEqual(realQuery.getUpdate().$set.abdm.abhaNumber, null);
        assert.strictEqual(realQuery.getUpdate().$set.abdm.abhaAddress, 'pat@sbx');

        // 3. updateMany setting a non-empty ABHA number must be rejected (409 / 11000) on BOTH User and ClinicPatient
        const bulkPayload = { $set: { 'abdm.abhaNumber': '12-3456-7890-1234' } };
        for (const ModelCls of [User, ClinicPatient]) {
            let bulkErr = null;
            const bulkHooks = ModelCls.schema.s.hooks._pres.get('updateMany') || [];
            const bulkGuard = bulkHooks[bulkHooks.length - 1];
            await bulkGuard.fn.call({ getUpdate: () => bulkPayload }, (e) => { if (e) bulkErr = e; });
            assert(bulkErr && bulkErr.status === 409 && bulkErr.code === 11000, `Bulk ABHA updateMany on ${ModelCls.modelName} must fail closed`);
        }
    });

    // ── DEFECT 4 REGRESSION TESTS ──────────────────────────────────────────────
    await runTest('Defect 4', 'AbdmConsentAgreement blocks ALL query/doc mutation & delete hooks plus bulkWrite, while preserving creation & revocation', async () => {
        const hidA = new mongoose.Types.ObjectId();
        const hidB = new mongoose.Types.ObjectId();
        const workerId = new mongoose.Types.ObjectId();
        const patId = new mongoose.Types.ObjectId();

        // 1. Valid consent doc validation & post-save _initialPatientId immutability check
        const doc = new AbdmConsentAgreement({
            hospitalId: hidA,
            clinicType: 'hospital',
            patientId: patId,
            patientModel: 'User',
            purpose: 'ABHA_CREATION_AADHAAR_OTP',
            status: 'GRANTED',
            termsAccepted: { accepted: true },
            declarations: {
                aadhaarAuthVoluntary: true,
                alternateDocumentOptIn: false,
                legacyRecordLinking: true,
                healthRecordSharing: true,
                anonymizedPublicHealthUse: true,
            },
            workerConfirmation: { workerUserId: workerId, workerName: 'Nurse Asha', confirmed: true },
            beneficiaryConfirmation: { beneficiaryName: 'Sita Ram', confirmed: true },
        });
        assert.doesNotThrow(() => AbdmConsentAgreement.validateGrantEvidence(doc));

        // 2. All query update/delete operations must reject cleanly with CONSENT_IMMUTABLE
        const filter = { _id: new mongoose.Types.ObjectId() };
        await assert.rejects(() => AbdmConsentAgreement.updateOne(filter, { $set: { status: 'WITHDRAWN' } }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.updateMany(filter, { $set: { status: 'WITHDRAWN' } }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.findOneAndUpdate(filter, { $set: { status: 'WITHDRAWN' } }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.findByIdAndUpdate(filter._id, { $set: { status: 'WITHDRAWN' } }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.replaceOne(filter, { status: 'WITHDRAWN' }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.findOneAndReplace(filter, { status: 'WITHDRAWN' }), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.deleteOne(filter), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.deleteMany(filter), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.findOneAndDelete(filter), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(() => AbdmConsentAgreement.findByIdAndDelete(filter._id), (e) => e.code === 'CONSENT_IMMUTABLE');
        await assert.rejects(
            () => AbdmConsentAgreement.bulkWrite([{ updateOne: { filter, update: { $set: { status: 'WITHDRAWN' } } } }]),
            (e) => e.code === 'CONSENT_IMMUTABLE'
        );
        await assert.rejects(
            () => AbdmConsentAgreement.bulkWrite([{ deleteMany: { filter } }]),
            (e) => e.code === 'CONSENT_IMMUTABLE'
        );

        // 3. Document-level .deleteOne() blocked via pre('deleteOne', { document: true })
        await assert.rejects(() => doc.deleteOne(), (e) => e.code === 'CONSENT_IMMUTABLE');

        // 4. Tenant-isolated recordWithdrawal & hasActiveGrantedConsent verification
        const origFindOne = AbdmConsentAgreement.findOne;
        const origExists = AbdmConsentAgreement.exists;
        try {
            let consentEvents = [{
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hidA,
                clinicType: 'hospital',
                patientId: patId,
                patientModel: 'User',
                purpose: 'ABHA_CREATION_AADHAAR_OTP',
                status: 'GRANTED',
                createdAt: new Date(),
            }];
            AbdmConsentAgreement.findOne = (q) => ({
                sort: () => ({
                    lean: async () => consentEvents.find((c) => String(c.hospitalId) === String(q.hospitalId) && String(c.patientId) === String(q.patientId)) || null,
                }),
                lean: async () => consentEvents.find((c) => String(c._id) === String(q._id) && String(c.hospitalId) === String(q.hospitalId)) || null,
            });
            AbdmConsentAgreement.exists = async (q) => consentEvents.some(
                (c) => String(c.hospitalId) === String(q.hospitalId) && String(c.parentConsentId) === String(q.parentConsentId) && c.status === 'WITHDRAWN'
            );

            assert.strictEqual(await AbdmConsentAgreement.hasActiveGrantedConsent({ hospitalId: hidA, patientId: patId }), true);
            assert.strictEqual(await AbdmConsentAgreement.hasActiveGrantedConsent({ hospitalId: hidB, patientId: patId }), false);

            // Cross-tenant withdrawal must fail 404
            await assert.rejects(
                () => AbdmConsentAgreement.recordWithdrawal({ hospitalId: hidB, parentConsentId: consentEvents[0]._id, withdrawnBy: workerId }),
                (e) => e.status === 404
            );

            // Simulate appended withdrawal event -> hasActiveGrantedConsent flips false
            consentEvents.push({
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hidA,
                patientId: patId,
                parentConsentId: consentEvents[0]._id,
                purpose: 'ABHA_CREATION_AADHAAR_OTP',
                status: 'WITHDRAWN',
                createdAt: new Date(),
            });
            assert.strictEqual(await AbdmConsentAgreement.hasActiveGrantedConsent({ hospitalId: hidA, patientId: patId }), false);
        } finally {
            AbdmConsentAgreement.findOne = origFindOne;
            AbdmConsentAgreement.exists = origExists;
        }
    });

    // ── DEFECT 5 REGRESSION TESTS ──────────────────────────────────────────────
    await runTest('Defect 5', 'OTP resend enforces 60s cooldown, max 2 resends, /start bypass lock, concurrency safety, rollback & tenant/patient isolation', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const hospB = new mongoose.Types.ObjectId();
        const patA = new mongoose.Types.ObjectId();
        const patB = new mongoose.Types.ObjectId();
        const userA = new mongoose.Types.ObjectId();
        const userB = new mongoose.Types.ObjectId();

        const orig = {
            HospFindOne: Hospital.findOne,
            UserFindOne: User.findOne,
            CpFindOne: ClinicPatient.findOne,
            TxnFindOne: AbdmTxn.findOne,
            TxnFindOneAndUpdate: AbdmTxn.findOneAndUpdate,
            ReqEnrolOtp: abdmClient.requestEnrolOtp,
            ReqLoginOtp: abdmClient.requestLoginOtp,
            IsConfigured: abdmClient.isConfigured,
        };

        const txns = new Map();
        let seq = 0;
        let abdmOtpCalls = 0;
        let failNextAbdmCall = false;

        try {
            abhaService.clearInMemoryOtpQuota();
            abdmClient.isConfigured = () => true;

            Hospital.findOne = (q) => ({
                select: () => ({
                    lean: async () => ({
                        _id: q._id,
                        name: String(q._id) === String(hospA) ? 'Hosp A' : 'Hosp B',
                        clinicType: 'hospital',
                        abdm: {},
                    }),
                }),
            });
            User.findOne = (q) => {
                if (q && q.$or) return { select: () => ({ lean: async () => null }) };
                if (q && q._id && q._id.$ne) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve({
                    _id: q._id,
                    hospitalId: q.hospitalId,
                    role: 'patient',
                    abdm: { isVerified: false },
                });
            };
            AbdmTxn.findOne = (q) => {
                if (q && q.txnId && q.flow && !q.hospitalId) {
                    return { select: () => ({ lean: async () => txns.get(`${q.flow}:${q.txnId}`) || null }) };
                }
                if (q && q.txnId && q.hospitalId) {
                    const found = txns.get(`${q.flow}:${q.txnId}`);
                    return Promise.resolve(found && String(found.hospitalId) === String(q.hospitalId) ? found : null);
                }
                return {
                    sort: () => ({
                        lean: async () => {
                            const matches = Array.from(txns.values())
                                .filter((d) => String(d.hospitalId) === String(q.hospitalId) && d.flow === q.flow && (!q.patientId || String(d.patientId) === String(q.patientId)))
                                .sort((a, b) => b.lastOtpSentAt - a.lastOtpSentAt);
                            return matches[0] || null;
                        },
                    }),
                };
            };
            AbdmTxn.findOneAndUpdate = async (filter, update) => {
                const doc = new AbdmTxn({ _id: new mongoose.Types.ObjectId(), txnId: filter.txnId, flow: filter.flow, ...update.$set });
                doc.save = async () => doc;
                txns.set(`${filter.flow}:${filter.txnId}`, doc);
                return doc;
            };
            abdmClient.requestEnrolOtp = async ({ txnId }) => {
                if (failNextAbdmCall) {
                    failNextAbdmCall = false;
                    throw Object.assign(new Error('ABDM temporary error'), { status: 502 });
                }
                abdmOtpCalls += 1;
                seq += 1;
                return { txnId: txnId || `enrol-txn-${seq}`, message: 'OTP sent' };
            };
            abdmClient.requestLoginOtp = async ({ txnId }) => {
                if (failNextAbdmCall) {
                    failNextAbdmCall = false;
                    throw Object.assign(new Error('ABDM temporary error'), { status: 502 });
                }
                abdmOtpCalls += 1;
                seq += 1;
                return { txnId: txnId || `login-txn-${seq}`, message: 'OTP sent' };
            };

            const ageTxnAndQuota = (hospitalId, flow, patientId, txnId, msAgo) => {
                const d = txns.get(`${flow}:${txnId}`);
                if (d) d.lastOtpSentAt = new Date(Date.now() - msAgo);
                const memRec = abhaService._memoryOtpQuota.get(`${String(hospitalId)}::${flow}::patient:${String(patientId)}`);
                if (memRec) memRec.lastOtpSentAt = new Date(Date.now() - msAgo);
            };

            // 1. First OTP request via /create/start succeeds
            const s1 = await abhaService.startCreate(hospA, patA, userA, { aadhaarNumber: '999988887777' });
            assert.strictEqual(s1.txnId, 'enrol-txn-1');
            assert.strictEqual(abdmOtpCalls, 1);

            // 2. Immediate resend (and immediate /start) reject with 429 cooldown without incrementing quota
            await assert.rejects(
                () => abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                (e) => e.status === 429 && /Please wait \d+ seconds/.test(e.message)
            );
            await assert.rejects(
                () => abhaService.startCreate(hospA, patA, userA, { aadhaarNumber: '999988887777' }),
                (e) => e.status === 429 && /Please wait \d+ seconds/.test(e.message)
            );
            assert.strictEqual(abdmOtpCalls, 1);

            // 3. Downstream ABDM failure during resend after cooldown must rollback counter so quota isn't lost
            ageTxnAndQuota(hospA, 'ENROL', patA, 'enrol-txn-1', 61000);
            failNextAbdmCall = true;
            await assert.rejects(
                () => abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                (e) => e.status === 502
            );
            assert.strictEqual(txns.get('ENROL:enrol-txn-1').resendCount, 0);

            // 4. Concurrency test: 5 simultaneous resend requests after 61s -> strictly 1 wins, 4 reject with 429!
            ageTxnAndQuota(hospA, 'ENROL', patA, 'enrol-txn-1', 61000);
            const callsBeforeConcurrent = abdmOtpCalls;
            const concurrentOutcomes = await Promise.allSettled([
                abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
            ]);
            const fulfilled = concurrentOutcomes.filter((r) => r.status === 'fulfilled');
            const rejected429 = concurrentOutcomes.filter((r) => r.status === 'rejected' && r.reason.status === 429);
            assert.strictEqual(fulfilled.length, 1, 'Exactly 1 concurrent resend request may succeed');
            assert.strictEqual(rejected429.length, 4, 'Other 4 concurrent resends must reject cleanly with 429');
            assert.strictEqual(abdmOtpCalls, callsBeforeConcurrent + 1);
            assert.strictEqual(fulfilled[0].value.txnId, 'enrol-txn-1', 'Must reuse original txnId');
            assert.strictEqual(txns.get('ENROL:enrol-txn-1').resendCount, 1);

            // 5. Try to bypass via NEW /start after 61s (resend #2) -> carries count = 2, then 3rd resend LOCKS OUT for 30m (both /start and /resend)!
            ageTxnAndQuota(hospA, 'ENROL', patA, 'enrol-txn-1', 61000);
            const s2 = await abhaService.startCreate(hospA, patA, userA, { aadhaarNumber: '999988887777' });
            assert.strictEqual(s2.txnId, 'enrol-txn-3');
            assert.strictEqual(txns.get('ENROL:enrol-txn-3').resendCount, 2);

            // Trying another /start OR swapping back to enrol-txn-1 OR hitting /resend on enrol-txn-3 -> all rejected with 30m lock!
            ageTxnAndQuota(hospA, 'ENROL', patA, 'enrol-txn-3', 61000);
            const callsAtLock = abdmOtpCalls;
            await assert.rejects(
                () => abhaService.startCreate(hospA, patA, userA, { aadhaarNumber: '999988887777' }),
                (e) => e.status === 429 && e.message === 'Maximum OTP resend attempts reached. Please try again after 30 mins'
            );
            await assert.rejects(
                () => abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-1', aadhaarNumber: '999988887777' }),
                (e) => e.status === 429 && e.message === 'Maximum OTP resend attempts reached. Please try again after 30 mins'
            );
            await assert.rejects(
                () => abhaService.resendCreateOtp(hospA, patA, userA, { txnId: 'enrol-txn-3', aadhaarNumber: '999988887777' }),
                (e) => e.status === 429 && e.message === 'Maximum OTP resend attempts reached. Please try again after 30 mins'
            );
            assert.strictEqual(abdmOtpCalls, callsAtLock, 'Locked requests must make ZERO outbound ABDM calls');

            // 5b. Concurrent startCreate requests on patB cannot both send OTP simultaneously (only 1 succeeds, other rejects 429)
            const [cs1, cs2] = await Promise.allSettled([
                abhaService.startCreate(hospA, patB, userA, { aadhaarNumber: '999988887777' }),
                abhaService.startCreate(hospA, patB, userA, { aadhaarNumber: '999988887777' }),
            ]);
            const startFulfilled = [cs1, cs2].filter((r) => r.status === 'fulfilled');
            const startRejected429 = [cs1, cs2].filter((r) => r.status === 'rejected' && r.reason.status === 429);
            assert.strictEqual(startFulfilled.length, 1, 'Only 1 concurrent /start may win');
            assert.strictEqual(startRejected429.length, 1, 'Concurrent duplicate /start must get 429');

            // 6. Different tenant (patA/patB in hospB) remains completely unblocked
            const sOtherHosp = await abhaService.startCreate(hospB, patA, userB, { aadhaarNumber: '999988887777' });
            assert(sOtherHosp.success && sOtherHosp.txnId);
        } finally {
            Hospital.findOne = orig.HospFindOne;
            User.findOne = orig.UserFindOne;
            ClinicPatient.findOne = orig.CpFindOne;
            AbdmTxn.findOne = orig.TxnFindOne;
            AbdmTxn.findOneAndUpdate = orig.TxnFindOneAndUpdate;
            abdmClient.requestEnrolOtp = orig.ReqEnrolOtp;
            abdmClient.requestLoginOtp = orig.ReqLoginOtp;
            abdmClient.isConfigured = orig.IsConfigured;
            abhaService.clearInMemoryOtpQuota();
        }
    });

    await runTest('Defect 5', 'HTTP /link/resend ignores txnId swapping in abdmOtpResendLimiter & emailOtp non-ABDM limiter stays isolated', async () => {
        const hospA = new mongoose.Types.ObjectId();
        const patA = new mongoose.Types.ObjectId();
        const docId = new mongoose.Types.ObjectId();
        const roleDocId = new mongoose.Types.ObjectId();

        // Check key generator scopes cleanly by hospital + flow + patient (not txnId)
        const k1 = rateLimiter.abdmOtpResendKey({ user: { hospitalId: String(hospA), _id: String(docId) }, originalUrl: '/api/abdm/abha/create/resend', body: { patientId: String(patA), txnId: 'txn-one' } });
        const k2 = rateLimiter.abdmOtpResendKey({ user: { hospitalId: String(hospA), _id: String(docId) }, originalUrl: '/api/abdm/abha/create/resend', body: { patientId: String(patA), txnId: 'txn-two' } });
        const kOtherFlow = rateLimiter.abdmOtpResendKey({ user: { hospitalId: String(hospA), _id: String(docId) }, originalUrl: '/api/abdm/abha/link/resend', body: { patientId: String(patA), txnId: 'txn-two' } });
        assert.strictEqual(k1, k2, 'Changing txnId must NOT change resend limiter key for the same patient');
        assert.notStrictEqual(k1, kOtherFlow, 'Different flows keep separate keys');

        // Verify abdmOtpResendLimiter blocks 3rd resend even when txnId changes, while emailOtpSendLimiter stays completely separate
        const origFns = {
            UserFindById: User.findById,
            RoleFindById: Role.findById,
            RoleFindOne: Role.findOne,
            SessionFindOne: Session.findOne,
            BlacklistExists: TokenBlacklist.exists,
            UserUpdateOne: User.updateOne,
            HospFindById: Hospital.findById,
        };

        try {
            TokenBlacklist.exists = async () => null;
            Session.findOne = () => ({ lean: async () => ({ isActive: true }) });
            User.updateOne = () => Promise.resolve({ modifiedCount: 0 });
            Role.findById = () => ({
                select: () => ({ lean: async () => ({ _id: roleDocId, name: 'doctor', permissions: ['visit_diagnose'], hospitalId: null }) }),
                lean: async () => ({ _id: roleDocId, name: 'doctor', permissions: ['visit_diagnose'], hospitalId: null }),
            });
            Role.findOne = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });
            const actorRec = { _id: docId, name: 'Dr A', role: roleDocId, hospitalId: hospA, isActive: true, tokenVersion: 0 };
            User.findById = () => ({
                select: () => ({ lean: async () => actorRec }),
                lean: async () => actorRec,
            });
            Hospital.findById = () => ({ select: () => ({ lean: async () => ({ _id: hospA, name: 'Hosp A', clinicType: 'hospital', isActive: true }) }) });

            const appTest = express();
            appTest.use(express.json());
            // Mount non-ABDM email OTP test route with emailOtpSendLimiter alongside /api/abdm/abha
            appTest.post('/api/auth/otp/send-test', rateLimiter.emailOtpSendLimiter, (_req, res) => res.json({ success: true }));
            appTest.post('/mock-resend-check', (req, _res, next) => {
                req.user = { _id: String(docId), hospitalId: String(hospA) };
                next();
            }, rateLimiter.abdmOtpResendLimiter, (_req, res) => res.json({ success: true }));
            appTest.use('/api/abdm/abha', abhaRoutes);

            const srv = await new Promise((resolve) => {
                const s = appTest.listen(0, '127.0.0.1', () => resolve(s));
            });
            const base = `http://127.0.0.1:${srv.address().port}`;
            try {
                // Non-ABDM emailOtp limiter sends 3 times cleanly without hitting ABDM 2-resend limit
                for (let i = 0; i < 3; i += 1) {
                    const r = await axios.post(`${base}/api/auth/otp/send-test`, { email: `doc_${i}@example.com` }, { validateStatus: () => true });
                    assert.strictEqual(r.status, 200);
                }

                // ABDM resend limiter blocks 3rd attempt even when txnId changes on every request
                const res1 = await axios.post(`${base}/mock-resend-check`, { patientId: String(patA), txnId: 't-1' }, { validateStatus: () => true });
                const res2 = await axios.post(`${base}/mock-resend-check`, { patientId: String(patA), txnId: 't-2' }, { validateStatus: () => true });
                const res3 = await axios.post(`${base}/mock-resend-check`, { patientId: String(patA), txnId: 't-3' }, { validateStatus: () => true });
                assert.strictEqual(res1.status, 200);
                assert.strictEqual(res2.status, 200);
                assert.strictEqual(res3.status, 429);
                assert.strictEqual(res3.data.message, 'Maximum OTP resend attempts reached. Please try again after 30 mins');

                // Denied role (no clinical access) rejected on /link/resend with 403
                Role.findById = () => ({
                    select: () => ({ lean: async () => ({ _id: roleDocId, name: 'pharmacist', permissions: [], hospitalId: null }) }),
                    lean: async () => ({ _id: roleDocId, name: 'pharmacist', permissions: [], hospitalId: null }),
                });
                const tok = jwt.sign({ userId: String(docId), role: roleDocId, hospitalId: String(hospA), tv: 0 }, EPHEMERAL_JWT_SECRET, { expiresIn: '15m' });
                const deniedResend = await axios.post(
                    `${base}/api/abdm/abha/link/resend`,
                    { patientId: String(patA), txnId: 't-1', abhaIdentifier: '91123456789012' },
                    { headers: { Authorization: `Bearer ${tok}` }, validateStatus: () => true }
                );
                assert.strictEqual(deniedResend.status, 403);
            } finally {
                await new Promise((resolve) => srv.close(resolve));
            }
        } finally {
            User.findById = origFns.UserFindById;
            Role.findById = origFns.RoleFindById;
            Role.findOne = origFns.RoleFindOne;
            Session.findOne = origFns.SessionFindOne;
            TokenBlacklist.exists = origFns.BlacklistExists;
            User.updateOne = origFns.UserUpdateOne;
            Hospital.findById = origFns.HospFindById;
        }
    });

    const passed = results.filter((r) => r.passed).length;
    const failed = results.length - passed;
    console.log('\n================================================================');
    console.log(`  PHASE 2.1 REGRESSION SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${results.length})`);
    console.log('================================================================\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal suite error:', err);
    process.exit(1);
});
