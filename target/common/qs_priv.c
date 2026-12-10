/* qs_priv: see qs_priv.h. */
#include <errno.h>
#include <stdint.h>
#include <grp.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/procmgr.h>
#include "qs_priv.h"
#include "qs_proto.h"

int qs_drop_root(const char *who, uid_t uid, gid_t gid, int prio_lo, int prio_hi)
{
    if (uid == 0 || gid == 0) { fprintf(stderr, "%s: refusing to drop to uid %d gid %d (must be non-zero)\n", who, (int)uid, (int)gid); return -1; }
    if (geteuid() != 0) { fprintf(stderr, "%s: not started as root (euid %d): cannot drop to uid %d\n", who, (int)geteuid(), (int)uid); return -1; }
    int e;
    if (prio_hi > QS_PRIO_UNPRIV_MAX) {
        /* the privileged band: PROCMGR_AID_PRIORITY allowed for [lo, hi] only (above 63), locked */
        uint64_t lo = (uint64_t)(prio_lo > QS_PRIO_UNPRIV_MAX ? prio_lo : QS_PRIO_UNPRIV_MAX + 1), hi = (uint64_t)prio_hi;
        e = procmgr_ability(0, PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AOP_LOCK | PROCMGR_AID_CONNECTION,
                            PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
                            PROCMGR_ADN_NONROOT | PROCMGR_AOP_SUBRANGE | PROCMGR_AOP_LOCK | PROCMGR_AID_PRIORITY, lo, hi,
                            PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY | PROCMGR_AOP_LOCK | PROCMGR_AID_EOL);
        if (e != EOK) {
            fprintf(stderr, "%s: procmgr_ability(non-root: CONNECTION, PRIORITY %d..%d only): %s\n", who, (int)lo, (int)hi,
                    strerror(e));
            return -1;
        }
    } else {
        e = procmgr_ability(0, PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AOP_LOCK | PROCMGR_AID_CONNECTION,
                            PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY | PROCMGR_AOP_LOCK | PROCMGR_AID_EOL);
        if (e != EOK) { fprintf(stderr, "%s: procmgr_ability(non-root: CONNECTION only): %s\n", who, strerror(e)); return -1; }
    }
    if (setgroups(0, NULL) == -1) { fprintf(stderr, "%s: setgroups: %s\n", who, strerror(errno)); return -1; }
    if (setgid(gid) == -1) { fprintf(stderr, "%s: setgid(%d): %s\n", who, (int)gid, strerror(errno)); return -1; }
    if (setuid(uid) == -1) { fprintf(stderr, "%s: setuid(%d): %s\n", who, (int)uid, strerror(errno)); return -1; }
    e = procmgr_ability(0, PROCMGR_ADN_ROOT | PROCMGR_AOP_DENY | PROCMGR_AOP_LOCK | PROCMGR_AID_EOL);
    if (e != EOK) { fprintf(stderr, "%s: procmgr_ability(root: deny all): %s\n", who, strerror(e)); return -1; }
    if (getuid() != uid || geteuid() != uid || getgid() != gid || getegid() != gid) {
        fprintf(stderr, "%s: after the drop uid %d/%d gid %d/%d, want %d/%d\n", who, (int)getuid(), (int)geteuid(),
                (int)getgid(), (int)getegid(), (int)uid, (int)gid);
        return -1;
    }
    if (setuid(0) == 0) { fprintf(stderr, "%s: setuid(0) succeeded after the drop\n", who); return -1; }
    return 0;
}
