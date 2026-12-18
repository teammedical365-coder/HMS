const mongoose = require('mongoose');
const AIWallet = require('../../models/aiWallet.model');
const AIUsageLog = require('../../models/aiUsageLog.model');
const AITokenUsageLog = require('../../models/aiTokenUsageLog.model');
const Hospital = require('../../models/hospital.model');
const User = require('../../models/user.model');
const Role = require('../../models/role.model');
const PlatformSettings = require('../../models/platformSettings.model');
const { calculateCost } = require('../../config/aiPricing.config');
const {
    DEFAULT_INITIAL_AI_TOKENS,
    calculateTokenStatus,
    getTokenWarningMessage,
    formatTokens,
    paisaToRupees,
    rupeesToPaisa
} = require('../../utils/walletStatus');

const INITIAL_TOKEN_BUDGET = DEFAULT_INITIAL_AI_TOKENS; // 1,00,000 AI Tokens
const INITIAL_BUDGET_PAISE = 200000; // Legacy compatibility

function normalizeTokenAction(operation = '', explicitAction = '') {
    const raw = String(explicitAction || operation || '').trim().toLowerCase();
    if (!raw) return 'other';
    if (raw === 'summary' || raw.includes('summary')) return 'summary';
    if (raw === 'analyze' || raw.includes('analyze') || raw.includes('analysis') || raw.includes('media_qa')) return 'analyze';
    if (raw === 'compare' || raw.includes('compar')) return 'compare';
    if (raw === 'search' || raw.includes('search')) return 'search';
    if (raw === 'chat' || raw.includes('chat')) return 'chat';
    if (raw === 'ocr' || raw.includes('ocr')) return 'ocr';
    return 'other';
}

function resolveTokensUsed(rawUsage = {}) {
    const promptTokens = Math.max(0, Math.round(Number(rawUsage.promptTokens || rawUsage.inputTokens || 0) || 0));
    const candidateTokens = Math.max(0, Math.round(Number(rawUsage.candidateTokens || rawUsage.outputTokens || 0) || 0));
    let totalTokens = Math.max(
        0,
        Math.round(Number(rawUsage.totalTokens || rawUsage.totalTokenCount || 0) || (promptTokens + candidateTokens))
    );

    if (totalTokens <= 0) {
        const fallbackChars = Number(rawUsage.fallbackCharCount || 0) || 600;
        totalTokens = Math.max(150, Math.ceil(fallbackChars / 4));
    }

    return { promptTokens, candidateTokens, totalTokens };
}

class AIWalletService {

    // ──────────────────────────────────────────────────────────────────────────
    // GET OR CREATE & SYNC HOSPITAL TOKENS
    // ──────────────────────────────────────────────────────────────────────────

    async getOrCreateWallet(hospitalId) {
        if (!hospitalId) {
            throw new Error('Hospital ID is required to access AI Token Wallet.');
        }

        const cleanHospitalId = new mongoose.Types.ObjectId(hospitalId);
        let wallet = await AIWallet.findOne({ hospitalId: cleanHospitalId });

        if (wallet) {
            return await this._ensureTokenFieldsInitialized(wallet);
        }

        try {
            const now = new Date();
            wallet = await AIWallet.findOneAndUpdate(
                { hospitalId: cleanHospitalId },
                {
                    $setOnInsert: {
                        hospitalId: cleanHospitalId,
                        totalTokens: INITIAL_TOKEN_BUDGET,
                        usedTokens: 0,
                        remainingTokens: INITIAL_TOKEN_BUDGET,
                        isActive: true,
                        tokenTransactions: [{
                            action: 'INIT',
                            amount: INITIAL_TOKEN_BUDGET,
                            addedByName: 'System',
                            note: 'Default 1,00,000 AI Tokens initialized',
                            timestamp: now
                        }],
                        initialAmount: INITIAL_BUDGET_PAISE,
                        budgetAmount: INITIAL_BUDGET_PAISE,
                        usedAmount: 0,
                        remainingAmount: INITIAL_BUDGET_PAISE,
                        currency: 'INR',
                        status: 'ACTIVE',
                        lowBalanceThreshold: 50000,
                        criticalBalanceThreshold: 25000,
                        veryCriticalBalanceThreshold: 10000,
                        totalRequests: 0,
                        lastUsageAt: null,
                        tokenUpdatedAt: now
                    }
                },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            );
            await this._syncHospitalAiTokens(cleanHospitalId, wallet);
            return wallet;
        } catch (err) {
            wallet = await AIWallet.findOne({ hospitalId: cleanHospitalId });
            if (wallet) return await this._ensureTokenFieldsInitialized(wallet);
            throw err;
        }
    }

