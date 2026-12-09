'use strict';
/**
 * abdmM3AuditEvent.model.js — Append-only, immutable Master DB audit log for all ABDM M3 HIU events.
 *
 * Mirrors AbdmConsentAgreement immutability hooks:
 * - Metadata is recursively scrubbed to guarantee zero OTP, Aadhaar, privateKey, token, or PHI leakage.
 * - Pre-hooks and bulkWrite wrapper block update/delete mutations fail-closed.
 */
const mongoose = require('mongoose');
const { AUDIT_OUTCOMES, PATIENT_MODELS } = require('../modules/abdm/m3/m3.validation');

const FORBIDDEN_METADATA_KEY_RE = /(otp|aadhaar|aadhar|abha|abhanum|abhaaddr|mobile|phone|contact|dob|birth|patientname|fullname|address|email|privatekey|sharedsecret|aeskey|keymaterial|nonce|secret|password|token|authorization|fhir|bundle|composition|decrypted|plaintext|rawpayload|ciphertext|signature)/i;

function sanitizeAuditString(raw, maxLen = 300) {
    return String(raw || '')
        .replace(/-----BEGIN [^-]*KEY-----[\s\S]*?-----END [^-]*KEY-----/gi, '[REDACTED_PEM_KEY]')
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/"(clientSecret|client_secret|secret|password|privateKey|private_key|sharedSecret|shared_secret|aesKey|accessToken|access_token|refreshToken|refresh_token|apiKey|api_key|encryptedPayload|decryptedData)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
        .replace(/\b(clientSecret|client_secret|secret|password|privateKey|private_key|sharedSecret|shared_secret|aesKey|accessToken|access_token|refreshToken|refresh_token|apiKey|api_key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1=[REDACTED]')
        .replace(/[A-Za-z0-9._-]+@(?:sbx|abdm)\b/gi, '[REDACTED_ABHA_ADDR]')
        .replace(/\b\d{2}-\d{4}-\d{4}-\d{4}\b/g, '[REDACTED_ABHA_NUM]')
        .replace(/\b\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g, '[REDACTED_ID]')
        .replace(/(?:\+91[-\s]?)?[6-9]\d{9}\b/g, '[REDACTED_MOBILE]')
        .trim()
        .slice(0, maxLen);
}

function sanitizeAuditMetadata(input, depth = 0) {
    if (input === null || input === undefined) return undefined;
    if (typeof input === 'string') return sanitizeAuditString(input, 300);
    if (typeof input === 'number' || typeof input === 'boolean') return input;
    if (input instanceof Date) return input.toISOString();
    if (mongoose.Types.ObjectId.isValid(input) && (input._bsontype === 'ObjectId' || input instanceof mongoose.Types.ObjectId)) {
        return String(input);
    }
    if (depth >= 4) return '[DEPTH_REDACTED]';
    if (Array.isArray(input)) {
        return input.slice(0, 20).map((item) => sanitizeAuditMetadata(item, depth + 1)).filter((v) => v !== undefined);
    }
    if (typeof input === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(input)) {
            if (FORBIDDEN_METADATA_KEY_RE.test(k)) {
                out[k] = '[REDACTED]';
                continue;
            }
            const clean = sanitizeAuditMetadata(v, depth + 1);
            if (clean !== undefined) out[k] = clean;
        }
        return out;
    }
    return undefined;
}

const schema = new mongoose.Schema({
    hospitalId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    actorUserId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorRole:        { type: String, default: '', trim: true },
    patientId:        { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:     { type: String, enum: PATIENT_MODELS, default: 'User' },
    action:           { type: String, required: true, trim: true, index: true },
    consentRequestId: { type: String, default: null, trim: true },
    consentId:        { type: String, default: null, trim: true },
    transactionId:    { type: String, default: null, trim: true },
    outcome:          { type: String, enum: AUDIT_OUTCOMES, required: true, default: 'SUCCESS' },
    reason:           { type: String, default: '', trim: true, maxlength: 500 },
    metadata:         { type: mongoose.Schema.Types.Mixed, default: {} },
    occurredAt:       { type: Date, default: Date.now, index: true },
}, {
    timestamps: false,
});

schema.index({ hospitalId: 1, occurredAt: -1 });
schema.index({ hospitalId: 1, patientId: 1, occurredAt: -1 });

function createAuditImmutabilityError(operation = 'mutation') {
    const err = new Error(`Direct ${operation} of append-only AbdmM3AuditEvent records is prohibited.`);
    err.status = 403;
    err.code = 'AUDIT_IMMUTABLE';
    return err;
}

function blockDirectAuditMutation(next) {
    return next(createAuditImmutabilityError('update/delete'));
}

schema.pre('save', function enforceAppendOnlyAudit(next) {
    if (!this.isNew) {
        return next(createAuditImmutabilityError('save update'));
    }
    this.reason = sanitizeAuditString(this.reason, 500);
    this.metadata = sanitizeAuditMetadata(this.metadata) || {};
    return next();
});

schema.pre('findOneAndUpdate', blockDirectAuditMutation);
schema.pre('updateOne', { document: true, query: true }, blockDirectAuditMutation);
schema.pre('updateMany', blockDirectAuditMutation);
schema.pre('replaceOne', blockDirectAuditMutation);
schema.pre('findOneAndReplace', blockDirectAuditMutation);
schema.pre('deleteOne', { document: true, query: true }, blockDirectAuditMutation);
schema.pre('deleteMany', blockDirectAuditMutation);
schema.pre('findOneAndDelete', blockDirectAuditMutation);

schema.statics.bulkWrite = async function bulkWrite(ops = [], options = undefined) {
    const operations = Array.isArray(ops) ? ops : [];
    const hasMutation = operations.some(
        (op) => op && typeof op === 'object' && (op.updateOne || op.updateMany || op.replaceOne || op.deleteOne || op.deleteMany)
    );
    if (hasMutation) {
        throw createAuditImmutabilityError('bulkWrite mutation/deletion');
    }
    return mongoose.Model.bulkWrite.call(this, ops, options);
};

schema.statics.sanitizeAuditString = sanitizeAuditString;
schema.statics.sanitizeAuditMetadata = sanitizeAuditMetadata;

schema.statics.recordEvent = async function recordEvent(payload = {}) {
    if (!payload.hospitalId || !payload.action) {
        throw new Error('hospitalId and action are required to record an AbdmM3AuditEvent');
    }
    const doc = new this({
        ...payload,
        reason: sanitizeAuditString(payload.reason, 500),
        metadata: sanitizeAuditMetadata(payload.metadata) || {},
        occurredAt: payload.occurredAt || new Date(),
    });
    return doc.save();
};

module.exports = mongoose.models.AbdmM3AuditEvent || mongoose.model('AbdmM3AuditEvent', schema);
