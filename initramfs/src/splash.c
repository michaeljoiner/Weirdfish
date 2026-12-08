// SPDX-License-Identifier: MIT
/*
 * splash: paint one image on the fbdev framebuffer and keep fbcon off it.
 *
 *   splash [-t TTY] [-f FBDEV] IMAGE.pam   draw IMAGE centered, set TTY to KD_GRAPHICS
 *   splash [-t TTY] --text                 set TTY back to KD_TEXT (fbcon draws again)
 *   splash --vt N                          switch to virtual terminal N (shows the text log)
 *   splash --anim SECS IMAGE.pam           draw IMAGE, then keep animating its progress bar from a background
 *                                          process (the call returns at once) for up to SECS seconds
 *
 * The animator (splashbar.h) stops on SIGTERM (/init kills everything before switch_root; the rootfs unit
 * ovaltine-splash-anim.service starts it again under systemd), when the console VT leaves KD_GRAPHICS (an
 * error path switched to text), when a Wayland socket appears (Hyprland owns the panel; ovaltine-splash-wl
 * draws the same bar from there) or after SECS. The bar's phase is the time since boot, so the hand-overs
 * do not jump.
 *
 * IMAGE is a PAM file (P7, 8 bit, DEPTH 3 or 4, made by port/initramfs/make-splash).
 * The pixel at (0,0) is the background color for the rest of the screen, so a
 * small mark and a full-screen image both work. Alpha is blended over it.
 *
 * Why fbdev and not KMS dumb buffers: when a DRM client closes, the kernel
 * restores the fbdev framebuffer, which would wipe a KMS-drawn image. Writing
 * the fbdev buffer (with write(2), which queues the damage flush the msm DSI
 * command-mode panel needs) survives that and shows again after any restore.
 *
 * Any failure exits nonzero and draws nothing: boot goes on without a splash.
 * Static build: gcc -static -O2 -o splash splash.c -lm
 */
#include <errno.h>
#include <glob.h>
#include <signal.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/kd.h>
#include <linux/vt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#include "splashbar.h"

static int read_all(int fd, void *buf, size_t n)
{
	uint8_t *p = buf;
	while (n) {
		ssize_t r = read(fd, p, n);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			return -1;
		p += r;
		n -= r;
	}
	return 0;
}

static int write_all(int fd, const void *buf, size_t n)
{
	const uint8_t *p = buf;
	while (n) {
		ssize_t r = write(fd, p, n > (1 << 20) ? (1 << 20) : n);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			return -1;
		p += r;
		n -= r;
	}
	return 0;
}

/* Parse a PAM header from fd, leaving fd at the first pixel byte. */
static struct splashbar bar;

static int pam_header(int fd, int *w, int *h, int *depth)
{
	char line[128];
	int maxval = 0, n = 0;
	*w = *h = *depth = 0;
	for (int lines = 0; lines < 16; lines++) {
		n = 0;
		for (;;) {
			char c;
			if (read(fd, &c, 1) != 1)
				return -1;
			if (c == '\n')
				break;
			if (n < (int)sizeof(line) - 1)
				line[n++] = c;
		}
		line[n] = 0;
		if (lines == 0) {
			if (strcmp(line, "P7"))
				return -1;
		} else if (!strncmp(line, "WIDTH ", 6)) {
			*w = atoi(line + 6);
		} else if (!strncmp(line, "HEIGHT ", 7)) {
			*h = atoi(line + 7);
		} else if (!strncmp(line, "DEPTH ", 6)) {
			*depth = atoi(line + 6);
		} else if (!strncmp(line, "MAXVAL ", 7)) {
			maxval = atoi(line + 7);
		} else if (!strncmp(line, "# bar ", 6)) {
			if (sscanf(line + 6, "%d %d %d %d", &bar.x, &bar.y, &bar.w, &bar.h) != 4)
				bar.w = 0;
		} else if (!strcmp(line, "ENDHDR")) {
			return (*w > 0 && *h > 0 && (*depth == 3 || *depth == 4) && maxval == 255) ? 0 : -1;
		}
	}
	return -1;
}

static int set_mode(const char *tty, int mode)
{
	int fd = open(tty, O_RDWR | O_NOCTTY);
	if (fd < 0)
		return -1;
	int r = ioctl(fd, KDSETMODE, mode);
	close(fd);
	return r;
}

