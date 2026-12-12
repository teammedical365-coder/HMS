'use strict';
const mongoose = require('mongoose');
const abhaService = require('./abha.service');
const PatientAuth = require('../../models/patientAuth.model');

const DENIED_ROLE_COMPACTS = new Set([
    'accountant', 'pharmacist', 'pharmacy', 'lab', 'labadmin', 'labmanager',
    'labreceptionist', 'labtechnician', 'technician', 'pathologist',
    'phlebotomist', 'samplecollector', 'samplecollection', 'labaccountant',
    'cashier', 'billing', 'otmanager', 'otstaff', 'doctorassistant', 'assistant', 'clinicalassistant'
]);

const ALLOWED_STAFF_ROLE_COMPACTS = new Set([
    'hospitaladmin', 'clinicadmin', 'doctor', 'clinicdoctor', 'resident', 'residentdoctor',
    'reception', 'receptionist', 'nurse', 'staffnurse', 'headnurse'
]);

const CUSTOM_ABHA_PERMISSIONS = [
    'abdm_manage', 'abha_manage', 'clinical_manage', 'visit_intake', 'visit_diagnose', 'appointment_manage'
];

function resolveNormalizedRole(user) {
    if (!user) return '';
    return String((user._roleData && user._roleData.name) || user.role || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

function isPlatformAdmin(user) {
    if (!user) return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (user.hospitalId) return false;
    if (user._roleData && user._roleData.hospitalId) return false;
    const role = resolveNormalizedRole(user);
    return role === 'superadmin' || role === 'centraladmin';
}

function getTargetPatientId(req) {
    return (req.params && req.params.patientId) || (req.body && req.body.patientId) || null;
}

// Tenant-scoped users: hospital ALWAYS comes from the verified token.
// Only verified platform admins without hospital scoping may pass an explicit hospitalId.
function effectiveHospitalId(req) {
    if (req.user && req.user.hospitalId) return String(req.user.hospitalId);
    if (isPlatformAdmin(req.user)) {
        return req.headers['x-hospital-id'] || (req.body && req.body.hospitalId) || (req.query && req.query.hospitalId) || null;
    }
    return null;
}

async function verifyPatientSelfAccess(req, targetPatientId) {
    const authUserId = req.user && (req.user._id || req.user.id || req.user.userId);
    if (!authUserId || !req.user.hospitalId) return false;
    if (String(authUserId) === String(targetPatientId)) return true;

    // For PatientAuth portal accounts that map to a single server-linked clinical profile ID
    const patientAuth = await PatientAuth.findOne({
        _id: authUserId,
        hospitalId: req.user.hospitalId,
        status: 'Active'
    }).select('linkedPatientProfileId').lean();

    if (patientAuth && patientAuth.linkedPatientProfileId &&
        String(patientAuth.linkedPatientProfileId) === String(targetPatientId)) {
        return true;
    }
    return false;
}

async function runAbhaAccessCheck(
    req,
    res,
    next,
    { requirePatientId = true, allowPatientWithoutTarget = false, allowPlatformAdminWithoutHospital = false, denyPatient = false } = {}
) {
    try {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }

        const role = resolveNormalizedRole(req.user);
        const roleCompact = role.replace(/[\s_]+/g, '');
        const perms = (req.user._roleData && Array.isArray(req.user._roleData.permissions))
            ? req.user._roleData.permissions
            : [];

        const targetPatientId = getTargetPatientId(req);
        if (targetPatientId && !mongoose.Types.ObjectId.isValid(String(targetPatientId))) {
            return res.status(400).json({ success: false, message: 'Valid patientId is required' });
        }
        if (requirePatientId && !targetPatientId) {
            return res.status(400).json({ success: false, message: 'Valid patientId is required' });
        }

        // 1. Verified platform admins (require explicit target hospital unless endpoint is global template)
        if (isPlatformAdmin(req.user)) {
            const targetHospitalId = effectiveHospitalId(req);
            if (!targetHospitalId || !String(targetHospitalId).trim()) {
                if (allowPlatformAdminWithoutHospital) {
                    req.effectiveHospitalId = null;
                    return next();
                }
                return res.status(400).json({ success: false, message: 'hospitalId is required for platform admin ABHA access' });
            }
            req.effectiveHospitalId = String(targetHospitalId).trim();
            return next();
        }

        // Reject platform-admin impersonation via hospital-scoped custom role names
        if (role === 'superadmin' || role === 'centraladmin') {
            return res.status(403).json({ success: false, message: 'Invalid tenant role configuration' });
        }

        // Reject patient self-portal role on facility staff-only routes (lookup, searches, reviews, audit mappings)
        if (roleCompact === 'patient' && denyPatient) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Facility staff authorization required for this ABHA operation'
            });
        }

        // 2. Authorized patient self-access only
        if (roleCompact === 'patient') {
            if (!targetPatientId) {
                if (!allowPatientWithoutTarget || !req.user.hospitalId) {
                    return res.status(403).json({
                        success: false,
                        message: 'Forbidden: Patients can only access their own ABHA profile'
                    });
                }
                req.effectiveHospitalId = String(req.user.hospitalId);
                return next();
            }
            const isOwner = await verifyPatientSelfAccess(req, targetPatientId);
            if (!isOwner) {
                return res.status(403).json({
                    success: false,
                    message: 'Forbidden: Patients can only access their own ABHA profile'
                });
            }
            req.effectiveHospitalId = String(req.user.hospitalId);
            return next();
        }

        // 3. Explicitly block non-clinical & unrelated departments (accountant, pharmacist, lab, billing, OT, assistant)
        const isExplicitlyDenied =
            DENIED_ROLE_COMPACTS.has(roleCompact) ||
            role.includes('accountant') ||
            role.includes('pharmac') ||
            role.includes('patholog') ||
            role.includes('phlebotom') ||
            role.includes('lab') ||
            role.includes('sample') ||
            role.includes('billing') ||
            role.includes('cashier');

        if (isExplicitlyDenied) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Your role is not authorized for ABHA operations'
            });
        }

        // Must have a verified hospital/clinic context from JWT/DB (never request body)
        if (!req.user.hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital or clinic context is required' });
        }

        const isAllowedCoreRole = ALLOWED_STAFF_ROLE_COMPACTS.has(roleCompact);
        const isAllowedAdminRole = roleCompact === 'admin' &&
            (perms.includes('admin_manage_roles') || perms.includes('admin_view_stats'));
        const isAllowedCustomClinicalRole = Boolean(
            req.user._roleData &&
            CUSTOM_ABHA_PERMISSIONS.some((p) => perms.includes(p))
        );

        if (!isAllowedCoreRole && !isAllowedAdminRole && !isAllowedCustomClinicalRole) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Authorized clinical, reception, or hospital admin role required'
            });
        }

        req.effectiveHospitalId = String(req.user.hospitalId);
        return next();
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Authorization check failed' });
    }
}

