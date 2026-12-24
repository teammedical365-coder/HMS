const mongoose = require('mongoose');

/**
 * HospitalAdvanceLedger Model — Patient Advance Booking & Deposit Balance Ledger
 * Tracks patient advance deposits, invoice adjustments, and refunds across Hospital billing.
 */
const hospitalAdvanceLedgerSchema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
        index: true
    },
    patientId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    receiptNumber: {
        type: String,
        trim: true,
        default: '',
        index: true
    },
    type: {
        type: String,
        enum: ['DEPOSIT', 'ADJUSTMENT', 'REFUND'],
        required: true,
        index: true
    },
    amount: {
        type: Number,
        required: true,
        min: 0.01
    },
    balanceAfter: {
        type: Number,
        required: true,
        min: 0
    },
    paymentMode: {
        type: String,
        enum: ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Advance Adjustment', 'Other'],
        default: 'Cash'
    },
    purpose: {
        type: String,
        trim: true,
        default: 'General Advance'
    },
    referenceNumber: {
        type: String,
        default: '',
        trim: true
    },
    remarks: {
        type: String,
        default: '',
        trim: true
    },
    paymentTransactionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'PaymentTransaction',
        default: null
    },
    collectedByName: {
        type: String,
        default: ''
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    }
}, {
    timestamps: true
});

hospitalAdvanceLedgerSchema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });

/**
 * Compute patient's current available advance balance across DEPOSIT / ADJUSTMENT / REFUND entries.
 */
hospitalAdvanceLedgerSchema.statics.getAvailableBalance = async function (hospitalId, patientIdOrIds) {
    const ids = Array.isArray(patientIdOrIds) ? patientIdOrIds : [patientIdOrIds];
    const cleanIds = ids.filter(Boolean);
    if (!hospitalId || cleanIds.length === 0) return 0;

    const entries = await this.find({
        hospitalId,
        patientId: { $in: cleanIds }
    }).select('type amount').lean();

    let balance = 0;
    for (const entry of entries) {
        const amt = Number(entry.amount) || 0;
        if (entry.type === 'DEPOSIT') balance += amt;
        else if (entry.type === 'ADJUSTMENT' || entry.type === 'REFUND') balance -= amt;
    }
    return Math.max(0, Math.round(balance * 100) / 100);
};

const HospitalAdvanceLedger = mongoose.model('HospitalAdvanceLedger', hospitalAdvanceLedgerSchema);
module.exports = HospitalAdvanceLedger;
module.exports.hospitalAdvanceLedgerSchema = hospitalAdvanceLedgerSchema;
