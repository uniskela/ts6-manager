#!/usr/bin/env python3
"""Integration-style checks for private-beta source, GHCR, and attestation helpers."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))

from verify_private_beta_attestation import (
    CERT_IDENTITY,
    PREDICATE_TYPE,
    file_sha256,
    parse_gh_version,
    require_gh_version,
    resolved_subject,
    verify_attestation,
)
from verify_private_beta_ghcr import (
    anonymous_pull_denied,
    require_private_package,
    seal_or_retract,
    verify_after_push,
)
from verify_private_beta_source import CHECKS, ENVIRONMENT, ENVIRONMENT_ID, OWNER_ID, verify_approval, verify_source


ROOT = Path(__file__).resolve().parents[2]
COMMIT = "4e944acb667d3d0c19c5b1ae476652ae4eaa77e2"
REPO = "uniskela/ts6-manager"
WORKFLOW = ROOT / ".github/workflows/publish-discord-bridge-private-beta.yml"


def workflow():
    return yaml.load(WORKFLOW.read_text(), Loader=yaml.BaseLoader)


class FakeProc(SimpleNamespace):
    pass


class FakeGh:
    def __init__(self, routes: dict):
        self.routes = routes

    def __call__(self, args, capture_output=True, text=True):
        path = args[-1]
        if path not in self.routes:
            return FakeProc(returncode=1, stdout="", stderr=f"gh: {path} not found")
        value = self.routes[path]
        if value is None:
            return FakeProc(returncode=1, stdout="", stderr="gh: Not Found (HTTP 404)")
        return FakeProc(returncode=0, stdout=json.dumps(value), stderr="")


def source_routes():
    root = f"repos/{REPO}"
    repo = {"full_name": REPO}
    checks = [
        {"id": key, "name": name, "app": {"slug": app}, "conclusion": conclusion,
         "head_sha": COMMIT, "status": "completed"}
        for key, (name, app, conclusion) in CHECKS.items()
    ]
    return {
        f"{root}/pulls/504": {
            "state": "open", "draft": True, "base": {"ref": "main", "repo": repo},
            "head": {"ref": "bridge-d1/discord-voice-lab", "sha": COMMIT, "repo": repo},
        },
        f"{root}/commits/{COMMIT}": {"sha": COMMIT, "commit": {"tree": {"sha": TREE}}},
        f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest": {
            "total_count": len(checks), "check_runs": checks,
        },
        f"{root}/commits/{COMMIT}/status?per_page=100": {"sha": COMMIT, "total_count": 0, "statuses": []},
    }


TREE = "1234567890abcdef1234567890abcdef12345678"


class SourceVerifyTests(unittest.TestCase):
    def check(self, routes=None):
        verify_source(COMMIT, f"publish-private-beta-{COMMIT}", COMMIT, TREE, api=(routes or source_routes()).__getitem__)

    def test_exact_source_and_checks_pass(self):
        self.check()

    def test_rejects_short_or_wrong_dispatch_and_confirm(self):
        for commit, confirm in (("aaaa", f"publish-private-beta-{COMMIT}"), (COMMIT, "wrong")):
            with self.subTest(commit=commit), self.assertRaises(ValueError):
                verify_source(commit, confirm, COMMIT, TREE, api=source_routes().__getitem__)

    def test_rejects_draft_head_branch_tree_and_check_changes(self):
        root = f"repos/{REPO}"
        cases = [
            (f"{root}/pulls/504", ("state",), "closed"),
            (f"{root}/pulls/504", ("draft",), False),
            (f"{root}/pulls/504", ("head", "ref"), "other"),
            (f"{root}/pulls/504", ("head", "repo", "full_name"), "other/project"),
            (f"{root}/pulls/504", ("head", "sha"), "a" * 40),
            (f"{root}/commits/{COMMIT}", ("commit", "tree", "sha"), "b" * 40),
            (f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest", ("total_count",), 1000),
            (f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest", ("check_runs", 0, "id"), 9),
            (f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest", ("check_runs", 0, "app", "slug"), "other"),
            (f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest", ("check_runs", 0, "status"), "in_progress"),
            (f"{root}/commits/{COMMIT}/check-runs?per_page=100&filter=latest", ("check_runs", 0, "conclusion"), "skipped"),
            (f"{root}/commits/{COMMIT}/status?per_page=100", ("total_count",), 1),
        ]
        for route, path, altered in cases:
            routes = source_routes()
            node = routes[route]
            for part in path[:-1]:
                node = node[part]
            node[path[-1]] = altered
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.check(routes)

    def test_approval_requires_owner_first_attempt_and_exact_run_digest_grant(self):
        env = {"name": ENVIRONMENT, "id": ENVIRONMENT_ID}
        owner = str(OWNER_ID)
        digest = "sha256:" + "a" * 64
        now = datetime(2026, 11, 30, 10, tzinfo=timezone.utc)
        comment = f"D1 publish 321 {digest} until 2026-11-30T10:45:00Z"
        valid = {"user": {"id": OWNER_ID}, "state": "approved", "environments": [env], "comment": comment}
        routes = {f"repos/{REPO}/actions/runs/321/approvals": [valid]}
        verify_approval("321", "1", owner, owner, digest, api=routes.__getitem__, now=now)

        for attempt, actor, approved in (("2", owner, owner), ("1", "12", "12"), ("1", owner, "12")):
            with self.subTest(attempt=attempt, actor=actor, approved=approved), self.assertRaises(ValueError):
                verify_approval("321", attempt, actor, approved, digest, api=routes.__getitem__, now=now)
        for records in ([], [valid, valid], [dict(valid, state="rejected")],
                        [dict(valid, user={"id": 12})], [dict(valid, environments=[dict(env, id=1)])]):
            with self.subTest(records=records), self.assertRaises(ValueError):
                verify_approval("321", "1", owner, owner, digest, api=lambda _path: records, now=now)
        for altered in ("", comment.replace("321", "322"), comment.replace("a" * 64, "b" * 64),
                        comment.replace("10:45", "10:00"), comment.replace("10:45", "11:01")):
            with self.subTest(comment=altered), self.assertRaises(ValueError):
                verify_approval(
                    "321", "1", owner, owner, digest,
                    api=lambda _path: [dict(valid, comment=altered)], now=now,
                )


class FakeResp:
    def __init__(self, status, body=b""):
        self.status = status
        self._body = body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, n=-1):
        return self._body


class FakeOpener:
    def __init__(self, mapping):
        self.mapping = mapping
        self.urls = []

    def __call__(self, req, timeout=30):
        url = req if isinstance(req, str) else req.full_url
        self.urls.append(url)
        for key, (status, body) in self.mapping.items():
            if key in url:
                if status >= 400:
                    raise urllib.error.HTTPError(url, status, "err", hdrs=None, fp=None)
                return FakeResp(status, body)
        raise RuntimeError(url)


PKG = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
PKG_VERSIONS = f"{PKG}/versions?per_page=100&page=1"


def private_package():
    return {"visibility": "private", "name": "ts6-manager/discord-bridge", "package_type": "container",
            "owner": {"login": "uniskela"}}


def private_pkg_gh(**extra):
    routes = {PKG: private_package(), **extra}
    return FakeGh(routes)


def public_pkg_gh(**extra):
    routes = {PKG: {"visibility": "public"}, **extra}
    return FakeGh(routes)


class GhcrTests(unittest.TestCase):
    def test_require_private_rejects_missing_public_and_existing_tag(self):
        tag = f"private-beta-{COMMIT}"
        missing = FakeGh(
            {
                f"users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge": None,
                f"orgs/uniskela/packages/container/ts6-manager%2Fdiscord-bridge": None,
            }
        )
        with self.assertRaises(SystemExit):
            require_private_package("uniskela", "ts6-manager/discord-bridge", tag, runner=missing)
        public = FakeGh(
            {
                f"users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge": {"visibility": "public"},
            }
        )
        with self.assertRaises(SystemExit):
            require_private_package("uniskela", "ts6-manager/discord-bridge", tag, runner=public)
        taken = private_pkg_gh(**{PKG_VERSIONS: [
            {"id": 1, "metadata": {"container": {"tags": [tag]}}},
        ]})
        with self.assertRaises(SystemExit):
            require_private_package("uniskela", "ts6-manager/discord-bridge", tag, runner=taken)

    def test_seal_or_retract_keeps_private_and_retracts_public(self):
        tag = f"private-beta-{COMMIT}"
        pkg = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
        private = FakeGh({pkg: {"visibility": "private"}})
        self.assertEqual(
            seal_or_retract("uniskela", "ts6-manager/discord-bridge", tag, runner=private),
            "visibility=private",
        )
        public = FakeGh(
            {
                pkg: {"visibility": "public"},
                f"{pkg}/versions?per_page=100&page=1": [
                    {"id": 99, "metadata": {"container": {"tags": [tag]}}}
                ],
                f"{pkg}/versions/99": {},
            }
        )
        calls = []

        def recording(args, capture_output=True, text=True):
            calls.append(args)
            return public(args, capture_output=capture_output, text=text)

        with self.assertRaises(SystemExit) as exc:
            seal_or_retract("uniskela", "ts6-manager/discord-bridge", tag, runner=recording)
        self.assertIn("retracted", str(exc.exception))
        self.assertIn("cannot be made private", str(exc.exception))
        self.assertTrue(any("DELETE" in arg for args in calls for arg in args))
        self.assertFalse(any("PATCH" in arg for args in calls for arg in args))

        missing_tag = FakeGh(
            {
                pkg: {"visibility": "public"},
                f"{pkg}/versions?per_page=100&page=1": [{"id": 1, "metadata": {"container": {"tags": []}}}],
            }
        )
        with self.assertRaises(SystemExit) as missing:
            seal_or_retract("uniskela", "ts6-manager/discord-bridge", tag, runner=missing_tag)
        self.assertIn("no version carrying", str(missing.exception))
        self.assertNotIn(f"retracted {tag}", str(missing.exception))

    def test_bearer_flow_fails_on_public_manifest_and_fail_closed(self):
        token = json.dumps({"token": "anon"}).encode()
        gh = private_pkg_gh()
        public = FakeOpener(
            {
                "ghcr.io/token": (200, token),
                "/manifests/": (200, b"{}"),
            }
        )
        with self.assertRaises(SystemExit) as pub:
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=public, runner=gh
            )
        self.assertIn("public", str(pub.exception))
        denied = FakeOpener(
            {
                "ghcr.io/token": (200, token),
                "/manifests/": (401, b""),
            }
        )
        self.assertIn(
            "401",
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=denied, runner=gh
            ),
        )
        boom = FakeOpener({})
        with self.assertRaises(SystemExit):
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=boom, runner=gh
            )

    def test_private_token_endpoint_401_and_403_count_as_denied(self):
        gh = private_pkg_gh()
        for code in (401, 403):
            opener = FakeOpener({"ghcr.io/token": (code, b"")})
            msg = anonymous_pull_denied(
                "uniskela",
                "ts6-manager/discord-bridge",
                "t",
                opener=opener,
                runner=gh,
            )
            self.assertIn(str(code), msg)
            self.assertTrue(any("repository:uniskela/ts6-manager/discord-bridge:pull" in url for url in opener.urls))
            self.assertFalse(any("/manifests/" in url for url in opener.urls))

    def test_token_401_without_private_confirmation_fail_closed(self):
        opener = FakeOpener({"ghcr.io/token": (401, b"")})
        with self.assertRaises(SystemExit) as missing:
            anonymous_pull_denied(
                "uniskela",
                "ts6-manager/discord-bridge",
                "t",
                opener=opener,
                runner=FakeGh({PKG: None, "orgs/uniskela/packages/container/ts6-manager%2Fdiscord-bridge": None}),
            )
        self.assertNotIn("anonymous_token_status", str(missing.exception))
        self.assertIn("missing", str(missing.exception).lower())
        with self.assertRaises(SystemExit) as public:
            anonymous_pull_denied(
                "uniskela",
                "ts6-manager/discord-bridge",
                "t",
                opener=FakeOpener({"ghcr.io/token": (401, b"")}),
                runner=public_pkg_gh(),
                visibility="public",
            )
        self.assertIn("without private package confirmation", str(public.exception))

    def test_token_endpoint_fail_closed_on_malformed_rate_limit_and_transport(self):
        gh = private_pkg_gh()
        malformed = FakeOpener({"ghcr.io/token": (200, b"{")})
        with self.assertRaises(SystemExit) as bad:
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=malformed, runner=gh
            )
        self.assertIn("malformed", str(bad.exception).lower())
        limited = FakeOpener({"ghcr.io/token": (429, b"")})
        with self.assertRaises(SystemExit) as rate:
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=limited, runner=gh
            )
        self.assertIn("429", str(rate.exception))
        unexpected = FakeOpener({"ghcr.io/token": (500, b"")})
        with self.assertRaises(SystemExit) as boom:
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=unexpected, runner=gh
            )
        self.assertIn("500", str(boom.exception))
        transport = FakeOpener({})
        with self.assertRaises(SystemExit) as down:
            anonymous_pull_denied(
                "uniskela", "ts6-manager/discord-bridge", "t", opener=transport, runner=gh
            )
        self.assertIn("failed closed", str(down.exception))

    def test_verify_after_push_retracts_anonymous_200_not_other_versions(self):
        tag = f"private-beta-{COMMIT}"
        pkg = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
        gh = FakeGh(
            {
                pkg: {"visibility": "private"},
                f"{pkg}/versions?per_page=100&page=1": [
                    {"id": 99, "metadata": {"container": {"tags": [tag]}}},
                    {"id": 1, "metadata": {"container": {"tags": ["keep-me"]}}},
                    {"id": 2, "metadata": {"container": {"tags": [tag, "other"]}}},
                ],
                f"{pkg}/versions/99": {},
            }
        )
        calls = []

        def recording(args, capture_output=True, text=True):
            calls.append(args)
            return gh(args, capture_output=capture_output, text=text)

        opener = FakeOpener(
            {
                "ghcr.io/token": (200, json.dumps({"token": "anon"}).encode()),
                "/manifests/": (200, b"{}"),
            }
        )
        with self.assertRaises(SystemExit) as exc:
            verify_after_push(
                "uniskela",
                "ts6-manager/discord-bridge",
                tag,
                runner=recording,
                opener=opener,
            )
        msg = str(exc.exception)
        self.assertIn("anonymous pull succeeded", msg)
        self.assertIn(f"retracted {tag}", msg)
        self.assertIn("refused to delete unrelated versions", msg)
        deleted = [args[-1] for args in calls if "--method" in args and "DELETE" in args]
        self.assertEqual(deleted, [f"{pkg}/versions/99"])

    def test_verify_after_push_private_denied_does_not_retract(self):
        tag = f"private-beta-{COMMIT}"
        pkg = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
        gh = FakeGh(
            {
                pkg: {"visibility": "private"},
                f"{pkg}/versions?per_page=100&page=1": [
                    {"id": 99, "metadata": {"container": {"tags": [tag]}}},
                ],
                f"{pkg}/versions/99": {},
            }
        )
        calls = []

        def recording(args, capture_output=True, text=True):
            calls.append(args)
            return gh(args, capture_output=capture_output, text=text)

        opener = FakeOpener(
            {
                "ghcr.io/token": (200, json.dumps({"token": "anon"}).encode()),
                "/manifests/": (401, b""),
            }
        )
        msg = verify_after_push(
            "uniskela",
            "ts6-manager/discord-bridge",
            tag,
            runner=recording,
            opener=opener,
        )
        self.assertIn("visibility=private", msg)
        self.assertFalse(any("--method" in args and "DELETE" in args for args in calls))

    def test_verify_after_push_private_token_401_does_not_retract(self):
        tag = f"private-beta-{COMMIT}"
        gh = FakeGh(
            {
                PKG: {"visibility": "private"},
                PKG_VERSIONS: [{"id": 99, "metadata": {"container": {"tags": [tag]}}}],
                f"{PKG}/versions/99": {},
            }
        )
        calls = []

        def recording(args, capture_output=True, text=True):
            calls.append(args)
            return gh(args, capture_output=capture_output, text=text)

        msg = verify_after_push(
            "uniskela",
            "ts6-manager/discord-bridge",
            tag,
            runner=recording,
            opener=FakeOpener({"ghcr.io/token": (401, b"")}),
        )
        self.assertIn("visibility=private", msg)
        self.assertIn("401", msg)
        self.assertFalse(any("--method" in args and "DELETE" in args for args in calls))

    def test_verify_after_push_retracts_when_api_says_public_even_if_token_401(self):
        tag = f"private-beta-{COMMIT}"
        gh = FakeGh(
            {
                PKG: {"visibility": "public"},
                PKG_VERSIONS: [{"id": 99, "metadata": {"container": {"tags": [tag]}}}],
                f"{PKG}/versions/99": {},
            }
        )
        calls = []

        def recording(args, capture_output=True, text=True):
            calls.append(args)
            return gh(args, capture_output=capture_output, text=text)

        with self.assertRaises(SystemExit) as exc:
            verify_after_push(
                "uniskela",
                "ts6-manager/discord-bridge",
                tag,
                runner=recording,
                opener=FakeOpener({"ghcr.io/token": (401, b"")}),
            )
        msg = str(exc.exception)
        self.assertIn("visibility='public'", msg)
        self.assertIn(f"retracted {tag}", msg)
        self.assertTrue(any("--method" in args and "DELETE" in args for args in calls))

    def test_verify_after_push_packages_api_failure_fail_closed_no_retract(self):
        tag = f"private-beta-{COMMIT}"

        def failing(args, capture_output=True, text=True):
            return FakeProc(returncode=1, stdout="", stderr="gh: API rate limit exceeded (HTTP 403)")

        with self.assertRaises(SystemExit) as exc:
            verify_after_push(
                "uniskela",
                "ts6-manager/discord-bridge",
                tag,
                runner=failing,
                opener=FakeOpener({"ghcr.io/token": (401, b"")}),
            )
        self.assertIn("rate limit", str(exc.exception).lower())
        self.assertNotIn("retracted", str(exc.exception))

    def test_verify_after_push_keeps_exposure_if_retract_listing_fails(self):
        tag = f"private-beta-{COMMIT}"
        pkg = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
        gh = FakeGh({pkg: {"visibility": "private"}})
        opener = FakeOpener(
            {
                "ghcr.io/token": (200, json.dumps({"token": "anon"}).encode()),
                "/manifests/": (200, b"{}"),
            }
        )
        with self.assertRaises(SystemExit) as exc:
            verify_after_push(
                "uniskela",
                "ts6-manager/discord-bridge",
                tag,
                runner=gh,
                opener=opener,
            )
        msg = str(exc.exception)
        self.assertIn("anonymous pull succeeded", msg)
        self.assertIn("retract failed:", msg)

    def test_verify_after_push_reports_delete_failure(self):
        tag = f"private-beta-{COMMIT}"
        pkg = "users/uniskela/packages/container/ts6-manager%2Fdiscord-bridge"
        gh = FakeGh(
            {
                pkg: {"visibility": "private"},
                f"{pkg}/versions?per_page=100&page=1": [
                    {"id": 99, "metadata": {"container": {"tags": [tag]}}},
                ],
            }
        )
        opener = FakeOpener(
            {
                "ghcr.io/token": (200, json.dumps({"token": "anon"}).encode()),
                "/manifests/": (200, b"{}"),
            }
        )
        with self.assertRaises(SystemExit) as exc:
            verify_after_push(
                "uniskela",
                "ts6-manager/discord-bridge",
                tag,
                runner=gh,
                opener=opener,
            )
        self.assertIn("DELETE failed", str(exc.exception))

    def test_version_pages_fail_closed_and_check_past_first_page(self):
        def version(identity, *tags):
            return {"id": identity, "metadata": {"container": {"tags": list(tags)}}}

        tag = f"private-beta-{COMMIT}"
        page1 = [version(number) for number in range(1, 101)]
        page2 = PKG_VERSIONS[:-1] + "2"
        require_private_package("uniskela", "ts6-manager/discord-bridge", tag,
                                runner=private_pkg_gh(**{PKG_VERSIONS: page1, page2: []}))
        for response in (None, {"message": "Forbidden"}, [version(101, tag)], [version(1)], [{"id": 101}]):
            with self.subTest(response=response), self.assertRaises(SystemExit):
                require_private_package("uniskela", "ts6-manager/discord-bridge", tag,
                                        runner=private_pkg_gh(**{PKG_VERSIONS: page1, page2: response}))
        for status in (403, 404, 429):
            def denied(args, capture_output=True, text=True):
                if args[-1] == PKG:
                    return private_pkg_gh()(args)
                return FakeProc(returncode=1, stdout="", stderr=f"HTTP {status}")

            with self.subTest(status=status), self.assertRaises(SystemExit):
                require_private_package("uniskela", "ts6-manager/discord-bridge", tag, runner=denied)

    def test_post_push_privacy_runs_even_when_verification_fails(self):
        steps = workflow()["jobs"]["publish"]["steps"]
        runs = [step.get("run", "") for step in steps]
        push = next(step for step in steps if step.get("id") == "push")
        manifest = next(step for step in steps if step.get("run", "").endswith(" published-image"))
        privacy = next(step for step in steps if step.get("run", "").endswith(" verify-privacy"))
        self.assertIn("docker push", push["run"])
        self.assertIn('2>&1', push["run"])
        self.assertLess(steps.index(push), steps.index(manifest))
        self.assertLess(steps.index(manifest), steps.index(privacy))
        self.assertIn("always()", privacy["if"])
        for outcome in ("success", "failure", "cancelled"):
            self.assertIn(f"steps.push.outcome == '{outcome}'", privacy["if"])
        self.assertTrue(runs[-1].endswith(" publication-summary"))


class VerifyGh:
    def __init__(self, payload=None, version="gh version 2.102.0 (2026-09-30)\n", identity=CERT_IDENTITY, predicate=PREDICATE_TYPE, returncode=0, stderr=""):
        self.payload = payload or []
        self.version = version
        self.identity = identity
        self.predicate = predicate
        self.returncode = returncode
        self.stderr = stderr
        self.last_verify = None

    def __call__(self, args, capture_output=True, text=True):
        if args[:2] == ["gh", "--version"]:
            return FakeProc(returncode=0, stdout=self.version, stderr="")
        self.last_verify = args
        if args[1:3] != ["attestation", "verify"]:
            return FakeProc(returncode=1, stdout="", stderr="unexpected gh invocation")
        ident = args[args.index("--cert-identity") + 1] if "--cert-identity" in args else ""
        pred = args[args.index("--predicate-type") + 1] if "--predicate-type" in args else ""
        if ident != self.identity:
            return FakeProc(returncode=1, stdout="", stderr="certificate identity mismatch")
        if pred != self.predicate:
            return FakeProc(returncode=1, stdout="", stderr="predicate type mismatch")
        if self.returncode != 0:
            return FakeProc(returncode=self.returncode, stdout="", stderr=self.stderr)
        return FakeProc(returncode=0, stdout=json.dumps(self.payload), stderr="")


class AttestationTests(unittest.TestCase):
    def _tarball(self):
        tmp = tempfile.TemporaryDirectory()
        path = str(Path(tmp.name) / "image.tar.gz")
        Path(path).write_bytes(b"image-bytes")
        self.addCleanup(tmp.cleanup)
        return path, file_sha256(path)

    def _payload(self, digest, source_sha=COMMIT):
        return [
            {
                "verificationResult": {
                    "statement": {
                        "predicate": {"source_sha": source_sha},
                        "subject": [{"name": "image.tar.gz", "digest": {"sha256": digest}}],
                    }
                }
            }
        ]

    def test_require_gh_102(self):
        self.assertEqual(parse_gh_version("gh version 2.102.0 (2026-09-30)\n"), (2, 102, 0))
        with self.assertRaises(SystemExit):
            require_gh_version(runner=lambda args, **kw: FakeProc(returncode=0, stdout="gh version 2.101.0\n", stderr=""))
        help_text = subprocess.check_output(["gh", "attestation", "verify", "--help"], text=True)
        self.assertGreaterEqual(parse_gh_version(subprocess.check_output(["gh", "--version"], text=True)), (2, 102, 0))
        self.assertIn("--cert-identity", help_text)
        self.assertIn("--source-ref", help_text)

    def test_passes_cert_identity_and_source_ref(self):
        path, digest = self._tarball()
        runner = VerifyGh(payload=self._payload(digest))
        msg = verify_attestation(path, COMMIT, REPO, runner=runner)
        self.assertIn(COMMIT, msg)
        args = runner.last_verify
        self.assertIn("--cert-identity", args)
        self.assertEqual(args[args.index("--cert-identity") + 1], CERT_IDENTITY)
        self.assertIn("--source-ref", args)
        self.assertEqual(args[args.index("--source-ref") + 1], "refs/heads/main")
        self.assertEqual(args[args.index("--predicate-type") + 1], PREDICATE_TYPE)
        self.assertNotIn("--signer-workflow", args)

    def test_rejects_wrong_signer_predicate_sha_digest_and_missing(self):
        path, digest = self._tarball()
        cases = {
            "wrong_signer": {
                "cert_identity": "https://github.com/evil/repo/.github/workflows/x.yml@refs/heads/main",
                "runner": VerifyGh(payload=self._payload(digest)),
            },
            "wrong_predicate": {
                "runner": VerifyGh(returncode=1, stderr="predicate type mismatch"),
            },
            "wrong_sha": {"runner": VerifyGh(payload=self._payload(digest, source_sha="00" * 20))},
            "mismatched_digest": {"runner": VerifyGh(payload=self._payload("ab" * 32))},
            "missing": {"runner": VerifyGh(returncode=1, stderr="no attestation")},
            "old_gh": {"runner": VerifyGh(version="gh version 2.101.0\n", payload=self._payload(digest))},
        }
        for label, kwargs in cases.items():
            with self.subTest(label), self.assertRaises(SystemExit):
                verify_attestation(path, COMMIT, REPO, **kwargs)

    def test_resolved_subject_rejects_traversal_wrong_name_and_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "image.tar.gz").write_bytes(b"x")
            with self.assertRaises(SystemExit):
                resolved_subject(str(root / ".." / "image.tar.gz"))
            with self.assertRaises(SystemExit):
                resolved_subject(str(root / "other.tar.gz"))
            secret = root / "secret.bin"
            secret.write_bytes(b"x")
            link = root / "image.tar.gz"
            link.unlink()
            link.symlink_to(secret)
            with self.assertRaises(SystemExit):
                resolved_subject(str(link))
            link.unlink()
            (root / "image.tar.gz").write_bytes(b"x")
            self.assertEqual(resolved_subject(str(root / "image.tar.gz")).name, "image.tar.gz")


if __name__ == "__main__":
    unittest.main()
