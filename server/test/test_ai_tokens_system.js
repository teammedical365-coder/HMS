'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

const { requireRole } = require('../src/middleware/auth.middleware');
const aiWalletService = require('../src/services/ai/aiWallet.service');
const { normalizeTokenAction, resolveTokensUsed, INITIAL_TOKEN_BUDGET } = aiWalletService;
const walletStatus = require('../src/utils/walletStatus');
const AIWallet = require('../src/models/aiWallet.model');
const AITokenUsageLog = require('../src/models/aiTokenUsageLog.model');
const AIUsageLog = require('../src/models/aiUsageLog.model');
const Hospital = require('../src/models/hospital.model');
const User = require('../src/models/user.model');
const Role = require('../src/models/role.model');
const PlatformSettings = require('../src/models/platformSettings.model');
const superAdminAiTokensRouter = require('../src/routes/superAdminAiTokens.routes');
const hospitalAiTokensRouter = require('../src/routes/hospitalAiTokens.routes');
const aiWalletRouter = require('../src/routes/aiWallet.routes');
const reportRouter = require('../src/routes/report.routes');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

async function runTests() {
  // 1. Default 1,00,000 token constants & status helpers
  assert.strictEqual(INITIAL_TOKEN_BUDGET, 100000);
  assert.strictEqual(walletStatus.DEFAULT_INITIAL_AI_TOKENS, 100000);
  assert.strictEqual(walletStatus.calculateTokenStatus(100000, true), 'ACTIVE');
  assert.strictEqual(walletStatus.calculateTokenStatus(20000, true), 'LOW');
  assert.strictEqual(walletStatus.calculateTokenStatus(10000, true), 'CRITICAL');
  assert.strictEqual(walletStatus.calculateTokenStatus(3000, true), 'VERY_CRITICAL');
  assert.strictEqual(walletStatus.calculateTokenStatus(0, true), 'EXHAUSTED');
  assert.strictEqual(walletStatus.calculateTokenStatus(50000, false), 'SUSPENDED');
  console.log('PASS [1] Default 1,00,000 token budget & status helpers verified');

  // 2. Gemini usageMetadata resolution + fallback estimation
  const exactUsage = resolveTokensUsed({ promptTokens: 400, candidateTokens: 320, totalTokens: 720 });
  assert.strictEqual(exactUsage.totalTokens, 720);
  const fallbackUsage = resolveTokensUsed({ fallbackCharCount: 1600 });
  assert.strictEqual(fallbackUsage.totalTokens, 400);
  const minFallbackUsage = resolveTokensUsed({});
  assert.strictEqual(minFallbackUsage.totalTokens, 150);

  assert.strictEqual(normalizeTokenAction('REPORT_SUMMARY'), 'summary');
  assert.strictEqual(normalizeTokenAction('MEDIA_ANALYSIS'), 'analyze');
  assert.strictEqual(normalizeTokenAction('MEDIA_QA'), 'analyze');
  assert.strictEqual(normalizeTokenAction('REPORT_COMPARISON'), 'compare');
  assert.strictEqual(normalizeTokenAction('OCR_EXTRACTION', 'search'), 'search');
  assert.strictEqual(normalizeTokenAction('CLINICAL_CHAT'), 'chat');
  console.log('PASS [2] Token usage resolution, fallback estimate, and action normalization verified');

  // 3. Role-based access control checks (requireRole)
  const checkSuper = requireRole('superadmin', 'centraladmin');
  const checkHospAdmin = requireRole('hospitaladmin', 'admin');

  const denyDocOnSuperRes = createMockRes();
  let nextCalled = false;
  checkSuper({ user: { _id: '1', role: 'doctor' } }, denyDocOnSuperRes, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(denyDocOnSuperRes.statusCode, 403);

  const denyHospAdminOnSuperRes = createMockRes();
  checkSuper({ user: { _id: '2', role: 'hospitaladmin' } }, denyHospAdminOnSuperRes, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(denyHospAdminOnSuperRes.statusCode, 403);

  const allowSuperRes = createMockRes();
  nextCalled = false;
  checkSuper({ user: { _id: '3', role: 'superadmin' } }, allowSuperRes, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, true);

  const denyDocOnHospRes = createMockRes();
  nextCalled = false;
  checkHospAdmin({ user: { _id: '4', role: 'doctor' } }, denyDocOnHospRes, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(denyDocOnHospRes.statusCode, 403);

  const allowHospAdminRes = createMockRes();
  nextCalled = false;
  checkHospAdmin({ user: { _id: '5', role: 'Hospital Admin' } }, allowHospAdminRes, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, true);
  console.log('PASS [3] RBAC requireRole enforcement verified for Super Admin, Hospital Admin, and Doctor');

  // 4. Atomic token deduction, exhaustion blocking (402/403), top-up & tenant isolation (in-memory DB stubs)
  const hospA = new mongoose.Types.ObjectId();
  const hospB = new mongoose.Types.ObjectId();
  const docA1 = new mongoose.Types.ObjectId();
  const docB1 = new mongoose.Types.ObjectId();

  const wallets = new Map([
    [String(hospA), {
      _id: new mongoose.Types.ObjectId(),
      hospitalId: hospA,
      totalTokens: 100000,
      usedTokens: 0,
      remainingTokens: 100000,
      isActive: true,
      status: 'ACTIVE',
      totalRequests: 0,
      tokenTransactions: [],
      save: async () => {}
    }],
    [String(hospB), {
      _id: new mongoose.Types.ObjectId(),
      hospitalId: hospB,
      totalTokens: 100000,
      usedTokens: 100000,
      remainingTokens: 0,
      isActive: true,
      status: 'EXHAUSTED',
      totalRequests: 50,
      tokenTransactions: [],
      save: async () => {}
    }]
  ]);
  const tokenLogs = [];

  // Patch Mongoose methods temporarily for offline unit verification
  const origWalletFindOne = AIWallet.findOne;
  const origWalletFindOneAndUpdate = AIWallet.findOneAndUpdate;
  const origHospitalUpdateOne = Hospital.updateOne;
  const origHospitalFindById = Hospital.findById;
  const origTokenLogCreate = AITokenUsageLog.create;
  const origTokenLogFind = AITokenUsageLog.find;
  const origTokenLogCount = AITokenUsageLog.countDocuments;
  const origTokenLogAgg = AITokenUsageLog.aggregate;
  const origUsageLogCreate = AIUsageLog.create;
  const origRoleFind = Role.find;
  const origUserFind = User.find;
  const origGetSupportContact = PlatformSettings.getSupportContact;

  AIWallet.findOne = async (q) => wallets.get(String(q.hospitalId)) || null;
  AIWallet.findOneAndUpdate = async (filter, update) => {
    const w = wallets.get(String(filter.hospitalId));
    if (!w) return null;
    if (filter.isActive && w.isActive === false) return null;
    if (filter.status && filter.status.$ne === w.status) return null;
    if (filter.remainingTokens?.$gte !== undefined && w.remainingTokens < filter.remainingTokens.$gte) return null;

    if (Array.isArray(update)) {
      const addVal = update[0].$set.usedTokens.$add[1];
      w.usedTokens += addVal;
      w.remainingTokens = Math.max(0, w.remainingTokens - addVal);
      w.totalRequests += 1;
      w.lastUsageAt = new Date();
      w.tokenUpdatedAt = new Date();
    } else if (update && typeof update === 'object') {
      if (update.$inc?.totalTokens) w.totalTokens += update.$inc.totalTokens;
      if (update.$inc?.remainingTokens) w.remainingTokens += update.$inc.remainingTokens;
      if (update.$set && update.$set.isActive !== undefined) w.isActive = update.$set.isActive;
      if (update.$set?.status) w.status = update.$set.status;
      if (update.$push?.tokenTransactions?.$each) {
        w.tokenTransactions.push(...update.$push.tokenTransactions.$each);
      }
    }
    return w;
  };
  Hospital.updateOne = async () => ({ acknowledged: true });
  Hospital.findById = (id) => ({
    select: () => ({ lean: async () => ({ _id: id, name: 'Test Hospital' }) })
  });
  AITokenUsageLog.create = async (doc) => {
    const rec = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
    tokenLogs.push(rec);
    return rec;
  };
  AIUsageLog.create = async (doc) => doc;
  AITokenUsageLog.find = (q) => {
    const matched = tokenLogs.filter(
      (l) => String(l.hospitalId) === String(q.hospitalId) && (!q.doctorId || String(l.doctorId) === String(q.doctorId))
    );
    return {
      sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => matched }) }), limit: () => ({ lean: async () => matched }) })
    };
  };
  AITokenUsageLog.countDocuments = async (q) =>
    tokenLogs.filter((l) => String(l.hospitalId) === String(q.hospitalId) && (!q.doctorId || String(l.doctorId) === String(q.doctorId))).length;
  AITokenUsageLog.aggregate = async (pipeline) => {
    const match = pipeline[0]?.$match || {};
    const filtered = tokenLogs.filter((l) => String(l.hospitalId) === String(match.hospitalId) && (!match.status || l.status === match.status));
    if (pipeline[1]?.$group?._id === null) {
      return [{ _id: null, todayRequests: filtered.length, todayTokens: filtered.reduce((s, r) => s + r.tokensUsed, 0) }];
    }
    if (pipeline[1]?.$group?._id === '$action') {
      return [];
    }
    const grouped = new Map();
    for (const r of filtered) {
      const k = String(r.doctorId);
      const prev = grouped.get(k) || { _id: { doctorId: r.doctorId, doctorName: r.doctorName }, totalTokensUsed: 0, requestCount: 0, lastUsedAt: r.createdAt };
      prev.totalTokensUsed += r.tokensUsed;
      prev.requestCount += 1;
      grouped.set(k, prev);
    }
    return Array.from(grouped.values());
  };
  Role.find = () => ({ select: () => ({ lean: async () => [] }) });
  User.find = () => ({ select: () => ({ lean: async () => [] }) });
  PlatformSettings.getSupportContact = async () => ({ phone: '7255990532', email: 'support@medical365.in' });

  try {
    // Deduct 500 tokens from Hospital A for Doctor A1
    const ded = await aiWalletService.deductUsage({
      hospitalId: hospA,
      userId: docA1,
      userName: 'Dr. Alice',
      action: 'summary',
      operation: 'REPORT_SUMMARY',
      rawUsage: { promptTokens: 300, candidateTokens: 200, totalTokens: 500 }
    });
    assert.strictEqual(ded.success, true);
    assert.strictEqual(ded.tokensUsed, 500);
    assert.strictEqual(ded.wallet.remainingTokens, 99500);
    assert.strictEqual(ded.wallet.totalTokens, 100000);

    // Exhausted Hospital B returns HTTP 402 + clear message
    const checkB = await aiWalletService.checkBalance(hospB);
    assert.strictEqual(checkB.allowed, false);
    assert.strictEqual(checkB.httpStatus, 402);
    assert.strictEqual(checkB.message, 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.');

    // Deactivated Hospital A returns HTTP 403
    await aiWalletService.addTokensAndUpdateStatus({ hospitalId: hospA, amount: 0, isActive: false, note: 'Paused' });
    const checkAPaused = await aiWalletService.checkBalance(hospA);
    assert.strictEqual(checkAPaused.allowed, false);
    assert.strictEqual(checkAPaused.httpStatus, 403);

    // Re-activate & add 50,000 tokens to Hospital A
    const topupRes = await aiWalletService.addTokensAndUpdateStatus({ hospitalId: hospA, amount: 50000, isActive: true, note: 'Top-up' });
    assert.strictEqual(topupRes.wallet.totalTokens, 150000);
    assert.strictEqual(topupRes.wallet.remainingTokens, 149500);
    assert.strictEqual(topupRes.wallet.isActive, true);

    // Tenant isolation: Hospital B cannot see Hospital A's doctor logs
    const logsForA = await aiWalletService.getDoctorLogs(hospA, docA1);
    assert.strictEqual(logsForA.logs.length, 1);
    assert.strictEqual(logsForA.logs[0].action, 'summary');

    const crossTenantLogs = await aiWalletService.getDoctorLogs(hospB, docA1);
    assert.strictEqual(crossTenantLogs.logs.length, 0);

    // Verify Doctor A1 on /api/ai-wallet does NOT receive platform support phone/email
    const doctorStats = await aiWalletService.getWalletStats(hospA);
    assert.strictEqual(doctorStats.supportContact, undefined);

    // Verify Hospital Admin summary includes supportContact (default 7255990532)
    const adminSummary = await aiWalletService.getHospitalSummary(hospA);
    assert.strictEqual(adminSummary.supportContact.phone, '7255990532');
    assert.strictEqual(adminSummary.doctors.length, 1);
    assert.strictEqual(adminSummary.doctors[0].totalTokensUsed, 500);

    assert(superAdminAiTokensRouter && hospitalAiTokensRouter && aiWalletRouter && reportRouter);
    console.log('PASS [4] Atomic deduction, exhaustion (402), deactivation (403), top-up & tenant isolation verified');
    console.log('\nALL AI TOKENS SYSTEM TESTS PASSED (4/4)');
  } finally {
    AIWallet.findOne = origWalletFindOne;
    AIWallet.findOneAndUpdate = origWalletFindOneAndUpdate;
    Hospital.updateOne = origHospitalUpdateOne;
    Hospital.findById = origHospitalFindById;
    AITokenUsageLog.create = origTokenLogCreate;
    AITokenUsageLog.find = origTokenLogFind;
    AITokenUsageLog.countDocuments = origTokenLogCount;
    AITokenUsageLog.aggregate = origTokenLogAgg;
    AIUsageLog.create = origUsageLogCreate;
    Role.find = origRoleFind;
    User.find = origUserFind;
    PlatformSettings.getSupportContact = origGetSupportContact;
  }
}

runTests().catch((err) => {
  console.error('AI TOKENS SYSTEM TEST FAILED:', err);
  process.exit(1);
});
