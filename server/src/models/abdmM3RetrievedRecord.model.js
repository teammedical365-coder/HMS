'use strict';
/**
 * abdmM3RetrievedRecord.model.js — Master DB tenant-isolated store for decrypted, validated ABDM HIU FHIR records.
 *
 * Security & Compliance:
 * - Decrypted FHIR R4 Bundles are ALWAYS encrypted at rest via AbdmLinkToken.encryptToken (AES-256-GCM).
 * - Strict separation from native HMS visits/prescriptions via immutable recordOrigin = 'ABDM_HIU_RETRIEVED'.
 * - Honors consent permission.dataEraseAt retention deadline (fail-closed decryption refusal after expiry).
 */
const mongoose = require('mongoose');
const AbdmLinkToken = require('./abdmLinkToken.model');
const { ALL_HI_TYPES, PATIENT_MODELS } = require('../modules/abdm/m3/m3.validation');

function redactRecordSecrets(_doc, ret) {
    const hasEncryptedBundle = Boolean(ret.encryptedFhirBundle);
    delete ret.encryptedFhirBundle;
    ret.hasEncryptedBundle = hasEncryptedBundle;
    const consentBlocked = ret.consentValid === false || ret._consentInvalid === true;
    ret.expired = Boolean(ret.purgedAt) || !ret.dataEraseAt || new Date(ret.dataEraseAt).getTime() <= Date.now();
    if (ret.expired || consentBlocked) {
        delete ret.summary;
        delete ret.fhirBundleId;
        delete ret.checksumMd5;
        delete ret._consentInvalid;
        ret.redacted = true;
    }
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:           { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    clinicType:           { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    patientId:            { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:         { type: String, enum: PATIENT_MODELS, default: 'User' },
    consentArtefactRef:   { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmM3ConsentArtefact', required: true, index: true },
    consentId:            { type: String, required: true, trim: true },
    healthInfoRequestRef: { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmM3HealthInfoRequest', required: true, index: true },
    transactionId:        { type: String, required: true, trim: true, index: true },
    pageNumber:           { type: Number, default: 0, min: 0 },
    entryIndex:           { type: Number, default: 0, min: 0 },
    sourceHipId:          { type: String, default: null, trim: true },
    sourceHipName:        { type: String, default: null, trim: true },
    careContextReference: { type: String, required: true, trim: true },
    hiType:               { type: String, enum: ALL_HI_TYPES, required: true, index: true },
    fhirResourceType:     { type: String, default: 'Bundle', trim: true },
    fhirBundleId:         { type: String, default: null, trim: true },
    clinicalDate:         { type: Date, default: null, index: true },
    dataEraseAt:          { type: Date, required: true },
    recordOrigin: {
        type: String,
        enum: ['ABDM_HIU_RETRIEVED'],
        default: 'ABDM_HIU_RETRIEVED',
        immutable: true,
    },
    validationStatus: {
        type: String,
        enum: ['VALID', 'PARTIAL', 'INVALID_FHIR', 'CHECKSUM_FAILED'],
        default: 'VALID',
    },
    checksumMd5: { type: String, default: null, trim: true },
    summary: {
        title:                  { type: String, default: '', trim: true, maxlength: 200 },
        authorName:             { type: String, default: '', trim: true, maxlength: 120 },
        encounterType:          { type: String, default: '', trim: true, maxlength: 80 },
        resourceCount:          { type: Number, default: 0, min: 0 },
        sectionTitles:          [{ type: String, trim: true, maxlength: 120 }],
        attachmentCount:        { type: Number, default: 0, min: 0 },
        attachmentContentTypes: [{ type: String, trim: true, maxlength: 80 }],
    },
    encryptedFhirBundle: { type: String, default: null, select: false },
    encryptionVersion:   { type: Number, default: 2 },
    purgedAt:            { type: Date, default: null },
}, {
    timestamps: true,
    toJSON: { transform: redactRecordSecrets },
    toObject: { transform: redactRecordSecrets },
});

schema.index({ hospitalId: 1, transactionId: 1, pageNumber: 1, entryIndex: 1 }, { unique: true });
schema.index({ hospitalId: 1, patientId: 1, clinicalDate: -1 });
schema.index({ dataEraseAt: 1 }, { expireAfterSeconds: 0 });

schema.methods.isExpiredAt = function isExpiredAt(now = new Date()) {
    if (this.purgedAt) return true;
    if (!this.dataEraseAt) return true;
    const checkDate = now instanceof Date ? now : new Date(now);
    return Number.isNaN(checkDate.getTime()) || new Date(this.dataEraseAt).getTime() <= checkDate.getTime();
};

schema.methods.setFhirBundle = function setFhirBundle(bundleObj) {
    if (!bundleObj || typeof bundleObj !== 'object') {
        throw new Error('Valid FHIR Bundle object is required');
    }
    this.encryptedFhirBundle = AbdmLinkToken.encryptToken(JSON.stringify(bundleObj));
    this.encryptionVersion = 2;
    this.purgedAt = null;
};

schema.methods.getDecryptedFhirBundle = function getDecryptedFhirBundle(now = new Date(), { consentArtefact = null, accessType = 'VIEW' } = {}) {
    if (consentArtefact) {
        const consentOk = typeof consentArtefact.canServeAccess === 'function'
            ? consentArtefact.canServeAccess(now, { accessType })
            : (consentArtefact.status === 'GRANTED' && !consentArtefact.revokedAt && consentArtefact.permission && consentArtefact.permission.dataEraseAt && new Date(consentArtefact.permission.dataEraseAt) > (now instanceof Date ? now : new Date(now)));
        if (!consentOk) {
            const err = new Error('Governing ABDM Consent Artefact is revoked, expired, or disallows this access');
            err.code = 'CONSENT_NOT_ACTIVE';
            err.status = 403;
            throw err;
        }
    }
    if (this.isExpiredAt(now)) {
        const err = new Error('Retrieved ABDM clinical record has expired per consent dataEraseAt policy');
        err.code = 'RECORD_RETENTION_EXPIRED';
        err.status = 410;
        throw err;
    }
    if (!this.encryptedFhirBundle) return null;
    const plain = AbdmLinkToken.decryptToken(this.encryptedFhirBundle);
    if (!plain) return null;
    return JSON.parse(plain);
};

schema.methods.purgeBundle = function purgeBundle(now = new Date()) {
    this.encryptedFhirBundle = null;
    this.fhirBundleId = null;
    this.checksumMd5 = null;
    this.summary = {
        title: '',
        authorName: '',
        encounterType: '',
        resourceCount: 0,
        sectionTitles: [],
    };
    this.purgedAt = now instanceof Date ? now : new Date(now);
};

schema.statics.findOneWithBundle = function findOneWithBundle(filter = {}) {
    if (!filter || !filter.hospitalId) {
        throw new Error('hospitalId filter is required for tenant-isolated FHIR bundle lookup');
    }
    return this.findOne(filter).select('+encryptedFhirBundle');
};

module.exports = mongoose.models.AbdmM3RetrievedRecord || mongoose.model('AbdmM3RetrievedRecord', schema);
