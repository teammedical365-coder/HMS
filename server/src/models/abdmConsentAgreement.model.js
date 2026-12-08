'use strict';
const mongoose = require('mongoose');

const CONSENT_PURPOSES = [
    'ABHA_CREATION_AADHAAR_OTP',
    'ABHA_VERIFICATION',
    'MOBILE_UPDATE',
    'PROFILE_SHARE',
];

const CONSENT_STATUSES = ['GRANTED', 'WITHDRAWN', 'EXPIRED'];
const SUPPORTED_LANGUAGES = ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'or', 'as'];

/**
 * Append-only ABDM M1 Consent Agreement & Audit History.
 *
 * Stores verifiable consent evidence (version 1.4, PRIVATE entity rules, 5 declarations,
 * healthcare worker & beneficiary confirmations) per tenant (`hospitalId`) and patient (`User` or `ClinicPatient`).
 * Never stores Aadhaar numbers, OTPs, or authentication tokens.
 * Never overwrites prior consent events; withdrawals create a new immutable event linked via `parentConsentId`.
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
        required: true,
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
    sessionId: {
        type: String,
        default: null,
        index: true,
    },
    txnId: {
        type: String,
        default: null,
        index: true,
    },
    correlationId: {
        type: String,
        default: null,
    },
    consentCode: {
        type: String,
        required: true,
        default: 'abha-enrollment',
        trim: true,
    },
    consentVersion: {
        type: String,
        required: true,
        default: '1.4',
        trim: true,
    },
    entityType: {
        type: String,
        enum: ['PRIVATE'],
        required: true,
        default: 'PRIVATE',
    },
    purpose: {
        type: String,
        enum: CONSENT_PURPOSES,
        required: true,
    },
    language: {
        type: String,
        enum: SUPPORTED_LANGUAGES,
        required: true,
        default: 'en',
    },
    // Explicit status required — missing consent must NEVER default to GRANTED
    status: {
        type: String,
        enum: CONSENT_STATUSES,
        required: true,
    },
    termsAccepted: {
        accepted:   { type: Boolean, required: true, default: false },
        acceptedAt: { type: Date, default: null },
    },
    declarations: {
        aadhaarAuthVoluntary:      { type: Boolean, default: false },
        alternateDocumentOptIn:    { type: Boolean, default: false }, // Must stay false for Aadhaar OTP flow
        legacyRecordLinking:       { type: Boolean, default: false },
        healthRecordSharing:       { type: Boolean, default: false },
        anonymizedPublicHealthUse: { type: Boolean, default: false },
    },
    workerConfirmation: {
        workerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        workerName:   { type: String, trim: true, default: '' },
        confirmed:    { type: Boolean, default: false },
        confirmedAt:  { type: Date, default: null },
    },
    beneficiaryConfirmation: {
        beneficiaryName: { type: String, trim: true, default: '' },
        confirmed:       { type: Boolean, default: false },
        confirmedAt:     { type: Date, default: null },
    },
    grantedAt:        { type: Date, default: null },
    expiresAt:        { type: Date, default: null, index: true },
    withdrawnAt:      { type: Date, default: null },
    withdrawnBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    withdrawalReason: { type: String, trim: true, maxlength: 500, default: '' },
    parentConsentId:  { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmConsentAgreement', default: null, index: true },
    audit: {
        actorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        actorRole:   { type: String, default: '' },
        ipAddress:   { type: String, default: '' },
        userAgent:   { type: String, default: '' },
    },
}, { timestamps: true });

schema.index({ hospitalId: 1, patientId: 1, purpose: 1, createdAt: -1 });
schema.index({ hospitalId: 1, sessionId: 1, status: 1 });

function validateGrantEvidence(doc) {
    if (!doc.termsAccepted || doc.termsAccepted.accepted !== true) {
        throw new Error('Explicit acceptance of ABHA Terms and Conditions is required.');
    }
    const d = doc.declarations || {};
    if (doc.purpose === 'ABHA_CREATION_AADHAAR_OTP') {
        if (!d.aadhaarAuthVoluntary || !d.legacyRecordLinking || !d.healthRecordSharing || !d.anonymizedPublicHealthUse) {
            throw new Error('All mandatory ABHA enrolment declarations must be accepted.');
        }
        if (d.alternateDocumentOptIn === true) {
            throw new Error('Alternate-document declaration must remain unchecked for Aadhaar OTP flow.');
        }
    }
    if (!doc.workerConfirmation || doc.workerConfirmation.confirmed !== true) {
        throw new Error('Healthcare worker confirmation is required before proceeding.');
    }
    if (!doc.beneficiaryConfirmation || doc.beneficiaryConfirmation.confirmed !== true) {
        throw new Error('Beneficiary confirmation is required before proceeding.');
    }
}

schema.post('init', function (doc) {
    doc._initialPatientId = doc.patientId ? String(doc.patientId) : null;
});

schema.post('save', function (doc) {
    doc._initialPatientId = doc.patientId ? String(doc.patientId) : null;
});

// Enforce consent validation and append-only immutability on saves
schema.pre('save', function (next) {
    try {
        if (this.isNew) {
            if (this.status === 'GRANTED') {
                validateGrantEvidence(this);
                if (!this.grantedAt) this.grantedAt = new Date();
                if (!this.termsAccepted.acceptedAt) this.termsAccepted.acceptedAt = this.grantedAt;
            } else if (this.status === 'WITHDRAWN') {
                if (!this.parentConsentId) {
                    throw new Error('WITHDRAWN consent audit entry must reference parentConsentId.');
                }
                if (!this.withdrawnAt) this.withdrawnAt = new Date();
            }
            return next();
        }

        // Existing consent history rows are immutable except linking patientId ONCE from null after pre-registration
        const modified = this.modifiedPaths();
        const allowedPostSavePaths = new Set(['patientId', 'patientModel', 'txnId', 'updatedAt']);
        const forbidden = modified.filter((p) => !allowedPostSavePaths.has(p));
        if (forbidden.length > 0) {
            throw new Error(`AbdmConsentAgreement history is immutable (attempted to modify: ${forbidden.join(', ')}). Create a new event instead.`);
        }
        if (modified.includes('patientId') && this._initialPatientId) {
            throw new Error('AbdmConsentAgreement patientId cannot be reassigned once linked.');
        }
        return next();
    } catch (err) {
        return next(err);
    }
});

function createConsentImmutabilityError(operation = 'mutation') {
    const err = new Error(
        `Direct ${operation} of historical AbdmConsentAgreement records is prohibited. Create a new consent/withdrawal event instead.`
    );
    err.status = 403;
    err.code = 'CONSENT_IMMUTABLE';
    return err;
}

function blockDirectMutation(next) {
    return next(createConsentImmutabilityError('update/delete'));
}

// Block query-level and document-level mutation/deletion paths across Mongoose APIs
schema.pre('findOneAndUpdate', blockDirectMutation);
schema.pre('updateOne', { document: true, query: true }, blockDirectMutation);
schema.pre('updateMany', blockDirectMutation);
schema.pre('replaceOne', blockDirectMutation);
schema.pre('findOneAndReplace', blockDirectMutation);
schema.pre('deleteOne', { document: true, query: true }, blockDirectMutation);
schema.pre('deleteMany', blockDirectMutation);
schema.pre('findOneAndDelete', blockDirectMutation);

// Intercept Model.bulkWrite mutations/deletes while allowing append-only insertOne batches
schema.statics.bulkWrite = async function (ops = [], options = undefined) {
    const operations = Array.isArray(ops) ? ops : [];
    const hasForbiddenMutation = operations.some(
        (op) => op && typeof op === 'object' && (op.updateOne || op.updateMany || op.replaceOne || op.deleteOne || op.deleteMany)
    );
    if (hasForbiddenMutation) {
        throw createConsentImmutabilityError('bulkWrite mutation/deletion');
    }
    return mongoose.Model.bulkWrite.call(this, ops, options);
};

schema.statics.recordGrant = async function (payload) {
    const grantedAt = payload.grantedAt || new Date();
    const defaultExpiry = new Date(grantedAt.getTime() + 180 * 24 * 60 * 60 * 1000);
    const doc = new this({
        ...payload,
        entityType: 'PRIVATE',
        status: 'GRANTED',
        grantedAt,
        expiresAt: payload.expiresAt !== undefined ? payload.expiresAt : defaultExpiry,
    });
    return doc.save();
};

schema.statics.recordWithdrawal = async function ({
    hospitalId,
    parentConsentId,
    withdrawnBy,
    reason = '',
    audit = {},
}) {
    if (!hospitalId || !parentConsentId) {
        throw new Error('hospitalId and parentConsentId are required to record consent withdrawal.');
    }
    const parent = await this.findOne({ _id: parentConsentId, hospitalId }).lean();
    if (!parent) {
        const err = new Error('Parent consent record not found for this tenant.');
        err.status = 404;
        throw err;
    }
    const withdrawal = new this({
        hospitalId: parent.hospitalId,
        clinicType: parent.clinicType,
        patientId: parent.patientId,
        patientModel: parent.patientModel,
        sessionId: parent.sessionId,
        txnId: parent.txnId,
        correlationId: parent.correlationId,
        consentCode: parent.consentCode,
        consentVersion: parent.consentVersion,
        entityType: 'PRIVATE',
        purpose: parent.purpose,
        language: parent.language,
        status: 'WITHDRAWN',
        termsAccepted: parent.termsAccepted,
        declarations: parent.declarations,
        workerConfirmation: parent.workerConfirmation,
        beneficiaryConfirmation: parent.beneficiaryConfirmation,
        grantedAt: parent.grantedAt,
        withdrawnAt: new Date(),
        withdrawnBy: withdrawnBy || null,
        withdrawalReason: String(reason || '').trim().slice(0, 500),
        parentConsentId: parent._id,
        audit: {
            actorUserId: withdrawnBy || null,
            actorRole: audit.actorRole || '',
            ipAddress: audit.ipAddress || '',
            userAgent: audit.userAgent || '',
        },
    });
    return withdrawal.save();
};

schema.statics.hasActiveGrantedConsent = async function ({
    hospitalId,
    patientId = null,
    sessionId = null,
    purpose = 'ABHA_CREATION_AADHAAR_OTP',
}) {
    if (!hospitalId || (!patientId && !sessionId)) return false;
    const match = { hospitalId, purpose };
    if (patientId) match.patientId = patientId;
    else match.sessionId = sessionId;

    const latest = await this.findOne(match).sort({ createdAt: -1 }).lean();
    if (!latest || latest.status !== 'GRANTED') return false;
    if (latest.expiresAt && new Date(latest.expiresAt) <= new Date()) return false;
    const withdrawn = await this.exists({ hospitalId, parentConsentId: latest._id, status: 'WITHDRAWN' });
    return !withdrawn;
};

schema.statics.listHistory = async function ({
    hospitalId,
    patientId = null,
    sessionId = null,
    purpose = null,
    limit = 50,
}) {
    if (!hospitalId || (!patientId && !sessionId)) return [];
    const query = { hospitalId };
    if (patientId) query.patientId = patientId;
    else query.sessionId = sessionId;
    if (purpose) query.purpose = purpose;

    const docs = await this.find(query).sort({ createdAt: -1 }).limit(Math.min(100, Number(limit) || 50)).lean();
    const withdrawnParentIds = new Set(
        docs.filter((d) => d.status === 'WITHDRAWN' && d.parentConsentId).map((d) => String(d.parentConsentId))
    );
    const now = Date.now();
    return docs.map((d) => ({
        consentId: d._id,
        purpose: d.purpose,
        consentCode: d.consentCode,
        consentVersion: d.consentVersion,
        language: d.language,
        status: d.status,
        effectiveStatus: d.status === 'GRANTED'
            ? (withdrawnParentIds.has(String(d._id))
                ? 'WITHDRAWN'
                : (d.expiresAt && new Date(d.expiresAt).getTime() <= now ? 'EXPIRED' : 'ACTIVE'))
            : d.status,
        grantedAt: d.grantedAt,
        expiresAt: d.expiresAt || null,
        withdrawnAt: d.withdrawnAt || null,
        withdrawalReason: d.withdrawalReason || '',
        parentConsentId: d.parentConsentId || null,
        txnId: d.txnId || null,
        createdAt: d.createdAt,
    }));
};

schema.statics.CONSENT_PURPOSES = CONSENT_PURPOSES;
schema.statics.CONSENT_STATUSES = CONSENT_STATUSES;
schema.statics.SUPPORTED_LANGUAGES = SUPPORTED_LANGUAGES;
schema.statics.validateGrantEvidence = validateGrantEvidence;

module.exports = mongoose.models.AbdmConsentAgreement || mongoose.model('AbdmConsentAgreement', schema);
