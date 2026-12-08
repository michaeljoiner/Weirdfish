// SPDX-License-Identifier: MIT
/* fpjv-backend: the root backend behind fpjvd for the JIIOV JV0301 (uff_jv) on the OnePlus 10T.
 *
 * Written for this port; it contains no OnePlus or JIIOV code. The trusted app it talks to (uff_jv, uff_spi) is
 * copied from each phone's own odm partition at first boot (tools/firmware/install-firmware). Contract: phone-seed/docs/FINGERPRINT-BACKEND.md (stdin: one command per line; stdout: one JSON
 * object per line; stderr: free-form log, never template or calibration data).
 *
 * Built from fpjv.c (load order, config, INIT, the file listener in fpfs.h), plus:
 *   - sensor power (fingerprint-power state file) and reset (TLMM gpio41, GPIO v2 uapi), stock timings;
 *   - persist mounted read-only (block device set ro, ext4 ro,noload) at /run/persist-ro, unmounted on close;
 *   - SET_ACTIVE_GROUP with a template path that the listener maps under /var/lib/fp-jv;
 *   - enroll and verify in the order of the stock HAL and phonewave's uff-service-worker.c.
 * The calibration import (5,21) is never sent; open fails if INIT reports cali_state 0.
 * SET_HMACKEY (2,2020) is never sent (it needs a keymaster64 inter-app blob). The enroll token is built here:
 * version 0, the TA's own challenge, user id = group, type password, and an HMAC that matches a TA with no key
 * installed (FPJV_HMAC=zero|empty|auto, default auto: zero first, then HMAC-SHA256 with an empty key).
 *
 * Build: rootfs/build-rootfs.sh builds it into every image, against Qualcomm's quic-teec (commit 736419e, its
 * tests/common.c) and QCBOR v1.6; see fingerprint/fpjv-backend/README.md for a build by hand.
 *
 * Environment: FPJV_TA_DIR (default /usr/local/lib/fpjv/ta, then /var/tmp/fpbuild/ta), FPJV_HMAC, FPJV_DEBUG=1
 * (TA log tail on every command, hex-looking lines dropped).
 */
#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <linux/gpio.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <openssl/evp.h>
#include <openssl/hmac.h>

#include "tests_private.h"
#include "../libqcomtee/src/linux/tee.h"

#define MO_MIN		4096
#define MAX_PRINTS	5		/* ENUMERATE has room for 5 ids (0x84..0x98) */
#define DEF_STAGES	20		/* uff_jv asks for 20 (remain=20, 2026-11-04); the TA's own count replaces it at the first good touch */
#define STATE_FILE	"/sys/devices/platform/fingerprint-power/state"
#define RESET_LINE	41
#define TLMM_LABEL	"f100000.pinctrl"
#define TPL_PATH	"/data/vendor_de/0/fpdata"	/* stock-style; the listener puts it under /var/lib/fp-jv */

static double t0;
static double now(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec / 1e9;
}
#define LOG(fmt, ...) do { fprintf(stderr, "[%7.3f] " fmt "\n", now() - t0, ##__VA_ARGS__); fflush(stderr); } while (0)

static int debug;
static FILE *evout;	/* the event stream: the original stdout; fd 1 itself is pointed at stderr */

/* ---- stdout events ---- */
static void cleanup_and_exit(int code);
static void emit(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	char line[512];
	vsnprintf(line, sizeof(line), fmt, ap);
	va_end(ap);
	LOG("> %s", line);		/* events carry ids and result words only */
	fputs(line, evout);
	fputc('\n', evout);
	if (fflush(evout) || ferror(evout)) {
		LOG("stdout is gone, closing");
		cleanup_and_exit(0);
	}
}

/* ---- root object with a supplicant thread (from fpjv.c, callbacks logged only in debug) ---- */
struct supplicant { pthread_t thread; struct qcomtee_object *root; };

static int tee_call(int fd, unsigned long op, ...)
{
	va_list ap;
	va_start(ap, op);
	struct tee_ioctl_buf_data *bd = va_arg(ap, void *);
	va_end(ap);
	pthread_setcanceltype(PTHREAD_CANCEL_ASYNCHRONOUS, NULL);
	int ret = ioctl(fd, op, bd);
	pthread_setcanceltype(PTHREAD_CANCEL_DEFERRED, NULL);
	if (ret < 0 && !(op == TEE_IOC_OBJECT_INVOKE && errno == EINVAL))
		LOG("ioctl 0x%lx failed: %s", op, strerror(errno));
	return ret;
}

static void *sup_worker(void *arg)
{
	struct supplicant *sup = arg;
	while (1) {
		pthread_testcancel();
		if (qcomtee_object_process_one(sup->root))
			break;
	}
	return NULL;
}

static void sup_release(void *arg)
{
	struct supplicant *sup = arg;
	if (sup->thread) {
		pthread_cancel(sup->thread);
		pthread_join(sup->thread, NULL);
	}
	free(sup);
}

static struct qcomtee_object *get_root(void)
{
	struct supplicant *sup = calloc(1, sizeof(*sup));
	struct qcomtee_object *root = qcomtee_object_root_init(DEV_TEE, (void *)tee_call, sup_release, sup);
	if (root == QCOMTEE_OBJECT_NULL) {
		free(sup);
		return root;
	}
	sup->root = root;
	pthread_create(&sup->thread, NULL, sup_worker, sup);
	return root;
}

/* ---- image: flat ELF, .b00 at 0, every other .bNN at its p_offset ---- */
static char *read_all(const char *path, size_t *len)
{
	FILE *f = fopen(path, "rb");
	if (!f) {
		LOG("open %s: %s", path, strerror(errno));
		return NULL;
	}
	fseek(f, 0, SEEK_END);
	long n = ftell(f);
	fseek(f, 0, SEEK_SET);
	char *b = malloc(n ? n : 1);
	if (fread(b, 1, n, f) != (size_t)n) {
		fclose(f);
		free(b);
		return NULL;
	}
	fclose(f);
	*len = n;
	return b;
}

