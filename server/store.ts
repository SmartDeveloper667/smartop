import fs from 'node:fs';
import path from 'node:path';
import { generateId, type EncryptedSecret } from './crypto.ts';

export type PlanId = 'free' | 'starter' | 'pro' | 'enterprise';
export type ProjectStatus =
  | 'draft'
  | 'queued'
  | 'building'
  | 'starting'
  | 'running'
  | 'stopped'
  | 'crashed'
  | 'failed'
  | 'awaiting_worker';

export type JobAction = 'deploy' | 'redeploy' | 'start' | 'stop' | 'restart';
export type JobStatus = 'queued' | 'claimed' | 'building' | 'starting' | 'running' | 'stopped' | 'failed' | 'cancelled';

export interface BillingPlanDef {
  id: PlanId;
  name: string;
  audience: string;
  priceInr: number;
  billingCycle: 'monthly';
  maxProjects: number;
  cpuLimitCores: number;
  memoryLimitMb: number;
  storageLimitMb: number;
  autoRestartIncluded: boolean;
  supportTier: string;
}

export const DEFAULT_PLANS: BillingPlanDef[] = [
  {
    id: 'free',
    name: 'Sandbox Free',
    audience: 'For testing a single Telegram bot',
    priceInr: 0,
    billingCycle: 'monthly',
    maxProjects: 1,
    cpuLimitCores: 0.25,
    memoryLimitMb: 256,
    storageLimitMb: 512,
    autoRestartIncluded: true,
    supportTier: 'Community documentation',
  },
  {
    id: 'starter',
    name: 'Starter',
    audience: 'For hobbyists and small communities',
    priceInr: 199,
    billingCycle: 'monthly',
    maxProjects: 3,
    cpuLimitCores: 0.5,
    memoryLimitMb: 512,
    storageLimitMb: 2048,
    autoRestartIncluded: true,
    supportTier: 'Email support (48h SLA)',
  },
  {
    id: 'pro',
    name: 'Pro',
    audience: 'For growing bots and production groups',
    priceInr: 599,
    billingCycle: 'monthly',
    maxProjects: 10,
    cpuLimitCores: 1.0,
    memoryLimitMb: 1024,
    storageLimitMb: 10240,
    autoRestartIncluded: true,
    supportTier: 'Priority support (12h SLA)',
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    audience: 'For high-throughput automation teams',
    priceInr: 1999,
    billingCycle: 'monthly',
    maxProjects: 40,
    cpuLimitCores: 2.0,
    memoryLimitMb: 4096,
    storageLimitMb: 51200,
    autoRestartIncluded: true,
    supportTier: 'Dedicated worker allocation',
  },
];

export interface MetricPoint {
  ts: string;
  cpuPercent: number;
  memoryMb: number;
  storageMb: number;
  uptimeSec: number;
  healthy: boolean;
}

export interface LogEntry {
  ts: string;
  stream: 'build' | 'stdout' | 'stderr' | 'system';
  message: string;
}

export interface ProjectRecord {
  id: string;
  ownerId: string;
  ownerEmail: string;
  name: string;
  description: string;
  sourceType: 'upload' | 'github';
  repoUrl: string;
  branch: string;
  startupCommand: string;
  hasRequirements: boolean;
  requirementsPackages: string[];
  uploadedFiles: string[];
  planId: PlanId;
  cpuLimitCores: number;
  memoryLimitMb: number;
  storageLimitMb: number;
  autoRestart: boolean;
  healthCheckIntervalSec: number;
  status: ProjectStatus;
  assignedWorkerId: string | null;
  pid: number | null;
  containerId: string | null;
  lastExitCode: number | null;
  restartCount: number;
  lastHealthCheckAt: string | null;
  lastHealthOk: boolean | null;
  latestMetrics: MetricPoint | null;
  metricsHistory: MetricPoint[];
  logs: LogEntry[];
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  region: string;
  tokenHash: string;
  executionMode: 'docker' | 'local-subprocess' | 'unconnected';
  dockerAvailable: boolean;
  hostname: string | null;
  pythonVersion: string | null;
  cpuCores: number | null;
  memoryTotalMb: number | null;
  memoryFreeMb: number | null;
  activeProjects: number;
  lastHeartbeatAt: string | null;
  createdAt: string;
  isLocalManaged: boolean;
  draining?: boolean;
}

