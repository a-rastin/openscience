import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        key, value = stripped.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def test_test_and_production_deployments_keep_isolated_configuration_and_secrets():
    production_path = ROOT / "deploy" / "production.env.example"
    test_path = ROOT / "deploy" / "test.env.example"
    production = _read_env(production_path)
    test = _read_env(test_path)

    assert production["OPENSCIENCE_ENV"] == "production"
    assert test["OPENSCIENCE_ENV"] == "test"
    for key in (
        "COMPOSE_PROJECT_NAME",
        "SECRET_KEY",
        "BOT_API_TOKEN",
        "TELEGRAM_BOT_TOKEN",
        "PUBLIC_CHANNEL_ID",
        "PUBLIC_CHANNEL_JOIN_URL",
        "PRIVATE_CHANNEL_ID",
        "STAFF_CHANNEL_ID",
        "DB_NAME",
        "DB_USER",
        "DB_PASSWORD",
        "VALKEY_DB",
    ):
        assert key in production and key in test, key
        assert production[key] != test[key], key

    for key in (
        "SECRET_KEY",
        "BOT_API_TOKEN",
        "TELEGRAM_BOT_TOKEN",
        "DB_PASSWORD",
    ):
        assert "replace-with-production" in production[key]
        assert "synthetic" in test[key]
        assert "test" in test[key]
    assert test["DASHBOARD_HOST"].endswith(".invalid")
    assert test["SUPPORT_EMAIL"].endswith(".invalid")

    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    assert "openscience.environment: ${OPENSCIENCE_ENV" in compose
    assert "redis://valkey:6379/${VALKEY_DB" in compose
    for volume in ("postgres_data", "private_documents"):
        assert re.search(
            rf"^  {volume}:\n    name: \$\{{COMPOSE_PROJECT_NAME[^}}]+\}}_{volume}$",
            compose,
            re.MULTILINE,
        ), volume

    gitignore = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert ".env" in gitignore
    assert "deploy/*.env" in gitignore
    assert "!deploy/*.env.example" in gitignore

    dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    assert ".env" in dockerignore
    assert "deploy" in dockerignore
    assert ".git" in dockerignore
    assert "tests" in dockerignore
