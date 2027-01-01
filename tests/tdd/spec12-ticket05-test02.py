import os
import threading
import time

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from openscience.load_scenarios import run_load_scenarios  # noqa: E402
from orders.documents import (  # noqa: E402
    DocumentError,
    register_telegram_document,
)
from orders.models import FileReference, Order  # noqa: E402
from orders.transfers import (  # noqa: E402
    TransferGate,
    TransferRejected,
    stage_transfer,
)
from outbox.telegram import TelegramAdapter, TelegramError  # noqa: E402

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"


def load_env():
    return {
        "OPENSCIENCE_ENV": "test",
        "COMPOSE_PROJECT_NAME": "openscience-test",
        "TELEGRAM_BOT_TOKEN": "812345:load-secret-bot-token",
        "BOT_API_TOKEN": "load-secret-drf-token",
        "SECRET_KEY": "load-secret-key",
        "PUBLIC_CHANNEL_ID": "-1001111111111",
        "PRIVATE_CHANNEL_ID": "-1002222222222",
        "STAFF_CHANNEL_ID": "-1002222222222",
        "SUPPORT_TELEGRAM_CONTACT": "@load_support",
        "SUPPORT_EMAIL": "load-support@example.invalid",
        "DEPLOYMENT_VERSION": "load-test-02",
    }


def healthy_disk(_path):
    return (10_000, 1_000, 9_000)


@pytest.mark.django_db
def test_streaming_transfer_admission_bounds_concurrency_cleans_partial_and_registers_intact_file(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    gate_dir = tmp_path / "transfer-temp"
    gate_dir.mkdir()

    low_disk = TransferGate(
        max_concurrency=2,
        max_in_flight_bytes=10_000,
        min_free_bytes=1_000,
        directory=gate_dir,
        disk_probe=lambda _path: (10_000, 9_900, 100),
    )
    with pytest.raises(TransferRejected, match="insufficient_temporary_space"):
        with low_disk.admit(100):
            pass
    assert low_disk.active == 0

    constrained = TransferGate(
        max_concurrency=4,
        max_in_flight_bytes=1_000,
        min_free_bytes=100,
        directory=gate_dir,
        disk_probe=healthy_disk,
    )
    with pytest.raises(TransferRejected, match="transfer_exceeds_memory_limit"):
        with constrained.admit(1_500):
            pass

    bounded = TransferGate(
        max_concurrency=2,
        max_in_flight_bytes=10_000,
        min_free_bytes=100,
        directory=gate_dir,
        disk_probe=healthy_disk,
    )
    state = {"active": 0, "peak": 0}
    lock = threading.Lock()
    errors = []

    def worker():
        try:
            with bounded.admit(100):
                with lock:
                    state["active"] += 1
                    state["peak"] = max(state["peak"], state["active"])
                time.sleep(0.03)
                with lock:
                    state["active"] -= 1
        except Exception as exc:  # pragma: no cover - assertion fixture
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(2.0)
    assert not errors
    assert bounded.peak_concurrency == 2
    assert state["peak"] == 2

    cleanup_gate = TransferGate(
        max_concurrency=1,
        max_in_flight_bytes=10_000,
        min_free_bytes=100,
        directory=gate_dir,
        disk_probe=healthy_disk,
    )
    interrupted_path = None
    with pytest.raises(RuntimeError, match="interrupted"):
        with stage_transfer(500, gate=cleanup_gate) as (staged_path, _gate):
            interrupted_path = staged_path
            staged_path.write_bytes(b"partial transfer")
            raise RuntimeError("interrupted")
    assert interrupted_path is not None
    assert not interrupted_path.exists()
    assert not list(gate_dir.glob("transfer-*"))

    class FailingTelegram(TelegramAdapter):
        def __init__(self):
            pass

        def download_file_to(self, file_id, destination, limit):
            destination.write_bytes(b"%PDF-1.4\npartial")
            raise TelegramError("download failed", reason="telegram_failure")

    class StreamingTelegram(TelegramAdapter):
        def __init__(self):
            self.calls = []

        def download_file_to(self, file_id, destination, limit):
            self.calls.append((file_id, limit))
            with destination.open("wb") as handle:
                for offset in range(0, len(PDF), 8):
                    handle.write(PDF[offset : offset + 8])
            return len(PDF), len(PDF)

    customer = Customer.objects.create(
        telegram_id=905020, display_name="Load Streaming Customer"
    )
    order = Order.objects.create(
        customer=customer,
        reference="load-stream-order-905020",
        title="Load order",
        offering="paper",
        state="accepted",
        intake_completed=True,
    )
    with pytest.raises(DocumentError, match="document_unavailable"):
        register_telegram_document(
            order,
            "source",
            {"file_id": "partial-file", "file_size": 500, "file_name": "x.pdf"},
            retry_key="load-partial-key",
            telegram=FailingTelegram(),
            transfer_gate=cleanup_gate,
        )
    assert not FileReference.objects.filter(order=order).exists()
    assert not list(gate_dir.glob("transfer-*"))

    adapter = StreamingTelegram()
    reference = register_telegram_document(
        order,
        "source",
        {"file_id": "stream-file", "file_size": len(PDF), "file_name": "x.pdf"},
        retry_key="load-stream-key",
        telegram=adapter,
        transfer_gate=cleanup_gate,
    )
    assert adapter.calls == [("stream-file", 20_000_000)]
    document = FileReference.objects.get(reference=reference)
    assert document.available is True
    assert document.size == len(PDF)
    assert document.checksum
    from pathlib import Path

    assert Path(document.storage_path).read_bytes() == PDF
    assert Path(document.storage_path).is_relative_to(
        (tmp_path / "private-documents").resolve()
    )

    report = run_load_scenarios(
        env=load_env(),
        scenarios=["transfer_capacity"],
        version="load-test-02",
    )
    output = "\n".join(report.output_lines())
    assert report.ready is True
    assert "PASS transfer_capacity" in output
    for expected in (
        "low_disk_rejected=true",
        "constrained_memory_rejected=true",
        "bounded_concurrency=true",
        "interrupted_cleanup=true",
        "partial_not_available=true",
        "streaming_transfer_completed=true",
    ):
        assert expected in output
