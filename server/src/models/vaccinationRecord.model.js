const mongoose = require('mongoose');

/**
 * Built-in India UIP (Universal Immunization Programme) Polio Schedule
 * - OPV-0: At Birth (day 0)
 * - OPV-1: 6 Weeks (day 42)
 * - OPV-2: 10 Weeks (day 70)
 * - OPV-3: 14 Weeks (day 98)
 * - OPV Booster: 16 Months (+16 calendar months)
 */
const UIP_POLIO_SCHEDULE = [
    {
        vaccineName: 'OPV-0',
        doseNumber: 1,
        label: 'Birth Dose (0 Weeks)',
        offsetDays: 0,
        offsetMonths: 0,
        notes: 'Administer at birth or within 15 days of birth (India UIP).'
    },
    {
        vaccineName: 'OPV-1',
        doseNumber: 2,
        label: '6 Weeks',
        offsetDays: 42,
        offsetMonths: 0,
        notes: 'First primary oral polio dose at 6 weeks of age.'
    },
    {
        vaccineName: 'OPV-2',
        doseNumber: 3,
        label: '10 Weeks',
        offsetDays: 70,
        offsetMonths: 0,
        notes: 'Second primary oral polio dose at 10 weeks of age.'
    },
    {
        vaccineName: 'OPV-3',
        doseNumber: 4,
        label: '14 Weeks',
        offsetDays: 98,
        offsetMonths: 0,
        notes: 'Third primary oral polio dose at 14 weeks of age.'
    },
    {
        vaccineName: 'OPV Booster',
        doseNumber: 5,
        label: '16 Months',
        offsetDays: 0,
        offsetMonths: 16,
        notes: 'OPV Booster dose recommended between 16–24 months (India UIP).'
    }
];

/**
 * Compute due date deterministically at noon UTC from a YYYY-MM-DD / Date anchor
 * so IST / UTC date boundaries never shift backwards by one day.
 */
function computeDueDateFromStart(startDateInput, { offsetDays = 0, offsetMonths = 0 } = {}) {
    const raw = startDateInput ? new Date(startDateInput) : new Date();
    const base = Number.isNaN(raw.getTime()) ? new Date() : raw;
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), 12, 0, 0, 0));
    if (offsetMonths) {
        d.setUTCMonth(d.getUTCMonth() + Number(offsetMonths));
    }
    if (offsetDays) {
        d.setUTCDate(d.getUTCDate() + Number(offsetDays));
    }
    return d;
}

const VACCINE_INTERVAL_PRESETS = {
    none: { label: 'Single / No Follow-up', offsetDays: 0, offsetMonths: 0 },
    '4_weeks': { label: '4 Weeks', offsetDays: 28, offsetMonths: 0 },
    '6_weeks': { label: '6 Weeks', offsetDays: 42, offsetMonths: 0 },
    '10_weeks': { label: '10 Weeks', offsetDays: 70, offsetMonths: 0 },
    '14_weeks': { label: '14 Weeks', offsetDays: 98, offsetMonths: 0 },
    '16_months': { label: '16 Months', offsetDays: 0, offsetMonths: 16 }
};

function computeNextDueDateFromInterval(baseDateInput, intervalKeyOrDays, customNextDate = null) {
    if (customNextDate) {
        return {
            nextDate: computeDueDateFromStart(customNextDate),
            intervalDays: null,
            intervalLabel: 'Custom Date'
        };
    }
    if (!intervalKeyOrDays || intervalKeyOrDays === 'none') {
        return { nextDate: null, intervalDays: null, intervalLabel: '' };
    }
    const preset = VACCINE_INTERVAL_PRESETS[String(intervalKeyOrDays)];
    if (preset) {
        return {
            nextDate: computeDueDateFromStart(baseDateInput, preset),
            intervalDays: preset.offsetMonths ? 487 : preset.offsetDays,
            intervalLabel: preset.label
        };
    }
    const numDays = Number(intervalKeyOrDays);
    if (Number.isFinite(numDays) && numDays > 0) {
        return {
            nextDate: computeDueDateFromStart(baseDateInput, { offsetDays: numDays }),
            intervalDays: numDays,
            intervalLabel: `${numDays} days`
        };
    }
    return { nextDate: null, intervalDays: null, intervalLabel: '' };
}

const vaccinationRecordSchema = new mongoose.Schema({
    hospitalId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
        index: true
    },
    patientId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true
    },
    patientName: {
        type: String,
        default: '',
        trim: true
    },
    patientMrn: {
        type: String,
        default: '',
        trim: true
    },
    parentEmail: {
        type: String,
        default: '',
        lowercase: true,
        trim: true
    },
    patientPhone: {
        type: String,
        default: '',
        trim: true
    },
    vaccineName: {
        type: String,
        required: true,
        trim: true
    },
    category: {
        type: String,
        default: '',
        trim: true
    },
    doseNumber: {
        type: Number,
        required: true,
        min: 1,
        default: 1
    },
    scheduleTemplate: {
        type: String,
        default: 'INDIA_UIP_POLIO',
        trim: true
    },
    status: {
        type: String,
        enum: ['pending', 'completed', 'missed'],
        default: 'pending',
        index: true
    },
    dueDate: {
        type: Date,
        required: true,
        index: true
    },
    administeredDate: {
        type: Date,
        default: null
    },
    nextVaccineName: {
        type: String,
        default: '',
        trim: true
    },
    nextDoseDate: {
        type: Date,
        default: null
    },
    batchNumber: {
        type: String,
        default: '',
        trim: true
    },
    notes: {
        type: String,
        default: '',
        trim: true
    },
    givenBy: {
        userId: { type: mongoose.Schema.Types.ObjectId, default: null },
        name: { type: String, default: '' },
        role: { type: String, default: '' }
    },
    prescribedBy: {
        userId: { type: mongoose.Schema.Types.ObjectId, default: null },
        name: { type: String, default: '' }
    },
    appointmentId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
        index: true
    },
    inventoryItemId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    intervalDays: {
        type: Number,
        default: null
    },
    intervalLabel: {
        type: String,
        default: '',
        trim: true
    },
    remindersSent: {
        confirmation: { type: Boolean, default: false },
        sevenDaysBefore: { type: Boolean, default: false },
        thirtyDaysBefore: { type: Boolean, default: false },
        oneDayBefore: { type: Boolean, default: false },
        sameDay: { type: Boolean, default: false }
    }
}, {
    timestamps: true
});

vaccinationRecordSchema.index({ hospitalId: 1, patientId: 1, dueDate: 1 });
vaccinationRecordSchema.index({ hospitalId: 1, status: 1, dueDate: 1 });

const VaccinationRecord = mongoose.models.VaccinationRecord || mongoose.model('VaccinationRecord', vaccinationRecordSchema);

module.exports = {
    VaccinationRecord,
    vaccinationRecordSchema,
    UIP_POLIO_SCHEDULE,
    VACCINE_INTERVAL_PRESETS,
    computeDueDateFromStart,
    computeNextDueDateFromInterval
};
