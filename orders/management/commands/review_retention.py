from django.core.management.base import BaseCommand

from orders.retention import review_retention


class Command(BaseCommand):
    help = "Review retained documents for the current retention period"

    def handle(self, *args, **options):
        review = review_retention()
        self.stdout.write(
            f"Reviewed {len(review.items)} retained documents for "
            f"{review.period_start.isoformat()} to "
            f"{review.period_end.isoformat()}"
        )
