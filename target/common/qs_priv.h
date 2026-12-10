/* qs_priv: drop root for good after setup (QNX only). One block for every QuakeStop process that
 * starts as root (all but the supervisor):
 *   1. non-root domain: PROCMGR_AID_CONNECTION allowed and locked (QNX 8 grants it to root only; it is
 *      needed to name_open / pulse a channel owned by another uid), every other non-root ability
 *      denied and locked;
 *   2. setgroups(0) (no supplementary groups), setgid(gid), setuid(uid);
 *   3. root domain: every ability denied and locked, after setuid (a later setuid(0) fails, and the
 *      root abilities could not be used again even if it did not);
 *   4. checks: real and effective uid/gid are the new ones and setuid(0) fails.
 * Any failure is fatal: a message on stderr naming `who`, return -1, and the caller exits. A process
 * never runs half-dropped. uid and gid must be non-zero.
 * Priorities: threads keep the SCHED_FIFO priority they were created with. procnto's default -P 64
 * (the QSTI's ifs.build passes no -P) leaves 1..63 to non-root threads, so pool threads created
 * after the drop (station_rm, up to 60 in QuakeStop) need no PROCMGR_AID_PRIORITY. */
#ifndef QS_PRIV_H
#define QS_PRIV_H
#include <sys/types.h>

int qs_drop_root(const char *who, uid_t uid, gid_t gid);

#endif
