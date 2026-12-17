const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');

const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');
const User = require('../models/user.model');
const Hospital = require('../models/hospital.model');
const LabOrder = require('../models/labOrder.model');
const LabTest = require('../models/labTest.model');
const LabSample = require('../models/labSample.model');
const LabLocation = require('../models/labLocation.model');
const crypto = require('crypto');
const LabTestResult = require('../models/labTestResult.model');
const LabResultHistory = require('../models/labResultHistory.model');
const LabCriticalAlert = require('../models/labCriticalAlert.model');
const LabCounter = require('../models/labCounter.model');
const LabReport = require('../models/labReport.model');
const LabReportTemplate = require('../models/labReportTemplate.model');
const { evaluateParameter } = require('../utils/referenceRangeEngine');
const { generateReportPDF } = require('../utils/pdfReportGenerator');

const isTrulyAbnormalFlag = (flag) => Boolean(
    flag && !['NORMAL', 'NOT_APPLICABLE', 'RANGE_NOT_CONFIGURED'].includes(String(flag).toUpperCase())
);

const deriveResultType = (p = {}) => {
    const rt = String(p.resultType || '').toUpperCase();
    if (['NUMERIC', 'TEXT', 'QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(rt)) return rt;
    const dt = String(p.dataType || '').toLowerCase();
    if (dt === 'text') return 'TEXT';
    if (dt === 'choice') return 'DROPDOWN';
    return 'NUMERIC';
};

const deriveChoices = (p = {}, rt = 'NUMERIC') => {
    if (Array.isArray(p.choices) && p.choices.length > 0) return p.choices;
    if (rt === 'QUALITATIVE') return ['Negative', 'Positive', 'Non-Reactive', 'Reactive'];
    if (rt === 'BOOLEAN') return ['No', 'Yes'];
    return [];
};

async function generateReportNumberForFinalize(hospitalId) {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    let hospCode = 'LMS';
    try {
        const hosp = await Hospital.findById(hospitalId).select('code name slug').lean();
        if (hosp?.code) hospCode = hosp.code.toUpperCase();
        else if (hosp?.slug) hospCode = hosp.slug.slice(0, 4).toUpperCase();
    } catch (_) {}
    const cleanCode = hospCode.replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'LMS';
    const seq = await LabCounter.getNextSequence(hospitalId, 'report', dateStr);
    return `REP-${cleanCode}-${dateStr}-${String(seq).padStart(4, '0')}`;
}

async function resolveTenantPdfBranding(hospitalId, template = null) {
    const hosp = hospitalId
        ? await Hospital.findById(hospitalId).select('name address city state zipCode phone email branding logo').lean()
        : null;
    const tplObj = template ? { ...template } : {};
    const tplHeader = tplObj.hospitalHeader || {};
    const hospAddress = [hosp?.address, hosp?.city, hosp?.state, hosp?.zipCode].filter(Boolean).join(', ');

    tplObj.primaryColor = hosp?.branding?.primaryColor || tplObj.primaryColor || '#0284c7';
    tplObj.hospitalHeader = {
        ...tplHeader,
        name: hosp?.branding?.appName || hosp?.name || tplHeader.name || 'Medical 365',
        logoUrl: hosp?.branding?.logoUrl || hosp?.branding?.logo || hosp?.logo || tplHeader.logoUrl || '',
        websiteUrl: hosp?.branding?.websiteUrl || hosp?.website || '',
        tagline: hosp?.branding?.tagline || tplHeader.tagline || 'Diagnostic Pathology & Laboratory Services',
        address: hospAddress || tplHeader.address || '',
        phone: hosp?.phone || tplHeader.phone || '',
        email: hosp?.email || tplHeader.email || '',
        accreditationText: tplHeader.accreditationText || 'Clinical Pathology & Laboratory Medicine'
    };
    return tplObj;
}

async function upsertFinalizedLabReportForOrder(resultDoc, user, hospitalId, options = {}) {
    const targetReportStatus = options.targetReportStatus || 'APPROVED';
    const findingsOverride = options.clinicalFindings != null ? String(options.clinicalFindings).trim() : '';
    const qualityNotesOverride = options.qualityNotes != null ? String(options.qualityNotes).trim() : '';

    const order = resultDoc.orderId
        ? await LabOrder.findOne({ _id: resultDoc.orderId, hospitalId }).populate('patient').lean()
        : null;

    const statusFilter = targetReportStatus === 'UNDER_REVIEW'
        ? { $in: ['SUBMITTED', 'UNDER_REVIEW', 'VERIFIED'] }
        : 'VERIFIED';

    const fetchedResults = resultDoc.orderId
        ? await LabTestResult.find({ hospitalId, orderId: resultDoc.orderId, resultStatus: statusFilter }).lean()
        : [resultDoc.toObject ? resultDoc.toObject() : resultDoc];

    const plainDoc = resultDoc.toObject ? resultDoc.toObject() : resultDoc;
    const byIdMap = new Map();
    fetchedResults.forEach((r) => byIdMap.set(String(r._id), r));
    if (plainDoc?._id) byIdMap.set(String(plainDoc._id), plainDoc);
    const list = Array.from(byIdMap.values());
    const sampleIds = list.map(r => r.sampleId).filter(Boolean);
    const samples = sampleIds.length > 0
        ? await LabSample.find({ _id: { $in: sampleIds }, hospitalId }).lean()
        : [];
    const sampleMap = new Map();
    samples.forEach(sm => sampleMap.set(String(sm._id), sm));

    let anyCritical = false;
    const testsPayload = list.map(tr => {
        const sm = tr.sampleId ? sampleMap.get(String(tr.sampleId)) : null;
        if (tr.hasCriticalParameters) anyCritical = true;
        const VALID_REPORT_FLAGS = new Set(['NORMAL', 'LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH', 'CRITICAL_LOW', 'CRITICAL_HIGH', 'NOT_APPLICABLE', 'RANGE_NOT_CONFIGURED']);
        const toObjIdOrNull = (val) => (val && mongoose.Types.ObjectId.isValid(val) ? val : null);
        return {
            testResultId: toObjIdOrNull(tr._id),
            testId: toObjIdOrNull(tr.testId),
            testCode: tr.testCode || '',
            testName: tr.testName || 'Diagnostic Test',
            department: tr.department || 'General Pathology',
            methodology: tr.methodology || '',
            sampleId: toObjIdOrNull(tr.sampleId),
            barcode: tr.barcode || sm?.barcode || '',
            sampleType: sm?.specimenType || tr.sampleType || 'Whole Blood',
            collectedAt: sm?.collectedAt || sm?.createdAt || tr.createdAt || null,
            receivedAt: sm?.receivedAt || sm?.accessionedAt || sm?.acceptedAt || sm?.updatedAt || tr.submittedAt || null,
            verifiedAt: targetReportStatus === 'UNDER_REVIEW' ? (tr.verifiedAt || null) : (tr.verifiedAt || new Date()),
            verifiedBy: targetReportStatus === 'UNDER_REVIEW' ? toObjIdOrNull(tr.verifiedBy) : toObjIdOrNull(tr.verifiedBy || user?._id),
            verifiedByName: targetReportStatus === 'UNDER_REVIEW' ? (tr.verifiedByName || '') : (tr.verifiedByName || user?.name || 'Pathologist'),
            hasAbnormalParameters: Boolean(tr.hasAbnormalParameters),
            hasCriticalParameters: Boolean(tr.hasCriticalParameters),
            overallRemarks: tr.overallRemarks || tr.benchNotes || '',
            clinicalNotes: tr.clinicalNotes || '',
            analyzerName: tr.analyzerName || sm?.processing?.analyzerReference || '',
            reagentLotNumber: tr.reagentLotNumber || '',
            benchNotes: tr.benchNotes || tr.overallRemarks || '',
            parameters: (tr.resultParameters || []).map((p, idx) => {
                const upperFlag = String(p.abnormalFlag || 'NORMAL').toUpperCase();
                return {
                    parameterId: toObjIdOrNull(p.parameterId),
                    parameterCode: p.parameterCode || '',
                    parameterName: p.parameterName || ('Parameter #' + (idx + 1)),
                    dataType: p.dataType || 'Numeric',
                    resultType: deriveResultType(p),
                    enteredValue: p.enteredValue != null ? String(p.enteredValue) : '',
                    numericValue: p.numericValue ?? null,
                    unit: p.unit || '',
                    referenceRangeText: p.referenceRangeText || '',
                    rangeWarning: p.rangeWarning || '',
                    referenceRangeSnapshot: p.referenceRangeSnapshot || {},
                    abnormalFlag: VALID_REPORT_FLAGS.has(upperFlag) ? upperFlag : 'NORMAL',
                    criticalFlag: Boolean(p.criticalFlag),
                    remarks: p.remarks || '',
                    displayOrder: p.displayOrder || (idx + 1)
                };
            })
        };
    });

    const now = new Date();
    let existingReport = resultDoc.orderId
        ? await LabReport.findOne({
            hospitalId,
            orderId: resultDoc.orderId,
            reportStatus: { $nin: ['CANCELLED', 'SUPERSEDED'] },
            reportNumber: { $exists: true, $nin: [null, ''] }
        })
        : null;

    if (existingReport) {
        existingReport.tests = testsPayload;
        existingReport.department = testsPayload[0]?.department || existingReport.department;
        if (anyCritical) existingReport.reportType = 'CRITICAL';

        if (targetReportStatus === 'UNDER_REVIEW') {
            if (existingReport.reportStatus !== 'RELEASED') {
                existingReport.reportStatus = 'UNDER_REVIEW';
                existingReport.rejectionReason = '';
            }
            existingReport.generatedBy = resultDoc.submittedBy || user._id;
            existingReport.generatedByName = resultDoc.submittedByName || user.name || 'Lab Technician';
            existingReport.generatedAt = resultDoc.submittedAt || now;
            if (!existingReport.overallInterpretation && (resultDoc.benchNotes || resultDoc.overallRemarks)) {
                existingReport.overallInterpretation = resultDoc.benchNotes || resultDoc.overallRemarks;
            }
            existingReport.auditHistory.push({
                action: 'SUBMITTED_FOR_REVIEW',
                performedBy: user._id,
                performedByName: user.name || 'Lab Technician',
                timestamp: now,
                details: { testCode: resultDoc.testCode, analyzerName: resultDoc.analyzerName || '', revisionNumber: resultDoc.revisionNumber || 1 }
            });
        } else {
            const resolvedFindings = findingsOverride || resultDoc.clinicalFindings || resultDoc.overallRemarks || existingReport.overallInterpretation || '';
            const resolvedQuality = qualityNotesOverride || resultDoc.qualityNotes || existingReport.qualityNotes || '';
            if (resolvedFindings) {
                existingReport.overallInterpretation = resolvedFindings;
                existingReport.clinicalNotes = resolvedFindings;
            } else if (resultDoc.clinicalNotes) {
                existingReport.clinicalNotes = resultDoc.clinicalNotes;
            }
            if (resolvedQuality) existingReport.qualityNotes = resolvedQuality;
            existingReport.reportStatus = targetReportStatus === 'RELEASED' ? 'RELEASED' : 'APPROVED';
            existingReport.reviewedBy = existingReport.reviewedBy || user._id;
            existingReport.reviewedByName = existingReport.reviewedByName || user.name || 'Pathologist';
            existingReport.reviewedAt = existingReport.reviewedAt || now;
            existingReport.approvedBy = user._id;
            existingReport.approvedByName = user.name || 'Pathologist';
            existingReport.approvedAt = now;
            if (targetReportStatus === 'RELEASED') {
                existingReport.releasedBy = user._id;
                existingReport.releasedByName = user.name || 'Pathologist';
                existingReport.releasedAt = now;
            }
            existingReport.auditHistory.push({
                action: 'APPROVED',
                performedBy: user._id,
                performedByName: user.name || 'Pathologist',
                timestamp: now,
                details: { testCode: resultDoc.testCode, revisionNumber: resultDoc.revisionNumber || 1 }
            });
        }
        await existingReport.save();
        return existingReport;
    }

    const reportNumber = await generateReportNumberForFinalize(hospitalId);
    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    const pSnap = order?.patientSnapshot || resultDoc.patientSnapshot || {};
    const ptDoc = order?.patient || {};

    const created = await LabReport.create({
        hospitalId,
        locationId: order?.locationId || resultDoc.processingLocationId || null,
        locationName: order?.locationName || resultDoc.processingLocationName || '',
        orderId: order?._id || resultDoc.orderId || null,
        orderNumber: order?.orderNumber || resultDoc.orderNumber || '',
        tokenNumber: order?.tokenNumber || resultDoc.tokenNumber || null,
        reportNumber,
        reportType: anyCritical ? 'CRITICAL' : (resultDoc.priority === 'STAT' ? 'STAT' : resultDoc.priority === 'Urgent' ? 'URGENT' : 'ROUTINE'),
        department: testsPayload[0]?.department || 'General Pathology',
        patientId: order?.patientId || ptDoc?.patientId || String(resultDoc.patientId || ''),
        userId: ptDoc?.userId || ptDoc?._id || resultDoc.patientId || null,
        patientSnapshot: {
            name: ptDoc?.name || pSnap?.name || 'Registered Patient',
            uhid: ptDoc?.uhid || pSnap?.uhid || pSnap?.mrn || '',
            mrn: ptDoc?.mrn || pSnap?.mrn || pSnap?.uhid || '',
            phone: ptDoc?.phone || pSnap?.phone || '',
            email: ptDoc?.email || pSnap?.email || '',
            gender: ptDoc?.gender || pSnap?.gender || 'Other',
            age: ptDoc?.age ?? pSnap?.age ?? 0,
            ageUnit: ptDoc?.ageUnit || pSnap?.ageUnit || 'Years',
            dob: ptDoc?.dob || pSnap?.dob || null,
            address: ptDoc?.address || pSnap?.address || ''
        },
        referringDoctor: {
            doctorId: order?.referringDoctorId || null,
            name: order?.referringDoctorName || 'Self / Direct',
            specialty: order?.referringDoctorSpecialty || ''
        },
        tests: testsPayload,
        overallInterpretation: findingsOverride || resultDoc.clinicalFindings || resultDoc.benchNotes || resultDoc.overallRemarks || '',
        clinicalNotes: findingsOverride || resultDoc.clinicalNotes || '',
        qualityNotes: qualityNotesOverride || resultDoc.qualityNotes || '',
        revisionNumber: resultDoc.revisionNumber || 1,
        reportStatus: targetReportStatus,
        generatedBy: resultDoc.submittedBy || resultDoc.enteredBy || user._id,
        generatedByName: resultDoc.submittedByName || resultDoc.enteredByName || user.name || 'Lab Staff',
        generatedAt: resultDoc.submittedAt || now,
        reviewedBy: targetReportStatus === 'UNDER_REVIEW' ? null : (resultDoc.reviewedBy || user._id),
        reviewedByName: targetReportStatus === 'UNDER_REVIEW' ? '' : (resultDoc.reviewedByName || user.name || 'Pathologist'),
        reviewedAt: targetReportStatus === 'UNDER_REVIEW' ? null : (resultDoc.reviewedAt || now),
        approvedBy: targetReportStatus === 'UNDER_REVIEW' ? null : user._id,
        approvedByName: targetReportStatus === 'UNDER_REVIEW' ? '' : (user.name || 'Pathologist'),
        approvedAt: targetReportStatus === 'UNDER_REVIEW' ? null : now,
        releasedBy: targetReportStatus === 'RELEASED' ? user._id : null,
        releasedByName: targetReportStatus === 'RELEASED' ? (user.name || 'Pathologist') : '',
        releasedAt: targetReportStatus === 'RELEASED' ? now : null,
        accessTokenHash: tokenHash,
        accessTokenExpiresAt: expiresAt,
        auditHistory: [
            {
                action: 'GENERATED',
                performedBy: resultDoc.submittedBy || user._id,
                performedByName: resultDoc.submittedByName || user.name || 'Lab Staff',
                timestamp: resultDoc.submittedAt || now,
                details: { orderNumber: order?.orderNumber || resultDoc.orderNumber }
            },
            ...(targetReportStatus === 'UNDER_REVIEW'
                ? [{
                    action: 'SUBMITTED_FOR_REVIEW',
                    performedBy: resultDoc.submittedBy || user._id,
                    performedByName: resultDoc.submittedByName || user.name || 'Lab Technician',
                    timestamp: now,
                    details: { analyzerName: resultDoc.analyzerName || '', revisionNumber: resultDoc.revisionNumber || 1 }
                }]
                : [{
                    action: 'APPROVED',
                    performedBy: user._id,
                    performedByName: user.name || 'Pathologist',
                    timestamp: now,
                    details: { finalizedByPathologist: true, revisionNumber: resultDoc.revisionNumber || 1 }
                }])
        ]
    });

    return created;
}

// =========================================================================
// 1. ROLE & PERMISSION MIDDLEWARE
// =========================================================================
const verifyResultAccess = (req, res, next) => {
    const user = req.user;
    if (!user) return res.status(401).json({ success: false, message: 'Authentication required' });

    const roleData = user._roleData;
    const roleName = String(roleData?.name || user.role || '').toLowerCase();
    const perms = roleData?.permissions || [];

    // Receptionists and Accountants are strictly blocked from clinical result entry/verification
    if (roleName.includes('reception') || roleName.includes('accountant')) {
        return res.status(403).json({
            success: false,
            message: 'Access denied: Receptionists and Accountants cannot access clinical laboratory result entry or verification'
        });
    }

    const isAuthorized = (
        perms.includes('*') ||
        roleName.includes('admin') ||
        roleName.includes('manager') ||
        roleName.includes('tech') ||
        roleName.includes('pathologist') ||
        perms.includes('results:view') ||
        perms.includes('results:enter') ||
        perms.includes('results:verify') ||
        perms.includes('lab_view')
    );

    if (!isAuthorized) {
        return res.status(403).json({ success: false, message: 'Access denied: Result workflow permissions required' });
    }

    return resolveTenant(req, res, () => {
        const isCentral = isPlatformAdminUser(user);
        req.hospitalId = isCentral
            ? (req.hospitalId || user.hospitalId || req.headers['x-hospital-id'] || (req.tenant ? req.tenant._id : null))
            : (req.hospitalId || user.hospitalId || null);

        if (!req.hospitalId && !isCentral) {
            return res.status(403).json({ success: false, message: 'Hospital tenant context required' });
        }

        next();
    });
};

const verifyVerificationPermission = (req, res, next) => {
    const user = req.user;
    const roleData = user._roleData;
    const roleName = String(roleData?.name || user.role || '').toLowerCase();
    const perms = roleData?.permissions || [];

    const canVerify = (
        perms.includes('*') ||
        roleName.includes('admin') ||
        roleName.includes('pathologist') ||
        perms.includes('results:verify')
    );

    if (!canVerify) {
        return res.status(403).json({
            success: false,
            message: 'Access denied: Pathologist verification permissions required'
        });
    }

    next();
};

// Helper: Log Result History
async function logResultHistory({ hospitalId, resultId, orderId, testId, testCode, previousStatus, newStatus, action, revisionNumber, user, details = {} }) {
    try {
        await LabResultHistory.create({
            hospitalId,
            resultId,
            orderId,
            testId,
            testCode,
            previousStatus,
            newStatus,
            action,
            revisionNumber,
            performedBy: user._id,
            performedByName: user.name || 'Lab Staff',
            details,
            timestamp: new Date()
        });
    } catch (err) {
        console.error('[result history log error]:', err);
    }
}

// Helper: Normalize test names/codes for catalog matching
function normalizeTestTokens(raw = '') {
    const str = String(raw || '').trim();
    const lower = str.toLowerCase();
    const parenMatch = str.match(/\(([a-zA-Z0-9\-\s]{2,15})\)/);
    const parenCode = parenMatch ? parenMatch[1].trim().toLowerCase() : '';
    const baseName = lower
        .replace(/\([^)]*\)/g, ' ')
        .replace(/&/g, ' and ')
        .replace(/\bmicroscopy\b/g, '')
        .replace(/\bexamination\b/g, '')
        .replace(/\btest\b/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    return { lower, parenCode, baseName };
}

function isAutoStubParameterList(params = [], testName = '') {
    const active = (params || []).filter((p) => p && p.isActive !== false);
    if (active.length === 0) return true;
    if (active.length > 1) return false;
    const only = active[0];
    const sameAsTestName = String(only.parameterName || '').trim().toLowerCase() === String(testName || '').trim().toLowerCase();
    const hasRanges = Array.isArray(only.referenceRanges) && only.referenceRanges.length > 0;
    const hasChoices = Array.isArray(only.choices) && only.choices.length > 0;
    return (
        only.dataType === 'Text' &&
        !only.unit &&
        !hasRanges &&
        !hasChoices &&
        sameAsTestName
    );
}

/**
 * Resolves the authoritative Phase 3 LabTest definition and its active configured parameters.
 * If the linked LabTest was auto-provisioned as a 1-field text placeholder from HMS sync,
 * checks if a richer configured LabTest exists in the tenant/global catalog with matching name/code.
 */
async function resolveAuthoritativeCatalogTest(testDoc, hospitalId) {
    if (!testDoc) return { effectiveTest: null, activeParameters: [] };

    let effectiveTest = testDoc.toObject ? testDoc.toObject() : testDoc;
    let activeParams = (effectiveTest.parameters || []).filter((p) => p && p.isActive !== false);

    if (isAutoStubParameterList(activeParams, effectiveTest.testName || effectiveTest.name)) {
        const { lower, parenCode, baseName } = normalizeTestTokens(effectiveTest.testName || effectiveTest.name);
        const candidates = await LabTest.find({
            _id: { $ne: effectiveTest._id },
            isActive: { $ne: false },
            $or: [
                ...(hospitalId ? [{ hospitalId }] : []),
                { hospitalId: null },
                { hospitalId: { $exists: false } }
            ]
        }).lean();

        const hidStr = hospitalId ? String(hospitalId) : '';
        const richCandidates = candidates
            .filter((c) => {
                const cActive = (c.parameters || []).filter((p) => p && p.isActive !== false);
                return cActive.length > 0 && !isAutoStubParameterList(cActive, c.testName || c.name);
            })
            .sort((a, b) => {
                const aTenant = hidStr && String(a.hospitalId || '') === hidStr ? 0 : 1;
                const bTenant = hidStr && String(b.hospitalId || '') === hidStr ? 0 : 1;
                if (aTenant !== bTenant) return aTenant - bTenant;
                return (b.parameters?.length || 0) - (a.parameters?.length || 0);
            });

        const matchedRich = richCandidates.find((c) => {
            const cTokens = normalizeTestTokens(c.testName || c.name);
            const cCode = String(c.testCode || c.code || '').trim().toLowerCase();
            const cShort = String(c.shortName || '').trim().toLowerCase();
            return (
                (cTokens.lower && cTokens.lower === lower) ||
                (cTokens.baseName && baseName && cTokens.baseName === baseName) ||
                (parenCode && (cCode === parenCode || cShort === parenCode)) ||
                (cTokens.parenCode && (cTokens.parenCode === lower || cTokens.parenCode === parenCode))
            );
        });

        if (matchedRich) {
            effectiveTest = matchedRich;
            activeParams = (matchedRich.parameters || []).filter((p) => p && p.isActive !== false);
        }
    }

    const sortedParams = [...activeParams].sort((a, b) => (a.displayOrder || 0) - (b.displayOrder || 0));
    return { effectiveTest, activeParameters: sortedParams };
}

/**
 * Builds or non-destructively synchronizes resultParameters from configured catalog parameters,
 * preserving any values/remarks already entered by the technician.
 */
function buildSyncedResultParameters(existingParams = [], catalogParams = [], patientSnapshot = {}) {
    if (!Array.isArray(catalogParams) || catalogParams.length === 0) {
        return existingParams || [];
    }

    return catalogParams.map((p, idx) => {
        const pIdStr = p._id ? String(p._id) : '';
        const pCodeLower = String(p.parameterCode || '').trim().toLowerCase();
        const pNameLower = String(p.parameterName || '').trim().toLowerCase();

        const existing = (existingParams || []).find((ep) => {
            if (pIdStr && ep.parameterId && String(ep.parameterId) === pIdStr) return true;
            if (pCodeLower && ep.parameterCode && String(ep.parameterCode).trim().toLowerCase() === pCodeLower) return true;
            if (pNameLower && ep.parameterName && String(ep.parameterName).trim().toLowerCase() === pNameLower) return true;
            return false;
        });

        const rawVal = existing && existing.enteredValue !== undefined && existing.enteredValue !== null
            ? existing.enteredValue
            : (p.defaultValue || '');

        const evaluated = evaluateParameter({
            parameter: p,
            enteredValue: rawVal,
            patient: patientSnapshot
        });

        const rt = deriveResultType(p);
        return {
            parameterId: p._id || existing?.parameterId,
            parameterName: p.parameterName,
            parameterCode: p.parameterCode || '',
            dataType: p.dataType || (rt === 'TEXT' ? 'Text' : rt === 'NUMERIC' ? 'Numeric' : 'Choice'),
            resultType: rt,
            decimalPlaces: p.decimalPlaces != null ? p.decimalPlaces : 0,
            enteredValue: evaluated.enteredValue != null ? String(evaluated.enteredValue) : '',
            numericValue: evaluated.numericValue,
            unit: p.unit || '',
            referenceRangeSnapshot: evaluated.referenceRangeSnapshot || {},
            referenceRangeText: evaluated.referenceRangeText || 'Not Configured',
            rangeWarning: evaluated.rangeWarning || '',
            abnormalFlag: evaluated.abnormalFlag || 'NORMAL',
            criticalFlag: Boolean(evaluated.criticalFlag),
            criticalAlertId: existing?.criticalAlertId || null,
            remarks: existing?.remarks || '',
            displayOrder: p.displayOrder || (idx + 1),
            isRequired: p.isRequired !== false,
            choices: deriveChoices(p, rt)
        };
    });
}

// =========================================================================
// 2. RESULT ENTRY QUEUE & INITIALIZATION
// =========================================================================

/**
 * GET /api/lab/results/entry-queue
 * Lists eligible samples/orders awaiting technician result entry.
 */
router.get('/entry-queue', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const { search = '', department = '', priority = '', status = '' } = req.query;

        // Query eligible samples: accepted or processing on bench
        const sampleQuery = {
            hospitalId,
            status: { $in: ['ACCEPTED', 'PROCESSING', 'PROCESSING_COMPLETED', 'COLLECTED', 'RECEIVED_AT_PROCESSING_LAB'] }
        };

        if (priority) sampleQuery.priority = priority;

        if (search) {
            const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            sampleQuery.$or = [
                { barcode: regex },
                { orderNumber: regex },
                { 'patientSnapshot.name': regex },
                { 'patientSnapshot.mrn': regex },
                { 'patientSnapshot.uhid': regex },
                { 'patientSnapshot.phone': regex }
            ];
        }

        const samples = await LabSample.find(sampleQuery)
            .sort({ priority: -1, createdAt: -1 })
            .limit(100)
            .lean();

        // Check existing results by BOTH sampleId+testId and orderId+testId (matches unique index)
        const sampleIds = samples.map((s) => s._id);
        const orderIds = samples.map((s) => s.orderId).filter(Boolean);
        const existingResults = (sampleIds.length > 0 || orderIds.length > 0)
            ? await LabTestResult.find({
                hospitalId,
                $or: [
                    ...(sampleIds.length > 0 ? [{ sampleId: { $in: sampleIds } }] : []),
                    ...(orderIds.length > 0 ? [{ orderId: { $in: orderIds } }] : [])
                ]
            }).lean()
            : [];

        const resultBySampleTest = {};
        const resultByOrderTest = {};
        existingResults.forEach((r) => {
            if (r.sampleId && r.testId) {
                resultBySampleTest[`${r.sampleId}_${r.testId}`] = r;
            }
            if (r.orderId && r.testId) {
                resultByOrderTest[`${r.orderId}_${r.testId}`] = r;
            }
        });

        // Flatten tests within eligible samples
        const queueItems = [];
        for (const s of samples) {
            for (const t of (s.tests || [])) {
                if (department && t.department && t.department !== department) continue;

                const resDoc = resultBySampleTest[`${s._id}_${t.testId}`] || resultByOrderTest[`${s.orderId}_${t.testId}`] || null;

                // Filter by status if requested
                if (status && resDoc && resDoc.resultStatus !== status) continue;
                if (status && !resDoc && status !== 'PENDING') continue;

                // Hide verified or pathologist-queued items unless explicitly searched by barcode/status
                if (resDoc && resDoc.resultStatus === 'VERIFIED') continue;
                if (!status && !search && resDoc && ['SUBMITTED', 'UNDER_REVIEW'].includes(resDoc.resultStatus)) continue;

                queueItems.push({
                    sampleId: s._id,
                    barcode: s.barcode,
                    orderId: s.orderId,
                    orderNumber: s.orderNumber,
                    tokenNumber: s.tokenNumber,
                    patientSnapshot: {
                        ...(s.patientSnapshot || {}),
                        mrn: s.patientSnapshot?.mrn || s.patientSnapshot?.uhid || ''
                    },
                    specimenType: s.specimenType,
                    containerType: s.containerType,
                    priority: s.priority,
                    sampleStatus: s.status,
                    testId: t.testId,
                    testCode: resDoc?.testCode || t.testCode,
                    testName: resDoc?.testName || t.testName,
                    department: resDoc?.department || t.department || 'General Pathology',
                    resultId: resDoc ? resDoc._id : null,
                    resultStatus: resDoc ? resDoc.resultStatus : 'PENDING',
                    revisionNumber: resDoc ? resDoc.revisionNumber : 1,
                    hasCritical: resDoc ? resDoc.hasCriticalParameters : false,
                    hasAbnormal: resDoc ? resDoc.hasAbnormalParameters : false,
                    correctionReason: resDoc?.correctionReason || '',
                    rejectionReason: resDoc?.rejectionReason || '',
                    updatedAt: resDoc ? resDoc.updatedAt : s.updatedAt
                });
            }
        }

        res.json({
            success: true,
            total: queueItems.length,
            queue: queueItems
        });
    } catch (error) {
        console.error('[results] entry-queue error:', error);
        res.status(500).json({ success: false, message: 'Failed to load entry queue: ' + error.message });
    }
});

