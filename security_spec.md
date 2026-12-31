# SMART VPS HOSTING — Security Rules Specification

## Data Invariants
1. Every document ID matches `^[a-zA-Z0-9_-]+$` and is at most 128 characters.
2. Users can only create and read their own `/users/{userId}` profile and `/users/{userId}/private/account` PII document. They cannot self-assign admin roles, suspend status, or elevated quotas.
3. Every `/projects/{projectId}` is strictly owned by `ownerId == request.auth.uid`; `ownerId` and `createdAt` are immutable on update.
4. Subcollections `/projects/{projectId}/deployments/{deploymentId}` and `/projects/{projectId}/envMeta/{envId}` require the parent project to exist and belong to `request.auth.uid` (or `isAdmin()`).
5. Secret values are NEVER stored in Firestore — `/envMeta` stores only `keyName`, `fingerprint`, `isSecret`, `ownerId`, and `updatedAt`.
6. `/billingOrders/{orderId}` can only be created with `status: 'pending_admin_activation'`. Customers can only cancel their own pending orders; only admins can activate orders. Once an order reaches `cancelled` or `activated`, non-admin updates are permanently locked.
7. `/auditLogs/{logId}` is strictly append-only (no client update or delete). Users can only create logs attributed to their own `actorUid` and list their own logs; admins can list all logs.
8. `/plans`, `/workers`, and `/platformConfig` are writable exclusively by verified administrators.
9. All timestamps (`createdAt`, `updatedAt`) MUST equal `request.time`.

## Dirty Dozen Adversarial Payloads
1. **Identity Spoofing on Project Create**: `{ ownerId: "victim_uid", ... }` by `attacker_uid` -> DENIED.
2. **Self-Assigned Quota Escalation**: Creating `/users/attacker` with `quotaProjects: 999` or `planId: "enterprise"` -> DENIED.
3. **Shadow Field Injection (Ghost Field)**: Updating `/projects/p1` with extra key `isVerified: true` or `role: "admin"` -> DENIED via `hasOnly()`.
4. **Email Spoofing Admin Bypass**: Token with `email: "smartxmusic59@gmail.com"` and `email_verified: false` -> DENIED.
5. **PII Blanket Read**: Non-owner calling `get /users/victim/private/account` -> DENIED.
6. **Cross-Tenant List Scraping**: Customer calling `list /projects` without `where('ownerId', '==', uid)` -> DENIED.
7. **Orphaned Subcollection Write**: Creating `/projects/nonexistent/deployments/d1` -> DENIED via parent `exists()`/`get()`.
8. **Fake Payment Activation**: Customer creating `/billingOrders/o1` with `status: "activated"` -> DENIED.
9. **Terminal State Mutation**: Customer reopening a `cancelled` billing order -> DENIED.
10. **Audit Log Tampering**: Customer attempting `update` or `delete` on `/auditLogs/l1` -> DENIED.
11. **Value Poisoning / Oversized ID**: Document ID containing 1500 characters or `startupCommand` > 160 chars -> DENIED.
12. **Client-Forged Timestamp**: Creating project with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time` -> DENIED.
