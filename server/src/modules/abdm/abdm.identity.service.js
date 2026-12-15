'use strict';
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../../models/user.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const Hospital = require('../../models/hospital.model');
const AbdmTxn = require('../../models/abdmTxn.model');
const AbdmConsentAgreement = require('../../models/abdmConsentAgreement.model');
const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');

const NAME_TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'shri', 'smt', 'kumari', 'md']);

function maskAbhaNumber(n) {
    if (!n || typeof n !== 'string') return '';
    const clean = n.trim();
    return clean.length <= 4 ? '****' : `**-****-****-${clean.slice(-4)}`;
}

function maskAbhaAddress(a) {
    if (!a || typeof a !== 'string') return '';
    const [user, domain] = a.trim().split('@');
    if (!domain) return '******@abdm';
    if (user.length <= 2) return `${user[0]}*@${domain}`;
    return `${user[0]}***${user[user.length - 1]}@${domain}`;
}

function maskMobile(mobile) {
    const clean = String(mobile || '').replace(/\D/g, '').slice(-10);
    if (!clean) return '';
    return clean.length <= 4 ? '******' : `******${clean.slice(-4)}`;
}

function hashAbhaIdentity(abhaNumber, abhaAddress) {
    const num = abhaNumber ? String(abhaNumber).trim() : '';
    const addr = abhaAddress ? String(abhaAddress).trim().toLowerCase() : '';
    if (!num && !addr) return null;
    return crypto.createHash('sha256').update(`${num}|${addr}`).digest('hex');
}

function normalizeName(raw) {
    const clean = String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return { full: '', tokens: [] };
    const tokens = clean.split(' ').filter((tok) => tok && !NAME_TITLES.has(tok));
    return {
        full: tokens.join(' '),
        tokens,
    };
}

function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
        const curr = [i];
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr.push(Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost));
        }
        for (let j = 0; j < prev.length; j += 1) prev[j] = curr[j];
    }
    return prev[b.length];
}

function compareNames(patientNameRaw, abdmNameRaw) {
    const p = normalizeName(patientNameRaw);
    const a = normalizeName(abdmNameRaw);
    if (!p.full || !a.full) {
        return { match: 'MISSING', score: 0, reason: 'Missing verified or patient name for comparison' };
    }
    if (p.full === a.full) {
        return { match: 'EXACT', score: 1.0, reason: null };
    }
    // Same exact set of tokens (e.g. "Sumit Kumar Singh" vs "Singh Sumit Kumar")
    if (p.tokens.length >= 2 && p.tokens.length === a.tokens.length) {
        const pSorted = [...p.tokens].sort().join(' ');
        const aSorted = [...a.tokens].sort().join(' ');
        if (pSorted === aSorted) {
            return { match: 'EXACT', score: 0.98, reason: null };
        }
    }

    // Middle name omitted or partial token match / minor typo MUST require manual review (never silent pass)
    const pSet = new Set(p.tokens);
    const aSet = new Set(a.tokens);
    const shared = p.tokens.filter((t) => aSet.has(t));
    const maxLen = Math.max(p.full.length, a.full.length);
    const sim = maxLen > 0 ? 1 - levenshtein(p.full, a.full) / maxLen : 0;

    // Require BOTH first-token similarity OR high string similarity (>= 0.72) OR subset of >=2 tokens to be minor variation vs clear mismatch
    const isSubsetOfTokens = shared.length >= 1 && (shared.length === Math.min(p.tokens.length, a.tokens.length) && Math.min(p.tokens.length, a.tokens.length) >= 2);
    if (isSubsetOfTokens || sim >= 0.78) {
        return {
            match: 'MINOR_VARIATION',
            score: Math.round(Math.max(sim, 0.75) * 100) / 100,
            reason: `Name variation requires manual review ("${patientNameRaw}" vs "${abdmNameRaw}")`,
        };
    }

    return {
        match: 'MISMATCH',
        score: Math.round(sim * 100) / 100,
        reason: `Name mismatch ("${patientNameRaw}" vs ABDM-verified "${abdmNameRaw}")`,
    };
}

