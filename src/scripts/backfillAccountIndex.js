/**
 * Backfills the AccountIndex from existing callers and receivers.
 *
 *   node src/scripts/backfillAccountIndex.js            # DRY RUN (default): reads only, prints a report
 *   node src/scripts/backfillAccountIndex.js --apply    # writes, only if the plan has no conflicts
 *
 * Safety:
 *  - Dry run is the default and never writes.
 *  - Refuses to write when any duplicate email or phone is found.
 *  - Idempotent: rows already present (same role + refId) are skipped.
 *  - Does NOT guess missing data: no gender is assigned, no phone is invented.
 *  - Prints counts and conflicting account IDs only, never emails or phones.
 */
const mongoose = require('mongoose');
const {config} = require('../config');
const Caller = require('../models/Caller');
const Receiver = require('../models/Receiver');
const AccountIndex = require('../models/AccountIndex');
const accountIndex = require('../services/accountIndex.service');
const policy = require('../services/otp/policy');

async function main() {
  const apply = process.argv.includes('--apply');
  if (!config.mongoUri) {
    console.error('MONGODB_URI is not set.');
    process.exit(1);
  }
  await mongoose.connect(config.mongoUri);

  const [callers, receivers, existing] = await Promise.all([
    Caller.find({}).select('id email phone').lean(),
    Receiver.find({}).select('id loginEmail phone').lean(),
    AccountIndex.find({}).select('role refId').lean(),
  ]);

  const plan = accountIndex.planBackfill({
    callers,
    receivers,
    normalizeMobile: v => policy.normalizeIndianMobile(v) || '',
  });

  const have = new Set(existing.map(r => `${r.role}:${r.refId}`));
  const toInsert = plan.rows.filter(r => !have.has(`${r.role}:${r.refId}`));

  console.log('--- AccountIndex backfill report ---');
  console.log(`mode:                 ${apply ? 'APPLY' : 'DRY RUN (no writes)'}`);
  console.log(`callers:              ${callers.length}`);
  console.log(`receivers:            ${receivers.length}`);
  console.log(`already indexed:      ${existing.length}`);
  console.log(`rows to insert:       ${toInsert.length}`);
  console.log(`callers with phone:   ${plan.rows.filter(r => r.role === 'caller' && r.phone).length}`);
  console.log(`receivers with phone: ${plan.rows.filter(r => r.role === 'receiver' && r.phone).length}`);
  console.log(`conflicts:            ${plan.conflicts.length}`);
  for (const c of plan.conflicts) {
    // IDs only: no emails or phones in output.
    console.log(`  - ${c.type}: ${(c.accounts || []).join(' vs ')}`);
  }

  if (!plan.ok) {
    console.log('\nNOT APPLIED: resolve the conflicts above first.');
    await mongoose.disconnect();
    process.exit(2);
  }
  if (!apply) {
    console.log('\nDry run complete. Re-run with --apply to write.');
    await mongoose.disconnect();
    return;
  }

  let inserted = 0;
  let skipped = 0;
  for (const row of toInsert) {
    try {
      await AccountIndex.create(row);
      inserted += 1;
    } catch (error) {
      if (error?.code === 11000) {
        skipped += 1; // a concurrent registration already claimed it
      } else {
        throw error;
      }
    }
  }
  console.log(`\nApplied. inserted=${inserted} skipped=${skipped}`);
  await mongoose.disconnect();
}

main().catch(async error => {
  console.error('Backfill failed:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
