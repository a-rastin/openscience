"""Rehearse an application release against an isolated deployment."""

import argparse
import json
from pathlib import Path

from backup import INVALID_SET, verify


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["upgrade"])
    for argument in ("env-file", "archive", "keyring"):
        parser.add_argument(f"--{argument}", required=True, type=Path)
    for argument in ("current", "candidate", "migration-compatibility"):
        parser.add_argument(f"--{argument}", required=True)
    args = parser.parse_args()

    try:
        recovery = verify(args.archive, args.keyring)
    except INVALID_SET:
        print(json.dumps({"outcome": "blocked", "failed_checks": ["restorable_recovery_point"]}))
        return 1
    if args.migration_compatibility != "compatible":
        print(json.dumps({
            "outcome": "blocked", "failed_checks": ["migration_compatibility"],
            "recovery_point": recovery,
        }))
        return 1
    print(json.dumps({"outcome": "verified", "recovery_point": recovery}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
