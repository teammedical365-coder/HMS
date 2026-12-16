const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/user.model');
const Role = require('../models/role.model');
const Hospital = require('../models/hospital.model');
const jwt = require('jsonwebtoken');

const { JWT_SECRET, JWT_EXPIRES_IN } = require('../config/jwt');
const { loginLimiter, signupLimiter } = require('../middleware/rateLimiter');
const validatePassword = require('../utils/validatePassword');
const { verifyToken, invalidateAuthCache } = require('../middleware/auth.middleware');
const TokenBlacklist = require('../models/tokenBlacklist.model');
const auditLog = require('../middleware/audit.middleware');
const { v4: uuidv4 } = require('uuid');
const { isDemoAccount, isDemoHospital, isPredefinedDemoUser, resolveDemoHospitalId } = require('../config/demoConfig');

/**
 * Helper: Build user response with full role data
 */
async function buildUserResponse(user) {
  let roleData = null;
  let roleName = null;

  const specialRoles = ['superadmin', 'centraladmin', 'hospitaladmin'];

  if (specialRoles.includes(user.role)) {
    roleName = user.role;
    const isCentral = user.role === 'centraladmin' || user.role === 'superadmin';
    roleData = {
      name: user.role,
      permissions: isCentral ? ['*'] : ['admin_manage_roles', 'admin_view_stats'],
      dashboardPath: isCentral ? '/supremeadmin' : '/hospitaladmin',
      navLinks: [],
      isSystemRole: true
    };
  } else if (user.role) {
    roleData = await Role.findById(user.role);
    roleName = roleData ? roleData.name : null;
  }

  const isDemoTenant = isDemoHospital(user.hospitalId);
  const isPredefinedDemo = isPredefinedDemoUser(user);

  return {
    id: user._id,
    name: user.name,
    email: user.email,
    role: roleName, // String name for display
    roleId: user.role, // ObjectId or special string
    patientId: user.patientId || null,
    hospitalId: user.hospitalId || null,
    permissions: roleData ? roleData.permissions : [],
    dashboardPath: roleData ? roleData.dashboardPath : '/',
    navLinks: roleData ? roleData.navLinks : [],
    lastLogin: user.lastLogin || null,
    ...(isDemoTenant ? { isDemo: true, isDemoTenant: true, isDemoUser: isPredefinedDemo } : {})
  };
}

