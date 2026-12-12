/* station_rm: QNX 8.0 resource manager serving one device per seismic station,
 * /dev/qs/station/<NET>.<STA>, from a single process (one resmgr_attach per station path,
 * one dispatch thread pool at SCHED_FIFO priority 68).
 *
 * Device semantics (each station):
 *   write()  one or more whole qs_pkt_t (nbytes a multiple of sizeof(qs_pkt_t), at most
 *            QS_WRITE_MAX packets). Only one write-open descriptor at a time (EBUSY), and only
 *            a client whose effective uid is the configured writer uid (-u, default 1001) may open
 *            for writing (EACCES otherwise; checked explicitly because iofunc's mode check lets
 *            root through). Production runs pass -u <replayer uid> (procs.conf: 1001) and start
 *            the replayer with --uid <same>. The writer's flags are
 *            ignored; station_rm recomputes them with qs_health_update(qs_wall_ns()).
 *   open     mode 0640 (owner the writer uid, group -g, default QS_GID_SERVICE 1002). Every open
 *            without write access, with or without read access (stat, devctl, notify), passes
 *            qs_station_open_admit (station_core.h; security gate 1 L5, N1 and run 3 L1): only root,
 *            the detector, the forecaster, statusd and the writer uid (-d -f -s -u) (EACCES
 *            otherwise); the detector has 2 reserved slots; every other non-root uid at most 2, and
 *            at most 6 non-detector descriptors in all (EBUSY otherwise). Input notification
 *            (select) can be armed only on a descriptor opened for reading (EBADF).
 *   read()   blocking; returns exactly one qs_pkt_t (nbytes >= sizeof(qs_pkt_t), else EINVAL).
 *            Every reader sees every packet written after its open (per-descriptor cursor into
 *            a 64-packet ring, see station_core.h); O_NONBLOCK gives EAGAIN when empty.
 *            select()/poll() work through iofunc_notify (input ready = this descriptor has an
 *            unread packet; every accepted write triggers every armed reader, iofunc_notify_trigger).
 *            One outstanding read per descriptor (EBUSY otherwise).
 *   devctl() DCMD_QS_HEALTH -> qs_health_info_t (any admitted opener: root, the readers, the writer);
 *            DCMD_QS_INJECT <- qs_inject_cmd_t
 *            (writer uid or root; EPERM otherwise). See qs_devctl.h.
 * A 100 ms timer pulse re-evaluates each station's live flags (STALE when no packet for > 1 s of
 * monotonic time) and, whenever a station's flags change, posts a QS_ST_HEALTH qs_status_t to a
 * qs_link (common/qs_link.h): a bounded drop-oldest queue drained by a separate SCHED_FIFO 64
 * thread that owns the qs/statusd connection and bounds every MsgSend with TimerTimeout. No
 * resource-manager thread ever blocks on statusd: a hung or dead statusd costs queue slots only.
 * Handlers never print (stdout can block); -v logs flag changes from the tick only.
 *
 * Privileges: started as root, it attaches every path and the health timer and creates the thread
 * pool, then drops root for good, then starts the statusd link (it connects as the station uid) and
 * the pool (qs_drop_root, common/qs_priv.h: non-root keeps PROCMGR_AID_CONNECTION, and
 * PROCMGR_AID_PRIORITY for 64..70 only, both locked; setgroups(0), setgid(-G, default the uid),
 * setuid(-U, default QS_UID_STATION 1004); root abilities denied and locked after setuid). Pool
 * threads run at FIFO -p (68, the privileged band, security gate 1 H1), always: the resource-manager
 * channel is our own _NTO_CHF_FIXED_PRIORITY channel (dispatch_create_channel), so a pool thread never
 * takes a client's priority, not while serving and not while waiting. Every client, the detector (70),
 * the replayer (67), the trusted readers (statusd 30 and its wave reader 18, the forecaster 20) and a
 * stranger whose open is refused, is served at 68. Ruling (fix round 1, I1): with inheritance, a pool
 * thread serving a request from a client at <= 63 ran at that priority; a load at or above it (any
 * local uid can send an open from FIFO 63, then spin at 63) left the thread READY there for as long as
 * the load lasted, so a SIGKILLed station_rm could not be reaped, and up to pool.maximum such threads
 * could hold the whole pool while the detector's reads waited. At 68 every request runs to completion
 * above any non-root load. The cost: a client below 68 gets its (bounded) request served at 68, ahead of
 * the replayer (67), the assets (65) and the supervisor (64), never ahead of the detector (70). Every
 * handler is short and never blocks (a read with no packet parks without holding a thread; a stranger's open
 * is refused by uid at once, before any lock), and a client thread has one request in flight at a time and
 * sends the next only when it runs at its own priority: at most one short request per CPU. Every thread is above the non-root
 * ceiling 63 (docs/priorities.md): the pool at -p (68), the statusd link at QS_PRIO_STOP_AUX 64. The
 * devices stay owned by the writer uid.
 *
 * Usage: station_rm [-u 1001] [-g 1002] [-d 1003] [-f 1007] [-s 1002] [-U 1004] [-G uid] [-p 68] [-v]
 *                   NET.STA [NET.STA ...]
 *   -d / -f / -s: the detector, forecaster and statusd uids, the only readers besides root and the
 *   writer (procs.conf passes them; scripts/deploy-target.sh checks them).
 * The station index reported to statusd is the argument order (0-based). */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

