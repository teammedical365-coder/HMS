/**
 * Shared client-side validation & ABDM Consent v1.4 constants (PRIVATE entity).
 * Single source of truth for AbdmSection (Profile modal) and AbdmRegistrationWidget (Pre-Reg).
 */
import { safeReadStorageJson } from './abdmAccess.js';

export const AADHAAR_INVALID_MESSAGE = 'Aadhaar Number is not valid';
export const MOBILE_INVALID_MESSAGE = 'Please enter a valid mobile number.';
export const ABHA_EMPTY_MOBILE_SEARCH_MESSAGE =
    'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.';
export const ABHA_ADDRESS_EXISTS_MESSAGE = 'ABHA address already exists.';

export const ABHA_ADDRESS_POLICY_RULES = [
    { key: 'lengthOk', label: 'Length: 8 to 18 characters (including @sbx or @abdm when entered)' },
    { key: 'allowedCharsOk', label: 'Alphanumeric characters only (letters/numbers; optional @sbx or @abdm)' },
    { key: 'specialCountOk', label: 'Special characters allowed: at most 1 dot (.) and/or 1 underscore (_)' },
    { key: 'noEdgeSpecialOk', label: 'Special characters (. or _) cannot be at the beginning or end' },
];

export const INITIAL_ABDM_DECLARATIONS = {
    aadhaarAuthVoluntary: false,
    alternateDocumentOptIn: false,
    legacyRecordLinking: false,
    healthRecordSharing: false,
    anonymizedPublicHealthUse: false,
};

// Official ABDM HIE-CM v3 Milestone 1 Terms and Conditions (code: abha-enrollment, version: 1.4)
export const ABDM_PRIVATE_TERMS_EN =
    'I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI, with National Health Authority (NHA) for the sole purpose of creation of ABHA number. I understand that my ABHA number can be used and shared for purposes as may be notified by ABDM from time to time including provision of healthcare services. Further, I am aware that my personal identifiable information (Name, Address, Age, Date of Birth, Gender and Photograph) may be made available to the entities working in the National Digital Health Ecosystem (NDHE) which inter alia includes stakeholders and entities such as healthcare professionals (e.g. doctors), facilities (e.g. hospitals, laboratories) and data fiduciaries (e.g. health programmes), which are registered with or linked to the Ayushman Bharat Digital Mission (ABDM), and various processes there under. I authorize NHA to use my Aadhaar number for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication. I have been duly informed about the option of using other IDs apart from Aadhaar; however, I consciously choose to use Aadhaar number for the purpose of availing benefits across the NDHE. I am aware that my personal identifiable information excluding Aadhaar number / VID number can be used and shared for purposes as mentioned above. I reserve the right to revoke the given consent at any point of time as per provisions of Aadhaar Act and Regulations.';

// Official ABDM Consent v1.4 five declarations for PRIVATE entities ("government" removed)
export const ABDM_PRIVATE_DECLARATIONS_EN = [
    {
        key: 'aadhaarAuthVoluntary',
        required: true,
        label: 'I am voluntarily sharing my Aadhaar Number / Virtual ID issued by the Unique Identification Authority of India (“UIDAI”), and my demographic information for the purpose of creating an Ayushman Bharat Health Account number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”). I authorize NHA to use my Aadhaar number / Virtual ID for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication.',
    },
    {
        key: 'alternateDocumentOptIn',
        required: false,
        mustRemainFalseForAadhaarOtp: true,
        label: 'I intend to create Ayushman Bharat Health Account Number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”) using document other than Aadhaar.',
    },
    {
        key: 'legacyRecordLinking',
        required: true,
        label: 'I consent to usage of my ABHA address and ABHA number for linking of my legacy (past) health records and those which will be generated during this encounter.',
    },
    {
        key: 'healthRecordSharing',
        required: true,
        label: 'I authorize the sharing of all my health records with healthcare provider(s) for the purpose of providing healthcare services to me during this encounter.',
    },
    {
        key: 'anonymizedPublicHealthUse',
        required: true,
        label: 'I consent to the anonymization and subsequent use of my health records for public health purposes.',
    },
];

export const ABDM_CONFIRMATION_TEMPLATES = {
    workerTemplate: 'I, {{workerName}}, confirm that I have duly informed and explained the beneficiary of the contents of consent for aforementioned purposes.',
    beneficiaryTemplate: 'I, {{beneficiaryName}}, have been explained about the consent as stated above and hereby provide my consent for the aforementioned purposes.',
};

export function validateAadhaarNumber(rawValue) {
    const clean = String(rawValue ?? '').trim();
    if (!/^\d{12}$/.test(clean)) {
        return { valid: false, value: clean, error: AADHAAR_INVALID_MESSAGE };
    }
    return { valid: true, value: clean, error: '' };
}

