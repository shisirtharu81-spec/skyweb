import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type express from 'express';
import type { SafeAdminUser } from './adminAuth.ts';
import { isAuthorizedAdminEmail } from '../src/utils/storeLogic.ts';

export interface VerifiedAuthIdentity {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string;
  photoURL: string;
  isAuthorizedAdmin: boolean;
}

export interface RbacRequest extends express.Request {
  authUser?: VerifiedAuthIdentity;
  adminUser?: SafeAdminUser;
}

let cachedAuthClient: SupabaseClient | null = null;
let cachedServiceClient: SupabaseClient | null = null;
let cachedAuthConfigKey = '';
let cachedServiceConfigKey = '';

function resolveSupabaseUrl(): string {
  return (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
}

function resolveSupabaseAnonKey(): string {
  return (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
}

function resolveSupabaseServiceRoleKey(): string {
  return (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
}

export function isSupabaseServerConfigured(): boolean {
  const url = resolveSupabaseUrl();
  const key = resolveSupabaseServiceRoleKey() || resolveSupabaseAnonKey();
  return Boolean(url && key && /^https?:\/\//i.test(url));
}

function getSupabaseAuthClient(): SupabaseClient | null {
  const url = resolveSupabaseUrl();
  const key = resolveSupabaseServiceRoleKey() || resolveSupabaseAnonKey();
  if (!url || !key || !/^https?:\/\//i.test(url)) {
    return null;
  }
  const configKey = `${url}::${key.slice(0, 12)}`;
  if (!cachedAuthClient || cachedAuthConfigKey !== configKey) {
    cachedAuthClient = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedAuthConfigKey = configKey;
  }
  return cachedAuthClient;
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = resolveSupabaseUrl();
  const serviceKey = resolveSupabaseServiceRoleKey();
  if (!url || !serviceKey || !/^https?:\/\//i.test(url)) {
    return null;
  }
  const configKey = `${url}::${serviceKey.slice(0, 12)}`;
  if (!cachedServiceClient || cachedServiceConfigKey !== configKey) {
    cachedServiceClient = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedServiceConfigKey = configKey;
  }
  return cachedServiceClient;
}

function isConfiguredAdminEmail(email: string | null, emailVerified: boolean): boolean {
  if (!email || !emailVerified) return false;
  const normalized = email.trim().toLowerCase();
  const envAdminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (envAdminEmail && normalized === envAdminEmail) return true;
  return isAuthorizedAdminEmail(normalized, emailVerified);
}

async function checkSupabaseAdminRole(userId: string): Promise<boolean> {
  const adminClient = getSupabaseAdminClient();
  if (!adminClient) return false;
  try {
    const { data, error } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', userId)
      .in('role', ['admin', 'super_admin'])
      .limit(1);
    if (error || !Array.isArray(data)) return false;
    return data.length > 0;
  } catch {
    return false;
  }
}

/**
 * Cryptographically verifies a Supabase Auth access token directly against
 * Supabase Auth (`supabase.auth.getUser(token)`). Never trusts unverified client claims.
 */
export async function verifySupabaseAccessToken(
  token: string
): Promise<VerifiedAuthIdentity | null> {
  if (!token || typeof token !== 'string' || token.split('.').length !== 3) {
    return null;
  }
  const client = getSupabaseAuthClient();
  if (!client) {
    return null;
  }
  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data.user) {
      return null;
    }
    const user = data.user;
    const meta = (user.user_metadata || {}) as Record<string, unknown>;
    const email = typeof user.email === 'string' ? user.email : null;
    const emailVerified = Boolean(user.email_confirmed_at || user.confirmed_at);
    const displayName =
      (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
      (typeof meta.name === 'string' && meta.name.trim()) ||
      (email ? email.split('@')[0] : '') ||
      'VOLEXMC Player';
    const photoURL =
      (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
      (typeof meta.picture === 'string' && meta.picture.trim()) ||
      '';

    const hasDbAdminRole = await checkSupabaseAdminRole(user.id);
    const isAdmin = hasDbAdminRole || isConfiguredAdminEmail(email, emailVerified);

    return {
      uid: user.id,
      email,
      emailVerified,
      displayName,
      photoURL,
      isAuthorizedAdmin: isAdmin,
    };
  } catch {
    return null;
  }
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

export function createRbacMiddleware(options: {
  resolveSessionAdmin: (req: express.Request) => {
    admin: SafeAdminUser | null;
    fromCookie: boolean;
  };
  verifyAccessToken?: (token: string) => Promise<VerifiedAuthIdentity | null>;
}) {
  const verifyToken = options.verifyAccessToken ?? verifySupabaseAccessToken;

  /**
   * Requires a verified Supabase Auth access token.
   * Rejects missing/invalid tokens with 401.
   */
  const requireAuthUser: express.RequestHandler = async (req, res, next) => {
    const bearer = extractBearerToken(req);
    if (!bearer) {
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }
    const identity = await verifyToken(bearer);
    if (!identity) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    (req as RbacRequest).authUser = identity;
    next();
  };

  /**
   * Requires a verified administrator (either via HttpOnly server admin session
   * or a verified Supabase Auth token with admin privileges in user_roles or ADMIN_EMAIL).
   * - Valid non-admin user -> 403 Forbidden
   * - Missing/invalid credentials -> 401 Unauthorized
   * - Cross-origin cookie mutation -> 403 Forbidden
   */
  const requireAdminAuth: express.RequestHandler = async (req, res, next) => {
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    const { admin: sessionAdmin, fromCookie } = options.resolveSessionAdmin(req);

    if (sessionAdmin) {
      if (fromCookie && isMutation && !isTrustedSameOrigin(req)) {
        res.status(403).json({ error: 'Cross-origin admin request blocked.' });
        return;
      }
      (req as RbacRequest).adminUser = sessionAdmin;
      next();
      return;
    }

    const bearer = extractBearerToken(req);
    if (bearer) {
      const identity = await verifyToken(bearer);
      if (identity) {
        if (!identity.isAuthorizedAdmin) {
          res.status(403).json({ error: 'Forbidden: administrator privileges required.' });
          return;
        }
        (req as RbacRequest).authUser = identity;
        (req as RbacRequest).adminUser = {
          id: identity.uid,
          email: identity.email || 'admin',
          username: (identity.email || 'admin').split('@')[0],
          role: 'admin',
          mustChangePassword: false,
        };
        next();
        return;
      }
    }

    res.status(401).json({ error: 'Administrator authentication required.' });
  };

  return { requireAuthUser, requireAdminAuth };
}
