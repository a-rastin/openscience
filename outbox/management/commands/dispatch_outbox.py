from django.core.management.base import BaseCommand

from outbox.adapters import CeleryQueue
from outbox.dispatch import dispatch_due


class Command(BaseCommand):
    help = "Lease due outbox work and dispatch row IDs to Celery through Valkey"

    def add_arguments(self, parser):
        parser.add_argument("--limit", type=int, default=100)

    def handle(self, *args, **options):
        dispatched = dispatch_due(CeleryQueue(), limit=options["limit"])
        self.stdout.write(
            self.style.SUCCESS(
                f"Dispatched {len(dispatched)} outbox rows: {dispatched}"
            )
        )
