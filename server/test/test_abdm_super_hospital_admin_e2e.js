'use strict';
/**
 * Integration & Regression Suite: ABDM HIE-CM v3 Super Admin & Hospital Admin Correction
 * Verifies:
 *  - Platform Facility Directory (/api/abdm/bridge/facilities) + RBAC isolation
 *  - Facility Status, 9 Independent Operational Checks & Remediation (/bridge/hospitals/:id/status, /bridge/readiness)
 *  - HIP Registration 5-state Lifecycle, Duplicate Case-Insensitive Check, Overwrite Confirmation, Rollback on Failure, Verify & Audit History
 *  - Hospital Admin Read-Only Tenant Resolution & Next Required Action (/bridge/hospital)
 *  - M3 Feature Flag Gate & Status Endpoint (/api/abdm/m3/status with ABDM_M3_ENABLED=false & true) across Super Admin, Hospital Admin, Doctor, Receptionist, Demo
 */

const assert = require('assert');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const mongoose = require('mongoose');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'm3-super-hospital-test-secret';
process.env.ABDM_OUTBOUND_BLOCK = 'true';

const app = require('../src/app');
const { JWT_SECRET } = require('../src/config/jwt');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const Role = require('../src/models/role.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');
const AbdmBridge = require('../src/models/abdmBridge.model');
const AbdmInbox = require('../src/models/abdmInbox.model');
const AbdmReviewAudit = require('../src/models/abdmReviewAudit.model');
const AbdmConsentAgreement = require('../src/models/abdmConsentAgreement.model');
const AbdmScanShareQueue = require('../src/models/abdmScanShareQueue.model');
const abdmClient = require('../src/modules/abdm/abdm.client');
const abdmConfig = require('../src/modules/abdm/abdm.config');
const m3Config = require('../src/modules/abdm/m3/m3.config');

function makeChain(val) {
    const chain = {
        select() { return chain; },
        sort() { return chain; },
        limit() { return chain; },
        skip() { return chain; },
        populate() { return chain; },
        lean() { return Promise.resolve(val); },
        then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
        catch(reject) { return Promise.resolve(val).catch(reject); },
    };
    return chain;
}

function makeHospitalDoc(raw) {
    const doc = {
        ...raw,
        abdm: {
            enabled: Boolean(raw.abdm?.enabled),
            hipId: raw.abdm?.hipId || null,
            hiuId: raw.abdm?.hiuId || null,
            registrationStatus: raw.abdm?.registrationStatus ?? null,
            environment: raw.abdm?.environment ?? null,
            lastRegisteredAt: raw.abdm?.lastRegisteredAt ?? null,
            lastVerifiedAt: raw.abdm?.lastVerifiedAt ?? null,
            lastRegistrationError: raw.abdm?.lastRegistrationError ?? null,
            lastGatewayStatus: raw.abdm?.lastGatewayStatus ?? null,
            lastGatewayResponse: raw.abdm?.lastGatewayResponse ?? null,
            registrationHistory: Array.isArray(raw.abdm?.registrationHistory) ? [...raw.abdm.registrationHistory] : [],
        },
        set(pathStr, val) {
            const parts = String(pathStr).split('.');
            let cur = doc;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
                cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = val;
        },
        async save() {
            return doc;
        },
        lean() {
            return Promise.resolve({ ...doc });
        },
    };
    return doc;
}

const results = [];
async function runTest(id, title, fn) {
    try {
        await fn();
        results.push({ id, title, pass: true });
        console.log(`  PASS [${id}] ${title}`);
    } catch (err) {
        results.push({ id, title, pass: false, error: err });
        console.error(`  FAIL [${id}] ${title}:`, err.stack || err.message);
    }
}

