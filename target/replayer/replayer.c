/* replayer: true-timing replay of a corpus event into the station devices (QNX 8.0).
 *
 *   replayer -e <event_id> -c <corpus_dir> [--speed 1.0] [--duration S] [--uid N] [--gid N]
 *            [--prio 67] [--lead-ms 200]
 *
 * Loads every .qsr file in <corpus_dir>/<event_id> (sorted by name; at most 32), opens
 * /dev/qs/station/<NET>.<STA> for writing (station_rm must already serve it), then replays the
 * record shifted to "now" (schedule.h): packet k of a station is written at
 *   t_origin(k) + link_delay_ms   (t_origin(k) = replay start wall time + 100 ms * k),
 * with t_arrival_ns stamped with the wall time of the write. Packets holding NaN samples (corpus
 * gaps) are not written; their seq is consumed, so station_rm raises QS_H_GAP on the next one.
 *
 * Timing: one POSIX timer per station (timer_create on CLOCK_MONOTONIC, SIGEV_PULSE into a
 * private channel, code QS_PC_DATA, value = station index), first expiry at that station's first
 * due time (absolute) and then every 100 ms / speed, so each station's 100 ms grid is phased by
 * its own link delay. A pulse writes every packet of that station that is due (catching up if
 * a pulse was late). A separate 100 ms timer drives QS_PC_TICK.
 *
 * --speed is a uniform time-lapse: origins, the link delay and delivery all scale by 1/speed
 * (a 40 ms link appears as 20 ms at --speed 2). Timing claims are made at speed 1 only.
 *
 * Who gets what (never blocking the replay loop; see common/qs_link.h):
 *   QS_PC_TICK pulse (value = tick index, 100 ms of record time each) -> qs/detector, if it
 *     exists. The connection is opened by a link thread (retried once per second; an absent
 *     detector is not an error); the replay loop only calls MsgSendPulse. It lets the detector
 *     run its time-based checks in step with the replay even while no packet arrives.
 *   qs_replay_status_t QS_REPLAY_START before the first packet and QS_REPLAY_END (or _ABORT on
 *     SIGINT/SIGTERM/write error) at the end -> qs/statusd, queued to a SCHED_FIFO 64 link
 *     thread that bounds each MsgSend with TimerTimeout; at exit the replayer waits at most
 *     500 ms for the queue to drain. Non-fatal if statusd is absent or hung.
 * Privileges: started as root (the supervisor spawns it so), it reads the event, then always drops
 *   root with qs_drop_root (common/qs_priv.h): non-root domain keeps PROCMGR_AID_CONNECTION and
 *   PROCMGR_AID_PRIORITY for 64..--prio (64..67, the privileged band, security gate 1 H1), both
 *   locked; setgroups(0), setgid(--gid, default = --uid), setuid(--uid, default QS_UID_WRITER 1001,
 *   the station_rm writer uid; 0 is refused), then every root ability is denied and locked. It
 *   starts its link threads and opens the station devices for writing only after the drop. TICK
 *   pulses go at the detector's priority (70), inside the detector's own range. Every thread runs
 *   above the non-root ceiling 63 (docs/priorities.md): the replay loop at --prio, its two link
 *   threads at QS_PRIO_STOP_AUX 64, so no non-root load delays it or its reaping after a SIGKILL.
 * Exit status: 0 complete, 1 setup error, 3 aborted. */
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qsr.h"
#include "schedule.h"
#include "qs_link.h"
#include "qs_priv.h"
#include <sys/procmgr.h>

#define MAX_ST      32
#define SLACK_NS    2000000ull     /* a pulse up to 2 ms early still delivers (tick rounding) */
#define LINK_PRIO   QS_PRIO_AUX_FOR(prio)   /* status/detector link threads: 64, below the replay loop */
#define LINK_TMO_MS 200

typedef struct {
    qs_qsr_t q;
    char path[512];
    int fd;
    timer_t timer;
    uint32_t npkts, next;
    uint32_t sent, gaps;
    int64_t max_late_ns;           /* worst (actual write - due) */
    int done;
} rstation_t;

