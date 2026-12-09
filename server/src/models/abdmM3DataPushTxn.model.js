'use strict';
/**
 * abdmM3DataPushTxn.model.js — Master DB encrypted HIU ephemeral ECDH key vault & idempotent HIP push page log.
 *
 * Security rules:
 * - Ephemeral HIU private keys & nonces are ALWAYS encrypted at rest via AbdmLinkToken.encryptToken (AES-256-GCM).
 * - Sensitive fields are stripped from toJSON() / toObject().
 * - Unique compound index on { transactionId, pageNumber } prevents duplicate page ingestion on retry/replay.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const AbdmLinkToken = require('./abdmLinkToken.model');

function redactPushSecrets(_doc, ret) {
    const hasEphemeralPrivateKey = Boolean(ret.ephemeralPrivateKeyEncrypted);
    const hasReceiverNonce = Boolean(ret.receiverNonceEncrypted);
    const hasEncryptedPayload = Boolean(ret.encryptedPayloadVault);
    delete ret.ephemeralPrivateKeyEncrypted;
    delete ret.receiverNonceEncrypted;
    delete ret.encryptedPayloadVault;
    ret.hasEphemeralPrivateKey = hasEphemeralPrivateKey;
    ret.hasReceiverNonce = hasReceiverNonce;
    ret.hasEncryptedPayload = hasEncryptedPayload;
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    healthInfoRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmM3HealthInfoRequest', required: true, index: true },
    transactionId:       { type: String, default: null, trim: true },
    recordType:          { type: String, enum: ['EPHEMERAL_KEY_VAULT', 'DATA_PUSH_PAGE'], default: 'DATA_PUSH_PAGE', required: true },
    // -1 represents the session's ephemeral HIU key vault entry; >= 0 represents pushed HIP pages
    pageNumber:          { type: Number, required: true, default: 0, min: -1 },
    pageCount:           { type: Number, default: 1, min: 1 },
    // HIU ephemeral secrets (AES-256-GCM ciphertext; never plaintext; excluded from default/lean projections)
    ephemeralPublicKeySpkiBase64: { type: String, default: null },
    ephemeralPrivateKeyEncrypted: { type: String, default: null, select: false },
    receiverNonceEncrypted:       { type: String, default: null, select: false },
    // Sender ECDH metadata received on dataPushUrl
    senderKeyMaterial: {
        cryptoAlg:        { type: String, default: null },
        curve:            { type: String, default: null },
        publicKeyValue:   { type: String, default: null },
        keyExpiry:        { type: Date, default: null },
        nonceBase64:      { type: String, default: null },
    },
    entryCount:            { type: Number, default: 0, min: 0 },
    pushRequestId:         { type: String, default: null, trim: true },
    payloadChecksumSha256: { type: String, default: null, trim: true },
    encryptedPayloadVault: { type: String, default: null, select: false },
    decryptionStatus: {
        type: String,
        enum: ['AWAITING_PUSH', 'STAGED_UNVERIFIED', 'RECEIVED', 'DECRYPTED', 'PARTIAL', 'FAILED', 'PURGED'],
        default: 'STAGED_UNVERIFIED',
        index: true,
    },
    processingError:       { type: String, default: null, trim: true },
    processedAt:           { type: Date, default: null },
    expiresAt:             { type: Date, default: () => new Date(Date.now() + 72 * 60 * 60 * 1000) },
}, {
    timestamps: true,
    toJSON: { transform: redactPushSecrets },
    toObject: { transform: redactPushSecrets },
});

schema.pre('validate', function validatePushTxnInvariants(next) {
    if (typeof this.transactionId === 'string' && !this.transactionId.trim()) {
        this.transactionId = null;
    }
    if (typeof this.pushRequestId === 'string' && !this.pushRequestId.trim()) {
        this.pushRequestId = null;
    }
    if (this.recordType === 'EPHEMERAL_KEY_VAULT' && this.pageNumber !== -1) {
        return next(new Error('EPHEMERAL_KEY_VAULT entry must use pageNumber -1'));
    }
    if (this.recordType === 'DATA_PUSH_PAGE') {
        if (!Number.isInteger(this.pageNumber) || this.pageNumber < 0) {
            return next(new Error('DATA_PUSH_PAGE entry must use non-negative integer pageNumber'));
        }
        if (Number.isInteger(this.pageCount) && this.pageNumber >= this.pageCount) {
            return next(new Error('DATA_PUSH_PAGE pageNumber must be strictly less than pageCount'));
        }
    }
    return next();
});

// Idempotency guarantee for incoming data push retries on page 0..N and vault entry -1
schema.index(
    { transactionId: 1, pageNumber: 1 },
    {
        unique: true,
        partialFilterExpression: { transactionId: { $type: 'string' }, pageNumber: { $type: 'number' } },
    }
);
// Prevent REQUEST-ID replay across pages or modified payloads within a transaction
schema.index(
    { transactionId: 1, pushRequestId: 1 },
    {
        unique: true,
        partialFilterExpression: { transactionId: { $type: 'string' }, pushRequestId: { $type: 'string' } },
    }
);
// Ensure at most one EPHEMERAL_KEY_VAULT record per HealthInfoRequest
schema.index(
    { healthInfoRequestId: 1, recordType: 1 },
    {
        unique: true,
        partialFilterExpression: { recordType: 'EPHEMERAL_KEY_VAULT' },
    }
);
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

schema.methods.setEphemeralSecrets = function setEphemeralSecrets({ publicKeySpkiBase64, privateKeyPlain, receiverNonceBase64 }) {
    if (!privateKeyPlain || !receiverNonceBase64) {
        throw new Error('privateKeyPlain and receiverNonceBase64 are required');
    }
    this.recordType = 'EPHEMERAL_KEY_VAULT';
    this.pageNumber = -1;
    this.ephemeralPublicKeySpkiBase64 = publicKeySpkiBase64 ? String(publicKeySpkiBase64).trim() : null;
    this.ephemeralPrivateKeyEncrypted = AbdmLinkToken.encryptToken(String(privateKeyPlain));
    this.receiverNonceEncrypted = AbdmLinkToken.encryptToken(String(receiverNonceBase64));
};

schema.methods.getDecryptedEphemeralSecrets = function getDecryptedEphemeralSecrets() {
    if (!this.ephemeralPrivateKeyEncrypted || !this.receiverNonceEncrypted) return null;
    if (this.expiresAt && new Date(this.expiresAt).getTime() <= Date.now()) return null;
    const privateKeyPlain = AbdmLinkToken.decryptToken(this.ephemeralPrivateKeyEncrypted);
    const receiverNonceBase64 = AbdmLinkToken.decryptToken(this.receiverNonceEncrypted);
    if (!privateKeyPlain || !receiverNonceBase64) return null;
    return { privateKeyPlain, receiverNonceBase64 };
};

schema.methods.setEncryptedPushPayload = function setEncryptedPushPayload(payloadObjOrString) {
    const raw = typeof payloadObjOrString === 'string'
        ? payloadObjOrString
        : JSON.stringify(payloadObjOrString || {});
    this.payloadChecksumSha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
    this.encryptedPayloadVault = AbdmLinkToken.encryptToken(raw);
};

schema.methods.bindExpiresAtToDataEraseAt = function bindExpiresAtToDataEraseAt(dataEraseAt, { fallbackHours = 72, now = new Date() } = {}) {
    const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
    const maxDefaultMs = nowMs + Math.max(1, Number(fallbackHours || 72)) * 60 * 60 * 1000;
    const eraseMs = dataEraseAt ? new Date(dataEraseAt).getTime() : NaN;
    const boundedMs = Number.isFinite(eraseMs) ? Math.min(maxDefaultMs, eraseMs) : maxDefaultMs;
    this.expiresAt = new Date(boundedMs);
    return this.expiresAt;
};

schema.methods.purgeSensitiveMaterial = function purgeSensitiveMaterial() {
    this.ephemeralPrivateKeyEncrypted = null;
    this.receiverNonceEncrypted = null;
    this.encryptedPayloadVault = null;
    this.decryptionStatus = 'PURGED';
};

schema.statics.findOneWithSecrets = function findOneWithSecrets(filter = {}) {
    if (!filter || !filter.hospitalId) {
        throw new Error('hospitalId filter is required for tenant-isolated data-push vault lookup');
    }
    return this.findOne(filter).select('+ephemeralPrivateKeyEncrypted +receiverNonceEncrypted +encryptedPayloadVault');
};

module.exports = mongoose.models.AbdmM3DataPushTxn || mongoose.model('AbdmM3DataPushTxn', schema);
