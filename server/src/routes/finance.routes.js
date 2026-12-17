const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { verifyToken } = require('../middleware/auth.middleware');
const { requireHospitalScope, isPlatformAdminUser } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');

const MasterAppointment = require('../models/appointment.model');
const MasterLabReport = require('../models/labReport.model');
const MasterPharmacyOrder = require('../models/pharmacyOrder.model');
const Inventory = require('../models/inventory.model');

// Middleware to check if user has access to finance data
const verifyFinanceAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const role = req.user.role ? req.user.role.toLowerCase() : '';
            if (['accountant', 'centraladmin', 'superadmin', 'hospitaladmin'].includes(role)) {
                return next();
            }
            return res.status(403).json({ success: false, message: 'Finance access required' });
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

// GET Financial Dashboard Analytics
router.get('/dashboard', verifyFinanceAccess, requireHospitalScope(true), async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const targetHospitalId = req.hospitalId ? String(req.hospitalId) : null;
        const isPlatformAdmin = isPlatformAdminUser(req.user);

        if (!isPlatformAdmin && !targetHospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context is required for finance data' });
        }

        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
        const Appointment = tenantModels?.Appointment || MasterAppointment;
        const LabReport = tenantModels?.LabReport || MasterLabReport;
        const PharmacyOrder = tenantModels?.PharmacyOrder || MasterPharmacyOrder;

        // Date filters
        let dateFilter = {};
        if (startDate || endDate) {
            dateFilter.createdAt = {};
            if (startDate) dateFilter.createdAt.$gte = new Date(startDate);
            if (endDate) dateFilter.createdAt.$lte = new Date(endDate);
        }

        let appointmentDateFilter = {};
        if (startDate || endDate) {
            appointmentDateFilter.appointmentDate = {};
            if (startDate) appointmentDateFilter.appointmentDate.$gte = new Date(startDate);
            if (endDate) appointmentDateFilter.appointmentDate.$lte = new Date(endDate);
        }

        const hospitalFilter = targetHospitalId ? { hospitalId: targetHospitalId } : {};

        // 1. Consultations Revenue
        let consultations = await Appointment.find({
            paymentStatus: { $in: ['paid', 'Paid', 'PAID'] },
            ...appointmentDateFilter,
            ...hospitalFilter
        });
        if (consultations.length === 0 && Appointment !== MasterAppointment) {
            consultations = await MasterAppointment.find({
                paymentStatus: { $in: ['paid', 'Paid', 'PAID'] },
                ...appointmentDateFilter,
                ...hospitalFilter
            });
        }
        const totalConsultationRevenue = consultations.reduce((acc, curr) => acc + (curr.amount || 0), 0);

        // 2. Lab Tests Revenue
        let labReports = await LabReport.find({
            paymentStatus: { $in: ['PAID', 'paid', 'Paid'] },
            ...dateFilter,
            ...hospitalFilter
        });
        if (labReports.length === 0 && LabReport !== MasterLabReport) {
            labReports = await MasterLabReport.find({
                paymentStatus: { $in: ['PAID', 'paid', 'Paid'] },
                ...dateFilter,
                ...hospitalFilter
            });
        }
        const totalLabRevenue = labReports.reduce((acc, curr) => acc + (curr.amount || 0), 0);

        // 3. Medicines Revenue & Cost
        let pharmacyOrders = await PharmacyOrder.find({
            paymentStatus: { $in: ['Paid', 'paid', 'PAID'] },
            ...dateFilter,
            ...hospitalFilter
        });
        if (pharmacyOrders.length === 0 && PharmacyOrder !== MasterPharmacyOrder) {
            pharmacyOrders = await MasterPharmacyOrder.find({
                paymentStatus: { $in: ['Paid', 'paid', 'PAID'] },
                ...dateFilter,
                ...hospitalFilter
            });
        }

        let totalMedicineRevenue = 0;
        let totalMedicineCost = 0;

        // Aggregate totals stored in order if any, or fall back to calculating via inventory mapping
        for (const order of pharmacyOrders) {
            if (order.totalAmount > 0 || order.totalCost > 0) {
                totalMedicineRevenue += order.totalAmount || 0;
                totalMedicineCost += order.totalCost || 0;
            } else {
                const orderHospId = order.hospitalId || targetHospitalId;
                for (const item of order.items) {
                    const escaped = String(item.medicineName || '').replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
                    const invItem = await Inventory.findOne({
                        ...(orderHospId ? { hospitalId: orderHospId } : {}),
                        name: new RegExp('^' + escaped + '$', 'i')
                    });
                    if (invItem) {
                        const qty = 1; // Simplistic approximation if quantity isn't cleanly stored
                        totalMedicineRevenue += (invItem.sellingPrice || 0) * qty;
                        totalMedicineCost += (invItem.buyingPrice || 0) * qty;
                    }
                }
            }
        }

        const totalMedicineProfit = totalMedicineRevenue - totalMedicineCost;

        // 4. Overall Totals
        const totalRevenue = totalConsultationRevenue + totalLabRevenue + totalMedicineRevenue;
        const totalProfit = totalConsultationRevenue + totalLabRevenue + totalMedicineProfit;

        res.json({
            success: true,
            data: {
                totalRevenue,
                totalProfit,
                consultations: {
                    count: consultations.length,
                    revenue: totalConsultationRevenue
                },
                labTests: {
                    count: labReports.length,
                    revenue: totalLabRevenue
                },
                medicines: {
                    count: pharmacyOrders.length,
                    revenue: totalMedicineRevenue,
                    cost: totalMedicineCost,
                    profit: totalMedicineProfit
                }
            }
        });

    } catch (error) {
        console.error('Finance Analytics Error:', error);
        res.status(500).json({ success: false, message: 'Server Error fetching finance data' });
    }
});

module.exports = router;
