from django.core.management.base import BaseCommand

from catalog.seed import seed_catalog


class Command(BaseCommand):
    help = "Seed the initial Catalog once without overwriting existing rates"

    def handle(self, *args, **options):
        created = seed_catalog()
        self.stdout.write(f"Catalog seeded ({created} new rates)")
