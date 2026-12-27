import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, Crown, Loader2, Lock, Mail, ShieldCheck, User } from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { MinecraftLinkCard } from '../components/MinecraftLinkCard';
import { validateMinecraftUsername } from '../utils/storeLogic';
import { isFirebaseConfigured } from '../lib/firebase';

export function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const {
    user,
    userProfile,
    signInWithGoogle,
    signInWithEmail,
    registerWithEmail,
    updateMinecraftUsername,
  } = useStore();
  const navigate = useNavigate();

  const [ign, setIgn] = useState(userProfile?.minecraftUsername || '');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const handleGoogleAuth = async () => {
    if (loading) return;
    setError('');
    setInfo('');
    setLoading(true);
    try {
      await signInWithGoogle();
      if (mode === 'login') {
        navigate('/dashboard');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError('');
    setInfo('');
    if (!email.trim() || password.length < 6) {
      setError('Enter a valid email and a password of at least 6 characters.');
      return;
    }
    setLoading(true);
    try {
      if (mode === 'login') {
        await signInWithEmail(email.trim(), password);
        navigate('/dashboard');
      } else {
        const result = await registerWithEmail(email.trim(), password, displayName.trim());
        if (result.needsEmailConfirmation) {
          setInfo(
            'Account created! Check your email inbox to confirm your address before signing in.'
          );
        } else {
          navigate('/dashboard');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveIgn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const check = validateMinecraftUsername(ign);
    if (!check.valid) {
      setError(check.error || 'Enter a valid Minecraft username.');
      return;
    }
    setLoading(true);
    try {
      await updateMinecraftUsername(check.cleaned);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save Minecraft username.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="max-w-lg mx-auto px-4 py-14">
      <div className="volex-panel rounded-2xl p-6 sm:p-8 space-y-6">
        <div className="text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-violet-600 to-indigo-700 border border-violet-400/50 flex items-center justify-center mx-auto shadow-[0_0_24px_rgba(139,92,246,0.45)]">
            <Crown className="w-6 h-6 text-amber-300" aria-hidden="true" />
          </div>
          <h1 className="font-display text-2xl font-extrabold text-white">
            {mode === 'login' ? 'Welcome Back' : 'Create Your Account'}
          </h1>
          <p className="text-xs text-slate-300">
            Track orders, link your Minecraft username, and open support tickets securely.
          </p>
        </div>

        {!isFirebaseConfigured && !user && (
          <div
            role="alert"
            className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-400/35 text-xs text-amber-100 flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              Firebase authentication is not configured yet. Set{' '}
              <code className="text-amber-300 font-mono-nums">VITE_FIREBASE_API_KEY</code>,{' '}
              <code className="text-amber-300 font-mono-nums">VITE_FIREBASE_AUTH_DOMAIN</code>, and{' '}
              <code className="text-amber-300 font-mono-nums">VITE_FIREBASE_PROJECT_ID</code>.
            </span>
          </div>
        )}

        {!user ? (
          <div className="space-y-4">
            <button
              type="button"
              onClick={handleGoogleAuth}
              disabled={loading || !isFirebaseConfigured}
              className="w-full py-3 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-900 font-bold text-sm flex items-center justify-center gap-2.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              {loading && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>Continue with Google</span>
            </button>

            <div className="flex items-center gap-3 text-[11px] uppercase tracking-wider text-slate-500">
              <div className="flex-1 h-px bg-white/10" />
              <span>or with email</span>
              <div className="flex-1 h-px bg-white/10" />
            </div>

            <form onSubmit={handleEmailAuth} className="space-y-3">
              {mode === 'register' && (
                <div>
                  <label htmlFor="auth-name" className="block text-xs font-semibold text-slate-200 mb-1">
                    Display Name
                  </label>
                  <div className="relative">
                    <User
                      className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      id="auth-name"
                      type="text"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="e.g. Alex"
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#070918] border border-violet-500/30 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-violet-400"
                    />
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="auth-email" className="block text-xs font-semibold text-slate-200 mb-1">
                  Email Address
                </label>
                <div className="relative">
                  <Mail
                    className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    id="auth-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="player@example.com"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#070918] border border-violet-500/30 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-violet-400"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="auth-password" className="block text-xs font-semibold text-slate-200 mb-1">
                  Password
                </label>
                <div className="relative">
                  <Lock
                    className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    id="auth-password"
                    type="password"
                    required
                    minLength={6}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 6 characters"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#070918] border border-violet-500/30 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-violet-400"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading || !isFirebaseConfigured}
                className="volex-glow-btn w-full py-2.5 rounded-xl text-sm font-bold text-white cursor-pointer disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>{mode === 'login' ? 'Sign In' : 'Create Account'}</span>
              </button>
            </form>

            <div className="flex items-center justify-center gap-2 text-xs text-slate-400 pt-1">
              <ShieldCheck className="w-4 h-4 text-violet-400" aria-hidden="true" />
              <span>Protected by Firebase Authentication</span>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <form onSubmit={handleSaveIgn} className="space-y-4">
              <div className="p-3.5 rounded-xl bg-[#070918] border border-violet-500/30 text-xs text-slate-300">
                Signed in as <strong className="text-white">{user.email}</strong>
              </div>

              <div>
                <label htmlFor="auth-ign" className="block text-xs font-semibold text-slate-200 mb-1.5">
                  Link Your Minecraft Username (Optional)
                </label>
                <input
                  id="auth-ign"
                  type="text"
                  value={ign}
                  onChange={(e) => setIgn(e.target.value)}
                  placeholder="e.g. Steve_99"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#070918] border border-violet-500/30 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-violet-400"
                />
              </div>

              <div className="flex gap-3">
                <button
                  type="submit"
                  disabled={loading}
                  className="volex-glow-btn flex-1 py-2.5 rounded-xl text-sm font-semibold text-white cursor-pointer"
                >
                  Save &amp; Open Dashboard
                </button>
                <Link
                  to="/store"
                  className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-200 flex items-center"
                >
                  Store
                </Link>
              </div>
            </form>

            <MinecraftLinkCard compact />
          </div>
        )}

        {info && (
          <div role="status" className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/35 text-xs text-emerald-200">
            {info}
          </div>
        )}

        {error && (
          <div role="alert" className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/35 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="pt-4 border-t border-white/10 text-center text-xs text-slate-400">
          {mode === 'login' ? (
            <>
              New to VOLEXMC?{' '}
              <Link to="/register" className="text-violet-300 hover:text-white font-semibold">
                Register an account
              </Link>
            </>
          ) : (
            <>
              Already have an account?{' '}
              <Link to="/login" className="text-violet-300 hover:text-white font-semibold">
                Login
              </Link>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
