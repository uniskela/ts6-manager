#!/usr/bin/env bash
# Trusted controller for the protected, manually dispatched hosted builder.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
tools=$PWD/scripts/ci
node_image=node@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a
image="ghcr.io/uniskela/ts6-manager/discord-bridge:private-beta-$APPROVED_COMMIT"
private="${RUNNER_TEMP:?}/d1-build"
publish="$RUNNER_TEMP/d1-public-artifact"
mkdir -m 700 "$private"
exec 3>&2
exec > "$private/diagnostics.log" 2>&1
trap 'printf "D1 offline build did not complete.\n" >&3' ERR
# Keep a bounded diagnostics file and a single dedicated rootless worker.
ulimit -f 4194304
test "$(df -Pk "$RUNNER_TEMP" | awk 'NR==2 {print $4}')" -ge 10485760
for program in sudo dockerd-rootless.sh rootlesskit newuidmap newgidmap; do
  command -v "$program" >/dev/null
done

PYTHONPATH="$tools" python3 - <<'PY'
from datetime import datetime, timezone
import os
import d1_age
d1_age.reviewed_pins(os.environ)
d1_age.key_pin(os.environ, datetime.now(timezone.utc))
PY

git init -q "$private/source"
git -C "$private/source" -c credential.helper= fetch --depth=1 --no-tags \
  https://github.com/uniskela/ts6-manager.git "$APPROVED_COMMIT" </dev/null
test "$(git -C "$private/source" rev-parse FETCH_HEAD)" = "$APPROVED_COMMIT"
test "$(git -C "$private/source" rev-parse 'FETCH_HEAD^{tree}')" = "$APPROVED_TREE"
mkdir "$private/context"
git -C "$private/source" archive "$APPROVED_COMMIT" \
  packages/backend/src/voice/tslib packages/discord-bridge tsconfig.base.json |
  tar -x -C "$private/context" --no-same-owner --no-same-permissions

inputs="$private/context/d1-inputs"
mkdir -p "$inputs/pnpm" "$inputs/store" "$private/fetch"
curl --fail --silent --proto '=https' --max-time 60 --max-filesize 20000000 \
  -o "$private/pnpm.tgz" https://registry.npmjs.org/pnpm/-/pnpm-9.15.9.tgz
python3 - "$private/pnpm.tgz" <<'PY'
import base64
import hashlib
import sys
with open(sys.argv[1], "rb") as handle:
    value = base64.b64encode(hashlib.file_digest(handle, "sha512").digest()).decode()
if value != "aARhQYk8ZvrQHAeSMRKOmvuJ74fiaR1p5NQO7iKJiClf1GghgbrlW1hBjDolO95lpQXsfF+UA+zlzDzTfc8lMQ==":
    raise SystemExit("unpinned pnpm tarball")
PY
tar -xzf "$private/pnpm.tgz" -C "$inputs/pnpm" --strip-components=1
cp "$private/context/packages/discord-bridge/pnpm-lock.yaml" "$private/fetch/"
docker pull --platform linux/amd64 "$node_image"
base_id=$(docker image inspect --format '{{.Id}}' "$node_image")
# The connected fetcher reads the reviewed lockfile and executes only the pinned package manager.
docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" --cap-drop ALL \
  --security-opt no-new-privileges --read-only --tmpfs /tmp --env HOME=/tmp --entrypoint node \
  --mount "type=bind,source=$private/fetch,target=/inputs" \
  --mount "type=bind,source=$inputs/pnpm,target=/opt/pnpm,readonly" \
  --mount "type=bind,source=$inputs/store,target=/opt/store" --workdir /inputs "$node_image" \
  /opt/pnpm/bin/pnpm.cjs fetch --ignore-scripts --frozen-lockfile --store-dir /opt/store
docker image save --platform linux/amd64 -o "$private/base.tar" "$node_image"
sha256sum "$private/pnpm.tgz" "$private/fetch/pnpm-lock.yaml" "$tools/d1-offline.Dockerfile" |
  awk '{print $1}' > "$private/input-hashes"
