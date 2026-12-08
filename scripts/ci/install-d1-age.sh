#!/usr/bin/env bash
set -euo pipefail
umask 077
directory="${RUNNER_TEMP:?}/d1-age"
mkdir -m 700 "$directory"
cd "$directory"
url=https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz
curl --fail --silent --proto '=https' --proto-redir '=https' --location \
  --max-time 90 --max-filesize 20000000 --output release.tar.gz "$url"
sha256sum -c --status <<'SUM'
63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  release.tar.gz
SUM
tar -xzf release.tar.gz --strip-components=1 --no-same-owner --no-same-permissions age/age age/age-keygen
rm release.tar.gz
