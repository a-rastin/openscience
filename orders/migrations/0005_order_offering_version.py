from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("orders", "0004_order_state_accepted_at_due_at"),
    ]

    operations = [
        migrations.AddField(
            model_name="order",
            name="offering",
            field=models.CharField(
                db_default="thesis_proposal",
                default="thesis_proposal",
                max_length=32,
            ),
        ),
        migrations.AddField(
            model_name="order",
            name="version",
            field=models.PositiveIntegerField(db_default=1, default=1),
        ),
    ]
