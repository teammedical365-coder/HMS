'use strict';
const mongoose = require('mongoose');

const HI_TYPES = [
    'OPConsultation',
    'Prescription',
    'DiagnosticReport',
    'DischargeSummary',
    'HealthDocumentRecord',
    'ImmunizationRecord',
    'WellnessRecord',
    'Invoice',
];

const SOURCE_DBS = ['master', 'tenant'];
const LINK_STATUSES = ['CREATED', 'LINK_REQUESTED', 'LINKED', 'FAILED'];
const LINK_METHODS = ['HIP_INITIATED', 'USER_INITIATED', null];

const hipCareContextSchema = new mongoose.Schema({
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
    patientId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'patientModel',
    },
    patientModel: {
        type: String,
        enum: ['User', 'ClinicPatient'],
        required: true,
        default: 'User',
    },
    patientReference: {
        type: String,
        required: true,
        trim: true,
    },
    referenceNumber: {
        type: String,
        required: true,
        trim: true,
    },
    display: {
        type: String,
        required: true,
        trim: true,
        maxlength: 100,
    },
    hiType: {
        type: String,
        required: true,
        enum: HI_TYPES,
    },
    sourceDb: {
        type: String,
        enum: SOURCE_DBS,
        required: true,
        default: 'master',
    },
    sourceModel: {
        type: String,
        required: true,
        trim: true,
    },
    sourceRecordId: {
        type: String,
        required: true,
        trim: true,
    },
    recordDate: {
        type: Date,
        required: true,
    },
    linkStatus: {
        type: String,
        enum: LINK_STATUSES,
        default: 'CREATED',
    },
    linkMethod: {
        type: String,
        enum: LINK_METHODS,
        default: null,
    },
    abhaAddress: {
        type: String,
        lowercase: true,
        trim: true,
        default: null,
    },
    linkedAt: {
        type: Date,
        default: null,
    },
    lastRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    pendingRequestIds: {
        type: [{ type: String, trim: true }],
        default: [],
    },
    linkRequestedAt: {
        type: Date,
        default: null,
    },
    retryCount: {
        type: Number,
        default: 0,
        min: 0,
    },
    nextRetryAt: {
        type: Date,
        default: null,
    },
    lastNotifyRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    error: {
        type: new mongoose.Schema({
            code: { type: String, default: null },
            message: { type: String, default: null },
        }, { _id: false }),
        default: () => ({}),
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {},
    },
}, { timestamps: true });

hipCareContextSchema.index({ hospitalId: 1, referenceNumber: 1 }, { unique: true });
hipCareContextSchema.index({ hospitalId: 1, patientId: 1, patientModel: 1, linkStatus: 1 });
hipCareContextSchema.index({ hospitalId: 1, lastRequestId: 1 });
hipCareContextSchema.index({ hospitalId: 1, pendingRequestIds: 1 });
hipCareContextSchema.index({ hospitalId: 1, linkStatus: 1, nextRetryAt: 1 });
hipCareContextSchema.index({ hospitalId: 1, sourceModel: 1, sourceRecordId: 1, hiType: 1 });

hipCareContextSchema.statics.HI_TYPES = HI_TYPES;
hipCareContextSchema.statics.SOURCE_DBS = SOURCE_DBS;
hipCareContextSchema.statics.LINK_STATUSES = LINK_STATUSES;

module.exports = mongoose.models.HipCareContext || mongoose.model('HipCareContext', hipCareContextSchema);
