import { useState, useEffect, useCallback } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  LayoutGrid,
  CreditCard,
  Shield,
  BookOpen,
  Plus,
  LogOut,
  Menu,
  X,
  RefreshCw,
} from 'lucide-react';
import { auth, signOutUser } from './lib/firebase';
import { apiRequest } from './lib/api';
import { ensureUserProfile, syncProjectToFirestore } from './lib/firestoreSync';
import type { HealthResponse, ProjectSummary } from './types';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthView } from './components/AuthView';
import { ProjectWorkspace } from './components/ProjectWorkspace';
import { BillingView } from './components/BillingView';
import { AdminPanel } from './components/AdminPanel';
import { DocsView } from './components/DocsView';
import { StatusText } from './components/StatusText';

type RouteView = 'projects' | 'billing' | 'docs' | 'admin';

function MainShell() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [serverRole, setServerRole] = useState<'owner' | 'customer'>('customer');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [view, setView] = useState<RouteView>('projects');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [onlineWorkers, setOnlineWorkers] = useState(0);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Create project modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newSourceType, setNewSourceType] = useState<'upload' | 'github'>('upload');
  const [newRepoUrl, setNewRepoUrl] = useState('');
  const [newStartupCmd, setNewStartupCmd] = useState('python3 bot.py');
  const [creating, setCreating] = useState(false);

  const loadHealth = useCallback(async () => {
    try {
      const res = await apiRequest<HealthResponse>('/api/health', { skipAuth: true });
      setHealth(res);
      setOnlineWorkers(res.infrastructure.onlineWorkerCount);
    } catch {
      // Keep UI functional even if health check transiently fails
    }
  }, []);

  const loadProjects = useCallback(async () => {
    if (!auth.currentUser) return;
    setLoadingProjects(true);
    try {
      const res = await apiRequest<{ projects: ProjectSummary[]; onlineWorkers: number }>('/api/projects');
      setProjects(res.projects);
      setOnlineWorkers(res.onlineWorkers);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load bot projects.');
    } finally {
      setLoadingProjects(false);
    }
  }, []);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        await ensureUserProfile(currentUser);
        try {
          const me = await apiRequest<{ role: 'owner' | 'customer' }>('/api/auth/me');
          setServerRole(me.role);
          if (me.role !== 'owner') {
            setView((prev) => (prev === 'admin' ? 'projects' : prev));
          }
        } catch {
          setServerRole('customer');
          setView((prev) => (prev === 'admin' ? 'projects' : prev));
        }
        await Promise.all([loadProjects(), loadHealth()]);
      } else {
        setServerRole('customer');
        setView('projects');
        setProjects([]);
        setSelectedProjectId(null);
      }
    });
    return unsub;
  }, [loadProjects, loadHealth]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await apiRequest<{ project: ProjectSummary }>('/api/projects', {
        method: 'POST',
        body: {
          name: newName,
          description: newDesc,
          sourceType: newSourceType,
          repoUrl: newSourceType === 'github' ? newRepoUrl : '',
          startupCommand: newStartupCmd,
        },
      });
      const syncRes = await syncProjectToFirestore(res.project, true);
      if (!syncRes.ok) {
        setError(`Project created on control plane, but Firestore sync failed: ${syncRes.error}`);
      }
      setShowCreate(false);
      setNewName('');
      setNewDesc('');
      setNewRepoUrl('');
      setNewStartupCmd('python3 bot.py');
      await loadProjects();
      setSelectedProjectId(res.project.id);
      setView('projects');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setCreating(false);
    }
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-400 flex items-center justify-center text-sm">
        Initializing control plane...
      </div>
    );
  }

  if (!user) {
    return <AuthView health={health} />;
  }

  const admin = serverRole === 'owner';
  const runningCount = projects.filter((p) => p.status === 'running').length;

  const navItems: { id: RouteView; label: string; icon: typeof LayoutGrid }[] = [
    { id: 'projects', label: 'Bot Projects', icon: LayoutGrid },
    { id: 'billing', label: 'Plans & INR', icon: CreditCard },
    { id: 'docs', label: 'Worker Setup', icon: BookOpen },
    ...(admin ? [{ id: 'admin' as RouteView, label: 'Owner Panel', icon: Shield }] : []),
  ];

  const handleSelectView = (target: RouteView) => {
    if (target === 'admin' && !admin) return;
    setView(target);
    setSelectedProjectId(null);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex">
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-30 w-60 bg-slate-900 border-r border-slate-800 flex flex-col justify-between transition-transform lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="p-4 space-y-6">
          <div className="flex items-center justify-between px-2">
            <span className="text-sm font-semibold tracking-tight text-white whitespace-nowrap">
              SMART VPS HOSTING
            </span>
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              className="lg:hidden text-slate-400 hover:text-white"
              aria-label="Close navigation"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectView(item.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm rounded-md transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-slate-800 text-white font-medium'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="px-2 space-y-0.5">
            <p className="text-xs font-medium text-white truncate">
              {user.displayName || 'Customer'}
            </p>
            <p className="text-[11px] text-slate-400 truncate">{user.email}</p>
            <p className="text-[11px] text-slate-500">
              {admin ? 'Platform Owner' : 'Customer account'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void signOutUser()}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs text-slate-400 hover:text-white hover:bg-slate-800 rounded-md transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 border-b border-slate-800 px-4 lg:px-8 flex items-center justify-between gap-4 bg-slate-950/90 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden text-slate-400 hover:text-white"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <span className="text-xs text-slate-400 truncate">
              {view === 'projects'
                ? selectedProjectId
                  ? 'Bot Projects / Workspace'
                  : 'Bot Projects'
                : view === 'billing'
                  ? 'Plans & INR Billing'
                  : view === 'docs'
                    ? 'Worker Setup Documentation'
                    : 'Platform Owner Panel'}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap">
              Workers online: {onlineWorkers}
            </span>
            {view === 'projects' && !selectedProjectId && (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                New bot project
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 max-w-6xl w-full mx-auto">
          {view === 'projects' && selectedProjectId ? (
            <ProjectWorkspace
              projectId={selectedProjectId}
              onlineWorkers={onlineWorkers}
              onBack={() => {
                setSelectedProjectId(null);
                void loadProjects();
              }}
              onDeleted={() => {
                setSelectedProjectId(null);
                void loadProjects();
              }}
            />
          ) : view === 'projects' ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-semibold text-white tracking-tight">Bot Projects</h1>
                  <p className="text-sm text-slate-400 mt-1">
                    Manage Python Telegram bots, encrypted secrets, deployment queues, and live process metrics.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void Promise.all([loadProjects(), loadHealth()])}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 bg-slate-900 border border-slate-800 hover:bg-slate-800 rounded-md"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
              </div>

              {error && (
                <div className="p-3 bg-red-950/40 border border-red-900/60 rounded-md text-xs text-red-300">
                  {error}
                </div>
              )}

              <div className="grid sm:grid-cols-3 gap-4">
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
                  <p className="text-xs text-slate-400">Your projects</p>
                  <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                    {projects.length}
                  </p>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
                  <p className="text-xs text-slate-400">Verified running</p>
                  <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                    {runningCount}
                  </p>
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-4">
                  <p className="text-xs text-slate-400">Connected workers</p>
                  <p className="text-2xl font-semibold font-mono tabular-nums text-white mt-1">
                    {onlineWorkers}
                  </p>
                </div>
              </div>

              {loadingProjects ? (
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-8 text-sm text-slate-400">
                  Loading projects...
                </div>
              ) : projects.length === 0 ? (
                <div className="bg-slate-900 border border-slate-800 rounded-lg p-10 text-center space-y-4">
                  <h2 className="text-base font-semibold text-white">No bot projects created yet</h2>
                  <p className="text-sm text-slate-400 max-w-md mx-auto">
                    Create your first Python Telegram bot project to upload code, configure encrypted tokens, and queue deployments onto a worker node.
                  </p>
                  <button
                    type="button"
                    onClick={() => setShowCreate(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md"
                  >
                    <Plus className="w-4 h-4" />
                    Create first bot project
                  </button>
                </div>
              ) : (
                <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-3 px-4 font-medium">Project</th>
                        <th className="py-3 px-4 font-medium">Status</th>
                        <th className="py-3 px-4 font-medium">Startup command</th>
                        <th className="py-3 px-4 font-medium text-right">CPU / RAM</th>
                        <th className="py-3 px-4 font-medium text-right">Secrets</th>
                        <th className="py-3 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {projects.map((p) => (
                        <tr key={p.id} className="hover:bg-slate-800/30">
                          <td className="py-3 px-4">
                            <div className="font-medium text-white">{p.name}</div>
                            <div className="text-[11px] text-slate-500">
                              {p.sourceType} · {p.uploadedFiles.length} file(s)
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <StatusText status={p.status} />
                          </td>
                          <td className="py-3 px-4 font-mono text-slate-300">{p.startupCommand}</td>
                          <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-300">
                            {p.latestMetrics
                              ? `${p.latestMetrics.cpuPercent.toFixed(1)}% / ${p.latestMetrics.memoryMb.toFixed(1)} MB`
                              : '—'}
                          </td>
                          <td className="py-3 px-4 font-mono tabular-nums text-right text-slate-300">
                            {p.envKeyCount}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedProjectId(p.id)}
                              className="text-xs font-medium text-blue-400 hover:text-blue-300"
                            >
                              Manage
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : view === 'billing' ? (
            <BillingView />
          ) : view === 'docs' ? (
            <DocsView />
          ) : (
            admin && (
              <AdminPanel
                onWorkersChanged={() => {
                  void loadHealth();
                  void loadProjects();
                }}
              />
            )
          )}
        </main>
      </div>

      {/* Create Project Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-lg max-w-lg w-full p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Create Python bot project</h2>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="text-slate-400 hover:text-white"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateProject} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs text-slate-300">Project name</label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={64}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="My Support Bot"
                  className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs text-slate-300">Description (optional)</label>
                <input
                  type="text"
                  maxLength={280}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Group moderation and webhook alerts"
                  className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setNewSourceType('upload')}
                  className={`py-2 text-xs font-medium rounded-md border ${
                    newSourceType === 'upload'
                      ? 'bg-slate-800 border-blue-500/60 text-white'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  Upload Python files
                </button>
                <button
                  type="button"
                  onClick={() => setNewSourceType('github')}
                  className={`py-2 text-xs font-medium rounded-md border ${
                    newSourceType === 'github'
                      ? 'bg-slate-800 border-blue-500/60 text-white'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  GitHub HTTPS URL
                </button>
              </div>
              {newSourceType === 'github' && (
                <div className="space-y-1.5">
                  <label className="text-xs text-slate-300">GitHub repository URL</label>
                  <input
                    type="url"
                    required
                    value={newRepoUrl}
                    onChange={(e) => setNewRepoUrl(e.target.value)}
                    placeholder="https://github.com/owner/bot-repo"
                    className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <label className="text-xs text-slate-300">Startup command</label>
                <input
                  type="text"
                  required
                  value={newStartupCmd}
                  onChange={(e) => setNewStartupCmd(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="px-4 py-2 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md"
                >
                  {creating ? 'Creating...' : 'Create project'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MainShell />
    </ErrorBoundary>
  );
}
