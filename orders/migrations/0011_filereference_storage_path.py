from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("orders", "0010_filereference_purpose_available"),
    ]

    operations = [
        migrations.AddField(
            model_name="filereference",
            name="storage_path",
            field=models.CharField(
                blank=True, db_default="", default="", max_length=1024
            ),
        ),
    ]
