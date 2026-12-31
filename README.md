# SMART VPS HOSTING

Production-oriented Python Telegram Bot Hosting platform built with React + TypeScript, Node.js/Express, Firebase Authentication & Firestore, and a real Python execution worker daemon with Docker isolation architecture.

## Architecture

1. **Frontend (React + TypeScript + Vite + Tailwind CSS)**
   - Customer dashboard for creating bot projects, uploading Python source or `.zip` archives, configuring GitHub HTTPS repositories, editing scripts inline, managing encrypted secrets, queuing deployments, viewing redacted logs, monitoring real `/proc` telemetry, and requesting INR plan upgrades.
   - Administrator panel for inspecting truthful host readiness, starting/stopping a real local Python worker process, registering external Docker VPS worker nodes (one-time tokens), monitoring the deployment job queue, approving/cancelling INR billing orders, and reviewing audit logs.

2. **Backend Control Plane (`server.ts`, `server/`)**
   - Verifies Firebase ID tokens via `firebase-admin/auth` `verifyIdToken()` (requires zero IAM permissions).
   - Enforces strict project ownership checks, rate limiting, input validation (`zod`), Zip Slip protection, SSRF-safe GitHub URL checks, command validation (`shell=False`), and append-only audit logging.
   - Encrypts environment secrets with AES-256-GCM; plaintext secret values are never returned to the browser and are automatically redacted (along with Telegram Bot token regex patterns) from logs.
   - Uses atomic JSON state persistence in `DATA_DIR/control-plane.json` (`0600`) for encrypted secrets, worker token hashes, deployment job queues, workspaces, and runtime telemetry.

3. **Database & Security (`firebase-blueprint.json`, `firestore.rules`)**
   - Firebase Authentication (Google sign-in) and Firestore Enterprise database.
   - Hardened `firestore.rules` enforcing verified identities, isolated PII (`/users/{uid}/private/account`), parent-synced subcollections, quota limits, immutable fields, and `request.time` timestamp integrity.

4. **Python Execution Worker (`worker/`)**
   - Standalone Python 3.11+ standard-library daemon (`worker/worker.py`).
   - Supports **Docker isolation mode** (`--cpus`, `--memory`, `--pids-limit`, `--cap-drop=ALL`, `--security-opt no-new-privileges`, `--read-only` root FS) when Docker is installed on the host.
   - Truthfully falls back to **local-subprocess mode** when Docker is unavailable (such as inside cloud preview containers).
   - Captures real OS telemetry from `/proc/<pid>/stat` and `/proc/<pid>/status`, performs periodic health checks, handles graceful `SIGTERM` shutdown, and auto-restarts unexpected crashes with exponential backoff.

## Local Development

```bash
npm install
cp .env.example .env
# Generate a persistent encryption key:
# node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm run dev
```

## Deploying an External Docker Worker Node

1. Sign in as the single verified Platform Owner (`PLATFORM_OWNER_EMAIL`) and open **Platform Owner Panel → Workers**.
2. Register a new worker node and copy the **one-time worker token** immediately.
3. On your Linux VPS with Docker installed:

```bash
docker build -f worker/Dockerfile.bot-runner -t smart-vps-bot-runner:latest worker/

CONTROL_PLANE_URL="https://your-control-plane-url" \
WORKER_ID="wkr_..." \
WORKER_TOKEN="svps_wkr_..." \
docker compose -f worker/docker-compose.yml up -d --build
```

## Environment Variable Reference

| Variable | Required | Description |
| --- | --- | --- |
| `PLATFORM_OWNER_EMAIL` | Yes (for Owner Panel) | Exactly ONE verified Google email authorized as Platform Owner. Comma-separated lists are rejected (fail-closed). |
| `SECRETS_ENCRYPTION_KEY` | Recommended | 64-hex-char (32-byte) key for persistent AES-256-GCM secret encryption. |
| `WORKER_AUTH_PEPPER` | Optional | Extra pepper hashed alongside worker API tokens. |
| `DATA_DIR` | Optional | Persistent directory for control-plane state and bot workspaces (default `./data`). |
| `MAX_UPLOAD_MB` | Optional | Max uploaded archive size in MB (default `10`). |
| `RAZORPAY_KEY_ID` | Optional | Razorpay API key ID. Live billing remains disabled until set. |
| `RAZORPAY_KEY_SECRET` | Optional | Razorpay API key secret. |
| `RAZORPAY_WEBHOOK_SECRET` | Optional | Razorpay webhook signing secret. |

## Administrator Configuration Required for Full Production

- Set `PLATFORM_OWNER_EMAIL` to exactly one verified Google email and provision `/platform/owner` (`{ "ownerUid": "<verified-uid>" }`) in Firebase Console before enabling Platform Owner access.
- Configure a persistent `SECRETS_ENCRYPTION_KEY` in server secrets.
- Provision one or more Docker-capable Linux VPS worker hosts using `worker/docker-compose.yml`.
- Enforce host-level outbound firewall restrictions and seccomp profile (`worker/seccomp-profile.json`) on worker nodes.
- Add verified Razorpay credentials before an authorized adult administrator enables live INR payment collection.

## Testing

```bash
# Node.js unit & API integration tests
npm test

# Python worker execution & isolation tests
npm run test:worker

# Firestore security rules lint
npx eslint firestore.rules
```
