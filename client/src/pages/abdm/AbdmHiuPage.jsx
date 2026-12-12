import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FiArrowLeft, FiSearch, FiRefreshCw, FiDatabase } from 'react-icons/fi';
import { TopBar } from '../../components/layouts/DashboardLayout';
import AbdmHiuDashboard from '../../components/abdm/m3/AbdmHiuDashboard';
import { abdmPhase3API } from '../../utils/abdmApi';
import { isPlatformAdminForAbha, safeReadStorageJson } from '../../utils/abdmAccess';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

// eslint-disable-next-line react-refresh/only-export-components
export function isValidHospitalObjectId(rawValue) {
    if (typeof rawValue !== 'string') return false;
    return OBJECT_ID_REGEX.test(rawValue.trim());
}

/**
 * Full-page workspace for ABDM M3 (HIU) Consent & Health Information Exchange.
 * Accessible by doctors, clinical staff, hospital/clinic admins, and platform admins.
 */
const AbdmHiuPage = () => {
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const user = useMemo(() => safeReadStorageJson('user', {}), []);
    const role = String(user?.role || '').toLowerCase();
    const isPlatformAdmin = isPlatformAdminForAbha(user);
    const initialUrlHospitalId = useMemo(() => {
        const candidate = (searchParams.get('hospitalId') || '').trim();
        return isValidHospitalObjectId(candidate) ? candidate : '';
    }, [searchParams]);

    const [facilities, setFacilities] = useState([]);
    const [facilitiesLoading, setFacilitiesLoading] = useState(false);
    const [facilitiesError, setFacilitiesError] = useState('');
    const [facilitySearch, setFacilitySearch] = useState('');
    const [facilityTypeFilter, setFacilityTypeFilter] = useState('all');

    const [draftHospitalId, setDraftHospitalId] = useState(initialUrlHospitalId);
    const [appliedHospitalId, setAppliedHospitalId] = useState(initialUrlHospitalId);
    const [hospitalError, setHospitalError] = useState('');

    const backPath = role === 'superadmin' || role === 'centraladmin'
        ? '/supremeadmin'
        : role === 'hospitaladmin' || role === 'clinicadmin'
            ? '/hospitaladmin'
            : role === 'doctor' || role === 'clinicdoctor'
                ? '/doctor/dashboard'
                : '/';

    const loadPlatformFacilities = useCallback(async () => {
        if (!isPlatformAdmin) return;
        setFacilitiesLoading(true);
        setFacilitiesError('');
        try {
            const res = await abdmPhase3API.listBridgeFacilities({ limit: 250 });
            if (res?.success && Array.isArray(res.facilities)) {
                setFacilities(res.facilities);
            } else {
                setFacilities([]);
            }
        } catch (err) {
            setFacilitiesError(err?.response?.data?.message || err?.message || 'Failed to load hospital/clinic directory');
        } finally {
            setFacilitiesLoading(false);
        }
    }, [isPlatformAdmin]);

    useEffect(() => {
        if (!isPlatformAdmin) return undefined;
        let cancelled = false;
        Promise.resolve().then(() => {
            if (!cancelled) loadPlatformFacilities();
        });
        return () => { cancelled = true; };
    }, [isPlatformAdmin, loadPlatformFacilities]);

    const filteredFacilities = useMemo(() => {
        const needle = facilitySearch.trim().toLowerCase();
        return facilities.filter((f) => {
            if (facilityTypeFilter !== 'all' && f.facilityType !== facilityTypeFilter) return false;
            if (!needle) return true;
            return (
                String(f.name || '').toLowerCase().includes(needle) ||
                String(f.hipId || '').toLowerCase().includes(needle) ||
                String(f.code || '').toLowerCase().includes(needle) ||
                String(f.hospitalId || '').toLowerCase().includes(needle)
            );
        });
    }, [facilities, facilitySearch, facilityTypeFilter]);

    const selectedFacilityMeta = useMemo(
        () => facilities.find((f) => f.hospitalId === appliedHospitalId) || null,
        [facilities, appliedHospitalId]
    );

    const handleApplyHospitalId = (e) => {
        if (e && e.preventDefault) e.preventDefault();
        const trimmed = draftHospitalId.trim();
        if (!trimmed) {
            setHospitalError('Select a hospital or clinic from the directory above.');
            return;
        }
        if (!isValidHospitalObjectId(trimmed)) {
            setHospitalError('Selected facility has an invalid Hospital ID format.');
            return;
        }
        setHospitalError('');
        setAppliedHospitalId(trimmed);
        setSearchParams({ hospitalId: trimmed });
    };

    const handleSelectFromDropdown = (value) => {
        setDraftHospitalId(value);
        setHospitalError('');
        if (value && isValidHospitalObjectId(value)) {
            setAppliedHospitalId(value);
            setSearchParams({ hospitalId: value });
        } else if (!value) {
            setAppliedHospitalId('');
            setSearchParams({});
        }
    };

    const handleClearHospitalId = () => {
        setDraftHospitalId('');
        setAppliedHospitalId('');
        setHospitalError('');
        setSearchParams({});
    };

    return (
        <div style={{ minHeight: '100vh', background: '#f8fafc', display: 'flex', flexDirection: 'column' }}>
            <TopBar toggleSidebar={() => {}} sidebarOpen={false} />
            <div style={{ maxWidth: 1320, width: '100%', margin: '0 auto', padding: '18px 20px 36px', boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
                    <button
                        type="button"
                        onClick={() => navigate(backPath)}
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 13,
                            fontWeight: 600,
                            color: '#1d4ed8',
                            padding: '6px 12px',
                            borderRadius: 8,
                            background: '#eff6ff',
                            border: '1px solid #bfdbfe',
                            cursor: 'pointer',
                        }}
                    >
                        <FiArrowLeft /> Back to Dashboard
                    </button>

                    {isPlatformAdmin && (
                        <button
                            type="button"
                            onClick={loadPlatformFacilities}
                            disabled={facilitiesLoading}
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                padding: '6px 12px',
                                borderRadius: 8,
                                border: '1px solid #cbd5e1',
                                background: '#ffffff',
                                color: '#334155',
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                            }}
                        >
                            <FiRefreshCw /> {facilitiesLoading ? 'Loading Facilities...' : 'Refresh Facilities'}
                        </button>
                    )}
                </div>

                {isPlatformAdmin && (
                    <form
                        onSubmit={handleApplyHospitalId}
                        data-testid="m3-platform-facility-bar"
                        style={{
                            background: '#ffffff',
                            border: '1px solid #cbd5e1',
                            borderRadius: 12,
                            padding: '14px 16px',
                            marginBottom: 16,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                            boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
                        }}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <FiDatabase color="#2563eb" /> Super Admin Facility Context ({facilities.length} Database Facilities)
                            </div>
                            {selectedFacilityMeta && (
                                <span style={{ fontSize: 12, fontWeight: 600, color: '#1e3a8a', background: '#eff6ff', border: '1px solid #bfdbfe', padding: '3px 10px', borderRadius: 999 }}>
                                    Active: {selectedFacilityMeta.name} ({selectedFacilityMeta.facilityType === 'clinic' ? 'Clinic' : 'Hospital'}) • {selectedFacilityMeta.hipId ? `HIP: ${selectedFacilityMeta.hipId}` : selectedFacilityMeta.registrationStatus}
                                </span>
                            )}
                        </div>

                        {facilitiesError && (
                            <div style={{ fontSize: 12, color: '#991b1b', background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: 7, padding: '6px 10px' }}>
                                {facilitiesError}
                            </div>
                        )}

                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                            <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 180 }}>
                                <FiSearch size={14} style={{ position: 'absolute', left: 10, top: 10, color: '#64748b' }} />
                                <input
                                    type="text"
                                    value={facilitySearch}
                                    onChange={(e) => setFacilitySearch(e.target.value)}
                                    placeholder="Filter facilities by name, HIP ID, or code..."
                                    aria-label="Filter facilities"
                                    style={{
                                        width: '100%',
                                        padding: '7px 10px 7px 30px',
                                        borderRadius: 7,
                                        border: '1px solid #cbd5e1',
                                        fontSize: 13,
                                        boxSizing: 'border-box',
                                    }}
                                />
                            </div>

                            <select
                                value={facilityTypeFilter}
                                onChange={(e) => setFacilityTypeFilter(e.target.value)}
                                aria-label="Filter facility type"
                                style={{ padding: '7px 10px', borderRadius: 7, border: '1px solid #cbd5e1', fontSize: 13, background: '#fff' }}
                            >
                                <option value="all">All Types</option>
                                <option value="hospital">Hospitals</option>
                                <option value="clinic">Clinics</option>
                            </select>

                            <select
                                id="m3-platform-hospital-id"
                                data-testid="m3-platform-facility-select"
                                value={draftHospitalId}
                                onChange={(e) => handleSelectFromDropdown(e.target.value)}
                                style={{
                                    padding: '7px 10px',
                                    borderRadius: 7,
                                    border: `1px solid ${hospitalError ? '#dc2626' : '#93c5fd'}`,
                                    fontSize: 13,
                                    flex: '2 1 280px',
                                    minWidth: 240,
                                    background: '#ffffff',
                                    fontWeight: 600,
                                }}
                            >
                                <option value="">
                                    {facilitiesLoading
                                        ? 'Loading hospital & clinic records...'
                                        : `-- Select a Hospital or Clinic (${filteredFacilities.length}) --`}
                                </option>
                                {filteredFacilities.map((f) => (
                                    <option key={f.hospitalId} value={f.hospitalId}>
                                        {f.name} • {f.facilityType === 'clinic' ? 'Clinic' : 'Hospital'} — {f.hipId ? `HIP: ${f.hipId}` : 'Unregistered'} [{f.registrationStatus}]
                                    </option>
                                ))}
                            </select>

                            <button
                                type="submit"
                                style={{
                                    padding: '7px 14px',
                                    borderRadius: 7,
                                    border: 'none',
                                    background: '#1d4ed8',
                                    color: '#ffffff',
                                    fontSize: 12,
                                    fontWeight: 600,
                                    cursor: 'pointer',
                                }}
                            >
                                Apply Facility
                            </button>

                            {(appliedHospitalId || draftHospitalId) && (
                                <button
                                    type="button"
                                    onClick={handleClearHospitalId}
                                    style={{
                                        padding: '7px 12px',
                                        borderRadius: 7,
                                        border: '1px solid #cbd5e1',
                                        background: '#f8fafc',
                                        color: '#475569',
                                        fontSize: 12,
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                    }}
                                >
                                    Clear
                                </button>
                            )}
                        </div>

                        {hospitalError && (
                            <span style={{ fontSize: 12, color: '#dc2626', fontWeight: 600 }}>
                                {hospitalError}
                            </span>
                        )}
                    </form>
                )}

                <AbdmHiuDashboard
                    hospitalIdOverride={appliedHospitalId}
                    selectedFacilityMeta={selectedFacilityMeta}
                    portalContext="staff"
                />
            </div>
        </div>
    );
};

export default AbdmHiuPage;
