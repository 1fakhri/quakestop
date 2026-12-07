# QuakeStop target build.  Default: qcc for QNX 8.0 x86_64 into build/qnx/.
#   HOST=1 make test   -> gcc, build and run unit tests on the host (build/host/).
HERE  := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
FLAGS := -O2 -Wall -Werror -std=c11 -D_POSIX_C_SOURCE=200809L -I$(HERE)include -I$(HERE)dsp -I$(HERE)tests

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
HDRS    := $(wildcard $(HERE)include/*.h $(HERE)dsp/*.h $(HERE)tests/*.h)

.PHONY: all test clean features_helper
all: $(OUT)/libqsdsp.a $(OUT)/test_dsp $(OUT)/features_helper
features_helper: $(OUT)/features_helper

$(OUT)/dsp/%.o: $(HERE)dsp/%.c $(HDRS)
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(OUT)/libqsdsp.a: $(DSP_OBJ)
	$(AR) rcs $@ $^

$(OUT)/test_dsp: $(HERE)dsp/tests/test_dsp.c $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(OUT)/libqsdsp.a $(LIBM) -o $@

$(OUT)/features_helper: $(HERE)tools/features_helper.c $(OUT)/libqsdsp.a $(HDRS)
	$(CC) $(FLAGS) $< $(OUT)/libqsdsp.a $(LIBM) -o $@

ifdef HOST
test: $(OUT)/test_dsp
	$(OUT)/test_dsp
else
test: $(OUT)/test_dsp
	@echo "QNX test binary built at $(OUT)/test_dsp; run it on the target."
endif

clean:
	rm -rf $(HERE)build
