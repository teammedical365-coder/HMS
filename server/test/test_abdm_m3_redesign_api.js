'use strict';
/**
 * test_abdm_m3_redesign_api.js
 *
 * Offline Automated Verification Suite for M3 UI Backend Support Endpoints:
 *   [M3R-01] validateDataPushPath blocks /overview & /patients/search route collisions
 *   [M3R-02] getM3Overview computes real metrics, timelines & masked activity; validates custom date bounds
 *   [M3R-03] searchM3Patients blocks patient accounts 403, merges User + ClinicPatient tenant rows safely & masks PHI
 *   [M3R-04] buildHealthInfoSecurityStages accurately models completed, failed, staged, and retryable states
 */

const crypto = require('crypto');
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URL;
delete process.env.MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || crypto.randomBytes(48).toString('hex');
process.env.ABDM_TOKEN_ENCRYPTION_KEY = process.env.ABDM_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const assert = require('assert');
const mongoose = require('mongoose');

const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmM3ConsentRequest = require('../src/models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../src/models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../src/models/abdmM3HealthInfoRequest.model');
const AbdmM3RetrievedRecord = require('../src/models/abdmM3RetrievedRecord.model');

const m3Config = require('../src/modules/abdm/m3/m3.config');
const m3Controller = require('../src/modules/abdm/m3/m3.controller');
const m3DataFlow = require('../src/modules/abdm/m3/m3.dataflow.service');

function makeChainableFind(rows) {
    return () => {
        const result = Array.isArray(rows) ? [...rows] : [];
        const chain = {
            select() { return chain; },
            sort() { return chain; },
            limit(n) {
                chain._rows = result.slice(0, n);
                return chain;
            },
            lean() {
                return Promise.resolve(chain._rows || result);
            },
            then(onFulfilled, onRejected) {
                return Promise.resolve(chain._rows || result).then(onFulfilled, onRejected);
            },
        };
        return chain;
    };
}

function makeMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
}

const results = [];
async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.stack || err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

