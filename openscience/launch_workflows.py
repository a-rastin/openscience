import io
import os
import secrets
import uuid
import zipfile
from dataclasses import dataclass, field
from datetime import timedelta
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.utils import timezone

from access.membership import ChannelMembershipRequired
from orders.delivery import (
    DeliveryWaitingForMembership,
    first_confirmed_original_delivery,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive
from orders.models import DeliverySend, FileReference, Order
from orders.services import mark_order_ready, order_detail
from outbox.models import OutboxWork
from outbox.services import reactivate_waiting_releases
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from payments.services import (
    handle_precheckout,
    handle_successful_payment,
    start_final_payment,
)
from quotes.models import Quote
from revisions.services import submit_revision


@dataclass(frozen=True)
class WorkflowCheck:
    name: str
    passed: bool
    outcome: str
    evidence: dict = field(default_factory=dict)
    action: str = ""


@dataclass
class LaunchWorkflowReport:
    version: str
    checks: list[WorkflowCheck] = field(default_factory=list)
    sensitive_values: tuple[str, ...] = ()

    @property
    def ready(self):
        return bool(self.checks) and all(check.passed for check in self.checks)

    def _redact(self, value):
        text = str(value)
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
            "Launch workflows: " + ("passed" if self.ready else "failed")
        )
        return lines


