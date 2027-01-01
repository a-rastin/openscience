"""Capture and verify encrypted recovery points without starting the application."""

import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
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
    parser.add_argument("--store", type=Path)
    parser.add_argument("--keyring", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("receive")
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
    if args.store is None or args.keyring is None:
        parser.error("--store and --keyring are required on the recovery host")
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