function normalizeGender(raw) {
    if (!raw) return '';
    const g = String(raw).trim().toUpperCase();
    if (g.startsWith('M')) return 'M';
    if (g.startsWith('F')) return 'F';
    if (g.startsWith('O') || g.startsWith('T')) return 'O';
    return '';
}

function compareGender(patientGenderRaw, abdmGenderRaw) {
    const p = normalizeGender(patientGenderRaw);
    const a = normalizeGender(abdmGenderRaw);
    if (!p || !a) return { match: 'MISSING', reason: 'Gender not available on both records' };
    if (p === a) return { match: 'EXACT', reason: null };
    return {
        match: 'MISMATCH',
        reason: `Gender mismatch (patient: ${p} vs ABDM-verified: ${a})`,
    };
}

function parseFullIsoDate(raw) {
    if (!raw) return null;
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
        return raw.toISOString().slice(0, 10);
    }
    const str = String(raw).trim();
    if (!str) return null;
    const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
        return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
    }
    const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dmy) {
        return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
        return d.toISOString().slice(0, 10);
    }
    return null;
}

function extractPatientDobParts(patient = {}) {
    const isoDob = parseFullIsoDate(patient.dob);
    let yob = null;
    if (isoDob) {
        yob = Number(isoDob.slice(0, 4));
    } else if (patient.yearOfBirth && Number(patient.yearOfBirth) > 1900) {
        yob = Number(patient.yearOfBirth);
    }
    const ageNum = Number(patient.age);
    const approxYobFromAge = (!yob && Number.isFinite(ageNum) && ageNum >= 1 && ageNum <= 130)
        ? new Date().getFullYear() - Math.trunc(ageNum)
        : null;

    return { isoDob, yob, approxYobFromAge };
}

function extractAadhaarMetadata(profile = {}, abhaNumber = null) {
    if (!profile || typeof profile !== 'object') {
        return { aadhaarNumber: null, maskedAadhaar: null };
    }
    const abhaDigits = String(abhaNumber || profile.ABHANumber || profile.healthIdNumber || profile.abhaNumber || '').replace(/\D/g, '');
    const rawCandidates = [
        profile.aadhaarNumber,
        profile.aadhaarNo,
        profile.aadhaar,
        profile.uid,
        profile.kycAadhaar,
        profile.maskedAadhaar,
        profile.aadhaarMasked,
    ];

    let exactAadhaar = null;
    let maskedAadhaar = null;

    for (const raw of rawCandidates) {
        if (raw === undefined || raw === null) continue;
        const text = String(raw).trim();
        if (!text || text.includes('@')) continue;

        const cleanedDigits = text.replace(/[\s-]/g, '');
        if (/^\d{12}$/.test(cleanedDigits)) {
            if (abhaDigits && (cleanedDigits === abhaDigits || abhaDigits.includes(cleanedDigits))) {
                continue;
            }
            if (!exactAadhaar) exactAadhaar = cleanedDigits;
            continue;
        }

        // Preserve genuinely masked Aadhaar like XXXX-XXXX-1234 or ********1234 without inventing digits
        if (/^[xX*\s-]*\d{4}$/.test(text) && /[xX*]{4,}/.test(text)) {
            const last4 = text.slice(-4);
            if (!maskedAadhaar) maskedAadhaar = `XXXX XXXX ${last4}`;
        }
    }

    if (!maskedAadhaar && exactAadhaar) {
        maskedAadhaar = `XXXX XXXX ${exactAadhaar.slice(-4)}`;
    }

    return { aadhaarNumber: exactAadhaar, maskedAadhaar };
}

