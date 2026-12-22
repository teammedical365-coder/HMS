import React, { Suspense, lazy, useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';

// Layout & Common Components (Loaded immediately)
import Navbar from '../components/Navbar';
import DashboardLayout from '../components/layouts/DashboardLayout';
import ProtectedRoute from '../components/ProtectedRoute';
import M3HiuRouteGuard from '../components/abdm/m3/M3HiuRouteGuard';
import { safeReadStorageJson } from '../utils/abdmAccess';
import {
    OT_DASHBOARD_ACCESS_PERMISSIONS,
    OT_PLANNED_ACCESS_PERMISSIONS,
    OT_SCHEDULE_ACCESS_PERMISSIONS,
    OT_ROOMS_ACCESS_PERMISSIONS,
    OT_ROOMS_MANAGE_PERMISSIONS,
    OT_WORKFLOW_ACCESS_PERMISSIONS,
    OT_REPORTS_ACCESS_PERMISSIONS,
    hasExplicitOtPermission,
    getDefaultOtLandingPath,
} from '../utils/otAccess';
import LabProtectedRoute from '../components/lab/LabProtectedRoute';
import PatientProtectedRoute from '../components/PatientProtectedRoute';
import RouteLoadingFallback from '../components/common/RouteLoadingFallback';
import RouteErrorBoundary from '../components/common/RouteErrorBoundary';
import { useAuth } from '../store/hooks';
import { getSubdomain } from '../utils/subdomain';
import { prefetchRoutes } from '../utils/prefetch';
import { useHostnameResolver, PORTAL_TYPES, isDevEnvironment, isSignupPortal, isWebsitePortal } from '../utils/hostnameResolver';
import InvalidPortalPage from '../pages/InvalidPortalPage';

// ============================================================
// Route-Level Code Splitting (React.lazy)
// ============================================================

// Role Dashboard Hub
const RoleDashboard = lazy(() => import('../pages/RoleDashboard'));

// User Pages
const Services = lazy(() => import('../pages/user/Services'));
const Doctors = lazy(() => import('../pages/user/Doctors'));
const Appointment = lazy(() => import('../pages/user/Appointment'));
const AppointmentSuccess = lazy(() => import('../pages/user/AppointmentSuccess'));
const LabReports = lazy(() => import('../pages/user/LabReports'));
const Dashboard = lazy(() => import('../pages/user/Dashboard'));
const Pharmacy = lazy(() => import('../pages/user/Pharmacy'));
const Login = lazy(() => import('../pages/user/Login'));
const Signup = lazy(() => import('../pages/user/Signup'));
const FreeOpdSignup = lazy(() => import('../pages/public/FreeOpdSignup'));
const Home = lazy(() => import('../pages/Home'));

// Dedicated Free Doctor OPD Pages
const PatientMonitoring = lazy(() => import('../pages/opd/PatientMonitoring'));
const DoctorPatientTray = lazy(() => import('../pages/opd/DoctorPatientTray'));
const AppointmentManagement = lazy(() => import('../pages/opd/AppointmentManagement'));
const MoneyTracker = lazy(() => import('../pages/opd/MoneyTracker'));
const RevisitSchedule = lazy(() => import('../pages/opd/RevisitSchedule'));

// Doctor Pages
const DoctorDashboard = lazy(() => import('../pages/doctors/DoctorDashboard'));
const AbdmHiuPage = lazy(() => import('../pages/abdm/AbdmHiuPage'));
const Patient = lazy(() => import('../pages/doctors/Patient'));
const AdminLabTests = lazy(() => import('../pages/admin/AdminLabTests'));
const DoctorPatientDetails = lazy(() => import('../pages/doctors/DoctorPatientDetails'));
const AIAssistant = lazy(() => import('../pages/doctors/AIAssistant'));
const SurgeryReferrals = lazy(() => import('../pages/doctors/SurgeryReferrals'));
const MySurgeryPlans = lazy(() => import('../pages/doctors/MySurgeryPlans'));
const DoctorSurgeries = lazy(() => import('../pages/doctors/DoctorSurgeries'));
const DoctorIPDPatients = lazy(() => import('../pages/doctors/DoctorIPDPatients'));
const DoctorIPDWorkspace = lazy(() => import('../pages/doctors/DoctorIPDWorkspace'));
const UnifiedPatientProfile = lazy(() => import('../pages/patient/UnifiedPatientProfile'));
const PatientPortalLogin = lazy(() => import('../pages/patient/PatientPortalLogin'));
const PatientSignup = lazy(() => import('../pages/patient/PatientSignup'));
const PatientForgotPassword = lazy(() => import('../pages/patient/PatientForgotPassword'));
const PatientResetPassword = lazy(() => import('../pages/patient/PatientResetPassword'));
const PatientDashboard = lazy(() => import('../pages/patient/PatientDashboard'));

// Hospital Admin (Tier 2) Pages
const Admin = lazy(() => import('../pages/admin/Admin'));
const AdminDoctors = lazy(() => import('../pages/admin/AdminDoctors'));
const AdminLabs = lazy(() => import('../pages/admin/AdminLabs'));
const AdminPharmacy = lazy(() => import('../pages/admin/AdminPharmacy'));
const AdminReception = lazy(() => import('../pages/admin/AdminReception'));
const AdminServices = lazy(() => import('../pages/admin/AdminServices'));
const AdminRoles = lazy(() => import('../pages/admin/AdminRoles'));
const AdminMainDashboard = lazy(() => import('../pages/admin/AdminMainDashboard'));
const AdminMedicines = lazy(() => import('../pages/admin/AdminMedicines'));
const AdminQuestionLibrary = lazy(() => import('../pages/admin/AdminQuestionLibrary'));
const AdminTestPackages = lazy(() => import('../pages/admin/AdminTestPackages'));

// Central Admin (Tier 1) Pages — /supremeadmin
const CentralAdminLogin = lazy(() => import('../pages/centraladmin/CentralAdminLogin'));
const CentralAdminSignup = lazy(() => import('../pages/centraladmin/CentralAdminSignup'));
const CentralAdminDashboard = lazy(() => import('../pages/centraladmin/CentralAdminDashboard'));
const SystemRevenueDashboard = lazy(() => import('../pages/centraladmin/SystemRevenueDashboard'));

// Hospital Admin (Tier 2) Pages — /hospitaladmin
const HospitalAdminLogin = lazy(() => import('../pages/hospitaladmin/HospitalAdminLogin'));
const HospitalAdminDashboard = lazy(() => import('../pages/hospitaladmin/HospitalAdminDashboard'));
const ClinicDashboard = lazy(() => import('../pages/hospitaladmin/ClinicDashboard'));
const HospitalLogin = lazy(() => import('../pages/hospitaladmin/HospitalLogin'));
const HospitalAdminQuestionLibrary = lazy(() => import('../pages/hospitaladmin/HospitalAdminQuestionLibrary'));
const VialManagement = lazy(() => import('../pages/hospitaladmin/VialManagement'));
const PackageManagement = lazy(() => import('../pages/hospitaladmin/PackageManagement'));
const DataMigration = lazy(() => import('../pages/hospitaladmin/DataMigration'));
const LocalSync = lazy(() => import('../pages/hospitaladmin/LocalSync'));

// Cashier Routing
const CashierDashboard = lazy(() => import('../pages/cashier/CashierDashboard'));

// Legacy Admin Auth
const AdminLogin = lazy(() => import('../pages/administration/AdminLogin'));
const AdminSignup = lazy(() => import('../pages/administration/AdminSignup'));

// Consent Management
const ConsentManagement = lazy(() => import('../pages/admin/ConsentManagement'));

// Lab Pages (Phase 2 Workstations & Locations)
const LabRouter = lazy(() => import('../pages/lab/LabRouter'));
const LabDashboard = lazy(() => import('../pages/lab/LabDashboard'));
const LabAdminDashboard = lazy(() => import('../pages/lab/LabAdminDashboard'));
const LabManagerDashboard = lazy(() => import('../pages/lab/LabManagerDashboard'));
const LabReceptionDashboard = lazy(() => import('../pages/lab/LabReceptionDashboard'));
const LabCollectionDashboard = lazy(() => import('../pages/lab/LabCollectionDashboard'));
const LabBenchDashboard = lazy(() => import('../pages/lab/LabBenchDashboard'));
const LabVerificationDashboard = lazy(() => import('../pages/lab/LabVerificationDashboard'));
const LabBillingDashboard = lazy(() => import('../pages/lab/LabBillingDashboard'));
const LabLocationsPage = lazy(() => import('../pages/lab/LabLocationsPage'));
const LabMasterCatalogPage = lazy(() => import('../pages/lab/LabMasterCatalogPage'));
const LabPatientsPage = lazy(() => import('../pages/lab/LabPatientsPage'));
const LabOrdersPage = lazy(() => import('../pages/lab/LabOrdersPage'));
const LabOrderBookingPage = lazy(() => import('../pages/lab/LabOrderBookingPage'));
const LabAccessioningPage = lazy(() => import('../pages/lab/LabAccessioningPage'));
const LabSampleDetailPage = lazy(() => import('../pages/lab/LabSampleDetailPage'));
const LabRecollectionsPage = lazy(() => import('../pages/lab/LabRecollectionsPage'));
const LabTransfersPage = lazy(() => import('../pages/lab/LabTransfersPage'));
const LabResultDashboard = lazy(() => import('../pages/lab/LabResultDashboard'));
const LabResultEntryPage = lazy(() => import('../pages/lab/LabResultEntryPage'));
const LabVerificationPage = lazy(() => import('../pages/lab/LabVerificationPage'));
const LabCriticalAlertsPage = lazy(() => import('../pages/lab/LabCriticalAlertsPage'));
const LabResultDetailPage = lazy(() => import('../pages/lab/LabResultDetailPage'));
const LabReportDashboard = lazy(() => import('../pages/lab/LabReportDashboard'));
const LabReportGenerator = lazy(() => import('../pages/lab/LabReportGenerator'));
const LabReportReviewPage = lazy(() => import('../pages/lab/LabReportReviewPage'));
const LabReleasedReportsPage = lazy(() => import('../pages/lab/LabReleasedReportsPage'));
const LabReportTemplatePage = lazy(() => import('../pages/lab/LabReportTemplatePage'));
const LabReportDeliveryPage = lazy(() => import('../pages/lab/LabReportDeliveryPage'));
const AssignedTests = lazy(() => import('../pages/lab/AssignedTests'));
const CompletedReports = lazy(() => import('../pages/lab/CompletedReports'));

// Pharmacy Management Pages
const PharmacyInventory = lazy(() => import('../pages/pharmacy/PharmacyInventory'));
const PharmacyOrders = lazy(() => import('../pages/pharmacy/PharmacyOrders'));
const PurchaseInvoiceHistory = lazy(() => import('../pages/pharmacy/PurchaseInvoiceHistory'));
const PharmacyReturns = lazy(() => import('../pages/pharmacy/PharmacyReturns'));
const VendorReturns = lazy(() => import('../pages/pharmacy/VendorReturns'));
const PharmacyCollections = lazy(() => import('../pages/pharmacy/PharmacyCollections'));
const PharmacyDepartments = lazy(() => import('../pages/pharmacy/PharmacyDepartments'));

// Reception Pages
const ReceptionDashboard = lazy(() => import('../pages/reception/ReceptionDashboard'));
const ReceptionPatients = lazy(() => import('../pages/reception/ReceptionPatients'));

// OT Management Pages (Multi-Page System)
const OTDashboard = lazy(() => import('../pages/ot/OTDashboard'));
const OTPlannedSurgeries = lazy(() => import('../pages/ot/OTPlannedSurgeries'));
const OTSchedulePage = lazy(() => import('../pages/ot/OTSchedulePage'));
const OTRoomsPage = lazy(() => import('../pages/ot/OTRoomsPage'));
const OTPreOpPage = lazy(() => import('../pages/ot/OTPreOpPage'));
const OTInProgressPage = lazy(() => import('../pages/ot/OTInProgressPage'));
const OTPostOpPage = lazy(() => import('../pages/ot/OTPostOpPage'));
const OTCompletedPage = lazy(() => import('../pages/ot/OTCompletedPage'));
const OTSurgeonsPage = lazy(() => import('../pages/ot/OTSurgeonsPage'));
const OTReportsPage = lazy(() => import('../pages/ot/OTReportsPage'));
const OTRoomManagement = lazy(() => import('../pages/hospitaladmin/OTRoomManagement'));

// Accountant / Finance Pages
const AccountantDashboard = lazy(() => import('../pages/accountant/AccountantDashboard'));
const AccountantFinancialRecords = lazy(() => import('../pages/accountant/AccountantFinancialRecords'));
const AccountantRefunds = lazy(() => import('../pages/accountant/AccountantRefunds'));
const AccountantHistory = lazy(() => import('../pages/accountant/AccountantHistory'));
const HospitalAdminRefunds = lazy(() => import('../pages/hospitaladmin/HospitalAdminRefunds'));
const ReceptionRefunds = lazy(() => import('../pages/reception/ReceptionRefunds'));

// Billing Pages
const PatientBillingProfile = lazy(() => import('../pages/billing/PatientBillingProfile'));

// Nurse & IPD Command Center Pages
const NurseDashboard = lazy(() => import('../pages/nurse/NurseDashboard'));
const NursePatientWorkspace = lazy(() => import('../pages/nurse/NursePatientWorkspace'));
const NurseOPDQueue = lazy(() => import('../pages/nurse/NurseOPDQueue'));
const NurseAppointments = lazy(() => import('../pages/nurse/NurseAppointments'));
const IPDCommandCenter = lazy(() => import('../pages/nurse/IPDCommandCenter'));
const NursePatientDocuments = lazy(() => import('../pages/nurse/NursePatientDocuments'));

// Real-Time Monitoring
const RealTimeMonitoring = lazy(() => import('../pages/monitoring/RealTimeMonitoring'));

// Doctor Assistant / Clinical Assistant Pages
const DoctorAssistantDashboard = lazy(() => import('../pages/assistant/DoctorAssistantDashboard'));
const DoctorAssistantImmunization = lazy(() => import('../pages/assistant/DoctorAssistantImmunization'));
const DoctorAssistantQueue = lazy(() => import('../pages/assistant/DoctorAssistantQueue'));
const DoctorAssistantQuestionLibrary = lazy(() => import('../pages/assistant/DoctorAssistantQuestionLibrary'));
const DoctorAssistantPreparation = lazy(() => import('../pages/assistant/DoctorAssistantPreparation'));

// Subdomains reserved for the platform itself — NOT hospital slugs
const RESERVED_SUBDOMAINS = ['admin', 'www', 'api', 'signup'];

const SmartDashboardRedirector = () => {
    const subdomain = getSubdomain();
    const u = safeReadStorageJson('user', {});
    const roleStr = (u.role || '').toLowerCase();
    
    // Dedicated Single Doctor OPD Plan → Patient Monitoring Hub
    if (u.subscriptionPlan === 'free_doctor_opd') {
        return <Navigate to="/opd/tray" replace />;
    }
    
    if (roleStr === 'centraladmin' || roleStr === 'superadmin') {
        return <Navigate to="/supremeadmin" replace />;
    }

    // Nurse role → dedicated nurse dashboard
    if (roleStr === 'nurse' || roleStr === 'staffnurse' || roleStr === 'headnurse') {
        return <Navigate to="/nurse/dashboard" replace />;
    }

    // Doctor Assistant / Clinical Assistant role → dedicated assistant dashboard
    if (roleStr === 'doctor_assistant' || roleStr === 'doctor assistant' || roleStr === 'clinical assistant' || roleStr.includes('assistant')) {
        return <Navigate to="/assistant/dashboard" replace />;
    }

    // Laboratory Management System (LMS) Phase 2 Workstation Routing
    if (roleStr.includes('pathologist')) return <Navigate to="/lab/verification" replace />;
    if (roleStr.includes('phlebotomist') || roleStr.includes('sample collector') || roleStr === 'sample collection') return <Navigate to="/lab/collection" replace />;
    if (roleStr.includes('technician') || roleStr.includes('lab tech')) return <Navigate to="/lab/bench" replace />;
    if (roleStr.includes('lab receptionist')) return <Navigate to="/lab/reception" replace />;
    if (roleStr.includes('lab accountant')) return <Navigate to="/lab/billing" replace />;
    if (roleStr.includes('lab manager')) return <Navigate to="/lab/manager" replace />;
    if (roleStr.includes('lab admin') || roleStr === 'lab') return <Navigate to="/lab/dashboard" replace />;

    const builtInLandingRoles = ['hospitaladmin', 'centraladmin', 'superadmin', 'doctor', 'clinic doctor', 'clinicdoctor', 'reception', 'receptionist', 'patient'];
    if (!builtInLandingRoles.includes(roleStr)) {
        if (u.dashboardPath && u.dashboardPath !== '/') {
            return <Navigate to={u.dashboardPath} replace />;
        }
        if (hasExplicitOtPermission(u) && (!Array.isArray(u.navLinks) || u.navLinks.length === 0)) {
            return <Navigate to={getDefaultOtLandingPath(u)} replace />;
        }
    }

    if (subdomain && !RESERVED_SUBDOMAINS.includes(subdomain)) {
        if (u.subscriptionPlan === 'starter' && roleStr === 'hospitaladmin') {
            return <Navigate to="/hospitaladmin" replace />;
        }
        return <Navigate to="/my-dashboard" replace />;
    }
    return <Navigate to="/supremeadmin" replace />;
};

/**
 * SubdomainRoleGuard — enforces that the user's role matches the subdomain context.
 *
 * admin.domain.com   → only centraladmin / superadmin allowed
 * slug.domain.com    → hospital staff allowed, centraladmin/superadmin blocked
 * localhost (null)   → no enforcement (local dev without subdomain)
 */
const SubdomainRoleGuard = ({ children }) => {
    const { user, isAuthenticated } = useAuth();
    const subdomain = getSubdomain();

    if (subdomain && isAuthenticated && user) {
        const role = (user.role || '').toLowerCase();
        const isCentralRole = role === 'centraladmin' || role === 'superadmin';
        const isAdminSubdomain = subdomain === 'admin';

        // Central admin must operate from admin.* subdomain or base domain
        if (isCentralRole && !isAdminSubdomain && !RESERVED_SUBDOMAINS.includes(subdomain)) {
            return <Navigate to="/supremeadmin" replace />;
        }

        // Hospital staff / hospital admin must NOT operate from admin.* subdomain
        if (!isCentralRole && isAdminSubdomain) {
            return <Navigate to="/login" replace />;
        }
    }

    return children;
};

/**
 * HostnameLoadingScreen — shown while hostname resolution is in progress
 */
const HostnameLoadingScreen = () => (
    <div style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#030712',
        color: '#0ea5e9',
        fontFamily: "'Inter', 'Segoe UI', system-ui, sans-serif",
    }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' }}>
            <div style={{
                width: '40px',
                height: '40px',
                border: '3px solid rgba(14, 165, 233, 0.15)',
                borderTopColor: '#0ea5e9',
                borderRadius: '50%',
                animation: 'spin 0.8s linear infinite',
            }} />
            <span style={{ fontSize: '14px', opacity: 0.7 }}>Verifying portal...</span>
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
    </div>
);