printf '%s\n' "$node_image" "$base_id" >> "$private/input-hashes"
find "$inputs/store" -type f -printf '%P\0' | LC_ALL=C sort -z |
  (cd "$inputs/store" && xargs -0 -r sha256sum) >> "$private/input-hashes"
inputs_digest="sha256:$(sha256sum "$private/input-hashes" | cut -d' ' -f1)"

# The untrusted build has no inherited runner environment, GitHub paths, host Docker socket,
# or host network. The worker stays rootless within the isolated filesystem.
worker_root=$(mktemp -d /var/tmp/d1-worker.XXXXXXXX)
sudo -n chmod 700 "$worker_root"
sudo -n useradd --user-group --no-create-home --home-dir /work --shell /usr/sbin/nologin d1worker
uid=$(id -u d1worker)
gid=$(id -g d1worker)
sudo -n mkdir "$worker_root/root" "$worker_root/work"
sudo -n cp -a "$private/context" "$private/base.tar" "$worker_root/work/"
sudo -n install -m 600 "$tools/d1-offline.Dockerfile" "$worker_root/work/offline.Dockerfile"
sudo -n install -m 600 "$tools/d1-rootless-worker.sh" "$worker_root/work/worker.sh"
sudo -n chown -R "$uid:$gid" "$worker_root/work"
sudo -n unshare --net --mount --pid --fork --kill-child -- \
  bash "$tools/d1-enter-worker.sh" "$worker_root/root" "$uid" "$gid" "$worker_root/work" \
  "$APPROVED_COMMIT" "$base_id" "$image" </dev/null 3>&-
# Read only fixed regular files from the completed worker.
for item in image.tar.gz config diff-ids; do
  sudo -n test -f "$worker_root/work/$item"
  if sudo -n test -L "$worker_root/work/$item"; then exit 1; fi
  sudo -n stat -c '%s' "$worker_root/work/$item" | awk -v name="$item" \
    '$1 > 0 && $1 <= (name == "image.tar.gz" ? 1073741824 : 65536) {good=1} END {exit !good}'
  # Redirect as the controller to create an owner-only file.
  # shellcheck disable=SC2024
  sudo -n cat "$worker_root/work/$item" > "$private/$item"
done
D1_INPUTS_DIGEST="$inputs_digest" D1_IMAGE="$image" D1_NODE_IMAGE="$node_image" \
  PYTHONPATH="$tools" python3 - "$private" <<'PY'
import os
import sys
from pathlib import Path
import d1_age
from verify_confidential_private_beta_handoff import (
    SUBJECT, copy_hash, read_json, verify_image, verify_receipt, write_json,
)
env = os.environ
root = Path(sys.argv[1])
with (root / SUBJECT).open("rb") as handle:
    _, subject = copy_hash(handle, d1_age.MAX_IMAGE)
receipt = {
    "source": env["APPROVED_COMMIT"], "tree": env["APPROVED_TREE"], "image": env["D1_IMAGE"],
    "node_image": env["D1_NODE_IMAGE"], "config": (root / "config").read_text().strip(),
    "tar_sha256": subject.removeprefix("sha256:"), "diff_ids": read_json(root / "diff-ids"),
    "platform": "linux/amd64", "workflow_sha": env["GITHUB_WORKFLOW_SHA"],
    "run_id": env["GITHUB_RUN_ID"], "attempt": "1", "inputs_digest": env["D1_INPUTS_DIGEST"],
}
config, layers, _ = verify_receipt(receipt, {"workflow_sha": env["GITHUB_WORKFLOW_SHA"],
                                           "run_id": int(env["GITHUB_RUN_ID"])},
                                   receipt["source"], receipt["tree"], receipt["image"], subject)
verify_image(root / SUBJECT, receipt["image"], receipt["source"], config, layers)
write_json(root / "receipt.json", receipt)
d1_age.reviewed_pins(env)
d1_age.encrypt(root, env)
PY
mkdir -m 700 "$publish"
mv "$private/handoff.age" "$publish/handoff.age"
printf 'D1 ciphertext staged for the pinned upload step.\n' >&3
