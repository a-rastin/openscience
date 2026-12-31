from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0009_refund_portion_sources"),
    ]

    operations = [
        migrations.AddField(
            model_name="outboxwork",
            name="verification_attempt_count",
            field=models.PositiveIntegerField(default=0),
        ),
    ]
