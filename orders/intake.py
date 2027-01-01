import hashlib
import secrets

from django.db import IntegrityError, transaction
from django.utils import timezone

from access.conversation import clear_conversation_prompts
from access.models import (
    DEFAULT_SYNTHETIC_DATA_TERMS,
    Configuration,
    Customer,
    MutationRetry,
)
from catalog.models import Degree, Offering
from orders.documents import DocumentError, register_telegram_document
from orders.models import (
    FileReference,
    IntakeAnswer,
    IntakeDiscountAttempt,
    IntakeDraft,
    Order,
    SyntheticDataConsent,
)
from wallet import redemption

UNIVERSITY_PROMPTS = {
    "thesis_proposal": "نام دانشگاه محل تحصیل خود را وارد کنید",
    "research_proposal": "نام دانشگاه محل انجام مطالعه را وارد کنید",
    "thesis": "نام دانشگاه محل تحصیل خود را وارد کنید",
}

STUDY_TYPES = [
    ("observational", "مشاهده‌ای"),
    ("case_report", "گزارش مورد (Case Report)"),
    ("case_series", "مجموعه موارد (Case Series)"),
    ("cross_sectional", "مقطعی (Cross-sectional)"),
    ("case_control", "مورد-شاهدی (Case-control)"),
    ("cohort", "هم‌گروهی (Cohort)"),
    ("lab_preclinical", "آزمایشگاهی و پیش‌بالینی"),
    ("interventional", "مداخله‌ای"),
    ("review", "مروری"),
    ("unknown", "نوع مطالعه را نمی‌دانم"),
]

SOURCE_TYPES = [
    ("thesis", "پایان‌نامه"),
    ("research_project", "طرح تحقیقاتی"),
]

SOURCE_UPLOAD_PROMPTS = {
    "thesis": "فایل پایان‌نامه خود را بارگذاری کنید",
    "research_project": "فایل طرح تحقیقاتی خود را بارگذاری کنید",
}

OFFERING_STEPS = {
    "thesis_proposal": [
        "university",
        "degree",
        "major",
        "title",
        "study_type",
        "student",
        "supervisors",
        "advisors",
        "instructions",
        "discount_code",
    ],
    "research_proposal": [
        "university",
        "title",
        "study_type",
        "main_researcher",
        "other_researchers",
        "instructions",
        "discount_code",
    ],
    "proposal_editing": [
        "proposal",
        "comments",
        "instructions",
        "discount_code",
    ],
    "thesis": [
        "university",
        "degree",
        "major",
        "proposal",
        "findings",
        "findings_file",
    ],
    "thesis_editing": ["thesis", "comments", "instructions", "discount_code"],
    "paper": ["source_type", "source", "instructions", "discount_code"],
}

STEP_DEFS = {
    "university": {"kind": "text"},
    "degree": {"kind": "choice", "options": "degrees", "prompt": "مقطع تحصیلی خود را انتخاب کنید"},
    "major": {"kind": "text", "prompt": "نام رشته تحصیلی خود را وارد کنید"},
    "title": {"kind": "text", "prompt": "عنوان پروپوزال خود را وارد کنید"},
    "study_type": {
        "kind": "choice",
        "prompt": "نوع مطالعه خود را انتخاب کنید",
        "options": "study_types",
    },
    "student": {"kind": "text", "prompt": "نام و نام خانوادگی دانشجو را وارد کنید"},
    "supervisors": {"kind": "text", "prompt": "نام استاد(ان) راهنما خود را وارد کنید"},
    "advisors": {
        "kind": "text",
        "prompt": "نام استاد(ان) مشاور خود را وارد کنید",
        "optional": True,
    },
    "main_researcher": {
        "kind": "text",
        "prompt": "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
    },
    "other_researchers": {
        "kind": "text",
        "prompt": "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
        "optional": True,
    },
    "proposal": {"kind": "file", "prompt": "فایل پروپوزال خود را بارگذاری کنید"},
    "findings": {
        "kind": "choice",
        "prompt": "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
        "options": "yes_no",
    },
    "findings_file": {
        "kind": "file",
        "prompt": "فایل فصل یافته‌ها را ارسال کنید.",
    },
    "data": {
        "kind": "choice",
        "prompt": "آیا داده‌های مطالعه شما آماده می‌باشد؟",
        "options": "yes_no",
    },
    "data_file": {
        "kind": "file",
        "prompt": "داده‌های مطالعه را ارسال کنید.",
    },
    "consent": {
        "kind": "consent",
        "prompt": "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
        "options": "consent",
    },
    "thesis": {"kind": "file", "prompt": "فایل پایان‌نامه خود را بارگذاری کنید"},
    "comments": {
        "kind": "comments",
        "prompt": "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
    },
    "source_type": {
        "kind": "choice",
        "prompt": "منبع مقاله خود را انتخاب کنید",
        "options": "source_types",
    },
    "source": {
        "kind": "file",
        "prompt": "فایل پایان‌نامه یا طرح تحقیقاتی خود را بارگذاری کنید",
    },
    "instructions": {
        "kind": "text",
        "prompt": "توضیحات اضافه خود را وارد کنید",
        "optional": True,
    },
    "discount_code": {
        "kind": "text",
        "prompt": "کد تخفیف خود را وارد کنید",
        "optional": True,
    },
}


