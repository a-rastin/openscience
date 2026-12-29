from django.db import migrations, models


def seed_configuration(apps, schema_editor):
    Configuration = apps.get_model("access", "Configuration")
    Configuration.objects.update_or_create(
        id=1,
        defaults={
            "terms": "شرایط استفادهٔ اوپن ساینس به زودی تکمیل می‌شود.",
            "support_telegram": "",
            "support_email": "",
        },
    )


class Migration(migrations.Migration):

    dependencies = [
        ("access", "0001_initial"),
    ]

    operations = [
        migrations.CreateModel(
            name="Configuration",
            fields=[
                ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("terms", models.TextField(blank=True)),
                ("support_telegram", models.CharField(blank=True, max_length=255)),
                ("support_email", models.EmailField(blank=True)),
            ],
        ),
        migrations.RunPython(seed_configuration, migrations.RunPython.noop),
    ]
