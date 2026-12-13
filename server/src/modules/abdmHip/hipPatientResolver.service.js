'use strict';
const mongoose = require('mongoose');
const {
    getTenantConnection: defaultGetTenantConnection,
} = require('../../db/tenantDb');
const {
    getTenantModels: defaultGetTenantModels,
} = require('../../db/tenantModels');
const { sanitizeCareContextDisplay } = require('./hipConstants');

const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);

const normalizeGender = (g) => {
    const raw = String(g || '').trim().toUpperCase();
    if (!raw) return null;
    if (raw.startsWith('M')) return 'M';
    if (raw.startsWith('F')) return 'F';
    if (raw.startsWith('O')) return 'O';
    if (raw.startsWith('U')) return 'U';
    return raw[0];
};

const extractYearOfBirth = (dob, abhaYearOfBirth = null, age = null) => {
    if (abhaYearOfBirth && Number.isFinite(Number(abhaYearOfBirth))) {
        return Number(abhaYearOfBirth);
    }
    if (dob) {
        if (dob instanceof Date && !Number.isNaN(dob.getTime())) {
            return dob.getUTCFullYear();
        }
        const m = String(dob).match(/\b((?:19|20)\d{2})\b/);
        if (m) return Number(m[1]);
    }
    if (age && Number.isFinite(Number(age)) && Number(age) > 0) {
        return new Date().getUTCFullYear() - Math.trunc(Number(age));
    }
    return null;
};

const normalizeName = (s) => String(s || '')
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|dr|shri|smt)\.?\s+/g, ' ')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const formatAbhaVariants = (raw) => {
    const clean = String(raw || '').trim();
    const digits = clean.replace(/\D/g, '');
    if (!digits) return [];
    const variants = new Set([clean, digits]);
    if (digits.length === 14) {
        variants.add(`${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10, 14)}`);
    }
    return Array.from(variants);
};

async function execFindOne(model, query, projection = null) {
    if (!model || typeof model.findOne !== 'function') return null;
    let q = model.findOne(query);
    if (projection && q && typeof q.select === 'function') {
        q = q.select(projection);
    }
    if (q && typeof q.lean === 'function') {
        q = q.lean();
    }
    return await q;
}

async function execFind(model, query, projection = null) {
    if (!model || typeof model.find !== 'function') return [];
    let q = model.find(query);
    if (projection && q && typeof q.select === 'function') {
        q = q.select(projection);
    }
    if (q && typeof q.lean === 'function') {
        q = q.lean();
    }
    const res = await q;
    return Array.isArray(res) ? res : [];
}

function getDefaultModels() {
    return {
        Hospital: require('../../models/hospital.model'),
        User: require('../../models/user.model'),
        ClinicPatient: require('../../models/clinicPatient.model'),
        Appointment: require('../../models/appointment.model'),
        ClinicalVisit: require('../../models/clinicalVisit.model'),
        LabReport: require('../../models/labReport.model'),
        LabTestResult: require('../../models/labTestResult.model'),
        Report: require('../../models/report.model'),
        PharmacyOrder: require('../../models/pharmacyOrder.model'),
        VoiceScribe: require('../../models/voiceScribe.model'),
        Admission: require('../../models/admission.model'),
        InpatientClinicalNote: require('../../models/inpatientClinicalNote.model'),
        InpatientProgressNote: require('../../models/inpatientProgressNote.model'),
        InpatientOrder: require('../../models/inpatientOrder.model'),
        InpatientDrugChart: require('../../models/inpatientDrugChart.model'),
        IPDVitals: require('../../models/ipdVitals.model'),
        SurgeryPlan: require('../../models/surgeryPlan.model'),
        LabInvoice: require('../../models/labInvoice.model'),
        PaymentTransaction: require('../../models/paymentTransaction.model'),
        FacilityCharge: require('../../models/facilityCharge.model'),
    };
}

function normalizePatientRecord(doc, { hospitalId, patientModel }) {
    if (!doc) return null;
    const abdm = doc.abdm || {};
    const dobRaw = abdm.fullDob || (doc.dob ? (doc.dob instanceof Date ? doc.dob.toISOString().slice(0, 10) : String(doc.dob)) : null);
    return {
        patientId: String(doc._id),
        patientModel,
        hospitalId: String(hospitalId),
        patientReference: doc.patientUid || doc.uhid || doc.patientId || String(doc._id),
        name: (abdm.abhaName && String(abdm.abhaName).trim()) || String(doc.name || '').trim(),
        gender: normalizeGender(abdm.abhaGender || doc.gender),
        yearOfBirth: extractYearOfBirth(dobRaw, abdm.abhaYearOfBirth, doc.age),
        dob: dobRaw,
        phone: last10(doc.phone || doc.mobile || abdm.abhaMobile),
        abhaNumber: abdm.abhaNumber || null,
        abhaAddress: abdm.abhaAddress ? String(abdm.abhaAddress).toLowerCase() : null,
        abhaVerified: Boolean(abdm.isVerified),
    };
}

