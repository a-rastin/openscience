from django.core.management.base import BaseCommand, CommandError

from openscience.monitoring import run_failure_drill


class Command(BaseCommand):
    help = "Run simulated deployment failure drills and print redacted evidence"

    def add_arguments(self, parser):
        parser.add_argument(
            "--scenario",
            action="append",
            dest="scenarios",
            default=None,
            help="Run only the named failure drill scenario (repeatable)",
        )

    def handle(self, *args, **options):
        report = run_failure_drill(scenarios=options.get("scenarios"))
        for line in report.output_lines():
            self.stdout.write(line)
        if not report.ready:
            raise CommandError(
                "Deployment failure drill failed; fix the failed scenario and "
                "rerun it."
            )
