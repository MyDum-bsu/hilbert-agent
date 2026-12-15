#!/bin/sh
# No package manager or network access is needed for this single Linux binary.
set -eu
if [ "$(uname -s)" != Linux ]; then exit 0; fi
if ! command -v rustc >/dev/null 2>&1 && [ -x "${HOME:-}/.cargo/bin/rustc" ]; then
  PATH="$HOME/.cargo/bin:$PATH"
fi
umask 022
cd "$(dirname "$0")"
tmp=$(mktemp -d ./.build.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
rustc --edition=2024 -D warnings -C opt-level=2 -C strip=symbols \
  -C panic=abort --remap-path-prefix="$PWD=." main.rs -o "$tmp/hilbert-landlock"
if [ "$#" -eq 1 ] && [ "$1" = test ]; then
  rustc --edition=2024 -D warnings --test main.rs -o "$tmp/check"
  "$tmp/check"
fi
mv -T -- "$tmp/hilbert-landlock" hilbert-landlock
