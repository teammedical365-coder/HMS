// server/src/routes/pharmacyOrders.routes.js
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const PharmacyOrder = require('../models/pharmacyOrder.model');
const PharmacyReturn = require('../models/pharmacyReturn.model');
const Inventory = require('../models/inventory.model');
const {
    PACK_UNITS,
    escapeRegex: _escapeDummy,
    isInventoryExpired,
    resolveInventoryItem,
    applyInventoryDeduction,
    applyInventoryRestoration
} = require('../utils/inventoryStock.helper');
const { verifyToken } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');

const requirePharmacyOrderStaff = (req, res, next) => {
    const roleStr = (req.user?._roleData?.name || req.user?.role || '').toString().toLowerCase();
    if (roleStr === 'patient') {
        return res.status(403).json({ success: false, message: 'Access denied: Hospital/pharmacy staff authorization required.' });
    }
    next();
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.use(verifyToken, requireTenant);

const User = require('../models/user.model');

// GET all orders for the pharmacy dashboard (Admin/Pharmacy role)
router.get('/', requirePharmacyOrderStaff, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const query = { hospitalId };
        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;

        let orders = await PharmacyOrder.find(query)
            .populate('userId', 'name phone email mrn')
            .populate('doctorId', 'name')
            .sort({ createdAt: -1 });
        if (orders.length === 0 && tenantModels?.PharmacyOrder) {
            orders = await tenantModels.PharmacyOrder.find(query)
                .populate('userId', 'name phone email mrn')
                .populate('doctorId', 'name')
                .sort({ createdAt: -1 });
        }
        res.json({ success: true, orders });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET orders for the currently logged-in patient (User role)
router.get('/my-orders', async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const filter = { userId: req.user.userId || req.user._id || req.user.id, ...(hospitalId ? { hospitalId } : {}) };
        const orders = await PharmacyOrder.find(filter)
            .populate('doctorId', 'name')
            .sort({ createdAt: -1 });
        res.json({ success: true, orders });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching your orders', error: error.message });
    }
});

