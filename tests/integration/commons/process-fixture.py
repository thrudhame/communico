"""Finite same-group test processes; a regression cannot leave an infinite job."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def marker(root, name):
    pending = root / (name + ".pending")
    pending.write_text(str(os.getpid()))
    pending.replace(root / name)


def wait_marker(root, name):
    deadline = time.monotonic() + 10
    while not (root / name).exists():
        if time.monotonic() >= deadline:
            raise RuntimeError("fixture child not ready")
        time.sleep(0.01)


def responsive(root):
    def terminate(_signal, _frame):
        print("stopped", flush=True)
        print("drained", file=sys.stderr, flush=True)
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, terminate)


def run(mode, root):
    if mode in ("stubborn", "descendant"):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    else:
        responsive(root)
    print(mode + "-stdout", flush=True)
    print(mode + "-stderr", file=sys.stderr, flush=True)
    if mode == "descendant":
        marker(root, "descendant")
    else:
        marker(root, "leader")
        if mode in ("mixed", "stubborn", "spontaneous"):
            subprocess.Popen([sys.executable, __file__, "descendant", str(root)])
            wait_marker(root, "descendant")
        marker(root, "ready")
        if mode == "nonzero":
            return 7
        if mode == "signal":
            os.kill(os.getpid(), signal.SIGUSR1)
        if mode == "spontaneous":
            return 7
    # Fail-safe lifetime, not a speed assertion. Even the old broken owner drains.
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        time.sleep(0.05)
    return 0


if __name__ == "__main__":
    mode, path = sys.argv[1:]
    root = Path(path)
    try:
        sys.exit(run(mode, root))
    finally:
        if mode != "descendant":
            marker(root, "parent-exited")
