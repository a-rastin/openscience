import asyncio
import os
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import timedelta

from django.conf import settings
from django.utils import timezone

from access.models import Customer
from openscience.launch_workflows import _env_sensitive_values, _isolation_problem
from openscience.monitoring import redact_diagnostic
from orders.models import Order
from payments.models import PaymentAttempt, PaymentObligation, PaymentReceipt
from payments.services import handle_precheckout
from quotes.models import Quote


@dataclass(frozen=True)
class LoadScenarioCheck:
    name: str
    passed: bool
    outcome: str
    evidence: dict = field(default_factory=dict)
    action: str = ""


@dataclass
class LoadScenarioReport:
    version: str
    checks: list[LoadScenarioCheck] = field(default_factory=list)
    sensitive_values: tuple[str, ...] = ()

    @property
    def ready(self):
        return bool(self.checks) and all(check.passed for check in self.checks)

    def _redact(self, value):
        text = redact_diagnostic(value)
        for secret in sorted(self.sensitive_values, key=len, reverse=True):
            if secret and len(secret) >= 3:
                text = text.replace(secret, "[redacted]")
        return text

    def output_lines(self):
        lines = [self._redact(f"Deployment version: {self.version}")]
        for check in self.checks:
            lines.append(
                self._redact(f"{'PASS' if check.passed else 'FAIL'} {check.name}")
            )
            lines.append(
                self._redact(f"  deployment_version: {self.version}")
            )
            lines.append(self._redact(f"  outcome: {check.outcome}"))
            if check.evidence:
                rendered = "; ".join(
                    f"{key}={_format_value(check.evidence[key])}"
                    for key in sorted(check.evidence)
                )
                lines.append(self._redact(f"  evidence: {rendered}"))
            if not check.passed and check.action:
                lines.append(self._redact(f"  action: {check.action}"))
        lines.append(
            "Load scenarios: " + ("passed" if self.ready else "failed")
        )
        return lines

    def write_evidence(self, path):
        from pathlib import Path

        Path(path).write_text(
            "\n".join(self.output_lines()) + "\n", encoding="utf-8"
        )


def _format_value(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


class _FakeBot:
    def __init__(self):
        self.answers = []

    async def answer_pre_checkout_query(
        self, query_id, *, ok, error_message=None
    ):
        self.answers.append(
            {"id": query_id, "ok": ok, "error_message": error_message}
        )
        return True


class _FakeQuery:
    def __init__(self, *, query_id, sender_id, payload, total_amount=425):
        self.id = query_id
        self.from_user = type("User", (), {"id": sender_id})()
        self.bot = _FakeBot()
        self._sender_id = sender_id
        self._payload = payload
        self._total_amount = total_amount

    def model_dump(self, **kwargs):
        return {
            "id": self.id,
            "from": {"id": self._sender_id, "is_bot": False, "first_name": "Load"},
            "currency": "XTR",
            "total_amount": self._total_amount,
            "invoice_payload": self._payload,
        }


class _CheckoutBackend:
    def __init__(self, response=None, *, stall=False):
        self.response = response or {"ok": True}
        self.stall = stall
        self.calls = []

    async def acknowledge(
        self,
        sender_id,
        kind,
        text,
        evidence=None,
        update_id=None,
        retry_key=None,
    ):
        self.calls.append((sender_id, kind, evidence))
        if kind != "pre_checkout_query":
            return {"ok": True}
        if self.stall:
            await asyncio.sleep(2.0)
            return {"ok": True}
        return self.response

    async def report_pre_checkout_outcome(
        self, sender_id, outcome, evidence=None, update_id=None
    ):
        return {"ok": True}


def _next_telegram_id():
    value = 9_905_000_000 + (uuid.uuid4().int % 1_000_000)
    while Customer.objects.filter(telegram_id=value).exists():
        value += 1
    return value


def _seed_checkout_customer(label, suffix):
    customer = Customer.objects.create(
        telegram_id=_next_telegram_id(),
        display_name=f"Load {label} Customer {suffix}",
    )
    reference = f"load-checkout-order-{suffix}"
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title=f"Load order {suffix}",
        researcher_name=f"Load researcher {suffix}",
        offering="thesis_proposal",
        state="awaiting_deposit",
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=850, duration=21
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="unpaid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    payload = f"load-payload-{suffix}"
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=deposit,
        reference=f"load-attempt-{suffix}",
        invoice_payload=payload,
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        currency="XTR",
        status="active",
        expires_at=timezone.now() + timedelta(minutes=30),
    )
    return customer, order, quote, deposit, attempt, payload


