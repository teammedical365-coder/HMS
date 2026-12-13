'use strict';
const { v4: uuidv4 } = require('uuid');

/**
 * Official ABDM HIE-CM v3 HIP API paths relative to `gatewayBase`
 * (sandbox: https://dev.abdm.gov.in/api/hiecm | prod: https://apis.abdm.gov.in/api/hiecm).
 */
const HIP_V3_PATHS = Object.freeze({
    GENERATE_LINK_TOKEN: '/v3/token/generate-token',
    LINK_CARE_CONTEXT: '/hip/v3/link/carecontext',
    LINK_CONTEXT_NOTIFY: '/hip/v3/link/context/notify',
    SMS_NOTIFY: '/hip/v3/link/patient/links/sms/notify2',
    ON_DISCOVER: '/user-initiated-linking/v3/patient/care-context/on-discover',
    ON_LINK_INIT: '/user-initiated-linking/v3/link/care-context/on-init',
    ON_LINK_CONFIRM: '/user-initiated-linking/v3/link/care-context/on-confirm',
    ON_CONSENT_NOTIFY: '/consent/v3/request/hip/on-notify',
    ON_HEALTH_INFO_REQUEST: '/data-flow/v3/health-information/hip/on-request',
    HEALTH_INFO_NOTIFY: '/data-flow/v3/health-information/notify',
});

const HI_TYPES = Object.freeze([
    'OPConsultation',
    'Prescription',
    'DiagnosticReport',
    'DischargeSummary',
    'HealthDocumentRecord',
    'ImmunizationRecord',
    'WellnessRecord',
    'Invoice',
]);

const HI_TYPE_SET = new Set(HI_TYPES);

const HI_TYPE_TO_FHIR_DOC_NAME = Object.freeze({
    OPConsultation: 'OPConsultRecord',
    Prescription: 'PrescriptionRecord',
    DiagnosticReport: 'DiagnosticReportRecord',
    DischargeSummary: 'DischargeSummaryRecord',
    HealthDocumentRecord: 'HealthDocumentRecord',
    ImmunizationRecord: 'ImmunizationRecord',
    WellnessRecord: 'WellnessRecord',
    Invoice: 'InvoiceRecord',
});

const ABDM_ERROR_CODES = Object.freeze({
    'ABDM-1000': { code: 'ABDM-1000', message: 'Patient not found or invalid patient identifier', httpStatus: 404 },
    'ABDM-1006': { code: 'ABDM-1006', message: 'Consent artefact not found or invalid', httpStatus: 400 },
    'ABDM-1010': { code: 'ABDM-1010', message: 'Request or transaction ID not found', httpStatus: 404 },
    'ABDM-1026': { code: 'ABDM-1026', message: 'Care context not found for patient', httpStatus: 404 },
    'ABDM-1031': { code: 'ABDM-1031', message: 'OTP expired, invalid, or maximum verification attempts exceeded', httpStatus: 400 },
    'ABDM-1038': { code: 'ABDM-1038', message: 'Multiple matching patient records found; unable to uniquely identify patient', httpStatus: 409 },
    'ABDM-1056': { code: 'ABDM-1056', message: 'This care context has been already linked (or invalid link reference/token if explicit)', httpStatus: 409 },
    'ABDM-1062': { code: 'ABDM-1062', message: 'Consent artefact is expired, revoked, or inactive', httpStatus: 403 },
    'ABDM-1063': { code: 'ABDM-1063', message: 'Requested date range is invalid or exceeds permitted consent window', httpStatus: 400 },
    'ABDM-1101': { code: 'ABDM-1101', message: 'Invalid request payload or required ABDM headers', httpStatus: 400 },
    'ABDM-1112': { code: 'ABDM-1112', message: 'Invalid/expired consent artefact or unsupported encryption key material (pending Sandbox verification if seen on linking)', httpStatus: 400 },
    'ABDM-2402': { code: 'ABDM-2402', message: 'Health information transfer failed at HIU data push endpoint', httpStatus: 502 },
    'ABDM-2404': { code: 'ABDM-2404', message: 'Requested date range is outside consented period or invalid', httpStatus: 400 },
    'ABDM-2406': { code: 'ABDM-2406', message: 'Health information encryption or transfer processing failed', httpStatus: 500 },
    'ABDM-9999': { code: 'ABDM-9999', message: 'Internal HIP processing error', httpStatus: 500 },
});

