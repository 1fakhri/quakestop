/* qs_trust: read a configuration file a root process may trust (POSIX, host-tested in
 * supervisor/tests/test_sup.c). Used by the supervisor for procs.conf and the binaries it spawns, and by
 * statusd for procs.conf (security gate 1 run 4): the same checks and the same size limit in both.
 *   - lstat: a regular file (not a symlink), owned by root, not writable by group or others;
 *   - open(O_RDONLY | O_NOFOLLOW), fstat again: the same file (device and inode), still regular,
 *     root-owned and not group/world writable (no swap between the check and the open);
 *   - at most QS_CONF_FILE_MAX bytes. */
#ifndef QS_TRUST_H
#define QS_TRUST_H
#include <stddef.h>

#define QS_CONF_FILE_MAX 16384

/* 0, or a negative errno with *why (a static string): -ENOENT missing, -EACCES not trusted. */
int qs_trusted_file(const char *path, const char **why);
/* The whole file into buf (cap >= QS_CONF_FILE_MAX + 1, NUL-terminated). Its length, or a negative
 * errno with *why: -ENOENT, -EACCES, -EFBIG (over QS_CONF_FILE_MAX), or the open/read errno. */
long qs_trusted_read(const char *path, char *buf, size_t cap, const char **why);
#endif
