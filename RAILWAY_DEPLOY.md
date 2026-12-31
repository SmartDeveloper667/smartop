# SMART VPS HOSTING — Railway Deploy Guide (Control Plane)

> **Important (Honest Scope):** Railway does **not** support Docker-in-Docker (`/var/run/docker.sock` or `--privileged`).
> Use Railway to host the **Control Plane (Express API + React Dashboard)** only.
> For real 24/7 isolated multi-user Python Telegram bot hosting, connect a separate **KVM Linux VPS** running `worker/docker-compose.yml`.

## 1. Push Code to GitHub
- Make sure `.env` and `data/` are **not** committed (already excluded in `.gitignore`).
- Push this project to a private or public GitHub repository.

## 2. Create Railway Service (No Card Needed for Free Trial / Free Plan)
1. Go to [railway.com](https://railway.com/) and sign in with GitHub.
2. Click **New Project → Deploy from GitHub repo** and select this repository.
3. Railway will automatically detect `railway.json` and `Dockerfile`, run `npm run build`, and start the server on `$PORT`.

## 3. Attach Persistent Volume
1. Open the Railway service → **Volumes → Add Volume**.
2. Set Mount Path to `/app/data`.
3. This keeps `control-plane.json`, encrypted bot secrets metadata, and uploaded project files safe across redeploys.

## 4. Set Environment Variables (Railway → Variables)
Never commit these values to GitHub. Set them directly in Railway:

| Variable | Required | Value |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `DATA_DIR` | Yes | `/app/data` |
| `PLATFORM_OWNER_EMAIL` | Yes (for Owner Panel) | Single verified Google email address |
| `SECRETS_ENCRYPTION_KEY` | Yes (persistent vault) | 64-char hex key generated via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `WORKER_AUTH_PEPPER` | Optional | Random secret string for hashing worker tokens |
| `RAZORPAY_KEY_ID` | Optional (later) | Leave blank to keep live payments disabled |
| `RAZORPAY_KEY_SECRET` | Optional (later) | Leave blank to keep live payments disabled |
| `VISIHOST_API_KEY` | Optional (later) | Leave blank until official Billing API details are confirmed |
| `VISIHOST_API_BASE_URL` | Optional (later) | Do not guess — leave blank |
| `VISIHOST_AUTH_SCHEME` | Optional (later) | `bearer`, `x-api-key`, or `api-key` |
| `VISIHOST_ORDERS_ENABLED` | Keep disabled | `false` |
| `VISIHOST_RENEWALS_ENABLED` | Keep disabled | `false` |

## 5. Verify Deployment
1. Generate a public domain in Railway → **Settings → Networking → Generate Domain**.
2. Open `https://<your-railway-domain>/api/health` and verify `ok: true`.
3. Add `<your-railway-domain>` to **Firebase Console → Authentication → Settings → Authorized domains** so Google Sign-In works on Railway.

## 6. Known Railway Free Plan Limits
- Free plan services can sleep after 5–10 minutes of inactivity.
- Real 24/7 bot execution still requires an external always-on KVM VPS running `worker/worker.py` (with Docker) pointed at `CONTROL_PLANE_URL=https://<your-railway-domain>`.
