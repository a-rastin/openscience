import base64
import hashlib
import hmac
import math
import secrets
import struct
from datetime import timedelta

from django.conf import settings
from django.db import transaction

from access.models import ManagerSecondFactor
from outbox.clock import now as current_time


class ManagerMfaInvalid(Exception):
    pass


class ManagerMfaNotConfigured(Exception):
    pass


class ManagerMfaLocked(Exception):
    def __init__(self, retry_after=0):
        self.retry_after = max(0, int(math.ceil(retry_after)))
        super().__init__("second factor temporarily locked")


def generate_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _decode_secret(secret):
    if not isinstance(secret, str):
        raise ValueError("invalid second factor secret")
    normalized = secret.upper().replace(" ", "").rstrip("=")
    if not normalized:
        raise ValueError("invalid second factor secret")
    padding = "=" * (-len(normalized) % 8)
    try:
        return base64.b32decode(normalized + padding, casefold=True)
    except (ValueError, base64.binascii.Error) as error:
        raise ValueError("invalid second factor secret") from error


def totp_code(secret, at=None):
    instant = at or current_time()
    counter = int(instant.timestamp() // 30)
    digest = hmac.new(
        _decode_secret(secret),
        struct.pack(">Q", counter),
        hashlib.sha1,
    ).digest()
    offset = digest[-1] & 0x0F
    value = (
        struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    ) % 1_000_000
    return f"{value:06d}"


def verify_code(secret, code, at=None):
    if not isinstance(code, str):
        return False
    candidate = code.strip()
    if len(candidate) != 6 or not candidate.isascii() or not candidate.isdigit():
        return False
    instant = at or current_time()
    for offset in (-30, 0, 30):
        expected = totp_code(secret, instant + timedelta(seconds=offset))
        if hmac.compare_digest(expected, candidate):
            return True
    return False


def provision_factor(user, secret=None):
    value = generate_secret() if secret is None else secret.strip().upper().replace(" ", "")
    _decode_secret(value)
    factor, _ = ManagerSecondFactor.objects.update_or_create(
        user=user,
        defaults={"secret": value, "failed_attempts": 0, "locked_until": None},
    )
    return factor


def verify_manager_mfa(user, code):
    factor = ManagerSecondFactor.objects.filter(user=user).first()
    if factor is None:
        raise ManagerMfaNotConfigured()
    instant = current_time()
    max_failures = int(getattr(settings, "MANAGER_MFA_MAX_FAILURES", 5))
    lockout_seconds = int(getattr(settings, "MANAGER_MFA_LOCKOUT_SECONDS", 300))
    with transaction.atomic():
        locked = ManagerSecondFactor.objects.select_for_update().get(pk=factor.pk)
        if locked.locked_until is not None:
            if locked.locked_until > instant:
                raise ManagerMfaLocked(
                    (locked.locked_until - instant).total_seconds()
                )
            locked.failed_attempts = 0
            locked.locked_until = None
        if verify_code(locked.secret, code, instant):
            locked.failed_attempts = 0
            locked.locked_until = None
            locked.save(update_fields=["failed_attempts", "locked_until"])
            return locked
        locked.failed_attempts += 1
        if locked.failed_attempts >= max_failures:
            locked.locked_until = instant + timedelta(seconds=lockout_seconds)
            locked.save(update_fields=["failed_attempts", "locked_until"])
            raise ManagerMfaLocked(lockout_seconds)
        locked.save(update_fields=["failed_attempts", "locked_until"])
    raise ManagerMfaInvalid()
