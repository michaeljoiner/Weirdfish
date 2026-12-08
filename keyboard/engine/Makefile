# Build the engine as a shared library for osk/engine.py (ctypes).
CC ?= cc
CFLAGS ?= -O2 -g -Wall -Wextra -std=c99 -fPIC
UNAME := $(shell uname)
ifeq ($(UNAME),Darwin)
LIB = libkbengine.dylib
else
LIB = libkbengine.so
endif

all: $(LIB)

$(LIB): kbengine.c kbengine.h
	$(CC) $(CFLAGS) -shared -o $@ kbengine.c -lm

asan: kbengine.c kbengine.h
	$(CC) -O1 -g -Wall -Wextra -std=c99 -fPIC -fsanitize=address,undefined -shared -o libkbengine-asan.$(if $(filter Darwin,$(UNAME)),dylib,so) kbengine.c -lm

clean:
	rm -rf libkbengine.so libkbengine.dylib libkbengine-asan.* *.dSYM fuzz bench

fuzz: fuzz.c kbengine.c kbengine.h
	$(CC) -O1 -g -std=c99 -fsanitize=address,undefined -o fuzz fuzz.c kbengine.c -lm

bench: bench.c kbengine.c kbengine.h
	$(CC) -O2 -std=c99 -o bench bench.c kbengine.c -lm
