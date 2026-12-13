/**
 * test_abdm_m3_phase_g.mjs — Comprehensive Offline Frontend Verification Suite for ABDM HIE-CM v3 Phase M3-G.
 *
 * Tests real client ES modules and JSX components compiled in-memory with `esbuild` from `client/node_modules`
 * and rendered with `react-dom/server`:
 *   [M3G-01] Role & permission matrix parity (`abdmAccess.js`) across practitioners, admins, patients, denied roles & demo users
 *   [M3G-02] Authorized vs Unauthorized route rendering (`M3HiuRouteGuard.jsx`) on direct URL access
 *   [M3G-03] Payload sanitization & secret/checksum/token stripping (`m3FhirViewer.js`)
 *   [M3G-04] Redacted record, revoked consent, expired consent, and expired `dataEraseAt` summary suppression
 *   [M3G-05] Clinical FHIR R4 Bundle parsing: Composition sections, Discharge Summary, DiagnosticReport, Prescriptions, Procedures
 *   [M3G-06] Composition-less collection/searchset consent mapping allow-list & unsupported resource callouts + XSS safety
 *   [M3G-07] Completion / receipt retry state machine (`canTriggerCompletionOrRetry`) & UUID `correlationId` validation
 *   [M3G-08] `VIEW` vs `DOWNLOAD` enforcement & `DECRYPT_FHIR` restriction for governance admins (`canDownloadRecord`)
 *   [M3G-09] Overview 7-metric computation (`computeHiuOverviewMetrics`) & `<AbdmHiuOverviewPanel>` SSR verification
 *   [M3G-10] `<AbdmHiuFhirViewer>` SSR verification across loading, error, restricted admin, redacted consent, clinical FHIR & unsupported states
 *   [M3G-11] `abdmM3API` contract verification (`completeHealthInfoTransfer`, `listRecords`, `getRecordDetail`, `purgeExpiredRecords`)
 *   [M3G-12] Mobile responsiveness CSS rules, zero fake grant/deny/revoke endpoints, & HMS routing/portal preservation
 *
 * Strictly offline: 0 network calls, 0 live ABDM Sandbox/Gateway requests, 0 DB mutations.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const CLIENT_SRC = path.join(ROOT, 'client', 'src');
const require = createRequire(path.join(ROOT, 'client', 'package.json'));

const esbuild = require('esbuild');
const React = require('react');
const ReactDOMServer = require('react-dom/server');

const results = [];
async function runTest(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
        console.error(`  FAIL [${id}] ${name}\n       ${err.stack || err.message}`);
    }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-m3g-test-'));

async function loadClientModule(entryRelPath, { stubRouterAndStore = false, extraExternalMocks = {} } = {}) {
    const absEntry = path.join(CLIENT_SRC, entryRelPath);
    const outFile = path.join(tmpDir, `${entryRelPath.replace(/[\\/]/g, '_').replace(/\.jsx?$/, '')}.mjs`);

    const mockPlugin = {
        name: 'm3g-test-mocks',
        setup(build) {
            build.onResolve({ filter: /\.css$/ }, (args) => ({
                path: args.path,
                namespace: 'empty-css',
            }));
            build.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({
                contents: '',
                loader: 'js',
            }));

            build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'cjs-react' }));
            build.onLoad({ filter: /^react$/, namespace: 'cjs-react' }, () => ({
                contents: `
                    import { createRequire } from 'node:module';
                    const req = createRequire(${JSON.stringify(path.join(ROOT, 'client', 'package.json'))});
                    const R = req('react');
                    export default R;
                    export const { useState, useEffect, useCallback, useMemo, useRef, Fragment, createElement } = R;
                `,
                loader: 'js',
            }));

            build.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'react-jsx', namespace: 'cjs-react-jsx' }));
            build.onLoad({ filter: /.*/, namespace: 'cjs-react-jsx' }, () => ({
                contents: `
                    import { createRequire } from 'node:module';
                    const req = createRequire(${JSON.stringify(path.join(ROOT, 'client', 'package.json'))});
                    const J = req('react/jsx-runtime');
                    export default J;
                    export const { Fragment, jsx, jsxs } = J;
                    export const jsxDEV = J.jsx;
                `,
                loader: 'js',
            }));

            build.onResolve({ filter: /^react-icons\/fi$/ }, () => ({ path: 'fi', namespace: 'mock-fi' }));
            build.onLoad({ filter: /^fi$/, namespace: 'mock-fi' }, () => ({
                contents: `
                    import React from 'react';
                    export default {};
                    const handler = {
                        get(_target, prop) {
                            return (props) => React.createElement('span', { 'data-icon': String(prop), ...(props || {}) });
                        }
                    };
                    const proxy = new Proxy({}, handler);
                    export const {
                        FiShield, FiFileText, FiActivity, FiPlus, FiRefreshCw, FiCheckCircle,
                        FiAlertTriangle, FiClock, FiLock, FiDownload, FiList, FiSend,
                        FiFolder, FiEye, FiSearch, FiTrash2, FiGrid, FiX, FiUser,
                        FiCalendar, FiPackage, FiArrowRight, FiArrowLeft, FiXCircle,
                        FiDatabase, FiUsers, FiServer, FiSettings, FiUserCheck, FiFilePlus,
                        FiPrinter, FiMaximize2, FiChevronDown, FiChevronRight
                    } = proxy;
                `,
                loader: 'js',
            }));

            if (stubRouterAndStore) {
                build.onResolve({ filter: /^react-router-dom$/ }, () => ({ path: 'rrd', namespace: 'mock-rrd' }));
                build.onLoad({ filter: /^rrd$/, namespace: 'mock-rrd' }, () => ({
                    contents: `
                        import React from 'react';
                        export function Navigate({ to }) {
                            return React.createElement('div', { 'data-testid': 'router-navigate', 'data-to': to });
                        }
                        export function useNavigate() {
                            return () => {};
                        }
                        export function useSearchParams() {
                            return [new URLSearchParams(), () => {}];
                        }
                    `,
                    loader: 'js',
                }));

                build.onResolve({ filter: /store\/hooks$/ }, () => ({ path: 'store-hooks', namespace: 'mock-store' }));
                build.onLoad({ filter: /^store-hooks$/, namespace: 'mock-store' }, () => ({
                    contents: `
                        export function useAuth() {
                            return globalThis.__M3G_MOCK_AUTH__ || { user: null, token: null, isAuthenticated: false };
                        }
                    `,
                    loader: 'js',
                }));
            }

            for (const [pattern, impl] of Object.entries(extraExternalMocks)) {
                build.onResolve({ filter: new RegExp(pattern) }, (args) => ({
                    path: args.path,
                    namespace: `custom-mock-${pattern}`,
                }));
                build.onLoad({ filter: /.*/, namespace: `custom-mock-${pattern}` }, () => ({
                    contents: impl,
                    loader: 'js',
                }));
            }
        },
    };

    await esbuild.build({
        entryPoints: [absEntry],
        bundle: true,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        outfile: outFile,
        plugins: [mockPlugin],
        logLevel: 'silent',
    });

    return import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
}

