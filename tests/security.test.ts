import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import {
  encryptSecretValue,
  decryptSecretValue,
  generateWorkerToken,
  hashWorkerToken,
  verifyWorkerToken,
  redactSecrets,
} from '../server/crypto.ts';
import {
  parseStartupCommand,
  validateGitHubUrl,
  validateEnvKey,
  parseRequirementsTxt,
  resolveConfinedPath,
  safeExtractZip,
} from '../server/security.ts';

describe('Crypto & Secret Protection', () => {
  it('encrypts and decrypts secrets using AES-256-GCM', () => {
    const original = '123456789:ABCDEF_real_looking_secret_value_XYZ';
    const enc = encryptSecretValue(original);
    expect(enc.ciphertext).not.toContain(original);
    expect(enc.fingerprint).toHaveLength(8);
    expect(decryptSecretValue(enc)).toBe(original);
  });

  it('verifies worker tokens with timing-safe hash comparison', () => {
    const token = generateWorkerToken();
    const hash = hashWorkerToken(token);
    expect(verifyWorkerToken(token, hash)).toBe(true);
    expect(verifyWorkerToken(`${token}x`, hash)).toBe(false);
  });

  it('redacts both Telegram bot tokens and stored secret values from logs', () => {
    const botToken = '987654321:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789';
    const line = `Connecting with ${botToken} and apiKey=myPrivateSecretKey`;
    const redacted = redactSecrets(line, ['myPrivateSecretKey']);
    expect(redacted).not.toContain(botToken);
    expect(redacted).not.toContain('myPrivateSecretKey');
    expect(redacted).toContain('[REDACTED_BOT_TOKEN]');
    expect(redacted).toContain('[REDACTED_SECRET]');
  });
});

describe('Security Validators & Isolation Guards', () => {
  it('validates startup commands and rejects shell injection', () => {
    expect(parseStartupCommand('python3 bot.py').ok).toBe(true);
    expect(parseStartupCommand('python3 bot.py && id').ok).toBe(false);
    expect(parseStartupCommand('python3 bot.py; ls').ok).toBe(false);
    expect(parseStartupCommand('sh -c whoami').ok).toBe(false);
    expect(parseStartupCommand('python3 ../../etc/shadow').ok).toBe(false);
  });

  it('allows only HTTPS github.com repository URLs', () => {
    expect(validateGitHubUrl('https://github.com/octocat/hello-world').ok).toBe(true);
    expect(validateGitHubUrl('http://127.0.0.1/repo').ok).toBe(false);
    expect(validateGitHubUrl('http://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validateGitHubUrl('https://evil.example.com/a/b').ok).toBe(false);
    expect(validateGitHubUrl('file:///etc/passwd').ok).toBe(false);
  });

  it('blocks reserved runtime injection env keys', () => {
    expect(validateEnvKey('TELEGRAM_BOT_TOKEN').ok).toBe(true);
    expect(validateEnvKey('LD_PRELOAD').ok).toBe(false);
    expect(validateEnvKey('PYTHONPATH').ok).toBe(false);
    expect(validateEnvKey('PATH').ok).toBe(false);
    expect(validateEnvKey('lowercase_bad').ok).toBe(false);
  });

  it('parses requirements.txt cleanly', () => {
    const reqs = parseRequirementsTxt(`
      # comment
      python-telegram-bot==20.7
      aiogram>=3.0
      -r base.txt
      requests
    `);
    expect(reqs).toEqual(['python-telegram-bot==20.7', 'aiogram>=3.0', 'requests']);
  });

  it('rejects Zip Slip path traversal archives and extracts valid archives', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svps-zip-'));
    try {
      expect(() => resolveConfinedPath(tmpDir, '../escape.py')).toThrow();

      const badZip = new AdmZip();
      badZip.addFile('evil.py', Buffer.from('print("pwn")'));
      const entry = badZip.getEntry('evil.py');
      if (entry) entry.entryName = '../evil.py';
      expect(() => safeExtractZip(badZip.toBuffer(), tmpDir)).toThrow();

      const goodZip = new AdmZip();
      goodZip.addFile('main.py', Buffer.from('print("ok")'));
      goodZip.addFile('requirements.txt', Buffer.from('aiogram==3.4.1\n'));
      const result = safeExtractZip(goodZip.toBuffer(), tmpDir);
      expect(result.hasRequirements).toBe(true);
      expect(result.suggestedEntrypoint).toBe('main.py');
      expect(result.requirementsPackages).toContain('aiogram==3.4.1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