/**
 * POST /api/lab/results/initialize
 * Atomically initializes or retrieves a result document for { hospitalId, orderId, testId }
 * without ever throwing E11000 duplicate key errors under concurrent requests or recollections.
 */
router.post('/initialize', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { sampleId, testId, orderId } = req.body;
        const hospitalId = req.hospitalId;

        if (!testId || !mongoose.Types.ObjectId.isValid(testId)) {
            return res.status(400).json({ success: false, message: 'Valid testId is required' });
        }

        // Fetch parent sample and catalog test definition in parallel
        const [sample, test] = await Promise.all([
            (sampleId && mongoose.Types.ObjectId.isValid(sampleId))
                ? LabSample.findOne({ _id: sampleId, hospitalId }).lean()
                : null,
            LabTest.findById(testId).lean()
        ]);

        if (!test) {
            return res.status(404).json({ success: false, message: 'Master test not found in catalog' });
        }

        const candidateOrderId = orderId || sample?.orderId;
        const order = (candidateOrderId && mongoose.Types.ObjectId.isValid(candidateOrderId))
            ? await LabOrder.findOne({ _id: candidateOrderId, hospitalId }).lean()
            : null;

        const effectiveOrderId = order?._id || sample?.orderId || (mongoose.Types.ObjectId.isValid(orderId) ? orderId : null);

        if (!effectiveOrderId) {
            return res.status(400).json({ success: false, message: 'Valid sample or lab order is required to initialize test result' });
        }

        const rawSnapshot = sample?.patientSnapshot || order?.patientSnapshot || {
            name: 'Registered Patient',
            age: 30,
            gender: 'Any'
        };
        const patientSnapshot = {
            ...rawSnapshot,
            uhid: rawSnapshot.uhid || rawSnapshot.mrn || ''
        };

        const { effectiveTest, activeParameters } = await resolveAuthoritativeCatalogTest(test, hospitalId);
        const initialParameters = buildSyncedResultParameters([], activeParameters, patientSnapshot);

        const newDocPayload = {
            hospitalId,
            patientId: sample?.patientId || order?.patient || null,
            patientSnapshot,
            orderId: effectiveOrderId,
            orderNumber: order?.orderNumber || sample?.orderNumber || 'ORD',
            tokenNumber: order?.tokenNumber || sample?.tokenNumber || 1,
            sampleId: sample?._id || null,
            barcode: sample?.barcode || 'N/A',
            testId: test._id,
            testCode: effectiveTest?.testCode || effectiveTest?.code || test.testCode || test.code || 'TEST',
            testName: test.testName || test.name || effectiveTest?.testName,
            department: effectiveTest?.department || test.department || 'General Pathology',
            processingLocationId: sample?.currentLocationId || null,
            priority: sample?.priority || order?.priority || 'Routine',
            resultStatus: 'PENDING',
            resultParameters: initialParameters,
            revisionNumber: 1
        };

        // Atomic idempotent upsert keyed by exact unique index { hospitalId, orderId, testId }
        let result = null;
        try {
            result = await LabTestResult.findOneAndUpdate(
                { hospitalId, orderId: effectiveOrderId, testId: test._id },
                { $setOnInsert: newDocPayload },
                { new: true, upsert: true }
            );
        } catch (upsertErr) {
            if (upsertErr && upsertErr.code === 11000) {
                result = await LabTestResult.findOne({ hospitalId, orderId: effectiveOrderId, testId: test._id });
            } else {
                throw upsertErr;
            }
        }

        if (!result) {
            result = await LabTestResult.findOne({ hospitalId, orderId: effectiveOrderId, testId: test._id });
        }

        // If unverified, keep latest barcoded sample link & non-destructively sync newly configured catalog parameters
        if (result && result.resultStatus !== 'VERIFIED') {
            let needsSave = false;

            if (sample && (!result.sampleId || String(result.sampleId) !== String(sample._id))) {
                result.sampleId = sample._id;
                result.barcode = sample.barcode || result.barcode;
                needsSave = true;
            } else if (sample?.barcode && (!result.barcode || result.barcode === 'N/A')) {
                result.barcode = sample.barcode;
                needsSave = true;
            }

            if (
                ['PENDING', 'DRAFT', 'CORRECTION_REQUESTED', 'REJECTED'].includes(result.resultStatus) &&
                activeParameters.length > 0
            ) {
                const synced = buildSyncedResultParameters(result.resultParameters, activeParameters, result.patientSnapshot || patientSnapshot);
                const currentCount = (result.resultParameters || []).length;
                const currentIsStub = isAutoStubParameterList(result.resultParameters, result.testName);
                if (currentCount !== synced.length || currentIsStub) {
                    result.resultParameters = synced;
                    needsSave = true;
                }
            }

            if (needsSave) {
                await result.save();
            }
        }

        const history = result
            ? await LabResultHistory.find({ hospitalId, resultId: result._id }).sort({ timestamp: -1 }).lean()
            : [];

        const resultObj = result?.toObject ? result.toObject() : result;
        if (resultObj && resultObj.patientSnapshot) {
            resultObj.patientSnapshot.mrn = resultObj.patientSnapshot.mrn || resultObj.patientSnapshot.uhid || '';
        }
        if (resultObj && !resultObj.analyzerName && sample?.processing?.analyzerReference) {
            resultObj.analyzerName = sample.processing.analyzerReference;
        }

        res.json({
            success: true,
            result: resultObj,
            sample: sample
                ? {
                    _id: sample._id,
                    barcode: sample.barcode,
                    specimenType: sample.specimenType,
                    containerType: sample.containerType,
                    status: sample.status,
                    collectedAt: sample.collectedAt,
                    collectedByName: sample.collectedByName,
                    receivedAt: sample.receivedAt || sample.accessionedAt || null,
                    receivedByName: sample.receivedByName || sample.accessionedByName || '',
                    accessionedAt: sample.accessionedAt || null,
                    processing: sample.processing || {}
                }
                : null,
            orderSummary: order
                ? {
                    orderNumber: order.orderNumber,
                    priority: order.priority,
                    referringDoctorName: order.referringDoctorName || ''
                }
                : null,
            history
        });
    } catch (error) {
        console.error('[results] initialize error:', error);
        res.status(500).json({ success: false, message: 'Failed to initialize result template: ' + error.message });
    }
});

