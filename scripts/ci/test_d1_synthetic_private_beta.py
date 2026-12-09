"""Local source-level guards for the synthetic-only hosted proof."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import time
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ".github/workflows/d1-hosted-synthetic-proof.yml"
CONTROLLER = ROOT / "scripts/ci/d1-hosted-synthetic-proof.sh"
FIXTURE = ROOT / "scripts/ci/fixtures/d1-hosted-synthetic"
SHA = "a" * 40


def call(function, *arguments, **overrides):
    env = {
        "PATH": os.environ["PATH"],
        "GITHUB_REPOSITORY": "uniskela/ts6-manager",
        "GITHUB_REPOSITORY_ID": "1347099998",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_REF_PROTECTED": "true",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_ACTOR_ID": "104075208",
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_RUN_ID": "735",
        "GITHUB_WORKFLOW_REF": f"uniskela/ts6-manager/{WORKFLOW}@refs/heads/main",
        "GITHUB_WORKFLOW_SHA": SHA,
        "GITHUB_SHA": SHA,
        "APPROVED_SHA": SHA,
        "RUNNER_ENVIRONMENT": "github-hosted",
        "RUNNER_ARCH": "X64",
        "ImageOS": "ubuntu24",
        "ImageVersion": "20261208.1.0",
    }
    env.update(overrides)
    return subprocess.run(
        ["bash", "-c", 'source "$1"; shift; "$@"', "_", str(CONTROLLER), function, *map(str, arguments)],
        env=env, capture_output=True, text=True, timeout=8,
    )


class SyntheticHarnessTests(unittest.TestCase):
    def test_accept_only_pinned_first_attempt_on_protected_main(self):
        self.assertEqual(call("require_identity").returncode, 0)
        for key, bad in {
            "GITHUB_EVENT_NAME": "pull_request",
            "GITHUB_REPOSITORY_ID": "999999",
            "GITHUB_REF": "refs/heads/topic",
            "GITHUB_REF_PROTECTED": "false",
            "GITHUB_WORKFLOW_REF": "another-workflow",
            "GITHUB_ACTOR_ID": "123",
            "GITHUB_RUN_ATTEMPT": "2",
            "GITHUB_SHA": "b" * 40,
            "APPROVED_SHA": "",
            "RUNNER_ENVIRONMENT": "self-hosted",
            "ImageVersion": "untrusted metadata",
        }.items():
            with self.subTest(key=key):
                self.assertNotEqual(call("require_identity", **{key: bad}).returncode, 0)

    def test_verify_both_blob_and_digest(self):
        sample = b"public inert fixture\n"
        digest = hashlib.sha256(sample).hexdigest()
        oid = hashlib.sha1(b"blob %d\x00" % len(sample) + sample).hexdigest()
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp) / "fixture"
            data.write_bytes(sample)
            self.assertEqual(call("verify_input", data, oid, digest).returncode, 0)
            self.assertNotEqual(call("verify_input", data, "0" * 40, digest).returncode, 0)
            self.assertNotEqual(call("verify_input", data, oid, "0" * 64).returncode, 0)
            data.write_bytes(sample + b"changed")
            self.assertNotEqual(call("verify_input", data, oid, digest).returncode, 0)

    def test_reject_extra_symlink_and_oversize_artifact(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "handoff.age"
            archive.write_bytes(b"test bytes")
            self.assertEqual(call("require_single_artifact", root, 10).returncode, 0)
            self.assertNotEqual(call("require_single_artifact", root, 9).returncode, 0)
            with (root / "extra").open("w") as extra:
                extra.write("harmless")
                self.assertNotEqual(call("require_single_artifact", root, 10).returncode, 0)
            (root / "extra").unlink()
            archive.rename(root / "payload")
            archive.symlink_to("payload")
            self.assertNotEqual(call("require_single_artifact", root, 10).returncode, 0)

    def test_worker_marker_stays_private_and_wrong_status_fails(self):
        marker = "inert-normal-and-error-output"
        with tempfile.TemporaryDirectory() as temp:
            log = Path(temp) / "worker.log"
            log.write_text(f"{marker}\n")
            for cap, seen, status, sink, expected in (
                (100, marker, 73, 0, 0),
                (1, marker, 73, 0, 1),
                (100, "missing", 73, 0, 1),
                (100, marker, 0, 0, 1),
                (100, marker, 73, 1, 1),
            ):
                result = call("verify_worker_result", log, cap, seen, 73, status, sink)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (expected, "", ""))

    def test_resource_summary_allowlists_values_and_rejects_floor_breach(self):
        manifest = FIXTURE / "manifest.json"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            sample = [8192**3, 8192**3]
            rows = [
                [phase, index * 100, sample, [2048, 2048], 2147483648]
                for index, phase in enumerate(("input", "worker", "envelope", "done"))
            ]
            (root / "prove.time").write_text("0.35 1234\n")
            (root / "prove.log").write_text(
                "+1.00 test 'sha256:base'\n+1.10 docker build --platform linux/amd64 fixture\n"
                "inert marker from worker stdout or stderr\n"
                "+1.20 packages/discord-bridge/scripts/container-runtime-test.sh fixture\n"
                "+1.25 packages/discord-bridge/scripts/private-beta-container-test.sh fixture\n"
                "+1.35 test 'sha256:fixture'\n"
            )
            (root / "samples").write_text("\n".join(map(json.dumps, rows)))
            result = call("write_measurement_summary", private=temp, fixture=str(FIXTURE))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("mount_probe_elapsed_ms=", result.stdout)
            self.assertNotIn("inert marker", result.stdout)
            rows[1][2] = [1, 1]
            (root / "samples").write_text("\n".join(map(json.dumps, rows)))
            self.assertNotEqual(call("write_measurement_summary", private=temp, fixture=str(manifest.parent)).returncode, 0)

    @unittest.skipUnless(shutil.which("node"), "Node required for the fixture lifecycle test")
    def test_fixture_writes_minimal_status_and_stops_on_sigterm(self):
        fixture_uri = (FIXTURE / "fixture.mjs").as_uri()
        with tempfile.TemporaryDirectory() as temp:
            status = Path(temp)
            process = subprocess.Popen(
                ["node", "--input-type=module", "-e",
                 f"import {{statusFixture}} from {fixture_uri!r}; statusFixture(process.argv[1]);", temp],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 4
                public = status / "host-status.json"
                while not public.is_file() and process.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertEqual(json.loads(public.read_text()), {
                    "mode": "private-beta", "daveReady": True, "state": "running",
                })
                self.assertEqual(stat.S_IMODE(public.stat().st_mode), 0o644)
                detail = status / "private-beta-status.json"
                self.assertEqual(stat.S_IMODE(detail.stat().st_mode), 0o600)
                self.assertEqual(json.loads(detail.read_text())["events"], [])
                process.terminate()
                self.assertEqual(process.wait(timeout=4), 0)
                self.assertEqual(json.loads(public.read_text())["state"], "stopped")
                self.assertEqual(json.loads(detail.read_text())["state"], "stopped")
                self.assertEqual({path.name for path in status.iterdir()}, {public.name, detail.name})
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    def test_manual_workflow_has_one_literal_ciphertext_upload(self):
        workflow = yaml.load((ROOT / WORKFLOW).read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(workflow["on"], {"workflow_dispatch": ""})
        self.assertEqual(workflow["permissions"], {})
        job, = workflow["jobs"].values()
        self.assertEqual(job["runs-on"], "ubuntu-24.04")
        self.assertEqual(job["permissions"], {"contents": "read"})
        self.assertNotIn("environment", job)
        steps = job["steps"]
        checkout, = [step for step in steps if "actions/checkout@" in step.get("uses", "")]
        self.assertEqual(checkout["with"]["persist-credentials"], "false")
        self.assertEqual(checkout["with"]["sparse-checkout-cone-mode"], "false")
        self.assertEqual(checkout["with"]["sparse-checkout"].splitlines(), [
            "/" + WORKFLOW,
            "/scripts/ci/d1-hosted-synthetic-proof.sh",
            "/scripts/ci/fixtures/d1-hosted-synthetic/",
        ])
        outbound, = [step for step in steps if "upload-artifact@" in step.get("uses", "")]
        self.assertIs(outbound, steps[-1])
        self.assertNotIn("if", outbound)
        self.assertEqual(outbound["with"], {
            "name": "d1-synthetic-proof",
            "path": "${{ runner.temp }}/d1-synthetic-proof-output/handoff.age",
            "if-no-files-found": "error",
            "compression-level": "0",
            "retention-days": "1",
        })
        self.assertNotIn("secrets.", str(workflow))
        self.assertNotIn("actions/cache", str(workflow))

    def test_manifest_allows_only_reviewed_worker_and_named_probe_blobs(self):
        manifest = json.loads((FIXTURE / "manifest.json").read_text())
        worker = "14340624cf08ea4e62ed40c131aa8bae993534fa"
        frozen = "de2209cffe725385f137834c75845f0b2a77b1fd"
        self.assertEqual({(item["commit"], item["path"]) for item in manifest["inputs"]}, {
            *((worker, "scripts/ci/" + file) for file in (
                "d1-enter-worker.sh", "d1-rootless-worker.sh", "d1-offline.Dockerfile", "d1_age.py", "install-d1-age.sh",
            )),
            *((frozen, "packages/discord-bridge/scripts/" + file) for file in (
                "container-runtime-test.sh", "private-beta-container-test.sh",
            )),
        })
        self.assertEqual(len(manifest["inputs"]), 7)
        for name, digest in manifest["fixtures"].items():
            self.assertEqual(hashlib.sha256((FIXTURE / name).read_bytes()).hexdigest(), digest)

    def test_fixture_resolves_patched_native_installer(self):
        lock = yaml.safe_load((FIXTURE / "pnpm-lock.yaml").read_text())
        snapshots = lock["snapshots"]
        self.assertEqual(
            snapshots["@discordjs/opus@0.10.0"]["dependencies"]["@discordjs/node-pre-gyp"],
            "@mapbox/node-pre-gyp@2.0.3",
        )
        self.assertEqual(snapshots["@mapbox/node-pre-gyp@2.0.3"]["dependencies"]["tar"], "8.1.5")
        for section in (lock["packages"], snapshots):
            self.assertEqual({key for key in section if key.startswith("tar@")}, {"tar@8.1.5"})
            self.assertFalse(any(key.startswith(("glob@", "@discordjs/node-pre-gyp@")) for key in section))
