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
                        FiCalendar, FiPackage, FiArrowRight, FiArrowLeft, FiXCircle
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
                        listConsents: async () => ({ data: { requests: [], artefacts: [] } }),
                        listHealthInfoRequests: async () => ({ data: { requests: [] } }),
                        listRecords: async () => ({ data: { records: [] } }),
                        listAuditEvents: async () => ({ data: { events: [] } }),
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
