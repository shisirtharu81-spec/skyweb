import type express from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { withFirestoreContext } from './firebaseAdmin.ts';

export type UserRole = 'admin' | 'user';

export const BOOTSTRAP_ADMIN_EMAIL = 'shisirtharu81@gmail.com';

export function isNormalizedAdminRole(rawRole: unknown): boolean {
  return typeof rawRole === 'string' && rawRole.trim().toLowerCase() === 'admin';
}

export function isBootstrapAdminEmail(email: string | null | undefined): boolean {
  return (
    typeof email === 'string' &&
    email.trim().toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()
  );
}

export interface FirebaseAuthUser {
  uid: string;
  email: string | null;
  role: UserRole;
  emailVerified: boolean;
  displayName: string;
  photoURL: string;
}

export interface AuthenticatedRequest extends express.Request {
  user?: FirebaseAuthUser;
}

export function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    return token || undefined;
  }
  return undefined;
}

export function isTrustedSameOrigin(req: express.Request): boolean {
  const originHeader = req.headers.origin;
  if (typeof originHeader !== 'string' || !originHeader.trim()) {
    return true;
  }
  let originHost: string;
  try {
    originHost = new URL(originHeader).host.toLowerCase();
  } catch {
    return false;
  }
  const forwardedHost = req.headers['x-forwarded-host'];
  const hostHeader =
    typeof forwardedHost === 'string' && forwardedHost.trim()
      ? forwardedHost.split(',')[0].trim()
      : req.headers.host;
  if (!hostHeader) return false;
  return originHost === hostHeader.toLowerCase();
}

export interface DecodedTokenLike {
  uid: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

export interface CreateFirebaseAuthOptions {
  verifyIdToken: (token: string) => Promise<DecodedTokenLike>;
  getUserRole: (uid: string) => Promise<UserRole>;
}

export function createFirestoreUserRoleReader(db: Firestore): (uid: string) => Promise<UserRole> {
  return async (uid: string): Promise<UserRole> => {
    const userSnap = await withFirestoreContext('get', `users/${uid}`, () =>
      db.collection('users').doc(uid).get()
    );
    if (userSnap.exists && isNormalizedAdminRole(userSnap.data()?.role)) {
      return 'admin';
    }
    const adminSnap = await withFirestoreContext('get', `admins/${uid}`, () =>
      db.collection('admins').doc(uid).get()
    );
    if (adminSnap.exists) {
      return 'admin';
    }
    return 'user';
  };
}

export function createFirebaseAuthMiddleware(options: CreateFirebaseAuthOptions) {
  /**
   * Verifies `Authorization: Bearer <idToken>` using `firebase-admin/auth`,
   * resolves role from Firestore `users/{uid}` (default `"user"`),
   * and attaches `{ uid, email, role, emailVerified, displayName, photoURL }` to `req.user`.
   */
  const requireFirebaseAuth: express.RequestHandler = async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        error: 'Authentication required. Missing Authorization Bearer token.',
        code: 'auth/missing-token',
      });
      return;
    }

    let decoded: DecodedTokenLike;
    try {
      decoded = await options.verifyIdToken(token);
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'auth/invalid-id-token';
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Invalid or expired Firebase ID token.';
      res.status(401).json({ error: message, code });
      return;
    }

    if (!decoded?.uid) {
      res.status(401).json({
        error: 'Verified Firebase ID token is missing uid.',
        code: 'auth/invalid-id-token',
      });
      return;
    }

    let role: UserRole = 'user';
    try {
      role = await options.getUserRole(decoded.uid);
    } catch (err) {
      // Surface real Firestore error instead of silently downgrading or masking
      next(err);
      return;
    }

    const email = typeof decoded.email === 'string' ? decoded.email.trim() : null;
    const emailVerified = Boolean(decoded.email_verified);
    if (role !== 'admin' && isBootstrapAdminEmail(email)) {
      role = 'admin';
    }
    const displayName =
      (typeof decoded.name === 'string' && decoded.name.trim()) ||
      (email ? email.split('@')[0] : '') ||
      'VOLEXMC Player';
    const photoURL = typeof decoded.picture === 'string' ? decoded.picture : '';

    (req as AuthenticatedRequest).user = {
      uid: decoded.uid,
      email,
      role,
      emailVerified,
      displayName,
      photoURL,
    };

    next();
  };

  /**
   * Enforces `req.user.role === "admin"`.
   * If `req.user` is not yet attached, runs `requireFirebaseAuth` first.
   */
  const requireAdmin: express.RequestHandler = (req, res, next) => {
    const checkRole = () => {
      const user = (req as AuthenticatedRequest).user;
      if (!user) {
        res.status(401).json({
          error: 'Authentication required.',
          code: 'auth/missing-token',
        });
        return;
      }
      if (user.role !== 'admin') {
        res.status(403).json({
          error: 'Forbidden: administrator role required.',
          code: 'auth/admin-required',
        });
        return;
      }
      next();
    };

    if ((req as AuthenticatedRequest).user) {
      checkRole();
      return;
    }

    void Promise.resolve(requireFirebaseAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      checkRole();
    }));
  };

  return { requireFirebaseAuth, requireAdmin };
}
