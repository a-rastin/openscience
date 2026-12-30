import json
import os
from pathlib import Path

from wallet.redemption import RedemptionOutcome


class TestRedemptionAdapter:
    def __init__(self):
        self.path = Path(os.environ["WALLET_ADAPTER_STATE_FILE"])

    def _read(self):
        try:
            data = json.loads(self.path.read_text())
        except (OSError, ValueError):
            data = {}
        data.setdefault("codes", {})
        data.setdefault("calls", [])
        data.setdefault("idempotent", {})
        data.setdefault("grants", 0)
        return data

    def _write(self, data):
        self.path.write_text(json.dumps(data, ensure_ascii=False))

    def redeem(self, customer, code, *, idempotency_key):
        data = self._read()
        data["calls"].append(
            {
                "customer_id": customer.pk,
                "telegram_id": str(customer.telegram_id),
                "code": code,
                "idempotency_key": idempotency_key,
            }
        )
        existing = data["idempotent"].get(idempotency_key)
        if existing is not None:
            self._write(data)
            return RedemptionOutcome(**existing)
        config = data["codes"].get(code)
        if (
            isinstance(config, dict)
            and isinstance(config.get("responses"), list)
            and config["responses"]
        ):
            responses = config["responses"]
            response = (
                responses.pop(0) if len(responses) > 1 else responses[0]
            )
        elif isinstance(config, dict):
            response = config
        else:
            response = {
                "status": "rejected",
                "message": "کد تخفیف نامعتبر است.",
            }
        outcome = {
            "status": response.get("status", "rejected"),
            "code": code,
            "credit": int(response.get("credit", 0)),
            "message": response.get("message", ""),
        }
        if outcome["status"] == "confirmed":
            data["idempotent"][idempotency_key] = outcome
            data["grants"] = int(data.get("grants", 0)) + 1
        self._write(data)
        return RedemptionOutcome(**outcome)
