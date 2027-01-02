"""Linux-only lifetime guard, always a direct child of GNU timeout.

Keep timeout armed until the target and every adopted descendant is gone.
All children inherit the dedicated timeout group; no sessions/groups are created.
"""
import ctypes
import os
import signal
import subprocess
import sys


def verify_timeout_group(owner):
    if (os.getppid() != owner or os.getpgrp() != owner
            or os.getpgid(owner) != owner or os.getpid() == owner):
        raise RuntimeError("guard requires its live timeout parent to own the group")


def configure_subreaper():
    libc = ctypes.CDLL(None, use_errno=True)
    prctl = libc.prctl
    prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong,
                     ctypes.c_ulong, ctypes.c_ulong]
    prctl.restype = ctypes.c_int
    # PR_SET_CHILD_SUBREAPER, verified against the guest's linux/prctl.h.
    if prctl(36, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def reap_descendants(owner, shutdown):
    while True:
        try:
            pid, _status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid:
            continue
        if not shutdown[0]:
            # A spontaneous parent exit left live children. Signal our own
            # inherited group once, arming timeout's grace period too.
            verify_timeout_group(owner)
            shutdown[0] = True
            os.kill(0, signal.SIGTERM)
        try:
            os.waitpid(-1, 0)
        except ChildProcessError:
            return


def run(command):
    shutdown = [False]

    def handle_term(_signal, _frame):
        shutdown[0] = True

    # A caught handler (unlike SIG_IGN) resets to default when the target execs.
    signal.signal(signal.SIGTERM, handle_term)
    owner = os.getppid()
    verify_timeout_group(owner)
    configure_subreaper()
    if shutdown[0]:
        return 143
    target = subprocess.Popen(command, restore_signals=True)
    code = target.wait()
    reap_descendants(owner, shutdown)
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("missing guarded command")
    sys.exit(run(sys.argv[1:]))
