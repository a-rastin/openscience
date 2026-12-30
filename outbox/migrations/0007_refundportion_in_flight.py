from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0006_refundportion"),
    ]

    operations = [
        migrations.AlterField(
            model_name="refundportion",
            name="status",
            field=models.CharField(
                choices=[
                    ("pending", "Pending"),
                    ("in_flight", "In flight"),
                    ("completed", "Completed"),
                    ("uncertain", "Uncertain"),
                    ("failed", "Failed"),
                ],
                default="pending",
                max_length=32,
            ),
        ),
    ]
