import json
import os
from datetime import datetime, timezone as datetime_timezone

from django.utils import timezone


def now():
    path = os.environ.get("OPENSCIENCE_CLOCK_FILE")
    if path:
        try:
            with open(path, encoding="utf-8") as clock_file:
                raw = json.load(clock_file).get("now")
        except (OSError, ValueError):
            raw = None
        if isinstance(raw, str):
            instant = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if instant.tzinfo is None:
                instant = instant.replace(tzinfo=datetime_timezone.utc)
            return instant
    return timezone.now()
