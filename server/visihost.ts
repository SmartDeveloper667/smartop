import net from 'node:net';
import { redactSecrets } from './crypto.ts';

export type VisiHostSecretPresence = 'PRESENT' | 'MISSING';
export type VisiHostAuthScheme = 'bearer' | 'x-api-key' | 'api-key';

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

const ALLOWED_AUTH_SCHEMES = new Set<VisiHostAuthScheme>(['bearer', 'x-api-key', 'api-key']);

function isPresent(name: string): boolean {
  const val = process.env[name];
  return typeof val === 'string' && val.trim().length > 0;
}

function isTruthyFlag(name: string): boolean {
  const val = process.env[name]?.trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const octets = lower.split('.').map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validateBaseUrl(rawUrl: string): { valid: boolean; normalized: string | null; reason: string | null } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, normalized: null, reason: 'VISIHOST_API_BASE_URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, normalized: null, reason: 'VISIHOST_API_BASE_URL must use https://.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, normalized: null, reason: 'VISIHOST_API_BASE_URL must not embed credentials.' };
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return { valid: false, normalized: null, reason: 'VISIHOST_API_BASE_URL cannot target loopback, private, or metadata hosts.' };
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.includes('/api/client') || lowerPath.includes('/api/application')) {
    return {
      valid: false,
      normalized: null,
      reason: 'Pterodactyl panel endpoints (/api/client or /api/application) are rejected as a Billing API substitute.',
    };
  }
  return {
    valid: true,
    normalized: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    reason: null,
  };
}

function parseAuthScheme(rawScheme: string): VisiHostAuthScheme | null {
  const normalized = rawScheme.trim().toLowerCase() as VisiHostAuthScheme;
  return ALLOWED_AUTH_SCHEMES.has(normalized) ? normalized : null;
}

function isPterodactylKey(rawKey: string): boolean {
  const trimmed = rawKey.trim().toLowerCase();
  return trimmed.startsWith('ptlc_') || trimmed.startsWith('ptla_');
}

function buildAuthHeaders(scheme: VisiHostAuthScheme, apiKey: string): Record<string, string> {
  if (scheme === 'bearer') {
    return { Authorization: `Bearer ${apiKey}` };
  }
  if (scheme === 'x-api-key') {
    return { 'X-API-Key': apiKey };
  }
  return { 'Api-Key': apiKey };
}

export function getVisiHostStatus(): VisiHostStatus {
  const hasKey = isPresent('VISIHOST_API_KEY');
  const hasBaseUrl = isPresent('VISIHOST_API_BASE_URL');
  const hasScheme = isPresent('VISIHOST_AUTH_SCHEME');
  const hasOrdersFlag = isPresent('VISIHOST_ORDERS_ENABLED');
  const hasRenewalsFlag = isPresent('VISIHOST_RENEWALS_ENABLED');

  const rawKey = hasKey ? process.env.VISIHOST_API_KEY!.trim() : '';
  const rawBaseUrl = hasBaseUrl ? process.env.VISIHOST_API_BASE_URL!.trim() : '';
  const rawScheme = hasScheme ? process.env.VISIHOST_AUTH_SCHEME!.trim() : '';

  const keyFormatRejected = hasKey && isPterodactylKey(rawKey);
  const baseUrlCheck = hasBaseUrl
    ? validateBaseUrl(rawBaseUrl)
    : { valid: false, normalized: null, reason: null };
  const parsedScheme = hasScheme ? parseAuthScheme(rawScheme) : null;

  const missing: string[] = [];
  if (!hasKey) missing.push('VISIHOST_API_KEY');
  if (!hasBaseUrl) missing.push('VISIHOST_API_BASE_URL');
  if (!hasScheme) missing.push('VISIHOST_AUTH_SCHEME');

  let blocker: string | null = null;
  if (keyFormatRejected) {
    blocker = 'Pterodactyl keys (ptlc_/ptla_) are rejected. Configure an official VisiHost Billing API key instead.';
  } else if (missing.length > 0) {
    blocker = `Missing required server-side environment variable(s): ${missing.join(', ')}. Base URL and auth scheme are never guessed.`;
  } else if (!baseUrlCheck.valid) {
    blocker = baseUrlCheck.reason;
  } else if (!parsedScheme) {
    blocker = 'VISIHOST_AUTH_SCHEME must be explicitly set to bearer, x-api-key, or api-key.';
  }

  return {
    secrets: {
      VISIHOST_API_KEY: hasKey ? 'PRESENT' : 'MISSING',
      VISIHOST_API_BASE_URL: hasBaseUrl ? 'PRESENT' : 'MISSING',
      VISIHOST_AUTH_SCHEME: hasScheme ? 'PRESENT' : 'MISSING',
      VISIHOST_ORDERS_ENABLED: hasOrdersFlag ? 'PRESENT' : 'MISSING',
      VISIHOST_RENEWALS_ENABLED: hasRenewalsFlag ? 'PRESENT' : 'MISSING',
    },
    readOnlyMode: true,
    ordersEnabled: false,
    renewalsEnabled: false,
    ordersEnvRequested: isTruthyFlag('VISIHOST_ORDERS_ENABLED'),
    renewalsEnvRequested: isTruthyFlag('VISIHOST_RENEWALS_ENABLED'),
    configuredForReadOnly: !blocker,
    keyFormatRejected,
    baseUrlValid: baseUrlCheck.valid,
    authSchemeValid: Boolean(parsedScheme),
    liveConnectivityVerified: false,
    blocker,
  };
}

