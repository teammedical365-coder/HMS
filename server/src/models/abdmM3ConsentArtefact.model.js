'use strict';
/**
 * abdmM3ConsentArtefact.model.js — Master DB HIU Consent Artefact vault supporting 1:N artefacts per request.
 */
const mongoose = require('mongoose');
const AbdmLinkToken = require('./abdmLinkToken.model');
const {
    ALL_HI_TYPES,
    PURPOSE_CODES,
    ACCESS_MODES,
    FREQUENCY_UNITS,
    CONSENT_ARTEFACT_STATUSES,
    PATIENT_MODELS,
} = require('../modules/abdm/m3/m3.validation');

function redactArtefactFields(_doc, ret) {
    const hasEncryptedRawArtefact = Boolean(ret.rawArtefactEncrypted);
    delete ret.rawArtefactEncrypted;
    delete ret.artefactSignature;
    ret.hasEncryptedRawArtefact = hasEncryptedRawArtefact;
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    clinicType:         { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    patientId:          { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:       { type: String, enum: PATIENT_MODELS, default: 'User' },
    consentRequestRef:  { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmM3ConsentRequest', default: null, index: true },
    consentRequestId:   { type: String, default: null, trim: true, index: true },
    consentId:          { type: String, required: true, trim: true },
    fetchRequestId:     { type: String, default: null, trim: true },
    status:             { type: String, enum: CONSENT_ARTEFACT_STATUSES, default: 'GRANTED', index: true },
    patientAbhaAddress: { type: String, default: null, trim: true, lowercase: true },
    hip: {
        id:   { type: String, default: null, trim: true },
        name: { type: String, default: null, trim: true },
    },
    hiu: {
        id:   { type: String, required: true, trim: true },
    },
    purpose: {
        code:   { type: String, enum: Object.keys(PURPOSE_CODES), default: 'CAREMGT' },
        text:   { type: String, default: '', trim: true },
        refUri: { type: String, default: '', trim: true },
    },
    hiTypes: [{ type: String, enum: ALL_HI_TYPES }],
    careContexts: [{
        _id: false,
        patientReference:     { type: String, trim: true },
        careContextReference: { type: String, trim: true },
    }],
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
    artefactSignature:           { type: String, default: null, select: false },
    rawArtefactEncrypted:        { type: String, default: null, select: false },
    signaturePresent:            { type: Boolean, default: false },
    signatureVerificationStatus: { type: String, enum: ['NONE', 'UNVERIFIED_PENDING_SANDBOX_LOCK'], default: 'NONE' },
    fetchedAt:            { type: Date, default: null },
    grantedAt:            { type: Date, default: null },
    deniedAt:             { type: Date, default: null },
    revokedAt:            { type: Date, default: null },
    expiredAt:            { type: Date, default: null },
    lastModifiedAt:       { type: Date, default: null },
    supersededByConsentId:{ type: String, default: null, trim: true },
    version:              { type: Number, default: 1, min: 1 },
    previousVersions: [{
        _id:               false,
        version:           { type: Number },
        modifiedAt:        { type: Date },
        status:            { type: String },
        hiTypes:           [{ type: String }],
        permission:        { type: mongoose.Schema.Types.Mixed },
        careContextsCount: { type: Number },
        reason:            { type: String, trim: true },
    }],
    lastNotifiedAt:       { type: Date, default: Date.now },
    activeFetchCount:     { type: Number, default: 0, min: 0 },
    lastHiRequestAt:      { type: Date, default: null },
}, {
    timestamps: true,
    toJSON: { transform: redactArtefactFields },
    toObject: { transform: redactArtefactFields },
});

schema.index({ hospitalId: 1, consentId: 1 }, { unique: true });
schema.index({ consentId: 1, 'hiu.id': 1 }, { unique: true });
schema.index(
    { fetchRequestId: 1 },
    { unique: true, partialFilterExpression: { fetchRequestId: { $type: 'string' } } }
);
schema.index({ hospitalId: 1, patientAbhaAddress: 1, status: 1 });
schema.index({ hospitalId: 1, 'permission.dataEraseAt': 1 });

schema.methods.isUsableAt = function isUsableAt(now = new Date()) {
    const checkDate = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(checkDate.getTime())) return false;
    if (this.status !== 'GRANTED' || this.revokedAt || this.supersededByConsentId) return false;
    if (!this.permission || !this.permission.dataEraseAt || !this.permission.dateRange) return false;
    const eraseAt = new Date(this.permission.dataEraseAt);
    const from = new Date(this.permission.dateRange.from);
    const to = new Date(this.permission.dateRange.to);
    if (Number.isNaN(eraseAt.getTime()) || eraseAt.getTime() <= checkDate.getTime()) return false;
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from.getTime() > to.getTime()) return false;
    return true;
};

schema.methods.canServeAccess = function canServeAccess(now = new Date(), { accessType = 'VIEW' } = {}) {
    if (!this.isUsableAt(now)) return false;
    const normalizedAccess = String(accessType || 'VIEW').trim().toUpperCase();
    const mode = String((this.permission && this.permission.accessMode) || 'VIEW').trim().toUpperCase();
    if (normalizedAccess === 'DOWNLOAD' && mode === 'VIEW') return false;
    return true;
};

schema.statics.findOneWithSecrets = function findOneWithSecrets(filter = {}) {
    if (!filter || !filter.hospitalId) {
        throw new Error('hospitalId filter is required for tenant-isolated consent artefact lookup');
    }
    return this.findOne(filter).select('+rawArtefactEncrypted +artefactSignature');
};

schema.methods.setRawArtefact = function setRawArtefact(rawObject) {
    if (!rawObject || typeof rawObject !== 'object') return;
    this.rawArtefactEncrypted = AbdmLinkToken.encryptToken(JSON.stringify(rawObject));
};

schema.methods.getRawArtefact = function getRawArtefact() {
    if (!this.rawArtefactEncrypted) return null;
    const plain = AbdmLinkToken.decryptToken(this.rawArtefactEncrypted);
    if (!plain) return null;
    return JSON.parse(plain);
};

module.exports = mongoose.models.AbdmM3ConsentArtefact || mongoose.model('AbdmM3ConsentArtefact', schema);
