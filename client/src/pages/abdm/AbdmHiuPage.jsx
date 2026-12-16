import React from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FiArrowLeft, FiShield } from 'react-icons/fi';
import { useAuth } from '../../store/hooks';
import AbdmHiuDashboard from '../../components/abdm/m3/AbdmHiuDashboard';
import { getCurrentAuthUser, getM3UserRoleProfile } from '../../utils/abdmAccess';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

/**
 * Staff HIU route wrapper (/abdm/hiu and /doctor/abdm-hiu).
 *
 * Security invariants:
 * - Strictly tenant-scoped: non-platform staff NEVER override hospitalId via URL query or manual inputs.
 * - Platform Super Admin is blocked by M3HiuRouteGuard (Super Admin manages readiness/config only).
 * - Optional ?patientId= is accepted only as a valid 24-hex ObjectId for patient-scoped doctor/staff entry.
 */
const AbdmHiuPage = () => {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const rawPatientId = (searchParams.get('patientId') || '').trim();
    const patientIdFromQuery = OBJECT_ID_REGEX.test(rawPatientId) ? rawPatientId : '';
    const { user: authStateUser } = useAuth();
    const user = (authStateUser && Object.keys(authStateUser).length > 0)
        ? authStateUser
        : (getCurrentAuthUser({ context: 'staff' }) || getCurrentAuthUser());
    const profile = getM3UserRoleProfile(user);

    const isReceptionStaff = ['reception', 'receptionist', 'frontdesk'].includes(profile.roleCompact);
    const dashboardReturnPath = profile.isHospitalAdmin
        ? '/hospitaladmin'
        : (isReceptionStaff
            ? '/reception/dashboard'
            : (profile.isClinicalPractitioner ? '/doctor/dashboard' : '/'));

    const portalContext = profile.isHospitalAdmin
        ? 'hospitaladmin'
        : (profile.isClinicalPractitioner ? 'doctor' : 'staff');

    return (
        <div style={{ maxWidth: 1440, margin: '0 auto', padding: '14px 18px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <button
                        type="button"
                        onClick={() => navigate(dashboardReturnPath)}
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '6px 12px',
                            borderRadius: 8,
                            border: '1px solid #cbd5e1',
                            background: '#fff',
                            color: '#1e293b',
                            fontWeight: 600,
                            fontSize: 13,
                            cursor: 'pointer',
                        }}
                    >
                        <FiArrowLeft /> Back to Dashboard
                    </button>
                    <span
                        data-testid="abdm-hiu-tenant-scope-pill"
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '5px 11px',
                            borderRadius: 999,
                            background: '#eff6ff',
                            border: '1px solid #bfdbfe',
                            color: '#1e40af',
                            fontSize: 12,
                            fontWeight: 600,
                        }}
                    >
                        <FiShield size={13} /> Facility Context Auto-Resolved from Authenticated Session
                    </span>
                </div>
            </div>

            <div data-testid="abdm-hiu-page-workspace">
                <AbdmHiuDashboard
                    patientId={patientIdFromQuery || undefined}
                    portalContext={portalContext}
                    authUser={user}
                />
            </div>
        </div>
    );
};

export default AbdmHiuPage;
