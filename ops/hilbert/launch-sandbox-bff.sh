#!/bin/bash -p
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin

base=/home/naglecpopetz_gmail_com
node24="$base/.local/opt/node24"
runtime="$base/projects/hilbert-runtime"
state="$base/.local/state/hilbert-sandbox"
shared="$state/shared"
config="$base/.config/hilbert-sandbox"
relay="$base/.config/hilbert-v4"
bff="$state/bff-state"
creds=/run/hilbert-sandbox-bff-creds

for file in "$config/ui.token" "$config/core.bearer" "$relay/hq-relay-ro.token"; do
  if [[ ! -f "$file" || ! -r "$file" || ! -s "$file" || -L "$file" ||
        $(stat -c %a "$file") != 600 ]] || ! grep -q '[^[:space:]]' "$file"; then
    printf 'Missing or invalid private file (expected 0600): %s\n' "$file" >&2
    exit 1
  fi
done

for dir in "$state" "$bff" "$bff/bff-home" "$bff/pending-audio" \
           "$shared" "$shared/data" "$shared/data/locks" "$shared/vault"; do
  if [[ $(realpath -m "$dir") != "$dir" ]]; then
    printf 'Refusing redirected sandbox directory: %s\n' "$dir" >&2
    exit 1
  fi
  install -d -m 0700 "$dir"
done

exec /usr/bin/bwrap --clearenv --unshare-pid --unshare-ipc --die-with-parent --new-session \
  --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs "$base" \
  --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \
  --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/hosts /etc/hosts \
  --ro-bind-try /etc/nsswitch.conf /etc/nsswitch.conf --ro-bind /etc/ssl /etc/ssl \
  --ro-bind-try /etc/ca-certificates /etc/ca-certificates --ro-bind-try /etc/localtime /etc/localtime \
  --ro-bind-try /etc/passwd /etc/passwd --ro-bind-try /etc/group /etc/group \
  --ro-bind-try /etc/ld.so.cache /etc/ld.so.cache --ro-bind-try /etc/alternatives /etc/alternatives \
  --ro-bind "$node24" "$node24" --ro-bind "$runtime" "$runtime" \
  --bind "$bff" "$bff" --bind "$shared" "$shared" \
  --dir "$creds" --ro-bind "$config/ui.token" "$creds/ui.token" \
  --ro-bind "$config/core.bearer" "$creds/core.bearer" \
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
  --setenv HOME "$bff/bff-home" --setenv HOST 127.0.0.1 --setenv PORT 8749 \
  --setenv HILBERT_SANDBOX_BFF_STATE_DIR "$bff" --setenv EXPECTED_MODEL gemini-4-neon \
  --setenv SANDBOX_CORE_URL http://127.0.0.1:8725 --setenv SANDBOX_CORE_BEARER_FILE "$creds/core.bearer" \
  --setenv HILBERT_SANDBOX_TOKEN_FILE "$creds/ui.token" \
  --setenv HILBERT_SANDBOX_ALLOWED_ORIGINS https://cloud-bb-worker--8749.getbb.app \
  --setenv HILBERT_PROD_STATE_DIR "$base/.local/state/hilbert" \
  --chdir "$runtime" -- "$node24/bin/node" --experimental-strip-types \
  "$runtime/scripts/sandbox/server.ts" --mode live --host 127.0.0.1 --port 8749
