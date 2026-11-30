#!/usr/bin/env python3
"""Offline tests for the D1 image identity and post-attempt privacy gates."""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import subprocess
import tempfile
import unittest
import urllib.request
from pathlib import Path

from verify_private_beta_registry_image import (
    GHCRRedirect,
    VerificationError,
    load_local_image,
    publication_summary,
    pushed_digest,
    read_predicate,
    verify_privacy,
    verify_registry_image,
)

COMMIT = "a" * 40
TREE = "b" * 40
IMAGE = "ghcr.io/uniskela/ts6-manager/discord-bridge"
TAG = f"private-beta-{COMMIT}"
REFERENCE = f"{IMAGE}:{TAG}"
REPOSITORY = IMAGE.removeprefix("ghcr.io/")
V2 = f"https://ghcr.io/v2/{REPOSITORY}"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
LAYER = "application/vnd.oci.image.layer.v1.tar+gzip"


def encoded(data):
    return json.dumps(data).encode()


def sha(data):
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


def descriptor(data, media_type):
    return {"digest": sha(data), "mediaType": media_type, "size": len(data)}


class Response(io.BytesIO):
    status = 200

    def __init__(self, body, **headers):
        super().__init__(body)
        self.headers = headers


class ImageFixture:
    def __init__(self, directory, *, indexed=False):
        self.root = Path(directory)
        self.layers = [b"first layer", b"second layer"]
        self.blobs = [gzip.compress(layer) for layer in self.layers]
        self.config = {
            "architecture": "amd64",
            "os": "linux",
            "rootfs": {"type": "layers", "diff_ids": [sha(layer) for layer in self.layers]},
            "config": {"Labels": {"org.opencontainers.image.revision": COMMIT}},
        }
        self.metadata = {
            "image": REFERENCE,
            "tag": TAG,
            "source_sha": COMMIT,
            "source_tree": TREE,
            "source_pr": "504",
            "tar_sha256": "c" * 64,
            "platform": "linux/amd64",
            "config": sha(encoded(self.config)),
            "diff_ids": self.config["rootfs"]["diff_ids"],
            "staging": {
                "repository": "uniskela/fixture-staging", "workflow_sha": "d" * 40,
                "run_id": 111, "artifact_id": 222, "attempt": 1, "archive_digest": sha(b"fixture archive"),
            },
            "node_base": f"node:24-bookworm-slim@{sha(b'fixture base manifest')}",
            "publication": {
                "repository": "uniskela/ts6-manager", "workflow_sha": "e" * 40,
                "run_id": 333, "attempt": 1,
            },
        }
        (self.root / "predicate.json").write_bytes(encoded(self.metadata))
        self.expected = read_predicate(self.root, IMAGE, COMMIT)
        self.manifest = {
            "schemaVersion": 2,
            "mediaType": MANIFEST,
            "config": descriptor(encoded(self.config), CONFIG),
            "layers": [descriptor(blob, LAYER) for blob in self.blobs],
        }
        self.index = {
            "schemaVersion": 2,
            "mediaType": INDEX,
            "manifests": [{
                **descriptor(encoded(self.manifest), MANIFEST),
                "platform": {"architecture": "amd64", "os": "linux"},
            }],
        } if indexed else None
        self.urls = []
        self.token_request = None
        self.manifest_request = None

    def opener(self, request, timeout):
        self.urls.append(request.full_url)
        if request.full_url.startswith("https://ghcr.io/token?"):
            self.token_request = request
            return Response(encoded({"token": "synthetic-bearer"}))
        self.assert_bearer(request)
        path = request.full_url.removeprefix(V2)
        if path == f"/manifests/{TAG}" and self.index is not None:
            return self.manifest_response(self.index)
        if path in (f"/manifests/{TAG}", f"/manifests/{sha(encoded(self.manifest))}"):
            self.manifest_request = request
            return self.manifest_response(self.manifest)
        for blob in [encoded(self.config), *self.blobs]:
            if path == f"/blobs/{sha(blob)}":
                return Response(blob)
        raise AssertionError("unexpected fixture route")

    def manifest_response(self, value):
        return Response(encoded(value), **{
            "Docker-Content-Digest": sha(encoded(value)),
            "Content-Type": value["mediaType"],
        })

    def assert_bearer(self, request):
        if request.get_header("Authorization") != "Bearer synthetic-bearer":
            raise AssertionError("fixture was not read with its bearer")

    @property
    def digest(self):
        return sha(encoded(self.index or self.manifest))

    def verify(self, digest=None, opener=None):
        return verify_registry_image(
            self.expected, digest or self.digest, "actor", "synthetic-token",
            opener=opener or self.opener,
        )


