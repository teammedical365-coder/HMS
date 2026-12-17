/**
 * tenantMiddleware.js — Hospital-ID-based Multi-Tenant Routing Middleware
 *
 * For every authenticated API request, this middleware:
 *   1. Reads hospitalId from the JWT token (already decoded by verifyToken)
 *   2. Gets/creates the Mongoose connection for that hospital's database
 *   3. Attaches req.tenantDb and req.hospitalId so any route can use it
 *
 * Routes that DON'T need tenant isolation (central admin, hospital listing)
 * can skip this middleware entirely.
 */

const mongoose = require('mongoose');
const { getTenantConnection } = require('../db/tenantDb');

const PLATFORM_ADMIN_ROLES = new Set(['superadmin', 'centraladmin']);

function isPlatformAdminUser(user) {
    if (!user || typeof user !== 'object') return false;
    const roleRaw = String(user._roleData?.name || user.roleName || user.role || '')
        .toLowerCase()
        .trim()
        .replace(/[\s_-]+/g, '');
    return PLATFORM_ADMIN_ROLES.has(roleRaw);
}

exports.isPlatformAdminUser = isPlatformAdminUser;

function isOfflineUnitTestMode() {
    return (
        process.env.NODE_ENV !== 'production' &&
        mongoose.connection.readyState === 0 &&
        !process.env.MONGODB_URL &&
        !process.env.MONGO_URI
    );
}

/**
 * Middleware: resolves the tenant DB from req.user.hospitalId (set by verifyToken).
 * - Platform admins (superadmin / centraladmin) operate on Master DB unless explicitly scoped.
 * - All non-platform accounts MUST carry a valid hospitalId; missing hospitalId is rejected (403).
 */
exports.resolveTenant = async (req, res, next) => {
    try {
        if (isPlatformAdminUser(req.user)) {
            req.tenantDb = null;
            req.hospitalId = null;
            return next();
        }

        const rawHospId = req.user?.hospitalId;
        const hospitalId = rawHospId ? String(typeof rawHospId === 'object' ? (rawHospId._id || rawHospId.id || '') : rawHospId).trim() : '';
        if (!hospitalId) {
            return res.status(403).json({
                success: false,
                message: 'Hospital tenant context is required for this account.',
            });
        }

        if (isOfflineUnitTestMode()) {
            req.tenantDb = null;
            req.hospitalId = hospitalId;
            return next();
        }

        const tenantDb = await getTenantConnection(hospitalId);
        req.tenantDb = tenantDb;
        req.hospitalId = rawHospId;
        next();
    } catch (err) {
        console.error('CRITICAL TENANT TRACE:', err.stack);
        return res.status(500).json({
            success: false,
            message: 'Failed to connect to hospital database. Please try again.',
        });
    }
};

/**
 * Middleware: strict hospital-only tenant enforcement.
 * Rejects superadmin/centraladmin (unless they use dedicated platform routes) AND any request
 * without a valid resolved hospitalId + tenantDb (in live DB mode).
 */
exports.requireTenant = async (req, res, next) => {
    await exports.resolveTenant(req, res, () => {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        if (!hospitalId) {
            return res.status(400).json({
                success: false,
                message: 'This operation requires a hospital context. Ensure you are logged in as hospital staff.',
            });
        }
        if (!req.tenantDb && !isOfflineUnitTestMode()) {
            return res.status(400).json({
                success: false,
                message: 'This operation requires a hospital tenant database connection.',
            });
        }
        req.hospitalId = hospitalId;
        next();
    });
};

/**
 * Middleware: for endpoints shared between hospital staff (locked to own JWT hospitalId)
 * and platform admins (who may target a specific hospitalId or query platform-wide when allowed).
 */
exports.requireHospitalScope = (allowPlatformAdminGlobal = false) => async (req, res, next) => {
    await exports.resolveTenant(req, res, async () => {
        try {
            if (!isPlatformAdminUser(req.user)) {
                const hospitalId = req.hospitalId || req.user?.hospitalId;
                if (!hospitalId || (!req.tenantDb && !isOfflineUnitTestMode())) {
                    return res.status(403).json({
                        success: false,
                        message: 'Hospital tenant context is required.',
                    });
                }
                req.hospitalId = hospitalId;
                return next();
            }

            const targetId = String(
                req.params?.hospitalId ||
                req.query?.hospitalId ||
                req.headers?.['x-hospital-id'] ||
                req.body?.hospitalId ||
                ''
            ).trim();

            if (!targetId) {
                if (allowPlatformAdminGlobal) {
                    req.hospitalId = null;
                    req.tenantDb = null;
                    return next();
                }
                return res.status(400).json({
                    success: false,
                    message: 'Target hospitalId is required for platform admin operation.',
                });
            }

            if (!mongoose.Types.ObjectId.isValid(targetId)) {
                return res.status(400).json({ success: false, message: 'Invalid hospitalId format.' });
            }

            req.hospitalId = targetId;
            req.tenantDb = isOfflineUnitTestMode() ? null : await getTenantConnection(targetId);
            return next();
        } catch (err) {
            console.error('CRITICAL TENANT SCOPE TRACE:', err.stack);
            return res.status(500).json({
                success: false,
                message: 'Failed to resolve hospital scope.',
            });
        }
    });
};