// Signup Route
router.post('/signup', signupLimiter, async (req, res) => {
  try {
    let { name, email, password } = req.body;

    let cleanPhone = req.body.phone ? String(req.body.phone).trim() : '';

    if (cleanPhone) {
        if (cleanPhone.startsWith('+91') && cleanPhone.length > 10) cleanPhone = cleanPhone.substring(3);
        else if (cleanPhone.startsWith('91') && cleanPhone.length > 10) cleanPhone = cleanPhone.substring(2);
        else if (cleanPhone.startsWith('0') && cleanPhone.length > 10) cleanPhone = cleanPhone.substring(1);
        cleanPhone = cleanPhone.replace(/\D/g, '').slice(0, 10);
        
        if (!/^\d{10}$/.test(cleanPhone)) {
            return res.status(400).json({
                success: false,
                message: "Validation Error",
                errors: { phone: "Phone number must be exactly 10 digits." }
            });
        }
    }

    if (!name || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, email, and password are required' });
    }
    const pwErr = validatePassword(password);
    if (pwErr) return res.status(400).json({ success: false, message: pwErr });

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User with this email already exists'
      });
    }

    // Find the default "Patient" or "User" role from the DB
    let defaultRole = await Role.findOne({ name: { $in: ['Patient', 'patient', 'User', 'user'] } });
    if (!defaultRole) {
      // Fallback: create a minimal patient role if none exists
      defaultRole = await Role.create({
        name: 'Patient',
        description: 'Default patient role',
        permissions: ['patient_view'],
        dashboardPath: '/dashboard',
        navLinks: [
          { label: 'Services', path: '/services' },
          { label: 'Doctors', path: '/doctors' },
          { label: 'Appointment', path: '/appointment' },
          { label: 'Lab Reports', path: '/lab-reports' },
          { label: 'Dashboard', path: '/dashboard' }
        ],
        isSystemRole: false
      });
    }

    // Generate Persistent Patient ID (P-101, P-102...)
    let patientId = 'P-101';
    try {
      const lastUser = await User.findOne({
        patientId: { $exists: true, $ne: null }
      }).sort({ createdAt: -1 });

      if (lastUser && lastUser.patientId) {
        const parts = lastUser.patientId.split('-');
        if (parts.length === 2 && !isNaN(parts[1])) {
          const nextNum = parseInt(parts[1]) + 1;
          patientId = `P-${nextNum}`;
        }
      }
    } catch (pidError) {
      console.warn('Error generating patientId, using fallback', pidError);
    }

    // Create new user with dynamic role reference
    const user = new User({
      name,
      email,
      password,
      phone: cleanPhone,
      role: defaultRole._id, // ObjectId reference to Role
      patientId: patientId
    });

    await user.save();

    // Generate JWT token — include hospitalId for tenant DB routing
    const token = jwt.sign(
      {
        jti: uuidv4(),
        userId: user._id,
        email: user.email,
        roleId: String(defaultRole._id),
        hospitalId: user.hospitalId ? String(user.hospitalId) : null,
        tv: user.tokenVersion ?? 0,
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    const userData = await buildUserResponse(user);

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      user: userData,
      token
    });
  } catch (error) {
    console.error('Signup error:', error);

    // Handle duplicate key error
    if (error.code === 11000) {
      if (error.keyPattern && error.keyPattern.email) {
        return res.status(400).json({ success: false, message: 'User with this email already exists' });
      }
      if (error.keyPattern && error.keyPattern.username) {
        await User.collection.dropIndex('username_1').catch(() => { });
        return res.status(500).json({ success: false, message: 'System update in progress. Please try again.' });
      }
    }

    res.status(500).json({
      success: false,
      message: 'Error creating user',
    });
  }
});

