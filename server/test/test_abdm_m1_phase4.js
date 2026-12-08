/**
 * MEDICAL365 HMS — ABDM M1 PHASE 4 ISOLATED VERIFICATION SUITE
 * Verifies Identity Verification Engine, Mismatch Blocking, Manual Review Adjudication,
 * Read-Only Legacy Mapping Audit, Pre-Registration ABHA Screening & Registration Hooks,
 * and Scan & Share Counter Queue + Clinic/Hospital Routing (no external DB or ABDM Sandbox calls).
 */
'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

const identityService = require('../src/modules/abdm/abdm.identity.service');
const abhaService = require('../src/modules/abdm/abha.service');
const abdmClient = require('../src/modules/abdm/abdm.client');
const { processInbox } = require('../src/modules/abdm/abdm.inbox.processor');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const ClinicPatient = require('../src/models/clinicPatient.model');
const AbdmTxn = require('../src/models/abdmTxn.model');
const AbdmReviewAudit = require('../src/models/abdmReviewAudit.model');
const AbdmScanShareQueue = require('../src/models/abdmScanShareQueue.model');
const AbdmInbox = require('../src/models/abdmInbox.model');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  PASS [Phase 4] ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`  FAIL [Phase 4] ${name}\n       ${err.stack || err.message}`);
        failed += 1;
    }
}

