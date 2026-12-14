#!/usr/bin/env python3
"""Install the model-free Riftjack executor on a Debian/Ubuntu systemd host."""
import fcntl
import getpass
import grp
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
import time
import warnings
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request


REPOSITORY = "https://github.com/reikairo/riftjack.git"
PRIMARY = "riftjack-executor"


def select_service(backup):
    # The installer and the unprivileged provisioning subprocess must agree.
    global USER, SERVICE, HOME, INSTANCE, CODE, NODE, UNIT_PATH, UNIT
    USER = SERVICE = PRIMARY + ("-backup" if backup else "")
    HOME = Path("/var/lib") / USER
    INSTANCE = HOME / "instance"
    CODE = HOME / "riftjack"
    NODE = HOME / "node"
    UNIT_PATH = Path("/etc/systemd/system") / (SERVICE + ".service")
    UNIT = f"""[Unit]
Description=Riftjack build executor
After=network-online.target
Wants=network-online.target

[Service]
User={USER}
Group={USER}
WorkingDirectory={INSTANCE}
Environment=PATH={NODE}/bin:/usr/local/bin:/usr/bin:/bin
ExecStart={NODE}/bin/node --env-file=.env --import {CODE}/node_modules/tsx/dist/loader.mjs {CODE}/src/executor-main.ts
Restart=on-failure
RestartSec=5
KillMode=process
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=multi-user.target
"""


select_service(False)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def ask(prompt, pattern):
    while True:
        value = input(prompt).strip()
        if re.fullmatch(pattern, value):
            return value
        print("Invalid value. Please try again.")


def dotenv(value):
    if not value or not value.isprintable():
        raise ValueError("Empty or non-printable configuration value.")
    for quote in ("'", '"', "`"):
        if quote not in value:
            return quote + value + quote
    raise ValueError("Value contains all supported .env delimiters.")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Credentials belong only to the homeserver entered by the owner.


