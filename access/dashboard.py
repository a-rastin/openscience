import logging
import uuid

from django.conf import settings
from django.contrib import admin
from django.contrib.auth import get_user_model, login
from django.contrib.admin.forms import AdminAuthenticationForm
from django.db import DatabaseError, transaction
from django.shortcuts import redirect, render
from django.template.response import TemplateResponse
from django.urls import reverse
from django.utils import timezone
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods

from access.mfa import (
    ManagerMfaInvalid,
    ManagerMfaLocked,
    ManagerMfaNotConfigured,
    verify_manager_mfa,
)
from access.models import ManagerSecondFactor
from audit.models import ManagerAction

PENDING_KEYS = (
    "manager_mfa_user_id",
    "manager_mfa_backend",
    "manager_mfa_next",
    "manager_mfa_started_at",
)

logger = logging.getLogger(__name__)


def _clear_pending(request):
    for key in PENDING_KEYS:
        request.session.pop(key, None)


def _safe_next(request, default):
    candidate = request.GET.get("next") or request.POST.get("next") or ""
    if candidate and url_has_allowed_host_and_scheme(
        candidate,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return candidate
    return default


@never_cache
@require_http_methods(["GET", "POST"])
def manager_login_view(request):
    site = admin.site
    default_next = reverse("admin:index", current_app=site.name)
    next_url = _safe_next(request, default_next)
    if request.user.is_authenticated:
        return redirect(next_url)
    form_class = site.login_form or AdminAuthenticationForm
    form = form_class(request=request, data=request.POST if request.method == "POST" else None)
    status = 200
    if request.method == "POST" and form.is_valid():
        user = form.get_user()
        if not user.is_active or not user.is_staff:
            status = 403
        elif not ManagerSecondFactor.objects.filter(user=user).exists():
            form.add_error(
                None,
                "A second factor must be configured for this Manager before sign-in.",
            )
            status = 403
        else:
            backend = getattr(
                user,
                "backend",
                "django.contrib.auth.backends.ModelBackend",
            )
            request.session.cycle_key()
            request.session["manager_mfa_user_id"] = user.pk
            request.session["manager_mfa_backend"] = backend
            request.session["manager_mfa_next"] = next_url
            request.session["manager_mfa_started_at"] = timezone.now().timestamp()
            return redirect("manager_mfa")
    context = {
        **site.each_context(request),
        "title": "Log in",
        "subtitle": None,
        "app_path": request.get_full_path(),
        "username": request.user.get_username(),
        "form": form,
        "next": next_url,
    }
    request.current_app = site.name
    template = site.login_template or "admin/login.html"
    return TemplateResponse(request, template, context, status=status)


@never_cache
@require_http_methods(["GET", "POST"])
def manager_mfa_view(request):
    pending_id = request.session.get("manager_mfa_user_id")
    if not pending_id:
        return redirect("admin:login")
    started = request.session.get("manager_mfa_started_at")
    pending_seconds = int(getattr(settings, "MANAGER_MFA_PENDING_SECONDS", 300))
    if started and timezone.now().timestamp() - float(started) > pending_seconds:
        _clear_pending(request)
        return redirect("admin:login")
    User = get_user_model()
    user = User.objects.filter(
        pk=pending_id, is_active=True, is_staff=True
    ).first()
    if user is None:
        _clear_pending(request)
        return redirect("admin:login")
    error = ""
    status = 200
    if request.method == "POST":
        code = request.POST.get("code", "")
        if not code.strip():
            error = "Enter the six-digit second factor code."
            status = 400
        else:
            try:
                verify_manager_mfa(user, code)
            except ManagerMfaLocked as exc:
                error = (
                    "Too many invalid second factor attempts. "
                    f"Try again after {exc.retry_after} seconds."
                )
                status = 429
            except ManagerMfaInvalid:
                error = "Invalid second factor code."
                status = 403
            except ManagerMfaNotConfigured:
                error = "Second factor is not configured for this Manager."
                status = 403
            else:
                backend = request.session.get(
                    "manager_mfa_backend",
                    "django.contrib.auth.backends.ModelBackend",
                )
                next_url = _safe_next(
                    request, reverse("admin:index", current_app=admin.site.name)
                )
                correlation_key = uuid.uuid4().hex
                try:
                    with transaction.atomic():
                        ManagerAction.objects.create(
                            manager=user,
                            target_type="manager",
                            target_id=str(user.pk),
                            operation="manager_sign_in",
                            correlation_key=correlation_key,
                            before={},
                            after={"username": user.username},
                        )
                except DatabaseError:
                    logger.error(
                        "manager_action_failed operation=manager_sign_in reason=database_error"
                    )
                    error = (
                        "Sign-in could not be recorded in audit history. "
                        "Try again."
                    )
                    status = 503
                else:
                    login(request, user, backend=backend)
                    _clear_pending(request)
                    return redirect(next_url)
    context = {
        **admin.site.each_context(request),
        "title": "Second factor",
        "subtitle": None,
        "error": error,
        "username": user.get_username(),
    }
    request.current_app = admin.site.name
    return render(
        request,
        "access/mfa_verify.html",
        context,
        status=status,
    )
