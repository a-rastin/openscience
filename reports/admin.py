from django.contrib import admin
from django.urls import path

from reports.views import work_lists_view

_original_get_urls = admin.site.get_urls


def _get_urls():
    custom = [
        path(
            "reports/work/",
            admin.site.admin_view(work_lists_view),
            name="reports_work_list",
        ),
    ]
    return custom + _original_get_urls()


admin.site.get_urls = _get_urls