struct station;
struct station_ocb;
#define IOFUNC_ATTR_T       struct station
#define IOFUNC_OCB_T        struct station_ocb
#define THREAD_POOL_PARAM_T dispatch_context_t
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/stat.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_devctl.h"
#include "station_core.h"
#include "qs_link.h"
#include "qs_priv.h"
#include "qs_senders.h"

#define QS_MAX_STATIONS 32
#define QS_WRITE_MAX    8
#define QS_RM_PRIO      QS_PRIO_STATION_RM   /* 68 (docs/priorities.md) */
#define QS_STATUS_PRIO  QS_PRIO_AUX_FOR(prio)   /* statusd sender thread (64): below every decision-path thread */
#define QS_STATUS_TMO_MS 200   /* bound on each MsgSend to statusd */

typedef struct station_ocb {
    iofunc_ocb_t hdr;                 /* must be first */
    struct station *st;
    struct station_ocb *next, *prev;  /* all open descriptors of this station */
    int linked;
    uint64_t cursor;                  /* next ring index this descriptor will read */
    uint32_t lost;                    /* ring overruns seen by this descriptor */
    rcvid_t blocked;                  /* reader parked in read(), 0 = none */
    long uid;                         /* the opener's euid (read admission counts by uid) */
    int reader;                       /* opened for reading */
} station_ocb_t;

typedef struct station {
    iofunc_attr_t hdr;                /* must be first */
    iofunc_notify_t notify[3];        /* select()/poll() arming (input, output, obband) */
    pthread_mutex_t mu;               /* core, OCB list (taken after the iofunc attr lock) */
    pthread_mutex_t open_mu;          /* serialises the single-writer check with the open */
    qs_station_t core;
    station_ocb_t *ocbs;
    uint32_t lost_closed;             /* overruns of descriptors already closed */
    uint16_t reported;                /* flags last reported to statusd */
    int index;
    char id[18];                      /* NET.STA */
} station_t;

static station_t *g_st[QS_MAX_STATIONS];
static int g_nst;
static uid_t g_writer_uid = QS_UID_WRITER;
static long g_dev_gid = QS_GID_SERVICE;   /* -g: the devices' group (0640: the readers' group) */
static qs_rm_uids_t g_readers;            /* who may read (qs_station_read_admit) */
static int g_verbose;
static iofunc_mount_t g_mount;
static iofunc_funcs_t g_ocb_funcs;
static resmgr_connect_funcs_t g_connect;
static resmgr_io_funcs_t g_io;

