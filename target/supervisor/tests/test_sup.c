/* Host tests for the supervisor core (supervisor/sup_core.c): procs.conf, argv expansion, the backoff
 * schedule and restart_storm, the process state machine, shutdown order, replay orchestration, the
 * drills end to end with fake ops and synthetic statuses, and the drill pass/fail evaluation.
 *   test_sup [path/to/conf/procs.conf]   (the shipped file is parsed when given) */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <sys/stat.h>
#include <unistd.h>
#include "qs_trust.h"
#include "tharness.h"
#include "qs_proto.h"
#include "qs_devctl.h"
#include "sup_core.h"

#define MS(x) ((uint64_t)(x) * 1000000ull)
#define S(x)  ((uint64_t)(x) * 1000000000ull)
#define W0    1765400000000000000ull       /* wall = W0 + mono */

/* ------------------------------------------------------------------ fake system */
typedef struct {
    int next_pid;
    int n_spawn;
    struct { char name[32]; int pid; char argv[1024]; } sp[512];
    int n_kill;
    struct { int pid, sig; } kl[256];
    int n_inj;
    struct { char st[QS_SUP_ST_MAX]; unsigned mode; } inj[32];
    int n_reset;
    int n_ps;
    qs_process_status_t ps[1024];
    int n_ds;
    qs_drill_status_t ds[32];
    int n_log;
    char log[512][200];
    int devs_ready;
    char enoent_path[QS_SUP_PATH_MAX];   /* spawn of this path fails ENOENT */
    int term_ignored_pid;                /* this pid ignores SIGTERM */
    int auto_die;                        /* SIGTERM / SIGKILL -> the pid dies at the next step() */
    int n_pend;
    struct { int pid, sig; } pend[64];
    int kill_ignored_pid;                /* this pid ignores SIGTERM and SIGKILL (stuck in the kernel) */
    /* the assets' periodic statuses (every 100 ms in step()): an asset is protection_degraded
     * until a detector has been up for 300 ms (its heartbeats), unless no_hb (never fed) */
    int auto_status, no_hb;
    int silent_as;                       /* 1 + index of an asset that sends no status (0 = none) */
    int mute_alive;                      /* 1 + index of an asset that sends no QS_PC_ALIVE (0 = none);
                                          * -1: silent_as decides (the default: a silent asset is silent) */
    uint64_t det_spawn_now;
    int n_rs;
    qs_replay_status_t rs[16];           /* replay statuses the supervisor sent (prep-failure ends) */
    struct { char id[QS_ASSET_ID_MAX]; int state, level; uint64_t t_safe; } as[8];
    int n_as;
} fake_t;

static fake_t F;
static qs_sup_t SUP;
static uint64_t NOW;

static int f_spawn(void *ctx, const qs_sup_proc_cfg_t *cfg, char *const argv[])
{
    (void)ctx;
    if (F.enoent_path[0] && !strcmp(cfg->path, F.enoent_path)) return -ENOENT;
    int pid = F.next_pid++;
    if (cfg->role == QS_ROLE_DETECTOR) F.det_spawn_now = NOW;
    if (F.n_spawn < 512) {
        snprintf(F.sp[F.n_spawn].name, sizeof F.sp[0].name, "%s", cfg->name);
        F.sp[F.n_spawn].pid = pid;
        char *o = F.sp[F.n_spawn].argv;
        o[0] = 0;
        for (int i = 0; argv[i]; i++) {
            size_t l = strlen(o);
            snprintf(o + l, 1024 - l, "%s%s", i ? " " : "", argv[i]);
        }
        F.n_spawn++;
    }
    return pid;
}
static int f_kill(void *ctx, int pid, int sig)
{
    (void)ctx;
    if (F.n_kill < 256) { F.kl[F.n_kill].pid = pid; F.kl[F.n_kill].sig = sig; F.n_kill++; }
    if (F.auto_die && !(sig == SIGTERM && pid == F.term_ignored_pid) && pid != F.kill_ignored_pid && F.n_pend < 64) {
        F.pend[F.n_pend].pid = pid; F.pend[F.n_pend].sig = sig; F.n_pend++;
    }
    return 0;
}
static int f_event_stations(void *ctx, const char *corpus, const char *event, char st[][QS_SUP_ST_MAX], int max,
                            const char **why)
{
    (void)ctx; (void)corpus;
    if (!strcmp(event, "missing-event")) { *why = "no such corpus event"; return -1; }
    const char *rc[] = { "CI.LRL", "CI.SRT", "CI.WBM" }, *np[] = { "BK.BRK", "BK.CMC", "NC.CYB" };
    const char **l = strstr(event, "napa") ? np : rc;
    int n = max < 3 ? max : 3;
    for (int i = 0; i < n; i++) snprintf(st[i], QS_SUP_ST_MAX, "%s", l[i]);
    return n;
}
static int f_devs_ready(void *ctx, const char (*st)[QS_SUP_ST_MAX], int n) { (void)ctx; (void)st; (void)n; return F.devs_ready; }
static int f_inject(void *ctx, const char *station, unsigned mode)
{
    (void)ctx;
    if (F.n_inj < 32) { snprintf(F.inj[F.n_inj].st, QS_SUP_ST_MAX, "%s", station); F.inj[F.n_inj].mode = mode; F.n_inj++; }
    return 0;
}
static int f_reset(void *ctx, const char (*ids)[QS_SUP_NAME_MAX], int n)
{
    (void)ctx; (void)ids;
    F.n_reset++;
    for (int i = 0; i < F.n_as; i++) { F.as[i].state = QS_AS_NORMAL; F.as[i].level = 0; F.as[i].t_safe = 0; }
    return n;
}
static void f_ps(void *ctx, const qs_process_status_t *m) { (void)ctx; if (F.n_ps < 1024) F.ps[F.n_ps++] = *m; }
static void f_ds(void *ctx, const qs_drill_status_t *m) { (void)ctx; if (F.n_ds < 32) F.ds[F.n_ds++] = *m; }
static void f_log(void *ctx, const char *line)
{
    (void)ctx;
    if (F.n_log < 512) snprintf(F.log[F.n_log++], sizeof F.log[0], "%s", line);
}
static void f_rs(void *ctx, const qs_replay_status_t *m) { (void)ctx; if (F.n_rs < 16) F.rs[F.n_rs++] = *m; }
static const qs_sup_ops_t OPS = { f_spawn, f_kill, f_event_stations, f_devs_ready, f_inject, f_reset, f_ps, f_ds, f_log,
                                  f_rs };

static void fake_reset(void)
{
    memset(&F, 0, sizeof F);
    F.next_pid = 1000; F.devs_ready = 1; F.auto_die = 1; F.auto_status = 1; F.mute_alive = -1;
    const char *ids[3] = { "T1", "T2", "E-CEN" };
    F.n_as = 3;
    for (int i = 0; i < 3; i++) { snprintf(F.as[i].id, sizeof F.as[i].id, "%s", ids[i]); F.as[i].state = QS_AS_NORMAL; }
}
static void asset_status_now(int i);

static int logged(const char *needle)
{
    for (int i = 0; i < F.n_log; i++) if (strstr(F.log[i], needle)) return 1;
    return 0;
}
static int idx_of(const char *name)
{
    for (int i = 0; i < SUP.cfg.n; i++) if (!strcmp(SUP.cfg.p[i].name, name)) return i;
    return -1;
}
static int pid_of(const char *name) { int i = idx_of(name); return i < 0 ? -1 : SUP.ps[i].pid; }
static int alive(const char *name) { int i = idx_of(name); return i >= 0 && SUP.ps[i].alive; }
static int last_spawn(const char *name)    /* index into F.sp of the latest spawn of name, -1 */
{
    for (int i = F.n_spawn - 1; i >= 0; i--) if (!strcmp(F.sp[i].name, name)) return i;
    return -1;
}
static int spawns_of(const char *name)
{
    int n = 0;
    for (int i = 0; i < F.n_spawn; i++) if (!strcmp(F.sp[i].name, name)) n++;
    return n;
}
static int killed_with(int pid, int sig)
{
    for (int i = 0; i < F.n_kill; i++) if (F.kl[i].pid == pid && F.kl[i].sig == sig) return 1;
    return 0;
}
static void deliver(void)
{
    int n = F.n_pend;
    F.n_pend = 0;
    for (int i = 0; i < n; i++) qs_sup_on_death(&SUP, F.pend[i].pid, 1, F.pend[i].sig, NOW, W0 + NOW);
}
static void step(uint64_t ns)   /* advance time in 50 ms ticks, delivering deaths first */
{
    uint64_t end = NOW + ns;
    while (NOW < end) {
        NOW += QS_SUP_TICK_NS;
        deliver();
        if (F.auto_status && (NOW / QS_SUP_TICK_NS) % 2 == 0)
            for (int i = 0; i < F.n_as; i++) if (F.silent_as != i + 1) asset_status_now(i);
        if (F.auto_status && (NOW / QS_SUP_TICK_NS) % 10 == 0)          /* QS_PC_ALIVE at 2 Hz (N3) */
            for (int i = 0; i < F.n_as; i++) {
                int mute = F.mute_alive >= 0 ? F.mute_alive == i + 1 : F.silent_as == i + 1;
                if (mute) continue;
                char nm[40];
                snprintf(nm, sizeof nm, "asset-%s", F.as[i].id);
                unsigned bits = (unsigned)F.as[i].level & QS_ALIVE_LEVEL_MASK;
                qs_sup_on_alive(&SUP, pid_of(nm), bits, NOW, W0 + NOW);
            }
        qs_sup_tick(&SUP, NOW, W0 + NOW);
    }
}
static void die(const char *name, int signaled, int code) { qs_sup_on_death(&SUP, pid_of(name), signaled, code, NOW, W0 + NOW); }
static const qs_process_status_t *last_ps(const char *name)
{
    for (int i = F.n_ps - 1; i >= 0; i--) if (!strncmp(F.ps[i].name, name, sizeof F.ps[i].name)) return &F.ps[i];
    return NULL;
}

/* ------------------------------------------------------------------ configurations */
static const char *CONF_FULL =
    "# test table\n"
    "corpus=/data/quakestop/corpus\n"
    "boot_event=hero-ridgecrest-38457511\n"
    "drill_event=hero-ridgecrest-38457511\n"
    "drill_asset=T2\n"
    "drill_duration_s=70\n"
    "\n"
    "proc name=statusd role=statusd path=/q/bin/statusd policy=fifo prio=30 args=-p 30 -u 1002 -r 1001 -C {corpus}\n"
    "proc name=asset-T1 role=asset asset=T1 path=/q/bin/asset_ctl prio=55 args=--id {asset} -p 55 -u 1002\n"
    "proc name=asset-T2 role=asset asset=T2 path=/q/bin/asset_ctl prio=55 args=--id {asset} -p 55 -u 1002\n"
    "proc name=asset-E-CEN role=asset asset=E-CEN path=/q/bin/asset_ctl prio=55 args=--id {asset} -u 1002\n"
    "proc name=forecaster role=forecaster path=/q/bin/forecaster prio=20 optional=1\n"
    "proc name=station_rm role=station_rm path=/q/bin/station_rm prio=50 args=-u 1001 -p 50 {stations}\n"
    "proc name=detector role=detector path=/q/bin/detector prio=60 args=-c /q/run/settings.conf -a T1,T2,E-CEN -p 60 -u 1002 {stations}\n"
    "proc name=replayer role=replayer path=/q/bin/replayer prio=50 restart=never args=-e {event} -c {corpus} --uid 1001 {limit}\n"
    "proc name=qs_hog role=hog path=/q/bin/qs_hog prio=15 restart=never args=-t 4 -p 15 -s 20\n";

static void start_full(const char *text)
{
    fake_reset();
    NOW = S(100);
    static qs_sup_conf_t c;
    char err[160];
    int rc = qs_sup_conf_parse(text, &c, err, sizeof err);
    if (rc != 0) printf("  conf: %s\n", err);
    CHECK(rc == 0);
    qs_sup_init(&SUP, &c, &OPS, NULL, NOW, W0 + NOW);
    qs_sup_boot(&SUP, NOW, W0 + NOW);
}

