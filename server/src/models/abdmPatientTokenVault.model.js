'use strict';
/**
 * abdmPatientTokenVault.model.js — Long-lived Master DB encrypted vault for verified ABHA session tokens.
 *
 * Why separate from AbdmTxn:
 * - AbdmTxn is an ephemeral OTP ceremony record with a strict 35-minute TTL index.
 * - ABDM PHR/ABHA refresh tokens (R-tokens) are valid for 15 days (`refreshExpiresIn = 1296000`).
 * - Storing encrypted R/X tokens here (uniquely scoped by `hospitalId + patientId`) decouples
 *   35-minute OTP transaction expiry from 15-day patient session token lifetime while
 *   keeping AbdmTxn TTL untouched and keeping HIP linkToken (`AbdmLinkToken`) state independent.
 * - Uses AbdmLinkToken AES-256-GCM encryption at rest; never exposes ciphertexts in JSON output.
 */
const mongoose = require('mongoose');
const AbdmLinkToken = require('./abdmLinkToken.model');

const DEFAULT_X_TTL_SEC = 1800;     // 30 minutes fallback if expiresIn omitted
const DEFAULT_R_TTL_SEC = 1296000;  // 15 days (15 * 24 * 60 * 60)

function redactVaultSecrets(_doc, ret) {
    const hasX = Boolean(ret.encryptedXToken);
    const hasR = Boolean(ret.encryptedRToken);
    const hasT = Boolean(ret.encryptedTToken);
    delete ret.encryptedXToken;
    delete ret.encryptedRToken;
    delete ret.encryptedTToken;
    ret.hasXToken = hasX;
    ret.hasRToken = hasR;
    ret.hasTToken = hasT;
    return ret;
}

const schema = new mongoose.Schema({
    hospitalId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    clinicType:        { type: String, enum: ['hospital', 'clinic'], default: 'hospital' },
    patientId:         { type: mongoose.Schema.Types.ObjectId, refPath: 'patientModel', required: true, index: true },
    patientModel:      { type: String, enum: ['User', 'ClinicPatient'], default: 'User' },
    flow:              { type: String, default: 'LOGIN', trim: true },
    txnId:             { type: String, default: null, trim: true },
    encryptedXToken:   { type: String, default: null, select: false },
    encryptedRToken:   { type: String, default: null, select: false },
    encryptedTToken:   { type: String, default: null, select: false },
    xTokenExpiresAt:   { type: Date, default: null },
    rTokenExpiresAt:   { type: Date, default: null },
    tokenScope:        { type: [String], default: [] },
    encryptionVersion: { type: Number, default: 2 },
    lastVerifiedAt:    { type: Date, default: Date.now },
    lastRefreshedAt:   { type: Date, default: null },
    expiresAt:         { type: Date, required: true },
}, {
    timestamps: true,
    toJSON: { transform: redactVaultSecrets },
    toObject: { transform: redactVaultSecrets },
});

