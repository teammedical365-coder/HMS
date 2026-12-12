/**
 * abha.routes.js — ABDM ABHA Endpoints for Medical365
 *
 * Base mount: /api/abdm/abha
 */

const express = require('express');
const router = express.Router();
const { verifyToken } = require('../../middleware/auth.middleware');
const {
    abdmOtpGenerateLimiter,
    abdmOtpResendLimiter,
    abdmOtpResendFloodLimiter,
    abdmOtpGenerateUserLimiter,
    abdmOtpVerifyLimiter,
    abdmStatusLimiter
} = require('../../middleware/rateLimiter');
const abhaController = require('./abha.controller');

// All ABHA routes require verified authentication + strict RBAC & tenant/ownership checks
router.use(verifyToken);

// 1. Status & Consent v1.4
router.get('/consent-template', abhaController.authorizeAbhaConsentTemplateAccess, abdmStatusLimiter, abhaController.getConsentTemplate);
router.post('/consent', abhaController.authorizeAbhaTemplateAccess, abdmStatusLimiter, abhaController.recordConsent);
router.get('/consent/history/:patientId', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getConsentHistory);
router.post('/consent/withdraw', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.withdrawConsent);
router.get('/status/:patientId', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getStatus);

// 2. Link Existing ABHA by 14-digit ABHA Number
router.post('/link/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startLink);
router.post('/link/resend', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendLink);
router.post('/link/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyLink);

// 3. Create New ABHA (Aadhaar OTP + secondary mobile/email/suggestions/custom address)
router.post('/create/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startCreate);
router.post('/create/resend', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendCreate);
router.post('/create/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyCreate);
router.post('/create/mobile/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startCreateMobile);
router.post('/create/mobile/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyCreateMobile);
router.post('/create/email/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startCreateEmail);
router.post('/create/email/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyCreateEmail);
router.get('/create/suggestions/:patientId', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getCreateSuggestions);
router.post('/create/abha-address', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.createAbhaAddress);

// 4. Link via ABHA Address (PHR Login)
router.post('/address/search', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.searchAddress);
router.post('/address/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startAddress);
router.post('/address/resend', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendAddress);
router.post('/address/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyAddress);

// 5. Find / Recover ABHA by Mobile
router.post('/find-mobile/search', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.searchMobile);
router.post('/find-mobile/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startFindMobile);
router.post('/find-mobile/resend', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendFindMobile);
router.post('/find-mobile/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyFindMobile);

// 6. Verify / Login via Aadhaar (Existing check with ABDM-1114 create fallback)
router.post('/aadhaar-login/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startAadhaarLogin);
router.post('/aadhaar-login/resend', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendAadhaarLogin);
router.post('/aadhaar-login/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyAadhaarLogin);

// 7. Verified Profile Actions (Card, QR, Update Mobile, Lookup, Unlink)
router.get('/card/:patientId', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getAbhaCard);
router.get('/qr/:patientId', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getAbhaQr);
router.post('/profile/update-mobile/start', abhaController.authorizeAbhaAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startUpdateMobile);
router.post('/profile/update-mobile/verify', abhaController.authorizeAbhaAccess, abdmOtpVerifyLimiter, abhaController.verifyUpdateMobile);
router.post('/lookup', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.lookupPatient);
router.post('/unlink', abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.unlinkAbha);

// 8. Phase 4: Pre-Registration ABHA Flows (Hospital & Clinic Intake before Patient ID saved)
router.post('/pre-reg/start', abhaController.authorizeAbhaPreRegAccess, abdmOtpGenerateUserLimiter, abdmOtpGenerateLimiter, abhaController.startPreReg);
router.post('/pre-reg/resend', abhaController.authorizeAbhaPreRegAccess, abdmOtpGenerateUserLimiter, abdmOtpResendFloodLimiter, abdmOtpResendLimiter, abhaController.resendPreReg);
router.post('/pre-reg/verify', abhaController.authorizeAbhaPreRegAccess, abdmOtpVerifyLimiter, abhaController.verifyPreReg);

// 9. Phase 4: Identity Verification Manual Reviews & Read-Only Mapping Audit
router.get('/audit-mappings', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.auditMappings);
router.get('/reviews', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.listReviews);
router.post('/reviews/:reviewId/resolve', abhaController.authorizeAbhaFacilityStaffOnly, abdmStatusLimiter, abhaController.resolveReview);

router.get('/profile/:patientId', verifyToken, abhaController.authorizeAbhaAccess, abdmStatusLimiter, abhaController.getProfile);
router.post('/create/mobile/resend', verifyToken, abhaController.authorizeAbhaAccess, abdmOtpResendLimiter, abhaController.resendCreateMobile);
router.post('/create/email/resend', verifyToken, abhaController.authorizeAbhaAccess, abdmOtpResendLimiter, abhaController.resendCreateEmail);
router.post('/profile/update-mobile/resend', verifyToken, abhaController.authorizeAbhaAccess, abdmOtpResendLimiter, abhaController.resendUpdateMobile);

router.get('/pre-reg/suggestions', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmStatusLimiter, abhaController.getPreRegSuggestions);
router.post('/pre-reg/abha-address', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmOtpVerifyLimiter, abhaController.createPreRegAbhaAddress);
router.post('/pre-reg/mobile/start', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmOtpGenerateLimiter, abhaController.startPreRegMobile);
router.post('/pre-reg/mobile/verify', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmOtpVerifyLimiter, abhaController.verifyPreRegMobile);
router.post('/pre-reg/email/start', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmOtpGenerateLimiter, abhaController.startPreRegEmail);
router.post('/pre-reg/email/verify', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmOtpVerifyLimiter, abhaController.verifyPreRegEmail);
router.get('/pre-reg/card/:sessionId', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmStatusLimiter, abhaController.getPreRegCard);
router.get('/pre-reg/qr/:sessionId', verifyToken, abhaController.authorizeAbhaPreRegAccess, abdmStatusLimiter, abhaController.getPreRegQr);

module.exports = router;
