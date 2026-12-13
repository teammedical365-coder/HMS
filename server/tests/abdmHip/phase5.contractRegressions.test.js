'use strict';
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

installOutboundGuard();

const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipConsentArtefact,
    HipDataTransferJob,
    HipSmsNotification,
} = require('../../src/models/abdmHip');

const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const { HipGatewayAdapter } = require('../../src/modules/abdmHip/hipGateway.adapter');
const { createPatientResolver } = require('../../src/modules/abdmHip/hipPatientResolver.service');
const { createHipLinkingService } = require('../../src/modules/abdmHip/hipLinking.service');
const { createHipDiscoveryService } = require('../../src/modules/abdmHip/hipDiscovery.service');
const { createHipConsentService } = require('../../src/modules/abdmHip/hipConsent.service');
const { createHipDataFlowService } = require('../../src/modules/abdmHip/hipDataFlow.service');
const hipFhirBuilder = require('../../src/modules/abdmHip/hipFhirBuilder.service');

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
                if (!cond.$in.map(String).includes(String(val))) return false;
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
                        return resolve(hit ? (leanFlag ? hit.toObject() : hit) : null);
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
                for (const [k, v] of Object.entries(update.$set)) setNested(doc, k, v);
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
                    for (const [k, v] of Object.entries(update.$set)) setNested(doc, k, v);
                }
                modified += 1;
            }
            return { matchedCount: modified, modifiedCount: modified };
        },
    };
}

function createStaticModel(items) {
    const chain = (res) => ({
        select() { return this; },
        lean() { return Promise.resolve(res); },
        then(r, rej) { return Promise.resolve(res).then(r, rej); },
    });
    return {
        findOne(q) { return chain(items.find((d) => matchesQuery(d, q)) || null); },
        find(q) { return chain(items.filter((d) => matchesQuery(d, q))); },
    };
}

