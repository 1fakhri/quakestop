#!/bin/sh
# (fix round 1: measures what serving every station_rm request at 68 costs the detector-priority reader.
#  Run from a shell above the hog: on -p 64 sh read_latency_ab.sh <station_rm> <label> <outdir>; the
#  old station_rm for the comparison is fb45cea's build, with the inheriting channel and pool_block.)
# qs-ab.sh <station_rm binary> <label> <outdir>: station_rm + a 30 s hero replay; per station a FIFO 70
# select reader (the detector's priority), a FIFO 20 and a FIFO 18 reader (the forecaster's and the wave
# reader's priorities), and qs_hog -t 4 -p 15 (the drill hog) through the replay. Prints each reader's
# delivery latency (read() return - station_rm arrival stamp). QuakeStop must be stopped.
RM=$1; L=$2; O=$3
QS=/data/quakestop; BIN=$QS/bin; CORPUS=$QS/corpus; EV=hero-cianjur-20221121
mkdir -p "$O"; rm -f "$O"/$L.*
STS=""
for f in "$CORPUS/$EV"/*.qsr; do
    id=$("$BIN/qs_probe" qsr "$f" 2>&1 | sed -n 's/^.*[ ]*id=\([^ ]*\).*$/\1/p' | head -1)
    STS="$STS $id"
done
"$RM" -u 1001 $STS >"$O/$L.rm" 2>&1 & rm=$!
for id in $STS; do n=0; while [ ! -e "/dev/qs/station/$id" ] && [ $n -lt 50 ]; do sleep 0.1 2>/dev/null || sleep 1; n=$((n+1)); done; done
sleep 1
on -p 30 "$BIN/qs_probe" listen qs/detector 50 >"$O/$L.det" 2>&1 & l1=$!
on -p 30 "$BIN/qs_probe" listen qs/statusd 50 >"$O/$L.stat" 2>&1 & l2=$!
P=""
for id in $STS; do
    on -p 70 "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --idle-s 10 >"$O/$L.r70.$id" 2>&1 & P="$P $!"
    on -p 20 "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --idle-s 10 >"$O/$L.r20.$id" 2>&1 & P="$P $!"
    on -p 18 "$BIN/qs_probe" count "/dev/qs/station/$id" 45 --idle-s 10 >"$O/$L.r18.$id" 2>&1 & P="$P $!"
done
sleep 1
on -p 64 "$BIN/qs_hog" -t 4 -p 15 -s 34 -U 1006 >"$O/$L.hog" 2>&1 & h=$!
"$BIN/replayer" -e "$EV" -c "$CORPUS" --duration 30 --uid 1001 >"$O/$L.replay" 2>&1
for p in $P; do wait $p; done
wait $h; kill $l1 $l2 2>/dev/null; kill $rm 2>/dev/null; wait $rm 2>/dev/null
echo "== $L ($RM)"
grep -h "qs_hog" "$O/$L.hog" | head -2
for f in "$O"/$L.r*; do echo "$(basename $f): $(grep '^count=' $f | sed 's/ lat_p50.*dlv_p99_ms=/ dlv_p99_ms=/; s/ mode=select intr=0//')"; done
