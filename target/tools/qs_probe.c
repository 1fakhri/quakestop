/* qs_probe: test client for the station devices (used by tests/target_smoke.sh). QNX only.
 *
 *   qs_probe count <dev> <max_s> [--blocking] [--expect N] [--tol 1] [--delay-ms D]
 *                  [--delay-tol-ms 5] [--idle-s 2] [--dlv-max-ms M]
 *       read packets until max_s, or idle_s without data after the first. Default: select() then
 *       read(). --blocking: plain read() with no select, so the reader parks in station_rm; an
 *       interval timer (SIGALRM, no SA_RESTART) interrupts it to check the deadlines, which
 *       exercises the resource manager's unblock path (counted as intr=).
 *       Prints count, seq gaps, arrival-origin latency p50/p99, with --delay-ms the p99 of
 *       |latency - D|, and the delivery latency dlv_p99_ms (this reader's read() return minus
 *       station_rm's t_arrival_ns, both CLOCK_REALTIME): how late select() woke this reader.
 *       (also dlv_p50_ms and dlv_max_ms). --dlv-max-ms M fails a dlv p99 over M. Exit 0 if every given
 *       expectation holds, else 1.
 *   qs_probe read-intr <dev> <ms>       a read() parked on an idle device must return EINTR
 *       when SIGALRM arrives after ms (exit 0), else exit 1.
 *   qs_probe read-close <dev> [--dup]   a thread parks in read() (on a dup()ed fd with --dup);
 *       the main thread closes that fd after 300 ms; the read must fail with EBADF (exit 0).
 *   qs_probe listen <name> <seconds> [--hang]   name_attach(<name>) (e.g. qs/detector,
 *       qs/statusd, qs/asset/probe) and count what arrives: QS_PC_TICK pulses, replay
 *       START/END/ABORT and QS_ST_HEALTH messages. --hang receives messages but never replies
 *       (a hung peer). Also (detector, Task 4): QS_PC_HEARTBEAT pulses (hb=, max gap between
 *       two, hb_max_gap_ms=), QS_PC_DECISION pulses (dec_pulses=, dec_max=, dec_last=),
 *       QS_PC_TRIGGER pulses, and the detector's status messages: QS_ST_DECISION (st_dec=,
 *       st_max_level=, and for the first level-2 decision st_lat_ms= (t_decision - first
 *       trigger), st_mode=, st_fallback=, st_ai=), QS_ST_TRIGGER (st_trig=), QS_ST_DETNOTE
 *       (esc_acc=, esc_rej_r<reason>=, fb_on=, settings_ok=, settings_rej=, pulse_dropped=,
 *       drop_euid=, drop_err= (of the last drop), spike_veto=, glitch_veto=, st_lost=, st_opened=).
 *       Also (forecaster, Task 8b): QS_ST_FORECAST (fc= count; then the LATEST event's forecast, from
 *       its first status: fc_seq= (event), fc_src= (trigger station index, the detector's order),
 *       fc_kind= 0 none / 1 gbm / 2 fallback, fc_reason=, fc_level=, fc_esc= (1 once any status of
 *       that event escalated), fc_ver=, fc_est=, fc_lat_ms= (sent - trigger sample), fc_win_ms=
 *       (window end - trigger sample)).
 *       Also (assets, Task 5): QS_ST_ASSET per asset. SIGUSR1 prints a block "mark n=K", one
 *       "asset id=<id> ..." line per asset seen since the previous mark, "end n=K", and starts a new
 *       block; the last block is printed at exit. Per asset: n= (statuses), state= kind= level=
 *       wd= fault= speed10= (km/h x 10) of the last status; states= (distinct consecutive states,
 *       '>'-joined); wd_trips= (wd 0 -> 1), wd_age_ms= (hb_age_ms of the block's first wd=1 status),
 *       wd_accel= (1 if speed rose between two wd=1 statuses), d2c_us= (the block's first t_cmd with
 *       cmd_level 2 minus the latest level-2 QS_ST_DECISION t_decision; -1 = none), cmd_src=,
 *       safe_n= (distinct t_safe values), safe_ms= (last t_safe - its t_cmd).
 *   qs_probe pulse <name> <code> <value> [uid [--connect-first]]  name_open(<name>) and send one
 *       pulse (e.g. QS_PC_ESCALATE=5 or QS_PC_SETTINGS=7 to qs/detector); with uid, as that uid (root
 *       keeps PROCMGR_AID_CONNECTION for it, then setuid), to test the receivers' sender checks.
 *       --connect-first: name_open as root FIRST, then setuid(uid), then send on that connection:
 *       the receiver must judge the pulse by the sender's uid at send time (ConnectClientInfo), not
 *       by the uid it connected with.
 *   qs_probe health <dev>                         print DCMD_QS_HEALTH
 *   qs_probe write <dev> [--as-uid N] [--origin-ms OFF] <seq> [<seq> ...]
 *       write one crafted packet per seq (origin = now + OFF ms), print the flags after each.
 *       Exit 4 if the open is refused (prints the errno), 2 on a write error.
 *   qs_probe inject <dev> spike|gap|flatline|clear
 *   qs_probe wait-flag <dev> <GAP|STALE|FLAT|SPIKE|CLIP|SKEW> <timeout_ms> [--inject MODE]
 *       optionally inject, then poll DCMD_QS_HEALTH every 10 ms; prints the elapsed time.
 *   qs_probe qsr <file.qsr>                       print the header (id, n, link_delay_ms)
 *   qs_probe fill <dev> <n> <seconds> <uid> <gid>   as uid/gid (setgroups(0) first), open <dev> for
 *       reading up to n times and hold the descriptors for <seconds>: prints "fill uid=U opened=K
 *       refused=<errno name>" (N1: who may take reader slots, and how many).
 *   qs_probe noaccess <dev> <uid> <gid>   as uid/gid: stat() (an open with no access mode, ioflag 0)
 *       and open(dev, O_ACCMODE) (QNX maps oflag to ioflag (oflag + 1) & 7: O_ACCMODE = 7 gives 0, no
 *       read, no write), then poll(POLLIN, POLLOUT, POLLRDBAND, POLLPRI) on that descriptor, each must fail; prints "noaccess uid=U stat=<errno|ok>
 *       open=<errno|ok> poll=<fail(...)|armed(...)|none>" (run 3 L1, run 4 N4-1: a stranger is
 *       refused, an admitted uid opens but cannot arm a notification).
 *   qs_probe openloop <dev> <uid> <gid> <ms>
 *       as uid/gid, open(dev, O_RDONLY) again and again for <ms> milliseconds (closing any descriptor
 *       it gets); prints "openloop uid=U tries=N opened=M eacces=K other=X" (fix round 1, I1: a stranger
 *       sending opens from FIFO 63 next to a FIFO 63 spinner must be refused, and must not leave a
 *       station_rm pool thread at its priority).
 *   qs_probe sleep-ms <ms>                sleep that many milliseconds
 *   qs_probe tcp <ip> <port> <qs.env> <seconds> [--bad-mac | --raw-token]
 *       a statusd TCP client with the challenge-response authentication (docs/statusd-protocol.md):
 *       waits up to 10 s for the challenge (a held peer gets it late), answers with
 *       HMAC-SHA-256(QS_TOKEN, "qs-c|" challenge "|" boot_id) and a /dev/urandom cnonce, checks the
 *       reply's server_proof; then sends stdin's lines and prints every line statusd sends, for
 *       <seconds> (0: exit right after the auth reply). --bad-mac flips one MAC character;
 *       --raw-token sends the old {"auth":"<token>"} instead. Prints "qs_probe: challenge after N ms",
 *       "qs_probe: reply after N ms" (from sending the answer),
 *       "qs_probe: server_proof ok" (or MISMATCH). Exit 0 authenticated and proof ok, 1 otherwise.
 *   qs_probe raw <ip> <port> <seconds>
 *       a raw TCP line client, no authentication (the netcat the target image lacks): stdin's bytes go
 *       to the socket as they arrive, the server's bytes go to stdout unchanged, until the server
 *       closes or <seconds> pass (stdin's EOF does not end it). On stderr: "qs_probe: raw: peer closed
 *       after N ms" or "qs_probe: raw: deadline after N ms, still open". Exit 0 when connected, 3 when
 *       the connect fails (the reason on stderr, nothing on stdout). */
