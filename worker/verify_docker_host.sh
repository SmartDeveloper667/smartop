#!/usr/bin/env bash
set -euo pipefail

echo "SMART VPS HOSTING — Linux Docker Worker Preflight Check"
echo "-------------------------------------------------------"

if ! command -v docker >/dev/null 2>&1; then
  echo "[FAIL] docker binary not found. Install Docker Engine on this Linux host."
  exit 1
fi
echo "[OK] Docker binary: $(docker --version)"

if ! docker info >/dev/null 2>&1; then
  echo "[FAIL] Docker daemon is not reachable."
  exit 1
fi
echo "[OK] Docker daemon reachable (server $(docker info --format '{{.ServerVersion}}'))"

if [ -f "worker/seccomp-profile.json" ]; then
  echo "[OK] seccomp profile present at worker/seccomp-profile.json"
else
  echo "[WARN] worker/seccomp-profile.json not found"
fi

if docker image inspect smart-vps-bot-runner:latest >/dev/null 2>&1; then
  echo "[OK] Non-root bot runner image smart-vps-bot-runner:latest found"
else
  echo "[WARN] Build runner image first: docker build -f worker/Dockerfile.bot-runner -t smart-vps-bot-runner:latest worker/"
fi

if [ -z "${CONTROL_PLANE_URL:-}" ] || [ -z "${WORKER_ID:-}" ] || [ -z "${WORKER_TOKEN:-}" ]; then
  echo "[WARN] Set CONTROL_PLANE_URL, WORKER_ID, and WORKER_TOKEN before starting worker/docker-compose.yml"
else
  echo "[OK] Required worker connection variables are set (values not printed)"
fi

echo "Preflight check complete."
