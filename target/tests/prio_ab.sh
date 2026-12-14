#!/bin/sh
# prio_ab.sh <label> <detector prio> <spin seconds, 0 = none> [outdir]
# One run of the detector-priority A/B (mock judging round 3, fix 1). Runs ON the target as root, with
# QuakeStop stopped (it attaches qs/statusd, qs/forecaster and qs/asset/probe itself, as smoke section 2).
# The same set-up as target_smoke.sh section 2 (det_case + hook_H), with the detector's priority the only
# variable:
#   - station_rm for the stations of hero-ridgecrest-38457511 (writer uid 1001)
#   - root listeners standing in for qs/statusd, qs/forecaster and one asset (qs/asset/probe)
#   - the detector with smoke section 2's settings (dense, k=2, mmi_stop=4.0) and -p <prio>, the flag
#     procs.conf passes (70 in procs.conf; 60 was the first layout's, below the non-root ceiling 63)
#   - a true-timing 60 s replay (replayer, FIFO 67) as the writer uid
#   - if <spin seconds> > 0: qs_hog -t 4 -p 63 -U 4242 (four non-root FIFO 63 spinners, case H's load) started
#     with the replay from a shell at FIFO 64, for <spin seconds> (qs_hog ends itself at its deadline)
#   - a pidin listing 20 s into the replay, from that FIFO 64 shell (the detector's thread priorities)
#   - a watchdog at FIFO 64 that SIGKILLs the detector, station_rm and qs_hog at 60 + spin + 40 s, so no
#     run can outlive its bound
# The detector is stopped (SIGTERM) 5 s after the replay and the spinners have both ended. The asset listener's
# hb_max_gap_ms is the longest time the asset went without a detector heartbeat (its watchdog trips at 200 ms);
# the detector's own hb_late counts late timer wake-ups, so one long starvation counts once.
# Prints the detector's start / decision / exit lines, the statusd listener's summary and the asset
# listener's heartbeat summary; files in <outdir> (default /tmp/qs_prio_ab).
exec </dev/null
L=$1; P=$2; SPIN=$3; O=${4:-/tmp/qs_prio_ab}
case "$L:$P:$SPIN" in *::*|:*) echo "usage: prio_ab.sh <label> <detector prio> <spin seconds> [outdir]"; exit 2 ;; esac
QS=${QS:-/data/quakestop}; BIN=$QS/bin; CORPUS=$QS/corpus; EV=hero-ridgecrest-38457511; WUID=1001; DUR=60
mkdir -p "$O"; rm -f "$O/$L".*
field() { sed -n "s/.*[ ]$1=\([^ ]*\).*/\1/p; s/^$1=\([^ ]*\).*/\1/p" "$2" | head -1; }

CONF=$O/$L.conf
{ echo "# QuakeStop detector settings (prio_ab: smoke section 2's defaults)"
  echo "sta_s=0.2"; echo "lta_s=10"; echo "trig_ratio=5.0"; echo "detrig_ratio=2.0"
  echo "vote_k=2"; echo "vote_window_s=3.0"; echo "mmi_stop=4.0"; echo "mmi_slow=3.0"
  echo "mode=dense"; echo "event_close_s=20"; } >"$CONF"
chmod 644 "$CONF"

STS=""
for f in "$CORPUS/$EV"/*.qsr; do "$BIN/qs_probe" qsr "$f" >"$O/$L.hdr" 2>&1 || exit 1; STS="$STS $(field id "$O/$L.hdr")"; done

"$BIN/station_rm" -u "$WUID" $STS >"$O/$L.rm" 2>&1 & rm=$!
for id in $STS; do n=0; while [ ! -e "/dev/qs/station/$id" ] && [ $n -lt 30 ]; do sleep 1; n=$((n + 10)); done; done
# the listeners print their summary when their time is up (a SIGTERM would lose it): the asset listener covers
# the replay and the spinners (it ends ~3 s after both), the statusd and forecaster listeners outlive the detector
END=$DUR; [ "$SPIN" -gt "$END" ] && END=$SPIN
"$BIN/qs_probe" listen qs/statusd $((END + 9)) >"$O/$L.stat" 2>&1 & st=$!
"$BIN/qs_probe" listen qs/forecaster $((END + 9)) >"$O/$L.fcst" 2>&1 & fc=$!
"$BIN/qs_probe" listen qs/asset/probe $((END + 4)) >"$O/$L.asset" 2>&1 & as=$!
"$BIN/detector" -c "$CONF" -w "$WUID" -G 1002 -a probe -p "$P" $STS >"$O/$L.det" 2>&1 & det=$!
sleep 1
kill -0 $det 2>/dev/null || { echo "$L: detector died at start"; cat "$O/$L.det"; kill $rm $st $fc $as 2>/dev/null; exit 1; }
LIMIT=$((DUR + SPIN + 40))
on -p 64 sh -c 'sleep "$1"; echo "watchdog: fired at $1 s" >"$2"; kill -KILL "$3" "$4" 2>/dev/null; slay -f -s KILL qs_hog 2>/dev/null' \
    sh $LIMIT "$O/$L.wd" $det $rm & wd=$!
T0=$(date +%s)
"$BIN/replayer" -e "$EV" -c "$CORPUS" --duration "$DUR" --uid "$WUID" >"$O/$L.replay" 2>&1 & rp=$!
if [ "$SPIN" -gt 0 ]; then
    on -p 64 sh -c '"$1" -t 4 -p 63 -s "$2" -U 4242 >"$3" 2>&1 & h=$!; sleep 20; pidin >"$4" 2>&1; wait $h' \
        sh "$BIN/qs_hog" "$SPIN" "$O/$L.hog" "$O/$L.pidin" & hk=$!
else
    on -p 64 sh -c 'sleep 20; pidin >"$1" 2>&1' sh "$O/$L.pidin" & hk=$!
fi
wait $rp; rrc=$?
wait $hk
T1=$(date +%s)
sleep 5
kill -TERM $det 2>/dev/null; wait $det
wait $as; wait $st; wait $fc
kill $rm 2>/dev/null; wait $rm 2>/dev/null
kill $wd 2>/dev/null; true

echo "== $L: detector -p $P, spinners ${SPIN} s (replay $DUR s, rc $rrc; replay + spinners ended $((T1 - T0)) s after the replay started)"
[ -s "$O/$L.hog" ] && grep -h 'qs_hog' "$O/$L.hog"
[ -s "$O/$L.wd" ] && cat "$O/$L.wd"
grep -E 'detector: (start|decision|exit)' "$O/$L.det"
grep -E 'detector: note kind=(fallback|event_end|station)' "$O/$L.det" | grep -v 'opened"' | head -8
echo "detector threads 20 s in (pid tid name prio state):"
awk -v d=$det '$1 == d' "$O/$L.pidin" | head -12
echo "statusd listener: $(grep -o 'st_dec=[^ ]* st_max_level=[^ ]* st_lat_ms=[^ ]* st_mode=[^ ]* st_fallback=[^ ]*' "$O/$L.stat")"
echo "asset listener:   $(grep -o 'hb=[^ ]* hb_max_gap_ms=[^ ]* dec_pulses=[^ ]* dec_max=[^ ]*' "$O/$L.asset")"
