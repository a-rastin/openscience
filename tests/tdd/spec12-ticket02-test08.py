from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_deployment_guide_covers_preflight_manager_setup_catalog_initialization_and_redeployment():
    guide = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
    for text in (
        "manage.py preflight",
        "manage.py seed_catalog",
        "manage.py manager_mfa",
        "PRIVATE_CHANNEL_ACCESS_REVIEW",
        "authorized staff",
        "administrator",
        "SUPPORT_TELEGRAM_CONTACT",
        "SUPPORT_EMAIL",
        "/paysupport",
        "700",
        "710",
        "no duplicate catalog rows",
        "one active receiver",
        "corrective action",
        "withheld",
        "redeploy",
    ):
        assert text in guide, text
