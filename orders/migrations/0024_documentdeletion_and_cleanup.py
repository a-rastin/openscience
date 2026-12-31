import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ("orders", "0023_retentionreview"),
    ]

    operations = [
        migrations.CreateModel(
            name="DocumentDeletion",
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
                ("deleted_at", models.DateTimeField()),
                ("reason", models.TextField(blank=True, default="")),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                (
                    "deleted_by",
                    models.ForeignKey(
                        blank=True,
                        null=True,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="document_deletions",
                        to=settings.AUTH_USER_MODEL,
                    ),
                ),
                (
                    "file_reference",
                    models.OneToOneField(
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="deletion",
                        to="orders.filereference",
                    ),
                ),
            ],
        ),
        migrations.CreateModel(
            name="DeletionCleanupTask",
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
                ("key", models.CharField(max_length=255)),
                (
                    "target_type",
                    models.CharField(
                        choices=[
                            ("private_bytes", "Private bytes"),
                            ("channel_copy", "Channel copy"),
                        ],
                        max_length=32,
                    ),
                ),
                (
                    "channel_id",
                    models.CharField(
                        blank=True, db_default="", default="", max_length=255
                    ),
                ),
                ("message_id", models.BigIntegerField(blank=True, null=True)),
                (
                    "status",
                    models.CharField(
                        choices=[
                            ("pending", "Pending"),
                            ("unresolved", "Unresolved"),
                            ("completed", "Completed"),
                        ],
                        default="pending",
                        max_length=16,
                    ),
                ),
                ("attempts", models.PositiveIntegerField(default=0)),
                (
                    "failure_reason",
                    models.CharField(
                        blank=True, db_default="", default="", max_length=64
                    ),
                ),
                ("evidence", models.JSONField(blank=True, null=True)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                (
                    "deletion",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="cleanup_tasks",
                        to="orders.documentdeletion",
                    ),
                ),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(
                        fields=("deletion", "key"),
                        name="unique_deletion_cleanup_target",
                    )
                ]
            },
        ),
    ]
