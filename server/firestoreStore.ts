import crypto from 'node:crypto';
import { FieldValue, Timestamp, type Firestore, type WriteBatch } from 'firebase-admin/firestore';
import type {
  AnnouncementItem,
  CouponItem,
  DeliveryAttemptLog,
  DeliveryQueueJob,
  OrderItem,
  PlayerNotificationItem,
  PlayerServerStats,
  RecentPurchasePublicItem,
  RefundRequestItem,
  ServerEventItem,
  StoreRuntimeSettings,
  WebsiteEditorConfig,
  WebsiteVersionSnapshot,
} from '../src/types/store.ts';
import type {
  AuthCodeErrorReason,
  AuthCodeRecord,
  LinkedAccountRecord,
  StoreBridgeMeta,
  StoreBridgeOrderRecord,
} from './storeBridge.ts';
import {
  AUTH_CODE_CLOCK_SKEW_MS,
  AUTH_CODE_TTL_MS,
  DEFAULT_STOREBRIDGE_META,
  generateLinkCode,
  isValidMinecraftUuid,
  normalizeAuthCode,
  normalizeMinecraftUuid,
  parseFirestoreTimestampMs,
  resolveAuthCodeExpiryMs,
} from './storeBridge.ts';
import type { ActivityLogEntry, PersistedStoreState, PluginHeartbeatMeta } from './storeState.ts';
import { maskPlayerName, parseTimestampToIsoDate, validateMinecraftUsername } from '../src/utils/storeLogic.ts';
import { withFirestoreContext } from './firebaseAdmin.ts';

const MAX_BATCH_OPS = 400;

export const COLLECTIONS = {
  siteConfig: 'siteConfig',
  storeSettings: 'storeSettings',
  websiteConfig: 'websiteConfig',
  websiteVersions: 'websiteVersions',
  categories: 'categories',
  products: 'products',
  paymentMethods: 'paymentMethods',
  staff: 'staff',
  wikiArticles: 'wikiArticles',
  rules: 'rules',
  coupons: 'coupons',
  announcements: 'announcements',
  serverEvents: 'serverEvents',
  orders: 'orders',
  users: 'users',
  supportTickets: 'supportTickets',
  refundRequests: 'refundRequests',
  deliveryJobs: 'deliveryJobs',
  deliveryLogs: 'deliveryLogs',
  notifications: 'notifications',
  wishlists: 'wishlists',
  playerStats: 'playerStats',
  linkedAccounts: 'linked_accounts',
  authCodes: 'auth_codes',
  storebridgeOrders: 'storebridge_orders',
  activityLogs: 'activityLogs',
  serverMeta: 'serverMeta',
} as const;

type CollectionKey =
  | 'categories'
  | 'products'
  | 'paymentMethods'
  | 'staff'
  | 'wikiArticles'
  | 'rules'
  | 'orders'
  | 'users'
  | 'supportTickets';

