/* qs_hog: CPU load for the cpu_hog drill (QNX; builds on any POSIX system with SCHED_FIFO).
 *
 * Usage: qs_hog -t <threads> -p <prio> -s <seconds> [-U uid]
 *   -t 1..64      spinning threads (SCHED_FIFO, explicit scheduling, never yield)
 *   -p 1..63      their priority: capped at the top of the unprivileged range, so the stop path in
 *                 the privileged band (detector 70, station_rm 68, replayer 67, assets 65) and the
 *                 supervisor (64) always preempt it; statusd (30) does too at the drill's 15.
 *                 target_smoke.sh section 2 case H runs it at 63 as a non-root uid: the worst a
 *                 local unprivileged process can do (security gate 1, H1).
 *   -U uid        started as root: setgroups(0), setgid(uid), setuid(uid) first, so the spinners
 *                 run as that non-root uid (no abilities kept)
 *   -s 1..300     how long; each thread checks the deadline itself (a sleeping main thread at the
 *                 same priority could not run to stop them). SIGTERM/SIGINT end it early.
 * Prints one start line and one end line (with the spin iterations per thread) to stdout.
 * Exit 0 after a full or interrupted run, 1 on a bad argument, 2 if no thread could start. */
#include <errno.h>
#include <grp.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define MAX_THREADS 64
#define MAX_PRIO    63          /* QS_PRIO_UNPRIV_MAX: what any non-root process may use */
#define MAX_SECONDS 300

static atomic_int g_stop;
static uint64_t g_deadline;
static uint64_t g_iter[MAX_THREADS];

static void on_signal(int sig) { (void)sig; atomic_store(&g_stop, 1); }

static uint64_t mono_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static void usage(void)
{
    fprintf(stderr, "usage: qs_hog -t <threads 1..%d> -p <prio 1..%d> -s <seconds 1..%d>\n", MAX_THREADS, MAX_PRIO, MAX_SECONDS);
    exit(1);
}

static long num(const char *s, long lo, long hi)
{
    char *end;
    errno = 0;
    long v = strtol(s, &end, 10);
    if (errno || !*s || *end || v < lo || v > hi) usage();
    return v;
}

static void *spin(void *arg)
{
    uint64_t *it = arg, n = 0;
    while (!atomic_load_explicit(&g_stop, memory_order_relaxed)) {
        for (volatile int k = 0; k < 20000; k++) { }
        n++;
        if ((n & 15) == 0 && mono_ns() >= g_deadline) break;
    }
    *it = n;
    return NULL;
}

int main(int argc, char **argv)
{
    long threads = -1, prio = -1, secs = -1, uid = -1;
    int opt;
    while ((opt = getopt(argc, argv, "t:p:s:U:")) != -1) {
        switch (opt) {
        case 'U': uid = num(optarg, 1, 65535); break;
        case 't': threads = num(optarg, 1, MAX_THREADS); break;
        case 'p': prio = num(optarg, 1, MAX_PRIO); break;
        case 's': secs = num(optarg, 1, MAX_SECONDS); break;
        default: usage();
        }
    }
    if (optind != argc || threads < 0 || prio < 0 || secs < 0) usage();
    if (uid > 0) {
        if (setgroups(0, NULL) == -1 || setgid((gid_t)uid) == -1 || setuid((uid_t)uid) == -1) {
            perror("qs_hog: drop to -U uid");
            return 1;
        }
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    /* main runs above the spinners so it can print and join once they stop */
    struct sched_param sp = { .sched_priority = (int)(prio < MAX_PRIO ? prio + 1 : MAX_PRIO) };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != 0) perror("qs_hog: main SCHED_FIFO (continuing)");

    printf("qs_hog: start threads=%ld prio=%ld sched=FIFO seconds=%ld pid=%d uid=%d\n", threads, prio, secs, (int)getpid(),
           (int)getuid());
    fflush(stdout);
    uint64_t t0 = mono_ns();
    g_deadline = t0 + (uint64_t)secs * 1000000000ull;

    pthread_t th[MAX_THREADS];
    int started = 0;
    for (long i = 0; i < threads; i++) {
        pthread_attr_t a;
        pthread_attr_init(&a);
        pthread_attr_setinheritsched(&a, PTHREAD_EXPLICIT_SCHED);
        pthread_attr_setschedpolicy(&a, SCHED_FIFO);
        struct sched_param tp = { .sched_priority = (int)prio };
        pthread_attr_setschedparam(&a, &tp);
        int rc = pthread_create(&th[started], &a, spin, &g_iter[started]);
        pthread_attr_destroy(&a);
        if (rc != 0) { fprintf(stderr, "qs_hog: thread %ld: %s\n", i, strerror(rc)); continue; }
        started++;
    }
    if (started == 0) { printf("qs_hog: end started=0 (no thread could start)\n"); return 2; }
    for (int i = 0; i < started; i++) pthread_join(th[i], NULL);
    uint64_t total = 0;
    for (int i = 0; i < started; i++) total += g_iter[i];
    printf("qs_hog: end threads=%d elapsed_ms=%llu iterations=%llu%s\n", started,
           (unsigned long long)((mono_ns() - t0) / 1000000ull), (unsigned long long)total,
           atomic_load(&g_stop) ? " (stopped by signal)" : "");
    return 0;
}
