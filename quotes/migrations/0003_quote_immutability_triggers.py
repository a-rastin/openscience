from django.db import migrations


def create_triggers(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            """
            CREATE OR REPLACE FUNCTION quotes_quote_immutable() RETURNS trigger AS $$
            BEGIN
                RAISE EXCEPTION 'Quote is immutable' USING ERRCODE = '23514';
            END;
            $$ LANGUAGE plpgsql;
            """
        )
        schema_editor.execute(
            """
            CREATE TRIGGER quotes_quote_immutable_trigger
            BEFORE UPDATE OR DELETE ON quotes_quote
            FOR EACH ROW EXECUTE FUNCTION quotes_quote_immutable();
            """
        )
    elif schema_editor.connection.vendor == "sqlite":
        schema_editor.execute(
            """
            CREATE TRIGGER quotes_quote_immutable_update
            BEFORE UPDATE ON quotes_quote
            BEGIN
                SELECT RAISE(ABORT, 'Quote is immutable');
            END;
            """
        )
        schema_editor.execute(
            """
            CREATE TRIGGER quotes_quote_immutable_delete
            BEFORE DELETE ON quotes_quote
            BEGIN
                SELECT RAISE(ABORT, 'Quote is immutable');
            END;
            """
        )


def drop_triggers(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS quotes_quote_immutable_trigger ON quotes_quote;"
        )
        schema_editor.execute(
            "DROP FUNCTION IF EXISTS quotes_quote_immutable();"
        )
    elif schema_editor.connection.vendor == "sqlite":
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS quotes_quote_immutable_update;"
        )
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS quotes_quote_immutable_delete;"
        )


class Migration(migrations.Migration):

    dependencies = [
        ("quotes", "0002_quote"),
    ]

    operations = [
        migrations.RunPython(create_triggers, drop_triggers),
    ]