#include <errno.h>
#include <grp.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <time.h>
#include <unistd.h>
#include <devctl.h>
#include <pthread.h>
#include <signal.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/time.h>
#include <sys/stat.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_devctl.h"
#include "qsr.h"
#include "qs_sha256.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>

static const char *FLAG_NAMES[] = { "GAP", "STALE", "FLAT", "SPIKE", "CLIP", "SKEW" };

static void print_flags(uint16_t f)
{
    printf("0x%02x", f);
    for (int b = 0; b < 6; b++) if (f & (1u << b)) printf(" %s", FLAG_NAMES[b]);
}

static int flag_of(const char *name)
{
    for (int b = 0; b < 6; b++) if (strcmp(name, FLAG_NAMES[b]) == 0) return 1 << b;
    return 0;
}

static int get_health(int fd, qs_health_info_t *hi)
{
    int rc = devctl(fd, DCMD_QS_HEALTH, hi, sizeof *hi, NULL);
    if (rc != EOK) { fprintf(stderr, "qs_probe: DCMD_QS_HEALTH: %s\n", strerror(rc)); return -1; }
    return 0;
}

static int inject_mode(const char *s)
{
    if (!strcmp(s, "clear")) return QS_INJ_CLEAR;
    if (!strcmp(s, "spike")) return QS_INJ_SPIKE;
    if (!strcmp(s, "gap")) return QS_INJ_GAP;
    if (!strcmp(s, "flatline")) return QS_INJ_FLATLINE;
    return -1;
}

static int do_inject(int fd, const char *mode)
{
    int m = inject_mode(mode);
    if (m < 0) { fprintf(stderr, "qs_probe: unknown inject mode %s\n", mode); return -1; }
    qs_inject_cmd_t cmd = { (uint32_t)m, 0 };
    int rc = devctl(fd, DCMD_QS_INJECT, &cmd, sizeof cmd, NULL);
    if (rc != EOK) { fprintf(stderr, "qs_probe: DCMD_QS_INJECT: %s\n", strerror(rc)); return -1; }
    return 0;
}

static int open_dev(const char *dev, int flags)
{
    int fd = open(dev, flags);
    if (fd == -1) {
        printf("open %s failed: %s (errno %d)\n", dev, strerror(errno), errno);
        exit(4);
    }
    return fd;
}

static int cmp_i64(const void *a, const void *b)
{
    int64_t x = *(const int64_t *)a, y = *(const int64_t *)b;
    return x < y ? -1 : x > y;
}

static double pct_ms(int64_t *v, size_t n, double p)
{
    if (n == 0) return 0.0;
    size_t i = (size_t)(p * (double)n + 0.999999);
    if (i == 0) i = 1;
    if (i > n) i = n;
    return (double)v[i - 1] / 1e6;
}

static volatile sig_atomic_t g_alarms;
static void on_alarm(int sig) { (void)sig; g_alarms++; }

