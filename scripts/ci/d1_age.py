"""Bounded native age transport for the D1 qualification handoff."""
from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import subprocess
import tarfile
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

GIB = 1024 ** 3
MIB = 1024 ** 2
MAX_AGE = GIB + 2 * MIB
MAX_ENVELOPE = GIB + MIB
MAX_IMAGE = GIB
MAX_RECEIPT = 64 * 1024
MAX_HEADER = 64 * 1024
CIPHERTEXT = "handoff.age"
AGE_SHA256 = "6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af"
KEYGEN_SHA256 = "bcc001aa922dd062ebc8a83385abac101737e3cab7e7efc316097c374fabb7e3"
RECIPIENT = re.compile(r"age1pq1[023456789acdefghjklmnpqrstuvwxyz]{100,3000}")
UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
BLOCK = tarfile.BLOCKSIZE


class TransportError(Exception):
    """An error suitable for a workflow log."""


def require(ok, message):
    if not ok:
        raise TransportError(message)


def reviewed_pins(env):
    config = Path(__file__).with_name("d1-handoff-key.json")
    with config.open(encoding="ascii") as handle:
        pins = json.load(handle)
    for name in ("D1_HANDOFF_RECIPIENT", "D1_HANDOFF_RECIPIENT_SHA256",
                 "D1_HANDOFF_NOT_BEFORE", "D1_HANDOFF_NOT_AFTER"):
        env[name] = pins[name]


def key_pin(env, now):
    recipient = env.get("D1_HANDOFF_RECIPIENT", "")
    require(RECIPIENT.fullmatch(recipient), "invalid native hybrid recipient pin")
    fingerprint = hashlib.sha256(recipient.encode("ascii")).hexdigest()
    require(fingerprint == env.get("D1_HANDOFF_RECIPIENT_SHA256"), "recipient fingerprint mismatch")
    start = env.get("D1_HANDOFF_NOT_BEFORE", "")
    end = env.get("D1_HANDOFF_NOT_AFTER", "")
    require(UTC.fullmatch(start) and UTC.fullmatch(end), "invalid UTC key window")
    low, high = (datetime.fromisoformat(value) for value in (start, end))
    require(low <= now < high and high - low <= timedelta(hours=24), "key window is inactive or oversized")
    return recipient, {"fingerprint": f"sha256:{fingerprint}", "not_before": start, "not_after": end}


def tool(env, name, expected):
    path = Path(env["RUNNER_TEMP"]) / "d1-age" / name
    with path.open("rb") as handle:
        require(hashlib.file_digest(handle, "sha256").hexdigest() == expected, "age executable digest mismatch")
    return path


def check_header(path):
    with path.open("rb") as handle:
        # The native hybrid stanza has exactly one argument and one wrapped key.
        remaining = MAX_HEADER
        lines = []
        for _ in range(4):
            lines.append(handle.readline(remaining))
            remaining -= len(lines[-1])
        start, stanza, wrapped, footer = lines
    require(sum(map(len, (start, stanza, wrapped, footer))) <= MAX_HEADER
            and start == b"age-encryption.org/v1\n"
            and re.fullmatch(rb"-> mlkem768x25519 [A-Za-z0-9+/]{1494}\n", stanza)
            and re.fullmatch(rb"[A-Za-z0-9+/]{43}\n", wrapped)
            and re.fullmatch(rb"--- [A-Za-z0-9+/]{43}\n", footer), "unexpected age recipient or header")


def take_bytes(source, target, cap):
    size = 0
    while data := source.read(MIB):
        size += len(data)
        require(size <= cap, "age output exceeds size limit")
        target.write(data)
    require(size > 0, "age returned empty output")


def run_age(command, destination, cap):
    output = destination.open("xb")
    try:
        with output, subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={"PATH": "/usr/bin:/bin"}, start_new_session=True,
        ) as process:
            old = signal.getsignal(signal.SIGALRM)

            def expired(*_):
                raise TransportError("age operation exceeded its time limit")

            try:
                signal.signal(signal.SIGALRM, expired)
                signal.alarm(180)
                take_bytes(process.stdout, output, cap)
                require(process.wait() == 0, "age could not authenticate or encode the handoff")
            finally:
                signal.alarm(0)
                signal.signal(signal.SIGALRM, old)
                if process.poll() is None:
                    process.kill()
    except BaseException:
        destination.unlink(missing_ok=True)
        raise


