import json
import urllib.request

from django.conf import settings
from rest_framework.exceptions import APIException


class ChannelMembershipRequired(APIException):
    status_code = 403

    def __init__(self, join_url):
        super().__init__(
            {
                "reason": "channel_membership_required",
                "action": "join_channel_and_check",
                "message": "برای استفاده از ربات ابتدا عضو کانال عمومی شوید.",
                "join_url": join_url,
                "support_command": "/paysupport",
                "button": {
                    "text": "بررسی عضویت",
                    "action": "check_membership",
                },
            }
        )


class MembershipCheckUnavailable(APIException):
    status_code = 503

    def __init__(self):
        super().__init__(
            {
                "reason": "membership_check_unavailable",
                "action": "retry_membership_check",
                "message": "امکان بررسی عضویت کانال وجود ندارد. لطفاً دوباره تلاش کنید.",
                "button": {
                    "text": "بررسی مجدد عضویت",
                    "action": "check_membership",
                },
            }
        )


def require_channel_membership(telegram_id: int) -> None:
    base_url = settings.TELEGRAM_API_BASE_URL.rstrip("/")
    request = urllib.request.Request(
        f"{base_url}/bot{settings.TELEGRAM_BOT_TOKEN}/getChatMember",
        data=json.dumps(
            {"chat_id": settings.PUBLIC_CHANNEL_ID, "user_id": str(telegram_id)}
        ).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            result = json.loads(response.read())["result"]
        status = result["status"]
    except Exception:
        raise MembershipCheckUnavailable()

    if status in {"creator", "administrator", "member"} or (
        status == "restricted" and result.get("is_member") is True
    ):
        from outbox.services import reactivate_waiting_releases

        reactivate_waiting_releases(telegram_id)
        return
    if status in {"left", "kicked"} or (
        status == "restricted" and result.get("is_member") is False
    ):
        raise ChannelMembershipRequired(settings.PUBLIC_CHANNEL_JOIN_URL)
    raise MembershipCheckUnavailable()
