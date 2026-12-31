import base64
import pathlib
import tempfile
import time
import unittest
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import worker as w


class TestPythonWorker(unittest.TestCase):
    def test_redact_secrets_and_telegram_tokens(self):
        fake_token = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij"
        msg = f"Started bot with token={fake_token} and db=supersecretvalue123"
        redacted = w.redact_secrets(msg, ["supersecretvalue123"])
        self.assertNotIn(fake_token, redacted)
        self.assertNotIn("supersecretvalue123", redacted)
        self.assertIn("[REDACTED_BOT_TOKEN]", redacted)
        self.assertIn("[REDACTED_SECRET]", redacted)

    def test_startup_command_validation_blocks_injection(self):
        argv = w.validate_startup_command("python3 bot.py --verbose")
        self.assertEqual(argv[0], sys.executable)
        self.assertIn("bot.py", argv)
        with self.assertRaises(ValueError):
            w.validate_startup_command("python3 bot.py; rm -rf /")
        with self.assertRaises(ValueError):
            w.validate_startup_command("bash -c id")
        with self.assertRaises(ValueError):
            w.validate_startup_command("python3 ../../etc/passwd")

    def test_path_confinement_blocks_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            safe = w.resolve_confined_path(base, "sub/bot.py")
            self.assertTrue(str(safe).startswith(str(base.resolve())))
            with self.assertRaises(ValueError):
                w.resolve_confined_path(base, "../escape.py")
            with self.assertRaises(ValueError):
                w.resolve_confined_path(base, "sub/../../escape.py")

    def test_real_subprocess_lifecycle_and_metrics(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            script = (
                "import os, time\n"
                "# " + ("x" * 2048) + "\n"
                "print('BOT_READY env=' + os.environ.get('TEST_KEY', 'missing'), flush=True)\n"
                "time.sleep(10)\n"
            )
            workspace = daemon.write_workspace_files(
                "proj_test_1",
                {"bot.py": base64.b64encode(script.encode("utf-8")).decode("ascii")},
            )
            bot = w.ManagedBotProcess(
                project_id="proj_test_1",
                job_id="job_1",
                workspace=workspace,
                startup_command="python3 bot.py",
                env_vars={"TEST_KEY": "my_secret_val_99"},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=256,
                auto_restart=False,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
            )
            daemon.spawn_bot_process(bot)
            daemon.bots["proj_test_1"] = bot
            time.sleep(0.4)
            self.assertIsNone(bot.process.poll(), "Real Python process should still be running")

            rss = w.read_proc_rss_mb(bot.process.pid)
            self.assertGreater(rss, 0.0, "Real /proc VmRSS should be > 0 MB")

            disk_mb = w.measure_dir_mb(workspace)
            self.assertGreater(disk_mb, 0.0)

            exit_code = daemon.stop_bot_process("proj_test_1", timeout_sec=3.0)
            self.assertIsNotNone(exit_code)
            self.assertNotIn("proj_test_1", daemon.bots)
            logs = bot.drain_logs()
            joined = "\n".join(line["message"] for line in logs)
            self.assertIn("BOT_READY", joined)
            self.assertNotIn("my_secret_val_99", joined)
            self.assertIn("[REDACTED_SECRET]", joined)

    def test_sanitized_env_blocks_dangerous_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            env = daemon.build_sanitized_env({
                "TELEGRAM_BOT_TOKEN": "safe_value",
                "LD_PRELOAD": "/tmp/evil.so",
                "PYTHONPATH": "/tmp/evil",
                "PATH": "/tmp/evil",
            })
            self.assertEqual(env["TELEGRAM_BOT_TOKEN"], "safe_value")
            self.assertNotIn("LD_PRELOAD", env)
            self.assertNotIn("PYTHONPATH", env)
            self.assertNotEqual(env["PATH"], "/tmp/evil")

    def test_workspace_storage_quota_enforcement(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            oversized = base64.b64encode(b"a" * (2 * 1024 * 1024)).decode("ascii")
            with self.assertRaises(ValueError):
                daemon.write_workspace_files("proj_quota", {"big.py": oversized}, storage_limit_mb=1)

    def test_github_clone_rejects_unsafe_urls_and_branches(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            with self.assertRaises(ValueError):
                daemon.clone_github_repo("proj_gh", "http://127.0.0.1/repo", "main", 512)
            with self.assertRaises(ValueError):
                daemon.clone_github_repo("proj_gh", "https://github.com/owner/repo", "../bad", 512)

    def test_non_blocking_crash_recovery_and_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
                backoff_schedule_sec=[0.25, 0.5],
            )
            crash_script = "import sys\nsys.exit(42)\n"
            healthy_script = "import time\ntime.sleep(10)\n"
            ws_crash = daemon.write_workspace_files(
                "proj_crash",
                {"bot.py": base64.b64encode(crash_script.encode("utf-8")).decode("ascii")},
            )
            ws_ok = daemon.write_workspace_files(
                "proj_ok",
                {"bot.py": base64.b64encode(healthy_script.encode("utf-8")).decode("ascii")},
            )
            bot_crash = w.ManagedBotProcess(
                project_id="proj_crash",
                job_id="job_crash",
                workspace=ws_crash,
                startup_command="python3 bot.py",
                env_vars={},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=256,
                auto_restart=True,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
            )
            bot_ok = w.ManagedBotProcess(
                project_id="proj_ok",
                job_id="job_ok",
                workspace=ws_ok,
                startup_command="python3 bot.py",
                env_vars={},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=256,
                auto_restart=False,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
            )
            try:
                daemon.spawn_bot_process(bot_crash)
                daemon.spawn_bot_process(bot_ok)
                daemon.bots["proj_crash"] = bot_crash
                daemon.bots["proj_ok"] = bot_ok
                first_pid = bot_crash.process.pid

                # Wait for crashing process to exit cleanly
                bot_crash.process.wait(timeout=2.0)

                start = time.monotonic()
                daemon.sample_and_supervise()
                elapsed = time.monotonic() - start
                self.assertLess(elapsed, 0.15, "Crash recovery must schedule backoff without blocking")
                self.assertTrue(bot_crash.awaiting_restart)
                self.assertEqual(bot_crash.restart_count, 1)
                self.assertIsNotNone(bot_crash.next_restart_at)
                self.assertIsNone(bot_ok.process.poll(), "Healthy bot must stay running unaffected")

                # Wait until backoff window elapses, then supervise respawns non-blockingly
                time.sleep(0.32)
                daemon.sample_and_supervise()
                self.assertFalse(bot_crash.awaiting_restart)
                self.assertIsNotNone(bot_crash.process)
                self.assertNotEqual(bot_crash.process.pid, first_pid)

                # Schedule another crash restart and confirm stop_bot_process cancels it
                bot_crash.process.wait(timeout=2.0)
                daemon.sample_and_supervise()
                self.assertTrue(bot_crash.awaiting_restart)
                daemon.stop_bot_process("proj_crash", timeout_sec=2.0)
                self.assertFalse(bot_crash.awaiting_restart)
                self.assertNotIn("proj_crash", daemon.bots)
            finally:
                daemon.shutdown()

    def test_independent_job_processing_does_not_block_heartbeats(self):
        import threading

        class FakeClient:
            def __init__(self):
                self.lock = threading.Lock()
                self.heartbeats = []
                self.claimed = False

            def post(self, endpoint, payload):
                if endpoint == "/api/workers/heartbeat":
                    with self.lock:
                        self.heartbeats.append(time.monotonic())
                    return {"ok": True}
                if endpoint == "/api/workers/reconcile":
                    return {"ok": True, "stopProjectIds": []}
                if endpoint == "/api/workers/jobs/claim":
                    with self.lock:
                        if not self.claimed:
                            self.claimed = True
                            return {"job": {"id": "job_slow", "projectId": "proj_slow", "action": "deploy"}}
                    return {"job": None}
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            fake_client = FakeClient()
            daemon = w.WorkerDaemon(
                client=fake_client,
                workspace_root=pathlib.Path(tmp),
                poll_interval=0.05,
                heartbeat_interval=0.08,
                force_subprocess=True,
            )
            job_started = threading.Event()
            job_finished = threading.Event()
            job_end_ts = []

            def slow_handle(_job):
                job_started.set()
                time.sleep(0.42)
                job_end_ts.append(time.monotonic())
                job_finished.set()

            daemon.handle_job = slow_handle
            loop_thread = threading.Thread(target=daemon.run_forever, daemon=True)
            loop_thread.start()
            try:
                self.assertTrue(job_started.wait(timeout=2.0), "Slow job should start")
                self.assertTrue(job_finished.wait(timeout=3.0), "Slow job should complete")
                with fake_client.lock:
                    hb_during_job = [t for t in fake_client.heartbeats if t < job_end_ts[0]]
                self.assertGreaterEqual(
                    len(hb_during_job),
                    3,
                    f"Expected multiple heartbeats during slow job, got {len(hb_during_job)}",
                )
            finally:
                daemon.shutdown()
                loop_thread.join(timeout=2.0)

            # Verify per-project serialization lock prevents concurrent execution for same projectId
            overlap_detected = False
            in_flight = 0
            state_lock = threading.Lock()

            def check_serial(_job):
                nonlocal overlap_detected, in_flight
                with state_lock:
                    in_flight += 1
                    if in_flight > 1:
                        overlap_detected = True
                time.sleep(0.1)
                with state_lock:
                    in_flight -= 1

            daemon.handle_job = check_serial
            t1 = daemon.dispatch_job_async({"id": "j1", "projectId": "proj_same"})
            t2 = daemon.dispatch_job_async({"id": "j2", "projectId": "proj_same"})
            t1.join(timeout=2.0)
            t2.join(timeout=2.0)
            self.assertFalse(overlap_detected, "Jobs for the same project must not overlap")

    def test_restart_counter_resets_after_stable_uptime(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
                stable_uptime_reset_sec=0.2,
            )
            ws = daemon.write_workspace_files(
                "proj_stable",
                {"bot.py": base64.b64encode(b"import time\ntime.sleep(10)\n").decode("ascii")},
            )
            bot = w.ManagedBotProcess(
                project_id="proj_stable",
                job_id="job_stable",
                workspace=ws,
                startup_command="python3 bot.py",
                env_vars={},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=256,
                auto_restart=True,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
            )
            try:
                daemon.spawn_bot_process(bot)
                daemon.bots["proj_stable"] = bot
                bot.restart_count = 3
                bot.started_at = time.time() - 1.0
                daemon.sample_and_supervise()
                self.assertEqual(bot.restart_count, 0)
                logs = "\n".join(line["message"] for line in bot.drain_logs())
                self.assertIn("reset restart counter from 3 to 0", logs)
            finally:
                daemon.shutdown()

    def test_persistent_writable_data_dir_and_quota(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=None,
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            # User env must not override managed BOT_DATA_DIR
            env = daemon.build_sanitized_env({"BOT_DATA_DIR": "/tmp/hijack", "SAFE": "1"})
            self.assertNotIn("BOT_DATA_DIR", env)
            self.assertEqual(env["SAFE"], "1")

            script = (
                "import os, pathlib, time\n"
                "p = pathlib.Path(os.environ['BOT_DATA_DIR']) / 'counter.txt'\n"
                "val = int(p.read_text()) + 1 if p.exists() else 1\n"
                "p.write_text(str(val))\n"
                "print(f'COUNT={val}', flush=True)\n"
                "time.sleep(5)\n"
            )
            ws = daemon.write_workspace_files(
                "proj_data",
                {"bot.py": base64.b64encode(script.encode("utf-8")).decode("ascii")},
            )
            bot = w.ManagedBotProcess(
                project_id="proj_data",
                job_id="job_data",
                workspace=ws,
                startup_command="python3 bot.py",
                env_vars={},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=64,
                auto_restart=False,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
            )
            try:
                daemon.spawn_bot_process(bot)
                daemon.bots["proj_data"] = bot
                self.assertIsNotNone(bot.data_dir)
                self.assertTrue(str(bot.data_dir).startswith(str(daemon.data_root.resolve())))
                time.sleep(0.35)
                daemon.stop_bot_process("proj_data", timeout_sec=2.0)
                counter_file = bot.data_dir / "counter.txt"
                self.assertTrue(counter_file.exists())
                self.assertEqual(counter_file.read_text().strip(), "1")

                # Respawn and confirm persisted data survives across restarts
                daemon.spawn_bot_process(bot)
                daemon.bots["proj_data"] = bot
                time.sleep(0.35)
                daemon.stop_bot_process("proj_data", timeout_sec=2.0)
                self.assertEqual(counter_file.read_text().strip(), "2")

                # Verify docker command mounts workspace :ro and data_dir as /data:rw
                docker_cmd = daemon.build_docker_command(bot, {"BOT_DATA_DIR": "/data"}, ["python3", "bot.py"])
                self.assertIn(f"{bot.workspace}:/app:ro", docker_cmd)
                self.assertIn(f"{bot.data_dir}:/data:rw", docker_cmd)

                # Verify data_dir bytes count toward storage_limit_mb enforcement
                (bot.data_dir / "blob.bin").write_bytes(b"z" * (2 * 1024 * 1024))
                bot.storage_limit_mb = 1
                daemon.spawn_bot_process(bot)
                daemon.bots["proj_data"] = bot
                daemon.sample_and_supervise()
                self.assertNotIn("proj_data", daemon.bots)
            finally:
                daemon.shutdown()

    def test_worker_reconcile_stops_stale_projects(self):
        captured = {}

        class FakeReconcileClient:
            def post(self, endpoint, payload):
                captured["endpoint"] = endpoint
                captured["payload"] = payload
                return {"ok": True, "stopProjectIds": ["proj_stale"]}

        with tempfile.TemporaryDirectory() as tmp:
            daemon = w.WorkerDaemon(
                client=FakeReconcileClient(),
                workspace_root=pathlib.Path(tmp),
                force_subprocess=True,
            )
            script_b64 = base64.b64encode(b"import time\ntime.sleep(10)\n").decode("ascii")
            for pid in ("proj_keep", "proj_stale"):
                ws = daemon.write_workspace_files(pid, {"bot.py": script_b64})
                bot = w.ManagedBotProcess(
                    project_id=pid,
                    job_id=f"job_{pid}",
                    workspace=ws,
                    startup_command="python3 bot.py",
                    env_vars={},
                    cpu_limit_cores=0.25,
                    memory_limit_mb=128,
                    storage_limit_mb=64,
                    auto_restart=False,
                    health_check_interval_sec=30,
                    execution_mode="local-subprocess",
                )
                daemon.spawn_bot_process(bot)
                daemon.bots[pid] = bot
            try:
                res = daemon.reconcile_with_control_plane()
                self.assertEqual(captured["endpoint"], "/api/workers/reconcile")
                self.assertEqual(set(captured["payload"]["activeProjectIds"]), {"proj_keep", "proj_stale"})
                self.assertEqual(res["stopProjectIds"], ["proj_stale"])
                self.assertIn("proj_keep", daemon.bots)
                self.assertNotIn("proj_stale", daemon.bots)
            finally:
                daemon.shutdown()

    def test_review_regressions_id_guard_host_mount_reset_sync_and_inflight_reconcile(self):
        import os

        posts = []

        class RecordingClient:
            def post(self, endpoint, payload):
                posts.append((endpoint, payload))
                if endpoint == "/api/workers/reconcile":
                    return {"ok": True, "stopProjectIds": []}
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DOCKER_HOST_WORKSPACE_ROOT"] = "/srv/host/workspaces"
            try:
                daemon = w.WorkerDaemon(
                    client=RecordingClient(),
                    workspace_root=pathlib.Path(tmp),
                    force_subprocess=True,
                    stable_uptime_reset_sec=0.1,
                )
            finally:
                os.environ.pop("DOCKER_HOST_WORKSPACE_ROOT", None)

            # 1. Reserved _data ID rejected
            with self.assertRaises(ValueError):
                daemon.ensure_project_data_dir("_data")
            with self.assertRaises(ValueError):
                daemon.write_workspace_files("_data", {"bot.py": base64.b64encode(b"x=1").decode("ascii")})

            # 2. Docker-in-Docker host path mapping translates both workspace and _data
            ws = daemon.write_workspace_files(
                "proj_map",
                {"bot.py": base64.b64encode(b"import time\ntime.sleep(10)\n").decode("ascii")},
            )
            data_dir = daemon.ensure_project_data_dir("proj_map")
            bot = w.ManagedBotProcess(
                project_id="proj_map",
                job_id="job_map",
                workspace=ws,
                startup_command="python3 bot.py",
                env_vars={},
                cpu_limit_cores=0.25,
                memory_limit_mb=128,
                storage_limit_mb=64,
                auto_restart=True,
                health_check_interval_sec=30,
                execution_mode="local-subprocess",
                data_dir=data_dir,
            )
            docker_cmd = daemon.build_docker_command(bot, {"BOT_DATA_DIR": "/data"}, ["python3", "bot.py"])
            self.assertIn("/srv/host/workspaces/proj_map:/app:ro", docker_cmd)
            self.assertIn("/srv/host/workspaces/_data/proj_map:/data:rw", docker_cmd)

            # 3. In-flight deploying project included in reconcile activeProjectIds
            with daemon.lock:
                daemon._active_job_projects["proj_deploying"] = 1
            daemon.reconcile_with_control_plane()
            rec_payloads = [p for ep, p in posts if ep == "/api/workers/reconcile"]
            self.assertIn("proj_deploying", rec_payloads[-1]["activeProjectIds"])
            with daemon.lock:
                daemon._active_job_projects.clear()

            # 4. Restart counter reset reports restartCount=0 to control plane, and held lock skips non-blockingly
            try:
                daemon.spawn_bot_process(bot)
                daemon.bots["proj_map"] = bot
                bot.restart_count = 2
                bot.started_at = time.time() - 1.0

                # While project lock is held, sample_and_supervise must skip immediately without resetting
                proj_lock = daemon._get_project_lock("proj_map")
                self.assertTrue(proj_lock.acquire(blocking=False))
                try:
                    t0 = time.monotonic()
                    daemon.sample_and_supervise()
                    self.assertLess(time.monotonic() - t0, 0.1)
                    self.assertEqual(bot.restart_count, 2)
                finally:
                    proj_lock.release()

                # Once lock is released, restart counter resets and reports restartCount=0
                daemon.sample_and_supervise()
                self.assertEqual(bot.restart_count, 0)
                status_updates = [p for ep, p in posts if ep == "/api/workers/jobs/job_map/status"]
                self.assertTrue(any(s.get("restartCount") == 0 for s in status_updates))
            finally:
                daemon.shutdown()


if __name__ == "__main__":
    unittest.main()
