import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("catalog", "0002_seed_catalog"),
        ("orders", "0006_order_revision_deadline"),
    ]

    operations = [
        migrations.AddField(
            model_name="order",
            name="degree",
            field=models.ForeignKey(
                blank=True,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="orders",
                to="catalog.degree",
            ),
        ),
        migrations.AddField(
            model_name="order",
            name="intake_completed",
            field=models.BooleanField(default=False),
        ),
    ]
