import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyDeliveryAcknowledgement,
  claimQueuedDeliveries,
  createFirestoreSecretsManager,
  enqueueDeliveriesForOrder,
  getOptionalIntegrationEnvStatus,
  maskSecret,
  verifyTimingSafeKey,
} from './server/deliveryEngine.ts';
import {
  formatDatabaseError,
  getFirebaseAdminAuth,
  getFirebaseAdminConfig,
  getFirebaseAdminDb,
  isFirestoreNotFoundError,
  withFirestoreContext,
} from './server/firebaseAdmin.ts';
import { createFirestoreStorePersistence } from './server/firestoreStore.ts';
import {
  createFirebaseAuthMiddleware,
  createFirestoreUserRoleReader,
  extractBearerToken,
  isBootstrapAdminEmail,
  isNormalizedAdminRole,
  isTrustedSameOrigin,
  type AuthenticatedRequest,
} from './server/firebaseAuth.ts';
import {
  buildEsewaPaymentForm,
  decodeEsewaCallbackData,
  generateEsewaTransactionUuid,
  getEsewaEndpoints,
  isEsewaTerminalFailureStatus,
  normalizeEsewaMode,
  validateEsewaEnv,
  verifyEsewaCallbackSignature,
  verifyEsewaTransactionStatus,
} from './server/esewaService.ts';
import {
  approveStoreBridgeOrder,
  buildCommandsForOrderItems,
  DEFAULT_STOREBRIDGE_META,
  enqueueStoreBridgeOrder,
  getPendingStoreBridgeOrders,
  hasDuplicateTransactionId,
  isStoreBridgeOnline,
  markStoreBridgeOrderClaimed,
  markStoreBridgeOrderFailed,
  markStoreBridgeOrderPaid,
  MAX_COMMANDS_PER_PRODUCT,
  normalizeStoreBridgeCommandList,
  rejectStoreBridgeOrder,
} from './server/storeBridge.ts';
import type { PersistedStoreState } from './server/storeState.ts';
import { DEFAULT_RUNTIME_SETTINGS } from './src/data/seedData.ts';
import type {
  AnnouncementItem,
  CouponItem,
  OrderItem,
  ProductItem,
  RefundRequestItem,
  ServerEventItem,
  StoreRuntimeSettings,
} from './src/types/store.ts';
import {
  convertInrAmount,
  normalizeTransactionId,
  validateAndApplyCoupon,
  validateMinecraftUsername,
  validatePaymentProofDataUrl,
} from './src/utils/storeLogic.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IS_PROD = process.env.NODE_ENV === 'production';
const envPort = Number(process.env.PORT);
const nginxPort = Number(process.env.NGINX_PORT);
const PORT =
  IS_PROD && envPort > 0 && envPort !== nginxPort
    ? envPort
    : Number(process.env.DEFAULT_APP_PORT) || 3000;

interface ServerStatusPayload {
  ip: string;
  online: boolean;
  players: {
    online: number;
    max: number;
  };
  version: string;
  motd: string;
  latencyMs: number;
  checkedAt: string;
  source: 'mcsrvstat' | 'mcstatus' | 'unreachable';
  maintenanceMode?: boolean;
  maintenanceMessage?: string;
}

const statusCache = new Map<string, { expiresAt: number; payload: ServerStatusPayload }>();
const CACHE_TTL_MS = 30_000;

// Simple sliding-window IP rate limiter for plugin & player endpoints
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(bucketKey: string, maxPerMinute: number): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= maxPerMinute) return false;
  entry.count += 1;
  return true;
}

function sanitizeServerAddress(raw: unknown): string {
  if (typeof raw !== 'string') return 'play.volex.indevs.in';
  const trimmed = raw.trim().slice(0, 100);
  if (!/^[a-zA-Z0-9.\-:]+$/.test(trimmed)) {
    return 'play.volex.indevs.in';
  }
  return trimmed;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 4500): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VOLEXMC-Store-Status/1.0',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function queryMinecraftServer(ip: string): Promise<ServerStatusPayload> {
  const cached = statusCache.get(ip);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.payload;
  }

  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();

  const primary = await fetchJsonWithTimeout(`https://api.mcsrvstat.us/3/${encodeURIComponent(ip)}`);
  if (primary && typeof primary.online === 'boolean') {
    const playersObj = (primary.players as Record<string, unknown> | undefined) || {};
    const motdObj = (primary.motd as Record<string, unknown> | undefined) || {};
    const motdClean = Array.isArray(motdObj.clean) ? String(motdObj.clean.join(' ')).trim() : '';
    const payload: ServerStatusPayload = {
      ip,
      online: Boolean(primary.online),
      players: {
        online: typeof playersObj.online === 'number' ? playersObj.online : 0,
        max: typeof playersObj.max === 'number' ? playersObj.max : 0,
      },
      version: typeof primary.version === 'string' && primary.version ? primary.version : '1.21.6',
      motd: motdClean || 'VOLEXMC Network',
      latencyMs: Date.now() - startedAt,
      checkedAt,
      source: 'mcsrvstat',
    };
    statusCache.set(ip, { expiresAt: Date.now() + CACHE_TTL_MS, payload });
    return payload;
  }

  const fallback = await fetchJsonWithTimeout(`https://api.mcstatus.io/v2/status/java/${encodeURIComponent(ip)}`);
  if (fallback && typeof fallback.online === 'boolean') {
    const playersObj = (fallback.players as Record<string, unknown> | undefined) || {};
    const versionObj = (fallback.version as Record<string, unknown> | undefined) || {};
    const motdObj = (fallback.motd as Record<string, unknown> | undefined) || {};
    const payload: ServerStatusPayload = {
      ip,
      online: Boolean(fallback.online),
      players: {
        online: typeof playersObj.online === 'number' ? playersObj.online : 0,
        max: typeof playersObj.max === 'number' ? playersObj.max : 0,
      },
      version: typeof versionObj.name_clean === 'string' && versionObj.name_clean ? versionObj.name_clean : '1.21.6',
      motd: typeof motdObj.clean === 'string' ? motdObj.clean.trim() : 'VOLEXMC Network',
      latencyMs: Date.now() - startedAt,
      checkedAt,
      source: 'mcstatus',
    };
    statusCache.set(ip, { expiresAt: Date.now() + CACHE_TTL_MS, payload });
    return payload;
  }

  const unreachablePayload: ServerStatusPayload = {
    ip,
    online: false,
    players: { online: 0, max: 0 },
    version: '1.21.6',
    motd: 'Unable to reach status gateway',
    latencyMs: Date.now() - startedAt,
    checkedAt,
    source: 'unreachable',
  };
  statusCache.set(ip, { expiresAt: Date.now() + 10_000, payload: unreachablePayload });
  return unreachablePayload;
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof rawForwarded === 'string' && rawForwarded.trim()) {
    return rawForwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isHttpsRequest(req: express.Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') {
    return true;
  }
  return Boolean(req.secure || req.protocol === 'https');
}


