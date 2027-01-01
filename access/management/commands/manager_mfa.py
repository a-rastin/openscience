from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError

from access.mfa import provision_factor


class Command(BaseCommand):
    help = "Provision or replace the TOTP second factor for a named Manager."

    def add_arguments(self, parser):
        parser.add_argument("--username", required=True)
        parser.add_argument("--secret", default=None)

    def handle(self, *args, **options):
        User = get_user_model()
        user = User.objects.filter(username=options["username"]).first()
        if user is None:
            raise CommandError("Manager account does not exist.")
        if not user.is_active or not user.is_staff:
            raise CommandError("Account is not an active Manager.")
        try:
            factor = provision_factor(user, secret=options["secret"])
        except ValueError as error:
            raise CommandError(str(error)) from error
        self.stdout.write(f"username: {user.username}")
        self.stdout.write(f"secret: {factor.secret}")
