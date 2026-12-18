#!/bin/bash -p
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin LC_ALL=C
unset TAR_OPTIONS GZIP
fail() { printf 'hilbert-backup: %s\n' "$1" >&2; exit 1; }

state=${HILBERT_STATE_DIR-"$HOME/.local/state/hilbert-prod"}
backup=${HILBERT_BACKUP_DIR-"$state/backups"}
keep=${HILBERT_BACKUP_KEEP-14}
[[ $keep =~ ^[1-9][0-9]*$ ]] || fail 'HILBERT_BACKUP_KEEP must be a positive integer'
[[ -n $state && -n $backup && $state != *$'\n'* && $backup != *$'\n'* ]] || fail 'invalid backup paths'
# A trailing slash dereferences a link. Inspect each component before realpath
# can hide one, including a link followed by /.. or repeated slashes.
while [[ $backup != / && $backup == */ ]]; do backup=${backup%/}; done
p=$backup
while [[ -n $p ]]; do
  [[ ! -L $p ]] || fail 'symlink in backup path'
  [[ $p == */* ]] || break
  p=${p%/*}
done
for dir in data vault; do
  [[ -d $state/$dir && ! -L $state/$dir ]] || fail "missing or unsafe $dir directory"
done
state=$(realpath -e -- "$state")
backup=$(realpath -ms -- "$backup")
[[ $(realpath -m -- "$backup") == "$backup" ]] || fail 'symlink in canonical backup path'
[[ $backup != / && $state/ != "$backup/"* && $backup/ != "$state/data/"* && $backup/ != "$state/vault/"* ]] ||
  fail 'backup directory overlaps source trees'
mkdir -p -- "$backup"
cd -P -- "$backup"
[[ $PWD == "$backup" && -O . && ! -L .backup.lock && ( ! -e .backup.lock || -f .backup.lock ) ]] || fail 'unsafe backup directory or lock'
chmod 00700 .
exec 9>>.backup.lock
flock -n 9 || fail 'backup already running'

# A manual rerun in the same second must never replace an existing pair.
while :; do
  archive=hilbert-prod-$(date -u +%Y%m%dT%H%M%SZ).tar.gz
  [[ -e $archive || -e $archive.sha256 ]] || break
  sleep 1
done
tmp=.$archive.tmp
sum_tmp=.$archive.sha256.tmp
for path in "$tmp" "$sum_tmp" "$archive" "$archive.sha256"; do
  [[ ! -e $path && ! -L $path ]] || fail 'backup path already exists'
done
trap 'rm -f -- "$tmp" "$sum_tmp"; if [[ ! -e $archive ]]; then rm -f -- "$archive.sha256"; fi' EXIT
set -o noclobber
tar -czf - -C "$state" --exclude='*.env' --exclude='*.env.*' \
  --exclude='data/codex-auth.json' --exclude='data/codex-auth.json.*' \
  --exclude='*.token' --exclude='*.session' --exclude='*.session-*' \
  --exclude='*.key' --exclude='*.pem' -- data vault > "$tmp"
# Consume the entire listing so a late gzip/tar error also aborts publication.
tar -tzf "$tmp" | awk '$0 == "data/" {d=1} $0 == "vault/" {v=1} END {exit !(d && v)}' ||
  fail 'archive verification failed'
sum=$(sha256sum < "$tmp")
printf '%s  %s\n' "${sum%% *}" "$archive" > "$sum_tmp"
chmod 0600 -- "$tmp" "$sum_tmp"
# Publish the checksum first: a visible archive is always ready to verify.
mv -T -- "$sum_tmp" "$archive.sha256"
mv -T -- "$tmp" "$archive"
trap - EXIT

# UTC names sort oldest first in the C locale. Leave unrelated files alone.
older=()
for file in hilbert-prod-*.tar.gz; do
  if [[ $file =~ ^hilbert-prod-[0-9]{8}T[0-9]{6}Z\.tar\.gz$ && $file < $archive &&
        -f $file && ! -L $file && -f $file.sha256 && ! -L $file.sha256 ]]; then
    older+=("$file")
  fi
done
total=$(( ${#older[@]} + 1 ))
# Compare digit counts first so a huge keep value cannot overflow shell arithmetic.
if (( ${#keep} <= ${#total} && total > keep )); then
  for file in "${older[@]:0:total-keep}"; do
    rm -f -- "$file" "$file.sha256"
  done
fi
