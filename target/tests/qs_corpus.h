/* Host-test helpers shared by test_detector and test_forecaster: load every .qsr of a corpus event
 * directory (real records, sorted by file name = the replayer's / station_rm's station order).
 * Header-only (static functions); needs replayer/qsr.c linked. */
#ifndef QS_CORPUS_H
#define QS_CORPUS_H
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "qsr.h"
#include "detector_core.h"

typedef struct {
    int n;
    qs_qsr_t q[QS_DET_MAX_ST];
    char id[QS_DET_MAX_ST][20];
} ev_t;

static int qs_corpus_cmp_str(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

/* Loads every .qsr in dir, sorted by file name (the replayer's / station_rm's station order). */
static int load_event(const char *dir, ev_t *e)
{
    memset(e, 0, sizeof *e);
    DIR *d = opendir(dir);
    if (!d) return -1;
    char *names[QS_DET_MAX_ST];
    int n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && n < QS_DET_MAX_ST) {
        size_t l = strlen(de->d_name);
        if (l > 4 && strcmp(de->d_name + l - 4, ".qsr") == 0) names[n++] = strdup(de->d_name);
    }
    closedir(d);
    qsort(names, (size_t)n, sizeof names[0], qs_corpus_cmp_str);
    int rc = n > 0 ? 0 : -1;
    for (int i = 0; i < n; i++) {
        char path[1024];
        snprintf(path, sizeof path, "%s/%s", dir, names[i]);
        const char *err = "?";
        if (rc == 0 && qs_qsr_load(path, &e->q[e->n], &err) == 0) {
            char net[9], sta[9];
            memcpy(net, e->q[e->n].net, sizeof net); memcpy(sta, e->q[e->n].sta, sizeof sta);
            snprintf(e->id[e->n], sizeof e->id[0], "%s.%s", net, sta);
            e->n++;
        } else if (rc == 0) {
            printf("  load %s: %s\n", path, err);
            rc = -1;
        }
        free(names[i]);
    }
    return rc;
}

static void free_event(ev_t *e) { for (int i = 0; i < e->n; i++) qs_qsr_free(&e->q[i]); }

/* <corpus>/<id>, <corpus>/train/<id> or <corpus>/hero/<id> */
static int qs_corpus_open(const char *corpus, const char *id, ev_t *e)
{
    if (!corpus) return -1;
    char dir[1024];
    snprintf(dir, sizeof dir, "%s/%s", corpus, id);
    if (load_event(dir, e) == 0) return 0;
    snprintf(dir, sizeof dir, "%s/train/%s", corpus, id);
    if (load_event(dir, e) == 0) return 0;
    snprintf(dir, sizeof dir, "%s/hero/%s", corpus, id);
    return load_event(dir, e);
}
/* ------------------------------------------------------------------ validation manifest */
typedef struct { char id[72], expected[16], cls[24], site_mode[16]; double t_strong_s, site_mmi; } mf_ev_t;

/* Minimal scan of manifest.json: per "event_id", the next "expected", "class", "site_mode" and
 * "t_strong_ns" (null or ns after t0) before the following "event_id". */
static int str_field(const char *p, const char *end, const char *key, char *out, size_t cap)
{
    char k[40]; snprintf(k, sizeof k, "\"%s\": \"", key);
    const char *q = strstr(p, k);
    if (!q || q > end) return -1;
    q += strlen(k);
    size_t n = 0;
    while (q[n] && q[n] != '"' && n + 1 < cap) n++;
    memcpy(out, q, n); out[n] = 0;
    return 0;
}

static int load_manifest(const char *path, mf_ev_t *ev, int max)
{
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    fseek(f, 0, SEEK_END); long sz = ftell(f); fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)sz + 1);
    if (!buf || fread(buf, 1, (size_t)sz, f) != (size_t)sz) { fclose(f); free(buf); return -1; }
    buf[sz] = 0; fclose(f);
    char *drop = strstr(buf, "\"dropped\"");           /* ignore the dropped list */
    if (drop) *drop = 0;
    int n = 0;
    const char *p = buf;
    while (n < max && (p = strstr(p, "\"event_id\": \"")) != NULL) {
        const char *nx = strstr(p + 1, "\"event_id\": \"");
        const char *end = nx ? nx : p + strlen(p);
        mf_ev_t *e = &ev[n];
        memset(e, 0, sizeof *e);
        if (str_field(p, end, "event_id", e->id, sizeof e->id) == 0 &&
            str_field(p, end, "expected", e->expected, sizeof e->expected) == 0 &&
            str_field(p, end, "class", e->cls, sizeof e->cls) == 0) {
            str_field(p, end, "site_mode", e->site_mode, sizeof e->site_mode);
            const char *sm = strstr(p, "\"site_mmi\": ");
            e->site_mmi = (sm && sm < end) ? atof(sm + 12) : -9;
            const char *t = strstr(p, "\"t_strong_ns\": ");
            e->t_strong_s = -1;
            if (t && t < end && t[15] != 'n') e->t_strong_s = atof(t + 15) * 1e-9;
            n++;
        }
        p = end;
    }
    free(buf);
    return n;
}
#endif
