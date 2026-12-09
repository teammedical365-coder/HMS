'use strict';
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

// Enforce strict outbound guard BEFORE importing ABDM modules
installOutboundGuard();

const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipSmsNotification,
} = require('../../src/models/abdmHip');

const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const { createPatientResolver } = require('../../src/modules/abdmHip/hipPatientResolver.service');
const { createHipLinkingService } = require('../../src/modules/abdmHip/hipLinking.service');
const { createHipDiscoveryService } = require('../../src/modules/abdmHip/hipDiscovery.service');
const {
    createHipCallbackDispatcher,
    isM2HipCallbackPath,
} = require('../../src/modules/abdmHip/hipCallback.dispatcher');
const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');

const oid = () => new mongoose.Types.ObjectId();

function getNested(obj, dotPath) {
    return String(dotPath).split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setNested(obj, dotPath, value) {
    const parts = String(dotPath).split('.');
    let curr = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        if (!curr[key] || typeof curr[key] !== 'object') curr[key] = {};
        curr = curr[key];
    }
    curr[parts[parts.length - 1]] = value;
}

function matchesQuery(doc, query) {
    if (!query || typeof query !== 'object') return true;
    const raw = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
    for (const [key, cond] of Object.entries(query)) {
        if (key === '$or') {
            if (!Array.isArray(cond) || !cond.some((sub) => matchesQuery(raw, sub))) return false;
            continue;
        }
        if (key === '$and') {
            if (!Array.isArray(cond) || !cond.every((sub) => matchesQuery(raw, sub))) return false;
            continue;
        }
        const val = getNested(raw, key);
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date)) {
            if ('$in' in cond) {
                const list = cond.$in.map(String);
                if (!list.includes(String(val))) return false;
                continue;
            }
            if ('$ne' in cond) {
                if (String(val) === String(cond.$ne)) return false;
                continue;
            }
        }
        if (String(val) !== String(cond)) return false;
    }
    return true;
}

/**
 * In-memory Mongoose-backed collection harness that wraps real Mongoose Document instances
 * (executing real .validateSync(), schema defaults, encryptLinkToken/decryptLinkToken/isUsable).
 */
function createInMemoryMongooseModel(RealModel) {
    const store = [];

    function attachSave(doc) {
        doc.save = async function () {
            const err = doc.validateSync();
            if (err) throw err;
            const idx = store.findIndex((item) => String(item._id) === String(doc._id));
            if (idx === -1) store.push(doc);
            else store[idx] = doc;
            return doc;
        };
        return doc;
    }

    function applySort(list, sortObj) {
        if (!sortObj) return list;
        const entries = Object.entries(sortObj);
        return [...list].sort((a, b) => {
            for (const [field, dir] of entries) {
                const av = getNested(a, field);
                const bv = getNested(b, field);
                const an = av instanceof Date ? av.getTime() : (av ?? 0);
                const bn = bv instanceof Date ? bv.getTime() : (bv ?? 0);
                if (an !== bn) return dir < 0 ? (bn > an ? 1 : -1) : (an > bn ? 1 : -1);
            }
            return 0;
        });
    }

    return {
        _store: store,
        async create(data) {
            const doc = attachSave(new RealModel(data));
            const err = doc.validateSync();
            if (err) throw err;
            store.push(doc);
            return doc;
        },
        findOne(query) {
            let sortSpec = null;
            let leanFlag = false;
            const chain = {
                select() { return chain; },
                sort(s) { sortSpec = s; return chain; },
                lean() { leanFlag = true; return chain; },
                async then(resolve, reject) {
                    try {
                        const matched = applySort(store.filter((d) => matchesQuery(d, query)), sortSpec);
                        const hit = matched[0] || null;
                        if (!hit) return resolve(null);
                        return resolve(leanFlag ? hit.toObject() : hit);
                    } catch (e) {
                        return reject(e);
                    }
                },
            };
            return chain;
        },
        find(query) {
            let sortSpec = null;
            let leanFlag = false;
            const chain = {
                select() { return chain; },
                sort(s) { sortSpec = s; return chain; },
                skip() { return chain; },
                limit() { return chain; },
                lean() { leanFlag = true; return chain; },
                async then(resolve, reject) {
                    try {
                        const matched = applySort(store.filter((d) => matchesQuery(d, query)), sortSpec);
                        return resolve(leanFlag ? matched.map((m) => m.toObject()) : matched);
                    } catch (e) {
                        return reject(e);
                    }
                },
            };
            return chain;
        },
        async findOneAndUpdate(query, update, opts = {}) {
            let doc = store.find((d) => matchesQuery(d, query)) || null;
            if (!doc && opts.upsert) {
                const initData = { ...query, ...(update && update.$set ? update.$set : {}) };
                doc = attachSave(new RealModel(initData));
                const err = doc.validateSync();
                if (err) throw err;
                store.push(doc);
                return doc;
            }
            if (!doc) return null;
            if (update && update.$set) {
                for (const [k, v] of Object.entries(update.$set)) {
                    setNested(doc, k, v);
                }
            }
            const err = doc.validateSync();
            if (err) throw err;
            return doc;
        },
        async updateMany(query, update) {
            let modified = 0;
            for (const doc of store) {
                if (!matchesQuery(doc, query)) continue;
                if (update && update.$set) {
                    for (const [k, v] of Object.entries(update.$set)) {
                        setNested(doc, k, v);
                    }
                }
                modified += 1;
            }
            return { matchedCount: modified, modifiedCount: modified };
        },
    };
}