/* ------------------------------------------------------------------ tests */
static void conf_parse_and_errors(void)
{
    static qs_sup_conf_t c;
    char err[160];
    CHECK(qs_sup_conf_parse(CONF_FULL, &c, err, sizeof err) == 0);
    CHECK(c.n == 9);
    CHECK(!strcmp(c.corpus, "/data/quakestop/corpus") && !strcmp(c.drill_asset, "T2") && c.drill_duration_s == 70);
    CHECK(!strcmp(c.boot_event, "hero-ridgecrest-38457511") && !strcmp(c.drill_event, "hero-ridgecrest-38457511"));
    CHECK(c.p[0].role == QS_ROLE_STATUSD && c.p[0].policy == QS_POL_FIFO && c.p[0].prio == 30 && c.p[0].restart == 1);
    CHECK(!strcmp(c.p[0].args, "-p 30 -u 1002 -r 1001 -C {corpus}"));
    CHECK(c.p[1].role == QS_ROLE_ASSET && !strcmp(c.p[1].asset, "T1") && c.p[1].uid == 0);
    CHECK(c.p[4].optional == 1 && c.p[4].args[0] == 0);
    CHECK(c.p[7].role == QS_ROLE_REPLAYER && c.p[7].restart == 0);
    CHECK(qs_sup_conf_find_role(&c, QS_ROLE_DETECTOR) == 6 && qs_sup_conf_find_role(&c, QS_ROLE_HOG) == 8);
    /* defaults */
    CHECK(qs_sup_conf_parse("proc name=a role=other path=/bin/a prio=10\n", &c, err, sizeof err) == 0);
    CHECK(c.n == 1 && !strcmp(c.drill_event, "hero-ridgecrest-38457511") && !strcmp(c.boot_event, c.drill_event));
    CHECK(c.drill_duration_s == QS_DRILL_DURATION_S && c.p[0].restart == 1 && c.p[0].policy == QS_POL_FIFO);
    CHECK(qs_sup_conf_parse("boot_event=none\nproc name=a role=other path=/bin/a prio=10 policy=rr uid=1003\n", &c, err, sizeof err) == 0);
    CHECK(c.boot_event[0] == 0 && c.p[0].policy == QS_POL_RR && c.p[0].uid == 1003 && c.p[0].gid == 1003);
    /* errors, each naming the line */
    static const char *bad[] = {
        "nosuch=1\n",                                                              /* unknown global */
        "proc name=a role=other path=/bin/a prio=10 colour=red\n",                 /* unknown field */
        "proc name=a role=other path=/bin/a\n",                                    /* prio missing */
        "proc name=a role=other path=bin/a prio=10\n",                             /* relative path */
        "proc name=a role=wizard path=/bin/a prio=10\n",                           /* role */
        "proc name=a/b role=other path=/bin/a prio=10\n",                          /* name chars */
        "proc name=a role=other path=/bin/a prio=255\n",                           /* prio range */
        "proc name=a role=other path=/bin/a prio=0\n",
        "proc name=a role=other path=/bin/a prio=10 policy=edf\n",
        "proc name=a role=other path=/bin/a prio=10\nproc name=a role=other path=/bin/b prio=10\n",   /* duplicate */
        "proc name=r role=replayer path=/bin/r prio=50 restart=always\n",          /* replayer must be never */
        "proc name=h role=hog path=/bin/h prio=15\n",                              /* hog defaults never; ok? no: */
        "proc name=x role=asset path=/bin/x prio=55\n",                            /* asset= missing */
        "proc name=x role=other asset=T1 path=/bin/x prio=55\n",                   /* asset= on a non-asset */
        "proc name=x role=other path=/bin/x prio=10 args=-v {stations}\n",         /* {stations}: rm/detector/forecaster only */
        "proc name=x role=other path=/bin/x prio=10 args=-e {nosuch}\n",           /* unknown token */
        "proc name=x role=detector path=/bin/x prio=60\nproc name=y role=detector path=/bin/y prio=60\n",   /* 2 detectors */
        "drill_duration_s=29\n",
        "drill_event=../etc\n",
        "proc name=x role=other path=/bin/x prio=10 optional=2\n",
        "proc name=x role=other path=/bin/x prio=10 prio=11\n",                    /* duplicate field */
        "drill_asset=T9\nproc name=x role=asset asset=T1 path=/bin/x prio=55\n",   /* drill_asset not in the table */
        "proc name=x role=other path=/bin/x prio=10 uid=70000\n",
        "proc role=other path=/bin/x prio=10\n",                                   /* name missing */
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int rc = qs_sup_conf_parse(bad[i], &c, err, sizeof err);
        if (i == 11) { CHECK(rc == 0 && c.p[0].restart == 0); continue; }      /* hog: restart=never by default */
        if (rc == 0) printf("  accepted bad conf %zu: %s", i, bad[i]);
        CHECK(rc == -1 && !strncmp(err, "line ", 5));
    }
    /* table capacity */
    static char big[QS_SUP_MAX_PROC * 64 + 128];
    big[0] = 0;
    for (int i = 0; i <= QS_SUP_MAX_PROC; i++) {
        size_t l = strlen(big);
        snprintf(big + l, sizeof big - l, "proc name=p%d role=other path=/bin/p prio=10\n", i);
    }
    CHECK(qs_sup_conf_parse(big, &c, err, sizeof err) == -1);
}

static void shipped_procs_conf(const char *path)
{
    if (!path) { printf("  (no procs.conf path given: shipped file not checked)\n"); return; }
    FILE *f = fopen(path, "rb");
    CHECK(f != NULL);
    if (!f) return;
    static char text[16384];
    size_t n = fread(text, 1, sizeof text - 1, f);
    fclose(f);
    text[n] = 0;
    static qs_sup_conf_t c;
    char err[160];
    int rc = qs_sup_conf_parse(text, &c, err, sizeof err);
    if (rc) printf("  %s: %s\n", path, err);
    CHECK(rc == 0);
    int st = qs_sup_conf_find_role(&c, QS_ROLE_STATUSD), det = qs_sup_conf_find_role(&c, QS_ROLE_DETECTOR);
    int rm = qs_sup_conf_find_role(&c, QS_ROLE_STATION_RM), rp = qs_sup_conf_find_role(&c, QS_ROLE_REPLAYER);
    int hog = qs_sup_conf_find_role(&c, QS_ROLE_HOG), fc = qs_sup_conf_find_role(&c, QS_ROLE_FORECASTER);
    CHECK(st >= 0 && det >= 0 && rm >= 0 && rp >= 0 && hog >= 0 && fc >= 0);
    if (st < 0 || det < 0 || rm < 0 || rp < 0 || hog < 0 || fc < 0) return;
    /* the brief's priorities */
    CHECK(c.p[rm].prio == QS_PRIO_STATION_RM && c.p[det].prio == QS_PRIO_DETECTOR && c.p[fc].prio == QS_PRIO_FORECASTER &&
          c.p[st].prio == QS_PRIO_STATUSD && c.p[rp].prio == QS_PRIO_REPLAYER);
    /* H1: the stop path in the privileged band, above anything a non-root process may use (63), in
     * the order detector > station_rm > replayer > assets > supervisor (its default -p) */
    CHECK(QS_PRIO_DETECTOR == 70 && QS_PRIO_STATION_RM == 68 && QS_PRIO_REPLAYER == 67 && QS_PRIO_ASSET == 65 &&
          QS_PRIO_SUPERVISOR == 64 && QS_PRIO_UNPRIV_MAX == 63);
    char pp[16];
    snprintf(pp, sizeof pp, "-p %d ", QS_PRIO_DETECTOR);   CHECK(strstr(c.p[det].args, pp) != NULL);
    snprintf(pp, sizeof pp, "-p %d ", QS_PRIO_STATION_RM); CHECK(strstr(c.p[rm].args, pp) != NULL);
    snprintf(pp, sizeof pp, "--prio %d ", QS_PRIO_REPLAYER); CHECK(strstr(c.p[rp].args, pp) != NULL);
    for (int i = 0; i < c.n; i++)                          /* everything else stays at or below 63 */
        if (c.p[i].role != QS_ROLE_DETECTOR && c.p[i].role != QS_ROLE_STATION_RM && c.p[i].role != QS_ROLE_REPLAYER &&
            c.p[i].role != QS_ROLE_ASSET) CHECK(c.p[i].prio <= QS_PRIO_UNPRIV_MAX);
    /* L4: statusd listens on the QEMU user-net guest address only */
    CHECK(strstr(c.p[st].args, "-b 10.0.2.15 ") != NULL);
    CHECK(c.p[hog].prio == 15 && strstr(c.p[hog].args, "-t 4 -p 15 -s 20") != NULL);
    /* the forecaster (Task 8b) is installed: not optional; drops to the service uid the detector accepts */
    CHECK(c.p[fc].optional == 0 && strstr(c.p[fc].args, "-p 20") && strstr(c.p[det].args, "-u 1002"));
    /* privileges (Task 13 fix round 1): every process but the supervisor drops root to its own uid
     * (qs_proto.h QS_UID_*); the forecaster accepts pulses from the detector's uid, the assets take
     * DECISION / HEARTBEAT from it and RESET from the service uid */
    char want[64];
    snprintf(want, sizeof want, "-u %d -g %d -d %d ", QS_UID_FORECASTER, QS_GID_SERVICE, QS_UID_DETECTOR);
    CHECK(strstr(c.p[fc].args, want) != NULL);     /* its own uid, not statusd's (fix round 2, B-I1) */
    snprintf(want, sizeof want, "-u %d -g %d ", QS_UID_SERVICE, QS_GID_SERVICE);
    CHECK(strstr(c.p[st].args, want) != NULL);
    snprintf(want, sizeof want, "-U %d -G %d ", QS_UID_DETECTOR, QS_GID_SERVICE);
    CHECK(strstr(c.p[det].args, want) != NULL);
    snprintf(want, sizeof want, "-U %d ", QS_UID_STATION);
    CHECK(strstr(c.p[rm].args, want) != NULL);
    CHECK(c.p[hog].uid == QS_UID_HOG && c.p[hog].gid == QS_UID_HOG);
    /* run 3, L-d: statusd's binding reads this table with the same parser: ids in order, -U 1010 + k */
    {
        const char *ids[8];
        long uids[8];
        int na = qs_sup_conf_assets(&c, ids, uids, 8);
        CHECK(na == 5);
        const char *want_ids[5] = { "T1", "T2", "E-CEN", "X-CEN", "D-CEN" };
        for (int k = 0; k < na && k < 5; k++) CHECK(!strcmp(ids[k], want_ids[k]) && uids[k] == QS_UID_ASSET_FIRST + k);
        /* whitespace-tolerant: extra spaces and tabs in args, -U anywhere */
        static qs_sup_conf_t w;
        char err[160];
        const char *txt = "proc name=a1 role=asset asset=A1 path=/q/asset_ctl prio=65 args=--id {asset}   -U\t1010 -p 65\n"
                          "proc name=a2 role=asset asset=A2 path=/q/asset_ctl prio=65 args=-U 1011\n"
                          "proc name=a3 role=asset asset=A3 path=/q/asset_ctl prio=65 args=--id {asset} -p 65\n";
        int rc = qs_sup_conf_parse(txt, &w, err, sizeof err);
        if (rc) printf("    %s\n", err);
        CHECK(rc == 0);
        na = qs_sup_conf_assets(&w, ids, uids, 8);
        CHECK(na == 3 && uids[0] == 1010 && uids[1] == 1011 && uids[2] == -1 && !strcmp(ids[1], "A2"));
    }
    /* M4: one uid per asset, QS_UID_ASSET_FIRST.. in table order */
    for (int i = 0, k = 0; i < c.n; i++) {
        if (c.p[i].role != QS_ROLE_ASSET) continue;
        snprintf(want, sizeof want, "-p %d -u %d -d %d -U %d", QS_PRIO_ASSET, QS_UID_SERVICE, QS_UID_DETECTOR,
                 QS_UID_ASSET_FIRST + k++);
        size_t wl = strlen(want), al = strlen(c.p[i].args);
        CHECK(al >= wl && !strcmp(c.p[i].args + al - wl, want));
        CHECK(QS_UID_ASSET_FIRST + k - 1 <= QS_UID_ASSET_LAST);
    }
    /* the same station list (and so the same index order) as the detector: both end with {stations} */
    size_t lf = strlen(c.p[fc].args), ld = strlen(c.p[det].args);
    CHECK(lf >= 10 && ld >= 10 && !strcmp(c.p[fc].args + lf - 10, "{stations}") && !strcmp(c.p[det].args + ld - 10, "{stations}"));
    int n_as = 0;
    for (int i = 0; i < c.n; i++) if (c.p[i].role == QS_ROLE_ASSET) { n_as++; CHECK(c.p[i].prio == QS_PRIO_ASSET); }
    CHECK(n_as == 5);
    CHECK(strstr(c.p[det].args, "-c " QS_SETTINGS_CONF_DEFAULT) != NULL && strstr(c.p[st].args, "-c " QS_SETTINGS_CONF_DEFAULT));
    CHECK(strstr(c.p[st].args, "-r 1001") != NULL && strstr(c.p[rp].args, "--uid 1001") != NULL);
    CHECK(strstr(c.p[rm].args, "-u 1001") != NULL);
    CHECK(!strcmp(c.drill_event, "hero-ridgecrest-38457511") && c.drill_asset[0]);
}

