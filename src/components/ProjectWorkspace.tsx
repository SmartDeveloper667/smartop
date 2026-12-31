import { useState, useEffect, useCallback, useRef } from 'react';
import {
  ArrowLeft,
  Play,
  Square,
  RotateCcw,
  Rocket,
  Upload,
  KeyRound,
  Trash2,
  RefreshCw,
  FileCode2,
  GitBranch,
  Terminal,
  Activity,
} from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { apiRequest } from '../lib/api';
import {
  deleteEnvMetaFromFirestore,
  recordDeploymentInFirestore,
  removeProjectFromFirestore,
  syncEnvMetaToFirestore,
  syncProjectToFirestore,
} from '../lib/firestoreSync';
import type { DeploymentJob, EnvKeyMeta, LogEntry, ProjectSummary } from '../types';
import { formatUptime, StatusText } from './StatusText';

interface ProjectWorkspaceProps {
  projectId: string;
  onBack: () => void;
  onDeleted: () => void;
  onlineWorkers: number;
}

type WorkspaceTab = 'overview' | 'source' | 'secrets' | 'logs';

const STARTER_BOT_CODE = `import os
import time

# Real Python bot worker loop. Replace with python-telegram-bot or aiogram logic.
token_set = bool(os.environ.get("TELEGRAM_BOT_TOKEN"))
print(f"Bot process starting (TELEGRAM_BOT_TOKEN configured: {token_set})", flush=True)

heartbeat = 0
while True:
    heartbeat += 1
    print(f"Worker heartbeat #{heartbeat}", flush=True)
    time.sleep(10)
`;