function buildTestEnvironment() {
    const hospA = oid();
    const hospB = oid();
    const userA1 = oid();
    const userB1 = oid();
    const clinicPatA1 = oid();

    const hospitals = [
        { _id: hospA, name: 'Apollo Care Hospital', clinicType: 'hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-APOLLO-01' } },
        { _id: hospB, name: 'City Clinic', clinicType: 'clinic', isActive: true, abdm: { enabled: true, hipId: 'HFR-CITY-02' } },
    ];

    const users = [
        {
            _id: userA1,
            hospitalId: hospA,
            name: 'Aditi Sharma',
            phone: '9876543210',
            gender: 'Female',
            dob: '1993-08-19',
            patientId: 'APL-101',
            isActive: true,
            abdm: {
                abhaNumber: '12-3456-7890-1234',
                abhaAddress: 'aditi.sharma@sbx',
                abhaGender: 'F',
                abhaYearOfBirth: 1993,
                isVerified: true,
            },
        },
        {
            _id: userB1,
            hospitalId: hospB,
            name: 'Vikram Singh',
            phone: '9811112222',
            gender: 'Male',
            dob: '1985-04-12',
            patientId: 'CTY-201',
            isActive: true,
            abdm: {
                abhaNumber: '99-8877-6655-4433',
                abhaAddress: 'vikram.singh@sbx',
                abhaGender: 'M',
                abhaYearOfBirth: 1985,
                isVerified: true,
            },
        },
    ];

    const clinicPatients = [
        {
            _id: clinicPatA1,
            clinicId: hospA,
            name: 'Suresh Menon',
            phone: '9123456780',
            gender: 'Male',
            dob: new Date('1982-11-05'),
            patientUid: 'RAM-042',
            isActive: true,
            abdm: {
                abhaNumber: '55-4433-2211-0099',
                abhaAddress: 'suresh.menon@sbx',
                abhaGender: 'M',
                abhaYearOfBirth: 1982,
                isVerified: true,
            },
        },
    ];

    const models = {
        Hospital: createInMemoryMongooseModel({
            _init: null,
        }),
        HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
        HipCareContext: createInMemoryMongooseModel(HipCareContext),
        HipDiscoverySession: createInMemoryMongooseModel(HipDiscoverySession),
        HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
    };

    const readModel = (records) => ({
        findOne(query) {
            const hit = records.find((r) => matchesQuery(r, query)) || null;
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(hit ? { ...hit } : null); },
                then(resolve, reject) { return Promise.resolve(hit ? { ...hit } : null).then(resolve, reject); },
            };
            return chain;
        },
        find(query) {
            const hits = records.filter((r) => matchesQuery(r, query)).map((r) => ({ ...r }));
            const chain = {
                select() { return chain; },
                lean() { return Promise.resolve(hits); },
                then(resolve, reject) { return Promise.resolve(hits).then(resolve, reject); },
            };
            return chain;
        },
    });

    const patientResolver = createPatientResolver({
        models: {
            Hospital: readModel(hospitals),
            User: readModel(users),
            ClinicPatient: readModel(clinicPatients),
        },
    });

    const gatewayCalls = [];
    const gateway = new HipGatewayAdapter({
        config: {
            gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
            xCmId: 'sbx',
            timeoutMs: 5000,
        },
        tokenProvider: async () => 'mock-m2-jwt',
        httpClient: async (reqCfg) => {
            gatewayCalls.push(reqCfg);
            return { status: 202, data: { status: 'ACCEPTED' } };
        },
    });

    const smsSent = [];
    let uuidSeq = 0;
    const idGenerator = () => {
        uuidSeq += 1;
        return `10000000-0000-4000-8000-${String(uuidSeq).padStart(12, '0')}`;
    };

    const testConfig = {
        env: 'sandbox',
        isProdOrStaging: false,
        sandboxFixedOtp: '',
        gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
        xCmId: 'sbx',
    };

    const linkingService = createHipLinkingService({
        models,
        gateway,
        patientResolver,
        config: testConfig,
        idGenerator,
    });

    const discoveryService = createHipDiscoveryService({
        models,
        gateway,
        patientResolver,
        smsSender: async (payload) => {
            smsSent.push(payload);
            return { sent: true };
        },
        config: testConfig,
        idGenerator,
    });

    const dispatcher = createHipCallbackDispatcher({
        linkingService,
        discoveryService,
    });

    return {
        ids: { hospA, hospB, userA1, userB1, clinicPatA1 },
        models,
        gateway,
        gatewayCalls,
        smsSent,
        linkingService,
        discoveryService,
        dispatcher,
        patientResolver,
    };
}

