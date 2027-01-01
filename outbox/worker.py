import hashlib
import inspect
import secrets
from datetime import timedelta
from pathlib import Path

from django.conf import settings
from django.db import transaction

from access.membership import (
    ChannelMembershipRequired,
    require_channel_membership,
)
from orders.delivery import (
    DeliveryDeferred,
    DeliveryMembershipUnavailable,
    DeliveryRejected,
    DeliveryUncertain,
    DeliveryWaitingForMembership,
    deliver_order_archive,
)
from orders.models import DELIVERY_ARCHIVE_PURPOSES, FileReference, Order
from outbox import clock
from outbox.models import NotificationAttempt, OutboxWork, RefundPortion
from outbox.refunds import (
    classify_refund_transactions,
    declared_refund_total,
    ensure_refund_portions,
    mark_refunded_obligation,
    record_refund_evidence,
)
from outbox.telegram import TelegramAdapter, TelegramError
from orders.transfers import TransferRejected, default_transfer_gate

RELEASE_ELIGIBLE_STATES = {"paid_awaiting_delivery", "delivered"}


class WorkSkipped(Exception):
    pass


class WorkDeferred(Exception):
    pass


class WorkWaitingForMembership(Exception):
    pass


def claim_work(work_id, *, now=None, lease_seconds=None):
    now = now or clock.now()
    if lease_seconds is None:
        lease_seconds = settings.OUTBOX_LEASE_SECONDS
    token = secrets.token_hex(16)
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        claimable = work.status in {
            "pending",
            "waiting_for_membership",
        } or (
            work.status == "uncertain" and work.work_type == "refund"
        )
        if work.completed_at is not None or not claimable:
            return None, work
        if work.next_retry_at > now:
            return None, work
        if (
            work.claim_token
            and work.lease_expires_at is not None
            and work.lease_expires_at > now
        ):
            return None, work
        work.claim_token = token
        work.lease_expires_at = now + timedelta(seconds=lease_seconds)
        if work.status == "uncertain":
            work.save(update_fields=["claim_token", "lease_expires_at"])
        else:
            work.status = "pending"
            work.save(
                update_fields=["status", "claim_token", "lease_expires_at"]
            )
        return token, work


def _record_notification_attempt(
    work,
    *,
    outcome,
    attempted_at,
    failure_reason="",
    next_retry_at=None,
):
    if work.work_type != "notification":
        return
    payload = work.payload if isinstance(work.payload, dict) else {}
    customer = None
    customer_id = payload.get("customer_id")
    if isinstance(customer_id, int) and not isinstance(customer_id, bool):
        from access.models import Customer

        customer = Customer.objects.filter(pk=customer_id).first()
    telegram_id = payload.get("telegram_id") or payload.get("user_id")
    if (
        (not isinstance(telegram_id, int) or isinstance(telegram_id, bool))
        and customer is not None
    ):
        telegram_id = customer.telegram_id
    if not isinstance(telegram_id, int) or isinstance(telegram_id, bool):
        return
    if customer is None:
        from access.models import Customer

        customer = Customer.objects.filter(telegram_id=telegram_id).first()
    NotificationAttempt.objects.create(
        work=work,
        customer=customer,
        recipient_telegram_id=telegram_id,
        attempted_at=attempted_at,
        outcome=outcome,
        failure_reason=failure_reason or "",
        next_retry_at=next_retry_at,
    )


def _record_mirror_evidence(work, outcome):
    if work.work_type != "document_mirror" or not isinstance(outcome, dict):
        return
    channel_id = outcome.get("channel_id")
    message_id = outcome.get("message_id")
    if not (
        outcome.get("state") == "succeeded"
        and isinstance(channel_id, str)
        and channel_id
        and isinstance(message_id, int)
        and not isinstance(message_id, bool)
        and message_id > 0
    ):
        return
    from orders.models import DocumentMirror

    mirror = (
        DocumentMirror.objects.select_for_update().filter(work=work).first()
    )
    if mirror is not None and mirror.message_id is None:
        mirror.channel_id = channel_id
        mirror.message_id = message_id
        mirror.sent_at = clock.now()
        mirror.save(update_fields=["channel_id", "message_id", "sent_at"])


