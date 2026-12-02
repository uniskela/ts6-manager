#!/usr/bin/env python3
import copy
import gzip
import hashlib
import io
import json
import stat
import tarfile
import tempfile
import unittest
import warnings
import zipfile
from datetime import datetime, timezone
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError

import verify_confidential_private_beta_handoff as handoff

COMMIT = "a" * 40
TREE = "b" * 40
STAGE_SHA = "c" * 40
PUBLIC_SHA = "d" * 40
TAG = f"private-beta-{COMMIT}"
IMAGE = f"{handoff.IMAGE}:{TAG}"
STAGE_REPO = "uniskela/synthetic-staging"
NOW = datetime(2026, 11, 29, tzinfo=timezone.utc)
UNCOMPRESSED = (b"first synthetic layer", b"second synthetic layer")
INDEX_TYPE = "application/vnd.oci.image.index.v1+json"
MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json"
CONFIG_TYPE = "application/vnd.oci.image.config.v1+json"
GZIP_LAYER_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip"


def digest(content):
    return f"sha256:{hashlib.sha256(content).hexdigest()}"


def stage_fixture(env):
    identity = handoff.staging_identity(env)
    repo = {"id": 7, "full_name": STAGE_REPO, "private": True}
    actor = {"id": 9}
    prefix = f"repos/{STAGE_REPO}"
    artifact = {
        "id": 11, "name": handoff.ARTIFACT, "digest": digest(b"synthetic zip"), "size_in_bytes": 13,
        "expired": False, "expires_at": "2026-11-30T00:00:00Z",
        "workflow_run": {"id": 10, "repository_id": 7, "head_repository_id": 7, "head_branch": "main",
                         "head_sha": STAGE_SHA},
    }
    paths = {
        "repo": prefix, "workflow": f"{prefix}/actions/workflows/8", "run": f"{prefix}/actions/runs/10",
        "listing": f"{prefix}/actions/runs/10/artifacts?per_page=100", "artifact": f"{prefix}/actions/artifacts/11",
    }
    records = {
        paths["repo"]: {**repo, "visibility": "private", "default_branch": "main"},
        paths["workflow"]: {"id": 8, "state": "active", "path": handoff.STAGING_WORKFLOW},
        paths["run"]: {
            "id": 10, "workflow_id": 8, "path": f"{handoff.STAGING_WORKFLOW}@main", "head_branch": "main",
            "head_sha": STAGE_SHA, "event": "workflow_dispatch", "status": "completed", "conclusion": "success",
            "run_attempt": 1, "repository": repo, "head_repository": repo, "actor": actor,
            "triggering_actor": dict(actor),
        },
        paths["listing"]: {"total_count": 1, "artifacts": [copy.deepcopy(artifact)]},
        paths["artifact"]: artifact,
    }
    return identity, paths, records


