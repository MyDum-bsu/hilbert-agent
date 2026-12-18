#!/bin/bash -p
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin

base="$HOME"
node24="$base/.local/opt/node24"
runtime="$base/projects/hilbert-runtime"
state="$base/.local/state/hilbert-sandbox"
shared="$state/shared"
config="$base/.config/hilbert-sandbox"
relay="$base/.config/hilbert-v4"
core="$state/core-home"
creds=/run/hilbert-sandbox-creds

for file in "$config/core.bearer" "$config/core.env" "$relay/sb-mcp.token" "$relay/hq-relay-ro.token"; do
  if [[ ! -f "$file" || ! -r "$file" || ! -s "$file" || -L "$file" ||
        $(stat -c %a "$file") != 600 ]] || ! grep -q '[^[:space:]]' "$file"; then
    printf 'Missing or invalid private file (expected 0600): %s\n' "$file" >&2
    exit 1
  fi
done

# Parse a single literal key. Never execute core.env or import other assignments.
gemini_key=
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" == GEMINI_API_KEY=* ]] || continue
  if [[ -n "$gemini_key" || ! "$line" =~ ^GEMINI_API_KEY=([^[:space:]]+)$ ]]; then
    printf 'Invalid or duplicate GEMINI_API_KEY in core.env\n' >&2
    exit 1
  fi
  gemini_key="${BASH_REMATCH[1]}"
done < "$config/core.env"
[[ -n "$gemini_key" ]] || { printf 'Missing GEMINI_API_KEY in core.env\n' >&2; exit 1; }

AGY_HOST_BIN="$(realpath -e "$base/.local/bin/agy")"
[[ -f "$AGY_HOST_BIN" && -x "$AGY_HOST_BIN" && ${AGY_HOST_BIN##*/} == agy ]] || { printf 'Missing executable agy\n' >&2; exit 1; }

for dir in "$state" "$core" "$shared" "$shared/data" "$shared/data/locks" "$shared/vault"; do
  if [[ $(realpath -m "$dir") != "$dir" ]]; then
    printf 'Refusing redirected sandbox directory: %s\n' "$dir" >&2
    exit 1
  fi
  install -d -m 0700 "$dir"
done

# Pass the secret --setenv argument through a pipe so it never appears in argv.
exec /usr/bin/bwrap --clearenv --unshare-pid --unshare-ipc --die-with-parent --new-session \
  --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs "$base" \
  --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \
  --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/hosts /etc/hosts \
  --ro-bind-try /etc/nsswitch.conf /etc/nsswitch.conf --ro-bind /etc/ssl /etc/ssl \
  --ro-bind-try /etc/ca-certificates /etc/ca-certificates --ro-bind-try /etc/localtime /etc/localtime \
  --ro-bind-try /etc/passwd /etc/passwd --ro-bind-try /etc/group /etc/group \
  --ro-bind "$node24" "$node24" --ro-bind "$runtime" "$runtime" \
  --ro-bind "$(dirname "$AGY_HOST_BIN")" /opt/hilbert-sandbox-bin \
  --bind "$core" "$core" --bind "$shared" "$shared" \
  --dir "$creds" --ro-bind "$config/core.bearer" "$creds/core.bearer" \
  --ro-bind "$relay/sb-mcp.token" "$creds/sb-mcp.token" \
  --ro-bind "$relay/hq-relay-ro.token" "$creds/hq-relay-ro.token" \
  --setenv PATH "$node24/bin:/usr/local/bin:/usr/bin:/bin" --setenv LANG C.UTF-8 --setenv TZ UTC \
  --setenv OWNER_USER_ID 900001 --setenv TELEGRAM_ALLOWED_USER_IDS 900001,900002,900003 \
  --setenv TELEGRAM_ALLOWED_GROUP_IDS -100900001 --setenv TMPDIR /tmp \
  --setenv ASSISTANT_DATA_DIR "$shared/data" --setenv ASSISTANT_VAULT_DIR "$shared/vault" \
  --setenv IVA_LOCK_DIR "$shared/data/locks" --setenv IVA_ROOT "$runtime" \
  --setenv HQ_RELAY_URL http://127.0.0.1:18742 --setenv HQ_RELAY_TOKEN_FILE "$creds/hq-relay-ro.token" \
  --setenv LOCAL_ASR_URL http://127.0.0.1:44130 --setenv LOCAL_ASR_MODEL gigaam \
  --setenv LOCAL_ASR_LANGUAGE ru --setenv LOCAL_ASR_ONLY 1 --setenv TRANSCRIBE_TIMEOUT_MS 180000 \
  --setenv HQ_DRY_RUN 1 \
  --setenv HOME "$core" --setenv HOST 127.0.0.1 --setenv PORT 8725 --setenv IVA_PORT 8725 \
  --setenv ASSISTANT_HOST http://127.0.0.1:8725 --setenv ASSISTANT_BEARER_FILE "$creds/core.bearer" \
  --setenv MODEL_PROVIDER antigravity --setenv ANTIGRAVITY_MODEL gemini-4-neon \
  --setenv ANTIGRAVITY_COMMAND /opt/hilbert-sandbox-bin/agy --setenv ANTIGRAVITY_PERMISSIONS autonomous \
  --setenv ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS 1 \
  --setenv HILBERT_GUEST_PROVIDER custom --setenv HILBERT_GUEST_MODEL gemini-4-hydrogen \
  --setenv SECOND_BRAIN_MCP_URL http://127.0.0.1:18743/mcp \
  --setenv SECOND_BRAIN_MCP_TOKEN_FILE "$creds/sb-mcp.token" \
  --setenv SEARCH_PROVIDER gemini --args 3 \
  --setenv HILBERT_ENABLED 1 --setenv HILBERT_SANDBOX_SCOPED_AUTH 1 \
  --setenv HILBERT_SANDBOX_DISABLE_HOST_TOOLS 1 \
  --setenv IVA_ACP_REQUIRE_BROKER_GRANT 1 --setenv IVA_DISABLE_SCHEDULES 1 \
  --setenv IVA_DISABLE_CATCHUP 1 --setenv IVA_DISABLE_CONNECTIONS 1 --setenv TELEGRAM_WIDGETS never \
  --chdir "$runtime" -- "$node24/bin/node" "$runtime/packages/iva-core/bin/eve.js" start \
  3< <(printf '%s\0' --setenv GEMINI_API_KEY "$gemini_key")