class IntakeNotFound(Exception):
    pass


class InvalidOffering(Exception):
    pass


class IntakeRetryConflict(Exception):
    pass


class IntakeInProgress(Exception):
    def __init__(self, state):
        self.state = state


class InvalidAnswer(Exception):
    def __init__(self, state, reason="invalid_answer"):
        self.state = state
        self.reason = reason


class IntakeStale(Exception):
    def __init__(self, state):
        self.state = state


class IntakeStepMismatch(Exception):
    def __init__(self, state):
        self.state = state


PROMPT_OVERRIDES = {
    ("research_proposal", "title"): "عنوان طرح تحقیقاتی را وارد کنید",
}


def synthetic_data_terms():
    configuration = Configuration.objects.filter(pk=1).first()
    if configuration is None:
        return DEFAULT_SYNTHETIC_DATA_TERMS, 1
    wording = (
        configuration.synthetic_data_terms or DEFAULT_SYNTHETIC_DATA_TERMS
    )
    return wording, configuration.synthetic_data_terms_version


def _question(draft):
    definition = STEP_DEFS[draft.current_step]
    prompt = PROMPT_OVERRIDES.get(
        (draft.offering, draft.current_step)
    ) or definition.get("prompt") or UNIVERSITY_PROMPTS.get(
        draft.offering, "نام دانشگاه محل تحصیل خود را وارد کنید"
    )
    if draft.current_step == "source":
        source_type = draft.answers.filter(field="source_type").first()
        if source_type is not None:
            prompt = SOURCE_UPLOAD_PROMPTS.get(source_type.value, prompt)
    question = {
        "step": draft.current_step,
        "kind": definition["kind"],
        "prompt": prompt,
        "required": not definition.get("optional", False),
    }
    options = None
    if definition.get("options") == "degrees":
        options = [
            {"value": degree.key, "label": degree.title}
            for degree in Degree.objects.order_by("position", "id")
        ]
    elif definition.get("options") == "study_types":
        options = [
            {"value": key, "label": label} for key, label in STUDY_TYPES
        ]
    elif definition.get("options") == "source_types":
        options = [
            {"value": key, "label": label} for key, label in SOURCE_TYPES
        ]
    elif definition.get("options") == "yes_no":
        options = [
            {"value": "yes", "label": "بله"},
            {"value": "no", "label": "خیر"},
        ]
    elif definition.get("options") == "consent":
        options = [{"value": "yes", "label": "بله"}]
        wording, version = synthetic_data_terms()
        question["terms"] = wording
        question["terms_version"] = version
    if options is not None:
        question["options"] = options
    return question


