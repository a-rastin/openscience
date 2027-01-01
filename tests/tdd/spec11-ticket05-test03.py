import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Configuration, Customer  # noqa: E402
from access.views import view_response  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import Order, SyntheticDataConsent  # noqa: E402


@pytest.mark.django_db
def test_dashboard_updates_terms_support_and_synthetic_terms_without_rewriting_prior_consent():
    manager = get_user_model().objects.create_user(
        username="manager-110503",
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
    customer = Customer.objects.create(
        telegram_id=110503, display_name="مشتری 110503"
    )
    order = Order.objects.create(
        customer=customer,
        reference="consent-order-110503",
        title="Consent order 110503",
        researcher_name="Researcher",
        state="intake",
        offering="thesis",
        intake_completed=True,
        version=1,
    )
    prior_wording = "شرایط سنتتیک پیشین 110503"
    consent = SyntheticDataConsent.objects.create(
        order=order,
        customer=customer,
        wording=prior_wording,
        wording_version=41,
    )

    config_url = reverse("admin:access_configuration_change", args=[1])
    page = client.get(config_url, secure=True)
    assert page.status_code == 200
    html = page.content.decode()
    for field in (
        "terms",
        "support_telegram",
        "support_email",
        "synthetic_data_terms",
        "version",
        "correlation_key",
        "reason",
    ):
        assert f'name="{field}"' in html

    new_terms = "شرایط استفادهٔ تازه 110503 برای مشتریان."
    new_telegram = "@support_110503"
    new_email = "support110503@example.test"
    first = client.post(
        config_url,
        {
            "terms": new_terms,
            "support_telegram": new_telegram,
            "support_email": new_email,
            "synthetic_data_terms": original["synthetic_data_terms"],
            "version": str(original["version"]),
            "correlation_key": "config-contact-110503",
            "reason": "Support contacts refresh",
            "_save": "Save",
        },
        secure=True,
    )
    assert first.status_code == 302
    config.refresh_from_db()
    assert config.terms == new_terms
    assert config.support_telegram == new_telegram
    assert config.support_email == new_email
    assert config.synthetic_data_terms == original["synthetic_data_terms"]
    assert (
        config.synthetic_data_terms_version
        == original["synthetic_data_terms_version"]
    )
    assert config.version == original["version"] + 1
    action = ManagerAction.objects.get(
        correlation_key="config-contact-110503"
    )
    assert action.manager_id == manager.pk
    assert action.target_type == "configuration"
    assert action.target_id == "1"
    assert action.operation == "update_configuration"
    assert action.reason == "Support contacts refresh"
    assert "contact" not in str(action.after)
    assert new_email not in str(action.after)
    assert new_telegram not in str(action.after)

    terms_view = view_response("terms", customer)
    assert terms_view.data["view"] == "terms"
    assert new_terms in terms_view.data["message"]
    support_view = view_response("support", customer)
    assert support_view.data["view"] == "support"
    assert new_telegram in support_view.data["message"]
    assert new_email in support_view.data["message"]

    new_synthetic_terms = "شرایط سنتتیک تازه 110503 برای رضایت آگاهانه."
    second = client.post(
        config_url,
        {
            "terms": new_terms,
            "support_telegram": new_telegram,
            "support_email": new_email,
            "synthetic_data_terms": new_synthetic_terms,
            "version": str(original["version"] + 1),
            "correlation_key": "config-synthetic-110503",
            "reason": "Consent terms update",
            "_save": "Save",
        },
        secure=True,
    )
    assert second.status_code == 302
    config.refresh_from_db()
    assert config.terms == new_terms
    assert config.support_telegram == new_telegram
    assert config.support_email == new_email
    assert config.synthetic_data_terms == new_synthetic_terms
    assert (
        config.synthetic_data_terms_version
        == original["synthetic_data_terms_version"] + 1
    )
    assert config.version == original["version"] + 2
    consent.refresh_from_db()
    assert consent.wording == prior_wording
    assert consent.wording_version == 41

    consent_page = client.get(
        reverse("admin:orders_syntheticdataconsent_change", args=[consent.pk]),
        secure=True,
    )
    assert consent_page.status_code == 200
    consent_html = consent_page.content.decode()
    assert prior_wording in consent_html
    assert new_synthetic_terms not in consent_html
