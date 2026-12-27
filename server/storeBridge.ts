import crypto from 'node:crypto';
import type { OrderItem, OrderLineItem, ProductItem } from '../src/types/store.ts';
import { sanitizeSlugId, validateMinecraftUsername } from '../src/utils/storeLogic.ts';

export const STOREBRIDGE_ONLINE_WINDOW_MS = 30_000;
export const AUTH_CODE_TTL_MS = 15 * 60 * 1000;
export const AUTH_CODE_CLOCK_SKEW_MS = 60 * 1000;
export const AUTH_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const MAX_COMMANDS_PER_ORDER = 24;
export const MAX_COMMANDS_PER_PRODUCT = 12;
export const MAX_COMMAND_LENGTH = 220;

export type AuthCodeStatus = 'pending' | 'used' | 'expired' | 'superseded';

export type AuthCodeErrorReason =
  | 'NOT_FOUND'
  | 'ALREADY_USED'
  | 'EXPIRED'
  | 'INVALID_API_KEY'
  | 'INVALID_CODE_FORMAT'
  | 'INVALID_UUID'
  | 'INVALID_PLAYER';

export interface LinkedAccountRecord {
  id: string;
  minecraft_uuid: string;
  minecraft_username: string;
  user_id: string;
  linked_at: string;
  linkedAt?: unknown;
}

export interface AuthCodeRecord {
  code: string;
  user_id: string;
  minecraft_username: string;
  expires_at: string;
  expiresAt?: unknown;
  used: boolean;
  status?: AuthCodeStatus;
  created_at: string;
  createdAt?: unknown;
  used_at?: string | null;
  usedAt?: unknown;
  linked_uuid?: string | null;
  updatedAt?: unknown;
}

export type StoreBridgeOrderStatus =
  | 'PENDING_PAYMENT'
  | 'AWAITING_VERIFICATION'
  | 'PENDING'
  | 'CLAIMED'
  | 'REJECTED'
  | 'FAILED';

export interface StoreBridgeOrderRecord {
  id: string;
  transaction_uuid?: string | null;
  transaction_id?: string | null;
  screenshot_url?: string | null;
  player: string;
  user_id?: string | null;
  product_id: string;
  amount_npr?: number;
  commands: string[];
  status: StoreBridgeOrderStatus;
  esewa_ref_id?: string | null;
  failure_reason?: string | null;
  rejection_reason?: string | null;
  created_at: string;
  paid_at?: string | null;
  claimed_at: string | null;
}

export interface StoreBridgePendingPayload {
  id: string;
  player: string;
  commands: string[];
}

export interface StoreBridgeMeta {
  lastPluginPingAt: string | null;
  lastPluginEndpoint: string | null;
  autoQueueOnUnverifiedOrder: boolean;
}

export const DEFAULT_STOREBRIDGE_META: StoreBridgeMeta = {
  lastPluginPingAt: null,
  lastPluginEndpoint: null,
  autoQueueOnUnverifiedOrder: false,
};

export function isStoreBridgeOnline(
  lastPluginPingAt: string | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!lastPluginPingAt) return false;
  const pingMs = new Date(lastPluginPingAt).getTime();
  if (!Number.isFinite(pingMs)) return false;
  return nowMs - pingMs >= 0 && nowMs - pingMs <= STOREBRIDGE_ONLINE_WINDOW_MS;
}

export function isValidMinecraftUuid(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/.test(
    trimmed
  );
}

export function normalizeMinecraftUuid(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/-/g, '');
  if (clean.length !== 32) return raw.trim().toLowerCase();
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

/**
 * Normalizes a player-entered pairing code: uppercase, trimmed, strips spaces and dashes.
 */
export function normalizeAuthCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[\s-]+/g, '');
}

/**
 * Safely parses ISO strings, epoch numbers, Date objects, Firestore Timestamp instances,
 * and serialized Timestamp plain objects ({ seconds, nanoseconds } / { _seconds, _nanoseconds }).
 */