export function validateMobileNumber(rawValue) {
    const clean = String(rawValue ?? '').trim();
    if (!/^\d{10}$/.test(clean)) {
        return { valid: false, value: clean, error: MOBILE_INVALID_MESSAGE };
    }
    return { valid: true, value: clean, error: '' };
}

export function hasLiveAadhaarError(rawValue) {
    const raw = String(rawValue ?? '');
    if (!raw) return false;
    return /\D/.test(raw) || raw.length > 12;
}

export function hasLiveMobileError(rawValue) {
    const raw = String(rawValue ?? '');
    if (!raw) return false;
    return /\D/.test(raw) || raw.length > 10;
}

export function formatMaskedAadhaarPreview(rawValue) {
    const clean = String(rawValue ?? '').trim();
    if (/^\d{12}$/.test(clean)) {
        return `XXXX XXXX ${clean.slice(-4)}`;
    }
    return '';
}

export function getLoggedInWorkerName() {
    const parsed = safeReadStorageJson('user', null);
    if (!parsed || typeof parsed !== 'object') {
        return 'Authorized Healthcare Worker';
    }
    return String(
        parsed?.name ||
        parsed?.fullName ||
        parsed?.username ||
        parsed?.email ||
        'Authorized Healthcare Worker'
    ).trim() || 'Authorized Healthcare Worker';
}

export function isAbdmConsentComplete({
    termsAccepted,
    declarations = {},
    workerConfirmed,
    beneficiaryConfirmed,
} = {}) {
    return Boolean(
        termsAccepted === true &&
        declarations.aadhaarAuthVoluntary === true &&
        !declarations.alternateDocumentOptIn &&
        declarations.legacyRecordLinking === true &&
        declarations.healthRecordSharing === true &&
        declarations.anonymizedPublicHealthUse === true &&
        workerConfirmed === true &&
        beneficiaryConfirmed === true
    );
}

/**
 * Validates an ABHA Address against NHA M1 CRT_ABHA_112 rules:
 * - Minimum 8 characters, maximum 18 characters (including @sbx or @abdm when domain suffix is specified)
 * - Alphanumeric (letters/numbers) plus at most 1 dot (.) and/or 1 underscore (_)
 * - Special characters (. or _) cannot appear at the beginning or end
 * Returns rule-by-rule flags so the UI can highlight criteria GREEN (met) or RED (unmet).
 */
export function validateAbhaAddressPolicy(rawValue) {
    const clean = String(rawValue ?? '').trim().toLowerCase();
    const empty = clean.length === 0;
    const atParts = clean.split('@');
    const hasAt = atParts.length >= 2;
    const singleAt = atParts.length === 2;
    const localPart = atParts[0] || '';
    const domainPart = singleAt ? (atParts[1] || '') : '';
    const domainOk = !hasAt || (singleAt && (domainPart === 'sbx' || domainPart === 'abdm'));

    const lengthOk = !empty && (
        hasAt
            ? (singleAt && clean.length >= 8 && clean.length <= 18 && localPart.length >= 3)
            : (localPart.length >= 8 && localPart.length <= 18)
    );
    const allowedCharsOk = !empty && domainOk && localPart.length > 0 && /^[a-z0-9._]+$/.test(localPart);
    const dotCount = (localPart.match(/\./g) || []).length;
    const underscoreCount = (localPart.match(/_/g) || []).length;
    const specialCountOk = !empty && localPart.length > 0 && dotCount <= 1 && underscoreCount <= 1;
    const noEdgeSpecialOk = !empty && localPart.length > 0 && !/^[._]|[._]$/.test(localPart);

    const valid = Boolean(!empty && lengthOk && allowedCharsOk && specialCountOk && noEdgeSpecialOk && domainOk);

    let error = '';
    if (empty) {
        error = 'Select a suggestion or enter a desired ABHA address';
    } else if (!domainOk) {
        error = 'ABHA address domain suffix must be @sbx or @abdm';
    } else if (!lengthOk) {
        error = 'ABHA address must be 8 to 18 characters (including @sbx or @abdm when suffix is entered)';
    } else if (!allowedCharsOk) {
        error = 'Only letters, numbers, at most 1 dot (.), and 1 underscore (_) are allowed';
    } else if (!specialCountOk) {
        error = 'Special characters allowed: at most 1 dot (.) and/or 1 underscore (_)';
    } else if (!noEdgeSpecialOk) {
        error = 'Special characters (. or _) cannot appear at the beginning or end';
    }

    return {
        valid,
        empty,
        normalized: clean,
        localPart,
        domainPart,
        hasDomain: hasAt,
        rules: {
            lengthOk,
            allowedCharsOk,
            specialCountOk,
            noEdgeSpecialOk,
        },
        error,
    };
}

