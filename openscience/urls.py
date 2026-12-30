from django.contrib import admin
from django.urls import path

from access.views import UpdateView

urlpatterns = [
    path("admin/", admin.site.urls),
    path("private/v1/updates/", UpdateView.as_view()),
]
