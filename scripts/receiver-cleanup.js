/**
 * Receiver cleanup. Preview by default; add --yes to delete.
 *
 *   node scripts/receiver-cleanup.js RCV-XXXXXXXX            preview one receiver
 *   node scripts/receiver-cleanup.js RCV-XXXXXXXX --yes      delete one receiver and all related data
 *   node scripts/receiver-cleanup.js --orphans               list leftover rows of deleted receivers
 *   node scripts/receiver-cleanup.js --orphans --yes         delete those leftover rows
 */
require('dotenv').config();
const mongoose = require('mongoose');
const {deleteReceiverCascade, findOrphans, deleteOrphans} = require('../src/services/receiverCleanup.service');

async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes('--yes');
  const target = args.find(a => !a.startsWith('--'));
  const orphansMode = args.includes('--orphans');

  if (!target && !orphansMode) {
    console.log('Usage: node scripts/receiver-cleanup.js <receiverId> [--yes]  |  --orphans [--yes]');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI);
  try {
    if (orphansMode) {
      const orphans = await findOrphans();
      console.log('Leftover rows of deleted receivers:', JSON.stringify(orphans, null, 2));
      if (yes && Object.keys(orphans).length) {
        console.log('Deleted:', JSON.stringify(await deleteOrphans(), null, 2));
      } else if (!yes) {
        console.log('Preview only. Re-run with --yes to delete these rows.');
      }
      return;
    }

    const result = await deleteReceiverCascade(target, {dryRun: !yes});
    console.log(JSON.stringify(result, null, 2));
    if (!yes && result.ok) console.log('Preview only. Re-run with --yes to delete.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
