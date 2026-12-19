/**
 * Shared client-side capability helpers for the Operation Theatre (OT) module.
 * Matches backend authorization in `server/src/routes/ot.routes.js`.
 *
 * UI checks control navigation, sidebar, and route visibility;
 * backend OT middleware remains the authoritative security barrier.
 */

export const OT_PERMISSIONS = [
    'ot:view',
    'ot:surgery_plan',
    'ot:schedule',
    'ot:cancel',
    'ot:workflow',
    'ot:rooms_manage',
    'ot:reports_view',
    'ot:manage',
    'ot_manage',
];

export const OT_DASHBOARD_ACCESS_PERMISSIONS = [...OT_PERMISSIONS];
export const OT_PLANNED_ACCESS_PERMISSIONS = ['ot:view', 'ot:surgery_plan', 'ot:schedule', 'ot:cancel', 'ot:manage', 'ot_manage'];
export const OT_SCHEDULE_ACCESS_PERMISSIONS = ['ot:view', 'ot:schedule', 'ot:workflow', 'ot:cancel', 'ot:manage', 'ot_manage'];
export const OT_ROOMS_ACCESS_PERMISSIONS = ['ot:view', 'ot:rooms_manage', 'ot:schedule', 'ot:manage', 'ot_manage'];
export const OT_ROOMS_MANAGE_PERMISSIONS = ['ot:rooms_manage', 'ot:manage', 'ot_manage'];
export const OT_WORKFLOW_ACCESS_PERMISSIONS = ['ot:view', 'ot:workflow', 'ot:manage', 'ot_manage'];
export const OT_REPORTS_ACCESS_PERMISSIONS = ['ot:view', 'ot:reports_view', 'ot:manage', 'ot_manage'];

export const getUserPermissionsList = (user) => {
    if (!user) return [];
    const top = Array.isArray(user.permissions) ? user.permissions : [];
    const nested = Array.isArray(user?._roleData?.permissions) ? user._roleData.permissions : [];
    return top.length >= nested.length ? top : [...new Set([...top, ...nested])];
};

export const hasAnyOtPermission = (user, required = OT_PERMISSIONS) => {
    const perms = getUserPermissionsList(user);
    if (perms.includes('*')) return true;
    return required.some((perm) => perms.includes(perm));
};

export const hasExplicitOtPermission = (user, required = OT_PERMISSIONS) => {
    const perms = getUserPermissionsList(user);
    return required.some((perm) => perms.includes(perm));
};

export const getDefaultOtLandingPath = (user) => {
    const perms = getUserPermissionsList(user);
    if (perms.includes('*') || perms.includes('ot:manage') || perms.includes('ot_manage') || perms.includes('ot:view')) {
        return '/ot/dashboard';
    }
    if (perms.includes('ot:schedule') || perms.includes('ot:cancel')) {
        return '/ot/schedule';
    }
    if (perms.includes('ot:surgery_plan')) {
        return '/ot/planned';
    }
    if (perms.includes('ot:workflow')) {
        return '/ot/in-progress';
    }
    if (perms.includes('ot:rooms_manage')) {
        return '/ot/rooms/manage';
    }
    if (perms.includes('ot:reports_view')) {
        return '/ot/reports';
    }
    return '/ot/dashboard';
};
