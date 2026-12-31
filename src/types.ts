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

export interface EnvKeyMeta {
  keyName: string;
  fingerprint: string;
  isSecret: boolean;
  updatedAt: string;
  readable?: boolean;
}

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

export interface ProjectSummary {
  id: string;
  ownerId: string;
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
  envKeyCount: number;
  envKeys: EnvKeyMeta[];
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentJob {
  id: string;
  projectId: string;
  ownerId: string;
  action: 'deploy' | 'redeploy' | 'start' | 'stop' | 'restart';
  status: 'queued' | 'claimed' | 'building' | 'starting' | 'running' | 'stopped' | 'failed' | 'cancelled';
  startupCommand: string;
  workerId: string | null;
  summary: string;
  exitCode: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingPlan {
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

export interface BillingOrder {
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

export interface WorkerNodeInfo {
  id: string;
  name: string;
  region: string;
  online: boolean;
  draining?: boolean;
  heartbeatAgeSec?: number | null;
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
}

export interface AuditLogItem {
  id: string;
  actorUid: string;
  actorRole: 'customer' | 'owner' | 'admin' | 'worker' | 'system';
  action: string;
  resourceType: 'project' | 'deployment' | 'secret' | 'worker' | 'billing' | 'user' | 'config';
  resourceId: string;
  summary: string;
  createdAt: string;
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  timestamp: string;
  infrastructure: {
    pythonAvailable: boolean;
    pythonVersion: string | null;
    dockerAvailable: boolean;
    dockerVersion: string | null;
    encryptionKeyPersistent: boolean;
    razorpayConfigured: boolean;
    livePaymentsEnabled: boolean;
    onlineWorkerCount: number;
    hasDockerWorkerOnline: boolean;
    queuedJobCount: number;
    localWorkerProcess: {
      running: boolean;
      pid: number | null;
      workerId: string | null;
    };
    ownerConfigured?: boolean;
    ownerBound?: boolean;
  };
}

export interface AdminOverview {
  totalProjects: number;
  runningProjects: number;
  awaitingWorkerProjects: number;
  totalCustomers: number;
  totalWorkers: number;
  onlineWorkers: number;
  queuedJobs: number;
  pendingOrders: number;
  hostCapabilities: {
    pythonAvailable: boolean;
    pythonVersion: string | null;
    dockerAvailable: boolean;
    dockerVersion: string | null;
    hostname: string;
    platform: string;
    cpuCores: number;
    memoryTotalMb: number;
    memoryFreeMb: number;
  };
  localWorkerProcess: {
    running: boolean;
    pid: number | null;
    workerId: string | null;
  };
  encryptionKeyPersistent: boolean;
  razorpayConfigured: boolean;
  livePaymentsEnabled: boolean;
  ownerConfigured?: boolean;
  ownerBound?: boolean;
}

export interface AdminUserItem {
  uid: string;
  email: string;
  isPlatformOwner: boolean;
  planId: PlanId;
  status: 'active' | 'suspended';
  quotaProjects: number;
  quotaCpuCores: number;
  quotaMemoryMb: number;
  quotaStorageMb: number;
  projectCount: number;
  runningCount: number;
  pendingOrders: number;
  createdAt: string;
  lastSeenAt: string;
  updatedAt: string;
}

export interface AdminProjectItem {
  id: string;
  ownerId: string;
  ownerEmail: string;
  name: string;
  sourceType: 'upload' | 'github';
  startupCommand: string;
  planId: PlanId;
  status: ProjectStatus;
  assignedWorkerId: string | null;
  cpuLimitCores: number;
  memoryLimitMb: number;
  storageLimitMb: number;
  autoRestart: boolean;
  restartCount: number;
  envKeyCount: number;
  latestMetrics: MetricPoint | null;
  lastDeployedAt: string | null;
  updatedAt: string;
}

export interface AdminPlanItem extends BillingPlan {
  customerCount: number;
  projectCount: number;
}

export type VisiHostSecretPresence = 'PRESENT' | 'MISSING';

export interface VisiHostStatus {
  secrets: {
    VISIHOST_API_KEY: VisiHostSecretPresence;
    VISIHOST_API_BASE_URL: VisiHostSecretPresence;
    VISIHOST_AUTH_SCHEME: VisiHostSecretPresence;
    VISIHOST_ORDERS_ENABLED: VisiHostSecretPresence;
    VISIHOST_RENEWALS_ENABLED: VisiHostSecretPresence;
  };
  readOnlyMode: true;
  ordersEnabled: false;
  renewalsEnabled: false;
  ordersEnvRequested: boolean;
  renewalsEnvRequested: boolean;
  configuredForReadOnly: boolean;
  keyFormatRejected: boolean;
  baseUrlValid: boolean;
  authSchemeValid: boolean;
  liveConnectivityVerified: false;
  blocker: string | null;
}

export interface VisiHostProbeResult {
  ok: boolean;
  status: 'connected' | 'not_configured' | 'rejected' | 'error';
  httpStatus: number | null;
  checkedAt: string;
  message: string;
  readOnlyMode: true;
  ordersEnabled: false;
  renewalsEnabled: false;
}
