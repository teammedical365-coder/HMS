'use strict';
const mongoose = require('mongoose');
const crypto = require('crypto');
const AbdmLinkToken = require('../abdmLinkToken.model');

// HIE-CM v3 official link token validity is 6 months (180 days)
const DEFAULT_LINK_TOKEN_TTL_DAYS = 180;
const DEFAULT_LINK_TOKEN_TTL_MS = DEFAULT_LINK_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
const DEFAULT_PENDING_WINDOW_MS = 2 * 60 * 1000; // 120s duplicate/callback wait window
const CURRENT_ENCRYPTION_VERSION = 'v2';

const {
    encryptToken,
    decryptToken,
    validateEncryptionConfig,
    validateEncryptionKey,
    AbdmEncryptionConfigError,
} = AbdmLinkToken;

const hipLinkTokenSchema = new mongoose.Schema({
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
    abhaNumber: {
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
    requestId: {
        type: String,
        trim: true,
        default: null,
    },
    pendingRequestIds: {
        type: [String],
        default: [],
    },
    activeRequestStartedAt: {
        type: Date,
        default: null,
    },
    lastRequestAttemptAt: {
        type: Date,
        default: null,
    },
    ambiguousTimeout: {
        type: Boolean,
        default: false,
    },
    tokenHash: {
        type: String,
        default: null,
    },
    tokenEncrypted: {
        type: String,
        default: null,
    },
    encryptionVersion: {
        type: String,
        default: CURRENT_ENCRYPTION_VERSION,
    },
    status: {
        type: String,
        enum: ['PENDING', 'READY', 'FAILED', 'REVOKED', 'EXPIRED'],
        default: 'PENDING',
    },
    issuedAt: {
        type: Date,
        default: null,
    },
    expiresAt: {
        type: Date,
        default: function () {
            const issued = this && this.issuedAt ? new Date(this.issuedAt) : null;
            if (!issued || Number.isNaN(issued.getTime())) {
                return null;
            }
            return new Date(issued.getTime() + DEFAULT_LINK_TOKEN_TTL_MS);
        },
    },
    lastUsedAt: {
        type: Date,
        default: null,
    },
    revokedAt: {
        type: Date,
        default: null,
    },
    expiredAt: {
        type: Date,
        default: null,
    },
    error: {
        type: new mongoose.Schema({
            code: { type: String, default: null },
            message: { type: String, default: null },
        }, { _id: false }),
        default: () => ({}),
    },
}, { timestamps: true });

hipLinkTokenSchema.index({ hospitalId: 1, abhaAddress: 1, status: 1 });
hipLinkTokenSchema.index({ hospitalId: 1, patientId: 1, patientModel: 1 });
hipLinkTokenSchema.index({ requestId: 1 });
hipLinkTokenSchema.index({ hospitalId: 1, pendingRequestIds: 1 });

hipLinkTokenSchema.pre('validate', function (next) {
    if (this && this.issuedAt && !this.expiresAt) {
        this.expiresAt = new Date(new Date(this.issuedAt).getTime() + DEFAULT_LINK_TOKEN_TTL_MS);
    }
    next();
});

hipLinkTokenSchema.methods.isExpired = function (nowMs = Date.now()) {
    if (this.status === 'EXPIRED') return true;
    if (this.status === 'READY' && this.expiresAt) {
        const expMs = new Date(this.expiresAt).getTime();
        if (!Number.isNaN(expMs) && expMs <= nowMs) return true;
    }
    return false;
};

hipLinkTokenSchema.methods.isPendingActive = function (windowMs = DEFAULT_PENDING_WINDOW_MS, nowMs = Date.now()) {
    if (this.status !== 'PENDING') return false;
    const startedRaw = this.activeRequestStartedAt || this.lastRequestAttemptAt || this.updatedAt || this.createdAt;
    if (!startedRaw) return true;
    const startedMs = new Date(startedRaw).getTime();
    if (Number.isNaN(startedMs)) return true;
    const elapsed = nowMs - startedMs;
    return elapsed >= 0 && elapsed < windowMs;
};

hipLinkTokenSchema.methods.isUsable = function () {
    if (this.status !== 'READY' || !this.tokenEncrypted) return false;
    if (this.expiresAt && new Date(this.expiresAt).getTime() <= Date.now()) return false;
    return true;
};

hipLinkTokenSchema.methods.encryptLinkToken = function (plainToken, options = {}) {
    if (!plainToken || typeof plainToken !== 'string' || !plainToken.trim()) {
        throw new Error('Link token plaintext is required for encryption');
    }
    const clean = plainToken.trim();
    const issuedAt = options.issuedAt ? new Date(options.issuedAt) : new Date();
    const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : DEFAULT_LINK_TOKEN_TTL_MS;

    const ciphertext = encryptToken(clean);
    this.tokenHash = crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
    this.tokenEncrypted = ciphertext;
    this.encryptionVersion = CURRENT_ENCRYPTION_VERSION;
    this.status = 'READY';
    this.issuedAt = issuedAt;
    this.expiresAt = options.expiresAt ? new Date(options.expiresAt) : new Date(issuedAt.getTime() + ttlMs);
    this.revokedAt = null;
    this.expiredAt = null;
    this.activeRequestStartedAt = null;
    this.ambiguousTimeout = false;
    this.error = { code: null, message: null };
    return this;
};

hipLinkTokenSchema.methods.decryptLinkToken = function () {
    if (!this.isUsable()) return null;
    return decryptToken(this.tokenEncrypted);
};

hipLinkTokenSchema.set('toJSON', {
    transform(_doc, ret) {
        delete ret.tokenEncrypted;
        delete ret.tokenHash;
        return ret;
    },
});

hipLinkTokenSchema.statics.DEFAULT_LINK_TOKEN_TTL_DAYS = DEFAULT_LINK_TOKEN_TTL_DAYS;
hipLinkTokenSchema.statics.DEFAULT_LINK_TOKEN_TTL_MS = DEFAULT_LINK_TOKEN_TTL_MS;
hipLinkTokenSchema.statics.DEFAULT_PENDING_WINDOW_MS = DEFAULT_PENDING_WINDOW_MS;
hipLinkTokenSchema.statics.encryptToken = encryptToken;
hipLinkTokenSchema.statics.decryptToken = decryptToken;
hipLinkTokenSchema.statics.validateEncryptionConfig = validateEncryptionConfig;
hipLinkTokenSchema.statics.validateEncryptionKey = validateEncryptionKey;
hipLinkTokenSchema.statics.AbdmEncryptionConfigError = AbdmEncryptionConfigError;

module.exports = mongoose.models.HipLinkToken || mongoose.model('HipLinkToken', hipLinkTokenSchema);
