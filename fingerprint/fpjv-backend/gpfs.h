// SPDX-License-Identifier: MIT AND BSD-3-Clause-Clear
/* gpfs.h: the QTEE GlobalPlatform file listener (id 0x7000) for fpjv-backend (fingerprint lane, 2026-11-04).
 *
 * uff_jv stores its templates through QSEE's "fts" trusted storage (qsee_fts_write_file: QSEE encrypts and
 * integrity-protects the data itself), which goes out through this listener. Without it every template write fails
 * with TEE_ERROR_STORAGE_NOT_AVAILABLE (0xf0100003) and the enrol ends "save enroll template fail, 238".
 *
 * Wire format: Qualcomm minkipc, listeners/libfsservice/gpfs/gpfs_msg.h and gpfs.c (BSD-3-Clause-Clear,
 * Copyright (c) Qualcomm Technologies, Inc. and/or its subsidiaries): one 504 KiB buffer, the request at the start,
 * the answer written over it. Commands 4..12: data and persist read, write, remove, rename, version.
 * This 2022 QTEE also sends commands 0..3 (owner session 2026-11-04: "UNSUPPORTED command 0x1" at the template
 * save). The stock listener (vendor libdrmfs.so, its gpfs dispatch at 0x7544) switches on 0..12 in four families:
 * cmd % 4 = read, write, remove, rename; cmd / 4 = 0 absolute path as given (e.g. /data/vendor_de/0/fpdata/<id>,
 * the parent must exist), 1 the GP data directory, 2 persist; 12 = version. Same request layout in every family.
 * Family 0 goes through fs_resolve (the 0xa listener's mapping), so the TA's files sit in one tree.
 *
 * Policy (same owner rules as fpfs.h):
 *   - data paths land under PRIV_DIR "/gp/" (root, 0700), names cleaned ("..", empty parts refused);
 *   - persist commands: reads from the read-only persist mount, every write, remove and rename refused (EROFS);
 *   - each request is logged with its command, the path, the size and the result; data is never logged.
 */
#define GPL_ID		0x7000
#define GPL_BUF_LEN	(504 * 1024)
#define GP_NAME_LEN	256
#define GP_FILE_SIZE	(500 * 1024)
#define GP_FS_VERSION	2

enum { GP_READ = 0, GP_WRITE, GP_REMOVE, GP_RENAME };	/* cmd % 4 */
enum { GP_ABS = 0, GP_DATA, GP_PERSIST };		/* cmd / 4 */
#define GP_VERSION	12

/* Chunk size (owner session 3, 2026-11-04): with a 504 KiB buffer QTEE asks for up to 516,096 - 0x110 = 515,824 bytes
 * per write. Stock libdrmfs.so (0x7fdc, the read/write helper) clamps every read and write count to 0x7d000 (512,000,
 * GP_FILE_SIZE), does that much and answers the short count (err 0); QTEE sends the rest at the next offset. Reads
 * answer 12 + 512,000 bytes at most (send_resp 0x7d00c). We do the same: before this, 515,824 was refused with EINVAL
 * and every template save failed ("save enroll template fail, 238"). */
struct gp_read_req { int32_t cmd; char path[GP_NAME_LEN]; int32_t offset; uint32_t count; } __attribute__((packed));
struct gp_read_rsp { int32_t cmd; int32_t err; uint32_t nread; uint8_t buf[GP_FILE_SIZE]; } __attribute__((packed));
struct gp_write_req { int32_t cmd; char path[GP_NAME_LEN]; int32_t offset; uint32_t count; uint32_t backup;
		      uint8_t buf[GP_FILE_SIZE]; } __attribute__((packed));
struct gp_write_rsp { int32_t cmd; int32_t err; uint32_t nwritten; } __attribute__((packed));
struct gp_remove_req { int32_t cmd; char path[GP_NAME_LEN]; } __attribute__((packed));
struct gp_rename_req { int32_t cmd; char from[GP_NAME_LEN]; char to[GP_NAME_LEN]; } __attribute__((packed));
struct gp_err_rsp { int32_t cmd; int32_t err; } __attribute__((packed));
struct gp_version_rsp { int32_t cmd; uint32_t version; int32_t err; } __attribute__((packed));

static int gp_nreq, gp_nrefused;
/* write totals, for the backend's save line (fpjv-backend.c: SAVE_TEMPLATE): requests, bytes written, failed requests */
static unsigned gp_nwrites, gp_nwerr;
static unsigned long gp_wbytes;
#define GL(fmt, ...) LOG("gpfs: " fmt, ##__VA_ARGS__)

/* Maps a request path. family GP_ABS: the 0xa mapping (fs_resolve: persist prefixes -> the read-only mount, the rest
 * under PRIV_DIR); GP_DATA: PRIV_DIR/gp/<path>; GP_PERSIST: the read-only mount. *ro is set for persist.
 * Returns 0 or an errno. */
