const crypto = require('crypto');
const Receiver = require('../models/Receiver');
const Withdrawal = require('../models/Withdrawal');
const EarningLedger = require('../models/EarningLedger');
const {config} = require('../config');
const withdrawalRules = require('./withdrawalRules.service');

const {getPlatformNumber} = require('./platformSettings.service');
const feeRate = () => getPlatformNumber('withdrawFeeRate');
const minBalanceInr = () => getPlatformNumber('withdrawMinBalanceInr');
const minWithdrawInr = () => getPlatformNumber('withdrawMinAmountInr');
const OTP_TTL_MS = 5 * 60 * 1000;

function maskAccount(accountNumber) {
  const digits = String(accountNumber || '').replace(/\D/g, '');
  if (digits.length < 4) {
    return '----';
  }
  return `----${digits.slice(-4)}`;
}

function bankNameFromIfsc(ifsc) {
  const code = String(ifsc || '')
    .trim()
    .toUpperCase()
    .slice(0, 4);
  const map = {
    HDFC: 'HDFC Bank',
    SBIN: 'State Bank of India',
    ICIC: 'ICICI Bank',
    UTIB: 'Axis Bank',
    PUNB: 'Punjab National Bank',
    YESB: 'Yes Bank',
    KKBK: 'Kotak Mahindra Bank',
  };
  return map[code] || (code ? `${code} Bank` : 'Bank');
}

function publicBank(receiver) {
  const bank = receiver?.bank || {};
  const accountNumber = String(bank.accountNumber || '');
  const ifsc = String(bank.ifsc || '').toUpperCase();
  return {
    holderName: String(bank.holderName || receiver?.name || ''),
    bankName: String(bank.bankName || bankNameFromIfsc(ifsc)),
    accountType: String(bank.accountType || 'Savings'),
    accountNumber,
    accountMasked: maskAccount(accountNumber),
    ifsc,
    branch: String(bank.branch || ''),
    upiId: String(bank.upiId || ''),
    verified: Boolean(accountNumber && ifsc && bank.holderName),
  };
}

function calcFee(amountInr) {
  const amount = Math.max(0, Math.round(Number(amountInr) || 0));
  const feeInr = Math.round(amount * feeRate());
  return {
    amountInr: amount,
    feeRate: feeRate(),
    feeInr,
    netInr: Math.max(0, amount - feeInr),
  };
}

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp)).digest('hex');
}

