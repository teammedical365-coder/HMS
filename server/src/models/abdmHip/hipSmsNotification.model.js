'use strict';
const mongoose = require('mongoose');

const SMS_NOTIFICATION_STATUSES = ['REQUESTED', 'ACKNOWLEDGED', 'MOCKED', 'FAILED'];

const hipSmsNotificationSchema = new mongoose.Schema({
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
        refPath: 'patientModel',
        default: null,
    },
    patientModel: {
        type: String,
        enum: ['User', 'ClinicPatient'],
        default: 'User',
    },
    requestId: {
        type: String,
        required: true,
        trim: true,
    },
    phoneNoMasked: {
        type: String,
        trim: true,
        default: null,
    },
    careContextInfo: {
        type: String,
        trim: true,
        default: null,
    },
    status: {
        type: String,
        enum: SMS_NOTIFICATION_STATUSES,
        default: 'REQUESTED',
    },
    error: {
        type: new mongoose.Schema({
            code: { type: String, default: null },
            message: { type: String, default: null },
        }, { _id: false }),
        default: () => ({}),
    },
    notifiedAt: {
        type: Date,
        default: null,
    },
}, { timestamps: true });

hipSmsNotificationSchema.index({ hospitalId: 1, requestId: 1 });

hipSmsNotificationSchema.statics.SMS_NOTIFICATION_STATUSES = SMS_NOTIFICATION_STATUSES;

module.exports = mongoose.models.HipSmsNotification || mongoose.model('HipSmsNotification', hipSmsNotificationSchema);