static void argv_expansion(void)
{
    static qs_sup_conf_t c;
    char err[160];
    CHECK(qs_sup_conf_parse(CONF_FULL, &c, err, sizeof err) == 0);
    char st[3][QS_SUP_ST_MAX] = { "CI.LRL", "CI.SRT", "CI.WBM" };
    qs_sup_subst_t s = { (const char (*)[QS_SUP_ST_MAX])st, 3, "hero-x", "/corp", 0 };
    char buf[QS_SUP_ARGBUF_MAX], *av[QS_SUP_ARGV_MAX];
    int n = qs_sup_argv(&c.p[6], &s, buf, sizeof buf, av, QS_SUP_ARGV_MAX);   /* detector */
    CHECK(n == 12 && !strcmp(av[0], "/q/bin/detector") && !strcmp(av[1], "-c") && !strcmp(av[9], "CI.LRL") &&
          !strcmp(av[11], "CI.WBM") && av[12] == NULL);
    n = qs_sup_argv(&c.p[7], &s, buf, sizeof buf, av, QS_SUP_ARGV_MAX);       /* replayer, no limit */
    CHECK(n == 7 && !strcmp(av[2], "hero-x") && !strcmp(av[4], "/corp") && av[7] == NULL);
    s.limit_s = 70;
    n = qs_sup_argv(&c.p[7], &s, buf, sizeof buf, av, QS_SUP_ARGV_MAX);
    CHECK(n == 9 && !strcmp(av[7], "--duration") && !strcmp(av[8], "70"));
    n = qs_sup_argv(&c.p[2], &s, buf, sizeof buf, av, QS_SUP_ARGV_MAX);       /* asset-T2 */
    CHECK(n == 7 && !strcmp(av[2], "T2"));
    n = qs_sup_argv(&c.p[4], &s, buf, sizeof buf, av, QS_SUP_ARGV_MAX);       /* forecaster: no args */
    CHECK(n == 1 && av[1] == NULL);
    CHECK(qs_sup_argv(&c.p[6], &s, buf, 20, av, QS_SUP_ARGV_MAX) == -1);       /* too small */
    CHECK(qs_sup_argv(&c.p[6], &s, buf, sizeof buf, av, 5) == -1);
}

static void helpers(void)
{
    CHECK(qs_sup_backoff_ns(1) == MS(100) && qs_sup_backoff_ns(2) == MS(200) && qs_sup_backoff_ns(3) == MS(400));
    CHECK(qs_sup_backoff_ns(4) == MS(800) && qs_sup_backoff_ns(5) == MS(1600) && qs_sup_backoff_ns(6) == MS(3200));
    CHECK(qs_sup_backoff_ns(7) == S(5) && qs_sup_backoff_ns(40) == S(5) && qs_sup_backoff_ns(0) == MS(100));
    CHECK(qs_sup_id_ok("hero-ridgecrest-38457511") && !qs_sup_id_ok("") && !qs_sup_id_ok("../x") && !qs_sup_id_ok("A"));
    char id65[66]; memset(id65, 'a', 65); id65[65] = 0;
    CHECK(!qs_sup_id_ok(id65) && qs_sup_id_ok(id65 + 1));
    CHECK(qs_sup_drill_faults("cpu_hog") == QS_DF_HOG && qs_sup_drill_faults("kill_forecaster") == QS_DF_KILL_FC);
    CHECK(qs_sup_drill_faults("flatline_station") == QS_DF_FLAT && qs_sup_drill_faults("kill_asset") == QS_DF_KILL_AS);
    CHECK(qs_sup_drill_faults("all") == QS_DF_ALL && qs_sup_drill_faults("hog") == 0 && qs_sup_drill_faults("") == 0);
    unsigned char h[38] = { 'Q', 'S', 'R', '1', 'C', 'I', 0, 0, 0, 0, 0, 0, 'S', 'R', 'T', 0, 0, 0, 0, 0 };
    char out[QS_SUP_ST_MAX];
    CHECK(qs_sup_qsr_station(h, sizeof h, out) == 0 && !strcmp(out, "CI.SRT"));
    CHECK(qs_sup_qsr_station(h, 10, out) == -1);
    h[0] = 'X'; CHECK(qs_sup_qsr_station(h, sizeof h, out) == -1); h[0] = 'Q';
    h[13] = '/'; CHECK(qs_sup_qsr_station(h, sizeof h, out) == -1); h[13] = 'R';
    h[4] = 0; CHECK(qs_sup_qsr_station(h, sizeof h, out) == -1); h[4] = 'C';
    memcpy(h + 12, "ABCDEFGH", 8); CHECK(qs_sup_qsr_station(h, sizeof h, out) == 0 && !strcmp(out, "CI.ABCDEFGH"));
    char st[3][QS_SUP_ST_MAX] = { "CI.WBM", "CI.LRL", "CI.SRT" };
    qs_sup_sort_stations(st, 3);
    CHECK(!strcmp(st[0], "CI.LRL") && !strcmp(st[1], "CI.SRT") && !strcmp(st[2], "CI.WBM"));
}

/* Review Focus 5: a process that exits at once, 10 times -> backoff grows 0.1 .. 5 s, restart_storm */
static void crash_loop_backoff_and_storm(void)
{
    start_full("boot_event=none\nproc name=crasher role=other path=/bin/false prio=10\n");
    CHECK(F.n_spawn == 1 && alive("crasher"));
    const uint64_t want[10] = { MS(100), MS(200), MS(400), MS(800), MS(1600), MS(3200), S(5), S(5), S(5), S(5) };
    int storm_at = -1;
    for (int k = 0; k < 10; k++) {
        NOW += MS(10);                        /* exits right away */
        die("crasher", 0, 1);
        const qs_process_status_t *p = last_ps("crasher");
        CHECK(p && p->state == (k == 0 ? QS_PROC_RESTARTING : QS_PROC_BACKOFF) && p->backoff_ms == want[k] / 1000000ull);
        int n0 = F.n_spawn;
        step(want[k] - QS_SUP_TICK_NS);       /* not yet */
        CHECK(F.n_spawn == n0);
        step(QS_SUP_TICK_NS);
        CHECK(F.n_spawn == n0 + 1);
        p = last_ps("crasher");
        CHECK(p && p->state == QS_PROC_RUNNING && p->restarts == (uint32_t)(k + 1) && p->last_restart_ns == W0 + NOW);
        if (storm_at < 0 && p && (p->flags & QS_PROC_F_STORM)) storm_at = k + 1;
    }
    printf("    backoff 100,200,400,800,1600,3200,5000 x4 ms; restart_storm at restart %d\n", storm_at);
    CHECK(storm_at == QS_SUP_STORM_N);
    CHECK(logged("restart_storm name=crasher"));
    /* stays up 10 s: storm cleared, the next death restarts after 0.1 s again */
    step(QS_SUP_STABLE_NS);
    const qs_process_status_t *p = last_ps("crasher");
    CHECK(p && !(p->flags & QS_PROC_F_STORM) && p->state == QS_PROC_RUNNING);
    die("crasher", 1, SIGSEGV);
    p = last_ps("crasher");
    CHECK(p && p->state == QS_PROC_RESTARTING && p->backoff_ms == 100);
    /* a storm below the window does not count: 5 restarts spread over > 30 s */
    start_full("boot_event=none\nproc name=slow role=other path=/bin/slow prio=10\n");
    for (int k = 0; k < 6; k++) {
        step(S(8));                            /* up 8 s each time: < 10 s, streak keeps growing */
        die("slow", 0, 1);
        step(S(6));
    }
    p = last_ps("slow");
    CHECK(p && !(p->flags & QS_PROC_F_STORM) && p->restarts == 6);
}

static void optional_missing_and_spawn_failure(void)
{
    fake_reset();
    snprintf(F.enoent_path, sizeof F.enoent_path, "/q/bin/forecaster");
    NOW = S(100);
    static qs_sup_conf_t c;
    char err[160];
    CHECK(qs_sup_conf_parse(CONF_FULL, &c, err, sizeof err) == 0);
    qs_sup_init(&SUP, &c, &OPS, NULL, NOW, W0 + NOW);
    qs_sup_boot(&SUP, NOW, W0 + NOW);
    const qs_process_status_t *p = last_ps("forecaster");
    CHECK(p && p->state == QS_PROC_DEAD && (p->flags & QS_PROC_F_MISSING) && (p->flags & QS_PROC_F_OPTIONAL));
    step(S(10));
    CHECK(spawns_of("forecaster") == 0 && logged("not installed"));
    /* a required binary that fails to spawn backs off like a crash */
    fake_reset();
    snprintf(F.enoent_path, sizeof F.enoent_path, "/bin/gone");
    NOW = S(100);
    CHECK(qs_sup_conf_parse("boot_event=none\nproc name=gone role=other path=/bin/gone prio=10\n", &c, err, sizeof err) == 0);
    qs_sup_init(&SUP, &c, &OPS, NULL, NOW, W0 + NOW);
    qs_sup_boot(&SUP, NOW, W0 + NOW);
    p = last_ps("gone");
    CHECK(p && p->state == QS_PROC_RESTARTING);
    step(S(1));
    p = last_ps("gone");
    CHECK(p && p->state == QS_PROC_BACKOFF && p->backoff_ms >= 200);
}

static void boot_order_and_priorities(void)
{
    start_full(CONF_FULL);
    /* statusd, assets, forecaster in table order, then station_rm for boot_event, then the detector */
    CHECK(F.n_spawn >= 6);
    CHECK(!strcmp(F.sp[0].name, "statusd") && !strcmp(F.sp[1].name, "asset-T1") && !strcmp(F.sp[4].name, "forecaster"));
    CHECK(!strcmp(F.sp[5].name, "station_rm") && !strcmp(F.sp[5].argv, "/q/bin/station_rm -u 1001 -p 50 CI.LRL CI.SRT CI.WBM"));
    CHECK(!strcmp(F.sp[0].argv, "/q/bin/statusd -p 30 -u 1002 -r 1001 -C /data/quakestop/corpus"));
    CHECK(!strcmp(F.sp[2].argv, "/q/bin/asset_ctl --id T2 -p 55 -u 1002"));
    step(MS(100));
    int d = last_spawn("detector");
    CHECK(d >= 0 && d >= 0 && !strcmp(F.sp[d].argv, "/q/bin/detector -c /q/run/settings.conf -a T1,T2,E-CEN -p 60 -u 1002 CI.LRL CI.SRT CI.WBM"));
    step(S(3));
    CHECK(!qs_sup_busy(&SUP) && spawns_of("replayer") == 0);
    const qs_process_status_t *p = last_ps("detector");
    CHECK(p && p->state == QS_PROC_RUNNING && p->prio == 60 && p->policy == QS_POL_FIFO && p->pid == (uint32_t)pid_of("detector"));
    CHECK(p && p->type == QS_ST_PROCESS && p->source == 6);
    /* a crash of an asset: restarted after 0.1 s, same argv */
    int old = pid_of("asset-T2");
    die("asset-T2", 1, SIGKILL);
    step(MS(150));
    CHECK(alive("asset-T2") && pid_of("asset-T2") != old && !strcmp(F.sp[last_spawn("asset-T2")].argv, "/q/bin/asset_ctl --id T2 -p 55 -u 1002"));
}