def _format_value(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


class _TrackedTelegram:
    def __init__(self, inner):
        self.inner = inner
        self.document_uploads = []
        self.messages = []
        self.refund_calls = []

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        response = self.inner.send_document_bytes(
            chat_id, filename, content, caption=caption
        )
        self.document_uploads.append(
            {
                "chat_id": str(chat_id),
                "filename": filename,
                "content": content,
                "caption": caption,
            }
        )
        return response

    def send_message(self, chat_id, text):
        response = self.inner.send_message(chat_id, text)
        self.messages.append((str(chat_id), text))
        return response

    def refund_stars(self, user_id, telegram_payment_charge_id):
        response = self.inner.refund_stars(user_id, telegram_payment_charge_id)
        self.refund_calls.append((str(user_id), telegram_payment_charge_id))
        return response


class _RunContext:
    def __init__(self, telegram, suffix):
        self.telegram = _TrackedTelegram(telegram)
        self.suffix = suffix
        self.manager = None
        self.sensitive = set()
        self._telegram_id = 880_000_000 + secrets.randbelow(10_000_000)
        self._sequence = 0

    def next_telegram_id(self):
        from access.models import Customer

        while Customer.objects.filter(
            telegram_id=self._telegram_id
        ).exists():
            self._telegram_id += 1
        value = self._telegram_id
        self._telegram_id += 1
        return value

    def next_token(self, label):
        self._sequence += 1
        return f"{label}-{self.suffix}-{self._sequence}"

    def get_manager(self):
        if self.manager is not None:
            return self.manager
        User = get_user_model()
        username = f"launch-manager-{self.suffix}"
        password = secrets.token_urlsafe(24)
        self.manager = User.objects.create_user(
            username=username,
            password=password,
            is_staff=True,
            is_superuser=True,
            is_active=True,
        )
        self.sensitive.update({username, password})
        return self.manager

    def new_customer(self, label):
        from access.models import Customer

        telegram_id = self.next_telegram_id()
        display_name = f"Launch {label} Customer {self.suffix}"
        customer = Customer.objects.create(
            telegram_id=telegram_id, display_name=display_name
        )
        self.sensitive.update({display_name, str(telegram_id)})
        return customer


def _paper_archive(label):
    docx_buffer = io.BytesIO()
    with zipfile.ZipFile(docx_buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in (
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document/>"),
        ):
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in (
            (
                "main.pdf",
                b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
                + label
                + b"\n%%EOF\n",
            ),
            ("main.docx", docx_buffer.getvalue()),
        ):
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def _scenario_paid_delivery_membership(ctx):
    manager = ctx.get_manager()
    customer = ctx.new_customer("Delivery")
    reference = ctx.next_token("launch-delivery")
    title = f"Launch delivery order {ctx.suffix}"
    researcher = f"Launch researcher {ctx.suffix}"
    ctx.sensitive.update({reference, title, researcher})
    now = timezone.now()
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title=title,
        researcher_name=researcher,
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
        accepted_at=now,
        due_at=now + timedelta(days=4),
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="unpaid"
    )
    archive_bytes = _paper_archive(b"launch-workflow-original-marker")
    archive = register_delivery_archive(
        order.pk,
        content=archive_bytes,
        filename="launch-delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key=ctx.next_token("archive"),
    )
    order.refresh_from_db()
    mirror = OutboxWork.objects.get(
        work_type="document_mirror",
        payload__document_reference=archive.reference,
    )
    mirrored = process_outbox_work(
        mirror.id, telegram=ctx.telegram, now=timezone.now()
    )
    if mirrored.status != "completed":
        raise RuntimeError("document_mirror_failed")
    staff_channel_ok = any(
        upload["chat_id"] == str(settings.STAFF_CHANNEL_ID)
        for upload in ctx.telegram.document_uploads
    )

    mark_order_ready(
        order.pk,
        reviewed_version=order.version,
        actor=manager,
        correlation_key=ctx.next_token("ready"),
    )
    order.refresh_from_db()
    readiness_release_works = OutboxWork.objects.filter(
        work_type="file_release", payload__order_reference=reference
    ).count()
    readiness_sends = DeliverySend.objects.filter(order=order).count()
    readiness_released_zip = bool(
        readiness_release_works or readiness_sends
    )
    if order.state != "ready_for_final_payment" or readiness_released_zip:
        raise RuntimeError("readiness_released_zip")

    checkout = start_final_payment(customer, reference)
    invoice_payload = checkout["invoice"]["payload"]
    approval = handle_precheckout(
        customer,
        {
            "id": ctx.next_token("pre"),
            "currency": "XTR",
            "total_amount": 200,
            "invoice_payload": invoice_payload,
        },
    )
    if approval != {"ok": True}:
        raise RuntimeError("final_payment_not_approved")
    charge_id = ctx.next_token("launch-final-charge")
    ctx.sensitive.add(charge_id)
    handle_successful_payment(
        customer,
        {
            "currency": "XTR",
            "total_amount": 200,
            "invoice_payload": invoice_payload,
            "telegram_payment_charge_id": charge_id,
            "provider_payment_charge_id": ctx.next_token("provider"),
        },
    )
    order.refresh_from_db()
    if order.state != "paid_awaiting_delivery":
        raise RuntimeError("final_payment_not_settled")
    release_work = OutboxWork.objects.get(
        work_type="file_release",
        effect_key=f"release:{reference}:v{order.version}",
    )

    membership = {"left": True}

    def membership_check(telegram_id):
        if membership["left"]:
            raise ChannelMembershipRequired(
                settings.PUBLIC_CHANNEL_JOIN_URL
                or "https://t.me/launch_test_channel"
            )
        reactivate_waiting_releases(telegram_id, now=timezone.now())

    with (
        patch("outbox.worker.require_channel_membership", membership_check),
        patch("orders.delivery.require_channel_membership", membership_check),
    ):
        waiting = process_outbox_work(
            release_work.id, telegram=ctx.telegram, now=timezone.now()
        )
        membership_loss_blocked = waiting.status == "waiting_for_membership"
        blocked_access = False
        try:
            retrieve_order_archive(
                customer,
                reference,
                archive.reference,
                telegram=ctx.telegram,
                now=timezone.now(),
            )
        except DeliveryWaitingForMembership:
            blocked_access = True
        no_delivery_while_left = not DeliverySend.objects.filter(
            order=order
        ).exists()
        if not (
            membership_loss_blocked
            and blocked_access
            and no_delivery_while_left
        ):
            raise RuntimeError("membership_loss_not_blocked")

        membership["left"] = False
        release_work.refresh_from_db()
        delivered = process_outbox_work(
            release_work.id, telegram=ctx.telegram, now=timezone.now()
        )
        if delivered.status != "completed":
            raise RuntimeError("rejoined_delivery_failed")

    order.refresh_from_db()
    send = DeliverySend.objects.filter(order=order).first()
    if send is None or order.state != "delivered":
        raise RuntimeError("delivery_not_confirmed")
    first_send = first_confirmed_original_delivery(order)
    if first_send is None or first_send.sent_at is None:
        raise RuntimeError("delivery_timestamp_missing")
    customer_uploads = [
        upload
        for upload in ctx.telegram.document_uploads
        if upload["chat_id"] == str(customer.telegram_id)
    ]
    zip_bytes_match = bool(customer_uploads) and (
        customer_uploads[-1]["content"] == archive_bytes
    )
    if not zip_bytes_match:
        raise RuntimeError("zip_bytes_mismatch")
    detail = order_detail(customer, reference)
    bot_archive_available = any(
        str(button.get("action", "")).startswith("file:")
        for button in detail.get("buttons", [])
    )
    revision = submit_revision(
        customer,
        reference,
        text="Launch timely free revision",
        retry_key=ctx.next_token("revision"),
    )
    free_revision_started = (
        revision.get("eligibility") == "free"
        and revision.get("fee") == 0
    )
    if not free_revision_started:
        raise RuntimeError("free_revision_month_not_started")

    return {
        "readiness_released_zip": readiness_released_zip,
        "final_payment_settled": True,
        "membership_loss_blocked": membership_loss_blocked,
        "blocked_access_while_left": blocked_access,
        "no_delivery_timestamp_while_left": no_delivery_while_left,
        "rejoined_delivery_completed": True,
        "recipient_is_owner": send.recipient_telegram_id
        == customer.telegram_id,
        "zip_bytes_match": zip_bytes_match,
        "delivery_timestamp_recorded": first_send.sent_at is not None,
        "first_send_starts_free_revision_month": free_revision_started,
        "revision_eligibility": revision.get("eligibility", ""),
        "staff_channel_mirror_sent": staff_channel_ok,
        "bot_archive_available": bot_archive_available,
    }


SCENARIOS = {
    "paid_delivery_membership": _scenario_paid_delivery_membership,
}
SCENARIO_ORDER = ("paid_delivery_membership",)
ACTIONS = {
    "paid_delivery_membership": (
        "Check membership gating, Final Payment settlement and file release, "
        "then rerun --check paid_delivery_membership."
    ),
}


def _env_sensitive_values(env):
    keys = (
        "TELEGRAM_BOT_TOKEN",
        "BOT_API_TOKEN",
        "SECRET_KEY",
        "PUBLIC_CHANNEL_ID",
        "PRIVATE_CHANNEL_ID",
        "STAFF_CHANNEL_ID",
        "SUPPORT_TELEGRAM_CONTACT",
        "SUPPORT_EMAIL",
        "DB_PASSWORD",
    )
    return tuple(
        value
        for key in keys
        if (value := str(env.get(key) or "").strip())
    )


def _isolation_problem(env):
    environment = str(env.get("OPENSCIENCE_ENV") or "").strip().lower()
    project = str(env.get("COMPOSE_PROJECT_NAME") or "").strip().lower()
    if environment != "test":
        return (
            "Select the isolated test deployment with OPENSCIENCE_ENV=test "
            "before running launch workflows."
        )
    if project and ("prod" in project or project == "openscience"):
        return (
            "COMPOSE_PROJECT_NAME selects a production project; use the "
            "isolated test project before running launch workflows."
        )
    public_id = str(env.get("PUBLIC_CHANNEL_ID") or "").strip()
    private_id = str(
        env.get("PRIVATE_CHANNEL_ID") or env.get("STAFF_CHANNEL_ID") or ""
    ).strip()
    if not public_id or not private_id or public_id == private_id:
        return (
            "Configure separate isolated PUBLIC_CHANNEL_ID and private test "
            "channel IDs before running launch workflows."
        )
    return ""


def run_launch_workflows(
    *, env=None, telegram=None, only=None, version=None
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
        return LaunchWorkflowReport(
            version=version,
            checks=[
                WorkflowCheck(
                    "isolation",
                    False,
                    "stopped: production resources selected",
                    action=problem,
                )
            ],
            sensitive_values=tuple(sensitive),
        )
    if telegram is None:
        from outbox.telegram import TelegramAdapter

        telegram = TelegramAdapter()
    names = list(dict.fromkeys(only)) if only else list(SCENARIO_ORDER)
    unknown = [name for name in names if name not in SCENARIOS]
    if unknown:
        return LaunchWorkflowReport(
            version=version,
            checks=[
                WorkflowCheck(
                    "unknown_check",
                    False,
                    "unknown launch workflow check",
                    action="Use one of: " + ", ".join(SCENARIO_ORDER) + ".",
                )
            ],
            sensitive_values=tuple(sensitive),
        )
    suffix = uuid.uuid4().hex[:10]
    ctx = _RunContext(telegram, suffix)
    checks = []
    for name in names:
        try:
            evidence = SCENARIOS[name](ctx)
            checks.append(WorkflowCheck(name, True, "completed", evidence))
        except Exception as error:
            checks.append(
                WorkflowCheck(
                    name,
                    False,
                    "failed",
                    {"error": type(error).__name__},
                    action=ACTIONS.get(
                        name,
                        "Fix the failed launch check and rerun --check "
                        f"{name}.",
                    ),
                )
            )
        sensitive.update(ctx.sensitive)
    return LaunchWorkflowReport(
        version=version,
        checks=checks,
        sensitive_values=tuple(sensitive),
    )