async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Security headers across all responses (keeps iframe preview compatible)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (isHttpsRequest(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // CORS handling for StoreBridge / PaperMC plugin API (header-authenticated, no browser cookies)
  app.use('/api/plugin', (req, res, next) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.trim()) {
      const trustedSameOrigin = isTrustedSameOrigin(req);
      const allowedOrigins = (process.env.PLUGIN_CORS_ORIGINS || '')
        .split(',')
        .map((o) => o.trim().toLowerCase().replace(/\/+$/, ''))
        .filter(Boolean);
      const normalizedOrigin = origin.trim().toLowerCase().replace(/\/+$/, '');
      const isAiStudioPreviewOrigin =
        /^https:\/\/ais-(dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/.test(normalizedOrigin);
      if (trustedSameOrigin || isAiStudioPreviewOrigin || allowedOrigins.includes(normalizedOrigin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Pairing-Code, X-Volex-Plugin-Key, X-Auth-Code, X-Requested-With, Authorization'
    );
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '8mb' }));

  const firebaseConfig = getFirebaseAdminConfig();
  const firestoreDb = getFirebaseAdminDb();
  const firebaseAuth = getFirebaseAdminAuth();
  const storePersistence = createFirestoreStorePersistence(firestoreDb);
  const secretsManager = createFirestoreSecretsManager(firestoreDb);

  // Note: Firestore connectivity check runs non-blocking after app.listen()
  // so the server always binds to its port immediately even if Firestore is slow or unconfigured.

  const asyncRoute = (
    handler: (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => Promise<unknown> | unknown
  ): express.RequestHandler => {
    return (req, res, next) => {
      Promise.resolve(handler(req, res, next)).catch(next);
    };
  };

  const { requireFirebaseAuth, requireAdmin } = createFirebaseAuthMiddleware({
    verifyIdToken: (token) => firebaseAuth.verifyIdToken(token),
    getUserRole: createFirestoreUserRoleReader(firestoreDb),
  });

  const requirePluginAuth: express.RequestHandler = asyncRoute(async (req, res, next) => {
    if (!checkRateLimit(`plugin:${getClientIp(req)}`, 120)) {
      res.status(429).json({ error: 'Plugin polling rate limit exceeded.' });
      return;
    }
    const secrets = await secretsManager.readSecrets();
    if (!secrets.pluginApiKey) {
      res.status(503).json({
        error:
          'Minecraft plugin API key is not configured. Set MINECRAFT_PLUGIN_API_KEY in server environment variables.',
        code: 'PLUGIN_KEY_NOT_CONFIGURED',
      });
      return;
    }
    const headerKey =
      (req.headers['x-volex-plugin-key'] as string | undefined) || extractBearerToken(req);
    if (!verifyTimingSafeKey(headerKey, secrets.pluginApiKey)) {
      res.status(401).json({ error: 'Invalid Minecraft plugin API key.' });
      return;
    }
    next();
  });

  const requireStoreBridgeAuth: express.RequestHandler = asyncRoute(async (req, res, next) => {
    if (!checkRateLimit(`storebridge:${getClientIp(req)}`, 180)) {
      res.status(429).json({
        success: false,
        ok: false,
        reason: 'RATE_LIMITED',
        error: 'StoreBridge polling rate limit exceeded.',
      });
      return;
    }

    const secrets = await secretsManager.readSecrets();
    const pairingConfigured = Boolean(secrets.pairingCode);
    const pluginKeyConfigured = Boolean(secrets.pluginApiKey);

    const xPairing = req.get('X-Pairing-Code')?.trim();
    const xPluginKey = req.get('X-Volex-Plugin-Key')?.trim();
    const bearer = extractBearerToken(req)?.trim();
    const providedHeaderName = xPairing
      ? 'X-Pairing-Code'
      : xPluginKey
        ? 'X-Volex-Plugin-Key'
        : bearer
          ? 'Authorization'
          : 'none';
    const providedKey = xPairing || xPluginKey || bearer || '';

    if (!pairingConfigured && !pluginKeyConfigured) {
      console.warn('[StoreBridge Auth FAILED] No PAIRING_CODE or MINECRAFT_PLUGIN_API_KEY configured', {
        path: req.originalUrl,
        method: req.method,
        origin: req.headers.origin || null,
        providedHeaderName,
        databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
      });
      res.status(503).json({
        success: false,
        ok: false,
        reason: 'INVALID_API_KEY',
        code: 'PAIRING_CODE_NOT_CONFIGURED',
        error:
          'StoreBridge pairing code is not configured. Set PAIRING_CODE or MINECRAFT_PLUGIN_API_KEY in server environment variables (or generate one in Admin -> StoreBridge).',
      });
      return;
    }

    const matchesPairing = pairingConfigured && verifyTimingSafeKey(providedKey, secrets.pairingCode);
    const matchesPluginKey = pluginKeyConfigured && verifyTimingSafeKey(providedKey, secrets.pluginApiKey);

    if (!providedKey || (!matchesPairing && !matchesPluginKey)) {
      console.warn('[StoreBridge Auth FAILED] INVALID_API_KEY', {
        path: req.originalUrl,
        method: req.method,
        origin: req.headers.origin || null,
        providedHeaderName,
        providedLength: providedKey.length,
        pairingConfigured,
        pluginKeyConfigured,
        databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
      });
      res.status(401).json({
        success: false,
        ok: false,
        reason: 'INVALID_API_KEY',
        code: 'INVALID_API_KEY',
        error:
          'Invalid or missing API key header. Send matching PAIRING_CODE in X-Pairing-Code or MINECRAFT_PLUGIN_API_KEY in X-Volex-Plugin-Key.',
      });
      return;
    }

    void firestoreDb
      .collection('serverMeta')
      .doc('storebridgeMeta')
      .set(
        {
          lastPluginPingAt: new Date().toISOString(),
          lastPluginEndpoint: req.path,
        },
        { merge: true }
      )
      .catch((err) => {
        console.warn('[StoreBridge Meta] Failed to update lastPluginPingAt:', err instanceof Error ? err.message : err);
      });
    next();
  });

  const buildStoreBridgeStatus = async () => {
    const [state, secrets] = await Promise.all([
      storePersistence.readState(),
      secretsManager.readSecrets(),
    ]);
    const optionalEnv = getOptionalIntegrationEnvStatus();
    const meta = {
      ...DEFAULT_STOREBRIDGE_META,
      ...(state.storebridgeMeta || {}),
    };
    const sbOrders = state.storebridge_orders || [];
    const linked = state.linked_accounts || [];
    const pairingCodeConfigured = Boolean(secrets.pairingCode);
    const missingEnvVars = pairingCodeConfigured ? [] : ['PAIRING_CODE'];
    return {
      online: isStoreBridgeOnline(meta.lastPluginPingAt),
      lastPluginPingAt: meta.lastPluginPingAt,
      lastPluginEndpoint: meta.lastPluginEndpoint,
      pairingCode: secrets.pairingCode,
      maskedPairingCode: pairingCodeConfigured
        ? maskSecret(secrets.pairingCode, 6)
        : 'Not configured',
      pairingCodeConfigured,
      missingEnvVars,
      warnings: optionalEnv.warnings.filter((w) => w.includes('PLUGIN_CORS_ORIGINS')),
      autoQueueOnUnverifiedOrder: Boolean(meta.autoQueueOnUnverifiedOrder),
      pendingPaymentCount: sbOrders.filter((o) => o.status === 'PENDING_PAYMENT').length,
      awaitingVerificationCount: sbOrders.filter((o) => o.status === 'AWAITING_VERIFICATION').length,
      pendingCount: sbOrders.filter((o) => o.status === 'PENDING').length,
      claimedCount: sbOrders.filter((o) => o.status === 'CLAIMED').length,
      rejectedCount: sbOrders.filter((o) => o.status === 'REJECTED').length,
      failedCount: sbOrders.filter((o) => o.status === 'FAILED').length,
      linkedAccountsCount: linked.length,
      orders: sbOrders.slice(0, 150),
      linkedAccounts: linked.slice(0, 200),
    };
  };

  const getPublicAppBaseUrl = (req: express.Request): string => {
    const proto = isHttpsRequest(req) ? 'https' : 'http';
    const forwardedHost = req.headers['x-forwarded-host'];
    const host =
      typeof forwardedHost === 'string' && forwardedHost.trim()
        ? forwardedHost.split(',')[0].trim()
        : req.headers.host || 'localhost:3000';
    return (process.env.APP_URL || `${proto}://${host}`).replace(/\/+$/, '');
  };

  const buildEsewaAdminStatus = async () => {
    const envValidation = validateEsewaEnv();
    const cfg = await secretsManager.getEsewaConfig();
    const endpoints = getEsewaEndpoints(cfg.mode);
    const missingEnvVars: string[] = [];
    if (!cfg.merchantCode) missingEnvVars.push('ESEWA_MERCHANT_CODE');
    if (!cfg.secretKey) missingEnvVars.push('ESEWA_SECRET_KEY');
    const configured = Boolean(cfg.merchantCode && cfg.secretKey && envValidation.modeValid);
    const configError = !envValidation.modeValid
      ? envValidation.error
      : missingEnvVars.length > 0
        ? `Missing required eSewa configuration: ${missingEnvVars.join(', ')}.`
        : null;
    return {
      configured,
      mode: cfg.mode,
      modeValid: envValidation.modeValid,
      merchantCode: cfg.merchantCode,
      merchantCodeMasked: cfg.merchantCode ? maskSecret(cfg.merchantCode, 4) : 'Not configured',
      secretConfigured: Boolean(cfg.secretKey),
      missingEnvVars,
      warnings: envValidation.warnings,
      configError,
      formUrl: endpoints.formUrl,
      statusCheckUrl: endpoints.statusCheckUrl,
      successCallbackPath: '/api/payments/esewa/callback/success',
      failureCallbackPath: '/api/payments/esewa/callback/failure',
    };
  };

  const buildIntegrationStatus = async () => {
    const [state, secrets] = await Promise.all([
      storePersistence.readState(),
      secretsManager.readSecrets(),
    ]);
    const optionalEnv = getOptionalIntegrationEnvStatus();
    const hb = state.pluginHeartbeat || {
      lastHeartbeatAt: null,
      pluginVersion: null,
      tps: null,
      onlinePlayersReported: null,
    };
    const isConnected =
      Boolean(hb.lastHeartbeatAt) &&
      Date.now() - new Date(hb.lastHeartbeatAt!).getTime() < 5 * 60_000;
    const pluginKeyConfigured = Boolean(secrets.pluginApiKey);

    return {
      pluginConnected: isConnected,
      lastHeartbeatAt: hb.lastHeartbeatAt,
      pluginVersion: hb.pluginVersion,
      tps: hb.tps,
      onlinePlayersReported: hb.onlinePlayersReported,
      pluginKeyConfigured,
      maskedPluginKey: pluginKeyConfigured
        ? maskSecret(secrets.pluginApiKey, 6)
        : 'Not configured',
      missingEnvVars: pluginKeyConfigured ? [] : ['MINECRAFT_PLUGIN_API_KEY'],
      warnings: optionalEnv.warnings.filter((w) => w.includes('PLUGIN_CORS_ORIGINS')),
      rconConfigured: Boolean(secrets.rconHost && secrets.rconPassword),
      rconHostMasked: secrets.rconHost ? maskSecret(secrets.rconHost, 4) : 'Not configured',
      rconPort: secrets.rconPort,
    };
  };

  const catalogProducts = async (existingState?: PersistedStoreState): Promise<ProductItem[]> => {
    const state = existingState || (await storePersistence.readState());
    return Array.isArray(state.products)
      ? (state.products as unknown as ProductItem[])
      : [];
  };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'volexmc-store',
      auth: 'firebase',
      storage: 'firestore',
      projectId: firebaseConfig.projectId,
      databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
      serviceAccountConfigured: Boolean(firebaseConfig.serviceAccount),
      ...(firebaseConfig.serviceAccountWarning
        ? { serviceAccountWarning: firebaseConfig.serviceAccountWarning }
        : {}),
    });
  });

  app.get('/api/server-status', asyncRoute(async (req, res) => {
    const ip = sanitizeServerAddress(req.query.ip);
    const status = await queryMinecraftServer(ip);
    let settings: Partial<StoreRuntimeSettings> = DEFAULT_RUNTIME_SETTINGS;
    let settingsUnavailable = false;
    try {
      const snap = await firestoreDb.collection('storeSettings').doc('main').get();
      if (snap.exists) {
        settings = {
          ...DEFAULT_RUNTIME_SETTINGS,
          ...(snap.data() as Partial<StoreRuntimeSettings>),
        };
      }
    } catch (err) {
      settingsUnavailable = true;
      const dbErr = formatDatabaseError(err);
      console.warn(
        `[ServerStatus] Could not read storeSettings/main (${dbErr.code}): ${dbErr.error}`
      );
    }
    res.json({
      ...status,
      maintenanceMode: Boolean(settings.maintenanceMode),
      maintenanceMessage: settings.maintenanceMessage || DEFAULT_RUNTIME_SETTINGS.maintenanceMessage,
      ...(settingsUnavailable ? { settingsUnavailable: true } : {}),
    });
  }));

  app.get('/api/store/public', asyncRoute(async (_req, res) => {
    res.json(await storePersistence.getPublicPayload());
  }));

  app.get('/api/recent-purchases', asyncRoute(async (_req, res) => {
    res.json({ items: await storePersistence.getRecentPublicPurchases(10) });
  }));

  app.post('/api/coupons/validate', asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { code?: string; subtotalInr?: number };
    const state = await storePersistence.readState();
    const result = validateAndApplyCoupon({
      code: String(body.code || ''),
      coupons: state.coupons || [],
      subtotalInr: Number(body.subtotalInr || 0),
    });
    if (!result.valid) {
      res.status(400).json({ valid: false, error: result.error });
      return;
    }
    res.json({
      valid: true,
      code: result.coupon!.code,
      description: result.coupon!.description,
      discountInr: result.discountInr,
      finalTotalInr: result.finalTotalInr,
    });
  }));

  // Privacy-safe player lookup endpoint (never exposes emails, payment proofs, or secrets)
  app.get('/api/player-lookup', asyncRoute(async (req, res) => {
    const ignRaw = String(req.query.ign || '');
    const check = validateMinecraftUsername(ignRaw);
    if (!check.valid) {
      res.status(400).json({ error: check.error || 'Invalid Minecraft username.' });
      return;
    }
    const state = await storePersistence.readState();
    const ignLower = check.cleaned.toLowerCase();
    const matchingOrders = (state.orders as unknown as OrderItem[]).filter(
      (o) =>
        (o.minecraftUsername || '').toLowerCase() === ignLower &&
        (o.status === 'Approved' || o.status === 'Delivered') &&
        o.refundStatus !== 'Approved'
    );
    const synced = state.playerStats?.[ignLower];

    let inferredRank = 'Explorer';
    for (const o of matchingOrders) {
      const name = (o.productName || '').toUpperCase();
      if (name.includes('MVP')) {
        inferredRank = 'MVP';
        break;
      }
      if (name.includes('VIP') || name.includes('BUNDLE')) {
        inferredRank = 'VIP';
      }
    }

    res.json({
      minecraftUsername: check.cleaned,
      currentRank: synced?.currentRank || inferredRank,
      playtimeHours: synced?.playtimeHours ?? 0,
      questsCompleted: synced?.questsCompleted ?? 0,
      realmBalance: synced?.realmBalance ?? 0,
      online: Boolean(synced?.online),
      lastSeenAt: synced?.lastSeenAt || null,
      verifiedPurchasesCount: matchingOrders.length,
      source: synced ? 'plugin' : 'derived',
    });
  }));

  // Verified Firebase ID token & Firestore users/{uid}.role check
  app.get('/api/auth/me', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const userRef = firestoreDb.collection('users').doc(identity.uid);
    const userSnap = await withFirestoreContext('get', `users/${identity.uid}`, () =>
      userRef.get()
    );
    let existing = userSnap.exists
      ? ({ uid: userSnap.id, ...(userSnap.data() || {}) } as Record<string, unknown>)
      : null;

    const isAdminUser = identity.role === 'admin';
    if (
      isAdminUser &&
      isBootstrapAdminEmail(identity.email) &&
      (!existing || !isNormalizedAdminRole(existing.role))
    ) {
      const nowIso = new Date().toISOString();
      const provisioned: Record<string, unknown> = {
        uid: identity.uid,
        email: identity.email,
        displayName:
          (typeof existing?.displayName === 'string' && existing.displayName) ||
          identity.displayName,
        photoURL:
          (typeof existing?.photoURL === 'string' && existing.photoURL) ||
          identity.photoURL ||
          '',
        role: 'admin',
        status: existing?.status === 'Suspended' ? 'Suspended' : 'Active',
        updatedAt: nowIso,
        ...(!existing?.createdAt ? { createdAt: nowIso } : {}),
      };
      await withFirestoreContext('set', `users/${identity.uid}`, () =>
        userRef.set(provisioned, { merge: true })
      );
      existing = { ...(existing || {}), ...provisioned };
    }

    res.json({
      uid: identity.uid,
      email: identity.email,
      emailVerified: identity.emailVerified,
      displayName: (typeof existing?.displayName === 'string' && existing.displayName) || identity.displayName,
      photoURL: (typeof existing?.photoURL === 'string' && existing.photoURL) || identity.photoURL,
      role: identity.role,
      isAdmin: isAdminUser,
      profile: existing,
    });
  }));

  // Update authenticated player's Minecraft username safely
  app.patch('/api/player/profile', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const body = (req.body || {}) as { minecraftUsername?: string; displayName?: string };
    const state = await storePersistence.readState();
    const existing = state.users.find((u) => String(u.uid || '') === identity.uid);
    let cleanedIgn = typeof existing?.minecraftUsername === 'string' ? existing.minecraftUsername : undefined;
    if (body.minecraftUsername !== undefined) {
      const check = validateMinecraftUsername(String(body.minecraftUsername || ''));
      if (!check.valid) {
        res.status(400).json({ error: check.error || 'Invalid Minecraft username.' });
        return;
      }
      cleanedIgn = check.cleaned;
    }
    const now = new Date().toISOString();
    const updated = {
      uid: identity.uid,
      email: identity.email || String(existing?.email || ''),
      displayName: String(body.displayName || existing?.displayName || identity.displayName || 'VOLEXMC Player').slice(0, 100),
      ...(cleanedIgn ? { minecraftUsername: cleanedIgn } : {}),
      photoURL: String(existing?.photoURL || identity.photoURL || ''),
      role: identity.role,
      status: existing?.status === 'Suspended' ? 'Suspended' : 'Active',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    await storePersistence.upsertCollectionItem('users', updated, 'uid');
    res.json({ ok: true, profile: updated });
  }));

  // Player-synced state (notifications, wishlist, orders, tickets, refunds, stats, profile)
  app.get('/api/player/state', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const requestedUid = String(req.query.uid || '').trim();
    if (requestedUid && requestedUid !== identity.uid && identity.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden: cannot access another player profile.' });
      return;
    }
    const uid = requestedUid && identity.role === 'admin' ? requestedUid : identity.uid;
    const ign = String(req.query.ign || '').trim();
    const state = await storePersistence.readState();
    const notifications = (state.notifications || [])
      .filter((n) => n.userId === uid || n.userId === '*')
      .slice(0, 40);
    const wishlistIds = state.wishlists?.[uid] || [];
    const userOrders = (state.orders as unknown as OrderItem[]).filter(
      (o) => o.userId === uid
    );
    const userTickets = (state.supportTickets || []).filter(
      (t) => String(t.userId || '') === uid
    );
    const deliveryByOrder: Record<string, string> = {};
    for (const job of state.deliveryJobs || []) {
      const existing = deliveryByOrder[job.orderId];
      if (!existing || job.status === 'Failed' || job.status === 'Queued') {
        deliveryByOrder[job.orderId] = job.status;
      }
    }
    const refundRequests = (state.refundRequests || []).filter((r) => r.userId === uid);
    const playerProfile = state.users.find((u) => String(u.uid || '') === uid) || null;
    const effectiveIgn =
      ign || (typeof playerProfile?.minecraftUsername === 'string' ? playerProfile.minecraftUsername : '');
    const playerStats = effectiveIgn
      ? state.playerStats?.[effectiveIgn.toLowerCase()] || null
      : null;

    res.json({
      profile: playerProfile,
      orders: userOrders,
      supportTickets: userTickets,
      notifications,
      wishlistIds,
      orderSync: userOrders.map((o) => ({
        id: o.id,
        status: o.status,
        refundStatus: o.refundStatus || 'None',
        deliveryStatus: deliveryByOrder[o.id] || o.deliveryStatus,
        adminNotes: o.adminNotes,
      })),
      refundRequests,
      playerStats,
    });
  }));

  app.post('/api/player/wishlist', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const body = (req.body || {}) as { uid?: string; productId?: string };
    const requestedUid = String(body.uid || '').trim();
    if (requestedUid && requestedUid !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot modify another player wishlist.' });
      return;
    }
    const uid = identity.uid;
    const productId = String(body.productId || '').trim();
    if (!productId) {
      res.status(400).json({ error: 'productId required.' });
      return;
    }
    const state = await storePersistence.readState();
    const wishlists = { ...(state.wishlists || {}) };
    const current = new Set(wishlists[uid] || []);
    let added = false;
    if (current.has(productId)) {
      current.delete(productId);
    } else {
      current.add(productId);
      added = true;
    }
    wishlists[uid] = Array.from(current);
    await storePersistence.writeState({ ...state, wishlists }, state);
    res.json({ ok: true, added, wishlistIds: wishlists[uid] });
  }));

  app.post('/api/player/notifications/read', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const body = (req.body || {}) as { uid?: string; notificationId?: string };
    const requestedUid = String(body.uid || '').trim();
    if (requestedUid && requestedUid !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot modify another player notifications.' });
      return;
    }
    const uid = identity.uid;
    const state = await storePersistence.readState();
    const next = (state.notifications || []).map((n) => {
      if (n.userId !== uid) return n;
      if (!body.notificationId || n.id === body.notificationId) {
        return { ...n, read: true };
      }
      return n;
    });
    await storePersistence.writeState({ ...state, notifications: next }, state);
    res.json({ ok: true });
  }));

  app.post('/api/player/refund-request', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const body = (req.body || {}) as {
      orderId?: string;
      userId?: string;
      reason?: string;
    };
    const requestedUid = String(body.userId || '').trim();
    if (requestedUid && requestedUid !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot request refunds for another player.' });
      return;
    }
    const orderId = String(body.orderId || '').trim();
    const userId = identity.uid;
    const reason = String(body.reason || '').trim().slice(0, 600);
    if (!orderId || reason.length < 8) {
      res.status(400).json({ error: 'Provide a valid orderId and detailed refund reason (8+ chars).' });
      return;
    }
    const state = await storePersistence.readState();
    const orderIdx = state.orders.findIndex((o) => String(o.id || '') === orderId);
    if (orderIdx === -1) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const order = state.orders[orderIdx] as unknown as OrderItem;
    if (order.userId !== userId) {
      res.status(403).json({ error: 'You may only request refunds for your own orders.' });
      return;
    }
    if (order.refundStatus === 'Requested' || order.refundStatus === 'Approved') {
      res.status(400).json({ error: 'A refund request already exists for this order.' });
      return;
    }
    const now = new Date().toISOString();
    const refundItem: RefundRequestItem = {
      id: `ref_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      orderId,
      userId,
      minecraftUsername: order.minecraftUsername,
      amountInr: order.amountInr,
      reason,
      status: 'Requested',
      createdAt: now,
      updatedAt: now,
    };
    state.orders[orderIdx] = {
      ...state.orders[orderIdx],
      refundStatus: 'Requested',
      refundReason: reason,
      updatedAt: now,
    };
    state.refundRequests = [refundItem, ...(state.refundRequests || [])];
    await storePersistence.writeState(state);
    await storePersistence.pushNotification({
      userId,
      title: 'Refund Request Received',
      message: `Your refund request for order ${orderId} (${order.productName}) is under review by billing staff.`,
      category: 'payment',
      linkUrl: '/account',
    });
    res.json({ ok: true, refund: refundItem });
  }));

  // Manual eSewa QR Payment Submission (requires JPG/PNG/WEBP <=5MB screenshot + unique Transaction ID)
  app.post('/api/orders/manual-esewa', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    if (!checkRateLimit(`manual_esewa:${identity.uid}`, 20)) {
      res.status(429).json({ error: 'Too many order submissions. Please wait a moment.' });
      return;
    }

    const state = await storePersistence.readState();
    if (state.storeSettings?.maintenanceMode) {
      res.status(503).json({
        error: 'Store checkout is temporarily paused during scheduled realm maintenance.',
      });
      return;
    }

    const body = (req.body || {}) as {
      id?: string;
      minecraftUsername?: string;
      items?: Array<{ productId?: string; quantity?: number }>;
      paymentMethodId?: string;
      paymentMethodName?: string;
      paymentProofUrl?: string;
      transactionId?: string;
      transactionRef?: string;
      couponCode?: string;
    };

    const mcCheck = validateMinecraftUsername(String(body.minecraftUsername || ''));
    if (!mcCheck.valid) {
      res.status(400).json({ error: mcCheck.error || 'Enter a valid Minecraft username.' });
      return;
    }

    const txnCheck = normalizeTransactionId(body.transactionId ?? body.transactionRef);
    if (!txnCheck.valid) {
      res.status(400).json({ error: txnCheck.error || 'Transaction ID / Reference Code is required.' });
      return;
    }

    const proofCheck = validatePaymentProofDataUrl(body.paymentProofUrl);
    if (!proofCheck.valid) {
      res.status(400).json({ error: proofCheck.error || 'Valid JPG, PNG, or WEBP screenshot is required.' });
      return;
    }

    const orderId =
      typeof body.id === 'string' && /^[a-zA-Z0-9_-]{4,128}$/.test(body.id.trim())
        ? body.id.trim()
        : `ord_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    // Block duplicate transaction IDs across all existing orders & StoreBridge records
    if (
      hasDuplicateTransactionId({
        orders: state.orders,
        storeBridgeOrders: state.storebridge_orders || [],
        transactionId: txnCheck.cleaned,
        excludeOrderId: orderId,
      })
    ) {
      res.status(409).json({
        error: 'This Transaction ID has already been used for another order. Please submit a unique payment reference.',
      });
      return;
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
      res.status(400).json({ error: 'Select at least one product before submitting.' });
      return;
    }

    const catalog = await catalogProducts(state);
    const byId = new Map(catalog.map((p) => [p.id, p]));
    const resolvedItems: Array<{
      product: ProductItem;
      quantity: number;
    }> = [];
    for (const rawItem of body.items.slice(0, 20)) {
      const prod = typeof rawItem?.productId === 'string' ? byId.get(rawItem.productId) : undefined;
      if (!prod) {
        res.status(400).json({ error: 'One or more selected products could not be found in the catalog.' });
        return;
      }
      const qty = Math.max(1, Math.min(20, Math.round(Number(rawItem?.quantity) || 1)));
      resolvedItems.push({ product: prod, quantity: qty });
    }

    const subtotalInr = resolvedItems.reduce(
      (sum, entry) => sum + Math.max(0, Math.round(Number(entry.product.priceInr) || 0)) * entry.quantity,
      0
    );
    let finalAmountInr = Math.max(1, subtotalInr);
    let appliedCouponCode: string | undefined;
    let verifiedDiscountInr = 0;

    if (typeof body.couponCode === 'string' && body.couponCode.trim()) {
      const couponCheck = validateAndApplyCoupon({
        code: body.couponCode,
        coupons: state.coupons || [],
        subtotalInr,
      });
      if (couponCheck.valid && couponCheck.coupon) {
        appliedCouponCode = couponCheck.coupon.code;
        verifiedDiscountInr = couponCheck.discountInr;
        finalAmountInr = couponCheck.finalTotalInr;
        state.coupons = (state.coupons || []).map((c) =>
          c.id === couponCheck.coupon!.id ? { ...c, usedCount: c.usedCount + 1 } : c
        );
      }
    }

    const nprRate = state.storeSettings?.nprPerInrRate || DEFAULT_RUNTIME_SETTINGS.nprPerInrRate;
    const amountNpr = convertInrAmount(finalAmountInr, 'NPR', nprRate);
    const totalCount = resolvedItems.reduce((s, i) => s + i.quantity, 0);
    const first = resolvedItems[0].product;
    const productName =
      resolvedItems.length === 1 && resolvedItems[0].quantity === 1
        ? first.name
        : resolvedItems.length === 1
          ? `${first.name} x${resolvedItems[0].quantity}`
          : `${first.name} + ${resolvedItems.length - 1} more (${totalCount} items)`;

    const lineItems = resolvedItems.map((entry) => ({
      productId: entry.product.id,
      productName: entry.product.name,
      quantity: entry.quantity,
      priceInr: Math.max(0, Math.round(Number(entry.product.priceInr) || 0)),
    }));

    const commands = buildCommandsForOrderItems({
      order: { productId: first.id, productName, items: lineItems },
      products: catalog,
    });

    const now = new Date().toISOString();
    const methodId =
      typeof body.paymentMethodId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(body.paymentMethodId.trim())
        ? body.paymentMethodId.trim()
        : 'esewa';
    const methodName =
      typeof body.paymentMethodName === 'string' && body.paymentMethodName.trim()
        ? body.paymentMethodName.trim().slice(0, 50)
        : 'eSewa';

    const cleanOrder: Record<string, unknown> = {
      id: orderId,
      userId: identity.uid,
      ...(identity.email ? { customerEmail: identity.email } : {}),
      minecraftUsername: mcCheck.cleaned,
      productId: first.id,
      productName,
      productImage: first.imageUrl,
      items: lineItems,
      subtotalInr,
      amountInr: finalAmountInr,
      amountNpr,
      ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
      ...(verifiedDiscountInr > 0 ? { discountInr: verifiedDiscountInr } : {}),
      currencyDisplayed: 'NPR',
      paymentMethodId: methodId,
      paymentMethodName: methodName,
      paymentProofUrl: String(body.paymentProofUrl).trim(),
      transactionRef: txnCheck.cleaned,
      transaction_id: txnCheck.cleaned,
      commands,
      status: 'AWAITING_VERIFICATION',
      refundStatus: 'None',
      createdAt: now,
      updatedAt: now,
    };

    // Save into StoreBridge orders table strictly as AWAITING_VERIFICATION (NEVER exposed to plugin until approved!)
    const sbResult = enqueueStoreBridgeOrder({
      orders: state.storebridge_orders || [],
      id: orderId,
      transactionId: txnCheck.cleaned,
      screenshotUrl: String(body.paymentProofUrl).trim(),
      player: mcCheck.cleaned,
      userId: identity.uid,
      productId: first.id,
      amountNpr,
      commands,
      status: 'AWAITING_VERIFICATION',
      paidAt: null,
      now,
    });

    const nextOrders = [
      cleanOrder,
      ...state.orders.filter((o) => String(o.id || '') !== orderId),
    ];

    await storePersistence.writeState({
      ...state,
      orders: nextOrders,
      storebridge_orders: sbResult.orders,
    }, state);

    await storePersistence.pushNotification({
      userId: identity.uid,
      title: 'Payment Submitted for Verification',
      message: `Order ${orderId} (${productName} · NPR ${amountNpr}) is awaiting admin verification. Ref: ${txnCheck.cleaned}`,
      category: 'purchase',
      linkUrl: '/orders',
    });

    await storePersistence.appendActivityLog({
      actorEmail: identity.email || identity.uid,
      action: 'MANUAL_ESEWA_SUBMITTED',
      target: orderId,
      details: `${mcCheck.cleaned} · ${productName} · NPR ${amountNpr} · Ref: ${txnCheck.cleaned}`,
    });

    res.json({
      ok: true,
      id: orderId,
      amountInr: finalAmountInr,
      amountNpr,
      transactionId: txnCheck.cleaned,
      commands,
      status: 'AWAITING_VERIFICATION',
      order: cleanOrder,
    });
  }));

  app.post('/api/orders/sync', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const order = req.body as Record<string, unknown> | undefined;
    if (!order || typeof order.id !== 'string' || typeof order.minecraftUsername !== 'string') {
      res.status(400).json({ error: 'Invalid order payload.' });
      return;
    }
    if (typeof order.userId === 'string' && order.userId.trim() && order.userId.trim() !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot create or modify another player order.' });
      return;
    }

    const txnCheck = normalizeTransactionId(order.transaction_id ?? order.transactionRef);
    if (!txnCheck.valid) {
      res.status(400).json({ error: txnCheck.error || 'Transaction ID / Reference Code is required.' });
      return;
    }

    if (typeof order.paymentProofUrl === 'string' && order.paymentProofUrl.startsWith('data:')) {
      const proofCheck = validatePaymentProofDataUrl(order.paymentProofUrl);
      if (!proofCheck.valid) {
        res.status(400).json({ error: proofCheck.error || 'Invalid payment screenshot.' });
        return;
      }
    }

    const state = await storePersistence.readState();
    if (
      hasDuplicateTransactionId({
        orders: state.orders,
        storeBridgeOrders: state.storebridge_orders || [],
        transactionId: txnCheck.cleaned,
        excludeOrderId: order.id,
      })
    ) {
      res.status(409).json({
        error: 'This Transaction ID has already been used for another order.',
      });
      return;
    }

    const subtotalInr = Number(order.subtotalInr || order.amountInr || 0);
    let finalAmountInr = Number(order.amountInr || subtotalInr || 0);
    let appliedCouponCode: string | undefined;
    let verifiedDiscountInr = 0;

    if (typeof order.couponCode === 'string' && order.couponCode.trim()) {
      const couponCheck = validateAndApplyCoupon({
        code: order.couponCode,
        coupons: state.coupons || [],
        subtotalInr,
      });
      if (couponCheck.valid && couponCheck.coupon) {
        appliedCouponCode = couponCheck.coupon.code;
        verifiedDiscountInr = couponCheck.discountInr;
        finalAmountInr = couponCheck.finalTotalInr;
        state.coupons = (state.coupons || []).map((c) =>
          c.id === couponCheck.coupon!.id ? { ...c, usedCount: c.usedCount + 1 } : c
        );
      }
    }

    const nprRate = state.storeSettings?.nprPerInrRate || DEFAULT_RUNTIME_SETTINGS.nprPerInrRate;
    const amountNpr =
      typeof order.amountNpr === 'number' && Number.isFinite(order.amountNpr) && order.amountNpr > 0
        ? Math.round(order.amountNpr)
        : convertInrAmount(finalAmountInr, 'NPR', nprRate);

    const commands = buildCommandsForOrderItems({
      order: order as unknown as OrderItem,
      products: await catalogProducts(state),
    });

    const cleanOrder: Record<string, unknown> = {
      ...order,
      userId: identity.uid,
      ...(identity.email ? { customerEmail: identity.email } : {}),
      subtotalInr,
      amountInr: finalAmountInr,
      amountNpr,
      transactionRef: txnCheck.cleaned,
      transaction_id: txnCheck.cleaned,
      commands,
      ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
      ...(verifiedDiscountInr > 0 ? { discountInr: verifiedDiscountInr } : {}),
      status: 'AWAITING_VERIFICATION',
      refundStatus: 'None',
      createdAt: order.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    delete cleanOrder.adminNotes;
    delete cleanOrder.deliveryStatus;

    // Mirror strictly as AWAITING_VERIFICATION in StoreBridge — never exposed to plugin until approved
    const sbResult = enqueueStoreBridgeOrder({
      orders: state.storebridge_orders || [],
      id: String(cleanOrder.id),
      transactionId: txnCheck.cleaned,
      screenshotUrl:
        typeof cleanOrder.paymentProofUrl === 'string' ? cleanOrder.paymentProofUrl : null,
      player: String(cleanOrder.minecraftUsername),
      userId: identity.uid,
      productId: String(cleanOrder.productId || 'custom'),
      amountNpr,
      commands,
      status: 'AWAITING_VERIFICATION',
      paidAt: null,
    });

    const nextOrders = [
      cleanOrder,
      ...state.orders.filter((o) => String(o.id || '') !== String(cleanOrder.id)),
    ];
    await storePersistence.writeState({
      ...state,
      orders: nextOrders,
      storebridge_orders: sbResult.orders,
    }, state);

    await storePersistence.pushNotification({
      userId: identity.uid,
      title: 'Order Submitted for Verification',
      message: `Order ${cleanOrder.id} (${String(cleanOrder.productName || 'Item')}) is awaiting admin payment verification.`,
      category: 'purchase',
      linkUrl: '/orders',
    });

    res.json({
      ok: true,
      id: cleanOrder.id,
      amountInr: finalAmountInr,
      amountNpr,
      status: 'AWAITING_VERIFICATION',
      storebridgeQueued: false,
    });
  }));

  // ========================================================================
  // Player Minecraft Account Linking API (/api/account/*)
  // ========================================================================
  app.get('/api/account/link-status', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const status = await storePersistence.getPlayerLinkStatus(identity.uid);
    res.json(status);
  }));

  app.post('/api/account/link-code', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    if (!checkRateLimit(`link_code:${identity.uid}:${getClientIp(req)}`, 10)) {
      res.status(429).json({ error: 'Too many code requests. Please wait a minute and try again.' });
      return;
    }
    const body = (req.body || {}) as { minecraftUsername?: string };
    const ignHint = typeof body.minecraftUsername === 'string' ? body.minecraftUsername.trim() : '';

    const issued = await storePersistence.issueAuthCodeDirect({
      userId: identity.uid,
      minecraftUsername: ignHint,
    });

    console.info('[StoreBridge /link-code ISSUED]', {
      userId: identity.uid,
      code: issued.code,
      expiresAt: issued.expires_at,
      ttlSeconds: issued.ttlSeconds,
      databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
    });

    res.status(200).json(issued);
  }));

  app.delete('/api/account/link', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    await storePersistence.unlinkPlayerAccountDirect(identity.uid);
    res.json({ ok: true, linked: false });
  }));

  app.post('/api/users/sync', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const profile = req.body as Record<string, unknown> | undefined;
    if (!profile) {
      res.status(400).json({ error: 'Invalid user profile payload.' });
      return;
    }
    if (typeof profile.uid === 'string' && profile.uid.trim() && profile.uid.trim() !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot modify another user profile.' });
      return;
    }
    const resolvedEmail = identity.email || (typeof profile.email === 'string' ? profile.email : '');
    if (!resolvedEmail) {
      res.status(400).json({ error: 'Verified email required.' });
      return;
    }
    const state = await storePersistence.readState();
    const existing = state.users.find((u) => String(u.uid || '') === identity.uid);
    await storePersistence.upsertCollectionItem(
      'users',
      {
        uid: identity.uid,
        email: resolvedEmail,
        displayName: String(profile.displayName || existing?.displayName || 'VOLEXMC Player'),
        minecraftUsername: profile.minecraftUsername
          ? String(profile.minecraftUsername)
          : existing?.minecraftUsername,
        photoURL: profile.photoURL ? String(profile.photoURL) : existing?.photoURL,
        // Never allow client requests to escalate role or un-suspend themselves
        role:
          identity.role === 'admin' || isNormalizedAdminRole(existing?.role)
            ? 'admin'
            : 'user',
        status: existing?.status === 'Suspended' ? 'Suspended' : 'Active',
        createdAt: existing?.createdAt || profile.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      'uid'
    );
    res.json({
      ok: true,
      role:
        identity.role === 'admin' || isNormalizedAdminRole(existing?.role)
          ? 'admin'
          : 'user',
    });
  }));

  app.post('/api/tickets/sync', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const identity = (req as AuthenticatedRequest).user!;
    const ticket = req.body as Record<string, unknown> | undefined;
    if (!ticket || typeof ticket.id !== 'string' || typeof ticket.subject !== 'string') {
      res.status(400).json({ error: 'Invalid ticket payload.' });
      return;
    }
    if (typeof ticket.userId === 'string' && ticket.userId.trim() && ticket.userId.trim() !== identity.uid) {
      res.status(403).json({ error: 'Forbidden: cannot create a ticket for another user.' });
      return;
    }
    const cleanTicket: Record<string, unknown> = {
      ...ticket,
      userId: identity.uid,
      status: 'Open',
      createdAt: ticket.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    delete cleanTicket.adminReply;
    await storePersistence.upsertCollectionItem('supportTickets', cleanTicket, 'id');
    res.json({ ok: true });
  }));

  // ========================================================================
  // eSewa (Nepal) ePay v2 Payment Gateway API (Server-Signed & Verified)
  // ========================================================================
  app.get('/api/payments/esewa/status', asyncRoute(async (_req, res) => {
    const envValidation = validateEsewaEnv();
    if (!envValidation.modeValid) {
      res.json({
        configured: false,
        mode: envValidation.mode,
        modeValid: false,
        source: 'env',
      });
      return;
    }
    const optionalEnv = getOptionalIntegrationEnvStatus();
    if (!envValidation.configured && !optionalEnv.anyConfigured) {
      res.json({
        configured: false,
        mode: envValidation.mode,
        modeValid: true,
        source: 'env',
      });
      return;
    }
    try {
      const cfg = await secretsManager.getEsewaConfig();
      res.json({
        configured: Boolean(cfg.merchantCode && cfg.secretKey),
        mode: cfg.mode,
        modeValid: true,
      });
    } catch (err) {
      if (isFirestoreNotFoundError(err)) {
        res.json({
          configured: envValidation.configured,
          mode: envValidation.mode,
          modeValid: true,
          source: 'env-fallback',
        });
        return;
      }
      throw err;
    }
  }));

  app.post('/api/payments/esewa/initiate', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const authUser = (req as AuthenticatedRequest).user!;
    if (!checkRateLimit(`esewa:init:${authUser.uid}`, 20)) {
      res.status(429).json({ error: 'Too many eSewa payment requests. Please wait a minute.' });
      return;
    }

    const envValidation = validateEsewaEnv();
    if (!envValidation.modeValid) {
      res.status(503).json({
        error: envValidation.error || 'eSewa mode configuration is invalid.',
      });
      return;
    }

    const cfg = await secretsManager.getEsewaConfig();
    if (!cfg.merchantCode || !cfg.secretKey) {
      res.status(503).json({
        error: 'Direct eSewa gateway checkout is not enabled. Use the existing eSewa QR / Proof checkout flow.',
      });
      return;
    }

    const body = (req.body || {}) as {
      minecraftUsername?: string;
      items?: Array<{ productId?: string; quantity?: number }>;
      couponCode?: string;
    };

    const mcCheck = validateMinecraftUsername(String(body.minecraftUsername || ''));
    if (!mcCheck.valid) {
      res.status(400).json({ error: mcCheck.error || 'Enter a valid Minecraft username.' });
      return;
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
      res.status(400).json({ error: 'Cart is empty. Add at least one product before paying.' });
      return;
    }

    const state = await storePersistence.readState();
    if (state.storeSettings?.maintenanceMode) {
      res.status(503).json({
        error: 'Store checkout is temporarily paused during scheduled maintenance.',
      });
      return;
    }

    const products = await catalogProducts(state);
    const productById = new Map(products.map((p) => [p.id, p]));
    const nprRate = state.storeSettings?.nprPerInrRate || DEFAULT_RUNTIME_SETTINGS.nprPerInrRate;

    const lineItems: Array<{
      productId: string;
      productName: string;
      quantity: number;
      priceInr: number;
      priceNpr: number;
    }> = [];
    let subtotalInr = 0;
    let subtotalNpr = 0;

    for (const rawItem of body.items.slice(0, 20)) {
      const prodId = String(rawItem?.productId || '').trim();
      const prod = productById.get(prodId);
      if (!prod || !prod.active) {
        res.status(400).json({
          error: `Product "${prodId || 'unknown'}" is unavailable or no longer active.`,
        });
        return;
      }
      const qty = Math.max(1, Math.min(20, Math.floor(Number(rawItem?.quantity) || 1)));
      const unitNpr =
        typeof prod.priceNpr === 'number' && Number.isFinite(prod.priceNpr) && prod.priceNpr > 0
          ? Math.round(prod.priceNpr * 100) / 100
          : convertInrAmount(prod.priceInr, 'NPR', nprRate);

      subtotalInr += prod.priceInr * qty;
      subtotalNpr += unitNpr * qty;
      lineItems.push({
        productId: prod.id,
        productName: prod.name,
        quantity: qty,
        priceInr: prod.priceInr,
        priceNpr: unitNpr,
      });
    }

    let finalAmountInr = Math.max(1, Math.round(subtotalInr));
    let finalAmountNpr = Math.max(1, Math.round(subtotalNpr * 100) / 100);
    let appliedCouponCode = '';
    let discountInr = 0;

    if (typeof body.couponCode === 'string' && body.couponCode.trim()) {
      const couponCheck = validateAndApplyCoupon({
        code: body.couponCode,
        coupons: state.coupons || [],
        subtotalInr,
      });
      if (couponCheck.valid && couponCheck.coupon) {
        appliedCouponCode = couponCheck.coupon.code;
        discountInr = couponCheck.discountInr;
        finalAmountInr = couponCheck.finalTotalInr;
        const ratio = subtotalInr > 0 ? couponCheck.finalTotalInr / subtotalInr : 1;
        finalAmountNpr = Math.max(1, Math.round(subtotalNpr * ratio));
      }
    }

    const first = lineItems[0];
    const orderId = `ord_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const transactionUuid = generateEsewaTransactionUuid();
    const label =
      lineItems.length === 1 && first.quantity === 1
        ? first.productName
        : lineItems.length === 1
          ? `${first.productName} x${first.quantity}`
          : `${first.productName} + ${lineItems.length - 1} more`;

    const commands = buildCommandsForOrderItems({
      order: {
        productId: first.productId,
        productName: first.productName,
        items: lineItems.map((i) => ({
          productId: i.productId,
          productName: i.productName,
          quantity: i.quantity,
          priceInr: i.priceInr,
        })),
      },
      products,
    });

    const nowIso = new Date().toISOString();
    const sbResult = enqueueStoreBridgeOrder({
      orders: state.storebridge_orders || [],
      id: orderId,
      transactionUuid,
      player: mcCheck.cleaned,
      userId: authUser.uid,
      productId: first.productId,
      amountNpr: finalAmountNpr,
      commands,
      status: 'PENDING_PAYMENT',
      paidAt: null,
      now: nowIso,
    });

    const mainOrderDoc: Record<string, unknown> = {
      id: orderId,
      userId: authUser.uid,
      customerEmail: authUser.email || '',
      minecraftUsername: mcCheck.cleaned,
      productId: first.productId,
      productName: label,
      productImage: productById.get(first.productId)?.imageUrl || '',
      items: lineItems.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        quantity: i.quantity,
        priceInr: i.priceInr,
      })),
      amountInr: finalAmountInr,
      subtotalInr,
      ...(appliedCouponCode ? { couponCode: appliedCouponCode, discountInr } : {}),
      currencyDisplayed: 'NPR',
      paymentMethodId: 'esewa',
      paymentMethodName: 'eSewa (Nepal)',
      paymentProofUrl: 'esewa-gateway-v2',
      transactionRef: transactionUuid,
      status: 'Pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await storePersistence.writeState({
      ...state,
      storebridge_orders: sbResult.orders,
      orders: [mainOrderDoc, ...state.orders].slice(0, 1000),
    }, state);

    const baseUrl = getPublicAppBaseUrl(req);
    const successUrl = `${baseUrl}/api/payments/esewa/callback/success`;
    const failureUrl = `${baseUrl}/api/payments/esewa/callback/failure?orderId=${encodeURIComponent(orderId)}&transaction_uuid=${encodeURIComponent(transactionUuid)}`;

    const paymentForm = buildEsewaPaymentForm({
      config: cfg,
      amountNpr: finalAmountNpr,
      transactionUuid,
      successUrl,
      failureUrl,
    });

    await storePersistence.appendActivityLog({
      actorEmail: authUser.email || authUser.uid,
      action: 'ESEWA_ORDER_INITIATED',
      target: orderId,
      details: `Created PENDING_PAYMENT order (${transactionUuid}) for ${mcCheck.cleaned} — NPR ${finalAmountNpr}`,
    });

    res.status(200).json({
      ok: true,
      orderId,
      transactionUuid,
      amountNpr: finalAmountNpr,
      actionUrl: paymentForm.actionUrl,
      formFields: paymentForm.formFields,
    });
  }));

  app.get('/api/payments/esewa/callback/success', asyncRoute(async (req, res) => {
    const rawData = typeof req.query.data === 'string' ? req.query.data : '';
    const decoded = decodeEsewaCallbackData(rawData);
    if (!decoded || !decoded.transaction_uuid) {
      res.redirect('/payment/esewa/failure?reason=invalid_callback');
      return;
    }

    const txUuid = String(decoded.transaction_uuid).trim();
    const state = await storePersistence.readState();
    const order = (state.storebridge_orders || []).find((o) => o.transaction_uuid === txUuid);
    if (!order) {
      res.redirect(`/payment/esewa/failure?reason=order_not_found&txn=${encodeURIComponent(txUuid)}`);
      return;
    }

    // Idempotent reload support
    if (order.status === 'PENDING' || order.status === 'CLAIMED') {
      res.redirect(
        `/payment/esewa/success?orderId=${encodeURIComponent(order.id)}&txn=${encodeURIComponent(txUuid)}&ref=${encodeURIComponent(order.esewa_ref_id || '')}&amount=${encodeURIComponent(String(order.amount_npr || ''))}&status=${encodeURIComponent(order.status)}`
      );
      return;
    }

    const envValidation = validateEsewaEnv();
    const cfg = await secretsManager.getEsewaConfig();
    if (!cfg.merchantCode || !cfg.secretKey || !envValidation.modeValid) {
      res.redirect(`/payment/esewa/failure?orderId=${encodeURIComponent(order.id)}&reason=config_missing`);
      return;
    }

    // Step 1: Require and verify callback HMAC-SHA256 signature
    if (
      !decoded.signature ||
      !decoded.signed_field_names ||
      !verifyEsewaCallbackSignature(decoded, cfg.secretKey)
    ) {
      res.redirect(`/payment/esewa/failure?orderId=${encodeURIComponent(order.id)}&reason=invalid_signature`);
      return;
    }

    // Step 2: Authoritative server-side Status Check API verification
    const expectedAmountNpr = Number(order.amount_npr || 0);
    const verification = await verifyEsewaTransactionStatus({
      config: cfg,
      transactionUuid: txUuid,
      expectedAmountNpr,
    });

    if (!verification.verified) {
      if (isEsewaTerminalFailureStatus(verification.status)) {
        const latest = await storePersistence.readState();
        const failed = markStoreBridgeOrderFailed({
          orders: latest.storebridge_orders || [],
          idOrTransactionUuid: order.id,
          reason: verification.error || `eSewa verification failed (${verification.status})`,
        });
        const nextMainOrders = latest.orders.map((o) =>
          String(o.id || '') === order.id
            ? {
                ...o,
                status: 'Rejected',
                adminNotes: verification.error || `eSewa status: ${verification.status}`,
                updatedAt: new Date().toISOString(),
              }
            : o
        );
        await storePersistence.writeState({
          ...latest,
          storebridge_orders: failed.orders,
          orders: nextMainOrders,
        }, latest);
      }
      res.redirect(
        `/payment/esewa/failure?orderId=${encodeURIComponent(order.id)}&txn=${encodeURIComponent(txUuid)}&reason=${encodeURIComponent(verification.status)}`
      );
      return;
    }

    // Step 3: Transition PENDING_PAYMENT -> PENDING (ready for StoreBridge Minecraft delivery)
    const latest = await storePersistence.readState();
    const refId = verification.refId || (decoded.transaction_code ? String(decoded.transaction_code) : null);
    const paidIso = new Date().toISOString();
    const paidResult = markStoreBridgeOrderPaid({
      orders: latest.storebridge_orders || [],
      idOrTransactionUuid: order.id,
      esewaRefId: refId,
      now: paidIso,
    });

    const nextMainOrders = latest.orders.map((o) =>
      String(o.id || '') === order.id
        ? {
            ...o,
            status: 'Approved',
            deliveryStatus: 'Queued',
            transactionRef: refId || txUuid,
            adminNotes: `eSewa verified (${cfg.mode}) · Ref: ${refId || 'COMPLETE'}`,
            updatedAt: paidIso,
          }
        : o
    );

    await storePersistence.writeState({
      ...latest,
      storebridge_orders: paidResult.orders,
      orders: nextMainOrders,
    }, latest);

    if (order.user_id && !paidResult.alreadyPaid) {
      await storePersistence.pushNotification({
        userId: order.user_id,
        title: 'eSewa Payment Verified!',
        message: `Your order ${order.id} (NPR ${expectedAmountNpr}) is verified and queued for in-game delivery to ${order.player}.`,
        category: 'payment',
        linkUrl: '/orders',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: 'esewa-gateway',
      action: 'ESEWA_PAYMENT_VERIFIED',
      target: order.id,
      details: `Verified COMPLETE (${txUuid}, Ref: ${refId || 'N/A'}) — NPR ${expectedAmountNpr} queued as PENDING`,
    });

    res.redirect(
      `/payment/esewa/success?orderId=${encodeURIComponent(order.id)}&txn=${encodeURIComponent(txUuid)}&ref=${encodeURIComponent(refId || '')}&amount=${encodeURIComponent(String(expectedAmountNpr))}&status=PENDING`
    );
  }));

  app.get('/api/payments/esewa/callback/failure', asyncRoute(async (req, res) => {
    const queryOrderId = typeof req.query.orderId === 'string' ? req.query.orderId.trim() : '';
    const queryTxn = typeof req.query.transaction_uuid === 'string' ? req.query.transaction_uuid.trim() : '';
    const decoded = typeof req.query.data === 'string' ? decodeEsewaCallbackData(req.query.data) : null;
    const key = queryOrderId || queryTxn || (decoded?.transaction_uuid ? String(decoded.transaction_uuid) : '');

    if (key) {
      const state = await storePersistence.readState();
      const failed = markStoreBridgeOrderFailed({
        orders: state.storebridge_orders || [],
        idOrTransactionUuid: key,
        reason: 'Payment cancelled or failed on eSewa.',
      });
      if (failed.ok && failed.order?.status === 'FAILED') {
        const nextMainOrders = state.orders.map((o) =>
          String(o.id || '') === failed.order!.id && String(o.status || '') === 'Pending'
            ? {
                ...o,
                status: 'Rejected',
                adminNotes: 'eSewa payment cancelled or failed.',
                updatedAt: new Date().toISOString(),
              }
            : o
        );
        await storePersistence.writeState({
          ...state,
          storebridge_orders: failed.orders,
          orders: nextMainOrders,
        }, state);
        await storePersistence.appendActivityLog({
          actorEmail: 'esewa-gateway',
          action: 'ESEWA_PAYMENT_FAILED',
          target: failed.order.id,
          details: 'Marked order FAILED after eSewa failure callback',
        });
      }
      res.redirect(`/payment/esewa/failure?orderId=${encodeURIComponent(failed.order?.id || key)}&reason=cancelled`);
      return;
    }

    res.redirect('/payment/esewa/failure?reason=cancelled');
  }));

  app.get('/api/payments/esewa/order-status/:orderId', requireFirebaseAuth, asyncRoute(async (req, res) => {
    const authUser = (req as AuthenticatedRequest).user!;
    const state = await storePersistence.readState();
    const order = (state.storebridge_orders || []).find((o) => o.id === req.params.orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.user_id && order.user_id !== authUser.uid && authUser.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to inspect this order.' });
      return;
    }
    res.json({
      id: order.id,
      transaction_uuid: order.transaction_uuid || null,
      player: order.player,
      product_id: order.product_id,
      amount_npr: order.amount_npr ?? null,
      status: order.status,
      esewa_ref_id: order.esewa_ref_id || null,
      failure_reason: order.failure_reason || null,
      created_at: order.created_at,
      paid_at: order.paid_at || null,
      claimed_at: order.claimed_at,
    });
  }));

  // ========================================================================
  // StoreBridge Minecraft Plugin Integration API (X-Pairing-Code)
  // ========================================================================
  app.get('/api/plugin/orders/pending', requireStoreBridgeAuth, asyncRoute(async (_req, res) => {
    const state = await storePersistence.readState();
    const pending = getPendingStoreBridgeOrders(state.storebridge_orders || []);
    res.status(200).json(pending);
  }));

  app.post('/api/plugin/orders/claimed', requireStoreBridgeAuth, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { id?: unknown };
    const state = await storePersistence.readState();
    const result = markStoreBridgeOrderClaimed({
      orders: state.storebridge_orders || [],
      id: body.id,
    });
    if (!result.ok) {
      res.status(result.status).json({ success: false, error: result.error });
      return;
    }

    const claimedId = result.order!.id;
    let nextMainOrders = state.orders;
    let targetUserId = '';
    let matchedMainOrder = false;
    nextMainOrders = state.orders.map((o) => {
      if (String(o.id || '') !== claimedId) return o;
      matchedMainOrder = true;
      targetUserId = String(o.userId || '');
      return {
        ...o,
        status: 'Delivered',
        deliveryStatus: 'Delivered',
        updatedAt: new Date().toISOString(),
      };
    });

    await storePersistence.writeState({
      ...state,
      storebridge_orders: result.orders,
      ...(matchedMainOrder ? { orders: nextMainOrders } : {}),
    }, state);

    if (matchedMainOrder && targetUserId) {
      await storePersistence.pushNotification({
        userId: targetUserId,
        title: 'In-Game Delivery Claimed!',
        message: `Your order ${claimedId} has been executed for ${result.order!.player} on the Minecraft server.`,
        category: 'delivery',
        linkUrl: '/orders',
      });
    }

    res.status(200).json({ success: true });
  }));

  const handleStoreBridgeAuthVerify = asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      uuid?: unknown;
      player?: unknown;
      username?: unknown;
      code?: unknown;
    };
    const playerInput = body.player ?? body.username;

    const result = await storePersistence.verifyAuthCodeDirect({
      uuid: body.uuid,
      player: playerInput,
      code: body.code,
    });

    if (!result.ok || !result.linkedAccount) {
      console.warn('[StoreBridge /auth/verify FAILED]', {
        endpoint: req.originalUrl,
        reason: result.reason,
        status: result.status,
        error: result.error,
        databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
        ...result.debug,
      });
      res.status(result.status).json({
        success: false,
        ok: false,
        reason: result.reason,
        code: result.reason,
        error: result.error || 'Invalid auth code.',
      });
      return;
    }

    const linked = result.linkedAccount;
    console.info('[StoreBridge /auth/verify OK]', {
      endpoint: req.originalUrl,
      player: linked.minecraft_username,
      uuid: linked.minecraft_uuid,
      userId: linked.user_id,
      databaseId: firebaseConfig.firestoreDatabaseId || '(default)',
    });

    void storePersistence
      .pushNotification({
        userId: linked.user_id,
        title: 'Minecraft Account Linked!',
        message: `Your website account is now linked to ${linked.minecraft_username}.`,
        category: 'announcement',
        linkUrl: '/dashboard',
      })
      .catch(() => undefined);

    void storePersistence
      .appendActivityLog({
        actorEmail: 'storebridge-plugin',
        action: 'ACCOUNT_LINKED',
        target: linked.minecraft_username,
        details: `Linked UUID ${linked.minecraft_uuid} to user ${linked.user_id}`,
      })
      .catch(() => undefined);

    res.status(200).json({
      success: true,
      ok: true,
      id: linked.id,
      player: linked.minecraft_username,
      uuid: linked.minecraft_uuid,
      user_id: linked.user_id,
      linked_at: linked.linked_at,
    });
  });

  app.post('/api/plugin/auth/verify', requireStoreBridgeAuth, handleStoreBridgeAuthVerify);
  app.post('/api/plugin/auth/claim', requireStoreBridgeAuth, handleStoreBridgeAuthVerify);

  // PaperMC 1.21.6 Companion Plugin API (/api/plugin/*)
  app.post('/api/plugin/heartbeat', requirePluginAuth, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      pluginVersion?: string;
      tps?: number;
      onlinePlayers?: number;
      players?: Array<{
        username: string;
        rank?: string;
        playtimeHours?: number;
        kills?: number;
        questsCompleted?: number;
        balance?: number;
      }>;
    };

    const state = await storePersistence.readState();
    const now = new Date().toISOString();
    const nextStats = { ...(state.playerStats || {}) };
    if (Array.isArray(body.players)) {
      for (const p of body.players.slice(0, 200)) {
        const check = validateMinecraftUsername(String(p.username || ''));
        if (!check.valid) continue;
        nextStats[check.cleaned.toLowerCase()] = {
          minecraftUsername: check.cleaned,
          currentRank: String(p.rank || 'Explorer').slice(0, 32),
          playtimeHours: Number.isFinite(p.playtimeHours) ? Math.max(0, Number(p.playtimeHours)) : 0,
          kills: Number.isFinite(p.kills) ? Math.max(0, Number(p.kills)) : 0,
          questsCompleted: Number.isFinite(p.questsCompleted)
            ? Math.max(0, Number(p.questsCompleted))
            : 0,
          realmBalance: Number.isFinite(p.balance) ? Math.max(0, Number(p.balance)) : 0,
          online: true,
          lastSeenAt: now,
          source: 'plugin',
        };
      }
    }

    await storePersistence.writeState({
      ...state,
      playerStats: nextStats,
      pluginHeartbeat: {
        lastHeartbeatAt: now,
        pluginVersion: String(body.pluginVersion || '1.0.0').slice(0, 32),
        tps: typeof body.tps === 'number' ? Math.round(body.tps * 100) / 100 : 20,
        onlinePlayersReported: typeof body.onlinePlayers === 'number' ? body.onlinePlayers : 0,
      },
    }, state);
    res.json({ ok: true, serverTime: now });
  }));

  app.get('/api/plugin/poll-deliveries', requirePluginAuth, asyncRoute(async (req, res) => {
    const limit = Math.max(1, Math.min(20, Number(req.query.limit || 10)));
    const state = await storePersistence.readState();
    const { claimed, jobs } = claimQueuedDeliveries(state.deliveryJobs || [], limit);
    if (claimed.length > 0) {
      await storePersistence.writeState({ ...state, deliveryJobs: jobs }, state);
    }
    res.json({
      deliveries: claimed.map((j) => ({
        jobId: j.id,
        orderId: j.orderId,
        minecraftUsername: j.minecraftUsername,
        productName: j.productName,
        commands: j.commands,
      })),
    });
  }));

  app.post('/api/plugin/ack-delivery', requirePluginAuth, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      jobId?: string;
      success?: boolean;
      message?: string;
    };
    if (!body.jobId) {
      res.status(400).json({ error: 'jobId is required.' });
      return;
    }
    const state = await storePersistence.readState();
    const ack = applyDeliveryAcknowledgement({
      jobs: state.deliveryJobs || [],
      logs: state.deliveryLogs || [],
      jobId: String(body.jobId),
      success: Boolean(body.success),
      channel: 'plugin',
      message: body.message ? String(body.message).slice(0, 240) : undefined,
    });
    if (!ack.updatedJob) {
      res.status(404).json({ error: 'Delivery job not found.' });
      return;
    }

    let nextOrders = [...state.orders];
    let targetUserId = '';
    if (ack.orderFullyDelivered) {
      nextOrders = nextOrders.map((o) => {
        if (String(o.id || '') !== ack.updatedJob!.orderId) return o;
        targetUserId = String(o.userId || '');
        return {
          ...o,
          status: 'Delivered',
          deliveryStatus: 'Delivered',
          updatedAt: new Date().toISOString(),
        };
      });
    }

    await storePersistence.writeState({
      ...state,
      orders: nextOrders,
      deliveryJobs: ack.jobs,
      deliveryLogs: ack.logs,
    }, state);

    if (ack.orderFullyDelivered && targetUserId) {
      await storePersistence.pushNotification({
        userId: targetUserId,
        title: 'In-Game Delivery Complete!',
        message: `${ack.updatedJob.productName} has been delivered to ${ack.updatedJob.minecraftUsername} on play.volex.indevs.in.`,
        category: 'delivery',
        linkUrl: '/account',
      });
    }

    res.json({
      ok: true,
      job: ack.updatedJob,
      orderFullyDelivered: ack.orderFullyDelivered,
    });
  }));

  const actorOf = (req: express.Request) => {
    const user = (req as AuthenticatedRequest).user;
    return user?.email || user?.uid || 'admin';
  };

  // Protected Admin Management API (/api/admin/*)
  app.get('/api/admin/overview', requireAdmin, asyncRoute(async (_req, res) => {
    const state = await storePersistence.readState();
    res.json({
      orders: state.orders,
      users: state.users,
      supportTickets: state.supportTickets,
      activityLogs: state.activityLogs || [],
      websitePublished: state.websitePublished || null,
      websiteDraft: state.websiteDraft || state.websitePublished || null,
      websiteVersions: state.websiteVersions || [],
      coupons: state.coupons || [],
      deliveryJobs: state.deliveryJobs || [],
      deliveryLogs: state.deliveryLogs || [],
      refundRequests: state.refundRequests || [],
      announcements: state.announcements || [],
      serverEvents: state.serverEvents || [],
      storeSettings: state.storeSettings || DEFAULT_RUNTIME_SETTINGS,
      integrationStatus: await buildIntegrationStatus(),
      publicStore: await storePersistence.getPublicPayload(),
    });
  }));

  app.get('/api/admin/activity-logs', requireAdmin, asyncRoute(async (_req, res) => {
    const state = await storePersistence.readState();
    res.json({ logs: state.activityLogs || [] });
  }));

  // Website Editor Draft / Publish / Discard / Versions
  app.get('/api/admin/website', requireAdmin, asyncRoute(async (_req, res) => {
    const state = await storePersistence.readState();
    res.json({
      published: state.websitePublished || null,
      draft: state.websiteDraft || state.websitePublished || null,
      versions: state.websiteVersions || [],
    });
  }));

  app.put('/api/admin/website/draft', requireAdmin, asyncRoute(async (req, res) => {
    const draftPayload = (req.body || {}) as Record<string, unknown>;
    const updated = await storePersistence.saveWebsiteDraft(draftPayload);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WEBSITE_DRAFT_SAVED',
      target: 'Website Editor',
      details: 'Saved Website Editor draft without publishing live',
    });
    res.json({
      ok: true,
      draft: updated.websiteDraft,
      published: updated.websitePublished || null,
      versions: updated.websiteVersions || [],
    });
  }));

  app.post('/api/admin/website/publish', requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    const override = body && Object.keys(body).length > 0 ? body : undefined;
    const updated = await storePersistence.publishWebsiteDraft(override, actorOf(req));
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WEBSITE_PUBLISHED',
      target: 'Website Editor',
      details: 'Published Website Editor configuration to live public store',
    });
    res.json({
      ok: true,
      published: updated.websitePublished,
      draft: updated.websiteDraft,
      siteConfig: updated.siteConfig,
      versions: updated.websiteVersions || [],
    });
  }));

  app.post('/api/admin/website/versions/:id/restore', requireAdmin, asyncRoute(async (req, res) => {
    const updated = await storePersistence.restoreWebsiteVersion(req.params.id);
    if (!updated) {
      res.status(404).json({ error: 'Version snapshot not found.' });
      return;
    }
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WEBSITE_VERSION_RESTORED',
      target: req.params.id,
      details: `Loaded historical snapshot ${req.params.id} into Website Editor draft`,
    });
    res.json({
      ok: true,
      draft: updated.websiteDraft,
      versions: updated.websiteVersions || [],
    });
  }));

  app.post('/api/admin/website/discard', requireAdmin, asyncRoute(async (req, res) => {
    const updated = await storePersistence.discardWebsiteDraft();
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WEBSITE_DRAFT_DISCARDED',
      target: 'Website Editor',
      details: 'Reverted unpublished draft changes back to live configuration',
    });
    res.json({
      ok: true,
      draft: updated.websiteDraft || null,
      published: updated.websitePublished || null,
    });
  }));

  app.put('/api/admin/products/:id', requireAdmin, asyncRoute(async (req, res) => {
    const rawBody = (req.body || {}) as Record<string, unknown>;
    const item: Record<string, unknown> = {
      ...rawBody,
      id: req.params.id,
    };
    if (Array.isArray(rawBody.deliveryCommands)) {
      const normalizedCmds = normalizeStoreBridgeCommandList(
        rawBody.deliveryCommands,
        MAX_COMMANDS_PER_PRODUCT
      );
      if (normalizedCmds.length > 0) {
        item.deliveryCommands = normalizedCmds;
      } else {
        delete item.deliveryCommands;
      }
    }
    const verifiedItem = await storePersistence.upsertCollectionItem('products', item, 'id', true);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PRODUCT_SAVED',
      target: String(item.name || req.params.id),
      details: `Saved product (${req.params.id})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.delete('/api/admin/products/:id', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.deleteCollectionItem('products', req.params.id);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PRODUCT_DELETED',
      target: req.params.id,
      details: `Deleted product ${req.params.id}`,
    });
    res.json({ ok: true });
  }));

  app.put('/api/admin/categories/:id', requireAdmin, asyncRoute(async (req, res) => {
    const item: Record<string, unknown> = {
      ...(req.body as Record<string, unknown>),
      id: req.params.id,
    };
    const verifiedItem = await storePersistence.upsertCollectionItem('categories', item, 'id');
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'CATEGORY_SAVED',
      target: String(item.name || req.params.id),
      details: `Saved category (${req.params.id})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.delete('/api/admin/categories/:id', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.deleteCollectionItem('categories', req.params.id);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'CATEGORY_DELETED',
      target: req.params.id,
      details: `Deleted category ${req.params.id}`,
    });
    res.json({ ok: true });
  }));

  // Coupons CRUD
  app.put('/api/admin/coupons/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body as Partial<CouponItem>;
    const code = String(body.code || req.params.id).trim().toUpperCase();
    const coupon: CouponItem = {
      id: req.params.id,
      code,
      description: String(body.description || `${code} discount`),
      discountType: body.discountType === 'fixed' ? 'fixed' : 'percent',
      discountValue: Math.max(1, Number(body.discountValue || 10)),
      minOrderInr: Math.max(0, Number(body.minOrderInr || 0)),
      ...(body.maxDiscountInr ? { maxDiscountInr: Math.max(1, Number(body.maxDiscountInr)) } : {}),
      maxUses: Math.max(0, Number(body.maxUses || 100)),
      usedCount: Math.max(0, Number(body.usedCount || 0)),
      ...(body.expiresAt ? { expiresAt: String(body.expiresAt) } : {}),
      active: body.active !== false,
      updatedAt: new Date().toISOString(),
    };
    const state = await storePersistence.readState();
    const list = [...(state.coupons || [])];
    const idx = list.findIndex((c) => c.id === coupon.id);
    if (idx >= 0) list[idx] = coupon;
    else list.unshift(coupon);
    await storePersistence.writeState({ ...state, coupons: list }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'COUPON_SAVED',
      target: coupon.code,
      details: `Saved promo code ${coupon.code} (${coupon.discountValue}${coupon.discountType === 'percent' ? '%' : ' INR'})`,
    });
    res.json({ ok: true, coupon, coupons: list });
  }));

  app.delete('/api/admin/coupons/:id', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const next = (state.coupons || []).filter((c) => c.id !== req.params.id);
    await storePersistence.writeState({ ...state, coupons: next }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'COUPON_DELETED',
      target: req.params.id,
      details: `Deleted promo code ${req.params.id}`,
    });
    res.json({ ok: true, coupons: next });
  }));

  // Announcements & Server Events CRUD
  app.put('/api/admin/announcements/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body as Partial<AnnouncementItem>;
    const now = new Date().toISOString();
    const state = await storePersistence.readState();
    const list = [...(state.announcements || [])];
    const existing = list.find((a) => a.id === req.params.id);
    const item: AnnouncementItem = {
      id: req.params.id,
      title: String(body.title || 'Announcement'),
      tag: (body.tag as AnnouncementItem['tag']) || 'Update',
      summary: String(body.summary || ''),
      content: String(body.content || ''),
      ...(body.imageUrl ? { imageUrl: String(body.imageUrl) } : {}),
      pinned: Boolean(body.pinned),
      published: body.published !== false,
      createdAt: existing?.createdAt || body.createdAt || now,
      updatedAt: now,
    };
    const idx = list.findIndex((a) => a.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.unshift(item);
    await storePersistence.writeState({ ...state, announcements: list }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'ANNOUNCEMENT_SAVED',
      target: item.title,
      details: `Saved announcement (${item.tag})`,
    });
    res.json({ ok: true, item, announcements: list });
  }));

  app.delete('/api/admin/announcements/:id', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const next = (state.announcements || []).filter((a) => a.id !== req.params.id);
    await storePersistence.writeState({ ...state, announcements: next }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'ANNOUNCEMENT_DELETED',
      target: req.params.id,
      details: `Removed announcement ${req.params.id}`,
    });
    res.json({ ok: true, announcements: next });
  }));

  app.put('/api/admin/events/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body as Partial<ServerEventItem>;
    const state = await storePersistence.readState();
    const list = [...(state.serverEvents || [])];
    const item: ServerEventItem = {
      id: req.params.id,
      title: String(body.title || 'Server Event'),
      category: (body.category as ServerEventItem['category']) || 'Tournament',
      startsAt: String(body.startsAt || new Date().toISOString()),
      ...(body.endsAt ? { endsAt: String(body.endsAt) } : {}),
      rewardSummary: String(body.rewardSummary || ''),
      description: String(body.description || ''),
      ...(body.bannerUrl ? { bannerUrl: String(body.bannerUrl) } : {}),
      active: body.active !== false,
    };
    const idx = list.findIndex((e) => e.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.unshift(item);
    await storePersistence.writeState({ ...state, serverEvents: list }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'EVENT_SAVED',
      target: item.title,
      details: `Saved server event (${item.category})`,
    });
    res.json({ ok: true, item, serverEvents: list });
  }));

  app.delete('/api/admin/events/:id', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const next = (state.serverEvents || []).filter((e) => e.id !== req.params.id);
    await storePersistence.writeState({ ...state, serverEvents: next }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'EVENT_DELETED',
      target: req.params.id,
      details: `Removed event ${req.params.id}`,
    });
    res.json({ ok: true, serverEvents: next });
  }));

  app.put('/api/admin/payment-methods/:id', requireAdmin, asyncRoute(async (req, res) => {
    const idLower = String(req.params.id || '').toLowerCase();
    const nameLower = String((req.body as { name?: unknown })?.name || '').toLowerCase();
    if (
      idLower.includes('upi') ||
      idLower.includes('fampay') ||
      nameLower.includes('upi') ||
      nameLower.includes('fampay')
    ) {
      res.status(400).json({ error: 'UPI and FamPay payment methods are disabled on this store.' });
      return;
    }
    const item: Record<string, unknown> = {
      ...(req.body as Record<string, unknown>),
      id: req.params.id,
    };
    const verifiedItem = await storePersistence.upsertCollectionItem('paymentMethods', item, 'id');
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PAYMENT_METHOD_UPDATED',
      target: String(item.name || req.params.id),
      details: `Updated gateway (${Boolean(item.enabled) ? 'enabled' : 'disabled'})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.put('/api/admin/site-config', requireAdmin, asyncRoute(async (req, res) => {
    const incoming = (req.body || {}) as Record<string, unknown>;
    const payload = { ...incoming, updatedAt: new Date().toISOString() };
    const verifiedSiteConfig = await storePersistence.saveSingletonWithReadBack(
      'siteConfig',
      'main',
      payload,
      true
    );
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'SERVER_SETTINGS_SAVED',
      target: 'Server Settings',
      details: `Updated server IP ${String(verifiedSiteConfig.serverIp || '')}`,
    });
    res.json({ ok: true, siteConfig: verifiedSiteConfig });
  }));

  app.put('/api/admin/store-settings', requireAdmin, asyncRoute(async (req, res) => {
    const body = req.body as Partial<StoreRuntimeSettings>;
    const existingDoc = (await storePersistence.readSingletonDoc(
      'storeSettings',
      'main'
    )) as Partial<StoreRuntimeSettings> | null;
    const current: StoreRuntimeSettings = {
      ...DEFAULT_RUNTIME_SETTINGS,
      ...(existingDoc || {}),
    };
    const next: StoreRuntimeSettings & { updatedAt: string } = {
      nprPerInrRate:
        typeof body.nprPerInrRate === 'number' && body.nprPerInrRate > 0.1
          ? Math.round(body.nprPerInrRate * 100) / 100
          : current.nprPerInrRate,
      maintenanceMode:
        body.maintenanceMode !== undefined ? Boolean(body.maintenanceMode) : current.maintenanceMode,
      maintenanceMessage:
        body.maintenanceMessage !== undefined
          ? String(body.maintenanceMessage).slice(0, 400)
          : current.maintenanceMessage,
      communityGoalLabel:
        body.communityGoalLabel !== undefined
          ? String(body.communityGoalLabel).slice(0, 120)
          : current.communityGoalLabel,
      communityGoalPercent:
        typeof body.communityGoalPercent === 'number'
          ? Math.max(0, Math.min(100, Math.round(body.communityGoalPercent)))
          : current.communityGoalPercent,
      autoQueueOnApprove:
        body.autoQueueOnApprove !== undefined
          ? Boolean(body.autoQueueOnApprove)
          : current.autoQueueOnApprove,
      updatedAt: new Date().toISOString(),
    };
    const verifiedSettings = await storePersistence.saveSingletonWithReadBack(
      'storeSettings',
      'main',
      next as unknown as Record<string, unknown>,
      true
    );
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STORE_SETTINGS_UPDATED',
      target: 'Runtime Settings',
      details: `NPR Rate: ${next.nprPerInrRate}, Maintenance: ${next.maintenanceMode ? 'ON' : 'OFF'}`,
    });
    res.json({ ok: true, storeSettings: verifiedSettings });
  }));

  app.patch('/api/admin/orders/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      status?: string;
      adminNotes?: string;
      rejectionReason?: string;
    };
    const state = await storePersistence.readState();
    const idx = state.orders.findIndex((o) => String(o.id || '') === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const prevOrder = state.orders[idx] as unknown as OrderItem;
    const nextStatus = body.status || prevOrder.status;
    const safeRejection =
      body.rejectionReason !== undefined
        ? String(body.rejectionReason).trim().slice(0, 240)
        : body.adminNotes !== undefined && (nextStatus === 'Rejected' || nextStatus === 'REJECTED')
          ? String(body.adminNotes).trim().slice(0, 240)
          : undefined;
    const updatedOrder: Record<string, unknown> = {
      ...state.orders[idx],
      ...(body.status ? { status: body.status } : {}),
      ...(body.adminNotes !== undefined ? { adminNotes: String(body.adminNotes).trim().slice(0, 400) } : {}),
      ...(safeRejection !== undefined ? { rejectionReason: safeRejection } : {}),
      updatedAt: new Date().toISOString(),
    };

    let nextJobs = state.deliveryJobs || [];
    let nextLogs = state.deliveryLogs || [];
    let nextStoreBridgeOrders = state.storebridge_orders || [];
    let queuedCount = 0;

    if (nextStatus === 'Approved') {
      if (state.storeSettings?.autoQueueOnApprove ?? true) {
        const queued = enqueueDeliveriesForOrder({
          order: updatedOrder as unknown as OrderItem,
          products: await catalogProducts(state),
          existingJobs: nextJobs,
          existingLogs: nextLogs,
        });
        nextJobs = queued.jobs;
        nextLogs = queued.logs;
        queuedCount = queued.createdCount;
        if (queuedCount > 0) {
          updatedOrder.deliveryStatus = 'Queued';
        }
      }

      // Transition existing AWAITING_VERIFICATION StoreBridge order -> PENDING, or enqueue if missing
      const approvedSb = approveStoreBridgeOrder({
        orders: nextStoreBridgeOrders,
        idOrTransactionUuid: String(updatedOrder.id || prevOrder.id),
      });
      if (approvedSb.ok) {
        nextStoreBridgeOrders = approvedSb.orders;
      } else {
        try {
          const commands =
            Array.isArray(updatedOrder.commands) && updatedOrder.commands.length > 0
              ? normalizeStoreBridgeCommandList(updatedOrder.commands)
              : buildCommandsForOrderItems({
                  order: updatedOrder as unknown as OrderItem,
                  products: await catalogProducts(state),
                });
          const sbResult = enqueueStoreBridgeOrder({
            orders: nextStoreBridgeOrders,
            id: String(updatedOrder.id || prevOrder.id),
            transactionId:
              typeof updatedOrder.transaction_id === 'string'
                ? updatedOrder.transaction_id
                : typeof updatedOrder.transactionRef === 'string'
                  ? updatedOrder.transactionRef
                  : null,
            player: String(updatedOrder.minecraftUsername || prevOrder.minecraftUsername),
            userId: prevOrder.userId || null,
            productId: String(updatedOrder.productId || prevOrder.productId || 'custom'),
            amountNpr:
              typeof updatedOrder.amountNpr === 'number' ? updatedOrder.amountNpr : undefined,
            commands,
            status: 'PENDING',
          });
          nextStoreBridgeOrders = sbResult.orders;
        } catch (err) {
          console.warn(
            `[StoreBridge] Could not queue approved order ${prevOrder.id}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
      updatedOrder.deliveryStatus = updatedOrder.deliveryStatus || 'Queued';
    } else if (nextStatus === 'Rejected' || nextStatus === 'REJECTED') {
      const rejSb = rejectStoreBridgeOrder({
        orders: nextStoreBridgeOrders,
        idOrTransactionUuid: String(updatedOrder.id || prevOrder.id),
        reason: safeRejection || 'Payment verification rejected by admin.',
      });
      if (rejSb.ok) {
        nextStoreBridgeOrders = rejSb.orders;
      }
    }

    state.orders[idx] = updatedOrder;
    state.deliveryJobs = nextJobs;
    state.deliveryLogs = nextLogs;
    state.storebridge_orders = nextStoreBridgeOrders;
    await storePersistence.writeState(state);

    if (prevOrder.userId && body.status && body.status !== prevOrder.status) {
      const isRejected = body.status === 'Rejected' || body.status === 'REJECTED';
      await storePersistence.pushNotification({
        userId: prevOrder.userId,
        title: isRejected
          ? 'Payment Verification Rejected'
          : body.status === 'Approved'
            ? 'Payment Approved — Queued for Delivery'
            : `Order ${body.status}`,
        message: isRejected
          ? `Order ${prevOrder.id} (${prevOrder.productName}) was rejected.${safeRejection ? ` Reason: ${safeRejection}` : ''}`
          : `Order ${prevOrder.id} (${prevOrder.productName}) is now ${body.status}.${body.status === 'Approved' ? ' Your items are queued for automatic in-game delivery.' : ''}`,
        category: body.status === 'Delivered' ? 'delivery' : 'payment',
        linkUrl: '/orders',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action:
        nextStatus === 'Approved'
          ? 'PAYMENT_APPROVED_QUEUED'
          : nextStatus === 'Rejected' || nextStatus === 'REJECTED'
            ? 'PAYMENT_REJECTED'
            : 'ORDER_STATUS_UPDATED',
      target: req.params.id,
      details: `Marked order ${req.params.id} as ${nextStatus}${safeRejection ? ` (${safeRejection})` : ''}${queuedCount > 0 ? ` & queued ${queuedCount} delivery job(s)` : ''}`,
    });
    res.json({
      ok: true,
      order: updatedOrder,
      deliveryJobs: nextJobs,
      deliveryLogs: nextLogs,
      storebridgeStatus: nextStoreBridgeOrders.find((o) => o.id === req.params.id)?.status || null,
    });
  }));

  app.post('/api/admin/orders/:id/verify', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const idx = state.orders.findIndex((o) => String(o.id || '') === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const prevOrder = state.orders[idx] as unknown as OrderItem;
    const note =
      typeof req.body?.adminNotes === 'string' && req.body.adminNotes.trim()
        ? req.body.adminNotes.trim().slice(0, 400)
        : 'eSewa QR payment verified — queued for StoreBridge delivery.';
    const updatedOrder: Record<string, unknown> = {
      ...state.orders[idx],
      status: 'Approved',
      deliveryStatus: 'Queued',
      adminNotes: note,
      updatedAt: new Date().toISOString(),
    };

    let nextJobs = state.deliveryJobs || [];
    let nextLogs = state.deliveryLogs || [];
    let nextStoreBridgeOrders = state.storebridge_orders || [];
    const queued = enqueueDeliveriesForOrder({
      order: updatedOrder as unknown as OrderItem,
      products: await catalogProducts(state),
      existingJobs: nextJobs,
      existingLogs: nextLogs,
    });
    nextJobs = queued.jobs;
    nextLogs = queued.logs;

    const approvedSb = approveStoreBridgeOrder({
      orders: nextStoreBridgeOrders,
      idOrTransactionUuid: prevOrder.id,
    });
    if (approvedSb.ok) {
      nextStoreBridgeOrders = approvedSb.orders;
    } else {
      const commands =
        Array.isArray(updatedOrder.commands) && updatedOrder.commands.length > 0
          ? normalizeStoreBridgeCommandList(updatedOrder.commands)
          : buildCommandsForOrderItems({
              order: updatedOrder as unknown as OrderItem,
              products: await catalogProducts(state),
            });
      nextStoreBridgeOrders = enqueueStoreBridgeOrder({
        orders: nextStoreBridgeOrders,
        id: prevOrder.id,
        transactionId:
          typeof updatedOrder.transaction_id === 'string'
            ? updatedOrder.transaction_id
            : typeof updatedOrder.transactionRef === 'string'
              ? updatedOrder.transactionRef
              : null,
        player: prevOrder.minecraftUsername,
        userId: prevOrder.userId || null,
        productId: prevOrder.productId || 'custom',
        amountNpr: typeof updatedOrder.amountNpr === 'number' ? updatedOrder.amountNpr : undefined,
        commands,
        status: 'PENDING',
      }).orders;
    }

    state.orders[idx] = updatedOrder;
    state.deliveryJobs = nextJobs;
    state.deliveryLogs = nextLogs;
    state.storebridge_orders = nextStoreBridgeOrders;
    await storePersistence.writeState(state);

    if (prevOrder.userId) {
      await storePersistence.pushNotification({
        userId: prevOrder.userId,
        title: 'Payment Approved — Queued for Delivery',
        message: `Order ${prevOrder.id} (${prevOrder.productName}) was approved and queued for automatic in-game delivery.`,
        category: 'payment',
        linkUrl: '/orders',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PAYMENT_APPROVED_QUEUED',
      target: prevOrder.id,
      details: `Approved & queued ${prevOrder.minecraftUsername} · ${prevOrder.productName}`,
    });

    res.json({
      ok: true,
      order: updatedOrder,
      deliveryJobs: nextJobs,
      deliveryLogs: nextLogs,
      storebridgeStatus: 'PENDING',
    });
  }));

  app.post('/api/admin/orders/:id/reject', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const idx = state.orders.findIndex((o) => String(o.id || '') === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const prevOrder = state.orders[idx] as unknown as OrderItem;
    const rawReason =
      typeof req.body?.reason === 'string'
        ? req.body.reason.trim()
        : typeof req.body?.adminNotes === 'string'
          ? req.body.adminNotes.trim()
          : '';
    const safeReason = rawReason
      ? rawReason.slice(0, 240)
      : 'Payment screenshot or transaction ID could not be verified.';

    const updatedOrder: Record<string, unknown> = {
      ...state.orders[idx],
      status: 'REJECTED',
      rejectionReason: safeReason,
      adminNotes: safeReason,
      updatedAt: new Date().toISOString(),
    };

    const rejSb = rejectStoreBridgeOrder({
      orders: state.storebridge_orders || [],
      idOrTransactionUuid: prevOrder.id,
      reason: safeReason,
    });

    state.orders[idx] = updatedOrder;
    state.storebridge_orders = rejSb.ok ? rejSb.orders : state.storebridge_orders || [];
    await storePersistence.writeState(state);

    if (prevOrder.userId) {
      await storePersistence.pushNotification({
        userId: prevOrder.userId,
        title: 'Payment Verification Rejected',
        message: `Order ${prevOrder.id} (${prevOrder.productName}) was rejected. Reason: ${safeReason}`,
        category: 'payment',
        linkUrl: '/orders',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PAYMENT_REJECTED',
      target: prevOrder.id,
      details: `Rejected ${prevOrder.minecraftUsername} · ${prevOrder.productName} (${safeReason})`,
    });

    res.json({
      ok: true,
      order: updatedOrder,
      storebridgeStatus: rejSb.ok ? 'REJECTED' : null,
    });
  }));

  // Delivery Queue Admin Actions
  app.post('/api/admin/orders/:id/enqueue-delivery', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const order = state.orders.find((o) => String(o.id || '') === req.params.id) as unknown as
      | OrderItem
      | undefined;
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const enqueued = enqueueDeliveriesForOrder({
      order,
      products: await catalogProducts(state),
      existingJobs: state.deliveryJobs || [],
      existingLogs: state.deliveryLogs || [],
    });
    await storePersistence.writeState({
      ...state,
      deliveryJobs: enqueued.jobs,
      deliveryLogs: enqueued.logs,
    }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'DELIVERY_QUEUED',
      target: order.id,
      details: `Queued ${enqueued.createdCount} delivery job(s) for ${order.minecraftUsername}`,
    });
    res.json({
      ok: true,
      createdCount: enqueued.createdCount,
      deliveryJobs: enqueued.jobs,
      deliveryLogs: enqueued.logs,
    });
  }));

  app.post('/api/admin/deliveries/:jobId/mark-delivered', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const ack = applyDeliveryAcknowledgement({
      jobs: state.deliveryJobs || [],
      logs: state.deliveryLogs || [],
      jobId: req.params.jobId,
      success: true,
      channel: 'manual',
      message: `Manually confirmed delivered by ${actorOf(req)}`,
    });
    if (!ack.updatedJob) {
      res.status(404).json({ error: 'Delivery job not found.' });
      return;
    }

    let nextOrders = [...state.orders];
    let targetUid = '';
    if (ack.orderFullyDelivered) {
      nextOrders = nextOrders.map((o) => {
        if (String(o.id || '') !== ack.updatedJob!.orderId) return o;
        targetUid = String(o.userId || '');
        return {
          ...o,
          status: 'Delivered',
          deliveryStatus: 'Delivered',
          updatedAt: new Date().toISOString(),
        };
      });
    }

    await storePersistence.writeState({
      ...state,
      orders: nextOrders,
      deliveryJobs: ack.jobs,
      deliveryLogs: ack.logs,
    }, state);

    if (ack.orderFullyDelivered && targetUid) {
      await storePersistence.pushNotification({
        userId: targetUid,
        title: 'Items Delivered In-Game',
        message: `${ack.updatedJob.productName} has been fulfilled for ${ack.updatedJob.minecraftUsername}.`,
        category: 'delivery',
        linkUrl: '/account',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'DELIVERY_MANUAL_COMPLETE',
      target: ack.updatedJob.orderId,
      details: `Manually marked ${ack.updatedJob.productName} delivered to ${ack.updatedJob.minecraftUsername}`,
    });

    res.json({
      ok: true,
      deliveryJobs: ack.jobs,
      deliveryLogs: ack.logs,
      orders: nextOrders,
    });
  }));

  app.post('/api/admin/deliveries/:jobId/retry', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const jobs = [...(state.deliveryJobs || [])];
    const idx = jobs.findIndex((j) => j.id === req.params.jobId);
    if (idx === -1) {
      res.status(404).json({ error: 'Delivery job not found.' });
      return;
    }
    const now = new Date().toISOString();
    jobs[idx] = {
      ...jobs[idx],
      status: 'Queued',
      attempts: 0,
      lastError: undefined,
      updatedAt: now,
    };
    const logs = [
      {
        id: `dlog_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        jobId: jobs[idx].id,
        orderId: jobs[idx].orderId,
        minecraftUsername: jobs[idx].minecraftUsername,
        productName: jobs[idx].productName,
        commands: jobs[idx].commands,
        outcome: 'queued' as const,
        channel: 'manual' as const,
        message: `Re-queued for plugin delivery by ${actorOf(req)}`,
        createdAt: now,
      },
      ...(state.deliveryLogs || []),
    ].slice(0, 500);
    await storePersistence.writeState({ ...state, deliveryJobs: jobs, deliveryLogs: logs }, state);
    res.json({ ok: true, deliveryJobs: jobs, deliveryLogs: logs });
  }));

  // Refund Requests Approval / Rejection
  app.patch('/api/admin/refunds/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { decision?: 'Approved' | 'Rejected'; adminNote?: string };
    if (body.decision !== 'Approved' && body.decision !== 'Rejected') {
      res.status(400).json({ error: 'decision must be Approved or Rejected.' });
      return;
    }
    const state = await storePersistence.readState();
    const list = [...(state.refundRequests || [])];
    const rIdx = list.findIndex((r) => r.id === req.params.id);
    if (rIdx === -1) {
      res.status(404).json({ error: 'Refund request not found.' });
      return;
    }
    const now = new Date().toISOString();
    const updatedRefund: RefundRequestItem = {
      ...list[rIdx],
      status: body.decision,
      adminNote: body.adminNote ? String(body.adminNote).slice(0, 300) : undefined,
      updatedAt: now,
    };
    list[rIdx] = updatedRefund;

    const nextOrders = state.orders.map((o) =>
      String(o.id || '') === updatedRefund.orderId
        ? {
            ...o,
            refundStatus: body.decision,
            ...(body.decision === 'Approved' ? { status: 'Rejected' } : {}),
            updatedAt: now,
          }
        : o
    );

    await storePersistence.writeState({
      ...state,
      refundRequests: list,
      orders: nextOrders,
    }, state);

    await storePersistence.pushNotification({
      userId: updatedRefund.userId,
      title: `Refund ${body.decision}`,
      message: `Your refund request for order ${updatedRefund.orderId} was ${body.decision.toLowerCase()}.${updatedRefund.adminNote ? ` Note: ${updatedRefund.adminNote}` : ''}`,
      category: 'payment',
      linkUrl: '/account',
    });

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: `REFUND_${body.decision.toUpperCase()}`,
      target: updatedRefund.orderId,
      details: `${body.decision} refund for ${updatedRefund.minecraftUsername} (₹${updatedRefund.amountInr} INR)`,
    });

    res.json({
      ok: true,
      refundRequests: list,
      orders: nextOrders,
    });
  }));

  // Server Integration & Secrets Management
  app.get('/api/admin/integration', requireAdmin, asyncRoute(async (_req, res) => {
    res.json(await buildIntegrationStatus());
  }));

  app.post('/api/admin/integration/rotate-key', requireAdmin, asyncRoute(async (req, res) => {
    const rotated = await secretsManager.rotatePluginKey();
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'PLUGIN_KEY_ROTATED',
      target: 'Paper 1.21.6 Bridge',
      details: 'Generated fresh X-Volex-Plugin-Key for Minecraft companion plugin',
    });
    res.json({
      ok: true,
      newPlaintextKey: rotated.newPlaintextKey,
      integrationStatus: await buildIntegrationStatus(),
    });
  }));

  app.put('/api/admin/integration/rcon', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { host?: string; port?: number; password?: string };
    await secretsManager.updateRconConfig(body);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'RCON_SETTINGS_UPDATED',
      target: 'Server Bridge',
      details: 'Updated RCON endpoint configuration',
    });
    res.json({ ok: true, integrationStatus: await buildIntegrationStatus() });
  }));

  // ========================================================================
  // Admin StoreBridge ("Minecraft Server") Management API
  // ========================================================================
  app.get('/api/admin/storebridge/status', requireAdmin, asyncRoute(async (_req, res) => {
    res.json(await buildStoreBridgeStatus());
  }));

  app.post('/api/admin/storebridge/pairing-code', requireAdmin, asyncRoute(async (req, res) => {
    await secretsManager.regeneratePairingCode();
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STOREBRIDGE_PAIRING_ROTATED',
      target: 'StoreBridge Plugin',
      details: 'Generated a fresh secret PAIRING_CODE for X-Pairing-Code authentication',
    });
    res.json({ ok: true, ...(await buildStoreBridgeStatus()) });
  }));

  app.patch('/api/admin/storebridge/settings', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { autoQueueOnUnverifiedOrder?: boolean };
    const state = await storePersistence.readState();
    const nextMeta = {
      ...DEFAULT_STOREBRIDGE_META,
      ...(state.storebridgeMeta || {}),
      ...(body.autoQueueOnUnverifiedOrder !== undefined
        ? { autoQueueOnUnverifiedOrder: Boolean(body.autoQueueOnUnverifiedOrder) }
        : {}),
    };
    await storePersistence.writeState({ ...state, storebridgeMeta: nextMeta }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STOREBRIDGE_SETTINGS_UPDATED',
      target: 'StoreBridge Plugin',
      details: `Auto-queue unverified checkout orders: ${nextMeta.autoQueueOnUnverifiedOrder ? 'ON' : 'OFF'}`,
    });
    res.json({ ok: true, ...(await buildStoreBridgeStatus()) });
  }));

  app.post('/api/admin/storebridge/test-order', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      player?: string;
      productId?: string;
      commands?: string[] | string;
    };
    const playerCheck = validateMinecraftUsername(String(body.player || ''));
    if (!playerCheck.valid) {
      res.status(400).json({ error: playerCheck.error || 'Enter a valid Minecraft username.' });
      return;
    }

    const state = await storePersistence.readState();
    const products = await catalogProducts(state);
    const selectedProd = body.productId
      ? products.find((p) => p.id === body.productId)
      : undefined;

    const rawCmds = body.commands
      ? normalizeStoreBridgeCommandList(body.commands, 24)
      : selectedProd
        ? buildCommandsForOrderItems({
            order: { productId: selectedProd.id, productName: selectedProd.name },
            products,
          })
        : ['say StoreBridge test order received for %player%'];

    if (rawCmds.length === 0) {
      res.status(400).json({ error: 'Provide at least one command to execute.' });
      return;
    }

    const orderId = `ord_test_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const result = enqueueStoreBridgeOrder({
      orders: state.storebridge_orders || [],
      id: orderId,
      player: playerCheck.cleaned,
      productId: selectedProd?.id || 'test-order',
      commands: rawCmds,
    });

    await storePersistence.writeState({
      ...state,
      storebridge_orders: result.orders,
    }, state);

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STOREBRIDGE_TEST_ORDER',
      target: result.order.id,
      details: `Queued test order for ${result.order.player} (${result.order.commands.length} command(s))`,
    });

    res.status(200).json({
      ok: true,
      order: result.order,
      ...(await buildStoreBridgeStatus()),
    });
  }));

  app.delete('/api/admin/storebridge/orders/:id', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const nextOrders = (state.storebridge_orders || []).filter((o) => o.id !== req.params.id);
    await storePersistence.writeState({ ...state, storebridge_orders: nextOrders }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STOREBRIDGE_ORDER_DELETED',
      target: req.params.id,
      details: `Removed StoreBridge queue order ${req.params.id}`,
    });
    res.json({ ok: true, ...(await buildStoreBridgeStatus()) });
  }));

  app.delete('/api/admin/storebridge/linked-accounts/:id', requireAdmin, asyncRoute(async (req, res) => {
    const state = await storePersistence.readState();
    const target = (state.linked_accounts || []).find((a) => a.id === req.params.id);
    const nextLinks = (state.linked_accounts || []).filter((a) => a.id !== req.params.id);
    await storePersistence.writeState({ ...state, linked_accounts: nextLinks }, state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STOREBRIDGE_ACCOUNT_UNLINKED',
      target: target?.minecraft_username || req.params.id,
      details: `Unlinked Minecraft account ${target?.minecraft_username || req.params.id}`,
    });
    res.json({ ok: true, ...(await buildStoreBridgeStatus()) });
  }));

  // ========================================================================
  // Admin eSewa (Nepal) Gateway Configuration & Orders API
  // ========================================================================
  app.get('/api/admin/esewa/config', requireAdmin, asyncRoute(async (_req, res) => {
    res.json(await buildEsewaAdminStatus());
  }));

  app.post('/api/admin/esewa/config', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as {
      merchantCode?: string;
      secretKey?: string;
      mode?: string;
    };
    const merchantCode = typeof body.merchantCode === 'string' ? body.merchantCode.trim() : undefined;
    const secretKey = typeof body.secretKey === 'string' ? body.secretKey.trim() : undefined;
    const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : undefined;
    if (rawMode !== undefined && rawMode !== '' && rawMode !== 'sandbox' && rawMode !== 'production') {
      res.status(400).json({ error: 'Invalid eSewa mode. Expected "sandbox" or "production".' });
      return;
    }
    const mode = rawMode ? normalizeEsewaMode(rawMode) : undefined;

    if (merchantCode !== undefined && merchantCode && !/^[a-zA-Z0-9_-]{2,80}$/.test(merchantCode)) {
      res.status(400).json({ error: 'Invalid eSewa merchant code format.' });
      return;
    }

    await secretsManager.updateEsewaConfig({
      merchantCode,
      secretKey,
      mode,
    });
    const status = await buildEsewaAdminStatus();
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'ESEWA_CONFIG_UPDATED',
      target: 'eSewa Gateway',
      details: `Updated eSewa v2 config (${status.mode} mode, configured: ${status.configured ? 'yes' : 'no'})`,
    });
    res.json({ ok: true, ...status });
  }));

  app.get('/api/admin/esewa/orders', requireAdmin, asyncRoute(async (_req, res) => {
    const state = await storePersistence.readState();
    const orders = (state.storebridge_orders || []).filter(
      (o) => Boolean(o.transaction_uuid) || typeof o.amount_npr === 'number'
    );
    res.json({ orders });
  }));

  // Database Backup & Restore
  app.get('/api/admin/backup', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'BACKUP_EXPORTED',
      target: 'Store Database',
      details: 'Exported full JSON snapshot of store state',
    });
    res.json(await storePersistence.exportBackupPayload());
  }));

  app.post('/api/admin/backup/restore', requireAdmin, asyncRoute(async (req, res) => {
    try {
      await storePersistence.importBackupPayload(req.body);
      await storePersistence.appendActivityLog({
        actorEmail: actorOf(req),
        action: 'BACKUP_RESTORED',
        target: 'Store Database',
        details: 'Restored store state from uploaded JSON backup',
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid backup payload.',
      });
    }
  }));

  app.patch('/api/admin/users/:uid/status', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { status?: 'Active' | 'Suspended' };
    if (body.status !== 'Active' && body.status !== 'Suspended') {
      res.status(400).json({ error: 'Status must be Active or Suspended.' });
      return;
    }
    const state = await storePersistence.readState();
    const idx = state.users.findIndex((u) => String(u.uid || '') === req.params.uid);
    if (idx === -1) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    state.users[idx] = {
      ...state.users[idx],
      status: body.status,
      updatedAt: new Date().toISOString(),
    };
    await storePersistence.writeState(state);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'USER_STATUS_CHANGED',
      target: String(state.users[idx].email || req.params.uid),
      details: `Set player account status to ${body.status}`,
    });
    res.json({ ok: true, user: state.users[idx] });
  }));

  app.put('/api/admin/staff/:id', requireAdmin, asyncRoute(async (req, res) => {
    const item: Record<string, unknown> = {
      ...(req.body as Record<string, unknown>),
      id: req.params.id,
    };
    const verifiedItem = await storePersistence.upsertCollectionItem('staff', item, 'id');
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STAFF_SAVED',
      target: String(item.name || req.params.id),
      details: `Saved staff profile (${String(item.role || '')})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.delete('/api/admin/staff/:id', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.deleteCollectionItem('staff', req.params.id);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'STAFF_DELETED',
      target: req.params.id,
      details: `Removed staff profile ${req.params.id}`,
    });
    res.json({ ok: true });
  }));

  app.put('/api/admin/wiki/:id', requireAdmin, asyncRoute(async (req, res) => {
    const item: Record<string, unknown> = {
      ...(req.body as Record<string, unknown>),
      id: req.params.id,
    };
    const verifiedItem = await storePersistence.upsertCollectionItem('wikiArticles', item, 'id');
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WIKI_SAVED',
      target: String(item.title || req.params.id),
      details: `Saved wiki guide (${req.params.id})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.delete('/api/admin/wiki/:id', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.deleteCollectionItem('wikiArticles', req.params.id);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'WIKI_DELETED',
      target: req.params.id,
      details: `Deleted wiki guide ${req.params.id}`,
    });
    res.json({ ok: true });
  }));

  app.put('/api/admin/rules/:id', requireAdmin, asyncRoute(async (req, res) => {
    const item: Record<string, unknown> = {
      ...(req.body as Record<string, unknown>),
      id: req.params.id,
    };
    const verifiedItem = await storePersistence.upsertCollectionItem('rules', item, 'id');
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'RULE_SAVED',
      target: String(item.title || req.params.id),
      details: `Saved server rule (${req.params.id})`,
    });
    res.json({ ok: true, item: verifiedItem || item });
  }));

  app.delete('/api/admin/rules/:id', requireAdmin, asyncRoute(async (req, res) => {
    await storePersistence.deleteCollectionItem('rules', req.params.id);
    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'RULE_DELETED',
      target: req.params.id,
      details: `Deleted server rule ${req.params.id}`,
    });
    res.json({ ok: true });
  }));

  app.patch('/api/admin/tickets/:id', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as { status?: string; adminReply?: string };
    const state = await storePersistence.readState();
    const idx = state.supportTickets.findIndex((t) => String(t.id || '') === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Ticket not found.' });
      return;
    }
    const existing = state.supportTickets[idx];
    state.supportTickets[idx] = {
      ...existing,
      ...(body.status ? { status: body.status } : {}),
      ...(body.adminReply !== undefined ? { adminReply: body.adminReply } : {}),
      updatedAt: new Date().toISOString(),
    };
    await storePersistence.writeState(state);

    if (typeof existing.userId === 'string' && existing.userId) {
      await storePersistence.pushNotification({
        userId: existing.userId,
        title: `Support Ticket Updated`,
        message: `Ticket "${String(existing.subject || existing.id)}" is now ${body.status || existing.status}.`,
        category: 'support',
        linkUrl: '/support',
      });
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'TICKET_UPDATED',
      target: req.params.id,
      details: `Updated ticket ${req.params.id} to ${body.status || state.supportTickets[idx].status}`,
    });
    res.json({ ok: true, ticket: state.supportTickets[idx] });
  }));

  app.post('/api/admin/seed-defaults', requireAdmin, asyncRoute(async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const state = await storePersistence.readState();
    const seeded: string[] = [];
    const skippedExisting: string[] = [];
    const nextState: PersistedStoreState = { ...state };

    if (!state.siteConfig && body.siteConfig && typeof body.siteConfig === 'object') {
      nextState.siteConfig = {
        ...(body.siteConfig as Record<string, unknown>),
        updatedAt: new Date().toISOString(),
      };
      seeded.push('siteConfig/main');
    } else if (state.siteConfig) {
      skippedExisting.push('siteConfig/main');
    }

    const colKeys = [
      'categories',
      'products',
      'paymentMethods',
      'staff',
      'wikiArticles',
      'rules',
    ] as const;
    for (const key of colKeys) {
      const existingList = state[key];
      const incoming = body[key];
      if ((!existingList || existingList.length === 0) && Array.isArray(incoming) && incoming.length > 0) {
        nextState[key] = incoming;
        seeded.push(key);
      } else if (existingList && existingList.length > 0) {
        skippedExisting.push(key);
      }
    }

    if (seeded.length > 0) {
      await storePersistence.writeState(nextState, state);
    }

    await storePersistence.appendActivityLog({
      actorEmail: actorOf(req),
      action: 'DEFAULTS_SYNCED',
      target: 'Catalog & Content',
      details:
        seeded.length > 0
          ? `Seeded missing Firestore data: ${seeded.join(', ')}; preserved: ${skippedExisting.join(', ') || 'none'}`
          : 'No missing data to seed; preserved all existing Firestore documents',
    });
    res.json({ ok: true, seeded, skippedExisting });
  }));

  // Explicit JSON 404 handler for unmatched /api/* routes so callers never get SPA HTML 200
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
      code: 'API_NOT_FOUND',
    });
  });

  // Express error middleware: returns clean JSON 503 for Firestore errors
  // without silently overwriting or falling back to default data.
  app.use('/api', (err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const dbErr = formatDatabaseError(err);
    const contextParts = [
      `${req.method} ${req.originalUrl || req.path}`,
      dbErr.operation ? `op=${dbErr.operation}` : '',
      dbErr.path ? `path=${dbErr.path}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    console.error(`[API Error] ${dbErr.code} (${contextParts}):`, dbErr.error);
    if (!res.headersSent) {
      res.status(dbErr.status).json({
        error: dbErr.error,
        code: dbErr.code,
        ...(dbErr.path ? { path: dbErr.path } : {}),
        ...(dbErr.operation ? { operation: dbErr.operation } : {}),
      });
    }
  });

  if (!IS_PROD) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`VOLEXMC server listening on http://0.0.0.0:${PORT}`);
    const optionalEnv = getOptionalIntegrationEnvStatus();
    if (!optionalEnv.anyConfigured) {
      console.info(
        '[Startup] Optional integrations not configured in env (eSewa, Minecraft plugin key, StoreBridge pairing code); skipping startup secrets sync.'
      );
      return;
    }
    // Non-blocking best-effort Firestore check when optional integrations are configured
    void secretsManager
      .readSecrets()
      .then(() => {
        console.log(
          `[Firestore] Connected to project=${firebaseConfig.projectId} database=${firebaseConfig.firestoreDatabaseId || '(default)'}`
        );
      })
      .catch((err) => {
        const dbErr = formatDatabaseError(err);
        console.warn(
          `[Firestore] Startup check warning (${dbErr.code}${dbErr.path ? ` @ ${dbErr.path}` : ''}): ${dbErr.error}`
        );
      });
  });

  httpServer.on('error', (err) => {
    console.error(`[Server] Failed to bind 0.0.0.0:${PORT}:`, err);
    process.exit(1);
  });
}

startServer().catch((err) => {
  console.error('Failed to start VOLEXMC server:', err);
  process.exit(1);
});
