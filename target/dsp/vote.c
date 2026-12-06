#include "qs_dsp.h"

static uint32_t low_mask(int n) { return n >= 32 ? 0xFFFFFFFFu : ((1u << n) - 1u); }

int qs_vote_possible(int n, int k, uint32_t healthy_mask)
{
    if (n <= 0 || k < 1) return 0;
    if (n > 32) n = 32;
    uint32_t m = healthy_mask & low_mask(n);
    int cnt = 0;
    for (int i = 0; i < n; i++) cnt += (m >> i) & 1u;
    return cnt >= k;
}

int qs_vote(const qs_trig_t *trig, int n, int k, uint64_t window_ns, uint64_t now_ns,
            uint32_t healthy_mask)
{
    if (n <= 0 || k < 1) return 0;
    if (n > 32) n = 32;
    for (int i = 0; i < n; i++) {
        if (!((healthy_mask >> i) & 1u) || trig[i].t_ns == 0 || trig[i].t_ns > now_ns) continue;
        int cnt = 0;                                   /* stations triggering in [t_i, t_i+window] */
        for (int j = 0; j < n; j++) {
            if (!((healthy_mask >> j) & 1u) || trig[j].t_ns == 0 || trig[j].t_ns > now_ns) continue;
            if (trig[j].t_ns >= trig[i].t_ns && trig[j].t_ns - trig[i].t_ns <= window_ns) cnt++;
        }
        if (cnt >= k) return 1;
    }
    return 0;
}
