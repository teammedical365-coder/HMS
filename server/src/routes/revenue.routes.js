const express = require('express');
const router = express.Router();
const Hospital = require('../models/hospital.model');
const ClinicSubscription = require('../models/clinicSubscription.model');
const Appointment = require('../models/appointment.model');
const PaymentTransaction = require('../models/paymentTransaction.model');
const PharmacyOrder = require('../models/pharmacyOrder.model');
const LabReport = require('../models/labReport.model');
const User = require('../models/user.model');
const ClinicPatient = require('../models/clinicPatient.model');
const { verifyToken } = require('../middleware/auth.middleware');

const verifyCentralAdmin = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const role = req.user.role;
            if (role === 'centraladmin' || role === 'superadmin') return next();
            return res.status(403).json({ success: false, message: 'Central Admin access required' });
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

// ─────────────────────────────────────────────────────────
// GET /api/revenue/system
// System-wide revenue analytics for central admin
// ─────────────────────────────────────────────────────────
router.get('/system', verifyCentralAdmin, async (req, res) => {
    try {
        const now = new Date();
        const currentMonth = now.getMonth() + 1;
        const currentYear = now.getFullYear();
        const queryStartDate = new Date(currentYear, currentMonth - 13, 1);

        // All hospitals/clinics
        const hospitals = await Hospital.find({ isActive: true })
            .select('name clinicType revenueModel revenueConfig subscription createdAt')
            .lean();

        const activeHospitalIds = hospitals.map(h => h._id);

        // Group by revenue model
        const byModel = { per_patient: [], fixed_monthly: [], per_login: [] };
        for (const h of hospitals) {
            const m = h.revenueModel || 'per_patient';
            if (!byModel[m]) byModel[m] = [];
            byModel[m].push(h);
        }

        const startYear = currentYear - 2;

        // Fetch SaaS subscription records + per-entity operational revenue & patient counts in parallel
        const [
            allHistoricalSubs,
            userPatientCounts,
            clinicPatientCounts,
            appointmentRevenueAgg,
            paymentTxnRevenueAgg,
            pharmacyRevenueAgg,
            labRevenueAgg,
        ] = await Promise.all([
            ClinicSubscription.aggregate([
                { $match: { clinicId: { $in: activeHospitalIds }, year: { $gte: startYear } } },
                { $group: {
                    _id: { h: '$clinicId', y: '$year', m: '$month' },
                    totalAmount: { $sum: { $ifNull: ['$totalAmount', 0] } },
                } },
            ]).catch(() => []),
            User.aggregate([
                { $match: { hospitalId: { $in: activeHospitalIds }, role: 'patient', createdAt: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$hospitalId', y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    count: { $sum: 1 },
                } },
            ]).catch(() => []),
            ClinicPatient.aggregate([
                { $match: { clinicId: { $in: activeHospitalIds }, createdAt: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$clinicId', y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    count: { $sum: 1 },
                } },
            ]).catch(() => []),
            Appointment.aggregate([
                { $match: { hospitalId: { $in: activeHospitalIds }, $or: [{ paymentStatus: { $regex: /^paid$/i } }, { amount: { $gt: 0 } }] } },
                { $addFields: { effDate: { $ifNull: ['$createdAt', '$appointmentDate'] } } },
                { $match: { effDate: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$hospitalId', y: { $year: '$effDate' }, m: { $month: '$effDate' } },
                    amount: { $sum: { $ifNull: ['$amount', 0] } },
                } },
            ]).catch(() => []),
            PaymentTransaction.aggregate([
                { $match: { hospitalId: { $in: activeHospitalIds }, paymentStatus: { $regex: /^paid$/i }, createdAt: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$hospitalId', y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    amount: { $sum: { $ifNull: ['$amount', 0] } },
                } },
            ]).catch(() => []),
            PharmacyOrder.aggregate([
                { $match: { hospitalId: { $in: activeHospitalIds }, paymentStatus: { $regex: /^paid$/i }, createdAt: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$hospitalId', y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    amount: { $sum: { $ifNull: ['$totalAmount', { $ifNull: ['$amount', 0] }] } },
                } },
            ]).catch(() => []),
            LabReport.aggregate([
                { $match: { hospitalId: { $in: activeHospitalIds }, paymentStatus: { $regex: /^paid$/i }, amount: { $gt: 0 }, createdAt: { $gte: queryStartDate } } },
                { $group: {
                    _id: { h: '$hospitalId', y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    amount: { $sum: { $ifNull: ['$amount', 0] } },
                } },
            ]).catch(() => []),
        ]);

        const toLookupMap = (rows, field) => {
            const map = new Map();
            for (const row of rows || []) {
                if (!row?._id?.h || !row._id.y || !row._id.m) continue;
                map.set(`${String(row._id.h)}:${row._id.y}-${row._id.m}`, row[field] || 0);
            }
            return map;
        };

        const subMap = toLookupMap(allHistoricalSubs, 'totalAmount');
        const userPatientMap = toLookupMap(userPatientCounts, 'count');
        const clinicPatientMap = toLookupMap(clinicPatientCounts, 'count');
        const apptMap = toLookupMap(appointmentRevenueAgg, 'amount');
        const ptMap = toLookupMap(paymentTxnRevenueAgg, 'amount');
        const pharmMap = toLookupMap(pharmacyRevenueAgg, 'amount');
        const labMap = toLookupMap(labRevenueAgg, 'amount');

        const getHospitalMonthRevenue = (hospital, y, m) => {
            const model = hospital.revenueModel || 'per_patient';
            const hId = String(hospital._id);
            const hmKey = `${hId}:${y}-${m}`;

            if (model === 'fixed_monthly') {
                return hospital.revenueConfig?.monthlyFee || 0;
            }
            if (model === 'per_patient') {
                const subAmt = subMap.get(hmKey) || 0;
                const rate = hospital.subscription?.ratePerPatient || 0;
                const newPatients = (userPatientMap.get(hmKey) || 0) + (clinicPatientMap.get(hmKey) || 0);
                const saasAmt = Math.max(subAmt, newPatients * rate);
                if (saasAmt > 0) return saasAmt;

                // Fallback to actual collected entity billing when SaaS per-patient fee is not configured yet
                return (
                    Math.max(apptMap.get(hmKey) || 0, ptMap.get(hmKey) || 0) +
                    (pharmMap.get(hmKey) || 0) +
                    (labMap.get(hmKey) || 0)
                );
            }
            return 0;
        };

        const computeMonthTotalsByModel = (y, m) => {
            let perPatient = 0;
            let fixedMonthly = 0;
            let perLogin = 0;
            for (const h of hospitals) {
                const model = h.revenueModel || 'per_patient';
                const amt = getHospitalMonthRevenue(h, y, m);
                if (model === 'per_patient') perPatient += amt;
                else if (model === 'fixed_monthly') fixedMonthly += amt;
                else if (model === 'per_login') perLogin += amt;
            }
            return { perPatient, fixedMonthly, perLogin, total: perPatient + fixedMonthly + perLogin };
        };

        // ── Current month revenue per model ──────────────────────────────────
        const curTotals = computeMonthTotalsByModel(currentYear, currentMonth);
        const perPatientRevenue = curTotals.perPatient;
        const fixedMonthlyRevenue = curTotals.fixedMonthly;
        const perLoginRevenue = curTotals.perLogin;
        const totalCurrentMonth = curTotals.total;

        // ── Last 12 months breakdown ─────────────────────────────────────────
        const monthlyBreakdown = [];
        for (let i = 11; i >= 0; i--) {
            const d = new Date(currentYear, currentMonth - 1 - i, 1);
            const m = d.getMonth() + 1;
            const y = d.getFullYear();
            const totals = computeMonthTotalsByModel(y, m);

            monthlyBreakdown.push({
                month: m,
                year: y,
                label: d.toLocaleString('default', { month: 'short' }) + ' ' + String(y).slice(2),
                perPatient: totals.perPatient,
                fixedMonthly: totals.fixedMonthly,
                perLogin: totals.perLogin,
                total: totals.total,
            });
        }

        // ── Quarterly summary (last 4 quarters) ──────────────────────────────
        const quarterlyBreakdown = [];
        for (let q = 3; q >= 0; q--) {
            const endMonthOffset = -q * 3;
            const endDate = new Date(currentYear, currentMonth - 1 + endMonthOffset, 1);
            const quarterLabel = `Q${Math.ceil((endDate.getMonth() + 1) / 3)} ${endDate.getFullYear()}`;

            let qTotal = 0;
            for (let mOff = 2; mOff >= 0; mOff--) {
                const md = new Date(endDate.getFullYear(), endDate.getMonth() - mOff, 1);
                const mm = md.getMonth() + 1;
                const yy = md.getFullYear();
                qTotal += computeMonthTotalsByModel(yy, mm).total;
            }
            quarterlyBreakdown.push({ label: quarterLabel, total: qTotal });
        }

        // ── Hospital list with computed charges ───────────────────────────────
        const hospitalDetails = hospitals.map(h => {
            const model = h.revenueModel || 'per_patient';
            const currentCharge = getHospitalMonthRevenue(h, currentYear, currentMonth);
            let rateLabel = '';

            if (model === 'per_patient') {
                const rate = h.subscription?.ratePerPatient || 0;
                rateLabel = rate > 0 ? `₹${rate}/patient` : (currentCharge > 0 ? 'Operational Billing' : '₹0/patient');
            } else if (model === 'fixed_monthly') {
                rateLabel = `₹${h.revenueConfig?.monthlyFee || 0}/month`;
            } else if (model === 'per_login') {
                rateLabel = `₹${h.revenueConfig?.ratePerLogin || 0}/login`;
            }

            return {
                _id: h._id,
                name: h.name,
                clinicType: h.clinicType,
                revenueModel: model,
                rateLabel,
                currentCharge,
                ratePerPatient: h.subscription?.ratePerPatient || 0,
                monthlyFee: h.revenueConfig?.monthlyFee || 0,
                ratePerLogin: h.revenueConfig?.ratePerLogin || 0,
                billingCycle: h.revenueConfig?.billingCycle || 'monthly',
                createdAt: h.createdAt,
            };
        });

        res.json({
            success: true,
            summary: {
                totalEntities: hospitals.length,
                totalCurrentMonthRevenue: totalCurrentMonth,
                perPatient: {
                    count: byModel.per_patient.length,
                    currentMonthRevenue: perPatientRevenue,
                    label: 'Model B — Per Patient',
                },
                fixedMonthly: {
                    count: byModel.fixed_monthly.length,
                    currentMonthRevenue: fixedMonthlyRevenue,
                    label: 'Model A — Fixed Monthly',
                },
                perLogin: {
                    count: byModel.per_login.length,
                    currentMonthRevenue: perLoginRevenue,
                    label: 'Model C — Per Login',
                },
            },
            monthlyBreakdown,
            quarterlyBreakdown,
            hospitals: hospitalDetails,
        });
    } catch (err) {
        console.error('Revenue system analytics error:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ─────────────────────────────────────────────────────────
// PUT /api/revenue/hospital/:id
// Set revenue model + config for a hospital/clinic
// ─────────────────────────────────────────────────────────
router.put('/hospital/:id', verifyCentralAdmin, async (req, res) => {
    try {
        const { revenueModel, ratePerPatient, monthlyFee, ratePerLogin, billingCycle } = req.body;

        const update = {};
        if (revenueModel) update.revenueModel = revenueModel;
        if (monthlyFee !== undefined) update['revenueConfig.monthlyFee'] = Number(monthlyFee) || 0;
        if (ratePerLogin !== undefined) update['revenueConfig.ratePerLogin'] = Number(ratePerLogin) || 0;
        if (billingCycle) update['revenueConfig.billingCycle'] = billingCycle;

        // Per-patient rate lives in subscription (existing field)
        if (ratePerPatient !== undefined) {
            update['subscription.ratePerPatient'] = Number(ratePerPatient) || 0;
        }
        // Enable billing whenever a model is set
        if (revenueModel) {
            update['subscription.billingEnabled'] = true;
        }

        const hospital = await Hospital.findByIdAndUpdate(
            req.params.id,
            { $set: update },
            { new: true }
        );
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        res.json({ success: true, hospital });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ─────────────────────────────────────────────────────────
// GET /api/revenue/hospitals
// All hospitals/clinics with their revenue config (lightweight)
// ─────────────────────────────────────────────────────────
router.get('/hospitals', verifyCentralAdmin, async (req, res) => {
    try {
        const hospitals = await Hospital.find({ isActive: true })
            .select('name clinicType revenueModel revenueConfig subscription')
            .lean();
        res.json({ success: true, hospitals });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;
