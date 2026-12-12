#!/bin/sh
# QuakeStop on-target integration smoke test. Runs ON the QNX 8.0 target as root, after
# scripts/deploy-target.sh has copied the binaries to $QS/bin and the corpus to $QS/corpus.
#   sh /data/quakestop/tests/target_smoke.sh [section ...]     (default: every section)
# Environment:
#   QS               install root                  (default /data/quakestop)
#   QS_SMOKE_EVENT   corpus event for section 1    (default hero-cianjur-20221121: 3 stations, 40 ms link delay)
#   QS_WRITER_UID    uid the replayer writes as    (default 1001; must not be 0)
#   QS_STOP_EVENT    section 2 stop fixture        (default hero-ridgecrest-38457511)
#   QS_NOSTOP_EVENT  section 2 no-stop fixture     (default hero-napa-72282711)
#   QS_TELE_EVENT    section 2 teleseism fixture   (default tele-usc000nzvd; deploy it explicitly:
#                    scripts/deploy-target.sh hero-ridgecrest-38457511 hero-napa-72282711 tele-usc000nzvd)
#   QS_LINE          section 3 line.conf            (default $QS/line.conf, deployed from target/conf)
#   QS_KILL_ASSET    section 3 asset killed + restarted mid-event (default: the last train in line.conf)
#   QS_SERVICE_UID   section 4 statusd / detector / asset service uid (default 1002)
#   QS_SERVICE_GID   section 4 statusd service gid (default 1002)
#   QS_STATUSD_PORT  section 4 TCP port            (default 5544; raw lines go through qs_probe raw, no nc needed)
#   QS_FC_EVENT      section 6 forecaster fixture  (default hero-ridgecrest-38457511; not Napa)
#   QS_FC_STATION    section 6 decided event's trigger station (default CI.SRT)
# Privileges: every process here starts as root and drops itself to its default uid (qs_proto.h
# QS_UID_*): replayer 1001, statusd 1002, detector 1003 (gid 1002), station_rm 1004, each asset
# its own 1010.. (asset_uid: line.conf order, as procs.conf), forecaster 1007 (gid 1002); sections
# 1-3 and 6 check each start line for it, and section 5 checks every child the supervisor spawns.
# Only the supervisor stays root. The stop path runs in the privileged band (security gate 1, H1):
# detector 70, station_rm 68, replayer 67, assets 65, supervisor 64, and every other thread of those
# processes (log, qs_link, helper) at 64; section 2 case H runs a non-root FIFO 63 spinner on every
# CPU and checks that the decision is not delayed, and sections 2 and 5 check every stop-path thread's
# priority from pidin under that load and the drill's hog, and that a SIGKILLed asset restarts at once.
# Section 5 starts its own supervisor (a crash-loop table, then $QS/procs.conf) and runs the drills
# over qsctl (about 8 minutes). Section 6 runs the real forecaster (as its uid 1007) against the
# real detector, with root listeners standing in for qs/statusd and qs/asset/probe.
# Sections 1, 2 and 3 attach qs/statusd (and section 1 qs/detector, section 2 qs/forecaster and
# qs/asset/probe) themselves as listeners, and section 4 starts its own statusd, so run them with
# the QuakeStop processes stopped.
# Exit status: number of failed checks (0 = all passed). Background processes are killed on
# every exit path (trap).

# no probe reads the caller's stdin (qs_probe tcp/raw forward stdin to statusd): commands that need
# input get it from an explicit pipe; anything else sees EOF, not the rest of an ssh-fed script
exec </dev/null

QS=${QS:-/data/quakestop}
BIN=${BIN:-$QS/bin}
CORPUS=${CORPUS:-$QS/corpus}
TMP=${TMPDIR:-/tmp}/qs_smoke.$$
PASS=0
FAIL=0
PIDS=""

# one run at a time: an orphan left by a dropped ssh session must not overlap a re-run
LOCK=$QS/.smoke.lock
if ! mkdir "$LOCK" 2>/dev/null; then
    # the owner writes its pid right after its mkdir: an empty pid file is a run still starting, not a
    # stale lock, for up to 5 s
    op=$(cat "$LOCK/pid" 2>/dev/null); n=0
    while [ -z "$op" ] && [ -d "$LOCK" ] && [ $n -lt 5 ]; do sleep 1; n=$((n + 1)); op=$(cat "$LOCK/pid" 2>/dev/null); done
    if [ -n "$op" ] && kill -0 "$op" 2>/dev/null; then
        echo "  FAIL another target_smoke.sh (pid $op) is running: wait for it, or kill $op and run again"
        echo "== 0 passed, 1 failed, 0 known discrepancies =="
        exit 1
    fi
    rm -rf "$LOCK"                      # stale: its owner is gone
    mkdir "$LOCK" || { echo "  FAIL cannot create $LOCK"; echo "== 0 passed, 1 failed, 0 known discrepancies =="; exit 1; }
fi
echo $$ >"$LOCK/pid.$$" && mv -f "$LOCK/pid.$$" "$LOCK/pid"    # whole or absent, never half-written
mkdir -p "$TMP"
chmod 755 "$TMP"     # the detector (uid 1003) and the forecaster (1007) read $TMP/settings.conf after their drop
# asset_ctl drops to its own uid (1010..) before it opens /qs_asset_<id>: a snapshot left under another
# uid (an older root-run or shared-uid controller) cannot be opened (no resume). QuakeStop is stopped
# while this runs: remove them all (each run of section 3 makes its own).
for f in /dev/shmem/qs_asset_*; do [ -f "$f" ] && rm -f "$f"; done

S4_CONF=""          # section 4: run/settings.conf to restore on every exit path
S4_SAVED=""         # the deployed file while section 4 runs ($QS/.s4-saved.<pid>, same filesystem)
s4_run_root() { chown 0:"${QS_SERVICE_GID:-1002}" "$QS/run"; chmod 750 "$QS/run"; }   # service uid locked out
s4_run_back() { chown "${QS_SERVICE_UID:-1002}:${QS_SERVICE_GID:-1002}" "$QS/run"; chmod 750 "$QS/run"; }
s4_restore() {      # statusd is already stopped here (cleanup kills it first)
    [ -n "$S4_CONF" ] || return 0
    s4_run_root
    if [ -f "$S4_SAVED" ]; then mv -f "$S4_SAVED" "$S4_CONF"; else rm -f "$S4_CONF"; fi
    s4_run_back
    S4_CONF=""
}
cleanup() {
    for p in $PIDS; do kill "$p" 2>/dev/null; done
    s4_restore
    rm -rf "$TMP" "$LOCK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

bg() { PIDS="$PIDS $1"; }   # remember a background pid for cleanup

ok()   { PASS=$((PASS + 1)); echo "  ok   $*"; }
KNOWN=0
known() { KNOWN=$((KNOWN + 1)); echo "  KNOWN $1 (known discrepancy, ${2:-reported in task-4-report.md}; not a failure)"; }   # known <what> [<where it is reported>]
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

# Stop-path thread priorities (docs/priorities.md): EVERY thread of a stop-path process (station_rm,
# detector, replayer, asset_ctl, supervisor) runs above the non-root ceiling 63, log, qs_link and helper
# threads included (QS_PRIO_STOP_AUX 64). QNX reaps a SIGKILLed process only once each of its threads has
# run, so one thread at or below a non-root load would hold a killed stop-path process (and its
# restart) until the load ends. The listing is taken by a shell already at FIFO 64 (`on -p 64`,
# started before the load), so the load cannot delay it.
STOP_PRIO_MIN=64
prio_check() { # prio_check <label> <pidin listing> <process ...>: every thread of each process at >= 64
    pl=$1; pf=$2; shift 2
    for pn in "$@"; do
        pr=$(awk -v n="$pn" -v min="$STOP_PRIO_MIN" '
                 { k = split($3, seg, "/") }
                 seg[k] == n && $4 ~ /^[0-9]+[a-z]$/ {
                     t++; v = $4 + 0; if (lo == "" || v < lo) lo = v
                     if (v < min) low = low " " $1 "/" $2 "@" $4 }
                 END { printf "%d %d%s", t, lo, low }' "$pf" 2>/dev/null)
        pt=${pr%% *}; prest=${pr#* }; plo=${prest%% *}; plow=${prest#"$plo"}
        if [ "${pt:-0}" -eq 0 ]; then bad "$pl: no $pn threads in the pidin listing"; grep -E 'quakestop|qs_' "$pf" | sed 's/^/       /' | head -24
        elif [ -z "$plow" ]; then ok "$pl: every $pn thread at FIFO >= $STOP_PRIO_MIN ($pt threads, lowest $plo)"
        else bad "$pl: $pn thread(s) below $STOP_PRIO_MIN (pid/tid@prio):$plow"; fi
    done
}
# restart_age <log> <after line> <asset id>: the age (ms) of the snapshot the asset's first start after
# that line resumed from ("asset: resume ... age_ms="), or "fresh:<why>" if it started fresh
restart_age() {
    rl=$(sed -n "$2,\$p" "$1" | grep -E "asset: (resume|start) id=$3 " | head -1)
    case "$rl" in
        *"asset: resume "*) echo "$rl" | sed -n 's/.* age_ms=\([0-9]*\).*/\1/p' ;;
        *"asset: start "*) echo "fresh:$(echo "$rl" | sed -n 's/.* resumed=0 (\([^)]*\)).*/\1/p')" ;;
        *) echo "none" ;;
    esac
}

# --------------------------------------------------------------------------------------------
# Section 1: station_rm + replayer
#   - station_rm for the event's stations; per station a select() reader, plus a second
#     (--blocking, parked read()) reader on the first station, during a 30 s replay run as a
#     non-root uid: every reader gets exactly the replayer's sent= count (300 +/- 1), no seq gaps,
#     p99 |t_arrival - t_origin - link_delay_ms| <= 5 ms, and each select() reader is woken within
#     20 ms (p99) of the packet's arrival at station_rm (input notification fires on every write)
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
    sleep 1
    grep -q "station_rm: .* uid 1004 gid 1004\$" "$TMP/station_rm.log" \
        && ok "station_rm dropped root after setup (uid/gid 1004; setuid(0) checked to fail)" \
        || { bad "station_rm did not report the root drop"; sed 's/^/       /' "$TMP/station_rm.log"; }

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
        "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --delay-ms "$d" --delay-tol-ms 5 --dlv-max-ms 20 \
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
        if ! wait "$p"; then bad "$id latency (p99 |lat - delay| > 5 ms, or delivery p99 > 20 ms)"; sed 's/^/       /' "$TMP/count.$id"; continue; fi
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