def intake_view(draft):
    question = _question(draft)
    answers = {
        answer.field: answer.value
        for answer in draft.answers.order_by("field")
    }
    message = question["prompt"]
    if draft.current_step == "consent":
        message = f"{question['terms']}\n\n{question['prompt']}"
    buttons = []
    for option in question.get("options", []):
        action = (
            f"intake:answer:{draft.reference}:{draft.current_step}:"
            f"{draft.version}:{option['value']}"
        )
        if draft.current_step == "consent" and option["value"] == "yes":
            action = f"{action}:{question['terms_version']}"
        buttons.append({"text": option["label"], "action": action})
    if not question["required"]:
        buttons.append(
            {
                "text": "رد کردن",
                "action": (
                    f"intake:answer:{draft.reference}:{draft.current_step}:"
                    f"{draft.version}"
                ),
            }
        )
    buttons.append(
        {
            "text": "انصراف از فرم",
            "action": f"intake:discard:{draft.reference}:{draft.version}",
        }
    )
    return {
        "view": "intake",
        "message": message,
        "draft": {
            "reference": draft.reference,
            "offering": draft.offering,
            "step": draft.current_step,
            "version": draft.version,
            "answers": answers,
        },
        "question": question,
        "buttons": buttons,
    }


def _lock_customer(customer):
    return Customer.objects.select_for_update().get(pk=customer.pk)


def _existing_retry(customer, action, retry_key, mutation_input):
    existing = MutationRetry.objects.filter(
        customer=customer, action=action, retry_key=retry_key
    ).first()
    if existing is None:
        return None
    if existing.input != mutation_input:
        raise IntakeRetryConflict()
    return existing.result


def start_intake(customer, offering_key, *, retry_key):
    mutation_input = {"offering": offering_key}
    with transaction.atomic():
        _lock_customer(customer)
        replayed = _existing_retry(
            customer, "intake_start", retry_key, mutation_input
        )
        if replayed is not None:
            return replayed
        offering = Offering.objects.filter(key=offering_key).first()
        if offering is None or offering_key not in OFFERING_STEPS:
            raise InvalidOffering()
        clear_conversation_prompts(customer)
        active = (
            IntakeDraft.objects.select_for_update()
            .filter(customer=customer, status="active")
            .first()
        )
        if active is not None:
            if active.offering != offering_key:
                raise IntakeInProgress(intake_view(active))
            result = intake_view(active)
        else:
            reference = secrets.token_urlsafe(12)
            order = Order.objects.create(
                customer=customer,
                reference=reference,
                title="",
                offering=offering_key,
                state="intake",
            )
            draft = IntakeDraft.objects.create(
                customer=customer,
                order=order,
                reference=reference,
                offering=offering_key,
                current_step=OFFERING_STEPS[offering_key][0],
                version=1,
                status="active",
            )
            result = intake_view(draft)
        MutationRetry.objects.create(
            customer=customer,
            action="intake_start",
            retry_key=retry_key,
            input=mutation_input,
            result=result,
            result_status=200,
            pending_work_ids=[],
        )
        return result


@transaction.atomic
def resume_intake(customer, reference):
    _lock_customer(customer)
    draft = (
        IntakeDraft.objects.select_related("order")
        .filter(reference=reference, customer=customer)
        .first()
    )
    if draft is None or draft.status == "discarded":
        raise IntakeNotFound()
    clear_conversation_prompts(customer)
    if draft.status == "active":
        return intake_view(draft)
    if draft.status != "completed":
        raise IntakeNotFound()
    from quotes import services as quotes_services

    offer = draft.order.price_offers.order_by("-id").first()
    if offer is not None:
        result = quotes_services.price_offer_view(customer, offer.reference)
    else:
        draft.order = Order.objects.select_for_update().get(pk=draft.order_id)
        missing_step = intake_missing_step(draft, lock_files=True)
        if missing_step is not None:
            active = IntakeDraft.objects.filter(
                customer=customer, status="active"
            ).first()
            if active is not None:
                raise IntakeInProgress(intake_view(active))
            draft.status = "active"
            draft.current_step = missing_step
            draft.version += 1
            draft.save(update_fields=["status", "current_step", "version"])
            draft.order.intake_completed = False
            draft.order.save(update_fields=["intake_completed"])
            return intake_view(draft)
        result = quotes_services.present_price_offer(
            customer, draft.reference
        )
    result = dict(result)
    result["message"] = (
        f"فرم سفارش تکمیل شد.\n\n{result['message']}"
    )
    result["draft"] = {
        "reference": draft.reference,
        "offering": draft.offering,
        "step": draft.current_step,
        "version": draft.version,
        "answers": {
            item.field: item.value
            for item in draft.answers.order_by("field")
        },
    }
    return result


