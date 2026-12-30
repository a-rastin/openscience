from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("orders", "0007_order_degree_and_intake_completed"),
    ]

    operations = [
        migrations.AlterField(
            model_name="order",
            name="intake_completed",
            field=models.BooleanField(db_default=False, default=False),
        ),
    ]
