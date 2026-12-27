import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  query,
  type Firestore,
} from 'firebase/firestore';
import firebaseAppletConfig from '../../firebase-applet-config.json';

export interface AuthUser {
  id: string;
  uid: string;
  email: string | null;
  displayName: string;
  photoURL: string;
  emailVerified: boolean;
}

function cleanConfigValue(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (
    !unquoted ||
    unquoted === 'remixed-project-id' ||
    unquoted === 'remixed-firestore-database-id'
  ) {
    return '';
  }
  return unquoted;
}

const envApiKey = cleanConfigValue(import.meta.env.VITE_FIREBASE_API_KEY);
const envAuthDomain = cleanConfigValue(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN);
const envProjectId = cleanConfigValue(import.meta.env.VITE_FIREBASE_PROJECT_ID);
const envStorageBucket = cleanConfigValue(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET);
const envMessagingSenderId = cleanConfigValue(
  import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID
);
const envAppId = cleanConfigValue(import.meta.env.VITE_FIREBASE_APP_ID);

const apiKey = envApiKey || cleanConfigValue(firebaseAppletConfig.apiKey);
const authDomain = envAuthDomain || cleanConfigValue(firebaseAppletConfig.authDomain);
const projectId = envProjectId || cleanConfigValue(firebaseAppletConfig.projectId);
const storageBucket =
  envStorageBucket || cleanConfigValue(firebaseAppletConfig.storageBucket);
const messagingSenderId =
  envMessagingSenderId || cleanConfigValue(firebaseAppletConfig.messagingSenderId);
const appId = envAppId || cleanConfigValue(firebaseAppletConfig.appId);

export const firebaseConfigSource: 'env' | 'firebase-applet-config' | 'missing' =
  envApiKey && envAuthDomain && envProjectId
    ? 'env'
    : apiKey && authDomain && projectId
      ? 'firebase-applet-config'
      : 'missing';

export const isFirebaseConfigured = Boolean(apiKey && authDomain && projectId);

const firebaseConfig = {
  apiKey,
  authDomain,
  projectId,
  ...(storageBucket ? { storageBucket } : {}),
  ...(messagingSenderId ? { messagingSenderId } : {}),
  ...(appId ? { appId } : {}),
};

function isValidFirestoreDatabaseId(value: string): boolean {
  if (!value) return false;
  if (value === '(default)') return true;
  return /^[a-z0-9-]+$/.test(value);
}

const fileProjectId = cleanConfigValue(firebaseAppletConfig.projectId);
const rawEnvFirestoreDatabaseId = cleanConfigValue(
  import.meta.env.VITE_FIREBASE_DATABASE_ID
);
const normalizedEnvFirestoreDatabaseId =
  rawEnvFirestoreDatabaseId.toLowerCase() === 'default'
    ? '(default)'
    : rawEnvFirestoreDatabaseId;
const validEnvFirestoreDatabaseId = isValidFirestoreDatabaseId(
  normalizedEnvFirestoreDatabaseId
)
  ? normalizedEnvFirestoreDatabaseId
  : '';

export const firebaseProjectId = projectId;
export const firestoreDatabaseId =
  validEnvFirestoreDatabaseId ||
  (projectId === fileProjectId
    ? cleanConfigValue(firebaseAppletConfig.firestoreDatabaseId)
    : '');

export const firebaseApp: FirebaseApp | null = isFirebaseConfigured
  ? getApps().length > 0
    ? getApp()
    : initializeApp(firebaseConfig)
  : null;

export const firebaseDb: Firestore | null =
  firebaseApp && firestoreDatabaseId
    ? firestoreDatabaseId !== '(default)'
      ? getFirestore(firebaseApp, firestoreDatabaseId)
      : getFirestore(firebaseApp)
    : null;

let resolvedDbPromise: Promise<Firestore> | null = null;

