'use strict';
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');

// Enforce strict outbound guard BEFORE importing application modules
installOutboundGuard();

const AbdmInbox = require('../../src/models/abdmInbox.model');
const Hospital = require('../../src/models/hospital.model');
const hipService = require('../../src/modules/abdm/hip.service');
const {
    HipLinkToken,
    HipCareContext,
    HipSmsNotification,
    HipDiscoverySession,
    HipConsentArtefact,
} = require('../../src/models/abdmHip');
const realDispatcher = require('../../src/modules/abdmHip/hipCallback.dispatcher');

const oid = () => new mongoose.Types.ObjectId();

const wrapQueryResult = (val) => ({
    select() { return this; },
    lean() { return Promise.resolve(val); },
    then(res, rej) { return Promise.resolve(val).then(res, rej); },
});

describe('ABDM M2 HIP Phase 4B — Coordinated Wiring Verification (Offline)', () => {
    const processorPath = require.resolve('../../src/modules/abdm/abdm.inbox.processor');
    const dispatcherPath = require.resolve('../../src/modules/abdmHip/hipCallback.dispatcher');
    const originalDispatcherModule = require.cache[dispatcherPath];

    const savedMethods = {
        abdmInboxFindOneAndUpdate: AbdmInbox.findOneAndUpdate,
        abdmInboxUpdateOne: AbdmInbox.updateOne,
        hospitalFindOne: Hospital.findOne,
        hospitalFindById: Hospital.findById,
        linkTokenFindOne: HipLinkToken.findOne,
        careContextFindOne: HipCareContext.findOne,
        smsFindOne: HipSmsNotification.findOne,
        discoveryFindOne: HipDiscoverySession.findOne,
        consentFindOne: HipConsentArtefact.findOne,
        onPatientShare: hipService.onPatientShare,
        onAbhaDeactivate: hipService.onAbhaDeactivate,
    };

    let inboxUpdates;
    let m2DispatchCalls;
    let m1ShareCalls;
    let m1DeactivateCalls;
    let m2DispatchImpl;

    function loadProcessorWithDispatcherSpy() {
        delete require.cache[processorPath];
        require.cache[dispatcherPath] = {
            id: dispatcherPath,
            filename: dispatcherPath,
            loaded: true,
            exports: {
                ...realDispatcher,
                dispatch: async (arg) => {
                    m2DispatchCalls.push(arg);
                    return m2DispatchImpl(arg);
                },
            },
        };
        return require('../../src/modules/abdm/abdm.inbox.processor');
    }

    beforeEach(() => {
        inboxUpdates = [];
        m2DispatchCalls = [];
        m1ShareCalls = [];
        m1DeactivateCalls = [];
        m2DispatchImpl = async (arg) => ({ handled: true, route: 'stub', path: arg.path });

        AbdmInbox.updateOne = async (filter, update) => {
            inboxUpdates.push({ filter, update });
            return { matchedCount: 1, modifiedCount: 1 };
        };
        hipService.onPatientShare = async (arg) => {
            m1ShareCalls.push(arg);
            return { ok: true, legacy: 'share' };
        };
        hipService.onAbhaDeactivate = async (arg) => {
            m1DeactivateCalls.push(arg);
            return { ok: true, legacy: 'deactivate' };
        };
        HipLinkToken.findOne = () => wrapQueryResult(null);
        HipCareContext.findOne = () => wrapQueryResult(null);
        HipSmsNotification.findOne = () => wrapQueryResult(null);
        HipDiscoverySession.findOne = () => wrapQueryResult(null);
        HipConsentArtefact.findOne = () => wrapQueryResult(null);
        Hospital.findOne = () => wrapQueryResult(null);
        Hospital.findById = () => wrapQueryResult(null);
    });

    afterEach(() => {
        AbdmInbox.findOneAndUpdate = savedMethods.abdmInboxFindOneAndUpdate;
        AbdmInbox.updateOne = savedMethods.abdmInboxUpdateOne;
        Hospital.findOne = savedMethods.hospitalFindOne;
        Hospital.findById = savedMethods.hospitalFindById;
        HipLinkToken.findOne = savedMethods.linkTokenFindOne;
        HipCareContext.findOne = savedMethods.careContextFindOne;
        HipSmsNotification.findOne = savedMethods.smsFindOne;
        HipDiscoverySession.findOne = savedMethods.discoveryFindOne;
        HipConsentArtefact.findOne = savedMethods.consentFindOne;
        hipService.onPatientShare = savedMethods.onPatientShare;
        hipService.onAbhaDeactivate = savedMethods.onAbhaDeactivate;
        require.cache[dispatcherPath] = originalDispatcherModule;
        delete require.cache[processorPath];
    });

    after(() => {
        restoreOutboundGuard();
    });

    it('1. abdm.inbox.processor routes M2 callbacks with hipId to hipCallback.dispatcher and marks status PROCESSED', async () => {
        const inboxId = oid();
        const hospId = oid();

        AbdmInbox.findOneAndUpdate = async () => ({
            _id: inboxId,
            path: '/consent/v3/request/hip/notify',
            hipId: 'HIP-ALPHA-01',
            requestId: 'req-m2-1',
            attempts: 1,
            payload: { notification: { consentId: 'c-1', status: 'GRANTED' } },
        });
        Hospital.findOne = () => wrapQueryResult({
            _id: hospId,
            name: 'Alpha Hospital',
            abdm: { enabled: true, hipId: 'HIP-ALPHA-01' },
        });

        const { processInbox } = loadProcessorWithDispatcherSpy();
        await processInbox(inboxId);

        assert.equal(m2DispatchCalls.length, 1);
        assert.equal(m2DispatchCalls[0].path, '/consent/v3/request/hip/notify');
        assert.equal(String(m2DispatchCalls[0].hospitalId), String(hospId));
        assert.equal(m2DispatchCalls[0].hipId, 'HIP-ALPHA-01');
        assert.equal(m1ShareCalls.length, 0);
        assert.equal(m1DeactivateCalls.length, 0);

        assert.equal(inboxUpdates.length, 1);
        const setFields = inboxUpdates[0].update.$set;
        assert.equal(setFields.status, 'PROCESSED');
        assert.equal(setFields.lockedAt, null);
        assert.equal(setFields.error, null);
        assert.equal(String(setFields.hospitalId), String(hospId));
        assert.ok(setFields.processedAt instanceof Date);
    });

    it('2. abdm.inbox.processor resolves hospitalId + hipId via correlation fallback when doc.hipId is null', async () => {
        const inboxId = oid();
        const hospId = oid();

        AbdmInbox.findOneAndUpdate = async () => ({
            _id: inboxId,
            path: '/v3/token/on-generate-token',
            hipId: null,
            requestId: 'req-gw-1',
            attempts: 1,
            payload: {
                response: { requestId: 'corr-link-token-99' },
                linkToken: 'signed-jwt',
            },
        });
        HipLinkToken.findOne = (q) => {
            if (q && q.requestId === 'corr-link-token-99') {
                return wrapQueryResult({ hospitalId: hospId, hipId: null });
            }
            return wrapQueryResult(null);
        };
        Hospital.findById = (id) => {
            if (String(id) === String(hospId)) {
                return wrapQueryResult({ _id: hospId, abdm: { hipId: 'HIP-CORR-77' } });
            }
            return wrapQueryResult(null);
        };

        const { processInbox } = loadProcessorWithDispatcherSpy();
        await processInbox(inboxId);

        assert.equal(m2DispatchCalls.length, 1);
        assert.equal(String(m2DispatchCalls[0].hospitalId), String(hospId));
        assert.equal(m2DispatchCalls[0].hipId, 'HIP-CORR-77');

        assert.equal(inboxUpdates.length, 1);
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');
        assert.equal(inboxUpdates[0].update.$set.lockedAt, null);
        assert.equal(String(inboxUpdates[0].update.$set.hospitalId), String(hospId));
    });

    it('3. abdm.inbox.processor lets M2 dispatcher errors bubble to retry handler as FAILED', async () => {
        const inboxId = oid();
        const hospId = oid();

        AbdmInbox.findOneAndUpdate = async () => ({
            _id: inboxId,
            path: '/data-flow/v3/health-information/request',
            hipId: 'HIP-FAIL-01',
            requestId: 'req-df-1',
            attempts: 1,
            payload: { transactionId: 'tx-1' },
        });
        Hospital.findOne = () => wrapQueryResult({
            _id: hospId,
            abdm: { hipId: 'HIP-FAIL-01' },
        });
        m2DispatchImpl = async () => {
            throw new Error('HIU push timeout');
        };

        const { processInbox } = loadProcessorWithDispatcherSpy();
        await processInbox(inboxId);

        assert.equal(inboxUpdates.length, 1);
        assert.equal(inboxUpdates[0].update.$set.status, 'FAILED');
        assert.equal(inboxUpdates[0].update.$set.lockedAt, null);
        assert.match(inboxUpdates[0].update.$set.error, /HIU push timeout/);
    });

    it('4. abdm.inbox.processor keeps M1 /patient/share and /abha/deactivate routing untouched on hip.service', async () => {
        const hospId = oid();
        Hospital.findOne = () => wrapQueryResult({
            _id: hospId,
            name: 'Legacy M1 Hospital',
            abdm: { enabled: true, hipId: 'HIP-M1-01' },
        });

        const { processInbox } = loadProcessorWithDispatcherSpy();

        // /patient/share
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/v3/patient/share',
            hipId: 'HIP-M1-01',
            requestId: 'req-share-1',
            attempts: 1,
            payload: { intent: 'PROFILE_SHARE' },
        });
        await processInbox(oid());
        assert.equal(m1ShareCalls.length, 1);
        assert.equal(m2DispatchCalls.length, 0);
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');

        // /abha/deactivate
        inboxUpdates = [];
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/v3/abha/deactivate',
            hipId: 'HIP-M1-01',
            requestId: 'req-deact-1',
            attempts: 1,
            payload: { healthIdNumber: '12-3456-7890-1234' },
        });
        await processInbox(oid());
        assert.equal(m1DeactivateCalls.length, 1);
        assert.equal(m2DispatchCalls.length, 0);
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');
    });

    it('5. server/src/app.js mounts /api/abdm/hip cleanly without breaking existing M1 mounts or requiring DB', () => {
        const appSrc = fs.readFileSync(path.join(__dirname, '../../src/app.js'), 'utf8');
        assert.match(appSrc, /app\.use\(['"]\/api\/abdm\/hip['"],\s*require\(['"]\.\/modules\/abdmHip\/abdmHip\.routes['"]\)\)/);
        assert.match(appSrc, /app\.use\(['"]\/api\/abdm\/abha['"],/);
        assert.match(appSrc, /app\.use\(['"]\/api\/abdm\/scan-share['"],/);

        const app = require('../../src/app');
        const stack = (app && ((app._router && app._router.stack) || (app.router && app.router.stack))) || [];
        const hasHipMount = stack.some((layer) => layer && layer.regexp && layer.regexp.test('/api/abdm/hip/consents'));
        const hasAbhaMount = stack.some((layer) => layer && layer.regexp && layer.regexp.test('/api/abdm/abha/status'));
        const hasScanShareMount = stack.some((layer) => layer && layer.regexp && layer.regexp.test('/api/abdm/scan-share/queue'));

        assert.equal(hasHipMount, true, '/api/abdm/hip router mount not found on Express app');
        assert.equal(hasAbhaMount, true, 'existing /api/abdm/abha mount missing');
        assert.equal(hasScanShareMount, true, 'existing /api/abdm/scan-share mount missing');
    });

    it('6. abdm.inbox.processor resolves hospitalId + hipId via HipDiscoverySession on init/confirm when doc.hipId is null', async () => {
        const hospDisc = oid();

        HipDiscoverySession.findOne = (q) => {
            if (q && (q.linkRefNumber === 'link-ref-fallback-9' || (Array.isArray(q.$or) && q.$or.some((c) => c.linkRefNumber === 'link-ref-fallback-9')))) {
                return wrapQueryResult({ hospitalId: hospDisc, hipId: 'HIP-DISC-09' });
            }
            if (q && (q.transactionId === 'tx-init-fallback-8' || (Array.isArray(q.$or) && q.$or.some((c) => c.transactionId === 'tx-init-fallback-8')))) {
                return wrapQueryResult({ hospitalId: hospDisc, hipId: null });
            }
            return wrapQueryResult(null);
        };
        Hospital.findById = (id) => {
            if (String(id) === String(hospDisc)) {
                return wrapQueryResult({ _id: hospDisc, abdm: { hipId: 'HIP-DISC-LOOKUP' } });
            }
            return wrapQueryResult(null);
        };

        const { processInbox } = loadProcessorWithDispatcherSpy();

        // confirm webhook without X-HIP-ID resolved via confirmation.linkRefNumber
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/api/v3/hip/link/care-context/confirm',
            hipId: null,
            requestId: 'req-confirm-cb',
            attempts: 1,
            payload: { confirmation: { linkRefNumber: 'link-ref-fallback-9', token: '654321' } },
        });
        await processInbox(oid());
        assert.equal(m2DispatchCalls.length, 1);
        assert.equal(String(m2DispatchCalls[0].hospitalId), String(hospDisc));
        assert.equal(m2DispatchCalls[0].hipId, 'HIP-DISC-09');
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');

        // init webhook without X-HIP-ID resolved via transactionId + Hospital.findById hipId fill
        inboxUpdates = [];
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/api/v3/hip/link/care-context/init',
            hipId: null,
            requestId: 'req-init-cb',
            attempts: 1,
            payload: { transactionId: 'tx-init-fallback-8', patient: { referenceNumber: 'MRN-8' } },
        });
        await processInbox(oid());
        assert.equal(m2DispatchCalls.length, 2);
        assert.equal(String(m2DispatchCalls[1].hospitalId), String(hospDisc));
        assert.equal(m2DispatchCalls[1].hipId, 'HIP-DISC-LOOKUP');
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');
    });

    it('7. abdm.inbox.processor resolves hospitalId + hipId via HipConsentArtefact & nested consentDetail.hip.id when doc.hipId is null', async () => {
        const hospCons = oid();

        HipConsentArtefact.findOne = (q) => {
            if (q && q.consentId === 'consent-fallback-55') {
                return wrapQueryResult({ hospitalId: hospCons, hipId: 'HIP-CONS-55' });
            }
            return wrapQueryResult(null);
        };
        Hospital.findOne = (q) => {
            if (q && q['abdm.hipId'] === 'HIP-NESTED-77') {
                return wrapQueryResult({ _id: hospCons, abdm: { enabled: true, hipId: 'HIP-NESTED-77' } });
            }
            return wrapQueryResult(null);
        };

        const { processInbox } = loadProcessorWithDispatcherSpy();

        // HI request without X-HIP-ID resolved via HipConsentArtefact
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/api/v3/hip/health-information/request',
            hipId: null,
            requestId: 'req-hi-cb',
            attempts: 1,
            payload: {
                transactionId: 'tx-hi-55',
                hiRequest: { consent: { id: 'consent-fallback-55' } },
            },
        });
        await processInbox(oid());
        assert.equal(m2DispatchCalls.length, 1);
        assert.equal(String(m2DispatchCalls[0].hospitalId), String(hospCons));
        assert.equal(m2DispatchCalls[0].hipId, 'HIP-CONS-55');
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');

        // Consent notify without X-HIP-ID resolved via payload.notification.consentDetail.hip.id
        inboxUpdates = [];
        AbdmInbox.findOneAndUpdate = async () => ({
            _id: oid(),
            path: '/api/v3/consent/request/hip/notify',
            hipId: null,
            requestId: 'req-cn-cb',
            attempts: 1,
            payload: {
                notification: {
                    status: 'GRANTED',
                    consentId: 'consent-nested-77',
                    consentDetail: { hip: { id: 'HIP-NESTED-77' } },
                },
            },
        });
        await processInbox(oid());
        assert.equal(m2DispatchCalls.length, 2);
        assert.equal(String(m2DispatchCalls[1].hospitalId), String(hospCons));
        assert.equal(m2DispatchCalls[1].hipId, 'HIP-NESTED-77');
        assert.equal(inboxUpdates[0].update.$set.status, 'PROCESSED');
    });
});