# --------------------------------------------------------------------------------------------
# Section 2: detector (Task 4). Per case: station_rm for the event's stations, root listeners
# standing in for qs/statusd, qs/forecaster and an asset (qs/asset/probe), the detector
# (FIFO 70, -a probe) and a true-timing replay (FIFO 67) as the writer uid.
#   A stop fixture: decision level 2 by vote, t_decision - first trigger <= 4.5 s; QS_PC_DECISION 2
#     reaches the asset; heartbeats every 50 ms (max gap < 200 ms, the asset watchdog) and again
#     after the asset restarts (re-opened by name); QS_PC_TRIGGER + DECISION reach the
#     forecaster; QS_PC_ESCALATE before any event and a lower-level one after the stop are ignored
#     and logged; QS_PC_ESCALATE and QS_PC_SETTINGS sent as the (non-root) writer uid are dropped
#     by the sender check (pulse_dropped notes).
#   B no-stop fixture (Napa at Oakland, label no_stop): no level 2 (host: level 1, est MMI 3.92
#     with the California correction fitted on the training set).
#   C teleseism: no decision at all (Review Focus 3).
#   D stop fixture, dense, one station flat-lined + one dropping every packet (stale): on-site
#     fallback still decides (mode_fallback=1, level 2) (Review Focus 2).
#   E settings reload (QS_PC_SETTINGS): an invalid file is rejected (old kept); mmi_stop=7 (the top
#     of its range; Ridgecrest's on-site estimate is 6.26 on the host) is applied, the stop fixture
#     then decides level 1 and QS_PC_ESCALATE 2 is accepted (1 -> 2, escalated_by_ai, mode
#     forecast, the asset gets DECISION 2). A reload sent during the event is deferred (H2b).
#   F stop fixture, station_rm killed (SIGKILL) 10 s into the replay (the replayer then fails),
#     restarted, the event replayed again: the detector notes the stations lost, reopens them,
#     still stops (level 2); its heartbeats stop once no station has been open for 2 s (the asset
#     degrades: run 3, L-b) and resume after the reopen.
#   R stop fixture after other uids tried to take every reader slot of every station before the
#     detector started (security gate 1 run 2, N1): the forecaster, statusd and writer uids get 2
#     each, then EBUSY; a stranger (4242) gets none (EACCES; the devices are 0640 group 1002); the
#     detector still opens every station and decides level 2.
#   H stop fixture with qs_hog -t 4 -p 63 -U 4242 spinning on every CPU through the decision: a
#     non-root uid at the top of the unprivileged range (security gate 1, H1). The decision is
#     still level 2, its latency within 100 ms of case A's, the detector's heartbeats on time, and
#     every thread of the detector, station_rm and the replayer at FIFO >= 64 (pidin, 20 s in). A
#     stranger (4242) sends read-opens to a station from FIFO 63 through the spinner: every one is
#     refused (EACCES), and station_rm's pool, on a fixed-priority channel, serves them at 68.
# --------------------------------------------------------------------------------------------
event_stations() { # event_stations <dir>: NET.STA list from the .qsr headers (sorted file order)
    out=""
    for f in "$1"/*.qsr; do
        "$BIN/qs_probe" qsr "$f" >"$TMP/hdr" 2>&1 || return 1
        out="$out $(field id "$TMP/hdr")"
    done
    echo $out
}

write_conf() { # write_conf <file> [key=value ...]: defaults + overrides
    f=$1; shift
    {
        echo "# QuakeStop detector settings (smoke test)"
        echo "sta_s=0.2"; echo "lta_s=10"; echo "trig_ratio=5.0"; echo "detrig_ratio=2.0"
        echo "vote_k=2"; echo "vote_window_s=3.0"; echo "mmi_stop=4.0"; echo "mmi_slow=3.0"
        echo "mode=dense"; echo "event_close_s=20"
        for kv in "$@"; do echo "$kv"; done
    } >"$f"
    chmod 644 "$f"       # read after the drop (detector uid 1003, forecaster 1007)
}

# det_case <label> <event> <replay_s> <hook>: runs one case; <hook> is called with the phase
# (early = devices up, before the detector starts; pre = detector up, before the replay; during =
# right after the replay started, in the background) and may send pulses/injections. Leaves $TMP/<label>.{det,stat,fcst,asset,asset2,replay}.
det_case() {
    label=$1; ev=$2; dur=$3; hook=$4
    evdir=$CORPUS/$ev
    STS=$(event_stations "$evdir") || { bad "$label: cannot read $evdir"; return 1; }
    set -- $STS
    "$BIN/station_rm" -u "$WUID" $STS >"$TMP/$label.rm" 2>&1 &
    rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "$label: station_rm did not attach $id"; return 1; }; done
    $hook early                    # devices up, the detector not started yet
    lis=$((dur + 20))
    "$BIN/qs_probe" listen qs/statusd $lis >"$TMP/$label.stat" 2>&1 & st_pid=$!; bg $st_pid
    "$BIN/qs_probe" listen qs/forecaster $lis >"$TMP/$label.fcst" 2>&1 & fc_pid=$!; bg $fc_pid
    "$BIN/qs_probe" listen qs/asset/probe 12 >"$TMP/$label.asset" 2>&1 & as_pid=$!; bg $as_pid
    "$BIN/detector" -c "$CONF" -w "$WUID" -G "${QS_SERVICE_GID:-1002}" -a probe $STS >"$TMP/$label.det" 2>&1 & det_pid=$!; bg $det_pid
    sleep 1
    kill -0 $det_pid 2>/dev/null || { bad "$label: detector died at start"; sed 's/^/       /' "$TMP/$label.det"; return 1; }
    $hook pre
    "$BIN/replayer" -e "$ev" -c "$CORPUS" --duration "$dur" --uid "$WUID" >"$TMP/$label.replay" 2>&1 &
    rp_pid=$!; bg $rp_pid
    # the asset "restarts": its first listener exits after 12 s, a new one attaches at 14 s
    ( sleep 13; exec "$BIN/qs_probe" listen qs/asset/probe $((dur + 4)) >"$TMP/$label.asset2" 2>&1 ) & a2_pid=$!; bg $a2_pid
    $hook during &
    hk_pid=$!; bg $hk_pid
    wait $rp_pid || bad "$label: replayer failed"
    wait $as_pid; wait $a2_pid; wait $hk_pid
    sleep 2
    kill -TERM $det_pid 2>/dev/null; wait $det_pid
    wait $st_pid; wait $fc_pid
    kill $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    echo "       $(grep 'detector: start' "$TMP/$label.det")"
    grep -E 'detector: (decision|note|exit)' "$TMP/$label.det" | sed 's/^/       /'
    echo "       statusd: $(cat "$TMP/$label.stat")"
    return 0
}

hook_none() { :; }
hook_A() {
    case $1 in
        pre) "$BIN/qs_probe" pulse qs/detector 5 2 >/dev/null              # escalate, no event yet
             "$BIN/qs_probe" pulse qs/detector 5 2 "$WUID" >"$TMP/A.uidpulse" 2>&1   # not root: dropped
             "$BIN/qs_probe" pulse qs/detector 7 99 "$WUID" >>"$TMP/A.uidpulse" 2>&1 ;;
        during) sleep 45; "$BIN/qs_probe" pulse qs/detector 5 1 >/dev/null ;;   # lower than the stop
    esac
}
hook_D() {
    case $1 in
        during)
            set -- $STS
            sleep 2
            "$BIN/qs_probe" inject "/dev/qs/station/$2" flatline >/dev/null
            "$BIN/qs_probe" inject "/dev/qs/station/$3" gap >/dev/null ;;
    esac
}
hook_E() {
    case $1 in
        pre)
            echo "bogus_key=1" >"$CONF"
            "$BIN/qs_probe" pulse qs/detector 7 6 >/dev/null; sleep 1
            write_conf "$CONF" "mmi_stop=7"
            "$BIN/qs_probe" pulse qs/detector 7 7 >/dev/null; sleep 1 ;;
        during) sleep 40
                write_conf "$CONF" "mmi_stop=6.5"                       # mid-event: held (H2b)
                "$BIN/qs_probe" pulse qs/detector 7 8 >/dev/null
                sleep 5; "$BIN/qs_probe" pulse qs/detector 5 2 >/dev/null ;;
    esac
}

f2() { field "$1" "$2"; }   # shorthand

section2() {
    WUID=${QS_WRITER_UID:-1001}
    EV_STOP=${QS_STOP_EVENT:-hero-ridgecrest-38457511}
    EV_NO=${QS_NOSTOP_EVENT:-hero-napa-72282711}
    EV_TELE=${QS_TELE_EVENT:-tele-usc000nzvd}
    echo "== section 2: detector (stop $EV_STOP, no-stop $EV_NO, teleseism $EV_TELE) =="
    for ev in $EV_STOP $EV_NO $EV_TELE; do
        [ -d "$CORPUS/$ev" ] || { bad "corpus event $CORPUS/$ev missing (deploy-target.sh $EV_STOP $EV_NO $EV_TELE)"; return; }
    done
    [ -x "$BIN/detector" ] || { bad "$BIN/detector missing"; return; }
    CONF=$TMP/settings.conf

    # ---- A: stop fixture
    write_conf "$CONF"
    echo "  -- A: $EV_STOP (dense, defaults)"
    if det_case A "$EV_STOP" 60 hook_A; then
        S=$TMP/A.stat
        lvl=$(f2 st_max_level $S); lat=$(f2 st_lat_ms $S)
        if [ "$lvl" = 2 ] && [ -n "$lat" ] && [ "$lat" -ge 0 ] && [ "$lat" -le 4500 ]; then ok "A: level 2, t_decision - first trigger = $lat ms (<= 4500)"
        else bad "A: decision level=$lvl lat_ms=$lat (want 2, <= 4500)"; fi
        [ "$(f2 st_mode $S)" = 0 ] && [ "$(f2 st_fallback $S)" = 0 ] && ok "A: mode vote, no fallback" || bad "A: mode=$(f2 st_mode $S) fallback=$(f2 st_fallback $S) (want vote, 0)"
        [ "$(f2 esc_rej_r1 $S)" -ge 1 ] 2>/dev/null && grep -q 'kind=esc_rejected.*reason=1' "$TMP/A.det" \
            && ok "A: escalate before any event ignored and logged (reason no event)" || bad "A: early escalate not rejected/logged"
        [ "$(f2 esc_rej_r3 $S)" -ge 1 ] 2>/dev/null && grep -q 'kind=esc_rejected.*reason=3' "$TMP/A.det" \
            && ok "A: lower-level escalate after the stop ignored and logged (reason not higher)" || bad "A: lower escalate not rejected/logged"
        [ "$(f2 esc_acc $S)" = 0 ] && ok "A: no escalation accepted" || bad "A: an escalation was accepted"
        grep -q "detector: start .* uid=1003 gid=${QS_SERVICE_GID:-1002} " "$TMP/A.det" \
            && ok "A: detector dropped root after setup (uid 1003, gid ${QS_SERVICE_GID:-1002}) and still reads settings + stations" \
            || bad "A: detector start line has no uid=1003 gid=${QS_SERVICE_GID:-1002}: $(grep 'detector: start' "$TMP/A.det")"
        if grep -q FAIL "$TMP/A.uidpulse"; then bad "A: could not send pulses as uid $WUID: $(cat "$TMP/A.uidpulse")"
        elif [ "$(f2 pulse_dropped $S)" -ge 2 ] 2>/dev/null && grep -q 'kind=pulse_dropped' "$TMP/A.det" \
            && [ "$(f2 drop_euid $S)" = "$WUID" ] && [ "$(f2 drop_err $S)" = 0 ] \
            && [ "$(f2 settings_ok $S)" = 0 ] && [ "$(f2 settings_rej $S)" = 0 ]; then
            ok "A: ESCALATE + SETTINGS from uid $WUID dropped by the sender check (recorded euid $WUID) and logged"
        else bad "A: non-root pulses: pulse_dropped=$(f2 pulse_dropped $S) drop_euid=$(f2 drop_euid $S) drop_err=$(f2 drop_err $S) settings_ok=$(f2 settings_ok $S) settings_rej=$(f2 settings_rej $S)"; fi
        A2=$TMP/A.asset2
        [ "$(f2 dec_max $A2)" = 2 ] && ok "A: asset got QS_PC_DECISION 2 (after its restart)" || bad "A: asset dec_max=$(f2 dec_max $A2)"
        hb1=$(f2 hb $TMP/A.asset); g1=$(f2 hb_max_gap_ms $TMP/A.asset); hb2=$(f2 hb $A2); g2=$(f2 hb_max_gap_ms $A2)
        # listener 1: ~11 s of heartbeats; listener 2 attaches 13 s into the replay and is re-opened by
        # the detector's link thread within ~1 s (name_open retried once per second): >= 80 % of 20/s
        if [ "${hb1:-0}" -ge 180 ] && [ "${hb2:-0}" -ge 700 ]; then ok "A: heartbeats: $hb1 then $hb2 after the asset restart (50 ms period)"
        else bad "A: heartbeats hb1=$hb1 (want >= 180 in ~11 s) hb2=$hb2 (want >= 700 in ~48 s)"; fi
        if [ -n "$g1" ] && [ -n "$g2" ] && [ "${g1%.*}" -lt 200 ] && [ "${g2%.*}" -lt 200 ]; then
            ok "A: max heartbeat gap $g1 / $g2 ms (< 200 ms watchdog)"
        else bad "A: heartbeat gap $g1 / $g2 ms (want < 200)"; fi
        F=$TMP/A.fcst
        [ "$(f2 trig_pulses $F)" -ge 1 ] 2>/dev/null && [ "$(f2 dec_pulses $F)" -ge 1 ] 2>/dev/null \
            && ok "A: forecaster got QS_PC_TRIGGER ($(f2 trig_pulses $F)) and QS_PC_DECISION ($(f2 dec_pulses $F))" || bad "A: forecaster pulses: $(cat $F)"
    fi

    # ---- B: no-stop fixture
    write_conf "$CONF"
    echo "  -- B: $EV_NO (label no_stop)"
    if det_case B "$EV_NO" 70 hook_none; then
        lvl=$(f2 st_max_level $TMP/B.stat)
        if [ "$lvl" -lt 2 ] 2>/dev/null; then ok "B: no stop (max level $lvl)"
        else bad "B: Napa decided level $lvl (host: level 1, est MMI 3.92 at BK.BRK; label 2.84)"; fi
    fi

    # ---- C: teleseism
    write_conf "$CONF"
    echo "  -- C: $EV_TELE (teleseism)"
    if det_case C "$EV_TELE" 120 hook_none; then
        [ "$(f2 st_dec $TMP/C.stat)" = 0 ] && [ "$(f2 dec_pulses $TMP/C.asset2)" = 0 ] && ok "C: teleseism: no decision, no asset command" \
            || bad "C: teleseism decided: $(cat $TMP/C.stat)"
    fi

    # ---- D: dense fallback
    write_conf "$CONF"
    echo "  -- D: $EV_STOP, one station flat-lined + one stale"
    if det_case D "$EV_STOP" 60 hook_D; then
        S=$TMP/D.stat
        [ "$(f2 fb_on $S)" -ge 1 ] 2>/dev/null && ok "D: dense -> on-site fallback noted" || bad "D: no fallback note"
        if [ "$(f2 st_max_level $S)" = 2 ] && [ "$(f2 st_fallback $S)" = 1 ] && [ "$(f2 st_mode $S)" = 1 ]; then
            ok "D: fallback still decides level 2 (mode onsite, mode_fallback=1)"
        else bad "D: level=$(f2 st_max_level $S) fallback=$(f2 st_fallback $S) mode=$(f2 st_mode $S)"; fi
        [ "$(f2 dec_max $TMP/D.asset2)" = 2 ] && ok "D: asset got the stop" || bad "D: asset dec_max=$(f2 dec_max $TMP/D.asset2)"
    fi

    # ---- E: settings reload + accepted escalation
    write_conf "$CONF"
    echo "  -- E: $EV_STOP, settings reload (mmi_stop=7) + escalation 1 -> 2"
    if det_case E "$EV_STOP" 60 hook_E; then
        S=$TMP/E.stat
        [ "$(f2 settings_rej $S)" -ge 1 ] 2>/dev/null && grep -q 'rev 6 rejected' "$TMP/E.det" && ok "E: invalid settings rejected, old kept" || bad "E: invalid settings not rejected"
        [ "$(f2 settings_ok $S)" -ge 1 ] 2>/dev/null && grep -q 'rev 7 applied' "$TMP/E.det" && ok "E: settings rev 7 applied" || bad "E: settings reload not applied"
        grep -q 'decision .*level=1 .*rev=7' "$TMP/E.det" && ok "E: level-1 decision under rev 7" || bad "E: no level-1 decision under rev 7"
        grep -q 'rev 8 deferred' "$TMP/E.det" && ok "E: settings rev 8 sent during the event deferred (H2b), rev 7 kept" \
            || bad "E: mid-event reload not deferred: $(grep 'rev 8' "$TMP/E.det" | head -2)"
        if grep -q 'rev 8 applied' "$TMP/E.det"; then ok "E: rev 8 applied when the event closed"
        else echo "  note: E: the event had not closed before the detector stopped (rev 8 never applied)"; fi
        if [ "$(f2 esc_acc $S)" = 1 ] && [ "$(f2 st_ai $S)" = 1 ] && [ "$(f2 st_mode $S)" = 2 ] && [ "$(f2 dec_max $TMP/E.asset2)" = 2 ]; then
            ok "E: escalation 1 -> 2 accepted (escalated_by_ai, mode forecast, asset got 2)"
        else bad "E: escalation: esc_acc=$(f2 esc_acc $S) ai=$(f2 st_ai $S) mode=$(f2 st_mode $S) asset=$(f2 dec_max $TMP/E.asset2)"; fi
    fi

    # ---- F: station_rm killed and restarted mid-replay
    write_conf "$CONF"
    echo "  -- F: $EV_STOP, station_rm killed 10 s into the replay, restarted, replayed again"
    case_F

    # ---- R: the reader slots cannot be taken from the detector (N1)
    write_conf "$CONF"
    echo "  -- R: $EV_STOP after uids 1007, 1002, 1001 and 4242 tried 8 read-opens each on every station"
    if det_case R "$EV_STOP" 60 hook_R; then
        nst=$(echo $STS | wc -w); good=0
        for id in $STS; do
            for u in 1007 1002 1001; do grep -q "fill uid=$u opened=2 refused=EBUSY" "$TMP/R.fill.$id.$u" && good=$((good + 1)); done
            grep -q "fill uid=4242 opened=0 refused=EACCES" "$TMP/R.fill.$id.4242" && good=$((good + 1))
        done
        na=0; nb=0
        for id in $STS; do
            grep -q "noaccess uid=4242 stat=EACCES open=EACCES " "$TMP/R.na.$id" && na=$((na + 1))
            grep -q "noaccess uid=1002 stat=ok open=ok poll=fail" "$TMP/R.nb.$id" && nb=$((nb + 1))
        done
        [ "$na" = "$nst" ] && ok "R: uid 4242 with no access mode (stat, O_ACCMODE open): EACCES on all $nst stations" \
            || { bad "R: no-access opens by 4242 not refused with EACCES"; cat "$TMP"/R.na.* | sed 's/^/       /'; }
        [ "$nb" = "$nst" ] && ok "R: an admitted uid (1002) stats and opens with no access mode, but poll(POLLIN, POLLOUT, POLLRDBAND, POLLPRI) on that descriptor all fail (N4-1, S2 L2)" \
            || { bad "R: admitted uid 1002: stat/open/poll not as expected"; cat "$TMP"/R.nb.* | sed 's/^/       /'; }
        [ "$good" = $((nst * 4)) ] && ok "R: on $nst stations: 1007/1002/1001 got 2 readers each then EBUSY; 4242 got none (EACCES)" \
            || { bad "R: reader admission: $good of $((nst * 4)) as expected"; cat "$TMP"/R.fill.* | sed 's/^/       /' | head -12; }
        [ "$(f2 st_opened $TMP/R.stat)" -ge "$nst" ] 2>/dev/null && [ "$(f2 st_max_level $TMP/R.stat)" = 2 ] \
            && ok "R: the detector opened all $nst stations and decided level 2" \
            || bad "R: detector opened=$(f2 st_opened $TMP/R.stat) level=$(f2 st_max_level $TMP/R.stat)"
    fi

    # ---- H: a non-root FIFO 63 spinner on every CPU does not delay the decision (H1)
    write_conf "$CONF"
    echo "  -- H: $EV_STOP with qs_hog -t 4 -p 63 -U 4242 spinning through the decision"
    if [ ! -x "$BIN/qs_hog" ]; then bad "H: $BIN/qs_hog missing"
    elif det_case H "$EV_STOP" 60 hook_H; then
        S=$TMP/H.stat
        grep 'qs_hog' "$TMP/H.hog" | sed 's/^/       /'
        grep -q "qs_hog: start .*prio=63 .*uid=4242" "$TMP/H.hog" && grep -q "qs_hog: end threads=4 " "$TMP/H.hog" \
            && ok "H: 4 spinners ran at FIFO 63 as uid 4242 (non-root)" || bad "H: the spinner did not run as uid 4242 at 63"
        lvl=$(f2 st_max_level $S); lat=$(f2 st_lat_ms $S); latA=$(f2 st_lat_ms $TMP/A.stat)
        if [ "$lvl" = 2 ] && [ -n "$lat" ] && [ "$lat" -le 4500 ] && { [ -z "$latA" ] || [ $((lat - latA)) -le 100 ]; }; then
            ok "H: level 2 under the spinner, t_decision - first trigger = $lat ms (case A: ${latA:-?} ms)"
        else bad "H: level=$lvl lat_ms=$lat (case A ${latA:-?} ms): the spinner delayed or prevented the decision"; fi
        late=$(sed -n 's/.*detector: exit .* hb_late=\([0-9]*\) .*/\1/p' "$TMP/H.det")
        [ -n "$late" ] && [ "$late" -le 2 ] && ok "H: detector heartbeats on time under the spinner (hb_late=$late)" \
            || bad "H: detector heartbeats late under the spinner (hb_late=${late:-?})"
        prio_check "H (non-root FIFO 63 spinner)" "$TMP/H.pidin" detector station_rm replayer
        ol=$(grep "^openloop uid=4242 " "$TMP/H.open")
        ot=$(echo "$ol" | sed -n 's/.* tries=\([0-9]*\) .*/\1/p'); oe=$(echo "$ol" | sed -n 's/.* eacces=\([0-9]*\) .*/\1/p')
        if [ -n "$ot" ] && [ "$ot" -ge 1 ] && [ "$oe" = "$ot" ]; then
            ok "H: a stranger's $ot read-opens from FIFO 63 through the spinner all refused (EACCES): $ol"
        else bad "H: stranger opens from FIFO 63 not all refused: ${ol:-$(head -3 "$TMP/H.open")}"; fi
    fi
}

