from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_launch_checklist_and_deployment_guide_cover_isolated_workflow_evidence():
    checklist = (ROOT / "LAUNCH_CHECKLIST.md").read_text(encoding="utf-8")
    for text in (
        "manage.py preflight",
        "manage.py launch_workflows",
        "OPENSCIENCE_ENV=test",
        "DEPLOYMENT_VERSION",
        "mixed_decline_refund",
        "paid_delivery_membership",
        "free_revision_delivery",
        "425",
        "100",
        "325",
        "96",
        "Final Payment",
        "Revision",
        "--check",
        "--evidence",
        "tokens",
        "personal details",
        "document contents",
        "production resources",
        "rerun",
    ):
        assert text in checklist
    guide = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
    for text in (
        "manage.py launch_workflows",
        "OPENSCIENCE_ENV=test",
        "DEPLOYMENT_VERSION",
        "mixed_decline_refund",
        "paid_delivery_membership",
        "free_revision_delivery",
        "--check",
        "--evidence",
        "production resources",
        "redacted",
        "rerun",
    ):
        assert text in guide
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    assert "DEPLOYMENT_VERSION:" in compose
    assert "DEPLOYMENT_VERSION=" in (
        ROOT / "deploy" / "test.env.example"
    ).read_text(encoding="utf-8")
    assert "DEPLOYMENT_VERSION=" in (
        ROOT / "deploy" / "production.env.example"
    ).read_text(encoding="utf-8")