static void shutdown_reverse_order_no_restart(void)
{
    start_full(CONF_FULL);
    step(S(3));
    F.term_ignored_pid = pid_of("asset-T1");
    int n_spawn = F.n_spawn;
    qs_sup_shutdown(&SUP, NOW, W0 + NOW);
    /* reverse order: detector first (hog/replayer are not running), then station_rm, forecaster, ... */
    CHECK(F.n_kill >= 1 && F.kl[0].pid == pid_of("detector") && F.kl[0].sig == SIGTERM);
    CHECK(F.n_kill == 1);                  /* one at a time */
    step(MS(100));
    CHECK(F.n_kill >= 2 && F.kl[1].pid == pid_of("station_rm"));
    step(S(1));
    int order_ok = killed_with(pid_of("forecaster"), SIGTERM) && killed_with(pid_of("asset-E-CEN"), SIGTERM) &&
                   killed_with(pid_of("asset-T2"), SIGTERM) && killed_with(pid_of("asset-T1"), SIGTERM);
    CHECK(order_ok);
    CHECK(!killed_with(pid_of("statusd"), SIGTERM));   /* still waiting on asset-T1 (ignores SIGTERM) */
    CHECK(!qs_sup_shutdown_done(&SUP));
    step(QS_SUP_STOP_GRACE_NS);
    CHECK(killed_with(pid_of("asset-T1"), SIGKILL));
    step(MS(200));
    CHECK(killed_with(pid_of("statusd"), SIGTERM));
    step(MS(200));
    CHECK(qs_sup_shutdown_done(&SUP));
    CHECK(F.n_spawn == n_spawn);           /* nothing restarted */
    const qs_process_status_t *p = last_ps("asset-T2");
    CHECK(p && p->state == QS_PROC_DEAD);
    char d[64];
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_FAIL);
}

/* statuses as the detector / replayer / assets send them (statusd copies them to the supervisor) */
static void send_replay(int phase, uint64_t t0, const char *corpus)
{
    qs_replay_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_REPLAY; m.phase = (uint32_t)phase; m.t_ns = W0 + NOW; m.t0_ns = t0; m.n_stations = 3; m.speed = 1.0f;
    snprintf(m.corpus_id, sizeof m.corpus_id, "%s", corpus);
    qs_sup_on_status(&SUP, &m, sizeof m, NOW, W0 + NOW);
}
static void send_trigger(int st, uint32_t seq, uint64_t t_ns, uint64_t ev_ns, int first)
{
    qs_trigger_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_TRIGGER; m.source = (uint16_t)st; m.event_seq = seq; m.t_ns = t_ns; m.event_ns = ev_ns; m.first = (uint8_t)first;
    qs_sup_on_status(&SUP, &m, sizeof m, NOW, W0 + NOW);
}
static void send_decision(int level, uint32_t seq, uint64_t t_ns, uint64_t ev_ns)
{
    qs_decision_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_DECISION; m.level = level; m.event_seq = seq; m.t_ns = t_ns; m.event_ns = ev_ns;
    qs_sup_on_status(&SUP, &m, sizeof m, NOW, W0 + NOW);
}
static void send_asset_wd(const char *id, int state, int level, uint64_t t_safe, int wd)
{
    qs_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_ASSET; m.t_ns = W0 + NOW;
    snprintf(m.u.asset.id, sizeof m.u.asset.id, "%s", id);
    m.u.asset.state = (uint8_t)state; m.u.asset.level = (uint8_t)level; m.u.asset.t_safe_ns = t_safe;
    m.u.asset.cmd_level = (uint8_t)level; m.u.asset.t_cmd_ns = t_safe ? t_safe - S(5) : 0;
    m.u.asset.wd = (uint8_t)wd;
    qs_sup_on_status(&SUP, &m, sizeof m, NOW, W0 + NOW);
}
static void send_asset_raw(const char *id, int state, int level, uint64_t t_safe)
{
    send_asset_wd(id, state, level, t_safe, state == QS_AS_DEGRADED);
}
/* like asset_core.c derive(): the watchdog flag follows the heartbeats; the state shows
 * protection_degraded only when no safe/commanded state outranks it */
static void asset_status_now(int i)
{
    int fed = alive("detector") && !F.no_hb && NOW >= F.det_spawn_now + MS(300);
    int st = F.as[i].state == QS_AS_NORMAL && !fed ? QS_AS_DEGRADED : F.as[i].state;
    send_asset_wd(F.as[i].id, st, F.as[i].level, F.as[i].t_safe, !fed);
}
static void send_asset(const char *id, int state, int level, uint64_t t_safe)   /* an asset changes state */
{
    for (int i = 0; i < F.n_as; i++)
        if (!strcmp(F.as[i].id, id)) { F.as[i].state = state; F.as[i].level = level; F.as[i].t_safe = t_safe; }
    send_asset_raw(id, state, level, t_safe);
}
static void send_settings_note(int applied)
{
    qs_det_note_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_DETNOTE; m.kind = QS_DN_SETTINGS; m.a = applied; m.b = 3;
    qs_sup_on_status(&SUP, &m, sizeof m, NOW, W0 + NOW);
}

/* Ridgecrest-like timeline relative to t0: a stray CI.LRL pick at 23.7 s (event 1, no consensus),
 * then event 2: CI.SRT 33.24 s, CI.LRL +2.41 s, CI.WBM +2.6 s, level 2 at +2.96 s + extra. */
#define T_FIRST  MS(33240)
#define T_DEC    (T_FIRST + MS(2960))
static uint64_t g_extra_ns;      /* decision latency added in the faulted run */
static int g_asset_unsafe;       /* the faulted run leaves asset-E-CEN braking */

/* Drives one replayer run of the hero event: waits for the replayer spawn, sends START, the triggers
 * and the decision at their times, the assets' safe states, and lets the replayer exit after the run. */
static void drive_run(int faulted, uint32_t dur_s)
{
    int n0 = spawns_of("replayer");
    for (int i = 0; i < 400 && spawns_of("replayer") == n0; i++) step(QS_SUP_TICK_NS);
    CHECK(spawns_of("replayer") == n0 + 1);
    uint64_t t0 = W0 + NOW + QS_SUP_REPLAY_LEAD_NS;
    send_replay(QS_REPLAY_START, t0, "hero-ridgecrest-38457511");
    uint64_t lat = faulted ? g_extra_ns : 0;
    while (W0 + NOW < t0 + MS(23700)) step(QS_SUP_TICK_NS);
    send_trigger(0, 1, t0 + MS(23700), t0 + MS(23700), 1);
    while (W0 + NOW < t0 + T_FIRST) step(QS_SUP_TICK_NS);
    send_trigger(1, 2, t0 + T_FIRST, t0 + T_FIRST, 1);
    while (W0 + NOW < t0 + T_FIRST + MS(2410)) step(QS_SUP_TICK_NS);
    send_trigger(0, 2, t0 + T_FIRST + MS(2410), t0 + T_FIRST, 0);
    while (W0 + NOW < t0 + T_FIRST + MS(2600)) step(QS_SUP_TICK_NS);
    send_trigger(2, 2, t0 + T_FIRST + MS(2600), t0 + T_FIRST, 0);
    while (W0 + NOW < t0 + T_DEC + lat) step(QS_SUP_TICK_NS);
    send_decision(2, 2, t0 + T_DEC + lat, t0 + T_FIRST);
    while (W0 + NOW < t0 + T_DEC + S(20)) step(QS_SUP_TICK_NS);
    const char *ids[3] = { "T1", "T2", "E-CEN" };
    for (int i = 0; i < 3; i++) {
        int unsafe = faulted && g_asset_unsafe && i == 2;
        send_asset(ids[i], unsafe ? QS_AS_COMMANDED : QS_AS_SAFE, 2, unsafe ? 0 : W0 + NOW - S(1));
    }
    while (W0 + NOW < t0 + S(dur_s)) step(QS_SUP_TICK_NS);
    die("replayer", 0, 0);
    send_replay(QS_REPLAY_END, t0, "hero-ridgecrest-38457511");
}

static void replay_orchestration(void)
{
    start_full(CONF_FULL);
    step(S(3));
    int det0 = pid_of("detector"), rm0 = pid_of("station_rm"), n_reset = F.n_reset;
    char d[64];
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "../etc", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BADARG);
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "missing-event", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BADARG &&
          strstr(d, "no such corpus event"));
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "hog", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BADARG);
    CHECK(qs_sup_command(&SUP, 99, "", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BADARG);
    CHECK(qs_sup_command(&SUP, QS_SUP_STOP, "", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);   /* nothing running */
    int ps0 = F.n_ps;
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    CHECK(qs_sup_busy(&SUP));
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BUSY);
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "all", d, sizeof d, NOW, W0 + NOW) == QS_SUP_BUSY);
    step(QS_SUP_TICK_NS);
    /* the detector and station_rm are stopped (intended: not restarted with the old stations) ... */
    CHECK(killed_with(det0, SIGTERM) && killed_with(rm0, SIGTERM));
    step(MS(200));
    /* ... then started for exactly Napa's stations, station_rm first */
    int r = last_spawn("station_rm"), dd = last_spawn("detector");
    CHECK(r >= 0 && !strcmp(F.sp[r].argv, "/q/bin/station_rm -u 1001 -p 50 BK.BRK BK.CMC NC.CYB"));
    CHECK(dd > r && strstr(F.sp[dd].argv, " BK.BRK BK.CMC NC.CYB") != NULL);
    CHECK(spawns_of("replayer") == 0);
    step(QS_SUP_DET_SETTLE_NS);
    int rp = last_spawn("replayer");
    CHECK(rp >= 0 && !strcmp(F.sp[rp].argv, "/q/bin/replayer -e hero-napa-72282711 -c /data/quakestop/corpus --uid 1001"));
    CHECK(F.n_reset == n_reset);           /* statusd resets before forwarding: not duplicated */
    const qs_process_status_t *p = last_ps("detector");
    CHECK(p && p->state == QS_PROC_RUNNING && p->restarts == 0);   /* an intended restart is not a restart */
    /* ... and is shown as "restarting", never "dead" (the console must not flash a dead detector) */
    int n_restarting = 0, n_dead = 0;
    for (int i = ps0; i < F.n_ps; i++) {
        if (strcmp(F.ps[i].name, "detector") && strcmp(F.ps[i].name, "station_rm")) continue;
        if (F.ps[i].state == QS_PROC_RESTARTING) n_restarting++;
        if (F.ps[i].state == QS_PROC_DEAD) n_dead++;
    }
    if (n_restarting != 2 || n_dead) printf("    restarting=%d dead=%d\n", n_restarting, n_dead);
    CHECK(n_restarting == 2 && n_dead == 0);
    step(S(5));
    CHECK(qs_sup_busy(&SUP));
    die("replayer", 0, 0);
    step(QS_SUP_TICK_NS);
    CHECK(!qs_sup_busy(&SUP));
    p = last_ps("replayer");
    CHECK(p && p->state == QS_PROC_DEAD);
    step(S(1));
    CHECK(spawns_of("replayer") == 1);     /* restart=never */
    /* stop while replaying: SIGTERM to the replayer */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(3));
    int rpid = pid_of("replayer");
    CHECK(alive("replayer"));
    CHECK(qs_sup_command(&SUP, QS_SUP_STOP, "", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    CHECK(killed_with(rpid, SIGTERM));
    step(MS(200));
    CHECK(!qs_sup_busy(&SUP));
    /* stop during the preparation: the line still gets its station_rm + detector back, no replayer */
    int nrp = spawns_of("replayer");
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_TICK_NS);
    CHECK(qs_sup_command(&SUP, QS_SUP_STOP, "", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(3));
    CHECK(spawns_of("replayer") == nrp && alive("detector") && alive("station_rm") && !qs_sup_busy(&SUP));
    CHECK(strstr(F.sp[last_spawn("detector")].argv, " CI.LRL CI.SRT CI.WBM") != NULL);
    /* a detector crash mid-replay restarts it with the same stations */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(3));
    die("detector", 1, SIGSEGV);
    step(MS(150));
    CHECK(alive("detector") && strstr(F.sp[last_spawn("detector")].argv, " BK.BRK BK.CMC NC.CYB") != NULL);
    CHECK(last_ps("detector")->restarts == 1);
}

static int drill_end(qs_drill_status_t *out)
{
    for (int i = 0; i < F.n_ds; i++) if (F.ds[i].phase == QS_DRILL_END) { *out = F.ds[i]; return 1; }
    return 0;
}

/* CONF_FULL with the shipped forecaster form: {stations}, so it follows the runs with the detector */
static const char *conf_fc_follows(void)
{
    static char buf[4096];
    const char *old = "proc name=forecaster role=forecaster path=/q/bin/forecaster prio=20 optional=1\n";
    const char *neu = "proc name=forecaster role=forecaster path=/q/bin/forecaster prio=20 args=-c /q/run/settings.conf -p 20 -u 1007 -d 1003 {stations}\n";
    const char *at = strstr(CONF_FULL, old);
    if (!at) return CONF_FULL;
    snprintf(buf, sizeof buf, "%.*s%s%s", (int)(at - CONF_FULL), CONF_FULL, neu, at + strlen(old));
    return buf;
}

