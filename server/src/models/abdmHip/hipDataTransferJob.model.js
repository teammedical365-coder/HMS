'use strict';
const mongoose = require('mongoose');

const TRANSFER_JOB_STATUSES = [
    'RECEIVED',
    'ACKNOWLEDGED',
    'PROCESSING',
    'TRANSFERRED',
    'PARTIAL',
    'FAILED',
    'REJECTED',
];

const TRANSFER_SLA_MS = 20 * 60 * 1000;

const careContextStatusSchema = new mongoose.Schema({
    careContextReference: { type: String, trim: true, required: true },
    hiStatus: { type: String, trim: true, required: true },
    description: { type: String, trim: true, default: '' },
}, { _id: false });

const hipDataTransferJobSchema = new mongoose.Schema({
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
    consentId: {
        type: String,
        required: true,
        trim: true,
    },
    requestId: {
        type: String,
        required: true,
        trim: true,
    },
    dateRange: {
        from: { type: Date, default: null },
        to: { type: Date, default: null },
    },
    dataPushUrl: {
        type: String,
        required: true,
        trim: true,
    },
    hiuKeyMaterial: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
    },
    hipPublicKey: {
        type: String,
        default: null,
    },
    status: {
        type: String,
        enum: TRANSFER_JOB_STATUSES,
        default: 'RECEIVED',
    },
    pageCount: {
        type: Number,
        default: 0,
        min: 0,
    },
    pagesPushed: {
        type: Number,
        default: 0,
        min: 0,
    },
    careContextStatuses: {
        type: [careContextStatusSchema],
        default: [],
    },
    ackSentAt: {
        type: Date,
        default: null,
    },
    notifySentAt: {
        type: Date,
        default: null,
    },
    slaDeadlineAt: {
        type: Date,
        default: () => new Date(Date.now() + TRANSFER_SLA_MS),
    },
    error: {
        type: new mongoose.Schema({
            code: { type: String, default: null },
            message: { type: String, default: null },
        }, { _id: false }),
        default: () => ({}),
    },
}, { timestamps: true });

hipDataTransferJobSchema.index({ hospitalId: 1, transactionId: 1 }, { unique: true });
hipDataTransferJobSchema.index({ hospitalId: 1, consentId: 1 });
hipDataTransferJobSchema.index({ status: 1, createdAt: -1 });

hipDataTransferJobSchema.statics.TRANSFER_JOB_STATUSES = TRANSFER_JOB_STATUSES;
hipDataTransferJobSchema.statics.TRANSFER_SLA_MS = TRANSFER_SLA_MS;

module.exports = mongoose.models.HipDataTransferJob || mongoose.model('HipDataTransferJob', hipDataTransferJobSchema);
