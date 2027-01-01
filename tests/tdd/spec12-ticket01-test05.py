import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _service_blocks(compose: str) -> dict[str, str]:
    services = compose.split("\nservices:\n", 1)[1].split("\nvolumes:\n", 1)[0]
    return {
        match.group(1): match.group(2)
        for match in re.finditer(
            r"^  ([a-z0-9_-]+):\n((?:    .*\n|\n)*)", services, re.MULTILINE
        )
    }


def _read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        key, value = stripped.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def test_documented_commands_start_the_stack_and_persistent_volumes_survive_recreation():
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    blocks = _service_blocks(compose)
    document_root = "/var/lib/openscience/private-documents"
    assert "source: postgres_data" in blocks["postgres"]
    assert "target: /var/lib/postgresql/data" in blocks["postgres"]
    for name in ("django", "worker"):
        block = blocks[name]
        assert "source: private_documents" in block, name
        assert f"target: {document_root}" in block, name
        assert f"PRIVATE_DOCUMENT_ROOT: {document_root}" in block, name
    assert "volumes:" not in blocks["poller"]
    assert "volumes:" not in blocks["dispatcher"]
    assert "PRIVATE_DOCUMENT" not in blocks["poller"]

    required = set(re.findall(r"\$\{([A-Z0-9_]+):\?", compose))
    for path in (
        ROOT / "deploy" / "production.env.example",
        ROOT / "deploy" / "test.env.example",
    ):
        env = _read_env(path)
        assert required <= set(env), sorted(required - set(env))

    guide = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
    for text in (
        "docker compose --env-file deploy/test.env up -d --build",
        "docker compose --env-file deploy/production.env up -d --build",
        "--force-recreate",
        "postgres_data",
        "private_documents",
        "OPENSCIENCE_ENV",
        "BOT_API_TOKEN",
        "TELEGRAM_BOT_TOKEN",
        "Docker Compose",
        "https://",
        "/admin/",
        "/static/",
        "no public bot ingress",
    ):
        assert text in guide, text
    assert "down -v" not in guide