static void drill_all_with(const char *conf)
{
    start_full(conf);
    step(S(3));
    char d[64];
    g_extra_ns = MS(3);
    g_asset_unsafe = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "all", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    CHECK(F.n_ds == 1 && F.ds[0].phase == QS_DRILL_START && !strcmp(F.ds[0].name, "all") && F.ds[0].type == QS_ST_DRILL);
    CHECK(!strcmp(F.ds[0].detail, "baseline: clean replay first"));
    CHECK(qs_sup_busy(&SUP));
    /* no baseline in this boot: the baseline runs first (clean, reset twice, --duration 70) */
    int n_reset = F.n_reset;
    drive_run(0, 70);
    CHECK(F.n_reset == n_reset + 2);
    CHECK(strstr(F.sp[last_spawn("replayer")].argv, "--duration 70") != NULL);
    CHECK(spawns_of("qs_hog") == 0 && F.n_inj == 0);
    int as0 = pid_of("asset-T2");
    /* the faulted run */
    int n0 = spawns_of("replayer");
    for (int i = 0; i < 400 && spawns_of("replayer") == n0; i++) step(QS_SUP_TICK_NS);
    int fc0 = pid_of("forecaster");        /* a following forecaster was restarted with the run's stations */
    CHECK(alive("forecaster"));
    uint64_t t0 = W0 + NOW + QS_SUP_REPLAY_LEAD_NS;
    send_replay(QS_REPLAY_START, t0, "hero-ridgecrest-38457511");
    while (W0 + NOW < t0 + T_FIRST - QS_DRILL_FAULT_LEAD_NS - MS(100)) step(QS_SUP_TICK_NS);
    CHECK(spawns_of("qs_hog") == 0 && F.n_inj == 0);
    step(MS(200));
    /* hog and flatline 3 s before the first trigger; flatline on the station that triggered 2nd (CI.LRL) */
    CHECK(spawns_of("qs_hog") == 1 && !strcmp(F.sp[last_spawn("qs_hog")].argv, "/q/bin/qs_hog -t 4 -p 15 -s 20"));
    CHECK(F.n_inj == 1 && !strcmp(F.inj[0].st, "CI.LRL") && F.inj[0].mode == QS_INJ_FLATLINE);
    send_trigger(1, 2, t0 + T_FIRST, t0 + T_FIRST, 1);
    while (W0 + NOW < t0 + T_FIRST + QS_DRILL_KILL_FC_NS + MS(60)) step(QS_SUP_TICK_NS);
    CHECK(killed_with(fc0, SIGKILL));      /* the forecaster during the event */
    step(MS(200));
    CHECK(alive("forecaster") && pid_of("forecaster") != fc0);   /* restarted after 0.1 s */
    send_trigger(2, 2, t0 + T_FIRST + MS(2600), t0 + T_FIRST, 0);
    while (W0 + NOW < t0 + T_DEC + g_extra_ns) step(QS_SUP_TICK_NS);
    send_decision(2, 2, t0 + T_DEC + g_extra_ns, t0 + T_FIRST);
    CHECK(!killed_with(as0, SIGKILL));
    while (W0 + NOW < t0 + T_DEC + QS_DRILL_KILL_AS_NS + MS(60)) step(QS_SUP_TICK_NS);
    CHECK(killed_with(as0, SIGKILL));      /* the train mid-braking */
    step(MS(200));
    CHECK(alive("asset-T2") && pid_of("asset-T2") != as0);
    while (W0 + NOW < t0 + T_FIRST + S(17)) step(QS_SUP_TICK_NS);
    die("qs_hog", 0, 0);                   /* the hog ends after its 20 s */
    while (W0 + NOW < t0 + T_DEC + S(20)) step(QS_SUP_TICK_NS);
    send_asset("T1", QS_AS_SAFE, 2, W0 + NOW - S(1));
    send_asset("T2", QS_AS_SAFE, 2, W0 + NOW - S(1));
    send_asset("E-CEN", QS_AS_SAFE, 2, W0 + NOW - S(1));
    qs_drill_status_t e;
    CHECK(!drill_end(&e));
    while (W0 + NOW < t0 + S(70)) step(QS_SUP_TICK_NS);
    die("replayer", 0, 0);
    step(QS_DRILL_SETTLE_MIN_NS + QS_SUP_TICK_NS);
    CHECK(drill_end(&e));
    printf("    drill all: result %s detail \"%s\"\n", e.result == QS_DRILL_PASS ? "pass" : "fail", e.detail);
    CHECK(e.result == QS_DRILL_PASS && !strcmp(e.name, "all"));
    CHECK(!strcmp(e.detail, "level 2=2, dt +3.0 ms, 3/3 safe, rst fc=1 T2=1"));
    CHECK(F.n_inj == 2 && F.inj[1].mode == QS_INJ_CLEAR);    /* the flatline is cleared after the run */
    CHECK(!qs_sup_busy(&SUP));
    CHECK(logged("drill end name=all result=pass"));
    /* the next drill reuses the baseline just recorded: no extra baseline run */
    F.n_ds = 0;
    g_extra_ns = MS(25);                  /* now the decision moves by 25 ms: fail */
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "cpu_hog", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    int nrun = spawns_of("replayer");
    drive_run(1, 70);
    step(QS_DRILL_SETTLE_MIN_NS + QS_SUP_TICK_NS);
    for (int i = 0; i < 600 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);   /* hog never exited: SIGTERM'd at settle */
    CHECK(spawns_of("replayer") == nrun + 1);
    CHECK(F.ds[0].phase == QS_DRILL_START && !strncmp(F.ds[0].detail, "baseline: reused", 16));
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && !strcmp(e.detail, "level 2=2, dt +25.0 ms, 3/3 safe; dt > 20 ms"));
    printf("    drill cpu_hog (+25 ms): result fail detail \"%s\"\n", e.detail);
    CHECK(F.n_rs == 0);                    /* every run here had its START and END: no supervisor end line */
}

static void drill_all_end_to_end(void) { drill_all_with(CONF_FULL); }
static void drill_all_end_to_end_fc_follows(void) { drill_all_with(conf_fc_follows()); }

/* procs.conf gives the forecaster {stations}: it is stopped and started with the detector on every
 * run, with the same sorted list, so the TRIGGER pulse's station index means the same station */
static void forecaster_follows_stations(void)
{
    const char *conf = conf_fc_follows();
    CHECK(conf != CONF_FULL);
    start_full(conf);
    /* boot: not with the boot processes, but right after the detector, with the boot event's list */
    CHECK(F.n_spawn >= 5 && strcmp(F.sp[4].name, "forecaster") != 0);
    step(MS(100));
    int d = last_spawn("detector"), f = last_spawn("forecaster");
    CHECK(d >= 0 && f > d && !strcmp(F.sp[f].argv, "/q/bin/forecaster -c /q/run/settings.conf -p 20 -u 1007 -d 1003 CI.LRL CI.SRT CI.WBM"));
    CHECK(spawns_of("forecaster") == 1);
    step(S(3));
    int fc0 = pid_of("forecaster"), ps0 = F.n_ps;
    char dt[64];
    /* a replay of another event: stopped with the detector, back after it with exactly Napa's list */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", dt, sizeof dt, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_TICK_NS);
    CHECK(killed_with(fc0, SIGTERM));
    step(MS(200));
    d = last_spawn("detector"); f = last_spawn("forecaster");
    CHECK(d >= 0 && f > d && !strcmp(F.sp[f].argv, "/q/bin/forecaster -c /q/run/settings.conf -p 20 -u 1007 -d 1003 BK.BRK BK.CMC NC.CYB"));
    CHECK(!strcmp(F.sp[d].argv + strlen(F.sp[d].argv) - strlen("BK.BRK BK.CMC NC.CYB"), "BK.BRK BK.CMC NC.CYB"));
    const qs_process_status_t *p = last_ps("forecaster");
    CHECK(p && p->state == QS_PROC_RUNNING && p->restarts == 0);  /* an intended restart is not a restart */
    int n_dead = 0;
    for (int i = ps0; i < F.n_ps; i++) if (!strcmp(F.ps[i].name, "forecaster") && F.ps[i].state == QS_PROC_DEAD) n_dead++;
    CHECK(n_dead == 0);
    /* a crash mid-run: restarted with the same (current) list */
    int fc1 = pid_of("forecaster");
    die("forecaster", 1, SIGKILL);
    step(MS(150));
    f = last_spawn("forecaster");
    CHECK(alive("forecaster") && pid_of("forecaster") != fc1 && strstr(F.sp[f].argv, " BK.BRK BK.CMC NC.CYB") != NULL);
    step(S(3));
    die("replayer", 0, 0);
    step(S(1));
    CHECK(!qs_sup_busy(&SUP));
    /* no boot event: started at boot without stations (it then scans /dev/qs/station/) */
    static char nob[4096];
    const char *be = strstr(conf, "boot_event=");
    const char *nl = be ? strchr(be, '\n') : NULL;
    CHECK(be && nl);
    if (!be || !nl) return;
    snprintf(nob, sizeof nob, "%.*sboot_event=none\n%s", (int)(be - conf), conf, nl + 1);
    start_full(nob);
    f = last_spawn("forecaster");
    CHECK(f >= 0 && !strcmp(F.sp[f].argv, "/q/bin/forecaster -c /q/run/settings.conf -p 20 -u 1007 -d 1003"));
    CHECK(spawns_of("detector") == 0);
}

static void drill_kill_forecaster_without_forecaster(void)
{
    fake_reset();
    snprintf(F.enoent_path, sizeof F.enoent_path, "/q/bin/forecaster");
    NOW = S(100);
    static qs_sup_conf_t c;
    char err[160], d[64];
    CHECK(qs_sup_conf_parse(CONF_FULL, &c, err, sizeof err) == 0);
    qs_sup_init(&SUP, &c, &OPS, NULL, NOW, W0 + NOW);
    qs_sup_boot(&SUP, NOW, W0 + NOW);
    step(S(3));
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "kill_forecaster", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    qs_drill_status_t e;
    CHECK(F.n_ds == 2 && F.ds[0].phase == QS_DRILL_START && drill_end(&e));
    CHECK(e.result == QS_DRILL_FAIL && !strcmp(e.detail, "no forecaster"));
    CHECK(!qs_sup_busy(&SUP) && spawns_of("replayer") == 0);
    /* `all` without a forecaster: runs the other faults, fails honestly with the reason first */
    F.n_ds = 0;
    g_extra_ns = 0; g_asset_unsafe = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "all", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_run(0, 70);
    drive_run(1, 70);
    for (int i = 0; i < 1000 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && strstr(e.detail, "; no forecaster") && !strncmp(e.detail, "level 2=2, dt +0.0 ms, 3/3 safe, rst T2=1", 41));
    printf("    drill all, no forecaster: fail \"%s\"\n", e.detail);
}

