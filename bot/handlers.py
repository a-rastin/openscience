import asyncio
import inspect
import json
import os

from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    LabeledPrice,
    Message,
)

from bot.backend import Backend
from outbox.telegram import split_telegram_message

PRE_CHECKOUT_TIMEOUT = 9.0
PRE_CHECKOUT_OUTCOME_TIMEOUT = 2.0


class DeliveryError(Exception):
    def __init__(self, cause: Exception, retry) -> None:
        super().__init__(str(cause))
        self.cause = cause
        self.retry = retry


async def _deliver(action) -> None:
    try:
        await action()
    except Exception as exc:
        raise DeliveryError(exc, action) from exc


def _chunked_sender(send_answer, text, markup):
    chunks = split_telegram_message(text)
    index = 0

    async def send() -> None:
        nonlocal index
        while index < len(chunks):
            chunk_markup = markup if index == len(chunks) - 1 else None
            await send_answer(chunks[index], chunk_markup)
            index += 1

    return send


PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)

_MENU_ACTIONS = {
    "فروشگاه": "view:shop",
    "سفارش\u200cهای من": "view:order_history",
    "کیف پول": "view:wallet",
    "قیمت\u200cها": "view:prices",
    "دعوت\u200cها": "view:invitations",
    "آمار دعوت": "view:statistics",
    "شرایط استفاده": "view:terms",
    "پشتیبانی": "view:support",
}

_PERSIAN_DIGITS = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")


def _persian_digits(value) -> str:
    return str(value).translate(_PERSIAN_DIGITS)


