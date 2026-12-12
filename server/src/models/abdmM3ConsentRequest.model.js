'use strict';
/**
 * abdmM3ConsentRequest.model.js — Master DB lifecycle tracker for HIE-CM v3 HIU Consent Requests.
 */
const mongoose = require('mongoose');
const {
    ALL_HI_TYPES,
    PURPOSE_CODES,
    ACCESS_MODES,
    FREQUENCY_UNITS,
    CONSENT_REQUEST_STATUSES,
    PATIENT_MODELS,
} = require('../modules/abdm/m3/m3.validation');

const SENSITIVE_REDACT_KEYS = new Set(['rawResponse', 'internalSecret']);

function redactSensitiveFields(_doc, ret) {
    for (const k of SENSITIVE_REDACT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(ret, k)) delete ret[k];
    }
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    clinicType:         { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    patientId:          { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:       { type: String, enum: PATIENT_MODELS, default: 'User' },
    patientAbhaAddress: { type: String, required: true, trim: true, lowercase: true },
    hiuId:              { type: String, required: true, trim: true },
    hipId:              { type: String, default: null, trim: true },
    requestId:          { type: String, required: true, trim: true }, // Outbound REQUEST-ID UUID
    consentRequestId:   { type: String, default: null, trim: true }, // Gateway-assigned on-init ID
    status:             { type: String, enum: CONSENT_REQUEST_STATUSES, default: 'INITIATED', index: true },
    requestedByUserId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    requester: {
        name: { type: String, required: true, trim: true },
        identifier: {
            type:   { type: String, default: 'REGNO', trim: true },
            value:  { type: String, default: '', trim: true },
            system: { type: String, default: 'https://www.nmc.org.in', trim: true },
        },
    },
    purpose: {
        code:   { type: String, enum: Object.keys(PURPOSE_CODES), required: true, default: 'CAREMGT' },
        text:   { type: String, default: PURPOSE_CODES.CAREMGT, trim: true },
        refUri: { type: String, default: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', trim: true },
    },
    hiTypes: {
        type: [{ type: String, enum: ALL_HI_TYPES }],
        validate: {
            validator: (arr) => Array.isArray(arr) && arr.length > 0,
            message: 'At least one hiType is required on ConsentRequest',
        },
    },
    requestedHiTypes: {
        type: [{ type: String, enum: ALL_HI_TYPES }],
        default: undefined,
    },
    permission: {
        accessMode: { type: String, enum: ACCESS_MODES, default: 'VIEW' },
        dateRange: {
            from: { type: Date, required: true },
            to:   { type: Date, required: true },
        },
        dataEraseAt: { type: Date, required: true },
        frequency: {
            unit:    { type: String, enum: FREQUENCY_UNITS, default: 'HOUR' },
            value:   { type: Number, default: 1, min: 1 },
            repeats: { type: Number, default: 0, min: 0 },
        },
    },
    requestedPermission: { type: mongoose.Schema.Types.Mixed, default: null },
    artefactIds:           [{ type: String, trim: true }],
    grantedAt:             { type: Date, default: null },
    deniedAt:              { type: Date, default: null },
    revokedAt:             { type: Date, default: null },
    expiredAt:             { type: Date, default: null },
    lastGatewayTimestamp:  { type: Date, default: null },
    lastGatewayCallbackAt: { type: Date, default: null },
    lastStatusSyncedAt:    { type: Date, default: null },
    version:               { type: Number, default: 1, min: 1 },
    previousVersions: [{
        _id:         false,
        version:     { type: Number },
        modifiedAt:  { type: Date },
        status:      { type: String },
        hiTypes:     [{ type: String }],
        permission:  { type: mongoose.Schema.Types.Mixed },
        artefactIds: [{ type: String }],
        reason:      { type: String, trim: true },
    }],
    errorCode:             { type: String, default: null, trim: true },
    errorMessage:          { type: String, default: null, trim: true },
}, {
    timestamps: true,
    toJSON: { transform: redactSensitiveFields },
    toObject: { transform: redactSensitiveFields },
});

schema.pre('validate', function normalizeNullableIds(next) {
    if (typeof this.consentRequestId === 'string' && !this.consentRequestId.trim()) {
        this.consentRequestId = null;
    }
    if (typeof this.hipId === 'string' && !this.hipId.trim()) {
        this.hipId = null;
    }
    next();
});

schema.index({ requestId: 1 }, { unique: true });
schema.index(
    { consentRequestId: 1 },
    { unique: true, partialFilterExpression: { consentRequestId: { $type: 'string' } } }
);
schema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });
schema.index({ hospitalId: 1, patientAbhaAddress: 1, status: 1 });
schema.index({ hospitalId: 1, status: 1, 'permission.dataEraseAt': 1 });

module.exports = mongoose.models.AbdmM3ConsentRequest || mongoose.model('AbdmM3ConsentRequest', schema);
