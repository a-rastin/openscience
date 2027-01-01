from django.core.management.base import BaseCommand, CommandError

from openscience.launch_workflows import run_launch_workflows


class Command(BaseCommand):
    help = (
        "Exercise isolated launch workflows and print redacted evidence for "
        "each scenario"
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--check",
            action="append",
            dest="checks",
            default=None,
            help="Run only the named launch workflow check (repeatable)",
        )
        parser.add_argument(
            "--version",
            default=None,
            help="Record this deployment version in the evidence",
        )
        parser.add_argument(
            "--evidence",
            default=None,
            help="Write the redacted launch evidence to this file",
        )

    def handle(self, *args, **options):
        checks = options.get("checks")
        report = run_launch_workflows(
            only=checks,
            version=options.get("version"),
        )
        for line in report.output_lines():
            self.stdout.write(line)
        if options.get("evidence"):
            report.write_evidence(options["evidence"])
        if not report.ready:
            raise CommandError(
                "Launch workflows failed; fix failed checks and rerun the "
                "affected checks."
            )
