#!/bin/sh
# Host check of the stop path's thread priorities in the sources (docs/priorities.md, "Every thread, and
# why"; fix round 1, M3 and I1). Run by `make HOST=1 test`:  sh tests/prio_source_check.sh <target dir>
#   - in station_rm, detector, replayer, asset_ctl and supervisor, every qs_link_start() and start_thread()
#     call passes the control priority (g_prio) or the process's helper priority (AUX_PRIO, LINK_PRIO,
#     QS_STATUS_PRIO), and each of those is defined as QS_PRIO_AUX_FOR(...): never a literal priority
#     or QS_TELEMETRY_PRIO (25, statusd's link), which a non-root load could starve
#   - no literal .sched_priority in those sources
#   - station_rm's resource-manager channel is its own _NTO_CHF_FIXED_PRIORITY channel
#     (dispatch_create_channel), never dispatch_create()'s inheriting one
T=${1:-.}
fail=0
say() { echo "$1"; }
for f in station_rm/station_rm.c detector/detector.c replayer/replayer.c asset/asset_ctl.c supervisor/supervisor.c; do
    p=$T/$f
    [ -r "$p" ] || { say "FAIL prio_source_check: $p missing"; fail=1; continue; }
    # the last argument but one of qs_link_start(name, prio, tmo); the last of start_thread(fn, arg, prio)
    # (each call on its own: a line may hold several)
    bad=$(grep -v 'static int start_thread' "$p" | grep -oE '(qs_link_start\([^,]*,|start_thread\([^,]*,[^,]*,)[[:space:]]*[A-Za-z0-9_]+' |
          sed 's/.*,[[:space:]]*//' |
          awk '$1 != "g_prio" && $1 != "AUX_PRIO" && $1 != "LINK_PRIO" && $1 != "QS_STATUS_PRIO" { printf " %s", $1 }')
    [ -n "$bad" ] && { say "FAIL prio_source_check: $f: a thread started at a priority that is not g_prio or a QS_PRIO_AUX_FOR helper:$bad"; fail=1; }
    for m in AUX_PRIO LINK_PRIO QS_STATUS_PRIO; do
        d=$(grep -E "^#define[[:space:]]+$m[[:space:]]" "$p")
        [ -z "$d" ] && continue
        echo "$d" | grep -q 'QS_PRIO_AUX_FOR(' || { say "FAIL prio_source_check: $f: $m is not QS_PRIO_AUX_FOR(...): $d"; fail=1; }
    done
    grep -nE 'sched_priority *= *[0-9]' "$p" >/dev/null && { say "FAIL prio_source_check: $f: a literal sched_priority"; fail=1; }
    grep -n 'QS_TELEMETRY_PRIO' "$p" | grep -v '^[0-9]*: *[/*]' >/dev/null && { say "FAIL prio_source_check: $f uses QS_TELEMETRY_PRIO"; fail=1; }
done
S=$T/station_rm/station_rm.c
grep -q 'ChannelCreate(_NTO_CHF_FIXED_PRIORITY' "$S" && grep -q 'dispatch_create_channel(' "$S" \
    && ! grep -qE '=[[:space:]]*dispatch_create\(\)' "$S" \
    || { say "FAIL prio_source_check: station_rm's resource-manager channel is not its own _NTO_CHF_FIXED_PRIORITY channel"; fail=1; }
[ $fail = 0 ] && say "ok   prio_source_check (stop-path thread priorities, station_rm fixed-priority channel)"
exit $fail
