#!/usr/bin/env bash
# Runs only inside the dedicated hosted worker filesystem and network namespaces.
set -euo pipefail
umask 077
test "$(id -u)" != 0
test "$(ls -1 /sys/class/net)" = lo
cd /work/context
mkdir -m 700 /work/run /work/storage
export XDG_RUNTIME_DIR=/work/run
export DOCKER_HOST=unix:///work/run/docker.sock
export DOCKERD_ROOTLESS_ROOTLESSKIT_NET=host
export DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR=/work/run/rootlesskit
dockerd-rootless.sh --host "$DOCKER_HOST" --data-root /work/storage \
  --iptables=false --ip6tables=false --bridge=none > /work/engine.log 2>&1 &
daemon=$!
trap 'kill "$daemon" 2>/dev/null || :' EXIT
for _ in {1..40}; do
  kill -0 "$daemon"
  if docker info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q '"name=rootless"'; then
    break
  fi
  sleep 1
done
docker info --format '{{json .SecurityOptions}}' | grep -q '"name=rootless"'

commit=$1 base_id=$2 image=$3
docker image load -i /work/base.tar
test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$base_id")" = "$base_id linux/amd64"
docker image tag "$base_id" d1-offline-node:verified
docker build --platform linux/amd64 --pull=false --network none --provenance=false --sbom=false \
  -f /work/offline.Dockerfile --build-arg NODE_IMAGE=d1-offline-node:verified \
  --build-arg "SOURCE_COMMIT=$commit" -t "$image" .
config=$(docker image inspect --format '{{.Id}}' "$image")
packages/discord-bridge/scripts/container-runtime-test.sh "$image"
packages/discord-bridge/scripts/private-beta-container-test.sh "$image"
test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image")" = "$config linux/amd64"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$commit"
docker image save --platform linux/amd64 "$image" | gzip -n > /work/image.tar.gz
test "$(docker image inspect --format '{{.Id}}' "$image")" = "$config"
printf '%s\n' "$config" > /work/config
docker image inspect --format '{{json .RootFS.Layers}}' "$image" > /work/diff-ids
