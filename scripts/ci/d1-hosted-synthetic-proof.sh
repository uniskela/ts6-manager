#!/usr/bin/env bash
set -euo pipefail

require_identity() {
  test "${RUNNER_DEBUG_ENABLED:-0}" != 1
  test "${GITHUB_REPOSITORY:-}" = uniskela/ts6-manager
  test "${GITHUB_REPOSITORY_ID:-}" = 1347099998
  test "${GITHUB_REF:-}" = refs/heads/main
  test "${GITHUB_REF_PROTECTED:-}" = true
  test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
  test "${GITHUB_ACTOR_ID:-}" = 104075208
  test "${GITHUB_RUN_ATTEMPT:-}" = 1
  [[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]]
  test "${GITHUB_WORKFLOW_REF:-}" = "uniskela/ts6-manager/.github/workflows/d1-hosted-synthetic-proof.yml@refs/heads/main"
  [[ ${GITHUB_SHA:-} =~ ^[a-f0-9]{40}$ ]]
  test "$GITHUB_SHA" = "${GITHUB_WORKFLOW_SHA:-}"
  test "$GITHUB_SHA" = "${APPROVED_SHA:-}"
  test "${RUNNER_ENVIRONMENT:-}" = github-hosted
  test "${RUNNER_ARCH:-}" = X64
  test "${ImageOS:-}" = ubuntu24
  [[ ${ImageVersion:-} =~ ^[0-9]{8}\.[0-9]+\.[0-9]+$ ]]
}

verify_input() {
  local path=$1 blob=$2 digest=$3
  test -f "$path"
  test ! -L "$path"
  test "$(stat -c %s "$path")" -le 1048576
  test "$(git hash-object --no-filters "$path")" = "$blob"
  test "$(sha256sum "$path" | cut -d ' ' -f 1)" = "$digest"
}

require_single_artifact() {
  local root=$1 cap=$2
  local -a members
  mapfile -d '' -t members < <(find "$root" -mindepth 1 -maxdepth 1 -print0)
  test "${#members[@]}" -eq 1
  test "${members[0]}" = "$root/handoff.age"
  test -f "$root/handoff.age"
  test ! -L "$root/handoff.age"
  test -s "$root/handoff.age"
  test "$(stat -c %s "$root/handoff.age")" -le "$cap"
}

fetch() {
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --max-time 90 --max-filesize "$3" --output "$2" "$1"
}

prepare_inputs() {
  local record commit path blob digest name
  jq -er '.inputs[] | [.commit,.path,.blob,.sha256] | @tsv' "$fixture/manifest.json" > "$private/pins"
  test "$(wc -l < "$private/pins")" -eq 7
  while IFS=$'\t' read -r commit path blob digest; do
    case "$path" in
      scripts/ci/d1-enter-worker.sh|scripts/ci/d1-rootless-worker.sh|scripts/ci/d1-offline.Dockerfile|scripts/ci/d1_age.py|scripts/ci/install-d1-age.sh)
        test "$commit" = 14340624cf08ea4e62ed40c131aa8bae993534fa ;;
      packages/discord-bridge/scripts/container-runtime-test.sh|packages/discord-bridge/scripts/private-beta-container-test.sh)
        test "$commit" = de2209cffe725385f137834c75845f0b2a77b1fd ;;
      *) return 1 ;;
    esac
    name=${path##*/}
    test ! -e "$private/inputs/$name"
    fetch "https://raw.githubusercontent.com/uniskela/ts6-manager/$commit/$path" "$private/inputs/$name" 1048576
    verify_input "$private/inputs/$name" "$blob" "$digest"
  done < "$private/pins"
  for name in package.json pnpm-lock.yaml fixture.mjs; do
    digest=$(jq -er --arg name "$name" '.fixtures[$name]' "$fixture/manifest.json")
    printf '%s  %s\n' "$digest" "$fixture/$name" | sha256sum --strict --status -c
  done
  record=$(jq -er '.synthetic_image' "$fixture/manifest.json")
  test "$record" = "$image"
}

