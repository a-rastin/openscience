import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_caddy_exposes_only_the_dashboard_over_https():
    caddyfile = ROOT / "Caddyfile"
    assert caddyfile.exists()
    content = caddyfile.read_text(encoding="utf-8")
    assert "{$DASHBOARD_HOST" in content
    assert "reverse_proxy" in content
    assert re.search (
        r"handle\s+/admin/\*\s*\{\s*reverse_proxy\b", content
    ), content
    assert re.search(r"handle\s*\{\s*respond\s+404\s*\}", content), content
    assert "file_server" not in content
    assert "/private" not in content
    assert "PRIVATE_DOCUMENT_ROOT" not in content