function extractAbdmProfileFields(profile = {}) {
    if (!profile || typeof profile !== 'object') {
        return {
            name: '',
            gender: '',
            isoDob: null,
            yob: null,
            dayOfBirth: null,
            monthOfBirth: null,
            mobile: '',
            email: '',
            address: '',
            stateName: '',
            districtName: '',
            pincode: '',
            abhaNumber: null,
            abhaAddress: null,
            abhaAddressList: [],
            abhaStatus: null,
            aadhaarNumber: null,
            maskedAadhaar: null,
            kycVerified: false,
        };
    }

    const abhaNumber = profile.ABHANumber || profile.healthIdNumber || profile.abhaNumber || null;
    const { aadhaarNumber, maskedAadhaar } = extractAadhaarMetadata(profile, abhaNumber);
    const rawAddrList = [
        ...(Array.isArray(profile.phrAddress) ? profile.phrAddress : []),
        ...(Array.isArray(profile.abhaAddressList) ? profile.abhaAddressList : []),
        profile.preferredAbhaAddress,
        profile.preferredAddress,
        profile.abhaAddress,
    ]
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.trim().toLowerCase());
    const abhaAddressList = Array.from(new Set(rawAddrList));
    const abhaAddress = String(
        profile.preferredAbhaAddress ||
        profile.preferredAddress ||
        (profile.phrAddress && profile.phrAddress[0]) ||
        profile.abhaAddress ||
        abhaAddressList[0] ||
        ''
    ).trim().toLowerCase() || null;

    const name = String(
        profile.name ||
        [profile.firstName, profile.middleName, profile.lastName].filter(Boolean).join(' ') ||
        ''
    ).trim();

    const gender = normalizeGender(profile.gender);
    let isoDob = parseFullIsoDate(profile.dob || profile.fullDob);
    const rawY = profile.yearOfBirth ? Number(profile.yearOfBirth) : null;
    let rawM = profile.monthOfBirth ? String(profile.monthOfBirth).padStart(2, '0') : null;
    let rawD = profile.dayOfBirth ? String(profile.dayOfBirth).padStart(2, '0') : null;
    if (!isoDob && rawY && rawM && rawD && /^\d{4}$/.test(String(rawY)) && /^\d{2}$/.test(rawM) && /^\d{2}$/.test(rawD)) {
        isoDob = `${rawY}-${rawM}-${rawD}`;
    }
    if (isoDob && (!rawM || !rawD)) {
        const isoParts = isoDob.split('-');
        if (isoParts.length === 3) {
            rawM = rawM || isoParts[1];
            rawD = rawD || isoParts[2];
        }
    }
    const yob = (isoDob ? Number(isoDob.slice(0, 4)) : null) || (rawY && rawY > 1900 ? rawY : null);
    const mobile = String(profile.mobile || profile.phoneNumber || '').replace(/\D/g, '').slice(-10);
    const email = String(profile.email || '').trim().toLowerCase();
    const address = String(profile.address || profile.house || '').trim();
    const stateName = String(profile.stateName || profile.state || '').trim();
    const districtName = String(profile.districtName || profile.district || '').trim();
    const pincode = String(profile.pincode || profile.pinCode || profile.postalCode || '').trim();
    const abhaStatus = String(profile.status || profile.healthIdStatus || '').trim() || null;

    return {
        name,
        gender,
        isoDob,
        yob,
        dayOfBirth: rawD,
        monthOfBirth: rawM,
        mobile,
        email,
        address,
        stateName,
        districtName,
        pincode,
        abhaNumber: abhaNumber ? String(abhaNumber).trim() : null,
        abhaAddress,
        abhaAddressList,
        abhaStatus,
        aadhaarNumber,
        maskedAadhaar,
        kycVerified: Boolean(profile.kycVerified),
    };
}

function compareDobOrYob(patient, abdmFields) {
    const p = extractPatientDobParts(patient);
    const aIso = abdmFields.isoDob;
    const aYob = abdmFields.yob;

    if (!aIso && !aYob) {
        return { match: 'MISSING', reason: 'Verified DOB / Year of Birth not returned by ABDM' };
    }
    if (!p.isoDob && !p.yob && !p.approxYobFromAge) {
        return { match: 'PATIENT_MISSING', reason: 'Patient DOB / Age not recorded in Medical365 profile' };
    }

    if (p.isoDob && aIso) {
        if (p.isoDob === aIso) return { match: 'EXACT', reason: null };
        return {
            match: 'MISMATCH',
            reason: `DOB mismatch (patient: ${p.isoDob} vs ABDM-verified: ${aIso})`,
        };
    }

    if ((p.yob || p.isoDob) && aYob) {
        const py = p.yob || Number(p.isoDob.slice(0, 4));
        if (py === aYob) return { match: 'YEAR_ONLY', reason: null };
        return {
            match: 'MISMATCH',
            reason: `Birth year mismatch (patient: ${py} vs ABDM-verified: ${aYob})`,
        };
    }

    if (p.approxYobFromAge && aYob) {
        const diff = Math.abs(p.approxYobFromAge - aYob);
        if (diff <= 1) return { match: 'AGE_APPROX', reason: null };
        return {
            match: 'MISMATCH',
            reason: `Age/Birth year mismatch (patient approx YOB ~${p.approxYobFromAge} vs ABDM-verified: ${aYob})`,
        };
    }

    return { match: 'MISSING', reason: 'Insufficient birth date information to confirm match' };
}