exports.authorizeAbhaAccess = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, { requirePatientId: true });

exports.authorizeAbhaFacilityAccess = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, { requirePatientId: false });

exports.authorizeAbhaFacilityStaffOnly = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, { requirePatientId: false, denyPatient: true });

exports.authorizeAbhaTemplateAccess = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, { requirePatientId: false, allowPatientWithoutTarget: true });

exports.authorizeAbhaConsentTemplateAccess = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, {
        requirePatientId: false,
        allowPatientWithoutTarget: true,
        allowPlatformAdminWithoutHospital: true,
    });

exports.authorizeAbhaPreRegAccess = (req, res, next) =>
    runAbhaAccessCheck(req, res, next, {
        requirePatientId: false,
        allowPatientWithoutTarget: true,
    });

function resolveHttpErrorStatus(err) {
    const rawStatus = (err && err.status) || 500;
    if (err && (err.code === 'ABHA_REAUTH_REQUIRED' || err.code === 'ABDM_X_TOKEN_EXPIRED' || err.code === 'ABDM_R_TOKEN_EXPIRED')) {
        return 409;
    }
    // Never mask upstream ABDM Gateway/API HTTP 401 as HMS user session Unauthorized (401)
    if (err && err.abdmDiagnostics && rawStatus === 401) {
        return 502;
    }
    return rawStatus;
}