static int gp_resolve(const char *in, int family, char *out, size_t n, int *ro)
{
	char p[GP_NAME_LEN + 1];
	memcpy(p, in, GP_NAME_LEN);
	p[GP_NAME_LEN] = 0;
	*ro = 0;
	if (!p[0] || strstr(p, "..") || strstr(p, "//"))
		return EINVAL;
	if (family == GP_ABS)
		return fs_resolve(p, out, n, ro) ? EINVAL : 0;
	const char *rel = p[0] == '/' ? p + 1 : p;
	if (family == GP_PERSIST) {
		/* QTEE may send the full stock path or one relative to persist */
		static const char *pre[] = { "mnt/vendor/persist/", "persist/" };
		for (int i = 0; i < 2; i++)
			if (!strncmp(rel, pre[i], strlen(pre[i])))
				rel += strlen(pre[i]);
		snprintf(out, n, "%s/%s", PERSIST_MNT, rel);
		*ro = 1;
	} else {
		snprintf(out, n, "%s/gp/%s", PRIV_DIR, rel);
	}
	return 0;
}

static void gp_mkdirs(char *path)
{
	/* parents of a file under PRIV_DIR, mode 0700 */
	for (char *s = path + strlen(PRIV_DIR) + 1; *s; s++)
		if (*s == '/') {
			*s = 0;
			mkdir(path, 0700);
			*s = '/';
		}
}

static int gp_backup(const char *path)
{
	char bak[GP_NAME_LEN + 96 + 8];
	snprintf(bak, sizeof(bak), "%s.bak", path);
	int in = open(path, O_RDONLY | O_CLOEXEC);
	if (in < 0)
		return errno == ENOENT ? 0 : errno;
	int out = open(bak, O_CREAT | O_WRONLY | O_TRUNC | O_CLOEXEC, 0600);
	if (out < 0) {
		int e = errno;
		close(in);
		return e;
	}
	static uint8_t b[64 * 1024];
	ssize_t r;
	int err = 0;
	while ((r = read(in, b, sizeof(b))) > 0)
		if (write(out, b, r) != r) {
			err = EIO;
			break;
		}
	if (r < 0)
		err = errno;
	fsync(out);
	close(out);
	close(in);
	return err;
}

static const char *gp_fam[] = { "abs", "data", "persist" };

static int gp_dispatch(uint8_t *buf, size_t len)
{
	static uint8_t req[GPL_BUF_LEN];
	if (len < GPL_BUF_LEN)
		return -1;
	memcpy(req, buf, GPL_BUF_LEN);
	int32_t cmd = *(int32_t *)req;
	char path[GP_NAME_LEN + 96], path2[GP_NAME_LEN + 96];
	gp_nreq++;
	if (cmd == GP_VERSION) {
		struct gp_version_rsp *r = (struct gp_version_rsp *)buf;
		r->cmd = cmd;
		r->version = GP_FS_VERSION;
		r->err = 0;
		GL("version -> %d", GP_FS_VERSION);
		return 0;
	}
	if (cmd < 0 || cmd > 11) {
		struct gp_err_rsp *r = (struct gp_err_rsp *)buf;
		r->cmd = cmd;
		r->err = -1;
		GL("UNSUPPORTED command 0x%x -> error", cmd);
		return 0;
	}
	int fam = cmd / 4, op = cmd % 4, ro = 0, ro2 = 0;
	const char *fn = gp_fam[fam];
	switch (op) {
	case GP_READ: {
		struct gp_read_req *q = (struct gp_read_req *)req;
		struct gp_read_rsp *r = (struct gp_read_rsp *)buf;
		uint32_t asked = q->count, want = asked > GP_FILE_SIZE ? GP_FILE_SIZE : asked, got = 0;
		int err = gp_resolve(q->path, fam, path, sizeof(path), &ro);
		if (!err && q->offset < 0)
			err = EINVAL;
		if (!err) {
			int fd = open(path, O_RDONLY | O_CLOEXEC);
			if (fd < 0) {
				err = errno;
			} else {
				if (lseek(fd, q->offset, SEEK_SET) != q->offset)
					err = errno ? errno : EIO;
				while (!err && got < want) {
					ssize_t n = read(fd, r->buf + got, want - got);
					if (n < 0)
						err = errno;
					if (n <= 0)
						break;
					got += n;
				}
				close(fd);
			}
		}
		r->cmd = cmd;
		r->err = err;
		r->nread = err ? 0 : got;
		GL("%s read \"%.80s\" off %d count %u%s -> %s, err %d, read %u", fn, q->path, q->offset, asked,
		   asked != want ? " (clamped to 512000 as stock)" : "", ro ? "persist (ro)" : "private", err, r->nread);
		break;
	}
	case GP_WRITE: {
		struct gp_write_req *q = (struct gp_write_req *)req;
		struct gp_write_rsp *r = (struct gp_write_rsp *)buf;
		uint32_t asked = q->count, cnt = asked > GP_FILE_SIZE ? GP_FILE_SIZE : asked, put = 0;
		int err = gp_resolve(q->path, fam, path, sizeof(path), &ro);
		gp_nwrites++;
		if (!err && ro) {
			gp_nrefused++;
			err = EROFS;
			GL("%s write \"%.80s\" count %u -> REFUSED (persist is read-only)", fn, q->path, cnt);
		} else if (!err) {
			if (q->offset < 0)
				err = EINVAL;
			else {
				gp_mkdirs(path);
				if (q->backup)
					err = gp_backup(path);
			}
			if (!err) {
				int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
				if (fd < 0) {
					err = errno;
				} else {
					if (lseek(fd, q->offset, SEEK_SET) != q->offset)
						err = errno ? errno : EIO;
					while (!err && put < cnt) {
						ssize_t n = write(fd, q->buf + put, cnt - put);
						if (n <= 0) {
							err = n < 0 ? errno : EIO;
							break;
						}
						put += n;
					}
					if (!err && fsync(fd))
						err = errno;
					close(fd);
				}
			}
			GL("%s write \"%.80s\" off %d count %u%s%s -> private, err %d, wrote %u", fn, q->path, q->offset, asked,
			   asked != cnt ? " (clamped to 512000 as stock)" : "", q->backup ? " (backup)" : "", err, err ? 0 : put);
		}
		if (err)
			gp_nwerr++;
		else
			gp_wbytes += put;
		r->cmd = cmd;
		r->err = err;
		r->nwritten = err ? 0 : put;
		break;
	}
	case GP_REMOVE: {
		struct gp_remove_req *q = (struct gp_remove_req *)req;
		struct gp_err_rsp *r = (struct gp_err_rsp *)buf;
		int err = gp_resolve(q->path, fam, path, sizeof(path), &ro);
		if (!err && ro) {
			gp_nrefused++;
			err = EROFS;
		} else if (!err) {
			struct stat st;
			if (!stat(path, &st) && S_ISDIR(st.st_mode))
				err = EINVAL;		/* files only, as minkipc */
			else if (unlink(path))
				err = errno;
		}
		r->cmd = cmd;
		r->err = err;
		GL("%s remove \"%.80s\" -> %s, err %d", fn, q->path, ro ? "REFUSED (persist is read-only)" : "private", err);
		break;
	}
	case GP_RENAME: {
		struct gp_rename_req *q = (struct gp_rename_req *)req;
		struct gp_err_rsp *r = (struct gp_err_rsp *)buf;
		int err = gp_resolve(q->from, fam, path, sizeof(path), &ro);
		if (!err)
			err = gp_resolve(q->to, fam, path2, sizeof(path2), &ro2);
		if (!err && (ro || ro2)) {
			gp_nrefused++;
			err = EROFS;
		} else if (!err) {
			gp_mkdirs(path2);
			if (rename(path, path2))
				err = errno;
		}
		r->cmd = cmd;
		r->err = err;
		GL("%s rename \"%.60s\" -> \"%.60s\" -> %s, err %d", fn, q->from, q->to,
		   ro || ro2 ? "REFUSED (persist is read-only)" : "private", err);
		break;
	}
	}
	return 0;
}

