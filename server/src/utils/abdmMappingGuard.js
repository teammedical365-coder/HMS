'use strict';

/**
 * Shared ABHA normalization, duplicate-prevention, and query-update guard utilities
 * for Hospital patients (`User`), Simple Clinic patients (`ClinicPatient`), and Tenant DB `User` models.
 *
 * Ensures empty strings are normalized to `null` (compatible with MongoDB `$type: 'string', $gt: ''`
 * partial unique indexes) and prevents linking the same ABHA number/address to multiple patients
 * within the same tenant on both `.save()` and query-based updates (`findOneAndUpdate`, `updateOne`, `updateMany`).
 */

function normalizeAbdmSubdoc(abdmObj) {
    if (!abdmObj || typeof abdmObj !== 'object') return;
    if (abdmObj.abhaNumber !== undefined) {
        const cleanNum = abdmObj.abhaNumber ? String(abdmObj.abhaNumber).trim() : '';
        abdmObj.abhaNumber = cleanNum || null;
    }
    if (abdmObj.abhaAddress !== undefined) {
        const cleanAddr = abdmObj.abhaAddress ? String(abdmObj.abhaAddress).trim().toLowerCase() : '';
        abdmObj.abhaAddress = cleanAddr || null;
    }
}

function normalizeAndExtractAbdmFromUpdate(update) {
    if (!update || typeof update !== 'object') {
        return { touchesAbdmKeys: false, abhaNumber: undefined, abhaAddress: undefined };
    }

    let touchesAbdmKeys = false;
    let abhaNumber;
    let abhaAddress;

    const inspectContainer = (container) => {
        if (!container || typeof container !== 'object') return;
        if (container.abdm && typeof container.abdm === 'object') {
            normalizeAbdmSubdoc(container.abdm);
            if (container.abdm.abhaNumber !== undefined) {
                touchesAbdmKeys = true;
                abhaNumber = container.abdm.abhaNumber;
            }
            if (container.abdm.abhaAddress !== undefined) {
                touchesAbdmKeys = true;
                abhaAddress = container.abdm.abhaAddress;
            }
        }
        if (Object.prototype.hasOwnProperty.call(container, 'abdm.abhaNumber')) {
            touchesAbdmKeys = true;
            const raw = container['abdm.abhaNumber'];
            const clean = raw ? String(raw).trim() : '';
            container['abdm.abhaNumber'] = clean || null;
            abhaNumber = container['abdm.abhaNumber'];
        }
        if (Object.prototype.hasOwnProperty.call(container, 'abdm.abhaAddress')) {
            touchesAbdmKeys = true;
            const raw = container['abdm.abhaAddress'];
            const clean = raw ? String(raw).trim().toLowerCase() : '';
            container['abdm.abhaAddress'] = clean || null;
            abhaAddress = container['abdm.abhaAddress'];
        }
    };

    inspectContainer(update);
    inspectContainer(update.$set);
    inspectContainer(update.$setOnInsert);

    return { touchesAbdmKeys, abhaNumber, abhaAddress };
}

async function assertUniqueAbdmMappingForModel({
    model,
    tenantField,
    tenantId,
    excludePatientId = null,
    abhaNumber = null,
    abhaAddress = null,
    mrnField = 'patientId',
    facilityLabel = 'facility',
}) {
    if (!tenantId || !model) return;
    const or = [];
    if (abhaNumber && String(abhaNumber).trim()) {
        or.push({ 'abdm.abhaNumber': String(abhaNumber).trim() });
    }
    if (abhaAddress && String(abhaAddress).trim()) {
        or.push({ 'abdm.abhaAddress': String(abhaAddress).trim().toLowerCase() });
    }
    if (!or.length) return;

    const query = { [tenantField]: tenantId, $or: or };
    if (excludePatientId) {
        query._id = { $ne: excludePatientId };
    }

    const selectFields = mrnField === 'patientUid' ? '_id patientUid' : '_id patientId mrn';
    let q = model.findOne(query);
    if (q && typeof q.select === 'function') q = q.select(selectFields);
    if (q && typeof q.lean === 'function') q = q.lean();
    const conflict = await q;

    if (conflict) {
        const err = new Error(`This ABHA profile is already linked to another patient record in this ${facilityLabel}.`);
        err.status = 409;
        err.code = 11000;
        err.existingPatientId = conflict._id;
        if (mrnField === 'patientUid') {
            err.existingPatientUid = conflict.patientUid || null;
        } else {
            err.existingMrn = conflict.patientId || conflict.mrn || null;
        }
        throw err;
    }
}

