from django.contrib import admin
from django.contrib.staticfiles.views import serve as serve_static
from django.urls import path, re_path

from access.dashboard import manager_login_view, manager_mfa_view
from access.operations import operations_health_view
from access.views import PollerHeartbeatView, UpdateView
from payments.report_views import (
    external_stars_report,
    settled_value_report,
    wallet_credit_report,
)

urlpatterns = [
    path("admin/mfa/", manager_mfa_view, name="manager_mfa"),
    path("admin/login/", manager_login_view),
    path(
        "admin/operations/health/",
        admin.site.admin_view(operations_health_view),
        name="operations_health",
    ),
    path(
        "admin/reports/external-stars/",
        admin.site.admin_view(external_stars_report),
        name="external_stars_report",
    ),
    path(
        "admin/reports/settled-value/",
        admin.site.admin_view(settled_value_report),
        name="settled_value_report",
    ),
    path(
        "admin/reports/wallet-credit/",
        admin.site.admin_view(wallet_credit_report),
        name="wallet_credit_report",
    ),
    path("admin/", admin.site.urls),
    path("private/v1/poller-heartbeat/", PollerHeartbeatView.as_view()),
    path("private/v1/updates/", UpdateView.as_view()),
    re_path(r"^static/(?P<path>.*)$", serve_static, {"insecure": True}),
]
