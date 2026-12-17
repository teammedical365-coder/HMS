'use strict';
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const objectStorage = require('../../services/storage/objectStorage.service');
const {
    HI_TYPES,
    HI_TYPE_TO_FHIR_DOC_NAME,
    formatAbdmTimestamp,
} = require('./hipConstants');

const UPLOADS_ROOT_DIR = path.resolve(__dirname, '../../../uploads');
const MAX_LOCAL_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB memory safety cap

function readSafeLocalAttachmentBase64(rawPathOrFilename, attachmentMap = null) {
    const cleanRaw = String(rawPathOrFilename || '').trim();
    if (!cleanRaw) return null;
    if (attachmentMap) {
        const fromMap = attachmentMap instanceof Map ? attachmentMap.get(cleanRaw) : attachmentMap[cleanRaw];
        if (fromMap) return String(fromMap);
        const eosKey = objectStorage.extractStorageKey(cleanRaw);
        if (eosKey) {
            const fromKey = attachmentMap instanceof Map ? attachmentMap.get(eosKey) : attachmentMap[eosKey];
            if (fromKey) return String(fromKey);
        }
    }
    if (/^https?:\/\//i.test(cleanRaw)) return null;
    const rel = cleanRaw.replace(/^\/+/, '').replace(/^uploads[\\/]+/i, '');
    const candidate = path.resolve(UPLOADS_ROOT_DIR, rel);
    if (!candidate.startsWith(UPLOADS_ROOT_DIR + path.sep)) return null;
    try {
        if (!fs.existsSync(candidate)) return null;
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LOCAL_ATTACHMENT_BYTES) return null;
        return fs.readFileSync(candidate).toString('base64');
    } catch (_) {
        return null;
    }
}

class FhirValidationError extends Error {
    constructor(message, details = []) {
        super(message);
        this.name = 'FhirValidationError';
        this.code = 'FHIR_VALIDATION_ERROR';
        this.status = 422;
        this.details = details;
    }
}

const NRCES_PROFILES = Object.freeze({
    DocumentBundle: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/DocumentBundle',
    Patient: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Patient',
    Organization: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Organization',
    Practitioner: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Practitioner',
    Encounter: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Encounter',
    Condition: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Condition',
    Observation: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Observation',
    MedicationRequest: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/MedicationRequest',
    DiagnosticReport: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/DiagnosticReportLab',
    DocumentReference: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/DocumentReference',
    Immunization: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Immunization',
    CarePlan: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/CarePlan',
    Binary: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/Binary',
    Invoice: 'http://hl7.org/fhir/StructureDefinition/Invoice',
    OPConsultation: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/OPConsultRecord',
    Prescription: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/PrescriptionRecord',
    DiagnosticReportDoc: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/DiagnosticReportRecord',
    DischargeSummary: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/DischargeSummaryRecord',
    HealthDocumentRecord: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/HealthDocumentRecord',
    WellnessRecord: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/WellnessRecord',
    ImmunizationRecord: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/ImmunizationRecord',
    InvoiceRecord: 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/InvoiceRecord',
});

function toFhirGender(raw) {
    const g = String(raw || '').trim().toLowerCase();
    if (g === 'm' || g === 'male') return 'male';
    if (g === 'f' || g === 'female') return 'female';
    if (g === 'o' || g === 'other') return 'other';
    return 'unknown';
}

function toFhirDateString(rawDob, yob = null) {
    if (rawDob) {
        if (rawDob instanceof Date && !Number.isNaN(rawDob.getTime())) {
            return rawDob.toISOString().slice(0, 10);
        }
        const s = String(rawDob).trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }
    if (yob && Number.isFinite(Number(yob))) {
        return String(Math.trunc(Number(yob)));
    }
    return undefined;
}

function escapeNarrativeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function buildNarrative(title, text) {
    return {
        status: 'generated',
        div: `<div xmlns="http://www.w3.org/1999/xhtml"><p><strong>${escapeNarrativeHtml(title)}</strong>: ${escapeNarrativeHtml(text)}</p></div>`,
    };
}

function addResourceEntry(entries, resource) {
    const id = resource.id || uuidv4();
    const resWithId = { ...resource, id };
    const fullUrl = `urn:uuid:${id}`;
    entries.push({ fullUrl, resource: resWithId });
    return fullUrl;
}

function buildPatientResource(patient = {}) {
    const identifiers = [];
    if (patient.patientReference || patient.patientId) {
        identifiers.push({
            type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR', display: 'Medical record number' }] },
            system: 'https://medical365.in/mrn',
            value: String(patient.patientReference || patient.patientId),
        });
    }
    if (patient.abhaNumber) {
        identifiers.push({
            type: { coding: [{ system: 'https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-identifier-type-code', code: 'ABHA', display: 'ABHA Number' }] },
            system: 'https://healthid.ndhm.gov.in',
            value: String(patient.abhaNumber),
        });
    }
    if (patient.abhaAddress) {
        identifiers.push({
            system: 'https://phr.abdm.gov.in',
            value: String(patient.abhaAddress),
        });
    }

    const res = {
        resourceType: 'Patient',
        id: uuidv4(),
        meta: { profile: [NRCES_PROFILES.Patient] },
        identifier: identifiers,
        name: [{ text: String(patient.name || 'Patient') }],
        gender: toFhirGender(patient.gender),
    };

    const birthDate = toFhirDateString(patient.dob, patient.yearOfBirth);
    if (birthDate) res.birthDate = birthDate;

    if (patient.phone) {
        res.telecom = [{ system: 'phone', value: String(patient.phone), use: 'mobile' }];
    }
    return res;
}

