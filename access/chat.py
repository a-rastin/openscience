from rest_framework.exceptions import APIException


class PrivateChatRequired(APIException):
    status_code = 403

    def __init__(self):
        super().__init__(
            {
                "reason": "private_chat_required",
                "action": "continue_in_private_chat",
                "message": "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید.",
            }
        )


def require_private_chat(chat_type) -> None:
    if chat_type not in (None, "private"):
        raise PrivateChatRequired()
