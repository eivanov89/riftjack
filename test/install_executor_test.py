import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


repo = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("install_executor", repo / "scripts/install-executor.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class ExecutorInstallTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.instance = Path(tmp.name)
        (self.instance / "workspace").mkdir()
        instance = patch.object(installer, "INSTANCE", self.instance)
        instance.start()
        self.addCleanup(instance.stop)
        self.bot = "@executor:example.org"
        self.owner = "@owner:example.org"
        self.agent = "@builder:example.org"
        self.room = "!build:example.org"
        self.token = "device#token=with-special-characters"
        self.requests = []

    def matrix(self, server, endpoint, token=None, payload=None):
        self.assertEqual(server, "https://matrix.example.org")
        self.requests.append(endpoint)
        if endpoint == "login":
            self.assertEqual(payload["identifier"]["user"], self.bot)
            self.assertEqual(payload["password"], "secret")
            return {"access_token": self.token}
        self.assertEqual(token, self.token)
        if endpoint == "account/whoami":
            return {"user_id": self.bot, "device_id": "BUILD"}
        self.assertEqual(endpoint, "createRoom")
        self.assertEqual(payload["invite"], [self.owner, self.agent])
        self.assertEqual(payload["power_level_content_override"]["users"][self.owner], 100)
        self.assertEqual(payload["preset"], "private_chat")
        self.assertEqual(payload["room_version"], "11")
        state = {event["type"]: event["content"] for event in payload["initial_state"]}
        self.assertEqual(state["m.room.encryption"]["algorithm"], "m.megolm.v1.aes-sha2")
        self.assertEqual(state["m.room.history_visibility"]["history_visibility"], "joined")
        return {"room_id": self.room}

    def wizard(self, answers, secrets=(), matrix=None):
        out = io.StringIO()
        with patch("builtins.input", side_effect=answers), patch.object(installer.getpass, "getpass", side_effect=secrets), \
                patch.object(installer, "matrix", side_effect=matrix or self.matrix), contextlib.redirect_stdout(out):
            installer.configure()
        self.assertNotIn(self.token, out.getvalue())

    def test_create_room_and_preserve_instance_on_rerun(self):
        self.wizard(["https://matrix.example.org/", self.bot, self.owner, self.agent, ""], ["secret"])
        self.assertEqual(self.requests, ["login", "account/whoami", "createRoom"])
        policy = self.instance / "policy.json"
        env = self.instance / ".env"
        self.assertEqual(json.loads(policy.read_text()), {
            "workspace": str(self.instance / "workspace"), "mode": "limited", "sudoActions": {},
            "senders": [self.owner, self.agent], "rooms": [self.room]})
        self.assertEqual(env.stat().st_mode & 0o777, 0o600)
        self.assertEqual(policy.stat().st_mode & 0o777, 0o600)
        cmd = ["node", "--env-file=.env"]
        clean_env = {k: v for k, v in os.environ.items() if not k.startswith(("MATRIX_", "EXECUTOR_"))}
        token = subprocess.check_output([*cmd, "-p", "process.env.MATRIX_ACCESS_TOKEN"], cwd=self.instance, env=clean_env, text=True)
        self.assertEqual(token.rstrip(), self.token)
        subprocess.run([*cmd, "--import", str(repo / "node_modules/tsx/dist/loader.mjs"),
                        str(repo / "src/executor-main.ts"), "--check-config"], cwd=self.instance, env=clean_env, check=True)
        before = [p.read_bytes() for p in (env, policy)]
        self.wizard([])
        self.assertEqual([p.read_bytes() for p in (env, policy)], before)
        self.assertEqual(len(self.requests), 3)

    def test_ambiguous_room_creation_resumes_with_existing_room_and_same_device(self):
        def network(server, endpoint, token=None, payload=None):
            if endpoint == "createRoom":
                raise TimeoutError("Reply lost")
            return self.matrix(server, endpoint, token, payload)
        with self.assertRaises(TimeoutError):
            self.wizard(["https://matrix.example.org", self.bot, self.owner, "", ""], ["", self.token], network)
        env = (self.instance / ".env").read_bytes()
        self.wizard([self.owner, "", self.room])
        self.assertEqual(self.requests, ["account/whoami"])
        self.assertEqual((self.instance / ".env").read_bytes(), env)
        self.assertEqual(json.loads((self.instance / "policy.json").read_text())["rooms"], [self.room])

    def test_reject_wrong_account_or_missing_device_before_saving_secret(self):
        for identity in ({"user_id": self.bot}, {"device_id": "D", "user_id": self.owner}):
            with self.subTest(identity=identity), self.assertRaisesRegex(ValueError, "device"):
                self.wizard(["https://matrix.example.org", self.bot], ["", self.token], lambda *args: identity)
            self.assertFalse((self.instance / ".env").exists())
