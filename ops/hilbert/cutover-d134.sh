#!/bin/bash -p
set -euo pipefail
# shellcheck source=rollback-d134.sh
source "$(dirname "${BASH_SOURCE[0]}")/rollback-d134.sh"
runtime="$HOME/projects/hilbert-runtime"
units="$HOME/.config/systemd/user"
export PATH="$HOME/.local/opt/node24/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

verify_templates() (
  local dir name
  dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$dir"' EXIT
  for name in hilbert-prod hilbert-prod-poll; do
    install -m 0600 "$ops/$name.service.in" "$dir/$name.service" || exit 1
    local file="$dir/$name.service"
    grep -Fxq 'Type=exec' "$file" &&
      grep -Fxq 'EnvironmentFile=%h/.config/hilbert-prod/hilbert.env' "$file" &&
      grep -Fq 'IVA_ENV_FILE=%h/.config/hilbert-prod/hilbert.env' "$file" &&
      grep -Fq 'ASSISTANT_DATA_DIR=%h/.local/state/hilbert-prod/data' "$file" &&
      grep -Fxq 'ExecStartPre=%h/projects/hilbert-runtime/ops/hilbert/check-prod-env.sh' "$file" &&
      grep -Fxq 'UnsetEnvironment=HQ_RELAY_TOKEN SECOND_BRAIN_MCP_TOKEN HILBERT_ALLOW_UNCONFINED_TEST' "$file" || exit 1
  done
  local core="$dir/hilbert-prod.service" poll="$dir/hilbert-prod-poll.service"
  grep -Fxq 'ExecStart=%h/.local/opt/node24/bin/node %h/projects/hilbert-runtime/packages/iva-core/bin/eve.js start --host 127.0.0.1' "$core" &&
    grep -Fq 'WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS=3600000' "$core" &&
    grep -Fxq 'Environment=HQ_RELAY_TOKEN_FILE=%h/.config/hilbert-v4/hq-relay-ro.token' "$core" &&
    grep -Fq 'HQ_RELAY_TOKEN_FILE=%h/.config/hilbert-v4/hq-relay.token' "$poll" &&
    grep -Fxq 'Environment=TELEGRAM_MIGRATION_NO_DROP=1' "$poll" || exit 1
  mkdir -m 0700 "$dir/run" || exit 1
  XDG_RUNTIME_DIR="$dir/run" systemd-analyze --user verify --generators=no --man=no "$dir"/*.service
)

verify_sandbox_mount() {
  local file="$ops/launch-sandbox-core.sh"
  grep -Fq -- '--ro-bind "$(dirname "$AGY_HOST_BIN")" /opt/hilbert-sandbox-bin ' "$file" &&
    ! grep -Eq -- '--(ro-)?bind(-try)?[[:space:]]+("\$AGY_HOST_BIN"|[^[:space:]]*/agy"?[[:space:]]|.*antigravity-oauth-token|.* /opt/hilbert-sandbox-bin/agy)' "$file"
}

verify_credentials() {
  local creds="$HOME/.config/hilbert-v4" file ro rw
  for file in "$creds/"{hq-relay-ro,hq-relay,sb-mcp}.token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; do
    [[ -O $file && -f $file && ! -L $file && -r $file && -s $file && $(stat -c %a "$file") == 600 ]] &&
      grep -q '[^[:space:]]' "$file" || { echo "Missing/unsafe private file: ${file##*/}" >&2; return 1; }
  done
  ro=$(tr -d '[:space:]' < "$creds/hq-relay-ro.token") || return 1
  rw=$(tr -d '[:space:]' < "$creds/hq-relay.token") || return 1
  [[ $ro != "$rw" ]] || { echo 'RO and RW credentials must differ' >&2; return 1; }
}

check_local() {
  local errors=0 name file agy
  "$ops/check-prod-env.sh" || return 1
  [[ $(node -v) == v24.* && -x $HOME/.local/opt/node24/bin/node && -s $runtime/.output/server/index.mjs && -s $runtime/scripts/telegram-poll.mjs && ! -e $runtime/.env && ! -L $runtime/.env ]] || { echo 'Missing/unsafe hilbert-runtime build or Node 24' >&2; errors=1; }
  for file in scripts/poller/{startup-state,main,config,wizards,control}.ts packages/iva-core/bin/eve.js scripts/recover-interrupted-turns.ts ops/hilbert/{check-prod-env.sh,launch-sandbox-core.sh,hilbert-prod.service.in,hilbert-prod-poll.service.in}; do
    cmp -s "$root/$file" "$runtime/$file" || { echo "Runtime not provisioned for $file" >&2; errors=1; }
  done
  agy=$(realpath -e "$(command -v agy)") || errors=1
  [[ -x $agy && -f $agy ]] &&
    timeout 15 "$agy" acp --include-default-customizations=false --help 2>&1 | grep -F -- '--include-default-customizations' >/dev/null ||
    { echo 'Missing host agy or unsupported default customizations flag' >&2; errors=1; }
  verify_sandbox_mount || { echo 'Unsafe Sandbox agy or OAuth mount' >&2; errors=1; }
  node --input-type=module - <<'NODE' || errors=1
import net from 'node:net';
import { once } from 'node:events';
try {
  const server = net.createServer().listen(8723,'127.0.0.1');
  await once(server,'listening');
  server.close();
} catch { console.error('Port 8723 is not free'); process.exitCode = 1; }
for (const [port, path, status] of [[18741,'/health',401],[18742,'/health',200],[18743,'/mcp',401],[44130,'/healthz',200]]) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {redirect:'error', signal:AbortSignal.timeout(3000)});
    if (res.status !== status || (port === 44130 && (await res.json()).ok !== true)) throw Error();
    await res.body?.cancel().catch(()=>{});
  } catch { console.error(`Local service probe failed: ${port}`); process.exitCode = 1; }
}
NODE
  for name in hilbert-hq-relay hilbert-sb-mcp df3-hilbert-bridge df-voice-asr; do
    systemctl --user is-active --quiet "$name" || { echo "Inactive service: $name" >&2; errors=1; }
  done
  verify_templates || { echo 'Production units failed verification' >&2; errors=1; }
  verify_credentials || errors=1
  (( errors == 0 )) || return 1
  echo 'D-134 local checks passed (no hub access)'
}

