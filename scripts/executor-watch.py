#!/usr/bin/env python3
"""Read-only checks for the two systemd executor installations."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess
import sys
import time


ACCOUNTS = {"primary": "riftjack-executor", "backup": "riftjack-executor-backup"}
TERMINAL = {"succeeded", "cancelled", "timed_out", "failed", "output_limit"}
RESULTS = {
    0: "ok", 10: "offline", 11: "uncertain job", 12: "stale runner",
    13: "stale Matrix storage", 14: "state unavailable", 15: "check already running",
    16: "queue busy", 17: "no recent check",
}


def read_record(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Expected a regular file")
        data = f.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Record too large")
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("Invalid record")
    return value


@contextmanager
def locked(directory, role):
    # Keep the inode between runs. Two timers starting together must not contend.
    path = directory / ("admin." + role + ".lock")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Invalid lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def inspect_queue(state, now, idle):
    queue = read_record(state / "queue.json", 32 << 20)
    if (queue.get("version") != 1 or not isinstance(queue.get("jobs"), list)
            or not isinstance(queue.get("outbox"), list)):
        raise ValueError("Unknown queue format")
    busy = bool(queue["outbox"])
    for job in queue["jobs"]:
        if not isinstance(job, dict):
            raise ValueError("Invalid job")
        status = job["state"]
        if status in TERMINAL:
            continue
        if status == "uncertain":
            return 11
        busy = True
        if status == "queued":
            continue
        if status not in ("starting", "running"):
            raise ValueError("Unknown job state")
        # Never follow a job directory supplied by the queue.
        key = hashlib.sha256(job["request"]["id"].encode()).hexdigest()
        try:
            result = read_record(state / "jobs" / key / "result.json", 16384)
        except FileNotFoundError:
            started = job.get("wakeAt")
            if status == "starting" and type(started) is int and -5 <= now - started / 1000 <= 30:
                continue  # Allow time for the runner's first heartbeat.
            return 11
        if result["status"] in TERMINAL:
            continue  # Still busy until the executor records completion.
        if result["status"] != "running" or type(result["updated"]) is not int:
            raise ValueError("Invalid runner record")
        if not -5 <= now - result["updated"] / 1000 <= 30:
            return 12
    if not -5 <= now - (state / "matrix.json").stat().st_mtime <= 240:
        return 13
    return 16 if idle and busy else 0


def properties(unit, names):
    text = subprocess.check_output(
        ["/usr/bin/systemctl", "show", "--all", unit, "--property=" + ",".join(names)],
        text=True, timeout=8, env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"})
    return dict(line.split("=", 1) for line in text.splitlines() if "=" in line)


def check(role, idle):
    user = ACCOUNTS[role]
    if os.geteuid() == 0 or os.geteuid() != pwd.getpwnam(user).pw_uid:
        raise ValueError("Run checks as the monitored service user")
    state = Path("/var/lib") / user / "instance/state"
    with locked(state, role):
        service = properties(user + ".service", ["ActiveState", "SubState"])
        if service.get("ActiveState") != "active" or service.get("SubState") != "running":
            return 10
        return inspect_queue(state, time.time(), idle)


def health(role):
    # A peer can read systemd metadata without access to the other user's files.
    unit = "riftjack-watch@" + ACCOUNTS[role]
    if properties(unit + ".timer", ["ActiveState"]).get("ActiveState") != "active":
        return 17
    result = properties(unit + ".service", ["ExecMainExitTimestampMonotonic", "ExecMainCode",
                                             "ExecMainStatus", "Result"])
    exited = int(result["ExecMainExitTimestampMonotonic"])
    if not exited or not 0 <= time.monotonic() - exited / 1_000_000 <= 90:
        return 17
    status = int(result["ExecMainStatus"])
    if result["ExecMainCode"] != "1" or result["Result"] != ("exit-code" if status else "success"):
        return 14
    return status if status in RESULTS else 14


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("watch", "idle", "health"))
    parser.add_argument("service", choices=list(ACCOUNTS.values()))
    args = parser.parse_args()
    role = next(key for key, value in ACCOUNTS.items() if value == args.service)
    try:
        code = health(role) if args.operation == "health" else check(role, args.operation == "idle")
    except BlockingIOError:
        code = 15
    except (OSError, ValueError, TypeError, AttributeError, KeyError, OverflowError,
            RecursionError, subprocess.SubprocessError):
        code = 14
    print(f"{role}: {RESULTS[code]}")
    return code


if __name__ == "__main__":
    sys.exit(main())
