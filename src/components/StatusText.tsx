import type { ProjectStatus } from '../types';

const STATUS_META: Record<string, { label: string; color: string }> = {
  running: { label: 'Running', color: 'text-emerald-400' },
  online: { label: 'Online', color: 'text-emerald-400' },
  draining: { label: 'Draining', color: 'text-amber-400' },
  activated: { label: 'Activated', color: 'text-emerald-400' },
  queued: { label: 'Queued', color: 'text-blue-400' },
  claimed: { label: 'Claimed', color: 'text-blue-400' },
  building: { label: 'Building', color: 'text-blue-400' },
  starting: { label: 'Starting', color: 'text-blue-400' },
  awaiting_worker: { label: 'Awaiting worker', color: 'text-amber-400' },
  pending_admin_activation: { label: 'Pending admin approval', color: 'text-amber-400' },
  draft: { label: 'Draft', color: 'text-slate-400' },
  stopped: { label: 'Stopped', color: 'text-slate-400' },
  offline: { label: 'Offline', color: 'text-slate-400' },
  cancelled: { label: 'Cancelled', color: 'text-slate-400' },
  crashed: { label: 'Crashed', color: 'text-red-400' },
  failed: { label: 'Failed', color: 'text-red-400' },
};

export function StatusText({ status }: { status: ProjectStatus | string }) {
  const meta = STATUS_META[status] ?? { label: status.replace(/_/g, ' '), color: 'text-slate-400' };
  return (
    <span className={`font-medium text-xs whitespace-nowrap ${meta.color}`}>
      {meta.label}
    </span>
  );
}

export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);
}

export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ${seconds % 60}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}