/**
 * GET /api/lab/results/history-list
 * Lists verified, rejected, and correction-requested results for Pathologist History & Audit view.
 */
router.get('/history-list', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const { search = '', department = '', status = '' } = req.query;

        const allowedHistoryStatuses = ['VERIFIED', 'REJECTED', 'CORRECTION_REQUESTED'];
        const query = {
            hospitalId,
            resultStatus: status && allowedHistoryStatuses.includes(status)
                ? status
                : { $in: allowedHistoryStatuses }
        };

        if (department) query.department = department;

        if (search) {
            const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            query.$or = [
                { barcode: regex },
                { orderNumber: regex },
                { testCode: regex },
                { testName: regex },
                { 'patientSnapshot.name': regex },
                { 'patientSnapshot.uhid': regex }
            ];
        }

        const results = await LabTestResult.find(query)
            .sort({ verifiedAt: -1, updatedAt: -1 })
            .limit(150)
            .lean();

        const orderIds = Array.from(new Set(results.map(r => r.orderId).filter(Boolean).map(String)));
        const activeReports = orderIds.length > 0
            ? await LabReport.find({
                hospitalId,
                orderId: { $in: orderIds },
                reportStatus: { $nin: ['CANCELLED', 'SUPERSEDED'] },
                reportNumber: { $exists: true, $nin: [null, ''] }
            }).select('orderId reportNumber reportStatus revisionNumber releasedAt approvedByName').lean()
            : [];
        const reportByOrder = new Map();
        activeReports.forEach(rp => reportByOrder.set(String(rp.orderId), rp));

        const normalized = results.map((r) => {
            const linkedReport = r.orderId ? (reportByOrder.get(String(r.orderId)) || null) : null;
            return {
                ...r,
                linkedReport,
                patientSnapshot: {
                    ...(r.patientSnapshot || {}),
                    mrn: r.patientSnapshot?.mrn || r.patientSnapshot?.uhid || ''
                }
            };
        });

        res.json({
            success: true,
            total: normalized.length,
            results: normalized
        });
    } catch (error) {
        console.error('[results] history-list error:', error);
        res.status(500).json({ success: false, message: 'Failed to load verified results history: ' + error.message });
    }
});

// =========================================================================
// 3. DRAFT & SUBMISSION WORKFLOW
// =========================================================================

/**
 * PUT/POST /api/lab/results/:id/draft
 * Saves parameter values as DRAFT.
 */
