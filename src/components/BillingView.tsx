import { useState, useEffect, useCallback } from 'react';
import { ShieldAlert } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { syncBillingOrderToFirestore } from '../lib/firestoreSync';
import type { BillingOrder, BillingPlan, PlanId } from '../types';
import { formatInr, StatusText } from './StatusText';

interface BillingStatusResponse {
  currency: 'INR';
  razorpayConfigured: boolean;
  livePaymentsEnabled: boolean;
  adminApprovalRequired: boolean;
  plans: BillingPlan[];
  orders: BillingOrder[];
}

export function BillingView() {
  const [data, setData] = useState<BillingStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [submittingPlan, setSubmittingPlan] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadBilling = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<BillingStatusResponse>('/api/billing/status');
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load billing details.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBilling();
  }, [loadBilling]);

  const requestUpgrade = async (planId: Exclude<PlanId, 'free'>) => {
    setSubmittingPlan(planId);
    setError(null);
    setMessage(null);
    try {
      const res = await apiRequest<{ order: BillingOrder }>('/api/billing/orders', {
        method: 'POST',
        body: { planId, notes },
      });
      const syncRes = await syncBillingOrderToFirestore(res.order);
      setNotes('');
      setMessage(
        syncRes.ok
          ? `Upgrade request ${res.order.id} saved to Firestore and submitted for administrator activation.`
          : `Upgrade request ${res.order.id} created on backend, but Firestore sync failed: ${syncRes.error}`,
      );
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit upgrade request.');
    } finally {
      setSubmittingPlan(null);
    }
  };

  const cancelOrder = async (orderId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/billing/orders/${orderId}/cancel`, { method: 'POST' });
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel order.');
    }
  };

  if (loading) {
    return <div className="p-8 text-sm text-slate-400">Loading INR billing plans...</div>;
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold text-white tracking-tight">Plans &amp; INR Billing</h1>
        <p className="text-sm text-slate-400 mt-1">
          Transparent monthly Indian Rupee pricing with hard CPU, memory, and storage quotas.
        </p>
      </div>

      <div className="bg-amber-950/25 border border-amber-900/50 rounded-lg p-4 flex items-start gap-3">
        <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <div className="text-xs text-amber-200/90 space-y-1">
          <p className="font-medium">
            {data?.livePaymentsEnabled
              ? 'Live Razorpay payments are active.'
              : 'Live payments are disabled — awaiting authorized adult administrator activation.'}
          </p>
          <p className="text-amber-200/70">
            No fake payments or simulated wallet balances are generated here. Upgrade requests are stored
            with status &ldquo;Pending admin approval&rdquo; until payment credentials are configured and verified.
          </p>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-950/40 border border-red-900/60 rounded-md text-xs text-red-300">{error}</div>
      )}
      {message && (
        <div className="p-3 bg-emerald-950/40 border border-emerald-900/60 rounded-md text-xs text-emerald-300">
          {message}
        </div>
      )}

      <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-4">
        {(data?.plans ?? []).map((plan) => (
          <div
            key={plan.id}
            className="bg-slate-900 border border-slate-800 rounded-lg p-5 flex flex-col justify-between gap-6"
          >
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold text-white">{plan.name}</h2>
                <p className="text-xs text-slate-400 mt-1">{plan.audience}</p>
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-3xl font-semibold font-mono tabular-nums text-white">
                  {formatInr(plan.priceInr)}
                </span>
                <span className="text-xs text-slate-400">/ month</span>
              </div>
              <dl className="divide-y divide-slate-800/80 text-xs">
                <div className="py-2 flex justify-between">
                  <dt className="text-slate-400">Bot projects</dt>
                  <dd className="font-mono tabular-nums text-slate-200">{plan.maxProjects}</dd>
                </div>
                <div className="py-2 flex justify-between">
                  <dt className="text-slate-400">CPU per bot</dt>
                  <dd className="font-mono tabular-nums text-slate-200">{plan.cpuLimitCores} vCPU</dd>
                </div>
                <div className="py-2 flex justify-between">
                  <dt className="text-slate-400">RAM per bot</dt>
                  <dd className="font-mono tabular-nums text-slate-200">{plan.memoryLimitMb} MB</dd>
                </div>
                <div className="py-2 flex justify-between">
                  <dt className="text-slate-400">Storage per bot</dt>
                  <dd className="font-mono tabular-nums text-slate-200">{plan.storageLimitMb} MB</dd>
                </div>
                <div className="py-2 flex justify-between">
                  <dt className="text-slate-400">Support</dt>
                  <dd className="text-slate-200 text-right">{plan.supportTier}</dd>
                </div>
              </dl>
            </div>
            {plan.id === 'free' ? (
              <div className="text-xs text-slate-500 text-center py-2 border border-slate-800 rounded-md">
                Default account tier
              </div>
            ) : (
              <button
                type="button"
                disabled={submittingPlan !== null}
                onClick={() => void requestUpgrade(plan.id as Exclude<PlanId, 'free'>)}
                className="w-full py-2 px-4 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors"
              >
                {submittingPlan === plan.id ? 'Submitting...' : `Request ${plan.name}`}
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-3">
        <label htmlFor="billing-notes" className="block text-xs font-medium text-slate-300">
          Optional note for administrator review
        </label>
        <input
          id="billing-notes"
          type="text"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={280}
          placeholder="Expected bot count, region preference, or billing contact"
          className="w-full max-w-xl bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
        />
      </div>

      <section className="space-y-3">
        <h2 className="text-base font-semibold text-white">Your upgrade requests</h2>
        {data && data.orders.length === 0 ? (
          <div className="bg-slate-900 border border-slate-800 rounded-lg p-6 text-sm text-slate-400">
            No upgrade requests submitted yet.
          </div>
        ) : (
          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Order ID</th>
                  <th className="py-3 px-4 font-medium">Plan</th>
                  <th className="py-3 px-4 font-medium text-right">Amount</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">Requested</th>
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(data?.orders ?? []).map((order) => (
                  <tr key={order.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4 font-mono text-slate-300">{order.id}</td>
                    <td className="py-3 px-4 capitalize text-white">{order.planId}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                      {formatInr(order.amountInr)}
                    </td>
                    <td className="py-3 px-4">
                      <StatusText status={order.status} />
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-400">
                      {new Date(order.createdAt).toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {order.status === 'pending_admin_activation' ? (
                        <button
                          type="button"
                          onClick={() => void cancelOrder(order.id)}
                          className="text-xs text-red-400 hover:text-red-300 transition-colors"
                        >
                          Cancel
                        </button>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
