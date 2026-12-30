from catalog.models import Offering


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