static void drill_stop_and_settings_invalidate(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    g_extra_ns = 0; g_asset_unsafe = 0;
    /* a console replay of the drill event is a clean baseline ... */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_run(0, 150);
    step(S(1));
    CHECK(SUP.have_baseline);
    /* ... until settings change */
    send_settings_note(0);
    CHECK(SUP.have_baseline);              /* a rejected revision changes nothing */
    send_settings_note(1);
    CHECK(!SUP.have_baseline);
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_run(0, 150);
    step(S(1));
    CHECK(SUP.have_baseline);
    /* stop during a drill's faulted run: hog and replayer stopped, flatline cleared, drill fails */
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "all", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    int n0 = spawns_of("replayer");
    for (int i = 0; i < 400 && spawns_of("replayer") == n0; i++) step(QS_SUP_TICK_NS);
    CHECK(spawns_of("replayer") == n0 + 1);    /* baseline reused: straight to the faulted run */
    uint64_t t0 = W0 + NOW + QS_SUP_REPLAY_LEAD_NS;
    send_replay(QS_REPLAY_START, t0, "hero-ridgecrest-38457511");
    while (W0 + NOW < t0 + T_FIRST) step(QS_SUP_TICK_NS);
    CHECK(alive("qs_hog") && F.n_inj == 1);
    int hog = pid_of("qs_hog"), rp = pid_of("replayer");
    CHECK(qs_sup_command(&SUP, QS_SUP_STOP, "", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    CHECK(killed_with(hog, SIGTERM) && killed_with(rp, SIGTERM));
    step(S(2));
    qs_drill_status_t e;
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && strstr(e.detail, "stopped by operator"));
    CHECK(F.n_inj == 2 && F.inj[1].mode == QS_INJ_CLEAR);
    CHECK(!qs_sup_busy(&SUP));
}


/* the replayer starts only once every asset is heartbeat-fed again after the detector restart */
static void replay_waits_for_assets(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    /* fed 300 ms after the detector spawn: the replayer follows the 1.5 s settle as before */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(2));
    CHECK(spawns_of("replayer") == 1);
    send_replay(QS_REPLAY_START, W0 + NOW, "hero-napa-72282711");
    die("replayer", 0, 0);
    send_replay(QS_REPLAY_END, W0 + NOW, "hero-napa-72282711");
    step(MS(100));
    CHECK(F.n_rs == 0);                    /* START and END came from the replayer: nothing from us */
    /* assets never fed: no replay, the run fails with a clear log line */
    F.no_hb = 1;
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_ASSET_WAIT_NS + S(1));
    CHECK(spawns_of("replayer") == 1 && !qs_sup_busy(&SUP));
    CHECK(logged("run failed event=hero-napa-72282711: asset T1 watchdog tripped after detector restart"));
    /* no replayer, so the supervisor sends the replay end itself (aborted), once */
    CHECK(F.n_rs == 1 && F.rs[0].type == QS_ST_REPLAY && F.rs[0].phase == QS_REPLAY_ABORT &&
          F.rs[0].source == QS_REPLAY_SRC_SUPERVISOR && !strcmp(F.rs[0].corpus_id, "hero-napa-72282711") &&
          F.rs[0].t0_ns == 0 && F.rs[0].n_stations == 3);
    /* a drill in the same state: the drill fails with that detail (and its baseline replay's end) */
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "cpu_hog", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_ASSET_WAIT_NS + S(2));
    qs_drill_status_t e;
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && strstr(e.detail, "asset T1 watchdog tripped"));
    CHECK(F.n_rs == 2 && !strcmp(F.rs[1].corpus_id, "hero-ridgecrest-38457511"));
    CHECK(spawns_of("replayer") == 1 && !qs_sup_busy(&SUP));
    /* the normal run sent no replay status of its own (the replayer does) */
    F.no_hb = 0;
    step(S(1));
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(3));
    CHECK(spawns_of("replayer") == 2);
    send_replay(QS_REPLAY_START, W0 + NOW, "hero-napa-72282711");
    die("replayer", 0, 0);
    send_replay(QS_REPLAY_END, W0 + NOW, "hero-napa-72282711");
    step(MS(100));
    CHECK(F.n_rs == 2 && !qs_sup_busy(&SUP));
}

/* the detail names the asset and why: silent (no status at all) vs watchdog tripped; an asset latched
 * in a safe state (stopped) with no heartbeats is not fed, although its state is not
 * protection_degraded */
static void assets_fed_names_the_asset(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    F.silent_as = 3;                                   /* E-CEN sends nothing */
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_ASSET_WAIT_NS + S(1));
    CHECK(spawns_of("replayer") == 0 && !qs_sup_busy(&SUP));
    CHECK(logged("run failed event=hero-napa-72282711: asset E-CEN silent after detector restart"));
    F.silent_as = 0;
    /* T2 latched stopped (a previous event, not reset) and no heartbeats reach the assets */
    F.no_hb = 1;
    F.as[1].state = QS_AS_SAFE; F.as[1].level = 2; F.as[1].t_safe = W0 + NOW;
    F.as[0].state = QS_AS_SAFE; F.as[0].level = 2; F.as[0].t_safe = W0 + NOW;
    F.as[2].state = QS_AS_SAFE; F.as[2].level = 2; F.as[2].t_safe = W0 + NOW;
    F.n_log = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(QS_SUP_ASSET_WAIT_NS + S(1));
    CHECK(spawns_of("replayer") == 0 && !qs_sup_busy(&SUP));
    CHECK(logged("run failed event=hero-napa-72282711: asset T1 watchdog tripped after detector restart"));
    const qs_sup_asrec_t *a = NULL;
    for (int i = 0; i < SUP.run.rec.n_as; i++) if (!strcmp(SUP.run.rec.as[i].id, "T1")) a = &SUP.run.rec.as[i];
    CHECK(a && a->state == QS_AS_SAFE && a->wd == 1);
    CHECK(F.n_rs == 2);
    /* the supervisor's own end, echoed back by statusd, never lands in a run's record */
    qs_sup_rec_t r;
    qs_sup_rec_init(&r, "hero-napa-72282711", NULL, 0, W0);
    CHECK(qs_sup_rec_status(&r, &F.rs[1], sizeof F.rs[1]) == 0 && !r.ended && !r.aborted);
    qs_replay_status_t own = F.rs[1];
    own.source = QS_REPLAY_SRC_REPLAYER;
    CHECK(qs_sup_rec_status(&r, &own, sizeof own) == 1 && r.ended && r.aborted);
}

/* an old station_rm that cannot be stopped: the run fails, no replay on the wrong station set */
static void stop_old_timeout_fails(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    F.kill_ignored_pid = pid_of("station_rm");
    int nrm = spawns_of("station_rm");
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(8));
    CHECK(killed_with(F.kill_ignored_pid, SIGKILL));
    CHECK(spawns_of("station_rm") == nrm && spawns_of("replayer") == 0 && !qs_sup_busy(&SUP));
    CHECK(logged("run failed event=hero-napa-72282711: old station_rm did not exit"));
    CHECK(F.n_rs == 1 && F.rs[0].phase == QS_REPLAY_ABORT && !strcmp(F.rs[0].corpus_id, "hero-napa-72282711"));
}

/* the old detector cannot be stopped but station_rm did exit: station_rm comes back on the old
 * stations (running), never left down while its process line says restarting */
static void stop_old_timeout_station_rm_back(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    F.kill_ignored_pid = pid_of("detector");
    int nrm = spawns_of("station_rm");
    CHECK(alive("station_rm") && strstr(F.sp[last_spawn("station_rm")].argv, "CI.SRT"));
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-napa-72282711", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    step(S(1));
    const qs_process_status_t *p = last_ps("station_rm");
    CHECK(!alive("station_rm") && p && p->state == QS_PROC_RESTARTING);    /* the intended restart, meanwhile */
    step(S(8));
    CHECK(logged("run failed event=hero-napa-72282711: old detector did not exit"));
    CHECK(spawns_of("station_rm") == nrm + 1 && alive("station_rm"));
    CHECK(strstr(F.sp[last_spawn("station_rm")].argv, "CI.LRL CI.SRT CI.WBM") != NULL);   /* the old (Ridgecrest) set */
    p = last_ps("station_rm");
    CHECK(p && p->state == QS_PROC_RUNNING && p->pid == (uint32_t)pid_of("station_rm"));
    CHECK(spawns_of("replayer") == 0 && !qs_sup_busy(&SUP));
    CHECK(F.n_rs == 1 && F.rs[0].phase == QS_REPLAY_ABORT);
}

/* a run whose t0 was only estimated (no START status) never becomes the drill baseline */
static void estimated_t0_not_baseline(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    for (int i = 0; i < 400 && spawns_of("replayer") == 0; i++) step(QS_SUP_TICK_NS);
    uint64_t t0 = W0 + NOW + QS_SUP_REPLAY_LEAD_NS;
    step(S(4));                            /* no START: estimated after 3 s */
    while (W0 + NOW < t0 + T_FIRST) step(QS_SUP_TICK_NS);
    send_trigger(1, 2, t0 + T_FIRST, t0 + T_FIRST, 1);
    send_decision(2, 2, t0 + T_DEC, t0 + T_FIRST);
    step(S(5));
    die("replayer", 0, 0);
    step(S(1));
    CHECK(!qs_sup_busy(&SUP) && SUP.run.rec.t0_est && SUP.run.rec.max_level == 2);
    CHECK(!SUP.have_baseline && logged("not a baseline (t0 estimated"));
    /* an estimated t0 is not a START: the console gets the aborted end line */
    CHECK(F.n_rs == 1 && F.rs[0].phase == QS_REPLAY_ABORT && F.rs[0].source == QS_REPLAY_SRC_SUPERVISOR &&
          logged("aborted (the replayer sent no START status)"));
}

/* The replayer is spawned but dies before its START status: one aborted end, sent by the supervisor.
 * A replayer that sent START and END gets none (drill_all_with's runs: F.n_rs stays 0). */
static void replayer_dies_before_start(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    for (int i = 0; i < 400 && spawns_of("replayer") == 0; i++) step(QS_SUP_TICK_NS);
    CHECK(spawns_of("replayer") == 1 && F.n_rs == 0);
    step(MS(500));
    die("replayer", 0, 1);                 /* e.g. a corrupt .qsr: exits 1 before START */
    step(S(1));
    CHECK(!qs_sup_busy(&SUP) && SUP.run.rec.aborted && !SUP.run.rec.started);
    CHECK(F.n_rs == 1 && F.rs[0].phase == QS_REPLAY_ABORT && F.rs[0].source == QS_REPLAY_SRC_SUPERVISOR &&
          !strcmp(F.rs[0].corpus_id, "hero-ridgecrest-38457511"));
    CHECK(logged("aborted (the replayer sent no START status)"));
}

/* Drives the faulted run of a single-fault drill with the baseline reused; die_hog: the hog exits
 * at once; end_at: the replayer exits this long after t0 (0 = 70 s). */
static void drive_fault_run(int die_hog, uint64_t end_at)
{
    int n0 = spawns_of("replayer");
    for (int i = 0; i < 400 && spawns_of("replayer") == n0; i++) step(QS_SUP_TICK_NS);
    CHECK(spawns_of("replayer") == n0 + 1);
    uint64_t t0 = W0 + NOW + QS_SUP_REPLAY_LEAD_NS;
    send_replay(QS_REPLAY_START, t0, "hero-ridgecrest-38457511");
    uint64_t end = t0 + (end_at ? end_at : S(70));
    int hog_seen = 0, fed = 0;
    while (W0 + NOW < end) {
        step(QS_SUP_TICK_NS);
        if (die_hog && !hog_seen && alive("qs_hog")) { hog_seen = 1; die("qs_hog", 0, 1); }
        if (!fed && W0 + NOW >= t0 + T_FIRST) { fed = 1; send_trigger(1, 2, t0 + T_FIRST, t0 + T_FIRST, 1); }
        if (fed == 1 && W0 + NOW >= t0 + T_DEC) { fed = 2; send_decision(2, 2, t0 + T_DEC, t0 + T_FIRST); }
        if (fed == 2 && W0 + NOW >= t0 + T_DEC + S(20)) {
            fed = 3;
            send_asset("T1", QS_AS_SAFE, 2, W0 + NOW - S(1));
            send_asset("T2", QS_AS_SAFE, 2, W0 + NOW - S(1));
            send_asset("E-CEN", QS_AS_SAFE, 2, W0 + NOW - S(1));
        }
    }
    die("replayer", 0, 0);
    send_replay(QS_REPLAY_END, t0, "hero-ridgecrest-38457511");
}

/* faults that were never in effect fail the drill; drill_duration_s must cover the faults */
static void drill_fault_not_in_effect(void)
{
    start_full(CONF_FULL);
    step(S(3));
    char d[64];
    g_extra_ns = 0; g_asset_unsafe = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_REPLAY, "hero-ridgecrest-38457511", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_run(0, 150);
    step(S(1));
    CHECK(SUP.have_baseline);
    qs_drill_status_t e;
    /* the hog exits at once: not running during detection */
    F.n_ds = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "cpu_hog", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_fault_run(1, 0);
    for (int i = 0; i < 800 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && strstr(e.detail, "; qs_hog not running"));
    CHECK(!strncmp(e.detail, "level 2=2, dt +0.0 ms, 3/3 safe; ", 33));
    CHECK(logged("qs_hog not running during detection (exit 1)"));
    printf("    hog exits at once: \"%s\"\n", e.detail);
    /* the replay ends before kill_asset's time (decision + 2 s): the asset is never killed */
    F.n_ds = 0;
    int as0 = pid_of("asset-T2");
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "kill_asset", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_fault_run(0, T_DEC + S(1));
    for (int i = 0; i < 800 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);
    CHECK(!killed_with(as0, SIGKILL));
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && strstr(e.detail, "; fault kill_asset not applied"));
    printf("    run ends before kill_asset: \"%s\"\n", e.detail);
    /* a healthy single-fault drill on the same baseline still passes */
    F.n_ds = 0;
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "cpu_hog", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_fault_run(0, 0);
    for (int i = 0; i < 800 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);
    CHECK(drill_end(&e) && e.result == QS_DRILL_PASS && !strcmp(e.detail, "level 2=2, dt +0.0 ms, 3/3 safe"));
    CHECK(qs_sup_drill_need_ns(QS_DF_KILL_AS, T_FIRST, T_DEC) == T_DEC + QS_DRILL_KILL_AS_NS + QS_DRILL_MARGIN_NS);
    CHECK(qs_sup_drill_need_ns(QS_DF_HOG, T_FIRST, T_DEC) == T_DEC + QS_DRILL_MARGIN_NS);
}