function isDemographicCompatible(candidateDoc, { name, gender, yearOfBirth }) {
    if (gender) {
        const wantG = normalizeGender(gender);
        const gotG = normalizeGender((candidateDoc.abdm && candidateDoc.abdm.abhaGender) || candidateDoc.gender);
        if (wantG && gotG && wantG !== gotG) return false;
    }

    if (yearOfBirth !== undefined && yearOfBirth !== null && yearOfBirth !== '') {
        const wantY = Number(yearOfBirth);
        const gotY = extractYearOfBirth(
            candidateDoc.dob || (candidateDoc.abdm && candidateDoc.abdm.fullDob),
            candidateDoc.abdm && candidateDoc.abdm.abhaYearOfBirth,
            candidateDoc.age
        );
        if (Number.isFinite(wantY) && gotY !== null && wantY !== gotY) return false;
    }

    if (name && String(name).trim()) {
        const wantN = normalizeName(name);
        const gotN = normalizeName(candidateDoc.name || (candidateDoc.abdm && candidateDoc.abdm.abhaName));
        if (wantN && gotN && wantN !== gotN && !gotN.includes(wantN) && !wantN.includes(gotN)) {
            const wantTokens = wantN.split(' ').filter(Boolean);
            const gotTokens = new Set(gotN.split(' ').filter(Boolean));
            const overlap = wantTokens.filter((t) => gotTokens.has(t));
            if (overlap.length === 0) return false;
        }
    }

    return true;
}

function collectIdentifiers(list, pattern) {
    if (!Array.isArray(list)) return [];
    return list
        .filter((item) => item && pattern.test(String(item.type || '')))
        .map((item) => String(item.value || '').trim())
        .filter(Boolean);
}

function sameId(a, b) {
    if (a === undefined || a === null || b === undefined || b === null) return false;
    return String(a) === String(b);
}

function resolveEmbeddedEntry(entries, sourceRecordId, idKeys = ['_id']) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const rawId = String(sourceRecordId || '').trim();
    if (!rawId) return null;

    if (/^index:(\d+)$/.test(rawId)) {
        const idx = Number(rawId.slice(6));
        return Number.isInteger(idx) && idx >= 0 && idx < entries.length ? entries[idx] : null;
    }

    for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        for (const k of idKeys) {
            if (item[k] !== undefined && item[k] !== null && String(item[k]) === rawId) {
                return item;
            }
        }
    }
    return null;
}

function verifyRecordOwnership(record, { hospitalId, patientId, patientDoc }) {
    if (!record || typeof record !== 'object') return false;

    const recordHospId = record.hospitalId || record.clinicId;
    if (!recordHospId || !sameId(recordHospId, hospitalId)) {
        return false;
    }

    if (!patientId) return true;

    const candidatePatientFields = [
        record.userId && (record.userId._id || record.userId),
        record.clinicPatientId && (record.clinicPatientId._id || record.clinicPatientId),
        record.patient && (record.patient._id || record.patient),
        record.patientId && (record.patientId._id || record.patientId),
    ].filter(Boolean);

    if (candidatePatientFields.some((val) => sameId(val, patientId))) {
        return true;
    }

    if (patientDoc) {
        const mrnAliases = [
            patientDoc.patientId,
            patientDoc.uhid,
            patientDoc.patientUid,
        ].filter(Boolean).map(String);

        if (record.patientId && mrnAliases.includes(String(record.patientId))) {
            return true;
        }
    }

    return false;
}

const ALLOWED_SOURCE_MODELS = new Set([
    'Appointment',
    'LabReport',
    'Admission',
    'ClinicalVisit',
    'PharmacyOrder',
    'Report',
    'Invoice',
    'LabInvoice',
    'PaymentTransaction',
    'UserDocument',
    'ClinicPatientReport',
    'ImmunizationEntry',
    'WellnessEntry',
    'IPDVitals',
]);

const SOURCE_MODEL_DEFAULT_HI_TYPE = Object.freeze({
    Appointment: 'OPConsultation',
    ClinicalVisit: 'OPConsultation',
    LabReport: 'DiagnosticReport',
    Admission: 'DischargeSummary',
    PharmacyOrder: 'Prescription',
    Report: 'HealthDocumentRecord',
    UserDocument: 'HealthDocumentRecord',
    ClinicPatientReport: 'HealthDocumentRecord',
    Invoice: 'Invoice',
    LabInvoice: 'Invoice',
    PaymentTransaction: 'Invoice',
    ImmunizationEntry: 'ImmunizationRecord',
    WellnessEntry: 'WellnessRecord',
    IPDVitals: 'WellnessRecord',
});

