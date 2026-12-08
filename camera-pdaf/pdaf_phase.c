// SPDX-License-Identifier: MIT
// camhw lane: phase disparity from the IMX766 PD stream (CSI-2 VC0 DT 0x30, 4096x768, 10 bit packed).
// Layout assumption (checked only by the data statistics so far, see logs/night/camhw-1018.md):
// even samples of a row are "left", odd samples "right"; one PD row covers four image rows.
//
//   pdaf_phase --file F [--frames N] [--roi rx0 ry0 rx1 ry1] [--maxshift S]     offline, F holds N frames
//   pdaf_phase --dev /dev/videoN [--frames N] ...                            capture N frames from the node
//   pdaf_phase --dev /dev/videoN --serve [--calib F]                         keep streaming; answer stdin requests
//     "phase X0 Y0 X1 Y1 SKIP N": skip SKIP new frames (the lens settles), then average N frames over the region
//     (PD frame coordinates, 4096 x 768) -> "phase P conf C n N"; "quit" stops. Idle frames are only requeued.
//
// Output per frame: "frame i phase P conf C rows R" (phase in PD pair units, sub-sample; sign: positive
// when the right image content sits at larger x than the left one).
#include <errno.h>
#include <time.h>
#include <fcntl.h>
#include <linux/videodev2.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>
#include <poll.h>

#define W 4096
#define H 768
#define STRIDE 5120
#define BLACK 64

static const char *lensdev, *sweep, *dumpfile, *calibfile;
/* factory calibration (pd_calib.py): shading gains 17x13 Q8 per side, phase to lens conversion 8x6 Q4 */
static int have_calib;
static double gainL[13][17], gainR[13][17], dcc[6][8];
static double dcc_scale = 1.0;      /* lens codes per DCC code: 10 bit stock domain to the 12 bit AK7377 is 4, fit by the sweep */

static int load_calib(const char *path)
{
	FILE *f = fopen(path, "r");
	char line[8192];
	int got = 0;
	if (!f) return -1;
	while (fgets(line, sizeof line, f)) {
		char name[32]; int h, w, n = 0;
		if (line[0] == '#' || sscanf(line, "%31s %d %d %n", name, &h, &w, &n) < 3) continue;
		double *dst = !strcmp(name, "gain_left") ? &gainL[0][0] : !strcmp(name, "gain_right") ? &gainR[0][0]
			    : !strcmp(name, "dcc") ? &dcc[0][0] : NULL;
		if (!dst) continue;
		char *p = line + n;
		double div = strcmp(name, "dcc") ? 256.0 : 16.0;
		for (int i = 0; i < h * w; i++) dst[i] = strtod(p, &p) / div;
		got++;
	}
	fclose(f);
	return got == 3 ? 0 : -2;
}

/* bilinear lookup in a map of nr x nc nodes laid over the whole PD frame (nodes at the frame edges) */
static double mapat(const double *m, int nr, int nc, double fx, double fy)
{
	double x = fx * (nc - 1), y = fy * (nr - 1);
	int x0 = (int)x, y0 = (int)y;
	if (x0 > nc - 2) x0 = nc - 2;
	if (y0 > nr - 2) y0 = nr - 2;
	double ax = x - x0, ay = y - y0;
	return (m[y0 * nc + x0] * (1 - ax) + m[y0 * nc + x0 + 1] * ax) * (1 - ay) +
	       (m[(y0 + 1) * nc + x0] * (1 - ax) + m[(y0 + 1) * nc + x0 + 1] * ax) * ay;
}
static int settle = 8, avgn = 4;
/* buffer height: 768 when the PD path has its own size; 3072 when the CSID gives its PD port the image's size (the
 * camera server's case, libcamera sets the CSID sink at 4096x3072); the PD rows are the first 768 either way */
static int bufh = H;
static int rx0 = 1024, ry0 = 192, rx1 = 3072, ry1 = 576, maxshift = 12;

