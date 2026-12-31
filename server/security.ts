import path from 'node:path';
import fs from 'node:fs';
import AdmZip from 'adm-zip';

export const ALLOWED_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const ALLOWED_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const GITHUB_REPO_RE = /^https:\/\/github\.com\/([a-zA-Z0-9_.-]{1,64})\/([a-zA-Z0-9_.-]{1,100})(?:\.git)?\/?$/;

const BLOCKED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PYTHONINSPECT',
  'NODE_OPTIONS',
  'TMPDIR',
]);

const ALLOWED_FILE_EXTENSIONS = new Set([
  '.py',
  '.txt',
  '.json',
  '.toml',
  '.yaml',
  '.yml',
  '.cfg',
  '.ini',
  '.md',
  '.sh',
]);

const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_UNCOMPRESSED_BYTES = 20 * 1024 * 1024; // 20 MB

export function isValidId(id: string): boolean {
  return typeof id === 'string' && ALLOWED_ID_RE.test(id);
}

export function validateEnvKey(keyName: string): { ok: true } | { ok: false; reason: string } {
  if (!ALLOWED_ENV_KEY_RE.test(keyName)) {
    return {
      ok: false,
      reason: 'Environment key must use uppercase letters, numbers, and underscores starting with a letter or underscore.',
    };
  }
  if (BLOCKED_ENV_KEYS.has(keyName)) {
    return {
      ok: false,
      reason: `Key ${keyName} is reserved for runtime isolation and cannot be overridden.`,
    };
  }
  return { ok: true };
}

export function validateGitHubUrl(repoUrl: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  const trimmed = repoUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'GitHub repository URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Invalid URL format.' };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
    return { ok: false, reason: 'Only https://github.com/<owner>/<repo> URLs are permitted.' };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return { ok: false, reason: 'Repository URL cannot include credentials or custom ports.' };
  }
  const match = trimmed.match(GITHUB_REPO_RE);
  if (!match) {
    return { ok: false, reason: 'Repository URL must match https://github.com/<owner>/<repo>.' };
  }
  const owner = match[1];
  const repo = match[2].replace(/\.git$/, '');
  return { ok: true, normalized: `https://github.com/${owner}/${repo}` };
}

export function parseStartupCommand(command: string): { ok: true; executable: string; args: string[] } | { ok: false; reason: string } {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 160) {
    return { ok: false, reason: 'Startup command must be between 1 and 160 characters.' };
  }
  // Disallow shell chaining, redirection, command substitution, or newlines
  if (/[;&|`$<>\\\r\n]/.test(trimmed)) {
    return { ok: false, reason: 'Startup command cannot contain shell operators, chaining, or redirection.' };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, reason: 'Startup command cannot be empty.' };
  }
  const exe = parts[0];
  if (exe !== 'python3' && exe !== 'python') {
    return { ok: false, reason: 'Startup command must begin with python3 or python.' };
  }
  const args = parts.slice(1);
  if (args.length === 0) {
    return { ok: false, reason: 'Startup command must specify a Python script or module (for example: python3 bot.py).' };
  }
  for (const arg of args) {
    if (arg.includes('..') || path.isAbsolute(arg)) {
      return { ok: false, reason: 'Startup command arguments cannot use absolute or parent directory paths.' };
    }
  }
  return { ok: true, executable: 'python3', args };
}

export function resolveConfinedPath(baseDir: string, relativePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error('Invalid relative file path.');
  }
  const resolvedTarget = path.resolve(resolvedBase, cleaned);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal rejected: file escapes project workspace.');
  }
  return resolvedTarget;
}

export function isAllowedProjectFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  if (!base || base.startsWith('.env') || base === '.git') return false;
  if (normalized.split('/').some((seg) => seg === '..' || seg === '.git' || seg === '__pycache__')) {
    return false;
  }
  const ext = path.posix.extname(base).toLowerCase();
  return ALLOWED_FILE_EXTENSIONS.has(ext) || base === 'requirements.txt' || base === 'Procfile';
}

export function parseRequirementsTxt(content: string): string[] {
  const packages: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line || line.startsWith('-') || line.startsWith('http://') || line.startsWith('https://')) {
      continue;
    }
    const pkgName = line.split(/[<>=!~;\[\s]/)[0]?.trim();
    if (pkgName && /^[a-zA-Z0-9_.-]{1,100}$/.test(pkgName)) {
      packages.push(line.slice(0, 100));
    }
  }
  return packages.slice(0, 150);
}

export function safeExtractZip(zipBuffer: Buffer, destDir: string): {
  files: string[];
  hasRequirements: boolean;
  requirementsPackages: string[];
  suggestedEntrypoint: string | null;
} {
  fs.mkdirSync(destDir, { recursive: true });
  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();

  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains too many entries (${entries.length}; max ${MAX_ZIP_ENTRIES}).`);
  }

  let totalBytes = 0;
  const extractedFiles: string[] = [];
  let hasRequirements = false;
  let requirementsPackages: string[] = [];

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rawName = entry.entryName.replace(/\\/g, '/');
    if (rawName.startsWith('/') || rawName.includes('..') || rawName.includes('\0')) {
      throw new Error(`Rejected unsafe path in archive: ${rawName}`);
    }
    // Strip optional top-level folder if archive came from GitHub zip download
    const segments = rawName.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    if (!isAllowedProjectFile(rawName)) continue;

    // Detect symlinks via Unix file mode (S_IFLNK = 0o120000)
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Rejected symlink entry in archive: ${rawName}`);
    }

    const data = entry.getData();
    totalBytes += data.length;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Archive exceeds maximum uncompressed size limit (20 MB).');
    }

    const targetPath = resolveConfinedPath(destDir, rawName);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, data, { mode: 0o640 });
    extractedFiles.push(rawName);

    if (path.posix.basename(rawName) === 'requirements.txt') {
      hasRequirements = true;
      requirementsPackages = parseRequirementsTxt(data.toString('utf8'));
    }
  }

  if (extractedFiles.length === 0) {
    throw new Error('Archive contained no supported Python or configuration files.');
  }

  const preferred = ['bot.py', 'main.py', 'app.py', 'run.py'];
  let suggestedEntrypoint: string | null = null;
  for (const candidate of preferred) {
    const found = extractedFiles.find((f) => path.posix.basename(f) === candidate);
    if (found) {
      suggestedEntrypoint = found;
      break;
    }
  }
  if (!suggestedEntrypoint) {
    suggestedEntrypoint = extractedFiles.find((f) => f.endsWith('.py')) ?? null;
  }

  return {
    files: extractedFiles.sort(),
    hasRequirements,
    requirementsPackages,
    suggestedEntrypoint,
  };
}

export function listWorkspaceFiles(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return [];
  const results: string[] = [];
  const resolvedBase = path.resolve(baseDir);

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__pycache__' || entry.name === '.git' || entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (!fullPath.startsWith(resolvedBase + path.sep)) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        results.push(path.relative(resolvedBase, fullPath).replace(/\\/g, '/'));
      }
    }
  }
  walk(resolvedBase);
  return results.sort();
}

export function measureDirectoryBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  function walk(current: string) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        total += fs.statSync(full).size;
      }
    }
  }
  walk(dirPath);
  return total;
}
