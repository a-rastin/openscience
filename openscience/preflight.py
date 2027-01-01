import json
import os
import urllib.request
from collections import Counter
from dataclasses import dataclass, field

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import connection

from access.configuration import (
    InvalidConfiguration,
    normalize_support_email,
    normalize_support_telegram,
    normalize_terms,
)
from access.membership import ChannelMembershipRequired
from access.mfa import totp_code
from access.models import Configuration, ManagerSecondFactor
from catalog.models import Offering, Rate
from catalog.seed import INITIAL_DEGREES, INITIAL_OFFERINGS, INITIAL_RATES
from catalog.services import InvalidRate, validate_rate_terms


class TelegramError(Exception):
    pass


@dataclass(frozen=True)
class PreflightCheck:
    name: str
    passed: bool
    action: str = ""


@dataclass
class PreflightReport:
    checks: list[PreflightCheck] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        return bool(self.checks) and all(check.passed for check in self.checks)

    def output_lines(self) -> list[str]:
        lines = []
        for check in self.checks:
            if check.passed:
                lines.append(f"PASS {check.name}")
            else:
                lines.append(f"FAIL {check.name}")
                lines.append(f"  action: {check.action}")
        lines.append(
            "Launch readiness: " + ("ready" if self.ready else "withheld")
        )
        return lines


