import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface FirebaseAdminConfig {
  projectId: string;
  firestoreDatabaseId?: string;
  serviceAccount?: ServiceAccount;
  saProject?: string;
  saEmail?: string;
  envProject?: string;
  envDb?: string;
  serviceAccountWarning?: string;
}

function readFallbackConfigFromFile(): { projectId: string; firestoreDatabaseId: string } {
  const candidates = [
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
        projectId?: unknown;
        firestoreDatabaseId?: unknown;
      };
      const pid = String(parsed.projectId || '').trim();
      const dbId = String(parsed.firestoreDatabaseId || '').trim();
      if (pid && pid !== 'remixed-project-id') {
        return {
          projectId: pid,
          firestoreDatabaseId:
            dbId && dbId !== '(default)' && dbId !== 'remixed-firestore-database-id' ? dbId : '',
        };
      }
    } catch (err) {
      console.error(`[FirebaseAdmin] Failed to parse ${candidate}:`, err);
    }
  }
  return { projectId: '', firestoreDatabaseId: '' };
}

function parseServiceAccountFromEnv(): {
  serviceAccount?: ServiceAccount;
  saProject?: string;
  saEmail?: string;
  serviceAccountWarning?: string;
} {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) {
    return {};
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const looksLikeFilename = !raw.startsWith('{') && /\.(json)$/i.test(raw) || raw.startsWith('firebase-');
    const warning = looksLikeFilename
      ? 'FIREBASE_SERVICE_ACCOUNT_JSON looks like a filename instead of JSON contents. Falling back to Application Default Credentials (remove the variable or paste the full JSON object).'
      : 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON. Falling back to Application Default Credentials (remove the variable or provide a valid service account JSON object).';
    console.warn(`[FirebaseAdmin] ${warning}`);
    return { serviceAccountWarning: warning };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const warning =
      'FIREBASE_SERVICE_ACCOUNT_JSON must be a JSON object. Falling back to Application Default Credentials.';
    console.warn(`[FirebaseAdmin] ${warning}`);
    return { serviceAccountWarning: warning };
  }

  const saProject = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : undefined;
  const saEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : undefined;
  const rawPrivateKey =
    typeof parsed.private_key === 'string' ? parsed.private_key.replace(/\\n/g, '\n').trim() : '';

  if (!saProject || !saEmail || !rawPrivateKey.includes('PRIVATE KEY')) {
    const warning =
      'FIREBASE_SERVICE_ACCOUNT_JSON is missing required service account fields (project_id, client_email, private_key). Falling back to Application Default Credentials.';
    console.warn(`[FirebaseAdmin] ${warning}`);
    return { serviceAccountWarning: warning };
  }

  parsed.private_key = rawPrivateKey;

  return {
    serviceAccount: parsed as unknown as ServiceAccount,
    saProject,
    saEmail,
  };
}

function loadFirebaseAdminConfig(): FirebaseAdminConfig {
  const envProject = (process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '').trim();
  const envDb = (process.env.FIREBASE_DATABASE_ID || '').trim();
  const { serviceAccount, saProject, saEmail, serviceAccountWarning } = parseServiceAccountFromEnv();

  const fileConfig = readFallbackConfigFromFile();
  const projectId = envProject || saProject || fileConfig.projectId;

  if (!projectId || projectId === 'remixed-project-id') {
    throw new Error(
      'Firebase projectId is missing. Set FIREBASE_PROJECT_ID (or provide FIREBASE_SERVICE_ACCOUNT_JSON).'
    );
  }

  const rawDbId = envDb || (projectId === fileConfig.projectId ? fileConfig.firestoreDatabaseId : '');
  const normalizedRawDbId = rawDbId.toLowerCase() === 'default' ? '(default)' : rawDbId;
  if (rawDbId && rawDbId.toLowerCase() === 'default') {
    console.warn(
      '[FirebaseAdmin] FIREBASE_DATABASE_ID="default" is missing parentheses; treating it as "(default)".'
    );
  }
  const firestoreDatabaseId =
    normalizedRawDbId &&
    normalizedRawDbId !== '(default)' &&
    normalizedRawDbId !== 'remixed-firestore-database-id'
      ? normalizedRawDbId
      : undefined;

  return {
    projectId,
    firestoreDatabaseId,
    serviceAccount,
    saProject,
    saEmail,
    envProject,
    envDb,
    serviceAccountWarning,
  };
}

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;
let cachedAuth: Auth | null = null;
let cachedConfig: FirebaseAdminConfig | null = null;
let debugLogged = false;

