import os
import shutil
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

from django.conf import settings


TRANSFER_CHUNK_SIZE = 64 * 1024


class TransferRejected(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class TransferGate:
    def __init__(
        self,
        *,
        max_concurrency=2,
        max_in_flight_bytes=64 * 1024**2,
        min_free_bytes=256 * 1024**2,
        directory=None,
        disk_probe=None,
    ):
        self.max_concurrency = max(1, int(max_concurrency))
        self.max_in_flight_bytes = max(1, int(max_in_flight_bytes))
        self.min_free_bytes = max(0, int(min_free_bytes))
        self.directory = Path(directory or transfer_temp_root())
        self.disk_probe = disk_probe or shutil.disk_usage
        self.active = 0
        self.reserved_bytes = 0
        self.peak_concurrency = 0
        self._condition = threading.Condition()

    def _free_bytes(self):
        candidate = self.directory
        while not candidate.exists() and candidate != candidate.parent:
            candidate = candidate.parent
        try:
            _total, _used, free = self.disk_probe(candidate)
        except Exception:
            raise TransferRejected("storage_unavailable") from None
        return int(free)

    def check_capacity(self, expected_bytes):
        expected = max(0, int(expected_bytes or 0))
        if expected > self.max_in_flight_bytes:
            raise TransferRejected("transfer_exceeds_memory_limit")
        with self._condition:
            free = self._free_bytes()
            if free - self.reserved_bytes < self.min_free_bytes + expected:
                raise TransferRejected("insufficient_temporary_space")
        return expected

    @contextmanager
    def admit(self, expected_bytes):
        expected = self.check_capacity(expected_bytes)
        with self._condition:
            while True:
                free = self._free_bytes()
                if free - self.reserved_bytes < self.min_free_bytes + expected:
                    raise TransferRejected("insufficient_temporary_space")
                if (
                    self.active < self.max_concurrency
                    and self.reserved_bytes + expected
                    <= self.max_in_flight_bytes
                ):
                    self.active += 1
                    self.reserved_bytes += expected
                    self.peak_concurrency = max(
                        self.peak_concurrency, self.active
                    )
                    break
                self._condition.wait(timeout=0.05)
        try:
            yield self
        finally:
            with self._condition:
                self.active -= 1
                self.reserved_bytes -= expected
                if self.reserved_bytes < 0:
                    self.reserved_bytes = 0
                self._condition.notify_all()


def transfer_temp_root():
    configured = str(getattr(settings, "TRANSFER_TEMP_ROOT", "") or "").strip()
    if configured:
        return Path(configured)
    return Path(tempfile.gettempdir()) / "openscience-transfers"


_default_gate = None
_default_gate_config = None
_default_gate_lock = threading.Lock()


def default_transfer_gate():
    global _default_gate, _default_gate_config
    config = (
        str(transfer_temp_root().resolve()),
        int(getattr(settings, "TRANSFER_MAX_CONCURRENCY", 2)),
        int(
            getattr(
                settings,
                "TRANSFER_MAX_IN_FLIGHT_BYTES",
                64 * 1024**2,
            )
        ),
        int(
            getattr(
                settings,
                "TRANSFER_MIN_FREE_BYTES",
                getattr(settings, "DEPLOYMENT_MIN_FREE_BYTES", 256 * 1024**2),
            )
        ),
    )
    with _default_gate_lock:
        if _default_gate is None or _default_gate_config != config:
            _default_gate = TransferGate(
                max_concurrency=config[1],
                max_in_flight_bytes=config[2],
                min_free_bytes=config[3],
                directory=config[0],
            )
            _default_gate_config = config
        return _default_gate


@contextmanager
def stage_transfer(expected_bytes, *, gate=None):
    gate = gate or default_transfer_gate()
    root = Path(gate.directory)
    path = None
    with gate.admit(expected_bytes):
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        handle, name = tempfile.mkstemp(dir=root, prefix="transfer-")
        os.close(handle)
        path = Path(name)
        try:
            yield path, gate
        finally:
            if path is not None and path.exists():
                try:
                    path.unlink()
                except OSError:
                    pass