export async function probeVisiHostReadOnly(endpointPath = '/'): Promise<VisiHostProbeResult> {
  const checkedAt = new Date().toISOString();
  const status = getVisiHostStatus();

  if (status.keyFormatRejected) {
    return {
      ok: false,
      status: 'rejected',
      httpStatus: null,
      checkedAt,
      message: status.blocker ?? 'Rejected unsupported key format.',
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  }

  if (!status.configuredForReadOnly) {
    return {
      ok: false,
      status: 'not_configured',
      httpStatus: null,
      checkedAt,
      message: status.blocker ?? 'VisiHost read-only API is not configured.',
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  }

  const trimmedPath = endpointPath.trim() || '/';
  if (
    !trimmedPath.startsWith('/') ||
    trimmedPath.startsWith('//') ||
    trimmedPath.includes('..') ||
    trimmedPath.includes('://') ||
    /[\r\n]/.test(trimmedPath) ||
    trimmedPath.toLowerCase().includes('/api/client') ||
    trimmedPath.toLowerCase().includes('/api/application')
  ) {
    return {
      ok: false,
      status: 'rejected',
      httpStatus: null,
      checkedAt,
      message: 'Only safe relative non-Pterodactyl read-only paths are permitted.',
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  }

  const apiKey = process.env.VISIHOST_API_KEY!.trim();
  const baseUrlCheck = validateBaseUrl(process.env.VISIHOST_API_BASE_URL!.trim());
  const scheme = parseAuthScheme(process.env.VISIHOST_AUTH_SCHEME!.trim());
  if (!baseUrlCheck.valid || !baseUrlCheck.normalized || !scheme) {
    return {
      ok: false,
      status: 'not_configured',
      httpStatus: null,
      checkedAt,
      message: 'VisiHost base URL or authentication scheme failed validation.',
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  }

  const targetUrl = `${baseUrlCheck.normalized}${trimmedPath}`;
  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Accept: 'application/json',
        ...buildAuthHeaders(scheme, apiKey),
      },
    });
    if (response.ok) {
      return {
        ok: true,
        status: 'connected',
        httpStatus: response.status,
        checkedAt,
        message: `Authenticated read-only GET returned HTTP ${response.status}.`,
        readOnlyMode: true,
        ordersEnabled: false,
        renewalsEnabled: false,
      };
    }
    return {
      ok: false,
      status: 'error',
      httpStatus: response.status,
      checkedAt,
      message: `Read-only GET failed with HTTP ${response.status}. Verify official Billing API base URL, endpoint path, and auth scheme.`,
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Network request failed.';
    return {
      ok: false,
      status: 'error',
      httpStatus: null,
      checkedAt,
      message: `Read-only probe error: ${redactSecrets(rawMsg, [apiKey]).slice(0, 200)}`,
      readOnlyMode: true,
      ordersEnabled: false,
      renewalsEnabled: false,
    };
  }
}
