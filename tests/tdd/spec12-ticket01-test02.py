import os
import re
import subprocess
import sys
from pathlib import Path

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.test import Client  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def _service_blocks(compose: str) -> dict[str, str]:
    services = compose.split("\nservices:\n", 1)[1].split("\nvolumes:\n", 1)[0]
    return {
        match.group(1): match.group(2)
        for match in re.finditer(
            r"^  ([a-z0-9_-]+):\n((?:    .*\n|\n)*)", services, re.MULTILINE
        )
    }


def test_compose_starts_the_full_stack_and_isolates_the_poller():
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    blocks = _service_blocks(compose)
    assert set(blocks) == {
        "caddy",
        "django",
        "poller",
        "dispatcher",
        "worker",
        "postgres",
        "valkey",
    }
    assert len(re.findall(r"^  poller:\s*$", compose, re.MULTILINE)) == 1
    assert "replicas:" not in compose
    assert "python -m bot.main" in blocks["poller"]
    assert "dispatch_outbox" in blocks["dispatcher"]
    assert "celery -A outbox.tasks worker" in blocks["worker"]
    assert "manage.py migrate" in blocks["django"]
    assert "caddy:2" in blocks["caddy"]
    assert "postgres" in blocks["postgres"]
    assert "valkey" in blocks["valkey"]

    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "uv sync --frozen --no-dev" in dockerfile
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    dependencies = pyproject.split("[dependency-groups]", 1)[0]
    assert re.search(r'"aiogram', dependencies)

    poller = blocks["poller"]
    assert "TELEGRAM_BOT_TOKEN" in poller
    assert "BOT_API_TOKEN" in poller
    assert "BOT_API_BASE_URL" in poller
    assert not re.search(r"BOT_API_TOKEN:\s*\$\{TELEGRAM_BOT_TOKEN", compose)
    assert "DB_" not in poller
    assert "PRIVATE_DOCUMENT" not in poller
    assert "private_documents" not in poller
    assert "postgres" not in poller
    assert "valkey" not in poller

    for name in ("caddy", "dispatcher", "postgres", "valkey"):
        assert "TELEGRAM_BOT_TOKEN" not in blocks[name], name
    for name in ("caddy", "dispatcher", "postgres", "valkey"):
        assert "BOT_API_TOKEN" not in blocks[name], name

    env = os.environ.copy()
    env.pop("BOT_API_TOKEN", None)
    env.pop("TELEGRAM_BOT_TOKEN", None)
    env.update(
        {
            "SECRET_KEY": "test-secret-key",
            "TELEGRAM_BOT_USERNAME": "test_bot",
            "DB_NAME": "openscience_test",
            "DB_USER": "openscience_test",
            "DB_PASSWORD": "test-db-password",
            "DB_HOST": "localhost",
            "DB_PORT": "5432",
        }
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import openscience.settings as s; "
            "print(repr(s.BOT_API_TOKEN), repr(s.TELEGRAM_BOT_TOKEN))",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "'' ''"

    client = Client()
    rejected = client.post(
        "/private/v1/updates/",
        data="{}",
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer invalid-credential",
    )
    assert rejected.status_code == 401
