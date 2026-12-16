#!/bin/bash -p
set -euo pipefail
umask 077

base=/home/naglecpopetz_gmail_com
export PATH="$base/.local/opt/node24/bin:/usr/local/bin:/usr/bin:/bin"
runtime="$base/projects/hilbert-runtime"
repo=$(realpath "$(dirname "${BASH_SOURCE[0]}")/../..")
commit=$(git -C "$repo" rev-parse --verify --end-of-options "${1:-HEAD}^{commit}")
[[ $("$base/.local/opt/node24/bin/node" --version) == v24.* ]] || exit 1

check_runtime_secrets() {
  local forbidden
  forbidden=$(find "$1" -type d -name node_modules -prune -o \
    \( -name .env -o \( -name '.env.*' ! -name .env.example \) \
       -o -name '*.token' -o -name '*.key' -o -name '*.pem' -o -name core.env \
       -o -name bot.env -o -name poll.env -o -name antigravity-oauth-token \) -print -quit)
  if [[ -n "$forbidden" ]]; then
    printf 'Refusing release with forbidden file: %s\n' "$forbidden" >&2
    exit 1
  fi
}

# Export committed sources only. Keep the running tree untouched until both builds pass.
stage=$(mktemp -d "$base/projects/.hilbert-runtime.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git -C "$repo" archive --format=tar "$commit" | tar -xf - -C "$stage"
check_runtime_secrets "$stage"
(
  cd "$stage"
  unset ASSISTANT_DATA_DIR ASSISTANT_VAULT_DIR IVA_ROOT
  npm ci
  npm run build
  cd "$stage/apps/hilbert-sandbox"
  npm ci
  npm run build
)
check_runtime_secrets "$stage"

# Preserve the previous release outside the sandbox mount for rollback.
exec 9>"$base/projects/.hilbert-runtime.lock"
flock 9
if [[ -L "$runtime" || ( -e "$runtime" && ! -d "$runtime" ) ]]; then
  printf 'Refusing unexpected runtime path: %s\n' "$runtime" >&2
  exit 1
fi
if [[ -d "$runtime" ]]; then
  mv -T -- "$runtime" "$stage.previous"
  printf 'Previous runtime: %s\n' "$stage.previous"
fi
if ! mv -T -- "$stage" "$runtime"; then
  if [[ -d "$stage.previous" ]]; then
    mv -T -- "$stage.previous" "$runtime"
  fi
  exit 1
fi
trap - EXIT
printf 'Provisioned %s at %s (secret check passed)\n' "$commit" "$runtime"