const SOURCE_MODEL_SORT = Object.freeze({
    Appointment: { appointmentDate: -1, createdAt: -1 },
    LabReport: { createdAt: -1 },
    Admission: { admissionDate: -1, createdAt: -1 },
    ClinicalVisit: { visitDate: -1, createdAt: -1 },
    PharmacyOrder: { createdAt: -1 },
    Report: { uploadedAt: -1, createdAt: -1 },
    LabInvoice: { createdAt: -1 },
    PaymentTransaction: { paymentDate: -1, createdAt: -1 },
    IPDVitals: { createdAt: -1 },
});

function buildPatientRefClauses(Model, { objectIds = [], stringIds = [] } = {}) {
    const validObjectIds = [];
    const seenOids = new Set();
    for (const candidate of objectIds) {
        if (!candidate) continue;
        const str = String(candidate).trim();
        if (!mongoose.Types.ObjectId.isValid(str) || seenOids.has(str)) continue;
        seenOids.add(str);
        validObjectIds.push(candidate instanceof mongoose.Types.ObjectId ? candidate : new mongoose.Types.ObjectId(str));
    }

    const cleanStringIds = Array.from(new Set(
        (Array.isArray(stringIds) ? stringIds : [])
            .map((v) => (v === undefined || v === null ? '' : String(v).trim()))
            .filter(Boolean)
    ));

    const schema = Model && Model.schema;
    if (!schema || typeof schema.path !== 'function') {
        const clauses = [];
        if (validObjectIds.length > 0) {
            clauses.push({ userId: { $in: validObjectIds } });
            clauses.push({ clinicPatientId: { $in: validObjectIds } });
            clauses.push({ patient: { $in: validObjectIds } });
        }
        if (cleanStringIds.length > 0) {
            clauses.push({ userId: { $in: cleanStringIds } });
            clauses.push({ patientId: { $in: cleanStringIds } });
        }
        return clauses;
    }

    const clauses = [];
    for (const field of ['userId', 'clinicPatientId', 'patient', 'patientId']) {
        const pathObj = schema.path(field);
        if (!pathObj) continue;
        // Mongoose path.instance is 'ObjectId' (case-insensitive check avoids CastError with MRN strings)
        const inst = String(pathObj.instance || '').toLowerCase();
        let vals;
        if (inst === 'objectid') {
            vals = validObjectIds;
        } else if (inst === 'mixed') {
            vals = [...validObjectIds, ...cleanStringIds];
        } else {
            vals = cleanStringIds;
        }
        if (vals.length > 0) {
            clauses.push({ [field]: { $in: vals } });
        }
    }
    return clauses;
}

async function execFindSorted(model, query, sortObj = { createdAt: -1 }, limitNum = 50) {
    if (!model || typeof model.find !== 'function') return [];
    let q = model.find(query);
    if (q && typeof q.sort === 'function') q = q.sort(sortObj);
    if (q && typeof q.limit === 'function') q = q.limit(limitNum);
    if (q && typeof q.lean === 'function') q = q.lean();
    const res = await q;
    return Array.isArray(res) ? res : [];
}

function formatRecordDateShort(rawDate) {
    if (!rawDate) return null;
    const d = new Date(rawDate);
    if (Number.isNaN(d.getTime())) return null;
    return {
        iso: d.toISOString(),
        dateOnly: d.toISOString().slice(0, 10),
        short: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }),
    };
}

