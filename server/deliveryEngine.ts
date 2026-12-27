import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeliveryAttemptLog,
  DeliveryQueueJob,
  OrderItem,
  OrderLineItem,
  ProductItem,
} from '../src/types/store.ts';
import { buildDeliveryCommands } from '../src/utils/storeLogic.ts';
import { withFirestoreContext } from './firebaseAdmin.ts';

export interface ServerIntegrationSecrets {
  pluginApiKey: string;
  pairingCode: string;
  esewaMerchantCode: string;
  esewaSecretKey: string;
  esewaMode: 'sandbox' | 'production';
  rconHost: string;
  rconPort: number;
  rconPassword: string;
  updatedAt: string;
}

export function maskSecret(value: string, visibleTail = 4): string {
  const clean = String(value || '').trim();
  if (!clean) return 'Not configured';
  if (clean.length <= visibleTail + 2) return '*'.repeat(clean.length);
  return `${clean.slice(0, 4)}••••••••${clean.slice(-visibleTail)}`;
}

export function verifyTimingSafeKey(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected.trim(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

export function generatePairingCode(): string {
  return `sb_${crypto.randomBytes(16).toString('hex')}`;
}

export function createSecretsManager(dataDir?: string) {
  const resolvedDir = dataDir || path.resolve(process.cwd(), '.data');
  const secretsPath = path.join(resolvedDir, 'server-secrets.json');

  function ensureDir() {
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }
  }

  function readSecrets(): ServerIntegrationSecrets {
    ensureDir();
    if (!fs.existsSync(secretsPath)) {
      const envKey = (process.env.MINECRAFT_PLUGIN_API_KEY || '').trim();
      const envPairing = (process.env.PAIRING_CODE || '').trim();
      const envEsewaMerchant = (process.env.ESEWA_MERCHANT_CODE || '').trim();
      const envEsewaSecret = (process.env.ESEWA_SECRET_KEY || '').trim();
      const envEsewaMode = String(process.env.ESEWA_MODE || '').trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
      const generated: ServerIntegrationSecrets = {
        pluginApiKey: envKey || `vlx_live_${crypto.randomBytes(20).toString('hex')}`,
        pairingCode: envPairing || generatePairingCode(),
        esewaMerchantCode: envEsewaMerchant,
        esewaSecretKey: envEsewaSecret,
        esewaMode: envEsewaMode,
        rconHost: '',
        rconPort: 25575,
        rconPassword: '',
        updatedAt: new Date().toISOString(),
      };
      writeSecrets(generated);
      return generated;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as Partial<ServerIntegrationSecrets>;
      const envKey = (process.env.MINECRAFT_PLUGIN_API_KEY || '').trim();
      const envPairing = (process.env.PAIRING_CODE || '').trim();
      const envEsewaMerchant = (process.env.ESEWA_MERCHANT_CODE || '').trim();
      const envEsewaSecret = (process.env.ESEWA_SECRET_KEY || '').trim();
      const envEsewaModeRaw = String(process.env.ESEWA_MODE || '').trim().toLowerCase();
      const pairingCode =
        (typeof parsed.pairingCode === 'string' && parsed.pairingCode.trim()) ||
        envPairing ||
        generatePairingCode();
      const esewaMode: 'sandbox' | 'production' =
        envEsewaModeRaw === 'production' || envEsewaModeRaw === 'sandbox'
          ? envEsewaModeRaw
          : parsed.esewaMode === 'production'
            ? 'production'
            : 'sandbox';
      const next: ServerIntegrationSecrets = {
        pluginApiKey: envKey || parsed.pluginApiKey || `vlx_live_${crypto.randomBytes(20).toString('hex')}`,
        pairingCode,
        esewaMerchantCode:
          envEsewaMerchant || (typeof parsed.esewaMerchantCode === 'string' ? parsed.esewaMerchantCode.trim() : ''),
        esewaSecretKey:
          envEsewaSecret || (typeof parsed.esewaSecretKey === 'string' ? parsed.esewaSecretKey.trim() : ''),
        esewaMode,
        rconHost: typeof parsed.rconHost === 'string' ? parsed.rconHost : '',
        rconPort: typeof parsed.rconPort === 'number' && parsed.rconPort > 0 ? parsed.rconPort : 25575,
        rconPassword: typeof parsed.rconPassword === 'string' ? parsed.rconPassword : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      if (!parsed.pairingCode) {
        writeSecrets(next);
      }
      return next;
    } catch {
      const fallback: ServerIntegrationSecrets = {
        pluginApiKey: `vlx_live_${crypto.randomBytes(20).toString('hex')}`,
        pairingCode: (process.env.PAIRING_CODE || '').trim() || generatePairingCode(),
        esewaMerchantCode: (process.env.ESEWA_MERCHANT_CODE || '').trim(),
        esewaSecretKey: (process.env.ESEWA_SECRET_KEY || '').trim(),
        esewaMode: String(process.env.ESEWA_MODE || '').trim().toLowerCase() === 'production' ? 'production' : 'sandbox',
        rconHost: '',
        rconPort: 25575,
        rconPassword: '',
        updatedAt: new Date().toISOString(),
      };
      writeSecrets(fallback);
      return fallback;
    }
  }

  function writeSecrets(next: ServerIntegrationSecrets): ServerIntegrationSecrets {
    ensureDir();
    const payload: ServerIntegrationSecrets = {
      ...next,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${secretsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, secretsPath);
    return payload;
  }

  function rotatePluginKey(): { maskedKey: string; newPlaintextKey: string } {
    const current = readSecrets();
    const newPlaintextKey = `vlx_live_${crypto.randomBytes(20).toString('hex')}`;
    writeSecrets({ ...current, pluginApiKey: newPlaintextKey });
    return {
      maskedKey: maskSecret(newPlaintextKey, 6),
      newPlaintextKey,
    };
  }

  function regeneratePairingCode(): { pairingCode: string; maskedPairingCode: string } {
    const current = readSecrets();
    const pairingCode = generatePairingCode();
    writeSecrets({ ...current, pairingCode });
    return {
      pairingCode,
      maskedPairingCode: maskSecret(pairingCode, 6),
    };
  }

  function updateRconConfig(params: { host?: string; port?: number; password?: string }) {
    const current = readSecrets();
    const updated = writeSecrets({
      ...current,
      ...(params.host !== undefined ? { rconHost: params.host.trim().slice(0, 120) } : {}),
      ...(params.port !== undefined && Number.isFinite(params.port)
        ? { rconPort: Math.max(1, Math.min(65535, Math.round(params.port))) }
        : {}),
      ...(params.password !== undefined && params.password.trim().length > 0
        ? { rconPassword: params.password.trim() }
        : {}),
    });
    return {
      rconConfigured: Boolean(updated.rconHost && updated.rconPassword),
      rconHostMasked: updated.rconHost ? maskSecret(updated.rconHost, 4) : 'Not configured',
      rconPort: updated.rconPort,
    };
  }

  function updateEsewaConfig(params: {
    merchantCode?: string;
    secretKey?: string;
    mode?: 'sandbox' | 'production';
  }) {
    const current = readSecrets();
    const updated = writeSecrets({
      ...current,
      ...(params.merchantCode !== undefined
        ? { esewaMerchantCode: params.merchantCode.trim().slice(0, 80) }
        : {}),
      ...(params.secretKey !== undefined && params.secretKey.trim().length > 0
        ? { esewaSecretKey: params.secretKey.trim().slice(0, 256) }
        : {}),
      ...(params.mode !== undefined
        ? { esewaMode: params.mode === 'production' ? 'production' : 'sandbox' }
        : {}),
    });
    return {
      configured: Boolean(updated.esewaMerchantCode && updated.esewaSecretKey),
      merchantCode: updated.esewaMerchantCode,
      merchantCodeMasked: updated.esewaMerchantCode ? maskSecret(updated.esewaMerchantCode, 4) : 'Not configured',
      secretConfigured: Boolean(updated.esewaSecretKey),
      mode: updated.esewaMode,
    };
  }

  function getEsewaConfig() {
    const s = readSecrets();
    return {
      merchantCode: s.esewaMerchantCode,
      secretKey: s.esewaSecretKey,
      mode: s.esewaMode,
    };
  }

  return {
    readSecrets,
    rotatePluginKey,
    regeneratePairingCode,
    updateRconConfig,
    updateEsewaConfig,
    getEsewaConfig,
    verifyPluginKey: (provided: string | undefined) => verifyTimingSafeKey(provided, readSecrets().pluginApiKey),
    verifyPairingCode: (provided: string | undefined) => verifyTimingSafeKey(provided, readSecrets().pairingCode),
  };
}

export interface OptionalIntegrationEnvStatus {
  esewaConfigured: boolean;
  esewaModeValid: boolean;
  pluginKeyConfigured: boolean;
  pairingCodeConfigured: boolean;
  missingVars: string[];
  warnings: string[];
  anyConfigured: boolean;
}

export function getOptionalIntegrationEnvStatus(
  env: NodeJS.ProcessEnv = process.env
): OptionalIntegrationEnvStatus {
  const merchantCode = (env.ESEWA_MERCHANT_CODE || '').trim();
  const secretKey = (env.ESEWA_SECRET_KEY || '').trim();
  const rawMode = (env.ESEWA_MODE || '').trim().toLowerCase();
  const esewaModeValid = rawMode === '' || rawMode === 'sandbox' || rawMode === 'production';
  const esewaConfigured = Boolean(merchantCode && secretKey && esewaModeValid);
  const pluginKeyConfigured = Boolean((env.MINECRAFT_PLUGIN_API_KEY || '').trim());
  const pairingCodeConfigured = Boolean((env.PAIRING_CODE || '').trim());

  const missingVars: string[] = [];
  const warnings: string[] = [];
  if (!merchantCode) missingVars.push('ESEWA_MERCHANT_CODE');
  if (!secretKey) missingVars.push('ESEWA_SECRET_KEY');
  if (!esewaModeValid) {
    warnings.push(`Invalid ESEWA_MODE "${rawMode}". Expected "sandbox" or "production".`);
  }
  if (!pluginKeyConfigured) missingVars.push('MINECRAFT_PLUGIN_API_KEY');
  if (!pairingCodeConfigured) missingVars.push('PAIRING_CODE');
  if (!(env.PLUGIN_CORS_ORIGINS || '').trim()) {
    warnings.push('PLUGIN_CORS_ORIGINS is unset; only same-origin browser requests are allowed for /api/plugin.');
  }

  return {
    esewaConfigured,
    esewaModeValid,
    pluginKeyConfigured,
    pairingCodeConfigured,
    missingVars,
    warnings,
    anyConfigured: esewaConfigured || pluginKeyConfigured || pairingCodeConfigured,
  };
}

/**
 * Firestore-backed secrets manager eliminating `.data/server-secrets.json`.
 * Environment variables always take precedence over stored values.
 * Never fabricates unreachable random plugin/pairing keys on read when unconfigured.
 */
export function createFirestoreSecretsManager(db: import('firebase-admin/firestore').Firestore) {
  const secretsPath = 'serverMeta/secrets';
  const docRef = db.collection('serverMeta').doc('secrets');

  function buildFromEnvAndStored(parsed: Partial<ServerIntegrationSecrets>): ServerIntegrationSecrets {
    const envKey = (process.env.MINECRAFT_PLUGIN_API_KEY || '').trim();
    const envPairing = (process.env.PAIRING_CODE || '').trim();
    const envEsewaMerchant = (process.env.ESEWA_MERCHANT_CODE || '').trim();
    const envEsewaSecret = (process.env.ESEWA_SECRET_KEY || '').trim();
    const envEsewaModeRaw = String(process.env.ESEWA_MODE || '').trim().toLowerCase();

    const storedPluginKey = typeof parsed.pluginApiKey === 'string' ? parsed.pluginApiKey.trim() : '';
    const storedPairing = typeof parsed.pairingCode === 'string' ? parsed.pairingCode.trim() : '';

    const esewaMode: 'sandbox' | 'production' =
      envEsewaModeRaw === 'production' || envEsewaModeRaw === 'sandbox'
        ? envEsewaModeRaw
        : parsed.esewaMode === 'production'
          ? 'production'
          : 'sandbox';

    return {
      pluginApiKey: envKey || storedPluginKey,
      pairingCode: envPairing || storedPairing,
      esewaMerchantCode:
        envEsewaMerchant ||
        (typeof parsed.esewaMerchantCode === 'string' ? parsed.esewaMerchantCode.trim() : ''),
      esewaSecretKey:
        envEsewaSecret ||
        (typeof parsed.esewaSecretKey === 'string' ? parsed.esewaSecretKey.trim() : ''),
      esewaMode,
      rconHost: typeof parsed.rconHost === 'string' ? parsed.rconHost : '',
      rconPort: typeof parsed.rconPort === 'number' && parsed.rconPort > 0 ? parsed.rconPort : 25575,
      rconPassword: typeof parsed.rconPassword === 'string' ? parsed.rconPassword : '',
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  }

  function buildEnvOnlySecrets(): ServerIntegrationSecrets {
    return buildFromEnvAndStored({});
  }

  async function readSecrets(): Promise<ServerIntegrationSecrets> {
    const snap = await withFirestoreContext('get', secretsPath, () => docRef.get());
    const parsed = snap.exists ? (snap.data() as Partial<ServerIntegrationSecrets>) : {};
    return buildFromEnvAndStored(parsed);
  }

  async function writeSecrets(
    next: ServerIntegrationSecrets
  ): Promise<ServerIntegrationSecrets> {
    const payload: ServerIntegrationSecrets = {
      ...next,
      updatedAt: new Date().toISOString(),
    };
    await withFirestoreContext('set', secretsPath, () => docRef.set(payload));
    return payload;
  }

  async function rotatePluginKey(): Promise<{ maskedKey: string; newPlaintextKey: string }> {
    const current = await readSecrets();
    const newPlaintextKey = `vlx_live_${crypto.randomBytes(20).toString('hex')}`;
    await writeSecrets({ ...current, pluginApiKey: newPlaintextKey });
    return {
      maskedKey: maskSecret(newPlaintextKey, 6),
      newPlaintextKey,
    };
  }

  async function regeneratePairingCode(): Promise<{
    pairingCode: string;
    maskedPairingCode: string;
  }> {
    const current = await readSecrets();
    const pairingCode = generatePairingCode();
    await writeSecrets({ ...current, pairingCode });
    return {
      pairingCode,
      maskedPairingCode: maskSecret(pairingCode, 6),
    };
  }

  async function updateRconConfig(params: { host?: string; port?: number; password?: string }) {
    const current = await readSecrets();
    const updated = await writeSecrets({
      ...current,
      ...(params.host !== undefined ? { rconHost: params.host.trim().slice(0, 120) } : {}),
      ...(params.port !== undefined && Number.isFinite(params.port)
        ? { rconPort: Math.max(1, Math.min(65535, Math.round(params.port))) }
        : {}),
      ...(params.password !== undefined && params.password.trim().length > 0
        ? { rconPassword: params.password.trim() }
        : {}),
    });
    return {
      rconConfigured: Boolean(updated.rconHost && updated.rconPassword),
      rconHostMasked: updated.rconHost ? maskSecret(updated.rconHost, 4) : 'Not configured',
      rconPort: updated.rconPort,
    };
  }

  async function updateEsewaConfig(params: {
    merchantCode?: string;
    secretKey?: string;
    mode?: 'sandbox' | 'production';
  }) {
    const current = await readSecrets();
    const updated = await writeSecrets({
      ...current,
      ...(params.merchantCode !== undefined
        ? { esewaMerchantCode: params.merchantCode.trim().slice(0, 80) }
        : {}),
      ...(params.secretKey !== undefined && params.secretKey.trim().length > 0
        ? { esewaSecretKey: params.secretKey.trim().slice(0, 256) }
        : {}),
      ...(params.mode !== undefined
        ? { esewaMode: params.mode === 'production' ? 'production' : 'sandbox' }
        : {}),
    });
    return {
      configured: Boolean(updated.esewaMerchantCode && updated.esewaSecretKey),
      merchantCode: updated.esewaMerchantCode,
      merchantCodeMasked: updated.esewaMerchantCode
        ? maskSecret(updated.esewaMerchantCode, 4)
        : 'Not configured',
      secretConfigured: Boolean(updated.esewaSecretKey),
      mode: updated.esewaMode,
    };
  }

  async function getEsewaConfig() {
    const s = await readSecrets();
    return {
      merchantCode: s.esewaMerchantCode,
      secretKey: s.esewaSecretKey,
      mode: s.esewaMode,
    };
  }

  return {
    readSecrets,
    buildEnvOnlySecrets,
    rotatePluginKey,
    regeneratePairingCode,
    updateRconConfig,
    updateEsewaConfig,
    getEsewaConfig,
    verifyPluginKey: async (provided: string | undefined) => {
      const secrets = await readSecrets();
      if (!secrets.pluginApiKey) return false;
      return verifyTimingSafeKey(provided, secrets.pluginApiKey);
    },
    verifyPairingCode: async (provided: string | undefined) => {
      const secrets = await readSecrets();
      if (!secrets.pairingCode) return false;
      return verifyTimingSafeKey(provided, secrets.pairingCode);
    },
  };
}

export function enqueueDeliveriesForOrder(params: {
  order: OrderItem;
  products: ProductItem[];
  existingJobs: DeliveryQueueJob[];
  existingLogs: DeliveryAttemptLog[];
  now?: string;
}): {
  jobs: DeliveryQueueJob[];
  logs: DeliveryAttemptLog[];
  createdCount: number;
} {
  const now = params.now || new Date().toISOString();
  const productById = new Map(params.products.map((p) => [p.id, p]));
  const lines: OrderLineItem[] =
    Array.isArray(params.order.items) && params.order.items.length > 0
      ? params.order.items
      : [
          {
            productId: params.order.productId,
            productName: params.order.productName,
            quantity: 1,
            priceInr: params.order.amountInr,
          },
        ];

  const nextJobs = [...params.existingJobs];
  const nextLogs = [...params.existingLogs];
  let createdCount = 0;

  for (const line of lines) {
    const duplicateExists = nextJobs.some(
      (j) => j.orderId === params.order.id && j.productId === line.productId
    );
    if (duplicateExists) continue;

    const prod = productById.get(line.productId);
    const commands = buildDeliveryCommands(
      prod || {
        id: line.productId,
        name: line.productName,
        category: 'Items',
        deliveryCommands: undefined,
      },
      params.order.minecraftUsername,
      line.quantity
    );

    const job: DeliveryQueueJob = {
      id: `dlv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      orderId: params.order.id,
      productId: line.productId,
      productName: line.productName,
      minecraftUsername: params.order.minecraftUsername,
      quantity: Math.max(1, Math.round(line.quantity)),
      commands,
      status: 'Queued',
      attempts: 0,
      maxAttempts: 5,
      createdAt: now,
      updatedAt: now,
    };

    const log: DeliveryAttemptLog = {
      id: `dlog_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      jobId: job.id,
      orderId: job.orderId,
      minecraftUsername: job.minecraftUsername,
      productName: job.productName,
      commands: job.commands,
      outcome: 'queued',
      channel: 'plugin',
      message: `Queued ${job.commands.length} delivery command(s) for ${job.minecraftUsername}`,
      createdAt: now,
    };

    nextJobs.unshift(job);
    nextLogs.unshift(log);
    createdCount += 1;
  }

  return {
    jobs: nextJobs.slice(0, 500),
    logs: nextLogs.slice(0, 500),
    createdCount,
  };
}

export function claimQueuedDeliveries(
  jobs: DeliveryQueueJob[],
  limit = 10,
  now = new Date().toISOString()
): {
  claimed: DeliveryQueueJob[];
  jobs: DeliveryQueueJob[];
} {
  const safeLimit = Math.max(1, Math.min(25, Math.round(limit)));
  const claimedIds = new Set<string>();
  const claimed: DeliveryQueueJob[] = [];

  for (const job of jobs) {
    if (claimed.length >= safeLimit) break;
    if (job.status === 'Queued') {
      claimedIds.add(job.id);
      claimed.push({
        ...job,
        status: 'Processing',
        attempts: job.attempts + 1,
        updatedAt: now,
      });
    }
  }

  const nextJobs = jobs.map((job) => {
    if (!claimedIds.has(job.id)) return job;
    return claimed.find((c) => c.id === job.id) || job;
  });

  return { claimed, jobs: nextJobs };
}

export function applyDeliveryAcknowledgement(params: {
  jobs: DeliveryQueueJob[];
  logs: DeliveryAttemptLog[];
  jobId: string;
  success: boolean;
  channel?: 'plugin' | 'manual' | 'rcon';
  message?: string;
  now?: string;
}): {
  updatedJob: DeliveryQueueJob | null;
  jobs: DeliveryQueueJob[];
  logs: DeliveryAttemptLog[];
  orderFullyDelivered: boolean;
} {
  const now = params.now || new Date().toISOString();
  const channel = params.channel || 'plugin';
  const idx = params.jobs.findIndex((j) => j.id === params.jobId);
  if (idx === -1) {
    return {
      updatedJob: null,
      jobs: params.jobs,
      logs: params.logs,
      orderFullyDelivered: false,
    };
  }

  const current = params.jobs[idx];
  if (current.status === 'Delivered') {
    return {
      updatedJob: current,
      jobs: params.jobs,
      logs: params.logs,
      orderFullyDelivered: params.jobs
        .filter((j) => j.orderId === current.orderId)
        .every((j) => j.status === 'Delivered'),
    };
  }

  let nextStatus: DeliveryQueueJob['status'];
  if (params.success) {
    nextStatus = 'Delivered';
  } else if (current.attempts < current.maxAttempts) {
    nextStatus = 'Queued';
  } else {
    nextStatus = 'Failed';
  }

  const updatedJob: DeliveryQueueJob = {
    ...current,
    status: nextStatus,
    updatedAt: now,
    ...(params.success
      ? { deliveredAt: now, deliveredBy: channel, lastError: undefined }
      : { lastError: params.message || 'Minecraft plugin failed to dispatch command.' }),
  };

  const nextJobs = [...params.jobs];
  nextJobs[idx] = updatedJob;

  const log: DeliveryAttemptLog = {
    id: `dlog_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    jobId: updatedJob.id,
    orderId: updatedJob.orderId,
    minecraftUsername: updatedJob.minecraftUsername,
    productName: updatedJob.productName,
    commands: updatedJob.commands,
    outcome: params.success ? 'success' : 'failed',
    channel,
    message:
      params.message ||
      (params.success
        ? `Delivered via ${channel} to ${updatedJob.minecraftUsername}`
        : `Delivery attempt #${updatedJob.attempts} failed`),
    createdAt: now,
  };

  const orderJobs = nextJobs.filter((j) => j.orderId === updatedJob.orderId);
  const orderFullyDelivered = orderJobs.length > 0 && orderJobs.every((j) => j.status === 'Delivered');

  return {
    updatedJob,
    jobs: nextJobs,
    logs: [log, ...params.logs].slice(0, 500),
    orderFullyDelivered,
  };
}
