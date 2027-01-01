from django.db.models import Sum

from payments.models import PaymentReceipt


def gross_external_stars(start, stop):
    return PaymentReceipt.objects.filter(
        currency="XTR", created_at__gte=start, created_at__lt=stop
    ).aggregate(total=Sum("amount", default=0))["total"]