/* ---------- OCB lifetime: every descriptor gets a cursor at the current ring head ---------- */

static int client_euid(resmgr_context_t *ctp, uid_t *euid);

static station_ocb_t *ocb_calloc(resmgr_context_t *ctp, station_t *st)
{
    station_ocb_t *o = calloc(1, sizeof *o);
    if (!o) return NULL;
    o->st = st;
    uid_t eu = (uid_t)-1;
    if (client_euid(ctp, &eu) == EOK) o->uid = (long)eu; else o->uid = -1;
    pthread_mutex_lock(&st->mu);
    o->cursor = st->core.ring.head;
    o->next = st->ocbs; o->prev = NULL;
    if (st->ocbs) st->ocbs->prev = o;
    st->ocbs = o;
    o->linked = 1;
    pthread_mutex_unlock(&st->mu);
    return o;
}

static void ocb_free(station_ocb_t *o)
{
    station_t *st = o->st;
    pthread_mutex_lock(&st->mu);
    if (o->linked) {
        if (o->prev) o->prev->next = o->next; else st->ocbs = o->next;
        if (o->next) o->next->prev = o->prev;
        o->linked = 0;
    }
    if (o->blocked) { MsgError(o->blocked, EBADF); o->blocked = 0; }
    st->lost_closed += o->lost;
    pthread_mutex_unlock(&st->mu);
    free(o);
}

static int client_euid(resmgr_context_t *ctp, uid_t *euid)
{
    struct _client_info *ci = NULL;
    int rc = iofunc_client_info_ext(ctp, 0, &ci, 0);
    if (rc != EOK) return rc == -1 ? errno : rc;
    *euid = ci->cred.euid;
    iofunc_client_info_ext_free(&ci);
    return EOK;
}

/* ---------- connect: open ---------- */

static int st_open(resmgr_context_t *ctp, io_open_t *msg, station_t *st, void *extra)
{
    if (!(msg->connect.ioflag & _IO_FLAG_WR)) {
        uid_t euid;
        int rc = client_euid(ctp, &euid);
        if (rc != EOK) return rc;
        /* a uid that is never admitted (a stranger) is refused at once, before open_mu: with no open
         * descriptors counted, read_admit is the uid check alone (fix round 1, I1: the cheap early reject) */
        if (qs_station_read_admit((long)euid, NULL, 0, &g_readers) == EACCES) return EACCES;
        /* every non-write open, with or without read access (stat, devctl, notify: run 3, L1), passes the
         * uid allow-list and the caps (L5, N1): the count and the open together under open_mu, so no
         * two opens slip past a cap; ocb_calloc records the opener's uid */
        int mode = (msg->connect.ioflag & _IO_FLAG_RD) ? QS_OPEN_READ : QS_OPEN_NONE;
        pthread_mutex_lock(&st->open_mu);
        long uids[64];
        int n = 0;
        pthread_mutex_lock(&st->mu);
        for (station_ocb_t *o = st->ocbs; o && n < 64; o = o->next) if (o->reader) uids[n++] = o->uid;
        pthread_mutex_unlock(&st->mu);
        rc = qs_station_open_admit((long)euid, mode, uids, n, &g_readers);
        if (rc == EOK) {
            rc = iofunc_open_default(ctp, msg, &st->hdr, extra);
            if (rc == EOK) {                   /* mark the new descriptor (the newest of this uid) as counted */
                pthread_mutex_lock(&st->mu);
                for (station_ocb_t *o = st->ocbs; o; o = o->next)
                    if (!o->reader && o->uid == (long)euid && !(o->hdr.ioflag & _IO_FLAG_WR)) { o->reader = 1; break; }
                pthread_mutex_unlock(&st->mu);
            }
        }
        pthread_mutex_unlock(&st->open_mu);
        return rc;
    }

    uid_t euid;
    int rc = client_euid(ctp, &euid);
    if (rc != EOK) return rc;
    if (qs_station_open_admit((long)euid, QS_OPEN_WRITE, NULL, 0, &g_readers) != EOK) return EACCES;
    pthread_mutex_lock(&st->open_mu);
    if (st->hdr.wcount > 0) rc = EBUSY;          /* single writer */
    else rc = iofunc_open_default(ctp, msg, &st->hdr, extra);
    pthread_mutex_unlock(&st->open_mu);
    return rc;
}

