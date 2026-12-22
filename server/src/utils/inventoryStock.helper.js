/**
 * Shared Inventory stock & unit-conversion helper for Pharmacy Orders,
 * Walk-in Billing, and Patient Returns.
 */

const PACK_UNITS = ['Strip', 'Capsules', 'Tablets'];

const escapeMedicineRegex = (str) => {
    let escaped = '';
    const s = String(str || '');
    for (let i = 0; i < s.length; i += 1) {
        const ch = s[i];
        if (['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'].includes(ch)) {
            escaped += '\\' + ch;
        } else {
            escaped += ch;
        }
    }
    return escaped;
};

function isInventoryExpired(invItem) {
    if (!invItem || !invItem.expiryDate) return false;
    const exp = new Date(invItem.expiryDate);
    if (Number.isNaN(exp.getTime())) return false;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const expStart = new Date(exp);
    expStart.setHours(0, 0, 0, 0);
    return expStart < todayStart;
}

/**
 * Resolve an Inventory document scoped to hospitalId, preferring explicit ID match
 * and falling back to non-expired normalized medicine name match before expired batches.
 */
async function resolveInventoryItem(InventoryModel, hospitalScope = {}, { inventoryId, medicineId, medicineName } = {}) {
    const candidateId = inventoryId || medicineId;
    if (candidateId) {
        try {
            const byId = await InventoryModel.findOne({ _id: candidateId, ...hospitalScope });
            if (byId) return byId;
        } catch {
            // Invalid ObjectId format falls through to name matching
        }
    }

    if (!medicineName) return null;
    const rawName = String(medicineName).trim();
    const baseName = rawName.includes(' - ')
        ? rawName.substring(0, rawName.lastIndexOf(' - ')).trim()
        : rawName;
    const escaped = escapeMedicineRegex(baseName.toLowerCase());
    if (!escaped) return null;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const activeExpiryFilter = { $or: [{ expiryDate: null }, { expiryDate: { $gte: todayStart } }] };

    let invItem = await InventoryModel.findOne({
        name: { $regex: new RegExp(`^${escaped}$`, 'i') },
        ...hospitalScope,
        ...activeExpiryFilter
    });
    if (!invItem) {
        invItem = await InventoryModel.findOne({
            name: { $regex: new RegExp(`^${escaped}$`, 'i') },
            ...hospitalScope
        });
    }
    if (!invItem) {
        invItem = await InventoryModel.findOne({
            name: { $regex: escaped, $options: 'i' },
            ...hospitalScope,
            ...activeExpiryFilter
        });
    }
    if (!invItem) {
        invItem = await InventoryModel.findOne({
            name: { $regex: escaped, $options: 'i' },
            ...hospitalScope
        });
    }
    return invItem;
}

/**
 * Deduct stock/volume atomically in memory on a fetched Inventory document.
 * - Multi-dose items (isMultiDose === true):
 *   - mode === 'volume': deducts `volume` from openUnitVolume, opening sealed stock packs as needed.
 *   - mode === 'pack': deducts sealed packs from `invItem.stock` (packVolume intact).
 * - Standard items (isMultiDose === false):
 *   - deducts `stockUnits` directly from `invItem.stock` (already scaled by unitsPerStrip if applicable).
 */
function applyInventoryDeduction(invItem, { mode = 'standard', stockUnits = 0, volume = 0 } = {}) {
    if (!invItem) return { stockDeducted: 0, volumeDeducted: 0 };

    if (invItem.isMultiDose) {
        const packVol = Math.max(1, Number(invItem.packVolume) || 1);
        let sealedStock = Math.max(0, Number(invItem.stock) || 0);
        let openVol = Math.max(0, Number(invItem.openUnitVolume) || 0);

        if (mode === 'volume') {
            const targetVol = Math.max(0, Number(volume) || 0);
            const totalAvailVol = (sealedStock * packVol) + openVol;
            const actualDeducted = Math.min(totalAvailVol, targetVol);
            let remaining = actualDeducted;

            while (remaining > 0) {
                if (openVol >= remaining) {
                    openVol -= remaining;
                    remaining = 0;
                } else {
                    remaining -= openVol;
                    openVol = 0;
                    if (sealedStock > 0) {
                        sealedStock -= 1;
                        openVol = packVol;
                    } else {
                        break;
                    }
                }
            }

            invItem.stock = sealedStock;
            invItem.openUnitVolume = Number(openVol.toFixed(4));
            return { stockDeducted: 0, volumeDeducted: Number(actualDeducted.toFixed(4)) };
        }

        // Full-pack / vial deduction on multi-dose items
        const packsToDeduct = Math.min(sealedStock, Math.max(0, Number(stockUnits) || 0));
        invItem.stock = Math.max(0, sealedStock - packsToDeduct);
        return { stockDeducted: packsToDeduct, volumeDeducted: 0 };
    }

    const unitsToDeduct = Math.min(
        Math.max(0, Number(invItem.stock) || 0),
        Math.max(0, Number(stockUnits) || 0)
    );
    invItem.stock = Math.max(0, (Number(invItem.stock) || 0) - unitsToDeduct);
    return { stockDeducted: unitsToDeduct, volumeDeducted: 0 };
}

/**
 * Restore returned stock/volume onto an Inventory document.
 * When openUnitVolume meets/exceeds packVolume on multi-dose items, rolls over into sealed stock packs.
 */
function applyInventoryRestoration(invItem, { mode = 'standard', stockUnits = 0, volume = 0 } = {}) {
    if (!invItem) return { stockRestored: 0, volumeRestored: 0 };

    if (invItem.isMultiDose) {
        const packVol = Math.max(1, Number(invItem.packVolume) || 1);
        let sealedStock = Math.max(0, Number(invItem.stock) || 0);
        let openVol = Math.max(0, Number(invItem.openUnitVolume) || 0);

        if (mode === 'volume' && Number(volume) > 0) {
            const restored = Math.max(0, Number(volume) || 0);
            openVol += restored;
            while (openVol >= packVol) {
                sealedStock += 1;
                openVol -= packVol;
            }
            invItem.stock = sealedStock;
            invItem.openUnitVolume = Number(openVol.toFixed(4));
            return { stockRestored: 0, volumeRestored: restored };
        }

        const packsToRestore = Math.max(0, Number(stockUnits) || 0);
        invItem.stock = sealedStock + packsToRestore;
        return { stockRestored: packsToRestore, volumeRestored: 0 };
    }

    const unitsToRestore = Math.max(0, Number(stockUnits) || 0);
    invItem.stock = Math.max(0, (Number(invItem.stock) || 0) + unitsToRestore);
    return { stockRestored: unitsToRestore, volumeRestored: 0 };
}

module.exports = {
    PACK_UNITS,
    escapeMedicineRegex,
    isInventoryExpired,
    resolveInventoryItem,
    applyInventoryDeduction,
    applyInventoryRestoration
};
