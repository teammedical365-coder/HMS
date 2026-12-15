'use strict';

/**
 * Granular clinical authorization & vitals-mutation helpers for Doctor / Nurse routes.
 * Prevents nurse-only vitals guards from blocking doctors saving prescriptions, diagnosis,
 * clinical notes, or medical history, while enforcing strict RBAC and tenant checks.
 */

const VITALS_TOP_LEVEL_KEYS = Object.freeze([
    'vitals',
    'vitalsHistory',
    'height',
    'weight',
    'bmi',
    'historyBp',
    'bp',
    'bloodPressure',
    'historyPulse',
    'pulse',
    'pulseRate',
    'temperature',
    'temp',
    'spo2',
    'respiratoryRate',
    'rr',
    'lastRecorded',
]);

const EXCLUDED_NON_CLINICAL_ROLES = new Set([
    'patient',
    'receptionist',
    'frontdesk',
    'pharmacist',
    'pharmacy',
    'accountant',
    'billing',
    'lab',
    'labtechnician',
    'laboratory',
]);

const NURSE_ROLES = new Set(['nurse', 'staffnurse', 'headnurse', 'nursingstaff']);
const DOCTOR_OR_PRESCRIBER_ROLES = new Set([
    'doctor',
    'clinicdoctor',
    'resident',
    'physician',
    'surgeon',
    'specialist',
    'consultant',
    'medicalofficer',
    'superadmin',
    'centraladmin',
]);
const CLINICAL_ADMIN_ROLES = new Set(['hospitaladmin', 'clinicadmin', 'admin']);

function normStr(val) {
    if (val === undefined || val === null) return '';
    return String(val).trim();
}

function getClinicalActorContext(reqUser = {}) {
    const roleRaw = String(reqUser?._roleData?.name || reqUser?.role || '')
        .toLowerCase()
        .replace(/\s+/g, '');
    const perms = Array.isArray(reqUser?._roleData?.permissions) ? reqUser._roleData.permissions : [];

    const isSuperAdmin = roleRaw === 'superadmin' || roleRaw === 'centraladmin' || perms.includes('*');
    const isExcludedNonClinical = !isSuperAdmin && (
        EXCLUDED_NON_CLINICAL_ROLES.has(roleRaw) ||
        roleRaw.includes('reception') ||
        roleRaw.includes('pharmac') ||
        roleRaw.includes('accountant')
    );

    const isNurse = !isExcludedNonClinical && (
        NURSE_ROLES.has(roleRaw) ||
        roleRaw.includes('nurse') ||
        perms.includes('nurse_access') ||
        perms.includes('vitals_write')
    );

    const isDoctorOrPrescriber = !isExcludedNonClinical && (
        DOCTOR_OR_PRESCRIBER_ROLES.has(roleRaw) ||
        roleRaw.includes('doctor') ||
        perms.includes('prescription_write') ||
        perms.includes('visit_diagnose') ||
        perms.includes('doctor_access') ||
        isSuperAdmin
    );

    const isClinicalProfileEditor = !isExcludedNonClinical && (
        isDoctorOrPrescriber ||
        isNurse ||
        CLINICAL_ADMIN_ROLES.has(roleRaw) ||
        perms.includes('clinical_manage') ||
        perms.includes('emr_write') ||
        perms.includes('patient_clinical_edit')
    );

    return {
        roleRaw,
        perms,
        isSuperAdmin,
        isExcludedNonClinical,
        isNurse,
        isDoctorOrPrescriber,
        isClinicalProfileEditor,
    };
}

function hasVitalsKeys(updates = {}) {
    if (!updates || typeof updates !== 'object') return false;
    return VITALS_TOP_LEVEL_KEYS.some((key) => updates[key] !== undefined);
}

function stripVitalsKeys(updates = {}) {
    if (!updates || typeof updates !== 'object') return {};
    const sanitized = { ...updates };
    for (const key of VITALS_TOP_LEVEL_KEYS) {
        delete sanitized[key];
    }
    return sanitized;
}

function extractCanonicalVitals(source = {}, secondarySource = {}) {
    const pick = (...vals) => {
        for (const v of vals) {
            const s = normStr(v);
            if (s !== '') return s;
        }
        return '';
    };
    const v = (source && typeof source.vitals === 'object' && source.vitals) || {};
    const v2 = (secondarySource && typeof secondarySource.vitals === 'object' && secondarySource.vitals) || {};

    return {
        weight: pick(source.weight, v.weight, secondarySource.weight, v2.weight),
        height: pick(source.height, v.height, secondarySource.height, v2.height),
        bmi: pick(source.bmi, v.bmi, secondarySource.bmi, v2.bmi),
        bp: pick(
            source.bloodPressure, source.bp, source.historyBp,
            v.bloodPressure, v.bp, v.historyBp,
            secondarySource.bloodPressure, secondarySource.bp,
            v2.bloodPressure, v2.bp
        ),
        pulse: pick(
            source.pulseRate, source.pulse, source.historyPulse,
            v.pulseRate, v.pulse, v.historyPulse,
            secondarySource.pulseRate, secondarySource.pulse,
            v2.pulseRate, v2.pulse
        ),
        temperature: pick(
            source.temperature, source.temp,
            v.temperature, v.temp,
            secondarySource.temperature, secondarySource.temp,
            v2.temperature, v2.temp
        ),
        spo2: pick(source.spo2, v.spo2, secondarySource.spo2, v2.spo2),
        rr: pick(
            source.respiratoryRate, source.rr,
            v.respiratoryRate, v.rr,
            secondarySource.respiratoryRate, secondarySource.rr,
            v2.respiratoryRate, v2.rr
        ),
    };
}

function hasActualVitalsChange(updates = {}, existingProfile = {}, latestAppt = {}) {
    if (!hasVitalsKeys(updates)) return false;

    const baseline = extractCanonicalVitals(existingProfile || {}, latestAppt || {});
    const vObj = (updates.vitals && typeof updates.vitals === 'object' && !Array.isArray(updates.vitals))
        ? updates.vitals
        : {};

    const incomingPairs = [
        ['weight', updates.weight !== undefined ? updates.weight : vObj.weight],
        ['height', updates.height !== undefined ? updates.height : vObj.height],
        ['bmi', updates.bmi !== undefined ? updates.bmi : vObj.bmi],
        ['bp', updates.bloodPressure ?? updates.bp ?? updates.historyBp ?? vObj.bloodPressure ?? vObj.bp ?? vObj.historyBp],
        ['pulse', updates.pulseRate ?? updates.pulse ?? updates.historyPulse ?? vObj.pulseRate ?? vObj.pulse ?? vObj.historyPulse],
        ['temperature', updates.temperature ?? updates.temp ?? vObj.temperature ?? vObj.temp],
        ['spo2', updates.spo2 !== undefined ? updates.spo2 : vObj.spo2],
        ['rr', updates.respiratoryRate ?? updates.rr ?? vObj.respiratoryRate ?? vObj.rr],
    ];

    for (const [metric, incomingRaw] of incomingPairs) {
        if (incomingRaw === undefined) continue;
        if (normStr(incomingRaw) !== baseline[metric]) {
            return true;
        }
    }

    if (updates.vitalsHistory !== undefined) {
        return true;
    }

    return false;
}

module.exports = {
    VITALS_TOP_LEVEL_KEYS,
    getClinicalActorContext,
    hasVitalsKeys,
    stripVitalsKeys,
    extractCanonicalVitals,
    hasActualVitalsChange,
};
