/* qs_priv: drop root for good after setup (QNX only). One block for every QuakeStop process that
 * starts as root (all but the supervisor):
 *   1. non-root domain: PROCMGR_AID_CONNECTION allowed and locked (QNX 8 grants it to root only; it is
 *      needed to name_open / pulse a channel owned by another uid), every other non-root ability
 *      denied and locked;
 *   2. setgroups(0) (no supplementary groups), setgid(gid), setuid(uid);
 *   3. root domain: every ability denied and locked, after setuid (a later setuid(0) fails, and the
 *      root abilities could not be used again even if it did not);
 *   4. checks: real and effective uid/gid are the new ones and setuid(0) fails.
 * (1b. PROCMGR_AID_PRIORITY for a subrange above 63, see below.)
 * Any failure is fatal: a message on stderr naming `who`, return -1, and the caller exits. A process
 * never runs half-dropped. uid and gid must be non-zero.
 * Priorities: procnto's default -P 64 (the QSTI's ifs.build passes no -P) leaves 1..63 to non-root
 * threads. The stop path runs above it (qs_proto.h QS_PRIO_*, security gate 1 H1): with prio_hi > 63
 * the non-root domain also keeps PROCMGR_AID_PRIORITY, allowed only for the subrange
 * [max(prio_lo, 64), prio_hi] and locked, so the process can create its threads, timers and pulses at
 * its own priority after the drop and never above it. prio_hi <= 63 (statusd, the forecaster): no
 * PRIORITY at all. Stop-path callers pass QS_PRIO_STOP_AUX (64: their log, qs_link and helper threads,
 * started after the drop) as prio_lo and their own -p as prio_hi; station_rm passes 64..70 (the range of
 * its former inheriting channel; it now uses 64 and 68 only, docs/priorities.md). */
#ifndef QS_PRIV_H
#define QS_PRIV_H
#include <sys/types.h>

int qs_drop_root(const char *who, uid_t uid, gid_t gid, int prio_lo, int prio_hi);

#endif
