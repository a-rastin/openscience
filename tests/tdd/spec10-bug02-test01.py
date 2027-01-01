import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import (  # noqa: E402
    DeliverySend,
    FileReference,
    IntakeAnswer,
    IntakeDraft,
    Order,
    TitleEditPrompt,
)
from outbox import clock  # noqa: E402
from revisions.models import Revision, RevisionPrompt  # noqa: E402
from wallet.models import WalletRedemptionPrompt  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{reference}",
        purpose="archive",
        available=True,
        version=order.version,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=archive,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        message_id=721,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key):
    view = UpdateView.as_view()
    request = factory.post(
        "/private/v1/updates/",
        data={
            "display_name": f"مشتری {sender_id}",
            "chat_type": "private",
            **body,
        },
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {os.environ['BOT_API_TOKEN']}",
        HTTP_X_TELEGRAM_SENDER_ID=str(sender_id),
        HTTP_IDEMPOTENCY_KEY=retry_key,
    )
    return view(request)


@pytest.mark.django_db
def test_returning_from_revision_prompt_routes_next_answer_to_new_intake(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(103201)
    order = make_delivered_order(customer, "revision-exit-intake-103201")
    factory = APIRequestFactory()

    prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-bug02-revision-start",
    )
    assert prompt.status_code == 200, prompt.data
    assert prompt.data["view"] == "revision_prompt"
    assert RevisionPrompt.objects.filter(customer=customer).exists()
    back_action = next(
        button["action"]
        for button in prompt.data["buttons"]
        if button["text"] == "بازگشت به سفارش"
    )
    assert back_action == f"order:{order.reference}"

    back = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": back_action},
        "spec10-bug02-back-to-order",
    )
    assert back.status_code == 200, back.data
    assert back.data["view"] == "order_detail"
    assert not RevisionPrompt.objects.filter(customer=customer).exists()

    started = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "intake:start:thesis_proposal"},
        "spec10-bug02-intake-start",
    )
    assert started.status_code == 200, started.data
    assert started.data["view"] == "intake"
    assert started.data["question"]["step"] == "university"

    answered = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "دانشگاه تهران"},
        "spec10-bug02-intake-answer",
    )
    assert answered.status_code == 200, answered.data
    assert answered.data.get("view") != "revision_submitted"
    assert Revision.objects.filter(order=order).count() == 0
    draft = IntakeDraft.objects.get(customer=customer, status="active")
    assert draft.order.reference != order.reference
    assert draft.order.offering == "thesis_proposal"
    assert (
        IntakeAnswer.objects.get(draft=draft, field="university").value
        == "دانشگاه تهران"
    )
    assert draft.current_step == "degree"


@pytest.mark.django_db
def test_entering_another_workflow_clears_competing_prompts(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(103202)
    revision_order = make_delivered_order(
        customer, "revision-competing-103202"
    )
    title_order = Order.objects.create(
        customer=customer,
        reference="title-competing-103202",
        title="عنوان قبلی",
        offering="thesis_proposal",
        state="intake",
        version=1,
    )
    factory = APIRequestFactory()

    post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:start:{revision_order.reference}",
        },
        "spec10-bug02-compete-revision",
    )
    assert RevisionPrompt.objects.filter(customer=customer).exists()

    title_prompt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"edit_title:{title_order.reference}:1",
        },
        "spec10-bug02-compete-title",
    )
    assert title_prompt.status_code == 200, title_prompt.data
    assert TitleEditPrompt.objects.filter(customer=customer).exists()
    assert not RevisionPrompt.objects.filter(customer=customer).exists()

    edited = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "عنوان تازه"},
        "spec10-bug02-compete-title-answer",
    )
    assert edited.status_code == 200, edited.data
    title_order.refresh_from_db()
    assert title_order.title == "عنوان تازه"
    assert not Revision.objects.filter(order=revision_order).exists()

    post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"edit_title:{title_order.reference}:2",
        },
        "spec10-bug02-compete-title-again",
    )
    assert TitleEditPrompt.objects.filter(customer=customer).exists()
    wallet_prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "wallet:redeem"},
        "spec10-bug02-compete-wallet",
    )
    assert wallet_prompt.status_code == 200, wallet_prompt.data
    assert WalletRedemptionPrompt.objects.filter(customer=customer).exists()
    assert not TitleEditPrompt.objects.filter(customer=customer).exists()

    revision_prompt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:start:{revision_order.reference}",
        },
        "spec10-bug02-compete-revision-again",
    )
    assert revision_prompt.status_code == 200, revision_prompt.data
    assert RevisionPrompt.objects.filter(customer=customer).exists()
    assert not WalletRedemptionPrompt.objects.filter(
        customer=customer
    ).exists()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "متن اصلاحیه"},
        "spec10-bug02-compete-revision-answer",
    )
    assert submitted.status_code == 200, submitted.data
    assert submitted.data["view"] == "revision_submitted"
    assert Revision.objects.filter(order=revision_order).count() == 1
    title_order.refresh_from_db()
    assert title_order.title == "عنوان تازه"


@pytest.mark.django_db
def test_replay_after_leaving_prompt_still_replays_without_consuming_intake(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(103203)
    order = make_delivered_order(customer, "revision-replay-103203")
    factory = APIRequestFactory()

    post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-bug02-replay-prompt",
    )
    submitted = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه اصلی"},
        "spec10-bug02-replay-submit",
    )
    assert submitted.status_code == 200, submitted.data
    assert submitted.data["view"] == "revision_submitted"

    post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{order.reference}"},
        "spec10-bug02-replay-order",
    )
    post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "intake:start:thesis_proposal"},
        "spec10-bug02-replay-intake",
    )
    draft = IntakeDraft.objects.get(customer=customer, status="active")

    replay = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه اصلی"},
        "spec10-bug02-replay-submit",
    )
    assert replay.status_code == 200, replay.data
    assert replay.data["view"] == "revision_submitted"
    assert replay.data["reference"] == submitted.data["reference"]
    assert Revision.objects.filter(order=order).count() == 1
    assert not IntakeAnswer.objects.filter(draft=draft).exists()

    answer = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "دانشگاه تهران"},
        "spec10-bug02-replay-intake-answer",
    )
    assert answer.status_code == 200, answer.data
    assert (
        IntakeAnswer.objects.get(draft=draft, field="university").value
        == "دانشگاه تهران"
    )
