const User = require('../models/user.model');
const Role = require('../models/role.model');

const SYSTEM_EXCLUDED_ROLES = new Set(['patient', 'user', 'centraladmin', 'superadmin', 'hospitaladmin']);

const isDoctorRoleName = (roleName) => {
    const r = String(roleName || '').toLowerCase().trim();
    return r === 'doctor' || r === 'clinic doctor' || (r.includes('doctor') && !r.includes('assistant'));
};

const isEnterprisePlanHospital = (hospitalDoc) => {
    if (!hospitalDoc) return false;
    if (hospitalDoc.clinicType === 'clinic') return false;
    const plan = hospitalDoc.subscriptionPlan || 'enterprise';
    return plan === 'enterprise' || plan === 'none';
};

const normalizeEnterpriseLimits = (limits) => {
    if (!limits || typeof limits !== 'object') return null;
    const totalLogins = limits.totalLogins !== null && limits.totalLogins !== undefined && limits.totalLogins !== ''
        ? Number(limits.totalLogins)
        : null;
    const maxDoctors = limits.maxDoctors !== null && limits.maxDoctors !== undefined && limits.maxDoctors !== ''
        ? Number(limits.maxDoctors)
        : null;
    const maxStaff = limits.maxStaff !== null && limits.maxStaff !== undefined && limits.maxStaff !== ''
        ? Number(limits.maxStaff)
        : null;

    if (totalLogins === null && maxDoctors === null && maxStaff === null) return null;
    return { totalLogins, maxDoctors, maxStaff };
};

const validateEnterpriseLimitsPayload = (rawLimits, { required = true } = {}) => {
    const normalized = normalizeEnterpriseLimits(rawLimits);
    if (!normalized) {
        if (!required) return { valid: true, limits: undefined };
        return {
            valid: false,
            message: 'Enterprise hospitals require Login & Role Quota Allocation (Total Logins, Max Doctors, and Max Staff).'
        };
    }

    const { totalLogins, maxDoctors, maxStaff } = normalized;
    if (totalLogins === null || maxDoctors === null || maxStaff === null) {
        return {
            valid: false,
            message: 'Total Logins, Max Doctors, and Max Staff are all required for Enterprise plan hospitals.'
        };
    }

    if (!Number.isInteger(totalLogins) || totalLogins < 1) {
        return { valid: false, message: 'Total Logins / Roles must be a whole number of at least 1.' };
    }
    if (!Number.isInteger(maxDoctors) || maxDoctors < 0) {
        return { valid: false, message: 'Max Doctors must be a non-negative whole number (0 or greater).' };
    }
    if (!Number.isInteger(maxStaff) || maxStaff < 0) {
        return { valid: false, message: 'Max Staff must be a non-negative whole number (0 or greater).' };
    }
    if (maxDoctors + maxStaff > totalLogins) {
        return {
            valid: false,
            message: `Max Doctors (${maxDoctors}) + Max Staff (${maxStaff}) cannot exceed Total Logins (${totalLogins}).`
        };
    }

    return { valid: true, limits: { totalLogins, maxDoctors, maxStaff } };
};

const hasConfiguredEnterpriseQuota = (hospitalDoc) => {
    if (!isEnterprisePlanHospital(hospitalDoc)) return false;
    const limits = normalizeEnterpriseLimits(hospitalDoc.enterpriseLimits);
    if (!limits) return false;
    return Number.isFinite(limits.totalLogins) || Number.isFinite(limits.maxDoctors) || Number.isFinite(limits.maxStaff);
};

async function getHospitalLoginUsageMap(hospitalIds) {
    const ids = (hospitalIds || []).filter(Boolean);
    if (ids.length === 0) return new Map();

    const [roles, users] = await Promise.all([
        Role.find({ $or: [{ hospitalId: { $in: ids } }, { hospitalId: null }] }).select('_id name').lean(),
        User.find({ hospitalId: { $in: ids }, isActive: { $ne: false } }).select('hospitalId role').lean()
    ]);

    const roleNameById = new Map(roles.map(r => [String(r._id), r.name]));
    const usageMap = new Map();
    for (const id of ids) {
        usageMap.set(String(id), { currentDoctors: 0, currentStaff: 0, currentTotalLogins: 0 });
    }

    for (const u of users) {
        const hid = String(u.hospitalId || '');
        const stats = usageMap.get(hid);
        if (!stats) continue;

        let resolvedRole = '';
        if (u.role && typeof u.role === 'object' && u.role.name) {
            resolvedRole = u.role.name;
        } else if (u.role && roleNameById.has(String(u.role))) {
            resolvedRole = roleNameById.get(String(u.role));
        } else if (typeof u.role === 'string') {
            resolvedRole = u.role;
        }

        const rLower = String(resolvedRole || '').toLowerCase().trim();
        if (!rLower || SYSTEM_EXCLUDED_ROLES.has(rLower)) continue;

        if (isDoctorRoleName(rLower)) {
            stats.currentDoctors += 1;
        } else {
            stats.currentStaff += 1;
        }
        stats.currentTotalLogins = stats.currentDoctors + stats.currentStaff;
    }

    return usageMap;
}

async function getEnterpriseLoginUsage(hospitalId) {
    if (!hospitalId) return { currentDoctors: 0, currentStaff: 0, currentTotalLogins: 0 };
    const map = await getHospitalLoginUsageMap([hospitalId]);
    return map.get(String(hospitalId)) || { currentDoctors: 0, currentStaff: 0, currentTotalLogins: 0 };
}

/**
 * Strictly enforce Enterprise Plan custom login/role limits.
 * Returns { allowed: true, usage } or { allowed: false, status: 403, message, usage }.
 * Non-Enterprise hospitals or Enterprise hospitals without configured enterpriseLimits pass untouched.
 */
async function checkEnterpriseQuotaForCreate({ hospitalDoc, accountType }) {
    if (!hasConfiguredEnterpriseQuota(hospitalDoc)) {
        return { allowed: true };
    }

    const limits = normalizeEnterpriseLimits(hospitalDoc.enterpriseLimits);
    const usage = await getEnterpriseLoginUsage(hospitalDoc._id);

    if (accountType === 'doctor') {
        if (Number.isFinite(limits.maxDoctors) && usage.currentDoctors >= limits.maxDoctors) {
            return {
                allowed: false,
                status: 403,
                message: `Enterprise plan doctor login limit reached (${usage.currentDoctors}/${limits.maxDoctors}). Contact Super Admin to increase your quota.`,
                usage,
                limits,
            };
        }
    } else if (accountType === 'staff') {
        if (Number.isFinite(limits.maxStaff) && usage.currentStaff >= limits.maxStaff) {
            return {
                allowed: false,
                status: 403,
                message: `Enterprise plan staff login limit reached (${usage.currentStaff}/${limits.maxStaff}). Contact Super Admin to increase your quota.`,
                usage,
                limits,
            };
        }
    }

    if (Number.isFinite(limits.totalLogins) && usage.currentTotalLogins >= limits.totalLogins) {
        return {
            allowed: false,
            status: 403,
            message: `Enterprise plan total login limit reached (${usage.currentTotalLogins}/${limits.totalLogins}).`,
            usage,
            limits,
        };
    }

    return { allowed: true, usage, limits };
}

module.exports = {
    isDoctorRoleName,
    isEnterprisePlanHospital,
    hasConfiguredEnterpriseQuota,
    validateEnterpriseLimitsPayload,
    getHospitalLoginUsageMap,
    getEnterpriseLoginUsage,
    checkEnterpriseQuotaForCreate,
};