function buildOrganizationResource(hospital = {}) {
    const hipId = (hospital.abdm && hospital.abdm.hipId) || hospital.hipId || String(hospital._id || 'HFR-FACILITY');
    const res = {
        resourceType: 'Organization',
        id: uuidv4(),
        meta: { profile: [NRCES_PROFILES.Organization] },
        identifier: [
            {
                type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'PRN', display: 'Provider number' }] },
                system: 'https://facility.ndhm.gov.in',
                value: String(hipId),
            },
        ],
        name: String(hospital.name || 'Medical365 Facility'),
    };
    const telecom = [];
    if (hospital.phone) telecom.push({ system: 'phone', value: String(hospital.phone) });
    if (hospital.email) telecom.push({ system: 'email', value: String(hospital.email) });
    if (telecom.length) res.telecom = telecom;
    if (hospital.address || hospital.city || hospital.state) {
        res.address = [{
            text: [hospital.address, hospital.city, hospital.state].filter(Boolean).join(', '),
            city: hospital.city || undefined,
            state: hospital.state || undefined,
            country: 'IN',
        }];
    }
    return res;
}

function buildPractitionerResource(practitioner = {}, sourceRecord = {}) {
    const name = practitioner.name || sourceRecord.doctorName || sourceRecord.referringDoctor?.name || 'Attending Clinician';
    const pracId = practitioner.hprId || practitioner.doctorId || sourceRecord.doctorId || sourceRecord.releasedBy || 'HMS-DOC';
    const system = practitioner.hprId ? 'https://hpr.ndhm.gov.in' : 'https://medical365.in/practitioner';
    return {
        resourceType: 'Practitioner',
        id: uuidv4(),
        meta: { profile: [NRCES_PROFILES.Practitioner] },
        identifier: [{ system, value: String(pracId) }],
        name: [{ text: String(name) }],
    };
}

function buildEncounterResource({ isIpd = false, patientRef, orgRef, sourceRecord = {}, careContext = {} }) {
    const startRaw = sourceRecord.admissionDate || sourceRecord.visitDate || sourceRecord.appointmentDate || careContext.recordDate || new Date();
    const endRaw = sourceRecord.dischargeDate || sourceRecord.releasedAt || startRaw;
    return {
        resourceType: 'Encounter',
        id: uuidv4(),
        meta: { profile: [NRCES_PROFILES.Encounter] },
        status: 'finished',
        class: {
            system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
            code: isIpd ? 'IMP' : 'AMB',
            display: isIpd ? 'inpatient encounter' : 'ambulatory',
        },
        subject: { reference: patientRef },
        serviceProvider: { reference: orgRef },
        period: {
            start: formatAbdmTimestamp(startRaw),
            end: formatAbdmTimestamp(endRaw),
        },
    };
}

function extractMedicationList(sourceRecord = {}) {
    if (Array.isArray(sourceRecord.pharmacy) && sourceRecord.pharmacy.length) return sourceRecord.pharmacy;
    if (Array.isArray(sourceRecord.items) && sourceRecord.items.length) return sourceRecord.items;
    if (sourceRecord.doctorConsultation && Array.isArray(sourceRecord.doctorConsultation.prescription)) {
        return sourceRecord.doctorConsultation.prescription.map((m) => ({
            medicineName: m.medicine || m.medicineName || '',
            dosage: m.dosage || '',
            duration: m.duration || '',
            instructions: m.instruction || m.instructions || '',
        }));
    }
    if (sourceRecord.dischargeSummary && Array.isArray(sourceRecord.dischargeSummary.dischargeMedications)) {
        return sourceRecord.dischargeSummary.dischargeMedications;
    }
    return [];
}

function buildMedicationRequestEntry(entries, { item, patientRef, practitionerRef, encounterRef }) {
    const medName = item.medicineName || item.name || item.medicine || 'Prescribed Medication';
    const dosageText = [item.dosage || item.dose, item.route, item.frequency, item.duration, item.instructions]
        .filter(Boolean)
        .join(' | ') || 'As directed';
    return addResourceEntry(entries, {
        resourceType: 'MedicationRequest',
        meta: { profile: [NRCES_PROFILES.MedicationRequest] },
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: {
            text: String(medName),
        },
        subject: { reference: patientRef },
        encounter: encounterRef ? { reference: encounterRef } : undefined,
        requester: practitionerRef ? { reference: practitionerRef } : undefined,
        dosageInstruction: [{ text: dosageText }],
    });
}

function buildConditionEntry(entries, { text, categoryCode = 'encounter-diagnosis', patientRef, encounterRef }) {
    return addResourceEntry(entries, {
        resourceType: 'Condition',
        meta: { profile: [NRCES_PROFILES.Condition] },
        clinicalStatus: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
        },
        category: [{
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: categoryCode }],
        }],
        code: { text: String(text) },
        subject: { reference: patientRef },
        encounter: encounterRef ? { reference: encounterRef } : undefined,
    });
}

const VITAL_LOINC_MAP = Object.freeze({
    bp: { code: '85354-9', display: 'Blood pressure panel', unit: 'mmHg' },
    bloodPressure: { code: '85354-9', display: 'Blood pressure panel', unit: 'mmHg' },
    pulse: { code: '8867-4', display: 'Heart rate', unit: '/min' },
    temperature: { code: '8310-5', display: 'Body temperature', unit: 'degF' },
    temp: { code: '8310-5', display: 'Body temperature', unit: 'degF' },
    spo2: { code: '2708-6', display: 'Oxygen saturation', unit: '%' },
    weight: { code: '29463-7', display: 'Body weight', unit: 'kg' },
    height: { code: '8302-2', display: 'Body height', unit: 'cm' },
    bmi: { code: '39156-5', display: 'Body mass index', unit: 'kg/m2' },
    rr: { code: '9279-1', display: 'Respiratory rate', unit: '/min' },
    respiratoryRate: { code: '9279-1', display: 'Respiratory rate', unit: '/min' },
    bloodGlucose: { code: '2339-0', display: 'Glucose [Mass/volume] in Blood', unit: 'mg/dL' },
});