// Login Route
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password, hospitalId, hospitalSlug, tenantId } = req.body;

    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Valid email and password strings are required' });
    }

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      return res.status(400).json({ success: false, message: 'Valid email address format is required' });
    }

    const normalizedEmail = trimmedEmail.toLowerCase();
    
    let resolvedHospitalId = isDemoHospital(hospitalId) ? resolveDemoHospitalId(hospitalId) : hospitalId;
    if (!resolvedHospitalId && (hospitalSlug || tenantId)) {
        if (isDemoHospital(hospitalSlug || tenantId)) {
            resolvedHospitalId = resolveDemoHospitalId(hospitalSlug || tenantId);
        } else {
            const rawSlug = String(hospitalSlug || tenantId).toLowerCase().trim();
            let cleanSlug = rawSlug;
            if (cleanSlug.endsWith('.medical365.in')) {
                cleanSlug = cleanSlug.replace('.medical365.in', '');
            } else if (cleanSlug.endsWith('.localhost')) {
                cleanSlug = cleanSlug.replace('.localhost', '');
            }
            const noDashSlug = cleanSlug.replace(/-/g, '');
            const withDashSlug = cleanSlug.replace(/\s+/g, '-');

            const hospital = await Hospital.findOne({
                $or: [
                    { slug: cleanSlug },
                    { slug: noDashSlug },
                    { slug: withDashSlug },
                    { customDomain: rawSlug },
                    { customDomain: cleanSlug }
                ]
            });

            if (hospital) {
                resolvedHospitalId = hospital._id;
            } else {
                console.log(`[Auth] Login note: Tenant slug '${rawSlug}' not found in database.`);
            }
        }
    }

    let user = null;
    if (resolvedHospitalId) {
        user = await User.findOne({ email: normalizedEmail, hospitalId: resolvedHospitalId });
    }
    if (!user) {
        const fallbackUser = await User.findOne({ email: normalizedEmail });
        if (fallbackUser) {
            if (['superadmin', 'centraladmin', 'hospitaladmin'].includes(fallbackUser.role)) {
                user = fallbackUser;
            } else if (!resolvedHospitalId || String(fallbackUser.hospitalId) === String(resolvedHospitalId)) {
                user = fallbackUser;
            }
        }
    }

    if (!user) {
      if (resolvedHospitalId) {
          console.log(`[Auth] User '${normalizedEmail}' not found in hospital tenant '${resolvedHospitalId}'.`);
          return res.status(401).json({ success: false, message: 'User not found in this hospital tenant.' });
      }
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Central admins must use their dedicated login pages — use generic message to avoid enumeration
    if (user.role === 'superadmin' || user.role === 'centraladmin') {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }


    // Validate password FIRST to fail-fast on bad attempts without hitting Role DB queries
    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Dynamic validation: user must have a valid role assigned
    if (!user.role) {
      return res.status(403).json({ success: false, message: 'No role assigned. Contact admin.' });
    }

    // Verify the role exists in the DB (handle both ObjectId and legacy string)
    let roleData = null;
    const normalizedStrRole = typeof user.role === 'string' ? user.role.toLowerCase().trim().replace(/[\s_-]+/g, '') : '';
    if (user.role === 'hospitaladmin' || normalizedStrRole === 'hospitaladmin') {
      roleData = {
          name: 'hospitaladmin',
          permissions: ['admin_manage_roles', 'admin_view_stats'],
          dashboardPath: '/hospitaladmin',
          navLinks: [],
          isSystemRole: true
      };
    } else {
      if (mongoose.Types.ObjectId.isValid(user.role)) {
        roleData = await Role.findById(user.role).lean();
      }
      // Fallback: legacy string like 'admin', 'doctor' — look up by name
      if (!roleData) {
        roleData = await Role.findOne({
          hospitalId: user.hospitalId || null,
          name: { $regex: new RegExp(`^${user.role}$`, 'i') }
        }).lean();
        if (!roleData && user.hospitalId) {
          roleData = await Role.findOne({
            hospitalId: null,
            name: { $regex: new RegExp(`^${user.role}$`, 'i') }
          }).lean();
        }
        // Auto-migrate to ObjectId
        if (roleData) {
          await User.updateOne({ _id: user._id }, { role: roleData._id });
          user.role = roleData._id;
        }
      }
    }
    if (!roleData) {
      return res.status(403).json({ success: false, message: 'Your assigned role no longer exists. Contact admin.' });
    }

    if (roleData.name && ['superadmin', 'centraladmin'].includes(roleData.name.toLowerCase())) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // STRICT HOSPITAL ROW-LEVEL SECURITY CHECK
    const globalAdminRoles = ['superadmin', 'centraladmin'];
    const userRoleStr = roleData.name ? roleData.name.toLowerCase() : '';
    const isGlobalAdmin = globalAdminRoles.includes(userRoleStr);

    if (!isGlobalAdmin) {
        if (hospitalId) {
            // Staff/HospitalAdmin attempting to log in via a specific slug portal
            if (!user.hospitalId || String(user.hospitalId) !== String(hospitalId)) {
                return res.status(403).json({ success: false, message: 'Access denied: You are not authorized for this clinic. Check the URL.' });
            }
        }
        // (Relaxed) If hospitalId is NOT provided (central login), we allow login.
        // The frontend will automatically redirect the user to their respective clinic portal using the returned tenant payload.
    } else {
        // Global Admins should not be logging in via a specific hospital portal URL (they don't have one)
        if (hospitalId) {
            return res.status(403).json({ success: false, message: 'Global Admins must use the Central Admin login, not a clinic portal.' });
        }
    }

    // If MFA is enabled, issue a short-lived pre-auth token instead of a full session token.
    // Check mfaEnabled directly from the already-fetched user document (eliminates redundant DB query)
    if (user.mfaEnabled) {
      const preAuthToken = jwt.sign(
        { mfa_pending: true, userId: String(user._id) },
        JWT_SECRET,
        { expiresIn: '5m' }
      );
      return res.json({ success: true, mfaRequired: true, preAuthToken });
    }

    const isDemoTenant = isDemoHospital(user.hospitalId);
    const isPredefinedDemo = isPredefinedDemoUser(user);

    const token = jwt.sign(
      {
        jti: uuidv4(),
        userId: user._id,
        email: user.email,
        roleId: String(user.role),
        hospitalId: user.hospitalId ? String(user.hospitalId) : null,
        tv: user.tokenVersion ?? 0,
        ...(isDemoTenant ? { isDemo: true, isDemoTenant: true, isDemoUser: isPredefinedDemo } : {})
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    // Build user response with role data (roleData is already fetched above)
    let clinicType = null;
    let subscriptionPlan = null;
    let tenant = null;
    if (user.hospitalId) {
      try {
        const hosp = await Hospital.findById(user.hospitalId).select('name slug clinicType subscriptionPlan');
        if (hosp) {
            clinicType = hosp.clinicType || 'hospital';
            subscriptionPlan = hosp.subscriptionPlan || 'none';
            tenant = {
                name: hosp.name,
                slug: hosp.slug,
                subdomain: `${hosp.slug}.medical365.in`,
                ...(isDemoTenant ? { isDemo: true, isDemoTenant: true } : {})
            };
        }
      } catch (_) {}
    }

    const now = new Date();
    await User.findByIdAndUpdate(user._id, { $set: { lastLogin: now } });

    const userData = {
      id: user._id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: roleData.name,
      roleId: String(user.role),
      patientId: user.patientId || null,
      hospitalId: user.hospitalId ? String(user.hospitalId) : null,
      clinicType,
      subscriptionPlan,
      permissions: roleData.permissions || [],
      dashboardPath: roleData.dashboardPath || '/',
      navLinks: roleData.navLinks || [],
      lastLogin: now,
      ...(isDemoTenant ? { isDemo: true, isDemoTenant: true, isDemoUser: isPredefinedDemo } : {})
    };

    res.json({
      success: true,
      message: 'Login successful',
      user: userData,
      token,
      tenant,
      ...(isDemoTenant ? { isDemo: true, isDemoTenant: true, isDemoUser: isPredefinedDemo } : {})
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Error during login' });
  }
});

// POST /api/auth/revoke-all-sessions — bump tokenVersion to invalidate every outstanding token for this user
router.post('/revoke-all-sessions', verifyToken, async (req, res) => {
    try {
        await require('../models/user.model').findByIdAndUpdate(
            req.user._id,
            { $inc: { tokenVersion: 1 } }
        );
        res.json({ success: true, message: 'All sessions revoked. Please log in again on all devices.' });
    } catch {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// POST /api/auth/logout — blacklist the current token so it can never be reused
router.post('/logout', verifyToken, auditLog('STAFF_LOGOUT'), async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const token = authHeader.split(' ')[1];
        const decoded = require('jsonwebtoken').decode(token);

        if (decoded?.jti && decoded?.exp) {
            await TokenBlacklist.create({
                jti: decoded.jti,
                expireAt: new Date(decoded.exp * 1000),
            });
        }

        // Deactivate the session record
        if (decoded?.sessionId) {
            const Session = require('../models/session.model');
            await Session.updateOne(
                { sessionId: decoded.sessionId, userId: decoded.userId },
                { isActive: false, logoutTime: new Date() }
            );
        }

        // Invalidate in-memory auth cache immediately
        invalidateAuthCache({ userId: decoded?.userId, jti: decoded?.jti, token });

        res.json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;