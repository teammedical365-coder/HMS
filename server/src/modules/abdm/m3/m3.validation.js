'use strict';
/**
 * m3.validation.js — Strict validation, verified HIE-CM v3 / HL7 enums, consent boundary
 * & retention enforcement, strict SPKI Base64 checks, replay window guards, and explicit RBAC
 * predicates for ABDM HIE-CM v3 Milestone 3 (M3 Retrieve / HIU).
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const abdmConfig = require('../abdm.config');
const m3Config = require('./m3.config');

const CLINICAL_HI_TYPES = Object.freeze([
    'OPConsultation',
    'Prescription',
    'DiagnosticReport',
    'DischargeSummary',
    'ImmunizationRecord',
    'WellnessRecord',
    'HealthDocumentRecord',
]);

const ALL_HI_TYPES = Object.freeze([...CLINICAL_HI_TYPES, 'Invoice']);

// Aligned with official HL7 v3-ActReason PurposeOfUse value set used by ABDM HIE-CM v3
const PURPOSE_CODES = Object.freeze({
    CAREMGT: 'Care Management',
    BTG: 'Break the Glass',
    PUBHLTH: 'Public Health',
    HPAYMT: 'Healthcare Payment',
    DSRCH: 'Disease Specific Healthcare Research',
    PATRQT: 'Self Requested',
});

const DEFAULT_PURPOSE_REF_URI = 'http://terminology.hl7.org/CodeSystem/v3-ActReason';
const ACCESS_MODES = Object.freeze(['VIEW', 'STORE', 'QUERY', 'STREAM']);
const FREQUENCY_UNITS = Object.freeze(['HOUR', 'DAY', 'WEEK', 'MONTH', 'YEAR']);

const CONSENT_REQUEST_STATUSES = Object.freeze([
    'INITIATED',
    'REQUESTED',
    'GRANTED',
    'DENIED',
    'EXPIRED',
    'REVOKED',
    'FAILED',
]);

const CONSENT_ARTEFACT_STATUSES = Object.freeze([
    'GRANTED',
    'REVOKED',
    'EXPIRED',
    'DENIED',
]);

const HEALTH_INFO_REQUEST_STATUSES = Object.freeze([
    'INITIATED',
    'REQUESTED',
    'ACKNOWLEDGED',
    'TRANSFERRING',
    'STAGED_UNVERIFIED',
    'PARTIAL_RECEIVED',
    'RECEIVED',
    'COMPLETED',
    'FAILED',
    'EXPIRED',
]);

const RECEIPT_SESSION_STATUSES = Object.freeze(['RECEIVED', 'PARTIAL_RECEIVED', 'FAILED']);
// HIU receipt statuses cover VALID/CORRUPTED/BLANK/ERRORED plus OK profile alias; pending live Sandbox Swagger lock
const RECEIPT_HI_STATUSES = Object.freeze(['VALID', 'OK', 'ERRORED', 'CORRUPTED', 'BLANK']);
const FHIR_VALIDATION_STATUSES = Object.freeze(['VALID', 'PARTIAL', 'INVALID_FHIR', 'CHECKSUM_FAILED']);
const CLIENT_FORBIDDEN_COMPLETION_FIELDS = Object.freeze([
    'status',
    'sessionStatus',
    'statusResponses',
    'hiStatus',
    'completed',
    'completedAt',
    'receiptSentAt',
    'receiptStatus',
]);
const ALLOWED_FHIR_BUNDLE_TYPES = new Set(['document', 'collection', 'searchset']);
const HI_TYPE_DETECTION_PATTERNS = Object.freeze([
    { hiType: 'Prescription', pattern: /prescription|medicationrequest|medicationstatement|440545006/i },
    { hiType: 'DiagnosticReport', pattern: /diagnostic\s*report|diagnosticreport|imagingstudy|721981007/i },
    { hiType: 'DischargeSummary', pattern: /discharge\s*summary|373942005/i },
    { hiType: 'ImmunizationRecord', pattern: /immunization|41000179103/i },
    { hiType: 'WellnessRecord', pattern: /wellness|vital\s*signs|85353-1|vitals/i },
    { hiType: 'OPConsultation', pattern: /op\s*consultation|outpatient|consult|371530004/i },
    { hiType: 'HealthDocumentRecord', pattern: /health\s*document|healthdocument|documentreference|419891008/i },
    { hiType: 'Invoice', pattern: /\binvoice\b|\bchargeitem\b|\bbilling\b|\bfinancial\b|invoicerecord/i },
]);
const AUDIT_OUTCOMES = Object.freeze(['SUCCESS', 'DENIED', 'FAILURE']);
const PATIENT_MODELS = Object.freeze(['User', 'ClinicPatient']);
const REQUESTER_IDENTIFIER_TYPES = Object.freeze(['REGNO', 'NMC']);
const IRREVERSIBLE_CONSENT_STATES = new Set(['REVOKED', 'EXPIRED', 'DENIED']);

// Linear-time ABHA PHR address validation (4..50 char local part before @sbx/@abdm)
const ABHA_ADDRESS_REGEX = /^[a-z0-9][a-z0-9._-]{2,48}[a-z0-9]@(sbx|abdm)$/;
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UUID_HEADER_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STRICT_ISO_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;

// DER OID bytes for SPKI verification:
// Reject Montgomery RFC 8410 id-X25519 (1.3.101.110 = 2B 65 6E); require ecPublicKey (1.2.840.10045.2.1)
const DER_OID_EC_PUBLIC_KEY = Buffer.from([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
const DER_OID_X25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x6e]);

// Explicit normalized RBAC mapping (NO raw substring matching such as role.includes('lab'))
const M3_CLINICAL_PRACTITIONER_COMPACTS = new Set([
    'doctor',
    'clinicdoctor',
    'resident',
    'residentdoctor',
    'nurse',
    'staffnurse',
    'headnurse',
    'labornurse',
    'maternitynurse',
]);

// Assistants and Receptionists are denied by default and may access HIU ONLY when explicitly granted an ABDM HIU custom permission
const M3_ASSISTANT_ASSISTED_COMPACTS = new Set([
    'doctorassistant',
    'assistant',
    'clinicalassistant',
]);

const M3_RECEPTION_ASSISTED_COMPACTS = new Set([
    'reception',
    'receptionist',
    'frontdesk',
]);

const M3_ADMIN_GOVERNANCE_COMPACTS = new Set([
    'hospitaladmin',
    'hospitaladministrator',
    'clinicadmin',
    'clinicadministrator',
    'facilityadmin',
]);

// Retained alias covering practitioners + governance admins for policy reporting
const M3_CLINICAL_ROLE_COMPACTS = new Set([
    ...M3_CLINICAL_PRACTITIONER_COMPACTS,
    ...M3_ADMIN_GOVERNANCE_COMPACTS,
]);

const M3_DENIED_ROLE_COMPACTS = new Set([
    'accountant',
    'pharmacist',
    'pharmacy',
    'lab',
    'labadmin',
    'labmanager',
    'labreceptionist',
    'labtechnician',
    'technician',
    'pathologist',
    'pathology',
    'phlebotomist',
    'samplecollector',
    'samplecollection',
    'labaccountant',
    'cashier',
    'billing',
    'billingstaff',
    'otmanager',
    'otstaff',
    'doctorassistant',
    'assistant',
    'clinicalassistant',
    'reception',
    'receptionist',
]);

const M3_CUSTOM_PERMISSIONS = Object.freeze({
    INITIATE: ['abdm_hiu_manage', 'abdm_manage', 'visit_diagnose'],
    VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage', 'visit_diagnose'],
    DECRYPT_FHIR: ['abdm_hiu_view', 'abdm_hiu_manage', 'visit_diagnose'],
    VIEW_RECORDS: ['abdm_hiu_view', 'abdm_hiu_manage', 'visit_diagnose'],
    ADMIN_PURGE: ['abdm_hiu_manage', 'abdm_manage'],
    READINESS: ['abdm_hiu_manage', 'abdm_manage', 'admin_manage_roles', 'admin_view_stats'],
});

const FREQUENCY_UNIT_MS = Object.freeze({
    HOUR: 60 * 60 * 1000,
    DAY: 24 * 60 * 60 * 1000,
    WEEK: 7 * 24 * 60 * 60 * 1000,
    MONTH: 30 * 24 * 60 * 60 * 1000,
    YEAR: 365 * 24 * 60 * 60 * 1000,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_ALLOWANCE_MS = 5 * 60 * 1000;

function trimStr(val) {
    return String(val === undefined || val === null ? '' : val).trim();
}

function parseIsoDate(raw) {
    if (raw instanceof Date) {
        return Number.isNaN(raw.getTime()) ? null : new Date(raw.getTime());
    }
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const str = trimStr(raw);
    if (!str) return null;
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? null : d;
}

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function decodeStrictBase64(raw) {
    const cleaned = trimStr(raw);
    if (!cleaned || cleaned.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(cleaned)) {
        return null;
    }
    return Buffer.from(cleaned, 'base64');
}

function readDerLength(buf, offset) {
    if (offset >= buf.length) return null;
    const first = buf[offset];
    if ((first & 0x80) === 0) {
        return { length: first, headerBytes: 1 };
    }
    const numBytes = first & 0x7f;
    if (numBytes === 0 || numBytes > 2 || offset + 1 + numBytes > buf.length) return null;
    let length = 0;
    for (let i = 0; i < numBytes; i += 1) {
        length = (length << 8) | buf[offset + 1 + i];
    }
    return { length, headerBytes: 1 + numBytes };
}

/**
 * Strictly validate ABDM Fidelius short-Weierstrass Curve25519 (Wei25519) public keys unconditionally
 * (regardless of ABDM_M3_FIDELIUS_ENABLED), rejecting P-256/secp256r1, X25519, off-curve, and torsion keys.
 * Accepts canonical 309-byte BouncyCastle X.509 SPKI DER or canonical 65-byte uncompressed (0x04||X||Y).
 */