class TelegramClient:
    def __init__(self, token: str, base_url: str):
        self._token = token
        self._base_url = base_url.rstrip("/")

    def _url(self, method: str) -> str:
        return f"{self._base_url}/bot{self._token}/{method}"

    def _request(
        self,
        method: str,
        *,
        payload: dict | None = None,
        body: bytes | None = None,
        content_type: str = "application/json",
    ):
        if body is None:
            body = json.dumps(payload or {}).encode()
        request = urllib.request.Request(
            self._url(method),
            data=body,
            headers={"Content-Type": content_type},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                data = json.loads(response.read())
        except Exception as error:
            raise TelegramError("Telegram API request failed") from error
        if not isinstance(data, dict) or data.get("ok") is not True:
            raise TelegramError("Telegram API rejected the request")
        return data.get("result")

    def get_me(self):
        return self._request("getMe", payload={})

    def get_chat_member(self, chat_id: str, user_id: int):
        return self._request(
            "getChatMember",
            payload={"chat_id": chat_id, "user_id": user_id},
        )

    def send_document(self, chat_id: str, filename: str, content: bytes):
        boundary = f"----openscience-preflight-{os.urandom(8).hex()}"
        parts = [
            f"--{boundary}\r\n".encode(),
            b'Content-Disposition: form-data; name="chat_id"\r\n\r\n',
            f"{chat_id}\r\n".encode(),
            f"--{boundary}\r\n".encode(),
            (
                'Content-Disposition: form-data; name="document"; '
                f'filename="{filename}"\r\n'
                "Content-Type: text/plain\r\n\r\n"
            ).encode(),
            content,
            f"\r\n--{boundary}--\r\n".encode(),
        ]
        return self._request(
            "sendDocument",
            body=b"".join(parts),
            content_type=f"multipart/form-data; boundary={boundary}",
        )

    def get_webhook_info(self):
        return self._request("getWebhookInfo", payload={})


def _default_database_check():
    with connection.cursor() as cursor:
        cursor.execute("SELECT 1")
        cursor.fetchone()
    return True


def _env_value(env, key):
    return (env.get(key) or "").strip()


def _configuration():
    return Configuration.objects.filter(pk=1).first()


def _check_terms(configuration):
    if configuration is None:
        return False
    try:
        terms = normalize_terms(configuration.terms)
    except InvalidConfiguration:
        return False
    from access.models import Customer
    from access.views import view_response

    response = view_response("terms", Customer(pk=0))
    return terms in response.data.get("message", "")


def _check_support_contacts(configuration, env):
    if configuration is None:
        return False
    env_telegram = _env_value(env, "SUPPORT_TELEGRAM_CONTACT")
    env_email = _env_value(env, "SUPPORT_EMAIL")
    try:
        configured_telegram = normalize_support_telegram(
            configuration.support_telegram
        )
        configured_email = normalize_support_email(configuration.support_email)
        normalized_env_telegram = normalize_support_telegram(env_telegram)
        normalized_env_email = normalize_support_email(env_email)
    except InvalidConfiguration:
        return False
    if not (
        configured_telegram
        and configured_email
        and normalized_env_telegram
        and normalized_env_email
    ):
        return False
    if (
        configured_telegram.lower() != normalized_env_telegram.lower()
        or configured_email.lower() != normalized_env_email.lower()
    ):
        return False
    from access.models import Customer
    from access.views import view_response

    response = view_response("support", Customer(pk=0))
    message = response.data.get("message", "")
    return configured_telegram in message and configured_email in message


def _check_payment_help(configuration, env):
    if not _check_support_contacts(configuration, env):
        return False
    from bot.handlers import support_message

    telegram = _env_value(env, "SUPPORT_TELEGRAM_CONTACT")
    email = _env_value(env, "SUPPORT_EMAIL")
    message = support_message(telegram, email)
    detail = ChannelMembershipRequired("https://example.invalid").detail
    return (
        telegram in message
        and email in message
        and detail.get("support_command") == "/paysupport"
        and "button" in detail
    )


def _check_manager_mfa():
    User = get_user_model()
    for user in User.objects.filter(is_active=True, is_staff=True):
        if not user.username.strip() or not user.has_usable_password():
            continue
        factor = ManagerSecondFactor.objects.filter(user=user).first()
        if factor is None:
            continue
        try:
            code = totp_code(factor.secret)
        except ValueError:
            continue
        if len(code) == 6 and code.isdigit():
            return True
    return False


def _check_catalog():
    expected_offerings = Counter(
        item["key"] for item in INITIAL_OFFERINGS
    )
    actual_offerings = Counter(
        Offering.objects.values_list("key", flat=True)
    )
    if actual_offerings != expected_offerings:
        return False
    expected_count = len(INITIAL_RATES)
    actual_rates = list(
        Rate.objects.values_list("offering__key", "degree__key")
    )
    if len(actual_rates) != expected_count:
        return False
    for offering_key, degree_key in actual_rates:
        matching = [
            item
            for item in INITIAL_RATES
            if item["offering"] == offering_key
            and item["degree"] == degree_key
        ]
        if len(matching) != 1:
            return False
    if (Offering.objects.count(), Rate.objects.count()) != (
        len(INITIAL_OFFERINGS),
        len(INITIAL_RATES),
    ):
        return False
    try:
        for rate in Rate.objects.all():
            validate_rate_terms(
                rate.base_price,
                rate.rush_surcharge,
                rate.standard_days,
                rate.rush_days,
            )
    except InvalidRate:
        return False
    return True


def run_preflight(*, env=None, telegram=None, database=None):
    env = dict(os.environ if env is None else env)
    checks = []

    def record(name, passed, action):
        checks.append(
            PreflightCheck(name, bool(passed), "" if passed else action)
        )

    bot_token = _env_value(env, "TELEGRAM_BOT_TOKEN")
    api_token = _env_value(env, "BOT_API_TOKEN")
    credentials_ok = bool(
        bot_token and api_token and bot_token != api_token
    )
    record(
        "credentials",
        credentials_ok,
        "Set non-empty, distinct TELEGRAM_BOT_TOKEN and BOT_API_TOKEN "
        "secrets in the deployment environment.",
    )

    public_channel_id = _env_value(env, "PUBLIC_CHANNEL_ID")
    private_channel_id = _env_value(env, "PRIVATE_CHANNEL_ID") or _env_value(
        env, "STAFF_CHANNEL_ID"
    )
    channels_ok = bool(
        public_channel_id
        and private_channel_id
        and public_channel_id != private_channel_id
    )
    record(
        "channels",
        channels_ok,
        "Set non-empty, distinct PUBLIC_CHANNEL_ID and PRIVATE_CHANNEL_ID "
        "values for the deployment.",
    )

    try:
        if database is None:
            database_ok = bool(_default_database_check())
        elif callable(database):
            database_ok = bool(database())
        else:
            database_ok = bool(database)
    except Exception:
        database_ok = False
    record(
        "database",
        database_ok,
        "Check PostgreSQL reachability and the DB_* settings, then rerun "
        "preflight.",
    )

    if telegram is None:
        telegram = TelegramClient(
            bot_token,
            _env_value(env, "TELEGRAM_API_BASE_URL")
            or settings.TELEGRAM_API_BASE_URL,
        )

    public_admin_ok = False
    if credentials_ok and channels_ok:
        try:
            identity = telegram.get_me()
            bot_id = identity["id"]
            member = telegram.get_chat_member(
                public_channel_id, bot_id
            )
            public_admin_ok = (
                isinstance(member, dict)
                and member.get("status") == "administrator"
            )
        except Exception:
            public_admin_ok = False
    record(
        "public_channel_admin",
        public_admin_ok,
        "Add the bot as an administrator of the configured public channel "
        "and make that channel reachable to the bot.",
    )

    private_copy_ok = False
    if credentials_ok and channels_ok:
        try:
            result = telegram.send_document(
                private_channel_id,
                "preflight.txt",
                b"Open Science preflight test document\n",
            )
            private_copy_ok = isinstance(result, dict) and bool(
                result.get("message_id")
            )
        except Exception:
            private_copy_ok = False
    record(
        "private_channel_copy",
        private_copy_ok,
        "Grant the bot posting access to the configured private channel, "
        "check PRIVATE_CHANNEL_ID, and rerun preflight.",
    )

    review = _env_value(env, "PRIVATE_CHANNEL_ACCESS_REVIEW")
    record(
        "private_access_review",
        bool(review),
        "Have staff review that private channel access is limited to the bot "
        "and authorized staff, then record it in "
        "PRIVATE_CHANNEL_ACCESS_REVIEW.",
    )

    configuration = _configuration()
    record(
        "terms",
        _check_terms(configuration),
        "Set non-empty shop terms in the Dashboard Configuration so the bot "
        "shows them.",
    )
    record(
        "support_contacts",
        _check_support_contacts(configuration, env),
        "Set matching Telegram and email support contacts in Dashboard "
        "Configuration and SUPPORT_TELEGRAM_CONTACT/SUPPORT_EMAIL.",
    )
    record(
        "payment_help",
        _check_payment_help(configuration, env),
        "Configure both support contacts and keep /paysupport available from "
        "the bot access prompt.",
    )
    record(
        "manager_mfa",
        _check_manager_mfa(),
        "Create a named active Manager and provision their MFA factor with "
        "manage.py manager_mfa before launch.",
    )
    record(
        "catalog",
        _check_catalog(),
        "Run manage.py seed_catalog once and remove duplicate or missing "
        "catalog rows before launch.",
    )

    single_receiver_ok = False
    if credentials_ok:
        try:
            info = telegram.get_webhook_info()
            single_receiver_ok = isinstance(info, dict) and not str(
                info.get("url") or ""
            ).strip()
        except Exception:
            single_receiver_ok = False
    record(
        "single_receiver",
        single_receiver_ok,
        "Keep exactly one poller active and remove any Telegram webhook so "
        "long polling owns updates.",
    )

    return PreflightReport(checks)
