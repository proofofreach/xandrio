"""Give an idle narration engine's memory back to the host.

A loaded model holds gigabytes that Python and the tensor allocator never
return, for minutes of work a day. After `seconds` without synthesis the engine
finishes its open requests and replaces itself with a fresh process image that
has nothing loaded. The PID and the listening socket stay the same, so
supervisors see no exit and callers see no refused connection. The next
synthesis, or a warm-up request, loads the model again.
"""

import os
import socket
import sys
import threading
import time
from contextlib import contextmanager

LISTEN_FD = "XANDRIO_ENGINE_LISTEN_FD"


def idle_seconds(variable: str, default: float = 900) -> float:
    """Seconds without synthesis before unloading. 0 keeps the model loaded."""
    try:
        return max(0.0, float(os.environ.get(variable, default)))
    except ValueError:
        return float(default)


def listen(host: str, port: int) -> tuple[socket.socket, bool]:
    """The listening socket, and whether an unloaded restart handed it over."""
    inherited = os.environ.pop(LISTEN_FD, None)
    if inherited:
        sock = socket.socket(fileno=int(inherited))
        sock.set_inheritable(False)
        return sock, True
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    return socket.create_server((host, port), family=family, backlog=2048), False


def restart_unloaded(sock: socket.socket) -> None:
    """Replace this process with an unloaded one. Returns only by raising."""
    sock.set_inheritable(True)
    os.environ[LISTEN_FD] = str(sock.fileno())
    sys.stdout.flush()
    sys.stderr.flush()
    os.execv(sys.executable, [sys.executable, *sys.orig_argv[1:]])


class IdleClock:
    def __init__(self, seconds: float):
        self.seconds = seconds
        self._active = 0
        self._last = time.monotonic()
        self._lock = threading.Lock()

    def touch(self) -> None:
        with self._lock:
            self._last = time.monotonic()

    @contextmanager
    def busy(self):
        with self._lock:
            self._active += 1
        try:
            yield
        finally:
            with self._lock:
                self._active -= 1
                self._last = time.monotonic()

    @property
    def expired(self) -> bool:
        with self._lock:
            return bool(self.seconds) and not self._active and time.monotonic() - self._last >= self.seconds

    @property
    def poll_seconds(self) -> float:
        return min(15.0, max(0.05, self.seconds / 4))