function inspectSpkiDerPublicKey(derBuf) {
    if (!Buffer.isBuffer(derBuf) || derBuf.length === 0) {
        return { valid: false, reason: 'Public key bytes cannot be empty' };
    }
    if (derBuf.includes(DER_OID_X25519)) {
        return {
            valid: false,
            reason: 'Montgomery X25519 (OID 1.3.101.110) is incompatible with ABDM Fidelius short-Weierstrass Curve25519',
        };
    }

    const m3Crypto = require('./m3.crypto.service');

    if (derBuf.length === 65 && derBuf[0] === 0x04) {
        try {
            m3Crypto.parsePublicKey(derBuf.toString('base64'));
            return { valid: true, reason: '' };
        } catch (err) {
            return { valid: false, reason: (err && err.message) || 'Invalid uncompressed Curve25519 public key point' };
        }
    }

    if (derBuf.length < 42 || derBuf[0] !== 0x30) {
        return {
            valid: false,
            reason: 'Public key must be canonical 309-byte Wei25519 X.509 ASN.1 DER SubjectPublicKeyInfo or 65-byte uncompressed point',
        };
    }
    const outer = readDerLength(derBuf, 1);
    if (!outer || 1 + outer.headerBytes + outer.length !== derBuf.length) {
        return { valid: false, reason: 'Public key DER SEQUENCE length mismatch' };
    }
    const algOffset = 1 + outer.headerBytes;
    if (derBuf[algOffset] !== 0x30) {
        return { valid: false, reason: 'Missing SPKI AlgorithmIdentifier SEQUENCE' };
    }
    const algLen = readDerLength(derBuf, algOffset + 1);
    if (!algLen) return { valid: false, reason: 'Malformed SPKI AlgorithmIdentifier' };
    const algEnd = algOffset + 1 + algLen.headerBytes + algLen.length;
    if (algEnd >= derBuf.length || derBuf[algEnd] !== 0x03) {
        return { valid: false, reason: 'Missing SPKI subjectPublicKey BIT STRING' };
    }
    const algSlice = derBuf.subarray(algOffset, algEnd);
    if (!algSlice.includes(DER_OID_EC_PUBLIC_KEY)) {
        return { valid: false, reason: 'SPKI AlgorithmIdentifier must declare EC public key OID (1.2.840.10045.2.1)' };
    }
    const bitLen = readDerLength(derBuf, algEnd + 1);
    if (!bitLen || algEnd + 1 + bitLen.headerBytes + bitLen.length !== derBuf.length) {
        return { valid: false, reason: 'Malformed SPKI BIT STRING length' };
    }
    const bitPayloadOffset = algEnd + 1 + bitLen.headerBytes;
    if (bitLen.length < 66 || derBuf[bitPayloadOffset] !== 0x00) {
        return {
            valid: false,
            reason: 'Unsupported EC curve or SPKI structure: expected canonical 309-byte BouncyCastle short-Weierstrass Curve25519 X.509 SPKI DER',
        };
    }

    const expectedLen = m3Crypto.FIDELIUS_X509_SPKI_HEADER.length + 65;
    if (derBuf.length !== expectedLen) {
        return {
            valid: false,
            reason: `Unsupported EC curve SPKI length (${derBuf.length} bytes; P-256/secp256r1/unsupported curves rejected, expected ${expectedLen}-byte Wei25519 SPKI DER)`,
        };
    }
    const headerSlice = derBuf.subarray(0, m3Crypto.FIDELIUS_X509_SPKI_HEADER.length);
    if (!crypto.timingSafeEqual(headerSlice, m3Crypto.FIDELIUS_X509_SPKI_HEADER)) {
        return {
            valid: false,
            reason: 'Unsupported EC curve parameters in X.509 SPKI header (must match ABDM Fidelius short-Weierstrass Curve25519 / Wei25519)',
        };
    }

    try {
        m3Crypto.parsePublicKey(derBuf.toString('base64'));
        return { valid: true, reason: '' };
    } catch (err) {
        return { valid: false, reason: (err && err.message) || 'Invalid Wei25519 X.509 SPKI public key point or subgroup' };
    }
}

/**
 * Validate patient ABHA PHR address and enforce environment suffix alignment.
 */
function validateAbhaAddress(rawAddress, { env = abdmConfig.env, strictEnvSuffix = true } = {}) {
    const normalized = trimStr(rawAddress).toLowerCase();
    if (!normalized) {
        return { ok: false, value: '', errors: ['Patient ABHA address is required'] };
    }
    if (!ABHA_ADDRESS_REGEX.test(normalized)) {
        return {
            ok: false,
            value: normalized,
            errors: ['Invalid ABHA address format (expected <identifier>@sbx or <identifier>@abdm)'],
        };
    }

    const suffix = normalized.split('@')[1];
    const normalizedEnv = trimStr(env).toLowerCase();
    if (strictEnvSuffix && normalizedEnv === 'sandbox' && suffix !== 'sbx') {
        return {
            ok: false,
            value: normalized,
            errors: ['Sandbox ABDM environment requires an @sbx ABHA address'],
        };
    }
    if (strictEnvSuffix && normalizedEnv === 'production' && suffix !== 'abdm') {
        return {
            ok: false,
            value: normalized,
            errors: ['Production ABDM environment requires an @abdm ABHA address'],
        };
    }

    return { ok: true, value: normalized, errors: [] };
}

/**
 * Validate requested Health Information Types against NHA canonical enums.
 */
function validateHiTypes(rawHiTypes, { allowInvoice = false, required = true } = {}) {
    if (rawHiTypes === undefined || rawHiTypes === null) {
        return required
            ? { ok: false, value: [], errors: ['hiTypes array is required'] }
            : { ok: true, value: [], errors: [] };
    }
    if (!Array.isArray(rawHiTypes)) {
        return { ok: false, value: [], errors: ['hiTypes must be an array'] };
    }

    const allowed = new Set(allowInvoice ? ALL_HI_TYPES : CLINICAL_HI_TYPES);
    const deduped = [];
    const seen = new Set();
    const errors = [];

    for (const item of rawHiTypes) {
        const cleaned = trimStr(item);
        if (!cleaned) {
            errors.push('hiTypes entries must be non-empty strings');
            continue;
        }
        if (!allowed.has(cleaned)) {
            errors.push(`Unsupported hiType '${cleaned}'`);
            continue;
        }
        if (!seen.has(cleaned)) {
            seen.add(cleaned);
            deduped.push(cleaned);
        }
    }

    if (required && deduped.length === 0 && errors.length === 0) {
        errors.push('At least one valid hiType is required');
    }

    return { ok: errors.length === 0, value: deduped, errors };
}

/**
 * Validate HL7 v3-ActReason PurposeOfUse consent code payload (CAREMGT, BTG, PUBHLTH, HPAYMT, DSRCH, PATRQT).
 */