function safeDocId(raw: unknown, fallbackPrefix = 'doc'): string {
  const s = String(raw ?? '').trim().replace(/\//g, '_');
  if (!s || s === '.' || s === '..') {
    return `${fallbackPrefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  }
  return s.slice(0, 200);
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(stripUndefinedDeep(value));
  } catch {
    return '';
  }
}

interface BatchOp {
  path: string;
  apply: (batch: WriteBatch) => void;
}

async function commitOpsInBatches(db: Firestore, ops: BatchOp[]): Promise<void> {
  if (ops.length === 0) return;
  for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
    const batch = db.batch();
    const chunk = ops.slice(i, i + MAX_BATCH_OPS);
    for (const op of chunk) op.apply(batch);
    const previewPaths = chunk
      .slice(0, 5)
      .map((op) => op.path)
      .join(', ');
    const label = chunk.length > 5 ? `${previewPaths} (+${chunk.length - 5} more)` : previewPaths;
    await withFirestoreContext('batch.commit', label, () => batch.commit());
  }
}

function diffCollectionOps(params: {
  db: Firestore;
  collectionName: string;
  idGetter: (item: Record<string, unknown>) => string;
  prevList: Array<Record<string, unknown>>;
  nextList: Array<Record<string, unknown>>;
}): BatchOp[] {
  const { db, collectionName, idGetter, prevList, nextList } = params;
  const prevMap = new Map<string, string>();
  for (const item of prevList) {
    const id = idGetter(item);
    if (id) prevMap.set(id, stableJson(item));
  }

  const nextMap = new Map<string, Record<string, unknown>>();
  for (const item of nextList) {
    const id = idGetter(item);
    if (id) nextMap.set(id, item);
  }

  const ops: BatchOp[] = [];
  const col = db.collection(collectionName);

  for (const [id, item] of nextMap.entries()) {
    const serialized = stableJson(item);
    if (prevMap.get(id) !== serialized) {
      const clean = stripUndefinedDeep(item);
      const docId = safeDocId(id);
      ops.push({
        path: `${collectionName}/${docId}`,
        apply: (batch) => batch.set(col.doc(docId), clean),
      });
    }
  }

  for (const prevId of prevMap.keys()) {
    if (!nextMap.has(prevId)) {
      const docId = safeDocId(prevId);
      ops.push({
        path: `${collectionName}/${docId}`,
        apply: (batch) => batch.delete(col.doc(docId)),
      });
    }
  }

  return ops;
}

function sortByIsoDesc<T>(items: T[], getter: (item: T) => unknown): T[] {
  return [...items].sort(
    (a, b) => parseTimestampToIsoDate(getter(b)).getTime() - parseTimestampToIsoDate(getter(a)).getTime()
  );
}

function mapDocs<T>(snap: FirebaseFirestore.QuerySnapshot): T[] {
  return snap.docs.map((d) => d.data() as T);
}

/**
 * Full Firestore-backed persistence adapter replacing local `.data/store-state.json`.
 *
 * Guarantees:
 * - Never writes to local filesystem or source files.
 * - Never silently falls back to DEFAULT_* seed values on read/write failures.
 * - Maps Supabase user.id directly as Firestore document keys / foreign keys.
 * - Tracks per-request baseline snapshots to emit minimal batched Firestore diffs.
 */
export function createFirestoreStorePersistence(db: Firestore) {
  const baselineSnapshots = new WeakMap<object, PersistedStoreState>();

  const getDocTracked = (collectionName: string, docId: string) =>
    withFirestoreContext('get', `${collectionName}/${docId}`, () =>
      db.collection(collectionName).doc(docId).get()
    );

  const listColTracked = (collectionName: string, maxDocs: number) =>
    withFirestoreContext('list', collectionName, () =>
      db.collection(collectionName).limit(maxDocs).get()
    );

  async function readState(): Promise<PersistedStoreState> {
    const [
      siteConfigDoc,
      storeSettingsDoc,
      websitePublishedDoc,
      websiteDraftDoc,
      heartbeatDoc,
      storebridgeMetaDoc,
      stateMetaDoc,
      websiteVersionsSnap,
      categoriesSnap,
      productsSnap,
      paymentMethodsSnap,
      staffSnap,
      wikiSnap,
      rulesSnap,
      couponsSnap,
      announcementsSnap,
      eventsSnap,
      ordersSnap,
      usersSnap,
      ticketsSnap,
      refundsSnap,
      deliveryJobsSnap,
      deliveryLogsSnap,
      notificationsSnap,
      wishlistsSnap,
      playerStatsSnap,
      linkedAccountsSnap,
      authCodesSnap,
      storebridgeOrdersSnap,
      activityLogsSnap,
    ] = await Promise.all([
      getDocTracked(COLLECTIONS.siteConfig, 'main'),
      getDocTracked(COLLECTIONS.storeSettings, 'main'),
      getDocTracked(COLLECTIONS.websiteConfig, 'published'),
      getDocTracked(COLLECTIONS.websiteConfig, 'draft'),
      getDocTracked(COLLECTIONS.serverMeta, 'pluginHeartbeat'),
      getDocTracked(COLLECTIONS.serverMeta, 'storebridgeMeta'),
      getDocTracked(COLLECTIONS.serverMeta, 'stateMeta'),
      listColTracked(COLLECTIONS.websiteVersions, 30),
      listColTracked(COLLECTIONS.categories, 200),
      listColTracked(COLLECTIONS.products, 500),
      listColTracked(COLLECTIONS.paymentMethods, 100),
      listColTracked(COLLECTIONS.staff, 200),
      listColTracked(COLLECTIONS.wikiArticles, 300),
      listColTracked(COLLECTIONS.rules, 300),
      listColTracked(COLLECTIONS.coupons, 300),
      listColTracked(COLLECTIONS.announcements, 200),
      listColTracked(COLLECTIONS.serverEvents, 200),
      listColTracked(COLLECTIONS.orders, 1000),
      listColTracked(COLLECTIONS.users, 2000),
      listColTracked(COLLECTIONS.supportTickets, 1000),
      listColTracked(COLLECTIONS.refundRequests, 500),
      listColTracked(COLLECTIONS.deliveryJobs, 500),
      listColTracked(COLLECTIONS.deliveryLogs, 500),
      listColTracked(COLLECTIONS.notifications, 400),
      listColTracked(COLLECTIONS.wishlists, 2000),
      listColTracked(COLLECTIONS.playerStats, 1000),
      listColTracked(COLLECTIONS.linkedAccounts, 2000),
      listColTracked(COLLECTIONS.authCodes, 500),
      listColTracked(COLLECTIONS.storebridgeOrders, 1000),
      listColTracked(COLLECTIONS.activityLogs, 250),
    ]);

    const wishlists: Record<string, string[]> = {};
    for (const docSnap of wishlistsSnap.docs) {
      const data = docSnap.data() as { productIds?: unknown };
      wishlists[docSnap.id] = Array.isArray(data?.productIds)
        ? data.productIds.map((x) => String(x))
        : [];
    }

    const playerStats: Record<string, PlayerServerStats> = {};
    for (const docSnap of playerStatsSnap.docs) {
      playerStats[docSnap.id] = docSnap.data() as PlayerServerStats;
    }

    const hb = (heartbeatDoc.exists ? heartbeatDoc.data() : undefined) as
      | Partial<PluginHeartbeatMeta>
      | undefined;
    const sbMeta = (storebridgeMetaDoc.exists ? storebridgeMetaDoc.data() : undefined) as
      | Partial<StoreBridgeMeta>
      | undefined;
    const stateMeta = (stateMetaDoc.exists ? stateMetaDoc.data() : undefined) as
      | { updatedAt?: string }
      | undefined;

    const state: PersistedStoreState = {
      ...(siteConfigDoc.exists ? { siteConfig: siteConfigDoc.data() as Record<string, unknown> } : {}),
      ...(storeSettingsDoc.exists
        ? { storeSettings: storeSettingsDoc.data() as StoreRuntimeSettings }
        : {}),
      ...(websitePublishedDoc.exists
        ? { websitePublished: websitePublishedDoc.data() as Record<string, unknown> }
        : {}),
      ...(websiteDraftDoc.exists
        ? { websiteDraft: websiteDraftDoc.data() as Record<string, unknown> }
        : {}),
      websiteVersions: sortByIsoDesc(
        mapDocs<WebsiteVersionSnapshot>(websiteVersionsSnap),
        (v) => v.createdAt
      ),
      ...(categoriesSnap.empty
        ? {}
        : { categories: mapDocs<Record<string, unknown>>(categoriesSnap) }),
      ...(productsSnap.empty ? {} : { products: mapDocs<Record<string, unknown>>(productsSnap) }),
      ...(paymentMethodsSnap.empty
        ? {}
        : { paymentMethods: mapDocs<Record<string, unknown>>(paymentMethodsSnap) }),
      ...(staffSnap.empty ? {} : { staff: mapDocs<Record<string, unknown>>(staffSnap) }),
      ...(wikiSnap.empty ? {} : { wikiArticles: mapDocs<Record<string, unknown>>(wikiSnap) }),
      ...(rulesSnap.empty ? {} : { rules: mapDocs<Record<string, unknown>>(rulesSnap) }),
      coupons: sortByIsoDesc(mapDocs<CouponItem>(couponsSnap), (c) => c.updatedAt),
      announcements: sortByIsoDesc(
        mapDocs<AnnouncementItem>(announcementsSnap),
        (a) => a.updatedAt || a.createdAt
      ),
      serverEvents: sortByIsoDesc(mapDocs<ServerEventItem>(eventsSnap), (e) => e.startsAt),
      orders: sortByIsoDesc(mapDocs<Record<string, unknown>>(ordersSnap), (o) => o.createdAt),
      users: sortByIsoDesc(mapDocs<Record<string, unknown>>(usersSnap), (u) => u.createdAt),
      supportTickets: sortByIsoDesc(
        mapDocs<Record<string, unknown>>(ticketsSnap),
        (t) => t.createdAt
      ),
      refundRequests: sortByIsoDesc(
        mapDocs<RefundRequestItem>(refundsSnap),
        (r) => r.createdAt
      ),
      deliveryJobs: sortByIsoDesc(
        mapDocs<DeliveryQueueJob>(deliveryJobsSnap),
        (j) => j.createdAt
      ),
      deliveryLogs: sortByIsoDesc(
        mapDocs<DeliveryAttemptLog>(deliveryLogsSnap),
        (l) => l.createdAt
      ),
      notifications: sortByIsoDesc(
        mapDocs<PlayerNotificationItem>(notificationsSnap),
        (n) => n.createdAt
      ),
      wishlists,
      playerStats,
      pluginHeartbeat: {
        lastHeartbeatAt: hb?.lastHeartbeatAt ?? null,
        pluginVersion: hb?.pluginVersion ?? null,
        tps: hb?.tps ?? null,
        onlinePlayersReported: hb?.onlinePlayersReported ?? null,
      },
      linked_accounts: sortByIsoDesc(
        mapDocs<LinkedAccountRecord>(linkedAccountsSnap),
        (l) => l.linked_at
      ),
      auth_codes: mapDocs<AuthCodeRecord>(authCodesSnap),
      storebridge_orders: sortByIsoDesc(
        mapDocs<StoreBridgeOrderRecord>(storebridgeOrdersSnap),
        (o) => o.created_at
      ),
      storebridgeMeta: {
        ...DEFAULT_STOREBRIDGE_META,
        ...(sbMeta || {}),
      },
      activityLogs: sortByIsoDesc(
        mapDocs<ActivityLogEntry>(activityLogsSnap),
        (l) => l.createdAt
      ),
      updatedAt: stateMeta?.updatedAt || new Date().toISOString(),
    };

    const snapshotCopy = JSON.parse(stableJson(state)) as PersistedStoreState;
    baselineSnapshots.set(state, snapshotCopy);
    return state;
  }

  async function writeState(
    next: PersistedStoreState,
    explicitBase?: PersistedStoreState
  ): Promise<PersistedStoreState> {
    const base =
      (explicitBase ? baselineSnapshots.get(explicitBase) || explicitBase : undefined) ||
      baselineSnapshots.get(next) ||
      (await readState());
    const nowIso = new Date().toISOString();
    const ops: BatchOp[] = [];

    const writeSingleton = (collectionName: string, docId: string, prevVal: unknown, nextVal: unknown) => {
      if (stableJson(prevVal) === stableJson(nextVal)) return;
      const ref = db.collection(collectionName).doc(docId);
      const docPath = `${collectionName}/${docId}`;
      if (nextVal === undefined || nextVal === null) {
        if (prevVal !== undefined && prevVal !== null) {
          ops.push({ path: docPath, apply: (batch) => batch.delete(ref) });
        }
      } else {
        const clean = stripUndefinedDeep(nextVal as Record<string, unknown>);
        ops.push({ path: docPath, apply: (batch) => batch.set(ref, clean) });
      }
    };

    writeSingleton(COLLECTIONS.siteConfig, 'main', base.siteConfig, next.siteConfig);
    writeSingleton(COLLECTIONS.storeSettings, 'main', base.storeSettings, next.storeSettings);
    writeSingleton(
      COLLECTIONS.websiteConfig,
      'published',
      base.websitePublished,
      next.websitePublished
    );
    writeSingleton(COLLECTIONS.websiteConfig, 'draft', base.websiteDraft, next.websiteDraft);
    writeSingleton(
      COLLECTIONS.serverMeta,
      'pluginHeartbeat',
      base.pluginHeartbeat,
      next.pluginHeartbeat
    );
    writeSingleton(
      COLLECTIONS.serverMeta,
      'storebridgeMeta',
      base.storebridgeMeta,
      next.storebridgeMeta
    );

    const collectionSpecs: Array<{
      name: string;
      idGetter: (item: Record<string, unknown>) => string;
      prev: Array<Record<string, unknown>> | undefined;
      next: Array<Record<string, unknown>> | undefined;
      onlyIfProvided?: boolean;
    }> = [
      {
        name: COLLECTIONS.websiteVersions,
        idGetter: (x) => String(x.id || ''),
        prev: base.websiteVersions as unknown as Array<Record<string, unknown>>,
        next: next.websiteVersions as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.categories,
        idGetter: (x) => String(x.id || ''),
        prev: base.categories,
        next: next.categories,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.products,
        idGetter: (x) => String(x.id || ''),
        prev: base.products,
        next: next.products,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.paymentMethods,
        idGetter: (x) => String(x.id || ''),
        prev: base.paymentMethods,
        next: next.paymentMethods,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.staff,
        idGetter: (x) => String(x.id || ''),
        prev: base.staff,
        next: next.staff,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.wikiArticles,
        idGetter: (x) => String(x.id || ''),
        prev: base.wikiArticles,
        next: next.wikiArticles,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.rules,
        idGetter: (x) => String(x.id || ''),
        prev: base.rules,
        next: next.rules,
        onlyIfProvided: true,
      },
      {
        name: COLLECTIONS.coupons,
        idGetter: (x) => String(x.id || ''),
        prev: base.coupons as unknown as Array<Record<string, unknown>>,
        next: next.coupons as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.announcements,
        idGetter: (x) => String(x.id || ''),
        prev: base.announcements as unknown as Array<Record<string, unknown>>,
        next: next.announcements as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.serverEvents,
        idGetter: (x) => String(x.id || ''),
        prev: base.serverEvents as unknown as Array<Record<string, unknown>>,
        next: next.serverEvents as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.orders,
        idGetter: (x) => String(x.id || ''),
        prev: base.orders,
        next: next.orders,
      },
      {
        name: COLLECTIONS.users,
        idGetter: (x) => String(x.uid || ''),
        prev: base.users,
        next: next.users,
      },
      {
        name: COLLECTIONS.supportTickets,
        idGetter: (x) => String(x.id || ''),
        prev: base.supportTickets,
        next: next.supportTickets,
      },
      {
        name: COLLECTIONS.refundRequests,
        idGetter: (x) => String(x.id || ''),
        prev: base.refundRequests as unknown as Array<Record<string, unknown>>,
        next: next.refundRequests as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.deliveryJobs,
        idGetter: (x) => String(x.id || ''),
        prev: base.deliveryJobs as unknown as Array<Record<string, unknown>>,
        next: next.deliveryJobs as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.deliveryLogs,
        idGetter: (x) => String(x.id || ''),
        prev: base.deliveryLogs as unknown as Array<Record<string, unknown>>,
        next: next.deliveryLogs as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.notifications,
        idGetter: (x) => String(x.id || ''),
        prev: base.notifications as unknown as Array<Record<string, unknown>>,
        next: next.notifications as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.linkedAccounts,
        idGetter: (x) => String(x.id || ''),
        prev: base.linked_accounts as unknown as Array<Record<string, unknown>>,
        next: next.linked_accounts as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.authCodes,
        idGetter: (x) => String(x.code || ''),
        prev: base.auth_codes as unknown as Array<Record<string, unknown>>,
        next: next.auth_codes as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.storebridgeOrders,
        idGetter: (x) => String(x.id || ''),
        prev: base.storebridge_orders as unknown as Array<Record<string, unknown>>,
        next: next.storebridge_orders as unknown as Array<Record<string, unknown>>,
      },
      {
        name: COLLECTIONS.activityLogs,
        idGetter: (x) => String(x.id || ''),
        prev: base.activityLogs as unknown as Array<Record<string, unknown>>,
        next: next.activityLogs as unknown as Array<Record<string, unknown>>,
      },
    ];

    for (const spec of collectionSpecs) {
      if (spec.onlyIfProvided && spec.next === undefined) continue;
      ops.push(
        ...diffCollectionOps({
          db,
          collectionName: spec.name,
          idGetter: spec.idGetter,
          prevList: Array.isArray(spec.prev) ? spec.prev : [],
          nextList: Array.isArray(spec.next) ? spec.next : [],
        })
      );
    }

    // Wishlists keyed by Supabase user.id
    const prevWishlists = base.wishlists || {};
    const nextWishlists = next.wishlists || {};
    const wlCol = db.collection(COLLECTIONS.wishlists);
    for (const [uid, productIds] of Object.entries(nextWishlists)) {
      if (stableJson(prevWishlists[uid]) !== stableJson(productIds)) {
        const docId = safeDocId(uid);
        ops.push({
          path: `${COLLECTIONS.wishlists}/${docId}`,
          apply: (batch) =>
            batch.set(wlCol.doc(docId), {
              userId: uid,
              productIds: Array.isArray(productIds) ? productIds.map((p) => String(p)) : [],
              updatedAt: nowIso,
            }),
        });
      }
    }
    for (const prevUid of Object.keys(prevWishlists)) {
      if (!(prevUid in nextWishlists)) {
        const docId = safeDocId(prevUid);
        ops.push({
          path: `${COLLECTIONS.wishlists}/${docId}`,
          apply: (batch) => batch.delete(wlCol.doc(docId)),
        });
      }
    }

    // Player stats keyed by lowercase IGN
    const prevStats = base.playerStats || {};
    const nextStats = next.playerStats || {};
    const statsCol = db.collection(COLLECTIONS.playerStats);
    for (const [ignKey, statsObj] of Object.entries(nextStats)) {
      if (stableJson(prevStats[ignKey]) !== stableJson(statsObj)) {
        const docId = safeDocId(ignKey);
        const clean = stripUndefinedDeep(statsObj);
        ops.push({
          path: `${COLLECTIONS.playerStats}/${docId}`,
          apply: (batch) => batch.set(statsCol.doc(docId), clean),
        });
      }
    }
    for (const prevKey of Object.keys(prevStats)) {
      if (!(prevKey in nextStats)) {
        const docId = safeDocId(prevKey);
        ops.push({
          path: `${COLLECTIONS.playerStats}/${docId}`,
          apply: (batch) => batch.delete(statsCol.doc(docId)),
        });
      }
    }

    const updated: PersistedStoreState = {
      ...next,
      updatedAt: nowIso,
    };

    if (ops.length > 0) {
      ops.push({
        path: `${COLLECTIONS.serverMeta}/stateMeta`,
        apply: (batch) =>
          batch.set(db.collection(COLLECTIONS.serverMeta).doc('stateMeta'), {
            updatedAt: nowIso,
          }),
      });
      await commitOpsInBatches(db, ops);
    }

    baselineSnapshots.set(updated, JSON.parse(stableJson(updated)) as PersistedStoreState);
    return updated;
  }

  async function appendActivityLog(
    entry: Omit<ActivityLogEntry, 'id' | 'createdAt'>
  ): Promise<ActivityLogEntry> {
    const logItem: ActivityLogEntry = {
      id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorEmail: entry.actorEmail || 'admin',
      action: entry.action,
      target: entry.target,
      details: entry.details,
      createdAt: new Date().toISOString(),
    };
    const docId = safeDocId(logItem.id);
    await withFirestoreContext('set', `${COLLECTIONS.activityLogs}/${docId}`, () =>
      db.collection(COLLECTIONS.activityLogs).doc(docId).set(stripUndefinedDeep(logItem))
    );
    return logItem;
  }

  async function pushNotification(
    entry: Omit<PlayerNotificationItem, 'id' | 'read' | 'createdAt'>
  ): Promise<PlayerNotificationItem> {
    const item: PlayerNotificationItem = {
      ...entry,
      id: `notif_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      read: false,
      createdAt: new Date().toISOString(),
    };
    const docId = safeDocId(item.id);
    await withFirestoreContext('set', `${COLLECTIONS.notifications}/${docId}`, () =>
      db.collection(COLLECTIONS.notifications).doc(docId).set(stripUndefinedDeep(item))
    );
    return item;
  }

  async function saveWebsiteDraft(draft: Record<string, unknown>): Promise<{
    websiteDraft: Record<string, unknown>;
    websitePublished: Record<string, unknown> | null;
    websiteVersions: WebsiteVersionSnapshot[];
  }> {
    const payload = stripUndefinedDeep({
      ...draft,
      updatedAt: new Date().toISOString(),
    });
    const [publishedDoc, versionsSnap] = await Promise.all([
      getDocTracked(COLLECTIONS.websiteConfig, 'published'),
      listColTracked(COLLECTIONS.websiteVersions, 30),
      withFirestoreContext('set', `${COLLECTIONS.websiteConfig}/draft`, () =>
        db.collection(COLLECTIONS.websiteConfig).doc('draft').set(payload)
      ),
    ]);
    await withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
      db
        .collection(COLLECTIONS.serverMeta)
        .doc('stateMeta')
        .set({ updatedAt: payload.updatedAt }, { merge: true })
    );
    const verifiedDraftDoc = await getDocTracked(COLLECTIONS.websiteConfig, 'draft');
    if (!verifiedDraftDoc.exists) {
      throw new Error('Verified Firestore read-back failed after saving website draft.');
    }
    return {
      websiteDraft: verifiedDraftDoc.data() as Record<string, unknown>,
      websitePublished: publishedDoc.exists
        ? (publishedDoc.data() as Record<string, unknown>)
        : null,
      websiteVersions: sortByIsoDesc(
        mapDocs<WebsiteVersionSnapshot>(versionsSnap),
        (v) => v.createdAt
      ),
    };
  }

  async function publishWebsiteDraft(
    overrideDraft?: Record<string, unknown>,
    actorEmail = 'admin'
  ): Promise<{
    websitePublished: Record<string, unknown> | null;
    websiteDraft: Record<string, unknown> | null;
    siteConfig: Record<string, unknown> | null;
    websiteVersions: WebsiteVersionSnapshot[];
  }> {
    const [publishedDoc, draftDoc, siteConfigDoc, versionsSnap] = await Promise.all([
      getDocTracked(COLLECTIONS.websiteConfig, 'published'),
      getDocTracked(COLLECTIONS.websiteConfig, 'draft'),
      getDocTracked(COLLECTIONS.siteConfig, 'main'),
      listColTracked(COLLECTIONS.websiteVersions, 30),
    ]);

    const currentPublished = publishedDoc.exists
      ? (publishedDoc.data() as Record<string, unknown>)
      : null;
    const currentDraft = draftDoc.exists ? (draftDoc.data() as Record<string, unknown>) : null;
    const source = overrideDraft || currentDraft || currentPublished;

    let nextVersions = sortByIsoDesc(
      mapDocs<WebsiteVersionSnapshot>(versionsSnap),
      (v) => v.createdAt
    );

    if (!source) {
      return {
        websitePublished: currentPublished,
        websiteDraft: currentDraft,
        siteConfig: siteConfigDoc.exists ? (siteConfigDoc.data() as Record<string, unknown>) : null,
        websiteVersions: nextVersions,
      };
    }

    const nowIso = new Date().toISOString();
    const ops: BatchOp[] = [];

    if (currentPublished) {
      const snapshot: WebsiteVersionSnapshot = {
        id: `ver_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        label: `Published Snapshot (${new Date().toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })})`,
        createdBy: actorEmail,
        createdAt: nowIso,
        config: currentPublished as unknown as WebsiteEditorConfig,
      };
      const snapId = safeDocId(snapshot.id);
      ops.push({
        path: `${COLLECTIONS.websiteVersions}/${snapId}`,
        apply: (batch) =>
          batch.set(
            db.collection(COLLECTIONS.websiteVersions).doc(snapId),
            stripUndefinedDeep(snapshot)
          ),
      });
      nextVersions = [snapshot, ...nextVersions];
      for (const stale of nextVersions.slice(15)) {
        const staleId = safeDocId(stale.id);
        ops.push({
          path: `${COLLECTIONS.websiteVersions}/${staleId}`,
          apply: (batch) => batch.delete(db.collection(COLLECTIONS.websiteVersions).doc(staleId)),
        });
      }
      nextVersions = nextVersions.slice(0, 15);
    }

    const publishedPayload = stripUndefinedDeep({
      ...source,
      updatedAt: nowIso,
    });

    const currentSiteConfig = siteConfigDoc.exists
      ? (siteConfigDoc.data() as Record<string, unknown>)
      : {};
    const mergedSiteConfig = stripUndefinedDeep({
      ...currentSiteConfig,
      ...(typeof source.heroEyebrow === 'string' ? { heroEyebrow: source.heroEyebrow } : {}),
      ...(typeof source.heroTitle === 'string' ? { heroTitle: source.heroTitle } : {}),
      ...(typeof source.heroSubtitle === 'string' ? { heroSubtitle: source.heroSubtitle } : {}),
      ...(typeof source.heroDescription === 'string'
        ? { heroDescription: source.heroDescription }
        : {}),
      ...(typeof source.heroCtaText === 'string' ? { heroCtaText: source.heroCtaText } : {}),
      ...(typeof source.heroImageUrl === 'string' ? { heroImageUrl: source.heroImageUrl } : {}),
      ...(typeof source.announcementBanner === 'string'
        ? { announcementBanner: source.announcementBanner }
        : {}),
      ...(typeof source.announcementEnabled === 'boolean'
        ? { announcementEnabled: source.announcementEnabled }
        : {}),
      updatedAt: nowIso,
    });

    ops.push({
      path: `${COLLECTIONS.websiteConfig}/published`,
      apply: (batch) =>
        batch.set(db.collection(COLLECTIONS.websiteConfig).doc('published'), publishedPayload),
    });
    ops.push({
      path: `${COLLECTIONS.websiteConfig}/draft`,
      apply: (batch) =>
        batch.set(db.collection(COLLECTIONS.websiteConfig).doc('draft'), publishedPayload),
    });
    ops.push({
      path: `${COLLECTIONS.siteConfig}/main`,
      apply: (batch) => batch.set(db.collection(COLLECTIONS.siteConfig).doc('main'), mergedSiteConfig),
    });
    ops.push({
      path: `${COLLECTIONS.serverMeta}/stateMeta`,
      apply: (batch) =>
        batch.set(db.collection(COLLECTIONS.serverMeta).doc('stateMeta'), { updatedAt: nowIso }),
    });

    await commitOpsInBatches(db, ops);

    const [verifiedPublishedDoc, verifiedSiteConfigDoc] = await Promise.all([
      getDocTracked(COLLECTIONS.websiteConfig, 'published'),
      getDocTracked(COLLECTIONS.siteConfig, 'main'),
    ]);
    if (!verifiedPublishedDoc.exists || !verifiedSiteConfigDoc.exists) {
      throw new Error('Verified Firestore read-back failed after publishing website config.');
    }
    const verifiedPublished = verifiedPublishedDoc.data() as Record<string, unknown>;
    const verifiedSiteConfig = verifiedSiteConfigDoc.data() as Record<string, unknown>;

    return {
      websitePublished: verifiedPublished,
      websiteDraft: verifiedPublished,
      siteConfig: verifiedSiteConfig,
      websiteVersions: nextVersions,
    };
  }

  async function restoreWebsiteVersion(versionId: string): Promise<{
    websiteDraft: Record<string, unknown>;
    websiteVersions: WebsiteVersionSnapshot[];
  } | null> {
    const versionDoc = await getDocTracked(COLLECTIONS.websiteVersions, safeDocId(versionId));
    if (!versionDoc.exists) return null;
    const match = versionDoc.data() as WebsiteVersionSnapshot;
    const nowIso = new Date().toISOString();
    const draftPayload = stripUndefinedDeep({
      ...(match.config as unknown as Record<string, unknown>),
      updatedAt: nowIso,
    });
    const [versionsSnap] = await Promise.all([
      listColTracked(COLLECTIONS.websiteVersions, 30),
      withFirestoreContext('set', `${COLLECTIONS.websiteConfig}/draft`, () =>
        db.collection(COLLECTIONS.websiteConfig).doc('draft').set(draftPayload)
      ),
      withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
        db.collection(COLLECTIONS.serverMeta).doc('stateMeta').set({ updatedAt: nowIso })
      ),
    ]);
    return {
      websiteDraft: draftPayload,
      websiteVersions: sortByIsoDesc(
        mapDocs<WebsiteVersionSnapshot>(versionsSnap),
        (v) => v.createdAt
      ),
    };
  }

  async function discardWebsiteDraft(): Promise<{
    websiteDraft: Record<string, unknown> | null;
    websitePublished: Record<string, unknown> | null;
  }> {
    const publishedDoc = await getDocTracked(COLLECTIONS.websiteConfig, 'published');
    const nowIso = new Date().toISOString();
    if (publishedDoc.exists) {
      const published = publishedDoc.data() as Record<string, unknown>;
      await Promise.all([
        withFirestoreContext('set', `${COLLECTIONS.websiteConfig}/draft`, () =>
          db.collection(COLLECTIONS.websiteConfig).doc('draft').set(stripUndefinedDeep(published))
        ),
        withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
          db.collection(COLLECTIONS.serverMeta).doc('stateMeta').set({ updatedAt: nowIso })
        ),
      ]);
      return { websiteDraft: published, websitePublished: published };
    }
    await withFirestoreContext('delete', `${COLLECTIONS.websiteConfig}/draft`, () =>
      db.collection(COLLECTIONS.websiteConfig).doc('draft').delete()
    );
    return { websiteDraft: null, websitePublished: null };
  }

  async function readSingletonDoc(
    collectionName: string,
    docId: string
  ): Promise<Record<string, unknown> | null> {
    const snap = await getDocTracked(collectionName, docId);
    return snap.exists ? (snap.data() as Record<string, unknown>) : null;
  }

  async function saveSingletonWithReadBack(
    collectionName: string,
    docId: string,
    payload: Record<string, unknown>,
    merge = true
  ): Promise<Record<string, unknown>> {
    const ref = db.collection(collectionName).doc(docId);
    const clean = stripUndefinedDeep(payload);
    const nowIso = new Date().toISOString();
    await Promise.all([
      withFirestoreContext('set', `${collectionName}/${docId}`, () =>
        merge ? ref.set(clean, { merge: true }) : ref.set(clean)
      ),
      withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
        db.collection(COLLECTIONS.serverMeta).doc('stateMeta').set({ updatedAt: nowIso }, { merge: true })
      ),
    ]);
    const verified = await getDocTracked(collectionName, docId);
    if (!verified.exists) {
      throw new Error(`Firestore read-back failed for ${collectionName}/${docId}.`);
    }
    return verified.data() as Record<string, unknown>;
  }

  async function upsertCollectionItem(
    key: CollectionKey,
    item: Record<string, unknown>,
    idField: 'id' | 'uid' = 'id',
    replace = false
  ): Promise<Record<string, unknown> | null> {
    const targetId = String(item[idField] || '').trim();
    if (!targetId) return null;
    const docId = safeDocId(targetId);
    const colName = COLLECTIONS[key];
    const ref = db.collection(colName).doc(docId);
    const clean = stripUndefinedDeep(item);
    await Promise.all([
      withFirestoreContext('set', `${colName}/${docId}`, () =>
        replace ? ref.set(clean) : ref.set(clean, { merge: true })
      ),
      withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
        db
          .collection(COLLECTIONS.serverMeta)
          .doc('stateMeta')
          .set({ updatedAt: new Date().toISOString() }, { merge: true })
      ),
    ]);
    const verified = await getDocTracked(colName, docId);
    if (!verified.exists) {
      throw new Error(`Firestore read-back failed for ${colName}/${docId}.`);
    }
    return verified.data() as Record<string, unknown>;
  }

  async function deleteCollectionItem(
    key: 'categories' | 'products' | 'paymentMethods' | 'staff' | 'wikiArticles' | 'rules',
    id: string
  ): Promise<void> {
    const targetId = String(id || '').trim();
    if (!targetId) return;
    const docId = safeDocId(targetId);
    const colName = COLLECTIONS[key];
    await Promise.all([
      withFirestoreContext('delete', `${colName}/${docId}`, () =>
        db.collection(colName).doc(docId).delete()
      ),
      withFirestoreContext('set', `${COLLECTIONS.serverMeta}/stateMeta`, () =>
        db
          .collection(COLLECTIONS.serverMeta)
          .doc('stateMeta')
          .set({ updatedAt: new Date().toISOString() }, { merge: true })
      ),
    ]);
  }

  function extractRecentPublicPurchasesFromOrders(
    orders: Array<Record<string, unknown>>,
    limit = 8
  ): RecentPurchasePublicItem[] {
    return (orders as unknown as OrderItem[])
      .filter(
        (o) =>
          (o.status === 'Approved' || o.status === 'Delivered') && o.refundStatus !== 'Approved'
      )
      .sort(
        (a, b) =>
          parseTimestampToIsoDate(b.createdAt).getTime() -
          parseTimestampToIsoDate(a.createdAt).getTime()
      )
      .slice(0, limit)
      .map((o) => ({
        id: o.id,
        maskedPlayer: maskPlayerName(o.minecraftUsername || 'Player'),
        productName: o.productName,
        productImage: o.productImage,
        amountInr: o.amountInr,
        createdAt: parseTimestampToIsoDate(o.createdAt).toISOString(),
      }));
  }

  async function getRecentPublicPurchases(limit = 8): Promise<RecentPurchasePublicItem[]> {
    const ordersSnap = await listColTracked(COLLECTIONS.orders, 200);
    return extractRecentPublicPurchasesFromOrders(
      mapDocs<Record<string, unknown>>(ordersSnap),
      limit
    );
  }

  async function getPublicPayload() {
    const [
      siteConfigDoc,
      websitePublishedDoc,
      categoriesSnap,
      productsSnap,
      paymentMethodsSnap,
      staffSnap,
      wikiSnap,
      rulesSnap,
      announcementsSnap,
      eventsSnap,
      storeSettingsDoc,
      ordersSnap,
      stateMetaDoc,
    ] = await Promise.all([
      getDocTracked(COLLECTIONS.siteConfig, 'main'),
      getDocTracked(COLLECTIONS.websiteConfig, 'published'),
      listColTracked(COLLECTIONS.categories, 200),
      listColTracked(COLLECTIONS.products, 500),
      listColTracked(COLLECTIONS.paymentMethods, 100),
      listColTracked(COLLECTIONS.staff, 200),
      listColTracked(COLLECTIONS.wikiArticles, 300),
      listColTracked(COLLECTIONS.rules, 300),
      listColTracked(COLLECTIONS.announcements, 200),
      listColTracked(COLLECTIONS.serverEvents, 200),
      getDocTracked(COLLECTIONS.storeSettings, 'main'),
      listColTracked(COLLECTIONS.orders, 200),
      getDocTracked(COLLECTIONS.serverMeta, 'stateMeta'),
    ]);

    const rawPaymentMethods = paymentMethodsSnap.empty
      ? null
      : mapDocs<Record<string, unknown>>(paymentMethodsSnap).filter((pm) => {
          const id = String(pm.id || '').toLowerCase();
          const name = String(pm.name || '').toLowerCase();
          return (
            !id.includes('upi') &&
            !id.includes('fampay') &&
            !name.includes('upi') &&
            !name.includes('fampay')
          );
        });

    const announcements = sortByIsoDesc(
      mapDocs<AnnouncementItem>(announcementsSnap),
      (a) => a.updatedAt || a.createdAt
    ).filter((a) => a.published);
    const serverEvents = sortByIsoDesc(
      mapDocs<ServerEventItem>(eventsSnap),
      (e) => e.startsAt
    ).filter((e) => e.active);
    const stateMeta = stateMetaDoc.exists
      ? (stateMetaDoc.data() as { updatedAt?: string })
      : undefined;

    return {
      siteConfig: siteConfigDoc.exists ? siteConfigDoc.data() : null,
      websitePublished: websitePublishedDoc.exists ? websitePublishedDoc.data() : null,
      categories: categoriesSnap.empty ? null : mapDocs<Record<string, unknown>>(categoriesSnap),
      products: productsSnap.empty ? null : mapDocs<Record<string, unknown>>(productsSnap),
      paymentMethods: rawPaymentMethods,
      staff: staffSnap.empty ? null : mapDocs<Record<string, unknown>>(staffSnap),
      wikiArticles: wikiSnap.empty ? null : mapDocs<Record<string, unknown>>(wikiSnap),
      rules: rulesSnap.empty ? null : mapDocs<Record<string, unknown>>(rulesSnap),
      announcements: announcementsSnap.empty ? null : announcements,
      serverEvents: eventsSnap.empty ? null : serverEvents,
      storeSettings: storeSettingsDoc.exists ? storeSettingsDoc.data() : null,
      recentPurchases: extractRecentPublicPurchasesFromOrders(
        mapDocs<Record<string, unknown>>(ordersSnap),
        8
      ),
      updatedAt: stateMeta?.updatedAt || new Date().toISOString(),
    };
  }

  async function exportBackupPayload() {
    const state = await readState();
    return {
      format: 'volexmc-backup-v1',
      exportedAt: new Date().toISOString(),
      data: state,
    };
  }

  async function importBackupPayload(raw: unknown): Promise<PersistedStoreState> {
    if (!raw || typeof raw !== 'object') {
      throw new Error('Invalid backup payload.');
    }
    const candidate =
      'format' in raw && 'data' in raw
        ? (raw as { data: Partial<PersistedStoreState> }).data
        : (raw as Partial<PersistedStoreState>);
    if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.orders)) {
      throw new Error('Backup file is missing required store structure.');
    }
    const current = await readState();
    const merged: PersistedStoreState = {
      ...current,
      ...candidate,
      orders: Array.isArray(candidate.orders) ? candidate.orders : current.orders,
      users: Array.isArray(candidate.users) ? candidate.users : current.users,
      supportTickets: Array.isArray(candidate.supportTickets)
        ? candidate.supportTickets
        : current.supportTickets,
      activityLogs: Array.isArray(candidate.activityLogs)
        ? candidate.activityLogs
        : current.activityLogs,
      updatedAt: new Date().toISOString(),
    };
    return writeState(merged, current);
  }

  async function getPlayerLinkStatus(userId: string, nowMs = Date.now()) {
    const [linksSnap, codesSnap] = await Promise.all([
      withFirestoreContext('list', `${COLLECTIONS.linkedAccounts}?user_id=${userId}`, () =>
        db.collection(COLLECTIONS.linkedAccounts).where('user_id', '==', userId).limit(5).get()
      ),
      withFirestoreContext('list', `${COLLECTIONS.authCodes}?user_id=${userId}`, () =>
        db.collection(COLLECTIONS.authCodes).where('user_id', '==', userId).limit(25).get()
      ),
    ]);

    const accounts = linksSnap.docs.map((d) => d.data() as LinkedAccountRecord);
    const account = accounts.sort(
      (a, b) =>
        (parseFirestoreTimestampMs(b.linkedAt ?? b.linked_at) || 0) -
        (parseFirestoreTimestampMs(a.linkedAt ?? a.linked_at) || 0)
    )[0] || null;

    const codes = codesSnap.docs
      .map((d) => d.data() as AuthCodeRecord)
      .filter((entry) => {
        if (entry.used || entry.status === 'used' || entry.status === 'superseded' || entry.status === 'expired') {
          return false;
        }
        const { expiresMs } = resolveAuthCodeExpiryMs(entry);
        if (!Number.isFinite(expiresMs)) return true;
        return expiresMs + AUTH_CODE_CLOCK_SKEW_MS > nowMs;
      })
      .sort((a, b) => {
        const aMs = parseFirestoreTimestampMs(a.createdAt ?? a.created_at) || 0;
        const bMs = parseFirestoreTimestampMs(b.createdAt ?? b.created_at) || 0;
        return bMs - aMs;
      });

    const active = codes[0] || null;
    const normalizedActive = active
      ? (() => {
          const { expiresMs, createdMs } = resolveAuthCodeExpiryMs(active);
          const expiresIso = Number.isFinite(expiresMs)
            ? new Date(expiresMs).toISOString()
            : active.expires_at;
          const createdIso = Number.isFinite(createdMs)
            ? new Date(createdMs).toISOString()
            : active.created_at;
          return {
            code: normalizeAuthCode(active.code),
            expires_at: expiresIso,
            expiresAt: expiresIso,
            created_at: createdIso,
            status: 'pending' as const,
            command: `/auth ${normalizeAuthCode(active.code)}`,
          };
        })()
      : null;

    return {
      linked: Boolean(account),
      account: account
        ? {
            id: account.id,
            minecraft_uuid: account.minecraft_uuid,
            minecraft_username: account.minecraft_username,
            user_id: account.user_id,
            linked_at:
              typeof account.linked_at === 'string' && account.linked_at
                ? account.linked_at
                : new Date(parseFirestoreTimestampMs(account.linkedAt) || nowMs).toISOString(),
          }
        : null,
      activeCode: normalizedActive,
    };
  }

  async function issueAuthCodeDirect(params: {
    userId: string;
    minecraftUsername?: string;
    nowMs?: number;
  }): Promise<{
    code: string;
    expires_at: string;
    expiresAt: string;
    created_at: string;
    status: 'pending';
    used: false;
    ttlSeconds: number;
    command: string;
  }> {
    const nowMs = params.nowMs ?? Date.now();
    const cleanIgnInput = (params.minecraftUsername || '').trim().slice(0, 16);

    const [userSnap, prevCodesSnap] = await Promise.all([
      withFirestoreContext('get', `${COLLECTIONS.users}/${params.userId}`, () =>
        db.collection(COLLECTIONS.users).doc(params.userId).get()
      ),
      withFirestoreContext('list', `${COLLECTIONS.authCodes}?user_id=${params.userId}`, () =>
        db.collection(COLLECTIONS.authCodes).where('user_id', '==', params.userId).limit(25).get()
      ),
    ]);

    const existingIgn =
      cleanIgnInput ||
      (userSnap.exists && typeof userSnap.data()?.minecraftUsername === 'string'
        ? String(userSnap.data()!.minecraftUsername).trim().slice(0, 16)
        : '');

    const col = db.collection(COLLECTIONS.authCodes);
    const activeExisting = new Set(
      prevCodesSnap.docs.map((d) => normalizeAuthCode(d.data()?.code || d.id))
    );

    let chosenCode = '';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = generateLinkCode(activeExisting);
      const existsSnap = await withFirestoreContext('get', `${COLLECTIONS.authCodes}/${candidate}`, () =>
        col.doc(candidate).get()
      );
      if (!existsSnap.exists) {
        chosenCode = candidate;
        break;
      }
      activeExisting.add(candidate);
    }
    if (!chosenCode) {
      chosenCode = generateLinkCode(activeExisting);
    }

    const createdIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + AUTH_CODE_TTL_MS;
    const expiresIso = new Date(expiresMs).toISOString();

    const batch = db.batch();
    for (const docSnap of prevCodesSnap.docs) {
      const data = docSnap.data() as Partial<AuthCodeRecord>;
      if (!data.used && data.status !== 'used' && data.status !== 'superseded') {
        batch.update(docSnap.ref, {
          used: true,
          status: 'superseded',
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    const docRef = col.doc(chosenCode);
    batch.set(docRef, {
      code: chosenCode,
      user_id: params.userId,
      minecraft_username: existingIgn,
      used: false,
      status: 'pending',
      created_at: createdIso,
      expires_at: expiresIso,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresMs),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await withFirestoreContext('batch.commit', `${COLLECTIONS.authCodes}/${chosenCode}`, () =>
      batch.commit()
    );

    // Verify document read-back from Firestore so we never lie about persistence
    const verifySnap = await withFirestoreContext('get', `${COLLECTIONS.authCodes}/${chosenCode}`, () =>
      docRef.get()
    );
    if (!verifySnap.exists) {
      throw new Error(`Pairing code ${chosenCode} failed read-back verification in Firestore.`);
    }

    return {
      code: chosenCode,
      expires_at: expiresIso,
      expiresAt: expiresIso,
      created_at: createdIso,
      status: 'pending',
      used: false,
      ttlSeconds: Math.round(AUTH_CODE_TTL_MS / 1000),
      command: `/auth ${chosenCode}`,
    };
  }

  async function verifyAuthCodeDirect(params: {
    code: unknown;
    uuid: unknown;
    player: unknown;
    nowMs?: number;
    clockSkewMs?: number;
  }): Promise<{
    ok: boolean;
    status: number;
    reason?: AuthCodeErrorReason;
    error?: string;
    linkedAccount?: LinkedAccountRecord;
    debug: Record<string, unknown>;
  }> {
    const serverNowMs = params.nowMs ?? Date.now();
    const skewMs = params.clockSkewMs ?? AUTH_CODE_CLOCK_SKEW_MS;
    const rawCode = typeof params.code === 'string' ? params.code : String(params.code ?? '');
    const normalizedCode = normalizeAuthCode(rawCode);
    const rawPlayer = String(params.player ?? '').trim();

    if (!isValidMinecraftUuid(params.uuid)) {
      return {
        ok: false,
        status: 400,
        reason: 'INVALID_UUID',
        error: 'A valid Minecraft UUID is required.',
        debug: {
          normalizedCode,
          player: rawPlayer,
          uuidValid: false,
          serverNowIso: new Date(serverNowMs).toISOString(),
        },
      };
    }

    const playerCheck = validateMinecraftUsername(rawPlayer);
    if (!playerCheck.valid) {
      return {
        ok: false,
        status: 400,
        reason: 'INVALID_PLAYER',
        error: playerCheck.error || 'A valid Minecraft username is required.',
        debug: {
          normalizedCode,
          player: rawPlayer,
          playerValid: false,
          serverNowIso: new Date(serverNowMs).toISOString(),
        },
      };
    }

    if (!/^[A-Z0-9]{6}$/.test(normalizedCode)) {
      return {
        ok: false,
        status: 400,
        reason: 'INVALID_CODE_FORMAT',
        error: 'Auth code must be a 6-character alphanumeric code.',
        debug: {
          rawCodeLength: rawCode.length,
          normalizedCode,
          player: playerCheck.cleaned,
          serverNowIso: new Date(serverNowMs).toISOString(),
        },
      };
    }

    const normalizedUuid = normalizeMinecraftUuid(String(params.uuid));
    const authCol = db.collection(COLLECTIONS.authCodes);
    const linkCol = db.collection(COLLECTIONS.linkedAccounts);
    const directRef = authCol.doc(normalizedCode);

    // Fallback lookup outside transaction in case a legacy doc used a non-normalized doc ID
    const directExists = await withFirestoreContext('get', `${COLLECTIONS.authCodes}/${normalizedCode}`, () =>
      directRef.get()
    );
    let targetRef = directRef;
    let foundViaFallback = false;

    if (!directExists.exists) {
      const querySnap = await withFirestoreContext(
        'list',
        `${COLLECTIONS.authCodes}?code=${normalizedCode}`,
        () => authCol.where('code', '==', normalizedCode).limit(1).get()
      );
      if (!querySnap.empty) {
        targetRef = querySnap.docs[0].ref;
        foundViaFallback = true;
      } else {
        return {
          ok: false,
          status: 404,
          reason: 'NOT_FOUND',
          error: 'Pairing code not found. Double-check the code or generate a new one from your dashboard.',
          debug: {
            normalizedCode,
            docPath: `${COLLECTIONS.authCodes}/${normalizedCode}`,
            foundViaFallback: false,
            player: playerCheck.cleaned,
            uuid: normalizedUuid,
            serverNowIso: new Date(serverNowMs).toISOString(),
          },
        };
      }
    }

    return withFirestoreContext('transaction', `${COLLECTIONS.authCodes}/${targetRef.id}`, () =>
      db.runTransaction(async (tx) => {
        const codeSnap = await tx.get(targetRef);
        if (!codeSnap.exists) {
          return {
            ok: false,
            status: 404,
            reason: 'NOT_FOUND' as AuthCodeErrorReason,
            error: 'Pairing code not found. Double-check the code or generate a new one from your dashboard.',
            debug: {
              normalizedCode,
              docPath: `${COLLECTIONS.authCodes}/${targetRef.id}`,
              foundViaFallback,
              player: playerCheck.cleaned,
              serverNowIso: new Date(serverNowMs).toISOString(),
            },
          };
        }

        const data = codeSnap.data() as AuthCodeRecord;
        const { createdMs, expiresMs, usedFallbackExpiry } = resolveAuthCodeExpiryMs(data);
        const nowIso = new Date(serverNowMs).toISOString();
        const debugBase = {
          normalizedCode,
          docPath: `${COLLECTIONS.authCodes}/${targetRef.id}`,
          foundViaFallback,
          userId: data.user_id,
          storedStatus: data.status ?? null,
          storedUsed: Boolean(data.used),
          createdAtIso: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : null,
          expiresAtIso: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null,
          usedFallbackExpiry,
          serverNowIso: nowIso,
          remainingMs: Number.isFinite(expiresMs) ? expiresMs - serverNowMs : null,
          skewToleranceMs: skewMs,
        };

        if (data.used || data.status === 'used' || data.status === 'superseded') {
          return {
            ok: false,
            status: 409,
            reason: 'ALREADY_USED' as AuthCodeErrorReason,
            error:
              data.status === 'superseded'
                ? 'This pairing code was replaced by a newer code. Use your latest code.'
                : 'This pairing code has already been used.',
            debug: debugBase,
          };
        }

        if (
          data.status === 'expired' ||
          (Number.isFinite(expiresMs) && serverNowMs > expiresMs + skewMs)
        ) {
          tx.update(targetRef, {
            status: 'expired',
            updatedAt: FieldValue.serverTimestamp(),
          });
          return {
            ok: false,
            status: 410,
            reason: 'EXPIRED' as AuthCodeErrorReason,
            error:
              'This pairing code has expired (codes last 15 minutes). Generate a new code from your dashboard.',
            debug: debugBase,
          };
        }

        // Enforce 1-to-1 link per user_id and minecraft_uuid
        const [existingByUserSnap, existingByUuidSnap] = await Promise.all([
          tx.get(linkCol.where('user_id', '==', data.user_id).limit(10)),
          tx.get(linkCol.where('minecraft_uuid', '==', normalizedUuid).limit(10)),
        ]);

        const existingUserLink = existingByUserSnap.docs[0];
        const linkId = existingUserLink?.id || `lnk_${serverNowMs}_${crypto.randomBytes(3).toString('hex')}`;

        for (const docSnap of [...existingByUserSnap.docs, ...existingByUuidSnap.docs]) {
          if (docSnap.id !== linkId) {
            tx.delete(docSnap.ref);
          }
        }

        const linkedAccount: LinkedAccountRecord = {
          id: linkId,
          minecraft_uuid: normalizedUuid,
          minecraft_username: playerCheck.cleaned,
          user_id: data.user_id,
          linked_at: nowIso,
        };

        tx.update(targetRef, {
          used: true,
          status: 'used',
          used_at: nowIso,
          usedAt: FieldValue.serverTimestamp(),
          minecraft_username: playerCheck.cleaned,
          linked_uuid: normalizedUuid,
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.set(linkCol.doc(linkId), {
          ...linkedAccount,
          linkedAt: FieldValue.serverTimestamp(),
        });

        tx.set(
          db.collection(COLLECTIONS.users).doc(data.user_id),
          {
            minecraftUsername: playerCheck.cleaned,
            updatedAt: nowIso,
          },
          { merge: true }
        );

        return {
          ok: true,
          status: 200,
          linkedAccount,
          debug: debugBase,
        };
      })
    );
  }

  async function unlinkPlayerAccountDirect(userId: string): Promise<number> {
    const snap = await withFirestoreContext(
      'list',
      `${COLLECTIONS.linkedAccounts}?user_id=${userId}`,
      () => db.collection(COLLECTIONS.linkedAccounts).where('user_id', '==', userId).limit(20).get()
    );
    if (snap.empty) return 0;
    const batch = db.batch();
    for (const d of snap.docs) {
      batch.delete(d.ref);
    }
    await withFirestoreContext('batch.commit', `${COLLECTIONS.linkedAccounts}?user_id=${userId}`, () =>
      batch.commit()
    );
    return snap.size;
  }

  return {
    readState,
    writeState,
    appendActivityLog,
    pushNotification,
    saveWebsiteDraft,
    publishWebsiteDraft,
    restoreWebsiteVersion,
    discardWebsiteDraft,
    upsertCollectionItem,
    deleteCollectionItem,
    readSingletonDoc,
    saveSingletonWithReadBack,
    getPlayerLinkStatus,
    issueAuthCodeDirect,
    verifyAuthCodeDirect,
    unlinkPlayerAccountDirect,
    getRecentPublicPurchases,
    getPublicPayload,
    exportBackupPayload,
    importBackupPayload,
  };
}
