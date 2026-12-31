import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  updateDoc,
  deleteDoc,
  where,
  serverTimestamp,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db, handleFirestoreError, OperationType } from './firebase';
import type { BillingOrder, DeploymentJob, EnvKeyMeta, ProjectSummary } from '../types';

export type SyncResult = { ok: true } | { ok: false; error: string };

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function ensureUserProfile(user: User): Promise<SyncResult> {
  const profilePath = `users/${user.uid}`;
  const privatePath = `users/${user.uid}/private/account`;
  try {
    const snap = await getDoc(doc(db, 'users', user.uid));
    if (!snap.exists()) {
      const displayName = (user.displayName || user.email?.split('@')[0] || 'Customer').slice(0, 80);
      await setDoc(doc(db, 'users', user.uid), {
        uid: user.uid,
        displayName,
        planId: 'free',
        quotaProjects: 1,
        quotaCpuCores: 0.25,
        quotaMemoryMb: 256,
        quotaStorageMb: 512,
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    const privSnap = await getDoc(doc(db, 'users', user.uid, 'private', 'account'));
    if (!privSnap.exists() && user.email) {
      await setDoc(doc(db, 'users', user.uid, 'private', 'account'), {
        uid: user.uid,
        email: user.email,
        createdAt: serverTimestamp(),
      });
    }
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore profile sync warning:', message);
    if (message.toLowerCase().includes('permission')) {
      handleFirestoreError(error, OperationType.WRITE, `${profilePath} | ${privatePath}`);
    }
    return { ok: false, error: message };
  }
}

export async function listOwnedProjectIdsFromFirestore(uid: string): Promise<string[]> {
  try {
    const q = query(collection(db, 'projects'), where('ownerId', '==', uid), limit(50));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.id);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'projects');
  }
}

export async function syncProjectToFirestore(project: ProjectSummary, isNew: boolean): Promise<SyncResult> {
  try {
    if (isNew) {
      await setDoc(doc(db, 'projects', project.id), {
        id: project.id,
        ownerId: project.ownerId,
        name: project.name.slice(0, 64),
        description: project.description.slice(0, 280),
        sourceType: project.sourceType,
        repoUrl: project.repoUrl.slice(0, 256),
        branch: project.branch.slice(0, 64),
        startupCommand: project.startupCommand.slice(0, 160),
        hasRequirements: project.hasRequirements,
        status: 'draft',
        planId: project.planId,
        cpuLimitCores: project.cpuLimitCores,
        memoryLimitMb: project.memoryLimitMb,
        storageLimitMb: project.storageLimitMb,
        autoRestart: project.autoRestart,
        healthCheckIntervalSec: project.healthCheckIntervalSec,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'projects', project.id), {
        name: project.name.slice(0, 64),
        description: project.description.slice(0, 280),
        sourceType: project.sourceType,
        repoUrl: project.repoUrl.slice(0, 256),
        branch: project.branch.slice(0, 64),
        startupCommand: project.startupCommand.slice(0, 160),
        hasRequirements: project.hasRequirements,
        status: project.status,
        autoRestart: project.autoRestart,
        healthCheckIntervalSec: project.healthCheckIntervalSec,
        updatedAt: serverTimestamp(),
      });
    }
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore project sync failed:', message);
    return { ok: false, error: message };
  }
}

export async function removeProjectFromFirestore(projectId: string): Promise<SyncResult> {
  try {
    await deleteDoc(doc(db, 'projects', projectId));
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore project delete failed:', message);
    return { ok: false, error: message };
  }
}

export async function recordDeploymentInFirestore(job: DeploymentJob): Promise<SyncResult> {
  try {
    await setDoc(doc(db, 'projects', job.projectId, 'deployments', job.id), {
      id: job.id,
      projectId: job.projectId,
      ownerId: job.ownerId,
      action:
        job.action === 'start' || job.action === 'stop' || job.action === 'restart' || job.action === 'redeploy'
          ? job.action
          : 'deploy',
      status: job.status === 'cancelled' || job.status === 'claimed' ? 'queued' : job.status,
      startupCommand: job.startupCommand.slice(0, 160),
      summary: job.summary.slice(0, 240),
      createdAt: serverTimestamp(),
    });
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore deployment record failed:', message);
    return { ok: false, error: message };
  }
}

export async function syncEnvMetaToFirestore(
  projectId: string,
  ownerId: string,
  meta: EnvKeyMeta,
): Promise<SyncResult> {
  try {
    await setDoc(doc(db, 'projects', projectId, 'envMeta', meta.keyName), {
      keyName: meta.keyName,
      ownerId,
      fingerprint: meta.fingerprint,
      isSecret: meta.isSecret,
      updatedAt: serverTimestamp(),
    });
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore envMeta sync failed:', message);
    return { ok: false, error: message };
  }
}

export async function deleteEnvMetaFromFirestore(projectId: string, keyName: string): Promise<SyncResult> {
  try {
    await deleteDoc(doc(db, 'projects', projectId, 'envMeta', keyName));
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore envMeta delete failed:', message);
    return { ok: false, error: message };
  }
}

export async function syncBillingOrderToFirestore(order: BillingOrder): Promise<SyncResult> {
  try {
    await setDoc(doc(db, 'billingOrders', order.id), {
      id: order.id,
      ownerId: order.ownerId,
      planId: order.planId,
      amountInr: order.amountInr,
      currency: 'INR',
      paymentGateway: 'razorpay',
      status: 'pending_admin_activation',
      notes: order.notes.slice(0, 280),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { ok: true };
  } catch (error) {
    const message = formatError(error);
    console.warn('Firestore billing order sync failed:', message);
    return { ok: false, error: message };
  }
}