/* ---------- io: write ---------- */

/* Hand the next packet to every reader parked in read(). Caller holds st->mu. */
static void wake_readers(station_t *st)
{
    for (station_ocb_t *o = st->ocbs; o; o = o->next) {
        if (!o->blocked) continue;
        qs_pkt_t out;
        if (qs_ring_next(&st->core.ring, &o->cursor, &out, &o->lost)) {
            MsgReply(o->blocked, sizeof out, &out, sizeof out);
            o->blocked = 0;
        }
    }
}

static int st_write(resmgr_context_t *ctp, io_write_t *msg, station_ocb_t *ocb)
{
    int nonblock = 0;
    int rc = iofunc_write_verify(ctp, msg, &ocb->hdr, &nonblock);
    if (rc != EOK) return rc;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;

    size_t nbytes = _IO_WRITE_GET_NBYTES(msg);
    if (nbytes == 0 || nbytes % sizeof(qs_pkt_t) != 0 || nbytes > QS_WRITE_MAX * sizeof(qs_pkt_t))
        return EINVAL;
    qs_pkt_t pk[QS_WRITE_MAX];
    if (resmgr_msgget(ctp, pk, nbytes, sizeof(msg->i)) != (ssize_t)nbytes) return EFAULT;

    station_t *st = ocb->st;
    uint64_t now = qs_wall_ns(), now_mono = qs_now_ns();
    int accepted = 0;
    pthread_mutex_lock(&st->mu);
    for (size_t i = 0; i < nbytes / sizeof(qs_pkt_t); i++)
        if (qs_station_ingest(&st->core, &pk[i], now, now_mono) == 1) accepted++;
    if (accepted) wake_readers(st);
    pthread_mutex_unlock(&st->mu);
    /* Every reader armed through select()/poll() on ANY descriptor of this station: each has an unread
     * packet now (every reader sees every packet). Not iofunc_notify_trigger_strict(ctp, ...): ctp is the
     * WRITER's message, and the strict variant notifies only entries armed through the writer's own
     * descriptor, so on QNX no reader was ever woken (the on-target smoke's select() readers got 0 of
     * 300 packets; the detector and forecaster saw packets only when their select() timeout re-armed). */
    if (accepted) iofunc_notify_trigger(st->notify, 1, IOFUNC_NOTIFY_INPUT);

    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    return EOK;
}

/* ---------- io: read (blocking, one packet) ---------- */

static int st_read(resmgr_context_t *ctp, io_read_t *msg, station_ocb_t *ocb)
{
    int nonblock = 0;
    int rc = iofunc_read_verify(ctp, msg, &ocb->hdr, &nonblock);
    if (rc != EOK) return rc;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
    if (_IO_READ_GET_NBYTES(msg) < sizeof(qs_pkt_t)) return EINVAL;

    station_t *st = ocb->st;
    qs_pkt_t out;
    pthread_mutex_lock(&st->mu);
    if (ocb->blocked) { pthread_mutex_unlock(&st->mu); return EBUSY; }
    if (qs_ring_next(&st->core.ring, &ocb->cursor, &out, &ocb->lost)) {
        pthread_mutex_unlock(&st->mu);
        MsgReply(ctp->rcvid, sizeof out, &out, sizeof out);
        return _RESMGR_NOREPLY;
    }
    if (nonblock) { pthread_mutex_unlock(&st->mu); return EAGAIN; }
    ocb->blocked = ctp->rcvid;                 /* parked; the next write replies */
    pthread_mutex_unlock(&st->mu);
    return _RESMGR_NOREPLY;
}

