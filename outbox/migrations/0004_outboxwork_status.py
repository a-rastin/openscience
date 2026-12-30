from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0003_outboxwork_outcome"),
    ]

    operations = [
        migrations.AddField(
            model_name="outboxwork",
            name="status",
            field=models.CharField(
                choices=[
                    ("pending", "Pending"),
                    ("completed", "Completed"),
                    ("uncertain", "Uncertain"),
                    ("skipped", "Skipped"),
                ],
                default="pending",
                max_length=32,
            ),
        ),
    ]
