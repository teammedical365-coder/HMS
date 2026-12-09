/**
 * m3FhirViewer.js — ABDM HIE-CM v3 (Phase M3-G) clinical FHIR R4 Bundle parser,
 * secret/staging field sanitizer, consent/retention access evaluator, and HIU metrics helpers.
 *
 * Security invariants:
 * - Strictly mirrors backend `m3.validation.js` (`COLLECTION_RESOURCE_TO_HI_TYPE`, `ALLOWED_FHIR_BUNDLE_TYPES`).
 * - Never fabricates missing clinical fields, patient names, or completion states.
 * - Never preserves backend encrypted bundles, checksums, private keys, or completion locks in UI state.
 * - Never executes or renders untrusted HTML markup from FHIR narrative divs (plain-text extraction only).
 */

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const ALLOWED_FHIR_BUNDLE_TYPES = new Set(['document', 'collection', 'searchset']);

/**
 * Exact client-side mirror of `COLLECTION_RESOURCE_TO_HI_TYPE` in server/src/modules/abdm/m3/m3.validation.js.
 * Used for Composition-less collection/searchset bundles so only consent-mapped resources render.
 */
export const VERIFIED_COLLECTION_RESOURCE_TO_HI_TYPE = Object.freeze({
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

export const SUPPORTED_DOCUMENT_CLINICAL_RESOURCES = new Set([
    'Composition',
    'Patient',
    'Encounter',
    'Practitioner',
    'Organization',
    'DiagnosticReport',
    'ImagingStudy',
    'Observation',
    'MedicationRequest',
    'MedicationDispense',
    'MedicationStatement',
    'Medication',
    'Procedure',
    'Condition',
    'AllergyIntolerance',
    'Immunization',
    'DocumentReference',
    'Binary',
    'Invoice',
    'ChargeItem',
]);

export const FORBIDDEN_UI_FIELDS = new Set([
    'encryptedFhirBundle',
    'hasEncryptedBundle',
    'checksumMd5',
    'rawArtefactEncrypted',
    'hasEncryptedRawArtefact',
    'artefactSignature',
    'completionLockId',
    'ephemeralPrivateKeyEncrypted',
    'receiverNonceEncrypted',
    'encryptedPayloadVault',
    'internalDebugMeta',
    'rawResponse',
    'internalSecret',
]);

export function maskAbhaDisplay(raw) {
    const s = String(raw || '').trim();
    if (!s || !s.includes('@')) return s;
    if (s.includes('*')) return s;
    const [local, domain] = s.split('@');
    if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
    return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

export function stripForbiddenUiFields(input, activeAncestors = new WeakSet()) {
    if (input === null || input === undefined || typeof input !== 'object') {
        return input;
    }
    if (input instanceof Date) {
        return new Date(input.getTime());
    }
    if (activeAncestors.has(input)) {
        return undefined;
    }
    activeAncestors.add(input);
    try {
        if (Array.isArray(input)) {
            return input.map((item) => stripForbiddenUiFields(item, activeAncestors));
        }
        const clean = {};
        for (const [k, v] of Object.entries(input)) {
            if (k === '__proto__' || FORBIDDEN_UI_FIELDS.has(k)) continue;
            const sanitizedVal = stripForbiddenUiFields(v, activeAncestors);
            if (sanitizedVal !== undefined) {
                clean[k] = sanitizedVal;
            }
        }
        return clean;
    } finally {
        activeAncestors.delete(input);
    }
}

export function sanitizeConsentForUi(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const clean = stripForbiddenUiFields(doc);
    const masked = clean.patientAbhaAddressMasked || maskAbhaDisplay(clean.patientAbhaAddress);
    if (masked) {
        clean.patientAbhaAddress = masked;
        clean.patientAbhaAddressMasked = masked;
    }
    return clean;
}

export function sanitizeArtefactForUi(art) {
    if (!art || typeof art !== 'object') return null;
    const clean = stripForbiddenUiFields(art);
    if (clean.patientAbhaAddress) {
        clean.patientAbhaAddress = maskAbhaDisplay(clean.patientAbhaAddress);
    }
    return clean;
}

export function sanitizeHiRequestForUi(reqDoc) {
    if (!reqDoc || typeof reqDoc !== 'object') return null;
    return stripForbiddenUiFields(reqDoc);
}

export function sanitizeRecordSummaryForUi(rec, { artefactByConsentId = null, now = new Date() } = {}) {
    if (!rec || typeof rec !== 'object') return null;
    const clean = stripForbiddenUiFields(rec);
    const checkNow = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const eraseMs = clean.dataEraseAt ? new Date(clean.dataEraseAt).getTime() : NaN;
    const retentionExpired = Boolean(clean.purgedAt) || Number.isNaN(eraseMs) || eraseMs <= checkNow;

    let linkedConsentActive = clean.consentValid !== false;
    if (artefactByConsentId && clean.consentId && artefactByConsentId instanceof Map) {
        const art = artefactByConsentId.get(String(clean.consentId));
        if (art) {
            const artEraseMs = art?.permission?.dataEraseAt ? new Date(art.permission.dataEraseAt).getTime() : NaN;
            if (art.status !== 'GRANTED' || art.revokedAt || (!Number.isNaN(artEraseMs) && artEraseMs <= checkNow)) {
                linkedConsentActive = false;
            }
        }
    }

    const expired = Boolean(clean.expired) || retentionExpired;
    const accessible = Boolean(clean.accessible !== false && !expired && linkedConsentActive && !clean.redacted && !clean.purgedAt);

    clean.expired = expired;
    clean.consentValid = linkedConsentActive;
    clean.accessible = accessible;
    if (!accessible) {
        delete clean.summary;
        delete clean.fhirBundleId;
        clean.redacted = true;
    }
    return clean;
}

export function sanitizeRecordDetailForUi(detailPayload, { artefactByConsentId = null, now = new Date() } = {}) {
    if (!detailPayload || typeof detailPayload !== 'object') return null;
    const sanitizedRecord = detailPayload.record
        ? sanitizeRecordSummaryForUi(detailPayload.record, { artefactByConsentId, now })
        : null;
    const recordAccessible = Boolean(
        sanitizedRecord &&
        sanitizedRecord.accessible &&
        !sanitizedRecord.expired &&
        sanitizedRecord.consentValid !== false &&
        !sanitizedRecord.purgedAt &&
        !sanitizedRecord.redacted
    );
    const sanitizedBundle = (recordAccessible && detailPayload.fhirBundle && typeof detailPayload.fhirBundle === 'object')
        ? stripForbiddenUiFields(detailPayload.fhirBundle)
        : null;
    return {
        record: sanitizedRecord,
        accessType: String(detailPayload.accessType || 'VIEW').toUpperCase(),
        fhirBundle: sanitizedBundle,
    };
}

/**
 * Determine whether an open clinical FHIR viewer modal must immediately wipe its decrypted content
 * after consent revocation, retention expiry, purge, or record disappearance from the refreshed list.
 */
export function evaluateOpenViewerAutoClear({
    viewerOpen = false,
    viewerDetail = null,
    records = [],
    artefactByConsentId = null,
    hasSyncedRecords = false,
    now = new Date(),
} = {}) {
    if (!viewerOpen || !viewerDetail?.record) {
        return { shouldClear: false, reason: '' };
    }
    const checkNow = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const openRec = viewerDetail.record;
    const openRecId = String(openRec._id || openRec.id || '');

    const recheckedOpen = sanitizeRecordSummaryForUi(openRec, { artefactByConsentId, now: new Date(checkNow) });
    if (!recheckedOpen || !recheckedOpen.accessible || recheckedOpen.expired || recheckedOpen.consentValid === false || recheckedOpen.purgedAt || recheckedOpen.redacted) {
        return {
            shouldClear: true,
            reason: 'Governing consent was revoked/expired or retention period expired. Decrypted view cleared.',
        };
    }

    const freshRec = Array.isArray(records) && openRecId
        ? records.find((r) => String(r?._id || r?.id || '') === openRecId)
        : null;

    if (freshRec) {
        if (!freshRec.accessible || freshRec.expired || freshRec.consentValid === false || freshRec.purgedAt || freshRec.redacted) {
            return {
                shouldClear: true,
                reason: 'Governing consent was revoked/expired or retention period expired. Decrypted view cleared.',
            };
        }
        return { shouldClear: false, reason: '' };
    }

    if (hasSyncedRecords) {
        return {
            shouldClear: true,
            reason: 'Open record is no longer present in the latest refreshed authorized records list. Decrypted view cleared.',
        };
    }

    return { shouldClear: false, reason: '' };
}

export function validateCorrelationUuid(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { valid: true, value: null, error: '' };
    }
    const clean = String(raw).trim();
    if (!UUID_REGEX.test(clean)) {
        return {
            valid: false,
            value: clean,
            error: 'Correlation ID must be a valid RFC 4122 UUID (or leave blank for server UUID)',
        };
    }
    return { valid: true, value: clean.toLowerCase(), error: '' };
}

/**
 * Determine whether the completion/receipt trigger can be offered for an HI request,
 * strictly enforcing backend state-machine and privilege boundaries.
 */
export function canTriggerCompletionOrRetry(hiReq, { canInitiate = false, fideliusReady = false } = {}) {
    if (!hiReq || typeof hiReq !== 'object') {
        return { allowed: false, mode: 'NONE', reason: 'Health information request is unavailable' };
    }
    if (!canInitiate) {
        return { allowed: false, mode: 'NONE', reason: 'Initiating receipt completion requires authorized HIU permission' };
    }
    if (!fideliusReady) {
        return { allowed: false, mode: 'NONE', reason: 'M3-E Fidelius cryptography is blocked or unconfigured' };
    }
    if (!hiReq.transactionId) {
        return { allowed: false, mode: 'NONE', reason: 'Transaction ID pending Gateway hiu/on-request acknowledgement' };
    }
    if (hiReq.receiptSentAt || hiReq.receiptStatus === 'SENT') {
        return { allowed: false, mode: 'NONE', reason: 'Receipt notification already dispatched to ABDM Gateway' };
    }
    if (hiReq.status === 'EXPIRED') {
        return { allowed: false, mode: 'NONE', reason: 'Transaction has expired and cannot be completed' };
    }
    if (hiReq.status === 'FAILED' && hiReq.receiptStatus === 'PERMANENT_FAILED') {
        return { allowed: false, mode: 'NONE', reason: 'Permanent Gateway rejection; retries are blocked by policy' };
    }
    if (hiReq.status === 'STAGED_UNVERIFIED') {
        return { allowed: false, mode: 'NONE', reason: 'Unverified staged payloads cannot be completed until decrypted' };
    }
    if (!['RECEIVED', 'PARTIAL_RECEIVED'].includes(hiReq.status)) {
        return { allowed: false, mode: 'NONE', reason: `Awaiting complete push pages (status: ${hiReq.status})` };
    }
    const receiptStatus = hiReq.receiptStatus || 'NOT_SENT';
    if (!['NOT_SENT', 'PENDING_RETRY'].includes(receiptStatus)) {
        return { allowed: false, mode: 'NONE', reason: `Receipt status '${receiptStatus}' does not permit retry` };
    }
    return {
        allowed: true,
        mode: receiptStatus === 'PENDING_RETRY' ? 'RETRY' : 'COMPLETE',
        reason: '',
    };
}

export function canDownloadRecord(record, artefact, { canDecrypt = false, fideliusReady = false } = {}) {
    if (!canDecrypt) {
        return { allowed: false, reason: 'FHIR clinical access requires a clinical role or explicit clinical permission' };
    }
    if (!fideliusReady) {
        return { allowed: false, reason: 'M3-E decryption runtime is unavailable' };
    }
    if (!record || !record.accessible || record.expired || record.consentValid === false || record.purgedAt) {
        return { allowed: false, reason: 'Record is inaccessible due to revoked/expired consent or retention purge' };
    }
    if (artefact) {
        const mode = String(artefact?.permission?.accessMode || '').toUpperCase();
        if (artefact.status !== 'GRANTED' || artefact.revokedAt) {
            return { allowed: false, reason: `Governing consent artefact is ${artefact.revokedAt ? 'REVOKED' : artefact.status}` };
        }
        if (mode === 'VIEW') {
            return { allowed: false, reason: 'Consent accessMode is VIEW-only; offline download is prohibited' };
        }
    }
    return { allowed: true, reason: '' };
}

export function computeHiuOverviewMetrics({
    consents = [],
    artefacts = [],
    hiRequests = [],
    records = [],
    now = new Date(),
} = {}) {
    const checkNow = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const artefactsByReqId = new Map();
    for (const art of artefacts) {
        const reqKey = art?.consentRequestId || '';
        if (reqKey) {
            const arr = artefactsByReqId.get(reqKey) || [];
            arr.push(art);
            artefactsByReqId.set(reqKey, arr);
        }
    }

    let activeConsents = 0;
    let pendingConsents = 0;
    let revokedOrExpiredConsents = 0;

    for (const c of consents) {
        const st = String(c?.status || '').toUpperCase();
        const linkedArts = c?.consentRequestId ? (artefactsByReqId.get(c.consentRequestId) || []) : [];
        const eraseAtMs = c?.permission?.dataEraseAt ? new Date(c.permission.dataEraseAt).getTime() : NaN;
        const retentionExpired = !Number.isNaN(eraseAtMs) && eraseAtMs <= checkNow;
        const hasRevokedArt = linkedArts.some((a) => a.status === 'REVOKED' || a.revokedAt);
        const hasActiveArt = linkedArts.some((a) => {
            const ae = a?.permission?.dataEraseAt ? new Date(a.permission.dataEraseAt).getTime() : NaN;
            return a.status === 'GRANTED' && !a.revokedAt && (Number.isNaN(ae) || ae > checkNow);
        });

        if (st === 'REVOKED' || st === 'EXPIRED' || st === 'DENIED' || st === 'FAILED' || hasRevokedArt) {
            revokedOrExpiredConsents += 1;
        } else if (st === 'GRANTED') {
            if (linkedArts.length > 0 ? hasActiveArt : !retentionExpired) {
                activeConsents += 1;
            } else {
                revokedOrExpiredConsents += 1;
            }
        } else if (st === 'INITIATED' || st === 'REQUESTED') {
            pendingConsents += 1;
        }
    }

    const failedOrIncompleteTransfers = hiRequests.filter((r) => {
        const st = String(r?.status || '').toUpperCase();
        const rs = String(r?.receiptStatus || 'NOT_SENT').toUpperCase();
        return ['FAILED', 'EXPIRED', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED'].includes(st) ||
            rs === 'PENDING_RETRY' ||
            rs === 'PERMANENT_FAILED';
    }).length;

    const retryableReceipts = hiRequests.filter((r) => {
        const st = String(r?.status || '').toUpperCase();
        const rs = String(r?.receiptStatus || 'NOT_SENT').toUpperCase();
        return ['RECEIVED', 'PARTIAL_RECEIVED'].includes(st) && !r?.receiptSentAt && rs === 'PENDING_RETRY';
    }).length;

    const accessibleRecords = records.filter((r) => Boolean(r?.accessible)).length;
    const redactedRecords = records.length - accessibleRecords;

    return {
        totalConsents: consents.length,
        activeConsents,
        pendingConsents,
        revokedOrExpiredConsents,
        healthInfoRequests: hiRequests.length,
        receivedRecords: records.length,
        accessibleRecords,
        redactedRecords,
        failedOrIncompleteTransfers,
        retryableReceipts,
    };
}

/**
 * Extract plain readable text from FHIR Narrative `text.div` safely without HTML execution.
 */
export function stripHtmlToText(rawHtml) {
    if (!rawHtml || typeof rawHtml !== 'string') return '';
    return rawHtml
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<\/?(?:br|p|div|li|tr|h[1-6])[^>]*>/gi, '\n')
        .replace(/<td[^>]*>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function formatCodeable(cc) {
    if (!cc || typeof cc !== 'object') return '';
    if (cc.text) return String(cc.text).trim();
    if (Array.isArray(cc.coding)) {
        const c = cc.coding.find((item) => item && (item.display || item.code));
        if (c) return String(c.display || c.code).trim();
    }
    return '';
}

function formatHumanName(nameArrOrObj) {
    const n = Array.isArray(nameArrOrObj) ? nameArrOrObj[0] : nameArrOrObj;
    if (!n || typeof n !== 'object') return '';
    if (n.text) return String(n.text).trim();
    const parts = [
        ...(Array.isArray(n.prefix) ? n.prefix : []),
        ...(Array.isArray(n.given) ? n.given : []),
        n.family || '',
    ].filter(Boolean);
    return parts.join(' ').trim();
}

function formatQuantityValue(resource) {
    if (!resource || typeof resource !== 'object') return '';
    if (resource.valueQuantity) {
        const v = resource.valueQuantity.value !== undefined ? resource.valueQuantity.value : '';
        const u = resource.valueQuantity.unit || resource.valueQuantity.code || '';
        return `${v}${u ? ` ${u}` : ''}`.trim();
    }
    if (resource.valueString !== undefined) return String(resource.valueString);
    if (resource.valueCodeableConcept) return formatCodeable(resource.valueCodeableConcept);
    if (resource.valueBoolean !== undefined) return resource.valueBoolean ? 'Yes' : 'No';
    if (resource.valueInteger !== undefined) return String(resource.valueInteger);
    if (resource.valueDateTime) return String(resource.valueDateTime);
    return '';
}

function resolveReference(refStr, refIndex) {
    if (!refStr || typeof refStr !== 'string') return null;
    const clean = refStr.trim();
    if (refIndex.has(clean)) return refIndex.get(clean);
    const tail = clean.split('/').slice(-2).join('/');
    if (refIndex.has(tail)) return refIndex.get(tail);
    return null;
}

/**
 * Parse and validate an authorized FHIR R4 Bundle for structured clinical rendering.
 * Never invents missing fields and enforces Composition-less collection resource allow-listing.
 */
export function parseFhirBundleForViewer(bundle, { hiType = '', consentedHiTypes = null } = {}) {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        return {
            valid: false,
            error: 'Invalid decrypted payload: expected FHIR R4 JSON object',
            unsupportedEntries: [],
        };
    }
    if (bundle.resourceType !== 'Bundle') {
        return {
            valid: false,
            error: `Unsupported FHIR root resource '${bundle.resourceType || 'missing'}' (expected Bundle)`,
            unsupportedEntries: [],
        };
    }
    const bundleType = String(bundle.type || '').trim().toLowerCase();
    if (!ALLOWED_FHIR_BUNDLE_TYPES.has(bundleType)) {
        return {
            valid: false,
            error: `Unsupported FHIR Bundle.type '${bundleType || 'missing'}'`,
            unsupportedEntries: [],
        };
    }
    if (!Array.isArray(bundle.entry) || bundle.entry.length === 0) {
        return {
            valid: false,
            error: 'FHIR Bundle contains zero clinical entries',
            unsupportedEntries: [],
        };
    }

    const entries = bundle.entry.filter((e) => e && typeof e === 'object' && e.resource && typeof e.resource === 'object' && e.resource.resourceType);
    const refIndex = new Map();
    for (const item of entries) {
        const res = item.resource;
        if (item.fullUrl) refIndex.set(String(item.fullUrl), res);
        if (res.id) refIndex.set(`${res.resourceType}/${res.id}`, res);
    }

    const composition = entries[0]?.resource?.resourceType === 'Composition'
        ? entries[0].resource
        : (entries.find((e) => e.resource.resourceType === 'Composition')?.resource || null);

    const hasComposition = Boolean(composition);
    if (bundleType === 'document' && entries[0]?.resource?.resourceType !== 'Composition') {
        return {
            valid: false,
            error: 'FHIR document Bundle must start with a Composition resource',
            unsupportedEntries: [],
        };
    }

    const consentedSet = Array.isArray(consentedHiTypes) && consentedHiTypes.length > 0
        ? new Set(consentedHiTypes)
        : null;

    const patientRes = entries.find((e) => e.resource.resourceType === 'Patient')?.resource || null;
    const encounterRes = entries.find((e) => e.resource.resourceType === 'Encounter')?.resource || null;
    const practitionerResList = entries.filter((e) => e.resource.resourceType === 'Practitioner').map((e) => e.resource);
    const organizationRes = entries.find((e) => e.resource.resourceType === 'Organization')?.resource || null;

    const context = {
        bundleId: bundle.id || null,
        bundleType,
        timestamp: bundle.timestamp || bundle.meta?.lastUpdated || null,
        hiType: hiType || null,
        patient: patientRes ? {
            id: patientRes.id || null,
            name: formatHumanName(patientRes.name) || null,
            gender: patientRes.gender || null,
            birthDate: patientRes.birthDate || null,
            identifiers: Array.isArray(patientRes.identifier)
                ? patientRes.identifier.map((id) => ({
                    system: id?.system || '',
                    value: maskAbhaDisplay(id?.value || ''),
                })).filter((x) => x.value)
                : [],
        } : (composition?.subject?.display ? {
            id: null,
            name: composition.subject.display,
            gender: null,
            birthDate: null,
            identifiers: [],
        } : null),
        encounter: encounterRes ? {
            id: encounterRes.id || null,
            status: encounterRes.status || null,
            classText: encounterRes.class?.display || encounterRes.class?.code || null,
            typeText: Array.isArray(encounterRes.type) ? encounterRes.type.map(formatCodeable).filter(Boolean).join(', ') : null,
            periodStart: encounterRes.period?.start || null,
            periodEnd: encounterRes.period?.end || null,
            reasonText: Array.isArray(encounterRes.reasonCode) ? encounterRes.reasonCode.map(formatCodeable).filter(Boolean).join(', ') : null,
            dischargeDisposition: formatCodeable(encounterRes.hospitalization?.dischargeDisposition) || null,
        } : null,
        organization: organizationRes ? {
            name: organizationRes.name || null,
        } : null,
        practitioners: practitionerResList.map((p) => formatHumanName(p.name)).filter(Boolean),
    };

    const compositionView = composition ? {
        id: composition.id || null,
        title: composition.title || formatCodeable(composition.type) || hiType || 'Clinical Document',
        status: composition.status || null,
        typeText: formatCodeable(composition.type) || null,
        date: composition.date || null,
        authors: Array.isArray(composition.author)
            ? composition.author.map((a) => a?.display || formatHumanName(resolveReference(a?.reference, refIndex)?.name)).filter(Boolean)
            : [],
        narrativeText: stripHtmlToText(composition.text?.div),
        sections: Array.isArray(composition.section)
            ? composition.section.map((sec, idx) => {
                const sectionRefs = Array.isArray(sec.entry) ? sec.entry : [];
                const resolvedResources = sectionRefs
                    .map((refObj) => resolveReference(refObj?.reference, refIndex))
                    .filter(Boolean);
                return {
                    index: idx,
                    title: sec.title || formatCodeable(sec.code) || `Section ${idx + 1}`,
                    codeText: formatCodeable(sec.code) || null,
                    narrativeText: stripHtmlToText(sec.text?.div),
                    emptyReason: formatCodeable(sec.emptyReason) || null,
                    linkedItems: resolvedResources.map((r) => ({
                        resourceType: r.resourceType,
                        id: r.id || null,
                        label: r.title || formatCodeable(r.code) || formatCodeable(r.vaccineCode) || formatCodeable(r.medicationCodeableConcept) || r.description || r.resourceType,
                        value: formatQuantityValue(r),
                        status: r.status || formatCodeable(r.clinicalStatus) || null,
                    })),
                };
            })
            : [],
    } : null;

    const diagnosticReports = [];
    const imagingStudies = [];
    const observations = [];
    const medications = [];
    const procedures = [];
    const conditions = [];
    const allergies = [];
    const immunizations = [];
    const documents = [];
    const invoices = [];
    const unsupportedEntries = [];

    for (let i = 0; i < entries.length; i += 1) {
        const res = entries[i].resource;
        const rt = String(res.resourceType).trim();

        // Enforce Composition-less collection/searchset allow-list
        if (!hasComposition && (bundleType === 'collection' || bundleType === 'searchset')) {
            if (!['Patient', 'Practitioner', 'Organization'].includes(rt)) {
                const mappedHiType = VERIFIED_COLLECTION_RESOURCE_TO_HI_TYPE[rt];
                if (!mappedHiType) {
                    unsupportedEntries.push({
                        index: i,
                        resourceType: rt,
                        id: res.id || null,
                        reasonCode: 'UNMAPPED_COLLECTION_RESOURCE',
                        message: `Resource type '${rt}' does not have a verified ABDM HI-type mapping in a Composition-less ${bundleType} bundle.`,
                    });
                    continue;
                }
                if (consentedSet && !consentedSet.has(mappedHiType)) {
                    unsupportedEntries.push({
                        index: i,
                        resourceType: rt,
                        id: res.id || null,
                        reasonCode: 'UNCONSENTED_HI_TYPE',
                        message: `Resource type '${rt}' requires '${mappedHiType}', which is outside the governing consent hiTypes.`,
                    });
                    continue;
                }
            } else {
                continue;
            }
        }

        if (!SUPPORTED_DOCUMENT_CLINICAL_RESOURCES.has(rt)) {
            unsupportedEntries.push({
                index: i,
                resourceType: rt,
                id: res.id || null,
                reasonCode: 'UNSUPPORTED_RESOURCE_TYPE',
                message: `FHIR resource type '${rt}' is not supported by the verified Medical365 clinical viewer.`,
            });
            continue;
        }

        if (rt === 'Composition' || rt === 'Patient' || rt === 'Encounter' || rt === 'Practitioner' || rt === 'Organization' || rt === 'Medication') {
            continue;
        }

        if (rt === 'DiagnosticReport') {
            const linkedObs = Array.isArray(res.result)
                ? res.result.map((r) => resolveReference(r?.reference, refIndex)).filter(Boolean)
                : [];
            diagnosticReports.push({
                id: res.id || null,
                title: formatCodeable(res.code) || 'Diagnostic Report',
                category: Array.isArray(res.category) ? res.category.map(formatCodeable).filter(Boolean).join(', ') : null,
                status: res.status || null,
                date: res.effectiveDateTime || res.issued || null,
                conclusion: res.conclusion || null,
                narrativeText: stripHtmlToText(res.text?.div),
                observations: linkedObs.map((o) => ({
                    code: formatCodeable(o.code) || 'Observation',
                    value: formatQuantityValue(o) || null,
                    status: o.status || null,
                    interpretation: Array.isArray(o.interpretation) ? o.interpretation.map(formatCodeable).filter(Boolean).join(', ') : null,
                })),
            });
        } else if (rt === 'ImagingStudy') {
            imagingStudies.push({
                id: res.id || null,
                status: res.status || null,
                started: res.started || null,
                description: res.description || 'Imaging Study',
                modality: Array.isArray(res.modality) ? res.modality.map((m) => m.display || m.code).filter(Boolean).join(', ') : null,
                numberOfSeries: res.numberOfSeries ?? null,
                numberOfInstances: res.numberOfInstances ?? null,
            });
        } else if (rt === 'Observation') {
            observations.push({
                id: res.id || null,
                code: formatCodeable(res.code) || 'Observation',
                value: formatQuantityValue(res) || null,
                status: res.status || null,
                effectiveDateTime: res.effectiveDateTime || null,
                interpretation: Array.isArray(res.interpretation) ? res.interpretation.map(formatCodeable).filter(Boolean).join(', ') : null,
                referenceRange: Array.isArray(res.referenceRange) && res.referenceRange[0]
                    ? (res.referenceRange[0].text || `${res.referenceRange[0].low?.value ?? ''} - ${res.referenceRange[0].high?.value ?? ''}`.trim())
                    : null,
            });
        } else if (rt === 'MedicationRequest' || rt === 'MedicationDispense' || rt === 'MedicationStatement') {
            const medRefObj = res.medicationReference ? resolveReference(res.medicationReference.reference, refIndex) : null;
            const medName = formatCodeable(res.medicationCodeableConcept) ||
                formatCodeable(medRefObj?.code) ||
                res.medicationReference?.display ||
                'Medication';
            const dosageList = Array.isArray(res.dosageInstruction)
                ? res.dosageInstruction
                : (Array.isArray(res.dosage) ? res.dosage : []);
            const dosageText = dosageList
                .map((d) => d?.text || formatCodeable(d?.route) || '')
                .filter(Boolean)
                .join('; ');
            medications.push({
                id: res.id || null,
                resourceType: rt,
                name: medName,
                status: res.status || null,
                intent: res.intent || null,
                dosageText: dosageText || null,
                date: res.authoredOn || res.whenHandedOver || res.effectiveDateTime || null,
                reason: Array.isArray(res.reasonCode) ? res.reasonCode.map(formatCodeable).filter(Boolean).join(', ') : null,
            });
        } else if (rt === 'Procedure') {
            procedures.push({
                id: res.id || null,
                name: formatCodeable(res.code) || 'Procedure',
                status: res.status || null,
                performed: res.performedDateTime || res.performedPeriod?.start || null,
                outcome: formatCodeable(res.outcome) || null,
                bodySite: Array.isArray(res.bodySite) ? res.bodySite.map(formatCodeable).filter(Boolean).join(', ') : null,
                note: Array.isArray(res.note) ? res.note.map((n) => n?.text).filter(Boolean).join(' ') : null,
            });
        } else if (rt === 'Condition') {
            conditions.push({
                id: res.id || null,
                code: formatCodeable(res.code) || 'Condition',
                clinicalStatus: formatCodeable(res.clinicalStatus) || null,
                verificationStatus: formatCodeable(res.verificationStatus) || null,
                severity: formatCodeable(res.severity) || null,
                recordedDate: res.onsetDateTime || res.recordedDate || null,
            });
        } else if (rt === 'AllergyIntolerance') {
            allergies.push({
                id: res.id || null,
                substance: formatCodeable(res.code) || 'Allergy / Intolerance',
                clinicalStatus: formatCodeable(res.clinicalStatus) || null,
                criticality: res.criticality || null,
                reaction: Array.isArray(res.reaction)
                    ? res.reaction.flatMap((r) => (r.manifestation || []).map(formatCodeable)).filter(Boolean).join(', ')
                    : null,
            });
        } else if (rt === 'Immunization') {
            immunizations.push({
                id: res.id || null,
                vaccine: formatCodeable(res.vaccineCode) || 'Immunization',
                status: res.status || null,
                date: res.occurrenceDateTime || res.occurrenceString || null,
                lotNumber: res.lotNumber || null,
                route: formatCodeable(res.route) || null,
                site: formatCodeable(res.site) || null,
            });
        } else if (rt === 'DocumentReference') {
            const firstAttachment = Array.isArray(res.content) && res.content[0]?.attachment
                ? res.content[0].attachment
                : null;
            documents.push({
                id: res.id || null,
                resourceType: rt,
                title: formatCodeable(res.type) || res.description || firstAttachment?.title || 'Document Reference',
                status: res.status || null,
                date: res.date || null,
                contentType: firstAttachment?.contentType || null,
                size: firstAttachment?.size ?? null,
            });
        } else if (rt === 'Binary') {
            documents.push({
                id: res.id || null,
                resourceType: rt,
                title: `Clinical Attachment (${res.contentType || 'Binary'})`,
                status: 'available',
                date: null,
                contentType: res.contentType || 'application/octet-stream',
                size: typeof res.data === 'string' ? Math.floor((res.data.length * 3) / 4) : null,
            });
        } else if (rt === 'Invoice' || rt === 'ChargeItem') {
            invoices.push({
                id: res.id || null,
                resourceType: rt,
                status: res.status || null,
                date: res.date || res.occurrenceDateTime || null,
                totalGross: res.totalGross ? `${res.totalGross.value ?? ''} ${res.totalGross.currency || ''}`.trim() : null,
                code: formatCodeable(res.code) || null,
            });
        }
    }

    return {
        valid: true,
        error: '',
        hasComposition,
        bundleType,
        context,
        composition: compositionView,
        diagnosticReports,
        imagingStudies,
        observations,
        medications,
        procedures,
        conditions,
        allergies,
        immunizations,
        documents,
        invoices,
        unsupportedEntries,
        totalEntries: entries.length,
    };
}
