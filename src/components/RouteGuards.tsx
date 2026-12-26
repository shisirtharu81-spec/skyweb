import React from 'react';
import { Link, Navigate } from 'react-router-dom';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useStore } from '../context/StoreContext';

function AuthLoadingView({ label }: { label: string }) {
  return (
    <main className="max-w-lg mx-auto px-4 py-16 text-center">
      <div className="volex-panel rounded-2xl p-8 flex flex-col items-center gap-3">
        <Loader2 className="w-7 h-7 animate-spin text-violet-400" aria-hidden="true" />
        <p className="text-sm text-slate-300">{label}</p>
      </div>
    </main>
  );
}

function UnauthorizedAccessView({
  email,
  onLogout,
}: {
  email?: string | null;
  onLogout: () => void;
}) {
  return (
    <main className="min-h-[80vh] flex items-center justify-center px-4 py-14">
      <section
        role="alert"
        aria-labelledby="unauthorized-access-title"
        className="volex-panel max-w-md w-full rounded-2xl p-7 text-center space-y-5 border border-rose-500/40"
      >
        <div className="w-14 h-14 rounded-2xl bg-rose-500/15 border border-rose-400/45 flex items-center justify-center mx-auto shadow-[0_0_24px_rgba(244,63,94,0.28)]">
          <AlertTriangle className="w-7 h-7 text-rose-400" aria-hidden="true" />
        </div>
        <div className="space-y-2">
          <span className="inline-block px-2.5 py-0.5 rounded-md bg-rose-500/15 border border-rose-500/35 text-[10px] font-bold tracking-widest uppercase text-rose-300">
            403 · Unauthorized Access
          </span>
          <h1
            id="unauthorized-access-title"
            className="font-display text-2xl font-extrabold text-white"
          >
            Access Denied
          </h1>
          <p className="text-xs text-slate-300 leading-relaxed">
            Your signed-in account
            {email ? (
              <>
                {' '}
                (<strong className="text-white">{email}</strong>)
              </>
            ) : null}{' '}
            has standard player permissions and cannot access administrator pages.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
          <Link
            to="/"
            className="volex-glow-btn flex-1 px-4 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center"
          >
            Return Home
          </Link>
          <Link
            to="/dashboard"
            className="flex-1 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-semibold text-slate-200 inline-flex items-center justify-center"
          >
            Dashboard
          </Link>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="text-xs font-medium text-rose-300 hover:text-rose-200 underline cursor-pointer"
        >
          Sign out of player account
        </button>
      </section>
    </main>
  );
}

/**
 * Allows only authenticated players (or admins).
 * Waits for authReady to avoid flashing protected UI.
 */
export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { authReady, user } = useStore();
  if (!authReady) {
    return <AuthLoadingView label="Loading your account..." />;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

/**
 * Allows only verified ADMIN accounts.
 * - Logged out visitor -> redirect to /admin/login
 * - Normal signed-in USER -> 403 Access Denied (no admin login link shown)
 * - Verified ADMIN -> render admin route
 */
export function AdminRoute({ children }: { children: React.ReactNode }) {
  const { authReady, adminAuthChecked, adminRoleChecked, user, isAdmin, logout } = useStore();
  if (!authReady || !adminAuthChecked || !adminRoleChecked) {
    return <AuthLoadingView label="Verifying administrator permissions..." />;
  }
  if (isAdmin) {
    return <>{children}</>;
  }
  if (!user) {
    return <Navigate to="/admin/login" replace />;
  }
  return <UnauthorizedAccessView email={user.email} onLogout={() => void logout()} />;
}

/**
 * Prevents normal signed-in USER accounts from viewing or attempting the admin login portal.
 * - Verified ADMIN -> redirect straight to /admin
 * - Normal signed-in USER -> 403 Access Denied
 * - Logged out visitor -> render /admin/login
 */
export function AdminLoginRoute({ children }: { children: React.ReactNode }) {
  const { authReady, adminAuthChecked, adminRoleChecked, user, isAdmin, logout } = useStore();
  if (!authReady || !adminAuthChecked || !adminRoleChecked) {
    return <AuthLoadingView label="Checking authentication status..." />;
  }
  if (isAdmin) {
    return <Navigate to="/admin" replace />;
  }
  if (user) {
    return <UnauthorizedAccessView email={user.email} onLogout={() => void logout()} />;
  }
  return <>{children}</>;
}