struct fbpack { uint32_t rs, gs, bs, amask; };

static uint32_t pack_fb(uint32_t r, uint32_t g, uint32_t b, void *ctx)
{
	struct fbpack *k = ctx;
	return (r << k->rs) | (g << k->gs) | (b << k->bs) | k->amask;
}

static volatile sig_atomic_t stop_anim;
static void on_term(int sig) { (void)sig; stop_anim = 1; }

static int wayland_up(void)
{
	glob_t g;
	int up = glob("/run/user/*/wayland-[0-9]", GLOB_NOSORT, NULL, &g) == 0 && g.gl_pathc > 0;
	globfree(&g);
	return up;
}

/*
 * Background loop: redraw the bar rows 60 times a second until told to stop (#358). Frames are paced by absolute
 * deadlines on CLOCK_MONOTONIC (clock_nanosleep TIMER_ABSTIME) and each frame shows the bar at its deadline, so the
 * segment moves the same distance every frame however long the draw and the write took. A deadline that has
 * already passed (the CPU was busy at boot) is skipped, not drawn late. The old loop slept a fixed 33 ms after the
 * draw and the write, so the frame period drifted with their cost and the bar visibly stepped.
 * The checks for "should stop" (an open and ioctl on the tty, a glob for a Wayland socket) run every 0.25 s.
 */
#define ANIM_HZ 60
static void animate(int fb, const char *tty, uint8_t *out, size_t stride, int W, int H, const uint8_t bg[3],
		    struct fbpack *k, double secs)
{
	if (bar.w <= 0 || bar.h <= 0 || bar.x < 0 || bar.y < 0 || bar.x + bar.w > W || bar.y + bar.h > H)
		return;
	signal(SIGTERM, on_term);
	signal(SIGINT, on_term);
	signal(SIGHUP, SIG_IGN);
	const long period = 1000000000L / ANIM_HZ;
	struct timespec dl;
	clock_gettime(CLOCK_MONOTONIC, &dl);
	double t0 = dl.tv_sec + dl.tv_nsec / 1e9, next_check = t0;
	uint8_t *rows = out + (size_t)bar.y * stride;
	while (!stop_anim) {
		double t = dl.tv_sec + dl.tv_nsec / 1e9;   /* this frame's deadline */
		if (t - t0 > secs)
			break;
		if (t >= next_check) {
			int mode = KD_GRAPHICS, fd = open(tty, O_RDONLY | O_NOCTTY);
			if (fd >= 0) {
				ioctl(fd, KDGETMODE, &mode);
				close(fd);
			}
			if (mode != KD_GRAPHICS || wayland_up())
				break;
			next_check = t + 0.25;
		}
		splashbar_draw(rows + (size_t)bar.x * 4, stride, &bar, t, bg, pack_fb, k);
		while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &dl, NULL) == EINTR && !stop_anim)
			;
		if (stop_anim || pwrite(fb, rows, (size_t)bar.h * stride, (off_t)bar.y * stride) < 0)
			break;
		/* next deadline; skip any that already passed */
		struct timespec now;
		clock_gettime(CLOCK_MONOTONIC, &now);
		do {
			dl.tv_nsec += period;
			if (dl.tv_nsec >= 1000000000L) {
				dl.tv_nsec -= 1000000000L;
				dl.tv_sec++;
			}
		} while (dl.tv_sec < now.tv_sec || (dl.tv_sec == now.tv_sec && dl.tv_nsec <= now.tv_nsec));
	}
}