hook_R() {
    case $1 in
        early) for id in $STS; do     # no access mode (stat; open O_ACCMODE = ioflag 0), before the fills (run 3 L1, run 4)
                   "$BIN/qs_probe" noaccess "/dev/qs/station/$id" 4242 4242 >"$TMP/R.na.$id" 2>&1
                   "$BIN/qs_probe" noaccess "/dev/qs/station/$id" 1002 1002 >"$TMP/R.nb.$id" 2>&1
               done
               for id in $STS; do
                   for ug in "1007 1002" "1002 1002" "1001 1001" "4242 4242"; do
                       set -- $ug
                       "$BIN/qs_probe" fill "/dev/qs/station/$id" 8 100 $1 $2 >"$TMP/R.fill.$id.$1" 2>&1 & bg $!
                   done
               done
               sleep 1 ;;
    esac
}

hook_H() {
    case $1 in
        during) # from the replay's start; a shell at FIFO 64 (above the spinner) starts it and takes the stop
                # path's thread listing 20 s in (a sampler forked from this FIFO 10 shell would be starved).
                # First it starts a stranger (4242) sending read-opens to the first station from FIFO 63
                # through the spinner (fix round 1, I1): each must be refused, and none may leave a station_rm
                # pool thread at 63 behind the spinner (the pidin check below)
                set -- $STS
                on -p 64 sh -c 'on -p 63 "$4" openloop "$5" 4242 4242 40000 >"$6" 2>&1 & o=$!
                                "$1" -t 4 -p 63 -s 50 -U 4242 >"$2" 2>&1 & h=$!; sleep 20; pidin >"$3" 2>&1; wait $h; wait $o' \
                    sh "$BIN/qs_hog" "$TMP/H.hog" "$TMP/H.pidin" "$BIN/qs_probe" "/dev/qs/station/$1" "$TMP/H.open" ;;
    esac
}

case_F() {
    ev=$EV_STOP
    STS=$(event_stations "$CORPUS/$ev") || { bad "F: cannot read $CORPUS/$ev"; return; }
    nst=$(echo $STS | wc -w)
    "$BIN/station_rm" -u "$WUID" $STS >"$TMP/F.rm" 2>&1 & rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "F: station_rm did not attach $id"; return; }; done
    "$BIN/qs_probe" listen qs/statusd 90 >"$TMP/F.stat" 2>&1 & st_pid=$!; bg $st_pid
    "$BIN/qs_probe" listen qs/forecaster 90 >"$TMP/F.fcst" 2>&1 & fc_pid=$!; bg $fc_pid
    "$BIN/qs_probe" listen qs/asset/probe 85 >"$TMP/F.asset" 2>&1 & as_pid=$!; bg $as_pid
    "$BIN/detector" -c "$CONF" -w "$WUID" -a probe $STS >"$TMP/F.det" 2>&1 & det_pid=$!; bg $det_pid
    sleep 1
    kill -0 $det_pid 2>/dev/null || { bad "F: detector died at start"; sed 's/^/       /' "$TMP/F.det"; return; }
    "$BIN/replayer" -e "$ev" -c "$CORPUS" --duration 60 --uid "$WUID" >"$TMP/F.replay1" 2>&1 & rp_pid=$!; bg $rp_pid
    sleep 10
    kill -KILL $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    wait $rp_pid                       # fails its next write: station_rm is gone
    sleep 2
    kill -0 $det_pid 2>/dev/null && ok "F: detector survived station_rm's death" || { bad "F: detector died with station_rm"; return; }
    # keep the stations down until the detector has withheld its heartbeats (2 s without a station, L-b),
    # then 1 s more: the outage is then long enough for the asset's 200 ms watchdog whatever the phase of
    # the detector's once-a-second reopen (a restart at ~2 s gave a 150 ms gap: no trip, nothing shown)
    n=0; while ! grep -q 'heartbeat withheld: no station open' "$TMP/F.det" && [ $n -lt 30 ]; do "$BIN/qs_probe" sleep-ms 200; n=$((n + 1)); done
    "$BIN/qs_probe" sleep-ms 1000
    "$BIN/station_rm" -u "$WUID" $STS >"$TMP/F.rm2" 2>&1 & rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "F: restarted station_rm did not attach $id"; return; }; done
    sleep 2                            # the detector retries each lost device once per second
    "$BIN/replayer" -e "$ev" -c "$CORPUS" --duration 60 --uid "$WUID" >"$TMP/F.replay2" 2>&1 & rp_pid=$!; bg $rp_pid
    wait $rp_pid || bad "F: second replayer failed"
    sleep 2
    kill -TERM $det_pid 2>/dev/null; wait $det_pid
    wait $as_pid; wait $st_pid; wait $fc_pid
    kill $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    grep -E 'detector: (decision|note kind=station|select|exit)' "$TMP/F.det" | sed 's/^/       /'
    S=$TMP/F.stat
    lost=$(f2 st_lost $S); opened=$(f2 st_opened $S)
    if [ "${lost:-0}" -ge 1 ] && [ "${opened:-0}" -gt "$nst" ]; then ok "F: stations lost ($lost) and reopened ($opened opens for $nst stations)"
    else bad "F: st_lost=$lost st_opened=$opened (want >= 1 and > $nst)"; fi
    [ "$(f2 st_max_level $S)" = 2 ] && ok "F: still stops after the restart (level 2)" || bad "F: max level $(f2 st_max_level $S) after the restart"
    # run 3, L-b: the heartbeats go on for the first 2 s with no station open (the grace), then stop until a
    # station reopens. The asset therefore sees ONE gap of about (hb_withheld + 1) x 50 ms, which is the
    # stations' dead time MINUS the 2 s grace (not 2 s or more); it must pass the 200 ms watchdog (the asset
    # degrades), and the withholding must start 2 s (+ up to 3 heartbeat periods) after the last station closed.
    g=$(f2 hb_max_gap_ms $TMP/F.asset)
    wh=$(sed -n 's/.*detector: exit .* hb_withheld=\([0-9]*\) .*/\1/p' "$TMP/F.det")
    nso=$(sed -n 's/.*heartbeat withheld: no station open for \([0-9]*\) ms.*/\1/p' "$TMP/F.det" | head -1)
    want=$(( (${wh:-0} + 1) * 50 )); d=$(( ${g%.*} - want )); [ $d -lt 0 ] && d=$(( -d ))
    if [ -n "$g" ] && [ "${g%.*}" -ge 250 ] && [ "${wh:-0}" -ge 4 ] && [ $d -le 100 ] \
       && [ "${nso:-0}" -ge 2000 ] && [ "$nso" -le 2150 ] && grep -q 'heartbeat resumed' "$TMP/F.det"; then
        ok "F: heartbeats withheld $nso ms after the last station closed, for $wh periods: the asset saw a $g ms gap (>= 250, its watchdog trips), resumed after the reopen"
    else bad "F: heartbeat gap ${g:-?} ms, hb_withheld=${wh:-?} (want gap >= 250 and within 100 ms of (withheld + 1) x 50 = $want), withheld after ${nso:-?} ms (want 2000..2150), resumed"
         grep heartbeat "$TMP/F.det" | sed 's/^/       /'; fi
}

# --------------------------------------------------------------------------------------------
# Section 3: asset controllers (Task 5). One asset_ctl per asset= entry of line.conf (FIFO 65, each its own uid),
# the detector (-a every asset) on the stop fixture's stations, a qs/statusd listener (qs_probe)
# that prints one block of per-asset summaries per phase (SIGUSR1 marks):
#   1 quiet: heartbeats flow, every asset in its normal state, no watchdog trip, status at 10 Hz
#   2 detector frozen (SIGSTOP, a wedged detector: no heartbeats) 25 s: every asset trips its
#     watchdog within 250 ms of the last heartbeat -> protection_degraded; trains brake to 25 km/h
#     (never accelerating) and hold it
#   3 detector resumed (SIGCONT): the watchdogs recover, every asset back to its normal state
#   4 stop fixture replayed: decision level 2 -> every asset records t_cmd - t_decision (d2c_us)
#     and reaches its safe state; one asset (QS_KILL_ASSET) is SIGKILLed 2 s after the decision
#     and restarted: it resumes from its shared-memory snapshot (resumed=1, same t_cmd, where it
#     was, still braking, no position jump) and reaches its safe state. Meanwhile a QS_PC_RESET
#     (root) while the event is on is refused (reset_refused, the asset stays in its safe state),
#     and so is a forced one (value 1, root): force overrides only a lost detector (H2a)
#   5 after the detector closes the decided event (its event_end, not the earlier no-consensus
#     event's): QS_PC_RESET (root) returns every asset to normal; a QS_PC_DECISION 2 and a QS_PC_RESET
#     from the writer uid are dropped by the asset's per-pulse sender check (pulse_dropped with that
#     euid, the asset unchanged). That check is H1's enforcement: QNX 8.0's name_open sends the
#     server no _IO_CONNECT, so the writer uid (holding PROCMGR_AID_CONNECTION) does connect
#     (security-review KL-10, ruling (a)); a refusal at name_open, on a system that sends one, also
#     passes, and
#     so is a DECISION 2 sent as the service uid on a connection opened while still root (qs_probe
#     --connect-first): the receiver judges the uid at send time, not at connect time
#   6 station_rm SIGKILLed while idle: the assets are still fed 1.5 s later, and protection_degraded
#     4.5 s later (the detector withholds heartbeats after 2 s with no station open, run 3 L-b)
# --------------------------------------------------------------------------------------------
avar() { echo "$1" | sed 's/[^A-Za-z0-9_]/_/g'; }                 # asset id -> shell variable suffix
blk() { sed -n "/^mark n=$1\$/,/^end n=$1\$/p" "$S3STAT"; }      # blk <n>: that block of the listener
af() { # af <block> <asset> <field>
    blk "$1" | grep "^asset id=$2 " | head -1 | sed -n "s/.* $3=\([^ ]*\).*/\1/p"
}
s3_mark() { kill -USR1 "$S3L" 2>/dev/null; sleep 1; }
pos_m() { # pos_m <log line>: its pos_km=K.KKK -> metres (integer)
    echo "$1" | sed -n 's/.* pos_km=\([0-9]*\)\.\([0-9][0-9][0-9]\).*/\1\2/p' | sed 's/^0*\([0-9]\)/\1/'
}
is_normal() { case $1 in running|in_service|normal) return 0 ;; esac; return 1; }
is_safe() { case $1 in stopped|parked|held) return 0 ;; esac; return 1; }
asset_uid() { # asset_uid <id>: 1010 + its index in line.conf (procs.conf gives each asset its own uid)
    k=0
    for x in $(sed -n 's/^asset=\([^,]*\),.*/\1/p' "$LINE"); do [ "$x" = "$1" ] && break; k=$((k + 1)); done
    echo $((1010 + k))
}
start_asset() { # start_asset <id> <log> [--fresh]
    "$BIN/asset_ctl" --id "$1" --line "$LINE" -U "$(asset_uid "$1")" -v $3 >"$2" 2>&1 &
    eval "APID_$(avar "$1")=$!"; bg $!
}

