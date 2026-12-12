#!/bin/bash -p
# Install from an already trusted release. Never source its env or run its programs.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin LC_ALL=C
umask 077
cd /
die() { printf 'hilbert: %s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 && $# == 0 ]] || die 'requires root, takes no arguments'
app=/opt/hilbert-bot
state=/var/lib/hilbert
bot=/etc/hilbert
proxy=/etc/hilbert-proxy
brain=/srv/hilbert-brain
unitdir=/etc/systemd/system
units=(hilbert.service hilbert-poll.service hilbert-second-brain-proxy.service)

absent() { [[ ! -e $1 && ! -L $1 ]]; }
trusted() {
  local mode
  [[ ! -L $1 && $(stat -c %u -- "$1") == 0 ]] || die "untrusted: $1"
  mode=$(stat -c %a -- "$1")
  (( (8#$mode & 0022) == 0 )) || die "writable by non-root: $1"
}
# Check every parent before inspecting or creating a child. Never repair ownership.
for dir in / /etc /etc/systemd "$unitdir" /run /var /var/lib /opt /srv /usr /usr/bin /usr/local /usr/local/bin "$app"; do
  [[ -d $dir ]] || die "not a directory: $dir"
  trusted "$dir"
done
exec 9</etc
flock -n 9 || die 'another provisioner is running'
absent /nonexistent || die '/nonexistent must not exist'
for exe in /usr/bin/node /usr/local/bin/agy /usr/local/bin/tg-vault; do
  trusted "$exe"
  [[ -f $exe && -x $exe && $(stat -c %h -- "$exe") == 1 ]] || die "missing or aliased executable: $exe"
done

# Do not traverse links or grant trust by recursively chowning a checkout.
# The lean runtime keeps its sessions under data. Code must be immutable.
audit_tree() {
  /usr/bin/python3 -ISB - "$1" "$app" <<'PY'
import os, stat, sys
from pathlib import Path
root, app = map(Path, sys.argv[1:])
def audit(directory):
    for p in directory.iterdir():
        s = p.lstat()
        if p.name in {'.env', '.ssh', '.git'} or (p.name.startswith('.env.') and p.name != '.env.example'):
            sys.exit(f'unexpected private/build input: {p}')
        if s.st_uid != 0:
            sys.exit(f'not owned by root: {p}')
        if stat.S_ISLNK(s.st_mode):
            target = os.readlink(p)
            if root != app or os.path.isabs(target) or os.path.normpath(target) != target:
                sys.exit(f'untrusted symlink: {p}')
            dest = Path(os.path.normpath(p.parent / target))
            if not dest.is_relative_to(app) or not dest.resolve(strict=True).is_relative_to(app):
                sys.exit(f'external symlink: {p}')
        elif stat.S_ISREG(s.st_mode) and s.st_nlink != 1:
            sys.exit(f'aliased file: {p}')
        elif s.st_mode & 0o6022 or not (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode)):
            sys.exit(f'unsafe type or mode: {p}')
        elif stat.S_ISDIR(s.st_mode):
            audit(p)
audit(root)
PY
}
audit_tree "$app"
for private in .env data vault scopes .eve/.workflow-data; do
  absent "$app/$private" || die "unexpected state in release: $private"
done
for entry in .output/server/index.mjs packages/iva-core/src/server.ts node_modules/eve/bin/eve.js prompts/hilbert-soul.md agent/lib/schedule-landlock.py scripts/{telegram-poll.mjs,second-brain-proxy.ts,landlock-exec.py,iva-broker-stdio.ts,deploy/preflight.py}; do
  [[ -f $app/$entry ]] || die "missing release input: $entry"
done
[[ -x $app/scripts/deploy/poll-bin/agy && ! -L $app/scripts/deploy/poll-bin/agy ]] || die 'missing executable poller wrapper'

# Only local, locked system accounts with a private, unshared primary group.
audit=$(mktemp /run/hilbert-audit.XXXXXXXX)
stage=
trap 'rm -f -- "$audit" ${stage:+"$stage"}' EXIT
for user in hilbert hilbert-proxy; do
  if ! getent passwd "$user" >/dev/null; then
    if getent group "$user" >/dev/null; then die "orphan group: $user"; fi
    case $user in
      hilbert)
        useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin hilbert
        ;;
      hilbert-proxy)
        useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin hilbert-proxy
        ;;
    esac
  fi
  record=$(getent -s files passwd "$user") || die "not a local account: $user"
  [[ $record == "$(getent passwd "$user")" ]] || die "NSS conflict: $user"
  IFS=: read -r name pass uid gid gecos home shell <<<"$record"
  [[ $name == "$user" && $pass == x && $home == /nonexistent && $shell == /usr/sbin/nologin ]] || die "unexpected account: $user"
  (( uid >= 100 && uid < 1000 && gid >= 100 && gid < 1000 )) || die "not a dedicated system ID: $user"
  [[ $(getent shadow "$user" | cut -d: -f2) == [\!\*]* ]] || die "unlocked account: $user"
  [[ $(getent group "$user") == "$user:x:$gid:" && $(getent -s files group "$user") == "$user:x:$gid:" ]] || die "not a private group: $user"
  [[ $(getent gshadow "$user") =~ ^$user:(!|\*)::$ ]] || die "unexpected group password/admin/members: $user"
  identities=$(getent passwd | awk -F: -v u="$uid" -v g="$gid" '$3==u || $4==g {print $1}')
  groups=$(getent group | awk -F: -v g="$gid" '$3==g {print $1}')
  [[ $identities == "$user" && $groups == "$user" ]] || die "shared UID or GID: $user"
  admins=$(awk -F: -v u="$user" 'index("," $3 ",", "," u ",") {print $1}' /etc/gshadow)
  [[ -z $admins ]] || die "group administrator: $user"
  [[ "$(id -nG "$user")" == "$user" ]] || die "extra group: $user"
  if LC_ALL=C sudo -n -l -U "$user" >"$audit" 2>&1; then
    sudo_status=0
  else
    sudo_status=$?
  fi
  denial="^User $user is not allowed to run sudo on [[:alnum:]_.-]+\.$"
  mapfile -t audit_lines <"$audit"
  (( sudo_status == 0 || sudo_status == 1 )) ||
    die "sudo grant or inconclusive audit: $user"
  (( ${#audit_lines[@]} == 1 )) && [[ ${audit_lines[0]} =~ $denial ]] ||
    die "sudo grant or inconclusive audit: $user"
done

# All calls have a non-writable root-owned parent. No mkdir -p, recursive
# chown, chmod of existing objects, or writes below a service-owned directory.
check_meta() {
  [[ ! -L $1 && $(stat -c '%U:%G:%a' -- "$1") == "$2:$3:$4" ]] || die "unexpected ownership/mode: $1"
}
ensure_dir() {
  if absent "$1"; then
    mkdir -m "$4" -- "$1"
    chown -- "$2:$3" "$1"
  fi
  [[ -d $1 ]] || die "not a directory: $1"
  check_meta "$@"
}
check_file() {
  [[ -f $1 && ! -L $1 && $(stat -c %h -- "$1") == 1 ]] || die "not a single regular file: $1"
  check_meta "$@"
}
ensure_dir "$state" root hilbert 750
for dir in data vault scopes home; do ensure_dir "$state/$dir" hilbert hilbert 700; done
ensure_dir "$bot" root root 700
ensure_dir "$proxy" root hilbert-proxy 750
ensure_dir "$brain" root hilbert-proxy 750
ensure_dir "$brain/pages" root hilbert-proxy 750
ensure_dir "$brain/public" root hilbert-proxy 750
audit_tree "$brain"
for page in NORTH_STAR.md radars/{vacancies-and-skills.md,morning-brief.json,action-proposals.json}; do
  absent "$brain/public/$page" || die "private page in public search corpus: $page"
done

# Publish complete files by same-directory rename. A crash may leave an unused
# temp file, never a partial bearer at the canonical or service-visible name.
if absent "$bot/public.token"; then
  absent "$proxy/public.token" || die 'missing canonical token; will not adopt proxy copy'
  absent "$bot/bot.env" && absent "$unitdir/hilbert.service" || die 'missing public token pair on existing install'
  stage=$(mktemp "$bot/.public.XXXXXXXX")
  openssl rand -hex 32 >"$stage"
  mv -T -- "$stage" "$bot/public.token"
  stage=
fi
read_token() {
  local text
  check_file "$1" "$2" "$2" 600
  IFS= read -r -n 65 text <"$1" && [[ $text =~ ^[0-9a-f]{64}$ ]] &&
    cmp -s -- "$1" <(printf '%s\n' "$text") || die "invalid bearer format: $1"
  printf %s "$text"
}
public=$(read_token "$bot/public.token" root)
if absent "$proxy/public.token"; then
  stage=$(mktemp "$proxy/.public.XXXXXXXX")
  printf '%s\n' "$public" >"$stage"
  chown hilbert-proxy:hilbert-proxy "$stage"
  mv -T -- "$stage" "$proxy/public.token"
  stage=
fi
copy=$(read_token "$proxy/public.token" hilbert-proxy)
[[ $copy == "$public" ]] || die 'public token rotation incomplete'
if ! absent "$proxy/owner.token"; then
  owner=$(read_token "$proxy/owner.token" hilbert-proxy)
  [[ $owner != "$public" ]] || die 'owner and public bearers must differ'
fi
# Only the two trusted parents use the private radar and digest.
for unit in hilbert.service hilbert-poll.service; do
  dropin_dir=$unitdir/$unit.d
  if ! absent "$dropin_dir"; then check_meta "$dropin_dir" root root 755; fi
  dropin=$dropin_dir/owner-radar.conf
  if ! absent "$bot/owner.token"; then
    ! absent "$proxy/owner.token" || die 'bot owner.token requires matching proxy owner.token'
    bot_owner=$(read_token "$bot/owner.token" root)
    [[ $bot_owner != "$public" ]] || die 'owner and public bearers must differ'
    [[ $bot_owner == "$owner" ]] || die 'owner token rotation incomplete'
    ensure_dir "$dropin_dir" root root 755
    dropin_body=$'[Service]\nLoadCredential=owner.token:/etc/hilbert/owner.token\n'
    if absent "$dropin"; then
      stage=$(mktemp "$dropin_dir/.owner-radar.XXXXXXXX")
      printf '%s' "$dropin_body" >"$stage"
      chmod 0644 -- "$stage"
      mv -T -- "$stage" "$dropin"
      stage=
    fi
    check_file "$dropin" root root 644
    cmp -s -- "$dropin" <(printf '%s' "$dropin_body") || die "drop-in differs; review before replacing $dropin"
  elif ! absent "$dropin"; then
    die 'owner-radar drop-in selects missing owner.token'
  fi
done

for file in "$bot/bot.env" "$bot/poll.env" "$proxy/proxy.env"; do
  if absent "$file"; then install -m 0600 -T /dev/null "$file"; fi
  check_file "$file" root root 600
done
# Only the audited optional owner bearer may be selected. The fixed search
# binary, corpus, and optional North Star location come from the literal unit.
while IFS= read -r line || [[ -n $line ]]; do
  case $line in
    ''|'#'*) ;;
    "SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE=$proxy/owner.token")
      [[ -f $proxy/owner.token ]] || die 'proxy.env selects missing owner.token'
      ;;
    *) die 'unexpected setting in proxy.env' ;;
  esac
done <"$proxy/proxy.env"
for unit in "${units[@]}"; do
  src=$app/scripts/deploy/$unit
  dst=$unitdir/$unit
  [[ -f $src && ! -L $src ]] || die "missing literal unit: $src"
  if absent "$dst"; then install -m 0644 -T "$src" "$dst"; fi
  check_file "$dst" root root 644
  cmp -s -- "$src" "$dst" || die "unit differs; review before replacing $dst"
done
printf 'Units installed, not reloaded, enabled or started. Complete the verification in docs/HILBERT_V3_CUTOVER.md.\n'
