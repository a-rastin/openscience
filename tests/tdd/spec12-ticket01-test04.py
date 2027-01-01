import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_celery_worker_bootstraps_django_and_registers_the_outbox_task_for_valkey():
    env = os.environ.copy()
    env.update(
        {
            "DJANGO_SETTINGS_MODULE": "openscience.test_settings",
            "CELERY_BROKER_URL": "redis://valkey:6379/1",
        }
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from outbox.tasks import app, process_outbox; "
            "print(process_outbox.name, app.conf.broker_url)",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "outbox.process redis://valkey:6379/1"