def _next_step(draft, step, value=None):
    if draft.offering == "thesis":
        if step == "findings":
            return "findings_file" if value == "yes" else "data"
        if step == "findings_file":
            return None
        if step == "data":
            return "data_file" if value == "yes" else "consent"
        if step == "data_file":
            return None
        if step == "consent":
            return None
    steps = OFFERING_STEPS[draft.offering]
    position = steps.index(step)
    if position + 1 < len(steps):
        return steps[position + 1]
    return None


def intake_missing_step(draft, *, lock_files=False):
    order = draft.order
    steps = OFFERING_STEPS.get(order.offering)
    if steps is None:
        return draft.current_step
    answers = dict(draft.answers.values_list("field", "value"))
    files = FileReference.objects.filter(order=order, available=True)
    if lock_files:
        files = files.select_for_update()

    def has_text(value):
        return isinstance(value, str) and bool(value.strip())

    def has_file(value, purpose):
        return has_text(value) and files.filter(
            reference=value.strip(), purpose=purpose
        ).exists()

    def valid(step, value):
        kind = STEP_DEFS[step]["kind"]
        if kind == "file":
            return has_file(value, step)
        if kind == "comments":
            return has_text(value) or has_file(answers.get("comments_file"), step)
        if kind == "consent":
            return value == "yes" and SyntheticDataConsent.objects.filter(
                order=order, customer_id=order.customer_id
            ).exists()
        if kind == "text":
            return has_text(value)
        if step in {"findings", "data"}:
            return value in ("yes", "no")
        if step == "source_type":
            return any(value == key for key, _ in SOURCE_TYPES)
        try:
            choice = _validate_answer(draft, step, value)
        except ValueError:
            return False
        return step != "degree" or choice.pk == order.degree_id

    step = steps[0]
    while step is not None and not STEP_DEFS[step].get("optional"):
        value = answers.get(step)
        if not valid(step, value):
            return step
        step = _next_step(draft, step, value)
    return None


