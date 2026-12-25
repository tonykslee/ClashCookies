"""Small reentrant file lock shared by research and private evidence stores."""

from __future__ import annotations

import os
import stat
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl


_registry_guard = threading.Lock()
_registry: dict[str, "_LockState"] = {}


class _LockState:
    def __init__(self) -> None:
        self.mutex = threading.RLock()
        self.depth = 0
        self.fd: int | None = None


class CrossProcessLock:
    """Serialize lifecycle mutations among threads and processes using one private path."""

    def __init__(self, path: Path):
        self.path = Path(path).resolve()
        key = str(self.path)
        with _registry_guard:
            self._state = _registry.setdefault(key, _LockState())

    @contextmanager
    def hold(self) -> Iterator[None]:
        """Acquire a process-local reentrant mutex and one cross-process flock."""
        state = self._state
        state.mutex.acquire()
        try:
            if state.depth == 0:
                self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(self.path, flags, stat.S_IRUSR | stat.S_IWUSR)
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    os.close(fd)
                    raise RuntimeError("Lifecycle lock must be a regular private file.")
                if hasattr(os, "fchmod"):
                    os.fchmod(fd, stat.S_IRUSR | stat.S_IWUSR)
                try:
                    if sys.platform == "win32":
                        if os.fstat(fd).st_size == 0:
                            os.write(fd, b"\0")
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                    else:
                        fcntl.flock(fd, fcntl.LOCK_EX)
                except Exception:
                    os.close(fd)
                    raise
                state.fd = fd
            state.depth += 1
            try:
                yield
            finally:
                state.depth -= 1
                if state.depth == 0:
                    fd = state.fd
                    state.fd = None
                    if fd is not None:
                        if sys.platform == "win32":
                            os.lseek(fd, 0, os.SEEK_SET)
                            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                        else:
                            fcntl.flock(fd, fcntl.LOCK_UN)
                        os.close(fd)
        finally:
            state.mutex.release()


def lifecycle_locked(method):
    """Wrap a public store mutation in its shared lifecycle lock."""
    def wrapped(self, *args, **kwargs):
        with self.lifecycle_lock.hold():
            return method(self, *args, **kwargs)
    wrapped.__name__ = method.__name__
    wrapped.__doc__ = method.__doc__
    return wrapped