function attachAbdmMappingGuards(schema, { tenantField, mrnField = 'patientId', facilityLabel = 'facility' }) {
    schema.statics.normalizeAbdmSubdoc = normalizeAbdmSubdoc;

    schema.statics.assertUniqueAbdmMapping = async function (params = {}) {
        const tenantId = params[tenantField] || params.hospitalId || params.clinicId;
        return assertUniqueAbdmMappingForModel({
            model: params.lookupModel || this,
            tenantField,
            tenantId,
            excludePatientId: params.excludePatientId || null,
            abhaNumber: params.abhaNumber || null,
            abhaAddress: params.abhaAddress || null,
            mrnField,
            facilityLabel,
        });
    };

    schema.pre('save', async function (next) {
        try {
            if (this.abdm) {
                normalizeAbdmSubdoc(this.abdm);
                const tenantId = this[tenantField];
                if (
                    tenantId &&
                    (this.isModified('abdm') || this.isModified('abdm.abhaNumber') || this.isModified('abdm.abhaAddress'))
                ) {
                    const dbReady = this.constructor?.db?.readyState === 1;
                    if (dbReady && (this.abdm.abhaNumber || this.abdm.abhaAddress)) {
                        await this.constructor.assertUniqueAbdmMapping({
                            [tenantField]: tenantId,
                            excludePatientId: this._id,
                            abhaNumber: this.abdm.abhaNumber,
                            abhaAddress: this.abdm.abhaAddress,
                        });
                    }
                }
            }
            return next();
        } catch (err) {
            return next(err);
        }
    });

    async function guardQueryUpdate(next) {
        try {
            const update = this.getUpdate ? this.getUpdate() : null;
            const extracted = normalizeAndExtractAbdmFromUpdate(update);
            if (!extracted.touchesAbdmKeys) {
                return next();
            }

            if (!extracted.abhaNumber && !extracted.abhaAddress) {
                return next();
            }

            const dbReady = this.model?.db?.readyState === 1;
            if (!dbReady) {
                return next();
            }

            const filter = (this.getFilter ? this.getFilter() : this._conditions) || {};
            let excludePatientId = filter._id || null;
            let tenantId = filter[tenantField] || (update.$set && update.$set[tenantField]) || update[tenantField] || null;

            if (!excludePatientId || !tenantId) {
                const targetDoc = await this.model.findOne(filter).select(`_id ${tenantField}`).lean();
                if (targetDoc) {
                    if (!excludePatientId) excludePatientId = targetDoc._id;
                    if (!tenantId) tenantId = targetDoc[tenantField];
                }
            }

            if (tenantId) {
                await this.model.assertUniqueAbdmMapping({
                    [tenantField]: tenantId,
                    excludePatientId,
                    abhaNumber: extracted.abhaNumber || null,
                    abhaAddress: extracted.abhaAddress || null,
                });
            }
            return next();
        } catch (err) {
            return next(err);
        }
    }

    schema.pre('findOneAndUpdate', guardQueryUpdate);
    schema.pre('updateOne', guardQueryUpdate);
    schema.pre('updateMany', async function (next) {
        try {
            const update = this.getUpdate ? this.getUpdate() : null;
            const extracted = normalizeAndExtractAbdmFromUpdate(update);
            if (extracted.touchesAbdmKeys && (extracted.abhaNumber || extracted.abhaAddress)) {
                const err = new Error('Bulk assigning the same ABHA number or ABHA address across multiple records is prohibited.');
                err.status = 409;
                err.code = 11000;
                return next(err);
            }
            return next();
        } catch (err) {
            return next(err);
        }
    });
}

module.exports = {
    normalizeAbdmSubdoc,
    normalizeAndExtractAbdmFromUpdate,
    assertUniqueAbdmMappingForModel,
    attachAbdmMappingGuards,
};
