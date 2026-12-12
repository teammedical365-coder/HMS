'use strict';
/**
 * test_abdm_m3_phase_f.js
 *
 * Comprehensive Offline Automated Test Suite for ABDM HIE-CM v3 Milestone 3 Phase F
 * (Receipt Notification & Transaction Completion).
 *
 * Covers 20 security, reliability, concurrency, and FHIR R4 contract scenarios:
 *   [M3F-01] Happy multi-page end-to-end completion (2 pages, 3 entries -> COMPLETED, 202 notify, vault purged)
 *   [M3F-02] Official M3E-VEC-01 mgrmtech/fidelius-cli reference vector regression verification
 *   [M3F-03] Missing / incomplete page rejects 409 INCOMPLETE_HEALTH_INFO_PAGES (never COMPLETED/notify)
 *   [M3F-04] Malformed / non-Bundle / missing Composition FHIR payload -> FAILED + CORRUPTED receipt
 *   [M3F-05] Empty Bundle (BLANK), partial entries & unconsented hiType -> PARTIAL_RECEIVED (never COMPLETED)
 *   [M3F-06] Idempotent duplicate completion calls -> single notify, zero duplicate records
 *   [M3F-07] Concurrent atomic completion race -> lock allows single notify & single DB record per entry
 *   [M3F-08] Transient Gateway failure (5xx/timeout/429/outbound block) -> retryCount & same receiptRequestId recovery
 *   [M3F-09] Permanent Gateway rejection (400) -> FAILED / PERMANENT_FAILED terminal state
 *   [M3F-10] Simulated DB write error mid-completion -> lock released, 0 Gateway calls, retry recovers cleanly
 *   [M3F-11] Crash/process-restart stale-lock recovery sweep (recoverPendingCompletions) -> COMPLETED
 *   [M3F-12] Consent REVOKED before & mid-completion -> aborts 403, scrubs records/vault, 0 RECEIVED notify
 *   [M3F-13] Key / retention / dataEraseAt expiry during completion -> aborts 403/410, purges cleanly
 *   [M3F-14] Record access RBAC & retention (VIEW vs DOWNLOAD, admin blocked DECRYPT_FHIR, admin ADMIN_PURGE)
 *   [M3F-15] Cross-tenant isolation across /complete, /receipt-prepare, /records, /records/:id, /purge-expired
 *   [M3F-16] Cross-patient isolation (patient self-only on /records & /records/:id, patient denied on /complete)
 *   [M3F-17] Client-supplied status/sessionStatus/statusResponses override rejected 400
 *   [M3F-18] Unauthorized HTTP / bad-JWT peer push / late duplicate Gateway on-request post-COMPLETED blocked cleanly
 *   [M3F-19] Fail-closed M3-E crypto disabled gate (503) & exact ABDM HIE-CM v3 notify contract verification
 *   [M3F-20] Zero raw PHI, private keys, or secrets leaked in HTTP JSON, logs, .toJSON(), or AbdmM3AuditEvent
 *
 * Strictly offline: NODE_ENV=test, external HTTP/HTTPS/Axios trapped (0 external calls), zero DB connections.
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
process.env.ABDM_CLIENT_ID = 'sbx_m3f_client';
process.env.ABDM_CLIENT_SECRET = 'sbx_m3f_secret';
process.env.ABDM_HIU_ID = 'HOSP_A_HIU';
process.env.ABDM_BRIDGE_URL = 'https://bridge.example.org';

const assert = require('assert');
const http = require('http');
const https = require('https');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

// Stub tenant DB middleware before route/app imports so zero Mongo connections open
const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

// Outbound HTTP/HTTPS/Axios network trap — ONLY 127.0.0.1 ephemeral local Express/JWKS calls allowed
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
        throw new Error(`Blocked external http.request: ${typeof urlOrOpts === 'string' ? urlOrOpts : (urlOrOpts && urlOrOpts.host)}`);
    }
    return origHttpRequest.call(this, urlOrOpts, ...rest);
};
https.request = function guardedHttps(urlOrOpts, ...rest) {
    externalOutboundAttempts += 1;
    throw new Error(`Blocked external https.request: ${typeof urlOrOpts === 'string' ? urlOrOpts : (urlOrOpts && urlOrOpts.host)}`);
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
const m3Crypto = require('../src/modules/abdm/m3/m3.crypto.service');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');
const m3Callbacks = require('../src/modules/abdm/m3/m3.callback.service');
const m3Routes = require('../src/modules/abdm/m3/m3.routes');

const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const PatientAuth = require('../src/models/patientAuth.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../src/models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');

const FIDELIUS_CLI_OFFICIAL_VECTOR = Object.freeze({
    senderNonce: 'lmXgblZwotx+DfBgKJF0lZXtAXgBEYr5khh79Zytr2Y=',
    requesterNonce: '6uj1RdDUbcpI3lVMZvijkMC8Te20O4Bcyz0SyivX8Eg=',
    senderPrivateKey: 'AYhVZpbVeX4KS5Qm/W0+9Ye2q3rnVVGmqRICmseWni4=',
    senderPublicKeyRaw: 'BABVt+mpRLMXiQpIfEq6bj8hlXsdtXIxLsspmMgLNI1SR5mHgDVbjHO2A+U4QlMddGzqyEidzm1AkhtSxSO2Ahg=',
    requesterPrivateKey: 'DMxHPri8d7IT23KgLk281zZenMfVHSdeamq0RhwlIBk=',
    requesterPublicKeyRaw: 'BAheD5rUqTy4V5xR4/6HWmYpopu5CO+KO8BECS0udNqUTSNo91TIqIIy1A4Vh+F94c+n9vAcwXU2bGcfsI5f69Y=',
    plaintext: "Wormtail should never have been Potter cottage's secret keeper.",
    expectedCiphertext: 'pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw==',
});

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

function getByPath(obj, pathStr) {
    if (!obj || !pathStr) return undefined;
    const parts = String(pathStr).split('.');
    let cur = obj;
    for (const p of parts) {
        if (cur === null || cur === undefined) return undefined;
        cur = cur[p];
    }
    return cur;
}

function normalizeCmp(val) {
    if (val instanceof Date) return val.getTime();
    if (val && typeof val === 'object' && val._bsontype === 'ObjectId') return String(val);
    return val;
}

function matchCondition(docVal, cond) {
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond) && cond._bsontype !== 'ObjectId') {
        const keys = Object.keys(cond);
        const isOp = keys.some((k) => k.startsWith('$'));
        if (isOp) {
            for (const op of keys) {
                const target = cond[op];
                if (op === '$in') {
                    const arr = (target || []).map(normalizeCmp);
                    if (!arr.includes(normalizeCmp(docVal))) return false;
                } else if (op === '$nin') {
                    const arr = (target || []).map(normalizeCmp);
                    if (arr.includes(normalizeCmp(docVal))) return false;
                } else if (op === '$ne') {
                    if (normalizeCmp(docVal) === normalizeCmp(target)) return false;
                } else if (op === '$exists') {
                    const exists = docVal !== undefined;
                    if (Boolean(target) !== exists) return false;
                } else if (op === '$lte') {
                    if (docVal === null || docVal === undefined) return false;
                    if (normalizeCmp(docVal) > normalizeCmp(target)) return false;
                } else if (op === '$lt') {
                    if (docVal === null || docVal === undefined) return false;
                    if (normalizeCmp(docVal) >= normalizeCmp(target)) return false;
                } else if (op === '$gte') {
                    if (docVal === null || docVal === undefined) return false;
                    if (normalizeCmp(docVal) < normalizeCmp(target)) return false;
                } else if (op === '$gt') {
                    if (docVal === null || docVal === undefined) return false;
                    if (normalizeCmp(docVal) <= normalizeCmp(target)) return false;
                }
            }
            return true;
        }
    }
    if (Array.isArray(docVal) && !Array.isArray(cond)) {
        return docVal.map(normalizeCmp).includes(normalizeCmp(cond));
    }
    if (cond === null) return docVal === null || docVal === undefined;
    return normalizeCmp(docVal) === normalizeCmp(cond);
}

function matchFilter(doc, filter = {}) {
    if (!doc || !filter) return true;
    for (const [key, val] of Object.entries(filter)) {
        if (key === '$or') {
            if (!Array.isArray(val) || !val.some((sub) => matchFilter(doc, sub))) return false;
            continue;
        }
        if (key === '$and') {
            if (!Array.isArray(val) || !val.every((sub) => matchFilter(doc, sub))) return false;
            continue;
        }
        const docVal = getByPath(doc, key);
        if (!matchCondition(docVal, val)) return false;
    }
    return true;
}

function applyMongoUpdate(doc, update = {}) {
    if (!update || typeof update !== 'object') return;
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            doc[k] = v;
        }
    }
    if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
            doc[k] = Number(doc[k] || 0) + Number(v || 0);
        }
    }
    if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
            if (!Array.isArray(doc[k])) doc[k] = [];
            if (!doc[k].includes(v)) doc[k].push(v);
        }
    }
}

function makeQuery(resolver) {
    const q = {
        _selectFields: null,
        _lean: false,
        _sort: null,
        _limit: null,
        select(fields) { q._selectFields = fields; return q; },
        sort(s) { q._sort = s; return q; },
        limit(n) { q._limit = n; return q; },
        lean() { q._lean = true; return q; },
        then(resolve, reject) {
            return Promise.resolve().then(() => resolver({
                selectFields: q._selectFields,
                lean: q._lean,
                sort: q._sort,
                limit: q._limit,
            })).then(resolve, reject);
        },
        catch(reject) {
            return Promise.resolve().then(() => resolver({
                selectFields: q._selectFields,
                lean: q._lean,
                sort: q._sort,
                limit: q._limit,
            })).catch(reject);
        },
    };
    return q;
}

function httpJson(port, method, reqPath, body = null, headers = {}) {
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
            path: reqPath,
            method,
            headers: hdrs,
        }, (res) => {
            let chunks = '';
            res.on('data', (c) => { chunks += c; });
            res.on('end', () => {
                let parsed = chunks;
                try { parsed = JSON.parse(chunks); } catch (_) {}
                resolve({ status: res.statusCode, body: parsed, rawText: chunks });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(raw);
        req.end();
    });
}

function signAuthUser(user) {
    if (user.role === 'patient') {
        return jwt.sign({
            patientId: user._id,
            hospitalId: user.hospitalId,
        }, JWT_SECRET, { expiresIn: '1h' });
    }
    return jwt.sign({
        userId: user._id,
        hospitalId: user.hospitalId,
    }, JWT_SECRET, { expiresIn: '1h' });
}

function makeOpBundle(id, title = 'OP Consultation Record', { date = '2026-12-01T10:00:00.000Z', author = 'Dr. Sensitive Author', medText = 'Paracetamol 500mg' } = {}) {
    return {
        resourceType: 'Bundle',
        id,
        type: 'document',
        timestamp: date,
        entry: [
            {
                resource: {
                    resourceType: 'Composition',
                    id: `comp-${id}`,
                    title,
                    type: { coding: [{ system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation report' }], text: title },
                    date,
                    author: [{ display: author }],
                    section: [
                        { title: 'Chief Complaints' },
                        { title: 'Medication Advice' },
                    ],
                },
            },
            {
                resource: {
                    resourceType: 'Encounter',
                    id: `enc-${id}`,
                    class: { code: 'AMB', display: 'ambulatory' },
                },
            },
            {
                resource: {
                    resourceType: 'MedicationRequest',
                    id: `med-${id}`,
                    status: 'active',
                    medicationCodeableConcept: { text: medText },
                },
            },
        ],
    };
}

function makeDiagnosticBundle(id, title = 'Diagnostic Report') {
    return {
        resourceType: 'Bundle',
        id,
        type: 'document',
        timestamp: '2026-12-02T09:30:00.000Z',
        entry: [
            {
                resource: {
                    resourceType: 'Composition',
                    id: `comp-${id}`,
                    title,
                    type: { text: 'DiagnosticReport' },
                    date: '2026-12-02T09:30:00.000Z',
                    author: [{ display: 'Dr. Pathologist' }],
                    section: [{ title: 'CBC Results' }],
                },
            },
            {
                resource: {
                    resourceType: 'DiagnosticReport',
                    id: `diag-${id}`,
                    status: 'final',
                    code: { text: 'Complete Blood Count' },
                },
            },
        ],
    };
}

async function main() {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 Phase M3-F — Receipt Notification & Completion Test Suite');
    console.log('=====================================================================\n');

    // Configure local JWKS server for authenticated M3 data-push tests
    const jwkKp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privJwk = jwkKp.privateKey.export({ format: 'jwk' });
    const pubJwk = { ...jwkKp.publicKey.export({ format: 'jwk' }), kid: 'm3f-push-kid-1', use: 'sig', alg: 'RS256' };
    const jwksServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [pubJwk] }));
    });
    await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const localJwksUrl = `http://127.0.0.1:${jwksServer.address().port}/.well-known/jwks.json`;

    const savedPushJwks = process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
    const savedPushIss = process.env.ABDM_M3_DATA_PUSH_ISSUER;
    const savedPushAud = process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
    const savedAllowedClients = process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
    const savedFideliusFlag = process.env.ABDM_M3_FIDELIUS_ENABLED;

    const { importJWK, SignJWT } = await import('jose');
    const signingKey = await importJWK({ ...privJwk, kid: 'm3f-push-kid-1', alg: 'RS256' }, 'RS256');
    async function issuePushJwt(overrides = {}) {
        const claims = {
            clientId: 'TRUSTED_HIP_PUSH_CLIENT',
            jti: crypto.randomUUID(),
            ...overrides,
        };
        const builder = new SignJWT(claims)
            .setProtectedHeader({ alg: 'RS256', kid: 'm3f-push-kid-1' })
            .setIssuedAt()
            .setExpirationTime(overrides.exp || '10m');
        if (claims.iss !== false) builder.setIssuer(claims.iss || 'https://dev.abdm.gov.in/auth');
        if (claims.aud !== false) builder.setAudience(claims.aud || 'abdm-hiecm');
        return builder.sign(signingKey);
    }

    const origMethods = {
        HospitalFindOne: Hospital.findOne,
        HospitalFindById: Hospital.findById,
        UserFindOne: User.findOne,
        UserFindById: User.findById,
        UserUpdateOne: User.updateOne,
        RoleFindById: Role.findById,
        RoleFindOne: Role.findOne,
        PatientAuthFindOne: PatientAuth.findOne,
        PatientAuthFindById: PatientAuth.findById,
        ArtFindOne: AbdmM3ConsentArtefact.findOne,
        ArtSave: AbdmM3ConsentArtefact.prototype.save,
        HiReqFindOne: AbdmM3HealthInfoRequest.findOne,
        HiReqFind: AbdmM3HealthInfoRequest.find,
        HiReqFindOneAndUpdate: AbdmM3HealthInfoRequest.findOneAndUpdate,
        HiReqUpdateOne: AbdmM3HealthInfoRequest.updateOne,
        HiReqSave: AbdmM3HealthInfoRequest.prototype.save,
        TxnFindOne: AbdmM3DataPushTxn.findOne,
        TxnFind: AbdmM3DataPushTxn.find,
        TxnUpdateOne: AbdmM3DataPushTxn.updateOne,
        TxnUpdateMany: AbdmM3DataPushTxn.updateMany,
        TxnSave: AbdmM3DataPushTxn.prototype.save,
        RecFindOne: AbdmM3RetrievedRecord.findOne,
        RecFind: AbdmM3RetrievedRecord.find,
        RecCount: AbdmM3RetrievedRecord.countDocuments,
        RecSave: AbdmM3RetrievedRecord.prototype.save,
        AuditRecord: AbdmM3AuditEvent.recordEvent,
        AuditFind: AbdmM3AuditEvent.find,
        AbdmCall: abdmClient.call,
    };

    const hospAId = new mongoose.Types.ObjectId();
    const hospBId = new mongoose.Types.ObjectId();
    const patientAId = new mongoose.Types.ObjectId();
    const patientBId = new mongoose.Types.ObjectId();

    const roleDocA = { _id: new mongoose.Types.ObjectId(), name: 'doctor', hospitalId: hospAId, permissions: ['patient_view', 'abdm_hiu_manage'] };
    const roleDocB = { _id: new mongoose.Types.ObjectId(), name: 'doctor', hospitalId: hospBId, permissions: ['patient_view', 'abdm_hiu_manage'] };
    const roleAdminA = { _id: new mongoose.Types.ObjectId(), name: 'hospitaladmin', hospitalId: hospAId, permissions: ['admin_manage_roles', 'admin_view_stats'] };

    const docA = { _id: new mongoose.Types.ObjectId(), hospitalId: hospAId, role: 'doctor', roleId: roleDocA._id, status: 'Active', isActive: true };
    const docB = { _id: new mongoose.Types.ObjectId(), hospitalId: hospBId, role: 'doctor', roleId: roleDocB._id, status: 'Active', isActive: true };
    const adminA = { _id: new mongoose.Types.ObjectId(), hospitalId: hospAId, role: 'hospitaladmin', roleId: roleAdminA._id, status: 'Active', isActive: true };
    const patA = { _id: patientAId, hospitalId: hospAId, role: 'patient', status: 'Active' };
    const patB = { _id: patientBId, hospitalId: hospAId, role: 'patient', status: 'Active' };

    const artStore = [];
    const hiReqStore = [];
    const txnStore = [];
    const recStore = [];
    const auditStore = [];
    let gatewayCallLog = [];
    let gatewayBehavior = async (_method, _url, opts) => ({
        status: 202,
        requestId: (opts && opts.correlationId) || crypto.randomUUID(),
        data: { status: 'ACCEPTED' },
    });
    let failOnRecordSaveNumber = 0;
    let recordSaveCounter = 0;

    function resetRuntime() {
        artStore.length = 0;
        hiReqStore.length = 0;
        txnStore.length = 0;
        recStore.length = 0;
        auditStore.length = 0;
        gatewayCallLog = [];
        failOnRecordSaveNumber = 0;
        recordSaveCounter = 0;
        gatewayBehavior = async (_method, _url, opts) => ({
            status: 202,
            requestId: (opts && opts.correlationId) || crypto.randomUUID(),
            data: { status: 'ACCEPTED' },
        });
    }

    process.env.ABDM_M3_FIDELIUS_ENABLED = 'true';
    process.env.ABDM_M3_DATA_PUSH_JWKS_URL = localJwksUrl;
    process.env.ABDM_M3_DATA_PUSH_ISSUER = 'https://dev.abdm.gov.in/auth';
    process.env.ABDM_M3_DATA_PUSH_AUDIENCE = 'abdm-hiecm';
    process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = 'TRUSTED_HIP_PUSH_CLIENT';

    Hospital.findOne = (q = {}) => makeQuery(() => {
        const hid = String(q._id || '');
        if (hid === String(hospAId)) return { _id: hospAId, name: 'City Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_A_HIU' } };
        if (hid === String(hospBId)) return { _id: hospBId, name: 'Other Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_B_HIU' } };
        return null;
    });
    Hospital.findById = (id) => makeQuery(() => {
        const hid = String(id || '');
        if (hid === String(hospAId)) return { _id: hospAId, name: 'City Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_A_HIU' } };
        if (hid === String(hospBId)) return { _id: hospBId, name: 'Other Hosp', clinicType: 'hospital', abdm: { enabled: true, hiuId: 'HOSP_B_HIU' } };
        return null;
    });
    User.findOne = (q = {}) => makeQuery(() => [docA, docB, adminA].find((u) => String(u._id) === String(q._id)) || null);
    User.findById = (id) => makeQuery(() => [docA, docB, adminA].find((u) => String(u._id) === String(id)) || null);
    User.updateOne = async () => ({ modifiedCount: 1 });
    Role.findById = (id) => makeQuery(() => [roleDocA, roleDocB, roleAdminA].find((r) => String(r._id) === String(id)) || null);
    Role.findOne = (q = {}) => makeQuery(() => [roleDocA, roleDocB, roleAdminA].find((r) => String(r.hospitalId) === String(q.hospitalId || hospAId)) || roleDocA);
    PatientAuth.findOne = (q = {}) => makeQuery(() => [patA, patB].find((p) => String(p._id) === String(q._id) && String(p.hospitalId) === String(q.hospitalId || hospAId)) || null);
    PatientAuth.findById = (id) => makeQuery(() => [patA, patB].find((p) => String(p._id) === String(id)) || null);

    AbdmM3ConsentArtefact.findOne = (filter = {}) => makeQuery(() => artStore.find((d) => matchFilter(d, filter)) || null);
    AbdmM3ConsentArtefact.prototype.save = async function () {
        const idx = artStore.findIndex((d) => String(d._id) === String(this._id));
        if (idx >= 0) artStore[idx] = this;
        else artStore.push(this);
        return this;
    };

    AbdmM3HealthInfoRequest.findOne = (filter = {}) => makeQuery(() => hiReqStore.find((d) => matchFilter(d, filter)) || null);
    AbdmM3HealthInfoRequest.find = (filter = {}) => makeQuery(({ limit } = {}) => {
        const rows = hiReqStore.filter((d) => matchFilter(d, filter));
        return limit ? rows.slice(0, limit) : rows;
    });
    AbdmM3HealthInfoRequest.findOneAndUpdate = async (filter = {}, update = {}) => {
        const doc = hiReqStore.find((d) => matchFilter(d, filter));
        if (!doc) return null;
        applyMongoUpdate(doc, update);
        return doc;
    };
    AbdmM3HealthInfoRequest.updateOne = async (filter = {}, update = {}) => {
        const doc = hiReqStore.find((d) => matchFilter(d, filter));
        if (!doc) return { modifiedCount: 0 };
        applyMongoUpdate(doc, update);
        return { modifiedCount: 1 };
    };
    AbdmM3HealthInfoRequest.prototype.save = async function () {
        const idx = hiReqStore.findIndex((d) => String(d._id) === String(this._id));
        if (idx >= 0) hiReqStore[idx] = this;
        else hiReqStore.push(this);
        return this;
    };

    AbdmM3DataPushTxn.findOne = (filter = {}) => makeQuery(() => txnStore.find((d) => matchFilter(d, filter)) || null);
    AbdmM3DataPushTxn.find = (filter = {}) => makeQuery(() => txnStore.filter((d) => matchFilter(d, filter)));
    AbdmM3DataPushTxn.updateOne = async (filter = {}, update = {}) => {
        const doc = txnStore.find((d) => matchFilter(d, filter));
        if (!doc) return { modifiedCount: 0 };
        applyMongoUpdate(doc, update);
        return { modifiedCount: 1 };
    };
    AbdmM3DataPushTxn.updateMany = async (filter = {}, update = {}) => {
        let count = 0;
        for (const doc of txnStore) {
            if (matchFilter(doc, filter)) {
                applyMongoUpdate(doc, update);
                count += 1;
            }
        }
        return { modifiedCount: count };
    };
    AbdmM3DataPushTxn.prototype.save = async function () {
        if (this.recordType === 'DATA_PUSH_PAGE') {
            const conflict = txnStore.find((p) => p !== this && p.recordType === 'DATA_PUSH_PAGE' && p.transactionId === this.transactionId && (p.pageNumber === this.pageNumber || (this.pushRequestId && p.pushRequestId === this.pushRequestId)));
            if (conflict) {
                const err = new Error('Duplicate key');
                err.code = 11000;
                throw err;
            }
        }
        const idx = txnStore.findIndex((d) => String(d._id) === String(this._id));
        if (idx >= 0) txnStore[idx] = this;
        else txnStore.push(this);
        return this;
    };

    AbdmM3RetrievedRecord.findOne = (filter = {}) => makeQuery(() => recStore.find((d) => matchFilter(d, filter)) || null);
    AbdmM3RetrievedRecord.find = (filter = {}) => makeQuery(({ limit } = {}) => {
        const rows = recStore.filter((d) => matchFilter(d, filter));
        return limit ? rows.slice(0, limit) : rows;
    });
    AbdmM3RetrievedRecord.countDocuments = async (filter = {}) => recStore.filter((d) => matchFilter(d, filter)).length;
    AbdmM3RetrievedRecord.prototype.save = async function () {
        recordSaveCounter += 1;
        if (failOnRecordSaveNumber && recordSaveCounter === failOnRecordSaveNumber) {
            throw new Error('Simulated transient MongoDB write failure');
        }
        const conflict = recStore.find((r) => r !== this && String(r.hospitalId) === String(this.hospitalId) && r.transactionId === this.transactionId && r.pageNumber === this.pageNumber && r.entryIndex === this.entryIndex);
        if (conflict) {
            const err = new Error('Duplicate retrieved record');
            err.code = 11000;
            throw err;
        }
        const idx = recStore.findIndex((d) => String(d._id) === String(this._id));
        if (idx >= 0) recStore[idx] = this;
        else recStore.push(this);
        return this;
    };

    AbdmM3AuditEvent.recordEvent = async (evt) => {
        const doc = new AbdmM3AuditEvent({
            ...evt,
            reason: AbdmM3AuditEvent.sanitizeAuditString(evt.reason, 500),
            metadata: AbdmM3AuditEvent.sanitizeAuditMetadata(evt.metadata) || {},
            occurredAt: new Date(),
        });
        auditStore.push(doc);
        return doc;
    };
    AbdmM3AuditEvent.find = (filter = {}) => makeQuery(() => auditStore.filter((e) => matchFilter(e, filter)));

    abdmClient.call = async (method, url, opts) => {
        gatewayCallLog.push({ method, url, ...(opts || {}) });
        return gatewayBehavior(method, url, opts);
    };

    const app = express();
    app.use(express.json());
    app.post(m3Routes.dataPushPath, m3Routes.verifyM3DataPush, m3Routes.m3DataPushHandler);
    app.use('/api/abdm/m3', m3Routes.m3Router);
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    async function seedActiveConsentAndHiReq({
        txnId = `txn-${crypto.randomUUID().slice(0, 8)}`,
        hiTypes = ['OPConsultation', 'Prescription'],
        accessMode = 'VIEW',
        eraseOffsetMs = 30 * 86400000,
        careContexts = [{ careContextReference: 'OPD-VISIT-1' }, { careContextReference: 'OPD-VISIT-2' }],
        patientId = patientAId,
    } = {}) {
        const now = Date.now();
        const art = new AbdmM3ConsentArtefact({
            hospitalId: hospAId,
            patientId,
            patientModel: 'User',
            consentId: `art-${txnId}`,
            hiu: { id: 'HOSP_A_HIU' },
            hip: { id: 'HIP_EXT_1', name: 'Metro General Hospital' },
            status: 'GRANTED',
            purpose: { code: 'CAREMGT' },
            hiTypes,
            careContexts,
            permission: {
                accessMode,
                dateRange: { from: new Date(now - 365 * 86400000), to: new Date(now - 1000) },
                dataEraseAt: new Date(now + eraseOffsetMs),
                frequency: { unit: 'DAY', value: 1, repeats: 5 },
            },
        });
        await art.save();

        const reqRes = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: hospAId,
            actorUserId: docA._id,
            actorRole: 'doctor',
            payload: {
                consentId: art.consentId,
                dataPushUrl: `https://bridge.example.org${m3Routes.dataPushPath}`,
                careContextReferences: careContexts.map((c) => c.careContextReference),
            },
        });
        await m3Callbacks.onHealthInfoHiuRequest({
            hiuId: 'HOSP_A_HIU',
            body: {
                response: { requestId: reqRes.requestId },
                hiRequest: { transactionId: txnId, sessionStatus: 'ACKNOWLEDGED' },
            },
        });
        const hiReq = hiReqStore.find((h) => h.transactionId === txnId);
        const vault = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(hiReq._id));
        const receiverPubSpkiB64 = vault.ephemeralPublicKeySpkiBase64;
        return { art, hiReq, reqRes: { ...reqRes, keyMaterial: { dhPublicKey: { keyValue: receiverPubSpkiB64 } } } };
    }

    async function encryptPageEntries({ receiverPublicSpkiB64, receiverNonceB64, entries, senderKm }) {
        const sender = senderKm || await m3Crypto.generateEphemeralKeyMaterial({ expiryMinutes: 60 });
        const encryptedEntries = entries.map((item) => {
            const plain = typeof item.payload === 'string' ? item.payload : JSON.stringify(item.payload);
            const enc = m3Crypto.encryptPayload({
                plaintext: plain,
                senderPrivateKeyBase64: sender.privateKeyPlain,
                requesterPublicKeyBase64: receiverPublicSpkiB64,
                senderNonceBase64: sender.keyMaterial.nonce,
                receiverNonceBase64: receiverNonceB64,
            });
            return {
                careContextReference: item.careContextReference,
                media: item.media || 'application/fhir+json',
                content: enc.encryptedDataBase64,
                checksum: enc.checksumMd5,
            };
        });
        return { sender, encryptedEntries };
    }

    async function pushEncryptedPage({ txnId, pageNumber, pageCount, keyMaterial, entries, reqId = crypto.randomUUID(), authHeader = null }) {
        const jwtTok = authHeader || `Bearer ${await issuePushJwt()}`;
        return httpJson(port, 'POST', m3Routes.dataPushPath, {
            transactionId: txnId,
            pageNumber,
            pageCount,
            keyMaterial,
            entries,
        }, {
            Authorization: jwtTok,
            TIMESTAMP: new Date().toISOString(),
            'REQUEST-ID': reqId,
        });
    }

    try {
        // 1. Happy multi-page end-to-end completion
        await runTest('M3F-01', 'Happy multi-page (2 pages, 3 entries) -> COMPLETED, 202 notify & staging vaults purged', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-01' });
            const receiverVault = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(hiReq._id));
            const decSecrets = receiverVault.getDecryptedEphemeralSecrets();

            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-101', 'OP Consultation 1') },
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-102', 'OP Consultation 2') },
                ],
            });
            const p1 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                senderKm: p0.sender,
                entries: [
                    { careContextReference: 'OPD-VISIT-2', payload: makeOpBundle('b-103', 'Follow-up OP Consultation') },
                ],
            });

            const push0 = await pushEncryptedPage({ txnId: 'txn-m3f-01', pageNumber: 0, pageCount: 2, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });
            assert.strictEqual(push0.status, 202);
            assert.strictEqual(push0.body.state, 'TRANSFERRING');
            assert.strictEqual(recStore.length, 0);

            const push1 = await pushEncryptedPage({ txnId: 'txn-m3f-01', pageNumber: 1, pageCount: 2, keyMaterial: p1.sender.keyMaterial, entries: p1.encryptedEntries });
            assert.strictEqual(push1.status, 202);
            assert.strictEqual(push1.body.state, 'RECEIVED');
            assert.strictEqual(recStore.length, 0, 'M3-E data-push still stops at RECEIVED before M3-F');

            // Before completion, prepare fails 409 NO_VERIFIED_RECORDS_FOR_RECEIPT
            const prepBefore = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-01/receipt-prepare', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(prepBefore.status, 409);

            gatewayCallLog.length = 0;
            const compRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-01/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(compRes.status, 200);
            assert.strictEqual(compRes.body.data.status, 'COMPLETED');
            assert.strictEqual(compRes.body.data.persistedCount, 3);
            assert.strictEqual(compRes.body.data.failedCount, 0);
            assert.strictEqual(compRes.body.data.receiptSessionStatus, 'RECEIVED');
            assert.ok(compRes.body.data.completedAt);
            assert.ok(compRes.body.data.receiptSentAt);
            assert.strictEqual(recStore.length, 3);
            assert.strictEqual(gatewayCallLog.length, 1);
            assert.ok(String(gatewayCallLog[0].url).endsWith('/data-flow/v3/health-information/notify'));
            assert.strictEqual(gatewayCallLog[0].extraHeaders['X-HIU-ID'], 'HOSP_A_HIU');
            assert.strictEqual(gatewayCallLog[0].body.notification.statusNotification.sessionStatus, 'RECEIVED');
            assert.strictEqual(gatewayCallLog[0].body.notification.notifier.type, 'HIU');

            // Verify staging vaults and ephemeral private keys are completely purged after COMPLETED
            assert.ok(txnStore.every((t) => t.decryptionStatus === 'PURGED' && !t.ephemeralPrivateKeyEncrypted && !t.encryptedPayloadVault));

            // Verify detail endpoint exposes completedAt & receipt fields and receipt-prepare now succeeds
            const detailAfter = await httpJson(port, 'GET', '/api/abdm/m3/health-info/requests/txn-m3f-01', null, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(detailAfter.status, 200);
            assert.strictEqual(detailAfter.body.data.request.status, 'COMPLETED');
            assert.ok(detailAfter.body.data.request.completedAt);
            assert.ok(detailAfter.body.data.request.receiptSentAt);
            assert.strictEqual(detailAfter.body.data.request.receiptStatus, 'SENT');
            assert.strictEqual(detailAfter.body.data.request.pageProgress.processedEntryCount, 3);

            const prepAfter = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-01/receipt-prepare', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(prepAfter.status, 200);
            assert.strictEqual(prepAfter.body.data.ready, true);
            assert.strictEqual(prepAfter.body.data.notification.statusNotification.sessionStatus, 'RECEIVED');
        });

        // 2. M3E-VEC-01 preservation check
        await runTest('M3E-VEC-01', 'Official mgrmtech/fidelius-cli reference vector remains intact alongside M3-F', () => {
            const dec = m3Crypto.decryptPayload({
                encryptedDataBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.expectedCiphertext,
                senderPublicKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderPublicKeyRaw,
                requesterPrivateKeyBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterPrivateKey,
                senderNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.senderNonce,
                receiverNonceBase64: FIDELIUS_CLI_OFFICIAL_VECTOR.requesterNonce,
            });
            assert.strictEqual(dec.plaintextUtf8, FIDELIUS_CLI_OFFICIAL_VECTOR.plaintext);
        });

        // 3. Missing / incomplete page
        await runTest('M3F-03', 'Missing page rejects 409 INCOMPLETE_HEALTH_INFO_PAGES without COMPLETED or Gateway notify', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-03' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-miss-0') }],
            });
            // Push page 1 of 2 only (missing page 0), then even if status manually staged RECEIVED, missing page catches it
            await pushEncryptedPage({ txnId: 'txn-m3f-03', pageNumber: 1, pageCount: 2, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });
            gatewayCallLog.length = 0;

            const r1 = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-03/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(r1.status, 409);
            assert.strictEqual(r1.body.code, 'INCOMPLETE_HEALTH_INFO_PAGES');

            // Force corrupted receivedPages count to test contiguous 0..N-1 guard inside unwrap
            hiReq.status = 'RECEIVED';
            hiReq.expectedPageCount = 2;
            const r2 = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-03/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(r2.status, 409);
            assert.strictEqual(r2.body.code, 'INCOMPLETE_HEALTH_INFO_PAGES');
            assert.strictEqual(gatewayCallLog.length, 0);
            assert.strictEqual(recStore.length, 0);
        });

        // 4. Malformed / corrupted FHIR payload
        await runTest('M3F-04', 'Non-Bundle or missing Composition FHIR payload marks FAILED & dispatches CORRUPTED failure receipt', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-04' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const bad = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: { resourceType: 'Patient', id: 'not-a-bundle' } }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-04', pageNumber: 0, pageCount: 1, keyMaterial: bad.sender.keyMaterial, entries: bad.encryptedEntries });

            gatewayCallLog.length = 0;
            const compRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-04/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(compRes.status, 200);
            assert.strictEqual(compRes.body.data.status, 'FAILED');
            assert.strictEqual(compRes.body.data.completedAt, null);
            assert.strictEqual(compRes.body.data.persistedCount, 0);
            assert.strictEqual(compRes.body.data.failedCount, 1);
            assert.strictEqual(recStore.length, 0);
            assert.strictEqual(gatewayCallLog[0].body.notification.statusNotification.sessionStatus, 'FAILED');
            assert.strictEqual(gatewayCallLog[0].body.notification.statusNotification.statusResponses[0].hiStatus, 'CORRUPTED');
            assert.strictEqual(hiReq.status, 'FAILED');
        });

        // 5. Partial entries (BLANK + unconsented hiType + valid) -> PARTIAL_RECEIVED
        await runTest('M3F-05', 'Mixed VALID + BLANK + unconsented hiType entries yield PARTIAL_RECEIVED (never COMPLETED)', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({
                txnId: 'txn-m3f-05',
                hiTypes: ['OPConsultation'],
                careContexts: [{ careContextReference: 'OPD-VISIT-1' }, { careContextReference: 'OPD-VISIT-2' }, { careContextReference: 'OPD-VISIT-3' }],
            });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const mixed = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-ok-1') },
                    { careContextReference: 'OPD-VISIT-2', payload: { resourceType: 'Bundle', type: 'document', entry: [] } },
                    { careContextReference: 'OPD-VISIT-3', payload: makeDiagnosticBundle('b-unconsented') },
                ],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-05', pageNumber: 0, pageCount: 1, keyMaterial: mixed.sender.keyMaterial, entries: mixed.encryptedEntries });

            gatewayCallLog.length = 0;
            const compRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-05/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(compRes.status, 200);
            assert.strictEqual(compRes.body.data.status, 'PARTIAL_RECEIVED');
            assert.strictEqual(compRes.body.data.completedAt, null);
            assert.strictEqual(compRes.body.data.persistedCount, 1);
            assert.strictEqual(compRes.body.data.failedCount, 2);
            assert.strictEqual(recStore.length, 1);
            const respMap = new Map(gatewayCallLog[0].body.notification.statusNotification.statusResponses.map((s) => [s.careContextReference, s.hiStatus]));
            assert.strictEqual(respMap.get('OPD-VISIT-1'), 'VALID');
            assert.strictEqual(respMap.get('OPD-VISIT-2'), 'BLANK');
            assert.strictEqual(respMap.get('OPD-VISIT-3'), 'ERRORED');
            assert.notStrictEqual(hiReq.status, 'COMPLETED');
        });

        // 6. Idempotent duplicate completion calls
        await runTest('M3F-06', 'Duplicate completion calls return idempotent COMPLETED without duplicate notify or records', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-06' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-dup-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-06', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });
            gatewayCallLog.length = 0;

            const r1 = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-06/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            const r2 = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-06/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(r1.status, 200);
            assert.strictEqual(r1.body.data.duplicate, false);
            assert.strictEqual(r2.status, 200);
            assert.strictEqual(r2.body.data.duplicate, true);
            assert.strictEqual(r2.body.data.idempotent, true);
            assert.strictEqual(gatewayCallLog.length, 1);
            assert.strictEqual(recStore.length, 1);
        });

        // 7. Concurrent completion race protection
        await runTest('M3F-07', 'Concurrent completion calls acquire single lock -> max 1 notify & 1 record', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-07' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-race-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-07', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            gatewayCallLog.length = 0;
            gatewayBehavior = async (_m, _u, opts) => {
                await new Promise((r) => setTimeout(r, 40));
                return { status: 202, requestId: opts && opts.correlationId, data: {} };
            };

            const [c1, c2] = await Promise.all([
                httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-07/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` }),
                httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-07/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` }),
            ]);
            const statuses = [c1.status, c2.status].sort();
            assert.ok(statuses.includes(200), 'One concurrent caller must complete 200');
            assert.ok(c1.status === 409 || c2.status === 409 || c1.body.data.duplicate || c2.body.data.duplicate);
            assert.strictEqual(gatewayCallLog.length, 1, 'Gateway notify MUST fire only once under race');
            assert.strictEqual(recStore.length, 1);
        });

        // 8. Transient Gateway failure + idempotent retry recovery
        await runTest('M3F-08', 'Transient Gateway 503 preserves RECEIVED + retryCount & reuses receiptRequestId on retry', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-08' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-trans-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-08', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            gatewayCallLog.length = 0;
            gatewayBehavior = async () => {
                const e = new Error('Gateway 503 Service Unavailable');
                e.status = 503;
                throw e;
            };
            const firstAttempt = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-08/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(firstAttempt.status, 503);
            assert.strictEqual(hiReq.status, 'RECEIVED', 'Transient notify failure must NOT mark COMPLETED or FAILED');
            assert.strictEqual(hiReq.receiptStatus, 'PENDING_RETRY');
            assert.strictEqual(hiReq.retryCount, 1);
            assert.strictEqual(hiReq.completedAt, null);
            assert.strictEqual(hiReq.receiptSentAt, null);
            const firstCorrId = gatewayCallLog[0].correlationId;
            assert.ok(firstCorrId);

            // Second transient failure (LOCAL_ABDM_OUTBOUND_BLOCKED) also preserves state & reuses same receiptRequestId
            gatewayBehavior = async () => {
                const e = new Error('LOCAL_ABDM_OUTBOUND_BLOCKED');
                e.status = 503;
                e.code = 'LOCAL_ABDM_OUTBOUND_BLOCKED';
                e.isOutboundBlocked = true;
                throw e;
            };
            const blockedAttempt = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-08/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(blockedAttempt.status, 503);
            assert.strictEqual(blockedAttempt.body.code, 'LOCAL_ABDM_OUTBOUND_BLOCKED');
            assert.strictEqual(hiReq.status, 'RECEIVED');
            assert.strictEqual(hiReq.retryCount, 2);
            assert.strictEqual(gatewayCallLog[1].correlationId, firstCorrId);

            // Recover Gateway & retry
            gatewayBehavior = async (_m, _u, opts) => ({ status: 202, requestId: opts.correlationId, data: {} });
            const retryRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-08/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(retryRes.status, 200);
            assert.strictEqual(retryRes.body.data.status, 'COMPLETED');
            assert.strictEqual(retryRes.body.data.receiptRequestId, firstCorrId, 'Retry MUST reuse stored receiptRequestId');
            assert.strictEqual(gatewayCallLog[2].correlationId, firstCorrId);
            assert.strictEqual(recStore.length, 1);
        });

        // 9. Permanent Gateway 4xx rejection
        await runTest('M3F-09', 'Permanent Gateway 400 rejection marks FAILED / PERMANENT_FAILED and blocks silent retry', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-09' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-perm-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-09', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            gatewayBehavior = async () => {
                const e = new Error('Gateway schema rejection');
                e.status = 400;
                e.abdmCode = 'ABDM-9001';
                throw e;
            };
            const permFail = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-09/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(permFail.status, 400);
            assert.strictEqual(hiReq.status, 'FAILED');
            assert.strictEqual(hiReq.receiptStatus, 'PERMANENT_FAILED');
            assert.strictEqual(hiReq.completedAt, null);

            const retryBlocked = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-09/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(retryBlocked.status, 409);
            assert.strictEqual(retryBlocked.body.code, 'HEALTH_INFO_TRANSFER_FAILED');
        });

        // 10. Simulated DB write failure mid-completion
        await runTest('M3F-10', 'DB failure mid-completion releases lock, skips Gateway notify & recovers on retry', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-10' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-dbf-1') },
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-dbf-2') },
                ],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-10', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            gatewayCallLog.length = 0;
            failOnRecordSaveNumber = 2; // Fail writing 2nd entry
            const dbFailRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-10/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(dbFailRes.status, 500);
            assert.strictEqual(gatewayCallLog.length, 0, 'Must NOT notify Gateway when DB write failed');
            assert.strictEqual(hiReq.status, 'RECEIVED');
            assert.strictEqual(hiReq.completionLockId, null);

            // Retry recovers cleanly with 0 duplicates
            failOnRecordSaveNumber = 0;
            const recRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-10/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(recRes.status, 200);
            assert.strictEqual(recRes.body.data.status, 'COMPLETED');
            assert.strictEqual(recStore.length, 2);
            assert.strictEqual(gatewayCallLog.length, 1);
        });

        // 11. Crash / process-restart stale-lock recovery sweep
        await runTest('M3F-11', 'recoverPendingCompletions reclaims stale crashed lock & preserves receiptRequestId', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-11' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-crash-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-11', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            // Simulate process crash mid-dispatch with stale lock + persisted receiptRequestId
            const crashedCorrId = crypto.randomUUID();
            hiReq.completionLockId = 'dead-worker-lock';
            hiReq.completionLockedAt = new Date(Date.now() - 10 * 60 * 1000);
            hiReq.completionPhase = 'DISPATCHING_RECEIPT';
            hiReq.receiptRequestId = crashedCorrId;

            gatewayCallLog.length = 0;
            const sweep = await m3DataFlow.recoverPendingCompletions({ hospitalId: hospAId, staleLockMs: 60000 });
            assert.strictEqual(sweep.completed, 1);
            assert.strictEqual(hiReq.status, 'COMPLETED');
            assert.strictEqual(hiReq.completionLockId, null);
            assert.strictEqual(gatewayCallLog.length, 1);
            assert.strictEqual(gatewayCallLog[0].correlationId, crashedCorrId);
            assert.strictEqual(recStore.length, 1);
        });

        // 12. Consent revoked BEFORE and MID-completion
        await runTest('M3F-12', 'Consent REVOKED before or mid-completion aborts 403, scrubs records/vault & emits 0 RECEIVED notify', async () => {
            resetRuntime();
            const { art, hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-12' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-rev-1') },
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-rev-2') },
                ],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-12', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            // Simulate concurrent revocation webhook firing right as the 2nd record saves!
            const origRecSave = AbdmM3RetrievedRecord.prototype.save;
            let saveHookCount = 0;
            AbdmM3RetrievedRecord.prototype.save = async function (...args) {
                saveHookCount += 1;
                if (saveHookCount === 2) {
                    art.status = 'REVOKED';
                    art.revokedAt = new Date();
                }
                return origRecSave.apply(this, args);
            };

            try {
                gatewayCallLog.length = 0;
                const midRev = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-12/complete', {}, {
                    Authorization: `Bearer ${signAuthUser(docA)}`,
                });
                assert.strictEqual(midRev.status, 403);
                assert.strictEqual(midRev.body.code, 'CONSENT_REVOKED_OR_EXPIRED');
                assert.strictEqual(gatewayCallLog.length, 0, 'Must NEVER dispatch notify when consent revoked mid-completion');
                assert.strictEqual(hiReq.status, 'FAILED');
                assert.ok(recStore.every((r) => r.purgedAt && !r.encryptedFhirBundle && r.summary.title === ''), 'Persisted records must be scrubbed');
                assert.ok(txnStore.every((t) => t.decryptionStatus === 'PURGED' && !t.ephemeralPrivateKeyEncrypted && !t.encryptedPayloadVault));
                assert.ok(auditStore.some((a) => a.action === 'HEALTH_INFO_COMPLETION_ABORTED'));
            } finally {
                AbdmM3RetrievedRecord.prototype.save = origRecSave;
            }
        });

        // 13. Key / retention expiry during completion
        await runTest('M3F-13', 'Retention / staged page TTL expiry rejects completion & never marks COMPLETED', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-13' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-exp-1') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-13', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            // Expire staged page TTL before completion
            const pageDoc = txnStore.find((t) => t.recordType === 'DATA_PUSH_PAGE');
            pageDoc.expiresAt = new Date(Date.now() - 1000);
            gatewayCallLog.length = 0;

            const expRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-13/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(expRes.status, 410);
            assert.strictEqual(expRes.body.code, 'STAGED_PAGE_EXPIRED');
            assert.strictEqual(gatewayCallLog.length, 0);
            assert.strictEqual(recStore.length, 0);
        });

        // 14. Record access RBAC, VIEW vs DOWNLOAD, consent revoke on read, admin purge
        await runTest('M3F-14', 'Record RBAC: doctor reads VIEW (DOWNLOAD blocked), admin blocked from decrypt & purges expired', async () => {
            resetRuntime();
            const { art, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-14', accessMode: 'VIEW' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-rec-14', 'Cardiology Review') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-14', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });
            await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-14/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });

            const recordId = String(recStore[0]._id);

            // List summary works for doctor & hospitaladmin without exposing encryptedFhirBundle
            const docList = await httpJson(port, 'GET', '/api/abdm/m3/records', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(docList.status, 200);
            assert.strictEqual(docList.body.data.records.length, 1);
            assert.strictEqual(docList.body.data.records[0].encryptedFhirBundle, undefined);

            const adminList = await httpJson(port, 'GET', '/api/abdm/m3/records', null, { Authorization: `Bearer ${signAuthUser(adminA)}` });
            assert.strictEqual(adminList.status, 200);

            // Admin blocked from DECRYPT_FHIR
            const adminDecrypt = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(adminA)}` });
            assert.strictEqual(adminDecrypt.status, 403);

            // Doctor allowed VIEW, blocked DOWNLOAD under VIEW-only consent
            const docView = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}?mode=VIEW`, null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(docView.status, 200);
            assert.strictEqual(docView.body.data.fhirBundle.id, 'b-rec-14');

            const docDownload = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}?mode=DOWNLOAD`, null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(docDownload.status, 403);
            assert.strictEqual(docDownload.body.code, 'ACCESS_MODE_VIEW_ONLY');

            // Revoke consent -> subsequent read blocked & hospitaladmin purge scrubs it cleanly
            art.status = 'REVOKED';
            art.revokedAt = new Date();
            const readAfterRevoke = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(readAfterRevoke.status, 403);

            const adminPurge = await httpJson(port, 'POST', '/api/abdm/m3/records/purge-expired', {}, { Authorization: `Bearer ${signAuthUser(adminA)}` });
            assert.strictEqual(adminPurge.status, 200);
            assert.strictEqual(adminPurge.body.data.purgedCount, 1);
            assert.strictEqual(recStore[0].encryptedFhirBundle, null);
            assert.ok(recStore[0].purgedAt);
        });

        // 15. Cross-tenant isolation
        await runTest('M3F-15', 'Cross-tenant doctor from Hospital B gets 404 on /complete, /receipt-prepare & /records/:id', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-15' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-ten-15') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-15', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            const crossComplete = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-15/complete', {}, { Authorization: `Bearer ${signAuthUser(docB)}` });
            assert.strictEqual(crossComplete.status, 404);
            const crossPrep = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-15/receipt-prepare', {}, { Authorization: `Bearer ${signAuthUser(docB)}` });
            assert.strictEqual(crossPrep.status, 404);

            await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-15/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            const recordId = String(recStore[0]._id);

            const crossRead = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(docB)}` });
            assert.strictEqual(crossRead.status, 404);
            const crossList = await httpJson(port, 'GET', '/api/abdm/m3/records', null, { Authorization: `Bearer ${signAuthUser(docB)}` });
            assert.strictEqual(crossList.status, 200);
            assert.strictEqual(crossList.body.data.records.length, 0);
        });

        // 16. Cross-patient ownership isolation
        await runTest('M3F-16', 'Patient ownership: Patient A reads own record; Patient B blocked 403; Patients blocked 403 from /complete', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-16', patientId: patientAId });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-pat-16') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-16', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            const patComplete = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-16/complete', {}, { Authorization: `Bearer ${signAuthUser(patA)}` });
            assert.strictEqual(patComplete.status, 403);

            await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-16/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            const recordId = String(recStore[0]._id);

            const patAOwn = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}?patientId=${patientAId}`, null, { Authorization: `Bearer ${signAuthUser(patA)}` });
            assert.strictEqual(patAOwn.status, 200);
            assert.strictEqual(patAOwn.body.data.fhirBundle.id, 'b-pat-16');

            // Patient B trying own ID gets 404 (not theirs); trying PatientAId gets 403 (not self!)
            const patBOther = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}?patientId=${patientAId}`, null, { Authorization: `Bearer ${signAuthUser(patB)}` });
            assert.strictEqual(patBOther.status, 403);
            const patBOwn = await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}?patientId=${patientBId}`, null, { Authorization: `Bearer ${signAuthUser(patB)}` });
            assert.strictEqual(patBOwn.status, 404);
        });

        // 17. Client-supplied status/completion override rejection
        await runTest('M3F-17', 'Rejects 400 CLIENT_STATUS_OVERRIDE_FORBIDDEN on forged status/sessionStatus/statusResponses', async () => {
            resetRuntime();
            await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-17' });

            for (const badBody of [
                { status: 'COMPLETED' },
                { sessionStatus: 'RECEIVED' },
                { statusResponses: [{ careContextReference: 'OPD-VISIT-1', hiStatus: 'VALID' }] },
                { hiStatus: 'OK' },
            ]) {
                const res = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-17/complete', badBody, {
                    Authorization: `Bearer ${signAuthUser(docA)}`,
                });
                assert.strictEqual(res.status, 400);
                assert.strictEqual(res.body.code, 'CLIENT_STATUS_OVERRIDE_FORBIDDEN');
            }
        });

        // 18. Unauthorized HTTP, bad-JWT peer push & post-COMPLETED callback protection
        await runTest('M3F-18', 'Unauthenticated /complete -> 401; bad-JWT push -> 401; duplicate Gateway on-request never regresses COMPLETED', async () => {
            resetRuntime();
            const { hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-18' });

            const noAuth = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-18/complete', {});
            assert.strictEqual(noAuth.status, 401);

            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-auth-18') }],
            });
            const badJwt = await httpJson(port, 'POST', m3Routes.dataPushPath, {
                transactionId: 'txn-m3f-18',
                pageNumber: 0,
                pageCount: 1,
                keyMaterial: p0.sender.keyMaterial,
                entries: p0.encryptedEntries,
            }, {
                Authorization: 'Bearer invalid.jwt.token',
                TIMESTAMP: new Date().toISOString(),
                'REQUEST-ID': crypto.randomUUID(),
            });
            assert.strictEqual(badJwt.status, 401);

            await pushEncryptedPage({ txnId: 'txn-m3f-18', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });
            await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-18/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(hiReq.status, 'COMPLETED');

            // Late/duplicate error callback after COMPLETED must be ignored without regressing status
            const dupCb = await m3Callbacks.onHealthInfoHiuRequest({
                hiuId: 'HOSP_A_HIU',
                body: {
                    response: { requestId: hiReq.requestId },
                    hiRequest: { transactionId: 'txn-m3f-18', sessionStatus: 'FAILED' },
                    error: { code: 'LATE-DUP', message: 'Late duplicate callback' },
                },
            });
            assert.strictEqual(dupCb.result, 'IGNORED_ALREADY_COMPLETED');
            assert.strictEqual(hiReq.status, 'COMPLETED');
        });

        // 19. Fail-closed crypto gate + ABDM HIE-CM v3 receipt payload contract
        await runTest('M3F-19', 'Completion fails closed 503 when ABDM_M3_FIDELIUS_ENABLED=false; HIE-CM v3 notify shape verified', async () => {
            resetRuntime();
            await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-19' });

            process.env.ABDM_M3_FIDELIUS_ENABLED = 'false';
            try {
                const blocked = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-19/complete', {}, {
                    Authorization: `Bearer ${signAuthUser(docA)}`,
                });
                assert.strictEqual(blocked.status, 503);
                assert.strictEqual(blocked.body.code, 'M3E_RECEIPT_NOT_AUTHORIZED');
            } finally {
                process.env.ABDM_M3_FIDELIUS_ENABLED = 'true';
            }

            // Contract validation against validateReceiptNotification
            const check = m3Validation.validateReceiptNotification({
                sessionStatus: 'RECEIVED',
                hipId: 'HIP_EXT_1',
                statusResponses: [{ careContextReference: 'OPD-VISIT-1', hiStatus: 'VALID', description: 'OK' }],
            });
            assert.strictEqual(check.ok, true);
        });

        // 20. Zero PHI / private-key leakage across HTTP JSON, .toJSON(), and AbdmM3AuditEvent
        await runTest('M3F-20', 'Zero plaintext PHI, medication text, or private keys leaked in audit logs, summaries, or .toJSON()', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-20' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const secretMedText = 'SUPER_SECRET_CLINICAL_RX_XYZZY_9911';
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-leak-20', 'OP Visit', { medText: secretMedText }) }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-20', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            const compRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-20/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(compRes.status, 200);
            assert.ok(!compRes.rawText.includes(secretMedText));
            assert.ok(!compRes.rawText.includes(decSecrets.privateKeyPlain));

            const auditSerialized = JSON.stringify(auditStore.map((a) => a.toJSON()));
            assert.ok(!auditSerialized.includes(secretMedText), 'Audit log must NEVER contain FHIR plaintext');
            assert.ok(!auditSerialized.includes(decSecrets.privateKeyPlain), 'Audit log must NEVER contain private keys');

            const listRes = await httpJson(port, 'GET', '/api/abdm/m3/records', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.ok(!listRes.rawText.includes(secretMedText), 'GET /records summary list must NEVER leak raw FHIR bundle text');
            assert.ok(!recStore[0].toJSON().encryptedFhirBundle);
        });

        // 21. MED-M3F-01: Duplicate & concurrent /complete on PARTIAL_RECEIVED never sends duplicate receipt; transient retry still works
        await runTest('M3F-21', 'MED-M3F-01: Duplicate/concurrent /complete on PARTIAL_RECEIVED is idempotent; transient PARTIAL retry works', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({
                txnId: 'txn-m3f-21',
                hiTypes: ['OPConsultation'],
                careContexts: [{ careContextReference: 'OPD-VISIT-1' }, { careContextReference: 'OPD-VISIT-2' }],
            });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [
                    { careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-part-ok') },
                    { careContextReference: 'OPD-VISIT-2', payload: { resourceType: 'Bundle', type: 'document', entry: [] } },
                ],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-21', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            // Transient 503 on first notify attempt -> stays PARTIAL_RECEIVED with PENDING_RETRY and receiptSentAt === null
            gatewayCallLog.length = 0;
            gatewayBehavior = async () => {
                const e = new Error('Transient 503');
                e.status = 503;
                throw e;
            };
            const firstErr = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-21/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(firstErr.status, 503);
            const partialHi = hiReqStore.find((h) => h.transactionId === 'txn-m3f-21');
            assert.strictEqual(partialHi.status, 'PARTIAL_RECEIVED');
            assert.strictEqual(partialHi.receiptStatus, 'PENDING_RETRY');
            assert.strictEqual(partialHi.receiptSentAt, null);
            const savedReceiptReqId = partialHi.receiptRequestId;

            // Recover Gateway -> retry succeeds cleanly once, then duplicate & concurrent /complete never re-notify
            gatewayBehavior = async (_m, _u, opts) => ({ status: 202, requestId: opts.correlationId, data: {} });
            const retryOk = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-21/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(retryOk.status, 200);
            assert.strictEqual(retryOk.body.data.status, 'PARTIAL_RECEIVED');
            assert.strictEqual(retryOk.body.data.receiptRequestId, savedReceiptReqId);
            assert.strictEqual(partialHi.receiptStatus, 'SENT');
            assert.ok(partialHi.receiptSentAt);
            assert.strictEqual(gatewayCallLog.length, 2);

            const [dupA, dupB] = await Promise.all([
                httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-21/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` }),
                httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-21/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` }),
            ]);
            assert.strictEqual(dupA.status, 200);
            assert.strictEqual(dupB.status, 200);
            assert.strictEqual(dupA.body.data.duplicate, true);
            assert.strictEqual(dupB.body.data.duplicate, true);
            assert.strictEqual(dupA.body.data.status, 'PARTIAL_RECEIVED');
            assert.strictEqual(gatewayCallLog.length, 2, 'Duplicate/concurrent calls on already-sent PARTIAL_RECEIVED must NOT fire extra notify');
        });

        // 22. MED-M3F-02: Consent revoked while Gateway HTTP notify is awaiting response
        await runTest('M3F-22', 'MED-M3F-02: Consent REVOKED mid-Gateway HTTP RTT blocks COMPLETED commit & scrubs records/vault', async () => {
            resetRuntime();
            const { art, hiReq, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-22' });
            const decSecrets = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const p0 = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecrets.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-mid-http-rev') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-22', pageNumber: 0, pageCount: 1, keyMaterial: p0.sender.keyMaterial, entries: p0.encryptedEntries });

            // Simulate concurrent onConsentHiuNotify(REVOKED) running while Gateway HTTP call is awaiting response
            gatewayBehavior = async (_m, _u, opts) => {
                art.status = 'REVOKED';
                art.revokedAt = new Date();
                hiReq.status = 'FAILED';
                hiReq.errorCode = 'CONSENT_REVOKED';
                return { status: 202, requestId: opts && opts.correlationId, data: {} };
            };
            const revRttRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-22/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(revRttRes.status, 403);
            assert.strictEqual(revRttRes.body.code, 'CONSENT_REVOKED_OR_EXPIRED');
            assert.strictEqual(hiReq.status, 'FAILED', 'Must NEVER overwrite concurrent FAILED/REVOKED back to COMPLETED');
            assert.strictEqual(hiReq.completedAt, null);
            assert.strictEqual(hiReq.completionLockId, null);
            assert.ok(recStore.every((r) => r.purgedAt && !r.encryptedFhirBundle && r.summary.title === ''), 'Persisted records must be scrubbed after mid-HTTP revocation');
            assert.ok(txnStore.every((t) => t.decryptionStatus === 'PURGED'));
            assert.ok(auditStore.some((a) => a.action === 'HEALTH_INFO_COMPLETION_ABORTED'));
        });

        // 23. LOW-M3F-01: Strict correlationId UUID validation & duplicate collision protection
        await runTest('M3F-23', 'LOW-M3F-01: Enforces UUID correlationId, blocks 400 malformed, 409 duplicate & defaults server UUID', async () => {
            resetRuntime();
            const { reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-23a' });
            const decSecretsA = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT').getDecryptedEphemeralSecrets();
            const pA = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecretsA.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-corr-a') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-23a', pageNumber: 0, pageCount: 1, keyMaterial: pA.sender.keyMaterial, entries: pA.encryptedEntries });

            gatewayCallLog.length = 0;
            for (const badCorr of ['not-a-valid-uuid', '', 12345, 'header\r\ninject']) {
                const badRes = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-23a/complete', {
                    correlationId: badCorr,
                }, { Authorization: `Bearer ${signAuthUser(docA)}` });
                assert.strictEqual(badRes.status, 400);
                assert.strictEqual(badRes.body.code, 'INVALID_CORRELATION_ID');
            }
            assert.strictEqual(gatewayCallLog.length, 0);

            const validUuid = crypto.randomUUID().toUpperCase();
            const okCustom = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-23a/complete', {
                correlationId: validUuid,
            }, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(okCustom.status, 200);
            assert.strictEqual(okCustom.body.data.receiptRequestId, validUuid.toLowerCase());

            // Seed second transaction & test duplicate correlationId collision (409) + server-generated UUID fallback
            const seedB = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-23b' });
            const decSecretsB = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(seedB.hiReq._id)).getDecryptedEphemeralSecrets();
            const pB = await encryptPageEntries({
                receiverPublicSpkiB64: seedB.reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: decSecretsB.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-corr-b') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-23b', pageNumber: 0, pageCount: 1, keyMaterial: pB.sender.keyMaterial, entries: pB.encryptedEntries });

            gatewayCallLog.length = 0;
            const dupCorr = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-23b/complete', {
                correlationId: validUuid.toLowerCase(),
            }, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(dupCorr.status, 409);
            assert.strictEqual(dupCorr.body.code, 'DUPLICATE_CORRELATION_ID');
            assert.strictEqual(gatewayCallLog.length, 0);

            // Omitting correlationId generates a valid server UUID automatically
            const autoServerUuid = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-23b/complete', {}, {
                Authorization: `Bearer ${signAuthUser(docA)}`,
            });
            assert.strictEqual(autoServerUuid.status, 200);
            assert.ok(m3Validation.UUID_HEADER_REGEX.test(autoServerUuid.body.data.receiptRequestId));
        });

        // 24. LOW-M3F-02: Composition-less collection validation & zero summary exposure for revoked/expired/purged records
        await runTest('M3F-24', 'LOW-M3F-02: Rejects unconsented collection resources & hides summaries when revoked/expired/purged', async () => {
            resetRuntime();
            // Part A: Composition-less collection containing DiagnosticReport/Invoice under OPConsultation-only consent -> ERRORED
            const { hiReq: colHi, reqRes: colRes } = await seedActiveConsentAndHiReq({
                txnId: 'txn-m3f-24a',
                hiTypes: ['OPConsultation'],
            });
            const colVault = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(colHi._id)).getDecryptedEphemeralSecrets();
            const badCollection = await encryptPageEntries({
                receiverPublicSpkiB64: colRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: colVault.receiverNonceBase64,
                entries: [{
                    careContextReference: 'OPD-VISIT-1',
                    payload: {
                        resourceType: 'Bundle',
                        type: 'collection',
                        entry: [{ resource: { resourceType: 'DiagnosticReport', status: 'final' } }],
                    },
                }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-24a', pageNumber: 0, pageCount: 1, keyMaterial: badCollection.sender.keyMaterial, entries: badCollection.encryptedEntries });
            const colComp = await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-24a/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(colComp.status, 200);
            assert.strictEqual(colComp.body.data.status, 'FAILED');
            assert.strictEqual(colComp.body.data.persistedCount, 0);
            assert.strictEqual(colComp.body.data.statusResponses[0].hiStatus, 'ERRORED');

            // Part B: Verify summary redaction across valid -> REVOKED -> EXPIRED -> retention expired -> purged
            const { art, reqRes } = await seedActiveConsentAndHiReq({ txnId: 'txn-m3f-24b' });
            const recVault = txnStore.find((t) => t.recordType === 'EPHEMERAL_KEY_VAULT' && String(t.healthInfoRequestId) === String(hiReqStore.find((h) => h.transactionId === 'txn-m3f-24b')._id)).getDecryptedEphemeralSecrets();
            const okPage = await encryptPageEntries({
                receiverPublicSpkiB64: reqRes.keyMaterial.dhPublicKey.keyValue,
                receiverNonceB64: recVault.receiverNonceBase64,
                entries: [{ careContextReference: 'OPD-VISIT-1', payload: makeOpBundle('b-vis-24', 'Sensitive Cardiology Summary') }],
            });
            await pushEncryptedPage({ txnId: 'txn-m3f-24b', pageNumber: 0, pageCount: 1, keyMaterial: okPage.sender.keyMaterial, entries: okPage.encryptedEntries });
            await httpJson(port, 'POST', '/api/abdm/m3/health-info/requests/txn-m3f-24b/complete', {}, { Authorization: `Bearer ${signAuthUser(docA)}` });
            const recordDoc = recStore[0];
            const recordId = String(recordDoc._id);

            // 1. Valid consent -> summary visible cleanly
            const validList = await httpJson(port, 'GET', '/api/abdm/m3/records?transactionId=txn-m3f-24b', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(validList.status, 200);
            assert.strictEqual(validList.body.data.records[0].accessible, true);
            assert.strictEqual(validList.body.data.records[0].summary.title, 'Sensitive Cardiology Summary');

            // 2. Revoked consent (before ADMIN_PURGE even runs!) -> summary redacted & decrypt 403
            art.status = 'REVOKED';
            art.revokedAt = new Date();
            const revList = await httpJson(port, 'GET', '/api/abdm/m3/records?transactionId=txn-m3f-24b', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(revList.status, 200);
            assert.strictEqual(revList.body.data.records[0].summary, undefined);
            assert.strictEqual(revList.body.data.records[0].accessible, false);
            assert.ok(!revList.rawText.includes('Sensitive Cardiology Summary'));
            assert.strictEqual((await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(docA)}` })).status, 403);

            // 3. Expired consent -> summary redacted & decrypt 403
            art.status = 'EXPIRED';
            art.revokedAt = null;
            const expConsList = await httpJson(port, 'GET', '/api/abdm/m3/records?transactionId=txn-m3f-24b', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(expConsList.body.data.records[0].summary, undefined);
            assert.strictEqual((await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(docA)}` })).status, 403);

            // 4. Expired retention dataEraseAt -> toJSON & GET /records hide summary, decrypt blocked
            art.status = 'GRANTED';
            recordDoc.dataEraseAt = new Date(Date.now() - 1000);
            assert.strictEqual(recordDoc.toJSON().summary, undefined);
            const retExpList = await httpJson(port, 'GET', '/api/abdm/m3/records?transactionId=txn-m3f-24b', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(retExpList.body.data.records[0].summary, undefined);
            assert.strictEqual(retExpList.body.data.records[0].expired, true);
            assert.strictEqual((await httpJson(port, 'GET', `/api/abdm/m3/records/${recordId}`, null, { Authorization: `Bearer ${signAuthUser(docA)}` })).status, 410);

            // 5. Purged record -> summary scrubbed & inaccessible
            recordDoc.dataEraseAt = new Date(Date.now() + 86400000);
            recordDoc.purgeBundle(new Date());
            assert.strictEqual(recordDoc.toJSON().summary, undefined);
            const purgedList = await httpJson(port, 'GET', '/api/abdm/m3/records?transactionId=txn-m3f-24b', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
            assert.strictEqual(purgedList.body.data.records[0].summary, undefined);
            assert.strictEqual(purgedList.body.data.records[0].expired, true);
        });

        // 25. P1 Tasks 7 & 8: Recovery worker wiring + M3 runtime feature gating across routes, services, callbacks & gateway
        await runTest('M3F-25', 'P1 Tasks 7 & 8: M3 recovery worker skips disabled/disconnected & recovers when enabled; ABDM_M3_ENABLED=false fails closed 503', async () => {
            resetRuntime();
            const savedM3Enabled = process.env.ABDM_M3_ENABLED;
            try {
                // 1. Disconnected DB guard skips safely
                const sweepDisconnected = await m3DataFlow.runM3RecoverySweep();
                assert.strictEqual(sweepDisconnected.skipped, true);
                assert.strictEqual(sweepDisconnected.reason, 'db_not_connected');

                // 2. Runtime gating blocks routes, callbacks, gateway & services when ABDM_M3_ENABLED=false
                process.env.ABDM_M3_ENABLED = 'false';
                const disabledList = await httpJson(port, 'GET', '/api/abdm/m3/consents', null, { Authorization: `Bearer ${signAuthUser(docA)}` });
                assert.strictEqual(disabledList.status, 503);
                assert.strictEqual(disabledList.body.code, 'ABDM_M3_DISABLED');

                await assert.rejects(
                    () => m3DataFlow.completeHealthInfoTransfer({ hospitalId: docA.hospitalId, transactionId: 'txn-disabled' }),
                    (e) => e.status === 503 && e.code === 'ABDM_M3_DISABLED'
                );
                await assert.rejects(
                    () => m3Callbacks.handleDataPush({ headers: {}, body: {} }),
                    (e) => e.status === 503 && e.code === 'ABDM_M3_DISABLED'
                );
                const disabledRec = await m3DataFlow.recoverPendingCompletions({ hospitalId: docA.hospitalId });
                assert.strictEqual(disabledRec.disabled, true);
                assert.strictEqual(disabledRec.scanned, 0);

                // 3. Re-enable M3 -> verify server.js wires startM3RecoveryWorker & worker start/stop safe
                process.env.ABDM_M3_ENABLED = 'true';
                const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '../server.js'), 'utf8');
                assert.match(serverSrc, /startM3RecoveryWorker\(/);
                const timer = m3DataFlow.startM3RecoveryWorker({ intervalMs: 60000 });
                assert.ok(timer);
                m3DataFlow.stopM3RecoveryWorker();
            } finally {
                if (savedM3Enabled === undefined) delete process.env.ABDM_M3_ENABLED;
                else process.env.ABDM_M3_ENABLED = savedM3Enabled;
            }
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => jwksServer.close(resolve));

        if (savedPushJwks === undefined) delete process.env.ABDM_M3_DATA_PUSH_JWKS_URL;
        else process.env.ABDM_M3_DATA_PUSH_JWKS_URL = savedPushJwks;
        if (savedPushIss === undefined) delete process.env.ABDM_M3_DATA_PUSH_ISSUER;
        else process.env.ABDM_M3_DATA_PUSH_ISSUER = savedPushIss;
        if (savedPushAud === undefined) delete process.env.ABDM_M3_DATA_PUSH_AUDIENCE;
        else process.env.ABDM_M3_DATA_PUSH_AUDIENCE = savedPushAud;
        if (savedAllowedClients === undefined) delete process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS;
        else process.env.ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS = savedAllowedClients;
        if (savedFideliusFlag === undefined) delete process.env.ABDM_M3_FIDELIUS_ENABLED;
        else process.env.ABDM_M3_FIDELIUS_ENABLED = savedFideliusFlag;

        Hospital.findOne = origMethods.HospitalFindOne;
        Hospital.findById = origMethods.HospitalFindById;
        User.findOne = origMethods.UserFindOne;
        User.findById = origMethods.UserFindById;
        User.updateOne = origMethods.UserUpdateOne;
        Role.findById = origMethods.RoleFindById;
        Role.findOne = origMethods.RoleFindOne;
        PatientAuth.findOne = origMethods.PatientAuthFindOne;
        PatientAuth.findById = origMethods.PatientAuthFindById;
        AbdmM3ConsentArtefact.findOne = origMethods.ArtFindOne;
        AbdmM3ConsentArtefact.prototype.save = origMethods.ArtSave;
        AbdmM3HealthInfoRequest.findOne = origMethods.HiReqFindOne;
        AbdmM3HealthInfoRequest.find = origMethods.HiReqFind;
        AbdmM3HealthInfoRequest.findOneAndUpdate = origMethods.HiReqFindOneAndUpdate;
        AbdmM3HealthInfoRequest.updateOne = origMethods.HiReqUpdateOne;
        AbdmM3HealthInfoRequest.prototype.save = origMethods.HiReqSave;
        AbdmM3DataPushTxn.findOne = origMethods.TxnFindOne;
        AbdmM3DataPushTxn.find = origMethods.TxnFind;
        AbdmM3DataPushTxn.updateOne = origMethods.TxnUpdateOne;
        AbdmM3DataPushTxn.updateMany = origMethods.TxnUpdateMany;
        AbdmM3DataPushTxn.prototype.save = origMethods.TxnSave;
        AbdmM3RetrievedRecord.findOne = origMethods.RecFindOne;
        AbdmM3RetrievedRecord.find = origMethods.RecFind;
        AbdmM3RetrievedRecord.countDocuments = origMethods.RecCount;
        AbdmM3RetrievedRecord.prototype.save = origMethods.RecSave;
        AbdmM3AuditEvent.recordEvent = origMethods.AuditRecord;
        AbdmM3AuditEvent.find = origMethods.AuditFind;
        abdmClient.call = origMethods.AbdmCall;

        http.request = origHttpRequest;
        https.request = origHttpsRequest;
        axios.request = origAxiosRequest;
    }

    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    console.log('\n=====================================================================');
    console.log(` M3-F Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    console.log(` External Outbound HTTP Attempts Trapped: ${externalOutboundAttempts}`);
    console.log('=====================================================================\n');

    if (externalOutboundAttempts > 0 || failed > 0) {
        process.exit(1);
    }
    process.exit(0);
}

main().catch((err) => {
    console.error('Fatal M3-F test runner error:', err);
    process.exit(1);
});