def _validate_answer(draft, step, answer, file_reference=None):
    definition = STEP_DEFS[step]
    kind = definition["kind"]
    if kind == "file":
        reference = file_reference if file_reference is not None else answer
        if not isinstance(reference, str) or not reference.strip():
            raise ValueError("missing file reference")
        reference = reference.strip()
        if not FileReference.objects.filter(
            reference=reference,
            order=draft.order,
            purpose=step,
            available=True,
        ).exists():
            raise ValueError("invalid file reference")
        return reference
    if kind == "comments":
        parts = {}
        if answer is not None:
            if not isinstance(answer, str):
                raise ValueError("comments text must be a string")
            text = answer.strip()
            if text:
                parts["comments"] = text
        if file_reference not in (None, ""):
            if not isinstance(file_reference, str):
                raise ValueError("comments file reference must be a string")
            reference = file_reference.strip()
            if not FileReference.objects.filter(
                reference=reference,
                order=draft.order,
                purpose="comments",
                available=True,
            ).exists():
                raise ValueError("invalid comments file reference")
            parts["comments_file"] = reference
        if not parts:
            raise ValueError("missing comments")
        return parts
    if kind == "text":
        if step in {"instructions", "discount_code"} and file_reference not in (
            None,
            "",
        ):
            raise ValueError("optional answer must be text only")
        if answer is None or (isinstance(answer, str) and not answer.strip()):
            if definition.get("optional"):
                return ""
            raise ValueError("missing text answer")
        if not isinstance(answer, str):
            raise ValueError("text answer must be a string")
        value = answer.strip()
        if step == "instructions":
            if len(value.split()) > 500:
                raise ValueError("instructions are too long")
            return value
        if step == "discount_code":
            if len(value) > 255:
                raise ValueError("discount code is too long")
            return value
        if step == "main_researcher":
            limit = Order._meta.get_field("researcher_name").max_length
            if len(value) > limit:
                raise ValueError("researcher name is too long")
            return value
        if len(value) > 500:
            raise ValueError("text answer is too long")
        if step == "title" and len(value) > 255:
            raise ValueError("title is too long")
        return value
    if kind == "choice":
        if not isinstance(answer, str) or not answer.strip():
            raise ValueError("missing choice answer")
        value = answer.strip()
        if step == "degree":
            degree = (
                Degree.objects.filter(key=value).first()
                or Degree.objects.filter(title=value).first()
            )
            if degree is None:
                raise ValueError("unknown degree")
            return degree
        if step == "study_type":
            for key, label in STUDY_TYPES:
                if value in {key, label}:
                    return key
            raise ValueError("unknown study type")
        if step == "source_type":
            for key, label in SOURCE_TYPES:
                if value in {key, label}:
                    return key
            raise ValueError("unknown source type")
        if step in {"findings", "data"}:
            for key, label in (("yes", "بله"), ("no", "خیر")):
                if value in {key, label}:
                    return key
            raise ValueError("unknown yes/no choice")
        raise ValueError("unknown choice step")
    if kind == "consent":
        if not isinstance(answer, str):
            raise ValueError("missing consent answer")
        parts = answer.strip().split(":")
        if len(parts) != 2 or parts[0] not in {"yes", "بله"}:
            raise ValueError("consent requires an affirmative response")
        if not parts[1].isascii() or not parts[1].isdigit():
            raise ValueError("invalid consent terms version")
        displayed_version = int(parts[1])
        wording, current_version = synthetic_data_terms()
        if displayed_version != current_version:
            raise ValueError("stale consent terms")
        return wording, current_version
    raise ValueError("unsupported answer kind")


def retry_intake_discount(attempt):
    """Retry an attempt while holding its Customer and attempt row locks."""
    if attempt.outcome["status"] != "uncertain":
        return redemption.RedemptionOutcome(code=attempt.code, **attempt.outcome)

    outcome = redemption.redeem_discount_code(
        attempt.draft.customer, attempt.code, idempotency_key=attempt.idempotency_key
    )
    if outcome.status in {"confirmed", "rejected"}:
        attempt.outcome = {
            "status": outcome.status,
            "credit": outcome.credit,
            "message": outcome.message,
        }
        attempt.save(update_fields=["outcome"])
        return outcome
    return redemption.RedemptionOutcome(status="uncertain", code=attempt.code)


def _redeem_intake_discount(draft, code, idempotency_key):
    attempt = IntakeDiscountAttempt.objects.select_for_update().filter(
        idempotency_key=idempotency_key
    ).first()
    if attempt is not None:
        return retry_intake_discount(attempt)

    outcome = redemption.redeem_discount_code(
        draft.customer, code, idempotency_key=idempotency_key
    )
    if outcome.status == "uncertain":
        IntakeDiscountAttempt.objects.create(
            draft=draft,
            code=code,
            idempotency_key=idempotency_key,
            outcome={"status": "uncertain"},
        )
    return outcome


