from django.db.models import Q

from outbox import clock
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