function formatWhen(date) {
  if (!date) {
    return '';
  }
  const d = new Date(date);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `Today · ${d.toLocaleTimeString('en-IN', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) {
    return 'Yesterday';
  }
  return d.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
  });
}

function publicWithdrawal(doc) {
  const row = doc.toObject ? doc.toObject() : doc;
  return {
    id: row.id,
    amountInr: Number(row.amountInr) || 0,
    feeInr: Number(row.feeInr) || 0,
    feeRate: Number(row.feeRate) || feeRate(),
    netInr: Number(row.netInr) || 0,
    status: row.status,
    bank: row.bankSnapshot || {},
    utr: row.utr || '',
    paidAt: row.paidAt || null,
    paidAtLabel: row.paidAt
      ? new Date(row.paidAt).toLocaleString('en-IN', {
          day: 'numeric',
          month: 'short',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        })
      : '',
    failureReason: row.failureReason || '',
    walletBalanceAfter:
      row.walletBalanceAfter != null ? Number(row.walletBalanceAfter) : null,
    createdAt: row.createdAt,
  };
}

/**
 * A video call is credited in per-minute slices: each slice is its own ledger
 * row sharing the call's referenceId. The wallet list shows one line per call
 * (latest slice time, summed amount); other rows are kept as they are.
 */
function collapseIncomeRows(rows) {
  const entries = [];
  const byCall = new Map();
  for (const row of rows) {
    const amountInr = Number(row.amountInr) || 0;
    if (row.source === 'video_call' && row.referenceId) {
      const existing = byCall.get(row.referenceId);
      if (existing) {
        existing.amountInr += amountInr;
        continue;
      }
      const entry = {row, amountInr};
      byCall.set(row.referenceId, entry);
      entries.push(entry);
    } else {
      entries.push({row, amountInr});
    }
  }
  return entries.map(({row, amountInr}) => ({
    id: row.id,
    type: 'income',
    title:
      row.source === 'gift'
        ? `Gift${row.meta?.giftName ? ` - ${row.meta.giftName}` : ''}`
        : row.source === 'chat'
          ? 'Chat earnings'
          : 'Call earnings',
    when: formatWhen(row.createdAt),
    amountInr: Math.round(amountInr),
    status: 'CLEARED',
    createdAt: row.createdAt,
  }));
}

async function getWalletSummary(receiverId) {
  const receiver = await Receiver.findOne({id: receiverId});
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }

  const balanceInr = Math.max(0, Number(receiver.walletBalance) || 0);
  const pendingEarnings = Math.max(0, Number(receiver.pendingEarnings) || 0);

  // Totals come from every ledger row (not just the recent list), so the
  // breakdown does not depend on how many rows the list shows.
  const [sourceTotals, ledgerRows, withdrawalRows] = await Promise.all([
    EarningLedger.aggregate([
      {$match: {receiverId}},
      {$group: {_id: '$source', total: {$sum: '$amountInr'}}},
    ]),
    EarningLedger.find({receiverId})
      .sort({createdAt: -1})
      .limit(300)
      .lean(),
    Withdrawal.find({
      receiverId,
      status: {$in: ['paid', 'pending_review', 'failed']},
    })
      .sort({createdAt: -1})
      .limit(20)
      .lean(),
  ]);

  const bySource = {video_call: 0, gift: 0, chat: 0};
  for (const row of sourceTotals) {
    if (row._id in bySource) {
      bySource[row._id] = Number(row.total) || 0;
    }
  }
  const totalBreakdown =
    bySource.video_call + bySource.gift + bySource.chat || 1;

  const breakdown = [
    {
      id: 'video',
      label: 'Video calls',
      amountInr: Math.round(bySource.video_call),
      color: '#FF4D8D',
      ratio: bySource.video_call / totalBreakdown,
    },
    {
      id: 'gifts',
      label: 'Gifts received',
      amountInr: Math.round(bySource.gift),
      color: '#F5C518',
      ratio: bySource.gift / totalBreakdown,
    },
    {
      id: 'chats',
      label: 'Chats',
      amountInr: Math.round(bySource.chat),
      color: '#7C3AED',
      ratio: bySource.chat / totalBreakdown,
    },
  ];

  const incomeTx = collapseIncomeRows(
    ledgerRows.filter(row => row.source !== 'withdrawal'),
  ).slice(0, 30);

  const withdrawTx = withdrawalRows.map(row => ({
    id: row.id,
    type: 'withdrawal',
    title: `Withdrawal to ${row.bankSnapshot?.accountMasked || 'bank'}`,
    when: formatWhen(row.paidAt || row.createdAt),
    amountInr: Math.round(Number(row.amountInr) || 0),
    status:
      row.status === 'paid'
        ? 'TRANSFERRED'
        : row.status === 'failed'
          ? 'FAILED'
          : 'PENDING',
    createdAt: row.paidAt || row.createdAt,
  }));

  const transactions = [...incomeTx, ...withdrawTx]
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    .slice(0, 40)
    .map(({createdAt, ...rest}) => rest);

  const rulesState = await withdrawalRules.getReceiverState(receiverId);
  const maxWithdrawable = rulesState ? rulesState.maxWithdrawableInr : 0;
  const {inrToCoins} = require('./earnings.service');

  return {
    ok: true,
    wallet: {
      balanceInr: Math.round(balanceInr),
      balanceCoins: inrToCoins(balanceInr),
      pendingEarnings: Math.round(pendingEarnings),
      pendingCoins: inrToCoins(pendingEarnings),
      minBalanceInr: minBalanceInr(),
      minWithdrawInr: minWithdrawInr(),
      maxWithdrawable: Math.round(maxWithdrawable),
      feeRate: feeRate(),
      nextWithdrawDays: 0,
      withdrawalRules: rulesState,
      bank: publicBank(receiver),
      breakdown: breakdown.map(item => ({
        ...item,
        amountCoins: inrToCoins(item.amountInr),
      })),
      transactions: transactions.map(tx => ({
        ...tx,
        amountCoins: inrToCoins(tx.amountInr),
      })),
      quickAmounts: [2000, 5000, 10000].filter(v => v <= maxWithdrawable),
    },
  };
}

async function getBank(receiverId) {
  const receiver = await Receiver.findOne({id: receiverId});
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  return {ok: true, bank: publicBank(receiver)};
}

async function updateBank(receiverId, body = {}) {
  const receiver = await Receiver.findOne({id: receiverId});
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }

  const holderName = String(body.holderName || '').trim();
  const accountNumber = String(body.accountNumber || '')
    .replace(/\s+/g, '')
    .trim();
  const ifsc = String(body.ifsc || '')
    .replace(/\s+/g, '')
    .trim()
    .toUpperCase();
  const bankName = String(body.bankName || '').trim();
  const branch = String(body.branch || '').trim();
  const accountType = String(body.accountType || 'Savings').trim();
  const upiId = String(body.upiId || '').trim();

  if (!holderName || accountNumber.length < 6 || ifsc.length < 8) {
    return {
      ok: false,
      message: 'Holder name, valid account number, and IFSC are required.',
      status: 400,
    };
  }

  receiver.bank = {
    holderName,
    accountNumber,
    ifsc,
    upiId: upiId || receiver.bank?.upiId || '',
    bankName: bankName || bankNameFromIfsc(ifsc),
    branch,
    accountType: accountType || 'Savings',
  };
  receiver.markModified('bank');
  await receiver.save();
  return {ok: true, bank: publicBank(receiver)};
}

async function createWithdrawal(receiverId, amountInr) {
  const receiver = await Receiver.findOne({id: receiverId});
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  if (receiver.status !== 'active') {
    return {
      ok: false,
      message: 'Only active receivers can withdraw.',
      status: 403,
    };
  }

  const bank = publicBank(receiver);
  if (!bank.verified) {
    return {
      ok: false,
      message: 'Add verified bank details before withdrawing.',
      status: 400,
    };
  }

  const balanceInr = Math.max(0, Number(receiver.walletBalance) || 0);
  const fees = calcFee(amountInr);
  if (fees.amountInr < minWithdrawInr()) {
    return {
      ok: false,
      message: `Minimum withdrawal is ₹${minWithdrawInr()}.`,
      status: 400,
    };
  }
  const blocked = await withdrawalRules.checkWithdrawalAllowed(receiverId, fees.amountInr);
  if (blocked) {
    return {ok: false, message: blocked.message, status: blocked.status};
  }

  const pending = await Withdrawal.findOne({
    receiverId,
    status: {$in: ['otp_pending', 'pending_review']},
  }).lean();
  if (pending) {
    return {
      ok: false,
      message: 'You already have a withdrawal in progress.',
      status: 409,
      withdrawal: publicWithdrawal(pending),
    };
  }

  const otp = String(config.devOtp || '1234').padStart(4, '0').slice(0, 6);
  const withdrawal = await Withdrawal.create({
    receiverId,
    amountInr: fees.amountInr,
    feeInr: fees.feeInr,
    feeRate: fees.feeRate,
    netInr: fees.netInr,
    status: 'otp_pending',
    bankSnapshot: {
      holderName: bank.holderName,
      bankName: bank.bankName,
      accountType: bank.accountType,
      accountMasked: bank.accountMasked,
      accountNumber: bank.accountNumber,
      ifsc: bank.ifsc,
      branch: bank.branch,
    },
    otpHash: hashOtp(otp),
    otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
  });

  console.log(
    `[withdraw] OTP for ${receiverId} / ${withdrawal.id}: ${otp} (expires in 5m)`,
  );

  try {
    const notificationService = require('./notification.service');
    await notificationService.createForReceiver({
      receiverId,
      type: 'withdraw_submitted',
      title: 'Withdrawal submitted',
      body: `Your withdrawal of ₹${fees.amountInr.toLocaleString('en-IN')} was submitted. Verify OTP to continue.`,
      data: {amountInr: fees.amountInr, withdrawalId: withdrawal.id},
      dedupeMinutes: 2,
      pushKey: `${withdrawal.id}:submitted`,
    });
  } catch {
    /* optional */
  }

  return {
    ok: true,
    withdrawal: publicWithdrawal(withdrawal),
    // Local/dev only — never expose OTP in production builds.
    otpHint:
      process.env.NODE_ENV === 'production' ? undefined : otp,
  };
}

async function verifyWithdrawalOtp(receiverId, withdrawalId, otp) {
  const withdrawal = await Withdrawal.findOne({
    id: withdrawalId,
    receiverId,
  });
  if (!withdrawal) {
    return {ok: false, message: 'Withdrawal not found.', status: 404};
  }
  if (withdrawal.status !== 'otp_pending') {
    return {
      ok: false,
      message: `Withdrawal is already ${withdrawal.status}.`,
      status: 409,
      withdrawal: publicWithdrawal(withdrawal),
    };
  }
  if (
    withdrawal.otpExpiresAt &&
    new Date(withdrawal.otpExpiresAt).getTime() < Date.now()
  ) {
    withdrawal.status = 'failed';
    withdrawal.failureReason = 'OTP expired';
    await withdrawal.save();
    return {ok: false, message: 'OTP expired. Start a new withdrawal.', status: 400};
  }

  const incoming = String(otp || '').replace(/\D/g, '');
  if (!incoming || hashOtp(incoming) !== withdrawal.otpHash) {
    return {ok: false, message: 'Invalid OTP.', status: 400};
  }

  // Atomic debit: succeeds only if the amount is still available
  // (wallet balance minus locked holds). Concurrent requests cannot overdraw.
  const debited = await Receiver.findOneAndUpdate(
    {
      id: receiverId,
      $expr: {
        $gte: [
          {$subtract: ['$walletBalance', {$ifNull: ['$lockedBalanceInr', 0]}]},
          withdrawal.amountInr,
        ],
      },
    },
    {$inc: {walletBalance: -withdrawal.amountInr}},
    {returnDocument: 'after'},
  ).lean();
  if (!debited) {
    withdrawal.status = 'failed';
    withdrawal.failureReason = 'Insufficient available balance';
    await withdrawal.save();
    return {ok: false, message: 'Insufficient available balance.', status: 400};
  }

  // Claim the withdrawal. If another request already moved it on, return the money.
  const claimed = await Withdrawal.updateOne(
    {id: withdrawal.id, status: 'otp_pending'},
    {
      $set: {
        status: 'pending_review',
        walletBalanceAfter: debited.walletBalance,
        otpHash: '',
        otpExpiresAt: null,
      },
    },
  );
  if (!claimed.modifiedCount) {
    await Receiver.updateOne({id: receiverId}, {$inc: {walletBalance: withdrawal.amountInr}});
    return {ok: false, message: 'This withdrawal was already processed.', status: 409};
  }

  await EarningLedger.create({
    receiverId,
    callerId: null,
    source: 'withdrawal',
    coins: 0,
    amountInr: withdrawal.amountInr,
    referenceId: withdrawal.id,
    meta: {
      feeInr: withdrawal.feeInr,
      netInr: withdrawal.netInr,
      direction: 'debit',
    },
  }).catch(() => undefined);

  withdrawal.status = 'pending_review';
  withdrawal.walletBalanceAfter = debited.walletBalance;
  withdrawal.otpHash = '';
  withdrawal.otpExpiresAt = null;

  try {
    const notificationService = require('./notification.service');
    await notificationService.createForReceiver({
      receiverId,
      type: 'withdraw_under_review',
      title: 'Withdrawal under review',
      body: `Your withdrawal of ₹${withdrawal.amountInr.toLocaleString('en-IN')} is being reviewed by admin.`,
      data: {amountInr: withdrawal.amountInr, withdrawalId: withdrawal.id},
      dedupeMinutes: 2,
    });
  } catch {
    /* optional */
  }

  return {
    ok: true,
    withdrawal: publicWithdrawal(withdrawal),
    walletBalance: Math.round(Number(debited.walletBalance) || 0),
  };
}

async function getWithdrawal(receiverId, withdrawalId) {
  const row = await Withdrawal.findOne({id: withdrawalId, receiverId}).lean();
  if (!row) {
    return {ok: false, message: 'Withdrawal not found.', status: 404};
  }
  return {ok: true, withdrawal: publicWithdrawal(row)};
}

async function resendOtp(receiverId, withdrawalId) {
  const withdrawal = await Withdrawal.findOne({
    id: withdrawalId,
    receiverId,
    status: 'otp_pending',
  });
  if (!withdrawal) {
    return {ok: false, message: 'Withdrawal not found.', status: 404};
  }
  const otp = String(config.devOtp || '1234').padStart(4, '0').slice(0, 6);
  withdrawal.otpHash = hashOtp(otp);
  withdrawal.otpExpiresAt = new Date(Date.now() + OTP_TTL_MS);
  await withdrawal.save();
  console.log(
    `[withdraw] Resent OTP for ${receiverId} / ${withdrawal.id}: ${otp}`,
  );
  return {
    ok: true,
    withdrawal: publicWithdrawal(withdrawal),
    otpHint: process.env.NODE_ENV === 'production' ? undefined : otp,
  };
}

module.exports = {
  getWalletSummary,
  getBank,
  updateBank,
  createWithdrawal,
  verifyWithdrawalOtp,
  getWithdrawal,
  resendOtp,
  publicBank,
  calcFee,
  feeRate,
  minBalanceInr,
};
