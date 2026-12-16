'use strict';

/**
 * ABDM M3 HIU Placement, Multi-Tenant Auto-Resolution & RBAC Verification Suite
 *
 * Verifies:
 *  1. Frontend (`abdmAccess.js`) & Backend (`m3.validation.js`) parity across all roles:
 *     - Hospital Admin / Clinic Admin (clinical summary/initiate/readiness/purge allowed; DECRYPT_FHIR denied)
 *     - Doctor / Clinic Doctor / Resident (patient clinical initiate + decrypt allowed; readiness/purge denied)
 *     - Reception / Accountant / Pharmacist / Lab Tech (unconditionally denied 403)
 *     - Doctor Assistant / Clinical Assistant (denied by default; allowed ONLY with explicit abdm_hiu_* custom perm)
 *     - Super Admin / Central Admin (readiness/config only; patient operational HIU denied 403)
 *  2. HTTP-level `/api/abdm/m3/*` multi-tenant isolation & tamper immunity:
 *     - `?hospitalId=`, `x-hospital-id`, and `body.hospitalId` spoofing ignored/locked for non-platform users
 *     - Cross-tenant patient consent initiation rejected (404 PATIENT_NOT_FOUND_IN_TENANT)
 *     - Missing facility HIU ID reported clearly without falling back to another hospital or hardcoded ID
 *     - Super Admin denied 403 on operational HIU routes (`/overview`, `/consents`, `/patients/search`, `/health-info/requests`, `/records`)
 *       while retaining `/readiness` and `/status`
 *  3. Source-level UI placement checks across Super Admin, Hospital Admin, Clinic Admin, Layout, HIU Page & Doctor Patient Details.
 */

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;

const fs = require('fs');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');
const assert = require('assert');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const tenantDbModule = require('../src/db/tenantDb');
tenantDbModule.getTenantConnection = async () => null;
const tenantMiddleware = require('../src/middleware/tenantMiddleware');
tenantMiddleware.resolveTenant = async (req, _res, next) => {
    req.tenantDb = null;
    req.hospitalId = req.user && req.user.hospitalId ? req.user.hospitalId : null;
    next();
};

const { JWT_SECRET } = require('../src/config/jwt');
const express = require('express');
const app = require('../src/app');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const Role = require('../src/models/role.model');
const Hospital = require('../src/models/hospital.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../src/models/abdmM3AuditEvent.model');
const m3Validation = require('../src/modules/abdm/m3/m3.validation');
const m3Gateway = require('../src/modules/abdm/m3/m3.gateway.service');

const ROOT = path.resolve(__dirname, '..', '..');

function makeChain(val) {
    return {
        select() { return this; },
        populate() { return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean: async () => val,
        then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
    };
}

function signToken(payload) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn: '1h' });
}

function httpJson(port, method, urlPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const raw = body ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers: {
                ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
                ...headers,
            },
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = text; }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
    });
}

