/* qsctl: local command line for statusd (QNX 8.0), no network and no token.
 *
 *   qsctl replay <event_id> | drill <name> | settings '<json object>' | reset [force] | stop
 *
 * `reset force` does not go through statusd (security gate 1, H2a): qsctl, running as root, sends
 * QS_PC_RESET 1 itself to every qs/asset/<id> of /data/quakestop/line.conf. The assets take a forced
 * reset from root only, and apply it only where the detector is lost (watchdog tripped); elsewhere
 * it is refused like a normal reset (their log says reset_refused ... force=1).
 *
 * Builds the same {"cmd":...,"args":[...]} line the bridge sends, checks it with the same cmd.c
 * allow-list (so a bad command fails here with the same E_* code), and sends it to qs/statusd as a
 * QS_ST_CMD message. statusd authenticates the sender with ConnectClientInfo: root only (run it as
 * root on the target). Prints "ok" (plus detail) or "<E_CODE> <detail>".
 * Exit: 0 ok, 1 refused by statusd, 2 usage / invalid locally, 3 statusd not reachable. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "json.h"
#include "cmd.h"
#include "asset_core.h"

#define LINE_CONF "/data/quakestop/line.conf"

/* QS_PC_RESET 1 straight to every asset of line.conf, as root (H2a). Exit status like a command. */
static int force_reset(void)
{
    static char text[16384];
    FILE *f = fopen(LINE_CONF, "r");
    if (!f) { printf("E_ARG cannot read %s (%s)\n", LINE_CONF, strerror(errno)); return 2; }
    size_t n = fread(text, 1, sizeof text - 1, f);
    fclose(f);
    text[n] = 0;
    static qs_line_t line;
    char err[128];
    if (qs_line_parse(text, &line, err, sizeof err) != 0) { printf("E_ARG %s: %s\n", LINE_CONF, err); return 2; }
    int sent = 0;
    for (int i = 0; i < line.n_as; i++) {
        char name[64];
        snprintf(name, sizeof name, "%s%s", QS_CH_ASSET_PREFIX, line.as[i].id);
        int coid = name_open(name, 0);
        if (coid == -1) { printf("  %s: not reachable (%s)\n", line.as[i].id, strerror(errno)); continue; }
        /* at the asset's own priority: a pulse above 63 must be inside the receiver's range */
        if (MsgSendPulse(coid, QS_PRIO_ASSET, QS_PC_RESET, 1) == 0) sent++;
        else printf("  %s: %s\n", line.as[i].id, strerror(errno));
        name_close(coid);
    }
    if (sent == 0 && line.n_as > 0) { printf("E_BUSY no asset reachable\n"); return 1; }
    printf("ok forced reset sent to %d of %d assets (applied only where the detector is lost; see their logs)\n",
           sent, line.n_as);
    return 0;
}

#define QSCTL_TIMEOUT_NS (3ull * QS_NS_PER_S)   /* settings waits for an fsync; replay for the supervisor */

static void usage(void)
{
    fprintf(stderr, "usage: qsctl replay <event_id> | drill <name> | settings '<json>' | reset [force] | stop\n");
    exit(2);
}

int main(int argc, char **argv)
{
    if (argc < 2) usage();
    static char line[QS_CMD_TEXT_MAX + 64];
    qs_jw_t w;
    qs_jw_init(&w, line, sizeof line);
    qs_jw_obj(&w);
    qs_jw_key(&w, "cmd");
    qs_jw_str(&w, argv[1]);
    qs_jw_key(&w, "args");
    qs_jw_arr(&w);
    for (int i = 2; i < argc; i++) {
        if (!strcmp(argv[1], "settings")) qs_jw_raw(&w, argv[i], strlen(argv[i]));   /* a JSON object */
        else qs_jw_str(&w, argv[i]);
    }
    qs_jw_arr_end(&w);
    qs_jw_obj_end(&w);
    int n = qs_jw_finish(&w, 0);
    if (n < 0 || (size_t)n >= QS_CMD_TEXT_MAX) { printf("E_SIZE command longer than %d bytes\n", QS_CMD_TEXT_MAX - 1); return 2; }

    qs_cmd_t cmd;
    int e = qs_cmd_parse(line, (size_t)n, &cmd);
    if (e != QS_E_OK) { printf("%s (checked locally)\n", qs_err_name(e)); return 2; }
    if (cmd.op == QS_SC_RESET && cmd.force) return force_reset();

    int coid = name_open(QS_CH_STATUSD, 0);
    if (coid == -1) { printf("statusd not running (%s: %s)\n", QS_CH_STATUSD, strerror(errno)); return 3; }
    static qs_st_cmd_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_CMD;
    m.len = (uint32_t)n;
    m.t_ns = qs_wall_ns();
    memcpy(m.text, line, (size_t)n);
    qs_st_cmd_reply_t r;
    memset(&r, 0, sizeof r);
    uint64_t to = QSCTL_TIMEOUT_NS;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &to, NULL);
    long got = MsgSend(coid, &m, offsetof(qs_st_cmd_t, text) + (size_t)n + 1, &r, sizeof r);
    int err = errno;
    name_close(coid);
    if (got == -1) { printf("statusd did not answer (%s)\n", err == ETIMEDOUT ? "timeout" : strerror(err)); return 3; }
    r.error[sizeof r.error - 1] = 0;
    r.detail[sizeof r.detail - 1] = 0;
    if (r.ok) { printf("ok%s%s\n", r.detail[0] ? " " : "", r.detail); return 0; }
    printf("%s%s%s\n", r.error[0] ? r.error : "E_CMD", r.detail[0] ? " " : "", r.detail);
    return 1;
}
