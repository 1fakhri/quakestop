#!/bin/sh
# QuakeStop on the target: start, stop or show the supervisor (which starts everything else).
# Deployed to /data/quakestop/start.sh. Run as root:
#   sh /data/quakestop/start.sh [start|stop|restart|status]
# start    (default) no-op if a supervisor is running; otherwise stops leftover QuakeStop
#          processes, starts the supervisor in the background (log: /data/quakestop/log/supervisor.log)
#          and waits until qs/supervisor and qs/statusd are registered.
# stop     SIGTERM to the supervisor (it stops its children in reverse order, SIGKILL after 2 s
#          each), waits up to 30 s.
# status   the QuakeStop processes that are running.
# Note: `slay -p NAME` only prints matching pids (it never signals); its exit status is the number of
# processes slain, i.e. always 0 with -p, so running-checks below use its output, not its status.
D=/data/quakestop
BIN=$D/bin
LOG=$D/log
CONF=$D/procs.conf
NAMES="supervisor statusd detector station_rm asset_ctl replayer qs_hog forecaster"

running() { [ -n "$(slay -p "$1" 2>/dev/null)" ]; }

wait_name() {   # wait_name <qs/name> <seconds>
    i=0
    while [ $i -lt "$2" ]; do
        [ -e "/dev/name/local/$1" ] && return 0
        sleep 1
        i=$((i + 1))
    done
    [ -e "/dev/name/local/$1" ]
}

do_status() {
    any=0
    for n in $NAMES; do
        p=$(slay -p "$n" 2>/dev/null | tr '\n' ' ')
        if [ -n "$p" ]; then echo "  $n: $p"; any=1; fi
    done
    [ $any -eq 1 ] || echo "  no QuakeStop process is running"
}

do_stop() {
    if ! running supervisor; then echo "supervisor: not running"; return 0; fi
    slay -f -Q -s TERM supervisor >/dev/null 2>&1
    i=0
    while running supervisor && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
    if running supervisor; then echo "supervisor: still running after 30 s" >&2; return 1; fi
    echo "supervisor: stopped (children stopped in reverse order)"
}

do_start() {
    [ "$(id -u)" = 0 ] || { echo "start.sh: run as root" >&2; exit 1; }
    if running supervisor; then
        echo "supervisor: already running (pid $(slay -p supervisor 2>/dev/null | head -1))"
        return 0
    fi
    [ -x "$BIN/supervisor" ] || { echo "start.sh: $BIN/supervisor missing: deploy first (scripts/deploy-target.sh)" >&2; exit 1; }
    [ -f "$CONF" ] || { echo "start.sh: $CONF missing: deploy first" >&2; exit 1; }
    # leftovers from a manual run or a crashed supervisor would hold the names and devices
    for n in $NAMES; do
        if running "$n"; then slay -f -Q -s TERM "$n" >/dev/null 2>&1; echo "  stopped leftover $n"; fi
    done
    sleep 1
    for n in $NAMES; do running "$n" && slay -f -Q -s KILL "$n" >/dev/null 2>&1; done
    mkdir -p "$LOG"
    [ -f "$LOG/supervisor.log" ] && mv -f "$LOG/supervisor.log" "$LOG/supervisor.log.1"
    nohup "$BIN/supervisor" -c "$CONF" </dev/null >"$LOG/supervisor.log" 2>&1 &
    if ! wait_name qs/supervisor 5; then
        echo "supervisor: did not register qs/supervisor within 5 s; last log lines:" >&2
        tail -n 20 "$LOG/supervisor.log" >&2
        exit 1
    fi
    if wait_name qs/statusd 10; then echo "supervisor: started; statusd up (port 5544)"
    else
        echo "supervisor: started, but statusd is not up after 10 s (see $LOG/supervisor.log)" >&2
        tail -n 10 "$LOG/supervisor.log" >&2
        exit 1
    fi
}

case "${1:-start}" in
    start)   do_start ;;
    stop)    do_stop ;;
    restart) do_stop && do_start ;;
    status)  do_status ;;
    *) echo "usage: sh $D/start.sh [start|stop|restart|status]" >&2; exit 2 ;;
esac