_ERROR_MESSAGES = {
    "order_not_found": "سفارش مورد نظر پیدا نشد.",
    "intake_incomplete": "اطلاعات سفارش هنوز کامل نشده است.",
    "price_offer_unavailable": "در حال حاضر قیمت این سفارش در دسترس نیست.",
    "invalid_selection": "گزینه انتخاب معتبر نیست.",
    "title_locked": "امکان ویرایش عنوان این سفارش وجود ندارد.",
    "order_version_conflict": "عنوان سفارش تغییر کرده است. لطفاً نسخه به‌روز را باز کنید.",
    "invalid_title_edit": "عنوان سفارش معتبر نیست.",
    "invalid_order_version": "نسخه سفارش معتبر نیست.",
    "temporary_failure": "خطای موقت در سرور رخ داد. لطفاً دوباره تلاش کنید.",
    "invalid_request_body": "درخواست نامعتبر است.",
    "invalid_update_id": "شناسه به‌روزرسانی تلگرام معتبر نیست.",
    "missing_retry_key": "کلید تکرار درخواست ارسال نشده است.",
    "invalid_retry_key": "کلید تکرار درخواست معتبر نیست.",
    "missing_sender_identity": "شناسه فرستنده تلگرام مشخص نیست.",
    "invalid_sender_identity": "شناسه فرستنده تلگرام معتبر نیست.",
    "missing_bot_credentials": "احراز هویت ربات انجام نشده است.",
    "invalid_bot_credentials": "احراز هویت ربات معتبر نیست.",
    "retry_key_conflict": "این درخواست قبلاً با محتوای متفاوت ثبت شده است. لطفاً از منوی اصلی درخواست جدیدی ارسال کنید.",
    "update_id_conflict": "این به‌روزرسانی قبلاً با درخواست متفاوتی ثبت شده است. لطفاً از منوی اصلی درخواست جدیدی ارسال کنید.",
    "channel_membership_required": "برای استفاده از ربات ابتدا عضو کانال عمومی شوید.",
    "membership_check_unavailable": "امکان بررسی عضویت کانال وجود ندارد. لطفاً دوباره تلاش کنید.",
    "private_chat_required": PRIVATE_CHAT_PROMPT,
    "draft_not_found": "فرم سفارش مورد نظر پیدا نشد.",
    "intake_in_progress": "شما یک فرم ناتمام دارید. ابتدا آن را تکمیل یا لغو کنید.",
    "invalid_offering": "خدمت انتخاب‌شده معتبر نیست.",
    "invalid_intake_action": "درخواست فرم سفارش معتبر نیست.",
    "invalid_answer": "پاسخ وارد شده معتبر نیست.",
    "document_too_large": "حجم فایل بیشتر از ۲۰ مگابایت است. لطفاً فایل کوچک‌تری بفرستید.",
    "invalid_document": "فایل معتبر نیست. لطفاً سند دیگری بفرستید.",
    "document_unavailable": "دریافت فایل ممکن نشد. لطفاً فایل را دوباره بفرستید.",
    "delivery_unavailable": "امکان ارسال فایل این سفارش وجود ندارد.",
    "intake_version_conflict": "فرم سفارش تغییر کرده است. لطفاً نسخه به‌روز را ادامه دهید.",
    "intake_step_mismatch": "این مرحله از فرم معتبر نیست. لطفاً از مرحله فعلی ادامه دهید.",
    "discount_code_rejected": "کد تخفیف پذیرفته نشد. لطفاً دوباره تلاش کنید یا این مرحله را رد کنید.",
    "discount_redemption_unavailable": "امکان بررسی کد تخفیف در حال حاضر وجود ندارد. می‌توانید دوباره تلاش کنید یا این مرحله را رد کنید.",
    "discount_redemption_uncertain": "وضعیت کد تخفیف نامشخص است. می‌توانید همین کد را دوباره بفرستید یا این مرحله را رد کنید.",
    "quote_missing": "برای این سفارش ابتدا باید قیمت قطعی انتخاب شود.",
    "obligation_already_paid": "این قسط قبلاً پرداخت شده است.",
    "active_attempt_exists": "یک پرداخت فعال دیگر دارید. ابتدا آن را تکمیل یا لغو کنید.",
    "checkout_unavailable": "امکان شروع پرداخت برای این سفارش وجود ندارد.",
    "attempt_cancelled": "این پرداخت لغو شده است.",
    "attempt_expired": "مهلت این پرداخت به پایان رسیده است.",
    "attempt_already_approved": "این پرداخت قبلاً تأیید شده است.",
    "payment_not_found": "پرداخت مورد نظر پیدا نشد.",
    "invalid_top_up_amount": "مبلغ شارژ کیف پول باید یک عدد صحیح مثبت باشد.",
    "revision_not_found": "اصلاحیه مورد نظر پیدا نشد.",
    "revision_fee_not_required": "برای این اصلاحیه پرداخت هزینه لازم نیست.",
    "revision_fee_already_paid": "هزینه این اصلاحیه قبلاً پرداخت شده است.",
    "amount_mismatch": "مبلغ پرداخت با هزینه اصلاحیه یکسان نیست.",
    "revision_ineligible": "امکان ثبت اصلاحیه برای این سفارش وجود ندارد.",
    "revision_already_open": "برای این سفارش یک اصلاحیه باز وجود دارد.",
    "revision_version_conflict": "درخواست اصلاحیه تغییر کرده است. لطفاً نسخه جدید را باز کنید.",
    "revision_locked": "این اصلاحیه تأیید یا تحویل شده و قابل ویرایش نیست.",
    "invalid_revision_content": "متن اصلاحیه نمی‌تواند خالی باشد.",
    "invalid_offering": "امکان ثبت اصلاحیه برای این خدمت وجود ندارد.",
}
_DEFAULT_ERROR_MESSAGE = "خطایی رخ داد. لطفاً دوباره تلاش کنید."

_ACTION_BUTTON_LABELS = {
    "return_to_main_menu": "بازگشت به منوی اصلی",
    "view:wallet": "کیف پول",
    "open_order_detail": "مشاهده سفارش",
    "retry_with_same_request": "تلاش دوباره",
    "check_membership": "بررسی عضویت",
}


def _error_button(result: dict) -> dict | None:
    action = result.get("action")
    if action in {"use_new_retry_key", "use_new_update_id"}:
        action = "return_to_main_menu"
    label = _ACTION_BUTTON_LABELS.get(action)
    if label is None:
        return None
    callback = action
    if action == "open_order_detail":
        order = result.get("order")
        reference = order.get("reference") if isinstance(order, dict) else None
        if reference:
            callback = f"order:{reference}"
        else:
            label = "سفارش‌های من"
            callback = "view:order_history"
    return {"text": label, "action": callback}


