from django.db.models import Q

from orders.models import Order
from outbox import clock
from outbox.models import OutboxWork, RefundPortion
from payments.models import PaymentAttempt, PaymentObligation
from revisions.models import Revision


class InvalidWorkListFilter(ValueError):
    pass


def _deadline_filter(queryset, field, now, deadline):
    if not deadline:
        return queryset
    if deadline == "overdue":
        return queryset.filter(**{f"{field}__lt": now})
    if deadline == "upcoming":
        return queryset.filter(**{f"{field}__gte": now})
    if deadline == "none":
        return queryset.filter(**{f"{field}__isnull": True})
    raise InvalidWorkListFilter("unsupported deadline filter")


PURPOSE_LABELS = {
    "deposit": "Deposit",
    "final_payment": "Final Payment",
    "revision_fee": "Revision fee",
}


def outstanding_amounts():
    obligations = list(
        PaymentObligation.objects.filter(status="unpaid")
        .exclude(quote__order__state="declined")
        .select_related("quote__order__customer")
        .order_by("id")
    )
    obligation_ids = [item.pk for item in obligations]
    attempts = (
        PaymentAttempt.objects.filter(
            status__in=["active", "pending"],
            purpose__in=["deposit", "final_payment"],
            obligation_id__in=obligation_ids,
        )
        .order_by("id")
    )
    attempt_by_obligation = {}
    for attempt in attempts:
        key = (attempt.obligation_id, attempt.purpose)
        attempt_by_obligation[key] = attempt
    rows = []
    for obligation in obligations:
        order = obligation.quote.order
        attempt = attempt_by_obligation.get((obligation.pk, obligation.kind))
        credit = (
            min(attempt.credit_applied, obligation.amount)
            if attempt is not None
            else 0
        )
        rows.append(
            {
                "customer": order.customer,
                "order": order,
                "purpose": obligation.kind,
                "purpose_label": PURPOSE_LABELS[obligation.kind],
                "amount": obligation.amount,
                "credit_applied": credit,
                "remaining_stars": max(obligation.amount - credit, 0),
                "obligation": obligation,
                "revision": None,
            }
        )
    revisions = list(
        Revision.objects.filter(
            status="awaiting_fee",
            fee__gt=0,
            fee_settled_at__isnull=True,
        )
        .exclude(order__state="declined")
        .select_related("order__customer")
        .order_by("id")
    )
    revision_ids = [item.pk for item in revisions]
    revision_attempts = PaymentAttempt.objects.filter(
        status__in=["active", "pending"],
        purpose="revision_fee",
        revision_id__in=revision_ids,
    ).order_by("id")
    attempt_by_revision = {
        attempt.revision_id: attempt for attempt in revision_attempts
    }
    for revision in revisions:
        order = revision.order
        attempt = attempt_by_revision.get(revision.pk)
        credit = (
            min(attempt.credit_applied, revision.fee)
            if attempt is not None
            else 0
        )
        rows.append(
            {
                "customer": order.customer,
                "order": order,
                "purpose": "revision_fee",
                "purpose_label": PURPOSE_LABELS["revision_fee"],
                "amount": revision.fee,
                "credit_applied": credit,
                "remaining_stars": max(revision.fee - credit, 0),
                "obligation": None,
                "revision": revision,
            }
        )
    rows.sort(
        key=lambda row: (
            row["customer"].telegram_id,
            row["order"].reference,
            row["purpose"],
        )
    )
    return rows


def pending_refunds():
    portions = list(
        RefundPortion.objects.filter(
            work__work_type="refund",
            work__completed_at__isnull=True,
        )
        .exclude(work__status="completed")
        .exclude(status="completed")
        .select_related("work")
        .order_by("work_id", "id")
    )
    grouped = {}
    for portion in portions:
        grouped.setdefault(portion.work_id, []).append(portion)
    if not grouped:
        return []
    works = {
        work.pk: work
        for work in OutboxWork.objects.filter(pk__in=grouped).order_by("id")
    }
    references = set()
    deposit_ids = set()
    for work in works.values():
        payload = work.payload if isinstance(work.payload, dict) else {}
        reference = payload.get("order_reference") or payload.get("reference")
        if isinstance(reference, str) and reference:
            references.add(reference)
        obligation_id = payload.get("deposit_obligation_id")
        if (
            isinstance(obligation_id, int)
            and not isinstance(obligation_id, bool)
            and obligation_id > 0
        ):
            deposit_ids.add(obligation_id)
    orders = {
        order.reference: order
        for order in Order.objects.filter(reference__in=references).select_related(
            "customer"
        )
    }
    deposits = {
        obligation.pk: obligation
        for obligation in PaymentObligation.objects.filter(
            pk__in=deposit_ids
        )
    }
    missing_orders = [
        order.pk
        for order in orders.values()
        if not any(
            obligation.quote.order_id == order.pk
            for obligation in deposits.values()
        )
    ]
    if missing_orders:
        for obligation in PaymentObligation.objects.filter(
            quote__order_id__in=missing_orders, kind="deposit"
        ):
            deposits.setdefault(obligation.pk, obligation)
    deposit_by_order = {
        obligation.quote.order_id: obligation
        for obligation in deposits.values()
    }
    rows = []
    for work_id in sorted(grouped):
        work = works[work_id]
        payload = work.payload if isinstance(work.payload, dict) else {}
        reference = payload.get("order_reference") or payload.get("reference")
        order = orders.get(reference) if isinstance(reference, str) else None
        deposit = None
        obligation_id = payload.get("deposit_obligation_id")
        if (
            isinstance(obligation_id, int)
            and not isinstance(obligation_id, bool)
        ):
            deposit = deposits.get(obligation_id)
        if order is not None:
            deposit = deposit or deposit_by_order.get(order.pk)
        rows.append(
            {
                "work": work,
                "order": order,
                "deposit_obligation": deposit,
                "portions": grouped[work_id],
            }
        )
    return rows


INACTIVE_ORDER_STATES = ("declined", "delivered")


def _active_orders():
    return Order.objects.exclude(state__in=INACTIVE_ORDER_STATES).select_related(
        "customer"
    )


def unfulfilled_orders(*, now=None, state=None, deadline=None):
    now = now or clock.now()
    queryset = _active_orders().filter(
        Q(due_at__isnull=True) | Q(due_at__gte=now)
    )
    if state:
        queryset = queryset.filter(state=state)
    queryset = _deadline_filter(queryset, "due_at", now, deadline)
    return list(queryset.order_by("due_at", "id"))


def overdue_orders(*, now=None, state=None, deadline=None):
    now = now or clock.now()
    queryset = _active_orders().filter(
        due_at__isnull=False, due_at__lt=now
    )
    if state:
        queryset = queryset.filter(state=state)
    queryset = _deadline_filter(queryset, "due_at", now, deadline)
    return list(queryset.order_by("due_at", "id"))


def overdue_revisions(*, now=None, state=None, deadline=None):
    now = now or clock.now()
    queryset = (
        Revision.objects.select_related("order", "order__customer")
        .filter(status="confirmed", due_at__isnull=False, due_at__lt=now)
        .exclude(order__state="declined")
    )
    if state:
        queryset = queryset.filter(status=state)
    queryset = _deadline_filter(queryset, "due_at", now, deadline)
    return list(queryset.order_by("due_at", "id"))