async function resolveMatchingFirestoreDb(): Promise<Firestore> {
  if (!firebaseApp) {
    throw new Error('Firebase client SDK is not configured.');
  }
  if (firestoreDatabaseId) {
    return firestoreDatabaseId !== '(default)'
      ? getFirestore(firebaseApp, firestoreDatabaseId)
      : getFirestore(firebaseApp);
  }
  if (!resolvedDbPromise) {
    resolvedDbPromise = (async () => {
      try {
        const res = await fetch('/api/health');
        if (res.ok) {
          const health = (await res.json()) as {
            projectId?: string;
            databaseId?: string;
          };
          const dbId = cleanConfigValue(health.databaseId);
          if (
            health.projectId === projectId &&
            dbId &&
            dbId !== '(default)'
          ) {
            return getFirestore(firebaseApp, dbId);
          }
        }
      } catch {
        // Fall through to default database instance
      }
      return getFirestore(firebaseApp);
    })();
  }
  return resolvedDbPromise;
}

export const firebaseAuth: Auth | null = firebaseApp ? getAuth(firebaseApp) : null;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: firebaseAuth?.currentUser?.uid,
      email: firebaseAuth?.currentUser?.email,
      emailVerified: firebaseAuth?.currentUser?.emailVerified,
      isAnonymous: firebaseAuth?.currentUser?.isAnonymous,
      tenantId: firebaseAuth?.currentUser?.tenantId,
      providerInfo:
        firebaseAuth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function normalizeFirestoreValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object' && value !== null) {
    const maybeTs = value as { toDate?: () => Date };
    if (typeof maybeTs.toDate === 'function') {
      try {
        return maybeTs.toDate().toISOString();
      } catch {
        return null;
      }
    }
    if (Array.isArray(value)) {
      return value.map(normalizeFirestoreValue);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Reads only public collections allowed by firestore.rules directly from Firestore.
 * Used as a real-database fallback if server-side firebase-admin lacks IAM permissions.
 */
export async function fetchPublicStoreFromFirestore(): Promise<{
  siteConfig: Record<string, unknown> | null;
  websitePublished: Record<string, unknown> | null;
  storeSettings: Record<string, unknown> | null;
  categories: Record<string, unknown>[] | null;
  products: Record<string, unknown>[] | null;
  paymentMethods: Record<string, unknown>[] | null;
  staff: Record<string, unknown>[] | null;
  wikiArticles: Record<string, unknown>[] | null;
  rules: Record<string, unknown>[] | null;
  announcements: Record<string, unknown>[] | null;
  serverEvents: Record<string, unknown>[] | null;
}> {
  const db = await resolveMatchingFirestoreDb();

  const safeGetDoc = async (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    try {
      const snap = await getDoc(doc(db, colName, docId));
      return snap.exists()
        ? (normalizeFirestoreValue(snap.data()) as Record<string, unknown>)
        : null;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }
  };

  const safeListCol = async (colName: string, maxDocs: number) => {
    try {
      const snap = await getDocs(query(collection(db, colName), limit(maxDocs)));
      if (snap.empty) return null;
      return snap.docs.map(
        (d) =>
          ({
            id: d.id,
            ...(normalizeFirestoreValue(d.data()) as Record<string, unknown>),
          }) as Record<string, unknown>
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, colName);
    }
  };

  // Probe a single public doc first so unconfigured rules fail once
  // instead of flooding the console with 10 duplicate permission-denied errors.
  const siteConfig = await safeGetDoc('siteConfig', 'main');

  const [
    websitePublished,
    storeSettings,
    categories,
    products,
    rawPaymentMethods,
    staff,
    wikiArticles,
    rules,
    rawAnnouncements,
    rawEvents,
  ] = await Promise.all([
    safeGetDoc('websiteConfig', 'published'),
    safeGetDoc('storeSettings', 'main'),
    safeListCol('categories', 200),
    safeListCol('products', 500),
    safeListCol('paymentMethods', 100),
    safeListCol('staff', 200),
    safeListCol('wikiArticles', 300),
    safeListCol('rules', 300),
    safeListCol('announcements', 200),
    safeListCol('serverEvents', 200),
  ]);

  const paymentMethods = rawPaymentMethods
    ? rawPaymentMethods.filter((pm) => {
        const id = String(pm.id || '').toLowerCase();
        const name = String(pm.name || '').toLowerCase();
        return (
          !id.includes('upi') &&
          !id.includes('fampay') &&
          !name.includes('upi') &&
          !name.includes('fampay')
        );
      })
    : null;

  const announcements = rawAnnouncements
    ? rawAnnouncements
        .filter((a) => Boolean(a.published))
        .sort((a, b) =>
          String(b.updatedAt || b.createdAt || '').localeCompare(
            String(a.updatedAt || a.createdAt || '')
          )
        )
    : null;

  const serverEvents = rawEvents
    ? rawEvents
        .filter((e) => Boolean(e.active))
        .sort((a, b) =>
          String(b.startsAt || '').localeCompare(String(a.startsAt || ''))
        )
    : null;

  return {
    siteConfig,
    websitePublished,
    storeSettings,
    categories,
    products,
    paymentMethods,
    staff,
    wikiArticles,
    rules,
    announcements,
    serverEvents,
  };
}

export function mapFirebaseUser(user: User | null | undefined): AuthUser | null {
  if (!user) return null;
  const displayName =
    (user.displayName && user.displayName.trim()) ||
    (user.email ? user.email.split('@')[0] : '') ||
    'VOLEXMC Player';

  return {
    id: user.uid,
    uid: user.uid,
    email: user.email ?? null,
    displayName,
    photoURL: user.photoURL || '',
    emailVerified: Boolean(user.emailVerified),
  };
}

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export async function getCurrentIdToken(forceRefresh = false): Promise<string | null> {
  const currentUser = firebaseAuth?.currentUser;
  if (!currentUser) return null;
  try {
    if (!forceRefresh) {
      const result = await currentUser.getIdTokenResult(false);
      const expMs = Date.parse(result.expirationTime || '');
      if (Number.isFinite(expMs) && expMs - Date.now() <= TOKEN_REFRESH_BUFFER_MS) {
        return await currentUser.getIdToken(true);
      }
      return result.token;
    }
    return await currentUser.getIdToken(true);
  } catch {
    try {
      return await currentUser.getIdToken(true);
    } catch {
      return null;
    }
  }
}

/**
 * Authenticated fetch helper that attaches a fresh `Authorization: Bearer <idToken>`
 * from the active Firebase Auth user and retries once with a forced token refresh on HTTP 401.
 */
export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  const hadExplicitAuth = headers.has('Authorization');
  if (!hadExplicitAuth) {
    const idToken = await getCurrentIdToken();
    if (idToken) {
      headers.set('Authorization', `Bearer ${idToken}`);
    }
  }
  const response = await fetch(input, {
    ...init,
    headers,
  });

  if (response.status === 401 && !hadExplicitAuth && firebaseAuth?.currentUser) {
    const refreshedToken = await getCurrentIdToken(true);
    if (refreshedToken) {
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set('Authorization', `Bearer ${refreshedToken}`);
      return fetch(input, {
        ...init,
        headers: retryHeaders,
      });
    }
  }

  return response;
}

