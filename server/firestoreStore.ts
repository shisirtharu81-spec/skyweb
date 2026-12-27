import crypto from 'node:crypto';
import type { Firestore, WriteBatch } from 'firebase-admin/firestore';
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
  AuthCodeRecord,
  LinkedAccountRecord,
  StoreBridgeMeta,
  StoreBridgeOrderRecord,
} from './storeBridge.ts';
import { DEFAULT_STOREBRIDGE_META } from './storeBridge.ts';
import type { ActivityLogEntry, PersistedStoreState, PluginHeartbeatMeta } from './storeState.ts';
import { maskPlayerName, parseTimestampToIsoDate } from '../src/utils/storeLogic.ts';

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

async function commitOpsInBatches(
  db: Firestore,
  ops: Array<(batch: WriteBatch) => void>
): Promise<void> {
  if (ops.length === 0) return;
  for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
    const batch = db.batch();
    const chunk = ops.slice(i, i + MAX_BATCH_OPS);
    for (const fn of chunk) fn(batch);
    await batch.commit();
  }
}

function diffCollectionOps(params: {
  db: Firestore;
  collectionName: string;
  idGetter: (item: Record<string, unknown>) => string;
  prevList: Array<Record<string, unknown>>;
  nextList: Array<Record<string, unknown>>;
}): Array<(batch: WriteBatch) => void> {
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

  const ops: Array<(batch: WriteBatch) => void> = [];
  const col = db.collection(collectionName);

  for (const [id, item] of nextMap.entries()) {
    const serialized = stableJson(item);
    if (prevMap.get(id) !== serialized) {
      const clean = stripUndefinedDeep(item);
      ops.push((batch) => batch.set(col.doc(safeDocId(id)), clean));
    }
  }

  for (const prevId of prevMap.keys()) {
    if (!nextMap.has(prevId)) {
      ops.push((batch) => batch.delete(col.doc(safeDocId(prevId))));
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
      db.collection(COLLECTIONS.siteConfig).doc('main').get(),
      db.collection(COLLECTIONS.storeSettings).doc('main').get(),
      db.collection(COLLECTIONS.websiteConfig).doc('published').get(),
      db.collection(COLLECTIONS.websiteConfig).doc('draft').get(),
      db.collection(COLLECTIONS.serverMeta).doc('pluginHeartbeat').get(),
      db.collection(COLLECTIONS.serverMeta).doc('storebridgeMeta').get(),
      db.collection(COLLECTIONS.serverMeta).doc('stateMeta').get(),
      db.collection(COLLECTIONS.websiteVersions).limit(30).get(),
      db.collection(COLLECTIONS.categories).limit(200).get(),
      db.collection(COLLECTIONS.products).limit(500).get(),
      db.collection(COLLECTIONS.paymentMethods).limit(100).get(),
      db.collection(COLLECTIONS.staff).limit(200).get(),
      db.collection(COLLECTIONS.wikiArticles).limit(300).get(),
      db.collection(COLLECTIONS.rules).limit(300).get(),
      db.collection(COLLECTIONS.coupons).limit(300).get(),
      db.collection(COLLECTIONS.announcements).limit(200).get(),
      db.collection(COLLECTIONS.serverEvents).limit(200).get(),
      db.collection(COLLECTIONS.orders).limit(1000).get(),
      db.collection(COLLECTIONS.users).limit(2000).get(),
      db.collection(COLLECTIONS.supportTickets).limit(1000).get(),
      db.collection(COLLECTIONS.refundRequests).limit(500).get(),
      db.collection(COLLECTIONS.deliveryJobs).limit(500).get(),
      db.collection(COLLECTIONS.deliveryLogs).limit(500).get(),
      db.collection(COLLECTIONS.notifications).limit(400).get(),
      db.collection(COLLECTIONS.wishlists).limit(2000).get(),
      db.collection(COLLECTIONS.playerStats).limit(1000).get(),
      db.collection(COLLECTIONS.linkedAccounts).limit(2000).get(),
      db.collection(COLLECTIONS.authCodes).limit(500).get(),
      db.collection(COLLECTIONS.storebridgeOrders).limit(1000).get(),
      db.collection(COLLECTIONS.activityLogs).limit(250).get(),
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
    const ops: Array<(batch: WriteBatch) => void> = [];

    const writeSingleton = (collectionName: string, docId: string, prevVal: unknown, nextVal: unknown) => {
      if (stableJson(prevVal) === stableJson(nextVal)) return;
      const ref = db.collection(collectionName).doc(docId);
      if (nextVal === undefined || nextVal === null) {
        if (prevVal !== undefined && prevVal !== null) {
          ops.push((batch) => batch.delete(ref));
        }
      } else {
        ops.push((batch) => batch.set(ref, stripUndefinedDeep(nextVal as Record<string, unknown>)));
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
        ops.push((batch) =>
          batch.set(wlCol.doc(safeDocId(uid)), {
            userId: uid,
            productIds: Array.isArray(productIds) ? productIds.map((p) => String(p)) : [],
            updatedAt: nowIso,
          })
        );
      }
    }
    for (const prevUid of Object.keys(prevWishlists)) {
      if (!(prevUid in nextWishlists)) {
        ops.push((batch) => batch.delete(wlCol.doc(safeDocId(prevUid))));
      }
    }

    // Player stats keyed by lowercase IGN
    const prevStats = base.playerStats || {};
    const nextStats = next.playerStats || {};
    const statsCol = db.collection(COLLECTIONS.playerStats);
    for (const [ignKey, statsObj] of Object.entries(nextStats)) {
      if (stableJson(prevStats[ignKey]) !== stableJson(statsObj)) {
        ops.push((batch) =>
          batch.set(statsCol.doc(safeDocId(ignKey)), stripUndefinedDeep(statsObj))
        );
      }
    }
    for (const prevKey of Object.keys(prevStats)) {
      if (!(prevKey in nextStats)) {
        ops.push((batch) => batch.delete(statsCol.doc(safeDocId(prevKey))));
      }
    }

    const updated: PersistedStoreState = {
      ...next,
      updatedAt: nowIso,
    };

    if (ops.length > 0) {
      ops.push((batch) =>
        batch.set(db.collection(COLLECTIONS.serverMeta).doc('stateMeta'), {
          updatedAt: nowIso,
        })
      );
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
    await db
      .collection(COLLECTIONS.activityLogs)
      .doc(safeDocId(logItem.id))
      .set(stripUndefinedDeep(logItem));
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
    await db
      .collection(COLLECTIONS.notifications)
      .doc(safeDocId(item.id))
      .set(stripUndefinedDeep(item));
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
      db.collection(COLLECTIONS.websiteConfig).doc('published').get(),
      db.collection(COLLECTIONS.websiteVersions).limit(30).get(),
      db.collection(COLLECTIONS.websiteConfig).doc('draft').set(payload),
    ]);
    await db
      .collection(COLLECTIONS.serverMeta)
      .doc('stateMeta')
      .set({ updatedAt: payload.updatedAt }, { merge: true });
    return {
      websiteDraft: payload,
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
      db.collection(COLLECTIONS.websiteConfig).doc('published').get(),
      db.collection(COLLECTIONS.websiteConfig).doc('draft').get(),
      db.collection(COLLECTIONS.siteConfig).doc('main').get(),
      db.collection(COLLECTIONS.websiteVersions).limit(30).get(),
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
    const ops: Array<(batch: WriteBatch) => void> = [];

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
      ops.push((batch) =>
        batch.set(
          db.collection(COLLECTIONS.websiteVersions).doc(safeDocId(snapshot.id)),
          stripUndefinedDeep(snapshot)
        )
      );
      nextVersions = [snapshot, ...nextVersions];
      for (const stale of nextVersions.slice(15)) {
        ops.push((batch) =>
          batch.delete(db.collection(COLLECTIONS.websiteVersions).doc(safeDocId(stale.id)))
        );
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

    ops.push((batch) =>
      batch.set(db.collection(COLLECTIONS.websiteConfig).doc('published'), publishedPayload)
    );
    ops.push((batch) =>
      batch.set(db.collection(COLLECTIONS.websiteConfig).doc('draft'), publishedPayload)
    );
    ops.push((batch) =>
      batch.set(db.collection(COLLECTIONS.siteConfig).doc('main'), mergedSiteConfig)
    );
    ops.push((batch) =>
      batch.set(db.collection(COLLECTIONS.serverMeta).doc('stateMeta'), { updatedAt: nowIso })
    );

    await commitOpsInBatches(db, ops);

    return {
      websitePublished: publishedPayload,
      websiteDraft: publishedPayload,
      siteConfig: mergedSiteConfig,
      websiteVersions: nextVersions,
    };
  }

  async function restoreWebsiteVersion(versionId: string): Promise<{
    websiteDraft: Record<string, unknown>;
    websiteVersions: WebsiteVersionSnapshot[];
  } | null> {
    const versionDoc = await db
      .collection(COLLECTIONS.websiteVersions)
      .doc(safeDocId(versionId))
      .get();
    if (!versionDoc.exists) return null;
    const match = versionDoc.data() as WebsiteVersionSnapshot;
    const nowIso = new Date().toISOString();
    const draftPayload = stripUndefinedDeep({
      ...(match.config as unknown as Record<string, unknown>),
      updatedAt: nowIso,
    });
    const [versionsSnap] = await Promise.all([
      db.collection(COLLECTIONS.websiteVersions).limit(30).get(),
      db.collection(COLLECTIONS.websiteConfig).doc('draft').set(draftPayload),
      db.collection(COLLECTIONS.serverMeta).doc('stateMeta').set({ updatedAt: nowIso }),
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
    const publishedDoc = await db.collection(COLLECTIONS.websiteConfig).doc('published').get();
    const nowIso = new Date().toISOString();
    if (publishedDoc.exists) {
      const published = publishedDoc.data() as Record<string, unknown>;
      await Promise.all([
        db.collection(COLLECTIONS.websiteConfig).doc('draft').set(stripUndefinedDeep(published)),
        db.collection(COLLECTIONS.serverMeta).doc('stateMeta').set({ updatedAt: nowIso }),
      ]);
      return { websiteDraft: published, websitePublished: published };
    }
    await db.collection(COLLECTIONS.websiteConfig).doc('draft').delete();
    return { websiteDraft: null, websitePublished: null };
  }

  async function upsertCollectionItem(
    key: CollectionKey,
    item: Record<string, unknown>,
    idField: 'id' | 'uid' = 'id',
    replace = false
  ): Promise<void> {
    const targetId = String(item[idField] || '').trim();
    if (!targetId) return;
    const ref = db.collection(COLLECTIONS[key]).doc(safeDocId(targetId));
    const clean = stripUndefinedDeep(item);
    await Promise.all([
      replace ? ref.set(clean) : ref.set(clean, { merge: true }),
      db
        .collection(COLLECTIONS.serverMeta)
        .doc('stateMeta')
        .set({ updatedAt: new Date().toISOString() }, { merge: true }),
    ]);
  }

  async function deleteCollectionItem(
    key: 'categories' | 'products' | 'paymentMethods' | 'staff' | 'wikiArticles' | 'rules',
    id: string
  ): Promise<void> {
    const targetId = String(id || '').trim();
    if (!targetId) return;
    await Promise.all([
      db.collection(COLLECTIONS[key]).doc(safeDocId(targetId)).delete(),
      db
        .collection(COLLECTIONS.serverMeta)
        .doc('stateMeta')
        .set({ updatedAt: new Date().toISOString() }, { merge: true }),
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
    const ordersSnap = await db.collection(COLLECTIONS.orders).limit(200).get();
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
      db.collection(COLLECTIONS.siteConfig).doc('main').get(),
      db.collection(COLLECTIONS.websiteConfig).doc('published').get(),
      db.collection(COLLECTIONS.categories).limit(200).get(),
      db.collection(COLLECTIONS.products).limit(500).get(),
      db.collection(COLLECTIONS.paymentMethods).limit(100).get(),
      db.collection(COLLECTIONS.staff).limit(200).get(),
      db.collection(COLLECTIONS.wikiArticles).limit(300).get(),
      db.collection(COLLECTIONS.rules).limit(300).get(),
      db.collection(COLLECTIONS.announcements).limit(200).get(),
      db.collection(COLLECTIONS.serverEvents).limit(200).get(),
      db.collection(COLLECTIONS.storeSettings).doc('main').get(),
      db.collection(COLLECTIONS.orders).limit(200).get(),
      db.collection(COLLECTIONS.serverMeta).doc('stateMeta').get(),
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
    getRecentPublicPurchases,
    getPublicPayload,
    exportBackupPayload,
    importBackupPayload,
  };
}