export function getFirebaseAdminConfig(): FirebaseAdminConfig {
  if (!cachedConfig) {
    cachedConfig = loadFirebaseAdminConfig();
  }
  return cachedConfig;
}

/**
 * Centralized Firebase Admin SDK initialization.
 * - Uses FIREBASE_SERVICE_ACCOUNT_JSON (normalizing \\n in private_key) when set.
 * - Falls back to Application Default Credentials when unset.
 * - Uses optional FIREBASE_DATABASE_ID (unset / "(default)" uses the default database).
 */
export function getFirebaseAdminApp(): App {
  if (cachedApp) return cachedApp;

  const config = getFirebaseAdminConfig();

  if (!debugLogged) {
    debugLogged = true;
    console.log('[Firestore Debug]', {
      envProject: config.envProject || '(unset)',
      envDb: config.envDb || '(default)',
      saProject: config.saProject || '(none)',
      saEmail: config.saEmail || '(none)',
    });
  }

  if (getApps().length > 0) {
    cachedApp = getApp();
    return cachedApp;
  }

  let credentialOpt: ReturnType<typeof cert> | undefined;
  if (config.serviceAccount) {
    try {
      credentialOpt = cert(config.serviceAccount);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      config.serviceAccountWarning = `Failed to load FIREBASE_SERVICE_ACCOUNT_JSON credentials (${msg}). Falling back to Application Default Credentials.`;
      console.warn(`[FirebaseAdmin] ${config.serviceAccountWarning}`);
    }
  }

  cachedApp = initializeApp(
    credentialOpt
      ? {
          credential: credentialOpt,
          projectId: config.projectId,
        }
      : {
          projectId: config.projectId,
        }
  );

  return cachedApp;
}

export function getFirebaseAdminDb(): Firestore {
  if (cachedDb) return cachedDb;

  const app = getFirebaseAdminApp();
  const config = getFirebaseAdminConfig();

  const db = config.firestoreDatabaseId
    ? getFirestore(app, config.firestoreDatabaseId)
    : getFirestore(app);

  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Settings may already be locked if Firestore instance was reused across hot imports
  }

  cachedDb = db;
  return cachedDb;
}

export function getFirebaseAdminAuth(): Auth {
  if (cachedAuth) return cachedAuth;
  cachedAuth = getAuth(getFirebaseAdminApp());
  return cachedAuth;
}

export function isFirestorePermissionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const message = String((err as { message?: unknown }).message || '');
  return (
    code === 7 ||
    code === 'permission-denied' ||
    code === 'PERMISSION_DENIED' ||
    message.includes('PERMISSION_DENIED') ||
    message.includes('Missing or insufficient permissions')
  );
}

const GRPC_CODE_NAMES: Record<number, string> = {
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  14: 'UNAVAILABLE',
  16: 'UNAUTHENTICATED',
};

export interface AnnotatedFirestoreError {
  firestorePath?: string;
  firestoreOperation?: string;
  firestoreProjectId?: string;
  firestoreDatabaseId?: string;
}

export function isFirestoreNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const message = String((err as { message?: unknown }).message || '');
  return (
    code === 5 ||
    code === 'not-found' ||
    code === 'NOT_FOUND' ||
    message.includes('NOT_FOUND')
  );
}

