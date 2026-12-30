from outbox import clock
from outbox.models import OutboxWork

WORK_TYPES = tuple(choice[0] for choice in OutboxWork.WORK_TYPES)


def commit_obligation(
    *,
    work_type,
    effect_key,
    target_version,
    payload=None,
    next_retry_at=None,
):
    if work_type not in WORK_TYPES:
        raise ValueError(f"unsupported work type: {work_type}")
    if (
        not isinstance(effect_key, str)
        or not effect_key
        or len(effect_key) > 255
    ):
        raise ValueError("invalid effect key")
    if (
        isinstance(target_version, bool)
        or not isinstance(target_version, int)
        or target_version < 1
    ):
        raise ValueError("invalid target version")
    if payload is not None and not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    work, _ = OutboxWork.objects.get_or_create(
        effect_key=effect_key,
        defaults={
            "work_type": work_type,
            "target_version": target_version,
            "payload": payload or {},
            "next_retry_at": next_retry_at or clock.now(),
        },
    )
    return work
