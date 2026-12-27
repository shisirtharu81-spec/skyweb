import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSecretsManager } from './deliveryEngine.ts';
import {
  AUTH_CODE_CLOCK_SKEW_MS,
  AUTH_CODE_TTL_MS,
  STOREBRIDGE_ONLINE_WINDOW_MS,
  approveStoreBridgeOrder,
  buildCommandsForOrderItems,
  enqueueStoreBridgeOrder,
  generateLinkCode,
  getPendingStoreBridgeOrders,
  hasDuplicateTransactionId,
  isStoreBridgeOnline,
  issueAuthCode,
  markStoreBridgeOrderClaimed,
  markStoreBridgeOrderFailed,
  markStoreBridgeOrderPaid,
  normalizeAuthCode,
  normalizeStoreBridgeCommandList,
  parseFirestoreTimestampMs,
  rejectStoreBridgeOrder,
  verifyAuthCodeAndLink,
} from './storeBridge.ts';

test('isStoreBridgeOnline honors the 30-second ping window', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(isStoreBridgeOnline(null, now), false);
  assert.equal(isStoreBridgeOnline(undefined, now), false);
  assert.equal(isStoreBridgeOnline('not-a-date', now), false);
  assert.equal(isStoreBridgeOnline(new Date(now - STOREBRIDGE_ONLINE_WINDOW_MS).toISOString(), now), true);
  assert.equal(isStoreBridgeOnline(new Date(now - 5_000).toISOString(), now), true);
  assert.equal(isStoreBridgeOnline(new Date(now - STOREBRIDGE_ONLINE_WINDOW_MS - 1).toISOString(), now), false);
  assert.equal(isStoreBridgeOnline(new Date(now + 1_000).toISOString(), now), false);
});

test('generateLinkCode and issueAuthCode create 6-char uppercase codes with 15m TTL and mark prior pending codes superseded', () => {
  assert.equal(AUTH_CODE_TTL_MS, 15 * 60 * 1000);
  const code = generateLinkCode();
  assert.match(code, /^[A-Z0-9]{6}$/);

  const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const first = issueAuthCode({ authCodes: [], userId: 'user_1', minecraftUsername: 'Steve_99', nowMs: t0 });
  assert.match(first.record.code, /^[A-Z0-9]{6}$/);
  assert.equal(first.record.used, false);
  assert.equal(first.record.status, 'pending');
  assert.equal(new Date(first.record.expires_at).getTime() - t0, AUTH_CODE_TTL_MS);

  const second = issueAuthCode({ authCodes: first.authCodes, userId: 'user_1', nowMs: t0 + 5_000 });
  assert.equal(second.record.used, false);
  assert.equal(second.record.status, 'pending');
  const oldRecord = second.authCodes.find((c) => c.code === first.record.code);
  assert.equal(oldRecord?.used, true);
  assert.equal(oldRecord?.status, 'superseded');
});

test('normalizeAuthCode and parseFirestoreTimestampMs handle dashes, spaces, and Firestore timestamps', () => {
  assert.equal(normalizeAuthCode('  ab-12 cd  '), 'AB12CD');
  assert.equal(normalizeAuthCode('x9 8-7k2'), 'X987K2');

  const ms = Date.UTC(2026, 5, 1, 10, 0, 0);
  assert.equal(parseFirestoreTimestampMs(new Date(ms).toISOString()), ms);
  assert.equal(parseFirestoreTimestampMs({ toMillis: () => ms }), ms);
  assert.equal(parseFirestoreTimestampMs({ seconds: Math.floor(ms / 1000), nanoseconds: 0 }), ms);
  assert.equal(parseFirestoreTimestampMs({ _seconds: Math.floor(ms / 1000), _nanoseconds: 500_000_000 }), ms + 500);
  assert.equal(Number.isNaN(parseFirestoreTimestampMs('not-a-timestamp')), true);
});

