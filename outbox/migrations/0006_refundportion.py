from django.db import migrations, models
import django.db.models.deletion


class Migration(migrations.Migration):

    dependencies = [
        ("outbox", "0005_outboxwork_failure_reason_and_exhausted"),
    ]

    operations = [
        migrations.CreateModel(
            name="RefundPortion",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                ("portion_key", models.CharField(max_length=255)),
                (
                    "telegram_payment_charge_id",
                    models.CharField(
                        blank=True, default="", max_length=255
                    ),
                ),
                (
                    "status",
                    models.CharField(
                        choices=[
                            ("pending", "Pending"),
                            ("completed", "Completed"),
                            ("uncertain", "Uncertain"),
                            ("failed", "Failed"),
                        ],
                        default="pending",
                        max_length=32,
                    ),
                ),
                ("evidence", models.JSONField(blank=True, null=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                (
                    "work",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="refund_portions",
                        to="outbox.outboxwork",
                    ),
                ),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(
                        fields=("work", "portion_key"),
                        name="unique_refund_portion_per_work",
                    ),
                ],
            },
        ),
    ]
