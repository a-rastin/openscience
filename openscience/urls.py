from django.urls import path

from access.views import UpdateView

urlpatterns = [
    path("private/v1/updates/", UpdateView.as_view()),
]