function buildVitalObservations(entries, vitalsObj, { patientRef, encounterRef }) {
    if (!vitalsObj || typeof vitalsObj !== 'object') return [];
    const refs = [];

    if (vitalsObj.systolicBP !== undefined && vitalsObj.diastolicBP !== undefined) {
        refs.push(addResourceEntry(entries, {
            resourceType: 'Observation',
            meta: { profile: [NRCES_PROFILES.Observation] },
            status: 'final',
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '85354-9', display: 'Blood pressure panel' }], text: 'Blood Pressure' },
            subject: { reference: patientRef },
            encounter: encounterRef ? { reference: encounterRef } : undefined,
            component: [
                {
                    code: { coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Systolic blood pressure' }] },
                    valueQuantity: { value: Number(vitalsObj.systolicBP), unit: 'mmHg' },
                },
                {
                    code: { coding: [{ system: 'http://loinc.org', code: '8462-4', display: 'Diastolic blood pressure' }] },
                    valueQuantity: { value: Number(vitalsObj.diastolicBP), unit: 'mmHg' },
                },
            ],
        }));
    }

    for (const [k, spec] of Object.entries(VITAL_LOINC_MAP)) {
        const raw = vitalsObj[k];
        if (raw === undefined || raw === null || String(raw).trim() === '') continue;

        if ((k === 'bp' || k === 'bloodPressure') && /^\d+\s*\/\s*\d+$/.test(String(raw).trim())) {
            const [sys, dia] = String(raw).split('/').map((n) => Number(n.trim()));
            refs.push(addResourceEntry(entries, {
                resourceType: 'Observation',
                meta: { profile: [NRCES_PROFILES.Observation] },
                status: 'final',
                category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
                code: { coding: [{ system: 'http://loinc.org', code: spec.code, display: spec.display }], text: 'Blood Pressure' },
                subject: { reference: patientRef },
                encounter: encounterRef ? { reference: encounterRef } : undefined,
                component: [
                    { code: { coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Systolic BP' }] }, valueQuantity: { value: sys, unit: 'mmHg' } },
                    { code: { coding: [{ system: 'http://loinc.org', code: '8462-4', display: 'Diastolic BP' }] }, valueQuantity: { value: dia, unit: 'mmHg' } },
                ],
            }));
            continue;
        }

        const num = Number(String(raw).replace(/[^\d.-]/g, ''));
        const obs = {
            resourceType: 'Observation',
            meta: { profile: [NRCES_PROFILES.Observation] },
            status: 'final',
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: spec.code, display: spec.display }], text: spec.display },
            subject: { reference: patientRef },
            encounter: encounterRef ? { reference: encounterRef } : undefined,
        };
        if (Number.isFinite(num) && String(raw).trim() !== '') {
            obs.valueQuantity = { value: num, unit: spec.unit };
        } else {
            obs.valueString = String(raw);
        }
        refs.push(addResourceEntry(entries, obs));
    }

    return refs;
}

function buildCarePlanEntry(entries, { title, description, patientRef, encounterRef }) {
    return addResourceEntry(entries, {
        resourceType: 'CarePlan',
        meta: { profile: [NRCES_PROFILES.CarePlan] },
        status: 'active',
        intent: 'plan',
        title: String(title),
        description: String(description),
        subject: { reference: patientRef },
        encounter: encounterRef ? { reference: encounterRef } : undefined,
    });
}

function buildDocumentReferenceEntry(entries, { title, url, contentType = 'application/pdf', textSummary = '', dataBase64 = null, attachmentMap = null, patientRef, encounterRef }) {
    let resolvedBase64 = dataBase64 ? String(dataBase64) : null;
    if (!resolvedBase64 && url) {
        resolvedBase64 = readSafeLocalAttachmentBase64(url, attachmentMap);
    }
    const attachment = {
        contentType: resolvedBase64 ? contentType : (url ? contentType : 'text/plain'),
        title: String(title || 'Clinical Document'),
    };
    if (resolvedBase64) {
        attachment.data = resolvedBase64;
    } else if (url) {
        attachment.url = String(url);
    } else {
        attachment.data = Buffer.from(String(textSummary || title || 'Document'), 'utf8').toString('base64');
    }

    return addResourceEntry(entries, {
        resourceType: 'DocumentReference',
        meta: { profile: [NRCES_PROFILES.DocumentReference] },
        status: 'current',
        type: { text: String(title || 'Clinical Document') },
        subject: { reference: patientRef },
        context: encounterRef ? { encounter: [{ reference: encounterRef }] } : undefined,
        content: [{ attachment }],
    });
}