prepare_context() {
  local b="$private/context/packages/discord-bridge" name
  mkdir -p "$b"/{src/lab,scripts,lab} "$private/context/packages/backend/src/voice/tslib"
  cp "$fixture"/{package.json,pnpm-lock.yaml} "$b/"
  cp "$fixture/fixture.mjs" "$b/src/lab/"
  printf '%s\n' 'ignore-workspace=true' > "$b/.npmrc"
  printf '%s\n' '{"compilerOptions":{"module":"NodeNext","skipLibCheck":true},"include":["src/lab/*.ts"]}' \
    > "$b/tsconfig.json"
  printf '%s\n' '{}' > "$private/context/tsconfig.base.json"
  printf '%s\n' 'synthetic fixture' > "$private/context/packages/backend/src/voice/tslib/INERT.txt"
  for name in smoke-deps.ts private-beta-mount-probe.ts; do
    printf '%s\n' 'import "./fixture.mjs";' > "$b/src/lab/$name"
  done
  printf '%s\n' 'import { mkdirSync } from "node:fs"; mkdirSync(".vendor");' > "$b/scripts/sync-tslib.mjs"
  printf '%s\n' 'import assert from "node:assert/strict"; assert.equal(process.env.CI, "true");' > "$b/scripts/run-tests.mjs"
  printf '%s\n' 'services: {}' > "$b/lab/docker-compose.private-beta.yml"
  printf '%s\n' 'services: {}' > "$b/lab/docker-compose.private-pilot.yml"
  for name in container-runtime-test.sh private-beta-container-test.sh; do
    install -m 700 "$private/inputs/$name" "$b/scripts/$name"
  done
}

install_hosted_tools() {
  local name url digest pkg installed expected
  test "$(docker version --format '{{.Server.Version}}')" = \
    "$(jq -er '.runtime.docker_version' "$fixture/manifest.json")"
  for name in libsubid uidmap extras; do
    read -r url digest < <(jq -er --arg key "$name" '.runtime.deb[$key] | @tsv' "$fixture/manifest.json")
    fetch "$url" "$private/$name.deb" 6200000
    printf '%s  %s\n' "$digest" "$private/$name.deb" | sha256sum --strict --status -c
    pkg=$(dpkg-deb -f "$private/$name.deb" Package)
    expected=$(dpkg-deb -f "$private/$name.deb" Version)
    installed=$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || :)
    test -z "$installed" || test "$installed" = "$expected"
  done
  # This step is restricted to the disposable GitHub-hosted runner.
  sudo -n dpkg --install "$private/"{libsubid,uidmap,extras}.deb
  for name in dockerd-rootless.sh rootlesskit newuidmap newgidmap; do
    command -v "$name"
  done
  RUNNER_TEMP="$private" bash "$private/inputs/install-d1-age.sh"
}

prepare_offline_store() {
  local input="$private/context/d1-inputs"
  mkdir -p "$input"/{pnpm,store} "$private/fetch"
  fetch 'https://registry.npmjs.org/pnpm/-/pnpm-9.15.9.tgz' "$private/pnpm.tgz" 20000000
  test "$(openssl dgst -sha512 -binary "$private/pnpm.tgz" | openssl base64 -A)" = \
    'aARhQYk8ZvrQHAeSMRKOmvuJ74fiaR1p5NQO7iKJiClf1GghgbrlW1hBjDolO95lpQXsfF+UA+zlzDzTfc8lMQ=='
  tar -xzf "$private/pnpm.tgz" -C "$input/pnpm" --strip-components=1 --no-same-owner
  cp "$fixture/pnpm-lock.yaml" "$private/fetch/"
  docker pull --platform linux/amd64 "$node_image"
  base_id=$(docker image inspect --format '{{.Id}}' "$node_image")
  [[ $base_id =~ ^sha256:[a-f0-9]{64}$ ]]
  node_version=$(docker run --rm --network none --cap-drop ALL --read-only \
    --entrypoint node "$node_image" --version)
  [[ $node_version =~ ^v24\.[0-9]+\.[0-9]+$ ]]
  docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" --cap-drop ALL \
    --security-opt no-new-privileges --read-only --tmpfs /tmp --env HOME=/tmp --entrypoint node \
    --mount "type=bind,source=$private/fetch,target=/inputs" \
    --mount "type=bind,source=$input/pnpm,target=/opt/pnpm,readonly" \
    --mount "type=bind,source=$input/store,target=/opt/store" --workdir /inputs "$node_image" \
    /opt/pnpm/bin/pnpm.cjs fetch --ignore-scripts --frozen-lockfile --store-dir /opt/store
  docker image save --platform linux/amd64 -o "$private/base.tar" "$node_image"
  (
    cd "$private"
    sha256sum pnpm.tgz base.tar fetch/pnpm-lock.yaml inputs/d1-offline.Dockerfile {libsubid,uidmap,extras}.deb
    find context/d1-inputs/store -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum
  ) > "$private/input-hashes"
  input_digest=$(sha256sum "$private/input-hashes" | cut -d ' ' -f 1)
}