export interface DeploymentJob {
  id: string;
  projectId: string;
  ownerId: string;
  action: JobAction;
  status: JobStatus;
  startupCommand: string;
  workerId: string | null;
  attempts?: number;
  summary: string;
  exitCode: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingOrderRecord {
  id: string;
  ownerId: string;
  ownerEmail: string;
  planId: Exclude<PlanId, 'free'>;
  amountInr: number;
  currency: 'INR';
  paymentGateway: 'razorpay';
  status: 'pending_admin_activation' | 'cancelled' | 'activated';
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServerAuditEntry {
  id: string;
  actorUid: string;
  actorRole: 'customer' | 'owner' | 'admin' | 'worker' | 'system';
  action: string;
  resourceType: 'project' | 'deployment' | 'secret' | 'worker' | 'billing' | 'user' | 'config';
  resourceId: string;
  summary: string;
  createdAt: string;
}

export interface PlatformOwnerBinding {
  boundUid: string | null;
  boundAt: string | null;
}

export interface CustomerAccountRecord {
  uid: string;
  email: string;
  planId: PlanId;
  status: 'active' | 'suspended';
  quotaProjects: number;
  quotaCpuCores: number;
  quotaMemoryMb: number;
  quotaStorageMb: number;
  createdAt: string;
  lastSeenAt: string;
  updatedAt: string;
}

export interface ControlPlaneState {
  version: number;
  platformOwner: PlatformOwnerBinding;
  users: Record<string, CustomerAccountRecord>;
  plans: BillingPlanDef[];
  projects: Record<string, ProjectRecord>;
  secrets: Record<string, Record<string, EncryptedSecret>>;
  workers: Record<string, WorkerRecord>;
  jobs: DeploymentJob[];
  auditLogs: ServerAuditEntry[];
  billing: {
    livePaymentsEnabled: boolean;
    adminApprovalRequired: boolean;
    currency: 'INR';
    orders: BillingOrderRecord[];
  };
}

const WORKER_HEARTBEAT_TIMEOUT_MS = 30_000;

function cloneDefaultPlans(): BillingPlanDef[] {
  return DEFAULT_PLANS.map((p) => ({ ...p }));
}

function emptyState(): ControlPlaneState {
  return {
    version: 1,
    platformOwner: {
      boundUid: null,
      boundAt: null,
    },
    users: {},
    plans: cloneDefaultPlans(),
    projects: {},
    secrets: {},
    workers: {},
    jobs: [],
    auditLogs: [],
    billing: {
      livePaymentsEnabled: false,
      adminApprovalRequired: true,
      currency: 'INR',
      orders: [],
    },
  };
}

export class ControlPlaneStore {
  public readonly dataDir: string;
  public readonly workspacesDir: string;
  private readonly statePath: string;
  private state: ControlPlaneState;

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir || process.env.DATA_DIR || './data');
    this.workspacesDir = path.join(this.dataDir, 'workspaces');
    this.statePath = path.join(this.dataDir, 'control-plane.json');
    fs.mkdirSync(this.workspacesDir, { recursive: true, mode: 0o700 });
    this.state = this.load();
  }

  private load(): ControlPlaneState {
    if (!fs.existsSync(this.statePath)) {
      const initial = emptyState();
      this.persist(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ControlPlaneState>;
      const validPlans = Array.isArray(parsed.plans) && parsed.plans.length > 0
        ? parsed.plans.filter((p): p is BillingPlanDef => Boolean(p && typeof p.id === 'string'))
        : cloneDefaultPlans();
      return {
        version: 1,
        platformOwner: {
          boundUid: typeof parsed.platformOwner?.boundUid === 'string' ? parsed.platformOwner.boundUid : null,
          boundAt: typeof parsed.platformOwner?.boundAt === 'string' ? parsed.platformOwner.boundAt : null,
        },
        users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
        plans: validPlans.length > 0 ? validPlans : cloneDefaultPlans(),
        projects: parsed.projects ?? {},
        secrets: parsed.secrets ?? {},
        workers: parsed.workers ?? {},
        jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
        auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
        billing: {
          livePaymentsEnabled: Boolean(parsed.billing?.livePaymentsEnabled),
          adminApprovalRequired: parsed.billing?.adminApprovalRequired !== false,
          currency: 'INR',
          orders: Array.isArray(parsed.billing?.orders) ? parsed.billing.orders : [],
        },
      };
    } catch {
      return emptyState();
    }
  }

  private persist(target: ControlPlaneState = this.state): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(target, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.statePath);
  }

