import React, { useState, useEffect, useMemo, useCallback } from 'react';
import toast from 'react-hot-toast';
import { confirmToast } from '../../utils/confirmToast';
import { otAPI } from '../../utils/api';
import {
    FiPlus, FiTrash2, FiEdit2, FiSearch, FiX,
    FiRefreshCw, FiTool, FiPower, FiArrowLeft, FiCheckCircle
} from 'react-icons/fi';
import './HospitalAdminDashboard.css';

const OT_ROOM_TYPES = [
    'General OT',
    'Modular OT',
    'Minor OT',
    'Emergency OT',
    'Cardiac OT',
    'Neuro OT',
    'Orthopedic OT',
    'Obstetric / Gynae OT',
    'Ophthalmic OT',
    'Laparoscopic / Endoscopy OT'
];

const emptyRoomForm = {
    name: '',
    roomNumber: '',
    roomType: 'General OT',
    department: 'General Surgery',
    location: '',
    equipmentText: '',
    status: 'Available',
    isActive: true,
    notes: ''
};

const OTRoomManagement = ({ onOpenBeds }) => {
    const [rooms, setRooms] = useState([]);
    const [loading, setLoading] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);

    const [filterType, setFilterType] = useState('');
    const [filterStatus, setFilterStatus] = useState('');
    const [searchQuery, setSearchQuery] = useState('');

    const [modalOpen, setModalOpen] = useState(false);
    const [editingRoom, setEditingRoom] = useState(null);
    const [saving, setSaving] = useState(false);
    const [formData, setFormData] = useState(emptyRoomForm);

    const fetchOTRooms = useCallback(async (showToast = false) => {
        setLoading(true);
        if (showToast) setIsRefreshing(true);
        try {
            const today = new Date().toISOString().split('T')[0];
            const res = await otAPI.getRoomStatus(today);
            if (res?.success) {
                setRooms(res.rooms || []);
                if (showToast) toast.success('OT Rooms refreshed!');
            } else {
                const fallback = await otAPI.getRooms({ includeInactive: 'true' });
                if (fallback?.success) setRooms(fallback.rooms || []);
            }
        } catch (error) {
            console.error('Error fetching OT rooms:', error);
            toast.error(error.response?.data?.message || 'Error fetching OT rooms');
        } finally {
            setLoading(false);
            if (showToast) setTimeout(() => setIsRefreshing(false), 400);
        }
    }, []);

    useEffect(() => {
        fetchOTRooms();
    }, [fetchOTRooms]);

    const handleOpenModal = (room = null) => {
        if (room) {
            setEditingRoom(room);
            const rawSt = room.rawStatus || room.status || 'Available';
            setFormData({
                name: room.name || '',
                roomNumber: room.roomNumber || '',
                roomType: room.roomType || 'General OT',
                department: room.department || 'General Surgery',
                location: room.location || '',
                equipmentText: Array.isArray(room.equipment) ? room.equipment.join(', ') : '',
                status: ['Available', 'Maintenance', 'Unavailable'].includes(rawSt) ? rawSt : 'Available',
                isActive: room.isActive !== false,
                notes: room.notes || ''
            });
        } else {
            setEditingRoom(null);
            setFormData(emptyRoomForm);
        }
        setModalOpen(true);
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!formData.name.trim()) {
            toast.error('OT Room Name is required');
            return;
        }

        setSaving(true);
        try {
            const payload = {
                name: formData.name.trim(),
                roomNumber: formData.roomNumber.trim(),
                roomType: formData.roomType,
                department: formData.department.trim() || 'General Surgery',
                location: formData.location.trim(),
                equipment: formData.equipmentText
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                status: formData.status,
                isActive: formData.isActive,
                notes: formData.notes.trim()
            };

            if (editingRoom) {
                await otAPI.updateRoom(editingRoom._id, payload);
                toast.success(`OT Room "${payload.name}" updated successfully!`);
            } else {
                await otAPI.createRoom(payload);
                toast.success(`OT Room "${payload.name}" added to hospital!`);
            }
            setModalOpen(false);
            fetchOTRooms();
        } catch (error) {
            toast.error(error.response?.data?.message || 'Error saving OT room');
        } finally {
            setSaving(false);
        }
    };

    const handleQuickStatus = async (room, patch) => {
        try {
            await otAPI.updateRoomStatus(room._id, patch);
            toast.success('OT Room status updated');
            fetchOTRooms();
        } catch (error) {
            toast.error(error.response?.data?.message || 'Failed to update OT Room status');
        }
    };

    const handleDelete = async (room) => {
        const st = String(room.status || '').toUpperCase();
        if (st === 'IN OT' || st === 'IN_OT' || st === 'OCCUPIED' || room.currentSurgery) {
            toast.error('Cannot delete an OT Room while a surgery is active in OT.');
            return;
        }
        const ok = await confirmToast(`Are you sure you want to delete OT Room "${room.name}"?`, {
            title: 'Delete OT Room',
            confirmText: 'Delete OT Room',
            danger: true
        });
        if (!ok) return;

        try {
            await otAPI.deleteRoom(room._id);
            toast.success(`OT Room "${room.name}" deleted`);
            fetchOTRooms();
        } catch (error) {
            toast.error(error.response?.data?.message || 'Error deleting OT room');
        }
    };

    const filteredRooms = useMemo(() => {
        const q = (searchQuery || '').toLowerCase().trim();
        return rooms.filter((room) => {
            if (filterType && (room.roomType || 'General OT') !== filterType) return false;

            const st = String(room.status || '').toUpperCase();
            if (filterStatus === 'AVAILABLE' && st !== 'AVAILABLE') return false;
            if (filterStatus === 'IN_USE' && !['IN OT', 'IN_OT', 'OCCUPIED', 'SCHEDULED'].includes(st)) return false;
            if (filterStatus === 'MAINTENANCE' && !['MAINTENANCE', 'UNAVAILABLE', 'INACTIVE'].includes(st) && room.isActive !== false) return false;

            if (!q) return true;
            const hay = [
                room.name,
                room.roomNumber,
                room.roomType,
                room.department,
                room.location,
                ...(Array.isArray(room.equipment) ? room.equipment : [])
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            return hay.includes(q);
        });
    }, [rooms, filterType, filterStatus, searchQuery]);

    const groupedByDept = useMemo(() => {
        return filteredRooms.reduce((acc, room) => {
            const dept = room.department || 'General Surgery';
            if (!acc[dept]) acc[dept] = [];
            acc[dept].push(room);
            return acc;
        }, {});
    }, [filteredRooms]);

    const totalRooms = rooms.length;
    const availableCount = rooms.filter((r) => String(r.status || '').toUpperCase() === 'AVAILABLE' && r.isActive !== false).length;
    const activeInUseCount = rooms.filter((r) => ['IN OT', 'IN_OT', 'OCCUPIED', 'SCHEDULED'].includes(String(r.status || '').toUpperCase())).length;
    const maintenanceCount = rooms.filter((r) => ['MAINTENANCE', 'UNAVAILABLE', 'INACTIVE'].includes(String(r.status || '').toUpperCase()) || r.isActive === false).length;
    const uniqueDepts = Array.from(new Set(rooms.map((r) => r.department || 'General Surgery').filter(Boolean)));

    return (
        <div className="ha-bed-wrapper">
            {/* 1. Hero Banner (Matches Hospital Admin BedManagement Design) */}
            <div className="ha-bed-hero-banner">
                <div className="ha-bed-hero-bg-shapes">
                    <div className="ha-bed-blob-1" />
                    <div className="ha-bed-blob-2" />
                </div>

                <div className="ha-bed-hero-content">
                    <div className="ha-bed-hero-top-row">
                        <div className="ha-bed-hero-titles">
                            <h2 className="ha-bed-hero-title">
                                <span className="ha-title-gradient">OT Room Configuration &amp; Suites</span>
                            </h2>
                            <p className="ha-bed-hero-subtitle">
                                Configure dedicated Operation Theatre suites, modular equipment, and operational availability separately from IPD ward beds.
                            </p>
                        </div>

                        <div className="ha-bed-hero-actions">
                            {onOpenBeds && (
                                <button
                                    type="button"
                                    onClick={onOpenBeds}
                                    className="ha-btn-bed-refresh"
                                    title="Switch to IPD Ward Beds"
                                >
                                    <FiArrowLeft size={15} />
                                    <span>IPD Beds</span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => fetchOTRooms(true)}
                                className={`ha-btn-bed-refresh ${isRefreshing ? 'spinning' : ''}`}
                                title="Refresh OT Rooms"
                            >
                                <FiRefreshCw size={15} />
                                <span>Refresh</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => handleOpenModal()}
                                className="ha-btn-bed-add"
                            >
                                <FiPlus size={18} />
                                <span>Add OT Room</span>
                            </button>
                        </div>
                    </div>

                    {/* Stat Chips Row */}
                    <div className="ha-bed-stat-chips-grid">
                        <div className="ha-bed-stat-chip chip-blue">
                            <div className="ha-bed-chip-icon">🚪</div>
                            <div className="ha-bed-chip-data">
                                <span className="ha-bed-chip-val">{totalRooms}</span>
                                <span className="ha-bed-chip-label">Total OT Rooms</span>
                            </div>
                        </div>

                        <div className="ha-bed-stat-chip chip-emerald">
                            <div className="ha-bed-chip-icon">🟢</div>
                            <div className="ha-bed-chip-data">
                                <span className="ha-bed-chip-val">{availableCount}</span>
                                <span className="ha-bed-chip-label">Available</span>
                            </div>
                        </div>

                        <div className="ha-bed-stat-chip chip-rose">
                            <div className="ha-bed-chip-icon">🔴</div>
                            <div className="ha-bed-chip-data">
                                <span className="ha-bed-chip-val">{activeInUseCount}</span>
                                <span className="ha-bed-chip-label">Scheduled / In OT</span>
                            </div>
                        </div>

                        <div className="ha-bed-stat-chip chip-amber">
                            <div className="ha-bed-chip-icon">🛠️</div>
                            <div className="ha-bed-chip-data">
                                <span className="ha-bed-chip-val">{maintenanceCount}</span>
                                <span className="ha-bed-chip-label">Maintenance / Inactive</span>
                            </div>
                        </div>

                        <div className="ha-bed-stat-chip chip-purple">
                            <div className="ha-bed-chip-icon">🏥</div>
                            <div className="ha-bed-chip-data">
                                <span className="ha-bed-chip-val">{uniqueDepts.length}</span>
                                <span className="ha-bed-chip-label">Surgical Depts</span>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* 2. Filters & Search Toolbar Card */}
            <div className="ha-bed-toolbar-card">
                <div className="ha-bed-search-box">
                    <FiSearch className="ha-bed-search-icon" />
                    <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search OT room name, code, type, department, wing, or equipment..."
                        className="ha-bed-search-input"
                    />
                    {searchQuery && (
                        <button type="button" onClick={() => setSearchQuery('')} className="ha-bed-search-clear">
                            <FiX size={14} />
                        </button>
                    )}
                </div>

                <div className="ha-bed-filters-group">
                    <div className="ha-bed-filter-item">
                        <label className="ha-bed-filter-label">OT Type:</label>
                        <select
                            value={filterType}
                            onChange={(e) => setFilterType(e.target.value)}
                            className="ha-bed-filter-select"
                        >
                            <option value="">All OT Types</option>
                            {OT_ROOM_TYPES.map((t) => (
                                <option key={t} value={t}>{t}</option>
                            ))}
                        </select>
                    </div>

                    <div className="ha-bed-filter-item">
                        <label className="ha-bed-filter-label">Status:</label>
                        <select
                            value={filterStatus}
                            onChange={(e) => setFilterStatus(e.target.value)}
                            className="ha-bed-filter-select"
                        >
                            <option value="">All Statuses</option>
                            <option value="AVAILABLE">Available Only</option>
                            <option value="IN_USE">Scheduled / In OT</option>
                            <option value="MAINTENANCE">Maintenance / Inactive</option>
                        </select>
                    </div>
                </div>
            </div>

            {/* 3. OT Rooms Grid Grouped by Department */}
            {loading ? (
                <div className="ha-bed-loading-box">
                    <div className="ha-bed-spinner" />
                    <p>Loading hospital Operation Theatre suites...</p>
                </div>
            ) : Object.keys(groupedByDept).length === 0 ? (
                <div className="ha-bed-empty-card">
                    <div className="ha-bed-empty-icon">🚪</div>
                    <h3 className="ha-bed-empty-title">
                        {rooms.length === 0 ? 'No OT Rooms Configured Yet' : 'No OT Rooms Match Filters'}
                    </h3>
                    <p className="ha-bed-empty-sub">
                        {rooms.length === 0
                            ? 'Add dedicated Operation Theatre suites here in Hospital Admin so doctors and OT staff can assign them during surgery scheduling.'
                            : 'No Operation Theatre suites match your current search or filter selection.'}
                    </p>
                    {rooms.length === 0 ? (
                        <button
                            type="button"
                            onClick={() => handleOpenModal()}
                            className="ha-bed-btn-modal-submit"
                            style={{ marginTop: '6px' }}
                        >
                            + Add First OT Room
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={() => { setFilterType(''); setFilterStatus(''); setSearchQuery(''); }}
                            className="ha-bed-btn-reset-filters"
                        >
                            Reset All Filters
                        </button>
                    )}
                </div>
            ) : (
                <div className="ha-ward-sections-container">
                    {Object.entries(groupedByDept).map(([deptName, deptRooms]) => {
                        const deptAvail = deptRooms.filter((r) => String(r.status || '').toUpperCase() === 'AVAILABLE' && r.isActive !== false).length;
                        const deptBusy = deptRooms.filter((r) => ['IN OT', 'IN_OT', 'OCCUPIED', 'SCHEDULED'].includes(String(r.status || '').toUpperCase())).length;

                        return (
                            <div key={deptName} className="ha-ward-card">
                                <div className="ha-ward-header">
                                    <div className="ha-ward-title-group">
                                        <div className="ha-ward-icon-badge">🚪</div>
                                        <div>
                                            <h3 className="ha-ward-title">{deptName}</h3>
                                            <div className="ha-ward-meta-row">
                                                <span className="ha-ward-stat-pill available">🟢 {deptAvail} Available</span>
                                                <span className="ha-ward-stat-pill occupied">🔴 {deptBusy} Active / Scheduled</span>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="ha-ward-occupancy-badge">
                                        <span className="ha-ward-total-pill">{deptRooms.length} OT Suite{deptRooms.length !== 1 ? 's' : ''}</span>
                                    </div>
                                </div>

                                <div className="ha-bed-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))' }}>
                                    {deptRooms.map((room) => {
                                        const st = String(room.status || 'Available').toUpperCase();
                                        const isOccupied = st === 'IN OT' || st === 'IN_OT' || st === 'OCCUPIED';
                                        const isInactive = room.isActive === false || st === 'INACTIVE';
                                        const isMaint = st === 'MAINTENANCE' || st === 'UNAVAILABLE';
                                        const statusClass = isOccupied
                                            ? 'occupied'
                                            : isMaint || isInactive
                                                ? 'maintenance'
                                                : 'available';

                                        return (
                                            <div key={room._id} className={`ha-bed-item-card status-${statusClass}`}>
                                                <div className="ha-bed-item-top">
                                                    <div className="ha-bed-id-wrap">
                                                        <span className="ha-bed-badge-icon">🚪</span>
                                                        <div>
                                                            <h4 className="ha-bed-item-number">{room.name}</h4>
                                                            <span className="ha-bed-item-type">
                                                                {room.roomNumber ? `${room.roomNumber} • ` : ''}{room.roomType || 'General OT'}
                                                            </span>
                                                        </div>
                                                    </div>

                                                    <div className="ha-bed-item-actions">
                                                        <button
                                                            type="button"
                                                            onClick={() => handleOpenModal(room)}
                                                            className="ha-bed-act-btn edit"
                                                            title="Edit OT Room"
                                                        >
                                                            <FiEdit2 size={13} />
                                                        </button>

                                                        {!isOccupied && room.isActive !== false && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleQuickStatus(room, { status: isMaint ? 'Available' : 'Maintenance' })}
                                                                className="ha-bed-act-btn edit"
                                                                title={isMaint ? 'Mark Available' : 'Put Under Maintenance'}
                                                            >
                                                                <FiTool size={13} />
                                                            </button>
                                                        )}

                                                        {!isOccupied && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleQuickStatus(room, { isActive: room.isActive === false })}
                                                                className="ha-bed-act-btn edit"
                                                                title={room.isActive === false ? 'Activate OT Room' : 'Disable OT Room'}
                                                            >
                                                                <FiPower size={13} />
                                                            </button>
                                                        )}

                                                        {!isOccupied && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleDelete(room)}
                                                                className="ha-bed-act-btn delete"
                                                                title="Delete OT Room"
                                                            >
                                                                <FiTrash2 size={13} />
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="ha-bed-status-wrap" style={{ gap: '6px', flexWrap: 'wrap' }}>
                                                    <span className={`ha-bed-pill-badge ${statusClass}`}>
                                                        <span className="ha-bed-pulse-dot" />
                                                        <span>{isInactive ? 'INACTIVE' : room.status}</span>
                                                    </span>
                                                    {room.location && (
                                                        <span style={{ fontSize: '0.72rem', fontWeight: 600, background: '#f8fafc', border: '1px solid #e2e8f0', color: '#475569', padding: '2px 8px', borderRadius: '6px' }}>
                                                            📍 {room.location}
                                                        </span>
                                                    )}
                                                </div>

                                                {Array.isArray(room.equipment) && room.equipment.length > 0 && (
                                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                                        {room.equipment.map((eq, i) => (
                                                            <span
                                                                key={i}
                                                                style={{ fontSize: '0.7rem', fontWeight: 600, background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '2px 7px', borderRadius: '8px' }}
                                                            >
                                                                {eq}
                                                            </span>
                                                        ))}
                                                    </div>
                                                )}

                                                <div className="ha-bed-item-body">
                                                    {room.currentSurgery ? (
                                                        <div className="ha-bed-patient-card">
                                                            <div className="ha-bed-patient-row">
                                                                <span className="ha-patient-avatar-mini">🩺</span>
                                                                <span className="ha-patient-name-txt">{room.currentSurgery.procedure}</span>
                                                            </div>
                                                            <div className="ha-bed-patient-subinfo">
                                                                <span>{room.currentSurgery.patientName || 'Patient'}</span>
                                                            </div>
                                                        </div>
                                                    ) : isInactive ? (
                                                        <div className="ha-bed-maint-banner" style={{ background: '#f1f5f9', color: '#475569' }}>
                                                            <span>Deactivated — hidden from surgery scheduling</span>
                                                        </div>
                                                    ) : isMaint ? (
                                                        <div className="ha-bed-maint-banner">
                                                            <span>🛠️ Under Maintenance / Sterilization</span>
                                                        </div>
                                                    ) : (
                                                        <div className="ha-bed-ready-banner">
                                                            <FiCheckCircle className="ha-bed-ready-icon" />
                                                            <span>{room.notes || 'Ready for OT surgery allocation'}</span>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {/* 4. Add / Edit OT Room Modal (Uses Unified Hospital Admin BedManagement Modal System) */}
            {modalOpen && (
                <div className="ha-bed-modal-overlay" onClick={() => !saving && setModalOpen(false)}>
                    <div
                        className="ha-bed-modal-box"
                        data-lenis-prevent="true"
                        style={{ maxWidth: '620px' }}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="ha-bed-modal-header">
                            <div className="ha-bed-modal-header-left">
                                <div className="ha-bed-modal-icon-badge" style={{ background: '#f5f3ff', borderColor: '#ddd6fe' }}>
                                    🚪
                                </div>
                                <div>
                                    <h3 className="ha-bed-modal-title">
                                        {editingRoom ? `Edit OT Room — ${editingRoom.name}` : 'Add New OT Room'}
                                    </h3>
                                    <p className="ha-bed-modal-subtitle">
                                        Configured in Hospital Admin. Dedicated OT suites never mix with IPD ward beds.
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => !saving && setModalOpen(false)}
                                className="ha-bed-modal-close-btn"
                                aria-label="Close modal"
                            >
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSubmit} className="ha-bed-modal-form">
                            <div className="ha-bed-form-row">
                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">
                                        OT Room Name <span className="req">*</span>
                                    </label>
                                    <input
                                        type="text"
                                        required
                                        value={formData.name}
                                        onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                        placeholder="e.g. Modular OT-1, Emergency OT"
                                        className="ha-bed-form-input"
                                    />
                                </div>

                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">Room Code / Number</label>
                                    <input
                                        type="text"
                                        value={formData.roomNumber}
                                        onChange={(e) => setFormData({ ...formData, roomNumber: e.target.value })}
                                        placeholder="e.g. OT-01, B2-OT3"
                                        className="ha-bed-form-input"
                                    />
                                </div>
                            </div>

                            <div className="ha-bed-form-row">
                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">
                                        OT Room Type <span className="req">*</span>
                                    </label>
                                    <select
                                        value={formData.roomType}
                                        onChange={(e) => setFormData({ ...formData, roomType: e.target.value })}
                                        className="ha-bed-form-select"
                                    >
                                        {OT_ROOM_TYPES.map((t) => (
                                            <option key={t} value={t}>{t}</option>
                                        ))}
                                    </select>
                                </div>

                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">Surgical Department</label>
                                    <input
                                        type="text"
                                        value={formData.department}
                                        onChange={(e) => setFormData({ ...formData, department: e.target.value })}
                                        placeholder="e.g. General Surgery, Orthopedics"
                                        className="ha-bed-form-input"
                                    />
                                </div>
                            </div>

                            <div className="ha-bed-form-row">
                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">Floor / Wing / Location</label>
                                    <input
                                        type="text"
                                        value={formData.location}
                                        onChange={(e) => setFormData({ ...formData, location: e.target.value })}
                                        placeholder="e.g. 2nd Floor, Surgical Block A"
                                        className="ha-bed-form-input"
                                    />
                                </div>

                                <div className="ha-bed-form-group">
                                    <label className="ha-bed-form-label">Operational Status</label>
                                    <select
                                        value={formData.status}
                                        onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                                        className="ha-bed-form-select"
                                    >
                                        <option value="Available">Available</option>
                                        <option value="Maintenance">Under Maintenance</option>
                                        <option value="Unavailable">Unavailable</option>
                                    </select>
                                </div>
                            </div>

                            <div className="ha-bed-form-group">
                                <label className="ha-bed-form-label">Installed Equipment (comma-separated)</label>
                                <input
                                    type="text"
                                    value={formData.equipmentText}
                                    onChange={(e) => setFormData({ ...formData, equipmentText: e.target.value })}
                                    placeholder="e.g. Anesthesia Workstation, C-Arm, Laparoscopy Tower, Defibrillator"
                                    className="ha-bed-form-input"
                                />
                            </div>

                            <div className="ha-bed-form-group">
                                <label className="ha-bed-form-label">Notes (Optional)</label>
                                <input
                                    type="text"
                                    value={formData.notes}
                                    onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                                    placeholder="e.g. Positive pressure laminar airflow, HEPA filtration"
                                    className="ha-bed-form-input"
                                />
                            </div>

                            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', fontWeight: 600, color: '#334155', cursor: 'pointer', marginTop: '2px' }}>
                                <input
                                    type="checkbox"
                                    checked={formData.isActive}
                                    onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                                />
                                <span>Active &amp; selectable in Schedule OT Surgery dropdown</span>
                            </label>

                            <div className="ha-bed-modal-actions">
                                <button
                                    type="button"
                                    onClick={() => setModalOpen(false)}
                                    className="ha-bed-btn-modal-cancel"
                                    disabled={saving}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    className="ha-bed-btn-modal-submit"
                                    disabled={saving}
                                >
                                    {saving ? 'Saving...' : editingRoom ? 'Update OT Room' : 'Create OT Room'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
};

export default OTRoomManagement;
