import type { Request, Response, NextFunction } from 'express';
import { getApps, getApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import fs from 'node:fs';
import path from 'node:path';
import type { ControlPlaneStore, WorkerRecord } from './store.ts';
import { generateId, verifyWorkerToken } from './crypto.ts';

const SINGLE_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

export interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  isOwner: boolean;
  isAdmin: boolean; // alias for backwards compatibility, strictly equal to isOwner
}

export type TokenVerifier = (token: string) => Promise<{
  uid: string;
  email?: string;
  email_verified?: boolean;
}>;

let customVerifier: TokenVerifier | null = null;
let cachedAdminApp: ReturnType<typeof initializeApp> | null = null;

function readProjectId(): string | null {
  try {
    const cfgPath = path.resolve('./firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string };
    return typeof raw.projectId === 'string' && raw.projectId.length > 0 && raw.projectId !== 'remixed-project-id'
      ? raw.projectId
      : null;
  } catch {
    return null;
  }
}

function getDefaultVerifier(): TokenVerifier {
  return async (token: string) => {
    const projectId = readProjectId();
    if (!projectId) {
      throw new Error('Firebase project configuration is missing.');
    }
    if (!cachedAdminApp) {
      cachedAdminApp = getApps().length ? getApp() : initializeApp({ projectId });
    }
    // verifyIdToken without checkRevoked requires zero IAM permissions and works on all Firebase projects.
    const decoded = await getAuth(cachedAdminApp).verifyIdToken(token);
    return {
      uid: decoded.uid,
      email: decoded.email,
      email_verified: decoded.email_verified,
    };
  };
}

export function setTokenVerifierForTest(verifier: TokenVerifier | null): void {
  customVerifier = verifier;
}

/**
 * Resolves the SINGLE authorized Platform Owner email from server environment.
 * Fails closed (returns null) if unset, malformed, or contains multiple emails (e.g. comma-separated).
 */
export function getConfiguredOwnerEmail(): string | null {
  const raw = process.env.PLATFORM_OWNER_EMAIL?.trim().toLowerCase() ?? '';
  if (!raw || raw.includes(',') || raw.includes(';') || raw.includes(' ')) {
    return null;
  }
  if (!SINGLE_EMAIL_RE.test(raw)) {
    return null;
  }
  return raw;
}

export function isOwnerConfigured(): boolean {
  return getConfiguredOwnerEmail() !== null;
}

declare global {
  namespace Express {
    interface Request {
      user?: VerifiedUser;
      worker?: WorkerRecord;
    }
  }
}

export function createAuthMiddleware(store: ControlPlaneStore) {
  function resolveOwnership(decoded: { uid: string; email?: string; email_verified?: boolean }): boolean {
    const configuredEmail = getConfiguredOwnerEmail();
    if (!configuredEmail) return false;
    const email = (decoded.email ?? '').toLowerCase();
    const emailVerified = Boolean(decoded.email_verified);
    if (!emailVerified || !email || email !== configuredEmail) return false;

    // Bind the single Platform Owner UID on first verified sign-in so no second UID can ever assume ownership.
    const binding = store.getState().platformOwner;
    if (!binding.boundUid) {
      binding.boundUid = decoded.uid;
      binding.boundAt = new Date().toISOString();
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: decoded.uid,
        actorRole: 'owner',
        action: 'owner.identity_bound',
        resourceType: 'config',
        resourceId: 'platform_owner',
        summary: 'Bound single Platform Owner UID via server environment and verified Firebase identity.',
      });
      return true;
    }
    return binding.boundUid === decoded.uid;
  }

  const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required. Missing Bearer ID token.' });
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'Authentication token is empty.' });
      return;
    }
    try {
      const verify = customVerifier ?? getDefaultVerifier();
      const decoded = await verify(token);
      const email = (decoded.email ?? '').toLowerCase();
      const emailVerified = Boolean(decoded.email_verified);
      const isOwner = resolveOwnership(decoded);
      store.upsertAccount(decoded.uid, email);
      req.user = {
        uid: decoded.uid,
        email,
        emailVerified,
        isOwner,
        isAdmin: isOwner,
      };
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired Firebase authentication token.' });
    }
  };

  const requireOwner = (req: Request, res: Response, next: NextFunction): void => {
    void requireAuth(req, res, () => {
      if (!isOwnerConfigured()) {
        store.addAuditLog({
          id: generateId('aud'),
          actorUid: req.user?.uid ?? 'anonymous',
          actorRole: 'customer',
          action: 'auth.owner_unconfigured_denied',
          resourceType: 'config',
          resourceId: req.path,
          summary: `Blocked privileged request ${req.method} ${req.path} (PLATFORM_OWNER_EMAIL not configured).`,
        });
        res.status(403).json({
          error: 'Platform Owner access is not configured. An authorized adult administrator must set PLATFORM_OWNER_EMAIL.',
        });
        return;
      }
      if (!req.user?.isOwner) {
        store.addAuditLog({
          id: generateId('aud'),
          actorUid: req.user?.uid ?? 'unknown',
          actorRole: 'customer',
          action: 'auth.owner_denied',
          resourceType: 'config',
          resourceId: req.path,
          summary: `Denied unauthorized access attempt to ${req.method} ${req.path}.`,
        });
        res.status(403).json({ error: 'Platform Owner privileges required for this action.' });
        return;
      }
      next();
    });
  };

  return { requireAuth, requireOwner };
}

export function createRequireWorker(store: ControlPlaneStore) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const workerId = String(req.headers['x-worker-id'] ?? '').trim();
    const header = req.headers.authorization;
    if (!workerId || !header || !header.startsWith('Bearer ')) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: workerId || 'anonymous',
        actorRole: 'worker',
        action: 'auth.worker_denied',
        resourceType: 'worker',
        resourceId: workerId || 'missing',
        summary: `Rejected unauthenticated worker request to ${req.method} ${req.path} (missing credentials).`,
      });
      res.status(401).json({ error: 'Worker credentials required.' });
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    const worker = store.getState().workers[workerId];
    if (!worker || !verifyWorkerToken(token, worker.tokenHash)) {
      store.addAuditLog({
        id: generateId('aud'),
        actorUid: workerId,
        actorRole: 'worker',
        action: 'auth.worker_denied',
        resourceType: 'worker',
        resourceId: workerId,
        summary: `Rejected invalid worker authentication on ${req.method} ${req.path}.`,
      });
      res.status(401).json({ error: 'Invalid worker ID or token.' });
      return;
    }
    req.worker = worker;
    next();
  };
}