def _scenario_slow_upload_checkout(ctx):
    from bot import handlers
    from bot.handlers import handle_pre_checkout_query

    suffix = ctx["suffix"]
    (
        customer,
        order,
        quote,
        deposit,
        attempt,
        payload,
    ) = _seed_checkout_customer("Commerce", suffix)
    ctx["sensitive"].update(
        {
            customer.display_name,
            str(customer.telegram_id),
            order.reference,
            attempt.reference,
            payload,
        }
    )

    transfer_started = threading.Event()
    transfer_release = threading.Event()

    def slow_transfer():
        transfer_started.set()
        transfer_release.wait(5.0)
        with tempfile.TemporaryFile() as handle:
            for _ in range(4):
                handle.write(b"x" * 1024)

    transfer = threading.Thread(target=slow_transfer, daemon=True)
    transfer.start()
    assert transfer_started.wait(2.0)

    query = _FakeQuery(
        query_id=f"load-pre-{suffix}",
        sender_id=customer.telegram_id,
        payload=payload,
    )
    started = time.monotonic()
    validation = handle_precheckout(customer, query.model_dump())
    backend = _CheckoutBackend(validation)
    asyncio.run(handle_pre_checkout_query(query, backend, update_id=905001))
    checkout_answer_ms = round((time.monotonic() - started) * 1000.0, 2)
    slow_transfer_did_not_delay = transfer.is_alive()
    transfer_release.set()
    transfer.join(2.0)

    answer = query.bot.answers[-1]
    valid_approved = answer["ok"] is True
    attempt.refresh_from_db()
    deposit.refresh_from_db()
    order.refresh_from_db()
    approval_settled_nothing = (
        attempt.approved_at is not None
        and attempt.status == "active"
        and deposit.status == "unpaid"
        and order.state == "awaiting_deposit"
        and not PaymentReceipt.objects.filter(attempt=attempt).exists()
    )

    original_timeout = handlers.PRE_CHECKOUT_TIMEOUT
    handlers.PRE_CHECKOUT_TIMEOUT = min(float(original_timeout), 0.05)
    try:
        stalled_customer, *_ = _seed_checkout_customer(
            "Unfinished", f"{suffix}-unfinished"
        )
        ctx["sensitive"].update(
            {
                stalled_customer.display_name,
                str(stalled_customer.telegram_id),
            }
        )
        stalled_attempt = PaymentAttempt.objects.filter(
            customer=stalled_customer
        ).first()
        stalled_backend = _CheckoutBackend(stall=True)
        stalled_query = _FakeQuery(
            query_id=f"load-pre-stalled-{suffix}",
            sender_id=stalled_customer.telegram_id,
            payload=stalled_attempt.invoice_payload,
        )
        stalled_started = time.monotonic()
        asyncio.run(
            handle_pre_checkout_query(
                stalled_query, stalled_backend, update_id=905002
            )
        )
        unfinished_answer_ms = round(
            (time.monotonic() - stalled_started) * 1000.0, 2
        )
        unfinished_answer = stalled_query.bot.answers[-1]
    finally:
        handlers.PRE_CHECKOUT_TIMEOUT = original_timeout

    unfinished_rejected = unfinished_answer["ok"] is False
    unfinished_within_ten = unfinished_answer_ms < 10_000.0
    checkout_within_deadline = (
        checkout_answer_ms < 10_000.0 and original_timeout <= 10.0
    )
    return {
        "slow_transfer_did_not_delay_checkout": slow_transfer_did_not_delay,
        "checkout_answer_within_deadline": checkout_within_deadline,
        "checkout_answer_ms": checkout_answer_ms,
        "checkout_deadline_seconds": original_timeout,
        "valid_attempt_approved": valid_approved,
        "unfinished_validation_rejected": unfinished_rejected,
        "unfinished_validation_rejected_within_ten_seconds": (
            unfinished_within_ten
        ),
        "unfinished_rejected_within_ten_seconds": unfinished_within_ten,
        "unfinished_answer_ms": unfinished_answer_ms,
        "approval_settled_nothing": approval_settled_nothing,
    }


