#!/usr/bin/env python3
"""
SMART VPS HOSTING — Real Python Execution Worker Daemon

Supports two execution modes truthfully:
  1. Docker isolation mode (when Docker daemon is reachable):
     Runs each Telegram bot inside a hardened, resource-limited container with
     --cap-drop=ALL, --security-opt no-new-privileges, --pids-limit, CPU/RAM limits,
     and restricted read-only root filesystem with writable /tmp and /data volumes.
  2. Local subprocess mode (fallback when Docker is not installed on host):
     Runs each bot in an isolated Python subprocess with shell=False, confined
     working directory, sanitized environment variables, real /proc telemetry,
     crash detection with exponential backoff auto-restart, and secret redaction.

Uses Python standard library only so it runs immediately on Python 3.10+.
"""

from __future__ import annotations

import base64
import json
import os
import pathlib
import platform
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

TELEGRAM_TOKEN_RE = re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}\b")
ALLOWED_CMD_PREFIXES = ("python3", "python")
DISALLOWED_CMD_CHARS = set(";&|`$<>\\\r\n")
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,128}$")
BACKOFF_SCHEDULE_SEC = [2, 4, 8, 16, 30]
DEFAULT_STABLE_UPTIME_RESET_SEC = float(os.environ.get("BOT_STABLE_UPTIME_RESET_SEC", "600"))


def redact_secrets(text: str, secret_values: List[str]) -> str:
    """Scrub Telegram bot tokens and all known secret env values from logs."""
    result = TELEGRAM_TOKEN_RE.sub("[REDACTED_BOT_TOKEN]", text)
    for secret in sorted((s for s in secret_values if s and len(s) >= 4), key=len, reverse=True):
        if secret in result:
            result = result.replace(secret, "[REDACTED_SECRET]")
    return result


def validate_startup_command(command: str) -> List[str]:
    """Validate and split a Python startup command without invoking a shell."""
    trimmed = command.strip()
    if not trimmed or len(trimmed) > 160:
        raise ValueError("Startup command must be 1-160 characters.")
    if any(ch in DISALLOWED_CMD_CHARS for ch in trimmed):
        raise ValueError("Startup command contains forbidden shell metacharacters.")
    parts = shlex.split(trimmed)
    if not parts or parts[0] not in ALLOWED_CMD_PREFIXES:
        raise ValueError("Startup command must start with python3 or python.")
    if len(parts) < 2:
        raise ValueError("Startup command must include a Python script or module.")
    for arg in parts[1:]:
        if ".." in arg or os.path.isabs(arg):
            raise ValueError("Startup command arguments cannot use absolute or parent paths.")
    return [sys.executable, "-u", *parts[1:]]


def resolve_confined_path(base_dir: pathlib.Path, rel_path: str) -> pathlib.Path:
    """Ensure relative paths stay strictly inside base_dir (Zip Slip protection)."""
    if not rel_path or "\x00" in rel_path:
        raise ValueError("Invalid relative path.")
    cleaned = rel_path.replace("\\", "/").lstrip("/")
    resolved_base = base_dir.resolve()
    resolved_target = (resolved_base / cleaned).resolve()
    if resolved_target != resolved_base and resolved_base not in resolved_target.parents:
        raise ValueError(f"Path escapes workspace boundary: {rel_path}")
    return resolved_target


def measure_dir_mb(directory: pathlib.Path) -> float:
    total = 0
    if not directory.exists():
        return 0.0
    for root, _dirs, files in os.walk(directory, followlinks=False):
        for name in files:
            fpath = os.path.join(root, name)
            try:
                if not os.path.islink(fpath):
                    total += os.path.getsize(fpath)
            except OSError:
                continue
    return round(total / (1024 * 1024), 4)