def record_work_outcome(work_id, *, token, outcome, now=None):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        _record_mirror_evidence(work, outcome)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return None
        work.outcome = outcome
        work.save(update_fields=["outcome"])
        if (
            work.work_type == "notification"
            and isinstance(outcome, dict)
            and outcome.get("state") == "succeeded"
        ):
            _record_notification_attempt(
                work,
                outcome="succeeded",
                attempted_at=now or clock.now(),
            )
        return work


def complete_work(work_id, *, token, now):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        if work.outcome is None:
            raise ValueError("cannot complete work without an outcome")
        work.status = "completed"
        work.attempt_count += 1
        work.failure_reason = ""
        work.completed_at = now
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "attempt_count",
                "failure_reason",
                "completed_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        if work.work_type == "refund":
            _mark_refunded_obligation(work)
        return work


def _mark_refunded_obligation(work):
    mark_refunded_obligation(work)


def _check_eligibility(work):
    payload = work.payload if isinstance(work.payload, dict) else {}
    if work.work_type == "notification" and payload.get("optional") is True:
        from outbox.notifications import optional_notifications_enabled

        if not optional_notifications_enabled():
            raise WorkSkipped("optional_notifications_disabled")
        policy_version = payload.get("policy_version")
        if policy_version is None and work.effect_key.startswith(
            "notification:policy:"
        ):
            policy_version = work.target_version
        if policy_version is not None:
            from outbox.models import NotificationPolicy

            current_version = (
                NotificationPolicy.objects.filter(pk=1)
                .values_list("version", flat=True)
                .first()
            )
            if (
                isinstance(policy_version, bool)
                or not isinstance(policy_version, int)
                or current_version != policy_version
            ):
                raise WorkSkipped("notification_policy_superseded")
    reference = payload.get("order_reference") or payload.get("reference")
    if work.work_type == "document_mirror":
        if not isinstance(reference, str) or not reference:
            raise WorkSkipped("mirror_document_missing")
        order = Order.objects.filter(reference=reference).first()
        if order is None:
            raise WorkSkipped("mirror_document_missing")
        document_reference = payload.get("document_reference") or payload.get(
            "document"
        )
        if not isinstance(document_reference, str) or not document_reference:
            raise WorkSkipped("mirror_document_missing")
        document = FileReference.objects.filter(
            order=order, reference=document_reference
        ).first()
        if document is None:
            raise WorkSkipped("mirror_document_missing")
        from orders.models import DocumentDeletion

        if DocumentDeletion.objects.filter(file_reference=document).exists():
            raise WorkSkipped("document_deleted")
        if not document.available:
            raise WorkSkipped("document_unavailable")
        if document.version != work.target_version:
            raise WorkSkipped("document_version_changed")
        if (
            payload.get("version") is not None
            and payload.get("version") != document.version
        ):
            raise WorkSkipped("document_version_changed")
        from orders.models import DocumentMirror

        mirror = DocumentMirror.objects.filter(
            file_reference=document
        ).only("message_id").first()
        if mirror is not None and mirror.message_id is not None:
            raise WorkSkipped("mirror_completed")
        return order
    order = None
    if isinstance(reference, str) and reference:
        order = Order.objects.filter(reference=reference).first()
        if order is None or order.version != work.target_version:
            raise WorkSkipped("target_version_changed")
    if work.work_type == "file_release":
        if order is None or order.state not in RELEASE_ELIGIBLE_STATES:
            raise WorkSkipped("release_ineligible")
        telegram_id = order.customer.telegram_id
        for key in ("telegram_id", "user_id"):
            if key in payload and (
                isinstance(payload[key], bool)
                or not isinstance(payload[key], int)
                or payload[key] != telegram_id
            ):
                raise WorkSkipped("release_ineligible")
        document = payload.get("document_reference") or payload.get("document")
        if not isinstance(document, str) or not document:
            raise WorkSkipped("release_ineligible")
        document_reference = FileReference.objects.filter(
            order=order, reference=document
        ).first()
        if document_reference is None:
            if not FileReference.objects.filter(reference=document).exists():
                raise WorkDeferred("release_archive_unavailable")
            raise WorkSkipped("release_ineligible")
        from orders.models import DocumentDeletion

        if DocumentDeletion.objects.filter(
            file_reference=document_reference
        ).exists():
            raise WorkSkipped("document_deleted")
        if not document_reference.available:
            raise WorkDeferred("release_archive_unavailable")
        if document_reference.purpose not in DELIVERY_ARCHIVE_PURPOSES:
            raise WorkSkipped("release_ineligible")
        if document_reference.version != work.target_version:
            raise WorkSkipped("target_version_changed")
    return order


