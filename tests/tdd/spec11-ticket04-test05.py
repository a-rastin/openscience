import datetime
import hashlib
import io
import json
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.files.uploadedfile import SimpleUploadedFile  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision, RevisionVersion  # noqa: E402

SUBMIT_AT = datetime.datetime(2027, 1, 1, 9, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
DUE_AT = datetime.datetime(2027, 1, 5, 10, 0, tzinfo=datetime.UTC)
DEADLINE = "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0"
CURRENT_TEXT = "Current amendment text 110405"
OLD_TEXT = "Earlier amendment text 110405"


def make_zip(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries:
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def make_docx():
    return make_zip(
        [
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document/>"),
        ]
    )


def paper_archive(label=b"MAIN"):
    return make_zip(
        [
            (
                "main.pdf",
                b"%PDF-1.4\n"
                + label
                + b"\n%%EOF\n",
            ),
            ("main.docx", make_docx()),
        ]
    )


@pytest.mark.django_db
def test_latest_revision_confirmation_deadline_revised_upload_and_audit_are_connected_from_order_detail(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True)
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="manager-110405",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110405, display_name="Revision Customer 110405"
    )
    client = Client()
    client.force_login(manager)

    order = Order.objects.create(
        customer=customer,
        reference="revision-detail-110405",
        title="Revision detail title 110405",
        researcher_name="Researcher",
        state="delivered",
        offering="paper",
        version=2,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="paid"
    )
    original_bytes = paper_archive(b"ORIGINAL-110405")
    original_path = root / "original-110405"
    original_path.write_bytes(original_bytes)
    original = FileReference.objects.create(
        order=order,
        reference="original-110405",
        purpose="archive",
        available=True,
        storage_path=str(original_path),
        checksum=hashlib.sha256(original_bytes).hexdigest(),
        size=len(original_bytes),
        version=2,
    )
    Revision.objects.create(
        order=order,
        reference="rev-earlier-110405",
        fee=350,
        status="delivered",
        eligibility="paid",
        version=1,
        submitted_at=SUBMIT_AT,
        fee_settled_at=SUBMIT_AT,
        confirmed_at=SUBMIT_AT,
        due_at=SUBMIT_AT + datetime.timedelta(hours=96),
        request_text=OLD_TEXT,
    )
    revision = Revision.objects.create(
        order=order,
        reference="rev-latest-110405",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=2,
        submitted_at=SUBMIT_AT,
        request_text=CURRENT_TEXT,
    )
    RevisionVersion.objects.create(
        revision=revision,
        version=1,
        request_text=OLD_TEXT,
        submitted_at=SUBMIT_AT,
    )
    RevisionVersion.objects.create(
        revision=revision,
        version=2,
        request_text=CURRENT_TEXT,
        submitted_at=SUBMIT_AT,
    )
    detail_url = reverse("admin:orders_order_change", args=[order.pk])
    change_url = reverse(
        "admin:revisions_revision_change", args=[revision.pk]
    )
    confirm_url = reverse(
        "admin:revisions_revision_confirm", args=[revision.pk]
    )
    ready_url = reverse(
        "admin:revisions_revision_mark_ready", args=[revision.pk]
    )

    detail = client.get(detail_url, secure=True)
    assert detail.status_code == 200
    detail_html = detail.content.decode()
    assert "rev-latest-110405" in detail_html
    assert "rev-earlier-110405" not in detail_html
    assert "Free · 0 Stars" in detail_html
    assert f'href="{change_url}"' in detail_html
    assert f'href="{confirm_url}"' in detail_html
    assert f'href="{ready_url}"' not in detail_html

    revision_change = client.get(change_url, secure=True)
    assert revision_change.status_code == 200
    assert f'href="{detail_url}"' in revision_change.content.decode()

    confirm_page = client.get(confirm_url, secure=True)
    assert confirm_page.status_code == 200
    confirm_html = confirm_page.content.decode()
    assert CURRENT_TEXT in confirm_html
    assert OLD_TEXT in confirm_html
    assert "Free" in confirm_html
    assert 'name="expected_version" value="2"' in confirm_html
    stale = client.post(
        confirm_url,
        {
            "expected_version": "1",
            "correlation_key": "revision-stale-confirm-110405",
        },
        secure=True,
    )
    assert stale.status_code == 409
    assert "Latest version is 2" in stale.content.decode()
    assert not ManagerAction.objects.filter(
        correlation_key="revision-stale-confirm-110405"
    ).exists()

    now["value"] = CONFIRM_AT
    confirmed = client.post(
        confirm_url,
        {
            "expected_version": "2",
            "correlation_key": "revision-confirm-110405",
            "reason": "Reviewed amendment",
        },
        secure=True,
    )
    assert confirmed.status_code == 302
    revision.refresh_from_db()
    order.refresh_from_db()
    assert revision.status == "confirmed"
    assert revision.confirmed_at == CONFIRM_AT
    assert revision.due_at == DUE_AT
    assert revision.due_at - revision.confirmed_at == datetime.timedelta(hours=96)
    assert order.revision_due_at == DUE_AT
    confirmed_detail = client.get(detail_url, secure=True)
    confirmed_html = confirmed_detail.content.decode()
    assert "Revision deadline" in confirmed_html
    assert DEADLINE in confirmed_html
    assert f'href="{ready_url}"' in confirmed_html

    unpaid_order = Order.objects.create(
        customer=customer,
        reference="revision-unpaid-110405",
        title="Unpaid revision title 110405",
        researcher_name="Researcher",
        state="delivered",
        offering="paper",
        version=2,
        intake_completed=True,
    )
    unpaid_quote = Quote.objects.create(
        order=unpaid_order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=unpaid_quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=unpaid_quote, kind="final_payment", amount=200, status="paid"
    )
    unpaid_revision = Revision.objects.create(
        order=unpaid_order,
        reference="rev-unpaid-110405",
        fee=350,
        status="awaiting_fee",
        eligibility="paid",
        version=1,
        submitted_at=SUBMIT_AT,
        request_text="Paid revision text 110405",
    )
    unpaid_detail = client.get(
        reverse("admin:orders_order_change", args=[unpaid_order.pk]),
        secure=True,
    )
    unpaid_html = unpaid_detail.content.decode()
    assert "rev-unpaid-110405" in unpaid_html
    assert "350 Stars unpaid" in unpaid_html
    unpaid_confirm = reverse(
        "admin:revisions_revision_confirm", args=[unpaid_revision.pk]
    )
    assert f'href="{unpaid_confirm}"' in unpaid_html
    unpaid_result = client.post(
        unpaid_confirm,
        {
            "expected_version": "1",
            "correlation_key": "revision-unpaid-confirm-110405",
        },
        secure=True,
    )
    assert unpaid_result.status_code == 409
    assert "fee is not settled" in unpaid_result.content.decode()
    unpaid_revision.refresh_from_db()
    assert unpaid_revision.status == "awaiting_fee"
    assert unpaid_revision.confirmed_at is None
    assert unpaid_revision.due_at is None
    assert not ManagerAction.objects.filter(
        correlation_key="revision-unpaid-confirm-110405"
    ).exists()

    upload_url = reverse("admin:orders_order_upload_archive", args=[order.pk])
    upload_page = client.get(upload_url, secure=True)
    assert upload_page.status_code == 200
    upload_html = upload_page.content.decode()
    assert f'<option value="{revision.pk}">{revision.reference}</option>' in upload_html
    revised_bytes = paper_archive(b"REVISED-110405")
    uploaded = client.post(
        upload_url,
        {
            "expected_version": "2",
            "correlation_key": "revision-archive-110405",
            "revision_id": str(revision.pk),
            "reason": "Revised delivery",
            "archive": SimpleUploadedFile("revised.zip", revised_bytes),
        },
        secure=True,
    )
    assert uploaded.status_code == 302
    order.refresh_from_db()
    assert order.version == 3
    revised = FileReference.objects.get(
        order=order, revision=revision, purpose="archive"
    )
    assert revised.version == 3
    assert revised.checksum == hashlib.sha256(revised_bytes).hexdigest()
    original.refresh_from_db()
    assert original.available is True
    assert original.version == 2
    obligations = list(
        PaymentObligation.objects.filter(quote=quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    assert obligations == [
        ("deposit", 200, "paid"),
        ("final_payment", 200, "paid"),
    ]
    assert PaymentObligation.objects.filter(quote=quote).count() == 2

    ready_page = client.get(ready_url, secure=True)
    assert ready_page.status_code == 200
    assert 'name="expected_version" value="3"' in ready_page.content.decode()
    marked_ready = client.post(
        ready_url,
        {
            "expected_version": "3",
            "correlation_key": "revision-ready-110405",
            "reason": "Revised files complete",
        },
        secure=True,
    )
    assert marked_ready.status_code == 302
    revision.refresh_from_db()
    order.refresh_from_db()
    assert revision.status == "confirmed"
    assert order.state == "delivered"
    assert order.version == 3
    releases = OutboxWork.objects.filter(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v3",
    )
    assert releases.count() == 1
    assert releases.get().target_version == 3
    assert PaymentObligation.objects.filter(quote=quote).count() == 2

    confirm_action = ManagerAction.objects.get(
        correlation_key="revision-confirm-110405"
    )
    assert confirm_action.operation == "confirm_revision"
    assert confirm_action.target_type == "revision"
    assert confirm_action.target_id == str(revision.pk)
    archive_action = ManagerAction.objects.get(
        correlation_key="revision-archive-110405"
    )
    assert archive_action.operation == "register_delivery_archive"
    assert archive_action.target_type == "order"
    assert archive_action.target_id == str(order.pk)
    assert archive_action.after["revision_id"] == revision.pk
    ready_action = ManagerAction.objects.get(
        correlation_key="revision-ready-110405"
    )
    assert ready_action.operation == "mark_revision_ready"
    assert ready_action.target_type == "revision"
    assert ready_action.target_id == str(revision.pk)
    serialized = json.dumps(
        {
            "confirm": {
                "before": confirm_action.before,
                "after": confirm_action.after,
            },
            "archive": {
                "before": archive_action.before,
                "after": archive_action.after,
            },
            "ready": {
                "before": ready_action.before,
                "after": ready_action.after,
            },
        },
        ensure_ascii=False,
    )
    assert CURRENT_TEXT not in serialized
    assert str(revised.storage_path) not in serialized
    assert revised.checksum not in serialized
