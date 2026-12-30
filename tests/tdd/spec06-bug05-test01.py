import pytest

from access.models import Customer
from payments.models import PaymentAttempt
from payments.services import (
    InvalidTopUpAmount,
    parse_top_up_amount,
    start_top_up,
)


def test_parse_top_up_amount_accepts_maximum_and_rejects_above_and_excessively_long_input():
    assert parse_top_up_amount("10000") == 10_000
    assert parse_top_up_amount(10_000) == 10_000
    for invalid in ["10001", 10001, "99999999999999999999", "9" * 5000]:
        with pytest.raises(InvalidTopUpAmount):
            parse_top_up_amount(invalid)


@pytest.mark.django_db
def test_start_top_up_rejects_amount_above_telegram_limit_without_creating_attempt():
    customer = Customer.objects.create(
        telegram_id=960851, display_name="مشتری 960851"
    )
    with pytest.raises(InvalidTopUpAmount):
        start_top_up(customer, "10001")
    assert PaymentAttempt.objects.count() == 0