static int cmd_count(int argc, char **argv)
{
    if (argc < 4) return 2;
    const char *dev = argv[2];
    double max_s = atof(argv[3]), idle_s = 2.0, delay_ms = -1.0, delay_tol = 5.0, dlv_max = -1.0;
    long expect = -1, tol = 1;
    int blocking = 0;
    for (int i = 4; i < argc; i += 2) {
        if (!strcmp(argv[i], "--blocking")) { blocking = 1; i--; continue; }
        if (i + 1 >= argc) { fprintf(stderr, "qs_probe: %s needs a value\n", argv[i]); return 2; }
        if (!strcmp(argv[i], "--expect")) expect = atol(argv[i + 1]);
        else if (!strcmp(argv[i], "--tol")) tol = atol(argv[i + 1]);
        else if (!strcmp(argv[i], "--delay-ms")) delay_ms = atof(argv[i + 1]);
        else if (!strcmp(argv[i], "--delay-tol-ms")) delay_tol = atof(argv[i + 1]);
        else if (!strcmp(argv[i], "--idle-s")) idle_s = atof(argv[i + 1]);
        else if (!strcmp(argv[i], "--dlv-max-ms")) dlv_max = atof(argv[i + 1]);
        else { fprintf(stderr, "qs_probe: unknown option %s\n", argv[i]); return 2; }
    }
    int fd = open_dev(dev, O_RDONLY);
    size_t cap = 200000, n = 0;
    int64_t *lat = malloc(cap * sizeof *lat), *err = malloc(cap * sizeof *err), *dlv = malloc(cap * sizeof *dlv);
    if (!lat || !err || !dlv) return 2;
    uint32_t last_seq = 0, seq_gaps = 0, gap_flags = 0, intr = 0;
    uint64_t t_start = qs_now_ns(), t_last = 0;
    if (blocking) {   /* 200 ms SIGALRM ticks interrupt the parked read() to check deadlines */
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_handler = on_alarm;        /* no SA_RESTART: read() returns EINTR */
        sigaction(SIGALRM, &sa, NULL);
        struct itimerval it = { { 0, 200000 }, { 0, 200000 } };
        setitimer(ITIMER_REAL, &it, NULL);
    }
    for (;;) {
        uint64_t now = qs_now_ns();
        double el = (double)(now - t_start) / 1e9;
        if (el >= max_s) break;
        if (n > 0 && (double)(now - t_last) / 1e9 >= idle_s) break;
        if (!blocking) {
            double wait = max_s - el;
            if (n > 0 && wait > idle_s) wait = idle_s;
            struct timeval tv = { (time_t)wait, (suseconds_t)((wait - (double)(time_t)wait) * 1e6) };
            fd_set rf;
            FD_ZERO(&rf);
            FD_SET(fd, &rf);
            int r = select(fd + 1, &rf, NULL, NULL, &tv);
            if (r == -1) { if (errno == EINTR) continue; perror("qs_probe: select"); return 2; }
            if (r == 0) continue;
        }
        qs_pkt_t p;
        ssize_t got = read(fd, &p, sizeof p);
        if (got == -1 && errno == EINTR) { intr++; continue; }   /* blocking mode: deadline check */
        if (got != (ssize_t)sizeof p) { perror("qs_probe: read"); return 2; }
        uint64_t t_read = qs_wall_ns();
        t_last = qs_now_ns();
        if (n > 0 && p.seq != last_seq + 1) seq_gaps++;
        if (p.flags & QS_H_GAP) gap_flags++;
        last_seq = p.seq;
        if (n < cap) {
            lat[n] = (int64_t)(p.t_arrival_ns - p.t_origin_ns);
            int64_t e = lat[n] - (int64_t)(delay_ms * 1e6);
            err[n] = e < 0 ? -e : e;
            dlv[n] = (int64_t)(t_read - p.t_arrival_ns);
            n++;
        }
    }
    if (blocking) {
        struct itimerval off = { { 0, 0 }, { 0, 0 } };
        setitimer(ITIMER_REAL, &off, NULL);
    }
    close(fd);
    qsort(lat, n, sizeof *lat, cmp_i64);
    qsort(err, n, sizeof *err, cmp_i64);
    qsort(dlv, n, sizeof *dlv, cmp_i64);
    double p99err = pct_ms(err, n, 0.99), p99dlv = pct_ms(dlv, n, 0.99);
    printf("count=%zu seq_gaps=%u gap_flags=%u lat_p50_ms=%.3f lat_p99_ms=%.3f lat_max_ms=%.3f",
           n, seq_gaps, gap_flags, pct_ms(lat, n, 0.50), pct_ms(lat, n, 0.99), n ? (double)lat[n - 1] / 1e6 : 0.0);
    if (delay_ms >= 0) printf(" err_p99_ms=%.3f", p99err);
    printf(" dlv_p99_ms=%.3f mode=%s intr=%u dlv_p50_ms=%.3f dlv_max_ms=%.3f\n", p99dlv, blocking ? "blocking" : "select", intr,
           pct_ms(dlv, n, 0.50), n ? (double)dlv[n - 1] / 1e6 : 0.0);
    int ok = 1;
    if (expect >= 0 && labs((long)n - expect) > tol) { printf("FAIL count %zu not %ld +/- %ld\n", n, expect, tol); ok = 0; }
    if (delay_ms >= 0 && p99err > delay_tol) { printf("FAIL p99 |latency - %.1f ms| = %.3f ms > %.1f ms\n", delay_ms, p99err, delay_tol); ok = 0; }
    if (dlv_max >= 0 && p99dlv > dlv_max) { printf("FAIL delivery p99 %.3f ms > %.1f ms (select() woke this reader late)\n", p99dlv, dlv_max); ok = 0; }
    free(lat); free(err); free(dlv);
    return ok ? 0 : 1;
}

static int cmd_health(int argc, char **argv)
{
    if (argc < 3) return 2;
    int fd = open_dev(argv[2], O_RDONLY);
    qs_health_info_t hi;
    if (get_health(fd, &hi)) return 2;
    printf("flags=");
    print_flags(hi.flags);
    printf(" inject=%u last_seq=%u pkts_in=%u pkts_gap=%u dropped=%u rejected=%u readers=%u reader_lost=%u\n",
           hi.inject, hi.last_seq, hi.pkts_in, hi.pkts_gap, hi.pkts_dropped, hi.pkts_rejected, hi.readers, hi.reader_lost);
    close(fd);
    return 0;
}

static int cmd_write(int argc, char **argv)
{
    if (argc < 4) return 2;
    const char *dev = argv[2];
    long as_uid = -1;
    double origin_ms = 0.0;
    int i = 3;
    for (; i + 1 < argc && argv[i][0] == '-' && argv[i][1] == '-'; i += 2) {
        if (!strcmp(argv[i], "--as-uid")) as_uid = atol(argv[i + 1]);
        else if (!strcmp(argv[i], "--origin-ms")) origin_ms = atof(argv[i + 1]);
        else { fprintf(stderr, "qs_probe: unknown option %s\n", argv[i]); return 2; }
    }
    if (i >= argc) return 2;
    if (as_uid >= 0 && setuid((uid_t)as_uid) == -1) { perror("qs_probe: setuid"); return 2; }
    int fd = open_dev(dev, O_WRONLY);
    for (; i < argc; i++) {
        qs_pkt_t p;
        memset(&p, 0, sizeof p);
        p.seq = (uint32_t)strtoul(argv[i], NULL, 10);
        p.n = QS_PKT_MAX;
        uint64_t now = qs_wall_ns();
        p.t_origin_ns = (uint64_t)((int64_t)now + (int64_t)(origin_ms * 1e6));
        p.t_arrival_ns = now;
        for (int k = 0; k < QS_PKT_MAX; k++) {
            float v = 1e-4f * (float)((p.seq * 10u + (uint32_t)k) % 7u);
            p.z[k] = v; p.n_[k] = -v; p.e[k] = 0.5f * v;
        }
        if (write(fd, &p, sizeof p) != (ssize_t)sizeof p) {
            printf("write seq %u failed: %s (errno %d)\n", p.seq, strerror(errno), errno);
            return 2;
        }
        qs_health_info_t hi;
        if (get_health(fd, &hi)) return 2;
        printf("seq=%u flags=", p.seq);
        print_flags(hi.flags);
        printf("\n");
    }
    close(fd);
    return 0;
}

static int cmd_inject(int argc, char **argv)
{
    if (argc < 4) return 2;
    int fd = open_dev(argv[2], O_RDONLY);
    int r = do_inject(fd, argv[3]);
    close(fd);
    if (r == 0) printf("inject %s ok\n", argv[3]);
    return r == 0 ? 0 : 1;
}

