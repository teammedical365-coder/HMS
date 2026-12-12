'use strict';
/**
 * abdmWorkerLock.model.js — MongoDB-backed distributed lease lock for cluster-safe scheduled ABDM workers.
 * Ensures only one PM2 / worker instance executes sweeps like M3 expired-record purging at a time
 * when Redis is not configured or as a shared database lock across instances.
 */
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    _id:         { type: String, required: true, trim: true },
    ownerId:     { type: String, required: true, trim: true },
    lockedAt:    { type: Date, required: true },
    lockedUntil: { type: Date, required: true },
    expiresAt:   { type: Date, required: true },
}, {
    timestamps: false,
    versionKey: false,
});

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

schema.statics.acquireLease = async function acquireLease(lockName, {
    ownerId,
    ttlMs = 120000,
    now = new Date(),
} = {}) {
    const cleanName = String(lockName || '').trim();
    const cleanOwner = String(ownerId || '').trim();
    if (!cleanName || !cleanOwner) {
        throw new Error('lockName and ownerId are required to acquire worker lease');
    }
    const checkNow = now instanceof Date ? now : new Date(now);
    const safeTtlMs = Math.max(5000, Number(ttlMs) || 120000);
    const lockedUntil = new Date(checkNow.getTime() + safeTtlMs);
    const expiresAt = new Date(checkNow.getTime() + Math.max(safeTtlMs * 2, 300000));

    try {
        const doc = await this.findOneAndUpdate(
            {
                _id: cleanName,
                $or: [
                    { lockedUntil: { $lte: checkNow } },
                    { ownerId: cleanOwner },
                ],
            },
            {
                $set: {
                    ownerId: cleanOwner,
                    lockedAt: checkNow,
                    lockedUntil,
                    expiresAt,
                },
            },
            { upsert: true, new: true }
        );
        return {
            acquired: Boolean(doc && doc.ownerId === cleanOwner),
            ownerId: cleanOwner,
            lockedUntil,
            backend: 'mongodb',
        };
    } catch (err) {
        if (err && err.code === 11000) {
            return { acquired: false, ownerId: cleanOwner, lockedUntil: null, backend: 'mongodb' };
        }
        throw err;
    }
};

schema.statics.releaseLease = async function releaseLease(lockName, { ownerId } = {}) {
    const cleanName = String(lockName || '').trim();
    const cleanOwner = String(ownerId || '').trim();
    if (!cleanName || !cleanOwner) return { released: false };
    const res = await this.deleteOne({ _id: cleanName, ownerId: cleanOwner });
    return { released: Boolean(res && res.deletedCount > 0) };
};

module.exports = mongoose.models.AbdmWorkerLock || mongoose.model('AbdmWorkerLock', schema);
