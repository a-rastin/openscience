"""Restore a verified recovery point using network-disabled containers."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from time import monotonic, sleep
from uuid import uuid4

from backup import BackupError, INVALID_SET, deletion_records, sync_directory, verified_archive

DOCUMENT_ROOT = "/var/lib/openscience/private-documents"
SOCKET = "/var/run/postgresql"


def kiri(*args, **options):
    return subprocess.run(
        ["kiri", *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=300, check=True, **options,
    ).stdout


def extract(archive, workspace):
    resolved = json.loads(archive.read("config/compose.resolved.json"))
    source = Path(resolved["services"]["django"]["environment"]["PRIVATE_DOCUMENT_ROOT"])
    if not source.is_absolute() or source == Path("/") or ".." in source.parts:
        raise BackupError("invalid private document root")

    for member in archive.namelist():
        if member == "database.dump" or member.startswith(("config/", "documents/")):
            target = workspace / member
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as stream, target.open("xb") as output:
                shutil.copyfileobj(stream, output)
    return source


def start_database(name, data, socket):
    kiri(
        "run", "--detach", "--pull=never", "--name", name, "--network=none",
        "--mount", f"type=volume,source={data},target=/var/lib/postgresql/data",
        "--mount", f"type=volume,source={socket},target={SOCKET}",
        "--env", "POSTGRES_DB=restore", "--env", "POSTGRES_USER=restore",
        "--env", "POSTGRES_PASSWORD=isolated-recovery",
        "postgres:17", "postgres", "-c", "listen_addresses=",
    )
    deadline = monotonic() + 60
    while monotonic() < deadline:
        try:
            # Wait past the entrypoint's temporary bootstrap server.
            kiri("exec", name, "sh", "-ec",
                 'test "$(head -n1 "$PGDATA/postmaster.pid")" = 1 && pg_isready -U restore -d restore')
        except subprocess.CalledProcessError:
            sleep(0.5)
        else:
            return
    raise BackupError("isolated database did not start")


def restore(args):
    started_at = datetime.now(timezone.utc)
    start = monotonic()
    args.workspace.mkdir(mode=0o700)
    workspace = args.workspace.resolve()
    with verified_archive(args.archive, args.keyring) as (archive, point):
        source_root = extract(archive, workspace)
    (workspace / "documents").mkdir(exist_ok=True)
    records = deletion_records(args.store, args.keyring)
    copy_mount, copy_argument = [], []
    if args.copies is not None:
        copies = args.copies.resolve(strict=True)
        if not copies.is_dir():
            raise BackupError("a private copy directory is required")
        copy_mount = ["--mount", f"type=bind,source={copies},target=/recovery-copies,readonly"]
        copy_argument = ["--copies", "/recovery-copies"]

    image, = json.loads(kiri("image", "inspect", args.image))
    if (image["Config"].get("Labels") or {}).get("openscience.release") != point["release"]:
        raise BackupError("validation image does not match the recovery point")
    database = f"openscience-restore-{uuid4().hex}"
    data, socket = f"{database}-data", f"{database}-socket"
    (workspace / "isolation.json").write_text(json.dumps({
        "database": database, "volumes": [data, socket],
    }))
    start_database(database, data, socket)

    dump_path = workspace / "database.dump"
    try:
        with dump_path.open("rb") as dump:
            kiri(
                "exec", "-i", database, "pg_restore", "--exit-on-error", "--single-transaction",
                "--no-owner", "--no-privileges", "--dbname=restore", "--username=restore", stdin=dump,
            )

        checks = json.loads(kiri(
            "run", "--rm", "-i", "--pull=never", "--network=none", "--no-healthcheck",
            "--user", f"{os.getuid()}:{os.getgid()}",
            "--mount", f"type=volume,source={socket},target={SOCKET}",
            "--mount", f"type=bind,source={workspace / 'documents'},target={DOCUMENT_ROOT}",
            *copy_mount, "--entrypoint", "/usr/bin/env", image["Id"], "-i",
            "HOME=/tmp", "PATH=/app/.venv/bin:/usr/local/bin:/usr/bin:/bin", "OPENSCIENCE_ENV=restore",
            "SECRET_KEY=isolated-recovery", "TELEGRAM_BOT_USERNAME=isolated_restore_bot",
            "TELEGRAM_API_BASE_URL=http://127.0.0.1:1", "CELERY_BROKER_URL=memory://",
            "DB_NAME=restore", "DB_USER=restore", "DB_PASSWORD=", f"DB_HOST={SOCKET}", "DB_PORT=5432",
            f"PRIVATE_DOCUMENT_ROOT={DOCUMENT_ROOT}",
            "python", "/app/manage.py", "restore_records", "--actor", args.actor, "--source-root", str(source_root),
            "--cutoff", point["cutoff"], *copy_argument, input=json.dumps(records).encode(),
        ))
    finally:
        try:
            kiri("exec", database, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "restore",
                 "-d", "postgres", "-c", "ALTER DATABASE restore SET default_transaction_read_only = on")
        except (OSError, subprocess.SubprocessError):
            kiri("stop", database)
            raise
        finally:
            dump_path.unlink(missing_ok=True)

    requires_review = any(checks[key]["exceptions"] for key in ("deletions", "documents", "quotes", "wallet"))
    evidence = {
        "state": "manager_review_required" if requires_review else "payment_reconciliation_required",
        "recovery_point": {"cutoff": point["cutoff"], "release": point["release"]},
        "started_at": started_at.isoformat(),
        "completed_at": datetime.now(timezone.utc).isoformat(),
        "elapsed_seconds": round(monotonic() - start, 3),
        "isolation": {
            "application_writes": False, "polling": False, "dispatch": False, "outbound_sends": False,
        },
        **checks,
    }
    report = json.dumps(evidence, indent=2) + "\n"
    with (workspace / ".recovery-evidence.tmp").open("x") as stream:
        stream.write(report)
        stream.flush()
        os.fsync(stream.fileno())
    (workspace / ".recovery-evidence.tmp").rename(workspace / "recovery-evidence.json")
    sync_directory(workspace)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("archive", "store", "keyring", "workspace"):
        parser.add_argument(f"--{argument}", required=True, type=Path)
    parser.add_argument("--copies", type=Path)
    parser.add_argument("--image", required=True)
    parser.add_argument("--actor", required=True)
    os.umask(0o077)
    try:
        sys.stdout.write(restore(parser.parse_args()))
    except BackupError as exc:
        print(f"Isolated restore failed: {exc}", file=sys.stderr)
        return 1
    except INVALID_SET:
        print("Isolated restore failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
