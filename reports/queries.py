from django.db.models import Q

from outbox import clock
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
