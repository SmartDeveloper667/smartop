import { useState } from 'react';
import { Server, ShieldCheck, Terminal, Cpu } from 'lucide-react';
import { signInWithGoogle } from '../lib/firebase';
import type { HealthResponse } from '../types';

interface AuthViewProps {
  health: HealthResponse | null;
}

export function AuthView({ health }: AuthViewProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSignIn = async () => {
    setError(null);
    setLoading(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to complete sign in.');
    } finally {
      setLoading(false);
    }
  };

  const infra = health?.infrastructure;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="border-b border-slate-800/80 px-6 py-4 flex items-center justify-between gap-8 max-w-6xl w-full mx-auto">
        <span className="text-base font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          SMART VPS HOSTING
        </span>
        <nav className="hidden md:flex items-center gap-6 text-sm text-slate-400">
          <span className="whitespace-nowrap shrink-0">Python Worker Control Plane</span>
          <span className="whitespace-nowrap shrink-0">Docker Isolation</span>
          <span className="whitespace-nowrap shrink-0">INR Billing</span>
        </nav>
        <button
          type="button"
          onClick={handleSignIn}
          disabled={loading}
          className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          {loading ? 'Signing in...' : 'Sign in with Google'}
        </button>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-16 grid lg:grid-cols-12 gap-12 items-start">
        <div className="lg:col-span-7 space-y-6">
          <p className="text-xs font-medium text-blue-400">Telegram Bot Hosting Infrastructure</p>
          <h1 className="text-4xl lg:text-5xl font-semibold tracking-tight text-white leading-tight [text-wrap:balance]">
            Deploy Python Telegram bots on real isolated worker nodes.
          </h1>
          <p className="text-base text-slate-400 leading-relaxed max-w-2xl">
            Manage project source uploads, GitHub repository configs, encrypted environment secrets,
            deployment queues, real process logs, and INR billing plans from a single control plane.
            No simulated containers, fabricated metrics, or fake payment balances.
          </p>

          <div className="pt-2 flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={handleSignIn}
              disabled={loading}
              className="px-6 py-3 text-sm font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-md transition-colors"
            >
              {loading ? 'Opening Google Sign-In...' : 'Continue with Google'}
            </button>
            <span className="text-xs text-slate-500">
              Authenticated via Firebase Authentication &amp; Firestore
            </span>
          </div>

          {error && (
            <div className="p-3 bg-red-950/40 border border-red-900/60 rounded-md text-xs text-red-300 max-w-lg">
              {error}
            </div>
          )}

          <div className="pt-8 border-t border-slate-800/80 grid sm:grid-cols-3 gap-6">
            <div className="space-y-1.5">
              <Terminal className="w-4 h-4 text-slate-400" />
              <h2 className="text-sm font-medium text-white">Real Worker Protocol</h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                Queued jobs wait for authenticated heartbeat check-ins from your Python worker daemon.
              </p>
            </div>
            <div className="space-y-1.5">
              <ShieldCheck className="w-4 h-4 text-slate-400" />
              <h2 className="text-sm font-medium text-white">Encrypted Secrets</h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                Bot tokens are encrypted with AES-256-GCM, hidden after save, and redacted from logs.
              </p>
            </div>
            <div className="space-y-1.5">
              <Cpu className="w-4 h-4 text-slate-400" />
              <h2 className="text-sm font-medium text-white">Resource Quotas</h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                CPU, memory, PID, and disk limits enforced via Docker Compose isolation on Linux hosts.
              </p>
            </div>
          </div>
        </div>

        <aside className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Server className="w-4 h-4 text-blue-400" />
            <span>Live Host Readiness</span>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Direct capability report from the control-plane server. Items requiring administrator
            provisioning are flagged honestly.
          </p>
          <dl className="divide-y divide-slate-800 text-xs">
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Python runtime</dt>
              <dd className={`font-mono tabular-nums ${infra?.pythonAvailable ? 'text-emerald-400' : 'text-amber-400'}`}>
                {infra ? (infra.pythonAvailable ? infra.pythonVersion || 'Available' : 'Missing') : 'Checking...'}
              </dd>
            </div>
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Docker daemon</dt>
              <dd className={`font-mono tabular-nums ${infra?.dockerAvailable ? 'text-emerald-400' : 'text-amber-400'}`}>
                {infra
                  ? infra.dockerAvailable
                    ? `Docker ${infra.dockerVersion}`
                    : 'Not installed (admin setup)'
                  : 'Checking...'}
              </dd>
            </div>
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Connected workers</dt>
              <dd className="font-mono tabular-nums text-slate-200">
                {infra ? infra.onlineWorkerCount : '—'}
              </dd>
            </div>
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Secrets encryption key</dt>
              <dd className={infra?.encryptionKeyPersistent ? 'text-emerald-400' : 'text-amber-400'}>
                {infra ? (infra.encryptionKeyPersistent ? 'Persistent env key' : 'Ephemeral (set env var)') : '—'}
              </dd>
            </div>
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Live INR payments</dt>
              <dd className={infra?.livePaymentsEnabled ? 'text-emerald-400' : 'text-amber-400'}>
                {infra ? (infra.livePaymentsEnabled ? 'Active (Razorpay)' : 'Admin approval mode') : '—'}
              </dd>
            </div>
            <div className="py-3 flex items-center justify-between gap-4">
              <dt className="text-slate-400">Platform Owner access</dt>
              <dd className={infra?.ownerConfigured ? 'text-emerald-400' : 'text-amber-400'}>
                {infra
                  ? infra.ownerConfigured
                    ? infra.ownerBound
                      ? 'Configured (single bound identity)'
                      : 'Configured (awaiting first sign-in)'
                    : 'Not configured (fail-closed)'
                  : '—'}
              </dd>
            </div>
          </dl>
        </aside>
      </main>
    </div>
  );
}
