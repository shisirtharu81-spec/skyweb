import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  type Auth,
  type User,
} from 'firebase/auth';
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
  if (
    !trimmed ||
    trimmed === 'remixed-project-id' ||
    trimmed === 'remixed-firestore-database-id'
  ) {
    return '';
  }
  return trimmed;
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

export const firebaseApp: FirebaseApp | null = isFirebaseConfigured
  ? getApps().length > 0
    ? getApp()
    : initializeApp(firebaseConfig)
  : null;

export const firebaseAuth: Auth | null = firebaseApp ? getAuth(firebaseApp) : null;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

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

export async function getCurrentIdToken(forceRefresh = false): Promise<string | null> {
  const currentUser = firebaseAuth?.currentUser;
  if (!currentUser) return null;
  try {
    return await currentUser.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

/**
 * Authenticated fetch helper that attaches `Authorization: Bearer <idToken>`
 * from the active Firebase Auth user whenever available.
 */
export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('Authorization')) {
    const idToken = await getCurrentIdToken();
    if (idToken) {
      headers.set('Authorization', `Bearer ${idToken}`);
    }
  }
  return fetch(input, {
    ...init,
    headers,
  });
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
