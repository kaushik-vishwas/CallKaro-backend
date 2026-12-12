/**
 * Receiver account states that end access. Suspended receivers have status
 * 'inactive'; blocked receivers are 'rejected' with blockedAt set. A KYC
 * rejection (rejected, no blockedAt) still allows sign-in to read the reason.
 */
function isReceiverLockedOut(receiver) {
  if (!receiver) return true;
  if (receiver.deletedAt) return true;
  if (receiver.status === 'inactive') return true;
  return receiver.status === 'rejected' && Boolean(receiver.blockedAt);
}

module.exports = {isReceiverLockedOut};

/** Message shown to a receiver whose account has been ended, saying why. */
function receiverLockoutMessage(receiver) {
  if (!receiver || receiver.deletedAt) return 'This account has been deleted.';
  if (receiver.status === 'inactive') return 'Your account has been suspended. Contact support.';
  if (receiver.status === 'rejected' && receiver.blockedAt) {
    return 'Your account has been blocked. Contact support.';
  }
  return 'Your account is no longer active. Contact support.';
}

module.exports.receiverLockoutMessage = receiverLockoutMessage;