async function main() {
    console.log('\n=====================================================================');
    console.log(' ABDM M3 Phase M3-G — Frontend HIU Dashboard & Viewer Test Suite');
    console.log('=====================================================================\n');

    try {
        const abdmAccess = await loadClientModule('utils/abdmAccess.js');
        const viewerHelpers = await loadClientModule('utils/m3FhirViewer.js');
        const RouteGuardMod = await loadClientModule('components/abdm/m3/M3HiuRouteGuard.jsx', { stubRouterAndStore: true });
        const OverviewMod = await loadClientModule('components/abdm/m3/AbdmHiuOverviewPanel.jsx');
        const FhirViewerMod = await loadClientModule('components/abdm/m3/AbdmHiuFhirViewer.jsx');
        const abdmApiMockMap = {
            'utils/abdmApi$': `
                export const abdmM3API = {
                    getReadiness: async () => ({ data: {} }),
                    getOverview: async () => ({ data: { kpis: {}, consentStatusCounts: {}, trends: { timeline: [] }, recentActivity: [] } }),
                    searchPatients: async () => ({ data: { items: [], pagination: { total: 0, page: 1, limit: 12, hasMore: false } } }),
                    listConsents: async () => ({ data: { requests: [], artefacts: [] } }),
                    listHealthInfoRequests: async () => ({ data: { requests: [] } }),
                    listRecords: async () => ({ data: { records: [] } }),
                    listAuditEvents: async () => ({ data: { events: [] } }),
                };
                export const abdmPhase3API = {
                    getFacilityBridgeStatus: async () => ({ success: true, data: { env: 'sandbox', hipId: 'IN-HIP-1' } }),
                };
            `,
        };
        const PatientSearchMod = await loadClientModule('components/abdm/m3/AbdmHiuPatientSearchPanel.jsx', { extraExternalMocks: abdmApiMockMap });
        const ConsentsMod = await loadClientModule('components/abdm/m3/AbdmHiuConsentsPanel.jsx');
        const WorkflowMod = await loadClientModule('components/abdm/m3/AbdmHiuRequestWorkflowPanel.jsx');
        const RecordsMod = await loadClientModule('components/abdm/m3/AbdmHiuRecordsPanel.jsx');
        const ViewerWorkspaceMod = await loadClientModule('components/abdm/m3/AbdmHiuViewerWorkspace.jsx');
        const MonitoringMod = await loadClientModule('components/abdm/m3/AbdmHiuMonitoringPanel.jsx');
        const AuditMod = await loadClientModule('components/abdm/m3/AbdmHiuAuditPanel.jsx');
        const ConfigMod = await loadClientModule('components/abdm/m3/AbdmHiuConfigPanel.jsx', { extraExternalMocks: abdmApiMockMap });
        const AbdmApiMod = await loadClientModule('utils/abdmApi.js', {
            extraExternalMocks: {
                '^\\.\\/api$': `
                    const calls = [];
                    const client = {
                        async get(url, opts) { calls.push({ scope: 'staff', method: 'GET', url, opts }); return { data: { success: true, data: { scope: 'staff', url, opts } } }; },
                        async post(url, body, opts) { calls.push({ scope: 'staff', method: 'POST', url, body, opts }); return { data: { success: true, data: { scope: 'staff', url, body, opts } } }; },
                    };
                    export const patientApiClient = {
                        async get(url, opts) { calls.push({ scope: 'patient', method: 'GET', url, opts }); return { data: { success: true, data: { scope: 'patient', url, opts } } }; },
                        async post(url, body, opts) { calls.push({ scope: 'patient', method: 'POST', url, body, opts }); return { data: { success: true, data: { scope: 'patient', url, body, opts } } }; },
                    };
                    export const abdmAPI = {};
                    export const __getCalls = () => calls;
                    export default client;
                `,
            },
        });
        const DashboardMod = await loadClientModule('components/abdm/m3/AbdmHiuDashboard.jsx', {
            extraExternalMocks: {
                '^react-hot-toast$': `
                    const fn = () => {};
                    fn.success = () => {};
                    fn.error = () => {};
                    export default fn;
                `,
                'utils/confirmToast$': `
                    export async function confirmToast() { return true; }
                `,
                'utils/abdmApi$': `
                    export const abdmM3API = {
                        getReadiness: async () => ({ data: {} }),
                        getOverview: async () => ({ data: { kpis: {}, consentStatusCounts: {}, trends: { timeline: [] }, recentActivity: [] } }),
                        searchPatients: async () => ({ data: { items: [], pagination: { total: 0, page: 1, limit: 12, hasMore: false } } }),
                        listConsents: async () => ({ data: { requests: [], artefacts: [] } }),
                        listHealthInfoRequests: async () => ({ data: { requests: [] } }),
                        listRecords: async () => ({ data: { records: [] } }),
                        listAuditEvents: async () => ({ data: { events: [] } }),
                    };
                    export const abdmPhase3API = {
                        getFacilityBridgeStatus: async () => ({ success: true, data: {} }),
                    };
                `,
            },
        });

        await runTest('M3G-01', 'RBAC parity across practitioners, hospitaladmin, clinicadmin, patients, denied roles & demo accounts', async () => {
            const hospId = '65f1a2b3c4d5e6f7a8b9c0d1';
            const doctor = { _id: 'd1', role: 'doctor', hospitalId: hospId };
            const resident = { _id: 'r1', role: 'resident doctor', hospitalId: hospId };
            const nurse = { _id: 'n1', role: 'staff nurse', hospitalId: hospId };
            const hospAdminWithWildcard = { _id: 'ha1', role: 'hospitaladmin', hospitalId: hospId, permissions: ['*'] };
            const clinicAdmin = { _id: 'ca1', role: 'clinicadmin', hospitalId: hospId, _roleData: { name: 'clinicadmin', hospitalId: hospId, permissions: ['admin_manage_roles'] } };
            const patientSelf = { _id: 'p1', role: 'patient', hospitalId: hospId, linkedPatientProfileId: 'pat1' };
            const superAdminNoTarget = { _id: 'sa1', role: 'superadmin' };
            const superAdminWithTarget = { _id: 'sa1', role: 'superadmin' };
            const impersonator = { _id: 'sa2', role: 'superadmin', hospitalId: hospId };
            const demoDoctor = { _id: 'dd1', role: 'doctor', hospitalId: hospId, isPacificDemo: true };
            const demoFlag = { _id: 'df1', role: 'hospitaladmin', hospitalId: hospId, isDemoAccount: true };
            const receptionist = { _id: 'rec1', role: 'receptionist', hospitalId: hospId };
            const pharmacist = { _id: 'ph1', role: 'pharmacist', hospitalId: hospId };
            const accountant = { _id: 'ac1', role: 'accountant', hospitalId: hospId };
            const labTech = { _id: 'lb1', role: 'lab technician', hospitalId: hospId };
            const docAssistant = { _id: 'da1', role: 'doctor_assistant', hospitalId: hospId, permissions: ['visit_diagnose'] };
            const customViewOnly = { _id: 'cv1', role: 'custom_reader', hospitalId: hospId, _roleData: { name: 'custom_reader', hospitalId: hospId, permissions: ['abdm_hiu_view'] } };
            const customManage = { _id: 'cm1', role: 'custom_mgr', hospitalId: hospId, _roleData: { name: 'custom_mgr', hospitalId: hospId, permissions: ['abdm_manage'] } };

            assert.strictEqual(abdmAccess.canAccessM3HiuSummary(doctor), true);
            assert.strictEqual(abdmAccess.canInitiateM3Hiu(doctor), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(doctor), true);
            assert.strictEqual(abdmAccess.canInspectM3Readiness(doctor), false);
            assert.strictEqual(abdmAccess.canAdminPurgeM3(doctor), false);

            assert.strictEqual(abdmAccess.canDecryptM3Fhir(resident), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(nurse), true);
            assert.strictEqual(abdmAccess.canAccessM3HiuStaffRoute(nurse), true);

            // Hospital/Clinic governance admins MUST NOT decrypt FHIR payloads (even with '*' login permissions)
            assert.strictEqual(abdmAccess.canAccessM3HiuSummary(hospAdminWithWildcard), true);
            assert.strictEqual(abdmAccess.canInitiateM3Hiu(hospAdminWithWildcard), true);
            assert.strictEqual(abdmAccess.canInspectM3Readiness(hospAdminWithWildcard), true);
            assert.strictEqual(abdmAccess.canAdminPurgeM3(hospAdminWithWildcard), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(hospAdminWithWildcard), false);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(clinicAdmin), false);

            // Patient can view own summaries & decrypt own FHIR, but CANNOT initiate provider actions or open staff route
            assert.strictEqual(abdmAccess.canAccessM3HiuSummary(patientSelf), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(patientSelf), true);
            assert.strictEqual(abdmAccess.canInitiateM3Hiu(patientSelf), false);
            assert.strictEqual(abdmAccess.canAdminPurgeM3(patientSelf), false);
            assert.strictEqual(abdmAccess.canAccessM3HiuStaffRoute(patientSelf), false);

            // Platform admin requires explicit target hospital for decrypt; tenant superadmin blocked completely
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(superAdminNoTarget, { requireTargetHospital: true, targetHospitalId: '' }), false);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(superAdminWithTarget, { requireTargetHospital: true, targetHospitalId: hospId }), true);
            assert.strictEqual(abdmAccess.canAccessM3HiuSummary(impersonator), false);

            // Custom permissions parity (`abdm_manage` cannot DECRYPT_FHIR; `abdm_hiu_view` can VIEW_SUMMARY & DECRYPT_FHIR, not INITIATE)
            assert.strictEqual(abdmAccess.canAccessM3HiuSummary(customViewOnly), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(customViewOnly), true);
            assert.strictEqual(abdmAccess.canInitiateM3Hiu(customViewOnly), false);
            assert.strictEqual(abdmAccess.canInitiateM3Hiu(customManage), true);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir(customManage), false);

            // Excluded/demo accounts denied everywhere
            for (const deniedUser of [null, demoDoctor, demoFlag, receptionist, pharmacist, accountant, labTech, docAssistant]) {
                assert.strictEqual(abdmAccess.canAccessM3HiuSummary(deniedUser), false);
                assert.strictEqual(abdmAccess.canDecryptM3Fhir(deniedUser), false);
                assert.strictEqual(abdmAccess.canAccessM3HiuStaffRoute(deniedUser), false);
            }
        });

        await runTest('M3G-02', 'Route guard handles unauthenticated redirect, unauthorized 403 UI & authorized clinical routing', async () => {
            const M3HiuRouteGuard = RouteGuardMod.default;
            const ChildStub = () => React.createElement('div', { 'data-testid': 'hiu-protected-child' }, 'HIU Workspace');

            // Unauthenticated -> redirect /login
            globalThis.__M3G_MOCK_AUTH__ = { user: null, token: null, isAuthenticated: false };
            const unauthHtml = ReactDOMServer.renderToStaticMarkup(
                React.createElement(M3HiuRouteGuard, null, React.createElement(ChildStub))
            );
            assert.ok(unauthHtml.includes('data-to="/login"'), 'Unauthenticated direct URL must redirect to /login');
            assert.ok(!unauthHtml.includes('hiu-protected-child'));

            // Direct URL access by unauthorized roles -> renders explicit 403 Unauthorized UI, NOT blank screen and NOT protected child
            const hospId = '65f1a2b3c4d5e6f7a8b9c0d1';
            for (const unauthRole of [
                { role: 'receptionist', hospitalId: hospId },
                { role: 'pharmacist', hospitalId: hospId },
                { role: 'lab technician', hospitalId: hospId },
                { role: 'doctor_assistant', hospitalId: hospId },
                { role: 'patient', hospitalId: hospId },
                { role: 'doctor', hospitalId: hospId, isPacificDemo: true },
            ]) {
                globalThis.__M3G_MOCK_AUTH__ = { user: unauthRole, token: 'tok', isAuthenticated: true };
                const blockedHtml = ReactDOMServer.renderToStaticMarkup(
                    React.createElement(M3HiuRouteGuard, null, React.createElement(ChildStub))
                );
                assert.ok(blockedHtml.includes('data-testid="abdm-hiu-unauthorized"'), `Role ${unauthRole.role} must see explicit Unauthorized panel`);
                assert.ok(blockedHtml.includes('403 — Unauthorized ABDM HIU Access'));
                assert.ok(!blockedHtml.includes('hiu-protected-child'), `Role ${unauthRole.role} must never mount protected HIU child`);
            }

            // Authorized roles -> mounts child
            for (const okRole of [
                { role: 'doctor', hospitalId: hospId },
                { role: 'nurse', hospitalId: hospId },
                { role: 'hospitaladmin', hospitalId: hospId },
            ]) {
                globalThis.__M3G_MOCK_AUTH__ = { user: okRole, token: 'tok', isAuthenticated: true };
                const okHtml = ReactDOMServer.renderToStaticMarkup(
                    React.createElement(M3HiuRouteGuard, null, React.createElement(ChildStub))
                );
                assert.ok(okHtml.includes('data-testid="hiu-protected-child"'));
            }
        });

        await runTest('M3G-03', 'Sanitizers strip backend secrets/checksums/tokens and mask ABHA addresses in UI state', async () => {
            const rawRecord = {
                _id: 'rec-1',
                hiType: 'OPConsultation',
                careContextReference: 'OPD-1',
                dataEraseAt: new Date(Date.now() + 86400000).toISOString(),
                accessible: true,
                checksumMd5: 'deadbeef0123456789abcdef01234567',
                hasEncryptedBundle: true,
                encryptedFhirBundle: 'v2:iv:tag:cipher',
                summary: { title: 'Follow-up Note', authorName: 'Dr. Roy', resourceCount: 3 },
            };
            const cleanRec = viewerHelpers.sanitizeRecordSummaryForUi(rawRecord);
            assert.strictEqual(cleanRec.checksumMd5, undefined);
            assert.strictEqual(cleanRec.hasEncryptedBundle, undefined);
            assert.strictEqual(cleanRec.encryptedFhirBundle, undefined);
            assert.strictEqual(cleanRec.summary.title, 'Follow-up Note');

            const cleanArtefact = viewerHelpers.sanitizeArtefactForUi({
                consentId: 'c-1',
                patientAbhaAddress: 'rahul.sharma@sbx',
                rawArtefactEncrypted: 'v2:abc',
                hasEncryptedRawArtefact: true,
                artefactSignature: 'sig-xyz',
            });
            assert.strictEqual(cleanArtefact.rawArtefactEncrypted, undefined);
            assert.strictEqual(cleanArtefact.artefactSignature, undefined);
            assert.strictEqual(cleanArtefact.hasEncryptedRawArtefact, undefined);
            assert.strictEqual(cleanArtefact.patientAbhaAddress, 'r***a@sbx');

            const cleanHi = viewerHelpers.sanitizeHiRequestForUi({
                transactionId: 'txn-1',
                completionLockId: 'secret-lock-uuid',
                ephemeralPrivateKeyEncrypted: 'priv',
                encryptedPayloadVault: 'vault',
            });
            assert.strictEqual(cleanHi.completionLockId, undefined);
            assert.strictEqual(cleanHi.ephemeralPrivateKeyEncrypted, undefined);
            assert.strictEqual(cleanHi.encryptedPayloadVault, undefined);
        });

        await runTest('M3G-04', 'Redacted, revoked, expired-consent & retention-expired records strip summaries cleanly', async () => {
            const futureErase = new Date(Date.now() + 86400000).toISOString();
            const pastErase = new Date(Date.now() - 1000).toISOString();
            const artMap = new Map([
                ['c-revoked', { consentId: 'c-revoked', status: 'REVOKED', revokedAt: new Date().toISOString(), permission: { dataEraseAt: futureErase } }],
                ['c-expired', { consentId: 'c-expired', status: 'EXPIRED', permission: { dataEraseAt: futureErase } }],
            ]);

            const baseSummary = { title: 'Sensitive Cardiology Summary', authorName: 'Dr. Sensitive' };

            const revokedRec = viewerHelpers.sanitizeRecordSummaryForUi({
                _id: 'r1',
                consentId: 'c-revoked',
                dataEraseAt: futureErase,
                accessible: true,
                summary: baseSummary,
                fhirBundleId: 'b-1',
            }, { artefactByConsentId: artMap });
            assert.strictEqual(revokedRec.accessible, false);
            assert.strictEqual(revokedRec.consentValid, false);
            assert.strictEqual(revokedRec.redacted, true);
            assert.strictEqual(revokedRec.summary, undefined);
            assert.strictEqual(revokedRec.fhirBundleId, undefined);

            const expConsentRec = viewerHelpers.sanitizeRecordSummaryForUi({
                _id: 'r2',
                consentId: 'c-expired',
                dataEraseAt: futureErase,
                accessible: true,
                summary: baseSummary,
            }, { artefactByConsentId: artMap });
            assert.strictEqual(expConsentRec.accessible, false);
            assert.strictEqual(expConsentRec.summary, undefined);

            const retentionExpiredRec = viewerHelpers.sanitizeRecordSummaryForUi({
                _id: 'r3',
                consentId: 'c-active',
                dataEraseAt: pastErase,
                accessible: true,
                summary: baseSummary,
            });
            assert.strictEqual(retentionExpiredRec.accessible, false);
            assert.strictEqual(retentionExpiredRec.expired, true);
            assert.strictEqual(retentionExpiredRec.summary, undefined);

            const purgedRec = viewerHelpers.sanitizeRecordSummaryForUi({
                _id: 'r4',
                consentId: 'c-active',
                dataEraseAt: futureErase,
                purgedAt: new Date().toISOString(),
                summary: baseSummary,
            });
            assert.strictEqual(purgedRec.accessible, false);
            assert.strictEqual(purgedRec.summary, undefined);
        });

        await runTest('M3G-05', 'FHIR R4 parser supports Composition documents, Discharge Summary, DiagnosticReport, Medications & Procedures without fabricating fields', async () => {
            const bundle = {
                resourceType: 'Bundle',
                id: 'bundle-discharge-1',
                type: 'document',
                timestamp: '2026-12-01T12:00:00.000Z',
                entry: [
                    {
                        fullUrl: 'Composition/comp-1',
                        resource: {
                            resourceType: 'Composition',
                            id: 'comp-1',
                            status: 'final',
                            title: 'Cardiology Discharge Summary',
                            type: { text: 'Discharge Summary' },
                            date: '2026-12-01T12:00:00.000Z',
                            author: [{ display: 'Dr. Meera Iyer' }],
                            section: [
                                { title: 'Clinical Course', text: { div: '<div>Recovered smoothly after angioplasty.</div>' }, entry: [{ reference: 'Procedure/proc-1' }] },
                                { title: 'Discharge Medications', entry: [{ reference: 'MedicationRequest/med-1' }] },
                            ],
                        },
                    },
                    {
                        fullUrl: 'Patient/pat-1',
                        resource: {
                            resourceType: 'Patient',
                            id: 'pat-1',
                            name: [{ text: 'Asha Kulkarni' }],
                            gender: 'female',
                            identifier: [{ system: 'https://healthid.abdm.gov.in', value: 'asha.kulkarni@sbx' }],
                        },
                    },
                    {
                        fullUrl: 'Encounter/enc-1',
                        resource: {
                            resourceType: 'Encounter',
                            id: 'enc-1',
                            status: 'finished',
                            class: { code: 'IMP', display: 'inpatient encounter' },
                            period: { start: '2026-11-28T09:00:00.000Z', end: '2026-12-01T11:30:00.000Z' },
                            hospitalization: { dischargeDisposition: { text: 'Discharged Home' } },
                        },
                    },
                    {
                        fullUrl: 'DiagnosticReport/diag-1',
                        resource: {
                            resourceType: 'DiagnosticReport',
                            id: 'diag-1',
                            status: 'final',
                            code: { text: 'Lipid Panel' },
                            conclusion: 'Within target range',
                            result: [{ reference: 'Observation/obs-1' }],
                        },
                    },
                    {
                        fullUrl: 'Observation/obs-1',
                        resource: {
                            resourceType: 'Observation',
                            id: 'obs-1',
                            status: 'final',
                            code: { text: 'LDL Cholesterol' },
                            valueQuantity: { value: 92, unit: 'mg/dL' },
                        },
                    },
                    {
                        fullUrl: 'MedicationRequest/med-1',
                        resource: {
                            resourceType: 'MedicationRequest',
                            id: 'med-1',
                            status: 'active',
                            medicationCodeableConcept: { text: 'Atorvastatin 20mg' },
                            dosageInstruction: [{ text: '1 tab HS daily' }],
                        },
                    },
                    {
                        fullUrl: 'Procedure/proc-1',
                        resource: {
                            resourceType: 'Procedure',
                            id: 'proc-1',
                            status: 'completed',
                            code: { text: 'Coronary Angioplasty' },
                            performedDateTime: '2026-11-29T10:15:00.000Z',
                        },
                    },
                ],
            };

            const parsed = viewerHelpers.parseFhirBundleForViewer(bundle, { hiType: 'DischargeSummary' });
            assert.strictEqual(parsed.valid, true);
            assert.strictEqual(parsed.hasComposition, true);
            assert.strictEqual(parsed.context.patient.name, 'Asha Kulkarni');
            assert.strictEqual(parsed.context.patient.birthDate, null, 'Missing birthDate must stay null, never fabricated');
            assert.strictEqual(parsed.context.patient.identifiers[0].value, 'a***i@sbx');
            assert.strictEqual(parsed.context.encounter.dischargeDisposition, 'Discharged Home');
            assert.strictEqual(parsed.composition.sections.length, 2);
            assert.strictEqual(parsed.composition.sections[0].linkedItems[0].label, 'Coronary Angioplasty');
            assert.strictEqual(parsed.diagnosticReports[0].observations[0].value, '92 mg/dL');
            assert.strictEqual(parsed.medications[0].name, 'Atorvastatin 20mg');
            assert.strictEqual(parsed.procedures[0].name, 'Coronary Angioplasty');
            assert.strictEqual(parsed.unsupportedEntries.length, 0);
        });

        await runTest('M3G-06', 'Composition-less collection/searchset allows only verified consent-mapped types, blocks unmapped/unconsented, & neutralizes XSS', async () => {
            const xssSafeText = viewerHelpers.stripHtmlToText('<div>Safe text<script>alert("xss")</script><b>Bold</b></div>');
            assert.ok(!xssSafeText.includes('<script'));
            assert.ok(!xssSafeText.includes('alert("xss")'));
            assert.ok(xssSafeText.includes('Safe text'));

            const collectionBundle = {
                resourceType: 'Bundle',
                type: 'collection',
                entry: [
                    { resource: { resourceType: 'DiagnosticReport', id: 'dr-1', status: 'final', code: { text: 'CBC' } } },
                    { resource: { resourceType: 'Invoice', id: 'inv-1', status: 'issued' } },
                    { resource: { resourceType: 'CustomProprietaryResource', id: 'x-1', foo: 'bar' } },
                    { resource: { resourceType: 'Procedure', id: 'proc-standalone', status: 'completed', code: { text: 'Biopsy' } } },
                ],
            };

            const parsed = viewerHelpers.parseFhirBundleForViewer(collectionBundle, {
                hiType: 'DiagnosticReport',
                consentedHiTypes: ['DiagnosticReport'],
            });
            assert.strictEqual(parsed.valid, true);
            assert.strictEqual(parsed.diagnosticReports.length, 1);
            assert.strictEqual(parsed.invoices.length, 0, 'Unconsented Invoice must NOT render');
            assert.strictEqual(parsed.procedures.length, 0, 'Unmapped Procedure in Composition-less collection must NOT render');
            assert.strictEqual(parsed.unsupportedEntries.length, 3);
            assert.ok(parsed.unsupportedEntries.some((u) => u.resourceType === 'Invoice' && u.reasonCode === 'UNCONSENTED_HI_TYPE'));
            assert.ok(parsed.unsupportedEntries.some((u) => u.resourceType === 'CustomProprietaryResource' && u.reasonCode === 'UNMAPPED_COLLECTION_RESOURCE'));
            assert.ok(parsed.unsupportedEntries.some((u) => u.resourceType === 'Procedure' && u.reasonCode === 'UNMAPPED_COLLECTION_RESOURCE'));
        });

        await runTest('M3G-07', 'Completion/Retry gating & UUID correlationId validator enforce M3-F rules strictly', async () => {
            const basePerm = { canInitiate: true, fideliusReady: true };
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'RECEIVED', receiptStatus: 'NOT_SENT' }, basePerm).mode, 'COMPLETE');
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'PARTIAL_RECEIVED', receiptStatus: 'PENDING_RETRY' }, basePerm).mode, 'RETRY');

            // Already sent receipts (including PARTIAL_RECEIVED with receiptSentAt) must NEVER permit duplicate completion
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'PARTIAL_RECEIVED', receiptStatus: 'SENT', receiptSentAt: '2026-12-08T00:00:00Z' }, basePerm).allowed, false);
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'COMPLETED', receiptStatus: 'SENT' }, basePerm).allowed, false);
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'FAILED', receiptStatus: 'PERMANENT_FAILED' }, basePerm).allowed, false);
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'STAGED_UNVERIFIED', receiptStatus: 'NOT_SENT' }, basePerm).allowed, false);
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'RECEIVED', receiptStatus: 'NOT_SENT' }, { canInitiate: true, fideliusReady: false }).allowed, false);
            assert.strictEqual(viewerHelpers.canTriggerCompletionOrRetry({ transactionId: 't1', status: 'RECEIVED', receiptStatus: 'NOT_SENT' }, { canInitiate: false, fideliusReady: true }).allowed, false);

            assert.strictEqual(viewerHelpers.validateCorrelationUuid('').valid, true);
            assert.strictEqual(viewerHelpers.validateCorrelationUuid('invalid-uuid').valid, false);
            assert.strictEqual(viewerHelpers.validateCorrelationUuid('550e8400-e29b-41d4-a716-446655440000').valid, true);
        });

        await runTest('M3G-08', 'VIEW vs DOWNLOAD consent enforcement & admin clinical restriction in canDownloadRecord', async () => {
            const activeRec = { accessible: true, expired: false, consentValid: true, dataEraseAt: new Date(Date.now() + 86400000).toISOString() };
            const viewArt = { consentId: 'c1', status: 'GRANTED', permission: { accessMode: 'VIEW', dataEraseAt: activeRec.dataEraseAt } };
            const storeArt = { consentId: 'c2', status: 'GRANTED', permission: { accessMode: 'STORE', dataEraseAt: activeRec.dataEraseAt } };
            const revokedArt = { consentId: 'c3', status: 'REVOKED', revokedAt: new Date().toISOString(), permission: { accessMode: 'STORE', dataEraseAt: activeRec.dataEraseAt } };

            assert.strictEqual(viewerHelpers.canDownloadRecord(activeRec, viewArt, { canDecrypt: true, fideliusReady: true }).allowed, false);
            assert.strictEqual(viewerHelpers.canDownloadRecord(activeRec, storeArt, { canDecrypt: false, fideliusReady: true }).allowed, false);
            assert.strictEqual(viewerHelpers.canDownloadRecord(activeRec, revokedArt, { canDecrypt: true, fideliusReady: true }).allowed, false);
            assert.strictEqual(viewerHelpers.canDownloadRecord(activeRec, storeArt, { canDecrypt: true, fideliusReady: true }).allowed, true);
        });

        await runTest('M3G-09', 'Overview KPI computation & <AbdmHiuOverviewPanel> renders all 7 required metrics cleanly', async () => {
            const future = new Date(Date.now() + 86400000).toISOString();
            const consents = [
                { consentRequestId: 'c1', status: 'GRANTED', permission: { dataEraseAt: future } },
                { consentRequestId: 'c2', status: 'REQUESTED', permission: { dataEraseAt: future } },
                { consentRequestId: 'c3', status: 'REVOKED', permission: { dataEraseAt: future } },
            ];
            const artefacts = [
                { consentRequestId: 'c1', consentId: 'art1', status: 'GRANTED', permission: { dataEraseAt: future } },
                { consentRequestId: 'c3', consentId: 'art3', status: 'REVOKED', permission: { dataEraseAt: future } },
            ];
            const hiRequests = [
                { transactionId: 't1', status: 'COMPLETED', receiptStatus: 'SENT' },
                { transactionId: 't2', status: 'PARTIAL_RECEIVED', receiptStatus: 'PENDING_RETRY' },
            ];
            const records = [
                { _id: 'r1', hiType: 'OPConsultation', accessible: true, summary: { title: 'OP Note' } },
                { _id: 'r2', hiType: 'DiagnosticReport', accessible: false },
            ];

            const metrics = viewerHelpers.computeHiuOverviewMetrics({ consents, artefacts, hiRequests, records });
            assert.strictEqual(metrics.totalConsents, 3);
            assert.strictEqual(metrics.activeConsents, 1);
            assert.strictEqual(metrics.pendingConsents, 1);
            assert.strictEqual(metrics.revokedOrExpiredConsents, 1);
            assert.strictEqual(metrics.healthInfoRequests, 2);
            assert.strictEqual(metrics.receivedRecords, 2);
            assert.strictEqual(metrics.failedOrIncompleteTransfers, 1);
            assert.strictEqual(metrics.retryableReceipts, 1);

            const OverviewPanel = OverviewMod.default;
            const html = ReactDOMServer.renderToStaticMarkup(
                React.createElement(OverviewPanel, {
                    metrics,
                    hiRequests,
                    records,
                    consents,
                    fideliusReady: true,
                    canDecrypt: true,
                    formatDateTime: (v) => String(v || '—'),
                    statusBadgeClass: () => 'abdm-m3-badge',
                    onNavigateTab: () => {},
                    onSelectHiRequest: () => {},
                    onSelectConsent: () => {},
                    onOpenRecord: () => {},
                })
            );
            assert.ok(html.includes('Total Consent Requests'));
            assert.ok(html.includes('Active Consents'));
            assert.ok(html.includes('Pending Consents'));
            assert.ok(html.includes('Revoked / Expired'));
            assert.ok(html.includes('Health Info Requests'));
            assert.ok(html.includes('Received Records'));
            assert.ok(html.includes('Failed / Incomplete'));
            assert.ok(html.includes('Redacted / Inaccessible Record'));

            // Empty state verification
            const emptyHtml = ReactDOMServer.renderToStaticMarkup(
                React.createElement(OverviewPanel, {
                    metrics: viewerHelpers.computeHiuOverviewMetrics({}),
                    hiRequests: [],
                    records: [],
                    consents: [],
                    fideliusReady: true,
                    canDecrypt: true,
                    formatDateTime: () => '—',
                    statusBadgeClass: () => 'abdm-m3-badge',
                    onNavigateTab: () => {},
                    onSelectHiRequest: () => {},
                    onSelectConsent: () => {},
                    onOpenRecord: () => {},
                })
            );
            assert.ok(emptyHtml.includes('No failed, incomplete, or pending-completion health info transfers found.'));
        });

        await runTest('M3G-10', '<AbdmHiuFhirViewer> & <AbdmHiuDashboard> handle loading, error, admin restriction, redacted consent, VIEW vs DOWNLOAD & unsupported resources', async () => {
            const FhirViewer = FhirViewerMod.default;
            const commonProps = { open: true, formatDateTime: (d) => String(d || '—'), onClose: () => {}, onDownloadJson: () => {} };

            // Loading state
            const loadingHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(FhirViewer, { ...commonProps, loading: true }));
            assert.ok(loadingHtml.includes('data-testid="fhir-viewer-loading"'));

            // Error state
            const errHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(FhirViewer, { ...commonProps, error: 'Consent revoked', canDecrypt: true }));
            assert.ok(errHtml.includes('data-testid="fhir-viewer-error"'));
            assert.ok(errHtml.includes('Consent revoked'));

            // Admin restriction state
            const adminHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(FhirViewer, { ...commonProps, canDecrypt: false }));
            assert.ok(adminHtml.includes('data-testid="fhir-viewer-restricted"'));

            // Redacted state
            const redactedHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(FhirViewer, {
                ...commonProps,
                canDecrypt: true,
                detail: { record: { _id: 'r1', accessible: false, expired: true }, fhirBundle: { resourceType: 'Bundle', type: 'document', entry: [] } },
            }));
            assert.ok(redactedHtml.includes('data-testid="fhir-viewer-redacted"'));
            assert.ok(!redactedHtml.includes('fhir-viewer-content'));

            // Full viewer with VIEW-only consent & unsupported resource warning
            const viewOnlyHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(FhirViewer, {
                ...commonProps,
                canDecrypt: true,
                fideliusReady: true,
                governingArtefact: { status: 'GRANTED', hiTypes: ['DiagnosticReport'], permission: { accessMode: 'VIEW', dataEraseAt: '2099-01-01T00:00:00Z' } },
                detail: {
                    record: { _id: 'r2', hiType: 'DiagnosticReport', accessible: true, expired: false, consentValid: true, dataEraseAt: '2099-01-01T00:00:00Z', summary: { title: 'CBC Bundle' } },
                    accessType: 'VIEW',
                    fhirBundle: {
                        resourceType: 'Bundle',
                        type: 'collection',
                        entry: [
                            { resource: { resourceType: 'DiagnosticReport', id: 'd1', status: 'final', code: { text: 'Hemogram' } } },
                            { resource: { resourceType: 'UnknownWidget', id: 'u1' } },
                        ],
                    },
                },
            }));
            assert.ok(viewOnlyHtml.includes('data-testid="fhir-viewer-content"'));
            assert.ok(viewOnlyHtml.includes('VIEW-Only Consent Enforced'));
            assert.ok(viewOnlyHtml.includes('disabled'), 'Download button must be disabled for VIEW-only consent');
            assert.ok(viewOnlyHtml.includes('data-testid="fhir-viewer-unsupported"'));
            assert.ok(viewOnlyHtml.includes('UnknownWidget'));

            // Standalone Dashboard renders unauthorized state for denied role
            globalThis.localStorage = {
                getItem(k) { return k === 'user' ? JSON.stringify({ role: 'receptionist', hospitalId: '65f1a2b3c4d5e6f7a8b9c0d1' }) : null; },
            };
            const unauthDashHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: false }));
            assert.ok(unauthDashHtml.includes('data-testid="abdm-hiu-unauthorized"'));

            // Authorized clinician renders Overview tab cleanly without admin restriction banner
            globalThis.localStorage = {
                getItem(k) { return k === 'user' ? JSON.stringify({ _id: 'doc1', role: 'doctor', hospitalId: '65f1a2b3c4d5e6f7a8b9c0d1', name: 'Dr. Rao' }) : null; },
            };
            const docDashHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: false }));
            assert.ok(docDashHtml.includes('data-testid="abdm-hiu-dashboard"'));
            assert.ok(docDashHtml.includes('data-testid="abdm-hiu-overview"'));
            assert.ok(!docDashHtml.includes('abdm-hiu-admin-clinical-restriction'));
            assert.ok(docDashHtml.includes('New Consent Request'));

            // Governance hospitaladmin renders dashboard WITH explicit clinical restriction banner & Audit/Readiness tab
            globalThis.localStorage = {
                getItem(k) { return k === 'user' ? JSON.stringify({ _id: 'ha1', role: 'hospitaladmin', hospitalId: '65f1a2b3c4d5e6f7a8b9c0d1', name: 'Admin' }) : null; },
            };
            const adminDashHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: false }));
            assert.ok(adminDashHtml.includes('data-testid="abdm-hiu-dashboard"'));
            assert.ok(adminDashHtml.includes('data-testid="abdm-hiu-admin-clinical-restriction"'));
            assert.ok(adminDashHtml.includes('Audit &amp; Readiness'));

            // Patient Portal self-only mode hides provider Create Consent button & Audit tab cleanly
            globalThis.localStorage = {
                getItem(k) { return k === 'patientUser' ? JSON.stringify({ _id: 'patAuth1', linkedPatientProfileId: 'pat1', role: 'patient', hospitalId: '65f1a2b3c4d5e6f7a8b9c0d1', name: 'Patient A' }) : null; },
            };
            const patDashHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: true, patient: { _id: 'pat1', name: 'Patient A' } }));
            assert.ok(patDashHtml.includes('data-testid="abdm-hiu-dashboard"'));
            assert.ok(!patDashHtml.includes('New Consent Request'));
            assert.ok(!patDashHtml.includes('Audit &amp; Readiness'));
        });

        await runTest('M3G-11', 'abdmM3API sends exact M3-F/M3-G endpoints and forbids client status overrides', async () => {
            const { abdmM3API } = AbdmApiMod;
            const modApi = await import(pathToFileURL(path.join(tmpDir, 'abdmApi_mock_inspect.mjs')).href).catch(() => null);
            void modApi;

            const listRes = await abdmM3API.listRecords({ patientId: 'pat1', limit: 25 });
            assert.strictEqual(listRes.data.url, '/api/abdm/m3/records');

            const viewRes = await abdmM3API.getRecordDetail('rec-9', { mode: 'VIEW', patientId: 'pat1' });
            assert.strictEqual(viewRes.data.url, '/api/abdm/m3/records/rec-9');
            assert.strictEqual(viewRes.data.opts.params.mode, 'VIEW');

            const dlRes = await abdmM3API.getRecordDetail('rec-9', { mode: 'DOWNLOAD', patientId: 'pat1' });
            assert.strictEqual(dlRes.data.opts.params.mode, 'DOWNLOAD');

            // Forged status/sessionStatus/receiptSentAt passed by caller MUST be stripped before POST
            const compRes = await abdmM3API.completeHealthInfoTransfer('txn-7', {
                correlationId: '550e8400-e29b-41d4-a716-446655440000',
                status: 'COMPLETED',
                receiptSentAt: '2099-01-01',
                sessionStatus: 'RECEIVED',
            });
            assert.strictEqual(compRes.data.url, '/api/abdm/m3/health-info/requests/txn-7/complete');
            assert.deepStrictEqual(compRes.data.body, { correlationId: '550e8400-e29b-41d4-a716-446655440000' });

            const purgeRes = await abdmM3API.purgeExpiredRecords({ hospitalId: 'h1' });
            assert.strictEqual(purgeRes.data.url, '/api/abdm/m3/records/purge-expired');
        });

        await runTest('M3G-12', 'Mobile CSS breakpoints, zero invented grant/deny/revoke API calls, & existing HMS route preservation', async () => {
            const cssSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components', 'abdm', 'm3', 'AbdmHiuDashboard.css'), 'utf8');
            const dashSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components', 'abdm', 'm3', 'AbdmHiuDashboard.jsx'), 'utf8');
            const mainRoutesSrc = fs.readFileSync(path.join(CLIENT_SRC, 'routes', 'Mainroutes.jsx'), 'utf8');
            const layoutSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components', 'layouts', 'DashboardLayout.jsx'), 'utf8');
            const patientDashSrc = fs.readFileSync(path.join(CLIENT_SRC, 'pages', 'patient', 'PatientDashboard.jsx'), 'utf8');

            assert.ok(cssSrc.includes('@media (max-width: 900px)'));
            assert.ok(cssSrc.includes('@media (max-width: 640px)'));
            assert.ok(cssSrc.includes('overflow-x: auto'));
            assert.ok(!dashSrc.includes('dangerouslySetInnerHTML'));
            assert.ok(!/consents\/[^'"]+\/(grant|deny|revoke)/i.test(dashSrc), 'Must not invent unsupported grant/deny/revoke endpoints');

            // Route guard and HMS core routes intact
            assert.ok(mainRoutesSrc.includes('<M3HiuRouteGuard><AbdmHiuPage /></M3HiuRouteGuard>'));
            assert.ok(mainRoutesSrc.includes('path="doctor/dashboard"'));
            assert.ok(mainRoutesSrc.includes('path="patient/dashboard"'));
            assert.ok(mainRoutesSrc.includes('path="hospitaladmin"'));
            assert.ok(layoutSrc.includes('/doctor/abdm-hiu'));
            assert.ok(layoutSrc.includes('/abdm/hiu'));
            assert.ok(patientDashSrc.includes('AbdmHiuDashboard'));
        });

        await runTest('M3G-13', 'LOW-M3G-01: Dual patient/staff localStorage isolation, fail-closed patient check, & patientApiClient HTTP token separation', async () => {
            const hospA = '65f1a2b3c4d5e6f7a8b9c0d1';
            const staffDoctor = { _id: 'doc-1', role: 'doctor', hospitalId: hospA, name: 'Dr. Staff' };
            const staffReception = { _id: 'rec-1', role: 'receptionist', hospitalId: hospA, name: 'Rec Staff' };
            const portalPatient = { id: 'patAuth1', role: 'patient', hospitalId: hospA, linkedPatientProfileId: 'pat-1', name: 'Patient A' };
            const patNoHosp = { id: 'patAuth2', role: 'patient', linkedPatientProfileId: 'pat-2' };
            const patDemo = { id: 'patAuth3', role: 'patient', hospitalId: hospA, isDemoAccount: true };

            // Coexisting staff user + patientUser -> patient context resolves patientUser strictly; staff context resolves staff strictly
            globalThis.localStorage = {
                getItem(k) {
                    if (k === 'user') return JSON.stringify(staffReception);
                    if (k === 'patientUser') return JSON.stringify(portalPatient);
                    return null;
                },
            };
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'patient' })?.id, 'patAuth1');
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'staff' })?._id, 'rec-1');

            // Patient Portal Dashboard mounted with leftover receptionist in localStorage.user MUST still render Patient Mode cleanly
            const patCompHtml = ReactDOMServer.renderToStaticMarkup(
                React.createElement(DashboardMod.default, {
                    compact: true,
                    portalContext: 'patient',
                    patient: { _id: 'pat-1', name: 'Patient A' },
                })
            );
            assert.ok(patCompHtml.includes('data-testid="abdm-hiu-dashboard"'));
            assert.ok(!patCompHtml.includes('New Consent Request'));

            // Only staff doctor in localStorage + NO patientUser -> patient context MUST fail closed (null / deny)
            globalThis.localStorage = {
                getItem(k) {
                    if (k === 'user') return JSON.stringify(staffDoctor);
                    return null;
                },
            };
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'patient' }), null);
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'patient', fallbackUser: staffDoctor }), null);
            const staffAsPatCompact = ReactDOMServer.renderToStaticMarkup(
                React.createElement(DashboardMod.default, { compact: true, portalContext: 'patient' })
            );
            assert.strictEqual(staffAsPatCompact, '');
            const staffAsPatFull = ReactDOMServer.renderToStaticMarkup(
                React.createElement(DashboardMod.default, { compact: false, portalContext: 'patient' })
            );
            assert.ok(staffAsPatFull.includes('data-testid="abdm-hiu-unauthorized"'));

            // Patient lacking hospitalId or flagged demo fails closed
            globalThis.localStorage = {
                getItem(k) { return k === 'patientUser' ? JSON.stringify(patNoHosp) : null; },
            };
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'patient' }), null);
            globalThis.localStorage = {
                getItem(k) { return k === 'patientUser' ? JSON.stringify(patDemo) : null; },
            };
            assert.strictEqual(abdmAccess.getCurrentAuthUser({ context: 'patient' }), null);

            // HTTP transport isolation: patient scope routes via patientApiClient, staff via apiClient
            const { abdmM3API } = AbdmApiMod;
            const patRecs = await abdmM3API.listRecords({ patientId: 'pat-1' }, { authScope: 'patient' });
            assert.strictEqual(patRecs.data.scope, 'patient');
            const patDetail = await abdmM3API.getRecordDetail('rec-1', { mode: 'VIEW', patientId: 'pat-1' }, { authScope: 'patient' });
            assert.strictEqual(patDetail.data.scope, 'patient');
            const staffRecs = await abdmM3API.listRecords({ patientId: 'pat-1' });
            assert.strictEqual(staffRecs.data.scope, 'staff');

            // Real api.js patientApiClient interceptor NEVER leaks staff bearer token when patientToken is absent
            const realApiMod = await loadClientModule('utils/api.js', {
                extraExternalMocks: {
                    '^axios$': `
                        function makeInstance() {
                            const reqHandlers = [];
                            const resHandlers = [];
                            return {
                                interceptors: {
                                    request: { use(fn) { reqHandlers.push(fn); }, handlers: reqHandlers },
                                    response: { use(ok, err) { resHandlers.push({ ok, err }); }, handlers: resHandlers },
                                },
                                async get() { return { data: {} }; },
                                async post() { return { data: {} }; },
                                async put() { return { data: {} }; },
                                async patch() { return { data: {} }; },
                                async delete() { return { data: {} }; },
                            };
                        }
                        export default { create: () => makeInstance() };
                    `,
                    'offlineDb$': `
                        export const buildCacheKey = () => '';
                        export const getCached = async () => null;
                        export const putCache = async () => {};
                        export const enqueue = async () => {};
                        export const getQueueCount = async () => 0;
                    `,
                    'networkStatus$': `
                        export const isOnline = () => true;
                    `,
                },
            });
            const reqInterceptor = realApiMod.patientApiClient.interceptors.request.handlers[0];
            globalThis.localStorage = {
                getItem(k) {
                    if (k === 'token') return 'staff-jwt-secret';
                    if (k === 'user') return JSON.stringify(staffDoctor);
                    if (k === 'patientToken') return 'patient-jwt-secret';
                    return null;
                },
            };
            const cfgBoth = reqInterceptor({ headers: {} });
            assert.strictEqual(cfgBoth.headers.Authorization, 'Bearer patient-jwt-secret');

            globalThis.localStorage = {
                getItem(k) {
                    if (k === 'token') return 'staff-jwt-secret';
                    if (k === 'user') return JSON.stringify(staffDoctor);
                    return null;
                },
            };
            const cfgStaffOnly = reqInterceptor({ headers: {} });
            assert.strictEqual(cfgStaffOnly.headers.Authorization, undefined, 'patientApiClient must fail closed instead of attaching staff token');

            // Legacy patient login using token + user.role === 'patient' still works cleanly when patientToken is absent
            globalThis.localStorage = {
                getItem(k) {
                    if (k === 'token') return 'legacy-patient-jwt';
                    if (k === 'user') return JSON.stringify({ id: 'p-leg', role: 'patient', hospitalId: hospA });
                    return null;
                },
            };
            const cfgLegacyPatient = reqInterceptor({ headers: {} });
            assert.strictEqual(cfgLegacyPatient.headers.Authorization, 'Bearer legacy-patient-jwt');
        });

        await runTest('M3G-14', 'LOW-M3G-02: Frontend & backend evaluateM3Access 100% parity across synthetic admin, _roleData, wildcard & cross-tenant role fixtures', async () => {
            const serverReq = createRequire(path.join(ROOT, 'server', 'package.json'));
            const m3Validation = serverReq('./src/modules/abdm/m3/m3.validation.js');
            const hospA = '65f1a2b3c4d5e6f7a8b9c0d1';
            const hospB = '65f1a2b3c4d5e6f7a8b9c0d2';

            const matrix = [
                { label: 'doctor', u: { _id: 'u1', role: 'doctor', hospitalId: hospA } },
                { label: 'clinic_doctor', u: { _id: 'u2', role: 'clinic doctor', hospitalId: hospA } },
                { label: 'staff_nurse', u: { _id: 'u3', role: 'staff nurse', hospitalId: hospA } },
                { label: 'labor_nurse', u: { _id: 'u4', role: 'labor nurse', hospitalId: hospA } },
                { label: 'hospitaladmin_star', u: { _id: 'u5', role: 'hospitaladmin', hospitalId: hospA, permissions: ['*'] } },
                { label: 'hospitaladmin_roledata_star', u: { _id: 'u6', role: 'hospitaladmin', hospitalId: hospA, _roleData: { name: 'hospitaladmin', hospitalId: hospA, permissions: ['*'] } } },
                { label: 'clinicadmin', u: { _id: 'u7', role: 'clinicadmin', hospitalId: hospA } },
                { label: 'synthetic_admin_stats_no_roledata', u: { _id: 'u8', role: 'admin', hospitalId: hospA, permissions: ['admin_view_stats'] } },
                { label: 'synthetic_admin_manage_no_roledata', u: { _id: 'u9', role: 'admin', hospitalId: hospA, permissions: ['admin_manage_roles'] } },
                { label: 'admin_with_roledata_stats', u: { _id: 'u10', role: 'admin', hospitalId: hospA, _roleData: { name: 'admin', hospitalId: hospA, permissions: ['admin_view_stats'] } } },
                { label: 'admin_with_roledata_empty', u: { _id: 'u11', role: 'admin', hospitalId: hospA, _roleData: { name: 'admin', hospitalId: hospA, permissions: [] } } },
                { label: 'admin_roledata_star', u: { _id: 'u12', role: 'admin', hospitalId: hospA, _roleData: { name: 'admin', hospitalId: hospA, permissions: ['*'] } } },
                { label: 'custom_no_roledata_forged', u: { _id: 'u13', role: 'custom_clerk', hospitalId: hospA, permissions: ['abdm_hiu_view', 'visit_diagnose'] } },
                { label: 'custom_with_roledata_view', u: { _id: 'u14', role: 'custom_clerk', hospitalId: hospA, _roleData: { name: 'custom_clerk', hospitalId: hospA, permissions: ['abdm_hiu_view'] } } },
                { label: 'custom_roledata_cross_tenant', u: { _id: 'u15', role: 'custom_clerk', hospitalId: hospA, _roleData: { name: 'custom_clerk', hospitalId: hospB, permissions: ['abdm_hiu_manage'] } } },
                { label: 'doctor_assistant_with_diag', u: { _id: 'u16', role: 'doctor assistant', hospitalId: hospA, permissions: ['visit_diagnose'] } },
                { label: 'patient_self', u: { _id: 'u17', role: 'patient', hospitalId: hospA, linkedPatientProfileId: 'p1' } },
                { label: 'patient_no_hosp', u: { _id: 'u18', role: 'patient' } },
                { label: 'superadmin_platform', u: { _id: 'u19', role: 'superadmin' } },
                { label: 'superadmin_tenant_spoof', u: { _id: 'u20', role: 'superadmin', hospitalId: hospA } },
                { label: 'demo_doctor', u: { _id: 'u21', role: 'doctor', hospitalId: hospA, isPacificDemo: true } },
                { label: 'receptionist', u: { _id: 'u22', role: 'receptionist', hospitalId: hospA } },
                { label: 'pharmacist', u: { _id: 'u23', role: 'pharmacist', hospitalId: hospA } },
                { label: 'accountant', u: { _id: 'u24', role: 'accountant', hospitalId: hospA } },
                { label: 'lab_tech', u: { _id: 'u25', role: 'lab technician', hospitalId: hospA } },
            ];

            for (const { label, u } of matrix) {
                const isPlat = m3Validation.isPlatformAdmin(u);
                for (const action of ['VIEW_SUMMARY', 'INITIATE', 'DECRYPT_FHIR', 'ADMIN_PURGE', 'READINESS']) {
                    const be = m3Validation.evaluateM3Access(u, {
                        action,
                        targetHospitalId: isPlat ? hospA : u.hospitalId,
                        hasPatientLevelAccess: true,
                    }).allowed;
                    const fe = abdmAccess.canAccessM3HiuAction(u, action, {
                        requireTargetHospital: isPlat,
                        targetHospitalId: isPlat ? hospA : u.hospitalId,
                    });
                    assert.strictEqual(fe, be, `FE/BE mismatch for ${label} [${action}]: fe=${fe}, be=${be}`);
                }
            }

            // Explicit checks for synthetic admin & wildcard clinical decryption blocks
            const synthAdmin = { _id: 'adm-s', role: 'admin', hospitalId: hospA, permissions: ['admin_view_stats'] };
            assert.strictEqual(abdmAccess.canAccessM3HiuAction(synthAdmin, 'VIEW_SUMMARY'), false);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir({ role: 'hospitaladmin', hospitalId: hospA, permissions: ['*'] }), false);
            assert.strictEqual(abdmAccess.canDecryptM3Fhir({ role: 'admin', hospitalId: hospA, _roleData: { name: 'admin', permissions: ['*'] } }), false);
        });

        await runTest('M3G-15', 'LOW-M3G-03: Recursive secret stripping, source non-mutation, detail redaction & reliable missing-record auto-clear', async () => {
            const futureErase = new Date(Date.now() + 86400000).toISOString();
            const pastErase = new Date(Date.now() - 5000).toISOString();
            const createdDate = new Date('2026-12-01T10:00:00.000Z');
            const sharedSub = { checksumMd5: 'deep-md5', safeNote: 'Clinical observation' };
            const deepPayload = {
                _id: 'rec-deep',
                consentId: 'c-active',
                accessible: true,
                dataEraseAt: futureErase,
                createdAt: createdDate,
                nullableField: null,
                checksumMd5: 'top-md5',
                summary: {
                    title: 'Lab Summary',
                    nestedMeta: { encryptedFhirBundle: 'nested-cipher', rawResponse: { token: 't' } },
                },
                fhirBundle: {
                    resourceType: 'Bundle',
                    type: 'collection',
                    internalDebugMeta: { completionLockId: 'lock-1', ephemeralPrivateKeyEncrypted: 'priv-k' },
                    entry: [
                        {
                            resource: {
                                resourceType: 'DiagnosticReport',
                                id: 'dr-1',
                                internalSecret: 'hidden-secret',
                                shared: sharedSub,
                            },
                        },
                    ],
                },
                record: {
                    _id: 'rec-deep',
                    consentId: 'c-active',
                    accessible: true,
                    dataEraseAt: futureErase,
                    checksumMd5: 'rec-md5',
                    summary: { title: 'Lab Summary', internalSecret: 's1' },
                },
            };
            const originalSnapshot = JSON.stringify(deepPayload);

            const cleanSummary = viewerHelpers.sanitizeRecordSummaryForUi(deepPayload);
            assert.strictEqual(cleanSummary.checksumMd5, undefined);
            assert.strictEqual(cleanSummary.nullableField, null);
            assert.ok(cleanSummary.createdAt instanceof Date);
            assert.strictEqual(cleanSummary.summary.nestedMeta.encryptedFhirBundle, undefined);
            assert.strictEqual(cleanSummary.summary.nestedMeta.rawResponse, undefined);
            assert.strictEqual(cleanSummary.fhirBundle.internalDebugMeta, undefined);
            assert.strictEqual(cleanSummary.fhirBundle.entry[0].resource.internalSecret, undefined);
            assert.strictEqual(cleanSummary.fhirBundle.entry[0].resource.shared.checksumMd5, undefined);
            assert.strictEqual(cleanSummary.fhirBundle.entry[0].resource.shared.safeNote, 'Clinical observation');
            assert.strictEqual(JSON.stringify(deepPayload), originalSnapshot, 'Source input object must never be mutated');

            // Circular reference safety
            const cyclic = { ok: 1, rawResponse: 'bad' };
            cyclic.self = cyclic;
            const cyclicClean = viewerHelpers.stripForbiddenUiFields(cyclic);
            assert.strictEqual(cyclicClean.ok, 1);
            assert.strictEqual(cyclicClean.rawResponse, undefined);
            assert.strictEqual(cyclicClean.self, undefined);

            // sanitizeRecordDetailForUi must suppress summary & fhirBundle on revoked/expired/purged/redacted detail
            const revokedArtMap = new Map([
                ['c-rev', { consentId: 'c-rev', status: 'REVOKED', revokedAt: new Date().toISOString(), permission: { dataEraseAt: futureErase } }],
            ]);
            const revokedDetail = viewerHelpers.sanitizeRecordDetailForUi({
                record: { _id: 'r-rev', consentId: 'c-rev', accessible: true, dataEraseAt: futureErase, summary: { title: 'Secret Title' }, fhirBundleId: 'b1' },
                accessType: 'VIEW',
                fhirBundle: { resourceType: 'Bundle', type: 'document', entry: [] },
            }, { artefactByConsentId: revokedArtMap });
            assert.strictEqual(revokedDetail.record.accessible, false);
            assert.strictEqual(revokedDetail.record.summary, undefined);
            assert.strictEqual(revokedDetail.record.fhirBundleId, undefined);
            assert.strictEqual(revokedDetail.fhirBundle, null);

            const expiredDetail = viewerHelpers.sanitizeRecordDetailForUi({
                record: { _id: 'r-exp', consentId: 'c-active', accessible: true, dataEraseAt: pastErase, summary: { title: 'Expired Title' } },
                fhirBundle: { resourceType: 'Bundle', type: 'document', entry: [] },
            });
            assert.strictEqual(expiredDetail.record.expired, true);
            assert.strictEqual(expiredDetail.fhirBundle, null);

            // evaluateOpenViewerAutoClear handles revocation, absent-from-refreshed-list (TTL/pagination), & healthy state
            const openDetail = {
                record: { _id: 'r-open', consentId: 'c-active', accessible: true, consentValid: true, expired: false, dataEraseAt: futureErase },
                fhirBundle: { resourceType: 'Bundle', type: 'collection', entry: [] },
            };
            assert.strictEqual(
                viewerHelpers.evaluateOpenViewerAutoClear({
                    viewerOpen: true,
                    viewerDetail: openDetail,
                    records: [{ _id: 'r-open', consentId: 'c-active', accessible: true, consentValid: true, expired: false, dataEraseAt: futureErase }],
                    hasSyncedRecords: true,
                }).shouldClear,
                false
            );
            assert.strictEqual(
                viewerHelpers.evaluateOpenViewerAutoClear({
                    viewerOpen: true,
                    viewerDetail: openDetail,
                    records: [{ _id: 'r-other', consentId: 'c-active', accessible: true }],
                    hasSyncedRecords: true,
                }).shouldClear,
                true,
                'Record absent from latest refreshed/paginated records list MUST clear open viewer'
            );
            assert.strictEqual(
                viewerHelpers.evaluateOpenViewerAutoClear({
                    viewerOpen: true,
                    viewerDetail: openDetail,
                    records: [],
                    hasSyncedRecords: true,
                }).shouldClear,
                true,
                'Empty refreshed records list MUST clear open viewer'
            );
            assert.strictEqual(
                viewerHelpers.evaluateOpenViewerAutoClear({
                    viewerOpen: true,
                    viewerDetail: openDetail,
                    records: [],
                    artefactByConsentId: new Map([['c-active', { consentId: 'c-active', status: 'REVOKED', revokedAt: new Date().toISOString() }]]),
                    hasSyncedRecords: false,
                }).shouldClear,
                true,
                'Revoked artefact MUST clear open viewer even before records array includes the record'
            );
        });

        await runTest('M3G-P04-01', 'ReceptionDashboard hides staff-only AbdmRegistrationWidget in Patient Portal & when ABHA staff access is denied', () => {
            const recepSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
            assert.match(recepSrc, /import\s+\{[^}]*\bcanAccessAbhaForUser\b[^}]*\}\s+from\s+['"]\.\.\/\.\.\/utils\/abdmAccess['"]/);
            assert.match(
                recepSrc,
                /!isPatientPortal\s*&&\s*!selectedPatientId\s*&&\s*!isEditingProfileOnly\s*&&\s*canAccessAbhaForUser\(currentUser\)\s*&&\s*\(\s*<AbdmRegistrationWidget/
            );
        });

        await runTest('M3G-P1-01', 'P1 Tasks 3, 11 & 12: dynamic patientModel, decoupled M2 HIP RBAC, patient AbdmSection, stale HIU reset, dashboard gating & ScanShare row locks', async () => {
            const hospA = '64f100000000000000000001';
            // 1. canAccessHipForUser decouples M2 HIP from M1 status, supports Pacific Hospital facility sessions & admin '*', while blocking patient/denied/demo-superadmin roles
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'd1', role: 'doctor', hospitalId: hospA }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'r1', role: 'receptionist', hospitalId: hospA }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'c1', role: 'clinicadmin', hospitalId: hospA }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'a1', role: 'admin', permissions: ['*'], hospitalId: hospA }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'v1', role: 'custom', _roleData: { name: 'custom', permissions: ['visit_intake'] }, hospitalId: hospA }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'dm1', role: 'doctor', hospitalId: hospA, isPacificDemo: true }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'dm2', role: 'hospitaladmin', hospitalId: hospA, isPacificDemo: true, isDemoAccount: true }), true);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'sa_demo', role: 'superadmin', isPacificDemo: true }), false);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'p1', role: 'patient', hospitalId: hospA }), false);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'ph1', role: 'pharmacist', hospitalId: hospA }), false);
            assert.strictEqual(abdmAccess.canAccessHipForUser({ _id: 'lb1', role: 'labtechnician', hospitalId: hospA, isPacificDemo: true }), false);

            // 2. ClinicPatientProfile dynamic patientModel + decoupled HIP + reset on patientId change
            const clinicProfSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/patient/ClinicPatientProfile.jsx'), 'utf8');
            assert.match(clinicProfSrc, /const resolvedPatientModel\s*=\s*patientData\?\.clinicId\s*\?\s*'ClinicPatient'/);
            assert.match(clinicProfSrc, /const canManageHipCareContexts\s*=\s*canAccessHip\s*&&\s*!isPatientPortalUser/);
            assert.match(clinicProfSrc, /patientModel=\{resolvedPatientModel\}/);
            assert.match(clinicProfSrc, /setAbhaDeniedByServer\(false\)/);

            const unifiedProfSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/patient/UnifiedPatientProfile.jsx'), 'utf8');
            assert.match(unifiedProfSrc, /const canManageHipCareContexts\s*=\s*canAccessHip\s*&&\s*!isPatientPortalUser/);
            assert.match(unifiedProfSrc, /setAbhaDeniedByServer\(false\)/);

            // 3. PatientDashboard integrates AbdmSection with patientApiClient & memoized authSelfUser
            const patDashSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/patient/PatientDashboard.jsx'), 'utf8');
            assert.match(patDashSrc, /lazy\(\(\)\s*=>\s*import\(['"]\.\.\/\.\.\/components\/abdm\/AbdmSection['"]\)\)/);
            assert.match(patDashSrc, /<AbdmSection[\s\S]*portalContext="patient"[\s\S]*authUser=\{authSelfUser\}/);
            assert.match(patDashSrc, /abdmPhase3API\.getStatus\(effectiveSelfPatient\._id,\s*\{\s*authScope:\s*'patient'\s*\}\)/);

            const abdmApiSrc = fs.readFileSync(path.join(__dirname, '../../client/src/utils/abdmApi.js'), 'utf8');
            assert.match(abdmApiSrc, /function getAbdmHttpClient\(requestOpts = \{\}\)/);
            assert.match(abdmApiSrc, /err\?\.response\?\.status === 401 && requestOpts\?\.authScope !== 'patient'/);

            const abdmSectionSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/abdm/AbdmSection.jsx'), 'utf8');
            assert.match(abdmSectionSrc, /portalContext = 'auto'/);
            assert.match(abdmSectionSrc, /isPatientPortal[\s\S]*\['link', 'address', 'aadhaar_login'\][\s\S]*\['link', 'address', 'aadhaar_login', 'find_mobile', 'create'\]/);
            assert.match(abdmSectionSrc, /reviewConflict\.reviewId && !isPatientPortal/);

            // 4. AbdmHiuDashboard clears stale state across context switches & guards async race
            const hiuDashSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
            assert.match(hiuDashSrc, /activeLoadIdRef\.current/);
            assert.match(hiuDashSrc, /setSelectedConsentKey\(''\)/);
            assert.match(hiuDashSrc, /setSelectedHiKey\(''\)/);
            assert.match(hiuDashSrc, /contextChanged[\s\S]*resolvedAbha/);

            // 5. Dashboards enforce RBAC & ScanShareDashboard prevents double-submit
            const clinicDashSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/hospitaladmin/ClinicDashboard.jsx'), 'utf8');
            assert.match(clinicDashSrc, /canInspectM3Readiness\(currentUser\)/);
            assert.match(clinicDashSrc, /\{canReadiness && <AbdmReadinessPanel mode="clinic" \/>\}/);
            assert.match(clinicDashSrc, /canAccessAbhaForUser\(currentUser \|\| safeReadStorageJson\('user', \{\}\)/);
            const hospDashSrc = fs.readFileSync(path.join(__dirname, '../../client/src/pages/hospitaladmin/HospitalAdminDashboard.jsx'), 'utf8');
            assert.match(hospDashSrc, /canAccessM3HiuSummary\(currentUser\)\s*&&\s*<AbdmHiuDashboard/);
            assert.match(hospDashSrc, /canAccessHipForUser\(currentUser\)\s*&&\s*<AbdmHipDashboard/);
            const recepSrc2 = fs.readFileSync(path.join(__dirname, '../../client/src/pages/reception/ReceptionDashboard.jsx'), 'utf8');
            assert.match(recepSrc2, /viewMode === 'scan-share' && !isPatientPortal && canAccessAbhaForUser\(currentUser\)/);
            assert.match(recepSrc2, /!isPatientPortal && canAccessAbhaForUser\(currentUser\) && \(/);
            const snsSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/abdm/ScanShareDashboard.jsx'), 'utf8');
            assert.match(snsSrc, /busyIdsRef\.current\.has\(key\)/);
            assert.match(snsSrc, /disabled=\{Boolean\(busyIds\[item\._id\]\)\}/);
            assert.match(snsSrc, /\{fetchError &&/);
        });

        await runTest('M3G-P2-01', 'P2-3D: AbdmHiuPage validates 24-char ObjectId & avoids per-keystroke fetches via Apply/Clear form', async () => {
            const hiuPageMod = await loadClientModule('pages/abdm/AbdmHiuPage.jsx', {
                stubRouterAndStore: true,
                extraExternalMocks: {
                    'AbdmHiuDashboard$': 'export default function StubDash({ hospitalIdOverride }) { return null; }',
                    'abdmApi$': 'export const abdmPhase3API = { listBridgeFacilities: async () => ({ success: true, facilities: [] }) };',
                    'DashboardLayout$': 'export function TopBar() { return null; } export default function StubLayout({ children }) { return children; }',
                },
            });
            assert.strictEqual(hiuPageMod.isValidHospitalObjectId('64f100000000000000000001'), true);
            assert.strictEqual(hiuPageMod.isValidHospitalObjectId('64f1'), false);
            assert.strictEqual(hiuPageMod.isValidHospitalObjectId('64f10000000000000000000z'), false);
            assert.strictEqual(hiuPageMod.isValidHospitalObjectId(''), false);

            const pageSrc = fs.readFileSync(path.join(CLIENT_SRC, 'pages/abdm/AbdmHiuPage.jsx'), 'utf8');
            assert.match(pageSrc, /draftHospitalId/);
            assert.match(pageSrc, /appliedHospitalId/);
            assert.match(pageSrc, /Apply Facility/);
            assert.match(pageSrc, /handleClearHospitalId/);
            assert.match(pageSrc, /<AbdmHiuDashboard[\s\S]*hospitalIdOverride=\{/);
        });

        await runTest('M3G-P2-02', 'P2-3E: AbdmHiuDashboard exposes allowInvoice toggle, requestedHiTypes checkboxes & multi-page loader', () => {
            const hiuDashSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
            assert.match(hiuDashSrc, /fetchAllPaginatedPages/);
            assert.match(hiuDashSrc, /allowInvoice:\s*false/);
            assert.match(hiuDashSrc, /toggleAllowInvoice/);
            assert.match(hiuDashSrc, /requestedHiTypes/);
            assert.match(hiuDashSrc, /OBJECT_ID_REGEX\.test\(trimmedOverride\)/);
            assert.match(hiuDashSrc, /pagination/);
            const hiuCtrSrc = fs.readFileSync(path.join(ROOT, 'server/src/modules/abdm/m3/m3.controller.js'), 'utf8');
            assert.match(hiuCtrSrc, /pagination:/);
        });

        await runTest('M3G-P2-03', 'P2-4A/C/P2-2: AbdmSection.css defines all JSX classes + responsive media, ScanShare adds REJECTED & ConsentBlock exposes all 12 languages', async () => {
            const cssSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/AbdmSection.css'), 'utf8');
            for (const cls of [
                '.abdm-btn-danger',
                '.abdm-consent-card',
                '.abdm-card',
                '.abdm-card-header',
                '.abdm-title-row',
                '.abdm-icon-shield',
                '.abdm-action-row',
                '.abdm-address-policy-box',
            ]) {
                assert(cssSrc.includes(cls), `AbdmSection.css must define ${cls}`);
            }
            assert.match(cssSrc, /@media\s*\(max-width:\s*768px\)/);
            assert.match(cssSrc, /@media\s*\(max-width:\s*480px\)/);

            const snsSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/ScanShareDashboard.jsx'), 'utf8');
            assert.match(snsSrc, /\{\s*key:\s*'REJECTED',\s*label:\s*'Rejected'\s*\}/);
            assert.match(snsSrc, /statusData\?\.counts\?\.rejected\s*\|\|\s*0/);

            const consentBlockMod = await loadClientModule('components/abdm/AbdmConsentBlock.jsx');
            const html = ReactDOMServer.renderToStaticMarkup(
                React.createElement(consentBlockMod.default, {
                    consentTemplate: null,
                    consentLanguage: 'en',
                    onLanguageChange: () => {},
                    workerName: 'Nurse Priya',
                    beneficiaryName: 'Aarav',
                    declarations: {},
                    onDeclarationChange: () => {},
                    termsAccepted: false,
                    onTermsChange: () => {},
                    workerConfirmed: false,
                    onWorkerConfirmChange: () => {},
                    beneficiaryConfirmed: false,
                    onBeneficiaryConfirmChange: () => {},
                })
            );
            for (const lang of ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'or', 'as']) {
                assert(html.includes(`value="${lang}"`), `AbdmConsentBlock must include language option ${lang}`);
            }
        });

        await runTest('M3G-P2-04', 'P2-4B/D: safeReadStorageJson corrupt-storage safety across ABDM pages & transient state resets in AbdmSection/AbdmRegistrationWidget', async () => {
            const origStorage = globalThis.localStorage;
            try {
                const memStore = new Map([
                    ['corrupt_json', '"{broken'],
                    ['valid_user', JSON.stringify({ _id: 'u1', role: 'doctor', name: 'Dr. Rao' })],
                    ['null_val', 'null'],
                ]);
                globalThis.localStorage = {
                    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
                };
                assert.deepStrictEqual(abdmAccess.safeReadStorageJson('corrupt_json', { ok: false }), { ok: false });
                assert.deepStrictEqual(abdmAccess.safeReadStorageJson('null_val', { fallback: true }), { fallback: true });
                assert.deepStrictEqual(abdmAccess.safeReadStorageJson('missing_key', {}), {});
                assert.deepStrictEqual(abdmAccess.safeReadStorageJson('valid_user', {}), { _id: 'u1', role: 'doctor', name: 'Dr. Rao' });

                const abdmValMod = await loadClientModule('utils/abdmValidation.js');
                globalThis.localStorage = {
                    getItem: () => '"{corrupt-user',
                };
                assert.strictEqual(abdmValMod.getLoggedInWorkerName(), 'Authorized Healthcare Worker');
            } finally {
                globalThis.localStorage = origStorage;
            }

            for (const relPath of [
                'utils/abdmValidation.js',
                'pages/hospitaladmin/ClinicDashboard.jsx',
                'pages/hospitaladmin/HospitalAdminDashboard.jsx',
                'pages/patient/ClinicPatientProfile.jsx',
                'pages/patient/UnifiedPatientProfile.jsx',
                'components/layouts/DashboardLayout.jsx',
                'routes/Mainroutes.jsx',
                'pages/RoleDashboard.jsx',
                'pages/reception/ReceptionDashboard.jsx',
            ]) {
                const src = fs.readFileSync(path.join(CLIENT_SRC, relPath), 'utf8');
                assert(!/JSON\.parse\(localStorage/.test(src), `${relPath} must not contain unguarded JSON.parse(localStorage...)`);
            }

            const secSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/AbdmSection.jsx'), 'utf8');
            assert.match(secSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*resetTransientInputs\(\);[\s\S]*\},\s*\[patientId\]\)/);
            assert.match(secSrc, /const handleBackToInputStep\s*=/);
            assert.match(secSrc, /onClick=\{handleBackToInputStep\}/);

            const regSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/AbdmRegistrationWidget.jsx'), 'utf8');
            assert.match(regSrc, /const handleBackToStep1\s*=/);
            assert.match(regSrc, /const handleToggleExpanded\s*=/);
            assert.match(regSrc, /onClick=\{handleBackToStep1\}/);
        });

        await runTest('M3G-16', 'Enterprise HIU 9-section sidebar, overview charts/filters, timeline, 8-step HI workflow, 8-stage security panel & modular workspace', async () => {
            // 1. Overview Panel renders Date Range Filter Bar + Distribution + SVG Trend Chart + Pending Actions
            const ovHtml = ReactDOMServer.renderToStaticMarkup(
                React.createElement(OverviewMod.default, {
                    metrics: { totalConsents: 4, activeConsents: 2, pendingConsents: 1, revokedOrExpiredConsents: 1, healthInfoRequests: 3, receivedRecords: 2, failedOrIncompleteTransfers: 1, retryableReceipts: 1 },
                    overviewData: {
                        kpis: { totalConsents: 4, activeConsents: 2, pendingConsents: 1, revokedOrExpiredConsents: 1, healthInfoRequests: 3, receivedRecords: 2, failedOrIncompleteTransfers: 1, retryableReceipts: 1 },
                        consentStatusCounts: { GRANTED: 2, REQUESTED: 1, REVOKED: 1 },
                        trends: {
                            timeline: [
                                { date: '2026-12-09', consentsRequested: 2, consentsGranted: 1, hiRequests: 1, recordsReceived: 1 },
                                { date: '2026-12-10', consentsRequested: 2, consentsGranted: 1, hiRequests: 2, recordsReceived: 1 },
                            ],
                        },
                        recentActivity: [{ id: 'ev1', kind: 'CONSENT', action: 'Consent GRANTED', status: 'GRANTED', reference: 'cr-1', timestamp: '2026-12-10T10:00:00.000Z' }],
                    },
                    dateRangeFilter: 'week',
                    consents: [{ consentRequestId: 'cr-1', status: 'GRANTED' }],
                    hiRequests: [{ transactionId: 'txn-1', status: 'PARTIAL_RECEIVED', receiptStatus: 'PENDING_RETRY' }],
                    records: [{ _id: 'r1', hiType: 'Prescription', accessible: true, summary: { title: 'Rx Plan' } }],
                    canDecrypt: true,
                    canInitiate: true,
                    fideliusReady: true,
                    formatDateTime: (v) => String(v || '—'),
                    statusBadgeClass: () => 'abdm-m3-badge',
                })
            );
            assert.ok(ovHtml.includes('data-testid="m3-overview-date-bar"'));
            assert.ok(ovHtml.includes('This Week'));
            assert.ok(ovHtml.includes('data-testid="m3-chart-distribution"'));
            assert.ok(ovHtml.includes('data-testid="m3-chart-trends"'));
            assert.ok(ovHtml.includes('<svg'));
            assert.ok(ovHtml.includes('data-testid="m3-pending-actions"'));
            assert.ok(ovHtml.includes('data-testid="m3-recent-activity"'));

            // 2. Clinical timeline extraction uses real bundle dates & counts undated items without inventing dates
            const parsedSample = viewerHelpers.parseFhirBundleForViewer({
                resourceType: 'Bundle',
                type: 'collection',
                entry: [
                    { resource: { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final', effectiveDateTime: '2026-12-01T10:00:00Z', code: { text: 'Lipid Panel' } } },
                    { resource: { resourceType: 'MedicationRequest', id: 'm1', status: 'active', medicationCodeableConcept: { text: 'Metformin 500mg' } } },
                ],
            }, { consentedHiTypes: ['DiagnosticReport', 'Prescription'] });
            const timeline = viewerHelpers.buildClinicalTimeline(parsedSample);
            assert.strictEqual(timeline.events.length, 1);
            assert.strictEqual(timeline.events[0].title, 'Lipid Panel');
            assert.strictEqual(timeline.undatedCount, 1);

            // 3. 8-Stage Fidelius Security Pipeline builder
            const stages = viewerHelpers.deriveSecurityStagesFallback({
                hiDetail: {
                    transactionId: 'txn-sec',
                    status: 'PARTIAL_RECEIVED',
                    receiptStatus: 'PENDING_RETRY',
                    receivedPages: [1],
                    expectedPageCount: 2,
                    stagedPages: [{ pageNumber: 1, decryptionStatus: 'DECRYPTED' }],
                },
                auditEvents: [{ correlation: { transactionId: 'txn-sec' }, action: 'M3_DATA_PUSH_AUTH_FAILED', outcome: 'FAILURE' }],
            });
            assert.strictEqual(stages.length, 8);
            assert.strictEqual(stages.find((s) => s.key === 'SENDER_AUTH')?.status, 'FAILED');
            assert.strictEqual(stages.find((s) => s.key === 'RECEIPT_NOTIFICATION')?.status, 'RETRYING');

            // 4. Modular Panels SSR verification
            const psHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(PatientSearchMod.default, { canInitiate: true, statusBadgeClass: () => 'abdm-m3-badge' }));
            assert.ok(psHtml.includes('data-testid="abdm-hiu-patient-search"'));

            const conHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(ConsentsMod.default, {
                canInitiate: true,
                showCreateForm: true,
                consentForm: { patientId: 'p1', patientAbhaAddress: 'a@sbx', hipId: '', purposeCode: 'CAREMGT', accessMode: 'VIEW', dateFrom: '2026-12-01', dateTo: '2026-12-10', dataEraseAt: '2027-01-01', frequencyUnit: 'DAY', frequencyValue: 1, frequencyRepeats: 1, requesterName: 'Dr. A', requesterRegType: 'REGNO', requesterRegNumber: '123', allowInvoice: false, hiTypes: ['Prescription'] },
                setConsentForm: () => {},
                PURPOSE_OPTIONS: [{ code: 'CAREMGT', label: 'Care Management' }],
                ACCESS_MODES: ['VIEW', 'STORE'],
                FREQUENCY_UNITS: ['DAY'],
                ALL_HI_TYPE_FILTERS: ['Prescription', 'Invoice'],
                CLINICAL_HI_TYPES: ['Prescription'],
                toggleAllowInvoice: () => {},
                toggleHiType: () => {},
                pagedConsents: [],
                formatDateTime: (v) => String(v || '—'),
                statusBadgeClass: () => 'abdm-m3-badge',
            }));
            assert.ok(conHtml.includes('data-testid="abdm-hiu-consents-panel"'));
            assert.ok(conHtml.includes('data-testid="m3-allow-invoice-toggle"'));

            const wfHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(WorkflowMod.default, {
                canInitiate: true,
                fideliusReady: true,
                actionBusy: true,
                hiForm: { consentId: 'c1', hipId: 'HIP-1', dateFrom: '2026-12-01', dateTo: '2026-12-10', requestedHiTypes: ['Prescription'], careContextRefsText: '' },
                setHiForm: () => {},
                ALL_HI_TYPE_FILTERS: ['Prescription', 'DiagnosticReport'],
                artefactByConsentId: new Map(),
                hiRequests: [],
                formatDateTime: (v) => String(v || '—'),
                statusBadgeClass: () => 'abdm-m3-badge',
            }));
            assert.ok(wfHtml.includes('data-testid="abdm-hiu-hi-workflow"'));
            assert.ok(wfHtml.includes('data-testid="m3-hi-requested-types"'));
            assert.ok(wfHtml.includes('disabled'), 'Submit button must lock when actionBusy=true');

            const recPanelHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(RecordsMod.default, {
                canDecrypt: false,
                canPurge: true,
                ALL_HI_TYPE_FILTERS: ['Prescription'],
                pagedRecords: [{ _id: 'rec-1', hiType: 'Prescription', accessible: true, dataEraseAt: '2099-01-01', summary: { title: 'Rx Title' } }],
                artefactByConsentId: new Map(),
                consentMaskedAbhaByPatientId: new Map(),
                canDownloadRecord: () => ({ allowed: false, reason: 'Admin blocked' }),
                formatDateTime: (v) => String(v || '—'),
                statusBadgeClass: () => 'abdm-m3-badge',
            }));
            assert.ok(recPanelHtml.includes('data-testid="abdm-hiu-records-tab"'));
            assert.ok(recPanelHtml.includes('data-testid="abdm-hiu-records-table"'));
            assert.ok(recPanelHtml.includes('Clinical Only'));

            const vwBlockedHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(ViewerWorkspaceMod.default, {
                records: [],
                canDecrypt: false,
                fideliusReady: true,
                formatDateTime: (v) => String(v || '—'),
            }));
            assert.ok(vwBlockedHtml.includes('data-testid="abdm-hiu-viewer-workspace"'));
            assert.ok(vwBlockedHtml.includes('Clinical Decryption Restricted'));

            const monHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(MonitoringMod.default, {
                canInitiate: true,
                fideliusReady: true,
                selectedHiKey: 'txn-1',
                hiDetail: { transactionId: 'txn-1', status: 'RECEIVED', receiptStatus: 'NOT_SENT', securityStages: stages },
                canTriggerCompletionOrRetry: viewerHelpers.canTriggerCompletionOrRetry,
                formatDateTime: (v) => String(v || '—'),
                statusBadgeClass: () => 'abdm-m3-badge',
            }));
            assert.ok(monHtml.includes('data-testid="abdm-hiu-monitoring-panel"'));
            assert.ok(monHtml.includes('data-testid="m3-security-stages-panel"'));
            assert.ok(monHtml.includes('data-testid="abdm-hiu-complete-btn"'));

            const audHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(AuditMod.default, {
                pagedAuditEvents: [{ _id: 'a1', action: 'M3_CONSENT_CREATED', outcome: 'SUCCESS', actorRole: 'doctor', transactionId: 'txn-1' }],
                allFilteredAuditEvents: [],
                formatDateTime: (v) => String(v || '—'),
                statusBadgeClass: () => 'abdm-m3-badge',
            }));
            assert.ok(audHtml.includes('data-testid="abdm-hiu-audit-panel"'));
            assert.ok(audHtml.includes('M3_CONSENT_CREATED'));

            const cfgHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(ConfigMod.default, {
                readiness: { env: 'sandbox', readyForLiveHiuTraffic: false, hiuIdConfigured: true, hiuIdSource: 'tenant', fideliusInteropVerified: true, dataPushAuthConfigured: true, outboundGuardBlocked: true, blockers: ['Sandbox Swagger pending'] },
                isHospitalAdmin: true,
                isPlatformAdmin: false,
            }));
            assert.ok(cfgHtml.includes('data-testid="abdm-hiu-config-panel"'));
            assert.ok(cfgHtml.includes('Sandbox Swagger pending'));

            // 5. All 9 sidebar labels present on full authorized dashboard SSR + API endpoints match + DashboardLayout gating
            globalThis.localStorage = {
                getItem(k) { return k === 'user' ? JSON.stringify({ _id: 'ha1', role: 'hospitaladmin', hospitalId: '65f1a2b3c4d5e6f7a8b9c0d1', name: 'Admin' }) : null; },
            };
            const fullAdminHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: false }));
            for (const label of ['Overview', 'Consent Management', 'Patient Search', 'Health Info Requests', 'Received Records', 'Health Info Viewer', 'Data Exchange Monitor', 'Audit &amp; Readiness', 'Configuration']) {
                assert.ok(fullAdminHtml.includes(label), `Full HIU workspace must include nav item ${label}`);
            }

            const { abdmM3API } = AbdmApiMod;
            const ovApi = await abdmM3API.getOverview({ range: 'month' });
            assert.strictEqual(ovApi.data.url, '/api/abdm/m3/overview');
            const patApi = await abdmM3API.searchPatients({ search: 'Aarav' });
            assert.strictEqual(patApi.data.url, '/api/abdm/m3/patients/search');

            const layoutSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/layouts/DashboardLayout.jsx'), 'utf8');
            assert.ok(layoutSrc.includes("path: '/abdm/hiu'"));
            assert.ok(layoutSrc.includes('if (canAccessHiuMenu)'));
        });

        await runTest('M3G-SA-HA-01', 'Super Admin & Hospital Admin UI removes hardcoded placeholders/false greens and enforces DB facility selection & M3 status gating', async () => {
            const readinessSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/AbdmReadinessPanel.jsx'), 'utf8');
            assert.ok(!readinessSrc.includes('M365_HOSP_1'), 'Must not contain hardcoded sample HIP ID M365_HOSP_1');
            assert.ok(!readinessSrc.includes('IN0810041464'), 'Must not contain hardcoded Pacific sample HIP ID IN0810041464');
            assert.ok(!readinessSrc.includes('IN1234567890'), 'Must not contain placeholder HIP ID IN1234567890');
            assert.ok(!readinessSrc.includes('Single-Instance OK'), 'Must not contain false green Single-Instance OK badge');
            assert.ok(readinessSrc.includes('listBridgeFacilities'), 'Platform mode must fetch facilities from DB');
            assert.ok(readinessSrc.includes('saveHospitalHipMapping'), 'Platform mode must expose separate Save Mapping API action');
            assert.ok(readinessSrc.includes('data-testid="abdm-save-mapping-btn"'));
            assert.ok(readinessSrc.includes('data-testid="abdm-verify-gateway-btn"'));
            assert.ok(readinessSrc.includes('data-testid="abdm-register-hip-btn"'));
            assert.ok(readinessSrc.includes('9 Independent Operational Readiness Checks'));
            assert.ok(readinessSrc.includes('abdm-hospital-readonly-summary'));

            const hiuPageSrc = fs.readFileSync(path.join(CLIENT_SRC, 'pages/abdm/AbdmHiuPage.jsx'), 'utf8');
            assert.ok(!hiuPageSrc.includes('Enter 24-char hospitalId'), 'Must not force raw 24-char ObjectId manual entry');
            assert.ok(hiuPageSrc.includes('listBridgeFacilities'), 'Super Admin HIU page must use dynamic DB facility directory');

            const dashSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
            assert.ok(dashSrc.includes('abdmM3API.getStatus'));
            assert.ok(dashSrc.includes('data-testid="abdm-m3-disabled-card"'));
            assert.ok(dashSrc.includes('data-testid="m3-platform-select-prompt"'));

            const { abdmM3API, abdmPhase3API } = AbdmApiMod;
            const statusApi = await abdmM3API.getStatus({});
            assert.strictEqual(statusApi.data.url, '/api/abdm/m3/status');
            const facApi = await abdmPhase3API.listBridgeFacilities({});
            assert.strictEqual(facApi.data.url, '/api/abdm/bridge/facilities');

            // Super Admin without selected hospital shows prompt (no 0 KPI fake cards)
            globalThis.localStorage = {
                getItem(k) { return k === 'user' ? JSON.stringify({ _id: 'sa1', role: 'superadmin', name: 'Super Admin' }) : null; },
            };
            const saNoFacHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashboardMod.default, { compact: false }));
            assert.ok(saNoFacHtml.includes('data-testid="m3-platform-select-prompt"'));
            assert.ok(!saNoFacHtml.includes('data-testid="abdm-hiu-overview"'));
        });

        await runTest('M3G-DEMO-UX-01', 'Scan & Share Sandbox QR guidance + HI prefill sub-minute from clamp + consent list lifecycle timestamps', async () => {
            const scanShareSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/ScanShareDashboard.jsx'), 'utf8');
            assert.ok(scanShareSrc.includes("setCounterId('OPD1')"), 'ScanShareDashboard must offer alphanumeric OPD1 quick preset');
            assert.ok(scanShareSrc.includes('Copy QR URL'), 'ScanShareDashboard must expose Copy QR URL button');
            assert.ok(scanShareSrc.includes('phrsbx.abdm.gov.in'), 'ScanShareDashboard must warn about Sandbox PHR vs Play Store Aarogya Setu');

            const dashSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/m3/AbdmHiuDashboard.jsx'), 'utf8');
            assert.ok(dashSrc.includes('roundUpMinute = false'), 'toDateTimeLocalValue must support sub-minute roundUpMinute for lower date bounds');
            assert.ok(dashSrc.includes('prefillFrom'), 'prefillHealthInfoFormFromArtefact must safely clamp rounded dateFrom');

            const wfSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/m3/AbdmHiuRequestWorkflowPanel.jsx'), 'utf8');
            assert.ok(wfSrc.includes('roundUpMinute: true'), 'Workflow panel minDateBound must ceil sub-minute seconds cleanly');

            const consentsPanelSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/abdm/m3/AbdmHiuConsentsPanel.jsx'), 'utf8');
            assert.ok(consentsPanelSrc.includes('Revoked: ${formatDateTime(c.revokedAt)}'), 'Consent list card must display revokedAt timestamp');
            assert.ok(consentsPanelSrc.includes('Expired: ${formatDateTime(c.expiredAt)}'), 'Consent list card must display expiredAt timestamp');
        });
    } finally {
        delete globalThis.__M3G_MOCK_AUTH__;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    console.log('\n---------------------------------------------------------------------');
    console.log(`M3-G Frontend Verification Summary: ${passed} PASS, ${failed} FAIL, 0 SKIPPED`);
    console.log('---------------------------------------------------------------------\n');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
