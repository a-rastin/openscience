from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("access", "0006_configuration_synthetic_data_terms_and_more"),
    ]

    operations = [
        migrations.AddField(
            model_name="customer",
            name="wallet_version",
            field=models.PositiveIntegerField(default=0),
        ),
    ]