prepare_units() {
  local name fragment overrides
  mkdir -p "$units"
  for name in hilbert-prod hilbert-prod-poll; do
    [[ ! -L $units/$name.service ]]
    install -m 0600 "$ops/$name.service.in" "$units/$name.service"
  done
  systemctl --user daemon-reload
  inactive --user is-active hilbert-prod-poll
  inactive --user is-active hilbert-prod
  for name in hilbert-prod hilbert-prod-poll; do
    fragment=$(systemctl --user show -p FragmentPath --value "$name")
    overrides=$(systemctl --user show -p DropInPaths --value "$name")
    [[ $fragment == "$units/$name.service" && -z $overrides ]]
  done
}

migrate_snapshot() {
  local info digest actual archive stage
  info=$(hub_run "umask 077
$(declare -f inactive)
inactive is-active hilbert-poll
inactive is-active hilbert
snapshot=\$(mktemp -d /var/tmp/hilbert-d134-\$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX)/data.tar
tar -C '$hub_data' -cf \"\$snapshot\" .
sha256sum \"\$snapshot\" | tee \"\$snapshot.sha256\"")
  [[ $info =~ ^([0-9a-f]{64})[[:space:]]+(/var/tmp/hilbert-d134-[0-9TZ]+-[a-zA-Z0-9]+/data\.tar)$ ]] || return 1
  digest=${BASH_REMATCH[1]} snapshot=${BASH_REMATCH[2]}
  archive=$(mktemp "$state/hub-snapshot.XXXXXXXX.tar")
  ssh "${ssh_args[@]}" "sudo -n cat -- '$snapshot'" > "$archive"
  actual=$(sha256sum "$archive" | cut -d' ' -f1)
  [[ $actual == "$digest" ]] || { echo 'Snapshot SHA-256 mismatch' >&2; return 1; }
  stage=$(mktemp -d "$state/data.stage.XXXXXXXX")
  tar --no-same-owner --no-same-permissions -xf "$archive" -C "$stage"
  intake_state validate "$stage"
  rm -f -- "$stage/telegram-intake-seen.json"
  swap_data "$stage" "$data"
}

# EXIT, rather than ERR, also covers explicit exits, errexit in functions and
# trapped termination. Recovery must never re-enter itself or mask the failure.
recover_cutover() {
  local rc=$?
  trap - EXIT HUP INT TERM
  set +e
  case $phase in
    A)
      if [[ $core_attempted == yes ]]; then systemctl --user stop hilbert-prod; fi
      restore_hub || echo 'CRITICAL: Phase A hub restore failed; operator required' >&2 ;;
    B)
      if stop_worker && intake_state verify; then
        restore_hub || echo 'CRITICAL: zero-intake hub restore failed; operator required' >&2
      else
        refuse_rewind
      fi ;;
  esac
  (( rc != 0 )) || rc=1
  exit "$rc"
}

perform_cutover() {
  local poller_state
  lock_cutover
  prepare_units
  # Step 1: if still busy, neither host has been stopped. Verify the live poller
  # before any change: a second attempt cannot rewind a failed Phase B.
  hub_run "$(declare -f wait_idle)
systemctl is-active --quiet hilbert
systemctl is-active --quiet hilbert-poll
test -f '$hub_data/telegram-offset.json'
wait_idle '$hub_data' 60"
  phase=A core_attempted=no
  trap recover_cutover EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  # Steps 2-5: no worker poller can have received an update.
  hub_run "$(declare -f wait_idle inactive)
systemctl stop hilbert-poll
inactive is-active hilbert-poll
wait_idle '$hub_data' 30
systemctl stop hilbert
inactive is-active hilbert
inactive is-active hilbert-poll"
  migrate_snapshot
  core_attempted=yes
  systemctl --user start hilbert-prod
  wait_health "$health_url"
  intake_state prepare "$snapshot"
  # Even a failing start command may already have dispatched a control update.
  phase=B
  systemctl --user start hilbert-prod-poll
  sleep 3
  systemctl --user is-active --quiet hilbert-prod
  poller_state=$(systemctl --user is-active hilbert-prod-poll)
  [[ $poller_state == active ]]
  intake_state active
  trap - EXIT HUP INT TERM
  echo 'D-134 active'
}

cutover_main() {
  case "$*" in
    --check|--dry-run) [[ $# == 1 ]] || return 2; check_local ;;
    '--execute --i-have-owner-approval') [[ $# == 2 && $1 == --execute && $2 == --i-have-owner-approval ]] || return 2
      check_local
      perform_cutover ;;
    *) echo 'Use --check, --dry-run, or --execute --i-have-owner-approval' >&2; return 2 ;;
  esac
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then cutover_main "$@"; fi
