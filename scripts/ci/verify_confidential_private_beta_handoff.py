#!/usr/bin/env python3
"""Verify the single private Docker image handoff on the trusted publication runners."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import stat
import struct
import subprocess
import sys
import tarfile
import zipfile
import zlib
from time import monotonic
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import d1_age

from verify_private_beta_attestation import CERT_IDENTITY, PREDICATE_TYPE, SOURCE_REF, require_gh_version

REPO = "uniskela/ts6-manager"
IMAGE = "ghcr.io/uniskela/ts6-manager/discord-bridge"
NODE_IMAGE = "node@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a"
ARTIFACT = "discord-bridge-private-beta"
STAGING_WORKFLOW = ".github/workflows/stage-discord-bridge-private-beta.yml"
PUBLIC_WORKFLOW = ".github/workflows/publish-discord-bridge-private-beta.yml"
SOURCE_PR = "504"
PLATFORM = "linux/amd64"
SUBJECT = "image.tar.gz"
CHUNK = 1024 * 1024
MAX_JSON = CHUNK
MAX_ZIP = 2 * 1024**3
MAX_TAR = 4 * 1024**3
MAX_LAYER = 2 * 1024**3
MAX_EXPANDED_LAYERS = 8 * 1024**3
MAX_MEMBERS = 128
HEX = r"[0-9a-f]{64}"
DIGEST = rf"sha256:{HEX}"
SHA = r"[0-9a-f]{40}"
BLOB = rf"blobs/sha256/({HEX})"
INDEX_TYPES = {"application/vnd.oci.image.index.v1+json",
               "application/vnd.docker.distribution.manifest.list.v2+json"}
MANIFEST_TYPES = {"application/vnd.oci.image.manifest.v1+json",
                  "application/vnd.docker.distribution.manifest.v2+json"}
CONFIG_TYPES = {"application/vnd.oci.image.config.v1+json",
                "application/vnd.docker.container.image.v1+json"}
RAW_LAYER = "application/vnd.oci.image.layer.v1.tar"
GZIP_LAYERS = {"application/vnd.oci.image.layer.v1.tar+gzip",
               "application/vnd.docker.image.rootfs.diff.tar.gzip"}


class VerificationError(Exception):
    """An error containing only approved diagnostics."""


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def json_bytes(raw):
    def unique_fields(pairs):
        fields = dict(pairs)
        # Docker uses Go's case-insensitive struct field matching.
        require(len({key.casefold() for key, _ in pairs}) == len(pairs), "JSON has duplicate keys")
        return fields

    def invalid_constant(_):
        raise VerificationError("JSON has a nonstandard numeric value")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields, parse_constant=invalid_constant)


def decimal(env, key):
    value = env.get(key)
    require(matches(value, r"[1-9][0-9]{0,18}"), f"invalid {key}")
    return int(value)


def scratch(env):
    return Path(env["RUNNER_TEMP"]) / "verified-image"


def write_json(path, value):
    with path.open("x", encoding="utf-8") as handle:
        json.dump(value, handle)


def read_json(path):
    with path.open("rb") as handle:
        raw = handle.read(MAX_JSON + 1)
    require(len(raw) <= MAX_JSON, "metadata exceeds size limit")
    return json_bytes(raw)


def staging_identity(env):
    workflow_sha = env.get("APPROVED_PUBLIC_WORKFLOW_SHA")
    ciphertext = env.get("APPROVED_STAGING_CIPHERTEXT_SHA256")
    require(matches(workflow_sha, SHA) and matches(ciphertext, HEX), "invalid reviewed builder or ciphertext pin")
    run = decimal(env, "STAGING_RUN")
    artifact = decimal(env, "STAGING_ARTIFACT")
    require(run == decimal(env, "APPROVED_STAGING_RUN")
            and artifact == decimal(env, "APPROVED_STAGING_ARTIFACT"),
            "dispatch does not match the approved staging run and artifact")
    return {
        "repository": REPO,
        "repository_id": 1347099998,
        "ciphertext_digest": f"sha256:{ciphertext}",
        "workflow_path": STAGING_WORKFLOW,
        "workflow_id": decimal(env, "STAGING_WORKFLOW_ID"),
        "workflow_ref": SOURCE_REF,
        "workflow_sha": workflow_sha,
        "actor_id": 104075208,
        "run_id": run,
        "attempt": 1,
        "artifact_id": artifact,
    }


def public_identity(env):
    reviewed = env.get("APPROVED_PUBLIC_WORKFLOW_SHA")
    workflow_sha = env.get("GITHUB_WORKFLOW_SHA")
    workflow_ref = f"{REPO}/{PUBLIC_WORKFLOW}@{SOURCE_REF}"
    require(matches(reviewed, SHA) and reviewed == workflow_sha == env.get("GITHUB_SHA"),
            "public workflow revision does not match its approved commit")
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == SOURCE_REF
            and env.get("GITHUB_WORKFLOW_REF") == workflow_ref
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and env.get("GITHUB_RUN_ATTEMPT") == "1",
            "unexpected public workflow identity or run attempt")
    require(env.get("GITHUB_ACTOR_ID") == env.get("APPROVED_PUBLISH_ACTOR_ID") == "104075208",
            "unexpected publisher actor")
    return {
        "repository": REPO,
        "workflow_path": PUBLIC_WORKFLOW,
        "workflow_ref": SOURCE_REF,
        "workflow_sha": workflow_sha,
        "run_id": decimal(env, "GITHUB_RUN_ID"),
        "attempt": 1,
    }


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, socket, status, message, headers, new_url):
        return None


def get_api(opener, endpoint, token):
    require(token and not any(character in token for character in "\r\n"), "staging reader credential is missing")
    return opener.open(Request(
        f"https://api.github.com/{endpoint}",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28"},
    ), timeout=30)


def api_json(opener, endpoint, token):
    with get_api(opener, endpoint, token) as response:
        require(response.status == 200 and not response.headers.get("Link"),
                "unexpected or paginated staging API response")
        raw = response.read(MAX_JSON + 1)
    require(len(raw) <= MAX_JSON, "staging API response exceeds size limit")
    return json_bytes(raw)


def check_staging(api, identity, now, publication=None):
    repo = identity["repository"]
    repo_id = identity["repository_id"]
    run_id = identity["run_id"]
    artifact_id = identity["artifact_id"]
    workflow_id = identity["workflow_id"]
    prefix = f"repos/{repo}"
    repository = api(prefix)
    require(repository["full_name"] == repo and repository["id"] == repo_id
            and repository["private"] is False and repository["visibility"] == "public"
            and repository["default_branch"] == "main",
            "staging repository identity, privacy or default branch mismatch")
    workflow = api(f"{prefix}/actions/workflows/{workflow_id}")
    require(workflow["id"] == workflow_id and workflow["path"] == STAGING_WORKFLOW
            and workflow["state"] == "active", "staging workflow metadata mismatch")
    run = api(f"{prefix}/actions/runs/{run_id}")
    for key in ("repository", "head_repository"):
        require(run[key]["id"] == repo_id and run[key]["full_name"] == repo
                and run[key]["private"] is False, "staging run belongs to another repository")
    paths = {STAGING_WORKFLOW, f"{STAGING_WORKFLOW}@main", f"{STAGING_WORKFLOW}@{SOURCE_REF}"}
    require(run["id"] == run_id and run["workflow_id"] == workflow_id and run["path"] in paths
            and run["head_branch"] == "main" and run["head_sha"] == identity["workflow_sha"]
            and run["event"] == "workflow_dispatch" and run["status"] == "completed"
            and run["conclusion"] == "success" and type(run["run_attempt"]) is int and run["run_attempt"] == 1
            and run["actor"]["id"] == run["triggering_actor"]["id"] == identity["actor_id"],
            "staging run workflow, actor, or successful first attempt mismatch")
    jobs = api(f"{prefix}/actions/runs/{run_id}/attempts/1/jobs?per_page=100")
    require(jobs["total_count"] == 1 and len(jobs["jobs"]) == 1
            and jobs["jobs"][0]["name"] == "Build and encrypt D1 qualification image"
            and jobs["jobs"][0]["run_id"] == run_id and jobs["jobs"][0]["run_attempt"] == 1
            and jobs["jobs"][0]["status"] == "completed" and jobs["jobs"][0]["conclusion"] == "success",
            "trusted first-attempt build job did not succeed")
    if publication is not None:
        # A stage may precede exactly one publication dispatch. A failed or cancelled
        # dispatch also consumes it. Repository administrators control run retention.
        time = run["created_at"]
        require(matches(time, r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"),
                "invalid build creation time")
        recent = api(f"{prefix}/actions/workflows/399334190/runs?event=workflow_dispatch"
                     f"&created=%3E%3D{time}&per_page=100")
        require(recent["total_count"] == 1 and len(recent["workflow_runs"]) == 1,
                "staging run has another or unobservable publication dispatch")
        publisher = recent["workflow_runs"][0]
        require(publisher["id"] == publication["run_id"] and publisher["run_attempt"] == 1
                and publisher["workflow_id"] == 399334190 and publisher["head_branch"] == "main"
                and publisher["head_sha"] == publication["workflow_sha"]
                and publisher["actor"]["id"] == publisher["triggering_actor"]["id"] == 104075208
                and datetime.fromisoformat(publisher["created_at"]) >=
                datetime.fromisoformat(jobs["jobs"][0]["completed_at"]),
                "staging run does not precede its single approved publication dispatch")
    listed = api(f"{prefix}/actions/runs/{run_id}/artifacts?per_page=100")
    artifacts = listed["artifacts"]
    require(type(listed["total_count"]) is int and listed["total_count"] == 1
            and isinstance(artifacts, list) and len(artifacts) == 1 and artifacts[0]["id"] == artifact_id,
            "staging run is missing its single approved artifact")
    artifact = api(f"{prefix}/actions/artifacts/{artifact_id}")
    for field in ("id", "name", "digest", "expired", "created_at", "expires_at", "size_in_bytes", "workflow_run"):
        require(artifact[field] == artifacts[0][field], "staging artifact metadata changed between requests")
    owner = artifact["workflow_run"]
    expires = datetime.fromisoformat(artifact["expires_at"])
    created = datetime.fromisoformat(artifact["created_at"])
    require(artifact["id"] == artifact_id and artifact["name"] == ARTIFACT and artifact["expired"] is False
            and created <= now < expires and expires - created <= timedelta(days=1)
            and owner["id"] == run_id and owner["repository_id"] == owner["head_repository_id"] == repo_id
            and owner["head_branch"] == "main" and owner["head_sha"] == identity["workflow_sha"]
            and matches(artifact["digest"], DIGEST)
            and type(artifact["size_in_bytes"]) is int and 0 < artifact["size_in_bytes"] <= MAX_ZIP,
            "staging artifact digest, expiration, size or run membership mismatch")
    return {**identity, "archive_digest": artifact["digest"], "archive_size": artifact["size_in_bytes"],
            "expires_at": artifact["expires_at"]}


def copy_hash(source, limit, target=None, deadline=None):
    digest = hashlib.sha256()
    size = 0
    while chunk := source.read(CHUNK):
        size += len(chunk)
        require(deadline is None or monotonic() < deadline, "stream exceeded its time limit")
        require(size <= limit, "stream exceeds size limit")
        digest.update(chunk)
        if target is not None:
            target.write(chunk)
    return size, f"sha256:{digest.hexdigest()}"


def download_archive(opener, identity, token, destination):
    endpoint = f"repos/{identity['repository']}/actions/artifacts/{identity['artifact_id']}/zip"
    try:
        with get_api(opener, endpoint, token):
            raise VerificationError("staging API did not issue an artifact redirect")
    except HTTPError as error:
        with error:
            require(error.code == 302, "staging artifact download was rejected by GitHub")
            locations = error.headers.get_all("Location") or []
    require(len(locations) == 1, "staging artifact redirect is ambiguous")
    location = urlsplit(locations[0])
    host = location.hostname or ""
    require(location.scheme == "https" and location.username is None and location.password is None
            and location.port in (None, 443) and not location.fragment
            and (host.endswith(".actions.githubusercontent.com") or host.endswith(".blob.core.windows.net")),
            "staging artifact redirect does not use approved HTTPS storage")
    # GitHub's Authorization header never accompanies the signed storage request.
    with opener.open(Request(locations[0]), timeout=30) as response, destination.open("xb") as output:
        require(response.status == 200, "staging artifact storage returned an unexpected status")
        size, digest = copy_hash(response, identity["archive_size"], output, monotonic() + 180)
    require(size == identity["archive_size"] and digest == identity["archive_digest"],
            "downloaded staging ZIP size or digest mismatch")


def staging_metadata(env):
    identity = staging_identity(env)
    public = public_identity(env)
    opener = build_opener(NoRedirect())
    token = env.get("GH_TOKEN")
    metadata = check_staging(lambda endpoint: api_json(opener, endpoint, token),
                             identity, datetime.now(timezone.utc), public)
    directory = scratch(env)
    directory.mkdir(mode=0o700)
    space = os.statvfs(directory)
    required = metadata["archive_size"] + d1_age.MAX_AGE + d1_age.MAX_ENVELOPE + d1_age.MAX_IMAGE
    require(space.f_bavail * space.f_frsize > required and space.f_favail >= 16, "insufficient verified scratch")
    download_archive(opener, metadata, token, directory / "artifact.zip")
    write_json(directory / "staging.json", metadata)


def check_zip_layout(handle, files, central_offset):
    offset = 0
    for entry in sorted(files, key=lambda item: item.header_offset):
        require(entry.header_offset == offset, "staging ZIP contains data outside its two entries")
        handle.seek(offset)
        marker, _, flags, method, _, crc, stored, size, name_size, extra_size = struct.unpack(
            "<4sHHHIIIIHH", handle.read(30),
        )
        require(marker == b"PK\x03\x04" and flags == entry.flag_bits and method == zipfile.ZIP_STORED
                and flags & ~(0x8 | 0x800) == 0 and handle.read(name_size) == entry.filename.encode("ascii"),
                "invalid staging ZIP local header")
        offset += 30 + name_size + extra_size + entry.compress_size
        if flags & 0x8:
            require(crc == stored == size == 0, "invalid staging ZIP streaming header")
            handle.seek(offset)
            require(handle.read(16) == struct.pack("<4sIII", b"PK\x07\x08", entry.CRC,
                                                   entry.compress_size, entry.file_size),
                    "invalid staging ZIP streaming descriptor")
            offset += 16
        else:
            require((crc, stored, size) == (entry.CRC, entry.compress_size, entry.file_size),
                    "staging ZIP disagrees with its local header")
    require(offset == central_offset, "staging ZIP has unexpected local members")


def extract_ciphertext(directory, metadata):
    source = directory / "artifact.zip"
    with source.open("rb") as handle:
        expected_size = metadata["archive_size"]
        require(type(expected_size) is int and 0 < expected_size <= MAX_ZIP, "invalid ZIP size")
        size, digest = copy_hash(handle, expected_size)
        require(size == expected_size and digest == metadata["archive_digest"], "staging ZIP digest mismatch")
        # Bound the central directory before zipfile allocates and parses it.
        end = zipfile._EndRecData(handle)
        require(end and end[1:5] == [0, 0, 1, 1] and 0 < end[5] <= MAX_JSON
                and end[6] + end[5] == end[9] and end[9] + 22 == size,
                "staging ZIP directory must describe one ciphertext")
        handle.seek(0)
        with zipfile.ZipFile(handle) as archive:
            files = archive.infolist()
            limits = {d1_age.CIPHERTEXT: d1_age.MAX_AGE}
            require(len(files) == 1 and {file.orig_filename for file in files} == set(limits),
                    "staging ZIP must contain only the ciphertext")
            for entry in files:
                mode = (entry.external_attr >> 16) & 0xFFFF
                require(not entry.is_dir() and stat.S_IFMT(mode) in (0, stat.S_IFREG)
                        and not entry.external_attr & 0x10 and not entry.flag_bits & 1
                        # The pinned upload action uses compression-level 0 for these already-compressed bytes.
                        and entry.compress_type == zipfile.ZIP_STORED and entry.compress_size == entry.file_size
                        and 0 < entry.file_size <= limits[entry.filename],
                        "staging ZIP has an unsafe or oversized entry")
            check_zip_layout(handle, files, end[6])
            hashes = {}
            for entry in files:
                with archive.open(entry) as item, (directory / entry.filename).open("xb") as output:
                    actual, hashes[entry.filename] = copy_hash(item, entry.file_size, output)
                require(actual == entry.file_size, "staging ZIP entry size does not match")
    require(hashes[d1_age.CIPHERTEXT] == metadata["ciphertext_digest"], "unapproved ciphertext digest")


def candidate(env):
    commit, tree = env.get("APPROVED_COMMIT"), env.get("APPROVED_TREE")
    image = f"{IMAGE}:private-beta-{commit}"
    require(matches(commit, SHA) and matches(tree, SHA) and env.get("IMAGE_NAME") == IMAGE
            and env.get("SOURCE_PR") == SOURCE_PR,
            "invalid approved source or publication target")
    return commit, tree, image


def verify_receipt(raw, staging, commit, tree, image, subject):
    require(isinstance(raw, dict), "invalid staging receipt")
    config, layers = raw.get("config"), raw.get("diff_ids")
    inputs = raw.get("inputs_digest")
    require(matches(inputs, DIGEST), "invalid offline input receipt")
    require(matches(config, DIGEST) and isinstance(layers, list) and 0 < len(layers) <= 64
            and all(matches(layer, DIGEST) for layer in layers), "invalid staged config or DiffIDs")
    require(raw == {
        "source": commit, "tree": tree, "image": image, "node_image": NODE_IMAGE, "config": config,
        "tar_sha256": subject.removeprefix("sha256:"), "diff_ids": layers, "platform": PLATFORM,
        "workflow_sha": staging["workflow_sha"], "run_id": str(staging["run_id"]), "attempt": "1",
        "inputs_digest": inputs,
    }, "staging receipt does not match the approved run, image or tar digest")
    return config, layers, inputs


@dataclass
class Member:
    size: int
    digest: str
    diff_id: str
    expanded: int
    data: bytes | None


class TarStream:
    def __init__(self, source):
        self.source = source
        self.total = 0

    def read(self, count, *, exact=True):
        value = self.source.read(count)
        self.total += len(value)
        require((not exact or len(value) == count) and self.total <= MAX_TAR,
                "image tar is truncated or exceeds size limit")
        return value


def hash_member(stream, size):
    raw = hashlib.sha256()
    buffer = bytearray() if size <= MAX_JSON else None
    decoded = hashlib.sha256()
    unpack = None
    expanded = 0
    remaining = size
    while remaining:
        chunk = stream.read(min(CHUNK, remaining))
        if remaining == size and chunk.startswith(b"\x1f\x8b"):
            unpack = zlib.decompressobj(16 + zlib.MAX_WBITS)
        remaining -= len(chunk)
        raw.update(chunk)
        if buffer is not None:
            buffer.extend(chunk)
        if unpack is not None:
            while True:
                part = unpack.decompress(chunk, CHUNK)
                expanded += len(part)
                require(expanded <= MAX_LAYER and not unpack.unused_data,
                        "image layer is oversized or has trailing compressed data")
                decoded.update(part)
                chunk = unpack.unconsumed_tail
                if not chunk and len(part) < CHUNK:
                    break
    require(unpack is None or unpack.eof, "compressed layer is truncated")
    digest = f"sha256:{raw.hexdigest()}"
    return Member(size, digest, digest if unpack is None else f"sha256:{decoded.hexdigest()}",
                  size if unpack is None else expanded, None if buffer is None else bytes(buffer))


def image_members(source):
    members = {}
    names = set()
    stream = TarStream(source)
    expanded = 0
    pending_pax = False
    zero_block = bytes(tarfile.BLOCKSIZE)
    while (header := stream.read(tarfile.BLOCKSIZE)) != zero_block:
        entry = tarfile.TarInfo.frombuf(header, "ascii", "strict")
        name = entry.name
        require(len(names) < MAX_MEMBERS and 0 <= entry.size <= MAX_LAYER and not entry.linkname,
                "image tar member limits or link policy failed")
        if entry.type == tarfile.XHDTYPE:
            require(not pending_pax and 0 < entry.size <= 256, "invalid image tar PAX header")
            value = stream.read(entry.size)
            require(re.fullmatch(rb"[1-9][0-9]* mtime=-?[0-9]+(\.[0-9]+)?\n", value)
                    and int(value.split(maxsplit=1)[0]) == len(value), "unsupported image tar PAX metadata")
            pending_pax = True
        else:
            require(name not in names, "image tar has duplicate members")
            names.add(name)
            if entry.type == tarfile.DIRTYPE:
                require(entry.size == 0 and name in {".", "blobs", "blobs/sha256"},
                        "unexpected image tar directory")
            else:
                require(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                        and (name in {"manifest.json", "repositories", "index.json", "oci-layout"}
                             or matches(name, BLOB)),
                        "unexpected or unsafe image tar member")
                member = members[name] = hash_member(stream, entry.size)
                expanded += member.expanded
                require(expanded <= MAX_EXPANDED_LAYERS, "expanded image layers exceed size limit")
                if (match := re.fullmatch(BLOB, name)):
                    require(member.digest == f"sha256:{match[1]}", "image blob path does not match its bytes")
            pending_pax = False
        padding = stream.read((-entry.size) % tarfile.BLOCKSIZE)
        require(not any(padding), "image tar contains invalid member padding")
    require(not pending_pax and stream.read(tarfile.BLOCKSIZE) == zero_block, "invalid image tar terminator")
    while padding := stream.read(CHUNK, exact=False):
        require(not any(padding), "image tar contains data after its terminator")
    return members


def member_json(members, name):
    item = members[name]
    require(item.data is not None, "image archive JSON exceeds size limit")
    return json_bytes(item.data)


def only(items, reason):
    require(isinstance(items, list) and len(items) == 1, reason)
    return items[0]


def blob_path(digest):
    require(matches(digest, DIGEST), "invalid image descriptor digest")
    return f"blobs/sha256/{digest.removeprefix('sha256:')}"


def descriptor_path(desc, media_types, members):
    require(isinstance(desc, dict) and desc.get("mediaType") in media_types and not desc.get("urls")
            and "data" not in desc and "artifactType" not in desc,
            "unsupported image descriptor")
    path = blob_path(desc["digest"])
    require(path in members and type(desc["size"]) is int and members[path].size == desc["size"],
            "image descriptor size or blob membership mismatch")
    return path


def validate_platform(desc):
    platform = desc.get("platform")
    require(platform is None or platform == {"architecture": "amd64", "os": "linux"},
            "image index contains an unexpected platform")


def validate_oci(members, image, config_path, layers, docker_manifest):
    require(member_json(members, "oci-layout") == {"imageLayoutVersion": "1.0.0"}, "unexpected OCI layout")
    index = member_json(members, "index.json")
    require(index.get("schemaVersion") == 2 and index.get("mediaType") in INDEX_TYPES,
            "unexpected OCI index schema")
    desc = only(index["manifests"], "image index must contain one image")
    tag = image.rsplit(":", 1)[1]
    annotations = desc["annotations"]
    require(annotations.get("io.containerd.image.name") == image
            and annotations.get("org.opencontainers.image.ref.name") == tag,
            "OCI archive did not name the one approved tag")
    validate_platform(desc)
    referenced = {"oci-layout", "index.json"}
    if desc.get("mediaType") in INDEX_TYPES:
        nested_path = descriptor_path(desc, INDEX_TYPES, members)
        referenced.add(nested_path)
        nested = member_json(members, nested_path)
        require(nested.get("schemaVersion") == 2 and nested.get("mediaType", desc["mediaType"]) in INDEX_TYPES,
                "unexpected nested OCI index schema")
        desc = only(nested["manifests"], "image index must contain one platform manifest")
        validate_platform(desc)
    manifest_path = descriptor_path(desc, MANIFEST_TYPES, members)
    referenced.add(manifest_path)
    manifest = member_json(members, manifest_path)
    require(manifest.get("schemaVersion") == 2 and manifest.get("mediaType", desc["mediaType"]) in MANIFEST_TYPES
            and "subject" not in manifest and "artifactType" not in manifest
            and descriptor_path(manifest["config"], CONFIG_TYPES, members) == config_path,
            "OCI manifest config does not match the Docker image")
    require(isinstance(manifest["layers"], list) and len(manifest["layers"]) == len(layers),
            "OCI manifest layer count does not match the Docker image")
    legacy_sources = docker_manifest.get("LayerSources", {})
    if "LayerSources" in docker_manifest:
        require("repositories" in members
                and legacy_sources == {members[layer].diff_id: desc for desc, layer in zip(manifest["layers"], layers)},
                "Docker layer sources do not match the sole OCI manifest")
    for desc, layer in zip(manifest["layers"], layers):
        if desc["digest"] == members[layer].digest:
            path = descriptor_path(desc, GZIP_LAYERS | {RAW_LAYER}, members)
            require(path == layer and (desc["mediaType"] == RAW_LAYER) == (members[layer].diff_id == members[layer].digest),
                    "OCI manifest layer encoding does not match the Docker image")
        else:
            # Moby's classic store may record the original registry descriptor for a saved raw layer.
            require("repositories" in members and members[layer].diff_id == members[layer].digest
                    and desc == legacy_sources.get(members[layer].diff_id)
                    and desc.get("mediaType") in GZIP_LAYERS and matches(desc.get("digest"), DIGEST)
                    and not desc.get("urls") and "data" not in desc and "artifactType" not in desc
                    and type(desc.get("size")) is int and 0 < desc["size"] <= MAX_LAYER,
                    "OCI manifest points to a different layer")
    return referenced


def verify_image(path, image, commit, config_digest, diff_ids):
    with gzip.open(path, "rb") as stream:
        members = image_members(stream)
    docker_manifest = only(member_json(members, "manifest.json"), "Docker archive must contain a single image")
    require(set(docker_manifest) <= {"Config", "RepoTags", "Layers", "LayerSources"}
            and docker_manifest.get("RepoTags") == [image],
            "Docker archive contains an unexpected tag or parent image")
    config_path = blob_path(config_digest)
    require(docker_manifest.get("Config") == config_path, "Docker image config digest mismatch")
    config = member_json(members, config_path)
    require(config["os"] == "linux" and config["architecture"] == "amd64" and not config.get("variant")
            and config["config"]["Labels"]["org.opencontainers.image.revision"] == commit
            and config["rootfs"] == {"type": "layers", "diff_ids": diff_ids},
            "image config revision, platform or DiffIDs mismatch")
    layers = docker_manifest["Layers"]
    require(isinstance(layers, list) and len(layers) == len(diff_ids)
            and all(matches(layer, BLOB) and layer in members for layer in layers)
            and [members[layer].diff_id for layer in layers] == diff_ids,
            "Docker archive layer hashes or order do not match the receipt")
    used = {"manifest.json", config_path, *layers}
    used.update(validate_oci(members, image, config_path, layers, docker_manifest))
    if "repositories" in members:
        name, tag = image.rsplit(":", 1)
        require(member_json(members, "repositories") == {name: {tag: diff_ids[-1].removeprefix("sha256:")}},
                "Docker repositories metadata does not match the sole expected tag")
        used.add("repositories")
        # Classic Moby writes an extra historical config JSON for each layer.
        extra = set(members) - used
        require(len(extra) <= len(layers), "Docker archive has unexpected extra members")
        for name in extra:
            old = member_json(members, name)
            require(matches(name, BLOB) and matches(old.get("id"), HEX)
                    and old.get("os") == "linux" and "rootfs" not in old and "manifests" not in old
                    and "layers" not in old, "Docker archive contains an unexpected extra blob")
        used.update(extra)
    require(set(members) == used, "Docker archive has unreferenced files")


def staged_bytes(env):
    directory = scratch(env)
    staging = read_json(directory / "staging.json")
    require(staging == {**staging_identity(env), "archive_digest": staging["archive_digest"],
                        "archive_size": staging["archive_size"], "expires_at": staging["expires_at"]}
            and matches(staging["archive_digest"], DIGEST), "stored staging identity mismatch")
    require_artifact_live(staging)
    public = public_identity(env)
    commit, tree, image = candidate(env)
    extract_ciphertext(directory, staging)
    subject, key = d1_age.decrypt(directory, env, copy_hash)
    receipt = read_json(directory / "receipt.json")
    config, diff_ids, inputs = verify_receipt(receipt, staging, commit, tree, image, subject)
    verify_image(directory / SUBJECT, image, commit, config, diff_ids)
    predicate = {
        "source_sha": commit, "source_tree": tree, "source_pr": SOURCE_PR,
        "tag": image.rsplit(":", 1)[1], "image": image, "tar_sha256": subject.removeprefix("sha256:"),
        "config": config, "diff_ids": diff_ids, "platform": PLATFORM, "node_base": NODE_IMAGE,
        "staging": staging, "publication": public, "recipient": key, "inputs_digest": inputs,
    }
    write_json(directory / "predicate.json", predicate)
    if env.get("GITHUB_OUTPUT"):
        with Path(env["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            output.write(f"subject_digest={subject}\n")


def require_artifact_live(staging):
    require(datetime.fromisoformat(staging["expires_at"].replace("Z", "+00:00")) > datetime.now(timezone.utc),
            "staging artifact has expired")


def check_freshness(env):
    directory = scratch(env)
    expected = read_json(directory / "predicate.json")
    public = public_identity(env)
    require_local_window(env)
    identity = staging_identity(env)
    opener = build_opener(NoRedirect())
    token = env.get("GH_TOKEN")
    current = check_staging(lambda endpoint: api_json(opener, endpoint, token), identity, datetime.now(timezone.utc), public)
    require(current == expected["staging"], "approved staging identity changed")
    require_artifact_live(current)


def require_local_window(env):
    predicate = read_json(scratch(env) / "predicate.json")
    require(predicate["publication"] == public_identity(env), "stored publication identity changed")
    _, current_key = d1_age.key_pin(env, datetime.now(timezone.utc))
    require(predicate["recipient"] == current_key, "key pin changed")
    require_artifact_live(predicate["staging"])


def attestation_matches(payload, predicate):
    public = predicate["publication"]
    run_uri = f"https://github.com/{REPO}/actions/runs/{public['run_id']}/attempts/{public['attempt']}"
    expected = {
        "subjectAlternativeName": CERT_IDENTITY,
        "buildSignerDigest": public["workflow_sha"],
        "sourceRepositoryDigest": public["workflow_sha"],
        "sourceRepositoryRef": SOURCE_REF,
        "runInvocationURI": run_uri,
    }
    require(isinstance(payload, list) and payload, "no verified GitHub attestation")
    for entry in payload:
        result = entry["verificationResult"]
        cert = result["signature"]["certificate"]
        if any(cert.get(key) != value for key, value in expected.items()):
            continue
        statement = result["statement"]
        require(statement.get("predicateType") == PREDICATE_TYPE and statement.get("predicate") == predicate
                and statement.get("subject") == [
                    {"name": SUBJECT, "digest": {"sha256": predicate["tar_sha256"]}},
                ], "current public run attestation does not match the exact handoff")
        return
    raise VerificationError("attestation lacks the exact public workflow commit and run provenance")


def verify_attestation(env, runner=subprocess.run):
    directory = scratch(env)
    predicate = read_json(directory / "predicate.json")
    public = public_identity(env)
    require(predicate["publication"] == public, "stored public run identity mismatch")
    path = directory / SUBJECT
    with path.open("rb") as handle:
        _, digest = copy_hash(handle, MAX_ZIP)
    require(digest == f"sha256:{predicate['tar_sha256']}", "attestation subject digest mismatch")
    try:
        require_gh_version(runner=runner)
    except SystemExit:
        raise VerificationError("GitHub CLI 2.102.0 or later is required") from None
    proc = runner(
        ["gh", "attestation", "verify", str(path), "--repo", REPO, "--hostname", "github.com",
         "--cert-identity", CERT_IDENTITY, "--source-ref", SOURCE_REF, "--predicate-type", PREDICATE_TYPE,
         "--source-digest", public["workflow_sha"], "--signer-digest", public["workflow_sha"],
         "--deny-self-hosted-runners", "--format", "json"],
        capture_output=True, text=True, timeout=180,
    )
    require(proc.returncode == 0, "GitHub attestation verification failed")
    attestation_matches(json_bytes(proc.stdout.encode()), predicate)


def main(argv=None):
    commands = {"staging-metadata": staging_metadata, "staged-bytes": staged_bytes, "attestation": verify_attestation, "freshness": check_freshness, "window": require_local_window}
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=commands)
    command = parser.parse_args(argv).command
    os.umask(0o077)
    try:
        if command in {"staged-bytes", "freshness", "window"}:
            d1_age.reviewed_pins(os.environ)
        commands[command](os.environ)
    except (VerificationError, d1_age.TransportError) as error:
        print(f"Private handoff rejected: {error}", file=sys.stderr)
        return 1
    except (AttributeError, EOFError, KeyError, OSError, OverflowError, RuntimeError, TypeError, ValueError,
            tarfile.TarError, zipfile.BadZipFile, zlib.error, struct.error, subprocess.TimeoutExpired, URLError):
        print(f"Private handoff rejected: {command} could not validate its inputs", file=sys.stderr)
        return 1
    print(f"Private handoff verified: {command}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
