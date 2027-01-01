"""Rehearse an application release against an isolated deployment."""

import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess

from backup import INVALID_SET, verify

ROOT = Path(__file__).resolve().parent.parent
APPLICATIONS = ("django", "worker", "dispatcher", "poller")


class ReleaseError(Exception):
    pass


def kiri(*args, env=None):
    return subprocess.run(
        ["kiri", *args], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        timeout=90, check=True,
    ).stdout


def image_info(reference):
    image, = json.loads(kiri("image", "inspect", reference))
    release = (image["Config"].get("Labels") or {}).get("openscience.release", "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", release):
        raise ReleaseError("image_release_label")
    return {"image": image["Id"], "release": release}


def compose_for(env_file, image):
    environment = {
        **os.environ,
        "OPENSCIENCE_RELEASE_IMAGE": image["image"],
        "DEPLOYMENT_VERSION": image["release"],
    }

    def compose(*args):
        return kiri(
            "compose", "--env-file", str(env_file.resolve()),
            "-f", "compose.yaml", "-f", "deploy/compose.release.yaml", *args,
            env=environment,
        )

    return compose


def isolated_configuration(compose):
    config = json.loads(compose("config", "--format", "json"))
    if not re.fullmatch(r"openscience-test(?:-[a-z0-9]+)*", config["name"]):
        raise ReleaseError("isolated_deployment")
    if any(service["labels"]["openscience.environment"] != "test"
           for service in config["services"].values()):
        raise ReleaseError("isolated_deployment")


def running(compose, service):
    return compose("ps", "--status", "running", "-q", service).split()


def rollout(compose, workers):
    start = ("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "45")
    compose(*start, "--scale", f"worker={workers}", "worker", "django", "dispatcher")
    compose("stop", "--timeout", "10", "poller")
    if running(compose, "poller"):
        raise ReleaseError("prior_poller_still_running")
    compose(*start, "--scale", "poller=1", "poller")
    if len(running(compose, "poller")) != 1:
        raise ReleaseError("single_poller")


def running_application(compose, expected):
    app = {service: running(compose, service) for service in APPLICATIONS}
    if not all(app.values()) or len(app["poller"]) != 1:
        raise ReleaseError("running_application")
    containers = json.loads(kiri("inspect", *(cid for ids in app.values() for cid in ids)))
    if any(container["Image"] != expected["image"] or
           container["Config"]["Labels"]["openscience.environment"] != "test"
           for container in containers):
        raise ReleaseError("current_application_image")
    return len(app["worker"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["upgrade", "rollback"])
    for argument in ("env-file", "archive", "keyring"):
        parser.add_argument(f"--{argument}", required=True, type=Path)
    for argument in ("current", "candidate"):
        parser.add_argument(f"--{argument}", required=True)
    parser.add_argument("--migration-compatibility")
    parser.add_argument("--rollback-compatibility")
    args = parser.parse_args()
    if args.action == "upgrade" and args.migration_compatibility is None:
        parser.error("upgrade requires --migration-compatibility")
    if args.action == "rollback" and args.rollback_compatibility is None:
        parser.error("rollback requires --rollback-compatibility")

    report = {}

    def finish(outcome, failure=None):
        report["outcome"] = outcome
        if failure:
            report["failed_checks"] = [failure]
        print(json.dumps(report))
        return int(failure is not None)

    try:
        point = verify(args.archive, args.keyring)
    except INVALID_SET:
        return finish("blocked", "restorable_recovery_point")
    report["recovery_point"] = point
    compatibility = (
        args.migration_compatibility
        if args.action == "upgrade"
        else args.rollback_compatibility
    )
    compatibility_check = (
        "migration_compatibility"
        if args.action == "upgrade"
        else "rollback_compatibility"
    )
    if compatibility != "compatible":
        if args.action == "upgrade":
            return finish("blocked", compatibility_check)
        phase = "release_plan"
        try:
            with args.env_file.open("rb") as environment:
                fcntl.flock(environment, fcntl.LOCK_EX | fcntl.LOCK_NB)
                current = report["current"] = image_info(args.current)
                candidate = report["candidate"] = image_info(args.candidate)
                if current == candidate or current["release"] == candidate["release"]:
                    raise ReleaseError("distinct_releases")
                age = datetime.now(timezone.utc) - datetime.fromisoformat(point["cutoff"])
                if point["release"] != current["release"] or not timedelta(0) <= age < timedelta(days=1):
                    raise ReleaseError("current_release_recovery_point")
                compose = compose_for(args.env_file, current)
                isolated_configuration(compose)
                report["environment"] = "test"
                running_application(compose, candidate)
                compose("stop", "--timeout", "10", "poller")
                compose("stop", "--timeout", "10", "dispatcher", "worker")
                compose("stop", "--timeout", "10", "django")
                if any(running(compose, service) for service in APPLICATIONS):
                    raise ReleaseError("paused_application")
                report["paused"] = True
        except ReleaseError as error:
            return finish("blocked", str(error))
        except (INVALID_SET, OSError, subprocess.SubprocessError):
            return finish("blocked", phase)
        return finish("blocked", compatibility_check)
    report[compatibility_check] = compatibility

    phase = "release_plan"
    try:
        with args.env_file.open("rb") as environment:
            fcntl.flock(environment, fcntl.LOCK_EX | fcntl.LOCK_NB)
            current = report["current"] = image_info(args.current)
            candidate = report["candidate"] = image_info(args.candidate)
            if current == candidate or current["release"] == candidate["release"]:
                raise ReleaseError("distinct_releases")
            age = datetime.now(timezone.utc) - datetime.fromisoformat(point["cutoff"])
            if point["release"] != current["release"] or not timedelta(0) <= age < timedelta(days=1):
                raise ReleaseError("current_release_recovery_point")

            target = current if args.action == "rollback" else candidate
            compose = compose_for(args.env_file, target)
            isolated_configuration(compose)
            report["environment"] = "test"
            deployed = candidate if args.action == "rollback" else current
            workers = running_application(compose, deployed)

            if args.action == "upgrade":
                phase = "migration"
                compose("run", "--rm", "--no-deps", "-T", "--pull", "never", "django",
                        "python", "manage.py", "migrate", "--noinput")
            phase = "rollout"
            rollout(compose, workers)
    except ReleaseError as error:
        return finish("blocked" if phase == "release_plan" else "failed", str(error))
    except INVALID_SET:
        return finish("blocked" if phase == "release_plan" else "failed", phase)
    return finish("rolled_back" if args.action == "rollback" else "deployed")


if __name__ == "__main__":
    raise SystemExit(main())