/**
 * Helper: Determines if the current portal type allows admin routes
 */
const isAdminPortal = (portalType) =>
    portalType === PORTAL_TYPES.ADMIN || portalType === PORTAL_TYPES.DEVELOPMENT;

/**
 * Helper: Determines if the current portal type allows hospital routes
 */
const isHospitalPortal = (portalType) =>
    portalType === PORTAL_TYPES.HOSPITAL || portalType === PORTAL_TYPES.DEVELOPMENT;

/**
 * ExternalRedirect — Safely redirects to an external URL on route mount,
 * avoiding eager side-effect execution during React Router JSX definition.
 */
const ExternalRedirect = ({ to, replace = true }) => {
    useEffect(() => {
        if (typeof window !== 'undefined' && to) {
            if (replace) {
                window.location.replace(to);
            } else {
                window.location.href = to;
            }
        }
    }, [to, replace]);
    return null;
};

/**
 * SignupPortalLoginHandler — Handles /login on the dedicated signup portal.
 * If a hospital slug query param is provided, redirects to that hospital's login;
 * otherwise redirects to the signup home page.
 */
const SignupPortalLoginHandler = () => {
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const slug = params.get('slug');
        const email = params.get('email');
        const baseDomain = import.meta.env.VITE_BASE_DOMAIN || 'medical365.in';
        if (slug) {
            window.location.href = "https://" + slug + "." + baseDomain + "/login" + (email ? "?email=" + encodeURIComponent(email) : "");
        }
    }, []);

    const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const slug = params ? params.get('slug') : null;

    if (slug) return null;
    return <Navigate to="/" replace />;
};

