import express, { type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ControlPlaneStore,
  type DeploymentJob,
  type JobAction,
  type PlanId,
  type ProjectRecord,
  type WorkerRecord,
} from './store.ts';
import {
  decryptSecretValue,
  encryptSecretValue,
  generateId,
  generateWorkerToken,
  hashWorkerToken,
  isEncryptionKeyPersistent,
  redactSecrets,
} from './crypto.ts';
import {
  isAllowedProjectFile,
  isValidId,
  listWorkspaceFiles,
  measureDirectoryBytes,
  parseRequirementsTxt,
  parseStartupCommand,
  resolveConfinedPath,
  safeExtractZip,
  validateEnvKey,
  validateGitHubUrl,
} from './security.ts';
import { createAuthMiddleware, createRequireWorker, isOwnerConfigured } from './auth.ts';
import {
  detectHostCapabilities,
  getLocalWorkerStatus,
  startLocalPythonWorker,
  stopLocalPythonWorker,
} from './hostInfo.ts';
import { getVisiHostStatus, probeVisiHostReadOnly } from './visihost.ts';

const CreateProjectSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).refine((id) => id !== '_data', 'Reserved project ID.').optional(),
  name: z.string().trim().min(2).max(64),
  description: z.string().trim().max(280).optional().default(''),
  sourceType: z.enum(['upload', 'github']).default('upload'),
  repoUrl: z.string().trim().max(256).optional().default(''),
  branch: z.string().trim().min(1).max(64).optional().default('main'),
  startupCommand: z.string().trim().min(1).max(160).optional().default('python3 bot.py'),
  planId: z.enum(['free', 'starter', 'pro', 'enterprise']).optional().default('free'),
  autoRestart: z.boolean().optional().default(true),
  healthCheckIntervalSec: z.number().int().min(10).max(300).optional().default(30),
});

const UpdateProjectSchema = z.object({
  name: z.string().trim().min(2).max(64).optional(),
  description: z.string().trim().max(280).optional(),
  sourceType: z.enum(['upload', 'github']).optional(),
  repoUrl: z.string().trim().max(256).optional(),
  branch: z.string().trim().min(1).max(64).optional(),
  startupCommand: z.string().trim().min(1).max(160).optional(),
  autoRestart: z.boolean().optional(),
  healthCheckIntervalSec: z.number().int().min(10).max(300).optional(),
});

const SaveSecretSchema = z.object({
  keyName: z.string().trim().min(1).max(64),
  value: z.string().min(1).max(4096),
  isSecret: z.boolean().optional().default(true),
});

const SaveFileSchema = z.object({
  filename: z.string().trim().min(1).max(128),
  content: z.string().max(200_000),
});

const DeployActionSchema = z.object({
  action: z.enum(['deploy', 'redeploy', 'start', 'stop', 'restart']),
});

const CreateOrderSchema = z.object({
  planId: z.enum(['starter', 'pro', 'enterprise']),
  notes: z.string().trim().max(280).optional().default(''),
});

const CreateWorkerSchema = z.object({
  name: z.string().trim().min(2).max(64),
  region: z.string().trim().min(2).max(48).default('in-mumbai-1'),
});

const AdminOrderUpdateSchema = z.object({
  status: z.enum(['activated', 'cancelled']),
  notes: z.string().trim().max(280).optional().default(''),
});

const AdminBillingConfigSchema = z.object({
  livePaymentsEnabled: z.boolean(),
  adminApprovalRequired: z.boolean(),
});

const AdminUserUpdateSchema = z.object({
  planId: z.enum(['free', 'starter', 'pro', 'enterprise']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  quotaProjects: z.number().int().min(1).max(500).optional(),
  quotaCpuCores: z.number().min(0.1).max(64).optional(),
  quotaMemoryMb: z.number().int().min(64).max(131072).optional(),
  quotaStorageMb: z.number().int().min(50).max(1048576).optional(),
});

const AdminProjectUpdateSchema = z.object({
  cpuLimitCores: z.number().min(0.1).max(16).optional(),
  memoryLimitMb: z.number().int().min(64).max(32768).optional(),
  storageLimitMb: z.number().int().min(50).max(102400).optional(),
  autoRestart: z.boolean().optional(),
});

const AdminPlanUpdateSchema = z.object({
  name: z.string().trim().min(2).max(40).optional(),
  audience: z.string().trim().min(2).max(120).optional(),
  priceInr: z.number().int().min(0).max(1_000_000).optional(),
  maxProjects: z.number().int().min(1).max(500).optional(),
  cpuLimitCores: z.number().min(0.1).max(64).optional(),
  memoryLimitMb: z.number().int().min(64).max(131072).optional(),
  storageLimitMb: z.number().int().min(50).max(1048576).optional(),
  supportTier: z.string().trim().min(2).max(80).optional(),
});

const WorkerHeartbeatSchema = z.object({
  executionMode: z.enum(['docker', 'local-subprocess']),
  dockerAvailable: z.boolean(),
  hostname: z.string().max(128).optional().default('unknown'),
  pythonVersion: z.string().max(64).optional().default('Python 3'),
  cpuCores: z.number().min(1).max(1024).optional().default(1),
  memoryTotalMb: z.number().min(128).max(10_000_000).optional().default(512),
  memoryFreeMb: z.number().min(0).max(10_000_000).optional().default(256),
  activeProjects: z.number().int().min(0).max(10000).optional().default(0),
});

const WorkerJobStatusSchema = z.object({
  status: z.enum(['building', 'starting', 'running', 'stopped', 'failed', 'crashed']),
  summary: z.string().trim().min(1).max(400),
  exitCode: z.number().int().nullable().optional().default(null),
  pid: z.number().int().nullable().optional().default(null),
  containerId: z.string().max(128).nullable().optional().default(null),
  restartCount: z.number().int().min(0).optional(),
  healthOk: z.boolean().nullable().optional(),
});

const WorkerLogsSchema = z.object({
  projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  lines: z.array(
    z.object({
      stream: z.enum(['build', 'stdout', 'stderr', 'system']),
      message: z.string().max(1000),
    }),
  ).max(200),
});

const WorkerMetricsSchema = z.object({
  cpuPercent: z.number().min(0).max(1600),
  memoryMb: z.number().min(0).max(131072),
  storageMb: z.number().min(0).max(1048576),
  uptimeSec: z.number().min(0),
  healthy: z.boolean(),
});

const WorkerReconcileSchema = z.object({
  activeProjectIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)).max(500),
});



function getDecryptedSecretValues(store: ControlPlaneStore, projectId: string): string[] {
  const bucket = store.getState().secrets[projectId] ?? {};
  const values: string[] = [];
  for (const entry of Object.values(bucket)) {
    try {
      values.push(decryptSecretValue(entry));
    } catch {
      // Ignore secrets encrypted with a previous volatile key
    }
  }
  return values;
}