export function parseFirestoreTimestampMs(value: unknown): number {
  if (value === null || value === undefined) return Number.NaN;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return Number.NaN;
    const ms = new Date(trimmed).getTime();
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (typeof value === 'object') {
    const obj = value as {
      toMillis?: () => number;
      toDate?: () => Date;
      seconds?: unknown;
      nanoseconds?: unknown;
      _seconds?: unknown;
      _nanoseconds?: unknown;
    };
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return Number.isFinite(ms) ? ms : Number.NaN;
    }
    if (typeof obj.toDate === 'function') {
      const ms = obj.toDate().getTime();
      return Number.isFinite(ms) ? ms : Number.NaN;
    }
    const sec =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : Number.NaN;
    if (Number.isFinite(sec)) {
      const nanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      return sec * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return Number.NaN;
}

/**
 * Resolves the effective expiry timestamp (ms) for an auth code document,
 * checking camelCase Firestore Timestamp fields first, then legacy snake_case ISO strings,
 * and finally falling back to createdAt + AUTH_CODE_TTL_MS if expiry was omitted.
 */
export function resolveAuthCodeExpiryMs(record: Partial<AuthCodeRecord>): {
  createdMs: number;
  expiresMs: number;
  usedFallbackExpiry: boolean;
} {
  const createdMs = parseFirestoreTimestampMs(record.createdAt ?? record.created_at);
  const explicitExpiresMs = parseFirestoreTimestampMs(record.expiresAt ?? record.expires_at);
  if (Number.isFinite(explicitExpiresMs)) {
    return { createdMs, expiresMs: explicitExpiresMs, usedFallbackExpiry: false };
  }
  if (Number.isFinite(createdMs)) {
    return { createdMs, expiresMs: createdMs + AUTH_CODE_TTL_MS, usedFallbackExpiry: true };
  }
  return { createdMs, expiresMs: Number.NaN, usedFallbackExpiry: false };
}

export function normalizeSingleCommand(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\{player\}/gi, '%player%')
    .slice(0, MAX_COMMAND_LENGTH);
}

export function normalizeStoreBridgeCommandList(
  raw: unknown,
  maxItems = MAX_COMMANDS_PER_ORDER
): string[] {
  const lines = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/)
      : [];
  const cleaned: string[] = [];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const normalized = normalizeSingleCommand(line);
    if (normalized) cleaned.push(normalized);
    if (cleaned.length >= maxItems) break;
  }
  return cleaned;
}

export function generateLinkCode(existingActiveCodes = new Set<string>()): string {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += AUTH_CODE_ALPHABET[crypto.randomInt(0, AUTH_CODE_ALPHABET.length)];
    }
    if (!existingActiveCodes.has(code)) {
      return code;
    }
  }
  // Extremely unlikely fallback using random bytes
  const fallback = crypto
    .randomBytes(4)
    .toString('hex')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, 'A')
    .slice(0, 6);
  return fallback;
}

export function issueAuthCode(params: {
  authCodes: AuthCodeRecord[];
  userId: string;
  minecraftUsername?: string;
  nowMs?: number;
}): {
  record: AuthCodeRecord;
  authCodes: AuthCodeRecord[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + AUTH_CODE_TTL_MS).toISOString();
  const pruneCutoff = nowMs - 24 * 60 * 60 * 1000;

  // Prune old records and mark any previous active code for this user as superseded
  const kept = params.authCodes
    .filter((entry) => {
      const { expiresMs } = resolveAuthCodeExpiryMs(entry);
      return Number.isFinite(expiresMs) && expiresMs > pruneCutoff;
    })
    .map((entry) =>
      entry.user_id === params.userId && !entry.used
        ? { ...entry, used: true, status: 'superseded' as AuthCodeStatus }
        : entry
    );

  const activeCodes = new Set(
    kept.filter((entry) => !entry.used).map((entry) => normalizeAuthCode(entry.code))
  );
  const code = generateLinkCode(activeCodes);
  const cleanIgn = (params.minecraftUsername || '').trim().slice(0, 16);

  const record: AuthCodeRecord = {
    code,
    user_id: params.userId,
    minecraft_username: cleanIgn,
    expires_at: expiresAt,
    expiresAt,
    used: false,
    status: 'pending',
    created_at: createdAt,
    createdAt,
  };

  return {
    record,
    authCodes: [record, ...kept].slice(0, 500),
  };
}

