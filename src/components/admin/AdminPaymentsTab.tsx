import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Eye,
  Plus,
  Save,
  Search,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useStore } from '../../context/StoreContext';
import { useToast } from '../ToastProvider';
import type {
  EsewaConfigStatus,
  OrderItem,
  PaymentMethodItem,
  PaymentType,
} from '../../types/store';
import { compressImageToDataUrl } from '../../utils/imageHelpers';
import {
  convertInrAmount,
  formatInrPrice,
  parseTimestampToIsoDate,
  sanitizeSlugId,
} from '../../utils/storeLogic';

type VerificationFilter = 'all' | 'awaiting' | 'approved' | 'rejected';

function isAwaitingStatus(status: OrderItem['status']): boolean {
  return status === 'AWAITING_VERIFICATION' || status === 'Pending' || status === 'Under Review';
}

function isApprovedStatus(status: OrderItem['status']): boolean {
  return status === 'Approved' || status === 'Delivered';
}

function isRejectedStatus(status: OrderItem['status']): boolean {
  return status === 'Rejected' || status === 'REJECTED';
}

export function AdminPaymentsTab({
  mode,
  onStatus,
}: {
  mode: 'submissions' | 'settings';
  onStatus: (msg: string) => void;
}) {
  const {
    orders,
    paymentMethods,
    nprPerInrRate,
    adminFetch,
    savePaymentMethod,
    approveManualPayment,
    rejectManualPayment,
  } = useStore();
  const { showToast } = useToast();

  const [esewaStatus, setEsewaStatus] = useState<EsewaConfigStatus | null>(null);
  const [esewaStatusError, setEsewaStatusError] = useState<string | null>(null);

  useEffect(() => {
    if (mode !== 'settings') return;
    let active = true;
    void adminFetch('/api/admin/esewa/config')
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || `Failed to load eSewa configuration (HTTP ${res.status}).`);
        }
        return (await res.json()) as EsewaConfigStatus;
      })
      .then((data) => {
        if (active) {
          setEsewaStatus(data);
          setEsewaStatusError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setEsewaStatusError(
            err instanceof Error ? err.message : 'Unable to load eSewa configuration status.'
          );
        }
      });
    return () => {
      active = false;
    };
  }, [mode, adminFetch]);

  const [proofModalOrder, setProofModalOrder] = useState<OrderItem | null>(null);
  const [rejectModalOrder, setRejectModalOrder] = useState<OrderItem | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [gatewayFilter, setGatewayFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<VerificationFilter>('awaiting');
  const [searchQuery, setSearchQuery] = useState('');

  // Local editable drafts for gateway cards
  const [drafts, setDrafts] = useState<Record<string, PaymentMethodItem>>({});
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<PaymentType>('qr');
  const [newAccount, setNewAccount] = useState('');
  const [newInstructions, setNewInstructions] = useState('');

  const getDraft = (method: PaymentMethodItem) => drafts[method.id] || method;
  const setMethodDraft = (id: string, next: PaymentMethodItem) =>
    setDrafts((prev) => ({ ...prev, [id]: next }));

  const handleQrUpload = async (
    method: PaymentMethodItem,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageToDataUrl(file, 640, 280_000);
      const updated = { ...getDraft(method), qrImageUrl: dataUrl };
      setMethodDraft(method.id, updated);
      await savePaymentMethod(updated);
      onStatus(`Updated QR image for ${method.name}.`);
      showToast({ tone: 'success', title: `${method.name} QR updated` });
    } catch (err) {
      onStatus(err instanceof Error ? err.message : 'QR upload failed.');
    }
  };

  const handleSaveGateway = async (method: PaymentMethodItem) => {
    const draft = getDraft(method);
    await savePaymentMethod(draft);
    onStatus(`Saved ${draft.name} payment gateway settings.`);
    showToast({ tone: 'success', title: `${draft.name} settings saved` });
  };

  const handleCreateGateway = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const id = sanitizeSlugId(newName) || `pay_${Date.now()}`;
    const created: PaymentMethodItem = {
      id,
      name: newName.trim(),
      type: newType,
      enabled: true,
      accountLabel: newType === 'qr' ? 'Merchant / Account ID' : 'Account / Gateway Info',
      accountValue: newAccount.trim(),
      instructions:
        newInstructions.trim() || `Complete payment via ${newName.trim()} and upload screenshot.`,
      sortOrder: paymentMethods.length + 1,
    };
    await savePaymentMethod(created);
    setNewName('');
    setNewAccount('');
    setNewInstructions('');
    onStatus(`Added payment gateway "${created.name}".`);
    showToast({ tone: 'success', title: `Added ${created.name}` });
  };

  const handleApprove = async (order: OrderItem) => {
    setBusyOrderId(order.id);
    try {
      await approveManualPayment(order.id, 'Manual eSewa QR payment verified — queued for StoreBridge delivery.');
      onStatus(`Approved payment for ${order.id} (${order.minecraftUsername}) and queued for in-game delivery.`);
      showToast({
        tone: 'success',
        title: 'Approved & Queued for Delivery',
        description: `${order.minecraftUsername} · ${order.productName}`,
      });
      if (proofModalOrder?.id === order.id) {
        setProofModalOrder(null);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Approval failed.';
      onStatus(msg);
      showToast({ tone: 'error', title: 'Approval failed', description: msg });
    } finally {
      setBusyOrderId(null);
    }
  };

  const openRejectDialog = (order: OrderItem) => {
    setRejectReason('');
    setRejectModalOrder(order);
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectModalOrder) return;
    const order = rejectModalOrder;
    setBusyOrderId(order.id);
    try {
      await rejectManualPayment(order.id, rejectReason.trim() || undefined);
      onStatus(`Rejected payment for ${order.id} (${order.minecraftUsername}).`);
      showToast({
        tone: 'info',
        title: 'Payment Rejected',
        description: `${order.id} marked REJECTED.`,
      });
      setRejectModalOrder(null);
      setRejectReason('');
      if (proofModalOrder?.id === order.id) {
        setProofModalOrder(null);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Rejection failed.';
      onStatus(msg);
      showToast({ tone: 'error', title: 'Rejection failed', description: msg });
    } finally {
      setBusyOrderId(null);
    }
  };

  const awaitingCount = useMemo(
    () => orders.filter((o) => isAwaitingStatus(o.status)).length,
    [orders]
  );
  const rejectedCount = useMemo(
    () => orders.filter((o) => isRejectedStatus(o.status)).length,
    [orders]
  );
  const verifiedVolumeInr = useMemo(
    () =>
      orders
        .filter((o) => isApprovedStatus(o.status))
        .reduce((sum, o) => sum + (Number.isFinite(o.amountInr) ? o.amountInr : 0), 0),
    [orders]
  );
  const verifiedVolumeNpr = useMemo(
    () =>
      orders
        .filter((o) => isApprovedStatus(o.status))
        .reduce(
          (sum, o) =>
            sum +
            (typeof o.amountNpr === 'number' && Number.isFinite(o.amountNpr)
              ? o.amountNpr
              : convertInrAmount(o.amountInr, 'NPR', nprPerInrRate)),
          0
        ),
    [orders, nprPerInrRate]
  );

  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter === 'awaiting' && !isAwaitingStatus(o.status)) return false;
      if (statusFilter === 'approved' && !isApprovedStatus(o.status)) return false;
      if (statusFilter === 'rejected' && !isRejectedStatus(o.status)) return false;
      if (
        gatewayFilter !== 'all' &&
        o.paymentMethodId.toLowerCase() !== gatewayFilter.toLowerCase() &&
        o.paymentMethodName.toLowerCase() !== gatewayFilter.toLowerCase()
      ) {
        return false;
      }
      if (q) {
        const hay = `${o.id} ${o.minecraftUsername} ${o.productName} ${o.transaction_id || ''} ${o.transactionRef || ''} ${o.customerEmail || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [orders, statusFilter, gatewayFilter, searchQuery]);

  if (mode === 'submissions') {
    const getStatusBadge = (status: OrderItem['status']) => {
      if (isApprovedStatus(status)) {
        return 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200';
      }
      if (isRejectedStatus(status)) {
        return 'bg-rose-500/20 border-rose-400/40 text-rose-200';
      }
      return 'bg-amber-500/20 border-amber-400/40 text-amber-200';
    };

    const getOrderNpr = (order: OrderItem) =>
      typeof order.amountNpr === 'number' && order.amountNpr > 0
        ? order.amountNpr
        : convertInrAmount(order.amountInr, 'NPR', nprPerInrRate);

    return (
      <div className="space-y-5">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="volex-panel rounded-2xl p-4 space-y-1">
            <div className="text-xs text-slate-400">Awaiting Verification</div>
            <div className="font-mono-nums text-2xl font-extrabold text-amber-300">
              {awaitingCount}
            </div>
          </div>
          <div className="volex-panel rounded-2xl p-4 space-y-1">
            <div className="text-xs text-slate-400">Verified Volume</div>
            <div className="font-mono-nums text-xl font-extrabold text-emerald-300">
              NPR {verifiedVolumeNpr.toLocaleString('en-IN')}
            </div>
            <div className="font-mono-nums text-[11px] text-slate-400">
              {formatInrPrice(verifiedVolumeInr)}
            </div>
          </div>
          <div className="volex-panel rounded-2xl p-4 space-y-1">
            <div className="text-xs text-slate-400">Rejected Payments</div>
            <div className="font-mono-nums text-2xl font-extrabold text-rose-300">
              {rejectedCount}
            </div>
          </div>
          <div className="volex-panel rounded-2xl p-4 space-y-1">
            <div className="text-xs text-slate-400">Active Gateways</div>
            <div className="font-mono-nums text-2xl font-extrabold text-violet-300">
              {paymentMethods.filter((m) => m.enabled).length} / {paymentMethods.length}
            </div>
          </div>
        </div>

        <section className="volex-panel rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-white">
                Payment Verification (Manual eSewa QR)
              </h2>
              <p className="text-xs text-slate-400">
                Inspect each player&apos;s uploaded payment screenshot and Transaction ID. Approved orders automatically queue for StoreBridge in-game delivery.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'awaiting', label: `Awaiting (${awaitingCount})` },
                  { id: 'approved', label: 'Approved' },
                  { id: 'rejected', label: `Rejected (${rejectedCount})` },
                  { id: 'all', label: `All (${orders.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                    statusFilter === tab.id
                      ? 'volex-glow-btn text-white'
                      : 'bg-[#070918] border border-white/10 text-slate-300 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search player IGN, product, order ID, or Transaction ID..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-[#070918] border border-white/15 text-xs text-white"
              />
            </div>
            <select
              value={gatewayFilter}
              onChange={(e) => setGatewayFilter(e.target.value)}
              aria-label="Filter payments by gateway"
              className="px-3 py-2 rounded-xl bg-[#070918] border border-white/15 text-xs text-white"
            >
              <option value="all">All Payment Methods</option>
              {paymentMethods.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>

          {filteredOrders.length === 0 ? (
            <p className="text-sm text-slate-400 py-6 text-center">
              {statusFilter === 'awaiting'
                ? 'No manual payments are currently awaiting verification.'
                : 'No payment submissions match this filter.'}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 text-slate-400 uppercase tracking-wider text-[10px]">
                    <th className="py-2.5 pr-3">Order &amp; Date</th>
                    <th className="py-2.5 pr-3">Player Name</th>
                    <th className="py-2.5 pr-3">Product</th>
                    <th className="py-2.5 pr-3">Amount (NPR)</th>
                    <th className="py-2.5 pr-3">Transaction ID</th>
                    <th className="py-2.5 pr-3">Screenshot</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {filteredOrders.map((order) => {
                    const isBusy = busyOrderId === order.id;
                    const txnId = order.transaction_id || order.transactionRef || '—';
                    const amountNpr = getOrderNpr(order);
                    return (
                      <tr key={order.id} className="hover:bg-white/[0.02] align-middle">
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <div className="font-mono-nums text-white font-semibold">{order.id}</div>
                          <div className="text-[11px] text-slate-400">
                            {order.createdAt
                              ? parseTimestampToIsoDate(order.createdAt).toLocaleDateString('en-US', {
                                  month: 'short',
                                  day: 'numeric',
                                  year: 'numeric',
                                })
                              : 'Recent'}
                          </div>
                        </td>
                        <td className="py-3 pr-3">
                          <div className="font-semibold text-cyan-300">{order.minecraftUsername}</div>
                          <div className="text-[11px] text-slate-400 truncate max-w-[160px]">
                            {order.customerEmail || order.userId}
                          </div>
                        </td>
                        <td className="py-3 pr-3">
                          <div className="text-white font-medium max-w-[180px] truncate">
                            {order.productName}
                          </div>
                          <div className="text-[10px] text-slate-400">{order.paymentMethodName}</div>
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <div className="font-mono-nums font-bold text-amber-300">
                            NPR {amountNpr.toLocaleString('en-IN')}
                          </div>
                          <div className="font-mono-nums text-[10px] text-slate-400">
                            {formatInrPrice(order.amountInr)}
                          </div>
                        </td>
                        <td className="py-3 pr-3">
                          <span className="font-mono-nums text-emerald-200 font-semibold break-all">
                            {txnId}
                          </span>
                        </td>
                        <td className="py-3 pr-3">
                          {order.paymentProofUrl ? (
                            <button
                              type="button"
                              onClick={() => setProofModalOrder(order)}
                              aria-label={`View screenshot for ${order.id}`}
                              className="group inline-flex items-center gap-1.5 p-1 pr-2.5 rounded-lg bg-violet-600/20 hover:bg-violet-600/35 border border-violet-500/40 text-violet-200 cursor-pointer"
                            >
                              <img
                                src={order.paymentProofUrl}
                                alt={`Screenshot for ${order.id}`}
                                className="w-9 h-9 rounded object-cover border border-white/15"
                              />
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold">
                                <Eye className="w-3 h-3" />
                                <span>Full</span>
                              </span>
                            </button>
                          ) : (
                            <span className="text-slate-500">None</span>
                          )}
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded border text-[10px] font-bold ${getStatusBadge(
                              order.status
                            )}`}
                          >
                            {order.status}
                          </span>
                          {(order.rejectionReason || order.adminNotes) && isRejectedStatus(order.status) && (
                            <div className="text-[10px] text-rose-300/90 max-w-[140px] truncate mt-0.5" title={order.rejectionReason || order.adminNotes}>
                              {order.rejectionReason || order.adminNotes}
                            </div>
                          )}
                        </td>
                        <td className="py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {!isApprovedStatus(order.status) && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleApprove(order)}
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/35 text-emerald-200 font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>{isBusy ? 'Working...' : 'Approve & Deliver'}</span>
                              </button>
                            )}
                            {!isRejectedStatus(order.status) && order.status !== 'Delivered' && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => openRejectDialog(order)}
                                className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-400/30 text-rose-200 font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                <XCircle className="w-3.5 h-3.5" />
                                <span>Reject</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Full-Size Screenshot Lightbox Modal */}
        {proofModalOrder && (
          <div
            className="fixed inset-0 z-[85] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setProofModalOrder(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="volex-panel rounded-2xl max-w-2xl w-full p-5 space-y-4 relative"
            >
              <button
                type="button"
                onClick={() => setProofModalOrder(null)}
                aria-label="Close screenshot modal"
                className="absolute top-4 right-4 p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
              <div className="pr-8">
                <h3 className="font-display text-lg font-bold text-white">
                  Payment Screenshot · {proofModalOrder.minecraftUsername}
                </h3>
                <p className="text-xs text-slate-300 mt-0.5">
                  {proofModalOrder.productName} ·{' '}
                  <strong className="text-amber-300 font-mono-nums">
                    NPR {getOrderNpr(proofModalOrder).toLocaleString('en-IN')}
                  </strong>{' '}
                  · Txn ID:{' '}
                  <strong className="text-emerald-300 font-mono-nums">
                    {proofModalOrder.transaction_id || proofModalOrder.transactionRef || '—'}
                  </strong>
                </p>
              </div>
              <div className="rounded-xl bg-black/60 border border-white/10 p-2 max-h-[62vh] overflow-auto flex justify-center">
                <img
                  src={proofModalOrder.paymentProofUrl}
                  alt="Payment screenshot full size"
                  className="max-w-full rounded-lg object-contain"
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                {!isRejectedStatus(proofModalOrder.status) && proofModalOrder.status !== 'Delivered' && (
                  <button
                    type="button"
                    disabled={busyOrderId === proofModalOrder.id}
                    onClick={() => openRejectDialog(proofModalOrder)}
                    className="px-4 py-2 rounded-xl bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/35 text-xs font-semibold text-rose-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <XCircle className="w-4 h-4" />
                    <span>Reject</span>
                  </button>
                )}
                {!isApprovedStatus(proofModalOrder.status) && (
                  <button
                    type="button"
                    disabled={busyOrderId === proofModalOrder.id}
                    onClick={() => void handleApprove(proofModalOrder)}
                    className="volex-glow-btn px-4 py-2 rounded-xl text-xs font-bold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Approve &amp; Deliver</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Reject Reason Modal */}
        {rejectModalOrder && (
          <div
            className="fixed inset-0 z-[90] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setRejectModalOrder(null)}
          >
            <form
              onSubmit={handleConfirmReject}
              onClick={(e) => e.stopPropagation()}
              className="volex-panel rounded-2xl max-w-md w-full p-5 space-y-4 relative"
            >
              <button
                type="button"
                onClick={() => setRejectModalOrder(null)}
                aria-label="Close reject modal"
                className="absolute top-4 right-4 p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
              <div>
                <h3 className="font-display text-lg font-bold text-white">
                  Reject Payment · {rejectModalOrder.minecraftUsername}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Order {rejectModalOrder.id} will be marked <code className="text-rose-300">REJECTED</code> and will not be queued for StoreBridge delivery.
                </p>
              </div>
              <div>
                <label htmlFor="reject-reason-input" className="block text-xs font-semibold text-slate-200 mb-1.5">
                  Rejection Reason (Optional)
                </label>
                <textarea
                  id="reject-reason-input"
                  rows={3}
                  maxLength={300}
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="e.g. Transaction ID not found, wrong NPR amount, or blurry screenshot..."
                  className="w-full px-3 py-2 rounded-xl bg-[#070918] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-rose-400"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRejectModalOrder(null)}
                  className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyOrderId === rejectModalOrder.id}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white cursor-pointer disabled:opacity-50"
                >
                  {busyOrderId === rejectModalOrder.id ? 'Rejecting...' : 'Confirm Reject'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  }

  // PAYMENT SETTINGS MODE
  return (
    <div className="space-y-6">
      <section className="volex-panel rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {esewaStatus?.configured ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
            )}
            <div>
              <h2 className="font-display text-base font-bold text-white">
                eSewa Direct Gateway Status
              </h2>
              <p className="text-xs text-slate-400">
                Server-side environment status (secret keys are never displayed in the browser).
              </p>
            </div>
          </div>
          {esewaStatus && (
            <div className="flex items-center gap-2 text-[11px] font-semibold">
              <span className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-slate-200 uppercase">
                Mode: {esewaStatus.mode}
              </span>
              <span
                className={`px-2.5 py-1 rounded-lg border ${
                  esewaStatus.configured
                    ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200'
                    : 'bg-amber-500/15 border-amber-400/40 text-amber-200'
                }`}
              >
                {esewaStatus.configured ? 'Configured' : 'Not Configured'}
              </span>
            </div>
          )}
        </div>

        {esewaStatusError && (
          <div role="alert" className="p-3 rounded-xl bg-rose-500/12 border border-rose-500/35 text-xs text-rose-200">
            {esewaStatusError}
          </div>
        )}

        {esewaStatus && !esewaStatusError && (
          <div className="space-y-2 text-xs">
            <div className="text-slate-300">
              Merchant code:{' '}
              <span className="font-mono-nums text-white">{esewaStatus.merchantCodeMasked}</span>
              {' · '}
              Secret key:{' '}
              <span className={esewaStatus.secretConfigured ? 'text-emerald-300' : 'text-amber-300'}>
                {esewaStatus.secretConfigured ? 'Set' : 'Missing'}
              </span>
            </div>
            {esewaStatus.configError && (
              <div role="alert" className="p-3 rounded-xl bg-amber-500/12 border border-amber-400/35 text-amber-100">
                {esewaStatus.configError}
              </div>
            )}
            {esewaStatus.warnings && esewaStatus.warnings.length > 0 && (
              <ul className="space-y-1 text-[11px] text-amber-200/90 list-disc pl-5">
                {esewaStatus.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <section className="volex-panel rounded-2xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <CreditCard className="w-5 h-5 text-violet-400" />
          <div>
            <h2 className="font-display text-lg font-bold text-white">
              Payment Gateway Settings &amp; QR Codes
            </h2>
            <p className="text-xs text-slate-400">
              Configure eSewa and other manual QR codes, merchant IDs, and checkout instructions.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {paymentMethods.map((method) => {
            const draft = getDraft(method);
            return (
              <div
                key={method.id}
                className="p-4 rounded-xl bg-[#070918] border border-white/10 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-display text-base font-bold text-white">
                      {draft.name}
                    </div>
                    <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                      {draft.type} · Sort #{draft.sortOrder}
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(e) => {
                        const updated = { ...draft, enabled: e.target.checked };
                        setMethodDraft(method.id, updated);
                        void savePaymentMethod(updated).then(() =>
                          onStatus(`${draft.name} ${e.target.checked ? 'enabled' : 'disabled'}.`)
                        );
                      }}
                    />
                    <span>Enabled</span>
                  </label>
                </div>

                <div className="flex items-center gap-3">
                  {draft.qrImageUrl && (
                    <img
                      src={draft.qrImageUrl}
                      alt={`${draft.name} QR`}
                      referrerPolicy="no-referrer"
                      className="w-16 h-16 rounded-lg bg-white p-1 object-contain shrink-0"
                    />
                  )}
                  <label className="px-3 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/15 text-xs text-slate-200 inline-flex items-center gap-1.5 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload QR Image</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => void handleQrUpload(method, e)}
                      className="sr-only"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={draft.accountLabel || ''}
                    placeholder="Account Label (e.g. Merchant ID)"
                    onChange={(e) =>
                      setMethodDraft(method.id, { ...draft, accountLabel: e.target.value })
                    }
                    className="px-3 py-2 rounded-lg bg-[#0d1128] border border-white/15 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={draft.accountValue || ''}
                    placeholder="Merchant ID / Wallet / Email"
                    onChange={(e) =>
                      setMethodDraft(method.id, { ...draft, accountValue: e.target.value })
                    }
                    className="px-3 py-2 rounded-lg bg-[#0d1128] border border-white/15 text-xs text-white"
                  />
                </div>

                <textarea
                  rows={2}
                  value={draft.instructions}
                  onChange={(e) =>
                    setMethodDraft(method.id, { ...draft, instructions: e.target.value })
                  }
                  placeholder="Checkout instructions..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0d1128] border border-white/15 text-xs text-white"
                />

                <button
                  type="button"
                  onClick={() => void handleSaveGateway(method)}
                  className="volex-glow-btn px-3.5 py-1.5 rounded-lg text-xs font-bold text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Save {draft.name}</span>
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {/* Add New Gateway */}
      <section className="volex-panel rounded-2xl p-5 space-y-3">
        <h3 className="font-display text-base font-bold text-white">Add Payment Gateway</h3>
        <form onSubmit={handleCreateGateway} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <input
            type="text"
            required
            placeholder="Gateway Name (e.g. Khalti QR)"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
          />
          <select
            value={newType}
            onChange={(e) => setNewType(e.target.value as PaymentType)}
            className="px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
          >
            <option value="qr">QR Payment</option>
            <option value="gateway">Online Gateway</option>
            <option value="manual">Manual Transfer</option>
          </select>
          <input
            type="text"
            placeholder="Merchant ID / Account"
            value={newAccount}
            onChange={(e) => setNewAccount(e.target.value)}
            className="px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
          />
          <button
            type="submit"
            className="volex-glow-btn px-4 py-2 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Gateway</span>
          </button>
          <input
            type="text"
            placeholder="Checkout instructions..."
            value={newInstructions}
            onChange={(e) => setNewInstructions(e.target.value)}
            className="sm:col-span-4 px-3 py-2 rounded-lg bg-[#070918] border border-white/15 text-xs text-white"
          />
        </form>
      </section>
    </div>
  );
}