static int cmd_wait_flag(int argc, char **argv)
{
    if (argc < 5) return 2;
    int flag = flag_of(argv[3]);
    long timeout_ms = atol(argv[4]);
    if (!flag) { fprintf(stderr, "qs_probe: unknown flag %s\n", argv[3]); return 2; }
    int fd = open_dev(argv[2], O_RDONLY);
    if (argc >= 7 && !strcmp(argv[5], "--inject") && do_inject(fd, argv[6]) != 0) return 2;
    uint64_t t0 = qs_now_ns();
    for (;;) {
        qs_health_info_t hi;
        if (get_health(fd, &hi)) return 2;
        double el = (double)(qs_now_ns() - t0) / 1e6;
        if (hi.flags & flag) { printf("%s set after %.1f ms\n", argv[3], el); close(fd); return 0; }
        if (el > (double)timeout_ms) { printf("FAIL %s not set within %ld ms\n", argv[3], timeout_ms); close(fd); return 1; }
        struct timespec ts = { 0, 10000000 };
        nanosleep(&ts, NULL);
    }
}

static int cmd_read_intr(int argc, char **argv)
{
    if (argc < 4) return 2;
    long ms = atol(argv[3]);
    int fd = open_dev(argv[2], O_RDONLY);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_alarm;            /* no SA_RESTART */
    sigaction(SIGALRM, &sa, NULL);
    struct itimerval it = { { 0, 0 }, { ms / 1000, (ms % 1000) * 1000 } };
    setitimer(ITIMER_REAL, &it, NULL);
    uint64_t t0 = qs_now_ns();
    qs_pkt_t p;
    ssize_t r = read(fd, &p, sizeof p);
    int err = errno;
    double el = (double)(qs_now_ns() - t0) / 1e6;
    close(fd);
    if (r == -1 && err == EINTR) { printf("read returned EINTR after %.1f ms\n", el); return 0; }
    printf("FAIL read returned %zd (%s) after %.1f ms, expected EINTR\n", r, r == -1 ? strerror(err) : "data", el);
    return 1;
}

typedef struct { int fd; ssize_t r; int err; } rc_arg_t;
static void *reader_thread(void *a)
{
    rc_arg_t *x = a;
    qs_pkt_t p;
    x->r = read(x->fd, &p, sizeof p);
    x->err = errno;
    return NULL;
}

static int cmd_read_close(int argc, char **argv)
{
    if (argc < 3) return 2;
    int use_dup = argc >= 4 && !strcmp(argv[3], "--dup");
    int fd = open_dev(argv[2], O_RDONLY);
    int rfd = use_dup ? dup(fd) : fd;
    if (rfd == -1) { perror("qs_probe: dup"); return 2; }
    rc_arg_t x = { rfd, 0, 0 };
    pthread_t t;
    pthread_create(&t, NULL, reader_thread, &x);
    struct timespec ts = { 0, 300000000 };
    nanosleep(&ts, NULL);
    close(rfd);                          /* the parked read must be released */
    uint64_t t0 = qs_now_ns();
    pthread_join(t, NULL);
    double el = (double)(qs_now_ns() - t0) / 1e6;
    if (use_dup) close(fd);
    if (x.r == -1 && x.err == EBADF) { printf("parked read released with EBADF %.1f ms after close%s\n", el, use_dup ? " (dup)" : ""); return 0; }
    printf("FAIL parked read returned %zd (%s), expected EBADF\n", x.r, x.r == -1 ? strerror(x.err) : "data");
    return 1;
}

/* ---- asset status tracking (listen) */
#define PA_MAX 16
typedef struct {
    char id[QS_ASSET_ID_MAX];
    int used, kind, state, level, wd, fault, cmd_src, wd_age_ms, wd_accel, have_wd_speed;
    uint32_t n, wd_trips, safe_n;
    float speed, wd_speed;
    uint64_t t_cmd2, last_safe, last_safe_cmd;
    char states[160];
} pa_t;
static pa_t g_pa[PA_MAX];
static uint64_t g_t_dec2;               /* latest level-2 t_decision */
static volatile sig_atomic_t g_mark;
static int g_mark_n;
static void on_usr1(int sig) { (void)sig; g_mark = 1; }

static void pa_update(const qs_status_t *st)
{
    pa_t *p = NULL;
    for (int i = 0; i < PA_MAX && !p; i++)
        if (g_pa[i].used && !strncmp(g_pa[i].id, st->u.asset.id, QS_ASSET_ID_MAX)) p = &g_pa[i];
    for (int i = 0; i < PA_MAX && !p; i++)
        if (!g_pa[i].used) {
            p = &g_pa[i];
            memset(p, 0, sizeof *p);
            p->used = 1;
            p->state = -1;
            p->wd_age_ms = -1;
            memcpy(p->id, st->u.asset.id, QS_ASSET_ID_MAX);
            p->id[QS_ASSET_ID_MAX - 1] = 0;
        }
    if (!p) return;
    const struct qs_asset_st *a = &st->u.asset;
    p->n++;
    if (a->state != p->state) {
        const char *nm = qs_asset_state_name(a->kind, a->state);
        size_t len = strlen(p->states);
        if (len + strlen(nm) + 2 < sizeof p->states) snprintf(p->states + len, sizeof p->states - len, "%s%s", len ? ">" : "", nm);
    }
    if (a->wd && !p->wd) { p->wd_trips++; if (p->wd_age_ms < 0) p->wd_age_ms = a->hb_age_ms; }
    if (a->wd) {
        if (p->have_wd_speed && a->speed_kmh > p->wd_speed + 0.05f) p->wd_accel = 1;
        p->wd_speed = a->speed_kmh;
        p->have_wd_speed = 1;
    } else p->have_wd_speed = 0;
    if (a->cmd_level == 2 && a->t_cmd_ns && !p->t_cmd2) { p->t_cmd2 = a->t_cmd_ns; p->cmd_src = a->cmd_src; }
    if (a->t_safe_ns && a->t_safe_ns != p->last_safe) { p->safe_n++; p->last_safe = a->t_safe_ns; p->last_safe_cmd = a->t_cmd_ns; }
    p->kind = a->kind; p->state = a->state; p->level = a->level; p->wd = a->wd; p->fault = a->fault; p->speed = a->speed_kmh;
}

