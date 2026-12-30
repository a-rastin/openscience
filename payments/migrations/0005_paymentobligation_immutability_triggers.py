from django.db import migrations


def create_triggers(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            """
            CREATE OR REPLACE FUNCTION payments_paymentobligation_immutable()
            RETURNS trigger AS $$
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    RAISE EXCEPTION 'Payment obligation is immutable'
                        USING ERRCODE = '23514';
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id
                    OR NEW.quote_id IS DISTINCT FROM OLD.quote_id
                    OR NEW.kind IS DISTINCT FROM OLD.kind
                    OR NEW.amount IS DISTINCT FROM OLD.amount
                    OR NEW.created_at IS DISTINCT FROM OLD.created_at
                THEN
                    RAISE EXCEPTION 'Payment obligation terms are immutable'
                        USING ERRCODE = '23514';
                END IF;
                RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            """
        )
        schema_editor.execute(
            """
            CREATE TRIGGER payments_paymentobligation_immutable_trigger
            BEFORE UPDATE OR DELETE ON payments_paymentobligation
            FOR EACH ROW EXECUTE FUNCTION payments_paymentobligation_immutable();
            """
        )
    elif schema_editor.connection.vendor == "sqlite":
        schema_editor.execute(
            """
            CREATE TRIGGER payments_paymentobligation_immutable_update
            BEFORE UPDATE ON payments_paymentobligation
            WHEN NEW.id IS NOT OLD.id
                OR NEW.quote_id IS NOT OLD.quote_id
                OR NEW.kind IS NOT OLD.kind
                OR NEW.amount IS NOT OLD.amount
                OR NEW.created_at IS NOT OLD.created_at
            BEGIN
                SELECT RAISE(ABORT, 'Payment obligation terms are immutable');
            END;
            """
        )
        schema_editor.execute(
            """
            CREATE TRIGGER payments_paymentobligation_immutable_delete
            BEFORE DELETE ON payments_paymentobligation
            BEGIN
                SELECT RAISE(ABORT, 'Payment obligation is immutable');
            END;
            """
        )


def drop_triggers(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS payments_paymentobligation_immutable_trigger "
            "ON payments_paymentobligation;"
        )
        schema_editor.execute(
            "DROP FUNCTION IF EXISTS payments_paymentobligation_immutable();"
        )
    elif schema_editor.connection.vendor == "sqlite":
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS payments_paymentobligation_immutable_update;"
        )
        schema_editor.execute(
            "DROP TRIGGER IF EXISTS payments_paymentobligation_immutable_delete;"
        )


class Migration(migrations.Migration):

    dependencies = [
        ("payments", "0004_paymentobligation_quote_and_more"),
    ]

    operations = [
        migrations.RunPython(create_triggers, drop_triggers),
    ]