const ABDM_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ABDM_TEXT_REGEX = /^[a-zA-Z0-9_\-@,. "':|()/]{1,255}$/;
const ABDM_PHONE_E164_REGEX = /^\+91-?[6-9]\d{9}$|^\+[1-9]\d{7,14}$/;

/**
 * Formats a Date into strict ABDM HIE-CM v3 ISO-8601 UTC millisecond format (YYYY-MM-DDTHH:mm:ss.SSSZ).
 */
function formatAbdmTimestamp(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) {
        throw new Error('Invalid date provided to formatAbdmTimestamp()');
    }
    return d.toISOString();
}

/**
 * Builds required HIE-CM v3 Gateway headers.
 */
function buildGatewayHeaders({ accessToken, cmId, hipId, requestId, timestamp, linkToken, omitHipIdHeader = false } = {}) {
    const cleanCmId = String(cmId || '').trim();
    const cleanHipId = String(hipId || '').trim();
    if (!cleanCmId) throw new Error('X-CM-ID (cmId) is required for HIE-CM v3 gateway headers');
    if (!omitHipIdHeader && !cleanHipId) {
        throw new Error('X-HIP-ID (hipId) is required for HIE-CM v3 gateway headers');
    }

    const reqId = requestId !== undefined && requestId !== null ? String(requestId).trim() : uuidv4();
    if (!UUID_REGEX.test(reqId)) {
        throw new Error(`REQUEST-ID must be a valid UUID string (got '${reqId}')`);
    }

    const ts = timestamp !== undefined && timestamp !== null
        ? formatAbdmTimestamp(timestamp)
        : formatAbdmTimestamp(new Date());

    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'REQUEST-ID': reqId,
        TIMESTAMP: ts,
        'X-CM-ID': cleanCmId,
    };

    if (!omitHipIdHeader && cleanHipId) {
        headers['X-HIP-ID'] = cleanHipId;
    }

    if (accessToken) {
        const cleanAuth = String(accessToken).trim().replace(/^Bearer\s+/i, '');
        if (cleanAuth) headers.Authorization = `Bearer ${cleanAuth}`;
    }

    if (linkToken) {
        const cleanLink = String(linkToken).trim();
        if (cleanLink) headers['X-LINK-TOKEN'] = cleanLink;
    }

    return headers;
}

/**
 * Validates one HIE-CM v3 care-context grouping object.
 * Enforces singular `hiType` (rejects `hiTypes`), valid HI_TYPE enum, non-empty `careContexts`,
 * and `group.count === group.careContexts.length`.
 */
function validateCareContextGroup(group) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
        throw new Error('Care context group must be a non-null object');
    }

    if (Object.prototype.hasOwnProperty.call(group, 'hiTypes')) {
        throw new Error("Care context group must use singular 'hiType' (string), not 'hiTypes' array per HIE-CM v3 specification");
    }

    if (typeof group.hiType !== 'string' || !HI_TYPE_SET.has(group.hiType)) {
        throw new Error(`Invalid or missing 'hiType': '${group.hiType}'. Must be one of: ${HI_TYPES.join(', ')}`);
    }

    if (!Array.isArray(group.careContexts) || group.careContexts.length === 0) {
        throw new Error("'careContexts' must be a non-empty array");
    }

    for (let i = 0; i < group.careContexts.length; i += 1) {
        const cc = group.careContexts[i];
        if (!cc || typeof cc !== 'object') {
            throw new Error(`careContexts[${i}] must be an object`);
        }
        if (!cc.referenceNumber || typeof cc.referenceNumber !== 'string' || !cc.referenceNumber.trim()) {
            throw new Error(`careContexts[${i}].referenceNumber must be a non-empty string`);
        }
        if (!cc.display || typeof cc.display !== 'string' || !cc.display.trim()) {
            throw new Error(`careContexts[${i}].display must be a non-empty string`);
        }
    }

    if (typeof group.count !== 'number' || !Number.isInteger(group.count) || group.count !== group.careContexts.length) {
        throw new Error(`Care context group 'count' (${group.count}) must equal careContexts.length (${group.careContexts.length})`);
    }

    return true;
}

function normalizeAbhaNumber14(abhaNumber) {
    validateAbhaNumberField(abhaNumber);
    return String(abhaNumber).replace(/\D/g, '');
}

function validateAbhaNumberField(abhaNumber) {
    if (abhaNumber === undefined || abhaNumber === null || abhaNumber === '') {
        throw new Error("'abhaNumber' is required");
    }
    const digits = String(abhaNumber).replace(/\D/g, '');
    if (digits.length !== 14) {
        throw new Error(`'abhaNumber' must contain 14 digits (got length ${digits.length})`);
    }
    return true;
}

