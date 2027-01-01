from django.core.exceptions import PermissionDenied
from django.http import HttpResponse
from django.shortcuts import render
from django.urls import reverse
from django.contrib import admin

from orders.services import format_tehran_datetime
from outbox import clock
from reports.queries import (
    InvalidWorkListFilter,
    outstanding_amounts,
    overdue_orders,
    overdue_revisions,
    pending_refunds,
    unfulfilled_orders,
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
        unfulfilled = unfulfilled_orders(
            now=now, state=state, deadline=deadline
        )
        overdue = overdue_orders(now=now, state=state, deadline=deadline)
        revisions = overdue_revisions(
            now=now, state=state, deadline=deadline
        )
    except InvalidWorkListFilter as exc:
        return HttpResponse(str(exc), status=400)

    amount_rows = []
    for row in outstanding_amounts():
        if row["obligation"] is not None:
            origin_url = reverse(
                "admin:payments_paymentobligation_change",
                args=[row["obligation"].pk],
            )
            origin_label = f"Payment obligation #{row['obligation'].pk}"
        else:
            origin_url = (
                reverse(
                    "admin:revisions_revision_change",
                    args=[row["revision"].pk],
                )
                + f"#revision-version-{row['revision'].version}"
            )
            origin_label = f"Revision {row['revision'].reference}"
        amount_rows.append(
            {
                **row,
                "customer_url": reverse(
                    "admin:access_customer_change",
                    args=[row["customer"].pk],
                ),
                "order_url": reverse(
                    "admin:orders_order_change", args=[row["order"].pk]
                ),
                "origin_url": origin_url,
                "origin_label": origin_label,
            }
        )
    refund_rows = []
    for row in pending_refunds():
        refund_rows.append(
            {
                **row,
                "work_url": reverse(
                    "admin:outbox_outboxwork_change", args=[row["work"].pk]
                ),
                "order_url": (
                    reverse(
                        "admin:orders_order_change", args=[row["order"].pk]
                    )
                    if row["order"] is not None
                    else None
                ),
                "deposit_url": (
                    reverse(
                        "admin:payments_paymentobligation_change",
                        args=[row["deposit_obligation"].pk],
                    )
                    if row["deposit_obligation"] is not None
                    else None
                ),
            }
        )
    def order_rows(orders):
        return [
            {
                "order": order,
                "customer": order.customer,
                "deadline": (
                    format_tehran_datetime(order.due_at)
                    if order.due_at is not None
                    else "—"
                ),
                "order_url": reverse(
                    "admin:orders_order_change", args=[order.pk]
                ),
                "customer_url": reverse(
                    "admin:access_customer_change", args=[order.customer_id]
                ),
            }
            for order in orders
        ]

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
            "amount_rows": amount_rows,
            "refund_rows": refund_rows,
            "unfulfilled_rows": order_rows(unfulfilled),
            "overdue_order_rows": order_rows(overdue),
            "revision_rows": revision_rows,
        },
    )