router.all(['/:id/draft'], verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const {
            parameters = [],
            overallRemarks = '',
            clinicalNotes = '',
            analyzerName = '',
            reagentLotNumber = '',
            benchNotes = '',
            autofillUsed = false
        } = req.body;
        const hospitalId = req.hospitalId;

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'VERIFIED') {
            return res.status(400).json({ success: false, message: 'Verified results cannot be directly edited as draft. Use the amendment workflow.' });
        }

        // Fetch master test to validate against current master definitions
        const masterTest = await LabTest.findById(result.testId).lean();
        const masterParamMap = {};
        if (masterTest && Array.isArray(masterTest.parameters)) {
            masterTest.parameters.forEach(p => {
                masterParamMap[String(p._id)] = p;
                if (p.parameterCode) masterParamMap[p.parameterCode] = p;
            });
        }

        let hasAbnormal = false;
        let hasCritical = false;

        const updatedParams = parameters.map((inParam, idx) => {
            const masterDef = masterParamMap[String(inParam.parameterId)] || masterParamMap[inParam.parameterCode] || {
                parameterName: inParam.parameterName,
                dataType: inParam.dataType,
                unit: inParam.unit,
                decimalPlaces: inParam.decimalPlaces,
                choices: inParam.choices
            };

            const evaluated = evaluateParameter({
                parameter: masterDef,
                enteredValue: inParam.enteredValue,
                patient: result.patientSnapshot
            });

            if (isTrulyAbnormalFlag(evaluated.abnormalFlag)) {
                hasAbnormal = true;
            }
            if (evaluated.criticalFlag) {
                hasCritical = true;
            }

            const rt = deriveResultType({ ...masterDef, ...inParam });
            return {
                parameterId: inParam.parameterId || masterDef._id,
                parameterName: inParam.parameterName || masterDef.parameterName,
                parameterCode: inParam.parameterCode || masterDef.parameterCode || '',
                dataType: inParam.dataType || masterDef.dataType || 'Numeric',
                resultType: rt,
                decimalPlaces: inParam.decimalPlaces != null ? inParam.decimalPlaces : (masterDef.decimalPlaces || 0),
                enteredValue: evaluated.enteredValue,
                numericValue: evaluated.numericValue,
                unit: inParam.unit || masterDef.unit || '',
                referenceRangeSnapshot: evaluated.referenceRangeSnapshot || inParam.referenceRangeSnapshot || {},
                referenceRangeText: evaluated.referenceRangeText || inParam.referenceRangeText || 'Not Configured',
                rangeWarning: evaluated.rangeWarning || '',
                abnormalFlag: evaluated.abnormalFlag,
                criticalFlag: evaluated.criticalFlag,
                remarks: inParam.remarks || '',
                displayOrder: inParam.displayOrder || (idx + 1),
                isRequired: inParam.isRequired !== false,
                choices: deriveChoices({ ...masterDef, ...inParam }, rt)
            };
        });

        const prevStatus = result.resultStatus;
        const roleData = req.user._roleData;
        const roleName = String(roleData?.name || req.user.role || '').toLowerCase();
        const perms = roleData?.permissions || [];
        const isPathologistOrAdmin = perms.includes('*') || roleName.includes('admin') || roleName.includes('pathologist') || perms.includes('results:verify');
        const keepInReview = isPathologistOrAdmin && ['SUBMITTED', 'UNDER_REVIEW'].includes(prevStatus);

        result.resultParameters = updatedParams;
        result.hasAbnormalParameters = hasAbnormal;
        result.hasCriticalParameters = hasCritical;
        result.analyzerName = String(analyzerName || result.analyzerName || '').trim();
        result.reagentLotNumber = String(reagentLotNumber || result.reagentLotNumber || '').trim();
        result.benchNotes = String(benchNotes || overallRemarks || result.benchNotes || '').trim();
        result.overallRemarks = String(overallRemarks || benchNotes || '').trim();
        result.clinicalNotes = clinicalNotes;
        if (autofillUsed) result.autofillUsed = true;

        if (keepInReview) {
            result.resultStatus = 'UNDER_REVIEW';
            result.reviewedBy = req.user._id;
            result.reviewedByName = req.user.name || 'Pathologist';
            result.reviewedAt = new Date();
        } else {
            result.resultStatus = 'DRAFT';
            result.enteredBy = req.user._id;
            result.enteredByName = req.user.name || 'Technician';
            result.enteredAt = new Date();
        }

        await result.save();

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: result.resultStatus,
            action: keepInReview ? 'PATHOLOGIST_DRAFT_SAVED' : 'DRAFT_SAVED',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: { hasAbnormal, hasCritical, parameterCount: updatedParams.length }
        });

        res.json({
            success: true,
            message: 'Result draft saved successfully',
            result
        });
    } catch (error) {
        console.error('[results] save draft error:', error);
        res.status(500).json({ success: false, message: 'Failed to save draft: ' + error.message });
    }
});

/**
 * POST /api/lab/results/:id/submit
 * Validates all required findings and moves result to SUBMITTED for Pathologist review.
 */
router.post('/:id/submit', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const {
            parameters = [],
            overallRemarks = '',
            clinicalNotes = '',
            analyzerName = '',
            reagentLotNumber = '',
            benchNotes = '',
            autofillUsed = false
        } = req.body;
        const hospitalId = req.hospitalId;

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'VERIFIED') {
            return res.status(400).json({ success: false, message: 'Verified results cannot be resubmitted. Use the amendment workflow.' });
        }
        if (['SUBMITTED', 'UNDER_REVIEW'].includes(result.resultStatus)) {
            return res.status(400).json({
                success: false,
                message: `Results have already been pushed to the Pathologist queue (status: ${result.resultStatus}). Duplicate submission is blocked.`
            });
        }

        const paramsToProcess = (parameters && parameters.length > 0) ? parameters : result.resultParameters;

        // Fetch master test
        const masterTest = await LabTest.findById(result.testId).lean();
        const masterParamMap = {};
        if (masterTest && Array.isArray(masterTest.parameters)) {
            masterTest.parameters.forEach(p => {
                masterParamMap[String(p._id)] = p;
                if (p.parameterCode) masterParamMap[p.parameterCode] = p;
            });
        }

        let hasAbnormal = false;
        let hasCritical = false;
        const criticalAlertsToCreate = [];

        // Validate each parameter
        const processedParams = [];
        for (let idx = 0; idx < paramsToProcess.length; idx++) {
            const p = paramsToProcess[idx];
            const masterDef = masterParamMap[String(p.parameterId)] || masterParamMap[p.parameterCode] || p;

            // Required Check
            if (p.isRequired !== false && masterDef.isRequired !== false) {
                if (p.enteredValue == null || String(p.enteredValue).trim() === '') {
                    return res.status(400).json({
                        success: false,
                        message: `Parameter "${p.parameterName}" is mandatory and cannot be left blank for verification submission.`
                    });
                }
            }

            // Strict Numeric Check for Numeric parameters
            const paramRt = deriveResultType({ ...masterDef, ...p });
            const trimmedVal = p.enteredValue != null ? String(p.enteredValue).trim() : '';
            if (paramRt === 'NUMERIC' && trimmedVal !== '' && Number.isNaN(Number(trimmedVal))) {
                return res.status(400).json({
                    success: false,
                    message: `Parameter "${p.parameterName}" expects a numeric measurement (got "${trimmedVal}").`
                });
            }

            const evaluated = evaluateParameter({
                parameter: masterDef,
                enteredValue: p.enteredValue,
                patient: result.patientSnapshot
            });

            if (isTrulyAbnormalFlag(evaluated.abnormalFlag)) {
                hasAbnormal = true;
            }

            let alertId = null;
            if (evaluated.criticalFlag) {
                hasCritical = true;

                // Queue Critical Alert Document
                const alertDoc = {
                    hospitalId,
                    resultId: result._id,
                    patientId: result.patientId,
                    patientName: result.patientSnapshot.name,
                    uhid: result.patientSnapshot.uhid,
                    orderId: result.orderId,
                    orderNumber: result.orderNumber,
                    sampleId: result.sampleId,
                    barcode: result.barcode,
                    testId: result.testId,
                    testCode: result.testCode,
                    testName: result.testName,
                    department: result.department,
                    parameterId: p.parameterId,
                    parameterName: p.parameterName,
                    parameterCode: p.parameterCode || '',
                    criticalValue: evaluated.enteredValue,
                    criticalThreshold: {
                        type: evaluated.abnormalFlag,
                        limit: evaluated.abnormalFlag === 'LOW' ? evaluated.referenceRangeSnapshot?.criticalLow : evaluated.referenceRangeSnapshot?.criticalHigh,
                        unit: p.unit || ''
                    },
                    alertStatus: 'PENDING',
                    detectedAt: new Date()
                };
                criticalAlertsToCreate.push(alertDoc);
            }

            const rt = deriveResultType({ ...masterDef, ...p });
            processedParams.push({
                parameterId: p.parameterId,
                parameterName: p.parameterName,
                parameterCode: p.parameterCode || '',
                dataType: p.dataType || 'Numeric',
                resultType: rt,
                decimalPlaces: p.decimalPlaces != null ? p.decimalPlaces : (masterDef.decimalPlaces || 0),
                enteredValue: evaluated.enteredValue,
                numericValue: evaluated.numericValue,
                unit: p.unit || masterDef.unit || '',
                referenceRangeSnapshot: evaluated.referenceRangeSnapshot || {},
                referenceRangeText: evaluated.referenceRangeText || 'Not Configured',
                rangeWarning: evaluated.rangeWarning || '',
                abnormalFlag: evaluated.abnormalFlag,
                criticalFlag: evaluated.criticalFlag,
                remarks: p.remarks || '',
                displayOrder: p.displayOrder || (idx + 1),
                isRequired: p.isRequired !== false,
                choices: deriveChoices({ ...masterDef, ...p }, rt)
            });
        }

        // Insert Critical Alerts
        if (criticalAlertsToCreate.length > 0) {
            const createdAlerts = await LabCriticalAlert.insertMany(criticalAlertsToCreate);
            createdAlerts.forEach((a, idx) => {
                const targetParam = processedParams.find(pr => String(pr.parameterId) === String(a.parameterId) || pr.parameterName === a.parameterName);
                if (targetParam) targetParam.criticalAlertId = a._id;
            });
        }

        const cleanAnalyzer = String(analyzerName || result.analyzerName || '').trim();
        const cleanLot = String(reagentLotNumber || result.reagentLotNumber || '').trim();
        const cleanBenchNotes = String(benchNotes || overallRemarks || result.benchNotes || '').trim();

        const prevStatus = result.resultStatus;
        result.resultParameters = processedParams;
        result.hasAbnormalParameters = hasAbnormal;
        result.hasCriticalParameters = hasCritical;
        result.analyzerName = cleanAnalyzer;
        result.reagentLotNumber = cleanLot;
        result.benchNotes = cleanBenchNotes;
        result.overallRemarks = String(overallRemarks || cleanBenchNotes || '').trim();
        if (clinicalNotes) result.clinicalNotes = clinicalNotes;
        if (autofillUsed) result.autofillUsed = true;
        result.resultStatus = 'SUBMITTED';
        result.submittedBy = req.user._id;
        result.submittedByName = req.user.name || 'Technician';
        result.submittedAt = new Date();

        await result.save();

        // Transition linked LabSample to PROCESSING_COMPLETED once all tests on the tube are pushed
        if (result.sampleId) {
            try {
                const sample = await LabSample.findOne({ _id: result.sampleId, hospitalId });
                if (sample && ['ACCEPTED', 'PROCESSING_PENDING', 'PROCESSING', 'ON_HOLD'].includes(sample.status)) {
                    const sampleTestIds = (sample.tests || []).map(t => String(t.testId)).filter(Boolean);
                    const sampleResults = await LabTestResult.find({
                        hospitalId,
                        $or: [{ sampleId: sample._id }, ...(sample.orderId ? [{ orderId: sample.orderId }] : [])]
                    }).select('testId resultStatus').lean();
                    const pushedSet = new Set(
                        sampleResults
                            .filter(sr => ['SUBMITTED', 'UNDER_REVIEW', 'VERIFIED'].includes(sr.resultStatus))
                            .map(sr => String(sr.testId))
                    );
                    const allTestsPushed = sampleTestIds.length === 0 || sampleTestIds.every(tid => pushedSet.has(tid));
                    if (allTestsPushed) {
                        const prevSampleStatus = sample.status;
                        sample.status = 'PROCESSING_COMPLETED';
                        if (!sample.processing) sample.processing = {};
                        if (!sample.processing.startedAt) {
                            sample.processing.startedAt = new Date();
                            sample.processing.startedBy = req.user._id;
                        }
                        sample.processing.completedAt = new Date();
                        sample.processing.completedBy = req.user._id;
                        if (cleanAnalyzer) sample.processing.analyzerReference = cleanAnalyzer;
                        if (cleanBenchNotes) sample.processing.notes = cleanBenchNotes;
                        await sample.save();
                        const LabSampleHistory = require('../models/labSampleHistory.model');
                        await LabSampleHistory.create({
                            hospitalId,
                            sampleId: sample._id,
                            barcode: sample.barcode,
                            previousStatus: prevSampleStatus,
                            newStatus: 'PROCESSING_COMPLETED',
                            action: 'BENCH_RESULTS_PUSHED',
                            performedBy: req.user._id,
                            performedByName: req.user.name || 'Technician',
                            locationId: sample.currentLocationId,
                            details: { analyzerName: cleanAnalyzer, reagentLotNumber: cleanLot, resultId: result._id }
                        }).catch(() => {});
                    }
                }
            } catch (sampleErr) {
                console.warn('[results] sample completion sync warning:', sampleErr.message);
            }
        }

        await LabOrder.updateOne({ _id: result.orderId, hospitalId }, { $set: { status: 'In Progress' } }).catch(() => {});

        // Sync pending-review LabReport so Pathologist Workstation displays the pushed requisition immediately
        let linkedReport = null;
        try {
            linkedReport = await upsertFinalizedLabReportForOrder(result, req.user, hospitalId, {
                targetReportStatus: 'UNDER_REVIEW'
            });
        } catch (repErr) {
            console.warn('[results] sync UNDER_REVIEW LabReport warning:', repErr.message);
        }

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: 'SUBMITTED',
            action: 'SUBMITTED_FOR_VERIFICATION',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: {
                hasAbnormal,
                hasCritical,
                criticalAlertCount: criticalAlertsToCreate.length,
                analyzerName: cleanAnalyzer,
                reagentLotNumber: cleanLot,
                reportNumber: linkedReport?.reportNumber || null
            }
        });

        res.json({
            success: true,
            message: 'Results saved and pushed to Pathologist verification queue' + (hasCritical ? ' (CRITICAL VALUE ALERT TRIGGERED)' : ''),
            result,
            linkedReport: linkedReport ? {
                _id: linkedReport._id,
                reportNumber: linkedReport.reportNumber,
                reportStatus: linkedReport.reportStatus
            } : null
        });
    } catch (error) {
        console.error('[results] submit error:', error);
        res.status(500).json({ success: false, message: 'Failed to submit results: ' + error.message });
    }
});

