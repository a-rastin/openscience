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


SCENARIOS = {
    "slow_upload_checkout": _scenario_slow_upload_checkout,
    "transfer_capacity": _scenario_transfer_capacity,
}
SCENARIO_ORDER = ("slow_upload_checkout", "transfer_capacity")
ACTIONS = {
    "slow_upload_checkout": (
        "Check poller pre-checkout handling and validation timeout, then rerun "
        "--scenario slow_upload_checkout."
    ),
    "transfer_capacity": (
        "Check transfer admission, disk and memory limits, temp cleanup and "
        "streaming download, then rerun --scenario transfer_capacity."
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