function validatePurpose(rawPurpose) {
    if (rawPurpose === undefined || rawPurpose === null || rawPurpose === '') {
        return {
            ok: true,
            value: {
                code: 'CAREMGT',
                text: PURPOSE_CODES.CAREMGT,
                refUri: DEFAULT_PURPOSE_REF_URI,
            },
            errors: [],
        };
    }

    const code = isPlainObject(rawPurpose)
        ? trimStr(rawPurpose.code).toUpperCase()
        : trimStr(rawPurpose).toUpperCase();

    if (!code || !Object.prototype.hasOwnProperty.call(PURPOSE_CODES, code)) {
        return {
            ok: false,
            value: null,
            errors: [`Invalid purpose code '${code || ''}'`],
        };
    }

    const text = isPlainObject(rawPurpose) && trimStr(rawPurpose.text)
        ? trimStr(rawPurpose.text).slice(0, 120)
        : PURPOSE_CODES[code];
    const refUri = isPlainObject(rawPurpose) && trimStr(rawPurpose.refUri)
        ? trimStr(rawPurpose.refUri).slice(0, 200)
        : DEFAULT_PURPOSE_REF_URI;

    return {
        ok: true,
        value: { code, text, refUri },
        errors: [],
    };
}

/**
 * Validate ABDM consent permission block (accessMode, dateRange, dataEraseAt, frequency).
 */
function validatePermission(
    rawPermission,
    { now = new Date(), maxLookbackDays = m3Config.maxLookbackDays, maxEraseDays = m3Config.maxDataEraseDays } = {}
) {
    if (!isPlainObject(rawPermission)) {
        return { ok: false, value: null, errors: ['permission object is required'] };
    }

    const errors = [];
    const nowDate = parseIsoDate(now) || new Date();

    const accessMode = trimStr(rawPermission.accessMode || 'VIEW').toUpperCase();
    if (!ACCESS_MODES.includes(accessMode)) {
        errors.push(`Invalid permission.accessMode '${accessMode}'`);
    }

    const dr = rawPermission.dateRange;
    let fromDate = null;
    let toDate = null;
    if (!isPlainObject(dr)) {
        errors.push('permission.dateRange with from and to ISO timestamps is required');
    } else {
        fromDate = parseIsoDate(dr.from);
        toDate = parseIsoDate(dr.to);
        if (!fromDate || !toDate) {
            errors.push('permission.dateRange.from and permission.dateRange.to must be valid dates');
        } else {
            if (fromDate.getTime() > toDate.getTime()) {
                errors.push('permission.dateRange.from cannot be after permission.dateRange.to');
            }
            if (toDate.getTime() > nowDate.getTime() + CLOCK_SKEW_ALLOWANCE_MS) {
                errors.push('permission.dateRange.to cannot extend into the future');
            }
            if ((toDate.getTime() - fromDate.getTime()) > maxLookbackDays * DAY_MS) {
                errors.push(`permission.dateRange window exceeds maximum allowed lookback of ${maxLookbackDays} days`);
            }
        }
    }

    const eraseDate = parseIsoDate(rawPermission.dataEraseAt);
    if (!eraseDate) {
        errors.push('permission.dataEraseAt must be a valid future ISO timestamp');
    } else {
        if (eraseDate.getTime() <= nowDate.getTime()) {
            errors.push('permission.dataEraseAt must be strictly in the future');
        }
        if (toDate && eraseDate.getTime() < toDate.getTime()) {
            errors.push('permission.dataEraseAt cannot precede permission.dateRange.to');
        }
        if ((eraseDate.getTime() - nowDate.getTime()) > maxEraseDays * DAY_MS) {
            errors.push(`permission.dataEraseAt exceeds maximum retention limit of ${maxEraseDays} days`);
        }
    }

    const freqRaw = rawPermission.frequency === undefined ? {} : rawPermission.frequency;
    let frequency = { unit: 'HOUR', value: 1, repeats: 0 };
    if (!isPlainObject(freqRaw)) {
        errors.push('permission.frequency must be an object when provided');
    } else {
        const unit = trimStr(freqRaw.unit || 'HOUR').toUpperCase();
        const value = freqRaw.value === undefined ? 1 : Number(freqRaw.value);
        const repeats = freqRaw.repeats === undefined ? 0 : Number(freqRaw.repeats);

        if (!FREQUENCY_UNITS.includes(unit)) {
            errors.push(`Invalid permission.frequency.unit '${unit}'`);
        }
        if (!Number.isInteger(value) || value < 1 || value > 366) {
            errors.push('permission.frequency.value must be an integer between 1 and 366');
        }
        if (!Number.isInteger(repeats) || repeats < 0 || repeats > 100) {
            errors.push('permission.frequency.repeats must be an integer between 0 and 100');
        }
        frequency = { unit, value, repeats };
    }

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            accessMode,
            dateRange: { from: fromDate, to: toDate },
            dataEraseAt: eraseDate,
            frequency,
        } : null,
        errors,
    };
}

/**
 * Validate consent request payload before invoking HIE-CM v3 consent/v3/request/init.
 */
function validateConsentRequestInput(
    input,
    { now = new Date(), env = abdmConfig.env, allowInvoice = false, requirePractitionerReg = false } = {}
) {
    if (!isPlainObject(input)) {
        return { ok: false, value: null, errors: ['Request payload must be an object'] };
    }

    const errors = [];
    const abhaCheck = validateAbhaAddress(input.patientAbhaAddress, { env, strictEnvSuffix: true });
    if (!abhaCheck.ok) errors.push(...abhaCheck.errors);

    const purposeCheck = validatePurpose(input.purpose);
    if (!purposeCheck.ok) errors.push(...purposeCheck.errors);

    const hiTypesCheck = validateHiTypes(input.hiTypes, { allowInvoice, required: true });
    if (!hiTypesCheck.ok) errors.push(...hiTypesCheck.errors);

    const permissionCheck = validatePermission(input.permission, { now });
    if (!permissionCheck.ok) errors.push(...permissionCheck.errors);

    let patientId = null;
    if (input.patientId !== undefined && input.patientId !== null && trimStr(input.patientId) !== '') {
        if (!mongoose.Types.ObjectId.isValid(trimStr(input.patientId))) {
            errors.push('Valid Mongo ObjectId is required for patientId when provided');
        } else {
            patientId = trimStr(input.patientId);
        }
    }

    const patientModel = input.patientModel === undefined || trimStr(input.patientModel) === ''
        ? 'User'
        : trimStr(input.patientModel);
    if (!PATIENT_MODELS.includes(patientModel)) {
        errors.push(`patientModel must be one of ${PATIENT_MODELS.join(', ')}`);
    }

    let requester = null;
    if (!isPlainObject(input.requester) || !trimStr(input.requester.name)) {
        errors.push('requester.name is required');
    } else {
        const reqIdent = isPlainObject(input.requester.identifier) ? input.requester.identifier : {};
        const identType = trimStr(reqIdent.type || 'REGNO').toUpperCase().slice(0, 32);
        const identValue = trimStr(reqIdent.value || '').slice(0, 64);
        const identSystem = trimStr(reqIdent.system || 'https://www.nmc.org.in').slice(0, 200);
        if (!REQUESTER_IDENTIFIER_TYPES.includes(identType)) {
            errors.push(`Unsupported requester.identifier.type '${identType}' (expected REGNO or NMC)`);
        }
        if (requirePractitionerReg && !identValue) {
            errors.push('requester.identifier.value (practitioner registration number) is required');
        }
        requester = {
            name: trimStr(input.requester.name).slice(0, 120),
            identifier: {
                type: identType,
                value: identValue,
                system: identSystem,
            },
        };
    }

    const hipId = input.hipId ? trimStr(input.hipId).slice(0, 64) : null;

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            patientId,
            patientModel,
            patientAbhaAddress: abhaCheck.value,
            hipId,
            requester,
            purpose: purposeCheck.value,
            hiTypes: hiTypesCheck.value,
            permission: permissionCheck.value,
        } : null,
        errors,
    };
}

/**
 * Validate Curve25519 ECDH keyMaterial strictly: exact Base64, ASN.1 SPKI DER framing,
 * reject RFC 8410 X25519 OID, valid expiry, and exact 32-byte Base64 nonce.
 */
