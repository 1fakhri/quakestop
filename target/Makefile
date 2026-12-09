# QuakeStop target build.  Default: qcc for QNX 8.0 x86_64 into build/qnx/ (every binary).
#   HOST=1 make test   -> gcc, build and run the portable unit tests on the host (build/host/).
# Portable code (dsp/, station_rm/station_core.c, replayer/qsr.c, replayer/schedule.c) builds with
# both compilers; QNX-only programs (resource manager, replayer, probe) add -D_QNX_SOURCE.
HERE  := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
FLAGS := -O2 -Wall -Werror -std=c11 -D_POSIX_C_SOURCE=200809L \
         -I$(HERE)include -I$(HERE)dsp -I$(HERE)tests -I$(HERE)station_rm -I$(HERE)replayer -I$(HERE)common -I$(HERE)detector
QNXFLAGS := $(FLAGS) -D_QNX_SOURCE

ifdef HOST
CC    := gcc
AR    := ar
OUT   := $(HERE)build/host
LIBM  := -lm
else
CC    := qcc -Vgcc_ntox86_64
AR    := ntox86_64-ar
OUT   := $(HERE)build/qnx
LIBM  := -lm
endif

DSP_SRC := stalta vote onsite intensity health features
DSP_OBJ := $(addprefix $(OUT)/dsp/,$(addsuffix .o,$(DSP_SRC)))
HDRS    := $(wildcard $(HERE)include/*.h $(HERE)dsp/*.h $(HERE)tests/*.h \
                      $(HERE)station_rm/*.h $(HERE)replayer/*.h $(HERE)detector/*.h $(HERE)common/*.h)
STATION_OBJ := $(OUT)/port/station_core.o
REPLAY_OBJ  := $(OUT)/port/qsr.o $(OUT)/port/schedule.o
MSGQ_OBJ    := $(OUT)/port/qs_msgq.o
DETECT_OBJ  := $(OUT)/port/detector_core.o
LINK_OBJ    := $(OUT)/qnx-only/qs_link.o $(MSGQ_OBJ)
TESTS       := $(OUT)/test_dsp $(OUT)/test_station $(OUT)/test_replay $(OUT)/test_msgq $(OUT)/test_detector
QNX_BINS    := $(OUT)/station_rm $(OUT)/replayer $(OUT)/qs_probe $(OUT)/detector
# A real corpus record for test_replay (gitignored corpus; the test skips it when absent).
QSR_SAMPLE  := $(HERE)../corpus/out/hero/hero-ridgecrest-38457511/CI.LRL.qsr
# The corpus root for test_detector (hero events + validation manifest); tests SKIP when absent.
CORPUS_OUT  := $(HERE)../corpus/out

.PHONY: all test clean features_helper
ifdef HOST
all: $(OUT)/libqsdsp.a $(TESTS) $(OUT)/features_helper
else
all: $(OUT)/libqsdsp.a $(TESTS) $(OUT)/features_helper $(QNX_BINS)
endif
features_helper: $(OUT)/features_helper

$(OUT)/dsp/%.o: $(HERE)dsp/%.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/port/station_core.o: $(HERE)station_rm/station_core.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/port/%.o: $(HERE)replayer/%.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/port/detector_core.o: $(HERE)detector/detector_core.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/port/qs_msgq.o: $(HERE)common/qs_msgq.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/qnx-only/qs_link.o: $(HERE)common/qs_link.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(QNXFLAGS) -c $< -o $@

$(OUT)/libqsdsp.a: $(DSP_OBJ)
	$(AR) rcs $@ $^

$(OUT)/test_dsp: $(HERE)dsp/tests/test_dsp.c $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/test_station: $(HERE)station_rm/tests/test_station.c $(STATION_OBJ) $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(STATION_OBJ) $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/test_replay: $(HERE)replayer/tests/test_replay.c $(REPLAY_OBJ) $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(REPLAY_OBJ) $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/test_msgq: $(HERE)common/tests/test_msgq.c $(MSGQ_OBJ) $(HDRS)
	$(CC) $(FLAGS) $< $(MSGQ_OBJ) -o $@

$(OUT)/test_detector: $(HERE)detector/tests/test_detector.c $(DETECT_OBJ) $(OUT)/port/qsr.o $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(DETECT_OBJ) $(OUT)/port/qsr.o $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/features_helper: $(HERE)tools/features_helper.c $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(OUT)/libqsdsp.a $(LIBM) -o $@

# ---- QNX-only programs ----
$(OUT)/station_rm: $(HERE)station_rm/station_rm.c $(STATION_OBJ) $(LINK_OBJ) $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(QNXFLAGS) $< $(STATION_OBJ) $(LINK_OBJ) $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/replayer: $(HERE)replayer/replayer.c $(REPLAY_OBJ) $(LINK_OBJ) $(HDRS)
	$(CC) $(QNXFLAGS) $< $(REPLAY_OBJ) $(LINK_OBJ) $(LIBM) -o $@

$(OUT)/detector: $(HERE)detector/detector.c $(DETECT_OBJ) $(LINK_OBJ) $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(QNXFLAGS) $< $(DETECT_OBJ) $(LINK_OBJ) $(OUT)/libqsdsp.a $(LIBM) -lslog2 -o $@

$(OUT)/qs_probe: $(HERE)tools/qs_probe.c $(REPLAY_OBJ) $(HDRS)
	$(CC) $(QNXFLAGS) $< $(REPLAY_OBJ) $(LIBM) -o $@

ifdef HOST
test: $(TESTS)
	$(OUT)/test_dsp
	$(OUT)/test_station
	$(OUT)/test_replay $(wildcard $(QSR_SAMPLE))
	$(OUT)/test_msgq
	$(OUT)/test_detector $(wildcard $(CORPUS_OUT))
else
test: all
	@echo "QNX binaries built in $(OUT); run tests/target_smoke.sh on the target."
endif

clean:
	rm -rf $(HERE)build
