from celery import Celery
from django.conf import settings

from outbox.worker import process_outbox_work

app = Celery("openscience", broker=settings.CELERY_BROKER_URL)


@app.task(name="outbox.process")
def process_outbox(work_id):
    return process_outbox_work(work_id)
