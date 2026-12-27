import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const envProjectId = (process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '').trim();
  const envDatabaseId = (process.env.FIREBASE_DATABASE_ID || '').trim();

  let fileConfig: Partial<FirebaseAppletConfig> = {};
  const candidates = [
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        fileConfig = JSON.parse(fs.readFileSync(candidate, 'utf8')) as Partial<FirebaseAppletConfig>;
        break;
      } catch (err) {
        console.error(`[FirebaseAdmin] Failed to parse ${candidate}:`, err);
      }
    }
  }

  const projectId = envProjectId || String(fileConfig.projectId || '').trim();
  const firestoreDatabaseId = envDatabaseId || String(fileConfig.firestoreDatabaseId || '').trim();

  if (!projectId || projectId === 'remixed-project-id') {
    throw new Error(
      'Firebase projectId is missing or placeholder. Configure firebase-applet-config.json or FIREBASE_PROJECT_ID.'
    );
  }

  return {
    projectId,
    firestoreDatabaseId: firestoreDatabaseId && firestoreDatabaseId !== 'remixed-firestore-database-id'
      ? firestoreDatabaseId
      : undefined,
  };
}

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;
let cachedConfig: FirebaseAppletConfig | null = null;

export function getFirebaseAdminConfig(): FirebaseAppletConfig {
  if (!cachedConfig) {
    cachedConfig = loadFirebaseAppletConfig();
  }
  return cachedConfig;
}

/**
 * Initializes the Firebase Admin SDK using Application Default Credentials (ADC).
 * On Render / external hosts, set GOOGLE_APPLICATION_CREDENTIALS in the host dashboard.
 * On GCP / AI Studio, ADC is automatically resolved from the runtime environment.
 */
export function getFirebaseAdminDb(): Firestore {
  if (cachedDb) return cachedDb;

  const config = getFirebaseAdminConfig();
  cachedApp = getApps().length ? getApp() : initializeApp({ projectId: config.projectId });

  const db =
    config.firestoreDatabaseId && config.firestoreDatabaseId !== '(default)'
      ? getFirestore(cachedApp, config.firestoreDatabaseId)
      : getFirestore(cachedApp);

  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Settings may already be locked if Firestore instance was reused across hot imports
  }

  cachedDb = db;
  return cachedDb;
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

export function formatDatabaseError(err: unknown): {
  status: number;
  code: string;
  error: string;
} {
  if (isFirestorePermissionError(err)) {
    return {
      status: 503,
      code: 'FIRESTORE_PERMISSION_DENIED',
      error:
        'Database access denied by IAM permissions. Grant roles/datastore.user to the runtime service account on the Firebase project and retry.',
    };
  }
  const msg = err instanceof Error ? err.message : String(err || 'Database error');
  if (msg.includes('DEADLINE_EXCEEDED') || msg.includes('UNAVAILABLE') || msg.includes('Could not load the default credentials')) {
    return {
      status: 503,
      code: 'FIRESTORE_UNAVAILABLE',
      error:
        'Firestore database is temporarily unavailable or runtime credentials are not configured. No data was overwritten.',
    };
  }
  return {
    status: 503,
    code: 'FIRESTORE_ERROR',
    error: 'Unable to reach Firestore database. No changes were saved and defaults were not applied.',
  };
}
