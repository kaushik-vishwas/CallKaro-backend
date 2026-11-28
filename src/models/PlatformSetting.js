const mongoose = require('mongoose');

/** Generic admin-editable platform setting (one document per key). */
const platformSettingSchema = new mongoose.Schema(
  {
    key: {type: String, required: true, unique: true, index: true},
    value: {type: Number, default: null},
    text: {type: String, default: null},
  },
  {timestamps: true},
);

module.exports = mongoose.model('PlatformSetting', platformSettingSchema);
