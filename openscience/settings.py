import os
import re
from pathlib import Path

from django.core.exceptions import ImproperlyConfigured
from django.urls import reverse_lazy

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.environ["SECRET_KEY"]
DEBUG = os.environ.get("DEBUG", "False").lower() == "true"
ALLOWED_HOSTS = [host.strip() for host in os.environ.get("ALLOWED_HOSTS", "").split(",") if host.strip()]

BOT_API_TOKEN = os.environ.get("BOT_API_TOKEN", "")
TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
OPENSCIENCE_ENV = os.environ.get("OPENSCIENCE_ENV", "production")
DEPLOYMENT_VERSION = os.environ.get("DEPLOYMENT_VERSION", "")

_TELEGRAM_BOT_USERNAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]")


def _validated_telegram_bot_username():
    username = os.environ["TELEGRAM_BOT_USERNAME"]
    if not _TELEGRAM_BOT_USERNAME_RE.fullmatch(username):
        raise ImproperlyConfigured(
            "TELEGRAM_BOT_USERNAME must be a valid Telegram bot username"
        )
    return username


TELEGRAM_BOT_USERNAME = _validated_telegram_bot_username()
TELEGRAM_API_BASE_URL = os.environ.get(
    "TELEGRAM_API_BASE_URL", "https://api.telegram.org"
)
PRIVATE_DOCUMENT_ROOT = Path(
    os.environ.get(
        "PRIVATE_DOCUMENT_ROOT", Path.home() / ".local/share/openscience/private-documents"
    )
).resolve()
BACKUP_CLIENT_DIRECTORY = os.environ.get("BACKUP_CLIENT_DIRECTORY", "")
PRIVATE_DOCUMENT_QUARANTINE_ROOT = os.environ.get(
    "PRIVATE_DOCUMENT_QUARANTINE_ROOT", ""
)
PUBLIC_CHANNEL_ID = os.environ.get("PUBLIC_CHANNEL_ID", "")
PUBLIC_CHANNEL_JOIN_URL = os.environ.get("PUBLIC_CHANNEL_JOIN_URL", "")
PRIVATE_CHANNEL_ID = os.environ.get(
    "PRIVATE_CHANNEL_ID", os.environ.get("STAFF_CHANNEL_ID", "")
)
STAFF_CHANNEL_ID = os.environ.get("STAFF_CHANNEL_ID", PRIVATE_CHANNEL_ID)
OUTBOX_LEASE_SECONDS = int(os.environ.get("OUTBOX_LEASE_SECONDS", "60"))
OUTBOX_RETRY_BACKOFF_SECONDS = int(
    os.environ.get("OUTBOX_RETRY_BACKOFF_SECONDS", "5")
)
OUTBOX_VERIFICATION_BACKOFF_SECONDS = int(
    os.environ.get("OUTBOX_VERIFICATION_BACKOFF_SECONDS", "5")
)
OUTBOX_MAX_ATTEMPTS = int(os.environ.get("OUTBOX_MAX_ATTEMPTS", "3"))
RETENTION_REVIEW_PERIOD_DAYS = int(
    os.environ.get("RETENTION_REVIEW_PERIOD_DAYS", "30")
)
DEPLOYMENT_CHECK_INTERVAL_SECONDS = int(
    os.environ.get("DEPLOYMENT_CHECK_INTERVAL_SECONDS", "60")
)
DEPLOYMENT_METRICS_WINDOW_HOURS = int(
    os.environ.get("DEPLOYMENT_METRICS_WINDOW_HOURS", "24")
)
DEPLOYMENT_STORAGE_GROWTH_DAYS = int(
    os.environ.get("DEPLOYMENT_STORAGE_GROWTH_DAYS", "7")
)
DEPLOYMENT_MIN_FREE_BYTES = int(
    os.environ.get("DEPLOYMENT_MIN_FREE_BYTES", str(256 * 1024**2))
)
DEPLOYMENT_MIN_FREE_RATIO = float(
    os.environ.get("DEPLOYMENT_MIN_FREE_RATIO", "0.10")
)
TRANSFER_MAX_CONCURRENCY = int(
    os.environ.get("TRANSFER_MAX_CONCURRENCY", "2")
)
TRANSFER_MAX_IN_FLIGHT_BYTES = int(
    os.environ.get("TRANSFER_MAX_IN_FLIGHT_BYTES", str(64 * 1024**2))
)
TRANSFER_MIN_FREE_BYTES = int(
    os.environ.get(
        "TRANSFER_MIN_FREE_BYTES",
        os.environ.get("DEPLOYMENT_MIN_FREE_BYTES", str(256 * 1024**2)),
    )
)
TRANSFER_TEMP_ROOT = os.environ.get("TRANSFER_TEMP_ROOT", "")
CELERY_BROKER_URL = os.environ.get(
    "CELERY_BROKER_URL", "redis://127.0.0.1:6379/0"
)
WALLET_REDEMPTION_ACTION = os.environ.get(
    "WALLET_REDEMPTION_ACTION",
    "wallet.redemption.ProductionRedemptionAction",
)
WALLET_ADAPTER_STATE_FILE = os.environ.get(
    "WALLET_ADAPTER_STATE_FILE", ""
)

INSTALLED_APPS = [
    "unfold",
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "rest_framework",
    "access",
    "audit",
    "catalog",
    "orders",
    "revisions",
    "quotes",
    "payments",
    "referrals",
    "wallet",
    "outbox",
    "reports",
]

MIDDLEWARE = [
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
]

ROOT_URLCONF = "openscience.urls"
WSGI_APPLICATION = "openscience.wsgi.application"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

STATIC_URL = "/static/"
STATIC_ROOT = Path(os.environ.get("STATIC_ROOT", BASE_DIR / "staticfiles"))

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": os.environ["DB_NAME"],
        "USER": os.environ["DB_USER"],
        "PASSWORD": os.environ["DB_PASSWORD"],
        "HOST": os.environ["DB_HOST"],
        "PORT": os.environ["DB_PORT"],
    }
}

LANGUAGE_CODE = "fa"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

MANAGER_MFA_MAX_FAILURES = int(
    os.environ.get("MANAGER_MFA_MAX_FAILURES", "5")
)
MANAGER_MFA_LOCKOUT_SECONDS = int(
    os.environ.get("MANAGER_MFA_LOCKOUT_SECONDS", "300")
)
MANAGER_MFA_PENDING_SECONDS = int(
    os.environ.get("MANAGER_MFA_PENDING_SECONDS", "300")
)
SESSION_COOKIE_AGE = int(os.environ.get("SESSION_COOKIE_AGE", "28800"))
SESSION_COOKIE_SECURE = True
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_SECURE = True
CSRF_COOKIE_HTTPONLY = False
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

REST_FRAMEWORK = {
    "EXCEPTION_HANDLER": "openscience.exceptions.private_exception_handler",
}


UNFOLD = {
    "SIDEBAR": {
        "show_all_applications": True,
        "navigation": [
            {
                "title": "Reports",
                "items": [
                    {
                        "title": "External Stars receipts",
                        "icon": "receipt_long",
                        "link": reverse_lazy("external_stars_report"),
                    },
                    {
                        "title": "Settled installments and Revision fees",
                        "icon": "summarize",
                        "link": reverse_lazy("settled_value_report"),
                    },
                    {
                        "title": "Outstanding Wallet credit",
                        "icon": "account_balance_wallet",
                        "link": reverse_lazy("wallet_credit_report"),
                    },
                    {
                        "title": "Deployment health",
                        "icon": "monitor_heart",
                        "link": reverse_lazy("operations_health"),
                    },
                ],
            },
        ],
    },
}
