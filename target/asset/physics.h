/* QuakeStop asset physics: closed-form helpers for the simulated physical world (trains,
 * elevators). Portable C11, no QNX, no I/O; host-tested in asset/tests/test_physics.c.
 * The simulation itself is stepped with explicit time in asset_core.c; these helpers are the
 * closed forms the step must agree with (constant deceleration, constant car speed). */
#ifndef QS_PHYSICS_H
#define QS_PHYSICS_H

/* Time (s) for a train at v_kmh to stop at a constant deceleration decel_ms2 (m/s^2): v / a.
 * 0 when already stopped; -1 when decel_ms2 <= 0 (never stops). */
double qs_train_stop_time_s(double v_kmh, double decel_ms2);

/* Stopping distance (m) at a constant deceleration: v^2 / 2a. 0 when stopped; -1 when decel_ms2 <= 0. */
double qs_train_distance_m(double v_kmh, double decel_ms2);

/* Elevator: time (s) to reach the next floor in the direction of travel. speed_ms is signed:
 * > 0 up, < 0 down, 0 stationary. Floors are every floor_h_m from height 0. A car exactly at a
 * floor (within 1 um) parks there (0 s), moving or not; a stationary car between floors is not a
 * state the controller can be in: -1. */
double qs_elev_time_to_floor_s(double pos_m, double floor_h_m, double speed_ms);

/* Height (m) of that floor (the stationary-between-floors case returns the nearest floor). */
double qs_elev_park_height_m(double pos_m, double floor_h_m, double speed_ms);

#endif
