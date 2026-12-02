#!/usr/bin/env python3
"""Verify the D1 image before and after its single-tag GHCR push."""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import http.client
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zlib
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from verify_private_beta_ghcr import INDEX_TYPES, MANIFEST_TYPES, anonymous_pull_denied, package_record


IMAGE_NAME = "ghcr.io/uniskela/ts6-manager/discord-bridge"
PLATFORM = "linux/amd64"
REVISION = "org.opencontainers.image.revision"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
STAGING_REPOSITORY = re.compile(r"uniskela/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}")
NODE_BASE = re.compile(r"(?:docker\.io/library/)?node(?::[A-Za-z0-9_.-]{1,128})?@sha256:[0-9a-f]{64}")
CONFIG_TYPES = (
    "application/vnd.oci.image.config.v1+json",
    "application/vnd.docker.container.image.v1+json",
)
TAR_LAYER = "application/vnd.oci.image.layer.v1.tar"
GZIP_LAYERS = (
    "application/vnd.oci.image.layer.v1.tar+gzip",
    "application/vnd.docker.image.rootfs.diff.tar.gzip",
)
ANONYMOUS_DENIALS = (
    "anonymous_token_status=401", "anonymous_token_status=403",
    "anonymous_manifest_status=401", "anonymous_manifest_status=403", "anonymous_manifest_status=404",
)
MAX_JSON_BYTES = 4 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024


class VerificationError(Exception):
    """A verification failure whose message contains only permitted metadata."""


@dataclass(frozen=True)
class ExpectedImage:
    name: str
    tag: str
    source_sha: str
    source_tree: str
    tar_sha256: str
    config: str
    diff_ids: tuple[str, ...]
    staging: dict
    publication: dict
    node_base: str | None

    @property
    def reference(self) -> str:
        return f"{self.name}:{self.tag}"


def matches(value, pattern: re.Pattern) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def image_tag(image: str, commit: str) -> str:
    if image != IMAGE_NAME or not matches(commit, COMMIT):
        raise VerificationError("invalid D1 destination or approved commit")
    return f"private-beta-{commit}"


def pairs_to_object(pairs: list[tuple]) -> dict:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate JSON keys")
    return value


def json_value(raw, label: str):
    try:
        return json.loads(raw, object_pairs_hook=pairs_to_object)
    except (ValueError, RecursionError):
        raise VerificationError(f"malformed {label} JSON") from None


def object_value(value, label: str) -> dict:
    if not isinstance(value, dict):
        raise VerificationError(f"malformed {label} object")
    return value


def read_record(path: Path, label: str) -> dict:
    with path.open("rb") as record:
        raw = record.read(MAX_JSON_BYTES + 1)
    if len(raw) > MAX_JSON_BYTES:
        raise VerificationError(f"{label} exceeds verification size limit")
    return object_value(json_value(raw, label), label)


def read_predicate(root: Path, image: str, commit: str) -> ExpectedImage:
    tag = image_tag(image, commit)
    predicate = read_record(root / "predicate.json", "signed predicate")
    for field, value in {
        "image": f"{image}:{tag}",
        "tag": tag,
        "source_sha": commit,
        "source_pr": "504",
        "platform": PLATFORM,
    }.items():
        if predicate.get(field) != value:
            raise VerificationError("signed predicate does not match approved image identity")
    diff_ids = predicate.get("diff_ids")
    if (
        not matches(predicate.get("config"), DIGEST)
        or not matches(predicate.get("source_tree"), COMMIT)
        or not matches(predicate.get("tar_sha256"), SHA256)
        or not isinstance(diff_ids, list)
        or not diff_ids
        or not all(matches(item, DIGEST) for item in diff_ids)
    ):
        raise VerificationError("signed predicate image digests are invalid")
    staging = object_value(predicate.get("staging"), "signed staging identity")
    publication = object_value(predicate.get("publication"), "signed publication identity")
    node_base = predicate.get("node_base")
    if (
        not matches(staging.get("repository"), STAGING_REPOSITORY)
        or not matches(staging.get("archive_digest"), DIGEST)
        or (node_base is not None and not matches(node_base, NODE_BASE))
        or publication.get("repository") != "uniskela/ts6-manager"
        or any(not matches(identity.get("workflow_sha"), COMMIT) for identity in (staging, publication))
        or any(type(value) is not int or value <= 0 for value in (
            staging.get("run_id"), staging.get("artifact_id"), publication.get("run_id"),
        ))
        or any(type(identity.get("attempt")) is not int or identity["attempt"] != 1
               for identity in (staging, publication))
    ):
        raise VerificationError("signed workflow provenance is invalid")
    return ExpectedImage(
        image, tag, commit, predicate["source_tree"], predicate["tar_sha256"],
        predicate["config"], tuple(diff_ids), staging, publication, node_base,
    )


