import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import type { ControlPlaneStore } from './store.ts';
import { generateWorkerToken, hashWorkerToken, generateId, redactSecrets } from './crypto.ts';

export const MAX_LOCAL_WORKER_LOG_LINES = 100;
const MAX_LOCAL_WORKER_LINE_LEN = 500;

export interface HostCapabilities {
  pythonAvailable: boolean;
  pythonVersion: string | null;
  dockerAvailable: boolean;
  dockerVersion: string | null;
  hostname: string;
  platform: string;
  cpuCores: number;
  memoryTotalMb: number;
  memoryFreeMb: number;
}

let cachedCaps: HostCapabilities | null = null;
let localWorkerChild: ChildProcess | null = null;
let localWorkerId: string | null = null;
let localWorkerLogs: string[] = [];

export function detectHostCapabilities(forceRefresh = false): HostCapabilities {
  if (cachedCaps && !forceRefresh) {
    return {
      ...cachedCaps,
      memoryFreeMb: Math.round(os.freemem() / (1024 * 1024)),
    };
  }

  let pythonAvailable = false;
  let pythonVersion: string | null = null;
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8', timeout: 3000 });
  if (pyCheck.status === 0) {
    pythonAvailable = true;
    pythonVersion = (pyCheck.stdout || pyCheck.stderr || '').trim() || 'Python 3';
  }

  let dockerAvailable = false;
  let dockerVersion: string | null = null;
  const dockerCheck = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  if (dockerCheck.status === 0 && dockerCheck.stdout.trim().length > 0) {
    dockerAvailable = true;
    dockerVersion = dockerCheck.stdout.trim();
  }

  cachedCaps = {
    pythonAvailable,
    pythonVersion,
    dockerAvailable,
    dockerVersion,
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.arch()}`,
    cpuCores: os.cpus().length,
    memoryTotalMb: Math.round(os.totalmem() / (1024 * 1024)),
    memoryFreeMb: Math.round(os.freemem() / (1024 * 1024)),
  };
  return cachedCaps;
}

export function getLocalWorkerStatus(): { running: boolean; pid: number | null; workerId: string | null } {
  const running = Boolean(localWorkerChild && localWorkerChild.exitCode === null && !localWorkerChild.killed);
  return {
    running,
    pid: running ? (localWorkerChild?.pid ?? null) : null,
    workerId: running ? localWorkerId : null,
  };
}

export function getLocalWorkerLogs(): string[] {
  return localWorkerLogs.slice();
}

export function drainChildOutput(
  child: Pick<ChildProcess, 'stdout' | 'stderr' | 'on'>,
  secretsToRedact: string[] = [],
  options?: { maxLines?: number; targetBuffer?: string[] },
): string[] {
  const maxLines = Math.max(1, options?.maxLines ?? MAX_LOCAL_WORKER_LOG_LINES);
  const buffer = options?.targetBuffer ?? [];

  const pushLine = (streamLabel: 'stdout' | 'stderr', rawLine: string) => {
    const trimmed = rawLine.replace(/\r$/, '');
    if (!trimmed) return;
    const safe = redactSecrets(trimmed, secretsToRedact).slice(0, MAX_LOCAL_WORKER_LINE_LEN);
    buffer.push(`[${streamLabel}] ${safe}`);
    if (buffer.length > maxLines) {
      buffer.splice(0, buffer.length - maxLines);
    }
  };

  const attach = (stream: NodeJS.ReadableStream | null | undefined, label: 'stdout' | 'stderr') => {
    if (!stream) return () => {};
    let remainder = '';
    stream.on('data', (chunk: Buffer | string) => {
      remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const parts = remainder.split('\n');
      remainder = parts.pop() ?? '';
      for (const line of parts) {
        pushLine(label, line);
      }
      // Cap unbounded single-line bursts without newlines (redact before truncating inside pushLine)
      if (remainder.length > MAX_LOCAL_WORKER_LINE_LEN * 4) {
        pushLine(label, remainder);
        remainder = '';
      }
    });
    return () => {
      if (remainder) {
        pushLine(label, remainder);
        remainder = '';
      }
    };
  };

  const flushStdout = attach(child.stdout, 'stdout');
  const flushStderr = attach(child.stderr, 'stderr');
  child.on('close', () => {
    flushStdout();
    flushStderr();
  });

  return buffer;
}

export function startLocalPythonWorker(store: ControlPlaneStore, apiBaseUrl: string): {
  workerId: string;
  pid: number | null;
  executionMode: 'docker' | 'local-subprocess';
  dockerAvailable: boolean;
} {
  if (localWorkerChild && localWorkerChild.exitCode === null && !localWorkerChild.killed && localWorkerId) {
    const caps = detectHostCapabilities(true);
    return {
      workerId: localWorkerId,
      pid: localWorkerChild.pid ?? null,
      executionMode: caps.dockerAvailable ? 'docker' : 'local-subprocess',
      dockerAvailable: caps.dockerAvailable,
    };
  }

  const caps = detectHostCapabilities(true);
  if (!caps.pythonAvailable) {
    throw new Error('python3 is not installed on this host.');
  }

  const workerScript = path.resolve('./worker/worker.py');
  const state = store.getState();

  // Reuse or create the local managed worker identity record
  const existing = Object.values(state.workers).find((w) => w.isLocalManaged);
  const workerId = existing?.id ?? generateId('wkr_local');
  const plaintextToken = generateWorkerToken();

  state.workers[workerId] = {
    id: workerId,
    name: existing?.name ?? `Local Host Worker (${caps.hostname})`,
    region: existing?.region ?? 'local-host',
    tokenHash: hashWorkerToken(plaintextToken),
    executionMode: caps.dockerAvailable ? 'docker' : 'local-subprocess',
    dockerAvailable: caps.dockerAvailable,
    hostname: caps.hostname,
    pythonVersion: caps.pythonVersion,
    cpuCores: caps.cpuCores,
    memoryTotalMb: caps.memoryTotalMb,
    memoryFreeMb: caps.memoryFreeMb,
    activeProjects: 0,
    lastHeartbeatAt: null,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    isLocalManaged: true,
  };
  store.save();

  localWorkerLogs = [];

  const child = spawn(
    'python3',
    ['-u', workerScript],
    {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CONTROL_PLANE_URL: apiBaseUrl,
        WORKER_ID: workerId,
        WORKER_TOKEN: plaintextToken,
        WORKER_WORKSPACE_ROOT: path.join(store.dataDir, 'worker-runtime'),
        WORKER_POLL_INTERVAL_SEC: '2',
        WORKER_HEARTBEAT_INTERVAL_SEC: '5',
      },
    },
  );

  // Actively drain stdout/stderr into a bounded, redacted ring buffer so OS pipes never fill and block the worker
  drainChildOutput(child, [plaintextToken], {
    maxLines: MAX_LOCAL_WORKER_LOG_LINES,
    targetBuffer: localWorkerLogs,
  });

  localWorkerChild = child;
  localWorkerId = workerId;

  child.on('exit', () => {
    if (localWorkerChild === child) {
      localWorkerChild = null;
      localWorkerId = null;
    }
  });

  return {
    workerId,
    pid: child.pid ?? null,
    executionMode: caps.dockerAvailable ? 'docker' : 'local-subprocess',
    dockerAvailable: caps.dockerAvailable,
  };
}

export function stopLocalPythonWorker(): boolean {
  if (!localWorkerChild || localWorkerChild.exitCode !== null) {
    localWorkerChild = null;
    localWorkerId = null;
    return false;
  }
  localWorkerChild.kill('SIGTERM');
  localWorkerChild = null;
  localWorkerId = null;
  return true;
}
