import uuid

from django.db import transaction

from audit.models import ManagerAction
from catalog.models import MAX_RATE_TOTAL_STARS, Offering, Rate


class InvalidRate(ValueError):
    pass


class RateVersionConflict(Exception):
    def __init__(self, latest):
        self.latest = latest
        super().__init__(f"rate version conflict: latest is {latest.version}")


def _whole_number(value, field):
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidRate(f"{field} must be a whole number")
    return value


def validate_rate_terms(base_price, rush_surcharge, standard_days, rush_days):
    base_price = _whole_number(base_price, "base_price")
    rush_surcharge = _whole_number(rush_surcharge, "rush_surcharge")
    standard_days = _whole_number(standard_days, "standard_days")
    rush_days = _whole_number(rush_days, "rush_days")
    if base_price < 2:
        raise InvalidRate("Base price must be at least 2 Stars")
    if rush_surcharge <= 0:
        raise InvalidRate("rush_surcharge must increase the total")
    if base_price + rush_surcharge > MAX_RATE_TOTAL_STARS:
        raise InvalidRate(
            f"Base price plus rush surcharge must not exceed "
            f"{MAX_RATE_TOTAL_STARS} Stars"
        )
    if standard_days <= 0:
        raise InvalidRate("standard_days must be positive")
    if rush_days <= 0:
        raise InvalidRate("rush_days must be positive")
    if rush_days >= standard_days:
        raise InvalidRate("rush_days must be shorter than standard_days")


def _rate_terms(rate):
    return {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
    }


def update_rate(
    rate_id,
    *,
    expected_version,
    base_price,
    rush_surcharge,
    standard_days,
    rush_days,
    actor,
    correlation_key=None,
):
    validate_rate_terms(base_price, rush_surcharge, standard_days, rush_days)
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 1
    ):
        raise InvalidRate("expected_version must be a positive whole number")
    with transaction.atomic():
        rate = Rate.objects.select_for_update().get(pk=rate_id)
        if rate.version != expected_version:
            raise RateVersionConflict(rate)
        before = _rate_terms(rate)
        rate.base_price = base_price
        rate.rush_surcharge = rush_surcharge
        rate.standard_days = standard_days
        rate.rush_days = rush_days
        rate.version += 1
        rate.save(
            update_fields=[
                "base_price",
                "rush_surcharge",
                "standard_days",
                "rush_days",
                "version",
            ]
        )
        ManagerAction.objects.create(
            manager=actor,
            target_type="rate",
            target_id=str(rate.pk),
            operation="update_rate",
            correlation_key=correlation_key or uuid.uuid4().hex,
            before=before,
            after=_rate_terms(rate),
        )
        return rate


def prices_view():
    lines = ["قیمت‌ها"]
    offerings = Offering.objects.prefetch_related("rates__degree").order_by(
        "position", "id"
    )
    for offering in offerings:
        lines.append(offering.title)
        rates = sorted(
            offering.rates.all(),
            key=lambda rate: (
                rate.degree.position if rate.degree is not None else 0,
                rate.degree_id or 0,
                rate.id,
            ),
        )
        for rate in rates:
            prefix = f"{rate.degree.title}: " if rate.degree else ""
            rush_total = rate.base_price + rate.rush_surcharge
            lines.append(
                f"{prefix}عادی {rate.base_price:,} استار در "
                f"{rate.standard_days} روز؛ فوری {rush_total:,} استار در "
                f"{rate.rush_days} روز"
            )
    return {"view": "prices", "message": "\n".join(lines)}
