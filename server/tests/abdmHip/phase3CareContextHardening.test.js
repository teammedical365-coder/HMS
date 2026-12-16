'use strict';
process.env.ABDM_MOCK_MODE = 'false';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');

const { HipLinkToken, HipCareContext, HipSmsNotification } = require('../../src/models/abdmHip');
const { createHipLinkingService, computeCareContextStatusMeta } = require('../../src/modules/abdmHip/hipLinking.service');
const { createAbdmHipController } = require('../../src/modules/abdmHip/abdmHip.controller');
const hipConstants = require('../../src/modules/abdmHip/hipConstants');
const { sanitizeOutboundLogBody } = require('../../src/modules/abdmHip/hipGateway.adapter');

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

function buildHarness({
    gatewayBehavior = null,
    configOverrides = {},
} = {}) {
    const hospA = oid();
    const hospB = oid();
    const userA = oid();
    const userB = oid();

    const hospitals = {
        [String(hospA)]: {
            _id: hospA,
            name: 'Pacific Hospital',
            clinicType: 'hospital',
            isActive: true,
            abdm: { enabled: true, hipId: 'IN0810041464' },
        },
        [String(hospB)]: {
            _id: hospB,
            name: 'Sunrise Clinic',
            clinicType: 'clinic',
            isActive: true,
            abdm: { enabled: true, hipId: 'IN0899999999' },
        },
    };

    const patients = {
        [String(userA)]: {
            patientId: userA,
            patientModel: 'User',
            hospitalId: hospA,
            name: 'Manish Kumar',
            gender: 'M',
            yearOfBirth: 1998,
            phone: '+919876543210',
            patientReference: 'MRN-MANISH-01',
            abhaVerified: true,
            abhaNumber: '91123456789012',
            abhaAddress: 'manish.kumar@sbx',
        },
        [String(userB)]: {
            patientId: userB,
            patientModel: 'User',
            hospitalId: hospB,
            name: 'Riya Verma',
            gender: 'F',
            yearOfBirth: 1995,
            phone: '+919876543211',
            patientReference: 'MRN-RIYA-02',
            abhaVerified: true,
            abhaNumber: '91223456789012',
            abhaAddress: 'riya.verma@sbx',
        },
    };

    const models = {
        HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
        HipCareContext: createInMemoryMongooseModel(HipCareContext),
        HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
    };

    const patientResolver = {
        async resolveActiveHospitalById(hospitalId) {
            return hospitals[String(hospitalId)] || null;
        },
        async resolvePatientById({ hospitalId, patientId }) {
            const p = patients[String(patientId)];
            if (!p || String(p.hospitalId) !== String(hospitalId)) return null;
            return p;
        },
    };

    const gatewayCalls = [];
    let svcRef = null;
    const gateway = {
        async linkCareContext({ hipId, linkToken, body, requestId }) {
            gatewayCalls.push({ op: 'linkCareContext', hipId, linkToken, body, requestId });
            if (gatewayBehavior && gatewayBehavior.onLinkCareContext) {
                return gatewayBehavior.onLinkCareContext({ hipId, linkToken, body, requestId, linkingService: svcRef });
            }
            return { accepted: true, requestId };
        },
        async notifyContextUpdated({ hipId, body, requestId }) {
            gatewayCalls.push({ op: 'notifyContextUpdated', hipId, body, requestId });
            if (gatewayBehavior && gatewayBehavior.onNotifyContextUpdated) {
                return gatewayBehavior.onNotifyContextUpdated({ hipId, body, requestId, linkingService: svcRef });
            }
            return { accepted: true, requestId };
        },
    };

    const config = {
        env: 'sandbox',
        clientId: 'SBXID_TEST_01',
        clientSecret: 'test_secret',
        xCmId: 'sbx',
        mockMode: false,
        careContextPendingTtlMs: 200,
        careContextRetryBaseMs: 50,
        careContextMaxRetries: 3,
        ...configOverrides,
    };

    svcRef = createHipLinkingService({
        models,
        gateway,
        patientResolver,
        config,
    });

    const controller = createAbdmHipController({
        linkingService: svcRef,
        models,
        patientResolver,
    });

    async function seedReadyToken({ hospitalId = hospA, patientId = userA, abhaAddress = 'manish.kumar@sbx' } = {}) {
        const plainToken = `live-token-${uuidv4()}`;
        const tokenHash = crypto.createHash('sha256').update(plainToken, 'utf8').digest('hex');
        const tok = await models.HipLinkToken.create({
            hospitalId,
            hipId: hospitals[String(hospitalId)].abdm.hipId,
            patientId,
            patientModel: 'User',
            abhaAddress,
            requestId: uuidv4(),
            tokenHash,
            tokenEncrypted: 'enc-mock-v2',
            encryptionVersion: 'v2',
            status: 'READY',
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });
        tok.isUsable = () => true;
        tok.decryptLinkToken = () => plainToken;
        return tok;
    }

    return {
        hospA,
        hospB,
        userA,
        userB,
        models,
        gatewayCalls,
        linkingService: svcRef,
        controller,
        seedReadyToken,
    };
}