function classifyAbdmErrorCategory(err, resolvedStatus) {
    const code = String((err && err.code) || '').toUpperCase();
    const msg = String((err && err.message) || '').toLowerCase();
    if (code === 'LOCAL_ABDM_OUTBOUND_BLOCKED' || (err && err.isOutboundBlocked)) return 'LOCAL_ABDM_OUTBOUND_BLOCKED';
    if (err && err.isConfigError || resolvedStatus === 503 || code.includes('CONFIG')) return 'CONFIG_ERROR';
    if (code === 'ABHA_IDENTITY_MISMATCH' || code === 'ABHA_MANUAL_REVIEW_REQUIRED') return 'IDENTITY_MISMATCH';
    if (code.startsWith('CONSENT_')) return 'CONSENT_ERROR';
    if (code === 'ABHA_REAUTH_REQUIRED' || code === 'ABDM_X_TOKEN_EXPIRED' || code === 'ABDM_R_TOKEN_EXPIRED') return 'TOKEN_EXPIRED';
    if (resolvedStatus === 403) return 'TENANT_AUTH_ERROR';
    if (resolvedStatus === 401) return 'AUTH_ERROR';
    if (code.includes('OTP') || msg.includes('otp') || msg.includes('resend') || resolvedStatus === 429) return 'OTP_ERROR';
    if (err && err.abdmDiagnostics) return 'ABDM_UPSTREAM_ERROR';
    return 'VALIDATION_OR_INTERNAL_ERROR';
}

const send = (_unused, fn) => async (req, res2) => {
    try {
        const result = await fn(req);
        if (result && result.configured === false) return res2.status(503).json({ ...result, errorCategory: 'CONFIG_ERROR' });
        return res2.json(result);
    } catch (err) {
        const status = resolveHttpErrorStatus(err);
        const payload = {
            success: false,
            message: err.message || 'ABHA request failed',
            errorCategory: classifyAbdmErrorCategory(err, status),
        };
        if (err.code) payload.code = err.code;
        if (err.abdmCode) payload.abdmCode = err.abdmCode;
        if (err.decision) payload.decision = err.decision;
        if (err.reasons) payload.reasons = err.reasons;
        if (err.reviewId) payload.reviewId = err.reviewId;
        if (err.comparison) payload.comparison = err.comparison;
        if (err.existingPatient) payload.existingPatient = err.existingPatient;
        return res2.status(status).json(payload);
    }
};

const sendMedia = (fn) => async (req, res2) => {
    try {
        const media = await fn(req);
        if (media && media.configured === false) return res2.status(503).json({ ...media, errorCategory: 'CONFIG_ERROR' });
        res2.setHeader('Content-Type', media.contentType || 'image/png');
        res2.setHeader('Content-Disposition', `inline; filename="${media.filename || 'abha.png'}"`);
        res2.setHeader('Cache-Control', 'no-store, max-age=0');
        return res2.send(media.buffer);
    } catch (err) {
        const status = resolveHttpErrorStatus(err);
        const payload = {
            success: false,
            message: err.message || 'Failed to fetch ABHA document',
            errorCategory: classifyAbdmErrorCategory(err, status),
        };
        if (err.code) payload.code = err.code;
        if (err.abdmCode) payload.abdmCode = err.abdmCode;
        return res2.status(status).json(payload);
    }
};

const hId = (req) => req.effectiveHospitalId || effectiveHospitalId(req);
const uId = (req) => (req.user && (req.user._id || req.user.id || req.user.userId)) || null;

exports.getStatus = send(null, (req) => abhaService.getStatus(hId(req), req.params.patientId));
exports.getProfile = send(null, (req) => abhaService.getLiveAbhaProfile(hId(req), req.params.patientId));

exports.getConsentTemplate = send(null, (req) => abhaService.getConsentTemplate({ language: req.query.language }));

exports.recordConsent = send(null, (req) => abhaService.recordConsent(
    hId(req),
    uId(req),
    req.body,
    {
        actorRole: resolveNormalizedRole(req.user),
        actorName: req.user.name || req.user.fullName || req.user.username || req.user.email || '',
        ipAddress: req.ip || '',
        userAgent: req.get('user-agent') || '',
    }
));

exports.getConsentHistory = send(null, (req) => abhaService.getConsentHistory(
    hId(req),
    req.params.patientId,
    { purpose: req.query.purpose }
));

