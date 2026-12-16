#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.local/opt/node24/bin:$HOME/.cargo/bin:$PATH"

npx tauri build --ci --bundles deb

cd src-tauri/target/release/bundle/deb
for package in ./*.deb; do
  (
    work=$(mktemp -d "$PWD/.deb-check.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    # GNU ar deterministic mode writes 0/0 for UID/GID so 9-digit cloud builder UIDs
    # never overflow the 6-byte ar header fields.
    (
      cd "${package%.deb}"
      ar crD "$work/hilbert-sandbox.deb" debian-binary control.tar.gz data.tar.gz
    )
    dpkg-deb --info "$work/hilbert-sandbox.deb"
    dpkg-deb --raw-extract "$work/hilbert-sandbox.deb" "$work/root"
    (
      cd "$work/root"
      test -x usr/bin/hilbert-sandbox
      md5sum --check DEBIAN/md5sums
    )
    mv -- "$work/hilbert-sandbox.deb" "$package"
  )
done
