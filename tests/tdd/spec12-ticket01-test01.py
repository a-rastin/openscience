import os
import re
from pathlib import Path

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.test import Client  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def test_fresh_deployment_exposes_only_dashboard_and_static_assets_over_https():
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    assert re.search(r"^services:\s*$", compose, re.MULTILINE)
    for service in (
        "caddy",
        "django",
        "poller",
        "dispatcher",
        "worker",
        "postgres",
        "valkey",
    ):
        assert re.search(rf"^  {service}:\s*$", compose, re.MULTILINE), service

    service_blocks = {}
    for match in re.finditer(
        r"^  ([a-z0-9_-]+):\n((?:    .*\n|\n)*)", compose, re.MULTILINE
    ):
        service_blocks[match.group(1)] = match.group(2)
    for name, block in service_blocks.items():
        if name == "caddy":
            assert "ports:" in block
            assert "443:443" in block
        else:
            assert "ports:" not in block, name

    caddyfile = (ROOT / "Caddyfile").read_text(encoding="utf-8")
    assert re.search(r"handle\s+/\s*\{", caddyfile) is None
    assert re.search(r"handle\s*\{\s*respond\s+404\s*\}", caddyfile)
    assert "file_server" not in caddyfile
    assert "/private" not in caddyfile

    client = Client()
    static = client.get("/static/admin/css/base.css")
    assert static.status_code == 200
    private = client.post(
        "/private/v1/updates/",
        data="{}",
        content_type="application/json",
    )
    assert private.status_code == 401