static rstation_t g_st[MAX_ST];
static int g_n;
static volatile sig_atomic_t g_stop;

static void on_signal(int sig) { (void)sig; g_stop = 1; }

static int valid_event_id(const char *s)
{
    size_t n = strlen(s);
    if (n == 0 || n > 64) return 0;
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) return 0;
    return 1;
}

static int cmp_name(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static int load_event(const char *corpus, const char *event)
{
    char dir[400];
    snprintf(dir, sizeof dir, "%s/%s", corpus, event);
    DIR *d = opendir(dir);
    if (!d) { fprintf(stderr, "replayer: cannot open %s: %s\n", dir, strerror(errno)); return -1; }
    char *names[MAX_ST];
    int n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        size_t l = strlen(de->d_name);
        if (l < 5 || strcmp(de->d_name + l - 4, ".qsr") != 0) continue;
        if (n == MAX_ST) {
            fprintf(stderr, "replayer: more than %d .qsr files in %s\n", MAX_ST, dir);
            for (int i = 0; i < n; i++) free(names[i]);
            closedir(d);
            return -1;
        }
        names[n++] = strdup(de->d_name);
    }
    closedir(d);
    if (n == 0) { fprintf(stderr, "replayer: no .qsr files in %s\n", dir); return -1; }
    qsort(names, (size_t)n, sizeof names[0], cmp_name);
    for (int i = 0; i < n; i++) {
        rstation_t *s = &g_st[g_n];
        snprintf(s->path, sizeof s->path, "%s/%s", dir, names[i]);
        free(names[i]);
        const char *err = "?";
        if (qs_qsr_load(s->path, &s->q, &err) != 0) {
            fprintf(stderr, "replayer: %s: %s\n", s->path, err);
            return -1;
        }
        s->fd = -1;
        g_n++;
    }
    return 0;
}

/* ---- statusd / detector links (both optional, never blocking the replay loop) ---- */
static qs_link_t *g_statusd;
static qs_link_t *g_detector;

static void post_replay_status(uint32_t phase, const char *event, uint64_t t0, float speed)
{
    qs_replay_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_REPLAY;
    m.t_ns = qs_wall_ns();
    m.phase = phase;
    m.n_stations = (uint32_t)g_n;
    m.t0_ns = t0;
    m.speed = speed;
    for (int i = 0; i < g_n; i++) { m.pkts_sent += g_st[i].sent; m.pkts_gap += g_st[i].gaps; }
    snprintf(m.corpus_id, sizeof m.corpus_id, "%s", event);
    qs_link_post(g_statusd, &m, sizeof m);
}

static void send_tick(uint32_t tick)
{
    int coid = qs_link_coid(g_detector);
    if (coid < 0) return;
    /* at the detector's priority: a pulse above 63 must lie in the receiver's PRIORITY range */
    if (MsgSendPulse(coid, QS_PRIO_DETECTOR, QS_PC_TICK, (int)tick) == -1) qs_link_broken(g_detector, errno);
}


static struct timespec ts_of(uint64_t ns)
{
    struct timespec t = { (time_t)(ns / QS_NS_PER_S), (long)(ns % QS_NS_PER_S) };
    return t;
}

static void usage(void)
{
    fprintf(stderr, "usage: replayer -e <event_id> -c <corpus_dir> [--speed 1.0] [--duration S]\n"
                    "                [--uid 1001] [--gid uid] [--prio 67] [--lead-ms 200]\n");
    exit(1);
}

