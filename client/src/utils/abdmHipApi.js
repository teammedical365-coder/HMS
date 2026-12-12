import apiClient from './api';
import { formatHipApiError } from './abdmAccess';

export { formatHipApiError };

const BASE = '/api/abdm/hip';

export const getPatientCareContexts = async (patientId, { patientModel = 'User' } = {}) => {
    const res = await apiClient.get(`${BASE}/patients/${patientId}/care-contexts`, {
        params: { patientModel },
    });
    return res.data;
};

export const getPatientSourceRecords = async (
    patientId,
    { patientModel = 'User', sourceModel = 'Appointment', sourceDb = 'master' } = {}
) => {
    const res = await apiClient.get(`${BASE}/patients/${patientId}/source-records`, {
        params: { patientModel, sourceModel, sourceDb },
    });
    return res.data;
};

export const createCareContext = async (payload) => {
    const res = await apiClient.post(`${BASE}/care-contexts`, payload);
    return res.data;
};

export const getPatientLinkTokenStatus = async (patientId, { patientModel = 'User' } = {}) => {
    const res = await apiClient.get(`${BASE}/patients/${patientId}/link-token/status`, {
        params: { patientModel },
    });
    return res.data;
};

export const generatePatientLinkToken = async (
    patientId,
    { patientModel = 'User', forceRefresh = false } = {}
) => {
    const res = await apiClient.post(`${BASE}/patients/${patientId}/link-token/generate`, {
        patientModel,
        forceRefresh,
    });
    return res.data;
};

export const linkPatientCareContexts = async (
    patientId,
    { patientModel = 'User', careContextRefs } = {}
) => {
    const body = { patientModel };
    if (Array.isArray(careContextRefs) && careContextRefs.length > 0) {
        body.careContextRefs = careContextRefs;
    }
    const res = await apiClient.post(`${BASE}/patients/${patientId}/care-contexts/link`, body);
    return res.data;
};

export const notifyCareContextUpdated = async (referenceNumber, payload = {}) => {
    const res = await apiClient.post(
        `${BASE}/care-contexts/${encodeURIComponent(referenceNumber)}/notify`,
        payload
    );
    return res.data;
};

export const sendPatientSmsDeepLink = async (
    patientId,
    { patientModel = 'User', careContextInfo, phoneNo } = {}
) => {
    const body = {
        patientModel,
        careContextInfo,
    };
    if (phoneNo && String(phoneNo).trim()) {
        body.phoneNo = String(phoneNo).trim();
    }
    const res = await apiClient.post(`${BASE}/patients/${patientId}/sms-notify`, body);
    return res.data;
};

export const getPatientSmsNotifications = async (patientId, { patientModel = 'User', limit = 25 } = {}) => {
    const res = await apiClient.get(`${BASE}/patients/${patientId}/sms-notifications`, {
        params: { patientModel, limit },
    });
    return res.data;
};

export const addPatientClinicalRecord = async (patientId, payload = {}) => {
    const res = await apiClient.post(`${BASE}/patients/${patientId}/clinical-records`, payload);
    return res.data;
};

export const previewCareContextFhir = async (
    patientId,
    referenceNumber,
    { patientModel = 'User' } = {}
) => {
    const res = await apiClient.get(
        `${BASE}/patients/${patientId}/fhir-preview/${encodeURIComponent(referenceNumber)}`,
        { params: { patientModel } }
    );
    return res.data;
};

export const listHipConsents = async (params = {}) => {
    const res = await apiClient.get(`${BASE}/consents`, { params });
    return res.data;
};

export const listHipDataTransfers = async (params = {}) => {
    const res = await apiClient.get(`${BASE}/data-transfers`, { params });
    return res.data;
};

export const retryHipDataTransfer = async (transactionId) => {
    const res = await apiClient.post(
        `${BASE}/data-transfers/${encodeURIComponent(transactionId)}/retry`
    );
    return res.data;
};
