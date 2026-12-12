"""No connects. Only a disposable interpreter may install a real filter."""
import ctypes
import errno
import platform
import socket
import struct
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from stealth_fetch import browser_guard as guard


def _spawn(mode):
    subprocess.run([sys.executable, "-B", __file__, mode], check=True, timeout=15)


def _check_restricted():
    import pyseccomp as sc

    for family in (socket.AF_INET, socket.AF_INET6, socket.AF_NETLINK):
        for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
            for factory in (socket.socket, socket.socketpair):
                with pytest.raises(OSError) as exc:
                    factory(family, kind)
                assert exc.value.errno == errno.EPERM

    syscall = ctypes.CDLL(None, use_errno=True).syscall
    for name in ("io_uring_setup", "io_uring_enter", "io_uring_register"):
        nr = sc.resolve_syscall(sc.system_arch(), name)
        assert nr >= 0
        assert syscall(nr, 0, 0, 0, 0, 0, 0) == -1
        assert ctypes.get_errno() == errno.ENOSYS

    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()
    left, right = socket.socketpair(socket.AF_UNIX)
    with left, right:
        left.sendall(b"ipc")
        assert right.recv(3) == b"ipc"


def _check_unrestricted():
    for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
        socket.socket(socket.AF_INET, kind).close()


def _exercise_worker():
    with (
        ThreadPoolExecutor(1, thread_name_prefix="sibling") as sibling,
        ThreadPoolExecutor(1, thread_name_prefix="browser-test") as worker,
    ):
        sibling.submit(_check_unrestricted).result()
        worker.submit(_check_unrestricted).result()
        with patch.object(guard, "_install", wraps=guard._install) as install:
            for _ in range(2):
                assert worker.submit(guard.isolate_worker).result() is None
            install.assert_called_once_with()
        worker.submit(_check_restricted).result()
        worker.submit(_spawn, "child").result()
        sibling.submit(_check_unrestricted).result()
        _check_unrestricted()


@pytest.mark.skipif(
    sys.platform != "linux" or platform.machine() not in ("x86_64", "aarch64")
    or struct.calcsize("P") != 8 or sys.byteorder != "little",
    reason="real seccomp test requires a supported Linux ABI",
)
def test_real_filter_is_thread_local_and_inherited_across_exec():
    _spawn("worker")


def _expect_refusal():
    with pytest.raises(guard.IsolationError) as exc:
        guard.isolate_worker()
    assert str(exc.value) == exc.value.code == "browser_isolation_unavailable"


def test_rejects_main_even_if_renamed_and_unrelated_pool(monkeypatch):
    install = Mock()
    monkeypatch.setattr(guard, "_install", install)
    monkeypatch.setattr(threading.main_thread(), "name", "browser-fake")
    _expect_refusal()
    with ThreadPoolExecutor(1, thread_name_prefix="other") as worker:
        worker.submit(_expect_refusal).result()
    install.assert_not_called()


@pytest.mark.parametrize("problem", [
    "platform", "32bit", "arch", "mismatch", "missing", "tsync", "no_nnp", "unknown_syscall", "load",
])
def test_unsupported_or_unavailable_fails_closed(monkeypatch, problem):
    sc = Mock()
    sc.system_arch.return_value = sc.Arch.X86_64
    policy = sc.SyscallFilter.return_value
    policy.get_attr.side_effect = {
        sc.Attr.CTL_TSYNC: int(problem == "tsync"),
        sc.Attr.CTL_NNP: int(problem != "no_nnp"),
    }.__getitem__
    sc.resolve_syscall.return_value = -1 if problem == "unknown_syscall" else 1
    policy.load.side_effect = OSError("private details")
    monkeypatch.setitem(sys.modules, "pyseccomp", None if problem == "missing" else sc)
    os_name = "darwin" if problem == "platform" else "linux"
    machine = {"arch": "unknown", "mismatch": "aarch64"}.get(problem, "x86_64")
    monkeypatch.setattr(guard, "sys", SimpleNamespace(platform=os_name, byteorder="little"))
    monkeypatch.setattr(guard, "struct", SimpleNamespace(calcsize=lambda _: 4 if problem == "32bit" else 8))
    monkeypatch.setattr(guard, "platform", SimpleNamespace(machine=lambda: machine))
    with ThreadPoolExecutor(1, thread_name_prefix="browser-test") as worker:
        worker.submit(_expect_refusal).result()
    assert policy.load.call_count == int(problem == "load")


@pytest.mark.parametrize("error", [None, errno.EAFNOSUPPORT])
def test_bad_probe_permanently_rejects_worker_without_stacking(monkeypatch, error):
    install = Mock()
    monkeypatch.setattr(guard, "_install", install)
    create = Mock(side_effect=OSError(error, "unexpected") if error else None)
    monkeypatch.setattr(guard, "socket", SimpleNamespace(
        socket=create, AF_INET=2, AF_INET6=10, SOCK_STREAM=1, SOCK_DGRAM=2,
    ))
    with ThreadPoolExecutor(1, thread_name_prefix="browser-test") as worker:
        for _ in range(2):
            worker.submit(_expect_refusal).result()
    install.assert_called_once_with()
    create.assert_called_once()
    if error is None:
        create.return_value.close.assert_called_once_with()


if __name__ == "__main__":
    if sys.argv[1] == "worker":
        _exercise_worker()
    elif sys.argv[1] == "child":
        _check_restricted()  # No isolate_worker call: kernel inheritance only.
