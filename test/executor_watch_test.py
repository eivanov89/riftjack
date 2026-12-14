import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


repo = Path(__file__).resolve().parents[1]
script = repo / "scripts/executor-watch.py"
spec = importlib.util.spec_from_file_location("executor_watch", script)
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)


class WatchTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.now = 1700000000
        self.matrix = self.state / "matrix.json"
        self.matrix.touch()
        os.utime(self.matrix, (self.now, self.now))

    def inspect(self, status=None, idle=False, outbox=False):
        jobs = [] if status is None else [{"request": {"id": "build"}, "state": status, "wakeAt": self.now * 1000}]
        queue = {"version": 1, "jobs": jobs, "outbox": [{}] if outbox else []}
        (self.state / "queue.json").write_text(json.dumps(queue))
        return watch.inspect_queue(self.state, self.now, idle)

    def test_lock_by_target_across_processes(self):
        child = """
import runpy, sys
from pathlib import Path
m = runpy.run_path(sys.argv[1])
try:
    with m['locked'](Path(sys.argv[2]), sys.argv[3]):
        pass
except BlockingIOError:
    sys.exit(15)
"""
        for role, other in (("primary", "backup"), ("backup", "primary")):
            with watch.locked(self.state, role):
                for name, code in ((role, 15), (other, 0)):
                    result = subprocess.run([sys.executable, "-I", "-c", child, script, self.state, name])
                    self.assertEqual(result.returncode, code)
            with watch.locked(self.state, role):
                pass

    def test_idle_and_health_differ(self):
        self.assertEqual(self.inspect("succeeded", idle=True), 0)
        self.assertEqual(self.inspect("queued"), 0)
        self.assertEqual(self.inspect("queued", idle=True), 16)
        self.assertEqual(self.inspect(outbox=True, idle=True), 16)
        self.assertEqual(self.inspect("uncertain"), 11)
        self.assertEqual(self.inspect("starting", idle=True), 16)
        self.assertEqual(watch.inspect_queue(self.state, self.now + 31, False), 11)
        self.assertEqual(self.inspect("running"), 11)
        with self.assertRaises(ValueError):
            self.inspect("invalid", idle=True)

    def test_heartbeat_and_storage_age(self):
        directory = self.state / "jobs" / hashlib.sha256(b"build").hexdigest()
        directory.mkdir(parents=True)
        result = directory / "result.json"
        for age, code in ((3, 0), (91, 12)):
            result.write_text(json.dumps({"updated": (self.now - age) * 1000, "status": "running"}))
            self.assertEqual(self.inspect("running"), code)
        result.write_text(json.dumps({"status": "succeeded"}))
        self.assertEqual(self.inspect("running", idle=True), 16)
        os.utime(self.matrix, (self.now - 241, self.now - 241))
        self.assertEqual(self.inspect(), 13)

    def test_bad_files_are_not_followed(self):
        target = self.state / "unrelated"
        target.write_bytes(b"{}")
        link = self.state / "queue.json"
        link.symlink_to(target)
        with self.assertRaises(OSError):
            watch.read_record(link, 10)
        with self.assertRaises(ValueError):
            watch.read_record(target, 1)

    def test_peer_reads_only_a_recent_completed_systemd_check(self):
        result = {"ExecMainExitTimestampMonotonic": "99000000", "ExecMainCode": "1",
                  "ExecMainStatus": "0", "Result": "success"}
        with patch.object(watch.time, "monotonic", return_value=100):
            def read():
                with patch.object(watch, "properties", side_effect=[{"ActiveState": "active"}, result]) as query:
                    status = watch.health("backup")
                    self.assertEqual(query.call_args_list[0][0][0], "riftjack-watch@riftjack-executor-backup.timer")
                    return status
            self.assertEqual(read(), 0)
            result.update(ExecMainStatus="11", Result="exit-code")
            self.assertEqual(read(), 11)
            result.update(ExecMainCode="2", Result="signal")
            self.assertEqual(read(), 14)
            result.update(ExecMainExitTimestampMonotonic="1000000")
            self.assertEqual(read(), 17)
            with patch.object(watch, "properties", return_value={"ActiveState": "inactive"}):
                self.assertEqual(watch.health("primary"), 17)

    def test_unknown_target_rejected_and_root_never_reads_a_queue(self):
        with patch.object(watch.os, "geteuid", return_value=0), patch.object(watch, "read_record") as record:
            with self.assertRaises(ValueError):
                watch.check("backup", False)
            record.assert_not_called()
        run = subprocess.run([sys.executable, "-I", script, "watch", "other"], capture_output=True)
        self.assertEqual(run.returncode, 2)

    @unittest.skipUnless(sys.platform == "linux" and shutil.which("systemd-analyze"), "systemd required")
    def test_instantiated_units(self):
        for service in watch.ACCOUNTS.values():
            units = []
            for suffix in ("service", "timer"):
                path = self.state / f"riftjack-watch@{service}.{suffix}"
                shutil.copyfile(repo / "scripts/systemd" / f"riftjack-watch@.{suffix}", path)
                units.append(path)
            subprocess.run(["systemd-analyze", "verify", *units], check=True, timeout=30)
