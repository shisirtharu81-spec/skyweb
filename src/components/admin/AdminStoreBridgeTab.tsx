import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Plug,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
  Unlink,
} from 'lucide-react';
import { useStore } from '../../context/StoreContext';
import { useToast } from '../ToastProvider';
import { ConfirmDialog } from '../ConfirmDialog';
import type { StoreBridgeStatus } from '../../types/store';

function formatRelativePing(iso: string | null): string {
  if (!iso) return 'Never pinged';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'Just now';
  const secs = Math.floor(ms / 1000);
  if (secs < 5) return 'Just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(iso).toLocaleString();
}

export function AdminStoreBridgeTab({
  onStatus,
}: {
  onStatus: (msg: string) => void;
}) {
  const { adminFetch, products } = useStore();
  const { showToast } = useToast();

  const [bridge, setBridge] = useState<StoreBridgeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const [showCode, setShowCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Test order state
  const [testPlayer, setTestPlayer] = useState('');
  const [testProductId, setTestProductId] = useState('');
  const [testCommandsText, setTestCommandsText] = useState(
    'say StoreBridge test order received for %player%'
  );
  const [creatingTest, setCreatingTest] = useState(false);

  // Filters
  const [orderFilter, setOrderFilter] = useState<
    'ALL' | 'AWAITING_VERIFICATION' | 'PENDING_PAYMENT' | 'PENDING' | 'CLAIMED' | 'REJECTED' | 'FAILED'
  >('ALL');
  const [accountSearch, setAccountSearch] = useState('');
  const [pendingAction, setPendingAction] = useState<
    | { type: 'delete-order'; id: string; label: string }
    | { type: 'unlink-account'; id: string; label: string }
    | null
  >(null);

  const fetchStatus = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const res = await adminFetch('/api/admin/storebridge/status');
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || 'Failed to load StoreBridge status.');
        }
        const data = (await res.json()) as StoreBridgeStatus;
        setBridge(data);
        setError('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to reach StoreBridge API.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [adminFetch]
  );

  useEffect(() => {
    void fetchStatus(false);
    const timer = setInterval(() => {
      void fetchStatus(true);
    }, 5000);
    return () => clearInterval(timer);
  }, [fetchStatus]);

  const handleCopy = async (value: string, key: 'code' | string) => {
    try {
      await navigator.clipboard.writeText(value);
      if (key === 'code') {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
        showToast({ tone: 'success', title: 'PAIRING_CODE copied' });
      } else {
        setCopiedEndpoint(key);
        setTimeout(() => setCopiedEndpoint(null), 1800);
      }
    } catch {
      showToast({ tone: 'error', title: 'Clipboard blocked by browser' });
    }
  };

  const handleRegeneratePairingCode = async () => {
    setConfirmRegenerate(false);
    setRegenerating(true);
    try {
      const res = await adminFetch('/api/admin/storebridge/pairing-code', {
        method: 'POST',
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || 'Failed to regenerate PAIRING_CODE.');
      }
      const data = (await res.json()) as StoreBridgeStatus;
      setBridge(data);
      setShowCode(true);
      onStatus('Generated a new secret PAIRING_CODE. Update config.yml on your Minecraft server.');
      showToast({
        tone: 'success',
        title: 'Pairing code regenerated',
        description: 'Copy it into your StoreBridge plugin config.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to regenerate pairing code.';
      setError(msg);
      showToast({ tone: 'error', title: 'Regenerate failed', description: msg });
    } finally {
      setRegenerating(false);
    }
  };

  const handleToggleAutoQueue = async (nextVal: boolean) => {
    setSavingSettings(true);
    try {
      const res = await adminFetch('/api/admin/storebridge/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoQueueOnUnverifiedOrder: nextVal }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || 'Failed to update StoreBridge settings.');
      }
      const data = (await res.json()) as StoreBridgeStatus;
      setBridge(data);
      onStatus(
        nextVal
          ? 'Unverified checkout orders will now queue in StoreBridge immediately.'
          : 'Orders will only queue in StoreBridge after Admin verifies the manual eSewa QR payment.'
      );
    } catch (err) {
      showToast({
        tone: 'error',
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Could not update setting.',
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSelectTestProduct = (productId: string) => {
    setTestProductId(productId);
    const prod = products.find((p) => p.id === productId);
    if (prod) {
      const cmds =
        prod.deliveryCommands && prod.deliveryCommands.length > 0
          ? prod.deliveryCommands.join('\n')
          : `volex fulfill %player% ${prod.id} 1`;
      setTestCommandsText(cmds);
    }
  };

  const handleCreateTestOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setCreatingTest(true);
    try {
      const commands = testCommandsText
        .split(/\r?\n/)
        .map((c) => c.trim())
        .filter(Boolean);
      const res = await adminFetch('/api/admin/storebridge/test-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: testPlayer.trim(),
          productId: testProductId || undefined,
          commands,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as StoreBridgeStatus & {
        error?: string;
        order?: { id: string; player: string };
      };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to create test order.');
      }
      setBridge(data);
      onStatus(`Queued PENDING StoreBridge test order ${data.order?.id || ''} for ${testPlayer.trim()}.`);
      showToast({
        tone: 'success',
        title: 'Test order queued (PENDING)',
        description: `Waiting for StoreBridge plugin to poll for ${testPlayer.trim()}.`,
      });
      setTestPlayer('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create test order.';
      setError(msg);
      showToast({ tone: 'error', title: 'Test order failed', description: msg });
    } finally {
      setCreatingTest(false);
    }
  };

  const handleConfirmPendingAction = async () => {
    if (!pendingAction) return;
    const action = pendingAction;
    setPendingAction(null);
    try {
      const url =
        action.type === 'delete-order'
          ? `/api/admin/storebridge/orders/${encodeURIComponent(action.id)}`
          : `/api/admin/storebridge/linked-accounts/${encodeURIComponent(action.id)}`;
      const res = await adminFetch(url, { method: 'DELETE' });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || 'Action failed.');
      }
      const data = (await res.json()) as StoreBridgeStatus;
      setBridge(data);
      onStatus(
        action.type === 'delete-order'
          ? `Removed StoreBridge order ${action.id}.`
          : `Unlinked Minecraft account ${action.label}.`
      );
      showToast({ tone: 'success', title: 'Updated successfully' });
    } catch (err) {
      showToast({
        tone: 'error',
        title: 'Action failed',
        description: err instanceof Error ? err.message : 'Unable to complete request.',
      });
    }
  };

  const filteredOrders = useMemo(() => {
    const list = bridge?.orders || [];
    if (orderFilter === 'ALL') return list;
    return list.filter((o) => o.status === orderFilter);
  }, [bridge?.orders, orderFilter]);

  const filteredAccounts = useMemo(() => {
    const list = bridge?.linkedAccounts || [];
    const q = accountSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((a) =>
      `${a.minecraft_username} ${a.minecraft_uuid} ${a.user_id}`.toLowerCase().includes(q)
    );
  }, [bridge?.linkedAccounts, accountSearch]);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const endpoints = [
    {
      method: 'GET',
      path: '/api/plugin/orders/pending',
      desc: 'Fetch all PENDING orders with commands',
    },
    {
      method: 'POST',
      path: '/api/plugin/orders/claimed',
      desc: 'Mark executed order as CLAIMED ({ "id": "..." })',
    },
    {
      method: 'POST',
      path: '/api/plugin/auth/verify',
      desc: 'Verify /auth code & link UUID ({ "uuid", "player", "code" })',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Connection Status */}
      <section className="volex-panel rounded-2xl p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-violet-600/20 border border-violet-400/40 flex items-center justify-center shrink-0">
              <Plug className="w-5 h-5 text-violet-300" />
            </div>
            <div>
              <h2 className="font-display text-lg font-bold text-white flex flex-wrap items-center gap-2">
                <span>Minecraft Server · StoreBridge Plugin</span>
                <span className="px-2 py-0.5 rounded-lg bg-cyan-500/15 border border-cyan-400/35 text-[11px] font-mono-nums font-semibold text-cyan-200">
                  play.volex.indevs.in
                </span>
              </h2>
              <p className="text-xs text-slate-400">
                Pairing authentication, live plugin heartbeat (30s window), account linking, and command queue.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <div
              className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl border text-xs font-bold ${
                bridge?.online
                  ? 'bg-emerald-500/15 border-emerald-400/45 text-emerald-300'
                  : 'bg-rose-500/12 border-rose-400/35 text-rose-300'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  bridge?.online ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
                }`}
              />
              <span>{bridge?.online ? 'Online' : 'Offline'}</span>
            </div>
            <button
              type="button"
              onClick={() => void fetchStatus(false)}
              disabled={refreshing}
              className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-semibold text-slate-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="p-3 rounded-xl bg-rose-500/12 border border-rose-500/35 text-xs text-rose-200">
            {error}
          </div>
        )}

        {bridge && bridge.pairingCodeConfigured === false && (
          <div role="alert" className="p-3 rounded-xl bg-amber-500/12 border border-amber-400/40 text-xs text-amber-100">
            <strong className="font-semibold">Configuration required:</strong>{' '}
            Missing <code className="font-mono-nums">PAIRING_CODE</code>. Set{' '}
            <code className="font-mono-nums">PAIRING_CODE</code> in your server environment
            variables (or generate one below) before connecting the Minecraft plugin.
          </div>
        )}

        {bridge && bridge.warnings && bridge.warnings.length > 0 && (
          <div className="p-3 rounded-xl bg-white/5 border border-white/10 text-[11px] text-amber-200/90 space-y-1">
            {bridge.warnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        )}

        {/* Quick Stats */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="p-3.5 rounded-xl bg-[#070918] border border-white/10">
            <div className="text-[11px] text-slate-400">Last Plugin Ping</div>
            <div className="text-sm font-bold text-white mt-0.5 font-mono-nums">
              {loading ? 'Loading...' : formatRelativePing(bridge?.lastPluginPingAt || null)}
            </div>
            <div className="text-[10px] text-slate-500 truncate mt-0.5">
              {bridge?.lastPluginEndpoint || 'Awaiting first X-Pairing-Code request'}
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-[#070918] border border-amber-400/25">
            <div className="text-[11px] text-amber-300">Awaiting Verification</div>
            <div className="text-xl font-extrabold text-amber-200 font-mono-nums mt-0.5">
              {(bridge?.awaitingVerificationCount ?? 0) + (bridge?.pendingPaymentCount ?? 0)}
            </div>
            <div className="text-[10px] text-slate-500">Blocked from plugin poll</div>
          </div>
          <div className="p-3.5 rounded-xl bg-[#070918] border border-cyan-400/25">
            <div className="text-[11px] text-cyan-300">Pending Delivery</div>
            <div className="text-xl font-extrabold text-cyan-200 font-mono-nums mt-0.5">
              {bridge?.pendingCount ?? 0}
            </div>
            <div className="text-[10px] text-slate-500">Served to plugin poll</div>
          </div>
          <div className="p-3.5 rounded-xl bg-[#070918] border border-emerald-400/25">
            <div className="text-[11px] text-emerald-300">Claimed / Failed</div>
            <div className="text-xl font-extrabold text-emerald-200 font-mono-nums mt-0.5">
              {bridge?.claimedCount ?? 0}{' '}
              <span className="text-sm text-rose-300">/ {bridge?.failedCount ?? 0}</span>
            </div>
            <div className="text-[10px] text-slate-500">Executed / failed</div>
          </div>
          <div className="p-3.5 rounded-xl bg-[#070918] border border-violet-400/25">
            <div className="text-[11px] text-violet-300">Linked Accounts</div>
            <div className="text-xl font-extrabold text-violet-200 font-mono-nums mt-0.5">
              {bridge?.linkedAccountsCount ?? 0}
            </div>
            <div className="text-[10px] text-slate-500">Verified via /auth</div>
          </div>
        </div>

        {/* Pairing Code Manager */}
        <div className="p-4 rounded-xl bg-[#070918] border border-violet-500/35 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-amber-300" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Secret PAIRING_CODE (Header: X-Pairing-Code)
              </span>
            </div>
            <span className="text-[11px] text-slate-400 inline-flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              Verified timing-safe on every plugin request
            </span>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <div className="flex-1 min-w-0 flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-[#0d1128] border border-white/15">
              <code className="flex-1 truncate text-xs font-mono-nums text-cyan-200">
                {bridge
                  ? showCode
                    ? bridge.pairingCode
                    : bridge.maskedPairingCode
                  : 'Loading...'}
              </code>
              <button
                type="button"
                onClick={() => setShowCode((v) => !v)}
                aria-label={showCode ? 'Hide pairing code' : 'Show pairing code'}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                {showCode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <button
              type="button"
              disabled={!bridge}
              onClick={() => bridge && void handleCopy(bridge.pairingCode, 'code')}
              className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCode ? 'Copied' : 'Copy Code'}</span>
            </button>
            <button
              type="button"
              disabled={regenerating}
              onClick={() => setConfirmRegenerate(true)}
              className="volex-glow-btn px-4 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${regenerating ? 'animate-spin' : ''}`} />
              <span>{regenerating ? 'Generating...' : 'Regenerate'}</span>
            </button>
          </div>

          <label className="pt-2 flex items-start gap-2.5 text-xs text-slate-300 cursor-pointer border-t border-white/10">
            <input
              type="checkbox"
              disabled={savingSettings || !bridge}
              checked={Boolean(bridge?.autoQueueOnUnverifiedOrder)}
              onChange={(e) => void handleToggleAutoQueue(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              <strong className="text-white">Queue unverified manual checkout orders immediately</strong>{' '}
              (OFF by default for security: only Admin-approved manual eSewa QR orders enter the plugin&apos;s <code className="text-cyan-300">PENDING</code> queue).
            </span>
          </label>
        </div>

        {/* Plugin Endpoints Reference */}
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
            StoreBridge Plugin API Endpoints
          </h3>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-2.5">
            {endpoints.map((ep) => {
              const fullUrl = `${origin}${ep.path}`;
              return (
                <div
                  key={ep.path}
                  className="p-3 rounded-xl bg-[#070918] border border-white/10 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="px-2 py-0.5 rounded bg-violet-500/20 border border-violet-400/35 text-[10px] font-bold text-violet-200">
                      {ep.method}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopy(fullUrl, ep.path)}
                      className="text-[11px] text-slate-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      {copiedEndpoint === ep.path ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>{copiedEndpoint === ep.path ? 'Copied' : 'Copy URL'}</span>
                    </button>
                  </div>
                  <div className="text-xs font-mono-nums text-cyan-200 truncate">{ep.path}</div>
                  <div className="text-[11px] text-slate-400">{ep.desc}</div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Manual Test Order Trigger */}
      <section className="volex-panel rounded-2xl p-5 space-y-4">
        <div className="flex items-center gap-2.5">
          <Terminal className="w-5 h-5 text-cyan-300" />
          <div>
            <h2 className="font-display text-base font-bold text-white">
              Trigger Manual Test Order
            </h2>
            <p className="text-xs text-slate-400">
              Queue a PENDING command order directly for your StoreBridge plugin to pick up and execute.
            </p>
          </div>
        </div>

        <form onSubmit={handleCreateTestOrder} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="sb-test-player" className="block text-xs text-slate-300 mb-1">
                Minecraft Username
              </label>
              <input
                id="sb-test-player"
                type="text"
                required
                value={testPlayer}
                onChange={(e) => setTestPlayer(e.target.value)}
                placeholder="e.g. xd_suraj"
                className="w-full px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
              />
            </div>
            <div>
              <label htmlFor="sb-test-product" className="block text-xs text-slate-300 mb-1">
                Load Commands from Product (Optional)
              </label>
              <select
                id="sb-test-product"
                value={testProductId}
                onChange={(e) => handleSelectTestProduct(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
              >
                <option value="">Custom command...</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.deliveryCommands?.length || 0} cmds)
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="sb-test-commands" className="block text-xs text-slate-300 mb-1">
              Commands (one per line, use <code className="text-cyan-300">%player%</code>)
            </label>
            <textarea
              id="sb-test-commands"
              rows={3}
              required
              value={testCommandsText}
              onChange={(e) => setTestCommandsText(e.target.value)}
              placeholder={'lp user %player% parent addtemp vip 30d\ncoinsengine give %player% coins 500'}
              className="w-full px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white font-mono-nums"
            />
          </div>

          <button
            type="submit"
            disabled={creatingTest}
            className="volex-glow-btn px-5 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{creatingTest ? 'Queuing...' : 'Queue Test Order (PENDING)'}</span>
          </button>
        </form>
      </section>

      {/* StoreBridge Orders Queue */}
      <section className="volex-panel rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-white">
              StoreBridge Orders Queue ({filteredOrders.length})
            </h2>
            <p className="text-xs text-slate-400">
              Live command queue served to <code className="text-cyan-300">GET /api/plugin/orders/pending</code>.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(['ALL', 'AWAITING_VERIFICATION', 'PENDING', 'CLAIMED', 'REJECTED', 'FAILED'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setOrderFilter(st)}
                className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer ${
                  orderFilter === st
                    ? 'volex-glow-btn text-white'
                    : 'bg-[#070918] border border-white/10 text-slate-300 hover:text-white'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
        </div>

        {filteredOrders.length === 0 ? (
          <p className="text-xs text-slate-400 py-3">No orders in this queue view yet.</p>
        ) : (
          <div className="overflow-x-auto max-h-[380px]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-3">Order / Txn UUID</th>
                  <th className="py-2 pr-3">Player</th>
                  <th className="py-2 pr-3">Product / NPR</th>
                  <th className="py-2 pr-3">Commands</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Paid At</th>
                  <th className="py-2 pr-3">Claimed</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredOrders.map((ord) => (
                  <tr key={ord.id} className="hover:bg-white/[0.02] align-top">
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      <div className="font-mono-nums text-slate-200 font-semibold">{ord.id}</div>
                      {ord.transaction_uuid && (
                        <div className="text-[10px] font-mono-nums text-slate-400 truncate max-w-[160px]" title={ord.transaction_uuid}>
                          {ord.transaction_uuid}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-semibold text-cyan-300 whitespace-nowrap">
                      {ord.player}
                    </td>
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      <div className="text-slate-200">{ord.product_id}</div>
                      {typeof ord.amount_npr === 'number' && (
                        <div className="text-[11px] font-mono-nums text-amber-300">
                          NPR {ord.amount_npr.toFixed(2)}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 max-w-[300px]">
                      <div className="space-y-0.5">
                        {ord.commands.map((cmd, idx) => (
                          <code
                            key={`${ord.id}-${idx}`}
                            className="block text-[11px] font-mono-nums text-slate-300 truncate"
                            title={cmd}
                          >
                            {cmd}
                          </code>
                        ))}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded border text-[10px] font-bold ${
                          ord.status === 'CLAIMED'
                            ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                            : ord.status === 'PENDING'
                              ? 'bg-cyan-500/15 border-cyan-400/40 text-cyan-300'
                              : ord.status === 'AWAITING_VERIFICATION' || ord.status === 'PENDING_PAYMENT'
                                ? 'bg-amber-500/15 border-amber-400/40 text-amber-300'
                                : 'bg-rose-500/15 border-rose-400/40 text-rose-300'
                        }`}
                      >
                        {ord.status}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 font-mono-nums text-[11px] text-slate-400 whitespace-nowrap">
                      {ord.paid_at ? ord.paid_at.replace('T', ' ').slice(0, 19) : '—'}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-nums text-[11px] text-slate-400 whitespace-nowrap">
                      {ord.claimed_at ? ord.claimed_at.replace('T', ' ').slice(0, 19) : '—'}
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          setPendingAction({
                            type: 'delete-order',
                            id: ord.id,
                            label: ord.id,
                          })
                        }
                        aria-label={`Delete order ${ord.id}`}
                        className="p-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Linked Minecraft Accounts */}
      <section className="volex-panel rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-cyan-300" />
            <h2 className="font-display text-base font-bold text-white">
              Linked Minecraft Accounts ({filteredAccounts.length})
            </h2>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={accountSearch}
              onChange={(e) => setAccountSearch(e.target.value)}
              placeholder="Search IGN, UUID, or user..."
              className="pl-9 pr-3 py-1.5 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
            />
          </div>
        </div>

        {filteredAccounts.length === 0 ? (
          <p className="text-xs text-slate-400 py-3">
            No Minecraft accounts verified via <code className="text-cyan-300">/auth &lt;CODE&gt;</code> yet.
          </p>
        ) : (
          <div className="overflow-x-auto max-h-[320px]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-3">Username</th>
                  <th className="py-2 pr-3">Minecraft UUID</th>
                  <th className="py-2 pr-3">Website User ID</th>
                  <th className="py-2 pr-3">Linked At</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredAccounts.map((acc) => (
                  <tr key={acc.id} className="hover:bg-white/[0.02]">
                    <td className="py-2.5 pr-3 font-semibold text-cyan-300 whitespace-nowrap">
                      {acc.minecraft_username}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-nums text-[11px] text-slate-300 whitespace-nowrap">
                      {acc.minecraft_uuid}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-nums text-[11px] text-slate-400 whitespace-nowrap">
                      {acc.user_id}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-nums text-[11px] text-slate-400 whitespace-nowrap">
                      {acc.linked_at.replace('T', ' ').slice(0, 19)}
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          setPendingAction({
                            type: 'unlink-account',
                            id: acc.id,
                            label: acc.minecraft_username,
                          })
                        }
                        className="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 inline-flex items-center gap-1 cursor-pointer text-[11px]"
                      >
                        <Unlink className="w-3 h-3" />
                        <span>Unlink</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmRegenerate}
        title="Regenerate PAIRING_CODE?"
        message="This immediately invalidates the old X-Pairing-Code. Update config.yml in your StoreBridge Minecraft plugin right after regenerating."
        confirmLabel="Regenerate"
        onConfirm={() => void handleRegeneratePairingCode()}
        onCancel={() => setConfirmRegenerate(false)}
      />

      <ConfirmDialog
        open={Boolean(pendingAction)}
        title={
          pendingAction?.type === 'delete-order'
            ? 'Remove StoreBridge Order?'
            : 'Unlink Minecraft Account?'
        }
        message={
          pendingAction?.type === 'delete-order'
            ? `Remove "${pendingAction.label}" from the StoreBridge queue?`
            : `Unlink "${pendingAction?.label || ''}" from its website account?`
        }
        confirmLabel={pendingAction?.type === 'delete-order' ? 'Remove' : 'Unlink'}
        onConfirm={() => void handleConfirmPendingAction()}
        onCancel={() => setPendingAction(null)}
      />
    </div>
  );
}
