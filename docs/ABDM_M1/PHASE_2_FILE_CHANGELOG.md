# Medical365 HMS — ABDM HIE-CM v3 Milestone 1: Phase 2 File Changelog

- **Date:** 2026-12-02
- **Phase:** Phase 2 Backend Security & Data/Client Foundation Only

---

## Created Files

| File | Purpose & Key Symbols Added |
|---|---|
| `server/src/models/abdmConsentAgreement.model.js` | New append-only Consent History Mongoose model (`AbdmConsentAgreement`): `consentCode` (`'abha-enrollment'`), `consentVersion` (`'1.4'`), `entityType` (`'PRIVATE'`), `purpose`, `language`, explicit `status` (`GRANTED | WITHDRAWN | EXPIRED`), `termsAccepted`, 5 `declarations` (`aadhaarAuthVoluntary`, `alternateDocumentOptIn`, `legacyRecordLinking`, `healthRecordSharing`, `anonymizedPublicHealthUse`), `workerConfirmation`, `beneficiaryConfirmation`, `parentConsentId`, immutable `pre('save')` + blocked direct update hooks, `recordGrant()`, `recordWithdrawal()`, `hasActiveGrantedConsent()`. |
| `server/scripts/migrate-abdm-unique-indexes.js` | Non-destructive dry-run-by-default DB audit and `--apply` partial unique index migration script for `users` (`unique_hospital_abdm_abhaNumber`, `unique_hospital_abdm_abhaAddress`) and `clinicpatients` audit (`runAuditAndMigration`, `scanCollectionDuplicates`, `TARGET_USER_INDEXES`). |
| `server/test/test_abdm_m1_phase2.js` | Isolated in-process Phase 2 test suite (`13` test cases covering syntax, models, config, RSA/OAEP client, token crypto/expiry, consent immutability, duplicate guards, migration dry-run/apply, `abha.service` scope/resend, Express RBAC/tenant isolation, rate limiting). |
| `docs/ABDM_M1/PHASE_2_IMPLEMENTATION_REPORT.md` | Complete Phase 2 engineering & security report. |
| `docs/ABDM_M1/PHASE_2_FILE_CHANGELOG.md` | File-by-file change record (this document). |
| `docs/ABDM_M1/PHASE_2_TEST_REPORT.md` | Detailed Phase 2 test execution report. |

---

## Modified Files

