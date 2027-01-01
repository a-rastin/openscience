import datetime
import json
import logging
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import ManagerSecondFactor  # noqa: E402
from audit.models import ManagerAction  # noqa: E402


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


@pytest.mark.django_db
def test_successful_sign_in_is_audited_without_credentials_second_factors_or_session_tokens(
    tmp_path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    password = "unique-password-110105"
    secret = "JBSWY3DPEHPK3PXP"
    code = "674694"
    User = get_user_model()
    manager = User.objects.create_user(
        username="audit-manager-110105",
        password=password,
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(user=manager, secret=secret)
    client = Client()
    login = client.post(
        reverse("admin:login"),
        {"username": manager.username, "password": password},
        secure=True,
    )
    assert login.status_code == 302
    verified = client.post("/admin/mfa/", {"code": code}, secure=True)
    assert verified.status_code == 302
    session_key = client.cookies["sessionid"].value
    assert session_key

    action = ManagerAction.objects.get(operation="manager_sign_in")
    assert action.manager_id == manager.pk
    assert action.target_type == "manager"
    assert action.target_id == str(manager.pk)
    assert action.created_at is not None
    assert action.correlation_key
    serialized = json.dumps(
        {
            "before": action.before,
            "after": action.after,
            "reason": action.reason,
            "correlation_key": action.correlation_key,
            "target_type": action.target_type,
            "target_id": action.target_id,
        },
        ensure_ascii=False,
    )
    for forbidden in (password, secret, code, session_key):
        assert forbidden not in serialized
        assert forbidden not in caplog.text

    history = client.get(
        reverse("admin:audit_manageraction_changelist"), secure=True
    )
    assert history.status_code == 200
    html = history.content.decode()
    assert manager.username in html
    assert "manager_sign_in" in html
    assert action.correlation_key in html
    for forbidden in (password, secret, code, session_key):
        assert forbidden not in html