def synthetic_image(*, classic=False, reverse=False, extra_platform=False, tag=IMAGE, revision=COMMIT,
                    truncate_layer=False):
    files = {}

    def add_json(name, payload):
        files[name] = json.dumps(payload).encode()

    def add_blob(content, media_type):
        sha = digest(content)
        files[handoff.blob_path(sha)] = content
        return {"digest": sha, "size": len(content), "mediaType": media_type}

    diff_ids = [digest(layer) for layer in UNCOMPRESSED]
    layer_descriptors, classic_sources, layer_paths = [], {}, []
    for layer, diff_id in zip(UNCOMPRESSED, diff_ids):
        blob = gzip.compress(layer, mtime=0)
        if classic:
            raw = add_blob(layer, handoff.RAW_LAYER)
            layer_paths.append(handoff.blob_path(raw["digest"]))
            source = {"digest": digest(blob), "size": len(blob), "mediaType": GZIP_LAYER_TYPE}
            classic_sources[diff_id] = source
            layer_descriptors.append(source)
            legacy = json.dumps({"id": hashlib.sha256(layer).hexdigest(), "os": "linux"}).encode()
            add_blob(legacy, CONFIG_TYPE)
        else:
            desc = add_blob(blob[:-2] if truncate_layer else blob, GZIP_LAYER_TYPE)
            layer_paths.append(handoff.blob_path(desc["digest"]))
            layer_descriptors.append(desc)
    config = {
        "os": "linux", "architecture": "amd64",
        "rootfs": {"type": "layers", "diff_ids": diff_ids},
        "config": {"Labels": {"org.opencontainers.image.revision": revision}},
    }
    config_descriptor = add_blob(json.dumps(config).encode(), CONFIG_TYPE)
    image_manifest = {"schemaVersion": 2, "config": config_descriptor, "layers": layer_descriptors}
    desc = add_blob(json.dumps(image_manifest).encode(), MANIFEST_TYPE)
    desc["annotations"] = {
        "io.containerd.image.name": tag, "org.opencontainers.image.ref.name": tag.rsplit(":", 1)[1],
    }
    extra = [{**desc, "platform": {"architecture": "arm64", "os": "linux"}}] if extra_platform else []
    add_json("index.json", {"schemaVersion": 2, "mediaType": INDEX_TYPE, "manifests": [desc, *extra]})
    add_json("oci-layout", {"imageLayoutVersion": "1.0.0"})
    docker = {"Config": handoff.blob_path(config_descriptor["digest"]), "RepoTags": [tag],
              "Layers": layer_paths[::-1] if reverse else layer_paths}
    if classic:
        docker["LayerSources"] = classic_sources
        add_json("repositories", {handoff.IMAGE: {TAG: diff_ids[-1].removeprefix("sha256:")}})
    add_json("manifest.json", [docker])
    contents = io.BytesIO()
    with tarfile.open(fileobj=contents, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mtime = 1.5
            tar.addfile(member, io.BytesIO(data))
    return gzip.compress(contents.getvalue(), mtime=0), config_descriptor["digest"], diff_ids


class HandoffTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.env = {
            "RUNNER_TEMP": temporary.name, "GITHUB_OUTPUT": str(Path(temporary.name) / "output"),
            "STAGING_REPO": STAGE_REPO, "STAGING_REPO_ID": "7", "STAGING_WORKFLOW_ID": "8",
            "STAGING_WORKFLOW_REF": STAGE_SHA, "STAGING_ACTOR_ID": "9", "STAGING_RUN": "10",
            "APPROVED_STAGING_RUN": "10", "STAGING_ARTIFACT": "11", "APPROVED_STAGING_ARTIFACT": "11",
            "APPROVED_PUBLIC_WORKFLOW_SHA": PUBLIC_SHA, "GITHUB_WORKFLOW_SHA": PUBLIC_SHA,
            "GITHUB_SHA": PUBLIC_SHA, "GITHUB_REPOSITORY": handoff.REPO, "GITHUB_REF": handoff.SOURCE_REF,
            "GITHUB_WORKFLOW_REF": f"{handoff.REPO}/{handoff.PUBLIC_WORKFLOW}@{handoff.SOURCE_REF}",
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_RUN_ID": "12", "GITHUB_RUN_ATTEMPT": "1",
            "APPROVED_COMMIT": COMMIT, "APPROVED_TREE": TREE, "IMAGE_NAME": handoff.IMAGE, "SOURCE_PR": "504",
        }
        self.scratch = handoff.scratch(self.env)
        self.scratch.mkdir()

    def test_exact_staging_identity_and_metadata(self):
        identity, _, records = stage_fixture(self.env)
        result = handoff.check_staging(records.__getitem__, identity, NOW)
        self.assertEqual(result["archive_digest"], digest(b"synthetic zip"))
        self.assertEqual(result["artifact_id"], 11)
        self.assertEqual(result["run_id"], 10)
        for name, value in (("STAGING_RUN", "14"), ("STAGING_ACTOR_ID", " 9"), ("STAGING_ARTIFACT", "01")):
            with self.subTest(name=name), self.assertRaises(handoff.VerificationError):
                handoff.staging_identity({**self.env, name: value})

    def test_staging_rejects_mismatched_privacy_workflow_actor_run_and_artifact(self):
        for key, overrides in (
            ("repo", {"private": False}), ("repo", {"id": 6}),
            ("workflow", {"path": ".github/workflows/wrong.yml"}), ("workflow", {"state": "disabled_manually"}),
            ("run", {"id": 14}), ("run", {"run_attempt": 2}), ("run", {"actor": {"id": 6}}),
            ("run", {"triggering_actor": {"id": 6}}), ("run", {"head_branch": "side"}),
            ("run", {"path": f"{handoff.STAGING_WORKFLOW}@side"}), ("run", {"head_sha": "a" * 40}),
            ("run", {"event": "push"}), ("run", {"conclusion": "failure"}),
            ("listing", {"total_count": 2}), ("listing", {"artifacts": []}),
            ("artifact", {"expired": True}), ("artifact", {"expires_at": "2026-11-28T23:59:59Z"}),
            ("artifact", {"digest": "invalid"}), ("artifact", {"name": "unexpected"}),
            ("artifact", {"workflow_run": {"id": 14, "repository_id": 7, "head_repository_id": 7,
                                          "head_branch": "main", "head_sha": STAGE_SHA}}),
        ):
            with self.subTest(key=key, overrides=overrides):
                identity, paths, records = stage_fixture(self.env)
                records[paths[key]].update(overrides)
                if key == "artifact":
                    records[paths["listing"]]["artifacts"][0].update(overrides)
                with self.assertRaises(handoff.VerificationError):
                    handoff.check_staging(records.__getitem__, identity, NOW)

    def test_download_checks_redirect_and_withholds_authorization_from_storage(self):
        body = b"synthetic zip"
        identity = {**handoff.staging_identity(self.env), "archive_size": len(body), "archive_digest": digest(body)}

        class Response(io.BytesIO):
            status = 200

        class Opener:
            def __init__(self, location):
                self.location = location
                self.calls = []

            def open(self, request, timeout):
                self.calls.append(request)
                if len(self.calls) == 1:
                    headers = Message()
                    headers.add_header("Location", self.location)
                    raise HTTPError(request.full_url, 302, "redirect", headers, None)
                return Response(body)

        target = self.scratch / "artifact.zip"
        opener = Opener("https://example.blob.core.windows.net/artifact?synthetic")
        handoff.download_archive(opener, identity, "synthetic-credential", target)
        self.assertEqual(target.read_bytes(), body)
        self.assertTrue(opener.calls[0].has_header("Authorization"))
        self.assertFalse(opener.calls[1].has_header("Authorization"))
        opener = Opener("https://example.blob.core.windows.net.invalid/artifact")
        with self.assertRaises(handoff.VerificationError):
            handoff.download_archive(opener, identity, "synthetic-credential", target)
        self.assertEqual(len(opener.calls), 1)

    def write_zip(self, entries):
        archive = self.scratch / "artifact.zip"
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message="Duplicate name:")
            with zipfile.ZipFile(archive, "w") as out:
                for name, data in entries:
                    out.writestr(name, data)
        return {"archive_size": archive.stat().st_size, "archive_digest": digest(archive.read_bytes())}

    def test_zip_rejects_tampering_traversal_symlinks_duplicates_and_unexpected_files(self):
        symlink = zipfile.ZipInfo("receipt.json")
        symlink.create_system = 3
        symlink.external_attr = (stat.S_IFLNK | 0o700) << 16
        for entries in (
            [(handoff.SUBJECT, b"image"), ("../receipt.json", b"receipt")],
            [(handoff.SUBJECT, b"image"), ("/receipt.json", b"receipt")],
            [(handoff.SUBJECT, b"image"), (symlink, b"receipt")],
            [(handoff.SUBJECT, b"image"), (handoff.SUBJECT, b"image")],
            [(handoff.SUBJECT, b"image"), ("receipt.json", b"receipt"), ("other", b"extra")],
        ):
            with self.subTest(entries=[name for name, _ in entries]), self.assertRaises(handoff.VerificationError):
                handoff.extract_pair(self.scratch, self.write_zip(entries))
        good = self.write_zip([(handoff.SUBJECT, b"image"), ("receipt.json", b"receipt")])
        with self.assertRaises(handoff.VerificationError):
            handoff.extract_pair(self.scratch, {**good, "archive_digest": digest(b"wrong")})
        archive = self.scratch / "artifact.zip"
        prefixed = b"unindexed content" + archive.read_bytes()
        archive.write_bytes(prefixed)
        with self.assertRaises(handoff.VerificationError):
            handoff.extract_pair(self.scratch, {"archive_size": len(prefixed), "archive_digest": digest(prefixed)})

    def test_zip_accepts_pinned_upload_stream_data_descriptors(self):
        class Stream(io.BytesIO):
            def seek(self, *_args):
                raise io.UnsupportedOperation

        stream = Stream()
        with zipfile.ZipFile(stream, "w") as out:
            out.writestr(handoff.SUBJECT, b"image")
            out.writestr("receipt.json", b"receipt")
        body = stream.getvalue()
        (self.scratch / "artifact.zip").write_bytes(body)
        self.assertEqual(handoff.extract_pair(self.scratch, {
            "archive_size": len(body), "archive_digest": digest(body),
        }), digest(b"image"))

    def test_image_archive_of_one_platform_with_oci_and_classic_docker(self):
        for classic in (False, True):
            with self.subTest(classic=classic):
                path = self.scratch / handoff.SUBJECT
                data, config, diff_ids = synthetic_image(classic=classic)
                path.write_bytes(data)
                handoff.verify_image(path, IMAGE, COMMIT, config, diff_ids)

    def test_image_rejects_wrong_tag_platform_config_revision_layer_order_and_truncation(self):
        for options in (
            {"reverse": True}, {"extra_platform": True}, {"revision": "f" * 40},
            {"tag": f"{handoff.IMAGE}:latest"}, {"truncate_layer": True},
        ):
            with self.subTest(options=options), self.assertRaises(handoff.VerificationError):
                path = self.scratch / handoff.SUBJECT
                content, config, layers = synthetic_image(**options)
                path.write_bytes(content)
                handoff.verify_image(path, IMAGE, COMMIT, config, layers)
        content, _, layers = synthetic_image()
        path.write_bytes(content)
        with self.assertRaises(handoff.VerificationError):
            handoff.verify_image(path, IMAGE, COMMIT, digest(b"wrong config"), layers)

    def test_receipt_rejects_swapped_build_source_and_tar_digest(self):
        data, config, layers = synthetic_image()
        subject = digest(data)
        staged = handoff.staging_identity(self.env)
        receipt = {
            "source": COMMIT, "tree": TREE, "image": IMAGE, "platform": handoff.PLATFORM,
            "node_image": handoff.NODE_IMAGE,
            "tar_sha256": subject.removeprefix("sha256:"), "config": config, "diff_ids": layers,
            "workflow_sha": STAGE_SHA, "run_id": "10", "attempt": "1",
        }
        for change in (
            {"attempt": "2"}, {"run_id": "7"}, {"source": TREE}, {"tree": COMMIT}, {"platform": "linux/arm64"},
            {"tar_sha256": "0" * 64}, {"workflow_sha": PUBLIC_SHA}, {"node_image": "node:latest"}, {"unknown": True},
        ):
            with self.subTest(change=change), self.assertRaises(handoff.VerificationError):
                handoff.verify_receipt({**receipt, **change}, staged, COMMIT, TREE, IMAGE, subject)

    def predicate(self):
        content, config, layers = synthetic_image()
        receipt = {
            "source": COMMIT, "tree": TREE, "image": IMAGE, "platform": handoff.PLATFORM,
            "node_image": handoff.NODE_IMAGE,
            "tar_sha256": digest(content).removeprefix("sha256:"), "config": config,
            "diff_ids": layers, "workflow_sha": STAGE_SHA, "run_id": "10", "attempt": "1",
        }
        archive = self.write_zip([(handoff.SUBJECT, content), ("receipt.json", json.dumps(receipt).encode())])
        handoff.write_json(self.scratch / "staging.json", {**handoff.staging_identity(self.env), **archive})
        handoff.staged_bytes(self.env)
        self.assertEqual(Path(self.env["GITHUB_OUTPUT"]).read_text(), f"subject_digest={digest(content)}\n")
        return handoff.read_json(self.scratch / "predicate.json")

    def test_end_to_end_synthetic_handoff_binds_full_predicate_and_certificate(self):
        predicate = self.predicate()
        cert = {
            "subjectAlternativeName": handoff.CERT_IDENTITY,
            "buildSignerDigest": PUBLIC_SHA, "sourceRepositoryDigest": PUBLIC_SHA,
            "sourceRepositoryRef": handoff.SOURCE_REF,
            "runInvocationURI": f"https://github.com/{handoff.REPO}/actions/runs/12/attempts/1",
        }
        statement = {
            "predicateType": handoff.PREDICATE_TYPE, "predicate": predicate,
            "subject": [{"name": handoff.SUBJECT, "digest": {"sha256": predicate["tar_sha256"]}}],
        }

        def verified(certificate, claim):
            return [{"verificationResult": {"signature": {"certificate": certificate}, "statement": claim}}]

        def runner(command, **kwargs):
            if command == ["gh", "--version"]:
                return SimpleNamespace(returncode=0, stdout="gh version 2.102.0", stderr="")
            for option, value in (("--source-digest", PUBLIC_SHA), ("--signer-digest", PUBLIC_SHA),
                                  ("--cert-identity", handoff.CERT_IDENTITY), ("--source-ref", handoff.SOURCE_REF)):
                self.assertEqual(command[command.index(option) + 1], value)
            return SimpleNamespace(returncode=0, stdout=json.dumps(verified(cert, statement)))

        self.assertEqual(predicate["source_sha"], COMMIT)
        self.assertEqual(predicate["node_base"], handoff.NODE_IMAGE)
        self.assertEqual(predicate["staging"]["artifact_id"], 11)
        self.assertEqual(predicate["publication"]["run_id"], 12)
        handoff.verify_attestation(self.env, runner=runner)
        for change in (
            {"runInvocationURI": cert["runInvocationURI"].replace("/12/", "/13/")},
            {"runInvocationURI": cert["runInvocationURI"].replace("/attempts/1", "/attempts/2")},
            {"subjectAlternativeName": f"{handoff.CERT_IDENTITY}-similar"},
            {"sourceRepositoryDigest": "e" * 40}, {"buildSignerDigest": "e" * 40},
        ):
            with self.subTest(change=change), self.assertRaises(handoff.VerificationError):
                handoff.attestation_matches(verified({**cert, **change}, statement), predicate)
        for change in (
            {"subject": []}, {"predicateType": "wrong"},
            {"predicate": {**predicate, "staging": {**predicate["staging"], "run_id": 15}}},
            {"predicate": {**predicate, "config": digest(b"wrong image")}},
        ):
            with self.subTest(change=change), self.assertRaises(handoff.VerificationError):
                handoff.attestation_matches(verified(cert, {**statement, **change}), predicate)


if __name__ == "__main__":
    unittest.main()
