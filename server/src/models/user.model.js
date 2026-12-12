const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, minlength: 2 },
    email: { type: String, required: false, lowercase: true, trim: true, match: /^\S+@\S+\.\S+$/ },
    password: { type: String, required: false },
    phone: { type: String, required: true, match: /^\d{10}$/ },

    // Dynamic role reference — points to a Role document in the DB
    // Special string roles: 'centraladmin' (top-level), 'hospitaladmin' (hospital-level), 'superadmin' (legacy)
    role: {
        type: mongoose.Schema.Types.Mixed, // ObjectId (normal) or String ('centraladmin'/'hospitaladmin'/'superadmin')
        default: 'patient'
    },

    // Hospital reference for multi-tenant support
    // centraladmin: null (manages all hospitals)
    // hospitaladmin: points to their hospital
    // staff: points to the hospital they belong to
    hospitalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', default: null },

    // Laboratory Location reference for staff workstation scoping
    locationId: { type: mongoose.Schema.Types.ObjectId, ref: 'LabLocation', default: null, index: true },

    // Patient ID for clinical tracking
    patientId: { type: String, sparse: true },
    uhid: { type: String, sparse: true },
    patientStatus: { type: String, default: 'Active' },
    branch: { type: String },

    // Static Demographics
    dob: String,
    gender: String,
    bloodGroup: String,
    maritalStatus: String,
    nationality: String,
    occupation: String,
    
    // Address
    address: String,
    houseNo: String,
    buildingName: String,
    street: String,
    area: String,
    landmark: String,
    city: String,
    state: String,
    country: { type: String, default: 'India' },
    zipCode: String,
    pinCode: { type: String, default: '' },

    // Contact
    alternateMobile: String,
    alternatePhone: { type: String, default: '' },
    whatsappNumber: String,

    // Emergency Contact
    emergencyContact: {
        name: String,
        relation: String,
        mobile: String
    },

    // Laboratory Reception & Referring Doctor
    referringDoctor: { type: mongoose.Schema.Types.ObjectId, ref: 'LabDoctor', default: null },
    referringDoctorName: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    deactivatedAt: { type: Date, default: null },
    deactivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    deactivationReason: { type: String, default: '' },

    // Identity Verification (KYC)
    aadhaarNumber: { 
        type: String, 
        match: /^\d{12}$/, 
        sparse: true, 
        trim: true 
    },
    panNumber: String,
    isAadhaarVerified: { type: Boolean, default: false },

    // ABDM / ABHA Integration (Separate from MRN, non-mandatory)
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

    age: { 
        type: Number, 
        min: 1,
        max: 999,
        validate: {
            validator: Number.isInteger,
            message: '{VALUE} is not an integer value'
        }
    },

    // Clinical Profile
    patientType: { type: String, enum: ['Primary', 'Partner'], default: 'Primary' },
    partner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    ivfDetails: {
        coupleId: String,
        partnerName: String,
        partnerMrn: String
    },
    fertilityProfile: { type: mongoose.Schema.Types.Mixed, default: {} },
    immunizations: [{
        vaccineName: { type: String, trim: true, required: true },
        vaccineCode: { type: String, trim: true, default: '' },
        doseNumber: { type: String, trim: true, default: '' },
        administeredAt: { type: Date, default: Date.now },
        lotNumber: { type: String, trim: true, default: '' },
        site: { type: String, trim: true, default: '' },
        practitionerName: { type: String, trim: true, default: '' },
        notes: { type: String, trim: true, default: '' },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        createdAt: { type: Date, default: Date.now },
    }],
    wellnessRecords: [{
        bloodPressure: { type: String, trim: true, default: '' },
        systolicBP: { type: Number, default: null },
        diastolicBP: { type: Number, default: null },
        pulse: { type: Number, default: null },
        temperature: { type: Number, default: null },
        spo2: { type: Number, default: null },
        weight: { type: Number, default: null },
        height: { type: Number, default: null },
        bmi: { type: Number, default: null },
        respiratoryRate: { type: Number, default: null },
        bloodGlucose: { type: Number, default: null },
        notes: { type: String, trim: true, default: '' },
        recordedAt: { type: Date, default: Date.now },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        createdAt: { type: Date, default: Date.now },
    }],

    // Hospital Details
    department: { type: String },
    primaryDoctor: { type: mongoose.Schema.Types.ObjectId, ref: 'Doctor' },
    sourceType: { type: String },
    sourceDetails: { type: String },
    registrationType: { type: String, default: 'Self' },

    services: [String],
    departments: [{ type: String }],
    assignedDoctors: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Doctor' }],

    // Profile Image
    avatar: { type: String, default: null },

    // MFA (TOTP-based, optional per staff account)
    mfaEnabled: { type: Boolean, default: false },
    mfaSecret:  { type: String, default: null, select: false },

    // Increment to invalidate all outstanding tokens for this user (revoke-all-sessions)
    tokenVersion: { type: Number, default: 0 },

    // Last login timestamp
    lastLogin: { type: Date, default: null },

    // Predefined Demo Account flag for strict role-based OTP bypass (only true for allowlisted demo users)
    isPredefinedDemo: { type: Boolean, default: false },

    // Pacific Hospital Interactive Demo account controls (strictly scoped to Pacific Hospital tenant)
    isDemoAccount: { type: Boolean, default: false, index: true },
    demoRoleKey: {
        type: String,
        enum: ['hospitaladmin', 'doctor', 'reception', 'lab', 'accountant', null],
        default: null
    },
}, { timestamps: true });

// Scoped compound indexes for multi-tenant isolation per hospital
userSchema.index({ hospitalId: 1, phone: 1 }, { unique: true, partialFilterExpression: { phone: { $type: "string" } } });
userSchema.index({ hospitalId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string" } } });
userSchema.index({ hospitalId: 1, aadhaarNumber: 1 }, { unique: true, partialFilterExpression: { aadhaarNumber: { $type: "string" } } });
userSchema.index({ hospitalId: 1, patientId: 1 }, { unique: true, partialFilterExpression: { patientId: { $type: "string" } } });
// Tenant-scoped 1:1 partial unique indexes for non-empty ABHA identifiers
// (Run scripts/migrate-abdm-unique-indexes.js --apply before first startup against legacy databases with sparse indexes)
userSchema.index(
    { hospitalId: 1, 'abdm.abhaNumber': 1 },
    {
        name: 'unique_hospital_abdm_abhaNumber',
        unique: true,
        partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
    }
);
userSchema.index(
    { hospitalId: 1, 'abdm.abhaAddress': 1 },
    {
        name: 'unique_hospital_abdm_abhaAddress',
        unique: true,
        partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
    }
);

const { attachAbdmMappingGuards } = require('../utils/abdmMappingGuard');

attachAbdmMappingGuards(userSchema, {
    tenantField: 'hospitalId',
    mrnField: 'patientId',
    facilityLabel: 'facility',
});

userSchema.pre('save', async function (next) {
    if (!this.isModified('password')) return next();
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
});

userSchema.methods.comparePassword = async function (entered) {
    if (!this.password) return false;
    return await bcrypt.compare(entered, this.password);
};

// Cloud -> Local Sync Plugin
const syncModelPlugin = require('../services/localAgent/syncModelPlugin');
userSchema.plugin(syncModelPlugin, { entityType: 'Patient' });

module.exports = mongoose.model('User', userSchema);