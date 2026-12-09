/* Host tests for the asset physics helpers (physics.h). Values from the Task 5 brief. */
#include "tharness.h"
#include "physics.h"

static void train_80kmh_at_1ms2(void)
{
    /* 80 km/h = 22.22 m/s; t = v / a = 22.2 s; d = v^2 / 2a = 246.9 m */
    CHECK_NEAR(qs_train_stop_time_s(80.0, 1.0), 22.2, 0.1);
    CHECK_NEAR(qs_train_distance_m(80.0, 1.0), 246.9, 1.0);
}

static void train_edge_cases(void)
{
    CHECK(qs_train_stop_time_s(0.0, 1.0) == 0.0);
    CHECK(qs_train_distance_m(0.0, 1.0) == 0.0);
    CHECK(qs_train_stop_time_s(80.0, 0.0) < 0.0);      /* no deceleration: never stops */
    CHECK(qs_train_distance_m(80.0, -1.0) < 0.0);
    CHECK_NEAR(qs_train_stop_time_s(40.0, 0.8), 40.0 / 3.6 / 0.8, 1e-9);
}

static void elevator_moving_up(void)
{
    /* at 6.0 m moving up, 4 m floors, 1.0 m/s: stops at 8.0 m in 2.0 s */
    CHECK_NEAR(qs_elev_time_to_floor_s(6.0, 4.0, 1.0), 2.0, 1e-9);
    CHECK_NEAR(qs_elev_park_height_m(6.0, 4.0, 1.0), 8.0, 1e-9);
}

static void elevator_moving_down(void)
{
    CHECK_NEAR(qs_elev_time_to_floor_s(6.0, 4.0, -1.0), 2.0, 1e-9);
    CHECK_NEAR(qs_elev_park_height_m(6.0, 4.0, -1.0), 4.0, 1e-9);
}

static void elevator_stationary_at_floor(void)
{
    CHECK(qs_elev_time_to_floor_s(8.0, 4.0, 0.0) == 0.0);
    CHECK_NEAR(qs_elev_park_height_m(8.0, 4.0, 0.0), 8.0, 1e-9);
    /* exactly at a floor while moving: that floor, no travel */
    CHECK(qs_elev_time_to_floor_s(4.0, 4.0, 1.0) == 0.0);
    /* stationary between floors is not a state the controller can be in */
    CHECK(qs_elev_time_to_floor_s(5.0, 4.0, 0.0) < 0.0);
    /* other speeds */
    CHECK_NEAR(qs_elev_time_to_floor_s(1.0, 4.0, 2.0), 1.5, 1e-9);
}

int main(void)
{
    TH_RUN(train_80kmh_at_1ms2);
    TH_RUN(train_edge_cases);
    TH_RUN(elevator_moving_up);
    TH_RUN(elevator_moving_down);
    TH_RUN(elevator_stationary_at_floor);
    TH_DONE();
}
