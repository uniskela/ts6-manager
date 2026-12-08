#!/usr/bin/env bash
set -euo pipefail
umask 077
directory="${RUNNER_TEMP:?}/d1-age"
mkdir -m 700 "$directory"
cd "$directory"
url=https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz
curl --fail --silent --proto '=https' --proto-redir '=https' --location \
  --max-time 90 --max-filesize 20000000 --output release.tar.gz "$url"
curl --fail --silent --proto '=https' --proto-redir '=https' --location \
  --max-time 30 --max-filesize 8192 --output release.proof "$url.proof"
curl --fail --silent --proto '=https' --proto-redir '=https' --location \
  --max-time 60 --max-filesize 6200000 --output sigsum.deb \
  'https://deb.debian.org/debian/pool/main/s/sigsum-go/sigsum-go_1.0.0-2~bpo13+1_amd64.deb'
sha256sum -c --status <<'SUM'
63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  release.tar.gz
ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865  release.proof
f62a3d7b5018ae18c2ee1ae259fb28b5485cd1288df2ec8e0ad7de5cd382486d  sigsum.deb
SUM
# Public release signing keys from the adopted age v1.4.0 SIGSUM.md.
cat > release.pub <<'KEYS'
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U+G+G1kmgwUE2eaRHZG
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAz2WM5CyPLqiNjk7CLl4roDXwKhQ0QExXLebukZEZFS
KEYS
dpkg-deb -x sigsum.deb sigsum
sigsum/usr/bin/sigsum-verify -k release.pub -P sigsum-generic-2025-1 release.proof < release.tar.gz
tar -xzf release.tar.gz --strip-components=1 --no-same-owner --no-same-permissions age/age age/age-keygen
rm release.tar.gz