/* drill_duration_s too short for the baseline's decision + kill_asset + margin: refused */
static void drill_duration_checked(void)
{
    static char conf[4096];
    snprintf(conf, sizeof conf, "%s", CONF_FULL);
    char *p = strstr(conf, "drill_duration_s=70");
    memcpy(p, "drill_duration_s=40", 19);                 /* needs 36.2 + 2 + 5 s */
    start_full(conf);
    step(S(3));
    char d[64];
    g_extra_ns = 0; g_asset_unsafe = 0;
    /* baseline run first (with --duration 40 it still decides), then the check ends the drill */
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "kill_asset", d, sizeof d, NOW, W0 + NOW) == QS_SUP_OK);
    drive_run(0, 40);
    qs_drill_status_t e;
    for (int i = 0; i < 400 && !drill_end(&e); i++) step(QS_SUP_TICK_NS);
    CHECK(drill_end(&e) && e.result == QS_DRILL_FAIL && !strcmp(e.detail, "drill_duration_s 40 < 44 s needed"));
    printf("    short drill_duration_s: \"%s\"\n", e.detail);
    CHECK(spawns_of("replayer") == 1 && !qs_sup_busy(&SUP));
    /* with the baseline now recorded, the command itself is refused */
    CHECK(SUP.have_baseline);
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "kill_asset", d, sizeof d, NOW, W0 + NOW) == QS_SUP_FAIL &&
          !strcmp(d, "drill_duration_s 40 < 44 s needed"));
    CHECK(qs_sup_command(&SUP, QS_SUP_DRILL, "flatline_station", d, sizeof d, NOW, W0 + NOW) == QS_SUP_FAIL);   /* 41.2 s */
}

/* ---- the evaluation, with fixtures ---- */
static void mk_rec(qs_sup_rec_t *r, uint64_t start, uint64_t t0, int level, uint64_t lat, int n_safe)
{
    char st[3][QS_SUP_ST_MAX] = { "CI.LRL", "CI.SRT", "CI.WBM" };
    qs_sup_rec_init(r, "hero-ridgecrest-38457511", (const char (*)[QS_SUP_ST_MAX])st, 3, start);
    r->t0_ns = t0; r->started = r->ended = r->exit_ok = 1;
    r->max_level = level; r->n_dec = level ? 1 : 0;
    r->dec_event_ns = t0 + T_FIRST; r->dec_t_ns = t0 + T_FIRST + lat; r->dec_seq = 2;
    r->n_tr = 2;
    r->tr[0] = (qs_sup_trrec_t){ 1, 2, t0 + T_FIRST };
    r->tr[1] = (qs_sup_trrec_t){ 0, 2, t0 + T_FIRST + MS(2410) };
    const char *ids[3] = { "T1", "T2", "E-CEN" };
    r->n_as = 3;
    for (int i = 0; i < 3; i++) {
        memset(&r->as[i], 0, sizeof r->as[i]);
        snprintf(r->as[i].id, sizeof r->as[i].id, "%s", ids[i]);
        r->as[i].level = 2;
        r->as[i].state = i < n_safe ? QS_AS_SAFE : QS_AS_COMMANDED;
        r->as[i].t_safe_ns = i < n_safe ? t0 + S(60) : 0;
    }
}

static void drill_eval_fixtures(void)
{
    static qs_sup_rec_t b, r;
    const char assets[3][QS_SUP_NAME_MAX] = { "T1", "T2", "E-CEN" };
    qs_sup_killed_t k[2] = { { "fc", 0, 1, 1 }, { "T2", 2, 3, 1 } };
    char d[64];
    uint64_t base0 = W0 + S(1000), run0 = W0 + S(2000);
    mk_rec(&b, base0 - S(5), base0, 2, MS(2960), 3);
    /* pass */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2963), 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, k, 2, NULL, d, sizeof d) == QS_DRILL_PASS);
    printf("    pass:       \"%s\"\n", d);
    CHECK(!strcmp(d, "level 2=2, dt +3.0 ms, 3/3 safe, rst fc=1 T2=1"));
    CHECK(strlen(d) < sizeof ((qs_drill_status_t *)0)->detail);
    /* exactly 20 ms is still a pass; 20.001 is not */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960) + MS(20), 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_PASS);
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960) - MS(20) - 1000, 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL);
    /* level mismatch */
    mk_rec(&r, run0 - S(5), run0, 1, MS(2960), 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL);
    printf("    level:      \"%s\"\n", d);
    CHECK(!strcmp(d, "level 1=2, dt +0.0 ms, 3/3 safe; level 1 != baseline 2"));
    /* no decision at all */
    mk_rec(&r, run0 - S(5), run0, 0, 0, 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "no decision"));
    /* dt 25 ms */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2985), 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL);
    printf("    dt 25 ms:   \"%s\"\n", d);
    CHECK(!strcmp(d, "level 2=2, dt +25.0 ms, 3/3 safe; dt > 20 ms"));
    /* an asset not safe */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960), 2);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL);
    printf("    not safe:   \"%s\"\n", d);
    CHECK(!strcmp(d, "level 2=2, dt +0.0 ms, 2/3 safe; E-CEN not safe"));
    /* a safe state older than the run (reset refused: still holding from before) */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960), 3);
    r.as[1].t_safe_ns = run0 - S(30);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "; T2 not safe"));
    /* an asset never heard from */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960), 3);
    r.n_as = 2;
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "; E-CEN not safe"));
    /* a killed process that did not come back */
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960), 3);
    qs_sup_killed_t k2[1] = { { "T2", 2, 2, 0 } };
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, k2, 1, NULL, d, sizeof d) == QS_DRILL_FAIL);
    printf("    no restart: \"%s\"\n", d);
    CHECK(!strcmp(d, "level 2=2, dt +0.0 ms, 3/3 safe, rst T2=0; T2 not restarted"));
    k2[0].restarts_after = 3; k2[0].running = 0;
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, k2, 1, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "; T2 not restarted"));
    /* a note (fault not applied) */
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, "no forecaster", d, sizeof d) == QS_DRILL_FAIL);
    printf("    note:       \"%s\"\n", d);
    CHECK(!strcmp(d, "level 2=2, dt +0.0 ms, 3/3 safe; no forecaster"));
    /* the worst `all` case on the 5-asset line still fits the 63-char status field, numbers whole */
    {
        const char a5[5][QS_SUP_NAME_MAX] = { "T1", "T2", "E-CEN", "X-CEN", "D-CEN" };
        qs_sup_killed_t kk[2] = { { "fc", 0, 1, 1 }, { "T2", 2, 3, 1 } };
        char st64[64];
        qs_sup_drill_eval(&b, &r, a5, 5, kk, 2, "no forecaster", st64, sizeof st64);
        printf("    all worst:  \"%s\"\n", st64);
        CHECK(!strncmp(st64, "level 2=2, dt +0.0 ms, 3/5 safe, rst fc=1 T2=1; ", 48));
    }
    /* the run aborted */
    r.aborted = 1;
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "; replay aborted"));
    r.aborted = 0;
    /* a baseline that is not a stop cannot judge safe states */
    mk_rec(&b, base0 - S(5), base0, 1, MS(2960), 3);
    mk_rec(&r, run0 - S(5), run0, 1, MS(2960), 3);
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, NULL, 0, NULL, d, sizeof d) == QS_DRILL_FAIL && strstr(d, "baseline not a stop"));
    mk_rec(&b, base0 - S(5), base0, 2, MS(2960), 3);
    mk_rec(&r, run0 - S(5), run0, 2, MS(2960), 3);
    /* the detail never overflows the status field */
    char small[16];
    CHECK(qs_sup_drill_eval(&b, &r, assets, 3, k, 2, "no forecaster", small, sizeof small) == QS_DRILL_FAIL &&
          strlen(small) == sizeof small - 1);
}

static void record_and_offsets(void)
{
    static qs_sup_rec_t r;
    char st[3][QS_SUP_ST_MAX] = { "CI.LRL", "CI.SRT", "CI.WBM" };
    qs_sup_rec_init(&r, "hero-ridgecrest-38457511", (const char (*)[QS_SUP_ST_MAX])st, 3, W0);
    uint64_t f, dd;
    int second;
    CHECK(qs_sup_rec_offsets(&r, &f, &dd, &second) == -1);     /* nothing yet */
    qs_replay_status_t rs;
    memset(&rs, 0, sizeof rs);
    rs.type = QS_ST_REPLAY; rs.phase = QS_REPLAY_START; rs.t0_ns = W0 + S(1);
    snprintf(rs.corpus_id, sizeof rs.corpus_id, "other-event");
    CHECK(qs_sup_rec_status(&r, &rs, sizeof rs) == 0);         /* another event's replay is not ours */
    snprintf(rs.corpus_id, sizeof rs.corpus_id, "hero-ridgecrest-38457511");
    CHECK(qs_sup_rec_status(&r, &rs, sizeof rs) == 1 && r.started && r.t0_ns == W0 + S(1));
    CHECK(qs_sup_rec_status(&r, &rs, 10) == 0);                /* short */
    qs_trigger_status_t t;
    memset(&t, 0, sizeof t);
    t.type = QS_ST_TRIGGER;
    t.source = 0; t.event_seq = 1; t.t_ns = W0 + S(1) + MS(23700); qs_sup_rec_status(&r, &t, sizeof t);
    t.source = 1; t.event_seq = 2; t.t_ns = W0 + S(1) + T_FIRST; qs_sup_rec_status(&r, &t, sizeof t);
    t.source = 1; t.event_seq = 2; t.t_ns = W0 + S(1) + T_FIRST + MS(500); qs_sup_rec_status(&r, &t, sizeof t);   /* re-pick */
    t.source = 0; t.event_seq = 2; t.t_ns = W0 + S(1) + T_FIRST + MS(2410); qs_sup_rec_status(&r, &t, sizeof t);
    qs_decision_status_t dec;
    memset(&dec, 0, sizeof dec);
    dec.type = QS_ST_DECISION; dec.level = 1; dec.event_seq = 2; dec.t_ns = W0 + S(1) + T_DEC - MS(500); dec.event_ns = W0 + S(1) + T_FIRST;
    qs_sup_rec_status(&r, &dec, sizeof dec);
    dec.level = 2; dec.t_ns = W0 + S(1) + T_DEC;
    qs_sup_rec_status(&r, &dec, sizeof dec);
    dec.level = 2; dec.t_ns = W0 + S(1) + T_DEC + S(1);        /* same level again: the first one counts */
    qs_sup_rec_status(&r, &dec, sizeof dec);
    CHECK(r.max_level == 2 && r.dec_t_ns == W0 + S(1) + T_DEC && r.n_dec == 3);
    CHECK(qs_sup_rec_offsets(&r, &f, &dd, &second) == 0 && f == T_FIRST && dd == T_DEC && second == 0);
    CHECK(qs_sup_rec_latency(&r) == (int64_t)MS(2960));
    qs_status_t a;
    memset(&a, 0, sizeof a);
    a.type = QS_ST_ASSET;
    snprintf(a.u.asset.id, sizeof a.u.asset.id, "T1");
    a.u.asset.state = QS_AS_COMMANDED; qs_sup_rec_status(&r, &a, sizeof a);
    a.u.asset.state = QS_AS_SAFE; a.u.asset.t_safe_ns = 77; qs_sup_rec_status(&r, &a, sizeof a);
    CHECK(r.n_as == 1 && r.as[0].state == QS_AS_SAFE && r.as[0].t_safe_ns == 77);
    rs.phase = QS_REPLAY_ABORT; qs_sup_rec_status(&r, &rs, sizeof rs);
    CHECK(r.ended && r.aborted);
}