def _scenario_transfer_capacity(ctx):
    from pathlib import Path

    from orders.documents import (
        DocumentError,
        register_telegram_document,
    )
    from orders.models import DocumentMirror, FileReference, Order
    from orders.transfers import (
        TransferGate,
        TransferRejected,
        stage_transfer,
    )
    from outbox.models import OutboxWork
    from outbox.telegram import TelegramAdapter, TelegramError

    suffix = ctx["suffix"]
    with tempfile.TemporaryDirectory() as directory:
        gate_dir = Path(directory) / "transfer-temp"
        gate_dir.mkdir()

        def healthy_disk(_path):
            return (10_000, 1_000, 9_000)

        low_disk = TransferGate(
            max_concurrency=2,
            max_in_flight_bytes=10_000,
            min_free_bytes=1_000,
            directory=gate_dir,
            disk_probe=lambda _path: (10_000, 9_900, 100),
        )
        low_disk_rejected = False
        try:
            with low_disk.admit(100):
                pass
        except TransferRejected as error:
            low_disk_rejected = (
                error.reason == "insufficient_temporary_space"
            )

        constrained = TransferGate(
            max_concurrency=4,
            max_in_flight_bytes=1_000,
            min_free_bytes=100,
            directory=gate_dir,
            disk_probe=healthy_disk,
        )
        constrained_memory_rejected = False
        try:
            with constrained.admit(1_500):
                pass
        except TransferRejected as error:
            constrained_memory_rejected = (
                error.reason == "transfer_exceeds_memory_limit"
            )

        bounded = TransferGate(
            max_concurrency=2,
            max_in_flight_bytes=10_000,
            min_free_bytes=100,
            directory=gate_dir,
            disk_probe=healthy_disk,
        )
        active = {"now": 0, "peak": 0}
        lock = threading.Lock()

        def use_slot():
            with bounded.admit(100):
                with lock:
                    active["now"] += 1
                    active["peak"] = max(active["peak"], active["now"])
                time.sleep(0.02)
                with lock:
                    active["now"] -= 1

        threads = [
            threading.Thread(target=use_slot) for _ in range(4)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(2.0)
        bounded_concurrency = (
            bounded.peak_concurrency <= 2
            and active["peak"] <= 2
            and active["peak"] == 2
        )

        cleanup_gate = TransferGate(
            max_concurrency=1,
            max_in_flight_bytes=10_000,
            min_free_bytes=100,
            directory=gate_dir,
            disk_probe=healthy_disk,
        )
        interrupted_path = None
        try:
            with stage_transfer(
                500, gate=cleanup_gate
            ) as (staged_path, _gate):
                interrupted_path = staged_path
                staged_path.write_bytes(b"partial")
                raise RuntimeError("interrupted")
        except RuntimeError:
            pass
        interrupted_cleanup = (
            interrupted_path is not None
            and not interrupted_path.exists()
            and not list(gate_dir.glob("transfer-*"))
        )

        class FailingTelegram(TelegramAdapter):
            def __init__(self):
                pass

            def download_file_to(self, file_id, destination, limit):
                destination.write_bytes(b"%PDF-1.4\npartial")
                raise TelegramError(
                    "download failed", reason="telegram_failure"
                )

        class StreamingTelegram(TelegramAdapter):
            def __init__(self):
                self.calls = []

            def download_file_to(self, file_id, destination, limit):
                self.calls.append((file_id, limit))
                content = (
                    b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\n"
                    b"endobj\n%%EOF\n"
                )
                with destination.open("wb") as handle:
                    for offset in range(0, len(content), 8):
                        handle.write(content[offset : offset + 8])
                return len(content), len(content)

        customer = Customer.objects.create(
            telegram_id=_next_telegram_id(),
            display_name=f"Load Streaming Customer {suffix}",
        )
        order = Order.objects.create(
            customer=customer,
            reference=f"load-stream-order-{suffix}",
            title=f"Load streaming order {suffix}",
            offering="paper",
            state="accepted",
            intake_completed=True,
        )
        ctx["sensitive"].update(
            {
                customer.display_name,
                str(customer.telegram_id),
                order.reference,
            }
        )
        partial_not_available = False
        try:
            register_telegram_document(
                order,
                "source",
                {
                    "file_id": "partial-file",
                    "file_size": 500,
                    "file_name": "x.pdf",
                },
                retry_key=f"load-partial-{suffix}",
                telegram=FailingTelegram(),
                transfer_gate=cleanup_gate,
            )
        except DocumentError as error:
            partial_not_available = (
                str(error) == "document_unavailable"
                and not FileReference.objects.filter(order=order).exists()
                and not list(gate_dir.glob("transfer-*"))
            )

        adapter = StreamingTelegram()
        streaming_transfer_completed = False
        document = None
        work = None
        try:
            reference = register_telegram_document(
                order,
                "source",
                {
                    "file_id": "stream-file",
                    "file_size": 51,
                    "file_name": "x.pdf",
                },
                retry_key=f"load-stream-{suffix}",
                telegram=adapter,
                transfer_gate=cleanup_gate,
            )
            document = FileReference.objects.get(reference=reference)
            storage = Path(document.storage_path)
            streaming_transfer_completed = (
                adapter.calls == [("stream-file", 20_000_000)]
                and document.available is True
                and document.size == storage.stat().st_size
                and storage.read_bytes().startswith(b"%PDF-1.4")
            )
            work = OutboxWork.objects.filter(
                payload__document_reference=reference
            ).first()
        finally:
            if document is not None:
                DocumentMirror.objects.filter(
                    file_reference=document
                ).delete()
                if work is not None:
                    work.delete()
                storage = Path(document.storage_path)
                document.delete()
                try:
                    storage.unlink()
                except OSError:
                    pass
            order.delete()
            customer.delete()

        return {
            "low_disk_rejected": low_disk_rejected,
            "constrained_memory_rejected": constrained_memory_rejected,
            "bounded_concurrency": bounded_concurrency,
            "interrupted_cleanup": interrupted_cleanup,
            "partial_not_available": partial_not_available,
            "streaming_transfer_completed": streaming_transfer_completed,
        }


def _scenario_transfer_limits(ctx):
    import io
    import zipfile
    from pathlib import Path

    from django.contrib.auth import get_user_model

    from orders.documents import (
        MAX_ARCHIVE_SIZE,
        MAX_UPLOAD_SIZE,
        DeliveryArchiveError,
        DocumentError,
        register_delivery_archive,
        register_telegram_document,
    )
    from orders.models import DocumentMirror, FileReference, Order
    from orders.services import (  # noqa: F401
        OrderReadinessUnavailable,
        mark_order_ready,
    )
    from outbox.models import OutboxWork
    from outbox.telegram import TelegramAdapter

    suffix = ctx["suffix"]

    def pdf_of_size(size):
        header = b"%PDF-1.4\n"
        footer = b"\n%%EOF\n"
        return header + (b"\n" * (size - len(header) - len(footer))) + footer

    def docx_bytes():
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", b"<Types/>")
            archive.writestr("word/document.xml", b"<w:document/>")
        return buffer.getvalue()

    def archive_of_size(size):
        docx = docx_bytes()

        def build(pdf_size):
            buffer = io.BytesIO()
            with zipfile.ZipFile(
                buffer, "w", zipfile.ZIP_STORED
            ) as archive:
                for name, content in (
                    ("main.pdf", pdf_of_size(pdf_size)),
                    ("main.docx", docx),
                ):
                    info = zipfile.ZipInfo(name)
                    info.external_attr = 0o100644 << 16
                    info.compress_type = zipfile.ZIP_STORED
                    archive.writestr(info, content)
            return buffer.getvalue()

        base = len(build(1000))
        target = 1000 + (size - base)
        archive = build(target)
        if len(archive) != size:
            archive = build(target + (size - len(archive)))
        return archive

    class LimitTelegram(TelegramAdapter):
        def __init__(self, content):
            self.content = content
            self.calls = []

        def download_file_to(self, file_id, destination, limit):
            self.calls.append((file_id, limit))
            with destination.open("wb") as handle:
                for offset in range(0, len(self.content), 1024 * 1024):
                    handle.write(self.content[offset : offset + 1024 * 1024])
            return len(self.content), len(self.content)

    class NeverDownloadTelegram(TelegramAdapter):
        def __init__(self):
            self.called = False

        def download_file_to(self, file_id, destination, limit):
            self.called = True
            raise AssertionError("oversized document must be rejected before download")

    def cleanup_document(document, work=None):
        if document is None:
            return
        storage = Path(document.storage_path) if document.storage_path else None
        DocumentMirror.objects.filter(file_reference=document).delete()
        if work is not None:
            work.delete()
        document.delete()
        if storage is not None:
            try:
                storage.unlink()
            except OSError:
                pass

    customer = Customer.objects.create(
        telegram_id=_next_telegram_id(),
        display_name=f"Load Limits Customer {suffix}",
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"load-limits-order-{suffix}",
        title=f"Load limits order {suffix}",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
    )
    ctx["sensitive"].update(
        {
            customer.display_name,
            str(customer.telegram_id),
            order.reference,
        }
    )
    exact_content = pdf_of_size(MAX_UPLOAD_SIZE)
    exact_key = f"load-limit-upload-{suffix}"
    reference = register_telegram_document(
        order,
        "source",
        {
            "file_id": "limit-max",
            "file_size": MAX_UPLOAD_SIZE,
            "file_name": "max.pdf",
        },
        retry_key=exact_key,
        telegram=LimitTelegram(exact_content),
    )
    exact_document = FileReference.objects.get(reference=reference)
    exact_work = OutboxWork.objects.filter(
        payload__document_reference=reference
    ).first()
    customer_limit_exact_accepted = (
        exact_document.available is True
        and exact_document.size == MAX_UPLOAD_SIZE
    )
    cleanup_document(exact_document, exact_work)
    del exact_content

    before_count = FileReference.objects.filter(order=order).count()
    before_version = order.version
    before_state = order.state
    oversized_adapter = NeverDownloadTelegram()
    over_rejected = False
    try:
        register_telegram_document(
            order,
            "source",
            {
                "file_id": "limit-over",
                "file_size": MAX_UPLOAD_SIZE + 1,
                "file_name": "over.pdf",
            },
            retry_key=f"load-limit-over-upload-{suffix}",
            telegram=oversized_adapter,
        )
    except DocumentError as error:
        over_rejected = str(error) == "document_too_large"
    order.refresh_from_db()
    customer_limit_over_rejected = over_rejected
    intake_not_advanced = (
        order.version == before_version
        and order.state == before_state
        and FileReference.objects.filter(order=order).count() == before_count
        and oversized_adapter.called is False
    )

    archive_order = Order.objects.create(
        customer=customer,
        reference=f"load-archive-order-{suffix}",
        title=f"Load archive order {suffix}",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
    )
    rejected_order = Order.objects.create(
        customer=customer,
        reference=f"load-archive-over-{suffix}",
        title=f"Load oversized archive order {suffix}",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
    )
    manager = get_user_model().objects.create_user(
        username=f"load-limit-manager-{suffix}",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    ctx["sensitive"].update({manager.username})
    archive = archive_of_size(MAX_ARCHIVE_SIZE)
    exact_archive_key = f"load-archive-exact-{suffix}"
    archive_file = register_delivery_archive(
        archive_order.pk,
        content=archive,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key=exact_archive_key,
    )
    outgoing_limit_exact_accepted = (
        archive_file.available is True
        and archive_file.size == MAX_ARCHIVE_SIZE
    )

    rejected_before = (
        rejected_order.state,
        rejected_order.version,
        FileReference.objects.filter(order=rejected_order).count(),
    )
    over_archive_rejected = False
    oversized_archive = archive + b"0"
    assert len(oversized_archive) == MAX_ARCHIVE_SIZE + 1
    try:
        register_delivery_archive(
            rejected_order.pk,
            content=oversized_archive,
            filename="delivery.zip",
            expected_version=1,
            actor=manager,
            correlation_key=f"load-archive-over-key-{suffix}",
        )
    except DeliveryArchiveError as error:
        over_archive_rejected = error.reason == "archive_too_large"
    del archive
    del oversized_archive
    rejected_after = (
        rejected_order.state,
        rejected_order.version,
        FileReference.objects.filter(order=rejected_order).count(),
    )
    outgoing_limit_over_rejected = (
        over_archive_rejected and rejected_after == rejected_before
    )
    not_ready = False
    try:
        mark_order_ready(
            rejected_order.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key=f"load-ready-rejected-{suffix}",
        )
    except OrderReadinessUnavailable as error:
        not_ready = (
            error.reason == "archive_unavailable"
            and rejected_order.state == "accepted"
        )
    rejected_order.refresh_from_db()
    order_not_marked_ready = (
        not_ready
        and rejected_order.state == "accepted"
        and rejected_order.version == 1
    )

    archive_work = OutboxWork.objects.filter(
        payload__document_reference=archive_file.reference
    ).first()
    cleanup_document(archive_file, archive_work)
    archive_order.refresh_from_db()
    rejected_order.delete()
    archive_order.delete()
    order.delete()
    customer.delete()

    return {
        "customer_limit_exact_accepted": customer_limit_exact_accepted,
        "customer_limit_over_rejected": customer_limit_over_rejected,
        "intake_not_advanced": intake_not_advanced,
        "outgoing_limit_exact_accepted": outgoing_limit_exact_accepted,
        "outgoing_limit_over_rejected": outgoing_limit_over_rejected,
        "order_not_marked_ready": order_not_marked_ready,
    }


def _scenario_throttled_delivery(ctx):
    import hashlib
    from datetime import timedelta
    from pathlib import Path
    from unittest.mock import patch

    from django.contrib.auth import get_user_model
    from django.test import Client
    from django.utils import timezone

    from orders.models import DeliverySend, FileReference, Order
    from outbox.models import OutboxWork
    from outbox.telegram import TelegramError
    from outbox.worker import process_outbox_work
    from payments.models import PaymentObligation
    from quotes.models import Quote

    suffix = ctx["suffix"]
    root = Path(settings.PRIVATE_DOCUMENT_ROOT)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)

    def seed(label):
        customer = Customer.objects.create(
            telegram_id=_next_telegram_id(),
            display_name=f"Load Throttle Customer {label} {suffix}",
        )
        reference = f"load-release-order-{label}-{suffix}"
        order = Order.objects.create(
            customer=customer,
            reference=reference,
            title=f"Load release order {label} {suffix}",
            researcher_name=f"Load researcher {suffix}",
            offering="paper",
            state="paid_awaiting_delivery",
            intake_completed=True,
            version=1,
        )
        quote = Quote.objects.create(
            order=order, option="standard", total=400, duration=4
        )
        PaymentObligation.objects.create(
            quote=quote, kind="deposit", amount=200, status="paid"
        )
        PaymentObligation.objects.create(
            quote=quote, kind="final_payment", amount=200, status="paid"
        )
        content = f"PK\x03\x04load-archive-{label}-{suffix}".encode()
        storage = root / f"load-delivery-{label}-{suffix}"
        storage.write_bytes(content)
        document = FileReference.objects.create(
            order=order,
            reference=f"load-delivery-doc-{label}-{suffix}",
            purpose="archive",
            available=True,
            storage_path=str(storage),
            checksum=hashlib.sha256(content).hexdigest(),
            size=len(content),
            version=1,
        )
        work = OutboxWork.objects.create(
            work_type="file_release",
            effect_key=f"release:{reference}:v1",
            target_version=1,
            payload={
                "order_reference": reference,
                "telegram_id": customer.telegram_id,
                "document_reference": document.reference,
            },
            next_retry_at=now,
        )
        ctx["sensitive"].update(
            {
                customer.display_name,
                str(customer.telegram_id),
                reference,
                document.reference,
            }
        )
        return customer, order, document, work

    class RateLimitedTelegram:
        def __init__(self):
            self.calls = []

        def send_document_bytes(
            self, chat_id, filename, content, *, caption=None
        ):
            self.calls.append((chat_id, filename))
            raise TelegramError(
                "telegram request failed",
                status_code=429,
                retry_after=30,
                reason="telegram_retry_after",
            )

    class RecordingTelegram:
        def __init__(self):
            self.uploads = []

        def send_document_bytes(
            self, chat_id, filename, content, *, caption=None
        ):
            self.uploads.append((str(chat_id), filename, content))
            return {
                "ok": True,
                "result": {
                    "message_id": len(self.uploads),
                    "date": int(timezone.now().timestamp()),
                },
            }

    class ServerErrorTelegram:
        def __init__(self):
            self.calls = 0

        def send_document_bytes(
            self, chat_id, filename, content, *, caption=None
        ):
            self.calls += 1
            raise TelegramError(
                "telegram request failed",
                status_code=500,
                reason="telegram_server_error",
            )

    now = timezone.now()
    with patch(
        "outbox.worker.require_channel_membership", lambda _id: None
    ):
        _c1, order1, _d1, limited_work = seed("limited")
        throttled = process_outbox_work(
            limited_work.id, telegram=RateLimitedTelegram(), now=now
        )
        failed_release_kept_pending = (
            throttled.status == "pending"
            and throttled.completed_at is None
            and throttled.attempt_count == 1
            and throttled.failure_reason == "telegram_retry_after"
            and not DeliverySend.objects.filter(order=order1).exists()
        )
        delay_honored = (
            throttled.next_retry_at == now + timedelta(seconds=30)
        )
        early = RecordingTelegram()
        too_early = process_outbox_work(
            limited_work.id,
            telegram=early,
            now=now + timedelta(seconds=29),
        )
        delay_honored = (
            delay_honored
            and too_early.status == "pending"
            and too_early.attempt_count == 1
            and early.uploads == []
        )
        delivered = process_outbox_work(
            limited_work.id,
            telegram=RecordingTelegram(),
            now=now + timedelta(seconds=30),
        )
        rate_limit_delay_honored = (
            delay_honored
            and delivered.status == "completed"
            and len(early.uploads) == 0
        )

        backoff = settings.OUTBOX_RETRY_BACKOFF_SECONDS
        _c2, _order2, _d2, transient_work = seed("transient")
        transient = process_outbox_work(
            transient_work.id, telegram=ServerErrorTelegram(), now=now
        )
        backoff_delay = (
            transient.status == "pending"
            and transient.attempt_count == 1
            and transient.failure_reason == "telegram_server_error"
            and transient.next_retry_at == now + timedelta(seconds=backoff)
        )
        early_transient = RecordingTelegram()
        early_result = process_outbox_work(
            transient_work.id,
            telegram=early_transient,
            now=now + timedelta(seconds=max(0, backoff - 1)),
        )
        recovered = process_outbox_work(
            transient_work.id,
            telegram=RecordingTelegram(),
            now=now + timedelta(seconds=backoff),
        )
        transient_failure_backoff = (
            backoff_delay
            and early_result.attempt_count == 1
            and early_transient.uploads == []
            and recovered.status == "completed"
        )

        _c3, _order3, _d3, exhausted_work = seed("exhausted")
        failed = exhausted_work
        current = now
        for _ in range(settings.OUTBOX_MAX_ATTEMPTS):
            failed = process_outbox_work(
                exhausted_work.id,
                telegram=ServerErrorTelegram(),
                now=current,
            )
            exhausted_work.refresh_from_db()
            if exhausted_work.status != "exhausted":
                current = exhausted_work.next_retry_at
        exhausted = (
            failed.status == "exhausted"
            and failed.failure_reason == "telegram_server_error"
            and failed.completed_at is None
            and failed.outcome is None
        )

    manager = get_user_model().objects.create_user(
        username=f"load-throttle-manager-{suffix}",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    ctx["sensitive"].update({manager.username})
    client = Client()
    client.force_login(manager)
    page = client.get(
        "/admin/outbox/outboxwork/",
        {"q": exhausted_work.effect_key},
        secure=True,
    )
    html = page.content.decode()
    exhausted_surfaced_to_manager = (
        exhausted
        and page.status_code == 200
        and "exhausted" in html.lower()
        and "telegram_server_error" in html
        and exhausted_work.effect_key in html
    )

    return {
        "rate_limit_delay_honored": rate_limit_delay_honored,
        "failed_release_kept_pending": failed_release_kept_pending,
        "transient_failure_backoff": transient_failure_backoff,
        "exhausted_surfaced_to_manager": exhausted_surfaced_to_manager,
    }


def _scenario_backlog_drainage(ctx):
    import hashlib
    import queue
    import re
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from datetime import timedelta
    from pathlib import Path

    from django.db import close_old_connections, connection
    from django.test import override_settings
    from django.utils import timezone

    from access.models import UpdateInbox
    from openscience.monitoring import (
        collect_operational_metrics,
        record_checkout_latency,
    )
    from orders.models import FileReference, Order
    from outbox.models import NotificationAttempt, OutboxWork
    from outbox.worker import process_outbox_work

    suffix = ctx["suffix"]
    now = timezone.now()
    root = Path(settings.PRIVATE_DOCUMENT_ROOT)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)

    customer = Customer.objects.create(
        telegram_id=_next_telegram_id(),
        display_name=f"Load Backlog Customer {suffix}",
    )
    ctx["sensitive"].update(
        {customer.display_name, str(customer.telegram_id)}
    )

    update_ids = []
    base_update_id = 9_000_000_000 + (uuid.uuid4().int % 100_000_000) * 10
    for index in range(5):
        row = UpdateInbox.objects.create(
            update_id=base_update_id + index,
            customer=customer,
            sender_id=customer.telegram_id,
            payload={"kind": "message"},
        )
        UpdateInbox.objects.filter(pk=row.pk).update(
            created_at=now - timedelta(seconds=1)
        )
        update_ids.append(row.pk)

    work_ids = []
    notifications = []
    for index in range(6):
        work = OutboxWork.objects.create(
            work_type="notification",
            effect_key=f"load-backlog-notification-{suffix}-{index}",
            target_version=1,
            payload={
                "telegram_id": customer.telegram_id,
                "text": f"Load backlog message {index} {suffix}",
            },
            next_retry_at=now,
        )
        notifications.append(work)
        work_ids.append(work.pk)
    OutboxWork.objects.filter(pk=notifications[0].pk).update(
        created_at=now - timedelta(seconds=120)
    )
    NotificationAttempt.objects.create(
        work=notifications[0],
        customer=customer,
        recipient_telegram_id=customer.telegram_id,
        attempted_at=now - timedelta(seconds=60),
        outcome="failed",
        failure_reason="telegram_failure",
    )

    order = Order.objects.create(
        customer=customer,
        reference=f"load-backlog-order-{suffix}",
        title=f"Load backlog order {suffix}",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
    )
    content = b"PK\x03\x04" + (b"x" * 4092)
    storage = root / f"load-backlog-{suffix}"
    storage.write_bytes(content)
    document = FileReference.objects.create(
        order=order,
        reference=f"load-backlog-document-{suffix}",
        purpose="archive",
        available=True,
        storage_path=str(storage),
        checksum=hashlib.sha256(content).hexdigest(),
        size=len(content),
        version=1,
    )
    mirror_work = OutboxWork.objects.create(
        work_type="document_mirror",
        effect_key=f"load-backlog-mirror-{suffix}",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "document_reference": document.reference,
            "version": 1,
            "purpose": "archive",
        },
        next_retry_at=now,
    )
    work_ids.append(mirror_work.pk)
    ctx["sensitive"].update(
        {
            order.reference,
            document.reference,
            f"Load backlog message 0 {suffix}",
        }
    )

    checkout_customer, checkout_order, _q, _d, _attempt, payload = (
        _seed_checkout_customer("Backlog", f"{suffix}-checkout")
    )
    ctx["sensitive"].update(
        {
            checkout_customer.display_name,
            str(checkout_customer.telegram_id),
            checkout_order.reference,
            payload,
        }
    )
    checkout_started = time.monotonic()
    validation = handle_precheckout(
        checkout_customer,
        {
            "id": f"load-backlog-pre-{suffix}",
            "from": {"id": checkout_customer.telegram_id},
            "currency": "XTR",
            "total_amount": 425,
            "invoice_payload": payload,
        },
    )
    checkout_response_ms = round(
        (time.monotonic() - checkout_started) * 1000.0, 2
    )
    record_checkout_latency(checkout_response_ms, at=now)

    metrics_before = collect_operational_metrics(
        now=now,
        window_hours=24,
        storage_days=7,
        document_root=root,
    )
    queued_before = metrics_before["queued_file_bytes"].value

    class LoadTelegram:
        def __init__(self):
            self.lock = threading.Lock()
            self.sequence = 0
            self.messages = []
            self.documents = []

        def send_message(self, chat_id, text):
            with self.lock:
                self.sequence += 1
                self.messages.append((chat_id, text))
                return {
                    "ok": True,
                    "result": {
                        "message_id": self.sequence,
                        "date": int(now.timestamp()),
                    },
                }

        def send_document_bytes(
            self, chat_id, filename, content, *, caption=None
        ):
            with self.lock:
                self.sequence += 1
                self.documents.append((chat_id, filename))
                return {
                    "ok": True,
                    "result": {
                        "message_id": self.sequence,
                        "date": int(now.timestamp()),
                    },
                }

    workers = int(ctx.get("workers") or 3)
    if workers < 1:
        workers = 1
    telegram = LoadTelegram()
    with override_settings(
        STAFF_CHANNEL_ID="-100staff",
        PRIVATE_CHANNEL_ID="-100staff",
    ):
        if connection.vendor == "sqlite":
            for work_id in work_ids:
                process_outbox_work(
                    work_id, telegram=telegram, now=now
                )
        else:
            pending_ids = queue.Queue()
            for work_id in work_ids:
                pending_ids.put(work_id)

            def run_worker():
                close_old_connections()
                try:
                    while True:
                        try:
                            work_id = pending_ids.get_nowait()
                        except queue.Empty:
                            return
                        process_outbox_work(
                            work_id, telegram=telegram, now=now
                        )
                finally:
                    close_old_connections()

            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [
                    pool.submit(run_worker) for _ in range(workers)
                ]
                for future in futures:
                    future.result()

    remaining = OutboxWork.objects.filter(pk__in=work_ids).exclude(
        status="completed"
    ).count()
    queue_drained = (
        remaining == 0 and len(work_ids) == 7
    )
    metrics_after = collect_operational_metrics(
        now=now,
        window_hours=24,
        storage_days=7,
        document_root=root,
    )
    queued_after = metrics_after["queued_file_bytes"].value

    compose_path = Path(__file__).resolve().parent.parent / "compose.yaml"
    compose_text = compose_path.read_text(encoding="utf-8")
    poller_count = len(
        re.findall(r"^  poller:\s*$", compose_text, re.MULTILINE)
    )
    one_poller = poller_count == 1

    metrics_recorded = (
        metrics_before["peak_update_rate"].value >= 5
        and metrics_before["checkout_response_latency"].value
        >= checkout_response_ms
        and metrics_before["oldest_pending_job_age"].value >= 119.0
        and queued_before >= 4096
        and metrics_before["failed_sends"].value >= 1
    )
    checkout_responsive = (
        validation.get("ok") is True and checkout_response_ms < 10_000.0
    )

    return {
        "workload_updates": 5,
        "workload_jobs": len(work_ids),
        "backlog_jobs_before": len(work_ids),
        "backlog_jobs_after": remaining,
        "worker_count": workers,
        "workers_added": workers > 1,
        "queue_drained": queue_drained,
        "queue_bytes_released": queued_after < queued_before,
        "checkout_response_ms": checkout_response_ms,
        "checkout_responsive": checkout_responsive,
        "poller_count": poller_count,
        "one_poller": one_poller,
        "metrics_recorded": metrics_recorded,
        "peak_update_rate": (
            f"{metrics_before['peak_update_rate'].value} updates/min"
        ),
        "checkout_response_latency": (
            f"{metrics_before['checkout_response_latency'].value} ms"
        ),
        "oldest_pending_job_age": (
            f"{metrics_before['oldest_pending_job_age'].value} seconds"
        ),
        "queued_file_bytes": (
            f"{metrics_before['queued_file_bytes'].value} bytes"
        ),
        "daily_storage_growth": (
            f"{metrics_before['daily_storage_growth'].value} bytes/day"
        ),
        "failed_sends": f"{metrics_before['failed_sends'].value} sends",
        "resource_transfer_max_concurrency": int(
            getattr(settings, "TRANSFER_MAX_CONCURRENCY", 2)
        ),
        "resource_transfer_max_in_flight_bytes": int(
            getattr(settings, "TRANSFER_MAX_IN_FLIGHT_BYTES", 64 * 1024**2)
        ),
        "resource_transfer_min_free_bytes": int(
            getattr(settings, "TRANSFER_MIN_FREE_BYTES", 256 * 1024**2)
        ),
        "resource_outbox_max_attempts": int(
            settings.OUTBOX_MAX_ATTEMPTS
        ),
        "resource_outbox_retry_backoff_seconds": int(
            settings.OUTBOX_RETRY_BACKOFF_SECONDS
        ),
        "resource_celery_concurrency": int(
            ctx["env"].get("CELERY_CONCURRENCY") or 1
        ),
    }