export function verifyAuthCodeAndLink(params: {
  authCodes: AuthCodeRecord[];
  linkedAccounts: LinkedAccountRecord[];
  uuid: unknown;
  player: unknown;
  code: unknown;
  nowMs?: number;
  clockSkewMs?: number;
}): {
  ok: boolean;
  status: number;
  reason?: AuthCodeErrorReason;
  error?: string;
  authCodes: AuthCodeRecord[];
  linkedAccounts: LinkedAccountRecord[];
  linkedAccount?: LinkedAccountRecord;
} {
  const nowMs = params.nowMs ?? Date.now();
  const skewMs = params.clockSkewMs ?? AUTH_CODE_CLOCK_SKEW_MS;

  if (!isValidMinecraftUuid(params.uuid)) {
    return {
      ok: false,
      status: 400,
      reason: 'INVALID_UUID',
      error: 'A valid Minecraft UUID is required.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const playerCheck = validateMinecraftUsername(String(params.player || ''));
  if (!playerCheck.valid) {
    return {
      ok: false,
      status: 400,
      reason: 'INVALID_PLAYER',
      error: playerCheck.error || 'A valid Minecraft username is required.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const normalizedCode = normalizeAuthCode(params.code);
  if (!/^[A-Z0-9]{6}$/.test(normalizedCode)) {
    return {
      ok: false,
      status: 400,
      reason: 'INVALID_CODE_FORMAT',
      error: 'Auth code must be a 6-character alphanumeric code.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const idx = params.authCodes.findIndex((entry) => normalizeAuthCode(entry.code) === normalizedCode);
  if (idx === -1) {
    return {
      ok: false,
      status: 404,
      reason: 'NOT_FOUND',
      error: 'Pairing code not found. Double-check the code or generate a new one from your dashboard.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const target = params.authCodes[idx];
  if (target.used || target.status === 'used' || target.status === 'superseded') {
    return {
      ok: false,
      status: 409,
      reason: 'ALREADY_USED',
      error:
        target.status === 'superseded'
          ? 'This pairing code was replaced by a newer code. Use your latest code.'
          : 'This pairing code has already been used.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const { expiresMs } = resolveAuthCodeExpiryMs(target);
  if (target.status === 'expired' || (Number.isFinite(expiresMs) && nowMs > expiresMs + skewMs)) {
    return {
      ok: false,
      status: 410,
      reason: 'EXPIRED',
      error: 'This pairing code has expired (codes last 15 minutes). Generate a new code from your dashboard.',
      authCodes: params.authCodes,
      linkedAccounts: params.linkedAccounts,
    };
  }

  const normalizedUuid = normalizeMinecraftUuid(String(params.uuid));
  const nowIso = new Date(nowMs).toISOString();

  const nextAuthCodes = params.authCodes.map((entry, i) =>
    i === idx
      ? {
          ...entry,
          used: true,
          status: 'used' as AuthCodeStatus,
          used_at: nowIso,
          usedAt: nowIso,
          linked_uuid: normalizedUuid,
          minecraft_username: playerCheck.cleaned,
        }
      : entry
  );

  // Enforce 1-to-1 active link per user_id and minecraft_uuid
  const existingForUser = params.linkedAccounts.find((a) => a.user_id === target.user_id);
  const linkedAccount: LinkedAccountRecord = {
    id: existingForUser?.id || `lnk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    minecraft_uuid: normalizedUuid,
    minecraft_username: playerCheck.cleaned,
    user_id: target.user_id,
    linked_at: nowIso,
  };

  const remainingLinks = params.linkedAccounts.filter(
    (a) => a.user_id !== target.user_id && a.minecraft_uuid.toLowerCase() !== normalizedUuid
  );

  return {
    ok: true,
    status: 200,
    authCodes: nextAuthCodes,
    linkedAccounts: [linkedAccount, ...remainingLinks].slice(0, 2000),
    linkedAccount,
  };
}

export function buildCommandsForOrderItems(params: {
  order: Pick<OrderItem, 'productId' | 'productName' | 'items'>;
  products: Array<Pick<ProductItem, 'id' | 'name' | 'category' | 'deliveryCommands'>>;
}): string[] {
  const byId = new Map(params.products.map((p) => [p.id, p]));
  const lines: OrderLineItem[] =
    Array.isArray(params.order.items) && params.order.items.length > 0
      ? params.order.items
      : [
          {
            productId: params.order.productId,
            productName: params.order.productName,
            quantity: 1,
            priceInr: 0,
          },
        ];

  const commands: string[] = [];
  for (const line of lines) {
    const product = byId.get(line.productId);
    const qty = Math.max(1, Math.min(20, Math.round(Number(line.quantity) || 1)));
    const rawTemplates =
      product && Array.isArray(product.deliveryCommands) && product.deliveryCommands.length > 0
        ? product.deliveryCommands
        : [
            `volex fulfill %player% ${sanitizeSlugId(line.productId || line.productName) || 'item'} ${qty}`,
          ];

    const normalized = normalizeStoreBridgeCommandList(rawTemplates, MAX_COMMANDS_PER_PRODUCT);
    if (
      product &&
      Array.isArray(product.deliveryCommands) &&
      product.deliveryCommands.length > 0
    ) {
      // Repeat per quantity up to cap, substituting {qty} if present while preserving %player%
      const hasQtyPlaceholder = normalized.some((cmd) => /\{qty\}/i.test(cmd));
      if (hasQtyPlaceholder) {
        for (const cmd of normalized) {
          commands.push(cmd.replace(/\{qty\}/gi, String(qty)));
        }
      } else {
        for (let i = 0; i < qty; i += 1) {
          for (const cmd of normalized) {
            if (commands.length >= MAX_COMMANDS_PER_ORDER) break;
            commands.push(cmd);
          }
          if (commands.length >= MAX_COMMANDS_PER_ORDER) break;
        }
      }
    } else {
      for (const cmd of normalized) {
        commands.push(cmd);
      }
    }
    if (commands.length >= MAX_COMMANDS_PER_ORDER) break;
  }

  return commands.slice(0, MAX_COMMANDS_PER_ORDER);
}

export function hasDuplicateTransactionId(params: {
  orders?: Array<Record<string, unknown>>;
  storeBridgeOrders?: StoreBridgeOrderRecord[];
  transactionId: string;
  excludeOrderId?: string;
}): boolean {
  const target = params.transactionId.trim().toUpperCase();
  if (!target) return false;
  const exclude = params.excludeOrderId?.trim();

  for (const ord of params.orders || []) {
    if (exclude && String(ord.id || '') === exclude) continue;
    const refs = [ord.transactionRef, ord.transaction_id];
    for (const r of refs) {
      if (typeof r === 'string' && r.trim().toUpperCase() === target) {
        return true;
      }
    }
  }

  for (const sb of params.storeBridgeOrders || []) {
    if (exclude && sb.id === exclude) continue;
    const refs = [sb.transaction_id, sb.esewa_ref_id];
    for (const r of refs) {
      if (typeof r === 'string' && r.trim().toUpperCase() === target) {
        return true;
      }
    }
  }

  return false;
}

export function enqueueStoreBridgeOrder(params: {
  orders: StoreBridgeOrderRecord[];
  id: string;
  transactionUuid?: string | null;
  transactionId?: string | null;
  screenshotUrl?: string | null;
  player: string;
  userId?: string | null;
  productId: string;
  amountNpr?: number;
  commands: string[];
  status?: StoreBridgeOrderStatus;
  paidAt?: string | null;
  now?: string;
}): {
  orders: StoreBridgeOrderRecord[];
  order: StoreBridgeOrderRecord;
  created: boolean;
} {
  const existing = params.orders.find((o) => o.id === params.id);
  if (existing) {
    return { orders: params.orders, order: existing, created: false };
  }

  const playerCheck = validateMinecraftUsername(params.player);
  if (!playerCheck.valid) {
    throw new Error(playerCheck.error || 'Invalid Minecraft username.');
  }

  const cleanCommands = normalizeStoreBridgeCommandList(params.commands, MAX_COMMANDS_PER_ORDER);
  if (cleanCommands.length === 0) {
    throw new Error('At least one valid delivery command is required.');
  }

  const safeOrderId = String(params.id || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  if (!safeOrderId) {
    throw new Error('Valid order ID is required.');
  }

  const nowIso = params.now || new Date().toISOString();
  const initialStatus: StoreBridgeOrderStatus = params.status || 'PENDING';
  const safeAmountNpr =
    typeof params.amountNpr === 'number' && Number.isFinite(params.amountNpr) && params.amountNpr >= 0
      ? Math.round(params.amountNpr * 100) / 100
      : undefined;
  const safeTxnId = params.transactionId ? String(params.transactionId).trim().slice(0, 128) : null;

  const order: StoreBridgeOrderRecord = {
    id: safeOrderId,
    transaction_uuid: params.transactionUuid ? String(params.transactionUuid).trim().slice(0, 128) : null,
    ...(safeTxnId ? { transaction_id: safeTxnId } : {}),
    ...(params.screenshotUrl ? { screenshot_url: String(params.screenshotUrl).slice(0, 500_000) } : {}),
    player: playerCheck.cleaned,
    user_id: params.userId ? String(params.userId).trim().slice(0, 128) : null,
    product_id: String(params.productId || 'custom').trim().slice(0, 128) || 'custom',
    ...(safeAmountNpr !== undefined ? { amount_npr: safeAmountNpr } : {}),
    commands: cleanCommands,
    status: initialStatus,
    esewa_ref_id: safeTxnId,
    failure_reason: null,
    rejection_reason: null,
    created_at: nowIso,
    paid_at: params.paidAt !== undefined ? params.paidAt : initialStatus === 'PENDING' ? nowIso : null,
    claimed_at: null,
  };

  return {
    orders: [order, ...params.orders].slice(0, 1000),
    order,
    created: true,
  };
}

export function markStoreBridgeOrderPaid(params: {
  orders: StoreBridgeOrderRecord[];
  idOrTransactionUuid: string;
  esewaRefId?: string | null;
  now?: string;
}): {
  ok: boolean;
  alreadyPaid: boolean;
  orders: StoreBridgeOrderRecord[];
  order?: StoreBridgeOrderRecord;
} {
  const key = params.idOrTransactionUuid.trim();
  const idx = params.orders.findIndex((o) => o.id === key || o.transaction_uuid === key);
  if (idx === -1) {
    return { ok: false, alreadyPaid: false, orders: params.orders };
  }
  const current = params.orders[idx];
  if (current.status === 'PENDING' || current.status === 'CLAIMED') {
    return { ok: true, alreadyPaid: true, orders: params.orders, order: current };
  }
  const nowIso = params.now || new Date().toISOString();
  const updated: StoreBridgeOrderRecord = {
    ...current,
    status: 'PENDING',
    esewa_ref_id: params.esewaRefId ? String(params.esewaRefId).trim().slice(0, 128) : current.esewa_ref_id ?? null,
    failure_reason: null,
    paid_at: current.paid_at || nowIso,
  };
  const nextOrders = [...params.orders];
  nextOrders[idx] = updated;
  return { ok: true, alreadyPaid: false, orders: nextOrders, order: updated };
}

export function approveStoreBridgeOrder(params: {
  orders: StoreBridgeOrderRecord[];
  idOrTransactionUuid: string;
  now?: string;
}): {
  ok: boolean;
  alreadyApproved: boolean;
  orders: StoreBridgeOrderRecord[];
  order?: StoreBridgeOrderRecord;
} {
  const key = params.idOrTransactionUuid.trim();
  const idx = params.orders.findIndex((o) => o.id === key || o.transaction_uuid === key);
  if (idx === -1) {
    return { ok: false, alreadyApproved: false, orders: params.orders };
  }
  const current = params.orders[idx];
  if (current.status === 'PENDING' || current.status === 'CLAIMED') {
    return { ok: true, alreadyApproved: true, orders: params.orders, order: current };
  }
  const nowIso = params.now || new Date().toISOString();
  const updated: StoreBridgeOrderRecord = {
    ...current,
    status: 'PENDING',
    failure_reason: null,
    rejection_reason: null,
    paid_at: current.paid_at || nowIso,
  };
  const nextOrders = [...params.orders];
  nextOrders[idx] = updated;
  return { ok: true, alreadyApproved: false, orders: nextOrders, order: updated };
}

export function rejectStoreBridgeOrder(params: {
  orders: StoreBridgeOrderRecord[];
  idOrTransactionUuid: string;
  reason?: string;
}): {
  ok: boolean;
  orders: StoreBridgeOrderRecord[];
  order?: StoreBridgeOrderRecord;
} {
  const key = params.idOrTransactionUuid.trim();
  const idx = params.orders.findIndex((o) => o.id === key || o.transaction_uuid === key);
  if (idx === -1) {
    return { ok: false, orders: params.orders };
  }
  const current = params.orders[idx];
  if (current.status === 'CLAIMED') {
    return { ok: false, orders: params.orders, order: current };
  }
  const safeReason = params.reason ? String(params.reason).trim().slice(0, 240) : 'Payment verification rejected by admin.';
  const updated: StoreBridgeOrderRecord = {
    ...current,
    status: 'REJECTED',
    rejection_reason: safeReason,
    failure_reason: safeReason,
  };
  const nextOrders = [...params.orders];
  nextOrders[idx] = updated;
  return { ok: true, orders: nextOrders, order: updated };
}

export function markStoreBridgeOrderFailed(params: {
  orders: StoreBridgeOrderRecord[];
  idOrTransactionUuid: string;
  reason?: string;
}): {
  ok: boolean;
  orders: StoreBridgeOrderRecord[];
  order?: StoreBridgeOrderRecord;
} {
  const key = params.idOrTransactionUuid.trim();
  const idx = params.orders.findIndex((o) => o.id === key || o.transaction_uuid === key);
  if (idx === -1) {
    return { ok: false, orders: params.orders };
  }
  const current = params.orders[idx];
  // Never downgrade already paid or delivered orders
  if (current.status === 'PENDING' || current.status === 'CLAIMED') {
    return { ok: true, orders: params.orders, order: current };
  }
  const updated: StoreBridgeOrderRecord = {
    ...current,
    status: 'FAILED',
    failure_reason: params.reason ? String(params.reason).trim().slice(0, 240) : 'Payment failed or cancelled.',
  };
  const nextOrders = [...params.orders];
  nextOrders[idx] = updated;
  return { ok: true, orders: nextOrders, order: updated };
}

export function getPendingStoreBridgeOrders(
  orders: StoreBridgeOrderRecord[]
): StoreBridgePendingPayload[] {
  return orders
    .filter((o) => o.status === 'PENDING')
    .map((o) => ({
      id: o.id,
      player: o.player,
      commands: o.commands,
    }));
}

export function markStoreBridgeOrderClaimed(params: {
  orders: StoreBridgeOrderRecord[];
  id: unknown;
  now?: string;
}): {
  ok: boolean;
  status: number;
  error?: string;
  orders: StoreBridgeOrderRecord[];
  order?: StoreBridgeOrderRecord;
} {
  const orderId = typeof params.id === 'string' ? params.id.trim() : '';
  if (!orderId) {
    return {
      ok: false,
      status: 400,
      error: 'Order id is required.',
      orders: params.orders,
    };
  }

  const idx = params.orders.findIndex((o) => o.id === orderId);
  if (idx === -1) {
    return {
      ok: false,
      status: 404,
      error: `Order "${orderId}" not found.`,
      orders: params.orders,
    };
  }

  const current = params.orders[idx];
  if (current.status === 'CLAIMED') {
    return {
      ok: true,
      status: 200,
      orders: params.orders,
      order: current,
    };
  }

  if (current.status !== 'PENDING') {
    return {
      ok: false,
      status: 400,
      error: `Order "${orderId}" is in status "${current.status}" and cannot be claimed.`,
      orders: params.orders,
    };
  }

  const updated: StoreBridgeOrderRecord = {
    ...current,
    status: 'CLAIMED',
    claimed_at: params.now || new Date().toISOString(),
  };

  const nextOrders = [...params.orders];
  nextOrders[idx] = updated;

  return {
    ok: true,
    status: 200,
    orders: nextOrders,
    order: updated,
  };
}