// =========================================================================
// 4. PATHOLOGIST VERIFICATION WORKSTATION APIS
// =========================================================================

/**
 * GET /api/lab/results/workstation
 * Unified Consultant Pathologist Diagnostic Workstation feed (strictly tenant-isolated).
 * Returns live database KPIs (Pending Review, Awaiting Release, Rejected, Released, Avg Review TAT)
 * and unified Order/Report rows linking LabReport + LabTestResult records.
 */
router.get('/workstation', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        if (!hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital tenant context required' });
        }

        const {
            tab = 'actionable',
            search = '',
            department = '',
            priority = '',
            abnormalOnly = '',
            criticalOnly = ''
        } = req.query;

        const [allReports, activeResults] = await Promise.all([
            LabReport.find({
                hospitalId,
                reportStatus: { $in: ['GENERATED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'RELEASED', 'AMENDMENT_PENDING'] }
            }).sort({ updatedAt: -1, createdAt: -1 }).limit(300).lean(),
            LabTestResult.find({
                hospitalId,
                resultStatus: { $in: ['SUBMITTED', 'UNDER_REVIEW', 'REJECTED', 'CORRECTION_REQUESTED', 'VERIFIED'] }
            }).sort({ submittedAt: -1, updatedAt: -1 }).limit(400).lean()
        ]);

        const resultsByOrder = new Map();
        const resultById = new Map();
        activeResults.forEach((r) => {
            resultById.set(String(r._id), r);
            if (r.orderId) {
                const key = String(r.orderId);
                if (!resultsByOrder.has(key)) resultsByOrder.set(key, []);
                resultsByOrder.get(key).push(r);
            }
        });

        const coveredOrderIds = new Set();
        const unifiedRows = [];

        allReports.forEach((rep) => {
            if (rep.orderId) coveredOrderIds.add(String(rep.orderId));
            const orderResList = rep.orderId ? (resultsByOrder.get(String(rep.orderId)) || []) : [];
            const testObjs = Array.isArray(rep.tests) ? rep.tests : [];
            const firstTest = testObjs[0] || {};
            const liveFirstResult = (firstTest.testResultId && resultById.get(String(firstTest.testResultId)))
                || orderResList[0]
                || null;

            const hasCritical = testObjs.some((t) => Boolean(t.hasCriticalParameters))
                || orderResList.some((r) => Boolean(r.hasCriticalParameters))
                || rep.reportType === 'CRITICAL';
            const hasAbnormal = testObjs.some((t) => Boolean(t.hasAbnormalParameters))
                || orderResList.some((r) => Boolean(r.hasAbnormalParameters));

            const panelNames = testObjs.map((t) => t.testCode || t.testName).filter(Boolean);
            const fullPanelTitle = panelNames.length > 0
                ? panelNames.join(' • ')
                : (orderResList.map((r) => r.testCode || r.testName).filter(Boolean).join(' • ') || rep.department || 'Diagnostic Panel');

            const benchSummary = liveFirstResult?.benchNotes
                || firstTest.benchNotes
                || firstTest.overallRemarks
                || liveFirstResult?.overallRemarks
                || rep.overallInterpretation
                || '';

            unifiedRows.push({
                _id: rep._id,
                reportId: rep._id,
                reportNumber: rep.reportNumber,
                orderId: rep.orderId,
                orderNumber: rep.orderNumber || liveFirstResult?.orderNumber || 'N/A',
                patientSnapshot: {
                    ...(rep.patientSnapshot || {}),
                    mrn: rep.patientSnapshot?.mrn || rep.patientSnapshot?.uhid || ''
                },
                department: rep.department || firstTest.department || 'General Pathology',
                diagnosticPanel: fullPanelTitle,
                tests: testObjs,
                primaryResultId: liveFirstResult?._id || firstTest.testResultId || null,
                resultIds: testObjs.map((t) => t.testResultId).filter(Boolean),
                clinicalResultState: hasCritical ? 'CRITICAL PANIC' : (hasAbnormal ? 'OUT OF RANGE' : 'NORMAL LIMITS'),
                hasCriticalParameters: hasCritical,
                hasAbnormalParameters: hasAbnormal,
                benchSummary,
                clinicalFindings: liveFirstResult?.clinicalFindings || rep.overallInterpretation || rep.clinicalNotes || '',
                qualityNotes: liveFirstResult?.qualityNotes || rep.qualityNotes || '',
                rejectionReason: rep.rejectionReason || liveFirstResult?.rejectionReason || '',
                reportStatus: rep.reportStatus,
                priority: liveFirstResult?.priority || (rep.reportType === 'STAT' ? 'STAT' : rep.reportType === 'URGENT' ? 'Urgent' : 'Routine'),
                draftedByName: rep.generatedByName || liveFirstResult?.submittedByName || liveFirstResult?.enteredByName || 'Lab Technician',
                analyzerName: liveFirstResult?.analyzerName || firstTest.analyzerName || '',
                reagentLotNumber: liveFirstResult?.reagentLotNumber || firstTest.reagentLotNumber || '',
                submittedAt: liveFirstResult?.submittedAt || rep.generatedAt || rep.createdAt,
                generatedAt: rep.generatedAt || liveFirstResult?.submittedAt || rep.createdAt,
                approvedByName: rep.approvedByName || '',
                approvedAt: rep.approvedAt || null,
                releasedByName: rep.releasedByName || '',
                releasedAt: rep.releasedAt || null,
                revisionNumber: rep.revisionNumber || 1,
                updatedAt: rep.updatedAt || rep.createdAt
            });
        });

        // Include any legacy/orphan submitted or rejected LabTestResults that don't yet have a LabReport doc
        const orphanByOrder = new Map();
        activeResults.forEach((r) => {
            if (!['SUBMITTED', 'UNDER_REVIEW', 'REJECTED', 'CORRECTION_REQUESTED'].includes(r.resultStatus)) return;
            const ok = r.orderId ? String(r.orderId) : String(r._id);
            if (coveredOrderIds.has(ok)) return;
            if (!orphanByOrder.has(ok)) orphanByOrder.set(ok, []);
            orphanByOrder.get(ok).push(r);
        });

        orphanByOrder.forEach((group) => {
            const first = group[0];
            const mappedStatus = first.resultStatus === 'REJECTED' ? 'REJECTED' : 'UNDER_REVIEW';
            const hasCritical = group.some((r) => Boolean(r.hasCriticalParameters));
            const hasAbnormal = group.some((r) => Boolean(r.hasAbnormalParameters));
            unifiedRows.push({
                _id: `res_${first._id}`,
                reportId: null,
                reportNumber: `PENDING-${first.orderNumber || String(first._id).slice(-6).toUpperCase()}`,
                orderId: first.orderId,
                orderNumber: first.orderNumber || 'N/A',
                patientSnapshot: {
                    ...(first.patientSnapshot || {}),
                    mrn: first.patientSnapshot?.mrn || first.patientSnapshot?.uhid || ''
                },
                department: first.department || 'General Pathology',
                diagnosticPanel: group.map((r) => r.testCode || r.testName).filter(Boolean).join(' • '),
                tests: group.map((r) => ({
                    testResultId: r._id,
                    testId: r.testId,
                    testCode: r.testCode,
                    testName: r.testName,
                    department: r.department,
                    barcode: r.barcode,
                    parameters: r.resultParameters || [],
                    hasAbnormalParameters: r.hasAbnormalParameters,
                    hasCriticalParameters: r.hasCriticalParameters,
                    overallRemarks: r.overallRemarks || '',
                    analyzerName: r.analyzerName || '',
                    reagentLotNumber: r.reagentLotNumber || '',
                    benchNotes: r.benchNotes || ''
                })),
                primaryResultId: first._id,
                resultIds: group.map((r) => r._id),
                clinicalResultState: hasCritical ? 'CRITICAL PANIC' : (hasAbnormal ? 'OUT OF RANGE' : 'NORMAL LIMITS'),
                hasCriticalParameters: hasCritical,
                hasAbnormalParameters: hasAbnormal,
                benchSummary: first.benchNotes || first.overallRemarks || '',
                clinicalFindings: first.clinicalFindings || '',
                qualityNotes: first.qualityNotes || '',
                rejectionReason: first.rejectionReason || '',
                reportStatus: mappedStatus,
                priority: first.priority || 'Routine',
                draftedByName: first.submittedByName || first.enteredByName || 'Lab Technician',
                analyzerName: first.analyzerName || '',
                reagentLotNumber: first.reagentLotNumber || '',
                submittedAt: first.submittedAt || first.updatedAt,
                generatedAt: first.submittedAt || first.createdAt,
                approvedByName: '',
                approvedAt: null,
                releasedByName: '',
                releasedAt: null,
                revisionNumber: first.revisionNumber || 1,
                updatedAt: first.updatedAt || first.createdAt
            });
        });

        // Compute KPIs across all tenant workstation rows before tab filtering
        const pendingRows = unifiedRows.filter((r) => ['GENERATED', 'UNDER_REVIEW'].includes(r.reportStatus));
        const awaitingReleaseRows = unifiedRows.filter((r) => r.reportStatus === 'APPROVED');
        const rejectedRows = unifiedRows.filter((r) => r.reportStatus === 'REJECTED');
        const releasedRows = unifiedRows.filter((r) => r.reportStatus === 'RELEASED');
        const actionableRows = unifiedRows.filter((r) => ['GENERATED', 'UNDER_REVIEW', 'APPROVED'].includes(r.reportStatus));

        // Average Review TAT from generatedAt -> approvedAt across reviewed/released reports
        let tatSumMs = 0;
        let tatCount = 0;
        unifiedRows.forEach((r) => {
            if (r.approvedAt && r.generatedAt) {
                const diff = new Date(r.approvedAt).getTime() - new Date(r.generatedAt).getTime();
                if (diff >= 0 && Number.isFinite(diff)) {
                    tatSumMs += diff;
                    tatCount += 1;
                }
            }
        });
        let avgReviewTatDisplay = 'N/A';
        let avgReviewTatMinutes = null;
        if (tatCount > 0) {
            const avgMin = Math.round(tatSumMs / tatCount / 60000);
            avgReviewTatMinutes = avgMin;
            avgReviewTatDisplay = avgMin >= 60 ? `${(avgMin / 60).toFixed(1)}h` : `${avgMin}m`;
        }

        // Filter rows for active tab & search filters
        let filtered = unifiedRows;
        if (tab === 'actionable') filtered = actionableRows;
        else if (tab === 'pending') filtered = pendingRows;
        else if (tab === 'approved') filtered = awaitingReleaseRows;
        else if (tab === 'rejected') filtered = rejectedRows;
        else if (tab === 'released') filtered = releasedRows;

        if (department) {
            filtered = filtered.filter((r) => String(r.department || '').toLowerCase() === String(department).toLowerCase());
        }
        if (priority) {
            filtered = filtered.filter((r) => String(r.priority || '').toLowerCase() === String(priority).toLowerCase());
        }
        if (abnormalOnly === 'true') {
            filtered = filtered.filter((r) => r.hasAbnormalParameters);
        }
        if (criticalOnly === 'true') {
            filtered = filtered.filter((r) => r.hasCriticalParameters);
        }
        if (search && String(search).trim()) {
            const q = String(search).trim().toLowerCase();
            filtered = filtered.filter((r) => (
                String(r.orderNumber || '').toLowerCase().includes(q)
                || String(r.reportNumber || '').toLowerCase().includes(q)
                || String(r.patientSnapshot?.name || '').toLowerCase().includes(q)
                || String(r.patientSnapshot?.mrn || '').toLowerCase().includes(q)
                || String(r.patientSnapshot?.uhid || '').toLowerCase().includes(q)
                || String(r.diagnosticPanel || '').toLowerCase().includes(q)
            ));
        }

        // Order: Urgent/STAT + Critical + Pending Sign-Off first, then Approved, then Released/Rejected by latest date
        const statusRank = { UNDER_REVIEW: 0, GENERATED: 0, APPROVED: 1, REJECTED: 2, AMENDMENT_PENDING: 2, RELEASED: 3 };
        const priorityRank = { STAT: 0, Urgent: 1, Routine: 2 };
        filtered.sort((a, b) => {
            const sr = (statusRank[a.reportStatus] ?? 9) - (statusRank[b.reportStatus] ?? 9);
            if (sr !== 0) return sr;
            if (a.hasCriticalParameters !== b.hasCriticalParameters) return a.hasCriticalParameters ? -1 : 1;
            const pr = (priorityRank[a.priority] ?? 2) - (priorityRank[b.priority] ?? 2);
            if (pr !== 0) return pr;
            return new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0);
        });

        res.json({
            success: true,
            kpis: {
                pendingReview: pendingRows.length,
                awaitingRelease: awaitingReleaseRows.length,
                rejected: rejectedRows.length,
                released: releasedRows.length,
                actionable: actionableRows.length,
                total: unifiedRows.length,
                avgReviewTatMinutes,
                avgReviewTatDisplay
            },
            reports: filtered,
            total: filtered.length
        });
    } catch (error) {
        console.error('[results] workstation error:', error);
        res.status(500).json({ success: false, message: 'Failed to load Pathologist workstation: ' + error.message });
    }
});