| File | Exact Changes Made |
|---|---|
| `server/.env.example` | Added documentation/placeholders (zero secrets) for `ABDM_PHR_WEB_BASE`, `ABDM_CALLBACK_PUBLIC_KEY`, `ABDM_JWT_ISSUER`, `ABDM_JWT_AUDIENCE`, `ABDM_TOKEN_ENCRYPTION_KEY`, `ABDM_TOKEN_ENCRYPTION_PREVIOUS_KEYS`, `ABDM_REQUEST_TIMEOUT_MS`, `ABDM_RETRY_COUNT`, `ABDM_OTP_RESEND_COOLDOWN_MS=60000`, `ABDM_OTP_MAX_RESENDS=2`, `ABDM_OTP_RESEND_LOCK_MS=1800000`, `ABDM_OTP_MAX_ATTEMPTS=5`, `ABDM_TXN_TTL_MS=900000`; set default `ABDM_ALLOW_UNSIGNED_CALLBACKS=false`. |
| `server/src/modules/abdm/abdm.config.js` | Added `clampInt`, `entityType: 'PRIVATE'`, `phrWebBase`, `rawAllowUnsignedCallbacks`, configurable `timeoutMs`/`retryCount`/`retryDelayMs`, `otpPolicy` (`resendCooldownMs: 60000`, `maxResends: 2`, `resendLockMs: 1800000`, `maxVerifyAttempts: 5`, `txnTtlMs: 900000`), `paths.onShare`; hardened `validateSecurityStartup()` with `ABDM_ALLOW_UNSIGNED_CALLBACKS` production block and HTTPS/sandbox URL separation checks. |
| `server/src/modules/abdm/abdm.client.js` | Added `formatBearer`, `normalizeErrorBody` (`ArrayBuffer` decoding), `resolveOaepHashFromAlgorithm` (strict SHA-1/SHA-256 parsing, refuses unknown), `extractUserTokens`, `clearCertCache`, `getAbhaPublicKeyMaterial`; upgraded `call()` with `responseType`, `correlationId`, `maxRedirects: 0`, and controlled idempotent `GET` transient retries; updated `enrolByAadhaar` & `verifyLogin` to return `tokens`/`isNew`/`message`; implemented all M1 v3 endpoints (mobile/email secondary OTP & verify, `getEnrolAddressSuggestions`, `createAbhaAddress`, `searchAbhaByMobile`, `getProfileAccount`, `getQrCode`, `getAbhaCard`, `downloadAbhaCard`, `refreshProfileToken`, `requestUpdateMobileOtp`, `verifyUpdateMobileOtp`, PHR Web suite `/v3/phr/web/*`, and `sendPatientOnShare`). |
| `server/src/models/abdmTxn.model.js` | Expanded `flow` enum (`ABDM_TXN_FLOWS`) and `status` enum (`ABDM_TXN_STATUSES`); made `patientId` nullable for pre-reg sessions; added `sessionId`, `correlationId`, `clinicType`, `consentAgreementId`, `resendCount`, `maxResends`, `resendLockedUntil`, `consumedAt`, `sanitizedError`, encrypted temporary token fields (`encryptedXToken`, `encryptedRToken`, `encryptedTToken`, `xTokenExpiresAt`, `rTokenExpiresAt`, `tokenScope`), `setTemporaryTokens()`, `getTemporaryToken()`, `clearTemporaryTokens()`, `recordSanitizedError()`, `isExpired()`, `35m` TTL, and `toJSON`/`toObject` redaction transforms. |
| `server/src/models/user.model.js` | Extended `abdm` schema with optional metadata (`abhaAddressList`, `dayOfBirth`, `monthOfBirth`, `fullDob`, `abhaMobile`, `lastSyncedAt`); added `User.normalizeAbdmSubdoc`, `User.assertUniqueAbdmMapping`, and `pre('save')` app-layer duplicate ABHA protection within `hospitalId` (keeping schema index declaration safe until `migrate-abdm-unique-indexes.js --apply`). |
| `server/src/models/clinicPatient.model.js` | Extended `abdm` schema with optional metadata matching `User`; added `ClinicPatient.normalizeAbdmSubdoc`, `ClinicPatient.assertUniqueAbdmMapping`, and `pre('save')` duplicate guard scoped to `clinicId`. |
| `server/src/db/tenantModels.js` | Synced tenant `userSchema.abdm` fields, added compound unique partial ABDM indexes on tenant `userSchema`, and registered ABDM models (`AbdmTxn`, `AbdmConsentAgreement`, `AbdmLinkToken`, `AbdmCareContext`, `AbdmConsent`, `AbdmBridge`, `AbdmInbox`) on `getTenantModels()`. |
| `server/src/middleware/rateLimiter.js` | Updated `abdmActorPatientKey` to include `hospitalId` and `sessionId`/`patientId`; added `abdmOtpResendLimiter` (`2` max per `30m` lock window with exact M1 message), `buildAbdmStore()`, `setAbdmRateLimitStoreFactory()`, and `validateAbdmRateLimiterConfig()` shared-store production check. |
| `server/src/modules/abdm/abha.service.js` | Minimum Phase 2 compatibility & security fixes ONLY: read `config.otpPolicy` (`60s` cooldown, `2` max resends, `30m` lock), added `assertAndTrackResend`, fixed `MOBILE_OTP` scope in `startLink` (`['abha-login', 'mobile-verify']`), and stored `tokens` encrypted via `AbdmTxn` on `verifyCreate`/`verifyLink`. |