section3() {
    WUID=${QS_WRITER_UID:-1001}
    EV=${QS_STOP_EVENT:-hero-ridgecrest-38457511}
    LINE=${QS_LINE:-$QS/line.conf}
    echo "== section 3: asset controllers (line $LINE, stop fixture $EV) =="
    [ -x "$BIN/asset_ctl" ] || { bad "$BIN/asset_ctl missing"; return; }
    [ -f "$LINE" ] || { bad "$LINE missing (deploy-target.sh copies target/conf/line.conf)"; return; }
    [ -d "$CORPUS/$EV" ] || { bad "corpus event $CORPUS/$EV missing"; return; }
    ASSETS=$(sed -n 's/^asset=\([^,]*\),.*/\1/p' "$LINE")
    NAS3=$(echo $ASSETS | wc -w)
    TRAINS=$(sed -n 's/^asset=\([^,]*\),train.*/\1/p' "$LINE")
    [ -n "$ASSETS" ] && [ -n "$TRAINS" ] || { bad "no assets / trains in $LINE"; return; }
    T1=""; last=""
    for t in $TRAINS; do [ -n "$T1" ] || T1=$t; last=$t; done
    VICTIM=${QS_KILL_ASSET:-$last}
    ALIST=$(echo $ASSETS | tr ' ' ',')
    CONF=$TMP/settings.conf
    write_conf "$CONF"
    STS=$(event_stations "$CORPUS/$EV") || { bad "cannot read $CORPUS/$EV"; return; }
    S3STAT=$TMP/s3.stat
    echo "  assets: $ASSETS (trains: $TRAINS; killed mid-event: $VICTIM)"

    "$BIN/station_rm" -u "$WUID" $STS >"$TMP/s3.rm" 2>&1 & rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "station_rm did not attach $id"; return; }; done
    "$BIN/qs_probe" listen qs/statusd 600 >"$S3STAT" 2>&1 & S3L=$!; bg $S3L
    sleep 1
    for a in $ASSETS; do start_asset "$a" "$TMP/s3.$a.log" --fresh; done   # no snapshot from an earlier run
    sleep 1
    for a in $ASSETS; do
        eval "p=\$APID_$(avar "$a")"
        u=$(asset_uid "$a")
        if kill -0 "$p" 2>/dev/null && grep -q "asset: start id=$a .*prio=65 sched=FIFO.* uid=$u gid=$u " "$TMP/s3.$a.log"; then
            ok "asset_ctl $a up at SCHED_FIFO 65 as its own uid $u ($(grep "asset: start id=$a " "$TMP/s3.$a.log" | head -1 | sed -n 's/.* \(kind=[a-z]*\) .* \(state=[a-z_]*\) .*/\1 \2/p'))"
        else bad "asset_ctl $a not up / not FIFO 65 / not uid $u"; sed 's/^/       /' "$TMP/s3.$a.log"; fi
    done
    "$BIN/detector" -c "$CONF" -w "$WUID" -a "$ALIST" $STS >"$TMP/s3.det" 2>&1 & DET=$!; bg $DET
    sleep 4

    # ---- 1: quiet
    s3_mark
    for a in $ASSETS; do
        st=$(af 1 "$a" state); n=$(af 1 "$a" n); wt=$(af 1 "$a" wd_trips)
        # the first ~1 s (before the detector's link thread opened the asset) may trip and recover
        if is_normal "$st" && [ "$(af 1 "$a" wd)" = 0 ] && [ "${n:-0}" -ge 20 ]; then
            ok "1: $a $st, wd=0, $n statuses in ~5 s (startup wd_trips=$wt)"
        else bad "1: $a state=$st wd=$(af 1 "$a" wd) n=$n"; fi
    done

    # ---- 2: detector frozen
    kill -STOP $DET
    sleep 25
    s3_mark
    for a in $ASSETS; do
        st=$(af 2 "$a" state); age=$(af 2 "$a" wd_age_ms)
        if [ "$st" = protection_degraded ] && [ "$(af 2 "$a" wd_trips)" -ge 1 ] 2>/dev/null && [ "${age:--1}" -ge 200 ] && [ "$age" -le 250 ]; then
            ok "2: $a protection_degraded, watchdog tripped ${age} ms after the last heartbeat (<= 250)"
        else bad "2: $a state=$st wd_trips=$(af 2 "$a" wd_trips) wd_age_ms=$age (want protection_degraded within 250 ms)"; fi
    done
    for t in $TRAINS; do
        v=$(af 2 "$t" speed10)
        if [ "${v:-0}" -ge 245 ] && [ "$v" -le 255 ] && [ "$(af 2 "$t" wd_accel)" = 0 ]; then ok "2: train $t at restricted speed $v/10 km/h, never accelerated while degraded"
        else bad "2: train $t speed10=$v wd_accel=$(af 2 "$t" wd_accel) (want 250 +/- 5, 0)"; fi
    done

    # ---- 3: detector resumed
    kill -CONT $DET
    sleep 3
    s3_mark
    for a in $ASSETS; do
        st=$(af 3 "$a" state)
        if is_normal "$st" && [ "$(af 3 "$a" wd)" = 0 ]; then ok "3: $a recovered ($(af 3 "$a" states))"
        else bad "3: $a state=$st wd=$(af 3 "$a" wd) states=$(af 3 "$a" states)"; fi
    done

    # ---- 4: stop fixture; one asset killed and restarted mid-event
    "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 60 --uid "$WUID" >"$TMP/s3.replay" 2>&1 & rp=$!; bg $rp
    n=0
    while ! grep -q 'detector: decision .*level=2' "$TMP/s3.det" && [ $n -lt 60 ]; do sleep 1; n=$((n + 1)); done
    if grep -q 'detector: decision .*level=2' "$TMP/s3.det"; then ok "4: detector decided level 2 ($(grep 'detector: decision .*level=2' "$TMP/s3.det" | head -1 | sed 's/.*\(decision_to_cmd_us=[0-9]*\).*/\1/'))"
    else bad "4: no level-2 decision"; fi
    sleep 2
    eval "vp=\$APID_$(avar "$VICTIM")"
    kill -KILL "$vp" 2>/dev/null; wait "$vp" 2>/dev/null
    start_asset "$VICTIM" "$TMP/s3.$VICTIM.2.log"
    # a root QS_PC_RESET while the event is on is refused (another asset than the victim)
    RA=""; for a in $ASSETS; do [ -n "$RA" ] || [ "$a" = "$VICTIM" ] || RA=$a; done
    sleep 1
    "$BIN/qs_probe" pulse "qs/asset/$RA" 8 0 >"$TMP/s3.reset4" 2>&1
    sleep 1
    if grep -q "reset_refused id=$RA reason=RESET_REFUSED_EVENT_ACTIVE" "$TMP/s3.$RA.log" && ! grep -q "asset: reset id=$RA " "$TMP/s3.$RA.log"; then
        ok "4: QS_PC_RESET (root) during the event refused by $RA (RESET_REFUSED_EVENT_ACTIVE)"
    else bad "4: reset during the event not refused by $RA"; grep -E "reset|pulse" "$TMP/s3.$RA.log" | sed 's/^/       /'; fi
    # H2a: a FORCED reset (root, value 1) overrides only a lost detector; with the event on it is refused too
    "$BIN/qs_probe" pulse "qs/asset/$RA" 8 1 >"$TMP/s3.force4" 2>&1
    sleep 1
    if grep -q "reset_refused id=$RA reason=RESET_REFUSED_EVENT_ACTIVE force=1" "$TMP/s3.$RA.log" && ! grep -q "asset: reset_forced id=$RA " "$TMP/s3.$RA.log"; then
        ok "4: forced QS_PC_RESET (root) during the event refused by $RA (force overrides only a lost detector)"
    else bad "4: forced reset during the event not refused by $RA"; grep -E "reset|pulse" "$TMP/s3.$RA.log" | sed 's/^/       /'; fi
    wait $rp || bad "4: replayer failed"
    n=0                                        # a train restarted at line speed needs 22.2 s to stop
    while ! grep -Eq "asset: state .*state=(stopped|parked|held) " "$TMP/s3.$VICTIM.2.log" && [ $n -lt 40 ]; do sleep 1; n=$((n + 1)); done
    sleep 1
    s3_mark
    for a in $ASSETS; do
        st=$(af 4 "$a" state); d2c=$(af 4 "$a" d2c_us); sn=$(af 4 "$a" safe_n)
        if [ "${d2c:--1}" -ge 0 ] && [ "$d2c" -lt 50000 ]; then ok "4: $a t_cmd - t_decision = $d2c us"
        else bad "4: $a d2c_us=$d2c (want recorded, >= 0 and < 50 ms)"; fi
        if is_safe "$st" && [ "${sn:-0}" -ge 1 ]; then ok "4: $a reached its safe state $st (t_safe - t_cmd $(af 4 "$a" safe_ms) ms; $(af 4 "$a" states))"
        else bad "4: $a state=$st safe_n=$sn states=$(af 4 "$a" states)"; fi
    done
    V1=$TMP/s3.$VICTIM.log; V2=$TMP/s3.$VICTIM.2.log
    cmd1=$(grep "asset: state id=$VICTIM .* level=2 " "$V1" | head -1)        # the decision, before the kill
    res=$(grep "asset: resume id=$VICTIM " "$V2" | head -1)
    tc1=$(echo "$cmd1" | sed -n 's/.* t_cmd=\([0-9]*\) .*/\1/p'); tc2=$(echo "$res" | sed -n 's/.* t_cmd=\([0-9]*\) .*/\1/p')
    if grep -q "asset: start id=$VICTIM .*resumed=1 " "$V2" && [ -n "$tc1" ] && [ "$tc1" = "$tc2" ] && echo "$res" | grep -q " level=2 "; then
        ok "4: $VICTIM restarted from its snapshot ($(echo "$res" | sed 's/.*\(age_ms=[0-9.]*\).*\(state=[a-z_]*\).*\(speed_kmh=[0-9.]*\).*/\1 \2 \3/'), same t_cmd, level 2)"
    else bad "4: $VICTIM did not resume from its snapshot"; sed 's/^/       /' "$V2"; fi
    if grep -q "asset: start id=$VICTIM kind=train" "$V2"; then           # a train: no position jump
        p1=$(pos_m "$cmd1"); p2=$(pos_m "$res"); d=$(( ${p2:-0} - ${p1:-0} )); [ $d -lt 0 ] && d=$(( -d ))
        if [ -n "$p1" ] && [ -n "$p2" ] && [ $d -le 250 ]; then ok "4: $VICTIM resumed ${d} m from where it started braking (<= 247 m stop distance)"
        else bad "4: $VICTIM position jumped: ${p1:-?} m at the decision, ${p2:-?} m on resume"; fi
    fi
    grep -Eq "state=(stopped|parked|held) " "$V2" && ok "4: $VICTIM reached its safe state after the restart" \
        || bad "4: restarted $VICTIM never reached its safe state"

    # ---- 5: reset after the event closed; non-root pulses dropped
    # wait for the DECIDED event's end: Ridgecrest first opens a pre-origin event that closes at level 0
    # (no consensus) before the decision, and a reset sent while the decided one is still open is refused
    DEV3=$(sed -n 's/.*detector: decision ev=\([0-9]*\) level=2 .*/\1/p' "$TMP/s3.det" | head -1)
    n=0
    while ! grep -q "kind=event_end ev=${DEV3:-none} " "$TMP/s3.det" && [ $n -lt 60 ]; do sleep 1; n=$((n + 1)); done
    grep -q "kind=event_end ev=${DEV3:-none} " "$TMP/s3.det" && ok "5: detector closed the decided event (ev $DEV3)" \
        || bad "5: the decided event (ev ${DEV3:-?}) never closed"
    sleep 1
    "$BIN/qs_probe" pulse "qs/asset/$T1" 8 0 "$WUID" >"$TMP/s3.uid" 2>&1        # RESET as the writer uid: refused
    sleep 1
    eval "t1p=\$APID_$(avar "$T1")"
    T1LOG=$TMP/s3.$T1.log
    t1safe=0; is_safe "$(grep 'asset: state' "$T1LOG" | tail -1 | sed -n 's/.* state=\([a-z_]*\) .*/\1/p')" && t1safe=1
    # H1 (ruling (a), KL-10): the asset's per-pulse sender check (ConnectClientInfo at every pulse, the
    # uid at send time) is the enforcement. On QNX 8.0 name_open sends the server no _IO_CONNECT (checked on
    # the target: a name_attach server gets no message at all), so the writer uid connects and its pulse
    # must reach T1 and be dropped. A refusal at name_open (a system that sends _IO_CONNECT) also passes.
    if grep -q "pulse sent name=qs/asset/$T1 code=8 value=0 euid=$WUID" "$TMP/s3.uid" \
       && grep -q "asset: pulse_dropped id=$T1 code=8 value=0 euid=$WUID " "$T1LOG" && ! grep -q "asset: reset id=$T1 " "$T1LOG" && [ $t1safe = 1 ]; then
        ok "5: QS_PC_RESET from uid $WUID dropped by $T1's per-pulse sender check (pulse_dropped euid=$WUID; H1, KL-10); $T1 still safe"
    elif grep -q "FAIL name_open qs/asset/$T1" "$TMP/s3.uid" && ! grep -q "asset: reset id=$T1 " "$T1LOG" && [ $t1safe = 1 ]; then
        ok "5: uid $WUID cannot even connect to qs/asset/$T1 (name_open refused: $(sed -n 's/.*: //p' "$TMP/s3.uid" | head -1)); $T1 still safe"
    else bad "5: non-root reset not refused"; sed 's/^/       /' "$TMP/s3.uid"; grep -E "reset|pulse_dropped" "$T1LOG" | sed 's/^/       /'; fi
    for a in $ASSETS; do "$BIN/qs_probe" pulse "qs/asset/$a" 8 0 >/dev/null 2>&1; done
    "$BIN/qs_probe" pulse "qs/asset/$T1" 2 2 "$WUID" >>"$TMP/s3.uid" 2>&1        # DECISION 2 as non-root: dropped
    # connected as root, then setuid(the service uid) before sending: judged by the uid at send time, so dropped
    "$BIN/qs_probe" pulse "qs/asset/$T1" 2 2 "${QS_SERVICE_UID:-1002}" --connect-first >"$TMP/s3.cf" 2>&1
    sleep 2
    s3_mark
    for a in $ASSETS; do
        st=$(af 5 "$a" state)
        if is_normal "$st" && [ "$(af 5 "$a" level)" = 0 ]; then ok "5: $a reset to $st (level 0)"
        else bad "5: $a state=$st level=$(af 5 "$a" level) after QS_PC_RESET"; grep -E "reset" "$TMP/s3.$a.log" "$TMP/s3.$a.2.log" 2>/dev/null | tail -3 | sed 's/^/       /'; fi
    done
    if grep -q "asset: pulse_dropped id=$T1 code=2 value=2 euid=$WUID " "$T1LOG" && is_normal "$(af 5 "$T1" state)"; then
        ok "5: QS_PC_DECISION 2 from uid $WUID dropped by $T1's per-pulse sender check ($T1 kept running)"
    elif [ "$(grep -c "FAIL name_open qs/asset/$T1" "$TMP/s3.uid")" -ge 2 ] && is_normal "$(af 5 "$T1" state)"; then
        ok "5: QS_PC_DECISION 2 from uid $WUID refused at name_open too ($T1 kept running)"
    else bad "5: non-root DECISION not refused"; fi
    if grep -q "connected_as=0" "$TMP/s3.cf" && grep -q "pulse_dropped id=$T1 code=2 .*euid=${QS_SERVICE_UID:-1002}" "$TMP/s3.$T1.log" \
        && is_normal "$(af 5 "$T1" state)"; then
        ok "5: DECISION on a connection opened as root, sent after setuid(${QS_SERVICE_UID:-1002}): dropped as euid ${QS_SERVICE_UID:-1002} (ConnectClientInfo reads the uid at send time)"
    else bad "5: connect-as-root-then-setuid DECISION not judged by the sender's current uid: $(cat "$TMP/s3.cf")"
        grep "pulse_dropped" "$TMP/s3.$T1.log" | sed 's/^/       /'; fi

    # ---- 6: station_rm dies while idle: after 2 s with no station open the detector withholds its
    # heartbeats (run 3, L-b), so every asset goes protection_degraded (watchdog), none stays normal
    kill -KILL $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    "$BIN/qs_probe" sleep-ms 1500
    s3_mark                                          # block 6 ends 1.5 s after the kill: still fed (2 s grace)
    sleep 2                                          # block 7 ends ~4.5 s after the kill
    s3_mark                                          # S2 L1: closes block 7 (without it block 7 is never printed)
    n6=0; n7=0
    for a in $ASSETS; do
        [ "$(af 6 "$a" wd)" = 0 ] && n6=$((n6 + 1))
        [ "$(af 7 "$a" wd)" = 1 ] && case $(af 7 "$a" state) in *degraded*) n7=$((n7 + 1)) ;; esac
    done
    [ "$n6" = "$NAS3" ] && ok "6: 1.5 s after station_rm died every asset is still fed (the detector waits 2 s)" \
        || bad "6: only $n6 of $NAS3 assets fed 1.5 s after station_rm died"
    if [ "$n7" = "$NAS3" ] && grep -q 'heartbeat withheld: no station open' "$TMP/s3.det"; then
        ok "6: by 4.5 s every asset is protection_degraded (heartbeats withheld: no station open)"
    else bad "6: $n7 of $NAS3 assets degraded 4.5 s after station_rm died"; grep 'heartbeat' "$TMP/s3.det" | sed 's/^/       /'; fi

    for a in $ASSETS; do eval "p=\$APID_$(avar "$a")"; kill -TERM "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
    kill -TERM $DET 2>/dev/null; wait $DET
    kill $S3L 2>/dev/null; wait $S3L 2>/dev/null
    kill $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    for a in $ASSETS; do grep -h 'asset: exit' "$TMP/s3.$a.log" "$TMP/s3.$a.2.log" 2>/dev/null | sed 's/^/       /'; done
    grep -E 'detector: (decision|heartbeat|exit)' "$TMP/s3.det" | sed 's/^/       /'
}

