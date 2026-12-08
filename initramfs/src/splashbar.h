// SPDX-License-Identifier: MIT
/*
 * splashbar.h: the boot screen's progress bar, shared by `splash` (initramfs and rootfs, fbdev) and
 * `ovaltine-splash-wl` (Wayland, until the lock screen). The bar is indeterminate: a soft segment that
 * sweeps across a faint track. Its phase comes from CLOCK_MONOTONIC (time since boot), so the three
 * programs that draw it in turn (initramfs, then systemd, then Hyprland) hand over without a jump.
 *
 * The geometry is in the PAM header of the boot image: "# bar X Y W H" (screen pixels), written by
 * port/initramfs/make-splash. Colors: the track and the segment are the image's ink over its background.
 */
#ifndef SPLASHBAR_H
#define SPLASHBAR_H
#include <stdint.h>
#include <math.h>
#include <time.h>

#define SPLASHBAR_PERIOD 1.6            /* seconds per sweep */
#define SPLASHBAR_SEG 0.38              /* segment length, share of the track */
#define SPLASHBAR_TRACK_A 0.13          /* track opacity */
#define SPLASHBAR_SEG_A 0.88            /* segment opacity */
static const uint8_t splashbar_ink[3] = { 0xec, 0xec, 0xe8 };

struct splashbar { int x, y, w, h; };

static inline double splashbar_now(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec / 1e9;
}

/* Ease in-out (cubic), so the segment speeds up through the middle and settles at the ends. */
static inline double splashbar_ease(double p)
{
	return p < 0.5 ? 4 * p * p * p : 1 - pow(-2 * p + 2, 3) / 2;
}

/*
 * Draw one frame of the bar into rows of 32-bit pixels. px points at the bar's top-left pixel, stride is in
 * bytes; bg is the background (r, g, b); pack() turns r, g, b into the target's pixel layout.
 */
static inline void splashbar_draw(uint8_t *px, size_t stride, const struct splashbar *b, double t,
				  const uint8_t bg[3], uint32_t (*pack)(uint32_t r, uint32_t g, uint32_t bl, void *ctx),
				  void *ctx)
{
	double p = fmod(t, SPLASHBAR_PERIOD) / SPLASHBAR_PERIOD;
	double seg = SPLASHBAR_SEG * b->w;
	double c = -seg / 2 + (b->w + seg) * splashbar_ease(p);
	double s0 = c - seg / 2, s1 = c + seg / 2;
	for (int y = 0; y < b->h; y++) {
		uint32_t *row = (uint32_t *)(px + (size_t)y * stride);
		int edge_row = (y == 0 || y == b->h - 1) && b->h > 2;
		for (int x = 0; x < b->w; x++) {
			/* coverage of pixel [x, x+1) by the segment, for smooth sub-pixel motion */
			double lo = x > s0 ? x : s0, hi = x + 1 < s1 ? x + 1 : s1;
			double cov = hi > lo ? hi - lo : 0;
			double a = SPLASHBAR_TRACK_A + (SPLASHBAR_SEG_A - SPLASHBAR_TRACK_A) * cov;
			if (edge_row && (x == 0 || x == b->w - 1))
				a *= 0.35;      /* round the track's corners a little */
			else if (x == 0 || x == b->w - 1)
				a *= 0.8;
			uint32_t r = (uint32_t)(bg[0] + (splashbar_ink[0] - bg[0]) * a + 0.5);
			uint32_t g = (uint32_t)(bg[1] + (splashbar_ink[1] - bg[1]) * a + 0.5);
			uint32_t bl = (uint32_t)(bg[2] + (splashbar_ink[2] - bg[2]) * a + 0.5);
			row[x] = pack(r, g, bl, ctx);
		}
	}
}
#endif