int main(int argc, char **argv)
{
    const char *event = NULL, *corpus = NULL;
    double speed = 1.0, duration = 0.0;
    long uid = QS_UID_WRITER, gid = -1, lead_ms = 200;
    int prio = QS_PRIO_REPLAYER;   /* 67: stands in for the sensor feed in the privileged band (H1) */
    static const struct option lo[] = {
        { "event", required_argument, NULL, 'e' }, { "corpus", required_argument, NULL, 'c' },
        { "speed", required_argument, NULL, 's' }, { "duration", required_argument, NULL, 'd' },
        { "uid", required_argument, NULL, 'u' },   { "prio", required_argument, NULL, 'p' },
        { "lead-ms", required_argument, NULL, 'l' }, { "gid", required_argument, NULL, 'g' }, { NULL, 0, NULL, 0 } };
    int opt;
    while ((opt = getopt_long(argc, argv, "e:c:s:d:u:g:p:l:", lo, NULL)) != -1) {
        switch (opt) {
        case 'e': event = optarg; break;
        case 'c': corpus = optarg; break;
        case 's': speed = atof(optarg); break;
        case 'd': duration = atof(optarg); break;
        case 'u': uid = atol(optarg); break;
        case 'g': gid = atol(optarg); break;
        case 'p': prio = atoi(optarg); break;
        case 'l': lead_ms = atol(optarg); break;
        default: usage();
        }
    }
    if (!event || !corpus) usage();
    if (gid < 0) gid = uid;
    if (uid < 1 || uid > 65535 || gid < 1 || gid > 65535) { fprintf(stderr, "replayer: --uid/--gid must be 1..65535 (it never runs as root)\n"); return 1; }
    if (!valid_event_id(event)) { fprintf(stderr, "replayer: bad event id (want [a-z0-9_-]{1,64})\n"); return 1; }
    if (!(speed >= 0.1 && speed <= 20.0)) { fprintf(stderr, "replayer: --speed must be in [0.1, 20]\n"); return 1; }
    if (lead_ms < 10 || lead_ms > 5000) lead_ms = 200;
    setvbuf(stdout, NULL, _IOLBF, 0);

    if (load_event(corpus, event) != 0) return 1;

    struct sched_param sp = { .sched_priority = prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK)
        perror("replayer: SCHED_FIFO");
    if (qs_drop_root("replayer", (uid_t)uid, (gid_t)gid, LINK_PRIO, prio) != 0) return 1;
    /* Link threads after the drop: their name_open is made as the writer uid (PROCMGR_AID_CONNECTION
     * kept for the non-root domain), at FIFO 64 (the PRIORITY subrange kept starts there). */
    g_statusd = qs_link_start(QS_CH_STATUSD, LINK_PRIO, LINK_TMO_MS);
    g_detector = qs_link_start(QS_CH_DETECTOR, LINK_PRIO, LINK_TMO_MS);
    if (!g_statusd || !g_detector) { perror("replayer: link threads"); return 1; }

    for (int i = 0; i < g_n; i++) {
        rstation_t *s = &g_st[i];
        char dev[64];
        snprintf(dev, sizeof dev, "%s%.8s.%.8s", QS_DEV_STATION_PREFIX, s->q.net, s->q.sta);
        s->fd = open(dev, O_WRONLY);
        if (s->fd == -1) { fprintf(stderr, "replayer: open %s: %s\n", dev, strerror(errno)); return 1; }
        s->npkts = qs_sched_npkts(&s->q, duration);
        printf("replayer: %s.%s n=%u link_delay_ms=%u packets=%u\n", s->q.net, s->q.sta, s->q.n,
               s->q.link_delay_ms, s->npkts);
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);

    int chid = ChannelCreate(_NTO_CHF_PRIVATE);
    int coid = chid == -1 ? -1 : ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) { perror("replayer: channel"); return 1; }

    /* Replay origin: wall w0 <-> monotonic m0, lead_ms in the future so every timer is armed
     * before the first packet is due. Timers run on CLOCK_MONOTONIC; packet times are wall. */
    uint64_t lead = (uint64_t)lead_ms * 1000000ull;
    uint64_t w0 = qs_wall_ns() + lead;
    uint64_t m0 = qs_now_ns() + lead;
    uint64_t period = qs_sched_offset_ns(QS_PKT_MAX, speed);    /* 100 ms / speed */

    for (int i = 0; i < g_n; i++) {
        rstation_t *s = &g_st[i];
        struct sigevent ev;
        SIGEV_PULSE_INT_INIT(&ev, coid, prio, QS_PC_DATA, i);
        if (timer_create(CLOCK_MONOTONIC, &ev, &s->timer) == -1) { perror("replayer: timer_create"); return 1; }
        struct itimerspec its;
        its.it_value = ts_of(m0 + qs_sched_link_ns(&s->q, speed));   /* due time of packet 0 */
        its.it_interval = ts_of(period);
        if (timer_settime(s->timer, TIMER_ABSTIME, &its, NULL) == -1) { perror("replayer: timer_settime"); return 1; }
    }
    struct sigevent tev;
    SIGEV_PULSE_INIT(&tev, coid, prio, QS_PC_TICK, 0);
    timer_t tick_timer;
    if (timer_create(CLOCK_MONOTONIC, &tev, &tick_timer) == -1) { perror("replayer: timer_create"); return 1; }
    struct itimerspec tits = { ts_of(m0), ts_of(period) };
    if (timer_settime(tick_timer, TIMER_ABSTIME, &tits, NULL) == -1) { perror("replayer: timer_settime"); return 1; }

    post_replay_status(QS_REPLAY_START, event, w0, (float)speed);
    printf("replayer: start event=%s stations=%d speed=%.2f t0_ns=%llu\n", event, g_n, speed,
           (unsigned long long)w0);

    int remaining = g_n, failed = 0;
    uint32_t tick = 0;
    while (remaining > 0 && !g_stop && !failed) {
        struct _pulse pulse;
        if (MsgReceivePulse(chid, &pulse, sizeof pulse, NULL) == -1) {
            if (errno == EINTR) continue;
            perror("replayer: MsgReceivePulse");
            failed = 1;
            break;
        }
        if (pulse.code == QS_PC_TICK) { send_tick(tick++); continue; }
        if (pulse.code != QS_PC_DATA) continue;
        int i = pulse.value.sival_int;
        if (i < 0 || i >= g_n) continue;
        rstation_t *s = &g_st[i];
        if (s->done) continue;

        uint64_t now_m = qs_now_ns();
        while (s->next < s->npkts) {
            qs_pkt_t pkt;
            uint64_t due;
            int r = qs_sched_packet(&s->q, s->next, s->npkts, w0, speed, &pkt, &due);
            if (r < 0) { s->next = s->npkts; break; }
            if (m0 + (due - w0) > now_m + SLACK_NS) break;          /* not due yet */
            s->next++;
            if (r == 0) { s->gaps++; continue; }                     /* NaN gap: skip, seq consumed */
            pkt.t_arrival_ns = qs_wall_ns();
            if (write(s->fd, &pkt, sizeof pkt) != (ssize_t)sizeof pkt) {
                fprintf(stderr, "replayer: write %s.%s seq %u: %s\n", s->q.net, s->q.sta, pkt.seq, strerror(errno));
                failed = 1;
                break;
            }
            s->sent++;
            int64_t late = (int64_t)(pkt.t_arrival_ns - due);
            if (late > s->max_late_ns) s->max_late_ns = late;
        }
        if (s->next >= s->npkts && !s->done) {
            s->done = 1;
            timer_delete(s->timer);
            remaining--;
        }
    }
    timer_delete(tick_timer);

    int aborted = g_stop || failed;
    post_replay_status(aborted ? QS_REPLAY_ABORT : QS_REPLAY_END, event, w0, (float)speed);
    if (qs_link_flush(g_statusd, 500) != 0)
        fprintf(stderr, "replayer: statusd did not take the end status within 500 ms\n");
    for (int i = 0; i < g_n; i++) {
        rstation_t *s = &g_st[i];
        printf("replayer: %s.%s sent=%u gaps=%u max_late_ms=%.3f\n", s->q.net, s->q.sta, s->sent,
               s->gaps, (double)s->max_late_ns / 1e6);
        close(s->fd);
        qs_qsr_free(&s->q);
    }
    printf("replayer: %s event=%s\n", aborted ? "aborted" : "end", event);
    return aborted ? 3 : 0;
}
