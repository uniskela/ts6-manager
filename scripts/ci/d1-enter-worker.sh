#!/usr/bin/env bash
# Trusted setup, executed as root only in the disposable hosted runner's unshared mount namespace.
set -euo pipefail
mount --make-rprivate /
root=$1 uid=$2 gid=$3 work=$4
shift 4
mkdir -p "$root"/{usr,etc,dev,proc,sys,tmp,run,work}
chmod 1777 "$root/tmp"
mount --bind /usr "$root/usr"
mount -o remount,bind,ro,nosuid,nodev "$root/usr"
# Only the rootless UID/GID mapping helpers need their setuid bits.
for helper in newuidmap newgidmap; do
  test -u "/usr/bin/$helper"
  mount --bind "/usr/bin/$helper" "$root/usr/bin/$helper"
  mount -o remount,bind,ro,nodev "$root/usr/bin/$helper"
done
for path in bin sbin lib lib64; do
  test -L "/$path"
  ln -s "usr/$path" "$root/$path"
done
mount -t proc -o nosuid,nodev,noexec proc "$root/proc"
mount -t sysfs -o nosuid,nodev,noexec,ro sysfs "$root/sys"
mount --bind "$work" "$root/work"
mount -t tmpfs -o nosuid,noexec,size=64m tmpfs "$root/dev"
for device in null zero full random urandom tty; do
  touch "$root/dev/$device"
  mount --bind "/dev/$device" "$root/dev/$device"
done
mkdir -m 1777 "$root/dev/shm"
mount -t tmpfs -o nosuid,nodev,noexec,size=128m,mode=1777 tmpfs "$root/dev/shm"
ln -s /proc/self/fd "$root/dev/fd"
ln -s /proc/self/fd/0 "$root/dev/stdin"
ln -s /proc/self/fd/1 "$root/dev/stdout"
ln -s /proc/self/fd/2 "$root/dev/stderr"
getent passwd d1worker > "$root/etc/passwd"
getent group d1worker > "$root/etc/group"
awk -F: '$1 == "d1worker" {print; found=1} END {exit !found}' /etc/subuid > "$root/etc/subuid"
awk -F: '$1 == "d1worker" {print; found=1} END {exit !found}' /etc/subgid > "$root/etc/subgid"
printf 'passwd: files\ngroup: files\nhosts: files\n' > "$root/etc/nsswitch.conf"
printf '127.0.0.1 localhost\n' > "$root/etc/hosts"
exec chroot --userspec "$uid:$gid" --groups "$gid" "$root" \
  /usr/bin/env -i HOME=/work PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  /usr/bin/bash /work/worker.sh "$@"