def matrix(server, endpoint, token=None, payload=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = json.dumps(payload).encode() if payload is not None else None
    request = Request(server + "/_matrix/client/v3/" + endpoint, data=data, headers=headers)
    try:
        with build_opener(NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except HTTPError as error:
        raise ValueError(f"Matrix {endpoint} returned HTTP {error.code}. Check the homeserver URL, account and permissions.") from None


def write_private(path, text):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        f.write(text)
    os.replace(f.name, path)


def configure(other_bot=None):
    env = INSTANCE / ".env"
    policy = INSTANCE / "policy.json"
    pending = INSTANCE / ".creating-room"
    if other_bot and env.exists() and saved_bot() == other_bot:
        raise ValueError("The two executors require different Matrix accounts.")
    if policy.exists() and env.exists():
        print("Keeping the existing credentials, policy, workspace and encryption state.")
        return
    if policy.exists() or (not env.exists() and (INSTANCE / "state").exists() and any((INSTANCE / "state").iterdir())):
        raise ValueError("An incomplete existing instance contains a policy or device state. Restore its original .env before continuing.")
    user_pattern = r"@[^:\s]+:[^\s]+"
    if not env.exists():
        server = input("Matrix homeserver HTTPS URL (e.g. https://matrix.example.org): ").strip().rstrip("/")
        url = urlsplit(server)
        if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("Enter the HTTPS base URL of the homeserver.")
        bot = ask("Dedicated executor Matrix ID (@name:server): ", user_pattern)
        if bot == other_bot:
            raise ValueError("Use a separate Matrix account for the backup executor.")
        password = getpass.getpass("Executor account password (Enter to use a device access token): ")
        if password:
            token = matrix(server, "login", payload={"type": "m.login.password",
                "identifier": {"type": "m.id.user", "user": bot}, "password": password,
                "initial_device_display_name": "Riftjack build executor"})["access_token"]
        else:
            token = getpass.getpass("Executor device access token: ")
        me = matrix(server, "account/whoami", token)
        if me.get("user_id") != bot or not me.get("device_id"):
            raise ValueError("This token must belong to a device of the specified executor account.")
        values = {"MATRIX_HOMESERVER": server, "MATRIX_USER_ID": bot, "MATRIX_ACCESS_TOKEN": token,
                  "EXECUTOR_POLICY": str(policy), "EXECUTOR_DATA_DIR": str(INSTANCE / "state")}
        write_private(env, "".join(f"{k}={dotenv(v)}\n" for k, v in values.items()))
    else:
        # Resume the wizard after login without creating another Matrix device.
        saved = dict(line.split("=", 1) for line in env.read_text().splitlines())
        server, bot, token = (saved[key][1:-1] for key in ("MATRIX_HOMESERVER", "MATRIX_USER_ID", "MATRIX_ACCESS_TOKEN"))
    sender = ask("Your Matrix ID (allowed to run builds): ", user_pattern)
    if sender == bot:
        raise ValueError("Enter your own Matrix ID as the sender.")
    while True:
        others = input("Other trusted builders (space-separated Matrix IDs, or Enter for just you): ").split()
        if all(re.fullmatch(user_pattern, user) and user != bot for user in others):
            break
        print("Enter full Matrix IDs of people or agents allowed to run commands.")
    senders = list(dict.fromkeys([sender, *others]))
    print("Use an encrypted invite-only room with history visible from joining.")
    if pending.exists():
        print("A previous room creation was interrupted. Check your Matrix invitations and enter its room ID, or create a room yourself.")
        room = ask("Room ID (!id:server): ", r"![^:\s]+:[^\s]+")
    else:
        room = ask("Room ID (!id:server), or Enter to create a private build room and invite you: ", r"(?:![^:\s]+:[^\s]+)?")
    if not room:
        pending.touch(exist_ok=False)
        # The executor policy currently requires room IDs with a homeserver suffix.
        room = matrix(server, "createRoom", token, {"name": "Riftjack builds", "room_version": "11", "preset": "private_chat",
            "invite": senders, "power_level_content_override": {"users": {bot: 100, sender: 100}},
            "initial_state": [
                {"type": "m.room.encryption", "state_key": "", "content": {"algorithm": "m.megolm.v1.aes-sha2"}},
                {"type": "m.room.history_visibility", "state_key": "", "content": {"history_visibility": "joined"}}]})["room_id"]
        print("Accept the invitation in your Matrix client.")
    else:
        print(f"Invite {bot} to that room from {sender}.")
    write_private(policy, json.dumps({"workspace": str(INSTANCE / "workspace"), "mode": "limited",
        "rooms": [room], "senders": senders, "sudoActions": {}}, indent=2) + "\n")
    pending.unlink(missing_ok=True)
    print(f"Build room: {room}\nAfter startup, send this message in the room:\n"
          f'!exec {bot} {{"action":"run","id":"first-build-check","argv":["/usr/bin/uname","-m"]}}', flush=True)


def saved_bot():
    with (INSTANCE / ".env").open() as f:
        text = f.read(65537)
    values = [line.split("=", 1)[1] for line in text.splitlines() if line.startswith("MATRIX_USER_ID=")]
    if len(text) <= 65536 and len(values) == 1:
        value = values[0]
        if len(value) >= 2 and value[0] in "'\"`" and value[0] == value[-1]:
            value = value[1:-1]
        if re.fullmatch(r"@[^:\s]+:[^\s]+", value):
            return value
    raise ValueError("Cannot identify the installed executor account.")


def provision(arch, other_bot=None):
    # Everything here, including dependency installation, runs as the service user.
    os.umask(0o077)
    warnings.simplefilter("error", getpass.GetPassWarning)
    if not NODE.exists():
        base = "https://nodejs.org/dist/latest-v24.x"
        with tempfile.TemporaryDirectory(dir=HOME) as tmp:
            sums = run("curl", "-fsSL", base + "/SHASUMS256.txt", capture_output=True, text=True).stdout
            checksum, archive = next((line.split() for line in sums.splitlines() if
                re.fullmatch(r"[0-9a-f]{64}\s+node-v24\.\d+\.\d+-linux-" + arch + r"\.tar\.xz", line)), (None, None))
            if not archive:
                raise ValueError(f"No official Node.js 24 archive found for {arch}.")
            run("curl", "-fsSLo", archive, base + "/" + archive, cwd=tmp)
            run("sha256sum", "-c", "-", input=f"{checksum}  {archive}\n", text=True, cwd=tmp)
            run("tar", "-xJf", archive, cwd=tmp)
            (Path(tmp) / archive[:-7]).rename(NODE)
    os.environ["PATH"] = str(NODE / "bin") + ":/usr/local/bin:/usr/bin:/bin"
    if not CODE.exists():
        with tempfile.TemporaryDirectory(dir=HOME) as tmp:
            checkout = Path(tmp) / "checkout"
            run("git", "clone", "--depth", "1", "--branch", "main", REPOSITORY, checkout)
            checkout.rename(CODE)
    run("npm", "ci", "--include=dev", cwd=CODE)
    for name in ("state", "workspace"):
        (INSTANCE / name).mkdir(parents=True, exist_ok=True)
    configure(other_bot)
    run(NODE / "bin/node", "--env-file=.env", "--import", CODE / "node_modules/tsx/dist/loader.mjs",
        CODE / "src/executor-main.ts", "--check-config", cwd=INSTANCE)


def ready():
    end = time.monotonic() + 60
    while time.monotonic() < end:
        invocation = run("systemctl", "show", SERVICE, "-p", "InvocationID", "--value", text=True, capture_output=True).stdout.strip()
        if invocation:
            logs = subprocess.run(["journalctl", "-u", SERVICE, "_SYSTEMD_INVOCATION_ID=" + invocation,
                "--grep=^Executor started; mode ", "-n", "1", "-o", "cat", "--no-pager"], capture_output=True, text=True).stdout
            if "Executor started; mode " in logs and subprocess.run(["systemctl", "is-active", "--quiet", SERVICE]).returncode == 0:
                print(f"Executor online. Logs: sudo journalctl -fu {SERVICE}")
                return
        time.sleep(2)
    raise ValueError(f"Startup not confirmed in 60 seconds. Inspect sudo journalctl -u {SERVICE} -n 40.")


def provision_account(script, arch):
    options = []
    if USER != PRIMARY:
        # Read the primary account name as its owner. Never copy credentials.
        other = run("runuser", "-u", PRIMARY, "--", "env", "-i", "PATH=/usr/bin:/bin",
                    "/usr/bin/python3", "-I", script, "--account", cwd="/", timeout=10,
                    capture_output=True, text=True).stdout.strip()
        if not re.fullmatch(r"@[^:\s]+:[^\s]+", other):
            raise ValueError("Cannot identify the primary executor.")
        options = ["--backup", other]
    run("runuser", "--pty", "-u", USER, "--", "env", "-i", "PATH=/usr/bin:/bin", "HOME=" + str(HOME),
        "/usr/bin/python3", "-I", script, "--provision", arch, *options, cwd=HOME)


def install():
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine())
    if not arch or not Path("/etc/debian_version").exists() or not Path("/run/systemd/system").is_dir():
        raise ValueError("Use a 64-bit Debian or Ubuntu host running systemd (amd64 or arm64).")
    if os.geteuid() != 0:
        raise ValueError("Run the downloaded installer with sudo python3 -I.")
    if not sys.stdin.isatty():
        raise ValueError("Download the script to a file and run it from an interactive terminal.")
    with open("/run/riftjack-executor-install.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Some systemd versions return a nonzero exit code for a missing unit.
        unit = subprocess.run(["systemctl", "show", SERVICE, "-p", "FragmentPath", "-p", "LoadState"],
                              capture_output=True, text=True)
        properties = dict(line.split("=", 1) for line in unit.stdout.splitlines() if "=" in line)
        if unit.returncode and properties.get("LoadState") != "not-found":
            raise ValueError("Cannot inspect the executor unit: " + unit.stderr.strip())
        fragment = properties.get("FragmentPath")
        if UNIT_PATH.is_symlink() or (fragment and fragment != str(UNIT_PATH)) or (UNIT_PATH.exists() and UNIT_PATH.read_text() != UNIT):
            raise ValueError(f"An existing {SERVICE} service has a different configuration.")
        if UNIT_PATH.exists():
            run("systemctl", "daemon-reload")
            run("systemctl", "enable", "--now", SERVICE)
            ready()
            return
        if USER != PRIMARY:
            primary = pwd.getpwnam(PRIMARY)
            if not primary.pw_uid or not UNIT_PATH.with_name(PRIMARY + ".service").is_file():
                raise ValueError("Install the primary executor first.")
        run("apt-get", "update")
        run("apt-get", "install", "-y", "ca-certificates", "curl", "git", "xz-utils")
        try:
            account = pwd.getpwnam(USER)
        except KeyError:
            if os.path.lexists(HOME):
                raise ValueError(f"{HOME} already exists without its service user.")
            run("useradd", "--system", "--user-group", "--create-home", "--home-dir", HOME, "--shell", "/usr/sbin/nologin", USER)
            account = pwd.getpwnam(USER)
        if account.pw_uid == 0 or account.pw_dir != str(HOME) or account.pw_shell != "/usr/sbin/nologin" or grp.getgrgid(account.pw_gid).gr_name != USER:
            raise ValueError(f"An incompatible local account named {USER} already exists.")
        if USER != PRIMARY and (primary.pw_uid == account.pw_uid or primary.pw_gid == account.pw_gid):
            raise ValueError("The two service accounts must have different user and group IDs.")
        with tempfile.TemporaryDirectory(dir="/run") as tmp:
            script = Path(tmp) / "install.py"
            shutil.copyfile(__file__, script)
            script.chmod(0o644)
            Path(tmp).chmod(0o755)
            provision_account(script, arch)
        write_private(UNIT_PATH, UNIT)
        UNIT_PATH.chmod(0o644)
        run("systemctl", "daemon-reload")
        run("systemctl", "enable", "--now", SERVICE)
        ready()


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--account"] and os.geteuid() != 0:
            print(saved_bot())
        elif len(sys.argv) == 5 and sys.argv[1] == "--provision" and sys.argv[3] == "--backup" and os.geteuid() != 0:
            select_service(True)
            provision(sys.argv[2], sys.argv[4])
        elif len(sys.argv) == 3 and sys.argv[1] == "--provision" and os.geteuid() != 0:
            provision(sys.argv[2])
        elif sys.argv[1:] in ([], ["--backup"]):
            select_service(bool(sys.argv[1:]))
            install()
        else:
            raise ValueError("Usage: sudo python3 -I install-executor.py [--backup]")
    except (OSError, ValueError, KeyError, EOFError, getpass.GetPassWarning, subprocess.SubprocessError) as exc:
        sys.exit(f"Installation stopped: {exc}")
