#!/usr/bin/env node
/**
 * Gives every caller still on a system placeholder name (caller_xxxxxxxx, or
 * empty) a random English name such as "Emma Smith".
 *
 * Dry run by default: prints what would change and writes nothing.
 *   node scripts/assign-caller-random-names.js          # preview
 *   node scripts/assign-caller-random-names.js --apply  # write changes
 *
 * Only the `name` field of callers is touched. Run from ck-backend.
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');
const {generateCallerName} = require('../src/utils/callerName');

const APPLY = process.argv.includes('--apply');
const PLACEHOLDER = /^caller_[a-z0-9]+$/i;

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI, {serverSelectionTimeoutMS: 5000});
  const callers = mongoose.connection.db.collection('callers');

  const targets = await callers
    .find(
      {$or: [{name: PLACEHOLDER}, {name: ''}, {name: null}]},
      {projection: {id: 1, name: 1}},
    )
    .toArray();

  console.log(`callers needing a random name: ${targets.length}`);
  for (const c of targets.slice(0, 10)) {
    console.log(`  ${c.id}  "${c.name ?? ''}"  ->  "${generateCallerName()}"`);
  }
  if (targets.length > 10) console.log(`  ...and ${targets.length - 10} more`);

  if (!APPLY) {
    console.log('Dry run: nothing written. Re-run with --apply to update.');
  } else if (targets.length) {
    const result = await callers.bulkWrite(
      targets.map(c => ({
        updateOne: {
          filter: {_id: c._id},
          update: {$set: {name: generateCallerName(), updatedAt: new Date()}},
        },
      })),
    );
    console.log('modified:', result.modifiedCount);
  }

  await mongoose.disconnect();
})().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