static void pa_print_block(void)
{
    g_mark_n++;
    printf("mark n=%d\n", g_mark_n);
    for (int i = 0; i < PA_MAX; i++) {
        pa_t *p = &g_pa[i];
        if (!p->used || !p->n) continue;
        long long d2c = p->t_cmd2 && g_t_dec2 ? (long long)((int64_t)(p->t_cmd2 - g_t_dec2) / 1000) : -1;
        double safe_ms = p->last_safe && p->last_safe_cmd && p->last_safe >= p->last_safe_cmd
                             ? (double)(p->last_safe - p->last_safe_cmd) / 1e6 : -1.0;
        printf("asset id=%s kind=%s n=%u state=%s level=%d wd=%d fault=%d speed10=%d states=%s wd_trips=%u wd_age_ms=%d"
               " wd_accel=%d d2c_us=%lld cmd_src=%d safe_n=%u safe_ms=%.1f\n",
               p->id, qs_asset_kind_name(p->kind), p->n, qs_asset_state_name(p->kind, p->state), p->level, p->wd, p->fault,
               (int)(p->speed * 10.0f + 0.5f), p->states[0] ? p->states : "-", p->wd_trips, p->wd_age_ms, p->wd_accel, d2c,
               p->cmd_src, p->safe_n, safe_ms);
        /* next block: keep the identity and the last state (so a change is a change), reset the rest */
        int kind = p->kind, state = p->state, wd = p->wd;
        char id[QS_ASSET_ID_MAX];
        memcpy(id, p->id, sizeof id);
        memset(p, 0, sizeof *p);
        p->used = 1; p->kind = kind; p->state = state; p->wd = wd; p->wd_age_ms = -1;
        memcpy(p->id, id, sizeof id);
        snprintf(p->states, sizeof p->states, "%s", qs_asset_state_name(kind, state));
    }
    printf("end n=%d\n", g_mark_n);
}

static int cmd_listen(int argc, char **argv)
{
    if (argc < 4) return 2;
    const char *name = argv[2];
    double secs = atof(argv[3]);
    int hang = argc >= 5 && !strcmp(argv[4], "--hang");
    name_attach_t *att = name_attach(NULL, name, 0);
    if (!att) { printf("FAIL name_attach %s: %s\n", name, strerror(errno)); return 2; }
    uint32_t ticks = 0, rstart = 0, rend = 0, rabort = 0, health = 0, other = 0, held = 0;
    uint32_t hb = 0, decp = 0, trigp = 0, st_dec = 0, st_trig = 0, esc_acc = 0, fb_on = 0, set_ok = 0, set_rej = 0;
    uint32_t p_drop = 0, s_veto = 0, g_veto = 0, st_lost = 0, st_open = 0;
    uint32_t fc = 0;                      /* QS_ST_FORECAST: count, then the LATEST event's forecast */
    int fc_kind = -1, fc_reason = -1, fc_level = -1, fc_esc = -1, fc_ver = -1, fc_src = -1;
    long long fc_seq = -1;
    long long fc_lat_ms = -1, fc_win_ms = -1;
    double fc_est = -1;
    int drop_euid = -1, drop_err = -1;
    uint32_t esc_rej[8] = { 0 };
    int dec_max = -1, dec_last = -1, st_max = -1, st_mode = -1, st_fb = -1, st_ai = -1;
    long long st_lat_ms = -1;
    uint64_t hb_last = 0, hb_gap = 0;
    uint64_t end = qs_now_ns() + (uint64_t)(secs * 1e9);
    union { struct _pulse pulse; uint16_t type; qs_status_t st; qs_replay_status_t rs;
            qs_decision_status_t ds; qs_det_note_t dn; qs_forecast_status_t fs; char buf[512]; } m;
    struct sigaction usr;
    memset(&usr, 0, sizeof usr);
    usr.sa_handler = on_usr1;             /* no SA_RESTART: MsgReceive returns EINTR */
    sigaction(SIGUSR1, &usr, NULL);
    int assets_seen = 0;
    for (;;) {
        if (g_mark) { g_mark = 0; pa_print_block(); }
        uint64_t now = qs_now_ns();
        if (now >= end) break;
        uint64_t to = end - now;
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &to, NULL);
        rcvid_t rcvid = MsgReceive(att->chid, &m, sizeof m, NULL);
        if (rcvid == -1) { if (errno == ETIMEDOUT) break; if (errno == EINTR) continue; perror("qs_probe: MsgReceive"); break; }
        if (rcvid == 0) {
            if (m.pulse.code == QS_PC_TICK) ticks++;
            else if (m.pulse.code == QS_PC_HEARTBEAT) {
                uint64_t t = qs_now_ns();
                if (hb_last && t - hb_last > hb_gap) hb_gap = t - hb_last;
                hb_last = t;
                hb++;
            } else if (m.pulse.code == QS_PC_DECISION) {
                int v = (int)QS_PV_LO(m.pulse.value.sival_int);   /* forecaster form packs a seq above */
                decp++; dec_last = v; if (v > dec_max) dec_max = v;
            } else if (m.pulse.code == QS_PC_TRIGGER) trigp++;
            else if (m.pulse.code == _PULSE_CODE_DISCONNECT) ConnectDetach(m.pulse.scoid);
            continue;
        }
        if (m.type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }   /* name_open() */
        if (m.type == QS_ST_REPLAY) {
            if (m.rs.phase == QS_REPLAY_START) rstart++;
            else if (m.rs.phase == QS_REPLAY_END) rend++;
            else rabort++;
        } else if (m.type == QS_ST_HEALTH) health++;
        else if (m.type == QS_ST_ASSET) { pa_update(&m.st); assets_seen = 1; }
        else if (m.type == QS_ST_DECISION) {
            st_dec++;
            if (m.ds.level == 2) g_t_dec2 = m.ds.t_ns;
            if (m.ds.level > st_max) st_max = m.ds.level;
            if (m.ds.level == 2 && st_lat_ms < 0) {
                st_lat_ms = (long long)((int64_t)(m.ds.t_ns - m.ds.event_ns) / 1000000);
                st_mode = m.ds.mode; st_fb = m.ds.mode_fallback; st_ai = m.ds.escalated_by_ai;
            }
            if (st_mode < 0 && st_lat_ms < 0) { st_fb = m.ds.mode_fallback; }   /* level-1 only so far */
        } else if (m.type == QS_ST_TRIGGER) st_trig++;
        else if (m.type == QS_ST_DETNOTE) {
            if (m.dn.kind == QS_DN_ESC_ACCEPTED) esc_acc++;
            else if (m.dn.kind == QS_DN_ESC_REJECTED && m.dn.reason < 8) esc_rej[m.dn.reason]++;
            else if (m.dn.kind == QS_DN_FALLBACK && m.dn.a == 1) fb_on++;
            else if (m.dn.kind == QS_DN_SETTINGS) { if (m.dn.a) set_ok++; else set_rej++; }
            else if (m.dn.kind == QS_DN_PULSE_DROPPED) { p_drop++; drop_euid = m.dn.b; drop_err = m.dn.reason; }
            else if (m.dn.kind == QS_DN_GLITCH_VETO) g_veto++;
            else if (m.dn.kind == QS_DN_SPIKE_VETO) s_veto++;
            else if (m.dn.kind == QS_DN_STATION) { if (m.dn.a) st_open++; else st_lost++; }
        }
        else if (m.type == QS_ST_FORECAST) {
            fc++;
            if ((long long)m.fs.event_seq != fc_seq) {      /* a new event: its first forecast status */
                fc_seq = m.fs.event_seq; fc_src = m.fs.source;
                fc_kind = m.fs.kind; fc_reason = m.fs.reason; fc_level = m.fs.level; fc_esc = m.fs.escalated;
                fc_ver = m.fs.model_version; fc_est = (double)m.fs.est_mmi;
                fc_lat_ms = fc_win_ms = -1;
                if (m.fs.t_trigger_ns) {
                    fc_lat_ms = (long long)((int64_t)(m.fs.t_ns - m.fs.t_trigger_ns) / 1000000);
                    fc_win_ms = (long long)((int64_t)(m.fs.t_data_ns - m.fs.t_trigger_ns) / 1000000);
                }
            } else if (m.fs.escalated) fc_esc = 1;          /* the same event's escalation update */
        }
        else if (m.type > _IO_MAX) other++;
        else { MsgError(rcvid, ENOSYS); continue; }
        if (hang) held++;                 /* never reply: the sender stays blocked */
        else MsgReply(rcvid, EOK, NULL, 0);
    }
    printf("ticks=%u replay_start=%u replay_end=%u replay_abort=%u health=%u other=%u held=%u"
           " hb=%u hb_max_gap_ms=%.1f dec_pulses=%u dec_max=%d dec_last=%d trig_pulses=%u"
           " st_dec=%u st_max_level=%d st_lat_ms=%lld st_mode=%d st_fallback=%d st_ai=%d st_trig=%u"
           " esc_acc=%u esc_rej_r1=%u esc_rej_r2=%u esc_rej_r3=%u esc_rej_r4=%u esc_rej_r5=%u fb_on=%u"
           " settings_ok=%u settings_rej=%u pulse_dropped=%u drop_euid=%d drop_err=%d spike_veto=%u glitch_veto=%u st_lost=%u st_opened=%u"
           " fc=%u fc_seq=%lld fc_src=%d fc_kind=%d fc_reason=%d fc_level=%d fc_esc=%d fc_ver=%d fc_est=%.2f fc_lat_ms=%lld"
           " fc_win_ms=%lld\n",
           ticks, rstart, rend, rabort, health, other, held, hb, (double)hb_gap / 1e6, decp, dec_max, dec_last,
           trigp, st_dec, st_max, st_lat_ms, st_mode, st_fb, st_ai, st_trig, esc_acc, esc_rej[1], esc_rej[2],
           esc_rej[3], esc_rej[4], esc_rej[5], fb_on, set_ok, set_rej, p_drop, drop_euid, drop_err, s_veto, g_veto, st_lost, st_open,
           fc, fc_seq, fc_src, fc_kind, fc_reason, fc_level, fc_esc, fc_ver, fc_est, fc_lat_ms, fc_win_ms);
    if (assets_seen) pa_print_block();
    return 0;
}