exports.withdrawConsent = send(null, (req) => abhaService.withdrawConsent(
    hId(req),
    req.body.patientId,
    uId(req),
    {
        consentId: req.body.consentId,
        reason: req.body.reason,
        actorRole: resolveNormalizedRole(req.user),
        ipAddress: req.ip || '',
        userAgent: req.get('user-agent') || '',
    }
));

exports.startLink = send(null, (req) => abhaService.startLink(
    hId(req), req.body.patientId, uId(req),
    {
        abhaIdentifier: req.body.abhaIdentifier,
        authMethod: req.body.authMethod,
        consentAgreementId: req.body.consentRecordId,
        reverify: Boolean(req.body.reverify),
    }));

exports.resendLink = send(null, (req) => abhaService.resendLinkOtp(
    hId(req), req.body.patientId, uId(req),
    {
        txnId: req.body.txnId,
        abhaIdentifier: req.body.abhaIdentifier,
        authMethod: req.body.authMethod,
        consentAgreementId: req.body.consentRecordId,
        reverify: Boolean(req.body.reverify),
    }));

exports.verifyLink = send(null, (req) => abhaService.verifyLink(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp }));

exports.startCreate = send(null, (req) => abhaService.startCreate(
    hId(req), req.body.patientId, uId(req),
    { aadhaarNumber: req.body.aadhaarNumber, consentAgreementId: req.body.consentRecordId }));

exports.resendCreate = send(null, (req) => abhaService.resendCreateOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, aadhaarNumber: req.body.aadhaarNumber }));

exports.verifyCreate = send(null, (req) => abhaService.verifyCreate(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp, mobile: req.body.mobile }));

exports.startCreateMobile = send(null, (req) => abhaService.startCreateSecondaryMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, mobile: req.body.mobile }));

exports.resendCreateMobile = send(null, (req) => abhaService.resendCreateSecondaryMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, mobile: req.body.mobile }));

exports.verifyCreateMobile = send(null, (req) => abhaService.verifyCreateSecondaryMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp, mobile: req.body.mobile }));

exports.startCreateEmail = send(null, (req) => abhaService.startCreateEmailOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, email: req.body.email }));

exports.resendCreateEmail = send(null, (req) => abhaService.resendCreateEmailOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, email: req.body.email }));

exports.verifyCreateEmail = send(null, (req) => abhaService.verifyCreateEmailOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp, email: req.body.email }));

exports.getCreateSuggestions = send(null, (req) => abhaService.getCreateAddressSuggestions(
    hId(req), req.params.patientId, { txnId: req.query.txnId }));

exports.createAbhaAddress = send(null, (req) => abhaService.createCustomAbhaAddress(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, abhaAddress: req.body.abhaAddress, preferred: req.body.preferred }));

exports.searchAddress = send(null, (req) => abhaService.searchAbhaAddress(
    hId(req), { abhaAddress: req.body.abhaAddress }));

exports.startAddress = send(null, (req) => abhaService.startAddressLogin(
    hId(req), req.body.patientId, uId(req),
    {
        abhaAddress: req.body.abhaAddress,
        authMethod: req.body.authMethod,
        consentAgreementId: req.body.consentRecordId,
        reverify: Boolean(req.body.reverify),
    }));

exports.resendAddress = send(null, (req) => abhaService.resendAddressLoginOtp(
    hId(req), req.body.patientId, uId(req),
    {
        txnId: req.body.txnId,
        abhaAddress: req.body.abhaAddress,
        authMethod: req.body.authMethod,
        reverify: Boolean(req.body.reverify),
    }));

exports.verifyAddress = send(null, (req) => abhaService.verifyAddressLogin(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp }));

exports.searchMobile = send(null, (req) => abhaService.searchMobileAccounts(
    hId(req), req.body.patientId || null, { mobile: req.body.mobile }));

exports.startFindMobile = send(null, (req) => abhaService.startFindMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, index: req.body.index, consentAgreementId: req.body.consentRecordId }));

exports.resendFindMobile = send(null, (req) => abhaService.resendFindMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, index: req.body.index }));

exports.verifyFindMobile = send(null, (req) => abhaService.verifyFindMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp }));

exports.startAadhaarLogin = send(null, (req) => abhaService.startAadhaarLogin(
    hId(req), req.body.patientId, uId(req),
    {
        aadhaarNumber: req.body.aadhaarNumber,
        consentAgreementId: req.body.consentRecordId,
        reverify: Boolean(req.body.reverify),
    }));