def check_image_metadata(
    expected: ExpectedImage, *, system, architecture, variant, config, rootfs_type, diff_ids,
) -> None:
    labels = object_value(object_value(config, "image configuration").get("Labels"), "image labels")
    if (
        (system, architecture, variant) != ("linux", "amd64", "")
        or rootfs_type != "layers"
        or diff_ids != list(expected.diff_ids)
        or labels.get(REVISION) != expected.source_sha
    ):
        raise VerificationError("image platform, revision or ordered DiffIDs differ from the signed image")


def load_local_image(root: Path, expected: ExpectedImage, runner=subprocess.run) -> None:
    loaded = runner(
        ["docker", "load", "--input", str(root / "image.tar.gz")], capture_output=True, text=True,
    )
    lines = (loaded.stdout + loaded.stderr).splitlines()
    refs = [line for line in lines if line.startswith(("Loaded image:", "Loaded image ID:"))]
    if loaded.returncode != 0 or refs != [f"Loaded image: {expected.reference}"]:
        raise VerificationError("Docker load did not report exactly the approved image tag")
    inspected = runner(
        ["docker", "image", "inspect", expected.reference], capture_output=True, text=True,
    )
    if inspected.returncode != 0:
        raise VerificationError("Docker could not inspect the loaded image")
    images = json_value(inspected.stdout, "Docker image inspection")
    if not isinstance(images, list) or len(images) != 1:
        raise VerificationError("Docker did not inspect exactly one loaded image")
    image = object_value(images[0], "loaded image")
    if image.get("Id") != expected.config or image.get("RepoTags") != [expected.reference]:
        raise VerificationError("loaded image config or sole tag differs from the signed image")
    rootfs = object_value(image.get("RootFS"), "loaded rootfs")
    check_image_metadata(
        expected, system=image.get("Os"), architecture=image.get("Architecture"),
        variant=image.get("Variant", ""), config=image.get("Config"),
        rootfs_type=rootfs.get("Type"), diff_ids=rootfs.get("Layers"),
    )


def pushed_digest(transcript: str, image: str, tag: str) -> str:
    destinations = [line for line in transcript.splitlines() if line.startswith("The push refers to repository")]
    digests = [line for line in transcript.splitlines() if ": digest:" in line]
    if destinations != [f"The push refers to repository [{image}]"] or len(digests) != 1:
        raise VerificationError("Docker push did not report exactly one approved destination and digest")
    match = re.fullmatch(rf"{re.escape(tag)}: digest: ({DIGEST.pattern}) size: [1-9][0-9]*", digests[0])
    if match is None:
        raise VerificationError("Docker push did not report a digest for the approved tag")
    return match[1]


class GHCRRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        source = urllib.parse.urlsplit(req.full_url)
        target = urllib.parse.urlsplit(newurl)
        if (
            source.netloc != "ghcr.io" or "/blobs/" not in source.path
            or target.scheme != "https" or target.netloc != "pkg-containers.githubusercontent.com"
        ):
            raise VerificationError("unexpected GHCR redirect")
        # Blob storage receives the signed URL only. Request credentials stay on GHCR.
        return super().redirect_request(req, fp, code, msg, headers, newurl)


@contextmanager
def registry_response(opener, url: str, label: str, *, authorization: str, accept: str):
    request = urllib.request.Request(url, headers={"Accept": accept, "Accept-Encoding": "identity"})
    request.add_unredirected_header("Authorization", authorization)
    try:
        with opener(request, timeout=30) as response:
            if response.status != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                raise VerificationError(f"unexpected GHCR {label} response")
            yield response
    except urllib.error.HTTPError as exc:
        raise VerificationError(f"GHCR {label} returned HTTP {exc.code}") from None
    except (OSError, EOFError, ValueError, http.client.HTTPException, zlib.error):
        raise VerificationError(f"could not read GHCR {label}") from None


def digest_bytes(data: bytes) -> str:
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


@dataclass(frozen=True)
class Descriptor:
    digest: str
    size: int
    media_type: str


