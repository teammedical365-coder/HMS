import React, { useState, useEffect, useRef, useMemo, memo } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useAuth, useAppDispatch } from '../../store/hooks';
import { canAccessM3HiuStaffRoute, safeReadStorageJson } from '../../utils/abdmAccess';
import {
    OT_PLANNED_ACCESS_PERMISSIONS,
    OT_SCHEDULE_ACCESS_PERMISSIONS,
    OT_ROOMS_ACCESS_PERMISSIONS,
    OT_ROOMS_MANAGE_PERMISSIONS,
    OT_WORKFLOW_ACCESS_PERMISSIONS,
    OT_REPORTS_ACCESS_PERMISSIONS,
    hasAnyOtPermission,
    hasExplicitOtPermission,
} from '../../utils/otAccess';
import { logout } from '../../store/slices/authSlice';
import { useBranding } from '../../context/BrandingContext';
import { prefetchRoute } from '../../utils/prefetch';
import {
    FiHome, FiUsers, FiCalendar, FiActivity, FiPackage,
    FiSettings, FiLogOut, FiPieChart, FiClipboard,
    FiFileText, FiPlusSquare, FiDatabase, FiGrid, FiShield, FiMenu, FiX,
    FiClock, FiBox, FiUserCheck, FiHeart, FiCheckCircle, FiUser,
    FiChevronDown, FiChevronRight, FiCpu, FiScissors, FiDollarSign, FiServer
} from 'react-icons/fi';
import GlobalSearch from '../GlobalSearch';
import LabAdminShell from '../lab/LabAdminShell';
import PacificDemoRoleSwitcher from '../demo/PacificDemoRoleSwitcher';
import './DashboardLayout.css';