function buildSectionsForOpConsultation(entries, sourceRecord, ctx) {
    const sections = [];

    const chiefComplaints = [];
    if (sourceRecord.symptoms) chiefComplaints.push(sourceRecord.symptoms);
    if (sourceRecord.intake && sourceRecord.intake.chiefComplaint) chiefComplaints.push(sourceRecord.intake.chiefComplaint);
    if (sourceRecord.clinicalSummary && Array.isArray(sourceRecord.clinicalSummary.chiefComplaint)) {
        chiefComplaints.push(...sourceRecord.clinicalSummary.chiefComplaint);
    }
    if (chiefComplaints.length) {
        const ref = buildConditionEntry(entries, { text: chiefComplaints.join('; '), categoryCode: 'problem-list-item', ...ctx });
        sections.push({
            title: 'Chief complaints',
            code: { coding: [{ system: 'http://snomed.info/sct', code: '422843007', display: 'Chief complaint section' }] },
            entry: [{ reference: ref }],
        });
    }

    const diagList = [];
    if (sourceRecord.diagnosis) {
        diagList.push(...(Array.isArray(sourceRecord.diagnosis) ? sourceRecord.diagnosis : [sourceRecord.diagnosis]));
    }
    if (sourceRecord.doctorConsultation && Array.isArray(sourceRecord.doctorConsultation.diagnosis)) {
        diagList.push(...sourceRecord.doctorConsultation.diagnosis);
    }
    if (sourceRecord.mergedData && sourceRecord.mergedData.diagnosis) {
        diagList.push(sourceRecord.mergedData.diagnosis);
    }
    if (diagList.filter(Boolean).length) {
        const ref = buildConditionEntry(entries, { text: diagList.filter(Boolean).join('; '), categoryCode: 'encounter-diagnosis', ...ctx });
        sections.push({
            title: 'Diagnosis',
            code: { coding: [{ system: 'http://loinc.org', code: '29308-4', display: 'Diagnosis' }] },
            entry: [{ reference: ref }],
        });
    }

    const vitals = sourceRecord.vitals || (sourceRecord.intake && sourceRecord.intake.vitals) || null;
    const vitalRefs = buildVitalObservations(entries, vitals, ctx);
    if (vitalRefs.length) {
        sections.push({
            title: 'Physical examination',
            code: { coding: [{ system: 'http://snomed.info/sct', code: '425044008', display: 'Physical exam section' }] },
            entry: vitalRefs.map((reference) => ({ reference })),
        });
    }

    const meds = extractMedicationList(sourceRecord);
    if (meds.length) {
        const medRefs = meds.map((item) => buildMedicationRequestEntry(entries, { item, ...ctx }));
        sections.push({
            title: 'Medications',
            code: { coding: [{ system: 'http://snomed.info/sct', code: '721912009', display: 'Medication summary document' }] },
            entry: medRefs.map((reference) => ({ reference })),
        });
    }

    const notesText = sourceRecord.doctorNotes || sourceRecord.notes || sourceRecord.doctorConsultation?.clinicalNotes || sourceRecord.soap?.plan || 'Consultation completed';
    const followUpDesc = sourceRecord.followUpDate
        ? `${notesText} (Follow-up: ${formatAbdmTimestamp(sourceRecord.followUpDate).slice(0, 10)})`
        : notesText;
    const planRef = buildCarePlanEntry(entries, {
        title: 'Consultation Plan & Notes',
        description: followUpDesc,
        ...ctx,
    });
    sections.push({
        title: 'Follow up & Clinical Notes',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '736271009', display: 'Outpatient care plan' }] },
        entry: [{ reference: planRef }],
    });

    return sections;
}

function buildSectionsForPrescription(entries, sourceRecord, ctx) {
    const meds = extractMedicationList(sourceRecord);
    const medRefs = (meds.length ? meds : [{ medicineName: 'General Prescription' }])
        .map((item) => buildMedicationRequestEntry(entries, { item, ...ctx }));

    const sectionEntries = medRefs.map((reference) => ({ reference }));
    const attachments = Array.isArray(sourceRecord.prescriptions) ? sourceRecord.prescriptions : [];
    for (const att of attachments) {
        if (att && att.url) {
            const docRef = buildDocumentReferenceEntry(entries, {
                title: att.name || 'Prescription Attachment',
                url: att.url,
                ...ctx,
            });
            sectionEntries.push({ reference: docRef });
        }
    }
    if (sourceRecord.prescription && typeof sourceRecord.prescription === 'string') {
        const docRef = buildDocumentReferenceEntry(entries, {
            title: 'Uploaded Prescription',
            url: sourceRecord.prescription,
            ...ctx,
        });
        sectionEntries.push({ reference: docRef });
    }

    return [{
        title: 'Prescription Items',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '440545006', display: 'Prescription record' }] },
        entry: sectionEntries,
    }];
}