int main(int argc, char **argv)
{
	const char *tty = "/dev/tty0", *fbdev = "/dev/fb0", *img = NULL;
	int text = 0, vt = 0;
	double anim = 0;

	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-t") && i + 1 < argc)
			tty = argv[++i];
		else if (!strcmp(argv[i], "-f") && i + 1 < argc)
			fbdev = argv[++i];
		else if (!strcmp(argv[i], "--text"))
			text = 1;
		else if (!strcmp(argv[i], "--vt") && i + 1 < argc)
			vt = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--anim") && i + 1 < argc)
			anim = atof(argv[++i]);
		else
			img = argv[i];
	}
	if (vt > 0) {
		int fd = open(tty, O_RDWR | O_NOCTTY);
		if (fd < 0 || ioctl(fd, VT_ACTIVATE, vt))
			return 1;
		ioctl(fd, VT_WAITACTIVE, vt);
		close(fd);
		return 0;
	}
	if (text)
		return set_mode(tty, KD_TEXT) ? 1 : 0;
	if (!img) {
		fprintf(stderr, "usage: splash [-t TTY] [-f FBDEV] IMAGE.pam | --text\n");
		return 2;
	}

	/* The framebuffer can show up a moment after init starts. */
	int fb = -1;
	for (int i = 0; i < 20 && fb < 0; i++) {
		fb = open(fbdev, O_RDWR);
		if (fb < 0)
			usleep(50000);
	}
	if (fb < 0)
		return 3;

	struct fb_var_screeninfo v;
	struct fb_fix_screeninfo f;
	if (ioctl(fb, FBIOGET_VSCREENINFO, &v) || ioctl(fb, FBIOGET_FSCREENINFO, &f))
		return 4;
	if (v.bits_per_pixel != 32)
		return 5;

	int ifd = open(img, O_RDONLY);
	if (ifd < 0)
		return 6;
	int iw, ih, depth;
	if (pam_header(ifd, &iw, &ih, &depth))
		return 7;
	uint8_t *src = malloc((size_t)iw * ih * depth);
	if (!src || read_all(ifd, src, (size_t)iw * ih * depth))
		return 8;
	close(ifd);

	int W = v.xres, H = v.yres;
	size_t stride = f.line_length;
	uint8_t *out = malloc(stride * H);
	if (!out)
		return 9;

	uint32_t rs = v.red.offset, gs = v.green.offset, bs = v.blue.offset;
	uint32_t as = v.transp.length ? v.transp.offset : 0;
	uint32_t amask = v.transp.length ? (0xffu << as) : 0;
	uint32_t bgr = src[0], bgg = src[1], bgb = src[2];
	uint32_t bg = (bgr << rs) | (bgg << gs) | (bgb << bs) | amask;

	for (int y = 0; y < H; y++) {
		uint32_t *row = (uint32_t *)(out + (size_t)y * stride);
		for (int x = 0; x < W; x++)
			row[x] = bg;
	}

	/* Center IMAGE; crop if it is bigger than the screen. */
	int ox = (W - iw) / 2, oy = (H - ih) / 2;
	for (int y = 0; y < ih; y++) {
		int dy = y + oy;
		if (dy < 0 || dy >= H)
			continue;
		uint32_t *row = (uint32_t *)(out + (size_t)dy * stride);
		for (int x = 0; x < iw; x++) {
			int dx = x + ox;
			if (dx < 0 || dx >= W)
				continue;
			const uint8_t *p = src + ((size_t)y * iw + x) * depth;
			uint32_t a = depth == 4 ? p[3] : 255;
			uint32_t r = (p[0] * a + bgr * (255 - a) + 127) / 255;
			uint32_t g = (p[1] * a + bgg * (255 - a) + 127) / 255;
			uint32_t b = (p[2] * a + bgb * (255 - a) + 127) / 255;
			row[dx] = (r << rs) | (g << gs) | (b << bs) | amask;
		}
	}

	/* fbcon must not draw over the image (it would clear it to black). */
	set_mode(tty, KD_GRAPHICS);

	if (lseek(fb, 0, SEEK_SET) < 0 || write_all(fb, out, stride * H)) {
		/* write(2) not supported: fall back to a mapping. */
		void *m = mmap(NULL, stride * H, PROT_READ | PROT_WRITE, MAP_SHARED, fb, 0);
		if (m == MAP_FAILED) {
			set_mode(tty, KD_TEXT);
			return 10;
		}
		memcpy(m, out, stride * H);
		munmap(m, stride * H);
	}
	ioctl(fb, FBIOBLANK, FB_BLANK_UNBLANK);
	if (anim > 0 && bar.w > 0) {
		/* The caller (/init, systemd) goes on at once; the child keeps the bar moving. */
		pid_t pid = fork();
		if (pid == 0) {
			setsid();
			uint8_t bg[3] = { src[0], src[1], src[2] };
			struct fbpack k = { rs, gs, bs, amask };
			animate(fb, tty, out, stride, W, H, bg, &k, anim);
			_exit(0);
		}
	}
	close(fb);
	return 0;
}