describe('ABDM M2 (HIE-CM v3) Phase 2 Linking & Discovery', () => {
    const savedEnv = {};

    before(() => {
        installOutboundGuard();
    });

    after(() => {
        restoreOutboundGuard();
    });

    beforeEach(() => {
        savedEnv.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        savedEnv.ABDM_SANDBOX_FIXED_OTP = process.env.ABDM_SANDBOX_FIXED_OTP;
        savedEnv.ABDM_BLOCK_OUTBOUND = process.env.ABDM_BLOCK_OUTBOUND;
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = 'k'.repeat(48);
        delete process.env.ABDM_SANDBOX_FIXED_OTP;
        process.env.ABDM_BLOCK_OUTBOUND = 'true';
    });

    afterEach(() => {
        for (const key of Object.keys(savedEnv)) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    it('Scenario 1: Journey 1 Happy Path (upsert, generate token, cache reuse, X-LINK-TOKEN link request, on_carecontext confirmation)', async () => {
        const env = buildTestEnvironment();
        const { hospA, userA1 } = env.ids;

        // 1. Register OPD Consultation & Diagnostic Report care contexts
        const recId1 = String(oid());
        const recId2 = String(oid());
        const opdRes = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: recId1,
            recordDate: new Date('2026-12-08T10:00:00Z'),
            display: 'OPD Visit - 08 Dec 2026; Diagnosis: Hypertension',
        });
        assert.equal(opdRes.created, true);
        assert.equal(opdRes.careContext.linkStatus, 'CREATED');
        assert.equal(opdRes.careContext.display, 'OPD Visit - 08 Dec 2026');

        // Re-upserting same source record is idempotent
        const opdRes2 = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: recId1,
            recordDate: new Date('2026-12-08T10:00:00Z'),
            display: 'OPD Visit - 08 Dec 2026 (Updated)',
        });
        assert.equal(opdRes2.created, false);
        assert.equal(opdRes2.careContext.referenceNumber, opdRes.careContext.referenceNumber);

        await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'DiagnosticReport',
            sourceDb: 'master',
            sourceModel: 'LabReport',
            sourceRecordId: recId2,
            recordDate: new Date('2026-12-08T11:00:00Z'),
            display: 'CBC Diagnostic Report - 08 Dec 2026',
        });

        // 2. Link without token fails with LINK_TOKEN_REQUIRED
        await assert.rejects(
            () => env.linkingService.linkCareContexts({ hospitalId: hospA, patientId: userA1 }),
            (err) => err.code === 'LINK_TOKEN_REQUIRED' && err.status === 409
        );

        // 3. Generate link token -> PENDING + emits exact /v3/token/generate-token
        const genRes = await env.linkingService.generateLinkToken({ hospitalId: hospA, patientId: userA1 });
        assert.equal(genRes.reused, false);
        assert.equal(genRes.status, 'PENDING');
        assert.equal(env.gatewayCalls.length, 1);
        assert.equal(env.gatewayCalls[0].url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.GENERATE_LINK_TOKEN}`);

        // 4. Receive on-generate-token callback -> stores encrypted 180-day READY token
        const cbGen = await env.linkingService.handleOnGenerateToken({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            payload: {
                response: { requestId: genRes.requestId },
                linkToken: 'real-gateway-link-token-secret',
                abhaAddress: 'aditi.sharma@sbx',
            },
        });
        assert.equal(cbGen.status, 'READY');
        const tokDoc = await env.models.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA1 });
        assert.equal(tokDoc.decryptLinkToken(), 'real-gateway-link-token-secret');
        const diffDays = Math.round((tokDoc.expiresAt.getTime() - tokDoc.issuedAt.getTime()) / (24 * 60 * 60 * 1000));
        assert.equal(diffDays, 180);

        // 5. Calling generateLinkToken again reuses cached READY token (zero extra gateway calls)
        const reuseRes = await env.linkingService.generateLinkToken({ hospitalId: hospA, patientId: userA1 });
        assert.equal(reuseRes.reused, true);
        assert.equal(reuseRes.tokenStatus, 'READY');
        assert.equal(env.gatewayCalls.length, 1);

        // 6. linkCareContexts emits singular hiType groups with X-LINK-TOKEN and sets LINK_REQUESTED (NOT LINKED)
        const linkRes = await env.linkingService.linkCareContexts({ hospitalId: hospA, patientId: userA1 });
        assert.equal(linkRes.accepted, true);
        assert.equal(linkRes.status, 'LINK_REQUESTED');
        assert.equal(linkRes.requested, 2);
        assert.equal(env.gatewayCalls.length, 2);

        const linkCall = env.gatewayCalls[1];
        assert.equal(linkCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.LINK_CARE_CONTEXT}`);
        assert.equal(linkCall.headers['X-LINK-TOKEN'], 'real-gateway-link-token-secret');
        assert.equal(linkCall.data.patient.length, 2);
        for (const grp of linkCall.data.patient) {
            assert.equal(typeof grp.hiType, 'string');
            assert.equal(Object.prototype.hasOwnProperty.call(grp, 'hiTypes'), false);
            assert.equal(grp.count, grp.careContexts.length);
        }

        const midContexts = await env.models.HipCareContext.find({ hospitalId: hospA, patientId: userA1 });
        assert.ok(midContexts.every((c) => c.linkStatus === 'LINK_REQUESTED'));

        // 7. on_carecontext callback confirms linkage -> LINKED + HIP_INITIATED
        const confirmCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: {
                response: { requestId: linkRes.requestId },
                acknowledgement: { status: 'SUCCESS' },
            },
        });
        assert.equal(confirmCb.result, 'LINKED');
        assert.equal(confirmCb.updated, 2);

        const linkedContexts = await env.models.HipCareContext.find({ hospitalId: hospA, patientId: userA1 });
        assert.ok(linkedContexts.every((c) => c.linkStatus === 'LINKED' && c.linkMethod === 'HIP_INITIATED' && c.linkedAt));

        // Upserting after LINKED never downgrades linkStatus
        await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: recId1,
            recordDate: new Date('2026-12-08T10:00:00Z'),
            display: 'OPD Visit - 08 Dec 2026 Amended',
        });
        const rechecked = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: opdRes.careContext.referenceNumber });
        assert.equal(rechecked.linkStatus, 'LINKED');
    });

    it('Scenario 2: Journey 1 Error Handling (ABDM-1026, ABDM-1038, ABDM-1056) & Strict Cross-Tenant Isolation', async () => {
        const env = buildTestEnvironment();
        const { hospA, hospB, userA1 } = env.ids;

        // Seed token + 3 LINK_REQUESTED care contexts
        const seedLinkedFlow = async (reqIdTag, refTag) => {
            const cc = await env.linkingService.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA1,
                hiType: 'Prescription',
                sourceModel: 'Appointment',
                sourceRecordId: refTag,
                display: `Rx ${refTag}`,
            });
            cc.careContext.linkStatus = 'LINK_REQUESTED';
            cc.careContext.lastRequestId = reqIdTag;
            await cc.careContext.save();
            return cc.careContext;
        };

        const createReadyToken = async (plain) => {
            const doc = await env.models.HipLinkToken.create({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                patientId: userA1,
                patientModel: 'User',
                abhaAddress: 'aditi.sharma@sbx',
                requestId: `tok-req-${plain}`,
            });
            doc.encryptLinkToken(plain);
            await doc.save();
            return doc;
        };

        // 1. Cross-tenant callback with Hospital A's requestId under Hospital B must NOT touch Hospital A
        const ccIso = await seedLinkedFlow('req-hosp-a-only', 'rec-iso');
        const crossTenantCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: hospB,
            payload: { response: { requestId: 'req-hosp-a-only' }, acknowledgement: { status: 'SUCCESS' } },
        });
        assert.equal(crossTenantCb.updated, 0);
        const stillRequested = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccIso.referenceNumber });
        assert.equal(stillRequested.linkStatus, 'LINK_REQUESTED');

        // 2. ABDM-1026 marks HipLinkToken EXPIRED & care context FAILED
        const tok1 = await createReadyToken('tok-1026');
        const res1026 = await env.linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: {
                response: { requestId: 'req-hosp-a-only' },
                error: { code: 'ABDM-1026', message: 'Invalid or expired X-LINK-TOKEN' },
            },
        });
        assert.equal(res1026.result, 'FAILED');
        assert.equal(res1026.errorCode, 'ABDM-1026');
        const cc1026 = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccIso.referenceNumber });
        assert.equal(cc1026.linkStatus, 'FAILED');
        assert.equal(cc1026.error.code, 'ABDM-1026');
        const tok1After = await env.models.HipLinkToken.findOne({ _id: tok1._id });
        assert.equal(tok1After.status, 'EXPIRED');

        // 3. ABDM-1038 marks HipLinkToken REVOKED & care context FAILED
        const ccRev = await seedLinkedFlow('req-1038', 'rec-1038');
        const tok2 = await createReadyToken('tok-1038');
        const res1038 = await env.linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: {
                response: { requestId: 'req-1038' },
                error: { code: 'ABDM-1038', message: 'ABHA address mismatch with token' },
            },
        });
        assert.equal(res1038.result, 'FAILED');
        const tok2After = await env.models.HipLinkToken.findOne({ _id: tok2._id });
        assert.equal(tok2After.status, 'REVOKED');
        assert.ok(tok2After.revokedAt);
        const cc1038 = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccRev.referenceNumber });
        assert.equal(cc1038.linkStatus, 'FAILED');

        // 4. ABDM-1056 reconciles care context cleanly as LINKED
        const ccRecon = await seedLinkedFlow('req-1056', 'rec-1056');
        const res1056 = await env.linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: {
                response: { requestId: 'req-1056' },
                error: { code: 'ABDM-1056', message: 'Care context already linked' },
            },
        });
        assert.equal(res1056.result, 'LINKED');
        assert.equal(res1056.reconciledFrom, 'ABDM-1056');
        const ccAfterRecon = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccRecon.referenceNumber });
        assert.equal(ccAfterRecon.linkStatus, 'LINKED');
        assert.equal(ccAfterRecon.metadata.reconciledFrom, 'ABDM-1056');
    });

    it('Scenario 3: Context Notify (linked-only guard + ack) & SMS Deep-Link (phone masking + E.164 payload + ack)', async () => {
        const env = buildTestEnvironment();
        const { hospA, userA1 } = env.ids;

        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-notify-1',
            display: 'OPD Visit Dec 2026',
        });

        // Must fail before linking
        await assert.rejects(
            () => env.linkingService.notifyCareContextUpdated({
                hospitalId: hospA,
                careContextReference: careContext.referenceNumber,
            }),
            (err) => err.code === 'CARE_CONTEXT_NOT_LINKED' && err.status === 409
        );

        careContext.linkStatus = 'LINKED';
        await careContext.save();

        const notifyRes = await env.linkingService.notifyCareContextUpdated({
            hospitalId: hospA,
            careContextReference: careContext.referenceNumber,
            date: new Date('2026-12-08T12:00:00.000Z'),
        });
        assert.equal(notifyRes.accepted, true);
        assert.equal(env.gatewayCalls[0].url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.LINK_CONTEXT_NOTIFY}`);

        const ackNotify = await env.linkingService.handleOnContextNotify({
            hospitalId: hospA,
            payload: { response: { requestId: notifyRes.requestId }, acknowledgement: { status: 'OK' } },
        });
        assert.equal(ackNotify.result, 'ACKNOWLEDGED');

        // SMS Deep-Link
        const smsRes = await env.linkingService.sendSmsDeepLink({
            hospitalId: hospA,
            patientId: userA1,
            careContextInfo: 'Apollo Care OPD Summary',
        });
        assert.equal(smsRes.accepted, true);
        assert.equal(smsRes.phoneNoMasked, '******3210');

        const smsGatewayCall = env.gatewayCalls[1];
        assert.equal(smsGatewayCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.SMS_NOTIFY}`);
        assert.equal(smsGatewayCall.data.notification.phoneNo, '+919876543210');

        const storedSms = await env.models.HipSmsNotification.findOne({ hospitalId: hospA, requestId: smsRes.requestId });
        assert.equal(storedSms.phoneNoMasked, '******3210');
        assert.equal(JSON.stringify(storedSms.toObject()).includes('9876543210'), false, 'Raw phone must never be stored in HipSmsNotification');

        const smsCb = await env.linkingService.handleOnSmsNotify({
            hospitalId: hospA,
            payload: { response: { requestId: smsRes.requestId }, acknowledgement: { status: 'SUCCESS' } },
        });
        assert.equal(smsCb.result, 'ACKNOWLEDGED');
        const updatedSms = await env.models.HipSmsNotification.findOne({ hospitalId: hospA, requestId: smsRes.requestId });
        assert.equal(updatedSms.status, 'ACKNOWLEDGED');
    });

    it('Scenario 4: Journey 2 Happy Path for BOTH User & ClinicPatient (only unlinked contexts, OTP hash, USER_INITIATED)', async () => {
        const env = buildTestEnvironment();
        const { hospA, userA1, clinicPatA1 } = env.ids;

        // Seed 1 ALREADY LINKED + 1 CREATED context for User
        const linkedOpd = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'u-already-linked',
            display: 'Old Visit (Already Linked)',
        });
        linkedOpd.careContext.linkStatus = 'LINKED';
        await linkedOpd.careContext.save();

        const unlinkedRx = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            patientModel: 'User',
            hiType: 'Prescription',
            sourceModel: 'Appointment',
            sourceRecordId: 'u-new-rx',
            display: 'Prescription - 08 Dec 2026',
        });

        // Also seed unlinked context for ClinicPatient
        const cpOpd = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: clinicPatA1,
            patientModel: 'ClinicPatient',
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'cp-opd-1',
            display: 'Clinic OPD - 08 Dec 2026',
        });

        // A. Discover User by verified MOBILE + demographics
        const discUser = await env.discoveryService.handleDiscover({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-disc-u1',
            payload: {
                transactionId: 'txn-user-1',
                patient: {
                    id: 'aditi.sharma@sbx',
                    name: 'Aditi Sharma',
                    gender: 'F',
                    yearOfBirth: 1993,
                    verifiedIdentifiers: [{ type: 'MOBILE', value: '+919876543210' }],
                },
            },
        });
        assert.equal(discUser.matched, true);
        assert.equal(discUser.careContextsCount, 1);
        assert.equal(discUser.patient[0].hiType, 'Prescription');
        assert.equal(discUser.patient[0].careContexts[0].referenceNumber, unlinkedRx.careContext.referenceNumber);

        // Link Init + Confirm for User
        const initUser = await env.discoveryService.handleLinkInit({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-init-u1',
            payload: {
                transactionId: 'txn-user-1',
                patient: {
                    id: 'aditi.sharma@sbx',
                    referenceNumber: 'APL-101',
                    careContexts: [{ referenceNumber: unlinkedRx.careContext.referenceNumber }],
                },
            },
        });
        assert.equal(initUser.ok, true);
        assert.equal(env.smsSent.length, 1);
        const otpUser = env.smsSent[0].otp;
        const userSession = await env.models.HipDiscoverySession.findOne({ hospitalId: hospA, transactionId: 'txn-user-1' });
        assert.notEqual(userSession.otpHash, otpUser);

        const initGw = env.gatewayCalls.find((c) => c.url.endsWith(hipConstants.HIP_V3_PATHS.ON_LINK_INIT));
        assert.equal(initGw.data.link.authenticationType, 'DIRECT');
        assert.equal(initGw.data.link.meta.communicationMedium, 'MOBILE');
        assert.equal(initGw.data.link.meta.communicationHint, 'XXXXXX3210');

        const confirmUser = await env.discoveryService.handleLinkConfirm({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-conf-u1',
            payload: {
                confirmation: { linkRefNumber: initUser.linkRefNumber, token: otpUser },
            },
        });
        assert.equal(confirmUser.confirmed, true);
        assert.equal(confirmUser.careContextsLinked, 1);
        assert.equal(confirmUser.patient[0].hiType, 'Prescription');
        assert.equal(confirmUser.patient[0].count, 1);

        const linkedUserCc = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: unlinkedRx.careContext.referenceNumber });
        assert.equal(linkedUserCc.linkStatus, 'LINKED');
        assert.equal(linkedUserCc.linkMethod, 'USER_INITIATED');

        // B. Discover, Init & Confirm ClinicPatient
        const discCp = await env.discoveryService.handleDiscover({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-disc-cp1',
            payload: {
                transactionId: 'txn-cp-1',
                patient: {
                    id: 'suresh.menon@sbx',
                    name: 'Suresh Menon',
                    gender: 'M',
                    yearOfBirth: 1982,
                    verifiedIdentifiers: [{ type: 'ABHA_ADDRESS', value: 'suresh.menon@sbx' }],
                },
            },
        });
        assert.equal(discCp.matched, true);
        assert.equal(discCp.patient[0].referenceNumber, 'RAM-042');
        assert.equal(discCp.patient[0].hiType, 'OPConsultation');

        const initCp = await env.discoveryService.handleLinkInit({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-init-cp1',
            payload: {
                transactionId: 'txn-cp-1',
                patient: {
                    id: 'suresh.menon@sbx',
                    referenceNumber: 'RAM-042',
                    careContexts: [{ referenceNumber: cpOpd.careContext.referenceNumber }],
                },
            },
        });
        assert.equal(initCp.ok, true);
        const otpCp = env.smsSent[1].otp;

        const confCp = await env.discoveryService.handleLinkConfirm({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-conf-cp1',
            payload: { confirmation: { linkRefNumber: initCp.linkRefNumber, token: otpCp } },
        });
        assert.equal(confCp.confirmed, true);
        const linkedCpCc = await env.models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: cpOpd.careContext.referenceNumber });
        assert.equal(linkedCpCc.linkStatus, 'LINKED');
        assert.equal(linkedCpCc.linkMethod, 'USER_INITIATED');
    });

    it('Scenario 5: Journey 2 Security & Edge Cases (unknown patient, 5-attempt OTP lockout, expired OTP, cross-tenant linkRefNumber)', async () => {
        const env = buildTestEnvironment();
        const { hospA, hospB, userA1 } = env.ids;

        // 1. Unknown patient returns ABDM-1006 in on-discover
        const unknownDisc = await env.discoveryService.handleDiscover({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-unknown',
            payload: {
                transactionId: 'txn-unknown',
                patient: {
                    id: 'ghost@sbx',
                    name: 'Ghost Patient',
                    verifiedIdentifiers: [{ type: 'MOBILE', value: '9000000000' }],
                },
            },
        });
        assert.equal(unknownDisc.matched, false);
        assert.equal(unknownDisc.errorCode, 'ABDM-1006');
        assert.equal(env.gatewayCalls[0].data.error.code, 'ABDM-1006');

        // Prepare valid discovery + init session for OTP lockout & cross-tenant tests
        const cc = await env.linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA1,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'sec-opd-1',
            display: 'OPD Security Check',
        });

        await env.discoveryService.handleDiscover({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-sec-disc',
            payload: {
                transactionId: 'txn-sec-1',
                patient: { id: 'aditi.sharma@sbx', name: 'Aditi Sharma' },
            },
        });

        const initSec = await env.discoveryService.handleLinkInit({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-sec-init',
            payload: {
                transactionId: 'txn-sec-1',
                patient: {
                    referenceNumber: 'APL-101',
                    careContexts: [{ referenceNumber: cc.careContext.referenceNumber }],
                },
            },
        });
        const realOtp = env.smsSent[0].otp;

        // 2. Cross-tenant linkRefNumber (Hospital B tries Hospital A's linkRefNumber) -> ABDM-1006
        const crossTenantConfirm = await env.discoveryService.handleLinkConfirm({
            hospitalId: hospB,
            hipId: 'HFR-CITY-02',
            requestId: 'req-cross',
            payload: {
                confirmation: { linkRefNumber: initSec.linkRefNumber, token: realOtp },
            },
        });
        assert.equal(crossTenantConfirm.confirmed, false);
        assert.equal(crossTenantConfirm.errorCode, 'ABDM-1006');

        // 3. 5 wrong OTP attempts -> locks session on 5th failure with ABDM-1031
        for (let i = 1; i <= 5; i += 1) {
            const badTry = await env.discoveryService.handleLinkConfirm({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                requestId: `req-bad-${i}`,
                payload: { confirmation: { linkRefNumber: initSec.linkRefNumber, token: '000000' } },
            });
            assert.equal(badTry.confirmed, false);
            assert.equal(badTry.errorCode, 'ABDM-1031');
            assert.equal(badTry.attempts, i);
            assert.equal(badTry.status, i < 5 ? 'INIT_SENT' : 'LOCKED');
        }

        // 6th attempt even with REAL OTP must stay LOCKED
        const lockedTry = await env.discoveryService.handleLinkConfirm({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-locked-real',
            payload: { confirmation: { linkRefNumber: initSec.linkRefNumber, token: realOtp } },
        });
        assert.equal(lockedTry.confirmed, false);
        assert.equal(lockedTry.status, 'LOCKED');
        assert.equal(lockedTry.errorCode, 'ABDM-1031');

        // 4. Expired OTP -> marks EXPIRED & rejects with ABDM-1031
        await env.discoveryService.handleDiscover({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-exp-disc',
            payload: { transactionId: 'txn-exp-1', patient: { id: 'aditi.sharma@sbx' } },
        });
        const initExp = await env.discoveryService.handleLinkInit({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-exp-init',
            payload: {
                transactionId: 'txn-exp-1',
                patient: { careContexts: [{ referenceNumber: cc.careContext.referenceNumber }] },
            },
        });
        const expOtp = env.smsSent[1].otp;
        const expSession = await env.models.HipDiscoverySession.findOne({ hospitalId: hospA, transactionId: 'txn-exp-1' });
        expSession.otpExpiresAt = new Date(Date.now() - 60 * 1000);
        await expSession.save();

        const expConfirm = await env.discoveryService.handleLinkConfirm({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-exp-conf',
            payload: { confirmation: { linkRefNumber: initExp.linkRefNumber, token: expOtp } },
        });
        assert.equal(expConfirm.confirmed, false);
        assert.equal(expConfirm.status, 'EXPIRED');
        assert.equal(expConfirm.errorCode, 'ABDM-1031');
    });

    it('Scenario 6: Callback Dispatcher Isolation (matches M2 paths, keeps M1 isolated, routes each Phase 2 callback)', async () => {
        // Path matching checks
        const expectedM2Paths = [
            '/api/v3/hip/token/on-generate-token',
            '/hip/v3/links/link/token',
            '/api/v3/link/on_carecontext',
            '/api/v3/link/on-carecontext',
            '/api/v3/hip/links/context/on-notify',
            '/api/v3/hip/patients/sms/on-notify',
            '/api/v3/hip/patient/care-context/discover',
            '/api/v3/hip/link/care-context/init',
            '/api/v3/hip/link/care-context/confirm',
            '/api/v3/consent/request/hip/notify',
            '/api/v3/health-information/request',
        ];
        for (const p of expectedM2Paths) {
            assert.equal(isM2HipCallbackPath(p), true, `Expected M2 path to match: ${p}`);
        }

        // Strict M1 isolation
        assert.equal(isM2HipCallbackPath('/api/v3/hip/patient/share'), false);
        assert.equal(isM2HipCallbackPath('/patient-share/v3/patient/share'), false);
        assert.equal(isM2HipCallbackPath('/api/v3/abha/deactivate'), false);
        assert.equal(isM2HipCallbackPath('/unknown/path'), false);

        const called = [];
        const stubLinking = {
            handleOnGenerateToken: async (ctx) => { called.push(['onGenerateToken', ctx]); return { ok: 1 }; },
            handleOnCareContextLinked: async (ctx) => { called.push(['onCareContextLinked', ctx]); return { ok: 2 }; },
            handleOnContextNotify: async (ctx) => { called.push(['onContextNotify', ctx]); return { ok: 3 }; },
            handleOnSmsNotify: async (ctx) => { called.push(['onSmsNotify', ctx]); return { ok: 4 }; },
        };
        const stubDiscovery = {
            handleDiscover: async (ctx) => { called.push(['discover', ctx]); return { ok: 5 }; },
            handleLinkInit: async (ctx) => { called.push(['linkInit', ctx]); return { ok: 6 }; },
            handleLinkConfirm: async (ctx) => { called.push(['linkConfirm', ctx]); return { ok: 7 }; },
        };

        const dispatcher = createHipCallbackDispatcher({
            linkingService: stubLinking,
            discoveryService: stubDiscovery,
            consentService: null,
            dataFlowService: null,
        });

        await dispatcher.dispatch({ path: '/api/v3/hip/token/on-generate-token', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/link/on_carecontext', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/hip/links/context/on-notify', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/hip/patients/sms/on-notify', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/hip/patient/care-context/discover', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/hip/link/care-context/init', hospitalId: 'H1' });
        await dispatcher.dispatch({ path: '/api/v3/hip/link/care-context/confirm', hospitalId: 'H1' });

        assert.deepEqual(
            called.map(([routeName]) => routeName),
            ['onGenerateToken', 'onCareContextLinked', 'onContextNotify', 'onSmsNotify', 'discover', 'linkInit', 'linkConfirm']
        );

        const p3Consent = await dispatcher.dispatch({ path: '/api/v3/consent/request/hip/notify', hospitalId: 'H1' });
        assert.equal(p3Consent.handled, false);
        assert.equal(p3Consent.reason, 'PHASE_3_PENDING');

        const p3HealthInfo = await dispatcher.dispatch({ path: '/api/v3/health-information/request', hospitalId: 'H1' });
        assert.equal(p3HealthInfo.handled, false);
        assert.equal(p3HealthInfo.reason, 'PHASE_3_PENDING');

        const m1Bypass = await dispatcher.dispatch({ path: '/api/v3/hip/patient/share', hospitalId: 'H1' });
        assert.equal(m1Bypass.handled, false);
        assert.equal(m1Bypass.reason, 'UNMATCHED_PATH');
    });

    it('Scenario 7: abdmHip.controller RBAC (allows clinical/admin, denies lab/patient/cross-tenant) & proper 200/202 responses', async () => {
        const env = buildTestEnvironment();
        const { hospA, hospB, userA1 } = env.ids;
        const controller = createAbdmHipController({ linkingService: env.linkingService, models: env.models });

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                status(code) { out.statusCode = code; return this; },
                json(payload) { out.body = payload; return out; },
                _out: out,
            };
        };

        // 1. Denied roles: lab, patient, cross-tenant
        const labReq = { user: { role: 'labtechnician', hospitalId: hospA }, headers: {}, body: {}, query: {} };
        const labRes = makeRes();
        controller.authorizeHipAccess(labReq, labRes, () => { throw new Error('Should not call next'); });
        assert.equal(labRes._out.statusCode, 403);

        const patReq = { user: { role: 'patient', hospitalId: hospA }, headers: {}, body: {}, query: {} };
        const patRes = makeRes();
        controller.authorizeHipAccess(patReq, patRes, () => { throw new Error('Should not call next'); });
        assert.equal(patRes._out.statusCode, 403);

        const crossReq = { user: { role: 'doctor', hospitalId: hospA }, headers: {}, body: { hospitalId: String(hospB) }, query: {} };
        const crossRes = makeRes();
        controller.authorizeHipAccess(crossReq, crossRes, () => { throw new Error('Should not call next'); });
        assert.equal(crossRes._out.statusCode, 403);

        // 2. Allowed doctor sets effectiveHospitalId cleanly
        let nextCalled = false;
        const docReq = { user: { role: 'doctor', hospitalId: hospA }, headers: {}, body: {}, query: {} };
        const docRes = makeRes();
        controller.authorizeHipAccess(docReq, docRes, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(docReq.effectiveHospitalId, String(hospA));

        // 3. Generate token -> 202 first time, callback -> READY, second call -> 200 reused
        const genReq1 = { effectiveHospitalId: hospA, params: { patientId: String(userA1) }, body: {}, query: {} };
        const genRes1 = makeRes();
        await controller.generateLinkToken(genReq1, genRes1);
        assert.equal(genRes1._out.statusCode, 202);
        assert.equal(genRes1._out.body.status, 'PENDING');

        await env.linkingService.handleOnGenerateToken({
            hospitalId: hospA,
            payload: { response: { requestId: genRes1._out.body.requestId }, linkToken: 'ctrl-link-token' },
        });

        const genRes2 = makeRes();
        await controller.generateLinkToken(genReq1, genRes2);
        assert.equal(genRes2._out.statusCode, 200);
        assert.equal(genRes2._out.body.reused, true);

        // 4. Create care context (201) -> Link (202 LINK_REQUESTED)
        const ccReq = {
            effectiveHospitalId: hospA,
            body: {
                patientId: String(userA1),
                hiType: 'OPConsultation',
                sourceModel: 'Appointment',
                sourceRecordId: 'ctrl-rec-1',
                display: 'OPD Controller Test',
            },
        };
        const ccRes = makeRes();
        await controller.createCareContext(ccReq, ccRes);
        assert.equal(ccRes._out.statusCode, 201);

        const linkReq = { effectiveHospitalId: hospA, params: { patientId: String(userA1) }, body: {}, query: {} };
        const linkRes = makeRes();
        await controller.linkPatientCareContexts(linkReq, linkRes);
        assert.equal(linkRes._out.statusCode, 202);
        assert.equal(linkRes._out.body.linkStatus, 'LINK_REQUESTED');
    });
});
