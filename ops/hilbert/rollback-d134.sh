#!/bin/bash -p
# Also sourced by cutover-d134.sh: one implementation of the intake boundary.
set -euo pipefail
umask 077
export PATH="$HOME/.local/opt/node24/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin"
ops=$(realpath "$(dirname "${BASH_SOURCE[0]}")")
root=$(realpath "$ops/../..")
state="$HOME/.local/state/hilbert-prod"
data="$state/data"
hub_data=${D134_HUB_DATA_DIR:-/opt/hilbert-bot/data}
health_url=http://127.0.0.1:8723/eve/v1/health
ssh_args=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 cloud-hub)

lock_cutover() {
  [[ $hub_data =~ ^/(opt|var/lib)/[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$ && $hub_data == */data ]] || return 1
  [[ $(node -v) == v24.* ]] || { echo 'D-134 requires Node 24' >&2; return 1; }
  [[ $(realpath -m "$state") == "$state" && ! -L $data ]] || return 1
  install -d -m 0700 "$state"
  exec 9>"$state/.cutover.lock"
  flock -n 9 || { echo 'D-134 already in progress' >&2; return 1; }
}

# Only literal commands, validated paths and digests cross this boundary. No env files.
hub_run() { ssh "${ssh_args[@]}" 'sudo -n /bin/bash -seuo pipefail' <<< "$1"; }

# These functions run unchanged on both hosts. A corrupt record, unreadable
# directory, failed systemctl, or a non-200 JSON response is never an idle/OK proof.
wait_idle() {
  node - "$1" "$2" <<'NODE'
const fs = require('node:fs');
const [dir, seconds] = process.argv.slice(2);
const end = Date.now() + Number(seconds) * 1000;
function check() {
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw Error();
    const status = dir + '/run-status.d';
    if (!fs.readdirSync(dir).includes('run-status.d')) return;
    if (!fs.lstatSync(status).isDirectory()) throw Error();
    let busy = false;
    for (const name of fs.readdirSync(status).filter(n => n.endsWith('.json'))) {
      const path = status + '/' + name;
      if (!fs.lstatSync(path).isFile()) throw Error();
      const record = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (!['running', 'idle'].includes(record.status)) throw Error();
      if (record.status === 'running') busy = true;
    }
    if (!busy) return;
    if (Date.now() >= end) throw Error();
    setTimeout(check, 500);
  } catch { console.error('run-status.d: busy or unreadable'); process.exitCode = 1; }
}
check();
NODE
}

# Keep heredocs outside shell conditionals. Bash's declare -f would otherwise
# serialize the conditional body into the heredoc sent to the remote shell.
health_once() {
  node - "$1" <<'NODE'
const req = require('node:http').get(process.argv[2], res => {
  let body = '';
  res.on('data', c => { if (body.length < 65536) body += c; });
  res.on('end', () => {
    try { if (res.statusCode === 200 && JSON.parse(body).ok === true) process.exit(0); } catch {}
    process.exit(1);
  });
});
req.on('error', () => process.exit(1));
setTimeout(() => process.exit(1), 2000);
NODE
}

wait_health() {
  local until_at=$((SECONDS + 30))
  while :; do
    if health_once "$1"; then return 0; fi
    (( SECONDS < until_at )) || { echo 'Core /eve/v1/health timed out' >&2; return 1; }
    sleep 1
  done
}

# systemctl returns 3 for inactive. Do not equate any non-zero status with inactive.
inactive() {
  local result rc=0
  result=$(systemctl "$@" 2>/dev/null) || rc=$?
  [[ $result == inactive && ( $rc == 3 || $rc == 0 ) ]]
}

stop_worker() {
  systemctl --user stop hilbert-prod-poll || return 1
  inactive --user is-active hilbert-prod-poll || return 1
  wait_idle "$data" 30 || return 1
  systemctl --user stop hilbert-prod || return 1
  inactive --user is-active hilbert-prod || return 1
  inactive --user is-active hilbert-prod-poll || return 1
}

restore_hub() {
  hub_run "$(declare -f health_once wait_health)
systemctl start hilbert
wait_health '$health_url'
systemctl start hilbert-poll
systemctl is-active --quiet hilbert
systemctl is-active --quiet hilbert-poll"
}

# Linux renameat2(RENAME_EXCHANGE) keeps the old data under the staging name.
# Do not fall back to mv-away then mv-in (a crash would leave data missing).
swap_data() {
  python3 -I -S - "$1" "$2" <<'PY'
import ctypes, os, sys
stage, live = sys.argv[1:]
assert not os.path.islink(live) and os.path.isdir(stage) and not os.path.islink(stage)
if os.path.exists(live):
    assert os.path.isdir(live)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(stage), -100, os.fsencode(live), 2):
        raise OSError(ctypes.get_errno(), 'atomic data exchange failed')
else:
    os.rename(stage, live)
os.fsync(os.open(os.path.dirname(live), os.O_RDONLY | os.O_DIRECTORY))
PY
}