/**
 * GET /api/lab/results/verification-queue
 * Lists results strictly eligible for Pathologist review (SUBMITTED & UNDER_REVIEW).
 */
router.get('/verification-queue', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const { search = '', department = '', priority = '', abnormalOnly = '', criticalOnly = '', status = '' } = req.query;

        const eligibleStatuses = ['SUBMITTED', 'UNDER_REVIEW'];
        const query = {
            hospitalId,
            resultStatus: (status && eligibleStatuses.includes(status))
                ? status
                : { $in: eligibleStatuses }
        };

        if (department) query.department = department;
        if (priority) query.priority = priority;
        if (abnormalOnly === 'true') query.hasAbnormalParameters = true;
        if (criticalOnly === 'true') query.hasCriticalParameters = true;

        if (search) {
            const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            query.$or = [
                { barcode: regex },
                { orderNumber: regex },
                { testCode: regex },
                { testName: regex },
                { 'patientSnapshot.name': regex },
                { 'patientSnapshot.uhid': regex }
            ];
        }

        const queue = await LabTestResult.find(query)
            .sort({ hasCriticalParameters: -1, priority: -1, submittedAt: -1, updatedAt: -1 })
            .limit(100)
            .lean();

        const normalizedQueue = queue.map((r) => ({
            ...r,
            patientSnapshot: {
                ...(r.patientSnapshot || {}),
                mrn: r.patientSnapshot?.mrn || r.patientSnapshot?.uhid || ''
            }
        }));

        res.json({
            success: true,
            total: normalizedQueue.length,
            queue: normalizedQueue
        });
    } catch (error) {
        console.error('[results] verification-queue error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch verification queue: ' + error.message });
    }
});

/**
 * POST /api/lab/results/:id/start-review
 * Marks a SUBMITTED result as UNDER_REVIEW when opened by an authorized Pathologist.
 */
router.post('/:id/start-review', verifyToken, verifyResultAccess, verifyVerificationPermission, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId;

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'SUBMITTED') {
            result.resultStatus = 'UNDER_REVIEW';
            result.reviewedBy = req.user._id;
            result.reviewedByName = req.user.name || 'Pathologist';
            result.reviewedAt = new Date();
            await result.save();

            await logResultHistory({
                hospitalId,
                resultId: result._id,
                orderId: result.orderId,
                testId: result.testId,
                testCode: result.testCode,
                previousStatus: 'SUBMITTED',
                newStatus: 'UNDER_REVIEW',
                action: 'REVIEW_STARTED',
                revisionNumber: result.revisionNumber,
                user: req.user,
                details: { reviewedBy: req.user.name }
            });
        }

        res.json({ success: true, result });
    } catch (error) {
        console.error('[results] start-review error:', error);
        res.status(500).json({ success: false, message: 'Failed to update review state: ' + error.message });
    }
});

/**
 * POST /api/lab/results/:id/verify
 * Pathologist approves and locks clinical result.
 */
router.post('/:id/verify', verifyToken, verifyResultAccess, verifyVerificationPermission, async (req, res) => {
    try {
        const { id } = req.params;
        const {
            parameters,
            clinicalFindings = '',
            qualityNotes = '',
            overallRemarks = '',
            clinicalNotes,
            authorizationConfirmed = true
        } = req.body;
        const hospitalId = req.hospitalId;

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        const eligibleStatuses = ['SUBMITTED', 'UNDER_REVIEW'];
        if (!eligibleStatuses.includes(result.resultStatus)) {
            return res.status(400).json({
                success: false,
                message: `Cannot verify result in status "${result.resultStatus}". Result must be SUBMITTED or UNDER_REVIEW.`
            });
        }

        // Strict Technician / Pathologist Self-Approval Guard (Technician cannot approve own results; Admin override only)
        const roleData = req.user._roleData;
        const roleName = String(roleData?.name || req.user.role || '').toLowerCase();
        const perms = roleData?.permissions || [];
        const isAdmin = perms.includes('*') || roleName.includes('admin') || roleName === 'superadmin';

        const enteredSameUser = result.enteredBy && String(result.enteredBy) === String(req.user._id);
        const submittedSameUser = result.submittedBy && String(result.submittedBy) === String(req.user._id);
        if ((enteredSameUser || submittedSameUser) && !isAdmin) {
            return res.status(403).json({
                success: false,
                message: 'Clinical Safety Violation: The user who entered or submitted this result cannot verify their own results. Independent pathologist sign-off is mandatory.'
            });
        }

        const effectiveClinicalFindings = String(clinicalFindings || overallRemarks || result.clinicalFindings || result.benchNotes || result.overallRemarks || '').trim();
        if (!effectiveClinicalFindings) {
            return res.status(400).json({
                success: false,
                message: 'Pathologist Clinical Findings & Interpretation is required before approving and signing.'
            });
        }
        if (authorizationConfirmed === false) {
            return res.status(400).json({
                success: false,
                message: 'Consultant Pathologist Authorization confirmation is required before signing.'
            });
        }

        // If Pathologist edited parameters during review, re-evaluate & snapshot immutably before finalization
        if (Array.isArray(parameters) && parameters.length > 0) {
            const masterTest = await LabTest.findById(result.testId).lean();
            const masterParamMap = {};
            if (masterTest && Array.isArray(masterTest.parameters)) {
                masterTest.parameters.forEach(p => {
                    masterParamMap[String(p._id)] = p;
                    if (p.parameterCode) masterParamMap[p.parameterCode] = p;
                });
            }

            let hasAbnormal = false;
            let hasCritical = false;

            const finalizedParams = [];
            for (let idx = 0; idx < parameters.length; idx++) {
                const inP = parameters[idx];
                const masterDef = masterParamMap[String(inP.parameterId)] || masterParamMap[inP.parameterCode] || inP;

                if (inP.isRequired !== false && masterDef.isRequired !== false) {
                    if (inP.enteredValue == null || String(inP.enteredValue).trim() === '') {
                        return res.status(400).json({
                            success: false,
                            message: `Parameter "${inP.parameterName}" is required before finalizing the report.`
                        });
                    }
                }

                const evaluated = evaluateParameter({
                    parameter: masterDef,
                    enteredValue: inP.enteredValue,
                    patient: result.patientSnapshot
                });

                if (isTrulyAbnormalFlag(evaluated.abnormalFlag)) hasAbnormal = true;
                if (evaluated.criticalFlag) hasCritical = true;

                const rt = deriveResultType({ ...masterDef, ...inP });
                finalizedParams.push({
                    parameterId: inP.parameterId || masterDef._id,
                    parameterName: inP.parameterName || masterDef.parameterName,
                    parameterCode: inP.parameterCode || masterDef.parameterCode || '',
                    dataType: inP.dataType || masterDef.dataType || 'Numeric',
                    resultType: rt,
                    decimalPlaces: inP.decimalPlaces != null ? inP.decimalPlaces : (masterDef.decimalPlaces || 0),
                    enteredValue: evaluated.enteredValue,
                    numericValue: evaluated.numericValue,
                    unit: inP.unit || masterDef.unit || '',
                    referenceRangeSnapshot: evaluated.referenceRangeSnapshot || inP.referenceRangeSnapshot || {},
                    referenceRangeText: evaluated.referenceRangeText || inP.referenceRangeText || 'Not Configured',
                    rangeWarning: evaluated.rangeWarning || '',
                    abnormalFlag: evaluated.abnormalFlag,
                    criticalFlag: evaluated.criticalFlag,
                    remarks: inP.remarks || '',
                    displayOrder: inP.displayOrder || (idx + 1),
                    isRequired: inP.isRequired !== false,
                    choices: deriveChoices({ ...masterDef, ...inP }, rt)
                });
            }

            result.resultParameters = finalizedParams;
            result.hasAbnormalParameters = hasAbnormal;
            result.hasCriticalParameters = hasCritical;
        }

        // Verify all required stored analytes are filled even if parameters array wasn't re-posted
        for (const p of (result.resultParameters || [])) {
            if (p.isRequired !== false && (p.enteredValue == null || String(p.enteredValue).trim() === '')) {
                return res.status(400).json({
                    success: false,
                    message: `Parameter "${p.parameterName}" is missing a recorded result and cannot be signed off.`
                });
            }
        }

        const cleanQualityNotes = String(qualityNotes || clinicalNotes || result.qualityNotes || '').trim();
        const prevStatus = result.resultStatus;
        result.resultStatus = 'VERIFIED';
        result.verifiedBy = req.user._id;
        result.verifiedByName = req.user.name || 'Pathologist';
        result.verifiedAt = new Date();
        result.clinicalFindings = effectiveClinicalFindings;
        result.qualityNotes = cleanQualityNotes;
        result.overallRemarks = effectiveClinicalFindings;
        result.clinicalNotes = cleanQualityNotes || (clinicalNotes !== undefined ? clinicalNotes : result.clinicalNotes);

        await result.save();

        const orderResults = await LabTestResult.find({ hospitalId, orderId: result.orderId });
        const allVerified = orderResults.every(r => r.resultStatus === 'VERIFIED');

        // Sign & lock report in APPROVED status (Awaiting Release) — official Release step marks RELEASED & completes order
        let linkedReport = null;
        try {
            linkedReport = await upsertFinalizedLabReportForOrder(result, req.user, hospitalId, {
                targetReportStatus: 'APPROVED',
                clinicalFindings: effectiveClinicalFindings,
                qualityNotes: cleanQualityNotes
            });
        } catch (repErr) {
            console.error('[results] approve report sync warning:', repErr);
        }

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: 'VERIFIED',
            action: 'RESULT_VERIFIED',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: {
                verifiedBy: req.user.name,
                allOrderTestsCompleted: allVerified,
                reportNumber: linkedReport?.reportNumber || null,
                reportStatus: linkedReport?.reportStatus || 'APPROVED'
            }
        });

        res.json({
            success: true,
            message: 'Diagnostic report approved & signed (now Awaiting Release)',
            result,
            linkedReport: linkedReport
                ? {
                    _id: linkedReport._id,
                    reportNumber: linkedReport.reportNumber,
                    reportStatus: linkedReport.reportStatus,
                    revisionNumber: linkedReport.revisionNumber
                }
                : null
        });
    } catch (error) {
        console.error('[results] verify error:', error);
        res.status(500).json({ success: false, message: 'Failed to verify result: ' + error.message });
    }
});

/**
 * POST /api/lab/results/:id/reject
 * Pathologist rejects result with mandatory reason.
 */
