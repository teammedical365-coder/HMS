'use strict';
const mongoose = require('mongoose');

/**
 * AbdmOtpQuota — Atomic tenant + flow + patient/session OTP cooldown, resend-cap,
 * and 30-minute lockout tracker.
 *
 * Scoped independently of `txnId` so starting new transactions via `/start` or swapping
 * `txnId` cannot bypass the M1 60s cooldown, max 2 resends, or 30-minute lockout.
 * Stores ZERO Aadhaar numbers, OTP values, or ABDM tokens.
 */
const schema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
    },
    flow: {
        type: String,
        required: true,
        trim: true,
        uppercase: true,
    },
    scopeKey: {
        type: String,
        required: true,
        trim: true,
    },
    sendCount: {
        type: Number,
        default: 0,
    },
    previousSendCount: {
        type: Number,
        default: 0,
    },
    lastOtpSentAt: {
        type: Date,
        default: null,
    },
    previousLastOtpSentAt: {
        type: Date,
        default: null,
    },
    windowStartedAt: {
        type: Date,
        default: Date.now,
    },
    previousWindowStartedAt: {
        type: Date,
        default: null,
    },
    sendingLockUntil: {
        type: Date,
        default: null,
    },
    resendLockedUntil: {
        type: Date,
        default: null,
    },
    lastTxnId: {
        type: String,
        default: null,
    },
    expiresAt: {
        type: Date,
        default: () => new Date(Date.now() + 75 * 60 * 1000),
    },
}, { timestamps: true });

schema.index({ hospitalId: 1, flow: 1, scopeKey: 1 }, { unique: true });
// TTL derived from sliding expiresAt (refreshed on window reuse and extended beyond active 30m+30m lockouts)
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AbdmOtpQuota || mongoose.model('AbdmOtpQuota', schema);
