import React, { useCallback, useEffect, useState } from 'react';
import { Check, CheckCircle2, Copy, Link2, Loader2, RefreshCw, Unlink } from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { useToast } from './ToastProvider';
import type { LinkedAccountItem } from '../types/store';

interface LinkCodePayload {
  code: string;
  expires_at: string;
  command: string;
}

export function MinecraftLinkCard({
  compact = false,
  onAccountChange,
}: {
  compact?: boolean;
  onAccountChange?: (account: LinkedAccountItem | null) => void;
}) {
  const { user, userProfile, playerFetch } = useStore();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [linkedAccount, setLinkedAccount] = useState<LinkedAccountItem | null>(null);
  const [activeCode, setActiveCode] = useState<LinkCodePayload | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fetchLinkStatus = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const res = await playerFetch('/api/account/link-status');
      if (!res.ok) return;
      const data = (await res.json()) as {
        linked: boolean;
        account: LinkedAccountItem | null;
        activeCode: LinkCodePayload | null;
      };
      setLinkedAccount(data.account || null);
      setActiveCode(data.activeCode || null);
      onAccountChange?.(data.account || null);
    } catch {
      // silent refresh failure
    } finally {
      setLoading(false);
    }
  }, [user, playerFetch, onAccountChange]);

  useEffect(() => {
    void fetchLinkStatus();
  }, [fetchLinkStatus]);

  useEffect(() => {
    if (!activeCode) return;
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [activeCode]);

  const remainingSecs = activeCode
    ? Math.max(0, Math.floor((new Date(activeCode.expires_at).getTime() - nowMs) / 1000))
    : 0;

  const isCodeExpired = Boolean(activeCode && remainingSecs <= 0);

  const handleGenerateCode = async () => {
    setError('');
    setGenerating(true);
    try {
      const res = await playerFetch('/api/account/link-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          minecraftUsername: userProfile?.minecraftUsername || '',
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<LinkCodePayload> & {
        error?: string;
      };
      if (!res.ok || !data.code || !data.expires_at) {
        throw new Error(data.error || 'Could not generate linking code.');
      }
      setActiveCode({
        code: data.code,
        expires_at: data.expires_at,
        command: data.command || `/auth ${data.code}`,
      });
      setNowMs(Date.now());
      showToast({
        tone: 'success',
        title: 'Linking code generated',
        description: `Game mein ye command run karo: /auth ${data.code}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate code.');
    } finally {
      setGenerating(false);
    }
  };

  const handleUnlink = async () => {
    setError('');
    setUnlinking(true);
    try {
      const res = await playerFetch('/api/account/link', { method: 'DELETE' });
      if (!res.ok) throw new Error('Could not unlink account.');
      setLinkedAccount(null);
      onAccountChange?.(null);
      showToast({ tone: 'info', title: 'Minecraft account unlinked' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to unlink account.');
    } finally {
      setUnlinking(false);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      showToast({ tone: 'success', title: 'Command copied', description: cmd });
    } catch {
      showToast({ tone: 'error', title: 'Clipboard blocked by browser' });
    }
  };

  if (!user) return null;

  const mins = Math.floor(remainingSecs / 60);
  const secs = remainingSecs % 60;
  const formattedTimer = `${mins}:${String(secs).padStart(2, '0')}`;

  return (
    <section
      className={`${
        compact ? 'p-4 rounded-xl bg-[#070918] border border-cyan-500/30' : 'volex-panel rounded-2xl p-5'
      } space-y-3`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Link2 className="w-4 h-4 text-cyan-300 shrink-0" aria-hidden="true" />
          <h2 className={compact ? 'text-xs font-bold text-white' : 'font-display text-base font-bold text-white'}>
            Minecraft Account Verification
          </h2>
        </div>
        {linkedAccount && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/40 text-[10px] font-bold text-emerald-300">
            <CheckCircle2 className="w-3 h-3" />
            <span>Linked</span>
          </span>
        )}
      </div>

      {loading && !linkedAccount && !activeCode ? (
        <div className="flex items-center gap-2 text-xs text-slate-400 py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          <span>Checking link status...</span>
        </div>
      ) : linkedAccount ? (
        <div className="space-y-3">
          <div className="p-3 rounded-xl bg-[#070918] border border-emerald-500/30 text-xs space-y-1">
            <div className="text-emerald-300 font-bold">{linkedAccount.minecraft_username}</div>
            <div className="text-[11px] font-mono-nums text-slate-400 truncate">
              UUID: {linkedAccount.minecraft_uuid}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleGenerateCode()}
              disabled={generating}
              className="flex-1 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-semibold text-slate-200 inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${generating ? 'animate-spin' : ''}`} />
              <span>Re-link Account</span>
            </button>
            <button
              type="button"
              onClick={() => void handleUnlink()}
              disabled={unlinking}
              className="px-3 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-xs font-semibold text-rose-200 inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Unlink className="w-3.5 h-3.5" />
              <span>Unlink</span>
            </button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-300 leading-relaxed">
          Verify your in-game Minecraft account using the StoreBridge plugin to sync your UUID and rewards securely.
        </p>
      )}

      {activeCode && !isCodeExpired && (
        <div className="p-3.5 rounded-xl bg-[#0d1128] border border-cyan-400/40 space-y-2">
          <p className="text-xs font-semibold text-cyan-200">
            Join <code className="text-white font-mono-nums">play.volex.indevs.in</code> and run:{' '}
            <code className="px-2 py-0.5 rounded bg-black/50 text-amber-300 font-mono-nums font-bold">
              /auth {activeCode.code}
            </code>
          </p>
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span className="font-mono-nums">Expires in {formattedTimer}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyCommand(`/auth ${activeCode.code}`)}
                className="inline-flex items-center gap-1 text-cyan-300 hover:text-white font-semibold cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              <button
                type="button"
                onClick={() => void fetchLinkStatus()}
                className="text-slate-300 hover:text-white underline cursor-pointer"
              >
                Check Status
              </button>
            </div>
          </div>
        </div>
      )}

      {activeCode && isCodeExpired && (
        <p className="text-xs text-amber-300">
          Your previous code expired. Generate a fresh code below.
        </p>
      )}

      {error && (
        <p role="alert" className="text-xs text-rose-300">
          {error}
        </p>
      )}

      {!linkedAccount && (
        <button
          type="button"
          onClick={() => void handleGenerateCode()}
          disabled={generating}
          className="volex-glow-btn w-full py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
        >
          {generating ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Link2 className="w-3.5 h-3.5" />
          )}
          <span>{generating ? 'Generating Code...' : 'Link Minecraft Account'}</span>
        </button>
      )}
    </section>
  );
}