def read_descriptor(value, media_types: tuple[str, ...]) -> Descriptor:
    value = object_value(value, "registry descriptor")
    if (
        not matches(value.get("digest"), DIGEST)
        or type(value.get("size")) is not int
        or value["size"] < 1
        or value.get("mediaType") not in media_types
        or "urls" in value or "data" in value
    ):
        raise VerificationError("unexpected registry descriptor digest, size, media type or location")
    return Descriptor(value["digest"], value["size"], value["mediaType"])


class BlobStream:
    """Hash the transferred bytes while a layer is decompressed."""

    def __init__(self, response, descriptor: Descriptor):
        self.response = response
        self.descriptor = descriptor
        self.size = 0
        self.digest = hashlib.sha256()

    def read(self, size: int) -> bytes:
        value = self.response.read(min(size, self.descriptor.size - self.size + 1))
        self.size += len(value)
        if self.size > self.descriptor.size:
            raise VerificationError("registry layer exceeds its descriptor size")
        self.digest.update(value)
        return value

    def verify(self) -> None:
        if self.size != self.descriptor.size or f"sha256:{self.digest.hexdigest()}" != self.descriptor.digest:
            raise VerificationError("registry layer bytes do not match their descriptor")


def stream_sha256(reader) -> str:
    result = hashlib.sha256()
    for chunk in iter(lambda: reader.read(CHUNK_BYTES), b""):
        result.update(chunk)
    return f"sha256:{result.hexdigest()}"


class Registry:
    def __init__(self, image_name: str, actor: str, token: str, opener):
        if not actor or not token:
            raise VerificationError("authenticated GHCR reads require GITHUB_ACTOR and GH_TOKEN")
        repository = image_name.removeprefix("ghcr.io/")
        self.base = f"https://ghcr.io/v2/{repository}"
        self.opener = opener
        query = urllib.parse.urlencode({"service": "ghcr.io", "scope": f"repository:{repository}:pull"})
        basic = base64.b64encode(f"{actor}:{token}".encode()).decode("ascii")
        with registry_response(
            opener, f"https://ghcr.io/token?{query}", "token",
            authorization=f"Basic {basic}", accept="application/json",
        ) as response:
            raw = response.read(MAX_JSON_BYTES + 1)
        if len(raw) > MAX_JSON_BYTES:
            raise VerificationError("GHCR token response exceeds verification size limit")
        value = object_value(json_value(raw, "registry token"), "registry token")
        bearer = value.get("token") or value.get("access_token")
        if not isinstance(bearer, str) or not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", bearer):
            raise VerificationError("GHCR did not return a valid scoped bearer")
        self.bearer = f"Bearer {bearer}"

    def manifest(self, ref: str, digest: str, descriptor: Descriptor | None = None) -> tuple[dict, str]:
        media_types = MANIFEST_TYPES + INDEX_TYPES
        with registry_response(
            self.opener, f"{self.base}/manifests/{ref}", "manifest",
            authorization=self.bearer, accept=", ".join(media_types),
        ) as response:
            raw = response.read(MAX_JSON_BYTES + 1)
            media_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip()
            published_digest = response.headers.get("Docker-Content-Digest")
        if (
            len(raw) > MAX_JSON_BYTES or published_digest != digest or digest_bytes(raw) != digest
            or media_type not in media_types
            or (descriptor is not None and (len(raw), media_type) != (descriptor.size, descriptor.media_type))
        ):
            raise VerificationError("GHCR manifest bytes or headers differ from the verified digest or descriptor")
        manifest = object_value(json_value(raw, "registry manifest"), "registry manifest")
        if manifest.get("schemaVersion") != 2 or manifest.get("mediaType", media_type) != media_type:
            raise VerificationError("unexpected GHCR manifest schema or media type")
        if "subject" in manifest or "artifactType" in manifest:
            raise VerificationError("GHCR returned an artifact instead of a standalone image")
        return manifest, media_type

    def blob(self, descriptor: Descriptor):
        return registry_response(
            self.opener, f"{self.base}/blobs/{descriptor.digest}", "blob",
            authorization=self.bearer, accept=descriptor.media_type,
        )

    def config(self, descriptor: Descriptor) -> dict:
        if descriptor.size > MAX_JSON_BYTES:
            raise VerificationError("GHCR config exceeds verification size limit")
        with self.blob(descriptor) as response:
            raw = response.read(descriptor.size + 1)
        if len(raw) != descriptor.size or digest_bytes(raw) != descriptor.digest:
            raise VerificationError("GHCR config bytes differ from the verified config descriptor")
        return object_value(json_value(raw, "registry config"), "registry config")

    def verify_layer(self, descriptor: Descriptor, diff_id: str) -> None:
        with self.blob(descriptor) as response:
            stream = BlobStream(response, descriptor)
            if descriptor.media_type == TAR_LAYER:
                uncompressed = stream_sha256(stream)
            else:
                with gzip.GzipFile(fileobj=stream) as layer:
                    uncompressed = stream_sha256(layer)
            stream.verify()
        if uncompressed != diff_id:
            raise VerificationError("registry layer DiffID differs from the signed layer order")


