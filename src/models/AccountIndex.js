const mongoose = require('mongoose');

/**
 * Unified account index across the separate Caller and Receiver collections.
 * Enforces one phone and one email per account across both roles, so unified
 * login can resolve an account and duplicates cannot be created.
 * Existing collections are unchanged; this index points at them by role + refId.
 */
const accountIndexSchema = new mongoose.Schema(
  {
    role: {type: String, required: true, enum: ['caller', 'receiver']},
    refId: {type: String, required: true},
    email: {type: String, default: '', lowercase: true, trim: true},
    phone: {type: String, default: ''},
  },
  {timestamps: true},
);

accountIndexSchema.index({role: 1, refId: 1}, {unique: true});
accountIndexSchema.index(
  {email: 1},
  {unique: true, partialFilterExpression: {email: {$type: 'string', $gt: ''}}},
);
accountIndexSchema.index(
  {phone: 1},
  {unique: true, partialFilterExpression: {phone: {$type: 'string', $gt: ''}}},
);

module.exports = mongoose.model('AccountIndex', accountIndexSchema, 'account_index');
