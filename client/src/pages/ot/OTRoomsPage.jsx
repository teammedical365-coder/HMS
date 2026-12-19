import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { FiBox, FiClock, FiActivity, FiCheckCircle, FiAlertTriangle } from 'react-icons/fi';
import { otAPI } from '../../utils/api';
import { useAuth } from '../../store/hooks';
import { hasAnyOtPermission, OT_ROOMS_MANAGE_PERMISSIONS } from '../../utils/otAccess';
import socket from '../../utils/socket';
import OTHeader from './OTHeader';
import { SurgeryDetailsModal } from './OTModals';

const OTRoomsPage = () => {
    const { user } = useAuth();
    const roleClean = String(user?.role || '').toLowerCase().replace(/\s+/g, '');
    const isHospitalAdmin = ['hospitaladmin', 'centraladmin', 'superadmin', 'admin'].includes(roleClean);
    const canManageRooms = isHospitalAdmin || hasAnyOtPermission(user, OT_ROOMS_MANAGE_PERMISSIONS);
    const manageRoomsPath = isHospitalAdmin ? '/hospitaladmin?tab=otrooms' : '/ot/rooms/manage';

    const [rooms, setRooms] = useState([]);
    const [summary, setSummary] = useState({ available: 0, inOt: 0, delayed: 0, scheduled: 0, maintenance: 0, total: 0 });
    const [loading, setLoading] = useState(true);
    const [lastUpdated, setLastUpdated] = useState(null);

    const [searchQuery, setSearchQuery] = useState('');
    const [activeFilter, setActiveFilter] = useState('ALL');

    const [selectedSurgery, setSelectedSurgery] = useState(null);
    const [showDetailsModal, setShowDetailsModal] = useState(false);

    const fetchRoomsData = useCallback(async () => {
        setLoading(true);
        try {
            const today = new Date().toISOString().split('T')[0];
            const res = await otAPI.getRoomStatus(today);
            if (res.success) {
                setRooms(res.rooms || []);
                if (res.summary) setSummary(res.summary);
            }
            setLastUpdated(new Date());
        } catch (err) {
            console.error('Fetch rooms error:', err);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchRoomsData();

        const handleUpdate = () => fetchRoomsData();
        socket.on('ot_update', handleUpdate);
        socket.on('ot_surgery_scheduled', handleUpdate);

        return () => {
            socket.off('ot_update', handleUpdate);
            socket.off('ot_surgery_scheduled', handleUpdate);
        };
    }, [fetchRoomsData]);

    const filteredRooms = rooms.filter(r => {
        if (searchQuery) {
            const q = searchQuery.toLowerCase();
            const rName = (r.name || '').toLowerCase();
            const rCode = (r.roomNumber || '').toLowerCase();
            const rType = (r.roomType || '').toLowerCase();
            const rDept = (r.department || '').toLowerCase();
            const proc = (r.currentSurgery?.procedure || r.nextSurgery?.procedure || '').toLowerCase();
            const sName = (r.currentSurgery?.surgeon || '').toLowerCase();
            const pName = (r.currentSurgery?.patientName || '').toLowerCase();
            if (!rName.includes(q) && !rCode.includes(q) && !rType.includes(q) && !rDept.includes(q) && !proc.includes(q) && !sName.includes(q) && !pName.includes(q)) {
                return false;
            }
        }

        const st = (r.status || '').toUpperCase();
        if (activeFilter === 'AVAILABLE') return st === 'AVAILABLE';
        if (activeFilter === 'SCHEDULED') return st === 'SCHEDULED';
        if (activeFilter === 'IN_OT') return st === 'IN OT' || st === 'IN_OT';
        if (activeFilter === 'DELAYED') return st === 'DELAYED';
        if (activeFilter === 'MAINTENANCE') return ['MAINTENANCE', 'UNAVAILABLE', 'INACTIVE'].includes(st);

        return true;
    });

    return (
        <div style={{ maxWidth: '1440px', margin: '0 auto', padding: '16px', fontFamily: "'Inter', sans-serif" }}>
            <OTHeader
                title="OT Rooms Live Suite Board"
                subtitle="Monitor real-time surgical occupancy, active procedures, and upcoming queued cases across Operation Theatre suites."
                lastUpdated={lastUpdated}
                loading={loading}
                onRefresh={fetchRoomsData}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                badgeCounts={{ roomsInUse: summary.inOt }}
            />

            {/* Room Summary KPI Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '14px', marginBottom: '20px' }}>
                <div style={{ background: '#fff', padding: '16px', borderRadius: '12px', border: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ fontSize: '0.78rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Active OT Suites</div>
                        <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#0f172a' }}>{summary.total}</div>
                    </div>
                    <FiBox style={{ fontSize: '1.8rem', color: '#64748b' }} />
                </div>

                <div style={{ background: '#f0fdf4', padding: '16px', borderRadius: '12px', border: '1px solid #bbf7d0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ fontSize: '0.78rem', color: '#166534', fontWeight: 700, textTransform: 'uppercase' }}>Available Now</div>
                        <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#15803d' }}>{summary.available}</div>
                    </div>
                    <FiCheckCircle style={{ fontSize: '1.8rem', color: '#16a34a' }} />
                </div>

                <div style={{ background: '#fef2f2', padding: '16px', borderRadius: '12px', border: '1px solid #fecaca', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ fontSize: '0.78rem', color: '#991b1b', fontWeight: 700, textTransform: 'uppercase' }}>In OT (Occupied)</div>
                        <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#b91c1c' }}>{summary.inOt}</div>
                    </div>
                    <FiActivity style={{ fontSize: '1.8rem', color: '#ef4444' }} />
                </div>

                <div style={{ background: '#eff6ff', padding: '16px', borderRadius: '12px', border: '1px solid #bfdbfe', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ fontSize: '0.78rem', color: '#1e40af', fontWeight: 700, textTransform: 'uppercase' }}>Scheduled Next</div>
                        <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#2563eb' }}>{summary.scheduled}</div>
                    </div>
                    <FiClock style={{ fontSize: '1.8rem', color: '#3b82f6' }} />
                </div>

                <div style={{ background: '#fffbeb', padding: '16px', borderRadius: '12px', border: '1px solid #fde68a', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ fontSize: '0.78rem', color: '#92400e', fontWeight: 700, textTransform: 'uppercase' }}>Delayed</div>
                        <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#b45309' }}>{summary.delayed}</div>
                    </div>
                    <FiAlertTriangle style={{ fontSize: '1.8rem', color: '#f59e0b' }} />
                </div>
            </div>

            {/* Filter Tabs */}
            <div style={{ background: '#fff', padding: '14px 18px', borderRadius: '12px', border: '1px solid #e2e8f0', marginBottom: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {[
                        { id: 'ALL', label: `All Rooms (${rooms.length})` },
                        { id: 'AVAILABLE', label: `Available (${summary.available})` },
                        { id: 'IN_OT', label: `In OT (${summary.inOt})` },
                        { id: 'SCHEDULED', label: `Scheduled (${summary.scheduled})` },
                        { id: 'DELAYED', label: `Delayed (${summary.delayed})` },
                        { id: 'MAINTENANCE', label: `Maintenance / Inactive (${summary.maintenance || 0})` }
                    ].map(f => (
                        <button
                            key={f.id}
                            onClick={() => setActiveFilter(f.id)}
                            style={{
                                padding: '8px 16px',
                                borderRadius: '8px',
                                fontSize: '0.85rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                border: 'none',
                                background: activeFilter === f.id ? '#0f172a' : '#f1f5f9',
                                color: activeFilter === f.id ? '#ffffff' : '#475569'
                            }}
                        >
                            {f.label}
                        </button>
                    ))}
                </div>

                {canManageRooms && (
                    <Link
                        to={manageRoomsPath}
                        style={{ padding: '8px 14px', background: '#f8fafc', color: '#475569', border: '1px solid #cbd5e1', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 700, textDecoration: 'none' }}
                    >
                        {isHospitalAdmin ? 'Manage OT Rooms in Hospital Admin →' : 'Configure OT Rooms →'}
                    </Link>
                )}
            </div>

            {/* Room Grid */}
            {filteredRooms.length === 0 ? (
                <div style={{ background: '#fff', borderRadius: '14px', border: '1px solid #e2e8f0', padding: '60px 20px', textAlign: 'center', color: '#64748b' }}>
                    <FiBox style={{ fontSize: '3rem', color: '#cbd5e1', marginBottom: '12px' }} />
                    <h3 style={{ margin: '0 0 6px', color: '#1e293b', fontSize: '1.2rem' }}>
                        {rooms.length === 0 ? 'No OT Rooms Configured Yet' : 'No OT Rooms Match Filter'}
                    </h3>
                    <p style={{ margin: '0 0 16px', fontSize: '0.9rem', color: '#94a3b8' }}>
                        {rooms.length === 0
                            ? 'OT Rooms must be added by Hospital Admin or an authorized OT Room Manager.'
                            : 'Try changing your filter or search query.'}
                    </p>
                    {rooms.length === 0 && canManageRooms && (
                        <Link
                            to={manageRoomsPath}
                            style={{ padding: '10px 20px', background: '#7c3aed', color: '#fff', borderRadius: '10px', fontSize: '0.9rem', fontWeight: 700, textDecoration: 'none', display: 'inline-block' }}
                        >
                            {isHospitalAdmin ? 'Open Hospital Admin → OT Rooms' : 'Open OT Room Configuration'}
                        </Link>
                    )}
                </div>
            ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '18px' }}>
                    {filteredRooms.map(room => {
                        const st = (room.status || '').toUpperCase();
                        const isOccupied = st === 'IN OT' || st === 'IN_OT';
                        const isAvailable = st === 'AVAILABLE';
                        const isDelayed = st === 'DELAYED';
                        const isInactive = room.isActive === false || st === 'INACTIVE';
                        const isMaint = st === 'MAINTENANCE' || st === 'UNAVAILABLE';

                        return (
                            <div
                                key={room._id}
                                style={{
                                    background: isInactive ? '#f8fafc' : (isOccupied ? '#fff5f5' : (isAvailable ? '#fafffd' : '#ffffff')),
                                    borderRadius: '14px',
                                    border: `1.5px solid ${isOccupied ? '#fca5a5' : (isAvailable ? '#86efac' : (isDelayed ? '#fde68a' : '#cbd5e1'))}`,
                                    opacity: isInactive ? 0.8 : 1,
                                    boxShadow: isOccupied ? '0 4px 12px rgba(239,68,68,0.1)' : '0 2px 5px rgba(0,0,0,0.03)',
                                    padding: '20px',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    justifyContent: 'space-between'
                                }}
                            >
                                <div>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '12px', gap: '8px' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                            <span style={{ fontSize: '1.4rem' }}>🚪</span>
                                            <div>
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                                    <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 800, color: '#0f172a' }}>
                                                        {room.name}
                                                    </h3>
                                                    {room.roomNumber && (
                                                        <span style={{ fontSize: '0.72rem', fontWeight: 700, background: '#f1f5f9', color: '#475569', padding: '2px 6px', borderRadius: '4px', border: '1px solid #e2e8f0' }}>
                                                            {room.roomNumber}
                                                        </span>
                                                    )}
                                                </div>
                                                <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px' }}>
                                                    {room.roomType || 'General OT'} • {room.department || 'General Surgery'}
                                                    {room.location ? ` • 📍 ${room.location}` : ''}
                                                </div>
                                            </div>
                                        </div>

                                        <span style={{
                                            padding: '4px 12px',
                                            borderRadius: '16px',
                                            fontSize: '0.75rem',
                                            fontWeight: 800,
                                            background: isOccupied ? '#fee2e2' : (isAvailable ? '#dcfce7' : (isDelayed ? '#fef3c7' : (isMaint || isInactive ? '#f1f5f9' : '#eff6ff'))),
                                            color: isOccupied ? '#b91c1c' : (isAvailable ? '#15803d' : (isDelayed ? '#b45309' : (isMaint || isInactive ? '#475569' : '#1d4ed8'))),
                                            border: `1px solid ${isOccupied ? '#fca5a5' : (isAvailable ? '#bbf7d0' : (isDelayed ? '#fde68a' : '#cbd5e1'))}`
                                        }}>
                                            {room.status}
                                        </span>
                                    </div>

                                    {Array.isArray(room.equipment) && room.equipment.length > 0 && (
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', marginBottom: '12px' }}>
                                            {room.equipment.map((eq, i) => (
                                                <span key={i} style={{ fontSize: '0.72rem', fontWeight: 600, background: '#f5f3ff', color: '#5b21b6', border: '1px solid #ddd6fe', padding: '2px 8px', borderRadius: '10px' }}>
                                                    {eq}
                                                </span>
                                            ))}
                                        </div>
                                    )}

                                    {room.currentSurgery ? (
                                        <div style={{ background: '#ffffff', border: '1px solid #fecaca', borderRadius: '10px', padding: '14px', marginBottom: '14px' }}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                                                <span style={{ fontSize: '0.75rem', fontWeight: 800, color: '#dc2626', textTransform: 'uppercase' }}>
                                                    {isOccupied ? '🔴 ACTIVE SURGERY IN PROGRESS' : '⚠️ DELAYED SURGERY'}
                                                </span>
                                                {room.currentSurgery.elapsedTime && (
                                                    <span style={{ fontSize: '0.8rem', fontWeight: 800, color: '#b91c1c', background: '#fee2e2', padding: '2px 8px', borderRadius: '4px' }}>
                                                        ⏱️ {room.currentSurgery.elapsedTime}
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ fontSize: '1rem', fontWeight: 800, color: '#0f172a' }}>
                                                {room.currentSurgery.procedure}
                                            </div>
                                            <div style={{ fontSize: '0.85rem', color: '#334155', marginTop: '4px' }}>
                                                Patient: <strong>{room.currentSurgery.patientName || 'Patient'}</strong>
                                            </div>
                                            <div style={{ fontSize: '0.82rem', color: '#64748b', marginTop: '2px' }}>
                                                Surgeon: <strong>Dr. {(room.currentSurgery.surgeon || 'Doctor').replace(/^Dr\.?\s*/i, '')}</strong>
                                                {room.currentSurgery.anesthesiaType ? ` • ${room.currentSurgery.anesthesiaType}` : ''}
                                            </div>
                                            {room.currentSurgery.startTime && (
                                                <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '4px' }}>
                                                    Scheduled: {room.currentSurgery.startTime} - {room.currentSurgery.endTime}
                                                </div>
                                            )}
                                        </div>
                                    ) : (
                                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px', marginBottom: '14px' }}>
                                            {isAvailable ? (
                                                <div style={{ color: '#16a34a', fontWeight: 600, fontSize: '0.88rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                                    <FiCheckCircle /> Available for surgery scheduling
                                                </div>
                                            ) : isInactive ? (
                                                <div style={{ color: '#64748b', fontSize: '0.85rem' }}>
                                                    Inactive — excluded from surgery scheduling dropdowns.
                                                </div>
                                            ) : isMaint ? (
                                                <div style={{ color: '#b45309', fontSize: '0.85rem', fontWeight: 600 }}>
                                                    🛠️ Under Maintenance / Temporarily Unavailable
                                                </div>
                                            ) : (
                                                <div style={{ color: '#64748b', fontSize: '0.85rem' }}>
                                                    No surgery currently in OT.
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {room.nextSurgery && (
                                        <div style={{ fontSize: '0.82rem', color: '#475569', background: '#eff6ff', border: '1px solid #bfdbfe', padding: '8px 12px', borderRadius: '8px', marginBottom: '12px' }}>
                                            <span style={{ fontWeight: 700, color: '#1d4ed8' }}>Next in Queue: </span>
                                            <span><strong>{room.nextSurgery.procedure}</strong> at {room.nextSurgery.time}</span>
                                        </div>
                                    )}
                                </div>

                                {room.currentSurgery?.rawSurgery && (
                                    <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: '12px', borderTop: '1px solid #f1f5f9' }}>
                                        <button
                                            onClick={() => {
                                                setSelectedSurgery(room.currentSurgery.rawSurgery);
                                                setShowDetailsModal(true);
                                            }}
                                            style={{ padding: '7px 14px', background: '#0f172a', border: 'none', borderRadius: '6px', fontSize: '0.8rem', fontWeight: 700, color: '#fff', cursor: 'pointer' }}
                                        >
                                            View Surgery
                                        </button>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}

            <SurgeryDetailsModal
                open={showDetailsModal}
                surgery={selectedSurgery}
                onClose={() => {
                    setShowDetailsModal(false);
                    setSelectedSurgery(null);
                }}
            />
        </div>
    );
};

export default OTRoomsPage;