function makeMockRes() {
    const out = {
        statusCode: 200,
        headers: {},
        body: null,
        set(obj) {
            for (const [k, v] of Object.entries(obj || {})) {
                out.headers[String(k).toLowerCase()] = v;
            }
            return out;
        },
        setHeader(k, v) {
            out.headers[String(k).toLowerCase()] = v;
            return out;
        },
        status(code) {
            out.statusCode = code;
            return out;
        },
        json(payload) {
            out.body = payload;
            return out;
        },
    };
    return out;
}

describe('ABDM M2 Phase 3 — Care Context Linking, Notification & Callback Hardening', () => {
    it('1. Callback-before-DB-return race: early /on_carecontext correlates & persists LINKED without being overwritten', async () => {
        let earlyCallbackResult = null;
        const env = buildHarness({
            gatewayBehavior: {
                async onLinkCareContext({ requestId, linkingService }) {
                    // Simulate ABDM Gateway sending /on_carecontext BEFORE linkCareContext() HTTP call resolves
                    earlyCallbackResult = await linkingService.handleOnCareContextLinked({
                        hospitalId: env.hospA,
                        payload: {
                            response: { requestId },
                            acknowledgement: { status: 'SUCCESS' },
                        },
                    });
                    return { accepted: true, requestId };
                },
            },
        });
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-race-1',
            display: 'OPD Visit Race',
        });

        const linkRes = await env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        });

        assert.equal(earlyCallbackResult.handled, true);
        assert.equal(earlyCallbackResult.result, 'LINKED');
        assert.equal(earlyCallbackResult.matched, 1);
        assert.equal(linkRes.status, 'LINKED');

        const updated = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(updated.linkStatus, 'LINKED');
        assert.ok(updated.pendingRequestIds.includes(linkRes.requestId));
    });

    it('2. Callback-before-DB-return race for /links/context/on-notify preserves ACKNOWLEDGED status', async () => {
        let earlyNotifyCb = null;
        const env = buildHarness({
            gatewayBehavior: {
                async onNotifyContextUpdated({ requestId, linkingService }) {
                    earlyNotifyCb = await linkingService.handleOnContextNotify({
                        hospitalId: env.hospA,
                        payload: {
                            response: { requestId },
                            acknowledgement: { status: 'OK' },
                        },
                    });
                    return { accepted: true, requestId };
                },
            },
        });
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'Prescription',
            sourceModel: 'PharmacyOrder',
            sourceRecordId: 'rx-race-1',
            display: 'Prescription Race',
        });
        careContext.linkStatus = 'LINKED';
        await careContext.save();

        const res = await env.linkingService.notifyCareContextUpdated({
            hospitalId: env.hospA,
            careContextReference: careContext.referenceNumber,
        });
        assert.equal(res.accepted, true);
        assert.equal(earlyNotifyCb.result, 'ACKNOWLEDGED');

        const persisted = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(persisted.linkStatus, 'LINKED');
        assert.equal(persisted.metadata.lastContextNotify.status, 'ACKNOWLEDGED');
    });

    it('3. Duplicate callbacks (on_carecontext and on-notify) are idempotent and preserve original timestamps', async () => {
        const env = buildHarness();
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'DiagnosticReport',
            sourceModel: 'LabReport',
            sourceRecordId: 'lab-dup-1',
            display: 'Lab Duplicate CB',
        });

        const linkRes = await env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        });

        const firstLinkCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: env.hospA,
            payload: { response: { requestId: linkRes.requestId }, acknowledgement: { status: 'SUCCESS' } },
        });
        const docAfterFirst = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        const firstLinkedAt = docAfterFirst.linkedAt.toISOString();

        await new Promise((r) => setTimeout(r, 15));
        const dupLinkCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: env.hospA,
            payload: { response: { requestId: linkRes.requestId }, acknowledgement: { status: 'SUCCESS' } },
        });
        const docAfterDup = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(firstLinkCb.updated, 1);
        assert.equal(dupLinkCb.result, 'LINKED');
        assert.equal(dupLinkCb.updated, 0);
        assert.equal(docAfterDup.linkedAt.toISOString(), firstLinkedAt);

        const notifyRes = await env.linkingService.notifyCareContextUpdated({
            hospitalId: env.hospA,
            careContextReference: careContext.referenceNumber,
        });
        const firstAck = await env.linkingService.handleOnContextNotify({
            hospitalId: env.hospA,
            payload: { response: { requestId: notifyRes.requestId }, acknowledgement: { status: 'OK' } },
        });
        const dupAck = await env.linkingService.handleOnContextNotify({
            hospitalId: env.hospA,
            payload: { response: { requestId: notifyRes.requestId }, acknowledgement: { status: 'OK' } },
        });
        assert.equal(firstAck.result, 'ACKNOWLEDGED');
        assert.equal(dupAck.duplicate, true);
    });

    it('4. Duplicate active notify & duplicate pending link requests are rejected with HTTP 409', async () => {
        const env = buildHarness({
            configOverrides: { careContextPendingTtlMs: 5000 },
        });
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'WellnessRecord',
            sourceModel: 'WellnessEntry',
            sourceRecordId: 'wel-dup-1',
            display: 'Vitals Check',
        });

        await env.linkingService.linkCareContexts({ hospitalId: env.hospA, patientId: env.userA });
        await assert.rejects(
            () => env.linkingService.linkCareContexts({ hospitalId: env.hospA, patientId: env.userA }),
            (err) => err.status === 409 && err.code === 'CARE_CONTEXT_LINK_PENDING'
        );

        const doc = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        doc.linkStatus = 'LINKED';
        await doc.save();

        await env.linkingService.notifyCareContextUpdated({
            hospitalId: env.hospA,
            careContextReference: careContext.referenceNumber,
        });
        await assert.rejects(
            () => env.linkingService.notifyCareContextUpdated({
                hospitalId: env.hospA,
                careContextReference: careContext.referenceNumber,
            }),
            (err) => err.status === 409 && err.code === 'CARE_CONTEXT_NOTIFY_PENDING'
        );
        assert.equal(env.gatewayCalls.filter((c) => c.op === 'notifyContextUpdated').length, 1);
    });

    it('5. Gateway HTTP 400 and 500 on linkCareContexts persist sanitized FAILED state and retry metadata', async () => {
        let mode = '400';
        const env = buildHarness({
            configOverrides: { careContextRetryBaseMs: 0 },
            gatewayBehavior: {
                async onLinkCareContext() {
                    const err = new Error(mode === '400' ? 'Bad link payload' : 'Internal gateway error');
                    err.response = {
                        status: mode === '400' ? 400 : 500,
                        data: mode === '400'
                            ? { error: { code: 'ABDM-1002', message: 'Invalid care context payload' } }
                            : { error: { code: 'ABDM-9999', message: 'Dependent service unavailable' } },
                    };
                    throw err;
                },
            },
        });
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-fail-1',
            display: 'Failed OPD',
        });

        await assert.rejects(() => env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        }));
        let failedDoc = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(failedDoc.linkStatus, 'FAILED');
        assert.equal(failedDoc.error.code, 'ABDM-1002');
        assert.equal(failedDoc.retryCount, 1);
        assert.equal(failedDoc.pendingRequestIds.length, 1);

        mode = '500';
        await assert.rejects(() => env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        }));
        failedDoc = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(failedDoc.linkStatus, 'FAILED');
        assert.equal(failedDoc.error.code, 'ABDM-9999');
        assert.equal(failedDoc.retryCount, 2);
        assert.equal(failedDoc.pendingRequestIds.length, 2);
    });

    it('6. ABDM-9999 failure on notifyCareContextUpdated preserves existing LINKED status', async () => {
        const env = buildHarness({
            configOverrides: { careContextRetryBaseMs: 500 },
            gatewayBehavior: {
                async onNotifyContextUpdated() {
                    const err = new Error('Dependent service unavailable');
                    err.response = {
                        status: 400,
                        data: { error: { code: 'ABDM-9999', message: 'Dependent service unavailable' } },
                    };
                    throw err;
                },
            },
        });
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-notify-9999',
            display: 'Notify ABDM-9999',
        });
        careContext.linkStatus = 'LINKED';
        careContext.linkedAt = new Date();
        await careContext.save();

        await assert.rejects(() => env.linkingService.notifyCareContextUpdated({
            hospitalId: env.hospA,
            careContextReference: careContext.referenceNumber,
        }));

        const reloaded = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(reloaded.linkStatus, 'LINKED');
        assert.equal(reloaded.metadata.lastContextNotify.status, 'FAILED');
        assert.equal(reloaded.metadata.lastContextNotify.error.code, 'ABDM-9999');
        assert.ok(reloaded.metadata.lastContextNotify.nextRetryAt);
    });

    it('7. Stale LINK_REQUESTED becomes retryAvailable after TTL, appends pendingRequestIds, and reconciles delayed first callback', async () => {
        const env = buildHarness({
            configOverrides: { careContextPendingTtlMs: 40, careContextRetryBaseMs: 0 },
        });
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'Invoice',
            sourceModel: 'Billing',
            sourceRecordId: 'inv-stale-1',
            display: 'OPD Invoice Stale',
        });

        const firstTry = await env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        });
        const docMid = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        const freshMeta = computeCareContextStatusMeta(docMid, { pendingWindowMs: 40 });
        assert.equal(freshMeta.stalePending, false);
        assert.equal(freshMeta.retryAvailable, false);

        await new Promise((r) => setTimeout(r, 60));
        const staleMeta = computeCareContextStatusMeta(docMid, { pendingWindowMs: 40 });
        assert.equal(staleMeta.stalePending, true);
        assert.equal(staleMeta.retryAvailable, true);

        const retryRes = await env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        });
        assert.notEqual(retryRes.requestId, firstTry.requestId);

        const docRetried = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(docRetried.lastRequestId, retryRes.requestId);
        assert.ok(docRetried.pendingRequestIds.includes(firstTry.requestId));
        assert.ok(docRetried.pendingRequestIds.includes(retryRes.requestId));

        // Delayed callback arriving for FIRST requestId still transitions to LINKED
        const delayedCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: env.hospA,
            payload: { response: { requestId: firstTry.requestId }, acknowledgement: { status: 'SUCCESS' } },
        });
        assert.equal(delayedCb.result, 'LINKED');
        const finalDoc = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(finalDoc.linkStatus, 'LINKED');
    });

    it('8. Callback security: rejects wrong/missing X-CM-ID on protected routes & accepts verified JWT + correlation on exempt async routes', async () => {
        const jose = await import('jose');
        const abdmConfig = require('../../src/modules/abdm/abdm.config');
        const abdmCallbacks = require('../../src/modules/abdm/abdm.callbacks');
        const AbdmInbox = require('../../src/models/abdmInbox.model');
        const inboxProc = require('../../src/modules/abdm/abdm.inbox.processor');

        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });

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
        const origProcessInbox = inboxProc.processInbox;

        let srv;
        try {
            abdmConfig.clientId = 'SBXID_TEST_SEC';
            abdmConfig.clientSecret = 'test_secret';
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
            const validJwt = await new jose.SignJWT({ sub: 'abdm-gw' }).setProtectedHeader({ alg: 'RS256' }).setExpirationTime('5m').sign(privKeyObj);

            // A. Allowed async route /api/v3/link/on_carecontext omitting X-CM-ID with valid JWT & correlation -> 202
            const okExempt = await axios.post(`${base}/api/v3/link/on_carecontext`, {
                acknowledgement: { status: 'SUCCESS' },
                response: { requestId: uuidv4() },
            }, {
                headers: {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(okExempt.status, 202);

            // A2. Singular link/context/on-notify & HIE-CM v3 HIP/HIU async routes omitting X-CM-ID with valid JWT & correlation -> 202
            const exemptNoCmRoutes = [
                { path: '/hip/v3/link/on-carecontext', hdr: { 'X-HIP-ID': 'IN0810041464' }, body: { acknowledgement: { status: 'OK' }, response: { requestId: uuidv4() } } },
                { path: '/v3/hip/link/context/on-notify', hdr: { 'X-HIP-ID': 'IN0810041464' }, body: { acknowledgement: { status: 'OK' }, response: { requestId: uuidv4() } } },
                { path: '/api/v3/consent/request/hip/notify', hdr: { 'X-HIP-ID': 'IN0810041464' }, body: { notification: { consentId: 'c-1' } } },
                { path: '/api/v3/hip/health-information/request', hdr: { 'X-HIP-ID': 'IN0810041464' }, body: { transactionId: 'tx-1', hiRequest: { transactionId: 'tx-1' } } },
                { path: '/api/v3/consent/request/hiu/notify', hdr: { 'X-HIU-ID': 'IN0810041464' }, body: { notification: { consentRequestId: 'cr-1' } } },
                { path: '/api/v3/health-information/cm/on-request', hdr: { 'X-HIU-ID': 'IN0810041464' }, body: { hiRequest: { transactionId: 'tx-2' } } },
                { path: '/api/v3/patient-share/on-share', hdr: { 'X-HIP-ID': 'IN0810041464' }, body: { response: { requestId: uuidv4() } } },
            ];
            for (const probe of exemptNoCmRoutes) {
                const r = await axios.post(`${base}${probe.path}`, probe.body, {
                    headers: {
                        'REQUEST-ID': uuidv4(),
                        TIMESTAMP: nowIso,
                        ...probe.hdr,
                        Authorization: `Bearer ${validJwt}`,
                    },
                    validateStatus: () => true,
                });
                assert.equal(r.status, 202, `Expected 202 on ${probe.path} without X-CM-ID, got ${r.status}: ${JSON.stringify(r.data)}`);
            }

            // B. Allowed route omitting X-CM-ID AND omitting correlation proof -> 401
            const noCorr = await axios.post(`${base}/api/v3/links/context/on-notify`, {
                acknowledgement: { status: 'OK' },
            }, {
                headers: {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(noCorr.status, 401);

            // C. Invalid or empty X-CM-ID even on exempt route -> 401
            const wrongCm = await axios.post(`${base}/api/v3/links/context/on-notify`, {
                acknowledgement: { status: 'OK' },
                response: { requestId: uuidv4() },
            }, {
                headers: {
                    'X-CM-ID': 'evil-cm',
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(wrongCm.status, 401);

            const emptyCm = await axios.post(`${base}/api/v3/links/context/on-notify`, {
                acknowledgement: { status: 'OK' },
                response: { requestId: uuidv4() },
            }, {
                headers: {
                    'X-CM-ID': '',
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(emptyCm.status, 401);

            // C2. Unsupported PHR routes (links/on-init, links/on-confirm) must NOT bypass X-CM-ID
            for (const unsupportedPath of ['/api/v3/links/on-init', '/api/v3/links/on-confirm']) {
                const denied = await axios.post(`${base}${unsupportedPath}`, {
                    response: { requestId: uuidv4() },
                }, {
                    headers: {
                        'REQUEST-ID': uuidv4(),
                        TIMESTAMP: nowIso,
                        'X-HIP-ID': 'IN0810041464',
                        Authorization: `Bearer ${validJwt}`,
                    },
                    validateStatus: () => true,
                });
                assert.equal(denied.status, 401, `Expected 401 on unsupported route ${unsupportedPath} omitting X-CM-ID`);
            }

            // C3. Missing or invalid Gateway JWT rejected even on exempt route -> 401
            const missingJwt = await axios.post(`${base}/hip/v3/link/on-carecontext`, {
                acknowledgement: { status: 'OK' },
                response: { requestId: uuidv4() },
            }, {
                headers: {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                },
                validateStatus: () => true,
            });
            assert.equal(missingJwt.status, 401);

            const badJwt = await axios.post(`${base}/hip/v3/link/on-carecontext`, {
                acknowledgement: { status: 'OK' },
                response: { requestId: uuidv4() },
            }, {
                headers: {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: 'Bearer invalid.jwt.token',
                },
                validateStatus: () => true,
            });
            assert.equal(badJwt.status, 401);

            // D. Missing X-CM-ID on unverified non-exempt route (/v3/hip/v3/link/discover) -> 401 even with valid JWT
            const nonExemptNoCm = await axios.post(`${base}/v3/consent/hip/notify`, {
                notification: {},
            }, {
                headers: {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: nowIso,
                    'X-HIP-ID': 'IN0810041464',
                    Authorization: `Bearer ${validJwt}`,
                },
                validateStatus: () => true,
            });
            assert.equal(nonExemptNoCm.status, 401);
        } finally {
            if (srv) await new Promise((r) => srv.close(r));
            Object.assign(abdmConfig, savedCfg);
            AbdmInbox.create = origInboxCreate;
            inboxProc.processInbox = origProcessInbox;
        }
    });

    it('9. Cross-hospital isolation prevents Hospital B callback from mutating Hospital A care contexts', async () => {
        const env = buildHarness();
        await env.seedReadyToken({ hospitalId: env.hospA, patientId: env.userA });
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'DischargeSummary',
            sourceModel: 'Discharge',
            sourceRecordId: 'ds-iso-1',
            display: 'Discharge Isolation',
        });

        const linkRes = await env.linkingService.linkCareContexts({
            hospitalId: env.hospA,
            patientId: env.userA,
        });

        const crossTenantCb = await env.linkingService.handleOnCareContextLinked({
            hospitalId: env.hospB,
            payload: {
                response: { requestId: linkRes.requestId },
                acknowledgement: { status: 'SUCCESS' },
            },
        });
        assert.equal(crossTenantCb.result, 'NO_MATCHING_CONTEXTS');
        const untouched = await env.models.HipCareContext.findOne({
            hospitalId: env.hospA,
            referenceNumber: careContext.referenceNumber,
        });
        assert.equal(untouched.linkStatus, 'LINK_REQUESTED');
    });

    it('10. Live status GET endpoints return Cache-Control: no-store and computed retryAvailable metadata', async () => {
        const env = buildHarness({
            configOverrides: { careContextPendingTtlMs: 30 },
        });
        await env.seedReadyToken();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-cache-1',
            display: 'Cache Header Check',
        });
        careContext.linkStatus = 'LINK_REQUESTED';
        careContext.linkRequestedAt = new Date(Date.now() - 5 * 60 * 1000);
        await careContext.save();

        const ccRes = makeMockRes();
        await env.controller.listPatientCareContexts(
            {
                params: { patientId: String(env.userA) },
                query: {},
                effectiveHospitalId: env.hospA,
            },
            ccRes
        );
        assert.equal(ccRes.statusCode, 200);
        assert.match(String(ccRes.headers['cache-control']), /no-store/);
        assert.equal(ccRes.headers.pragma, 'no-cache');
        assert.equal(ccRes.body.data[0].stalePending, true);
        assert.equal(ccRes.body.data[0].retryAvailable, true);

        const tokRes = makeMockRes();
        await env.controller.getLinkTokenStatus(
            {
                params: { patientId: String(env.userA) },
                query: {},
                effectiveHospitalId: env.hospA,
            },
            tokRes
        );
        assert.equal(tokRes.statusCode, 200);
        assert.match(String(tokRes.headers['cache-control']), /no-store/);

        const smsRes = makeMockRes();
        await env.controller.listPatientSmsNotifications(
            {
                params: { patientId: String(env.userA) },
                query: {},
                effectiveHospitalId: env.hospA,
            },
            smsRes
        );
        assert.equal(smsRes.statusCode, 200);
        assert.match(String(smsRes.headers['cache-control']), /no-store/);
    });

    it('11. Unverified legacy / locally mock-linked care contexts are blocked from notifyCareContextUpdated', async () => {
        const env = buildHarness();
        const { careContext } = await env.linkingService.createOrUpsertCareContext({
            hospitalId: env.hospA,
            patientId: env.userA,
            hiType: 'OPConsultation',
            sourceModel: 'Appointment',
            sourceRecordId: 'opd-mock-block-1',
            display: 'Legacy Mock Linked',
            metadata: { mockLinked: true },
        });
        careContext.linkStatus = 'LINKED';
        careContext.linkedAt = new Date();
        await careContext.save();

        await assert.rejects(
            () => env.linkingService.notifyCareContextUpdated({
                hospitalId: env.hospA,
                careContextReference: careContext.referenceNumber,
            }),
            (err) => err.status === 409 && err.code === 'UNVERIFIED_CARE_CONTEXT_LINK'
        );
        assert.equal(env.gatewayCalls.length, 0);
    });

    it('12. Outbound log sanitization masks ABHA details and patient display names', () => {
        const sanitizedLink = sanitizeOutboundLogBody(hipConstants.HIP_V3_PATHS.LINK_CARE_CONTEXT, {
            abhaNumber: '91123456789012',
            abhaAddress: 'manish.kumar@sbx',
            patient: [
                {
                    referenceNumber: 'MRN-01',
                    display: 'Manish Kumar',
                    hiType: 'OPConsultation',
                    careContexts: [{ referenceNumber: 'CC-OPD-1', display: 'Sensitive Diagnosis Note' }],
                },
            ],
        });
        assert.equal(sanitizedLink.abhaNumber, '**********9012');
        assert.equal(sanitizedLink.abhaAddress, 'ma***@sbx');
        assert.equal(sanitizedLink.patient[0].display, '[REDACTED]');
        assert.equal(sanitizedLink.patient[0].careContextsCount, 1);

        const sanitizedNotify = sanitizeOutboundLogBody(hipConstants.HIP_V3_PATHS.LINK_CONTEXT_NOTIFY, {
            notification: {
                patient: { id: 'manish.kumar@sbx' },
                careContext: { patientReference: 'MRN-01', careContextReference: 'CC-OPD-1' },
                hiTypes: ['OPConsultation'],
                hip: { id: 'IN0810041464' },
            },
        });
        assert.equal(sanitizedNotify.notification.patient.id, 'ma***@sbx');
    });
});