def _record_waiting_for_membership(work_id, *, token, reason):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        work.status = "waiting_for_membership"
        work.outcome = None
        work.failure_reason = reason
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "outcome",
                "failure_reason",
                "lease_expires_at",
                "claim_token",
            ]
        )
        return work


def _record_skipped(work_id, *, token, reason, now):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        work.status = "skipped"
        work.outcome = {"state": "skipped", "reason": reason}
        work.attempt_count += 1
        work.completed_at = now
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "outcome",
                "attempt_count",
                "completed_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        if work.work_type == "notification":
            _record_notification_attempt(
                work,
                outcome="skipped",
                attempted_at=now,
                failure_reason=reason,
            )
        return work


def _verification_backoff_seconds(attempts):
    return min(
        settings.OUTBOX_VERIFICATION_BACKOFF_SECONDS * (2 ** attempts),
        3600,
    )


def _record_uncertain(
    work_id,
    *,
    token,
    now=None,
    portion_key=None,
    reason="telegram_outcome_uncertain",
):
    now = now or clock.now()
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.work_type == "document_mirror"
            and work.status == "skipped"
            and work.completed_at is not None
            and isinstance(work.outcome, dict)
            and work.outcome.get("reason") == "document_deleted"
        ):
            from orders.retention import preserve_uncertain_mirror_copy

            preserve_uncertain_mirror_copy(
                work,
                reason=reason,
                outcome={"state": "uncertain", "reason": reason},
            )
            return work
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        if portion_key is not None:
            portion = RefundPortion.objects.select_for_update().get(
                work=work, portion_key=portion_key
            )
            if portion.status != "completed":
                portion.status = "uncertain"
                portion.evidence = {"state": "uncertain", "reason": reason}
                portion.save(
                    update_fields=["status", "evidence", "updated_at"]
                )
        work.status = "uncertain"
        work.outcome = {"state": "uncertain"}
        work.attempt_count += 1
        work.failure_reason = reason
        if work.work_type == "refund":
            work.verification_attempt_count = 0
            work.next_retry_at = now + timedelta(
                seconds=_verification_backoff_seconds(0)
            )
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "outcome",
                "attempt_count",
                "failure_reason",
                "next_retry_at",
                "verification_attempt_count",
                "lease_expires_at",
                "claim_token",
            ]
        )
        if work.work_type == "notification":
            _record_notification_attempt(
                work,
                outcome="uncertain",
                attempted_at=now,
                failure_reason=reason,
            )
        return work


