from django.conf import settings


class CeleryQueue:
    def __init__(self, app=None):
        if app is None:
            from celery import Celery

            app = Celery("openscience", broker=settings.CELERY_BROKER_URL)
        self._app = app

    def enqueue(self, work_id):
        self._app.send_task("outbox.process", args=[int(work_id)])
