'use strict';
/**
 * audit-abdm-hip-mappings.js
 *
 * Non-destructive audit & safe status-metadata backfill script for Facility ABDM HIP/HIU mappings.
 *
 * Safety Guarantees:
 *  1. Defaults strictly to DRY-RUN (read-only audit, prints summary diagnostics only).
 *  2. NEVER deletes Hospital/Clinic documents or clears existing valid HIP/HIU IDs.
 *  3. Detects case-insensitive duplicate HIP IDs, duplicate HIU IDs, placeholder IDs,
 *     invalid HIP formats, enabled-without-HIP anomalies, and unbackfilled registrationStatus.
 *  4. Under `--apply` (and ONLY when zero duplicate conflicts exist):
 *     - Backfills missing `abdm.registrationStatus` (`REGISTERED` if enabled & valid hipId, else `NOT_REGISTERED`).
 *     - Backfills missing `abdm.environment` from config.
 *     - NEVER modifies existing `hipId`, `hiuId`, or existing explicit `registrationStatus`.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const connectDB = require('../src/db/db');
const Hospital = require('../src/models/hospital.model');
const abdmConfig = require('../src/modules/abdm/abdm.config');

const HIP_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const KNOWN_PLACEHOLDER_IDS = new Set([
    'IN1234567890',
    'M365_HOSP_1',
    'HIP-1',
    'TEST_HIP',
    'DEMO_HIP',
    'SAMPLE_HIP',
]);

async function runAudit({ apply = false, closeConnection = true } = {}) {
    if (mongoose.connection.readyState !== 1) {
        await connectDB();
    }

    const hospitals = await Hospital.find({})
        .select('_id name clinicType hospitalCode clinicCode isActive abdm')
        .lean();

    const hipBuckets = new Map();
    const hiuBuckets = new Map();
    const invalidFormat = [];
    const placeholders = [];
    const enabledWithoutHip = [];
    const needsStatusBackfill = [];
    const summaryRows = [];

    for (const h of hospitals) {
        const abdm = h.abdm || {};
        const hipId = abdm.hipId ? String(abdm.hipId).trim() : null;
        const hiuId = abdm.hiuId ? String(abdm.hiuId).trim() : null;
        const enabled = Boolean(abdm.enabled);
        const facilityType = h.clinicType === 'clinic' ? 'clinic' : 'hospital';
        const effectiveStatus = abdm.registrationStatus
            || (hipId && enabled ? 'REGISTERED' : 'NOT_REGISTERED');

        if (hipId) {
            const key = hipId.toLowerCase();
            if (!hipBuckets.has(key)) hipBuckets.set(key, []);
            hipBuckets.get(key).push({ id: String(h._id), name: h.name, hipId });
            if (!HIP_ID_RE.test(hipId)) {
                invalidFormat.push({ id: String(h._id), name: h.name, hipId });
            }
            if (KNOWN_PLACEHOLDER_IDS.has(hipId.toUpperCase())) {
                placeholders.push({ id: String(h._id), name: h.name, hipId });
            }
        }
        if (hiuId) {
            const key = hiuId.toLowerCase();
            if (!hiuBuckets.has(key)) hiuBuckets.set(key, []);
            hiuBuckets.get(key).push({ id: String(h._id), name: h.name, hiuId });
            if (!HIP_ID_RE.test(hiuId)) {
                invalidFormat.push({ id: String(h._id), name: h.name, hiuId });
            }
        }
        if (enabled && !hipId) {
            enabledWithoutHip.push({ id: String(h._id), name: h.name });
        }
        if (!abdm.registrationStatus || !abdm.environment) {
            needsStatusBackfill.push({
                _id: h._id,
                name: h.name,
                hasHipId: Boolean(hipId),
                targetStatus: effectiveStatus,
                targetEnvironment: abdm.environment || abdmConfig.env || 'sandbox',
                missingStatus: !abdm.registrationStatus,
                missingEnv: !abdm.environment,
            });
        }

        summaryRows.push({
            hospitalId: String(h._id),
            name: h.name,
            facilityType,
            isActive: h.isActive !== false,
            hipId,
            hiuId,
            enabled,
            registrationStatus: effectiveStatus,
            environment: abdm.environment || abdmConfig.env || 'sandbox',
            lastMappedAt: abdm.lastMappedAt || null,
            lastRegisteredAt: abdm.lastRegisteredAt || null,
            lastVerifiedAt: abdm.lastVerifiedAt || null,
            historyCount: Array.isArray(abdm.registrationHistory) ? abdm.registrationHistory.length : 0,
        });
    }

    const duplicateHipIds = Array.from(hipBuckets.entries())
        .filter(([, list]) => list.length > 1)
        .map(([key, list]) => ({ normalizedHipId: key, facilities: list }));
    const duplicateHiuIds = Array.from(hiuBuckets.entries())
        .filter(([, list]) => list.length > 1)
        .map(([key, list]) => ({ normalizedHiuId: key, facilities: list }));

    let appliedCount = 0;
    if (apply) {
        if (duplicateHipIds.length > 0 || duplicateHiuIds.length > 0) {
            throw new Error(
                `Refusing --apply: detected ${duplicateHipIds.length} duplicate HIP ID(s) and ${duplicateHiuIds.length} duplicate HIU ID(s). Resolve duplicates manually first.`
            );
        }
        for (const item of needsStatusBackfill) {
            const setFields = {};
            if (item.missingStatus) setFields['abdm.registrationStatus'] = item.targetStatus;
            if (item.missingEnv) setFields['abdm.environment'] = item.targetEnvironment;
            if (Object.keys(setFields).length > 0) {
                await Hospital.updateOne({ _id: item._id }, { $set: setFields });
                appliedCount += 1;
            }
        }
    }

    const report = {
        mode: apply ? 'APPLY' : 'DRY_RUN',
        environment: abdmConfig.env || 'sandbox',
        totalFacilities: hospitals.length,
        mappedFacilities: summaryRows.filter((r) => Boolean(r.hipId)).length,
        registeredFacilities: summaryRows.filter((r) => r.registrationStatus === 'REGISTERED').length,
        duplicateHipIds,
        duplicateHiuIds,
        invalidFormat,
        placeholders,
        enabledWithoutHip,
        needsStatusBackfillCount: needsStatusBackfill.length,
        appliedCount,
        facilities: summaryRows,
    };

    if (closeConnection && mongoose.connection.readyState === 1) {
        await mongoose.disconnect();
    }
    return report;
}

if (require.main === module) {
    const apply = process.argv.includes('--apply');
    runAudit({ apply, closeConnection: true })
        .then((report) => {
            console.log(JSON.stringify(report, null, 2));
            const hasBlockingConflict = report.duplicateHipIds.length > 0
                || report.duplicateHiuIds.length > 0
                || report.invalidFormat.length > 0;
            process.exit(hasBlockingConflict ? 2 : 0);
        })
        .catch((err) => {
            console.error('ABDM HIP mapping audit failed:', err.message);
            process.exit(1);
        });
}

module.exports = { runAudit, HIP_ID_RE, KNOWN_PLACEHOLDER_IDS };