/* M4 + N3: an asset that sends no QS_PC_ALIVE for 1 s is "stalled" (process line, log), SIGKILLed 2 s
 * later and restarted like a crash; a pulse in between clears it. The verdict uses the direct pulses
 * only: statuses (relayed by statusd) do not count either way. With a level latched at its last pulse
 * a stalled asset is marked but never killed. */
static void stalled_asset(void)
{
    start_full(CONF_FULL);
    step(S(2));
    int pid = pid_of("asset-T2");
    F.mute_alive = 2;                                  /* T2's pulses stop; its statuses (via statusd) go on */
    step(QS_SUP_STALL_NS - MS(150));
    const qs_process_status_t *p = last_ps("asset-T2");
    CHECK(p && p->state == QS_PROC_RUNNING);           /* not yet: under 1 s without a pulse */
    step(MS(300));
    p = last_ps("asset-T2");
    CHECK(p && p->state == QS_PROC_STALLED && logged("stalled name=asset-T2"));   /* statuses do not save it */
    CHECK(!killed_with(pid, SIGKILL));
    F.mute_alive = 0;                                  /* it pulses again: cleared, nothing killed */
    step(MS(600));
    p = last_ps("asset-T2");
    CHECK(p && p->state == QS_PROC_RUNNING && logged("stall cleared name=asset-T2") && !killed_with(pid, SIGKILL));
    CHECK(pid_of("asset-T2") == pid && SUP.ps[idx_of("asset-T2")].restarts == 0);
    /* silent again, for good: stalled, then SIGKILL 2 s later, then a restart (a crash) */
    F.mute_alive = 2;
    for (int k = 0; k < 40 && last_ps("asset-T2")->state != QS_PROC_STALLED; k++) step(MS(50));
    CHECK(last_ps("asset-T2")->state == QS_PROC_STALLED);
    step(QS_SUP_STALL_KILL_NS - MS(100));
    CHECK(!killed_with(pid, SIGKILL));
    step(MS(200));
    CHECK(killed_with(pid, SIGKILL) && logged("SIGKILL, restart"));
    F.mute_alive = 0;
    step(MS(400));                                     /* death delivered, 0.1 s backoff, respawned */
    int pid2 = pid_of("asset-T2");
    CHECK(alive("asset-T2") && pid2 != pid && SUP.ps[idx_of("asset-T2")].restarts == 1);
    CHECK(last_ps("asset-T2")->state == QS_PROC_RUNNING);
    /* statusd withholding every status copy changes nothing: the pulses come straight from the assets */
    F.auto_status = 0;
    for (int k = 0; k < 120; k++) {                    /* 6 s: pulses only (step() sends none now) */
        NOW += QS_SUP_TICK_NS;
        deliver();
        if (k % 10 == 0)
            for (int i = 0; i < F.n_as; i++) {
                char nm[40];
                snprintf(nm, sizeof nm, "asset-%s", F.as[i].id);
                qs_sup_on_alive(&SUP, pid_of(nm), 0, NOW, W0 + NOW);
            }
        qs_sup_tick(&SUP, NOW, W0 + NOW);
    }
    for (int i = 0; i < SUP.cfg.n; i++) if (SUP.cfg.p[i].role == QS_ROLE_ASSET) CHECK(SUP.ps[i].state == QS_PROC_RUNNING);
    /* a pulse from a pid that is not one of our assets (another process with an asset uid) is ignored */
    F.auto_status = 1;
    F.mute_alive = 1;                                  /* T1 silent ... */
    for (int k = 0; k < 40; k++) { qs_sup_on_alive(&SUP, 99999, 0, NOW, W0 + NOW); step(MS(50)); }
    CHECK(last_ps("asset-T1")->state == QS_PROC_STALLED);   /* ... a stranger's pulses did not keep it alive */
    F.mute_alive = 0;
    step(MS(600));
    /* a level latched at its last pulse: marked stalled, never killed */
    F.as[2].level = 2;                                 /* E-CEN in a safe state, level 2 */
    step(MS(600));
    int pe = pid_of("asset-E-CEN");
    F.mute_alive = 3;
    step(QS_SUP_STALL_NS + QS_SUP_STALL_KILL_NS + S(3));
    CHECK(last_ps("asset-E-CEN")->state == QS_PROC_STALLED && !killed_with(pe, SIGKILL) && pid_of("asset-E-CEN") == pe);
    CHECK(logged("marked, not killed"));
    F.mute_alive = 0;
    step(MS(600));
    CHECK(last_ps("asset-E-CEN")->state == QS_PROC_RUNNING);
    /* other roles are never judged by the asset pulses */
    CHECK(SUP.ps[idx_of("detector")].state == QS_PROC_RUNNING && SUP.ps[idx_of("statusd")].state == QS_PROC_RUNNING);
}

/* run 4: -U / -d attached or repeated are refused by the parser (so the supervisor, statusd, deploy and
 * the programs' own option parsing cannot disagree); the trusted-file reader shared with statusd. */
static void args_uid_forms_and_trusted_read(void)
{
    static qs_sup_conf_t c;
    char err[160];
    const char *bad[] = {
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -U1011\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -U 1010 -U 1011\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -d1003 -U 1010\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=-d 1003 -U 1010 -d 1003\n",
        "proc name=d role=detector path=/q/d prio=70 args=-U1003 {stations}\n",
        /* S2 L4: grouped short options and a -U/-d value that is another option */
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -vd 4242 -U 1010\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -vU1004\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -d -U 1010\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -U -1\n",
        "proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -dU 1010\n",
    };
    for (size_t k = 0; k < sizeof bad / sizeof bad[0]; k++) {
        int rc = qs_sup_conf_parse(bad[k], &c, err, sizeof err);
        if (rc == 0) printf("    accepted: %s", bad[k]);
        CHECK(rc != 0 && (strstr(err, "-U") || strstr(err, "-d")));
    }
    CHECK(qs_sup_conf_parse("proc name=a role=asset asset=A path=/q/a prio=65 args=--id {asset} -u 1002 -d 1003 -U 1010\n",
                            &c, err, sizeof err) == 0);
    /* qs_trusted_read: root-owned regular file, not g/o-writable, no symlink, <= QS_CONF_FILE_MAX */
    char dir[] = "/tmp/qs_trust_XXXXXX";
    if (!mkdtemp(dir)) { CHECK(0); return; }
    char f[96], l[96], big[96];
    snprintf(f, sizeof f, "%s/procs.conf", dir);
    snprintf(l, sizeof l, "%s/link.conf", dir);
    snprintf(big, sizeof big, "%s/big.conf", dir);
    FILE *o = fopen(f, "w"); fputs("corpus=/x\n", o); fclose(o);
    chmod(f, 0644);
    static char buf[QS_CONF_FILE_MAX + 1];
    const char *why = NULL;
    long n = qs_trusted_read(f, buf, sizeof buf, &why);
    if (geteuid() == 0) {
        CHECK(n == 10 && !strcmp(buf, "corpus=/x\n"));
        chmod(f, 0664);
        CHECK(qs_trusted_read(f, buf, sizeof buf, &why) == -EACCES && strstr(why, "writable"));
        chmod(f, 0644);
        CHECK(symlink(f, l) == 0 && qs_trusted_read(l, buf, sizeof buf, &why) == -EACCES && strstr(why, "regular"));
        o = fopen(big, "w");
        for (int k = 0; k <= QS_CONF_FILE_MAX; k++) fputc('#', o);
        fclose(o);
        chmod(big, 0644);
        CHECK(qs_trusted_read(big, buf, sizeof buf, &why) == -EFBIG);
        CHECK(chown(f, 1002, 0) == 0 && qs_trusted_read(f, buf, sizeof buf, &why) == -EACCES && strstr(why, "root"));
    } else {
        CHECK(n == -EACCES && strstr(why, "root"));         /* not root: a file we made is not root-owned */
    }
    CHECK(qs_trusted_read("/nonexistent/qs.conf", buf, sizeof buf, &why) == -ENOENT);
    unlink(l); unlink(big); unlink(f); rmdir(dir);
}

/* Every thread of a stop-path process runs above the non-root ceiling (docs/priorities.md): its control
 * threads at the QS_PRIO_* above, and its log, qs_link and helper threads (the asset's qs/supervisor-open
 * helper, station_rm's statusd link) at QS_PRIO_STOP_AUX. QNX reaps a SIGKILLed process only once each of
 * its threads has run: one thread at or below a non-root load (a FIFO 63 spinner, the drill's FIFO 15
 * hog) holds the killed process, and its restart, until that load ends (the all drill's T2, 2026-12-12:
 * restarted 12.2 s late behind its FIFO 10 log thread). */
static void stop_path_thread_priorities(void)
{
    CHECK(QS_PRIO_STOP_AUX == QS_PRIO_UNPRIV_MAX + 1);        /* 64: just above anything non-root may use */
    CHECK(QS_PRIO_STOP_AUX == 64);
    /* never above a control thread of the stop path: a log flush or a status line never preempts a
     * decision, an asset command or the supervisor's loop (equal to the supervisor's 64, FIFO: no preemption) */
    CHECK(QS_PRIO_STOP_AUX <= QS_PRIO_SUPERVISOR && QS_PRIO_STOP_AUX < QS_PRIO_ASSET && QS_PRIO_STOP_AUX < QS_PRIO_REPLAYER &&
          QS_PRIO_STOP_AUX < QS_PRIO_STATION_RM && QS_PRIO_STOP_AUX < QS_PRIO_DETECTOR);
    const int stop[] = { QS_PRIO_DETECTOR, QS_PRIO_STATION_RM, QS_PRIO_REPLAYER, QS_PRIO_ASSET, QS_PRIO_SUPERVISOR };
    for (unsigned i = 0; i < sizeof stop / sizeof stop[0]; i++) {
        CHECK(stop[i] > QS_PRIO_UNPRIV_MAX && stop[i] >= QS_PRIO_STOP_AUX);
        CHECK(QS_PRIO_AUX_FOR(stop[i]) == QS_PRIO_STOP_AUX);   /* the log / link / helper priority the code uses */
    }
    /* a hand-started test run below the band: its helpers never run above its own -p */
    CHECK(QS_PRIO_AUX_FOR(50) == 50 && QS_PRIO_AUX_FOR(QS_PRIO_UNPRIV_MAX) == QS_PRIO_UNPRIV_MAX);
    /* off the stop path, everything stays unprivileged: statusd, its qs/supervisor link (QS_TELEMETRY_PRIO),
     * the forecaster */
    CHECK(QS_PRIO_STATUSD <= QS_PRIO_UNPRIV_MAX && QS_TELEMETRY_PRIO <= QS_PRIO_UNPRIV_MAX && QS_PRIO_FORECASTER <= QS_PRIO_UNPRIV_MAX);
    CHECK(QS_TELEMETRY_PRIO < QS_PRIO_STATUSD);
}

int main(int argc, char **argv)
{
    const char *conf = argc > 1 ? argv[1] : NULL;
    TH_RUN(conf_parse_and_errors);
    shipped_procs_conf(conf); printf("%s shipped_procs_conf\n", th_fail_ ? "FAIL" : "ok  ");
    TH_RUN(stop_path_thread_priorities);
    TH_RUN(argv_expansion);
    TH_RUN(helpers);
    TH_RUN(crash_loop_backoff_and_storm);
    TH_RUN(optional_missing_and_spawn_failure);
    TH_RUN(boot_order_and_priorities);
    TH_RUN(shutdown_reverse_order_no_restart);
    TH_RUN(replay_orchestration);
    TH_RUN(record_and_offsets);
    TH_RUN(drill_eval_fixtures);
    TH_RUN(drill_all_end_to_end);
    TH_RUN(drill_all_end_to_end_fc_follows);
    TH_RUN(forecaster_follows_stations);
    TH_RUN(drill_kill_forecaster_without_forecaster);
    TH_RUN(drill_stop_and_settings_invalidate);
    TH_RUN(replay_waits_for_assets);
    TH_RUN(stop_old_timeout_fails);
    TH_RUN(stop_old_timeout_station_rm_back);
    TH_RUN(assets_fed_names_the_asset);
    TH_RUN(estimated_t0_not_baseline);
    TH_RUN(replayer_dies_before_start);
    TH_RUN(drill_fault_not_in_effect);
    TH_RUN(drill_duration_checked);
    TH_RUN(stalled_asset);
    TH_RUN(args_uid_forms_and_trusted_read);
    TH_DONE();
}