exports.resendAadhaarLogin = send(null, (req) => abhaService.resendAadhaarLoginOtp(
    hId(req), req.body.patientId, uId(req),
    {
        txnId: req.body.txnId,
        aadhaarNumber: req.body.aadhaarNumber,
        reverify: Boolean(req.body.reverify),
    }));

exports.verifyAadhaarLogin = send(null, (req) => abhaService.verifyAadhaarLogin(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp }));

exports.startUpdateMobile = send(null, (req) => abhaService.startUpdateMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { mobile: req.body.mobile, consentAgreementId: req.body.consentRecordId }));

exports.resendUpdateMobile = send(null, (req) => abhaService.resendUpdateMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, mobile: req.body.mobile }));

exports.verifyUpdateMobile = send(null, (req) => abhaService.verifyUpdateMobileOtp(
    hId(req), req.body.patientId, uId(req),
    { txnId: req.body.txnId, otp: req.body.otp, mobile: req.body.mobile }));

exports.getAbhaCard = sendMedia((req) => abhaService.getPatientAbhaCard(hId(req), req.params.patientId, { format: req.query.format || 'auto' }));
exports.getAbhaQr = sendMedia((req) => abhaService.getPatientAbhaQr(hId(req), req.params.patientId));

exports.lookupPatient = send(null, (req) => abhaService.lookupPatientByAbha(
    hId(req), { abhaNumber: req.body.abhaNumber, abhaAddress: req.body.abhaAddress }));

exports.unlinkAbha = send(null, (req) => abhaService.unlinkAbha(
    hId(req), req.body.patientId, uId(req),
    {
        reason: req.body.reason,
        actorRole: resolveNormalizedRole(req.user),
        ipAddress: req.ip || '',
        userAgent: req.get('user-agent') || '',
    }));

exports.startPreReg = send(null, (req) => abhaService.initiatePreRegAbha(hId(req), uId(req), req.body));
exports.resendPreReg = send(null, (req) => abhaService.resendPreRegAbha(hId(req), uId(req), req.body));
exports.verifyPreReg = send(null, (req) => abhaService.verifyPreRegAbha(hId(req), uId(req), req.body));
exports.getPreRegSuggestions = send(null, (req) => abhaService.getPreRegAddressSuggestions(
    hId(req), { sessionId: req.query.sessionId, txnId: req.query.txnId }));
exports.createPreRegAbhaAddress = send(null, (req) => abhaService.createPreRegAbhaAddress(
    hId(req), { sessionId: req.body.sessionId, txnId: req.body.txnId, abhaAddress: req.body.abhaAddress, preferred: req.body.preferred }));
exports.startPreRegMobile = send(null, (req) => abhaService.startPreRegSecondaryMobileOtp(hId(req), uId(req), req.body));
exports.verifyPreRegMobile = send(null, (req) => abhaService.verifyPreRegSecondaryMobileOtp(hId(req), uId(req), req.body));
exports.startPreRegEmail = send(null, (req) => abhaService.startPreRegEmailOtp(hId(req), uId(req), req.body));
exports.verifyPreRegEmail = send(null, (req) => abhaService.verifyPreRegEmailOtp(hId(req), uId(req), req.body));
exports.getPreRegCard = sendMedia((req) => abhaService.getPreRegAbhaCard(hId(req), req.params.sessionId || req.query.sessionId, { format: req.query.format || 'auto' }));
exports.getPreRegQr = sendMedia((req) => abhaService.getPreRegAbhaQr(hId(req), req.params.sessionId || req.query.sessionId));

exports.auditMappings = send(null, (req) => abhaService.auditExistingMappings(hId(req)));
exports.listReviews = send(null, (req) => abhaService.listManualReviews(hId(req), { status: req.query.status }));
exports.resolveReview = send(null, (req) => abhaService.resolveManualReview(
    hId(req),
    req.params.reviewId,
    uId(req),
    {
        decision: req.body.decision,
        reason: req.body.reason,
        actorRole: resolveNormalizedRole(req.user),
    }
));

exports.effectiveHospitalId = effectiveHospitalId;
exports.resolveNormalizedRole = resolveNormalizedRole;
exports.isPlatformAdmin = isPlatformAdmin;