def verify_registry_image(
    expected: ExpectedImage, digest: str, actor: str, token: str, *, opener=None,
) -> dict:
    if not matches(digest, DIGEST):
        raise VerificationError("invalid push digest")
    registry = Registry(
        expected.name, actor, token,
        opener if opener is not None else urllib.request.build_opener(GHCRRedirect()).open,
    )
    manifest, media_type = registry.manifest(expected.tag, digest)
    platform_digest = digest
    if media_type in INDEX_TYPES:
        children = manifest.get("manifests")
        if not isinstance(children, list) or len(children) != 1 or "config" in manifest or "layers" in manifest:
            raise VerificationError("GHCR index must contain exactly one platform manifest")
        child = read_descriptor(children[0], MANIFEST_TYPES)
        if children[0].get("platform") != {"architecture": "amd64", "os": "linux"}:
            raise VerificationError("GHCR index platform differs from the approved platform")
        platform_digest = child.digest
        manifest, _ = registry.manifest(platform_digest, platform_digest, child)
    if "manifests" in manifest:
        raise VerificationError("unexpected GHCR platform manifest")
    config_descriptor = read_descriptor(manifest.get("config"), CONFIG_TYPES)
    if config_descriptor.digest != expected.config:
        raise VerificationError("GHCR config descriptor differs from the signed config digest")
    config = registry.config(config_descriptor)
    rootfs = object_value(config.get("rootfs"), "registry rootfs")
    check_image_metadata(
        expected, system=config.get("os"), architecture=config.get("architecture"),
        variant=config.get("variant", ""), config=config.get("config"),
        rootfs_type=rootfs.get("type"), diff_ids=rootfs.get("diff_ids"),
    )
    layers = manifest.get("layers")
    if not isinstance(layers, list) or len(layers) != len(expected.diff_ids):
        raise VerificationError("registry layer count differs from the signed image")
    layer_digests = []
    for layer, diff_id in zip(layers, expected.diff_ids, strict=True):
        descriptor = read_descriptor(layer, (TAR_LAYER,) + GZIP_LAYERS)
        registry.verify_layer(descriptor, diff_id)
        layer_digests.append({"digest": descriptor.digest, "diff_id": diff_id})

    return {
        "image": expected.reference, "digest": digest, "platform_digest": platform_digest,
        "config": expected.config, "diff_ids": list(expected.diff_ids), "layers": layer_digests,
    }


def verify_privacy(image: str, tag: str, *, runner=subprocess.run, opener=None) -> dict:
    owner, name = image.removeprefix("ghcr.io/").split("/", 1)
    visibility = None
    package_matches = False
    try:
        info, _ = package_record(owner, name, runner=runner)
        visibility = info.get("visibility")
        record_owner = info.get("owner")
        package_matches = (
            info.get("name") == name and info.get("package_type") == "container"
            and isinstance(record_owner, dict) and record_owner.get("login") == owner
        )
    except (SystemExit, OSError, ValueError, RecursionError):
        pass

    anonymous = None
    exposed = visibility in ("public", "internal")
    try:
        anonymous = anonymous_pull_denied(
            owner, name, tag, runner=runner, visibility="private" if package_matches and visibility == "private" else "",
            opener=opener if opener is not None else urllib.request.build_opener(GHCRRedirect()).open,
        )
    except SystemExit as exc:
        exposed = exposed or str(exc) == "anonymous pull succeeded; package is public"
    except (AttributeError, OSError, TypeError, ValueError):
        pass
    if exposed:
        raise VerificationError("GHCR privacy incident: public or broader package access detected")
    if not package_matches or visibility != "private" or anonymous not in ANONYMOUS_DENIALS:
        raise VerificationError("GHCR package privacy or anonymous denial could not be confirmed after the push attempt")
    return {"image": f"{image}:{tag}", "visibility": visibility, "anonymous": anonymous}