function buildSectionsForDiagnosticReport(entries, sourceRecord, ctx) {
    const snap = sourceRecord.finalizedSnapshot || sourceRecord;
    const tests = Array.isArray(snap.tests) && snap.tests.length
        ? snap.tests
        : (snap.testName ? [{ testName: snap.testName, testCode: snap.testCode, department: snap.department, parameters: snap.resultParameters || [], overallRemarks: snap.clinicalFindings || snap.overallRemarks }] : []);

    const diagRefs = [];
    for (const test of tests) {
        const obsRefs = [];
        const params = Array.isArray(test.parameters) ? test.parameters : [];
        for (const p of params) {
            const obs = {
                resourceType: 'Observation',
                meta: { profile: [NRCES_PROFILES.Observation] },
                status: 'final',
                code: {
                    coding: p.parameterCode ? [{ system: 'https://medical365.in/lab-param', code: String(p.parameterCode), display: String(p.parameterName) }] : undefined,
                    text: String(p.parameterName || test.testName || 'Analyte'),
                },
                subject: { reference: ctx.patientRef },
                encounter: ctx.encounterRef ? { reference: ctx.encounterRef } : undefined,
            };
            if (p.numericValue !== null && p.numericValue !== undefined && Number.isFinite(Number(p.numericValue))) {
                obs.valueQuantity = {
                    value: Number(p.numericValue),
                    unit: p.unit || undefined,
                };
            } else {
                obs.valueString = String(p.enteredValue || 'Recorded');
            }
            if (p.referenceRangeText) {
                obs.referenceRange = [{ text: String(p.referenceRangeText) }];
            }
            if (p.abnormalFlag && !['NORMAL', 'NOT_APPLICABLE', 'RANGE_NOT_CONFIGURED'].includes(String(p.abnormalFlag))) {
                obs.interpretation = [{ text: String(p.abnormalFlag) }];
            }
            obsRefs.push(addResourceEntry(entries, obs));
        }

        const diagReport = {
            resourceType: 'DiagnosticReport',
            meta: { profile: [NRCES_PROFILES.DiagnosticReport] },
            status: 'final',
            category: [{ text: String(test.department || snap.department || 'Laboratory') }],
            code: {
                coding: test.testCode ? [{ system: 'https://medical365.in/lab-test', code: String(test.testCode), display: String(test.testName) }] : undefined,
                text: String(test.testName || 'Diagnostic Test'),
            },
            subject: { reference: ctx.patientRef },
            encounter: ctx.encounterRef ? { reference: ctx.encounterRef } : undefined,
            effectiveDateTime: formatAbdmTimestamp(test.verifiedAt || snap.releasedAt || snap.createdAt || new Date()),
            resultsInterpreter: ctx.practitionerRef ? [{ reference: ctx.practitionerRef }] : undefined,
            result: obsRefs.map((reference) => ({ reference })),
            conclusion: test.overallRemarks || snap.overallInterpretation || snap.clinicalNotes || undefined,
        };
        const pdfCandidateUrl = snap.pdfUrl || (snap.reportFile && snap.reportFile.url) || null;
        if (pdfCandidateUrl) {
            const pdfB64 = readSafeLocalAttachmentBase64(pdfCandidateUrl, ctx.attachmentMap);
            diagReport.presentedForm = [{
                contentType: 'application/pdf',
                ...(pdfB64 ? { data: pdfB64 } : { url: pdfCandidateUrl }),
                title: snap.reportNumber || 'Diagnostic Report PDF',
            }];
        }
        diagRefs.push(addResourceEntry(entries, diagReport));
    }

    if (diagRefs.length === 0) {
        const testNamesText = Array.isArray(snap.testNames) && snap.testNames.length
            ? snap.testNames.join(', ')
            : (snap.fileName || 'Diagnostic Report');
        const dr = {
            resourceType: 'DiagnosticReport',
            meta: { profile: [NRCES_PROFILES.DiagnosticReport] },
            status: 'final',
            code: { text: testNamesText },
            subject: { reference: ctx.patientRef },
            encounter: ctx.encounterRef ? { reference: ctx.encounterRef } : undefined,
            conclusion: snap.notes || snap.overallInterpretation || 'Finalized report',
        };
        const candidateUrl = snap.url || (snap.reportFile && snap.reportFile.url) || null;
        if (candidateUrl) {
            const drB64 = readSafeLocalAttachmentBase64(candidateUrl, ctx.attachmentMap);
            dr.presentedForm = [{
                contentType: snap.mimeType || 'application/pdf',
                ...(drB64 ? { data: drB64 } : { url: candidateUrl }),
                title: testNamesText,
            }];
        }
        diagRefs.push(addResourceEntry(entries, dr));
    }

    return [{
        title: 'Diagnostic Report',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '721981007', display: 'Diagnostic studies report' }] },
        entry: diagRefs.map((reference) => ({ reference })),
    }];
}

function buildSectionsForDischargeSummary(entries, sourceRecord, ctx) {
    const ds = sourceRecord.dischargeSummary || sourceRecord;
    const sections = [];

    const reasonText = ds.admissionReason || ds.clinicalHistory || ds.diagnosis || 'Inpatient admission';
    const condRef = buildConditionEntry(entries, {
        text: ds.diagnosis ? `${ds.diagnosis} (${reasonText})` : reasonText,
        categoryCode: 'encounter-diagnosis',
        ...ctx,
    });
    sections.push({
        title: 'Chief complaints & Diagnosis',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '422843007', display: 'Chief complaint section' }] },
        entry: [{ reference: condRef }],
    });

    const courseSummary = [
        ds.hospitalCourse && `Hospital Course: ${ds.hospitalCourse}`,
        ds.proceduresSummary && `Procedures: ${ds.proceduresSummary}`,
        ds.keyInvestigationsSummary && `Investigations: ${ds.keyInvestigationsSummary}`,
        ds.treatmentSummary && `Treatment: ${ds.treatmentSummary}`,
        ds.vitalsSummary && `Vitals: ${ds.vitalsSummary}`,
        ds.conditionAtDischarge && `Condition at Discharge: ${ds.conditionAtDischarge}`,
    ].filter(Boolean).join('\n') || 'Discharged in stable condition';

    const courseDocRef = buildDocumentReferenceEntry(entries, {
        title: `IPD Hospital Course (${sourceRecord.ipdNumber || 'Discharge'})`,
        textSummary: courseSummary,
        contentType: 'text/plain',
        ...ctx,
    });
    sections.push({
        title: 'Hospital Course & Investigations',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '371535009', display: 'Transfer summary report' }] },
        entry: [{ reference: courseDocRef }],
    });

    const meds = extractMedicationList(sourceRecord);
    if (meds.length) {
        const medRefs = meds.map((item) => buildMedicationRequestEntry(entries, { item, ...ctx }));
        sections.push({
            title: 'Discharge Medications',
            code: { coding: [{ system: 'http://snomed.info/sct', code: '721912009', display: 'Medication summary document' }] },
            entry: medRefs.map((reference) => ({ reference })),
        });
    }

    const adviceText = [ds.dischargeAdvice, ds.followUpInstructions, ds.returnPrecautions].filter(Boolean).join(' | ') || 'Routine follow-up';
    const planRef = buildCarePlanEntry(entries, {
        title: 'Discharge Care Plan',
        description: adviceText,
        ...ctx,
    });
    sections.push({
        title: 'Care Plan & Follow-up',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '736271009', display: 'Care plan' }] },
        entry: [{ reference: planRef }],
    });

    return sections;
}

function buildSectionsForHealthDocument(entries, sourceRecord, ctx) {
    const docRef = buildDocumentReferenceEntry(entries, {
        title: sourceRecord.fileName || sourceRecord.name || sourceRecord.docType || 'Uploaded Clinical Document',
        url: sourceRecord.url || (sourceRecord.filename ? `/uploads/patient-reports/${sourceRecord.filename}` : null),
        contentType: sourceRecord.mimeType || sourceRecord.mimetype || 'application/pdf',
        textSummary: sourceRecord.extractedText || sourceRecord.notes || sourceRecord.fileName || 'Clinical Record',
        dataBase64: sourceRecord.dataBase64 || null,
        ...ctx,
    });

    return [{
        title: 'Health Document Record',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '419891008', display: 'Record artifact' }] },
        entry: [{ reference: docRef }],
    }];
}