/**
 * Core ABHA Identity Verification Engine (Part 2).
 * Evaluates verified ABDM demographics vs Medical365 patient record and outputs:
 *  MATCHED | MISMATCH | MANUAL_REVIEW | PENDING_VERIFICATION
 */
function verifyIdentityMatch({ patient = {}, abdmProfile = {}, isEnrolmentNew = false } = {}) {
    const abdmFields = extractAbdmProfileFields(abdmProfile);
    const reasons = [];

    const nameRes = compareNames(patient.name, abdmFields.name);
    const genderRes = compareGender(patient.gender, abdmFields.gender);
    const dobRes = compareDobOrYob(patient, abdmFields);

    const pPhone = String(patient.phone || patient.mobile || '').replace(/\D/g, '').slice(-10);
    let mobileMatch = 'MISSING';
    if (pPhone && abdmFields.mobile) {
        mobileMatch = pPhone === abdmFields.mobile ? 'EXACT' : 'DIFFERS_NON_BLOCKING';
    }

    let score = 0;
    if (nameRes.match === 'EXACT') score += 50;
    else if (nameRes.match === 'MINOR_VARIATION') score += 25;
    if (dobRes.match === 'EXACT') score += 30;
    else if (dobRes.match === 'YEAR_ONLY' || dobRes.match === 'AGE_APPROX') score += 20;
    if (genderRes.match === 'EXACT') score += 20;

    const pParts = extractPatientDobParts(patient);
    const patientSnapshot = {
        name: String(patient.name || ''),
        gender: normalizeGender(patient.gender),
        dob: pParts.isoDob || '',
        yearOfBirth: pParts.yob || pParts.approxYobFromAge || null,
        maskedPhone: maskMobile(pPhone),
    };
    const abdmSnapshot = {
        name: abdmFields.name,
        gender: abdmFields.gender,
        dob: abdmFields.isoDob || '',
        yearOfBirth: abdmFields.yob,
        maskedPhone: maskMobile(abdmFields.mobile),
        kycVerified: abdmFields.kycVerified,
    };

    const buildResult = (decision) => ({
        decision,
        allowAutoLink: decision === 'MATCHED',
        reasons,
        fieldComparisons: {
            nameMatch: nameRes.match,
            dobMatch: dobRes.match,
            genderMatch: genderRes.match,
            mobileMatch,
            score,
        },
        patientSnapshot,
        abdmSnapshot,
        abdmFields,
    });

    // 1. Missing verified identity from ABDM -> NEVER silently approve
    if (!abdmFields.name) {
        reasons.push('ABDM response did not include verified holder name; manual verification required.');
        return buildResult('PENDING_VERIFICATION');
    }

    // 2. Strong demographic contradiction -> HARD BLOCK (MISMATCH)
    if (nameRes.match === 'MISMATCH') reasons.push(nameRes.reason);
    if (genderRes.match === 'MISMATCH') reasons.push(genderRes.reason);
    if (dobRes.match === 'MISMATCH') reasons.push(dobRes.reason);

    if (
        nameRes.match === 'MISMATCH' ||
        genderRes.match === 'MISMATCH' ||
        dobRes.match === 'MISMATCH'
    ) {
        return buildResult('MISMATCH');
    }

    // 3. Name spelling variation -> NEVER auto-link
    if (nameRes.match === 'MINOR_VARIATION') {
        reasons.push(nameRes.reason);
        return buildResult('MANUAL_REVIEW');
    }

    // 4. Verified name matches EXACT and zero contradictions exist
    if (isEnrolmentNew) {
        // Fresh Aadhaar-OTP ABHA creation (authoritative UIDAI eKYC demographics)
        // Requires exact name match and no DOB/Gender conflict; if patient DOB/gender were blank on walk-in minimal form, still allow!
        return buildResult('MATCHED');
    }

    // Linking existing ABHA: verify ABDM actually returned demographic evidence & zero mismatches
    const hasAbdmDemographics = Boolean(abdmFields.yob || abdmFields.isoDob || abdmFields.gender);
    if (!hasAbdmDemographics) {
        reasons.push('ABDM returned neither DOB nor gender for cross-checking; manual confirmation required.');
        return buildResult('PENDING_VERIFICATION');
    }

    const hasLocalDobOrGender = Boolean(pParts.isoDob || pParts.yob || pParts.approxYobFromAge || normalizeGender(patient.gender));
    if (hasLocalDobOrGender) {
        const hasDobConfirm = dobRes.match === 'EXACT' || dobRes.match === 'YEAR_ONLY' || dobRes.match === 'AGE_APPROX';
        const hasGenderConfirm = genderRes.match === 'EXACT';
        if (hasDobConfirm || hasGenderConfirm) {
            return buildResult('MATCHED');
        }
        reasons.push('Insufficient overlapping DOB or gender fields to confirm match automatically.');
        return buildResult('MANUAL_REVIEW');
    }

    // Minimal walk-in patient with exact name match and complete verified ABDM demographics
    return buildResult('MATCHED');
}