def _record_retry(
    work_id, *, token, now, retry_after=None, reason="", portion_key=None
):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        if portion_key is not None:
            portion = RefundPortion.objects.select_for_update().get(
                work=work, portion_key=portion_key
            )
            if portion.status != "completed":
                portion.status = "pending"
                portion.evidence = {
                    "state": "pending_retry",
                    "reason": reason,
                }
                portion.save(
                    update_fields=["status", "evidence", "updated_at"]
                )
        work.attempt_count += 1
        work.failure_reason = reason
        if retry_after is not None:
            delay_seconds = retry_after
        else:
            delay_seconds = min(
                settings.OUTBOX_RETRY_BACKOFF_SECONDS
                * (2 ** (work.attempt_count - 1)),
                3600,
            )
        work.next_retry_at = now + timedelta(seconds=delay_seconds)
        work.lease_expires_at = None
        work.claim_token = None
        if work.attempt_count >= settings.OUTBOX_MAX_ATTEMPTS:
            work.status = "exhausted"
        work.save(
            update_fields=[
                "status",
                "attempt_count",
                "failure_reason",
                "next_retry_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        if work.work_type == "notification":
            _record_notification_attempt(
                work,
                outcome="failed",
                attempted_at=now,
                failure_reason=reason,
                next_retry_at=(
                    None
                    if work.status == "exhausted"
                    else work.next_retry_at
                ),
            )
        return work


def _extract_message_id(response):
    if not isinstance(response, dict):
        return None
    result = response.get("result")
    container = result if isinstance(result, dict) else response
    message_id = container.get("message_id")
    if (
        isinstance(message_id, bool)
        or not isinstance(message_id, int)
        or message_id < 1
    ):
        return None
    return message_id


def _process_document_mirror(work, *, token, telegram, now, order):
    payload = work.payload if isinstance(work.payload, dict) else {}
    document_reference = payload.get("document_reference") or payload.get(
        "document"
    )
    document = FileReference.objects.filter(
        order=order, reference=document_reference
    ).first()
    if (
        document is None
        or not document.available
        or document.version != work.target_version
    ):
        return _record_skipped(
            work.id,
            token=token,
            reason="document_unavailable",
            now=now,
        )
    try:
        root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
        path = Path(document.storage_path).resolve(strict=True)
        if not path.is_relative_to(root) or not path.is_file():
            raise OSError("invalid private path")
        content = path.read_bytes()
    except OSError:
        return _record_skipped(
            work.id,
            token=token,
            reason="document_unavailable",
            now=now,
        )
    if (
        (document.size is not None and len(content) != document.size)
        or (
            document.checksum
            and hashlib.sha256(content).hexdigest() != document.checksum
        )
    ):
        return _record_skipped(
            work.id,
            token=token,
            reason="document_unavailable",
            now=now,
        )
    gate = default_transfer_gate()
    channel_id = (
        getattr(settings, "STAFF_CHANNEL_ID", "")
        or getattr(settings, "PRIVATE_CHANNEL_ID", "")
    )
    if not isinstance(channel_id, str) or not channel_id.strip():
        return _record_retry(
            work.id,
            token=token,
            now=now,
            reason="staff_channel_not_configured",
        )
    from audit.redaction import format_channel_caption

    caption = format_channel_caption(document.version, document.purpose)
    filename = f"document-v{document.version}"
    expected_size = document.size or path.stat().st_size
    try:
        with gate.admit(expected_size):
            if callable(getattr(telegram, "send_document_file", None)):
                response = telegram.send_document_file(
                    channel_id, filename, path, caption=caption
                )
            else:
                response = telegram.send_document_bytes(
                    channel_id, filename, content, caption=caption
                )
    except TransferRejected:
        return _record_retry(
            work.id,
            token=token,
            now=now,
            reason="insufficient_temporary_space",
        )
    except TelegramError as error:
        if error.ambiguous:
            return _record_uncertain(work.id, token=token, now=now)
        return _record_retry(
            work.id,
            token=token,
            now=now,
            retry_after=error.retry_after,
            reason=error.reason,
        )
    except Exception:
        return _record_uncertain(work.id, token=token, now=now)
    message_id = _extract_message_id(response)
    if message_id is None:
        return _record_uncertain(
            work.id,
            token=token,
            now=now,
            reason="telegram_invalid_response",
        )
    from orders.models import DocumentDeletion
    from orders.retention import track_channel_copy_for_removal

    deletion = (
        DocumentDeletion.objects.filter(file_reference=document)
        .only("pk")
        .first()
    )
    if deletion is not None:
        track_channel_copy_for_removal(
            deletion.pk,
            channel_id=channel_id,
            message_id=message_id,
            now=now,
        )
        return OutboxWork.objects.get(pk=work.id)
    outcome = {
        "state": "succeeded",
        "action": "send_document",
        "channel_id": channel_id,
        "message_id": message_id,
    }
    if record_work_outcome(work.id, token=token, outcome=outcome) is None:
        deletion = (
            DocumentDeletion.objects.filter(file_reference=document)
            .only("pk")
            .first()
        )
        if deletion is not None:
            track_channel_copy_for_removal(
                deletion.pk,
                channel_id=channel_id,
                message_id=message_id,
                now=now,
            )
        return OutboxWork.objects.get(pk=work.id)
    return complete_work(work.id, token=token, now=now)


def _process_file_release(work, *, token, telegram, now, order):
    payload = work.payload if isinstance(work.payload, dict) else {}
    document = payload.get("document_reference") or payload.get("document")
    if not isinstance(document, str) or not document:
        return _record_skipped(
            work.id, token=token, reason="release_ineligible", now=now
        )
    recipient = payload.get("telegram_id")
    if recipient is None:
        recipient = payload.get("user_id")
    if recipient is None:
        recipient = order.customer.telegram_id
    try:
        result = deliver_order_archive(
            order_reference=order.reference,
            document_reference=document,
            target_version=work.target_version,
            recipient_telegram_id=recipient,
            work=work,
            telegram=telegram,
            now=now,
            membership_check=require_channel_membership,
        )
    except DeliveryRejected as error:
        return _record_skipped(
            work.id, token=token, reason=error.reason, now=now
        )
    except DeliveryDeferred as error:
        return _record_retry(
            work.id, token=token, now=now, reason=error.reason
        )
    except DeliveryWaitingForMembership as error:
        return _record_waiting_for_membership(
            work.id, token=token, reason=error.reason
        )
    except DeliveryMembershipUnavailable as error:
        return _record_retry(
            work.id, token=token, now=now, reason=error.reason
        )
    except DeliveryUncertain as error:
        return _record_uncertain(
            work.id, token=token, now=now, reason=error.reason
        )
    except TelegramError as error:
        if error.ambiguous:
            return _record_uncertain(work.id, token=token, now=now)
        return _record_retry(
            work.id,
            token=token,
            now=now,
            retry_after=error.retry_after,
            reason=error.reason,
        )
    except Exception:
        return _record_uncertain(work.id, token=token, now=now)
    send = result.send
    outcome = {
        "state": "succeeded",
        "action": "send_document",
        "version": send.version,
        "recipient_telegram_id": send.recipient_telegram_id,
        "message_id": send.message_id,
        "sent_at": send.sent_at.isoformat(),
        "response": result.response,
    }
    if record_work_outcome(work.id, token=token, outcome=outcome) is None:
        return OutboxWork.objects.get(pk=work.id)
    return complete_work(work.id, token=token, now=now)


def _prepare_action(work, telegram, *, order=None):
    if work.work_type not in {"notification", "refund"}:
        raise ValueError(f"unsupported work type: {work.work_type}")
    payload = work.payload if isinstance(work.payload, dict) else {}
    telegram_id = payload.get("telegram_id") or payload.get("user_id")
    if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
        raise ValueError("invalid telegram recipient")
    if work.work_type == "notification":
        text = payload.get("text")
        if not isinstance(text, str) or not text:
            raise ValueError("invalid notification payload")
        return "send_message", lambda: telegram.send_message(
            telegram_id, text
        )
    charge_id = payload.get("telegram_payment_charge_id") or payload.get(
        "charge_id"
    )
    if not isinstance(charge_id, str) or not charge_id:
        raise ValueError("invalid refund payload")
    return "refund_stars", lambda: telegram.refund_stars(
        telegram_id, charge_id
    )


def _mark_portion_in_flight(work_id, *, token, portion_key):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return None
        portion = RefundPortion.objects.select_for_update().get(
            work=work, portion_key=portion_key
        )
        if portion.status == "completed":
            return None
        portion.status = "in_flight"
        portion.evidence = {"state": "in_flight"}
        portion.save(update_fields=["status", "evidence", "updated_at"])
        return work


def _mark_portion_completed(
    work_id,
    *,
    token,
    portion_key,
    response,
    charge_id=None,
    amount=None,
):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return None
        portion = RefundPortion.objects.select_for_update().get(
            work=work, portion_key=portion_key
        )
        portion.status = "completed"
        portion.evidence = {
            "state": "succeeded",
            "source": (
                "telegram_receipt"
                if portion.payment_receipt_id is not None
                else "telegram_charge"
            ),
            "telegram_payment_charge_id": (
                charge_id or portion.telegram_payment_charge_id
            ),
            "amount": portion.amount if amount is None else amount,
            "confirmation": {
                "method": "refund_star_payment",
                "response": response,
            },
        }
        portion.save(update_fields=["status", "evidence", "updated_at"])
        return work


def _telegram_refund_target(work, portion):
    payload = work.payload if isinstance(work.payload, dict) else {}
    if portion.payment_receipt_id is not None:
        from payments.models import PaymentReceipt

        receipt = (
            PaymentReceipt.objects.select_related("customer")
            .filter(pk=portion.payment_receipt_id)
            .first()
        )
        if receipt is not None:
            telegram_id = receipt.customer.telegram_id
            if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
                raise ValueError("invalid telegram recipient")
            charge_id = receipt.telegram_payment_charge_id
            if not isinstance(charge_id, str) or not charge_id:
                raise ValueError("invalid refund payload")
            return telegram_id, charge_id, receipt.amount
    telegram_id = payload.get("telegram_id") or payload.get("user_id")
    if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
        raise ValueError("invalid telegram recipient")
    charge_id = (
        portion.telegram_payment_charge_id
        or payload.get("telegram_payment_charge_id")
        or payload.get("charge_id")
    )
    if not isinstance(charge_id, str) or not charge_id:
        raise ValueError("invalid refund payload")
    amount = portion.amount or payload.get("amount") or 0
    return telegram_id, charge_id, amount


def _complete_wallet_portion(work_id, *, token, portion_key):
    from wallet.services import reverse_allocation_credit

    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return None
        portion = (
            RefundPortion.objects.select_for_update(of=("self",))
            .select_related("wallet_allocation__grant__customer")
            .get(work=work, portion_key=portion_key)
        )
        if portion.status == "completed":
            return work
        allocation = portion.wallet_allocation
        if allocation is None:
            raise ValueError("invalid wallet refund portion")
        reversal = reverse_allocation_credit(
            allocation.grant.customer,
            allocation.pk,
            retry_key=f"refund:{work.id}:{portion.portion_key}",
        )
        portion.status = "completed"
        portion.evidence = {
            "state": "succeeded",
            "source": "wallet_allocation",
            "wallet_allocation_id": allocation.pk,
            "grant_id": allocation.grant_id,
            "amount": allocation.amount,
            "ledger_entry_id": reversal.ledger_entry_id,
        }
        portion.save(update_fields=["status", "evidence", "updated_at"])
        return work


def _refund_total_matches(work, portions):
    declared = declared_refund_total(work)
    if declared is None:
        return True
    return sum(portion.amount for portion in portions) == declared


def _refund_outcome(portions, *, response=None):
    return {
        "state": "succeeded",
        "action": "refund_stars",
        "response": response,
        "portions": [
            {
                "portion_key": portion.portion_key,
                "status": portion.status,
            }
            for portion in portions
        ],
    }


def _release_refund_claim(work_id, *, token):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if (
            work.completed_at is not None
            or work.status != "pending"
            or work.claim_token != token
        ):
            return work
        work.lease_expires_at = None
        work.claim_token = None
        work.save(update_fields=["lease_expires_at", "claim_token"])
        return work


def _process_refund(work, *, token, telegram, now):
    payload = work.payload if isinstance(work.payload, dict) else {}
    telegram_id = payload.get("telegram_id") or payload.get("user_id")
    portions = ensure_refund_portions(work)
    in_flight = [portion for portion in portions if portion.status == "in_flight"]
    if in_flight:
        return _record_uncertain(
            work.id,
            token=token,
            now=now,
            portion_key=in_flight[0].portion_key,
        )
    wallet_pending = [
        portion
        for portion in portions
        if portion.status != "completed"
        and portion.wallet_allocation_id is not None
    ]
    for portion in wallet_pending:
        try:
            completed = _complete_wallet_portion(
                work.id,
                token=token,
                portion_key=portion.portion_key,
            )
        except Exception:
            _record_retry(
                work.id,
                token=token,
                now=now,
                retry_after=0,
                reason="wallet_reversal_failed",
            )
            raise
        if completed is None:
            return OutboxWork.objects.get(pk=work.id)
    portions = list(
        RefundPortion.objects.filter(work_id=work.id).order_by("id")
    )
    pending = [portion for portion in portions if portion.status != "completed"]
    if not pending:
        if not _refund_total_matches(work, portions):
            return _record_retry(
                work.id,
                token=token,
                now=now,
                reason="refund_total_mismatch",
            )
        outcome = _refund_outcome(portions)
        if record_work_outcome(work.id, token=token, outcome=outcome) is None:
            return OutboxWork.objects.get(pk=work.id)
        return complete_work(work.id, token=token, now=now)
    telegram_pending = [
        portion for portion in pending if portion.wallet_allocation_id is None
    ]
    if not telegram_pending:
        return _release_refund_claim(work.id, token=token)
    last_response = None
    for portion in telegram_pending:
        refund_telegram_id, charge_id, amount = _telegram_refund_target(
            work, portion
        )
        if (
            _mark_portion_in_flight(
                work.id, token=token, portion_key=portion.portion_key
            )
            is None
        ):
            return OutboxWork.objects.get(pk=work.id)
        try:
            last_response = telegram.refund_stars(
                refund_telegram_id, charge_id
            )
        except TelegramError as error:
            if error.ambiguous:
                return _record_uncertain(
                    work.id,
                    token=token,
                    now=now,
                    portion_key=portion.portion_key,
                    reason=error.reason,
                )
            return _record_retry(
                work.id,
                token=token,
                now=now,
                retry_after=error.retry_after,
                reason=error.reason,
                portion_key=portion.portion_key,
            )
        except Exception:
            return _record_uncertain(
                work.id,
                token=token,
                now=now,
                portion_key=portion.portion_key,
            )
        if (
            _mark_portion_completed(
                work.id,
                token=token,
                portion_key=portion.portion_key,
                response=last_response,
                charge_id=charge_id,
                amount=amount,
            )
            is None
        ):
            return OutboxWork.objects.get(pk=work.id)
    portions = list(
        RefundPortion.objects.filter(work_id=work.id).order_by("id")
    )
    if any(portion.status != "completed" for portion in portions):
        return _release_refund_claim(work.id, token=token)
    if not _refund_total_matches(work, portions):
        return _record_retry(
            work.id,
            token=token,
            now=now,
            reason="refund_total_mismatch",
        )
    outcome = _refund_outcome(portions, response=last_response)
    if record_work_outcome(work.id, token=token, outcome=outcome) is None:
        return OutboxWork.objects.get(pk=work.id)
    return complete_work(work.id, token=token, now=now)


def _finish_reconciliation(work_id, *, token, now):
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if work.claim_token != token:
            return work
        if work.status == "uncertain" and work.completed_at is None:
            work.verification_attempt_count += 1
            work.next_retry_at = now + timedelta(
                seconds=_verification_backoff_seconds(
                    work.verification_attempt_count
                )
            )
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "verification_attempt_count",
                "next_retry_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        return work


def _star_transaction_getter_is_paginated(getter):
    try:
        parameters = inspect.signature(getter).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(
        parameter.kind == parameter.VAR_KEYWORD
        or parameter.name in {"offset", "limit"}
        for parameter in parameters
    )


def _fetch_star_transactions(getter):
    limit = 100
    if not _star_transaction_getter_is_paginated(getter):
        transactions = getter()
        if not isinstance(transactions, list):
            return None, False
        return transactions, len(transactions) < limit
    transactions = []
    previous = None
    offset = 0
    for _ in range(1000):
        page = getter(offset=offset, limit=limit)
        if not isinstance(page, list):
            return None, False
        if previous is not None and page and page == previous:
            return transactions, False
        previous = page
        transactions.extend(page)
        if len(page) < limit:
            return transactions, True
        offset += len(page)
    return transactions, False


def _reconcile_uncertain_refund(work_id, *, token, telegram, now):
    work = OutboxWork.objects.get(pk=work_id)
    if work.status != "uncertain" or work.completed_at is not None:
        return _finish_reconciliation(work_id, token=token, now=now)
    targets = list(
        RefundPortion.objects.filter(
            work=work, status__in=["uncertain", "in_flight"]
        ).order_by("id")
    )
    getter = getattr(telegram, "get_star_transactions", None)
    if not targets or not callable(getter):
        return _finish_reconciliation(work_id, token=token, now=now)
    try:
        transactions, history_complete = _fetch_star_transactions(getter)
    except Exception:
        return _finish_reconciliation(work_id, token=token, now=now)
    if not isinstance(transactions, list):
        return _finish_reconciliation(work_id, token=token, now=now)
    reopened = False
    for portion in targets:
        _telegram_id, charge_id, amount = _telegram_refund_target(
            work, portion
        )
        outcome, transaction = classify_refund_transactions(
            transactions,
            charge_id=charge_id,
            amount=amount,
            history_complete=history_complete,
        )
        source = (
            "telegram_receipt"
            if portion.payment_receipt_id is not None
            else "telegram_charge"
        )
        if outcome == "applied":
            record_refund_evidence(
                work.id,
                portion_key=portion.portion_key,
                outcome="completed",
                evidence={
                    "state": "succeeded",
                    "source": source,
                    "telegram_payment_charge_id": charge_id,
                    "amount": amount,
                    "confirmation": {
                        "method": "get_star_transactions",
                        "transaction": transaction,
                    },
                },
                now=now,
                claim_token=token,
                hold_claim=True,
            )
        elif outcome == "not_applied":
            record_refund_evidence(
                work.id,
                portion_key=portion.portion_key,
                outcome="unsuccessful",
                evidence={
                    "state": "verified_not_refunded",
                    "source": source,
                    "telegram_payment_charge_id": charge_id,
                    "amount": amount,
                    "verification": {
                        "method": "get_star_transactions",
                        "transaction": transaction,
                    },
                },
                now=now,
                claim_token=token,
                hold_claim=True,
            )
            reopened = True
    work = _finish_reconciliation(work_id, token=token, now=now)
    if reopened and work.status == "pending" and work.completed_at is None:
        return process_outbox_work(
            work_id, telegram=telegram, now=now
        )
    return work


def process_outbox_work(work_id, *, telegram=None, now=None):
    now = now or clock.now()
    token, work = claim_work(work_id, now=now)
    if token is None:
        return work
    if work.status == "uncertain":
        return _reconcile_uncertain_refund(
            work.id,
            token=token,
            telegram=telegram or TelegramAdapter(),
            now=now,
        )
    if work.outcome is not None and isinstance(work.outcome, dict) and (
        work.outcome.get("state") == "succeeded"
    ):
        return complete_work(work_id, token=token, now=now)
    try:
        order = _check_eligibility(work)
    except WorkSkipped as skipped:
        return _record_skipped(
            work_id, token=token, reason=str(skipped), now=now
        )
    except WorkDeferred as deferred:
        return _record_retry(
            work_id, token=token, now=now, reason=str(deferred)
        )
    except WorkWaitingForMembership as waiting:
        return _record_waiting_for_membership(
            work_id, token=token, reason=str(waiting)
        )
    telegram = telegram or TelegramAdapter()
    if work.work_type == "refund":
        return _process_refund(work, token=token, telegram=telegram, now=now)
    if work.work_type == "document_mirror":
        return _process_document_mirror(
            work,
            token=token,
            telegram=telegram,
            now=now,
            order=order,
        )
    if work.work_type == "file_release":
        return _process_file_release(
            work,
            token=token,
            telegram=telegram,
            now=now,
            order=order,
        )
    action, perform = _prepare_action(work, telegram, order=order)
    try:
        response = perform()
    except TelegramError as error:
        if error.ambiguous:
            return _record_uncertain(work_id, token=token, now=now)
        return _record_retry(
            work_id,
            token=token,
            now=now,
            retry_after=error.retry_after,
            reason=error.reason,
        )
    except Exception:
        return _record_uncertain(work_id, token=token, now=now)

    outcome = {
        "state": "succeeded",
        "action": action,
        "response": response,
    }
    if (
        record_work_outcome(work_id, token=token, outcome=outcome, now=now)
        is None
    ):
        return OutboxWork.objects.get(pk=work_id)
    return complete_work(work_id, token=token, now=now)