const DashboardSidebar = memo(({ isOpen, setOpen }) => {
    const { user } = useAuth();
    const { branding, hospitalName } = useBranding();
    const uLocal = safeReadStorageJson('user', {});
    const effectiveUser = (user && Object.keys(user).length > 0) ? user : uLocal;
    const role = (effectiveUser?.roleName || effectiveUser?.role || '').toLowerCase();
    const roleCleanGlobal = ((effectiveUser?.role || effectiveUser?.roleName || effectiveUser?._roleData?.name || '').toLowerCase()).replace(/[\s_-]+/g, '');
    const location = useLocation();
    const navigate = useNavigate();
    const isCentralAdmin = (roleCleanGlobal === 'centraladmin' || roleCleanGlobal === 'superadmin');
    const isFreeDoctorOpd = (effectiveUser?.subscriptionPlan === 'free_doctor_opd');
    const canAccessHiuMenu = canAccessM3HiuStaffRoute(effectiveUser);
    const hasCustomOtAccess = hasExplicitOtPermission(effectiveUser);
    
    // Memoized Categorized Menus with prefetch hooks
    const menuItems = useMemo(() => {
        const isOTRoute = location.pathname.startsWith('/ot') || location.pathname === '/ot-dashboard';
        const roleClean = role.replace(/[\s_-]+/g, '');
        const isBuiltInOtOrAdminRole = ['otmanager', 'otstaff', 'hospitaladmin', 'centraladmin', 'superadmin', 'doctor', 'clinicdoctor', 'resident', 'residentdoctor'].includes(roleClean);
        const isStandardNonOtBuiltInRole = isCentralAdmin || ['hospitaladmin', 'clinicadmin', 'hospitaladministrator', 'clinicadministrator', 'patient', 'accountant', 'cashier', 'billing', 'reception', 'receptionist', 'frontdesk', 'nurse', 'staffnurse', 'headnurse'].includes(roleClean) || roleClean.includes('pharmac') || roleClean.includes('lab') || roleClean.includes('pathologist') || roleClean.includes('phlebotomist') || roleClean.includes('assistant') || roleClean.includes('doctor');

        if (roleClean === 'otmanager' || roleClean === 'otstaff' || (isOTRoute && (role === 'hospitaladmin' || role === 'centraladmin' || role === 'superadmin' || role === 'doctor' || hasCustomOtAccess)) || (!isStandardNonOtBuiltInRole && hasCustomOtAccess)) {
            const canSeeAllOtNav = isBuiltInOtOrAdminRole || hasAnyOtPermission(effectiveUser, ['ot:view', 'ot:manage', 'ot_manage']);
            const otNav = [
                { label: 'OT Dashboard', path: '/ot/dashboard', icon: <FiHome />, prefetchKey: 'ot_dash', prefetchFn: () => import('../../pages/ot/OTDashboard'), show: true },
                { label: 'Planned Surgeries', path: '/ot/planned', icon: <FiClock />, prefetchKey: 'ot_planned', prefetchFn: () => import('../../pages/ot/OTPlannedSurgeries'), show: canSeeAllOtNav || hasAnyOtPermission(effectiveUser, OT_PLANNED_ACCESS_PERMISSIONS) },
                { label: 'OT Schedule', path: '/ot/schedule', icon: <FiCalendar />, prefetchKey: 'ot_sched', prefetchFn: () => import('../../pages/ot/OTSchedulePage'), show: canSeeAllOtNav || hasAnyOtPermission(effectiveUser, OT_SCHEDULE_ACCESS_PERMISSIONS) },
                { label: 'In-OT Workflow', path: '/ot/in-progress', icon: <FiActivity />, prefetchKey: 'ot_inprog', prefetchFn: () => import('../../pages/ot/OTInProgressPage'), show: !canSeeAllOtNav && hasAnyOtPermission(effectiveUser, OT_WORKFLOW_ACCESS_PERMISSIONS) },
                { label: 'OT Rooms', path: '/ot/rooms', icon: <FiBox />, prefetchKey: 'ot_rooms', prefetchFn: () => import('../../pages/ot/OTRoomsPage'), show: canSeeAllOtNav || hasAnyOtPermission(effectiveUser, OT_ROOMS_ACCESS_PERMISSIONS) },
                { label: 'Manage OT Rooms', path: '/ot/rooms/manage', icon: <FiSettings />, prefetchKey: 'ot_rooms_mgr', prefetchFn: () => import('../../pages/hospitaladmin/OTRoomManagement'), show: !isCentralAdmin && roleClean !== 'hospitaladmin' && hasAnyOtPermission(effectiveUser, OT_ROOMS_MANAGE_PERMISSIONS) },
                { label: 'OT Reports', path: '/ot/reports', icon: <FiFileText />, prefetchKey: 'ot_reports', prefetchFn: () => import('../../pages/ot/OTReportsPage'), show: canSeeAllOtNav || hasAnyOtPermission(effectiveUser, OT_REPORTS_ACCESS_PERMISSIONS) }
            ];
            return otNav.filter((item) => item.show).map(({ show: _show, ...item }) => item);
        }

        const isLabRoute = location.pathname.startsWith('/lab');
        const isLabRole = roleClean.includes('lab') || roleClean.includes('pathologist') || roleClean.includes('phlebotomist') || roleClean.includes('samplecollector') || roleClean.includes('samplecollection');

        if (isLabRole || (isLabRoute && (role === 'centraladmin' || role === 'superadmin' || role === 'doctor' || role === 'lab admin'))) {
            if (roleClean.includes('accountant') && role !== 'hospitaladmin' && !isCentralAdmin) {
                return [
                    { label: 'Billing & Ledger', path: '/lab/billing', icon: <FiDollarSign />, prefetchKey: 'lab_bill', prefetchFn: () => import('../../pages/lab/LabBillingDashboard') }
                ];
            }
            const labNav = [];
            if (role === 'centraladmin' || role === 'superadmin') {
                labNav.push({ label: 'System Overview', path: '/supremeadmin', icon: <FiHome />, prefetchKey: 'ca_dash', prefetchFn: () => import('../../pages/centraladmin/CentralAdminDashboard') });
            }
            labNav.push(
                { label: 'Lab Admin Desk', path: '/lab/dashboard', icon: <FiHome />, prefetchKey: 'lab_dash', prefetchFn: () => import('../../pages/lab/LabAdminDashboard') },
                { label: 'Manager Desk', path: '/lab/manager', icon: <FiActivity />, prefetchKey: 'lab_mgr', prefetchFn: () => import('../../pages/lab/LabManagerDashboard') },
                { label: 'Sample Collection', path: '/lab/collection', icon: <FiPackage />, prefetchKey: 'lab_col', prefetchFn: () => import('../../pages/lab/LabCollectionDashboard') },
                { label: 'Accessioning Station', path: '/lab/accessioning', icon: <FiCheckCircle />, prefetchKey: 'lab_acc', prefetchFn: () => import('../../pages/lab/LabAccessioningPage') },
                { label: 'Technical Bench', path: '/lab/bench', icon: <FiCpu />, prefetchKey: 'lab_bench', prefetchFn: () => import('../../pages/lab/LabBenchDashboard') },
                { label: 'Result Entry', path: '/lab/results/entry', icon: <FiFileText />, prefetchKey: 'lab_res_entry', prefetchFn: () => import('../../pages/lab/LabResultEntryPage') },
                { label: 'Pathologist Review', path: '/lab/results/verification', icon: <FiShield />, prefetchKey: 'lab_verif', prefetchFn: () => import('../../pages/lab/LabVerificationDashboard') },
                { label: 'Panic Alerts', path: '/lab/results/critical-alerts', icon: <FiHeart />, prefetchKey: 'lab_alerts', prefetchFn: () => import('../../pages/lab/LabCriticalAlertsPage') },
                { label: 'Lab Billing & Ledger', path: '/lab/billing', icon: <FiDollarSign />, prefetchKey: 'lab_bill', prefetchFn: () => import('../../pages/lab/LabBillingDashboard') },
                { label: 'Diagnostic Reports', path: '/lab/reports', icon: <FiFileText />, prefetchKey: 'lab_reps', prefetchFn: () => import('../../pages/lab/LabReportDashboard') },
                { label: 'Test Catalogue', path: '/lab/catalog', icon: <FiGrid />, prefetchKey: 'lab_cat', prefetchFn: () => import('../../pages/lab/LabMasterCatalogPage') },
                { label: 'Laboratory Locations', path: '/lab/locations', icon: <FiBox />, prefetchKey: 'lab_locs', prefetchFn: () => import('../../pages/lab/LabLocationsPage') },
                { label: 'Clinical Orders', path: '/lab/orders', icon: <FiClipboard />, prefetchKey: 'lab_ords', prefetchFn: () => import('../../pages/lab/LabOrdersPage') }
            );
            return labNav;
        }

        if (isCentralAdmin) {
            const adminNav = [
                { label: 'System Overview', path: '/supremeadmin', icon: <FiHome />, prefetchKey: 'ca_dash', prefetchFn: () => import('../../pages/centraladmin/CentralAdminDashboard') },
                { label: 'Question Library', path: '/admin/question-library', icon: <FiFileText />, prefetchKey: 'ca_ql', prefetchFn: () => import('../../pages/admin/AdminQuestionLibrary') },
                { label: 'Consent Hub', path: '/admin/consent', icon: <FiClipboard />, prefetchKey: 'ca_consent', prefetchFn: () => import('../../pages/admin/ConsentManagement') },
                { label: 'Role & Permissions', path: '/admin/roles', icon: <FiShield />, prefetchKey: 'ca_roles', prefetchFn: () => import('../../pages/admin/AdminRoles') },
                { label: 'Manage All Staff', path: '/admin/users', icon: <FiUsers />, prefetchKey: 'ca_users', prefetchFn: () => import('../../pages/admin/Admin') },
            ];
            return adminNav;
        }
        if (roleClean === 'hospitaladmin' || roleClean === 'clinicadmin' || roleClean === 'hospitaladministrator' || roleClean === 'clinicadministrator') {
            const u = safeReadStorageJson('user', {});
            if (u.clinicType === 'clinic' || u.subscriptionPlan === 'starter') {
                const clinicNav = [
                    { label: 'Clinic Hub', path: '/hospitaladmin', icon: <FiHome />, prefetchKey: 'ha_clinic', prefetchFn: () => import('../../pages/hospitaladmin/ClinicDashboard') },
                    { label: 'Billing & Payments', path: '/billing/patient', icon: <FiFileText />, prefetchKey: 'ha_billing', prefetchFn: () => import('../../pages/billing/PatientBillingProfile') },
                    { label: 'Refund Approvals', path: '/hospitaladmin/refunds', icon: <FiDollarSign />, prefetchKey: 'ha_refunds', prefetchFn: () => import('../../pages/hospitaladmin/HospitalAdminRefunds') },
                    { label: 'Vial Management', path: '/hospitaladmin/vials', icon: <FiBox />, prefetchKey: 'ha_vials', prefetchFn: () => import('../../pages/hospitaladmin/VialManagement') },
                    { label: 'Package Management', path: '/hospitaladmin/packages', icon: <FiGrid />, prefetchKey: 'ha_packages', prefetchFn: () => import('../../pages/hospitaladmin/PackageManagement') },
                    { label: 'Data Migration', path: '/hospitaladmin/data-migration', icon: <FiDatabase />, prefetchKey: 'ha_migration', prefetchFn: () => import('../../pages/hospitaladmin/DataMigration') },
                    { label: 'Local DB & Sync', path: '/hospitaladmin/local-sync', icon: <FiServer />, prefetchKey: 'ha_localsync', prefetchFn: () => import('../../pages/hospitaladmin/LocalSync') },
                ];
                if (canAccessHiuMenu) {
                    clinicNav.push({ label: 'ABDM → HIU / Health Information', path: '/hospitaladmin?mode=abdm-hiu', icon: <FiShield />, prefetchKey: 'ha_clinic_hiu', prefetchFn: () => import('../../pages/hospitaladmin/ClinicDashboard') });
                }
                return clinicNav;
            }
            const hospitalNav = [
                { label: 'Hospital Overview', path: '/hospitaladmin', icon: <FiHome />, prefetchKey: 'ha_dash', prefetchFn: () => import('../../pages/hospitaladmin/HospitalAdminDashboard') },
                { label: 'Vial Management', path: '/hospitaladmin/vials', icon: <FiBox />, prefetchKey: 'ha_vials', prefetchFn: () => import('../../pages/hospitaladmin/VialManagement') },
                { label: 'Clinical Questions', path: '/hospitaladmin/question-library', icon: <FiFileText />, prefetchKey: 'ha_ql', prefetchFn: () => import('../../pages/hospitaladmin/HospitalAdminQuestionLibrary') },
                { label: 'Staff Management', path: '/admin/users', icon: <FiUsers />, prefetchKey: 'ha_users', prefetchFn: () => import('../../pages/admin/Admin') },
                { label: 'Doctors Feed', path: '/admin/doctors', icon: <FiActivity />, prefetchKey: 'ha_doctors', prefetchFn: () => import('../../pages/admin/AdminDoctors') },
                { label: 'Pharma Inventory', path: '/pharmacy/inventory', icon: <FiPackage />, prefetchKey: 'ha_pharma', prefetchFn: () => import('../../pages/pharmacy/PharmacyInventory') },
                { label: 'Billing & Payments', path: '/billing/patient', icon: <FiFileText />, prefetchKey: 'ha_billing', prefetchFn: () => import('../../pages/billing/PatientBillingProfile') },
                { label: 'Refund Approvals', path: '/hospitaladmin/refunds', icon: <FiDollarSign />, prefetchKey: 'ha_refunds', prefetchFn: () => import('../../pages/hospitaladmin/HospitalAdminRefunds') },
                { label: 'Package Management', path: '/hospitaladmin/packages', icon: <FiGrid />, prefetchKey: 'ha_packages', prefetchFn: () => import('../../pages/hospitaladmin/PackageManagement') },
                { label: 'Data Migration', path: '/hospitaladmin/data-migration', icon: <FiDatabase />, prefetchKey: 'ha_migration', prefetchFn: () => import('../../pages/hospitaladmin/DataMigration') },
                { label: 'Local DB & Sync', path: '/hospitaladmin/local-sync', icon: <FiServer />, prefetchKey: 'ha_localsync', prefetchFn: () => import('../../pages/hospitaladmin/LocalSync') },
            ];
            if (canAccessHiuMenu) {
                hospitalNav.push({ label: 'ABDM → HIU / Health Information', path: '/hospitaladmin?tab=abdm-hiu', icon: <FiShield />, prefetchKey: 'ha_hiu', prefetchFn: () => import('../../pages/hospitaladmin/HospitalAdminDashboard') });
            }
            return hospitalNav;
        }
        if (role === 'doctor_assistant' || role === 'doctor assistant' || role === 'clinical assistant' || role.includes('assistant')) {
            return [
                { label: 'Assistant Dashboard', path: '/assistant/dashboard', icon: <FiHome />, prefetchKey: 'asst_dash', prefetchFn: () => import('../../pages/assistant/DoctorAssistantDashboard') },
                { label: 'Immunization Tracker', path: '/assistant/immunization', icon: <FiShield />, prefetchKey: 'asst_vax', prefetchFn: () => import('../../pages/assistant/DoctorAssistantImmunization') },
                { label: 'Patient Queue', path: '/assistant/queue', icon: <FiUsers />, prefetchKey: 'asst_queue', prefetchFn: () => import('../../pages/assistant/DoctorAssistantQueue') },
                { label: 'IPD Clinical Records', path: '/doctor/ipd-patients', icon: <FiActivity />, prefetchKey: 'asst_ipd', prefetchFn: () => import('../../pages/doctors/DoctorIPDPatients') },
            ];
        }
        const uLocal = safeReadStorageJson('user', {});
        if (user?.subscriptionPlan === 'free_doctor_opd' || uLocal?.subscriptionPlan === 'free_doctor_opd') {
            return [
                { label: 'Appointment Management', path: '/opd/appointments', icon: <FiCalendar />, prefetchKey: 'opd_appts', prefetchFn: () => import('../../pages/opd/AppointmentManagement') },
                { label: 'Doctor Patient Tray', path: '/opd/tray', icon: <FiActivity />, prefetchKey: 'opd_tray', prefetchFn: () => import('../../pages/opd/DoctorPatientTray') },
                { label: 'Payment & History', path: '/opd/money-tracker', icon: <FiDollarSign />, prefetchKey: 'opd_money', prefetchFn: () => import('../../pages/opd/MoneyTracker') },
                { label: 'Revisit Schedule', path: '/opd/revisits', icon: <FiClock />, prefetchKey: 'opd_revisits', prefetchFn: () => import('../../pages/opd/RevisitSchedule') },
            ];
        }
        if (role === 'doctor' || role === 'clinic doctor' || role === 'clinicdoctor' || role === 'resident' || role === 'residentdoctor' || role === 'resident doctor' || role.includes('resident') || (role.includes('doctor') && !role.includes('assistant'))) {
            const docItems = [
                { label: 'Dashboard', path: '/doctor/dashboard', icon: <FiHome />, prefetchKey: 'doc_dash', prefetchFn: () => import('../../pages/doctors/DoctorDashboard') },
                { label: 'My Patients', path: '/doctor/patients', icon: <FiUsers />, prefetchKey: 'doc_patients', prefetchFn: () => import('../../pages/doctors/Patient') },
                { label: 'IPD Clinical Records', path: '/doctor/ipd-patients', icon: <FiActivity />, prefetchKey: 'doc_ipd', prefetchFn: () => import('../../pages/doctors/DoctorIPDPatients') },
                { label: 'AI Assistant', path: '/doctor/ai-assistant', icon: <FiCpu />, prefetchKey: 'doc_ai', prefetchFn: () => import('../../pages/doctors/AIAssistant') },
                { label: 'Surgeries', path: '/doctor/surgeries', icon: <FiScissors />, prefetchKey: 'doc_surgeries', prefetchFn: () => import('../../pages/doctors/DoctorSurgeries') },
                { label: 'Real-Time Monitoring', path: '/doctor/real-time-monitoring', icon: <FiActivity />, prefetchKey: 'doc_rtm', prefetchFn: () => import('../../pages/monitoring/RealTimeMonitoring') },
            ];
            return docItems;
        }
        if (role === 'reception' || role === 'receptionist' || role === 'frontdesk' || role === 'front desk') {
            return [
                { label: 'Reception Dashboard', path: '/reception/dashboard', icon: <FiHome />, prefetchKey: 'rec_dash', prefetchFn: () => import('../../pages/reception/ReceptionDashboard') },
                { label: 'Patient Registration', path: '/reception/dashboard?view=intake', icon: <FiPlusSquare />, prefetchKey: 'rec_intake', prefetchFn: () => import('../../pages/reception/ReceptionDashboard') },
                { label: 'Patient Desk', path: '/reception/patient-desk', icon: <FiUsers />, prefetchKey: 'rec_desk', prefetchFn: () => import('../../pages/reception/ReceptionDashboard') },
                { label: 'Patient Billing', path: '/billing/patient', icon: <FiFileText />, prefetchKey: 'rec_billing', prefetchFn: () => import('../../pages/billing/PatientBillingProfile') },
                { label: 'Cash Refunds', path: '/reception/refunds', icon: <FiDollarSign />, prefetchKey: 'rec_refunds', prefetchFn: () => import('../../pages/reception/ReceptionRefunds') },
            ];
        }
        if (role.includes('pharmac')) {
            return [
                { label: 'Inventory', path: '/pharmacy/inventory', icon: <FiPackage />, prefetchKey: 'pharm_inv', prefetchFn: () => import('../../pages/pharmacy/PharmacyInventory') },
                { label: 'Pharmacy Orders', path: '/pharmacy/orders', icon: <FiClipboard />, prefetchKey: 'pharm_orders', prefetchFn: () => import('../../pages/pharmacy/PharmacyOrders') },
                { label: 'Purchase Invoices', path: '/pharmacy/purchase-invoices', icon: <FiFileText />, prefetchKey: 'pharm_invs', prefetchFn: () => import('../../pages/pharmacy/PurchaseInvoiceHistory') },
                { label: 'Returns', path: '/pharmacy/returns', icon: <FiActivity />, prefetchKey: 'pharm_rets', prefetchFn: () => import('../../pages/pharmacy/PharmacyReturns') },
                { label: 'Vendor Returns', path: '/pharmacy/vendor-returns', icon: <FiActivity />, prefetchKey: 'pharm_vret', prefetchFn: () => import('../../pages/pharmacy/VendorReturns') },
                { label: 'Collections', path: '/pharmacy/collections', icon: <FiPieChart />, prefetchKey: 'pharm_colls', prefetchFn: () => import('../../pages/pharmacy/PharmacyCollections') },
                { label: 'Departments', path: '/pharmacy/departments', icon: <FiGrid />, prefetchKey: 'pharm_depts', prefetchFn: () => import('../../pages/pharmacy/PharmacyDepartments') },
            ];
        }

        if (role === 'accountant') {
            return [
                { label: 'Dashboard', path: '/accountant/dashboard', icon: <FiPieChart />, prefetchKey: 'acc_dash', prefetchFn: () => import('../../pages/accountant/AccountantDashboard') },
                { label: 'Financial Records', path: '/accountant/financial-records', icon: <FiFileText />, prefetchKey: 'acc_records', prefetchFn: () => import('../../pages/accountant/AccountantFinancialRecords') },
                { label: 'Refunds', path: '/accountant/refunds', icon: <FiDollarSign />, prefetchKey: 'acc_refunds', prefetchFn: () => import('../../pages/accountant/AccountantRefunds') },
                { label: 'History', path: '/accountant/history', icon: <FiClock />, prefetchKey: 'acc_hist', prefetchFn: () => import('../../pages/accountant/AccountantHistory') },
            ];
        }
        if (role === 'cashier') {
            return [
                { label: 'Billing/Payments', path: '/cashier/billing', icon: <FiFileText />, prefetchKey: 'cash_bill', prefetchFn: () => import('../../pages/cashier/CashierDashboard') },
            ];
        }
        if (role === 'nurse' || role === 'staffnurse' || role === 'headnurse') {
            const nurseItems = [
                { label: 'Nurse IPD Care', path: '/nurse/dashboard', icon: <FiHome />, prefetchKey: 'nurse_dash', prefetchFn: () => import('../../pages/nurse/NurseDashboard') },
                { label: 'Patient Reports & Consents', path: '/nurse/patient-documents', icon: <FiFileText />, prefetchKey: 'nurse_docs', prefetchFn: () => import('../../pages/nurse/NursePatientDocuments') },
            ];
            const nursePerms = Array.isArray(user?._roleData?.permissions) ? user._roleData.permissions : [];
            const hasExplicitNurseHiuAccess = ['abdm_hiu_view', 'abdm_hiu_initiate', 'abdm_hiu_decrypt', 'abdm_hiu_manage', 'abdm_manage'].some((p) => nursePerms.includes(p));
            if (canAccessHiuMenu && hasExplicitNurseHiuAccess) {
                nurseItems.push({ label: 'ABDM → HIU / Health Information', path: '/abdm/hiu', icon: <FiShield />, prefetchKey: 'nurse_abdm_hiu', prefetchFn: () => import('../../pages/abdm/AbdmHiuPage') });
            }
            nurseItems.push({ label: 'Real-Time Monitoring', path: '/nurse/real-time-monitoring', icon: <FiActivity />, prefetchKey: 'nurse_rtm', prefetchFn: () => import('../../pages/monitoring/RealTimeMonitoring') });
            return nurseItems;
        }
        if (role === 'billing') {
            return [
                { label: 'Patient Billing', path: '/cashier/billing', icon: <FiFileText />, prefetchKey: 'bill_page', prefetchFn: () => import('../../pages/cashier/CashierDashboard') },
            ];
        }
        if (role === 'patient') {
            return [
                { label: 'Patient Dashboard', path: '/patient/dashboard', icon: <FiHome />, prefetchKey: 'pat_dash', prefetchFn: () => import('../../pages/patient/PatientDashboard') },
            ];
        }
        const fallbackNav = [
            { label: 'My Dashboard', path: '/my-dashboard', icon: <FiHome />, prefetchKey: 'my_dash', prefetchFn: () => import('../../pages/RoleDashboard') },
        ];
        if (hasCustomOtAccess) {
            fallbackNav.push({ label: 'OT Command Center', path: '/ot/dashboard', icon: <FiScissors />, prefetchKey: 'ot_dash', prefetchFn: () => import('../../pages/ot/OTDashboard') });
        }
        if (canAccessHiuMenu) {
            fallbackNav.push({ label: 'ABDM → HIU / Health Information', path: '/abdm/hiu', icon: <FiShield />, prefetchKey: 'abdm_hiu', prefetchFn: () => import('../../pages/abdm/AbdmHiuPage') });
        }
        return fallbackNav;
    }, [role, isCentralAdmin, location.pathname, user?.clinicType, user?.subscriptionPlan, user?._roleData?.permissions, canAccessHiuMenu, hasCustomOtAccess, effectiveUser]);

    const isPathActive = (itemPath) => {
        const currentPath = location.pathname;
        const currentSearch = location.search;
        
        if (itemPath.includes('?')) {
            const [basePath, searchPart] = itemPath.split('?');
            return currentPath === basePath && currentSearch.includes(searchPart);
        }
        
        if (itemPath === '/reception/dashboard') {
            const searchParams = new URLSearchParams(currentSearch);
            const view = searchParams.get('view');
            return currentPath === '/reception/dashboard' && (!view || view === 'welcome');
        }

        if (itemPath === '/reception/patient-desk') {
            const searchParams = new URLSearchParams(currentSearch);
            const view = searchParams.get('view');
            return currentPath === '/reception/patient-desk' || (
                currentPath === '/reception/dashboard' &&
                ['desk', 'list', 'availability', 'rebook', 'edit'].includes(view)
            );
        }

        if (itemPath === '/ot/dashboard' && (currentPath === '/ot/dashboard' || currentPath === '/ot-dashboard' || currentPath === '/ot')) {
            return true;
        }

        if (itemPath === '/my-dashboard' && (currentPath === '/doctor/dashboard' || currentPath === '/my-dashboard')) {
            return true;
        }

        if (itemPath === '/doctor/surgeries' && (currentPath.startsWith('/doctor/surgeries') || currentPath.startsWith('/doctor/surgery-referrals') || currentPath.startsWith('/doctor/surgery-plans'))) {
            return true;
        }
        
        if (itemPath && itemPath.includes('?')) {
            return `${currentPath}${location.search || ''}` === itemPath;
        }
        if (itemPath === '/hospitaladmin' && currentPath === '/hospitaladmin' && location.search) {
            const sp = new URLSearchParams(location.search);
            if (sp.get('tab') === 'abdm-hiu' || sp.get('tab') === 'abdm' || sp.get('mode') === 'abdm-hiu') return false;
        }
        if (itemPath === '/hospitaladmin?tab=abdm-hiu' && currentPath === '/hospitaladmin') {
            const sp = new URLSearchParams(location.search);
            return sp.get('tab') === 'abdm-hiu' || sp.get('tab') === 'abdm';
        }
        return currentPath === itemPath;
    };

    return (
        <aside className={`erp-sidebar ${isOpen ? 'open' : 'collapsed'} ${isCentralAdmin ? 'ca-erp-sidebar' : ''}`}>
            <div className={`sidebar-brand ${isCentralAdmin ? 'ca-sidebar-brand' : ''}`}>
                <div className="ca-brand-container">
                    <img
                        src={(isCentralAdmin ? '/assets/logo.png' : (branding?.logoUrl || branding?.logo || '/assets/logo.png'))}
                        alt={hospitalName || "Medical 365"}
                        onError={(e) => {
                            if (!e.target.dataset.triedAssets) {
                                e.target.dataset.triedAssets = '1';
                                e.target.src = '/assets/logo.png';
                            } else {
                                e.target.onerror = null;
                                e.target.src = '/logo.png';
                            }
                        }}
                        style={{ height: '36px', maxWidth: '175px', width: 'auto', objectFit: 'contain' }}
                    />
                </div>
                <button 
                    className="block lg:hidden p-1 rounded-md hover:bg-gray-100 transition-colors" 
                    onClick={() => setOpen(false)}
                    style={{ border: 'none', background: 'transparent', cursor: 'pointer' }}
                >
                    <FiX size={24} color="#64748b" />
                </button>
            </div>
            
            <nav className="sidebar-nav">
                {menuItems.map((item, idx) => {
                    const active = isPathActive(item.path);
                    const caThemes = ['theme-green', 'theme-blue', 'theme-teal', 'theme-purple', 'theme-pink'];
                    const currentThemeClass = `ca-sidebar-link ${caThemes[idx % caThemes.length]}`;

                    const handlePrefetch = () => {
                        if (item.prefetchFn) {
                            prefetchRoute(item.prefetchKey || item.path, item.prefetchFn, true);
                        }
                    };

                    const handleNavClick = () => {
                        // Instant drawer dismissal on mobile/tablet screens
                        if (typeof window !== 'undefined' && window.innerWidth <= 1024) {
                            setOpen(false);
                        }
                    };

                    return (
                        <NavLink 
                            key={item.path || idx} 
                            to={item.path} 
                            end
                            className={() => `sidebar-link ${item.isSubItem ? 'sidebar-sub-link' : ''} ${active ? 'active' : ''} ${currentThemeClass}`}
                            onClick={handleNavClick}
                            onMouseEnter={handlePrefetch}
                            onTouchStart={handlePrefetch}
                        >
                            <span className="sidebar-link-icon">{item.icon}</span>
                            <span className="sidebar-link-text">{item.label}</span>
                        </NavLink>
                    );
                })}

                {/* AI Assistant Card inside Sidebar (Image + AI Assistant title only) */}
                {!isFreeDoctorOpd && (role === 'hospitaladmin' || isCentralAdmin || role.includes('doctor')) && isOpen && (
                    <div 
                        className="ha-sidebar-ai-card"
                        onClick={() => navigate('/doctor/ai-assistant')}
                        style={{ cursor: 'pointer' }}
                        title="Open AI Assistant"
                    >
                        {/* Cute 3D AI Robot Illustration with glowing pedestal */}
                        <div className="ha-sidebar-ai-bot-wrap">
                            <svg className="ha-sidebar-ai-bot-svg" viewBox="0 0 160 140" fill="none" xmlns="http://www.w3.org/2000/svg">
                                <defs>
                                    <radialGradient id="haBotGlow" cx="50%" cy="50%" r="50%">
                                        <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.45" />
                                        <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
                                    </radialGradient>
                                    <linearGradient id="haBotBody" x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="0%" stopColor="#ffffff" />
                                        <stop offset="100%" stopColor="#e0f2fe" />
                                    </linearGradient>
                                    <linearGradient id="haBotVisor" x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="0%" stopColor="#0f172a" />
                                        <stop offset="100%" stopColor="#1e293b" />
                                    </linearGradient>
                                </defs>
                                <ellipse cx="80" cy="125" rx="55" ry="12" fill="url(#haBotGlow)" />
                                <ellipse cx="80" cy="125" rx="42" ry="8" stroke="#38bdf8" strokeWidth="1.5" strokeDasharray="4 3" />
                                <ellipse cx="80" cy="122" rx="30" ry="6" stroke="#0ea5e9" strokeWidth="1.8" />
                                <ellipse cx="80" cy="92" rx="26" ry="20" fill="url(#haBotBody)" stroke="#93c5fd" strokeWidth="1.2" />
                                <path d="M 68 86 Q 80 94 92 86" stroke="#38bdf8" strokeWidth="2" strokeLinecap="round" />
                                <ellipse cx="44" cy="85" rx="7" ry="14" fill="#ffffff" stroke="#93c5fd" strokeWidth="1.2" />
                                <ellipse cx="116" cy="85" rx="7" ry="14" fill="#ffffff" stroke="#93c5fd" strokeWidth="1.2" />
                                <rect x="52" y="38" width="56" height="42" rx="18" fill="url(#haBotBody)" stroke="#93c5fd" strokeWidth="1.4" />
                                <rect x="58" y="44" width="44" height="26" rx="12" fill="url(#haBotVisor)" />
                                <ellipse cx="68" cy="56" rx="5" ry="6" fill="#38bdf8" />
                                <ellipse cx="92" cy="56" rx="5" ry="6" fill="#38bdf8" />
                                <ellipse cx="69" cy="54" rx="2" ry="2" fill="#ffffff" />
                                <ellipse cx="93" cy="54" rx="2" ry="2" fill="#ffffff" />
                                <line x1="80" y1="38" x2="80" y2="28" stroke="#93c5fd" strokeWidth="2.5" strokeLinecap="round" />
                                <circle cx="80" cy="26" r="4" fill="#0ea5e9" />
                                <circle cx="80" cy="26" r="2" fill="#ffffff" />
                            </svg>
                        </div>

                        <div className="ha-sidebar-ai-footer">
                            <h4 className="ha-sidebar-ai-title">AI Assistant</h4>
                        </div>
                    </div>
                )}

                <PacificDemoRoleSwitcher
                    compact={!isOpen}
                    onRoleSwitched={() => {
                        if (typeof window !== 'undefined' && window.innerWidth <= 1024) {
                            setOpen(false);
                        }
                    }}
                />
            </nav>

        </aside>
    );
});

