import inspect
import json
import os

from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    Message,
)

from bot.backend import Backend

PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)

_MENU_ACTIONS = {
    "فروشگاه": "view:shop",
    "سفارش\u200cهای من": "view:order_history",
    "کیف پول": "view:wallet",
    "قیمت\u200cها": "view:prices",
    "شرایط استفاده": "view:terms",
    "پشتیبانی": "view:support",
}


def _support_message() -> str:
    contacts = [
        value.strip()
        for value in (
            os.environ.get("SUPPORT_TELEGRAM_CONTACT", ""),
            os.environ.get("SUPPORT_EMAIL", ""),
        )
        if value.strip()
    ]
    return "پشتیبانی پرداخت:\n" + "\n".join(contacts)


def _render(
    result: str | dict,
) -> tuple[str, InlineKeyboardMarkup | None]:
    if isinstance(result, str):
        return result, None
    if result.get("view") == "order_detail":
        order = result["order"]
        message = result.get("message") or (
            f"جزئیات سفارش\nعنوان: {order['title']}\n"
            f"پژوهشگر: {order.get('researcher_name', '')}"
        )
    else:
        message = result["message"]
    rows: list[list[InlineKeyboardButton]] = []
    if any(
        key in result
        for key in ("reason", "join_url", "button", "support_command")
    ):
        button = result.get("button")
        if isinstance(button, dict):
            rows.append(
                [
                    InlineKeyboardButton(
                        text=button["text"],
                        callback_data=button["action"],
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
        rows.extend(
            [
                InlineKeyboardButton(
                    text="مشاهده سفارش",
                    callback_data=f"order:{order['reference']}",
                )
            ]
            for order in result.get("orders") or []
        )
    markup = InlineKeyboardMarkup(inline_keyboard=rows) if rows else None
    return message, markup


async def _acknowledge_payment(
    backend: Backend, sender_id: int, kind: str, evidence: dict
) -> str | dict:
    parameters = list(inspect.signature(backend.acknowledge).parameters.values())
    accepts_evidence_keyword = any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD
        or parameter.name == "evidence"
        for parameter in parameters
    )
    if accepts_evidence_keyword:
        return await backend.acknowledge(
            sender_id, kind, "", evidence=evidence
        )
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
    if accepts_extra_positional:
        return await backend.acknowledge(sender_id, kind, "", evidence)
    return await backend.acknowledge(
        sender_id, kind, json.dumps(evidence, ensure_ascii=False)
    )


async def handle_message(message: Message, backend: Backend) -> None:
    sender = message.from_user
    if sender is None:
        raise ValueError("message has no sender")
    command = (message.text or "").split(maxsplit=1)
    if command and command[0] == "/paysupport":
        await message.answer(_support_message())
        return
    if message.chat.type != "private":
        await message.answer(PRIVATE_CHAT_PROMPT)
        return
    if message.successful_payment is not None:
        acknowledgement = await _acknowledge_payment(
            backend,
            sender.id,
            "successful_payment",
            message.successful_payment.model_dump(mode="json", exclude_none=True),
        )
    elif message.refunded_payment is not None:
        acknowledgement = await _acknowledge_payment(
            backend,
            sender.id,
            "refund_request",
            message.refunded_payment.model_dump(mode="json", exclude_none=True),
        )
    else:
        acknowledgement = await backend.acknowledge(
            sender.id, "message", message.text or ""
        )
    text, markup = _render(acknowledgement)
    await message.answer(text, reply_markup=markup)


async def handle_callback(callback: CallbackQuery, backend: Backend) -> None:
    sender = callback.from_user
    if sender is None:
        raise ValueError("callback has no sender")
    if callback.message is not None and callback.message.chat.type != "private":
        await callback.answer(PRIVATE_CHAT_PROMPT)
        return
    data = callback.data or ""
    acknowledgement = await backend.acknowledge(
        sender.id, "callback", _MENU_ACTIONS.get(data, data)
    )
    if isinstance(acknowledgement, str):
        await callback.answer(acknowledgement)
        return
    text, markup = _render(acknowledgement)
    if callback.message is not None:
        await callback.answer()
        await callback.message.answer(text, reply_markup=markup)
    else:
        await callback.answer(text)
