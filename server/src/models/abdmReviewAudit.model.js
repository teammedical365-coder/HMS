'use strict';
const mongoose = require('mongoose');

const IDENTITY_DECISIONS = [
    'MATCHED',
    'MISMATCH',
    'MANUAL_REVIEW',
    'PENDING_VERIFICATION',
];

const REVIEW_STATUSES = [
    'NOT_REQUIRED',
    'PENDING_REVIEW',
    'PROCESSING',
    'APPROVED_LINK',
    'REJECTED_LINK',
    'RESOLVED',
];

/**
 * Immutable audit trail & manual adjudication queue for ABHA identity verification,
 * mismatch blocking, pre-registration verification checks, and safe mapping audits.
 * Never stores Aadhaar numbers, OTP values, or X/R/T session tokens.
 */
const schema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
        index: true,
    },
    clinicType: {
        type: String,
        enum: ['hospital', 'clinic'],
        default: 'hospital',
    },
    patientId: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'patientModel',
        default: null,
        index: true,
    },
    patientModel: {
        type: String,
        enum: ['User', 'ClinicPatient'],
        default: 'User',
    },
    scanShareQueueId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AbdmScanShareQueue',
        default: null,
    },
    txnId: {
        type: String,
        default: null,
        index: true,
    },
    sessionId: {
        type: String,
        default: null,
        index: true,
    },
    flow: {
        type: String,
        default: 'LOGIN',
    },
    maskedAbhaNumber: {
        type: String,
        default: '',
    },
    maskedAbhaAddress: {
        type: String,
        default: '',
    },
    candidateAbhaHash: {
        type: String,
        default: null,
        index: true,
    },
    decision: {
        type: String,
        enum: IDENTITY_DECISIONS,
        required: true,
    },
    reasons: {
        type: [String],
        default: [],
    },
    fieldComparisons: {
        nameMatch: { type: String, default: 'MISSING' },
        dobMatch: { type: String, default: 'MISSING' },
        genderMatch: { type: String, default: 'MISSING' },
        mobileMatch: { type: String, default: 'MISSING' },
        score: { type: Number, default: 0 },
    },
    patientSnapshot: {
        name: { type: String, default: '' },
        gender: { type: String, default: '' },
        dob: { type: String, default: '' },
        yearOfBirth: { type: Number, default: null },
        maskedPhone: { type: String, default: '' },
    },
    abdmSnapshot: {
        name: { type: String, default: '' },
        gender: { type: String, default: '' },
        dob: { type: String, default: '' },
        yearOfBirth: { type: Number, default: null },
        maskedPhone: { type: String, default: '' },
        kycVerified: { type: Boolean, default: false },
    },
    // Preserved strictly for server-side authorized manual adjudication when ABDM verification succeeded
    pendingCandidateAbha: {
        abhaNumber: { type: String, default: null },
        abhaAddress: { type: String, default: null },
        abhaName: { type: String, default: null },
        abhaGender: { type: String, default: null },
        abhaYearOfBirth: { type: Number, default: null },
        fullDob: { type: String, default: null },
        kycVerified: { type: Boolean, default: false },
    },
    reviewStatus: {
        type: String,
        enum: REVIEW_STATUSES,
        default: 'NOT_REQUIRED',
        index: true,
    },
    processingStartedAt: {
        type: Date,
        default: null,
    },
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    reviewerRole: {
        type: String,
        default: '',
    },
    reviewedAt: {
        type: Date,
        default: null,
    },
    reviewDecision: {
        type: String,
        enum: ['APPROVED', 'REJECTED', null],
        default: null,
    },
    reviewReason: {
        type: String,
        trim: true,
        maxlength: 500,
        default: '',
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
}, { timestamps: true });

schema.index({ hospitalId: 1, reviewStatus: 1, createdAt: -1 });
schema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });

schema.set('toJSON', {
    transform(_doc, ret) {
        if (ret.pendingCandidateAbha) {
            delete ret.pendingCandidateAbha.abhaNumber;
            delete ret.pendingCandidateAbha.abhaAddress;
        }
        return ret;
    },
});

schema.statics.IDENTITY_DECISIONS = IDENTITY_DECISIONS;
schema.statics.REVIEW_STATUSES = REVIEW_STATUSES;

module.exports = mongoose.models.AbdmReviewAudit || mongoose.model('AbdmReviewAudit', schema);