function validateKeyMaterial(rawKm, { now = new Date(), requireFutureExpiry = true } = {}) {
    if (!isPlainObject(rawKm)) {
        return { ok: false, value: null, errors: ['keyMaterial object is required'] };
    }
    const errors = [];
    const nowDate = parseIsoDate(now) || new Date();

    const cryptoAlg = trimStr(rawKm.cryptoAlg);
    if (cryptoAlg !== 'ECDH') {
        errors.push(`Unsupported keyMaterial.cryptoAlg '${cryptoAlg}' (expected ECDH)`);
    }

    const curveRaw = trimStr(rawKm.curve);
    if (curveRaw.toLowerCase() !== 'curve25519') {
        errors.push(`Unsupported keyMaterial.curve '${curveRaw}' (expected Curve25519)`);
    }

    const dh = rawKm.dhPublicKey;
    let expiryDate = null;
    let keyValue = '';
    let parameters = 'Curve25519/32byte random key';
    if (!isPlainObject(dh)) {
        errors.push('keyMaterial.dhPublicKey object is required');
    } else {
        keyValue = trimStr(dh.keyValue);
        const decodedKey = decodeStrictBase64(keyValue);
        if (!decodedKey) {
            errors.push('keyMaterial.dhPublicKey.keyValue must be valid strict Base64');
        } else {
            const spkiCheck = inspectSpkiDerPublicKey(decodedKey);
            if (!spkiCheck.valid) errors.push(spkiCheck.reason);
        }

        expiryDate = parseIsoDate(dh.expiry);
        if (!expiryDate) {
            errors.push('keyMaterial.dhPublicKey.expiry must be a valid ISO timestamp');
        } else if (requireFutureExpiry && expiryDate.getTime() <= nowDate.getTime()) {
            errors.push('keyMaterial.dhPublicKey.expiry has already expired');
        }
        if (trimStr(dh.parameters)) {
            parameters = trimStr(dh.parameters).slice(0, 120);
        }
    }

    const nonce = trimStr(rawKm.nonce);
    const nonceBytes = decodeStrictBase64(nonce);
    if (!nonceBytes || nonceBytes.length !== 32) {
        errors.push('keyMaterial.nonce must be valid strict Base64 encoding exactly 32 random bytes');
    }

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            cryptoAlg,
            curve: 'Curve25519',
            dhPublicKey: {
                expiry: expiryDate,
                parameters,
                keyValue,
            },
            nonce,
        } : null,
        errors,
    };
}

/**
 * Enforce active Consent Artefact status, accessMode, frequency/repeats, dateRange, hiTypes,
 * SSRF-hardened dataPushUrl, and keyMaterial before issuing health-information/request.
 */
function validateHealthInfoRequestInput({
    consentArtefact,
    dateRange = null,
    dataPushUrl = m3Config.resolveDataPushUrl(),
    keyMaterial = null,
    requestedHiTypes = null,
    completedFetchCount = 0,
    lastFetchAt = null,
    now = new Date(),
} = {}) {
    const errors = [];
    const nowDate = parseIsoDate(now) || new Date();

    if (!isPlainObject(consentArtefact) || !trimStr(consentArtefact.consentId)) {
        return { ok: false, value: null, errors: ['Valid Consent Artefact is required'] };
    }

    if (consentArtefact.status !== 'GRANTED') {
        errors.push(`Consent Artefact status is '${consentArtefact.status}' (must be GRANTED)`);
    }
    if (consentArtefact.revokedAt) {
        errors.push('Consent Artefact has been revoked');
    }
    if (consentArtefact.purpose && consentArtefact.purpose.code !== undefined) {
        const purposeCode = trimStr(consentArtefact.purpose.code).toUpperCase();
        if (!purposeCode || !Object.prototype.hasOwnProperty.call(PURPOSE_CODES, purposeCode)) {
            errors.push(`Consent Artefact carries unsupported purpose.code '${purposeCode || ''}'`);
        }
    }

    const perm = consentArtefact.permission || {};
    const accessMode = trimStr(perm.accessMode || 'VIEW').toUpperCase();
    if (!ACCESS_MODES.includes(accessMode)) {
        errors.push(`Unsupported Consent Artefact accessMode '${accessMode}'`);
    }

    const eraseAt = parseIsoDate(perm.dataEraseAt);
    if (!eraseAt || eraseAt.getTime() <= nowDate.getTime()) {
        errors.push('Consent Artefact has expired (dataEraseAt reached)');
    }

    // Frequency / repeat quota check
    const freq = isPlainObject(perm.frequency) ? perm.frequency : { unit: 'HOUR', value: 1, repeats: 0 };
    const maxRepeats = Number.isInteger(freq.repeats) ? freq.repeats : Number(freq.repeats || 0);
    const maxAllowedFetches = Math.max(1, maxRepeats + 1);
    if (Number.isFinite(completedFetchCount) && completedFetchCount >= maxAllowedFetches) {
        errors.push(`Consent Artefact fetch quota exhausted (${completedFetchCount}/${maxAllowedFetches})`);
    }
    if (lastFetchAt && completedFetchCount > 0) {
        const lastDate = parseIsoDate(lastFetchAt);
        const unitMs = FREQUENCY_UNIT_MS[trimStr(freq.unit || 'HOUR').toUpperCase()] || FREQUENCY_UNIT_MS.HOUR;
        const val = Math.max(1, Number(freq.value || 1));
        if (lastDate && (nowDate.getTime() - lastDate.getTime()) < (val * unitMs)) {
            errors.push('Consent Artefact frequency cooldown interval has not elapsed since last request');
        }
    }

    const artFrom = parseIsoDate(perm.dateRange && perm.dateRange.from);
    const artTo = parseIsoDate(perm.dateRange && perm.dateRange.to);
    if (!artFrom || !artTo) {
        errors.push('Consent Artefact permission.dateRange is missing valid bounds');
    }

    let effFrom = artFrom;
    let effTo = artTo;
    if (dateRange !== undefined && dateRange !== null) {
        if (!isPlainObject(dateRange)) {
            errors.push('dateRange must be an object with from and to dates');
        } else {
            effFrom = parseIsoDate(dateRange.from);
            effTo = parseIsoDate(dateRange.to);
            if (!effFrom || !effTo) {
                errors.push('Requested dateRange.from and dateRange.to must be valid dates');
            } else {
                if (effFrom.getTime() > effTo.getTime()) {
                    errors.push('Requested dateRange.from cannot exceed dateRange.to');
                }
                if (artFrom && effFrom.getTime() < artFrom.getTime()) {
                    errors.push('Requested dateRange.from falls before Consent Artefact permission start');
                }
                if (artTo && effTo.getTime() > artTo.getTime()) {
                    errors.push('Requested dateRange.to exceeds Consent Artefact permission end');
                }
            }
        }
    }

    if (requestedHiTypes !== undefined && requestedHiTypes !== null) {
        const hiCheck = validateHiTypes(requestedHiTypes, { allowInvoice: true, required: true });
        if (!hiCheck.ok) {
            errors.push(...hiCheck.errors);
        } else {
            const grantedSet = new Set(Array.isArray(consentArtefact.hiTypes) ? consentArtefact.hiTypes : []);
            for (const typeName of hiCheck.value) {
                if (!grantedSet.has(typeName)) {
                    errors.push(`Requested hiType '${typeName}' is not authorized by the Consent Artefact`);
                }
            }
        }
    }

    const pushCheck = m3Config.inspectDataPushUrl(dataPushUrl);
    if (!pushCheck.valid) {
        errors.push(pushCheck.reason || 'Invalid M3 dataPushUrl');
    }

    if (keyMaterial !== undefined && keyMaterial !== null) {
        const kmCheck = validateKeyMaterial(keyMaterial, { now: nowDate, requireFutureExpiry: true });
        if (!kmCheck.ok) errors.push(...kmCheck.errors);
    }

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            consentId: trimStr(consentArtefact.consentId),
            accessMode,
            storeAllowed: accessMode === 'STORE',
            dateRange: { from: effFrom, to: effTo },
            dataPushUrl: pushCheck.normalized,
        } : null,
        errors,
    };
}

/**
 * Enforce current active Consent Artefact + non-expired retention deadline on every read, view, and download.
 */
