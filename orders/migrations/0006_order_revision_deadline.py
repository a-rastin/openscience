from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("orders", "0005_order_offering_version"),
    ]

    operations = [
        migrations.AddField(
            model_name="order",
            name="revision_confirmed_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="order",
            name="revision_due_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
    ]