static int cmd_pulse(int argc, char **argv)
{
    if (argc < 5) return 2;
    int first = argc > 6 && !strcmp(argv[6], "--connect-first");
    if (argc > 6 && !first) return 2;
    int coid = -1;
    if (first) {                                   /* connect as root, then become uid */
        coid = name_open(argv[2], 0);
        if (coid == -1) { printf("FAIL name_open %s (as root): %s\n", argv[2], strerror(errno)); return 1; }
    }
    if (argc > 5) {
        uid_t uid = (uid_t)atol(argv[5]);
        if (procmgr_ability(0, PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_CONNECTION, PROCMGR_AID_EOL) != EOK)
            printf("note procmgr_ability(CONNECTION) failed\n");
        if (setuid(uid) == -1) { printf("FAIL setuid %u: %s\n", (unsigned)uid, strerror(errno)); return 1; }
    }
    if (!first) coid = name_open(argv[2], 0);
    if (coid == -1) { printf("FAIL name_open %s: %s\n", argv[2], strerror(errno)); return 1; }
    int code = atoi(argv[3]), value = atoi(argv[4]);
    if (MsgSendPulse(coid, -1, code, value) == -1) { printf("FAIL MsgSendPulse: %s\n", strerror(errno)); name_close(coid); return 1; }
    printf("pulse sent name=%s code=%d value=%d euid=%u%s\n", argv[2], code, value, (unsigned)geteuid(),
           first ? " connected_as=0" : "");
    /* linger: the receiver identifies the sender (ConnectClientInfo on the pulse's scoid) only
     * while this connection exists */
    struct timespec ts = { 0, 200000000L };
    nanosleep(&ts, NULL);
    name_close(coid);
    return 0;
}

/* ------------------------------------------------------------------ fill (reader slots) */
static int cmd_fill(int argc, char **argv)
{
    if (argc < 7) return 2;
    int n = atoi(argv[3]), secs = atoi(argv[4]);
    uid_t uid = (uid_t)atol(argv[5]);
    gid_t gid = (gid_t)atol(argv[6]);
    if (setgroups(0, NULL) == -1 || setgid(gid) == -1 || setuid(uid) == -1) { printf("FAIL drop to %u/%u: %s\n", (unsigned)uid, (unsigned)gid, strerror(errno)); return 1; }
    int fds[64], k = 0, err = 0;
    if (n > 64) n = 64;
    for (int i = 0; i < n; i++) {
        int fd = open(argv[2], O_RDONLY | O_NONBLOCK);
        if (fd < 0) { err = errno; break; }
        fds[k++] = fd;
    }
    printf("fill uid=%u opened=%d refused=%s\n", (unsigned)uid, k, err == EBUSY ? "EBUSY" : err == EACCES ? "EACCES" : err == EPERM ? "EPERM" : err ? strerror(err) : "none");
    fflush(stdout);
    sleep((unsigned)secs);
    for (int i = 0; i < k; i++) close(fds[i]);
    return 0;
}

static const char *ename(int e) { return e == 0 ? "ok" : e == EACCES ? "EACCES" : e == EBUSY ? "EBUSY" : e == EPERM ? "EPERM" : strerror(e); }

