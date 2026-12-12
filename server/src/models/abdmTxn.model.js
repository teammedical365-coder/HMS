'use strict';
const mongoose = require('mongoose');
const AbdmLinkToken = require('./abdmLinkToken.model');

const ABDM_TXN_FLOWS = [
    'ENROL',
    'ENROL_MOBILE',
    'ENROL_EMAIL',
    'LOGIN',
    'LOGIN_AADHAAR',
    'LOGIN_MOBILE',
    'LOGIN_PHR',
    'SEARCH_MOBILE',
    'UPDATE_MOBILE',
    'LINK',
];

const ABDM_TXN_STATUSES = [
    'ACTIVE',
    'PROCESSING',
    'VERIFIED',
    'CONSUMED',
    'LOCKED',
    'EXPIRED',
    'FAILED',
];

// Short-lived server-side record of WHO started an ABDM transaction, preventing
// replay across patients/users/tenants, concurrent OTP brute-force, resend abuse,
// and plaintext leakage of temporary X/R/T tokens.
const schema = new mongoose.Schema({
    txnId:               { type: String, required: true },
    sessionId:           { type: String, default: null, index: true },
    correlationId:       { type: String, default: null, index: true },
    flow:                { type: String, enum: ABDM_TXN_FLOWS, required: true },
    hospitalId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true },
    clinicType:          { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    // Nullable ONLY during pre-registration ABHA flows before Patient ID is saved
    patientId:           { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', default: null },
    patientModel:        { type: String, enum: ['User', 'ClinicPatient'], default: 'User' },
    userId:              { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    consentAgreementId:  { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmConsentAgreement', default: null },

    // OTP & Resend Abuse Protection
    otpHash:             { type: String, default: null }, // LINK flow only (stripped from JSON)
    status:              { type: String, enum: ABDM_TXN_STATUSES, default: 'ACTIVE' },
    attempts:            { type: Number, default: 0 },
    maxAttempts:         { type: Number, default: 5 },
    resendCount:         { type: Number, default: 0 },
    maxResends:          { type: Number, default: 2 },
    resendLockedUntil:   { type: Date, default: null },
    lockedUntil:         { type: Date, default: null },
    expiresAt:           { type: Date, default: () => new Date(Date.now() + 15 * 60 * 1000) },
    lastOtpSentAt:       { type: Date, default: Date.now },
    verifiedAt:          { type: Date, default: null },
    consumedAt:          { type: Date, default: null },
    processingStartedAt: { type: Date, default: null },

    // Encrypted Temporary User Token Vault (AES-256-GCM via AbdmLinkToken, never serialized to client)
    encryptedXToken:     { type: String, default: null },
    encryptedRToken:     { type: String, default: null },
    encryptedTToken:     { type: String, default: null },
    xTokenExpiresAt:     { type: Date, default: null },
    rTokenExpiresAt:     { type: Date, default: null },
    tokenScope:          { type: [String], default: [] },

    // Sanitized error diagnostic metadata (no Aadhaar, OTPs, or tokens)
    sanitizedError: {
        code:    { type: String, default: null },
        message: { type: String, default: null },
        at:      { type: Date, default: null },
    },

    meta:                { type: mongoose.Schema.Types.Mixed, default: {} },
    // Temporary transaction records auto-expire via Mongo TTL after 35 minutes (preserves 30-min resend lockouts; never deletes Patient records)
    createdAt:           { type: Date, default: Date.now, expires: 35 * 60 },
}, { timestamps: true });

schema.index({ txnId: 1, flow: 1 }, { unique: true });
schema.index({ hospitalId: 1, patientId: 1, flow: 1, lastOtpSentAt: -1 });
schema.index({ hospitalId: 1, sessionId: 1, flow: 1 });
schema.index({ hospitalId: 1, userId: 1, flow: 1, lastOtpSentAt: -1 });

function redactSensitiveFields(_doc, ret) {
    delete ret.otpHash;
    delete ret.encryptedXToken;
    delete ret.encryptedRToken;
    delete ret.encryptedTToken;
    return ret;
}

schema.set('toJSON', { transform: redactSensitiveFields });
schema.set('toObject', { transform: redactSensitiveFields });

schema.methods.isExpired = function (now = new Date()) {
    return Boolean(this.expiresAt && new Date(this.expiresAt).getTime() <= now.getTime());
};

/**
 * Encrypts and stores short-lived ABDM X-token / R-token / T-token server-side.
 * Fail-closed: throws if ABDM_TOKEN_ENCRYPTION_KEY is missing or invalid.
 */
schema.methods.setTemporaryTokens = function ({
    token = null,
    xToken = null,
    refreshToken = null,
    rToken = null,
    tToken = null,
    expiresIn = 1800,
    refreshExpiresIn = 1296000,
    preserveExistingRExpiry = false,
    scope = null,
} = {}) {
    const rawX = xToken || token || null;
    const rawR = rToken || refreshToken || null;
    const rawT = tToken || null;
    const nowMs = Date.now();

    if (rawX) {
        this.encryptedXToken = AbdmLinkToken.encryptToken(rawX);
        const sec = Math.max(30, Number(expiresIn) || 1800);
        this.xTokenExpiresAt = new Date(nowMs + sec * 1000);
    }
    if (rawR) {
        this.encryptedRToken = AbdmLinkToken.encryptToken(rawR);
        if (!preserveExistingRExpiry || !this.rTokenExpiresAt || new Date(this.rTokenExpiresAt).getTime() <= nowMs) {
            const rSec = Math.max(60, Number(refreshExpiresIn) || 1296000);
            this.rTokenExpiresAt = new Date(nowMs + rSec * 1000);
        }
    }
    if (rawT) {
        this.encryptedTToken = AbdmLinkToken.encryptToken(rawT);
    }
    if (Array.isArray(scope)) {
        this.tokenScope = scope.map((s) => String(s));
    }
};

/**
 * Decrypts temporary server-side token strictly after validating expiry.
 * Throws explicit error when expired or tampered; returns null when absent.
 */
schema.methods.getTemporaryToken = function (kind = 'x', now = new Date()) {
    const k = String(kind || 'x').toLowerCase();
    if (k === 'x') {
        if (!this.encryptedXToken) return null;
        if (this.xTokenExpiresAt && new Date(this.xTokenExpiresAt).getTime() <= now.getTime()) {
            const err = new Error('ABDM temporary X-token expired');
            err.status = 401;
            err.code = 'ABDM_X_TOKEN_EXPIRED';
            throw err;
        }
        const plain = AbdmLinkToken.decryptToken(this.encryptedXToken);
        if (!plain) {
            const err = new Error('Unable to decrypt stored ABDM temporary X-token');
            err.status = 500;
            throw err;
        }
        return plain;
    }
    if (k === 'r') {
        if (!this.encryptedRToken) return null;
        if (this.rTokenExpiresAt && new Date(this.rTokenExpiresAt).getTime() <= now.getTime()) {
            const err = new Error('ABDM temporary R-token expired');
            err.status = 401;
            err.code = 'ABDM_R_TOKEN_EXPIRED';
            throw err;
        }
        const plain = AbdmLinkToken.decryptToken(this.encryptedRToken);
        if (!plain) {
            const err = new Error('Unable to decrypt stored ABDM temporary R-token');
            err.status = 500;
            throw err;
        }
        return plain;
    }
    if (k === 't') {
        if (!this.encryptedTToken) return null;
        if (this.isExpired(now)) {
            const err = new Error('ABDM temporary T-token expired');
            err.status = 401;
            err.code = 'ABDM_T_TOKEN_EXPIRED';
            throw err;
        }
        const plain = AbdmLinkToken.decryptToken(this.encryptedTToken);
        if (!plain) {
            const err = new Error('Unable to decrypt stored ABDM temporary T-token');
            err.status = 500;
            throw err;
        }
        return plain;
    }
    throw new Error(`Unsupported temporary token kind: ${kind}`);
};

schema.methods.clearTemporaryTokens = function () {
    this.encryptedXToken = null;
    this.encryptedRToken = null;
    this.encryptedTToken = null;
    this.xTokenExpiresAt = null;
    this.rTokenExpiresAt = null;
    this.tokenScope = [];
};

schema.methods.recordSanitizedError = function ({ code = null, message = '' } = {}) {
    const safeMsg = String(message || '')
        .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
        .replace(/\b\d{12}\b/g, '[REDACTED_ID]')
        .slice(0, 300);
    this.sanitizedError = {
        code: code ? String(code).slice(0, 64) : null,
        message: safeMsg || null,
        at: new Date(),
    };
};

schema.statics.ABDM_TXN_FLOWS = ABDM_TXN_FLOWS;
schema.statics.ABDM_TXN_STATUSES = ABDM_TXN_STATUSES;

module.exports = mongoose.models.AbdmTxn || mongoose.model('AbdmTxn', schema);
