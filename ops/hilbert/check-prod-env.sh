#!/bin/bash -p
# Both units load this file before ExecStartPre. Never source it, echo a value,
# or use its IVA_ENV_FILE to decide which file gets checked.
set -euo pipefail
export PATH=/usr/bin:/bin LC_ALL=C
fail() { printf 'hilbert-prod: %s\n' "$1" >&2; exit 1; }
private_file() {
  [[ -f $1 && ! -L $1 && -O $1 && -r $1 && -s $1 && $(stat -c %a -- "$1") == 600 ]] &&
    grep -q '[^[:space:]]' -- "$1" || fail "missing or unsafe $2 (expected private 0600 file)"
}

(( $# == 0 )) || fail 'unexpected arguments'
# Under systemd, %h is the user database home, not an EnvironmentFile override.
if [[ -n ${INVOCATION_ID:-} ]]; then
  [[ $HOME == "$(getent passwd "$UID" | cut -d: -f6)" ]] || fail 'invalid service home'
fi
file="$HOME/.config/hilbert-prod/hilbert.env"
private_file "$file" hilbert.env
# Bash would otherwise silently discard NUL bytes in a line-oriented read.
if IFS= read -r -d '' _ < "$file"; then fail 'invalid hilbert.env bytes'; fi

declare -A values=()
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
  [[ $line =~ ^([A-Z][A-Z0-9_]*)=([a-zA-Z0-9_.,:@+=/-]*)$ ]] || fail 'invalid literal hilbert.env assignment'
  key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
  [[ ! -v values[$key] ]] || fail 'duplicate hilbert.env assignment'
  case "$key" in
    HQ_RELAY_TOKEN|HQ_RELAY_TOKEN_FILE|SECOND_BRAIN_MCP_TOKEN|IVA_ENV_FILE|ASSISTANT_DATA_DIR|ASSISTANT_VAULT_DIR|IVA_LOCK_DIR|IVA_ROOT|HOST|PORT|IVA_PORT|ASSISTANT_HOST|WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS|HILBERT_ENABLED|HILBERT_SANDBOX_SCOPED_AUTH|TELEGRAM_MIGRATION_NO_DROP|HILBERT_ALLOW_UNCONFINED_TEST|PATH|HOME|ASSISTANT_BEARER_FILE|ANTIGRAVITY_COMMAND|AGY_COMMAND|NODE_OPTIONS|LD_*|BASH_ENV|ENV|INVOCATION_ID)
      fail "forbidden hilbert.env key: $key" ;;
  esac
  values[$key]=$value
done < "$file"

for assignment in MODEL_PROVIDER=antigravity ANTIGRAVITY_MODEL=gemini-4-neon \
  ANTIGRAVITY_PERMISSIONS=autonomous ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS=1 \
  HILBERT_GUEST_PROVIDER=custom HILBERT_GUEST_MODEL=gemini-4-hydrogen SEARCH_PROVIDER=gemini \
  LOCAL_ASR_URL=http://127.0.0.1:44130 LOCAL_ASR_MODEL=gigaam LOCAL_ASR_LANGUAGE=ru \
  TRANSCRIBE_TIMEOUT_MS=180000 SECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp \
  HQ_RELAY_URL=http://127.0.0.1:18742; do
  key=${assignment%%=*}
  [[ ${values[$key]:-} == "${assignment#*=}" ]] || fail "missing or invalid $key"
done
for key in SECOND_BRAIN_MCP_TOKEN_FILE TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET_TOKEN \
  TELEGRAM_ALLOWED_USER_IDS OWNER_USER_ID ASSISTANT_BEARER GEMINI_API_KEY; do
  [[ -n ${values[$key]:-} ]] || fail "missing $key"
done
[[ ${values[OWNER_USER_ID]} =~ ^[1-9][0-9]*$ && ,${values[TELEGRAM_ALLOWED_USER_IDS]}, == *",${values[OWNER_USER_ID]},"* ]] || fail 'invalid owner or Telegram allowlist'
[[ ${values[SECOND_BRAIN_MCP_TOKEN_FILE]} == /* ]] || fail 'invalid Second Brain credential path'
private_file "${values[SECOND_BRAIN_MCP_TOKEN_FILE]}" SECOND_BRAIN_MCP_TOKEN_FILE
if [[ -v values[HILBERT_GUEST_BASE_URL] ]]; then
  url=${values[HILBERT_GUEST_BASE_URL]}
  [[ $url =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/[^[:space:]]*)?$ ]] || fail 'guest endpoint must use HTTPS'
  [[ ${url%/} == https://generativelanguage.googleapis.com/v1beta/openai || -n ${values[HILBERT_GUEST_API_KEY]:-} ]] || fail 'missing guest endpoint credential'
fi
