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

valid_https_url() {
  local host port label octet
  [[ $1 =~ ^https://([a-zA-Z0-9.-]+)(:([0-9]{1,5}))?(/.*)?$ ]] || return 1
  host=${BASH_REMATCH[1]} port=${BASH_REMATCH[3]:-443}
  label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  [[ $host =~ ^$label(\.$label)*$ ]] && (( ${#host} <= 253 && 10#$port >= 1 && 10#$port <= 65535 )) || return 1
  # URL parsers treat a numeric last label as IPv4, not a DNS name.
  if [[ ${host##*.} =~ ^([0-9]+|0[xX][a-fA-F0-9]*)$ ]]; then
    octet='(0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
    [[ $host =~ ^$octet(\.$octet){3}$ ]] || return 1
  fi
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
    HQ_RELAY_TOKEN|HQ_RELAY_TOKEN_FILE|SECOND_BRAIN_MCP_TOKEN|IVA_ENV_FILE|ASSISTANT_DATA_DIR|ASSISTANT_VAULT_DIR|IVA_LOCK_DIR|IVA_ROOT|HOST|PORT|IVA_PORT|ASSISTANT_HOST|WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS|HILBERT_ENABLED|HILBERT_SANDBOX_SCOPED_AUTH|TELEGRAM_MIGRATION_NO_DROP|HILBERT_ALLOW_UNCONFINED_TEST|PATH|HOME|ASSISTANT_BEARER_FILE|ANTIGRAVITY_COMMAND|AGY_COMMAND|CLAUDE_COMMAND|OLLAMA_BASE_URL|NODE_OPTIONS|LD_*|BASH_ENV|ENV|INVOCATION_ID)
      fail "forbidden hilbert.env key: $key" ;;
  esac
  values[$key]=$value
done < "$file"

# /model retains inactive providers' settings. Never accept a runtime fallback
# for the active model, even when that provider has a built-in default.
provider=${values[MODEL_PROVIDER]:-}
case "$provider" in
  openrouter|opencode|ollama)
    key=${provider^^}_API_KEY
    [[ -n ${values[$key]:-} ]] || fail "missing $key" ;;
  antigravity|codex|claude|custom) ;;
  *) fail 'missing or invalid MODEL_PROVIDER' ;;
esac
if [[ $provider == custom || -v values[CUSTOM_BASE_URL] ]]; then
  valid_https_url "${values[CUSTOM_BASE_URL]:-}" || fail 'missing or invalid HTTPS CUSTOM_BASE_URL'
fi
key=${provider^^}_MODEL
model=${values[$key]:-}
if [[ $provider == opencode ]]; then model=${model#opencode-go/}; fi
[[ $model =~ ^[a-zA-Z0-9._:/-]+$ ]] || fail "missing or invalid $key"

for assignment in ANTIGRAVITY_PERMISSIONS=autonomous ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS=1 \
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
if [[ -v values[HILBERT_GUEST_DAILY_LIMIT] ]]; then
  [[ ${values[HILBERT_GUEST_DAILY_LIMIT]} =~ ^([1-9][0-9]{0,3}|10000)$ ]] || fail 'invalid HILBERT_GUEST_DAILY_LIMIT (expected 1..10000)'
fi
if [[ -v values[HILBERT_GUEST_BASE_URL] ]]; then
  url=${values[HILBERT_GUEST_BASE_URL]}
  valid_https_url "$url" || fail 'missing or invalid HTTPS HILBERT_GUEST_BASE_URL'
  [[ ${url%/} == https://generativelanguage.googleapis.com/v1beta/openai || -n ${values[HILBERT_GUEST_API_KEY]:-} ]] || fail 'missing guest endpoint credential'
fi