static char *build_image_flat(const char *dir, const char *name, size_t *out_len)
{
	char path[512];
	size_t l0;
	snprintf(path, sizeof(path), "%s/%s.b00", dir, name);
	char *b00 = read_all(path, &l0);
	if (!b00)
		return NULL;
	if (l0 < sizeof(Elf64_Ehdr) || memcmp(b00, ELFMAG, SELFMAG) || b00[EI_CLASS] != ELFCLASS64) {
		free(b00);
		return NULL;
	}
	Elf64_Ehdr *eh = (Elf64_Ehdr *)b00;
	int phnum = eh->e_phnum;
	Elf64_Phdr *ph = (Elf64_Phdr *)(b00 + eh->e_phoff);
	if (phnum > 64 || eh->e_phoff + phnum * sizeof(Elf64_Phdr) > l0) {
		free(b00);
		return NULL;
	}
	char *seg[64] = { 0 };
	size_t sl[64] = { 0 };
	for (int i = 1; i < phnum; i++) {
		snprintf(path, sizeof(path), "%s/%s.b%02d", dir, name, i);
		seg[i] = read_all(path, &sl[i]);
		if (!seg[i])
			return NULL;
	}
	size_t total = ph[phnum - 1].p_offset + sl[phnum - 1];
	char *img = calloc(1, total);
	memcpy(img, b00, l0);
	for (int i = 1; i < phnum; i++) {
		if (ph[i].p_offset + sl[i] > total) {
			free(img);
			return NULL;
		}
		memcpy(img + ph[i].p_offset, seg[i], sl[i]);
		free(seg[i]);
	}
	free(b00);
	*out_len = total;
	return img;
}

#include "fpfs.h"
#include "gpfs.h"

/* ---- compat loader ---- */
static struct qcomtee_object *load_buffer(struct qcomtee_object *ldr, const char *dir, const char *name)
{
	size_t len;
	char *img = build_image_flat(dir, name, &len);
	if (!img)
		return QCOMTEE_OBJECT_NULL;
	struct qcomtee_param p[4];
	qcomtee_result_t res = 0;
	char dist[64] = { 0 };
	p[0].attr = QCOMTEE_UBUF_INPUT;  p[0].ubuf.addr = img; p[0].ubuf.size = len;
	p[1].attr = QCOMTEE_UBUF_INPUT;  p[1].ubuf.addr = (void *)name; p[1].ubuf.size = strlen(name);
	p[2].attr = QCOMTEE_UBUF_OUTPUT; p[2].ubuf.addr = dist; p[2].ubuf.size = sizeof(dist);
	p[3].attr = QCOMTEE_OBJREF_OUTPUT; p[3].object = QCOMTEE_OBJECT_NULL;
	int ret = qcomtee_object_invoke(ldr, 1, p, 4, &res);
	free(img);
	LOG("loadFromBuffer %s (%zu bytes): ret %d result %d", name, len, ret, res);
	return (ret || res) ? QCOMTEE_OBJECT_NULL : p[3].object;
}

static struct qcomtee_object *load_region(struct qcomtee_object *ldr, struct qcomtee_object *root,
					  const char *dir, const char *name)
{
	size_t len;
	char *img = build_image_flat(dir, name, &len);
	if (!img)
		return QCOMTEE_OBJECT_NULL;
	struct qcomtee_object *mo;
	if (qcomtee_memory_object_alloc(len, root, &mo)) {
		LOG("memory object of %zu bytes: %s", len, strerror(errno));
		free(img);
		return QCOMTEE_OBJECT_NULL;
	}
	memcpy(qcomtee_memory_object_addr(mo), img, len);
	free(img);
	struct qcomtee_param p[3];
	qcomtee_result_t res = 0;
	p[0].attr = QCOMTEE_UBUF_INPUT;  p[0].ubuf.addr = (void *)name; p[0].ubuf.size = strlen(name);
	p[1].attr = QCOMTEE_OBJREF_INPUT; p[1].object = mo;
	p[2].attr = QCOMTEE_OBJREF_OUTPUT; p[2].object = QCOMTEE_OBJECT_NULL;
	double t1 = now();
	int ret = qcomtee_object_invoke(ldr, 0, p, 3, &res);
	LOG("loadFromRegion %s (%zu bytes): ret %d result %d, %.3f s", name, len, ret, res, now() - t1);
	qcomtee_memory_object_release(mo);
	return (ret || res) ? QCOMTEE_OBJECT_NULL : p[2].object;
}

/* ---- one TA command ---- */
struct ta {
	struct qcomtee_object *app, *root;
	int32_t extra_len;
};

static uint32_t rd32(const uint8_t *b, size_t off) { uint32_t v; memcpy(&v, b + off, 4); return v; }
static uint64_t rd64(const uint8_t *b, size_t off) { uint64_t v; memcpy(&v, b + off, 8); return v; }
static void wr32(uint8_t *b, size_t off, uint32_t v) { memcpy(b + off, &v, 4); }
static void wr64(uint8_t *b, size_t off, uint64_t v) { memcpy(b + off, &v, 8); }
static void wr16(uint8_t *b, size_t off, uint16_t v) { memcpy(b + off, &v, 2); }

static void print_talog(const uint8_t *tail, size_t n)
{
	size_t i = 0, shown = 0;
	while (i < n && tail[i] && shown < 60) {
		size_t j = i;
		while (j < n && tail[j] && tail[j] != '\n')
			j++;
		size_t len = j - i, hex = 0;
		for (size_t k = i; k < j; k++)
			if ((tail[k] >= '0' && tail[k] <= '9') || (tail[k] >= 'a' && tail[k] <= 'f') || tail[k] == ' ')
				hex++;
		if (len && (hex * 10 < len * 7 || len < 24)) {
			fprintf(stderr, "    talog| %.*s\n", (int)(len > 220 ? 220 : len), tail + i);
			shown++;
		}
		i = j + 1;
	}
	fflush(stderr);
}

static uint8_t *new_pkt(struct ta *ta, int32_t module, int32_t cmd, uint32_t cmd_len)
{
	uint8_t *p = calloc(1, cmd_len + (ta->extra_len > 0 ? ta->extra_len : 0) + 8);
	wr32(p, 0, module);
	wr32(p, 4, cmd);
	return p;
}