  public getState(): ControlPlaneState {
    return this.state;
  }

  public save(): void {
    this.persist(this.state);
  }

  public isWorkerOnline(worker: WorkerRecord, nowMs = Date.now()): boolean {
    if (!worker.lastHeartbeatAt) return false;
    const lastMs = Date.parse(worker.lastHeartbeatAt);
    return Number.isFinite(lastMs) && nowMs - lastMs <= WORKER_HEARTBEAT_TIMEOUT_MS;
  }

  public getOnlineWorkers(): WorkerRecord[] {
    const now = Date.now();
    return Object.values(this.state.workers).filter((w) => this.isWorkerOnline(w, now));
  }

  public recoverStaleClaimedJobs(
    staleMs = 90_000,
    maxAttempts = 3,
    nowMs = Date.now(),
  ): { requeuedJobIds: string[]; failedJobIds: string[] } {
    const requeuedJobIds: string[] = [];
    const failedJobIds: string[] = [];
    const nowIso = new Date(nowMs).toISOString();
    const hasOnlineWorker = Object.values(this.state.workers).some((w) => this.isWorkerOnline(w, nowMs));
    let dirty = false;

    const STALE_RECOVERABLE_STATUSES = new Set(['claimed', 'building', 'starting']);

    for (let i = 0; i < this.state.jobs.length; i += 1) {
      const job = this.state.jobs[i];
      if (!STALE_RECOVERABLE_STATUSES.has(job.status)) continue;
      const updatedMs = Date.parse(job.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs <= staleMs) continue;

      const claimingWorker = job.workerId ? this.state.workers[job.workerId] : undefined;
      if (claimingWorker && this.isWorkerOnline(claimingWorker, nowMs)) continue;

      const prevWorkerId = job.workerId ?? 'unknown';
      const attempts = Math.max(1, job.attempts ?? 1);
      const project = this.state.projects[job.projectId];
      job.attempts = attempts;
      job.workerId = null;
      job.updatedAt = nowIso;

      // Newer jobs are unshifted to index 0, so indices < i are newer than job
      const supersededByNewerStop = job.action !== 'stop' && this.state.jobs.slice(0, i).some(
        (newer) =>
          newer.projectId === job.projectId &&
          newer.action === 'stop' &&
          (newer.status === 'queued' || newer.status === 'claimed' || newer.status === 'building' || newer.status === 'starting'),
      );

      if (!project) {
        job.status = 'failed';
        job.summary = `Stale job from offline worker ${prevWorkerId} failed because project no longer exists.`;
        failedJobIds.push(job.id);
      } else if (supersededByNewerStop) {
        job.status = 'cancelled';
        job.summary = `Cancelled stale ${job.action} job from offline worker ${prevWorkerId} (superseded by newer stop request).`;
        this.appendProjectLog(project.id, {
          stream: 'system',
          message: `[recovery] Cancelled stale ${job.action} job ${job.id} superseded by newer stop job.`,
        });
      } else if (attempts < maxAttempts) {
        job.status = 'queued';
        job.summary = `Recovered stale job from offline worker ${prevWorkerId} (re-queued after attempt ${attempts}/${maxAttempts}).`;
        project.status = hasOnlineWorker ? 'queued' : 'awaiting_worker';
        project.pid = null;
        project.containerId = null;
        project.lastHealthOk = false;
        project.updatedAt = nowIso;
        this.appendProjectLog(project.id, {
          stream: 'system',
          message: `[recovery] Job ${job.id} reclaimed from offline worker ${prevWorkerId} (attempt ${attempts}/${maxAttempts}); re-queued.`,
        });
        requeuedJobIds.push(job.id);
      } else {
        job.status = 'failed';
        job.summary = `Job failed after ${attempts} attempts: worker ${prevWorkerId} went offline without completing deployment.`;
        project.status = 'failed';
        project.pid = null;
        project.containerId = null;
        project.lastHealthOk = false;
        project.updatedAt = nowIso;
        this.appendProjectLog(project.id, {
          stream: 'system',
          message: `[recovery] Job ${job.id} exhausted ${maxAttempts} attempts after worker ${prevWorkerId} went offline; marked failed.`,
        });
        failedJobIds.push(job.id);
      }

      this.state.auditLogs.unshift({
        id: generateId('aud'),
        actorUid: 'system',
        actorRole: 'system',
        action: 'deployment.stale_job_recovered',
        resourceType: 'deployment',
        resourceId: job.id,
        summary: job.status === 'queued'
          ? `Re-queued stale job ${job.id} from offline worker ${prevWorkerId} (attempt ${attempts}/${maxAttempts})`
          : job.status === 'cancelled'
            ? `Cancelled stale job ${job.id} superseded by newer stop request`
            : `Marked stale job ${job.id} failed from offline worker ${prevWorkerId} (attempt ${attempts}/${maxAttempts})`,
        createdAt: nowIso,
      });
      if (this.state.auditLogs.length > 1000) {
        this.state.auditLogs.length = 1000;
      }
      dirty = true;
    }

    if (dirty) {
      this.save();
    }
    return { requeuedJobIds, failedJobIds };
  }

