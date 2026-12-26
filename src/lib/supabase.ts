import { createClient, type Session, type SupabaseClient, type User } from '@supabase/supabase-js';

export interface AuthUser {
  id: string;
  uid: string;
  email: string | null;
  displayName: string;
  photoURL: string;
  emailVerified: boolean;
}

const supabaseUrl = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
const supabaseAnonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

export const isSupabaseConfigured = Boolean(
  supabaseUrl &&
    supabaseAnonKey &&
    /^https?:\/\//i.test(supabaseUrl)
);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
      },
    })
  : null;

export function mapSupabaseUser(user: User | null | undefined): AuthUser | null {
  if (!user) return null;
  const meta = (user.user_metadata || {}) as Record<string, unknown>;
  const rawDisplay =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    (typeof meta.user_name === 'string' && meta.user_name.trim()) ||
    (user.email ? user.email.split('@')[0] : '') ||
    'VOLEXMC Player';
  const rawAvatar =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    (typeof meta.picture === 'string' && meta.picture.trim()) ||
    '';
  const emailVerified = Boolean(user.email_confirmed_at || user.confirmed_at);

  return {
    id: user.id,
    uid: user.id,
    email: user.email ?? null,
    displayName: rawDisplay,
    photoURL: rawAvatar,
    emailVerified,
  };
}

export async function getCurrentAccessToken(): Promise<string | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) return null;
    const session: Session | null = data.session;
    return session?.access_token ?? null;
  } catch {
    return null;
  }
}

export function isEmbeddedInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}
