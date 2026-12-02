"""Cross-platform advisory file locking and atomic file replacement (POSIX + Windows)."""

from __future__ import annotations

import contextlib
import errno
import os
import time
from pathlib import Path
from typing import Iterator

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def atomic_replace(src: str | Path, dst: str | Path) -> None:
    """Atomically replace dst with src, retrying transient Win32 sharing violations."""
    src_str = str(src)
    dst_str = str(dst)
    if os.name != "nt":
        os.replace(src_str, dst_str)
        return
    for attempt in range(10):
        try:
            os.replace(src_str, dst_str)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.015 * (attempt + 1))


@contextlib.contextmanager
def file_lock(lock_path: str | Path, exclusive: bool = True, timeout: float = 15.0) -> Iterator[None]:
    """Acquire an inter-process lock on lock_path across macOS, Linux, and Windows with timeout."""
    lp = Path(lock_path)
    lp.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lp), os.O_CREAT | os.O_RDWR, 0o600)
    deadline = time.monotonic() + max(0.1, float(timeout))
    try:
        if os.name == "nt":
            while True:
                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    break
                except OSError as exc:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out acquiring file lock: {lp}") from exc
                    time.sleep(0.01)
            try:
                yield
            finally:
                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
        else:
            mode = (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB
            while True:
                try:
                    fcntl.flock(fd, mode)
                    break
                except OSError as exc:
                    if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EINTR):
                        raise
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out acquiring file lock: {lp}") from exc
                    time.sleep(0.01)
            try:
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)