def answer_intake(
    customer,
    reference,
    step,
    version,
    answer,
    *,
    retry_key,
    file_reference=None,
    telegram_document=None,
):
    mutation_input = {
        "reference": reference,
        "step": step,
        "version": version,
        "answer": answer,
        "file_reference": file_reference,
    }
    if telegram_document is not None:
        mutation_input["telegram_document"] = telegram_document
    try:
        with transaction.atomic():
            _lock_customer(customer)
            replayed = _existing_retry(
                customer, "intake_answer", retry_key, mutation_input
            )
            if replayed is not None:
                return replayed
            draft = (
                IntakeDraft.objects.select_for_update()
                .filter(reference=reference, customer=customer)
                .first()
            )
            if draft is None or draft.status != "active":
                raise IntakeNotFound()
            if draft.version != version:
                raise IntakeStale(intake_view(draft))
            if draft.current_step != step:
                raise IntakeStepMismatch(intake_view(draft))
            if telegram_document is not None:
                if file_reference is not None or STEP_DEFS[step]["kind"] not in {
                    "file", "comments"
                }:
                    raise InvalidAnswer(intake_view(draft))
                try:
                    file_reference = register_telegram_document(
                        draft.order, step, telegram_document, retry_key=retry_key
                    )
                except DocumentError as exc:
                    raise InvalidAnswer(intake_view(draft), str(exc)) from None
            try:
                value = _validate_answer(
                    draft, step, answer, file_reference=file_reference
                )
            except ValueError:
                raise InvalidAnswer(intake_view(draft)) from None
            clear_conversation_prompts(customer)
            redemption_outcome = None
            if step == "discount_code":
                stored = draft.discount_redemption
                if stored and stored.get("status") == "confirmed":
                    redemption_outcome = stored
                elif value:
                    idempotency_key = (
                        f"intake:{draft.reference}:"
                        f"{hashlib.sha256(value.encode()).hexdigest()[:32]}"
                    )
                    outcome = _redeem_intake_discount(draft, value, idempotency_key)
                    if outcome.status == "rejected":
                        return {
                            **intake_view(draft),
                            "reason": "discount_code_rejected",
                            "action": "resume_intake",
                            "redemption": {
                                "status": "rejected",
                                "code": value,
                                "credit": outcome.credit,
                                "message": outcome.message,
                            },
                        }
                    if outcome.status != "confirmed":
                        return {
                            **intake_view(draft),
                            "reason": f"discount_redemption_{outcome.status}",
                            "action": "resume_intake",
                        }
                    redemption_outcome = {
                        "idempotency_key": idempotency_key,
                        "status": "confirmed",
                        "code": value,
                        "credit": outcome.credit,
                        "message": outcome.message,
                    }
                    draft.discount_redemption = redemption_outcome
                    draft.save(update_fields=["discount_redemption"])
            if step == "comments":
                for field, part in value.items():
                    IntakeAnswer.objects.update_or_create(
                        draft=draft,
                        field=field,
                        defaults={"value": part},
                    )
            elif step == "consent":
                wording, terms_version = value
                SyntheticDataConsent.objects.create(
                    order=draft.order,
                    customer=draft.customer,
                    wording=wording,
                    wording_version=terms_version,
                    accepted_at=timezone.now(),
                )
                IntakeAnswer.objects.update_or_create(
                    draft=draft,
                    field="consent",
                    defaults={"value": "yes"},
                )
            else:
                stored_value = (
                    value.key if isinstance(value, Degree) else value
                )
                IntakeAnswer.objects.update_or_create(
                    draft=draft,
                    field=step,
                    defaults={"value": stored_value},
                )
            if isinstance(value, Degree):
                draft.order.degree = value
                draft.order.save(update_fields=["degree"])
            elif step == "title":
                draft.order.title = value
                draft.order.save(update_fields=["title"])
            elif step == "main_researcher":
                draft.order.researcher_name = value
                draft.order.save(update_fields=["researcher_name"])
            next_step = _next_step(draft, step, value)
            if next_step is not None:
                saved = dict(draft.answers.values_list("field", "value"))
                while next_step in saved or (
                    next_step == "comments" and "comments_file" in saved
                ):
                    next_step = _next_step(draft, next_step, saved.get(next_step))
            if next_step is None:
                draft.order = Order.objects.select_for_update().get(pk=draft.order_id)
                next_step = intake_missing_step(draft, lock_files=True)
            if next_step is None:
                from quotes import services as quotes_services

                draft.status = "completed"
                draft.current_step = "completed"
                draft.version += 1
                draft.save(
                    update_fields=["status", "current_step", "version"]
                )
                draft.order.intake_completed = True
                draft.order.save(update_fields=["intake_completed"])
                completion_message = "فرم سفارش تکمیل شد."
                if redemption_outcome is not None and redemption_outcome["message"]:
                    completion_message = (
                        f"{redemption_outcome['message']}\n"
                        f"{completion_message}"
                    )
                price_result = quotes_services.present_price_offer(
                    customer, draft.reference
                )
                result = {
                    "view": "intake_completed",
                    "message": f"{completion_message}\n\n{price_result['message']}",
                    "price_offer": price_result["price_offer"],
                    "buttons": price_result["buttons"],
                    "draft": {
                        "reference": draft.reference,
                        "offering": draft.offering,
                        "step": draft.current_step,
                        "version": draft.version,
                        "answers": {
                            item.field: item.value
                            for item in draft.answers.order_by("field")
                        },
                    },
                }
                if redemption_outcome is not None:
                    result["redemption"] = {
                        key: value
                        for key, value in redemption_outcome.items()
                        if key != "idempotency_key"
                    }
            else:
                draft.current_step = next_step
                draft.version += 1
                draft.save(
                    update_fields=["current_step", "version"]
                )
                result = intake_view(draft)
            MutationRetry.objects.create(
                customer=customer,
                action="intake_answer",
                retry_key=retry_key,
                input=mutation_input,
                result=result,
                result_status=200,
                pending_work_ids=[],
            )
            return result
    except IntegrityError:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="intake_answer",
            retry_key=retry_key,
        ).first()
        if existing is None:
            raise
        if existing.input != mutation_input:
            raise IntakeRetryConflict()
        return existing.result


