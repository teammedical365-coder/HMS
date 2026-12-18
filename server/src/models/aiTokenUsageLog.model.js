const mongoose = require('mongoose');

/**
 * AITokenUsageLog — Per-doctor AI token usage audit log (`aiTokenUsageLogs` collection).
 * Strictly scoped by hospitalId for multi-tenant isolation.
 */
const aiTokenUsageLogSchema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true
    },
    doctorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    doctorName: {
        type: String,
        default: 'Doctor/Staff',
        trim: true
    },
    patientId: {
        type: mongoose.Schema.Types.Mixed,
        default: null
    },
    action: {
        type: String,
        enum: ['summary', 'analyze', 'compare', 'search', 'chat', 'ocr', 'other'],
        default: 'other'
    },
    operation: {
        type: String,
        default: 'AI_REQUEST'
    },
    model: {
        type: String,
        default: 'gemini-2.0-flash'
    },
    promptTokens: {
        type: Number,
        default: 0,
        min: 0
    },
    candidateTokens: {
        type: Number,
        default: 0,
        min: 0
    },
    tokensUsed: {
        type: Number,
        required: true,
        default: 0,
        min: 0
    },
    status: {
        type: String,
        enum: ['SUCCESS', 'FAILED', 'INSUFFICIENT_TOKENS'],
        default: 'SUCCESS'
    },
    error: {
        type: String,
        default: ''
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    }
}, {
    collection: 'aiTokenUsageLogs',
    timestamps: { createdAt: true, updatedAt: false }
});

aiTokenUsageLogSchema.index({ hospitalId: 1, createdAt: -1 });
aiTokenUsageLogSchema.index({ hospitalId: 1, doctorId: 1, createdAt: -1 });
aiTokenUsageLogSchema.index({ hospitalId: 1, action: 1, createdAt: -1 });

module.exports = mongoose.model('AITokenUsageLog', aiTokenUsageLogSchema);
