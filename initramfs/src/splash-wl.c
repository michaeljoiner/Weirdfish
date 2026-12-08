// SPDX-License-Identifier: MIT
/*
 * ovaltine-splash-wl: the boot screen under Hyprland, from the compositor's first frame until the lock screen.
 *
 *   ovaltine-splash-wl [IMAGE.pam]      (default /usr/local/share/ovaltine/boot.pam)
 *
 * Started first thing by hypr/hyprland.lua (hyprland.start). Without it the panel showed Hyprland's flat
 * background for about 5 s between the compositor's start and the lock screen. It is a full-screen
 * layer-shell surface on the overlay layer that takes no input (empty input region, no keyboard) and shows
 * the same image as the fbdev splash, with the same progress bar in the same phase (splashbar.h).
 *
 * It leaves (the layer fades out with Hyprland's layer animation) when:
 *   - $XDG_RUNTIME_DIR/phone-locker-ready exists (the session lock is held; lock surfaces cover everything),
 *   - the passcode is off (/var/lib/phone-lock/pin-set missing) and NOPIN_SECS have passed (the shell is up),
 *   - MAX_SECS have passed (a boot that never locks shows Hyprland's background, as before),
 *   - SIGTERM, or the compositor goes away.
 *
 * Two full-size shm buffers hold the image; each frame rewrites only the bar's rows in the free one and
 * damages just that rectangle, so the compositor uploads a few KB per frame. A new frame goes out on every frame
 * callback (the panel's refresh rate), with the bar's phase taken from the clock. The buffer is the panel's pixel
 * size; wp_viewporter maps it onto the layer's logical size at any scale.
 *
 * Build on the phone (wayland-client 1.26):
 *   wayland-scanner client-header protocols/wlr-layer-shell-unstable-v1.xml wlr-layer-shell.h  (and private-code .c)
 *   wayland-scanner client-header /usr/share/wayland-protocols/stable/viewporter/viewporter.xml viewporter.h  (same)
 *   gcc -O2 -o ovaltine-splash-wl splash-wl.c wlr-layer-shell.c viewporter.c xdg-shell.c -lwayland-client -lm
 * (port/initramfs/src/build-splash-rootfs does all of it and installs both rootfs programs.)
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>

#include "splashbar.h"
#include "viewporter.h"
#include "wlr-layer-shell.h"

#define MAX_SECS 40.0
#define NOPIN_SECS 6.0

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct zwlr_layer_shell_v1 *layer_shell;
static struct wp_viewporter *viewporter;

static struct wl_surface *surface;
static struct zwlr_layer_surface_v1 *layer;
static struct wp_viewport *viewport;
static int configured, closed;
static uint32_t lw, lh;   /* logical size from configure */

struct buf {
	struct wl_buffer *wb;
	uint8_t *px;
	int busy;
};
static struct buf bufs[2];
static int W, H, stride;
static struct splashbar bar;
static uint8_t bg[3];
static int frame_due = 1;
static volatile sig_atomic_t stop;

static void on_term(int sig) { (void)sig; stop = 1; }

static void reg_global(void *d, struct wl_registry *r, uint32_t name, const char *iface, uint32_t ver)
{
	(void)d;
	if (!strcmp(iface, wl_compositor_interface.name))
		compositor = wl_registry_bind(r, name, &wl_compositor_interface, ver < 4 ? ver : 4);
	else if (!strcmp(iface, wl_shm_interface.name))
		shm = wl_registry_bind(r, name, &wl_shm_interface, 1);
	else if (!strcmp(iface, zwlr_layer_shell_v1_interface.name))
		layer_shell = wl_registry_bind(r, name, &zwlr_layer_shell_v1_interface, ver < 4 ? ver : 4);
	else if (!strcmp(iface, wp_viewporter_interface.name))
		viewporter = wl_registry_bind(r, name, &wp_viewporter_interface, 1);
}
static void reg_remove(void *d, struct wl_registry *r, uint32_t name) { (void)d; (void)r; (void)name; }
static const struct wl_registry_listener reg_listener = { reg_global, reg_remove };

static void layer_configure(void *d, struct zwlr_layer_surface_v1 *l, uint32_t serial, uint32_t w, uint32_t h)
{
	(void)d;
	lw = w;
	lh = h;
	zwlr_layer_surface_v1_ack_configure(l, serial);
	configured = 1;
}
static void layer_closed(void *d, struct zwlr_layer_surface_v1 *l) { (void)d; (void)l; closed = 1; }
static const struct zwlr_layer_surface_v1_listener layer_listener = { layer_configure, layer_closed };

static void buf_release(void *d, struct wl_buffer *b) { (void)b; ((struct buf *)d)->busy = 0; }
static const struct wl_buffer_listener buf_listener = { buf_release };

static void frame_done(void *d, struct wl_callback *cb, uint32_t t)
{
	(void)d;
	(void)t;
	wl_callback_destroy(cb);
	frame_due = 1;
}
static const struct wl_callback_listener frame_listener = { frame_done };

