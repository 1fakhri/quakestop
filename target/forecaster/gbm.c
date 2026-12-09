/* GBM evaluator over the generated table (gbm_model.c). Semantics and bounds: gbm.h. */
#include "gbm.h"
#include <math.h>
#include <stddef.h>

_Static_assert(QS_GBM_N_NODES < 65535, "node indices are uint16");
_Static_assert(QS_GBM_MAX_DEPTH >= 1 && QS_GBM_MAX_DEPTH <= 4, "depth bound (brief: depth <= 4)");
#define TREE_MAX_NODES ((1 << (QS_GBM_MAX_DEPTH + 1)) - 1)

int qs_gbm_check(const char **why)
{
    const char *bad = NULL;
    if (!isfinite(QS_GBM_BASE_SCORE)) bad = "base_score not finite";
    for (int t = 0; t < QS_GBM_N_TREES && !bad; t++) {
        uint32_t root = qs_gbm_roots[t];
        uint32_t end = t + 1 < QS_GBM_N_TREES ? qs_gbm_roots[t + 1] : QS_GBM_N_NODES;
        if (root >= end || end > QS_GBM_N_NODES) { bad = "tree range"; break; }
        if (end - root > TREE_MAX_NODES) { bad = "tree larger than a full tree of QS_GBM_MAX_DEPTH"; break; }
        int depth[TREE_MAX_NODES] = { 0 };
        for (uint32_t i = root; i < end && !bad; i++) {
            const qs_gbm_node_t *n = &qs_gbm_nodes[i];
            if (!isfinite(n->value)) bad = "non-finite value";
            else if (n->feat < 0) continue;
            else if (n->feat >= QS_GBM_N_FEAT) bad = "feature index out of range";
            else if (n->yes <= i || n->no <= i || n->yes >= end || n->no >= end) bad = "child index out of range";
            else if (depth[i - root] + 1 > QS_GBM_MAX_DEPTH) bad = "tree deeper than QS_GBM_MAX_DEPTH";
            else depth[n->yes - root] = depth[n->no - root] = depth[i - root] + 1;
        }
    }
    if (why) *why = bad ? bad : "ok";
    return bad ? -1 : 0;
}

float qs_gbm_predict(const float x[QS_GBM_N_FEAT])
{
    double acc = (double)QS_GBM_BASE_SCORE;
    for (int t = 0; t < QS_GBM_N_TREES; t++) {
        uint32_t n = qs_gbm_roots[t];
        for (int d = 0; d < QS_GBM_MAX_DEPTH && qs_gbm_nodes[n].feat >= 0; d++) {   /* <= depth comparisons */
            const qs_gbm_node_t *q = &qs_gbm_nodes[n];
            float v = x[q->feat];
            n = isnan(v) ? (q->miss_yes ? q->yes : q->no) : (v < q->value ? q->yes : q->no);
            if (n >= QS_GBM_N_NODES) return NAN;
        }
        if (qs_gbm_nodes[n].feat >= 0) return NAN;                                  /* not a leaf: bad table */
        acc += (double)qs_gbm_nodes[n].value;
    }
    return (float)acc;
}