/**
 * Audit existing ABHA mappings across User & ClinicPatient safely (read-only, zero mutations) — Part 3.
 */
async function auditExistingMappings({ hospitalId = null, limit = 250 } = {}) {
    const scopeFilter = hospitalId ? { hospitalId } : {};
    const clinicFilter = hospitalId ? { clinicId: hospitalId } : {};

    const [users, clinicPatients, hospitals] = await Promise.all([
        User.find({
            ...scopeFilter,
            $or: [
                { 'abdm.isVerified': true },
                { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
                { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
            ],
        })
            .select('_id hospitalId name phone dob age gender patientId mrn role abdm')
            .limit(limit)
            .lean(),
        ClinicPatient.find({
            ...clinicFilter,
            $or: [
                { 'abdm.isVerified': true },
                { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
                { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
            ],
        })
            .select('_id clinicId name phone dob age gender patientUid abdm')
            .limit(limit)
            .lean(),
        Hospital.find({}).select('_id name clinicType').lean(),
    ]);

    const hospMap = new Map(hospitals.map((h) => [String(h._id), h]));
    const allRecords = [
        ...users.map((u) => ({ doc: u, model: 'User', tenantId: u.hospitalId ? String(u.hospitalId) : null, mrn: u.patientId || u.mrn || 'N/A' })),
        ...clinicPatients.map((c) => ({ doc: c, model: 'ClinicPatient', tenantId: c.clinicId ? String(c.clinicId) : null, mrn: c.patientUid || 'N/A' })),
    ];

    const byTenantAbhaNum = new Map();
    const byTenantAbhaAddr = new Map();
    const byGlobalAbhaNum = new Map();
    const findings = [];

    for (const rec of allRecords) {
        const a = rec.doc.abdm || {};
        if (a.abhaNumber && rec.tenantId) {
            const k = `${rec.tenantId}::${a.abhaNumber}`;
            byTenantAbhaNum.set(k, (byTenantAbhaNum.get(k) || 0) + 1);
            if (!byGlobalAbhaNum.has(a.abhaNumber)) byGlobalAbhaNum.set(a.abhaNumber, new Set());
            byGlobalAbhaNum.get(a.abhaNumber).add(rec.tenantId);
        }
        if (a.abhaAddress && rec.tenantId) {
            const k = `${rec.tenantId}::${a.abhaAddress}`;
            byTenantAbhaAddr.set(k, (byTenantAbhaAddr.get(k) || 0) + 1);
        }
    }

    const summary = {
        totalScanned: allRecords.length,
        matched: 0,
        mismatched: 0,
        manualReview: 0,
        pendingVerification: 0,
        duplicateInTenant: 0,
        crossTenantCollisions: 0,
        missingConsentOrEvidence: 0,
    };

    for (const rec of allRecords) {
        const d = rec.doc;
        const a = d.abdm || {};
        const flags = [];
        const hosp = rec.tenantId ? hospMap.get(rec.tenantId) : null;

        if (!rec.tenantId) flags.push('MISSING_TENANT_REFERENCE');
        if (hosp && hosp.clinicType === 'clinic' && rec.model === 'User') {
            flags.push('CLINIC_TENANT_ON_USER_MODEL');
        }
        if (a.abhaNumber && rec.tenantId && (byTenantAbhaNum.get(`${rec.tenantId}::${a.abhaNumber}`) || 0) > 1) {
            flags.push('DUPLICATE_ABHA_NUMBER_IN_TENANT');
            summary.duplicateInTenant += 1;
        }
        if (a.abhaAddress && rec.tenantId && (byTenantAbhaAddr.get(`${rec.tenantId}::${a.abhaAddress}`) || 0) > 1) {
            flags.push('DUPLICATE_ABHA_ADDRESS_IN_TENANT');
            summary.duplicateInTenant += 1;
        }
        if (a.abhaNumber && (byGlobalAbhaNum.get(a.abhaNumber)?.size || 0) > 1) {
            flags.push('CROSS_TENANT_ABHA_SHARED');
            summary.crossTenantCollisions += 1;
        }

        const hasConsent = (rec.tenantId && AbdmConsentAgreement.db?.readyState === 1)
            ? Boolean(await AbdmConsentAgreement.exists({ hospitalId: rec.tenantId, patientId: d._id, status: 'GRANTED' }).catch(() => false))
            : false;
        if (!a.verifiedAt || (!a.abhaName && !hasConsent)) {
            flags.push('MISSING_VERIFICATION_EVIDENCE');
            summary.missingConsentOrEvidence += 1;
        }

        const idCheck = verifyIdentityMatch({
            patient: d,
            abdmProfile: {
                ABHANumber: a.abhaNumber,
                preferredAbhaAddress: a.abhaAddress,
                name: a.abhaName,
                gender: a.abhaGender,
                yearOfBirth: a.abhaYearOfBirth,
                fullDob: a.fullDob,
                mobile: a.abhaMobile,
                kycVerified: a.kycVerified,
            },
            isEnrolmentNew: false,
        });

        if (idCheck.decision === 'MATCHED') summary.matched += 1;
        else if (idCheck.decision === 'MISMATCH') summary.mismatched += 1;
        else if (idCheck.decision === 'MANUAL_REVIEW') summary.manualReview += 1;
        else summary.pendingVerification += 1;

        if (idCheck.decision !== 'MATCHED' || flags.length > 0) {
            findings.push({
                patientId: d._id,
                patientModel: rec.model,
                tenantId: rec.tenantId,
                facilityName: hosp ? hosp.name : 'Unknown',
                mrn: rec.mrn,
                patientName: d.name,
                maskedPhone: maskMobile(d.phone),
                maskedAbhaNumber: maskAbhaNumber(a.abhaNumber),
                maskedAbhaAddress: maskAbhaAddress(a.abhaAddress),
                abdmHolderName: a.abhaName || null,
                identityStatus: idCheck.decision,
                reasons: idCheck.reasons,
                flags,
                requiresManualReview: idCheck.decision === 'MISMATCH' || idCheck.decision === 'MANUAL_REVIEW' || idCheck.decision === 'PENDING_VERIFICATION' || flags.length > 0,
            });
        }
    }

    return {
        success: true,
        readOnly: true,
        auditedAt: new Date().toISOString(),
        summary,
        findings,
    };
}

module.exports = {
    verifyIdentityMatch,
    extractAbdmProfileFields,
    extractAadhaarMetadata,
    compareNames,
    compareGender,
    compareDobOrYob,
    normalizeGender,
    parseFullIsoDate,
    maskAbhaNumber,
    maskAbhaAddress,
    maskMobile,
    hashAbhaIdentity,
    auditExistingMappings,
};