static uint32_t pack_argb(uint32_t r, uint32_t g, uint32_t b, void *ctx)
{
	(void)ctx;
	return 0xff000000u | (r << 16) | (g << 8) | b;
}

/* Read the PAM (as splash.c does) into ARGB8888 rows, the bar geometry from "# bar X Y W H". */
static uint32_t *load_pam(const char *path)
{
	FILE *f = fopen(path, "rb");
	if (!f)
		return NULL;
	char line[128];
	int depth = 0, maxval = 0, ok = 0;
	if (!fgets(line, sizeof line, f) || strncmp(line, "P7", 2)) {
		fclose(f);
		return NULL;
	}
	for (int i = 0; i < 16 && fgets(line, sizeof line, f); i++) {
		if (!strncmp(line, "WIDTH ", 6))
			W = atoi(line + 6);
		else if (!strncmp(line, "HEIGHT ", 7))
			H = atoi(line + 7);
		else if (!strncmp(line, "DEPTH ", 6))
			depth = atoi(line + 6);
		else if (!strncmp(line, "MAXVAL ", 7))
			maxval = atoi(line + 7);
		else if (!strncmp(line, "# bar ", 6) && sscanf(line + 6, "%d %d %d %d", &bar.x, &bar.y, &bar.w, &bar.h) != 4)
			bar.w = 0;
		else if (!strncmp(line, "ENDHDR", 6)) {
			ok = 1;
			break;
		}
	}
	if (!ok || W <= 0 || H <= 0 || (depth != 3 && depth != 4) || maxval != 255) {
		fclose(f);
		return NULL;
	}
	size_t n = (size_t)W * H;
	uint8_t *src = malloc(n * depth);
	uint32_t *argb = malloc(n * 4);
	if (!src || !argb || fread(src, depth, n, f) != n) {
		fclose(f);
		free(src);
		free(argb);
		return NULL;
	}
	fclose(f);
	bg[0] = src[0], bg[1] = src[1], bg[2] = src[2];
	for (size_t i = 0; i < n; i++) {
		const uint8_t *p = src + i * depth;
		uint32_t a = depth == 4 ? p[3] : 255;   /* blend over the background, as splash.c */
		uint32_t r = (p[0] * a + bg[0] * (255 - a) + 127) / 255;
		uint32_t g = (p[1] * a + bg[1] * (255 - a) + 127) / 255;
		uint32_t b = (p[2] * a + bg[2] * (255 - a) + 127) / 255;
		argb[i] = 0xff000000u | (r << 16) | (g << 8) | b;
	}
	free(src);
	if (bar.w <= 0 || bar.h <= 0 || bar.x < 0 || bar.y < 0 || bar.x + bar.w > W || bar.y + bar.h > H)
		bar.w = 0;
	return argb;
}

static int make_buffers(const uint32_t *argb)
{
	stride = W * 4;
	size_t one = (size_t)stride * H;
	int fd = memfd_create("ovaltine-splash", MFD_CLOEXEC);
	if (fd < 0 || ftruncate(fd, one * 2) < 0)
		return -1;
	uint8_t *map = mmap(NULL, one * 2, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (map == MAP_FAILED)
		return -1;
	struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, one * 2);
	for (int i = 0; i < 2; i++) {
		bufs[i].px = map + one * i;
		memcpy(bufs[i].px, argb, one);
		bufs[i].wb = wl_shm_pool_create_buffer(pool, one * i, W, H, stride, WL_SHM_FORMAT_XRGB8888);
		wl_buffer_add_listener(bufs[i].wb, &buf_listener, &bufs[i]);
	}
	wl_shm_pool_destroy(pool);
	close(fd);
	return 0;
}

static void draw(int first)
{
	struct buf *b = !bufs[0].busy ? &bufs[0] : !bufs[1].busy ? &bufs[1] : NULL;
	if (!b)
		return;
	if (bar.w)
		splashbar_draw(b->px + (size_t)bar.y * stride + (size_t)bar.x * 4, stride, &bar, splashbar_now(), bg,
			       pack_argb, NULL);
	wl_surface_attach(surface, b->wb, 0, 0);
	if (first || !bar.w)
		wl_surface_damage_buffer(surface, 0, 0, W, H);
	else
		wl_surface_damage_buffer(surface, bar.x, bar.y, bar.w, bar.h);
	struct wl_callback *cb = wl_surface_frame(surface);
	wl_callback_add_listener(cb, &frame_listener, NULL);
	frame_due = 0;
	b->busy = 1;
	wl_surface_commit(surface);
}