# --------------------------------------------------------------------------------------------
# Section 4: statusd over TCP (127.0.0.1:$QS_STATUSD_PORT; authenticated clients: qs_probe tcp, the
# challenge-response of docs/statusd-protocol.md; raw unauthenticated lines: qs_probe raw, a netcat
# stand-in built with the app, since the QNX 8.0 image ships no nc)
#   - refuses to start with the .env.example token; starts with a random 40-char one as uid $SUID
#   - the first line is a challenge (32 hex + boot_id); an answer with the right HMAC gets ok and a
#     server_proof the client verifies; a wrong MAC, the old raw {"auth":token} and a command first
#     get E_AUTH and the connection is closed; no answer within 2 s -> closed; a pre-auth line over
#     300 bytes -> E_SIZE; a wrong answer's E_AUTH comes 1 s late on that connection only (L1, N2)
#   - 4 unauthenticated squatters cannot lock a real client out (the oldest is evicted)
#   - with 4 authenticated clients connected, a 5th gets E_BUSY and is closed
#   - settings live in $QS/run/settings.conf (run/ owned by the service uid, 0750; deploy-target.sh
#     creates it); the deployed file is saved before and restored after the section
#   - settings over TCP: reply ok, settings.conf rewritten, `settings` line with settings_rev 1
#     after the detector's QS_DN_SETTINGS
#   - replay over TCP: forwarded to qs/supervisor (absent before Task 7: E_BUSY "no supervisor",
#     then the replayer is started by hand); the stream carries decision level 2, one asset
#     line with t_cmd per asset, a final budget, the event and replay end in that order
#   - `reset force` over TCP: E_ARG "force reset is target-local (qsctl)" (H2a); mmi_stop 12: E_ARG (H2b)
#   - qsctl reset as root: ok
# --------------------------------------------------------------------------------------------
section4() {
    WUID=${QS_WRITER_UID:-1001}
    SUID=${QS_SERVICE_UID:-1002}
    PORT=${QS_STATUSD_PORT:-5544}
    EV=${QS_STOP_EVENT:-hero-ridgecrest-38457511}
    LINE=${QS_LINE:-$QS/line.conf}
    echo "== section 4: statusd over TCP (port $PORT, service uid $SUID, replay $EV) =="
    for b in statusd qsctl detector asset_ctl station_rm replayer qs_probe; do
        [ -x "$BIN/$b" ] || { bad "$BIN/$b missing"; return; }
    done
    [ -f "$CORPUS/$EV/event.conf" ] || echo "  note: $CORPUS/$EV/event.conf missing (budget wave_s/warning_s null)"
    S4=$TMP/s4; mkdir -p "$S4"
    ASSETS=$(sed -n 's/^asset=\([^,]*\),.*/\1/p' "$LINE")
    NAS=$(echo $ASSETS | wc -w)
    ALIST=$(echo $ASSETS | tr ' ' ',')
    RUN=$QS/run
    CONF=$RUN/settings.conf
    if [ ! -d "$RUN" ] || [ "$(ls -ld "$RUN" | awk '{print $1}')" != "drwxr-x---" ]; then
        bad "$RUN missing or not mode 0750 (run deploy-target.sh)"; ls -ld "$RUN" 2>&1 | sed 's/^/       /'; return
    fi
    # never chown/chmod/rm -rf a path inside run/ (the service uid controls it). With run/ taken back
    # to root (s4_run_root), rename the deployed file out to root-owned $QS, build the test file
    # there and rename it in, then hand run/ back; s4_restore (also from the EXIT trap) undoes it.
    if [ -d "$CONF" ] && [ ! -L "$CONF" ]; then bad "$CONF is a directory: remove it by hand"; return; fi
    s4_run_root
    S4_CONF=$CONF
    S4_SAVED=$QS/.s4-saved.$$
    if [ -f "$CONF" ] && [ ! -L "$CONF" ]; then mv -f "$CONF" "$S4_SAVED"; else rm -f "$CONF"; fi
    ( umask 077; write_conf "$QS/.s4-new.$$" )
    chown "$SUID:${QS_SERVICE_GID:-1002}" "$QS/.s4-new.$$"; chmod 640 "$QS/.s4-new.$$"
    mv -f "$QS/.s4-new.$$" "$CONF"
    s4_run_back
    STS=$(event_stations "$CORPUS/$EV") || { bad "cannot read $CORPUS/$EV"; return; }

    # ---- token rules
    echo "QS_TOKEN=replace-with-at-least-32-random-characters" >"$S4/example.env"
    if "$BIN/statusd" -e "$S4/example.env" -l "$LINE" -c "$CONF" -P "$PORT" >"$S4/ex.log" 2>&1; then
        bad "statusd started with the .env.example token"
    else grep -q "refusing to start" "$S4/ex.log" && ok "statusd refuses the .env.example token" || bad "no refusal message"; fi
    TOKEN=$(od -An -tx1 -N20 /dev/urandom | tr -d ' \n')
    ( umask 077; echo "QS_TOKEN=$TOKEN" >"$S4/qs.env" )
    ( umask 077; echo "QS_TOKEN=0000000000000000000000000000000000000000" >"$S4/wrong.env" )
    TCP="$BIN/qs_probe tcp 127.0.0.1 $PORT"      # + <env> <seconds> [--bad-mac | --raw-token]
    RAW="$BIN/qs_probe raw 127.0.0.1 $PORT"      # + <seconds>: no auth; stdin -> socket, socket -> stdout

    "$BIN/station_rm" -u "$WUID" $STS >"$S4/rm.log" 2>&1 & rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "station_rm did not attach $id"; return; }; done
    S4A=""                                                    # its assets: stopped at the end (they hold qs/asset/<id>)
    for a in $ASSETS; do
        "$BIN/asset_ctl" --id "$a" --line "$LINE" --fresh -u "$SUID" -U "$(asset_uid "$a")" >"$S4/$a.log" 2>&1 & bg $!; S4A="$S4A $!"
    done
    "$BIN/statusd" -u "$SUID" -g "${QS_SERVICE_GID:-1002}" -r "$WUID" -e "$S4/qs.env" -l "$LINE" -c "$CONF" -C "$CORPUS" -P "$PORT" -v >"$S4/sd.log" 2>&1 & SD=$!; bg $SD
    wait_dev /dev/name/local/qs/statusd || { bad "statusd did not attach qs/statusd"; sed 's/^/       /' "$S4/sd.log"; return; }
    "$BIN/detector" -c "$CONF" -w "$WUID" -a "$ALIST" -u "$SUID" $STS >"$S4/det.log" 2>&1 & DET=$!; bg $DET
    sleep 3
    grep -q "statusd: start .*sched=FIFO uid=$SUID gid=${QS_SERVICE_GID:-1002} " "$S4/sd.log" && ok "statusd up (FIFO, uid $SUID, gid ${QS_SERVICE_GID:-1002})" \
        || { bad "statusd not up as uid $SUID"; sed 's/^/       /' "$S4/sd.log"; }
    grep -q "$TOKEN" "$S4/sd.log" && bad "statusd logged the token" || ok "token not in statusd's log"

    # ---- auth (challenge-response, M2)
    $TCP "$S4/qs.env" 0 >"$S4/good" 2>&1
    head -1 "$S4/good" | grep -Eq '^\{"challenge":"[0-9a-f]{32}","boot_id":"[0-9a-f]{16}"\}$' \
        && ok "first line from statusd is the challenge: $(head -1 "$S4/good")" || { bad "no challenge line"; head -2 "$S4/good"; }
    grep -q '"type":"reply".*"ok":true.*"server_proof":"[0-9a-f]\{64\}"' "$S4/good" && grep -q 'qs_probe: server_proof ok' "$S4/good" \
        && ok "right HMAC answer: ok, and statusd's server_proof verifies" || { bad "challenge-response auth failed"; sed 's/^/       /' "$S4/good"; }
    grep -q "$TOKEN" "$S4/good" && bad "the token crossed the socket" || ok "the token never crossed the socket"
    echo '{"cmd":"stop","args":[]}' | $RAW 2 >"$S4/unauth" 2>&1
    grep -q '"error":"E_AUTH"' "$S4/unauth" && ! grep -q '"type":"hello"' "$S4/unauth" \
        && ok "unauthenticated command: E_AUTH, nothing else sent" || { bad "unauthenticated command not refused"; cat "$S4/unauth"; }
    $TCP "$S4/wrong.env" 2 >"$S4/wrong" 2>&1
    [ "$(grep -c '"type":"reply"' "$S4/wrong")" = 1 ] && grep -q E_AUTH "$S4/wrong" && ! grep -q '"type":"hello"' "$S4/wrong" \
        && ok "wrong token (its HMAC): one E_AUTH reply, closed" || { bad "wrong token not refused"; cat "$S4/wrong"; }
    $TCP "$S4/qs.env" 2 --raw-token >"$S4/raw" 2>&1
    grep -q E_AUTH "$S4/raw" && ! grep -q '"type":"hello"' "$S4/raw" \
        && ok "the old raw {\"auth\":token} line: E_AUTH (the token alone no longer authenticates)" || { bad "raw token accepted"; cat "$S4/raw"; }
    $TCP "$S4/qs.env" 2 --bad-mac >"$S4/badmac" 2>&1
    grep -q E_AUTH "$S4/badmac" && ok "a MAC one character off: E_AUTH" || { bad "bad MAC accepted"; cat "$S4/badmac"; }
    # L1 / N2: a wrong answer's E_AUTH comes 1 s late, on that connection only
    rms=$(sed -n 's/^qs_probe: reply after \([0-9]*\) ms$/\1/p' "$S4/badmac")
    [ "${rms:-0}" -ge 900 ] && ok "a wrong answer's E_AUTH held ${rms} ms, then closed" || bad "wrong answer not delayed (${rms:-?} ms)"
    $TCP "$S4/wrong.env" 2 >"$S4/w2" 2>&1 &             # a failing client in flight ...
    W2=$!; bg $W2
    $TCP "$S4/qs.env" 0 >"$S4/clear" 2>&1                # ... does not hold a good one
    ms=$(sed -n 's/^qs_probe: challenge after \([0-9]*\) ms$/\1/p' "$S4/clear"); rms=$(sed -n 's/^qs_probe: reply after \([0-9]*\) ms$/\1/p' "$S4/clear")
    grep -q 'qs_probe: server_proof ok' "$S4/clear" && [ "${ms:-9999}" -lt 500 ] && [ "${rms:-9999}" -lt 500 ] \
        && ok "a good client next to a failing one: challenge after $ms ms, reply after $rms ms (no per-address hold)" \
        || { bad "good client delayed: challenge ${ms:-?} ms reply ${rms:-?} ms"; cat "$S4/clear"; }
    wait $W2 2>/dev/null
    $RAW 4 </dev/null >"$S4/slow" 2>&1                 # never answers: closed at ~2 s
    cms=$(sed -n 's/^qs_probe: raw: peer closed after \([0-9]*\) ms$/\1/p' "$S4/slow")
    grep -q 'auth timeout' "$S4/slow" && [ "${cms:-0}" -ge 1900 ] && [ "$cms" -le 3000 ] \
        && ok "no answer within 2 s: E_AUTH auth timeout, closed after $cms ms" || { bad "auth deadline not enforced"; sed 's/^/       /' "$S4/slow"; }
    LONG=$(printf '%0400d' 0)
    echo "{\"auth\":\"$LONG\"}" | $RAW 1 >"$S4/long" 2>&1
    grep -q '"error":"E_SIZE"' "$S4/long" && ok "pre-auth line over 300 bytes: E_SIZE" || { bad "pre-auth line cap"; cat "$S4/long"; }

    # ---- 4 unauthenticated squatters do not lock the bridge out
    for i in 1 2 3 4; do $RAW 3 </dev/null >/dev/null 2>&1 & bg $!; done
    sleep 1
    # (the squatters had a read pass and are >= 250 ms old by now: evictable)
    $TCP "$S4/qs.env" 1 >"$S4/squat" 2>&1
    grep -q '"type":"hello"' "$S4/squat" && grep -q 'evicted (not authenticated)' "$S4/sd.log" \
        && ok "4 unauthenticated squatters: the oldest evicted, real client admitted" || { bad "squatters locked the client out"; head -3 "$S4/squat"; }
    sleep 2

    # ---- 4 clients + a 5th
    for i in 1 2 3 4; do $TCP "$S4/qs.env" 6 </dev/null >"$S4/c$i" 2>&1 & bg $!; done
    sleep 2
    $TCP "$S4/qs.env" 2 </dev/null >"$S4/c5" 2>&1
    grep -q '"error":"E_BUSY"' "$S4/c5" && ! grep -q '"type":"hello"' "$S4/c5" \
        && ok "5th client: E_BUSY, closed" || { bad "5th client not refused"; cat "$S4/c5"; }
    grep -q '"type":"hello"' "$S4/c1" && grep -q '"type":"settings"' "$S4/c1" \
        && ok "authenticated client: reply ok, hello, settings" || { bad "no hello after auth"; head -3 "$S4/c1"; }
    sleep 5

    # ---- settings over TCP
    { echo '{"cmd":"settings","args":[{"trigger_ratio":5.5}],"req":"s1"}'; sleep 3; } \
        | $TCP "$S4/qs.env" 3 >"$S4/set" 2>&1
    grep -q '"ok":true,"req":"s1"' "$S4/set" && grep -q '"type":"settings".*"trigger_ratio":5.5.*"settings_rev":1' "$S4/set" \
        && grep -q '^trig_ratio=5.5' "$CONF" && ok "settings: ok, settings.conf rewritten, settings line rev 1" \
        || { bad "settings over TCP"; grep -E 'reply|settings' "$S4/set" | head -4; }
    { echo '{"cmd":"settings","args":[{"vote_k":99}],"req":"s2"}'; echo '{"cmd":"validate","args":["validation"],"req":"v1"}'
      echo '{"cmd":"settings","args":[{"mmi_stop":12}],"req":"s3"}'; echo '{"cmd":"reset","args":["force"],"req":"f1"}'; sleep 2; } \
        | $TCP "$S4/qs.env" 2 >"$S4/set2" 2>&1
    grep -q '"error":"E_ARG","req":"s2"' "$S4/set2" && grep -q '"error":"E_CMD","req":"v1"' "$S4/set2" \
        && ok "out-of-range settings E_ARG; validate E_CMD (the bridge's)" || { bad "bad settings / validate not refused"; grep reply "$S4/set2"; }
    grep -q '"error":"E_ARG","req":"s3"' "$S4/set2" && ok "mmi_stop 12 (would disable stops): E_ARG (H2b)" || bad "mmi_stop 12 accepted"
    grep -q '"error":"E_ARG","detail":"force reset is target-local (qsctl)","req":"f1"' "$S4/set2" \
        && ok "reset force over TCP: E_ARG \"force reset is target-local (qsctl)\" (H2a)" || { bad "reset force over TCP not refused"; grep '"f1"' "$S4/set2"; }

    # ---- replay over TCP
    { echo "{\"cmd\":\"replay\",\"args\":[\"$EV\"],\"req\":\"r1\"}"; sleep 50; } \
        | $TCP "$S4/qs.env" 50 >"$S4/replay" 2>&1 & RC=$!; bg $RC
    sleep 2
    if grep -q '"ok":true,"req":"r1"' "$S4/replay"; then ok "replay forwarded to qs/supervisor: ok"
    elif grep -q '"error":"E_BUSY","detail":"no supervisor' "$S4/replay"; then
        ok "replay forwarded: no qs/supervisor yet -> E_BUSY \"no supervisor\"; starting the replayer by hand"
        "$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 40 --uid "$WUID" >"$S4/replayer.log" 2>&1 & bg $!
    else bad "replay over TCP: unexpected reply"; grep reply "$S4/replay"; fi
    n=0
    while ! grep -q '"type":"replay","seq":[0-9]*,"t":"[0-9]*","phase":"end"' "$S4/replay" && [ $n -lt 55 ]; do sleep 1; n=$((n + 1)); done
    grep -q '"type":"decision".*"level":2' "$S4/replay" && ok "stream: decision level 2" || bad "stream: no level-2 decision"
    nas=0
    for a in $ASSETS; do grep -q "\"type\":\"asset\".*\"asset\":\"$a\",\"t_cmd\"" "$S4/replay" && nas=$((nas + 1)); done
    [ $nas = "$NAS" ] && ok "stream: asset line with t_cmd for all $NAS assets" || bad "stream: t_cmd for $nas of $NAS assets"
    # ERE: the image's toybox grep (QNX regcomp) has no BRE \| alternation
    ORDER=$(grep -oE '"type":"(budget|event|replay)","seq":[0-9]*,"t":"[0-9]*",("event_id":"[^"]*","final":true|"id"|"phase":"end")' "$S4/replay" \
        | sed 's/"type":"\([a-z]*\)".*/\1/' | tail -3 | tr '\n' ' ')
    [ "$ORDER" = "budget event replay " ] && ok "stream: final budget -> event -> replay end" || bad "stream order: '$ORDER'"
    grep '"type":"budget".*"final":true' "$S4/replay" | tail -1 | sed 's/^/       /'
    kill $RC 2>/dev/null

    # ---- qsctl
    "$BIN/qsctl" reset >"$S4/qsctl" 2>&1 && grep -q '^ok' "$S4/qsctl" && ok "qsctl reset (root): $(cat "$S4/qsctl")" \
        || { bad "qsctl reset"; cat "$S4/qsctl"; }
    "$BIN/qsctl" replay "../etc" >"$S4/qsctl2" 2>&1; [ $? = 2 ] && grep -q E_ARG "$S4/qsctl2" \
        && ok "qsctl rejects a bad id locally (E_ARG)" || { bad "qsctl bad id"; cat "$S4/qsctl2"; }

    kill -TERM $SD 2>/dev/null; wait $SD 2>/dev/null
    grep -E 'statusd: (exit|refused|client .* (closed|refused|failed|evicted))' "$S4/sd.log" | tail -10 | sed 's/^/       /'
    kill -TERM $DET 2>/dev/null; wait $DET 2>/dev/null
    for p in $S4A; do kill -TERM "$p" 2>/dev/null; wait "$p" 2>/dev/null; done   # else section 5's assets cannot attach their names
    kill $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    s4_restore
}

