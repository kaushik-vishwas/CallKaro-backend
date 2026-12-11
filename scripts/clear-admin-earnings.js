#!/usr/bin/env node
/**
 * Resets the admin earnings total to 0 in the live database.
 * Touches only platform_stats (id: 'global'), field adminEarningsInr.
 * No backup is made, and the change cannot be undone.
 *
 * Usage (from CallKaro-backend):
 *   node scripts/clear-admin-earnings.js
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI, {serverSelectionTimeoutMS: 5000});
  const stats = mongoose.connection.db.collection('platform_stats');

  const before = await stats.findOne({id: 'global'}, {projection: {adminEarningsInr: 1}});
  console.log('admin earnings before:', before ? before.adminEarningsInr : '(no platform_stats document)');

  const result = await stats.updateOne(
    {id: 'global'},
    {$set: {adminEarningsInr: 0}},
  );
  console.log('matched:', result.matchedCount, 'modified:', result.modifiedCount);

  const after = await stats.findOne({id: 'global'}, {projection: {adminEarningsInr: 1}});
  console.log('admin earnings after:', after ? after.adminEarningsInr : '(no platform_stats document)');

  await mongoose.disconnect();
})().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
