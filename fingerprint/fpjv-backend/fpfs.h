// SPDX-License-Identifier: MIT
/* fpfs.h: a small QTEE file-system listener (id 0xa) for fpjv, in the fpload/fpjv style.
 *
 * Registered the way Qualcomm's qtee_supplicant does it (minkipc listeners/libfsservice/fs/fs_main.c):
 * IClientEnv.open(87, CRegisterListenerCBO), then IRegisterListenerCBO.register(0xa, cbo, memory object).
 * QTEE invokes the cbo (op 0 request, op 1 wait); the request sits in the memory object, the answer goes
 * back into the same buffer. Wire structs are in fsmsg.h.
 *
 * Policy, set by the owner:
 *   - paths under /mnt/vendor/persist or /persist are served from a READ-ONLY mount (PERSIST_MNT);
 *     every write, create, delete, rename, link, mkdir or chmod there is refused (errno EROFS) and logged;
 *   - every other path lands in the private root-only directory PRIV_DIR (mode 0700);
 *   - only file descriptors and directory handles this listener opened are honoured;
 *   - every request is logged (op, path, size, result); data is never logged.
 */
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>

#include "fsmsg.h"

#ifndef PERSIST_MNT
#define PERSIST_MNT	"/run/persist-ro"
#endif
#ifndef PRIV_DIR
#define PRIV_DIR	"/var/lib/fp-jv"	/* tests point both at a scratch tree (gpfs_test.c) */
#endif
#define FSL_ID		0xa
#define FSL_NFD		64
#define FSL_NDIR	16

static int fs_errno;
static int fs_fd[FSL_NFD], fs_fd_ro[FSL_NFD];
static DIR *fs_dir[FSL_NDIR];
static int fs_nreq, fs_nrefused;

#define RL(fmt, ...) LOG("fs: " fmt, ##__VA_ARGS__)

static void fs_init_tables(void)
{
	for (int i = 0; i < FSL_NFD; i++)
		fs_fd[i] = -1;
}

static int fd_find(int fd)
{
	for (int i = 0; i < FSL_NFD; i++)
		if (fd >= 0 && fs_fd[i] == fd)
			return i;
	return -1;
}

static int fd_add(int fd, int ro)
{
	for (int i = 0; i < FSL_NFD; i++)
		if (fs_fd[i] < 0) {
			fs_fd[i] = fd;
			fs_fd_ro[i] = ro;
			return 0;
		}
	close(fd);
	return -1;
}

static void mkdirp(char *path)
{
	for (char *p = path + strlen(PRIV_DIR) + 1; *p; p++)
		if (*p == '/') {
			*p = 0;
			mkdir(path, 0700);
			*p = '/';
		}
}

/* Maps a TA path. Returns 0 and fills out/persist, or -1 (errno set). */
static int fs_resolve(const char *in, char *out, size_t n, int *persist)
{
	char p[TZ_CM_MAX_NAME_LEN + 1];
	memcpy(p, in, TZ_CM_MAX_NAME_LEN);
	p[TZ_CM_MAX_NAME_LEN] = 0;
	if (!p[0] || strstr(p, "..")) {
		errno = EINVAL;
		return -1;
	}
	static const char *pre[] = { "/mnt/vendor/persist", "/persist" };
	for (int i = 0; i < 2; i++) {
		size_t l = strlen(pre[i]);
		if (!strncmp(p, pre[i], l) && (p[l] == '/' || p[l] == 0)) {
			*persist = 1;
			snprintf(out, n, "%s%s", PERSIST_MNT, p + l);
			return 0;
		}
	}
	*persist = 0;
	snprintf(out, n, "%s/%s", PRIV_DIR, p[0] == '/' ? p + 1 : p);
	return 0;
}

#define RET(v) do { r->ret = (v); } while (0)