const ABDM_ALLOWED_CHARS_REGEX = /^[a-zA-Z0-9_\-@,. "':|()/]{0,255}$/;

describe('ABDM M2 HIP Contract Regression Fixes (Stage 1 Audit Verification)', () => {
    const savedEncKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
    let hospA;
    let userA;
    let models;
    let gatewayCalls;
    let gateway;
    let linkingService;
    let patientResolver;

    beforeEach(() => {
        process.env.ABDM_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        hospA = oid();
        userA = oid();
        gatewayCalls = [];

        const hospitals = [{
            _id: hospA,
            name: 'Apollo Care Hospital',
            isActive: true,
            abdm: { enabled: true, hipId: 'HFR-APOLLO-01' },
        }];
        const users = [{
            _id: userA,
            hospitalId: hospA,
            name: 'Aditi Sharma',
            phone: '9876543210',
            gender: 'F',
            dob: '1993-08-19',
            patientId: 'APL-101',
            isActive: true,
            abdm: {
                isVerified: true,
                abhaAddress: 'aditi.sharma@sbx',
                abhaNumber: '12-3456-7890-1234',
            },
        }];

        models = {
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipDiscoverySession: createInMemoryMongooseModel(HipDiscoverySession),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };

        patientResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel(hospitals),
                User: createStaticModel(users),
                ClinicPatient: createStaticModel([]),
            },
        });

        gateway = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'mock-jwt',
            httpClient: async (reqCfg) => {
                gatewayCalls.push(reqCfg);
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });

        linkingService = createHipLinkingService({ models, gateway, patientResolver });
    });

    afterEach(() => {
        if (savedEncKey === undefined) delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        else process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedEncKey;
    });

    after(() => {
        restoreOutboundGuard();
    });

    it('Fix 1: POST /hip/v3/link/context/notify emits exact notification wrapper and rejects legacy shape', async () => {
        const { careContext } = await linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-reg-1',
            display: 'OPD Visit - 08 Dec 2026',
        });
        careContext.linkStatus = 'LINKED';
        await careContext.save();

        const res = await linkingService.notifyCareContextUpdated({
            hospitalId: hospA,
            careContextReference: careContext.referenceNumber,
            date: '2026-12-08T12:00:00.000Z',
        });
        assert.equal(res.accepted, true);
        assert.equal(gatewayCalls.length, 1);

        const body = gatewayCalls[0].data;
        assert.ok(body.notification);
        assert.equal('abhaAddress' in body, false);
        assert.equal('patient' in body, false);
        assert.deepEqual(body.notification.patient, { id: 'aditi.sharma@sbx' });
        assert.deepEqual(body.notification.careContext, {
            patientReference: 'APL-101',
            careContextReference: careContext.referenceNumber,
        });
        assert.deepEqual(body.notification.hiTypes, ['OPConsultation']);
        assert.equal(body.notification.date, '2026-12-08T12:00:00.000Z');
        assert.deepEqual(body.notification.hip, { id: 'HFR-APOLLO-01' });

        await assert.rejects(
            () => gateway.linkContextNotify({
                hipId: 'HFR-APOLLO-01',
                body: { abhaAddress: 'aditi@sbx', patient: { referenceNumber: 'APL-101' } },
            }),
            /requires a 'notification' payload object/
        );
    });

    it('Fix 2: POST /hip/v3/link/patient/links/sms/notify2 strips careContextInfo & receiverName and omits X-HIP-ID', async () => {
        const smsRes = await linkingService.sendSmsDeepLink({
            hospitalId: hospA,
            patientId: userA,
            careContextInfo: 'OPD Visit Summary',
        });
        assert.equal(smsRes.accepted, true);
        assert.equal(gatewayCalls.length, 1);

        const gwCall = gatewayCalls[0];
        assert.equal(gwCall.url, `https://dev.abdm.gov.in/api/hiecm${hipConstants.HIP_V3_PATHS.SMS_NOTIFY}`);
        assert.equal('X-HIP-ID' in gwCall.headers, false, 'X-HIP-ID should not be emitted on sms/notify2');
        assert.equal(gwCall.headers['X-CM-ID'], 'sbx');
        assert.equal(gwCall.headers.Authorization, 'Bearer mock-jwt');

        const notif = gwCall.data.notification;
        assert.equal(notif.phoneNo, '+919876543210');
        assert.deepEqual(notif.hip, { id: 'HFR-APOLLO-01', name: 'Apollo Care Hospital' });
        assert.equal('careContextInfo' in notif, false);
        assert.equal('receiverName' in notif, false);

        // Local audit DB still retains careContextInfo
        const stored = await models.HipSmsNotification.findOne({ hospitalId: hospA, requestId: smsRes.requestId });
        assert.equal(stored.careContextInfo, 'OPD Visit Summary');

        await assert.rejects(
            () => gateway.sendSmsNotify({
                hipId: 'HFR-APOLLO-01',
                body: {
                    notification: {
                        phoneNo: '+919876543210',
                        careContextInfo: 'Legacy extra field',
                        hip: { id: 'HFR-APOLLO-01', name: 'Apollo Care Hospital' },
                    },
                },
            }),
            /must not include legacy receiverName or careContextInfo/
        );
    });

    it('Fix 3: normalizeAbdmErrorCode handles trailing ": " on ABDM-1056, ABDM-1026, and ABDM-1038 callbacks', async () => {
        const seedCtx = async (reqId, recId) => {
            const { careContext } = await linkingService.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'OPConsultation',
                sourceModel: 'Appointment',
                sourceRecordId: recId,
                display: `Visit ${recId}`,
            });
            careContext.linkStatus = 'LINK_REQUESTED';
            careContext.lastRequestId = reqId;
            await careContext.save();
            return careContext;
        };
        const seedToken = async (tag) => {
            const tok = await models.HipLinkToken.create({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                patientId: userA,
                patientModel: 'User',
                abhaAddress: 'aditi.sharma@sbx',
                requestId: `tok-${tag}`,
            });
            tok.encryptLinkToken(`secret-${tag}`);
            await tok.save();
            return tok;
        };

        const cc1056 = await seedCtx('req-trailing-1056', 't1056');
        const r1056 = await linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: { response: { requestId: 'req-trailing-1056' }, error: { code: 'ABDM-1056: ', message: 'Already linked' } },
        });
        assert.equal(r1056.result, 'LINKED');
        assert.equal((await models.HipCareContext.findOne({ _id: cc1056._id })).linkStatus, 'LINKED');

        const tok1026 = await seedToken('1026');
        await seedCtx('req-trailing-1026', 't1026');
        const r1026 = await linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: { response: { requestId: 'req-trailing-1026' }, error: { code: 'ABDM-1026: ', message: 'Expired token' } },
        });
        assert.equal(r1026.errorCode, 'ABDM-1026');
        assert.equal((await models.HipLinkToken.findOne({ _id: tok1026._id })).status, 'EXPIRED');

        const tok1038 = await seedToken('1038');
        await seedCtx('req-trailing-1038', 't1038');
        const r1038 = await linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: { response: { requestId: 'req-trailing-1038' }, error: { code: 'ABDM-1038: ', message: 'Mismatch' } },
        });
        assert.equal(r1038.errorCode, 'ABDM-1038');
        assert.equal((await models.HipLinkToken.findOne({ _id: tok1038._id })).status, 'REVOKED');
    });

    it('Fix 4: Callbacks handle resp.requestId, top-level status=ERRORED, and acknowledgement.status=ERRORED', async () => {
        const { careContext } = await linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA,
            hiType: 'Prescription',
            sourceModel: 'Appointment',
            sourceRecordId: 'cb-fail-1',
            display: 'Rx 1',
        });
        careContext.linkStatus = 'LINK_REQUESTED';
        careContext.lastRequestId = 'req-err-status';
        careContext.lastNotifyRequestId = 'req-notify-err';
        await careContext.save();

        // Top-level status: 'ERRORED' without error object must fail, NOT link
        const errRes = await linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: { response: { requestId: 'req-err-status' }, status: 'ERRORED' },
        });
        assert.equal(errRes.result, 'FAILED');
        assert.equal((await models.HipCareContext.findOne({ _id: careContext._id })).linkStatus, 'FAILED');

        // resp.requestId correlation + 'Successfully Linked care context' succeeds
        careContext.linkStatus = 'LINK_REQUESTED';
        careContext.lastRequestId = 'req-resp-ok';
        await careContext.save();
        const okRes = await linkingService.handleOnCareContextLinked({
            hospitalId: hospA,
            payload: {
                resp: { requestId: 'req-resp-ok' },
                status: 'Successfully Linked care context',
            },
        });
        assert.equal(okRes.result, 'LINKED');

        // onContextNotify with acknowledgement.status = 'ERRORED' and resp.requestId marks FAILED
        const notifyFail = await linkingService.handleOnContextNotify({
            hospitalId: hospA,
            payload: {
                resp: { requestId: 'req-notify-err' },
                acknowledgement: { status: 'ERRORED' },
            },
        });
        assert.equal(notifyFail.result, 'FAILED');

        // onSmsNotify with acknowledgement.status = 'ERRORED' (without error) marks FAILED
        await models.HipSmsNotification.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            patientId: userA,
            requestId: 'req-sms-err',
            phoneNoMasked: '******3210',
            status: 'REQUESTED',
        });
        const smsFail = await linkingService.handleOnSmsNotify({
            hospitalId: hospA,
            payload: {
                resp: { requestId: 'req-sms-err' },
                acknowledgement: { status: 'ERRORED' },
            },
        });
        assert.equal(smsFail.result, 'FAILED');
        assert.equal((await models.HipSmsNotification.findOne({ requestId: 'req-sms-err' })).status, 'FAILED');
    });

    it('Minor Polish: Character regex compliance, OTP lockout message, DataFlow error sanitization, & FHIR terminology checks', async () => {
        const cleaned = hipConstants.sanitizeCareContextDisplay('Lab — Dr. Rao’s Scan & Report; Test #4');
        assert.match(cleaned, ABDM_ALLOWED_CHARS_REGEX);
        assert.equal(cleaned.includes(';'), false);
        assert.equal(cleaned.includes('—'), false);
        assert.equal(cleaned.includes('&'), false);

        // OTP lockout error contains no ';'
        const discovery = createHipDiscoveryService({
            models,
            gateway,
            patientResolver,
            smsSender: async () => ({ sent: true }),
        });
        await models.HipDiscoverySession.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            transactionId: 'tx-lock-1',
            abhaAddress: 'aditi.sharma@sbx',
            patientId: userA,
            patientModel: 'User',
            patientReference: 'APL-101',
            linkRefNumber: 'link-ref-lock',
            otpHash: 'deadbeef',
            otpSalt: 'salt',
            otpExpiresAt: new Date(Date.now() + 600000),
            attempts: 4,
            maxAttempts: 5,
            status: 'INIT_SENT',
        });
        await discovery.handleLinkConfirm({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-otp-fail',
            payload: { confirmation: { linkRefNumber: 'link-ref-lock', token: '000000' } },
        });
        const lockCall = gatewayCalls[gatewayCalls.length - 1];
        assert.match(lockCall.data.error.message, ABDM_ALLOWED_CHARS_REGEX);
        assert.equal(lockCall.data.error.message.includes(';'), false);

        // DataFlow statusResponses description sanitizes unsafe chars from exceptions
        const consentSvc = createHipConsentService({ models, gateway, patientResolver });
        const crypto = require('../../src/modules/abdmHip/hipCrypto.service');
        const hiuKeys = crypto.generateKeyMaterial();
        const dataFlow = createHipDataFlowService({
            models,
            gateway,
            patientResolver: {
                ...patientResolver,
                async resolveClinicalSourceRecord() {
                    throw new Error('DB error; unexpected token & failure — retry');
                },
            },
            consentService: consentSvc,
            fhirBuilder: hipFhirBuilder,
            config: { dataPushEnabled: true },
        });
        const consent = await models.HipConsentArtefact.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            consentId: 'c-san-1',
            status: 'GRANTED',
            patientAbhaAddress: 'aditi.sharma@sbx',
            hiTypes: ['OPConsultation'],
            permission: {
                dateRange: { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z') },
                dataEraseAt: new Date(Date.now() + 86400000),
            },
        });
        const cc = await linkingService.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'df-san-1',
            recordDate: '2026-06-01T00:00:00Z',
            display: 'Visit 1',
        });
        cc.careContext.linkStatus = 'LINKED';
        await cc.careContext.save();

        const dfOut = await dataFlow.handleHealthInfoRequest({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-df-san',
            payload: {
                transactionId: 'tx-df-san-1',
                hiRequest: {
                    consent: { id: consent.consentId },
                    dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
                    dataPushUrl: 'https://hiu.example.in/push',
                    keyMaterial: hiuKeys.keyMaterial,
                },
            },
        });
        assert.match(dfOut.careContextStatuses[0].description, ABDM_ALLOWED_CHARS_REGEX);
        assert.equal(dfOut.careContextStatuses[0].description.includes(';'), false);

        // FHIR R4 terminology & non-empty valueString checks
        const opdBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'OPConsultation',
            hospital: { _id: hospA, name: 'Apollo Care', abdm: { hipId: 'HFR-APOLLO-01' } },
            patient: { patientReference: 'APL-101', name: 'Aditi', gender: 'F', dob: '1993-08-19' },
            sourceRecord: { diagnosis: 'Viral Fever' },
            careContext: { referenceNumber: 'CC-OPD-F1', recordDate: new Date() },
        });
        const opdComp = opdBundle.entry[0].resource;
        const diagSec = opdComp.section.find((s) => s.title === 'Diagnosis');
        assert.equal(diagSec.code.coding[0].system, 'http://loinc.org');
        assert.equal(diagSec.code.coding[0].code, '29308-4');

        const wellnessBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'WellnessRecord',
            hospital: { _id: hospA, name: 'Apollo Care', abdm: { hipId: 'HFR-APOLLO-01' } },
            patient: { patientReference: 'APL-101', name: 'Aditi', gender: 'F', dob: '1993-08-19' },
            sourceRecord: { vitals: { pulse: 72 } },
            careContext: { referenceNumber: 'CC-WEL-F1', recordDate: new Date() },
        });
        assert.notEqual(wellnessBundle.entry[0].resource.type.coding[0].code, '41000179103');
        assert.equal(wellnessBundle.entry[0].resource.type.coding[0].system, 'http://loinc.org');

        const labBundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'DiagnosticReport',
            hospital: { _id: hospA, name: 'Apollo Care', abdm: { hipId: 'HFR-APOLLO-01' } },
            patient: { patientReference: 'APL-101', name: 'Aditi', gender: 'F', dob: '1993-08-19' },
            sourceRecord: {
                tests: [{ testName: 'Urine Test', parameters: [{ parameterName: 'Color', enteredValue: '' }] }],
            },
            careContext: { referenceNumber: 'CC-LAB-F1', recordDate: new Date() },
        });
        const obsEntry = labBundle.entry.find((e) => e.resource.resourceType === 'Observation');
        assert.equal(obsEntry.resource.valueString, 'Recorded');

        // validateFhirBundle rejects non-final composition or empty section
        const broken = JSON.parse(JSON.stringify(opdBundle));
        broken.entry[0].resource.status = 'preliminary';
        assert.throws(() => hipFhirBuilder.validateFhirBundle(broken, 'OPConsultation'), /Composition\.status must be 'final'/);
        broken.entry[0].resource.status = 'final';
        broken.entry[0].resource.section = [];
        assert.throws(() => hipFhirBuilder.validateFhirBundle(broken, 'OPConsultation'), /Composition\.section must be a non-empty array/);
    });

    it('Fix 5: First-time patient generateLinkToken upsert (setDefaultsOnInsert) and getLinkTokenStatus handle null issuedAt cleanly', async () => {
        // 1. Real Mongoose setDefaultsOnInsert on HipLinkToken.schema must not throw TypeError (this === null)
        const setDefaultsOnInsert = require('mongoose/lib/helpers/setDefaultsOnInsert');
        const applied = setDefaultsOnInsert(
            {},
            HipLinkToken.schema,
            { $set: { status: 'PENDING' } },
            { upsert: true, setDefaultsOnInsert: true }
        );
        assert.equal(applied.$setOnInsert.issuedAt, null);
        assert.equal(applied.$setOnInsert.expiresAt, null);

        // 2. Wrap models.HipLinkToken.findOneAndUpdate so upsert runs real Mongoose setDefaultsOnInsert
        const origFindOneAndUpdate = models.HipLinkToken.findOneAndUpdate.bind(models.HipLinkToken);
        models.HipLinkToken.findOneAndUpdate = async (query, update, opts = {}) => {
            if (opts && opts.upsert) {
                setDefaultsOnInsert(query, HipLinkToken.schema, update, { ...opts, setDefaultsOnInsert: true });
            }
            return origFindOneAndUpdate(query, update, opts);
        };

        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const controller = createAbdmHipController({ linkingService, patientResolver, models });
        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        // 3. Initial GET status with zero prior HipLinkToken records
        const r0 = makeRes();
        await controller.getLinkTokenStatus({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User' },
        }, r0.res);
        assert.equal(r0.out.statusCode, 200);
        assert.deepEqual(r0.out.body, {
            success: true,
            data: {
                status: 'NOT_REQUESTED',
                isUsable: false,
                abhaAddress: null,
                requestId: null,
                issuedAt: null,
                expiresAt: null,
                lastUsedAt: null,
                revokedAt: null,
                error: null,
            },
        });

        // 4. First-time POST generateLinkToken succeeds with 202 PENDING and null issuedAt/expiresAt
        const r1 = makeRes();
        await controller.generateLinkToken({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: {},
            body: { patientModel: 'User' },
        }, r1.res);
        assert.equal(r1.out.statusCode, 202);
        assert.equal(r1.out.body.success, true);
        assert.equal(r1.out.body.reused, false);
        assert.equal(r1.out.body.status, 'PENDING');
        assert.equal(r1.out.body.tokenStatus, 'PENDING');
        assert.equal(r1.out.body.issuedAt, null);
        assert.equal(r1.out.body.expiresAt, null);
        assert.equal(r1.out.body.abhaAddress, 'aditi.sharma@sbx');
        assert.ok(r1.out.body.requestId);

        // 5. Subsequent GET status reports PENDING cleanly without fake expiry
        const r2 = makeRes();
        await controller.getLinkTokenStatus({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User' },
        }, r2.res);
        assert.equal(r2.out.statusCode, 200);
        assert.equal(r2.out.body.data.status, 'PENDING');
        assert.equal(r2.out.body.data.isUsable, false);
        assert.equal(r2.out.body.data.issuedAt, null);
        assert.equal(r2.out.body.data.expiresAt, null);

        // 6. Active PENDING blocks forceRefresh retry (409 LINK_TOKEN_PENDING), then after callback failure, gateway 503 failure marks token FAILED cleanly
        const failingGw = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'mock-jwt',
            httpClient: async () => { throw new Error('ABDM Sandbox 503'); },
        });
        const failingSvc = createHipLinkingService({ models, gateway: failingGw, patientResolver });
        await assert.rejects(
            () => failingSvc.generateLinkToken({ hospitalId: hospA, patientId: userA, forceRefresh: true }),
            (err) => err && err.status === 409 && err.code === 'LINK_TOKEN_PENDING'
        );
        await linkingService.handleOnGenerateToken({
            hospitalId: hospA,
            payload: { response: { requestId: r1.out.body.requestId }, error: { code: 'ABDM-9999', message: 'Expired attempt' } },
        });
        await assert.rejects(
            () => failingSvc.generateLinkToken({ hospitalId: hospA, patientId: userA, forceRefresh: true }),
            /ABDM Sandbox 503/
        );
        const failedTok = await models.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA });
        assert.equal(failedTok.status, 'FAILED');
        assert.match(failedTok.error.message, /ABDM Sandbox 503/);
    });

    it('Fix 6: link-token/generate logs upstream HTTP errors once and surfaces abdmStatus & abdmError without breaking existing error fields', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');

        const capturedLogs = [];
        const origConsoleError = console.error;
        console.error = (...args) => { capturedLogs.push(args); };

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        try {
            // Case A: Outbound ABDM HTTP error (Axios-style err.response)
            const axiosErr = new Error('Request failed with status code 400');
            axiosErr.status = 400;
            axiosErr.config = {
                method: 'post',
                url: 'https://dev.abdm.gov.in/api/hiecm/hip/v3/link/token/generate',
            };
            axiosErr.response = {
                status: 400,
                headers: { 'x-request-id': 'gw-err-1', 'content-type': 'application/json' },
                data: { error: { code: 'ABDM-1101', message: 'Invalid field' } },
            };

            const httpErrGw = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'mock-jwt',
                httpClient: async () => { throw axiosErr; },
            });
            const httpErrSvc = createHipLinkingService({ models, gateway: httpErrGw, patientResolver });
            const ctrlA = createAbdmHipController({ linkingService: httpErrSvc, patientResolver, models });

            const rA = makeRes();
            await ctrlA.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', forceRefresh: true },
            }, rA.res);

            assert.equal(rA.out.statusCode, 400);
            assert.deepEqual(rA.out.body, {
                success: false,
                code: 'HIP_ERROR',
                message: 'Request failed with status code 400',
                abdmStatus: 400,
                abdmError: { error: { code: 'ABDM-1101', message: 'Invalid field' } },
            });

            // Logged once by HipGatewayAdapter, not duplicated in controller
            assert.equal(capturedLogs.length, 1);
            assert.match(String(capturedLogs[0][0]), /Upstream HTTP error response/);
            const metaA = capturedLogs[0][1];
            assert.equal(metaA.method, 'POST');
            assert.equal(metaA.url, 'https://dev.abdm.gov.in/api/hiecm/hip/v3/link/token/generate');
            assert.equal(metaA.message, 'Request failed with status code 400');
            assert.equal(metaA.status, 400);
            assert.deepEqual(metaA.headers, axiosErr.response.headers);
            assert.equal(metaA.headersJson, JSON.stringify(axiosErr.response.headers));
            assert.deepEqual(metaA.data, axiosErr.response.data);
            assert.equal(metaA.dataJson, JSON.stringify(axiosErr.response.data));

            // Case B: Gateway session token failure (abdm.client.js fail() shape with abdmDiagnostics)
            capturedLogs.length = 0;
            const sessErr = new Error('Gateway session rejected (401)');
            sessErr.status = 401;
            sessErr.abdmDetails = { error: { code: 'ABDM-AUTH-401', message: 'Bad client secret' } };
            sessErr.abdmDiagnostics = {
                method: 'POST',
                url: 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions',
            };

            const sessErrGw = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => { throw sessErr; },
                httpClient: async () => { throw new Error('Should not dispatch HTTP'); },
            });
            const sessErrSvc = createHipLinkingService({ models, gateway: sessErrGw, patientResolver });
            const ctrlB = createAbdmHipController({ linkingService: sessErrSvc, patientResolver, models });

            const rB = makeRes();
            await ctrlB.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', forceRefresh: true },
            }, rB.res);

            assert.equal(rB.out.statusCode, 502);
            assert.deepEqual(rB.out.body, {
                success: false,
                code: 'HIP_ERROR',
                message: 'Gateway session rejected (401)',
                abdmStatus: 401,
                abdmError: { error: { code: 'ABDM-AUTH-401', message: 'Bad client secret' } },
            });
            assert.equal(capturedLogs.length, 1);
            assert.equal(capturedLogs[0][1].url, 'https://dev.abdm.gov.in/api/hiecm/gateway/v3/sessions');
            assert.equal(capturedLogs[0][1].status, 401);
            assert.equal(capturedLogs[0][1].dataJson, JSON.stringify(sessErr.abdmDetails));

            // Case C: Non-HTTP domain error omits abdmStatus / abdmError and does not emit upstream HTTP log
            capturedLogs.length = 0;
            const missingUserId = oid();
            const rC = makeRes();
            await ctrlA.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(missingUserId) },
                query: {},
                body: { patientModel: 'User' },
            }, rC.res);

            assert.equal(rC.out.statusCode, 404);
            assert.equal(rC.out.body.success, false);
            assert.equal('abdmStatus' in rC.out.body, false);
            assert.equal('abdmError' in rC.out.body, false);
            assert.equal(capturedLogs.length, 0);
        } finally {
            console.error = origConsoleError;
        }
    });

    it('Fix 7: generate-token logs sanitized outbound request right before dispatch & on error without altering payload or unrelated endpoints', async () => {
        const { sanitizeHeaders } = require('../../src/modules/abdmHip/hipGateway.adapter');

        // Unit check sanitizeHeaders directly
        const masked = sanitizeHeaders({
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'REQUEST-ID': '11111111-1111-4111-8111-111111111111',
            TIMESTAMP: '2026-12-08T12:00:00.000Z',
            'X-CM-ID': 'sbx',
            'X-HIP-ID': 'HFR-APOLLO-01',
            Authorization: 'Bearer super-secret-jwt',
            'x-client-secret': 'super-client-secret',
        });
        assert.deepEqual(masked, {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'REQUEST-ID': '11111111-1111-4111-8111-111111111111',
            TIMESTAMP: '2026-12-08T12:00:00.000Z',
            'X-CM-ID': 'sbx',
            'X-HIP-ID': 'HFR-APOLLO-01',
            Authorization: 'Bearer [REDACTED]',
            'x-client-secret': '[REDACTED]',
        });

        const infoLogs = [];
        const errorLogs = [];
        const dispatched = [];
        const origConsoleLog = console.log;
        const origConsoleError = console.error;
        console.log = (...args) => { infoLogs.push(args); };
        console.error = (...args) => { errorLogs.push(args); };

        try {
            const payload = {
                abhaNumber: '12-3456-7890-1234',
                abhaAddress: 'aditi.sharma@sbx',
                name: 'Aditi Sharma',
                gender: 'F',
                yearOfBirth: 1993,
            };

            // A. Pre-dispatch logging on success (generateLinkToken)
            const gwOk = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'raw-gateway-jwt-999',
                httpClient: async (reqCfg) => {
                    dispatched.push(reqCfg);
                    return { status: 202, data: { status: 'ACCEPTED' } };
                },
            });

            await gwOk.generateLinkToken({
                hipId: 'HFR-APOLLO-01',
                body: payload,
                requestId: '11111111-1111-4111-8111-111111111111',
                timestamp: '2026-12-08T12:00:00.000Z',
            });

            // Real HTTP dispatch was NOT altered
            assert.equal(dispatched.length, 1);
            assert.equal(dispatched[0].headers.Authorization, 'Bearer raw-gateway-jwt-999');
            assert.deepEqual(dispatched[0].data, payload);

            // Outbound request logged with masked Authorization and PII-redacted body (no plaintext ABHA/name)
            assert.equal(infoLogs.length, 1);
            assert.match(String(infoLogs[0][0]), /Outbound request/);
            const preLog = infoLogs[0][1];
            assert.equal(preLog.method, 'POST');
            assert.equal(preLog.url, 'https://dev.abdm.gov.in/api/hiecm/v3/token/generate-token');
            assert.equal(preLog.headers['REQUEST-ID'], '11111111-1111-4111-8111-111111111111');
            assert.equal(preLog.headers.TIMESTAMP, '2026-12-08T12:00:00.000Z');
            assert.equal(preLog.headers['X-CM-ID'], 'sbx');
            assert.equal(preLog.headers['X-HIP-ID'], 'HFR-APOLLO-01');
            assert.equal(preLog.headers['Content-Type'], 'application/json');
            assert.equal(preLog.headers.Authorization, 'Bearer [REDACTED]');
            assert.equal(JSON.stringify(preLog).includes('raw-gateway-jwt-999'), false);
            assert.equal(JSON.stringify(preLog).includes('Aditi Sharma'), false);
            assert.equal(JSON.stringify(preLog).includes('12-3456-7890-1234'), false);
            assert.equal(JSON.stringify(preLog).includes('aditi.sharma@sbx'), false);
            assert.deepEqual(preLog.data, {
                abhaNumber: '**********1234',
                abhaAddress: 'ad***@sbx',
                name: '[REDACTED]',
                gender: 'F',
                yearOfBirth: 1993,
            });

            // B. Unrelated endpoint does NOT emit Outbound request log or outboundRequest error field
            infoLogs.length = 0;
            errorLogs.length = 0;
            await gwOk.onDiscover({
                hipId: 'HFR-APOLLO-01',
                body: { requestId: '11111111-1111-4111-8111-111111111111' },
            });
            assert.equal(infoLogs.length, 0);

            // C. Network error without err.response still logs outbound request on error for generate-token
            const gwNetErr = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'raw-gateway-jwt-err',
                httpClient: async () => { throw new Error('connect ETIMEDOUT'); },
            });
            await assert.rejects(
                () => gwNetErr.generateLinkToken({
                    hipId: 'HFR-APOLLO-01',
                    body: payload,
                    requestId: '22222222-2222-4222-8222-222222222222',
                    timestamp: '2026-12-08T12:01:00.000Z',
                }),
                /ETIMEDOUT/
            );
            assert.equal(infoLogs.length, 1);
            assert.equal(errorLogs.length, 1);
            assert.match(String(errorLogs[0][0]), /Outbound request error/);
            const errMeta = errorLogs[0][1];
            assert.equal(errMeta.outboundRequest.method, 'POST');
            assert.equal(errMeta.outboundRequest.url, 'https://dev.abdm.gov.in/api/hiecm/v3/token/generate-token');
            assert.equal(errMeta.outboundRequest.headers.Authorization, 'Bearer [REDACTED]');
            assert.equal(errMeta.outboundRequest.headers['REQUEST-ID'], '22222222-2222-4222-8222-222222222222');
            assert.equal(JSON.stringify(errMeta).includes('Aditi Sharma'), false);
            assert.equal(JSON.stringify(errMeta).includes('12-3456-7890-1234'), false);
            assert.deepEqual(errMeta.outboundRequest.data, {
                abhaNumber: '**********1234',
                abhaAddress: 'ad***@sbx',
                name: '[REDACTED]',
                gender: 'F',
                yearOfBirth: 1993,
            });
            assert.equal(JSON.stringify(errMeta).includes('raw-gateway-jwt-err'), false);
        } finally {
            console.log = origConsoleLog;
            console.error = origConsoleError;
        }
    });

    it('Fix 8: ABDM_MOCK_LINK_TOKEN=true safely mocks generate-token only outside production while still validating inputs', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const { isMockLinkTokenEnabled } = require('../../src/modules/abdmHip/hipGateway.adapter');

        const savedMockFlag = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedNodeEnv = process.env.NODE_ENV;
        const origConsoleLog = console.log;
        const infoLogs = [];
        console.log = (...args) => { infoLogs.push(args); };

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        try {
            // A. Strict guard truth table
            delete process.env.ABDM_MOCK_LINK_TOKEN;
            process.env.NODE_ENV = 'development';
            assert.equal(isMockLinkTokenEnabled(), false);

            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            assert.equal(isMockLinkTokenEnabled(), false);

            process.env.ABDM_MOCK_LINK_TOKEN = '1';
            assert.equal(isMockLinkTokenEnabled(), false);

            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.NODE_ENV = 'production';
            assert.equal(isMockLinkTokenEnabled(), false);

            process.env.NODE_ENV = 'PRODUCTION';
            assert.equal(isMockLinkTokenEnabled(), false);

            process.env.NODE_ENV = 'development';
            assert.equal(isMockLinkTokenEnabled(), true);

            const controller = createAbdmHipController({ linkingService, patientResolver, models });

            // B. Input & patient validations still run when mock mode is enabled
            const badIdRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: 'not-an-object-id' },
                query: {},
                body: { patientModel: 'User' },
            }, badIdRes.res);
            assert.equal(badIdRes.out.statusCode, 400);

            const missingPatientRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(oid()) },
                query: {},
                body: { patientModel: 'User' },
            }, missingPatientRes.res);
            assert.equal(missingPatientRes.out.statusCode, 404);
            assert.equal(gatewayCalls.length, 0);

            // C. Mock enabled in development skips outbound gateway call, logs clearly, persists READY token, and returns mock metadata
            infoLogs.length = 0;
            const mockRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User' },
            }, mockRes.res);

            assert.equal(gatewayCalls.length, 0, 'Outbound gateway HTTP call must be skipped in mock mode');
            assert.equal(mockRes.out.statusCode, 200);
            assert.equal(mockRes.out.body.success, true);
            assert.equal(mockRes.out.body.mocked, true);
            assert.equal(mockRes.out.body.reused, false);
            assert.equal(mockRes.out.body.status, 'READY');
            assert.equal(mockRes.out.body.tokenStatus, 'READY');
            assert.match(String(mockRes.out.body.note), /ABDM_MOCK_LINK_TOKEN=true/);
            assert.ok(String(mockRes.out.body.token).startsWith('mock-abdm-link-token-'));
            assert.equal(mockRes.out.body.linkToken, mockRes.out.body.token);
            assert.ok(mockRes.out.body.requestId);
            assert.ok(mockRes.out.body.issuedAt);
            assert.ok(mockRes.out.body.expiresAt);
            assert.equal(mockRes.out.body.ttlDays, 180);
            assert.equal(mockRes.out.body.abhaAddress, 'aditi.sharma@sbx');

            const issuedMs = new Date(mockRes.out.body.issuedAt).getTime();
            const expiresMs = new Date(mockRes.out.body.expiresAt).getTime();
            assert.ok(expiresMs - issuedMs >= 179 * 24 * 60 * 60 * 1000);

            assert.ok(infoLogs.some((args) => /\[MOCK MODE\]/.test(String(args[0]))));

            // Subsequent GET link-token/status reflects READY mock token cleanly
            const statusRes = makeRes();
            await controller.getLinkTokenStatus({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: { patientModel: 'User' },
            }, statusRes.res);
            assert.equal(statusRes.out.statusCode, 200);
            assert.equal(statusRes.out.body.data.status, 'READY');
            assert.equal(statusRes.out.body.data.isUsable, true);

            // Direct HipGatewayAdapter.generateLinkToken mock bypass also validates payload and skips httpClient
            let directTransportCalled = 0;
            const directGw = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => { throw new Error('Should not fetch token in mock mode'); },
                httpClient: async () => {
                    directTransportCalled += 1;
                    return { status: 202, data: {} };
                },
            });
            await assert.rejects(
                () => directGw.generateLinkToken({ hipId: 'HFR-APOLLO-01', body: { abhaAddress: 'bad' } }),
                /abhaNumber/
            );
            const directMock = await directGw.generateLinkToken({
                hipId: 'HFR-APOLLO-01',
                body: {
                    abhaNumber: '12-3456-7890-1234',
                    abhaAddress: 'aditi.sharma@sbx',
                    name: 'Aditi Sharma',
                    gender: 'F',
                    yearOfBirth: 1993,
                },
            });
            assert.equal(directTransportCalled, 0);
            assert.equal(directMock.status, 200);
            assert.equal(directMock.mocked, true);

            // D. Production guard overrides ABDM_MOCK_LINK_TOKEN=true and calls real gateway
            process.env.NODE_ENV = 'production';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            const prodRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', forceRefresh: true },
            }, prodRes.res);
            assert.equal(gatewayCalls.length, 1, 'Production must always use real ABDM gateway even if ABDM_MOCK_LINK_TOKEN=true');
            assert.equal(prodRes.out.statusCode, 202);
            assert.equal(prodRes.out.body.status, 'PENDING');
            assert.equal(prodRes.out.body.mocked, undefined);

            // E. Resolve Part D pending state cleanly, then disabled flag outside production uses real gateway
            await linkingService.handleOnGenerateToken({
                hospitalId: hospA,
                payload: {
                    response: { requestId: prodRes.out.body.requestId },
                    error: { code: 'ABDM-9999', message: 'Reset pending state before dev check' },
                },
            });
            process.env.NODE_ENV = 'development';
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            const realDevRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', forceRefresh: true },
            }, realDevRes.res);
            assert.equal(gatewayCalls.length, 2);
            assert.equal(realDevRes.out.statusCode, 202);
            assert.equal(realDevRes.out.body.status, 'PENDING');
            assert.equal(realDevRes.out.body.mocked, undefined);
        } finally {
            console.log = origConsoleLog;
            if (savedMockFlag === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMockFlag;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
        }
    });

    it('Fix 9: GET /patients/:patientId/source-records returns clean patient records across models with tenant isolation & preserves manual createCareContext', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const appt1Id = oid();
        const appt2Id = oid();
        const otherPatientApptId = oid();
        const lab1Id = oid();
        const clinicPatId = oid();
        const otherHospId = oid();

        const usersList = [
            {
                _id: userA,
                hospitalId: hospA,
                name: 'Aditi Sharma',
                phone: '9876543210',
                gender: 'F',
                dob: '1993-08-19',
                patientId: 'APL-101',
                isActive: true,
                abdm: { isVerified: true, abhaAddress: 'aditi.sharma@sbx', abhaNumber: '12-3456-7890-1234' },
                fertilityProfile: {
                    documents: [
                        { _id: 'doc-1', fileName: 'Previous_USG_Scan.pdf', docType: 'Scan', uploadedAt: '2026-12-01T10:00:00.000Z' },
                    ],
                },
            },
        ];
        const clinicPatientsList = [
            {
                _id: clinicPatId,
                clinicId: hospA,
                name: 'Kiran Verma',
                phone: '9876500000',
                gender: 'M',
                dob: '1990-01-01',
                patientUid: 'CP-101',
                isActive: true,
                abdm: { isVerified: true, abhaAddress: 'kiran@sbx', abhaNumber: '11-2233-4455-6677' },
                reports: [
                    { name: 'Clinic CBC Report', filename: 'cbc-clinic.pdf', uploadedAt: '2026-12-05T09:00:00.000Z' },
                ],
            },
        ];
        const appointmentsList = [
            {
                _id: appt1Id,
                hospitalId: hospA,
                userId: userA,
                doctorName: 'Rao',
                department: 'General Medicine',
                visitType: 'New Consultation',
                status: 'completed',
                appointmentDate: new Date('2026-12-02T10:00:00.000Z'),
            },
            {
                _id: appt2Id,
                hospitalId: hospA,
                userId: userA,
                doctorName: 'Mehta',
                department: 'Cardiology',
                visitType: 'Follow-up',
                status: 'confirmed',
                appointmentDate: new Date('2026-12-08T10:00:00.000Z'),
            },
            {
                _id: otherPatientApptId,
                hospitalId: hospA,
                userId: oid(),
                doctorName: 'Other',
                appointmentDate: new Date('2026-12-08T11:00:00.000Z'),
            },
        ];
        const labReportsList = [
            {
                _id: lab1Id,
                hospitalId: hospA,
                userId: userA,
                reportNumber: 'REP-101',
                status: 'RELEASED',
                tests: [{ testName: 'Complete Blood Count' }],
                createdAt: new Date('2026-12-06T08:00:00.000Z'),
            },
        ];

        const customResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([{ _id: hospA, name: 'Apollo Care Hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-APOLLO-01' } }]),
                User: createStaticModel(usersList),
                ClinicPatient: createStaticModel(clinicPatientsList),
                Appointment: createStaticModel(appointmentsList),
                LabReport: createStaticModel(labReportsList),
                Admission: createStaticModel([]),
            },
        });
        const customLinking = createHipLinkingService({ models, gateway, patientResolver: customResolver });
        const controller = createAbdmHipController({ linkingService: customLinking, patientResolver: customResolver, models });

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        // 1. Lists Appointment options sorted newest-first with clean labels and strict patient/tenant isolation
        const rAppt = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Appointment', sourceDb: 'master' },
        }, rAppt.res);
        assert.equal(rAppt.out.statusCode, 200);
        assert.equal(rAppt.out.body.success, true);
        assert.equal(Array.isArray(rAppt.out.body.records), true);
        assert.equal(rAppt.out.body.records.length, 2);
        assert.equal(rAppt.out.body.data.length, 2);
        assert.equal(rAppt.out.body.data[0].sourceRecordId, String(appt2Id));
        assert.equal(rAppt.out.body.data[0].suggestedHiType, 'OPConsultation');
        assert.equal(rAppt.out.body.data[0].recordDate, '2026-12-08');
        assert.match(rAppt.out.body.data[0].label, /Dr\. Mehta/);
        assert.equal(rAppt.out.body.data.some((x) => x.sourceRecordId === String(otherPatientApptId)), false);

        // 2. LabReport, UserDocument, ClinicPatientReport, and empty Admission list cleanly
        const rLab = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'LabReport', sourceDb: 'master' },
        }, rLab.res);
        assert.equal(rLab.out.statusCode, 200);
        assert.equal(rLab.out.body.data.length, 1);
        assert.equal(rLab.out.body.data[0].suggestedHiType, 'DiagnosticReport');
        assert.match(rLab.out.body.data[0].label, /Complete Blood Count/);

        const rDoc = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'UserDocument', sourceDb: 'master' },
        }, rDoc.res);
        assert.equal(rDoc.out.statusCode, 200);
        assert.equal(rDoc.out.body.data.length, 1);
        assert.equal(rDoc.out.body.data[0].sourceRecordId, 'doc-1');

        const rClinicRep = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(clinicPatId) },
            query: { patientModel: 'ClinicPatient', sourceModel: 'ClinicPatientReport', sourceDb: 'master' },
        }, rClinicRep.res);
        assert.equal(rClinicRep.out.statusCode, 200);
        assert.equal(rClinicRep.out.body.data.length, 1);
        assert.equal(rClinicRep.out.body.data[0].sourceRecordId, 'cbc-clinic.pdf');

        const rEmptyAdm = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Admission', sourceDb: 'master' },
        }, rEmptyAdm.res);
        assert.equal(rEmptyAdm.out.statusCode, 200);
        assert.deepEqual(rEmptyAdm.out.body.data, []);

        // 3. Cross-tenant / invalid parameters fail cleanly
        const rCrossTenant = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: otherHospId,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Appointment' },
        }, rCrossTenant.res);
        assert.equal(rCrossTenant.out.statusCode, 404);

        const rBadDb = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Appointment', sourceDb: 'invalid' },
        }, rBadDb.res);
        assert.equal(rBadDb.out.statusCode, 400);

        const rUnknownModel = makeRes();
        await controller.listPatientSourceRecords({
            effectiveHospitalId: hospA,
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Role' },
        }, rUnknownModel.res);
        assert.equal(rUnknownModel.out.statusCode, 200);
        assert.deepEqual(rUnknownModel.out.body.data, []);

        // 4. Explicit/manual POST createCareContext contract continues working identically
        const rCreate = makeRes();
        await controller.createCareContext({
            effectiveHospitalId: hospA,
            body: {
                patientId: String(userA),
                patientModel: 'User',
                hiType: 'OPConsultation',
                sourceDb: 'master',
                sourceModel: 'Appointment',
                sourceRecordId: 'manual-explicit-id-01',
                recordDate: '2026-12-08',
                display: 'Manual OPD Entry - Dec 2026',
            },
        }, rCreate.res);
        assert.equal(rCreate.out.statusCode, 201);
        assert.equal(rCreate.out.body.success, true);
        assert.equal(rCreate.out.body.data.sourceRecordId, 'manual-explicit-id-01');
    });

    it('Fix 10: mock care-contexts/link bypasses outbound gateway only in non-production, marks LINKED cleanly, and falls back to real gateway otherwise', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const { isMockCareContextLinkEnabled } = require('../../src/modules/abdmHip/hipGateway.adapter');

        const savedMockTokenFlag = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockLinkFlag = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        const savedNodeEnv = process.env.NODE_ENV;
        const origConsoleLog = console.log;
        const infoLogs = [];
        console.log = (...args) => { infoLogs.push(args); };

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        try {
            // A. Guard truth table
            delete process.env.ABDM_MOCK_LINK_TOKEN;
            delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            process.env.NODE_ENV = 'development';
            assert.equal(isMockCareContextLinkEnabled(), false);

            // Falls back to isMockLinkTokenEnabled when ABDM_MOCK_CARE_CONTEXT_LINK is unset
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            assert.equal(isMockCareContextLinkEnabled(), true);

            // Explicit ABDM_MOCK_CARE_CONTEXT_LINK='false' overrides ABDM_MOCK_LINK_TOKEN='true'
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
            assert.equal(isMockCareContextLinkEnabled(), false);

            // Explicit ABDM_MOCK_CARE_CONTEXT_LINK='true' activates even if ABDM_MOCK_LINK_TOKEN='false'
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';
            assert.equal(isMockCareContextLinkEnabled(), true);

            // Production strictly disables mock regardless of flags
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';
            process.env.NODE_ENV = 'production';
            assert.equal(isMockCareContextLinkEnabled(), false);
            process.env.NODE_ENV = 'PRODUCTION';
            assert.equal(isMockCareContextLinkEnabled(), false);

            // Prepare ready link token + 3 unlinked care contexts
            process.env.NODE_ENV = 'development';
            delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';

            const controller = createAbdmHipController({ linkingService, patientResolver, models });
            const genRes = makeRes();
            await controller.generateLinkToken({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User' },
            }, genRes.res);
            assert.equal(genRes.out.statusCode, 200);
            assert.equal(gatewayCalls.length, 0);

            const { careContext: cc1 } = await linkingService.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'OPConsultation',
                sourceModel: 'Appointment',
                sourceRecordId: 'mock-link-appt-1',
                display: 'OPD Visit 1',
            });
            const { careContext: cc2 } = await linkingService.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'OPConsultation',
                sourceModel: 'Appointment',
                sourceRecordId: 'mock-link-appt-2',
                display: 'OPD Visit 2',
            });
            const { careContext: cc3 } = await linkingService.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'DiagnosticReport',
                sourceModel: 'LabReport',
                sourceRecordId: 'mock-link-lab-3',
                display: 'CBC Report 3',
            });

            // B. Mock mode marks selected cc1 LINKED immediately without hitting gateway
            infoLogs.length = 0;
            const mockLinkRes = makeRes();
            await controller.linkPatientCareContexts({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', careContextRefs: [cc1.referenceNumber] },
            }, mockLinkRes.res);

            assert.equal(gatewayCalls.length, 0);
            assert.equal(mockLinkRes.out.statusCode, 200);
            assert.equal(mockLinkRes.out.body.success, true);
            assert.equal(mockLinkRes.out.body.mocked, true);
            assert.equal(mockLinkRes.out.body.status, 'LINKED');
            assert.equal(mockLinkRes.out.body.linkStatus, 'LINKED');
            assert.equal(mockLinkRes.out.body.linkMethod, 'HIP_INITIATED');
            assert.equal(mockLinkRes.out.body.requested, 1);
            assert.equal(mockLinkRes.out.body.linked, 1);
            assert.deepEqual(mockLinkRes.out.body.careContextRefs, [cc1.referenceNumber]);
            assert.ok(infoLogs.some((args) => /\[MOCK MODE\]/.test(String(args[0]))));

            const cc1Db = await models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: cc1.referenceNumber });
            const cc2Db = await models.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: cc2.referenceNumber });
            assert.equal(cc1Db.linkStatus, 'LINKED');
            assert.equal(cc1Db.linkMethod, 'HIP_INITIATED');
            assert.ok(cc1Db.linkedAt);
            assert.equal(cc2Db.linkStatus, 'CREATED');

            // Direct gateway.linkCareContext mock also validates & masks X-LINK-TOKEN in logs
            infoLogs.length = 0;
            let directCalled = 0;
            const directGw = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'jwt',
                httpClient: async () => { directCalled += 1; return { status: 202 }; },
            });
            const directLinkRes = await directGw.linkCareContext({
                hipId: 'HFR-APOLLO-01',
                linkToken: 'secret-link-token-xyz',
                body: {
                    abhaNumber: '12-3456-7890-1234',
                    abhaAddress: 'aditi.sharma@sbx',
                    patient: [{
                        referenceNumber: 'APL-101',
                        display: 'Aditi Sharma',
                        hiType: 'OPConsultation',
                        count: 1,
                        careContexts: [{ referenceNumber: cc2.referenceNumber, display: cc2.display }],
                    }],
                },
            });
            assert.equal(directCalled, 0);
            assert.equal(directLinkRes.status, 200);
            assert.equal(directLinkRes.mocked, true);
            assert.equal(JSON.stringify(infoLogs).includes('secret-link-token-xyz'), false);

            // C. Production strictly blocks mock and hits real gateway (202 LINK_REQUESTED)
            process.env.NODE_ENV = 'production';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';
            const prodLinkRes = makeRes();
            await controller.linkPatientCareContexts({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', careContextRefs: [cc2.referenceNumber] },
            }, prodLinkRes.res);

            assert.equal(gatewayCalls.length, 1);
            assert.equal(prodLinkRes.out.statusCode, 202);
            assert.equal(prodLinkRes.out.body.status, 'LINK_REQUESTED');
            assert.equal(prodLinkRes.out.body.linkStatus, 'LINK_REQUESTED');
            assert.equal(prodLinkRes.out.body.mocked, undefined);

            // D. Explicit ABDM_MOCK_CARE_CONTEXT_LINK='false' hits real gateway even in development
            process.env.NODE_ENV = 'development';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
            const nonMockDevRes = makeRes();
            await controller.linkPatientCareContexts({
                effectiveHospitalId: hospA,
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', careContextRefs: [cc3.referenceNumber] },
            }, nonMockDevRes.res);

            assert.equal(gatewayCalls.length, 2);
            assert.equal(nonMockDevRes.out.statusCode, 202);
            assert.equal(nonMockDevRes.out.body.status, 'LINK_REQUESTED');
            assert.equal(nonMockDevRes.out.body.mocked, undefined);
        } finally {
            console.log = origConsoleLog;
            if (savedMockTokenFlag === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMockTokenFlag;
            if (savedMockLinkFlag === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedMockLinkFlag;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
        }
    });

    it('Fix 11: source-records query compiles cleanly against real Mongoose Appointment/clinical schemas (no ObjectId CastError on MRN strings)', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const { buildPatientRefClauses } = require('../../src/modules/abdmHip/hipPatientResolver.service');
        const RealAppointment = require('../../src/models/appointment.model');
        const RealLabReport = require('../../src/models/labReport.model');
        const RealAdmission = require('../../src/models/admission.model');
        const RealClinicalVisit = require('../../src/models/clinicalVisit.model');
        const RealPharmacyOrder = require('../../src/models/pharmacyOrder.model');
        const RealReport = require('../../src/models/report.model');

        const patientWithMrn = {
            _id: userA,
            hospitalId: hospA,
            name: 'Aditi Sharma',
            patientId: 'APL-101',
            uhid: 'UHID-9988',
            isActive: true,
        };

        // Wrap RealModel so Mongoose runs real .cast(Model) against schema types (catching CastError without needing mongod)
        const makeCastVerifyingModel = (RealModel, docs) => ({
            schema: RealModel.schema,
            find(query) {
                // Triggers real Mongoose query casting against schema path types (ObjectId vs Mixed vs String)
                RealModel.find(query).cast(RealModel);
                let limitNum = 50;
                const chain = {
                    sort() { return chain; },
                    limit(n) { limitNum = n; return chain; },
                    lean() { return chain; },
                    then(resolve, reject) {
                        try {
                            const matched = docs.slice(0, limitNum);
                            return resolve(matched);
                        } catch (e) {
                            return reject(e);
                        }
                    },
                };
                return chain;
            },
        });

        // 1. Direct schema-level cast check across all 6 clinical models for MRN/UHID patient
        for (const RealModel of [RealAppointment, RealLabReport, RealAdmission, RealClinicalVisit, RealPharmacyOrder, RealReport]) {
            const clauses = buildPatientRefClauses(RealModel, {
                objectIds: [userA],
                stringIds: [String(userA), 'APL-101', 'UHID-9988'],
            });
            assert.ok(clauses.length > 0);
            RealModel.find({ hospitalId: hospA, $or: clauses }).cast(RealModel);
        }

        // Verify Mixed field includes both ObjectId and string values while ObjectId field excludes MRN strings
        const apptClauses = buildPatientRefClauses(RealAppointment, {
            objectIds: [userA],
            stringIds: [String(userA), 'APL-101', 'UHID-9988'],
        });
        const clinicPatClause = apptClauses.find((c) => Object.prototype.hasOwnProperty.call(c, 'clinicPatientId'));
        assert.ok(clinicPatClause);
        assert.equal(clinicPatClause.clinicPatientId.$in.length, 1);
        assert.equal(clinicPatClause.clinicPatientId.$in[0] instanceof mongoose.Types.ObjectId, true);

        const userIdClause = apptClauses.find((c) => Object.prototype.hasOwnProperty.call(c, 'userId'));
        assert.ok(userIdClause);
        assert.equal(userIdClause.userId.$in.some((v) => v instanceof mongoose.Types.ObjectId), true);
        assert.equal(userIdClause.userId.$in.includes('APL-101'), true);

        // 2. End-to-end controller test with real Appointment schema casting returning 200 { success: true, records: [...] } and []
        const apptObjId = oid();
        const castResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([{ _id: hospA, name: 'Apollo Care Hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-APOLLO-01' } }]),
                User: createStaticModel([patientWithMrn]),
                ClinicPatient: createStaticModel([]),
                Appointment: makeCastVerifyingModel(RealAppointment, [
                    {
                        _id: apptObjId,
                        hospitalId: hospA,
                        userId: userA,
                        doctorName: 'Rao',
                        department: 'OPD',
                        visitType: 'New Consultation',
                        status: 'completed',
                        appointmentDate: new Date('2026-12-08T10:00:00.000Z'),
                    },
                ]),
                Admission: makeCastVerifyingModel(RealAdmission, []),
            },
        });
        const castLinking = createHipLinkingService({ models, gateway, patientResolver: castResolver });
        const ctrl = createAbdmHipController({ linkingService: castLinking, patientResolver: castResolver, models });

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        const rAppt = makeRes();
        await ctrl.listPatientSourceRecords({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Appointment', sourceDb: 'master' },
        }, rAppt.res);
        assert.equal(rAppt.out.statusCode, 200);
        assert.equal(rAppt.out.body.success, true);
        assert.equal(Array.isArray(rAppt.out.body.records), true);
        assert.equal(rAppt.out.body.records.length, 1);
        assert.equal(rAppt.out.body.records[0].sourceRecordId, String(apptObjId));

        // Empty records returns 200 { success: true, records: [] }
        const rEmpty = makeRes();
        await ctrl.listPatientSourceRecords({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(userA) },
            query: { patientModel: 'User', sourceModel: 'Admission', sourceDb: 'master' },
        }, rEmpty.res);
        assert.equal(rEmpty.out.statusCode, 200);
        assert.equal(rEmpty.out.body.success, true);
        assert.deepEqual(rEmpty.out.body.records, []);
        assert.deepEqual(rEmpty.out.body.data, []);
    });

    it('Fix 12 (P0): executeDataTransferJob isolates consenting patient even when consent.careContexts is empty & enforces dataPushEnabled gate', async () => {
        const hospA = oid();
        const aliceId = oid();
        const bobId = oid();
        const aliceApptId = oid();
        const bobApptId = oid();

        const models = {
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
        };

        // Both Alice and Bob have LINKED care contexts in the SAME hospital + date range + hiType
        await models.HipCareContext.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            patientId: aliceId,
            patientModel: 'User',
            patientReference: 'MRN-ALICE',
            referenceNumber: `CC-OPD-${aliceApptId}`,
            display: 'Alice OPD Visit',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: String(aliceApptId),
            recordDate: new Date('2026-12-05T10:00:00Z'),
            linkStatus: 'LINKED',
            linkMethod: 'HIP_INITIATED',
            abhaAddress: 'alice.only@sbx',
        });

        await models.HipCareContext.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            patientId: bobId,
            patientModel: 'User',
            patientReference: 'MRN-BOB',
            referenceNumber: `CC-OPD-${bobApptId}`,
            display: 'Bob Private OPD Visit',
            hiType: 'OPConsultation',
            sourceDb: 'master',
            sourceModel: 'Appointment',
            sourceRecordId: String(bobApptId),
            recordDate: new Date('2026-12-05T10:00:00Z'),
            linkStatus: 'LINKED',
            linkMethod: 'HIP_INITIATED',
            abhaAddress: 'bob.other@sbx',
        });

        const baseResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([{ _id: hospA, name: 'Apollo Care Hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-APOLLO-01' } }]),
                User: createStaticModel([
                    { _id: aliceId, hospitalId: hospA, name: 'Alice', phone: '9876543211', gender: 'F', dob: '1992-04-01', patientId: 'MRN-ALICE', isActive: true, abdm: { abhaNumber: '11-1111-1111-1111', abhaAddress: 'alice.only@sbx', isVerified: true } },
                    { _id: bobId, hospitalId: hospA, name: 'Bob', phone: '9876543212', gender: 'M', dob: '1988-02-01', patientId: 'MRN-BOB', isActive: true, abdm: { abhaNumber: '22-2222-2222-2222', abhaAddress: 'bob.other@sbx', isVerified: true } },
                ]),
                ClinicPatient: createStaticModel([]),
                Appointment: createStaticModel([
                    { _id: aliceApptId, hospitalId: hospA, userId: aliceId, diagnosis: 'Alice healthy check', doctorName: 'Rao', appointmentDate: new Date('2026-12-05T10:00:00Z') },
                    { _id: bobApptId, hospitalId: hospA, userId: bobId, diagnosis: 'SECRET BOB DIAGNOSIS', doctorName: 'Rao', appointmentDate: new Date('2026-12-05T10:00:00Z') },
                ]),
            },
        });

        // Test BOTH with full resolver AND with minimal resolver lacking discoverMatchingPatient
        for (const variantResolver of [
            baseResolver,
            {
                resolveActiveHospitalById: baseResolver.resolveActiveHospitalById,
                resolvePatientById: baseResolver.resolvePatientById,
                resolveClinicalSourceRecord: baseResolver.resolveClinicalSourceRecord,
            },
        ]) {
            const gatewayCalls = [];
            const gateway = new HipGatewayAdapter({
                config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'gw-tok',
                httpClient: async (cfg) => {
                    gatewayCalls.push(cfg);
                    return { status: 202, data: { status: 'ACCEPTED' } };
                },
            });
            const consentSvc = createHipConsentService({ models, gateway, patientResolver: variantResolver });
            const dfSvc = createHipDataFlowService({
                models,
                gateway,
                patientResolver: variantResolver,
                consentService: consentSvc,
                fhirBuilder: hipFhirBuilder,
                config: { dataPushEnabled: true },
            });

            const cid = `consent-empty-cc-${gatewayCalls.length}-${Date.now()}`;
            await models.HipConsentArtefact.create({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                consentId: cid,
                status: 'GRANTED',
                patientAbhaAddress: 'alice.only@sbx',
                hiTypes: ['OPConsultation'],
                careContexts: [], // Explicitly EMPTY — previously caused cross-patient leak!
                permission: {
                    dateRange: { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-10T23:59:59Z') },
                    dataEraseAt: new Date(Date.now() + 86400000),
                },
            });

            const crypto = require('../../src/modules/abdmHip/hipCrypto.service');
            const hiuKeys = crypto.generateKeyMaterial({ expiryMs: 86400000 });
            const res = await dfSvc.handleHealthInfoRequest({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                requestId: `req-iso-${cid}`,
                payload: {
                    transactionId: `tx-iso-${cid}`,
                    hiRequest: {
                        consent: { id: cid },
                        dateRange: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-10T23:59:59.000Z' },
                        dataPushUrl: 'https://hiu.example.in/push',
                        keyMaterial: hiuKeys.keyMaterial,
                    },
                },
            });

            assert.equal(res.status, 'TRANSFERRED');
            const pushCall = gatewayCalls.find((c) => c.url === 'https://hiu.example.in/push');
            assert.ok(pushCall, 'Expected HIU dataPushUrl call');
            assert.equal(pushCall.data.entries.length, 1);
            assert.equal(pushCall.data.entries[0].careContextReference, `CC-OPD-${aliceApptId}`);
            assert.equal(pushCall.data.entries.some((e) => e.careContextReference.includes(String(bobApptId))), false);
        }

        // Now verify dataPushEnabled: false blocks push cleanly on BOTH handleHealthInfoRequest and executeDataTransferJob + controller retry
        const blockedCalls = [];
        const blockedGw = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'gw-tok',
            httpClient: async (cfg) => {
                blockedCalls.push(cfg);
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });
        const disabledConsentSvc = createHipConsentService({ models, gateway: blockedGw, patientResolver: baseResolver });
        const disabledDf = createHipDataFlowService({
            models,
            gateway: blockedGw,
            patientResolver: baseResolver,
            consentService: disabledConsentSvc,
            fhirBuilder: hipFhirBuilder,
            config: { dataPushEnabled: false },
        });
        const crypto = require('../../src/modules/abdmHip/hipCrypto.service');
        const hiuKeys2 = crypto.generateKeyMaterial({ expiryMs: 86400000 });
        const cidDisabled = 'consent-disabled-push';
        await models.HipConsentArtefact.create({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            consentId: cidDisabled,
            status: 'GRANTED',
            patientAbhaAddress: 'alice.only@sbx',
            hiTypes: ['OPConsultation'],
            permission: {
                dateRange: { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-10T23:59:59Z') },
                dataEraseAt: new Date(Date.now() + 86400000),
            },
        });

        const disabledReqRes = await disabledDf.handleHealthInfoRequest({
            hospitalId: hospA,
            hipId: 'HFR-APOLLO-01',
            requestId: 'req-disabled-push',
            payload: {
                transactionId: 'tx-disabled-push',
                hiRequest: {
                    consent: { id: cidDisabled },
                    dateRange: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-10T23:59:59.000Z' },
                    dataPushUrl: 'https://hiu.example.in/should-not-hit',
                    keyMaterial: hiuKeys2.keyMaterial,
                },
            },
        });
        assert.equal(disabledReqRes.accepted, false);
        assert.equal(disabledReqRes.errorCode, 'ABDM_DATA_PUSH_DISABLED');
        assert.equal(blockedCalls.some((c) => c.url.includes('should-not-hit')), false);

        const directExecRes = await disabledDf.executeDataTransferJob({ hospitalId: hospA, transactionId: 'tx-disabled-push' });
        assert.equal(directExecRes.status, 'FAILED');
        assert.equal(directExecRes.errorCode, 'ABDM_DATA_PUSH_DISABLED');
        assert.equal(blockedCalls.some((c) => c.url.includes('should-not-hit')), false);

        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const ctrl = createAbdmHipController({ dataFlowService: disabledDf, patientResolver: baseResolver, models });
        const retryOut = { statusCode: 200, body: null };
        await ctrl.retryDataTransfer({
            effectiveHospitalId: hospA,
            params: { transactionId: 'tx-disabled-push' },
        }, {
            status(c) { retryOut.statusCode = c; return this; },
            json(p) { retryOut.body = p; return retryOut; },
        });
        assert.equal(retryOut.statusCode, 503);
        assert.equal(retryOut.body.code, 'ABDM_DATA_PUSH_DISABLED');
    });

    it('Fix 13 (P1): clinical.routes skips /intake auto-hook and uses ClinicalVisit when appointmentId is absent', async () => {
        const fs = require('fs');
        const path = require('path');
        const clinicalSrc = fs.readFileSync(path.join(__dirname, '../../src/routes/clinical.routes.js'), 'utf8');
        const intakeSegment = clinicalSrc.slice(clinicalSrc.indexOf("router.post('/intake'"), clinicalSrc.indexOf("router.get('/history/:patientId'"));
        assert.equal(/hipAutoHook/.test(intakeSegment), false, 'Nurse /intake must NOT invoke hipAutoHook');

        const diagnoseSegment = clinicalSrc.slice(clinicalSrc.indexOf("router.post('/diagnose/:visitId'"));
        assert.match(diagnoseSegment, /sourceModel:\s*visit\.appointmentId\s*\?\s*'Appointment'\s*:\s*'ClinicalVisit'/);

        // Verify HipAutoHook -> resolveClinicalSourceRecord -> FHIR OPConsultation end-to-end with ClinicalVisit
        const { createHipAutoHookService } = require('../../src/modules/abdmHip/hipAutoHook.service');
        const hospA = oid();
        const userA = oid();
        const visitId = oid();
        const models = {
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };
        const visitDoc = {
            _id: visitId,
            hospitalId: hospA,
            patientId: userA,
            visitDate: new Date('2026-12-07T09:00:00Z'),
            intake: { chiefComplaint: 'Persistent cough', vitals: { bp: '118/78', pulse: '76' } },
            doctorConsultation: {
                diagnosis: ['Upper Respiratory Tract Infection'],
                clinicalNotes: 'Hydration and rest',
                prescription: [{ medicine: 'Azithromycin 500mg', dosage: 'OD', duration: '3 days' }],
            },
        };
        const resolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([{ _id: hospA, name: 'Apollo Care', isActive: true, abdm: { enabled: true, hipId: 'HFR-APOLLO-01' } }]),
                User: createStaticModel([{ _id: userA, hospitalId: hospA, name: 'Riya', phone: '9876543210', gender: 'F', dob: '1994-03-11', patientId: 'MRN-RIYA', isActive: true, abdm: { abhaNumber: '12-3456-7890-1234', abhaAddress: 'riya@sbx', isVerified: true } }]),
                ClinicPatient: createStaticModel([]),
                ClinicalVisit: createStaticModel([visitDoc]),
                Appointment: createStaticModel([]),
            },
        });
        const gateway = new HipGatewayAdapter({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            tokenProvider: async () => 'tok',
            httpClient: async () => ({ status: 202, data: {} }),
        });
        const linking = createHipLinkingService({ models, gateway, patientResolver: resolver });
        const hook = createHipAutoHookService({ linkingService: linking, patientResolver: resolver, models });

        const hookRes = await hook.onOpdConsultationCompleted({
            hospitalId: hospA,
            appointmentId: visitId,
            sourceModel: 'ClinicalVisit',
            patientId: userA,
            patientModel: 'User',
            recordDate: visitDoc.visitDate,
            hasConsultation: true,
            hasPrescription: true,
        });
        assert.equal(hookRes.careContexts[0].sourceModel, 'ClinicalVisit');

        const sourceRec = await resolver.resolveClinicalSourceRecord({
            hospitalId: hospA,
            sourceDb: 'master',
            sourceModel: 'ClinicalVisit',
            sourceRecordId: String(visitId),
            patientId: userA,
            patientModel: 'User',
        });
        assert.ok(sourceRec);
        const bundle = hipFhirBuilder.buildFhirBundle({
            hiType: 'OPConsultation',
            hospital: { _id: hospA, name: 'Apollo Care', abdm: { hipId: 'HFR-APOLLO-01' } },
            patient: await resolver.resolvePatientById({ hospitalId: hospA, patientId: userA, patientModel: 'User' }),
            sourceRecord: sourceRec,
            careContext: hookRes.careContexts[0],
        });
        assert.equal(hipFhirBuilder.validateFhirBundle(bundle, 'OPConsultation'), true);
    });

    it('Fix 14 (P1): labReport /:id/release triggers onLabReportReleased for both ClinicPatient and User reports', async () => {
        const LabReport = require('../../src/models/labReport.model');
        const LabTestResult = require('../../src/models/labTestResult.model');
        const LabOrder = require('../../src/models/labOrder.model');
        const hipAutoHook = require('../../src/modules/abdmHip/hipAutoHook.service');
        const labReportRouter = require('../../src/routes/labReport.routes');

        const releaseLayer = labReportRouter.stack.find((l) => l.route && l.route.path === '/:id/release' && l.route.methods.post);
        assert.ok(releaseLayer, 'POST /:id/release route layer must exist');
        const releaseHandler = releaseLayer.route.stack[releaseLayer.route.stack.length - 1].handle;

        const saved = {
            findOne: LabReport.findOne,
            trFind: LabTestResult.find,
            orderUpd: LabOrder.findByIdAndUpdate,
            onLabReportReleased: hipAutoHook.onLabReportReleased,
        };
        const hookCalls = [];
        const hospId = oid();
        const clinicPatId = oid();
        const userPatId = oid();

        try {
            LabTestResult.find = () => ({ lean: async () => [] });
            LabOrder.findByIdAndUpdate = async () => null;
            hipAutoHook.onLabReportReleased = async (args) => {
                hookCalls.push(args);
                return { skipped: false };
            };

            const makeReportDoc = (overrides) => ({
                _id: oid(),
                hospitalId: hospId,
                reportNumber: 'REP-100',
                reportStatus: 'APPROVED',
                approvedBy: oid(),
                overallInterpretation: 'Normal findings',
                tests: [{ testName: 'CBC', parameters: [{ parameterName: 'Hb', enteredValue: '13.5' }] }],
                auditHistory: [],
                toObject() { return { ...this }; },
                async save() { return this; },
                ...overrides,
            });

            // 1. ClinicPatient LabReport
            const clinicReport = makeReportDoc({ userId: null, clinicPatientId: clinicPatId });
            LabReport.findOne = async () => clinicReport;
            const outClinic = { statusCode: 200, body: null };
            await releaseHandler({
                hospitalId: hospId,
                params: { id: String(clinicReport._id) },
                user: { _id: oid(), name: 'Dr. Path' },
                app: { get: () => null },
            }, {
                status(c) { outClinic.statusCode = c; return this; },
                json(p) { outClinic.body = p; return outClinic; },
            });
            assert.equal(outClinic.statusCode, 200);
            assert.equal(hookCalls.length, 1);
            assert.equal(String(hookCalls[0].patientId), String(clinicPatId));
            assert.equal(hookCalls[0].patientModel, 'ClinicPatient');

            // 2. Hospital User LabReport
            const userReport = makeReportDoc({ userId: userPatId, clinicPatientId: null });
            LabReport.findOne = async () => userReport;
            const outUser = { statusCode: 200, body: null };
            await releaseHandler({
                hospitalId: hospId,
                params: { id: String(userReport._id) },
                user: { _id: oid(), name: 'Dr. Path' },
                app: { get: () => null },
            }, {
                status(c) { outUser.statusCode = c; return this; },
                json(p) { outUser.body = p; return outUser; },
            });
            assert.equal(outUser.statusCode, 200);
            assert.equal(hookCalls.length, 2);
            assert.equal(String(hookCalls[1].patientId), String(userPatId));
            assert.equal(hookCalls[1].patientModel, 'User');
        } finally {
            LabReport.findOne = saved.findOne;
            LabTestResult.find = saved.trFind;
            LabOrder.findByIdAndUpdate = saved.orderUpd;
            hipAutoHook.onLabReportReleased = saved.onLabReportReleased;
        }
    });

    it('Fix 15 (P1): HipGatewayAdapter retries once on HTTP 401 after clearing token cache & enforces production mock guard', async () => {
        const {
            HipGatewayAdapter: AdapterClass,
            isMockLinkTokenEnabled,
            isMockCareContextLinkEnabled,
        } = require('../../src/modules/abdmHip/hipGateway.adapter');

        let clearCacheCount = 0;
        let currentToken = 'stale-token-1';
        let postAttempts = 0;
        const sentTokens = [];

        const mockClient = {
            token: 'stale-token-1',
            tokenExpiry: Date.now() + 60000,
            clearTokenCache() {
                clearCacheCount += 1;
                this.token = null;
                this.tokenExpiry = 0;
                currentToken = 'fresh-token-2';
            },
            async getGatewayToken() {
                return currentToken;
            },
        };

        const adapter = new AdapterClass({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            abdmClient: mockClient,
            httpClient: async (cfg) => {
                postAttempts += 1;
                sentTokens.push(cfg.headers.Authorization);
                if (postAttempts === 1) {
                    const e401 = new Error('Unauthorized');
                    e401.response = { status: 401, headers: {}, data: { message: 'Token expired' } };
                    throw e401;
                }
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });

        const res = await adapter.generateLinkToken({
            hipId: 'HFR-RETRY-01',
            body: {
                abhaNumber: '12-3456-7890-1234',
                abhaAddress: 'retry.user@sbx',
                name: 'Retry User',
                gender: 'F',
                yearOfBirth: 1991,
            },
        });
        assert.equal(res.status, 202);
        assert.equal(clearCacheCount, 1);
        assert.equal(postAttempts, 2);
        assert.deepEqual(sentTokens, ['Bearer stale-token-1', 'Bearer fresh-token-2']);

        // Repeated 401 only retries once (total 2 attempts) then throws
        const always401 = new AdapterClass({
            config: { gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
            abdmClient: mockClient,
            httpClient: async () => {
                const e = new Error('Unauthorized');
                e.response = { status: 401, headers: {}, data: { message: 'Bad auth' } };
                throw e;
            },
        });
        clearCacheCount = 0;
        await assert.rejects(
            () => always401.generateLinkToken({
                hipId: 'HFR-RETRY-01',
                body: { abhaNumber: '12-3456-7890-1234', abhaAddress: 'retry.user@sbx', name: 'Retry User', gender: 'F', yearOfBirth: 1991 },
            }),
            /Unauthorized/
        );
        assert.equal(clearCacheCount, 1);

        // Production mock guard blocks even when NODE_ENV=development if ABDM_ENV or abdmConfig.env is 'production'
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;
        const savedMockFlag = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockCc = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        try {
            process.env.NODE_ENV = 'development';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';
            process.env.ABDM_ENV = 'sandbox';
            assert.equal(isMockLinkTokenEnabled({ env: 'production' }), false);
            assert.equal(isMockCareContextLinkEnabled({ env: 'production' }), false);

            process.env.ABDM_ENV = 'production';
            assert.equal(isMockLinkTokenEnabled({ env: 'sandbox' }), false);
            assert.equal(isMockCareContextLinkEnabled({ env: 'sandbox' }), false);
        } finally {
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
            if (savedMockFlag === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMockFlag;
            if (savedMockCc === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedMockCc;
        }
    });

    it('Fix 16 (P1): Mock linkCareContexts & getLinkTokenStatus succeed locally even without ABDM_TOKEN_ENCRYPTION_KEY', async () => {
        const savedKey = process.env.ABDM_TOKEN_ENCRYPTION_KEY;
        const savedMock = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockCc = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
            process.env.NODE_ENV = 'development';
            process.env.ABDM_ENV = 'sandbox';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;

            const hospA = oid();
            const userA = oid();
            const models = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([{ _id: hospA, name: 'Apollo Dev', isActive: true, abdm: { enabled: true, hipId: 'HFR-DEV-01' } }]),
                    User: createStaticModel([{ _id: userA, hospitalId: hospA, name: 'Dev Patient', phone: '9876543210', gender: 'M', dob: '1990-01-01', patientId: 'MRN-DEV', isActive: true, abdm: { abhaNumber: '12-3456-7890-1234', abhaAddress: 'dev.pat@sbx', isVerified: true } }]),
                    ClinicPatient: createStaticModel([]),
                },
            });
            const gw = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                httpClient: async () => { throw new Error('Should never dispatch network call in mock mode'); },
            });
            const linking = createHipLinkingService({
                models,
                gateway: gw,
                patientResolver: resolver,
                config: { env: 'sandbox', xCmId: 'sbx' },
            });
            const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models });

            await linking.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'OPConsultation',
                sourceModel: 'Appointment',
                sourceRecordId: 'keyless-appt-1',
                recordDate: '2026-12-08',
                display: 'Keyless OPD Visit',
            });

            const genRes = await linking.generateLinkToken({ hospitalId: hospA, patientId: userA });
            assert.equal(genRes.mocked, true);
            assert.equal(genRes.status, 'READY');

            const statusOut = { statusCode: 200, body: null };
            await ctrl.getLinkTokenStatus({
                effectiveHospitalId: String(hospA),
                params: { patientId: String(userA) },
                query: { patientModel: 'User' },
            }, {
                status(c) { statusOut.statusCode = c; return this; },
                json(p) { statusOut.body = p; return statusOut; },
            });
            assert.equal(statusOut.statusCode, 200);
            assert.equal(statusOut.body.data.status, 'READY');
            assert.equal(statusOut.body.data.isUsable, true);

            const linkRes = await linking.linkCareContexts({ hospitalId: hospA, patientId: userA });
            assert.equal(linkRes.mocked, true);
            assert.equal(linkRes.linkStatus, 'LINKED');
            assert.equal(linkRes.linked, 1);
        } finally {
            if (savedKey === undefined) delete process.env.ABDM_TOKEN_ENCRYPTION_KEY;
            else process.env.ABDM_TOKEN_ENCRYPTION_KEY = savedKey;
            if (savedMock === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMock;
            if (savedMockCc === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedMockCc;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('Fix 17 (P1): Frontend abdmAccess allows clinicadmin/clinical_manage & HipCareContextPanel handles mocked responses cleanly', async () => {
        const path = require('path');
        const fs = require('fs');
        const { pathToFileURL } = require('url');
        const abdmAccessMod = await import(pathToFileURL(path.join(__dirname, '../../../client/src/utils/abdmAccess.js')).href);
        const hospId = String(oid());

        assert.equal(abdmAccessMod.canAccessAbhaForUser({ role: 'clinicadmin', hospitalId: hospId }), true);
        assert.equal(abdmAccessMod.canAccessAbhaForUser({ role: 'Clinic Admin', hospitalId: hospId }), true);
        assert.equal(abdmAccessMod.canAccessAbhaForUser({
            role: 'customstaff',
            hospitalId: hospId,
            _roleData: { name: 'Coordinator', permissions: ['clinical_manage'] },
        }), true);
        assert.equal(abdmAccessMod.canAccessAbhaForUser({ role: 'labtechnician', hospitalId: hospId }), false);
        assert.equal(abdmAccessMod.canAccessAbhaForUser({ role: 'accountant', hospitalId: hospId }), false);

        const panelSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipCareContextPanel.jsx'), 'utf8');
        assert.match(panelSrc, /else if \(res\?\.mocked\)/);
        assert.match(panelSrc, /Local Mock Mode/);
    });

    it('Fix 18: Send SMS Deep-Link supports doc.mobile fallback, phoneNo override, Indian mobile validation, FAILED status on gateway error, and abdmStatus/abdmError diagnostics', async () => {
        const savedMock = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            process.env.NODE_ENV = 'test';
            process.env.ABDM_ENV = 'sandbox';

            const hospId = oid();
            const mobileOnlyUserId = oid();
            const invalidPhoneUserId = oid();

            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };

            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([{ _id: hospId, name: 'Apollo Care Hospital', isActive: true, abdm: { enabled: true, hipId: 'HFR-SMS-01' } }]),
                    User: createStaticModel([
                        { _id: mobileOnlyUserId, hospitalId: hospId, name: 'Mobile Only Patient', mobile: '9876501234', gender: 'M', dob: '1991-05-12', isActive: true, abdm: {} },
                        { _id: invalidPhoneUserId, hospitalId: hospId, name: 'Bad Phone Patient', phone: '1234567890', gender: 'F', dob: '1994-06-01', isActive: true, abdm: {} },
                    ]),
                    ClinicPatient: createStaticModel([]),
                },
            });

            let failGateway = false;
            const smsCalls = [];
            const gw = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'mock-jwt',
                httpClient: async (reqCfg) => {
                    smsCalls.push(reqCfg);
                    if (failGateway) {
                        const err = new Error('Request failed with status code 400');
                        err.status = 400;
                        err.response = {
                            status: 400,
                            headers: { 'content-type': 'application/json' },
                            data: { error: { code: 'ABDM-1101', message: 'Invalid SMS notification request' } },
                        };
                        throw err;
                    }
                    return { status: 202, data: { status: 'ACCEPTED' } };
                },
            });

            const linking = createHipLinkingService({
                models: localModels,
                gateway: gw,
                patientResolver: resolver,
                config: { env: 'sandbox', xCmId: 'sbx' },
            });
            const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models: localModels });

            // 1. doc.mobile fallback works when doc.phone is absent
            const mobileRes = await linking.sendSmsDeepLink({
                hospitalId: hospId,
                patientId: mobileOnlyUserId,
                careContextInfo: 'OPD Visit Summary',
            });
            assert.equal(mobileRes.accepted, true);
            assert.equal(mobileRes.phoneNoMasked, '******1234');
            assert.equal(smsCalls.length, 1);
            assert.equal(smsCalls[0].data.notification.phoneNo, '+919876501234');

            // 2. Controller passes body.phoneNo override (+91 formatted) cleanly
            const overrideOut = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink({
                effectiveHospitalId: String(hospId),
                params: { patientId: String(invalidPhoneUserId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Lab Summary', phoneNo: '+91 98111-22334' },
            }, {
                status(c) { overrideOut.statusCode = c; return this; },
                json(p) { overrideOut.body = p; return overrideOut; },
            });
            assert.equal(overrideOut.statusCode, 202);
            assert.equal(overrideOut.body.success, true);
            assert.equal(overrideOut.body.phoneNoMasked, '******2334');
            assert.equal(smsCalls[1].data.notification.phoneNo, '+919811122334');

            // 3. Invalid 10-digit Indian mobile starting with 1-5 or 0 throws 400 PHONE_REQUIRED before gateway
            const invalidOut = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink({
                effectiveHospitalId: String(hospId),
                params: { patientId: String(invalidPhoneUserId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Summary' },
            }, {
                status(c) { invalidOut.statusCode = c; return this; },
                json(p) { invalidOut.body = p; return invalidOut; },
            });
            assert.equal(invalidOut.statusCode, 400);
            assert.equal(invalidOut.body.code, 'PHONE_REQUIRED');
            assert.equal(smsCalls.length, 2);

            // 4. Gateway HTTP 400 marks HipSmsNotification FAILED (not orphan REQUESTED) & surfaces abdmStatus/abdmError
            failGateway = true;
            const gwFailOut = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink({
                effectiveHospitalId: String(hospId),
                params: { patientId: String(mobileOnlyUserId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Failure Audit Test', phoneNo: '9876543210' },
            }, {
                status(c) { gwFailOut.statusCode = c; return this; },
                json(p) { gwFailOut.body = p; return gwFailOut; },
            });
            assert.equal(gwFailOut.statusCode, 400);
            assert.equal(gwFailOut.body.success, false);
            assert.equal(gwFailOut.body.message, 'Invalid SMS notification request');
            assert.equal(gwFailOut.body.abdmCode, 'ABDM-1101');
            assert.equal(gwFailOut.body.hipId, 'HFR-SMS-01');
            assert.equal(gwFailOut.body.abdmStatus, 400);
            assert.deepEqual(gwFailOut.body.abdmError, { error: { code: 'ABDM-1101', message: 'Invalid SMS notification request' } });

            const failedDoc = await localModels.HipSmsNotification.findOne({ hospitalId: hospId, phoneNoMasked: '******3210' });
            assert.ok(failedDoc);
            assert.equal(failedDoc.status, 'FAILED');
            assert.equal(failedDoc.error.code, 'ABDM-1101');
            assert.equal(failedDoc.error.message, 'Invalid SMS notification request');
        } finally {
            if (savedMock === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMock;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('Fix 19: Send SMS Deep-Link supports non-production mock mode (ACKNOWLEDGED + mocked: true) & frontend modal sends phoneNo', async () => {
        const path = require('path');
        const fs = require('fs');
        const savedMock = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.NODE_ENV = 'development';
            process.env.ABDM_ENV = 'sandbox';

            const hospId = oid();
            const userId = oid();
            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([{ _id: hospId, name: 'Apollo Dev Clinic', isActive: true, abdm: { enabled: true, hipId: 'HFR-MOCK-SMS' } }]),
                    User: createStaticModel([{ _id: userId, hospitalId: hospId, name: 'Mock SMS Patient', phone: '9876543210', gender: 'F', dob: '1992-01-01', isActive: true, abdm: {} }]),
                    ClinicPatient: createStaticModel([]),
                },
            });
            const gw = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'mock-jwt',
                httpClient: async () => { throw new Error('Should never hit network in SMS mock mode'); },
            });

            // Direct adapter mock check omits X-HIP-ID
            const gwMockRes = await gw.sendSmsNotify({
                hipId: 'HFR-MOCK-SMS',
                body: { notification: { phoneNo: '+919876543210', hip: { id: 'HFR-MOCK-SMS', name: 'Apollo Dev Clinic' } } },
            });
            assert.equal(gwMockRes.mocked, true);
            assert.equal('X-HIP-ID' in gwMockRes.headers, false);

            const linking = createHipLinkingService({
                models: localModels,
                gateway: gw,
                patientResolver: resolver,
                config: { env: 'sandbox', xCmId: 'sbx' },
            });
            const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models: localModels });

            const out = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink({
                effectiveHospitalId: String(hospId),
                params: { patientId: String(userId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Mock OPD Visit', phoneNo: '9876543210' },
            }, {
                status(c) { out.statusCode = c; return this; },
                json(p) { out.body = p; return out; },
            });

            assert.equal(out.statusCode, 200);
            assert.equal(out.body.success, true);
            assert.equal(out.body.accepted, false);
            assert.equal(out.body.mocked, true);
            assert.equal(out.body.deliveryMode, 'LOCAL_MOCK');
            assert.equal(out.body.responseStatus, 'MOCK_QUEUED');
            assert.equal(out.body.status, 'MOCKED');
            assert.notEqual(out.body.status, 'ACKNOWLEDGED');
            assert.match(out.body.message, /NO SMS sent/i);

            const stored = await localModels.HipSmsNotification.findOne({ hospitalId: hospId, requestId: out.body.requestId });
            assert.ok(stored);
            assert.equal(stored.status, 'MOCKED');

            // Production guard: never mocks when ABDM_ENV=production or NODE_ENV=production
            process.env.ABDM_ENV = 'production';
            await assert.rejects(
                () => gw.sendSmsNotify({
                    hipId: 'HFR-MOCK-SMS',
                    body: { notification: { phoneNo: '+919876543210', hip: { id: 'HFR-MOCK-SMS', name: 'Apollo Dev Clinic' } } },
                }),
                /Should never hit network in SMS mock mode|No gateway tokenProvider/
            );

            // Frontend API & modal check: never render green 'Acknowledged (Local Mock Mode)' or toast.success on mock
            const apiSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/utils/abdmHipApi.js'), 'utf8');
            const modalSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx'), 'utf8');
            assert.match(apiSrc, /body\.phoneNo = String\(phoneNo\)\.trim\(\)/);
            assert.match(modalSrc, /\^\[6-9\]\\d\{9\}\$/);
            assert.match(modalSrc, /phoneNo: cleanPhone/);
            assert.match(modalSrc, /isMockResult/);
            assert.equal(modalSrc.includes('Acknowledged (Local Mock Mode)'), false);
            assert.match(modalSrc, /Mock Simulation Only \(No SMS Sent\)/);
        } finally {
            if (savedMock === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMock;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('P1-SMS/RBAC: SMS notify2 hip.name sanitization, duplicate submit 409 lock, ABDM-9999 -> 502 + header redaction & visit_intake RBAC', async () => {
        const path = require('path');
        const fs = require('fs');
        const { ABDM_TEXT_REGEX, ABDM_PHONE_E164_REGEX } = hipConstants;
        const { createAbdmHipController, authorizeHipAccess } = require('../../src/modules/abdmHip/abdmHip.controller');

        const savedMock = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedNodeEnv = process.env.NODE_ENV;
        try {
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            process.env.NODE_ENV = 'test';

            // 1. Constants regexes reject unsafe characters & bad phone numbers
            assert.equal(ABDM_TEXT_REGEX.test('Apollo & Sunrise Clinic (Main)!'), false);
            assert.equal(ABDM_TEXT_REGEX.test('Apollo Sunrise Clinic - OPD'), true);
            assert.equal(ABDM_PHONE_E164_REGEX.test('+919876543210'), true);
            assert.equal(ABDM_PHONE_E164_REGEX.test('9876543210'), false);

            const hospId = oid();
            const userId = oid();
            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([{ _id: hospId, name: 'Apollo & <Sunrise> Clinic!', isActive: true, abdm: { enabled: true, hipId: 'HFR-P1-SMS' } }]),
                    User: createStaticModel([{ _id: userId, hospitalId: hospId, name: 'SMS Patient', phone: '9876543210', gender: 'F', dob: '1991-02-02', isActive: true, abdm: {} }]),
                    ClinicPatient: createStaticModel([]),
                },
            });

            let gwMode = 'slow_ok';
            let sentPayloads = [];
            let resolveSlowGw;
            const gw = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'mock-jwt',
                httpClient: async (cfg) => {
                    sentPayloads.push(cfg.data);
                    if (gwMode === 'slow_ok') {
                        await new Promise((r) => { resolveSlowGw = r; setTimeout(r, 40); });
                        return { status: 202, data: {} };
                    }
                    if (gwMode === 'abdm_9999' || gwMode === 'abdm_1024') {
                        const err = new Error('Dependent service unavailable');
                        err.status = 400;
                        err.abdmCode = gwMode === 'abdm_9999' ? 'ABDM-9999' : 'ABDM-1024';
                        err.response = {
                            status: 400,
                            headers: {
                                authorization: 'Bearer top-secret-jwt',
                                'x-api-key': 'secret-key',
                                'x-trace-id': 'trace-123',
                            },
                            data: { error: { code: err.abdmCode, message: 'Dependent service unavailable' } },
                        };
                        throw err;
                    }
                    return { status: 202, data: {} };
                },
            });

            const linking = createHipLinkingService({
                models: localModels,
                gateway: gw,
                patientResolver: resolver,
                config: { env: 'sandbox', xCmId: 'sbx' },
            });
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models: localModels });

            // 2. Concurrent duplicate submission triggers in-flight lock (409 SMS_NOTIFY_DUPLICATE)
            //    while first call sanitizes hip.name safely against ABDM_TEXT_REGEX
            const res1 = { statusCode: 200, body: null };
            const res2 = { statusCode: 200, body: null };
            const reqPayload = {
                effectiveHospitalId: String(hospId),
                params: { patientId: String(userId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '9876543210' },
            };
            await Promise.all([
                ctrl.sendSmsDeepLink(reqPayload, { status(c) { res1.statusCode = c; return this; }, json(p) { res1.body = p; return res1; } }),
                ctrl.sendSmsDeepLink(reqPayload, { status(c) { res2.statusCode = c; return this; }, json(p) { res2.body = p; return res2; } }),
            ]);
            assert.equal(res1.statusCode, 202);
            assert.equal(res1.body.responseStatus, 'GATEWAY_ACCEPTED');
            assert.equal(res1.body.deliveryMode, 'LIVE_GATEWAY');
            assert.equal(res2.statusCode, 409);
            assert.equal(res2.body.code, 'SMS_NOTIFY_DUPLICATE');
            assert.equal(res2.body.responseStatus, 'CONFLICT');
            assert.equal(res2.body.conflictReason, 'SMS_NOTIFY_IN_FLIGHT');
            assert.equal(sentPayloads.length, 1);
            assert.ok(ABDM_TEXT_REGEX.test(sentPayloads[0].notification.hip.name), 'Sanitized hip.name must satisfy ABDM_TEXT_REGEX');
            assert.ok(!sentPayloads[0].notification.hip.name.includes('<'));

            // 3. Immediate sequential repeat hits 30s recent REQUESTED dedup (409)
            const res3 = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink(reqPayload, { status(c) { res3.statusCode = c; return this; }, json(p) { res3.body = p; return res3; } });
            assert.equal(res3.statusCode, 409);
            assert.equal(res3.body.code, 'SMS_NOTIFY_DUPLICATE');
            assert.equal(res3.body.responseStatus, 'CONFLICT');
            assert.equal(res3.body.conflictReason, 'SMS_NOTIFY_COOLDOWN');
            assert.ok(Number.isInteger(res3.body.retryAfterSeconds) && res3.body.retryAfterSeconds >= 1);

            // 4. Upstream ABDM-9999 & ABDM-1024 map to HTTP 502 & redact upstream secret headers in logs
            gwMode = 'abdm_9999';
            const capturedErrLogs = [];
            const origConsoleErr = console.error;
            console.error = (...args) => {
                capturedErrLogs.push(args);
                return origConsoleErr.apply(console, args);
            };
            const res9999 = { statusCode: 200, body: null };
            try {
                await ctrl.sendSmsDeepLink({
                    ...reqPayload,
                    body: { patientModel: 'User', careContextInfo: 'OPD', phoneNo: '9876543211' },
                }, { status(c) { res9999.statusCode = c; return this; }, json(p) { res9999.body = p; return res9999; } });
            } finally {
                console.error = origConsoleErr;
            }
            assert.equal(res9999.statusCode, 502);
            assert.equal(res9999.body.responseStatus, 'GATEWAY_FAILED');
            assert.equal(res9999.body.deliveryMode, 'LIVE_GATEWAY');
            assert.equal(res9999.body.abdmStatus, 400);
            const flatLogs = JSON.stringify(capturedErrLogs);
            assert.ok(!flatLogs.includes('top-secret-jwt'), 'Secret auth header must be redacted from logs');
            assert.ok(!flatLogs.includes('secret-key'), 'Secret API key header must be redacted from logs');

            gwMode = 'abdm_1024';
            const res1024 = { statusCode: 200, body: null };
            await ctrl.sendSmsDeepLink({
                ...reqPayload,
                body: { patientModel: 'User', careContextInfo: 'OPD', phoneNo: '9876543212' },
            }, { status(c) { res1024.statusCode = c; return this; }, json(p) { res1024.body = p; return res1024; } });
            assert.equal(res1024.statusCode, 502);
            assert.equal(res1024.body.responseStatus, 'GATEWAY_FAILED');

            // 5. authorizeHipAccess permits visit_intake custom permission & modal has synchronous submittingRef
            let nextCalled = false;
            authorizeHipAccess({
                user: { _id: oid(), hospitalId: String(hospId), role: 'Custom Intake', _roleData: { name: 'Custom Intake', permissions: ['visit_intake'] } },
                headers: {},
                query: {},
                body: {},
            }, { status() { return { json() {} }; } }, () => { nextCalled = true; });
            assert.equal(nextCalled, true, 'visit_intake must be authorized for M2 HIP routes');

            const modalSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx'), 'utf8');
            assert.match(modalSrc, /submittingRef\.current/);
        } finally {
            if (savedMock === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMock;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
        }
    });

    it('Fix 20: SMS Deep-Link Sandbox cred mock-bypass guard, 4 explicit response statuses, 409 diagnostics, RBAC/tenant isolation & SW FetchEvent safety', async () => {
        const path = require('path');
        const fs = require('fs');
        const { isMockSmsNotifyEnabled } = require('../../src/modules/abdmHip/hipGateway.adapter');
        const { createAbdmHipController, authorizeHipAccess } = require('../../src/modules/abdmHip/abdmHip.controller');

        const savedMockToken = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockSms = process.env.ABDM_MOCK_SMS_NOTIFY;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            process.env.NODE_ENV = 'development';
            process.env.ABDM_ENV = 'sandbox';
            delete process.env.ABDM_MOCK_SMS_NOTIFY;
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';

            // 1. Live Sandbox credentials prevent ABDM_MOCK_LINK_TOKEN=true from silently mocking sms/notify2
            const configuredSandboxCfg = {
                env: 'sandbox',
                gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
                xCmId: 'sbx',
                timeoutMs: 5000,
                clientId: 'sbx-client-id',
                clientSecret: 'sbx-client-secret',
                isConfigured: () => true,
            };
            assert.equal(isMockSmsNotifyEnabled(configuredSandboxCfg), false);

            // Explicit ABDM_MOCK_SMS_NOTIFY='false' overrides even without credentials
            process.env.ABDM_MOCK_SMS_NOTIFY = 'false';
            assert.equal(isMockSmsNotifyEnabled({ env: 'sandbox', isConfigured: () => false }), false);

            // Explicit ABDM_MOCK_SMS_NOTIFY='true' enables outside production, but NEVER in production
            process.env.ABDM_MOCK_SMS_NOTIFY = 'true';
            assert.equal(isMockSmsNotifyEnabled(configuredSandboxCfg), true);
            process.env.ABDM_ENV = 'production';
            assert.equal(isMockSmsNotifyEnabled(configuredSandboxCfg), false);

            // Reset to live Sandbox mode with ABDM_MOCK_LINK_TOKEN=true left on in env (user scenario)
            process.env.ABDM_ENV = 'sandbox';
            delete process.env.ABDM_MOCK_SMS_NOTIFY;

            const hospPacific = oid();
            const hospDisabled = oid();
            const hospOther = oid();
            const patPacific = oid();
            const patOther = oid();
            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([
                        { _id: hospPacific, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810041464' } },
                        { _id: hospDisabled, name: 'Disabled Clinic', isActive: true, abdm: { enabled: false, hipId: null } },
                        { _id: hospOther, name: 'Other Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810099999' } },
                    ]),
                    User: createStaticModel([
                        { _id: patPacific, hospitalId: hospPacific, name: 'Pacific Patient', phone: '9876543210', gender: 'M', dob: '1990-01-01', isActive: true, abdm: {} },
                        { _id: patOther, hospitalId: hospOther, name: 'Other Patient', phone: '9876500001', gender: 'F', dob: '1991-01-01', isActive: true, abdm: {} },
                    ]),
                    ClinicPatient: createStaticModel([]),
                },
            });

            const liveGatewayRequests = [];
            let nextGwBehavior = 'accept';
            const gw = new HipGatewayAdapter({
                config: configuredSandboxCfg,
                tokenProvider: async () => 'sbx-gw-token',
                httpClient: async (reqCfg) => {
                    liveGatewayRequests.push(reqCfg);
                    if (nextGwBehavior === 'fail') {
                        const err = new Error('Gateway timeout/unavailable');
                        err.status = 500;
                        err.response = {
                            status: 500,
                            data: { error: { code: 'ABDM-9999', message: 'Dependent service unavailable' } },
                        };
                        throw err;
                    }
                    return { status: 202, data: { status: 'ACCEPTED' } };
                },
            });

            const linking = createHipLinkingService({
                models: localModels,
                gateway: gw,
                patientResolver: resolver,
                config: configuredSandboxCfg,
            });
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models: localModels });
            const invokeCtrl = async (req) => {
                const res = { statusCode: 200, body: null };
                await ctrl.sendSmsDeepLink(req, {
                    status(c) { res.statusCode = c; return this; },
                    json(p) { res.body = p; return res; },
                });
                return res;
            };

            // Status A: Explicit mock fallback (when explicitly enabled) NEVER spoofs 'ACKNOWLEDGED'
            process.env.ABDM_MOCK_SMS_NOTIFY = 'true';
            const mockOut = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '9876543210' },
            });
            assert.equal(mockOut.statusCode, 200);
            assert.equal(mockOut.body.responseStatus, 'MOCK_QUEUED');
            assert.equal(mockOut.body.deliveryMode, 'LOCAL_MOCK');
            assert.equal(mockOut.body.accepted, false);
            assert.equal(mockOut.body.mocked, true);
            assert.equal(mockOut.body.status, 'MOCKED');
            assert.equal(liveGatewayRequests.length, 0);

            // Switching to live Sandbox credentials (ABDM_MOCK_SMS_NOTIFY unset, ABDM_MOCK_LINK_TOKEN=true)
            // MUST NOT be blocked by the prior 'MOCKED' DB record and MUST call live Sandbox Gateway!
            delete process.env.ABDM_MOCK_SMS_NOTIFY;
            const liveOut = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '9876543210' },
            });
            assert.equal(liveOut.statusCode, 202);
            assert.equal(liveOut.body.responseStatus, 'GATEWAY_ACCEPTED');
            assert.equal(liveOut.body.deliveryMode, 'LIVE_GATEWAY');
            assert.equal(liveOut.body.accepted, true);
            assert.equal(liveOut.body.mocked, false);
            assert.equal(liveOut.body.status, 'REQUESTED');
            assert.equal(liveGatewayRequests.length, 1);
            assert.equal(liveGatewayRequests[0].data.notification.hip.id, 'IN0810041464');
            assert.equal('X-HIP-ID' in liveGatewayRequests[0].headers, false);

            // Callback /patients/sms/on-notify transitions REQUESTED -> ACKNOWLEDGED
            const cbRes = await linking.handleOnSmsNotify({
                hospitalId: hospPacific,
                payload: { response: { requestId: liveOut.body.requestId }, acknowledgement: { status: 'OK' } },
            });
            assert.equal(cbRes.result, 'ACKNOWLEDGED');

            // Status B: Conflict 409 - Active REQUESTED cooldown
            const firstLive = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Follow-up', phoneNo: '9876543210' },
            });
            assert.equal(firstLive.statusCode, 202);
            const cooldownConflict = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Retry too soon', phoneNo: '9876543210' },
            });
            assert.equal(cooldownConflict.statusCode, 409);
            assert.equal(cooldownConflict.body.success, false);
            assert.equal(cooldownConflict.body.responseStatus, 'CONFLICT');
            assert.equal(cooldownConflict.body.conflictReason, 'SMS_NOTIFY_COOLDOWN');
            assert.equal(cooldownConflict.body.existingRequestId, firstLive.body.requestId);
            assert.ok(cooldownConflict.body.retryAfterSeconds >= 1);

            // Status B2: Conflict 409 - Missing/disabled facility ABDM configuration
            const disabledConflict = await invokeCtrl({
                effectiveHospitalId: String(hospDisabled),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '9876543210' },
            });
            assert.equal(disabledConflict.statusCode, 409);
            assert.equal(disabledConflict.body.responseStatus, 'CONFLICT');
            assert.equal(disabledConflict.body.conflictReason, 'ABDM_NOT_ENABLED');

            // Status C: Gateway Failure (502) clears REQUESTED -> FAILED
            nextGwBehavior = 'fail';
            const gwFailOut = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patPacific) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '9876543299' },
            });
            assert.equal(gwFailOut.statusCode, 502);
            assert.equal(gwFailOut.body.success, false);
            assert.equal(gwFailOut.body.responseStatus, 'GATEWAY_FAILED');
            assert.equal(gwFailOut.body.deliveryMode, 'LIVE_GATEWAY');

            // Tenant isolation & RBAC preserved
            const crossTenantOut = await invokeCtrl({
                effectiveHospitalId: String(hospPacific),
                params: { patientId: String(patOther) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Cross-Tenant', phoneNo: '9876500001' },
            });
            assert.equal(crossTenantOut.statusCode, 404);

            for (const role of ['labtechnician', 'patient']) {
                const deniedRes = { statusCode: 200, body: null };
                authorizeHipAccess({
                    user: { _id: oid(), hospitalId: String(hospPacific), role },
                    headers: {},
                    query: {},
                    body: {},
                }, { status(c) { deniedRes.statusCode = c; return this; }, json(p) { deniedRes.body = p; return deniedRes; } }, () => {
                    throw new Error(`Denied role ${role} must not pass authorizeHipAccess`);
                });
                assert.equal(deniedRes.statusCode, 403);
            }

            // Service Worker FetchEvent safety checks
            const swSrc = fs.readFileSync(path.join(__dirname, '../../../client/public/sw.js'), 'utf8');
            assert.match(swSrc, /url\.pathname\.startsWith\('\/api\/'\)\s*\|\|\s*url\.pathname\.startsWith\('\/socket\.io\/'\)/);
            assert.match(swSrc, /url\.origin\s*!==\s*self\.location\.origin/);
            assert.equal(/\.catch\(\(\)\s*=>\s*cached\s*\)/.test(swSrc), false, 'SW must not resolve undefined on uncached CDN fetch error');
        } finally {
            if (savedMockToken === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMockToken;
            if (savedMockSms === undefined) delete process.env.ABDM_MOCK_SMS_NOTIFY;
            else process.env.ABDM_MOCK_SMS_NOTIFY = savedMockSms;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('Fix 20: Frontend canAccessHipForUser restores Patient Profile M2 visibility across Pacific Hospital sessions & admin wildcard roles while preserving RBAC/M3 isolation', async () => {
        const path = require('path');
        const fs = require('fs');
        const { pathToFileURL } = require('url');
        const abdmAccessMod = await import(pathToFileURL(path.join(__dirname, '../../../client/src/utils/abdmAccess.js')).href);
        const hospId = String(oid());

        // Allowed facility roles (regular & Pacific Hospital interactive sessions)
        for (const role of ['hospitaladmin', 'clinicadmin', 'doctor', 'clinicdoctor', 'resident', 'receptionist', 'nurse']) {
            assert.equal(abdmAccessMod.canAccessHipForUser({ role, hospitalId: hospId }), true, `Expected HIP access for ${role}`);
            assert.equal(abdmAccessMod.canAccessHipForUser({ role, hospitalId: hospId, isPacificDemo: true }), true, `Expected HIP access for Pacific session ${role}`);
        }
        assert.equal(abdmAccessMod.canAccessHipForUser({ role: 'admin', permissions: ['*'], hospitalId: hospId }), true);
        assert.equal(abdmAccessMod.canAccessHipForUser({ role: 'hospitaladmin', hospitalId: hospId, isPacificDemo: true, isDemoAccount: true }), true);

        // Unauthorized / patient / escalated demo roles must remain denied
        for (const role of ['patient', 'accountant', 'pharmacist', 'labtechnician', 'pathologist', 'phlebotomist', 'billing', 'cashier', 'otmanager', 'doctorassistant']) {
            assert.equal(abdmAccessMod.canAccessHipForUser({ role, hospitalId: hospId }), false, `Expected HIP denial for ${role}`);
            assert.equal(abdmAccessMod.canAccessHipForUser({ role, hospitalId: hospId, isPacificDemo: true }), false, `Expected HIP denial for Pacific ${role}`);
        }
        assert.equal(abdmAccessMod.canAccessHipForUser({ role: 'superadmin', isPacificDemo: true }), false);
        assert.equal(abdmAccessMod.canAccessHipForUser({ role: 'centraladmin', hospitalId: hospId }), false);
        assert.equal(abdmAccessMod.canAccessHipForUser({ role: 'doctor', hospitalId: null }), false);

        // M3 HIU demo isolation must remain untouched
        assert.equal(abdmAccessMod.canAccessM3HiuSummary({ role: 'doctor', hospitalId: hospId, isPacificDemo: true }), false);

        // Verify Patient Profile mounts HipCareContextPanel cleanly alongside M1 and M3
        for (const relPath of ['../../../client/src/pages/patient/UnifiedPatientProfile.jsx', '../../../client/src/pages/patient/ClinicPatientProfile.jsx']) {
            const src = fs.readFileSync(path.join(__dirname, relPath), 'utf8');
            assert.match(src, /const canManageHipCareContexts\s*=\s*canAccessHip\s*&&\s*!isPatientPortalUser\s*&&\s*Boolean\(currentUser\?\.hospitalId\)/);
            assert.match(src, /<HipCareContextPanel/);
        }
    });

    it('Fix 21: Gateway HTTP 400 errors on sms-notify / linking / context-notify extract ABDM details, flag placeholder IN1234567890, and format cleanly in frontend helper', async () => {
        const path = require('path');
        const fs = require('fs');
        const { pathToFileURL } = require('url');
        const savedMock = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockCc = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
            process.env.NODE_ENV = 'test';
            process.env.ABDM_ENV = 'sandbox';

            const hospPlaceholderId = oid();
            const patId = oid();
            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const resolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([
                        { _id: hospPlaceholderId, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN1234567890' } },
                    ]),
                    User: createStaticModel([
                        {
                            _id: patId,
                            hospitalId: hospPlaceholderId,
                            name: 'TUSHAR',
                            phone: '6396770125',
                            gender: 'M',
                            dob: '1995-04-10',
                            isActive: true,
                            abdm: { isVerified: true, abhaNumber: '91-1234-5678-9012', abhaAddress: 'tushar@sbx' },
                        },
                    ]),
                    ClinicPatient: createStaticModel([]),
                },
            });

            let gwErrorFactory = null;
            const gw = new HipGatewayAdapter({
                config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000 },
                tokenProvider: async () => 'mock-jwt',
                httpClient: async () => {
                    throw gwErrorFactory();
                },
            });
            const linking = createHipLinkingService({
                models: localModels,
                gateway: gw,
                patientResolver: resolver,
                config: { env: 'sandbox', xCmId: 'sbx' },
            });
            const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
            const ctrl = createAbdmHipController({ linkingService: linking, patientResolver: resolver, models: localModels });
            const invoke = async (fn, req) => {
                const out = { statusCode: 200, body: null };
                await fn(req, {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                });
                return out;
            };

            // 1. Array error shape from ABDM Gateway + placeholder HIP ID IN1234567890
            gwErrorFactory = () => {
                const err = new Error('Request failed with status code 400');
                err.status = 400;
                err.response = {
                    status: 400,
                    data: [{ error: { code: 'ABDM-1006', message: 'Invalid HIP ID IN1234567890 or phoneNo format' } }],
                };
                return err;
            };
            const smsArrOut = await invoke(ctrl.sendSmsDeepLink, {
                effectiveHospitalId: String(hospPlaceholderId),
                params: { patientId: String(patId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'OPD Visit', phoneNo: '6396770125' },
            });
            assert.equal(smsArrOut.statusCode, 400);
            assert.equal(smsArrOut.body.success, false);
            assert.equal(smsArrOut.body.abdmCode, 'ABDM-1006');
            assert.equal(smsArrOut.body.hipId, 'IN1234567890');
            assert.equal(smsArrOut.body.message, 'Invalid HIP ID IN1234567890 or phoneNo format');
            assert.equal(/Request failed with status code/i.test(smsArrOut.body.message), false);
            assert.match(smsArrOut.body.hint, /IN1234567890/);
            assert.equal(smsArrOut.body.responseStatus, 'GATEWAY_FAILED');

            // 2. Empty upstream 400 body NEVER leaks raw Axios 'Request failed with status code 400'
            gwErrorFactory = () => {
                const err = new Error('Request failed with status code 400');
                err.status = 400;
                err.response = { status: 400, data: '' };
                return err;
            };
            const smsEmptyOut = await invoke(ctrl.sendSmsDeepLink, {
                effectiveHospitalId: String(hospPlaceholderId),
                params: { patientId: String(patId) },
                query: {},
                body: { patientModel: 'User', careContextInfo: 'Retry empty error', phoneNo: '6396770126' },
            });
            assert.equal(smsEmptyOut.statusCode, 400);
            assert.equal(/Request failed with status code/i.test(smsEmptyOut.body.message), false);
            assert.match(smsEmptyOut.body.message, /HTTP 400.*IN1234567890/);

            // 3. Same real-error extraction on linkPatientCareContexts and notifyContextUpdate
            await localModels.HipLinkToken.create({
                hospitalId: hospPlaceholderId,
                hipId: 'IN1234567890',
                patientId: patId,
                patientModel: 'User',
                abhaAddress: 'tushar@sbx',
                requestId: 'tok-req-1',
                tokenHash: 'hash',
                tokenEncrypted: 'enc',
                status: 'READY',
                expiresAt: new Date(Date.now() + 3600 * 1000),
                isUsable() { return true; },
                decryptLinkToken() { return 'mock-plaintext-link-token'; },
            });
            // Seed a READY token that supports instance methods cleanly
            const seededToken = await localModels.HipLinkToken.findOne({ requestId: 'tok-req-1' });
            seededToken.isUsable = () => true;
            seededToken.decryptLinkToken = () => 'plain-link-tok';

            await localModels.HipCareContext.create({
                hospitalId: hospPlaceholderId,
                hipId: 'IN1234567890',
                patientId: patId,
                patientModel: 'User',
                patientReference: 'MRN-TUSHAR',
                referenceNumber: 'CC-OPD-T1',
                display: 'OPD Visit',
                hiType: 'OPConsultation',
                sourceDb: 'master',
                sourceModel: 'Appointment',
                sourceRecordId: String(oid()),
                recordDate: new Date(),
                linkStatus: 'CREATED',
                abhaAddress: 'tushar@sbx',
            });

            gwErrorFactory = () => {
                const err = new Error('Request failed with status code 400');
                err.status = 400;
                err.response = { status: 400, data: { details: [{ field: 'patient.id', message: 'Invalid ABHA address' }] } };
                return err;
            };
            const linkFailOut = await invoke(ctrl.linkPatientCareContexts, {
                effectiveHospitalId: String(hospPlaceholderId),
                params: { patientId: String(patId) },
                query: {},
                body: { patientModel: 'User', careContextRefs: ['CC-OPD-T1'] },
            });
            assert.equal(linkFailOut.statusCode, 400);
            assert.equal(linkFailOut.body.message, 'patient.id: Invalid ABHA address');
            assert.equal(/Request failed with status code/i.test(linkFailOut.body.message), false);

            // 4. Frontend formatHipApiError handles both enriched & raw Axios responses safely
            const abdmHipApiSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/utils/abdmHipApi.js'), 'utf8');
            assert.match(abdmHipApiSrc, /export \{ formatHipApiError \}/);
            const { formatHipApiError } = await import(pathToFileURL(path.join(__dirname, '../../../client/src/utils/abdmAccess.js')).href);
            const rawAxiosFallbackMsg = formatHipApiError({
                message: 'Request failed with status code 400',
                response: {
                    data: {
                        message: 'Request failed with status code 400',
                        abdmError: [{ error: { code: 'ABDM-1006', message: 'HIP ID IN1234567890 is invalid' } }],
                        hipId: 'IN1234567890',
                        hint: 'Update HIP ID',
                    },
                },
            });
            assert.equal(/Request failed with status code/i.test(rawAxiosFallbackMsg), false);
            assert.match(rawAxiosFallbackMsg, /\[ABDM-1006\] HIP ID IN1234567890 is invalid/);
            assert.match(rawAxiosFallbackMsg, /Update HIP ID/);

            const smsModalSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipSmsDeepLinkModal.jsx'), 'utf8');
            const panelSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipCareContextPanel.jsx'), 'utf8');
            assert.match(smsModalSrc, /formatHipApiError\(/);
            assert.match(panelSrc, /formatHipApiError\(/);
        } finally {
            if (savedMock === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMock;
            if (savedMockCc === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedMockCc;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('Fix 22: Configured Sandbox credentials block Local Mock Mode hijack for generateLinkToken & linkCareContexts and invalidate stale mock tokens', async () => {
        const {
            isMockLinkTokenEnabled,
            isMockCareContextLinkEnabled,
            isMockPersistedLinkToken,
        } = require('../../src/modules/abdmHip/hipGateway.adapter');
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const { createHipAutoHookService } = require('../../src/modules/abdmHip/hipAutoHook.service');

        const savedMockToken = process.env.ABDM_MOCK_LINK_TOKEN;
        const savedMockLink = process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        const savedNodeEnv = process.env.NODE_ENV;
        const savedAbdmEnv = process.env.ABDM_ENV;

        try {
            process.env.NODE_ENV = 'development';
            process.env.ABDM_ENV = 'sandbox';
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';

            const configuredSandboxCfg = {
                env: 'sandbox',
                gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
                xCmId: 'sbx',
                timeoutMs: 5000,
                clientId: 'sbx-client-id',
                clientSecret: 'sbx-client-secret',
                isConfigured: () => true,
            };
            const unconfiguredSandboxCfg = {
                env: 'sandbox',
                gatewayBase: 'https://dev.abdm.gov.in/api/hiecm',
                xCmId: 'sbx',
                timeoutMs: 5000,
                clientId: '',
                clientSecret: '',
                isConfigured: () => false,
            };

            // 1. Live credentials override ABDM_MOCK_LINK_TOKEN / ABDM_MOCK_CARE_CONTEXT_LINK
            assert.equal(isMockLinkTokenEnabled(configuredSandboxCfg), false);
            assert.equal(isMockCareContextLinkEnabled(configuredSandboxCfg), false);
            assert.equal(isMockLinkTokenEnabled(unconfiguredSandboxCfg), true);
            assert.equal(isMockCareContextLinkEnabled(unconfiguredSandboxCfg), true);

            const localModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };

            // Simulate a previously persisted local mock token & mock-linked care context in MongoDB
            const mockReqId = '11111111-1111-4111-8111-111111111111';
            const mockLinking = createHipLinkingService({
                models: localModels,
                gateway: new HipGatewayAdapter({ config: unconfiguredSandboxCfg, tokenProvider: async () => 't', httpClient: async () => ({ status: 202 }) }),
                patientResolver,
                config: unconfiguredSandboxCfg,
                idGenerator: () => mockReqId,
            });
            const mockTokRes = await mockLinking.generateLinkToken({ hospitalId: hospA, patientId: userA, patientModel: 'User' });
            assert.equal(mockTokRes.mocked, true);

            const { careContext: ccMock } = await mockLinking.createOrUpsertCareContext({
                hospitalId: hospA,
                patientId: userA,
                hiType: 'DiagnosticReport',
                sourceModel: 'LabReport',
                sourceRecordId: 'lab-mock-relink-1',
                display: 'Mocked Lab Report',
            });
            const mockLinkRes = await mockLinking.linkCareContexts({
                hospitalId: hospA,
                patientId: userA,
                patientModel: 'User',
                careContextRefs: [ccMock.referenceNumber],
            });
            assert.equal(mockLinkRes.mocked, true);

            const savedMockTokDoc = await localModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA });
            assert.equal(isMockPersistedLinkToken(savedMockTokDoc), true);
            const savedMockCcDoc = await localModels.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccMock.referenceNumber });
            assert.equal(savedMockCcDoc.metadata.mockLinked, true);

            // Switch to live Sandbox credentials (while mock flags remain 'true' in process.env)
            const liveGwCalls = [];
            const liveGw = new HipGatewayAdapter({
                config: configuredSandboxCfg,
                tokenProvider: async () => 'sbx-live-jwt',
                httpClient: async (reqCfg) => {
                    liveGwCalls.push(reqCfg);
                    return { status: 202, data: { status: 'ACCEPTED' } };
                },
            });
            let reqCounter = 0;
            const liveLinking = createHipLinkingService({
                models: localModels,
                gateway: liveGw,
                patientResolver,
                config: configuredSandboxCfg,
                idGenerator: () => `22222222-2222-4222-8222-00000000000${++reqCounter}`,
            });
            const ctrl = createAbdmHipController({ linkingService: liveLinking, patientResolver, models: localModels });

            // 2. When mock flags are off (e.g. ABDM_MOCK_LINK_TOKEN='false'), getLinkTokenStatus refuses to mark persisted mock token READY/isUsable
            process.env.ABDM_MOCK_LINK_TOKEN = 'false';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
            const statusOut = { statusCode: 200, body: null };
            await ctrl.getLinkTokenStatus({
                effectiveHospitalId: String(hospA),
                params: { patientId: String(userA) },
                query: { patientModel: 'User' },
            }, {
                status(c) { statusOut.statusCode = c; return this; },
                json(p) { statusOut.body = p; return statusOut; },
            });
            assert.equal(statusOut.body.data.status, 'MOCKED');
            assert.equal(statusOut.body.data.isUsable, false);
            assert.equal(statusOut.body.data.mocked, true);

            // 3. Attempting linkCareContexts with the stale mock token fails 409 LINK_TOKEN_REQUIRED instead of sending mock-abdm-link-token-*
            await assert.rejects(
                () => liveLinking.linkCareContexts({
                    hospitalId: hospA,
                    patientId: userA,
                    patientModel: 'User',
                    careContextRefs: [ccMock.referenceNumber],
                }),
                (err) => err && err.status === 409 && err.code === 'LINK_TOKEN_REQUIRED' && /Simulated|Local Mock Mode/i.test(err.message)
            );
            assert.equal(liveGwCalls.length, 0);

            // Restore mock flags='true' to prove configuredSandboxCfg STILL enforces live Gateway even without changing env!
            process.env.ABDM_MOCK_LINK_TOKEN = 'true';
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'true';

            // 4. generateLinkToken ignores stale mock token and hits real ABDM Gateway (202 PENDING)
            const liveGenOut = { statusCode: 200, body: null };
            await ctrl.generateLinkToken({
                effectiveHospitalId: String(hospA),
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User' },
            }, {
                status(c) { liveGenOut.statusCode = c; return this; },
                json(p) { liveGenOut.body = p; return liveGenOut; },
            });
            assert.equal(liveGenOut.statusCode, 202);
            assert.equal(liveGenOut.body.status, 'PENDING');
            assert.equal(liveGenOut.body.mocked, undefined);
            assert.equal(liveGwCalls.length, 1);
            assert.match(liveGwCalls[0].url, /\/v3\/token\/generate-token$/);

            // Simulate ABDM /on-generate-token callback delivering real Gateway linkToken
            await liveLinking.handleOnGenerateToken({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                payload: {
                    response: { requestId: liveGenOut.body.requestId },
                    linkToken: 'real-sbx-link-token-xyz-123',
                    abhaAddress: 'aditi.sharma@sbx',
                },
            });

            // 5. Re-linking the previously mock-linked care context now calls live ABDM Gateway & clears metadata.mockLinked
            const relinkOut = { statusCode: 200, body: null };
            await ctrl.linkPatientCareContexts({
                effectiveHospitalId: String(hospA),
                params: { patientId: String(userA) },
                query: {},
                body: { patientModel: 'User', careContextRefs: [ccMock.referenceNumber] },
            }, {
                status(c) { relinkOut.statusCode = c; return this; },
                json(p) { relinkOut.body = p; return relinkOut; },
            });
            assert.equal(relinkOut.statusCode, 202);
            assert.equal(relinkOut.body.status, 'LINK_REQUESTED');
            assert.equal(relinkOut.body.mocked, undefined);
            assert.equal(liveGwCalls.length, 2);
            assert.match(liveGwCalls[1].url, /\/hip\/v3\/link\/carecontext$/);
            assert.equal(liveGwCalls[1].headers['X-LINK-TOKEN'], 'real-sbx-link-token-xyz-123');

            const updatedCc = await localModels.HipCareContext.findOne({ hospitalId: hospA, referenceNumber: ccMock.referenceNumber });
            assert.equal(updatedCc.linkStatus, 'LINK_REQUESTED');
            assert.equal(updatedCc.metadata.mockLinked, false);

            // 6. AutoHook also ignores persisted mock tokens when live mode is active
            process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
            const autoHook = createHipAutoHookService({ linkingService: liveLinking, patientResolver, models: localModels });
            await localModels.HipLinkToken.findOneAndUpdate(
                { hospitalId: hospA, patientId: userA },
                { $set: { requestId: 'mock-auto-1', tokenHash: require('crypto').createHash('sha256').update('mock-abdm-link-token-mock-auto-1').digest('hex'), status: 'READY', expiresAt: new Date(Date.now() + 86400000) } }
            );
            const hookResult = await autoHook.onOpdConsultationCompleted({
                hospitalId: hospA,
                appointmentId: 'auto-hook-live-check-1',
                patientId: userA,
                patientModel: 'User',
                hasConsultation: true,
                autoGenerateToken: true,
            });
            assert.equal(hookResult.linkTriggered, false);
            assert.equal(hookResult.reason, 'LINK_TOKEN_REQUESTED');
        } finally {
            if (savedMockToken === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
            else process.env.ABDM_MOCK_LINK_TOKEN = savedMockToken;
            if (savedMockLink === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
            else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedMockLink;
            if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = savedNodeEnv;
            if (savedAbdmEnv === undefined) delete process.env.ABDM_ENV;
            else process.env.ABDM_ENV = savedAbdmEnv;
        }
    });

    it('Fix 23: Problem A — generate-token & link/carecontext strip hyphens to 14-digit ABHA, validate inputs, extract Spring/ABDM 400s, and correlate callbacks', async () => {
        const { validateGenerateTokenPayload, normalizeAbhaNumber14 } = hipConstants;
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const abdmClient = require('../../src/modules/abdm/abdm.client');
        const fs = require('fs');
        const path = require('path');

        // 1. normalizeAbhaNumber14 accepts hyphenated & raw 14-digit inputs and strips hyphens
        assert.equal(normalizeAbhaNumber14('91-2731-4703-6704'), '91273147036704');
        assert.equal(normalizeAbhaNumber14('91273147036704'), '91273147036704');

        // 2. Negative payload validations fail fast before Gateway dispatch
        assert.throws(() => validateGenerateTokenPayload({ abhaNumber: '12345', abhaAddress: 'a@sbx', name: 'A', gender: 'M', yearOfBirth: 1990 }), /14 digits/);
        assert.throws(() => validateGenerateTokenPayload({ abhaNumber: '91-2731-4703-6704', abhaAddress: 'bad-address', name: 'A', gender: 'M', yearOfBirth: 1990 }), /abhaAddress/);
        assert.throws(() => validateGenerateTokenPayload({ abhaNumber: '91-2731-4703-6704', abhaAddress: 'a@sbx', name: 'A', gender: '', yearOfBirth: 1990 }), /gender/);
        assert.throws(() => validateGenerateTokenPayload({ abhaNumber: '91-2731-4703-6704', abhaAddress: 'a@sbx', name: 'A', gender: 'M', yearOfBirth: 1800 }), /yearOfBirth/);

        // 3. Outbound generateLinkToken & linkCareContexts normalize abhaNumber to 14-digit string (no hyphens), integer YOB, uppercase gender, and prefer abdm.abhaName
        const patKycId = oid();
        const kycModels = {
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };
        const kycResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([{ _id: hospA, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810041464' } }]),
                User: createStaticModel([{
                    _id: patKycId,
                    hospitalId: hospA,
                    name: 'Mr. Local Alias',
                    gender: 'male',
                    dob: '1991-05-12',
                    isActive: true,
                    abdm: {
                        isVerified: true,
                        abhaNumber: '91-2731-4703-6704',
                        abhaAddress: 'Manish.Kyc@sbx',
                        abhaName: 'Manish Kumar',
                        abhaGender: 'm',
                        abhaYearOfBirth: '1991',
                    },
                }]),
                ClinicPatient: createStaticModel([]),
            },
        });
        const kycCalls = [];
        let forceGateway400 = false;
        const kycGw = new HipGatewayAdapter({
            config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000, clientId: 'cid', clientSecret: 'csec', isConfigured: () => true },
            tokenProvider: async () => 'sbx-jwt',
            httpClient: async (reqCfg) => {
                kycCalls.push(reqCfg);
                if (forceGateway400) {
                    const e = new Error('Request failed with status code 400');
                    e.status = 400;
                    e.response = { status: 400, data: { error: { code: 'ABDM-1410', message: 'Your ABHA Address is not KYC-verified' } } };
                    throw e;
                }
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });
        const kycLinking = createHipLinkingService({
            models: kycModels,
            gateway: kycGw,
            patientResolver: kycResolver,
            config: { env: 'sandbox', xCmId: 'sbx', clientId: 'cid', clientSecret: 'csec', isConfigured: () => true },
        });
        const ctrl = createAbdmHipController({ linkingService: kycLinking, patientResolver: kycResolver, models: kycModels });

        // First test HTTP 400 error persistence & surfacing
        forceGateway400 = true;
        const errOut = { statusCode: 200, body: null };
        await ctrl.generateLinkToken({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(patKycId) },
            query: {},
            body: { patientModel: 'User', forceRefresh: true },
        }, { status(c) { errOut.statusCode = c; return this; }, json(p) { errOut.body = p; return errOut; } });
        assert.equal(errOut.statusCode, 400);
        assert.equal(errOut.body.abdmStatus, 400);
        assert.equal(errOut.body.abdmError.error.code, 'ABDM-1410');
        const failedTok = await kycModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: patKycId });
        assert.equal(failedTok.status, 'FAILED');
        assert.equal(failedTok.error.code, 'ABDM-1410');
        assert.match(failedTok.error.message, /not KYC-verified/);

        // Now test clean Gateway acceptance (202) + stripped 14-digit abhaNumber + callback READY
        forceGateway400 = false;
        kycCalls.length = 0;
        const okOut = { statusCode: 200, body: null };
        await ctrl.generateLinkToken({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(patKycId) },
            query: {},
            body: { patientModel: 'User', forceRefresh: true },
        }, { status(c) { okOut.statusCode = c; return this; }, json(p) { okOut.body = p; return okOut; } });
        assert.equal(okOut.statusCode, 202);
        assert.equal(okOut.body.deliveryMode, 'LIVE_GATEWAY');
        assert.equal(okOut.body.responseStatus, 'GATEWAY_ACCEPTED');
        assert.equal(kycCalls.length, 1);
        assert.equal(kycCalls[0].url, 'https://dev.abdm.gov.in/api/hiecm/v3/token/generate-token');
        assert.equal(kycCalls[0].headers['X-HIP-ID'], 'IN0810041464');
        assert.equal(kycCalls[0].headers['X-CM-ID'], 'sbx');
        assert.equal(kycCalls[0].data.abhaNumber, '91273147036704');
        assert.equal(kycCalls[0].data.abhaAddress, 'manish.kyc@sbx');
        assert.equal(kycCalls[0].data.name, 'Manish Kumar');
        assert.equal(kycCalls[0].data.gender, 'M');
        assert.strictEqual(kycCalls[0].data.yearOfBirth, 1991);

        // Callback /on-generate-token failure vs success
        const failCb = await kycLinking.handleOnGenerateToken({
            hospitalId: hospA,
            hipId: 'IN0810041464',
            payload: { response: { requestId: okOut.body.requestId }, error: { code: '1051', message: 'Demographic mismatch' } },
        });
        assert.equal(failCb.status, 'FAILED');

        const okOut2 = { statusCode: 200, body: null };
        await ctrl.generateLinkToken({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(patKycId) },
            query: {},
            body: { patientModel: 'User', forceRefresh: true },
        }, { status(c) { okOut2.statusCode = c; return this; }, json(p) { okOut2.body = p; return okOut2; } });
        const okCb = await kycLinking.handleOnGenerateToken({
            hospitalId: hospA,
            hipId: 'IN0810041464',
            payload: { response: { requestId: okOut2.body.requestId }, linkToken: 'real-live-link-tok-999', abhaAddress: 'manish.kyc@sbx' },
        });
        assert.equal(okCb.status, 'READY');

        // linkCareContexts ALSO strips hyphens from abhaNumber before sending
        const { careContext: ccReal } = await kycLinking.createOrUpsertCareContext({
            hospitalId: hospA,
            patientId: patKycId,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'real-appt-hyp-1',
            display: 'OPD Visit',
        });
        const linkRes = await ctrl.linkPatientCareContexts({
            effectiveHospitalId: String(hospA),
            params: { patientId: String(patKycId) },
            query: {},
            body: { patientModel: 'User', careContextRefs: [ccReal.referenceNumber] },
        }, { status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } });
        assert.equal(linkRes.statusCode, 202);
        assert.equal(linkRes.body.deliveryMode, 'LIVE_GATEWAY');
        assert.equal(kycCalls[kycCalls.length - 1].data.abhaNumber, '91273147036704');

        // Also check abdmClient.generateLinkToken normalizes hyphenated abhaNumber
        const origCall = abdmClient.call;
        const clientCaptured = [];
        try {
            abdmClient.call = async (method, url, opts) => {
                clientCaptured.push({ method, url, opts });
                return { requestId: 'req-client-1', status: 202 };
            };
            await abdmClient.generateLinkToken({
                hipId: 'IN0810041464',
                abhaNumber: '91-2731-4703-6704',
                abhaAddress: 'manish.kyc@sbx',
                name: 'Manish Kumar',
                gender: 'm',
                yearOfBirth: '1991',
            });
            assert.equal(clientCaptured[0].opts.body.abhaNumber, '91273147036704');
            assert.strictEqual(clientCaptured[0].opts.body.yearOfBirth, 1991);
            assert.equal(clientCaptured[0].opts.body.gender, 'M');
        } finally {
            abdmClient.call = origCall;
        }

        // Mock frontend toast state never reports green 'READY'
        const panelSrc = fs.readFileSync(path.join(__dirname, '../../../client/src/components/abdm/hip/HipCareContextPanel.jsx'), 'utf8');
        assert.match(panelSrc, /status:\s*'MOCKED',\s*\r?\n\s*mocked:\s*true,\s*\r?\n\s*isUsable:\s*false/);
    });

    it('Fix 24: Problem B — SMS callback /api/v3/patients/sms/on-notify accepts verified JWT without X-CM-ID while rejecting wrong X-CM-ID & unauthenticated calls', async () => {
        const express = require('express');
        const crypto = require('crypto');
        const axios = require('axios');
        const jose = await import('jose');
        const path = require('path');

        const abdmConfig = require('../../src/modules/abdm/abdm.config');
        const abdmCallbacks = require('../../src/modules/abdm/abdm.callbacks');
        const AbdmInbox = require('../../src/models/abdmInbox.model');

        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        const { publicKey: attackerPub, privateKey: attackerPriv } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        void attackerPub;

        const savedCfg = {
            clientId: abdmConfig.clientId,
            clientSecret: abdmConfig.clientSecret,
            xCmId: abdmConfig.xCmId,
            jwksUrl: abdmConfig.jwksUrl,
            callbackPublicKey: abdmConfig.callbackPublicKey,
            allowUnsignedCallbacks: abdmConfig.allowUnsignedCallbacks,
            env: abdmConfig.env,
        };
        const origInboxCreate = AbdmInbox.create;
        const inboxProc = require('../../src/modules/abdm/abdm.inbox.processor');
        const origProcessInbox = inboxProc.processInbox;

        let srv;
        try {
            abdmConfig.clientId = 'SBXID_087160';
            abdmConfig.clientSecret = 'sbx_secret';
            abdmConfig.xCmId = 'sbx';
            abdmConfig.jwksUrl = '';
            abdmConfig.callbackPublicKey = publicKey;
            abdmConfig.allowUnsignedCallbacks = false;
            abdmConfig.env = 'sandbox';

            const seen = new Set();
            AbdmInbox.create = async (doc) => {
                const k = `${doc.requestId}:${doc.path}`;
                if (seen.has(k)) { const e = new Error('dup'); e.code = 11000; throw e; }
                seen.add(k);
                return { _id: oid(), ...doc };
            };
            inboxProc.processInbox = async () => {};

            const app = express();
            app.use(express.json());
            app.post(abdmCallbacks.ABDM_CALLBACK_PATH, abdmCallbacks.verifyAbdmCallback, abdmCallbacks.abdmCallbackHandler);
            srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
            const base = `http://127.0.0.1:${srv.address().port}`;
            const nowIso = new Date().toISOString();

            const privKeyObj = await jose.importPKCS8(privateKey, 'RS256');
            const attackerPrivObj = await jose.importPKCS8(attackerPriv, 'RS256');
            const validJwt = await new jose.SignJWT({ sub: 'abdm-gw' }).setProtectedHeader({ alg: 'RS256' }).setExpirationTime('5m').sign(privKeyObj);
            const badJwt = await new jose.SignJWT({ sub: 'evil' }).setProtectedHeader({ alg: 'RS256' }).setExpirationTime('5m').sign(attackerPrivObj);

            // 1. /api/v3/patients/sms/on-notify WITHOUT X-CM-ID + WITH valid Gateway JWT & X-HIP-ID -> 202 Accepted
            const smsNoCmValidJwt = await axios.post(`${base}/api/v3/patients/sms/on-notify`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: '11111111-1111-4111-8111-111111111111' },
            }, {
                headers: {
                    'REQUEST-ID': '33333333-3333-4333-8333-333333333331',
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(smsNoCmValidJwt.status, 202);
            assert.equal(smsNoCmValidJwt.data.status, 'ACK');

            // 2. /api/v3/patients/sms/on-notify WITH case-insensitive x-cm-id: SBX -> 202 Accepted
            const smsWithCm = await axios.post(`${base}/api/v3/patients/sms/on-notify`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: '11111111-1111-4111-8111-111111111112' },
            }, {
                headers: {
                    'x-cm-id': 'SBX',
                    'REQUEST-ID': '33333333-3333-4333-8333-333333333332',
                    TIMESTAMP: nowIso,
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(smsWithCm.status, 202);

            // 3. /api/v3/patients/sms/on-notify WITHOUT X-CM-ID + WITHOUT Bearer token -> REJECTED 401
            const smsNoJwt = await axios.post(`${base}/api/v3/patients/sms/on-notify`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: '11111111-1111-4111-8111-111111111113' },
            }, {
                headers: { 'REQUEST-ID': '33333333-3333-4333-8333-333333333333', TIMESTAMP: nowIso, 'X-HIP-ID': 'IN0810041464' },
                validateStatus: () => true,
            });
            assert.equal(smsNoJwt.status, 401);

            // 4. /api/v3/patients/sms/on-notify WITH invalid JWT signature -> REJECTED 401
            const smsBadJwt = await axios.post(`${base}/api/v3/patients/sms/on-notify`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: '11111111-1111-4111-8111-111111111114' },
            }, {
                headers: {
                    'REQUEST-ID': '33333333-3333-4333-8333-333333333334',
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${badJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(smsBadJwt.status, 401);

            // 5. Wrong X-CM-ID on sms/on-notify STILL rejected 401
            const smsWrongCm = await axios.post(`${base}/api/v3/patients/sms/on-notify`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: '11111111-1111-4111-8111-111111111115' },
            }, {
                headers: {
                    'X-CM-ID': 'abdm',
                    'REQUEST-ID': '33333333-3333-4333-8333-333333333335',
                    TIMESTAMP: nowIso,
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(smsWrongCm.status, 401);

            // 6. Missing X-CM-ID on non-exempt route (/v3/consent/hip/notify) STILL rejected 401 even with valid JWT
            const consentNoCm = await axios.post(`${base}/v3/consent/hip/notify`, {
                notification: {},
            }, {
                headers: {
                    'REQUEST-ID': '33333333-3333-4333-8333-333333333336',
                    TIMESTAMP: nowIso,
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(consentNoCm.status, 401);

            // 7. handleOnSmsNotify treats empty error: {} + acknowledgement.status: 'SUCCESS' as ACKNOWLEDGED
            const localSmsModels = {
                HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
                HipCareContext: createInMemoryMongooseModel(HipCareContext),
                HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
            };
            const reqSmsId = '44444444-4444-4444-8444-444444444444';
            await localSmsModels.HipSmsNotification.create({
                hospitalId: hospA,
                hipId: 'HFR-APOLLO-01',
                patientId: userA,
                patientModel: 'User',
                phoneNoMasked: '******3210',
                requestId: reqSmsId,
                status: 'REQUESTED',
            });
            const smsLinking = createHipLinkingService({ models: localSmsModels, gateway, patientResolver });
            const cbAck = await smsLinking.handleOnSmsNotify({
                hospitalId: hospA,
                payload: { response: { requestId: reqSmsId }, acknowledgement: { status: 'SUCCESS' }, error: {} },
            });
            assert.equal(cbAck.result, 'ACKNOWLEDGED');
            void path;
        } finally {
            if (srv) await new Promise((r) => srv.close(r));
            AbdmInbox.create = origInboxCreate;
            inboxProc.processInbox = origProcessInbox;
            abdmConfig.clientId = savedCfg.clientId;
            abdmConfig.clientSecret = savedCfg.clientSecret;
            abdmConfig.xCmId = savedCfg.xCmId;
            abdmConfig.jwksUrl = savedCfg.jwksUrl;
            abdmConfig.callbackPublicKey = savedCfg.callbackPublicKey;
            abdmConfig.allowUnsignedCallbacks = savedCfg.allowUnsignedCallbacks;
            abdmConfig.env = savedCfg.env;
        }
    });

    it('Fix 25: ABDM-1092 & HipLinkToken concurrency/state-machine protections cover all 15 scenarios cleanly', async () => {
        const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
        const { createHipAutoHookService } = require('../../src/modules/abdmHip/hipAutoHook.service');
        const { sanitizeOutboundLogBody } = require('../../src/modules/abdmHip/hipGateway.adapter');

        const makeRes = () => {
            const out = { statusCode: 200, body: null };
            return {
                out,
                res: {
                    status(c) { out.statusCode = c; return this; },
                    json(p) { out.body = p; return out; },
                },
            };
        };

        const hospB = oid();
        const userB = oid();
        const userDupAbha = oid();

        const testResolver = createPatientResolver({
            models: {
                Hospital: createStaticModel([
                    { _id: hospA, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810041464' } },
                    { _id: hospB, name: 'Sunrise Clinic', isActive: true, abdm: { enabled: true, hipId: 'IN0899990001' } },
                ]),
                User: createStaticModel([
                    {
                        _id: userA,
                        hospitalId: hospA,
                        name: 'Manish Kumar',
                        gender: 'male',
                        dob: '1991-05-12',
                        phone: '9876543210',
                        isActive: true,
                        abdm: {
                            isVerified: true,
                            abhaNumber: '91-2731-4703-6704',
                            abhaAddress: '91273147036704@sbx',
                            abhaName: 'Manish Kumar',
                            abhaGender: 'M',
                            abhaYearOfBirth: 1991,
                        },
                    },
                    {
                        _id: userDupAbha,
                        hospitalId: hospA,
                        name: 'Manish Twin',
                        gender: 'male',
                        dob: '1991-05-12',
                        isActive: true,
                        abdm: {
                            isVerified: true,
                            abhaNumber: '91-2731-4703-6704',
                            abhaAddress: '91273147036704@sbx',
                            abhaName: 'Manish Twin',
                            abhaGender: 'M',
                            abhaYearOfBirth: 1991,
                        },
                    },
                    {
                        _id: userB,
                        hospitalId: hospB,
                        name: 'Other Tenant Patient',
                        gender: 'F',
                        dob: '1994-03-10',
                        isActive: true,
                        abdm: {
                            isVerified: true,
                            abhaNumber: '99-1111-2222-3333',
                            abhaAddress: 'tenantb@sbx',
                            abhaName: 'Other Tenant Patient',
                            abhaGender: 'F',
                            abhaYearOfBirth: 1994,
                        },
                    },
                ]),
                ClinicPatient: createStaticModel([]),
            },
        });

        const testModels = {
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };

        const gwCalls = [];
        let gwBehavior = 'ACCEPT_202';
        let slowDelayMs = 0;

        const testGw = new HipGatewayAdapter({
            config: { env: 'sandbox', gatewayBase: 'https://dev.abdm.gov.in/api/hiecm', xCmId: 'sbx', timeoutMs: 5000, clientId: 'sbx-cid', clientSecret: 'sbx-secret', isConfigured: () => true },
            tokenProvider: async () => 'super-secret-gateway-jwt',
            httpClient: async (reqCfg) => {
                gwCalls.push(reqCfg);
                if (slowDelayMs > 0) {
                    await new Promise((r) => setTimeout(r, slowDelayMs));
                }
                if (gwBehavior === 'TIMEOUT') {
                    const err = new Error('timeout of 5000ms exceeded');
                    err.code = 'ECONNABORTED';
                    err.config = { method: 'post', url: reqCfg.url };
                    throw err;
                }
                if (gwBehavior === 'GATEWAY_504') {
                    const err = new Error('Request failed with status code 504');
                    err.status = 504;
                    err.config = { method: 'post', url: reqCfg.url };
                    err.response = { status: 504, data: { message: 'Gateway Timeout' } };
                    throw err;
                }
                if (gwBehavior === 'ABDM_1092') {
                    const err = new Error('Request failed with status code 400');
                    err.status = 400;
                    err.config = { method: 'post', url: reqCfg.url };
                    err.response = {
                        status: 400,
                        data: { error: { code: 'ABDM-1092', message: 'Duplicate Link token request' } },
                    };
                    throw err;
                }
                return { status: 202, data: { status: 'ACCEPTED' } };
            },
        });

        const svc = createHipLinkingService({
            models: testModels,
            gateway: testGw,
            patientResolver: testResolver,
            config: { env: 'sandbox', xCmId: 'sbx', clientId: 'sbx-cid', clientSecret: 'sbx-secret', isConfigured: () => true, linkTokenPendingTtlMs: 60000 },
        });
        const ctrl = createAbdmHipController({ linkingService: svc, patientResolver: testResolver, models: testModels });

        const infoLogs = [];
        const errLogs = [];
        const origLog = console.log;
        const origErr = console.error;
        console.log = (...args) => infoLogs.push(args);
        console.error = (...args) => errLogs.push(args);

        try {
            // 1, 2, 4, 14. Concurrent double-click while slow HTTP in flight triggers only ONE outbound Gateway call with compliant headers & redacted PII logs
            slowDelayMs = 40;
            gwCalls.length = 0;
            const c1 = makeRes();
            const c2 = makeRes();
            await Promise.all([
                ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, c1.res),
                ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, c2.res),
            ]);
            slowDelayMs = 0;

            const outcomes = [c1.out, c2.out];
            const accepted = outcomes.filter((o) => o.statusCode === 202);
            const conflicted = outcomes.filter((o) => o.statusCode === 409);
            assert.equal(accepted.length, 1);
            assert.equal(conflicted.length, 1);
            assert.equal(conflicted[0].body.code, 'LINK_TOKEN_PENDING');
            assert.equal(gwCalls.length, 1, 'Simultaneous duplicate clicks must dispatch only 1 Gateway request');

            // Verify exact HIE-CM v3 payload & headers and zero PII/secret leakage in logs
            const sentCall = gwCalls[0];
            assert.equal(sentCall.url, 'https://dev.abdm.gov.in/api/hiecm/v3/token/generate-token');
            assert.equal(sentCall.headers['X-HIP-ID'], 'IN0810041464');
            assert.equal(sentCall.headers['X-CM-ID'], 'sbx');
            assert.ok(/^[0-9a-f-]{36}$/i.test(sentCall.headers['REQUEST-ID']));
            assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(sentCall.headers.TIMESTAMP));
            assert.equal(sentCall.headers.Authorization, 'Bearer super-secret-gateway-jwt');
            assert.deepEqual(sentCall.data, {
                abhaNumber: '91273147036704',
                abhaAddress: '91273147036704@sbx',
                name: 'Manish Kumar',
                gender: 'M',
                yearOfBirth: 1991,
            });
            const combinedLogs = JSON.stringify([...infoLogs, ...errLogs]);
            assert.equal(combinedLogs.includes('91273147036704'), false, 'Logs must not expose plaintext ABHA number or ABHA address local part');
            assert.equal(combinedLogs.includes('Manish Kumar'), false, 'Logs must not expose plaintext patient name');
            assert.equal(combinedLogs.includes('super-secret-gateway-jwt'), false);
            assert.equal(combinedLogs.includes('sbx-secret'), false);
            assert.equal(sanitizeOutboundLogBody('/v3/token/generate-token', sentCall.data).abhaNumber, '**********6704');

            const reqId1 = accepted[0].body.requestId;
            assert.equal(accepted[0].body.status, 'PENDING');

            // 3 & 5. Second sequential request & forceRefresh=true while PENDING both return 409 LINK_TOKEN_PENDING without hitting Gateway
            const seqRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, seqRes.res);
            assert.equal(seqRes.out.statusCode, 409);
            assert.equal(seqRes.out.body.code, 'LINK_TOKEN_PENDING');
            assert.equal(seqRes.out.body.existingRequestId, reqId1);

            const forceRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User', forceRefresh: true } }, forceRes.res);
            assert.equal(forceRes.out.statusCode, 409);
            assert.equal(forceRes.out.body.code, 'LINK_TOKEN_PENDING');
            assert.equal(gwCalls.length, 1);

            // AutoHook also respects PENDING and does not trigger duplicate request or throw
            const autoHook = createHipAutoHookService({
                linkingService: svc,
                patientResolver: testResolver,
                models: testModels,
                config: { linkTokenPendingTtlMs: 60000 },
            });
            await testModels.HipCareContext.create({
                hospitalId: hospA,
                hipId: 'IN0810041464',
                patientId: userA,
                patientModel: 'User',
                patientReference: 'MRN-1',
                referenceNumber: 'CC-OPD-auto-pend',
                display: 'OPD Pending Guard',
                hiType: 'OPConsultation',
                sourceDb: 'master',
                sourceModel: 'Appointment',
                sourceRecordId: 'auto-pend',
                recordDate: new Date(),
            });
            const autoOut = await autoHook.onOpdConsultationCompleted({
                hospitalId: hospA,
                appointmentId: 'auto-pend',
                patientId: userA,
                autoGenerateToken: true,
            });
            assert.equal(autoOut.tokenPending, true);
            assert.equal(autoOut.reason, 'LINK_TOKEN_ALREADY_PENDING');
            assert.equal(gwCalls.length, 1);

            // Same-ABHA duplicate patient record in same hospital is also blocked while ABHA has PENDING request
            const dupPatRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userDupAbha) }, query: {}, body: { patientModel: 'User' } }, dupPatRes.res);
            assert.equal(dupPatRes.out.statusCode, 409);
            assert.equal(gwCalls.length, 1);

            // 15 (tenant isolation). Hospital B patient generates independently without interference from Hospital A's PENDING
            const resB = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospB), params: { patientId: String(userB) }, query: {}, body: { patientModel: 'User' } }, resB.res);
            assert.equal(resB.out.statusCode, 202);
            assert.equal(gwCalls.length, 2);

            // 6. FAILED -> PENDING -> READY controlled retry works cleanly
            const cbFail = await svc.handleOnGenerateToken({
                hospitalId: hospA,
                payload: { response: { requestId: reqId1 }, error: { code: 'ABDM-9999', message: 'Transient issue' } },
            });
            assert.equal(cbFail.status, 'FAILED');

            const retryRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, retryRes.res);
            assert.equal(retryRes.out.statusCode, 202);
            const reqId2 = retryRes.out.body.requestId;
            assert.notEqual(reqId2, reqId1);
            assert.equal(gwCalls.length, 3);

            const cbReady = await svc.handleOnGenerateToken({
                hospitalId: hospA,
                hipId: 'IN0810041464',
                payload: { response: { requestId: reqId2 }, abhaAddress: '91273147036704@sbx', linkToken: 'live-ready-tok-1' },
            });
            assert.equal(cbReady.status, 'READY');

            // 7. Valid READY token reuse returns 200 reused:true with 0 Gateway calls
            const reuseRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, reuseRes.res);
            assert.equal(reuseRes.out.statusCode, 200);
            assert.equal(reuseRes.out.body.reused, true);
            assert.equal(gwCalls.length, 3);

            // 13. Out-of-order/stale ERROR callback never overwrites newer valid READY token
            const staleErrCb = await svc.handleOnGenerateToken({
                hospitalId: hospA,
                payload: { response: { requestId: reqId1 }, error: { code: 'ABDM-1056', message: 'Stale error' } },
            });
            assert.equal(staleErrCb.ignored, true);
            const tokStillReady = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA });
            assert.equal(tokStillReady.status, 'READY');
            assert.equal(tokStillReady.decryptLinkToken(), 'live-ready-tok-1');

            // 10a. Simulated ABDM-1092 during forceRefresh on valid READY token returns 409 without corrupting READY token
            gwBehavior = 'ABDM_1092';
            const dupReadyRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User', forceRefresh: true } }, dupReadyRes.res);
            assert.equal(dupReadyRes.out.statusCode, 409);
            assert.equal(dupReadyRes.out.body.code, 'ABDM-1092');
            assert.equal(dupReadyRes.out.body.abdmCode, 'ABDM-1092');
            assert.equal(dupReadyRes.out.body.responseStatus, 'CONFLICT');
            const tokAfter1092 = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA });
            assert.equal(tokAfter1092.status, 'READY');
            assert.equal(tokAfter1092.requestId, reqId2);
            assert.equal(tokAfter1092.decryptLinkToken(), 'live-ready-tok-1');

            // 8 & 9. Expired READY token reports EXPIRED via status endpoint & regenerates EXPIRED -> PENDING -> READY cleanly
            tokAfter1092.expiresAt = new Date(Date.now() - 60 * 1000);
            await tokAfter1092.save();

            const expStatus = makeRes();
            await ctrl.getLinkTokenStatus({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: { patientModel: 'User' } }, expStatus.res);
            assert.equal(expStatus.out.statusCode, 200);
            assert.equal(expStatus.out.body.data.status, 'EXPIRED');
            assert.equal(expStatus.out.body.data.isUsable, false);

            gwBehavior = 'ACCEPT_202';
            const regenRes = makeRes();
            await ctrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(userA) }, query: {}, body: { patientModel: 'User' } }, regenRes.res);
            assert.equal(regenRes.out.statusCode, 202);
            const reqId3 = regenRes.out.body.requestId;
            await svc.handleOnGenerateToken({
                hospitalId: hospA,
                hipId: 'IN0810041464',
                payload: { response: { requestId: reqId3 }, linkToken: 'live-ready-tok-2' },
            });
            const tokAfterRegen = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: userA });
            assert.equal(tokAfterRegen.status, 'READY');
            assert.equal(tokAfterRegen.decryptLinkToken(), 'live-ready-tok-2');

            // 11 & 12. Gateway timeout keeps PENDING (ambiguousTimeout=true), blocks immediate retry, does NOT auto-retry, and delayed callback reconciles via pendingRequestIds
            const patTimeoutId = oid();
            const timeoutResolver = createPatientResolver({
                models: {
                    Hospital: createStaticModel([{ _id: hospA, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810041464' } }]),
                    User: createStaticModel([{
                        _id: patTimeoutId,
                        hospitalId: hospA,
                        name: 'Timeout Test Patient',
                        gender: 'M',
                        dob: '1990-01-01',
                        isActive: true,
                        abdm: { isVerified: true, abhaNumber: '91-0000-1111-2222', abhaAddress: 'timeout.patient@sbx', abhaName: 'Timeout Test Patient', abhaGender: 'M', abhaYearOfBirth: 1990 },
                    }]),
                    ClinicPatient: createStaticModel([]),
                },
            });
            const timeoutSvc = createHipLinkingService({
                models: testModels,
                gateway: testGw,
                patientResolver: timeoutResolver,
                config: { env: 'sandbox', xCmId: 'sbx', clientId: 'sbx-cid', clientSecret: 'sbx-secret', isConfigured: () => true, linkTokenPendingTtlMs: 60000 },
            });
            const timeoutCtrl = createAbdmHipController({ linkingService: timeoutSvc, patientResolver: timeoutResolver, models: testModels });

            gwCalls.length = 0;
            gwBehavior = 'TIMEOUT';
            const toRes = makeRes();
            await timeoutCtrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(patTimeoutId) }, query: {}, body: { patientModel: 'User' } }, toRes.res);
            assert.equal(toRes.out.statusCode, 504);
            assert.equal(gwCalls.length, 1, 'Gateway timeout must NOT trigger automatic blind retry');

            const tokTimedOut = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: patTimeoutId });
            assert.equal(tokTimedOut.status, 'PENDING');
            assert.equal(tokTimedOut.ambiguousTimeout, true);
            const toReqId1 = tokTimedOut.requestId;

            const toStatus = makeRes();
            await timeoutCtrl.getLinkTokenStatus({ effectiveHospitalId: String(hospA), params: { patientId: String(patTimeoutId) }, query: { patientModel: 'User' } }, toStatus.res);
            assert.equal(toStatus.out.body.data.status, 'PENDING');
            assert.equal(toStatus.out.body.data.ambiguousTimeout, true);

            const blockedRetry = makeRes();
            await timeoutCtrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(patTimeoutId) }, query: {}, body: { patientModel: 'User', forceRefresh: true } }, blockedRetry.res);
            assert.equal(blockedRetry.out.statusCode, 409);
            assert.equal(blockedRetry.out.body.code, 'LINK_TOKEN_PENDING');
            assert.equal(blockedRetry.out.body.conflictReason, 'LINK_TOKEN_AMBIGUOUS_TIMEOUT');
            assert.equal(gwCalls.length, 1);

            // Simulate pending window elapsed -> new attempt accepted -> ABDM-1092 on new attempt preserves prior pending state -> delayed callback for first requestId succeeds via pendingRequestIds!
            tokTimedOut.activeRequestStartedAt = new Date(Date.now() - 120000);
            await tokTimedOut.save();
            gwBehavior = 'ABDM_1092';
            const dupPendingRes = makeRes();
            await timeoutCtrl.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(patTimeoutId) }, query: {}, body: { patientModel: 'User' } }, dupPendingRes.res);
            assert.equal(dupPendingRes.out.statusCode, 409);
            assert.equal(dupPendingRes.out.body.code, 'ABDM-1092');
            const tokPreservedPending = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: patTimeoutId });
            assert.equal(tokPreservedPending.status, 'PENDING');
            assert.equal(tokPreservedPending.requestId, toReqId1);

            // Delayed /on-generate-token arrives for original timed-out requestId -> reconciles to READY!
            const delayedCb = await timeoutSvc.handleOnGenerateToken({
                hospitalId: hospA,
                hipId: 'IN0810041464',
                payload: { response: { requestId: toReqId1 }, linkToken: 'delayed-recovered-token' },
            });
            assert.equal(delayedCb.handled, true);
            assert.equal(delayedCb.status, 'READY');
            const tokRecovered = await testModels.HipLinkToken.findOne({ hospitalId: hospA, patientId: patTimeoutId });
            assert.equal(tokRecovered.status, 'READY');
            assert.equal(tokRecovered.ambiguousTimeout, false);
            assert.equal(tokRecovered.decryptLinkToken(), 'delayed-recovered-token');

            // 15. Explicit mock mode check: never presents mock token as live Gateway success
            const origNodeEnv = process.env.NODE_ENV;
            const origMockFlag = process.env.ABDM_MOCK_LINK_TOKEN;
            try {
                process.env.NODE_ENV = 'development';
                process.env.ABDM_MOCK_LINK_TOKEN = 'true';
                const mockSvc = createHipLinkingService({
                    models: testModels,
                    gateway: testGw,
                    patientResolver: testResolver,
                    config: { env: 'sandbox', xCmId: 'sbx', isConfigured: () => false },
                });
                const mockCtrl = createAbdmHipController({ linkingService: mockSvc, patientResolver: testResolver, models: testModels });
                const patMockId = oid();
                const mockResolver2 = createPatientResolver({
                    models: {
                        Hospital: createStaticModel([{ _id: hospA, name: 'Pacific Hospital', isActive: true, abdm: { enabled: true, hipId: 'IN0810041464' } }]),
                        User: createStaticModel([{
                            _id: patMockId,
                            hospitalId: hospA,
                            name: 'Mock Check Patient',
                            gender: 'F',
                            dob: '1992-01-01',
                            isActive: true,
                            abdm: { isVerified: true, abhaNumber: '91-9999-8888-7777', abhaAddress: 'mock.check@sbx', abhaName: 'Mock Check Patient', abhaGender: 'F', abhaYearOfBirth: 1992 },
                        }]),
                        ClinicPatient: createStaticModel([]),
                    },
                });
                const mockCtrl2 = createAbdmHipController({
                    linkingService: createHipLinkingService({
                        models: testModels,
                        gateway: testGw,
                        patientResolver: mockResolver2,
                        config: { env: 'sandbox', xCmId: 'sbx', isConfigured: () => false },
                    }),
                    patientResolver: mockResolver2,
                    models: testModels,
                });
                const mockOut = makeRes();
                await mockCtrl2.generateLinkToken({ effectiveHospitalId: String(hospA), params: { patientId: String(patMockId) }, query: {}, body: { patientModel: 'User' } }, mockOut.res);
                assert.equal(mockOut.out.statusCode, 200);
                assert.equal(mockOut.out.body.deliveryMode, 'LOCAL_MOCK');
                assert.equal(mockOut.out.body.responseStatus, 'MOCK_ACCEPTED');
                assert.equal(mockOut.out.body.mocked, true);
                void mockCtrl;
            } finally {
                if (origNodeEnv === undefined) delete process.env.NODE_ENV;
                else process.env.NODE_ENV = origNodeEnv;
                if (origMockFlag === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
                else process.env.ABDM_MOCK_LINK_TOKEN = origMockFlag;
            }
        } finally {
            console.log = origLog;
            console.error = origErr;
        }
    });
});
