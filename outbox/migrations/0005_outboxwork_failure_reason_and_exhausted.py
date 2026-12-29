from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0004_outboxwork_status"),
    ]

    operations = [
        migrations.AddField(
            model_name="outboxwork",
            name="failure_reason",
            field=models.CharField(blank=True, default="", max_length=64),
        ),
        migrations.AlterField(
            model_name="outboxwork",
            name="status",
            field=models.CharField(
                choices=[
                    ("pending", "Pending"),
                    ("completed", "Completed"),
                    ("uncertain", "Uncertain"),
                    ("skipped", "Skipped"),
                    ("exhausted", "Exhausted"),
                ],
                default="pending",
                max_length=32,
            ),
        ),
    ]
