const mongoose = require('mongoose');

/**
 * ClinicPatient — proper patient record for simple clinics.
 * Separate from the User/staff model. Each patient is unique within a clinic.
 * patientUid is scoped per clinic: e.g. "RAM-001", "RAM-002"
 */
const clinicPatientSchema = new mongoose.Schema({
    clinicId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Hospital',
        required: true,
        index: true,
    },
    patientUid: {
        type: String,
        required: true,
        trim: true,
        // e.g. "RAM-001" — unique within clinic (compound index below)
    },

    // Core identity
    name:   { type: String, required: true, trim: true, minlength: 2 },
    phone: { type: String, required: true, match: /^\d{10}$/ },
    email: { type: String, lowercase: true, trim: true, match: /^\S+@\S+\.\S+$/ },
    age:    { type: Number, required: true, min: 1 },
    aadhaarNumber: { type: String, match: /^\d{12}$/ },
    gender: { type: String, enum: ['Male', 'Female', 'Other'], default: 'Male' },
    dob:    { type: Date, default: null },

    // ABDM / ABHA Integration
    abdm: {
        abhaNumber:           { type: String, trim: true, default: null },
        abhaAddress:          { type: String, trim: true, lowercase: true, default: null },
        preferredAbhaAddress: { type: String, trim: true, lowercase: true, default: null },
        abhaAddressList:      { type: [String], default: undefined },
        abhaName:             { type: String, default: null },   // exactly as ABDM returns it (needed for link tokens)
        abhaGender:           { type: String, default: null },   // 'M' | 'F' | 'O'
        abhaYearOfBirth:      { type: Number, default: null },
        dayOfBirth:           { type: String, default: null },
        monthOfBirth:         { type: String, default: null },
        fullDob:              { type: String, default: null },
        abhaMobile:           { type: String, default: null },
        abhaEmail:            { type: String, trim: true, lowercase: true, default: null },
        abhaAddressText:      { type: String, trim: true, default: null },
        stateName:            { type: String, trim: true, default: null },
        districtName:         { type: String, trim: true, default: null },
        pincode:              { type: String, trim: true, default: null },
        abhaStatus:           { type: String, trim: true, default: null },
        mobileVerified:       { type: Boolean, default: false },
        emailVerified:        { type: Boolean, default: false },
        kycVerified:          { type: Boolean, default: false },
        isVerified:      { type: Boolean, default: false },
        verifiedAt:      { type: Date, default: null },
        linkedAt:        { type: Date, default: null },
        lastSyncedAt:    { type: Date, default: null },
        status:          { type: String, enum: ['Not Linked', 'Verified', 'Pending', 'Failed'], default: 'Not Linked' },
        identityStatus:  { type: String, enum: ['MATCHED', 'MISMATCH', 'MANUAL_REVIEW', 'PENDING_VERIFICATION', 'UNVERIFIED'], default: 'UNVERIFIED' },
        matchScore:      { type: Number, default: null },
        matchReasons:    { type: [String], default: [] },
        verifiedMethod:  { type: String, default: null },
        manualReviewId:  { type: mongoose.Schema.Types.ObjectId, ref: 'AbdmReviewAudit', default: null },
        reviewedBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        reviewedAt:      { type: Date, default: null },
    },

    // Medical profile
    bloodGroup:        { type: String, default: '' },
    address:           { type: String, default: '' },
    allergies:         { type: String, default: '' },
    chronicConditions: { type: String, default: '' },
    medicalNotes:      { type: String, default: '' },

    vitals: {
        weight:          { type: String, default: '' },
        height:          { type: String, default: '' },
        bmi:             { type: String, default: '' },
        bloodPressure:   { type: String, default: '' },
        pulse:           { type: String, default: '' },
        temperature:     { type: String, default: '' },
        spo2:            { type: String, default: '' },
        respiratoryRate: { type: String, default: '' },
        lastRecorded:    { type: Date, default: null }
    },

    // Emergency / known contacts
    relatives: [{
        name:     { type: String, trim: true, default: '' },
        relation: { type: String, trim: true, default: '' },
        phone: { type: String, required: true, match: /^\d{10}$/ },
    }],

    // Uploaded medical reports (PDFs / images)
    reports: [{
        name:       { type: String, required: true, trim: true },
        filename:   { type: String, required: true },   // server-side filename
        mimetype:   { type: String, default: 'application/pdf' },
        uploadedAt: { type: Date, default: Date.now },
    }],

    immunizations: [{
        vaccineName:      { type: String, trim: true, required: true },
        vaccineCode:      { type: String, trim: true, default: '' },
        doseNumber:       { type: String, trim: true, default: '' },
        administeredAt:   { type: Date, default: Date.now },
        lotNumber:        { type: String, trim: true, default: '' },
        site:             { type: String, trim: true, default: '' },
        practitionerName: { type: String, trim: true, default: '' },
        notes:            { type: String, trim: true, default: '' },
        recordedBy:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        createdAt:        { type: Date, default: Date.now },
    }],

    wellnessRecords: [{
        bloodPressure:   { type: String, trim: true, default: '' },
        systolicBP:      { type: Number, default: null },
        diastolicBP:     { type: Number, default: null },
        pulse:           { type: Number, default: null },
        temperature:     { type: Number, default: null },
        spo2:            { type: Number, default: null },
        weight:          { type: Number, default: null },
        height:          { type: Number, default: null },
        bmi:             { type: Number, default: null },
        respiratoryRate: { type: Number, default: null },
        bloodGlucose:    { type: Number, default: null },
        notes:           { type: String, trim: true, default: '' },
        recordedAt:      { type: Date, default: Date.now },
        recordedBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        createdAt:       { type: Date, default: Date.now },
    }],

    isActive: { type: Boolean, default: true },
}, { timestamps: true });

// patientUid unique per clinic
clinicPatientSchema.index({ clinicId: 1, patientUid: 1 }, { unique: true });
// phone unique per clinic
clinicPatientSchema.index({ clinicId: 1, phone: 1 }, { unique: true });
// email unique per clinic only when non-empty string
clinicPatientSchema.index(
    { clinicId: 1, email: 1 },
    {
        unique: true,
        partialFilterExpression: { email: { $type: 'string', $gt: '' } }
    }
);
// aadhaarNumber unique per clinic only when non-empty string
clinicPatientSchema.index(
    { clinicId: 1, aadhaarNumber: 1 },
    {
        unique: true,
        partialFilterExpression: { aadhaarNumber: { $type: 'string', $gt: '' } }
    }
);
// ABHA identifiers unique per clinic only when non-empty string
clinicPatientSchema.index(
    { clinicId: 1, 'abdm.abhaNumber': 1 },
    {
        name: 'unique_clinic_abdm_abhaNumber',
        unique: true,
        partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } }
    }
);
clinicPatientSchema.index(
    { clinicId: 1, 'abdm.abhaAddress': 1 },
    {
        name: 'unique_clinic_abdm_abhaAddress',
        unique: true,
        partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } }
    }
);

const { attachAbdmMappingGuards } = require('../utils/abdmMappingGuard');

attachAbdmMappingGuards(clinicPatientSchema, {
    tenantField: 'clinicId',
    mrnField: 'patientUid',
    facilityLabel: 'clinic',
});

module.exports = mongoose.model('ClinicPatient', clinicPatientSchema);