async function main() {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM M1 PHASE 4 VERIFICATION SUITE');
    console.log('================================================================\n');

    await runTest('Identity Engine blocks Sumit Singh vs Aryan, DOB/Gender mismatch, holds minor variations & missing fields', async () => {
        const wrongPerson = identityService.verifyIdentityMatch({
            patient: { name: 'Sumit Singh', gender: 'Male', dob: '1994-06-15' },
            abdmProfile: { name: 'Aryan Kumar', gender: 'M', yearOfBirth: 1998, kycVerified: true },
        });
        assert.strictEqual(wrongPerson.decision, 'MISMATCH');
        assert.strictEqual(wrongPerson.allowAutoLink, false);
        assert(wrongPerson.reasons.length >= 2);

        const genderMismatch = identityService.verifyIdentityMatch({
            patient: { name: 'Riya Sharma', gender: 'Female', dob: '1995-03-10' },
            abdmProfile: { name: 'Riya Sharma', gender: 'M', dayOfBirth: '10', monthOfBirth: '03', yearOfBirth: 1995 },
        });
        assert.strictEqual(genderMismatch.decision, 'MISMATCH');
        assert.strictEqual(genderMismatch.allowAutoLink, false);

        const minorVar = identityService.verifyIdentityMatch({
            patient: { name: 'Sumit Singh', gender: 'Male', dob: '1995-05-10' },
            abdmProfile: { name: 'Sumit Sngh', gender: 'M', dayOfBirth: '10', monthOfBirth: '05', yearOfBirth: 1995 },
        });
        assert.strictEqual(minorVar.decision, 'MANUAL_REVIEW');
        assert.strictEqual(minorVar.allowAutoLink, false);

        const missingFields = identityService.verifyIdentityMatch({
            patient: { name: 'Sumit Singh', gender: 'Male', dob: '1995-05-10' },
            abdmProfile: { name: 'Sumit Singh' },
        });
        assert.strictEqual(missingFields.decision, 'PENDING_VERIFICATION');
        assert.strictEqual(missingFields.allowAutoLink, false);

        const matched = identityService.verifyIdentityMatch({
            patient: { name: 'Sumit Singh', gender: 'Male', dob: '1995-05-10' },
            abdmProfile: { name: 'Sumit Singh', gender: 'M', dayOfBirth: '10', monthOfBirth: '05', yearOfBirth: 1995 },
        });
        assert.strictEqual(matched.decision, 'MATCHED');
        assert.strictEqual(matched.allowAutoLink, true);
    });

    await runTest('AbhaService.persist blocks mismatched ABHA link with 409 + redacts AbdmReviewAudit without corrupting patient', async () => {
        const origUserFindOne = User.findOne;
        const origCpFindOne = ClinicPatient.findOne;
        const origAuditCreate = AbdmReviewAudit.create;
        const origDbDesc = Object.getOwnPropertyDescriptor(AbdmReviewAudit, 'db');

        const auditRecords = [];
        let saveCalled = false;

        try {
            User.findOne = () => ({ select: () => ({ lean: async () => null }) });
            ClinicPatient.findOne = () => ({ select: () => ({ lean: async () => null }) });
            Object.defineProperty(AbdmReviewAudit, 'db', { configurable: true, get: () => ({ readyState: 1 }) });
            AbdmReviewAudit.create = async (doc) => {
                const rec = new AbdmReviewAudit({ _id: new mongoose.Types.ObjectId(), ...doc });
                auditRecords.push(rec);
                return rec;
            };

            const hospId = new mongoose.Types.ObjectId();
            const sumitPatient = new User({
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                name: 'Sumit Singh',
                phone: '9876543210',
                gender: 'Male',
                dob: new Date('1994-06-15'),
                role: 'patient',
                patientId: 'M365-SUMIT-1',
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            sumitPatient.save = async () => {
                saveCalled = true;
                return sumitPatient;
            };

            await assert.rejects(
                () => abhaService.persist(
                    sumitPatient,
                    {
                        ABHANumber: '91-5555-6666-7777',
                        preferredAbhaAddress: 'aryan99@sbx',
                        name: 'Aryan',
                        gender: 'M',
                        yearOfBirth: 2001,
                    },
                    { patientModel: 'User', tenantId: hospId, flow: 'LOGIN', txnId: 'txn-mismatch-1' }
                ),
                (err) => err.status === 409 && err.code === 'ABHA_IDENTITY_MISMATCH' && Boolean(err.reviewId)
            );

            assert.strictEqual(saveCalled, false);
            assert.strictEqual(sumitPatient.abdm.isVerified, false);
            assert.strictEqual(auditRecords.length, 1);
            assert.strictEqual(auditRecords[0].decision, 'MISMATCH');
            assert.strictEqual(auditRecords[0].reviewStatus, 'PENDING_REVIEW');
            const jsonStr = JSON.stringify(auditRecords[0].toJSON());
            assert(!jsonStr.includes('91-5555-6666-7777'));
            assert(!jsonStr.includes('aryan99@sbx'));
        } finally {
            User.findOne = origUserFindOne;
            ClinicPatient.findOne = origCpFindOne;
            AbdmReviewAudit.create = origAuditCreate;
            if (origDbDesc) Object.defineProperty(AbdmReviewAudit, 'db', origDbDesc);
            else delete AbdmReviewAudit.db;
        }
    });

    await runTest('resolveManualReview blocks patient self-approval, enforces reason >=5 chars, and resolves cleanly for staff', async () => {
        const origHospFindOne = Hospital.findOne;
        const origAuditFindOne = AbdmReviewAudit.findOne;
        const origAuditFindOneUpdate = AbdmReviewAudit.findOneAndUpdate;
        const origUserFindOne = User.findOne;

        const hospId = new mongoose.Types.ObjectId();
        const patientId = new mongoose.Types.ObjectId();
        const staffId = new mongoose.Types.ObjectId();
        const reviewId = new mongoose.Types.ObjectId();

        try {
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: hospId, name: 'Test Hospital', clinicType: 'hospital', abdm: {} }) }),
            });
            const patientDoc = new User({
                _id: patientId,
                hospitalId: hospId,
                name: 'Sumit Singh',
                gender: 'Male',
                dob: new Date('1995-05-10'),
                phone: '9876543210',
                role: 'patient',
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            patientDoc.save = async () => patientDoc;
            User.findOne = (q) => {
                if (q && q.$or) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve(patientDoc);
            };

            const pendingReview = new AbdmReviewAudit({
                _id: reviewId,
                hospitalId: hospId,
                clinicType: 'hospital',
                patientId,
                patientModel: 'User',
                flow: 'LOGIN',
                decision: 'MANUAL_REVIEW',
                reviewStatus: 'PENDING_REVIEW',
                pendingCandidateAbha: {
                    abhaNumber: '91-3333-4444-5555',
                    abhaAddress: 'sumit.sngh@sbx',
                    abhaName: 'Sumit Sngh',
                    abhaGender: 'M',
                    abhaYearOfBirth: 1995,
                    fullDob: '1995-05-10',
                    kycVerified: true,
                },
            });
            AbdmReviewAudit.findOne = async () => pendingReview;
            AbdmReviewAudit.findOneAndUpdate = async (filter, upd) => {
                Object.assign(pendingReview, upd.$set || {});
                return pendingReview;
            };

            await assert.rejects(
                () => abhaService.resolveManualReview(hospId, reviewId, patientId, { decision: 'APPROVED', reason: 'Approve self', actorRole: 'patient' }),
                (err) => err.status === 403
            );

            await assert.rejects(
                () => abhaService.resolveManualReview(hospId, reviewId, staffId, { decision: 'APPROVED', reason: 'ok', actorRole: 'receptionist' }),
                (err) => err.status === 400
            );

            const res = await abhaService.resolveManualReview(hospId, reviewId, staffId, {
                decision: 'APPROVED',
                reason: 'Confirmed Aadhaar card spelling variation at reception counter',
                actorRole: 'receptionist',
            });
            assert.strictEqual(res.success, true);
            assert.strictEqual(patientDoc.abdm.isVerified, true);
            assert.strictEqual(patientDoc.abdm.identityStatus, 'MANUAL_REVIEW');
            assert.strictEqual(patientDoc.abdm.verifiedMethod, 'MANUAL_OVERRIDE');
            assert.strictEqual(pendingReview.reviewStatus, 'APPROVED_LINK');
        } finally {
            Hospital.findOne = origHospFindOne;
            AbdmReviewAudit.findOne = origAuditFindOne;
            AbdmReviewAudit.findOneAndUpdate = origAuditFindOneUpdate;
            User.findOne = origUserFindOne;
        }
    });

    await runTest('auditExistingMappings performs read-only mismatch detection across User & ClinicPatient without mutating records', async () => {
        const origUserFind = User.find;
        const origCpFind = ClinicPatient.find;
        const origHospFind = Hospital.find;
        let userSaveCalls = 0;

        try {
            const hospId = new mongoose.Types.ObjectId();
            const clinicId = new mongoose.Types.ObjectId();
            const uDoc = {
                _id: new mongoose.Types.ObjectId(),
                hospitalId: hospId,
                name: 'Sumit Singh',
                gender: 'Male',
                dob: new Date('1994-06-15'),
                patientId: 'HSP-01',
                role: 'patient',
                abdm: {
                    isVerified: true,
                    verifiedAt: new Date(),
                    abhaNumber: '91-1111-2222-3333',
                    abhaAddress: 'aryan@sbx',
                    abhaName: 'Aryan',
                    abhaGender: 'M',
                    abhaYearOfBirth: 2001,
                    kycVerified: true,
                },
                save: () => { userSaveCalls += 1; },
            };
            const cpDoc = {
                _id: new mongoose.Types.ObjectId(),
                clinicId,
                name: 'Priya Verma',
                gender: 'Female',
                dob: new Date('1992-01-10'),
                patientUid: 'CLN-02',
                abdm: {
                    isVerified: true,
                    verifiedAt: new Date(),
                    abhaNumber: '91-8888-7777-6666',
                    abhaAddress: 'priya@sbx',
                    abhaName: 'Priya Verma',
                    abhaGender: 'F',
                    fullDob: '1992-01-10',
                    abhaYearOfBirth: 1992,
                    kycVerified: true,
                },
            };

            User.find = () => ({ select: () => ({ limit: () => ({ lean: async () => [uDoc] }) }) });
            ClinicPatient.find = () => ({ select: () => ({ limit: () => ({ lean: async () => [cpDoc] }) }) });
            Hospital.find = () => ({
                select: () => ({ lean: async () => [{ _id: hospId, name: 'Hosp A' }, { _id: clinicId, name: 'Clinic B' }] }),
            });

            const report = await identityService.auditExistingMappings();
            assert.strictEqual(report.readOnly, true);
            assert.strictEqual(report.summary.totalScanned, 2);
            assert.strictEqual(report.summary.mismatched, 1);
            assert.strictEqual(report.summary.matched, 1);
            const mismatchItem = report.findings.find((f) => f.identityStatus === 'MISMATCH');
            assert(mismatchItem && mismatchItem.patientName === 'Sumit Singh');
            assert.strictEqual(userSaveCalls, 0);
        } finally {
            User.find = origUserFind;
            ClinicPatient.find = origCpFind;
            Hospital.find = origHospFind;
        }
    });

    await runTest('finalizePreRegAbhaLink links clean pre-reg ABHA onto newly registered ClinicPatient & blocks mismatched', async () => {
        const origHospFindOne = Hospital.findOne;
        const origTxnFindOne = AbdmTxn.findOne;
        const origTxnUpdateOne = AbdmTxn.updateOne;
        const origUserFindOne = User.findOne;
        const origCpFindOne = ClinicPatient.findOne;
        const origAuditCreate = AbdmReviewAudit.create;
        const origDbDesc = Object.getOwnPropertyDescriptor(AbdmReviewAudit, 'db');

        const clinicId = new mongoose.Types.ObjectId();
        const userId = new mongoose.Types.ObjectId();
        const audits = [];

        try {
            Hospital.findOne = () => ({
                select: () => ({ lean: async () => ({ _id: clinicId, name: 'Care Clinic', clinicType: 'clinic', abdm: {} }) }),
            });
            User.findOne = () => ({ select: () => ({ lean: async () => null }) });
            Object.defineProperty(AbdmReviewAudit, 'db', { configurable: true, get: () => ({ readyState: 1 }) });
            AbdmReviewAudit.create = async (doc) => {
                const r = new AbdmReviewAudit({ _id: new mongoose.Types.ObjectId(), ...doc });
                audits.push(r);
                return r;
            };
            AbdmTxn.updateOne = async () => ({ modifiedCount: 1 });

            const makePreRegTxn = () => new AbdmTxn({
                _id: new mongoose.Types.ObjectId(),
                txnId: 'prereg-clean-txn',
                sessionId: 'sess-clean-1',
                flow: 'LOGIN',
                hospitalId: clinicId,
                clinicType: 'clinic',
                patientId: null,
                patientModel: 'ClinicPatient',
                userId,
                status: 'VERIFIED',
                expiresAt: new Date(Date.now() + 600000),
                meta: {
                    verifiedAbdmProfile: {
                        ABHANumber: '91-2222-3333-4444',
                        preferredAbhaAddress: 'anita.rao@sbx',
                        name: 'Anita Rao',
                        gender: 'F',
                        dayOfBirth: '14',
                        monthOfBirth: '08',
                        yearOfBirth: 1990,
                        mobile: '9876500001',
                        kycVerified: true,
                    },
                },
            });

            AbdmTxn.findOne = () => ({ sort: async () => makePreRegTxn() });

            const newCp = new ClinicPatient({
                _id: new mongoose.Types.ObjectId(),
                clinicId,
                patientUid: 'CLN-NEW-1',
                name: 'Anita Rao',
                gender: 'Female',
                dob: new Date('1990-08-14'),
                phone: '9876500001',
                age: new Date().getUTCFullYear() - 1990,
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            newCp.save = async () => newCp;
            ClinicPatient.findOne = (q) => {
                if (q && q.$or) return { select: () => ({ lean: async () => null }) };
                return Promise.resolve(newCp);
            };

            const linkOk = await abhaService.finalizePreRegAbhaLink({
                hospitalId: clinicId,
                patient: newCp,
                patientModel: 'ClinicPatient',
                sessionId: 'sess-clean-1',
                userId,
            });
            assert.strictEqual(linkOk.linked, true);
            assert.strictEqual(newCp.abdm.isVerified, true);
            assert.strictEqual(newCp.abdm.identityStatus, 'MATCHED');

            // Mismatched name vs pre-reg ABHA -> registration preserved cleanly, ABHA link blocked!
            AbdmTxn.findOne = () => ({ sort: async () => makePreRegTxn() });
            const wrongCp = new ClinicPatient({
                _id: new mongoose.Types.ObjectId(),
                clinicId,
                patientUid: 'CLN-NEW-2',
                name: 'Ramesh Verma',
                gender: 'Male',
                dob: new Date('1980-01-01'),
                phone: '9876500002',
                age: 46,
                abdm: { isVerified: false, status: 'Not Linked' },
            });
            wrongCp.save = async () => wrongCp;

            const linkBlocked = await abhaService.finalizePreRegAbhaLink({
                hospitalId: clinicId,
                patient: wrongCp,
                patientModel: 'ClinicPatient',
                sessionId: 'sess-clean-1',
                userId,
            });
            assert.strictEqual(linkBlocked.linked, false);
            assert.strictEqual(linkBlocked.code, 'ABHA_IDENTITY_MISMATCH');
            assert.strictEqual(wrongCp.abdm.isVerified, false);
            assert(audits.length >= 1);
        } finally {
            Hospital.findOne = origHospFindOne;
            AbdmTxn.findOne = origTxnFindOne;
            AbdmTxn.updateOne = origTxnUpdateOne;
            User.findOne = origUserFindOne;
            ClinicPatient.findOne = origCpFindOne;
            AbdmReviewAudit.create = origAuditCreate;
            if (origDbDesc) Object.defineProperty(AbdmReviewAudit, 'db', origDbDesc);
            else delete AbdmReviewAudit.db;
        }
    });

    await runTest('Scan & Share processor preserves clinicType & routes phone-collision mismatch to MANUAL_REVIEW without mutating patient', async () => {
        const origHospFindOne = Hospital.findOne;
        const origInboxFindOneUpdate = AbdmInbox.findOneAndUpdate;
        const origInboxUpdateOne = AbdmInbox.updateOne;
        const origQueueFindOne = AbdmScanShareQueue.findOne;
        const origQueueFindOneUpdate = AbdmScanShareQueue.findOneAndUpdate;
        const origCpFindOne = ClinicPatient.findOne;
        const origAuditCreate = AbdmReviewAudit.create;
        const origSendOnShare = abdmClient.sendPatientOnShare;

        const clinicId = new mongoose.Types.ObjectId();
        let capturedSelect = '';
        let queueUpsert = null;
        let onShareAckPayload = null;

        try {
            Hospital.findOne = () => ({
                select: (sel) => {
                    capturedSelect = String(sel || '');
                    return {
                        lean: async () => ({
                            _id: clinicId,
                            name: 'City Clinic',
                            clinicType: 'clinic',
                            abdm: { hipId: 'HIP-CLINIC-1' },
                        }),
                    };
                },
            });

            const inboxId = new mongoose.Types.ObjectId();
            const inboxDoc = {
                _id: inboxId,
                hipId: 'HIP-CLINIC-1',
                requestId: 'req-scan-clinic-1',
                path: '/api/v3/hip/patient/share',
                headers: { 'x-hip-id': 'HIP-CLINIC-1' },
                payload: {
                    metaData: { context: 'OPD-COUNTER-1' },
                    profile: {
                        patient: {
                            abhaNumber: '91-7777-8888-9999',
                            abhaAddress: 'aryan.share@sbx',
                            name: 'Aryan',
                            gender: 'M',
                            yearOfBirth: 2001,
                            phoneNumber: '9876543210',
                        },
                    },
                },
                status: 'PROCESSING',
            };
            AbdmInbox.findOneAndUpdate = async () => inboxDoc;
            AbdmInbox.updateOne = async () => ({ modifiedCount: 1 });

            const sumitCp = new ClinicPatient({
                _id: new mongoose.Types.ObjectId(),
                clinicId,
                patientUid: 'CLN-SUMIT',
                name: 'Sumit Singh',
                phone: '9876543210',
                gender: 'Male',
                dob: new Date('1994-06-15'),
                abdm: { isVerified: false, status: 'Not Linked' },
            });

            ClinicPatient.findOne = async (q) => {
                if (q && q.$or) return null; // ABHA search finds no exact ABHA link
                if (q && q.phone === '9876543210') return sumitCp; // phone collision!
                return null;
            };

            AbdmScanShareQueue.findOne = () => ({ lean: async () => null });
            AbdmScanShareQueue.findOneAndUpdate = async (filter, upd) => {
                queueUpsert = new AbdmScanShareQueue({ _id: new mongoose.Types.ObjectId(), ...(upd.$set || {}) });
                return queueUpsert;
            };
            AbdmReviewAudit.create = async (doc) => new AbdmReviewAudit({ _id: new mongoose.Types.ObjectId(), ...doc });
            abdmClient.sendPatientOnShare = async (payload) => {
                onShareAckPayload = payload;
                return { status: 202 };
            };

            await processInbox(inboxId);

            assert(capturedSelect.includes('clinicType'), 'Inbox processor MUST select clinicType');
            assert(queueUpsert, 'AbdmScanShareQueue item must be recorded');
            assert.strictEqual(queueUpsert.clinicType, 'clinic');
            assert.strictEqual(queueUpsert.status, 'MANUAL_REVIEW');
            assert.strictEqual(String(queueUpsert.candidatePatientId), String(sumitCp._id));
            assert.strictEqual(sumitCp.abdm.isVerified, false);
            assert.strictEqual(onShareAckPayload, null, 'Do not send SUCCESS ack until MANUAL_REVIEW is adjudicated');

            // Clean matched ClinicPatient on same clinic -> PROCESSED + sends sendPatientOnShare SUCCESS ack
            ClinicPatient.findOne = async (q) => {
                if (q && q.$or) return sumitCp; // direct matched ABHA holder
                return null;
            };
            const cleanInboxDoc = {
                ...inboxDoc,
                requestId: 'req-scan-clinic-2',
                payload: {
                    metaData: { context: 'OPD-COUNTER-1' },
                    profile: {
                        patient: {
                            abhaNumber: '91-1212-3434-5656',
                            abhaAddress: 'sumit.singh@sbx',
                            name: 'Sumit Singh',
                            gender: 'M',
                            dayOfBirth: '15',
                            monthOfBirth: '06',
                            yearOfBirth: 1994,
                            phoneNumber: '9876543210',
                        },
                    },
                },
            };
            AbdmInbox.findOneAndUpdate = async () => cleanInboxDoc;
            sumitCp.save = async () => sumitCp;

            await processInbox(inboxId);
            assert.strictEqual(queueUpsert.status, 'PROCESSED');
            assert(onShareAckPayload && onShareAckPayload.body && onShareAckPayload.body.acknowledgement);
            assert.strictEqual(onShareAckPayload.body.acknowledgement.status, 'SUCCESS');
        } finally {
            Hospital.findOne = origHospFindOne;
            AbdmInbox.findOneAndUpdate = origInboxFindOneUpdate;
            AbdmInbox.updateOne = origInboxUpdateOne;
            AbdmScanShareQueue.findOne = origQueueFindOne;
            AbdmScanShareQueue.findOneAndUpdate = origQueueFindOneUpdate;
            ClinicPatient.findOne = origCpFindOne;
            AbdmReviewAudit.create = origAuditCreate;
            abdmClient.sendPatientOnShare = origSendOnShare;
        }
    });

    console.log('\n================================================================');
    console.log(`  PHASE 4 TEST SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
    console.log('================================================================\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error('Fatal test harness error:', err);
    process.exit(1);
});
