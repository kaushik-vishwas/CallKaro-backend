/**
 * Carries out receiver account deletions once their 72-hour window has passed.
 *
 * - The receiver's wallet is settled first: the whole balance is sent to a
 *   withdrawal record for admin payout (no minimum-amount check, no holds).
 * - The receiver record is kept and marked `deletedAt`; nothing is hard-deleted.
 *   Admins see the account with the stage "deleted".
 */
const Receiver = require('../models/Receiver');
const Withdrawal = require('../models/Withdrawal');
const withdrawalService = require('./withdrawal.service');

async function settleWallet(receiver, now) {
  // Withdrawals still waiting for OTP never completed: cancel them.
  await Withdrawal.updateMany(
    {receiverId: receiver.id, status: 'otp_pending'},
    {$set: {status: 'cancelled', failureReason: 'Account deleted'}},
  );

  // A withdrawal already awaiting admin payout holds the unique open slot.
  // Leave the account for the next run rather than double-paying.
  const awaiting = await Withdrawal.exists({
    receiverId: receiver.id,
    status: 'pending_review',
  });
  if (awaiting) return {deferred: true};

  const balance = Math.max(0, Math.round(Number(receiver.walletBalance) || 0));
  if (balance > 0) {
    const bank = withdrawalService.publicBank(receiver);
    const fees = withdrawalService.calcFee(balance);
    await Withdrawal.create({
      receiverId: receiver.id,
      amountInr: fees.amountInr,
      feeInr: fees.feeInr,
      feeRate: fees.feeRate,
      netInr: fees.netInr,
      status: 'pending_review',
      bankSnapshot: {
        holderName: bank.holderName,
        bankName: bank.bankName,
        accountType: bank.accountType,
        accountMasked: bank.accountMasked,
        accountNumber: bank.accountNumber,
        ifsc: bank.ifsc,
        branch: bank.branch,
      },
      walletBalanceAfter: 0,
      failureReason: bank.verified
        ? ''
        : 'Account deleted without verified bank details. Contact the receiver before paying.',
    });
  }

  receiver.walletBalance = 0;
  receiver.lockedBalanceInr = 0;
  receiver.withdrawalEligibleAt = null;
  receiver.withdrawalEligibleAmountInr = 0;
  return {deferred: false, settledInr: balance};
}

/** Runs every deletion whose scheduled time has arrived. */
async function finalizeDueDeletions(now = new Date()) {
  const due = await Receiver.find({
    deletionScheduledAt: {$lte: now},
    deletedAt: null,
  });

  const results = {processed: 0, deferred: 0, failed: 0};
  for (const receiver of due) {
    try {
      const settled = await settleWallet(receiver, now);
      if (settled.deferred) {
        results.deferred += 1;
        continue;
      }
      receiver.deletedAt = now;
      receiver.isOnline = false;
      await receiver.save();
      results.processed += 1;
    } catch (error) {
      results.failed += 1;
      console.error('[receiverAccountDeletion]', receiver.id, error?.message || error);
    }
  }
  return results;
}

module.exports = {finalizeDueDeletions};