export function isAbhaAddressAlreadyExistsError(err) {
    const code = String(err?.response?.data?.code || err?.response?.data?.abdmCode || err?.code || '').toUpperCase();
    const msg = String(err?.response?.data?.message || err?.message || '');
    return (
        code === 'ABHA_ADDRESS_ALREADY_EXISTS' ||
        code === 'ABDM-1040' ||
        code === 'ABDM-1102' ||
        /abha\s*address\s*(is\s*)?(already\s*(exists|exist|taken|in\s*use|registered)|not\s*available)/i.test(msg)
    );
}

/**
 * Computes which patient intake demographic fields must be locked read-only after
 * successful Pre-Registration ABHA verification (VRFY_ABHA_306), based strictly on
 * fields present in the verified ABHA response. Contact/unrelated fields stay editable.
 */
export function getAbdmLockedFields(abdmPreReg) {
    const unlocked = {
        locked: false,
        firstName: false,
        lastName: false,
        name: false,
        age: false,
        dob: false,
        gender: false,
        verifiedFields: [],
    };
    if (!abdmPreReg?.verified || !abdmPreReg?.verifiedAbha) return unlocked;
    if (abdmPreReg.existingPatient) return unlocked;
    if (abdmPreReg.identityCheck && abdmPreReg.identityCheck.allowAutoLink === false && !abdmPreReg._demographicsApplied) {
        return unlocked;
    }

    const abha = abdmPreReg.verifiedAbha || {};
    const fill = abha.suggestedFormFill || {};
    const hasName = Boolean(String(fill.fullName || fill.firstName || abha.abhaName || '').trim());
    const hasAge = Boolean(String(fill.age || abha.age || '').trim());
    const hasDob = Boolean(String(fill.dob || abha.dob || '').trim());
    const hasGender = Boolean(String(fill.gender || abha.gender || '').trim());

    const verifiedFields = [];
    if (hasName) verifiedFields.push('firstName', 'lastName', 'name');
    if (hasAge) verifiedFields.push('age');
    if (hasDob) verifiedFields.push('dob');
    if (hasGender) verifiedFields.push('gender');

    return {
        locked: verifiedFields.length > 0,
        firstName: hasName,
        lastName: hasName,
        name: hasName,
        age: hasAge,
        dob: hasDob,
        gender: hasGender,
        verifiedFields,
    };
}

/**
 * Resolves Aadhaar auto-population for Patient Registration forms from a verified ABHA/Aadhaar fetch:
 * - Accepts ONLY a valid 12-digit unmasked Aadhaar (never ABHA Number, ABHA Address, or masked patterns).
 * - Never fabricates missing digits from masked Aadhaar values.
 * - Preserves manually entered Aadhaar if the verified payload carries no unmasked 12-digit Aadhaar.
 */
export function resolveAuthorizedAadhaarFill(fill = {}, currentAadhaar = '') {
    const manualClean = String(currentAadhaar || '').replace(/\D/g, '').slice(0, 12);
    if (!fill || typeof fill !== 'object') {
        return { aadhaar: manualClean || String(currentAadhaar || ''), isAadhaarVerified: false, maskedAadhaarHint: '' };
    }

    const abhaDigits = String(fill.abhaNumber || '').replace(/\D/g, '');
    const rawCandidate = fill.aadhaarNumber !== undefined && fill.aadhaarNumber !== null
        ? String(fill.aadhaarNumber).trim()
        : (fill.aadhaar !== undefined && fill.aadhaar !== null ? String(fill.aadhaar).trim() : '');

    let valid12Aadhaar = '';
    if (rawCandidate && !rawCandidate.includes('@')) {
        const cleaned = rawCandidate.replace(/[\s-]/g, '');
        if (/^\d{12}$/.test(cleaned) && (!abhaDigits || (cleaned !== abhaDigits && !abhaDigits.includes(cleaned)))) {
            valid12Aadhaar = cleaned;
        }
    }

    let maskedAadhaarHint = '';
    const rawMasked = String(fill.maskedAadhaar || (!valid12Aadhaar ? rawCandidate : '') || '').trim();
    if (!valid12Aadhaar && rawMasked && !rawMasked.includes('@') && /[xX*]{4,}/.test(rawMasked) && /\d{4}$/.test(rawMasked)) {
        maskedAadhaarHint = rawMasked;
    }

    return {
        aadhaar: valid12Aadhaar || manualClean || String(currentAadhaar || ''),
        isAadhaarVerified: Boolean(valid12Aadhaar && fill.isAadhaarVerified !== false),
        maskedAadhaarHint,
    };
}
