'use strict';
/**
 * test_abdm_m3_phase_d.js
 *
 * Comprehensive Offline Automated Test Suite for ABDM HIE-CM v3 M3 Phase D (M3-D):
 *   - Consent Request creation (validation, REGNO/NMC registration, tenant User vs ClinicPatient isolation,
 *     persist-before-Gateway INITIATED, timeout/failure correlation recovery, ABHA masking)
 *   - Consent Request status sync & detail/timeline endpoint (tenant + patient ownership guards)
 *   - Monotonic consent state transitions & out-of-order / duplicate callback protection
 *     (REVOKED/EXPIRED/DENIED propagation to artefacts & in-flight HI requests)
 *   - Consent Artefact fetch eligibility & encrypted rawArtefactEncrypted select:false redaction
 *   - Non-invented signatureVerificationStatus reporting (UNVERIFIED_PENDING_SANDBOX_LOCK)
 *   - Health Information request validation (status, purpose, hiTypes, accessMode, dateRange, dataEraseAt,
 *     HIP ID, careContext subset matching)
 *   - M3-E Cryptography Fail-Closed Gate (default 503 M3E_CRYPTO_BLOCKED, zero fake keys, zero Gateway calls,
 *     ignores caller-supplied keyMaterial)
 *   - Injected verified M3-E provider flow (persist-before-Gateway + encrypted EPHEMERAL_KEY_VAULT,
 *     never false RECEIVED/COMPLETED, GET /health-info/requests/:id detail & page progress,
 *     POST /receipt-prepare fail-closed 503 M3E_RECEIPT_NOT_AUTHORIZED)
 *   - Express route RBAC matrix & audit-event secret/PII redaction
 *   - Zero external HTTP/HTTPS/Axios calls & zero DB connections
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
delete process.env.ABDM_BLOCK_OUTBOUND;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.ABDM_ENV = 'sandbox';
process.env.ABDM_X_CM_ID = 'sbx';
process.env.ABDM_CLIENT_ID = 'sbx_m3d_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_m3d_secret';
process.env.ABDM_HIU_ID = 'HOSP_A_HIU';
process.env.ABDM_BRIDGE_URL = 'https://bridge.example.org';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Stub tenant middleware before route/app imports so zero Mongo sockets open
const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

// Outbound network guard trap: allow ONLY 127.0.0.1 ephemeral local HTTP calls
let externalOutboundAttempts = 0;
const origHttpRequest = http.request;
const origHttpsRequest = https.request;
const origAxiosRequest = axios.request;

function isLocalhostTarget(optionsOrUrl) {
    const raw = typeof optionsOrUrl === 'string'
        ? optionsOrUrl
        : (optionsOrUrl && (optionsOrUrl.href || optionsOrUrl.host || optionsOrUrl.hostname || ''));
    return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(String(raw)) || raw === '127.0.0.1' || raw === 'localhost';
}

http.request = function guardedHttp(urlOrOpts, ...rest) {
    if (!isLocalhostTarget(urlOrOpts)) {
        externalOutboundAttempts += 1;
        throw new Error(`Blocked external http.request: ${String(urlOrOpts)}`);
    }
    return origHttpRequest.call(this, urlOrOpts, ...rest);
};
https.request = function guardedHttps(urlOrOpts) {
    externalOutboundAttempts += 1;
    throw new Error(`Blocked external https.request: ${String(urlOrOpts)}`);
};
axios.request = function guardedAxios(cfg) {
    if (!isLocalhostTarget(cfg && cfg.url)) {
        externalOutboundAttempts += 1;
        return Promise.reject(new Error(`Blocked external axios.request: ${cfg && cfg.url}`));
    }
    return origAxiosRequest.call(this, cfg);
};

const { JWT_SECRET } = require('../src/config/jwt');
const abdmClient = require('../src/modules/abdm/abdm.client');
const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Consent = require('../src/modules/abdm/m3/m3.consent.service');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3Routes = require('../src/modules/abdm/m3/m3.routes');

const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const Role = require('../src/models/role.model');
const PatientAuth = require('../src/models/patientAuth.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

const results = [];
async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

function buildWei25519SpkiBase64() {
    let d = 0n;
    while (d <= 2n || d >= m3Crypto.CURVE_N - 1n) {
        const b = crypto.randomBytes(32);
        b[0] &= 0x1f;
        d = BigInt(`0x${b.toString('hex')}`);
    }
    const pt = m3Crypto.mulPoint(d, m3Crypto.CURVE_G);
    return m3Crypto.encodeX509PublicKey(pt).toString('base64');
}

function signAuthToken(user) {
    if (user.role === 'patient') {
        return jwt.sign({ patientId: user._id, hospitalId: user.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
    }
    return jwt.sign({ userId: user._id, hospitalId: user.hospitalId }, JWT_SECRET, { expiresIn: '1h' });
}

function httpJson(port, method, path, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const raw = body !== null ? JSON.stringify(body) : '';
        const hdrs = { ...headers };
        if (body !== null) {
            hdrs['Content-Type'] = 'application/json';
            hdrs['Content-Length'] = Buffer.byteLength(raw);
        }
        const req = origHttpRequest({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: hdrs,
        }, (res) => {
            let chunks = '';
            res.on('data', (c) => { chunks += c; });
            res.on('end', () => {
                let parsed = chunks;
                try { parsed = JSON.parse(chunks); } catch (_) {}
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(raw);
        req.end();
    });
}

// Chainable Mongoose query wrapper over an in-memory record/array
function makeQuery(resolver) {
    const q = {
        select() { return q; },
        sort() { return q; },
        limit(n) {
            const origResolve = resolver;
            resolver = async () => {
                const items = await origResolve();
                return Array.isArray(items) ? items.slice(0, n) : items;
            };
            return q;
        },
        lean() {
            const origResolve = resolver;
            resolver = async () => {
                const data = await origResolve();
                if (Array.isArray(data)) {
                    return data.map((d) => (d && typeof d.toObject === 'function' ? d.toObject() : d));
                }
                return data && typeof data.toObject === 'function' ? data.toObject() : data;
            };
            return q;
        },
        then(onFulfilled, onRejected) {
            return Promise.resolve().then(resolver).then(onFulfilled, onRejected);
        },
        catch(onRejected) {
            return Promise.resolve().then(resolver).catch(onRejected);
        },
    };
    return q;
}

function toCmpVal(v) {
    if (v instanceof Date) return v.getTime();
    return v;
}

function matchesFilter(doc, filter = {}) {
    if (!filter || typeof filter !== 'object') return true;
    for (const [k, v] of Object.entries(filter)) {
        if (k === '$or' && Array.isArray(v)) {
            if (!v.some((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        if (k === '$and' && Array.isArray(v)) {
            if (!v.every((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        if (k === '_id') {
            if (v && v.$in && Array.isArray(v.$in)) {
                if (!v.$in.map(String).includes(String(doc._id))) return false;
            } else if (String(doc._id) !== String(v)) {
                return false;
            }
            continue;
        }
        const actual = k.includes('.')
            ? k.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), doc)
            : doc[k];

        if (v === null) {
            if (actual !== null && actual !== undefined) return false;
            continue;
        }
        if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
            if ('$exists' in v) {
                const exists = actual !== undefined;
                if (Boolean(v.$exists) !== exists) return false;
                if (Object.keys(v).length === 1) continue;
            }
            if ('$ne' in v) {
                if (v.$ne === null ? (actual === null || actual === undefined) : actual === v.$ne) return false;
                if (Object.keys(v).length === 1) continue;
            }
            if ('$in' in v && Array.isArray(v.$in)) {
                if (!v.$in.map(String).includes(String(actual))) return false;
                continue;
            }
            if ('$nin' in v && Array.isArray(v.$nin)) {
                if (v.$nin.map(String).includes(String(actual))) return false;
                continue;
            }
            if ('$lt' in v) {
                if (actual === null || actual === undefined || !(toCmpVal(actual) < toCmpVal(v.$lt))) return false;
            }
            if ('$lte' in v) {
                if (actual === null || actual === undefined || !(toCmpVal(actual) <= toCmpVal(v.$lte))) return false;
            }
            if ('$gt' in v) {
                if (actual === null || actual === undefined || !(toCmpVal(actual) > toCmpVal(v.$gt))) return false;
            }
            if ('$gte' in v) {
                if (actual === null || actual === undefined || !(toCmpVal(actual) >= toCmpVal(v.$gte))) return false;
            }
            if ('$lt' in v || '$lte' in v || '$gt' in v || '$gte' in v || '$exists' in v || '$ne' in v) {
                continue;
            }
        }
        if (String(actual === undefined ? '' : actual) !== String(v === undefined ? '' : v)) {
            return false;
        }
    }
    return true;
}

function applyAtomicUpdate(doc, update = {}) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
        for (const [field, delta] of Object.entries(update.$inc)) {
            doc[field] = Number(doc[field] || 0) + Number(delta);
        }
    }
    if (update.$addToSet) {
        for (const [field, spec] of Object.entries(update.$addToSet)) {
            const arr = Array.isArray(doc[field]) ? doc[field] : [];
            const toAdd = spec && spec.$each ? spec.$each : [spec];
            for (const val of toAdd) {
                if (!arr.includes(val)) arr.push(val);
            }
            doc[field] = arr;
        }
    }
    return doc;
}

function attachInMemoryStore(Model) {
    const items = [];

    Model.prototype.save = async function saveMock() {
        const existingIdx = items.findIndex((i) => String(i._id) === String(this._id));
        if (!this.createdAt) this.createdAt = new Date();
        this.updatedAt = new Date();
        if (existingIdx >= 0) items[existingIdx] = this;
        else items.push(this);
        return this;
    };

    Model.findOne = (filter = {}) => makeQuery(() => items.find((i) => matchesFilter(i, filter)) || null);
    Model.findById = (id) => makeQuery(() => items.find((i) => String(i._id) === String(id)) || null);
    Model.find = (filter = {}) => makeQuery(() => items.filter((i) => matchesFilter(i, filter)));
    Model.countDocuments = async (filter = {}) => items.filter((i) => matchesFilter(i, filter)).length;

    Model.findOneAndUpdate = async (filter, update = {}, opts = {}) => {
        let doc = items.find((i) => matchesFilter(i, filter)) || null;
        if (!doc && opts.upsert) {
            const conflict = items.find((i) => (
                (filter.consentRequestId && i.consentRequestId === filter.consentRequestId) ||
                (filter.consentId && i.consentId === filter.consentId)
            ));
            if (conflict) {
                const dupErr = new Error('Duplicate key error');
                dupErr.code = 11000;
                throw dupErr;
            }
            doc = new Model(update.$setOnInsert || {});
            items.push(doc);
        }
        if (!doc) return null;
        return applyAtomicUpdate(doc, update);
    };

    Model.updateMany = async (filter = {}, update = {}) => {
        let modified = 0;
        for (const doc of items) {
            if (matchesFilter(doc, filter)) {
                applyAtomicUpdate(doc, update);
                modified += 1;
            }
        }
        return { modifiedCount: modified };
    };

    Model.updateOne = async (filter = {}, update = {}) => {
        const doc = items.find((i) => matchesFilter(i, filter));
        if (!doc) return { modifiedCount: 0 };
        applyAtomicUpdate(doc, update);
        return { modifiedCount: 1 };
    };

    return items;
}

async function main() {
    console.log('\n=== Medical365 ABDM HIE-CM v3 M3 Phase D Offline Regression Suite ===\n');

    // Fixtures
    const hospAId = new mongoose.Types.ObjectId();
    const hospBId = new mongoose.Types.ObjectId();
    const clinicCId = new mongoose.Types.ObjectId();

    const hospA = {
        _id: hospAId,
        name: 'Medical365 General Hospital A',
        clinicType: 'hospital',
        isActive: true,
        abdm: { enabled: true, hipId: 'HOSP_A_HIP', hiuId: 'HOSP_A_HIU' },
    };
    const hospB = {
        _id: hospBId,
        name: 'Medical365 Hospital B',
        clinicType: 'hospital',
        isActive: true,
        abdm: { enabled: true, hipId: 'HOSP_B_HIP', hiuId: 'HOSP_B_HIU' },
    };
    const clinicC = {
        _id: clinicCId,
        name: 'Care Clinic C',
        clinicType: 'clinic',
        isActive: true,
        abdm: { enabled: true, hipId: 'CLINIC_C_HIP', hiuId: 'CLINIC_C_HIU' },
    };
    const hospNoHiu = {
        _id: new mongoose.Types.ObjectId(),
        name: 'No HIU Facility',
        clinicType: 'hospital',
        isActive: true,
        abdm: { enabled: false, hipId: '', hiuId: '' },
    };

    const patientAId = new mongoose.Types.ObjectId();
    const patientBId = new mongoose.Types.ObjectId();
    const clinicPatCId = new mongoose.Types.ObjectId();

    const doctorA = {
        _id: new mongoose.Types.ObjectId(),
        name: 'Dr. Alice',
        role: 'doctor',
        hospitalId: hospAId,
        status: 'Active',
        isActive: true,
    };
    const doctorC = {
        _id: new mongoose.Types.ObjectId(),
        name: 'Dr. Clinic C',
        role: 'clinic doctor',
        hospitalId: clinicCId,
        status: 'Active',
        isActive: true,
    };
    const receptionistA = {
        _id: new mongoose.Types.ObjectId(),
        name: 'Front Desk R',
        role: 'receptionist',
        hospitalId: hospAId,
        status: 'Active',
        isActive: true,
    };
    const labTechA = {
        _id: new mongoose.Types.ObjectId(),
        name: 'Lab Tech L',
        role: 'lab technician',
        hospitalId: hospAId,
        status: 'Active',
        isActive: true,
    };
    const patientAuthAId = new mongoose.Types.ObjectId();
    const patientUserA = {
        _id: patientAuthAId,
        name: 'Patient A Auth',
        role: 'patient',
        hospitalId: hospAId,
        status: 'Active',
        linkedPatientProfileId: patientAId,
    };

    const hospitalUserA = {
        _id: patientAId,
        name: 'Patient A',
        role: 'patient',
        hospitalId: hospAId,
        patientId: 'PAT-A-1',
        uhid: 'UHID-A-1',
        isActive: true,
        abdm: { abhaAddress: 'patient.alpha@sbx', abhaStatus: 'verified' },
    };
    const hospitalUserB = {
        _id: patientBId,
        name: 'Patient B',
        role: 'patient',
        hospitalId: hospBId,
        patientId: 'PAT-B-1',
        uhid: 'UHID-B-1',
        isActive: true,
        abdm: { abhaAddress: 'patient.beta@sbx', abhaStatus: 'verified' },
    };
    const clinicPatientC = {
        _id: clinicPatCId,
        name: 'Clinic Patient C',
        clinicId: clinicCId,
        isActive: true,
        abdm: { abhaAddress: 'clinic.charlie@sbx', abhaStatus: 'verified' },
    };

    const hospitals = [hospA, hospB, clinicC, hospNoHiu];
    const users = [doctorA, doctorC, receptionistA, labTechA, hospitalUserA, hospitalUserB];
    const clinicPatients = [clinicPatientC];
    const patientAuths = [patientUserA];

    // Attach in-memory stores to all Mongoose models touched by M3-C / M3-D
    Hospital.findOne = (filter = {}) => makeQuery(() => hospitals.find((h) => matchesFilter(h, filter)) || null);
    Hospital.findById = (id) => makeQuery(() => hospitals.find((h) => String(h._id) === String(id)) || null);
    User.findOne = (filter = {}) => makeQuery(() => users.find((u) => matchesFilter(u, filter)) || null);
    User.findById = (id) => makeQuery(() => users.find((u) => String(u._id) === String(id)) || null);
    ClinicPatient.findOne = (filter = {}) => makeQuery(() => clinicPatients.find((p) => matchesFilter(p, filter)) || null);
    PatientAuth.findOne = (filter = {}) => makeQuery(() => patientAuths.find((p) => matchesFilter(p, filter)) || null);
    PatientAuth.findById = (id) => makeQuery(() => patientAuths.find((p) => String(p._id) === String(id)) || null);
    Role.findOne = (filter = {}) => makeQuery(() => {
        const rawName = filter && filter.name;
        const nameRegex = rawName && rawName.$regex ? rawName.$regex : null;
        const allRoles = [
            { _id: new mongoose.Types.ObjectId(), name: 'doctor', permissions: [], hospitalId: hospAId },
            { _id: new mongoose.Types.ObjectId(), name: 'clinic doctor', permissions: [], hospitalId: clinicCId },
            { _id: new mongoose.Types.ObjectId(), name: 'receptionist', permissions: [], hospitalId: hospAId },
            { _id: new mongoose.Types.ObjectId(), name: 'lab technician', permissions: [], hospitalId: hospAId },
        ];
        return allRoles.find((r) => !nameRegex || nameRegex.test(r.name)) || null;
    });
    Role.findById = () => makeQuery(() => null);
    User.updateOne = async () => ({ modifiedCount: 0 });

    const consentReqStore = attachInMemoryStore(AbdmM3ConsentRequest);
    const consentArtStore = attachInMemoryStore(AbdmM3ConsentArtefact);
    const hiReqStore = attachInMemoryStore(AbdmM3HealthInfoRequest);
    const pushTxnStore = attachInMemoryStore(AbdmM3DataPushTxn);
    const auditStore = attachInMemoryStore(AbdmM3AuditEvent);
    AbdmM3RetrievedRecord.countDocuments = async () => 0;
    AbdmM3AuditEvent.recordEvent = async (payload) => {
        const doc = new AbdmM3AuditEvent({ ...payload, occurredAt: new Date() });
        await doc.save();
        return doc;
    };

    // Mock abdmClient.call(method, url, opts) to trap all Gateway HTTP calls cleanly
    let gatewayCallLog = [];
    let gatewayCallBehavior = async (_method, _url, opts) => ({
        status: 202,
        data: { status: 'ACCEPTED', requestId: opts && opts.correlationId },
    });
    abdmClient.call = async (method, url, opts) => {
        gatewayCallLog.push({ method, url, ...(opts || {}) });
        return gatewayCallBehavior(method, url, opts);
    };

    function resetRuntime() {
        consentReqStore.length = 0;
        consentArtStore.length = 0;
        hiReqStore.length = 0;
        pushTxnStore.length = 0;
        auditStore.length = 0;
        gatewayCallLog = [];
        gatewayCallBehavior = async (_method, _url, opts) => ({
            status: 202,
            data: { status: 'ACCEPTED', requestId: opts && opts.correlationId },
        });
    }

    function validConsentPayload(overrides = {}) {
        const now = Date.now();
        return {
            patientId: String(patientAId),
            patientAbhaAddress: 'patient.alpha@sbx',
            hipId: 'EXTERNAL_HIP_1',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription', 'DiagnosticReport'],
            requester: {
                name: 'Dr. Alice',
                identifier: { type: 'NMC', value: 'NMC-998877', system: 'https://www.nmc.org.in' },
            },
            permission: {
                accessMode: 'VIEW',
                dateRange: {
                    from: new Date(now - 30 * 86400000).toISOString(),
                    to: new Date(now - 1000).toISOString(),
                },
                dataEraseAt: new Date(now + 30 * 86400000).toISOString(),
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
            ...overrides,
        };
    }

    await runTest('M3D-CONSENT-01', 'Validates consent fields, purpose, hiTypes, dates, ABHA link match, and mandatory REGNO/NMC registration', async () => {
        resetRuntime();

        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({
                    requester: { name: 'Dr. Alice', identifier: { type: 'PAN', value: 'ABCDE1234F' } },
                }),
            }),
            (err) => err.status === 400 && /REGNO|NMC/i.test(err.message)
        );

        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({
                    requester: { name: 'Dr. Alice' },
                }),
            }),
            (err) => err.status === 400 && /REGNO|NMC|registration number|identifier/i.test(err.message)
        );

        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({ patientAbhaAddress: 'different.user@sbx' }),
            }),
            (err) => err.status === 409 && err.code === 'PATIENT_ABHA_MISMATCH'
        );

        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({
                    purpose: { code: 'CAREMGT' },
                    hiTypes: ['Invoice'],
                    allowInvoice: false,
                }),
            }),
            (err) => err.status === 400 && /Invoice/i.test(err.message)
        );

        assert.strictEqual(gatewayCallLog.length, 0, 'Validation failures must never invoke Gateway');
    });

    await runTest('M3D-CONSENT-02', 'Enforces tenant isolation and User vs ClinicPatient resolution across hospital and simple clinic', async () => {
        resetRuntime();

        // Cross-tenant patient denied
        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({ patientId: String(patientBId), patientAbhaAddress: 'patient.beta@sbx' }),
            }),
            (err) => err.status === 404 && err.code === 'PATIENT_NOT_FOUND_IN_TENANT'
        );

        // Model mismatch denied for hospital
        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload({ patientModel: 'ClinicPatient' }),
            }),
            (err) => err.status === 400 && err.code === 'PATIENT_MODEL_MISMATCH'
        );

        // Hospital without HIU ID rejected when default HIU fallback is absent
        const origDefaultHiu = m3Config.defaultHiuId;
        const origEnvHiu = process.env.ABDM_HIU_ID;
        m3Config.defaultHiuId = '';
        delete process.env.ABDM_HIU_ID;
        try {
            await assert.rejects(
                () => m3Consent.createConsentRequest({
                    hospitalId: hospNoHiu._id,
                    actorUserId: doctorA._id,
                    actorRole: 'doctor',
                    payload: validConsentPayload(),
                }),
                (err) => err.status === 400 && err.code === 'MISSING_HIU_ID'
            );
        } finally {
            m3Config.defaultHiuId = origDefaultHiu;
            if (origEnvHiu !== undefined) process.env.ABDM_HIU_ID = origEnvHiu;
        }

        // Simple Clinic resolves ClinicPatient properly
        const res = await m3Consent.createConsentRequest({
            hospitalId: clinicCId,
            actorUserId: doctorC._id,
            actorRole: 'clinic doctor',
            payload: validConsentPayload({
                patientId: String(clinicPatCId),
                patientAbhaAddress: 'clinic.charlie@sbx',
            }),
        });
        assert.strictEqual(res.consentRequest.patientModel, 'ClinicPatient');
        assert.strictEqual(res.consentRequest.hiuId, 'CLINIC_C_HIU');
        assert.strictEqual(res.consentRequest.patientAbhaAddress, 'c***e@sbx');
    });

    await runTest('M3D-CONSENT-03', 'Persists INITIATED with unique REQUEST-ID before Gateway init and preserves correlation on timeout', async () => {
        resetRuntime();

        let savedDuringGatewayCall = null;
        gatewayCallBehavior = async () => {
            savedDuringGatewayCall = consentReqStore.length;
            const timeoutErr = new Error('Gateway timeout');
            timeoutErr.code = 'ETIMEDOUT';
            throw timeoutErr;
        };

        await assert.rejects(
            () => m3Consent.createConsentRequest({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: validConsentPayload(),
            }),
            (err) => err.status === 504 && err.code === 'ETIMEDOUT' && Boolean(err.details && err.details.requestId)
        );

        assert.strictEqual(savedDuringGatewayCall, 1, 'Consent request MUST be persisted BEFORE calling Gateway');
        assert.strictEqual(consentReqStore[0].status, 'INITIATED', 'Timeout preserves INITIATED state for correlation recovery');
        assert.ok(consentReqStore[0].requestId, 'Unique requestId correlation preserved');

        // Late on-init callback recovers via requestId and moves to REQUESTED
        await m3Callbacks.onConsentInit({
            hiuId: 'HOSP_A_HIU',
            body: {
                response: { requestId: consentReqStore[0].requestId },
                consentRequest: { id: 'gw-consent-req-recovered' },
            },
        });
        assert.strictEqual(consentReqStore[0].status, 'REQUESTED');
        assert.strictEqual(consentReqStore[0].consentRequestId, 'gw-consent-req-recovered');
    });

    await runTest('M3D-CB-MONO-01', 'Enforces monotonic consent transitions and propagates REVOKED/EXPIRED to artefacts and HI requests', async () => {
        resetRuntime();

        const created = await m3Consent.createConsentRequest({
            hospitalId: hospAId,
            actorUserId: doctorA._id,
            actorRole: 'doctor',
            payload: validConsentPayload(),
        });

        await m3Callbacks.onConsentInit({
            hiuId: 'HOSP_A_HIU',
            body: {
                response: { requestId: created.requestId },
                consentRequest: { id: 'cr-mono-1' },
            },
        });

        const artGrantedId = 'art-mono-1';
        await m3Callbacks.onConsentHiuNotify({
            hiuId: 'HOSP_A_HIU',
            body: {
                notification: {
                    consentRequestId: 'cr-mono-1',
                    status: 'GRANTED',
                    consentArtefacts: [{ id: artGrantedId }],
                },
            },
        });
        assert.strictEqual(consentReqStore[0].status, 'GRANTED');
        assert.strictEqual(consentArtStore.length, 1);

        // Add in-flight HealthInfoRequest referencing this artefact
        const activeHiReq = new AbdmM3HealthInfoRequest({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentArtefactRef: consentArtStore[0]._id,
            consentId: artGrantedId,
            hiuId: 'HOSP_A_HIU',
            requestId: 'hi-req-active-1',
            dateRange: { from: new Date(Date.now() - 86400000), to: new Date() },
            dataPushUrl: 'https://hms.example.org/api/abdm/m3/data-push',
            status: 'STAGED_UNVERIFIED',
        });
        await activeHiReq.save();

        // Stale REQUESTED/onConsentInit must NOT regress GRANTED
        await m3Callbacks.onConsentStatus({
            hiuId: 'HOSP_A_HIU',
            body: { consentRequest: { id: 'cr-mono-1', status: 'REQUESTED' } },
        });
        assert.strictEqual(consentReqStore[0].status, 'GRANTED');

        // Transition to REVOKED -> irreversible and cascades to artefact & in-flight HI requests
        await m3Callbacks.onConsentHiuNotify({
            hiuId: 'HOSP_A_HIU',
            body: {
                notification: {
                    consentRequestId: 'cr-mono-1',
                    status: 'REVOKED',
                    consentArtefacts: [{ id: artGrantedId }],
                },
            },
        });
        assert.strictEqual(consentReqStore[0].status, 'REVOKED');
        assert.strictEqual(consentArtStore[0].status, 'REVOKED');

        await m3Callbacks.onConsentStatus({
            hiuId: 'HOSP_A_HIU',
            body: { consentRequest: { id: 'cr-mono-1', status: 'REVOKED' } },
        });
        assert.strictEqual(activeHiReq.status, 'FAILED');
        assert.strictEqual(activeHiReq.errorCode, 'CONSENT_REVOKED');

        // Duplicate late GRANTED notification must NEVER revive REVOKED consent/artefact
        await m3Callbacks.onConsentHiuNotify({
            hiuId: 'HOSP_A_HIU',
            body: {
                notification: {
                    consentRequestId: 'cr-mono-1',
                    status: 'GRANTED',
                    consentArtefacts: [{ id: artGrantedId }],
                },
            },
        });
        assert.strictEqual(consentReqStore[0].status, 'REVOKED', 'REVOKED consent must never revert to GRANTED');
        assert.strictEqual(consentArtStore[0].status, 'REVOKED', 'REVOKED artefact must never revert to GRANTED');
    });

    await runTest('M3D-ARTEFACT-01', 'Fetches only GRANTED active artefacts, keeps encrypted blob select:false, and does not invent CM signature crypto', async () => {
        resetRuntime();

        const futureErase = new Date(Date.now() + 10 * 86400000);
        const grantedArt = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            patientAbhaAddress: 'patient.alpha@sbx',
            consentId: 'art-valid-fetch-1',
            consentRequestId: 'cr-valid-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_EXT_1', name: 'Apollo HIP' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription', 'DiagnosticReport'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(Date.now() - 10 * 86400000), to: new Date() },
                dataEraseAt: futureErase,
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
        });
        await grantedArt.save();

        const revokedArt = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-revoked-fetch-1',
            hiuId: 'HOSP_A_HIU',
            status: 'REVOKED',
            permission: { dataEraseAt: futureErase },
        });
        await revokedArt.save();

        await assert.rejects(
            () => m3Consent.fetchConsentArtefactDetail({
                hospitalId: hospAId,
                consentId: 'art-revoked-fetch-1',
                actorUserId: doctorA._id,
                actorRole: 'doctor',
            }),
            (err) => err.status === 403 && err.code === 'CONSENT_NOT_ACTIVE'
        );

        const fetchRes = await m3Consent.fetchConsentArtefactDetail({
            hospitalId: hospAId,
            consentId: 'art-valid-fetch-1',
            actorUserId: doctorA._id,
            actorRole: 'doctor',
        });
        assert.strictEqual(fetchRes.gatewayStatus, 202);
        assert.ok(String(gatewayCallLog[0].url || '').endsWith('/consent/v3/fetch'));

        // Simulate Gateway /consent/v3/on-fetch storing signed payload encrypted
        await m3Callbacks.onConsentFetch({
            hiuId: 'HOSP_A_HIU',
            body: {
                consent: {
                    status: 'GRANTED',
                    consentDetail: {
                        consentId: 'art-valid-fetch-1',
                        consentRequestId: 'cr-valid-1',
                        patient: { id: 'patient.alpha@sbx' },
                        hip: { id: 'HIP_EXT_1', name: 'Apollo HIP' },
                        careContexts: [{ patientReference: 'P1', careContextReference: 'CC-OPD-1' }],
                        hiTypes: ['Prescription', 'DiagnosticReport'],
                        permission: {
                            accessMode: 'VIEW',
                            dateRange: {
                                from: new Date(Date.now() - 10 * 86400000).toISOString(),
                                to: new Date().toISOString(),
                            },
                            dataEraseAt: futureErase.toISOString(),
                            frequency: { unit: 'DAY', value: 1, repeats: 1 },
                        },
                    },
                    signature: 'base64-cm-jws-signature-placeholder',
                },
            },
        });

        assert.strictEqual(grantedArt.signaturePresent, true);
        assert.strictEqual(grantedArt.signatureVerificationStatus, 'UNVERIFIED_PENDING_SANDBOX_LOCK');
        const safeJson = grantedArt.toJSON();
        assert.strictEqual(safeJson.rawArtefactEncrypted, undefined, 'toJSON must NEVER leak encrypted artefact');
        assert.strictEqual(safeJson.artefactSignature, undefined, 'toJSON must NEVER leak raw signature blob');
    });

    await runTest('M3D-HI-01', 'Validates HI request eligibility (status, dateRange, hiTypes subset, accessMode, dataEraseAt, HIP/careContexts)', async () => {
        resetRuntime();
        const now = Date.now();
        const grantedFrom = new Date(now - 20 * 86400000);
        const grantedTo = new Date(now - 1000);
        const eraseAt = new Date(now + 10 * 86400000);

        const art = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-elig-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_CONSENTED_1', name: 'HIP 1' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            careContexts: [{ patientReference: 'P1', careContextReference: 'CC-1' }],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: grantedFrom, to: grantedTo },
                dataEraseAt: eraseAt,
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
        });
        await art.save();

        // Wrong HIP rejected
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-elig-1', hipId: 'OTHER_HIP' },
            }),
            (err) => err.status === 403 && err.code === 'HIP_ID_MISMATCH'
        );

        // Unconsented HI type rejected
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-elig-1', requestedHiTypes: ['DiagnosticReport'] },
            }),
            (err) => err.status === 403 && err.code === 'UNCONSENTED_HI_TYPE'
        );

        // Date range outside artefact rejected
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: {
                    consentId: 'art-elig-1',
                    dateRange: { from: new Date(now - 40 * 86400000).toISOString(), to: grantedTo.toISOString() },
                },
            }),
            (err) => err.status === 403 && err.code === 'HI_DATE_RANGE_EXCEEDED'
        );

        // Unconsented careContext rejected
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-elig-1', careContextReferences: ['CC-UNAUTHORIZED'] },
            }),
            (err) => err.status === 403 && err.code === 'UNAUTHORIZED_CARE_CONTEXT'
        );

        // STORE/QUERY check: QUERY mode cannot perform HI transfer
        art.permission.accessMode = 'QUERY';
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-elig-1' },
            }),
            (err) => err.status === 403 && err.code === 'UNSUPPORTED_ACCESS_MODE_FOR_TRANSFER'
        );
    });

    await runTest('M3D-HI-CRYPTO-GATE-01', 'Fails closed with 503 M3E_CRYPTO_BLOCKED by default, sends ZERO fake keys or Gateway calls', async () => {
        resetRuntime();
        const now = Date.now();
        const art = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-crypto-gate-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_1', name: 'HIP 1' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + 10 * 86400000),
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
        });
        await art.save();

        // Caller-supplied keyMaterial rejected up-front (400 CLIENT_KEYMATERIAL_NOT_ALLOWED)
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: {
                    consentId: 'art-crypto-gate-1',
                    keyMaterial: {
                        cryptoAlg: 'ECDH',
                        curve: 'Curve25519',
                        dhPublicKey: { expiry: new Date(now + 3600000).toISOString(), parameters: 'Curve25519/32byte random key', keyValue: buildWei25519SpkiBase64() },
                        nonce: crypto.randomBytes(32).toString('base64'),
                    },
                },
            }),
            (err) => err.status === 400 && err.code === 'CLIENT_KEYMATERIAL_NOT_ALLOWED'
        );

        // Normal server call fails closed 503 M3E_CRYPTO_BLOCKED when ABDM_M3_FIDELIUS_ENABLED=false
        const prevFideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;
        try {
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            await assert.rejects(
                () => m3DataFlow.requestHealthInfoTransfer({
                    hospitalId: hospAId,
                    actorUserId: doctorA._id,
                    actorRole: 'doctor',
                    payload: {
                        consentId: 'art-crypto-gate-1',
                    },
                }),
                (err) => err.status === 503 && err.code === 'M3E_CRYPTO_BLOCKED'
            );

            assert.strictEqual(gatewayCallLog.length, 0, 'Must NEVER call Gateway /health-information/cm/request while M3-E is BLOCKED/disabled');
            assert.strictEqual(hiReqStore.length, 0, 'Must not persist orphaned HI requests when crypto gate blocks');
            assert.ok(auditStore.some((e) => e.action === 'HI_REQUEST_BLOCKED_M3E' && e.outcome === 'DENIED'));
        } finally {
            if (prevFideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = prevFideliusFlag;
        }

        // With M3-E enabled, default internal Curve25519 provider succeeds cleanly without caller override (on fresh consent within frequency limit)
        const art2 = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-crypto-gate-2',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_1', name: 'HIP 1' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + 10 * 86400000),
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
        });
        await art2.save();

        const m3eRes = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: hospAId,
            actorUserId: doctorA._id,
            actorRole: 'doctor',
            payload: { consentId: 'art-crypto-gate-2' },
        });
        assert.strictEqual(m3eRes.healthInfoRequest.status, 'REQUESTED');
        assert.strictEqual(gatewayCallLog.length, 1);

        // Unverified custom cryptoProvider lacking isVerifiedFidelius=true must ALSO fail closed
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-crypto-gate-1' },
                cryptoProvider: {
                    isVerifiedFidelius: false,
                    generateEphemeralKeyMaterial: async () => ({}),
                },
            }),
            (err) => err.status === 503 && err.code === 'M3E_CRYPTO_BLOCKED'
        );
    });

    await runTest('M3D-HI-FLOW-01', 'Injected verified M3-E provider persists key vault, invokes Gateway, tracks detail, fails receipt prep closed', async () => {
        resetRuntime();
        const now = Date.now();
        const eraseAt = new Date(now + 10 * 86400000);
        const art = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-flow-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_EXT_FLOW', name: 'Flow HIP' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription', 'DiagnosticReport'],
            careContexts: [{ patientReference: 'P1', careContextReference: 'CC-FLOW-1' }],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: eraseAt,
                frequency: { unit: 'DAY', value: 1, repeats: 1 },
            },
        });
        await art.save();

        const verifiedTestProvider = {
            isVerifiedFidelius: true,
            verifiedByHarness: true,
            async generateEphemeralKeyMaterial({ now: refNow }) {
                return m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60, now: refNow });
            },
        };

        const res = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: hospAId,
            actorUserId: doctorA._id,
            actorRole: 'doctor',
            payload: {
                consentId: 'art-flow-1',
                requestedHiTypes: ['Prescription'],
                careContextReferences: ['CC-FLOW-1'],
            },
            cryptoProvider: verifiedTestProvider,
        });

        assert.strictEqual(gatewayCallLog.length, 1);
        assert.ok(String(gatewayCallLog[0].url || '').endsWith('/data-flow/v3/health-information/request'));
        assert.strictEqual(res.healthInfoRequest.status, 'REQUESTED', 'Never marks RECEIVED on submission');

        const vaultDoc = pushTxnStore.find((d) => d.recordType === 'EPHEMERAL_KEY_VAULT');
        assert.ok(vaultDoc, 'EPHEMERAL_KEY_VAULT persisted');
        assert.strictEqual(vaultDoc.toJSON().encryptedPrivateKey, undefined, 'Vault JSON must redact encryptedPrivateKey');
        assert.strictEqual(vaultDoc.toJSON().receiverNonceEncrypted, undefined, 'Vault JSON must redact receiverNonceEncrypted');

        // ACK callback gives transactionId but never marks RECEIVED
        await m3Callbacks.onHealthInfoHiuRequest({
            hiuId: 'HOSP_A_HIU',
            body: {
                response: { requestId: res.requestId },
                hiRequest: { transactionId: 'txn-flow-1', sessionStatus: 'ACKNOWLEDGED' },
            },
        });
        assert.strictEqual(hiReqStore[0].status, 'ACKNOWLEDGED');
        assert.strictEqual(hiReqStore[0].transactionId, 'txn-flow-1');

        const detail = await m3DataFlow.getHealthInfoRequestDetail({
            hospitalId: hospAId,
            requestIdOrId: 'txn-flow-1',
        });
        assert.strictEqual(detail.request.status, 'ACKNOWLEDGED');
        assert.deepStrictEqual(detail.request.requestedHiTypes, ['Prescription']);
        assert.strictEqual(detail.request.hip.id, 'HIP_EXT_FLOW');

        // Receipt prep must fail closed: 409 NO_VERIFIED_RECORDS_FOR_RECEIPT before M3-F, and 503 M3E_RECEIPT_NOT_AUTHORIZED when M3-E disabled
        await assert.rejects(
            () => m3DataFlow.prepareHealthInfoReceiptNotification({
                hospitalId: hospAId,
                transactionId: 'txn-flow-1',
                actorUserId: doctorA._id,
                actorRole: 'doctor',
            }),
            (err) => err.status === 409 && err.code === 'NO_VERIFIED_RECORDS_FOR_RECEIPT'
        );
        const prevFidelius = process.env.ABDM_M3_FIDELIUS_ENABLED;
        try {
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            await assert.rejects(
                () => m3DataFlow.prepareHealthInfoReceiptNotification({
                    hospitalId: hospAId,
                    transactionId: 'txn-flow-1',
                    actorUserId: doctorA._id,
                    actorRole: 'doctor',
                }),
                (err) => err.status === 503 && err.code === 'M3E_RECEIPT_NOT_AUTHORIZED'
            );
        } finally {
            if (prevFidelius === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
            else process.env.ABDM_M3_FIDELIUS_ENABLED = prevFidelius;
        }
    });

    await runTest('M3D-HTTP-01', 'Full Express /api/abdm/m3 routes enforce RBAC, patient ownership, fail-closed crypto gate, and audit redaction', async () => {
        resetRuntime();

        const app = express();
        app.use(express.json());
        app.use('/api/abdm/m3', m3Routes.m3Router);

        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = server.address().port;

        try {
            const docToken = signAuthToken(doctorA);
            const recToken = signAuthToken(receptionistA);
            const labToken = signAuthToken(labTechA);
            const patToken = signAuthToken(patientUserA);

            // Non-clinical roles rejected
            const recPost = await httpJson(port, 'POST', '/api/abdm/m3/consents', validConsentPayload(), {
                Authorization: `Bearer ${recToken}`,
            });
            assert.strictEqual(recPost.status, 403);

            const labPost = await httpJson(port, 'POST', '/api/abdm/m3/consents', validConsentPayload(), {
                Authorization: `Bearer ${labToken}`,
            });
            assert.strictEqual(labPost.status, 403);

            const patPost = await httpJson(port, 'POST', '/api/abdm/m3/consents', validConsentPayload(), {
                Authorization: `Bearer ${patToken}`,
            });
            assert.strictEqual(patPost.status, 403);

            // Doctor creates consent cleanly over HTTP
            const createRes = await httpJson(port, 'POST', '/api/abdm/m3/consents', validConsentPayload(), {
                Authorization: `Bearer ${docToken}`,
            });
            assert.strictEqual(createRes.status, 202);
            const reqId = createRes.body.data.requestId;

            // Patient omitting patientId fails closed
            const patNoParam = await httpJson(port, 'GET', `/api/abdm/m3/consents/${reqId}`, null, {
                Authorization: `Bearer ${patToken}`,
            });
            assert.strictEqual(patNoParam.status, 403);

            // Patient with own linked patientId succeeds
            const patOwnRes = await httpJson(
                port,
                'GET',
                `/api/abdm/m3/consents/${reqId}?patientId=${String(patientAId)}`,
                null,
                { Authorization: `Bearer ${patToken}` }
            );
            assert.strictEqual(patOwnRes.status, 200);
            assert.strictEqual(patOwnRes.body.data.consentRequest.patientAbhaAddress, 'p***a@sbx');

            // Simulate GRANTED artefact + HI request blocked 503 M3E_CRYPTO_BLOCKED over HTTP
            const futureErase = new Date(Date.now() + 86400000);
            await (new AbdmM3ConsentArtefact({
                hospitalId: hospAId,
                patientId: patientAId,
                patientModel: 'User',
                consentId: 'art-http-1',
                hiuId: 'HOSP_A_HIU',
                status: 'GRANTED',
                purpose: { code: 'CAREMGT' },
                hiTypes: ['Prescription'],
                permission: {
                    accessMode: 'VIEW',
                    dateRange: { from: new Date(Date.now() - 86400000), to: new Date() },
                    dataEraseAt: futureErase,
                    frequency: { unit: 'DAY', value: 1, repeats: 1 },
                },
            })).save();

            const prevFideliusHttp = process.env.ABDM_M3_FIDELIUS_ENABLED;
            try {
                process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
                const hiResBlocked = await httpJson(port, 'POST', '/api/abdm/m3/health-info/request', {
                    consentId: 'art-http-1',
                }, { Authorization: `Bearer ${docToken}` });
                assert.strictEqual(hiResBlocked.status, 503);
                assert.strictEqual(hiResBlocked.body.code, 'M3E_CRYPTO_BLOCKED');
            } finally {
                if (prevFideliusHttp === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
                else process.env.ABDM_M3_FIDELIUS_ENABLED = prevFideliusHttp;
            }

            const hiResOk = await httpJson(port, 'POST', '/api/abdm/m3/health-info/request', {
                consentId: 'art-http-1',
            }, { Authorization: `Bearer ${docToken}` });
            assert.strictEqual(hiResOk.status, 202);
            assert.strictEqual(hiResOk.body.data.healthInfoRequest.status, 'REQUESTED');

            // Verify audit string sanitizer strips Bearer / secrets / Aadhaar
            const dirty = 'Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb clientSecret="top_secret_123" aadhaar=123456789012';
            const cleaned = AbdmM3AuditEvent.sanitizeAuditString(dirty, 200);
            assert.ok(!cleaned.includes('top_secret_123'), 'Sanitizer must strip secret values');
            assert.ok(!cleaned.includes('123456789012'), 'Sanitizer must strip 12-digit Aadhaar');
            assert.ok(!cleaned.includes('eyJhbGci'), 'Sanitizer must strip JWT tokens');
        } finally {
            await new Promise((r) => server.close(r));
        }
    });

    await runTest('M3D-CONC-01', 'HIGH-CONC-01: Concurrent GRANTED vs REVOKED/EXPIRED/DENIED callbacks never create active GRANTED artefacts', async () => {
        resetRuntime();
        const mkReqDoc = (crId, reqId) => new AbdmM3ConsentRequest({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            patientAbhaAddress: 'pat@sbx',
            hiuId: 'HOSP_A_HIU',
            requestId: reqId,
            consentRequestId: crId,
            status: 'REQUESTED',
            requester: { name: 'Dr A', identifier: { type: 'REGNO', value: 'NMC-1' } },
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(Date.now() - 86400000), to: new Date() },
                dataEraseAt: new Date(Date.now() + 86400000),
                frequency: { unit: 'DAY', value: 1, repeats: 0 },
            },
        });

        // Race 1: REVOKED wins ConsentRequest atomic transition while GRANTED still holds stale in-memory REQUESTED
        await mkReqDoc('cr-race-1', 'req-race-1').save();
        const realCRFindOneAndUpd = AbdmM3ConsentRequest.findOneAndUpdate;
        let injectedRevokeOnce = false;
        AbdmM3ConsentRequest.findOneAndUpdate = async function raceWrapper(filter, update, opts) {
            if (!injectedRevokeOnce && update && update.$set && update.$set.status === 'GRANTED') {
                injectedRevokeOnce = true;
                // Concurrent REVOKED executes atomically first
                AbdmM3ConsentRequest.findOneAndUpdate = realCRFindOneAndUpd;
                await m3Callbacks.onConsentHiuNotify({
                    hiuId: 'HOSP_A_HIU',
                    autoAck: false,
                    body: { notification: { consentRequestId: 'cr-race-1', status: 'REVOKED', consentArtefacts: [{ id: 'art-race-1' }] } },
                });
            }
            return realCRFindOneAndUpd.call(this, filter, update, opts);
        };
        try {
            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'HOSP_A_HIU',
                autoAck: false,
                body: { notification: { consentRequestId: 'cr-race-1', status: 'GRANTED', consentArtefacts: [{ id: 'art-race-1' }] } },
            });
        } finally {
            AbdmM3ConsentRequest.findOneAndUpdate = realCRFindOneAndUpd;
        }
        assert.strictEqual(consentReqStore.find((r) => r.consentRequestId === 'cr-race-1').status, 'REVOKED');
        const race1Art = consentArtStore.find((a) => a.consentId === 'art-race-1');
        assert.strictEqual(race1Art ? race1Art.status : 'ABSENT', race1Art ? 'REVOKED' : 'ABSENT');
        assert.notStrictEqual(race1Art && race1Art.status, 'GRANTED', 'Must NEVER create a GRANTED artefact after concurrent REVOKED');

        // Race 2: GRANTED wins ConsentRequest update first, then REVOKED (even without artefactIds!) lands right before artefact upsert
        await mkReqDoc('cr-race-2', 'req-race-2').save();
        const realArtFindOneAndUpd = AbdmM3ConsentArtefact.findOneAndUpdate;
        let injectedPreUpsertRevoke = false;
        AbdmM3ConsentArtefact.findOneAndUpdate = async function artRaceWrapper(filter, update, opts) {
            if (!injectedPreUpsertRevoke && filter && filter.consentId === 'art-race-2') {
                injectedPreUpsertRevoke = true;
                AbdmM3ConsentArtefact.findOneAndUpdate = realArtFindOneAndUpd;
                await m3Callbacks.onConsentHiuNotify({
                    hiuId: 'HOSP_A_HIU',
                    autoAck: false,
                    body: { notification: { consentRequestId: 'cr-race-2', status: 'REVOKED', consentArtefacts: [] } },
                });
            }
            return realArtFindOneAndUpd.call(this, filter, update, opts);
        };
        try {
            await m3Callbacks.onConsentHiuNotify({
                hiuId: 'HOSP_A_HIU',
                autoAck: false,
                body: { notification: { consentRequestId: 'cr-race-2', status: 'GRANTED', consentArtefacts: [{ id: 'art-race-2' }] } },
            });
        } finally {
            AbdmM3ConsentArtefact.findOneAndUpdate = realArtFindOneAndUpd;
        }
        assert.strictEqual(consentReqStore.find((r) => r.consentRequestId === 'cr-race-2').status, 'REVOKED');
        const race2Art = consentArtStore.find((a) => a.consentId === 'art-race-2');
        assert.ok(!race2Art || race2Art.status === 'REVOKED', 'Pre-upsert/post-upsert barrier must prevent active GRANTED artefact');

        // Race 3: Concurrent GRANTED vs EXPIRED and delayed GRANTED after DENIED never leave GRANTED artefact
        await mkReqDoc('cr-race-exp', 'req-race-exp').save();
        await Promise.all([
            m3Callbacks.onConsentHiuNotify({ hiuId: 'HOSP_A_HIU', autoAck: false, body: { notification: { consentRequestId: 'cr-race-exp', status: 'EXPIRED', consentArtefacts: [{ id: 'art-race-exp' }] } } }),
            m3Callbacks.onConsentHiuNotify({ hiuId: 'HOSP_A_HIU', autoAck: false, body: { notification: { consentRequestId: 'cr-race-exp', status: 'GRANTED', consentArtefacts: [{ id: 'art-race-exp' }] } } }),
        ]);
        const expReq = consentReqStore.find((r) => r.consentRequestId === 'cr-race-exp');
        const expArt = consentArtStore.find((a) => a.consentId === 'art-race-exp');
        assert.strictEqual(expReq.status, 'EXPIRED');
        assert.ok(!expArt || expArt.status === 'EXPIRED', 'EXPIRED must never yield active GRANTED artefact');

        await mkReqDoc('cr-race-den', 'req-race-den').save();
        await m3Callbacks.onConsentHiuNotify({ hiuId: 'HOSP_A_HIU', autoAck: false, body: { notification: { consentRequestId: 'cr-race-den', status: 'DENIED', consentArtefacts: [] } } });
        await m3Callbacks.onConsentHiuNotify({ hiuId: 'HOSP_A_HIU', autoAck: false, body: { notification: { consentRequestId: 'cr-race-den', status: 'GRANTED', consentArtefacts: [{ id: 'art-race-den' }] } } });
        assert.strictEqual(consentReqStore.find((r) => r.consentRequestId === 'cr-race-den').status, 'DENIED');
        assert.strictEqual(consentArtStore.some((a) => a.consentId === 'art-race-den' && a.status === 'GRANTED'), false);
    });

    await runTest('M3D-HI-QUOTA-01', 'MED-CONC-02: Atomic HI frequency quota & cooldown reservation blocks concurrent bursts and rolls back on permanent failure', async () => {
        resetRuntime();
        const now = Date.now();
        const art = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-quota-conc-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_Q_1', name: 'Quota HIP' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            careContexts: [{ patientReference: 'P1', careContextReference: 'CC-Q1' }],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + 10 * 86400000),
                frequency: { unit: 'HOUR', value: 1, repeats: 0 },
            },
        });
        await art.save();

        // Fire 5 concurrent HI requests simultaneously against repeats=0 (max 1 fetch)
        const settled = await Promise.allSettled(
            Array.from({ length: 5 }, () => m3DataFlow.requestHealthInfoTransfer({
                hospitalId: hospAId,
                actorUserId: doctorA._id,
                actorRole: 'doctor',
                payload: { consentId: 'art-quota-conc-1', careContextReferences: ['CC-Q1'] },
            }))
        );
        const fulfilled = settled.filter((r) => r.status === 'fulfilled');
        const rejected = settled.filter((r) => r.status === 'rejected');
        assert.strictEqual(fulfilled.length, 1, 'Exactly 1 concurrent HI request must win atomic quota reservation');
        assert.strictEqual(rejected.length, 4, 'All 4 overflowing concurrent calls must be rejected');
        assert.strictEqual(gatewayCallLog.length, 1);
        assert.strictEqual(hiReqStore.length, 1);
        assert.strictEqual(art.activeFetchCount, 1);

        // Cooldown test when repeats=1 (max 2 fetches, 1 HOUR cooldown)
        const artCool = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-quota-cool-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_Q_1', name: 'Quota HIP' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            careContexts: [{ patientReference: 'P1', careContextReference: 'CC-Q2' }],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + 10 * 86400000),
                frequency: { unit: 'HOUR', value: 1, repeats: 1 },
            },
        });
        await artCool.save();
        const coolBurst = await Promise.allSettled([
            m3DataFlow.requestHealthInfoTransfer({ hospitalId: hospAId, actorUserId: doctorA._id, actorRole: 'doctor', payload: { consentId: 'art-quota-cool-1' } }),
            m3DataFlow.requestHealthInfoTransfer({ hospitalId: hospAId, actorUserId: doctorA._id, actorRole: 'doctor', payload: { consentId: 'art-quota-cool-1' } }),
        ]);
        assert.strictEqual(coolBurst.filter((r) => r.status === 'fulfilled').length, 1, 'Concurrent burst must honor frequency cooldown');
        assert.strictEqual(coolBurst.filter((r) => r.status === 'rejected').length, 1);

        // Permanent Gateway 400 failure releases reserved quota slot so doctor can retry
        const artRollback = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId: patientAId,
            patientModel: 'User',
            consentId: 'art-quota-rb-1',
            hiuId: 'HOSP_A_HIU',
            hip: { id: 'HIP_Q_1', name: 'Quota HIP' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes: ['Prescription'],
            permission: {
                accessMode: 'VIEW',
                dateRange: { from: new Date(now - 5 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + 10 * 86400000),
                frequency: { unit: 'HOUR', value: 1, repeats: 0 },
            },
        });
        await artRollback.save();
        gatewayCallBehavior = async () => {
            const err = new Error('Gateway bad request');
            err.status = 400;
            throw err;
        };
        await assert.rejects(
            () => m3DataFlow.requestHealthInfoTransfer({ hospitalId: hospAId, actorUserId: doctorA._id, actorRole: 'doctor', payload: { consentId: 'art-quota-rb-1' } }),
            (e) => e.status === 400
        );
        assert.strictEqual(artRollback.activeFetchCount, 0, 'Permanent Gateway rejection must release quota reservation');
        gatewayCallBehavior = async (_m, _u, opts) => ({ status: 202, data: { status: 'ACCEPTED', requestId: opts && opts.correlationId } });
        const retryRes = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: hospAId,
            actorUserId: doctorA._id,
            actorRole: 'doctor',
            payload: { consentId: 'art-quota-rb-1' },
        });
        assert.strictEqual(retryRes.healthInfoRequest.status, 'REQUESTED');
    });

    assert.strictEqual(externalOutboundAttempts, 0, 'Offline test suite MUST make ZERO external network calls');
    const failed = results.filter((r) => r.status === 'FAIL');
    console.log(`\n=== M3-D Test Summary: ${results.length - failed.length} PASS, ${failed.length} FAIL ===\n`);
    if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
