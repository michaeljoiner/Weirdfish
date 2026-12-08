# phone-hdrplus. On the phone (Arch Linux ARM): needs gcc and libjpeg-turbo.
#   nice -n 19 make -j2 && sudo make install
# On a Mac (Homebrew jpeg-turbo): make
UNAME := $(shell uname)
CXX ?= c++
CXXFLAGS ?= -O3
CXXFLAGS += -std=c++17 -Wall -Wno-unused-function -ffp-contract=fast
LDLIBS = -ljpeg -lpthread
ifeq ($(UNAME),Darwin)
  JPEG := $(shell brew --prefix jpeg-turbo 2>/dev/null)
  CPPFLAGS += -I$(JPEG)/include
  LDFLAGS += -L$(JPEG)/lib
  CXXFLAGS += -mcpu=apple-m1
else
  # Snapdragon 8+ Gen 1: Cortex-X2/A710/A510 (Armv9.0-A); -mcpu=cortex-a710 runs on all three.
  # The firmware turns SVE off on this SoC (no sve/sve2/bf16 in /proc/cpuinfo), and GCC's
  # cortex-a710 target emits SVE2, which dies with "Illegal instruction"; NEON only.
  CXXFLAGS += -mcpu=cortex-a710+nosve+nosve2+nobf16
endif
PREFIX ?= /usr/local
# src/awb_core.* is a copy of ../camera-isp/awb/awb_core.* (the white balance the preview uses too); `make check-copies`
# there compares them.
SRC = src/main.cpp src/rawio.cpp src/align.cpp src/merge.cpp src/finish.cpp src/jpeg.cpp src/tuning.cpp src/awb_core.cpp
OBJ = $(SRC:src/%.cpp=build/%.o)

build/phone-hdrplus: $(OBJ)
	$(CXX) $(LDFLAGS) -o $@ $(OBJ) $(LDLIBS)

build/finish.o build/awb_core.o: src/awb_core.h

build/%.o: src/%.cpp src/common.h
	@mkdir -p build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -c -o $@ $<

install: build/phone-hdrplus
	install -Dm755 build/phone-hdrplus $(DESTDIR)$(PREFIX)/bin/phone-hdrplus

clean:
	rm -rf build

.PHONY: install clean
