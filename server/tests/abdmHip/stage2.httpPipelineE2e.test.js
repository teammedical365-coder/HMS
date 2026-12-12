'use strict';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');

// Set Stage 2 offline sandbox env BEFORE importing app.js or ABDM config
process.env.NODE_ENV = 'test';
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_CLIENT_ID = 'SBX_STAGE2_CLIENT';
process.env.ABDM_CLIENT_SECRET = 'sbx_stage2_secret';
process.env.ABDM_ALLOW_UNSIGNED_CALLBACKS = 'true';
process.env.ABDM_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { installOutboundGuard, restoreOutboundGuard } = require('./outboundGuard.helper');
installOutboundGuard();

const { JWT_SECRET } = require('../../src/config/jwt');
const authMiddleware = require('../../src/middleware/auth.middleware');
const AbdmInbox = require('../../src/models/abdmInbox.model');
const Hospital = require('../../src/models/hospital.model');
const User = require('../../src/models/user.model');
const Role = require('../../src/models/role.model');
const PatientAuth = require('../../src/models/patientAuth.model');
const ClinicPatient = require('../../src/models/clinicPatient.model');
const Appointment = require('../../src/models/appointment.model');
const LabReport = require('../../src/models/labReport.model');
const LabTestResult = require('../../src/models/labTestResult.model');
const hipService = require('../../src/modules/abdm/hip.service');
const defaultGateway = require('../../src/modules/abdmHip/hipGateway.adapter');
const hipCrypto = require('../../src/modules/abdmHip/hipCrypto.service');
const hipFhirBuilder = require('../../src/modules/abdmHip/hipFhirBuilder.service');
const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipConsentArtefact,
    HipDataTransferJob,
    HipSmsNotification,
} = require('../../src/models/abdmHip');

const app = require('../../src/app');

// Keep Stage 2 real-gateway async pipeline deterministic even if local server/.env enables mock flags
const savedStage2Env = {
    mockLinkToken: process.env.ABDM_MOCK_LINK_TOKEN,
    mockCareContextLink: process.env.ABDM_MOCK_CARE_CONTEXT_LINK,
    dataPushEnabled: process.env.ABDM_DATAPUSH_ENABLED,
};
process.env.ABDM_MOCK_LINK_TOKEN = 'false';
process.env.ABDM_MOCK_CARE_CONTEXT_LINK = 'false';
process.env.ABDM_DATAPUSH_ENABLED = 'true';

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
            if ('$lt' in cond) {
                if (!(new Date(val).getTime() < new Date(cond.$lt).getTime())) return false;
                continue;
            }
            if (cond instanceof RegExp) {
                if (!cond.test(String(val || ''))) return false;
                continue;
            }
            if ('$regex' in cond) {
                const re = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || '');
                if (!re.test(String(val || ''))) return false;
                continue;
            }
        }
        if (String(val) !== String(cond)) return false;
    }
    return true;
}