/* A client wants to unblock (signal or timeout). iofunc_unblock_default first releases a client
 * blocked on an iofunc lock; otherwise, if ctp->rcvid (the unblocking client) is this OCB's
 * parked reader (or the parked reader has an unblock request pending), reply EINTR. */
static int st_unblock(resmgr_context_t *ctp, io_pulse_t *msg, station_ocb_t *ocb)
{
    int rc = iofunc_unblock_default(ctp, msg, &ocb->hdr);
    if (rc != _RESMGR_DEFAULT && rc != _RESMGR_NOREPLY) return rc;   /* released from an iofunc lock */
    /* Not (or not only) a lock waiter: check our parked reader regardless of how the default
     * reports "not mine", so the EINTR path never depends on that detail. */
    station_t *st = ocb->st;
    pthread_mutex_lock(&st->mu);
    struct _msg_info bi;
    if (ocb->blocked && (ocb->blocked == ctp->rcvid ||
                         (MsgInfo(ocb->blocked, &bi) != -1 && (bi.flags & _NTO_MI_UNBLOCK_REQ)))) {
        MsgError(ocb->blocked, EINTR);
        ocb->blocked = 0;
    }
    pthread_mutex_unlock(&st->mu);
    return _RESMGR_NOREPLY;
}

/* One connection to this OCB closes (the OCB may live on through a dup'ed fd): release a reader
 * parked through that connection (EBADF) and its select() arming, then the iofunc default. */
static int st_close_dup(resmgr_context_t *ctp, io_close_t *msg, station_ocb_t *ocb)
{
    station_t *st = ocb->st;
    pthread_mutex_lock(&st->mu);
    if (ocb->blocked) {
        struct _msg_info bi;
        if (MsgInfo(ocb->blocked, &bi) == -1 ||
            (bi.pid == ctp->info.pid && bi.coid == ctp->info.coid)) {
            MsgError(ocb->blocked, EBADF);
            ocb->blocked = 0;
        }
    }
    pthread_mutex_unlock(&st->mu);
    iofunc_notify_remove(ctp, st->notify);
    return iofunc_close_dup_default(ctp, msg, &ocb->hdr);
}

/* ---------- io: select()/poll() ---------- */

static int st_notify(resmgr_context_t *ctp, io_notify_t *msg, station_ocb_t *ocb)
{
    station_t *st = ocb->st;
    int trig = 0;
    /* run 3 L1 / run 4 N4-1: no notification of any kind (input, output, _NOTIFY_COND_EXTEN ...) on a
     * descriptor opened with no access mode; input only on one opened for reading. A no-access open
     * cannot arm wake-ups on every packet. */
    if (!(ocb->hdr.ioflag & (_IO_FLAG_RD | _IO_FLAG_WR))) return EBADF;
    if ((msg->i.flags & _NOTIFY_COND_INPUT) && !(ocb->hdr.ioflag & _IO_FLAG_RD)) return EBADF;
    pthread_mutex_lock(&st->mu);
    if ((ocb->hdr.ioflag & _IO_FLAG_RD) && qs_ring_ready(&st->core.ring, ocb->cursor))
        trig |= _NOTIFY_COND_INPUT;
    pthread_mutex_unlock(&st->mu);
    if (ocb->hdr.ioflag & _IO_FLAG_WR) trig |= _NOTIFY_COND_OUTPUT;   /* writes never block */
    return iofunc_notify(ctp, msg, st->notify, trig, NULL, NULL);
}

static int st_close_ocb(resmgr_context_t *ctp, void *reserved, station_ocb_t *ocb)
{
    iofunc_notify_remove(ctp, ocb->st->notify);   /* also covers a client that died */
    return iofunc_close_ocb_default(ctp, reserved, &ocb->hdr);
}

/* ---------- io: devctl ---------- */