function buildSectionsForWellness(entries, sourceRecord, ctx) {
    const vitals = sourceRecord.vitals || sourceRecord;
    let obsRefs = buildVitalObservations(entries, vitals, ctx);
    if (obsRefs.length === 0) {
        obsRefs = [
            addResourceEntry(entries, {
                resourceType: 'Observation',
                meta: { profile: [NRCES_PROFILES.Observation] },
                status: 'final',
                code: { text: 'Wellness Assessment' },
                subject: { reference: ctx.patientRef },
                valueString: 'Recorded',
            }),
        ];
    }
    return [{
        title: 'Vital Signs & Wellness',
        code: { coding: [{ system: 'http://loinc.org', code: '85353-1', display: 'Vital signs panel' }] },
        entry: obsRefs.map((reference) => ({ reference })),
    }];
}

function buildSectionsForImmunization(entries, sourceRecord, ctx) {
    const list = Array.isArray(sourceRecord.immunizations) && sourceRecord.immunizations.length
        ? sourceRecord.immunizations
        : (Array.isArray(sourceRecord.vaccines) && sourceRecord.vaccines.length ? sourceRecord.vaccines : [sourceRecord]);

    const immRefs = list.map((imm) => addResourceEntry(entries, {
        resourceType: 'Immunization',
        meta: { profile: [NRCES_PROFILES.Immunization] },
        status: 'completed',
        vaccineCode: {
            text: String(imm.vaccineName || imm.name || 'Vaccine'),
        },
        patient: { reference: ctx.patientRef },
        encounter: ctx.encounterRef ? { reference: ctx.encounterRef } : undefined,
        occurrenceDateTime: formatAbdmTimestamp(imm.occurrenceDateTime || imm.administeredAt || sourceRecord.recordDate || new Date()),
        lotNumber: imm.lotNumber || undefined,
    }));

    return [{
        title: 'Immunizations',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '41000179103', display: 'Immunization record' }] },
        entry: immRefs.map((reference) => ({ reference })),
    }];
}

function buildSectionsForInvoice(entries, sourceRecord, ctx) {
    const rawItems = Array.isArray(sourceRecord.lineItems) && sourceRecord.lineItems.length
        ? sourceRecord.lineItems
        : (Array.isArray(sourceRecord.items) && sourceRecord.items.length
            ? sourceRecord.items
            : (Array.isArray(sourceRecord.selectedFacilities) && sourceRecord.selectedFacilities.length
                ? sourceRecord.selectedFacilities
                : [{
                    name: sourceRecord.description || sourceRecord.serviceName || sourceRecord.department || 'Medical Service Invoice',
                    amount: sourceRecord.netPayable ?? sourceRecord.grandTotal ?? sourceRecord.totalAmount ?? sourceRecord.amount ?? 0,
                }]));

    const lineItem = rawItems.map((it, idx) => ({
        sequence: idx + 1,
        chargeItemCodeableConcept: {
            text: String(it.medicineName || it.facilityName || it.name || it.description || it.code || `Item ${idx + 1}`),
        },
        priceComponent: [{
            type: 'base',
            amount: {
                value: Number(it.totalAmount ?? it.price ?? it.amount ?? it.unitPrice ?? 0),
                currency: 'INR',
            },
        }],
    }));

    const gross = Number(
        sourceRecord.netPayable ??
        sourceRecord.grandTotal ??
        sourceRecord.totalAmount ??
        sourceRecord.totalCost ??
        sourceRecord.amount ??
        sourceRecord.pricing?.netAmount ??
        lineItem.reduce((sum, li) => sum + (li.priceComponent[0].amount.value || 0), 0)
    );

    const invRef = addResourceEntry(entries, {
        resourceType: 'Invoice',
        meta: { profile: [NRCES_PROFILES.Invoice] },
        status: 'issued',
        type: sourceRecord.invoiceNumber ? { text: `Invoice ${sourceRecord.invoiceNumber}` } : { text: 'Healthcare Invoice' },
        subject: { reference: ctx.patientRef },
        date: formatAbdmTimestamp(sourceRecord.paymentDate || sourceRecord.createdAt || sourceRecord.recordDate || new Date()),
        issuer: { reference: ctx.orgRef },
        lineItem,
        totalNet: { value: gross, currency: 'INR' },
        totalGross: { value: gross, currency: 'INR' },
    });

    return [{
        title: 'Billing Invoice',
        code: { text: 'Invoice Record' },
        entry: [{ reference: invRef }],
    }];
}

