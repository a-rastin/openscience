import asyncio
import logging

from aiogram import Bot
from aiogram.exceptions import (
    TelegramBadRequest,
    TelegramEntityTooLarge,
    TelegramForbiddenError,
    TelegramMigrateToChat,
    TelegramNotFound,
    TelegramUnauthorizedError,
)
from aiogram.types import Update

from bot.backend import Backend
from bot.handlers import (
    DeliveryError,
    handle_callback,
    handle_message,
    handle_pre_checkout_query,
)

logger = logging.getLogger(__name__)

_PERMANENT_TELEGRAM_ERRORS = (
    TelegramBadRequest,
    TelegramForbiddenError,
    TelegramNotFound,
    TelegramUnauthorizedError,
    TelegramMigrateToChat,
    TelegramEntityTooLarge,
)


class UpdatePoller:
    def __init__(
        self,
        bot: Bot,
        backend: Backend,
        *,
        poll_timeout: int = 20,
        retry_delay: float = 0.05,
        max_retry_delay: float = 30.0,
        idle_delay: float = 0.02,
        allowed_updates: list[str] | None = None,
    ) -> None:
        self.bot = bot
        self.backend = backend
        self.poll_timeout = poll_timeout
        self.retry_delay = retry_delay
        self.max_retry_delay = max_retry_delay
        self.idle_delay = idle_delay
        self.allowed_updates = allowed_updates
        self._states: dict[int, str] = {}
        self._retry_after: dict[int, float] = {}
        self._attempts: dict[int, int] = {}
        self._pending_deliveries: dict[int, object] = {}
        self._highest_received: int | None = None
        self._tasks: set[asyncio.Task] = set()
        self._customer_locks: dict[int, asyncio.Lock] = {}

    def next_offset(self) -> int | None:
        unfinished = [
            update_id
            for update_id, state in self._states.items()
            if state != "completed"
        ]
        if unfinished:
            offset = min(unfinished)
            self._states = {
                update_id: state
                for update_id, state in self._states.items()
                if state != "completed" or update_id >= offset
            }
            return offset
        self._states.clear()
        if self._highest_received is not None:
            return self._highest_received + 1
        return None

    async def poll_once(self, *, limit: int = 100) -> list[Update]:
        updates = await self.bot.get_updates(
            offset=self.next_offset(),
            limit=limit,
            timeout=self.poll_timeout,
            allowed_updates=self.allowed_updates,
        )
        now = asyncio.get_running_loop().time()
        to_run: list[Update] = []
        for update in sorted(updates, key=lambda item: item.update_id):
            update_id = update.update_id
            if update_id not in self._states:
                self._states[update_id] = "running"
                if self._highest_received is None:
                    self._highest_received = update_id
                else:
                    self._highest_received = max(
                        self._highest_received, update_id
                    )
                to_run.append(update)
            elif (
                self._states[update_id] == "retry"
                and now >= self._retry_after.get(update_id, 0)
            ):
                self._states[update_id] = "running"
                to_run.append(update)

        for update in to_run:
            if update.pre_checkout_query is not None:
                await self._process(update)
            else:
                task = asyncio.create_task(self._process(update))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
        return updates

    def _sender_id(self, update: Update) -> int | None:
        for payload in (
            update.message,
            update.callback_query,
            update.pre_checkout_query,
        ):
            if payload is not None and payload.from_user is not None:
                return payload.from_user.id
        return None

    async def _process(self, update: Update) -> None:
        if update.pre_checkout_query is not None:
            await self._process_update(update)
            return
        sender_id = self._sender_id(update)
        if sender_id is None:
            await self._process_update(update)
            return
        lock = self._customer_locks.setdefault(sender_id, asyncio.Lock())
        async with lock:
            await self._process_update(update)

    async def _process_update(self, update: Update) -> None:
        update_id = update.update_id
        pending_delivery = self._pending_deliveries.get(update_id)
        if pending_delivery is not None:
            await self._run_pending_delivery(update_id, pending_delivery)
            return
        try:
            if update.pre_checkout_query is not None:
                result = await handle_pre_checkout_query(
                    update.pre_checkout_query, self.backend, update_id=update_id
                )
            elif update.message is not None:
                result = await handle_message(
                    update.message, self.backend, update_id=update_id
                )
            elif update.callback_query is not None:
                result = await handle_callback(
                    update.callback_query, self.backend, update_id=update_id
                )
            else:
                result = None
        except DeliveryError as exc:
            self._handle_delivery_failure(update_id, exc.cause, exc.retry)
            return
        except Exception as exc:
            self._schedule_retry(update_id, exc)
            return

        if getattr(result, "update_status", None) in {"pending", "failed"}:
            self._schedule_retry(update_id)
        else:
            self._complete(update_id)

    async def _run_pending_delivery(self, update_id: int, retry) -> None:
        try:
            await retry()
        except Exception as exc:
            self._handle_delivery_failure(update_id, exc, retry)
            return
        self._complete(update_id)

    def _handle_delivery_failure(
        self, update_id: int, cause: Exception, retry
    ) -> None:
        if isinstance(cause, _PERMANENT_TELEGRAM_ERRORS):
            self._record_permanent_delivery_failure(update_id, cause)
            self._complete(update_id)
            return
        self._pending_deliveries[update_id] = retry
        self._schedule_retry(update_id, cause)

    def _complete(self, update_id: int) -> None:
        self._states[update_id] = "completed"
        self._retry_after.pop(update_id, None)
        self._attempts.pop(update_id, None)
        self._pending_deliveries.pop(update_id, None)

    def _record_permanent_delivery_failure(
        self, update_id: int, cause: Exception
    ) -> None:
        method = getattr(cause, "method", None)
        method_name = type(method).__name__ if method is not None else None
        logger.error(
            "permanent_telegram_delivery_failure update_id=%s error_type=%s method=%s",
            update_id,
            type(cause).__name__,
            method_name,
        )

    def _backoff_delay(self, attempt: int) -> float:
        if self.retry_delay <= 0:
            return 0.0
        return min(
            self.retry_delay * (2 ** min(attempt - 1, 30)),
            self.max_retry_delay,
        )

    def _schedule_retry(self, update_id: int, cause: Exception | None = None) -> None:
        self._states[update_id] = "retry"
        attempt = self._attempts.get(update_id, 0) + 1
        self._attempts[update_id] = attempt
        delay = self._backoff_delay(attempt)
        retry_after = getattr(cause, "retry_after", None)
        if isinstance(retry_after, (int, float)):
            delay = max(delay, retry_after)
        self._retry_after[update_id] = (
            asyncio.get_running_loop().time() + delay
        )

    async def run_forever(self) -> None:
        poll_attempt = 0
        while True:
            try:
                updates = await self.poll_once()
            except Exception as exc:
                poll_attempt += 1
                delay = self._backoff_delay(poll_attempt)
                retry_after = getattr(exc, "retry_after", None)
                if isinstance(retry_after, (int, float)):
                    delay = max(delay, retry_after)
                logger.warning(
                    "telegram_polling_failed attempt=%s error_type=%s delay=%s",
                    poll_attempt,
                    type(exc).__name__,
                    delay,
                )
                await asyncio.sleep(delay)
                continue
            poll_attempt = 0
            report_poll = getattr(self.backend, "report_poll", None)
            if report_poll is not None:
                try:
                    await report_poll(update_count=len(updates))
                except Exception as exc:
                    logger.warning(
                        "poller_heartbeat_failed error_type=%s",
                        type(exc).__name__,
                    )
            await asyncio.sleep(self.idle_delay)