/**
 * Formats backend JSON error payloads preserving real status/code/message.
 */
export async function formatApiError(
  res: Response,
  fallback = 'Request failed.'
): Promise<string> {
  const payload = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    message?: string;
  };
  const message = payload.error || payload.message || fallback;
  return payload.code ? `[${payload.code}] ${message}` : message;
}

/**
 * Translates Firebase Auth error codes into clear, accurate user-facing messages
 * without hiding failures or fabricating login success.
 */
export function formatFirebaseAuthError(err: unknown, fallback = 'Authentication failed.'): string {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const rawMessage = err instanceof Error ? err.message : '';

  switch (code) {
    case 'auth/configuration-not-found':
      return `Firebase Authentication is not enabled yet for project "${projectId}". Enable Authentication and the Email/Password sign-in provider in Firebase Console (Authentication → Get started → Sign-in method).`;
    case 'auth/operation-not-allowed':
      return 'This sign-in method is disabled in Firebase Console. Enable Email/Password under Authentication → Sign-in method.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/user-disabled':
      return 'This account has been disabled in Firebase Authentication.';
    case 'auth/too-many-requests':
      return 'Too many failed sign-in attempts. Please wait a few minutes and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists.';
    case 'auth/weak-password':
      return 'Password is too weak. Use at least 6 characters.';
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for Firebase Authentication. Add it under Authentication → Settings → Authorized domains.';
    case 'auth/popup-closed-by-user':
      return 'Sign-in popup was closed before completing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser. Allow popups and try again.';
    case 'auth/network-request-failed':
      return 'Network error while reaching Firebase Authentication. Check your connection and try again.';
    default:
      return code ? `[${code}] ${rawMessage || fallback}` : rawMessage || fallback;
  }
}
