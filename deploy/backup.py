"""Capture and verify encrypted recovery points without starting the application."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import zipfile


REQUIRED_MEMBERS = {
    "database.dump", "config/deployment.env", "config/compose.yaml",
    "config/compose.resolved.json", "config/Caddyfile", "config/Dockerfile",
}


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



def send(plaintext, client, command, *, timeout=None):
    with tempfile.TemporaryDirectory(prefix="backup-client-") as temporary:
        ciphertext = Path(temporary) / "upload.gpg"
        subprocess.run(
            ["gpg", "--no-options", "--homedir", temporary, "--batch", "--no-tty",
             "--compress-algo", "none", "--recipient-file", client / "recipient.gpg",
             "--output", ciphertext, "--encrypt"],
            stdin=plaintext, stderr=subprocess.DEVNULL, check=True, timeout=timeout,
        )
        with ciphertext.open("rb") as stream:
            result = subprocess.run(
                ["ssh", "-F", client / "ssh_config", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
                 "-oServerAliveInterval=15", "-oServerAliveCountMax=3",
                 "-oConnectTimeout=10", "openscience-recovery", command],
                stdin=stream, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                check=True, timeout=timeout,
            )
    if json.loads(result.stdout).get("state") != "verified":
        raise BackupError("receiver did not verify the upload")
    return result.stdout


def capture(env_file, client):
    project = Path(__file__).resolve().parent.parent
    compose = ["docker", "compose", "--env-file", env_file.resolve(), "-f", "compose.yaml"]
    override = project / "deploy/compose.backup.yaml"
    if override.is_file():
        compose.extend(["-f", str(override)])

    def run(*args, stdout=subprocess.PIPE):
        return subprocess.run(
            [*compose, *args], cwd=project, stdin=subprocess.DEVNULL, stdout=stdout,
            stderr=subprocess.DEVNULL, check=True,
        ).stdout

    with env_file.open("rb") as environment, tempfile.TemporaryDirectory(prefix="backup-capture-") as staging:
        fcntl.flock(environment, fcntl.LOCK_EX | fcntl.LOCK_NB)
        staging = Path(staging)
        archive_path, database = staging / "set.zip", staging / "database.dump"
        resolved = run("config", "--format", "json")
        release = json.loads(resolved)["services"]["django"]["environment"]["DEPLOYMENT_VERSION"]
        runtime_release = run("exec", "-T", "django", "printenv", "DEPLOYMENT_VERSION").decode().strip()
        if release != runtime_release or release in {"", "unknown", "replace-with-release-version"}:
            raise BackupError("set the compatible release on the running deployment")
        config = {name: (project / name).read_bytes() for name in ("compose.yaml", "Caddyfile", "Dockerfile")}
        if override.is_file():
            config["deploy/compose.backup.yaml"] = override.read_bytes()
        config.update({"deployment.env": environment.read(), "compose.resolved.json": resolved})

        running = run("ps", "--services", "--filter", "status=running").decode().splitlines()
        writers = sorted(set(running) & {"django", "poller", "dispatcher", "worker"})
        if "django" not in writers or "postgres" not in running:
            raise BackupError("deployment is not running")
        try:
            run("stop", "--timeout", "60", *writers)
            cutoff = datetime.now(timezone.utc)
            with database.open("wb") as dump:
                run("exec", "-T", "postgres", "sh", "-ec",
                    'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"', stdout=dump)
            with archive_path.open("wb") as documents:
                run("run", "--rm", "--no-deps", "-T", "django", "python", "manage.py", "backup_documents",
                    stdout=documents)
        finally:
            run("start", *writers)

        with zipfile.ZipFile(archive_path, "a") as archive:
            archive.write(database, "database.dump")
            for name, data in config.items():
                archive.writestr(f"config/{name}", data)
            members = {}
            for name in archive.namelist():
                with archive.open(name) as stream:
                    members[name] = file_digest(stream)
            archive.writestr("manifest.json", json.dumps({
                "cutoff": cutoff.isoformat(), "release": release, "files": members,
            }))
        with archive_path.open("rb") as archive:
            sys.stdout.buffer.write(send(archive, client, "receive"))


def terminate(signum, frame):
    raise BackupError("capture interrupted")

@contextmanager
def verified_archive(ciphertext, keyring):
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
                not REQUIRED_MEMBERS <= files.keys()
                or sorted(members) != sorted(["manifest.json", *files])
            ):
                raise BackupError("incomplete recovery point")
            for info in archive.infolist():
                path = PurePosixPath(info.filename)
                if (
                    info.orig_filename != info.filename
                    or path.as_posix() != info.filename
                    or path.is_absolute() or ".." in path.parts or "\\" in info.filename
                    or info.is_dir() or stat.S_ISLNK(info.external_attr >> 16)
                    or info.compress_type != zipfile.ZIP_STORED
                ):
                    raise BackupError("invalid archive member")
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
            yield archive, {"state": "verified", "cutoff": cutoff.isoformat(), "release": release}


def verify(ciphertext, keyring):
    with verified_archive(ciphertext, keyring) as (_, evidence):
        return evidence


INVALID_SET = (BackupError, OSError, subprocess.SubprocessError, zipfile.BadZipFile,
               ValueError, KeyError, TypeError, AttributeError, RuntimeError, EOFError)


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


@contextmanager
def staged_upload(store, source):
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".incoming-", dir=store) as staging:
        pending = Path(staging) / "upload.gpg"
        with pending.open("wb") as stream:
            shutil.copyfileobj(source, stream)
            stream.flush()
            os.fsync(stream.fileno())
        yield pending


def receive(store, keyring, source):
    with staged_upload(store, source) as pending:
        evidence = verify(pending, keyring)
        cutoff = parse_time(evidence["cutoff"])
        upload_id = pending.parent.name.removeprefix(".incoming-")
        name = f"{cutoff:%Y%m%dT%H%M%S%fZ}-{upload_id}.zip.gpg"
        os.rename(pending, store / name)
        sync_directory(store)
    print(json.dumps(evidence))


def read_deletion(path, keyring):
    with tempfile.TemporaryFile() as plaintext:
        decrypt(path, plaintext, keyring)
        plaintext.seek(0)
        evidence = json.load(plaintext)
    if (
        not all(isinstance(evidence[field], str) and evidence[field] for field in ("file_reference", "order_reference"))
        or not isinstance(evidence["channel_copies"], list)
    ):
        raise BackupError("incomplete deletion evidence")
    parse_time(evidence["deleted_at"])
    return evidence


def receive_deletion(store, keyring, source):
    journal = store / "deletions"
    with staged_upload(journal, source) as pending:
        evidence = read_deletion(pending, keyring)
        digest = hashlib.sha256(json.dumps(evidence, sort_keys=True).encode()).hexdigest()
        os.replace(pending, journal / f"{digest}.json.gpg")
        sync_directory(journal)
        sync_directory(store)
    print(json.dumps({"state": "verified"}))


def publish_deletion(evidence, client):
    with tempfile.TemporaryFile() as plaintext:
        plaintext.write(json.dumps(evidence).encode())
        plaintext.seek(0)
        send(plaintext, client, "receive-deletion", timeout=15)


def deletion_records(store, keyring):
    journal = store / "deletions"
    return [read_deletion(path, keyring) for path in sorted(journal.iterdir()) if path.name.endswith(".json.gpg")]


def retrieve_deletions(store, keyring):
    print(json.dumps(deletion_records(store, keyring)))


def status(store, keyring, now):
    for path in sorted(store.glob("*.zip.gpg"), reverse=True):
        try:
            cutoff = parse_time(verify(path, keyring)["cutoff"])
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
    parser.add_argument("--store", type=Path)
    parser.add_argument("--keyring", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("receive")
    commands.add_parser("receive-deletion")
    commands.add_parser("deletions")
    commands.add_parser("ssh-receive")
    commands.add_parser("verify").add_argument("archive", type=Path)
    commands.add_parser("status").add_argument("--now", type=parse_time)
    capture_command = commands.add_parser("capture")
    capture_command.add_argument("--env-file", type=Path, required=True)
    capture_command.add_argument("--client", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "capture":
        signal.signal(signal.SIGTERM, terminate)
        try:
            capture(args.env_file, args.client)
        except INVALID_SET:
            print("Backup capture failed", file=sys.stderr)
            return 1
        return 0
    if args.keyring is None or (args.command != "verify" and args.store is None):
        parser.error("the recovery host requires --keyring and a --store for store operations")
    command = args.command
    if command == "ssh-receive":
        command = os.environ.get("SSH_ORIGINAL_COMMAND")
        if command not in {"receive", "receive-deletion"}:
            parser.error("unsupported transfer command")
    try:
        if command == "status":
            return status(args.store, args.keyring, args.now or datetime.now(timezone.utc))
        if command == "verify":
            print(json.dumps(verify(args.archive, args.keyring)))
        elif command == "receive":
            receive(args.store, args.keyring, sys.stdin.buffer)
        elif command == "receive-deletion":
            receive_deletion(args.store, args.keyring, sys.stdin.buffer)
        else:
            retrieve_deletions(args.store, args.keyring)
        return 0
    except INVALID_SET:
        print("Recovery point rejected", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
