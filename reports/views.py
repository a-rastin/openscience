from django.core.exceptions import PermissionDenied
from django.http import HttpResponse
from django.shortcuts import render
from django.urls import reverse
from django.contrib import admin

from orders.services import format_tehran_datetime
from outbox import clock
from reports.queries import (
    InvalidWorkListFilter,
    overdue_revisions,
)


def _manager_allowed(request):
    user = request.user
    return bool(
        user.is_authenticated
        and user.is_active
        and user.is_staff
        and (
            user.is_superuser
            or user.has_perm("orders.view_order")
            or user.has_perm("payments.view_paymentobligation")
            or user.has_perm("revisions.view_revision")
        )
    )


def work_lists_view(request):
    if not _manager_allowed(request):
        raise PermissionDenied
    state = request.GET.get("state", "").strip() or None
    deadline = request.GET.get("deadline", "").strip() or None
    now = clock.now()
    try:
        revisions = overdue_revisions(
            now=now, state=state, deadline=deadline
        )
    except InvalidWorkListFilter as exc:
        return HttpResponse(str(exc), status=400)

    revision_rows = [
        {
            "revision": revision,
            "order": revision.order,
            "customer": revision.order.customer,
            "deadline": format_tehran_datetime(revision.due_at),
            "revision_url": reverse(
                "admin:revisions_revision_change", args=[revision.pk]
            )
            + f"#revision-version-{revision.version}",
            "order_url": reverse(
                "admin:orders_order_change", args=[revision.order_id]
            ),
            "customer_url": reverse(
                "admin:access_customer_change",
                args=[revision.order.customer_id],
            ),
        }
        for revision in revisions
    ]
    return render(
        request,
        "admin/reports/work_lists.html",
        {
            **admin.site.each_context(request),
            "title": "Outstanding and overdue work",
            "filters": {"state": state or "", "deadline": deadline or ""},
            "revision_rows": revision_rows,
        },
    )