static int cmd_noaccess(int argc, char **argv)
{
    if (argc < 5) return 2;
    uid_t uid = (uid_t)atol(argv[3]);
    gid_t gid = (gid_t)atol(argv[4]);
    if (setgroups(0, NULL) == -1 || setgid(gid) == -1 || setuid(uid) == -1) { printf("FAIL drop: %s\n", strerror(errno)); return 1; }
    struct stat sb;
    int e1 = stat(argv[2], &sb) == 0 ? 0 : errno;
    int fd = open(argv[2], O_ACCMODE);              /* QNX: ioflag = (oflag + 1) & 7 = 0: no access mode */
    int e2 = fd >= 0 ? 0 : errno;
    char pr[192] = "none";
    if (fd >= 0) {                                   /* N4-1, S2 L2: notification of ANY kind on it must fail */
        static const struct { short ev; const char *nm; } evs[] = {
            { POLLIN, "POLLIN" }, { POLLOUT, "POLLOUT" }, { POLLRDBAND, "POLLRDBAND" }, { POLLPRI, "POLLPRI" } };
        int nfail = 0;
        char armed[192] = "";
        for (size_t k = 0; k < sizeof evs / sizeof evs[0]; k++) {
            struct pollfd pf = { fd, evs[k].ev, 0 };
            int r = poll(&pf, 1, 100);
            if (r < 0 || (r > 0 && (pf.revents & (POLLERR | POLLNVAL)))) nfail++;
            else {
                size_t l = strlen(armed);
                snprintf(armed + l, sizeof armed - l, "%s%s:r=%d,revents=0x%x", l ? " " : "", evs[k].nm, r, (unsigned)pf.revents);
            }
        }
        if (nfail == (int)(sizeof evs / sizeof evs[0])) snprintf(pr, sizeof pr, "fail");
        else snprintf(pr, sizeof pr, "armed(%s)", armed);   /* the smoke test counts anything but poll=fail as bad */
        close(fd);
    }
    printf("noaccess uid=%u stat=%s open=%s poll=%s\n", (unsigned)uid, ename(e1), ename(e2), pr);
    return 0;
}

static int cmd_openloop(int argc, char **argv)
{
    if (argc < 6) return 2;
    uid_t uid = (uid_t)atol(argv[3]);
    gid_t gid = (gid_t)atol(argv[4]);
    long ms = atol(argv[5]);
    if (setgroups(0, NULL) == -1 || setgid(gid) == -1 || setuid(uid) == -1) { printf("FAIL drop: %s\n", strerror(errno)); return 1; }
    struct timespec t0, t;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    long tries = 0, opened = 0, eacces = 0, other = 0;
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &t);
        if ((t.tv_sec - t0.tv_sec) * 1000L + (t.tv_nsec - t0.tv_nsec) / 1000000L >= ms) break;
        int fd = open(argv[2], O_RDONLY);
        tries++;
        if (fd >= 0) { opened++; close(fd); }
        else if (errno == EACCES) eacces++;
        else other++;
    }
    printf("openloop uid=%u tries=%ld opened=%ld eacces=%ld other=%ld\n", (unsigned)uid, tries, opened, eacces, other);
    return 0;
}

/* ------------------------------------------------------------------ tcp (statusd client) */
static int tcp_open(const char *ip, const char *port)   /* -1 with errno set */
{
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)atoi(port));
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) { errno = EINVAL; return -1; }
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (connect(fd, (struct sockaddr *)&sa, sizeof sa) != 0) { int e = errno; close(fd); errno = e; return -1; }
    return fd;
}

/* stdin -> socket: whatever bytes are there, with read(2). Not stdio: poll() on fd 0 and a FILE buffer
 * disagree about what is pending (fgets read every piped line at once and poll then saw nothing until
 * EOF). Returns 0 at EOF (or a read error), 1 otherwise. */
static int pump_stdin(int fd)
{
    char in[4096];
    ssize_t r = read(0, in, sizeof in);
    if (r < 0 && errno == EINTR) return 1;
    if (r <= 0) return 0;
    (void)!send(fd, in, (size_t)r, MSG_NOSIGNAL);
    return 1;
}

static int cmd_raw(int argc, char **argv)
{
    if (argc < 5) return 2;
    double secs = atof(argv[4]);
    int fd = tcp_open(argv[2], argv[3]);
    if (fd < 0) { fprintf(stderr, "qs_probe: raw: connect %s:%s: %s\n", argv[2], argv[3], strerror(errno)); return 3; }
    uint64_t t0 = qs_now_ns(), stop_at = t0 + (uint64_t)(secs * 1e9);
    int in_eof = 0, closed = 0;
    char buf[4096];
    for (;;) {
        uint64_t now = qs_now_ns();
        if (now >= stop_at) break;
        uint64_t left_ms = (stop_at - now) / 1000000ull;
        struct pollfd pf[2] = { { fd, POLLIN, 0 }, { 0, POLLIN, 0 } };
        nfds_t np = in_eof ? 1 : 2;
        if (poll(pf, np, left_ms > 100 ? 100 : (int)left_ms + 1) < 0) { if (errno == EINTR) continue; break; }
        if (np == 2 && (pf[1].revents & (POLLIN | POLLHUP | POLLERR)) && !pump_stdin(fd)) in_eof = 1;
        if (!(pf[0].revents & (POLLIN | POLLHUP | POLLERR))) continue;
        ssize_t r = recv(fd, buf, sizeof buf, 0);
        if (r <= 0) { closed = 1; break; }
        fwrite(buf, 1, (size_t)r, stdout);
        fflush(stdout);
    }
    fprintf(stderr, "qs_probe: raw: %s after %llu ms%s\n", closed ? "peer closed" : "deadline",
            (unsigned long long)((qs_now_ns() - t0) / 1000000ull), closed ? "" : ", still open");
    close(fd);
    return 0;
}
static int json_field(const char *line, const char *key, char *out, size_t cap)   /* "key":"value" */
{
    char pat[48];
    snprintf(pat, sizeof pat, "\"%s\":\"", key);
    const char *p = strstr(line, pat);
    if (!p) return -1;
    p += strlen(pat);
    size_t n = 0;
    while (p[n] && p[n] != '"' && n + 1 < cap) { out[n] = p[n]; n++; }
    out[n] = 0;
    return p[n] == '"' ? (int)n : -1;
}

static void mac_hex(const char *tok, const char *const *parts, int n, char *out)
{
    const void *pp[9];
    size_t ll[9];
    int k = 0;
    for (int i = 0; i < n; i++) {
        if (i) { pp[k] = "|"; ll[k++] = 1; }
        pp[k] = parts[i];
        ll[k++] = strlen(parts[i]);
    }
    uint8_t d[QS_SHA256_LEN];
    qs_hmac_sha256_v(tok, strlen(tok), pp, ll, k, d);
    qs_hex(d, sizeof d, out);
}

