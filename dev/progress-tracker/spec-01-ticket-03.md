# Spec-01 / Ticket-03: Enforce Customer ownership and private chat access

[Ticket-03](../tickets/spec-01/ticket-03.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Added the `orders` Django app with `Order` records keyed by an opaque unique reference and owning `Customer`, plus `FileReference` records tied to a single `Order`, with initial migrations and app registration. (`orders/models.py`, `orders/migrations/0001_initial.py`, `orders/migrations/0002_filereference.py`, `openscience/settings.py`)
- Added a private-chat gate that rejects non-private chats with 403 `private_chat_required` and the Persian prompt `برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید.` without returning Order or payment details. (`access/chat.py`, `access/views.py`)
- Authorized Order views and opaque callbacks against the current sender's owning `Customer`; a matching `researcher_name` grants no access, and foreign and unknown references return the same 404 payload (`order_not_found`, `return_to_main_menu`) with no record details. (`access/views.py`)
- Scoped `file:<order>:<file>` callbacks to a `FileReference` on the same owning `Order` and `Customer`, so swapped file references between Orders of one Customer return the indistinguishable 404 and leave records unchanged. (`access/views.py`)
- Made aiogram message and callback handlers answer group interactions with the private-chat prompt without forwarding to the protected backend or exposing callback data; `/paysupport` remains answered directly in groups, and group payment attempts fail before queueing a file send or payment. (`bot/handlers.py`)
- Moved the membership and private-chat checks ahead of payment evidence and refund routing so group payment attempts are rejected; the resulting conflict with ticket-02's payment/refund exemption is recorded in `dev/why/access.md`. (`access/views.py`)
- Recorded rationale for private-chat enforcement, owner-scoped lookup with hidden foreign references, and file-to-Order scoping. (`dev/why/access.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec01-ticket03-test01.test.ts` — a member accesses their own Order in private chat while the same request in a group returns 403 without Order details.
- `tests/tdd/spec01-ticket03-test02.test.ts` — a second Customer named as the researcher cannot read the Order, and foreign and unknown references return indistinguishable 404 responses.
- `tests/tdd/spec01-ticket03-test03.test.ts` — a forwarded opaque Order action callback fails for another Customer without mutating the Order, while the owner succeeds.
- `tests/tdd/spec01-ticket03-test04.test.ts` — a group payment attempt returns 403 without changing Order records.
- `tests/tdd/spec01-ticket03-test05.test.ts` — swapping file references between Orders of the same Customer returns the indistinguishable 404 without changing records, while the matching pair succeeds.
- `tests/tdd/spec01-ticket03-test06.py` — a group callback directs the Customer to private chat without forwarding to the backend or exposing callback data or personal information.
- `tests/tdd/spec01-ticket03-test07.py` — a group payment attempt fails without queueing a file send or payment, while `/paysupport` remains available.

All seven scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `orders/`: `Order` and `FileReference` models and initial migrations for isolated authorization records.
- `access/`: private-chat gate, owner-scoped Order and file reference authorization, indistinguishably hidden 404 responses.
- `bot/`: private-chat prompts for group messages and callbacks, group payment rejection forwarding behavior, `/paysupport` kept local.
- `openscience/`: registered `orders` app.
- `tests/tdd/`: seven ticket-03 scenarios and index entries.
- `dev/why/`: private-chat, ownership, and file-scope rationale records.

## Follow-ups (later tickets)

- Resolve the ticket-03 membership-check ordering conflict with the ticket-02 payment evidence and refund exemption (`dev/why/access.md`).
- Delivery must recheck membership immediately before sending files (`spec-09`).
- Connect Persian navigation, help, and Order history surfaces to the owning modules.
