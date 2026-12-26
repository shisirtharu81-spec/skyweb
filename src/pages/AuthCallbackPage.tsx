import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';

export function AuthCallbackPage() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [message, setMessage] = useState('Completing Supabase sign-in...');

  useEffect(() => {
    let active = true;

    const finishAuth = async () => {
      const currentUrl = new URL(window.location.href);
      const code = currentUrl.searchParams.get('code');
      const errorDesc =
        currentUrl.searchParams.get('error_description') ||
        currentUrl.searchParams.get('error');

      // Popup flow (AI Studio preview iframe): forward callback params to same-origin opener
      if (window.opener && window.opener !== window) {
        try {
          if (errorDesc) {
            window.opener.postMessage(
              { type: 'SUPABASE_OAUTH_ERROR', error: errorDesc },
              window.location.origin
            );
            setStatus('error');
            setMessage(errorDesc);
            setTimeout(() => window.close(), 1200);
            return;
          }
          window.opener.postMessage(
            {
              type: 'SUPABASE_OAUTH_CALLBACK',
              code: code || null,
              href: window.location.href,
            },
            window.location.origin
          );
          setStatus('success');
          setMessage('Sign-in verified! Closing window...');
          setTimeout(() => window.close(), 350);
          return;
        } catch {
          // Fall through to direct exchange if opener communication fails
        }
      }

      if (errorDesc) {
        if (!active) return;
        setStatus('error');
        setMessage(errorDesc);
        return;
      }

      if (!supabase) {
        if (!active) return;
        setStatus('error');
        setMessage(
          'Supabase environment variables (VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY) are not configured.'
        );
        return;
      }

      try {
        if (code) {
          const { error } = await supabase.auth.exchangeCodeForSession(code);
          if (error) throw error;
        } else {
          // Allow detectSessionInUrl hash-token fallback to settle
          const { data, error } = await supabase.auth.getSession();
          if (error) throw error;
          if (!data.session) {
            throw new Error('No authentication session returned from Google OAuth.');
          }
        }
        if (!active) return;
        setStatus('success');
        setMessage('Signed in! Redirecting to your dashboard...');
        navigate('/dashboard', { replace: true });
      } catch (err) {
        if (!active) return;
        setStatus('error');
        setMessage(
          err instanceof Error ? err.message : 'Unable to complete Google sign-in.'
        );
      }
    };

    void finishAuth();
    return () => {
      active = false;
    };
  }, [navigate]);

  return (
    <main className="max-w-md mx-auto px-4 py-16">
      <div className="volex-panel rounded-2xl p-8 text-center space-y-4">
        {status === 'loading' && (
          <Loader2 className="w-8 h-8 animate-spin text-violet-400 mx-auto" aria-hidden="true" />
        )}
        {status === 'success' && (
          <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" aria-hidden="true" />
        )}
        {status === 'error' && (
          <AlertTriangle className="w-8 h-8 text-rose-400 mx-auto" aria-hidden="true" />
        )}
        <h1 className="font-display text-xl font-bold text-white">
          {status === 'loading'
            ? 'Signing You In'
            : status === 'success'
              ? 'Authentication Complete'
              : 'Sign-In Issue'}
        </h1>
        <p className="text-xs text-slate-300 leading-relaxed">{message}</p>
        {status === 'error' && (
          <Link
            to="/login"
            className="volex-glow-btn inline-flex items-center justify-center px-5 py-2.5 rounded-xl text-xs font-bold text-white"
          >
            Back to Login
          </Link>
        )}
      </div>
    </main>
  );
}
