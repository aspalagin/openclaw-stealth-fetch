"""Restrict new sockets in a dedicated browser thread and its descendants.

Existing descriptors and local IPC remain usable. This is not a process sandbox.
"""
import errno
import platform
import socket
import struct
import sys
import threading

_state = threading.local()


class IsolationError(RuntimeError):
    code = "browser_isolation_unavailable"

    def __init__(self) -> None:
        super().__init__(self.code)


def _install() -> None:
    if sys.platform != "linux" or struct.calcsize("P") != 8 or sys.byteorder != "little":
        raise IsolationError()

    import pyseccomp as sc  # Lazy: other layers must work without libseccomp.

    arch = {"x86_64": sc.Arch.X86_64, "aarch64": sc.Arch.AARCH64}.get(platform.machine())
    if arch is None or sc.system_arch() != arch:
        raise IsolationError()

    # Native ABI only; retain libseccomp's default denial of other ABIs.
    policy = sc.SyscallFilter(sc.ALLOW)
    if policy.get_attr(sc.Attr.CTL_TSYNC) != 0 or policy.get_attr(sc.Attr.CTL_NNP) != 1:
        raise IsolationError()

    def number(name: str) -> int:
        nr = sc.resolve_syscall(arch, name)
        if nr < 0:  # Unknown or pseudo syscall: never silently omit a rule.
            raise IsolationError()
        return nr

    for name in ("socket", "socketpair"):
        policy.add_rule_exactly(sc.ERRNO(errno.EPERM), number(name), sc.Arg(0, sc.NE, socket.AF_UNIX))
    for name in ("io_uring_setup", "io_uring_enter", "io_uring_register"):
        policy.add_rule_exactly(sc.ERRNO(errno.ENOSYS), number(name))
    policy.load()


def _verify() -> None:
    for family in (socket.AF_INET, socket.AF_INET6):
        for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
            try:
                sock = socket.socket(family, kind)
            except OSError as exc:
                if exc.errno != errno.EPERM:
                    raise IsolationError() from None
            else:
                sock.close()
                raise IsolationError()


def isolate_worker() -> None:
    """Call before starting any browser driver. Never apply to a shared pool."""
    thread = threading.current_thread()
    if thread is threading.main_thread() or not thread.name.startswith("browser-"):
        raise IsolationError()
    if getattr(_state, "ready", None) is None:
        # Loading is irreversible, even when the subsequent probe fails.
        _state.ready = False
        try:
            _install()
            _verify()
        except Exception:
            raise IsolationError() from None
        _state.ready = True
    if not _state.ready:
        raise IsolationError()
