from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("access", "0008_customer_first_deposit_settled_at"),
    ]

    operations = [
        migrations.AddField(
            model_name="configuration",
            name="optional_notifications_enabled",
            field=models.BooleanField(default=True),
        ),
    ]
