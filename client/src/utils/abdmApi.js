import apiClient, { abdmAPI, patientApiClient } from './api';

async function decodeBlobError(err, requestOpts = {}) {
    try {
        const blob = err?.response?.data;
        if (blob && typeof Blob !== 'undefined' && blob instanceof Blob && blob.size > 0) {
            const text = await blob.text();
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object') {
                err.parsedMessage = parsed.message || parsed.error || '';
                err.parsedCode = parsed.code || '';
                err.parsedSessionExpired = Boolean(parsed.sessionExpired);
            }
        }
    } catch {
        // Non-JSON error blob; keep default axios error message
    }

    // Mirror api.js 401 session expiration cleanup ONLY when true HMS JWT/session failure occurs on blob response
    if (err?.response?.status === 401 && requestOpts?.authScope !== 'patient') {
        const msg = String(err.parsedMessage || '').toLowerCase();
        const isTrueHmsSessionError = err.parsedSessionExpired ||
            msg.includes('jwt expired') ||
            msg.includes('invalid token') ||
            msg.includes('no token provided') ||
            msg.includes('revoked') ||
            msg.includes('invalidated') ||
            msg.includes('demo session expired');

        if (isTrueHmsSessionError && typeof window !== 'undefined') {
            localStorage.removeItem('token');
            localStorage.removeItem('user');
            if (err.parsedSessionExpired) {
                sessionStorage.setItem('sessionExpiredMessage', err.parsedMessage || 'Your session has expired. Please login again.');
            }
            const host = window.location.hostname.toLowerCase();
            if (host.startsWith('admin.')) {
                if (!window.location.pathname.includes('/supremeadmin')) window.location.href = '/supremeadmin';
            } else if (!window.location.pathname.includes('/login')) {
                window.location.href = '/login';
            }
        }
    }
    return err;
}

function getAbdmHttpClient(requestOpts = {}) {
    if (requestOpts && requestOpts.authScope === 'patient' && patientApiClient) {
        return patientApiClient;
    }
    return apiClient;
}

async function fetchMediaBlob(url, requestOpts = {}) {
    try {
        return (await getAbdmHttpClient(requestOpts).get(url, { responseType: 'blob' })).data;
    } catch (err) {
        throw await decodeBlobError(err, requestOpts);
    }
}

/**
 * Extended ABDM HIE-CM v3 Milestone 1 API client (Phase 3 workflows).
 * Kept separate from protected client/src/utils/api.js while reusing shared apiClient + patientApiClient + abdmAPI.
 */
