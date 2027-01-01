import os

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.settings")

import django

django.setup()

from celery import Celery  # noqa: E402
from django.conf import settings  # noqa: E402

from outbox.worker import process_outbox_work  # noqa: E402

app = Celery("openscience", broker=settings.CELERY_BROKER_URL)


@app.task(name="outbox.process")
def process_outbox(work_id):
    return process_outbox_work(work_id)