# --------------------------------------------------------------------------------------------
# Section 5: the supervisor (Task 7). Needs the QuakeStop processes stopped (sh $QS/start.sh stop).
#   - crash loop: a process that exits at once is restarted with growing backoff
#     (100, 200, 400 ... 5000 ms) and a restart_storm is logged at 5 restarts within 30 s
#   - the real $QS/procs.conf: statusd, the assets, station_rm and the detector come up at their
#     procs.conf priorities; drills over qsctl: cpu_hog, flatline_station, kill_asset,
#     kill_forecaster and all pass (the forecaster is installed and no longer optional since
#     Task 8b; a supervisor log saying it is not installed is a failure). Every end detail, cut to the console's 63 chars,
#     still starts with the numbers (level, dt, n/N safe, restart counts)
#   - telemetry under the hog (docs/priorities.md): during cpu_hog's hog window asset lines keep
#     arriving on the statusd TCP stream and no asset shows offline; io-sock/io-pkt and sshd
#     priorities are logged from pidin (warning if <= 15)
#   - stop-path thread priorities (docs/priorities.md): 5 s into cpu_hog's hog, every thread of the
#     supervisor, detector, station_rm, every asset_ctl and the replayer is at FIFO >= 64 (pidin)
#   - prompt reaping: the all drill's SIGKILLed asset (under the FIFO 15 hog) restarts and resumes from a
#     snapshot <= 1 s old (the resume limit is 2 s); then, under a non-root FIFO 63 spinner on every CPU
#     (case H's load), every stop-path thread is still >= 64, the first asset, SIGKILLed, is reaped and
#     resumes the same way, and 2 s after the kill its watchdog is not left tripped (heartbeats back)
#   - SIGTERM: the children stop in reverse order, nothing is left running
# --------------------------------------------------------------------------------------------
s5_wait_log() { # s5_wait_log <pattern> <file> <seconds>
    n=0
    while ! grep -q "$1" "$2" 2>/dev/null && [ $n -lt "$3" ]; do sleep 1; n=$((n + 1)); done
    grep -q "$1" "$2" 2>/dev/null
}
s5_running() { [ -n "$(slay -p "$1" 2>/dev/null)" ]; }   # slay -p prints pids, never signals
s5_drill() { # s5_drill <name> <expect: pass|fail-noforecaster>
    "$BIN/qsctl" drill "$1" >"$S5/q.$1" 2>&1
    if ! grep -q '^ok' "$S5/q.$1"; then bad "qsctl drill $1: $(cat "$S5/q.$1")"; return; fi
    if ! s5_wait_log "drill end name=$1 " "$S5/sup.log" 400; then bad "drill $1: no end within 400 s"; return; fi
    line=$(grep "drill end name=$1 " "$S5/sup.log" | tail -1 | sed 's/.*drill end //')
    start=$(grep "drill start name=$1 " "$S5/sup.log" | tail -1 | sed 's/.*drill start //')
    case "$2:$line" in
        pass:*result=pass*) ok "drill $1: $line ($start)" ;;
        fail-noforecaster:*result=fail*"no forecaster"*) known "drill $1 without a forecaster (Task 8b): $line" ;;
        *) bad "drill $1: $line ($start)" ;;
    esac
    # what the console gets: the detail cut to qs_drill_status_t's 63 chars, numbers first
    D63=$(echo "$line" | sed 's/.*detail=//' | cut -c1-63)
    case "$1:$D63" in
        kill_forecaster:"no forecaster") ;;        # no run: nothing to measure
        *) echo "$D63" | grep -Eq '^level [0-9]=[0-9], dt [-+][0-9]+\.[0-9] ms, [0-9]+/[0-9]+ safe' \
               && ok "drill $1 detail (63 chars) carries the numbers: $D63" || bad "drill $1 detail numbers: '$D63'" ;;
    esac
    case "$1" in
        kill_asset|all) echo "$D63" | grep -q "rst .*$KA=[1-9]" && ok "drill $1: $KA restarted (in the 63 chars)" \
                            || bad "drill $1: no '$KA=<n>' restart count in '$D63'" ;;
    esac
}
section5() {
    echo "== section 5: supervisor (backoff, restart_storm, drills, reverse-order stop) =="
    for b in supervisor qs_hog qsctl statusd detector asset_ctl station_rm replayer; do
        [ -x "$BIN/$b" ] || { bad "$BIN/$b missing"; return; }
    done
    if s5_running supervisor; then bad "a supervisor is running: sh $QS/start.sh stop first"; return; fi
    # a leftover QuakeStop process (an earlier section's, or a hand-started one) holds its qs/... name or
    # station device, and the supervisor's copy then crash-loops on name_attach / resmgr_attach
    left=""
    for b in statusd detector station_rm asset_ctl replayer forecaster qs_hog; do s5_running $b && left="$left $b"; done
    if [ -n "$left" ]; then bad "QuakeStop processes still running before section 5:$left (an earlier section leaked them)"; return; fi
    S5=$TMP/s5; mkdir -p "$S5"

    # ---- crash loop: qs_hog with a bad argument exits 1 at once
    ( umask 022; printf 'boot_event=none\nproc name=crasher role=other path=%s prio=10 uid=0 args=-t 0\n' "$BIN/qs_hog" >"$S5/crash.conf" )
    "$BIN/supervisor" -c "$S5/crash.conf" >"$S5/crash.log" 2>&1 & SUP=$!; bg $SUP
    s5_wait_log "died name=crasher .*streak=10" "$S5/crash.log" 30
    kill -TERM $SUP 2>/dev/null; wait $SUP 2>/dev/null
    deaths=$(grep -c "died name=crasher" "$S5/crash.log")
    BO=$(grep "died name=crasher" "$S5/crash.log" | sed -n 's/.*restart_in_ms=\([0-9]*\).*/\1/p' | head -10 | tr '\n' ' ')
    [ "$deaths" -ge 10 ] && [ "$BO" = "100 200 400 800 1600 3200 5000 5000 5000 5000 " ] \
        && ok "crash loop: $deaths deaths, backoff ms $BO" || { bad "crash loop: $deaths deaths, backoff ms '$BO'"; tail -5 "$S5/crash.log" | sed 's/^/       /'; }
    grep -q "restart_storm name=crasher restarts_30s=5" "$S5/crash.log" && ok "restart_storm at 5 restarts in 30 s: $(grep -m1 'restart_storm name=crasher' "$S5/crash.log" | sed 's/.*restart_storm/restart_storm/')" \
        || bad "no restart_storm line"

    # ---- the real table
    [ -f "$QS/procs.conf" ] || { bad "$QS/procs.conf missing (deploy-target.sh)"; return; }
    "$BIN/supervisor" -c "$QS/procs.conf" >"$S5/sup.log" 2>&1 & SUP=$!; bg $SUP
    wait_dev /dev/name/local/qs/supervisor || { bad "supervisor did not attach qs/supervisor"; sed 's/^/       /' "$S5/sup.log"; return; }
    s5_wait_log "spawn name=detector " "$S5/sup.log" 15
    sleep 3
    grep -q "supervisor: start .*prio=64 sched=FIFO.* abilities=locked_unused" "$S5/sup.log" \
        && ok "supervisor up (FIFO 64, root, unused root abilities denied + locked)" || bad "supervisor not at FIFO 64 / abilities not locked"
    for n in statusd asset-T1 station_rm detector; do
        grep -q "spawn name=$n " "$S5/sup.log" && ok "spawned: $(grep "spawn name=$n " "$S5/sup.log" | head -1 | sed 's/.*spawn //')" || bad "$n not spawned"
    done
    if grep -q "name=forecaster not installed" "$S5/sup.log"; then
        bad "forecaster not installed ($BIN/forecaster; deploy-target.sh): kill_forecaster and all cannot pass"
        FC=fail-noforecaster
    else
        grep -q "spawn name=forecaster " "$S5/sup.log" && ok "spawned: $(grep "spawn name=forecaster " "$S5/sup.log" | head -1 | sed 's/.*spawn //')" || bad "forecaster not spawned"
        FC=pass
    fi
    # every child the supervisor spawned (as root) reports the uid/gid it dropped to (their stdout is
    # the supervisor's: this log). Only the supervisor stays root.
    U5=${QS_SERVICE_UID:-1002}; G5=${QS_SERVICE_GID:-1002}   # procs.conf's, checked by deploy-target.sh
    # ... and the stop path at its privileged priority (H1): detector 70, station_rm 68, assets 65
    for pat in "statusd: start .* uid=$U5 gid=$G5 |statusd $U5/$G5" \
               "detector: start .* prio=70 .* uid=1003 gid=$G5 |detector 1003/$G5 at FIFO 70" \
               "station_rm: .* SCHED_FIFO 68, uid 1004 gid 1004\$|station_rm 1004/1004 at FIFO 68" \
               "forecaster: start .* uid=1007 gid=$G5 |forecaster 1007/$G5"; do
        re=${pat%|*}; who=${pat##*|}
        if grep -Eq "$re" "$S5/sup.log"; then ok "supervisor child dropped root: $who"
        elif [ "$who" = "forecaster 1007/$G5" ] && [ "$FC" != pass ]; then :
        else bad "supervisor child $who: no start line with that uid/gid"; grep -E "${re%% .*}" "$S5/sup.log" | head -2 | sed 's/^/       /'; fi
    done
    # M4: each asset its own uid (its -U in procs.conf), at FIFO 65
    na=0; nwant=0
    for a in $(sed -n 's/^proc .*role=asset .*asset=\([^ ]*\) .*/\1/p' "$QS/procs.conf"); do
        nwant=$((nwant + 1))
        u=$(sed -n "s/^proc .*asset=$a .* -U \([0-9]*\).*/\1/p" "$QS/procs.conf" | head -1)
        grep -Eq "asset: start id=$a .*prio=65 sched=FIFO.* uid=$u gid=$u " "$S5/sup.log" && na=$((na + 1)) \
            || bad "asset_ctl $a: no start line at FIFO 65 as its uid ${u:-?}"
    done
    [ "$na" = "$nwant" ] && ok "every asset_ctl ($na) runs as its own uid (1010..) at FIFO 65"
    grep -q "supervisor: start .*prio=64 sched=FIFO.* prio_max=70" "$S5/sup.log" \
        && ok "supervisor at FIFO 64, PROCMGR_AID_PRIORITY locked to 64..70" || bad "supervisor not at 64 / priority not locked to 64..70"
    KA=$(sed -n 's/^drill_asset=//p' "$QS/procs.conf" | head -1); KA=${KA:-T2}
    NAS5=$(grep -c '^proc .*role=asset' "$QS/procs.conf")
    # system processes vs the hog (docs/priorities.md): logged, warning only
    for n in io-sock io-pkt-v6-hc io-pkt-v4-hc io-pkt sshd; do
        pidin -p "$n" >"$S5/pidin.$n" 2>/dev/null || continue
        grep -q "$n" "$S5/pidin.$n" || continue
        sed 's/^/       /' "$S5/pidin.$n" | head -8
        lo=$(awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+[a-z]$/) print $i + 0 }' "$S5/pidin.$n" | sort -n | head -1)
        if [ -n "$lo" ] && [ "$lo" -le 15 ]; then echo "  WARN $n has a thread at priority $lo (<= the hog's 15): the TCP stream / ssh may stall during cpu_hog"
        else echo "  note $n lowest thread priority ${lo:-?} (above the hog's 15)"; fi
    done
    # the console's view of the drills: the statusd TCP stream (token from qs.env, never printed)
    # statusd listens on procs.conf's -b address only (L4: the QEMU guest address, 10.0.2.15)
    SDB=$(sed -n 's/^proc name=statusd .* -b \([0-9.]*\) .*/\1/p' "$QS/procs.conf" | head -1); SDB=${SDB:-127.0.0.1}
    if [ -f "$QS/qs.env" ]; then
        "$BIN/qs_probe" tcp "$SDB" "${QS_STATUSD_PORT:-5544}" "$QS/qs.env" 420 </dev/null >"$S5/stream" 2>&1 & bg $!
        sleep 1
        grep -q 'qs_probe: server_proof ok' "$S5/stream" && ok "TCP client on $SDB:${QS_STATUSD_PORT:-5544} authenticated (challenge-response)" \
            || { bad "no authenticated TCP client on $SDB"; head -3 "$S5/stream" | sed 's/^/       /'; }
        if [ "$SDB" != 127.0.0.1 ]; then
            "$BIN/qs_probe" raw 127.0.0.1 "${QS_STATUSD_PORT:-5544}" 2 </dev/null >"$S5/lo" 2>"$S5/lo.err"; lrc=$?
            # not even a connection (exit 3), not just silence: a statusd holding its challenge > 2 s would also be silent
            [ ! -s "$S5/lo" ] && [ "$lrc" = 3 ] && ok "statusd does not answer on 127.0.0.1 (bound to $SDB only, L4: $(sed 's/^qs_probe: raw: //' "$S5/lo.err" | head -1))" \
                || { bad "statusd reachable on 127.0.0.1 (qs_probe raw exit $lrc, want 3: connect refused)"; head -2 "$S5/lo" "$S5/lo.err" | sed 's/^/       /'; }
        fi
    else echo "  note: no qs.env: the telemetry-under-hog check is skipped"; fi

    # the stop path's thread listing 5 s into the cpu_hog drill's hog (FIFO 15), from a shell at FIFO 64
    on -p 64 sh -c 'n=0; while [ $n -lt 400 ]; do
                        if [ -n "$(slay -p qs_hog 2>/dev/null)" ]; then sleep 5; pidin >"$1" 2>&1; exit 0; fi
                        sleep 1; n=$((n + 1)); done; exit 1' sh "$S5/hog.pidin" & HSNAP=$!; bg $HSNAP
    s5_drill cpu_hog pass
    wait $HSNAP 2>/dev/null
    if [ -s "$S5/hog.pidin" ]; then prio_check "cpu_hog drill (FIFO 15 hog)" "$S5/hog.pidin" supervisor detector station_rm asset_ctl replayer
    else bad "cpu_hog drill: no pidin listing taken during the hog"; fi
    if [ -s "$S5/stream" ]; then
        # the hog window: from its "running" process line to its next one (dead)
        W=$(awk '/"type":"process"/ && /"name":"qs_hog"/ { if (/"state":"running"/ && !s) s = NR; else if (s && !e && !/"state":"running"/) e = NR }
                 END { print s + 0, e + 0 }' "$S5/stream")
        ws=${W% *}; we=${W#* }
        if [ "$ws" -gt 0 ] && [ "$we" -gt "$ws" ]; then
            nas=$(sed -n "${ws},${we}p" "$S5/stream" | grep -c '"type":"asset"')
            nst=$(sed -n "${ws},${we}p" "$S5/stream" | grep -c '"type":"state"')
            noff=$(sed -n "${ws},${we}p" "$S5/stream" | grep '"type":"state"' | grep -c '"state":"offline"')
            # state lines are statusd's 10 Hz summary: none in the window means the stream stalled
            [ "$nas" -ge "$NAS5" ] && [ "$nst" -gt 0 ] && [ "$noff" = 0 ] \
                && ok "telemetry under the hog: $nas asset lines, $nst state lines, no asset offline" \
                || bad "telemetry under the hog: $nas asset lines (want >= $NAS5), $nst state lines (want > 0), $noff with an offline asset"
        else bad "telemetry under the hog: no qs_hog running/dead process lines on the stream ($W)"; fi
    fi
    grep -q "baseline: clean replay first" "$S5/sup.log" && ok "first drill ran its own clean baseline replay" || bad "first drill: no baseline note"
    grep -q "drill fault cpu_hog pid=[0-9]* prio=15" "$S5/sup.log" && ok "qs_hog ran at FIFO 15" || bad "no qs_hog fault line"
    s5_drill flatline_station pass
    grep -q "drill start name=flatline_station .*baseline: reused" "$S5/sup.log" && ok "flatline_station reused the baseline" || bad "baseline not reused"
    s5_drill kill_asset pass
    grep -q "drill fault kill_asset name=asset-T2 pid=[0-9]* (SIGKILL)" "$S5/sup.log" && ok "kill_asset: asset-T2 SIGKILLed mid-event" || bad "no kill_asset fault line"
    s5_drill kill_forecaster $FC
    s5_drill all $FC
    # the all drill SIGKILLs $KA mid-braking while the FIFO 15 hog runs: it must be reaped and restarted at
    # once, so it resumes its stop from its snapshot (< 2 s old, QS_SNAP_MAX_AGE_NS), not start fresh
    KL=$(grep -n "drill fault kill_asset name=asset-$KA " "$S5/sup.log" | tail -1 | cut -d: -f1)
    if [ -z "$KL" ]; then bad "all drill: no kill_asset fault line for asset-$KA"
    else
        age=$(restart_age "$S5/sup.log" "$KL" "$KA")
        case "$age" in
            ''|none|fresh:*) bad "all drill (FIFO 15 hog): SIGKILLed $KA not restarted from its snapshot within 2 s (${age:-?})" ;;
            *) [ "$age" -le 1000 ] && ok "all drill (FIFO 15 hog): SIGKILLed $KA reaped, restarted and resumed from a $age ms old snapshot (<= 1000)" \
                   || bad "all drill (FIFO 15 hog): $KA resumed from a $age ms old snapshot (> 1000: late, though under the 2 s resume limit)" ;;
        esac
    fi

    # ---- a stop-path process SIGKILLed under case H's load: a non-root FIFO 63 spinner on every CPU. The
    # stop path's threads are listed 3 s into the spinner, asset $VA is SIGKILLed, and 4 s later the
    # supervisor must have reaped it and restarted it from its snapshot (<= 1 s old). 2 s after the kill the
    # restarted asset must be getting the detector's heartbeats again (its watchdog not left tripped): the
    # detector's link thread (64) re-opens qs/asset/$VA under the spinner. All from a shell at 64.
    VA=$(sed -n 's/^proc .*role=asset .*asset=\([^ ]*\) .*/\1/p' "$QS/procs.conf" | head -1)
    vp=$(grep "spawn name=asset-$VA " "$S5/sup.log" | tail -1 | sed -n 's/.* pid=\([0-9]*\) .*/\1/p')
    if [ -z "$vp" ] || ! kill -0 "$vp" 2>/dev/null; then bad "spinner kill: asset-$VA (pid ${vp:-?}) not running"
    else
        SL=$(wc -l <"$S5/sup.log")
        on -p 64 sh -c '"$1" -t 4 -p 63 -s 10 -U 4242 >"$2" 2>&1 & h=$!
                        sleep 3; pidin >"$3" 2>&1; kill -KILL "$4"; sleep 2; cat "$6" >"$7"; sleep 2; pidin >"$5" 2>&1; wait $h' \
            sh "$BIN/qs_hog" "$S5/spin.hog" "$S5/spin.pidin" "$vp" "$S5/spin2.pidin" "$S5/sup.log" "$S5/spin.sup2s"
        grep -q "qs_hog: start .*prio=63 .*uid=4242" "$S5/spin.hog" || bad "spinner kill: the spinner did not run at 63 as uid 4242"
        prio_check "non-root FIFO 63 spinner, QuakeStop up" "$S5/spin.pidin" supervisor detector station_rm asset_ctl
        sed -n "$SL,\$p" "$S5/sup.log" | grep -q "died name=asset-$VA pid=$vp " \
            && ok "spinner kill: the supervisor saw asset-$VA (pid $vp) die: $(sed -n "$SL,\$p" "$S5/sup.log" | grep "died name=asset-$VA pid=$vp " | head -1 | sed 's/.*died //')" \
            || bad "spinner kill: no death of asset-$VA (pid $vp) logged"
        age=$(restart_age "$S5/sup.log" "$SL" "$VA")
        case "$age" in
            ''|none|fresh:*) bad "spinner kill: asset-$VA not restarted from its snapshot under the spinner (${age:-?})" ;;
            *) [ "$age" -le 1000 ] && ok "spinner kill: asset-$VA reaped, restarted and resumed from a $age ms old snapshot under the spinner (<= 1000)" \
                   || bad "spinner kill: asset-$VA resumed from a $age ms old snapshot (> 1000)" ;;
        esac
        # the sup.log copy taken 2 s after the kill: the restarted asset's watchdog lines since the kill
        wl=$(sed -n "$SL,\$p" "$S5/spin.sup2s" | grep "asset: state id=$VA " | grep -o "watchdog=[a-z]*" | tr '\n' ' ')
        case "$wl" in
            ""|*"watchdog=recovered ") ok "spinner kill: 2 s after the kill, asset-$VA gets the detector's heartbeats under the spinner (watchdog lines: ${wl:-none})" ;;
            *) bad "spinner kill: 2 s after the kill, asset-$VA's watchdog still tripped under the spinner ($wl)"
               sed -n "$SL,\$p" "$S5/spin.sup2s" | grep "asset: state id=$VA " | sed 's/^/       /' | tail -4 ;;
        esac
        prio_check "non-root FIFO 63 spinner, restarted asset" "$S5/spin2.pidin" asset_ctl
    fi

    # ---- reverse-order stop
    kill -TERM $SUP 2>/dev/null
    n=0; while kill -0 $SUP 2>/dev/null && [ $n -lt 40 ]; do sleep 1; n=$((n + 1)); done
    kill -0 $SUP 2>/dev/null && bad "supervisor still running 40 s after SIGTERM"
    left=""
    for b in statusd detector station_rm asset_ctl replayer qs_hog forecaster; do s5_running $b && left="$left $b"; done
    [ -z "$left" ] && ok "SIGTERM: supervisor and every child stopped" || bad "left running:$left"
    ORDER=$(sed -n 's/.*supervisor: stop name=\([^ ]*\) .*/\1/p' "$S5/sup.log" | tr '\n' ' ')
    case "$ORDER" in
        detector\ station_rm\ *statusd\ ) ok "stop order (reverse procs.conf): $ORDER" ;;
        *) bad "stop order: '$ORDER'" ;;
    esac
}

