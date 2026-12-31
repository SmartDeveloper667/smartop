import crypto from 'node:crypto';

const TELEGRAM_TOKEN_PATTERN = /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g;

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
  fingerprint: string;
  isSecret: boolean;
  updatedAt: string;
  ownerId: string;
}

let volatileMasterKey: Buffer | null = null;

function resolveMasterKey(): { key: Buffer; persistent: boolean } {
  const configured = process.env.SECRETS_ENCRYPTION_KEY?.trim() ?? '';
  if (/^[0-9a-fA-F]{64}$/.test(configured)) {
    return { key: Buffer.from(configured, 'hex'), persistent: true };
  }
  if (configured.length >= 43) {
    const decoded = Buffer.from(configured, 'base64');
    if (decoded.length === 32) {
      return { key: decoded, persistent: true };
    }
  }
  if (!volatileMasterKey) {
    volatileMasterKey = crypto.randomBytes(32);
  }
  return { key: volatileMasterKey, persistent: false };
}

export function isEncryptionKeyPersistent(): boolean {
  return resolveMasterKey().persistent;
}

export function fingerprintSecret(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8);
}

export function encryptSecretValue(plaintext: string): {
  ciphertext: string;
  iv: string;
  tag: string;
  fingerprint: string;
} {
  const { key } = resolveMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    fingerprint: fingerprintSecret(plaintext),
  };
}

export function decryptSecretValue(record: Pick<EncryptedSecret, 'ciphertext' | 'iv' | 'tag'>): string {
  const { key } = resolveMasterKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(record.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(record.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function generateWorkerToken(): string {
  return `svps_wkr_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashWorkerToken(token: string): string {
  const pepper = process.env.WORKER_AUTH_PEPPER ?? '';
  return crypto
    .createHash('sha256')
    .update(`${pepper}:${token}`, 'utf8')
    .digest('hex');
}

export function verifyWorkerToken(token: string, expectedHash: string): boolean {
  const candidateHash = hashWorkerToken(token);
  const a = Buffer.from(candidateHash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function redactSecrets(input: string, secretValues: string[] = []): string {
  let output = input.replace(TELEGRAM_TOKEN_PATTERN, '[REDACTED_BOT_TOKEN]');
  const sorted = [...secretValues]
    .filter((v) => typeof v === 'string' && v.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return output;
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}
