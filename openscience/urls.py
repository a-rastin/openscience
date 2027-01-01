from django.contrib import admin
from django.urls import path

from access.dashboard import manager_login_view, manager_mfa_view
from access.views import UpdateView

urlpatterns = [
    path("admin/mfa/", manager_mfa_view, name="manager_mfa"),
    path("admin/login/", manager_login_view),
    path("admin/", admin.site.urls),
    path("private/v1/updates/", UpdateView.as_view()),
]
