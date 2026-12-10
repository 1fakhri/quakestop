/* qs_trust: see qs_trust.h. */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "qs_trust.h"

static int check(const struct stat *st, const char **why)
{
    if (!S_ISREG(st->st_mode)) { *why = "not a regular file"; return -EACCES; }
    if (st->st_uid != 0) { *why = "not owned by root"; return -EACCES; }
    if (st->st_mode & (S_IWGRP | S_IWOTH)) { *why = "group/world writable"; return -EACCES; }
    return 0;
}

int qs_trusted_file(const char *path, const char **why)
{
    struct stat st;
    if (lstat(path, &st) == -1) {
        int e = errno;
        *why = e == ENOENT ? "missing" : strerror(e);
        return e == ENOENT ? -ENOENT : -EACCES;
    }
    return check(&st, why);
}

long qs_trusted_read(const char *path, char *buf, size_t cap, const char **why)
{
    struct stat a, b;
    int rc = qs_trusted_file(path, why);
    if (rc != 0) return rc;
    if (cap < QS_CONF_FILE_MAX + 1) { *why = "buffer too small"; return -EINVAL; }
    if (lstat(path, &a) == -1) { *why = strerror(errno); return -errno; }
    int fd = open(path, O_RDONLY | O_NOFOLLOW);
    if (fd < 0) { int e = errno; *why = strerror(e); return -e; }
    if (fstat(fd, &b) == -1) { int e = errno; close(fd); *why = strerror(e); return -e; }
    if (a.st_dev != b.st_dev || a.st_ino != b.st_ino) { close(fd); *why = "replaced while being opened"; return -EACCES; }
    if ((rc = check(&b, why)) != 0) { close(fd); return rc; }
    size_t n = 0;
    for (;;) {
        ssize_t r = read(fd, buf + n, QS_CONF_FILE_MAX + 1 - n);
        if (r < 0) { if (errno == EINTR) continue; int e = errno; close(fd); *why = strerror(e); return -e; }
        if (r == 0) break;
        n += (size_t)r;
        if (n > QS_CONF_FILE_MAX) { close(fd); *why = "too large"; return -EFBIG; }
    }
    close(fd);
    buf[n] = 0;
    *why = NULL;
    return (long)n;
}
