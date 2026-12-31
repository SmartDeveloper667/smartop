export function DocsView() {
  return (
    <div className="space-y-8 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold text-white tracking-tight">Architecture &amp; Worker Setup</h1>
        <p className="text-sm text-slate-400 mt-1">
          Operational reference for deploying isolated Docker worker nodes, configuring secrets, and activating live INR billing.
        </p>
      </div>

      <section className="bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-3">
        <h2 className="text-base font-semibold text-white">1. Infrastructure components</h2>
        <ul className="text-sm text-slate-300 space-y-2 list-disc list-inside leading-relaxed">
          <li>
            <strong>Control Plane (Node.js + Express):</strong> Verifies Firebase ID tokens, enforces project ownership,
            encrypts environment secrets with AES-256-GCM, queues real deployment jobs, and serves worker protocol routes.
          </li>
          <li>
            <strong>Database &amp; Auth (Firebase):</strong> Stores user profiles (with isolated PII), bot projects,
            deployment history, secret key fingerprints only, INR upgrade orders, plans, and audit logs.
          </li>
          <li>
            <strong>Python Worker Daemon (<code className="text-xs text-blue-300">worker/worker.py</code>):</strong> Authenticates with a one-time
            worker token, pulls queued jobs, writes confined project workspaces, launches bots in Docker (or local subprocess
            when Docker is unavailable), measures real <code className="text-xs text-blue-300">/proc</code> CPU/RAM usage, and redacts tokens from logs.
          </li>
        </ul>
      </section>

      <section className="bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-3">
        <h2 className="text-base font-semibold text-white">2. Deploy a Docker-isolated worker node</h2>
        <p className="text-xs text-slate-400">
          On a dedicated Linux VPS with Docker installed, register a worker in the Platform Owner Panel to obtain a one-time token, then run:
        </p>
        <pre className="bg-slate-950 border border-slate-800 rounded-md p-4 text-xs font-mono text-slate-200 overflow-x-auto leading-relaxed">
{`# Build the hardened non-root Python bot runner image
docker build -f worker/Dockerfile.bot-runner -t smart-vps-bot-runner:latest worker/

# Launch the worker daemon with Docker isolation
CONTROL_PLANE_URL="https://your-control-plane-url" \\
WORKER_ID="wkr_..." \\
WORKER_TOKEN="svps_wkr_..." \\
docker compose -f worker/docker-compose.yml up -d --build`}
        </pre>
      </section>

      <section className="bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-3">
        <h2 className="text-base font-semibold text-white">3. Required server environment variables</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400">
              <tr>
                <th className="py-2 pr-4 font-medium">Variable</th>
                <th className="py-2 pr-4 font-medium">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              <tr>
                <td className="py-2.5 pr-4 font-mono text-blue-300">PLATFORM_OWNER_EMAIL</td>
                <td className="py-2.5 text-slate-300">Single verified Google account authorized as Platform Owner (fail-closed)</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-4 font-mono text-blue-300">SECRETS_ENCRYPTION_KEY</td>
                <td className="py-2.5 text-slate-300">64-hex-char (32-byte) master key for AES-256-GCM bot secrets</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-4 font-mono text-blue-300">WORKER_AUTH_PEPPER</td>
                <td className="py-2.5 text-slate-300">Optional extra secret mixed into worker token hashes</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-4 font-mono text-blue-300">DATA_DIR</td>
                <td className="py-2.5 text-slate-300">Persistent volume path for workspaces and control-plane state</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-4 font-mono text-blue-300">RAZORPAY_KEY_ID / SECRET</td>
                <td className="py-2.5 text-slate-300">Required before an adult administrator can enable live INR payments</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="bg-slate-900 border border-slate-800 rounded-lg p-6 space-y-2">
        <h2 className="text-base font-semibold text-white">4. Administrator configuration still required</h2>
        <p className="text-xs text-slate-400 leading-relaxed">
          To move beyond the cloud preview runtime into full multi-tenant production, an authorized adult administrator must:
          (1) set <code className="font-mono text-slate-200">PLATFORM_OWNER_EMAIL</code> on the server and provision <code className="font-mono text-slate-200">/platform/owner</code> in Firebase Console with the verified <code className="font-mono text-slate-200">ownerUid</code>,
          (2) set a persistent <code className="font-mono text-slate-200">SECRETS_ENCRYPTION_KEY</code>,
          (3) provision one or more Linux VPS worker hosts running Docker with <code className="font-mono text-slate-200">worker/docker-compose.yml</code>,
          (4) configure egress firewall rules and seccomp enforcement on worker hosts, and
          (5) add verified Razorpay credentials before activating live INR billing.
        </p>
      </section>
    </div>
  );
}