def support_message(telegram_contact: str = "", email: str = "") -> str:
    contacts = [
        value.strip()
        for value in (telegram_contact, email)
        if value.strip()
    ]
    return "پشتیبانی پرداخت:\n" + "\n".join(contacts)


def _support_message() -> str:
    return support_message(
        os.environ.get("SUPPORT_TELEGRAM_CONTACT", ""),
        os.environ.get("SUPPORT_EMAIL", ""),
    )


def _render(
    result: str | dict,
) -> tuple[str, InlineKeyboardMarkup | None]:
    if isinstance(result, str):
        return result, None
    is_error = "reason" in result
    if result.get("view") == "order_detail":
        order = result["order"]
        message = result.get("message") or (
            f"جزئیات سفارش\nعنوان: {order['title']}\n"
            f"پژوهشگر: {order.get('researcher_name', '')}"
        )
    elif is_error:
        reason = result.get("reason")
        if not isinstance(reason, str):
            reason = None
        message = _ERROR_MESSAGES.get(reason, _DEFAULT_ERROR_MESSAGE)
        if reason == "discount_code_rejected":
            redemption = result.get("redemption")
            if (
                isinstance(redemption, dict)
                and isinstance(redemption.get("message"), str)
                and redemption["message"]
            ):
                message = f"{message}\n{redemption['message']}"
        order = result.get("order")
        if (
            reason == "order_version_conflict"
            and isinstance(order, dict)
            and isinstance(order.get("title"), str)
            and isinstance(order.get("version"), int)
            and not isinstance(order.get("version"), bool)
        ):
            message = (
                "عنوان سفارش تغییر کرده است. "
                f"آخرین نسخه: {order['title']} "
                f"(نسخه {_persian_digits(order['version'])}). "
                "لطفاً نسخه به‌روز را باز کنید."
            )
        question = result.get("question")
        if isinstance(question, dict):
            terms = question.get("terms")
            if isinstance(terms, str) and terms:
                message = f"{message}\n{terms}"
            if isinstance(question.get("prompt"), str):
                message = f"{message}\n{question['prompt']}"
    else:
        message = result.get("message") or _DEFAULT_ERROR_MESSAGE
    rows: list[list[InlineKeyboardButton]] = []
    if is_error or any(
        key in result
        for key in ("join_url", "button", "support_command")
    ):
        button = result.get("button")
        if not isinstance(button, dict):
            button = _error_button(result)
        if isinstance(button, dict):
            rows.append(
                [
                    InlineKeyboardButton(
                        text=button["text"],
                        callback_data=button["action"],
                    )
                ]
            )
        state_buttons = result.get("buttons")
        if isinstance(state_buttons, list):
            for state_button in state_buttons:
                if (
                    isinstance(state_button, dict)
                    and isinstance(state_button.get("text"), str)
                    and isinstance(state_button.get("action"), str)
                ):
                    rows.append(
                        [
                            InlineKeyboardButton(
                                text=state_button["text"],
                                callback_data=state_button["action"],
                            )
                        ]
                    )
        if result.get("join_url"):
            rows.append(
                [
                    InlineKeyboardButton(
                        text="عضویت در کانال", url=result["join_url"]
                    )
                ]
            )
        if result.get("support_command"):
            message = f"{message}\nپشتیبانی: {result['support_command']}"
    else:
        rows = [
            [
                InlineKeyboardButton(
                    text=button["text"], callback_data=button["action"]
                )
            ]
            for button in result.get("buttons") or []
        ]
    markup = InlineKeyboardMarkup(inline_keyboard=rows) if rows else None
    return message, markup


def _is_incomplete(result) -> bool:
    return getattr(result, "update_status", None) in {"pending", "failed"}


async def _send_invoice(message: Message, invoice) -> None:
    if not isinstance(invoice, dict):
        return
    amount = invoice.get("amount")
    payload = invoice.get("payload")
    currency = invoice.get("currency", "XTR")
    title = invoice.get("title")
    description = invoice.get("description") or title
    label = invoice.get("label") or title
    if (
        isinstance(amount, bool)
        or not isinstance(amount, int)
        or amount <= 0
        or not isinstance(payload, str)
        or not payload
        or not isinstance(title, str)
        or not title
        or not isinstance(description, str)
        or not description
        or not isinstance(label, str)
        or not label
        or not isinstance(currency, str)
        or not currency
    ):
        return
    await message.bot.send_invoice(
        chat_id=message.chat.id,
        title=title,
        description=description,
        payload=payload,
        currency=currency,
        prices=[LabeledPrice(label=label, amount=amount)],
    )


