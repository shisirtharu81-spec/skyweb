import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { useStore } from '../context/StoreContext';

interface VerifiedOrderSummary {
  id: string;
  player: string;
  amount_npr: number | null;
  status: string;
  esewa_ref_id: string | null;
  failure_reason: string | null;
}

const FAILURE_MESSAGES: Record<string, string> = {
  cancelled: 'Your eSewa payment was cancelled before completion.',
  invalid_callback: 'The payment callback from eSewa was missing required data.',
  invalid_signature: 'The eSewa callback signature could not be verified.',
  order_not_found: 'We could not find a matching order for this payment reference.',
  config_missing: 'The eSewa payment gateway is not currently configured.',
  AMOUNT_MISMATCH: 'The payment amount reported by eSewa did not match your order total.',
  UUID_MISMATCH: 'The payment transaction identifier did not match your order.',
  MERCHANT_MISMATCH: 'The merchant code returned by eSewa did not match this store.',
  NETWORK_ERROR: 'We could not reach eSewa to confirm your payment status.',
  PENDING: 'Your payment is still pending confirmation from eSewa.',
};

export function EsewaResultPage({ outcome }: { outcome: 'success' | 'failure' }) {
  const [searchParams] = useSearchParams();
  const { user, playerFetch } = useStore();

  const orderId = (searchParams.get('orderId') || '').trim();
  const txn = (searchParams.get('txn') || '').trim();
  const ref = (searchParams.get('ref') || '').trim();
  const reason = (searchParams.get('reason') || '').trim();

  const [checking, setChecking] = useState(Boolean(orderId && user));
  const [verifiedOrder, setVerifiedOrder] = useState<VerifiedOrderSummary | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  useEffect(() => {
    if (!orderId || !user) {
      setChecking(false);
      return;
    }

    let cancelled = false;
    setChecking(true);
    setVerifyError(null);

    void playerFetch(`/api/payments/esewa/order-status/${encodeURIComponent(orderId)}`)
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setVerifyError('Unable to confirm order status right now. Check Order History after signing in.');
          return;
        }
        const data = (await res.json()) as VerifiedOrderSummary;
        setVerifiedOrder(data);
      })
      .catch(() => {
        if (!cancelled) {
          setVerifyError('Unable to reach the store server to confirm order status.');
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, [orderId, user, playerFetch]);

  const confirmedPaid =
    verifiedOrder !== null &&
    (verifiedOrder.status === 'PENDING' || verifiedOrder.status === 'CLAIMED');

  const isSuccessView = outcome === 'success' && (verifiedOrder ? confirmedPaid : false);
  const failureDetail =
    verifiedOrder?.failure_reason ||
    FAILURE_MESSAGES[reason] ||
    (outcome === 'success' && verifiedOrder && !confirmedPaid
      ? `Current order status is "${verifiedOrder.status}". Orders are only queued after verification succeeds.`
      : outcome === 'success' && !user
        ? 'Sign in to verify the final payment status for this order.'
        : 'Payment could not be verified. No items have been delivered.');

  return (
    <main className="max-w-lg mx-auto px-4 py-16">
      <section className="volex-panel rounded-2xl p-8 text-center space-y-5">
        {checking ? (
          <div className="flex flex-col items-center gap-3 py-6">
            <Loader2 className="w-8 h-8 animate-spin text-violet-400" aria-hidden="true" />
            <p className="text-sm text-slate-300">Verifying payment status with server...</p>
          </div>
        ) : isSuccessView ? (
          <>
            <div className="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-400/45 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-7 h-7 text-emerald-300" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display text-2xl font-extrabold text-white">
                Payment Verified
              </h1>
              <p className="text-sm text-slate-300">
                Your eSewa payment is verified and queued for automatic in-game delivery.
              </p>
            </div>
          </>
        ) : (
          <>
            <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-400/45 flex items-center justify-center mx-auto">
              <AlertCircle className="w-7 h-7 text-amber-300" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display text-2xl font-extrabold text-white">
                {outcome === 'success' ? 'Verification Pending' : 'Payment Not Completed'}
              </h1>
              <p className="text-sm text-slate-300">{failureDetail}</p>
            </div>
          </>
        )}

        {verifyError && (
          <p className="text-xs text-amber-200 bg-amber-950/50 border border-amber-500/35 rounded-xl px-3 py-2">
            {verifyError}
          </p>
        )}

        {(orderId || txn || ref || verifiedOrder) && (
          <div className="rounded-xl bg-[#070918] border border-white/10 p-4 text-left text-xs space-y-1.5 font-mono-nums">
            {orderId && (
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">Order ID</span>
                <span className="text-white truncate">{orderId}</span>
              </div>
            )}
            {(verifiedOrder?.esewa_ref_id || ref) && (
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">eSewa Ref</span>
                <span className="text-cyan-200 truncate">{verifiedOrder?.esewa_ref_id || ref}</span>
              </div>
            )}
            {txn && (
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">Transaction</span>
                <span className="text-slate-200 truncate">{txn}</span>
              </div>
            )}
            {verifiedOrder?.amount_npr !== null && verifiedOrder?.amount_npr !== undefined && (
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">Amount</span>
                <span className="text-white">NPR {verifiedOrder.amount_npr}</span>
              </div>
            )}
            {verifiedOrder?.status && (
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">Status</span>
                <span className={confirmedPaid ? 'text-emerald-300' : 'text-amber-300'}>
                  {verifiedOrder.status}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
          <Link
            to="/orders"
            className="volex-glow-btn flex-1 px-4 py-2.5 rounded-xl text-xs font-bold text-white inline-flex items-center justify-center"
          >
            View Order History
          </Link>
          <Link
            to="/store"
            className="flex-1 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-semibold text-slate-200 inline-flex items-center justify-center"
          >
            Back to Store
          </Link>
        </div>
      </section>
    </main>
  );
}
