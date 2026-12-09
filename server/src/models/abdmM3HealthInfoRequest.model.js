'use strict';
/**
 * abdmM3HealthInfoRequest.model.js — Master DB tracker for HIE-CM v3 HIU Health Information data-flow requests.
 */
const mongoose = require('mongoose');
const {
    ALL_HI_TYPES,
    HEALTH_INFO_REQUEST_STATUSES,
    RECEIPT_SESSION_STATUSES,
    PATIENT_MODELS,
} = require('../modules/abdm/m3/m3.validation');

function redactHealthInfoRequest(_doc, ret) {
    delete ret.internalDebugMeta;
    delete ret.completionLockId;
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    clinicType:           { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    patientId:            { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:         { type: String, enum: PATIENT_MODELS, default: 'User' },
    consentArtefactRef:   { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmM3ConsentArtefact', required: true, index: true },
    consentId:            { type: String, required: true, trim: true, index: true },
    hiuId:                { type: String, required: true, trim: true },
    hipId:                { type: String, default: null, trim: true },
    requestId:            { type: String, required: true, trim: true },
    transactionId:        { type: String, default: null, trim: true },
    requestedByUserId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    dateRange: {
        from: { type: Date, required: true },
        to:   { type: Date, required: true },
    },
    requestedHiTypes:     [{ type: String, enum: ALL_HI_TYPES }],
    selectedCareContexts: [{
        _id: false,
        patientReference:     { type: String, trim: true },
        careContextReference: { type: String, trim: true },
    }],
    dataPushUrl:          { type: String, required: true, trim: true },
    keyMaterialPublic: {
        cryptoAlg:     { type: String, default: 'ECDH' },
        curve:         { type: String, default: 'Curve25519' },
        keyExpiry:     { type: Date, default: null },
        keyParameters: { type: String, default: 'Curve25519/32byte random key' },
    },
    status:               { type: String, enum: HEALTH_INFO_REQUEST_STATUSES, default: 'INITIATED', index: true },
    expectedPageCount:    { type: Number, default: null, min: 1 },
    receivedPages:        [{ type: Number, min: 0 }],
    processedEntryCount:  { type: Number, default: 0, min: 0 },
    failedEntryCount:     { type: Number, default: 0, min: 0 },
    receiptSentAt:        { type: Date, default: null },
    receiptSessionStatus: { type: String, enum: [...RECEIPT_SESSION_STATUSES, null], default: null },
    receiptRequestId:     { type: String, default: null, trim: true },
    receiptStatus:        { type: String, enum: ['NOT_SENT', 'PENDING_RETRY', 'SENT', 'PERMANENT_FAILED'], default: 'NOT_SENT' },
    receiptRetryCount:    { type: Number, default: 0, min: 0 },
    lastReceiptAttemptAt: { type: Date, default: null },
    receiptErrorCode:     { type: String, default: null, trim: true },
    completionLockId:     { type: String, default: null, trim: true },
    completionLockedAt:   { type: Date, default: null },
    completionPhase:      { type: String, enum: ['IDLE', 'PROCESSING_RECORDS', 'DISPATCHING_RECEIPT', 'FINALIZING', 'COMPLETED', 'ABORTED'], default: 'IDLE' },
    retryCount:           { type: Number, default: 0, min: 0 },
    errorCode:            { type: String, default: null, trim: true },
    errorMessage:         { type: String, default: null, trim: true },
    completedAt:          { type: Date, default: null },
}, {
    timestamps: true,
    toJSON: { transform: redactHealthInfoRequest },
    toObject: { transform: redactHealthInfoRequest },
});

schema.pre('validate', function normalizeTransactionId(next) {
    if (typeof this.transactionId === 'string' && !this.transactionId.trim()) {
        this.transactionId = null;
    }
    if (typeof this.hipId === 'string' && !this.hipId.trim()) {
        this.hipId = null;
    }
    if (typeof this.receiptRequestId === 'string' && !this.receiptRequestId.trim()) {
        this.receiptRequestId = null;
    }
    if (typeof this.completionLockId === 'string' && !this.completionLockId.trim()) {
        this.completionLockId = null;
    }
    next();
});

schema.index({ requestId: 1 }, { unique: true });
schema.index(
    { transactionId: 1 },
    { unique: true, partialFilterExpression: { transactionId: { $type: 'string' } } }
);
schema.index(
    { receiptRequestId: 1 },
    { unique: true, partialFilterExpression: { receiptRequestId: { $type: 'string' } } }
);
schema.index({ hospitalId: 1, status: 1, completionLockedAt: 1 });
schema.index({ hospitalId: 1, consentId: 1, createdAt: -1 });
schema.index({ hospitalId: 1, patientId: 1, status: 1 });

module.exports = mongoose.models.AbdmM3HealthInfoRequest || mongoose.model('AbdmM3HealthInfoRequest', schema);
