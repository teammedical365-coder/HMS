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

export function resolveNormalizedAbhaRole(user) {
    if (!user || typeof user !== 'object') return '';
    return normalizeRoleString((user._roleData && user._roleData.name) || user.role || '');
}

export function isExplicitlyDeniedAbhaRole(user) {
    if (!user || typeof user !== 'object') return true;
    const candidates = [
        resolveNormalizedAbhaRole(user),
        normalizeRoleString(user.role),
        normalizeRoleString(user._roleData && user._roleData.name),
    ].filter(Boolean);

    if (candidates.length === 0) return true;

    return candidates.some((roleStr) => {
        const compact = roleStr.replace(/[\s_]+/g, '');
        if (DENIED_ABHA_ROLE_COMPACTS.has(compact)) return true;
        return DENIED_ABHA_ROLE_SUBSTRINGS.some((sub) => roleStr.includes(sub));
    });
}

export function isPlatformAdminForAbha(user) {
    if (!user || typeof user !== 'object') return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (user.hospitalId) return false;
    if (user._roleData && user._roleData.hospitalId) return false;
    const roleCompact = resolveNormalizedAbhaRole(user).replace(/[\s_]+/g, '');
    return roleCompact === 'superadmin' || roleCompact === 'centraladmin';
}

export function canAccessAbhaForUser(user) {
    if (!user || typeof user !== 'object') return false;
    if (isExplicitlyDeniedAbhaRole(user)) return false;

    const normalizedRole = resolveNormalizedAbhaRole(user);
    const roleCompact = normalizedRole.replace(/[\s_]+/g, '');

    if (isPlatformAdminForAbha(user)) return true;

    // Reject hospital-scoped custom roles masquerading as superadmin/centraladmin
    if (roleCompact === 'superadmin' || roleCompact === 'centraladmin') {
        return false;
    }

    // All non-platform roles (clinical staff, admins, and patients) require a hospital/clinic context
    if (!user.hospitalId) {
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
