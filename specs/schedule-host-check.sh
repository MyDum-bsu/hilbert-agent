#!/bin/sh
# The current and Eve hosts must satisfy both lanes. The prior concurrent
# host and each mutant must reproduce exactly the named counterexample.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "schedule-host-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
# Keep the covered code list aligned with the transition model.
SYNC=027e605a
COVERED="packages/iva-core/src/server.ts packages/iva-core/src/schedules.ts packages/iva-core/src/definitions.ts
agent/schedules/proactive.ts agent/schedules/reminders.ts agent/schedules/jobs-watchdog.ts agent/schedules/memory-night.ts
agent/lib/schedule-runner.ts agent/lib/job-state.ts agent/lib/job-facts.ts agent/lib/schedule-table.ts agent/lib/fs-atomic.ts
agent/lib/reminder-tick.ts agent/lib/reminder-store.ts agent/lib/run-status.ts
scripts/proactive/tick.ts scripts/reminders/fire.ts"
if git -C .. rev-parse -q --verify "$SYNC^{commit}" >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  drift=$(git -C .. diff --name-only "$SYNC" -- $COVERED)
  if [ -n "$drift" ]; then
    echo "DRIFT since $SYNC — covered code changed, re-read the model against it:"
    printf '%s\n' "$drift" | sed 's/^/  /'
  fi
fi
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
ok=0; failed=0
check() { # config expected kind: green | prior | broken
  cfg=$1; expect=$2; kind=$3; log="$META/$cfg.log"
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg" -config "$cfg.cfg" ScheduleHost.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    ok=$((ok+1))
    case "$kind" in
      green)   dist=$(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1)
               echo "OK $cfg: no error (${dist:-?} distinct states)";;
      prior) echo "OK $cfg: $got violated on the prior host (expected)";;
      broken)  echo "OK $cfg: $got violated on the broken variant (expected)";;
    esac
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=$((failed+1))
  fi
}
check ScheduleHost none green
check ScheduleHost-tick none green
check ScheduleHost-eve none green
check ScheduleHost-eve-tick none green
check ScheduleHost-core-inflight OneRunInFlight prior
check ScheduleHost-core-tick-inflight OneTickInFlight prior
check ScheduleHost-core-falseclose FailureClosedByWork prior
check ScheduleHost-core-twochildren OneChildPerFiring prior
check ScheduleHost-core-twotexts OneTextPerFiring prior
check ScheduleHost-nolock OneWorker broken
check ScheduleHost-splitclaim ClaimOnce broken
check ScheduleHost-eve-nocoalesce OneRunInFlight broken
check ScheduleHost-eve-nowait FailureClosedByWork broken
check ScheduleHost-eve-tick-nowait OneTickInFlight broken
check ScheduleHost-eve-tick-nocoalesce OneChildPerFiring broken
check ScheduleHost-eve-tick-nowait-text OneTextPerFiring broken
echo "schedule-host-check: $ok ok, $failed failed"
[ "$failed" -eq 0 ]