async function run() {
    const results = [];
    async function runTest(id, name, fn) {
        try {
            await fn();
            console.log(`PASS [${id}] ${name}`);
            results.push({ id, pass: true });
        } catch (err) {
            console.error(`FAIL [${id}] ${name}:`, err && err.stack ? err.stack : err);
            results.push({ id, pass: false, err });
        }
    }

    const abdmAccessMod = await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'utils', 'abdmAccess.js')).href);

    await runTest('M3-PLACE-RBAC-01', 'Frontend abdmAccess.js & Backend evaluateM3Access parity across all HIU roles', () => {
        const hA = new mongoose.Types.ObjectId();
        const hB = new mongoose.Types.ObjectId();

        // 1. Hospital Admin & Clinic Admin (including role variants + top-level login permissions without _roleData):
        //    HIU dashboard/initiate OK, FHIR decryption blocked unless explicit clinical permission
        const adminVariants = [
            { _id: new mongoose.Types.ObjectId(), role: 'hospitaladmin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'hospital_admin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'hospital-admin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'Hospital Admin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'Hospital Administrator', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'clinicadmin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'clinic_admin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'clinic-admin', hospitalId: hA },
            { _id: new mongoose.Types.ObjectId(), role: 'Admin', hospitalId: hA, permissions: ['admin_manage_roles', 'admin_view_stats'] },
            { _id: new mongoose.Types.ObjectId(), role: 'Admin', hospitalId: hA, permissions: ['*'] },
            { _id: new mongoose.Types.ObjectId(), role: String(new mongoose.Types.ObjectId()), roleName: 'hospitaladmin', hospitalId: { _id: String(hA) }, permissions: ['admin_manage_roles'] },
            { _id: new mongoose.Types.ObjectId(), role: 'Hospital Manager', hospitalId: hA, permissions: ['abdm_hiu_manage'] },
        ];
        for (const u of adminVariants) {
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'VIEW_SUMMARY' }).allowed, true, `Backend VIEW_SUMMARY failed for ${u.role}/${u.roleName}`);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'VIEW_SUMMARY'), true, `Frontend VIEW_SUMMARY failed for ${u.role}/${u.roleName}`);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuSummary(u), true, `Frontend canAccessM3HiuSummary failed for ${u.role}/${u.roleName}`);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(u), true, `Frontend canAccessM3HiuStaffRoute failed for ${u.role}/${u.roleName}`);
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'INITIATE' }).allowed, true, `Backend INITIATE failed for ${u.role}/${u.roleName}`);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'INITIATE'), true, `Frontend INITIATE failed for ${u.role}/${u.roleName}`);
            const expectsDecrypt = Array.isArray(u.permissions) && u.permissions.includes('abdm_hiu_manage');
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'DECRYPT_FHIR' }).allowed, expectsDecrypt, `Backend DECRYPT_FHIR mismatch for ${u.role}`);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'DECRYPT_FHIR'), expectsDecrypt, `Frontend DECRYPT_FHIR mismatch for ${u.role}`);
        }
        // Admin without any governance/ABDM permissions remains denied
        const unprivilegedAdmin = { _id: new mongoose.Types.ObjectId(), role: 'admin', hospitalId: hA, permissions: [] };
        assert.strictEqual(m3Validation.evaluateM3Access(unprivilegedAdmin, { action: 'VIEW_SUMMARY' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuSummary(unprivilegedAdmin), false);

        // 2. Doctor / Clinic Doctor / Resident: clinical actions OK, readiness/purge blocked
        for (const role of ['doctor', 'clinic_doctor', 'resident']) {
            const u = { _id: new mongoose.Types.ObjectId(), role, hospitalId: hA };
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'INITIATE' }).allowed, true);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'INITIATE'), true);
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'DECRYPT_FHIR' }).allowed, true);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'DECRYPT_FHIR'), true);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(u), true);
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'READINESS' }).allowed, false);
            assert.strictEqual(abdmAccessMod.canInspectM3Readiness(u), false);
        }

        // 3. Excluded non-clinical roles unconditionally denied even with unrelated or HIU permissions
        for (const role of ['accountant', 'pharmacist', 'lab_technician', 'lab_receptionist']) {
            const u = {
                _id: new mongoose.Types.ObjectId(),
                role,
                hospitalId: hA,
                _roleData: { name: role, hospitalId: hA, permissions: ['abdm_hiu_view', 'abdm_hiu_manage'] },
            };
            assert.strictEqual(m3Validation.evaluateM3Access(u, { action: 'VIEW_SUMMARY' }).allowed, false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(u, 'VIEW_SUMMARY'), false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(u), false);
        }

        // 3b. Reception / Receptionist: denied by default; allowed ONLY with explicit ABDM HIU permissions in matching hospitalId
        for (const recRole of ['reception', 'receptionist', 'frontdesk']) {
            const recDefault = {
                _id: new mongoose.Types.ObjectId(),
                role: recRole,
                hospitalId: hA,
                _roleData: { name: recRole, hospitalId: hA, permissions: ['appointment_manage', 'patient_view', 'reception_access'] },
            };
            assert.strictEqual(m3Validation.evaluateM3Access(recDefault, { action: 'VIEW_SUMMARY' }).allowed, false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(recDefault, 'VIEW_SUMMARY'), false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recDefault), false);
        }

        const recViewOnly = {
            _id: new mongoose.Types.ObjectId(),
            role: 'receptionist',
            hospitalId: hA,
            _roleData: { name: 'Receptionist', hospitalId: hA, permissions: ['reception_access', 'abdm_hiu_view'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(recViewOnly, { action: 'VIEW_SUMMARY' }).allowed, true);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recViewOnly), true);
        assert.strictEqual(m3Validation.evaluateM3Access(recViewOnly, { action: 'INITIATE' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(recViewOnly, 'INITIATE'), false);
        assert.strictEqual(m3Validation.evaluateM3Access(recViewOnly, { action: 'READINESS' }).allowed, false);

        const recManage = {
            _id: new mongoose.Types.ObjectId(),
            role: 'receptionist',
            hospitalId: hA,
            _roleData: { name: 'Receptionist', hospitalId: hA, permissions: ['reception_access', 'abdm_hiu_manage'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(recManage, { action: 'VIEW_SUMMARY' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access(recManage, { action: 'INITIATE' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access(recManage, { action: 'READINESS' }).allowed, true);
        assert.strictEqual(m3Validation.evaluateM3Access(recManage, { action: 'ADMIN_PURGE' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recManage), true);

        const recDemoDenied = {
            _id: new mongoose.Types.ObjectId(),
            role: 'receptionist',
            hospitalId: hA,
            isDemoAccount: true,
            _roleData: { name: 'Receptionist', hospitalId: hA, permissions: ['abdm_hiu_manage'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(recDemoDenied, { action: 'VIEW_SUMMARY' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recDemoDenied), false);
        assert.strictEqual(abdmAccessMod.isReceptionDemoModeUser, undefined);

        // Authorized Pacific Hospital product-demo sessions must follow role + explicit permission + tenant rules
        const recPacificPermitted = {
            _id: new mongoose.Types.ObjectId(),
            role: 'Receptionist',
            hospitalId: hA,
            isPacificDemo: true,
            _roleData: { name: 'Receptionist', hospitalId: hA, permissions: ['reception_access', 'abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_manage'] },
        };
        const recPacificUnpermitted = {
            _id: new mongoose.Types.ObjectId(),
            role: 'Receptionist',
            hospitalId: hA,
            isPacificDemo: true,
            _roleData: { name: 'Receptionist', hospitalId: hA, permissions: ['appointment_manage', 'patient_view', 'reception_access'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(recPacificPermitted, { action: 'VIEW_SUMMARY' }).allowed, true);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recPacificPermitted), true);
        assert.strictEqual(m3Validation.evaluateM3Access(recPacificUnpermitted, { action: 'VIEW_SUMMARY' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(recPacificUnpermitted), false);
        assert.strictEqual(m3Validation.evaluateM3Access({ role: 'superadmin', hospitalId: hA, isPacificDemo: true }, { action: 'READINESS' }).allowed, false);

        // 4. Doctor Assistant: denied by default; allowed ONLY with explicit custom ABDM HIU perm in matching hospitalId
        const asstDefault = { _id: new mongoose.Types.ObjectId(), role: 'doctor_assistant', hospitalId: hA };
        assert.strictEqual(m3Validation.evaluateM3Access(asstDefault, { action: 'VIEW_SUMMARY' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(asstDefault, 'VIEW_SUMMARY'), false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(asstDefault), false);

        const asstViewOnly = {
            _id: new mongoose.Types.ObjectId(),
            role: 'doctor_assistant',
            hospitalId: hA,
            _roleData: { name: 'doctor_assistant', hospitalId: hA, permissions: ['abdm_hiu_view'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(asstViewOnly, { action: 'VIEW_SUMMARY' }).allowed, true);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(asstViewOnly, 'VIEW_SUMMARY'), true);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(asstViewOnly), true);
        assert.strictEqual(m3Validation.evaluateM3Access(asstViewOnly, { action: 'INITIATE' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(asstViewOnly, 'INITIATE'), false);
        assert.strictEqual(m3Validation.evaluateM3Access(asstViewOnly, { action: 'READINESS' }).allowed, false);

        const asstCrossTenantRole = {
            _id: new mongoose.Types.ObjectId(),
            role: 'doctor_assistant',
            hospitalId: hA,
            _roleData: { name: 'doctor_assistant', hospitalId: hB, permissions: ['abdm_hiu_view', 'abdm_hiu_initiate'] },
        };
        assert.strictEqual(m3Validation.evaluateM3Access(asstCrossTenantRole, { action: 'VIEW_SUMMARY' }).allowed, false);
        assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(asstCrossTenantRole, 'VIEW_SUMMARY'), false);

        // 5. Super Admin / Central Admin: platform readiness allowed; patient HIU workflows & UI route blocked
        for (const role of ['superadmin', 'centraladmin']) {
            const su = { _id: new mongoose.Types.ObjectId(), role, hospitalId: null };
            assert.strictEqual(m3Validation.evaluateM3Access(su, { action: 'READINESS' }).allowed, true);
            assert.strictEqual(abdmAccessMod.canInspectM3Readiness(su), true);
            assert.strictEqual(m3Validation.evaluateM3Access(su, { action: 'VIEW_SUMMARY', targetHospitalId: hA }).allowed, false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuAction(su, 'VIEW_SUMMARY', { targetHospitalId: hA }), false);
            assert.strictEqual(m3Validation.evaluateM3Access(su, { action: 'INITIATE', targetHospitalId: hA }).allowed, false);
            assert.strictEqual(m3Validation.evaluateM3Access(su, { action: 'DECRYPT_FHIR', targetHospitalId: hA }).allowed, false);
            assert.strictEqual(abdmAccessMod.canAccessM3HiuStaffRoute(su), false);
        }
    });

    await runTest('M3-PLACE-HTTP-01', 'HTTP endpoints enforce auto hospitalId, reject cross-tenant doctor access, block Super Admin clinical HIU & detect missing HIU mapping', async () => {
        const orig = {
            connDesc: Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState'),
            userFindById: User.findById,
            userFindOne: User.findOne,
            userFind: User.find,
            clinicPatFindOne: ClinicPatient.findOne,
            roleFindById: Role.findById,
            roleFindOne: Role.findOne,
            hospFindOne: Hospital.findOne,
            hospFindById: Hospital.findById,
            consentFind: AbdmM3ConsentRequest.find,
            consentCount: AbdmM3ConsentRequest.countDocuments,
            artFind: AbdmM3ConsentArtefact.find,
            artCount: AbdmM3ConsentArtefact.countDocuments,
            hiFind: AbdmM3HealthInfoRequest.find,
            hiCount: AbdmM3HealthInfoRequest.countDocuments,
            recFind: AbdmM3RetrievedRecord.find,
            recCount: AbdmM3RetrievedRecord.countDocuments,
            auditCreate: AbdmM3AuditEvent.create,
            auditFind: AbdmM3AuditEvent.find,
            auditCount: AbdmM3AuditEvent.countDocuments,
            gwStatus: m3Gateway.getM3ConfigurationStatus,
            prevEnv: { ...process.env },
        };

        const hA = new mongoose.Types.ObjectId();
        const hB = new mongoose.Types.ObjectId();
        const adminAId = new mongoose.Types.ObjectId();
        const adminAUnderscoreId = new mongoose.Types.ObjectId();
        const clinicAdminBId = new mongoose.Types.ObjectId();
        const docAId = new mongoose.Types.ObjectId();
        const docBId = new mongoose.Types.ObjectId();
        const superId = new mongoose.Types.ObjectId();
        const recId = new mongoose.Types.ObjectId();
        const recPermittedBId = new mongoose.Types.ObjectId();
        const recPermittedRoleBId = new mongoose.Types.ObjectId();
        const asstViewId = new mongoose.Types.ObjectId();
        const asstPermId = new mongoose.Types.ObjectId();
        const patAId = new mongoose.Types.ObjectId();
        const patBId = new mongoose.Types.ObjectId();

        const usersMap = new Map([
            [String(adminAId), { _id: adminAId, name: 'Hosp A Admin', role: 'hospitaladmin', hospitalId: hA, isActive: true }],
            [String(adminAUnderscoreId), { _id: adminAUnderscoreId, name: 'Hosp A Underscore Admin', role: 'hospital_admin', hospitalId: hA, isActive: true }],
            [String(clinicAdminBId), { _id: clinicAdminBId, name: 'Clinic B Admin', role: 'clinic_admin', hospitalId: hB, isActive: true }],
            [String(docAId), { _id: docAId, name: 'Dr Alpha', role: 'doctor', hospitalId: hA, isActive: true }],
            [String(docBId), { _id: docBId, name: 'Dr Beta', role: 'doctor', hospitalId: hB, isActive: true }],
            [String(superId), { _id: superId, name: 'Super Admin', role: 'superadmin', hospitalId: null, isActive: true }],
            [String(recId), { _id: recId, name: 'Front Desk', role: 'receptionist', hospitalId: hA, isActive: true }],
            [String(recPermittedBId), { _id: recPermittedBId, name: 'HIU Receptionist', role: recPermittedRoleBId, hospitalId: hB, isActive: true }],
            [String(asstViewId), { _id: asstViewId, name: 'Asst', role: 'doctor_assistant', hospitalId: hA, customRole: asstPermId, isActive: true }],
        ]);
        const hospitalsMap = new Map([
            [String(hA), { _id: hA, name: 'Alpha Care Hospital', clinicType: 'hospital', isActive: true, abdm: { hipId: 'IN_ALPHA_ONLY', registrationStatus: 'REGISTERED', enabled: true } }],
            [String(hB), { _id: hB, name: 'Beta Clinic & Hospital', clinicType: 'hospital', isActive: true, abdm: { hipId: 'IN_BETA_ONLY', hiuId: 'HIU_BETA_OFFICIAL', registrationStatus: 'REGISTERED', enabled: true } }],
        ]);
        const patientsList = [
            { _id: patAId, name: 'Patient Alpha', role: 'patient', hospitalId: hA, isActive: true, abdm: { abhaAddress: 'alpha@sbx' } },
            { _id: patBId, name: 'Patient Beta', role: 'patient', hospitalId: hB, isActive: true, abdm: { abhaAddress: 'beta@sbx' } },
        ];

        const recordedConsentQueryHospitalIds = [];
        let server = null;

        try {
            process.env.ABDM_M3_ENABLED = 'true';
            process.env.ABDM_M3_FIDELIUS_ENABLED = 'true';
            process.env.ABDM_HIU_ID = '';
            delete process.env.ABDM_HIU_ID;

            Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
            User.findById = (id) => makeChain(usersMap.get(String(id)) || null);
            User.findOne = (q = {}) => {
                const hit = patientsList.find((p) => {
                    if (q._id && String(p._id) !== String(q._id)) return false;
                    if (q.hospitalId && String(p.hospitalId) !== String(q.hospitalId)) return false;
                    return true;
                }) || null;
                return makeChain(hit);
            };
            User.find = (q = {}) => makeChain(patientsList.filter((p) => !q.hospitalId || String(p.hospitalId) === String(q.hospitalId)));
            ClinicPatient.findOne = () => makeChain(null);
            Role.findById = (id) => {
                if (String(id) === String(asstPermId)) {
                    return makeChain({ _id: asstPermId, name: 'doctor_assistant', hospitalId: hA, permissions: ['abdm_hiu_view'] });
                }
                if (String(id) === String(recPermittedRoleBId)) {
                    return makeChain({ _id: recPermittedRoleBId, name: 'Receptionist', hospitalId: hB, permissions: ['reception_access', 'abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_manage'] });
                }
                return makeChain(null);
            };
            Role.findOne = (q = {}) => {
                const rawName = q.name && q.name.$regex ? q.name.$regex.source.replace(/^\^|\$$/g, '') : String(q.name || '');
                const normName = rawName.toLowerCase();
                const hospId = q.hospitalId ? String(q.hospitalId) : String(hA);
                if (normName === 'doctor_assistant') {
                    return makeChain({ _id: asstPermId, name: 'doctor_assistant', hospitalId: hospId, permissions: ['abdm_hiu_view'] });
                }
                return makeChain({
                    _id: new mongoose.Types.ObjectId(),
                    name: normName || 'doctor',
                    hospitalId: hospId,
                    permissions: [],
                });
            };
            Hospital.findOne = (q = {}) => {
                const hid = q._id ? String(q._id) : null;
                return makeChain(hid ? (hospitalsMap.get(hid) || null) : null);
            };
            Hospital.findById = (id) => makeChain(id ? (hospitalsMap.get(String(id)) || null) : null);
            AbdmM3ConsentRequest.find = (filter = {}) => {
                if (filter && filter.hospitalId) recordedConsentQueryHospitalIds.push(String(filter.hospitalId));
                return makeChain([]);
            };
            AbdmM3ConsentRequest.countDocuments = async () => 0;
            AbdmM3ConsentArtefact.find = () => makeChain([]);
            AbdmM3ConsentArtefact.countDocuments = async () => 0;
            AbdmM3HealthInfoRequest.find = () => makeChain([]);
            AbdmM3HealthInfoRequest.countDocuments = async () => 0;
            AbdmM3RetrievedRecord.find = () => makeChain([]);
            AbdmM3RetrievedRecord.countDocuments = async () => 0;
            AbdmM3AuditEvent.create = async (d) => ({ _id: new mongoose.Types.ObjectId(), ...d });
            AbdmM3AuditEvent.find = () => makeChain([]);
            AbdmM3AuditEvent.countDocuments = async () => 0;

            const testApp = express();
            testApp.use(app);
            server = testApp.listen(0);
            const port = server.address().port;

            const adminATok = signToken({ userId: adminAId, role: 'hospitaladmin', hospitalId: hA });
            const adminAUnderscoreTok = signToken({ userId: adminAUnderscoreId, role: 'hospital_admin', hospitalId: hA });
            const clinicAdminBTok = signToken({ userId: clinicAdminBId, role: 'clinic_admin', hospitalId: hB });
            const docBTok = signToken({ userId: docBId, role: 'doctor', hospitalId: hB });
            const superTok = signToken({ userId: superId, role: 'superadmin', hospitalId: null });
            const recTok = signToken({ userId: recId, role: 'receptionist', hospitalId: hA });
            const asstTok = signToken({ userId: asstViewId, role: 'doctor_assistant', hospitalId: hA });

            // 1. Hospital A Admin (both hospitaladmin and hospital_admin) spoofing ?hospitalId=hB + x-hospital-id: hB
            //    -> stays strictly locked to Alpha Care Hospital (hA) and reports missing facility HIU mapping!
            const statusRes = await httpJson(port, 'GET', `/api/abdm/m3/status?hospitalId=${hB}`, {
                Authorization: `Bearer ${adminATok}`,
                'x-hospital-id': String(hB),
            });
            assert.strictEqual(statusRes.status, 200);
            assert.strictEqual(statusRes.body.data.facility.hospitalId, String(hA));
            assert.strictEqual(statusRes.body.data.facility.name, 'Alpha Care Hospital');
            assert.strictEqual(statusRes.body.data.facility.hiuId, null);
            assert.strictEqual(statusRes.body.data.hiuIdConfigured, false);

            const statusUnderscore = await httpJson(port, 'GET', `/api/abdm/m3/overview?hospitalId=${hB}`, {
                Authorization: `Bearer ${adminAUnderscoreTok}`,
                'x-hospital-id': String(hB),
            });
            assert.strictEqual(statusUnderscore.status, 200);

            // Clinic Admin in hB spoofing ?hospitalId=hA stays locked to hB (Beta Hospital with HIU_BETA_OFFICIAL)
            const clinicStatus = await httpJson(port, 'GET', `/api/abdm/m3/status?hospitalId=${hA}`, {
                Authorization: `Bearer ${clinicAdminBTok}`,
                'x-hospital-id': String(hA),
            });
            assert.strictEqual(clinicStatus.status, 200);
            assert.strictEqual(clinicStatus.body.data.facility.hospitalId, String(hB));
            assert.strictEqual(clinicStatus.body.data.facility.hiuId, 'HIU_BETA_OFFICIAL');

            // 2. Spoofed consent listing ignores hB and queries strictly hA
            const consentsRes = await httpJson(port, 'GET', `/api/abdm/m3/consents?hospitalId=${hB}`, {
                Authorization: `Bearer ${adminATok}`,
                'x-hospital-id': String(hB),
            });
            assert.strictEqual(consentsRes.status, 200);
            assert.ok(recordedConsentQueryHospitalIds.length >= 1);
            assert.ok(recordedConsentQueryHospitalIds.every((id) => id === String(hA)), 'Every consent query must stay scoped to hA');

            // 3. Doctor in Hospital B (which HAS an HIU ID) CANNOT initiate consent for Patient A in Hospital A:
            //    (a) Direct patientId from Hospital A -> 404 PATIENT_NOT_FOUND_IN_TENANT
            const directCrossPatient = await httpJson(port, 'POST', '/api/abdm/m3/consents', {
                Authorization: `Bearer ${docBTok}`,
            }, {
                patientId: String(patAId),
                patientAbhaAddress: 'alpha@sbx',
                hiTypes: ['Prescription'],
                purposeCode: 'CAREMGT',
            });
            assert.strictEqual(directCrossPatient.status, 404, `Expected 404 PATIENT_NOT_FOUND_IN_TENANT, got ${directCrossPatient.status}: ${JSON.stringify(directCrossPatient.body)}`);
            assert.strictEqual(directCrossPatient.body && directCrossPatient.body.code, 'PATIENT_NOT_FOUND_IN_TENANT');

            //    (b) Spoofed ?hospitalId=hA + x-hospital-id: hA + body.hospitalId: hA -> blocked 403 or 404
            const crossTenantConsent = await httpJson(port, 'POST', `/api/abdm/m3/consents?hospitalId=${hA}`, {
                Authorization: `Bearer ${docBTok}`,
                'x-hospital-id': String(hA),
            }, {
                hospitalId: String(hA),
                patientId: String(patAId),
                patientAbhaAddress: 'alpha@sbx',
                hiTypes: ['Prescription'],
                purposeCode: 'CAREMGT',
            });
            assert.ok([403, 404].includes(crossTenantConsent.status), `Expected 403/404 cross-tenant block, got ${crossTenantConsent.status}`);

            // 4. Super Admin BLOCKED from all patient-level HIU operational routes, but ALLOWED readiness/status
            for (const blockedPath of [
                `/api/abdm/m3/overview?hospitalId=${hA}`,
                `/api/abdm/m3/patients/search?hospitalId=${hA}`,
                `/api/abdm/m3/consents?hospitalId=${hA}`,
                `/api/abdm/m3/health-info/requests?hospitalId=${hA}`,
                `/api/abdm/m3/records?hospitalId=${hA}`,
            ]) {
                const suOpRes = await httpJson(port, 'GET', blockedPath, { Authorization: `Bearer ${superTok}` });
                assert.strictEqual(suOpRes.status, 403, `Super Admin must be denied 403 on ${blockedPath}, got ${suOpRes.status}`);
            }
            const suReadiness = await httpJson(port, 'GET', `/api/abdm/m3/readiness?hospitalId=${hA}`, { Authorization: `Bearer ${superTok}` });
            assert.strictEqual(suReadiness.status, 200);

            // 5. Unpermitted Receptionist denied 403; Receptionist with HIU perms accesses own facility APIs (strict tenant isolation); Doctor Assistant with abdm_hiu_view allowed GET /consents but denied POST /consents
            assert.strictEqual((await httpJson(port, 'GET', '/api/abdm/m3/consents', { Authorization: `Bearer ${recTok}` })).status, 403);
            assert.strictEqual((await httpJson(port, 'GET', '/api/abdm/m3/overview', { Authorization: `Bearer ${recTok}` })).status, 403);
            assert.strictEqual((await httpJson(port, 'GET', '/api/abdm/m3/consents', { Authorization: `Bearer ${asstTok}` })).status, 200);
            assert.strictEqual((await httpJson(port, 'POST', '/api/abdm/m3/consents', { Authorization: `Bearer ${asstTok}` }, {})).status, 403);

            const recPermittedTok = signToken({ userId: recPermittedBId, role: recPermittedRoleBId, hospitalId: hB });
            const recStatusRes = await httpJson(port, 'GET', `/api/abdm/m3/status?hospitalId=${hA}`, {
                Authorization: `Bearer ${recPermittedTok}`,
                'x-hospital-id': String(hA),
            });
            assert.strictEqual(recStatusRes.status, 200);
            assert.strictEqual(recStatusRes.body.data.facility.hospitalId, String(hB));
            assert.strictEqual(recStatusRes.body.data.facility.hiuId, 'HIU_BETA_OFFICIAL');

            for (const ep of ['/api/abdm/m3/overview', '/api/abdm/m3/consents', '/api/abdm/m3/health-info/requests', '/api/abdm/m3/records', '/api/abdm/m3/readiness', '/api/abdm/m3/audit-events']) {
                const epRes = await httpJson(port, 'GET', ep, { Authorization: `Bearer ${recPermittedTok}` });
                assert.strictEqual(epRes.status, 200, `Expected 200 on ${ep} for permitted receptionist, got ${epRes.status}`);
            }
            const recCrossPatient = await httpJson(port, 'POST', `/api/abdm/m3/consents?hospitalId=${hA}`, {
                Authorization: `Bearer ${recPermittedTok}`,
                'x-hospital-id': String(hA),
            }, {
                hospitalId: String(hA),
                patientId: String(patAId),
                patientAbhaAddress: 'alpha@sbx',
                hiTypes: ['Prescription'],
                purposeCode: 'CAREMGT',
            });
            assert.ok([403, 404].includes(recCrossPatient.status), `Permitted receptionist must be blocked from Hospital A patient (${recCrossPatient.status})`);
        } finally {
            if (server) server.close();
            if (orig.connDesc) Object.defineProperty(mongoose.connection, 'readyState', orig.connDesc);
            User.findById = orig.userFindById;
            User.findOne = orig.userFindOne;
            User.find = orig.userFind;
            ClinicPatient.findOne = orig.clinicPatFindOne;
            Role.findById = orig.roleFindById;
            Role.findOne = orig.roleFindOne;
            Hospital.findOne = orig.hospFindOne;
            Hospital.findById = orig.hospFindById;
            AbdmM3ConsentRequest.find = orig.consentFind;
            AbdmM3ConsentRequest.countDocuments = orig.consentCount;
            AbdmM3ConsentArtefact.find = orig.artFind;
            AbdmM3ConsentArtefact.countDocuments = orig.artCount;
            AbdmM3HealthInfoRequest.find = orig.hiFind;
            AbdmM3HealthInfoRequest.countDocuments = orig.hiCount;
            AbdmM3RetrievedRecord.find = orig.recFind;
            AbdmM3RetrievedRecord.countDocuments = orig.recCount;
            AbdmM3AuditEvent.create = orig.auditCreate;
            AbdmM3AuditEvent.find = orig.auditFind;
            AbdmM3AuditEvent.countDocuments = orig.auditCount;
            m3Gateway.getM3ConfigurationStatus = orig.gwStatus;
            process.env = orig.prevEnv;
        }
    });

    await runTest('M3-PLACE-UI-01', 'Frontend components remove Super Admin HIU UI, move HIU to Hospital/Clinic Admin, and add Doctor patient-level HIU tab', () => {
        const readinessSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/abdm/AbdmReadinessPanel.jsx'), 'utf8');
        const layoutSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/layouts/DashboardLayout.jsx'), 'utf8');
        const hospDashSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/hospitaladmin/HospitalAdminDashboard.jsx'), 'utf8');
        const clinicDashSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/hospitaladmin/ClinicDashboard.jsx'), 'utf8');
        const hiuPageSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/abdm/AbdmHiuPage.jsx'), 'utf8');
        const hiuDashSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
        const docPatientSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/doctors/DoctorPatientDetails.jsx'), 'utf8');

        assert.strictEqual(readinessSrc.includes('/abdm/hiu'), false, 'Super Admin readiness panel must not link to /abdm/hiu');
        assert.strictEqual(readinessSrc.includes('Open HIU Workspace'), false, 'Super Admin Open HIU Workspace button must be removed');

        const superAdminBlockMatch = layoutSrc.match(/if \(role === 'centraladmin' \|\| role === 'superadmin'\)[\s\S]*?return adminNav;/);
        assert.ok(superAdminBlockMatch, 'Central/Super Admin nav branch must exist');
        assert.strictEqual(superAdminBlockMatch[0].includes('/abdm/hiu'), false, 'Super Admin sidebar must not include ABDM HIU');

        assert.ok(layoutSrc.includes('ABDM → HIU / Health Information'), 'Hospital/Clinic/Doctor sidebar must use clear ABDM → HIU / Health Information label');
        assert.ok(layoutSrc.includes('hasExplicitNurseHiuAccess'), 'Nurse standalone HIU nav must require explicit custom permission');

        assert.ok(hospDashSrc.includes("id: 'abdm-hiu'") && hospDashSrc.includes('ABDM → HIU / Health Information'));
        assert.ok(hospDashSrc.includes('canAccessM3HiuSummary(currentUser) ? [{ id: \'abdm-hiu\''), 'HospitalAdminDashboard tab visibility must share canAccessM3HiuSummary guard');
        assert.ok(hospDashSrc.includes('useAuth') && clinicDashSrc.includes('useAuth'), 'Hospital & Clinic dashboards must read Redux auth user consistently');
        assert.ok(clinicDashSrc.includes("id: 'abdm-hiu'") && clinicDashSrc.includes('ABDM → HIU / Health Information'));

        assert.strictEqual(hiuPageSrc.includes('hospitalIdOverride'), false, 'AbdmHiuPage must not pass Super Admin hospitalIdOverride');
        assert.strictEqual(hiuPageSrc.includes('listBridgeFacilities'), false, 'AbdmHiuPage must not render Super Admin facility selector');

        assert.ok(hiuDashSrc.includes("const hospitalIdOverride = '';"), 'AbdmHiuDashboard must enforce non-overridable server hospitalId');
        assert.ok(hiuDashSrc.includes('data-testid="abdm-hiu-missing-id-warning"'), 'AbdmHiuDashboard must show warning when facility HIU ID is unconfigured');
        assert.ok(hiuDashSrc.includes('Last Updated:'), 'AbdmHiuDashboard must display facility status last updated time');

        assert.ok(docPatientSrc.includes('AbdmHiuDashboard') && docPatientSrc.includes('clinicalPatientOnly={true}'), 'DoctorPatientDetails must integrate clinical patient HIU tab');
        assert.ok(docPatientSrc.includes('canAccessM3HiuSummary'), 'DoctorPatientDetails HIU tab must check canAccessM3HiuSummary');

        const receptionDashSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
        const routeGuardSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/abdm/m3/M3HiuRouteGuard.jsx'), 'utf8');
        const adminRolesSrc = fs.readFileSync(path.join(ROOT, 'client/src/pages/admin/AdminRoles.jsx'), 'utf8');
        assert.ok(receptionDashSrc.includes('ABDM HIU Dashboard') && receptionDashSrc.includes('Open HIU'), 'ReceptionDashboard must expose ABDM HIU Dashboard Quick Access card');
        assert.ok(receptionDashSrc.includes("navigate('/abdm/hiu')") && receptionDashSrc.includes('data-testid="reception-abdm-hiu-card"'), 'Reception HIU card must always render for Reception staff and navigate to /abdm/hiu');
        assert.ok(receptionDashSrc.includes('ABDM Scan & Share') && receptionDashSrc.includes("navigate('/reception/dashboard?view=scan-share')"), 'ReceptionDashboard must preserve ABDM Scan & Share card beside HIU card');
        assert.ok(hiuPageSrc.includes('/reception/dashboard'), 'AbdmHiuPage Back to Dashboard must support Reception return navigation');
        assert.strictEqual(hiuPageSrc.includes('m3DemoProvider'), false, 'AbdmHiuPage must not use synthetic demo data');
        assert.strictEqual(routeGuardSrc.includes('allowIsolatedReceptionDemo'), false, 'M3HiuRouteGuard must not route into fake demo provider');
        assert.strictEqual(hiuDashSrc.includes('m3DemoProvider'), false, 'AbdmHiuDashboard must use real M3 APIs only without synthetic demo data');
        assert.strictEqual(fs.existsSync(path.join(ROOT, 'client/src/utils/m3DemoProvider.js')), false, 'Synthetic m3DemoProvider.js must be removed');
        assert.ok(adminRolesSrc.includes('abdm_hiu_view') && adminRolesSrc.includes('abdm_hiu_manage'), 'AdminRoles must allow assigning ABDM HIU permissions via Role management');
    });

    const passed = results.filter((r) => r.pass).length;
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\nABDM M3 HIU Placement & RBAC Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