function summarizeSourceRecord(rec, { sourceModel, sourceDb, fallbackId = null }) {
    const idStr = String((rec && rec._id) || fallbackId || '').trim();
    const rawDate = (rec && (
        rec.appointmentDate ||
        rec.reportDate ||
        rec.admissionDate ||
        rec.visitDate ||
        rec.uploadedAt ||
        rec.date ||
        rec.verifiedAt ||
        rec.createdAt
    )) || null;
    const dt = formatRecordDateShort(rawDate);

    let title = sourceModel;
    if (sourceModel === 'Appointment') {
        const parts = [rec.visitType || 'OPD Visit'];
        if (rec.doctorName) parts.push(`Dr. ${rec.doctorName}`);
        if (rec.department) parts.push(`(${rec.department})`);
        title = parts.join(' ');
    } else if (sourceModel === 'LabReport') {
        const testNames = Array.isArray(rec.tests)
            ? rec.tests.map((t) => t && t.testName).filter(Boolean).slice(0, 2)
            : [];
        title = testNames.length > 0
            ? testNames.join(', ')
            : (rec.reportNumber || rec.department || 'Lab Report');
    } else if (sourceModel === 'Admission') {
        const parts = [rec.ipdNumber ? `IPD ${rec.ipdNumber}` : 'IPD Admission'];
        if (rec.ward) parts.push(rec.ward);
        if (rec.bedNumber && rec.bedNumber !== 'Pending Allocation') parts.push(`Bed ${rec.bedNumber}`);
        title = parts.join(' - ');
    } else if (sourceModel === 'ClinicalVisit') {
        const chief = rec.intake && rec.intake.chiefComplaint;
        const diag = rec.doctorConsultation && Array.isArray(rec.doctorConsultation.diagnosis)
            ? rec.doctorConsultation.diagnosis[0]
            : null;
        title = chief || diag || (rec.visitType ? `Clinical Visit (${rec.visitType})` : 'Clinical Visit');
    } else if (sourceModel === 'PharmacyOrder') {
        const count = Array.isArray(rec.items) ? rec.items.length : 0;
        const parts = [`Prescription Order (${count} item${count === 1 ? '' : 's'})`];
        if (rec.doctorName) parts.push(`Dr. ${rec.doctorName}`);
        title = parts.join(' - ');
    } else if (sourceModel === 'Report') {
        title = rec.fileName || rec.category || 'Diagnostic Report';
    } else if (sourceModel === 'UserDocument') {
        title = rec.fileName || rec.name || rec.docType || 'Patient Document';
    } else if (sourceModel === 'ClinicPatientReport') {
        title = rec.name || rec.filename || 'Clinic Report';
    } else if (sourceModel === 'LabInvoice' || sourceModel === 'Invoice') {
        const amt = rec.netPayable ?? rec.grandTotal ?? rec.totalAmount ?? rec.amount ?? 0;
        title = rec.invoiceNumber ? `Invoice ${rec.invoiceNumber} (INR ${amt})` : (rec.description || `Billing Invoice (INR ${amt})`);
    } else if (sourceModel === 'PaymentTransaction') {
        title = `${rec.description || rec.department || 'Payment Receipt'} (INR ${rec.amount || 0})`;
    } else if (sourceModel === 'ImmunizationEntry') {
        title = `${rec.vaccineName || 'Immunization'}${rec.doseNumber ? ` Dose ${rec.doseNumber}` : ''}`;
    } else if (sourceModel === 'WellnessEntry' || sourceModel === 'IPDVitals') {
        const bpVal = rec.bloodPressure || ((rec.systolicBP && rec.diastolicBP) ? `${rec.systolicBP}/${rec.diastolicBP}` : '');
        title = `Vitals & Wellness${bpVal ? ` (BP ${bpVal})` : ''}`;
    }

    const cleanTitle = sanitizeCareContextDisplay(title);
    const shortId = idStr.length > 10 ? `...${idStr.slice(-6)}` : idStr;
    const statusSuffix = rec && rec.status ? ` [${rec.status}]` : '';
    const datePrefix = dt ? `${dt.short} · ` : '';
    const label = `${datePrefix}${cleanTitle}${statusSuffix} (${shortId})`;
    const display = sanitizeCareContextDisplay(dt ? `${cleanTitle} - ${dt.short}` : cleanTitle);

    return {
        sourceRecordId: idStr,
        sourceModel,
        sourceDb,
        suggestedHiType: SOURCE_MODEL_DEFAULT_HI_TYPE[sourceModel] || 'OPConsultation',
        recordDate: dt ? dt.dateOnly : null,
        label,
        display,
        status: (rec && rec.status) || null,
    };
}