export const abdmPhase3API = {
    // Existing Phase 1/2 endpoints via shared abdmAPI (or patientApiClient when authScope === 'patient')
    getStatus: async (patientId, requestOpts = {}) =>
        requestOpts?.authScope === 'patient'
            ? (await getAbdmHttpClient(requestOpts).get(`/api/abdm/abha/status/${patientId}`)).data
            : abdmAPI.getStatus(patientId),
    startLink: async (data, requestOpts = {}) =>
        requestOpts?.authScope === 'patient'
            ? (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/link/start', data)).data
            : abdmAPI.startLink(data),
    verifyLink: async (data, requestOpts = {}) =>
        requestOpts?.authScope === 'patient'
            ? (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/link/verify', data)).data
            : abdmAPI.verifyLink(data),
    startCreate: async (data, requestOpts = {}) =>
        requestOpts?.authScope === 'patient'
            ? (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/start', data)).data
            : abdmAPI.startCreate(data),
    verifyCreate: async (data, requestOpts = {}) =>
        requestOpts?.authScope === 'patient'
            ? (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/verify', data)).data
            : abdmAPI.verifyCreate(data),

    // Consent v1.4
    getConsentTemplate: async (language = 'en', requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).get('/api/abdm/abha/consent-template', { params: { language } })).data,
    recordConsent: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/consent', data)).data,
    getConsentHistory: async (patientId, purpose = '', requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).get(`/api/abdm/abha/consent/history/${patientId}`, { params: purpose ? { purpose } : {} })).data,
    withdrawConsent: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/consent/withdraw', data)).data,

    // OTP Resends for Link & Create
    resendLink: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/link/resend', data)).data,
    resendCreate: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/resend', data)).data,

    // B1 Post-Create: Secondary Mobile, Email, Suggestions, Custom ABHA Address
    startCreateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/mobile/start', data)).data,
    resendCreateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/mobile/resend', data)).data,
    verifyCreateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/mobile/verify', data)).data,
    startCreateEmail: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/email/start', data)).data,
    resendCreateEmail: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/email/resend', data)).data,
    verifyCreateEmail: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/email/verify', data)).data,
    getCreateSuggestions: async (patientId, txnId, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).get(`/api/abdm/abha/create/suggestions/${patientId}`, { params: txnId ? { txnId } : {} })).data,
    createAbhaAddress: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/create/abha-address', data)).data,

    // B3 Link via ABHA Address (PHR Login)
    searchAddress: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/address/search', data)).data,
    startAddress: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/address/start', data)).data,
    resendAddress: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/address/resend', data)).data,
    verifyAddress: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/address/verify', data)).data,

    // B4 Find / Recover ABHA by Mobile
    searchMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/find-mobile/search', data)).data,
    startFindMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/find-mobile/start', data)).data,
    resendFindMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/find-mobile/resend', data)).data,
    verifyFindMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/find-mobile/verify', data)).data,

    // B5 Verify via Aadhaar (Existing check + ABDM-1114 Create fallback)
    startAadhaarLogin: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/aadhaar-login/start', data)).data,
    resendAadhaarLogin: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/aadhaar-login/resend', data)).data,
    verifyAadhaarLogin: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/aadhaar-login/verify', data)).data,

    // Verified Actions: Live Profile, Card, QR, Update Mobile, Lookup, Unlink
    getProfile: async (patientId, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).get(`/api/abdm/abha/profile/${patientId}`)).data,
    fetchAbhaCardBlob: (patientId, requestOpts = {}) => {
        const formatQuery = requestOpts?.format ? `?format=${encodeURIComponent(requestOpts.format)}` : '';
        return fetchMediaBlob(`/api/abdm/abha/card/${patientId}${formatQuery}`, requestOpts);
    },
    fetchAbhaQrBlob: (patientId, requestOpts = {}) => fetchMediaBlob(`/api/abdm/abha/qr/${patientId}`, requestOpts),
    startUpdateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/profile/update-mobile/start', data)).data,
    resendUpdateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/profile/update-mobile/resend', data)).data,
    verifyUpdateMobile: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/profile/update-mobile/verify', data)).data,
    lookupPatient: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/lookup', data)).data,
    unlinkAbha: async (data, requestOpts = {}) =>
        (await getAbdmHttpClient(requestOpts).post('/api/abdm/abha/unlink', data)).data,

    // Phase 4: Pre-Registration ABHA Screening & Verification
    startPreReg: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/start', data)).data,
    resendPreReg: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/resend', data)).data,
    verifyPreReg: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/verify', data)).data,
    getPreRegSuggestions: async (sessionId, txnId = '') =>
        (await apiClient.get('/api/abdm/abha/pre-reg/suggestions', { params: { sessionId, ...(txnId ? { txnId } : {}) } })).data,
    createPreRegAbhaAddress: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/abha-address', data)).data,
    startPreRegMobile: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/mobile/start', data)).data,
    verifyPreRegMobile: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/mobile/verify', data)).data,
    startPreRegEmail: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/email/start', data)).data,
    verifyPreRegEmail: async (data) =>
        (await apiClient.post('/api/abdm/abha/pre-reg/email/verify', data)).data,
    fetchPreRegCardBlob: (sessionId, format = 'auto') =>
        fetchMediaBlob(`/api/abdm/abha/pre-reg/card/${encodeURIComponent(sessionId)}?format=${encodeURIComponent(format)}`),
    fetchPreRegQrBlob: (sessionId) =>
        fetchMediaBlob(`/api/abdm/abha/pre-reg/qr/${encodeURIComponent(sessionId)}`),

    // Phase 4: Identity Manual Review & Mapping Audit
    auditMappings: async () =>
        (await apiClient.get('/api/abdm/abha/audit-mappings')).data,
    listReviews: async (status = 'PENDING_REVIEW') =>
        (await apiClient.get('/api/abdm/abha/reviews', { params: { status } })).data,
    resolveReview: async (reviewId, data) =>
        (await apiClient.post(`/api/abdm/abha/reviews/${reviewId}/resolve`, data)).data,

    // Phase 4: Scan & Share Counter Dashboard
    getScanShareStatus: async (counterId = 'OPD-COUNTER-1') =>
        (await apiClient.get('/api/abdm/scan-share/status', { params: { counterId } })).data,
    saveScanShareCounter: async (data) =>
        (await apiClient.post('/api/abdm/scan-share/counters', data)).data,
    deleteScanShareCounter: async (counterId) =>
        (await apiClient.delete(`/api/abdm/scan-share/counters/${encodeURIComponent(counterId)}`)).data,
    searchScanSharePatients: async (q) =>
        (await apiClient.get('/api/abdm/scan-share/patients/search', { params: { q } })).data,
    getScanShareQueue: async (status = 'ALL') =>
        (await apiClient.get('/api/abdm/scan-share/queue', { params: { status } })).data,
    acceptScanShareItem: async (id, data) =>
        (await apiClient.post(`/api/abdm/scan-share/queue/${id}/accept`, data)).data,
    rejectScanShareItem: async (id, data) =>
        (await apiClient.post(`/api/abdm/scan-share/queue/${id}/reject`, data)).data,
    retryScanShareItem: async (id) =>
        (await apiClient.post(`/api/abdm/scan-share/queue/${id}/retry`)).data,

    // Phase 5: Bridge & Operational Readiness Dashboard
    getPlatformBridgeConfig: async (params = {}) =>
        (await apiClient.get('/api/abdm/bridge/config', { params })).data,
    getPlatformReadiness: async (params = {}) =>
        (await apiClient.get('/api/abdm/bridge/readiness', { params })).data,
    listBridgeFacilities: async (params = {}) =>
        (await apiClient.get('/api/abdm/bridge/facilities', { params })).data,
    getPlatformHospitalBridgeStatus: async (hospitalId) =>
        (await apiClient.get(`/api/abdm/bridge/hospitals/${hospitalId}/status`)).data,
    registerBridgeUrl: async (data = {}) =>
        (await apiClient.patch('/api/abdm/bridge/url', data)).data,
    probeBridgeUrl: async () =>
        (await apiClient.get('/api/abdm/bridge/probe')).data,
    verifyBridgeServices: async () =>
        (await apiClient.get('/api/abdm/bridge/verify')).data,
    saveHospitalHipMapping: async (hospitalId, data) =>
        (await apiClient.put(`/api/abdm/bridge/hospitals/${hospitalId}/mapping`, data)).data,
    registerHospitalHip: async (hospitalId, data) =>
        (await apiClient.put(`/api/abdm/bridge/hospitals/${hospitalId}/hip`, data)).data,
    verifyHospitalHip: async (hospitalId) =>
        (await apiClient.post(`/api/abdm/bridge/hospitals/${hospitalId}/verify`)).data,
    getFacilityBridgeStatus: async () =>
        (await apiClient.get('/api/abdm/bridge/hospital')).data,
    getPlatformMonitoring: async (params = {}) =>
        (await apiClient.get('/api/abdm/bridge/monitoring', { params })).data,
    getInternalAbdmHealth: async () =>
        (await apiClient.get('/api/abdm/bridge/health')).data,
    getFacilityMonitoring: async () =>
        (await apiClient.get('/api/abdm/bridge/hospital/monitoring')).data,
};

