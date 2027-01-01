import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import DatabaseError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Configuration  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import DiscountCode  # noqa: E402


@pytest.mark.django_db
def test_invalid_and_stale_configuration_edits_are_rejected_and_failed_audit_rolls_back_settings_and_discount_retries(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-110504",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)
    config = Configuration.objects.get(pk=1)
    original = {
        "terms": config.terms,
        "support_telegram": config.support_telegram,
        "support_email": config.support_email,
        "synthetic_data_terms": config.synthetic_data_terms,
        "synthetic_data_terms_version": config.synthetic_data_terms_version,
        "version": config.version,
    }
    config_url = reverse("admin:access_configuration_change", args=[1])
    invalid_payloads = [
        {
            "terms": "   ",
            "support_telegram": original["support_telegram"],
            "support_email": original["support_email"],
            "synthetic_data_terms": original["synthetic_data_terms"],
            "version": str(original["version"]),
            "correlation_key": "config-invalid-terms-110504",
            "reason": "Invalid terms",
            "_save": "Save",
        },
        {
            "terms": "Valid terms 110504",
            "support_telegram": original["support_telegram"],
            "support_email": "not-an-email",
            "synthetic_data_terms": original["synthetic_data_terms"],
            "version": str(original["version"]),
            "correlation_key": "config-invalid-email-110504",
            "reason": "Invalid email",
            "_save": "Save",
        },
        {
            "terms": "Valid terms 110504",
            "support_telegram": "not a valid telegram handle",
            "support_email": original["support_email"],
            "synthetic_data_terms": original["synthetic_data_terms"],
            "version": str(original["version"]),
            "correlation_key": "config-invalid-telegram-110504",
            "reason": "Invalid telegram",
            "_save": "Save",
        },
    ]
    for payload in invalid_payloads:
        rejected = client.post(config_url, payload, secure=True)
        assert rejected.status_code in (200, 400)
        assert rejected.content
        config.refresh_from_db()
        assert {
            "terms": config.terms,
            "support_telegram": config.support_telegram,
            "support_email": config.support_email,
            "synthetic_data_terms": config.synthetic_data_terms,
            "synthetic_data_terms_version": config.synthetic_data_terms_version,
            "version": config.version,
        } == original
        assert not ManagerAction.objects.filter(
            correlation_key=payload["correlation_key"]
        ).exists()
    assert "email" in client.post(
        config_url, invalid_payloads[1], secure=True
    ).content.decode().lower()
    assert "telegram" in client.post(
        config_url, invalid_payloads[2], secure=True
    ).content.decode().lower()

    Configuration.objects.filter(pk=1).update(
        terms="Concurrent terms 110504", version=original["version"] + 1
    )
    stale = client.post(
        config_url,
        {
            "terms": "Stale terms 110504",
            "support_telegram": original["support_telegram"],
            "support_email": original["support_email"],
            "synthetic_data_terms": original["synthetic_data_terms"],
            "version": str(original["version"]),
            "correlation_key": "config-stale-110504",
            "reason": "Stale edit",
            "_save": "Save",
        },
        secure=True,
    )
    assert stale.status_code == 409
    stale_html = stale.content.decode()
    assert f"Latest version is {original['version'] + 1}" in stale_html
    assert "Concurrent terms 110504" in stale_html
    config.refresh_from_db()
    assert config.terms == "Concurrent terms 110504"
    assert config.version == original["version"] + 1
    assert not ManagerAction.objects.filter(
        correlation_key="config-stale-110504"
    ).exists()
    Configuration.objects.filter(pk=1).update(
        terms=original["terms"], version=original["version"]
    )

    failed_payload = {
        "terms": "New terms 110504",
        "support_telegram": "@support_110504",
        "support_email": "support110504@example.test",
        "synthetic_data_terms": original["synthetic_data_terms"],
        "version": str(original["version"]),
        "correlation_key": "config-fail-110504",
        "reason": "Terms refresh",
        "_save": "Save",
    }

    def fail_save(self, *args, **kwargs):
        raise DatabaseError("injected audit failure")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed = client.post(config_url, failed_payload, secure=True)
    assert failed.status_code == 503
    config.refresh_from_db()
    assert {
        "terms": config.terms,
        "support_telegram": config.support_telegram,
        "support_email": config.support_email,
        "synthetic_data_terms": config.synthetic_data_terms,
        "synthetic_data_terms_version": config.synthetic_data_terms_version,
        "version": config.version,
    } == original
    assert not ManagerAction.objects.filter(
        correlation_key="config-fail-110504"
    ).exists()
    monkeypatch.undo()

    retried = client.post(config_url, failed_payload, secure=True)
    assert retried.status_code == 302
    config.refresh_from_db()
    assert config.terms == "New terms 110504"
    assert config.support_telegram == "@support_110504"
    assert config.support_email == "support110504@example.test"
    assert config.synthetic_data_terms == original["synthetic_data_terms"]
    assert (
        config.synthetic_data_terms_version
        == original["synthetic_data_terms_version"]
    )
    assert config.version == original["version"] + 1
    repeated = client.post(config_url, failed_payload, secure=True)
    assert repeated.status_code == 302
    config.refresh_from_db()
    assert config.version == original["version"] + 1
    action = ManagerAction.objects.get(
        correlation_key="config-fail-110504"
    )
    assert action.manager_id == manager.pk
    assert action.target_type == "configuration"
    assert action.target_id == "1"
    assert action.operation == "update_configuration"
    assert action.reason == "Terms refresh"

    discount = DiscountCode.objects.create(
        code="RETRY110504", amount=40, deadline=None, version=1
    )
    discount_url = reverse(
        "admin:wallet_discountcode_change", args=[discount.pk]
    )
    discount_payload = {
        "code": "RETRY110504",
        "amount": "55",
        "scope": "shop",
        "deadline": "",
        "version": "1",
        "correlation_key": "discount-fail-110504",
        "reason": "Discount edit",
        "_save": "Save",
    }
    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed_discount = client.post(
        discount_url, discount_payload, secure=True
    )
    assert failed_discount.status_code == 503
    discount.refresh_from_db()
    assert (discount.code, discount.amount, discount.version) == (
        "RETRY110504",
        40,
        1,
    )
    assert not ManagerAction.objects.filter(
        correlation_key="discount-fail-110504"
    ).exists()
    monkeypatch.undo()

    retried_discount = client.post(
        discount_url, discount_payload, secure=True
    )
    assert retried_discount.status_code == 302
    discount.refresh_from_db()
    assert (discount.amount, discount.version) == (55, 2)
    repeated_discount = client.post(
        discount_url, discount_payload, secure=True
    )
    assert repeated_discount.status_code == 302
    conflicted_discount = client.post(
        discount_url,
        {**discount_payload, "amount": "70"},
        secure=True,
    )
    assert conflicted_discount.status_code == 409
    discount.refresh_from_db()
    assert (discount.amount, discount.version) == (55, 2)
    discount_action = ManagerAction.objects.get(
        correlation_key="discount-fail-110504"
    )
    assert discount_action.manager_id == manager.pk
    assert discount_action.target_type == "discount_code"
    assert discount_action.target_id == str(discount.pk)
    assert discount_action.operation == "update_discount_code"
    assert discount_action.reason == "Discount edit"
    assert ManagerAction.objects.filter(
        correlation_key="discount-fail-110504"
    ).count() == 1
