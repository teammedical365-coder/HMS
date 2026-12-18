const mongoose = require('mongoose');

const DEFAULT_SUPPORT_PHONE = (process.env.PLATFORM_SUPPORT_PHONE || '7255990532').trim();
const DEFAULT_SUPPORT_EMAIL = (process.env.PLATFORM_SUPPORT_EMAIL || 'support@medical365.in').trim();
const AI_TOKENS_CONTACT_KEY = 'ai_tokens_support_contact';

const platformSettingsSchema = new mongoose.Schema({
    key: {
        type: String,
        required: true,
        unique: true,
        trim: true
    },
    supportPhone: {
        type: String,
        default: DEFAULT_SUPPORT_PHONE,
        trim: true
    },
    supportEmail: {
        type: String,
        default: DEFAULT_SUPPORT_EMAIL,
        trim: true,
        lowercase: true
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    updatedByName: {
        type: String,
        default: ''
    }
}, { timestamps: true });

platformSettingsSchema.statics.getSupportContact = async function getSupportContact() {
    if (mongoose.connection.readyState !== 1) {
        return {
            phone: DEFAULT_SUPPORT_PHONE,
            email: DEFAULT_SUPPORT_EMAIL
        };
    }
    try {
        const doc = await this.findOne({ key: AI_TOKENS_CONTACT_KEY }).lean();
        return {
            phone: (doc?.supportPhone || DEFAULT_SUPPORT_PHONE).trim(),
            email: (doc?.supportEmail || DEFAULT_SUPPORT_EMAIL).trim()
        };
    } catch (_) {
        return {
            phone: DEFAULT_SUPPORT_PHONE,
            email: DEFAULT_SUPPORT_EMAIL
        };
    }
};

platformSettingsSchema.statics.updateSupportContact = async function updateSupportContact({ phone, email, userId = null, userName = '' }) {
    const cleanPhone = String(phone || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();

    const doc = await this.findOneAndUpdate(
        { key: AI_TOKENS_CONTACT_KEY },
        {
            $set: {
                key: AI_TOKENS_CONTACT_KEY,
                supportPhone: cleanPhone || DEFAULT_SUPPORT_PHONE,
                supportEmail: cleanEmail || DEFAULT_SUPPORT_EMAIL,
                updatedBy: userId || null,
                updatedByName: userName || ''
            }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    return {
        phone: doc.supportPhone,
        email: doc.supportEmail,
        updatedAt: doc.updatedAt
    };
};

module.exports = mongoose.model('PlatformSettings', platformSettingsSchema);
module.exports.DEFAULT_SUPPORT_PHONE = DEFAULT_SUPPORT_PHONE;
module.exports.DEFAULT_SUPPORT_EMAIL = DEFAULT_SUPPORT_EMAIL;