export function ProjectWorkspace({
  projectId,
  onBack,
  onDeleted,
  onlineWorkers,
}: ProjectWorkspaceProps) {
  const [tab, setTab] = useState<WorkspaceTab>('overview');
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [deployments, setDeployments] = useState<DeploymentJob[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [secrets, setSecrets] = useState<EnvKeyMeta[]>([]);
  const [encryptionPersistent, setEncryptionPersistent] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Editable project config state
  const [startupCommand, setStartupCommand] = useState('python3 bot.py');
  const [sourceType, setSourceType] = useState<'upload' | 'github'>('upload');
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('main');
  const [autoRestart, setAutoRestart] = useState(true);
  const [healthInterval, setHealthInterval] = useState(30);

  // Inline editor state
  const [editorFilename, setEditorFilename] = useState('bot.py');
  const [editorContent, setEditorContent] = useState(STARTER_BOT_CODE);

  // Secret form state
  const [secretKey, setSecretKey] = useState('');
  const [secretVal, setSecretVal] = useState('');
  const [secretIsSensitive, setSecretIsSensitive] = useState(true);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [projRes, depRes, logRes, secRes] = await Promise.all([
        apiRequest<{ project: ProjectSummary }>(`/api/projects/${projectId}`),
        apiRequest<{ deployments: DeploymentJob[] }>(`/api/projects/${projectId}/deployments`),
        apiRequest<{ logs: LogEntry[] }>(`/api/projects/${projectId}/logs`),
        apiRequest<{ keys: EnvKeyMeta[]; encryptionKeyPersistent: boolean }>(`/api/projects/${projectId}/secrets`),
      ]);
      setProject(projRes.project);
      setStartupCommand(projRes.project.startupCommand);
      setSourceType(projRes.project.sourceType);
      setRepoUrl(projRes.project.repoUrl);
      setBranch(projRes.project.branch);
      setAutoRestart(projRes.project.autoRestart);
      setHealthInterval(projRes.project.healthCheckIntervalSec);
      setDeployments(depRes.deployments);
      setLogs(logRes.logs);
      setSecrets(secRes.keys);
      setEncryptionPersistent(secRes.encryptionKeyPersistent);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project workspace.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Poll live status/logs gently only while viewing active project logs or running state
  useEffect(() => {
    if (!project) return;
    if (!['running', 'queued', 'building', 'starting'].includes(project.status)) return;
    const timer = window.setInterval(() => {
      void loadAll();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [project?.status, loadAll]);

  const handleLifecycleAction = async (action: 'deploy' | 'redeploy' | 'start' | 'stop' | 'restart') => {
    setBusyAction(action);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{
        job: DeploymentJob;
        project: ProjectSummary;
        onlineWorkers: number;
      }>(`/api/projects/${projectId}/deploy`, {
        method: 'POST',
        body: { action },
      });
      setProject(res.project);
      const [projSync, depSync] = await Promise.all([
        syncProjectToFirestore(res.project, false),
        recordDeploymentInFirestore(res.job),
      ]);
      const syncWarning =
        !projSync.ok || !depSync.ok
          ? ` (Firestore sync warning: ${!projSync.ok ? projSync.error : ''}${!depSync.ok ? ` ${depSync.error}` : ''})`
          : '';
      setNotice(
        (res.onlineWorkers > 0
          ? `Action "${action}" queued (job ${res.job.id}). Waiting for connected worker confirmation.`
          : `Action "${action}" queued as awaiting worker — no worker daemon is online, so no running status is fabricated.`) + syncWarning,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deployment action failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('config');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ project: ProjectSummary }>(`/api/projects/${projectId}`, {
        method: 'PATCH',
        body: {
          startupCommand,
          sourceType,
          repoUrl,
          branch,
          autoRestart,
          healthCheckIntervalSec: healthInterval,
        },
      });
      setProject(res.project);
      await syncProjectToFirestore(res.project, false);
      setNotice('Project configuration saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save configuration.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusyAction('upload');
    setError(null);
    setNotice(null);
    try {
      const formData = new FormData();
      Array.from(files).forEach((f) => formData.append('files', f));
      const res = await apiRequest<{
        project: ProjectSummary;
        detectedFiles: string[];
        hasRequirements: boolean;
      }>(`/api/projects/${projectId}/upload`, {
        method: 'POST',
        formData,
      });
      setProject(res.project);
      await syncProjectToFirestore(res.project, false);
      setNotice(
        `Uploaded ${res.detectedFiles.length} file(s). requirements.txt ${res.hasRequirements ? 'detected' : 'not found'}.`,
      );
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveInlineFile = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('inline');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ saved: string; project: ProjectSummary }>(
        `/api/projects/${projectId}/files`,
        {
          method: 'POST',
          body: { filename: editorFilename, content: editorContent },
        },
      );
      setProject(res.project);
      await syncProjectToFirestore(res.project, false);
      setNotice(`Saved ${res.saved} to project workspace.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save file.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setBusyAction('secret');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ key: EnvKeyMeta; encryptionKeyPersistent: boolean }>(
        `/api/projects/${projectId}/secrets`,
        {
          method: 'PUT',
          body: { keyName: secretKey.trim().toUpperCase(), value: secretVal, isSecret: secretIsSensitive },
        },
      );
      setEncryptionPersistent(res.encryptionKeyPersistent);
      const syncRes = await syncEnvMetaToFirestore(projectId, project.ownerId, res.key);
      setSecretKey('');
      setSecretVal('');
      setNotice(
        syncRes.ok
          ? `Encrypted secret ${res.key.keyName} saved (value is hidden permanently after saving).`
          : `Encrypted secret ${res.key.keyName} saved on server, but Firestore metadata sync failed: ${syncRes.error}`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save secret.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSecret = async (keyName: string) => {
    setError(null);
    try {
      await apiRequest(`/api/projects/${projectId}/secrets/${keyName}`, { method: 'DELETE' });
      await deleteEnvMetaFromFirestore(projectId, keyName);
      setNotice(`Deleted environment variable ${keyName}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete secret.');
    }
  };

  const handleDeleteProject = async () => {
    setBusyAction('delete');
    setError(null);
    try {
      await apiRequest(`/api/projects/${projectId}`, { method: 'DELETE' });
      await removeProjectFromFirestore(projectId);
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete project.');
      setBusyAction(null);
    }
  };

  if (loading) {
    return <div className="p-8 text-sm text-slate-400">Loading project workspace...</div>;
  }

  if (!project) {
    return (
      <div className="space-y-4">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-2 text-xs text-slate-400 hover:text-white">
          <ArrowLeft className="w-4 h-4" />
          Back to projects
        </button>
        <div className="bg-slate-900 border border-slate-800 rounded-lg p-6 text-sm text-red-300">
          {error || 'Project not found.'}
        </div>
      </div>
    );
  }

  const metricsData = project.metricsHistory.map((m) => ({
    time: new Date(m.ts).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    cpu: m.cpuPercent,
    ram: m.memoryMb,
  }));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            All projects
          </button>
          <h1 className="text-2xl font-semibold text-white tracking-tight">{project.name}</h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <StatusText status={project.status} />
            <span aria-hidden="true">·</span>
            <span className="font-mono">{project.startupCommand}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {project.cpuLimitCores} vCPU / {project.memoryLimitMb} MB RAM / {project.storageLimitMb} MB disk
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleLifecycleAction('deploy')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors whitespace-nowrap"
          >
            <Rocket className="w-3.5 h-3.5" />
            Deploy
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleLifecycleAction('start')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 rounded-md transition-colors whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            Start
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleLifecycleAction('restart')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 rounded-md transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Restart
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleLifecycleAction('stop')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-red-900/60 disabled:opacity-50 text-slate-100 rounded-md transition-colors whitespace-nowrap"
          >
            <Square className="w-3.5 h-3.5" />
            Stop
          </button>
        </div>
      </div>

      {onlineWorkers === 0 && (
        <div className="bg-amber-950/25 border border-amber-900/50 rounded-md px-4 py-3 text-xs text-amber-200/90">
          No worker daemon is currently connected. Deployments stay honestly in <span className="font-mono">awaiting_worker</span> until an administrator starts the local Python worker or registers a Docker VPS worker.
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-950/40 border border-red-900/60 rounded-md text-xs text-red-300">{error}</div>
      )}
      {notice && (
        <div className="p-3 bg-blue-950/40 border border-blue-900/60 rounded-md text-xs text-blue-200">{notice}</div>
      )}

      <div className="flex items-center gap-1 p-1 bg-slate-900 border border-slate-800 rounded-lg w-fit overflow-x-auto max-w-full">
        {(
          [
            { id: 'overview', label: 'Overview & Telemetry', icon: Activity },
            { id: 'source', label: 'Source & Deploy Config', icon: FileCode2 },
            { id: 'secrets', label: `Secrets (${secrets.length})`, icon: KeyRound },
            { id: 'logs', label: `Logs & History`, icon: Terminal },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                active ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === 'overview' && (
        <div className="space-y-6">
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-1">
              <p className="text-xs text-slate-400">CPU usage (live)</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white">
                {project.latestMetrics ? `${project.latestMetrics.cpuPercent.toFixed(1)}%` : '—'}
              </p>
              <p className="text-xs text-slate-500">Limit {project.cpuLimitCores} vCPU</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-1">
              <p className="text-xs text-slate-400">Memory RSS (live)</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white">
                {project.latestMetrics ? `${project.latestMetrics.memoryMb.toFixed(1)} MB` : '—'}
              </p>
              <p className="text-xs text-slate-500">Limit {project.memoryLimitMb} MB</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-1">
              <p className="text-xs text-slate-400">Workspace storage</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white">
                {project.latestMetrics ? `${project.latestMetrics.storageMb.toFixed(2)} MB` : '—'}
              </p>
              <p className="text-xs text-slate-500">Limit {project.storageLimitMb} MB</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-1">
              <p className="text-xs text-slate-400">Process uptime</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-white">
                {project.latestMetrics ? formatUptime(project.latestMetrics.uptimeSec) : '—'}
              </p>
              <p className="text-xs text-slate-500">
                {project.pid ? `PID ${project.pid}` : 'No live process'} · Restarts {project.restartCount}
              </p>
            </div>
          </div>

          <div className="grid lg:grid-cols-2 gap-4">
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Real-time CPU %</h2>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
              </div>
              {metricsData.length === 0 ? (
                <div className="h-52 flex items-center justify-center text-xs text-slate-500 text-center px-6">
                  No CPU metrics received yet. Start a worker and deploy this bot to stream real /proc telemetry.
                </div>
              ) : (
                <div className="h-52">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={metricsData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                      <XAxis dataKey="time" stroke="#64748b" tick={{ fontSize: 10 }} />
                      <YAxis stroke="#64748b" tick={{ fontSize: 10 }} />
                      <Tooltip
                        contentStyle={{ backgroundColor: '#0f172a', border: '1px solid #334155', fontSize: 12 }}
                      />
                      <Area type="monotone" dataKey="cpu" stroke="#3b82f6" fill="#3b82f6" fillOpacity={0.18} />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-3">
              <h2 className="text-sm font-semibold text-white">Real-time Memory (MB)</h2>
              {metricsData.length === 0 ? (
                <div className="h-52 flex items-center justify-center text-xs text-slate-500 text-center px-6">
                  No memory metrics received yet. Zero fabricated statistics are displayed when idle.
                </div>
              ) : (
                <div className="h-52">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={metricsData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                      <XAxis dataKey="time" stroke="#64748b" tick={{ fontSize: 10 }} />
                      <YAxis stroke="#64748b" tick={{ fontSize: 10 }} />
                      <Tooltip
                        contentStyle={{ backgroundColor: '#0f172a', border: '1px solid #334155', fontSize: 12 }}
                      />
                      <Area type="monotone" dataKey="ram" stroke="#16a34a" fill="#16a34a" fillOpacity={0.18} />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-white">Danger zone</h2>
              <p className="text-xs text-slate-400">
                Permanently delete this project, its uploaded workspace files, and all encrypted secrets.
              </p>
            </div>
            {confirmDelete ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busyAction === 'delete'}
                  onClick={() => void handleDeleteProject()}
                  className="px-3 py-1.5 text-xs font-medium bg-red-600 hover:bg-red-500 text-white rounded-md"
                >
                  {busyAction === 'delete' ? 'Deleting...' : 'Confirm delete'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-400 border border-red-900/60 hover:bg-red-950/40 rounded-md transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete project
              </button>
            )}
          </div>
        </div>
      )}

      {tab === 'source' && (
        <div className="grid lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 space-y-6">
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Upload Python project (.zip or .py)</h2>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busyAction === 'upload'}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {busyAction === 'upload' ? 'Uploading...' : 'Select files'}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".zip,.py,.txt,.json,.yaml,.yml,.toml,.cfg,.ini,.md"
                  className="hidden"
                  onChange={(e) => void handleFileUpload(e.target.files)}
                />
              </div>
              <p className="text-xs text-slate-400">
                Archives are validated against Zip Slip traversal and symlink escapes. <code className="font-mono text-slate-300">requirements.txt</code> is detected automatically.
              </p>
              {project.uploadedFiles.length > 0 ? (
                <div className="bg-slate-950 border border-slate-800 rounded-md p-3 text-xs font-mono text-slate-300 space-y-1 max-h-40 overflow-y-auto">
                  {project.uploadedFiles.map((f) => (
                    <div key={f}>{f}</div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">No files uploaded yet.</p>
              )}
              {project.hasRequirements && (
                <div className="pt-2 border-t border-slate-800 space-y-1">
                  <p className="text-xs font-medium text-emerald-400">
                    requirements.txt detected ({project.requirementsPackages.length} package(s))
                  </p>
                  <p className="text-xs font-mono text-slate-400">
                    {project.requirementsPackages.join(', ') || 'No pinned packages'}
                  </p>
                </div>
              )}
            </div>

            <form onSubmit={handleSaveInlineFile} className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-white">Quick file editor</h2>
                <button
                  type="button"
                  onClick={() => {
                    setEditorFilename('bot.py');
                    setEditorContent(STARTER_BOT_CODE);
                  }}
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Load heartbeat script template
                </button>
              </div>
              <input
                type="text"
                value={editorFilename}
                onChange={(e) => setEditorFilename(e.target.value)}
                placeholder="bot.py or requirements.txt"
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <textarea
                value={editorContent}
                onChange={(e) => setEditorContent(e.target.value)}
                rows={10}
                spellCheck={false}
                className="w-full bg-slate-950 border border-slate-800 rounded-md p-3 text-xs font-mono text-slate-200 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={busyAction === 'inline'}
                className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white rounded-md transition-colors"
              >
                {busyAction === 'inline' ? 'Saving...' : 'Save file to workspace'}
              </button>
            </form>
          </div>

          <form onSubmit={handleSaveConfig} className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-4 h-fit">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <GitBranch className="w-4 h-4 text-blue-400" />
              <span>Startup &amp; GitHub configuration</span>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-400">Source mode</label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSourceType('upload')}
                  className={`flex-1 py-1.5 text-xs rounded-md border ${
                    sourceType === 'upload'
                      ? 'bg-slate-800 border-blue-500/60 text-white'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  Upload
                </button>
                <button
                  type="button"
                  onClick={() => setSourceType('github')}
                  className={`flex-1 py-1.5 text-xs rounded-md border ${
                    sourceType === 'github'
                      ? 'bg-slate-800 border-blue-500/60 text-white'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  GitHub HTTPS
                </button>
              </div>
            </div>

            {sourceType === 'github' && (
              <>
                <div className="space-y-1.5">
                  <label className="text-xs text-slate-400">Repository URL (HTTPS only)</label>
                  <input
                    type="url"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder="https://github.com/owner/telegram-bot"
                    className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs text-slate-400">Branch</label>
                  <input
                    type="text"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </>
            )}

            <div className="space-y-1.5">
              <label className="text-xs text-slate-400">Startup command</label>
              <input
                type="text"
                value={startupCommand}
                onChange={(e) => setStartupCommand(e.target.value)}
                placeholder="python3 bot.py"
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-[11px] text-slate-500">
                Executed with shell=False. Shell chaining operators are blocked.
              </p>
            </div>

            <div className="flex items-center justify-between py-2 border-t border-slate-800">
              <label htmlFor="auto-restart" className="text-xs text-slate-300">
                Auto-restart on unexpected crash
              </label>
              <input
                id="auto-restart"
                type="checkbox"
                checked={autoRestart}
                onChange={(e) => setAutoRestart(e.target.checked)}
                className="accent-blue-600"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-400">Health check interval (seconds)</label>
              <input
                type="number"
                min={10}
                max={300}
                value={healthInterval}
                onChange={(e) => setHealthInterval(Number(e.target.value) || 30)}
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono tabular-nums text-slate-100 focus:outline-none focus:border-blue-500"
              />
            </div>

            <button
              type="submit"
              disabled={busyAction === 'config'}
              className="w-full py-2 px-4 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
            >
              {busyAction === 'config' ? 'Saving...' : 'Save configuration'}
            </button>
          </form>
        </div>
      )}

      {tab === 'secrets' && (
        <div className="space-y-5 max-w-3xl">
          {!encryptionPersistent && (
            <div className="bg-amber-950/25 border border-amber-900/50 rounded-md px-4 py-3 text-xs text-amber-200/90">
              SECRETS_ENCRYPTION_KEY is not configured in server environment secrets. Values saved now are encrypted in memory with a volatile AES-256-GCM key and will need re-entry after a server restart.
            </div>
          )}

          <form onSubmit={handleSaveSecret} className="bg-slate-900 border border-slate-800 rounded-lg p-5 space-y-4">
            <h2 className="text-sm font-semibold text-white">Add or rotate encrypted variable</h2>
            <p className="text-xs text-slate-400">
              Values are encrypted with AES-256-GCM on the server, never returned to the browser, and automatically redacted from logs.
            </p>
            <div className="grid sm:grid-cols-2 gap-3">
              <input
                type="text"
                required
                value={secretKey}
                onChange={(e) => setSecretKey(e.target.value.toUpperCase())}
                placeholder="TELEGRAM_BOT_TOKEN"
                className="bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <input
                type="password"
                required
                value={secretVal}
                onChange={(e) => setSecretVal(e.target.value)}
                placeholder="Secret value (hidden forever after save)"
                autoComplete="new-password"
                className="bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-blue-500"
              />
            </div>
            <div className="flex items-center justify-between">
              <label className="inline-flex items-center gap-2 text-xs text-slate-400">
                <input
                  type="checkbox"
                  checked={secretIsSensitive}
                  onChange={(e) => setSecretIsSensitive(e.target.checked)}
                  className="accent-blue-600"
                />
                Mark as sensitive secret
              </label>
              <button
                type="submit"
                disabled={busyAction === 'secret'}
                className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
              >
                {busyAction === 'secret' ? 'Encrypting...' : 'Encrypt & save'}
              </button>
            </div>
          </form>

          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Key</th>
                  <th className="py-3 px-4 font-medium">Value</th>
                  <th className="py-3 px-4 font-medium">SHA-256 fingerprint</th>
                  <th className="py-3 px-4 font-medium">Updated</th>
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {secrets.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 px-4 text-center text-slate-500">
                      No environment variables stored yet.
                    </td>
                  </tr>
                ) : (
                  secrets.map((item) => (
                    <tr key={item.keyName}>
                      <td className="py-3 px-4 font-mono text-white">{item.keyName}</td>
                      <td className={`py-3 px-4 font-mono ${item.readable === false ? 'text-amber-400' : 'text-slate-500'}`}>
                        {item.readable === false
                          ? 'Unreadable (key changed — re-enter value)'
                          : '•••••••• (encrypted)'}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-300">{item.fingerprint}</td>
                      <td className="py-3 px-4 font-mono text-slate-400">
                        {new Date(item.updatedAt).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => void handleDeleteSecret(item.keyName)}
                          className="text-xs text-red-400 hover:text-red-300"
                        >
                          Remove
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

      {tab === 'logs' && (
        <div className="space-y-6">
          <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Runtime &amp; build logs (secret-redacted)</h2>
              <button
                type="button"
                onClick={() => void loadAll()}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Refresh logs
              </button>
            </div>
            <div className="bg-slate-950 p-4 font-mono text-xs space-y-1.5 max-h-80 overflow-y-auto">
              {logs.length === 0 ? (
                <div className="text-slate-500">No logs recorded yet.</div>
              ) : (
                logs.map((entry, idx) => (
                  <div key={`${entry.ts}-${idx}`} className="flex gap-3 leading-relaxed">
                    <span className="text-slate-600 shrink-0 tabular-nums">
                      {new Date(entry.ts).toLocaleTimeString([], { hour12: false })}
                    </span>
                    <span
                      className={`shrink-0 w-14 ${
                        entry.stream === 'stderr'
                          ? 'text-red-400'
                          : entry.stream === 'build'
                            ? 'text-amber-400'
                            : entry.stream === 'system'
                              ? 'text-blue-400'
                              : 'text-emerald-400'
                      }`}
                    >
                      [{entry.stream}]
                    </span>
                    <span className="text-slate-200 break-all">{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="space-y-3">
            <h2 className="text-sm font-semibold text-white">Deployment history</h2>
            <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-3 px-4 font-medium">Job ID</th>
                    <th className="py-3 px-4 font-medium">Action</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium">Summary</th>
                    <th className="py-3 px-4 font-medium">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {deployments.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 px-4 text-center text-slate-500">
                        No deployments queued yet.
                      </td>
                    </tr>
                  ) : (
                    deployments.map((job) => (
                      <tr key={job.id}>
                        <td className="py-3 px-4 font-mono text-slate-300">{job.id}</td>
                        <td className="py-3 px-4 capitalize text-white">{job.action}</td>
                        <td className="py-3 px-4">
                          <StatusText status={job.status} />
                        </td>
                        <td className="py-3 px-4 text-slate-300 max-w-md truncate">{job.summary}</td>
                        <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                          {new Date(job.createdAt).toLocaleString()}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