static int should_leave(double t0, int pin)
{
	double t = splashbar_now() - t0;
	if (stop || closed || t > MAX_SECS)
		return 1;
	if (!pin && t > NOPIN_SECS)
		return 1;
	const char *run = getenv("XDG_RUNTIME_DIR");
	if (run) {
		char p[256];
		snprintf(p, sizeof p, "%s/phone-locker-ready", run);
		if (!access(p, F_OK))
			return 1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	const char *img = argc > 1 ? argv[1] : "/usr/local/share/ovaltine/boot.pam";
	signal(SIGTERM, on_term);
	signal(SIGINT, on_term);
	double t0 = splashbar_now();
	int pin = !access("/var/lib/phone-lock/pin-set", F_OK);
	/* After a compositor restart with the lock already held there is nothing to cover. */
	if (should_leave(t0, pin))
		return 0;

	uint32_t *argb = load_pam(img);
	if (!argb) {
		fprintf(stderr, "ovaltine-splash-wl: cannot read %s\n", img);
		return 1;
	}
	struct wl_display *dpy = wl_display_connect(NULL);
	if (!dpy) {
		fprintf(stderr, "ovaltine-splash-wl: no Wayland display\n");
		return 1;
	}
	struct wl_registry *reg = wl_display_get_registry(dpy);
	wl_registry_add_listener(reg, &reg_listener, NULL);
	wl_display_roundtrip(dpy);
	if (!compositor || !shm || !layer_shell) {
		fprintf(stderr, "ovaltine-splash-wl: compositor lacks wl_shm or layer-shell\n");
		return 1;
	}
	if (make_buffers(argb)) {
		fprintf(stderr, "ovaltine-splash-wl: shm: %s\n", strerror(errno));
		return 1;
	}
	free(argb);

	surface = wl_compositor_create_surface(compositor);
	struct wl_region *none = wl_compositor_create_region(compositor);
	wl_surface_set_input_region(surface, none);   /* takes no touches */
	wl_region_destroy(none);
	layer = zwlr_layer_shell_v1_get_layer_surface(layer_shell, surface, NULL, ZWLR_LAYER_SHELL_V1_LAYER_OVERLAY,
						     "ovaltine-splash");
	zwlr_layer_surface_v1_set_anchor(layer, ZWLR_LAYER_SURFACE_V1_ANCHOR_TOP | ZWLR_LAYER_SURFACE_V1_ANCHOR_BOTTOM |
							ZWLR_LAYER_SURFACE_V1_ANCHOR_LEFT | ZWLR_LAYER_SURFACE_V1_ANCHOR_RIGHT);
	zwlr_layer_surface_v1_set_exclusive_zone(layer, -1);
	zwlr_layer_surface_v1_set_keyboard_interactivity(layer, ZWLR_LAYER_SURFACE_V1_KEYBOARD_INTERACTIVITY_NONE);
	zwlr_layer_surface_v1_add_listener(layer, &layer_listener, NULL);
	wl_surface_commit(surface);
	while (!configured && !closed && wl_display_dispatch(dpy) >= 0)
		;
	if (closed)
		return 0;
	if (viewporter) {
		viewport = wp_viewporter_get_viewport(viewporter, surface);
		wp_viewport_set_destination(viewport, lw, lh);
	} else if (lw && W % lw == 0) {
		wl_surface_set_buffer_scale(surface, W / lw);
	}
	draw(1);

	int fd = wl_display_get_fd(dpy);
	double next_check = 0;
	for (;;) {
		/* The leave checks (a file lookup) run ten times a second, not on every frame. */
		double now = splashbar_now();
		if (now >= next_check) {
			if (should_leave(t0, pin))
				break;
			next_check = now + 0.1;
		}
		/*
		 * Paced by the compositor (#358): one bar frame for every frame callback, so each one lands on the next
		 * refresh and the segment moves a small, even distance per refresh (about 2.6 px at peak speed at 120 Hz).
		 * The old loop drew only when a callback had come AND 30 ms had passed, so the bar ran at 30 frames a second
		 * at best on a 60/120 Hz panel and jumped about 10 px per frame through the middle of a sweep, and the gate
		 * plus a 10 ms poll timeout made the gaps uneven when the system was busy. The bar is 240x6 pixels: a frame
		 * is about 6 KB to upload.
		 * If both buffers are still with the compositor, draw() does nothing and frame_due stays set: the release
		 * event wakes the poll below and the frame is drawn then.
		 */
		if (frame_due && bar.w)
			draw(0);
		while (wl_display_prepare_read(dpy) != 0)
			wl_display_dispatch_pending(dpy);
		wl_display_flush(dpy);
		struct pollfd p = { fd, POLLIN, 0 };
		int r = poll(&p, 1, 100);
		if (r > 0) {
			if (wl_display_read_events(dpy) < 0)
				break;
		} else {
			wl_display_cancel_read(dpy);
		}
		if (wl_display_dispatch_pending(dpy) < 0)
			break;
	}
	/* Unmapping lets Hyprland fade the layer out (fadeLayersOut). */
	zwlr_layer_surface_v1_destroy(layer);
	wl_surface_destroy(surface);
	wl_display_roundtrip(dpy);
	wl_display_disconnect(dpy);
	return 0;
}
