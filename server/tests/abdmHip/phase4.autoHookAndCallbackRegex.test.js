'use strict';
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

// Enforce strict outbound guard BEFORE importing ABDM modules
installOutboundGuard();

const {
    HipLinkToken,
    HipCareContext,
    HipSmsNotification,
} = require('../../src/models/abdmHip');

const { ABDM_CALLBACK_PATH } = require('../../src/modules/abdm/abdm.callbacks');
const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const { createPatientResolver } = require('../../src/modules/abdmHip/hipPatientResolver.service');
const { createHipLinkingService } = require('../../src/modules/abdmHip/hipLinking.service');
const { createHipAutoHookService } = require('../../src/modules/abdmHip/hipAutoHook.service');
const {
    matchM2HipCallbackRoute,
    isM2HipCallbackPath,
} = require('../../src/modules/abdmHip/hipCallback.dispatcher');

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

function createInMemoryMongooseModel(RealModel) {
    const store = [];

    function attachSave(doc) {
        doc.save = async function saveMock() {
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
        async create(payload) {
            const doc = attachSave(new RealModel(payload));
            const err = doc.validateSync();
            if (err) throw err;
            store.push(doc);
            return doc;
        },
        findOne(query = {}) {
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
        find(query = {}) {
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

function createStaticModel(items) {
    const queryWrap = (result) => ({
        select() { return this; },
        lean() { return Promise.resolve(result); },
        then(res, rej) { return Promise.resolve(result).then(res, rej); },
    });
    return {
        findOne(filter) {
            const found = items.find((d) => matchesQuery(d, filter)) || null;
            return queryWrap(found);
        },
        find(filter) {
            const list = items.filter((d) => matchesQuery(d, filter));
            return queryWrap(list);
        },
    };
}

describe('ABDM M2 HIP Phase 4 — Clinical Auto-Hooks & Callback Regex Parity (Offline)', () => {
    const savedEnv = {
        autoHookFlag: process.env.ABDM_M2_AUTO_HOOK_ENABLED,
        encKey: process.env.ABDM_TOKEN_ENCRYPTION_KEY,
    };

    let hospitalId;
    let disabledHospitalId;
    let verifiedPatientId;
    let unverifiedPatientId;
    let gatewayCalls;
    let autoHook;
    let models;

    beforeEach(() => {
        delete process.env.ABDM_M2_AUTO_HOOK_ENABLED;
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

        hospitalId = oid();
        disabledHospitalId = oid();
        verifiedPatientId = oid();
        unverifiedPatientId = oid();
        gatewayCalls = [];

        const hospitals = [
            {
                _id: hospitalId,
                name: 'Apex Clinical Hospital',
                isActive: true,
                abdm: { enabled: true, hipId: 'HIP-APEX-001' },
            },
            {
                _id: disabledHospitalId,
                name: 'Non-ABDM Clinic',
                isActive: true,
                abdm: { enabled: false, hipId: '' },
            },
        ];

        const users = [
            {
                _id: verifiedPatientId,
                hospitalId,
                name: 'Aarav Verma',
                phone: '9876543210',
                gender: 'M',
                dob: new Date('1992-05-14T00:00:00Z'),
                patientId: 'MRN-VER-01',
                isActive: true,
                abdm: {
                    isVerified: true,
                    abhaAddress: 'aarav.verma@sbx',
                    abhaNumber: '91-1234-5678-9012',
                },
            },
            {
                _id: unverifiedPatientId,
                hospitalId,
                name: 'Riya Gupta',
                phone: '9876500001',
                gender: 'F',
                dob: new Date('1995-08-20T00:00:00Z'),
                patientId: 'MRN-UNV-02',
                isActive: true,
                abdm: {
                    isVerified: false,
                    abhaAddress: '',
                },
            },
        ];

        models = {
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };

        const patientResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel(hospitals),
                User: createStaticModel(users),
                ClinicPatient: createStaticModel([]),
            },
        });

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

        const linkingService = createHipLinkingService({
            models,
            gateway,
            patientResolver,
        });

        autoHook = createHipAutoHookService({
            linkingService,
            patientResolver,
            models,
            logger: { warn() {} },
        });
    });

    afterEach(() => {
        if (savedEnv.autoHookFlag === undefined) delete process.env.ABDM_M2_AUTO_HOOK_ENABLED;
        else process.env.ABDM_M2_AUTO_HOOK_ENABLED = savedEnv.autoHookFlag;
        if (savedEnv.encKey === undefined) delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        else process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedEnv.encKey;
    });

    after(() => {
        restoreOutboundGuard();
    });

    it('OPD consultation hook registers OPConsultation + Prescription and auto-links when a 6-month HipLinkToken is READY', async () => {
        const tokenDoc = await models.HipLinkToken.create({
            hospitalId,
            hipId: 'HIP-APEX-001',
            patientId: verifiedPatientId,
            patientModel: 'User',
            abhaAddress: 'aarav.verma@sbx',
            requestId: 'req-tok-1',
            status: 'READY',
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 90 * 24 * 3600 * 1000),
        });
        tokenDoc.encryptLinkToken('live-6m-link-token-abc');
        await tokenDoc.save();

        const apptId = oid();
        const res = await autoHook.onOpdConsultationCompleted({
            hospitalId,
            appointmentId: apptId,
            patientId: verifiedPatientId,
            patientModel: 'User',
            recordDate: '2026-12-08T09:30:00.000Z',
            hasConsultation: true,
            hasPrescription: true,
        });

        assert.equal(res.skipped, false);
        assert.equal(res.linkTriggered, true);
        assert.equal(res.linkStatus, 'LINK_REQUESTED');
        assert.equal(res.careContextRefs.length, 2);
        assert.match(res.careContextRefs[0], /^CC-OPD-/);
        assert.match(res.careContextRefs[1], /^CC-RX-/);

        assert.equal(gatewayCalls.length, 1);
        assert.ok(gatewayCalls[0].url.endsWith(hipConstants.HIP_V3_PATHS.LINK_CARE_CONTEXT));
        assert.equal(gatewayCalls[0].headers['X-LINK-TOKEN'], 'live-6m-link-token-abc');

        assert.equal(models.HipCareContext._store.length, 2);
        for (const cc of models.HipCareContext._store) {
            assert.equal(cc.sourceDb, 'master');
            assert.equal(cc.sourceModel, 'Appointment');
            assert.equal(cc.linkStatus, 'LINK_REQUESTED');
        }
    });

    it('OPD consultation hook keeps CareContext in CREATED state without throwing when no usable token exists', async () => {
        const apptId = oid();
        const res = await autoHook.onOpdConsultationCompleted({
            hospitalId,
            appointmentId: apptId,
            patientId: verifiedPatientId,
            hasConsultation: true,
            hasPrescription: false,
            autoGenerateToken: false,
        });

        assert.equal(res.skipped, false);
        assert.equal(res.linkTriggered, false);
        assert.equal(res.reason, 'NO_USABLE_LINK_TOKEN');
        assert.equal(gatewayCalls.length, 0);
        assert.equal(models.HipCareContext._store[0].linkStatus, 'CREATED');

        // With autoGenerateToken=true, queues token request asynchronously
        const res2 = await autoHook.onOpdConsultationCompleted({
            hospitalId,
            appointmentId: oid(),
            patientId: verifiedPatientId,
            autoGenerateToken: true,
        });
        assert.equal(res2.linkTriggered, false);
        assert.equal(res2.tokenRequested, true);
        assert.equal(res2.reason, 'LINK_TOKEN_REQUESTED');
        assert.equal(gatewayCalls.length, 1);
        assert.ok(gatewayCalls[0].url.endsWith(hipConstants.HIP_V3_PATHS.GENERATE_LINK_TOKEN));
    });

    it('Lab release, IPD discharge (tenant DB), and Document upload hooks register exact HI types and source mappings', async () => {
        const labId = oid();
        const labRes = await autoHook.onLabReportReleased({
            hospitalId,
            labReportId: labId,
            reportNumber: 'LAB-2026-88',
            patientId: verifiedPatientId,
            recordDate: '2026-12-08T11:00:00.000Z',
        });
        assert.equal(labRes.skipped, false);
        assert.equal(labRes.careContext.hiType, 'DiagnosticReport');
        assert.equal(labRes.careContext.sourceDb, 'master');
        assert.equal(labRes.careContext.sourceModel, 'LabReport');
        assert.equal(labRes.careContext.metadata.reportNumber, 'LAB-2026-88');

        const admId = oid();
        const ipdRes = await autoHook.onIpdDischargeFinalized({
            hospitalId,
            admissionId: admId,
            ipdNumber: 'IPD-4402',
            patientId: unverifiedPatientId,
            recordDate: '2026-12-08T12:00:00.000Z',
        });
        assert.equal(ipdRes.skipped, false);
        assert.equal(ipdRes.careContext.hiType, 'DischargeSummary');
        assert.equal(ipdRes.careContext.sourceDb, 'tenant');
        assert.equal(ipdRes.careContext.sourceModel, 'Admission');
        assert.equal(ipdRes.careContext.metadata.ipdNumber, 'IPD-4402');
        assert.equal(ipdRes.linkTriggered, false);
        assert.equal(ipdRes.reason, 'PATIENT_ABHA_NOT_VERIFIED');

        const docId = oid();
        const docRes = await autoHook.onClinicalDocumentUploaded({
            hospitalId,
            sourceModel: 'UserDocument',
            sourceRecordId: docId,
            patientId: verifiedPatientId,
            hiType: 'HealthDocumentRecord',
        });
        assert.equal(docRes.skipped, false);
        assert.equal(docRes.careContext.hiType, 'HealthDocumentRecord');
        assert.equal(docRes.careContext.sourceDb, 'master');
        assert.equal(docRes.careContext.sourceModel, 'UserDocument');
    });

    it('Fail-safe containment guarantees all 4 hooks swallow internal errors without ever throwing to clinical callers', async () => {
        const warnings = [];
        const brokenHook = createHipAutoHookService({
            patientResolver: {
                async resolveActiveHospitalById() {
                    throw new Error('Simulated Mongo primary stepdown');
                },
                async resolvePatientById() {
                    throw new Error('Should not reach');
                },
            },
            linkingService: {
                async createOrUpsertCareContext() {
                    throw new Error('Should not reach');
                },
            },
            logger: { warn: (...args) => warnings.push(args.join(' ')) },
        });

        const results = await Promise.all([
            brokenHook.onOpdConsultationCompleted({ hospitalId, appointmentId: oid(), patientId: verifiedPatientId }),
            brokenHook.onLabReportReleased({ hospitalId, labReportId: oid(), patientId: verifiedPatientId }),
            brokenHook.onIpdDischargeFinalized({ hospitalId, admissionId: oid(), patientId: verifiedPatientId }),
            brokenHook.onClinicalDocumentUploaded({ hospitalId, sourceModel: 'Report', sourceRecordId: oid(), patientId: verifiedPatientId }),
        ]);

        for (const r of results) {
            assert.equal(r.safeFailed, true);
            assert.equal(r.error, 'Simulated Mongo primary stepdown');
        }
        assert.equal(warnings.length, 4);
    });

    it('Skips cleanly when ABDM_M2_AUTO_HOOK_ENABLED=false or hospital ABDM is disabled', async () => {
        const disabledHospRes = await autoHook.onLabReportReleased({
            hospitalId: disabledHospitalId,
            labReportId: oid(),
            patientId: verifiedPatientId,
        });
        assert.equal(disabledHospRes.skipped, true);
        assert.equal(disabledHospRes.reason, 'ABDM_NOT_ENABLED');

        process.env.ABDM_M2_AUTO_HOOK_ENABLED = 'false';
        const flagOffRes = await autoHook.onOpdConsultationCompleted({
            hospitalId,
            appointmentId: oid(),
            patientId: verifiedPatientId,
        });
        assert.equal(flagOffRes.skipped, true);
        assert.equal(flagOffRes.reason, 'AUTO_HOOK_DISABLED');
    });

    it('ABDM_CALLBACK_PATH in existing abdm.callbacks.js already matches all 9 HIE-CM v3 M2 callback paths read-only', () => {
        assert.ok(ABDM_CALLBACK_PATH instanceof RegExp);

        const m2Paths = [
            { path: '/v3/hip/v3/links/link/token', expectedRoute: 'onGenerateToken' },
            { path: '/v3/token/on-generate-token', expectedRoute: 'onGenerateToken' },
            { path: '/hip/v3/links/link/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/hip/v3/link/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/hip/v3/links/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/v3/hip/link/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/v3/hip/links/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/v3/hip/v3/link/on-carecontext', expectedRoute: 'onCareContextLinked' },
            { path: '/hip/v3/link/context/on-notify', expectedRoute: 'onContextNotify' },
            { path: '/v3/hip/link/context/on-notify', expectedRoute: 'onContextNotify' },
            { path: '/v3/hip/links/context/on-notify', expectedRoute: 'onContextNotify' },
            { path: '/hip/v3/links/context/on-notify', expectedRoute: 'onContextNotify' },
            { path: '/v3/hip/patients/sms/on-notify', expectedRoute: 'onSmsNotify' },
            { path: '/hip/v3/patients/sms/on-notify', expectedRoute: 'onSmsNotify' },
            { path: '/user-initiated-linking/v3/patient/care-context/discover', expectedRoute: 'discover' },
            { path: '/v3/user-initiated-linking/patient/care-context/discover', expectedRoute: 'discover' },
            { path: '/user-initiated-linking/v3/link/care-context/init', expectedRoute: 'linkInit' },
            { path: '/user-initiated-linking/v3/link/care-context/confirm', expectedRoute: 'linkConfirm' },
            { path: '/consent/v3/request/hip/notify', expectedRoute: 'consentNotify' },
            { path: '/v3/consent/request/hip/notify', expectedRoute: 'consentNotify' },
            { path: '/data-flow/v3/health-information/request', expectedRoute: 'healthInfoRequest' },
            { path: '/v3/data-flow/health-information/request', expectedRoute: 'healthInfoRequest' },
        ];

        for (const item of m2Paths) {
            assert.equal(
                ABDM_CALLBACK_PATH.test(item.path),
                true,
                `ABDM_CALLBACK_PATH failed to match ${item.path}`
            );
            const matched = matchM2HipCallbackRoute(item.path);
            assert.ok(matched, `matchM2HipCallbackRoute failed to match ${item.path}`);
            assert.equal(matched.name, item.expectedRoute);
            assert.equal(isM2HipCallbackPath(item.path), true);
        }

        // Verify M1 / UI / non-ABDM consent API isolation
        assert.equal(ABDM_CALLBACK_PATH.test('/v3/patient/share'), true);
        assert.equal(ABDM_CALLBACK_PATH.test('/consent/v3/request/hip/notify'), true);
        assert.equal(ABDM_CALLBACK_PATH.test('/consent/request/hip/notify'), true);
        assert.equal(ABDM_CALLBACK_PATH.test('/consent/on-fetch'), true);
        assert.equal(ABDM_CALLBACK_PATH.test('/api/v3/health-information/cm/on-request'), true);
        assert.equal(ABDM_CALLBACK_PATH.test('/api/consent/categories'), false);
        assert.equal(ABDM_CALLBACK_PATH.test('/api/consent/templates'), false);
        assert.equal(ABDM_CALLBACK_PATH.test('/api/consent/stats'), false);
        assert.equal(isM2HipCallbackPath('/v3/patient/share'), false);
        assert.equal(isM2HipCallbackPath('/v0.5/users/auth/on-fetch-modes'), false);
        assert.equal(ABDM_CALLBACK_PATH.test('/api/abdm/hip/consents'), false);
    });
});
