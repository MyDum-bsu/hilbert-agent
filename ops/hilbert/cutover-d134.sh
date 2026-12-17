#!/bin/bash -p
set -euo pipefail
# shellcheck source=rollback-d134.sh
source "$(dirname "${BASH_SOURCE[0]}")/rollback-d134.sh"
runtime="$HOME/projects/hilbert-runtime"
units="$HOME/.config/systemd/user"
launcher="$ops/launch-prod-core.sh"

verify_templates() (
  local dir name
  dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$dir"' EXIT
  for name in hilbert-prod hilbert-prod-poll; do
    install -m 0600 "$ops/$name.service.in" "$dir/$name.service" || exit 1
  done
  systemd-analyze --user verify --generators=no --man=no "$dir"/*.service
)

check_local() {
  local errors=0 name file agy
  local creds="$HOME/.config/hilbert-v4"
  [[ $(node -v) == v24.* && -x $HOME/.local/opt/node24/bin/node && -s $runtime/.output/server/index.mjs && -s $runtime/scripts/telegram-poll.mjs && ! -e $runtime/.env && ! -L $runtime/.env ]] || { echo 'Missing/unsafe hilbert-runtime build or Node 24' >&2; errors=1; }
  for file in scripts/poller/{startup-state,main}.ts ops/hilbert/{launch-prod-core.sh,hilbert-prod.service.in,hilbert-prod-poll.service.in}; do
    cmp -s "$root/$file" "$runtime/$file" || { echo "Runtime not provisioned for $file" >&2; errors=1; }
  done
  agy=$(realpath -e "$(command -v agy)") || errors=1
  [[ -x $agy && -f $agy ]] || { echo 'Missing host agy' >&2; errors=1; }
  bwrap --unshare-net --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 -- /usr/bin/true || errors=1
  python3 -I -S -c 'import ctypes,sys; sys.exit(0 if ctypes.CDLL(None).syscall(444,0,0,1)>=4 else 1)' || { echo 'Landlock ABI >=4 is required' >&2; errors=1; }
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
  for name in hilbert-prod hilbert-prod-poll; do
    file="$ops/$name.service.in"
    grep -q '^ExecStart=%h/' "$file" && grep -q '^Type=exec$' "$file" &&
      grep -q 'ASSISTANT_DATA_DIR=%h/.local/state/hilbert-prod/data' "$file" || errors=1
  done
  grep -q 'HQ_RELAY_TOKEN_FILE=/run/hilbert-prod-creds/hq-relay-ro.token' "$ops/hilbert-prod.service.in" &&
    grep -q 'HQ_RELAY_TOKEN_FILE=%h/.config/hilbert-v4/hq-relay-rw.token' "$ops/hilbert-prod-poll.service.in" &&
    grep -q '^Environment=TELEGRAM_MIGRATION_NO_DROP=1$' "$ops/hilbert-prod-poll.service.in" || errors=1
  verify_templates || { echo 'Production units failed verification' >&2; errors=1; }
  "$launcher" --probe || errors=1
  "$launcher" --check-env || errors=1
  for file in "$HOME/.config/hilbert-prod/"{core,poll}.env; do
    [[ -s $file ]] || { echo "Production environment not provisioned: ${file##*/}" >&2; errors=1; }
  done
  for file in "$creds/"{hq-relay-ro,hq-relay-rw,sb-mcp}.token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; do
    [[ -O $file && -f $file && ! -L $file && -r $file && -s $file && $(stat -c %a "$file") == 600 ]] &&
      grep -q '[^[:space:]]' "$file" || { echo "Missing/unsafe private file: ${file##*/}" >&2; errors=1; }
  done
  if [[ -r $creds/hq-relay-ro.token && -r $creds/hq-relay-rw.token && $(<"$creds/hq-relay-ro.token") == "$(<"$creds/hq-relay-rw.token")" ]]; then echo 'RO and RW credentials must differ' >&2; errors=1; fi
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