/**
 * FreeOpdSignupRoute — Renders FreeOpdSignup in local development, or safely
 * redirects to the dedicated signup portal when explicitly navigated to on web domains.
 */
const FreeOpdSignupRoute = () => {
    useEffect(() => {
        if (typeof window !== 'undefined' && !isDevEnvironment()) {
            window.location.replace('https://signup.medical365.in');
        }
    }, []);

    if (isDevEnvironment()) {
        return <FreeOpdSignup />;
    }
    return null;
};

/**
 * UnauthenticatedRoot — Routes unauthenticated visits to '/' based on portal type.
 */
const UnauthenticatedRoot = ({ portalType }) => {
    if (isAdminPortal(portalType)) {
        return <Navigate to="/supremeadmin" replace />;
    }
    if (isHospitalPortal(portalType)) {
        return <Navigate to="/login" replace />;
    }
    return <InvalidPortalPage />;
};

/**
 * UnauthenticatedLogin — Routes unauthenticated visits to '/login' based on portal type.
 */
const UnauthenticatedLogin = ({ portalType }) => {
    if (isAdminPortal(portalType)) {
        return <Navigate to="/supremeadmin" replace />;
    }
    if (isHospitalPortal(portalType)) {
        return <Login />;
    }
    return <InvalidPortalPage />;
};