    async _ensureTokenFieldsInitialized(wallet) {
        if (!wallet) return wallet;
        const missingTokenFields =
            wallet.totalTokens === undefined ||
            wallet.totalTokens === null ||
            wallet.remainingTokens === undefined ||
            wallet.remainingTokens === null ||
            (wallet.totalTokens === 0 && wallet.usedTokens === 0 && wallet.remainingTokens === 0 && wallet.status !== 'EXHAUSTED');

        if (missingTokenFields) {
            const total = INITIAL_TOKEN_BUDGET;
            const used = Math.max(0, Math.round(Number(wallet.usedTokens) || 0));
            const remaining = Math.max(0, total - used);
            const active = wallet.status !== 'SUSPENDED' && wallet.isActive !== false;
            const now = new Date();

            wallet = await AIWallet.findOneAndUpdate(
                { _id: wallet._id },
                {
                    $set: {
                        totalTokens: total,
                        usedTokens: used,
                        remainingTokens: remaining,
                        isActive: active,
                        tokenUpdatedAt: now,
                        status: calculateTokenStatus(remaining, active)
                    }
                },
                { new: true }
            );
            await this._syncHospitalAiTokens(wallet.hospitalId, wallet);
        }
        return wallet;
    }

    async _syncHospitalAiTokens(hospitalId, wallet) {
        if (!hospitalId || !wallet) return;
        try {
            await Hospital.updateOne(
                { _id: hospitalId },
                {
                    $set: {
                        'aiTokens.total': wallet.totalTokens ?? INITIAL_TOKEN_BUDGET,
                        'aiTokens.used': wallet.usedTokens ?? 0,
                        'aiTokens.remaining': wallet.remainingTokens ?? INITIAL_TOKEN_BUDGET,
                        'aiTokens.isActive': wallet.isActive !== false && wallet.status !== 'SUSPENDED',
                        'aiTokens.updatedAt': wallet.tokenUpdatedAt || new Date()
                    }
                }
            );
        } catch (err) {
            console.warn('[AIWalletService] Hospital aiTokens sync skipped:', err.message);
        }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // BALANCE PRE-CHECK
    // ──────────────────────────────────────────────────────────────────────────

    async checkBalance(hospitalId) {
        if (!hospitalId) {
            return {
                allowed: false,
                httpStatus: 400,
                reason: 'NO_HOSPITAL_CONTEXT',
                code: 'NO_HOSPITAL_CONTEXT',
                message: 'No hospital identifier found for this session.',
                wallet: null,
                warningLevel: 'EXHAUSTED'
            };
        }

        const wallet = await this.getOrCreateWallet(hospitalId);
        const isActive = wallet.isActive !== false && wallet.status !== 'SUSPENDED';
        const remainingTokens = Math.max(0, Math.round(Number(wallet.remainingTokens) || 0));

        if (!isActive) {
            return {
                allowed: false,
                httpStatus: 403,
                reason: 'AI_TOKENS_INACTIVE',
                code: 'AI_TOKENS_INACTIVE',
                message: 'AI tokens are currently deactivated. Please contact your Hospital Admin to request more tokens.',
                wallet: this._formatWalletResponse(wallet, 'SUSPENDED'),
                warningLevel: 'SUSPENDED'
            };
        }

        if (remainingTokens <= 0) {
            if (wallet.status !== 'EXHAUSTED') {
                wallet.status = 'EXHAUSTED';
                await wallet.save().catch(() => {});
            }
            return {
                allowed: false,
                httpStatus: 402,
                reason: 'INSUFFICIENT_AI_TOKENS',
                code: 'AI_TOKENS_EXHAUSTED',
                message: 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.',
                wallet: this._formatWalletResponse(wallet, 'EXHAUSTED'),
                warningLevel: 'EXHAUSTED'
            };
        }

        const status = calculateTokenStatus(remainingTokens, isActive);
        if (wallet.status !== status) {
            wallet.status = status;
            await wallet.save().catch(() => {});
        }

        const warningMsg = getTokenWarningMessage(status, remainingTokens);

        return {
            allowed: true,
            httpStatus: 200,
            wallet: this._formatWalletResponse(wallet, status),
            remainingTokens,
            remainingAmount: remainingTokens,
            warningLevel: status,
            warningMessage: warningMsg
        };
    }

    // ──────────────────────────────────────────────────────────────────────────
    // DEDUCT USAGE (Atomic, Concurrency-Safe)
    // ──────────────────────────────────────────────────────────────────────────

    async deductUsage({
        hospitalId,
        userId = null,
        userRole = 'doctor',
        userName = 'Doctor/Staff',
        patientId = null,
        operation = 'AI_REQUEST',
        action = '',
        model = 'gemini-2.0-flash',
        rawUsage = {},
        metadata = {},
        requestId = ''
    }) {
        try {
            if (!hospitalId) {
                console.warn('[AIWalletService] Attempted to deduct usage with no hospitalId');
                return { success: false, error: 'hospitalId is required' };
            }

            const isObjId = mongoose.Types.ObjectId.isValid(hospitalId) && String(hospitalId).length === 24;
            const cleanHospitalId = isObjId ? new mongoose.Types.ObjectId(hospitalId) : hospitalId;
            const { promptTokens, candidateTokens, totalTokens } = resolveTokensUsed(rawUsage);
            const activeModel = rawUsage.modelName || model || 'gemini-2.0-flash';
            const normalizedAction = normalizeTokenAction(operation, action);

            const costData = calculateCost(activeModel, promptTokens, candidateTokens);
            const costPaise = rupeesToPaisa(costData.costInr);

            await this.getOrCreateWallet(cleanHospitalId);

            const now = new Date();
            const updatedWallet = await AIWallet.findOneAndUpdate(
                {
                    hospitalId: cleanHospitalId,
                    isActive: { $ne: false },
                    status: { $ne: 'SUSPENDED' },
                    remainingTokens: { $gte: 1 }
                },
                [
                    {
                        $set: {
                            usedTokens: { $add: [{ $ifNull: ['$usedTokens', 0] }, totalTokens] },
                            remainingTokens: {
                                $max: [0, { $subtract: [{ $ifNull: ['$remainingTokens', 0] }, totalTokens] }]
                            },
                            usedAmount: { $add: [{ $ifNull: ['$usedAmount', 0] }, costPaise] },
                            remainingAmount: {
                                $max: [0, { $subtract: [{ $ifNull: ['$remainingAmount', 0] }, costPaise] }]
                            },
                            totalRequests: { $add: [{ $ifNull: ['$totalRequests', 0] }, 1] },
                            lastUsageAt: now,
                            tokenUpdatedAt: now
                        }
                    }
                ],
                { new: true }
            );

            if (!updatedWallet) {
                const currentWallet = await this.getOrCreateWallet(cleanHospitalId);
                const inactive = currentWallet.isActive === false || currentWallet.status === 'SUSPENDED';
                return {
                    success: false,
                    error: inactive ? 'AI_TOKENS_INACTIVE' : 'AI_TOKENS_EXHAUSTED',
                    message: 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.',
                    wallet: this._formatWalletResponse(currentWallet)
                };
            }

            const newStatus = calculateTokenStatus(updatedWallet.remainingTokens, updatedWallet.isActive !== false);
            if (updatedWallet.status !== newStatus) {
                updatedWallet.status = newStatus;
                await updatedWallet.save().catch(() => {});
            }

            await this._syncHospitalAiTokens(cleanHospitalId, updatedWallet);

            const warningMsg = getTokenWarningMessage(newStatus, updatedWallet.remainingTokens);
            const doctorObjId = userId && mongoose.Types.ObjectId.isValid(userId)
                ? new mongoose.Types.ObjectId(userId)
                : null;

            console.log(
                `\x1b[35m[AI Tokens]\x1b[0m Hospital: \x1b[33m${cleanHospitalId}\x1b[0m | ` +
                `Action: \x1b[32m${normalizedAction}\x1b[0m (${operation}) | Model: \x1b[36m${activeModel}\x1b[0m | ` +
                `Tokens Used: \x1b[1m${totalTokens}\x1b[0m (In: ${promptTokens}, Out: ${candidateTokens}) | ` +
                `Remaining: \x1b[35m${formatTokens(updatedWallet.remainingTokens)}\x1b[0m [${newStatus}]`
            );

            const logRequestId = requestId || `req_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

            AITokenUsageLog.create({
                hospitalId: cleanHospitalId,
                doctorId: doctorObjId,
                doctorName: userName || 'Doctor/Staff',
                patientId: patientId || null,
                action: normalizedAction,
                operation,
                model: activeModel,
                promptTokens,
                candidateTokens,
                tokensUsed: totalTokens,
                status: 'SUCCESS',
                metadata
            }).catch(logErr => {
                console.error('[AITokenUsageLog DB Save Error]:', logErr.message);
            });

            AIUsageLog.create({
                hospitalId: cleanHospitalId,
                userId: doctorObjId,
                userName: userName || 'Doctor/Staff',
                userRole: userRole || 'doctor',
                patientId: patientId || null,
                operation,
                actionType: normalizedAction,
                model: activeModel,
                modelName: activeModel,
                inputTokens: promptTokens,
                outputTokens: candidateTokens,
                totalTokens,
                promptTokens,
                candidateTokens,
                actualApiCost: totalTokens,
                estimatedCostInr: costData.costInr,
                estimatedCostUsd: costData.costUsd,
                currency: 'TOKENS',
                requestId: logRequestId,
                status: 'SUCCESS',
                metadata
            }).catch(logErr => {
                console.error('[AIUsageLog DB Save Error]:', logErr.message);
            });

            this._emitWalletUpdate(cleanHospitalId, updatedWallet, newStatus);

            const walletResponse = this._formatWalletResponse(updatedWallet, newStatus);

            return {
                success: true,
                tokensUsed: totalTokens,
                promptTokens,
                candidateTokens,
                totalTokens,
                actualCostInr: costData.costInr,
                costPaise,
                costUsd: costData.costUsd,
                wallet: walletResponse,
                warningLevel: newStatus,
                warningMessage: warningMsg
            };
        } catch (error) {
            console.error('[AIWalletService deductUsage Error]:', error);
            return {
                success: false,
                error: error.message
            };
        }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // RECORD FAILURE (No token deduction)
    // ──────────────────────────────────────────────────────────────────────────

    async recordFailure({
        hospitalId,
        userId = null,
        userRole = 'doctor',
        userName = 'Doctor/Staff',
        patientId = null,
        operation = 'AI_REQUEST',
        action = '',
        model = 'gemini-2.0-flash',
        error = '',
        metadata = {},
        requestId = ''
    }) {
        try {
            if (!hospitalId) return;
            const cleanHospitalId = new mongoose.Types.ObjectId(hospitalId);
            const doctorObjId = userId && mongoose.Types.ObjectId.isValid(userId)
                ? new mongoose.Types.ObjectId(userId)
                : null;
            const normalizedAction = normalizeTokenAction(operation, action);

            await Promise.all([
                AITokenUsageLog.create({
                    hospitalId: cleanHospitalId,
                    doctorId: doctorObjId,
                    doctorName: userName || 'Doctor/Staff',
                    patientId: patientId || null,
                    action: normalizedAction,
                    operation,
                    model: model || 'gemini-2.0-flash',
                    promptTokens: 0,
                    candidateTokens: 0,
                    tokensUsed: 0,
                    status: 'FAILED',
                    error: error || 'API error',
                    metadata
                }),
                AIUsageLog.create({
                    hospitalId: cleanHospitalId,
                    userId: doctorObjId,
                    userName: userName || 'Doctor/Staff',
                    userRole: userRole || 'doctor',
                    patientId: patientId || null,
                    operation,
                    actionType: normalizedAction,
                    model: model || 'gemini-2.0-flash',
                    modelName: model || 'gemini-2.0-flash',
                    inputTokens: 0,
                    outputTokens: 0,
                    totalTokens: 0,
                    promptTokens: 0,
                    candidateTokens: 0,
                    actualApiCost: 0,
                    estimatedCostInr: 0,
                    estimatedCostUsd: 0,
                    currency: 'TOKENS',
                    requestId: requestId || `req_fail_${Date.now()}`,
                    status: 'FAILED',
                    error: error || 'API error',
                    metadata
                })
            ]);
        } catch (err) {
            console.error('[AIWalletService recordFailure Error]:', err.message);
        }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // SUPER ADMIN — ADD TOKENS / TOGGLE ACTIVE STATE
    // ──────────────────────────────────────────────────────────────────────────

    async addTokensAndUpdateStatus({
        hospitalId,
        amount = 0,
        isActive,
        note = '',
        addedBy = null,
        addedByName = 'Super Admin'
    }) {
        const cleanAmount = Math.round(Number(amount) || 0);
        if (Number.isNaN(Number(amount)) || cleanAmount < 0) {
            throw new Error('Token add-on amount must be a non-negative number.');
        }
        if (cleanAmount === 0 && typeof isActive !== 'boolean') {
            throw new Error('Provide a positive token amount or isActive status change.');
        }

        const cleanHospitalId = new mongoose.Types.ObjectId(hospitalId);
        const existingWallet = await this.getOrCreateWallet(cleanHospitalId);

        const now = new Date();
        const txEntries = [];
        const addedByObjId = addedBy && mongoose.Types.ObjectId.isValid(addedBy)
            ? new mongoose.Types.ObjectId(addedBy)
            : null;

        if (cleanAmount > 0) {
            txEntries.push({
                addedBy: addedByObjId,
                addedByName: addedByName || 'Super Admin',
                action: 'TOPUP',
                amount: cleanAmount,
                note: note || `Added ${formatTokens(cleanAmount)} AI Tokens`,
                timestamp: now
            });
        }
        if (typeof isActive === 'boolean' && isActive !== (existingWallet.isActive !== false)) {
            txEntries.push({
                addedBy: addedByObjId,
                addedByName: addedByName || 'Super Admin',
                action: isActive ? 'ACTIVATE' : 'DEACTIVATE',
                amount: 0,
                note: note || (isActive ? 'AI Tokens activated by Super Admin' : 'AI Tokens deactivated by Super Admin'),
                timestamp: now
            });
        }

        const updateOps = {
            $set: {
                tokenUpdatedAt: now
            }
        };
        if (cleanAmount > 0) {
            updateOps.$inc = {
                totalTokens: cleanAmount,
                remainingTokens: cleanAmount
            };
        }
        if (typeof isActive === 'boolean') {
            updateOps.$set.isActive = isActive;
        }
        if (txEntries.length > 0) {
            updateOps.$push = {
                tokenTransactions: {
                    $each: txEntries,
                    $slice: -100
                }
            };
        }

        const updatedWallet = await AIWallet.findOneAndUpdate(
            { hospitalId: cleanHospitalId },
            updateOps,
            { new: true }
        );

        const nextActive = updatedWallet.isActive !== false;
        const newStatus = calculateTokenStatus(updatedWallet.remainingTokens, nextActive);
        if (updatedWallet.status !== newStatus) {
            updatedWallet.status = newStatus;
            await updatedWallet.save();
        }

        await this._syncHospitalAiTokens(cleanHospitalId, updatedWallet);
        this._emitWalletUpdate(cleanHospitalId, updatedWallet, newStatus);

        return {
            wallet: this._formatWalletResponse(updatedWallet, newStatus),
            transactions: txEntries
        };
    }

    // Legacy compatibility bridge if any route calls addBudget(hospitalId, tokensOrRupees)
    async addBudget(hospitalId, rechargeAmount) {
        const res = await this.addTokensAndUpdateStatus({
            hospitalId,
            amount: Number(rechargeAmount),
            note: 'Legacy recharge credit'
        });
        return res.wallet;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // WALLET STATS, HOSPITAL ADMIN & SUPER ADMIN ANALYTICS
    // ──────────────────────────────────────────────────────────────────────────

    async getWalletStats(hospitalId) {
        const wallet = await this.getOrCreateWallet(hospitalId);
        const isActive = wallet.isActive !== false && wallet.status !== 'SUSPENDED';
        const status = calculateTokenStatus(wallet.remainingTokens, isActive);
        const warningMsg = getTokenWarningMessage(status, wallet.remainingTokens);

        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        const hId = new mongoose.Types.ObjectId(hospitalId);

        const [todayStats, breakdown] = await Promise.all([
            AITokenUsageLog.aggregate([
                { $match: { hospitalId: hId, createdAt: { $gte: startOfToday }, status: 'SUCCESS' } },
                {
                    $group: {
                        _id: null,
                        todayRequests: { $sum: 1 },
                        todayTokens: { $sum: '$tokensUsed' }
                    }
                }
            ]),
            AITokenUsageLog.aggregate([
                { $match: { hospitalId: hId, status: 'SUCCESS' } },
                {
                    $group: {
                        _id: '$action',
                        count: { $sum: 1 },
                        totalTokens: { $sum: '$tokensUsed' }
                    }
                }
            ])
        ]);

        const today = todayStats[0] || { todayRequests: 0, todayTokens: 0 };

        return {
            ...this._formatWalletResponse(wallet, status),
            warningMessage: warningMsg,
            today: {
                requests: today.todayRequests || 0,
                tokens: today.todayTokens || 0
            },
            breakdown: breakdown.map(b => ({
                operation: b._id || 'other',
                count: b.count,
                tokens: b.totalTokens || 0
            }))
        };
    }

    async getUsageHistory(hospitalId, limit = 30) {
        const cleanLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
        const hId = new mongoose.Types.ObjectId(hospitalId);
        const logs = await AITokenUsageLog.find({ hospitalId: hId })
            .sort({ createdAt: -1 })
            .limit(cleanLimit)
            .lean();

        return logs.map(l => ({
            ...l,
            totalTokens: l.tokensUsed,
            actionType: l.action,
            userName: l.doctorName
        }));
    }

    async getDoctorWiseBreakdown(hospitalId) {
        const hId = new mongoose.Types.ObjectId(hospitalId);

        const [usageRows, doctorRoles] = await Promise.all([
            AITokenUsageLog.aggregate([
                { $match: { hospitalId: hId, status: 'SUCCESS' } },
                {
                    $group: {
                        _id: { doctorId: '$doctorId', doctorName: '$doctorName' },
                        totalTokensUsed: { $sum: '$tokensUsed' },
                        requestCount: { $sum: 1 },
                        lastUsedAt: { $max: '$createdAt' }
                    }
                },
                { $sort: { totalTokensUsed: -1 } }
            ]),
            Role.find({ hospitalId: hId, name: /doctor/i }).select('_id name').lean()
        ]);

        const roleIds = doctorRoles.map(r => r._id);
        const doctorUsers = await User.find({
            hospitalId: hId,
            $or: [
                ...(roleIds.length > 0 ? [{ roleId: { $in: roleIds } }] : []),
                { role: /doctor/i },
                { roleName: /doctor/i }
            ]
        })
            .select('_id name username specialization')
            .lean();

        const mapByDoctorId = new Map();
        for (const u of doctorUsers) {
            const idStr = String(u._id);
            mapByDoctorId.set(idStr, {
                doctorId: idStr,
                userId: idStr,
                doctorName: u.name || u.username || 'Doctor',
                userName: u.name || u.username || 'Doctor',
                specialization: u.specialization || '',
                totalTokensUsed: 0,
                requestCount: 0,
                lastUsedAt: null,
                lastUsed: null
            });
        }

        for (const row of usageRows) {
            const rawDocId = row._id?.doctorId ? String(row._id.doctorId) : `name:${row._id?.doctorName || 'Doctor'}`;
            const existing = mapByDoctorId.get(rawDocId);
            if (existing) {
                existing.totalTokensUsed += Number(row.totalTokensUsed || 0);
                existing.requestCount += Number(row.requestCount || 0);
                if (!existing.lastUsedAt || (row.lastUsedAt && new Date(row.lastUsedAt) > new Date(existing.lastUsedAt))) {
                    existing.lastUsedAt = row.lastUsedAt;
                    existing.lastUsed = row.lastUsedAt;
                }
            } else {
                mapByDoctorId.set(rawDocId, {
                    doctorId: row._id?.doctorId ? String(row._id.doctorId) : null,
                    userId: row._id?.doctorId ? String(row._id.doctorId) : null,
                    doctorName: row._id?.doctorName || 'Doctor/Staff',
                    userName: row._id?.doctorName || 'Doctor/Staff',
                    specialization: '',
                    totalTokensUsed: Number(row.totalTokensUsed || 0),
                    requestCount: Number(row.requestCount || 0),
                    lastUsedAt: row.lastUsedAt || null,
                    lastUsed: row.lastUsedAt || null
                });
            }
        }

        return Array.from(mapByDoctorId.values()).sort(
            (a, b) => (b.totalTokensUsed - a.totalTokensUsed) || (b.requestCount - a.requestCount)
        );
    }

    async getTransactions(hospitalId, { page = 1, limit = 30 } = {}) {
        const cleanLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
        const skip = (Math.max(1, parseInt(page, 10) || 1) - 1) * cleanLimit;
        const hId = new mongoose.Types.ObjectId(hospitalId);

        const [logs, totalCount, doctorBreakdown] = await Promise.all([
            AITokenUsageLog.find({ hospitalId: hId, status: 'SUCCESS' })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(cleanLimit)
                .lean(),
            AITokenUsageLog.countDocuments({ hospitalId: hId, status: 'SUCCESS' }),
            this.getDoctorWiseBreakdown(hospitalId)
        ]);

        return {
            transactions: logs.map(l => ({
                ...l,
                userName: l.doctorName,
                actionType: l.action,
                totalTokens: l.tokensUsed,
                costFormatted: `${formatTokens(l.tokensUsed)} Tokens`
            })),
            total: totalCount,
            page: Math.max(1, parseInt(page, 10) || 1),
            limit: cleanLimit,
            totalPages: Math.ceil(totalCount / cleanLimit),
            doctorBreakdown
        };
    }

    async getHospitalSummary(hospitalId) {
        const [walletStats, doctors, recentLogs, supportContact] = await Promise.all([
            this.getWalletStats(hospitalId),
            this.getDoctorWiseBreakdown(hospitalId),
            this.getUsageHistory(hospitalId, 50),
            PlatformSettings.getSupportContact()
        ]);

        return {
            tokens: {
                total: walletStats.totalTokens,
                used: walletStats.usedTokens,
                remaining: walletStats.remainingTokens,
                isActive: walletStats.isActive,
                updatedAt: walletStats.updatedAt,
                status: walletStats.status,
                warningLevel: walletStats.warningLevel,
                warningMessage: walletStats.warningMessage,
                totalRequests: walletStats.totalRequests
            },
            wallet: walletStats,
            doctors,
            recentLogs,
            supportContact
        };
    }

    async getDoctorLogs(hospitalId, doctorId, { limit = 50, page = 1 } = {}) {
        const hId = new mongoose.Types.ObjectId(hospitalId);
        const cleanLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
        const skip = (Math.max(1, parseInt(page, 10) || 1) - 1) * cleanLimit;

        if (!mongoose.Types.ObjectId.isValid(doctorId)) {
            return { logs: [], total: 0, page: 1, totalPages: 0 };
        }
        const dId = new mongoose.Types.ObjectId(doctorId);

        const [logs, total] = await Promise.all([
            AITokenUsageLog.find({ hospitalId: hId, doctorId: dId })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(cleanLimit)
                .lean(),
            AITokenUsageLog.countDocuments({ hospitalId: hId, doctorId: dId })
        ]);

        return {
            logs,
            total,
            page: Math.max(1, parseInt(page, 10) || 1),
            limit: cleanLimit,
            totalPages: Math.ceil(total / cleanLimit)
        };
    }

    // ──────────────────────────────────────────────────────────────────────────
    // SUPER ADMIN — ALL HOSPITALS
    // ──────────────────────────────────────────────────────────────────────────

    async getAllHospitalWallets() {
        const [hospitals, wallets, doctorRoles] = await Promise.all([
            Hospital.find({})
                .select('name slug city hospitalCode clinicType subscriptionPlan isActive aiTokens')
                .sort({ name: 1 })
                .lean(),
            AIWallet.find().lean(),
            Role.find({ name: /doctor/i }).select('_id hospitalId').lean()
        ]);

        const roleIds = doctorRoles.map(r => r._id);
        const doctorCounts = await User.aggregate([
            {
                $match: {
                    hospitalId: { $ne: null },
                    $or: [
                        ...(roleIds.length > 0 ? [{ roleId: { $in: roleIds } }] : []),
                        { role: /doctor/i },
                        { roleName: /doctor/i }
                    ]
                }
            },
            {
                $group: {
                    _id: '$hospitalId',
                    doctorCount: { $sum: 1 }
                }
            }
        ]);

        const docCountMap = new Map();
        doctorCounts.forEach(d => docCountMap.set(String(d._id), d.doctorCount || 0));

        const walletMap = new Map();
        wallets.forEach(w => walletMap.set(String(w.hospitalId), w));

        return hospitals.map(h => {
            const w = walletMap.get(String(h._id));
            const total = w?.totalTokens ?? h.aiTokens?.total ?? INITIAL_TOKEN_BUDGET;
            const used = w?.usedTokens ?? h.aiTokens?.used ?? 0;
            const remaining = w?.remainingTokens ?? h.aiTokens?.remaining ?? INITIAL_TOKEN_BUDGET;
            const isActive = w ? (w.isActive !== false && w.status !== 'SUSPENDED') : (h.aiTokens?.isActive !== false);
            const status = calculateTokenStatus(remaining, isActive);

            return {
                hospitalId: h._id,
                hospitalName: h.name,
                hospitalCode: h.hospitalCode || '',
                city: h.city || '',
                clinicType: h.clinicType || 'hospital',
                plan: h.subscriptionPlan || 'enterprise',
                total,
                used,
                remaining,
                totalTokens: total,
                usedTokens: used,
                remainingTokens: remaining,
                isActive,
                doctorCount: docCountMap.get(String(h._id)) || 0,
                status,
                warningLevel: status,
                totalRequests: w?.totalRequests || 0,
                updatedAt: w?.tokenUpdatedAt || h.aiTokens?.updatedAt || w?.updatedAt || h.updatedAt || null,
                tokenTransactions: (w?.tokenTransactions || []).slice(-10).reverse()
            };
        });
    }

    // ──────────────────────────────────────────────────────────────────────────
    // INITIALIZATION
    // ──────────────────────────────────────────────────────────────────────────

    async ensureAllHospitalsHaveWallets() {
        try {
            if (mongoose.connection.readyState !== 1) {
                if (mongoose.connection.readyState === 2) {
                    await new Promise((resolve) => {
                        const timer = setTimeout(resolve, 15000);
                        mongoose.connection.once('open', () => {
                            clearTimeout(timer);
                            resolve();
                        });
                    });
                }
                if (mongoose.connection.readyState !== 1) {
                    console.warn(`⚠️ [AI Tokens] DB connection not ready (readyState: ${mongoose.connection.readyState}). Skipping automatic token initialization.`);
                    return;
                }
            }

            const hospitals = await Hospital.find({}).select('_id name aiTokens').lean();
            let createdCount = 0;

            for (const h of hospitals) {
                const existing = await AIWallet.findOne({ hospitalId: h._id });
                if (!existing) {
                    await this.getOrCreateWallet(h._id);
                    createdCount++;
                } else {
                    await this._ensureTokenFieldsInitialized(existing);
                }
            }

            if (createdCount > 0) {
                console.log(`✅ [AI Tokens] Initialized 1,00,000 AI Tokens for ${createdCount} hospital(s).`);
            }
        } catch (err) {
            console.error('⚠️ [AI Tokens] Error in ensureAllHospitalsHaveWallets:', err.message);
        }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // PRIVATE HELPERS
    // ──────────────────────────────────────────────────────────────────────────

    _formatWalletResponse(wallet, overrideStatus) {
        if (!wallet) return null;
        const isActive = wallet.isActive !== false && wallet.status !== 'SUSPENDED';
        const totalTokens = Math.max(0, Math.round(wallet.totalTokens ?? INITIAL_TOKEN_BUDGET));
        const usedTokens = Math.max(0, Math.round(wallet.usedTokens ?? 0));
        const remainingTokens = Math.max(0, Math.round(wallet.remainingTokens ?? totalTokens));
        const status = overrideStatus || calculateTokenStatus(remainingTokens, isActive);

        return {
            total: totalTokens,
            used: usedTokens,
            remaining: remainingTokens,
            totalTokens,
            usedTokens,
            remainingTokens,
            isActive,
            updatedAt: wallet.tokenUpdatedAt || wallet.updatedAt || null,
            // Legacy UI compatibility aliases mapped cleanly to tokens
            initialAmount: totalTokens,
            budgetAmount: totalTokens,
            usedAmount: usedTokens,
            remainingAmount: remainingTokens,
            currency: 'TOKENS',
            status,
            warningLevel: status,
            warningMessage: getTokenWarningMessage(status, remainingTokens),
            totalRequests: wallet.totalRequests || 0,
            lastUsageAt: wallet.lastUsageAt
        };
    }

    _emitWalletUpdate(hospitalId, wallet, status) {
        try {
            const app = require('../../app');
            const io = app.get('io');
            if (!io) return;

            const isActive = wallet.isActive !== false && status !== 'SUSPENDED';
            const room = `hospital_${String(hospitalId)}`;
            io.to(room).emit('AI_WALLET_UPDATED', {
                hospitalId: String(hospitalId),
                total: wallet.totalTokens,
                used: wallet.usedTokens,
                remaining: wallet.remainingTokens,
                totalTokens: wallet.totalTokens,
                usedTokens: wallet.usedTokens,
                remainingTokens: wallet.remainingTokens,
                isActive,
                budgetAmount: wallet.totalTokens,
                usedAmount: wallet.usedTokens,
                remainingAmount: wallet.remainingTokens,
                status,
                warningLevel: status,
                warningMessage: getTokenWarningMessage(status, wallet.remainingTokens),
                totalRequests: wallet.totalRequests,
                timestamp: new Date().toISOString()
            });
        } catch (emitErr) {
            // Socket.IO might not be initialized yet during startup or tests
        }
    }
}

module.exports = new AIWalletService();
module.exports.normalizeTokenAction = normalizeTokenAction;
module.exports.resolveTokensUsed = resolveTokensUsed;
module.exports.INITIAL_TOKEN_BUDGET = INITIAL_TOKEN_BUDGET;