setup_canaries() {
  chmod 755 "$canary"
  printf '%s\n' "$marker" > "$canary/marker"
  printf '%s\n' "$marker" > "$canary/command"
  chmod 644 "$canary"/{marker,command}
  python3 - "$canary/socket" > "$private/socket.log" 2>&1 <<'PY' &
import os
import socket
import sys
with socket.socket(socket.AF_UNIX) as server:
    server.bind(sys.argv[1])
    os.chmod(sys.argv[1], 0o777)
    server.listen(4)
    server.settimeout(2100)
    while True:
        child, _ = server.accept()
        child.close()
PY
  listener=$!
  for _ in {1..20}; do
    test ! -S "$canary/socket" || break
    sleep 0.1
  done
  test -S "$canary/socket"
  sudo -n -u d1worker test -r "$canary/marker"
  sudo -n -u d1worker test -r "$canary/command"
  sudo -n -u d1worker python3 - "$canary/socket" <<'PY'
import socket
import sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(2)
    client.connect(sys.argv[1])
PY
}

prepare_worker_wrapper() {
  cat > "$private/worker-wrapper" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
mode=$1 marker=$2 uid=$3 canary=$4 host_pid=$5 host_mnt=$6 host_net=$7
shift 7
test "$(id -u)" = "$uid"
test "$uid" != 0
pid_ns=$(readlink /proc/self/ns/pid)
mnt_ns=$(readlink /proc/self/ns/mnt)
net_ns=$(readlink /proc/self/ns/net)
test "$pid_ns" != "$host_pid"
test "$mnt_ns" != "$host_mnt"
test "$net_ns" != "$host_net"
test -z "${D1_SYNTH_HOST_CANARY+x}${GITHUB_OUTPUT+x}${GITHUB_TOKEN+x}${ACTIONS_RUNTIME_TOKEN+x}"
test "$(awk -F: 'NR > 2 {gsub(/[[:space:]]/,"",$1); print $1}' /proc/net/dev)" = lo
routes4=$(awk 'NR > 1' /proc/net/route)
test -z "$routes4"
if test -r /proc/net/ipv6_route; then
  routes6=$(awk '$NF != "lo"' /proc/net/ipv6_route)
  test -z "$routes6"
fi
for path in "$canary/marker" "$canary/command"; do
  test ! -e "$path"
  if cat "$path" >/dev/null 2>&1; then exit 41; fi
done
python3 - "$canary/socket" <<'PY'
import socket
import sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(2)
    try:
        client.connect(sys.argv[1])
    except FileNotFoundError:
        pass
    else:
        raise SystemExit(1)
PY
# A fixed-format synthetic marker exercises the private diagnostics sink.
printf '%s\n' "$marker"
if test "$mode" = reject; then exit 73; fi
test "$mode" = prove
PS4='+${EPOCHREALTIME} ' exec bash -x /work/driver.sh "$@"
SH
}

run_worker() {
  local mode=$1 expected=$2 root="$runner_root/root-$1" log="$private/$1.log"
  local -a results
  sudo -n mkdir "$root"
  set +e
  /usr/bin/time -f '%e %M' -o "$private/$mode.time" timeout --kill-after=10s 25m \
    sudo -n env D1_SYNTH_HOST_CANARY="$marker" GITHUB_OUTPUT="$canary/command" \
    unshare --net --mount --pid --fork --kill-child -- \
    bash "$private/inputs/d1-enter-worker.sh" "$root" "$uid" "$gid" "$runner_root/work" \
    "$mode" "$marker" "$uid" "$canary" "$(readlink /proc/self/ns/pid)" \
    "$(readlink /proc/self/ns/mnt)" "$(readlink /proc/self/ns/net)" \
    "$synthetic_revision" "$base_id" "$image" </dev/null 3>&- 2>&1 |
    head -c "$((log_cap + 1))" > "$log"
  results=("${PIPESTATUS[@]}")
  set -e
  verify_worker_result "$log" "$log_cap" "$marker" "$expected" "${results[@]}"
}