static inline int px(const uint8_t *row, int x)
{
	const uint8_t *g = row + (x >> 2) * 5;
	return (g[x & 3] << 2) | ((g[4] >> (2 * (x & 3))) & 3);
}

/* returns phase in pairs, conf in 0..1 (0 = no usable texture) */
static void phase(const uint8_t *buf, double *ph, double *conf, int *nrows)
{
	int S = maxshift, ns = 2 * S + 1;
	double cost[64] = { 0 };
	int win = (rx1 - rx0) / 2;           /* pairs per row */
	int rows = 0;
	double *L = malloc(sizeof(double) * win), *R = malloc(sizeof(double) * win);
	double energy = 0;

	for (int y = ry0; y < ry1; y++) {
		const uint8_t *row = buf + (size_t)y * STRIDE;
		double ml = 0, mr = 0;
		for (int i = 0; i < win; i++) {
			L[i] = px(row, rx0 + 2 * i) - BLACK;
			R[i] = px(row, rx0 + 2 * i + 1) - BLACK;
			ml += L[i]; mr += R[i];
		}
		if (have_calib) {
			/* factory shading gains, then the row means are matched (what is left is scene and DC) */
			double fy = (y + 0.5) / H;
			ml = mr = 0;
			for (int i = 0; i < win; i++) {
				double fx = (rx0 + 2 * i + 0.5) / W;
				L[i] *= mapat(&gainL[0][0], 13, 17, fx, fy);
				R[i] *= mapat(&gainR[0][0], 13, 17, fx, fy);
				ml += L[i]; mr += R[i];
			}
		}
		ml /= win; mr /= win;
		/* gain match R to L, remove the row mean (shading, DC) */
		double g = (mr > 1.0 && ml > 1.0) ? ml / mr : 1.0;
		double var = 0;
		for (int i = 0; i < win; i++) {
			L[i] -= ml; R[i] = R[i] * g - ml; var += L[i] * L[i];
		}
		energy += var / win;
		for (int s = -S; s <= S; s++) {
			double c = 0;
			for (int i = S; i < win - S; i++)
				c += fabs(L[i] - R[i + s]);
			cost[s + S] += c / (win - 2 * S);
		}
		rows++;
	}
	free(L); free(R);
	int best = 0; double mean = 0;
	for (int i = 0; i < ns; i++) { mean += cost[i]; if (cost[i] < cost[best]) best = i; }
	mean /= ns;
	double p = best - S;
	if (best > 0 && best < ns - 1) {
		double a = cost[best - 1], b = cost[best], c = cost[best + 1];
		double d = a - 2 * b + c;
		if (d > 1e-9) p += 0.5 * (a - c) / d;
	}
	*ph = p;
	*conf = mean > 1e-9 ? 1.0 - cost[best] / mean : 0.0;
	if (energy / (rows ? rows : 1) < 4.0) *conf = 0;   /* flat: no texture over noise */
	*nrows = rows;
}

/* lens codes per unit of phase at the centre of the region, 0 without calibration */
static double dcc_here(void)
{
	return have_calib ? mapat(&dcc[0][0], 6, 8, (rx0 + rx1) / 2.0 / W, (ry0 + ry1) / 2.0 / H) * dcc_scale : 0;
}

