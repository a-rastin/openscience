import json
import logging
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.settings")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ALLOWED_HOSTS", "testserver,localhost")
os.environ.setdefault("BOT_API_TOKEN", "test-bot-api-token")
os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test-telegram-bot-token")
os.environ.setdefault("TELEGRAM_BOT_USERNAME", "test_bot")
os.environ.setdefault("DB_NAME", "openscience_test")
os.environ.setdefault("DB_USER", "openscience_test")
os.environ.setdefault("DB_PASSWORD", "test-db-password")
os.environ.setdefault("DB_HOST", "localhost")
os.environ.setdefault("DB_PORT", "5432")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.views import UpdateView  # noqa: E402

PRIVATE_FAILURE = (
    "postgres://user:supersecret@db/private /home/amirali/private/secret.file"
)
PRIVATE_LOG_MARKERS = (
    "supersecret",
    "postgres://user",
    "/home/",
    "/home/amirali",
    "private/secret.file",
    "RuntimeError",
    "Traceback",
    "JSON parse error",
    "Expecting value",
    "ParseError",
)


def _post_updates(factory, data, *, content_type=None):
    headers = {
        "HTTP_AUTHORIZATION": f"Bearer {os.environ['BOT_API_TOKEN']}",
        "HTTP_X_TELEGRAM_SENDER_ID": "810001",
    }
    if content_type is not None:
        return factory.post(
            "/private/v1/updates/", data=data, content_type=content_type, **headers
        )
    return factory.post("/private/v1/updates/", data=data, format="json", **headers)


def _rendered_body(response):
    response.render()
    return response.content.decode()


def _assert_sanitized(response, caplog):
    body = _rendered_body(response)
    logs = "\n".join(record.getMessage() for record in caplog.records)
    for text in (body, logs, json.dumps(response.data)):
        for marker in PRIVATE_LOG_MARKERS:
            assert marker not in text, f"leaked {marker!r} in {text!r}"
        assert os.environ["BOT_API_TOKEN"] not in text


def test_malformed_requests_and_unexpected_failures_return_stable_sanitized_errors(
    monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    factory = APIRequestFactory()
    view = UpdateView.as_view()

    def fail_customer_resolution(*args, **kwargs):
        raise RuntimeError(PRIVATE_FAILURE)

    monkeypatch.setattr("access.views.resolve_customer", fail_customer_resolution)
    caplog.clear()

    unexpected = view(_post_updates(factory, {"display_name": "مشتری"}))
    assert unexpected.status_code == 503
    assert unexpected.data == {
        "reason": "temporary_failure",
        "action": "retry_with_same_request",
    }
    _assert_sanitized(unexpected, caplog)

    monkeypatch.undo()
    caplog.clear()

    malformed = view(_post_updates(factory, "{not json", content_type="application/json"))
    assert malformed.status_code == 400
    assert malformed.data == {
        "reason": "invalid_request_body",
        "action": "submit_valid_json_body",
    }
    _assert_sanitized(malformed, caplog)
