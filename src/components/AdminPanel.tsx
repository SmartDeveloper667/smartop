import { useState, useEffect, useCallback } from 'react';
import {
  Play,
  Square,
  Plus,
  Trash2,
  Copy,
  Check,
  RefreshCw,
  KeyRound,
  Pause,
  X,
  Save,
  Search,
  Download,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  AdminOverview,
  AdminPlanItem,
  AdminProjectItem,
  AdminUserItem,
  AuditLogItem,
  BillingOrder,
  DeploymentJob,
  PlanId,
  VisiHostProbeResult,
  VisiHostStatus,
  WorkerNodeInfo,
} from '../types';
import { formatInr, StatusText } from './StatusText';

type AdminTab = 'overview' | 'users' | 'projects' | 'workers' | 'jobs' | 'plans' | 'billing' | 'visihost' | 'audit';

export function AdminPanel({ onWorkersChanged }: { onWorkersChanged?: () => void }) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [projects, setProjects] = useState<AdminProjectItem[]>([]);
  const [workers, setWorkers] = useState<WorkerNodeInfo[]>([]);
  const [jobs, setJobs] = useState<DeploymentJob[]>([]);
  const [plans, setPlans] = useState<AdminPlanItem[]>([]);
  const [orders, setOrders] = useState<BillingOrder[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [visihost, setVisihost] = useState<VisiHostStatus | null>(null);
  const [visihostProbe, setVisihostProbe] = useState<VisiHostProbeResult | null>(null);
  const [checkingVisihost, setCheckingVisihost] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [newWorkerName, setNewWorkerName] = useState('');
  const [newWorkerRegion, setNewWorkerRegion] = useState('in-mumbai-1');
  const [issuedToken, setIssuedToken] = useState<{ workerId: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [auditQuery, setAuditQuery] = useState('');
  const [auditResourceFilter, setAuditResourceFilter] = useState('all');
  const [auditRoleFilter, setAuditRoleFilter] = useState('all');
  const [auditTotalCount, setAuditTotalCount] = useState(0);
  const [auditFilteredCount, setAuditFilteredCount] = useState(0);

  // Editable draft state for owner-managed rows
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [userDraft, setUserDraft] = useState<{
    planId: PlanId;
    quotaProjects: number;
    quotaCpuCores: number;
    quotaMemoryMb: number;
    quotaStorageMb: number;
  } | null>(null);

  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [projectDraft, setProjectDraft] = useState<{
    cpuLimitCores: number;
    memoryLimitMb: number;
    storageLimitMb: number;
    autoRestart: boolean;
  } | null>(null);

  const [editingPlanId, setEditingPlanId] = useState<PlanId | null>(null);
  const [planDraft, setPlanDraft] = useState<{
    priceInr: number;
    maxProjects: number;
    cpuLimitCores: number;
    memoryLimitMb: number;
    storageLimitMb: number;
  } | null>(null);

  const loadAuditLogs = useCallback(async () => {
    const params = new URLSearchParams();
    params.set('limit', '500');
    if (auditQuery.trim()) params.set('q', auditQuery.trim());
    if (auditResourceFilter !== 'all') params.set('resourceType', auditResourceFilter);
    if (auditRoleFilter !== 'all') params.set('actorRole', auditRoleFilter);
    const aud = await apiRequest<{ logs: AuditLogItem[]; totalCount: number; filteredCount: number }>(
      `/api/admin/audit-logs?${params.toString()}`,
    );
    setAuditLogs(aud.logs);
    setAuditTotalCount(aud.totalCount ?? aud.logs.length);
    setAuditFilteredCount(aud.filteredCount ?? aud.logs.length);
  }, [auditQuery, auditResourceFilter, auditRoleFilter]);

  const loadAdmin = useCallback(async () => {
    try {
      const [ov, usr, prj, wk, jb, pl, ord, aud, vh] = await Promise.all([
        apiRequest<AdminOverview>('/api/admin/overview'),
        apiRequest<{ users: AdminUserItem[] }>('/api/admin/users'),
        apiRequest<{ projects: AdminProjectItem[] }>('/api/admin/projects'),
        apiRequest<{ workers: WorkerNodeInfo[] }>('/api/admin/workers'),
        apiRequest<{ jobs: DeploymentJob[] }>('/api/admin/jobs'),
        apiRequest<{ plans: AdminPlanItem[] }>('/api/admin/plans'),
        apiRequest<{ orders: BillingOrder[] }>('/api/admin/billing/orders'),
        apiRequest<{ logs: AuditLogItem[]; totalCount: number; filteredCount: number }>(
          '/api/admin/audit-logs?limit=500',
        ),
        apiRequest<VisiHostStatus>('/api/admin/visihost/status'),
      ]);
      setOverview(ov);
      setUsers(usr.users);
      setProjects(prj.projects);
      setWorkers(wk.workers);
      setJobs(jb.jobs);
      setPlans(pl.plans);
      setOrders(ord.orders);
      setAuditLogs(aud.logs);
      setAuditTotalCount(aud.totalCount ?? aud.logs.length);
      setAuditFilteredCount(aud.filteredCount ?? aud.logs.length);
      setVisihost(vh);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Platform Owner Panel.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAdmin();
  }, [loadAdmin]);

  useEffect(() => {
    if (tab !== 'audit') return;
    const timer = window.setTimeout(() => {
      void loadAuditLogs().catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to filter audit logs.');
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [tab, loadAuditLogs]);

  useEffect(() => {
    if (!autoRefresh) return;
    if (tab !== 'workers' && tab !== 'jobs' && tab !== 'overview' && tab !== 'projects') return;
    const timer = window.setInterval(() => {
      void loadAdmin();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, tab, loadAdmin]);

  const handleStartLocalWorker = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ workerId: string; pid: number | null; executionMode: string }>(
        '/api/admin/workers/local-spawn',
        { method: 'POST' },
      );
      setNotice(`Started real Python worker process (${res.workerId}, PID ${res.pid}, mode: ${res.executionMode}).`);
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start local worker.');
    } finally {
      setBusy(false);
    }
  };

  const handleStopLocalWorker = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/api/admin/workers/local-stop', { method: 'POST' });
      setNotice('Sent SIGTERM to local Python worker process.');
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stop local worker.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setIssuedToken(null);
    try {
      const res = await apiRequest<{ worker: WorkerNodeInfo; oneTimeToken: string }>(
        '/api/admin/workers',
        {
          method: 'POST',
          body: { name: newWorkerName, region: newWorkerRegion },
        },
      );
      setIssuedToken({ workerId: res.worker.id, token: res.oneTimeToken });
      setNewWorkerName('');
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register worker.');
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async (workerId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setIssuedToken(null);
    try {
      const res = await apiRequest<{ worker: WorkerNodeInfo; oneTimeToken: string }>(
        `/api/admin/workers/${workerId}/rotate-token`,
        { method: 'POST' },
      );
      setIssuedToken({ workerId: res.worker.id, token: res.oneTimeToken });
      setNotice(`Rotated token for ${res.worker.name}. Previous token is invalidated immediately.`);
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rotate worker token.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDrain = async (worker: WorkerNodeInfo) => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/admin/workers/${worker.id}`, {
        method: 'PATCH',
        body: { draining: !worker.draining },
      });
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update worker draining state.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeWorker = async (workerId: string) => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/admin/workers/${workerId}`, { method: 'DELETE' });
      if (issuedToken?.workerId === workerId) setIssuedToken(null);
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke worker.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleUserStatus = async (user: AdminUserItem) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const nextStatus = user.status === 'active' ? 'suspended' : 'active';
    try {
      await apiRequest(`/api/admin/users/${user.uid}`, {
        method: 'PATCH',
        body: { status: nextStatus },
      });
      setNotice(`Account ${user.email || user.uid} set to ${nextStatus}.`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update account status.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveUser = async (uid: string) => {
    if (!userDraft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/users/${uid}`, {
        method: 'PATCH',
        body: userDraft,
      });
      setEditingUserId(null);
      setUserDraft(null);
      setNotice('Updated customer plan and quotas.');
      await loadAdmin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update customer account.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProjectLimits = async (projectId: string) => {
    if (!projectDraft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/projects/${projectId}`, {
        method: 'PATCH',
        body: projectDraft,
      });
      setEditingProjectId(null);
      setProjectDraft(null);
      setNotice('Updated project resource limits.');
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update project limits.');
    } finally {
      setBusy(false);
    }
  };

  const handleEmergencyStopProject = async (project: AdminProjectItem) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/projects/${project.id}/stop`, { method: 'POST' });
      setNotice(`Queued emergency stop job for "${project.name}".`);
      await loadAdmin();
      onWorkersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue emergency stop.');
    } finally {
      setBusy(false);
    }
  };

  const handleSavePlan = async (planId: PlanId) => {
    if (!planDraft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/plans/${planId}`, {
        method: 'PATCH',
        body: planDraft,
      });
      setEditingPlanId(null);
      setPlanDraft(null);
      setNotice(`Updated INR plan "${planId}".`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update plan.');
    } finally {
      setBusy(false);
    }
  };

  const handleOrderAction = async (orderId: string, status: 'activated' | 'cancelled') => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/billing/orders/${orderId}`, {
        method: 'PATCH',
        body: { status },
      });
      setNotice(
        status === 'activated'
          ? 'Order activated and customer plan quotas updated.'
          : 'Order cancelled.',
      );
      await loadAdmin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update billing order.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLivePayments = async () => {
    if (!overview) return;
    setError(null);
    try {
      await apiRequest('/api/admin/billing/config', {
        method: 'PATCH',
        body: {
          livePaymentsEnabled: !overview.livePaymentsEnabled,
          adminApprovalRequired: true,
        },
      });
      await loadAdmin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cannot change billing mode.');
    }
  };

  const handleCheckVisihost = async () => {
    setCheckingVisihost(true);
    setError(null);
    setVisihostProbe(null);
    try {
      const res = await apiRequest<VisiHostProbeResult>('/api/admin/visihost/check', {
        method: 'POST',
        body: { path: '/' },
      });
      setVisihostProbe(res);
    } catch (err) {
      setVisihostProbe({
        ok: false,
        status: 'error',
        httpStatus: null,
        checkedAt: new Date().toISOString(),
        message: err instanceof Error ? err.message : 'Read-only VisiHost check failed.',
        readOnlyMode: true,
        ordersEnabled: false,
        renewalsEnabled: false,
      });
    } finally {
      setCheckingVisihost(false);
    }
  };

  const copyToken = async () => {
    if (!issuedToken) return;
    await navigator.clipboard.writeText(issuedToken.token);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  if (loading) {
    return <div className="p-8 text-sm text-slate-400">Loading Platform Owner control plane...</div>;
  }

  const normalizedQuery = auditQuery.trim().toLowerCase();
  const filteredAuditLogs = auditLogs.filter((entry) => {
    if (auditResourceFilter !== 'all' && entry.resourceType !== auditResourceFilter) return false;
    if (auditRoleFilter !== 'all' && entry.actorRole !== auditRoleFilter) return false;
    if (normalizedQuery) {
      const hay = `${entry.action} ${entry.actorRole} ${entry.actorUid} ${entry.resourceType} ${entry.resourceId} ${entry.summary}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const handleExportAuditJson = () => {
    const blob = new Blob([JSON.stringify(filteredAuditLogs, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `smart-vps-audit-logs-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">Platform Owner Panel</h1>
          <p className="text-sm text-slate-400 mt-1">
            Single-owner controls for customer accounts, projects, workers, job queue, INR plans, orders, and audit logs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className={`px-3 py-2 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
              autoRefresh
                ? 'bg-blue-950/50 border-blue-500/60 text-blue-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {autoRefresh ? 'Auto-refresh: On (5s)' : 'Auto-refresh: Off'}
          </button>
          <button
            type="button"
            onClick={() => void loadAdmin()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 rounded-md whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-950/40 border border-red-900/60 rounded-md text-xs text-red-300">{error}</div>
      )}
      {notice && (
        <div className="p-3 bg-blue-950/40 border border-blue-900/60 rounded-md text-xs text-blue-200">{notice}</div>
      )}

      <div className="flex items-center gap-1 p-1 bg-slate-900 border border-slate-800 rounded-lg w-fit overflow-x-auto max-w-full">
        {(
          [
            { id: 'overview', label: 'Overview & Host' },
            { id: 'users', label: `Users (${users.length})` },
            { id: 'projects', label: `Projects (${projects.length})` },
            { id: 'workers', label: `Workers (${workers.length})` },
            { id: 'jobs', label: `Job Queue (${jobs.length})` },
            { id: 'plans', label: `Plans (${plans.length})` },
            { id: 'billing', label: `Orders (${orders.length})` },
            { id: 'visihost', label: 'VisiHost (Read-Only)' },
            { id: 'audit', label: `Audit Logs (${auditTotalCount || auditLogs.length})` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === item.id ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && overview && (
        <div className="space-y-6">
          <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
              <p className="text-xs text-slate-400">Customers</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                {overview.totalCustomers}
              </p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
              <p className="text-xs text-slate-400">Online workers</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                {overview.onlineWorkers} / {overview.totalWorkers}
              </p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
              <p className="text-xs text-slate-400">Running bots</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                {overview.runningProjects} / {overview.totalProjects}
              </p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
              <p className="text-xs text-slate-400">Queued jobs</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                {overview.queuedJobs}
              </p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
              <p className="text-xs text-slate-400">Pending INR orders</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                {overview.pendingOrders}
              </p>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-white">Local Python worker daemon</h2>
                <p className="text-xs text-slate-400 mt-1">
                  Starts the real <code className="font-mono text-slate-300">python3 worker/worker.py</code> OS process on this host.
                  {!overview.hostCapabilities.dockerAvailable && ' Docker is not installed here, so it runs truthfully in local-subprocess mode.'}
                </p>
              </div>
              {overview.localWorkerProcess.running ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStopLocalWorker()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-red-600 hover:bg-red-500 text-white rounded-md"
                >
                  <Square className="w-3.5 h-3.5" />
                  Stop local worker (PID {overview.localWorkerProcess.pid})
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy || !overview.hostCapabilities.pythonAvailable}
                  onClick={() => void handleStartLocalWorker()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md"
                >
                  <Play className="w-3.5 h-3.5" />
                  Start local Python worker
                </button>
              )}
            </div>

            <dl className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 pt-3 border-t border-slate-800 text-xs">
              <div>
                <dt className="text-slate-400">Host OS</dt>
                <dd className="font-mono text-slate-200 mt-0.5">{overview.hostCapabilities.platform}</dd>
              </div>
              <div>
                <dt className="text-slate-400">Python version</dt>
                <dd className="font-mono text-slate-200 mt-0.5">{overview.hostCapabilities.pythonVersion || 'Missing'}</dd>
              </div>
              <div>
                <dt className="text-slate-400">Host CPU / RAM</dt>
                <dd className="font-mono tabular-nums text-slate-200 mt-0.5">
                  {overview.hostCapabilities.cpuCores} cores / {overview.hostCapabilities.memoryFreeMb} MB free
                </dd>
              </div>
              <div>
                <dt className="text-slate-400">Secrets key</dt>
                <dd className={`mt-0.5 ${overview.encryptionKeyPersistent ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {overview.encryptionKeyPersistent ? 'Persistent env var' : 'Volatile (configure env)'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-400">Single-owner access</dt>
                <dd className={`mt-0.5 ${overview.ownerConfigured && overview.ownerBound ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {!overview.ownerConfigured
                    ? 'Not configured (fail-closed)'
                    : overview.ownerBound
                      ? 'Configured & UID bound'
                      : 'Configured (awaiting bind)'}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400">
              <tr>
                <th className="py-3 px-4 font-medium">Account</th>
                <th className="py-3 px-4 font-medium">Role</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium">Plan</th>
                <th className="py-3 px-4 font-medium">Quotas (bots / CPU / RAM / disk)</th>
                <th className="py-3 px-4 font-medium text-right">Projects</th>
                <th className="py-3 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {users.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 px-4 text-center text-slate-500">
                    No authenticated customer accounts recorded yet.
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isEditing = editingUserId === u.uid && userDraft;
                  return (
                    <tr key={u.uid}>
                      <td className="py-3 px-4">
                        <div className="text-white font-medium">{u.email || '—'}</div>
                        <div className="text-[11px] font-mono text-slate-500">{u.uid}</div>
                      </td>
                      <td className="py-3 px-4 text-slate-300">
                        {u.isPlatformOwner ? 'Platform Owner' : 'Customer'}
                      </td>
                      <td className="py-3 px-4">
                        <span className={u.status === 'active' ? 'text-emerald-400' : 'text-red-400'}>
                          {u.status}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        {isEditing ? (
                          <select
                            value={userDraft.planId}
                            onChange={(e) => {
                              const nextPlan = e.target.value as PlanId;
                              const def = plans.find((p) => p.id === nextPlan);
                              setUserDraft(
                                def
                                  ? {
                                      planId: nextPlan,
                                      quotaProjects: def.maxProjects,
                                      quotaCpuCores: def.cpuLimitCores,
                                      quotaMemoryMb: def.memoryLimitMb,
                                      quotaStorageMb: def.storageLimitMb,
                                    }
                                  : { ...userDraft, planId: nextPlan },
                              );
                            }}
                            className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white"
                          >
                            {plans.map((p) => (
                              <option key={p.id} value={p.id}>{p.name}</option>
                            ))}
                          </select>
                        ) : (
                          <span className="capitalize text-white">{u.planId}</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                        {isEditing ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="number"
                              min={1}
                              max={500}
                              value={userDraft.quotaProjects}
                              onChange={(e) => setUserDraft({ ...userDraft, quotaProjects: Number(e.target.value) })}
                              className="w-14 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="Max projects"
                            />
                            <input
                              type="number"
                              step={0.25}
                              min={0.1}
                              max={64}
                              value={userDraft.quotaCpuCores}
                              onChange={(e) => setUserDraft({ ...userDraft, quotaCpuCores: Number(e.target.value) })}
                              className="w-14 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="CPU cores"
                            />
                            <input
                              type="number"
                              min={64}
                              max={131072}
                              value={userDraft.quotaMemoryMb}
                              onChange={(e) => setUserDraft({ ...userDraft, quotaMemoryMb: Number(e.target.value) })}
                              className="w-16 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="Memory MB"
                            />
                            <input
                              type="number"
                              min={50}
                              max={1048576}
                              value={userDraft.quotaStorageMb}
                              onChange={(e) => setUserDraft({ ...userDraft, quotaStorageMb: Number(e.target.value) })}
                              className="w-20 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="Storage MB"
                            />
                          </div>
                        ) : (
                          `${u.quotaProjects} / ${u.quotaCpuCores}c / ${u.quotaMemoryMb} MB / ${u.quotaStorageMb} MB`
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {u.runningCount} / {u.projectCount}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveUser(u.uid)}
                              className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                            >
                              <Save className="w-3.5 h-3.5" />
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingUserId(null);
                                setUserDraft(null);
                              }}
                              className="text-xs text-slate-400 hover:text-slate-200"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingUserId(u.uid);
                                setUserDraft({
                                  planId: u.planId,
                                  quotaProjects: u.quotaProjects,
                                  quotaCpuCores: u.quotaCpuCores,
                                  quotaMemoryMb: u.quotaMemoryMb,
                                  quotaStorageMb: u.quotaStorageMb,
                                });
                              }}
                              className="text-xs text-blue-400 hover:text-blue-300"
                            >
                              Edit quota
                            </button>
                            {!u.isPlatformOwner && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleToggleUserStatus(u)}
                                className={`text-xs ${
                                  u.status === 'active'
                                    ? 'text-red-400 hover:text-red-300'
                                    : 'text-emerald-400 hover:text-emerald-300'
                                }`}
                              >
                                {u.status === 'active' ? 'Suspend' : 'Activate'}
                              </button>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'projects' && (
        <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400">
              <tr>
                <th className="py-3 px-4 font-medium">Project</th>
                <th className="py-3 px-4 font-medium">Owner</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium">Worker</th>
                <th className="py-3 px-4 font-medium">Limits (CPU / RAM / Disk)</th>
                <th className="py-3 px-4 font-medium text-right">Usage</th>
                <th className="py-3 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {projects.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 px-4 text-center text-slate-500">
                    No customer bot projects created yet.
                  </td>
                </tr>
              ) : (
                projects.map((p) => {
                  const isEditing = editingProjectId === p.id && projectDraft;
                  return (
                    <tr key={p.id}>
                      <td className="py-3 px-4">
                        <div className="text-white font-medium">{p.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {p.id} · {p.envKeyCount} secret(s)
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-300">
                        <div>{p.ownerEmail || p.ownerId}</div>
                        <div className="text-[11px] capitalize text-slate-500">{p.planId}</div>
                      </td>
                      <td className="py-3 px-4">
                        <StatusText status={p.status} />
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-400">{p.assignedWorkerId || '—'}</td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                        {isEditing ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="number"
                              step={0.25}
                              min={0.1}
                              max={16}
                              value={projectDraft.cpuLimitCores}
                              onChange={(e) => setProjectDraft({ ...projectDraft, cpuLimitCores: Number(e.target.value) })}
                              className="w-14 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="CPU limit"
                            />
                            <input
                              type="number"
                              min={64}
                              max={32768}
                              value={projectDraft.memoryLimitMb}
                              onChange={(e) => setProjectDraft({ ...projectDraft, memoryLimitMb: Number(e.target.value) })}
                              className="w-16 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="RAM limit MB"
                            />
                            <input
                              type="number"
                              min={50}
                              max={102400}
                              value={projectDraft.storageLimitMb}
                              onChange={(e) => setProjectDraft({ ...projectDraft, storageLimitMb: Number(e.target.value) })}
                              className="w-20 bg-slate-950 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                              aria-label="Storage limit MB"
                            />
                            <label className="inline-flex items-center gap-1 text-[11px] text-slate-300">
                              <input
                                type="checkbox"
                                checked={projectDraft.autoRestart}
                                onChange={(e) => setProjectDraft({ ...projectDraft, autoRestart: e.target.checked })}
                              />
                              auto
                            </label>
                          </div>
                        ) : (
                          `${p.cpuLimitCores}c / ${p.memoryLimitMb} MB / ${p.storageLimitMb} MB`
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-300 whitespace-nowrap">
                        {p.latestMetrics
                          ? `${p.latestMetrics.cpuPercent.toFixed(1)}% / ${p.latestMetrics.memoryMb.toFixed(1)} MB`
                          : '—'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveProjectLimits(p.id)}
                              className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                            >
                              <Save className="w-3.5 h-3.5" />
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingProjectId(null);
                                setProjectDraft(null);
                              }}
                              className="text-xs text-slate-400 hover:text-slate-200"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingProjectId(p.id);
                                setProjectDraft({
                                  cpuLimitCores: p.cpuLimitCores,
                                  memoryLimitMb: p.memoryLimitMb,
                                  storageLimitMb: p.storageLimitMb,
                                  autoRestart: p.autoRestart,
                                });
                              }}
                              className="text-xs text-blue-400 hover:text-blue-300"
                            >
                              Limits
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleEmergencyStopProject(p)}
                              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50"
                            >
                              Stop
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'workers' && (
        <div className="space-y-5">
          <div className="bg-amber-950/25 border border-amber-900/50 rounded-md px-4 py-3 text-xs text-amber-200/90">
            Workers appear <span className="font-semibold">Online</span> only after sending an authenticated heartbeat within the last 30 seconds. This preview runtime is ephemeral and is not a persistent production VPS worker.
          </div>

          <form onSubmit={handleRegisterWorker} className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-4">
            <h2 className="text-sm font-semibold text-white">Register external Docker VPS worker</h2>
            <div className="grid sm:grid-cols-3 gap-3">
              <input
                type="text"
                required
                minLength={2}
                maxLength={64}
                value={newWorkerName}
                onChange={(e) => setNewWorkerName(e.target.value)}
                placeholder="Worker name (e.g. mumbai-docker-01)"
                className="bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <input
                type="text"
                required
                minLength={2}
                maxLength={48}
                value={newWorkerRegion}
                onChange={(e) => setNewWorkerRegion(e.target.value)}
                placeholder="Region (e.g. in-mumbai-1)"
                className="bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md"
              >
                <Plus className="w-3.5 h-3.5" />
                Generate worker token
              </button>
            </div>
          </form>

          {issuedToken && (
            <div className="bg-emerald-950/30 border border-emerald-900/60 rounded-lg p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <p className="text-xs font-medium text-emerald-300">
                  One-time worker token for <span className="font-mono">{issuedToken.workerId}</span> — copy now. Only its SHA-256 hash is stored on the server; it cannot be shown again.
                </p>
                <button
                  type="button"
                  onClick={() => setIssuedToken(null)}
                  className="text-emerald-300/70 hover:text-emerald-200 shrink-0"
                  aria-label="Dismiss token banner"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 bg-slate-950 border border-slate-800 rounded px-3 py-2 text-xs font-mono text-slate-100 break-all">
                  {issuedToken.token}
                </code>
                <button
                  type="button"
                  onClick={() => void copyToken()}
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs bg-slate-800 hover:bg-slate-700 text-white rounded-md shrink-0"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="bg-slate-950 border border-slate-800 rounded px-3 py-2 text-[11px] font-mono text-slate-300 overflow-x-auto">
{`CONTROL_PLANE_URL="${window.location.origin}" WORKER_ID="${issuedToken.workerId}" WORKER_TOKEN="<paste-token>" docker compose -f worker/docker-compose.yml up -d --build`}
              </pre>
            </div>
          )}

          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Worker</th>
                  <th className="py-3 px-4 font-medium">Health</th>
                  <th className="py-3 px-4 font-medium">Last heartbeat</th>
                  <th className="py-3 px-4 font-medium">Mode / Runtime</th>
                  <th className="py-3 px-4 font-medium">Host / Specs</th>
                  <th className="py-3 px-4 font-medium text-right">Bots</th>
                  <th className="py-3 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {workers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 px-4 text-center text-slate-500">
                      No workers registered yet.
                    </td>
                  </tr>
                ) : (
                  workers.map((w) => (
                    <tr key={w.id}>
                      <td className="py-3 px-4">
                        <div className="text-white font-medium">{w.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">{w.id} · {w.region}</div>
                      </td>
                      <td className="py-3 px-4">
                        <StatusText status={w.online ? (w.draining ? 'draining' : 'online') : 'offline'} />
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                        {w.heartbeatAgeSec !== null && w.heartbeatAgeSec !== undefined
                          ? `${w.heartbeatAgeSec}s ago`
                          : 'Awaiting heartbeat'}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-300">
                        <div>
                          {w.executionMode}
                          {w.dockerAvailable ? ' (Docker)' : ''}
                        </div>
                        {w.pythonVersion && (
                          <div className="text-[11px] text-slate-500">{w.pythonVersion}</div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                        {w.hostname
                          ? `${w.hostname} · ${w.cpuCores ?? '?'}c · ${w.memoryFreeMb ?? '?'}/${w.memoryTotalMb ?? '?'} MB`
                          : '—'}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">{w.activeProjects}</td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleToggleDrain(w)}
                          className="inline-flex items-center gap-1 text-xs text-amber-400 hover:text-amber-300 disabled:opacity-50"
                        >
                          <Pause className="w-3.5 h-3.5" />
                          {w.draining ? 'Resume' : 'Drain'}
                        </button>
                        {!w.isLocalManaged && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRotateToken(w.id)}
                            className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Rotate
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRevokeWorker(w.id)}
                          className="inline-flex items-center gap-1 text-xs text-red-400 hover:text-red-300 disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'jobs' && (
        <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400">
              <tr>
                <th className="py-3 px-4 font-medium">Job ID</th>
                <th className="py-3 px-4 font-medium">Project</th>
                <th className="py-3 px-4 font-medium">Action</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium">Worker</th>
                <th className="py-3 px-4 font-medium">Summary</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {jobs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-slate-500">No deployment jobs queued yet.</td>
                </tr>
              ) : (
                jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="py-3 px-4 font-mono text-slate-300">{j.id}</td>
                    <td className="py-3 px-4 font-mono text-slate-400">{j.projectId}</td>
                    <td className="py-3 px-4 capitalize text-white">{j.action}</td>
                    <td className="py-3 px-4"><StatusText status={j.status} /></td>
                    <td className="py-3 px-4 font-mono text-slate-400">{j.workerId || '—'}</td>
                    <td className="py-3 px-4 text-slate-300 max-w-sm truncate">{j.summary}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'plans' && (
        <div className="space-y-4">
          <div className="bg-slate-900 border border-slate-800 rounded-lg px-4 py-3 text-xs text-slate-400">
            Changes made here update INR pricing tiers and default quotas server-side for new orders and customer upgrades. Live payment collection remains disabled until Razorpay credentials are configured.
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Plan</th>
                  <th className="py-3 px-4 font-medium text-right">Price (INR/mo)</th>
                  <th className="py-3 px-4 font-medium text-right">Max bots</th>
                  <th className="py-3 px-4 font-medium text-right">CPU</th>
                  <th className="py-3 px-4 font-medium text-right">RAM (MB)</th>
                  <th className="py-3 px-4 font-medium text-right">Disk (MB)</th>
                  <th className="py-3 px-4 font-medium text-right">Usage</th>
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {plans.map((p) => {
                  const isEditing = editingPlanId === p.id && planDraft;
                  return (
                    <tr key={p.id}>
                      <td className="py-3 px-4">
                        <div className="text-white font-medium">{p.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">{p.id}</div>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {isEditing ? (
                          <input
                            type="number"
                            min={0}
                            disabled={p.id === 'free'}
                            value={planDraft.priceInr}
                            onChange={(e) => setPlanDraft({ ...planDraft, priceInr: Number(e.target.value) })}
                            className="w-20 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white text-right disabled:opacity-50"
                          />
                        ) : (
                          formatInr(p.priceInr)
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {isEditing ? (
                          <input
                            type="number"
                            min={1}
                            max={500}
                            value={planDraft.maxProjects}
                            onChange={(e) => setPlanDraft({ ...planDraft, maxProjects: Number(e.target.value) })}
                            className="w-16 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white text-right"
                          />
                        ) : (
                          p.maxProjects
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {isEditing ? (
                          <input
                            type="number"
                            step={0.25}
                            min={0.1}
                            max={64}
                            value={planDraft.cpuLimitCores}
                            onChange={(e) => setPlanDraft({ ...planDraft, cpuLimitCores: Number(e.target.value) })}
                            className="w-16 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white text-right"
                          />
                        ) : (
                          `${p.cpuLimitCores}c`
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {isEditing ? (
                          <input
                            type="number"
                            min={64}
                            max={131072}
                            value={planDraft.memoryLimitMb}
                            onChange={(e) => setPlanDraft({ ...planDraft, memoryLimitMb: Number(e.target.value) })}
                            className="w-20 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white text-right"
                          />
                        ) : (
                          p.memoryLimitMb
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">
                        {isEditing ? (
                          <input
                            type="number"
                            min={50}
                            max={1048576}
                            value={planDraft.storageLimitMb}
                            onChange={(e) => setPlanDraft({ ...planDraft, storageLimitMb: Number(e.target.value) })}
                            className="w-24 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white text-right"
                          />
                        ) : (
                          p.storageLimitMb
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-400 whitespace-nowrap">
                        {p.customerCount}u / {p.projectCount}p
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSavePlan(p.id)}
                              className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                            >
                              <Save className="w-3.5 h-3.5" />
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingPlanId(null);
                                setPlanDraft(null);
                              }}
                              className="text-xs text-slate-400 hover:text-slate-200"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPlanId(p.id);
                              setPlanDraft({
                                priceInr: p.priceInr,
                                maxProjects: p.maxProjects,
                                cpuLimitCores: p.cpuLimitCores,
                                memoryLimitMb: p.memoryLimitMb,
                                storageLimitMb: p.storageLimitMb,
                              });
                            }}
                            className="text-xs text-blue-400 hover:text-blue-300"
                          >
                            Edit
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'billing' && overview && (
        <div className="space-y-5">
          <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-white">Live payment gateway control (Razorpay INR)</h2>
              <p className="text-xs text-slate-400">
                Credentials status: <span className={overview.razorpayConfigured ? 'text-emerald-400' : 'text-amber-400'}>
                  {overview.razorpayConfigured ? 'Configured in env' : 'Missing RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET'}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleToggleLivePayments()}
              className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white rounded-md"
            >
              {overview.livePaymentsEnabled ? 'Disable live payments' : 'Enable live payments'}
            </button>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Order</th>
                  <th className="py-3 px-4 font-medium">Customer</th>
                  <th className="py-3 px-4 font-medium">Plan</th>
                  <th className="py-3 px-4 font-medium text-right">Amount</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {orders.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-6 px-4 text-center text-slate-500">No upgrade orders submitted yet.</td>
                  </tr>
                ) : (
                  orders.map((ord) => (
                    <tr key={ord.id}>
                      <td className="py-3 px-4 font-mono text-slate-300">{ord.id}</td>
                      <td className="py-3 px-4 text-slate-300">{ord.ownerEmail || ord.ownerId}</td>
                      <td className="py-3 px-4 capitalize text-white">{ord.planId}</td>
                      <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-200">{formatInr(ord.amountInr)}</td>
                      <td className="py-3 px-4"><StatusText status={ord.status} /></td>
                      <td className="py-3 px-4 text-right space-x-2">
                        {ord.status === 'pending_admin_activation' && (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleOrderAction(ord.id, 'activated')}
                              className="text-xs text-emerald-400 hover:text-emerald-300 disabled:opacity-50"
                            >
                              Activate
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleOrderAction(ord.id, 'cancelled')}
                              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50"
                            >
                              Cancel
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'visihost' && visihost && (
        <div className="space-y-5">
          <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5 max-w-2xl">
              <h2 className="text-sm font-semibold text-white">VisiHost Billing API (Read-Only)</h2>
              <p className="text-xs text-slate-400">
                Strict read-only mode is enforced in server code. No base URL or authentication scheme is guessed for <span className="font-mono text-slate-300">vh_live_</span> keys, and Pterodactyl <span className="font-mono text-slate-300">ptlc_</span> keys are rejected.
              </p>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs pt-1">
                <span className="text-slate-400">Mode: <span className="text-emerald-400 font-medium">Read-only</span></span>
                <span className="text-slate-400">Purchases: <span className="text-amber-400 font-medium">Disabled</span></span>
                <span className="text-slate-400">Renewals: <span className="text-amber-400 font-medium">Disabled</span></span>
                <span className="text-slate-400">
                  Live connectivity:{' '}
                  <span className={visihostProbe?.ok ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                    {visihostProbe?.ok ? `Verified (HTTP ${visihostProbe.httpStatus})` : 'Not verified'}
                  </span>
                </span>
              </div>
            </div>
            <button
              type="button"
              disabled={checkingVisihost || !visihost.configuredForReadOnly}
              onClick={() => void handleCheckVisihost()}
              className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-md whitespace-nowrap"
            >
              {checkingVisihost ? 'Checking...' : 'Run read-only check'}
            </button>
          </div>

          {visihost.blocker && (
            <div className="p-3 bg-amber-950/30 border border-amber-900/60 rounded-md text-xs text-amber-200">
              {visihost.blocker}
            </div>
          )}

          {(visihost.ordersEnvRequested || visihost.renewalsEnvRequested) && (
            <div className="p-3 bg-slate-900 border border-slate-700 rounded-md text-xs text-slate-300">
              Order/renewal environment flags are ignored while read-only mode is hard-enforced.
            </div>
          )}

          {visihostProbe && (
            <div
              className={`p-3 rounded-md text-xs border ${
                visihostProbe.ok
                  ? 'bg-emerald-950/30 border-emerald-900/60 text-emerald-200'
                  : 'bg-red-950/30 border-red-900/60 text-red-200'
              }`}
            >
              {visihostProbe.message}
              <span className="block text-[11px] opacity-75 mt-1 font-mono">
                Checked: {new Date(visihostProbe.checkedAt).toLocaleString()}
              </span>
            </div>
          )}

          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Server Environment Variable</th>
                  <th className="py-3 px-4 font-medium text-right">Runtime Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(Object.entries(visihost.secrets) as Array<[keyof VisiHostStatus['secrets'], VisiHostStatus['secrets'][keyof VisiHostStatus['secrets']]]>).map(
                  ([key, state]) => (
                    <tr key={key}>
                      <td className="py-3 px-4 font-mono text-slate-200">{key}</td>
                      <td className="py-3 px-4 text-right font-mono font-medium">
                        <span className={state === 'PRESENT' ? 'text-emerald-400' : 'text-amber-400'}>
                          {state}
                        </span>
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'audit' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-64 max-w-full">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={auditQuery}
                  onChange={(e) => setAuditQuery(e.target.value)}
                  placeholder="Filter action, actor, resource..."
                  className="w-full bg-slate-900 border border-slate-800 rounded-md pl-8 pr-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
              <select
                value={auditResourceFilter}
                onChange={(e) => setAuditResourceFilter(e.target.value)}
                aria-label="Filter by resource type"
                className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
              >
                <option value="all">All resources</option>
                <option value="project">project</option>
                <option value="deployment">deployment</option>
                <option value="secret">secret</option>
                <option value="worker">worker</option>
                <option value="billing">billing</option>
                <option value="user">user</option>
                <option value="config">config</option>
              </select>
              <select
                value={auditRoleFilter}
                onChange={(e) => setAuditRoleFilter(e.target.value)}
                aria-label="Filter by actor role"
                className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
              >
                <option value="all">All roles</option>
                <option value="owner">owner</option>
                <option value="customer">customer</option>
                <option value="worker">worker</option>
                <option value="system">system</option>
              </select>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-[11px] font-mono tabular-nums text-slate-400">
                Showing {filteredAuditLogs.length} of {auditFilteredCount || filteredAuditLogs.length} matched ({auditTotalCount || auditLogs.length} total)
              </span>
              <button
                type="button"
                onClick={handleExportAuditJson}
                disabled={filteredAuditLogs.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 rounded-md whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Export JSON
              </button>
            </div>
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Time</th>
                  <th className="py-3 px-4 font-medium">Action</th>
                  <th className="py-3 px-4 font-medium">Actor</th>
                  <th className="py-3 px-4 font-medium">Resource</th>
                  <th className="py-3 px-4 font-medium">Summary</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredAuditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 px-4 text-center text-slate-500">No matching audit entries.</td>
                  </tr>
                ) : (
                  filteredAuditLogs.map((entry) => (
                    <tr key={entry.id}>
                      <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                        {new Date(entry.createdAt).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 font-mono text-blue-300">{entry.action}</td>
                      <td className="py-3 px-4 text-slate-400">{entry.actorRole}</td>
                      <td className="py-3 px-4 font-mono text-slate-400">
                        {entry.resourceType}:{entry.resourceId}
                      </td>
                      <td className="py-3 px-4 text-slate-200">{entry.summary}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
