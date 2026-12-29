from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0002_outboxwork_claim_token"),
    ]

    operations = [
        migrations.AddField(
            model_name="outboxwork",
            name="outcome",
            field=models.JSONField(blank=True, null=True),
        ),
    ]