/* Returns 0 (status and result 0), a positive TA error code, or -1 (the call itself failed). */
static int ta_send(struct ta *ta, uint8_t *pkt, uint32_t cmd_len)
{
	int32_t module = rd32(pkt, 0), cmd = rd32(pkt, 4);
	int32_t extra = ta->extra_len > 0 ? ta->extra_len : 0;
	uint32_t total = cmd_len + extra;
	size_t mo_len = (total + 4095) & ~4095u;
	if (mo_len < MO_MIN)
		mo_len = MO_MIN;
	struct qcomtee_object *mo;
	if (qcomtee_memory_object_alloc(mo_len, ta->root, &mo)) {
		LOG("memory object alloc (%zu bytes) failed: %s", mo_len, strerror(errno));
		return -1;
	}
	uint8_t *buf = qcomtee_memory_object_addr(mo);
	memset(buf, 0, mo_len);
	memcpy(buf, pkt, cmd_len);
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	uint64_t ca_time = (uint64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
	memcpy(buf + 0x10, &ca_time, 8);
	wr32(buf, 0x18, cmd_len);
	wr32(buf, 0x1c, extra);

	uint8_t req[64] = { 0 }, rsp[64] = { 0 }, req_out[64] = { 0 }, rsp_out[64] = { 0 };
	wr32(req, 0, total);
	uint32_t offsets[4] = { 4, 0, 0, 0 };
	uint32_t is64 = 1;
	struct qcomtee_param p[10];
	qcomtee_result_t res = 0;
	p[0].attr = QCOMTEE_UBUF_INPUT;  p[0].ubuf.addr = req;     p[0].ubuf.size = sizeof(req);
	p[1].attr = QCOMTEE_UBUF_INPUT;  p[1].ubuf.addr = rsp;     p[1].ubuf.size = sizeof(rsp);
	p[2].attr = QCOMTEE_UBUF_INPUT;  p[2].ubuf.addr = offsets; p[2].ubuf.size = sizeof(offsets);
	p[3].attr = QCOMTEE_UBUF_INPUT;  p[3].ubuf.addr = &is64;   p[3].ubuf.size = sizeof(is64);
	p[4].attr = QCOMTEE_UBUF_OUTPUT; p[4].ubuf.addr = req_out; p[4].ubuf.size = sizeof(req_out);
	p[5].attr = QCOMTEE_UBUF_OUTPUT; p[5].ubuf.addr = rsp_out; p[5].ubuf.size = sizeof(rsp_out);
	p[6].attr = QCOMTEE_OBJREF_INPUT; p[6].object = mo;
	for (int i = 7; i < 10; i++) {
		p[i].attr = QCOMTEE_OBJREF_INPUT;
		p[i].object = QCOMTEE_OBJECT_NULL;
	}
	double t1 = now();
	int ret = qcomtee_object_invoke(ta->app, 0, p, 10, &res);
	int rc = -1;
	if (!ret && !res) {
		memcpy(pkt, buf, cmd_len);
		int32_t st = (int32_t)rd32(req_out, 0x10), pr = (int32_t)rd32(buf, 0x08);
		rc = st ? st : pr;
		if (rc < 0)
			rc = rc == -1 ? 1 : -rc;	/* keep -1 for transport errors */
		LOG("cmd (%d,%d) 0x%x: %.0f ms, status %d result %d", module, cmd, cmd_len, (now() - t1) * 1000, st, pr);
		if (extra && (debug || st || pr))
			print_talog(buf + cmd_len, extra);
	} else {
		LOG("cmd (%d,%d): invoke ret %d result %d", module, cmd, ret, res);
	}
	explicit_bzero(buf, mo_len);
	qcomtee_memory_object_release(mo);
	return rc;
}

/* sends a zeroed command of len bytes; returns ta_send's code */
static int ta_simple(struct ta *ta, int32_t cmd, uint32_t len)
{
	uint8_t *p = new_pkt(ta, 2, cmd, len);
	int rc = ta_send(ta, p, len);
	free(p);
	return rc;
}

/* ---- hardware: reset line, supply, persist ---- */
static int gpio_fd = -1, powered, persist_mounted;

static int reset_set(int v)
{
	struct gpio_v2_line_values lv = { .bits = v ? 1 : 0, .mask = 1 };
	return gpio_fd < 0 ? -1 : ioctl(gpio_fd, GPIO_V2_LINE_SET_VALUES_IOCTL, &lv);
}

static int gpio_open(void)
{
	if (gpio_fd >= 0)
		return 0;
	for (int i = 0; i < 16; i++) {
		char dev[32];
		snprintf(dev, sizeof(dev), "/dev/gpiochip%d", i);
		int fd = open(dev, O_RDWR | O_CLOEXEC);
		if (fd < 0)
			continue;
		struct gpiochip_info ci = { 0 };
		if (ioctl(fd, GPIO_GET_CHIPINFO_IOCTL, &ci) || strcmp(ci.label, TLMM_LABEL)) {
			close(fd);
			continue;
		}
		struct gpio_v2_line_request rq = { 0 };
		rq.offsets[0] = RESET_LINE;
		rq.num_lines = 1;
		strcpy(rq.consumer, "fpjv-reset");
		rq.config.flags = GPIO_V2_LINE_FLAG_OUTPUT;
		rq.config.num_attrs = 1;
		rq.config.attrs[0].attr.id = GPIO_V2_LINE_ATTR_ID_OUTPUT_VALUES;
		rq.config.attrs[0].attr.values = 0;
		rq.config.attrs[0].mask = 1;
		int r = ioctl(fd, GPIO_V2_GET_LINE_IOCTL, &rq);
		close(fd);
		if (r) {
			LOG("reset line request: %s", strerror(errno));
			return -1;
		}
		gpio_fd = rq.fd;
		return 0;
	}
	LOG("no %s gpiochip", TLMM_LABEL);
	return -1;
}

static int write_state(const char *s)
{
	int fd = open(STATE_FILE, O_WRONLY | O_CLOEXEC);
	if (fd < 0)
		return -1;
	int r = write(fd, s, strlen(s)) == (ssize_t)strlen(s) ? 0 : -1;
	close(fd);
	return r;
}

static int read_state(char *out, size_t n)
{
	int fd = open(STATE_FILE, O_RDONLY | O_CLOEXEC);
	if (fd < 0)
		return -1;
	ssize_t r = read(fd, out, n - 1);
	close(fd);
	if (r <= 0)
		return -1;
	out[r] = 0;
	out[strcspn(out, "\n")] = 0;
	return 0;
}

static int sensor_on(void)
{
	char st[32];
	if (read_state(st, sizeof(st)) || strcmp(st, "disabled")) {
		LOG("supply state is '%s', not touching it", st);
		return -1;
	}
	if (gpio_open() || reset_set(0))
		return -1;
	if (write_state("enabled"))
		return -1;
	powered = 1;
	usleep(30000);
	reset_set(1);
	usleep(10000);
	LOG("sensor powered and out of reset");
	return 0;
}

static void sensor_off(void)
{
	if (gpio_fd >= 0)
		reset_set(0);
	if (powered) {
		write_state("disabled");
		usleep(30000);
		powered = 0;
		LOG("sensor off, reset low");
	}
	if (gpio_fd >= 0) {
		close(gpio_fd);
		gpio_fd = -1;
	}
}

static int persist_is_mounted_ro(void)
{
	FILE *f = fopen("/proc/mounts", "r");
	char line[512];
	int found = 0;
	if (!f)
		return -1;
	while (fgets(line, sizeof(line), f)) {
		char dev[128], mnt[128], type[32], opts[256];
		if (sscanf(line, "%127s %127s %31s %255s", dev, mnt, type, opts) == 4 && !strcmp(mnt, PERSIST_MNT))
			found = !strncmp(opts, "ro", 2) && (opts[2] == ',' || !opts[2]) ? 1 : -1;
	}
	fclose(f);
	return found;
}

static int persist_mount(void)
{
	int m = persist_is_mounted_ro();
	if (m == 1)
		return 0;		/* left from an earlier run, read-only: reuse, do not unmount at close */
	if (m == -1) {
		LOG(PERSIST_MNT " is mounted read-write: refusing");
		return -1;
	}
	char dev[256];
	if (!realpath("/dev/disk/by-partlabel/persist", dev)) {
		LOG("persist partition: %s", strerror(errno));
		return -1;
	}
	int fd = open(dev, O_RDONLY | O_CLOEXEC);
	int ro = 1;
	if (fd < 0 || ioctl(fd, BLKROSET, &ro)) {
		LOG("set %s read-only: %s", dev, strerror(errno));
		if (fd >= 0)
			close(fd);
		return -1;
	}
	close(fd);
	mkdir(PERSIST_MNT, 0700);
	chmod(PERSIST_MNT, 0700);
	if (mount(dev, PERSIST_MNT, "ext4", MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, "noload")) {
		LOG("mount persist read-only: %s", strerror(errno));
		return -1;
	}
	persist_mounted = 1;
	LOG("persist mounted ro,noload at " PERSIST_MNT);
	return 0;
}

static void persist_umount(void)
{
	if (persist_mounted && !umount2(PERSIST_MNT, 0)) {
		rmdir(PERSIST_MNT);
		persist_mounted = 0;
		LOG("persist unmounted");
	}
}

/* ---- session ---- */
enum op { OP_NONE, OP_ENROLL, OP_VERIFY };
static struct {
	struct qcomtee_object *root, *env, *ldr, *app;
	struct fs_reg fsr, gpr;
	int fs_on, gp_on;
	struct ta ta;
	uint32_t group;
	int open;
	enum op op;
	int waiting;		/* need-finger sent, no finger yet */
	int stage, stages, fails;
	uint32_t ids[MAX_PRINTS];
	int nids;
	double finger_at;	/* when `finger` arrived */
	uint16_t tx, ty;	/* touch point of this finger, panel pixels (the TA logs it as tp_info); 0,0 = unknown */
} S;

static void session_release(void)
{
	if (S.app) {
		qcomtee_object_refs_dec(S.app);
		S.app = NULL;
		LOG("uff_jv released");
	}
	if (S.fs_on) {
		fs_unregister(&S.fsr);
		S.fs_on = 0;
	}
	if (S.gp_on) {
		gp_unregister(&S.gpr);
		S.gp_on = 0;
	}
	if (S.ldr) { qcomtee_object_refs_dec(S.ldr); S.ldr = NULL; }
	if (S.env) { qcomtee_object_refs_dec(S.env); S.env = NULL; }
	if (S.root) { qcomtee_object_refs_dec(S.root); S.root = NULL; }
	S.open = 0;
	sensor_off();
	persist_umount();
}

static void op_end(void);
static void cleanup_and_exit(int code)
{
	static int busy;
	if (busy)
		_exit(code);
	busy = 1;
	if (S.op != OP_NONE)
		op_end();
	session_release();
	LOG("exit %d", code);
	exit(code);
}

/* a crash must not leave the supply on: async-signal-safe writes only */
static void crash_handler(int sig)
{
	int fd = open(STATE_FILE, O_WRONLY);
	if (fd >= 0) {
		if (write(fd, "disabled", 8) < 0) { /* nothing more to do */ }
		close(fd);
	}
	if (gpio_fd >= 0) {
		struct gpio_v2_line_values lv = { .bits = 0, .mask = 1 };
		ioctl(gpio_fd, GPIO_V2_LINE_SET_VALUES_IOCTL, &lv);
	}
	signal(sig, SIG_DFL);
	raise(sig);
}

static const char *ta_dir(void)
{
	const char *d = getenv("FPJV_TA_DIR");
	if (d)
		return d;
	if (!access("/usr/local/lib/fpjv/ta/uff_jv.b00", R_OK))
		return "/usr/local/lib/fpjv/ta";
	return "/var/tmp/fpbuild/ta";
}

static int spi_query(char sensor[32])
{
	struct qcomtee_object *app = load_buffer(S.ldr, ta_dir(), "uff_spi");
	if (app == QCOMTEE_OBJECT_NULL)
		return -1;
	struct ta ta = { app, S.root, 0 };
	uint8_t *pkt = new_pkt(&ta, 0, -1, 0x198);
	int rc = ta_send(&ta, pkt, 0x198);
	if (rc == 0 && rd32(pkt, 0xbc) >= 1) {
		memcpy(sensor, pkt + 0xd8, 32);
		sensor[31] = 0;
		LOG("uff_spi: sensor \"%s\", ta index %d", sensor, (int32_t)rd32(pkt, 0xc0));
	}
	free(pkt);
	qcomtee_object_refs_dec(app);
	usleep(100000);
	return rc;
}

static void project_name(char *out, size_t n)
{
	FILE *f = fopen("/proc/cmdline", "r");
	char line[4096];
	snprintf(out, n, "21842");
	if (!f)
		return;
	if (fgets(line, sizeof(line), f)) {
		char *p = strstr(line, "oplusboot.prjname=");
		if (p) {
			p += strlen("oplusboot.prjname=");
			size_t i = 0;
			while (p[i] && p[i] != ' ' && p[i] != '\n' && i + 1 < n) {
				out[i] = p[i];
				i++;
			}
			out[i] = 0;
		}
	}
	fclose(f);
}

static const struct { uint32_t key, len; } sysq[] = {
	{ 10, 32 }, { 3, 4 }, { 0x2c, 256 }, { 0x28, 4 }, { 0x29, 4 }, { 0x2a, 4 }, { 10, 32 }, { 11, 32 },
	{ 12, 32 }, { 13, 32 }, { 14, 32 }, { 15, 32 }, { 16, 32 }, { 17, 32 }, { 0x14, 4 }, { 0x15, 4 },
	{ 0x16, 4 }, { 0x17, 4 }, { 0x18, 1 }, { 0x1f, 32 }, { 0x30, 128 }, { 0x20, 32 }, { 0x2d, 128 },
	{ 0x2e, 128 }, { 0x2f, 128 }, { 0x31, 4 },
};

static int ta_config(const char *sensor)
{
	char project[32];
	project_name(project, sizeof(project));
	uint8_t *pkt = new_pkt(&S.ta, 2, 2100, 0xb0);
	strncpy((char *)pkt + 0x30, project, 31);
	strncpy((char *)pkt + 0x50, "BOE", 31);
	strncpy((char *)pkt + 0x70, sensor, 31);
	strncpy((char *)pkt + 0x90, "unlocked", 31);
	int rc = ta_send(&S.ta, pkt, 0xb0);
	free(pkt);
	if (rc)
		return rc;
	for (size_t i = 0; i < sizeof(sysq) / sizeof(sysq[0]); i++) {
		pkt = new_pkt(&S.ta, 2, 2101, 0x240);
		wr32(pkt, 0x30, sysq[i].key);
		wr32(pkt, 0x238, sysq[i].len);
		rc = ta_send(&S.ta, pkt, 0x240);
		if (rc == 0 && sysq[i].key == 0x31) {
			int32_t v = (int32_t)rd32(pkt, 0x38);
			S.ta.extra_len = (v < 0 || v > (4 << 20)) ? 0 : v;
		}
		free(pkt);
		if (rc == -1)
			return rc;
	}
	return 0;
}

static int ta_list(void)
{
	uint8_t *p = new_pkt(&S.ta, 2, 2018, 0x98);
	int rc = ta_send(&S.ta, p, 0x98);
	if (rc == 0) {
		uint32_t n = rd32(p, 0x80);
		if (n > MAX_PRINTS) {
			LOG("enumerate says %u prints, more than fits", n);
			rc = 1;
		} else {
			S.nids = n;
			for (uint32_t i = 0; i < n; i++)
				S.ids[i] = rd32(p, 0x84 + 4 * i);
		}
	}
	free(p);
	return rc;
}

static void emit_ids(void)
{
	char b[128] = "";
	for (int i = 0; i < S.nids; i++)
		snprintf(b + strlen(b), sizeof(b) - strlen(b), "%s%u", i ? "," : "", S.ids[i]);
	emit("{\"ev\":\"list\",\"ids\":[%s]}", b);
}

static int have_id(uint32_t id)
{
	for (int i = 0; i < S.nids; i++)
		if (S.ids[i] == id)
			return 1;
	return 0;
}

static void ready_fail(const char *why)
{
	LOG("open failed: %s", why);
	emit("{\"ev\":\"ready\",\"ok\":false,\"error\":\"%s\"}", why);
	session_release();
}

static void do_open(const char *arg)
{
	char *end;
	errno = 0;
	unsigned long g = strtoul(arg, &end, 10);
	if (errno || *end || g > 0x7fffffff) {
		emit("{\"ev\":\"ready\",\"ok\":false,\"error\":\"bad group\"}");
		return;
	}
	if (S.open) {
		emit("{\"ev\":\"ready\",\"ok\":%s,\"stages\":%d,\"max\":%d}", S.group == g ? "true" : "false",
		     S.stages, MAX_PRINTS);
		return;
	}
	S.group = g;
	S.stages = DEF_STAGES;
	if (persist_mount())
		return ready_fail("persist could not be mounted read-only");
	if (sensor_on())
		return ready_fail("the sensor did not power up");
	S.root = get_root();
	if (S.root == QCOMTEE_OBJECT_NULL)
		return ready_fail("no QTEE root object");
	S.env = test_get_client_env_object(S.root);
	if (S.env == QCOMTEE_OBJECT_NULL)
		return ready_fail("no QTEE client environment");
	S.ldr = test_get_service_object(S.env, 122);
	if (S.ldr == QCOMTEE_OBJECT_NULL)
		return ready_fail("no QSEECOM compat loader");
	if (fs_register(S.env, S.root, &S.fsr))
		return ready_fail("file listener registration failed");
	S.fs_on = 1;
	if (gp_register(S.env, S.root, &S.gpr))
		return ready_fail("GP file listener registration failed");
	S.gp_on = 1;
	char sensor[32] = "G_OPTICAL_JV0301";
	if (spi_query(sensor))
		return ready_fail("uff_spi sensor query failed");
	S.app = load_region(S.ldr, S.root, ta_dir(), "uff_jv");
	if (S.app == QCOMTEE_OBJECT_NULL)
		return ready_fail("uff_jv did not load");
	S.ta = (struct ta){ S.app, S.root, 0 };
	if (ta_config(sensor))
		return ready_fail("TA config failed");
	uint8_t *p = new_pkt(&S.ta, 2, 2000, 0x1c0);
	int rc = ta_send(&S.ta, p, 0x1c0);
	int32_t cali = (int32_t)rd32(p, 0xdc);
	free(p);
	if (rc)
		return ready_fail("TA init failed");
	LOG("INIT ok, cali_state %d", cali);
	if (cali == 0)
		return ready_fail("no factory calibration loaded (cali_state 0); import is not allowed");
	/* template directory: the TA writes it through the listener, which maps it under /var/lib/fp-jv */
	char dir[256];
	snprintf(dir, sizeof(dir), PRIV_DIR "%s/", TPL_PATH);
	mkdirp(dir);
	p = new_pkt(&S.ta, 2, 2002, 0x100);
	wr32(p, 0x30, S.group);
	strncpy((char *)p + 0x34, TPL_PATH, 127);
	rc = ta_send(&S.ta, p, 0x100);
	free(p);
	if (rc)
		return ready_fail("set active group failed");
	if (ta_list())
		return ready_fail("enumerate failed");
	S.open = 1;
	LOG("open: group %u, %d prints", S.group, S.nids);
	emit("{\"ev\":\"ready\",\"ok\":true,\"stages\":%d,\"max\":%d}", S.stages, MAX_PRINTS);
}

/* ---- enroll and verify ---- */
static void need_finger(void)
{
	S.waiting = 1;
	emit("{\"ev\":\"need-finger\"}");
}

/* ends the running operation in the TA (post-enroll or auth-finish, then cancel) */
static void op_end(void)
{
	if (S.op == OP_ENROLL)
		ta_simple(&S.ta, 2010, 0x78);
	else if (S.op == OP_VERIFY)
		ta_simple(&S.ta, 2016, 0x78);
	if (S.op != OP_NONE)
		ta_simple(&S.ta, 2019, 0x30);
	S.op = OP_NONE;
	S.waiting = 0;
}

static void be64(uint8_t *b, uint64_t v) { for (int i = 7; i >= 0; i--) { b[i] = v & 0xff; v >>= 8; } }

/* hmac: 0 = all zeros, 1 = HMAC-SHA256 with an empty key */
static int enroll_start(int hmac)
{
	uint8_t *pre = new_pkt(&S.ta, 2, 2005, 0x80);
	int rc = ta_send(&S.ta, pre, 0x80);
	uint64_t challenge = rd64(pre, 0x78);
	explicit_bzero(pre, 0x80);
	free(pre);
	if (rc || !challenge)
		return rc ? rc : 1;
	uint8_t *p = new_pkt(&S.ta, 2, 2006, 0xc8);
	wr32(p, 0x30, S.group);
	p[0x34] = 0;					/* system_token_version */
	p[0x35] = 0;					/* hw_auth_token.version */
	wr64(p, 0x36, challenge);
	wr64(p, 0x3e, S.group);				/* user id */
	wr64(p, 0x46, 0);				/* authenticator id */
	p[0x4e] = 0; p[0x4f] = 0; p[0x50] = 0; p[0x51] = 1;	/* HW_AUTH_PASSWORD, network order */
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	be64(p + 0x52, (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
	if (hmac == 1) {
		unsigned int ol = 32;
		static const unsigned char nokey[1];
		HMAC(EVP_sha256(), nokey, 0, p + 0x35, 0x25, p + 0x5a, &ol);
	}
	wr32(p, 0x7c, 120);
	rc = ta_send(&S.ta, p, 0xc8);
	explicit_bzero(p, 0xc8);
	free(p);
	LOG("enroll token with %s HMAC: %s (%d)", hmac ? "empty-key" : "zero", rc ? "refused" : "accepted", rc);
	return rc;
}

static void do_enroll(void)
{
	if (S.op != OP_NONE) {
		emit("{\"ev\":\"error\",\"error\":\"busy\",\"fatal\":false}");
		return;
	}
	if (ta_list() == 0 && S.nids >= MAX_PRINTS) {
		emit("{\"ev\":\"enroll\",\"result\":\"enroll-data-full\",\"stage\":0,\"of\":%d}", S.stages);
		return;
	}
	const char *mode = getenv("FPJV_HMAC");
	int rc;
	S.op = OP_ENROLL;
	if (mode && !strcmp(mode, "empty")) {
		rc = enroll_start(1);
	} else {
		rc = enroll_start(0);
		if (rc == 0x6c && !(mode && !strcmp(mode, "zero"))) {
			ta_simple(&S.ta, 2010, 0x78);
			rc = enroll_start(1);
		}
	}
	if (rc) {
		op_end();
		emit("{\"ev\":\"enroll\",\"result\":\"enroll-failed\",\"stage\":0,\"of\":%d}", S.stages);
		return;
	}
	S.stage = 0;
	S.fails = 0;
	need_finger();
}

static void do_verify(void)
{
	if (S.op != OP_NONE) {
		emit("{\"ev\":\"error\",\"error\":\"busy\",\"fatal\":false}");
		return;
	}
	if (ta_list() || S.nids == 0) {
		emit("{\"ev\":\"verify\",\"result\":\"verify-no-match\"}");
		return;
	}
	uint8_t *p = new_pkt(&S.ta, 2, 2012, 0x88);
	wr32(p, 0x30, S.group);
	uint64_t opid;
	if (getrandom(&opid, sizeof(opid), 0) != sizeof(opid))
		opid = (uint64_t)now();
	wr64(p, 0x38, opid);
	S.op = OP_VERIFY;
	int rc = ta_send(&S.ta, p, 0x88);
	free(p);
	if (rc) {
		op_end();
		emit("{\"ev\":\"verify\",\"result\":\"verify-unknown-error\"}");
		return;
	}
	S.fails = 0;
	need_finger();
}

/* capture plus feature extraction; returns 0 good image, 3 retry, -1 call failed */
static int acquire(int mode)
{
	uint8_t *c = new_pkt(&S.ta, 2, 2004, 0xb8);
	wr32(c, 0x34, mode);
	wr32(c, 0x38, 1);				/* screen on */
	time_t t = time(NULL);
	struct tm d;
	localtime_r(&t, &d);
	wr32(c, 0x4c, (d.tm_year << 16) | (d.tm_mon << 8) | d.tm_mday);
	double t1 = now();
	int rc = ta_send(&S.ta, c, 0xb8);
	uint32_t kind = rd32(c, 0x6c);
	free(c);
	LOG("capture: rc %d kind %u, %.0f ms", rc, kind, (now() - t1) * 1000);
	/* the frame is taken: the spot and HBM can go now (feature and match need no light) */
	emit("{\"ev\":\"captured\",\"ms\":%.0f}", (now() - S.finger_at) * 1000);
	if (rc == -1)
		return -1;
	if (rc || (kind != 0 && kind != 5100))
		return 3;
	uint8_t *f = new_pkt(&S.ta, 2, 2003, 0xa0);
	wr32(f, 0x34, mode);
	rc = ta_send(&S.ta, f, 0xa0);
	uint32_t fk = rd32(f, 0x58);
	free(f);
	LOG("feature: rc %d kind %u", rc, fk);
	if (rc == -1)
		return -1;
	return (rc || fk) ? 3 : 0;
}

static void finger_enroll(void)
{
	uint8_t *d = new_pkt(&S.ta, 2, 2007, 0x90);
	wr16(d, 0x32, S.tx);				/* tp_info x, y: what stock fills from the touch IC */
	wr16(d, 0x34, S.ty);
	wr32(d, 0x44, 1000);
	int rc = ta_send(&S.ta, d, 0x90);
	free(d);
	int a = rc == -1 ? -1 : rc ? 3 : acquire(2);
	uint32_t ecode = 0;		/* ENROLL_IMAGE's verdict: 5200/5201 = the same area as an earlier touch */
	if (a == -1)
		goto failed;
	if (a == 0) {
		uint8_t *im = new_pkt(&S.ta, 2, 2008, 0xb0);
		rc = ta_send(&S.ta, im, 0xb0);
		uint32_t code = rd32(im, 0x54), id = rd32(im, 0x84), remaining = rd32(im, 0x8c);
		ecode = code;
		free(im);
		LOG("enroll image: rc %d code %u remaining %u id %s", rc, code, remaining, id ? "set" : "0");
		if (rc == -1)
			goto failed;
		if (rc == 0 && code == 0 && remaining <= 100) {
			S.fails = 0;
			S.stage++;
			if (S.stage == 1)
				S.stages = remaining + 1;
			if (remaining == 0) {
				if (!id || have_id(id)) {
					LOG("save: NOT SAVED: the TA gave %s", id ? "an id that is already stored" : "no template id");
					goto failed;
				}
				/* SAVE_TEMPLATE: the TA writes the template (about 1 MB, QSEE fts) through gpfs.h */
				unsigned w0 = gp_nwrites, e0 = gp_nwerr;
				unsigned long b0 = gp_wbytes;
				double ts = now();
				int src = ta_simple(&S.ta, 2009, 0x80);
				LOG("save: %s: SAVE_TEMPLATE rc %d in %.0f ms; listener %u writes, %lu bytes, %u failed",
				    src ? "NOT SAVED (TA refused or storage failed)" : "SAVED", src, (now() - ts) * 1000, gp_nwrites - w0, gp_wbytes - b0,
				    gp_nwerr - e0);
				if (src || ta_simple(&S.ta, 2102, 0x30))
					goto failed;
				ta_simple(&S.ta, 2010, 0x78);
				S.op = OP_NONE;
				ta_simple(&S.ta, 2019, 0x30);
				if (ta_list() || !have_id(id)) {
					LOG("save: the TA said saved, but template %u is not in its list: reporting an error", id);
					emit("{\"ev\":\"enroll\",\"result\":\"enroll-unknown-error\",\"stage\":%d,\"of\":%d}",
					     S.stage, S.stages);
					return;
				}
				LOG("save: template %u stored and listed: enrol complete", id);
				emit("{\"ev\":\"enroll\",\"result\":\"enroll-completed\",\"stage\":%d,\"of\":%d,\"id\":%u}",
				     S.stages, S.stages, id);
				return;
			}
			ta_simple(&S.ta, 2102, 0x30);
			emit("{\"ev\":\"enroll\",\"result\":\"enroll-stage-passed\",\"stage\":%d,\"of\":%d}", S.stage,
			     S.stages);
			return need_finger();
		}
	}
	ta_simple(&S.ta, 2102, 0x30);
	if (++S.fails >= 10)
		goto failed;
	/* The stock HAL (checkAcquiredInfo) reports 5200 and 5201 as vendor messages 1001 and 1002; the TA calls it "algo
	 * enroll duplicate": that part of the finger is already in. "remove-and-retry" makes the page say "move it". */
	emit("{\"ev\":\"enroll\",\"result\":\"%s\",\"stage\":%d,\"of\":%d}",
	     ecode == 5200 || ecode == 5201 ? "enroll-remove-and-retry" : "enroll-retry-scan", S.stage, S.stages);
	return need_finger();
failed:
	op_end();
	emit("{\"ev\":\"enroll\",\"result\":\"enroll-failed\",\"stage\":%d,\"of\":%d}", S.stage, S.stages);
}

static void finger_verify(void)
{
	uint8_t *d = new_pkt(&S.ta, 2, 2013, 0xa0);
	wr16(d, 0x32, S.tx);
	wr16(d, 0x34, S.ty);
	wr32(d, 0x44, 1);
	wr32(d, 0x48, 1000);
	int rc = ta_send(&S.ta, d, 0xa0);
	free(d);
	int a = rc == -1 ? -1 : rc ? 3 : acquire(3);
	if (a == -1)
		goto error;
	if (a == 0) {
		uint8_t *c = new_pkt(&S.ta, 2, 2014, 0xf0);
		rc = ta_send(&S.ta, c, 0xf0);
		uint32_t kind = rd32(c, 0x54), id = rd32(c, 0x80);
		explicit_bzero(c, 0xf0);
		free(c);
		LOG("compare: rc %d kind %u candidate %s", rc, kind, id ? "present" : "none");
		if (rc == -1)
			goto error;
		if (rc == 0 && kind == 0 && id) {
			op_end();
			if (!have_id(id)) {
				emit("{\"ev\":\"verify\",\"result\":\"verify-no-match\"}");
				return;
			}
			emit("{\"ev\":\"verify\",\"result\":\"verify-match\",\"id\":%u}", id);
			return;
		}
		if (rc == 0 && (kind == 5300 || kind == 5301)) {
			op_end();
			emit("{\"ev\":\"verify\",\"result\":\"verify-no-match\"}");
			return;
		}
	}
	if (++S.fails >= 10)
		goto error;
	emit("{\"ev\":\"verify\",\"result\":\"verify-retry-scan\"}");
	return need_finger();
error:
	op_end();
	emit("{\"ev\":\"verify\",\"result\":\"verify-unknown-error\"}");
}

static void do_remove(const char *arg)
{
	char *end;
	unsigned long id = strtoul(arg, &end, 10);
	if (*end || !id || id > 0xffffffffUL || S.op != OP_NONE) {
		emit("{\"ev\":\"removed\",\"id\":%lu,\"ok\":false}", id);
		return;
	}
	uint8_t *p = new_pkt(&S.ta, 2, 2017, 0x80);
	wr32(p, 0x30, S.group);
	wr32(p, 0x34, id);
	int rc = ta_send(&S.ta, p, 0x80);
	free(p);
	int ok = rc == 0 && ta_list() == 0 && !have_id(id);
	emit("{\"ev\":\"removed\",\"id\":%lu,\"ok\":%s}", id, ok ? "true" : "false");
}

/* ---- main loop ---- */
static void handle(char *line)
{
	char *arg = strchr(line, ' ');
	if (arg)
		*arg++ = 0;
	else
		arg = "";
	LOG("< %s %s", line, arg);
	if (!strcmp(line, "close"))
		cleanup_and_exit(0);
	if (!strcmp(line, "open"))
		return do_open(arg);
	if (!strcmp(line, "cancel")) {
		op_end();
		emit("{\"ev\":\"cancelled\"}");
		return;
	}
	if (!S.open) {
		emit("{\"ev\":\"error\",\"error\":\"not open\",\"fatal\":false}");
		return;
	}
	if (!strcmp(line, "list")) {
		if (S.op == OP_NONE && ta_list())
			emit("{\"ev\":\"error\",\"error\":\"enumerate failed\",\"fatal\":false}");
		else
			emit_ids();
	} else if (!strcmp(line, "enroll")) {
		do_enroll();
	} else if (!strcmp(line, "verify")) {
		do_verify();
	} else if (!strcmp(line, "finger")) {
		if (!S.waiting) {
			LOG("finger with nothing waiting, ignored");
			return;
		}
		S.waiting = 0;
		S.finger_at = now();
		/* "finger X Y": the touch point in panel pixels (optional) */
		unsigned x = 0, y = 0;
		if (sscanf(arg, "%u %u", &x, &y) == 2 && x < 1080 && y < 2412) {
			S.tx = x;
			S.ty = y;
		} else {
			S.tx = S.ty = 0;
		}
		if (S.op == OP_ENROLL)
			finger_enroll();
		else if (S.op == OP_VERIFY)
			finger_verify();
	} else if (!strcmp(line, "remove")) {
		do_remove(arg);
	} else {
		emit("{\"ev\":\"error\",\"error\":\"unknown command\",\"fatal\":false}");
	}
}

int main(void)
{
	t0 = now();
	debug = getenv("FPJV_DEBUG") && !strcmp(getenv("FPJV_DEBUG"), "1");
	if (geteuid() != 0) {
		fprintf(stderr, "fpjv-backend: must run as root\n");
		return 2;
	}
	umask(077);
	/* libqcomtee's test helpers print to stdout; keep that out of the JSON stream */
	int evfd = fcntl(1, F_DUPFD_CLOEXEC, 3);
	if (evfd < 0 || dup2(2, 1) < 0 || !(evout = fdopen(evfd, "w"))) {
		fprintf(stderr, "fpjv-backend: cannot set up the event stream\n");
		return 2;
	}
	signal(SIGPIPE, SIG_IGN);
	struct sigaction ca = { .sa_handler = crash_handler };
	sigaction(SIGSEGV, &ca, NULL);
	sigaction(SIGBUS, &ca, NULL);
	sigaction(SIGABRT, &ca, NULL);
	sigaction(SIGILL, &ca, NULL);
	/* TERM, INT and HUP are only taken while waiting for input, never inside a TA call */
	sigset_t block, orig;
	sigemptyset(&block);
	sigaddset(&block, SIGTERM);
	sigaddset(&block, SIGINT);
	sigaddset(&block, SIGHUP);
	sigprocmask(SIG_BLOCK, &block, &orig);	/* stay blocked; polled with sigtimedwait each second */
	LOG("started, pid %d, TA dir %s", getpid(), ta_dir());

	char buf[256];
	size_t have = 0;
	for (;;) {
		struct pollfd pf = { .fd = 0, .events = POLLIN };
		siginfo_t si;
		struct timespec zero = { 0, 0 };
		if (sigtimedwait(&block, &si, &zero) > 0) {
			LOG("signal %d", si.si_signo);
			cleanup_and_exit(0);
		}
		struct timespec tick = { 1, 0 };
		int r = ppoll(&pf, 1, &tick, NULL);
		if (r < 0 && errno == EINTR)
			continue;
		if (r == 0)
			continue;
		ssize_t n = read(0, buf + have, sizeof(buf) - 1 - have);
		if (n <= 0) {
			LOG("EOF on stdin: cancel and close");
			cleanup_and_exit(0);
		}
		have += n;
		buf[have] = 0;
		char *nl;
		while ((nl = memchr(buf, '\n', have))) {
			*nl = 0;
			size_t used = nl + 1 - buf;
			char line[256];
			memcpy(line, buf, used);
			memmove(buf, buf + used, have - used);
			have -= used;
			buf[have] = 0;
			line[strcspn(line, "\r")] = 0;
			if (line[0])
				handle(line);
		}
		if (have >= sizeof(buf) - 1) {
			LOG("line too long, dropped");
			have = 0;
		}
	}
}
