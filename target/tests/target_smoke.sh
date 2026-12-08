#!/bin/sh
# QuakeStop on-target integration smoke test. Runs ON the QNX 8.0 target as root, after
# scripts/deploy-target.sh has copied the binaries to $QS/bin and the corpus to $QS/corpus.
#   sh /data/quakestop/tests/target_smoke.sh [section ...]     (default: every section)
# Environment:
#   QS               install root                  (default /data/quakestop)
#   QS_SMOKE_EVENT   corpus event for section 1    (default hero-cianjur-20221121: 3 stations, 40 ms link delay)
#   QS_WRITER_UID    uid the replayer writes as    (default 1001)
# Exit status: number of failed checks (0 = all passed).

QS=${QS:-/data/quakestop}
BIN=${BIN:-$QS/bin}
CORPUS=${CORPUS:-$QS/corpus}
TMP=${TMPDIR:-/tmp}/qs_smoke.$$
PASS=0
FAIL=0
mkdir -p "$TMP"

ok()   { PASS=$((PASS + 1)); echo "  ok   $*"; }
bad()  { FAIL=$((FAIL + 1)); echo "  FAIL $*"; }
check() { # check <description> <command...>: pass when the command exits 0
    d=$1; shift
    if "$@" >"$TMP/out" 2>&1; then ok "$d"; else bad "$d"; sed 's/^/       /' "$TMP/out"; fi
}

var_of() { echo "$1" | sed 's/\./_/g'; }   # NET.STA -> NET_STA (shell variable suffix)

wait_dev() { # wait_dev <path>: up to 3 s for a resource-manager path to appear
    n=0
    while [ ! -e "$1" ] && [ $n -lt 30 ]; do sleep 1; n=$((n + 10)); done
    [ -e "$1" ]
}

# --------------------------------------------------------------------------------------------
# Section 1: station_rm + replayer
#   - station_rm for the event's 3 stations; a reader per station counts packets during a 30 s
#     replay: 300 +/- 1 per station, p99 |t_arrival - t_origin - link_delay_ms| <= 5 ms
#   - write authorisation: root (not the writer uid) is refused
#   - Review Focus 1: out-of-order, duplicate, late and skewed packets set GAP/STALE/SKEW
#   - DCMD_QS_INJECT flatline sets QS_H_FLAT within 1.1 s during a live replay
# --------------------------------------------------------------------------------------------
section1() {
    EV=${QS_SMOKE_EVENT:-hero-cianjur-20221121}
    echo "== section 1: station_rm + replayer (event $EV) =="
    WUID=${QS_WRITER_UID:-1001}
    EVDIR=$CORPUS/$EV
    if [ ! -d "$EVDIR" ]; then bad "corpus event $EVDIR missing (run deploy-target.sh)"; return; fi

    STATIONS=""
    for f in "$EVDIR"/*.qsr; do
        id=$("$BIN/qs_probe" qsr "$f" | sed -n 's/^id=\([^ ]*\) .*/\1/p')
        delay=$("$BIN/qs_probe" qsr "$f" | sed -n 's/.* link_delay_ms=\([0-9]*\) .*/\1/p')
        [ -n "$id" ] || { bad "cannot read header of $f"; return; }
        STATIONS="$STATIONS $id"
        eval "DELAY_$(var_of "$id")=$delay"
    done
    set -- $STATIONS
    FIRST=$1
    DEV1=/dev/qs/station/$FIRST
    echo "  stations:$STATIONS (writer uid $WUID)"

    "$BIN/station_rm" -u "$WUID" $STATIONS >"$TMP/station_rm.log" 2>&1 &
    RM_PID=$!
    if wait_dev "$DEV1"; then ok "station_rm serves $DEV1"; else bad "station_rm did not attach"; cat "$TMP/station_rm.log"; return; fi

    # Write authorisation: root is not the configured writer uid.
    "$BIN/qs_probe" write "$DEV1" 1 >"$TMP/out" 2>&1
    if [ $? -eq 4 ] && grep -q "errno 13" "$TMP/out"; then ok "write open refused for a non-writer uid (EACCES)"
    else bad "write open by root was not refused"; sed 's/^/       /' "$TMP/out"; fi

    # Readers first (each reader sees every packet), then a 30 s replay.
    for id in $STATIONS; do
        eval "d=\$DELAY_$(var_of "$id")"
        "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --expect 300 --tol 1 --delay-ms "$d" --delay-tol-ms 5 \
            >"$TMP/count.$id" 2>&1 &
        eval "CPID_$(var_of "$id")=$!"
    done
    sleep 1
    if "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 30 --uid "$WUID" >"$TMP/replay.log" 2>&1; then
        ok "replayer completed (30 s)"
    else
        bad "replayer failed"; sed 's/^/       /' "$TMP/replay.log"
    fi
    for id in $STATIONS; do
        eval "p=\$CPID_$(var_of "$id")"
        if wait "$p"; then ok "$id: $(head -1 "$TMP/count.$id")"
        else bad "$id packet count / latency"; sed 's/^/       /' "$TMP/count.$id"; fi
    done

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

    # Flatline injection during a live replay: QS_H_FLAT within 1.1 s.
    "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 8 --uid "$WUID" >"$TMP/replay2.log" 2>&1 &
    R2=$!
    sleep 3
    check "DCMD_QS_INJECT flatline sets QS_H_FLAT within 1.1 s" \
        "$BIN/qs_probe" wait-flag "$DEV1" FLAT 1100 --inject flatline
    cat "$TMP/out" | sed 's/^/       /'
    "$BIN/qs_probe" inject "$DEV1" clear >/dev/null 2>&1
    wait "$R2" || bad "second replay failed"
    "$BIN/qs_probe" health "$DEV1" | sed 's/^/       /'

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
rm -rf "$TMP"
exit $FAIL
