'use strict';
const mongoose = require('mongoose');

const MATCHED_BY_TYPES = ['MR', 'MOBILE', 'ABHA_NUMBER', 'ABHA_ADDRESS'];
const SESSION_STATUSES = ['DISCOVERED', 'INIT_SENT', 'CONFIRMED', 'LOCKED', 'EXPIRED', 'FAILED'];
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const hipDiscoverySessionSchema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
    },
    hipId: {
        type: String,
        required: true,
        trim: true,
    },
    transactionId: {
        type: String,
        required: true,
        trim: true,
    },
    discoverRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    initRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    confirmRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    abhaAddress: {
        type: String,
        required: true,
        lowercase: true,
        trim: true,
    },
    patientId: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'patientModel',
        default: null,
    },
    patientModel: {
        type: String,
        enum: ['User', 'ClinicPatient'],
        default: 'User',
    },
    patientReference: {
        type: String,
        trim: true,
        default: null,
    },
    matchedBy: {
        type: [String],
        enum: MATCHED_BY_TYPES,
        default: [],
    },
    discoveredCareContextRefs: {
        type: [String],
        default: [],
    },
    selectedCareContextRefs: {
        type: [String],
        default: [],
    },
    linkRefNumber: {
        type: String,
        trim: true,
        sparse: true,
        unique: true,
    },
    otpHash: {
        type: String,
        default: null,
    },
    otpSalt: {
        type: String,
        default: null,
    },
    otpExpiresAt: {
        type: Date,
        default: null,
    },
    attempts: {
        type: Number,
        default: 0,
        min: 0,
    },
    maxAttempts: {
        type: Number,
        default: 5,
        min: 1,
    },
    lockedUntil: {
        type: Date,
        default: null,
    },
    status: {
        type: String,
        enum: SESSION_STATUSES,
        default: 'DISCOVERED',
    },
    error: {
        type: new mongoose.Schema({
            code: { type: String, default: null },
            message: { type: String, default: null },
        }, { _id: false }),
        default: () => ({}),
    },
    expiresAt: {
        type: Date,
        default: () => new Date(Date.now() + SESSION_TTL_MS),
    },
}, { timestamps: true });

hipDiscoverySessionSchema.index({ hospitalId: 1, transactionId: 1 });
hipDiscoverySessionSchema.index({ hospitalId: 1, linkRefNumber: 1 });
hipDiscoverySessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

hipDiscoverySessionSchema.set('toJSON', {
    transform(_doc, ret) {
        delete ret.otpHash;
        delete ret.otpSalt;
        return ret;
    },
});

hipDiscoverySessionSchema.statics.MATCHED_BY_TYPES = MATCHED_BY_TYPES;
hipDiscoverySessionSchema.statics.SESSION_STATUSES = SESSION_STATUSES;

module.exports = mongoose.models.HipDiscoverySession || mongoose.model('HipDiscoverySession', hipDiscoverySessionSchema);