static int fs_dispatch(uint8_t *buf, size_t len)
{
	static uint8_t reqbuf[FILE_SERVICE_BUF_LEN];
	if (len < TZ_MAX_BUF_LEN || len > sizeof(reqbuf))
		return -1;
	memcpy(reqbuf, buf, len);
	int32_t cmd = *(int32_t *)reqbuf;
	char path[TZ_CM_MAX_NAME_LEN + 64], path2[TZ_CM_MAX_NAME_LEN + 64];
	int per = 0, per2 = 0;
	fs_nreq++;
	/* every response struct starts with cmd_id and has an int ret next, except read, fstat, lstat,
	 * dir open/read, par free size, which are handled per case */
	tz_file_err_rsp_t *r = (tz_file_err_rsp_t *)buf;

	switch (cmd) {
	case TZ_FS_MSG_CMD_FILE_OPEN:
	case TZ_FS_MSG_CMD_FILE_OPENAT:
	case TZ_FS_MSG_CMD_FILE_CREAT: {
		const char *pn;
		int flags;
		if (cmd == TZ_FS_MSG_CMD_FILE_OPEN) {
			pn = ((tz_file_open_req_t *)reqbuf)->pathname;
			flags = ((tz_file_open_req_t *)reqbuf)->flags;
		} else if (cmd == TZ_FS_MSG_CMD_FILE_OPENAT) {
			pn = ((tz_file_openat_req_t *)reqbuf)->pathname;
			flags = ((tz_file_openat_req_t *)reqbuf)->flags;
		} else {
			pn = ((tz_file_creat_req_t *)reqbuf)->pathname;
			flags = O_CREAT | O_WRONLY | O_TRUNC;
		}
		const char *nm = cmd == TZ_FS_MSG_CMD_FILE_OPEN ? "open" : cmd == TZ_FS_MSG_CMD_FILE_OPENAT ? "openat" : "creat";
		if (fs_resolve(pn, path, sizeof(path), &per)) {
			RL("%s \"%.60s\" -> bad path", nm, pn);
			RET(-1);
			fs_errno = EINVAL;
			break;
		}
		if (per) {
			if ((flags & O_ACCMODE) != O_RDONLY || (flags & (O_CREAT | O_TRUNC | O_APPEND))) {
				fs_nrefused++;
				RL("%s \"%s\" flags 0x%x -> REFUSED (persist is read-only)", nm, pn, flags);
				RET(-1);
				fs_errno = EROFS;
				break;
			}
			int fd = open(path, O_RDONLY | O_CLOEXEC);
			if (fd < 0) {
				fs_errno = errno;
				RET(-1);
			} else if (fd_add(fd, 1)) {
				fs_errno = EMFILE;
				RET(-1);
			} else
				RET(fd);
		} else {
			if (flags & O_CREAT)
				mkdirp(path);
			int fd = open(path, flags | O_CLOEXEC, 0600);
			if (fd < 0) {
				fs_errno = errno;
				RET(-1);
			} else if (fd_add(fd, 0)) {
				fs_errno = EMFILE;
				RET(-1);
			} else
				RET(fd);
		}
		RL("%s \"%s\" flags 0x%x -> %s, ret %d%s%s", nm, pn, flags, per ? "persist (ro)" : "private", r->ret,
		   r->ret < 0 ? " errno " : "", r->ret < 0 ? strerror(fs_errno) : "");
		break;
	}
	case TZ_FS_MSG_CMD_FILE_READ: {
		tz_file_read_req_t *q = (tz_file_read_req_t *)reqbuf;
		tz_file_read_rsp_t *rr = (tz_file_read_rsp_t *)buf;
		int fd = q->fd, i = fd_find(fd);
		uint32_t cnt = q->count > TZ_CM_MAX_DATA_LEN ? TZ_CM_MAX_DATA_LEN : q->count;
		if (i < 0) {
			rr->ret = -1;
			fs_errno = EBADF;
		} else {
			rr->ret = read(fd, rr->buf, cnt);
			if (rr->ret < 0)
				fs_errno = errno;
		}
		RL("read fd %d count %u -> %d", fd, q->count, rr->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_WRITE: {
		tz_file_write_req_t *q = (tz_file_write_req_t *)reqbuf;
		int fd = q->fd, i = fd_find(fd);
		uint32_t cnt = q->count > TZ_CM_MAX_DATA_LEN ? TZ_CM_MAX_DATA_LEN : q->count;
		if (i < 0) {
			RET(-1);
			fs_errno = EBADF;
		} else if (fs_fd_ro[i]) {
			fs_nrefused++;
			RET(-1);
			fs_errno = EROFS;
			RL("write fd %d count %u -> REFUSED (persist is read-only)", fd, q->count);
			break;
		} else {
			RET(write(fd, q->buf, cnt));
			if (r->ret < 0)
				fs_errno = errno;
		}
		RL("write fd %d count %u -> %d", fd, q->count, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_CLOSE: {
		int fd = ((tz_file_close_req_t *)reqbuf)->fd, i = fd_find(fd);
		if (i < 0) {
			RET(-1);
			fs_errno = EBADF;
		} else {
			RET(close(fd));
			fs_fd[i] = -1;
		}
		RL("close fd %d -> %d", fd, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_LSEEK: {
		tz_file_lseek_req_t *q = (tz_file_lseek_req_t *)reqbuf;
		int fd = q->fildes, off = q->offset, wh = q->whence;
		if (fd_find(fd) < 0) {
			RET(-1);
			fs_errno = EBADF;
		} else {
			RET(lseek(fd, off, wh));
			if (r->ret < 0)
				fs_errno = errno;
		}
		RL("lseek fd %d off %d whence %d -> %d", fd, off, wh, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_FCNTL: {
		tz_file_fcntl_req_t *q = (tz_file_fcntl_req_t *)reqbuf;
		int fd = q->fd, c = q->cmd;
		if (fd_find(fd) < 0 || (c != F_GETFL && c != F_GETFD)) {
			RET(-1);
			fs_errno = fd_find(fd) < 0 ? EBADF : EINVAL;
		} else
			RET(fcntl(fd, c));
		RL("fcntl fd %d cmd %d -> %d", fd, c, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_FSTAT:
	case TZ_FS_MSG_CMD_FILE_LSTAT: {
		struct stat st;
		int rc;
		tz_file_fstat_rsp_t *rr = (tz_file_fstat_rsp_t *)buf;	/* lstat rsp has the same layout */
		char shown[64] = "";
		if (cmd == TZ_FS_MSG_CMD_FILE_FSTAT) {
			int fd = ((tz_file_fstat_req_t *)reqbuf)->filedes;
			rc = fd_find(fd) < 0 ? (errno = EBADF, -1) : fstat(fd, &st);
			snprintf(shown, sizeof(shown), "fd %d", fd);
		} else {
			const char *pn = ((tz_file_lstat_req_t *)reqbuf)->path;
			snprintf(shown, sizeof(shown), "\"%.55s\"", pn);
			rc = fs_resolve(pn, path, sizeof(path), &per) ? -1 : lstat(path, &st);
		}
		if (rc < 0) {
			rr->ret = -1;
			fs_errno = errno;
		} else {
			memset(&rr->buf, 0, sizeof(rr->buf));
			rr->buf.st_dev = st.st_dev;
			rr->buf.st_mode = st.st_mode;
			rr->buf.st_nlink = st.st_nlink;
			rr->buf.st_uid = st.st_uid;
			rr->buf.st_gid = st.st_gid;
			rr->buf.st_rdev = st.st_rdev;
			rr->buf.st_size = st.st_size;
			rr->buf.st_blksize = st.st_blksize;
			rr->buf.st_blocks = st.st_blocks;
			rr->buf.st_atim = st.st_atim.tv_sec;
			rr->buf.st_atim_nsec = st.st_atim.tv_nsec;
			rr->buf.st_mtim = st.st_mtim.tv_sec;
			rr->buf.st_mtim_nsec = st.st_mtim.tv_nsec;
			rr->buf.st_ctim = st.st_ctim.tv_sec;
			rr->buf.st_ctim_nsec = st.st_ctim.tv_nsec;
			rr->buf.st_ino = st.st_ino;
			rr->ret = 0;
		}
		RL("%s %s -> %d%s (size %lld)", cmd == TZ_FS_MSG_CMD_FILE_FSTAT ? "fstat" : "lstat", shown, rr->ret,
		   rr->ret < 0 ? " errno " : "", (long long)(rr->ret < 0 ? -1 : rr->buf.st_size));
		if (rr->ret < 0)
			RL("    errno %s", strerror(fs_errno));
		break;
	}
	case TZ_FS_MSG_CMD_FILE_TESTDIR: {
		const char *pn = ((tz_file_testdir_req_t *)reqbuf)->pathname;
		struct stat st;
		if (fs_resolve(pn, path, sizeof(path), &per) || stat(path, &st) || !S_ISDIR(st.st_mode)) {
			RET(-1);
			fs_errno = ENOENT;
		} else
			RET(0);
		RL("testdir \"%.80s\" -> %d", pn, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_MKDIR: {
		const char *pn = ((tz_file_mkdir_req_t *)reqbuf)->pathname;
		struct stat st;
		if (fs_resolve(pn, path, sizeof(path), &per)) {
			RET(-1);
			fs_errno = EINVAL;
		} else if (per) {
			if (!stat(path, &st) && S_ISDIR(st.st_mode)) {
				RET(0);		/* exists: nothing to create */
			} else {
				fs_nrefused++;
				RET(-1);
				fs_errno = EROFS;
			}
			RL("mkdir \"%.80s\" -> persist (ro), %s, ret %d", pn, r->ret ? "REFUSED" : "exists", r->ret);
			break;
		} else {
			mkdirp(path);
			RET(mkdir(path, 0700) && errno != EEXIST ? -1 : 0);
			if (r->ret)
				fs_errno = errno;
		}
		RL("mkdir \"%.80s\" -> private, ret %d", pn, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_UNLINK:
	case TZ_FS_MSG_CMD_FILE_REMOVE:
	case TZ_FS_MSG_CMD_FILE_RMDIR:
	case TZ_FS_MSG_CMD_FILE_UNLINKAT: {
		const char *pn = cmd == TZ_FS_MSG_CMD_FILE_UNLINKAT ? ((tz_file_unlinkat_req_t *)reqbuf)->pathname :
				 ((tz_file_unlink_req_t *)reqbuf)->pathname;	/* rmdir: same offset */
		const char *nm = cmd == TZ_FS_MSG_CMD_FILE_UNLINK ? "unlink" : cmd == TZ_FS_MSG_CMD_FILE_REMOVE ? "remove" :
				 cmd == TZ_FS_MSG_CMD_FILE_RMDIR ? "rmdir" : "unlinkat";
		if (fs_resolve(pn, path, sizeof(path), &per)) {
			RET(-1);
			fs_errno = EINVAL;
		} else if (per) {
			fs_nrefused++;
			RET(-1);
			fs_errno = EROFS;
			RL("%s \"%s\" -> REFUSED (persist is read-only)", nm, pn);
			break;
		} else {
			RET(cmd == TZ_FS_MSG_CMD_FILE_RMDIR ? rmdir(path) : unlink(path));
			if (r->ret)
				fs_errno = errno;
		}
		RL("%s \"%.80s\" -> private, ret %d", nm, pn, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_RENAME:
	case TZ_FS_MSG_CMD_FILE_LINK: {
		const char *a = ((tz_file_rename_req_t *)reqbuf)->oldfilename, *b = ((tz_file_rename_req_t *)reqbuf)->newfilename;
		const char *nm = cmd == TZ_FS_MSG_CMD_FILE_RENAME ? "rename" : "link";
		if (fs_resolve(a, path, sizeof(path), &per) || fs_resolve(b, path2, sizeof(path2), &per2)) {
			RET(-1);
			fs_errno = EINVAL;
		} else if (per || per2) {
			fs_nrefused++;
			RET(-1);
			fs_errno = EROFS;
			RL("%s \"%.80s\" -> \"%.80s\" -> REFUSED (persist is read-only)", nm, a, b);
			break;
		} else {
			mkdirp(path2);
			RET(cmd == TZ_FS_MSG_CMD_FILE_RENAME ? rename(path, path2) : link(path, path2));
			if (r->ret)
				fs_errno = errno;
		}
		RL("%s \"%.80s\" -> \"%.80s\" -> private, ret %d", nm, a, b, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_CHOWN_CHMOD:
		fs_nrefused++;
		RET(-1);
		fs_errno = EPERM;
		RL("chown/chmod \"%.80s\" -> REFUSED", ((tz_file_chown_chmod_req_t *)reqbuf)->path);
		break;
	case TZ_FS_MSG_CMD_FILE_SYNC: {
		int fd = ((tz_file_sync_req_t *)reqbuf)->fd;
		if (fd_find(fd) < 0) {
			RET(-1);
			fs_errno = EBADF;
		} else
			RET(fsync(fd));
		RL("sync fd %d -> %d", fd, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_PAR_FR_SIZE: {
		tz_file_par_free_size_rsp_t *rr = (tz_file_par_free_size_rsp_t *)buf;
		struct statvfs sv;
		if (statvfs(PRIV_DIR, &sv)) {
			rr->ret = -1;
			fs_errno = errno;
		} else {
			rr->size = (uint64_t)sv.f_bavail * sv.f_frsize;
			rr->ret = 0;
		}
		RL("partition free size -> %d", rr->ret);
		break;
	}
	case TZ_FS_MSG_CMD_DIR_OPEN: {
		tz_dir_open_rsp_t *rr = (tz_dir_open_rsp_t *)buf;
		const char *pn = ((tz_dir_open_req_t *)reqbuf)->pathname;
		int slot = -1;
		for (int i = 0; i < FSL_NDIR; i++)
			if (!fs_dir[i]) {
				slot = i;
				break;
			}
		rr->pdir = 0;
		rr->ret = -1;
		if (slot < 0)
			fs_errno = EMFILE;
		else if (fs_resolve(pn, path, sizeof(path), &per))
			fs_errno = EINVAL;
		else if (!(fs_dir[slot] = opendir(path)))
			fs_errno = errno;
		else {
			rr->pdir = slot + 1;
			rr->ret = 0;
		}
		RL("opendir \"%.80s\" -> %s, ret %d", pn, per ? "persist (ro)" : "private", rr->ret);
		break;
	}
	case TZ_FS_MSG_CMD_DIR_READ: {
		tz_dir_read_rsp_t *rr = (tz_dir_read_rsp_t *)buf;
		uint64_t h = ((tz_dir_read_req_t *)reqbuf)->pdir;
		rr->cmd_id = TZ_FS_MSG_CMD_DIR_READ;
		if (h < 1 || h > FSL_NDIR || !fs_dir[h - 1]) {
			rr->ret = E_FS_INVALID_ARG;
			fs_errno = EINVAL;
		} else {
			struct dirent *de = readdir(fs_dir[h - 1]);
			rr->ret = E_FS_SUCCESS;
			memset(&rr->pdirent, 0, sizeof(rr->pdirent));
			if (de) {
				rr->pdirent.d_ino = de->d_ino;
				rr->pdirent.d_off = de->d_off;
				rr->pdirent.d_reclen = de->d_reclen;
				rr->pdirent.d_type = de->d_type;
				strncpy(rr->pdirent.d_name, de->d_name, TZ_CM_MAX_NAME_LEN - 1);
			}
			RL("readdir handle %llu -> %s", (unsigned long long)h, de ? de->d_name : "(end)");
		}
		break;
	}
	case TZ_FS_MSG_CMD_DIR_CLOSE: {
		uint64_t h = ((tz_dir_close_req_t *)reqbuf)->pdir;
		if (h < 1 || h > FSL_NDIR || !fs_dir[h - 1]) {
			RET(-1);
			fs_errno = EINVAL;
		} else {
			RET(closedir(fs_dir[h - 1]));
			fs_dir[h - 1] = NULL;
		}
		RL("closedir handle %llu -> %d", (unsigned long long)h, r->ret);
		break;
	}
	case TZ_FS_MSG_CMD_FILE_GET_ERRNO:
		RET(fs_errno);
		RL("get_errno -> %d (%s)", fs_errno, strerror(fs_errno));
		break;
	case TZ_FS_MSG_CMD_FILE_END:
		RET(0);
		RL("end");
		break;
	default:
		RET(-1);
		fs_errno = ENOSYS;
		RL("UNSUPPORTED command 0x%x -> error", cmd);
		break;
	}
	return 0;
}

/* ---- the callback object QTEE invokes ---- */
struct fsl {
	struct qcomtee_object object;
	uint8_t *buf;
	size_t len;
	int (*fn)(uint8_t *buf, size_t len);	/* fs_dispatch (0xa) or gp_dispatch (0x7000, gpfs.h) */
};

static void fsl_release(struct qcomtee_object *o)
{
	free(container_of(o, struct fsl, object));
}

static qcomtee_result_t fsl_dispatch(struct qcomtee_object *o, qcomtee_op_t op, struct qcomtee_param *p, int num)
{
	static uint32_t dummy;
	struct fsl *f = container_of(o, struct fsl, object);
	switch (op) {
	case 0:		/* request(out u32[] offsets, out u32 is64, out obj smo1..4) */
		if (num != 6)
			return QCOMTEE_ERROR_INVALID;
		f->fn(f->buf, f->len);
		p[0].ubuf.addr = &dummy; p[0].ubuf.size = 0;
		p[1].ubuf.addr = &dummy; p[1].ubuf.size = 0;
		for (int i = 2; i < 6; i++)
			p[i].object = QCOMTEE_OBJECT_NULL;
		return QCOMTEE_OK;
	case 1:		/* wait */
		return QCOMTEE_OK;
	default:
		return QCOMTEE_ERROR_INVALID;
	}
}

static struct qcomtee_object_ops fsl_ops = { .release = fsl_release, .dispatch = fsl_dispatch };

struct fs_reg { struct qcomtee_object *reg, *cbo, *mo; };

/* Registers listener 0xa. Returns 0 or -1. */
static int fs_register(struct qcomtee_object *env, struct qcomtee_object *root, struct fs_reg *out)
{
	fs_init_tables();
	mkdir(PRIV_DIR, 0700);
	chmod(PRIV_DIR, 0700);
	memset(out, 0, sizeof(*out));
	out->reg = test_get_service_object(env, 87);
	if (out->reg == QCOMTEE_OBJECT_NULL) {
		LOG("fs: cannot open the register service (UID 87)");
		return -1;
	}
	if (qcomtee_memory_object_alloc(FILE_SERVICE_BUF_LEN, root, &out->mo)) {
		LOG("fs: memory object alloc failed: %s", strerror(errno));
		return -1;
	}
	struct fsl *f = calloc(1, sizeof(*f));
	f->buf = qcomtee_memory_object_addr(out->mo);
	f->len = FILE_SERVICE_BUF_LEN;
	f->fn = fs_dispatch;
	memset(f->buf, 0, f->len);
	qcomtee_object_cb_init(&f->object, &fsl_ops, root);
	out->cbo = &f->object;
	uint32_t id = FSL_ID;
	struct qcomtee_param p[3];
	qcomtee_result_t res = 0;
	p[0].attr = QCOMTEE_UBUF_INPUT;   p[0].ubuf.addr = &id; p[0].ubuf.size = sizeof(id);
	p[1].attr = QCOMTEE_OBJREF_INPUT; p[1].object = out->cbo;
	p[2].attr = QCOMTEE_OBJREF_INPUT; p[2].object = out->mo;
	int ret = qcomtee_object_invoke(out->reg, 0, p, 3, &res);
	LOG("fs: register listener 0x%x: invoke ret %d, result %d", id, ret, res);
	return (ret || res) ? -1 : 0;
}

static void fs_unregister(struct fs_reg *r)
{
	for (int i = 0; i < FSL_NFD; i++)
		if (fs_fd[i] >= 0)
			close(fs_fd[i]);
	for (int i = 0; i < FSL_NDIR; i++)
		if (fs_dir[i])
			closedir(fs_dir[i]);
	LOG("fs: listener totals: %d requests, %d refused writes", fs_nreq, fs_nrefused);
	if (r->reg)
		qcomtee_object_refs_dec(r->reg);
	if (r->cbo)
		qcomtee_object_refs_dec(r->cbo);
	if (r->mo)
		qcomtee_memory_object_release(r->mo);
}