function validateRecordAccess({ consentArtefact, retrievedRecord, accessType = 'VIEW', now = new Date() } = {}) {
    const errors = [];
    const nowDate = parseIsoDate(now) || new Date();
    const normalizedAccess = trimStr(accessType || 'VIEW').toUpperCase();

    if (!isPlainObject(consentArtefact) || !trimStr(consentArtefact.consentId)) {
        errors.push('Valid governing Consent Artefact is required for record access');
    } else {
        if (consentArtefact.status !== 'GRANTED' || consentArtefact.revokedAt || consentArtefact.supersededByConsentId) {
            const stateLabel = consentArtefact.revokedAt
                ? 'REVOKED'
                : (consentArtefact.supersededByConsentId ? 'SUPERSEDED' : consentArtefact.status);
            errors.push(`Access denied: governing Consent Artefact is '${stateLabel}'`);
        }
        const artEraseAt = parseIsoDate(consentArtefact.permission && consentArtefact.permission.dataEraseAt);
        if (!artEraseAt || artEraseAt.getTime() <= nowDate.getTime()) {
            errors.push('Access denied: Consent Artefact dataEraseAt deadline has elapsed');
        }
        const mode = trimStr((consentArtefact.permission && consentArtefact.permission.accessMode) || 'VIEW').toUpperCase();
        if (normalizedAccess === 'DOWNLOAD' && mode === 'VIEW') {
            errors.push('Access denied: Consent Artefact permits VIEW only and prohibits offline DOWNLOAD');
        }
        if (
            retrievedRecord &&
            trimStr(retrievedRecord.hiType) &&
            Array.isArray(consentArtefact.hiTypes) &&
            consentArtefact.hiTypes.length > 0 &&
            !consentArtefact.hiTypes.includes(trimStr(retrievedRecord.hiType))
        ) {
            errors.push(`Access denied: HI type '${trimStr(retrievedRecord.hiType)}' is no longer permitted by the current Consent Artefact`);
        }
    }

    if (!isPlainObject(retrievedRecord)) {
        errors.push('Valid retrieved record document is required');
    } else {
        if (retrievedRecord.purgedAt) {
            errors.push('Access denied: retrieved record payload has been purged');
        }
        const recEraseAt = parseIsoDate(retrievedRecord.dataEraseAt);
        if (!recEraseAt || recEraseAt.getTime() <= nowDate.getTime()) {
            errors.push('Access denied: retrieved record retention window (dataEraseAt) has expired');
        }
    }

    return { ok: errors.length === 0, errors };
}

/**
 * Validate mandatory REQUEST-ID UUID header format for ABDM data-push calls.
 */
function validatePushRequestId(rawRequestId) {
    if (typeof rawRequestId !== 'string') {
        return { ok: false, value: null, reason: 'Missing mandatory REQUEST-ID header' };
    }
    const trimmed = trimStr(rawRequestId);
    if (!trimmed) {
        return { ok: false, value: null, reason: 'Missing mandatory REQUEST-ID header' };
    }
    if (!UUID_HEADER_REGEX.test(trimmed)) {
        return { ok: false, value: null, reason: 'REQUEST-ID header must be a valid UUID' };
    }
    return { ok: true, value: trimmed.toLowerCase(), reason: '' };
}

/**
 * Validate timestamp format and drift for replay protection (+/- 15 min default).
 */
function validateReplayWindow(rawTimestamp, { now = new Date(), maxDriftMs = m3Config.callbackReplayDriftMs } = {}) {
    if (rawTimestamp instanceof Date) {
        const tsMs = rawTimestamp.getTime();
        if (Number.isNaN(tsMs)) {
            return { ok: false, reason: 'Invalid TIMESTAMP value' };
        }
        const nowDate = parseIsoDate(now) || new Date();
        if (Math.abs(nowDate.getTime() - tsMs) > maxDriftMs) {
            return { ok: false, reason: 'Timestamp falls outside allowed anti-replay window' };
        }
        return { ok: true, timestamp: new Date(tsMs) };
    }
    if (typeof rawTimestamp !== 'string' || !trimStr(rawTimestamp)) {
        return { ok: false, reason: 'Missing mandatory TIMESTAMP header' };
    }
    const clean = trimStr(rawTimestamp);
    if (!STRICT_ISO_DATETIME_REGEX.test(clean)) {
        return { ok: false, reason: 'Malformed TIMESTAMP header (expected ISO-8601 UTC/offset datetime)' };
    }
    const ts = parseIsoDate(clean);
    if (!ts) {
        return { ok: false, reason: 'Malformed TIMESTAMP header' };
    }
    const nowDate = parseIsoDate(now) || new Date();
    if (Math.abs(nowDate.getTime() - ts.getTime()) > maxDriftMs) {
        return { ok: false, reason: 'Timestamp falls outside allowed anti-replay window' };
    }
    return { ok: true, timestamp: ts };
}

/**
 * Validate incoming peer HIP -> HIU dataPushUrl payload structure, bounds, and keyMaterial.
 */
function validateDataPushPayload(payload, { now = new Date(), maxPageCount = m3Config.maxPageCount, maxEntriesPerPage = m3Config.maxEntriesPerPage, requireFutureKeyExpiry = true } = {}) {
    if (!isPlainObject(payload)) {
        return { ok: false, value: null, errors: ['Data push payload must be a JSON object'] };
    }
    const errors = [];
    const transactionId = trimStr(payload.transactionId);
    if (!transactionId || transactionId.length > 128) {
        errors.push('Valid transactionId is required');
    }

    const pageCount = Number(payload.pageCount);
    const pageNumber = Number(payload.pageNumber);
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > maxPageCount) {
        errors.push(`pageCount must be an integer between 1 and ${maxPageCount}`);
    }
    if (!Number.isInteger(pageNumber) || pageNumber < 0 || (Number.isInteger(pageCount) && pageNumber >= pageCount)) {
        errors.push('pageNumber must be a non-negative integer strictly less than pageCount');
    }

    const kmCheck = validateKeyMaterial(payload.keyMaterial, { now, requireFutureExpiry: requireFutureKeyExpiry });
    if (!kmCheck.ok) errors.push(...kmCheck.errors);

    if (!Array.isArray(payload.entries) || payload.entries.length === 0) {
        errors.push('entries must be a non-empty array');
    } else if (payload.entries.length > maxEntriesPerPage) {
        errors.push(`entries length exceeds per-page limit of ${maxEntriesPerPage}`);
    } else {
        payload.entries.forEach((entry, idx) => {
            if (!isPlainObject(entry)) {
                errors.push(`entries[${idx}] must be an object`);
                return;
            }
            if (!trimStr(entry.content)) errors.push(`entries[${idx}].content is required`);
            if (!trimStr(entry.careContextReference)) errors.push(`entries[${idx}].careContextReference is required`);
            if (entry.checksum !== undefined && entry.checksum !== null && trimStr(entry.checksum) === '') {
                errors.push(`entries[${idx}].checksum must be non-empty when supplied`);
            }
        });
    }

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            transactionId,
            pageNumber,
            pageCount,
            keyMaterial: kmCheck.value,
            entryCount: payload.entries.length,
        } : null,
        errors,
    };
}

/**
 * Validate outbound HIE-CM v3 HIU receipt notification payload.
 */
function validateReceiptNotification(payload) {
    if (!isPlainObject(payload)) {
        return { ok: false, value: null, errors: ['Receipt notification payload must be an object'] };
    }
    const errors = [];
    const sessionStatus = trimStr(payload.sessionStatus).toUpperCase();
    if (!RECEIPT_SESSION_STATUSES.includes(sessionStatus)) {
        errors.push(`Invalid receipt sessionStatus '${sessionStatus}'`);
    }
    if (!Array.isArray(payload.statusResponses) || payload.statusResponses.length === 0) {
        errors.push('statusResponses must be a non-empty array');
    } else {
        payload.statusResponses.forEach((item, idx) => {
            if (!isPlainObject(item) || !trimStr(item.careContextReference)) {
                errors.push(`statusResponses[${idx}].careContextReference is required`);
                return;
            }
            const hiStatus = trimStr(item.hiStatus).toUpperCase();
            if (!RECEIPT_HI_STATUSES.includes(hiStatus)) {
                errors.push(`statusResponses[${idx}].hiStatus '${hiStatus}' is invalid`);
            }
        });
    }

    return {
        ok: errors.length === 0,
        value: errors.length === 0 ? {
            sessionStatus,
            hipId: trimStr(payload.hipId || '') || null,
            statusResponses: payload.statusResponses.map((r) => ({
                careContextReference: trimStr(r.careContextReference),
                hiStatus: trimStr(r.hiStatus).toUpperCase(),
                description: trimStr(r.description || 'Processed by HIU').slice(0, 250),
            })),
        } : null,
        errors,
    };
}

