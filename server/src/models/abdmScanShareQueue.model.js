'use strict';
const mongoose = require('mongoose');

const QUEUE_STATUSES = [
    'PENDING',
    'PROCESSED',
    'MANUAL_REVIEW',
    'EXPIRED',
    'FAILED',
    'REJECTED',
];

/**
 * Tenant-isolated Scan & Share counter request queue & token state.
 * Stores masked ABDM patient identifiers (never raw Aadhaar or session tokens)
 * so reception staff can track tokens, expiries, uncertain matches, and retries.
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
    hipId: {
        type: String,
        required: true,
        index: true,
    },
    requestId: {
        type: String,
        required: true,
        unique: true,
    },
    context: {
        type: String,
        default: 'OPD-COUNTER-1',
        trim: true,
    },
    tokenNumber: {
        type: String,
        default: null,
    },
    expiresAt: {
        type: Date,
        default: null,
        index: true,
    },
    status: {
        type: String,
        enum: QUEUE_STATUSES,
        default: 'PENDING',
        index: true,
    },
    acknowledgementStatus: {
        type: String,
        enum: ['PENDING', 'SUCCESS', 'FAILURE'],
        default: 'PENDING',
    },
    identityStatus: {
        type: String,
        enum: ['MATCHED', 'MISMATCH', 'MANUAL_REVIEW', 'PENDING_VERIFICATION'],
        default: 'PENDING_VERIFICATION',
    },
    identityReasons: {
        type: [String],
        default: [],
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
    candidatePatientId: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'patientModel',
        default: null,
    },
    patientMrn: {
        type: String,
        default: '',
    },
    processingLock: {
        type: Boolean,
        default: false,
    },
    autoCreatedPatient: {
        type: Boolean,
        default: false,
    },
    sharedProfile: {
        name: { type: String, default: '' },
        maskedAbhaNumber: { type: String, default: '' },
        maskedAbhaAddress: { type: String, default: '' },
        gender: { type: String, default: '' },
        yearOfBirth: { type: Number, default: null },
        dob: { type: String, default: '' },
        maskedPhone: { type: String, default: '' },
    },
    // Internal server-only resolution keys (stripped in toJSON)
    resolvedAbhaNumber: {
        type: String,
        default: null,
    },
    resolvedAbhaAddress: {
        type: String,
        default: null,
        lowercase: true,
    },
    resolvedPhone: {
        type: String,
        default: null,
    },
    reviewId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AbdmReviewAudit',
        default: null,
    },
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    reviewedAt: {
        type: Date,
        default: null,
    },
    reviewNote: {
        type: String,
        trim: true,
        maxlength: 500,
        default: '',
    },
    lastError: {
        type: String,
        default: null,
    },
    receivedAt: {
        type: Date,
        default: Date.now,
        index: true,
    },
}, { timestamps: true });

schema.index({ hospitalId: 1, status: 1, receivedAt: -1 });
schema.index({ hospitalId: 1, context: 1, status: 1 });

schema.set('toJSON', {
    transform(_doc, ret) {
        delete ret.resolvedAbhaNumber;
        delete ret.resolvedAbhaAddress;
        delete ret.resolvedPhone;
        return ret;
    },
});

schema.statics.QUEUE_STATUSES = QUEUE_STATUSES;

module.exports = mongoose.models.AbdmScanShareQueue || mongoose.model('AbdmScanShareQueue', schema);
