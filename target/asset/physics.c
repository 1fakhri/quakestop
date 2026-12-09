/* QuakeStop asset physics: closed forms (see physics.h). Portable C11. */
#include <math.h>
#include "physics.h"

#define FLOOR_EPS_M 1e-6

double qs_train_stop_time_s(double v_kmh, double decel_ms2)
{
    if (v_kmh <= 0.0) return 0.0;
    if (decel_ms2 <= 0.0) return -1.0;
    return v_kmh / 3.6 / decel_ms2;                         /* t = v / a */
}

double qs_train_distance_m(double v_kmh, double decel_ms2)
{
    if (v_kmh <= 0.0) return 0.0;
    if (decel_ms2 <= 0.0) return -1.0;
    double v = v_kmh / 3.6;
    return v * v / (2.0 * decel_ms2);                       /* d = v^2 / 2a */
}

double qs_elev_park_height_m(double pos_m, double floor_h_m, double speed_ms)
{
    double f = pos_m / floor_h_m;
    double nearest = floor(f + 0.5);
    if (fabs(pos_m - nearest * floor_h_m) <= FLOOR_EPS_M) return nearest * floor_h_m;   /* at a floor */
    if (speed_ms > 0.0) return ceil(f) * floor_h_m;          /* next floor up */
    if (speed_ms < 0.0) return floor(f) * floor_h_m;         /* next floor down */
    return nearest * floor_h_m;
}

double qs_elev_time_to_floor_s(double pos_m, double floor_h_m, double speed_ms)
{
    double target = qs_elev_park_height_m(pos_m, floor_h_m, speed_ms);
    double d = fabs(target - pos_m);
    if (d <= FLOOR_EPS_M) return 0.0;
    if (speed_ms == 0.0) return -1.0;                        /* stationary between floors */
    return d / fabs(speed_ms);
}
