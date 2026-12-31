import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { ControlPlaneStore } from '../server/store.ts';
import { setTokenVerifierForTest } from '../server/auth.ts';
import { drainChildOutput } from '../server/hostInfo.ts';

const OWNER_EMAIL = 'owner@example.invalid';

const TOKENS: Record<string, { uid: string; email: string; email_verified: boolean }> = {
  alice: { uid: 'uid_alice', email: 'alice@example.com', email_verified: true },
  bob: { uid: 'uid_bob', email: 'bob@example.com', email_verified: true },
  spoof_owner: { uid: 'uid_spoof', email: OWNER_EMAIL, email_verified: false },
  owner: { uid: 'uid_owner', email: OWNER_EMAIL, email_verified: true },
  second_uid_same_email: { uid: 'uid_hijacker', email: OWNER_EMAIL, email_verified: true },
};

describe('Control Plane API Integration & Single-Owner Security Lifecycle', () => {
  let tmpDir: string;
  let store: ControlPlaneStore;
  let app: ReturnType<typeof createApp>['app'];
  const originalOwnerEnv = process.env.PLATFORM_OWNER_EMAIL;

  beforeEach(() => {
    process.env.PLATFORM_OWNER_EMAIL = OWNER_EMAIL;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svps-api-test-'));
    store = new ControlPlaneStore(tmpDir);
    setTokenVerifierForTest(async (token: string) => {
      const user = TOKENS[token];
      if (!user) throw new Error('Invalid token');
      return user;
    });
    app = createApp({ store, disableRateLimit: true }).app;
  });

  afterEach(() => {
    setTokenVerifierForTest(null);
    if (originalOwnerEnv === undefined) {
      delete process.env.PLATFORM_OWNER_EMAIL;
    } else {
      process.env.PLATFORM_OWNER_EMAIL = originalOwnerEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes truthful /api/health and /api/plans without leaking secrets or owner email', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    expect(health.body.infrastructure.onlineWorkerCount).toBe(0);
    expect(health.body.infrastructure.livePaymentsEnabled).toBe(false);
    expect(health.body.infrastructure.ownerConfigured).toBe(true);
    expect(health.body.infrastructure.ownerBound).toBe(false);
    expect(JSON.stringify(health.body)).not.toContain(OWNER_EMAIL);

    const plans = await request(app).get('/api/plans');
    expect(plans.status).toBe(200);
    expect(plans.body.currency).toBe('INR');
    expect(plans.body.plans.length).toBeGreaterThanOrEqual(4);
  });

  it('fails closed when PLATFORM_OWNER_EMAIL is unset or contains multiple emails', async () => {
    delete process.env.PLATFORM_OWNER_EMAIL;
    expect((await request(app).get('/api/health')).body.infrastructure.ownerConfigured).toBe(false);
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer owner')).status).toBe(403);

    // Multi-email lists MUST be rejected (single-owner invariant)
    process.env.PLATFORM_OWNER_EMAIL = `${OWNER_EMAIL},alice@example.com`;
    expect((await request(app).get('/api/health')).body.infrastructure.ownerConfigured).toBe(false);
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer owner')).status).toBe(403);
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer alice')).status).toBe(403);
  });

  it('enforces single Platform Owner UID binding, blocks unverified spoofing, and audits denials', async () => {
    expect((await request(app).get('/api/projects')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer alice')).body.role).toBe('customer');
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer spoof_owner')).body.role).toBe('customer');

    // No public owner registration endpoint
    expect((await request(app).post('/api/owner/register').send({ email: 'alice@example.com' })).status).toBe(404);

    // Unverified email spoofing and regular customer denied + audited
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer alice')).status).toBe(403);
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer spoof_owner')).status).toBe(403);
    expect(store.getState().auditLogs.some((a) => a.action === 'auth.owner_denied')).toBe(true);

    // First verified owner sign-in binds the single owner UID
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer owner')).body.role).toBe('owner');
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer owner')).status).toBe(200);
    expect(store.getState().platformOwner.boundUid).toBe('uid_owner');

    // A SECOND UID even with the same verified email is permanently denied!
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer second_uid_same_email')).body.role).toBe('customer');
    expect((await request(app).get('/api/admin/overview').set('Authorization', 'Bearer second_uid_same_email')).status).toBe(403);
  });

  it('enforces strict cross-customer isolation for projects, deployments, logs, secrets, and billing', async () => {
    const createRes = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({
        name: 'Alice Bot',
        startupCommand: 'python3 bot.py',
        // Attempt self-promotion / quota override fields (must be ignored by server)
        planId: 'enterprise',
        ownerId: 'uid_owner',
        role: 'owner',
        isAdmin: true,
      });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.project.id;
    expect(createRes.body.project.ownerId).toBe('uid_alice');
    expect(createRes.body.project.planId).toBe('free');

    // Bob cannot read, modify, delete, deploy, view deployments, view logs, or touch secrets
    expect((await request(app).get(`/api/projects/${projectId}`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).patch(`/api/projects/${projectId}`).set('Authorization', 'Bearer bob').send({ name: 'Hacked' })).status).toBe(403);
    expect((await request(app).delete(`/api/projects/${projectId}`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).get(`/api/projects/${projectId}/secrets`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).get(`/api/projects/${projectId}/deployments`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).get(`/api/projects/${projectId}/logs`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/projects/${projectId}/deploy`)
          .set('Authorization', 'Bearer bob')
          .send({ action: 'deploy' })
      ).status,
    ).toBe(403);

    // Billing order isolation between Alice and Bob
    const orderRes = await request(app)
      .post('/api/billing/orders')
      .set('Authorization', 'Bearer alice')
      .send({ planId: 'starter', notes: 'Private note' });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.order.id;

    expect((await request(app).get(`/api/billing/orders/${orderId}`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).post(`/api/billing/orders/${orderId}/cancel`).set('Authorization', 'Bearer bob')).status).toBe(403);
    expect((await request(app).get(`/api/billing/orders/${orderId}`).set('Authorization', 'Bearer alice')).status).toBe(200);
  });

  it('never leaks saved secrets, never fakes deployment without worker, and executes full worker lifecycle', async () => {
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Echo Bot', startupCommand: 'python3 bot.py' });
    expect(created.status).toBe(201);
    const projectId = created.body.project.id;

    const fileRes = await request(app)
      .post(`/api/projects/${projectId}/files`)
      .set('Authorization', 'Bearer alice')
      .send({ filename: 'bot.py', content: 'print("hello", flush=True)\n' });
    expect(fileRes.status).toBe(200);

    const secretValue = 'TOP_SECRET_VALUE_98765';
    const secSave = await request(app)
      .put(`/api/projects/${projectId}/secrets`)
      .set('Authorization', 'Bearer alice')
      .send({ keyName: 'API_KEY', value: secretValue, isSecret: true });
    expect(secSave.status).toBe(200);
    expect(JSON.stringify(secSave.body)).not.toContain(secretValue);

    const secList = await request(app)
      .get(`/api/projects/${projectId}/secrets`)
      .set('Authorization', 'Bearer alice');
    expect(secList.status).toBe(200);
    expect(JSON.stringify(secList.body)).not.toContain(secretValue);
    expect(secList.body.keys[0].keyName).toBe('API_KEY');
    expect(secList.body.keys[0].readable).toBe(true);

    const deployNoWorker = await request(app)
      .post(`/api/projects/${projectId}/deploy`)
      .set('Authorization', 'Bearer alice')
      .send({ action: 'deploy' });
    expect(deployNoWorker.status).toBe(202);
    expect(deployNoWorker.body.project.status).toBe('awaiting_worker');
    expect(deployNoWorker.body.onlineWorkers).toBe(0);

    const workerReg = await request(app)
      .post('/api/admin/workers')
      .set('Authorization', 'Bearer owner')
      .send({ name: 'test-worker-01', region: 'in-mumbai-1' });
    expect(workerReg.status).toBe(201);
    const workerId = workerReg.body.worker.id;
    const workerToken = workerReg.body.oneTimeToken;

    expect(
      (
        await request(app)
          .post('/api/workers/heartbeat')
          .set('X-Worker-Id', workerId)
          .set('Authorization', 'Bearer wrong')
          .send({ executionMode: 'local-subprocess', dockerAvailable: false })
      ).status,
    ).toBe(401);

    const hb = await request(app)
      .post('/api/workers/heartbeat')
      .set('X-Worker-Id', workerId)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ executionMode: 'local-subprocess', dockerAvailable: false, hostname: 'node-1', cpuCores: 2, memoryTotalMb: 2048, memoryFreeMb: 1024, activeProjects: 0 });
    expect(hb.status).toBe(200);

    const claim = await request(app)
      .post('/api/workers/jobs/claim')
      .set('X-Worker-Id', workerId)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({});
    expect(claim.status).toBe(200);
    expect(claim.body.job.projectId).toBe(projectId);
    expect(claim.body.job.envVars.API_KEY).toBe(secretValue);

    const jobId = claim.body.job.id;
    await request(app)
      .post(`/api/workers/jobs/${jobId}/logs`)
      .set('X-Worker-Id', workerId)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({
        projectId,
        lines: [{ stream: 'stdout', message: `Leaked accidentally ${secretValue}` }],
      });

    await request(app)
      .post(`/api/workers/jobs/${jobId}/status`)
      .set('X-Worker-Id', workerId)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ status: 'running', summary: 'PID 4321 active', pid: 4321, healthOk: true });

    await request(app)
      .post(`/api/workers/projects/${projectId}/metrics`)
      .set('X-Worker-Id', workerId)
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ cpuPercent: 1.5, memoryMb: 18.4, storageMb: 0.12, uptimeSec: 12, healthy: true });

    const logsRes = await request(app)
      .get(`/api/projects/${projectId}/logs`)
      .set('Authorization', 'Bearer alice');
    expect(logsRes.status).toBe(200);
    expect(JSON.stringify(logsRes.body)).not.toContain(secretValue);
    expect(JSON.stringify(logsRes.body)).toContain('[REDACTED_SECRET]');

    const afterProj = await request(app)
      .get(`/api/projects/${projectId}`)
      .set('Authorization', 'Bearer alice');
    expect(afterProj.body.project.status).toBe('running');
    expect(afterProj.body.project.pid).toBe(4321);
    expect(afterProj.body.project.latestMetrics.memoryMb).toBe(18.4);
  });

  it('prevents fake billing activation without Razorpay env credentials', async () => {
    const order = await request(app)
      .post('/api/billing/orders')
      .set('Authorization', 'Bearer alice')
      .send({ planId: 'starter', notes: 'Upgrade inquiry' });
    expect(order.status).toBe(201);
    expect(order.body.order.status).toBe('pending_admin_activation');
    expect(order.body.order.currency).toBe('INR');
    expect(order.body.order.amountInr).toBe(199);

    const enableLive = await request(app)
      .patch('/api/admin/billing/config')
      .set('Authorization', 'Bearer owner')
      .send({ livePaymentsEnabled: true, adminApprovalRequired: true });
    expect(enableLive.status).toBe(400);
  });

  it('enforces FIFO queue ordering, worker affinity on stop, and blocks cross-worker tampering', async () => {
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Worker Isolated Bot', startupCommand: 'python3 bot.py' });
    const projectId = created.body.project.id;

    await request(app)
      .post(`/api/projects/${projectId}/files`)
      .set('Authorization', 'Bearer alice')
      .send({ filename: 'bot.py', content: 'import time\ntime.sleep(30)\n' });

    const wA = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wA', region: 'in-mumbai-1' });
    const wB = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wB', region: 'in-mumbai-1' });

    const hbPayload = { executionMode: 'local-subprocess', dockerAvailable: false, hostname: 'h1', cpuCores: 2, memoryTotalMb: 1024, memoryFreeMb: 512, activeProjects: 0 };
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send(hbPayload);
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wB.body.worker.id).set('Authorization', `Bearer ${wB.body.oneTimeToken}`).send(hbPayload);

    const dep1 = await request(app).post(`/api/projects/${projectId}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'deploy' });
    const dep2 = await request(app).post(`/api/projects/${projectId}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'stop' });

    const claim1 = await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({});
    expect(claim1.body.job.id).toBe(dep1.body.job.id);
    expect(claim1.body.job.action).toBe('deploy');

    const claimB = await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wB.body.worker.id).set('Authorization', `Bearer ${wB.body.oneTimeToken}`).send({});
    expect(claimB.body.job).toBeNull();

    expect(
      (
        await request(app)
          .post(`/api/workers/jobs/${dep1.body.job.id}/status`)
          .set('X-Worker-Id', wB.body.worker.id)
          .set('Authorization', `Bearer ${wB.body.oneTimeToken}`)
          .send({ status: 'running', summary: 'spoofed' })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/api/workers/jobs/${dep1.body.job.id}/logs`)
          .set('X-Worker-Id', wB.body.worker.id)
          .set('Authorization', `Bearer ${wB.body.oneTimeToken}`)
          .send({ projectId, lines: [{ stream: 'stdout', message: 'spoof' }] })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/api/workers/projects/${projectId}/metrics`)
          .set('X-Worker-Id', wB.body.worker.id)
          .set('Authorization', `Bearer ${wB.body.oneTimeToken}`)
          .send({ cpuPercent: 99, memoryMb: 99, storageMb: 1, uptimeSec: 5, healthy: true })
      ).status,
    ).toBe(403);

    const claim2 = await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({});
    expect(claim2.body.job.id).toBe(dep2.body.job.id);
    expect(claim2.body.job.action).toBe('stop');
  });

  it('rejects inline file writes exceeding project storage quota', async () => {
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Quota Bot', startupCommand: 'python3 bot.py' });
    const projectId = created.body.project.id;
    store.getState().projects[projectId].storageLimitMb = 0.0001;
    store.save();

    const oversized = await request(app)
      .post(`/api/projects/${projectId}/files`)
      .set('Authorization', 'Bearer alice')
      .send({ filename: 'big.txt', content: 'x'.repeat(2048) });
    expect(oversized.status).toBe(413);
  });

  it('blocks customers from ALL owner APIs and audits every denied attempt', async () => {
    const ownerRoutes: Array<{ method: 'get' | 'post' | 'patch' | 'delete'; path: string; body?: object }> = [
      { method: 'get', path: '/api/admin/overview' },
      { method: 'get', path: '/api/admin/users' },
      { method: 'patch', path: '/api/admin/users/uid_alice', body: { planId: 'enterprise' } },
      { method: 'get', path: '/api/admin/projects' },
      { method: 'patch', path: '/api/admin/projects/bot_any', body: { memoryLimitMb: 4096 } },
      { method: 'post', path: '/api/admin/projects/bot_any/stop' },
      { method: 'get', path: '/api/admin/workers' },
      { method: 'post', path: '/api/admin/workers', body: { name: 'rogue', region: 'in-1' } },
      { method: 'get', path: '/api/admin/jobs' },
      { method: 'get', path: '/api/admin/plans' },
      { method: 'patch', path: '/api/admin/plans/starter', body: { priceInr: 1 } },
      { method: 'get', path: '/api/admin/billing/orders' },
      { method: 'patch', path: '/api/admin/billing/config', body: { livePaymentsEnabled: true, adminApprovalRequired: false } },
      { method: 'get', path: '/api/admin/audit-logs' },
    ];

    for (const route of ownerRoutes) {
      const res = await request(app)[route.method](route.path).set('Authorization', 'Bearer alice').send(route.body);
      expect(res.status, `${route.method.toUpperCase()} ${route.path}`).toBe(403);
    }

    const deniedAudits = store.getState().auditLogs.filter((a) => a.action === 'auth.owner_denied');
    expect(deniedAudits.length).toBeGreaterThanOrEqual(ownerRoutes.length);
  });

  it('allows verified owner to manage users, projects, plans, and enforce account suspension', async () => {
    // Customer creates a project and an INR upgrade order
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Alice Owner Audit Bot', startupCommand: 'python3 bot.py' });
    expect(created.status).toBe(201);
    const projectId = created.body.project.id;

    const orderRes = await request(app)
      .post('/api/billing/orders')
      .set('Authorization', 'Bearer alice')
      .send({ planId: 'starter' });
    expect(orderRes.status).toBe(201);

    // Owner binds and loads all management screens
    const usersRes = await request(app).get('/api/admin/users').set('Authorization', 'Bearer owner');
    expect(usersRes.status).toBe(200);
    expect(usersRes.body.users.some((u: { uid: string }) => u.uid === 'uid_alice')).toBe(true);
    expect(usersRes.body.users.some((u: { uid: string; isPlatformOwner: boolean }) => u.uid === 'uid_owner' && u.isPlatformOwner)).toBe(true);

    // Owner cannot suspend themselves
    expect(
      (
        await request(app)
          .patch('/api/admin/users/uid_owner')
          .set('Authorization', 'Bearer owner')
          .send({ status: 'suspended' })
      ).status,
    ).toBe(400);

    // Owner activates Alice's INR order -> updates her real server-side plan & quotas
    const activateRes = await request(app)
      .patch(`/api/admin/billing/orders/${orderRes.body.order.id}`)
      .set('Authorization', 'Bearer owner')
      .send({ status: 'activated' });
    expect(activateRes.status).toBe(200);
    expect(store.getState().users.uid_alice.planId).toBe('starter');
    expect(store.getState().users.uid_alice.quotaProjects).toBe(3);

    // Owner edits project limits and queues emergency stop
    const projectsRes = await request(app).get('/api/admin/projects').set('Authorization', 'Bearer owner');
    expect(projectsRes.status).toBe(200);
    expect(projectsRes.body.projects.some((p: { id: string }) => p.id === projectId)).toBe(true);

    const limitRes = await request(app)
      .patch(`/api/admin/projects/${projectId}`)
      .set('Authorization', 'Bearer owner')
      .send({ memoryLimitMb: 768, cpuLimitCores: 0.75, autoRestart: false });
    expect(limitRes.status).toBe(200);
    expect(limitRes.body.project.memoryLimitMb).toBe(768);
    expect(limitRes.body.project.autoRestart).toBe(false);

    const stopRes = await request(app)
      .post(`/api/admin/projects/${projectId}/stop`)
      .set('Authorization', 'Bearer owner');
    expect(stopRes.status).toBe(202);
    expect(stopRes.body.job.action).toBe('stop');

    // Owner edits plan pricing/quotas; Free plan stays INR 0
    expect(
      (
        await request(app)
          .patch('/api/admin/plans/free')
          .set('Authorization', 'Bearer owner')
          .send({ priceInr: 99 })
      ).status,
    ).toBe(400);

    const planUpdate = await request(app)
      .patch('/api/admin/plans/starter')
      .set('Authorization', 'Bearer owner')
      .send({ priceInr: 249, maxProjects: 4 });
    expect(planUpdate.status).toBe(200);

    const publicPlans = await request(app).get('/api/plans');
    expect(publicPlans.body.plans.find((p: { id: string }) => p.id === 'starter').priceInr).toBe(249);

    // Persisted across a fresh ControlPlaneStore reload
    const reloadedStore = new ControlPlaneStore(tmpDir);
    expect(reloadedStore.getPlanById('starter').priceInr).toBe(249);
    expect(reloadedStore.getPlanById('starter').maxProjects).toBe(4);
    expect(reloadedStore.getState().users.uid_alice.planId).toBe('starter');

    // Owner suspends Alice -> Alice cannot create new projects or deploy
    const suspendRes = await request(app)
      .patch('/api/admin/users/uid_alice')
      .set('Authorization', 'Bearer owner')
      .send({ status: 'suspended' });
    expect(suspendRes.status).toBe(200);

    expect(
      (
        await request(app)
          .post('/api/projects')
          .set('Authorization', 'Bearer alice')
          .send({ name: 'Blocked Bot', startupCommand: 'python3 bot.py' })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/api/projects/${projectId}/deploy`)
          .set('Authorization', 'Bearer alice')
          .send({ action: 'deploy' })
      ).status,
    ).toBe(403);

    // All privileged actions audited
    const actions = new Set(store.getState().auditLogs.map((a) => a.action));
    expect(actions.has('user.update')).toBe(true);
    expect(actions.has('project.owner_update')).toBe(true);
    expect(actions.has('project.owner_stop')).toBe(true);
    expect(actions.has('plan.update')).toBe(true);
    expect(actions.has('billing.order_activated')).toBe(true);
  });

  it('audits invalid worker auth, order cancellations, cross-worker denials, and supports server-side audit filtering', async () => {
    // 1. Invalid worker auth attempt returns 401 and audits without leaking token
    const badToken = 'svps_wkr_SUPER_FAKE_BAD_TOKEN_XYZ';
    const badWorkerRes = await request(app)
      .post('/api/workers/heartbeat')
      .set('X-Worker-Id', 'wkr_unknown')
      .set('Authorization', `Bearer ${badToken}`)
      .send({});
    expect(badWorkerRes.status).toBe(401);

    const workerDeniedLogs = await request(app)
      .get('/api/admin/audit-logs?resourceType=worker&actorRole=worker&q=auth.worker_denied')
      .set('Authorization', 'Bearer owner');
    expect(workerDeniedLogs.status).toBe(200);
    expect(workerDeniedLogs.body.filteredCount).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(workerDeniedLogs.body.logs)).not.toContain(badToken);

    // 2. Customer order cancellation is audited
    const ord = await request(app)
      .post('/api/billing/orders')
      .set('Authorization', 'Bearer alice')
      .send({ planId: 'pro' });
    expect(ord.status).toBe(201);
    const cancelRes = await request(app)
      .post(`/api/billing/orders/${ord.body.order.id}/cancel`)
      .set('Authorization', 'Bearer alice');
    expect(cancelRes.status).toBe(200);

    const cancelAudit = await request(app)
      .get('/api/admin/audit-logs?resourceType=billing&q=billing.order_cancelled')
      .set('Authorization', 'Bearer owner');
    expect(cancelAudit.status).toBe(200);
    expect(cancelAudit.body.filteredCount).toBe(1);

    // 3. Cross-worker denial is audited
    const wA = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wA', region: 'in-1' });
    const wB = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wB', region: 'in-1' });
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({ executionMode: 'local-subprocess', dockerAvailable: false });
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wB.body.worker.id).set('Authorization', `Bearer ${wB.body.oneTimeToken}`).send({ executionMode: 'local-subprocess', dockerAvailable: false });

    const proj = await request(app).post('/api/projects').set('Authorization', 'Bearer alice').send({ name: 'Cross Audit Bot', startupCommand: 'python3 bot.py' });
    const pid = proj.body.project.id;
    await request(app).post(`/api/projects/${pid}/files`).set('Authorization', 'Bearer alice').send({ filename: 'bot.py', content: 'print("ok")' });
    const dep = await request(app).post(`/api/projects/${pid}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'deploy' });
    await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({});

    const spoofRes = await request(app)
      .post(`/api/workers/jobs/${dep.body.job.id}/status`)
      .set('X-Worker-Id', wB.body.worker.id)
      .set('Authorization', `Bearer ${wB.body.oneTimeToken}`)
      .send({ status: 'running', summary: 'spoofed' });
    expect(spoofRes.status).toBe(403);

    const crossAudit = await request(app)
      .get('/api/admin/audit-logs?actorRole=worker&q=auth.worker_cross_node_denied')
      .set('Authorization', 'Bearer owner');
    expect(crossAudit.status).toBe(200);
    expect(crossAudit.body.filteredCount).toBeGreaterThanOrEqual(1);
    expect(crossAudit.body.totalCount).toBeGreaterThanOrEqual(crossAudit.body.filteredCount);

    // 4. Customers are denied audit-logs even with query filters
    expect(
      (
        await request(app)
          .get('/api/admin/audit-logs?limit=1')
          .set('Authorization', 'Bearer alice')
      ).status,
    ).toBe(403);
  });

  it('drains child stdout/stderr without blocking OS pipes, bounds buffer, and redacts tokens', async () => {
    const secretVal = 'WKR_SECRET_DRAIN_TEST_999';
    const fakeTgToken = '987654321:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    const pyScript = [
      'import sys',
      `secret = "${secretVal}"`,
      `tok = "${fakeTgToken}"`,
      'for i in range(180):',
      '    sys.stdout.write(f"OUT {i} {secret} " + ("x" * 700) + "\\n")',
      'sys.stderr.write(f"ERR token={tok}\\n")',
      'sys.stdout.flush()',
      'sys.stderr.flush()',
    ].join('\n');

    const child = spawn('python3', ['-c', pyScript], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const buf = drainChildOutput(child, [secretVal], { maxLines: 25 });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Child process blocked on undrained stdout/stderr pipe'));
      }, 5000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(buf.length).toBeLessThanOrEqual(25);
    const joined = buf.join('\n');
    expect(joined).toContain('[stdout]');
    expect(joined).toContain('[stderr]');
    expect(joined).not.toContain(secretVal);
    expect(joined).not.toContain(fakeTgToken);
    expect(joined).toContain('[REDACTED_SECRET]');
    expect(joined).toContain('[REDACTED_BOT_TOKEN]');
  });

  it('recovers stale claimed jobs from offline workers and fails jobs after max attempts', async () => {
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Stale Recovery Bot', startupCommand: 'python3 bot.py' });
    const projectId = created.body.project.id;
    await request(app)
      .post(`/api/projects/${projectId}/files`)
      .set('Authorization', 'Bearer alice')
      .send({ filename: 'bot.py', content: 'print("ok")\n' });

    const wA = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wA', region: 'in-1' });
    const wB = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wB', region: 'in-1' });
    const hb = { executionMode: 'local-subprocess', dockerAvailable: false, hostname: 'h', cpuCores: 2, memoryTotalMb: 1024, memoryFreeMb: 512, activeProjects: 0 };
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send(hb);
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wB.body.worker.id).set('Authorization', `Bearer ${wB.body.oneTimeToken}`).send(hb);

    const dep = await request(app).post(`/api/projects/${projectId}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'deploy' });
    const jobId = dep.body.job.id;

    // Worker A claims job (attempt 1)
    const claimA = await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({});
    expect(claimA.body.job.id).toBe(jobId);
    expect(store.getState().jobs.find((j) => j.id === jobId)?.attempts).toBe(1);

    // Online worker's freshly claimed job must NOT be recovered
    expect(store.recoverStaleClaimedJobs(90_000, 3).requeuedJobIds).toEqual([]);

    // Make worker A offline (>30s) and job stale (>90s)
    store.getState().workers[wA.body.worker.id].lastHeartbeatAt = new Date(Date.now() - 120_000).toISOString();
    const jobRecord = store.getState().jobs.find((j) => j.id === jobId)!;
    jobRecord.updatedAt = new Date(Date.now() - 120_000).toISOString();
    store.save();

    // Worker B claims — triggers stale recovery and immediately claims attempt 2
    const claimB = await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wB.body.worker.id).set('Authorization', `Bearer ${wB.body.oneTimeToken}`).send({});
    expect(claimB.status).toBe(200);
    expect(claimB.body.job.id).toBe(jobId);
    expect(jobRecord.attempts).toBe(2);
    expect(store.getState().auditLogs.some((a) => a.action === 'deployment.stale_job_recovered')).toBe(true);

    // Exhaust max attempts (3) and confirm recovery marks job and project failed
    store.getState().workers[wB.body.worker.id].lastHeartbeatAt = new Date(Date.now() - 120_000).toISOString();
    jobRecord.attempts = 3;
    jobRecord.updatedAt = new Date(Date.now() - 120_000).toISOString();
    store.save();

    const exhausted = store.recoverStaleClaimedJobs(90_000, 3);
    expect(exhausted.failedJobIds).toEqual([jobId]);
    expect(jobRecord.status).toBe('failed');
    expect(store.getState().projects[projectId].status).toBe('failed');
  });

  it('reconciles worker state after restart: re-queues missing running bots and stops invalid/stopped ones', async () => {
    expect((await request(app).post('/api/workers/reconcile').send({ activeProjectIds: [] })).status).toBe(401);

    const aliceAcct = store.upsertAccount('uid_alice', 'alice@example.com');
    aliceAcct.quotaProjects = 3;
    store.save();

    const pMissing = await request(app).post('/api/projects').set('Authorization', 'Bearer alice').send({ name: 'Missing Bot', startupCommand: 'python3 bot.py', autoRestart: true });
    const pStopped = await request(app).post('/api/projects').set('Authorization', 'Bearer alice').send({ name: 'Stopped Bot', startupCommand: 'python3 bot.py' });
    const pForeign = await request(app).post('/api/projects').set('Authorization', 'Bearer bob').send({ name: 'Foreign Bot', startupCommand: 'python3 bot.py' });
    expect(pMissing.status).toBe(201);
    expect(pStopped.status).toBe(201);
    expect(pForeign.status).toBe(201);

    const wA = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wA', region: 'in-1' });
    const wB = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wB', region: 'in-1' });
    const hb = { executionMode: 'local-subprocess', dockerAvailable: false, hostname: 'h', cpuCores: 2, memoryTotalMb: 1024, memoryFreeMb: 512, activeProjects: 0 };
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send(hb);

    const state = store.getState();
    state.projects[pMissing.body.project.id].assignedWorkerId = wA.body.worker.id;
    state.projects[pMissing.body.project.id].status = 'running';
    state.projects[pStopped.body.project.id].assignedWorkerId = wA.body.worker.id;
    state.projects[pStopped.body.project.id].status = 'stopped';
    state.projects[pForeign.body.project.id].assignedWorkerId = wB.body.worker.id;
    state.projects[pForeign.body.project.id].status = 'running';
    store.save();

    const rec = await request(app)
      .post('/api/workers/reconcile')
      .set('X-Worker-Id', wA.body.worker.id)
      .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
      .send({ activeProjectIds: [pStopped.body.project.id, pForeign.body.project.id, 'proj_deleted'] });

    expect(rec.status).toBe(200);
    expect(rec.body.ok).toBe(true);
    expect(rec.body.missingProjects).toEqual([pMissing.body.project.id]);
    expect(rec.body.requeuedJobIds.length).toBe(1);
    expect(new Set(rec.body.stopProjectIds)).toEqual(new Set([pStopped.body.project.id, pForeign.body.project.id, 'proj_deleted']));

    const queuedJob = store.getState().jobs.find((j) => j.id === rec.body.requeuedJobIds[0]);
    expect(queuedJob?.action).toBe('start');
    expect(queuedJob?.status).toBe('queued');
    expect(store.getState().projects[pMissing.body.project.id].status).toBe('queued');
    expect(store.getState().auditLogs.some((a) => a.action === 'deployment.worker_reconcile_requeue')).toBe(true);
  });

  it('prevents stale lease hijacking, recovers stuck building jobs, cancels superseded deploys, rejects _data ID, and avoids duplicate reconcile jobs', async () => {
    // 1. Reserved _data project ID rejected
    expect(
      (
        await request(app)
          .post('/api/projects')
          .set('Authorization', 'Bearer alice')
          .send({ id: '_data', name: 'Reserved Collision Bot', startupCommand: 'python3 bot.py' })
      ).status,
    ).toBe(400);

    // 2. Setup worker A & project
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', 'Bearer alice')
      .send({ name: 'Lease Guard Bot', startupCommand: 'python3 bot.py', autoRestart: true });
    const projectId = created.body.project.id;
    await request(app)
      .post(`/api/projects/${projectId}/files`)
      .set('Authorization', 'Bearer alice')
      .send({ filename: 'bot.py', content: 'print("ok")\n' });
    const wA = await request(app).post('/api/admin/workers').set('Authorization', 'Bearer owner').send({ name: 'wA', region: 'in-1' });
    const hb = { executionMode: 'local-subprocess', dockerAvailable: false, hostname: 'h', cpuCores: 2, memoryTotalMb: 1024, memoryFreeMb: 512, activeProjects: 0 };
    await request(app).post('/api/workers/heartbeat').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send(hb);

    const dep = await request(app).post(`/api/projects/${projectId}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'deploy' });
    const jobId = dep.body.job.id;
    await request(app).post('/api/workers/jobs/claim').set('X-Worker-Id', wA.body.worker.id).set('Authorization', `Bearer ${wA.body.oneTimeToken}`).send({});

    // Move job to 'building' and simulate worker going offline past stale window
    await request(app)
      .post(`/api/workers/jobs/${jobId}/status`)
      .set('X-Worker-Id', wA.body.worker.id)
      .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
      .send({ status: 'building', summary: 'Building workspace' });

    // 3. Reconcile must NOT queue a duplicate start job while a 'building' job is active
    const state = store.getState();
    state.projects[projectId].status = 'running';
    state.projects[projectId].assignedWorkerId = wA.body.worker.id;
    store.save();
    const recWhileBuilding = await request(app)
      .post('/api/workers/reconcile')
      .set('X-Worker-Id', wA.body.worker.id)
      .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
      .send({ activeProjectIds: [] });
    expect(recWhileBuilding.status).toBe(200);
    expect(recWhileBuilding.body.requeuedJobIds).toEqual([]);

    // 4. Stale 'building' job from offline worker IS recovered (re-queued)
    state.workers[wA.body.worker.id].lastHeartbeatAt = new Date(Date.now() - 120_000).toISOString();
    const jobRec = state.jobs.find((j) => j.id === jobId)!;
    jobRec.updatedAt = new Date(Date.now() - 120_000).toISOString();
    store.save();
    expect(store.recoverStaleClaimedJobs(90_000, 3).requeuedJobIds).toEqual([jobId]);
    expect(jobRec.status).toBe('queued');
    expect(jobRec.workerId).toBeNull();

    // 5. Reconnected old worker cannot hijack a re-queued/unleased job via /status or /logs (409)
    expect(
      (
        await request(app)
          .post(`/api/workers/jobs/${jobId}/status`)
          .set('X-Worker-Id', wA.body.worker.id)
          .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
          .send({ status: 'running', summary: 'stale hijack' })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post(`/api/workers/jobs/${jobId}/logs`)
          .set('X-Worker-Id', wA.body.worker.id)
          .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
          .send({ projectId, lines: [{ stream: 'stdout', message: 'stale log' }] })
      ).status,
    ).toBe(409);

    // 6. Stale deploy superseded by a newer stop job is cancelled instead of re-queued
    jobRec.status = 'starting';
    jobRec.workerId = wA.body.worker.id;
    jobRec.updatedAt = new Date(Date.now() - 120_000).toISOString();
    await request(app).post(`/api/projects/${projectId}/deploy`).set('Authorization', 'Bearer alice').send({ action: 'stop' });
    store.recoverStaleClaimedJobs(90_000, 3);
    expect(jobRec.status).toBe('cancelled');

    // 7. Reconcile stops projects marked 'failed' on the control plane
    state.projects[projectId].status = 'failed';
    store.save();
    const recFailed = await request(app)
      .post('/api/workers/reconcile')
      .set('X-Worker-Id', wA.body.worker.id)
      .set('Authorization', `Bearer ${wA.body.oneTimeToken}`)
      .send({ activeProjectIds: [projectId] });
    expect(recFailed.body.stopProjectIds).toEqual([projectId]);
  });

  it('enforces read-only fail-closed VisiHost integration, blocks customers, rejects ptlc_ keys and SSRF URLs, and never leaks secrets', async () => {
    const vhKeys = [
      'VISIHOST_API_KEY',
      'VISIHOST_API_BASE_URL',
      'VISIHOST_AUTH_SCHEME',
      'VISIHOST_ORDERS_ENABLED',
      'VISIHOST_RENEWALS_ENABLED',
    ] as const;
    const saved = Object.fromEntries(vhKeys.map((k) => [k, process.env[k]]));
    const restoreEnv = () => {
      for (const k of vhKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    };

    try {
      for (const k of vhKeys) delete process.env[k];

      // 1. Customers are strictly denied
      expect((await request(app).get('/api/admin/visihost/status').set('Authorization', 'Bearer alice')).status).toBe(403);
      expect((await request(app).post('/api/admin/visihost/check').set('Authorization', 'Bearer alice')).status).toBe(403);

      // 2. Unconfigured env reports MISSING for all 5 vars and keeps writes disabled
      const unconf = await request(app).get('/api/admin/visihost/status').set('Authorization', 'Bearer owner');
      expect(unconf.status).toBe(200);
      expect(unconf.body.secrets).toEqual({
        VISIHOST_API_KEY: 'MISSING',
        VISIHOST_API_BASE_URL: 'MISSING',
        VISIHOST_AUTH_SCHEME: 'MISSING',
        VISIHOST_ORDERS_ENABLED: 'MISSING',
        VISIHOST_RENEWALS_ENABLED: 'MISSING',
      });
      expect(unconf.body.readOnlyMode).toBe(true);
      expect(unconf.body.ordersEnabled).toBe(false);
      expect(unconf.body.renewalsEnabled).toBe(false);
      expect(unconf.body.configuredForReadOnly).toBe(false);
      expect(unconf.body.liveConnectivityVerified).toBe(false);

      const unconfCheck = await request(app).post('/api/admin/visihost/check').set('Authorization', 'Bearer owner').send({});
      expect(unconfCheck.status).toBe(400);
      expect(unconfCheck.body.ok).toBe(false);
      expect(unconfCheck.body.status).toBe('not_configured');

      // 3. Pterodactyl ptlc_ key is strictly rejected and never leaked
      const fakePtlc = 'ptlc_FAKE_PTERODACTYL_KEY_DO_NOT_LEAK_123';
      process.env.VISIHOST_API_KEY = fakePtlc;
      process.env.VISIHOST_API_BASE_URL = 'https://billing.example.invalid';
      process.env.VISIHOST_AUTH_SCHEME = 'bearer';
      const ptlcRes = await request(app).get('/api/admin/visihost/status').set('Authorization', 'Bearer owner');
      expect(ptlcRes.body.keyFormatRejected).toBe(true);
      expect(ptlcRes.body.configuredForReadOnly).toBe(false);
      expect(JSON.stringify(ptlcRes.body)).not.toContain(fakePtlc);

      const ptlcCheck = await request(app).post('/api/admin/visihost/check').set('Authorization', 'Bearer owner').send({});
      expect(ptlcCheck.status).toBe(400);
      expect(ptlcCheck.body.status).toBe('rejected');
      expect(JSON.stringify(ptlcCheck.body)).not.toContain(fakePtlc);

      // 4. Unknown auth scheme is never guessed and order/renewal flags cannot unlock writes
      const fakeVh = 'vh_live_FAKE_KEY_NEVER_LEAK_999';
      process.env.VISIHOST_API_KEY = fakeVh;
      process.env.VISIHOST_AUTH_SCHEME = 'guess-me';
      process.env.VISIHOST_ORDERS_ENABLED = 'true';
      process.env.VISIHOST_RENEWALS_ENABLED = 'true';
      const badScheme = await request(app).get('/api/admin/visihost/status').set('Authorization', 'Bearer owner');
      expect(badScheme.body.configuredForReadOnly).toBe(false);
      expect(badScheme.body.ordersEnabled).toBe(false);
      expect(badScheme.body.renewalsEnabled).toBe(false);
      expect(badScheme.body.ordersEnvRequested).toBe(true);
      expect(badScheme.body.renewalsEnvRequested).toBe(true);
      expect(JSON.stringify(badScheme.body)).not.toContain(fakeVh);

      // 5. SSRF and Pterodactyl endpoint URLs are rejected
      process.env.VISIHOST_AUTH_SCHEME = 'bearer';
      for (const badUrl of [
        'http://billing.example.invalid',
        'https://127.0.0.1:8080',
        'https://169.254.169.254/latest/meta-data',
        'https://panel.example.invalid/api/client',
      ]) {
        process.env.VISIHOST_API_BASE_URL = badUrl;
        const ssrfRes = await request(app).get('/api/admin/visihost/status').set('Authorization', 'Bearer owner');
        expect(ssrfRes.body.baseUrlValid, badUrl).toBe(false);
        expect(ssrfRes.body.configuredForReadOnly, badUrl).toBe(false);
        expect(JSON.stringify(ssrfRes.body)).not.toContain(fakeVh);
      }
    } finally {
      restoreEnv();
    }
  });
});
