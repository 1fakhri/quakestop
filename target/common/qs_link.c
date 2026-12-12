/* qs_link: background-thread owned named connection; see qs_link.h. */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

#include "qs_link.h"
#include "qs_msgq.h"
#include "qs_time.h"

struct qs_link {
    char name[64];
    uint64_t timeout_ns;
    pthread_mutex_t mu;
    pthread_cond_t cv;          /* work available / reopen requested / drained */
    qs_msgq_t q;
    int busy;                   /* a message is being sent */
    int reopen;                 /* caller reported a broken pulse connection */
    _Atomic int coid;
    uint32_t send_failures;
    int eperm_logged;
};

static void log_err(qs_link_t *l, const char *what, int err)
{
    if (err == EPERM) {
        if (l->eperm_logged) return;
        l->eperm_logged = 1;
        fprintf(stderr, "qs_link %s: %s: EPERM (missing PROCMGR_AID_CONNECTION?); logged once\n", l->name, what);
    }
}

static void drop_coid(qs_link_t *l)
{
    int c = atomic_exchange(&l->coid, -1);
    if (c >= 0) name_close(c);
}

static void *link_thread(void *arg)
{
    qs_link_t *l = arg;
    unsigned char msg[QS_MSGQ_MAX];
    uint64_t retry_ns = 0;
    for (;;) {
        pthread_mutex_lock(&l->mu);
        if (l->reopen) { l->reopen = 0; pthread_mutex_unlock(&l->mu); drop_coid(l); pthread_mutex_lock(&l->mu); }
        size_t n = qs_msgq_pop(&l->q, msg, sizeof msg);
        l->busy = n > 0;
        int need_conn = atomic_load(&l->coid) < 0;
        if (n == 0 && !need_conn) {
            pthread_cond_broadcast(&l->cv);          /* drained */
            pthread_cond_wait(&l->cv, &l->mu);
            pthread_mutex_unlock(&l->mu);
            continue;
        }
        pthread_mutex_unlock(&l->mu);

        if (atomic_load(&l->coid) < 0) {
            uint64_t now = qs_now_ns();
            if (now >= retry_ns) {
                int c = name_open(l->name, 0);
                /* close-on-exec: a process this one spawns (the supervisor's children) must never
                 * inherit a connection opened as root */
                if (c >= 0 && fcntl(c, F_SETFD, FD_CLOEXEC) == -1) log_err(l, "fcntl(FD_CLOEXEC)", errno);
                if (c >= 0) atomic_store(&l->coid, c);
                else { log_err(l, "name_open", errno); retry_ns = now + QS_NS_PER_S; }
            }
        }
        if (n > 0) {
            int c = atomic_load(&l->coid);
            if (c >= 0) {
                uint64_t to = l->timeout_ns;
                TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &to, NULL);
                if (MsgSend(c, msg, n, NULL, 0) == -1) {
                    log_err(l, "MsgSend", errno);
                    drop_coid(l);
                    retry_ns = qs_now_ns() + QS_NS_PER_S;
                    l->send_failures++;
                }
            } else {
                l->send_failures++;                 /* not connected: message dropped */
            }
            pthread_mutex_lock(&l->mu);
            l->busy = 0;
            pthread_cond_broadcast(&l->cv);         /* qs_link_flush may be waiting */
            pthread_mutex_unlock(&l->mu);
        } else if (atomic_load(&l->coid) < 0) {
            /* nothing to send, still not connected: wait for work or the next retry */
            struct timespec ts;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            ts.tv_sec += 1;
            pthread_mutex_lock(&l->mu);
            if (l->q.count == 0 && !l->reopen) pthread_cond_timedwait(&l->cv, &l->mu, &ts);
            pthread_mutex_unlock(&l->mu);
        }
    }
    return NULL;
}

