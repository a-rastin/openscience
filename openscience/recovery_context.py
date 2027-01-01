from datetime import timezone

from django.contrib.auth import get_user_model
from django.core.management.base import CommandError
from django.utils.dateparse import parse_datetime

from audit.models import ManagerAction
from orders.retention import _manager_can_manage


def validated_recovery(actor, cutoff):
    try:
        point = parse_datetime(cutoff)
    except ValueError:
        point = None
    if point is None or point.tzinfo is None:
        raise CommandError("An explicit recovery cutoff with timezone is required")
    point = point.astimezone(timezone.utc)
    manager = get_user_model().objects.filter(username=actor).first()
    if not _manager_can_manage(manager):
        raise CommandError("Authorized Manager required")
    validation = ManagerAction.objects.filter(
        target_type="recovery_point", target_id__in=[cutoff, point.isoformat()], operation="validate_recovery"
    ).first()
    if validation is None:
        raise CommandError("Validated recovery point required")
    return manager, point, validation


def latest_reconciliation(validation):
    return ManagerAction.objects.filter(
        target_type="recovery_point",
        target_id=validation.target_id,
        operation="reconcile_recovery",
        id__gt=validation.pk,
    ).first()
