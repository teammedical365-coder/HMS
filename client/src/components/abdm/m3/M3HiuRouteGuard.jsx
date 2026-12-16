import React from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { FiLock, FiArrowLeft } from 'react-icons/fi';
import { useAuth } from '../../../store/hooks';
import { canAccessM3HiuStaffRoute, getM3UserRoleProfile, getCurrentAuthUser } from '../../../utils/abdmAccess';

/**
 * Route guard dedicated to provider ABDM HIU routes (/doctor/abdm-hiu, /abdm/hiu).
 * Enforces parity with backend `evaluateM3Access` (blocking demo users, excluded non-clinical roles,
 * and rendering an explicit 403 Unauthorized state instead of blank UI on direct URL access).
 */
const M3HiuRouteGuard = ({ children }) => {
    const navigate = useNavigate();
    const { user, token } = useAuth();
    const activeToken = token || (typeof localStorage !== 'undefined' ? (localStorage.getItem('token') || localStorage.getItem('superadmin_token')) : null);
    const activeUser = (user && Object.keys(user).length > 0)
        ? user
        : (getCurrentAuthUser({ context: 'staff' }) || getCurrentAuthUser());

    if (!activeToken || !activeUser) {
        return <Navigate to="/login" replace />;
    }

    const authorized = canAccessM3HiuStaffRoute(activeUser);
    if (!authorized) {
        const profile = getM3UserRoleProfile(activeUser);
        const fallbackPath = profile.isPlatformAdmin
            ? '/supremeadmin?tab=abdm-readiness'
            : (activeUser.dashboardPath || (profile.isPatient ? '/patient/dashboard' : '/my-dashboard'));
        let reason = 'Your current department role or permission set does not authorize access to the ABDM M3 HIU clinical workspace.';
        if (profile.isPlatformAdmin) {
            reason = 'Super Admin manages platform readiness, facility HIP/HIU mapping, and global monitoring only. Patient-level HIU operations are handled by each facility\'s Hospital Admin and Doctors.';
        } else if (profile.isDemo && !activeUser?.isPacificDemo) {
            reason = 'Demo mode accounts are strictly restricted from ABDM HIE-CM v3 HIU endpoints and clinical health information retrieval.';
        } else if (profile.isPatient) {
            reason = 'Patients may inspect only their own retrieved external records from Patient Dashboard → Medical Records.';
        }

        return (
            <div style={{ padding: '32px 20px', maxWidth: '680px', margin: '36px auto' }} data-testid="abdm-hiu-unauthorized">
                <div style={{
                    background: '#ffffff',
                    border: '1px solid #fecaca',
                    borderRadius: '14px',
                    padding: '28px',
                    boxShadow: '0 4px 16px rgba(15, 23, 42, 0.06)',
                    textAlign: 'center',
                }}>
                    <div style={{
                        width: '56px',
                        height: '56px',
                        borderRadius: '50%',
                        background: '#fef2f2',
                        color: '#dc2626',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '24px',
                        marginBottom: '14px',
                    }}>
                        <FiLock />
                    </div>
                    <h2 style={{ margin: '0 0 8px', fontSize: '1.15rem', color: '#0f172a' }}>
                        403 — Unauthorized ABDM HIU Access
                    </h2>
                    <p style={{ margin: '0 0 18px', fontSize: '0.88rem', color: '#475569', lineHeight: 1.5 }}>
                        {reason}
                    </p>
                    <button
                        type="button"
                        onClick={() => navigate(fallbackPath, { replace: true })}
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '8px',
                            padding: '9px 18px',
                            borderRadius: '8px',
                            border: 'none',
                            background: '#1d4ed8',
                            color: '#ffffff',
                            fontWeight: 600,
                            fontSize: '0.86rem',
                            cursor: 'pointer',
                        }}
                    >
                        <FiArrowLeft /> Return to Dashboard
                    </button>
                </div>
            </div>
        );
    }

    return children;
};

export default M3HiuRouteGuard;
