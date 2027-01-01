from django.core.management.base import BaseCommand, CommandError

from openscience.preflight import run_preflight


class Command(BaseCommand):
    help = (
        "Run repeatable launch preflight checks and withhold readiness until "
        "every check passes"
    )

    def handle(self, *args, **options):
        report = run_preflight()
        for line in report.output_lines():
            self.stdout.write(line)
        if not report.ready:
            raise CommandError(
                "Launch readiness withheld until every preflight check passes."
            )