/* Registers listener 0x7000 the same way as fs_register (fpfs.h). Returns 0 or -1. */
static int gp_register(struct qcomtee_object *env, struct qcomtee_object *root, struct fs_reg *out)
{
	memset(out, 0, sizeof(*out));
	out->reg = test_get_service_object(env, 87);
	if (out->reg == QCOMTEE_OBJECT_NULL) {
		LOG("gpfs: cannot open the register service (UID 87)");
		return -1;
	}
	if (qcomtee_memory_object_alloc(GPL_BUF_LEN, root, &out->mo)) {
		LOG("gpfs: memory object alloc failed: %s", strerror(errno));
		return -1;
	}
	struct fsl *f = calloc(1, sizeof(*f));
	f->buf = qcomtee_memory_object_addr(out->mo);
	f->len = GPL_BUF_LEN;
	f->fn = gp_dispatch;
	memset(f->buf, 0, f->len);
	qcomtee_object_cb_init(&f->object, &fsl_ops, root);
	out->cbo = &f->object;
	uint32_t id = GPL_ID;
	struct qcomtee_param p[3];
	qcomtee_result_t res = 0;
	p[0].attr = QCOMTEE_UBUF_INPUT;   p[0].ubuf.addr = &id; p[0].ubuf.size = sizeof(id);
	p[1].attr = QCOMTEE_OBJREF_INPUT; p[1].object = out->cbo;
	p[2].attr = QCOMTEE_OBJREF_INPUT; p[2].object = out->mo;
	int ret = qcomtee_object_invoke(out->reg, 0, p, 3, &res);
	LOG("gpfs: register listener 0x%x: invoke ret %d, result %d", id, ret, res);
	return (ret || res) ? -1 : 0;
}

static void gp_unregister(struct fs_reg *r)
{
	LOG("gpfs: listener totals: %d requests, %u writes (%lu bytes, %u failed), %d refused persist writes", gp_nreq,
	    gp_nwrites, gp_wbytes, gp_nwerr, gp_nrefused);
	if (r->reg)
		qcomtee_object_refs_dec(r->reg);
	if (r->cbo)
		qcomtee_object_refs_dec(r->cbo);
	if (r->mo)
		qcomtee_memory_object_release(r->mo);
}