@contextmanager
def private_identity(directory, env, recipient):
    raw = env.pop("D1_HANDOFF_AGE_IDENTITY", "")
    lines = [line for line in raw.splitlines() if line and not line.startswith("#")]
    require(len(raw) <= MAX_RECEIPT and len(lines) == 1
            and re.fullmatch(r"AGE-SECRET-KEY-PQ-1[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58,65}", lines[0]),
            "invalid native hybrid identity")
    path = directory / "identity"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(lines[0] + "\n")
        derived = subprocess.run([tool(env, "age-keygen", KEYGEN_SHA256), "-y", path],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 env={"PATH": "/usr/bin:/bin"}, timeout=10, check=False)
        require(derived.returncode == 0 and derived.stdout == (recipient + "\n").encode("ascii"),
                "private identity does not match the approved recipient")
        yield path
    finally:
        path.unlink()


def pack(directory, envelope, files):
    with envelope.open("xb") as output, tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, limit in files.items():
            with (directory / name).open("rb") as handle:
                info = tarfile.TarInfo(name)
                source = os.fstat(handle.fileno())
                info.size = source.st_size
                require(0 < info.size <= limit, "envelope member exceeds its limit")
                info.mode = 0o600
                tar.addfile(info, handle)
    require(envelope.stat().st_size <= MAX_ENVELOPE, "plain envelope exceeds its size limit")


def unpack(directory, envelope, files, copy_hash):
    valid = set()
    zero = bytes(BLOCK)
    with envelope.open("rb") as source:
        try:
            while (header := source.read(BLOCK)) != zero:
                require(len(header) == BLOCK and header[257:265] == b"ustar\00000", "invalid ustar envelope")
                info = tarfile.TarInfo.frombuf(header, "ascii", "strict")
                name = info.name
                require(info.type == tarfile.REGTYPE and not info.linkname and name in files
                        and name not in valid and 0 < info.size <= files[name], "invalid envelope member")
                with (directory / name).open("xb") as output:
                    valid.add(name)
                    remaining = info.size
                    while remaining:
                        data = source.read(min(MIB, remaining))
                        require(data, "truncated envelope member")
                        output.write(data)
                        remaining -= len(data)
                pad = (-info.size) % BLOCK
                require(source.read(pad) == bytes(pad), "invalid envelope padding")
            require(valid == set(files) and source.read(BLOCK) == zero, "incomplete envelope")
            ending = (-source.tell()) % tarfile.RECORDSIZE
            require(source.read(ending) == bytes(ending) and not source.read(1), "unexpected envelope trailer")
        except BaseException:
            for name in valid:
                (directory / name).unlink()
            raise
    with (directory / "image.tar.gz").open("rb") as handle:
        return copy_hash(handle, MAX_IMAGE)[1]


def encrypt(directory, env):
    recipient, _ = key_pin(env, datetime.now(timezone.utc))
    envelope = directory / "handoff.tar"
    require(not envelope.exists() and not envelope.is_symlink(), "unexpected plaintext scratch file")
    try:
        pack(directory, envelope, {"receipt.json": MAX_RECEIPT, "image.tar.gz": MAX_IMAGE})
        run_age([tool(env, "age", AGE_SHA256), "-r", recipient, envelope],
                directory / CIPHERTEXT, MAX_AGE)
        check_header(directory / CIPHERTEXT)
    finally:
        envelope.unlink(missing_ok=True)


def decrypt(directory, env, copy_hash):
    recipient, pin = key_pin(env, datetime.now(timezone.utc))
    source = directory / CIPHERTEXT
    envelope = directory / "handoff.tar"
    check_header(source)
    require(not envelope.exists() and not envelope.is_symlink(), "unexpected plaintext scratch file")
    try:
        with private_identity(directory, env, recipient) as identity:
            run_age([tool(env, "age", AGE_SHA256), "-d", "-i", identity, source], envelope, MAX_ENVELOPE)
        subject = unpack(directory, envelope,
                         {"receipt.json": MAX_RECEIPT, "image.tar.gz": MAX_IMAGE}, copy_hash)
        return subject, pin
    finally:
        envelope.unlink(missing_ok=True)