SCENARIOS = {
    "slow_upload_checkout": _scenario_slow_upload_checkout,
    "transfer_capacity": _scenario_transfer_capacity,
    "transfer_limits": _scenario_transfer_limits,
    "throttled_delivery": _scenario_throttled_delivery,
    "backlog_drainage": _scenario_backlog_drainage,
}
SCENARIO_ORDER = (
    "slow_upload_checkout",
    "transfer_capacity",
    "transfer_limits",
    "throttled_delivery",
    "backlog_drainage",
)
ACTIONS = {
    "slow_upload_checkout": (
        "Check poller pre-checkout handling and validation timeout, then rerun "
        "--scenario slow_upload_checkout."
    ),
    "transfer_capacity": (
        "Check transfer admission, disk and memory limits, temp cleanup and "
        "streaming download, then rerun --scenario transfer_capacity."
    ),
    "transfer_limits": (
        "Check 20 MB upload and 50 MB archive limits and side effects, then "
        "rerun --scenario transfer_limits."
    ),
    "throttled_delivery": (
        "Check Telegram throttling retry delay, release backoff and exhausted "
        "send visibility, then rerun --scenario throttled_delivery."
    ),
    "backlog_drainage": (
        "Check worker capacity, queue drainage, checkout latency and single "
        "poller configuration, then rerun --scenario backlog_drainage."
    ),
}


