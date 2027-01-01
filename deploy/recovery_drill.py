"""Summarize redacted disaster recovery drill observations from standard input."""

import json
import sys


def main():
    observed = json.load(sys.stdin)
    refund = observed["refund"]
    checks = {
        "unresolved_refund_held": (
            refund["held"] is True and refund["before"] == refund["after"]
        ),
    }
    passed = all(checks.values())
    print(json.dumps({"outcome": "passed" if passed else "failed", "checks": checks}, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