# Hash raw bytes (including offset formatting) and sorted relative paths. Missing
# is distinct from an empty file/dir. Reject links, special files and read errors.
intake_state() {
  node --input-type=module - "$root" "$state" "$@" <<'NODE'
import fs from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const [root, state, op, arg] = process.argv.slice(2);
const { parseOffsetFile } = await import(pathToFileURL(join(root,'scripts/lib/offset-store.ts')));
const { writeFileAtomicSync } = await import(pathToFileURL(join(root,'agent/lib/fs-atomic.ts')));
const data = op === 'validate' ? arg : join(state, 'data');
const path = join(state, 'cutover-state.json');
const exists = p => fs.lstatSync(p, {throwIfNoEntry:false}) !== undefined;
function file(p) {
  if (!fs.lstatSync(p).isFile()) throw Error();
  return fs.readFileSync(p);
}
function hash(name, dir = false) {
  const digest = createHash('sha256');
  const p = join(data, name);
  function visit(current, relative) {
    const st = fs.lstatSync(current);
    const kind = st.isDirectory() ? 'dir' : 'file';
    digest.update(JSON.stringify([relative, kind]));
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(current).sort()) visit(join(current, child), join(relative, child));
    } else digest.update(createHash('sha256').update(file(current)).digest());
  }
  if (!exists(p)) digest.update('missing');
  else {
    if (fs.lstatSync(p).isDirectory() !== dir) throw Error();
    visit(p, '');
  }
  return digest.digest('hex');
}
function save(s) { writeFileAtomicSync(path, JSON.stringify(s) + '\n', {mode:0o600}); }
function valid(s) {
  return ['starting_poller','active'].includes(s.status) &&
    typeof s.cutoverAt === 'string' && new Date(s.cutoverAt).toISOString() === s.cutoverAt &&
    typeof s.hubSnapshotPath === 'string' && /^\/var\/tmp\/hilbert-d134-[0-9TZ]+-[a-zA-Z0-9]+\/data\.tar$/.test(s.hubSnapshotPath) &&
    Number.isSafeInteger(s.preIntakeOffset) && s.preIntakeOffset >= 0 &&
    Object.keys(s.preIntakeHashes).length === 4 &&
    ['offset','queue','inbox','runStatusDir'].every(k => /^[a-f0-9]{64}$/.test(s.preIntakeHashes[k]));
}
try {
  if (op === 'active') {
    const s = JSON.parse(file(path));
    if (!valid(s) || s.status !== 'starting_poller') throw Error();
    save({...s, status:'active'});
  } else {
    if (fs.realpathSync(data) !== data) throw Error();
    const { offset } = parseOffsetFile(file(join(data,'telegram-offset.json')).toString('utf8'));
    if (op === 'validate') process.exit(0);
    if (exists(join(data, 'telegram-intake-seen.json'))) throw Error();
    const hashes = {offset:hash('telegram-offset.json'), queue:hash('telegram-queue.json'),
      inbox:hash('telegram-inbox.json'), runStatusDir:hash('run-status.d', true)};
    if (op === 'prepare') {
      const s = {preIntakeOffset:offset, preIntakeHashes:hashes, status:'starting_poller',
        cutoverAt:new Date().toISOString(), hubSnapshotPath:arg};
      if (!valid(s)) throw Error();
      save(s);
    } else if (op === 'verify') {
      const s = JSON.parse(file(path));
      if (!valid(s) || s.preIntakeOffset !== offset ||
          Object.keys(hashes).some(k => hashes[k] !== s.preIntakeHashes[k])) throw Error();
    } else throw Error();
  }
} catch { console.error(`D-134 ${op}: invalid or divergent intake state`); process.exitCode = 1; }
NODE
}

refuse_rewind() {
  echo 'Intake observed or uncertain. No hub restart. Reconcile with --sync-forward-state or explicitly authorize data loss with --force-stale-snapshot.' >&2
  return 1
}

# Explicit operator recovery: copy the stopped worker data, not a stale offset
# alone. Require a verified transfer and inactive hub before the atomic exchange.
sync_forward() {
  local archive digest remote
  intake_state validate "$data"
  archive=$(mktemp "$state/forward.XXXXXXXX.tar")
  tar -C "$data" -cf "$archive" .
  digest=$(sha256sum "$archive" | cut -d' ' -f1)
  remote=$(hub_run 'umask 077; mktemp /var/tmp/hilbert-forward.XXXXXXXX')
  [[ $remote =~ ^/var/tmp/hilbert-forward\.[A-Za-z0-9]+$ ]]
  ssh "${ssh_args[@]}" "sudo -n tee '$remote' >/dev/null" < "$archive"
  hub_run "$(declare -f inactive swap_data)
inactive is-active hilbert-poll
inactive is-active hilbert
echo '$digest  $remote' | sha256sum -c -
target='$hub_data'
[[ -d \$target && ! -L \$target ]]
tmp=\$(mktemp -d \"\${target}.forward.XXXXXXXX\")
tar --no-same-owner -xf '$remote' -C \"\$tmp\"
chown -R --reference=\"\$target\" \"\$tmp\"
swap_data \"\$tmp\" \"\$target\""
}

rollback_main() {
  [[ $# -ge 2 && $# -le 3 && $1 == --execute && $2 == --i-have-owner-approval ]] || { echo 'Requires --execute --i-have-owner-approval' >&2; return 2; }
  case ${3:-} in ''|--sync-forward-state|--force-stale-snapshot) ;; *) return 2 ;; esac
  lock_cutover
  stop_worker || { echo 'Worker stop/drain not confirmed. No hub restart.' >&2; return 1; }
  if ! intake_state verify; then
    case ${3:-} in
      --sync-forward-state) sync_forward ;;
      --force-stale-snapshot) echo 'WARNING: explicitly forcing stale hub state' >&2 ;;
      *) refuse_rewind; return 1 ;;
    esac
  fi
  restore_hub
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then rollback_main "$@"; fi