test('verifyAuthCodeAndLink validates UUID, IGN, normalization, skew tolerance, distinct error reasons, reuse, and 1-to-1 linking', () => {
  const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const validUuid = '550e8400e29b41d4a716446655440000';
  const expectedUuid = '550e8400-e29b-41d4-a716-446655440000';

  const issued = issueAuthCode({ authCodes: [], userId: 'user_1', nowMs: t0 });

  // Bad UUID
  const badUuid = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: 'bad-uuid',
    player: 'xd_suraj',
    code: issued.record.code,
    nowMs: t0 + 1_000,
  });
  assert.equal(badUuid.ok, false);
  assert.equal(badUuid.status, 400);
  assert.equal(badUuid.reason, 'INVALID_UUID');

  // Bad player
  const badPlayer = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'a!',
    code: issued.record.code,
    nowMs: t0 + 1_000,
  });
  assert.equal(badPlayer.ok, false);
  assert.equal(badPlayer.status, 400);
  assert.equal(badPlayer.reason, 'INVALID_PLAYER');

  // Bad code format
  const badFormat = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'xd_suraj',
    code: 'AB',
    nowMs: t0 + 1_000,
  });
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.reason, 'INVALID_CODE_FORMAT');

  // Missing code returns NOT_FOUND (404)
  const wrongCode = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'xd_suraj',
    code: 'ZZZZZZ',
    nowMs: t0 + 1_000,
  });
  assert.equal(wrongCode.ok, false);
  assert.equal(wrongCode.status, 404);
  assert.equal(wrongCode.reason, 'NOT_FOUND');

  // Within clock skew tolerance is still accepted (not falsely expired)
  const withinSkew = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'xd_suraj',
    code: issued.record.code,
    nowMs: t0 + AUTH_CODE_TTL_MS + Math.floor(AUTH_CODE_CLOCK_SKEW_MS / 2),
  });
  assert.equal(withinSkew.ok, true);

  // Truly expired beyond clock skew tolerance returns EXPIRED (410)
  const expired = verifyAuthCodeAndLink({
    authCodes: issued.authCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'xd_suraj',
    code: issued.record.code,
    nowMs: t0 + AUTH_CODE_TTL_MS + AUTH_CODE_CLOCK_SKEW_MS + 1,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 410);
  assert.equal(expired.reason, 'EXPIRED');

  // Valid link with lowercase + spaces + dash + Firestore Timestamp expiresAt
  const spacedDashedCode = `  ${issued.record.code.slice(0, 3).toLowerCase()}-${issued.record.code.slice(3).toLowerCase()} `;
  const firestoreTimestampCodes = issued.authCodes.map((c) =>
    c.code === issued.record.code
      ? { ...c, expiresAt: { toMillis: () => t0 + AUTH_CODE_TTL_MS } }
      : c
  );
  const ok = verifyAuthCodeAndLink({
    authCodes: firestoreTimestampCodes,
    linkedAccounts: [],
    uuid: validUuid,
    player: 'xd_suraj',
    code: spacedDashedCode,
    nowMs: t0 + 2_000,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.linkedAccount?.minecraft_uuid, expectedUuid);
  assert.equal(ok.linkedAccount?.minecraft_username, 'xd_suraj');
  assert.equal(ok.linkedAccount?.user_id, 'user_1');
  assert.equal(ok.authCodes.find((c) => c.code === issued.record.code)?.used, true);
  assert.equal(ok.authCodes.find((c) => c.code === issued.record.code)?.status, 'used');

  // Reuse rejected with ALREADY_USED (409)
  const reused = verifyAuthCodeAndLink({
    authCodes: ok.authCodes,
    linkedAccounts: ok.linkedAccounts,
    uuid: validUuid,
    player: 'xd_suraj',
    code: issued.record.code,
    nowMs: t0 + 3_000,
  });
  assert.equal(reused.ok, false);
  assert.equal(reused.status, 409);
  assert.equal(reused.reason, 'ALREADY_USED');

  // Relinking same UUID to another user replaces previous link (1-to-1)
  const issued2 = issueAuthCode({ authCodes: ok.authCodes, userId: 'user_2', nowMs: t0 + 4_000 });
  const relink = verifyAuthCodeAndLink({
    authCodes: issued2.authCodes,
    linkedAccounts: ok.linkedAccounts,
    uuid: validUuid,
    player: 'xd_suraj_new',
    code: issued2.record.code,
    nowMs: t0 + 5_000,
  });
  assert.equal(relink.ok, true);
  assert.equal(relink.linkedAccounts.length, 1);
  assert.equal(relink.linkedAccounts[0].user_id, 'user_2');
  assert.equal(relink.linkedAccounts[0].minecraft_username, 'xd_suraj_new');
});