def discard_intake(customer, reference, version, *, retry_key):
    mutation_input = {"reference": reference, "version": version}
    try:
        with transaction.atomic():
            _lock_customer(customer)
            replayed = _existing_retry(
                customer, "intake_discard", retry_key, mutation_input
            )
            if replayed is not None:
                return replayed
            existing = IntakeDraft.objects.filter(
                reference=reference, customer=customer
            ).first()
            if existing is None or existing.status not in {
                "active",
                "completed",
            }:
                raise IntakeNotFound()
            order = Order.objects.select_for_update().get(
                pk=existing.order_id
            )
            draft = IntakeDraft.objects.select_for_update().get(
                pk=existing.pk
            )
            if draft.status not in {"active", "completed"}:
                raise IntakeNotFound()
            if draft.version != version:
                if draft.status == "active":
                    raise IntakeStale(intake_view(draft))
                raise IntakeStale({"draft": {"reference": draft.reference}})
            clear_conversation_prompts(customer)
            draft.status = "discarded"
            draft.discarded_at = timezone.now()
            draft.version += 1
            draft.save(
                update_fields=["status", "discarded_at", "version"]
            )
            result = {
                "view": "intake_discarded",
                "message": "فرم سفارش لغو شد.",
                "draft": {
                    "reference": draft.reference,
                    "offering": draft.offering,
                    "status": draft.status,
                    "version": draft.version,
                },
                "buttons": [
                    {"text": "فروشگاه", "action": "view:shop"},
                ],
            }
            MutationRetry.objects.create(
                customer=customer,
                action="intake_discard",
                retry_key=retry_key,
                input=mutation_input,
                result=result,
                result_status=200,
                pending_work_ids=[],
            )
            return result
    except IntegrityError:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="intake_discard",
            retry_key=retry_key,
        ).first()
        if existing is None:
            raise
        if existing.input != mutation_input:
            raise IntakeRetryConflict()
        return existing.result


def answer_active_intake(
    customer, text, *, retry_key, file_reference=None, telegram_document=None
):
    draft = IntakeDraft.objects.filter(
        customer=customer, status="active"
    ).first()
    if draft is None or telegram_document is not None:
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="intake_answer",
            retry_key=retry_key,
        ).first()
        if existing is not None:
            if (
                existing.input.get("answer") != text
                or existing.input.get("file_reference") != file_reference
                or existing.input.get("telegram_document") != telegram_document
            ):
                raise IntakeRetryConflict()
            return existing.result
        if draft is None:
            return None
    return answer_intake(
        customer,
        draft.reference,
        draft.current_step,
        draft.version,
        text,
        retry_key=retry_key,
        file_reference=file_reference,
        telegram_document=telegram_document,
    )
