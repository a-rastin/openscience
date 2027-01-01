import datetime
import json
import os
from io import StringIO

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.management import call_command  # noqa: E402
from django.core.management.base import CommandError  # noqa: E402
from django.test import Client  # noqa: E402

from access.models import ManagerSecondFactor  # noqa: E402


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


@pytest.mark.django_db
def test_manager_mfa_command_provisions_named_manager_and_unconfigured_manager_cannot_sign_in(
    tmp_path, monkeypatch
):
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    User = get_user_model()
    manager = User.objects.create_user(
        username="provisioned-manager-110107",
        password="provisioned password",
        is_staff=True,
        is_superuser=True,
    )
    nonstaff = User.objects.create_user(
        username="not-manager-110107",
        password="password",
        is_staff=False,
    )
    out = StringIO()
    call_command(
        "manager_mfa",
        username=manager.username,
        secret="JBSWY3DPEHPK3PXP",
        stdout=out,
    )
    factor = ManagerSecondFactor.objects.get(user=manager)
    assert factor.secret == "JBSWY3DPEHPK3PXP"
    assert "JBSWY3DPEHPK3PXP" in out.getvalue()

    with pytest.raises(CommandError):
        call_command(
            "manager_mfa",
            username=nonstaff.username,
            secret="GEZDGNBVGY3TQOJQ",
            stdout=StringIO(),
        )
    assert not ManagerSecondFactor.objects.filter(user=nonstaff).exists()

    unconfigured = User.objects.create_user(
        username="unconfigured-manager-110107",
        password="unconfigured password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    denied = client.post(
        "/admin/login/",
        {"username": unconfigured.username, "password": "unconfigured password"},
        secure=True,
    )
    assert denied.status_code == 403
    assert client.session.get("_auth_user_id") is None
    assert client.get("/admin/", secure=True).status_code == 302