test('normalizeStoreBridgeCommandList and buildCommandsForOrderItems normalize placeholders and strip control chars', () => {
  const cleaned = normalizeStoreBridgeCommandList([
    '/lp user {player} parent addtemp vip 30d\r\nop evil',
    '  coinsengine give %player% coins 500\0  ',
    '   ',
  ]);
  assert.deepEqual(cleaned, [
    'lp user %player% parent addtemp vip 30d op evil',
    'coinsengine give %player% coins 500',
  ]);

  const commands = buildCommandsForOrderItems({
    order: {
      productId: 'vip',
      productName: 'VIP Rank',
      items: [{ productId: 'vip', productName: 'VIP Rank', quantity: 2, priceInr: 299 }],
    },
    products: [
      {
        id: 'vip',
        name: 'VIP Rank',
        category: 'Ranks',
        deliveryCommands: ['/lp user {player} parent addtemp vip 30d', 'coinsengine give %player% coins 500'],
      },
    ],
  });
  assert.equal(commands.length, 4);
  assert.equal(commands[0], 'lp user %player% parent addtemp vip 30d');
  assert.equal(commands[1], 'coinsengine give %player% coins 500');
});

test('enqueueStoreBridgeOrder, getPendingStoreBridgeOrders, and markStoreBridgeOrderClaimed follow exact API contract', () => {
  const enqueued = enqueueStoreBridgeOrder({
    orders: [],
    id: 'ord_12345',
    player: 'xd_suraj',
    productId: 'vip',
    commands: ['/lp user {player} parent addtemp vip 30d', 'coinsengine give %player% coins 500'],
    now: '2026-01-01T12:00:00.000Z',
  });
  assert.equal(enqueued.created, true);

  // Duplicate order ID is ignored idempotently
  const dup = enqueueStoreBridgeOrder({
    orders: enqueued.orders,
    id: 'ord_12345',
    player: 'xd_suraj',
    productId: 'vip',
    commands: ['say dup'],
  });
  assert.equal(dup.created, false);
  assert.equal(dup.orders.length, 1);

  const pending = getPendingStoreBridgeOrders(enqueued.orders);
  assert.deepEqual(pending, [
    {
      id: 'ord_12345',
      player: 'xd_suraj',
      commands: [
        'lp user %player% parent addtemp vip 30d',
        'coinsengine give %player% coins 500',
      ],
    },
  ]);

  const claimed = markStoreBridgeOrderClaimed({
    orders: enqueued.orders,
    id: 'ord_12345',
    now: '2026-01-01T12:01:00.000Z',
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.order?.status, 'CLAIMED');
  assert.equal(claimed.order?.claimed_at, '2026-01-01T12:01:00.000Z');
  assert.deepEqual(getPendingStoreBridgeOrders(claimed.orders), []);

  // Idempotent repeat claim preserves timestamp
  const repeat = markStoreBridgeOrderClaimed({
    orders: claimed.orders,
    id: 'ord_12345',
    now: '2026-01-01T12:05:00.000Z',
  });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.order?.claimed_at, '2026-01-01T12:01:00.000Z');

  // Unknown order returns 404
  const missing = markStoreBridgeOrderClaimed({ orders: claimed.orders, id: 'ord_missing' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

test('createSecretsManager generates, regenerates, and timing-safely verifies pairingCode', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volex-sb-'));
  try {
    const mgr = createSecretsManager(tempDir);
    const initial = mgr.readSecrets().pairingCode;
    assert.match(initial, /^sb_[a-f0-9]{32}$/);
    assert.equal(mgr.verifyPairingCode(initial), true);
    assert.equal(mgr.verifyPairingCode('wrong-code'), false);
    assert.equal(mgr.verifyPairingCode(undefined), false);

    const rotated = mgr.regeneratePairingCode();
    assert.notEqual(rotated.pairingCode, initial);
    assert.equal(mgr.verifyPairingCode(initial), false);
    assert.equal(mgr.verifyPairingCode(rotated.pairingCode), true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('eSewa order lifecycle guards exclude PENDING_PAYMENT and FAILED from plugin delivery and prevent downgrades', () => {
  const initiated = enqueueStoreBridgeOrder({
    orders: [],
    id: 'ord_esewa_1',
    transactionUuid: 'VLX-100-ABCD',
    userId: 'user_nepal',
    player: 'xd_suraj',
    productId: 'vip-rank',
    amountNpr: 500,
    commands: ['lp user %player% parent addtemp vip 30d'],
    status: 'PENDING_PAYMENT',
    paidAt: null,
    now: '2026-01-01T12:00:00.000Z',
  });
  assert.equal(initiated.created, true);
  assert.equal(initiated.orders[0].status, 'PENDING_PAYMENT');

  // Plugin poll MUST NOT expose PENDING_PAYMENT orders
  assert.deepEqual(getPendingStoreBridgeOrders(initiated.orders), []);

  // Plugin claim MUST reject PENDING_PAYMENT with HTTP 400
  const earlyClaim = markStoreBridgeOrderClaimed({
    orders: initiated.orders,
    id: 'ord_esewa_1',
  });
  assert.equal(earlyClaim.ok, false);
  assert.equal(earlyClaim.status, 400);

  // Server verifies eSewa payment -> PENDING
  const paid = markStoreBridgeOrderPaid({
    orders: initiated.orders,
    idOrTransactionUuid: 'VLX-100-ABCD',
    esewaRefId: 'REF12345',
    now: '2026-01-01T12:01:00.000Z',
  });
  assert.equal(paid.ok, true);
  assert.equal(paid.order?.status, 'PENDING');
  assert.equal(paid.order?.esewa_ref_id, 'REF12345');
  assert.equal(paid.order?.paid_at, '2026-01-01T12:01:00.000Z');

  // Now plugin poll exposes ONLY PENDING order
  assert.deepEqual(getPendingStoreBridgeOrders(paid.orders), [
    {
      id: 'ord_esewa_1',
      player: 'xd_suraj',
      commands: ['lp user %player% parent addtemp vip 30d'],
    },
  ]);

  // Failure callback MUST NOT downgrade already-paid PENDING order
  const attemptDowngrade = markStoreBridgeOrderFailed({
    orders: paid.orders,
    idOrTransactionUuid: 'VLX-100-ABCD',
    reason: 'late_cancel',
  });
  assert.equal(attemptDowngrade.order?.status, 'PENDING');

  // Plugin claims order -> CLAIMED
  const claimed = markStoreBridgeOrderClaimed({
    orders: paid.orders,
    id: 'ord_esewa_1',
    now: '2026-01-01T12:02:00.000Z',
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.order?.status, 'CLAIMED');
  assert.deepEqual(getPendingStoreBridgeOrders(claimed.orders), []);

  // Failed order cannot be claimed either
  const failedInit = enqueueStoreBridgeOrder({
    orders: claimed.orders,
    id: 'ord_esewa_fail',
    transactionUuid: 'VLX-200-FAIL',
    player: 'xd_suraj',
    productId: 'vip-rank',
    amountNpr: 500,
    commands: ['say nope'],
    status: 'PENDING_PAYMENT',
  });
  const markedFailed = markStoreBridgeOrderFailed({
    orders: failedInit.orders,
    idOrTransactionUuid: 'VLX-200-FAIL',
    reason: 'cancelled',
  });
  assert.equal(markedFailed.order?.status, 'FAILED');
  assert.deepEqual(getPendingStoreBridgeOrders(markedFailed.orders), []);
  const claimFailed = markStoreBridgeOrderClaimed({
    orders: markedFailed.orders,
    id: 'ord_esewa_fail',
  });
  assert.equal(claimFailed.ok, false);
  assert.equal(claimFailed.status, 400);
});

test('manual eSewa QR workflow blocks duplicate txn IDs and isolates AWAITING_VERIFICATION & REJECTED from plugin poll', () => {
  const created = enqueueStoreBridgeOrder({
    orders: [],
    id: 'ORD-MANUAL-1',
    userId: 'user_nepal',
    player: 'Steve_99',
    productId: 'vip-rank',
    amountNpr: 798,
    commands: ['lp user %player% parent addtemp vip 30d'],
    status: 'AWAITING_VERIFICATION',
    transactionId: 'ESW-REF-9901',
    screenshotUrl: 'data:image/jpeg;base64,/9j/4AAQ',
    paidAt: null,
    now: '2026-01-02T10:00:00.000Z',
  });
  assert.equal(created.created, true);
  assert.equal(created.orders[0].status, 'AWAITING_VERIFICATION');

  // Unverified order MUST NOT appear in GET /api/plugin/orders/pending
  assert.deepEqual(getPendingStoreBridgeOrders(created.orders), []);

  // Plugin claim MUST reject AWAITING_VERIFICATION
  assert.equal(markStoreBridgeOrderClaimed({ orders: created.orders, id: 'ORD-MANUAL-1' }).ok, false);

  // Duplicate transaction ID detection (case-insensitive & trimmed)
  assert.equal(
    hasDuplicateTransactionId({
      orders: [],
      storeBridgeOrders: created.orders,
      transactionId: '  esw-ref-9901 ',
    }),
    true
  );
  assert.equal(
    hasDuplicateTransactionId({
      orders: [],
      storeBridgeOrders: created.orders,
      transactionId: 'esw-ref-9901',
      excludeOrderId: 'ORD-MANUAL-1',
    }),
    false
  );
  assert.equal(
    hasDuplicateTransactionId({
      orders: [],
      storeBridgeOrders: created.orders,
      transactionId: 'ESW-REF-9999',
    }),
    false
  );

  // Approve & Deliver moves order to PENDING so StoreBridge plugin picks it up
  const approved = approveStoreBridgeOrder({
    orders: created.orders,
    idOrTransactionUuid: 'ORD-MANUAL-1',
    now: '2026-01-02T10:05:00.000Z',
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.order?.status, 'PENDING');
  assert.equal(approved.order?.paid_at, '2026-01-02T10:05:00.000Z');
  assert.deepEqual(getPendingStoreBridgeOrders(approved.orders), [
    {
      id: 'ORD-MANUAL-1',
      player: 'Steve_99',
      commands: ['lp user %player% parent addtemp vip 30d'],
    },
  ]);

  // Rejected order stays hidden from plugin poll and cannot be claimed
  const second = enqueueStoreBridgeOrder({
    orders: approved.orders,
    id: 'ORD-MANUAL-2',
    player: 'Alex_42',
    productId: 'vip-rank',
    amountNpr: 798,
    commands: ['lp user %player% parent addtemp vip 30d'],
    status: 'AWAITING_VERIFICATION',
    transactionId: 'ESW-REF-FAKE',
    paidAt: null,
  });
  const rejected = rejectStoreBridgeOrder({
    orders: second.orders,
    idOrTransactionUuid: 'ORD-MANUAL-2',
    reason: 'Invalid receipt screenshot',
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.order?.status, 'REJECTED');
  assert.equal(rejected.order?.rejection_reason, 'Invalid receipt screenshot');
  assert.equal(getPendingStoreBridgeOrders(rejected.orders).length, 1);
  assert.equal(getPendingStoreBridgeOrders(rejected.orders)[0].id, 'ORD-MANUAL-1');
  assert.equal(markStoreBridgeOrderClaimed({ orders: rejected.orders, id: 'ORD-MANUAL-2' }).ok, false);

  // Already CLAIMED order cannot be rejected
  const claimed = markStoreBridgeOrderClaimed({ orders: rejected.orders, id: 'ORD-MANUAL-1' });
  const rejectClaimed = rejectStoreBridgeOrder({
    orders: claimed.orders,
    idOrTransactionUuid: 'ORD-MANUAL-1',
    reason: 'too late',
  });
  assert.equal(rejectClaimed.ok, false);
  assert.equal(rejectClaimed.order?.status, 'CLAIMED');
});
