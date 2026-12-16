/**
 * Shared client-side capability helper for ABDM / ABHA visibility & actions.
 * Matches backend RBAC policy in `server/src/modules/abdm/abha.controller.js`.
 *
 * UI checks improve UX and prevent unauthorized components/API calls on the client,
 * while backend `authorizeAbhaAccess` middleware remains the authoritative security barrier.
 */

export const DENIED_ABHA_ROLE_COMPACTS = new Set([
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
    'phlebotomist',
    'samplecollector',
    'samplecollection',
    'labaccountant',
    'cashier',
    'billing',
    'otmanager',
    'otstaff',
    'doctorassistant',
    'assistant',
    'clinicalassistant',
]);

export const DENIED_ABHA_ROLE_SUBSTRINGS = [
    'accountant',
    'pharmac',
    'patholog',
    'phlebotom',
    'lab',
    'sample',
    'billing',
    'cashier',
];

export const ALLOWED_ABHA_STAFF_ROLE_COMPACTS = new Set([
    'hospitaladmin',
    'clinicadmin',
    'doctor',
    'clinicdoctor',
    'resident',
    'residentdoctor',
    'reception',
    'receptionist',
    'nurse',
    'staffnurse',
    'headnurse',
]);

export const CUSTOM_ABHA_PERMISSIONS = [
    'abdm_manage',
    'abha_manage',
    'clinical_manage',
    'visit_intake',
    'visit_diagnose',
    'appointment_manage',
];

