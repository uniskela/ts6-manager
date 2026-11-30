#!/usr/bin/env python3
"""Verify the reviewed D1 application source and this run's owner approval."""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from datetime import datetime, timedelta, timezone

REPO = "uniskela/ts6-manager"
BRANCH = "bridge-d1/discord-voice-lab"
ENVIRONMENT = "discord-bridge-private-beta"
ENVIRONMENT_ID = 25456877030
OWNER_ID = 104075208

# Exact check identities from the sealed #504 integration and publication preflight.
CHECKS = {
    140974674858: ("SonarCloud", "github-advanced-security", "success"),
    140974669173: ("SonarCloud Code Analysis", "sonarqubecloud", "success"),
    140974433921: ("CodeQL", "github-advanced-security", "success"),
    140974326055: ("Kody Code Review", "kody-ai", "skipped"),
    140974316783: ("Repo hygiene (CRLF, shell, compose)", "github-actions", "success"),
    140974316650: ("TypeScript build, typecheck, and tests", "github-actions", "success"),
    140974316582: ("Media cache tests (windows-latest)", "github-actions", "success"),
    140974316531: ("Gitleaks", "github-actions", "success"),
    140974316522: ("Media cache tests (macos-latest)", "github-actions", "success"),
    140974316518: ("Typecheck and verified tests", "github-actions", "success"),
    140974316512: ("semgrep-ce/scan", "github-actions", "success"),
    140974316319: ("Go sidecar test and vet", "github-actions", "success"),
    140974305628: ("semgrep-cloud-platform/scan", "semgrep-code-uniskela", "success"),
    140974305558: ("Analyze (actions)", "github-actions", "success"),
    140974305535: ("Analyze (go)", "github-actions", "success"),
    140974305434: ("Analyze (javascript-typescript)", "github-actions", "success"),
    140974305248: ("Analyze (python)", "github-actions", "success"),
}


def gh_api(path: str):
    result = subprocess.run(["gh", "api", path], capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise ValueError("GitHub metadata request failed")
    return json.loads(result.stdout)


def verify_source(commit: str, confirm: str, approved: str, tree: str, api=gh_api) -> None:
    if (
        not re.fullmatch(r"[0-9a-f]{40}", approved)
        or not re.fullmatch(r"[0-9a-f]{40}", tree)
        or commit != approved
        or confirm != f"publish-private-beta-{approved}"
    ):
        raise ValueError("dispatch does not select the exact approved source")

    root = f"repos/{REPO}"
    pull = api(f"{root}/pulls/504")
    head = pull["head"]
    if (
        pull["state"] != "open"
        or pull["draft"] is not True
        or pull["base"]["ref"] != "main"
        or pull["base"]["repo"]["full_name"] != REPO
        or head["repo"]["full_name"] != REPO
        or head["ref"] != BRANCH
        or head["sha"] != commit
    ):
        raise ValueError("PR #504 is not the approved open draft head")

    revision = api(f"{root}/commits/{commit}")
    if revision["sha"] != commit or revision["commit"]["tree"]["sha"] != tree:
        raise ValueError("source commit or tree does not match")

    result = api(f"{root}/commits/{commit}/check-runs?per_page=100&filter=latest")
    checks = result["check_runs"]
    # A new, repeated, truncated or unknown check requires owner reconciliation.
    if not isinstance(checks, list) or result["total_count"] != len(checks) or len(checks) != len(CHECKS):
        raise ValueError("exact-head CI inventory changed or is incomplete")
    seen = set()
    for check in checks:
        identity = check["id"]
        if (
            identity in seen
            or CHECKS.get(identity) != (check["name"], check["app"]["slug"], check["conclusion"])
            or check["head_sha"] != commit
            or check["status"] != "completed"
        ):
            raise ValueError("exact-head CI check differs from the sealed result")
        seen.add(identity)

    statuses = api(f"{root}/commits/{commit}/status?per_page=100")
    if statuses["sha"] != commit or statuses["total_count"] != 0 or statuses["statuses"] != []:
        raise ValueError("unexpected legacy commit status; owner reconciliation required")


def verify_approval(
    run: str, attempt: str, actor: str, approved_actor: str, subject_digest: str, api=gh_api, *, now=None
) -> None:
    if (
        not re.fullmatch(r"[1-9][0-9]{0,19}", run)
        or not re.fullmatch(r"[1-9][0-9]{0,19}", actor)
        or attempt != "1"
        or actor != approved_actor
        or actor != str(OWNER_ID)
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", subject_digest)
    ):
        raise ValueError("publication requires the pinned owner, first attempt and verified tarball digest")

    reviews = api(f"repos/{REPO}/actions/runs/{run}/approvals")
    if not isinstance(reviews, list):
        raise ValueError("invalid environment approval record")
    matching = [
        review for review in reviews
        if any(
            env["id"] == ENVIRONMENT_ID and env["name"] == ENVIRONMENT
            for env in review["environments"]
        )
    ]
    if (
        len(matching) != 1
        or matching[0]["state"] != "approved"
        or matching[0]["user"]["id"] != OWNER_ID
    ):
        raise ValueError("missing sole D1 owner approval for this run and environment")

    comment = matching[0].get("comment")
    expiry = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"
    grant = re.fullmatch(rf"D1 publish {run} {subject_digest} until ({expiry})", comment or "")
    if not grant:
        raise ValueError("owner approval must identify this run, tarball digest and UTC expiry")
    expires_at = datetime.fromisoformat(grant[1].replace("Z", "+00:00"))
    current_time = datetime.now(timezone.utc) if now is None else now
    if not current_time < expires_at <= current_time + timedelta(hours=1):
        raise ValueError("owner approval is expired or has an expiry more than one hour away")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("source", "approval"))
    args = parser.parse_args()
    env = os.environ
    try:
        if args.operation == "source":
            verify_source(env["COMMIT"], env["CONFIRM"], env["APPROVED_COMMIT"], env["APPROVED_TREE"])
        else:
            verify_approval(env["GITHUB_RUN_ID"], env["GITHUB_RUN_ATTEMPT"], env["GITHUB_ACTOR_ID"],
                            env["APPROVED_PUBLISH_ACTOR_ID"], env["APPROVED_SUBJECT_DIGEST"])
    except (OSError, KeyError, TypeError, ValueError, subprocess.TimeoutExpired):
        raise SystemExit(f"D1 {args.operation} verification failed") from None
    print(f"D1 {args.operation} verification passed")


if __name__ == "__main__":
    main()
