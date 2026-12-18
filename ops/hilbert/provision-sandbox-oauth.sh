#!/bin/bash -p
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin

base=/home/naglecpopetz_gmail_com
source_dir="$base/.gemini/antigravity-cli"
state="$base/.local/state/hilbert-sandbox"
core="$state/core-home"
dest="$core/.gemini/antigravity-cli"
files=(antigravity-oauth-token)
optional=credential-user-scope
if [[ -e "$source_dir/$optional" || -L "$source_dir/$optional" || -L "$dest/$optional" ]]; then
  files+=("$optional")
fi

if [[ $(realpath -m "$source_dir") != "$source_dir" || $(realpath -m "$dest") != "$dest" ]]; then
  printf 'Refusing redirected OAuth directory\n' >&2
  exit 1
fi
for name in "${files[@]}"; do
  if [[ ! -f "$source_dir/$name" || ! -r "$source_dir/$name" || ! -s "$source_dir/$name" ||
        -L "$source_dir/$name" || -L "$dest/$name" ]]; then
    printf 'Missing or unsafe OAuth file: %s\n' "$name" >&2
    exit 1
  fi
done

install -d -m 0700 "$state" "$core" "$core/.gemini" "$dest"
stage=$(mktemp -d "$dest/.oauth.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
for name in "${files[@]}"; do
  cp --no-dereference -- "$source_dir/$name" "$stage/$name"
  [[ -f "$stage/$name" && ! -L "$stage/$name" && -s "$stage/$name" ]] || exit 1
  chmod 0600 "$stage/$name"
done
for name in "${files[@]}"; do
  mv -T -- "$stage/$name" "$dest/$name"
done
