// SPDX-License-Identifier: MIT
// zslring: hardware zero shutter lag for the OnePlus 10T main camera (board #107, issue #1058).
//
// While the IFE makes the preview (libcamera's hardware ISP path, msm_csid0 pad 4 -> msm_vfe0_pix), the same CSID
// sends the sensor's raw frames to an RDI (pad 1 -> msm_vfe0_rdi0, /dev/video2). This keeps that node streaming into
// mmap buffers and holds the newest KEEP frames dequeued, so the frames from just before the shutter are already in
// memory: nothing is copied until a photo asks for them. The CSID programs the RDI output only when the image starts,
// so the link and the node's format are set before the preview starts, and this keeps running until the preview stops.
//
//   zslring --dev /dev/videoN [--width 4096 --height 3072] [--bufs 10] [--keep 6]
// stdin, one command per line:
//   "grab N DIR"  write the newest N held frames (oldest first) to DIR/z-SEQ.bin, then
//                 -> "grabbed N SEQ0 SEQ1 T0 T1" (sequence numbers, CLOCK_MONOTONIC seconds of the first and last frame)
//   "status"      -> "status frames F held H fps X"
//   "quit"        stop streaming and exit (also when stdin closes: the server went away)
// stdout: "ready" after the first frame, "error ..." on a failed grab.
#include <errno.h>
#include <fcntl.h>
#include <linux/videodev2.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define MAXB 16

static int fd = -1;
static unsigned nbuf;
static void *mem[MAXB];
static size_t len[MAXB];
/* held frames, oldest first */
static struct { unsigned idx, seq, used; double ts; } held[MAXB];
static unsigned nheld;

static int qbuf(unsigned idx)
{
	struct v4l2_plane pl = { 0 };
	struct v4l2_buffer b = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, .memory = V4L2_MEMORY_MMAP,
				 .index = idx, .length = 1, .m.planes = &pl };
	return ioctl(fd, VIDIOC_QBUF, &b);
}

static int write_all(const char *path, const void *p, size_t n)
{
	int o = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
	if (o < 0)
		return -1;
	/* Copy out of V4L2 uncached DMA mmap in 256 KB cached chunks so glibc's AArch64 NEON
	 * memcpy issues 128-bit coalesced loads instead of kernel copy_from_user byte/scalar reads. */
	static char buf[256 * 1024];
	const char *c = p;
	while (n) {
		size_t chunk = n < sizeof buf ? n : sizeof buf;
		memcpy(buf, c, chunk);
		size_t off = 0;
		while (off < chunk) {
			ssize_t w = write(o, buf + off, chunk - off);
			if (w < 0) {
				if (errno == EINTR)
					continue;
				close(o);
				return -1;
			}
			off += w;
		}
		c += chunk;
		n -= chunk;
	}
	return close(o);
}

static void grab(unsigned n, const char *dir)
{
	if (n > nheld)
		n = nheld;
	if (!n) {
		printf("error no frames\n");
		return;
	}
	unsigned first = nheld - n;
	char path[600];
	for (unsigned i = first; i < nheld; i++) {
		snprintf(path, sizeof path, "%s/z-%06u.bin", dir, held[i].seq);
		if (write_all(path, mem[held[i].idx], held[i].used) < 0) {
			printf("error write %s: %s\n", path, strerror(errno));
			return;
		}
	}
	printf("grabbed %u %u %u %.6f %.6f\n", n, held[first].seq, held[nheld - 1].seq, held[first].ts,
	       held[nheld - 1].ts);
}