qs_link_t *qs_link_start(const char *name, int prio, unsigned send_timeout_ms)
{
    qs_link_t *l = calloc(1, sizeof *l);
    if (!l) return NULL;
    snprintf(l->name, sizeof l->name, "%s", name);
    l->timeout_ns = (uint64_t)send_timeout_ms * 1000000ull;
    atomic_init(&l->coid, -1);
    qs_msgq_init(&l->q);
    /* Posters run at FIFO 64-70 (resmgr pool, replay loop, detector) and the link thread at 64 (25 or 20 off
     * the stop path): priority inheritance keeps a poster from waiting behind a preempted lower holder. */
    pthread_mutexattr_t ma;
    int rc = pthread_mutexattr_init(&ma);
    if (rc != EOK) { free(l); errno = rc; return NULL; }
    rc = pthread_mutexattr_setprotocol(&ma, PTHREAD_PRIO_INHERIT);
    if (rc == EOK) rc = pthread_mutex_init(&l->mu, &ma);
    pthread_mutexattr_destroy(&ma);
    if (rc != EOK) { free(l); errno = rc; return NULL; }
    pthread_condattr_t ca;
    rc = pthread_condattr_init(&ca);
    if (rc == EOK) {
        rc = pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
        if (rc == EOK) rc = pthread_cond_init(&l->cv, &ca);
        pthread_condattr_destroy(&ca);
    }
    if (rc != EOK) { pthread_mutex_destroy(&l->mu); free(l); errno = rc; return NULL; }

    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_attr_setinheritsched(&a, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&a, SCHED_FIFO);
    struct sched_param sp = { .sched_priority = prio };
    pthread_attr_setschedparam(&a, &sp);
    pthread_t t;
    /* the link thread never takes a signal (SIGINT/SIGTERM belong to the caller's main loop), wherever
     * in start-up it is created: block everything for the create, then restore the caller's mask */
    sigset_t all, old;
    sigfillset(&all);
    pthread_sigmask(SIG_BLOCK, &all, &old);
    rc = pthread_create(&t, &a, link_thread, l);
    pthread_sigmask(SIG_SETMASK, &old, NULL);
    pthread_attr_destroy(&a);
    if (rc != EOK) { pthread_cond_destroy(&l->cv); pthread_mutex_destroy(&l->mu); free(l); errno = rc; return NULL; }
    return l;
}

void qs_link_post(qs_link_t *l, const void *msg, size_t len)
{
    if (!l) return;
    pthread_mutex_lock(&l->mu);
    qs_msgq_push(&l->q, msg, len);
    pthread_cond_broadcast(&l->cv);
    pthread_mutex_unlock(&l->mu);
}

int qs_link_coid(qs_link_t *l)
{
    return l ? atomic_load(&l->coid) : -1;
}

void qs_link_broken(qs_link_t *l, int err)
{
    if (!l) return;
    log_err(l, "MsgSendPulse", err);
    pthread_mutex_lock(&l->mu);
    l->reopen = 1;
    pthread_cond_broadcast(&l->cv);
    pthread_mutex_unlock(&l->mu);
}

int qs_link_flush(qs_link_t *l, unsigned timeout_ms)
{
    if (!l) return 0;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    uint64_t end = (uint64_t)ts.tv_sec * QS_NS_PER_S + (uint64_t)ts.tv_nsec + (uint64_t)timeout_ms * 1000000ull;
    ts.tv_sec = (time_t)(end / QS_NS_PER_S);
    ts.tv_nsec = (long)(end % QS_NS_PER_S);
    int rc = 0;
    pthread_mutex_lock(&l->mu);
    while ((l->q.count > 0 || l->busy) && rc == 0)
        rc = pthread_cond_timedwait(&l->cv, &l->mu, &ts);
    int drained = l->q.count == 0 && !l->busy;
    pthread_mutex_unlock(&l->mu);
    return drained ? 0 : -1;
}

uint32_t qs_link_dropped(qs_link_t *l)
{
    if (!l) return 0;
    pthread_mutex_lock(&l->mu);
    uint32_t d = l->q.dropped + l->send_failures;
    pthread_mutex_unlock(&l->mu);
    return d;
}
