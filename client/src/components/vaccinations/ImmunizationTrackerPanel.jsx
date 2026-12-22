import React, { useState, useEffect, useCallback, useMemo } from 'react';
import ReactDOM from 'react-dom';
import { vaccinationAPI } from '../../utils/api';
import toast from 'react-hot-toast';
import {
    FiClock, FiAlertCircle, FiCalendar, FiCheckCircle,
    FiSearch, FiRefreshCw, FiX, FiUser, FiArrowRight
} from 'react-icons/fi';
import {
    FOLLOW_UP_INTERVAL_SUGGESTIONS,
    inferVaccineCategory,
    addDateInterval
} from '../../utils/vaccineCatalog';
import './VaccinationTracker.css';

const formatVaxDate = (val) => {
    if (!val) return '—';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const formatActorName = (actor, fallback = '—') => {
    if (!actor) return fallback;
    if (typeof actor === 'string') return actor.trim() || fallback;
    return (typeof actor.name === 'string' ? actor.name.trim() : '') || fallback;
};

const toDateInput = (val) => {
    if (!val) return '';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().split('T')[0];
};

const getTodayLocalStr = () => {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return local.toISOString().split('T')[0];
};

const getFilterCountLabel = (filterKey, count) => {
    const unit = count === 1 ? 'Vaccine' : 'Vaccines';
    if (filterKey === 'dueToday') return `${count} ${unit} Due Today`;
    if (filterKey === 'upcoming') return `${count} Upcoming`;
    if (filterKey === 'overdue') return `${count} Overdue`;
    return `${count} Completed`;
};

const areSameVaccineName = (nameA, nameB) => {
    const a = String(nameA || '').trim().toLowerCase();
    const b = String(nameB || '').trim().toLowerCase();
    if (!a || !b) return false;
    if (a === b) return true;
    return (
        a.startsWith(`${b} `) ||
        b.startsWith(`${a} `) ||
        a.startsWith(`${b}(`) ||
        b.startsWith(`${a}(`) ||
        a.startsWith(`${b} (`) ||
        b.startsWith(`${a} (`)
    );
};

const buildRemainingPrescribedCatalog = (group, selectedIds, allDashboard) => {
    if (!group) return { categories: [], byCategory: {} };
    const anchorRec = group.records[0];
    if (!anchorRec) return { categories: [], byCategory: {} };

    const allRecords = [
        ...(allDashboard.dueToday || []),
        ...(allDashboard.upcoming || []),
        ...(allDashboard.overdue || []),
        ...(allDashboard.completed || [])
    ];

    const patientRecords = allRecords.filter((r) => {
        if (String(r.patientId) !== String(group.patientId)) return false;
        if (anchorRec.appointmentId && r.appointmentId) {
            return String(r.appointmentId) === String(anchorRec.appointmentId);
        }
        return true;
    });

    const selectedSet = new Set(selectedIds.map(String));
    const selectedVaccineNames = patientRecords
        .filter((r) => selectedSet.has(String(r._id)))
        .map((r) => r.vaccineName);

    // Exclude currently selected/administered records AND already-completed records
    const remainingRecords = patientRecords.filter((r) => {
        if (r.status === 'completed') return false;
        if (selectedSet.has(String(r._id))) return false;
        return !selectedVaccineNames.some((adm) => areSameVaccineName(adm, r.vaccineName));
    });

    const categories = [];
    const byCategory = {};

    remainingRecords.forEach((r) => {
        const vName = String(r.vaccineName || '').trim();
        if (!vName) return;
        const cat = String(r.category || '').trim() || inferVaccineCategory(vName, r.category);
        if (!byCategory[cat]) {
            byCategory[cat] = [];
            categories.push(cat);
        }
        const existingIdx = byCategory[cat].findIndex((item) => areSameVaccineName(item.value, vName));
        const recDueInput = toDateInput(r.dueDate) || toDateInput(r.nextDoseDate);
        if (existingIdx === -1) {
            byCategory[cat].push({
                value: vName,
                label: vName,
                category: cat,
                scheduledDueDate: recDueInput
            });
        } else if (!byCategory[cat][existingIdx].scheduledDueDate && recDueInput) {
            byCategory[cat][existingIdx].scheduledDueDate = recDueInput;
        }
    });

    return { categories, byCategory };
};

const ImmunizationTrackerPanel = () => {
    const [loading, setLoading] = useState(true);
    const [activeFilter, setActiveFilter] = useState('dueToday');
    const [searchQuery, setSearchQuery] = useState('');
    const [dashboard, setDashboard] = useState({
        dueToday: [],
        upcoming: [],
        overdue: [],
        completed: [],
        counts: { dueToday: 0, upcoming: 0, overdue: 0, completed: 0 }
    });

    // Slide-over Drawer State for Selected Patient Group
    const [selectedPatientGroup, setSelectedPatientGroup] = useState(null);
    const [selectedRecordIds, setSelectedRecordIds] = useState([]);
    const [administeredDate, setAdministeredDate] = useState(() => getTodayLocalStr());
    const [completeParentEmail, setCompleteParentEmail] = useState('');
    const [batchNumber, setBatchNumber] = useState('');
    const [doseNotes, setDoseNotes] = useState('');

    const [scheduleNext, setScheduleNext] = useState('yes');
    const [nextCategory, setNextCategory] = useState('');
    const [nextVaccineName, setNextVaccineName] = useState('');
    const [selectedIntervalKey, setSelectedIntervalKey] = useState('custom');
    const [nextDoseDateOverride, setNextDoseDateOverride] = useState('');
    const [submittingComplete, setSubmittingComplete] = useState(false);

    const fetchDashboard = useCallback(async (search = '') => {
        setLoading(true);
        try {
            const res = await vaccinationAPI.getDashboard(search);
            if (res?.success) {
                setDashboard({
                    dueToday: res.dueToday || [],
                    upcoming: res.upcoming || [],
                    overdue: res.overdue || [],
                    completed: res.completed || [],
                    counts: res.counts || { dueToday: 0, upcoming: 0, overdue: 0, completed: 0 }
                });
            }
        } catch (err) {
            console.error('Vaccination dashboard load error:', err);
            toast.error(err.response?.data?.message || 'Failed to load immunization tracker');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => {
            fetchDashboard(searchQuery.trim());
        }, 220);
        return () => clearTimeout(timer);
    }, [searchQuery, fetchDashboard]);

    const currentRows = useMemo(
        () => dashboard[activeFilter] || [],
        [dashboard, activeFilter]
    );

    // Group active tab records into 1 compact card per patient
    const groupedPatients = useMemo(() => {
        const map = new Map();
        currentRows.forEach((rec) => {
            const key = String(rec.patientId || rec.patientMrn || rec._id);
            if (!map.has(key)) {
                map.set(key, {
                    patientKey: key,
                    patientId: rec.patientId,
                    patientName: rec.patientName || 'Patient',
                    patientMrn: rec.patientMrn || 'No MRN',
                    patientPhone: rec.patientPhone || '',
                    parentEmail: rec.parentEmail || '',
                    prescribedBy: formatActorName(rec.prescribedBy, 'Attending Doctor'),
                    appointmentId: rec.appointmentId || null,
                    records: [],
                    daysOverdueMax: 0
                });
            }
            const grp = map.get(key);
            if (!grp.parentEmail && rec.parentEmail) grp.parentEmail = rec.parentEmail;
            if (!grp.patientPhone && rec.patientPhone) grp.patientPhone = rec.patientPhone;
            if (grp.prescribedBy === 'Attending Doctor') {
                const doc = formatActorName(rec.prescribedBy, '');
                if (doc) grp.prescribedBy = doc;
            }
            if (rec.daysOverdue > grp.daysOverdueMax) {
                grp.daysOverdueMax = rec.daysOverdue;
            }
            grp.records.push(rec);
        });
        return Array.from(map.values());
    }, [currentRows]);

    // Full patient timeline across ALL buckets (Due Today + Overdue, Upcoming, Completed)
    const patientFullTimeline = useMemo(() => {
        if (!selectedPatientGroup) {
            return { dueAndOverdue: [], upcoming: [], completed: [] };
        }
        const pid = String(selectedPatientGroup.patientId || '');
        const mrn = String(selectedPatientGroup.patientMrn || '');
        const belongsToPatient = (r) => {
            if (pid && r.patientId) return String(r.patientId) === pid;
            return mrn && r.patientMrn && String(r.patientMrn) === mrn;
        };

        const dedupeByVaccineAndDate = (items) => {
            const seen = new Set();
            return items.filter((item) => {
                const nameKey = String(item.vaccineName || '').toLowerCase().replace(/\s+/g, ' ').trim();
                const dateKey = toDateInput(item.dueDate) || 'nodate';
                const key = `${nameKey}|${dateKey}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        };

        const dueAndOverdue = dedupeByVaccineAndDate([
            ...(dashboard.overdue || []).filter(belongsToPatient),
            ...(dashboard.dueToday || []).filter(belongsToPatient)
        ].sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate)));

        const upcoming = dedupeByVaccineAndDate(
            (dashboard.upcoming || [])
                .filter(belongsToPatient)
                .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))
        );

        const completed = (dashboard.completed || [])
            .filter(belongsToPatient)
            .sort((a, b) => new Date(b.administeredDate || b.updatedAt) - new Date(a.administeredDate || a.updatedAt));

        return { dueAndOverdue, upcoming, completed };
    }, [selectedPatientGroup, dashboard]);

    // Build patient-scoped remaining vaccine map (excluding today's administered doses and duplicates)
    const patientPrescribedCatalog = useMemo(
        () => buildRemainingPrescribedCatalog(selectedPatientGroup, selectedRecordIds, dashboard),
        [selectedPatientGroup, selectedRecordIds, dashboard]
    );

    const nextCategoryVaccines = useMemo(
        () => patientPrescribedCatalog.byCategory[nextCategory] || [],
        [patientPrescribedCatalog, nextCategory]
    );

    const todayStr = getTodayLocalStr();
    const minNextDate = administeredDate && administeredDate > todayStr ? administeredDate : todayStr;

    const syncFollowUpForSelection = (group, nextSelectedIds, adminDateStr) => {
        const catalog = buildRemainingPrescribedCatalog(group, nextSelectedIds, dashboard);
        const floor = adminDateStr && adminDateStr > todayStr ? adminDateStr : todayStr;

        if (catalog.categories.length === 0) {
            setScheduleNext('no');
            setNextCategory('');
            setNextVaccineName('NONE');
            return;
        }

        const firstCat = catalog.categories[0];
        const firstOpt = catalog.byCategory[firstCat]?.[0] || null;
        setScheduleNext('yes');
        setNextCategory(firstCat);
        setNextVaccineName(firstOpt?.value || '');

        if (firstOpt?.scheduledDueDate && firstOpt.scheduledDueDate >= floor) {
            setSelectedIntervalKey('custom');
            setNextDoseDateOverride(firstOpt.scheduledDueDate);
        } else {
            setSelectedIntervalKey('4_weeks');
            setNextDoseDateOverride(addDateInterval(floor, '4_weeks'));
        }
    };

    const openPatientDrawer = (group) => {
        const localToday = getTodayLocalStr();
        const pid = String(group.patientId || '');
        const belongsToPatient = (r) => pid && r.patientId && String(r.patientId) === pid;

        const actionableRecords = [
            ...(dashboard.overdue || []).filter(belongsToPatient),
            ...(dashboard.dueToday || []).filter(belongsToPatient)
        ];

        const firstRec = actionableRecords[0] || group.records[0];
        // Pre-select ONLY dueToday / overdue records (never future Upcoming records)
        const pendingDueIds = actionableRecords.map((r) => String(r._id));

        setSelectedPatientGroup(group);
        setSelectedRecordIds(pendingDueIds);
        setAdministeredDate(localToday);
        setCompleteParentEmail(group.parentEmail || firstRec?.parentEmail || '');
        setBatchNumber('');
        setDoseNotes(firstRec?.notes || '');

        syncFollowUpForSelection(group, pendingDueIds, localToday);
    };

    const toggleRecordSelection = (recordId) => {
        const idStr = String(recordId);
        const nextIds = selectedRecordIds.includes(idStr)
            ? selectedRecordIds.filter((id) => id !== idStr)
            : [...selectedRecordIds, idStr];
        setSelectedRecordIds(nextIds);
        syncFollowUpForSelection(selectedPatientGroup, nextIds, administeredDate);
    };

    const focusSingleRecord = (rec) => {
        const nextIds = [String(rec._id)];
        setSelectedRecordIds(nextIds);
        syncFollowUpForSelection(selectedPatientGroup, nextIds, administeredDate);
    };

    const handleAdministeredDateChange = (val) => {
        setAdministeredDate(val);
        if (selectedIntervalKey && selectedIntervalKey !== 'custom') {
            const suggested = addDateInterval(val, selectedIntervalKey);
            const floor = val && val > todayStr ? val : todayStr;
            setNextDoseDateOverride(suggested && suggested < floor ? floor : suggested);
        } else if (nextDoseDateOverride && val && nextDoseDateOverride < val && val >= todayStr) {
            setNextDoseDateOverride(val);
        }
    };

    const handleSelectIntervalChip = (intervalKey) => {
        setSelectedIntervalKey(intervalKey);
        if (intervalKey !== 'custom') {
            const suggested = addDateInterval(administeredDate, intervalKey);
            setNextDoseDateOverride(suggested && suggested < minNextDate ? minNextDate : suggested);
        }
    };

    const handleCompleteSubmit = async (e) => {
        e.preventDefault();
        if (!selectedPatientGroup) return;

        if (selectedRecordIds.length === 0) {
            toast.error('Please select at least one vaccine to mark as given.');
            return;
        }

        const isSchedulingNext = scheduleNext === 'yes' && nextVaccineName !== 'NONE';
        const finalNextVaccineName = isSchedulingNext ? nextVaccineName.trim() : '';
        if (isSchedulingNext) {
            if (!finalNextVaccineName) {
                toast.error('Please select the Next Vaccine Name or choose "None — Course Completed".');
                return;
            }
            if (!nextDoseDateOverride) {
                toast.error('Please select a Next Dose Due Date or choose "None — Course Completed".');
                return;
            }
            if (nextDoseDateOverride < todayStr) {
                toast.error('Next dose due date cannot be in the past');
                return;
            }
            if (nextDoseDateOverride < minNextDate) {
                toast.error('Next dose due date cannot be earlier than the administered date');
                return;
            }
        }

        const primaryId = selectedRecordIds[0];
        const additionalRecordIds = selectedRecordIds.slice(1);

        setSubmittingComplete(true);
        try {
            const payload = isSchedulingNext
                ? {
                    administeredDate,
                    batchNumber,
                    notes: doseNotes,
                    parentEmail: completeParentEmail,
                    additionalRecordIds,
                    scheduleNext: true,
                    nextVaccineCategory: nextCategory,
                    nextVaccineName: finalNextVaccineName,
                    nextDoseDate: nextDoseDateOverride
                }
                : {
                    administeredDate,
                    batchNumber,
                    notes: doseNotes,
                    parentEmail: completeParentEmail,
                    additionalRecordIds,
                    scheduleNext: false
                };

            const res = await vaccinationAPI.completeDose(primaryId, payload);
            if (res?.success) {
                const nextMsg = res.nextDose?.dueDate
                    ? ` Next: ${res.nextDose.vaccineName} on ${formatVaxDate(res.nextDose.dueDate)}.`
                    : ' Course marked complete.';
                if (res.emailSent) {
                    toast.success(`${res.message}${nextMsg} Confirmation email sent.`);
                } else if (completeParentEmail.trim()) {
                    toast.success(`${res.message}${nextMsg}`);
                    toast.error(`Email not sent: ${res.emailError || res.emailStatus?.reason || 'SMTP delivery failed'}`);
                } else {
                    toast.success(`${res.message}${nextMsg} (No parent email provided.)`);
                }
                setSelectedPatientGroup(null);
                await fetchDashboard(searchQuery.trim());
            } else {
                toast.error(res?.message || 'Failed to update dose');
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Failed to mark dose as given');
        } finally {
            setSubmittingComplete(false);
        }
    };

    return (
        <div className="vax-panel-root">
            {/* Summary Metrics */}
            <div className="da-metrics-grid" style={{ marginBottom: 0 }}>
                <div className="da-metric-card" style={{ cursor: 'pointer' }} onClick={() => setActiveFilter('dueToday')}>
                    <div className="da-metric-icon amber"><FiClock /></div>
                    <div className="da-metric-info">
                        <span className="da-metric-value">{dashboard.counts.dueToday}</span>
                        <span className="da-metric-label">Due Today</span>
                    </div>
                </div>
                <div className="da-metric-card" style={{ cursor: 'pointer' }} onClick={() => setActiveFilter('upcoming')}>
                    <div className="da-metric-icon blue"><FiCalendar /></div>
                    <div className="da-metric-info">
                        <span className="da-metric-value">{dashboard.counts.upcoming}</span>
                        <span className="da-metric-label">Upcoming</span>
                    </div>
                </div>
                <div className="da-metric-card" style={{ cursor: 'pointer' }} onClick={() => setActiveFilter('overdue')}>
                    <div className="da-metric-icon" style={{ background: '#fee2e2', color: '#dc2626' }}><FiAlertCircle /></div>
                    <div className="da-metric-info">
                        <span className="da-metric-value">{dashboard.counts.overdue}</span>
                        <span className="da-metric-label">Overdue</span>
                    </div>
                </div>
                <div className="da-metric-card" style={{ cursor: 'pointer' }} onClick={() => setActiveFilter('completed')}>
                    <div className="da-metric-icon emerald"><FiCheckCircle /></div>
                    <div className="da-metric-info">
                        <span className="da-metric-value">{dashboard.counts.completed}</span>
                        <span className="da-metric-label">Completed</span>
                    </div>
                </div>
            </div>

            {/* Section Card with Filter Tabs & Grouped Patient Card Grid */}
            <div className="da-section-card">
                <div className="vax-toolbar" style={{ marginBottom: '18px' }}>
                    <div className="vax-subtabs">
                        {[
                            { key: 'dueToday', label: 'Due Today', count: dashboard.counts.dueToday },
                            { key: 'upcoming', label: 'Upcoming', count: dashboard.counts.upcoming },
                            { key: 'overdue', label: 'Overdue', count: dashboard.counts.overdue },
                            { key: 'completed', label: 'Completed', count: dashboard.counts.completed }
                        ].map(tab => (
                            <button
                                key={tab.key}
                                type="button"
                                className={`vax-subtab-btn ${activeFilter === tab.key ? 'active' : ''}`}
                                onClick={() => setActiveFilter(tab.key)}
                            >
                                <span>{tab.label}</span>
                                <span className="vax-subtab-count">{tab.count}</span>
                            </button>
                        ))}
                    </div>

                    <div className="vax-toolbar-right">
                        <div className="vax-search-box">
                            <FiSearch size={14} style={{ color: '#64748b' }} />
                            <input
                                type="text"
                                placeholder="Search child, MRN, vaccine, doctor..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                            />
                        </div>
                        <button
                            type="button"
                            className="da-btn da-btn-secondary"
                            onClick={() => fetchDashboard(searchQuery.trim())}
                            disabled={loading}
                        >
                            <FiRefreshCw className={loading ? 'spin' : ''} /> Refresh
                        </button>
                    </div>
                </div>

                {loading ? (
                    <div className="da-empty-state">Loading doctor-prescribed vaccination queue...</div>
                ) : groupedPatients.length === 0 ? (
                    <div className="da-empty-state">
                        No {activeFilter === 'dueToday' ? 'due today' : activeFilter} vaccination records found.
                        <div style={{ fontSize: '12.5px', color: '#94a3b8', marginTop: '6px' }}>
                            Patients automatically appear here as soon as a doctor prescribes vaccines during OPD consultation.
                        </div>
                    </div>
                ) : (
                    <div className="vax-patient-grid">
                        {groupedPatients.map((group) => {
                            const visiblePills = group.records.slice(0, 2);
                            const remainingCount = group.records.length - visiblePills.length;
                            const anchorDate = activeFilter === 'completed'
                                ? group.records[0]?.administeredDate
                                : group.records[0]?.dueDate;

                            return (
                                <div
                                    key={group.patientKey}
                                    className="vax-patient-card"
                                    onClick={() => openPatientDrawer(group)}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            openPatientDrawer(group);
                                        }
                                    }}
                                >
                                    <div>
                                        <div className="vax-patient-card-top">
                                            <div>
                                                <div className="vax-patient-name">{group.patientName}</div>
                                                <div className="vax-patient-meta">
                                                    {group.patientMrn}
                                                    {group.patientPhone ? ` • ${group.patientPhone}` : ''}
                                                </div>
                                                {group.parentEmail && (
                                                    <div className="vax-patient-email">{group.parentEmail}</div>
                                                )}
                                            </div>
                                            <span className={`vax-badge ${activeFilter}`}>
                                                {getFilterCountLabel(activeFilter, group.records.length)}
                                            </span>
                                        </div>

                                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', color: '#475569', fontWeight: 600, marginTop: '10px' }}>
                                            <FiUser size={12} style={{ color: '#64748b', flexShrink: 0 }} />
                                            <span>Prescribed by {group.prescribedBy}</span>
                                        </div>

                                        <div className="vax-patient-pills" style={{ marginTop: '10px' }}>
                                            {visiblePills.map((rec) => (
                                                <span key={rec._id} className="vax-vaccine-pill" title={rec.vaccineName}>
                                                    {rec.vaccineName}
                                                </span>
                                            ))}
                                            {remainingCount > 0 && (
                                                <span className="vax-vaccine-pill more">
                                                    +{remainingCount} more
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="vax-patient-card-footer">
                                        <div style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>
                                            {activeFilter === 'completed' ? 'Given: ' : 'Due: '}
                                            <span style={{ color: '#0f172a' }}>{formatVaxDate(anchorDate)}</span>
                                            {activeFilter === 'overdue' && group.daysOverdueMax > 0 && (
                                                <span style={{ color: '#dc2626', marginLeft: '6px' }}>
                                                    ({group.daysOverdueMax}d late)
                                                </span>
                                            )}
                                        </div>
                                        <button
                                            type="button"
                                            className="vax-btn-view"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openPatientDrawer(group);
                                            }}
                                        >
                                            {activeFilter === 'completed' ? 'View History' : 'View & Administer'} <FiArrowRight size={13} />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Right-side 50% Slide-Over Drawer for Selected Patient (backdrop click disabled) */}
            {selectedPatientGroup && ReactDOM.createPortal(
                <>
                    <div
                        className="vax-drawer-backdrop"
                        aria-hidden="true"
                    />
                    <div
                        className="vax-drawer-panel"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="vax-complete-drawer-title"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="vax-drawer-header">
                            <div>
                                <h3 id="vax-complete-drawer-title">
                                    {selectedPatientGroup.patientName} — Immunization
                                </h3>
                                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                                    {selectedPatientGroup.patientMrn}
                                    {selectedPatientGroup.patientPhone ? ` • ${selectedPatientGroup.patientPhone}` : ''}
                                    {selectedPatientGroup.prescribedBy ? ` • Prescribed by ${selectedPatientGroup.prescribedBy}` : ''}
                                </div>
                            </div>
                            <button
                                type="button"
                                className="vax-drawer-close"
                                aria-label="Close drawer"
                                onClick={() => setSelectedPatientGroup(null)}
                            >
                                <FiX />
                            </button>
                        </div>

                        {patientFullTimeline.dueAndOverdue.length === 0 ? (
                            <>
                                <div className="vax-drawer-body">
                                    {/* Upcoming / Next Scheduled (Read-Only / Disabled Mark as Given) */}
                                    <div className="vax-drawer-step-card">
                                        <div className="vax-drawer-step-title">
                                            <span>Upcoming / Next Scheduled ({patientFullTimeline.upcoming.length})</span>
                                        </div>
                                        {patientFullTimeline.upcoming.length === 0 ? (
                                            <div style={{ fontSize: '12.5px', color: '#64748b' }}>
                                                No upcoming follow-up vaccines scheduled for this patient.
                                            </div>
                                        ) : (
                                            patientFullTimeline.upcoming.map((rec) => (
                                                <div key={rec._id} className="vax-due-item-row">
                                                    <div style={{ flex: 1, minWidth: 0 }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                                            <span style={{ fontWeight: 700, fontSize: '13.5px', color: '#0f172a' }}>
                                                                {rec.vaccineName}
                                                            </span>
                                                            <span className="vax-upcoming-badge">
                                                                Scheduled — Not Due Yet
                                                            </span>
                                                        </div>
                                                        <div style={{ fontSize: '12px', color: '#475569', marginTop: '3px' }}>
                                                            {rec.category || inferVaccineCategory(rec.vaccineName)} • Due <strong>{formatVaxDate(rec.dueDate)}</strong>
                                                        </div>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        className="vax-btn-give-disabled"
                                                        disabled
                                                        title="Scheduled for a future date — cannot mark as given yet"
                                                    >
                                                        Mark as Given
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>

                                    {/* Completed History */}
                                    <div className="vax-drawer-step-card">
                                        <div className="vax-drawer-step-title">
                                            <span>Completed Vaccinations ({patientFullTimeline.completed.length})</span>
                                        </div>
                                        {patientFullTimeline.completed.length === 0 ? (
                                            <div style={{ fontSize: '12.5px', color: '#64748b' }}>
                                                No completed vaccinations yet.
                                            </div>
                                        ) : (
                                            patientFullTimeline.completed.map((rec) => (
                                                <div key={rec._id} className="vax-due-item-row selected">
                                                    <div style={{ flex: 1 }}>
                                                        <div style={{ fontWeight: 700, fontSize: '13.5px', color: '#0f172a' }}>
                                                            {rec.vaccineName}
                                                        </div>
                                                        <div style={{ fontSize: '12px', color: '#475569', marginTop: '3px' }}>
                                                            Given on <strong>{formatVaxDate(rec.administeredDate)}</strong>
                                                            {rec.category ? ` • ${rec.category}` : ''}
                                                            {rec.batchNumber ? ` • Batch: ${rec.batchNumber}` : ''}
                                                        </div>
                                                    </div>
                                                    <span className="vax-badge completed">
                                                        <FiCheckCircle size={11} /> Given
                                                    </span>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>
                                <div className="vax-drawer-footer">
                                    <button type="button" className="vax-btn-cancel" onClick={() => setSelectedPatientGroup(null)}>
                                        Close
                                    </button>
                                </div>
                            </>
                        ) : (
                            <form className="vax-drawer-form" onSubmit={handleCompleteSubmit}>
                                <div className="vax-drawer-body">
                                    {/* Section 1: Due Today / Overdue (Actionable) */}
                                    <div className="vax-drawer-step-card">
                                        <div className="vax-drawer-step-title">
                                            <span>Due Today / Overdue ({selectedRecordIds.length} of {patientFullTimeline.dueAndOverdue.length} selected)</span>
                                            {patientFullTimeline.dueAndOverdue.length > 1 && (
                                                <button
                                                    type="button"
                                                    className="vax-interval-chip"
                                                    onClick={() => {
                                                        const allPendingIds = patientFullTimeline.dueAndOverdue.map((r) => String(r._id));
                                                        const nextIds = selectedRecordIds.length === allPendingIds.length ? [] : allPendingIds;
                                                        setSelectedRecordIds(nextIds);
                                                        syncFollowUpForSelection(selectedPatientGroup, nextIds, administeredDate);
                                                    }}
                                                >
                                                    {selectedRecordIds.length === patientFullTimeline.dueAndOverdue.length ? 'Clear All' : 'Select All'}
                                                </button>
                                            )}
                                        </div>

                                        {patientFullTimeline.dueAndOverdue.map((rec) => {
                                            const isSelected = selectedRecordIds.includes(String(rec._id));
                                            return (
                                                <div key={rec._id} className={`vax-due-item-row ${isSelected ? 'selected' : ''}`}>
                                                    <label className="vax-due-item-left">
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={() => toggleRecordSelection(rec._id)}
                                                        />
                                                        <div>
                                                            <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                                                                {rec.vaccineName}
                                                            </div>
                                                            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
                                                                {rec.category || inferVaccineCategory(rec.vaccineName)} • Due {formatVaxDate(rec.dueDate)}
                                                            </div>
                                                        </div>
                                                    </label>
                                                    <button
                                                        type="button"
                                                        className={`vax-btn-mark-inline ${isSelected && selectedRecordIds.length === 1 ? 'active' : ''}`}
                                                        onClick={() => focusSingleRecord(rec)}
                                                    >
                                                        Mark Done
                                                    </button>
                                                </div>
                                            );
                                        })}
                                    </div>

                                    {/* Section 2: Upcoming / Next Scheduled (Always visible, disabled Mark as Given) */}
                                    {patientFullTimeline.upcoming.length > 0 && (
                                        <div className="vax-drawer-step-card">
                                            <div className="vax-drawer-step-title">
                                                <span>Upcoming / Next Scheduled ({patientFullTimeline.upcoming.length})</span>
                                            </div>
                                            {patientFullTimeline.upcoming.map((rec) => (
                                                <div key={rec._id} className="vax-due-item-row">
                                                    <div style={{ flex: 1, minWidth: 0 }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                                            <span style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                                                                {rec.vaccineName}
                                                            </span>
                                                            <span className="vax-upcoming-badge">
                                                                Scheduled — Not Due Yet
                                                            </span>
                                                        </div>
                                                        <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
                                                            {rec.category || inferVaccineCategory(rec.vaccineName)} • Due <strong>{formatVaxDate(rec.dueDate)}</strong>
                                                        </div>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        className="vax-btn-give-disabled"
                                                        disabled
                                                        title="Scheduled for a future date — cannot mark as given yet"
                                                    >
                                                        Mark as Given
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* Section 3: Completed History (Visible if patient has past given doses) */}
                                    {patientFullTimeline.completed.length > 0 && (
                                        <div className="vax-drawer-step-card">
                                            <div className="vax-drawer-step-title">
                                                <span>Completed Vaccinations ({patientFullTimeline.completed.length})</span>
                                            </div>
                                            {patientFullTimeline.completed.map((rec) => (
                                                <div key={rec._id} className="vax-due-item-row selected">
                                                    <div style={{ flex: 1 }}>
                                                        <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                                                            {rec.vaccineName}
                                                        </div>
                                                        <div style={{ fontSize: '11.5px', color: '#475569', marginTop: '2px' }}>
                                                            Given on <strong>{formatVaxDate(rec.administeredDate)}</strong>
                                                            {rec.category ? ` • ${rec.category}` : ''}
                                                            {rec.batchNumber ? ` • Batch: ${rec.batchNumber}` : ''}
                                                        </div>
                                                    </div>
                                                    <span className="vax-badge completed">
                                                        <FiCheckCircle size={11} /> Given
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* Step B: Administration Details & Schedule Next Dose */}
                                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                        <div className="vax-form-group">
                                            <label>Administered Date *</label>
                                            <input
                                                type="date"
                                                required
                                                value={administeredDate}
                                                onChange={(e) => handleAdministeredDateChange(e.target.value)}
                                            />
                                        </div>
                                        <div className="vax-form-group">
                                            <label>Batch / Lot Number (Optional)</label>
                                            <input
                                                type="text"
                                                placeholder="e.g. OPV-2026-B42"
                                                value={batchNumber}
                                                onChange={(e) => setBatchNumber(e.target.value)}
                                            />
                                        </div>
                                    </div>

                                    <div className="vax-form-group">
                                        <label>Parent / Patient Email (for Confirmation & Reminders)</label>
                                        <input
                                            type="email"
                                            placeholder="parent@example.com"
                                            value={completeParentEmail}
                                            onChange={(e) => setCompleteParentEmail(e.target.value)}
                                        />
                                    </div>

                                    <div className="vax-followup-box">
                                        <div className="vax-followup-header">
                                            <span className="vax-followup-title">Step B — Schedule Next Vaccine?</span>
                                            <div className="vax-toggle-group" role="group" aria-label="Schedule Next Vaccine">
                                                <button
                                                    type="button"
                                                    className={`vax-toggle-btn ${scheduleNext === 'yes' ? 'active-yes' : ''}`}
                                                    onClick={() => {
                                                        setScheduleNext('yes');
                                                        if (nextVaccineName === 'NONE') {
                                                            setNextVaccineName(nextCategoryVaccines[0]?.value || '');
                                                        }
                                                    }}
                                                >
                                                    Yes — Schedule Follow-up
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`vax-toggle-btn ${scheduleNext === 'no' ? 'active-no' : ''}`}
                                                    onClick={() => setScheduleNext('no')}
                                                >
                                                    None — Course Completed
                                                </button>
                                            </div>
                                        </div>

                                        {scheduleNext === 'yes' ? (
                                            patientPrescribedCatalog.categories.length === 0 ? (
                                                <div style={{ fontSize: '12.5px', color: '#475569', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '10px 12px' }}>
                                                    All doctor-prescribed vaccines for this patient are already selected above — uncheck a deferred vaccine or choose <strong>None — Course Completed</strong>.
                                                </div>
                                            ) : (
                                                <>
                                                    <div className="vax-form-group">
                                                        <label>Next Vaccine Category (Doctor Prescribed)</label>
                                                        <select
                                                            value={nextCategory}
                                                            onChange={(e) => {
                                                                const pickedCat = e.target.value;
                                                                setNextCategory(pickedCat);
                                                                const optionsForCat = patientPrescribedCatalog.byCategory[pickedCat] || [];
                                                                const firstOpt = optionsForCat[0];
                                                                setNextVaccineName(firstOpt?.value || '');
                                                                if (firstOpt?.scheduledDueDate && firstOpt.scheduledDueDate >= minNextDate) {
                                                                    setSelectedIntervalKey('custom');
                                                                    setNextDoseDateOverride(firstOpt.scheduledDueDate);
                                                                }
                                                            }}
                                                        >
                                                            {patientPrescribedCatalog.categories.map((cat) => (
                                                                <option key={cat} value={cat}>{cat}</option>
                                                            ))}
                                                        </select>
                                                    </div>

                                                    <div className="vax-form-group">
                                                        <label>Next Vaccine Name *</label>
                                                        <select
                                                            value={nextVaccineName}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                if (val === 'NONE') {
                                                                    setScheduleNext('no');
                                                                    setNextVaccineName('NONE');
                                                                } else {
                                                                    setNextVaccineName(val);
                                                                    const chosenOpt = nextCategoryVaccines.find((o) => o.value === val);
                                                                    if (chosenOpt?.scheduledDueDate && chosenOpt.scheduledDueDate >= minNextDate) {
                                                                        setSelectedIntervalKey('custom');
                                                                        setNextDoseDateOverride(chosenOpt.scheduledDueDate);
                                                                    }
                                                                }
                                                            }}
                                                        >
                                                            {nextCategoryVaccines.length > 1 && (
                                                                <option value="">-- Select Next Vaccine --</option>
                                                            )}
                                                            {nextCategoryVaccines.map((opt) => (
                                                                <option key={`${opt.category}-${opt.value}`} value={opt.value}>
                                                                    {opt.label}
                                                                </option>
                                                            ))}
                                                            <option value="NONE">None — Course Completed</option>
                                                        </select>
                                                    </div>

                                                    <div className="vax-form-group">
                                                        <label>Next Dose Due Date *</label>
                                                        <div className="vax-interval-pills">
                                                            {FOLLOW_UP_INTERVAL_SUGGESTIONS.map(sug => (
                                                                <button
                                                                    key={sug.key}
                                                                    type="button"
                                                                    className={`vax-interval-chip ${selectedIntervalKey === sug.key ? 'active' : ''}`}
                                                                    onClick={() => handleSelectIntervalChip(sug.key)}
                                                                >
                                                                    {sug.label}
                                                                </button>
                                                            ))}
                                                        </div>
                                                        <input
                                                            type="date"
                                                            required={scheduleNext === 'yes'}
                                                            min={minNextDate}
                                                            style={{ marginTop: '6px' }}
                                                            value={nextDoseDateOverride}
                                                            onChange={(e) => {
                                                                setSelectedIntervalKey('custom');
                                                                setNextDoseDateOverride(e.target.value);
                                                            }}
                                                        />
                                                        <small style={{ color: '#64748b', fontSize: '11.5px', display: 'block', marginTop: '3px' }}>
                                                            Creates a pending dose in Upcoming & sends reminders 7 days before, 1 day before, and same day (9 AM IST).
                                                        </small>
                                                    </div>
                                                </>
                                            )
                                        ) : (
                                            <div style={{ fontSize: '12.5px', color: '#15803d', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '8px', padding: '10px 12px' }}>
                                                No upcoming record will be created. Confirmation email will state that the vaccination course is completed.
                                            </div>
                                        )}
                                    </div>

                                    <div className="vax-form-group">
                                        <label>Clinical Notes</label>
                                        <textarea
                                            rows={2}
                                            placeholder="Optional site or tolerance notes..."
                                            value={doseNotes}
                                            onChange={(e) => setDoseNotes(e.target.value)}
                                        />
                                    </div>
                                </div>
                                <div className="vax-drawer-footer">
                                    <button type="button" className="vax-btn-cancel" onClick={() => setSelectedPatientGroup(null)}>Cancel</button>
                                    <button
                                        type="submit"
                                        className="vax-btn-submit"
                                        style={{ background: '#10b981' }}
                                        disabled={submittingComplete || selectedRecordIds.length === 0}
                                    >
                                        {submittingComplete ? 'Saving & Sending Email...' : 'Save & Send Email'}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>
                </>,
                document.body
            )}
        </div>
    );
};

export default ImmunizationTrackerPanel;