def detect_docker() -> bool:
    docker_bin = shutil.which("docker")
    if not docker_bin:
        return False
    try:
        proc = subprocess.run(
            [docker_bin, "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        return proc.returncode == 0 and bool(proc.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def read_host_memory_mb() -> Tuple[int, int]:
    total_mb = 512
    free_mb = 256
    meminfo = pathlib.Path("/proc/meminfo")
    if meminfo.exists():
        values: Dict[str, int] = {}
        try:
            for line in meminfo.read_text(encoding="utf-8").splitlines():
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    values[parts[0].rstrip(":")] = int(parts[1])
            if "MemTotal" in values:
                total_mb = max(128, values["MemTotal"] // 1024)
            avail = values.get("MemAvailable", values.get("MemFree", 0))
            if avail:
                free_mb = max(0, avail // 1024)
        except OSError:
            pass
    return total_mb, free_mb


def read_proc_rss_mb(pid: int) -> float:
    status_path = pathlib.Path(f"/proc/{pid}/status")
    if status_path.exists():
        try:
            for line in status_path.read_text(encoding="utf-8").splitlines():
                if line.startswith("VmRSS:"):
                    kb = int(line.split()[1])
                    return round(kb / 1024.0, 2)
        except (OSError, ValueError, IndexError):
            return 0.0
    return 0.0


def read_proc_cpu_ticks(pid: int) -> Optional[int]:
    stat_path = pathlib.Path(f"/proc/{pid}/stat")
    if stat_path.exists():
        try:
            content = stat_path.read_text(encoding="utf-8")
            rparen = content.rfind(")")
            fields = content[rparen + 2 :].split()
            utime = int(fields[11])
            stime = int(fields[12])
            return utime + stime
        except (OSError, ValueError, IndexError):
            return None
    return None


@dataclass
class ManagedBotProcess:
    project_id: str
    job_id: str
    workspace: pathlib.Path
    startup_command: str
    env_vars: Dict[str, str]
    cpu_limit_cores: float
    memory_limit_mb: int
    storage_limit_mb: int
    auto_restart: bool
    health_check_interval_sec: int
    execution_mode: str
    process: Optional[subprocess.Popen] = None
    container_id: Optional[str] = None
    started_at: float = field(default_factory=time.time)
    last_cpu_ticks: Optional[int] = None
    last_cpu_sample_ts: float = field(default_factory=time.time)
    restart_count: int = 0
    stopping: bool = False
    data_dir: Optional[pathlib.Path] = None
    awaiting_restart: bool = False
    next_restart_at: Optional[float] = None
    log_lock: threading.Lock = field(default_factory=threading.Lock)
    pending_logs: List[Dict[str, str]] = field(default_factory=list)

    @property
    def secret_values(self) -> List[str]:
        return list(self.env_vars.values())

    def enqueue_log(self, stream: str, message: str) -> None:
        cleaned = redact_secrets(message.rstrip("\r\n"), self.secret_values)
        if not cleaned:
            return
        with self.log_lock:
            self.pending_logs.append({"stream": stream, "message": cleaned[:1000]})
            if len(self.pending_logs) > 200:
                self.pending_logs = self.pending_logs[-200:]

    def drain_logs(self) -> List[Dict[str, str]]:
        with self.log_lock:
            batch = self.pending_logs
            self.pending_logs = []
            return batch


class ControlPlaneClient:
    def __init__(self, base_url: str, worker_id: str, worker_token: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.worker_id = worker_id
        self.worker_token = worker_token

    def post(self, route: str, payload: dict, timeout: int = 15) -> dict:
        url = f"{self.base_url}{route}"
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.worker_token}",
                "X-Worker-Id": self.worker_id,
            },
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))


class WorkerDaemon:
    def __init__(
        self,
        client: Optional[ControlPlaneClient],
        workspace_root: pathlib.Path,
        poll_interval: float = 2.0,
        heartbeat_interval: float = 5.0,
        force_subprocess: bool = False,
        data_root: Optional[pathlib.Path] = None,
        stable_uptime_reset_sec: float = DEFAULT_STABLE_UPTIME_RESET_SEC,
        backoff_schedule_sec: Optional[List[float]] = None,
    ) -> None:
        self.client = client
        self.workspace_root = workspace_root.resolve()
        self.workspace_root.mkdir(parents=True, exist_ok=True)
        resolved_data_root = (
            pathlib.Path(data_root).resolve()
            if data_root is not None
            else (self.workspace_root / "_data").resolve()
        )
        self.data_root = resolved_data_root
        self.data_root.mkdir(parents=True, exist_ok=True)
        self.poll_interval = poll_interval
        self.heartbeat_interval = heartbeat_interval
        self.stable_uptime_reset_sec = max(0.05, float(stable_uptime_reset_sec))
        self.backoff_schedule_sec = (
            list(backoff_schedule_sec)
            if backoff_schedule_sec is not None
            else list(BACKOFF_SCHEDULE_SEC)
        )
        self.docker_available = False if force_subprocess else detect_docker()
        self.execution_mode = "docker" if self.docker_available else "local-subprocess"
        self.bots: Dict[str, ManagedBotProcess] = {}
        self.lock = threading.Lock()
        self._project_locks: Dict[str, threading.Lock] = {}
        self._job_threads: List[threading.Thread] = []
        self.max_concurrent_jobs = 8
        self._in_flight_jobs = 0
        self._active_job_projects: Dict[str, int] = {}
        self._job_semaphore = threading.Semaphore(self.max_concurrent_jobs)
        self.shutdown_event = threading.Event()
        self._heartbeat_thread: Optional[threading.Thread] = None
        self._needs_reconcile = True
        self.clk_tck = os.sysconf(os.sysconf_names.get("SC_CLK_TCK", "SC_CLK_TCK")) if hasattr(os, "sysconf") else 100
        self.bot_image = os.environ.get("BOT_RUNNER_IMAGE", "smart-vps-bot-runner:latest")
        raw_host_ws = os.environ.get("DOCKER_HOST_WORKSPACE_ROOT", "").strip()
        self.docker_host_workspace_root: Optional[pathlib.Path] = (
            pathlib.Path(raw_host_ws).resolve() if raw_host_ws else None
        )

    def _get_project_lock(self, project_id: str) -> threading.Lock:
        with self.lock:
            lock = self._project_locks.get(project_id)
            if lock is None:
                lock = threading.Lock()
                self._project_locks[project_id] = lock
            return lock

    def _validate_project_id(self, project_id: str) -> None:
        if not SAFE_ID_RE.match(project_id) or project_id == "_data":
            raise ValueError("Invalid project ID.")

    def _to_docker_host_path(self, container_path: pathlib.Path) -> str:
        resolved = container_path.resolve()
        if self.docker_host_workspace_root is not None:
            try:
                rel = resolved.relative_to(self.workspace_root)
                return str(self.docker_host_workspace_root / rel)
            except ValueError:
                pass
        return str(resolved)

    def ensure_project_data_dir(self, project_id: str) -> pathlib.Path:
        self._validate_project_id(project_id)
        data_dir = resolve_confined_path(self.data_root, project_id)
        data_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(data_dir, 0o700)
        except OSError:
            pass
        # Bot containers run as uid/gid 10001 (botrunner); chown so /data:rw is writable
        if self.execution_mode == "docker" and hasattr(os, "chown"):
            try:
                os.chown(data_dir, 10001, 10001)
            except OSError:
                pass
        return data_dir

    def write_workspace_files(
        self,
        project_id: str,
        files_b64: Dict[str, str],
        storage_limit_mb: int = 512,
    ) -> pathlib.Path:
        self._validate_project_id(project_id)
        workspace = resolve_confined_path(self.workspace_root, project_id)
        workspace.mkdir(parents=True, exist_ok=True)
        max_bytes = max(1, int(storage_limit_mb)) * 1024 * 1024
        total_bytes = 0
        for rel_path, content_b64 in files_b64.items():
            raw = base64.b64decode(content_b64)
            total_bytes += len(raw)
            if total_bytes > max_bytes:
                raise ValueError(f"Workspace files exceed storage quota ({storage_limit_mb} MB).")
            target = resolve_confined_path(workspace, rel_path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
        return workspace

    def clone_github_repo(
        self,
        project_id: str,
        repo_url: str,
        branch: str,
        storage_limit_mb: int,
    ) -> pathlib.Path:
        self._validate_project_id(project_id)
        if not re.match(r"^https://github\.com/[a-zA-Z0-9_.-]{1,64}/[a-zA-Z0-9_.-]{1,100}$", repo_url.strip()):
            raise ValueError("Only public HTTPS https://github.com/<owner>/<repo> URLs are allowed.")
        if not re.match(r"^[a-zA-Z0-9_./-]{1,64}$", branch.strip()) or ".." in branch:
            raise ValueError("Invalid branch name.")
        git_bin = shutil.which("git")
        if not git_bin:
            raise RuntimeError("git is not installed on this worker node.")
        workspace = resolve_confined_path(self.workspace_root, project_id)
        if workspace.exists():
            shutil.rmtree(workspace)
        proc = subprocess.run(
            [
                git_bin,
                "clone",
                "--depth", "1",
                "--single-branch",
                "--branch", branch.strip(),
                repo_url.strip(),
                str(workspace),
            ],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_TERMINAL_PROMPT": "0"},
        )
        if proc.returncode != 0:
            raise RuntimeError(f"GitHub clone failed: {(proc.stderr or proc.stdout).strip()[:240]}")
        used_mb = measure_dir_mb(workspace)
        if used_mb > float(storage_limit_mb):
            shutil.rmtree(workspace, ignore_errors=True)
            raise ValueError(f"Cloned repository ({used_mb} MB) exceeds storage quota ({storage_limit_mb} MB).")
        return workspace

    def build_sanitized_env(self, user_env: Dict[str, str]) -> Dict[str, str]:
        safe_env: Dict[str, str] = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "PYTHONUNBUFFERED": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "LANG": "C.UTF-8",
        }
        blocked = {
            "PATH",
            "HOME",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "PYTHONPATH",
            "PYTHONHOME",
            "PYTHONSTARTUP",
            "BOT_DATA_DIR",
        }
        for key, value in user_env.items():
            if key not in blocked and re.match(r"^[A-Z_][A-Z0-9_]*$", key):
                safe_env[key] = str(value)
        return safe_env

    def install_requirements_if_needed(self, bot: ManagedBotProcess) -> bool:
        req_file = bot.workspace / "requirements.txt"
        if not req_file.exists():
            return True
        if self.execution_mode == "docker":
            bot.enqueue_log("build", "Detected requirements.txt — Docker runner will isolate dependencies.")
            return True
        bot.enqueue_log("build", "Detected requirements.txt — skipping global pip install in preview subprocess mode.")
        return True

    def _stream_reader(self, bot: ManagedBotProcess, stream_name: str, pipe) -> None:
        try:
            for line in iter(pipe.readline, ""):
                if not line:
                    break
                bot.enqueue_log(stream_name, line)
        except (OSError, ValueError):
            pass
        finally:
            try:
                pipe.close()
            except OSError:
                pass

    def build_docker_command(self, bot: ManagedBotProcess, env: Dict[str, str], cmd_argv: List[str]) -> List[str]:
        bot_network = os.environ.get("DOCKER_BOT_NETWORK", "bridge").strip() or "bridge"
        seccomp_path = os.environ.get(
            "SECCOMP_PROFILE_PATH",
            str(pathlib.Path(__file__).resolve().parent / "seccomp-profile.json"),
        )
        docker_cmd = [
            "docker", "run", "--rm",
            "--name", f"svps-{bot.project_id}",
            "--user", "10001:10001",
            "--cpus", str(bot.cpu_limit_cores),
            "--memory", f"{bot.memory_limit_mb}m",
            "--memory-swap", f"{bot.memory_limit_mb}m",
            "--pids-limit", "128",
            "--read-only",
            "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
            "--cap-drop=ALL",
            "--security-opt", "no-new-privileges",
            "--network", bot_network,
            "-v", f"{self._to_docker_host_path(bot.workspace)}:/app:ro",
        ]
        if bot.data_dir is not None:
            docker_cmd.extend(["-v", f"{self._to_docker_host_path(bot.data_dir)}:/data:rw"])
        docker_cmd.extend(["-w", "/app"])
        if seccomp_path and pathlib.Path(seccomp_path).is_file():
            docker_cmd.extend(["--security-opt", f"seccomp={seccomp_path}"])
        for key in env:
            if key not in ("PATH", "LANG"):
                docker_cmd.extend(["-e", key])
        docker_cmd.append(self.bot_image)
        docker_cmd.extend(["python3", "-u", *cmd_argv[2:]])
        return docker_cmd

    def spawn_bot_process(self, bot: ManagedBotProcess) -> None:
        cmd_argv = validate_startup_command(bot.startup_command)
        bot.data_dir = self.ensure_project_data_dir(bot.project_id)
        env = self.build_sanitized_env(bot.env_vars)

        if self.execution_mode == "docker":
            env["BOT_DATA_DIR"] = "/data"
            docker_cmd = self.build_docker_command(bot, env, cmd_argv)
            proc = subprocess.Popen(
                docker_cmd,
                shell=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
                bufsize=1,
            )
            bot.container_id = f"svps-{bot.project_id}"
        else:
            env["BOT_DATA_DIR"] = str(bot.data_dir)
            proc = subprocess.Popen(
                cmd_argv,
                cwd=str(bot.workspace),
                shell=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
                bufsize=1,
                start_new_session=True,
            )

        bot.process = proc
        bot.stopping = False
        bot.awaiting_restart = False
        bot.next_restart_at = None
        bot.started_at = time.time()
        bot.last_cpu_ticks = read_proc_cpu_ticks(proc.pid)
        bot.last_cpu_sample_ts = time.time()

        threading.Thread(target=self._stream_reader, args=(bot, "stdout", proc.stdout), daemon=True).start()
        threading.Thread(target=self._stream_reader, args=(bot, "stderr", proc.stderr), daemon=True).start()

    def stop_bot_process(self, project_id: str, timeout_sec: float = 5.0) -> Optional[int]:
        with self.lock:
            bot = self.bots.get(project_id)
            if not bot:
                return None
            bot.stopping = True
            bot.awaiting_restart = False
            bot.next_restart_at = None

        exit_code: Optional[int] = None
        if bot.container_id and self.execution_mode == "docker":
            subprocess.run(["docker", "stop", "-t", "5", bot.container_id], capture_output=True, check=False)
        if bot.process and bot.process.poll() is None:
            try:
                if self.execution_mode == "local-subprocess" and hasattr(os, "killpg"):
                    os.killpg(os.getpgid(bot.process.pid), signal.SIGTERM)
                else:
                    bot.process.terminate()
                exit_code = bot.process.wait(timeout=timeout_sec)
            except subprocess.TimeoutExpired:
                if self.execution_mode == "local-subprocess" and hasattr(os, "killpg"):
                    os.killpg(os.getpgid(bot.process.pid), signal.SIGKILL)
                else:
                    bot.process.kill()
                exit_code = bot.process.wait(timeout=2)
            except ProcessLookupError:
                exit_code = bot.process.poll()
        elif bot.process:
            exit_code = bot.process.returncode

        self.flush_bot_logs(bot)
        with self.lock:
            if self.bots.get(project_id) is bot:
                self.bots.pop(project_id, None)
        return exit_code

    def flush_bot_logs(self, bot: ManagedBotProcess) -> None:
        if not self.client:
            return
        lines = bot.drain_logs()
        if not lines:
            return
        try:
            self.client.post(
                f"/api/workers/jobs/{bot.job_id}/logs",
                {"projectId": bot.project_id, "lines": lines},
            )
        except Exception:
            pass

    def handle_job(self, job: dict) -> None:
        job_id = job["id"]
        project_id = job["projectId"]
        action = job["action"]

        if action == "stop":
            exit_code = self.stop_bot_process(project_id)
            if self.client:
                self.client.post(
                    f"/api/workers/jobs/{job_id}/status",
                    {
                        "status": "stopped",
                        "summary": f"Process stopped gracefully (exit code {exit_code})",
                        "exitCode": exit_code,
                        "pid": None,
                        "containerId": None,
                        "healthOk": False,
                    },
                )
            return

        # Stop any existing process before redeploy/restart/start
        with self.lock:
            has_existing = project_id in self.bots
        if has_existing:
            self.stop_bot_process(project_id)

        if self.shutdown_event.is_set():
            return

        if self.client:
            self.client.post(
                f"/api/workers/jobs/{job_id}/status",
                {
                    "status": "building",
                    "summary": f"Preparing workspace in {self.execution_mode} mode",
                    "exitCode": None,
                    "pid": None,
                    "containerId": None,
                },
            )

        try:
            storage_limit_mb = int(job.get("storageLimitMb", 512))
            if job.get("sourceType") == "github" and job.get("repoUrl"):
                workspace = self.clone_github_repo(
                    project_id,
                    str(job["repoUrl"]),
                    str(job.get("branch", "main")),
                    storage_limit_mb,
                )
            else:
                files_b64 = job.get("files") or {}
                workspace = self.write_workspace_files(project_id, files_b64, storage_limit_mb)
            data_dir = self.ensure_project_data_dir(project_id)
            if self.shutdown_event.is_set():
                return
            bot = ManagedBotProcess(
                project_id=project_id,
                job_id=job_id,
                workspace=workspace,
                startup_command=job["startupCommand"],
                env_vars=job.get("envVars") or {},
                cpu_limit_cores=float(job.get("cpuLimitCores", 0.25)),
                memory_limit_mb=int(job.get("memoryLimitMb", 256)),
                storage_limit_mb=int(job.get("storageLimitMb", 512)),
                auto_restart=bool(job.get("autoRestart", True)),
                health_check_interval_sec=int(job.get("healthCheckIntervalSec", 30)),
                execution_mode=self.execution_mode,
                data_dir=data_dir,
            )
            self.install_requirements_if_needed(bot)
            self.spawn_bot_process(bot)

            with self.lock:
                self.bots[project_id] = bot

            # Brief health settle window to confirm the process did not crash immediately
            time.sleep(0.5)
            poll_result = bot.process.poll() if bot.process else -1
            self.flush_bot_logs(bot)

            if poll_result is not None:
                with self.lock:
                    if self.bots.get(project_id) is bot:
                        self.bots.pop(project_id, None)
                if self.client:
                    self.client.post(
                        f"/api/workers/jobs/{job_id}/status",
                        {
                            "status": "failed",
                            "summary": f"Process exited immediately with code {poll_result}",
                            "exitCode": poll_result,
                            "pid": None,
                            "containerId": None,
                            "healthOk": False,
                        },
                    )
                return

            if self.client:
                self.client.post(
                    f"/api/workers/jobs/{job_id}/status",
                    {
                        "status": "running",
                        "summary": f"Running real process PID {bot.process.pid} ({self.execution_mode})",
                        "exitCode": None,
                        "pid": bot.process.pid,
                        "containerId": bot.container_id,
                        "restartCount": bot.restart_count,
                        "healthOk": True,
                    },
                )
        except Exception as exc:
            if self.client:
                self.client.post(
                    f"/api/workers/jobs/{job_id}/status",
                    {
                        "status": "failed",
                        "summary": f"Deployment failed: {str(exc)[:300]}",
                        "exitCode": 1,
                        "pid": None,
                        "containerId": None,
                        "healthOk": False,
                    },
                )

    def sample_and_supervise(self) -> None:
        now = time.time()
        with self.lock:
            bots_snapshot = list(self.bots.values())

        for bot in bots_snapshot:
            proj_lock = self._get_project_lock(bot.project_id)
            # Non-blocking lock acquisition: skip if a job thread is currently modifying this bot
            if not proj_lock.acquire(blocking=False):
                continue
            try:
                with self.lock:
                    if self.bots.get(bot.project_id) is not bot or bot.stopping:
                        continue
                self.flush_bot_logs(bot)

                # Non-blocking scheduled crash recovery check
                if bot.awaiting_restart:
                    if bot.next_restart_at is not None and now >= bot.next_restart_at and not self.shutdown_event.is_set():
                        try:
                            self.spawn_bot_process(bot)
                            bot.enqueue_log(
                                "system",
                                f"Recovered after crash; running PID {bot.process.pid} (restart #{bot.restart_count}).",
                            )
                            self.flush_bot_logs(bot)
                            if self.client:
                                try:
                                    self.client.post(
                                        f"/api/workers/jobs/{bot.job_id}/status",
                                        {
                                            "status": "running",
                                            "summary": f"Recovered after crash; running PID {bot.process.pid} (restart #{bot.restart_count})",
                                            "exitCode": None,
                                            "pid": bot.process.pid,
                                            "containerId": bot.container_id,
                                            "restartCount": bot.restart_count,
                                            "healthOk": True,
                                        },
                                    )
                                except Exception:
                                    pass
                        except Exception as exc:
                            bot.enqueue_log("stderr", f"Auto-restart failed: {exc}")
                            self.flush_bot_logs(bot)
                            if bot.auto_restart and bot.restart_count < len(self.backoff_schedule_sec):
                                delay = self.backoff_schedule_sec[bot.restart_count]
                                bot.restart_count += 1
                                bot.next_restart_at = now + delay
                            else:
                                with self.lock:
                                    if self.bots.get(bot.project_id) is bot:
                                        self.bots.pop(bot.project_id, None)
                    continue

                if not bot.process:
                    continue

                rc = bot.process.poll()
                if rc is not None:
                    # Crash detected — schedule non-blocking backoff instead of sleeping inside the loop
                    if bot.auto_restart and bot.restart_count < len(self.backoff_schedule_sec):
                        delay = self.backoff_schedule_sec[bot.restart_count]
                        bot.restart_count += 1
                        bot.awaiting_restart = True
                        bot.next_restart_at = now + delay
                        bot.enqueue_log(
                            "system",
                            f"Unexpected exit (code {rc}). Scheduled non-blocking auto-restart in {delay}s (attempt {bot.restart_count}).",
                        )
                        self.flush_bot_logs(bot)
                        if self.client:
                            try:
                                self.client.post(
                                    f"/api/workers/jobs/{bot.job_id}/status",
                                    {
                                        "status": "crashed",
                                        "summary": f"Unexpected exit (code {rc}); auto-restart #{bot.restart_count} scheduled in {delay}s",
                                        "exitCode": rc,
                                        "pid": None,
                                        "containerId": None,
                                        "restartCount": bot.restart_count,
                                        "healthOk": False,
                                    },
                                )
                            except Exception:
                                pass
                    else:
                        with self.lock:
                            if self.bots.get(bot.project_id) is bot:
                                self.bots.pop(bot.project_id, None)
                        if self.client:
                            try:
                                self.client.post(
                                    f"/api/workers/jobs/{bot.job_id}/status",
                                    {
                                        "status": "crashed",
                                        "summary": f"Process crashed with exit code {rc} (auto-restart exhausted or disabled)",
                                        "exitCode": rc,
                                        "pid": None,
                                        "containerId": None,
                                        "restartCount": bot.restart_count,
                                        "healthOk": False,
                                    },
                                )
                            except Exception:
                                pass
                    continue

                # Reset restart counter once the bot has stayed healthy across the stable uptime window
                if bot.restart_count > 0 and (now - bot.started_at) >= self.stable_uptime_reset_sec:
                    previous = bot.restart_count
                    bot.restart_count = 0
                    bot.enqueue_log(
                        "system",
                        f"Stable uptime reached ({int(now - bot.started_at)}s); reset restart counter from {previous} to 0.",
                    )
                    self.flush_bot_logs(bot)
                    if self.client:
                        try:
                            self.client.post(
                                f"/api/workers/jobs/{bot.job_id}/status",
                                {
                                    "status": "running",
                                    "summary": f"Stable uptime reached; reset restart counter from {previous} to 0",
                                    "exitCode": None,
                                    "pid": bot.process.pid,
                                    "containerId": bot.container_id,
                                    "restartCount": 0,
                                    "healthOk": True,
                                },
                            )
                        except Exception:
                            pass

                # Measure real OS telemetry from /proc/<pid> and combined workspace + persistent /data storage
                pid = bot.process.pid
                rss_mb = read_proc_rss_mb(pid)
                data_mb = measure_dir_mb(bot.data_dir) if bot.data_dir is not None else 0.0
                storage_mb = round(measure_dir_mb(bot.workspace) + data_mb, 4)
                if storage_mb > float(bot.storage_limit_mb):
                    bot.enqueue_log(
                        "stderr",
                        f"Storage quota exceeded ({storage_mb} MB > {bot.storage_limit_mb} MB). Stopping process.",
                    )
                    self.stop_bot_process(bot.project_id, timeout_sec=3.0)
                    if self.client:
                        try:
                            self.client.post(
                                f"/api/workers/jobs/{bot.job_id}/status",
                                {
                                    "status": "failed",
                                    "summary": f"Stopped: workspace exceeded {bot.storage_limit_mb} MB quota ({storage_mb} MB used)",
                                    "exitCode": 137,
                                    "pid": None,
                                    "containerId": None,
                                    "healthOk": False,
                                },
                            )
                        except Exception:
                            pass
                    continue
                ticks = read_proc_cpu_ticks(pid)
                cpu_percent = 0.0
                if ticks is not None and bot.last_cpu_ticks is not None:
                    elapsed = max(0.05, now - bot.last_cpu_sample_ts)
                    delta_ticks = max(0, ticks - bot.last_cpu_ticks)
                    cpu_percent = (delta_ticks / float(self.clk_tck)) / elapsed * 100.0
                bot.last_cpu_ticks = ticks
                bot.last_cpu_sample_ts = now

                if self.client:
                    try:
                        self.client.post(
                            f"/api/workers/projects/{bot.project_id}/metrics",
                            {
                                "cpuPercent": round(cpu_percent, 2),
                                "memoryMb": rss_mb,
                                "storageMb": storage_mb,
                                "uptimeSec": round(now - bot.started_at),
                                "healthy": True,
                            },
                        )
                    except Exception:
                        pass
            finally:
                proj_lock.release()

    def send_heartbeat(self) -> None:
        if not self.client:
            return
        total_mb, free_mb = read_host_memory_mb()
        with self.lock:
            active_count = len(self.bots)
        try:
            self.client.post(
                "/api/workers/heartbeat",
                {
                    "executionMode": self.execution_mode,
                    "dockerAvailable": self.docker_available,
                    "hostname": platform.node() or "unknown",
                    "pythonVersion": f"Python {platform.python_version()}",
                    "cpuCores": os.cpu_count() or 1,
                    "memoryTotalMb": total_mb,
                    "memoryFreeMb": free_mb,
                    "activeProjects": active_count,
                },
            )
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                print(
                    f"[worker] Heartbeat rejected (HTTP {exc.code}): verify WORKER_ID and rotated/revoked token.",
                    file=sys.stderr,
                    flush=True,
                )
        except Exception:
            pass

    def dispatch_job_async(self, job: dict) -> threading.Thread:
        project_id = str(job.get("projectId", ""))
        proj_lock = self._get_project_lock(project_id)
        with self.lock:
            self._in_flight_jobs += 1
            if project_id:
                self._active_job_projects[project_id] = self._active_job_projects.get(project_id, 0) + 1

        def _runner() -> None:
            try:
                with self._job_semaphore:
                    with proj_lock:
                        try:
                            self.handle_job(job)
                        except Exception as exc:
                            print(f"[worker] Unhandled job error for {job.get('id')}: {exc}", file=sys.stderr, flush=True)
            finally:
                with self.lock:
                    self._in_flight_jobs = max(0, self._in_flight_jobs - 1)
                    if project_id and project_id in self._active_job_projects:
                        remaining = self._active_job_projects[project_id] - 1
                        if remaining <= 0:
                            self._active_job_projects.pop(project_id, None)
                        else:
                            self._active_job_projects[project_id] = remaining

        thread = threading.Thread(target=_runner, name=f"job-{job.get('id', 'unknown')}", daemon=True)
        with self.lock:
            self._job_threads = [t for t in self._job_threads if t.is_alive()]
            self._job_threads.append(thread)
        thread.start()
        return thread

    def reconcile_with_control_plane(self) -> Optional[dict]:
        if not self.client:
            return None
        with self.lock:
            active_ids = sorted(set(self.bots.keys()) | set(self._active_job_projects.keys()))
        try:
            res = self.client.post("/api/workers/reconcile", {"activeProjectIds": active_ids})
            for stop_id in res.get("stopProjectIds") or []:
                stop_pid = str(stop_id)
                proj_lock = self._get_project_lock(stop_pid)
                with proj_lock:
                    self.stop_bot_process(stop_pid, timeout_sec=3.0)
            self._needs_reconcile = False
            return res
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                print(
                    f"[worker] Reconcile rejected (HTTP {exc.code}): verify WORKER_ID and token.",
                    file=sys.stderr,
                    flush=True,
                )
            return None
        except Exception:
            return None

    def _heartbeat_loop(self) -> None:
        while not self.shutdown_event.is_set():
            self.send_heartbeat()
            self.shutdown_event.wait(self.heartbeat_interval)

    def shutdown(self) -> None:
        self.shutdown_event.set()
        with self.lock:
            threads_snapshot = list(self._job_threads)
            bot_ids = list(self.bots.keys())
        for project_id in bot_ids:
            self.stop_bot_process(project_id, timeout_sec=3.0)
        for t in threads_snapshot:
            if t.is_alive():
                t.join(timeout=2.0)
        # Re-stop any bot that finished spawning during shutdown
        with self.lock:
            remaining_ids = list(self.bots.keys())
        for project_id in remaining_ids:
            self.stop_bot_process(project_id, timeout_sec=3.0)
        if self._heartbeat_thread and self._heartbeat_thread.is_alive():
            self._heartbeat_thread.join(timeout=2.0)

    def run_forever(self) -> None:
        # Send an immediate heartbeat and keep heartbeats on an independent daemon thread
        self.send_heartbeat()
        if self.client:
            self.reconcile_with_control_plane()
        self._heartbeat_thread = threading.Thread(target=self._heartbeat_loop, name="worker-heartbeat", daemon=True)
        self._heartbeat_thread.start()

        while not self.shutdown_event.is_set():
            if self.client:
                if self._needs_reconcile:
                    self.reconcile_with_control_plane()
                with self.lock:
                    has_capacity = self._in_flight_jobs < self.max_concurrent_jobs
                if has_capacity:
                    try:
                        res = self.client.post("/api/workers/jobs/claim", {})
                        job = res.get("job")
                        if job:
                            self.dispatch_job_async(job)
                    except urllib.error.HTTPError as exc:
                        if exc.code in (401, 403):
                            print(
                                f"[worker] Job poll rejected (HTTP {exc.code}): worker credentials invalid or revoked.",
                                file=sys.stderr,
                                flush=True,
                            )
                        elif exc.code == 409:
                            self.send_heartbeat()
                    except urllib.error.URLError:
                        self._needs_reconcile = True
                    except Exception:
                        pass

            self.sample_and_supervise()
            self.shutdown_event.wait(self.poll_interval)


def main() -> int:
    control_url = os.environ.get("CONTROL_PLANE_URL", "").strip()
    worker_id = os.environ.get("WORKER_ID", "").strip()
    worker_token = os.environ.get("WORKER_TOKEN", "").strip()
    workspace_root = pathlib.Path(os.environ.get("WORKER_WORKSPACE_ROOT", "./data/worker-runtime"))
    poll_interval = float(os.environ.get("WORKER_POLL_INTERVAL_SEC", "2"))
    heartbeat_interval = float(os.environ.get("WORKER_HEARTBEAT_INTERVAL_SEC", "5"))

    if not control_url or not worker_id or not worker_token:
        print(
            "Missing required environment variables: CONTROL_PLANE_URL, WORKER_ID, WORKER_TOKEN",
            file=sys.stderr,
        )
        return 2

    client = ControlPlaneClient(control_url, worker_id, worker_token)
    daemon = WorkerDaemon(
        client=client,
        workspace_root=workspace_root,
        poll_interval=poll_interval,
        heartbeat_interval=heartbeat_interval,
    )

    def handle_signal(_signum, _frame):
        daemon.shutdown()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    print(
        f"SMART VPS HOSTING worker {worker_id} started "
        f"(mode={daemon.execution_mode}, docker={daemon.docker_available})",
        flush=True,
    )
    daemon.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
