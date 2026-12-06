#include "qs_dsp.h"
#include <math.h>

/* Worden et al. (2012): MMI = 1.78 + 1.55 log10(PGA) for log10(PGA) <= 1.57,
 * else -1.60 + 3.70 log10(PGA); PGA in cm/s^2. */
#define LOG_BREAK 1.57
#define MMI_BREAK (1.78 + 1.55 * LOG_BREAK)

float qs_mmi_from_pga(float pga)
{
    if (pga <= 0.0f) return 0.0f;
    double l = log10((double)pga);
    return (float)(l <= LOG_BREAK ? 1.78 + 1.55 * l : -1.60 + 3.70 * l);
}

float qs_pga_from_mmi(float mmi)
{
    double l = (double)mmi <= MMI_BREAK ? ((double)mmi - 1.78) / 1.55 : ((double)mmi + 1.60) / 3.70;
    return (float)pow(10.0, l);
}

void qs_policy_default(qs_policy_t *p)
{
    p->mmi_stop = QS_MMI_STOP_DEFAULT;
    p->mmi_slow = QS_MMI_SLOW_DEFAULT;
}

int qs_level(float est_mmi, const qs_policy_t *p)
{
    qs_policy_t d;
    if (!p) { qs_policy_default(&d); p = &d; }
    if (est_mmi >= p->mmi_stop) return 2;
    if (est_mmi >= p->mmi_slow) return 1;
    return 0;
}
