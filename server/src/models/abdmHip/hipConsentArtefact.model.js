'use strict';
const mongoose = require('mongoose');

const CONSENT_STATUSES = ['GRANTED', 'REVOKED', 'EXPIRED'];

const careContextRefSchema = new mongoose.Schema({
    patientReference: { type: String, trim: true, default: '' },
    careContextReference: { type: String, trim: true, default: '' },
}, { _id: false });

const hipConsentArtefactSchema = new mongoose.Schema({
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
    consentId: {
        type: String,
        required: true,
        trim: true,
    },
    status: {
        type: String,
        enum: CONSENT_STATUSES,
        required: true,
    },
    patientAbhaAddress: {
        type: String,
        required: true,
        lowercase: true,
        trim: true,
    },
    hiTypes: {
        type: [String],
        default: [],
    },
    careContexts: {
        type: [careContextRefSchema],
        default: [],
    },
    permission: {
        accessMode: { type: String, trim: true, default: null },
        dateRange: {
            from: { type: Date, default: null },
            to: { type: Date, default: null },
        },
        dataEraseAt: { type: Date, default: null },
        frequency: {
            unit: { type: String, trim: true, default: null },
            value: { type: Number, default: null },
            repeats: { type: Number, default: null },
        },
    },
    purpose: {
        text: { type: String, trim: true, default: null },
        code: { type: String, trim: true, default: null },
        refUri: { type: String, trim: true, default: null },
    },
    hiu: {
        id: { type: String, trim: true, default: null },
        name: { type: String, trim: true, default: null },
    },
    hip: {
        id: { type: String, trim: true, default: null },
        name: { type: String, trim: true, default: null },
    },
    consentManager: {
        id: { type: String, trim: true, default: null },
    },
    notifyRequestId: {
        type: String,
        trim: true,
        default: null,
    },
    acknowledgedAt: {
        type: Date,
        default: null,
    },
    grantedAt: {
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
    rawArtefact: {
        type: mongoose.Schema.Types.Mixed,
        default: {},
    },
}, { timestamps: true });

hipConsentArtefactSchema.index({ hospitalId: 1, consentId: 1 }, { unique: true });
hipConsentArtefactSchema.index({ hospitalId: 1, patientAbhaAddress: 1, status: 1 });

hipConsentArtefactSchema.statics.CONSENT_STATUSES = CONSENT_STATUSES;

module.exports = mongoose.models.HipConsentArtefact || mongoose.model('HipConsentArtefact', hipConsentArtefactSchema);