function createInMemoryMongooseModel(RealModel, { onStatusUpdate = null } = {}) {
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
    function makeQuery(filter = {}, isSingle = false) {
        let sortSpec = null;
        let skipCount = 0;
        let limitCount = null;
        let leanFlag = false;
        const chain = {
            select() { return chain; },
            sort(s) { sortSpec = s; return chain; },
            skip(n) { skipCount = Number(n) || 0; return chain; },
            limit(n) { limitCount = Number(n); return chain; },
            lean() { leanFlag = true; return chain; },
            async then(resolve, reject) {
                try {
                    let matched = applySort(store.filter((d) => matchesQuery(d, filter)), sortSpec);
                    if (isSingle) {
                        const hit = matched[0] || null;
                        return resolve(hit ? (leanFlag ? hit.toObject() : hit) : null);
                    }
                    if (skipCount > 0) matched = matched.slice(skipCount);
                    if (limitCount !== null && limitCount >= 0) matched = matched.slice(0, limitCount);
                    return resolve(leanFlag ? matched.map((m) => m.toObject()) : matched);
                } catch (e) {
                    return reject(e);
                }
            },
        };
        return chain;
    }

    return {
        _store: store,
        clear() { store.length = 0; },
        async create(data) {
            const doc = attachSave(new RealModel(data));
            const err = doc.validateSync();
            if (err) throw err;
            store.push(doc);
            return doc;
        },
        findOne(query = {}) { return makeQuery(query, true); },
        find(query = {}) { return makeQuery(query, false); },
        findById(id) { return makeQuery({ _id: id }, true); },
        async countDocuments(query = {}) {
            return store.filter((d) => matchesQuery(d, query)).length;
        },
        async findOneAndUpdate(query, update, opts = {}) {
            let doc = store.find((d) => matchesQuery(d, query)) || null;
            if (!doc && opts.upsert) {
                const initData = { ...(update && update.$set ? update.$set : {}) };
                for (const [k, v] of Object.entries(query || {})) {
                    if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof mongoose.Types.ObjectId)) {
                        initData[k] = v;
                    }
                }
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
            if (update && update.$inc) {
                for (const [k, v] of Object.entries(update.$inc)) {
                    setNested(doc, k, Number(getNested(doc, k) || 0) + Number(v));
                }
            }
            const err = doc.validateSync();
            if (err) throw err;
            return doc;
        },
        async updateOne(query, update) {
            const doc = store.find((d) => matchesQuery(d, query));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            if (update && update.$set) {
                for (const [k, v] of Object.entries(update.$set)) setNested(doc, k, v);
            }
            if (typeof onStatusUpdate === 'function') {
                onStatusUpdate(doc);
            }
            return { matchedCount: 1, modifiedCount: 1 };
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
    const queryWrap = (val) => ({
        select() { return this; },
        lean() { return Promise.resolve(val); },
        then(res, rej) { return Promise.resolve(val).then(res, rej); },
    });
    return {
        findOne(query = {}) {
            const found = items.find((d) => matchesQuery(d, query)) || null;
            return queryWrap(found ? { ...found } : null);
        },
        find(query = {}) {
            const list = items.filter((d) => matchesQuery(d, query)).map((d) => ({ ...d }));
            return queryWrap(list);
        },
        findById(id) {
            const found = items.find((d) => String(d._id) === String(id)) || null;
            return queryWrap(found ? { ...found } : null);
        },
        async updateOne() { return { matchedCount: 0, modifiedCount: 0 }; },
    };
}

function httpJsonRequest({ port, method = 'GET', path, headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const rawBody = body === null || body === undefined ? null : JSON.stringify(body);
        const reqHeaders = { Accept: 'application/json', ...headers };
        if (rawBody !== null) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(rawBody);
        }

        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: reqHeaders,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (rawBody !== null) req.write(rawBody);
        req.end();
    });
}

function startCaptureHttpServer(statusCode = 202, replyBody = { status: 'ACCEPTED' }) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch (_) {}
            requests.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                body: parsed,
            });
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(replyBody));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, port, requests });
        });
    });
}