export async function withFirestoreContext<T>(
  operation: string,
  targetPath: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    let projectId = '(unknown)';
    let databaseId = '(default)';
    try {
      const cfg = getFirebaseAdminConfig();
      projectId = cfg.projectId;
      databaseId = cfg.firestoreDatabaseId || '(default)';
    } catch {
      // Config lookup failed; keep fallback labels
    }

    if (err && typeof err === 'object') {
      const target = err as AnnotatedFirestoreError;
      if (!target.firestorePath) target.firestorePath = targetPath;
      if (!target.firestoreOperation) target.firestoreOperation = operation;
      if (!target.firestoreProjectId) target.firestoreProjectId = projectId;
      if (!target.firestoreDatabaseId) target.firestoreDatabaseId = databaseId;
    }

    const rawMessage = err instanceof Error ? err.message : String(err || '');
    if (isFirestoreNotFoundError(err)) {
      console.error('[Firestore NOT_FOUND]', {
        projectId,
        databaseId,
        operation,
        path: targetPath,
        message: rawMessage,
      });
    }

    throw err;
  }
}

export function formatDatabaseError(err: unknown): {
  status: number;
  code: string;
  error: string;
  path?: string;
  operation?: string;
} {
  const rawCode =
    err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  const meta =
    err && typeof err === 'object' ? (err as AnnotatedFirestoreError) : undefined;
  const firestorePath = meta?.firestorePath;
  const firestoreOperation = meta?.firestoreOperation;
  const contextSuffix = firestorePath
    ? ` [${firestoreOperation ? `${firestoreOperation} ` : ''}${firestorePath}]`
    : '';
  const rawMessage = err instanceof Error ? err.message : String(err || 'Database error');
  const code =
    typeof rawCode === 'number'
      ? GRPC_CODE_NAMES[rawCode] || `GRPC_${rawCode}`
      : typeof rawCode === 'string' && rawCode.trim()
        ? rawCode.trim()
        : 'BACKEND_ERROR';

  if (code === 'UNAUTHENTICATED' || code.startsWith('auth/')) {
    return {
      status: 401,
      code,
      error: rawMessage || 'Authentication failed.',
      ...(firestorePath ? { path: firestorePath } : {}),
      ...(firestoreOperation ? { operation: firestoreOperation } : {}),
    };
  }
  if (isFirestorePermissionError(err)) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      error: `${rawMessage || 'Firestore access denied (PERMISSION_DENIED).'}${contextSuffix}`,
      ...(firestorePath ? { path: firestorePath } : {}),
      ...(firestoreOperation ? { operation: firestoreOperation } : {}),
    };
  }
  if (code === 'NOT_FOUND') {
    return {
      status: 404,
      code,
      error: `${rawMessage || 'Requested Firestore resource was not found.'}${contextSuffix}`,
      ...(firestorePath ? { path: firestorePath } : {}),
      ...(firestoreOperation ? { operation: firestoreOperation } : {}),
    };
  }
  if (code === 'INVALID_ARGUMENT' || code === 'FAILED_PRECONDITION') {
    return {
      status: 400,
      code,
      error: `${rawMessage || 'Invalid request sent to Firestore.'}${contextSuffix}`,
      ...(firestorePath ? { path: firestorePath } : {}),
      ...(firestoreOperation ? { operation: firestoreOperation } : {}),
    };
  }
  if (
    code === 'DEADLINE_EXCEEDED' ||
    code === 'UNAVAILABLE' ||
    rawMessage.includes('Could not load the default credentials')
  ) {
    return {
      status: 503,
      code: code === 'BACKEND_ERROR' ? 'FIRESTORE_UNAVAILABLE' : code,
      error: `${rawMessage || 'Firestore database is temporarily unavailable.'}${contextSuffix}`,
      ...(firestorePath ? { path: firestorePath } : {}),
      ...(firestoreOperation ? { operation: firestoreOperation } : {}),
    };
  }
  return {
    status: 500,
    code,
    error: `${rawMessage || 'Unexpected backend database error.'}${contextSuffix}`,
    ...(firestorePath ? { path: firestorePath } : {}),
    ...(firestoreOperation ? { operation: firestoreOperation } : {}),
  };
}
