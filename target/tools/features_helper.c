/* Host/target helper: features_helper <file.qsr | file.f32> [trigger_sample_index]
 * Reads the vertical channel of a .qsr (QSR1: 38-byte header, float32 Z,N,E interleaved) or a raw
 * little-endian float32 Z series (100 Hz) and prints "trigger <idx>" and the 15 forecaster features.
 * No index (or -1): the trigger is detected with STA/LTA exactly as on the target. Exit 2 = no trigger. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "qs_features.h"

#define QSR_HDR 38

int main(int argc, char **argv)
{
    if (argc < 2) { fprintf(stderr, "usage: %s file.{qsr,f32} [trigger_idx]\n", argv[0]); return 1; }
    FILE *f = fopen(argv[1], "rb");
    if (!f) { perror(argv[1]); return 1; }
    size_t len = strlen(argv[1]);
    int is_qsr = len > 4 && strcmp(argv[1] + len - 4, ".qsr") == 0;
    uint32_t n = 0;
    float *z = NULL;
    if (is_qsr) {
        unsigned char h[QSR_HDR];
        if (fread(h, 1, QSR_HDR, f) != QSR_HDR || memcmp(h, "QSR1", 4) != 0) { fprintf(stderr, "bad qsr\n"); return 1; }
        n = (uint32_t)h[22] | ((uint32_t)h[23] << 8) | ((uint32_t)h[24] << 16) | ((uint32_t)h[25] << 24);
        float *raw = malloc((size_t)n * 3 * sizeof *raw);
        z = malloc((size_t)n * sizeof *z);
        if (!raw || !z || fread(raw, sizeof *raw, (size_t)n * 3, f) != (size_t)n * 3) { fprintf(stderr, "short qsr\n"); return 1; }
        for (uint32_t i = 0; i < n; i++) z[i] = raw[3 * (size_t)i];
        free(raw);
    } else {
        fseek(f, 0, SEEK_END);
        long sz = ftell(f);
        fseek(f, 0, SEEK_SET);
        n = (uint32_t)(sz / (long)sizeof(float));
        z = malloc((size_t)n * sizeof *z);
        if (!z || fread(z, sizeof *z, n, f) != n) { fprintf(stderr, "short f32\n"); return 1; }
    }
    fclose(f);
    int32_t idx = argc > 2 ? (int32_t)atoi(argv[2]) : -1, trig = -1;
    float out[QS_FEAT_N];
    if (!qs_feat_from_record(z, n, 100.0f, idx, out, &trig)) { printf("notrigger\n"); return 2; }
    printf("trigger %d\n", (int)trig);
    for (int i = 0; i < QS_FEAT_N; i++) printf("%.9g%c", (double)out[i], i == QS_FEAT_N - 1 ? '\n' : ' ');
    return 0;
}
