from django.contrib import admin
from django.template.response import TemplateResponse
from django.views.decorators.http import require_safe

from openscience.monitoring import run_deployment_checks


@require_safe
def operations_health_view(request):
    report = run_deployment_checks()
    context = {
        **admin.site.each_context(request),
        "title": "Deployment health",
        "output_lines": report.output_lines(),
        "healthy": report.healthy,
    }
    request.current_app = admin.site.name
    return TemplateResponse(
        request, "access/operations_health.html", context
    )
