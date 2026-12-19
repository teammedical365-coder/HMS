import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { adminAPI } from '../../utils/api';
import { toast } from '../../utils/confirmToast';
import { FaPlus, FaFolder, FaTrash, FaPenToSquare, FaXmark, FaTriangleExclamation } from 'react-icons/fa6';
import './AdminRoles.css';

const normalizeRoleKey = (val) => String(val || '').toLowerCase().trim().replace(/[\s_-]+/g, '');

const getLoggedInUser = () => {
    try {
        return JSON.parse(localStorage.getItem('user') || 'null');
    } catch {
        return null;
    }
};

const AdminRoles = () => {
    const [roles, setRoles] = useState([]);
    const [formData, setFormData] = useState({
        name: '',
        description: '',
        permissions: [],
        dashboardPath: '/',
        navLinks: [{ label: '', path: '' }]
    });
    const [editingRoleId, setEditingRoleId] = useState(null);
    const [loading, setLoading] = useState(false);
    const [roleToDelete, setRoleToDelete] = useState(null);
    const [deletingRole, setDeletingRole] = useState(false);

    // Organized Permissions List
    const PERMISSIONS = [
        {
            category: "PATIENT MANAGEMENT",
            items: [
                { key: 'patient_create', label: 'Register New Patients' },
                { key: 'patient_search', label: 'Search Patient Database' },
                { key: 'patient_view', label: 'View Patient Profiles' },
                { key: 'patient_edit', label: 'Edit Patient Profiles' }
            ]
        },
        {
            category: "CLINICAL & MEDICAL",
            items: [
                { key: 'nurse_access', label: 'Nurse Command Center & Inpatients' },
                { key: 'visit_intake', label: 'Nurse Intake (Vitals & History)' },
                { key: 'visit_diagnose', label: 'Doctor Diagnosis & Prescription' },
                { key: 'clinical_history_view', label: 'View Medical History' }
            ]
        },
        {
            category: "OPERATIONS",
            items: [
                { key: 'appointment_manage', label: 'Manage Appointments' },
                { key: 'appointment_view_all', label: 'View All Appointments' },
                { key: 'lab_view', label: 'View Lab Tests' },
                { key: 'lab_manage', label: 'Manage Lab Tests' },
                { key: 'pharmacy_view', label: 'View Pharmacy' },
                { key: 'pharmacy_manage', label: 'Pharmacy & Inventory' }
            ]
        },
        {
            category: "FINANCE & ACCOUNTING",
            items: [
                { key: 'finance_view', label: 'View Hospital Financials' },
                { key: 'billing_view', label: 'View Patient Billing' },
                { key: 'billing_manage', label: 'Manage Patient Billing (Cashier)' },
                { key: 'billing:invoice_create', label: 'Create Lab Invoices' },
                { key: 'billing:collect_payment', label: 'Collect Lab Payments' },
                { key: 'billing:refund', label: 'Process Lab Refunds' }
            ]
        },
        {
            category: "LABORATORY MANAGEMENT (LMS)",
            items: [
                { key: 'orders:view', label: 'View Lab Orders' },
                { key: 'orders:create', label: 'Create Lab Requisitions' },
                { key: 'orders:update', label: 'Edit Lab Orders' },
                { key: 'orders:cancel', label: 'Cancel Lab Orders' },
                { key: 'orders:discount', label: 'Apply Order Discounts' },
                { key: 'samples:view', label: 'View Specimen Queue' },
                { key: 'samples:collect', label: 'Collect Phlebotomy Specimens' },
                { key: 'samples:receive', label: 'Accession Lab Specimens' },
                { key: 'samples:process', label: 'Process Samples on Bench' },
                { key: 'samples:verify', label: 'Verify Specimen Quality' },
                { key: 'samples:reject', label: 'Reject Specimen / Contamination' },
                { key: 'samples:recollect', label: 'Order Specimen Recollection' },
                { key: 'tests:view', label: 'View Diagnostic Test Catalog' },
                { key: 'tests:manage', label: 'Manage Test Catalog & Tariffs' },
                { key: 'results:enter', label: 'Enter Bench Test Findings' },
                { key: 'results:edit_preliminary', label: 'Modify Preliminary Findings' },
                { key: 'reports:view', label: 'View Diagnostic Reports' },
                { key: 'reports:create', label: 'Draft Diagnostic Reports' },
                { key: 'reports:verify', label: 'Pathologist Verification & Sign-off' },
                { key: 'reports:release', label: 'Publish & Release Diagnostic Reports' },
                { key: 'reports:reject', label: 'Reject Report for Re-testing' },
                { key: 'reports:download', label: 'Download & Print Reports' }
            ]
        },
        {
            category: "ADMIN",
            items: [
                { key: 'admin_manage_roles', label: 'Manage Roles' },
                { key: 'admin_view_stats', label: 'View Admin Stats' },
                { key: 'users:view', label: 'View Staff Directory' },
                { key: 'users:manage', label: 'Manage Lab Staff Accounts' },
                { key: 'audit:view', label: 'View Regulatory Audit Trail' },
                { key: 'settings:manage', label: 'Manage Laboratory Settings' }
            ]
        },
        {
            category: "OT MANAGEMENT",
            items: [
                { key: 'ot:view', label: 'View OT Dashboard, Rooms & Schedules' },
                { key: 'ot:surgery_plan', label: 'Create & View Planned Surgery Requests' },
                { key: 'ot:schedule', label: 'Schedule, Reschedule & Assign OT Team / Anesthesia' },
                { key: 'ot:cancel', label: 'Cancel Planned or Scheduled Surgeries' },
                { key: 'ot:workflow', label: 'Manage Pre-Op, In-OT & Post-Op Workflow' },
                { key: 'ot:rooms_manage', label: 'Configure & Manage OT Rooms' },
                { key: 'ot:reports_view', label: 'View OT Reports & Utilization Analytics' },
                { key: 'ot:manage', label: 'Full OT Module Management' }
            ]
        },
        {
            category: "ABDM HIU",
            items: [
                { key: 'abdm_hiu_view', label: 'View ABDM HIU Dashboard & Consents' },
                { key: 'abdm_hiu_initiate', label: 'Initiate HIU Consents & Health Info Requests' },
                { key: 'abdm_hiu_decrypt', label: 'Decrypt & View External Clinical Records' },
                { key: 'abdm_hiu_manage', label: 'Manage ABDM HIU Operations & Readiness' },
                { key: 'abdm_manage', label: 'Full ABDM Integration Management' }
            ]
        }
    ];

    const PERMISSION_NAV_MAP = {
        nurse_access: { label: 'Nurse Command Center', path: '/nurse/dashboard' },
        patient_create: { label: 'Patient Registration', path: '/reception/dashboard' },
        patient_search: { label: 'Patient Search', path: '/reception/patients' },
        patient_view: { label: 'Patient Records', path: '/reception/patients' },
        patient_edit: { label: 'Edit Patients', path: '/reception/patients' },
        visit_intake: { label: 'Nurse Intake', path: '/nurse/opd-queue' },
        visit_diagnose: { label: 'Consultations', path: '/doctor/patients' },
        clinical_history_view: { label: 'Medical History', path: '/doctor/patients' },
        appointment_manage: { label: 'Reception', path: '/reception/dashboard' },
        appointment_view_all: { label: 'All Appointments', path: '/reception/dashboard' },
        lab_view: { label: 'Lab Dashboard', path: '/lab/dashboard' },
        lab_manage: { label: 'Lab Tests', path: '/lab/tests' },
        'orders:view': { label: 'Lab Orders', path: '/lab/orders' },
        'samples:view': { label: 'Sample Tracking', path: '/lab/samples' },
        'samples:collect': { label: 'Phlebotomy Queue', path: '/lab/collection' },
        'results:enter': { label: 'Bench Testing', path: '/lab/bench' },
        'reports:verify': { label: 'Pathologist Queue', path: '/lab/verification' },
        'reports:view': { label: 'Diagnostic Reports', path: '/lab/reports' },
        'tests:manage': { label: 'Test Catalog', path: '/lab/catalog' },
        'billing:invoice_create': { label: 'Lab Invoicing', path: '/lab/billing' },
        pharmacy_view: { label: 'Pharmacy', path: '/pharmacy/inventory' },
        pharmacy_manage: { label: 'Pharmacy Orders', path: '/pharmacy/orders' },
        admin_manage_roles: { label: 'Manage Users', path: '/admin/users' },
        admin_view_stats: { label: 'Admin Dashboard', path: '/admin' },
        finance_view: { label: 'Finance & Accounting', path: '/accountant/dashboard' },
        billing_view: { label: 'Patient Billing', path: '/cashier/billing' },
        billing_manage: { label: 'Patient Billing', path: '/cashier/billing' },
        'ot:view': { label: 'OT Dashboard', path: '/ot/dashboard' },
        'ot:surgery_plan': { label: 'Planned Surgeries', path: '/ot/planned' },
        'ot:schedule': { label: 'OT Schedule', path: '/ot/schedule' },
        'ot:workflow': { label: 'In-OT Workflow', path: '/ot/in-progress' },
        'ot:rooms_manage': { label: 'OT Rooms', path: '/ot/rooms/manage' },
        'ot:reports_view': { label: 'OT Reports', path: '/ot/reports' },
        'ot:manage': { label: 'OT Dashboard', path: '/ot/dashboard' }
    };

    const getAutoNavLinks = (permissions) => {
        const seen = new Set();
        const links = [];
        permissions.forEach(perm => {
            const mapping = PERMISSION_NAV_MAP[perm];
            if (mapping && !seen.has(mapping.label)) {
                seen.add(mapping.label);
                links.push({ label: mapping.label, path: mapping.path });
            }
        });
        if (permissions.includes('admin_manage_roles') && !seen.has('Manage Roles')) {
            links.push({ label: 'Manage Roles', path: '/admin/roles' });
        }
        return links;
    };

    const fetchRoles = async () => {
        try {
            const res = await adminAPI.getRoles();
            if (res.success) setRoles(res.data);
        } catch (err) {
            console.error("Error fetching roles", err);
        }
    };

    useEffect(() => {
        let active = true;
        adminAPI.getRoles()
            .then((res) => {
                if (active && res.success) setRoles(res.data);
            })
            .catch((err) => {
                console.error("Error fetching roles", err);
            });
        return () => {
            active = false;
        };
    }, []);

    useEffect(() => {
        if (!roleToDelete) return;
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        const onKeyDown = (e) => {
            if (e.key === 'Escape' && !deletingRole) {
                setRoleToDelete(null);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => {
            document.body.style.overflow = prevOverflow;
            window.removeEventListener('keydown', onKeyDown);
        };
    }, [roleToDelete, deletingRole]);

    const currentUser = getLoggedInUser();
    const isCurrentUsersRole = (role) => {
        if (!currentUser || !role) return false;
        const userRoleId = currentUser.roleId ? String(currentUser.roleId) : null;
        if (userRoleId && userRoleId === String(role._id)) return true;

        const userRoleNorm = normalizeRoleKey(currentUser.role);
        const targetRoleNorm = normalizeRoleKey(role.name);
        if (!userRoleNorm || !targetRoleNorm) return false;

        if (userRoleNorm === targetRoleNorm) {
            if (userRoleNorm === 'superadmin' || userRoleNorm === 'centraladmin') return true;
            if (currentUser.hospitalId && role.hospitalId && String(currentUser.hospitalId) === String(role.hospitalId)) {
                return true;
            }
        }
        return false;
    };

    const handlePermissionToggle = (key) => {
        setFormData(prev => {
            const exists = prev.permissions.includes(key);
            return {
                ...prev,
                permissions: exists ? prev.permissions.filter(p => p !== key) : [...prev.permissions, key]
            };
        });
    };

    const addNavLink = () => {
        setFormData(prev => ({ ...prev, navLinks: [...prev.navLinks, { label: '', path: '' }] }));
    };

    const updateNavLink = (index, field, value) => {
        const updated = [...formData.navLinks];
        updated[index][field] = value;
        setFormData(prev => ({ ...prev, navLinks: updated }));
    };

    const removeNavLink = (index) => {
        const updated = formData.navLinks.filter((_, i) => i !== index);
        setFormData(prev => ({ ...prev, navLinks: updated.length ? updated : [{ label: '', path: '' }] }));
    };

    const resetForm = () => {
        setFormData({
            name: '',
            description: '',
            permissions: [],
            dashboardPath: '/',
            navLinks: [{ label: '', path: '' }]
        });
        setEditingRoleId(null);
    };

    const handleEdit = (role) => {
        setEditingRoleId(role._id);
        setFormData({
            name: role.name,
            description: role.description || '',
            permissions: role.permissions || [],
            dashboardPath: role.dashboardPath || '/',
            navLinks: role.navLinks && role.navLinks.length > 0 ? role.navLinks : [{ label: '', path: '' }]
        });
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setLoading(true);

        const trimmedName = formData.name.trim();
        if (!trimmedName) {
            toast.error('Role Name cannot be empty.');
            setLoading(false);
            return;
        }

        const isDuplicate = roles.some(r => r.name.toLowerCase() === trimmedName.toLowerCase() && r._id !== editingRoleId);
        if (isDuplicate) {
            toast.error('A role with this name already exists.');
            setLoading(false);
            return;
        }

        const pathRegex = /^\S+$/;
        if (formData.dashboardPath && !pathRegex.test(formData.dashboardPath)) {
            toast.error('Dashboard Path cannot contain spaces.');
            setLoading(false);
            return;
        }

        const manualLinks = formData.navLinks.filter(l => l.label.trim() && l.path.trim());
        for (const link of manualLinks) {
            if (!pathRegex.test(link.path)) {
                toast.error('Navigation paths cannot contain spaces.');
                setLoading(false);
                return;
            }
        }

        const autoLinks = getAutoNavLinks(formData.permissions);
        const combinedLinks = [...manualLinks];
        autoLinks.forEach(auto => {
            if (!combinedLinks.find(c => c.path === auto.path || c.label === auto.label)) {
                combinedLinks.push(auto);
            }
        });

        const cleanedData = {
            ...formData,
            navLinks: combinedLinks
        };

        try {
            if (editingRoleId) {
                await adminAPI.updateRole(editingRoleId, cleanedData);
                toast.success('Role updated successfully!');
            } else {
                await adminAPI.createRole(cleanedData);
                toast.success('Role created successfully!');
            }
            resetForm();
            fetchRoles();
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving role');
        } finally {
            setLoading(false);
        }
    };

    const handleDeleteClick = (role) => {
        if (isCurrentUsersRole(role)) {
            toast.error('Cannot delete the role currently assigned to your own active account.');
            return;
        }
        setRoleToDelete(role);
    };

    const handleConfirmDelete = async () => {
        if (!roleToDelete || deletingRole) return;
        const target = roleToDelete;
        setDeletingRole(true);

        try {
            const res = await adminAPI.deleteRole(target._id);
            if (editingRoleId === target._id) {
                resetForm();
            }
            setRoles(prev => prev.filter(r => r._id !== target._id));
            setRoleToDelete(null);
            await fetchRoles();
            toast.success(res?.message || `Role "${target.name}" deleted successfully!`);
        } catch (err) {
            toast.error(err.response?.data?.message || 'Failed to delete role');
        } finally {
            setDeletingRole(false);
        }
    };

    const permCount = formData.permissions.length;

    return (
        <div className="rpm-main-wrapper">
            <div className="rpm-header-row">
                <div className="rpm-header-left">
                    <h1 className="rpm-header-title">Role &amp; Permission Manager</h1>
                    <p className="rpm-header-subtitle">Construct custom access levels, matrix permissions &amp; sidebar navigation</p>
                </div>
            </div>

            <div className="rpm-dashboard-grid">
                {/* ─── LEFT PANEL: CREATE / EDIT ROLE ─── */}
                <div className="rpm-panel">
                    <div className="rpm-panel-header">
                        <span>{editingRoleId ? 'Edit Role' : 'Create New Role'}</span>
                        {editingRoleId && (
                            <button type="button" onClick={resetForm} className="rpm-btn-cancel-edit">
                                Cancel Edit
                            </button>
                        )}
                    </div>

                    <form onSubmit={handleSubmit}>
                        <div className="rpm-form-group">
                            <label>Role Name *</label>
                            <input
                                type="text"
                                className="rpm-form-input"
                                value={formData.name}
                                onChange={e => setFormData({ ...formData, name: e.target.value.slice(0, 100) })}
                                placeholder="e.g. Senior Nurse"
                                required
                            />
                        </div>

                        <div className="rpm-form-group">
                            <label>Description</label>
                            <input
                                type="text"
                                className="rpm-form-input"
                                value={formData.description}
                                onChange={e => setFormData({ ...formData, description: e.target.value.slice(0, 1000) })}
                                placeholder="What is this role for?"
                            />
                        </div>

                        <div className="rpm-form-group">
                            <label>Dashboard Path</label>
                            <input
                                type="text"
                                className="rpm-form-input"
                                value={formData.dashboardPath}
                                onChange={e => setFormData({ ...formData, dashboardPath: e.target.value.slice(0, 300) })}
                                placeholder="Dashboard Path (e.g. /reception/dashboard)"
                                required
                            />
                        </div>

                        <div className="rpm-form-group">
                            <label>Navigation Links</label>
                            {formData.navLinks.map((link, index) => (
                                <div key={index} className="rpm-nav-link-block">
                                    <div className="rpm-input-row" style={{ marginBottom: '8px' }}>
                                        <input
                                            type="text"
                                            className="rpm-form-input"
                                            placeholder="Label (e.g. Patients)"
                                            value={link.label}
                                            onChange={e => updateNavLink(index, 'label', e.target.value.slice(0, 300))}
                                        />
                                        <div className="rpm-icon-btn" title="Navigation item">
                                            <FaPlus />
                                        </div>
                                    </div>
                                    <div className="rpm-input-row">
                                        <input
                                            type="text"
                                            className="rpm-form-input"
                                            placeholder="Path (e.g. /patients)"
                                            value={link.path}
                                            onChange={e => updateNavLink(index, 'path', e.target.value.slice(0, 300))}
                                        />
                                        <div className="rpm-icon-btn" title="Path route">
                                            <FaFolder />
                                        </div>
                                        {formData.navLinks.length > 1 && (
                                            <div
                                                className="rpm-icon-btn delete-btn"
                                                onClick={() => removeNavLink(index)}
                                                title="Remove link"
                                            >
                                                <FaXmark />
                                            </div>
                                        )}
                                    </div>
                                </div>
                            ))}

                            <div className="rpm-add-link-btn" onClick={addNavLink}>
                                + Add Link
                            </div>
                        </div>

                        {/* ASSIGN PERMISSIONS SECTION */}
                        <div className="rpm-perm-section">
                            <div className="rpm-perm-header-flex">
                                <div className="rpm-perm-title">ASSIGN PERMISSIONS</div>
                                <span className="rpm-perm-counter">{permCount} selected</span>
                            </div>

                            <div className="rpm-perm-grid-wrapper">
                                <div className="rpm-perm-categories-list">
                                    {PERMISSIONS.map((cat) => (
                                        <div key={cat.category} className="rpm-cat-block">
                                            <div className="rpm-perm-sub">{cat.category}</div>
                                            <div className="rpm-checkbox-list">
                                                {cat.items.map(item => {
                                                    const isChecked = formData.permissions.includes(item.key);
                                                    return (
                                                        <label key={item.key} className={`rpm-checkbox-item ${isChecked ? 'active' : ''}`}>
                                                            <input
                                                                type="checkbox"
                                                                checked={isChecked}
                                                                onChange={() => handlePermissionToggle(item.key)}
                                                            />
                                                            <span>{item.label}</span>
                                                        </label>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    ))}
                                </div>

                                {/* Hexagonal Nodes Visual Overlay */}
                                <div className="rpm-hex-matrix-container">
                                    <div className="rpm-hex-row">
                                        <div className={`rpm-hex-cell ${permCount >= 1 ? 'active' : ''}`}>{permCount >= 1 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 2 ? 'active' : ''}`}>{permCount >= 2 ? '✦' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 3 ? 'active' : ''}`}>{permCount >= 3 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 4 ? 'active' : ''}`}>{permCount >= 4 ? '✓' : ''}</div>
                                    </div>
                                    <div className="rpm-hex-row offset">
                                        <div className={`rpm-hex-cell ${permCount >= 5 ? 'active' : ''}`}>{permCount >= 5 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 6 ? 'active' : ''}`}>{permCount >= 6 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 7 ? 'active' : ''}`}>{permCount >= 7 ? '✦' : ''}</div>
                                    </div>
                                    <div className="rpm-hex-row">
                                        <div className={`rpm-hex-cell ${permCount >= 8 ? 'active' : ''}`}>{permCount >= 8 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 9 ? 'active' : ''}`}>{permCount >= 9 ? '✓' : ''}</div>
                                        <div className={`rpm-hex-cell ${permCount >= 10 ? 'active' : ''}`}>{permCount >= 10 ? '✦' : ''}</div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <button type="submit" disabled={loading} className="rpm-btn-submit">
                            {loading ? 'Saving...' : editingRoleId ? 'Update Role' : 'Create Role'}
                        </button>
                    </form>
                </div>

                {/* ─── RIGHT PANEL: ACTIVE ROLES ─── */}
                <div className="rpm-panel">
                    <div className="rpm-panel-header">
                        <span>Active Roles</span>
                        <span className="rpm-badge-count">{roles.length} roles found</span>
                    </div>

                    <div className="rpm-roles-list">
                        {roles.length === 0 && (
                            <div className="rpm-empty-state">
                                No roles defined yet. Create one on the left!
                            </div>
                        )}

                        {roles.map((role, idx) => {
                            const isSelected = editingRoleId === role._id || (!editingRoleId && idx === 0);
                            const perms = role.permissions || [];

                            return (
                                <div
                                    key={role._id}
                                    className={`rpm-role-card ${isSelected ? 'highlight' : ''}`}
                                >
                                    <div className="rpm-card-actions">
                                        <button
                                            type="button"
                                            className="rpm-action-btn edit"
                                            onClick={() => handleEdit(role)}
                                            title="Edit Role"
                                            aria-label={`Edit ${role.name}`}
                                        >
                                            <FaPenToSquare />
                                        </button>
                                        <button
                                            type="button"
                                            className="rpm-action-btn delete"
                                            onClick={() => handleDeleteClick(role)}
                                            title={isCurrentUsersRole(role) ? 'Cannot delete your active role' : 'Delete Role'}
                                            aria-label={`Delete ${role.name}`}
                                        >
                                            <FaTrash />
                                        </button>
                                    </div>

                                    <div className="rpm-role-card-top">
                                        <span className="rpm-role-name">{role.name}</span>
                                        <div className="rpm-badges-group">
                                            <span className="rpm-tag-badge rpm-tag-blue">{perms.length} perms</span>
                                            {role.userCount > 0 && (
                                                <span className="rpm-tag-badge rpm-tag-soft-blue">
                                                    {role.userCount} user{role.userCount !== 1 ? 's' : ''}
                                                </span>
                                            )}
                                            {role.isSystemRole && (
                                                <span className="rpm-tag-badge rpm-tag-yellow">System</span>
                                            )}
                                        </div>
                                    </div>

                                    <p className="rpm-role-desc">
                                        {role.description || "No description provided."}
                                    </p>

                                    <div className="rpm-tag-pills">
                                        {perms.slice(0, 3).map(p => (
                                            <span key={p} className="rpm-pill">
                                                {p.replace(/_/g, ' ')}
                                            </span>
                                        ))}
                                        {perms.length > 3 && (
                                            <span className="rpm-pill rpm-pill-more">
                                                +{perms.length - 3} more
                                            </span>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            {roleToDelete && createPortal(
                <div
                    className="rpm-modal-overlay"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="rpm-delete-modal-title"
                    onClick={() => !deletingRole && setRoleToDelete(null)}
                >
                    <div className="rpm-modal-card" onClick={(e) => e.stopPropagation()}>
                        <button
                            type="button"
                            className="rpm-modal-close"
                            onClick={() => !deletingRole && setRoleToDelete(null)}
                            disabled={deletingRole}
                            aria-label="Close confirmation dialog"
                        >
                            <FaXmark />
                        </button>

                        <div className="rpm-modal-header">
                            <div className="rpm-modal-icon">
                                <FaTrash />
                            </div>
                            <div className="rpm-modal-header-text">
                                <h3 id="rpm-delete-modal-title" className="rpm-modal-title">
                                    Delete Role
                                </h3>
                                <p className="rpm-modal-subtitle">
                                    Are you sure you want to delete{' '}
                                    <strong>&ldquo;{roleToDelete.name}&rdquo;</strong>
                                    {roleToDelete.isSystemRole ? ' (System role)' : ''}?
                                </p>
                            </div>
                        </div>

                        {roleToDelete.userCount > 0 ? (
                            <div className="rpm-modal-warning">
                                <FaTriangleExclamation className="rpm-modal-warning-icon" />
                                <div>
                                    <strong>
                                        {roleToDelete.userCount} user{roleToDelete.userCount !== 1 ? 's' : ''}
                                    </strong>{' '}
                                    currently assigned to this role. Deleting it will remove the role permanently and unassign those users until they are given a new role.
                                </div>
                            </div>
                        ) : (
                            <p className="rpm-modal-note">
                                This action cannot be undone. Any navigation and permission rules for this role will be permanently removed.
                            </p>
                        )}

                        <div className="rpm-modal-actions">
                            <button
                                type="button"
                                className="rpm-modal-btn-cancel"
                                onClick={() => setRoleToDelete(null)}
                                disabled={deletingRole}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="rpm-modal-btn-delete"
                                onClick={handleConfirmDelete}
                                disabled={deletingRole}
                                autoFocus
                            >
                                <FaTrash style={{ fontSize: '12px' }} />
                                {deletingRole ? 'Deleting...' : 'Delete Role'}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
};

export default AdminRoles;