router.post('/:id/reject', verifyToken, verifyResultAccess, verifyVerificationPermission, async (req, res) => {
    try {
        const { id } = req.params;
        const { rejectionReason, notes = '' } = req.body;
        const hospitalId = req.hospitalId;

        if (!rejectionReason || !rejectionReason.trim()) {
            return res.status(400).json({ success: false, message: 'Mandatory clinical rejection reason is required' });
        }

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'VERIFIED') {
            return res.status(400).json({
                success: false,
                message: 'Verified results are immutable and cannot be directly rejected. Create an audited amendment instead.'
            });
        }

        const prevStatus = result.resultStatus;
        result.resultStatus = 'REJECTED';
        result.rejectionReason = rejectionReason.trim();
        result.rejectedBy = req.user._id;
        result.rejectedByName = req.user.name || 'Pathologist';
        result.rejectedAt = new Date();
        if (notes) result.clinicalNotes = `${result.clinicalNotes} | Rejection Note: ${notes}`.trim();

        await result.save();

        // Synchronize non-released LabReport to REJECTED so Pathologist & Bench stay consistent
        if (result.orderId) {
            try {
                const rep = await LabReport.findOne({
                    hospitalId,
                    orderId: result.orderId,
                    reportStatus: { $nin: ['CANCELLED', 'SUPERSEDED', 'RELEASED'] }
                });
                if (rep) {
                    rep.reportStatus = 'REJECTED';
                    rep.rejectionReason = rejectionReason.trim();
                    rep.rejectedBy = req.user._id;
                    rep.rejectedByName = req.user.name || 'Pathologist';
                    rep.rejectedAt = new Date();
                    rep.auditHistory.push({
                        action: 'REJECTED',
                        performedBy: req.user._id,
                        performedByName: req.user.name || 'Pathologist',
                        timestamp: new Date(),
                        details: { reason: rejectionReason.trim(), testCode: result.testCode }
                    });
                    await rep.save();
                }
            } catch (repErr) {
                console.warn('[results] sync rejected report warning:', repErr.message);
            }
        }

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: 'REJECTED',
            action: 'RESULT_REJECTED',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: { rejectionReason, notes }
        });

        res.json({
            success: true,
            message: 'Result rejected and returned with audit reason',
            result
        });
    } catch (error) {
        console.error('[results] reject error:', error);
        res.status(500).json({ success: false, message: 'Failed to reject result: ' + error.message });
    }
});

/**
 * POST /api/lab/results/:id/request-correction
 * Pathologist requests technician correction with review notes.
 */
router.post('/:id/request-correction', verifyToken, verifyResultAccess, verifyVerificationPermission, async (req, res) => {
    try {
        const { id } = req.params;
        const { correctionReason, notes = '' } = req.body;
        const hospitalId = req.hospitalId;

        if (!correctionReason || !correctionReason.trim()) {
            return res.status(400).json({ success: false, message: 'Mandatory correction instructions are required' });
        }

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'VERIFIED') {
            return res.status(400).json({
                success: false,
                message: 'Verified results are immutable. Create an audited amendment to revise verified findings.'
            });
        }

        const prevStatus = result.resultStatus;
        result.resultStatus = 'CORRECTION_REQUESTED';
        result.correctionReason = correctionReason.trim();
        result.correctionRequestedBy = req.user._id;
        result.correctionRequestedByName = req.user.name || 'Pathologist';
        result.correctionRequestedAt = new Date();
        if (notes) result.clinicalNotes = `${result.clinicalNotes} | Correction Notes: ${notes}`.trim();

        await result.save();

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: 'CORRECTION_REQUESTED',
            action: 'CORRECTION_REQUESTED',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: { correctionReason, notes }
        });

        res.json({
            success: true,
            message: 'Correction requested and assigned back to laboratory bench',
            result
        });
    } catch (error) {
        console.error('[results] request-correction error:', error);
        res.status(500).json({ success: false, message: 'Failed to request correction: ' + error.message });
    }
});

// =========================================================================
// 5. AMENDMENT & REVISION WORKFLOW
// =========================================================================

/**
 * POST /api/lab/results/:id/amendment
 * Creates a formal audited revision of a result (e.g. for correction or post-verification amendment).
 */
router.post('/:id/amendment', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason, parameters = [] } = req.body;
        const hospitalId = req.hospitalId;

        if (!reason || !reason.trim()) {
            return res.status(400).json({ success: false, message: 'Mandatory clinical reason is required for result revision/amendment' });
        }

        const result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        if (result.resultStatus === 'VERIFIED') {
            const roleData = req.user._roleData;
            const roleName = String(roleData?.name || req.user.role || '').toLowerCase();
            const perms = roleData?.permissions || [];
            const canAmendVerified = perms.includes('*') || roleName.includes('admin') || roleName.includes('pathologist') || perms.includes('results:verify');
            if (!canAmendVerified) {
                return res.status(403).json({
                    success: false,
                    message: 'Only an authorized Pathologist or Laboratory Administrator can initiate an amendment on a verified result.'
                });
            }
        }

        // Snapshot current parameters into correctionHistory
        result.correctionHistory.push({
            revisionNumber: result.revisionNumber,
            previousParameters: result.resultParameters,
            reason: reason.trim(),
            changedBy: req.user._id,
            changedByName: req.user.name || 'Staff',
            changedAt: new Date()
        });

        result.revisionNumber += 1;

        // Re-evaluate parameters if supplied
        if (parameters && parameters.length > 0) {
            const masterTest = await LabTest.findById(result.testId).lean();
            const masterParamMap = {};
            if (masterTest && Array.isArray(masterTest.parameters)) {
                masterTest.parameters.forEach(p => { masterParamMap[String(p._id)] = p; });
            }

            let hasAbnormal = false;
            let hasCritical = false;

            result.resultParameters = parameters.map((p, idx) => {
                const masterDef = masterParamMap[String(p.parameterId)] || p;
                const evaluated = evaluateParameter({
                    parameter: masterDef,
                    enteredValue: p.enteredValue,
                    patient: result.patientSnapshot
                });

                if (evaluated.abnormalFlag && evaluated.abnormalFlag !== 'NORMAL' && evaluated.abnormalFlag !== 'NOT_APPLICABLE') {
                    hasAbnormal = true;
                }
                if (evaluated.criticalFlag) hasCritical = true;

                return {
                    parameterId: p.parameterId,
                    parameterName: p.parameterName,
                    parameterCode: p.parameterCode || '',
                    dataType: p.dataType || 'Numeric',
                    decimalPlaces: p.decimalPlaces != null ? p.decimalPlaces : 0,
                    enteredValue: evaluated.enteredValue,
                    numericValue: evaluated.numericValue,
                    unit: p.unit || '',
                    referenceRangeSnapshot: evaluated.referenceRangeSnapshot || {},
                    referenceRangeText: evaluated.referenceRangeText || 'Not Configured',
                    abnormalFlag: evaluated.abnormalFlag,
                    criticalFlag: evaluated.criticalFlag,
                    remarks: p.remarks || '',
                    displayOrder: p.displayOrder || (idx + 1),
                    isRequired: p.isRequired !== false,
                    choices: p.choices || []
                };
            });

            result.hasAbnormalParameters = hasAbnormal;
            result.hasCriticalParameters = hasCritical;
        }

        const prevStatus = result.resultStatus;
        const roleDataAm = req.user._roleData;
        const roleNameAm = String(roleDataAm?.name || req.user.role || '').toLowerCase();
        const permsAm = roleDataAm?.permissions || [];
        const isPathologistInitiated = permsAm.includes('*') || roleNameAm.includes('admin') || roleNameAm.includes('pathologist') || permsAm.includes('results:verify');

        result.resultStatus = isPathologistInitiated ? 'UNDER_REVIEW' : 'DRAFT';
        if (isPathologistInitiated) {
            result.reviewedBy = req.user._id;
            result.reviewedByName = req.user.name || 'Pathologist';
            result.reviewedAt = new Date();
        } else {
            result.enteredBy = req.user._id;
            result.enteredByName = req.user.name;
            result.enteredAt = new Date();
        }

        await result.save();

        // Preserve previously finalized LabReport in audit trail by marking SUPERSEDED instead of silently overwriting
        if (prevStatus === 'VERIFIED' && result.orderId) {
            await LabReport.updateMany(
                {
                    hospitalId,
                    orderId: result.orderId,
                    reportStatus: 'RELEASED'
                },
                {
                    $set: {
                        reportStatus: 'SUPERSEDED',
                        supersededAt: new Date(),
                        amendmentReason: reason.trim(),
                        amendedBy: req.user._id,
                        amendedByName: req.user.name || 'Pathologist',
                        amendedAt: new Date()
                    },
                    $push: {
                        auditHistory: {
                            action: 'AMENDED',
                            performedBy: req.user._id,
                            performedByName: req.user.name || 'Pathologist',
                            timestamp: new Date(),
                            details: { reason: reason.trim(), newResultRevision: result.revisionNumber }
                        }
                    }
                }
            ).catch(() => {});
        }

        await logResultHistory({
            hospitalId,
            resultId: result._id,
            orderId: result.orderId,
            testId: result.testId,
            testCode: result.testCode,
            previousStatus: prevStatus,
            newStatus: 'DRAFT',
            action: 'AMENDMENT_CREATED',
            revisionNumber: result.revisionNumber,
            user: req.user,
            details: { reason, newRevision: result.revisionNumber }
        });

        res.json({
            success: true,
            message: `Result amended to Revision ${result.revisionNumber}. Ready for technician editing and resubmission.`,
            result
        });
    } catch (error) {
        console.error('[results] amendment error:', error);
        res.status(500).json({ success: false, message: 'Failed to create amendment: ' + error.message });
    }
});

/**
 * GET /api/lab/results/:id/history
 * Complete audit timeline of a specific test result.
 */
router.get('/:id/history', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId;

        const [result, auditLogs] = await Promise.all([
            LabTestResult.findOne({ _id: id, hospitalId }).select('revisionNumber correctionHistory testName orderNumber barcode').lean(),
            LabResultHistory.find({ hospitalId, resultId: id }).sort({ timestamp: -1 }).lean()
        ]);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Result not found' });
        }

        res.json({
            success: true,
            revisionNumber: result.revisionNumber,
            correctionHistory: result.correctionHistory || [],
            auditLogs
        });
    } catch (error) {
        console.error('[results] history error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch result history: ' + error.message });
    }
});

// =========================================================================
// 6. CRITICAL RESULT ALERTS APIS
// =========================================================================

/**
 * GET /api/lab/results/critical-alerts
 * Lists internal critical value alerts.
 */
router.get('/critical-alerts', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const { alertStatus = '', department = '' } = req.query;

        const query = { hospitalId };
        if (alertStatus) query.alertStatus = alertStatus;
        if (department) query.department = department;

        const alerts = await LabCriticalAlert.find(query)
            .sort({ detectedAt: -1 })
            .limit(100)
            .lean();

        res.json({
            success: true,
            total: alerts.length,
            alerts
        });
    } catch (error) {
        console.error('[results] critical alerts error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch critical alerts: ' + error.message });
    }
});

/**
 * POST /api/lab/results/critical-alerts/:id/acknowledge
 * Acknowledges clinical critical alert with clinician notification audit.
 */
router.post('/critical-alerts/:id/acknowledge', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { actionTaken = 'Attending clinician notified by telephone', notes = '' } = req.body;
        const hospitalId = req.hospitalId;

        const alert = await LabCriticalAlert.findOne({ _id: id, hospitalId });
        if (!alert) {
            return res.status(404).json({ success: false, message: 'Critical alert not found' });
        }

        alert.alertStatus = 'ACKNOWLEDGED';
        alert.acknowledgedBy = req.user._id;
        alert.acknowledgedByName = req.user.name || 'Authorized Staff';
        alert.acknowledgedAt = new Date();
        alert.actionTaken = actionTaken;
        if (notes) alert.notes = notes;

        await alert.save();

        res.json({
            success: true,
            message: 'Critical value alert acknowledged and audit logged',
            alert
        });
    } catch (error) {
        console.error('[results] acknowledge alert error:', error);
        res.status(500).json({ success: false, message: 'Failed to acknowledge alert: ' + error.message });
    }
});

/**
 * POST /api/lab/results/critical-alerts/:id/escalate
 * Escalates unacknowledged critical alert.
 */
router.post('/critical-alerts/:id/escalate', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { notes = 'Escalated to Head of Department / Lab Director' } = req.body;
        const hospitalId = req.hospitalId;

        const alert = await LabCriticalAlert.findOne({ _id: id, hospitalId });
        if (!alert) {
            return res.status(404).json({ success: false, message: 'Critical alert not found' });
        }

        alert.alertStatus = 'ESCALATED';
        alert.escalatedBy = req.user._id;
        alert.escalatedByName = req.user.name || 'Lab Staff';
        alert.escalatedAt = new Date();
        alert.notes = notes;

        await alert.save();

        res.json({
            success: true,
            message: 'Critical value alert successfully escalated',
            alert
        });
    } catch (error) {
        console.error('[results] escalate alert error:', error);
        res.status(500).json({ success: false, message: 'Failed to escalate alert: ' + error.message });
    }
});

// =========================================================================
// 7. RESULT DASHBOARD & DEPARTMENT AGGREGATIONS
// =========================================================================

/**
 * GET /api/lab/results/dashboard
 * Aggregated live metrics across result & pathologist verification workflow.
 */
