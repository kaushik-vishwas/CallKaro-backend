/**
 * Unified account index: one phone and one email across callers and receivers.
 *
 * Availability checks look at BOTH the AccountIndex and the legacy collections,
 * so duplicates are blocked even before the backfill has run.
 */
const AccountIndex = require('../models/AccountIndex');
const Caller = require('../models/Caller');
const Receiver = require('../models/Receiver');

class AccountConflictError extends Error {
  constructor(message = 'An account already exists with this email or mobile number.') {
    super(message);
    this.code = 'ACCOUNT_CONFLICT';
  }
}

const norm = v => String(v || '').trim().toLowerCase();

/** Throws AccountConflictError if email or phone already belongs to any account. */
async function assertAvailable({email = '', phone = ''}) {
  const e = norm(email);
  const p = String(phone || '').trim();
  if (!e && !p) return;

  const indexOr = [...(e ? [{email: e}] : []), ...(p ? [{phone: p}] : [])];
  const callerOr = [...(e ? [{email: e}] : []), ...(p ? [{phone: p}] : [])];
  const receiverOr = [...(e ? [{loginEmail: e}] : []), ...(p ? [{phone: p}] : [])];

  const [indexHit, callerHit, receiverHit] = await Promise.all([
    AccountIndex.findOne({$or: indexOr}).select('_id').lean(),
    Caller.findOne({$or: callerOr}).select('id').lean(),
    Receiver.findOne({$or: receiverOr}).select('id').lean(),
  ]);
  if (indexHit || callerHit || receiverHit) throw new AccountConflictError();
}

/** Records an account in the index. A unique-key clash becomes AccountConflictError. */
async function registerAccount({role, refId, email = '', phone = ''}) {
  try {
    return await AccountIndex.create({
      role,
      refId: String(refId),
      email: norm(email),
      phone: String(phone || ''),
    });
  } catch (error) {
    if (error?.code === 11000) throw new AccountConflictError();
    throw error;
  }
}

async function findByEmail(email) {
  const e = norm(email);
  if (!e) return null;
  return AccountIndex.findOne({email: e}).lean();
}

async function findByPhone(phone) {
  const p = String(phone || '').trim();
  if (!p) return null;
  return AccountIndex.findOne({phone: p}).lean();
}

/**
 * PURE backfill planner. Given existing callers and receivers (plain objects),
 * returns the index rows to write and any conflicts. Writes nothing.
 * If conflicts exist, the backfill must not be applied.
 */
function planBackfill({callers = [], receivers = [], normalizeMobile = v => v}) {
  const rows = [];
  const conflicts = [];
  const seenEmail = new Map();
  const seenPhone = new Map();

  const add = (row, label) => {
    if (row.email) {
      if (seenEmail.has(row.email)) {
        conflicts.push({type: 'duplicate_email', email: row.email, accounts: [seenEmail.get(row.email), label]});
      } else seenEmail.set(row.email, label);
    }
    if (row.phone) {
      if (seenPhone.has(row.phone)) {
        conflicts.push({type: 'duplicate_phone', accounts: [seenPhone.get(row.phone), label]});
      } else seenPhone.set(row.phone, label);
    }
    rows.push(row);
  };

  for (const c of callers) {
    const phone = normalizeMobile(c.phone) || '';
    add(
      {role: 'caller', refId: String(c.id), email: norm(c.email), phone},
      `caller:${c.id}`,
    );
  }
  for (const r of receivers) {
    const phone = normalizeMobile(r.phone) || '';
    add(
      {role: 'receiver', refId: String(r.id), email: norm(r.loginEmail), phone},
      `receiver:${r.id}`,
    );
  }
  return {rows, conflicts, ok: conflicts.length === 0};
}

module.exports = {
  AccountConflictError,
  assertAvailable,
  registerAccount,
  findByEmail,
  findByPhone,
  planBackfill,
};
