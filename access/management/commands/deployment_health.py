from django.core.management.base import BaseCommand, CommandError

from openscience.monitoring import run_deployment_checks


class Command(BaseCommand):
    help = (
        "Run private deployment health checks and print redacted operational "
        "measurements"
    )

    def handle(self, *args, **options):
        report = run_deployment_checks()
        for line in report.output_lines():
            self.stdout.write(line)
        if not report.healthy:
            raise CommandError(
                "Deployment health is unhealthy; follow the corrective actions "
                "and rerun the check."
            )