class RegistryTests(unittest.TestCase):
    def test_blob_redirect_follows_github_storage_without_forwarding_bearer(self):
        handler = GHCRRedirect()
        request = urllib.request.Request(f"{V2}/blobs/{sha(b'blob')}")
        request.add_unredirected_header("Authorization", "Bearer synthetic-bearer")
        redirected = handler.redirect_request(
            request, None, 307, "", {}, "https://pkg-containers.githubusercontent.com/storage/signed-url",
        )
        self.assertIsNone(redirected.get_header("Authorization"))
        with self.assertRaises(VerificationError):
            handler.redirect_request(request, None, 307, "", {}, "https://unrelated.example/storage/signed-url")
        with self.assertRaises(VerificationError):
            handler.redirect_request(
                urllib.request.Request(f"{V2}/manifests/{TAG}"), None, 307, "", {},
                "https://pkg-containers.githubusercontent.com/storage/signed-url",
            )

    def test_verifies_manifest_or_single_platform_index_and_both_layers(self):
        for indexed in (False, True):
            with self.subTest(indexed=indexed), tempfile.TemporaryDirectory() as tmp:
                fixture = ImageFixture(tmp, indexed=indexed)
                result = fixture.verify()
                self.assertEqual(result["digest"], fixture.digest)
                self.assertEqual(result["platform_digest"], sha(encoded(fixture.manifest)))
                self.assertEqual(result["config"], fixture.metadata["config"])
                self.assertEqual(result["diff_ids"], fixture.metadata["diff_ids"])
                self.assertEqual(len([url for url in fixture.urls if "/blobs/" in url]), 3)

    def test_verifies_docker_schema2_manifest_and_gzip_layers(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)
            fixture.manifest["mediaType"] = "application/vnd.docker.distribution.manifest.v2+json"
            fixture.manifest["config"]["mediaType"] = "application/vnd.docker.container.image.v1+json"
            for layer in fixture.manifest["layers"]:
                layer["mediaType"] = "application/vnd.docker.image.rootfs.diff.tar.gzip"
            self.assertEqual(fixture.verify()["digest"], fixture.digest)

    def test_rejects_push_digest_mismatch_and_extra_platform(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp, indexed=True)
            with self.assertRaises(VerificationError):
                fixture.verify(digest=sha(b"unrelated"))
            fixture.index["manifests"].append(fixture.index["manifests"][0])
            with self.assertRaises(VerificationError):
                fixture.verify()

    def test_rejects_changed_config_blob_and_wrong_manifest_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)

            def changed_config(request, timeout):
                if request.full_url == f"{V2}/blobs/{fixture.metadata['config']}":
                    return Response(encoded(fixture.config).replace(b"amd64", b"arm64"))
                return fixture.opener(request, timeout)

            def wrong_header(request, timeout):
                response = fixture.opener(request, timeout)
                if request.full_url == f"{V2}/manifests/{TAG}":
                    response.headers["Docker-Content-Digest"] = sha(b"wrong header")
                return response

            for opener in (changed_config, wrong_header):
                with self.subTest(opener=opener.__name__), self.assertRaises(VerificationError):
                    fixture.verify(opener=opener)

    def test_rejects_layer_reordering_and_wrong_descriptor_size(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)
            fixture.manifest["layers"].reverse()
            with self.assertRaises(VerificationError):
                fixture.verify()
            fixture.manifest["layers"].reverse()
            fixture.manifest["layers"][0]["size"] += 1
            with self.assertRaises(VerificationError):
                fixture.verify()

    def test_rejects_compressed_blob_mutation_even_when_diff_id_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)
            original = fixture.blobs[0]
            mutated = original[:4] + bytes([original[4] ^ 1]) + original[5:]
            self.assertEqual(gzip.decompress(original), gzip.decompress(mutated))

            def opener(request, timeout):
                if request.full_url == f"{V2}/blobs/{sha(original)}":
                    return Response(mutated)
                return fixture.opener(request, timeout)

            with self.assertRaises(VerificationError):
                fixture.verify(opener=opener)