const MainRoutes = () => {
    const { isAuthenticated, user } = useAuth();
    const { portalType, isResolving } = useHostnameResolver();

    // Smart Idle Prefetching of high-probability next pages based on user role
    useEffect(() => {
        if (!isAuthenticated || !user) return;
        const role = (user.role || '').toLowerCase();

        if (role === 'centraladmin' || role === 'superadmin') {
            prefetchRoutes([
                { key: 'central_dash', importFn: () => import('../pages/centraladmin/CentralAdminDashboard') },
                { key: 'admin_users', importFn: () => import('../pages/admin/Admin') },
                { key: 'admin_roles', importFn: () => import('../pages/admin/AdminRoles') },
                { key: 'admin_ql', importFn: () => import('../pages/admin/AdminQuestionLibrary') },
                { key: 'admin_consent', importFn: () => import('../pages/admin/ConsentManagement') },
            ]);
        } else if (role === 'hospitaladmin') {
            prefetchRoutes([
                { key: 'hosp_dash', importFn: () => import('../pages/hospitaladmin/HospitalAdminDashboard') },
                { key: 'clinic_dash', importFn: () => import('../pages/hospitaladmin/ClinicDashboard') },
                { key: 'hosp_users', importFn: () => import('../pages/admin/Admin') },
                { key: 'hosp_doctors', importFn: () => import('../pages/admin/AdminDoctors') },
                { key: 'hosp_ql', importFn: () => import('../pages/hospitaladmin/HospitalAdminQuestionLibrary') },
                { key: 'hosp_vials', importFn: () => import('../pages/hospitaladmin/VialManagement') },
                { key: 'hosp_packages', importFn: () => import('../pages/hospitaladmin/PackageManagement') },
                { key: 'hosp_migration', importFn: () => import('../pages/hospitaladmin/DataMigration') },
                { key: 'hosp_pharmacy', importFn: () => import('../pages/pharmacy/PharmacyInventory') },
                { key: 'hosp_ipd', importFn: () => import('../pages/nurse/IPDCommandCenter') },
                { key: 'hosp_ot', importFn: () => import('../pages/ot/OTDashboard') },
            ]);
        } else if (role === 'doctor' || role === 'clinic doctor') {
            prefetchRoutes([
                { key: 'doc_dash', importFn: () => import('../pages/doctors/DoctorDashboard') },
                { key: 'doc_patients', importFn: () => import('../pages/doctors/Patient') },
                { key: 'doc_details', importFn: () => import('../pages/doctors/DoctorPatientDetails') },
                { key: 'doc_ipd', importFn: () => import('../pages/nurse/IPDCommandCenter') },
            ]);
        } else if (role === 'reception' || role === 'receptionist') {
            prefetchRoutes([
                { key: 'rec_dash', importFn: () => import('../pages/reception/ReceptionDashboard') },
                { key: 'rec_billing', importFn: () => import('../pages/billing/PatientBillingProfile') },
            ]);
        } else if (role === 'nurse' || role === 'staffnurse' || role === 'headnurse') {
            prefetchRoutes([
                { key: 'nurse_dash', importFn: () => import('../pages/nurse/NurseDashboard') },
                { key: 'nurse_docs', importFn: () => import('../pages/nurse/NursePatientDocuments') },
                { key: 'nurse_opd', importFn: () => import('../pages/nurse/NurseOPDQueue') },
                { key: 'nurse_appts', importFn: () => import('../pages/nurse/NurseAppointments') },
                { key: 'nurse_ws', importFn: () => import('../pages/nurse/NursePatientWorkspace') },
                { key: 'nurse_ipd', importFn: () => import('../pages/nurse/IPDCommandCenter') },
            ]);
        } else if (role === 'doctor_assistant' || role === 'doctor assistant' || role === 'clinical assistant' || role.includes('assistant')) {
            prefetchRoutes([
                { key: 'asst_dash', importFn: () => import('../pages/assistant/DoctorAssistantDashboard') },
                { key: 'asst_queue', importFn: () => import('../pages/assistant/DoctorAssistantQueue') },
                { key: 'asst_ql', importFn: () => import('../pages/assistant/DoctorAssistantQuestionLibrary') },
                { key: 'asst_prep', importFn: () => import('../pages/assistant/DoctorAssistantPreparation') },
            ]);
        }
    }, [isAuthenticated, user]);

    // ═══════════════════════════════════════════════════════════════════════════
    // HOSTNAME VALIDATION — runs BEFORE any route rendering
    // ═══════════════════════════════════════════════════════════════════════════

    // 1. While hostname is being resolved, show loading (not a login page)
    if (isResolving) {
        return <HostnameLoadingScreen />;
    }

    // 2. Invalid hostname → show Invalid Portal Page for ALL routes
    if (portalType === PORTAL_TYPES.INVALID) {
        return <InvalidPortalPage errorType="invalid" />;
    }

    // 3. Network error → show network error page (NOT admin fallback)
    if (portalType === PORTAL_TYPES.NETWORK_ERROR) {
        return <InvalidPortalPage errorType="network" />;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ═══════════════════════════════════════════════════════════════════════════
    // DEDICATED SIGNUP PORTAL — signup.medical365.in
    // ═══════════════════════════════════════════════════════════════════════════
    if (portalType === PORTAL_TYPES.SIGNUP) {
        return (
            <RouteErrorBoundary>
                <Suspense fallback={<RouteLoadingFallback />}>
                    <Routes>
                        <Route path="/" element={<FreeOpdSignup />} />
                        <Route path="/signup" element={<FreeOpdSignup />} />
                        <Route path="/free-opd-signup" element={<Navigate to="/" replace />} />
                        <Route path="/login" element={<SignupPortalLoginHandler />} />
                        <Route path="*" element={<Navigate to="/" replace />} />
                    </Routes>
                </Suspense>
            </RouteErrorBoundary>
        );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // MAIN WEBSITE PORTAL — medical365.in and www.medical365.in
    // ═══════════════════════════════════════════════════════════════════════════
    if (portalType === PORTAL_TYPES.WEBSITE) {
        return (
            <RouteErrorBoundary>
                <Suspense fallback={<RouteLoadingFallback />}>
                    <Routes>
                        <Route path="/" element={<Home />} />
                        <Route path="/home" element={<Home />} />
                        <Route path="/services" element={<Services />} />
                        <Route path="/doctors" element={<Doctors />} />
                        <Route path="/appointment" element={<Appointment />} />
                        <Route path="/appointment/success" element={<AppointmentSuccess />} />
                        <Route path="/lab-reports" element={<LabReports />} />
                        <Route path="/pharmacy" element={<Pharmacy />} />
                        {/* CRITICAL: medical365.in/login must NOT render HMS login and must NOT redirect to admin portal */}
                        <Route path="/login" element={<Navigate to="/" replace />} />
                        <Route path="/free-opd-signup" element={<ExternalRedirect to="https://signup.medical365.in" />} />
                        <Route path="/signup" element={<ExternalRedirect to="https://signup.medical365.in" />} />
                        <Route path="*" element={<Navigate to="/" replace />} />
                    </Routes>
                </Suspense>
            </RouteErrorBoundary>
        );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // VALID HOSTNAME — render routes based on portal type + auth state
    // ═══════════════════════════════════════════════════════════════════════════
    
    return (
        <>
            <RouteErrorBoundary>
                <Suspense fallback={<RouteLoadingFallback />}>
                    {isAuthenticated ? (
                        <DashboardLayout>
                          <SubdomainRoleGuard>
                            <Routes>
                                <Route path="/" element={<SmartDashboardRedirector />} />
                                <Route path="/services" element={<Navigate to="/" replace />} />
                                <Route path="/doctors" element={<Navigate to="/" replace />} />
                                <Route path="/services/:serviceId/doctors" element={<Navigate to="/" replace />} />

                                {/* Flat Architecture - Handled by Subdomains */}
                                <Route path="patient/:id/department/:department" element={<ProtectedRoute requiredPermissions={[]}><UnifiedPatientProfile /></ProtectedRoute>} />
                                <Route path="patient/:id" element={<ProtectedRoute requiredPermissions={[]}><UnifiedPatientProfile /></ProtectedRoute>} />
                                <Route path="my-dashboard" element={<ProtectedRoute requiredPermissions={[]}>
                                    {(() => {
                                        const u = safeReadStorageJson('user', {});
                                        if (u.subscriptionPlan === 'free_doctor_opd') {
        return <Navigate to="/opd/tray" replace />;
    }
                                        if (u.subscriptionPlan === 'starter' && u.role === 'hospitaladmin') {
                                            return <Navigate to="/hospitaladmin" replace />;
                                        }
                                        return <RoleDashboard />;
                                    })()}
                                </ProtectedRoute>} />
                                <Route path="appointment" element={<Appointment />} />
                                <Route path="appointment/success" element={<AppointmentSuccess />} />
                                <Route path="lab-reports" element={<LabReports />} />
                                <Route path="dashboard" element={<Dashboard />} />
                                <Route path="pharmacy" element={<Pharmacy />} />

                                {/* Transitions between roles/admin */}
                                <Route path="doctor/dashboard" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor']}>
                                    {(() => {
                                        const u = safeReadStorageJson('user', {});
                                        if (u.subscriptionPlan === 'free_doctor_opd') return <Navigate to="/opd/tray" replace />;
                                        return <DoctorDashboard />;
                                    })()}
                                </ProtectedRoute>} />
                                <Route path="doctor/cases" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor']}><DoctorDashboard /></ProtectedRoute>} />
                                <Route path="doctor/patients" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor']}>
                                    {(() => {
                                        const u = safeReadStorageJson('user', {});
                                        if (u.subscriptionPlan === 'free_doctor_opd') return <Navigate to="/opd/tray" replace />;
                                        return <Patient />;
                                    })()}
                                </ProtectedRoute>} />
                                <Route path="doctor/patients/:id" element={<ProtectedRoute requiredPermissions={[]}><UnifiedPatientProfile /></ProtectedRoute>} />
                                <Route path="doctor/patient/:id" element={<ProtectedRoute requiredPermissions={['visit_diagnose']} allowedRoles={['doctor', 'clinic doctor']}><DoctorPatientDetails /></ProtectedRoute>} />
                                <Route path="doctor/ai-assistant" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'superadmin', 'centraladmin']}>
                                    {(() => {
                                        const u = safeReadStorageJson('user', {});
                                        if (u.subscriptionPlan === 'free_doctor_opd') return <Navigate to="/opd/tray" replace />;
                                        return <AIAssistant />;
                                    })()}
                                </ProtectedRoute>} />
                                <Route path="doctor/surgeries" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'superadmin', 'centraladmin']}>
                                    {(() => {
                                        const u = safeReadStorageJson('user', {});
                                        if (u.subscriptionPlan === 'free_doctor_opd') return <Navigate to="/opd/tray" replace />;
                                        return <DoctorSurgeries />;
                                    })()}
                                </ProtectedRoute>} />
                                <Route path="doctor/surgery-referrals" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'superadmin', 'centraladmin']}><DoctorSurgeries defaultTab="referrals" /></ProtectedRoute>} />
                                <Route path="doctor/surgery-plans" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'superadmin', 'centraladmin']}><DoctorSurgeries defaultTab="plans" /></ProtectedRoute>} />
                                <Route path="doctor/ipd-patients" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor', 'doctor assistant', 'doctorassistant', 'doctor_assistant', 'assistant', 'clinical assistant', 'hospitaladmin', 'superadmin', 'centraladmin']}><DoctorIPDPatients /></ProtectedRoute>} />
                                <Route path="doctor/ipd/patient/:admissionId" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor', 'doctor assistant', 'doctorassistant', 'doctor_assistant', 'assistant', 'clinical assistant', 'hospitaladmin', 'superadmin', 'centraladmin']}><DoctorIPDWorkspace /></ProtectedRoute>} />
                                <Route path="doctor/abdm-hiu" element={<M3HiuRouteGuard><AbdmHiuPage /></M3HiuRouteGuard>} />
                                <Route path="abdm/hiu" element={<M3HiuRouteGuard><AbdmHiuPage /></M3HiuRouteGuard>} />

                                {/* ── Dedicated Single Doctor Free OPD Routes (Strictly 5 Modules) ── */}
                                <Route path="opd/patients" element={<Navigate to="/opd/appointments" replace />} />
                                <Route path="opd/tray" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin']}><DoctorPatientTray /></ProtectedRoute>} />
                                <Route path="opd/appointments" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin']}><AppointmentManagement /></ProtectedRoute>} />
                                <Route path="opd/money-tracker" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin']}><MoneyTracker /></ProtectedRoute>} />
                                <Route path="opd/revisits" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin']}><RevisitSchedule /></ProtectedRoute>} />

                                <Route path="admin" element={<ProtectedRoute requiredPermissions={['admin_view_stats', 'admin_manage_roles']}><AdminMainDashboard /></ProtectedRoute>} />
                                <Route path="admin/users" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><Admin /></ProtectedRoute>} />
                                <Route path="admin/doctors" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminDoctors /></ProtectedRoute>} />
                                <Route path="admin/labs" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminLabs /></ProtectedRoute>} />
                                <Route path="admin/lab-tests" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminLabTests /></ProtectedRoute>} />
                                <Route path="admin/pharmacy" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminPharmacy /></ProtectedRoute>} />
                                <Route path="admin/reception" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminReception /></ProtectedRoute>} />
                                <Route path="admin/services" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminServices /></ProtectedRoute>} />
                                <Route path="admin/roles" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminRoles /></ProtectedRoute>} />
                                <Route path="admin/medicines" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminMedicines /></ProtectedRoute>} />
                                <Route path="admin/question-library" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminQuestionLibrary /></ProtectedRoute>} />
                                <Route path="admin/test-packages" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><AdminTestPackages /></ProtectedRoute>} />
                                <Route path="admin/consent" element={<ProtectedRoute requiredPermissions={['admin_manage_roles']}><ConsentManagement /></ProtectedRoute>} />
                                
                                {/* Dashboard routes — clinic vs full hospital */}
                                <Route path="hospitaladmin" element={
                                    <ProtectedRoute allowedRoles={['hospitaladmin', 'hospital admin', 'admin', 'centraladmin', 'superadmin', 'doctor', 'clinic doctor', 'reception', 'receptionist']}>
                                          {(() => {
                                              const u = safeReadStorageJson('user', {});
                                              const useClinicHub = u.clinicType === 'clinic' || u.subscriptionPlan === 'starter';
                                              if (useClinicHub) return <ClinicDashboard />;
                                              const r = String(u.roleName || u._roleData?.name || u.role || '').toLowerCase().trim();
                                              const perms = u.permissions || u._roleData?.permissions || [];
                                              const isAdmin = ['hospitaladmin', 'hospital admin', 'centraladmin', 'superadmin'].includes(r) ||
                                                  (r === 'admin' && (perms.includes('admin_manage_roles') || perms.includes('admin_view_stats'))) ||
                                                  perms.includes('*');
                                              if (!isAdmin) {
                                                  if (r.includes('doctor') && !r.includes('assistant')) return <Navigate to="/doctor/dashboard" replace />;
                                                  if (r.includes('reception')) return <Navigate to="/reception/dashboard" replace />;
                                                  return <Navigate to="/my-dashboard" replace />;
                                              }
                                              return <HospitalAdminDashboard />;
                                          })()}
                                    </ProtectedRoute>
                                } />
                                <Route path="hospitaladmin/question-library" element={<ProtectedRoute allowedRoles={['hospitaladmin']}><HospitalAdminQuestionLibrary /></ProtectedRoute>} />
                                <Route path="hospitaladmin/vials" element={<ProtectedRoute allowedRoles={['hospitaladmin']}><VialManagement /></ProtectedRoute>} />
                                <Route path="hospitaladmin/refunds" element={<ProtectedRoute allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><HospitalAdminRefunds /></ProtectedRoute>} />
                                <Route path="hospitaladmin/packages" element={<ProtectedRoute allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><PackageManagement /></ProtectedRoute>} />
                                <Route path="hospitaladmin/data-migration" element={<ProtectedRoute allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><DataMigration /></ProtectedRoute>} />
                                <Route path="hospital-admin/data-migration" element={<Navigate to="/hospitaladmin/data-migration" replace />} />
                                <Route path="hospitaladmin/local-sync" element={<ProtectedRoute allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><LocalSync /></ProtectedRoute>} />
                                <Route path="hospital-admin/local-sync" element={<Navigate to="/hospitaladmin/local-sync" replace />} />
                                <Route path="hospitaladmin/settings" element={<ProtectedRoute allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><LocalSync /></ProtectedRoute>} />

                                {/* Laboratory Management System (LMS) - Phase 2 Workstations & Locations */}
                                <Route path="lab" element={<LabProtectedRoute><LabRouter /></LabProtectedRoute>} />
                                <Route path="lab/dashboard" element={<LabProtectedRoute allowedRoles={['lab admin', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['settings:view', 'lab_view']}><LabAdminDashboard /></LabProtectedRoute>} />
                                <Route path="lab/manager" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['orders:view', 'lab_view']}><LabManagerDashboard /></LabProtectedRoute>} />
                                <Route path="lab/reception" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab receptionist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['orders:create', 'lab_view']}><LabReceptionDashboard /></LabProtectedRoute>} />
                                <Route path="lab/collection" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'phlebotomist / sample collector', 'phlebotomist', 'sample collector', 'sample collection', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['samples:collect', 'samples:view', 'lab_view']}><LabCollectionDashboard mode="overview" /></LabProtectedRoute>} />
                                <Route path="lab/collection/samples" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'phlebotomist / sample collector', 'phlebotomist', 'sample collector', 'sample collection', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['samples:collect', 'samples:view', 'lab_view']}><LabCollectionDashboard mode="workstation" /></LabProtectedRoute>} />
                                <Route path="lab/samples" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'phlebotomist / sample collector', 'phlebotomist', 'sample collector', 'sample collection', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['samples:collect', 'samples:view', 'lab_view']}><LabCollectionDashboard mode="workstation" /></LabProtectedRoute>} />
                                                                <Route path="lab/accessioning" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['samples:accession', 'lab_view']}><LabAccessioningPage /></LabProtectedRoute>} />
                                <Route path="lab/bench" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['samples:process', 'samples:receive', 'results:enter', 'results:entry', 'lab_view']}><LabBenchDashboard /></LabProtectedRoute>} />
                                <Route path="lab/samples/:sampleId" element={<LabProtectedRoute><LabSampleDetailPage /></LabProtectedRoute>} />
                                <Route path="lab/recollections" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'phlebotomist / sample collector', 'phlebotomist', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']}><LabRecollectionsPage /></LabProtectedRoute>} />
                                <Route path="lab/sample-transfers" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'phlebotomist / sample collector', 'phlebotomist', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']}><LabTransfersPage /></LabProtectedRoute>} />
                                <Route path="lab/transfers" element={<Navigate to="/lab/sample-transfers" replace />} />
                                <Route path="lab/results" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab technician', 'technician', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:view', 'lab_view']}><LabResultDashboard /></LabProtectedRoute>} />
                                <Route path="lab/results/entry" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:enter', 'lab_view']}><LabResultEntryPage /></LabProtectedRoute>} />
                                <Route path="lab/results/verification" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:verify', 'lab_view']}><LabVerificationPage /></LabProtectedRoute>} />
                                <Route path="lab/results/critical-alerts" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'lab technician', 'technician', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:view', 'lab_view']}><LabCriticalAlertsPage /></LabProtectedRoute>} />
                                <Route path="lab/results/:id" element={<LabProtectedRoute><LabResultDetailPage /></LabProtectedRoute>} />
                                <Route path="lab/results/history" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:view', 'results:verify', 'lab_view']}><LabResultDashboard /></LabProtectedRoute>} />
                                <Route path="lab/verification" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['results:verify', 'lab_view']}><LabVerificationDashboard /></LabProtectedRoute>} />
                                <Route path="lab/billing" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab accountant', 'lab receptionist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['billing:view', 'lab_view']}><LabBillingDashboard /></LabProtectedRoute>} />
                                <Route path="lab/locations" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['settings:edit', 'lab_manage']}><LabLocationsPage /></LabProtectedRoute>} />
                                <Route path="lab/catalog" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['settings:view', 'lab_view', 'lab_manage']}><LabMasterCatalogPage /></LabProtectedRoute>} />
                                <Route path="lab/patients" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab receptionist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['patients:view', 'lab_view']}><LabPatientsPage /></LabProtectedRoute>} />
                                <Route path="lab/orders" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab receptionist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['orders:view', 'lab_view']}><LabOrdersPage /></LabProtectedRoute>} />
                                <Route path="lab/orders/create" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab receptionist', 'hospitaladmin', 'centraladmin', 'superadmin']} requiredPermissions={['orders:create', 'lab_view']}><LabOrderBookingPage /></LabProtectedRoute>} />
                                <Route path="lab/orders/new" element={<Navigate to="/lab/orders/create" replace />} />
                                <Route path="lab/tests" element={<LabProtectedRoute><AssignedTests /></LabProtectedRoute>} />
                                <Route path="lab/completed" element={<LabProtectedRoute><CompletedReports /></LabProtectedRoute>} />
                                <Route path="lab/reports" element={<LabProtectedRoute><LabReportDashboard /></LabProtectedRoute>} />
                                <Route path="lab/reports/generate" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'lab technician', 'technician', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']}><LabReportGenerator /></LabProtectedRoute>} />
                                <Route path="lab/reports/review" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']}><LabReportReviewPage /></LabProtectedRoute>} />
                                <Route path="lab/reports/released" element={<LabProtectedRoute><LabReleasedReportsPage /></LabProtectedRoute>} />
                                <Route path="lab/reports/templates" element={<LabProtectedRoute allowedRoles={['lab admin', 'lab manager', 'pathologist', 'hospitaladmin', 'centraladmin', 'superadmin']}><LabReportTemplatePage /></LabProtectedRoute>} />
                                <Route path="lab/reports/delivery" element={<LabProtectedRoute><LabReportDeliveryPage /></LabProtectedRoute>} />

                                {/* Pharmacy Management Pages */}
                                <Route path="pharmacy/inventory" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PharmacyInventory /></ProtectedRoute>} />
                                <Route path="pharmacy/orders" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PharmacyOrders /></ProtectedRoute>} />
                                <Route path="pharmacy/purchase-invoices" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PurchaseInvoiceHistory /></ProtectedRoute>} />
                                <Route path="pharmacy/returns" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PharmacyReturns /></ProtectedRoute>} />
                                <Route path="pharmacy/vendor-returns" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><VendorReturns /></ProtectedRoute>} />
                                <Route path="pharmacy/collections" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PharmacyCollections /></ProtectedRoute>} />
                                <Route path="pharmacy/departments" element={<ProtectedRoute requiredPermissions={['pharmacy_view', 'pharmacy_manage']}><PharmacyDepartments /></ProtectedRoute>} />

                                {/* OT Management Multi-Page System */}
                                <Route path="ot-dashboard" element={<ProtectedRoute requiredPermissions={OT_DASHBOARD_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTDashboard /></ProtectedRoute>} />
                                <Route path="ot/dashboard" element={<ProtectedRoute requiredPermissions={OT_DASHBOARD_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTDashboard /></ProtectedRoute>} />
                                <Route path="ot/planned" element={<ProtectedRoute requiredPermissions={OT_PLANNED_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTPlannedSurgeries /></ProtectedRoute>} />
                                <Route path="ot/schedule" element={<ProtectedRoute requiredPermissions={OT_SCHEDULE_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTSchedulePage /></ProtectedRoute>} />
                                <Route path="ot/rooms" element={<ProtectedRoute requiredPermissions={OT_ROOMS_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTRoomsPage /></ProtectedRoute>} />
                                <Route path="ot/rooms/manage" element={<ProtectedRoute requiredPermissions={OT_ROOMS_MANAGE_PERMISSIONS} allowedRoles={['hospitaladmin', 'centraladmin', 'superadmin']}><OTRoomManagement /></ProtectedRoute>} />
                                <Route path="ot/pre-op" element={<ProtectedRoute requiredPermissions={OT_WORKFLOW_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTPreOpPage /></ProtectedRoute>} />
                                <Route path="ot/in-progress" element={<ProtectedRoute requiredPermissions={OT_WORKFLOW_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTInProgressPage /></ProtectedRoute>} />
                                <Route path="ot/in-ot" element={<ProtectedRoute requiredPermissions={OT_WORKFLOW_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTInProgressPage /></ProtectedRoute>} />
                                <Route path="ot/post-op" element={<ProtectedRoute requiredPermissions={OT_WORKFLOW_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTPostOpPage /></ProtectedRoute>} />
                                <Route path="ot/completed" element={<ProtectedRoute requiredPermissions={OT_WORKFLOW_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTCompletedPage /></ProtectedRoute>} />
                                <Route path="ot/surgeons" element={<ProtectedRoute requiredPermissions={OT_DASHBOARD_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTSurgeonsPage /></ProtectedRoute>} />
                                <Route path="ot/reports" element={<ProtectedRoute requiredPermissions={OT_REPORTS_ACCESS_PERMISSIONS} allowedRoles={['hospitaladmin', 'otmanager', 'otstaff', 'doctor', 'centraladmin', 'superadmin']}><OTReportsPage /></ProtectedRoute>} />

                                {/* Reception Pages */}
                                <Route path="reception/dashboard" element={<ProtectedRoute requiredPermissions={['appointment_manage']}><ReceptionDashboard /></ProtectedRoute>} />
                                <Route path="reception/patient-desk" element={<ProtectedRoute requiredPermissions={['appointment_manage']}><ReceptionDashboard initialView="list" /></ProtectedRoute>} />
                                <Route path="reception/patients" element={<ProtectedRoute requiredPermissions={['appointment_manage']}><ReceptionPatients /></ProtectedRoute>} />
                                <Route path="reception/refunds" element={<ProtectedRoute allowedRoles={['reception', 'receptionist', 'hospitaladmin', 'centraladmin', 'superadmin', 'accountant']}><ReceptionRefunds /></ProtectedRoute>} />

                                {/* Nurse & IPD Command Center Pages */}
                                <Route path="nurse/dashboard" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'hospitaladmin', 'centraladmin', 'superadmin']}><NurseDashboard /></ProtectedRoute>} />
                                <Route path="nurse/patient-documents" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'hospitaladmin', 'centraladmin', 'superadmin']}><NursePatientDocuments /></ProtectedRoute>} />
                                <Route path="nurse/opd-queue" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'hospitaladmin', 'centraladmin', 'superadmin']}><NurseOPDQueue /></ProtectedRoute>} />
                                <Route path="nurse/appointments" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'hospitaladmin', 'centraladmin', 'superadmin']}><NurseAppointments /></ProtectedRoute>} />
                                <Route path="nurse/patient/:admissionId" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'centraladmin', 'superadmin']}><NursePatientWorkspace /></ProtectedRoute>} />
                                <Route path="nurse/ipd/patient/:admissionId" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'centraladmin', 'superadmin']}><NursePatientWorkspace /></ProtectedRoute>} />
                                <Route path="ipd/command-center" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'doctor', 'hospitaladmin', 'centraladmin', 'superadmin']}><IPDCommandCenter /></ProtectedRoute>} />
                                <Route path="nurse/command-center" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'doctor', 'hospitaladmin', 'centraladmin', 'superadmin']}><IPDCommandCenter /></ProtectedRoute>} />

                                {/* Real-Time Monitoring — Doctor + Nurse */}
                                <Route path="doctor/real-time-monitoring" element={<ProtectedRoute allowedRoles={['doctor', 'clinic doctor', 'clinicdoctor', 'hospitaladmin', 'centraladmin', 'superadmin']}><RealTimeMonitoring /></ProtectedRoute>} />
                                <Route path="nurse/real-time-monitoring" element={<ProtectedRoute allowedRoles={['nurse', 'staffnurse', 'headnurse', 'hospitaladmin', 'centraladmin', 'superadmin']}><RealTimeMonitoring /></ProtectedRoute>} />

                                {/* Doctor Assistant / Clinical Assistant Pages */}
                                <Route path="assistant/dashboard" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantDashboard /></ProtectedRoute>} />
                                <Route path="assistant/immunization" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantImmunization /></ProtectedRoute>} />
                                <Route path="assistant/queue" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantQueue /></ProtectedRoute>} />
                                <Route path="assistant/question-library" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantQuestionLibrary /></ProtectedRoute>} />
                                <Route path="assistant/preparation/:appointmentId" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantPreparation /></ProtectedRoute>} />
                                <Route path="assistant/preparation" element={<ProtectedRoute allowedRoles={['doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant', 'hospitaladmin', 'centraladmin', 'superadmin']}><DoctorAssistantPreparation /></ProtectedRoute>} />

                                {/* Accountant / Finance Pages */}
                                <Route path="accountant/dashboard" element={<ProtectedRoute requiredPermissions={['finance_view']} allowedRoles={['accountant', 'centraladmin', 'superadmin', 'hospitaladmin']}><AccountantDashboard /></ProtectedRoute>} />
                                <Route path="accountant/financial-records" element={<ProtectedRoute requiredPermissions={['finance_view']} allowedRoles={['accountant', 'centraladmin', 'superadmin', 'hospitaladmin']}><AccountantFinancialRecords /></ProtectedRoute>} />
                                <Route path="accountant/refunds" element={<ProtectedRoute requiredPermissions={['finance_view']} allowedRoles={['accountant', 'centraladmin', 'superadmin', 'hospitaladmin']}><AccountantRefunds /></ProtectedRoute>} />
                                <Route path="accountant/history" element={<ProtectedRoute requiredPermissions={['finance_view']} allowedRoles={['accountant', 'centraladmin', 'superadmin', 'hospitaladmin']}><AccountantHistory /></ProtectedRoute>} />

                                {/* Patient Billing Profile — receptionist + accountant + admin */}
                                <Route path="billing/patient" element={<ProtectedRoute requiredPermissions={['billing_view', 'billing_manage', 'appointment_manage']} allowedRoles={['accountant', 'cashier', 'reception', 'receptionist', 'centraladmin', 'superadmin', 'hospitaladmin']}><PatientBillingProfile /></ProtectedRoute>} />
                                {/* Cashier / Billing */}
                                <Route path="cashier/billing" element={<ProtectedRoute requiredPermissions={['billing_view', 'billing_manage', 'appointment_manage']} allowedRoles={['billing', 'cashier', 'reception', 'receptionist', 'centraladmin', 'superadmin', 'hospitaladmin']}><CashierDashboard /></ProtectedRoute>} />

                                {/* Patient Portal Pages */}
                                <Route path="patient/dashboard" element={<ProtectedRoute allowedRoles={['patient', 'hospitaladmin', 'superadmin', 'centraladmin']}><PatientDashboard /></ProtectedRoute>} />
                                <Route path="patient/book-appointment" element={<ProtectedRoute allowedRoles={['patient', 'hospitaladmin', 'superadmin', 'centraladmin']}><ReceptionDashboard isPatientPortal={true} /></ProtectedRoute>} />

                                {/* Supreme Admin remains outside of hospital slugs */}
                                <Route path="/supremeadmin" element={<ProtectedRoute allowedRoles={['centraladmin', 'superadmin']}><CentralAdminDashboard /></ProtectedRoute>} />
                                <Route path="/supremeadmin/revenue" element={<ProtectedRoute allowedRoles={['centraladmin', 'superadmin']}><SystemRevenueDashboard /></ProtectedRoute>} />
                                <Route path="/free-opd-signup" element={<Navigate to="/my-dashboard" replace />} />
                                <Route path="/signup" element={<Navigate to="/my-dashboard" replace />} />

                                <Route path="*" element={<Navigate to="/my-dashboard" />} />
                            </Routes>
                          </SubdomainRoleGuard>
                        </DashboardLayout>
                    ) : (
                        <Routes>
                            {/* ════════════════════════════════════════════════════════════════
                                UNAUTHENTICATED ROUTES — hostname-aware login routing
                                ═══════════════════════════════════════════════════════════════ */}

                            {/* Root route — redirect based on portal type */}
                            <Route path="/" element={<UnauthenticatedRoot portalType={portalType} />} />

                            {/* Staff Login — only on hospital portals (or dev) */}
                            <Route path="/login" element={<UnauthenticatedLogin portalType={portalType} />} />
                            
                            {/* Supreme Admin Isolated Login Route — only on admin portal (or dev) */}
                            <Route path="/supremeadmin" element={
                                isAdminPortal(portalType) || isHospitalPortal(portalType)
                                    ? <CentralAdminLogin />
                                    : <InvalidPortalPage />
                            } />
                            <Route path="/supremeadmin/login" element={
                                isAdminPortal(portalType) || isHospitalPortal(portalType)
                                    ? <CentralAdminLogin />
                                    : <InvalidPortalPage />
                            } />
                            
                            {/* Legacy/Signups routing */}
                            <Route path="/free-opd-signup" element={<FreeOpdSignupRoute />} />
                            <Route path="/signup" element={<Signup />} />
                            <Route path="/supremeadmin/signup" element={<CentralAdminSignup />} />
                            <Route path="/admin/signup" element={<AdminSignup />} />
                            
                            {/* Patient Portal UI — valid on hospital portals */}
                            <Route path="/patient" element={
                                isHospitalPortal(portalType) || isAdminPortal(portalType)
                                    ? <PatientPortalLogin />
                                    : <InvalidPortalPage />
                            } />
                            <Route path="/patient/signup" element={<PatientSignup />} />
                            <Route path="/patient/forgot-password" element={<PatientForgotPassword />} />
                            <Route path="/patient/reset-password" element={<PatientResetPassword />} />
                            <Route path="/patient/dashboard" element={<PatientProtectedRoute><PatientDashboard /></PatientProtectedRoute>} />
                            <Route path="/patient/book-appointment" element={<PatientProtectedRoute><ReceptionDashboard isPatientPortal={true} /></PatientProtectedRoute>} />
                            
                            {/* Wildcard: hostname-aware fallback */}
                            <Route path="*" element={<UnauthenticatedRoot portalType={portalType} />} />
                        </Routes>
                    )}
                </Suspense>
            </RouteErrorBoundary>
        </>
    );
};

export default MainRoutes;
