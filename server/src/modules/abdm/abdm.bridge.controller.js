'use strict';
const svc = require('./abdm.bridge.service');

const fail = (res, err) => {
    const body = { success: false, message: err.message || 'ABDM bridge request failed' };
    if (err && err.code) body.code = err.code;
    if (err && err.abdmCode) body.abdmCode = err.abdmCode;
    if (err && err.gatewayStatus !== undefined) body.gatewayStatus = err.gatewayStatus;
    if (err && err.gatewayResponse !== undefined) body.gatewayResponse = err.gatewayResponse;
    if (err && err.hipId !== undefined) body.hipId = err.hipId;
    if (err && err.hiuId !== undefined) body.hiuId = err.hiuId;
    if (err && err.mappingPreserved) body.mappingPreserved = true;
    return res.status(err.status || 500).json(body);
};

function buildActorMeta(user) {
    if (!user) return { actorRole: 'superadmin', actorName: null, actorEmail: null };
    const actorRole = ((user._roleData && user._roleData.name) || user.role) || 'superadmin';
    const actorName = String(user.name || user.fullName || user.email || '').trim() || null;
    const actorEmail = String(user.email || '').trim() || null;
    return { actorRole, actorName, actorEmail };
}

exports.getConfig = async (req, res) => { try { res.json(await svc.getBridgeConfig({ hospitalId: req.query?.hospitalId || null })); } catch (e) { fail(res, e); } };
exports.getReadiness = async (req, res) => { try { res.json(await svc.getPlatformReadiness({ hospitalId: req.query?.hospitalId || null })); } catch (e) { fail(res, e); } };
exports.listFacilities = async (req, res) => {
    try {
        res.json(await svc.listBridgeFacilities({
            search: req.query?.search,
            clinicType: req.query?.clinicType,
            registrationStatus: req.query?.registrationStatus,
            includeInactive: req.query?.includeInactive === 'true',
            limit: req.query?.limit,
        }));
    } catch (e) { fail(res, e); }
};
exports.getHospitalStatusForPlatform = async (req, res) => {
    try {
        res.json(await svc.getHospitalStatus(req.params.hospitalId));
    } catch (e) { fail(res, e); }
};

// The URL is taken ONLY from ABDM_BRIDGE_URL. Any body value is ignored on purpose.
exports.registerUrl = async (req, res) => {
    try {
        res.json(await svc.registerBridgeUrl({ userId: req.user && req.user._id, skipProbe: req.body && req.body.skipProbe === true }));
    } catch (e) { fail(res, e); }
};

exports.verify = async (req, res) => { try { res.json(await svc.verifyServices()); } catch (e) { fail(res, e); } };

exports.probe = async (req, res) => {
    try {
        const url = svc.validateBridgeUrl(require('./abdm.config').bridgeUrl);
        res.json({ success: true, bridgeUrl: url, probe: await svc.probeBridge(url) });
    } catch (e) { fail(res, e); }
};

exports.saveHospitalMapping = async (req, res) => {
    try {
        res.json(await svc.saveHospitalHipMapping(
            req.params.hospitalId,
            req.body || {},
            req.user && req.user._id,
            buildActorMeta(req.user)
        ));
    } catch (e) { fail(res, e); }
};

exports.registerHospital = async (req, res) => {
    try {
        res.json(await svc.registerHospitalHip(
            req.params.hospitalId,
            req.body || {},
            req.user && req.user._id,
            buildActorMeta(req.user)
        ));
    } catch (e) { fail(res, e); }
};

exports.verifyHospital = async (req, res) => {
    try {
        res.json(await svc.verifyHospitalHip(
            req.params.hospitalId,
            req.user && req.user._id,
            buildActorMeta(req.user)
        ));
    } catch (e) { fail(res, e); }
};

// Hospital admins may only READ their own hospital's status & tenant-scoped monitoring
exports.ownHospitalStatus = async (req, res) => {
    try {
        if (!req.user || !req.user.hospitalId) return res.status(400).json({ success: false, message: 'No hospital on this account' });
        res.json(await svc.getHospitalStatus(req.user.hospitalId));
    } catch (e) { fail(res, e); }
};

exports.ownHospitalMonitoring = async (req, res) => {
    try {
        if (!req.user || !req.user.hospitalId) return res.status(400).json({ success: false, message: 'No hospital on this account' });
        res.json(await svc.getHospitalMonitoring(req.user.hospitalId));
    } catch (e) { fail(res, e); }
};

exports.getMonitoring = async (req, res) => {
    try {
        res.json(await svc.getPlatformMonitoring({ hospitalId: req.query?.hospitalId || null }));
    } catch (e) { fail(res, e); }
};

exports.getInternalHealth = async (req, res) => {
    try {
        const health = await svc.getInternalAbdmHealth();
        res.status(health.localProcessHealth?.mongoConnected === false ? 503 : 200).json(health);
    } catch (e) { fail(res, e); }
};
