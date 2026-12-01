#!/usr/bin/env node
/**
 * Sends one test push through the Expo push service, in the same shape the
 * daily connection notifications use, then checks the delivery receipt.
 *
 * Usage (from CallKaro-backend):
 *   node scripts/send-test-push.js ExponentPushToken[xxxxxxxx] [receiverId]
 *
 * Uses EXPO_ACCESS_TOKEN from .env when present (optional).
 * Needs Node 18+ (built-in fetch). Prints no secrets.
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';

const token = process.argv[2];
const receiverId = process.argv[3] || 'test-receiver';

if (!token || !/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) {
  console.error('Pass a valid Expo push token, e.g. ExponentPushToken[abc123]');
  process.exit(1);
}

function headers() {
  const h = {'Content-Type': 'application/json', Accept: 'application/json'};
  if (process.env.EXPO_ACCESS_TOKEN) h.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  return h;
}

async function post(url, body) {
  const res = await fetch(url, {method: 'POST', headers: headers(), body: JSON.stringify(body)});
  const json = await res.json().catch(() => ({}));
  return {status: res.status, json};
}

(async () => {
  const message = {
    to: token,
    title: 'Callkaro test',
    body: 'Someone is available to connect with you. Say hello!',
    sound: 'default',
    channelId: 'daily-connect',
    priority: 'high',
    data: {
      type: 'daily_connect',
      deliveryId: 'test-delivery',
      receiverId,
      url: `caller://receiver/${receiverId}`,
    },
  };

  console.log('Sending test push…');
  const sent = await post(SEND_URL, [message]);
  console.log('HTTP', sent.status);
  const ticket = sent.json?.data?.[0];
  if (!ticket) {
    console.error('No ticket returned:', JSON.stringify(sent.json).slice(0, 500));
    process.exit(1);
  }
  if (ticket.status !== 'ok') {
    console.error('Expo rejected the message:', ticket.message || '', ticket.details?.error || '');
    process.exit(2);
  }
  console.log('Ticket accepted:', ticket.id);

  // Receipts usually arrive within a few seconds; the device is the final judge.
  await new Promise(r => setTimeout(r, 8000));
  const receipt = await post(RECEIPTS_URL, {ids: [ticket.id]});
  const result = receipt.json?.data?.[ticket.id];
  if (!result) {
    console.log('No receipt yet. Wait a little longer and check the phone.');
  } else if (result.status === 'ok') {
    console.log('Receipt: delivered to the device. Check the phone tray.');
  } else {
    console.log('Receipt error:', result.message || '', result.details?.error || '');
    if (result.details?.error === 'DeviceNotRegistered') {
      console.log('The token is stale. Log in again on the app to register a fresh one.');
    }
    process.exit(3);
  }
})().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