async function main() {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 Redesign API & Security Pipeline Offline Test Suite');
    console.log('=====================================================================\n');

    const origFinds = {
        User: User.find,
        ClinicPatient: ClinicPatient.find,
        ConsentReq: AbdmM3ConsentRequest.find,
        Artefact: AbdmM3ConsentArtefact.find,
        HiReq: AbdmM3HealthInfoRequest.find,
        Record: AbdmM3RetrievedRecord.find,
    };

    try {
        await runTest('M3R-01', 'validateDataPushPath blocks /overview & /patients collisions', async () => {
            assert.strictEqual(m3Config.validateDataPushPath('/api/abdm/m3/overview').valid, false);
            assert.strictEqual(m3Config.validateDataPushPath('/api/abdm/m3/patients/search').valid, false);
            assert.strictEqual(m3Config.validateDataPushPath('/api/abdm/m3/data-push').valid, true);
        });

        await runTest('M3R-02', 'getM3Overview computes factual KPIs, daily timelines, masks ABHA, & rejects invalid custom bounds', async () => {
            const hospId = new mongoose.Types.ObjectId().toString();
            const patId = new mongoose.Types.ObjectId().toString();
            const futureErase = new Date(Date.now() + 86400000);
            const pastErase = new Date(Date.now() - 86400000);
            const todayIso = new Date('2026-12-10T10:00:00.000Z');

            User.find = makeChainableFind([{ _id: patId, name: 'Asha Verma', uhid: 'UHID-101' }]);
            ClinicPatient.find = makeChainableFind([]);
            AbdmM3ConsentRequest.find = makeChainableFind([
                { _id: 'cr1', hospitalId: hospId, patientId: patId, status: 'GRANTED', consentRequestId: 'c-req-1', artefactIds: ['art-1'], patientAbhaAddress: 'ashaverma@sbx', purpose: { code: 'CAREMGT' }, hiTypes: ['Prescription'], createdAt: todayIso },
                { _id: 'cr2', hospitalId: hospId, patientId: patId, status: 'REQUESTED', consentRequestId: 'c-req-2', patientAbhaAddress: 'ashaverma@sbx', purpose: { code: 'CAREMGT' }, hiTypes: ['DiagnosticReport'], createdAt: todayIso },
                { _id: 'cr3', hospitalId: hospId, patientId: patId, status: 'REVOKED', consentRequestId: 'c-req-3', createdAt: todayIso },
            ]);
            AbdmM3ConsentArtefact.find = makeChainableFind([
                { consentId: 'art-1', hospitalId: hospId, patientId: patId, status: 'GRANTED', permission: { dataEraseAt: futureErase } },
                { consentId: 'art-old', hospitalId: hospId, patientId: patId, status: 'REVOKED', revokedAt: new Date(), permission: { dataEraseAt: futureErase } },
            ]);
            AbdmM3HealthInfoRequest.find = makeChainableFind([
                { _id: 'hi1', hospitalId: hospId, patientId: patId, transactionId: 'txn-ok', consentId: 'art-1', status: 'COMPLETED', receiptStatus: 'SENT', receiptSentAt: new Date(), createdAt: todayIso },
                { _id: 'hi2', hospitalId: hospId, patientId: patId, transactionId: 'txn-ret', consentId: 'art-1', status: 'PARTIAL_RECEIVED', receiptStatus: 'PENDING_RETRY', createdAt: todayIso },
            ]);
            AbdmM3RetrievedRecord.find = makeChainableFind([
                { _id: 'rec1', hospitalId: hospId, patientId: patId, consentId: 'art-1', dataEraseAt: futureErase, createdAt: todayIso },
                { _id: 'rec2', hospitalId: hospId, patientId: patId, consentId: 'art-old', dataEraseAt: pastErase, createdAt: todayIso },
            ]);

            // Invalid custom date bounds -> 400
            const badRes = makeMockRes();
            await m3Controller.getM3Overview({
                effectiveHospitalId: hospId,
                query: { range: 'custom', from: '2026-12-10', to: '2026-12-01' },
            }, badRes);
            assert.strictEqual(badRes.statusCode, 400);
            assert.strictEqual(badRes.body.code, 'INVALID_DATE_RANGE');

            // Valid overview query
            const okRes = makeMockRes();
            await m3Controller.getM3Overview({
                effectiveHospitalId: hospId,
                query: { range: 'overall' },
            }, okRes);
            assert.strictEqual(okRes.statusCode, 200);
            assert.strictEqual(okRes.body.success, true);
            const { metrics, trends, recentActivity } = okRes.body.data;
            assert.strictEqual(metrics.totalConsents, 3);
            assert.strictEqual(metrics.activeConsents, 1);
            assert.strictEqual(metrics.pendingConsents, 1);
            assert.strictEqual(metrics.revokedOrExpiredConsents, 1);
            assert.strictEqual(metrics.healthInfoRequests, 2);
            assert.strictEqual(metrics.receivedRecords, 2);
            assert.strictEqual(metrics.accessibleRecords, 1);
            assert.strictEqual(metrics.redactedRecords, 1);
            assert.strictEqual(metrics.failedOrIncompleteTransfers, 1);
            assert.strictEqual(metrics.retryableReceipts, 1);
            assert.ok(Array.isArray(trends.consentStatuses));
            assert.ok(trends.timeline.length >= 1);
            assert.ok(recentActivity.some((a) => a.abhaMasked && !a.abhaMasked.includes('ashaverma@sbx')));
        });

        await runTest('M3R-03', 'searchM3Patients enforces 403 for patient role, merges User + ClinicPatient & masks phone/ABHA', async () => {
            const hospId = new mongoose.Types.ObjectId().toString();
            const uPatId = new mongoose.Types.ObjectId().toString();
            const cpPatId = new mongoose.Types.ObjectId().toString();
            const futureErase = new Date(Date.now() + 86400000);

            // Patient blocked 403
            const patRes = makeMockRes();
            await m3Controller.searchM3Patients({
                effectiveHospitalId: hospId,
                user: { role: 'patient', hospitalId: hospId },
                query: {},
            }, patRes);
            assert.strictEqual(patRes.statusCode, 403);
            assert.strictEqual(patRes.body.code, 'PATIENT_SEARCH_FORBIDDEN');

            User.find = makeChainableFind([
                { _id: uPatId, name: 'Ravi Hospital', phone: '9876543210', uhid: 'H-01', abdm: { abhaAddress: 'ravi.kumar@sbx', isVerified: true, status: 'Linked' }, createdAt: new Date('2026-12-09T10:00:00Z') },
            ]);
            ClinicPatient.find = makeChainableFind([
                { _id: cpPatId, name: 'Meena Clinic', phone: '9123456789', patientUid: 'CP-09', abdm: { abhaAddress: '', isVerified: false, status: 'Not Linked' }, createdAt: new Date('2026-12-10T10:00:00Z') },
            ]);
            AbdmM3ConsentRequest.find = makeChainableFind([
                { patientId: uPatId, status: 'GRANTED' },
            ]);
            AbdmM3ConsentArtefact.find = makeChainableFind([
                { patientId: uPatId, status: 'GRANTED', permission: { dataEraseAt: futureErase }, careContexts: [{ careContextReference: 'OPD-1' }, { careContextReference: 'LAB-2' }] },
            ]);
            AbdmM3HealthInfoRequest.find = makeChainableFind([{ patientId: uPatId }]);
            AbdmM3RetrievedRecord.find = makeChainableFind([{ patientId: uPatId }]);

            const docRes = makeMockRes();
            await m3Controller.searchM3Patients({
                effectiveHospitalId: hospId,
                user: { role: 'doctor', hospitalId: hospId },
                query: { q: 'Ravi.*', page: '1', limit: '10' },
            }, docRes);

            assert.strictEqual(docRes.statusCode, 200);
            const rows = docRes.body.data.patients;
            assert.strictEqual(rows.length, 2);
            const ravi = rows.find((r) => r._id === uPatId);
            assert.strictEqual(ravi.patientModel, 'User');
            assert.strictEqual(ravi.phone, undefined);
            assert.strictEqual(ravi.phoneMasked, '******3210');
            assert.ok(ravi.abhaAddressMasked && !ravi.abhaAddressMasked.includes('ravi.kumar'));
            assert.strictEqual(ravi.m3Summary.consentRequestCount, 1);
            assert.strictEqual(ravi.m3Summary.grantedConsentCount, 1);
            assert.strictEqual(ravi.m3Summary.linkedCareContextCount, 2);
            assert.strictEqual(ravi.m3Summary.hiRequestCount, 1);
            assert.strictEqual(ravi.m3Summary.retrievedRecordCount, 1);
        });

        await runTest('M3R-04', 'buildHealthInfoSecurityStages accurately reflects completed, partial retry & blocked decryption states', async () => {
            const futureErase = new Date(Date.now() + 86400000);
            const activeArt = { status: 'GRANTED', permission: { accessMode: 'STORE', dataEraseAt: futureErase } };

            const completedStages = m3DataFlow.buildHealthInfoSecurityStages({
                hiReq: { status: 'COMPLETED', receiptStatus: 'SENT', receiptSentAt: new Date(), processedEntryCount: 2, failedEntryCount: 0 },
                artefact: activeArt,
                stagedPages: [{ pageNumber: 1, decryptionStatus: 'DECRYPTED', createdAt: new Date() }],
                retrievedCount: 2,
                auditEvents: [],
            });
            assert.strictEqual(completedStages.length, 8);
            assert.ok(completedStages.every((s) => s.status === 'COMPLETED'));

            const stagedStages = m3DataFlow.buildHealthInfoSecurityStages({
                hiReq: { status: 'STAGED_UNVERIFIED', receiptStatus: 'NOT_SENT', expectedPageCount: 1 },
                artefact: activeArt,
                stagedPages: [{ pageNumber: 1, decryptionStatus: 'STAGED_UNVERIFIED', createdAt: new Date() }],
                retrievedCount: 0,
                auditEvents: [{ eventType: 'DATA_PUSH_STAGED_UNVERIFIED', occurredAt: new Date() }],
            });
            assert.strictEqual(stagedStages.find((s) => s.key === 'FIDELIUS_DECRYPTION').status, 'BLOCKED');

            const retryStages = m3DataFlow.buildHealthInfoSecurityStages({
                hiReq: { status: 'PARTIAL_RECEIVED', receiptStatus: 'PENDING_RETRY', receiptErrorCode: 'GATEWAY_502', processedEntryCount: 1, failedEntryCount: 1, receivedPages: [1], expectedPageCount: 1 },
                artefact: activeArt,
                stagedPages: [],
                retrievedCount: 1,
                auditEvents: [],
            });
            assert.strictEqual(retryStages.find((s) => s.key === 'FHIR_VALIDATION').status, 'IN_PROGRESS');
            assert.strictEqual(retryStages.find((s) => s.key === 'RECEIPT_NOTIFICATION').status, 'IN_PROGRESS');
        });
    } finally {
        User.find = origFinds.User;
        ClinicPatient.find = origFinds.ClinicPatient;
        AbdmM3ConsentRequest.find = origFinds.ConsentReq;
        AbdmM3ConsentArtefact.find = origFinds.Artefact;
        AbdmM3HealthInfoRequest.find = origFinds.HiReq;
        AbdmM3RetrievedRecord.find = origFinds.Record;
    }

    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    console.log('\n---------------------------------------------------------------------');
    console.log(`M3 Redesign API Verification Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    console.log('---------------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