def publication_summary(expected: ExpectedImage, registry: dict, privacy: dict) -> str:
    layers = registry.get("layers")
    if (
        registry.get("image") != expected.reference or privacy.get("image") != expected.reference
        or privacy.get("visibility") != "private" or privacy.get("anonymous") not in ANONYMOUS_DENIALS
        or registry.get("config") != expected.config or registry.get("diff_ids") != list(expected.diff_ids)
        or not matches(registry.get("digest"), DIGEST) or not matches(registry.get("platform_digest"), DIGEST)
        or not isinstance(layers, list) or len(layers) != len(expected.diff_ids)
    ):
        raise VerificationError("publication checks do not agree on the approved image")
    layer_evidence = []
    for number, (layer, diff_id) in enumerate(zip(layers, expected.diff_ids, strict=True), start=1):
        layer = object_value(layer, "verified layer")
        if layer.get("diff_id") != diff_id or not matches(layer.get("digest"), DIGEST):
            raise VerificationError("recorded layer digest mapping differs from the signed layer order")
        layer_evidence.append(f"layer_{number}={layer['digest']} diff_id={diff_id}")

    return "\n".join((
        f"tag={expected.reference}",
        f"source_sha={expected.source_sha}",
        f"source_tree={expected.source_tree}",
        f"tar_sha256={expected.tar_sha256}",
        f"staging_repository={expected.staging['repository']}",
        f"staging_workflow_sha={expected.staging['workflow_sha']}",
        f"staging_run_id={expected.staging['run_id']}",
        f"staging_attempt={expected.staging['attempt']}",
        f"staging_artifact_id={expected.staging['artifact_id']}",
        f"staging_archive_digest={expected.staging['archive_digest']}",
        f"publication_workflow_sha={expected.publication['workflow_sha']}",
        f"publication_run_id={expected.publication['run_id']}",
        f"publication_attempt={expected.publication['attempt']}",
        *([f"node_base={expected.node_base}"] if expected.node_base else []),
        f"config={expected.config}",
        f"platform={PLATFORM}",
        f"platform_digest={registry['platform_digest']}",
        f"digest={registry['digest']}",
        *layer_evidence,
        "visibility=private",
        privacy["anonymous"],
        f"pin={expected.name}@{registry['digest']}",
    ))


def write_record(path: Path, record: dict) -> None:
    with path.open("x", encoding="utf-8") as output:
        json.dump(record, output)
        output.write("\n")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("local-image", "published-image", "verify-privacy", "publication-summary"))
    command = parser.parse_args().command
    os.umask(0o077)
    try:
        root = Path(os.environ["RUNNER_TEMP"]) / "verified-image"
        if not root.is_absolute():
            raise VerificationError("RUNNER_TEMP must be absolute")
        image = os.environ["IMAGE_NAME"]
        commit = os.environ["APPROVED_COMMIT"]
        tag = image_tag(image, commit)
        if command == "verify-privacy":
            print(f"post_attempt_tag={image}:{tag}", flush=True)
            privacy = verify_privacy(image, tag)
            write_record(root / "privacy.json", privacy)
            print(f"visibility=private {privacy['anonymous']}")
            return 0
        expected = read_predicate(root, image, commit)
        if command == "local-image":
            load_local_image(root, expected)
            print(f"verified local tag={expected.reference} config={expected.config}")
        elif command == "published-image":
            with (root / "push.log").open(encoding="utf-8") as transcript:
                text = transcript.read(MAX_JSON_BYTES + 1)
            if len(text) > MAX_JSON_BYTES:
                raise VerificationError("Docker push transcript exceeds verification size limit")
            digest = pushed_digest(text, image, tag)
            print(f"push_reported_digest={digest}", flush=True)
            registry = verify_registry_image(expected, digest, os.environ["GITHUB_ACTOR"], os.environ["GH_TOKEN"])
            write_record(root / "registry.json", registry)
            print(f"registry digest={digest} platform_digest={registry['platform_digest']}")
        else:
            summary = publication_summary(
                expected, read_record(root / "registry.json", "registry verification"),
                read_record(root / "privacy.json", "privacy verification"),
            )
            with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as output:
                output.write(f"\n```text\n{summary}\n```\n")
            print(summary)
    except VerificationError as exc:
        print(exc, file=sys.stderr)
        return 1
    except KeyError:
        print("required publication environment or metadata is missing", file=sys.stderr)
        return 1
    except (OSError, ValueError, EOFError):
        print("could not read or write publication evidence", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