function normalizeRoleString(rawRole) {
    return String(rawRole || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

export function extractUserHospitalId(user) {
    if (!user || typeof user !== 'object') return '';
    const raw = user.hospitalId;
    if (!raw) return '';
    if (typeof raw === 'object') {
        return String(raw._id || raw.id || '').trim();
    }
    return String(raw).trim();
}

export function resolveNormalizedAbhaRole(user) {
    if (!user || typeof user !== 'object') return '';
    return normalizeRoleString((user._roleData && user._roleData.name) || user.roleName || user.role || '');
}

export function isExplicitlyDeniedAbhaRole(user) {
    if (!user || typeof user !== 'object') return true;
    const candidates = [
        resolveNormalizedAbhaRole(user),
        normalizeRoleString(user.roleName),
        normalizeRoleString(user.role),
        normalizeRoleString(user._roleData && user._roleData.name),
    ].filter(Boolean);

    if (candidates.length === 0) return true;

    return candidates.some((roleStr) => {
        const compact = roleStr.replace(/[\s_&-]+/g, '');
        if (DENIED_ABHA_ROLE_COMPACTS.has(compact)) return true;
        return DENIED_ABHA_ROLE_SUBSTRINGS.some((sub) => roleStr.includes(sub));
    });
}

export function isPlatformAdminForAbha(user) {
    if (!user || typeof user !== 'object') return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (extractUserHospitalId(user)) return false;
    if (user._roleData && user._roleData.hospitalId) return false;
    const roleCompact = resolveNormalizedAbhaRole(user).replace(/[\s_&-]+/g, '');
    return roleCompact === 'superadmin' || roleCompact === 'centraladmin';
}

export function canAccessAbhaForUser(user) {
    if (!user || typeof user !== 'object') return false;
    if (isExplicitlyDeniedAbhaRole(user)) return false;

    const normalizedRole = resolveNormalizedAbhaRole(user);
    const roleCompact = normalizedRole.replace(/[\s_&-]+/g, '');

    if (isPlatformAdminForAbha(user)) return true;

    // Reject hospital-scoped custom roles masquerading as superadmin/centraladmin
    if (roleCompact === 'superadmin' || roleCompact === 'centraladmin') {
        return false;
    }

    // All non-platform roles (clinical staff, admins, and patients) require a hospital/clinic context
    if (!extractUserHospitalId(user)) {
        return false;
    }

    if (roleCompact === 'patient') return true;

    // When backend-attached _roleData is present, use its permissions authoritatively without fallback;
    // otherwise read Role-derived permissions returned on the login user object (never granting wildcard '*').
    const hasRoleData = Boolean(user._roleData && typeof user._roleData === 'object');
    const perms = hasRoleData
        ? (Array.isArray(user._roleData.permissions) ? user._roleData.permissions : [])
        : (Array.isArray(user.permissions) ? user.permissions : []);

    const isAllowedCoreRole = ALLOWED_ABHA_STAFF_ROLE_COMPACTS.has(roleCompact);
    const isAllowedAdminRole = roleCompact === 'admin' && (
        perms.includes('admin_manage_roles') ||
        perms.includes('admin_view_stats')
    );
    const isAllowedCustomClinicalRole = CUSTOM_ABHA_PERMISSIONS.some((p) => perms.includes(p));

    return isAllowedCoreRole || isAllowedAdminRole || isAllowedCustomClinicalRole;
}

/**
 * Shared client-side capability helper for M2 HIP care-context / linking management.
 * Intentionally independent of M1 ABHA status calls so M1 denial never hides M2 HIP actions.
 * Matches backend `authorizeHipAccess` in `server/src/modules/abdmHip/abdmHip.controller.js`.
 */
export function canAccessHipForUser(user) {
    if (!user || typeof user !== 'object') return false;
    if (isExplicitlyDeniedAbhaRole(user)) return false;

    const normalizedRole = resolveNormalizedAbhaRole(user);
    const roleCompact = normalizedRole.replace(/[\s_&-]+/g, '');
    if (roleCompact === 'patient') return false;

    // Platform superadmin/centraladmin escalation remains blocked for demo accounts via isPlatformAdminForAbha
    if (isPlatformAdminForAbha(user)) return true;
    if (roleCompact === 'superadmin' || roleCompact === 'centraladmin') return false;
    if (!extractUserHospitalId(user)) return false;

    const hasRoleData = Boolean(user._roleData && typeof user._roleData === 'object');
    const perms = hasRoleData
        ? (Array.isArray(user._roleData.permissions) ? user._roleData.permissions : [])
        : (Array.isArray(user.permissions) ? user.permissions : []);

    const isAllowedCoreRole = ALLOWED_ABHA_STAFF_ROLE_COMPACTS.has(roleCompact);
    const isAllowedAdminRole = roleCompact === 'admin' && (
        perms.includes('*') ||
        perms.includes('admin_manage_roles') ||
        perms.includes('admin_view_stats')
    );
    const isAllowedCustom = CUSTOM_ABHA_PERMISSIONS.some((p) => perms.includes(p)) || perms.includes('hip_manage');

    return isAllowedCoreRole || isAllowedAdminRole || isAllowedCustom;
}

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

const M3_ASSISTANT_EXPLICIT_PERMISSIONS = Object.freeze({
    INITIATE: ['abdm_hiu_initiate', 'abdm_hiu_manage', 'abdm_manage'],
    VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_decrypt', 'abdm_hiu_manage', 'abdm_manage'],
    DECRYPT_FHIR: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
    VIEW_RECORDS: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
    ADMIN_PURGE: [],
    READINESS: [],
});

const M3_RECEPTION_EXPLICIT_PERMISSIONS = Object.freeze({
    INITIATE: ['abdm_hiu_initiate', 'abdm_hiu_manage', 'abdm_manage'],
    VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_decrypt', 'abdm_hiu_manage', 'abdm_manage'],
    DECRYPT_FHIR: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
    VIEW_RECORDS: ['abdm_hiu_decrypt', 'abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage'],
    ADMIN_PURGE: [],
    READINESS: ['abdm_hiu_manage', 'abdm_manage'],
});

const M3_ADMIN_GOVERNANCE_COMPACTS = new Set([
    'hospitaladmin',
    'hospitaladministrator',
    'clinicadmin',
    'clinicadministrator',
    'facilityadmin',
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

const M3_CUSTOM_PERMISSIONS = {
    INITIATE: ['abdm_hiu_manage', 'abdm_manage', 'visit_diagnose'],
    VIEW_SUMMARY: ['abdm_hiu_view', 'abdm_hiu_manage', 'abdm_manage', 'visit_diagnose'],
    DECRYPT_FHIR: ['abdm_hiu_view', 'abdm_hiu_manage', 'visit_diagnose'],
    VIEW_RECORDS: ['abdm_hiu_view', 'abdm_hiu_manage', 'visit_diagnose'],
    ADMIN_PURGE: ['abdm_hiu_manage', 'abdm_manage'],
    READINESS: ['abdm_hiu_manage', 'abdm_manage', 'admin_manage_roles', 'admin_view_stats'],
};

export function safeReadStorageJson(key, fallback = null) {
    if (typeof localStorage === 'undefined') return fallback;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        if (parsed === null || parsed === undefined) return fallback;
        return parsed;
    } catch {
        return fallback;
    }
}

function readStorageAuthUser(key) {
    const parsed = safeReadStorageJson(key, null);
    if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
        return parsed;
    }
    return null;
}

function isVerifiedPatientCandidate(candidate) {
    if (!candidate || typeof candidate !== 'object') return false;
    if (candidate.isPacificDemo || candidate.isDemoAccount) return false;
    const roleCompact = resolveNormalizedAbhaRole(candidate).replace(/[\s_&-]+/g, '');
    if (roleCompact !== 'patient') return false;
    return Boolean(candidate.hospitalId);
}

/**
 * Strictly resolve an authenticated Patient Portal user.
 * Prefers `patientUser` and never allows a staff user object to be interpreted as patient identity.
 */
export function getPatientAuthUser(fallbackCandidate = null) {
    const candidates = [
        readStorageAuthUser('patientUser'),
        readStorageAuthUser('user'),
        fallbackCandidate,
    ];
    for (const candidate of candidates) {
        if (isVerifiedPatientCandidate(candidate)) {
            return candidate;
        }
    }
    return null;
}

/**
 * Strictly resolve an authenticated hospital/clinic staff user (`localStorage.user` only).
 */
export function getStaffAuthUser() {
    return readStorageAuthUser('user');
}

export function getCurrentAuthUser(options = {}) {
    if (typeof localStorage === 'undefined' && !options?.fallbackUser) return null;
    const context = String(options?.context || 'auto').toLowerCase();
    if (context === 'patient') {
        return getPatientAuthUser(options?.fallbackUser || null);
    }
    if (context === 'staff') {
        return getStaffAuthUser();
    }
    if (typeof window !== 'undefined') {
        const pathname = String(window.location?.pathname || '').toLowerCase();
        if (/^\/patient\/(?:dashboard|book-appointment)(?:\/|$)/.test(pathname)) {
            return getPatientAuthUser(options?.fallbackUser || null);
        }
    }
    for (const key of ['user', 'patientUser']) {
        const parsed = readStorageAuthUser(key);
        if (parsed) return parsed;
    }
    return null;
}

function getTrustedM3RolePermissions(user) {
    if (!user || typeof user !== 'object') return [];
    if (user._roleData && Array.isArray(user._roleData.permissions)) {
        return user._roleData.permissions;
    }
    return Array.isArray(user.permissions) ? user.permissions : [];
}

export function getM3UserRoleProfile(user) {
    if (!user || typeof user !== 'object') {
        return {
            valid: false,
            roleNormalized: '',
            roleCompact: '',
            isPlatformAdmin: false,
            isPatient: false,
            isClinicalPractitioner: false,
            isHospitalAdmin: false,
            isDeniedRole: true,
            isDemo: false,
            permissions: [],
        };
    }
    const isDemo = Boolean(user.isPacificDemo || user.isDemoAccount);
    const isBlockedDemoAccount = Boolean(user.isDemoAccount && !user.isPacificDemo);
    const roleNormalized = resolveNormalizedAbhaRole(user);
    const roleCompact = roleNormalized.replace(/[\s_&-]+/g, '');
    const permissions = getTrustedM3RolePermissions(user);

    const platformAdmin = isPlatformAdminForAbha(user);
    const isPatient = roleCompact === 'patient';
    const isAssistantAssisted = M3_ASSISTANT_ASSISTED_COMPACTS.has(roleCompact);
    const isReceptionAssisted = M3_RECEPTION_ASSISTED_COMPACTS.has(roleCompact);
    const hasExplicitAssistantPerm = isAssistantAssisted &&
        M3_ASSISTANT_EXPLICIT_PERMISSIONS.VIEW_SUMMARY.some((p) => permissions.includes(p));
    const hasExplicitReceptionPerm = isReceptionAssisted &&
        M3_RECEPTION_EXPLICIT_PERMISSIONS.VIEW_SUMMARY.some((p) => permissions.includes(p));
    const isDeniedRole = isBlockedDemoAccount || (
        M3_DENIED_ROLE_COMPACTS.has(roleCompact) &&
        !hasExplicitAssistantPerm &&
        !hasExplicitReceptionPerm
    );
    const isClinicalPractitioner = !isDeniedRole && M3_CLINICAL_PRACTITIONER_COMPACTS.has(roleCompact);
    const isHospitalAdmin = !isDeniedRole && (
        M3_ADMIN_GOVERNANCE_COMPACTS.has(roleCompact) ||
        (roleCompact === 'admin' && (
            permissions.includes('admin_manage_roles') ||
            permissions.includes('admin_view_stats') ||
            permissions.includes('*')
        ))
    );

    return {
        valid: !isBlockedDemoAccount && Boolean(roleCompact),
        roleNormalized,
        roleCompact,
        isPlatformAdmin: platformAdmin,
        isPatient,
        isClinicalPractitioner,
        isHospitalAdmin,
        isDeniedRole,
        isDemo,
        permissions,
    };
}

export function canAccessM3HiuAction(user, action = 'VIEW_SUMMARY', options = {}) {
    if (!user || typeof user !== 'object') return false;
    if (user.isDemoAccount && !user.isPacificDemo) return false;

    const normalizedAction = String(action || 'VIEW_SUMMARY').trim().toUpperCase();
    const isDecryptAction = normalizedAction === 'DECRYPT_FHIR' || normalizedAction === 'VIEW_RECORDS';
    const normalizedRole = resolveNormalizedAbhaRole(user);
    const roleCompact = normalizedRole.replace(/[\s_&-]+/g, '');

    if (isPlatformAdminForAbha(user)) {
        if (normalizedAction === 'READINESS' || normalizedAction === 'ADMIN_PURGE') return true;
        return false;
    }
    if (roleCompact === 'superadmin' || roleCompact === 'centraladmin') return false;
    const userHospitalId = extractUserHospitalId(user);
    if (!userHospitalId) return false;

    if (roleCompact === 'patient') {
        return normalizedAction === 'VIEW_SUMMARY' || isDecryptAction;
    }

    const perms = getTrustedM3RolePermissions(user);
    const hasRoleData = Boolean(
        (user._roleData && Array.isArray(user._roleData.permissions)) ||
        Array.isArray(user.permissions)
    );
    const roleDataHospId = user._roleData && user._roleData.hospitalId
        ? (typeof user._roleData.hospitalId === 'object' ? String(user._roleData.hospitalId._id || user._roleData.hospitalId.id || '').trim() : String(user._roleData.hospitalId).trim())
        : '';
    if (roleDataHospId && roleDataHospId !== userHospitalId) {
        return false;
    }

    const isAssistantAssisted = M3_ASSISTANT_ASSISTED_COMPACTS.has(roleCompact);
    const isReceptionAssisted = M3_RECEPTION_ASSISTED_COMPACTS.has(roleCompact);
    if (M3_DENIED_ROLE_COMPACTS.has(roleCompact) && !isAssistantAssisted && !isReceptionAssisted) return false;
    if (isAssistantAssisted) {
        const targetHospIdStr = options.targetHospitalId
            ? (typeof options.targetHospitalId === 'object' ? String(options.targetHospitalId._id || options.targetHospitalId.id || '').trim() : String(options.targetHospitalId).trim())
            : '';
        if (targetHospIdStr && targetHospIdStr !== userHospitalId) return false;
        if (options.hasPatientLevelAccess === false) return false;
        const allowedAssistantPerms = M3_ASSISTANT_EXPLICIT_PERMISSIONS[normalizedAction] || [];
        return Boolean(hasRoleData && allowedAssistantPerms.some((p) => perms.includes(p)));
    }
    if (isReceptionAssisted) {
        const targetHospIdStr = options.targetHospitalId
            ? (typeof options.targetHospitalId === 'object' ? String(options.targetHospitalId._id || options.targetHospitalId.id || '').trim() : String(options.targetHospitalId).trim())
            : '';
        if (targetHospIdStr && targetHospIdStr !== userHospitalId) return false;
        const allowedReceptionPerms = M3_RECEPTION_EXPLICIT_PERMISSIONS[normalizedAction] || [];
        return Boolean(hasRoleData && allowedReceptionPerms.some((p) => perms.includes(p)));
    }

    const isClinicalPractitioner = M3_CLINICAL_PRACTITIONER_COMPACTS.has(roleCompact);
    const isHospitalAdmin = M3_ADMIN_GOVERNANCE_COMPACTS.has(roleCompact) || (
        roleCompact === 'admin' &&
        (perms.includes('admin_manage_roles') || perms.includes('admin_view_stats') || perms.includes('*'))
    );
    const requiredPerms = M3_CUSTOM_PERMISSIONS[normalizedAction] || M3_CUSTOM_PERMISSIONS.DECRYPT_FHIR;
    const hasCustomPerm = Boolean(hasRoleData && requiredPerms.some((p) => perms.includes(p)));

    // Strict separation: Hospital/Clinic governance admins CANNOT decrypt clinical FHIR without explicit clinical permission
    if (isDecryptAction) {
        return isClinicalPractitioner || hasCustomPerm;
    }

    if (normalizedAction === 'ADMIN_PURGE' || normalizedAction === 'READINESS') {
        return isHospitalAdmin || hasCustomPerm;
    }
    return isClinicalPractitioner || isHospitalAdmin || hasCustomPerm;
}

export function canAccessM3HiuSummary(user) {
    return canAccessM3HiuAction(user, 'VIEW_SUMMARY');
}

export function canInitiateM3Hiu(user) {
    return canAccessM3HiuAction(user, 'INITIATE');
}

export function canInspectM3Readiness(user) {
    return canAccessM3HiuAction(user, 'READINESS');
}

export function canDecryptM3Fhir(user, options = {}) {
    return canAccessM3HiuAction(user, 'DECRYPT_FHIR', options);
}

export function canAdminPurgeM3(user) {
    return canAccessM3HiuAction(user, 'ADMIN_PURGE');
}

/**
 * Staff HIU route access (/doctor/abdm-hiu and /abdm/hiu): excludes patient self-service accounts
 * (patients view their own ABDM external records inside /patient/dashboard -> Medical Records).
 */
export function canAccessM3HiuStaffRoute(user) {
    const profile = getM3UserRoleProfile(user);
    if (!profile.valid || profile.isPatient || profile.isDeniedRole) return false;
    return canAccessM3HiuAction(user, 'VIEW_SUMMARY');
}

const AXIOS_GENERIC_STATUS_RE = /^Request failed with status code \d+$/i;

const pickNestedAbdmErrorMessage = (rawError) => {
    if (!rawError) return { code: null, message: null };
    if (typeof rawError === 'string') {
        return { code: null, message: rawError.trim() || null };
    }
    if (typeof rawError === 'object') {
        const primary = Array.isArray(rawError) ? rawError[0] : rawError;
        if (!primary || typeof primary !== 'object') {
            return { code: null, message: primary ? String(primary).trim() : null };
        }
        const inner = (Array.isArray(primary.errors) && primary.errors[0]) || primary.error || null;
        const code = (inner && typeof inner === 'object' && (inner.code || inner.errorCode))
            || primary.code
            || primary.errorCode
            || null;
        const detailText = Array.isArray(primary.details)
            ? primary.details
                .map((d) => (typeof d === 'string'
                    ? d.trim()
                    : (d?.message || d?.errorMessage || d?.description || d?.detail || '')))
                .filter(Boolean)
                .join('; ')
            : '';
        const msg = (inner && typeof inner === 'object'
            ? (inner.message || inner.errorMessage || inner.description)
            : (typeof inner === 'string' ? inner : null))
            || primary.message
            || primary.errorMessage
            || primary.description
            || primary.title
            || detailText
            || null;
        return {
            code: code ? String(code).trim() : null,
            message: msg ? String(msg).trim() : null,
        };
    }
    return { code: null, message: null };
};

export function formatHipApiError(err, fallback = 'ABDM HIP request failed') {
    const errData = err?.response?.data || {};
    const serverMsg = typeof errData?.message === 'string' ? errData.message.trim() : '';
    const errMsg = typeof err?.message === 'string' ? err.message.trim() : '';
    const { code: nestedCode, message: nestedMsg } = pickNestedAbdmErrorMessage(errData?.abdmError);

    let baseMsg = (!AXIOS_GENERIC_STATUS_RE.test(serverMsg) && serverMsg)
        || nestedMsg
        || (!AXIOS_GENERIC_STATUS_RE.test(errMsg) && errMsg)
        || serverMsg
        || errMsg
        || fallback;

    const abdmCode = errData?.abdmCode
        || nestedCode
        || (/^ABDM-/i.test(String(errData?.code || '')) ? errData.code : null);
    if (abdmCode && !baseMsg.includes(abdmCode)) {
        baseMsg = `[${abdmCode}] ${baseMsg}`;
    }

    const parts = [baseMsg];
    if (errData?.hipId && !baseMsg.includes(errData.hipId)) {
        parts.push(`HIP ID: ${errData.hipId}`);
    }
    if (errData?.hint && !baseMsg.includes(errData.hint)) {
        parts.push(errData.hint);
    }
    if (Number.isFinite(errData?.retryAfterSeconds) && !/retry in/i.test(baseMsg)) {
        parts.push(`Retry in ${errData.retryAfterSeconds}s.`);
    }

    return parts.join(' — ');
}