async function main() {
    const pacHospId = new mongoose.Types.ObjectId();
    const unregClinicId = new mongoose.Types.ObjectId();
    const otherHospId = new mongoose.Types.ObjectId();

    const superAdminId = new mongoose.Types.ObjectId();
    const hospAdminId = new mongoose.Types.ObjectId();
    const clinicAdminId = new mongoose.Types.ObjectId();
    const doctorId = new mongoose.Types.ObjectId();
    const recepId = new mongoose.Types.ObjectId();
    const demoAdminId = new mongoose.Types.ObjectId();

    const store = new Map();
    const resetStore = () => {
        store.clear();
        store.set(String(pacHospId), makeHospitalDoc({
            _id: pacHospId,
            name: 'Pacific Hospital',
            clinicType: 'hospital',
            hospitalCode: 'PAC-001',
            isActive: true,
            abdm: { enabled: true, hipId: 'IN0810041464', hiuId: 'HIU-PAC-1', environment: 'sandbox' },
        }));
        store.set(String(unregClinicId), makeHospitalDoc({
            _id: unregClinicId,
            name: 'Sunrise Clinic',
            clinicType: 'clinic',
            clinicCode: 'SUN-CLN',
            isActive: true,
            abdm: { enabled: false },
        }));
        store.set(String(otherHospId), makeHospitalDoc({
            _id: otherHospId,
            name: 'Inactive Memorial',
            clinicType: 'hospital',
            hospitalCode: 'INACT-01',
            isActive: false,
            abdm: { enabled: false },
        }));
    };
    resetStore();

    const auditLog = [];

    // Save originals
    const orig = {
        userFindById: User.findById,
        userUpdateOne: User.updateOne,
        userIndexes: User.collection.indexes,
        cpIndexes: ClinicPatient.collection.indexes,
        roleFindById: Role.findById,
        roleFindOne: Role.findOne,
        hospFind: Hospital.find,
        hospFindById: Hospital.findById,
        hospFindOne: Hospital.findOne,
        auditCreate: AbdmM3AuditEvent.create,
        bridgeFindOne: AbdmBridge.findOne,
        inboxFindOne: AbdmInbox.findOne,
        reviewCount: AbdmReviewAudit.countDocuments,
        consentCount: AbdmConsentAgreement.countDocuments,
        queueCount: AbdmScanShareQueue.countDocuments,
        clientIsConfigured: abdmClient.isConfigured,
        clientAssertConfigured: abdmClient.assertConfigured,
        clientAddUpdateServices: abdmClient.addUpdateServices,
        clientGetBridgeServices: abdmClient.getBridgeServices,
        connDesc: Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState'),
        envBackup: { ...process.env },
    };

    // Fake readyState = 1 only at mongoose.connection for DB-backed controller paths without touching real DB
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });

    User.findById = (id) => {
        const s = String(id);
        if (s === String(superAdminId)) return makeChain({ _id: superAdminId, name: 'Super Admin', role: 'superadmin', isActive: true, hospitalId: null });
        if (s === String(hospAdminId)) return makeChain({ _id: hospAdminId, name: 'Pacific Admin', role: 'hospitaladmin', isActive: true, hospitalId: pacHospId });
        if (s === String(clinicAdminId)) return makeChain({ _id: clinicAdminId, name: 'Sunrise Clinic Admin', role: 'clinicadmin', isActive: true, hospitalId: unregClinicId });
        if (s === String(doctorId)) return makeChain({ _id: doctorId, name: 'Dr. Mehta', role: 'doctor', isActive: true, hospitalId: pacHospId });
        if (s === String(recepId)) return makeChain({ _id: recepId, name: 'Front Desk', role: 'receptionist', isActive: true, hospitalId: pacHospId });
        if (s === String(demoAdminId)) return makeChain({ _id: demoAdminId, name: 'Demo Admin', role: 'superadmin', isDemoAccount: true, isActive: true, hospitalId: null });
        return makeChain(null);
    };
    User.collection.indexes = async () => ([
        { name: 'user_abhaNumber_unique', key: { 'abdm.abhaNumber': 1 }, unique: true, partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string' } } },
        { name: 'user_abhaAddress_unique', key: { 'abdm.abhaAddress': 1 }, unique: true, partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string' } } },
    ]);
    ClinicPatient.collection.indexes = async () => ([
        { name: 'cp_abhaNumber_unique', key: { 'abdm.abhaNumber': 1 }, unique: true, partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string' } } },
        { name: 'cp_abhaAddress_unique', key: { 'abdm.abhaAddress': 1 }, unique: true, partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string' } } },
    ]);
    User.updateOne = async () => ({ acknowledged: true });
    Role.findById = () => makeChain({ _id: new mongoose.Types.ObjectId(), name: 'CustomRole', permissions: [] });
    Role.findOne = (q = {}) => {
        const rx = q?.name?.$regex;
        const matched = ['clinicadmin', 'hospitaladmin', 'doctor', 'receptionist', 'superadmin']
            .find((r) => (rx instanceof RegExp ? rx.test(r) : String(q?.name || '').toLowerCase() === r)) || 'staff';
        return makeChain({
            _id: new mongoose.Types.ObjectId(),
            name: matched,
            permissions: [],
            hospitalId: q?.hospitalId || pacHospId,
        });
    };

    Hospital.find = (filter = {}) => {
        let items = Array.from(store.values()).map((d) => ({ ...d, abdm: { ...d.abdm } }));
        if (filter.isActive && filter.isActive.$ne === false) {
            items = items.filter((h) => h.isActive !== false);
        }
        if (filter.clinicType === 'clinic') {
            items = items.filter((h) => h.clinicType === 'clinic');
        }
        const matchSubFilter = (doc, sub) => {
            if (!sub || typeof sub !== 'object') return true;
            if (sub.clinicType !== undefined) return doc.clinicType === sub.clinicType;
            if (sub.$or) return sub.$or.some((clause) => matchSubFilter(doc, clause));
            if (sub._id) return String(doc._id) === String(sub._id);
            if (sub.name instanceof RegExp) return sub.name.test(doc.name || '');
            if (sub.hospitalCode instanceof RegExp) return sub.hospitalCode.test(doc.hospitalCode || '');
            if (sub.clinicCode instanceof RegExp) return sub.clinicCode.test(doc.clinicCode || '');
            if (sub['abdm.hipId'] instanceof RegExp) return sub['abdm.hipId'].test(doc.abdm?.hipId || '');
            if (sub['abdm.hiuId'] instanceof RegExp) return sub['abdm.hiuId'].test(doc.abdm?.hiuId || '');
            return true;
        };
        if (filter.$or) items = items.filter((d) => filter.$or.some((c) => matchSubFilter(d, c)));
        if (filter.$and) items = items.filter((d) => filter.$and.every((c) => matchSubFilter(d, c)));
        return makeChain(items);
    };

    Hospital.findById = (id) => makeChain(store.get(String(id)) || null);
    Hospital.findOne = (query = {}) => {
        const excludedId = query._id?.$ne ? String(query._id.$ne) : null;
        const hipMatch = query['abdm.hipId'];
        const hiuMatch = query['abdm.hiuId'];
        const found = Array.from(store.values()).find((doc) => {
            if (excludedId && String(doc._id) === excludedId) return false;
            if (hipMatch instanceof RegExp) return Boolean(doc.abdm?.hipId && hipMatch.test(doc.abdm.hipId));
            if (typeof hipMatch === 'string') return doc.abdm?.hipId === hipMatch;
            if (hiuMatch instanceof RegExp) return Boolean(doc.abdm?.hiuId && hiuMatch.test(doc.abdm.hiuId));
            if (typeof hiuMatch === 'string') return doc.abdm?.hiuId === hiuMatch;
            return false;
        }) || null;
        return makeChain(found);
    };

    AbdmM3AuditEvent.create = async (doc) => { auditLog.push(doc); return doc; };
    AbdmBridge.findOne = () => makeChain(null);
    AbdmInbox.findOne = () => makeChain(null);
    AbdmReviewAudit.countDocuments = async () => 0;
    AbdmConsentAgreement.countDocuments = async () => 0;
    AbdmScanShareQueue.countDocuments = async () => 0;

    abdmClient.isConfigured = () => true;
    abdmClient.assertConfigured = () => {};

    const signFor = (userId, role, hospitalId = null) =>
        jwt.sign({ userId: String(userId), role, hospitalId: hospitalId ? String(hospitalId) : null }, JWT_SECRET, { expiresIn: '1h' });

    const superTok = signFor(superAdminId, 'superadmin', null);
    const hospAdminTok = signFor(hospAdminId, 'hospitaladmin', pacHospId);
    const clinicAdminTok = signFor(clinicAdminId, 'clinicadmin', unregClinicId);
    const doctorTok = signFor(doctorId, 'doctor', pacHospId);
    const recepTok = signFor(recepId, 'receptionist', pacHospId);
    const demoTok = signFor(demoAdminId, 'superadmin', null);

    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const api = axios.create({ baseURL: baseUrl, validateStatus: () => true });

    try {
        await runTest('SA-HA-01', 'Platform Facility Directory fetches live DB hospitals & clinics with counts and blocks non-platform roles', async () => {
            const deniedHosp = await api.get('/api/abdm/bridge/facilities', { headers: { Authorization: `Bearer ${hospAdminTok}` } });
            assert.strictEqual(deniedHosp.status, 403);

            const deniedDemo = await api.get('/api/abdm/bridge/facilities', { headers: { Authorization: `Bearer ${demoTok}` } });
            assert.strictEqual(deniedDemo.status, 403);

            const res = await api.get('/api/abdm/bridge/facilities', { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.data.success, true);
            assert.strictEqual(res.data.total, 2); // Inactive facility excluded by default
            assert.strictEqual(res.data.counts.hospitals, 1);
            assert.strictEqual(res.data.counts.clinics, 1);
            const pac = res.data.facilities.find((f) => f.hospitalId === String(pacHospId));
            const sun = res.data.facilities.find((f) => f.hospitalId === String(unregClinicId));
            assert.strictEqual(pac.registrationStatus, 'REGISTERED');
            assert.strictEqual(pac.hipId, 'IN0810041464');
            assert.strictEqual(sun.registrationStatus, 'NOT_REGISTERED');
            assert.strictEqual(sun.facilityType, 'clinic');

            const filteredClinics = await api.get('/api/abdm/bridge/facilities?clinicType=clinic', { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(filteredClinics.status, 200);
            assert.strictEqual(filteredClinics.data.facilities.length, 1);
            assert.strictEqual(filteredClinics.data.facilities[0].name, 'Sunrise Clinic');
        });

        await runTest('SA-HA-02', '9 independent operational readiness checks never fabricate Redis green and provide remediation', async () => {
            delete process.env.REDIS_URL;
            delete process.env.ABDM_M3_ENABLED;

            const statusRes = await api.get(`/api/abdm/bridge/hospitals/${pacHospId}/status`, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(statusRes.status, 200);
            const { checks } = statusRes.data.readiness;
            const keys = [
                'clientCredentials',
                'tokenEncryption',
                'callbackUrl',
                'jwks',
                'mongoIndexes',
                'redisRateLimit',
                'outboundPolicy',
                'hipRegistration',
                'm3Configuration',
            ];
            for (const k of keys) {
                assert(checks[k], `Missing readiness check: ${k}`);
                assert(['PASS', 'WARN', 'FAIL'].includes(checks[k].status), `Invalid status for ${k}`);
            }
            // Redis unconfigured must be WARN / ready=false (NEVER green PASS!)
            assert.strictEqual(checks.redisRateLimit.ready, false);
            assert.strictEqual(checks.redisRateLimit.status, 'WARN');
            assert(checks.redisRateLimit.remediation);
            // Registered facility HIP check must be PASS
            assert.strictEqual(checks.hipRegistration.status, 'PASS');
            assert.strictEqual(checks.hipRegistration.ready, true);
            // Unregistered clinic must be FAIL with remediation
            const clinicRes = await api.get(`/api/abdm/bridge/hospitals/${unregClinicId}/status`, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(clinicRes.status, 200);
            assert.strictEqual(clinicRes.data.readiness.checks.hipRegistration.status, 'FAIL');
            assert.strictEqual(clinicRes.data.nextRequiredAction.step, 'ASSIGN_HIP_ID');
        });

        await runTest('SA-HA-03', 'HIP Registration validates ownership, type, duplicate case-insensitivity, overwrite guard, Gateway failures & history', async () => {
            resetStore();
            let gatewayCalls = 0;
            abdmClient.addUpdateServices = async () => {
                gatewayCalls += 1;
                return { status: 200, services: [{ id: 'CLINIC_HIP_99' }], data: { updated: true } };
            };

            // 1. Inactive facility rejected
            const inactRes = await api.put(`/api/abdm/bridge/hospitals/${otherHospId}/hip`, {
                hipId: 'INACT_HIP_1',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(inactRes.status, 400);

            // 2. Facility type mismatch rejected
            const typeMismatch = await api.put(`/api/abdm/bridge/hospitals/${unregClinicId}/hip`, {
                hipId: 'CLINIC_HIP_99',
                expectedFacilityType: 'hospital',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(typeMismatch.status, 409);

            // 3. Duplicate HIP ID (case-insensitive) rejected
            const dupRes = await api.put(`/api/abdm/bridge/hospitals/${unregClinicId}/hip`, {
                hipId: 'in0810041464',
                expectedFacilityType: 'clinic',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(dupRes.status, 409);
            assert.strictEqual(gatewayCalls, 0);

            // 4. Gateway failure preserves ENTERED mapping (never rolls back to stale, never marks enabled=true)
            abdmClient.addUpdateServices = async () => {
                const e = new Error('Please make a valid request.');
                e.status = 400;
                e.responseData = { code: 1000, message: 'Please make a valid request.', details: [{ attribute: { key: 'name' }, message: 'Facility name mismatch' }] };
                throw e;
            };
            const failUpdate = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/hip`, {
                hipId: 'NEW_HIP_PAC',
                confirmReplace: true,
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(failUpdate.status, 400);
            assert.strictEqual(failUpdate.data.mappingPreserved, true);
            assert.strictEqual(failUpdate.data.hipId, 'NEW_HIP_PAC');
            const pacDocAfterFail = store.get(String(pacHospId));
            assert.strictEqual(pacDocAfterFail.abdm.hipId, 'NEW_HIP_PAC', 'Entered HIP ID mapping must be preserved on Gateway failure');
            assert.strictEqual(pacDocAfterFail.abdm.enabled, false, 'Failed registration must NOT leave enabled=true');
            assert.strictEqual(pacDocAfterFail.abdm.registrationStatus, 'FAILED');
            assert(pacDocAfterFail.abdm.lastRegistrationError.includes('Please make a valid request'));
            assert(pacDocAfterFail.abdm.lastRegistrationError.includes('Facility name mismatch'));
            assert.strictEqual(pacDocAfterFail.abdm.lastGatewayStatus, 400);

            // Restore Pacific Hospital mapping via Save Mapping before checking overwrite guard
            const pacRestoreMap = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/mapping`, {
                hipId: 'IN0810041464',
                confirmReplace: true,
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(pacRestoreMap.status, 200);
            assert.strictEqual(pacRestoreMap.data.registrationStatus, 'NOT_REGISTERED');
            assert.strictEqual(pacRestoreMap.data.enabled, false);

            // 5. Changing existing HIP ID without confirmReplace is rejected on BOTH /mapping and /hip
            const noConfirmMap = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/mapping`, {
                hipId: 'OTHER_NEW_HIP',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(noConfirmMap.status, 409);

            const noConfirm = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/hip`, {
                hipId: 'NEW_HIP_PAC',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(noConfirm.status, 409);

            // 6. Successful registration sets REGISTERED, preserves history & writes audit with actor metadata
            abdmClient.addUpdateServices = async (services) => ({ status: 200, services, data: { accepted: true } });
            const okRes = await api.put(`/api/abdm/bridge/hospitals/${unregClinicId}/hip`, {
                hipId: 'CLINIC_HIP_99',
                expectedFacilityType: 'clinic',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(okRes.status, 200);
            assert.strictEqual(okRes.data.registrationStatus, 'REGISTERED');
            assert.strictEqual(okRes.data.registeredByName, 'Super Admin');
            const clinicAfter = store.get(String(unregClinicId));
            assert.strictEqual(clinicAfter.abdm.hipId, 'CLINIC_HIP_99');
            assert(clinicAfter.abdm.registrationHistory.length >= 2);
            const lastRegEntry = clinicAfter.abdm.registrationHistory[clinicAfter.abdm.registrationHistory.length - 1];
            assert.strictEqual(lastRegEntry.actorName, 'Super Admin');
            assert(lastRegEntry.requestedAt);
            assert(lastRegEntry.verifiedAt);
            assert(auditLog.some((a) => a.action === 'BRIDGE_HIP_REGISTER' && a.outcome === 'SUCCESS'));

            // 7. Verify endpoint checks getBridgeServices() and handles negative failure
            abdmClient.getBridgeServices = async () => ({
                status: 200,
                data: [{ id: 'CLINIC_HIP_99', name: 'Sunrise Clinic', type: 'HIP', active: true }],
            });
            const verOk = await api.post(`/api/abdm/bridge/hospitals/${unregClinicId}/verify`, {}, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(verOk.status, 200);
            assert.strictEqual(verOk.data.verified, true);
            assert.strictEqual(verOk.data.registrationStatus, 'REGISTERED');
            assert(verOk.data.lastVerifiedAt);

            abdmClient.getBridgeServices = async () => {
                const e = new Error('Gateway verification timeout');
                e.status = 504;
                throw e;
            };
            const verFail = await api.post(`/api/abdm/bridge/hospitals/${unregClinicId}/verify`, {}, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(verFail.status, 502);
        });

        await runTest('SA-HA-06', 'Separate Save Mapping, Multi-Hospital/Clinic Isolation, Input Validation, Concurrent Lock & PUT Payload Contract', async () => {
            resetStore();
            const secondHospId = new mongoose.Types.ObjectId();
            store.set(String(secondHospId), makeHospitalDoc({
                _id: secondHospId,
                name: 'Apex Heart Hospital',
                clinicType: 'hospital',
                hospitalCode: 'APX-02',
                isActive: true,
                abdm: { enabled: false },
            }));

            let putCalls = 0;
            abdmClient.addUpdateServices = async () => { putCalls += 1; return { status: 200, data: {} }; };

            // 1. Empty & invalid HIP ID formats rejected cleanly without hitting Gateway
            const emptyRes = await api.put(`/api/abdm/bridge/hospitals/${secondHospId}/mapping`, {
                hipId: '   ',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(emptyRes.status, 400);

            const invalidFmtRes = await api.put(`/api/abdm/bridge/hospitals/${secondHospId}/mapping`, {
                hipId: 'INVALID HIP ID!',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(invalidFmtRes.status, 400);
            assert.strictEqual(putCalls, 0);

            // 2. Duplicate HIP ID across hospitals rejected on Save Mapping (case-insensitive)
            const dupSave = await api.put(`/api/abdm/bridge/hospitals/${secondHospId}/mapping`, {
                hipId: 'in0810041464',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(dupSave.status, 409);

            // 3. Save Mapping succeeds locally without marking REGISTERED or calling Gateway
            const saveSecond = await api.put(`/api/abdm/bridge/hospitals/${secondHospId}/mapping`, {
                hipId: 'IN_APEX_HOSP_22',
                hiuId: 'HIU_APEX_22',
                expectedFacilityType: 'hospital',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(saveSecond.status, 200);
            assert.strictEqual(saveSecond.data.hipId, 'IN_APEX_HOSP_22');
            assert.strictEqual(saveSecond.data.hiuId, 'HIU_APEX_22');
            assert.strictEqual(saveSecond.data.registrationStatus, 'NOT_REGISTERED');
            assert.strictEqual(saveSecond.data.enabled, false);
            assert.strictEqual(saveSecond.data.lastMappedByName, 'Super Admin');
            assert.strictEqual(putCalls, 0, 'Save Mapping must never call ABDM Bridge PUT');

            // 4. Clinic manual mapping works independently without mixing history with hospitals
            const saveClinic = await api.put(`/api/abdm/bridge/hospitals/${unregClinicId}/mapping`, {
                hipId: 'IN_SUNRISE_CLN_88',
                expectedFacilityType: 'clinic',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(saveClinic.status, 200);
            assert.strictEqual(saveClinic.data.registrationStatus, 'NOT_REGISTERED');

            const apexStatus = await api.get(`/api/abdm/bridge/hospitals/${secondHospId}/status`, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            const clinicStatus = await api.get(`/api/abdm/bridge/hospitals/${unregClinicId}/status`, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(apexStatus.data.hipId, 'IN_APEX_HOSP_22');
            assert.strictEqual(clinicStatus.data.hipId, 'IN_SUNRISE_CLN_88');
            assert(apexStatus.data.registrationHistory.every((h) => h.hipId === 'IN_APEX_HOSP_22'));
            assert(clinicStatus.data.registrationHistory.every((h) => h.hipId === 'IN_SUNRISE_CLN_88'));
            assert.strictEqual(apexStatus.data.nextRequiredAction.step, 'REGISTER_ON_BRIDGE');

            // 5. Hospital Admin strictly forbidden from /mapping
            const hospAdminMapDenied = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/mapping`, {
                hipId: 'SPOOF_HIP',
            }, { headers: { Authorization: `Bearer ${hospAdminTok}` } });
            assert.strictEqual(hospAdminMapDenied.status, 403);

            // 6. Verify REAL abdmClient.addUpdateServices strict contract validation & sanitized array construction
            abdmClient.addUpdateServices = orig.clientAddUpdateServices;
            const origCall = abdmClient.call;
            const capturedCalls = [];
            abdmClient.call = async (method, url, opts) => {
                capturedCalls.push({ method, url, body: opts.body });
                return { status: 200, data: { updated: true } };
            };
            try {
                // Reject empty alias arrays or blank name before calling Gateway cleanly
                await assert.rejects(
                    () => abdmClient.addUpdateServices([{ id: 'BAD HIP!', name: 'Test' }]),
                    (err) => err.status === 400 && err.abdmCode === 'ABDM_BRIDGE_INVALID_SERVICE_ID'
                );
                await assert.rejects(
                    () => abdmClient.addUpdateServices([{ id: 'IN_VALID_1', name: 'X' }]),
                    (err) => err.status === 400 && err.abdmCode === 'ABDM_BRIDGE_INVALID_SERVICE_NAME'
                );
                await assert.rejects(
                    () => abdmClient.addUpdateServices([{ id: 'IN_VALID_1', name: 'Valid Hospital', type: 'INVALID' }]),
                    (err) => err.status === 400 && err.abdmCode === 'ABDM_BRIDGE_INVALID_SERVICE_TYPE'
                );
                assert.strictEqual(capturedCalls.length, 0);

                // Blank alias array falls back cleanly to [name] so ABDM DevService never receives alias: []
                const validRes = await abdmClient.addUpdateServices([{
                    id: 'IN_APEX_HOSP_22',
                    name: 'Apex Heart Hospital',
                    type: 'HIP',
                    active: true,
                    alias: ['   '],
                }]);
                assert.strictEqual(validRes.status, 200);
                assert.strictEqual(capturedCalls.length, 1);
                assert.strictEqual(capturedCalls[0].method, 'put');
                assert.deepStrictEqual(capturedCalls[0].body, [{
                    id: 'IN_APEX_HOSP_22',
                    name: 'Apex Heart Hospital',
                    type: 'HIP',
                    active: true,
                    alias: ['Apex Heart Hospital'],
                }]);
            } finally {
                abdmClient.call = origCall;
            }

            // 7. Concurrent Bridge registration requests for the same facility return 409 lock
            let releaseSlowPut;
            const slowGate = new Promise((resolve) => { releaseSlowPut = resolve; });
            abdmClient.addUpdateServices = async (services) => {
                await slowGate;
                return { status: 200, services, data: { ok: true } };
            };
            const firstPromise = api.put(`/api/abdm/bridge/hospitals/${secondHospId}/hip`, {
                hipId: 'IN_APEX_HOSP_22',
                expectedFacilityType: 'hospital',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            await new Promise((r) => setTimeout(r, 40));
            const secondConcurrent = await api.put(`/api/abdm/bridge/hospitals/${secondHospId}/hip`, {
                hipId: 'IN_APEX_HOSP_22',
                expectedFacilityType: 'hospital',
            }, { headers: { Authorization: `Bearer ${superTok}` } });
            assert.strictEqual(secondConcurrent.status, 409);
            releaseSlowPut();
            const firstRes = await firstPromise;
            assert.strictEqual(firstRes.status, 200);
        });

        await runTest('SA-HA-04', 'Hospital Admin / Clinic Admin sees own read-only tenant context and cannot perform platform mutations or cross-tenant spoofing', async () => {
            resetStore();
            const hospStatus = await api.get(`/api/abdm/bridge/hospital?hospitalId=${unregClinicId}`, {
                headers: { Authorization: `Bearer ${hospAdminTok}` },
            });
            assert.strictEqual(hospStatus.status, 200);
            // Must resolve to Pacific Hospital from token, ignoring query param
            assert.strictEqual(hospStatus.data.hospitalId, String(pacHospId));
            assert.strictEqual(hospStatus.data.facilityName, 'Pacific Hospital');
            assert.strictEqual(hospStatus.data.hipId, 'IN0810041464');
            assert.strictEqual(hospStatus.data.registrationStatus, 'REGISTERED');

            // Clinic admin unregistered next action check
            const clinicStatus = await api.get('/api/abdm/bridge/hospital', {
                headers: { Authorization: `Bearer ${clinicAdminTok}` },
            });
            assert.strictEqual(clinicStatus.status, 200);
            assert.strictEqual(clinicStatus.data.hospitalId, String(unregClinicId));
            assert.strictEqual(clinicStatus.data.hipId, null);
            assert.strictEqual(clinicStatus.data.registrationStatus, 'NOT_REGISTERED');
            assert.strictEqual(clinicStatus.data.nextRequiredAction.step, 'ASSIGN_HIP_ID');

            // Hospital admin forbidden from mutating any HIP registration or viewing other hospital status
            const mutDenied = await api.put(`/api/abdm/bridge/hospitals/${pacHospId}/hip`, {
                hipId: 'HACKED_HIP',
            }, { headers: { Authorization: `Bearer ${hospAdminTok}` } });
            assert.strictEqual(mutDenied.status, 403);

            const otherDenied = await api.get(`/api/abdm/bridge/hospitals/${unregClinicId}/status`, {
                headers: { Authorization: `Bearer ${hospAdminTok}` },
            });
            assert.strictEqual(otherDenied.status, 403);
        });

        await runTest('SA-HA-05', 'M3 /api/abdm/m3/status respects ABDM_M3_ENABLED=false & true across Super Admin, Hospital Admin, Doctor & denies excluded roles', async () => {
            process.env.ABDM_M3_ENABLED = 'false';
            assert.strictEqual(m3Config.isM3Enabled(), false);

            // Doctor allowed to query /status (even though /readiness is admin-only!)
            const docDisabledStatus = await api.get('/api/abdm/m3/status', {
                headers: { Authorization: `Bearer ${doctorTok}` },
            });
            assert.strictEqual(docDisabledStatus.status, 200);
            assert.strictEqual(docDisabledStatus.data.data.runtimeActive, false);
            assert.strictEqual(docDisabledStatus.data.data.facility.name, 'Pacific Hospital');
            assert.strictEqual(docDisabledStatus.data.data.prerequisiteChecks.featureFlag.ready, false);

            // Operational endpoints remain fail-closed 503 when ABDM_M3_ENABLED=false
            const opDisabled = await api.get('/api/abdm/m3/overview', {
                headers: { Authorization: `Bearer ${doctorTok}` },
            });
            assert.strictEqual(opDisabled.status, 503);
            assert.strictEqual(opDisabled.data.code, 'ABDM_M3_DISABLED');

            // Super Admin can inspect /status with or without hospitalId; non-existent facility returns 404
            const superNoHosp = await api.get('/api/abdm/m3/status', {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(superNoHosp.status, 200);
            assert.strictEqual(superNoHosp.data.data.facility, null);

            const missingFac = new mongoose.Types.ObjectId();
            const superMissing = await api.get(`/api/abdm/m3/status?hospitalId=${missingFac}`, {
                headers: { Authorization: `Bearer ${superTok}` },
            });
            assert.strictEqual(superMissing.status, 404);

            // Receptionist & Demo accounts denied 403
            const recDenied = await api.get('/api/abdm/m3/status', { headers: { Authorization: `Bearer ${recepTok}` } });
            assert.strictEqual(recDenied.status, 403);
            const demoDenied = await api.get('/api/abdm/m3/status', { headers: { Authorization: `Bearer ${demoTok}` } });
            assert.strictEqual(demoDenied.status, 403);

            // Hospital Admin cross-tenant spoof ignored on M3 status & overview
            process.env.ABDM_M3_ENABLED = 'true';
            assert.strictEqual(m3Config.isM3Enabled(), true);
            const hospEnabled = await api.get(`/api/abdm/m3/status?hospitalId=${unregClinicId}`, {
                headers: { Authorization: `Bearer ${hospAdminTok}` },
            });
            assert.strictEqual(hospEnabled.status, 200);
            assert.strictEqual(hospEnabled.data.data.runtimeActive, true);
            assert.strictEqual(hospEnabled.data.data.facility.hospitalId, String(pacHospId));

            // Confirm config env read helper
            assert.strictEqual(typeof abdmConfig.getReadinessReport().env, 'string');
        });
    } finally {
        server.close();
        if (orig.connDesc) Object.defineProperty(mongoose.connection, 'readyState', orig.connDesc);
        User.findById = orig.userFindById;
        User.updateOne = orig.userUpdateOne;
        User.collection.indexes = orig.userIndexes;
        ClinicPatient.collection.indexes = orig.cpIndexes;
        Role.findById = orig.roleFindById;
        Role.findOne = orig.roleFindOne;
        Hospital.find = orig.hospFind;
        Hospital.findById = orig.hospFindById;
        Hospital.findOne = orig.hospFindOne;
        AbdmM3AuditEvent.create = orig.auditCreate;
        AbdmBridge.findOne = orig.bridgeFindOne;
        AbdmInbox.findOne = orig.inboxFindOne;
        AbdmReviewAudit.countDocuments = orig.reviewCount;
        AbdmConsentAgreement.countDocuments = orig.consentCount;
        AbdmScanShareQueue.countDocuments = orig.queueCount;
        abdmClient.isConfigured = orig.clientIsConfigured;
        abdmClient.assertConfigured = orig.clientAssertConfigured;
        abdmClient.addUpdateServices = orig.clientAddUpdateServices;
        abdmClient.getBridgeServices = orig.clientGetBridgeServices;
        process.env = orig.envBackup;
    }

    const passed = results.filter((r) => r.pass).length;
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\nSuper/Hospital Admin ABDM Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