describe('ABDM M2 HIP Stage 2 — Localhost Full Express HTTP Pipeline E2E', () => {
    const patchedModels = [];
    function patchModel(Model, impl) {
        const keys = ['create', 'findOne', 'find', 'findById', 'countDocuments', 'findOneAndUpdate', 'updateOne', 'updateMany'];
        const backup = {};
        for (const k of keys) {
            backup[k] = Model[k];
            if (typeof impl[k] === 'function') Model[k] = impl[k].bind(impl);
        }
        patchedModels.push({ Model, backup });
    }

    const savedGatewayConfig = { ...defaultGateway.config };
    const savedTokenProvider = defaultGateway.tokenProvider;
    const savedOnPatientShare = hipService.onPatientShare;

    let appServer;
    let appPort;
    let mockGw;
    let mockHiu;

    let hospitalId;
    let patientUserId;
    let doctorUserId;
    let labUserId;
    let patientAuthId;
    let doctorRoleId;
    let labRoleId;
    let labReportId;

    let doctorJwt;
    let patientJwt;
    let labJwt;

    const inboxWaiters = new Map();
    let memModels;
    let m1ShareCalls = [];

    function waitForInbox(requestId, timeoutMs = 4000) {
        const existing = memModels.AbdmInbox._store.find(
            (d) => d.requestId === requestId && ['PROCESSED', 'FAILED', 'UNHANDLED'].includes(d.status)
        );
        if (existing) return Promise.resolve(existing);

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                inboxWaiters.delete(requestId);
                reject(new Error(`Timed out waiting for AbdmInbox completion of requestId=${requestId}`));
            }, timeoutMs);
            inboxWaiters.set(requestId, (doc) => {
                clearTimeout(timer);
                inboxWaiters.delete(requestId);
                resolve(doc);
            });
        });
    }

    before(async () => {
        hospitalId = oid();
        patientUserId = oid();
        doctorUserId = oid();
        labUserId = oid();
        patientAuthId = oid();
        doctorRoleId = oid();
        labRoleId = oid();
        labReportId = oid();

        memModels = {
            AbdmInbox: createInMemoryMongooseModel(AbdmInbox, {
                onStatusUpdate: (doc) => {
                    if (['PROCESSED', 'FAILED', 'UNHANDLED'].includes(doc.status)) {
                        const cb = inboxWaiters.get(doc.requestId);
                        if (cb) cb(doc);
                    }
                },
            }),
            HipLinkToken: createInMemoryMongooseModel(HipLinkToken),
            HipCareContext: createInMemoryMongooseModel(HipCareContext),
            HipDiscoverySession: createInMemoryMongooseModel(HipDiscoverySession),
            HipConsentArtefact: createInMemoryMongooseModel(HipConsentArtefact),
            HipDataTransferJob: createInMemoryMongooseModel(HipDataTransferJob),
            HipSmsNotification: createInMemoryMongooseModel(HipSmsNotification),
        };

        const hospitals = [{
            _id: hospitalId,
            name: 'Apollo Stage2 Hospital',
            clinicType: 'hospital',
            isActive: true,
            abdm: { enabled: true, hipId: 'HFR-STAGE2-01' },
        }];

        const roles = [
            { _id: doctorRoleId, hospitalId, name: 'Doctor', permissions: ['clinical_manage', 'visit_diagnose'] },
            { _id: labRoleId, hospitalId, name: 'LabTechnician', permissions: ['lab_access'] },
        ];

        const users = [
            {
                _id: doctorUserId,
                hospitalId,
                name: 'Dr. Vikram Mehta',
                email: 'vikram@apollo-s2.in',
                role: doctorRoleId,
                isActive: true,
            },
            {
                _id: labUserId,
                hospitalId,
                name: 'Rohan Lab',
                email: 'rohan@apollo-s2.in',
                role: labRoleId,
                isActive: true,
            },
            {
                _id: patientUserId,
                hospitalId,
                name: 'Aarav Sharma',
                phone: '9876543210',
                gender: 'M',
                dob: new Date('1991-06-15T00:00:00Z'),
                patientId: 'MRN-S2-101',
                role: 'patient',
                isActive: true,
                abdm: {
                    isVerified: true,
                    abhaAddress: 'aarav.s2@sbx',
                    abhaNumber: '91-2233-4455-6677',
                },
            },
        ];

        const patientAuths = [{
            _id: patientAuthId,
            hospitalId,
            name: 'Aarav Sharma',
            email: 'aarav@patient.in',
        }];

        const labReports = [{
            _id: labReportId,
            hospitalId,
            userId: patientUserId,
            patientId: 'MRN-S2-101',
            reportNumber: 'LAB-S2-900',
            department: 'Biochemistry',
            releasedAt: new Date('2026-06-15T10:00:00.000Z'),
            tests: [{
                testName: 'Complete Blood Count',
                testCode: 'CBC',
                department: 'Hematology',
                parameters: [{
                    parameterName: 'Hemoglobin',
                    parameterCode: 'HGB',
                    numericValue: 14.2,
                    unit: 'g/dL',
                    referenceRangeText: '13.0-17.0',
                }],
                overallRemarks: 'Normal CBC profile',
            }],
        }];

        patchModel(AbdmInbox, memModels.AbdmInbox);
        patchModel(HipLinkToken, memModels.HipLinkToken);
        patchModel(HipCareContext, memModels.HipCareContext);
        patchModel(HipDiscoverySession, memModels.HipDiscoverySession);
        patchModel(HipConsentArtefact, memModels.HipConsentArtefact);
        patchModel(HipDataTransferJob, memModels.HipDataTransferJob);
        patchModel(HipSmsNotification, memModels.HipSmsNotification);
        patchModel(Hospital, createStaticModel(hospitals));
        patchModel(User, createStaticModel(users));
        patchModel(ClinicPatient, createStaticModel([]));
        patchModel(Appointment, createStaticModel([]));
        patchModel(Role, createStaticModel(roles));
        patchModel(PatientAuth, createStaticModel(patientAuths));
        patchModel(LabReport, createStaticModel(labReports));
        patchModel(LabTestResult, createStaticModel([]));

        hipService.onPatientShare = async (arg) => {
            m1ShareCalls.push(arg);
            return { shareMode: 'M1_LEGACY_OK' };
        };

        mockGw = await startCaptureHttpServer(202, { status: 'ACCEPTED' });
        mockHiu = await startCaptureHttpServer(202, { status: 'OK' });

        defaultGateway.config = {
            ...savedGatewayConfig,
            gatewayBase: `http://127.0.0.1:${mockGw.port}`,
            xCmId: 'sbx',
            blockOutbound: true,
            shouldBlockOutboundUrl: (url) => ({
                blocked: !/^http:\/\/127\.0\.0\.1:/i.test(String(url || '')),
                reason: 'Stage 2 loopback allowed',
            }),
        };
        defaultGateway.tokenProvider = async () => 'stage2-gateway-jwt';

        appServer = http.createServer(app);
        await new Promise((resolve) => {
            appServer.listen(0, '127.0.0.1', () => {
                appPort = appServer.address().port;
                resolve();
            });
        });

        doctorJwt = jwt.sign({ userId: String(doctorUserId), hospitalId: String(hospitalId) }, JWT_SECRET, { expiresIn: '1h' });
        patientJwt = jwt.sign({ patientId: String(patientAuthId), hospitalId: String(hospitalId) }, JWT_SECRET, { expiresIn: '1h' });
        labJwt = jwt.sign({ userId: String(labUserId), hospitalId: String(hospitalId) }, JWT_SECRET, { expiresIn: '1h' });
    });

    beforeEach(() => {
        mockGw.requests.length = 0;
        mockHiu.requests.length = 0;
        m1ShareCalls.length = 0;
        memModels.AbdmInbox.clear();
        authMiddleware.invalidateAuthCache({ userId: String(doctorUserId) });
        authMiddleware.invalidateAuthCache({ userId: String(labUserId) });
    });

    after(async () => {
        for (const entry of patchedModels) {
            for (const [k, fn] of Object.entries(entry.backup)) {
                entry.Model[k] = fn;
            }
        }
        defaultGateway.config = savedGatewayConfig;
        defaultGateway.tokenProvider = savedTokenProvider;
        hipService.onPatientShare = savedOnPatientShare;

        if (savedStage2Env.mockLinkToken === undefined) delete process.env.ABDM_MOCK_LINK_TOKEN;
        else process.env.ABDM_MOCK_LINK_TOKEN = savedStage2Env.mockLinkToken;
        if (savedStage2Env.mockCareContextLink === undefined) delete process.env.ABDM_MOCK_CARE_CONTEXT_LINK;
        else process.env.ABDM_MOCK_CARE_CONTEXT_LINK = savedStage2Env.mockCareContextLink;
        if (savedStage2Env.dataPushEnabled === undefined) delete process.env.ABDM_DATAPUSH_ENABLED;
        else process.env.ABDM_DATAPUSH_ENABLED = savedStage2Env.dataPushEnabled;

        await Promise.all([
            appServer ? new Promise((r) => appServer.close(r)) : Promise.resolve(),
            mockGw ? new Promise((r) => mockGw.server.close(r)) : Promise.resolve(),
            mockHiu ? new Promise((r) => mockHiu.server.close(r)) : Promise.resolve(),
        ]);
        restoreOutboundGuard();
    });

    it('1. Express M2 callbacks pass middleware & mongoSanitize without mangling ABHA addresses, SPKI keys, timestamps, or dataPushUrl', async () => {
        const hiuSpkiSample = hipCrypto.generateKeyMaterial().publicKeyBase64;
        const samplePushUrl = `http://127.0.0.1:${mockHiu.port}/hiu/sanitize-probe`;
        const nowIso = new Date().toISOString();

        const callbackProbes = [
            {
                path: '/api/v3/hip/token/on-generate-token',
                body: { response: { requestId: 'unknown-req-mw-1' }, linkToken: 'jwt.part.sig' },
            },
            {
                path: '/api/v3/link/on_carecontext',
                body: { response: { requestId: 'unknown-req-mw-2' }, acknowledgement: { status: 'SUCCESS' } },
            },
            {
                path: '/api/v3/hip/patient/care-context/discover',
                body: {
                    transactionId: 'tx-mw-disc',
                    patient: { id: 'aarav.s2@sbx', name: 'Unknown Probe Patient', gender: 'M', yearOfBirth: 1991 },
                },
            },
            {
                path: '/api/v3/hip/link/care-context/init',
                body: { transactionId: 'tx-mw-missing', patient: { careContexts: [] } },
            },
            {
                path: '/api/v3/hip/link/care-context/confirm',
                body: { confirmation: { linkRefNumber: 'unknown-ref', token: '000000' } },
            },
            {
                path: '/api/v3/consent/request/hip/notify',
                body: {
                    notification: {
                        consentId: 'consent-mw-1',
                        status: 'GRANTED',
                        consentDetail: {
                            consentId: 'consent-mw-1',
                            patient: { id: 'aarav.s2@sbx' },
                            permission: {
                                dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.000Z' },
                                dataEraseAt: '2027-06-01T00:00:00.000Z',
                            },
                            hiTypes: ['DiagnosticReport'],
                        },
                    },
                },
            },
            {
                path: '/api/v3/hip/health-information/request',
                body: {
                    transactionId: 'tx-mw-req-1',
                    hiRequest: {
                        consent: { id: 'consent-nonexistent' },
                        dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.000Z' },
                        dataPushUrl: samplePushUrl,
                        keyMaterial: {
                            cryptoAlg: 'ECDH',
                            curve: 'Curve25519',
                            dhPublicKey: { expiry: '2027-01-01T00:00:00.000Z', keyValue: hiuSpkiSample },
                            nonce: Buffer.alloc(32, 7).toString('base64'),
                        },
                    },
                },
            },
        ];

        for (let i = 0; i < callbackProbes.length; i += 1) {
            const probe = callbackProbes[i];
            const reqId = uuidv4();
            const res = await httpJsonRequest({
                port: appPort,
                method: 'POST',
                path: probe.path,
                headers: {
                    'X-CM-ID': 'sbx',
                    'X-HIP-ID': 'HFR-STAGE2-01',
                    'REQUEST-ID': reqId,
                    TIMESTAMP: nowIso,
                },
                body: probe.body,
            });
            assert.equal(res.status, 202, `Expected 202 on ${probe.path}, got ${res.status} (${res.text})`);
            assert.equal(res.json.status, 'ACK');
            await waitForInbox(reqId);
        }

        const discInbox = memModels.AbdmInbox._store.find((d) => d.path === '/api/v3/hip/patient/care-context/discover');
        assert.equal(discInbox.payload.patient.id, 'aarav.s2@sbx');

        const consentInbox = memModels.AbdmInbox._store.find((d) => d.path === '/api/v3/consent/request/hip/notify');
        assert.equal(consentInbox.payload.notification.consentDetail.patient.id, 'aarav.s2@sbx');
        assert.equal(consentInbox.payload.notification.consentDetail.permission.dateRange.from, '2026-01-01T00:00:00.000Z');

        const hiReqInbox = memModels.AbdmInbox._store.find((d) => d.path === '/api/v3/hip/health-information/request');
        assert.equal(hiReqInbox.payload.hiRequest.dataPushUrl, samplePushUrl);
        assert.equal(hiReqInbox.payload.hiRequest.keyMaterial.dhPublicKey.keyValue, hiuSpkiSample);

        // Unauthorized X-CM-ID rejected with 401
        const badCm = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/consent/request/hip/notify',
            headers: { 'X-CM-ID': 'wrong-cm', 'REQUEST-ID': uuidv4(), TIMESTAMP: nowIso },
            body: { test: true },
        });
        assert.equal(badCm.status, 401);
    });

    it('2. /api/abdm/hip/* enforces real JWT auth & staff vs Patient Portal vs Lab RBAC over HTTP', async () => {
        // Unauthenticated -> 401
        const unauthRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: `/api/abdm/hip/patients/${patientUserId}/care-contexts`,
        });
        assert.equal(unauthRes.status, 401);

        // Patient Portal JWT -> 403 across endpoints
        for (const p of [
            `/api/abdm/hip/patients/${patientUserId}/care-contexts`,
            '/api/abdm/hip/consents',
            '/api/abdm/hip/data-transfers',
        ]) {
            const pRes = await httpJsonRequest({
                port: appPort,
                method: 'GET',
                path: p,
                headers: { Authorization: `Bearer ${patientJwt}` },
            });
            assert.equal(pRes.status, 403, `Expected 403 for Patient JWT on ${p}, got ${pRes.status}`);
        }

        // Lab role JWT -> 403
        const labRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: '/api/abdm/hip/consents',
            headers: { Authorization: `Bearer ${labJwt}` },
        });
        assert.equal(labRes.status, 403);

        // Authorized Doctor JWT -> 200 on list endpoints
        const listCcRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: `/api/abdm/hip/patients/${patientUserId}/care-contexts`,
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(listCcRes.status, 200);
        assert.equal(listCcRes.json.success, true);
        assert.ok(Array.isArray(listCcRes.json.data));

        const listConsentsRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: '/api/abdm/hip/consents',
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(listConsentsRes.status, 200);
        assert.ok(Array.isArray(listConsentsRes.json.data));

        const listTxRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: '/api/abdm/hip/data-transfers',
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(listTxRes.status, 200);
        assert.ok(Array.isArray(listTxRes.json.data));
    });

    it('3. Full End-to-End Local HTTP Flow: Create -> Token -> Link -> Consent -> Encrypted Data Push + HIU Decrypt + Notify', async () => {
        memModels.HipLinkToken.clear();
        memModels.HipCareContext.clear();
        memModels.HipConsentArtefact.clear();
        memModels.HipDataTransferJob.clear();

        // Step A: Create Care Context for LabReport
        const createCcRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/abdm/hip/care-contexts',
            headers: { Authorization: `Bearer ${doctorJwt}` },
            body: {
                patientId: String(patientUserId),
                patientModel: 'User',
                hiType: 'DiagnosticReport',
                sourceDb: 'master',
                sourceModel: 'LabReport',
                sourceRecordId: String(labReportId),
                recordDate: '2026-06-15T10:00:00.000Z',
                display: 'CBC Blood Report - Jun 2026',
            },
        });
        assert.equal(createCcRes.status, 201);
        assert.equal(createCcRes.json.data.linkStatus, 'CREATED');
        const ccRef = createCcRes.json.data.referenceNumber;

        // Step B: Request 6-month Link Token -> 202 PENDING -> Gateway receives POST /v3/token/generate-token
        const genTokRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: `/api/abdm/hip/patients/${patientUserId}/link-token/generate`,
            headers: { Authorization: `Bearer ${doctorJwt}` },
            body: { patientModel: 'User' },
        });
        assert.equal(genTokRes.status, 202);
        assert.equal(genTokRes.json.status, 'PENDING');
        const tokCorrReqId = genTokRes.json.requestId;
        assert.ok(mockGw.requests.some((r) => r.url === '/v3/token/generate-token'));

        // Step C: Post /api/v3/hip/token/on-generate-token callback over HTTP
        const cbTokHttpId = uuidv4();
        const cbTokRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/hip/token/on-generate-token',
            headers: {
                'X-CM-ID': 'sbx',
                'REQUEST-ID': cbTokHttpId,
                TIMESTAMP: new Date().toISOString(),
            },
            body: {
                response: { requestId: tokCorrReqId },
                abhaAddress: 'aarav.s2@sbx',
                linkToken: 'stage2-live-6m-link-token',
            },
        });
        assert.equal(cbTokRes.status, 202);
        await waitForInbox(cbTokHttpId);

        const tokStatusRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: `/api/abdm/hip/patients/${patientUserId}/link-token/status`,
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(tokStatusRes.status, 200);
        assert.equal(tokStatusRes.json.data.status, 'READY');
        assert.equal(tokStatusRes.json.data.isUsable, true);
        const ttlDays = (new Date(tokStatusRes.json.data.expiresAt).getTime() - Date.now()) / (24 * 3600 * 1000);
        assert.ok(ttlDays > 175 && ttlDays <= 181);

        // Step D: Link Care Context -> 202 LINK_REQUESTED -> on_carecontext callback -> LINKED
        const linkRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: `/api/abdm/hip/patients/${patientUserId}/care-contexts/link`,
            headers: { Authorization: `Bearer ${doctorJwt}` },
            body: { patientModel: 'User', careContextRefs: [ccRef] },
        });
        assert.equal(linkRes.status, 202);
        assert.equal(linkRes.json.linkStatus, 'LINK_REQUESTED');
        const gwLinkCall = mockGw.requests.find((r) => r.url === '/hip/v3/link/carecontext');
        assert.ok(gwLinkCall);
        assert.equal(gwLinkCall.headers['x-link-token'], 'stage2-live-6m-link-token');

        const cbLinkHttpId = uuidv4();
        const cbLinkRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/link/on_carecontext',
            headers: {
                'X-CM-ID': 'sbx',
                'REQUEST-ID': cbLinkHttpId,
                TIMESTAMP: new Date().toISOString(),
            },
            body: {
                response: { requestId: linkRes.json.requestId },
                acknowledgement: { status: 'SUCCESS' },
            },
        });
        assert.equal(cbLinkRes.status, 202);
        await waitForInbox(cbLinkHttpId);

        const ccAfterLinkRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: `/api/abdm/hip/patients/${patientUserId}/care-contexts`,
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(ccAfterLinkRes.status, 200);
        assert.equal(ccAfterLinkRes.json.data[0].linkStatus, 'LINKED');
        assert.equal(ccAfterLinkRes.json.data[0].linkMethod, 'HIP_INITIATED');

        // Step E: Consent Notification (GRANTED) over HTTP -> verify on-notify ACK
        const cbConsentId = uuidv4();
        const consentRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/consent/request/hip/notify',
            headers: {
                'X-CM-ID': 'sbx',
                'X-HIP-ID': 'HFR-STAGE2-01',
                'REQUEST-ID': cbConsentId,
                TIMESTAMP: new Date().toISOString(),
            },
            body: {
                notification: {
                    consentId: 'stage2-consent-01',
                    status: 'GRANTED',
                    consentDetail: {
                        consentId: 'stage2-consent-01',
                        patient: { id: 'aarav.s2@sbx' },
                        purpose: { text: 'Care Management', code: 'CAREMGT' },
                        hiu: { id: 'HIU-STAGE2', name: 'Apollo HIU' },
                        hip: { id: 'HFR-STAGE2-01', name: 'Apollo Stage2 Hospital' },
                        hiTypes: ['DiagnosticReport'],
                        careContexts: [{ patientReference: 'MRN-S2-101', careContextReference: ccRef }],
                        permission: {
                            accessMode: 'VIEW',
                            dateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
                            dataEraseAt: '2027-06-30T23:59:59.000Z',
                        },
                    },
                },
            },
        });
        assert.equal(consentRes.status, 202);
        await waitForInbox(cbConsentId);
        const gwConsentAck = mockGw.requests.find((r) => r.url === '/consent/v3/request/hip/on-notify');
        assert.ok(gwConsentAck);
        assert.deepEqual(gwConsentAck.body.acknowledgement, { status: 'OK', consentId: 'stage2-consent-01' });

        // Step F: HI Request over HTTP -> ACK on-request + Direct HIU push + HIU Decrypt + Notify
        const hiuKeys = hipCrypto.generateKeyMaterial();
        const cbHiReqId = uuidv4();
        const hiReqRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/hip/health-information/request',
            headers: {
                'X-CM-ID': 'sbx',
                'X-HIP-ID': 'HFR-STAGE2-01',
                'REQUEST-ID': cbHiReqId,
                TIMESTAMP: new Date().toISOString(),
            },
            body: {
                transactionId: 'stage2-tx-e2e-1',
                hiRequest: {
                    consent: { id: 'stage2-consent-01' },
                    dateRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.000Z' },
                    dataPushUrl: `http://127.0.0.1:${mockHiu.port}/hiu/data-push`,
                    keyMaterial: hiuKeys.keyMaterial,
                },
            },
        });
        assert.equal(hiReqRes.status, 202);
        await waitForInbox(cbHiReqId);

        const gwOnReq = mockGw.requests.find((r) => r.url === '/data-flow/v3/health-information/hip/on-request');
        assert.ok(gwOnReq);
        assert.equal(gwOnReq.body.hiRequest.transactionId, 'stage2-tx-e2e-1');
        assert.equal(gwOnReq.body.hiRequest.sessionStatus, 'ACKNOWLEDGED');

        // Direct push to HIU has ZERO gateway headers & uses 0-indexed pageNumber
        assert.equal(mockHiu.requests.length, 1);
        const pushReq = mockHiu.requests[0];
        assert.equal(pushReq.url, '/hiu/data-push');
        assert.equal(pushReq.headers.authorization, undefined);
        assert.equal(pushReq.headers['x-cm-id'], undefined);
        assert.equal(pushReq.headers['x-hip-id'], undefined);
        assert.match(pushReq.headers['request-id'], /^[0-9a-f-]{36}$/i);
        assert.ok(pushReq.headers.timestamp);
        assert.equal(pushReq.body.pageNumber, 0);
        assert.equal(pushReq.body.pageCount, 1);
        assert.equal(pushReq.body.entries.length, 1);
        assert.equal(pushReq.body.entries[0].careContextReference, ccRef);

        // HIU decrypts Curve25519 Fidelius cipher & validates NRCeS FHIR R4 Bundle + MD5 checksum
        const decryptedJson = hipCrypto.decryptFhirPayload({
            encryptedBase64: pushReq.body.entries[0].content,
            receiverPrivateKeyHex: hiuKeys.privateKeyHex,
            receiverNonceBase64: hiuKeys.nonceBase64,
            senderPublicKeyBase64: pushReq.body.keyMaterial.dhPublicKey.keyValue,
            senderNonceBase64: pushReq.body.keyMaterial.nonce,
            expectedChecksum: pushReq.body.entries[0].checksum,
        });
        const bundle = JSON.parse(decryptedJson);
        assert.equal(hipFhirBuilder.validateFhirBundle(bundle, 'DiagnosticReport'), true);
        assert.equal(bundle.type, 'document');
        assert.equal(bundle.entry[0].resource.type.coding[0].code, '721981007');

        // Gateway notified TRANSFERRED / DELIVERED
        const gwHiNotify = mockGw.requests.find((r) => r.url === '/data-flow/v3/health-information/notify');
        assert.ok(gwHiNotify);
        assert.equal(gwHiNotify.body.notification.statusNotification.sessionStatus, 'TRANSFERRED');
        assert.equal(gwHiNotify.body.notification.statusNotification.statusResponses[0].hiStatus, 'DELIVERED');

        const txListRes = await httpJsonRequest({
            port: appPort,
            method: 'GET',
            path: '/api/abdm/hip/data-transfers?consentId=stage2-consent-01',
            headers: { Authorization: `Bearer ${doctorJwt}` },
        });
        assert.equal(txListRes.status, 200);
        assert.equal(txListRes.json.data[0].status, 'TRANSFERRED');
    });

    it('4. M1 Non-Regression Smoke Check: /patient/share returns HTTP 200 and routes to legacy hip.service + M1 mounts preserved', async () => {
        const shareReqId = uuidv4();
        const shareRes = await httpJsonRequest({
            port: appPort,
            method: 'POST',
            path: '/api/v3/hip/patient/share',
            headers: {
                'X-CM-ID': 'sbx',
                'X-HIP-ID': 'HFR-STAGE2-01',
                'REQUEST-ID': shareReqId,
                TIMESTAMP: new Date().toISOString(),
            },
            body: {
                intent: 'PROFILE_SHARE',
                metaData: { hipId: 'HFR-STAGE2-01', code: 'COUNTERS_1' },
                profile: { patient: { healthId: 'aarav.s2@sbx', name: 'Aarav Sharma' } },
            },
        });
        assert.equal(shareRes.status, 200);
        await waitForInbox(shareReqId);
        assert.equal(m1ShareCalls.length, 1);

        const stack = (app._router && app._router.stack) || (app.router && app.router.stack) || [];
        assert.equal(stack.some((l) => l.regexp && l.regexp.test('/api/abdm/abha/status')), true);
        assert.equal(stack.some((l) => l.regexp && l.regexp.test('/api/abdm/bridge/status')), true);
        assert.equal(stack.some((l) => l.regexp && l.regexp.test('/api/abdm/scan-share/queue')), true);
        assert.equal(stack.some((l) => l.regexp && l.regexp.test('/api/abdm/hip/consents')), true);
    });
});