function sanitizeProjectForClient(project: ProjectRecord, store: ControlPlaneStore) {
  const secretBucket = store.getState().secrets[project.id] ?? {};
  const envKeys = Object.entries(secretBucket).map(([keyName, meta]) => {
    let readable = true;
    try {
      decryptSecretValue(meta);
    } catch {
      readable = false;
    }
    return {
      keyName,
      fingerprint: meta.fingerprint,
      isSecret: meta.isSecret,
      updatedAt: meta.updatedAt,
      readable,
    };
  });
  return {
    id: project.id,
    ownerId: project.ownerId,
    name: project.name,
    description: project.description,
    sourceType: project.sourceType,
    repoUrl: project.repoUrl,
    branch: project.branch,
    startupCommand: project.startupCommand,
    hasRequirements: project.hasRequirements,
    requirementsPackages: project.requirementsPackages,
    uploadedFiles: project.uploadedFiles,
    planId: project.planId,
    cpuLimitCores: project.cpuLimitCores,
    memoryLimitMb: project.memoryLimitMb,
    storageLimitMb: project.storageLimitMb,
    autoRestart: project.autoRestart,
    healthCheckIntervalSec: project.healthCheckIntervalSec,
    status: project.status,
    assignedWorkerId: project.assignedWorkerId,
    pid: project.pid,
    containerId: project.containerId,
    lastExitCode: project.lastExitCode,
    restartCount: project.restartCount,
    lastHealthCheckAt: project.lastHealthCheckAt,
    lastHealthOk: project.lastHealthOk,
    latestMetrics: project.latestMetrics,
    metricsHistory: project.metricsHistory.slice(-60),
    envKeyCount: envKeys.length,
    envKeys,
    lastDeployedAt: project.lastDeployedAt,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

function sanitizeWorkerForAdmin(worker: WorkerRecord, store: ControlPlaneStore) {
  const online = store.isWorkerOnline(worker);
  const heartbeatAgeSec = worker.lastHeartbeatAt
    ? Math.max(0, Math.round((Date.now() - Date.parse(worker.lastHeartbeatAt)) / 1000))
    : null;
  return {
    id: worker.id,
    name: worker.name,
    region: worker.region,
    online,
    draining: Boolean(worker.draining),
    heartbeatAgeSec,
    executionMode: worker.executionMode,
    dockerAvailable: worker.dockerAvailable,
    hostname: worker.hostname,
    pythonVersion: worker.pythonVersion,
    cpuCores: worker.cpuCores,
    memoryTotalMb: worker.memoryTotalMb,
    memoryFreeMb: worker.memoryFreeMb,
    activeProjects: worker.activeProjects,
    lastHeartbeatAt: worker.lastHeartbeatAt,
    createdAt: worker.createdAt,
    isLocalManaged: worker.isLocalManaged,
  };
}

export interface CreateAppOptions {
  store?: ControlPlaneStore;
  disableRateLimit?: boolean;
  portForLocalWorker?: number;
}

export function createApp(options: CreateAppOptions = {}) {
  const store = options.store ?? new ControlPlaneStore();
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    max: options.disableRateLimit ? 10_000 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many API requests. Please wait a minute and retry.' },
  });

  const deployLimiter = rateLimit({
    windowMs: 60_000,
    max: options.disableRateLimit ? 10_000 : 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Deployment rate limit reached. Please try again shortly.' },
  });

  const maxUploadMb = Math.min(25, Math.max(1, Number(process.env.MAX_UPLOAD_MB || 10)));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxUploadMb * 1024 * 1024,
      files: 12,
    },
  });

  const { requireAuth, requireOwner } = createAuthMiddleware(store);
  const requireWorker = createRequireWorker(store);

  app.use('/api', apiLimiter);

  // Public health & infrastructure capabilities (strictly truthful, zero secrets)
  app.get('/api/health', (_req: Request, res: Response) => {
    const caps = detectHostCapabilities();
    const onlineWorkers = store.getOnlineWorkers();
    const state = store.getState();
    const queuedJobs = state.jobs.filter((j) => j.status === 'queued').length;
    const razorpayConfigured = Boolean(
      process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim(),
    );
    res.json({
      ok: true,
      service: 'SMART VPS HOSTING Control Plane',
      timestamp: new Date().toISOString(),
      infrastructure: {
        pythonAvailable: caps.pythonAvailable,
        pythonVersion: caps.pythonVersion,
        dockerAvailable: caps.dockerAvailable,
        dockerVersion: caps.dockerVersion,
        encryptionKeyPersistent: isEncryptionKeyPersistent(),
        razorpayConfigured,
        livePaymentsEnabled: state.billing.livePaymentsEnabled && razorpayConfigured,
        onlineWorkerCount: onlineWorkers.length,
        hasDockerWorkerOnline: onlineWorkers.some((w) => w.dockerAvailable),
        queuedJobCount: queuedJobs,
        localWorkerProcess: getLocalWorkerStatus(),
        ownerConfigured: isOwnerConfigured(),
        ownerBound: Boolean(state.platformOwner.boundUid),
      },
    });
  });

  // Authenticated caller role verification (server-derived; never exposes owner email or credentials)
  app.get('/api/auth/me', requireAuth, (req: Request, res: Response) => {
    res.json({
      uid: req.user!.uid,
      role: req.user!.isOwner ? 'owner' : 'customer',
      emailVerified: req.user!.emailVerified,
      ownerConfigured: isOwnerConfigured(),
    });
  });

  // Public INR pricing tiers
  app.get('/api/plans', (_req: Request, res: Response) => {
    res.json({ currency: 'INR', plans: store.getPlans() });
  });

  // Customer project CRUD
  app.get('/api/projects', requireAuth, (req: Request, res: Response) => {
    const all = Object.values(store.getState().projects);
    const listAll = req.query.all === 'true' && req.user!.isAdmin;
    const filtered = listAll ? all : all.filter((p) => p.ownerId === req.user!.uid);
    res.json({
      projects: filtered
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((p) => sanitizeProjectForClient(p, store)),
      onlineWorkers: store.getOnlineWorkers().length,
    });
  });

  app.post('/api/projects', requireAuth, (req: Request, res: Response) => {
    const parsed = CreateProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid project payload.', details: parsed.error.flatten() });
      return;
    }
    const input = parsed.data;
    const cmdCheck = parseStartupCommand(input.startupCommand);
    if (!cmdCheck.ok) {
      res.status(400).json({ error: cmdCheck.reason });
      return;
    }

    let normalizedRepo = '';
    if (input.sourceType === 'github' && input.repoUrl) {
      const gh = validateGitHubUrl(input.repoUrl);
      if (!gh.ok) {
        res.status(400).json({ error: gh.reason });
        return;
      }
      normalizedRepo = gh.normalized;
    }

    const account = store.upsertAccount(req.user!.uid, req.user!.email);
    if (!req.user!.isOwner && account.status === 'suspended') {
      res.status(403).json({ error: 'Your account is suspended by the Platform Owner.' });
      return;
    }

    const effectivePlanId: PlanId = req.user!.isOwner ? input.planId : account.planId;
    const plan = store.getPlanById(effectivePlanId);
    const maxProjects = req.user!.isOwner ? Math.max(plan.maxProjects, 100) : Math.max(account.quotaProjects, 1);
    const userProjects = Object.values(store.getState().projects).filter((p) => p.ownerId === req.user!.uid);
    if (!req.user!.isOwner && userProjects.length >= maxProjects) {
      res.status(403).json({
        error: `Plan quota reached (${userProjects.length}/${maxProjects} bot projects on ${plan.name}). Request an INR plan upgrade.`,
      });
      return;
    }

    const id = input.id && isValidId(input.id) ? input.id : generateId('bot');
    const existing = store.getState().projects[id];
    if (existing && existing.ownerId !== req.user!.uid && !req.user!.isOwner) {
      res.status(403).json({ error: 'Project ID is already owned by another account.' });
      return;
    }

    const now = new Date().toISOString();
    const project: ProjectRecord = existing ?? {
      id,
      ownerId: req.user!.uid,
      ownerEmail: req.user!.email,
      name: input.name,
      description: input.description,
      sourceType: input.sourceType,
      repoUrl: normalizedRepo,
      branch: input.branch,
      startupCommand: input.startupCommand,
      hasRequirements: false,
      requirementsPackages: [],
      uploadedFiles: [],
      planId: effectivePlanId,
      cpuLimitCores: req.user!.isOwner ? plan.cpuLimitCores : account.quotaCpuCores,
      memoryLimitMb: req.user!.isOwner ? plan.memoryLimitMb : account.quotaMemoryMb,
      storageLimitMb: req.user!.isOwner ? plan.storageLimitMb : account.quotaStorageMb,
      autoRestart: input.autoRestart,
      healthCheckIntervalSec: input.healthCheckIntervalSec,
      status: 'draft',
      assignedWorkerId: null,
      pid: null,
      containerId: null,
      lastExitCode: null,
      restartCount: 0,
      lastHealthCheckAt: null,
      lastHealthOk: null,
      latestMetrics: null,
      metricsHistory: [],
      logs: [],
      lastDeployedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    store.getState().projects[id] = project;
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'project.create',
      resourceType: 'project',
      resourceId: id,
      summary: `Created bot project "${project.name}" (${project.sourceType})`,
    });

    res.status(existing ? 200 : 201).json({ project: sanitizeProjectForClient(project, store) });
  });

  app.get('/api/projects/:id', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!isValidId(projectId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied: you do not own this project.' });
      return;
    }
    res.json({ project: sanitizeProjectForClient(project, store) });
  });

  app.patch('/api/projects/:id', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!isValidId(projectId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const parsed = UpdateProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update payload.', details: parsed.error.flatten() });
      return;
    }
    const data = parsed.data;
    if (data.startupCommand !== undefined) {
      const cmdCheck = parseStartupCommand(data.startupCommand);
      if (!cmdCheck.ok) {
        res.status(400).json({ error: cmdCheck.reason });
        return;
      }
      project.startupCommand = data.startupCommand;
    }
    if (data.repoUrl !== undefined) {
      if (data.repoUrl === '') {
        project.repoUrl = '';
      } else {
        const gh = validateGitHubUrl(data.repoUrl);
        if (!gh.ok) {
          res.status(400).json({ error: gh.reason });
          return;
        }
        project.repoUrl = gh.normalized;
      }
    }
    if (data.name !== undefined) project.name = data.name;
    if (data.description !== undefined) project.description = data.description;
    if (data.sourceType !== undefined) project.sourceType = data.sourceType;
    if (data.branch !== undefined) project.branch = data.branch;
    if (data.autoRestart !== undefined) project.autoRestart = data.autoRestart;
    if (data.healthCheckIntervalSec !== undefined) project.healthCheckIntervalSec = data.healthCheckIntervalSec;
    project.updatedAt = new Date().toISOString();
    store.save();

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'project.update',
      resourceType: 'project',
      resourceId: projectId,
      summary: `Updated configuration for "${project.name}"`,
    });

    res.json({ project: sanitizeProjectForClient(project, store) });
  });

  app.delete('/api/projects/:id', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!isValidId(projectId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    // Queue stop job if running so any active worker terminates the process
    if (project.status === 'running' || project.status === 'starting') {
      store.getState().jobs.push({
        id: generateId('job'),
        projectId,
        ownerId: project.ownerId,
        action: 'stop',
        status: 'queued',
        startupCommand: project.startupCommand,
        workerId: project.assignedWorkerId,
        summary: 'Stop process queued during project deletion',
        exitCode: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    try {
      const wsDir = store.getProjectWorkspaceDir(projectId);
      if (fs.existsSync(wsDir)) fs.rmSync(wsDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }

    delete store.getState().secrets[projectId];
    delete store.getState().projects[projectId];

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'project.delete',
      resourceType: 'project',
      resourceId: projectId,
      summary: `Deleted project "${project.name}" and wiped encrypted secrets`,
    });

    res.json({ deleted: true, projectId });
  });

  // File upload (.zip or individual .py / requirements.txt)
  app.post('/api/projects/:id/upload', requireAuth, deployLimiter, upload.array('files', 12), (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!isValidId(projectId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Please attach a .zip archive or Python project files.' });
      return;
    }

    try {
      const wsDir = store.getProjectWorkspaceDir(projectId);
      fs.mkdirSync(wsDir, { recursive: true, mode: 0o700 });
      const incomingBytes = files.reduce((sum, f) => sum + f.buffer.length, 0);
      const currentBytes = measureDirectoryBytes(wsDir);
      const maxProjectBytes = project.storageLimitMb * 1024 * 1024;
      if (currentBytes + incomingBytes > maxProjectBytes) {
        res.status(413).json({
          error: `Upload exceeds project storage quota (${project.storageLimitMb} MB).`,
        });
        return;
      }
      let suggestedEntrypoint: string | null = null;

      for (const file of files) {
        const lower = file.originalname.toLowerCase();
        if (lower.endsWith('.zip')) {
          const result = safeExtractZip(file.buffer, wsDir);
          suggestedEntrypoint = suggestedEntrypoint ?? result.suggestedEntrypoint;
          if (result.hasRequirements) {
            project.hasRequirements = true;
            project.requirementsPackages = result.requirementsPackages;
          }
        } else {
          const safeName = path.basename(file.originalname.replace(/\\/g, '/'));
          if (!isAllowedProjectFile(safeName)) {
            res.status(400).json({ error: `Unsupported or disallowed file type: ${safeName}` });
            return;
          }
          const target = resolveConfinedPath(wsDir, safeName);
          fs.writeFileSync(target, file.buffer, { mode: 0o640 });
          if (safeName === 'requirements.txt') {
            project.hasRequirements = true;
            project.requirementsPackages = parseRequirementsTxt(file.buffer.toString('utf8'));
          }
          if (!suggestedEntrypoint && safeName.endsWith('.py')) {
            suggestedEntrypoint = safeName;
          }
        }
      }

      project.uploadedFiles = listWorkspaceFiles(wsDir);
      project.sourceType = 'upload';
      const reqPath = path.join(wsDir, 'requirements.txt');
      if (fs.existsSync(reqPath)) {
        project.hasRequirements = true;
        project.requirementsPackages = parseRequirementsTxt(fs.readFileSync(reqPath, 'utf8'));
      }
      if (suggestedEntrypoint && project.startupCommand === 'python3 bot.py' && !project.uploadedFiles.includes('bot.py')) {
        project.startupCommand = `python3 ${suggestedEntrypoint}`;
      }
      project.updatedAt = new Date().toISOString();
      store.save();

      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.user!.uid,
        actorRole: req.user!.isOwner ? 'owner' : 'customer',
        action: 'project.upload',
        resourceType: 'project',
        resourceId: projectId,
        summary: `Uploaded ${files.length} file(s); detected ${project.uploadedFiles.length} total workspace files`,
      });

      res.json({
        project: sanitizeProjectForClient(project, store),
        detectedFiles: project.uploadedFiles,
        hasRequirements: project.hasRequirements,
        requirementsPackages: project.requirementsPackages,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to process uploaded files.' });
    }
  });

  // Inline source editor save
  app.post('/api/projects/:id/files', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!isValidId(projectId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const parsed = SaveFileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid file payload.' });
      return;
    }
    const { filename, content } = parsed.data;
    if (!isAllowedProjectFile(filename)) {
      res.status(400).json({ error: 'File name or extension is not permitted.' });
      return;
    }

    try {
      const wsDir = store.getProjectWorkspaceDir(projectId);
      fs.mkdirSync(wsDir, { recursive: true, mode: 0o700 });
      const currentBytes = measureDirectoryBytes(wsDir);
      const target = resolveConfinedPath(wsDir, filename);
      const prevSize = fs.existsSync(target) ? fs.statSync(target).size : 0;
      const nextBytes = currentBytes - prevSize + Buffer.byteLength(content, 'utf8');
      if (nextBytes > project.storageLimitMb * 1024 * 1024) {
        res.status(413).json({
          error: `Saving this file would exceed project storage quota (${project.storageLimitMb} MB).`,
        });
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o640 });
      project.uploadedFiles = listWorkspaceFiles(wsDir);
      if (path.basename(filename) === 'requirements.txt') {
        project.hasRequirements = true;
        project.requirementsPackages = parseRequirementsTxt(content);
      }
      project.sourceType = 'upload';
      project.updatedAt = new Date().toISOString();
      store.save();
      res.json({
        saved: filename,
        project: sanitizeProjectForClient(project, store),
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Unable to save file.' });
    }
  });

  // Encrypted environment secrets (never return plaintext values)
  app.get('/api/projects/:id/secrets', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const bucket = store.getState().secrets[projectId] ?? {};
    res.json({
      encryptionKeyPersistent: isEncryptionKeyPersistent(),
      keys: Object.entries(bucket)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([keyName, meta]) => {
          let readable = true;
          try {
            decryptSecretValue(meta);
          } catch {
            readable = false;
          }
          return {
            keyName,
            fingerprint: meta.fingerprint,
            isSecret: meta.isSecret,
            updatedAt: meta.updatedAt,
            readable,
          };
        }),
    });
  });

  app.put('/api/projects/:id/secrets', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const parsed = SaveSecretSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid secret payload.' });
      return;
    }
    const keyName = parsed.data.keyName.toUpperCase();
    const keyCheck = validateEnvKey(keyName);
    if (!keyCheck.ok) {
      res.status(400).json({ error: keyCheck.reason });
      return;
    }

    const encrypted = encryptSecretValue(parsed.data.value);
    const now = new Date().toISOString();
    if (!store.getState().secrets[projectId]) {
      store.getState().secrets[projectId] = {};
    }
    store.getState().secrets[projectId][keyName] = {
      ...encrypted,
      isSecret: parsed.data.isSecret,
      updatedAt: now,
      ownerId: project.ownerId,
    };
    project.updatedAt = now;

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'secret.upsert',
      resourceType: 'secret',
      resourceId: `${projectId}:${keyName}`,
      summary: `Saved encrypted environment variable ${keyName} (fingerprint ${encrypted.fingerprint})`,
    });

    // Return metadata only — NEVER the secret value
    res.json({
      saved: true,
      key: {
        keyName,
        fingerprint: encrypted.fingerprint,
        isSecret: parsed.data.isSecret,
        updatedAt: now,
      },
      encryptionKeyPersistent: isEncryptionKeyPersistent(),
    });
  });

  app.delete('/api/projects/:id/secrets/:keyName', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const keyName = String(req.params.keyName).toUpperCase();
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const bucket = store.getState().secrets[projectId];
    if (!bucket || !bucket[keyName]) {
      res.status(404).json({ error: 'Environment variable not found.' });
      return;
    }
    delete bucket[keyName];
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'secret.delete',
      resourceType: 'secret',
      resourceId: `${projectId}:${keyName}`,
      summary: `Deleted environment variable ${keyName}`,
    });
    res.json({ deleted: true, keyName });
  });

  // Deployment lifecycle routes
  app.post('/api/projects/:id/deploy', requireAuth, deployLimiter, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const parsed = DeployActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid deployment action.' });
      return;
    }
    const action: JobAction = parsed.data.action;
    if (action !== 'stop') {
      const account = store.getState().users[req.user!.uid];
      if (!req.user!.isOwner && account?.status === 'suspended') {
        res.status(403).json({ error: 'Your account is suspended by the Platform Owner.' });
        return;
      }
      const cmdCheck = parseStartupCommand(project.startupCommand);
      if (!cmdCheck.ok) {
        res.status(400).json({ error: cmdCheck.reason });
        return;
      }
      if (project.sourceType === 'upload' && project.uploadedFiles.length === 0) {
        res.status(400).json({ error: 'Upload Python bot source files or save a script before deploying.' });
        return;
      }
      if (project.sourceType === 'github' && !project.repoUrl) {
        res.status(400).json({ error: 'Configure a valid https://github.com repository URL before deploying.' });
        return;
      }
    }

    const onlineWorkers = store.getOnlineWorkers();
    const now = new Date().toISOString();
    const job: DeploymentJob = {
      id: generateId('job'),
      projectId,
      ownerId: project.ownerId,
      action,
      status: 'queued',
      startupCommand: project.startupCommand,
      workerId: null,
      summary:
        onlineWorkers.length > 0
          ? `Queued ${action} job for connected worker execution`
          : `Queued ${action} job — awaiting an online worker daemon (no fake deployment reported)`,
      exitCode: null,
      createdAt: now,
      updatedAt: now,
    };

    store.getState().jobs.unshift(job);
    if (store.getState().jobs.length > 500) {
      store.getState().jobs.length = 500;
    }

    project.status = onlineWorkers.length > 0 ? 'queued' : 'awaiting_worker';
    project.updatedAt = now;
    store.appendProjectLog(projectId, {
      stream: 'system',
      message:
        onlineWorkers.length > 0
          ? `Deployment job ${job.id} (${action}) queued. Waiting for worker claim.`
          : `Deployment job ${job.id} (${action}) queued. No worker is currently online; start worker/worker.py to execute.`,
    });

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: `deployment.${action}`,
      resourceType: 'deployment',
      resourceId: job.id,
      summary: `Queued ${action} for "${project.name}" (workers online: ${onlineWorkers.length})`,
    });

    res.status(202).json({
      job,
      project: sanitizeProjectForClient(project, store),
      onlineWorkers: onlineWorkers.length,
    });
  });

  app.get('/api/projects/:id/deployments', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const jobs = store.getState().jobs.filter((j) => j.projectId === projectId).slice(0, 50);
    res.json({ deployments: jobs });
  });

  app.get('/api/projects/:id/logs', requireAuth, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.ownerId !== req.user!.uid && !req.user!.isAdmin) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const secrets = getDecryptedSecretValues(store, projectId);
    res.json({
      projectId,
      status: project.status,
      logs: project.logs.slice(-250).map((line) => ({
        ...line,
        message: redactSecrets(line.message, secrets),
      })),
    });
  });

  // Billing architecture (INR — zero fake payments or balances)
  app.get('/api/billing/status', requireAuth, (req: Request, res: Response) => {
    const state = store.getState();
    const razorpayConfigured = Boolean(
      process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim(),
    );
    const orders = state.billing.orders.filter((o) => o.ownerId === req.user!.uid);
    res.json({
      currency: 'INR',
      razorpayConfigured,
      livePaymentsEnabled: state.billing.livePaymentsEnabled && razorpayConfigured,
      adminApprovalRequired: state.billing.adminApprovalRequired,
      plans: store.getPlans(),
      orders,
    });
  });

  app.post('/api/billing/orders', requireAuth, (req: Request, res: Response) => {
    const parsed = CreateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid billing order request.' });
      return;
    }
    const plan = store.getPlanById(parsed.data.planId);
    const now = new Date().toISOString();
    const order = {
      id: generateId('ord'),
      ownerId: req.user!.uid,
      ownerEmail: req.user!.email,
      planId: parsed.data.planId,
      amountInr: plan.priceInr,
      currency: 'INR' as const,
      paymentGateway: 'razorpay' as const,
      status: 'pending_admin_activation' as const,
      notes: parsed.data.notes,
      createdAt: now,
      updatedAt: now,
    };
    store.getState().billing.orders.unshift(order);
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'billing.order_create',
      resourceType: 'billing',
      resourceId: order.id,
      summary: `Created INR ${plan.priceInr}/mo upgrade request for ${plan.name} (pending admin activation)`,
    });
    res.status(201).json({ order });
  });

  app.get('/api/billing/orders/:orderId', requireAuth, (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const order = store.getState().billing.orders.find((o) => o.id === orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.ownerId !== req.user!.uid && !req.user!.isOwner) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    res.json({ order });
  });

  app.post('/api/billing/orders/:orderId/cancel', requireAuth, (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const order = store.getState().billing.orders.find((o) => o.id === orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.ownerId !== req.user!.uid && !req.user!.isOwner) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    if (order.status !== 'pending_admin_activation') {
      res.status(409).json({ error: 'Only pending orders can be cancelled.' });
      return;
    }
    order.status = 'cancelled';
    order.updatedAt = new Date().toISOString();
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: req.user!.isOwner ? 'owner' : 'customer',
      action: 'billing.order_cancelled',
      resourceType: 'billing',
      resourceId: order.id,
      summary: `Cancelled pending INR ${order.amountInr} upgrade order (${order.planId})`,
    });
    res.json({ order });
  });

  // Single Platform Owner privileged routes
  app.get('/api/admin/overview', requireOwner, (_req: Request, res: Response) => {
    store.recoverStaleClaimedJobs();
    const state = store.getState();
    const projects = Object.values(state.projects);
    const workers = Object.values(state.workers);
    const onlineWorkers = store.getOnlineWorkers();
    const customerSet = new Set([
      ...Object.keys(state.users),
      ...projects.map((p) => p.ownerId),
    ]);
    res.json({
      totalProjects: projects.length,
      runningProjects: projects.filter((p) => p.status === 'running').length,
      awaitingWorkerProjects: projects.filter((p) => p.status === 'awaiting_worker').length,
      totalCustomers: customerSet.size,
      totalWorkers: workers.length,
      onlineWorkers: onlineWorkers.length,
      queuedJobs: state.jobs.filter((j) => j.status === 'queued').length,
      pendingOrders: state.billing.orders.filter((o) => o.status === 'pending_admin_activation').length,
      hostCapabilities: detectHostCapabilities(true),
      localWorkerProcess: getLocalWorkerStatus(),
      encryptionKeyPersistent: isEncryptionKeyPersistent(),
      razorpayConfigured: Boolean(
        process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim(),
      ),
      livePaymentsEnabled: state.billing.livePaymentsEnabled,
      ownerConfigured: isOwnerConfigured(),
      ownerBound: Boolean(state.platformOwner.boundUid),
    });
  });

  app.get('/api/admin/users', requireOwner, (_req: Request, res: Response) => {
    const state = store.getState();
    const projects = Object.values(state.projects);
    const orders = state.billing.orders;
    const ownerUid = state.platformOwner.boundUid;

    const uids = new Set<string>([
      ...Object.keys(state.users),
      ...projects.map((p) => p.ownerId),
      ...orders.map((o) => o.ownerId),
    ]);

    const users = Array.from(uids).map((uid) => {
      const existing = state.users[uid];
      const userProjects = projects.filter((p) => p.ownerId === uid);
      const userPendingOrders = orders.filter((o) => o.ownerId === uid && o.status === 'pending_admin_activation');
      const freePlan = store.getPlanById('free');
      const fallbackEmail = userProjects[0]?.ownerEmail || orders.find((o) => o.ownerId === uid)?.ownerEmail || '';
      return {
        uid,
        email: existing?.email || fallbackEmail,
        isPlatformOwner: Boolean(ownerUid && ownerUid === uid),
        planId: existing?.planId ?? 'free',
        status: existing?.status ?? 'active',
        quotaProjects: existing?.quotaProjects ?? freePlan.maxProjects,
        quotaCpuCores: existing?.quotaCpuCores ?? freePlan.cpuLimitCores,
        quotaMemoryMb: existing?.quotaMemoryMb ?? freePlan.memoryLimitMb,
        quotaStorageMb: existing?.quotaStorageMb ?? freePlan.storageLimitMb,
        projectCount: userProjects.length,
        runningCount: userProjects.filter((p) => p.status === 'running').length,
        pendingOrders: userPendingOrders.length,
        createdAt: existing?.createdAt ?? userProjects[0]?.createdAt ?? new Date().toISOString(),
        lastSeenAt: existing?.lastSeenAt ?? userProjects[0]?.updatedAt ?? new Date().toISOString(),
        updatedAt: existing?.updatedAt ?? new Date().toISOString(),
      };
    });

    res.json({ users: users.sort((a, b) => Number(b.isPlatformOwner) - Number(a.isPlatformOwner) || b.lastSeenAt.localeCompare(a.lastSeenAt)) });
  });

  app.patch('/api/admin/users/:uid', requireOwner, (req: Request, res: Response) => {
    const uid = String(req.params.uid);
    if (!isValidId(uid)) {
      res.status(400).json({ error: 'Invalid user UID.' });
      return;
    }
    const parsed = AdminUserUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid user update payload.' });
      return;
    }
    const ownerUid = store.getState().platformOwner.boundUid;
    if (parsed.data.status === 'suspended' && (uid === ownerUid || uid === req.user!.uid)) {
      res.status(400).json({ error: 'The Platform Owner account cannot be suspended.' });
      return;
    }
    const state = store.getState();
    const projectEmail = Object.values(state.projects).find((p) => p.ownerId === uid)?.ownerEmail ?? '';
    const account = store.upsertAccount(uid, state.users[uid]?.email || projectEmail);
    const changes: string[] = [];

    if (parsed.data.planId && parsed.data.planId !== account.planId) {
      const targetPlan = store.getPlanById(parsed.data.planId);
      account.planId = parsed.data.planId;
      account.quotaProjects = parsed.data.quotaProjects ?? targetPlan.maxProjects;
      account.quotaCpuCores = parsed.data.quotaCpuCores ?? targetPlan.cpuLimitCores;
      account.quotaMemoryMb = parsed.data.quotaMemoryMb ?? targetPlan.memoryLimitMb;
      account.quotaStorageMb = parsed.data.quotaStorageMb ?? targetPlan.storageLimitMb;
      changes.push(`plan=${targetPlan.id}`);
    } else {
      if (parsed.data.quotaProjects !== undefined) {
        account.quotaProjects = parsed.data.quotaProjects;
        changes.push(`maxProjects=${parsed.data.quotaProjects}`);
      }
      if (parsed.data.quotaCpuCores !== undefined) {
        account.quotaCpuCores = parsed.data.quotaCpuCores;
        changes.push(`cpu=${parsed.data.quotaCpuCores}`);
      }
      if (parsed.data.quotaMemoryMb !== undefined) {
        account.quotaMemoryMb = parsed.data.quotaMemoryMb;
        changes.push(`ram=${parsed.data.quotaMemoryMb}MB`);
      }
      if (parsed.data.quotaStorageMb !== undefined) {
        account.quotaStorageMb = parsed.data.quotaStorageMb;
        changes.push(`disk=${parsed.data.quotaStorageMb}MB`);
      }
    }

    if (parsed.data.status && parsed.data.status !== account.status) {
      account.status = parsed.data.status;
      changes.push(`status=${parsed.data.status}`);
    }

    account.updatedAt = new Date().toISOString();
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'user.update',
      resourceType: 'user',
      resourceId: uid,
      summary: `Updated customer ${uid}${changes.length ? ` (${changes.join(', ')})` : ''}`,
    });
    res.json({ user: account });
  });

  app.get('/api/admin/projects', requireOwner, (_req: Request, res: Response) => {
    const state = store.getState();
    const projects = Object.values(state.projects)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((p) => ({
        id: p.id,
        ownerId: p.ownerId,
        ownerEmail: p.ownerEmail || state.users[p.ownerId]?.email || '',
        name: p.name,
        sourceType: p.sourceType,
        startupCommand: p.startupCommand,
        planId: p.planId,
        status: p.status,
        assignedWorkerId: p.assignedWorkerId,
        cpuLimitCores: p.cpuLimitCores,
        memoryLimitMb: p.memoryLimitMb,
        storageLimitMb: p.storageLimitMb,
        autoRestart: p.autoRestart,
        restartCount: p.restartCount,
        envKeyCount: Object.keys(state.secrets[p.id] ?? {}).length,
        latestMetrics: p.latestMetrics,
        lastDeployedAt: p.lastDeployedAt,
        updatedAt: p.updatedAt,
      }));
    res.json({ projects });
  });

  app.patch('/api/admin/projects/:id', requireOwner, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const parsed = AdminProjectUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid project quota update payload.' });
      return;
    }
    if (parsed.data.cpuLimitCores !== undefined) project.cpuLimitCores = parsed.data.cpuLimitCores;
    if (parsed.data.memoryLimitMb !== undefined) project.memoryLimitMb = parsed.data.memoryLimitMb;
    if (parsed.data.storageLimitMb !== undefined) project.storageLimitMb = parsed.data.storageLimitMb;
    if (parsed.data.autoRestart !== undefined) project.autoRestart = parsed.data.autoRestart;
    project.updatedAt = new Date().toISOString();

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'project.owner_update',
      resourceType: 'project',
      resourceId: projectId,
      summary: `Owner updated limits for "${project.name}" (${project.cpuLimitCores}c / ${project.memoryLimitMb}MB / ${project.storageLimitMb}MB, autoRestart=${project.autoRestart})`,
    });
    res.json({ project: sanitizeProjectForClient(project, store) });
  });

  app.post('/api/admin/projects/:id/stop', requireOwner, (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const onlineWorkers = store.getOnlineWorkers();
    const now = new Date().toISOString();
    const job: DeploymentJob = {
      id: generateId('job'),
      projectId,
      ownerId: project.ownerId,
      action: 'stop',
      status: 'queued',
      startupCommand: project.startupCommand,
      workerId: null,
      summary:
        onlineWorkers.length > 0
          ? 'Owner queued emergency stop job for worker execution'
          : 'Owner queued emergency stop job — awaiting online worker',
      exitCode: null,
      createdAt: now,
      updatedAt: now,
    };
    store.getState().jobs.unshift(job);
    project.status = onlineWorkers.length > 0 ? 'queued' : 'awaiting_worker';
    project.updatedAt = now;
    store.appendProjectLog(projectId, {
      stream: 'system',
      message: `Platform Owner queued stop job ${job.id}.`,
    });
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'project.owner_stop',
      resourceType: 'project',
      resourceId: projectId,
      summary: `Owner queued emergency stop for "${project.name}" (job ${job.id})`,
    });
    res.status(202).json({ job, project: sanitizeProjectForClient(project, store) });
  });

  app.get('/api/admin/plans', requireOwner, (_req: Request, res: Response) => {
    const state = store.getState();
    const projects = Object.values(state.projects);
    const users = Object.values(state.users);
    const plans = store.getPlans().map((plan) => ({
      ...plan,
      customerCount: users.filter((u) => u.planId === plan.id).length,
      projectCount: projects.filter((p) => p.planId === plan.id).length,
    }));
    res.json({ currency: 'INR', plans });
  });

  app.patch('/api/admin/plans/:planId', requireOwner, (req: Request, res: Response) => {
    const planId = String(req.params.planId);
    const plans = store.getPlans();
    const plan = plans.find((p) => p.id === planId);
    if (!plan) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }
    const parsed = AdminPlanUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid plan configuration payload.' });
      return;
    }
    if (plan.id === 'free' && parsed.data.priceInr !== undefined && parsed.data.priceInr !== 0) {
      res.status(400).json({ error: 'Sandbox Free plan price must remain INR 0.' });
      return;
    }
    if (parsed.data.name !== undefined) plan.name = parsed.data.name;
    if (parsed.data.audience !== undefined) plan.audience = parsed.data.audience;
    if (parsed.data.priceInr !== undefined) plan.priceInr = parsed.data.priceInr;
    if (parsed.data.maxProjects !== undefined) plan.maxProjects = parsed.data.maxProjects;
    if (parsed.data.cpuLimitCores !== undefined) plan.cpuLimitCores = parsed.data.cpuLimitCores;
    if (parsed.data.memoryLimitMb !== undefined) plan.memoryLimitMb = parsed.data.memoryLimitMb;
    if (parsed.data.storageLimitMb !== undefined) plan.storageLimitMb = parsed.data.storageLimitMb;
    if (parsed.data.supportTier !== undefined) plan.supportTier = parsed.data.supportTier;

    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'plan.update',
      resourceType: 'config',
      resourceId: plan.id,
      summary: `Updated plan "${plan.name}" (INR ${plan.priceInr}/mo, ${plan.maxProjects} bots, ${plan.cpuLimitCores}c, ${plan.memoryLimitMb}MB RAM, ${plan.storageLimitMb}MB disk)`,
    });
    res.json({ plan });
  });

  app.get('/api/admin/workers', requireOwner, (_req: Request, res: Response) => {
    const workers = Object.values(store.getState().workers).map((w) => sanitizeWorkerForAdmin(w, store));
    res.json({ workers, localWorkerProcess: getLocalWorkerStatus() });
  });

  app.post('/api/admin/workers', requireOwner, (req: Request, res: Response) => {
    const parsed = CreateWorkerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid worker payload.' });
      return;
    }
    const workerId = generateId('wkr');
    const plaintextToken = generateWorkerToken();
    const now = new Date().toISOString();
    const worker: WorkerRecord = {
      id: workerId,
      name: parsed.data.name,
      region: parsed.data.region,
      tokenHash: hashWorkerToken(plaintextToken),
      executionMode: 'unconnected',
      dockerAvailable: false,
      hostname: null,
      pythonVersion: null,
      cpuCores: null,
      memoryTotalMb: null,
      memoryFreeMb: null,
      activeProjects: 0,
      lastHeartbeatAt: null,
      createdAt: now,
      isLocalManaged: false,
    };
    store.getState().workers[workerId] = worker;
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'worker.register',
      resourceType: 'worker',
      resourceId: workerId,
      summary: `Registered external worker "${worker.name}" (${worker.region})`,
    });

    // Token is returned ONCE and never stored in plaintext or displayed again
    res.status(201).json({
      worker: sanitizeWorkerForAdmin(worker, store),
      oneTimeToken: plaintextToken,
    });
  });

  app.patch('/api/admin/workers/:workerId', requireOwner, (req: Request, res: Response) => {
    const workerId = String(req.params.workerId);
    const worker = store.getState().workers[workerId];
    if (!worker) {
      res.status(404).json({ error: 'Worker not found.' });
      return;
    }
    const parsed = z.object({ draining: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid worker update payload.' });
      return;
    }
    worker.draining = parsed.data.draining;
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: worker.draining ? 'worker.drain' : 'worker.resume',
      resourceType: 'worker',
      resourceId: workerId,
      summary: `${worker.draining ? 'Drained' : 'Resumed'} worker "${worker.name}"`,
    });
    res.json({ worker: sanitizeWorkerForAdmin(worker, store) });
  });

  app.post('/api/admin/workers/:workerId/rotate-token', requireOwner, (req: Request, res: Response) => {
    const workerId = String(req.params.workerId);
    const worker = store.getState().workers[workerId];
    if (!worker) {
      res.status(404).json({ error: 'Worker not found.' });
      return;
    }
    if (worker.isLocalManaged) {
      res.status(400).json({ error: 'Stop and restart the local managed worker to rotate its token automatically.' });
      return;
    }
    const newPlaintextToken = generateWorkerToken();
    worker.tokenHash = hashWorkerToken(newPlaintextToken);
    worker.lastHeartbeatAt = null;
    worker.executionMode = 'unconnected';
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'worker.rotate_token',
      resourceType: 'worker',
      resourceId: workerId,
      summary: `Rotated authentication token for worker "${worker.name}" (old token invalidated immediately)`,
    });
    res.json({
      worker: sanitizeWorkerForAdmin(worker, store),
      oneTimeToken: newPlaintextToken,
    });
  });

  app.delete('/api/admin/workers/:workerId', requireOwner, (req: Request, res: Response) => {
    const workerId = String(req.params.workerId);
    const worker = store.getState().workers[workerId];
    if (!worker) {
      res.status(404).json({ error: 'Worker not found.' });
      return;
    }
    if (worker.isLocalManaged) {
      stopLocalPythonWorker();
    }
    delete store.getState().workers[workerId];
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'worker.revoke',
      resourceType: 'worker',
      resourceId: workerId,
      summary: `Revoked worker "${worker.name}"`,
    });
    res.json({ deleted: true, workerId });
  });

  app.post('/api/admin/workers/local-spawn', requireOwner, (req: Request, res: Response) => {
    try {
      const port = options.portForLocalWorker ?? Number(process.env.PORT || 3000);
      const started = startLocalPythonWorker(store, `http://127.0.0.1:${port}`);
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.user!.uid,
        actorRole: 'owner',
        action: 'worker.local_spawn',
        resourceType: 'worker',
        resourceId: started.workerId,
        summary: `Started real local Python worker process (PID ${started.pid}, mode ${started.executionMode})`,
      });
      res.status(201).json(started);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to start local Python worker.' });
    }
  });

  app.post('/api/admin/workers/local-stop', requireOwner, (req: Request, res: Response) => {
    const stopped = stopLocalPythonWorker();
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'worker.local_stop',
      resourceType: 'worker',
      resourceId: 'local',
      summary: stopped ? 'Sent SIGTERM to local Python worker process' : 'No local worker process was running',
    });
    res.json({ stopped });
  });

  app.get('/api/admin/jobs', requireOwner, (_req: Request, res: Response) => {
    store.recoverStaleClaimedJobs();
    res.json({ jobs: store.getState().jobs.slice(0, 100) });
  });

  app.get('/api/admin/audit-logs', requireOwner, (req: Request, res: Response) => {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const resourceType = String(req.query.resourceType ?? '').trim().toLowerCase();
    const actorRole = String(req.query.actorRole ?? '').trim().toLowerCase();
    const rawLimit = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 200;

    const allLogs = store.getState().auditLogs;
    const filtered = allLogs.filter((entry) => {
      if (resourceType && resourceType !== 'all' && entry.resourceType.toLowerCase() !== resourceType) {
        return false;
      }
      if (actorRole && actorRole !== 'all' && entry.actorRole.toLowerCase() !== actorRole) {
        return false;
      }
      if (q) {
        const haystack = `${entry.action} ${entry.actorRole} ${entry.actorUid} ${entry.resourceType} ${entry.resourceId} ${entry.summary}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    res.json({
      logs: filtered.slice(0, limit),
      totalCount: allLogs.length,
      filteredCount: filtered.length,
    });
  });

  app.get('/api/admin/billing/orders', requireOwner, (_req: Request, res: Response) => {
    res.json({ orders: store.getState().billing.orders });
  });

  app.patch('/api/admin/billing/orders/:orderId', requireOwner, (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const order = store.getState().billing.orders.find((o) => o.id === orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const parsed = AdminOrderUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid order update.' });
      return;
    }
    order.status = parsed.data.status;
    if (parsed.data.notes) order.notes = parsed.data.notes;
    order.updatedAt = new Date().toISOString();
    if (order.status === 'activated') {
      const upgradedPlan = store.getPlanById(order.planId);
      const account = store.upsertAccount(order.ownerId, order.ownerEmail);
      account.planId = order.planId;
      account.quotaProjects = upgradedPlan.maxProjects;
      account.quotaCpuCores = upgradedPlan.cpuLimitCores;
      account.quotaMemoryMb = upgradedPlan.memoryLimitMb;
      account.quotaStorageMb = upgradedPlan.storageLimitMb;
      account.updatedAt = order.updatedAt;
    }
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: `billing.order_${order.status}`,
      resourceType: 'billing',
      resourceId: order.id,
      summary: `Owner set INR ${order.amountInr} order (${order.planId}) to ${order.status}${order.status === 'activated' ? ' (quotas updated)' : ''}`,
    });
    res.json({ order });
  });

  app.patch('/api/admin/billing/config', requireOwner, (req: Request, res: Response) => {
    const parsed = AdminBillingConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid billing config payload.' });
      return;
    }
    const razorpayConfigured = Boolean(
      process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim(),
    );
    if (parsed.data.livePaymentsEnabled && !razorpayConfigured) {
      res.status(400).json({
        error: 'Cannot enable live payments until RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are configured on the server.',
      });
      return;
    }
    store.getState().billing.livePaymentsEnabled = parsed.data.livePaymentsEnabled;
    store.getState().billing.adminApprovalRequired = parsed.data.adminApprovalRequired;
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'config.billing_update',
      resourceType: 'config',
      resourceId: 'billing',
      summary: `Updated billing mode: live=${parsed.data.livePaymentsEnabled}, adminApproval=${parsed.data.adminApprovalRequired}`,
    });
    res.json({ billing: store.getState().billing });
  });

  // Owner-only VisiHost Billing API (strictly read-only; no order/renewal write endpoints)
  app.get('/api/admin/visihost/status', requireOwner, (_req: Request, res: Response) => {
    res.json(getVisiHostStatus());
  });

  app.post('/api/admin/visihost/check', requireOwner, async (req: Request, res: Response) => {
    const rawPath = typeof req.body?.path === 'string' ? req.body.path.trim() : '/';
    const result = await probeVisiHostReadOnly(rawPath || '/');
    store.addAuditLog({
      id: generateId('aud'),
      actorUid: req.user!.uid,
      actorRole: 'owner',
      action: 'visihost.readonly_check',
      resourceType: 'config',
      resourceId: 'visihost',
      summary: `Read-only VisiHost check: status=${result.status}${result.httpStatus ? ` (HTTP ${result.httpStatus})` : ''}`,
    });
    res.status(result.ok ? 200 : result.status === 'not_configured' || result.status === 'rejected' ? 400 : 502).json(result);
  });

  // Authenticated Worker Protocol API
  app.post('/api/workers/heartbeat', requireWorker, (req: Request, res: Response) => {
    const parsed = WorkerHeartbeatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid heartbeat payload.' });
      return;
    }
    const worker = req.worker!;
    worker.executionMode = parsed.data.executionMode;
    worker.dockerAvailable = parsed.data.dockerAvailable;
    worker.hostname = parsed.data.hostname;
    worker.pythonVersion = parsed.data.pythonVersion;
    worker.cpuCores = parsed.data.cpuCores;
    worker.memoryTotalMb = parsed.data.memoryTotalMb;
    worker.memoryFreeMb = parsed.data.memoryFreeMb;
    worker.activeProjects = parsed.data.activeProjects;
    worker.lastHeartbeatAt = new Date().toISOString();
    store.recoverStaleClaimedJobs();
    store.save();
    res.json({ ok: true, workerId: worker.id, serverTime: worker.lastHeartbeatAt });
  });

  app.post('/api/workers/reconcile', requireWorker, (req: Request, res: Response) => {
    const parsed = WorkerReconcileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid reconcile payload.' });
      return;
    }
    const worker = req.worker!;
    const activeSet = new Set(parsed.data.activeProjectIds);
    const state = store.getState();
    const now = new Date().toISOString();

    const missingProjects: string[] = [];
    const requeuedJobIds: string[] = [];
    const stopProjectIds: string[] = [];
    let dirty = false;

    for (const project of Object.values(state.projects)) {
      if (
        project.assignedWorkerId === worker.id &&
        (project.status === 'running' || project.status === 'starting' || project.status === 'building') &&
        !activeSet.has(project.id)
      ) {
        project.status = 'crashed';
        project.pid = null;
        project.containerId = null;
        project.lastHealthOk = false;
        project.updatedAt = now;
        store.appendProjectLog(project.id, {
          stream: 'system',
          message: `[worker ${worker.id}] Process missing during worker restart reconciliation.`,
        });
        missingProjects.push(project.id);
        dirty = true;

        const hasActiveJob = state.jobs.some(
          (j) =>
            j.projectId === project.id &&
            (j.status === 'queued' || j.status === 'claimed' || j.status === 'building' || j.status === 'starting'),
        );
        if (project.autoRestart && !hasActiveJob) {
          const recoveryJob: DeploymentJob = {
            id: generateId('job'),
            projectId: project.id,
            ownerId: project.ownerId,
            action: 'start',
            status: 'queued',
            startupCommand: project.startupCommand,
            workerId: null,
            attempts: 0,
            summary: 'Queued automatic recovery after worker restart reconciliation',
            exitCode: null,
            createdAt: now,
            updatedAt: now,
          };
          state.jobs.unshift(recoveryJob);
          project.status = 'queued';
          requeuedJobIds.push(recoveryJob.id);
          store.appendProjectLog(project.id, {
            stream: 'system',
            message: `[reconcile] Queued recovery start job ${recoveryJob.id}.`,
          });
          store.addAuditLog({
            id: generateId('aud'),
            actorUid: worker.id,
            actorRole: 'worker',
            action: 'deployment.worker_reconcile_requeue',
            resourceType: 'deployment',
            resourceId: recoveryJob.id,
            summary: `Re-queued start job for missing running project ${project.id} after worker ${worker.id} restart`,
          });
        }
      }
    }

    for (const activeProjectId of activeSet) {
      const project = state.projects[activeProjectId];
      if (
        !project ||
        (project.assignedWorkerId && project.assignedWorkerId !== worker.id) ||
        project.status === 'stopped' ||
        project.status === 'failed'
      ) {
        stopProjectIds.push(activeProjectId);
      }
    }

    if (dirty) {
      store.save();
    }
    res.json({ ok: true, missingProjects, requeuedJobIds, stopProjectIds });
  });

  app.post('/api/workers/jobs/claim', requireWorker, (req: Request, res: Response) => {
    const worker = req.worker!;
    if (!store.isWorkerOnline(worker)) {
      res.status(409).json({
        error: 'Active authenticated heartbeat required before claiming deployment jobs.',
      });
      return;
    }
    store.recoverStaleClaimedJobs();
    const jobs = store.getState().jobs;
    const onlineIds = new Set(store.getOnlineWorkers().map((w) => w.id));

    // Claim oldest queued job first (FIFO) while honoring assigned worker affinity and draining state
    let job: DeploymentJob | undefined;
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      const candidate = jobs[i];
      if (candidate.status !== 'queued') continue;
      const proj = store.getState().projects[candidate.projectId];
      if (!proj) {
        candidate.status = 'failed';
        candidate.summary = 'Project was deleted before worker claimed job.';
        candidate.updatedAt = new Date().toISOString();
        continue;
      }
      if (worker.draining && candidate.action !== 'stop' && candidate.action !== 'restart') {
        // Draining workers finish stopping/restarting assigned bots but do not accept new deploys
        continue;
      }
      if (
        (candidate.action === 'stop' || candidate.action === 'restart') &&
        proj.assignedWorkerId &&
        proj.assignedWorkerId !== worker.id &&
        onlineIds.has(proj.assignedWorkerId)
      ) {
        // Leave stop/restart for the online worker currently holding the running process
        continue;
      }
      job = candidate;
      break;
    }

    if (!job) {
      store.save();
      res.json({ job: null });
      return;
    }
    const project = store.getState().projects[job.projectId];
    if (!project) {
      job.status = 'failed';
      job.summary = 'Project was deleted before worker claimed job.';
      job.updatedAt = new Date().toISOString();
      store.save();
      res.json({ job: null });
      return;
    }

    job.status = 'claimed';
    job.workerId = worker.id;
    job.attempts = (job.attempts ?? 0) + 1;
    job.updatedAt = new Date().toISOString();
    project.assignedWorkerId = worker.id;
    project.updatedAt = job.updatedAt;
    store.save();

    // Decrypt env secrets exclusively for the authenticated worker process
    const secretBucket = store.getState().secrets[project.id] ?? {};
    const envVars: Record<string, string> = {};
    for (const [keyName, record] of Object.entries(secretBucket)) {
      try {
        envVars[keyName] = decryptSecretValue(record);
      } catch {
        // Skip unreadable secret encrypted with previous volatile key
      }
    }

    // Read confined project workspace files as base64 map so remote/local workers share the exact protocol
    const files: Record<string, string> = {};
    try {
      const wsDir = store.getProjectWorkspaceDir(project.id);
      for (const relPath of listWorkspaceFiles(wsDir)) {
        const fullPath = resolveConfinedPath(wsDir, relPath);
        files[relPath] = fs.readFileSync(fullPath).toString('base64');
      }
    } catch {
      // Leave files empty if workspace does not exist yet
    }

    res.json({
      job: {
        id: job.id,
        projectId: project.id,
        action: job.action,
        startupCommand: project.startupCommand,
        sourceType: project.sourceType,
        repoUrl: project.repoUrl,
        branch: project.branch,
        hasRequirements: project.hasRequirements,
        cpuLimitCores: project.cpuLimitCores,
        memoryLimitMb: project.memoryLimitMb,
        storageLimitMb: project.storageLimitMb,
        autoRestart: project.autoRestart,
        healthCheckIntervalSec: project.healthCheckIntervalSec,
        envVars,
        files,
      },
    });
  });

  app.post('/api/workers/jobs/:jobId/status', requireWorker, (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const job = store.getState().jobs.find((j) => j.id === jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    if (!job.workerId || job.status === 'queued') {
      res.status(409).json({ error: 'Conflict: job lease is no longer held by any worker (re-queued or recovered).' });
      return;
    }
    if (job.workerId !== req.worker!.id) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.worker!.id,
        actorRole: 'worker',
        action: 'auth.worker_cross_node_denied',
        resourceType: 'deployment',
        resourceId: job.id,
        summary: `Blocked worker ${req.worker!.id} from updating job ${job.id} owned by ${job.workerId}`,
      });
      res.status(403).json({ error: 'Forbidden: job is claimed by a different worker node.' });
      return;
    }
    const parsed = WorkerJobStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status payload.' });
      return;
    }
    const now = new Date().toISOString();
    const project = store.getState().projects[job.projectId];
    const secretVals = project ? getDecryptedSecretValues(store, project.id) : [];

    job.status = parsed.data.status === 'crashed' ? 'failed' : parsed.data.status;
    job.summary = redactSecrets(parsed.data.summary, secretVals);
    job.exitCode = parsed.data.exitCode;
    job.workerId = req.worker!.id;
    job.updatedAt = now;

    if (project) {
      project.status = parsed.data.status;
      project.pid = parsed.data.pid;
      project.containerId = parsed.data.containerId;
      project.lastExitCode = parsed.data.exitCode;
      if (parsed.data.restartCount !== undefined) project.restartCount = parsed.data.restartCount;
      if (parsed.data.healthOk !== undefined) {
        project.lastHealthOk = parsed.data.healthOk;
        project.lastHealthCheckAt = now;
      }
      if (parsed.data.status === 'running') {
        project.lastDeployedAt = now;
      }
      project.updatedAt = now;
      store.appendProjectLog(project.id, {
        stream: 'system',
        message: `[worker ${req.worker!.id}] ${job.summary}`,
      });
    }
    store.save();
    res.json({ ok: true });
  });

  app.post('/api/workers/jobs/:jobId/logs', requireWorker, (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const job = store.getState().jobs.find((j) => j.id === jobId);
    if (job && (!job.workerId || job.status === 'queued')) {
      res.status(409).json({ error: 'Conflict: job lease is no longer held by any worker.' });
      return;
    }
    if (job && job.workerId !== req.worker!.id) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.worker!.id,
        actorRole: 'worker',
        action: 'auth.worker_cross_node_denied',
        resourceType: 'deployment',
        resourceId: job.id,
        summary: `Blocked worker ${req.worker!.id} from writing logs for job ${job.id} owned by ${job.workerId}`,
      });
      res.status(403).json({ error: 'Forbidden: job logs belong to a different worker node.' });
      return;
    }
    const parsed = WorkerLogsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid logs payload.' });
      return;
    }
    const project = store.getState().projects[parsed.data.projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.assignedWorkerId && project.assignedWorkerId !== req.worker!.id) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.worker!.id,
        actorRole: 'worker',
        action: 'auth.worker_cross_node_denied',
        resourceType: 'project',
        resourceId: project.id,
        summary: `Blocked worker ${req.worker!.id} from writing logs for project ${project.id} assigned to ${project.assignedWorkerId}`,
      });
      res.status(403).json({ error: 'Forbidden: project is assigned to a different worker node.' });
      return;
    }
    const secretVals = getDecryptedSecretValues(store, project.id);
    for (const line of parsed.data.lines) {
      store.appendProjectLog(project.id, {
        stream: line.stream,
        message: redactSecrets(line.message, secretVals),
      });
    }
    store.save();
    res.json({ ok: true, accepted: parsed.data.lines.length });
  });

  app.post('/api/workers/projects/:projectId/metrics', requireWorker, (req: Request, res: Response) => {
    const projectId = String(req.params.projectId);
    const project = store.getState().projects[projectId];
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (project.assignedWorkerId && project.assignedWorkerId !== req.worker!.id) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: req.worker!.id,
        actorRole: 'worker',
        action: 'auth.worker_cross_node_denied',
        resourceType: 'project',
        resourceId: project.id,
        summary: `Blocked worker ${req.worker!.id} from reporting metrics for project ${project.id} assigned to ${project.assignedWorkerId}`,
      });
      res.status(403).json({ error: 'Forbidden: project metrics belong to a different worker node.' });
      return;
    }
    const parsed = WorkerMetricsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid metrics payload.' });
      return;
    }
    const now = new Date().toISOString();
    const point = {
      ts: now,
      cpuPercent: Number(parsed.data.cpuPercent.toFixed(2)),
      memoryMb: Number(parsed.data.memoryMb.toFixed(2)),
      storageMb: Number(parsed.data.storageMb.toFixed(2)),
      uptimeSec: Math.round(parsed.data.uptimeSec),
      healthy: parsed.data.healthy,
    };
    project.latestMetrics = point;
    project.metricsHistory.push(point);
    if (project.metricsHistory.length > 120) {
      project.metricsHistory.splice(0, project.metricsHistory.length - 120);
    }
    project.lastHealthCheckAt = now;
    project.lastHealthOk = parsed.data.healthy;
    project.updatedAt = now;
    store.save();
    res.json({ ok: true });
  });

  return { app, store };
}
