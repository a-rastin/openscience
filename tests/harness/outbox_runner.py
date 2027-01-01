import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.settings")

import django  # noqa: E402

django.setup()

from django.db import transaction  # noqa: E402

from orders.models import Order  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.services import commit_obligation  # noqa: E402


class HttpQueue:
    def __init__(self, url):
        self.url = url

    def enqueue(self, work_id):
        request = urllib.request.Request(
            self.url,
            data=json.dumps({"work_id": work_id}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                if response.status >= 400:
                    raise RuntimeError(f"queue rejected {work_id}")
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"queue unavailable: {error.code}") from error
        except urllib.error.URLError as error:
            raise RuntimeError(f"queue unavailable: {error.reason}") from error


def _example(args):
    payload = json.loads(args.payload)
    payload.setdefault("order_reference", args.order_reference)
    try:
        with transaction.atomic():
            order = Order.objects.select_for_update().get(
                reference=args.order_reference
            )
            order.title = args.new_title
            order.version = args.target_version
            order.save(update_fields=["title", "version"])
            work = commit_obligation(
                work_type=args.work_type,
                effect_key=args.effect_key,
                target_version=args.target_version,
                payload=payload,
            )
            duplicate_id = None
            if args.repeat_obligation:
                duplicate = commit_obligation(
                    work_type=args.work_type,
                    effect_key=args.effect_key,
                    target_version=args.target_version,
                    payload=payload,
                )
                duplicate_id = duplicate.id
            if args.rollback:
                raise RuntimeError("roll back example change")
        print(
            json.dumps(
                {
                    "work_id": work.id,
                    "duplicate_id": duplicate_id,
                    "order_version": order.version,
                    "outbox_count": OutboxWork.objects.filter(
                        effect_key=args.effect_key
                    ).count(),
                }
            )
        )
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


def _dispatch(args):
    from outbox.dispatch import dispatch_due

    try:
        dispatched = dispatch_due(
            HttpQueue(args.queue_url),
            limit=args.limit,
            lease_seconds=args.lease_seconds,
        )
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 1
    print(json.dumps({"dispatched": dispatched}))
    return 0


def _worker(args):
    import outbox.worker as worker_module

    if args.interrupt_after_outcome:
        def interrupt(*_args, **_kwargs):
            raise SystemExit("interrupted after outcome")

        worker_module.complete_work = interrupt
    work = worker_module.process_outbox_work(args.work_id)
    print(
        json.dumps(
            {
                "work_id": work.id,
                "completed": work.completed_at is not None,
                "status": work.status,
            }
        )
    )
    return 0


def _refund_evidence(args):
    from outbox.refunds import record_refund_evidence

    evidence = json.loads(args.evidence) if args.evidence else None
    work = record_refund_evidence(
        args.work_id,
        portion_key=args.portion_key,
        outcome=args.outcome,
        evidence=evidence,
    )
    print(
        json.dumps(
            {
                "work_id": work.id,
                "status": work.status,
                "completed": work.completed_at is not None,
            }
        )
    )
    return 0


def _wallet_reserve(args):
    from access.models import Customer
    from wallet.services import (
        InvalidReservation,
        ReservationConflict,
        reserve_installment_credit,
    )

    payload = json.loads(args.payload)
    try:
        customer = Customer.objects.get(telegram_id=int(payload["telegram_id"]))
        result = reserve_installment_credit(
            customer,
            payload["attempt_reference"],
            kind=payload["kind"],
            offering=payload["offering"],
            amount_due=payload["amount_due"],
        )
        print(
            json.dumps(
                {
                    "attempt_reference": result.attempt_reference,
                    "allocations": [
                        {
                            "grant_id": allocation.grant_id,
                            "amount": allocation.amount,
                        }
                        for allocation in result.allocations
                    ],
                    "credit_applied": result.credit_applied,
                    "stars_due": result.stars_due,
                }
            )
        )
        return 0
    except (InvalidReservation, ReservationConflict) as error:
        print(json.dumps({"error": type(error).__name__, "message": str(error)}))
        return 2


def _wallet_release(args):
    from access.models import Customer
    from wallet.services import (
        InvalidReservation,
        ReservationConflict,
        release_installment_credit,
    )

    payload = json.loads(args.payload)
    try:
        customer = Customer.objects.get(telegram_id=int(payload["telegram_id"]))
        result = release_installment_credit(
            customer,
            payload["attempt_reference"],
        )
        print(
            json.dumps(
                {
                    "attempt_reference": result.attempt_reference,
                    "released": result.released,
                    "available": result.balance.available,
                    "allocated": result.balance.allocated,
                }
            )
        )
        return 0
    except (InvalidReservation, ReservationConflict) as error:
        print(json.dumps({"error": type(error).__name__, "message": str(error)}))
        return 2


def _wallet_spend(args):
    from access.models import Customer
    from wallet.services import (
        AllocationConflict,
        InvalidReservation,
        ReservationConflict,
        spend_installment_credit,
    )

    payload = json.loads(args.payload)
    try:
        customer = Customer.objects.get(telegram_id=int(payload["telegram_id"]))
        result = spend_installment_credit(
            customer,
            payload["attempt_reference"],
            retry_key=payload["retry_key"],
        )
        print(
            json.dumps(
                {
                    "attempt_reference": result.attempt_reference,
                    "spent": result.spent,
                    "available": result.balance.available,
                    "allocated": result.balance.allocated,
                }
            )
        )
        return 0
    except (InvalidReservation, ReservationConflict, AllocationConflict) as error:
        print(json.dumps({"error": type(error).__name__, "message": str(error)}))
        return 2


def _payment_cancel(args):
    from access.models import Customer
    from payments.services import AttemptAlreadyApproved, AttemptNotFound, cancel_attempt

    try:
        customer = Customer.objects.get(
            telegram_id=int(args.telegram_id)
        )
        attempt = cancel_attempt(customer, args.attempt_reference)
        print(
            json.dumps(
                {
                    "reference": attempt.reference,
                    "status": attempt.status,
                }
            )
        )
        return 0
    except (AttemptNotFound, AttemptAlreadyApproved) as error:
        print(json.dumps({"error": type(error).__name__}))
        return 2


def _payment_expire(args):
    from access.models import Customer
    from payments.services import AttemptNotFound, expire_attempt

    try:
        customer = Customer.objects.get(
            telegram_id=int(args.telegram_id)
        )
        attempt = expire_attempt(customer, args.attempt_reference)
        print(
            json.dumps(
                {
                    "reference": attempt.reference,
                    "status": attempt.status,
                }
            )
        )
        return 0
    except AttemptNotFound as error:
        print(json.dumps({"error": type(error).__name__}))
        return 2


def _payment_uncertain(args):
    from access.models import Customer
    from payments.services import (
        AttemptNotApproved,
        AttemptNotFound,
        mark_attempt_uncertainty,
    )

    evidence = json.loads(args.evidence) if args.evidence else None
    try:
        customer = Customer.objects.get(telegram_id=int(args.telegram_id))
        attempt = mark_attempt_uncertainty(
            customer,
            args.attempt_reference,
            reason=args.reason,
            evidence=evidence,
        )
        print(
            json.dumps(
                {
                    "reference": attempt.reference,
                    "status": attempt.status,
                }
            )
        )
        return 0
    except (AttemptNotFound, AttemptNotApproved) as error:
        print(json.dumps({"error": type(error).__name__}))
        return 2


def _register_document(args):
    from orders.documents import register_telegram_document
    from orders.models import DocumentMirror, FileReference, Order
    from outbox.models import OutboxWork

    document = {"file_id": args.file_id}
    if args.file_size is not None:
        document["file_size"] = args.file_size
    try:
        with transaction.atomic():
            order = Order.objects.get(reference=args.order_reference)
            reference = register_telegram_document(
                order,
                args.purpose,
                document,
                retry_key=args.retry_key,
                version=args.version,
            )
            if args.rollback:
                raise RuntimeError("roll back registration")
        file_reference = FileReference.objects.get(reference=reference)
        work = OutboxWork.objects.filter(
            payload__document_reference=reference
        ).first()
        mirror = DocumentMirror.objects.filter(
            file_reference=file_reference
        ).first()
        print(
            json.dumps(
                {
                    "reference": reference,
                    "file_reference_id": file_reference.id,
                    "work_id": work.id if work else None,
                    "mirror_id": mirror.id if mirror else None,
                }
            )
        )
    except (RuntimeError, Order.DoesNotExist) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


def _export_deletions(_args):
    from orders.recovery import export_deletion_records

    print(json.dumps({"records": export_deletion_records()}))
    return 0


def _reapply_deletions(args):
    from orders.recovery import (
        deletion_recovery_issues,
        reapply_deletion_records,
    )

    with open(args.records_file, encoding="utf-8") as handle:
        records = json.load(handle)
    reapplied = reapply_deletion_records(records)
    print(
        json.dumps(
            {
                "applied": len(reapplied),
                "issues": deletion_recovery_issues(),
            }
        )
    )
    return 0


def _recovery_issues(args):
    from orders.recovery import deletion_recovery_issues

    records = None
    if args.records_file:
        with open(args.records_file, encoding="utf-8") as handle:
            records = json.load(handle)
    print(json.dumps({"issues": deletion_recovery_issues(records)}))
    return 0


def _manager_account(args):
    from django.contrib.auth import get_user_model
    from access.mfa import generate_secret, provision_factor

    User = get_user_model()
    user, _ = User.objects.get_or_create(username=args.username)
    user.is_staff = True
    user.is_superuser = True
    user.is_active = True
    user.set_password(args.password)
    user.save()
    factor = provision_factor(
        user, secret=args.secret or generate_secret()
    )
    print(
        json.dumps(
            {
                "user_id": user.pk,
                "username": user.username,
                "secret": factor.secret,
            }
        )
    )
    return 0


def _manager_session(args):
    from django.contrib.auth import get_user_model
    from django.contrib.sessions.backends.db import SessionStore

    User = get_user_model()
    user, _ = User.objects.get_or_create(
        username=args.username,
        defaults={
            "is_staff": True,
            "is_superuser": True,
            "is_active": True,
        },
    )
    user.is_staff = True
    user.is_superuser = True
    user.is_active = True
    user.set_unusable_password()
    user.save()
    session = SessionStore()
    session["_auth_user_id"] = str(user.pk)
    session["_auth_user_backend"] = (
        "django.contrib.auth.backends.ModelBackend"
    )
    session["_auth_user_hash"] = user.get_session_auth_hash()
    session.create()
    print(json.dumps({"sessionid": session.session_key}))
    return 0


def main():
    import argparse

    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    example = subparsers.add_parser("example")
    example.add_argument("--work-type", required=True)
    example.add_argument("--effect-key", required=True)
    example.add_argument("--target-version", type=int, required=True)
    example.add_argument("--order-reference", required=True)
    example.add_argument("--new-title", required=True)
    example.add_argument("--payload", default="{}")
    example.add_argument("--rollback", action="store_true")
    example.add_argument("--repeat-obligation", action="store_true")
    example.set_defaults(handler=_example)

    dispatch = subparsers.add_parser("dispatch")
    dispatch.add_argument("--queue-url", required=True)
    dispatch.add_argument("--limit", type=int, default=100)
    dispatch.add_argument("--lease-seconds", type=int, default=None)
    dispatch.set_defaults(handler=_dispatch)

    worker = subparsers.add_parser("worker")
    worker.add_argument("--work-id", type=int, required=True)
    worker.add_argument("--interrupt-after-outcome", action="store_true")
    worker.set_defaults(handler=_worker)

    refund_evidence = subparsers.add_parser("refund-evidence")
    refund_evidence.add_argument("--work-id", type=int, required=True)
    refund_evidence.add_argument("--portion-key", required=True)
    refund_evidence.add_argument(
        "--outcome", choices=["completed", "unsuccessful"], required=True
    )
    refund_evidence.add_argument("--evidence", default=None)
    refund_evidence.set_defaults(handler=_refund_evidence)

    wallet_reserve = subparsers.add_parser("wallet-reserve")
    wallet_reserve.add_argument("--payload", required=True)
    wallet_reserve.set_defaults(handler=_wallet_reserve)

    wallet_release = subparsers.add_parser("wallet-release")
    wallet_release.add_argument("--payload", required=True)
    wallet_release.set_defaults(handler=_wallet_release)

    wallet_spend = subparsers.add_parser("wallet-spend")
    wallet_spend.add_argument("--payload", required=True)
    wallet_spend.set_defaults(handler=_wallet_spend)

    payment_cancel = subparsers.add_parser("payment-cancel")
    payment_cancel.add_argument("--telegram-id", required=True)
    payment_cancel.add_argument("--attempt-reference", required=True)
    payment_cancel.set_defaults(handler=_payment_cancel)

    payment_expire = subparsers.add_parser("payment-expire")
    payment_expire.add_argument("--telegram-id", required=True)
    payment_expire.add_argument("--attempt-reference", required=True)
    payment_expire.set_defaults(handler=_payment_expire)

    payment_uncertain = subparsers.add_parser("payment-uncertain")
    payment_uncertain.add_argument("--telegram-id", required=True)
    payment_uncertain.add_argument("--attempt-reference", required=True)
    payment_uncertain.add_argument(
        "--reason", default="telegram_outcome_uncertain"
    )
    payment_uncertain.add_argument("--evidence", default=None)
    payment_uncertain.set_defaults(handler=_payment_uncertain)

    register_document = subparsers.add_parser("register-document")
    register_document.add_argument("--order-reference", required=True)
    register_document.add_argument("--file-id", required=True)
    register_document.add_argument("--file-size", type=int, default=None)
    register_document.add_argument("--purpose", required=True)
    register_document.add_argument("--retry-key", required=True)
    register_document.add_argument("--version", type=int, default=1)
    register_document.add_argument("--rollback", action="store_true")
    register_document.set_defaults(handler=_register_document)

    manager_account = subparsers.add_parser("manager-account")
    manager_account.add_argument("--username", required=True)
    manager_account.add_argument("--password", required=True)
    manager_account.add_argument("--secret", default=None)
    manager_account.set_defaults(handler=_manager_account)

    manager_session = subparsers.add_parser("manager-session")
    manager_session.add_argument("--username", required=True)
    manager_session.set_defaults(handler=_manager_session)

    export_deletions = subparsers.add_parser("export-deletions")
    export_deletions.set_defaults(handler=_export_deletions)

    reapply_deletions = subparsers.add_parser("reapply-deletions")
    reapply_deletions.add_argument("--records-file", required=True)
    reapply_deletions.set_defaults(handler=_reapply_deletions)

    recovery_issues = subparsers.add_parser("recovery-issues")
    recovery_issues.add_argument("--records-file", default=None)
    recovery_issues.set_defaults(handler=_recovery_issues)

    args = parser.parse_args()
    return args.handler(args)


if __name__ == "__main__":
    sys.exit(main())
