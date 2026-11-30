const mongoose = require('mongoose');

const otRoomSchema = new mongoose.Schema({
    hospitalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Hospital', required: true, index: true },
    name: { type: String, required: true, trim: true },
    roomNumber: { type: String, trim: true, default: '' },
    roomType: { type: String, trim: true, default: 'General OT' },
    department: { type: String, trim: true, default: 'General Surgery' },
    location: { type: String, trim: true, default: '' },
    equipment: [{ type: String, trim: true }],
    isActive: { type: Boolean, default: true, index: true },
    status: {
        type: String,
        enum: ['Available', 'Scheduled', 'Occupied', 'In OT', 'Maintenance', 'Unavailable'],
        default: 'Available'
    },
    notes: { type: String, default: '' }
}, { timestamps: true });

// Ensure unique OT room names per hospital
otRoomSchema.index({ hospitalId: 1, name: 1 }, { unique: true });

module.exports = mongoose.model('OTRoom', otRoomSchema);