function getM3HttpClient(requestOpts = {}) {
    if (requestOpts && requestOpts.authScope === 'patient' && patientApiClient) {
        return patientApiClient;
    }
    return apiClient;
}

export const abdmM3API = {
    getStatus: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/status', { params })).data,
    getReadiness: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/readiness', { params })).data,
    listConsents: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/consents', { params })).data,
    createConsent: async (data = {}, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post('/api/abdm/m3/consents', data, { params })).data,
    getConsentDetail: async (consentRequestId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get(`/api/abdm/m3/consents/${encodeURIComponent(consentRequestId)}`, { params })).data,
    syncConsentStatus: async (consentRequestId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post(`/api/abdm/m3/consents/${encodeURIComponent(consentRequestId)}/sync`, {}, { params })).data,
    fetchArtefact: async (consentId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post(`/api/abdm/m3/artefacts/${encodeURIComponent(consentId)}/fetch`, {}, { params })).data,
    listHealthInfoRequests: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/health-info/requests', { params })).data,
    requestHealthInfo: async (data = {}, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post('/api/abdm/m3/health-info/request', data, { params })).data,
    getHealthInfoRequestDetail: async (requestId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get(`/api/abdm/m3/health-info/requests/${encodeURIComponent(requestId)}`, { params })).data,
    prepareReceipt: async (transactionId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post(`/api/abdm/m3/health-info/requests/${encodeURIComponent(transactionId)}/receipt-prepare`, {}, { params })).data,
    completeHealthInfoTransfer: async (transactionId, data = {}, params = {}, requestOpts = {}) => {
        const body = {};
        if (data && typeof data === 'object' && typeof data.correlationId === 'string' && data.correlationId.trim()) {
            body.correlationId = data.correlationId.trim();
        }
        return (await getM3HttpClient(requestOpts).post(`/api/abdm/m3/health-info/requests/${encodeURIComponent(transactionId)}/complete`, body, { params })).data;
    },
    listRecords: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/records', { params })).data,
    getRecordDetail: async (recordId, params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get(`/api/abdm/m3/records/${encodeURIComponent(recordId)}`, { params })).data,
    purgeExpiredRecords: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).post('/api/abdm/m3/records/purge-expired', {}, { params })).data,
    listAuditEvents: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/audit-events', { params })).data,
    getOverview: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/overview', { params })).data,
    searchPatients: async (params = {}, requestOpts = {}) =>
        (await getM3HttpClient(requestOpts).get('/api/abdm/m3/patients/search', { params })).data,
};

export { abdmAPI };
export default abdmPhase3API;
