from django.core.management.base import BaseCommand
from django.db import transaction

from access.models import Customer
from orders.intake import retry_intake_discount
from orders.models import IntakeDiscountAttempt


class Command(BaseCommand):
    help = "Retry uncertain intake Discount Code attempts using their original keys."

    def handle(self, *args, **options):
        pending = IntakeDiscountAttempt.objects.filter(outcome__status="uncertain")
        for attempt_id, customer_id in pending.values_list(
            "pk", "draft__customer_id"
        ).iterator():
            with transaction.atomic():
                customer = Customer.objects.select_for_update().filter(pk=customer_id).first()
                if customer is None:
                    continue
                attempt = pending.select_for_update().filter(pk=attempt_id).first()
                if attempt is None:
                    continue
                outcome = retry_intake_discount(attempt)
            self.stdout.write(f"Attempt {attempt.pk}: {outcome.status}")