// Search Bills
router.get('/search-bill', requirePharmacyOrderStaff, async (req, res) => {
    try {
        const { query } = req.query;
        if (!query) return res.status(400).json({ success: false, message: "Search query required" });

        const hospitalId = req.hospitalId || req.user.hospitalId;
        const hospitalFilter = { hospitalId };
        const safeRegex = new RegExp(escapeRegex(query), 'i');
        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;

        // Try to find users matching mrn, name, or phone within same hospital
        const userFilter = {
            ...hospitalFilter,
            $or: [
                { mrn: safeRegex },
                { name: safeRegex },
                { phone: safeRegex },
                { patientId: safeRegex }
            ]
        };
        const [masterUsers, tenantUsers] = await Promise.all([
            User.find(userFilter).select('_id patientId'),
            tenantModels?.User ? tenantModels.User.find(userFilter).select('_id patientId') : Promise.resolve([])
        ]);
        const users = [...masterUsers, ...tenantUsers];

        const userIds = users.map(u => u._id);
        const patientIds = users.map(u => u.patientId).filter(Boolean);

        // Find orders matching invoice ID, userIds/patientIds, or walk-in patientName/patientPhone
        let orderQuery = {
            ...hospitalFilter,
            $or: [
                { userId: { $in: userIds } },
                { patientId: { $in: patientIds } },
                { patientName: safeRegex },
                { patientPhone: safeRegex }
            ]
        };

        // If query might be an object ID, add it to $or
        if (mongoose.Types.ObjectId.isValid(query)) {
            orderQuery.$or.push({ _id: query });
        }

        const orders = await PharmacyOrder.find(orderQuery)
            .populate('userId', 'name phone mrn')
            .populate('doctorId', 'name')
            .sort({ createdAt: -1 })
            .limit(20);

        res.json({ success: true, orders });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Process Return/Exchange
router.post('/process-return', requirePharmacyOrderStaff, async (req, res) => {
    try {
        const { originalOrderId, returnType, returnedItems, exchangedItems, netAmount, returnReason, refundAmount, paymentMode } = req.body;

        const hospitalFilter = {};
        if (req.hospitalId || req.user.hospitalId) {
            hospitalFilter.hospitalId = req.hospitalId || req.user.hospitalId;
        }

        const order = await PharmacyOrder.findOne({ _id: originalOrderId, ...hospitalFilter });
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        if (!Array.isArray(returnedItems) || returnedItems.length === 0) {
            return res.status(400).json({ success: false, message: 'At least one return item is required' });
        }

        const orderItems = Array.isArray(order.items) ? order.items : [];

        // Validate and process returned items (restore back to inventory when restockable)
        for (const item of returnedItems) {
            const retQty = Number(item.quantity) || 0;
            if (retQty <= 0) continue;

            // Find matching original order item line
            const orderLine = orderItems.find((oi) => {
                if (!oi) return false;
                if (item.inventoryId && oi.inventoryId && String(oi.inventoryId) === String(item.inventoryId)) return true;
                return String(oi.medicineName || '').trim().toLowerCase() === String(item.medicineName || '').trim().toLowerCase();
            });

            const originalSoldQty = Number(orderLine?.quantity) || 0;
            const prevReturned = Number(orderLine?.returnedQty) || 0;
            if (orderLine && originalSoldQty > 0 && (prevReturned + retQty) > originalSoldQty) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot return ${retQty} of ${item.medicineName}; only ${Math.max(0, originalSoldQty - prevReturned)} returnable.`
                });
            }

            if (orderLine) {
                orderLine.returnedQty = prevReturned + retQty;
            }

            if (item.restockable === false) {
                continue;
            }

            const invItem = await resolveInventoryItem(Inventory, hospitalFilter, {
                inventoryId: item.inventoryId || orderLine?.inventoryId,
                medicineId: item.medicineId,
                medicineName: item.medicineName
            });

            if (invItem) {
                const denomQty = originalSoldQty > 0 ? originalSoldQty : retQty;
                if (orderLine && Number(orderLine.volumeDeducted) > 0 && invItem.isMultiDose) {
                    const volToRestore = (Number(orderLine.volumeDeducted) / denomQty) * retQty;
                    applyInventoryRestoration(invItem, { mode: 'volume', volume: volToRestore });
                } else if (invItem.isMultiDose) {
                    if (invItem.billingType === 'PROPORTIONAL' && !(Number(orderLine?.stockDeducted) > 0)) {
                        applyInventoryRestoration(invItem, { mode: 'volume', volume: retQty });
                    } else {
                        const packsToRestore = orderLine && Number(orderLine.stockDeducted) > 0
                            ? Math.round((Number(orderLine.stockDeducted) / denomQty) * retQty)
                            : retQty;
                        applyInventoryRestoration(invItem, { mode: 'pack', stockUnits: packsToRestore });
                    }
                } else {
                    const packMult = (PACK_UNITS.includes(invItem.unit) && Number(invItem.unitsPerStrip) > 1)
                        ? Number(invItem.unitsPerStrip)
                        : 1;
                    const stockToRestore = orderLine && Number(orderLine.stockDeducted) > 0
                        ? Math.round((Number(orderLine.stockDeducted) / denomQty) * retQty)
                        : retQty * packMult;
                    applyInventoryRestoration(invItem, { mode: 'standard', stockUnits: stockToRestore });
                }
                await invItem.save();
            }
        }

        // Process exchanged items (deduct from inventory)
        if (returnType === 'Exchange' && Array.isArray(exchangedItems) && exchangedItems.length > 0) {
            for (const item of exchangedItems) {
                const exQty = Number(item.quantity) || 0;
                if (exQty <= 0) continue;
                const invItem = await resolveInventoryItem(Inventory, hospitalFilter, {
                    inventoryId: item.inventoryId,
                    medicineId: item.medicineId,
                    medicineName: item.medicineName
                });
                if (invItem) {
                    if (invItem.isMultiDose) {
                        applyInventoryDeduction(invItem, { mode: 'pack', stockUnits: exQty });
                    } else {
                        const packMult = (PACK_UNITS.includes(invItem.unit) && Number(invItem.unitsPerStrip) > 1)
                            ? Number(invItem.unitsPerStrip)
                            : 1;
                        applyInventoryDeduction(invItem, { mode: 'standard', stockUnits: exQty * packMult });
                    }
                    await invItem.save();
                }
            }
        }

        // Create Pharmacy Return Record
        const pharmacyReturn = new PharmacyReturn({
            originalOrderId,
            patientId: order.patientId || 'WALK-IN',
            userId: order.userId || undefined,
            hospitalId: order.hospitalId,
            pharmacyId: req.user.id,
            returnType,
            returnedItems,
            exchangedItems: returnType === 'Exchange' ? exchangedItems : [],
            netAmount: Number(netAmount) || 0,
            returnReason: returnReason || '',
            refundAmount: Number(refundAmount) || 0,
            paymentMode: paymentMode || 'CASH'
        });

        await pharmacyReturn.save();

        // Update original order's returnStatus & persist item.returnedQty
        order.markModified('items');
        const activeSoldItems = orderItems.filter((i) => i && (i.purchased || order.isOutsidePatient));
        const allFullyReturned = activeSoldItems.length > 0 && activeSoldItems.every((i) => (Number(i.returnedQty) || 0) >= (Number(i.quantity) || 1));
        order.returnStatus = allFullyReturned ? 'FULLY_RETURNED' : 'PARTIALLY_RETURNED';
        await order.save();

        res.json({ success: true, message: `Successfully processed ${returnType}`, data: pharmacyReturn });
    } catch (error) {
        console.error('[Process Return Error]', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET dashboard summary
router.get('/dashboard-summary', requirePharmacyOrderStaff, async (req, res) => {
    try {
        let hospitalFilter = {};
        if (req.user.hospitalId) {
            try {
                hospitalFilter.hospitalId = new mongoose.Types.ObjectId(req.user.hospitalId);
            } catch (e) {
                hospitalFilter.hospitalId = req.user.hospitalId;
            }
        }

        // Fetch all orders for the dashboard
        const orders = await PharmacyOrder.find(hospitalFilter);

        let todayCollection = 0;
        let todayCash = 0;
        let todayOnline = 0;
        let overallCollection = 0;
        let overallCash = 0;
        let overallOnline = 0;
        let pendingCollection = 0;
        let doctorGuaranteedAmount = 0;

        const getISTDateString = (d) => new Date(d || Date.now()).toLocaleDateString("en-US", { timeZone: "Asia/Kolkata" });
        const todayIST = getISTDateString();

        orders.forEach(order => {
            let amount = parseFloat(order.totalAmount) || 0;

            // Fallback for orders where totalAmount is 0 (legacy orders)
            if (amount === 0 && order.items && order.items.length > 0) {
                let calcSubtotal = 0;
                let calcTax = 0;

                order.items.forEach(item => {
                    let qty = Number(item.quantity || item.qty || item.totalReqd || 0);
                    if (qty === 0) {
                        const itemDose = Number(item.dosePerAdmin || item.doseAdmin || item.dose || item.qtyPerDose || 1);
                        const itemDays = Number(item.days || item.duration || item.numberOfDays || 1);
                        const fStr = String(item.frequency || item.schedule || item.timing || item.sched || '').toUpperCase();

                        let freq = 1;
                        if (fStr.includes('TDS') || fStr.includes('3')) freq = 3;
                        else if (fStr.includes('BD') || fStr.includes('BID') || fStr.includes('2')) freq = 2;
                        else if (fStr.includes('QID') || fStr.includes('4')) freq = 4;

                        if (itemDose > 0 && itemDays > 0) {
                            qty = itemDose * freq * itemDays;
                        } else {
                            const rawName = String(item.medicineName || item.name || '').toLowerCase();
                            const isLiq = rawName.includes('injection') || rawName.includes('inj') || rawName.includes('syrup') || rawName.includes('ceftriaxone');
                            qty = isLiq ? 36 : 9;
                        }
                    }

                    let price = Number(item.sellingPrice || item.price || item.unitRate || 0);
                    const rawName = String(item.medicineName || item.name || '').toLowerCase();
                    const isLiquidOrInj = rawName.includes('injection') || rawName.includes('inj') || rawName.includes('syrup') || rawName.includes('ceftriaxone');

                    if (price === 0) {
                        price = isLiquidOrInj ? 120 : 15;
                    }
                    if (!isLiquidOrInj && price >= 120) {
                        price = 15;
                    }

                    let volumePerUnit = Number(item.volumePerUnit || item.packSize || item.capacity || 0);
                    let effectiveRate = price;
                    if (isLiquidOrInj) {
                        if (volumePerUnit === 0) volumePerUnit = 10;
                        effectiveRate = price / volumePerUnit;
                    }

                    const itemBase = qty * effectiveRate;
                    const gstPercent = Number(item.gst || item.gstPercent || 12);
                    const itemTax = itemBase * (gstPercent / 100);

                    calcSubtotal += itemBase;
                    calcTax += itemTax;
                });

                amount = calcSubtotal + calcTax;
            }

            const oStatus = (order.orderStatus || '').toLowerCase();
            const pStatus = (order.paymentStatus || '').toLowerCase();

            if (oStatus === 'completed') {
                if (pStatus === 'paid') {
                    overallCollection += amount;
                    const mode = (order.paymentMode || 'cash').toLowerCase();
                    if (mode === 'cash') overallCash += amount;
                    else overallOnline += amount;

                    // Fix: Use updatedAt instead of createdAt for accurate collection date and compare using local IST string to bypass UTC midnight drift on cloud servers
                    if (getISTDateString(order.updatedAt || order.createdAt) === todayIST) {
                        todayCollection += amount;
                        if (mode === 'cash') todayCash += amount;
                        else todayOnline += amount;
                    }
                } else if (pStatus === 'paid_by_doctor') {
                    pendingCollection += amount;
                    doctorGuaranteedAmount += amount;
                } else {
                    pendingCollection += amount;
                }
            } else if (oStatus === 'pending' || oStatus === 'upcoming') {
                // optionally include in pending if desired
            }
        });

        res.json({
            success: true,
            data: {
                todayCollection,
                todayCash,
                todayOnline,
                overallCollection,
                overallCash,
                overallOnline,
                pendingCollection,
                doctorGuaranteedAmount
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ─────────────────────────────────────────────
// COMPLETE AN ORDER — POST /api/pharmacy/orders/:id/complete
// ─────────────────────────────────────────────
router.patch('/:id/complete', requirePharmacyOrderStaff, async (req, res) => {
    try {
        console.log("\n🚀 [BACKEND CHECKOUT] Received req.body:", JSON.stringify(req.body, null, 2));
        console.log("🚀 [BACKEND CHECKOUT] req.user:", req.user);
        const {
            purchasedIndices = [],
            updatedItems = [],
            paymentMode = 'CASH',
            paymentStatus = 'Paid',
            authorizedByDoctor = false,
            authorizedDoctorName = '',
            authorizationNote = '',
            discountPercent: reqDiscountPercent = 0,
            discountAmount: reqDiscountAmount = 0,
            frontendTotals = {}
        } = req.body || {};
        // HARD ISOLATION: Only allow completing orders from your hospital
        const findQuery = { _id: req.params.id };
        if (req.user.hospitalId) findQuery.hospitalId = req.user.hospitalId;
        const order = await PharmacyOrder.findOne(findQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found or unauthorized" });

        // Validate order items array
        if (!order.items || !Array.isArray(order.items)) {
            return res.status(400).json({ success: false, message: "Order items are missing or invalid." });
        }

        // Apply updated quantities if provided
        if (updatedItems && Array.isArray(updatedItems)) {
            for (let i = 0; i < order.items.length; i++) {
                if (updatedItems[i]) {
                    const newQty = updatedItems[i].qty ?? updatedItems[i].quantity;
                    if (newQty !== undefined) {
                        order.items[i].quantity = Number(newQty);
                        order.items[i].qty = Number(newQty);
                        order.items[i].totalReqd = Number(newQty);
                    }
                }
            }
        }

        // Determine which items are purchased
        const purchasedSet = new Set(
            purchasedIndices && Array.isArray(purchasedIndices)
                ? purchasedIndices
                : order.items.map((_, i) => i) // default: all
        );

        const parseFrequency = (item) => {
            if (item.frequencyCount) return Number(item.frequencyCount);
            const freq = item.frequency;
            if (!freq) return 1;
            const str = freq.toString().toLowerCase();
            if (str.includes('4 times') || str.includes('qid') || str === '1-1-1-1' || str === '4') return 4;
            if (str.includes('3 times') || str.includes('tid') || str.includes('tds') || str === '1-1-1' || str === '3') return 3;
            if (str.includes('2 times') || str.includes('bid') || str.includes('bd') || str === '1-0-1' || str === '1-1-0' || str === '0-1-1' || str === '2') return 2;
            if (str.includes('1 time') || str.includes('od') || str === '1-0-0' || str === '0-1-0' || str === '0-0-1' || str === '1') return 1;
            return 1;
        };
        const parseDuration = (dur) => {
            if (!dur) return 1;
            const str = dur.toString().toLowerCase();
            const num = parseInt(str.match(/\d+/)?.[0] || '1');
            if (str.includes('week')) return num * 7;
            if (str.includes('month')) return num * 30;
            return num;
        };

        // Look up prices from inventory and decrement stock for purchased items
        let totalAmount = 0;
        let taxableAmount = 0;
        let cgstAmount = 0;
        let sgstAmount = 0;
        let totalCost = 0;
        const hospitalScope = req.user.hospitalId ? { hospitalId: req.user.hospitalId } : {};

        for (let idx = 0; idx < order.items.length; idx++) {
            const item = order.items[idx];
            const wasPurchased = purchasedSet.has(idx);
            item.purchased = wasPurchased;

            if (wasPurchased) {
                const invItem = await resolveInventoryItem(Inventory, hospitalScope, {
                    inventoryId: item.inventoryId,
                    medicineId: item.medicineId,
                    medicineName: item.medicineName
                });

                if (!invItem) {
                    console.warn(`[Inventory] No match for medicine: "${item.medicineName}"`);
                }

                if (invItem) {
                    let billedQty = 1;
                    let isProportional = false;
                    let unitPrice = Number(invItem.sellingPrice) || 0;
                    const unitCost = Number(invItem.buyingPrice || invItem.pricingConfig?.purchasePrice || 0);

                    const parsedQty = parseFrequency(item) * parseDuration(item.duration || item.days || item.durationDays);

                    let doseAmount = Number(item.dosePerAdmin || item.doseAdmin || item.doseAmount || item.dose || 1);
                    if (item.volumeMl) {
                        const parsed = parseFloat(item.volumeMl);
                        if (!isNaN(parsed) && parsed > 0) doseAmount = parsed;
                    }

                    const totalVolumeDeducted = doseAmount * parsedQty;

                    if (invItem.isMultiDose) {
                        if (invItem.billingType === 'PROPORTIONAL') {
                            const packVol = Math.max(1, Number(invItem.packVolume) || 1);
                            unitPrice = (Number(invItem.sellingPrice) || 0) / packVol;
                            billedQty = totalVolumeDeducted;
                            isProportional = true;
                        } else {
                            const packVol = invItem.packVolume || invItem.totalVialSize || 10;
                            billedQty = Math.max(1, Math.ceil(totalVolumeDeducted / packVol));
                        }
                    } else {
                        const rawUnitsNeeded = (item.quantity && item.quantity > 0) ? Number(item.quantity) : parsedQty;
                        const packCap = (PACK_UNITS.includes(invItem.unit) && Number(invItem.unitsPerStrip) > 1)
                            ? Number(invItem.unitsPerStrip)
                            : 1;
                        billedQty = packCap > 1 ? Math.max(1, Math.ceil(rawUnitsNeeded / packCap)) : rawUnitsNeeded;

                        if (item.volumeMl && billedQty > 5 && doseAmount > 1 && !invItem.isMultiDose) {
                            const packVol = invItem.packVolume || invItem.totalVialSize || 10;
                            billedQty = Math.max(1, Math.ceil(totalVolumeDeducted / packVol));
                        }
                    }

                    // Price & COGS Calculations
                    const itemTaxable = billedQty * unitPrice;
                    const totalGstPercent = (invItem.cgstPercent || 0) + (invItem.sgstPercent || 0);
                    const cgstPercent = totalGstPercent / 2;
                    const sgstPercent = totalGstPercent / 2;

                    const itemCgst = (itemTaxable * cgstPercent) / 100;
                    const itemSgst = (itemTaxable * sgstPercent) / 100;
                    const itemTotal = itemTaxable + itemCgst + itemSgst;

                    // Persist sold item analytics & inventory traceability metadata
                    item.inventoryId = invItem._id;
                    item.quantity = billedQty;
                    item.price = Number(unitPrice.toFixed(4));
                    item.buyingPrice = unitCost;

                    if (isProportional && invItem.isMultiDose) {
                        const packVol = Math.max(1, Number(invItem.packVolume) || 1);
                        totalCost += (unitCost / packVol) * totalVolumeDeducted;
                    } else {
                        totalCost += unitCost * billedQty;
                    }

                    taxableAmount += itemTaxable;
                    cgstAmount += itemCgst;
                    sgstAmount += itemSgst;
                    totalAmount += itemTotal;

                    // Unified Stock Deduction
                    if (invItem.isMultiDose) {
                        const ded = applyInventoryDeduction(invItem, { mode: 'volume', volume: totalVolumeDeducted });
                        item.stockDeducted = ded.stockDeducted;
                        item.volumeDeducted = ded.volumeDeducted;
                    } else {
                        const packCap = (PACK_UNITS.includes(invItem.unit) && Number(invItem.unitsPerStrip) > 1)
                            ? Number(invItem.unitsPerStrip)
                            : 1;
                        const ded = applyInventoryDeduction(invItem, { mode: 'standard', stockUnits: billedQty * packCap });
                        item.stockDeducted = ded.stockDeducted;
                        item.volumeDeducted = 0;
                    }
                    await invItem.save();
                }
            }
        }
        order.markModified('items');
        order.totalCost = Number(totalCost.toFixed(2));

        // Finalize pricing: Preserve frontend calculations to prevent liquid bill inflation
        order.discountAmount = Number(reqDiscountAmount) || 0;
        order.discountPercent = Number(reqDiscountPercent) || 0;
        
        const finalDiscount = order.discountAmount;

        if (frontendTotals && typeof frontendTotals === 'object') {
            order.taxableAmount = parseFloat(frontendTotals.taxableAmount) || taxableAmount;
            order.cgstAmount = parseFloat(frontendTotals.cgstAmount) || cgstAmount;
            order.sgstAmount = parseFloat(frontendTotals.sgstAmount) || sgstAmount;
            order.totalAmount = parseFloat(frontendTotals.totalAmount) || Math.max(0, totalAmount - finalDiscount);
        } else {
            order.taxableAmount = taxableAmount;
            order.cgstAmount = cgstAmount;
            order.sgstAmount = sgstAmount;
            order.totalAmount = Math.max(0, totalAmount - finalDiscount);
        }

        // Apply provided payment details or fallback
        if (paymentStatus) order.paymentStatus = paymentStatus;
        else order.paymentStatus = totalAmount > 0 ? 'Paid' : 'Pending';

        if (paymentMode) order.paymentMode = paymentMode;

        // Safely handle authorizedByDoctor to prevent CastError
        if (authorizedByDoctor && authorizedByDoctor !== 'undefined' && authorizedByDoctor !== 'null' && authorizedByDoctor.length === 24) {
            order.authorizedByDoctor = authorizedByDoctor;
        } else {
            order.authorizedByDoctor = undefined;
        }

        if (authorizedDoctorName) order.authorizedDoctorName = authorizedDoctorName;
        if (authorizationNote) order.authorizationNote = authorizationNote;

        order.orderStatus = 'Completed';

        console.log("🚀 [BACKEND CHECKOUT] Order Object right before save():", JSON.stringify(order, null, 2));
        await order.save();

        const io = req.app.get('io');
        const Notification = require('../models/notification.model');

        const notificationItem = new Notification({
            senderId: req.user.id,
            recipientRole: 'doctor', // Or specific user Id: order.doctorId
            recipientId: order.doctorId,
            message: 'Prescription dispensed to patient.',
            referenceType: 'PharmacyOrder',
            referenceId: order._id,
            patientId: order.patientId.toString()
        });
        await notificationItem.save();

        if (io) {
            io.to(order.doctorId.toString()).emit('new_notification', notificationItem);
        }

        res.json({ success: true, message: 'Order completed successfully', order });
    } catch (error) {
        console.error("🔥 [Pharmacy Order Complete Error]:", error);
        res.status(500).json({ success: false, message: error.message || 'An internal error occurred during checkout' });
    }
});

// Create Walk-in / Outside Patient Bill
async function handleOutsidePatientBill(req, res) {
    try {
        const {
            patientName,
            patientPhone,
            doctorName,
            items,
            totalAmount,
            taxableAmount,
            cgstAmount,
            sgstAmount,
            discountAmount,
            discountPercent,
            paymentMode
        } = req.body || {};

        const hospitalId = req.hospitalId || req.user.hospitalId;

        if (!patientName || !String(patientName).trim()) {
            return res.status(400).json({ success: false, message: 'Patient name is required.' });
        }
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Please add at least one medicine item.' });
        }

        const preparedItems = [];
        let computedSubtotal = 0;
        let computedCost = 0;

        for (const rawItem of items) {
            const qty = Number(rawItem.quantity);
            if (!Number.isFinite(qty) || qty <= 0) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid quantity for "${rawItem.medicineName || 'selected medicine'}".`
                });
            }

            const invItem = await resolveInventoryItem(Inventory, { hospitalId }, {
                inventoryId: rawItem.inventoryId,
                medicineId: rawItem.medicineId,
                medicineName: rawItem.medicineName
            });

            if (!invItem) {
                return res.status(404).json({
                    success: false,
                    message: `Medicine "${rawItem.medicineName || 'Unknown'}" was not found in inventory.`
                });
            }

            if (isInventoryExpired(invItem)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot dispense expired medicine "${invItem.name}" (Expiry: ${new Date(invItem.expiryDate).toLocaleDateString('en-IN')}).`
                });
            }

            const unitPrice = Number(rawItem.price || rawItem.unitRate || rawItem.rate || invItem.sellingPrice || 0);
            const unitCost = Number(invItem.buyingPrice || invItem.pricingConfig?.purchasePrice || 0);

            let ded;
            if (invItem.isMultiDose) {
                if ((Number(invItem.stock) || 0) < qty) {
                    return res.status(400).json({
                        success: false,
                        message: `Insufficient stock for "${invItem.name}". Available: ${invItem.stock || 0} ${invItem.unit || 'packs'}.`
                    });
                }
                ded = applyInventoryDeduction(invItem, { mode: 'pack', stockUnits: qty });
            } else {
                const packCap = (PACK_UNITS.includes(invItem.unit) && Number(invItem.unitsPerStrip) > 1)
                    ? Number(invItem.unitsPerStrip)
                    : 1;
                const requiredUnits = qty * packCap;
                if ((Number(invItem.stock) || 0) < requiredUnits) {
                    const availablePacks = packCap > 1 ? Math.floor((invItem.stock || 0) / packCap) : (invItem.stock || 0);
                    return res.status(400).json({
                        success: false,
                        message: `Insufficient stock for "${invItem.name}". Available: ${availablePacks} ${invItem.unit || 'units'}.`
                    });
                }
                ded = applyInventoryDeduction(invItem, { mode: 'standard', stockUnits: requiredUnits });
            }

            await invItem.save();

            computedSubtotal += qty * unitPrice;
            computedCost += qty * unitCost;

            preparedItems.push({
                inventoryId: invItem._id,
                medicineName: invItem.name || rawItem.medicineName,
                batch: invItem.batchNumber || rawItem.batch || '',
                dosage: String(rawItem.dosage || rawItem.frequency || '').trim(),
                frequency: String(rawItem.dosage || rawItem.frequency || '').trim(),
                price: unitPrice,
                buyingPrice: unitCost,
                gstPercent: Number(rawItem.gstPercent) || ((Number(invItem.cgstPercent) || 0) + (Number(invItem.sgstPercent) || 0)),
                purchased: true,
                quantity: qty,
                returnedQty: 0,
                stockDeducted: ded.stockDeducted,
                volumeDeducted: ded.volumeDeducted
            });
        }

        const cleanDiscountPct = Number(discountPercent) || 0;
        const cleanDiscountAmt = Number(discountAmount) || (cleanDiscountPct > 0 ? (computedSubtotal * cleanDiscountPct) / 100 : 0);
        const netTotal = Math.max(0, Number(totalAmount) || (computedSubtotal - cleanDiscountAmt));

        const newOrder = new PharmacyOrder({
            isOutsidePatient: true,
            patientName: String(patientName).trim(),
            patientPhone: String(patientPhone || '').trim(),
            doctorName: String(doctorName || '').trim(),
            items: preparedItems,
            totalAmount: Number(netTotal.toFixed(2)),
            taxableAmount: Number(taxableAmount) || Number(netTotal.toFixed(2)),
            cgstAmount: Number(cgstAmount) || 0,
            sgstAmount: Number(sgstAmount) || 0,
            discountPercent: cleanDiscountPct,
            discountAmount: Number(cleanDiscountAmt.toFixed(2)),
            totalCost: Number(computedCost.toFixed(2)),
            paymentStatus: 'Paid',
            paymentMode: paymentMode || 'CASH',
            orderStatus: 'Completed',
            hospitalId
        });

        await newOrder.save();

        res.status(201).json({ success: true, message: 'Walk-in bill generated successfully', order: newOrder });
    } catch (error) {
        console.error('[Walk-in Bill Error]', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to generate walk-in bill.' });
    }
}

router.post('/outside-patient-bill', requirePharmacyOrderStaff, handleOutsidePatientBill);
router.post('/walk-in', requirePharmacyOrderStaff, handleOutsidePatientBill);

module.exports = router;