  public getProjectWorkspaceDir(projectId: string): string {
    const target = path.resolve(this.workspacesDir, projectId);
    if (!target.startsWith(this.workspacesDir + path.sep)) {
      throw new Error('Invalid project workspace path.');
    }
    return target;
  }

  public addAuditLog(entry: Omit<ServerAuditEntry, 'createdAt'>): void {
    this.state.auditLogs.unshift({
      ...entry,
      createdAt: new Date().toISOString(),
    });
    if (this.state.auditLogs.length > 1000) {
      this.state.auditLogs.length = 1000;
    }
    this.save();
  }

  public appendProjectLog(projectId: string, entry: Omit<LogEntry, 'ts'>): void {
    const project = this.state.projects[projectId];
    if (!project) return;
    project.logs.push({
      ts: new Date().toISOString(),
      stream: entry.stream,
      message: entry.message.slice(0, 1000),
    });
    if (project.logs.length > 500) {
      project.logs.splice(0, project.logs.length - 500);
    }
  }

  public getPlans(): BillingPlanDef[] {
    if (!Array.isArray(this.state.plans) || this.state.plans.length === 0) {
      this.state.plans = cloneDefaultPlans();
    }
    return this.state.plans;
  }

  public getPlanById(planId: PlanId): BillingPlanDef {
    const plans = this.getPlans();
    return plans.find((p) => p.id === planId) ?? plans[0] ?? DEFAULT_PLANS[0];
  }

  public upsertAccount(uid: string, email: string): CustomerAccountRecord {
    const now = new Date().toISOString();
    const existing = this.state.users[uid];
    if (existing) {
      let dirty = false;
      if (email && existing.email !== email) {
        existing.email = email;
        dirty = true;
      }
      // Avoid writing disk on every request; refresh lastSeenAt if >60s old
      if (Date.now() - Date.parse(existing.lastSeenAt || '0') > 60_000) {
        existing.lastSeenAt = now;
        dirty = true;
      }
      if (dirty) this.save();
      return existing;
    }
    const freePlan = this.getPlanById('free');
    const created: CustomerAccountRecord = {
      uid,
      email,
      planId: 'free',
      status: 'active',
      quotaProjects: freePlan.maxProjects,
      quotaCpuCores: freePlan.cpuLimitCores,
      quotaMemoryMb: freePlan.memoryLimitMb,
      quotaStorageMb: freePlan.storageLimitMb,
      createdAt: now,
      lastSeenAt: now,
      updatedAt: now,
    };
    this.state.users[uid] = created;
    this.save();
    return created;
  }
}
