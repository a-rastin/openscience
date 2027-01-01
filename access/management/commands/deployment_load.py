from django.core.management.base import BaseCommand, CommandError

from openscience.load_scenarios import run_load_scenarios


class Command(BaseCommand):
    help = (
        "Exercise repeatable load scenarios on the isolated deployment and "
        "print redacted evidence"
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--scenario",
            action="append",
            dest="scenarios",
            default=None,
            help="Run only the named load scenario (repeatable)",
        )
        parser.add_argument(
            "--check",
            action="append",
            dest="scenarios",
            default=None,
            help="Alias for --scenario (repeatable)",
        )
        parser.add_argument(
            "--version",
            default=None,
            help="Record this deployment version in the evidence",
        )
        parser.add_argument(
            "--evidence",
            default=None,
            help="Write the redacted load evidence to this file",
        )
        parser.add_argument(
            "--workers",
            type=int,
            default=None,
            help="Number of workers to add for the backlog drainage scenario",
        )

    def handle(self, *args, **options):
        report = run_load_scenarios(
            scenarios=options.get("scenarios"),
            version=options.get("version"),
            workers=options.get("workers"),
        )
        for line in report.output_lines():
            self.stdout.write(line)
        if options.get("evidence"):
            report.write_evidence(options["evidence"])
        if not report.ready:
            raise CommandError(
                "Load scenarios failed; fix the failed scenarios and rerun."
            )