static int st_devctl(resmgr_context_t *ctp, io_devctl_t *msg, station_ocb_t *ocb)
{
    int rc = iofunc_devctl_default(ctp, msg, &ocb->hdr);
    if (rc != _RESMGR_DEFAULT) return rc;

    station_t *st = ocb->st;
    void *data = _DEVCTL_DATA(msg->i);
    size_t nbytes = 0;

    switch (msg->i.dcmd) {
    case DCMD_QS_HEALTH: {
        qs_health_info_t hi;
        if (msg->i.nbytes < sizeof hi) return EINVAL;
        pthread_mutex_lock(&st->mu);
        qs_station_info(&st->core, qs_now_ns(), &hi);
        hi.reader_lost = st->lost_closed;
        for (station_ocb_t *o = st->ocbs; o; o = o->next) {
            hi.reader_lost += o->lost;
            if (!(o->hdr.ioflag & _IO_FLAG_WR)) hi.readers++;   /* readers and no-access descriptors (run 4) */
        }
        pthread_mutex_unlock(&st->mu);
        memcpy(data, &hi, sizeof hi);
        nbytes = sizeof hi;
        break;
    }
    case DCMD_QS_INJECT: {
        qs_inject_cmd_t cmd;
        uid_t euid;
        if (msg->i.nbytes < sizeof cmd) return EINVAL;
        if ((rc = client_euid(ctp, &euid)) != EOK) return rc;
        if (euid != g_writer_uid && euid != 0) return EPERM;
        memcpy(&cmd, data, sizeof cmd);
        pthread_mutex_lock(&st->mu);
        rc = qs_station_set_inject(&st->core, cmd.mode);
        pthread_mutex_unlock(&st->mu);
        if (rc != 0) return EINVAL;   /* the active mode is visible in DCMD_QS_HEALTH */
        break;
    }
    default:
        return ENOSYS;
    }
    memset(&msg->o, 0, sizeof msg->o);
    msg->o.nbytes = nbytes;
    return _RESMGR_PTR(ctp, &msg->o, sizeof msg->o + nbytes);
}

/* ---------- 100 ms health tick -> statusd (via the non-blocking qs_link) ---------- */

static qs_link_t *g_statusd;

static int health_tick(message_context_t *ctp, int code, unsigned flags, void *handle)
{
    (void)ctp; (void)code; (void)flags; (void)handle;
    uint64_t now_mono = qs_now_ns(), now = qs_wall_ns();
    for (int i = 0; i < g_nst; i++) {
        station_t *st = g_st[i];
        pthread_mutex_lock(&st->mu);
        uint16_t f = qs_station_flags_now(&st->core, now_mono);
        int changed = f != st->reported;
        st->reported = f;
        pthread_mutex_unlock(&st->mu);
        if (!changed) continue;
        qs_status_t m;
        memset(&m, 0, sizeof m);
        m.type = QS_ST_HEALTH;
        m.source = (uint16_t)st->index;
        m.t_ns = now;
        m.u.health.station = (uint16_t)st->index;
        m.u.health.flags = f;
        m.u.health.lta = 0.0f;          /* STA/LTA state lives in the detector */
        qs_link_post(g_statusd, &m, sizeof m);   /* never blocks */
        if (g_verbose) printf("station_rm: %s: flags 0x%02x\n", st->id, f);
    }
    return 0;
}

/* ---------- setup ---------- */

static int valid_id(const char *s)
{
    int part = 0, n = 0;
    for (; *s; s++) {
        if (*s == '.') { if (part || n == 0) return 0; part = 1; n = 0; continue; }
        if (!((*s >= 'A' && *s <= 'Z') || (*s >= '0' && *s <= '9'))) return 0;
        if (++n > 8) return 0;
    }
    return part && n > 0;
}

