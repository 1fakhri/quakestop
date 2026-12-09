#!/bin/sh
# QuakeStop on-target integration smoke test. Runs ON the QNX 8.0 target as root, after
# scripts/deploy-target.sh has copied the binaries to $QS/bin and the corpus to $QS/corpus.
#   sh /data/quakestop/tests/target_smoke.sh [section ...]     (default: every section)
# Environment:
#   QS               install root                  (default /data/quakestop)
#   QS_SMOKE_EVENT   corpus event for section 1    (default hero-cianjur-20221121: 3 stations, 40 ms link delay)
#   QS_WRITER_UID    uid the replayer writes as    (default 1001; must not be 0)
# Section 1 attaches qs/detector and qs/statusd itself (as listeners), so run it with the
# QuakeStop processes stopped.
# Exit status: number of failed checks (0 = all passed). Background processes are killed on
# every exit path (trap).

QS=${QS:-/data/quakestop}
BIN=${BIN:-$QS/bin}
CORPUS=${CORPUS:-$QS/corpus}
TMP=${TMPDIR:-/tmp}/qs_smoke.$$
PASS=0
FAIL=0
PIDS=""
mkdir -p "$TMP"

cleanup() {
    for p in $PIDS; do kill "$p" 2>/dev/null; done
    rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

bg() { PIDS="$PIDS $1"; }   # remember a background pid for cleanup

ok()   { PASS=$((PASS + 1)); echo "  ok   $*"; }
bad()  { FAIL=$((FAIL + 1)); echo "  FAIL $*"; }
check() { # check <description> <command...>: pass when the command exits 0
    d=$1; shift
    if "$@" >"$TMP/out" 2>&1; then ok "$d"; sed 's/^/       /' "$TMP/out"
    else bad "$d"; sed 's/^/       /' "$TMP/out"; fi
}
field() { # field <name> <file>: value of name=value from the first line that has it
    sed -n "s/.*[ ]$1=\([^ ]*\).*/\1/p; s/^$1=\([^ ]*\).*/\1/p" "$2" | head -1
}

var_of() { echo "$1" | sed 's/\./_/g'; }   # NET.STA -> NET_STA (shell variable suffix)

wait_dev() { # wait_dev <path>: up to 3 s for a resource-manager path to appear
    n=0
    while [ ! -e "$1" ] && [ $n -lt 30 ]; do sleep 1; n=$((n + 10)); done
    [ -e "$1" ]
}

# --------------------------------------------------------------------------------------------
# Section 1: station_rm + replayer
#   - station_rm for the event's stations; per station a select() reader, plus a second
#     (--blocking, parked read()) reader on the first station, during a 30 s replay run as a
#     non-root uid: every reader gets exactly the replayer's sent= count (300 +/- 1), no seq gaps,
#     p99 |t_arrival - t_origin - link_delay_ms| <= 5 ms
#   - QS_PC_TICK pulses reach a root-owned qs/detector and START/END reach qs/statusd from the
#     non-root replayer (PROCMGR_AID_CONNECTION kept); station_rm reports health changes
#   - write authorisation: root (not the writer uid) is refused
#   - parked read(): SIGALRM -> EINTR; close (and close of a dup) -> EBADF
#   - Review Focus 1: out-of-order, duplicate, late and skewed packets set GAP/STALE/SKEW
#   - with a HUNG statusd: the replay still completes and DCMD_QS_INJECT flatline sets
#     QS_H_FLAT within 1.1 s (status traffic never blocks the decision path)
# --------------------------------------------------------------------------------------------
section1() {
    EV=${QS_SMOKE_EVENT:-hero-cianjur-20221121}
    WUID=${QS_WRITER_UID:-1001}
    echo "== section 1: station_rm + replayer (event $EV, writer uid $WUID) =="
    EVDIR=$CORPUS/$EV
    if [ ! -d "$EVDIR" ]; then bad "corpus event $EVDIR missing (run deploy-target.sh)"; return; fi

    STATIONS=""
    for f in "$EVDIR"/*.qsr; do
        "$BIN/qs_probe" qsr "$f" >"$TMP/hdr" 2>&1
        id=$(field id "$TMP/hdr")
        delay=$(field link_delay_ms "$TMP/hdr")
        [ -n "$id" ] || { bad "cannot read header of $f"; return; }
        STATIONS="$STATIONS $id"
        eval "DELAY_$(var_of "$id")=$delay"
    done
    set -- $STATIONS
    FIRST=$1
    DEV1=/dev/qs/station/$FIRST
    echo "  stations:$STATIONS"

    "$BIN/station_rm" -u "$WUID" $STATIONS >"$TMP/station_rm.log" 2>&1 &
    RM_PID=$!; bg $RM_PID
    if wait_dev "$DEV1"; then ok "station_rm serves $DEV1"; else bad "station_rm did not attach"; cat "$TMP/station_rm.log"; return; fi

    # Write authorisation: root is not the configured writer uid.
    "$BIN/qs_probe" write "$DEV1" 1 >"$TMP/out" 2>&1
    if [ $? -eq 4 ] && grep -q "errno 13" "$TMP/out"; then ok "write open refused for a non-writer uid (EACCES)"
    else bad "write open by root was not refused"; sed 's/^/       /' "$TMP/out"; fi

    # Parked-reader paths on the idle device.
    check "parked read() + SIGALRM returns EINTR (unblock path)" "$BIN/qs_probe" read-intr "$DEV1" 500
    check "close() releases a parked read() with EBADF" "$BIN/qs_probe" read-close "$DEV1"
    check "close() of a dup()ed fd releases its parked read() (close_dup)" "$BIN/qs_probe" read-close "$DEV1" --dup

    # Root-owned listeners standing in for the detector and statusd.
    "$BIN/qs_probe" listen qs/detector 36 >"$TMP/det.log" 2>&1 &
    DET=$!; bg $DET
    "$BIN/qs_probe" listen qs/statusd 36 >"$TMP/stat.log" 2>&1 &
    STAT=$!; bg $STAT

    # Readers first (each reader sees every packet), then a 30 s replay as the writer uid.
    for id in $STATIONS; do
        eval "d=\$DELAY_$(var_of "$id")"
        "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --delay-ms "$d" --delay-tol-ms 5 \
            >"$TMP/count.$id" 2>&1 &
        eval "CPID_$(var_of "$id")=$!"; bg $!
    done
    "$BIN/qs_probe" count "$DEV1" 45 --blocking >"$TMP/count.blocking" 2>&1 &
    BLK=$!; bg $BLK
    sleep 1
    if "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 30 --uid "$WUID" >"$TMP/replay.log" 2>&1; then
        ok "replayer completed (30 s, uid $WUID)"
    else
        bad "replayer failed"; sed 's/^/       /' "$TMP/replay.log"
    fi
    for id in $STATIONS; do
        eval "p=\$CPID_$(var_of "$id")"
        sent=$(sed -n "s/^replayer: $id sent=\([0-9]*\).*/\1/p" "$TMP/replay.log")
        if ! wait "$p"; then bad "$id latency (p99 |lat - delay| > 5 ms)"; sed 's/^/       /' "$TMP/count.$id"; continue; fi
        got=$(field count "$TMP/count.$id"); gaps=$(field seq_gaps "$TMP/count.$id")
        if [ -n "$sent" ] && [ "$got" = "$sent" ] && [ "$gaps" = 0 ] && [ "$sent" -ge 299 ] && [ "$sent" -le 301 ]; then
            ok "$id: sent=$sent, $(head -1 "$TMP/count.$id")"
        else
            bad "$id: sent=$sent but reader count=$got seq_gaps=$gaps (want equal, 0 gaps, 300 +/- 1)"
        fi
    done
    sent1=$(sed -n "s/^replayer: $FIRST sent=\([0-9]*\).*/\1/p" "$TMP/replay.log")
    wait "$BLK"
    got=$(field count "$TMP/count.blocking"); gaps=$(field seq_gaps "$TMP/count.blocking")
    if [ -n "$sent1" ] && [ "$got" = "$sent1" ] && [ "$gaps" = 0 ]; then
        ok "second (blocking, parked-read) reader on $FIRST also got all $got packets ($(field intr "$TMP/count.blocking") EINTR wake-ups)"
    else
        bad "blocking reader on $FIRST: count=$got seq_gaps=$gaps, sent=$sent1"; sed 's/^/       /' "$TMP/count.blocking"
    fi

    wait "$DET"; wait "$STAT"
    ticks=$(field ticks "$TMP/det.log")
    if [ -n "$ticks" ] && [ "$ticks" -ge 280 ]; then ok "QS_PC_TICK reached root qs/detector from uid $WUID: $ticks ticks"
    else bad "ticks to qs/detector: '$ticks' (want >= 280)"; sed 's/^/       /' "$TMP/det.log" "$TMP/replay.log"; fi
    if [ "$(field replay_start "$TMP/stat.log")" = 1 ] && [ "$(field replay_end "$TMP/stat.log")" = 1 ]; then
        ok "replay START and END reached qs/statusd"
    else bad "replay status to qs/statusd"; sed 's/^/       /' "$TMP/stat.log"; fi
    h=$(field health "$TMP/stat.log")
    if [ -n "$h" ] && [ "$h" -ge 1 ]; then ok "station_rm health changes reached qs/statusd ($h)"
    else bad "no QS_ST_HEALTH at qs/statusd"; sed 's/^/       /' "$TMP/stat.log"; fi

    # Review Focus 1 on the first station (the replayer has closed it; probe writes as the writer uid).
    "$BIN/qs_probe" write "$DEV1" --as-uid "$WUID" 100000 50000 50000 50001 >"$TMP/ooo" 2>&1
    sed -n '2p' "$TMP/ooo" | grep -q "GAP" && ok "out-of-order packet sets QS_H_GAP" || { bad "out-of-order -> GAP"; cat "$TMP/ooo"; }
    sed -n '3p' "$TMP/ooo" | grep -q "GAP" && ok "duplicate packet sets QS_H_GAP" || { bad "duplicate -> GAP"; cat "$TMP/ooo"; }
    sed -n '4p' "$TMP/ooo" | grep -q "GAP" && { bad "in-sequence packet still GAP"; cat "$TMP/ooo"; } || ok "back in sequence clears QS_H_GAP"
    "$BIN/qs_probe" write "$DEV1" --as-uid "$WUID" --origin-ms -1500 50002 >"$TMP/late" 2>&1
    grep -q "STALE" "$TMP/late" && ok "late packet (1.5 s) sets QS_H_STALE" || { bad "late -> STALE"; cat "$TMP/late"; }
    "$BIN/qs_probe" write "$DEV1" --as-uid "$WUID" --origin-ms 500 50003 >"$TMP/skew" 2>&1
    grep -q "SKEW" "$TMP/skew" && ok "station clock 500 ms ahead sets QS_H_SKEW" || { bad "skew -> SKEW"; cat "$TMP/skew"; }
    check "station_rm still alive after malformed traffic" kill -0 "$RM_PID"

    # A hung statusd (receives, never replies) must not stall the replay or the devices.
    "$BIN/qs_probe" listen qs/statusd 15 --hang >"$TMP/hung.log" 2>&1 &
    HUNG=$!; bg $HUNG
    sleep 1
    "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 8 --uid "$WUID" >"$TMP/replay2.log" 2>&1 &
    R2=$!; bg $R2
    sleep 3
    check "with a hung statusd: DCMD_QS_INJECT flatline sets QS_H_FLAT within 1.1 s" \
        "$BIN/qs_probe" wait-flag "$DEV1" FLAT 1100 --inject flatline
    "$BIN/qs_probe" inject "$DEV1" clear >/dev/null 2>&1
    if wait "$R2"; then ok "with a hung statusd: replay completed ($(grep -c 'sent=' "$TMP/replay2.log") stations)"
    else bad "replay with a hung statusd failed"; sed 's/^/       /' "$TMP/replay2.log"; fi
    check "with a hung statusd: DCMD_QS_HEALTH still answers" "$BIN/qs_probe" health "$DEV1"
    wait "$HUNG"

    kill "$RM_PID" 2>/dev/null
    wait "$RM_PID" 2>/dev/null
}

SECTIONS=${*:-1}
for s in $SECTIONS; do
    case $s in
        1) section1 ;;
        *) echo "unknown section $s" ; FAIL=$((FAIL + 1)) ;;
    esac
done
echo "== $PASS passed, $FAIL failed =="
exit $FAIL
