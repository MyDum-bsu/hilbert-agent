#!/bin/bash -p
# No inherited secrets, host /proc, writable runtime, or relay credential directory.
set -euo pipefail
umask 077
export PATH="$HOME/.local/opt/node24/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin"
runtime="$HOME/projects/hilbert-runtime"
node24="$HOME/.local/opt/node24"
state="$HOME/.local/state/hilbert-prod"
config="$HOME/.config/hilbert-prod"
relay="$HOME/.config/hilbert-v4"
creds=/run/hilbert-prod-creds
core="$state/core-home"
oauth=.gemini/antigravity-cli/antigravity-oauth-token

fail() { printf 'hilbert-prod: %s\n' "$1" >&2; exit 1; }
private() {
  [[ -f $1 && -r $1 && -O $1 && -s $1 && ! -L $1 && $(stat -c %a "$1") == 600 ]] &&
    grep -q '[^[:space:]]' "$1" || fail "missing or unsafe private file: ${1##*/} (need 0600)"
}

# Parse literal assignments only. Never source credential files, export the RW
# token or let an env file select a different host, executable or token path.
declare -A shared=()
secret_args=()
check_env() {
  local kind=$1 file="$config/$1.env" key value line
  local -A seen=()
  private "$file"
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
    [[ $line =~ ^([A-Z][A-Z0-9_]*)=([a-zA-Z0-9_.,:@+=/-]+)$ ]] || fail "invalid $kind.env assignment"
    key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
    [[ ! -v seen[$key] && $value != *hq-relay-rw* && $value != *hq-relay.token* ]] || fail "unsafe $kind.env"
    case "$key" in
      TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET_TOKEN|TELEGRAM_ALLOWED_USER_IDS|OWNER_USER_ID)
        if [[ $kind == core ]]; then shared[$key]=$value
        else [[ ${shared[$key]:-} == "$value" ]] || fail 'core/poller identity mismatch'; fi ;;
      TELEGRAM_ALLOWED_GROUP_IDS|HILBERT_GUEST_USER_IDS|TELEGRAM_BOT_USERNAME|ASSISTANT_TIMEZONE|ASSISTANT_BEARER) ;;
      GEMINI_API_KEY) [[ $kind == core ]] || fail 'unexpected poll.env assignment' ;;
      *) fail "forbidden $kind.env assignment" ;;
    esac
    seen[$key]=$value
    if [[ $kind == core ]]; then secret_args+=(--setenv "$key" "$value"); fi
  done < "$file"
  for key in TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET_TOKEN TELEGRAM_ALLOWED_USER_IDS OWNER_USER_ID; do
    [[ -v seen[$key] ]] || fail "missing $key in $kind.env"
  done
  [[ ${seen[OWNER_USER_ID]} =~ ^[1-9][0-9]*$ && ,${seen[TELEGRAM_ALLOWED_USER_IDS]}, == *",${seen[OWNER_USER_ID]},"* ]] || fail "invalid owner in $kind.env"
  if [[ $kind == core ]]; then [[ -v seen[GEMINI_API_KEY] && -v seen[ASSISTANT_BEARER] ]] || fail 'incomplete core.env'; fi
}

case ${1:-start} in
  --check-env) check_env core; check_env poll; exit 0 ;;
  --probe|start) ;;
  *) fail 'expected --probe or --check-env' ;;
esac
private "$relay/hq-relay-ro.token"
agy=$(realpath -e "$(command -v agy)")
[[ -f $agy && -x $agy ]] || fail 'host agy is not executable'
[[ -x $node24/bin/node && -s $runtime/.output/server/index.mjs ]] || fail 'missing Node 24 or runtime build'