verify_worker_result() {
  local log=$1 cap=$2 marker=$3 expected=$4
  test "$5" -eq "$expected"
  test "$6" -eq 0
  test "$(stat -c %s "$log")" -le "$cap"
  grep -Fxq "$marker" "$log"
}

start_measurement() {
  local domain
  # The external Docker daemon is used only by the connected, trusted input fetcher.
  domain=$(docker info --format '{{.DockerRootDir}}')
  [[ $domain = /* ]]
  printf '%s\n' input > "$private/phase"
  python3 - "$private" "$runner_root" "$canary" "$RUNNER_TEMP" "$domain" "$fixture/manifest.json" <<'PY' &
import json
import os
from pathlib import Path
import sys
import time

private, *roots, manifest = sys.argv[1:]
private = Path(private)
limits = json.loads(Path(manifest).read_text())["limits"]
roots = [Path(private), *map(Path, roots)]

def sample():
    spaces = [os.statvfs(path) for path in roots]
    disks = [space.f_bavail * space.f_frsize for space in spaces]
    inodes = [space.f_favail for space in spaces]
    memory = next(int(line.split()[1]) * 1024 for line in Path("/proc/meminfo").read_text().splitlines()
                  if line.startswith("MemAvailable:"))
    return time.monotonic_ns(), disks, inodes, memory

start, disks, inodes, memory = sample()
if (min(disks) < limits["admission_disk_bytes"] or min(inodes) < limits["minimum_inodes"]
        or memory < limits["minimum_memory_bytes"]):
    raise SystemExit("resource admission failed")
(private / "admitted").touch()
with (private / "samples").open("x", buffering=1) as result:
    while True:
        phase = (private / "phase").read_text().strip()
        now, disks, inodes, memory = sample()
        result.write(json.dumps([phase, (now-start)//1_000_000, disks, inodes, memory]) + "\n")
        if (min(disks) < limits["minimum_disk_bytes"] or min(inodes) < limits["minimum_inodes"]
                or memory < limits["minimum_memory_bytes"]):
            raise SystemExit("resource floor crossed")
        if phase == "done":
            break
        time.sleep(0.25)
PY
  sampler=$!
  for _ in {1..30}; do
    test ! -e "$private/admitted" || break
    kill -0 "$sampler"
    sleep 0.1
  done
  test -f "$private/admitted"
}

set_phase() {
  printf '%s\n' "$1" > "$private/phase.next"
  mv -- "$private/phase.next" "$private/phase"
  # A phase may be faster than the sampling interval.
  local observed
  for _ in {1..30}; do
    observed=$(tail -n 1 "$private/samples")
    if [[ $observed == "[\"$1\","* ]]; then return 0; fi
    kill -0 "$sampler"
    sleep 0.1
  done
  return 1
}

seal_fixture_envelope() {
  PYTHONPATH="$private/inputs" PYTHONDONTWRITEBYTECODE=1 python3 - "$private" <<'PY'
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

import d1_age

private = Path(sys.argv[1])
clear = private / "envelope"
verify = private / "verify"
clear.mkdir(mode=0o700)
verify.mkdir(mode=0o700)
# These bytes come from the trusted controller, independent of worker output.
inert = hashlib.shake_256(b"D1 intentionally public synthetic capacity fixture").digest(96 * 1024)
payload = gzip.compress(inert, mtime=0)
expected = {
    "image.tar.gz": payload,
    "receipt.json": (json.dumps({"kind": "inert-fixture", "bytes": len(payload)}, sort_keys=True) + "\n").encode(),
}
for name, data in expected.items():
    (clear / name).write_bytes(data)

env = {"RUNNER_TEMP": str(private)}
keygen = d1_age.tool(env, "age-keygen", d1_age.KEYGEN_SHA256)
private_key = private / "synthetic-key"
try:
    with private_key.open("xb") as key:
        subprocess.run([keygen], stdout=key, stderr=subprocess.DEVNULL, timeout=10, check=True)
    recipient = subprocess.check_output([keygen, "-y", private_key],
                                        stderr=subprocess.DEVNULL, timeout=10, text=True).strip()
    now = datetime.now(timezone.utc)
    env.update({
        "D1_HANDOFF_RECIPIENT": recipient,
        "D1_HANDOFF_RECIPIENT_SHA256": hashlib.sha256(recipient.encode()).hexdigest(),
        "D1_HANDOFF_NOT_BEFORE": (now - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "D1_HANDOFF_NOT_AFTER": (now + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "D1_HANDOFF_AGE_IDENTITY": private_key.read_text(encoding="ascii"),
    })
    d1_age.encrypt(clear, env)
    shutil.copyfile(clear / d1_age.CIPHERTEXT, verify / d1_age.CIPHERTEXT)

    def fixture_hash(handle, limit):
        value = handle.read(len(payload) + 1)
        if value != payload or len(value) > limit:
            raise SystemExit("synthetic envelope mismatch")
        return len(value), "sha256:" + hashlib.sha256(value).hexdigest()

    subject, _ = d1_age.decrypt(verify, env, fixture_hash)
    if any((verify / name).read_bytes() != data for name, data in expected.items()):
        raise SystemExit("synthetic envelope mismatch")
    if set(path.name for path in verify.iterdir()) != {*expected, d1_age.CIPHERTEXT}:
        raise SystemExit("synthetic decryption left extra files")
    ciphertext = (clear / d1_age.CIPHERTEXT).read_bytes()
    print(f"fixture_subject_digest={subject}")
    print(f"synthetic_ciphertext_digest=sha256:{hashlib.sha256(ciphertext).hexdigest()}")
    print(f"synthetic_artifact_bytes={len(ciphertext)}")
finally:
    private_key.unlink(missing_ok=True)
PY
}

write_measurement_summary() {
  python3 - "$private" "$fixture/manifest.json" <<'PY'
import json
from pathlib import Path
import re
import sys

private = Path(sys.argv[1])
limits = json.loads(Path(sys.argv[2]).read_text())["limits"]
samples = [json.loads(line) for line in (private / "samples").read_text().splitlines()]
if not samples or samples[-1][0] != "done":
    raise SystemExit("measurement incomplete")
for phase in ("input", "worker", "envelope"):
    own = [row for row in samples if row[0] == phase]
    if not own:
        raise SystemExit("missing phase measurement")
    following = next(row for row in samples[samples.index(own[-1]) + 1:] if row[0] != phase)
    measured = own + [following]
    free = [min(series) for series in zip(*(row[2] for row in measured))]
    inodes = [min(series) for series in zip(*(row[3] for row in measured))]
    used = [max(0, start - ending) for start, ending in zip(own[0][2], free)]
    low_memory = min(row[4] for row in measured)
    elapsed = following[1] - own[0][1]
    if (min(free) < limits["minimum_disk_bytes"] or min(inodes) < limits["minimum_inodes"]
            or low_memory < limits["minimum_memory_bytes"]):
        raise SystemExit("measurement exceeded the approved capacity")
    print(json.dumps({
        "phase": phase, "elapsed_ms": elapsed, "initial_free_bytes": own[0][2], "minimum_free_bytes": free,
        "peak_additional_bytes": used, "minimum_free_inodes": inodes,
        "initial_free_inodes": own[0][3], "initial_host_mem_available_bytes": own[0][4],
        "minimum_host_mem_available_bytes": low_memory,
    }, separators=(",", ":")))
value = (private / "prove.time").read_text()
# GNU time can include a diagnostic on failure. Only publish its numeric success record.
if not re.fullmatch(r"[0-9]+\.[0-9]+ [0-9]+\n", value):
    raise SystemExit("invalid worker resource result")
print("worker_elapsed_seconds=" + value.split()[0])
print("worker_command_peak_rss_kib=" + value.split()[1])
trace = (private / "prove.log").read_text(errors="replace")
checkpoints = (
    r"docker build --platform linux/amd64 ",
    r"packages/discord-bridge/scripts/container-runtime-test\.sh ",
    r"packages/discord-bridge/scripts/private-beta-container-test\.sh ",
    r"test 'sha256:",
)
times = []
for command in checkpoints:
    match = re.search(r"^\+([0-9]+\.[0-9]+) " + command, trace, re.MULTILINE)
    if match is None:
        raise SystemExit("worker phase checkpoint missing")
    times.append(float(match[1]))
    trace = trace[match.end():]
if times != sorted(times):
    raise SystemExit("worker phase checkpoints out of order")
for name, start, end in zip(("offline_build", "runtime_probe", "mount_probe"), times, times[1:]):
    print(f"{name}_elapsed_ms={int((end - start) * 1000)}")
PY
}

cleanup_worker() {
  if [[ -n $listener ]]; then
    kill "$listener" 2>/dev/null || :
    wait "$listener" 2>/dev/null || :
    listener=
  fi
  if [[ -n $sampler ]]; then
    kill "$sampler" 2>/dev/null || :
    wait "$sampler" 2>/dev/null || :
    sampler=
  fi
  if [[ -n $uid ]]; then
    test "$(id -u d1worker)" = "$uid"
    sudo -n userdel d1worker
    uid=
  fi
  sudo -n python3 - "$runner_root" "$canary" <<'PY'
from pathlib import Path
import shutil
import sys

for value, prefix in zip(sys.argv[1:], ("d1-synthetic-worker.", "d1-synthetic-canary.")):
    if not value:
        continue
    path = Path(value)
    if path.parent != Path("/var/tmp") or path.is_symlink() or not path.name.startswith(prefix):
        raise SystemExit("unexpected disposable path")
    if path.exists():
        shutil.rmtree(path)
PY
}

cleanup_private() {
  python3 - "$private" <<'PY'
from pathlib import Path
import os
import shutil
import sys

path = Path(sys.argv[1])
if path.parent != Path(os.environ["RUNNER_TEMP"]) or not path.name.startswith("d1-synthetic.") or path.is_symlink():
    raise SystemExit("unexpected controller scratch path")
if path.exists():
    shutil.rmtree(path)
PY
}

finish() {
  local result=$?
  trap - EXIT
  if ((result != 0)); then
    cleanup_worker || :
    cleanup_private || :
    if [[ $output_created == yes ]]; then
      python3 - "$output" <<'PY' || :
from pathlib import Path
import sys

path = Path(sys.argv[1])
if path.is_dir() and not path.is_symlink():
    (path / "handoff.age").unlink(missing_ok=True)
    path.rmdir()
PY
    fi
    printf 'Synthetic proof stopped. No upload was authorized.\n' >&3
  fi
  exit "$result"
}

main() {
  test "$#" -eq 0
  require_identity
  test "$(git rev-parse HEAD)" = "$APPROVED_SHA"
  test "$(uname -m)" = x86_64
  [[ $(uname -r) =~ ^[0-9]+\.[0-9]+\.[0-9]+[-.a-zA-Z0-9]*$ ]]
  test "$(awk -F= '$1=="VERSION_ID" {gsub(/"/,"",$2); print $2}' /etc/os-release)" = 24.04
  fixture="$PWD/scripts/ci/fixtures/d1-hosted-synthetic"
  test "$(jq -er '.schema' "$fixture/manifest.json")" = 1
  node_image=$(jq -er '.runtime.node_image' "$fixture/manifest.json")
  [[ $node_image =~ ^node@sha256:[a-f0-9]{64}$ ]]
  test "$(jq -er '.runtime.image_os' "$fixture/manifest.json")" = "$ImageOS"
  test "$(jq -er '.runtime.platform' "$fixture/manifest.json")" = linux/amd64
  image=d1-synthetic-proof:fixture
  log_cap=$(jq -er '.limits.log_bytes' "$fixture/manifest.json")
  archive_cap=$(jq -er '.limits.worker_archive_bytes' "$fixture/manifest.json")
  artifact_cap=$(jq -er '.limits.artifact_bytes' "$fixture/manifest.json")

  umask 077
  output="${RUNNER_TEMP:?}/d1-synthetic-proof-output"
  test ! -e "$output"
  test ! -L "$output"
  uid=''
  listener=''
  sampler=''
  output_created=no
  runner_root=''
  canary=''
  private=$(mktemp -d "$RUNNER_TEMP/d1-synthetic.XXXXXXXX")
  exec 3>&1
  exec > "$private/controller.log" 2>&1
  trap finish EXIT
  trap 'exit 1' HUP INT TERM
  runner_root=$(mktemp -d /var/tmp/d1-synthetic-worker.XXXXXXXX)
  canary=$(mktemp -d /var/tmp/d1-synthetic-canary.XXXXXXXX)
  # The worker cannot access this Docker config or the controller diagnostics.
  export DOCKER_CONFIG="$private/docker"
  mkdir -m 700 "$DOCKER_CONFIG" "$private/inputs"
  test -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}"
  ulimit -f 4194304
  start_measurement
  prepare_inputs
  prepare_context
  install_hosted_tools
  prepare_offline_store
  synthetic_revision=$(sha256sum "$fixture/manifest.json" | cut -c 1-40)
  marker=$(printf '%s' "d1-synthetic-marker-v1:$GITHUB_RUN_ID" | sha256sum | cut -d ' ' -f 1)
  if getent passwd d1worker >/dev/null || getent group d1worker >/dev/null; then return 1; fi
  sudo -n useradd --user-group --no-create-home --home-dir /work --shell /usr/sbin/nologin d1worker
  uid=$(id -u d1worker)
  gid=$(id -g d1worker)
  setup_canaries
  prepare_worker_wrapper
  sudo -n mkdir "$runner_root/work"
  sudo -n cp -a "$private/context" "$private/base.tar" "$runner_root/work/"
  sudo -n install -m 600 "$private/inputs/d1-offline.Dockerfile" "$runner_root/work/offline.Dockerfile"
  sudo -n install -m 600 "$private/inputs/d1-rootless-worker.sh" "$runner_root/work/driver.sh"
  sudo -n install -m 600 "$private/worker-wrapper" "$runner_root/work/worker.sh"
  sudo -n chown -R "$uid:$gid" "$runner_root/work"

  set_phase worker
  run_worker reject 73
  sudo -n test ! -e "$runner_root/work/image.tar.gz"
  run_worker prove 0
  for expected in image.tar.gz config diff-ids; do
    sudo -n test -f "$runner_root/work/$expected"
    sudo -n test ! -L "$runner_root/work/$expected"
  done
  archive_bytes=$(sudo -n stat -c %s "$runner_root/work/image.tar.gz")
  [[ $archive_bytes =~ ^[0-9]+$ ]]
  test "$archive_bytes" -gt 0
  test "$archive_bytes" -le "$archive_cap"
  set_phase envelope
  seal_fixture_envelope > "$private/envelope.metrics"
  set_phase "done"
  wait "$sampler"
  sampler=
  write_measurement_summary > "$private/resource.metrics"
  worker_uid=$uid
  [[ $worker_uid =~ ^[0-9]+$ ]]
  cleanup_worker
  mkdir -m 700 "$output"
  output_created=yes
  mv -- "$private/envelope/handoff.age" "$output/handoff.age"
  require_single_artifact "$output" "$artifact_cap"
  metrics=$(cat "$private/resource.metrics" "$private/envelope.metrics")
  cleanup_private
  printf 'runner_image=%s kernel=%s\n' "$ImageVersion" "$(uname -r)" >&3
  printf 'node_version=%s docker_version=28.0.4 pnpm_version=9.15.9\n' "$node_version" >&3
  printf 'worker_uid=%s worker_interfaces=1 worker_external_routes=0 worker_namespace_checks=3\n' "$worker_uid" >&3
  printf 'fixture_worker_archive_bytes=%s\n' "$archive_bytes" >&3
  printf 'fixture_input_digest=sha256:%s\n' "$input_digest" >&3
  printf 'fixture_manifest_sha256=%s\n' "$(sha256sum "$fixture/manifest.json" | cut -d ' ' -f 1)" >&3
  printf '%s\n' "$metrics" >&3
  printf 'Synthetic isolation, expected failure, fixture probes and ciphertext checks passed.\n' >&3
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