async def _acknowledge(
    backend: Backend,
    sender_id: int,
    kind: str,
    text: str,
    *,
    evidence: dict | None = None,
    update_id: int | None = None,
    retry_key: str | None = None,
) -> str | dict:
    parameters = list(inspect.signature(backend.acknowledge).parameters.values())
    accepts_kwargs = any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD
        for parameter in parameters
    )
    keyword_names = {
        parameter.name
        for parameter in parameters
        if parameter.kind
        in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        )
    }
    accepts_extra_positional = any(
        parameter.kind is inspect.Parameter.VAR_POSITIONAL
        for parameter in parameters
    ) or sum(
        parameter.kind
        in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        )
        for parameter in parameters
    ) >= 4

    args: list = [sender_id, kind]
    kwargs: dict = {}
    if evidence is not None:
        if accepts_kwargs or "evidence" in keyword_names:
            args.append(text)
            kwargs["evidence"] = evidence
        elif accepts_extra_positional:
            args.extend([text, evidence])
        else:
            args.append(json.dumps(evidence, ensure_ascii=False))
    else:
        args.append(text)

    if update_id is not None:
        if accepts_kwargs or "update_id" in keyword_names:
            kwargs["update_id"] = update_id
        elif any(
            parameter.kind is inspect.Parameter.VAR_POSITIONAL
            for parameter in parameters
        ) or sum(
            parameter.kind
            in (
                inspect.Parameter.POSITIONAL_ONLY,
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
            )
            for parameter in parameters
        ) >= 5:
            args.append(update_id)
    if retry_key is None and update_id is not None:
        retry_key = f"telegram-update-{update_id}"
    if retry_key is not None and (
        accepts_kwargs or "retry_key" in keyword_names
    ):
        kwargs["retry_key"] = retry_key
    return await backend.acknowledge(*args, **kwargs)


async def handle_message(
    message: Message, backend: Backend, update_id: int | None = None
) -> str | dict | None:
    sender = message.from_user
    if sender is None:
        raise ValueError("message has no sender")
    command = (message.text or "").split(maxsplit=1)
    if command and command[0] == "/paysupport":
        await _deliver(lambda: message.answer(_support_message()))
        return None
    if message.chat.type != "private":
        await _deliver(lambda: message.answer(PRIVATE_CHAT_PROMPT))
        return None
    if message.successful_payment is not None:
        acknowledgement = await _acknowledge(
            backend,
            sender.id,
            "successful_payment",
            "",
            evidence=message.successful_payment.model_dump(
                mode="json", exclude_none=True
            ),
            update_id=update_id,
        )
    elif message.refunded_payment is not None:
        acknowledgement = await _acknowledge(
            backend,
            sender.id,
            "refund_request",
            "",
            evidence=message.refunded_payment.model_dump(
                mode="json", exclude_none=True
            ),
            update_id=update_id,
        )
    else:
        evidence = None
        text = message.text or ""
        if message.document is not None:
            evidence = {"telegram_document": {
                "file_id": message.document.file_id,
                "file_size": message.document.file_size,
                "file_name": message.document.file_name,
                "mime_type": message.document.mime_type,
            }}
        elif message.photo or any(
            getattr(message, attribute) is not None
            for attribute in ("audio", "video", "voice", "video_note", "animation", "sticker")
        ):
            evidence = {"telegram_document": {}}
        if evidence is not None:
            text = message.caption or ""
        acknowledgement = await _acknowledge(
            backend,
            sender.id,
            "message",
            text,
            evidence=evidence,
            update_id=update_id,
        )
    if _is_incomplete(acknowledgement):
        return acknowledgement
    text, markup = _render(acknowledgement)
    await _deliver(
        _chunked_sender(
            lambda chunk, chunk_markup: message.answer(
                chunk, reply_markup=chunk_markup
            ),
            text,
            markup,
        )
    )
    if isinstance(acknowledgement, dict) and "invoice" in acknowledgement:
        await _deliver(
            lambda: _send_invoice(message, acknowledgement["invoice"])
        )
    return acknowledgement