schema.index({ hospitalId: 1, patientId: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

schema.methods.isExpired = function isExpired(now = new Date()) {
    const checkNow = now instanceof Date ? now : new Date(now);
    const xValid = Boolean(this.encryptedXToken && (!this.xTokenExpiresAt || new Date(this.xTokenExpiresAt).getTime() > checkNow.getTime()));
    const rValid = Boolean(this.encryptedRToken && this.rTokenExpiresAt && new Date(this.rTokenExpiresAt).getTime() > checkNow.getTime());
    if (xValid || rValid) return false;
    return true;
};

schema.methods.hasValidToken = function hasValidToken(now = new Date()) {
    return !this.isExpired(now);
};

schema.methods.setTemporaryTokens = function setTemporaryTokens({
    token = null,
    xToken = null,
    refreshToken = null,
    rToken = null,
    tToken = null,
    expiresIn = DEFAULT_X_TTL_SEC,
    refreshExpiresIn = DEFAULT_R_TTL_SEC,
    preserveExistingRExpiry = false,
    scope = null,
    flow = null,
    txnId = null,
} = {}, now = new Date()) {
    const checkNow = now instanceof Date ? now : new Date(now);
    const nowMs = checkNow.getTime();
    const rawX = xToken || token || null;
    const rawR = rToken || refreshToken || null;
    const rawT = tToken || null;

    if (rawX) {
        this.encryptedXToken = AbdmLinkToken.encryptToken(rawX);
        const xSec = Math.max(60, Number(expiresIn) || DEFAULT_X_TTL_SEC);
        this.xTokenExpiresAt = new Date(nowMs + xSec * 1000);
    }
    if (rawR) {
        this.encryptedRToken = AbdmLinkToken.encryptToken(rawR);
        if (!preserveExistingRExpiry || !this.rTokenExpiresAt || new Date(this.rTokenExpiresAt).getTime() <= nowMs) {
            const rSec = Math.max(60, Number(refreshExpiresIn) || DEFAULT_R_TTL_SEC);
            this.rTokenExpiresAt = new Date(nowMs + rSec * 1000);
        }
    }
    if (rawT) {
        this.encryptedTToken = AbdmLinkToken.encryptToken(rawT);
    }
    if (Array.isArray(scope)) {
        this.tokenScope = scope.map((s) => String(s));
    }
    if (flow) this.flow = String(flow);
    if (txnId) this.txnId = String(txnId);
    this.encryptionVersion = 2;

    const candidateTimes = [];
    if (this.xTokenExpiresAt) candidateTimes.push(new Date(this.xTokenExpiresAt).getTime());
    if (this.rTokenExpiresAt) candidateTimes.push(new Date(this.rTokenExpiresAt).getTime());
    const maxExpMs = candidateTimes.length > 0 ? Math.max(...candidateTimes) : (nowMs + DEFAULT_X_TTL_SEC * 1000);
    this.expiresAt = new Date(Math.max(maxExpMs, nowMs + 60 * 1000));
};

schema.methods.getTemporaryToken = function getTemporaryToken(kind = 'x', now = new Date()) {
    const checkNow = now instanceof Date ? now : new Date(now);
    const k = String(kind || 'x').toLowerCase();
    if (k === 'x') {
        if (!this.encryptedXToken) return null;
        if (this.xTokenExpiresAt && new Date(this.xTokenExpiresAt).getTime() <= checkNow.getTime()) {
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
        if (this.rTokenExpiresAt && new Date(this.rTokenExpiresAt).getTime() <= checkNow.getTime()) {
            const err = new Error('ABDM refresh R-token expired');
            err.status = 401;
            err.code = 'ABDM_R_TOKEN_EXPIRED';
            throw err;
        }
        const plain = AbdmLinkToken.decryptToken(this.encryptedRToken);
        if (!plain) {
            const err = new Error('Unable to decrypt stored ABDM refresh R-token');
            err.status = 500;
            throw err;
        }
        return plain;
    }
    if (k === 't') {
        if (!this.encryptedTToken) return null;
        if (this.isExpired(checkNow)) {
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

schema.methods.clearTemporaryTokens = function clearTemporaryTokens() {
    this.encryptedXToken = null;
    this.encryptedRToken = null;
    this.encryptedTToken = null;
    this.xTokenExpiresAt = null;
    this.rTokenExpiresAt = null;
    this.tokenScope = [];
};

schema.statics.DEFAULT_R_TTL_SEC = DEFAULT_R_TTL_SEC;
schema.statics.DEFAULT_X_TTL_SEC = DEFAULT_X_TTL_SEC;

schema.statics.purgeExpiredTokens = async function purgeExpiredTokens(now = new Date()) {
    const checkNow = now instanceof Date ? now : new Date(now);
    const res = await this.deleteMany({ expiresAt: { $lte: checkNow } });
    return { deletedCount: (res && res.deletedCount) || 0 };
};

module.exports = mongoose.models.AbdmPatientTokenVault || mongoose.model('AbdmPatientTokenVault', schema);