static void usage(void)
{
    fprintf(stderr, "usage: station_rm [-u writer_uid] [-g dev_gid] [-d detector_uid] [-f forecaster_uid] [-s service_uid]\n"
                    "                  [-U run_uid] [-G run_gid] [-p prio] [-v] NET.STA [NET.STA ...]\n");
    exit(2);
}

int main(int argc, char **argv)
{
    int prio = QS_RM_PRIO, opt;
    long run_uid = QS_UID_STATION, run_gid = -1;
    /* the readers' uids (run 3, L-a): procs.conf passes them explicitly (deploy checks them); the
     * defaults are qs_proto.h's layout, for a hand-started station_rm */
    g_readers.detector = QS_UID_DETECTOR;
    g_readers.forecaster = QS_UID_FORECASTER;
    g_readers.service = QS_UID_SERVICE;
    while ((opt = getopt(argc, argv, "u:g:d:f:s:U:G:p:v")) != -1) {
        switch (opt) {
        case 'd': g_readers.detector = atol(optarg); if (g_readers.detector < 1 || g_readers.detector > 65535) usage(); break;
        case 'f': g_readers.forecaster = atol(optarg); if (g_readers.forecaster < 1 || g_readers.forecaster > 65535) usage(); break;
        case 's': g_readers.service = atol(optarg); if (g_readers.service < 1 || g_readers.service > 65535) usage(); break;
        case 'u': g_writer_uid = (uid_t)strtoul(optarg, NULL, 10); break;
        case 'g': g_dev_gid = atol(optarg); if (g_dev_gid < 1 || g_dev_gid > 65535) usage(); break;
        case 'U': run_uid = atol(optarg); if (run_uid < 1 || run_uid > 65535) usage(); break;
        case 'G': run_gid = atol(optarg); if (run_gid < 1 || run_gid > 65535) usage(); break;
        case 'p': prio = atoi(optarg); break;
        case 'v': g_verbose = 1; break;
        default: usage();
        }
    }
    if (optind >= argc || argc - optind > QS_MAX_STATIONS) usage();
    if (run_gid < 0) run_gid = run_uid;
    g_readers.writer = (long)g_writer_uid;
    setvbuf(stdout, NULL, _IOLBF, 0);

    /* Main thread and every pool thread run SCHED_FIFO at prio (station_rm = 68). */
    struct sched_param sp = { .sched_priority = prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK)
        perror("station_rm: SCHED_FIFO");

    /* Our own channel instead of dispatch_create()'s: _NTO_CHF_FIXED_PRIORITY, so every request is served at
     * prio (68), never at the client's (fix round 1, I1; see the header). DISCONNECT and UNBLOCK are what
     * dispatch_create() asks for (st_unblock needs the unblock pulses). */
    int rm_chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT | _NTO_CHF_UNBLOCK);
    if (rm_chid == -1) { perror("station_rm: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(rm_chid, 0);
    if (!dpp) { perror("station_rm: dispatch_create_channel"); return 1; }

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect, _RESMGR_IO_NFUNCS, &g_io);
    g_connect.open = st_open;
    g_io.read = st_read;
    g_io.write = st_write;
    g_io.close_ocb = st_close_ocb;
    g_io.notify = st_notify;
    g_io.devctl = st_devctl;
    g_io.unblock = st_unblock;
    g_io.close_dup = st_close_dup;

    g_ocb_funcs.nfuncs = _IOFUNC_NFUNCS;
    g_ocb_funcs.ocb_calloc = ocb_calloc;
    g_ocb_funcs.ocb_free = ocb_free;
    g_mount.funcs = &g_ocb_funcs;

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof rattr);
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;   /* a full QS_WRITE_MAX write fits in the receive buffer */

    for (int i = optind; i < argc; i++) {
        if (!valid_id(argv[i])) { fprintf(stderr, "station_rm: bad station id '%s'\n", argv[i]); return 2; }
        station_t *st = calloc(1, sizeof *st);
        if (!st) { perror("station_rm: calloc"); return 1; }
        iofunc_attr_init(&st->hdr, S_IFCHR | 0640, NULL, NULL);
        st->hdr.uid = g_writer_uid;           /* owner = the writer; group = the readers' (N1); others nothing */
        st->hdr.gid = (gid_t)g_dev_gid;
        st->hdr.mount = &g_mount;
        IOFUNC_NOTIFY_INIT(st->notify);
        pthread_mutex_init(&st->mu, NULL);
        pthread_mutex_init(&st->open_mu, NULL);
        qs_station_init(&st->core);
        st->index = g_nst;
        snprintf(st->id, sizeof st->id, "%s", argv[i]);

        char path[64];
        snprintf(path, sizeof path, "%s%s", QS_DEV_STATION_PREFIX, argv[i]);
        if (resmgr_attach(dpp, &rattr, path, _FTYPE_ANY, 0, &g_connect, &g_io, st) == -1) {
            fprintf(stderr, "station_rm: resmgr_attach %s: %s\n", path, strerror(errno));
            return 1;
        }
        g_st[g_nst++] = st;
        printf("station_rm: %s ready (index %d)\n", path, st->index);
    }

    /* 100 ms health tick: a timer delivering a pulse into our own dispatch channel. */
    int code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, health_tick, NULL);
    int coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    if (code == -1 || coid == -1) { perror("station_rm: pulse_attach/message_connect"); return 1; }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, prio, code, 0);
    timer_t tid;
    if (timer_create(CLOCK_MONOTONIC, &ev, &tid) == -1) { perror("station_rm: timer_create"); return 1; }
    struct itimerspec its = { .it_value = { 0, 100000000 }, .it_interval = { 0, 100000000 } };
    if (timer_settime(tid, 0, &its, NULL) == -1) { perror("station_rm: timer_settime"); return 1; }

    /* Thread pool: SCHED_FIFO prio, 2..4 idle threads, at most 8. */
    pthread_attr_t pattr;
    pthread_attr_init(&pattr);
    pthread_attr_setinheritsched(&pattr, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&pattr, SCHED_FIFO);
    pthread_attr_setschedparam(&pattr, &sp);

    thread_pool_attr_t pool;
    memset(&pool, 0, sizeof pool);
    pool.handle = dpp;
    pool.context_alloc = dispatch_context_alloc;
    pool.block_func = dispatch_block;   /* the channel is fixed-priority: a pool thread is always at prio */
    pool.unblock_func = dispatch_unblock;
    pool.handler_func = dispatch_handler;
    pool.context_free = dispatch_context_free;
    pool.attr = &pattr;
    pool.lo_water = 2;
    pool.increment = 1;
    pool.hi_water = 4;
    pool.maximum = 8;
    pool.tid_name = "station_rm";
    thread_pool_t *tp = thread_pool_create(&pool, POOL_FLAG_EXIT_SELF);
    if (!tp) { perror("station_rm: thread_pool_create"); return 1; }
    /* PRIORITY kept for 64 (the statusd link) up to 70, unchanged: the threads use 64 and 68 only now */
    int plo = QS_PRIO_AUX_FOR(prio), phi = prio > QS_PRIO_DETECTOR ? prio : QS_PRIO_DETECTOR;
    if (qs_drop_root("station_rm", (uid_t)run_uid, (gid_t)run_gid, plo, phi) != 0) return 1;
    /* the statusd link connects as the station uid; health posts come from pool threads, after start */
    g_statusd = qs_link_start(QS_CH_STATUSD, QS_STATUS_PRIO, QS_STATUS_TMO_MS);
    if (!g_statusd) { perror("station_rm: statusd link thread"); return 1; }
    printf("station_rm: %d station(s), writer uid %d, SCHED_FIFO %d, uid %d gid %d\n", g_nst, (int)g_writer_uid, prio,
           (int)getuid(), (int)getgid());
    thread_pool_start(tp);   /* does not return (POOL_FLAG_EXIT_SELF) */
    return 0;
}