# --------------------------------------------------------------------------------------------
# Section 6: the forecaster (Task 8b). The stop fixture (Ridgecrest; Napa is not used: its
# forecast is no-stop by design) with station_rm, the real detector (it accepts QS_PC_ESCALATE
# only from root or the forecaster uid 1007), the real forecaster (started as root, drops to its own
# uid 1007, gid 1002; given the same station list as the detector, as the supervisor's {stations} does) and root
# listeners for qs/statusd and qs/asset/probe. Run with the QuakeStop processes stopped.
# Ridgecrest has TWO detector events: ev1 is a pre-origin trigger at CI.LRL (t0+23.7 s, never
# decided, level 0), ev2 the decided one at CI.SRT (t0+33.24 s, level 2). Every check is on the
# DECIDED event (its seq from N's detector log), never on the first trigger.
#   N normal run: the forecaster starts (FIFO 20, uid 1007, table check ok, wcet 600); the
#     decided event's QS_ST_FORECAST (fc_seq = the decision's ev) comes from the GBM ("gbm-c v1")
#     at the expected station (QS_FC_STATION, default CI.SRT), reaches qs/statusd within 3.2 s of
#     the trigger sample, and its window ends exactly 3 s after it; the detector decides that
#     event level 2 by vote (Ridgecrest needs no escalation: none sent, none accepted); a TRIGGER
#     pulse from a non-detector uid is refused (EPERM on name_open, or dropped and logged).
#   K kill run: the same replay; the forecaster is SIGKILLed as soon as it logs the decided
#     event's TRIGGER pulse (`pulse trigger ev=<that seq>`, polled every second, so before its 3 s
#     window ends): no forecast for that event reaches statusd, the detector keeps running, its
#     level-2 decision is identical to N's in every decision field (event, level, prev, mode,
#     fallback, ai, est_mmi, station, pd_cm, tau_c_s, picks, healthy, k, n, assets, rev) and only
#     its wall-clock timing may differ: onset_to_decision_ms within 50 ms of N's, so the kill did
#     not delay it; and the asset gets the stop.
# --------------------------------------------------------------------------------------------
fc_case() { # fc_case <label> <kill seq: 0 = no kill>: leaves $TMP/<label>.{det,fc,stat,asset,replay}
    label=$1; kill_seq=$2
    "$BIN/station_rm" -u "$WUID" $STS >"$TMP/$label.rm" 2>&1 & rm_pid=$!; bg $rm_pid
    for id in $STS; do wait_dev "/dev/qs/station/$id" || { bad "$label: station_rm did not attach $id"; return 1; }; done
    "$BIN/qs_probe" listen qs/statusd 80 >"$TMP/$label.stat" 2>&1 & st_pid=$!; bg $st_pid
    "$BIN/qs_probe" listen qs/asset/probe 75 >"$TMP/$label.asset" 2>&1 & as_pid=$!; bg $as_pid
    "$BIN/detector" -c "$CONF" -w "$WUID" -a probe -u "$SUID6" $STS >"$TMP/$label.det" 2>&1 & det_pid=$!; bg $det_pid
    "$BIN/forecaster" -c "$CONF" -p 20 -u "$FUID6" -g "$SGID6" -d 1003 -v $STS >"$TMP/$label.fc" 2>&1 & fc_pid=$!; bg $fc_pid
    sleep 2
    kill -0 $det_pid 2>/dev/null || { bad "$label: detector died at start"; sed 's/^/       /' "$TMP/$label.det"; return 1; }
    kill -0 $fc_pid 2>/dev/null || { bad "$label: forecaster died at start"; sed 's/^/       /' "$TMP/$label.fc"; return 1; }
    "$BIN/replayer" -e "$EV6" -c "$CORPUS" --duration 60 --uid "$WUID" >"$TMP/$label.replay" 2>&1 & rp_pid=$!; bg $rp_pid
    KILLED=0
    if [ "$kill_seq" != 0 ]; then
        n=0
        while ! grep -q "forecaster: pulse trigger ev=$kill_seq " "$TMP/$label.fc" && [ $n -lt 55 ]; do sleep 1; n=$((n + 1)); done
        if grep -q "forecaster: pulse trigger ev=$kill_seq " "$TMP/$label.fc"; then
            if kill -KILL $fc_pid 2>/dev/null; then
                KILLED=1
                echo "       forecaster SIGKILLed after the TRIGGER pulse of ev $kill_seq (the decided event)"
            else bad "$label: SIGKILL to the forecaster (pid $fc_pid) failed: it had already exited"; fi
        else bad "$label: the forecaster never logged the TRIGGER pulse of ev $kill_seq"; fi
    else
        sleep 5
        "$BIN/qs_probe" pulse qs/forecaster 4 1 "$WUID" >"$TMP/$label.uidpulse" 2>&1
    fi
    wait $rp_pid || bad "$label: replayer failed"
    sleep 3
    kill -0 $det_pid 2>/dev/null && DET_ALIVE=1 || DET_ALIVE=0
    kill -TERM $fc_pid 2>/dev/null; wait $fc_pid 2>/dev/null
    kill -TERM $det_pid 2>/dev/null; wait $det_pid
    wait $st_pid; wait $as_pid
    kill $rm_pid 2>/dev/null; wait $rm_pid 2>/dev/null
    grep -E 'forecaster: (start|stations|forecast|escalate|exit|pulse .* dropped)' "$TMP/$label.fc" | sed 's/^/       /'
    grep -E 'detector: (trigger .*first=1|decision)' "$TMP/$label.det" | sed 's/^/       /'
    echo "       statusd: $(cat "$TMP/$label.stat")"
    return 0
}

