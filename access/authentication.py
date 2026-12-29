import hmac

from django.conf import settings
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import APIException


class BotAuthenticationFailed(APIException):
    status_code = 401

    def __init__(self, reason, action):
        super().__init__({"reason": reason, "action": action})


class BotCredentialsAuthentication(BaseAuthentication):
    def authenticate(self, request):
        header = request.headers.get("Authorization", "")
        scheme, _, credential = header.partition(" ")
        if scheme.lower() != "bearer" or not credential:
            raise BotAuthenticationFailed("missing_bot_credentials", "provide_bot_credentials")

        configured = settings.BOT_API_TOKEN
        if not configured or not hmac.compare_digest(credential.encode(), configured.encode()):
            raise BotAuthenticationFailed("invalid_bot_credentials", "provide_valid_bot_credentials")

        return (credential, None)