int main(int argc, char **argv)
{
	const char *dev = NULL;
	unsigned w = 4096, h = 3072, keep = 6;
	nbuf = 10;
	for (int i = 1; i + 1 < argc; i += 2) {
		if (!strcmp(argv[i], "--dev")) dev = argv[i + 1];
		else if (!strcmp(argv[i], "--width")) w = atoi(argv[i + 1]);
		else if (!strcmp(argv[i], "--height")) h = atoi(argv[i + 1]);
		else if (!strcmp(argv[i], "--bufs")) nbuf = atoi(argv[i + 1]);
		else if (!strcmp(argv[i], "--keep")) keep = atoi(argv[i + 1]);
		else { fprintf(stderr, "unknown option %s\n", argv[i]); return 2; }
	}
	if (!dev || nbuf > MAXB || nbuf < 4 || keep < 1 || keep > nbuf - 3) {
		fprintf(stderr, "usage: zslring --dev /dev/videoN [--width W --height H] [--bufs 4..%d] [--keep 1..bufs-3]\n",
			MAXB);
		return 2;
	}
	fd = open(dev, O_RDWR | O_NONBLOCK);
	if (fd < 0) { perror(dev); return 1; }
	struct v4l2_format fmt = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE };
	fmt.fmt.pix_mp.width = w;
	fmt.fmt.pix_mp.height = h;
	fmt.fmt.pix_mp.pixelformat = v4l2_fourcc('p', 'R', 'A', 'A');
	fmt.fmt.pix_mp.num_planes = 1;
	if (ioctl(fd, VIDIOC_S_FMT, &fmt) < 0) { perror("S_FMT"); return 1; }
	struct v4l2_requestbuffers rb = { .count = nbuf, .type = fmt.type, .memory = V4L2_MEMORY_MMAP };
	if (ioctl(fd, VIDIOC_REQBUFS, &rb) < 0) { perror("REQBUFS"); return 1; }
	if (rb.count < 4) { fprintf(stderr, "only %u buffers\n", rb.count); return 1; }
	nbuf = rb.count;
	if (keep > nbuf - 3) keep = nbuf - 3;
	for (unsigned i = 0; i < nbuf; i++) {
		struct v4l2_plane pl = { 0 };
		struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .index = i, .length = 1,
					 .m.planes = &pl };
		if (ioctl(fd, VIDIOC_QUERYBUF, &b) < 0) { perror("QUERYBUF"); return 1; }
		len[i] = pl.length;
		mem[i] = mmap(NULL, pl.length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, pl.m.mem_offset);
		if (mem[i] == MAP_FAILED) { perror("mmap"); return 1; }
		if (qbuf(i) < 0) { perror("QBUF"); return 1; }
	}
	int type = rb.type;
	if (ioctl(fd, VIDIOC_STREAMON, &type) < 0) { perror("STREAMON"); return 1; }
	setvbuf(stdout, NULL, _IOLBF, 0);

	char line[1024];
	size_t ll = 0;
	unsigned frames = 0;
	int ready = 0;
	struct timespec t0;
	clock_gettime(CLOCK_MONOTONIC, &t0);
	for (;;) {
		struct pollfd pf[2] = { { .fd = fd, .events = POLLIN }, { .fd = 0, .events = POLLIN } };
		if (poll(pf, 2, 3000) < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (pf[1].revents & (POLLIN | POLLHUP)) {
			ssize_t r = read(0, line + ll, sizeof line - 1 - ll);
			if (r <= 0) break;
			ll += r;
			line[ll] = 0;
			char *nl;
			while ((nl = strchr(line, '\n'))) {
				*nl = 0;
				unsigned n;
				char dir[512];
				if (!strcmp(line, "quit")) goto out;
				if (sscanf(line, "grab %u %511s", &n, dir) == 2) grab(n, dir);
				else if (!strcmp(line, "status")) {
					struct timespec t;
					clock_gettime(CLOCK_MONOTONIC, &t);
					double s = (t.tv_sec - t0.tv_sec) + (t.tv_nsec - t0.tv_nsec) / 1e9;
					printf("status frames %u held %u fps %.2f\n", frames, nheld, s > 0 ? frames / s : 0);
				}
				memmove(line, nl + 1, ll - (nl + 1 - line) + 1);
				ll = strlen(line);
			}
			if (ll >= sizeof line - 1) ll = 0;
		}
		if (pf[0].revents & POLLIN) {
			struct v4l2_plane pl = { 0 };
			struct v4l2_buffer b = { .type = rb.type, .memory = V4L2_MEMORY_MMAP, .length = 1, .m.planes = &pl };
			if (ioctl(fd, VIDIOC_DQBUF, &b) < 0) {
				if (errno == EAGAIN) continue;
				perror("DQBUF");
				break;
			}
			frames++;
			if (b.flags & V4L2_BUF_FLAG_ERROR) {   /* a broken frame is not kept */
				qbuf(b.index);
				continue;
			}
			if (nheld == keep) {                     /* give the oldest back to the hardware */
				qbuf(held[0].idx);
				memmove(held, held + 1, (keep - 1) * sizeof held[0]);
				nheld--;
			}
			held[nheld].idx = b.index;
			held[nheld].seq = b.sequence;
			held[nheld].used = pl.bytesused ? pl.bytesused : len[b.index];
			held[nheld].ts = b.timestamp.tv_sec + b.timestamp.tv_usec / 1e6;
			nheld++;
			if (!ready) { printf("ready\n"); ready = 1; }
		}
	}
out:
	ioctl(fd, VIDIOC_STREAMOFF, &type);
	return 0;
}