dec_seq() { # dec_seq <det log>: the event of the first level-2 decision
    sed -n 's/.*detector: decision ev=\([0-9]*\) level=2 .*/\1/p' "$1" | head -1
}
dec_key() { # dec_key <det log>: the first level-2 decision, every field but the two wall-clock timings
    grep 'detector: decision .*level=2 ' "$1" | head -1 | sed 's/ onset_to_decision_ms=[-0-9]*//; s/ decision_to_cmd_us=[0-9]*//'
}
dec_onset() { # dec_onset <det log>: the first level-2 decision's onset_to_decision_ms
    sed -n 's/.*detector: decision .*level=2 .* onset_to_decision_ms=\([-0-9]*\) .*/\1/p' "$1" | head -1
}
st_name() { # st_name <index>: the index-th (0-based) station of $STS, the detector's order
    i=0
    for x in $STS; do [ "$i" = "$1" ] && { echo "$x"; return; }; i=$((i + 1)); done
    echo "?"
}

section6() {
    WUID=${QS_WRITER_UID:-1001}
    SUID6=${QS_SERVICE_UID:-1002}; SGID6=${QS_SERVICE_GID:-1002}; FUID6=1007   # forecaster: its own uid
    EV6=${QS_FC_EVENT:-hero-ridgecrest-38457511}
    FCST=${QS_FC_STATION:-CI.SRT}
    echo "== section 6: forecaster ($EV6, decided event at $FCST) =="
    [ -d "$CORPUS/$EV6" ] || { bad "corpus event $CORPUS/$EV6 missing (deploy-target.sh $EV6)"; return; }
    for b in forecaster detector station_rm replayer qs_probe; do [ -x "$BIN/$b" ] || { bad "$BIN/$b missing"; return; }; done
    STS=$(event_stations "$CORPUS/$EV6") || { bad "cannot read $CORPUS/$EV6"; return; }
    CONF=$TMP/settings.conf
    write_conf "$CONF"; chmod 644 "$CONF"; chmod 755 "$TMP"     # the forecaster reads it as uid 1007

    echo "  -- N: normal run"
    fc_case N 0 || return
    F=$TMP/N.fc; S=$TMP/N.stat
    DSEQ=$(dec_seq "$TMP/N.det")
    if [ -z "$DSEQ" ]; then bad "N: the detector made no level-2 decision"; return; fi
    ok "N: the detector decided ev $DSEQ at level 2 ($(grep -c 'detector: trigger .*first=1' "$TMP/N.det") events opened)"
    grep -q "forecaster: start .*model_ok=1 .*wcet_comparisons=600 .*prio=20 sched=FIFO uid=$FUID6 gid=$SGID6 " "$F" \
        && ok "N: forecaster up: tree table ok, 200 trees x depth 3 = 600 comparisons, FIFO 20, uid $FUID6 gid $SGID6" \
        || bad "N: forecaster start line: $(grep 'forecaster: start' "$F")"
    lat=$(f2 fc_lat_ms $S); win=$(f2 fc_win_ms $S); fseq=$(f2 fc_seq $S); fst=$(st_name "$(f2 fc_src $S)")
    if [ "$fseq" = "$DSEQ" ] && [ "$fst" = "$FCST" ] && [ "$(f2 fc_kind $S)" = 1 ] && [ "$(f2 fc_ver $S)" = 1 ] \
       && [ -n "$lat" ] && [ "$lat" -ge 0 ] && [ "$lat" -le 3200 ]; then
        ok "N: decided event's forecast (ev $fseq at $fst, gbm-c v1, est_mmi $(f2 fc_est $S), level $(f2 fc_level $S)) at qs/statusd $lat ms after the trigger sample (<= 3200)"
    else bad "N: decided event's forecast: fc_seq=$fseq (want $DSEQ) station=$fst (want $FCST) kind=$(f2 fc_kind $S) reason=$(f2 fc_reason $S) ver=$(f2 fc_ver $S) lat_ms=$lat (want gbm, <= 3200)"; fi
    [ "$win" = 3000 ] && ok "N: window = the 3 s after the trigger sample ($win ms)" || bad "N: window $win ms (want 3000)"
    grep -q "forecaster: forecast ev=$DSEQ station=$FCST model=\"gbm-c v1\" " "$F" \
        && ok "N: forecaster logged ev $DSEQ at $FCST from gbm-c v1" || bad "N: no 'forecast ev=$DSEQ station=$FCST model=\"gbm-c v1\"' line"
    [ "$(f2 st_max_level $S)" = 2 ] && [ "$(f2 st_mode $S)" = 0 ] && [ "$(f2 esc_acc $S)" = 0 ] && [ "$(f2 fc_esc $S)" = 0 ] \
        && ok "N: level 2 by vote, no escalation needed, sent or accepted" \
        || bad "N: detector level=$(f2 st_max_level $S) mode=$(f2 st_mode $S) esc_acc=$(f2 esc_acc $S) fc_esc=$(f2 fc_esc $S)"
    if grep -q "FAIL name_open" "$TMP/N.uidpulse" || grep -q "sender is not the detector" "$F"; then
        ok "N: TRIGGER from uid $WUID refused ($(head -1 "$TMP/N.uidpulse"))"
    else bad "N: TRIGGER from uid $WUID not refused: $(cat "$TMP/N.uidpulse")"; fi
    [ "$DET_ALIVE" = 1 ] && ok "N: detector alive after the replay" || bad "N: detector died"

    echo "  -- K: forecaster SIGKILLed mid-event (the decided event, ev $DSEQ)"
    fc_case K "$DSEQ" || return
    [ "$KILLED" = 1 ] || return
    KN=$(dec_key "$TMP/N.det"); KK=$(dec_key "$TMP/K.det")
    if [ -n "$KN" ] && [ "$KN" = "$KK" ]; then ok "K: decision unchanged with the forecaster killed: ${KK#*detector: }"
    else bad "K: decision changed: N '$KN' vs K '$KK'"
         for kv in $KN; do case " $KK " in *" $kv "*) ;; *) echo "       differs: N $kv vs K $(echo " $KK " | sed -n "s/.* \(${kv%%=*}=[^ ]*\) .*/\1/p")" ;; esac; done; fi
    oN=$(dec_onset "$TMP/N.det"); oK=$(dec_onset "$TMP/K.det")
    if [ -n "$oN" ] && [ -n "$oK" ] && [ $((oK - oN)) -le 50 ] && [ $((oN - oK)) -le 50 ]; then
        ok "K: decision not delayed by the kill: onset_to_decision $oK ms vs $oN ms in N (within 50 ms)"
    else bad "K: onset_to_decision ${oK:-?} ms vs ${oN:-?} ms in N (want within 50 ms)"; fi
    [ "$(dec_seq "$TMP/K.det")" = "$DSEQ" ] && ok "K: the same event (ev $DSEQ) decided" || bad "K: decided ev $(dec_seq "$TMP/K.det") (want $DSEQ)"
    if [ "$(f2 fc_seq $TMP/K.stat)" != "$DSEQ" ] && ! grep -q "forecaster: forecast ev=$DSEQ " "$TMP/K.fc"; then
        ok "K: no forecast for ev $DSEQ: killed inside its window (latest forecast: ev $(f2 fc_seq $TMP/K.stat))"
    else bad "K: ev $DSEQ's forecast was sent before the kill (the 1 s poll was late): the kill was not mid-window"; fi
    [ "$DET_ALIVE" = 1 ] && [ "$(f2 st_max_level $TMP/K.stat)" = 2 ] && [ "$(f2 dec_max $TMP/K.asset)" = 2 ] \
        && ok "K: detector alive, level 2 decided, the asset got the stop" \
        || bad "K: detector alive=$DET_ALIVE level=$(f2 st_max_level $TMP/K.stat) asset=$(f2 dec_max $TMP/K.asset)"
}

SECTIONS=${*:-1 2 3 4 5 6}
for s in $SECTIONS; do
    case $s in
        1) section1 ;;
        2) section2 ;;
        3) section3 ;;
        4) section4 ;;
        5) section5 ;;
        6) section6 ;;
        *) echo "unknown section $s" ; FAIL=$((FAIL + 1)) ;;
    esac
done
echo "== $PASS passed, $FAIL failed, $KNOWN known discrepancies =="
exit $FAIL
