'use strict';
/**
 * abdmHip.routes.js — ABDM M2 (HIP HIE-CM v3) Endpoints
 * Planned base mount (Phase 4): /api/abdm/hip
 */

const express = require('express');
const router = express.Router();
const { verifyToken } = require('../../middleware/auth.middleware');
const controller = require('./abdmHip.controller');

router.use(verifyToken, controller.authorizeHipAccess);

// Care Contexts
router.get('/patients/:patientId/care-contexts', controller.listPatientCareContexts);
router.get('/patients/:patientId/source-records', controller.listPatientSourceRecords);
router.post('/care-contexts', controller.createCareContext);

// HIP-Initiated Linking Tokens & Submission
router.get('/patients/:patientId/link-token/status', controller.getLinkTokenStatus);
router.post('/patients/:patientId/link-token/generate', controller.generateLinkToken);
router.post('/patients/:patientId/care-contexts/link', controller.linkPatientCareContexts);

// Context Update & SMS Deep-Link Invitation
router.post('/care-contexts/:referenceNumber/notify', controller.notifyContextUpdate);
router.get('/patients/:patientId/sms-notifications', controller.listPatientSmsNotifications);
router.post('/patients/:patientId/sms-notify', controller.sendSmsDeepLink);
router.post('/patients/:patientId/clinical-records', controller.addPatientClinicalRecord);

// M2 Consent Artefacts, FHIR Preview & Health Information Transfers
router.get('/consents', controller.listConsents);
router.get('/data-transfers', controller.listDataTransfers);
router.get('/patients/:patientId/fhir-preview/:referenceNumber', controller.previewFhirBundle);
router.post('/data-transfers/:transactionId/retry', controller.retryDataTransfer);

module.exports = router;