def run_load_scenarios(
    *, env=None, telegram=None, scenarios=None, version=None, workers=None
):
    env = dict(os.environ if env is None else env)
    version = (
        version
        or env.get("DEPLOYMENT_VERSION")
        or getattr(settings, "DEPLOYMENT_VERSION", "")
        or "unversioned"
    ).strip()
    sensitive = set(_env_sensitive_values(env))
    problem = _isolation_problem(env)
    if problem:
        return LoadScenarioReport(
            version=version,
            checks=[
                LoadScenarioCheck(
                    "isolation",
                    False,
                    "stopped: production resources selected",
                    action=problem,
                )
            ],
            sensitive_values=tuple(sensitive),
        )
    names = list(dict.fromkeys(scenarios)) if scenarios else list(SCENARIO_ORDER)
    unknown = [name for name in names if name not in SCENARIOS]
    if unknown:
        return LoadScenarioReport(
            version=version,
            checks=[
                LoadScenarioCheck(
                    "unknown_scenario",
                    False,
                    "unknown load scenario",
                    action="Use one of: " + ", ".join(SCENARIO_ORDER) + ".",
                )
            ],
            sensitive_values=tuple(sensitive),
        )
    suffix = uuid.uuid4().hex[:10]
    ctx = {
        "env": env,
        "suffix": suffix,
        "workers": workers,
        "sensitive": set(),
        "telegram": telegram,
    }
    checks = []
    for name in names:
        try:
            evidence = SCENARIOS[name](ctx)
            passed = all(
                value is True
                for value in evidence.values()
                if isinstance(value, bool)
            )
            checks.append(
                LoadScenarioCheck(
                    name,
                    passed,
                    "completed" if passed else "failed",
                    evidence,
                    action="" if passed else ACTIONS.get(name, ""),
                )
            )
        except Exception as error:
            checks.append(
                LoadScenarioCheck(
                    name,
                    False,
                    "failed",
                    {"error": type(error).__name__},
                    action=ACTIONS.get(
                        name, "Fix the failed load scenario and rerun it."
                    ),
                )
            )
        sensitive.update(ctx["sensitive"])
    return LoadScenarioReport(
        version=version,
        checks=checks,
        sensitive_values=tuple(sensitive),
    )