class TransactionTests(unittest.TestCase):
    def test_reports_only_the_exact_push_digest_and_destination(self):
        digest = sha(b"example manifest")
        attempt = f"The push refers to repository [{IMAGE}]\n{TAG}: digest: {digest} size: 438\n"
        self.assertEqual(pushed_digest(attempt, IMAGE, TAG), digest)
        for transcript in (attempt.splitlines()[0], attempt * 2, attempt.replace(IMAGE, f"{IMAGE}-other")):
            with self.subTest(transcript=transcript), self.assertRaises(VerificationError):
                pushed_digest(transcript, IMAGE, TAG)

    def test_load_requires_one_tag_and_matches_docker_image_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)
            inspect = {
                "Id": fixture.metadata["config"],
                "RepoTags": [REFERENCE],
                "Os": "linux",
                "Architecture": "amd64",
                "Config": fixture.config["config"],
                "RootFS": {"Type": "layers", "Layers": fixture.metadata["diff_ids"]},
            }

            def runner(args, **kwargs):
                stdout = (f"Loaded image: {REFERENCE}\n" if args[1] == "load"
                          else json.dumps([inspect]))
                return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr="")

            load_local_image(fixture.root, fixture.expected, runner=runner)
            self.assertTrue(inspect["RootFS"]["Layers"])
            inspect["RootFS"]["Layers"] = list(reversed(inspect["RootFS"]["Layers"]))
            with self.assertRaises(VerificationError):
                load_local_image(fixture.root, fixture.expected, runner=runner)
            inspect["RootFS"]["Layers"] = fixture.metadata["diff_ids"]
            inspect["RepoTags"].append(f"{IMAGE}:latest")
            with self.assertRaises(VerificationError):
                load_local_image(fixture.root, fixture.expected, runner=runner)

    def test_privacy_attempts_both_reads_and_reports_exposure_without_mutation(self):
        for visibility in ("public", "private"):
            with self.subTest(visibility=visibility), tempfile.TemporaryDirectory() as tmp:
                fixture = ImageFixture(tmp)
                calls = []
                record = {
                    "visibility": visibility, "name": "ts6-manager/discord-bridge",
                    "package_type": "container", "owner": {"login": "uniskela"},
                }

                def runner(args, **kwargs):
                    calls.append(args)
                    return subprocess.CompletedProcess(args, 0, stdout=json.dumps(record), stderr="")

                with self.assertRaisesRegex(VerificationError, "incident"):
                    verify_privacy(IMAGE, TAG, runner=runner, opener=fixture.opener)
                self.assertTrue(fixture.urls[0].startswith("https://ghcr.io/token?"))
                self.assertIn(INDEX, fixture.manifest_request.get_header("Accept"))
                self.assertIn("application/vnd.docker.distribution.manifest.list.v2+json",
                              fixture.manifest_request.get_header("Accept"))
                self.assertEqual(len(calls), 1)
                self.assertNotIn("DELETE", calls[0])

    def test_privacy_requires_positive_package_identity_even_when_anonymous_is_denied(self):
        record = {
            "visibility": "private",
            "name": "ts6-manager/discord-bridge",
            "package_type": "container",
            "owner": {"login": "uniskela"},
        }
        calls = []

        def runner(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps(record), stderr="")

        def opener(request, timeout):
            calls.append(request.full_url)
            raise urllib.error.HTTPError(request.full_url, 403, "denied", None, None)

        result = verify_privacy(IMAGE, TAG, runner=runner, opener=opener)
        self.assertEqual(result["anonymous"], "anonymous_token_status=403")
        self.assertEqual(result["image"], REFERENCE)
        record["name"] = "unexpected-package"
        with self.assertRaises(VerificationError):
            verify_privacy(IMAGE, TAG, runner=runner, opener=opener)
        self.assertEqual(len(calls), 2)

    def test_summary_requires_matching_registry_and_privacy_records(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = ImageFixture(tmp)
            registry = fixture.verify()
            privacy = {"image": REFERENCE, "visibility": "private", "anonymous": "anonymous_token_status=403"}
            output = publication_summary(fixture.expected, registry, privacy)
            self.assertIn(f"pin={IMAGE}@{fixture.digest}", output)
            self.assertIn("staging_artifact_id=222", output)
            self.assertIn("publication_run_id=333", output)
            self.assertIn(f"staging_archive_digest={fixture.metadata['staging']['archive_digest']}", output)
            self.assertIn(f"node_base={fixture.metadata['node_base']}", output)
            self.assertEqual(
                registry["layers"],
                [{"digest": sha(blob), "diff_id": sha(layer)} for blob, layer in zip(fixture.blobs, fixture.layers)],
            )
            for number, layer in enumerate(registry["layers"], start=1):
                self.assertIn(f"layer_{number}={layer['digest']} diff_id={layer['diff_id']}", output)
            registry["layers"].reverse()
            with self.assertRaises(VerificationError):
                publication_summary(fixture.expected, registry, privacy)
            registry["layers"].reverse()
            privacy["image"] = f"{IMAGE}:different-tag"
            with self.assertRaises(VerificationError):
                publication_summary(fixture.expected, registry, privacy)


if __name__ == "__main__":
    unittest.main()