function validateAbhaAddressField(abhaAddress) {
    if (typeof abhaAddress !== 'string' || !abhaAddress.trim() || !abhaAddress.includes('@')) {
        throw new Error("'abhaAddress' must be a valid ABHA address containing '@'");
    }
    return true;
}

/**
 * Validates payload for `POST /v3/token/generate-token`.
 */
function validateGenerateTokenPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Generate link token payload must be a non-null object');
    }
    validateAbhaNumberField(payload.abhaNumber);
    validateAbhaAddressField(payload.abhaAddress);

    if (typeof payload.name !== 'string' || !payload.name.trim()) {
        throw new Error("'name' is required in generate-token payload");
    }
    const gender = String(payload.gender || '').trim().toUpperCase();
    if (!['M', 'F', 'O', 'U'].includes(gender)) {
        throw new Error(`'gender' must be one of M, F, O, U (got '${payload.gender}')`);
    }
    const yob = Number(payload.yearOfBirth);
    const maxYear = new Date().getUTCFullYear() + 1;
    if (!Number.isInteger(yob) || yob < 1900 || yob > maxYear) {
        throw new Error(`'yearOfBirth' must be a valid year between 1900 and ${maxYear}`);
    }
    return true;
}

/**
 * Validates payload for `POST /hip/v3/link/carecontext`.
 */
function validateLinkCareContextPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Link care context payload must be a non-null object');
    }
    validateAbhaNumberField(payload.abhaNumber);
    validateAbhaAddressField(payload.abhaAddress);

    if (!Array.isArray(payload.patient) || payload.patient.length === 0) {
        throw new Error("'patient' must be a non-empty array");
    }

    for (let i = 0; i < payload.patient.length; i += 1) {
        const entry = payload.patient[i];
        if (!entry || typeof entry !== 'object') {
            throw new Error(`patient[${i}] must be an object`);
        }
        if (!entry.referenceNumber || typeof entry.referenceNumber !== 'string' || !entry.referenceNumber.trim()) {
            throw new Error(`patient[${i}].referenceNumber must be a non-empty string`);
        }
        if (!entry.display || typeof entry.display !== 'string' || !entry.display.trim()) {
            throw new Error(`patient[${i}].display must be a non-empty string`);
        }
        validateCareContextGroup(entry);
    }

    return true;
}

/**
 * Normalizes arbitrary strings to comply with ABDM Gateway's strict allowed character regex:
 * `^[a-zA-Z0-9_\-@,. "':|()/]{0,255}$`
 */
function sanitizeAbdmText(text, maxLength = 255, fallback = '') {
    let clean = String(text === undefined || text === null ? '' : text);
    clean = clean
        .replace(/<[^>]*>/g, ' ')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/;/g, ',')
        .replace(/[^a-zA-Z0-9_\-@,. "':|()/]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!clean) clean = fallback;
    if (maxLength > 0 && clean.length > maxLength) {
        if (maxLength > 3) {
            return `${clean.slice(0, maxLength - 3).trimEnd()}...`;
        }
        return clean.slice(0, maxLength);
    }
    return clean;
}

/**
 * Sanitizes care context `display` label so it stays <= 100 chars, non-empty,
 * matches ABDM allowed characters, and is free of markup or clinical diagnosis suffixes.
 */
function sanitizeCareContextDisplay(text) {
    let clean = String(text === undefined || text === null ? '' : text);
    // Strip HTML tags and control characters
    clean = clean.replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001F\u007F]/g, ' ');
    // Strip accidental clinical detail suffixes like "Diagnosis: ..." / "Symptoms: ..."
    clean = clean.replace(/\b(?:diagnosis|chief\s*complaint|symptoms?|allergies|medications?)\s*:\s*[^|;,\n]+/gi, ' ');
    // Mask any 12-digit Aadhaar-like numeric token
    clean = clean.replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '');
    // Clean dangling separators left after redaction
    clean = clean.replace(/[|;]+\s*$/g, '').replace(/^\s*[|;-]+/g, '');

    return sanitizeAbdmText(clean, 100, 'Medical Record');
}

module.exports = {
    HIP_V3_PATHS,
    HI_TYPES,
    HI_TYPE_SET,
    HI_TYPE_TO_FHIR_DOC_NAME,
    ABDM_ERROR_CODES,
    ABDM_TIMESTAMP_REGEX,
    UUID_REGEX,
    ABDM_TEXT_REGEX,
    ABDM_PHONE_E164_REGEX,
    formatAbdmTimestamp,
    buildGatewayHeaders,
    validateCareContextGroup,
    normalizeAbhaNumber14,
    validateGenerateTokenPayload,
    validateLinkCareContextPayload,
    sanitizeAbdmText,
    sanitizeCareContextDisplay,
};
