import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _import_settings(username: str) -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "SECRET_KEY": "test-secret-key",
        "BOT_API_TOKEN": "test-bot-api-token",
        "TELEGRAM_BOT_TOKEN": "test-telegram-bot-token",
        "TELEGRAM_BOT_USERNAME": username,
        "DB_NAME": "openscience_test",
        "DB_USER": "openscience_test",
        "DB_PASSWORD": "test-db-password",
        "DB_HOST": "localhost",
        "DB_PORT": "5432",
    }
    return subprocess.run(
        [sys.executable, "-c", "import openscience.settings"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
    )


def test_configured_bot_username_is_validated():
    for username in ("", "@openscience_bot", "short", "bad name", "has-dash", "a" * 33):
        result = _import_settings(username)
        assert result.returncode != 0, username
        assert "TELEGRAM_BOT_USERNAME" in result.stderr

    valid = _import_settings("openscience_harness_bot")
    assert valid.returncode == 0, valid.stderr