router.get('/dashboard', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const matchFilter = (hospitalId && mongoose.Types.ObjectId.isValid(hospitalId))
            ? { hospitalId: new mongoose.Types.ObjectId(hospitalId) }
            : (hospitalId ? { hospitalId } : {});

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const [counts, verifiedTodayCount, pendingCriticalAlerts, totalCriticalAlerts] = await Promise.all([
            LabTestResult.aggregate([
                { $match: matchFilter },
                { $group: { _id: '$resultStatus', count: { $sum: 1 } } }
            ]),
            LabTestResult.countDocuments({
                ...(hospitalId ? { hospitalId } : {}),
                resultStatus: 'VERIFIED',
                verifiedAt: { $gte: todayStart }
            }),
            LabCriticalAlert.countDocuments({ ...(hospitalId ? { hospitalId } : {}), alertStatus: 'PENDING' }),
            LabCriticalAlert.countDocuments({ ...(hospitalId ? { hospitalId } : {}) })
        ]);

        const stats = {
            pending: 0,
            draft: 0,
            submitted: 0,
            underReview: 0,
            correctionRequested: 0,
            rejected: 0,
            verified: 0,
            verifiedToday: verifiedTodayCount,
            total: 0
        };

        counts.forEach((c) => {
            stats.total += c.count;
            if (c._id === 'PENDING') stats.pending = c.count;
            else if (c._id === 'DRAFT') stats.draft = c.count;
            else if (c._id === 'SUBMITTED') stats.submitted = c.count;
            else if (c._id === 'UNDER_REVIEW') stats.underReview = c.count;
            else if (c._id === 'CORRECTION_REQUESTED') stats.correctionRequested = c.count;
            else if (c._id === 'REJECTED') stats.rejected = c.count;
            else if (c._id === 'VERIFIED') stats.verified = c.count;
        });

        res.json({
            success: true,
            stats: {
                ...stats,
                pendingVerification: stats.submitted,
                awaitingPathologistTotal: stats.submitted + stats.underReview,
                rejectedResults: stats.rejected,
                criticalAlerts: pendingCriticalAlerts,
                pendingCriticalAlerts,
                totalCriticalAlerts
            }
        });
    } catch (error) {
        console.error('[results] dashboard stats error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch result metrics: ' + error.message });
    }
});

/**
 * GET /api/lab/results/department-summary
 * Workload distribution grouped by clinical laboratory department.
 */
router.get('/department-summary', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId;
        const matchFilter = (hospitalId && mongoose.Types.ObjectId.isValid(hospitalId))
            ? { hospitalId: new mongoose.Types.ObjectId(hospitalId) }
            : (hospitalId ? { hospitalId } : {});

        const summary = await LabTestResult.aggregate([
            { $match: matchFilter },
            {
                $group: {
                    _id: '$department',
                    total: { $sum: 1 },
                    pending: { $sum: { $cond: [{ $eq: ['$resultStatus', 'PENDING'] }, 1, 0] } },
                    draft: { $sum: { $cond: [{ $eq: ['$resultStatus', 'DRAFT'] }, 1, 0] } },
                    submitted: { $sum: { $cond: [{ $in: ['$resultStatus', ['SUBMITTED', 'UNDER_REVIEW']] }, 1, 0] } },
                    verified: { $sum: { $cond: [{ $eq: ['$resultStatus', 'VERIFIED'] }, 1, 0] } },
                    critical: { $sum: { $cond: ['$hasCriticalParameters', 1, 0] } }
                }
            },
            { $sort: { total: -1 } }
        ]);

        res.json({
            success: true,
            summary
        });
    } catch (error) {
        console.error('[results] department-summary error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch department summary: ' + error.message });
    }
});

/**
 * GET /api/lab/results/:id
 * Retrieves full result document with synchronized catalog parameters, sample metadata, and audit history.
 * Placed after static GET routes so named endpoints (/dashboard, /verification-queue, /critical-alerts) never collide.
 */
/**
 * GET /api/lab/results/:id/pdf
 * Streams selectable-text A4 Diagnostic Pathology PDF directly from Pathologist dashboard / modal.
 * - If VERIFIED: streams finalized LabReport PDF (auto-creating LabReport if legacy verified record).
 * - If DRAFT / SUBMITTED / UNDER_REVIEW: streams clearly watermarked DRAFT preview PDF.
 */
router.get('/:id/pdf', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const disposition = req.query.disposition === 'attachment' ? 'attachment' : 'inline';
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid result ID' });
        }
        const roleLower = String(req.user?._roleData?.name || req.user?.role || '').toLowerCase();
        const isCentral = roleLower === 'centraladmin' || roleLower === 'superadmin';
        const filter = req.hospitalId
            ? { _id: id, hospitalId: req.hospitalId }
            : (isCentral ? { _id: id } : { _id: id, hospitalId: req.hospitalId });

        const result = await LabTestResult.findOne(filter);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }
        if (disposition === 'attachment' && result.resultStatus !== 'VERIFIED') {
            return res.status(400).json({
                success: false,
                message: 'Final PDF download is only available after Pathologist Approval & Verification.'
            });
        }
        const hospitalId = result.hospitalId || req.hospitalId;

        const template = hospitalId ? await LabReportTemplate.findOne({ hospitalId, isDefault: true }).lean() : null;
        const mergedTemplate = await resolveTenantPdfBranding(hospitalId, template);

        if (result.resultStatus === 'VERIFIED') {
            let report = result.orderId
                ? await LabReport.findOne({
                    hospitalId,
                    orderId: result.orderId,
                    reportStatus: { $nin: ['CANCELLED', 'SUPERSEDED'] },
                    reportNumber: { $exists: true, $nin: [null, ''] }
                })
                : null;

            if (!report) {
                try {
                    report = await upsertFinalizedLabReportForOrder(result, req.user, hospitalId);
                } catch (repErr) {
                    console.warn('[results] pdf report upsert fallback:', repErr.message);
                }
            }

            const reportPayload = report
                ? (report.toObject ? report.toObject() : report)
                : {
                    hospitalId,
                    reportNumber: `REP-${result.orderNumber || 'FINAL'}`,
                    orderNumber: result.orderNumber || '',
                    reportStatus: 'RELEASED',
                    reportType: result.hasCriticalParameters ? 'CRITICAL' : 'ROUTINE',
                    department: result.department || 'General Pathology',
                    revisionNumber: result.revisionNumber || 1,
                    patientSnapshot: result.patientSnapshot || {},
                    approvedByName: result.verifiedByName || req.user?.name || 'Pathologist',
                    approvedAt: result.verifiedAt || result.updatedAt || new Date(),
                    releasedAt: result.verifiedAt || result.updatedAt || new Date(),
                    tests: [{
                        testResultId: result._id,
                        testId: result.testId,
                        testCode: result.testCode,
                        testName: result.testName,
                        department: result.department || 'General Pathology',
                        barcode: result.barcode || '',
                        sampleType: result.sampleType || 'Whole Blood',
                        collectedAt: result.createdAt || null,
                        receivedAt: result.submittedAt || null,
                        verifiedAt: result.verifiedAt || new Date(),
                        verifiedByName: result.verifiedByName || 'Pathologist',
                        overallRemarks: result.overallRemarks || '',
                        clinicalNotes: result.clinicalNotes || '',
                        parameters: result.resultParameters || []
                    }],
                    overallInterpretation: result.overallRemarks || '',
                    clinicalNotes: result.clinicalNotes || '',
                    generatedAt: new Date()
                };

            const pdfBuffer = await generateReportPDF(reportPayload, mergedTemplate);

            if (disposition === 'attachment' && report && typeof report.save === 'function') {
                report.downloadCount = (report.downloadCount || 0) + 1;
                report.auditHistory.push({
                    action: 'DOWNLOADED',
                    performedBy: req.user._id,
                    performedByName: req.user.name || 'Pathologist',
                    timestamp: new Date(),
                    details: { source: 'PATHOLOGIST_WORKSTATION' }
                });
                await report.save().catch(() => {});
            }

            const filename = `${reportPayload.reportNumber || result.orderNumber || 'Diagnostic_Report'}.pdf`;
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
            return res.send(pdfBuffer);
        }

        // Draft / Under-Review Preview PDF (renders with DRAFT watermark, does not finalize)
        const [sample, order] = await Promise.all([
            result.sampleId ? LabSample.findOne({ _id: result.sampleId, hospitalId }).lean() : null,
            result.orderId ? LabOrder.findOne({ _id: result.orderId, hospitalId }).populate('patient').lean() : null
        ]);

        const pSnap = order?.patientSnapshot || result.patientSnapshot || {};
        const ptDoc = order?.patient || {};
        const draftReportPayload = {
            hospitalId,
            reportNumber: `DRAFT-${result.orderNumber || 'PREVIEW'}`,
            orderNumber: result.orderNumber || '',
            reportStatus: 'UNDER_REVIEW',
            reportType: result.hasCriticalParameters ? 'CRITICAL' : 'ROUTINE',
            department: result.department || 'General Pathology',
            revisionNumber: result.revisionNumber || 1,
            patientSnapshot: {
                name: ptDoc?.name || pSnap?.name || 'Registered Patient',
                uhid: ptDoc?.uhid || pSnap?.uhid || pSnap?.mrn || '',
                mrn: ptDoc?.mrn || pSnap?.mrn || pSnap?.uhid || '',
                gender: ptDoc?.gender || pSnap?.gender || 'Other',
                age: ptDoc?.age ?? pSnap?.age ?? 0,
                ageUnit: ptDoc?.ageUnit || pSnap?.ageUnit || 'Years'
            },
            referringDoctor: {
                name: order?.referringDoctorName || 'Self / Direct',
                specialty: order?.referringDoctorSpecialty || ''
            },
            tests: [{
                testResultId: result._id,
                testId: result.testId,
                testCode: result.testCode,
                testName: result.testName,
                department: result.department || 'General Pathology',
                barcode: result.barcode || sample?.barcode || '',
                sampleType: sample?.specimenType || 'Whole Blood',
                collectedAt: sample?.collectedAt || sample?.createdAt || null,
                receivedAt: sample?.receivedAt || sample?.acceptedAt || sample?.updatedAt || null,
                verifiedAt: null,
                verifiedByName: '',
                overallRemarks: result.overallRemarks || '',
                clinicalNotes: result.clinicalNotes || '',
                parameters: result.resultParameters || []
            }],
            overallInterpretation: result.overallRemarks || '',
            clinicalNotes: result.clinicalNotes || '',
            generatedAt: new Date()
        };

        const pdfBuffer = await generateReportPDF(draftReportPayload, mergedTemplate);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="DRAFT_${result.orderNumber || 'Report'}.pdf"`);
        return res.send(pdfBuffer);
    } catch (error) {
        console.error('[results] pdf stream error:', error);
        res.status(500).json({ success: false, message: 'Failed to generate report PDF: ' + error.message });
    }
});

router.get('/:id', verifyToken, verifyResultAccess, async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid result ID format' });
        }
        const hospitalId = req.hospitalId;

        let result = await LabTestResult.findOne({ _id: id, hospitalId });
        if (!result) {
            return res.status(404).json({ success: false, message: 'Result record not found' });
        }

        // Non-destructively sync editable results with active Phase 3 Test Catalogue parameters
        if (['PENDING', 'DRAFT', 'CORRECTION_REQUESTED', 'REJECTED'].includes(result.resultStatus) && result.testId) {
            const masterTest = await LabTest.findById(result.testId).lean();
            if (masterTest) {
                const { activeParameters } = await resolveAuthoritativeCatalogTest(masterTest, hospitalId);
                if (activeParameters.length > 0) {
                    const synced = buildSyncedResultParameters(result.resultParameters, activeParameters, result.patientSnapshot || {});
                    const currentCount = (result.resultParameters || []).length;
                    const currentIsStub = isAutoStubParameterList(result.resultParameters, result.testName);
                    if (currentCount !== synced.length || currentIsStub) {
                        result.resultParameters = synced;
                        await result.save();
                    }
                }
            }
        }

        const [history, sample, order, linkedReport] = await Promise.all([
            LabResultHistory.find({ hospitalId, resultId: id }).sort({ timestamp: -1 }).lean(),
            result.sampleId
                ? LabSample.findOne({ _id: result.sampleId, hospitalId })
                    .select('specimenType containerType status barcode collectedAt receivedAt acceptedAt createdAt updatedAt')
                    .lean()
                : null,
            result.orderId
                ? LabOrder.findOne({ _id: result.orderId, hospitalId })
                    .select('orderNumber referringDoctorName referringDoctorSpecialty createdAt priority status')
                    .lean()
                : null,
            result.orderId
                ? LabReport.findOne({
                    hospitalId,
                    orderId: result.orderId,
                    reportStatus: { $nin: ['CANCELLED', 'SUPERSEDED'] },
                    reportNumber: { $exists: true, $nin: [null, ''] }
                }).select('_id reportNumber reportStatus revisionNumber releasedAt approvedByName').lean()
                : null
        ]);

        const resultObj = result.toObject ? result.toObject() : result;
        if (resultObj && resultObj.patientSnapshot) {
            resultObj.patientSnapshot.mrn = resultObj.patientSnapshot.mrn || resultObj.patientSnapshot.uhid || '';
        }

        res.json({
            success: true,
            result: resultObj,
            sample,
            order,
            linkedReport,
            history
        });
    } catch (error) {
        console.error('[results] get by id error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch result: ' + error.message });
    }
});

module.exports = router;