int main(int argc, char **argv)
{
	const char *file = NULL, *dev = NULL;
	int frames = 1;

	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--file") && i + 1 < argc) file = argv[++i];
		else if (!strcmp(argv[i], "--dev") && i + 1 < argc) dev = argv[++i];
		else if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--maxshift") && i + 1 < argc) maxshift = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--lens") && i + 1 < argc) lensdev = argv[++i];
		else if (!strcmp(argv[i], "--sweep") && i + 1 < argc) sweep = argv[++i];
		else if (!strcmp(argv[i], "--calib") && i + 1 < argc) calibfile = argv[++i];
		else if (!strcmp(argv[i], "--dcc-scale") && i + 1 < argc) dcc_scale = atof(argv[++i]);
		else if (!strcmp(argv[i], "--dump") && i + 1 < argc) dumpfile = argv[++i];
		else if (!strcmp(argv[i], "--settle") && i + 1 < argc) settle = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--avg") && i + 1 < argc) avgn = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--buf-height") && i + 1 < argc) bufh = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--roi") && i + 4 < argc) {
			rx0 = atoi(argv[++i]); ry0 = atoi(argv[++i]); rx1 = atoi(argv[++i]); ry1 = atoi(argv[++i]);
		}
	}
	if (maxshift > 31) maxshift = 31;
	if (calibfile) {
		if (load_calib(calibfile)) { fprintf(stderr, "bad calibration file %s\n", calibfile); return 2; }
		have_calib = 1;
	}
	if (file) {
		FILE *f = fopen(file, "rb");
		uint8_t *b = malloc((size_t)STRIDE * H);
		if (!f || !b) { perror("open"); return 1; }
		for (int i = 0; i < frames && fread(b, STRIDE, H, f) == H; i++) {
			double p, c; int n;
			phase(b, &p, &c, &n);
			printf("frame %d phase %.3f conf %.3f rows %d dcc %.1f\n", i, p, c, n, dcc_here());
		}
		return 0;
	}
	if (!dev) { fprintf(stderr, "need --file or --dev\n"); return 2; }
	int serve = 0;
	for (int i = 1; i < argc; i++) if (!strcmp(argv[i], "--serve")) serve = 1;
	int fd = open(dev, O_RDWR);
	if (fd < 0) { perror(dev); return 1; }
	struct v4l2_format fmt = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE };
	fmt.fmt.pix_mp.width = W; fmt.fmt.pix_mp.height = bufh < H ? H : bufh;
	fmt.fmt.pix_mp.pixelformat = v4l2_fourcc('p', 'R', 'A', 'A');
	fmt.fmt.pix_mp.num_planes = 1;
	if (ioctl(fd, VIDIOC_S_FMT, &fmt) < 0) { perror("S_FMT"); return 1; }
	struct v4l2_requestbuffers rb = { .count = 4, .type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, .memory = V4L2_MEMORY_MMAP };
	if (ioctl(fd, VIDIOC_REQBUFS, &rb) < 0) { perror("REQBUFS"); return 1; }
	void *m[4]; size_t ml[4];
	for (unsigned i = 0; i < rb.count; i++) {
		struct v4l2_plane pl = { 0 };
		struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .index = i, .length = 1, .m.planes = &pl };
		if (ioctl(fd, VIDIOC_QUERYBUF, &b) < 0) { perror("QUERYBUF"); return 1; }
		ml[i] = pl.length;
		m[i] = mmap(NULL, pl.length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, pl.m.mem_offset);
		if (m[i] == MAP_FAILED) { perror("mmap"); return 1; }
		if (ioctl(fd, VIDIOC_QBUF, &b) < 0) { perror("QBUF"); return 1; }
	}
	int type = rb.type;
	if (ioctl(fd, VIDIOC_STREAMON, &type) < 0) { perror("STREAMON"); return 1; }
	if (serve) {
		/* The camera server keeps this running while the main camera's preview runs: the CSID programs the PD
		 * output only when the image starts, so the node cannot be stopped and started again in between. */
		char line[256]; size_t ll = 0;
		int want = 0, skipn = 0, got = 0; double ps = 0, cs = 0;
		setvbuf(stdout, NULL, _IOLBF, 0);
		printf("ready\n");
		for (;;) {
			struct pollfd pf[2] = { { .fd = fd, .events = POLLIN }, { .fd = 0, .events = POLLIN } };
			if (poll(pf, 2, 2000) < 0) { if (errno == EINTR) continue; break; }
			if (pf[1].revents & (POLLIN | POLLHUP)) {
				ssize_t r = read(0, line + ll, sizeof line - 1 - ll);
				if (r <= 0) break;                       /* the server went away */
				ll += r; line[ll] = 0;
				char *nl;
				while ((nl = strchr(line, '\n'))) {
					*nl = 0;
					int a, b, c, d, k, n;
					if (!strcmp(line, "quit")) goto out;
					if (sscanf(line, "phase %d %d %d %d %d %d", &a, &b, &c, &d, &k, &n) == 6) {
						rx0 = a < 0 ? 0 : a & ~1; ry0 = b < 0 ? 0 : b;
						rx1 = c > W ? W : c & ~1; ry1 = d > H ? H : d;
						if (rx1 - rx0 < 4 * maxshift + 8 || ry1 <= ry0) { printf("error roi\n"); }
						else { want = n < 1 ? 1 : n; skipn = k < 0 ? 0 : k; got = 0; ps = cs = 0; }
					}
					memmove(line, nl + 1, ll - (nl + 1 - line) + 1);
					ll = strlen(line);
				}
				if (ll >= sizeof line - 1) ll = 0;
			}
			if (pf[0].revents & POLLIN) {
				struct v4l2_plane pl = { 0 };
				struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .length = 1, .m.planes = &pl };
				if (ioctl(fd, VIDIOC_DQBUF, &b) < 0) { if (errno == EAGAIN) continue; perror("DQBUF"); break; }
				if (want) {
					if (skipn > 0) skipn--;
					else {
						double p, cf; int nr;
						phase(m[b.index], &p, &cf, &nr);
						ps += p; cs += cf;
						if (++got >= want) { printf("phase %.3f conf %.3f n %d\n", ps / got, cs / got, got); want = 0; }
					}
				}
				ioctl(fd, VIDIOC_QBUF, &b);
			}
		}
	out:
		ioctl(fd, VIDIOC_STREAMOFF, &type);
		return 0;
	}
	if (lensdev && sweep) {
		int lfd = open(lensdev, O_RDWR);
		FILE *df = dumpfile ? fopen(dumpfile, "wb") : NULL;
		char *list = strdup(sweep), *tok, *sp;
		if (lfd < 0) { perror(lensdev); return 1; }
		for (tok = strtok_r(list, ",", &sp); tok; tok = strtok_r(NULL, ",", &sp)) {
			struct v4l2_control c = { .id = V4L2_CID_FOCUS_ABSOLUTE, .value = atoi(tok) };
			double ps = 0, cs = 0, pmin = 1e9, pmax = -1e9; int nn = 0;
			if (ioctl(lfd, VIDIOC_S_CTRL, &c) < 0) perror("focus");
			for (int n = 0; n < settle + avgn;) {
				struct v4l2_plane pl = { 0 };
				struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .length = 1, .m.planes = &pl };
				if (ioctl(fd, VIDIOC_DQBUF, &b) < 0) { perror("DQBUF"); return 1; }
				if (n >= settle) {
					double p, cf; int nr;
					phase(m[b.index], &p, &cf, &nr);
					ps += p; cs += cf; nn++;
					if (p < pmin) pmin = p;
					if (p > pmax) pmax = p;
					if (df && n == settle) fwrite(m[b.index], STRIDE, H, df);
				}
				n++;
				ioctl(fd, VIDIOC_QBUF, &b);
			}
			printf("lens %s phase %.3f conf %.3f spread %.3f\n", tok, ps / nn, cs / nn, pmax - pmin);
			fflush(stdout);
		}
		ioctl(fd, VIDIOC_STREAMOFF, &type);
		return 0;
	}
	int skip = 1;                       /* the first frame after start is empty */
	for (int n = 0; n < frames + skip;) {
		struct v4l2_plane pl = { 0 };
		struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .length = 1, .m.planes = &pl };
		if (ioctl(fd, VIDIOC_DQBUF, &b) < 0) { perror("DQBUF"); break; }
		if (n >= skip) {
			double p, c; int nr;
			phase(m[b.index], &p, &c, &nr);
			printf("frame %d phase %.3f conf %.3f rows %d dcc %.1f\n", n - skip, p, c, nr, dcc_here());
			fflush(stdout);
		}
		n++;
		ioctl(fd, VIDIOC_QBUF, &b);
	}
	ioctl(fd, VIDIOC_STREAMOFF, &type);
	return 0;
}