static int cmd_tcp(int argc, char **argv)
{
    if (argc < 6) return 2;
    int bad_mac = argc > 6 && !strcmp(argv[6], "--bad-mac"), raw = argc > 6 && !strcmp(argv[6], "--raw-token");
    int secs = atoi(argv[5]);
    static char env[4096], tok[300];
    FILE *f = fopen(argv[4], "r");
    if (!f) { printf("FAIL %s: %s\n", argv[4], strerror(errno)); return 1; }
    size_t en = fread(env, 1, sizeof env - 1, f);
    fclose(f);
    env[en] = 0;
    const char *t = strstr(env, "QS_TOKEN=");
    if (!t) { printf("FAIL no QS_TOKEN in %s\n", argv[4]); return 1; }
    t += 9;
    size_t tn = strcspn(t, "\r\n");
    if (tn >= sizeof tok) tn = sizeof tok - 1;
    memcpy(tok, t, tn);
    tok[tn] = 0;
    int fd = tcp_open(argv[2], argv[3]);
    if (fd < 0) {
        printf("FAIL connect %s:%s: %s\n", argv[2], argv[3], strerror(errno));
        return 1;
    }
    uint64_t t0 = qs_now_ns(), stop_at = 0, t_ans = 0;
    static char buf[1 << 16];
    size_t bn = 0;
    char chal[64] = "", boot[64] = "", cn[33] = "", line_out[512];
    int state = 0, rc = 1, in_eof = 0;              /* 0 wait challenge, 1 wait reply, 2 open */
    for (;;) {
        uint64_t now = qs_now_ns();
        if (state == 0 && now - t0 > 10ull * QS_NS_PER_S) { printf("FAIL no challenge within 10 s\n"); break; }
        if (state == 2 && now >= stop_at) break;
        struct pollfd pf[2] = { { fd, POLLIN, 0 }, { 0, POLLIN, 0 } };
        int np = state == 2 && !in_eof ? 2 : 1;
        if (poll(pf, (nfds_t)np, 100) < 0 && errno != EINTR) break;
        if (np == 2 && (pf[1].revents & (POLLIN | POLLHUP | POLLERR)) && !pump_stdin(fd)) in_eof = 1;   /* stdin -> statusd */
        if (!(pf[0].revents & (POLLIN | POLLHUP))) continue;
        ssize_t r = recv(fd, buf + bn, sizeof buf - 1 - bn, 0);
        if (r <= 0) break;                                               /* statusd closed */
        bn += (size_t)r;
        buf[bn] = 0;
        char *nl;
        while ((nl = strchr(buf, '\n'))) {
            *nl = 0;
            printf("%s\n", buf);
            fflush(stdout);
            if (state == 0 && json_field(buf, "challenge", chal, sizeof chal) == 32 && json_field(buf, "boot_id", boot, sizeof boot) == 16) {
                printf("qs_probe: challenge after %llu ms\n", (unsigned long long)((qs_now_ns() - t0) / 1000000ull));
                uint8_t rnd[16] = { 0 };
                int u = open("/dev/urandom", O_RDONLY);
                if (u >= 0) { (void)!read(u, rnd, sizeof rnd); close(u); }
                qs_hex(rnd, sizeof rnd, cn);
                char mac[65];
                const char *pc[3] = { "qs-c", chal, boot };
                mac_hex(tok, pc, 3, mac);
                if (bad_mac) mac[10] = mac[10] == '0' ? '1' : '0';
                if (raw) snprintf(line_out, sizeof line_out, "{\"auth\":\"%s\"}\n", tok);
                else snprintf(line_out, sizeof line_out, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}\n", mac, cn);
                (void)!send(fd, line_out, strlen(line_out), MSG_NOSIGNAL);
                t_ans = qs_now_ns();
                state = 1;
            } else if (state == 1 && strstr(buf, "\"type\":\"reply\"")) {
                printf("qs_probe: reply after %llu ms\n", (unsigned long long)((qs_now_ns() - t_ans) / 1000000ull));
                char proof[80] = "", want[65];
                const char *ps[4] = { "qs-s", chal, cn, boot };
                mac_hex(tok, ps, 4, want);
                if (!strstr(buf, "\"ok\":true")) { printf("qs_probe: auth refused\n"); state = 3; }
                else if (json_field(buf, "server_proof", proof, sizeof proof) == 64 && !strcmp(proof, want)) {
                    printf("qs_probe: server_proof ok\n");
                    rc = 0;
                    state = 2;
                    stop_at = qs_now_ns() + (uint64_t)secs * QS_NS_PER_S;
                } else { printf("qs_probe: server_proof MISMATCH\n"); rc = 1; state = 3; }
            }
            size_t used = (size_t)(nl - buf) + 1;
            memmove(buf, nl + 1, bn - used + 1);
            bn -= used;
        }
        if (state == 3) break;
    }
    close(fd);
    memset(tok, 0, sizeof tok);
    return rc;
}

static int cmd_qsr(int argc, char **argv)
{
    if (argc < 3) return 2;
    qs_qsr_t q;
    const char *err = "?";
    if (qs_qsr_load(argv[2], &q, &err) != 0) { fprintf(stderr, "qs_probe: %s: %s\n", argv[2], err); return 1; }
    printf("id=%s.%s n=%u rate_hz=%u link_delay_ms=%u t0_ns=%llu\n", q.net, q.sta, q.n, q.rate_hz,
           q.link_delay_ms, (unsigned long long)q.t0_ns);
    qs_qsr_free(&q);
    return 0;
}

int main(int argc, char **argv)
{
    setvbuf(stdout, NULL, _IOLBF, 0);
    int rc = 2;
    if (argc >= 2) {
        if (!strcmp(argv[1], "count")) rc = cmd_count(argc, argv);
        else if (!strcmp(argv[1], "health")) rc = cmd_health(argc, argv);
        else if (!strcmp(argv[1], "write")) rc = cmd_write(argc, argv);
        else if (!strcmp(argv[1], "inject")) rc = cmd_inject(argc, argv);
        else if (!strcmp(argv[1], "wait-flag")) rc = cmd_wait_flag(argc, argv);
        else if (!strcmp(argv[1], "qsr")) rc = cmd_qsr(argc, argv);
        else if (!strcmp(argv[1], "read-intr")) rc = cmd_read_intr(argc, argv);
        else if (!strcmp(argv[1], "read-close")) rc = cmd_read_close(argc, argv);
        else if (!strcmp(argv[1], "listen")) rc = cmd_listen(argc, argv);
        else if (!strcmp(argv[1], "pulse")) rc = cmd_pulse(argc, argv);
        else if (!strcmp(argv[1], "tcp")) rc = cmd_tcp(argc, argv);
        else if (!strcmp(argv[1], "raw")) rc = cmd_raw(argc, argv);
        else if (!strcmp(argv[1], "fill")) rc = cmd_fill(argc, argv);
        else if (!strcmp(argv[1], "noaccess")) rc = cmd_noaccess(argc, argv);
        else if (!strcmp(argv[1], "openloop")) rc = cmd_openloop(argc, argv);
        else if (!strcmp(argv[1], "sleep-ms") && argc > 2) {   /* the target's sleep takes whole seconds */
            long ms = atol(argv[2]);
            struct timespec ts = { ms / 1000, (ms % 1000) * 1000000L };
            while (nanosleep(&ts, &ts) == -1 && errno == EINTR) { }
            rc = 0;
        }
    }
    if (rc == 2 && argc < 3) fprintf(stderr, "usage: see the header of tools/qs_probe.c\n");
    return rc;
}
