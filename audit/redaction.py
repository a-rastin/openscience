import re

REDACTED = "[REDACTED]"

_SENSITIVE_KEYS = {
    "title",
    "researcher_name",
    "researcher",
    "display_name",
    "name",
    "full_name",
    "email",
    "support_email",
    "support_telegram",
    "request_text",
    "wording",
    "text",
    "message",
    "caption",
    "comments",
    "comment",
    "content",
    "answer",
    "answers",
    "secret",
    "password",
    "token",
    "tokens",
    "credentials",
    "credential",
    "payload",
    "payment_payload",
    "invoice_payload",
    "telegram_payment_charge_id",
    "provider_payment_charge_id",
    "charge_id",
    "approval_evidence",
    "approval_identity",
    "evidence",
    "fingerprint",
    "storage_path",
    "filename",
    "file_name",
    "file_id",
}

_SENSITIVE_SUFFIXES = (
    "_email",
    "_title",
    "_payload",
    "_token",
    "_secret",
    "_password",
    "_evidence",
    "_caption",
    "_filename",
    "_file_name",
    "_storage_path",
    "_display_name",
    "_researcher_name",
    "_request_text",
    "_wording",
)

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_BEARER_RE = re.compile(r"(?i)\bbearer\s+\S+")
_TELEGRAM_TOKEN_RE = re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}\b")
_ASSIGNMENT_RE = re.compile(
    r"(?i)\b(token|secret|password|payload|email|charge_id|access_token)\b"
    r"\s*[:=]\s*[^\s,;]+"
)
_SECRET_WORD_RE = re.compile(
    r"(?i)\b(?:token|secret|password|credential)[-_][A-Za-z0-9_-]+"
)
_LONG_TOKEN_RE = re.compile(
    r"\b(?=[A-Za-z0-9_-]{20,}\b)(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{20,}\b"
)


def _normalize_key(key):
    return re.sub(r"[^a-z0-9]+", "_", str(key).lower()).strip("_")


def is_sensitive_key(key):
    normalized = _normalize_key(key)
    if normalized in _SENSITIVE_KEYS:
        return True
    return normalized.endswith(_SENSITIVE_SUFFIXES)


def redact_text(value):
    if not isinstance(value, str):
        return value
    redacted = _EMAIL_RE.sub(REDACTED, value)
    redacted = _TELEGRAM_TOKEN_RE.sub(REDACTED, redacted)
    redacted = _BEARER_RE.sub(f"Bearer {REDACTED}", redacted)
    redacted = _ASSIGNMENT_RE.sub(
        lambda match: f"{match.group(1)}={REDACTED}", redacted
    )
    return _SECRET_WORD_RE.sub(REDACTED, redacted)


def redact_reason(value):
    redacted = redact_text(value)
    if not isinstance(redacted, str):
        return redacted
    return _LONG_TOKEN_RE.sub(REDACTED, redacted)


def normalize_reason(reason, *, max_length=1000):
    if reason is None:
        return ""
    if not isinstance(reason, str):
        raise ValueError("reason must be a string")
    reason = reason.strip()
    if len(reason) > max_length:
        raise ValueError(f"reason must be at most {max_length} characters")
    return redact_reason(reason)


def redact_value(value, *, key=None):
    if key is not None and is_sensitive_key(key):
        return REDACTED
    if isinstance(value, dict):
        return {
            str(item_key): redact_value(item_value, key=item_key)
            for item_key, item_value in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [redact_value(item, key=key) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value


def redact_audit_details(before, after):
    return redact_value(before or {}), redact_value(after or {})


_SAFE_PURPOSES = {
    "proposal",
    "findings_file",
    "data_file",
    "thesis",
    "source",
    "comments",
    "archive",
    "delivery",
    "delivery_archive",
}


def format_channel_caption(version, purpose=""):
    safe_purpose = str(purpose or "")
    if safe_purpose not in _SAFE_PURPOSES:
        safe_purpose = "file"
    return f"Document v{version} · {safe_purpose}"
