/**
 * Shared client-side validation & ABDM Consent v1.4 constants (PRIVATE entity).
 * Single source of truth for AbdmSection (Profile modal) and AbdmRegistrationWidget (Pre-Reg).
 */

export const AADHAAR_INVALID_MESSAGE = 'Aadhaar Number is not valid';
export const MOBILE_INVALID_MESSAGE = 'Please enter a valid mobile number.';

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
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
        return 'Authorized Healthcare Worker';
    }
    try {
        const raw = localStorage.getItem('user');
        if (!raw) return 'Authorized Healthcare Worker';
        const parsed = JSON.parse(raw);
        return String(
            parsed?.name ||
            parsed?.fullName ||
            parsed?.username ||
            parsed?.email ||
            'Authorized Healthcare Worker'
        ).trim();
    } catch {
        return 'Authorized Healthcare Worker';
    }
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