const COMPOSITION_TYPE_META = Object.freeze({
    OPConsultation: { profile: NRCES_PROFILES.OPConsultation, title: 'OP Consultation Record', coding: { system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation report' } },
    Prescription: { profile: NRCES_PROFILES.Prescription, title: 'Prescription Record', coding: { system: 'http://snomed.info/sct', code: '440545006', display: 'Prescription record' } },
    DiagnosticReport: { profile: NRCES_PROFILES.DiagnosticReportDoc, title: 'Diagnostic Report Record', coding: { system: 'http://snomed.info/sct', code: '721981007', display: 'Diagnostic studies report' } },
    DischargeSummary: { profile: NRCES_PROFILES.DischargeSummary, title: 'Discharge Summary', coding: { system: 'http://snomed.info/sct', code: '373942005', display: 'Discharge summary' } },
    HealthDocumentRecord: { profile: NRCES_PROFILES.HealthDocumentRecord, title: 'Health Document Record', coding: { system: 'http://snomed.info/sct', code: '419891008', display: 'Record artifact' } },
    WellnessRecord: { profile: NRCES_PROFILES.WellnessRecord, title: 'Wellness Record', coding: { system: 'http://loinc.org', code: '85353-1', display: 'Vital signs panel' } },
    ImmunizationRecord: { profile: NRCES_PROFILES.ImmunizationRecord, title: 'Immunization Record', coding: { system: 'http://snomed.info/sct', code: '41000179103', display: 'Immunization record' } },
    Invoice: { profile: NRCES_PROFILES.InvoiceRecord, title: 'Invoice Record', coding: { system: 'http://snomed.info/sct', code: '371530004', display: 'Invoice record' } },
});

/**
 * Builds an NRCeS ABDM FHIR R4 Document Bundle (`Bundle.type === 'document'`)
 * for any of the 8 official HI Types.
 */
function collectSourceAttachmentCandidates(sourceRecord) {
    if (!sourceRecord || typeof sourceRecord !== 'object') return [];
    const candidates = new Set();
    const pushCandidate = (val) => {
        if (typeof val === 'string' && val.trim()) {
            candidates.add(val.trim());
        }
    };

    pushCandidate(sourceRecord.url);
    pushCandidate(sourceRecord.storageKey);
    pushCandidate(sourceRecord.pdfUrl);
    pushCandidate(sourceRecord.prescription);
    if (sourceRecord.reportFile && typeof sourceRecord.reportFile === 'object') {
        pushCandidate(sourceRecord.reportFile.url);
        pushCandidate(sourceRecord.reportFile.storageKey);
        pushCandidate(sourceRecord.reportFile.fileId);
    }
    if (Array.isArray(sourceRecord.prescriptions)) {
        for (const item of sourceRecord.prescriptions) {
            if (item && typeof item === 'object') {
                pushCandidate(item.url);
                pushCandidate(item.storageKey);
            }
        }
    }
    if (Array.isArray(sourceRecord.documents)) {
        for (const doc of sourceRecord.documents) {
            if (doc && typeof doc === 'object') {
                pushCandidate(doc.url);
                pushCandidate(doc.storageKey);
            }
        }
    }
    return Array.from(candidates);
}

async function resolveBundleAttachmentMap(sourceRecord, options = {}) {
    const attachmentMap = {};
    const candidates = collectSourceAttachmentCandidates(sourceRecord);
    if (!candidates.length) return attachmentMap;

    const eosEnabled = objectStorage.isObjectStorageEnabled() || options.allowStorageLookup === true;
    if (!eosEnabled) return attachmentMap;

    for (const candidate of candidates) {
        const eosKey = objectStorage.extractStorageKey(candidate);
        if (!eosKey) continue;
        if (attachmentMap[eosKey]) {
            attachmentMap[candidate] = attachmentMap[eosKey];
            continue;
        }
        try {
            const buf = await objectStorage.getFileBuffer(eosKey);
            if (buf && buf.length > 0 && buf.length <= MAX_LOCAL_ATTACHMENT_BYTES) {
                const b64 = buf.toString('base64');
                attachmentMap[eosKey] = b64;
                attachmentMap[candidate] = b64;
                attachmentMap[objectStorage.buildAuthenticatedFileUrl(eosKey)] = b64;
            }
        } catch (_) {
            // Non-fatal fallback: keep attachment URL if private object could not be fetched
        }
    }
    return attachmentMap;
}

function buildFhirBundle({
    hiType,
    hospital = {},
    patient = {},
    practitioner = {},
    sourceRecord = {},
    careContext = {},
    attachmentMap = null,
} = {}) {
    if (!HI_TYPES.includes(hiType)) {
        throw new FhirValidationError(`Unsupported HI Type for FHIR bundle: '${hiType}'`);
    }

    const bundleId = uuidv4();
    const compId = uuidv4();
    const compFullUrl = `urn:uuid:${compId}`;
    const nowIso = formatAbdmTimestamp(new Date());

    // Index 0 reserved for Composition per FHIR Document Bundle rule
    const entries = [{ fullUrl: compFullUrl, resource: null }];

    const patientRef = addResourceEntry(entries, buildPatientResource(patient));
    const orgRef = addResourceEntry(entries, buildOrganizationResource(hospital));
    const practitionerRef = addResourceEntry(entries, buildPractitionerResource(practitioner, sourceRecord));
    const encounterRef = addResourceEntry(entries, buildEncounterResource({
        isIpd: hiType === 'DischargeSummary',
        patientRef,
        orgRef,
        sourceRecord,
        careContext,
    }));

    const ctx = { patientRef, orgRef, practitionerRef, encounterRef, attachmentMap };

    let sections = [];
    switch (hiType) {
        case 'OPConsultation':
            sections = buildSectionsForOpConsultation(entries, sourceRecord, ctx);
            break;
        case 'Prescription':
            sections = buildSectionsForPrescription(entries, sourceRecord, ctx);
            break;
        case 'DiagnosticReport':
            sections = buildSectionsForDiagnosticReport(entries, sourceRecord, ctx);
            break;
        case 'DischargeSummary':
            sections = buildSectionsForDischargeSummary(entries, sourceRecord, ctx);
            break;
        case 'HealthDocumentRecord':
            sections = buildSectionsForHealthDocument(entries, sourceRecord, ctx);
            break;
        case 'WellnessRecord':
            sections = buildSectionsForWellness(entries, sourceRecord, ctx);
            break;
        case 'ImmunizationRecord':
            sections = buildSectionsForImmunization(entries, sourceRecord, ctx);
            break;
        case 'Invoice':
            sections = buildSectionsForInvoice(entries, sourceRecord, ctx);
            break;
        default:
            break;
    }

    const typeMeta = COMPOSITION_TYPE_META[hiType];
    const composition = {
        resourceType: 'Composition',
        id: compId,
        meta: { profile: [typeMeta.profile] },
        text: buildNarrative(HI_TYPE_TO_FHIR_DOC_NAME[hiType] || hiType, careContext.display || typeMeta.title),
        identifier: {
            system: 'https://medical365.in/fhir/composition',
            value: String(careContext.referenceNumber || compId),
        },
        status: 'final',
        type: {
            coding: [typeMeta.coding],
            text: HI_TYPE_TO_FHIR_DOC_NAME[hiType] || typeMeta.title,
        },
        subject: { reference: patientRef },
        encounter: { reference: encounterRef },
        date: formatAbdmTimestamp(careContext.recordDate || sourceRecord.createdAt || new Date()),
        author: [{ reference: practitionerRef }],
        title: typeMeta.title,
        custodian: { reference: orgRef },
        section: sections,
    };

    entries[0].resource = composition;

    return {
        resourceType: 'Bundle',
        id: bundleId,
        meta: {
            versionId: '1',
            lastUpdated: nowIso,
            profile: [NRCES_PROFILES.DocumentBundle],
        },
        identifier: {
            system: 'https://medical365.in/fhir/bundle',
            value: bundleId,
        },
        type: 'document',
        timestamp: nowIso,
        entry: entries,
    };
}

/**
 * Structurally validates an NRCeS FHIR R4 Document Bundle and throws FhirValidationError on any violation.
 */
function validateFhirBundle(bundle, hiType = null) {
    const errors = [];

    if (!bundle || typeof bundle !== 'object') {
        throw new FhirValidationError('Bundle must be a non-null object', ['Bundle is null/non-object']);
    }
    if (bundle.resourceType !== 'Bundle') errors.push("Bundle.resourceType must be 'Bundle'");
    if (bundle.type !== 'document') errors.push("Bundle.type must be 'document'");
    if (!bundle.meta || !Array.isArray(bundle.meta.profile) || bundle.meta.profile.length === 0) {
        errors.push('Bundle.meta.profile must be a non-empty array');
    }
    if (!bundle.identifier || !bundle.identifier.value) {
        errors.push('Bundle.identifier.value is required');
    }
    if (!bundle.timestamp || Number.isNaN(new Date(bundle.timestamp).getTime())) {
        errors.push('Bundle.timestamp must be a valid ISO-8601 datetime');
    }
    if (!Array.isArray(bundle.entry) || bundle.entry.length === 0) {
        errors.push('Bundle.entry must be a non-empty array');
    } else {
        const comp = bundle.entry[0] && bundle.entry[0].resource;
        if (!comp || comp.resourceType !== 'Composition') {
            errors.push("Bundle.entry[0].resource.resourceType must be 'Composition'");
        }

        const fullUrlSet = new Set();
        let hasPatient = false;
        let hasOrganization = false;

        for (let i = 0; i < bundle.entry.length; i += 1) {
            const e = bundle.entry[i];
            if (!e || !e.fullUrl || typeof e.fullUrl !== 'string') {
                errors.push(`entry[${i}].fullUrl is required`);
            } else if (fullUrlSet.has(e.fullUrl)) {
                errors.push(`Duplicate fullUrl detected: '${e.fullUrl}'`);
            } else {
                fullUrlSet.add(e.fullUrl);
            }

            if (!e || !e.resource || !e.resource.resourceType) {
                errors.push(`entry[${i}].resource.resourceType is required`);
            } else {
                if (e.resource.resourceType === 'Patient') hasPatient = true;
                if (e.resource.resourceType === 'Organization') hasOrganization = true;
            }
        }

        if (!hasPatient) errors.push('Bundle must contain a Patient resource');
        if (!hasOrganization) errors.push('Bundle must contain an Organization resource');

        if (comp && comp.resourceType === 'Composition') {
            if (comp.status !== 'final') {
                errors.push("Composition.status must be 'final'");
            }
            if (!Array.isArray(comp.section) || comp.section.length === 0) {
                errors.push('Composition.section must be a non-empty array');
            }
            if (hiType && COMPOSITION_TYPE_META[hiType]) {
                const expectedDocName = HI_TYPE_TO_FHIR_DOC_NAME[hiType];
                if (comp.type && comp.type.text && comp.type.text !== expectedDocName && comp.title !== COMPOSITION_TYPE_META[hiType].title) {
                    errors.push(`Composition does not match hiType '${hiType}'`);
                }
            }

            const checkRef = (refObj, label) => {
                if (!refObj || !refObj.reference) {
                    errors.push(`${label} reference is missing`);
                    return;
                }
                if (!fullUrlSet.has(refObj.reference)) {
                    errors.push(`Dangling reference at ${label}: '${refObj.reference}' not found in Bundle.entry`);
                }
            };

            checkRef(comp.subject, 'Composition.subject');
            if (comp.encounter) checkRef(comp.encounter, 'Composition.encounter');
            if (comp.custodian) checkRef(comp.custodian, 'Composition.custodian');

            if (!Array.isArray(comp.author) || comp.author.length === 0) {
                errors.push('Composition.author must be a non-empty array');
            } else {
                comp.author.forEach((a, idx) => checkRef(a, `Composition.author[${idx}]`));
            }

            if (Array.isArray(comp.section)) {
                comp.section.forEach((sec, sIdx) => {
                    if (Array.isArray(sec.entry)) {
                        sec.entry.forEach((ref, eIdx) => checkRef(ref, `Composition.section[${sIdx}].entry[${eIdx}]`));
                    }
                });
            }
        }
    }

    if (errors.length > 0) {
        throw new FhirValidationError(`FHIR Bundle validation failed: ${errors.join('; ')}`, errors);
    }

    return true;
}

async function buildFhirBundleWithAttachments(params = {}) {
    const attachmentMap = params.attachmentMap || await resolveBundleAttachmentMap(params.sourceRecord, {
        allowStorageLookup: params.allowStorageLookup
    });
    return buildFhirBundle({ ...params, attachmentMap });
}

module.exports = {
    FhirValidationError,
    NRCES_PROFILES,
    readSafeLocalAttachmentBase64,
    resolveBundleAttachmentMap,
    buildFhirBundle,
    buildFhirBundleWithAttachments,
    validateFhirBundle,
};