function extractTenantHospitalId(rawHospitalId) {
    if (!rawHospitalId) return '';
    if (typeof rawHospitalId === 'object') {
        const inner = rawHospitalId._id || rawHospitalId.id || '';
        return trimStr(inner);
    }
    return trimStr(rawHospitalId);
}

function resolveNormalizedRole(user) {
    if (!user) return '';
    return String((user._roleData && user._roleData.name) || user.roleName || user.role || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

function isPlatformAdmin(user) {
    if (!user) return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (extractTenantHospitalId(user.hospitalId)) return false;
    if (user._roleData && extractTenantHospitalId(user._roleData.hospitalId)) return false;
    const role = resolveNormalizedRole(user);
    return role === 'superadmin' || role === 'centraladmin';
}

/**
 * Pure clinical RBAC evaluator for M3 HIU actions:
 *   'INITIATE' | 'VIEW_SUMMARY' | 'DECRYPT_FHIR' | 'VIEW_RECORDS' (alias for DECRYPT_FHIR) | 'ADMIN_PURGE' | 'READINESS'
 * Uses explicit normalized role mapping (no unsafe substring checks) and strictly separates
 * clinical practitioners from non-clinical governance admins for FHIR decryption.
 */
function evaluateM3Access(
    user,
    {
        action = 'DECRYPT_FHIR',
        targetHospitalId = null,
        hasPatientLevelAccess = true,
    } = {}
) {
    if (!user) {
        return { allowed: false, code: 401, reason: 'Authentication required' };
    }
    if (user.isDemoAccount && !user.isPacificDemo) {
        return { allowed: false, code: 403, reason: 'Demo accounts are denied M3 HIU access' };
    }

    const normalizedAction = trimStr(action || 'DECRYPT_FHIR').toUpperCase();
    const isDecryptAction = normalizedAction === 'DECRYPT_FHIR' || normalizedAction === 'VIEW_RECORDS';
    const role = resolveNormalizedRole(user);
    const roleCompact = role.replace(/[\s_&-]+/g, '');
    const perms = (user._roleData && Array.isArray(user._roleData.permissions))
        ? user._roleData.permissions
        : (Array.isArray(user.permissions) ? user.permissions : []);
    const userHospitalId = extractTenantHospitalId(user.hospitalId);
    const normalizedTargetHospitalId = extractTenantHospitalId(targetHospitalId);
    const roleDataHospitalId = extractTenantHospitalId(user._roleData && user._roleData.hospitalId);

    if (isPlatformAdmin(user)) {
        if (normalizedAction === 'READINESS' || normalizedAction === 'ADMIN_PURGE') {
            return { allowed: true, actorKind: 'PLATFORM_ADMIN', role, roleCompact };
        }
        return {
            allowed: false,
            code: 403,
            reason: 'Super Admin manages platform readiness and configuration only; patient HIU workflows require Hospital Admin or Doctor within a facility tenant',
        };
    }

    if (role === 'superadmin' || role === 'centraladmin') {
        return { allowed: false, code: 403, reason: 'Invalid tenant role configuration' };
    }

    if (roleCompact === 'patient') {
        if ((normalizedAction === 'VIEW_SUMMARY' || isDecryptAction) && userHospitalId) {
            if (!hasPatientLevelAccess) {
                return { allowed: false, code: 403, reason: 'Patient can only access their own linked ABDM records' };
            }
            return { allowed: true, actorKind: 'PATIENT_SELF_ONLY', role, roleCompact };
        }
        return { allowed: false, code: 403, reason: 'Patients cannot perform provider HIU actions' };
    }

    const isAssistantAssistedRole = M3_ASSISTANT_ASSISTED_COMPACTS.has(roleCompact);
    const isReceptionAssistedRole = M3_RECEPTION_ASSISTED_COMPACTS.has(roleCompact);
    if (M3_DENIED_ROLE_COMPACTS.has(roleCompact) && !isAssistantAssistedRole && !isReceptionAssistedRole) {
        return { allowed: false, code: 403, reason: 'Access denied: excluded non-clinical department role' };
    }

    if (!userHospitalId) {
        return { allowed: false, code: 403, reason: 'Hospital or clinic context is required' };
    }
    if (normalizedTargetHospitalId && normalizedTargetHospitalId !== userHospitalId) {
        return { allowed: false, code: 403, reason: 'Cross-tenant hospital access denied' };
    }
    if (roleDataHospitalId && roleDataHospitalId !== userHospitalId) {
        return { allowed: false, code: 403, reason: 'Role tenant mismatch' };
    }

    const assistantExplicitPerms = {
        INITIATE: ['abdm_hiu_initiate', 'abdm_hiu_manage', 'abdm_manage'],
        VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_decrypt', 'abdm_hiu_manage', 'abdm_manage'],
        DECRYPT_FHIR: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
        VIEW_RECORDS: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
        ADMIN_PURGE: [],
        READINESS: [],
    };
    const receptionExplicitPerms = {
        INITIATE: ['abdm_hiu_initiate', 'abdm_hiu_manage', 'abdm_manage'],
        VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_decrypt', 'abdm_hiu_manage', 'abdm_manage'],
        DECRYPT_FHIR: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
        VIEW_RECORDS: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
        ADMIN_PURGE: [],
        READINESS: ['abdm_hiu_manage', 'abdm_manage'],
    };
    if (isAssistantAssistedRole) {
        const allowedAssistantPerms = assistantExplicitPerms[normalizedAction] || [];
        const hasAssistantPerm = Boolean(user._roleData && allowedAssistantPerms.some((p) => perms.includes(p)));
        if (!hasAssistantPerm) {
            return {
                allowed: false,
                code: 403,
                reason: 'Access denied: doctor assistant requires explicit ABDM HIU custom permission',
            };
        }
        if (!hasPatientLevelAccess) {
            return {
                allowed: false,
                code: 403,
                reason: 'Access denied: missing patient-level assignment for HIU operation',
            };
        }
        return { allowed: true, actorKind: 'CLINICAL_PRACTITIONER', role, roleCompact };
    }
    if (isReceptionAssistedRole) {
        const allowedReceptionPerms = receptionExplicitPerms[normalizedAction] || [];
        const hasReceptionPerm = Boolean(user._roleData && allowedReceptionPerms.some((p) => perms.includes(p)));
        if (!hasReceptionPerm) {
            return {
                allowed: false,
                code: 403,
                reason: 'Access denied: reception role requires explicit ABDM HIU custom permission',
            };
        }
        return {
            allowed: true,
            actorKind: normalizedAction === 'READINESS' ? 'HOSPITAL_ADMIN' : 'CLINICAL_PRACTITIONER',
            role,
            roleCompact,
        };
    }

    const isClinicalPractitioner = M3_CLINICAL_PRACTITIONER_COMPACTS.has(roleCompact);
    const isHospitalAdmin = M3_ADMIN_GOVERNANCE_COMPACTS.has(roleCompact) || (
        roleCompact === 'admin' &&
        (perms.includes('admin_manage_roles') || perms.includes('admin_view_stats') || perms.includes('*'))
    );
    const requiredCustomPerms = M3_CUSTOM_PERMISSIONS[normalizedAction] || M3_CUSTOM_PERMISSIONS.DECRYPT_FHIR;
    const hasRolePermsSource = Boolean(
        (user._roleData && Array.isArray(user._roleData.permissions)) ||
        Array.isArray(user.permissions)
    );
    const hasCustomPerm = Boolean(hasRolePermsSource && requiredCustomPerms.some((p) => perms.includes(p)));

    // Only authorized clinical practitioners (with patient-level access) or explicit clinical-permission roles may decrypt external FHIR
    if (isDecryptAction) {
        if (!isClinicalPractitioner && !hasCustomPerm) {
            return {
                allowed: false,
                code: 403,
                reason: 'Access denied: FHIR clinical decryption requires an authorized practitioner or clinical permission',
            };
        }
        if (!hasPatientLevelAccess) {
            return {
                allowed: false,
                code: 403,
                reason: 'Access denied: practitioner lacks patient-level access assignment',
            };
        }
        return { allowed: true, actorKind: 'CLINICAL_PRACTITIONER', role, roleCompact };
    }

    if (normalizedAction === 'ADMIN_PURGE' || normalizedAction === 'READINESS') {
        if (!isHospitalAdmin && !hasCustomPerm) {
            return { allowed: false, code: 403, reason: 'Hospital administrator or abdm_hiu_manage permission required' };
        }
        return { allowed: true, actorKind: isHospitalAdmin ? 'HOSPITAL_ADMIN' : 'CLINICAL_PRACTITIONER', role, roleCompact };
    }

    if (!isClinicalPractitioner && !isHospitalAdmin && !hasCustomPerm) {
        return { allowed: false, code: 403, reason: 'Authorized clinical or hospital administrator role required for M3 HIU' };
    }

    if ((normalizedAction === 'INITIATE' || normalizedAction === 'VIEW_SUMMARY') && !hasPatientLevelAccess && isClinicalPractitioner) {
        return { allowed: false, code: 403, reason: 'Access denied: missing patient-level assignment for HIU operation' };
    }

    return {
        allowed: true,
        actorKind: isClinicalPractitioner ? 'CLINICAL_PRACTITIONER' : 'HOSPITAL_ADMIN',
        role,
        roleCompact,
    };
}

/**
 * Enforce monotonic consent lifecycle transitions so out-of-order / stale Gateway callbacks
 * cannot revive REVOKED, EXPIRED, or DENIED consents or regress GRANTED to INITIATED/REQUESTED.
 */
function canTransitionConsentStatus(currentStatus, nextStatus) {
    const cur = trimStr(currentStatus).toUpperCase();
    const nxt = trimStr(nextStatus).toUpperCase();
    if (!CONSENT_REQUEST_STATUSES.includes(nxt)) return false;
    if (!cur) return true;
    if (cur === nxt) return true;
    if (IRREVERSIBLE_CONSENT_STATES.has(cur)) return false;
    if (cur === 'GRANTED' && ['INITIATED', 'REQUESTED', 'FAILED'].includes(nxt)) return false;
    if (cur === 'REQUESTED' && nxt === 'INITIATED') return false;
    return true;
}

/**
 * Return the exact set of current statuses permitted to transition atomically into `targetStatus`.
 */
function getAllowedPredecessorsForConsentStatus(targetStatus) {
    const nxt = trimStr(targetStatus).toUpperCase();
    return CONSENT_REQUEST_STATUSES.filter((cur) => canTransitionConsentStatus(cur, nxt));
}

/**
 * Reject client attempts to forge or override authoritative M3-F completion / receipt status fields.
 */
function assertNoClientCompletionOverride(body) {
    if (body === undefined || body === null) return { ok: true, forbiddenKeys: [] };
    if (!isPlainObject(body)) {
        return { ok: false, forbiddenKeys: ['body'], reason: 'Request body must be a JSON object' };
    }
    const found = CLIENT_FORBIDDEN_COMPLETION_FIELDS.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
    if (found.length > 0) {
        return {
            ok: false,
            forbiddenKeys: found,
            reason: `Client-supplied completion/receipt fields are forbidden (${found.join(', ')})`,
        };
    }
    return { ok: true, forbiddenKeys: [] };
}

const COLLECTION_RESOURCE_TO_HI_TYPE = Object.freeze({
    DiagnosticReport: 'DiagnosticReport',
    ImagingStudy: 'DiagnosticReport',
    MedicationRequest: 'Prescription',
    MedicationDispense: 'Prescription',
    MedicationStatement: 'Prescription',
    Immunization: 'ImmunizationRecord',
    DocumentReference: 'HealthDocumentRecord',
    Binary: 'HealthDocumentRecord',
    Invoice: 'Invoice',
    ChargeItem: 'Invoice',
    Encounter: 'OPConsultation',
});

function inferHiTypeFromFhirBundle(bundle, { allowedHiTypes = [], preferredHiTypes = [] } = {}) {
    const comp = Array.isArray(bundle.entry) && bundle.entry[0] && bundle.entry[0].resource
        && bundle.entry[0].resource.resourceType === 'Composition'
        ? bundle.entry[0].resource
        : null;
    const compHints = [];
    if (comp) {
        if (comp.title) compHints.push(String(comp.title));
        if (comp.meta && Array.isArray(comp.meta.profile)) {
            for (const prof of comp.meta.profile) {
                if (prof) compHints.push(String(prof));
            }
        }
        if (comp.type && typeof comp.type === 'object') {
            if (comp.type.text) compHints.push(String(comp.type.text));
            if (Array.isArray(comp.type.coding)) {
                for (const c of comp.type.coding) {
                    if (c && c.code) compHints.push(String(c.code));
                    if (c && c.display) compHints.push(String(c.display));
                }
            }
        }
    }
    const compHintText = compHints.join(' ').trim();
    if (compHintText) {
        // Explicit Invoice / Wellness titles & profiles must win over generic SNOMED 371530004 Composition codes
        const compRuleOrder = [
            HI_TYPE_DETECTION_PATTERNS[7], // Invoice
            HI_TYPE_DETECTION_PATTERNS[4], // WellnessRecord
            HI_TYPE_DETECTION_PATTERNS[3], // ImmunizationRecord
            HI_TYPE_DETECTION_PATTERNS[2], // DischargeSummary
            HI_TYPE_DETECTION_PATTERNS[0], // Prescription
            HI_TYPE_DETECTION_PATTERNS[1], // DiagnosticReport
            HI_TYPE_DETECTION_PATTERNS[6], // HealthDocumentRecord
            HI_TYPE_DETECTION_PATTERNS[5], // OPConsultation
        ];
        for (const rule of compRuleOrder) {
            if (rule.pattern.test(compHintText)) {
                return rule.hiType;
            }
        }
    }

    // For Composition-less collection/searchset Bundles, inspect actual resource types before falling back
    if (!comp && Array.isArray(bundle.entry) && bundle.entry.length > 0) {
        const mappedResourceHiTypes = new Set();
        for (const item of bundle.entry) {
            const rt = item && item.resource && item.resource.resourceType
                ? String(item.resource.resourceType).trim()
                : '';
            if (rt && COLLECTION_RESOURCE_TO_HI_TYPE[rt]) {
                mappedResourceHiTypes.add(COLLECTION_RESOURCE_TO_HI_TYPE[rt]);
            }
        }
        if (mappedResourceHiTypes.size > 0) {
            const allowedSet = new Set(Array.isArray(allowedHiTypes) ? allowedHiTypes : []);
            if (allowedSet.size > 0) {
                for (const detectedType of mappedResourceHiTypes) {
                    if (!allowedSet.has(detectedType)) {
                        return detectedType;
                    }
                }
            }
            const prefList = Array.isArray(preferredHiTypes) ? preferredHiTypes : [];
            const matchingPreferred = prefList.find((t) => mappedResourceHiTypes.has(t));
            if (matchingPreferred) return matchingPreferred;
            return Array.from(mappedResourceHiTypes)[0];
        }
    }

    const candidates = (Array.isArray(preferredHiTypes) && preferredHiTypes.length > 0)
        ? preferredHiTypes
        : (Array.isArray(allowedHiTypes) ? allowedHiTypes : []);
    const firstValid = candidates.find((t) => ALL_HI_TYPES.includes(t));
    if (firstValid) return firstValid;

    if (Array.isArray(bundle.entry)) {
        const resHintText = bundle.entry
            .slice(0, 12)
            .map((item) => item && item.resource && item.resource.resourceType)
            .filter(Boolean)
            .join(' ');
        for (const rule of HI_TYPE_DETECTION_PATTERNS) {
            if (rule.pattern.test(resHintText)) {
                return rule.hiType;
            }
        }
    }
    return 'HealthDocumentRecord';
}

function sanitizeSummaryText(raw, maxLen) {
    const cleaned = String(raw === undefined || raw === null ? '' : raw)
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned.slice(0, maxLen);
}

/**
 * Validate decrypted ABDM clinical entry JSON against FHIR R4 Bundle invariants and extract non-sensitive metadata summary.
 * Returns { ok, validationStatus, hiStatus, errors, hiType, fhirResourceType, fhirBundleId, clinicalDate, summary }.
 */
function validateAndSummarizeFhirBundle(bundle, { allowedHiTypes = [], preferredHiTypes = [] } = {}) {
    if (!isPlainObject(bundle)) {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'CORRUPTED',
            errors: ['Decrypted payload must be a JSON object representing a FHIR R4 Bundle'],
            hiType: null,
            fhirResourceType: null,
            fhirBundleId: null,
            clinicalDate: null,
            summary: null,
        };
    }

    if (trimStr(bundle.resourceType) !== 'Bundle') {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'CORRUPTED',
            errors: [`Invalid FHIR resourceType '${trimStr(bundle.resourceType) || 'missing'}' (expected 'Bundle')`],
            hiType: null,
            fhirResourceType: trimStr(bundle.resourceType) || null,
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    const bundleType = trimStr(bundle.type).toLowerCase();
    if (!bundleType || !ALLOWED_FHIR_BUNDLE_TYPES.has(bundleType)) {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'CORRUPTED',
            errors: [`Invalid or unsupported FHIR Bundle.type '${bundleType || 'missing'}'`],
            hiType: null,
            fhirResourceType: 'Bundle',
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    if (!Array.isArray(bundle.entry)) {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'CORRUPTED',
            errors: ['FHIR Bundle.entry must be an array'],
            hiType: null,
            fhirResourceType: 'Bundle',
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    if (bundle.entry.length === 0) {
        return {
            ok: false,
            validationStatus: 'PARTIAL',
            hiStatus: 'BLANK',
            errors: ['FHIR Bundle contains zero clinical entries (BLANK)'],
            hiType: null,
            fhirResourceType: 'Bundle',
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    const errors = [];
    for (let i = 0; i < bundle.entry.length; i += 1) {
        const entryItem = bundle.entry[i];
        if (!isPlainObject(entryItem) || !isPlainObject(entryItem.resource) || !trimStr(entryItem.resource.resourceType)) {
            errors.push(`Bundle.entry[${i}] missing valid FHIR resource.resourceType`);
            break;
        }
    }

    if (bundleType === 'document' && errors.length === 0) {
        const firstResourceType = trimStr(bundle.entry[0].resource.resourceType);
        if (firstResourceType !== 'Composition') {
            errors.push(`FHIR document Bundle.entry[0] must be a Composition resource (found '${firstResourceType}')`);
        }
    }

    if (errors.length > 0) {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'CORRUPTED',
            errors,
            hiType: null,
            fhirResourceType: 'Bundle',
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    const detectedHiType = inferHiTypeFromFhirBundle(bundle, { allowedHiTypes, preferredHiTypes });
    if (Array.isArray(allowedHiTypes) && allowedHiTypes.length > 0 && !allowedHiTypes.includes(detectedHiType)) {
        return {
            ok: false,
            validationStatus: 'INVALID_FHIR',
            hiStatus: 'ERRORED',
            errors: [`Decrypted FHIR hiType '${detectedHiType}' is not permitted by Consent Artefact hiTypes`],
            hiType: detectedHiType,
            fhirResourceType: 'Bundle',
            fhirBundleId: trimStr(bundle.id) || null,
            clinicalDate: null,
            summary: null,
        };
    }

    const comp = bundle.entry[0] && bundle.entry[0].resource && bundle.entry[0].resource.resourceType === 'Composition'
        ? bundle.entry[0].resource
        : null;
    const encounterEntry = bundle.entry.find((e) => e && e.resource && e.resource.resourceType === 'Encounter');
    const practitionerEntry = bundle.entry.find((e) => e && e.resource && e.resource.resourceType === 'Practitioner');

    let authorName = '';
    if (comp && Array.isArray(comp.author) && comp.author[0] && comp.author[0].display) {
        authorName = sanitizeSummaryText(comp.author[0].display, 120);
    } else if (practitionerEntry && Array.isArray(practitionerEntry.resource.name) && practitionerEntry.resource.name[0]) {
        const n = practitionerEntry.resource.name[0];
        authorName = sanitizeSummaryText(n.text || [Array.isArray(n.prefix) ? n.prefix.join(' ') : '', Array.isArray(n.given) ? n.given.join(' ') : '', n.family || ''].filter(Boolean).join(' '), 120);
    }

    let encounterType = '';
    if (encounterEntry && encounterEntry.resource.class) {
        encounterType = sanitizeSummaryText(
            encounterEntry.resource.class.display || encounterEntry.resource.class.code || '',
            80
        );
    }

    const sectionTitles = [];
    if (comp && Array.isArray(comp.section)) {
        for (const sec of comp.section.slice(0, 20)) {
            const label = sec && (sec.title || (sec.code && sec.code.text));
            if (label) sectionTitles.push(sanitizeSummaryText(label, 120));
        }
    }

    const rawDate = (comp && comp.date) || bundle.timestamp || (bundle.meta && bundle.meta.lastUpdated) || null;
    const parsedClinicalDate = rawDate ? parseIsoDate(rawDate) : null;

    let attachmentCount = 0;
    const contentTypeSet = new Set();
    for (const entryItem of bundle.entry) {
        const res = entryItem && entryItem.resource;
        if (!res || typeof res !== 'object') continue;
        if (res.resourceType === 'DocumentReference' && Array.isArray(res.content)) {
            for (const c of res.content) {
                const att = c && c.attachment;
                if (att && (att.url || att.data || att.title)) {
                    attachmentCount += 1;
                    if (att.contentType) contentTypeSet.add(sanitizeSummaryText(att.contentType, 80));
                }
            }
        } else if (res.resourceType === 'DiagnosticReport' && Array.isArray(res.presentedForm)) {
            for (const att of res.presentedForm) {
                if (att && (att.url || att.data || att.title)) {
                    attachmentCount += 1;
                    if (att.contentType) contentTypeSet.add(sanitizeSummaryText(att.contentType, 80));
                }
            }
        } else if (res.resourceType === 'Binary') {
            attachmentCount += 1;
            if (res.contentType) contentTypeSet.add(sanitizeSummaryText(res.contentType, 80));
        }
    }

    const titleSource = (comp && (comp.title || (comp.type && comp.type.text))) || `${detectedHiType} Bundle`;
    return {
        ok: true,
        validationStatus: 'VALID',
        hiStatus: 'VALID',
        errors: [],
        hiType: detectedHiType,
        fhirResourceType: 'Bundle',
        fhirBundleId: trimStr(bundle.id) ? trimStr(bundle.id).slice(0, 128) : null,
        clinicalDate: parsedClinicalDate,
        summary: {
            title: sanitizeSummaryText(titleSource, 200),
            authorName,
            encounterType,
            resourceCount: bundle.entry.length,
            sectionTitles,
            attachmentCount,
            attachmentContentTypes: Array.from(contentTypeSet).slice(0, 10),
        },
    };
}

module.exports = {
    CLINICAL_HI_TYPES,
    ALL_HI_TYPES,
    PURPOSE_CODES,
    DEFAULT_PURPOSE_REF_URI,
    ACCESS_MODES,
    FREQUENCY_UNITS,
    CONSENT_REQUEST_STATUSES,
    CONSENT_ARTEFACT_STATUSES,
    HEALTH_INFO_REQUEST_STATUSES,
    RECEIPT_SESSION_STATUSES,
    RECEIPT_HI_STATUSES,
    FHIR_VALIDATION_STATUSES,
    CLIENT_FORBIDDEN_COMPLETION_FIELDS,
    AUDIT_OUTCOMES,
    PATIENT_MODELS,
    REQUESTER_IDENTIFIER_TYPES,
    IRREVERSIBLE_CONSENT_STATES,
    M3_CLINICAL_PRACTITIONER_COMPACTS,
    M3_ADMIN_GOVERNANCE_COMPACTS,
    M3_CLINICAL_ROLE_COMPACTS,
    M3_DENIED_ROLE_COMPACTS,
    M3_CUSTOM_PERMISSIONS,
    validateAbhaAddress,
    validateHiTypes,
    validatePurpose,
    validatePermission,
    validateConsentRequestInput,
    validateKeyMaterial,
    inspectSpkiDerPublicKey,
    validateHealthInfoRequestInput,
    validateRecordAccess,
    validatePushRequestId,
    validateReplayWindow,
    UUID_HEADER_REGEX,
    STRICT_ISO_DATETIME_REGEX,
    validateDataPushPayload,
    validateReceiptNotification,
    validateAndSummarizeFhirBundle,
    assertNoClientCompletionOverride,
    canTransitionConsentStatus,
    getAllowedPredecessorsForConsentStatus,
    evaluateM3Access,
    isPlatformAdmin,
    resolveNormalizedRole,
    extractTenantHospitalId,
};
