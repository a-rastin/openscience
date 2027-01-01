"""Capture and verify encrypted recovery points without starting the application."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


class BackupError(Exception):
    pass


def parse_time(value):
    timestamp = datetime.fromisoformat(value)
    if timestamp.utcoffset() is None:
        raise ValueError("a UTC offset is required")
    return timestamp.astimezone(timezone.utc)


def file_digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def decrypt(ciphertext, plaintext, keyring):
    subprocess.run(
        ["gpg", "--homedir", str(keyring), "--batch", "--no-tty", "--decrypt", ciphertext],
        stdout=plaintext,
        stderr=subprocess.DEVNULL,
        check=True,
    )


def verify(ciphertext, keyring):
    with tempfile.TemporaryFile() as plaintext:
        decrypt(ciphertext, plaintext, keyring)
        with zipfile.ZipFile(plaintext) as archive:
            manifest = json.loads(archive.read("manifest.json"))
            cutoff = parse_time(manifest["cutoff"])
            release, files = manifest["release"], manifest["files"]
            if not isinstance(release, str) or not release.strip():
                raise BackupError("missing compatible release")
            members = archive.namelist()
            if (
                not {"database.dump", "config/deployment.env"} <= files.keys()
                or sorted(members) != sorted(["manifest.json", *files])
            ):
                raise BackupError("incomplete recovery point")
            for name, digest in files.items():
                with archive.open(name) as stream:
                    if file_digest(stream) != digest:
                        raise BackupError("integrity check failed")
            with archive.open("database.dump") as dump, tempfile.TemporaryFile() as copy:
                shutil.copyfileobj(dump, copy)
                copy.seek(0)
                subprocess.run(
                    ["pg_restore", "--exit-on-error", "--file=/dev/null"],
                    stdin=copy,
                    stderr=subprocess.DEVNULL,
                    check=True,
                )
    return cutoff


INVALID_SET = (BackupError, OSError, subprocess.SubprocessError, zipfile.BadZipFile,
               ValueError, KeyError, TypeError, AttributeError, RuntimeError)


def receive(store, keyring, source):
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".incoming-", dir=store) as staging:
        pending = Path(staging) / "upload.gpg"
        with pending.open("wb") as stream:
            shutil.copyfileobj(source, stream)
            stream.flush()
            os.fsync(stream.fileno())
        cutoff = verify(pending, keyring)
        name = f"{cutoff:%Y%m%dT%H%M%S%fZ}-{Path(staging).name.removeprefix('.incoming-')}.zip.gpg"
        os.rename(pending, store / name)
        directory = os.open(store, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    print(json.dumps({"cutoff": cutoff.isoformat(), "state": "verified"}))


def status(store, keyring, now):
    for path in sorted(store.glob("*.zip.gpg"), reverse=True):
        try:
            cutoff = verify(path, keyring)
        except INVALID_SET:
            continue
        if cutoff <= now:
            age = int((now - cutoff).total_seconds())
            if age >= 24 * 3600:
                state = "stale"
            elif age >= 20 * 3600:
                state = "warning"
            else:
                state = "healthy"
            print(json.dumps({"state": state, "cutoff": cutoff.isoformat(), "age_seconds": age}))
            return int(state != "healthy")
    print(json.dumps({"state": "no_usable_point"}))
    return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", type=Path, required=True)
    parser.add_argument("--keyring", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("receive")
    commands.add_parser("status").add_argument("--now", type=parse_time)
    args = parser.parse_args()
    try:
        if args.command == "receive":
            receive(args.store, args.keyring, sys.stdin.buffer)
            return 0
        return status(args.store, args.keyring, args.now or datetime.now(timezone.utc))
    except INVALID_SET:
        print("Recovery point rejected", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
