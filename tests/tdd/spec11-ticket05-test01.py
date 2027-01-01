import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from catalog.models import Degree, Offering, Rate  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import PriceOffer, Quote  # noqa: E402
from quotes.services import present_price_offer, select_price_offer  # noqa: E402


@pytest.mark.django_db
def test_manager_reprices_one_degree_from_dashboard_and_preserves_selected_quote_and_other_degrees():
    manager = get_user_model().objects.create_user(
        username="manager-110501",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110501, display_name="Reprice Customer 110501"
    )
    masters = Degree.objects.get(key="masters")
    offering = Offering.objects.get(key="thesis")
    rate = Rate.objects.get(offering=offering, degree=masters)
    original = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    other = Rate.objects.get(
        offering=offering, degree__key="phd"
    )
    other_terms = (
        other.base_price,
        other.rush_surcharge,
        other.standard_days,
        other.rush_days,
    )

    selected_order = Order.objects.create(
        customer=customer,
        reference="reprice-selected-110501",
        title="Selected order",
        researcher_name="پژوهشگر",
        offering="thesis",
        degree=masters,
        state="intake",
        intake_completed=True,
        version=1,
    )
    presented = present_price_offer(customer, selected_order.reference)
    assert presented["price_offer"]["standard"] == {"total": 2500, "days": 21}
    assert presented["price_offer"]["rush"] == {"total": 3300, "days": 7}
    quote_result = select_price_offer(
        customer,
        presented["price_offer"]["reference"],
        "standard",
        order_reference=selected_order.reference,
    )
    selected_order.refresh_from_db()
    assert selected_order.state == "awaiting_deposit"
    quote = Quote.objects.get(order=selected_order)
    obligations = list(
        PaymentObligation.objects.filter(quote=quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    assert quote_result["quote"] == {
        "order_reference": selected_order.reference,
        "option": "standard",
        "total": 2500,
        "duration": 21,
        "deposit": 1250,
        "final_payment": 1250,
    }
    assert obligations == [
        ("deposit", 1250, "unpaid"),
        ("final_payment", 1250, "unpaid"),
    ]

    stale_order = Order.objects.create(
        customer=customer,
        reference="reprice-stale-110501",
        title="Stale order",
        researcher_name="پژوهشگر",
        offering="thesis",
        degree=masters,
        state="intake",
        intake_completed=True,
        version=1,
    )
    stale_offer = present_price_offer(customer, stale_order.reference)
    stale_reference = stale_offer["price_offer"]["reference"]

    client = Client()
    client.force_login(manager)
    response = client.post(
        f"/admin/catalog/rate/{rate.pk}/change/",
        {
            "base_price": "3100",
            "rush_surcharge": "900",
            "standard_days": "20",
            "rush_days": "6",
            "version": str(original["version"]),
            "correlation_key": "reprice-rate-110501",
            "reason": "Repricing after quote selection",
            "_save": "Save",
        },
        secure=True,
    )
    assert response.status_code == 302

    selected_order.refresh_from_db()
    assert selected_order.state == "awaiting_deposit"
    quote.refresh_from_db()
    assert (quote.option, quote.total, quote.duration) == (
        "standard",
        2500,
        21,
    )
    assert (
        list(
            PaymentObligation.objects.filter(quote=quote)
            .order_by("kind")
            .values_list("kind", "amount", "status")
        )
        == obligations
    )
    other.refresh_from_db()
    assert (
        other.base_price,
        other.rush_surcharge,
        other.standard_days,
        other.rush_days,
    ) == other_terms

    next_order = Order.objects.create(
        customer=customer,
        reference="reprice-next-110501",
        title="Next order",
        researcher_name="پژوهشگر",
        offering="thesis",
        degree=masters,
        state="intake",
        intake_completed=True,
        version=1,
    )
    next_offer = present_price_offer(customer, next_order.reference)
    assert next_offer["price_offer"]["standard"] == {"total": 3100, "days": 20}
    assert next_offer["price_offer"]["rush"] == {"total": 4000, "days": 6}
    assert "3,100" in next_offer["message"]
    assert "4,000" in next_offer["message"]
    assert "20" in next_offer["message"]
    assert "6" in next_offer["message"]

    reselect = select_price_offer(
        customer,
        stale_reference,
        "rush",
        order_reference=stale_order.reference,
    )
    stale_order.refresh_from_db()
    assert stale_order.state == "awaiting_selection"
    assert reselect["view"] == "price_offer"
    assert reselect["price_offer"]["reference"] != stale_reference
    assert reselect["price_offer"]["standard"] == {"total": 3100, "days": 20}
    assert reselect["price_offer"]["rush"] == {"total": 4000, "days": 6}
    assert reselect["buttons"] == [
        {
            "text": "انتخاب عادی",
            "action": f"select:{reselect['price_offer']['reference']}:standard",
        },
        {
            "text": "انتخاب فوری",
            "action": f"select:{reselect['price_offer']['reference']}:rush",
        },
    ]
    assert not Quote.objects.filter(order=stale_order).exists()
    assert not Quote.objects.filter(order=next_order).exists()
    stored_offers = list(
        PriceOffer.objects.filter(order=stale_order)
        .order_by("id")
        .values_list(
            "reference", "standard_total", "standard_days", "rush_total", "rush_days"
        )
    )
    assert stored_offers == [
        (stale_reference, 2500, 21, 3300, 7),
        (
            reselect["price_offer"]["reference"],
            3100,
            20,
            4000,
            6,
        ),
    ]
    action = ManagerAction.objects.get(correlation_key="reprice-rate-110501")
    assert action.manager_id == manager.pk
    assert action.operation == "update_rate"
    assert action.target_type == "rate"
    assert action.target_id == str(rate.pk)