mounts=(--clearenv --die-with-parent --new-session --unshare-pid --unshare-ipc
  --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs "$HOME"
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --ro-bind "$node24" "$node24" --ro-bind "$runtime" "$runtime"
  --ro-bind "$agy" /opt/hilbert-prod-bin/agy
  --tmpfs "$HOME/.config/hilbert-v4" --dir "$creds"
  --ro-bind "$relay/hq-relay-ro.token" "$creds/hq-relay-ro.token"
  --setenv HQ_RELAY_TOKEN_FILE "$creds/hq-relay-ro.token"
  --setenv PATH "$node24/bin:/usr/local/bin:/usr/bin:/bin" --setenv LANG C.UTF-8
  --setenv ANTIGRAVITY_COMMAND /opt/hilbert-prod-bin/agy
  --setenv HILBERT_ENABLED 1 --setenv HILBERT_ACP_BWRAP_SCOPE 1 --setenv HILBERT_SANDBOX_SCOPED_AUTH 0
  --chdir "$runtime")
for name in ssl ca-certificates hosts resolv.conf nsswitch.conf passwd group localtime; do
  mounts+=(--ro-bind-try "/etc/$name" "/etc/$name")
done

if [[ ${1:-} == --probe ]]; then
  exec bwrap "${mounts[@]}" -- "$node24/bin/node" --input-type=module -e '
    import fs from "node:fs";
    const file = process.env.HQ_RELAY_TOKEN_FILE;
    if (!fs.readFileSync(file).length || fs.readdirSync("/run/hilbert-prod-creds").join() !== "hq-relay-ro.token") process.exit(1);
    try { fs.openSync(file, "r+"); process.exit(1); } catch (e) { if (e.code !== "EROFS") throw e; }
    for (const name of ["hq-relay-rw.token", "hq-relay.token", "hq-relay-ro.token"]) {
      try { fs.lstatSync(`${process.argv[1]}/${name}`); process.exit(1); } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    console.log("Core namespace: RO readable, RW ENOENT");' "$relay"
fi

check_env core
private "$relay/sb-mcp.token"
private "$HOME/$oauth"
for dir in "$state" "$core" "$state/data" "$state/vault"; do
  [[ $(realpath -m "$dir") == "$dir" ]] || fail 'redirected production directory'
  install -d -m 0700 "$dir"
done
# Mount individual state directories, never their parent (snapshot and rollback evidence).
exec bwrap "${mounts[@]}" \
  --bind "$core" "$core" --ro-bind "$HOME/$oauth" "$core/$oauth" \
  --bind "$state/data" "$state/data" --bind "$state/vault" "$state/vault" \
  --setenv HOME "$core" --setenv TMPDIR /tmp --setenv IVA_ROOT "$runtime" \
  --setenv ASSISTANT_DATA_DIR "$state/data" --setenv ASSISTANT_VAULT_DIR "$state/vault" \
  --setenv HOST 127.0.0.1 --setenv PORT 8723 --setenv IVA_PORT 8723 --setenv ASSISTANT_HOST http://127.0.0.1:8723 \
  --setenv MODEL_PROVIDER antigravity --setenv ANTIGRAVITY_MODEL gemini-4-neon \
  --setenv ANTIGRAVITY_PERMISSIONS sandbox --setenv IVA_ACP_REQUIRE_BROKER_GRANT 1 \
  --setenv HQ_RELAY_URL http://127.0.0.1:18742 --setenv SECOND_BRAIN_MCP_URL http://127.0.0.1:18743/mcp \
  --setenv SEARCH_PROVIDER gemini --setenv LOCAL_ASR_URL http://127.0.0.1:44130 \
  --setenv LOCAL_ASR_MODEL gigaam --setenv LOCAL_ASR_LANGUAGE ru --setenv TRANSCRIBE_TIMEOUT_MS 180000 \
  --args 3 -- "$node24/bin/node" .output/server/index.mjs \
  3< <(printf '%s\0' "${secret_args[@]}" --setenv SECOND_BRAIN_MCP_TOKEN "$(<"$relay/sb-mcp.token")")