function createPatientResolver({
    models = null,
    getTenantConnection = defaultGetTenantConnection,
    getTenantModels = defaultGetTenantModels,
} = {}) {
    let cachedDefaultModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedDefaultModels) cachedDefaultModels = getDefaultModels();
        return cachedDefaultModels;
    };

    async function resolveActiveHospitalByHipId(hipId) {
        const cleanHipId = String(hipId || '').trim();
        if (!cleanHipId) return null;

        const { Hospital } = getModels();
        const hospital = await execFindOne(Hospital, { 'abdm.hipId': cleanHipId, isActive: true });
        if (!hospital || !hospital.isActive || !hospital.abdm || !hospital.abdm.enabled || !hospital.abdm.hipId) {
            return null;
        }
        return hospital;
    }

    async function resolveActiveHospitalById(hospitalId) {
        if (!hospitalId) return null;
        const { Hospital } = getModels();
        const hospital = await execFindOne(Hospital, { _id: hospitalId, isActive: true });
        if (!hospital || !hospital.isActive || !hospital.abdm || !hospital.abdm.enabled || !hospital.abdm.hipId) {
            return null;
        }
        return hospital;
    }

    async function resolvePatientById({ hospitalId, patientId, patientModel = 'User' }) {
        if (!hospitalId || !patientId) return null;
        const { User, ClinicPatient } = getModels();

        if (patientModel === 'ClinicPatient') {
            const cp = await execFindOne(ClinicPatient, {
                _id: patientId,
                clinicId: hospitalId,
                isActive: { $ne: false },
            });
            return normalizePatientRecord(cp, { hospitalId, patientModel: 'ClinicPatient' });
        }

        if (patientModel === 'User') {
            const u = await execFindOne(User, {
                _id: patientId,
                hospitalId,
                isActive: { $ne: false },
            });
            return normalizePatientRecord(u, { hospitalId, patientModel: 'User' });
        }

        return null;
    }

    async function _searchBothCollections(hospitalId, buildUserQuery, buildClinicQuery) {
        const { User, ClinicPatient } = getModels();
        const [users, clinicPatients] = await Promise.all([
            execFind(User, { hospitalId, isActive: { $ne: false }, ...buildUserQuery() }),
            execFind(ClinicPatient, { clinicId: hospitalId, isActive: { $ne: false }, ...buildClinicQuery() }),
        ]);

        const tagged = [];
        for (const u of users) tagged.push({ doc: u, patientModel: 'User' });
        for (const cp of clinicPatients) tagged.push({ doc: cp, patientModel: 'ClinicPatient' });
        return tagged;
    }

    async function discoverMatchingPatient({
        hospitalId,
        abhaAddress = null,
        abhaNumber = null,
        verifiedIdentifiers = [],
        unverifiedIdentifiers = [],
        name = null,
        gender = null,
        yearOfBirth = null,
    } = {}) {
        if (!hospitalId) return null;

        // 1. Priority 1: Verified ABHA_ADDRESS
        const abhaAddresses = new Set();
        if (abhaAddress && String(abhaAddress).trim()) {
            abhaAddresses.add(String(abhaAddress).trim().toLowerCase());
        }
        for (const val of collectIdentifiers(verifiedIdentifiers, /abha[_-]?address|phr|health[_-]?id$/i)) {
            abhaAddresses.add(val.toLowerCase());
        }
        if (abhaAddresses.size > 0) {
            const list = Array.from(abhaAddresses);
            const hits = await _searchBothCollections(
                hospitalId,
                () => ({ 'abdm.abhaAddress': { $in: list } }),
                () => ({ 'abdm.abhaAddress': { $in: list } })
            );
            if (hits.length === 1) {
                return {
                    patient: normalizePatientRecord(hits[0].doc, { hospitalId, patientModel: hits[0].patientModel }),
                    matchedBy: ['ABHA_ADDRESS'],
                };
            }
            if (hits.length > 1) return null;
        }

        // 2. Priority 2: Verified ABHA_NUMBER
        const abhaNumberVariants = new Set();
        if (abhaNumber) {
            for (const v of formatAbhaVariants(abhaNumber)) abhaNumberVariants.add(v);
        }
        for (const val of collectIdentifiers(verifiedIdentifiers, /abha[_-]?number|ndhm|health[_-]?id[_-]?number/i)) {
            for (const v of formatAbhaVariants(val)) abhaNumberVariants.add(v);
        }
        if (abhaNumberVariants.size > 0) {
            const list = Array.from(abhaNumberVariants);
            const hits = await _searchBothCollections(
                hospitalId,
                () => ({ 'abdm.abhaNumber': { $in: list } }),
                () => ({ 'abdm.abhaNumber': { $in: list } })
            );
            if (hits.length === 1) {
                return {
                    patient: normalizePatientRecord(hits[0].doc, { hospitalId, patientModel: hits[0].patientModel }),
                    matchedBy: ['ABHA_NUMBER'],
                };
            }
            if (hits.length > 1) return null;
        }

        // 3. Priority 3: Verified MOBILE (+ gender / yearOfBirth / name compatibility)
        const mobiles = Array.from(new Set(
            collectIdentifiers(verifiedIdentifiers, /mobile|phone/i)
                .map(last10)
                .filter((m) => m.length === 10)
        ));
        if (mobiles.length > 0) {
            const rawHits = await _searchBothCollections(
                hospitalId,
                () => ({ $or: [{ phone: { $in: mobiles } }, { 'abdm.abhaMobile': { $in: mobiles } }] }),
                () => ({ $or: [{ phone: { $in: mobiles } }, { 'abdm.abhaMobile': { $in: mobiles } }] })
            );
            const filtered = rawHits.filter((h) => isDemographicCompatible(h.doc, { name, gender, yearOfBirth }));
            if (filtered.length === 1) {
                return {
                    patient: normalizePatientRecord(filtered[0].doc, { hospitalId, patientModel: filtered[0].patientModel }),
                    matchedBy: ['MOBILE'],
                };
            }
            if (filtered.length > 1) return null;
        }

        // 4. Priority 4: MR (UHID / MRN / patientUid from verified or unverifiedIdentifiers)
        const mrValues = Array.from(new Set([
            ...collectIdentifiers(verifiedIdentifiers, /^mr$|^mrn$|^uhid$|patient[_-]?(id|uid)/i),
            ...collectIdentifiers(unverifiedIdentifiers, /^mr$|^mrn$|^uhid$|patient[_-]?(id|uid)/i),
        ]));
        if (mrValues.length > 0) {
            const objectIds = mrValues.filter((v) => mongoose.isValidObjectId(v));
            const rawHits = await _searchBothCollections(
                hospitalId,
                () => ({
                    $or: [
                        { patientId: { $in: mrValues } },
                        { uhid: { $in: mrValues } },
                        ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
                    ],
                }),
                () => ({
                    $or: [
                        { patientUid: { $in: mrValues } },
                        ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
                    ],
                })
            );
            const filtered = rawHits.filter((h) => isDemographicCompatible(h.doc, { name, gender, yearOfBirth }));
            if (filtered.length === 1) {
                return {
                    patient: normalizePatientRecord(filtered[0].doc, { hospitalId, patientModel: filtered[0].patientModel }),
                    matchedBy: ['MR'],
                };
            }
        }

        return null;
    }

    async function resolveClinicalSourceRecord({
        hospitalId,
        sourceDb = 'master',
        sourceModel,
        sourceRecordId,
        patientId = null,
        patientModel = 'User',
    }) {
        if (!hospitalId || !sourceModel || !sourceRecordId) return null;
        if (!['master', 'tenant'].includes(sourceDb)) {
            throw new Error(`Invalid sourceDb '${sourceDb}'; expected 'master' or 'tenant'`);
        }

        const m = getModels();
        let patientDoc = null;
        if (patientId) {
            patientDoc = patientModel === 'ClinicPatient'
                ? await execFindOne(m.ClinicPatient, { _id: patientId, clinicId: hospitalId })
                : await execFindOne(m.User, { _id: patientId, hospitalId });
            if (!patientDoc) return null;
        }

        if (sourceModel === 'UserDocument') {
            if (!patientId) return null;
            const user = patientDoc || await execFindOne(m.User, { _id: patientId, hospitalId });
            if (!user || !sameId(user.hospitalId, hospitalId)) return null;
            const docs = user.fertilityProfile && Array.isArray(user.fertilityProfile.documents)
                ? user.fertilityProfile.documents
                : [];
            const entry = resolveEmbeddedEntry(docs, sourceRecordId, ['_id', 'fileId', 'url']);
            if (!entry) return null;
            return {
                ...entry,
                sourceDb: 'master',
                sourceModel: 'UserDocument',
                hospitalId: user.hospitalId,
                patientId: user._id,
            };
        }

        if (sourceModel === 'ClinicPatientReport') {
            if (!patientId) return null;
            const cp = patientDoc || await execFindOne(m.ClinicPatient, { _id: patientId, clinicId: hospitalId });
            if (!cp || !sameId(cp.clinicId, hospitalId)) return null;
            const entry = resolveEmbeddedEntry(cp.reports || [], sourceRecordId, ['_id', 'filename']);
            if (!entry) return null;
            return {
                ...entry,
                sourceDb: 'master',
                sourceModel: 'ClinicPatientReport',
                clinicId: cp.clinicId,
                hospitalId: cp.clinicId,
                patientId: cp._id,
            };
        }

        if (sourceModel === 'ImmunizationEntry') {
            if (!patientDoc) return null;
            const entry = resolveEmbeddedEntry(patientDoc.immunizations || [], sourceRecordId, ['_id', 'vaccineName']);
            if (!entry) return null;
            return {
                ...entry,
                sourceDb: 'master',
                sourceModel: 'ImmunizationEntry',
                hospitalId,
                patientId: patientDoc._id,
            };
        }

        if (sourceModel === 'WellnessEntry') {
            if (!patientDoc) return null;
            if (String(sourceRecordId) === 'current-vitals' && patientDoc.vitals && typeof patientDoc.vitals === 'object') {
                return {
                    ...patientDoc.vitals,
                    _id: 'current-vitals',
                    recordDate: patientDoc.vitals.lastRecorded || patientDoc.updatedAt || new Date(),
                    sourceDb: 'master',
                    sourceModel: 'WellnessEntry',
                    hospitalId,
                    patientId: patientDoc._id,
                };
            }
            const entry = resolveEmbeddedEntry(patientDoc.wellnessRecords || [], sourceRecordId, ['_id']);
            if (!entry) return null;
            return {
                ...entry,
                sourceDb: 'master',
                sourceModel: 'WellnessEntry',
                hospitalId,
                patientId: patientDoc._id,
            };
        }

        if (sourceModel === 'Invoice') {
            for (const candidateModel of ['LabInvoice', 'PaymentTransaction']) {
                const M = m[candidateModel];
                if (!M) continue;
                const found = await execFindOne(M, { _id: sourceRecordId, hospitalId });
                if (found && verifyRecordOwnership(found, { hospitalId, patientId, patientDoc })) {
                    return {
                        ...found,
                        totalAmount: found.netPayable ?? found.grandTotal ?? found.totalAmount ?? found.amount ?? 0,
                        lineItems: Array.isArray(found.items) && found.items.length ? found.items : undefined,
                        _resolvedFrom: 'master',
                        _resolvedModel: candidateModel,
                    };
                }
            }
            return null;
        }

        if (sourceDb === 'tenant') {
            try {
                const tenantDb = await getTenantConnection(String(hospitalId));
                if (tenantDb) {
                    const tenantModels = getTenantModels(tenantDb);
                    const TenantModel = tenantModels && tenantModels[sourceModel];
                    if (TenantModel) {
                        const tenantRec = await execFindOne(TenantModel, { _id: sourceRecordId, hospitalId });
                        if (tenantRec && verifyRecordOwnership(tenantRec, { hospitalId, patientId, patientDoc })) {
                            return { ...tenantRec, _resolvedFrom: 'tenant' };
                        }
                    }
                }
            } catch (err) {
                // Fall back cleanly to Master DB when tenant connection/model is absent
            }
        }

        const MasterModel = m[sourceModel];
        if (!MasterModel) return null;

        const masterRec = await execFindOne(MasterModel, { _id: sourceRecordId, hospitalId });
        if (!masterRec || !verifyRecordOwnership(masterRec, { hospitalId, patientId, patientDoc })) {
            return null;
        }
        return { ...masterRec, _resolvedFrom: 'master' };
    }

    async function listPatientSourceRecords({
        hospitalId,
        patientId,
        patientModel = 'User',
        sourceDb = 'master',
        sourceModel = 'Appointment',
        limit = 50,
    } = {}) {
        if (!hospitalId || !patientId) return [];
        if (!['master', 'tenant'].includes(sourceDb)) {
            throw new Error(`Invalid sourceDb '${sourceDb}'; expected 'master' or 'tenant'`);
        }
        const cleanModel = String(sourceModel || 'Appointment').trim();
        if (!ALLOWED_SOURCE_MODELS.has(cleanModel)) {
            return [];
        }

        const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
        const m = getModels();
        const patientDoc = patientModel === 'ClinicPatient'
            ? await execFindOne(m.ClinicPatient, { _id: patientId, clinicId: hospitalId })
            : await execFindOne(m.User, { _id: patientId, hospitalId });
        if (!patientDoc) return null;

        if (cleanModel === 'UserDocument') {
            if (patientModel !== 'User') return [];
            const docs = patientDoc.fertilityProfile && Array.isArray(patientDoc.fertilityProfile.documents)
                ? patientDoc.fertilityProfile.documents
                : [];
            return docs
                .map((entry, idx) => {
                    const fallbackId = entry && (entry._id || entry.fileId)
                        ? String(entry._id || entry.fileId)
                        : `index:${idx}`;
                    return {
                        sortTs: new Date((entry && (entry.uploadedAt || entry.date)) || 0).getTime() || 0,
                        item: summarizeSourceRecord(entry || {}, {
                            sourceModel: 'UserDocument',
                            sourceDb: 'master',
                            fallbackId,
                        }),
                    };
                })
                .sort((a, b) => b.sortTs - a.sortTs)
                .slice(0, safeLimit)
                .map((x) => x.item);
        }

        if (cleanModel === 'ClinicPatientReport') {
            if (patientModel !== 'ClinicPatient') return [];
            const reports = Array.isArray(patientDoc.reports) ? patientDoc.reports : [];
            return reports
                .map((entry, idx) => {
                    const fallbackId = entry && (entry._id || entry.filename)
                        ? String(entry._id || entry.filename)
                        : `index:${idx}`;
                    return {
                        sortTs: new Date((entry && (entry.uploadedAt || entry.date)) || 0).getTime() || 0,
                        item: summarizeSourceRecord(entry || {}, {
                            sourceModel: 'ClinicPatientReport',
                            sourceDb: 'master',
                            fallbackId,
                        }),
                    };
                })
                .sort((a, b) => b.sortTs - a.sortTs)
                .slice(0, safeLimit)
                .map((x) => x.item);
        }

        if (cleanModel === 'ImmunizationEntry') {
            const list = Array.isArray(patientDoc.immunizations) ? patientDoc.immunizations : [];
            return list
                .map((entry, idx) => {
                    const fallbackId = entry && entry._id ? String(entry._id) : `index:${idx}`;
                    return {
                        sortTs: new Date((entry && (entry.administeredAt || entry.createdAt)) || 0).getTime() || 0,
                        item: summarizeSourceRecord({ ...(entry || {}), recordDate: entry?.administeredAt }, {
                            sourceModel: 'ImmunizationEntry',
                            sourceDb: 'master',
                            fallbackId,
                        }),
                    };
                })
                .sort((a, b) => b.sortTs - a.sortTs)
                .slice(0, safeLimit)
                .map((x) => x.item);
        }

        if (cleanModel === 'WellnessEntry') {
            const list = Array.isArray(patientDoc.wellnessRecords) ? [...patientDoc.wellnessRecords] : [];
            if (patientDoc.vitals && typeof patientDoc.vitals === 'object') {
                const hasV = ['bloodPressure', 'pulse', 'temperature', 'spo2', 'weight', 'height', 'bmi', 'respiratoryRate']
                    .some((k) => patientDoc.vitals[k] !== undefined && patientDoc.vitals[k] !== null && String(patientDoc.vitals[k]).trim() !== '');
                if (hasV) {
                    list.push({
                        ...patientDoc.vitals,
                        _id: 'current-vitals',
                        recordedAt: patientDoc.vitals.lastRecorded || patientDoc.updatedAt || new Date(),
                    });
                }
            }
            return list
                .map((entry, idx) => {
                    const fallbackId = entry && entry._id ? String(entry._id) : `index:${idx}`;
                    return {
                        sortTs: new Date((entry && (entry.recordedAt || entry.lastRecorded || entry.createdAt)) || 0).getTime() || 0,
                        item: summarizeSourceRecord({ ...(entry || {}), createdAt: entry?.recordedAt }, {
                            sourceModel: 'WellnessEntry',
                            sourceDb: 'master',
                            fallbackId,
                        }),
                    };
                })
                .sort((a, b) => b.sortTs - a.sortTs)
                .slice(0, safeLimit)
                .map((x) => x.item);
        }

        const objectIds = [patientDoc._id].filter(Boolean);
        const stringIds = Array.from(new Set([
            patientDoc._id && String(patientDoc._id),
            patientDoc.patientId && String(patientDoc.patientId),
            patientDoc.uhid && String(patientDoc.uhid),
            patientDoc.patientUid && String(patientDoc.patientUid),
        ].filter(Boolean)));

        if (cleanModel === 'Invoice') {
            const billingMerged = [];
            for (const candModel of ['LabInvoice', 'PaymentTransaction']) {
                const M = m[candModel];
                if (!M) continue;
                const refClauses = buildPatientRefClauses(M, { objectIds, stringIds });
                if (refClauses.length === 0) continue;
                const rows = await execFindSorted(M, { hospitalId, $or: refClauses }, SOURCE_MODEL_SORT[candModel] || { createdAt: -1 }, safeLimit);
                for (const rec of rows) {
                    if (!verifyRecordOwnership(rec, { hospitalId, patientId, patientDoc })) continue;
                    const ts = new Date(rec.paymentDate || rec.createdAt || 0).getTime() || 0;
                    billingMerged.push({
                        sortTs: ts,
                        item: summarizeSourceRecord(rec, {
                            sourceModel: candModel,
                            sourceDb: 'master',
                        }),
                    });
                }
            }
            return billingMerged
                .sort((a, b) => b.sortTs - a.sortTs)
                .slice(0, safeLimit)
                .map((x) => x.item);
        }

        const sortSpec = SOURCE_MODEL_SORT[cleanModel] || { createdAt: -1 };
        const fetchOwnedFromModel = async (CandidateModel) => {
            if (!CandidateModel) return [];
            const refClauses = buildPatientRefClauses(CandidateModel, { objectIds, stringIds });
            if (refClauses.length === 0) return [];
            const rows = await execFindSorted(
                CandidateModel,
                { hospitalId, $or: refClauses },
                sortSpec,
                safeLimit
            );
            return rows.filter((rec) => verifyRecordOwnership(rec, { hospitalId, patientId, patientDoc }));
        };

        let owned = [];
        let resolvedFrom = 'master';

        if (sourceDb === 'tenant') {
            try {
                const tenantDb = await getTenantConnection(String(hospitalId));
                if (tenantDb) {
                    const tenantModels = getTenantModels(tenantDb);
                    if (tenantModels && tenantModels[cleanModel]) {
                        owned = await fetchOwnedFromModel(tenantModels[cleanModel]);
                        if (owned.length > 0) {
                            resolvedFrom = 'tenant';
                        }
                    }
                }
            } catch (_) {
                // Fall back cleanly to Master DB when tenant connection/model is absent
            }
        }

        if (owned.length === 0 && m[cleanModel]) {
            owned = await fetchOwnedFromModel(m[cleanModel]);
            resolvedFrom = 'master';
        }

        return owned
            .map((rec) => {
                const ts = new Date(
                    rec.appointmentDate ||
                    rec.reportDate ||
                    rec.admissionDate ||
                    rec.visitDate ||
                    rec.uploadedAt ||
                    rec.createdAt ||
                    0
                ).getTime() || 0;
                return {
                    sortTs: ts,
                    item: summarizeSourceRecord(rec, {
                        sourceModel: cleanModel,
                        sourceDb: resolvedFrom,
                    }),
                };
            })
            .sort((a, b) => b.sortTs - a.sortTs)
            .slice(0, safeLimit)
            .map((x) => x.item);
    }

    return {
        resolveActiveHospitalByHipId,
        resolveActiveHospitalById,
        resolvePatientById,
        discoverMatchingPatient,
        resolveClinicalSourceRecord,
        listPatientSourceRecords,
    };
}

const defaultResolver = createPatientResolver();

module.exports = {
    createPatientResolver,
    buildPatientRefClauses,
    ...defaultResolver,
};