const TopBar = ({ toggleSidebar, sidebarOpen }) => {
    const { user } = useAuth();
    const dispatch = useAppDispatch();
    const navigate = useNavigate();
    const location = useLocation();
    const uLocal = safeReadStorageJson('user', {});
    const effectiveTopUser = (user && Object.keys(user).length > 0) ? user : uLocal;
    const roleClean = ((effectiveTopUser?.role || effectiveTopUser?.roleName || effectiveTopUser?._roleData?.name || '').toLowerCase()).replace(/[\s_-]+/g, '');
    const isCentralAdmin = (roleClean === 'centraladmin' || roleClean === 'superadmin');
    const isFreeDoctorOpd = (effectiveTopUser?.subscriptionPlan === 'free_doctor_opd' || uLocal?.subscriptionPlan === 'free_doctor_opd');
    const [dropdownOpen, setDropdownOpen] = useState(false);
    const dropdownRef = useRef(null);

    useEffect(() => {
        const handleClickOutside = (event) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
                setDropdownOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const handleLogout = (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        setDropdownOpen(false);
        try {
            localStorage.removeItem('loginTime');
        } catch (_) {}
        dispatch(logout());
        navigate('/login');
    };

    // Helper to format last login time dynamically
    const formatLastLogin = (timestamp) => {
        let dateVal = timestamp;
        if (!dateVal && typeof window !== 'undefined') {
            dateVal = localStorage.getItem('loginTime');
            if (!dateVal) {
                dateVal = new Date().toISOString();
                try {
                    localStorage.setItem('loginTime', dateVal);
                } catch (_) {}
            }
        }
        const date = new Date(dateVal);
        if (isNaN(date.getTime())) return 'Recently Active';

        const now = new Date();
        const isToday = date.toDateString() === now.toDateString();
        
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        const isYesterday = date.toDateString() === yesterday.toDateString();

        const timeStr = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

        if (isToday) {
            return `Today, ${timeStr}`;
        } else if (isYesterday) {
            return `Yesterday, ${timeStr}`;
        } else {
            const dateStr = date.toLocaleDateString('en-US', { day: '2-digit', month: 'short' });
            return `${dateStr}, ${timeStr}`;
        }
    };

    // Helper to get initials
    const getInitials = (name) => {
        return (name || 'U').split(' ').map(n => n[0]).join('').toUpperCase().substring(0, 2);
    };

    const formatRoleLabel = (userObj, isFreeOpd) => {
        if (isFreeOpd) return 'Doctor OPD';
        const raw = String(userObj?.roleName || userObj?._roleData?.name || userObj?.role || '').trim();
        if (!raw) return 'User';
        const normalized = raw.toLowerCase().replace(/[\s_-]+/g, '');
        const roleMap = {
            hospitaladmin: 'Hospital Admin',
            centraladmin: 'Super Admin',
            superadmin: 'Super Admin',
            reception: 'Receptionist',
            receptionist: 'Receptionist',
            doctor: 'Doctor',
            clinicdoctor: 'Clinic Doctor',
            resident: 'Resident Doctor',
            residentdoctor: 'Resident Doctor',
            doctorassistant: 'Doctor Assistant',
            assistant: 'Clinical Assistant',
            clinicalassistant: 'Clinical Assistant',
            staffnurse: 'Staff Nurse',
            headnurse: 'Head Nurse',
            nurse: 'Nurse',
            otmanager: 'OT Manager',
            otstaff: 'OT Staff',
            labadmin: 'Lab Admin',
            labmanager: 'Lab Manager',
            labtechnician: 'Lab Technician',
            labreceptionist: 'Lab Receptionist',
            pathologist: 'Pathologist',
            phlebotomist: 'Phlebotomist',
            accountant: 'Accountant',
            cashier: 'Cashier',
            pharmacist: 'Pharmacist',
            patient: 'Patient',
        };
        return roleMap[normalized] || raw.replace(/[_-]+/g, ' ');
    };

    const getPageTitle = (pathname, search = '') => {
        const searchParams = new URLSearchParams(search || '');
        const view = (searchParams.get('view') || '').toLowerCase();

        if (pathname === '/opd/tray') return 'Doctor Patient Tray';
        if (pathname === '/opd/appointments') return 'Appointment Management';
        if (pathname === '/opd/money-tracker') return 'Payment & History';
        if (pathname === '/opd/revisits') return 'Revisit Schedule';
        if (pathname.includes('real-time-monitoring')) return 'Real-Time Monitoring';
        if (pathname === '/nurse/dashboard') return 'Nurse IPD Care';
        if (pathname === '/nurse/patient-documents') return 'Patient Reports & Clinical Consents';
        if (pathname === '/nurse/opd-queue') return 'OPD Patient Queue';
        if (pathname === '/nurse/appointments') return 'Appointments';
        if (pathname.startsWith('/nurse/patient/') || pathname.startsWith('/nurse/ipd/patient/')) return 'Patient IPD Care';
        if (pathname === '/ipd/command-center' || pathname === '/nurse/command-center') return 'IPD Command Center';
        if (pathname === '/doctor/dashboard' || pathname === '/doctor/cases') return 'Doctor Dashboard';
        if (pathname.startsWith('/doctor/patients/')) return 'Patient Profile';
        if (pathname === '/doctor/patients') return 'My Patients';
        if (pathname === '/doctor/ai-assistant') return 'AI Clinical Assistant';
        if (pathname === '/doctor/abdm-hiu' || pathname === '/abdm/hiu') return 'ABDM HIU Dashboard';
        if (pathname === '/doctor/ipd-patients') return 'IPD Clinical Records';
        if (pathname.startsWith('/doctor/ipd/patient/')) return 'IPD Patient Clinical Workspace';
        if (pathname === '/doctor/surgeries' || pathname === '/doctor/surgery-referrals' || pathname === '/doctor/surgery-plans') return 'Surgeries';
        if (pathname.includes('/doctor/patient/')) return 'Patient Consultation Details';
        if (pathname === '/patient/dashboard') return 'Patient Dashboard';
        if (pathname === '/patient/book-appointment') return 'Book Appointment';
        if (pathname.includes('/patient/')) return 'Patient Profile';
        if (pathname === '/reception/patient-desk') return 'Patient Desk';
        if (pathname === '/reception/dashboard') {
            if (view === 'intake') return 'Patient Registration';
            if (view === 'rebook') return 'Book Appointment';
            if (view === 'edit') return 'Edit Patient Profile';
            if (view === 'desk' || view === 'list' || view === 'availability') return 'Patient Desk';
            if (view === 'scan-share') return 'ABDM Scan & Share';
            if (view === 'transactions') return 'Transactions';
            return 'Reception Dashboard';
        }
        if (pathname === '/reception/patients') return 'Patient Search';
        if (pathname === '/reception/refunds') return 'Cash Refunds';
        if (pathname === '/assistant/dashboard') return 'Doctor Assistant Dashboard';
        if (pathname === '/assistant/immunization') return 'Immunization & Vaccination Tracker';
        if (pathname === '/assistant/queue') return 'Patient Preparation Queue';
        if (pathname === '/assistant/question-library') return 'Question Library';
        if (pathname.startsWith('/assistant/preparation')) return 'Patient Preparation';
        if (pathname === '/ot/dashboard' || pathname === '/ot-dashboard') return 'OT Command Center';
        if (pathname === '/ot/planned') return 'Planned Surgeries';
        if (pathname === '/ot/schedule') return 'OT Surgery Schedule';
        if (pathname === '/ot/rooms') return 'OT Rooms Live Suite Board';
        if (pathname === '/ot/rooms/manage') return 'OT Room Configuration';
        if (pathname === '/ot/pre-op') return 'Pre-Op Clearance';
        if (pathname === '/ot/in-progress' || pathname === '/ot/in-ot') return 'In-OT Surgeries';
        if (pathname === '/ot/post-op') return 'Post-Op Recovery';
        if (pathname === '/ot/completed') return 'Completed Surgeries';
        if (pathname === '/ot/surgeons') return 'Surgeons & Teams';
        if (pathname === '/ot/reports') return 'OT Reports';
        if (pathname === '/accountant/dashboard') return 'Dashboard';
        if (pathname === '/accountant/financial-records') return 'Financial Records';
        if (pathname === '/accountant/refunds') return 'Refunds';
        if (pathname === '/accountant/history') return 'Payment History';
        if (pathname === '/billing/patient') return 'Patient Billing';
        if (pathname === '/cashier/billing') return 'Billing & Payments';
        if (pathname === '/pharmacy/inventory') return 'Pharmacy Inventory';
        if (pathname === '/pharmacy/orders') return 'Pharmacy Orders';
        if (pathname === '/pharmacy/purchase-invoices') return 'Purchase Invoices';
        if (pathname === '/pharmacy/returns') return 'Pharmacy Returns';
        if (pathname === '/pharmacy/vendor-returns') return 'Vendor Returns';
        if (pathname === '/pharmacy/collections') return 'Pharmacy Collections';
        if (pathname === '/pharmacy/departments') return 'Pharmacy Departments';
        if (pathname === '/hospitaladmin') return 'Dashboard';
        if (pathname === '/hospitaladmin/question-library') return 'Question Library';
        if (pathname === '/hospitaladmin/vials') return 'Vial Management';
        if (pathname === '/hospitaladmin/refunds') return 'Refund Requests';
        if (pathname === '/hospitaladmin/packages') return 'Package Management';
        if (pathname === '/hospitaladmin/data-migration') return 'Data Migration';
        if (pathname === '/hospitaladmin/local-sync' || pathname === '/hospitaladmin/settings') return 'Local Sync & Settings';
        if (pathname === '/admin') return 'Admin Dashboard';
        if (pathname === '/admin/users') return 'Manage Staff';
        if (pathname === '/admin/doctors') return 'Doctors';
        if (pathname === '/admin/labs') return 'Lab Management';
        if (pathname === '/admin/lab-tests') return 'Lab Tests';
        if (pathname === '/admin/pharmacy') return 'Pharmacy Management';
        if (pathname === '/admin/reception') return 'Reception Management';
        if (pathname === '/admin/services') return 'Services';
        if (pathname === '/admin/roles') return 'Roles & Permissions';
        if (pathname === '/admin/medicines') return 'Medicines';
        if (pathname === '/admin/question-library') return 'Question Library';
        if (pathname === '/admin/test-packages') return 'Test Packages';
        if (pathname === '/admin/consent') return 'Consent Hub';
        if (pathname === '/supremeadmin/revenue') return 'Revenue Analytics';
        if (pathname === '/supremeadmin') return 'System Overview';
        if (pathname === '/appointment') return 'Appointment';
        if (pathname === '/appointment/success') return 'Appointment Confirmed';
        if (pathname === '/lab-reports') return 'Lab Reports';
        if (pathname === '/dashboard' || pathname === '/my-dashboard') return 'Dashboard';

        const lastPart = pathname.split('/').filter(Boolean).pop();
        return lastPart ? decodeURIComponent(lastPart).replace(/[-_]+/g, ' ') : 'Dashboard';
    };

    const pageTitle = getPageTitle(location.pathname, location.search);
    const roleLabel = formatRoleLabel(user, isFreeDoctorOpd);

    return (
        <header className={`erp-topbar ${isCentralAdmin ? 'ca-erp-topbar' : ''}`}>
            <div className="topbar-left">
                <button className="sidebar-toggle" onClick={toggleSidebar}>
                    <div className={`hamburger ${sidebarOpen ? 'active' : ''}`}>
                        <FiMenu size={24} color="#1e293b" />
                    </div>
                </button>
                {isCentralAdmin ? (
                    <div className="ca-topbar-breadcrumb">
                        <span className="ca-bc-user-type">{pageTitle}</span>
                        <span className="ca-bc-divider">/</span>
                        <span className="ca-bc-tag">{roleLabel}</span>
                    </div>
                ) : (
                    <div className="breadcrumb-wrap">
                        <span className="curr-page-name capitalize">
                            {pageTitle}
                        </span>
                        <span className="path-slash">/</span>
                        <span className="path-user-role" style={isFreeDoctorOpd ? { color: '#0d9488', fontWeight: 700 } : undefined}>
                            {roleLabel}
                        </span>
                    </div>
                )}
            </div>

            <div className="topbar-right">
                <div className="ca-topbar-actions">
                    {user?.isDemo && (
                        <div 
                            className="demo-mode-badge"
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                                color: '#ffffff',
                                padding: '4px 11px',
                                borderRadius: '9999px',
                                fontSize: '0.72rem',
                                fontWeight: '800',
                                letterSpacing: '0.08em',
                                boxShadow: '0 2px 8px rgba(217, 119, 6, 0.35)',
                                textTransform: 'uppercase',
                                userSelect: 'none',
                                whiteSpace: 'nowrap'
                            }}
                            title="Medical365 Demo Mode (Isolated Tenant)"
                        >
                            <span style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#ffffff', display: 'inline-block' }} />
                            DEMO MODE
                        </div>
                    )}
                    <GlobalSearch />

                    {/* Profile Dropdown Container */}
                    <div className="ca-profile-dropdown-container" ref={dropdownRef}>
                        <button 
                            type="button"
                            className={`ca-user-profile-circle-btn ${dropdownOpen ? 'active' : ''}`}
                            onClick={() => setDropdownOpen(prev => !prev)}
                            title={user?.name ? `${user.name} (${user.role || 'User'})` : 'Account & Profile'}
                            aria-label="Account & Profile"
                        >
                            <div className="ca-avatar-wrapper">
                                <div className="ca-avatar-circle">
                                    {user?.avatar ? (
                                        <img src={user.avatar} alt={user.name} />
                                    ) : (
                                        <span>{getInitials(user?.name) || 'PH'}</span>
                                    )}
                                </div>
                                <div className="ca-avatar-online" />
                            </div>
                        </button>

                        {/* Dropdown Modal Card (Separate sibling, stationary & smooth) */}
                        {dropdownOpen && (
                            <div className="ca-profile-dropdown-card" onClick={(e) => e.stopPropagation()}>
                                {/* Speech Bubble Pointer Arrow */}
                                <div className="ca-dropdown-pointer" />

                                {/* Header Row with Cyber Avatar & Security Graphic */}
                                <div className="ca-drop-header">
                                    {/* Wave Watermark Background */}
                                    <div className="ca-drop-cyber-wave" />

                                    {/* Left Avatar with Orbital Ring and Shield */}
                                    <div className="ca-drop-avatar-wrap">
                                        <div className="ca-avatar-orbital-ring">
                                            <span className="ca-orbital-node node-1" />
                                            <span className="ca-orbital-node node-2" />
                                        </div>
                                        <div className="ca-drop-avatar">
                                            {user?.avatar ? (
                                                <img src={user.avatar} alt={user.name} />
                                            ) : (
                                                <span>{getInitials(user?.name) || 'PH'}</span>
                                            )}
                                        </div>
                                        <div className="ca-avatar-shield-badge" title="Security Verified">
                                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                                                <path d="M9 12l2 2 4-4"/>
                                            </svg>
                                        </div>
                                    </div>

                                    {/* Center User Info */}
                                    <div className="ca-drop-user-info">
                                        <h3 className="ca-drop-name">{user?.name || 'Pawan Harish'}</h3>
                                        <p className="ca-drop-email">{user?.email || 'pawanharish2@gmail.com'}</p>
                                        <div className="ca-drop-badge-tag">
                                            <span className="ca-crown-icon">👑</span>
                                            <span className="ca-badge-text">{(user?.role || 'CENTRALADMIN').toUpperCase().replace(/\s+/g, '')}</span>
                                        </div>
                                    </div>

                                    {/* Right 3D Security Shield Graphic */}
                                    <div className="ca-drop-shield-graphic">
                                        <div className="ca-shield-orbit-ring">
                                            <span className="ca-shield-particle" />
                                        </div>
                                        <div className="ca-shield-hex-box">
                                            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                                                <path d="M12 2L3 6.5v6c0 5.55 3.84 10.74 9 12.5 5.16-1.76 9-6.95 9-12.5v-6L12 2z" fill="url(#shieldCyberGrad)" />
                                                <path d="M12 7.5a2 2 0 0 0-2 2v1.5h4V9.5a2 2 0 0 0-2-2z" stroke="#ffffff" strokeWidth="1.3" />
                                                <rect x="8.5" y="11" width="7" height="5" rx="1.2" fill="#ffffff" />
                                                <circle cx="12" cy="13.5" r="0.8" fill="#4338ca" />
                                                <defs>
                                                    <linearGradient id="shieldCyberGrad" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
                                                        <stop stopColor="#38bdf8"/>
                                                        <stop offset="0.5" stopColor="#6366f1"/>
                                                        <stop offset="1" stopColor="#a855f7"/>
                                                    </linearGradient>
                                                </defs>
                                            </svg>
                                        </div>
                                    </div>
                                </div>

                                {/* Single Compact Last Login Card */}
                                <div className="ca-drop-login-card">
                                    <div className="ca-login-icon-box">
                                        <FiClock size={15} />
                                    </div>
                                    <div className="ca-login-texts">
                                        <span className="ca-login-label">Last Login</span>
                                        <span className="ca-login-value">{formatLastLogin(user?.lastLogin)}</span>
                                    </div>
                                </div>

                                {/* Logout Session Button */}
                                <button 
                                    type="button" 
                                    onClick={handleLogout} 
                                    className="ca-drop-logout-btn"
                                >
                                    <FiLogOut size={15} />
                                    <span>Logout</span>
                                </button>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </header>
    );
};

const DashboardLayout = ({ children }) => {
    const { user } = useAuth();
    const location = useLocation();
    // All LMS routes (/lab and /lab/*) use the unified white-label LabAdminShell
    // Hospital and Clinic dashboards outside /lab remain completely unaffected.
    const useDedicatedLabAdminShell = (
        location.pathname === '/lab' ||
        location.pathname.startsWith('/lab/')
    );

    const isFullBleed = location.pathname.includes('/patient') || 
                        location.pathname.includes('/patients') || 
                        location.pathname.includes('/real-time-monitoring') || 
                        location.pathname.includes('/monitoring');
    const [sidebarOpen, setSidebarOpen] = useState(typeof window !== 'undefined' ? window.innerWidth > 1024 : true);

    useEffect(() => {
        const handleResize = () => {
            if (window.innerWidth <= 1024) {
                setSidebarOpen(false);
            } else {
                setSidebarOpen(true);
            }
        };
        window.addEventListener('resize', handleResize);
        handleResize();
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    const activeAccountKey = user?.id || user?._id || 'guest';

    if (useDedicatedLabAdminShell) {
        return <LabAdminShell key={activeAccountKey}>{children}</LabAdminShell>;
    }

    return (
        <div className="erp-layout">
            <DashboardSidebar isOpen={sidebarOpen} setOpen={setSidebarOpen} />
            <div 
                className={`sidebar-overlay ${sidebarOpen ? 'show' : ''}`} 
                onClick={() => setSidebarOpen(false)}
            />
            <div className={`erp-main-area ${sidebarOpen ? 'shifted' : 'full'}`}>
                <TopBar sidebarOpen={sidebarOpen} toggleSidebar={() => setSidebarOpen(!sidebarOpen)} />
                <main className={`erp-page-content ${isFullBleed ? 'erp-fullbleed-content' : ''}`}>
                    <React.Fragment key={activeAccountKey}>{children}</React.Fragment>
                </main>
            </div>
        </div>
    );
};

export { TopBar, DashboardSidebar };
export default DashboardLayout;
