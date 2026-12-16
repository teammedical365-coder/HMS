'use strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { JWT_SECRET } = require('../src/config/jwt');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const PatientAuth = require('../src/models/patientAuth.model');

const ROOT = path.resolve(__dirname, '..', '..');

function makeChain(val) {
    return {
        select() { return this; },
        populate() { return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean() { return Promise.resolve(val); },
        then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
    };
}

function requestJson(baseUrl, method, reqPath, token, body = null) {
    return new Promise((resolve, reject) => {
        const u = new URL(reqPath, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const req = http.request(
            {
                hostname: u.hostname,
                port: u.port,
                path: u.pathname + u.search,
                method,
                headers: {
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                },
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                    let parsed = null;
                    try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
                    resolve({ status: res.statusCode, body: parsed });
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function run() {
    const hospA = new mongoose.Types.ObjectId();
    const hospB = new mongoose.Types.ObjectId();
    const staffId = new mongoose.Types.ObjectId();
    const roleId = new mongoose.Types.ObjectId();
    const patientNormalId = new mongoose.Types.ObjectId();
    const patientNullFpId = new mongoose.Types.ObjectId();
    const patientOtherHospId = new mongoose.Types.ObjectId();
    const existingDupPatientId = new mongoose.Types.ObjectId();
    const patientAuthId = new mongoose.Types.ObjectId();

    const staffUser = {
        _id: staffId,
        name: 'Front Desk Reception',
        email: 'reception@test.local',
        phone: '9999900001',
        role: roleId,
        hospitalId: hospA,
        tokenVersion: 0,
    };

    const patientNormal = {
        _id: patientNormalId,
        name: 'Test Patient One',
        role: 'patient',
        hospitalId: hospA,
        phone: '9876543210',
        email: 'p1@test.local',
        aadhaarNumber: null,
        fertilityProfile: { title: 'Ms.' },
    };

    const patientNullFp = {
        _id: patientNullFpId,
        name: 'Legacy Null FP Patient',
        role: 'patient',
        hospitalId: hospA,
        phone: '9876543211',
        email: null,
        aadhaarNumber: null,
        fertilityProfile: null,
    };

    const patientOtherHosp = {
        _id: patientOtherHospId,
        name: 'Other Hospital Patient',
        role: 'patient',
        hospitalId: hospB,
        phone: '9876543212',
        email: 'other@test.local',
        aadhaarNumber: null,
        fertilityProfile: {},
    };

    const patientExistingDup = {
        _id: existingDupPatientId,
        name: 'Existing Duplicate Holder',
        role: 'patient',
        hospitalId: hospA,
        phone: '9111122222',
        email: 'taken@test.local',
        aadhaarNumber: '123412341234',
        fertilityProfile: {},
    };

    let lastUpdateCall = null;
    let simulateRaceE11000 = false;

    const origUserFindById = User.findById;
    const origUserFindOne = User.findOne;
    const origUserFindByIdAndUpdate = User.findByIdAndUpdate;
    const origRoleFindById = Role.findById;
    const origPatientAuthFindById = PatientAuth.findById;

    Role.findById = (id) => makeChain(String(id) === String(roleId) ? { _id: roleId, name: 'Receptionist', permissions: ['reception_access'] } : null);

    PatientAuth.findById = (id) => {
        if (String(id) === String(patientAuthId)) {
            return makeChain({
                _id: patientAuthId,
                name: 'Portal Patient',
                mobile: '9876543210',
                hospitalId: hospA,
                linkedPatientProfileId: patientNormalId,
            });
        }
        return makeChain(null);
    };

    User.findById = (id) => {
        const s = String(id);
        if (s === String(staffId)) return makeChain(staffUser);
        if (s === String(patientNormalId)) return makeChain(patientNormal);
        if (s === String(patientNullFpId)) return makeChain(patientNullFp);
        if (s === String(patientOtherHospId)) return makeChain(patientOtherHosp);
        if (s === String(existingDupPatientId)) return makeChain(patientExistingDup);
        return makeChain(null);
    };

    User.findOne = (query) => {
        if (query && query.phone === patientExistingDup.phone && String(query._id?.$ne) !== String(existingDupPatientId)) {
            return makeChain({ _id: existingDupPatientId });
        }
        if (query && query.email === patientExistingDup.email && String(query._id?.$ne) !== String(existingDupPatientId)) {
            return makeChain({ _id: existingDupPatientId });
        }
        if (query && query.aadhaarNumber === patientExistingDup.aadhaarNumber && String(query._id?.$ne) !== String(existingDupPatientId)) {
            return makeChain({ _id: existingDupPatientId });
        }
        return makeChain(null);
    };

    User.findByIdAndUpdate = (id, updateObj) => {
        lastUpdateCall = { id: String(id), updateObj };
        if (simulateRaceE11000) {
            const dupErr = new Error('E11000 duplicate key error');
            dupErr.code = 11000;
            dupErr.keyPattern = { hospitalId: 1, aadhaarNumber: 1 };
            return Promise.reject(dupErr);
        }
        return makeChain({
            ...(String(id) === String(patientNullFpId) ? patientNullFp : patientNormal),
            ...(updateObj.$set || {}),
        });
    };

    const staffToken = jwt.sign({ userId: String(staffId), hospitalId: String(hospA) }, JWT_SECRET, { expiresIn: '1h' });
    const portalPatientToken = jwt.sign({ patientId: String(patientAuthId), hospitalId: String(hospA), role: 'patient' }, JWT_SECRET, { expiresIn: '1h' });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        // 1. Invalid patient ID -> 400 (never CastError 500)
        const r1 = await requestJson(baseUrl, 'PUT', '/api/reception/intake/not-an-objectid', staffToken, { firstName: 'Test' });
        assert.strictEqual(r1.status, 400, `Expected 400 for malformed ID, got ${r1.status}`);

        // 2. Unknown patient ID -> 404
        const r2 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${new mongoose.Types.ObjectId()}`, staffToken, { firstName: 'Test' });
        assert.strictEqual(r2.status, 404, `Expected 404 for missing patient, got ${r2.status}`);

        // 3. Cross-tenant edit -> 403
        const r3 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientOtherHospId}`, staffToken, { firstName: 'Test' });
        assert.strictEqual(r3.status, 403, `Expected 403 for cross-tenant patient, got ${r3.status}`);

        // 4. Duplicate Aadhaar -> 409 (instead of 500)
        const r4 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, staffToken, {
            firstName: 'Test',
            lastName: 'Patient',
            mobile: '9876543210',
            aadhaar: patientExistingDup.aadhaarNumber,
        });
        assert.strictEqual(r4.status, 409, `Expected 409 for duplicate Aadhaar, got ${r4.status}`);
        assert.ok(/Aadhaar number already exists/i.test(r4.body.message), `Unexpected duplicate Aadhaar msg: ${r4.body.message}`);

        // 5. Duplicate Email -> 409
        const r5 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, staffToken, {
            firstName: 'Test',
            email: patientExistingDup.email,
        });
        assert.strictEqual(r5.status, 409, `Expected 409 for duplicate email, got ${r5.status}`);
        assert.ok(/email address already exists/i.test(r5.body.message), `Unexpected duplicate email msg: ${r5.body.message}`);

        // 6. Duplicate Mobile -> 409
        const r6 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, staffToken, {
            firstName: 'Test',
            mobile: patientExistingDup.phone,
        });
        assert.strictEqual(r6.status, 409, `Expected 409 for duplicate mobile, got ${r6.status}`);
        assert.ok(/mobile number already exists/i.test(r6.body.message), `Unexpected duplicate phone msg: ${r6.body.message}`);

        // 7. Null fertilityProfile -> updates cleanly with object fertilityProfile (never dot-path crash on null)
        lastUpdateCall = null;
        const r7 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNullFpId}`, staffToken, {
            firstName: 'Legacy',
            lastName: 'Fixed',
            bio: 'Initial clinical observations',
            aadhaar: '555566667777',
            age: '32',
        });
        assert.strictEqual(r7.status, 200, `Expected 200 for null fertilityProfile patient, got ${r7.status}: ${JSON.stringify(r7.body)}`);
        assert.ok(lastUpdateCall.updateObj.$set.fertilityProfile && typeof lastUpdateCall.updateObj.$set.fertilityProfile === 'object', 'Expected non-null fertilityProfile object write');
        assert.strictEqual(lastUpdateCall.updateObj.$set.fertilityProfile.bio, 'Initial clinical observations');
        assert.strictEqual(lastUpdateCall.updateObj.$set['fertilityProfile.bio'], undefined, 'Dot notation must not be used when fertilityProfile is null');

        // 8. Normal patient update -> persists bio + aadhaarNumber using dot-notation
        lastUpdateCall = null;
        const r8 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, staffToken, {
            firstName: 'Test',
            lastName: 'Patient One',
            mobile: '9876543210',
            aadhaar: '999988887777',
            bio: 'Follow-up observation note',
        });
        assert.strictEqual(r8.status, 200, `Expected 200 for normal update, got ${r8.status}`);
        assert.strictEqual(lastUpdateCall.updateObj.$set.aadhaarNumber, '999988887777');
        assert.strictEqual(lastUpdateCall.updateObj.$set['fertilityProfile.bio'], 'Follow-up observation note');

        // 9. Race-condition E11000 inside findByIdAndUpdate -> 409 instead of 500
        simulateRaceE11000 = true;
        const r9 = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, staffToken, {
            firstName: 'Race',
            aadhaar: '444433332222',
        });
        simulateRaceE11000 = false;
        assert.strictEqual(r9.status, 409, `Expected 409 on race E11000, got ${r9.status}`);
        assert.ok(/Aadhaar number/i.test(r9.body.message));

        // 10. Patient portal self-update allowed on own record, denied on other patient
        const r10a = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNormalId}`, portalPatientToken, {
            firstName: 'Self',
            lastName: 'Updated',
        });
        assert.strictEqual(r10a.status, 200, `Expected 200 on patient self-update, got ${r10a.status}`);
        const r10b = await requestJson(baseUrl, 'PUT', `/api/reception/intake/${patientNullFpId}`, portalPatientToken, {
            firstName: 'Forbidden',
        });
        assert.strictEqual(r10b.status, 403, `Expected 403 when patient targets another patient profile, got ${r10b.status}`);

        // 11. Verify frontend ReceptionDashboard.jsx hydrates root aadhaarNumber & bio properly
        const receptionUi = fs.readFileSync(path.join(ROOT, 'client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
        assert.ok(receptionUi.includes('p.aadhaar || patient.aadhaarNumber'), 'Expected ReceptionDashboard to hydrate aadhaar from patient.aadhaarNumber');
        assert.ok(receptionUi.includes('bio: p.bio || patient.bio'), 'Expected ReceptionDashboard to hydrate bio');

        console.log('ALL 11 RECEPTION INTAKE UPDATE REGRESSION ASSERTIONS PASSED');
    } finally {
        User.findById = origUserFindById;
        User.findOne = origUserFindOne;
        User.findByIdAndUpdate = origUserFindByIdAndUpdate;
        Role.findById = origRoleFindById;
        PatientAuth.findById = origPatientAuthFindById;
        await new Promise((resolve) => server.close(resolve));
    }
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
