#!/usr/bin/env python3
import copy
import gzip
import hashlib
import io
import json
import stat
import os
import subprocess
import shutil
import tarfile
import tempfile
import unittest
import warnings
import zipfile
from datetime import datetime, timedelta, timezone
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
from urllib.error import HTTPError

import verify_confidential_private_beta_handoff as handoff
from verify_confidential_private_beta_handoff import d1_age

COMMIT = "a" * 40
TREE = "b" * 40
STAGE_SHA = "d" * 40
PUBLIC_SHA = "d" * 40
TAG = f"private-beta-{COMMIT}"
IMAGE = f"{handoff.IMAGE}:{TAG}"
STAGE_REPO = handoff.REPO
STAGE_REPO_ID = 1347099998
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
    repo = {"id": STAGE_REPO_ID, "full_name": STAGE_REPO, "private": False}
    actor = {"id": 104075208}
    prefix = f"repos/{STAGE_REPO}"
    artifact = {
        "id": 11, "name": handoff.ARTIFACT, "digest": digest(b"synthetic zip"), "size_in_bytes": 13,
        "expired": False, "created_at": "2026-11-28T23:59:59Z", "expires_at": "2026-11-29T23:59:59Z",
        "workflow_run": {"id": 10, "repository_id": STAGE_REPO_ID, "head_repository_id": STAGE_REPO_ID, "head_branch": "main",
                         "head_sha": STAGE_SHA},
    }
    paths = {
        "repo": prefix, "workflow": f"{prefix}/actions/workflows/8", "run": f"{prefix}/actions/runs/10",
        "jobs": f"{prefix}/actions/runs/10/attempts/1/jobs?per_page=100",
        "publishing": f"{prefix}/actions/workflows/399334190/runs?event=workflow_dispatch"
                      "&created=%3E%3D2026-11-28T23:59:00Z&per_page=100",
        "listing": f"{prefix}/actions/runs/10/artifacts?per_page=100", "artifact": f"{prefix}/actions/artifacts/11",
    }
    records = {
        paths["repo"]: {**repo, "visibility": "public", "default_branch": "main"},
        paths["workflow"]: {"id": 8, "state": "active", "path": handoff.STAGING_WORKFLOW},
        paths["run"]: {
            "id": 10, "workflow_id": 8, "path": f"{handoff.STAGING_WORKFLOW}@main", "head_branch": "main",
            "head_sha": STAGE_SHA, "event": "workflow_dispatch", "status": "completed", "conclusion": "success",
            "run_attempt": 1, "repository": repo, "head_repository": repo, "actor": actor,
            "triggering_actor": dict(actor), "created_at": "2026-11-28T23:59:00Z",
        },
        paths["jobs"]: {"total_count": 1, "jobs": [{
            "name": "Build and encrypt D1 qualification image", "run_id": 10, "run_attempt": 1,
            "status": "completed", "conclusion": "success", "completed_at": "2026-11-28T23:59:59Z",
        }]},
        paths["publishing"]: {"total_count": 1, "workflow_runs": [{
            "id": 12, "run_attempt": 1, "workflow_id": 399334190, "head_branch": "main",
            "head_sha": PUBLIC_SHA, "created_at": "2026-11-29T00:00:00Z",
            "actor": actor, "triggering_actor": actor,
        }]},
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
            "STAGING_WORKFLOW_ID": "8", "STAGING_RUN": "10",
            "APPROVED_STAGING_CIPHERTEXT_SHA256": digest(b"ciphertext").removeprefix("sha256:"),
            "GITHUB_ACTOR_ID": "104075208", "APPROVED_PUBLISH_ACTOR_ID": "104075208",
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
        result = handoff.check_staging(records.__getitem__, identity, NOW, handoff.public_identity(self.env))
        self.assertEqual(result["archive_digest"], digest(b"synthetic zip"))
        self.assertEqual(result["artifact_id"], 11)
        self.assertEqual(result["run_id"], 10)
        for name, value in (("STAGING_RUN", "14"), ("APPROVED_STAGING_CIPHERTEXT_SHA256", " 9"), ("STAGING_ARTIFACT", "01")):
            with self.subTest(name=name), self.assertRaises(handoff.VerificationError):
                handoff.staging_identity({**self.env, name: value})

    def test_staging_rejects_mismatched_privacy_workflow_actor_run_and_artifact(self):
        for key, overrides in (
            ("repo", {"private": True}), ("repo", {"id": 6}),
            ("workflow", {"path": ".github/workflows/wrong.yml"}), ("workflow", {"state": "disabled_manually"}),
            ("run", {"id": 14}), ("run", {"run_attempt": 2}), ("run", {"actor": {"id": 6}}),
            ("run", {"triggering_actor": {"id": 6}}), ("run", {"head_branch": "side"}),
            ("run", {"path": f"{handoff.STAGING_WORKFLOW}@side"}), ("run", {"head_sha": "a" * 40}),
            ("run", {"event": "push"}), ("run", {"conclusion": "failure"}),
            ("jobs", {"total_count": 0}), ("jobs", {"jobs": []}),
            ("publishing", {"total_count": 2}), ("publishing", {"workflow_runs": []}),
            ("listing", {"total_count": 2}), ("listing", {"artifacts": []}),
            ("artifact", {"expired": True}), ("artifact", {"expires_at": "2026-11-28T23:59:59Z"}),
            ("artifact", {"digest": "invalid"}), ("artifact", {"name": "unexpected"}),
            ("artifact", {"workflow_run": {"id": 14, "repository_id": STAGE_REPO_ID, "head_repository_id": STAGE_REPO_ID,
                                          "head_branch": "main", "head_sha": STAGE_SHA}}),
        ):
            with self.subTest(key=key, overrides=overrides):
                identity, paths, records = stage_fixture(self.env)
                records[paths[key]].update(overrides)
                if key == "artifact":
                    records[paths["listing"]]["artifacts"][0].update(overrides)
                with self.assertRaises(handoff.VerificationError):
                    handoff.check_staging(records.__getitem__, identity, NOW, handoff.public_identity(self.env))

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
        name = d1_age.CIPHERTEXT
        cipher = b"ciphertext"
        symlink = zipfile.ZipInfo(name)
        symlink.create_system = 3
        symlink.external_attr = (stat.S_IFLNK | 0o700) << 16
        for entries in (
            [("../handoff.age", cipher)], [("/handoff.age", cipher)], [(symlink, cipher)],
            [(name, cipher), (name, cipher)], [(name, cipher), ("receipt.json", cipher)],
        ):
            with self.subTest(entries=[name for name, _ in entries]), self.assertRaises(handoff.VerificationError):
                handoff.extract_ciphertext(self.scratch, {**self.write_zip(entries), "ciphertext_digest": digest(cipher)})
        good = {**self.write_zip([(name, cipher)]), "ciphertext_digest": digest(cipher)}
        with self.assertRaises(handoff.VerificationError):
            handoff.extract_ciphertext(self.scratch, {**good, "archive_digest": digest(b"wrong")})
        with self.assertRaises(handoff.VerificationError):
            handoff.extract_ciphertext(self.scratch, {**good, "ciphertext_digest": digest(b"wrong")})
        (self.scratch / name).unlink()
        archive = self.scratch / "artifact.zip"
        prefixed = b"unindexed content" + archive.read_bytes()
        archive.write_bytes(prefixed)
        with self.assertRaises(handoff.VerificationError):
            handoff.extract_ciphertext(self.scratch, {"archive_size": len(prefixed), "archive_digest": digest(prefixed)})

    def test_zip_accepts_pinned_upload_stream_data_descriptors(self):
        class Stream(io.BytesIO):
            def seek(self, *_args):
                raise io.UnsupportedOperation

        stream = Stream()
        with zipfile.ZipFile(stream, "w") as out:
            out.writestr(d1_age.CIPHERTEXT, b"ciphertext")
        body = stream.getvalue()
        (self.scratch / "artifact.zip").write_bytes(body)
        handoff.extract_ciphertext(self.scratch, {
            "archive_size": len(body), "archive_digest": digest(body), "ciphertext_digest": digest(b"ciphertext"),
        })
        self.assertEqual((self.scratch / d1_age.CIPHERTEXT).read_bytes(), b"ciphertext")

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
            "workflow_sha": STAGE_SHA, "run_id": "10", "attempt": "1", "inputs_digest": digest(b"inputs"),
        }
        for change in (
            {"attempt": "2"}, {"run_id": "7"}, {"source": TREE}, {"tree": COMMIT}, {"platform": "linux/arm64"},
            {"tar_sha256": "0" * 64}, {"workflow_sha": "e" * 40}, {"node_image": "node:latest"}, {"unknown": True},
        ):
            with self.subTest(change=change), self.assertRaises(handoff.VerificationError):
                handoff.verify_receipt({**receipt, **change}, staged, COMMIT, TREE, IMAGE, subject)

    def prepare_age(self):
        program_dir = os.environ.get("D1_TEST_AGE_DIR")
        if not program_dir:
            self.skipTest("D1_TEST_AGE_DIR must point to the verified age tools")
        destination = Path(self.env["RUNNER_TEMP"]) / "d1-age"
        destination.mkdir()
        for name in ("age", "age-keygen"):
            shutil.copy2(Path(program_dir) / name, destination)
        keygen = d1_age.tool(self.env, "age-keygen", d1_age.KEYGEN_SHA256)
        identity = subprocess.check_output([keygen], stderr=subprocess.DEVNULL, text=True)
        recipient = subprocess.check_output([keygen, "-y"], input=identity,
                                            stderr=subprocess.DEVNULL, text=True).strip()
        now = datetime.now(timezone.utc)
        self.env.update({
            "D1_HANDOFF_RECIPIENT": recipient,
            "D1_HANDOFF_RECIPIENT_SHA256": digest(recipient.encode()).removeprefix("sha256:"),
            "D1_HANDOFF_NOT_BEFORE": (now - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "D1_HANDOFF_NOT_AFTER": (now + timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "D1_HANDOFF_AGE_IDENTITY": identity,
        })

    def test_age_rejects_tampering_wrong_identity_and_extra_recipient(self):
        self.prepare_age()
        before = dict(self.env)
        (self.scratch / handoff.SUBJECT).write_bytes(b"synthetic image")
        (self.scratch / "receipt.json").write_bytes(b"{}")
        d1_age.encrypt(self.scratch, self.env)
        source = self.scratch / d1_age.CIPHERTEXT
        cipher = source.read_bytes()
        for invalid in (cipher[:-1], cipher[:-1] + bytes([cipher[-1] ^ 1]), b"armor\n" + cipher):
            source.write_bytes(invalid)
            with self.assertRaises(d1_age.TransportError):
                d1_age.decrypt(self.scratch, dict(before), handoff.copy_hash)
            self.assertFalse((self.scratch / "identity").exists())
            self.assertFalse((self.scratch / "handoff.tar").exists())
        source.write_bytes(cipher)
        keygen = d1_age.tool(before, "age-keygen", d1_age.KEYGEN_SHA256)
        wrong = subprocess.check_output([keygen], stderr=subprocess.DEVNULL, text=True)
        with self.assertRaisesRegex(d1_age.TransportError, "does not match"):
            d1_age.decrypt(self.scratch, {**before, "D1_HANDOFF_AGE_IDENTITY": wrong}, handoff.copy_hash)
        age = d1_age.tool(before, "age", d1_age.AGE_SHA256)
        other = subprocess.check_output([keygen, "-y"], input=wrong, text=True,
                                        stderr=subprocess.DEVNULL).strip()
        source.write_bytes(subprocess.check_output(
            [age, "-r", before["D1_HANDOFF_RECIPIENT"], "-r", other], input=b"synthetic",
            stderr=subprocess.DEVNULL,
        ))
        with self.assertRaisesRegex(d1_age.TransportError, "recipient or header"):
            d1_age.decrypt(self.scratch, dict(before), handoff.copy_hash)

    def test_key_window_and_plaintext_limits(self):
        self.prepare_age()
        for change in ({"D1_HANDOFF_NOT_AFTER": "2000-01-01T00:00:00Z"},
                       {"D1_HANDOFF_NOT_BEFORE": "2000-01-01T00:00:00Z"},
                       {"D1_HANDOFF_RECIPIENT_SHA256": "0" * 64}):
            with self.subTest(change=change), self.assertRaises(d1_age.TransportError):
                d1_age.key_pin({**self.env, **change}, datetime.now(timezone.utc))
        subject = self.scratch / handoff.SUBJECT
        receipt = self.scratch / "receipt.json"
        subject.write_bytes(b"image")
        receipt.write_bytes(b"receipt")
        d1_age.encrypt(self.scratch, self.env)
        subject.unlink()
        receipt.unlink()
        with patch.object(d1_age, "MAX_ENVELOPE", 1), self.assertRaisesRegex(
            d1_age.TransportError, "output exceeds size limit"
        ):
            d1_age.decrypt(self.scratch, dict(self.env), handoff.copy_hash)
        self.assertFalse(subject.exists())
        self.assertFalse(receipt.exists())
        self.assertFalse((self.scratch / "handoff.tar").exists())

    def test_plain_envelope_rejects_extra_duplicate_link_oversized_and_malformed_members(self):
        image = handoff.SUBJECT
        files = {image: 8, "receipt.json": 8}

        def envelope(members):
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w", format=tarfile.USTAR_FORMAT) as output:
                for name, kind, payload in members:
                    entry = tarfile.TarInfo(name)
                    entry.type = kind
                    entry.size = len(payload)
                    if kind == tarfile.SYMTYPE:
                        entry.linkname = image
                    output.addfile(entry, io.BytesIO(payload))
            return stream.getvalue()

        regular = tarfile.REGTYPE
        normal = [(image, regular, b"audio"), ("receipt.json", regular, b"{}")]
        good = envelope(normal)
        bad = (
            envelope([*normal, ("extra", regular, b"extra")]),
            envelope([normal[0], normal[0], normal[1]]),
            envelope([normal[0], ("receipt.json", tarfile.SYMTYPE, b"")]),
            envelope([(image, regular, b"012345678"), normal[1]]),
            good[:514],
            good[:517] + b"X" + good[518:],
            good + b"extra",
            bytes(512) + good,
        )
        source = self.scratch / "inner.tar"
        for number, value in enumerate(bad):
            source.write_bytes(value)
            with self.subTest(case=number), self.assertRaises((d1_age.TransportError, tarfile.TarError)):
                d1_age.unpack(self.scratch, source, files, handoff.copy_hash)
            self.assertFalse((self.scratch / image).exists())
            self.assertFalse((self.scratch / "receipt.json").exists())

    def test_rejects_substituted_publication_and_prior_dispatch(self):
        for change in ({"id": 13}, {"run_attempt": 2}, {"head_sha": "f" * 40},
                       {"created_at": "2026-11-28T23:58:59Z"}):
            identity, paths, records = stage_fixture(self.env)
            records[paths["publishing"]]["workflow_runs"][0].update(change)
            with self.subTest(change=change), self.assertRaises(handoff.VerificationError):
                handoff.check_staging(records.__getitem__, identity, NOW, handoff.public_identity(self.env))

    def predicate(self):
        content, config, layers = synthetic_image()
        receipt = {
            "source": COMMIT, "tree": TREE, "image": IMAGE, "platform": handoff.PLATFORM,
            "node_image": handoff.NODE_IMAGE,
            "tar_sha256": digest(content).removeprefix("sha256:"), "config": config,
            "diff_ids": layers, "workflow_sha": STAGE_SHA, "run_id": "10", "attempt": "1",
            "inputs_digest": digest(b"inputs"),
        }
        self.prepare_age()
        (self.scratch / handoff.SUBJECT).write_bytes(content)
        handoff.write_json(self.scratch / "receipt.json", receipt)
        d1_age.encrypt(self.scratch, self.env)
        cipher = (self.scratch / d1_age.CIPHERTEXT).read_bytes()
        self.env["APPROVED_STAGING_CIPHERTEXT_SHA256"] = digest(cipher).removeprefix("sha256:")
        archive = self.write_zip([(d1_age.CIPHERTEXT, cipher)])
        for name in (handoff.SUBJECT, "receipt.json", d1_age.CIPHERTEXT):
            (self.scratch / name).unlink()
        handoff.write_json(self.scratch / "staging.json", {
            **handoff.staging_identity(self.env), **archive, "expires_at": self.env["D1_HANDOFF_NOT_AFTER"],
        })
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