async def handle_callback(
    callback: CallbackQuery, backend: Backend, update_id: int | None = None
) -> str | dict | None:
    sender = callback.from_user
    if sender is None:
        raise ValueError("callback has no sender")
    if callback.message is not None and callback.message.chat.type != "private":
        await _deliver(lambda: callback.answer(PRIVATE_CHAT_PROMPT))
        return None
    data = callback.data or ""
    acknowledgement = await _acknowledge(
        backend,
        sender.id,
        "callback",
        _MENU_ACTIONS.get(data, data),
        update_id=update_id,
    )
    if _is_incomplete(acknowledgement):
        return acknowledgement
    if isinstance(acknowledgement, str):
        await _deliver(lambda: callback.answer(acknowledgement))
        return acknowledgement
    text, markup = _render(acknowledgement)
    if callback.message is not None:
        answered = False
        send_chunks = _chunked_sender(
            lambda chunk, chunk_markup: callback.message.answer(
                chunk, reply_markup=chunk_markup
            ),
            text,
            markup,
        )

        async def deliver() -> None:
            nonlocal answered
            if not answered:
                await callback.answer()
                answered = True
            await send_chunks()
            if isinstance(acknowledgement, dict) and "invoice" in acknowledgement:
                await _send_invoice(
                    callback.message, acknowledgement["invoice"]
                )

        await _deliver(deliver)
    else:
        await _deliver(lambda: callback.answer(text[:200]))
    return acknowledgement


async def _report_pre_checkout_outcome(
    backend: Backend,
    sender_id: int,
    outcome: str,
    evidence: dict,
    update_id: int | None,
) -> None:
    report = getattr(backend, "report_pre_checkout_outcome", None)
    if not callable(report):
        return
    try:
        await asyncio.wait_for(
            report(sender_id, outcome, dict(evidence), update_id),
            timeout=PRE_CHECKOUT_OUTCOME_TIMEOUT,
        )
    except Exception:
        return


async def handle_pre_checkout_query(
    query, backend: Backend, update_id: int | None = None
) -> str | dict | None:
    sender = query.from_user
    evidence = query.model_dump(mode="json", exclude_none=True)
    try:
        acknowledgement = await asyncio.wait_for(
            _acknowledge(
                backend,
                sender.id,
                "pre_checkout_query",
                "",
                evidence=evidence,
                update_id=update_id,
            ),
            timeout=PRE_CHECKOUT_TIMEOUT,
        )
    except Exception:
        try:
            await _deliver(
                lambda: query.bot.answer_pre_checkout_query(
                    query.id,
                    ok=False,
                    error_message="خطای موقت در بررسی پرداخت.",
                )
            )
        finally:
            await _report_pre_checkout_outcome(
                backend, sender.id, "unknown", evidence, update_id
            )
        return None
    ok = (
        isinstance(acknowledgement, dict)
        and not _is_incomplete(acknowledgement)
        and acknowledgement.get("ok") is True
    )
    if ok:
        try:
            await _deliver(
                lambda: query.bot.answer_pre_checkout_query(
                    query.id, ok=True, error_message=None
                )
            )
        except Exception:
            await _report_pre_checkout_outcome(
                backend, sender.id, "unknown", evidence, update_id
            )
            raise
        await _report_pre_checkout_outcome(
            backend, sender.id, "delivered", evidence, update_id
        )
        return acknowledgement
    confirmed_rejection = (
        isinstance(acknowledgement, dict)
        and not _is_incomplete(acknowledgement)
        and acknowledgement.get("ok") is False
    )
    try:
        await _deliver(
            lambda: query.bot.answer_pre_checkout_query(
                query.id, ok=False, error_message="پرداخت قابل تایید نیست."
            )
        )
    finally:
        if not confirmed_rejection:
            await _report_pre_checkout_outcome(
                backend, sender.id, "unknown", evidence, update_id
            )
    return acknowledgement
