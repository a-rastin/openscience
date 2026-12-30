from django.db import migrations

from catalog.seed import seed_catalog


def seed_initial_catalog(apps, schema_editor):
    seed_catalog(apps)


class Migration(migrations.Migration):

    dependencies = [
        ("catalog", "0001_initial"),
    ]

    operations = [
        migrations.RunPython(seed_initial_catalog, migrations.RunPython.noop),
    ]
