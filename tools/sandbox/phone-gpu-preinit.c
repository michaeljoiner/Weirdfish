// SPDX-License-Identifier: MIT
/* phone-gpu-preinit.so: LD_PRELOAD for Chromium's GPU process (board #330, docs/BROWSER.md "Sandbox").
 *
 * Why this exists
 *   Chromium initialises GL before it starts the GPU sandbox. Mesa's freedreno driver starts worker threads while it
 *   does that (ir3 shader compiler, disk cache, u_trace, GL driver thread), the sandbox refuses to start in a process
 *   with several threads, and Chromium carries on without it (sandbox_linux.cc: "InitializeSandbox() called with
 *   multiple threads in process gpu-process", Seccomp 0).
 *   --gpu-sandbox-start-early starts the sandbox first. Then GL runs inside it, and the sandbox's file broker only
 *   knows the files of ChromeOS, Chromecast and AMD/Intel/NVIDIA/VirtIO GPUs (content/common/gpu_pre_sandbox_hook_linux.cc):
 *   for an Adreno on generic aarch64 Linux it allows no DRM render node and no sysfs device files, so Mesa's msm screen
 *   cannot be created and Mesa falls back to llvmpipe.
 *
 * What it does (it adds no permission to the sandbox)
 *   1. In the zygote (before any sandbox, no threads): loads EGL, GLES and the Mesa driver, and makes glvnd read its vendor
 *      file, so that the later dlopen() calls find the libraries mapped and need no file access.
 *   2. In the GPU process, in the sandbox hook's first dlopen() (still before seccomp is engaged, no threads yet): opens
 *      the render and card nodes, reads the sysfs files libdrm reads for them, lists /dev/dri, and asks Mesa for its device list.
 *      The process owns those descriptors and bytes before the sandbox starts, as Chromium's own pre-sandbox steps do.
 *   3. After the sandbox starts, open/stat/opendir of exactly those paths are answered from step 2 instead of going to the
 *      broker (which would refuse them). Every other path goes to the kernel (and so to the broker) unchanged.
 *   3b. Hardware video decode: Chromium's V4L2 decoder opens a device node for every video it plays and the broker allows no
 *      /dev/video* here. Before seccomp starts, a tiny helper process is forked (the idea of Chromium's own broker): it opens
 *      exactly the iris decoder node found in /sys/class/video4linux (matched by the driver's name) and passes the descriptor
 *      back over a socket. A request is an index into a list of at most four nodes, never a path.
 *   4. Mesa's worker threads set their own scheduling policy with pthread_setschedparam(); glibc passes the thread id
 *      to sched_setscheduler(), which the GPU seccomp policy only accepts for pid 0 or the process id. The same call for
 *      the calling thread with pid 0 is the form the policy allows. Other targets get EPERM instead of killing the process. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <stdarg.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <dirent.h>
#include <sched.h>
#include <pthread.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/prctl.h>
#include <signal.h>

/* ---------- process detection ---------- */

/* A child forked from the zygote has its command line rewritten into one string with spaces, so search it as text. */
static int cmdline_has(const char *want) {
    char buf[8192];
    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return 0;
    for (ssize_t i = 0; i < n; i++) if (!buf[i]) buf[i] = ' ';
    buf[n] = 0;
    return strstr(buf, want) != 0;
}

/* The zygotes that fork the renderers live in a new user namespace (their uid_map is not the identity map). */
static int in_initial_userns(void) {
    char buf[128];
    int fd = open("/proc/self/uid_map", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = 0;
    unsigned long a, b, c;
    return sscanf(buf, "%lu %lu %lu", &a, &b, &c) == 3 && a == 0 && b == 0 && c >= 4294967295UL;
}

/* ---------- 1. zygote: libraries ---------- */

/* The GPU process is forked from Chromium's unsandboxed zygote (no exec), so a constructor in the GPU process itself never
 * runs; the one in the zygote does, and the child inherits the loaded libraries. */
__attribute__((constructor)) static void zygote_preload(void) {
    if (!(cmdline_has("--type=zygote") && in_initial_userns())) return;
    /* Mesa's default EGL platform here is X11 through Xwayland (DRI3), which needs libxcb files and the X socket inside the
     * sandbox. The surfaceless platform needs only the render node. Set in the zygote, so only the processes it forks (the
     * GPU process) get it, not the programs the browser launches. */
    setenv("EGL_PLATFORM", "surfaceless", 0);
    void *egl = dlopen("libEGL.so.1", RTLD_NOW | RTLD_GLOBAL);
    dlopen("libGLESv2.so.2", RTLD_NOW | RTLD_GLOBAL);
    if (egl) {
        /* a client-extension query makes glvnd read /usr/share/glvnd/egl_vendor.d and load libEGL_mesa */
        const char *(*q)(void *, int) = dlsym(egl, "eglQueryString");
        if (q) q(0, 0x3055 /* EGL_EXTENSIONS */);
    }
    static const char *const libs[] = { "dri/msm_dri.so", "libgbm.so.1", "libdrm.so.2", "/usr/lib/gbm/dri_gbm.so", 0 };
    for (int i = 0; libs[i]; i++) {
        char path[128];
        void *h = dlopen(libs[i], RTLD_LAZY | RTLD_GLOBAL);
        if (!h) { snprintf(path, sizeof path, "/usr/lib/%s", libs[i]); dlopen(path, RTLD_LAZY | RTLD_GLOBAL); }
    }
}

/* ---------- 2. GPU process: snapshot before the sandbox ---------- */

#define MAXN 16
static int active;                                       /* set once the snapshot exists */
static struct { char path[64]; int fd; } nodes[MAXN];    /* render nodes, opened read-write */
static int nnodes;
static struct { char path[96]; int fd; } files[MAXN];    /* sysfs files, as memfds */
static int nfiles;
static struct { char path[96]; struct stat st; } stats[MAXN * 2];
static int nstats;
static struct { char name[32]; unsigned char type; ino_t ino; } dents[MAXN];
static int ndents;
static int helper_sock = -1;                              /* socket to the opener helper */
static char vnodes[4][32];                                 /* iris decoder nodes the helper may open */
static int nvnodes;
static pthread_mutex_t helper_mu = PTHREAD_MUTEX_INITIALIZER;
static struct { char path[96]; char target[160]; } links[MAXN];   /* readlink() answers */
static int nlinks;

static void add_stat(const char *path) {
    struct stat st;
    if (nstats < MAXN * 2 && stat(path, &st) == 0) {
        snprintf(stats[nstats].path, sizeof stats[nstats].path, "%s", path);
        stats[nstats++].st = st;
    }
}

static void add_file(const char *path) {
    int in = open(path, O_RDONLY | O_CLOEXEC);
    if (in < 0 || nfiles >= MAXN) { if (in >= 0) close(in); return; }
    int m = (int)syscall(SYS_memfd_create, "phone-gpu", 0);
    if (m >= 0) {
        char buf[4096];
        ssize_t n;
        while ((n = read(in, buf, sizeof buf)) > 0) if (write(m, buf, n) != n) break;
        snprintf(files[nfiles].path, sizeof files[nfiles].path, "%s", path);
        files[nfiles++].fd = m;
    }
    close(in);
}


/* ---------- opener helper (V4L2 decoder nodes) ---------- */

struct vreq { unsigned id; int flags; };

static void helper_loop(int sock) {
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() == 1) _exit(0);
    for (;;) {
        struct vreq req;
        if (recv(sock, &req, sizeof req, 0) != (ssize_t)sizeof req) _exit(0);   /* the GPU process is gone */
        int fd = -1, err = EACCES;
        if (req.id < (unsigned)nvnodes) {
            fd = open(vnodes[req.id], O_RDWR | (req.flags & (O_NONBLOCK | O_CLOEXEC)));
            err = fd < 0 ? errno : 0;
        }
        char cbuf[CMSG_SPACE(sizeof(int))];
        memset(cbuf, 0, sizeof cbuf);
        struct iovec iov = { &err, sizeof err };
        struct msghdr m;
        memset(&m, 0, sizeof m);
        m.msg_iov = &iov; m.msg_iovlen = 1;
        if (fd >= 0) {
            m.msg_control = cbuf; m.msg_controllen = sizeof cbuf;
            struct cmsghdr *c = CMSG_FIRSTHDR(&m);
            c->cmsg_level = SOL_SOCKET; c->cmsg_type = SCM_RIGHTS; c->cmsg_len = CMSG_LEN(sizeof(int));
            memcpy(CMSG_DATA(c), &fd, sizeof fd);
        }
        sendmsg(sock, &m, 0);
        if (fd >= 0) close(fd);
    }
}

static void start_helper(void) {
    for (int i = 0; i < 64 && nvnodes < 4; i++) {
        char p[64], name[64] = {0};
        snprintf(p, sizeof p, "/sys/class/video4linux/video%d/name", i);
        int f = open(p, O_RDONLY | O_CLOEXEC);
        if (f < 0) continue;
        ssize_t n = read(f, name, sizeof name - 1);
        close(f);
        if (n > 0 && strstr(name, "qcom-iris-decoder")) snprintf(vnodes[nvnodes++], sizeof vnodes[0], "/dev/video%d", i);
    }
    if (!nvnodes) return;
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET, 0, sv)) { nvnodes = 0; return; }
    pid_t pid = fork();
    if (pid < 0) { close(sv[0]); close(sv[1]); nvnodes = 0; return; }
    if (pid == 0) {
        close(sv[0]);
        if (sv[1] != 3) { dup2(sv[1], 3); close(sv[1]); }
        syscall(SYS_close_range, 4, ~0U, 0);
        signal(SIGPIPE, SIG_DFL);
        helper_loop(3);
        _exit(0);
    }
    close(sv[1]);
    fcntl(sv[0], F_SETFD, FD_CLOEXEC);
    helper_sock = sv[0];
}

/* ask the helper for vnodes[id]; returns an fd, or -1 with errno */
static int helper_open(unsigned id, int flags) {
    struct vreq req = { id, flags };
    int err = EIO, fd = -1;
    pthread_mutex_lock(&helper_mu);
    if (send(helper_sock, &req, sizeof req, MSG_NOSIGNAL) == (ssize_t)sizeof req) {
        char cbuf[CMSG_SPACE(sizeof(int))];
        struct iovec iov = { &err, sizeof err };
        struct msghdr m;
        memset(&m, 0, sizeof m);
        m.msg_iov = &iov; m.msg_iovlen = 1; m.msg_control = cbuf; m.msg_controllen = sizeof cbuf;
        if (recvmsg(helper_sock, &m, MSG_CMSG_CLOEXEC) >= 0) {
            struct cmsghdr *c = CMSG_FIRSTHDR(&m);
            if (err == 0 && c && c->cmsg_type == SCM_RIGHTS) memcpy(&fd, CMSG_DATA(c), sizeof fd);
            else if (err == 0) err = EIO;
        }
    }
    pthread_mutex_unlock(&helper_mu);
    if (fd < 0) errno = err;
    return fd;
}

static void snapshot(void) {
    start_helper();
    DIR *d = opendir("/dev/dri");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d)) != 0 && ndents < MAXN) {
        if (e->d_name[0] == '.') continue;
        snprintf(dents[ndents].name, sizeof dents[ndents].name, "%s", e->d_name);
        dents[ndents].type = e->d_type;
        dents[ndents++].ino = e->d_ino;
        char p[96];
        snprintf(p, sizeof p, "/dev/dri/%s", e->d_name);
        struct stat st;
        if (stat(p, &st) != 0) continue;
        add_stat(p);
        char sp[96];
        snprintf(sp, sizeof sp, "/sys/dev/char/%u:%u/device/drm", major(st.st_rdev), minor(st.st_rdev));
        add_stat(sp);
        snprintf(sp, sizeof sp, "/sys/dev/char/%u:%u/device/uevent", major(st.st_rdev), minor(st.st_rdev));
        add_file(sp);
        snprintf(sp, sizeof sp, "/sys/dev/char/%u:%u/device/subsystem", major(st.st_rdev), minor(st.st_rdev));
        if (nlinks < MAXN) {
            ssize_t n = readlink(sp, links[nlinks].target, sizeof links[nlinks].target - 1);
            if (n > 0) { links[nlinks].target[n] = 0; snprintf(links[nlinks].path, sizeof links[nlinks].path, "%s", sp); nlinks++; }
        }
        if ((!strncmp(e->d_name, "renderD", 7) || !strncmp(e->d_name, "card", 4)) && nnodes < MAXN) {
            int fd = open(p, O_RDWR | O_CLOEXEC);
            if (fd >= 0) { snprintf(nodes[nnodes].path, sizeof nodes[nnodes].path, "%s", p); nodes[nnodes++].fd = fd; }
        }
    }
    closedir(d);
    add_stat("/dev/dri");
    for (int i = 0; i < nvnodes; i++) add_stat(vnodes[i]);
    /* Mesa builds its EGL device list on the first query and keeps it: ask now, while /dev/dri can be listed.
     * No EGL display is initialised here (that is what starts Mesa's threads). */
    void *egl = dlopen("libEGL.so.1", RTLD_NOW | RTLD_GLOBAL);
    if (egl) {
        unsigned (*qdev)(int, void **, int *) = dlsym(egl, "eglQueryDevicesEXT");
        void *(*gpa)(const char *) = dlsym(egl, "eglGetProcAddress");
        if (!qdev && gpa) qdev = gpa("eglQueryDevicesEXT");
        void *devs[8]; int nd = 0;
        if (qdev) qdev(8, devs, &nd);
    }
    active = 1;
}

/* The sandbox hook of the GPU process calls dlopen("libvulkan.so.1") as its first step, just before it engages seccomp:
 * that call is the point used here. */
static void *(*real_dlopen)(const char *, int);
static int snap_done;

void *dlopen(const char *name, int flags) {
    if (!real_dlopen) real_dlopen = dlsym(RTLD_NEXT, "dlopen");
    if (!snap_done && name && strstr(name, "libvulkan.so.1") && cmdline_has("--type=gpu-process")) {
        snap_done = 1;
        snapshot();
    }
    return real_dlopen(name, flags);
}

/* ---------- 3. GPU process: answer those paths from the snapshot ---------- */

static int node_fd(const char *path) {
    for (int i = 0; i < nnodes; i++) if (!strcmp(path, nodes[i].path)) return nodes[i].fd;
    return -1;
}

static int serve_open(const char *path, int flags) {
    for (int i = 0; i < nvnodes && helper_sock >= 0; i++)
        if (!strcmp(path, vnodes[i])) return helper_open(i, flags);
    int fd = node_fd(path);
    if (fd >= 0) return (int)fcntl(fd, (flags & O_CLOEXEC) ? F_DUPFD_CLOEXEC : F_DUPFD, 3);
    for (int i = 0; i < nfiles; i++)
        if (!strcmp(path, files[i].path)) {
            lseek(files[i].fd, 0, SEEK_SET);
            return (int)fcntl(files[i].fd, (flags & O_CLOEXEC) ? F_DUPFD_CLOEXEC : F_DUPFD, 3);
        }
    return -2;
}

static int serve_stat(const char *path, struct stat *st) {
    for (int i = 0; i < nstats; i++) if (!strcmp(path, stats[i].path)) { *st = stats[i].st; return 0; }
    return -2;
}

static int do_openat(int dirfd, const char *path, int flags, mode_t mode) {
    if (active && path && path[0] == '/' && (flags & O_ACCMODE) != O_WRONLY && !(flags & (O_CREAT | O_DIRECTORY))) {
        int r = serve_open(path, flags);
        if (r != -2) return r;
    }
    return (int)syscall(SYS_openat, dirfd, path, flags, mode);
}

int openat(int dirfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | __O_TMPFILE)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); }
    return do_openat(dirfd, path, flags, mode);
}
int openat64(int dirfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | __O_TMPFILE)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); }
    return do_openat(dirfd, path, flags, mode);
}
int open(const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | __O_TMPFILE)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); }
    return do_openat(AT_FDCWD, path, flags, mode);
}
int open64(const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | __O_TMPFILE)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); }
    return do_openat(AT_FDCWD, path, flags, mode);
}

/* the _FORTIFY_SOURCE entry points of open() */
int __open_2(const char *path, int flags) { return do_openat(AT_FDCWD, path, flags, 0); }
int __open64_2(const char *path, int flags) { return do_openat(AT_FDCWD, path, flags, 0); }
int __openat_2(int dirfd, const char *path, int flags) { return do_openat(dirfd, path, flags, 0); }
int __openat64_2(int dirfd, const char *path, int flags) { return do_openat(dirfd, path, flags, 0); }

static int do_fstatat(int dirfd, const char *path, void *stv, int flags) {
    struct stat *st = stv;   /* struct stat64 has the same layout on aarch64 */
    if (active && path && path[0] == '/' && serve_stat(path, st) == 0) return 0;
    return (int)syscall(SYS_newfstatat, dirfd, path, st, flags);
}
int fstatat(int dirfd, const char *restrict path, struct stat *restrict st, int flags) { return do_fstatat(dirfd, path, st, flags); }
int fstatat64(int dirfd, const char *restrict path, struct stat64 *restrict st, int flags) { return do_fstatat(dirfd, path, st, flags); }
int stat(const char *restrict path, struct stat *restrict st) { return do_fstatat(AT_FDCWD, path, st, 0); }
int stat64(const char *restrict path, struct stat64 *restrict st) { return do_fstatat(AT_FDCWD, path, st, 0); }
int lstat(const char *restrict path, struct stat *restrict st) { return do_fstatat(AT_FDCWD, path, st, AT_SYMLINK_NOFOLLOW); }
int lstat64(const char *restrict path, struct stat64 *restrict st) { return do_fstatat(AT_FDCWD, path, st, AT_SYMLINK_NOFOLLOW); }

/* libdrm finds a device's bus type with readlink(".../device/subsystem") */
static ssize_t serve_readlink(const char *path, char *buf, size_t size) {
    for (int i = 0; i < nlinks; i++)
        if (!strcmp(path, links[i].path)) {
            size_t n = strlen(links[i].target);
            if (n > size) n = size;
            memcpy(buf, links[i].target, n);
            return (ssize_t)n;
        }
    return -2;
}
ssize_t readlinkat(int dirfd, const char *restrict path, char *restrict buf, size_t size) {
    if (active && path && path[0] == '/') { ssize_t r = serve_readlink(path, buf, size); if (r != -2) return r; }
    return syscall(SYS_readlinkat, dirfd, path, buf, size);
}
ssize_t readlink(const char *restrict path, char *restrict buf, size_t size) { return readlinkat(AT_FDCWD, path, buf, size); }

/* libdrm reads the sysfs files with fopen(), whose internal open() cannot be interposed */
FILE *fopen(const char *path, const char *mode) {
    if (active && path && mode && mode[0] == 'r' && !strchr(mode, '+')) {
        int fd = serve_open(path, 0);
        if (fd >= 0) { FILE *f = fdopen(fd, "r"); if (f) return f; close(fd); }
    }
    FILE *(*real)(const char *, const char *) = dlsym(RTLD_NEXT, "fopen");
    return real(path, mode);
}
FILE *fopen64(const char *path, const char *mode) {
    if (active && path && mode && mode[0] == 'r' && !strchr(mode, '+')) {
        int fd = serve_open(path, 0);
        if (fd >= 0) { FILE *f = fdopen(fd, "r"); if (f) return f; close(fd); }
    }
    FILE *(*real)(const char *, const char *) = dlsym(RTLD_NEXT, "fopen64");
    return real(path, mode);
}

/* /dev/dri listing (libdrm's drmGetDevices2 does opendir + readdir) */
#define FAKE_MAGIC 0x70686f6eU
struct fake_dir { unsigned magic; int pos; struct dirent ent; };

DIR *opendir(const char *path) {
    if (active && path && !strcmp(path, "/dev/dri")) {
        struct fake_dir *f = calloc(1, sizeof *f);
        if (f) { f->magic = FAKE_MAGIC; return (DIR *)f; }
    }
    DIR *(*real)(const char *) = dlsym(RTLD_NEXT, "opendir");
    return real(path);
}
static struct dirent *fake_next(struct fake_dir *f) {
    if (f->pos >= ndents) return 0;
    memset(&f->ent, 0, sizeof f->ent);
    f->ent.d_ino = dents[f->pos].ino;
    f->ent.d_type = dents[f->pos].type;
    snprintf(f->ent.d_name, sizeof f->ent.d_name, "%s", dents[f->pos].name);
    f->ent.d_reclen = sizeof f->ent;
    f->pos++;
    return &f->ent;
}
struct dirent *readdir(DIR *d) {
    if (d && ((struct fake_dir *)d)->magic == FAKE_MAGIC) return fake_next((struct fake_dir *)d);
    struct dirent *(*real)(DIR *) = dlsym(RTLD_NEXT, "readdir");
    return real(d);
}
struct dirent64 *readdir64(DIR *d) {
    if (d && ((struct fake_dir *)d)->magic == FAKE_MAGIC) return (struct dirent64 *)fake_next((struct fake_dir *)d);
    struct dirent64 *(*real)(DIR *) = dlsym(RTLD_NEXT, "readdir64");
    return real(d);
}
int closedir(DIR *d) {
    if (d && ((struct fake_dir *)d)->magic == FAKE_MAGIC) { free(d); return 0; }
    int (*real)(DIR *) = dlsym(RTLD_NEXT, "closedir");
    return real(d);
}

/* ---------- 3b. fcntl(F_DUPFD_QUERY) ---------- */

/* Mesa asks "do these two descriptors share one open file description?" with fcntl(F_DUPFD_QUERY) (Linux 6.10), and falls back
 * to kcmp(). The GPU seccomp policy knows neither (SIGSYS, the process dies). Descriptors for one render node here all come
 * from the single descriptor opened before the sandbox, so two descriptors of the same device node are the same description:
 * answer 1 for those, 0 (different) otherwise, which only costs Mesa a duplicate device object. */
#define PHONE_F_DUPFD_QUERY 1027
static int fcntl_impl(int fd, int cmd, long arg) {
    if (cmd == PHONE_F_DUPFD_QUERY && active) {
        struct stat a, b;
        if (fstat(fd, &a) || fstat((int)arg, &b)) { errno = EBADF; return -1; }
        return a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_rdev == b.st_rdev && S_ISCHR(a.st_mode);
    }
    return (int)syscall(SYS_fcntl, fd, cmd, arg);
}
int fcntl(int fd, int cmd, ...) { va_list ap; va_start(ap, cmd); long arg = va_arg(ap, long); va_end(ap); return fcntl_impl(fd, cmd, arg); }
int fcntl64(int fd, int cmd, ...) { va_list ap; va_start(ap, cmd); long arg = va_arg(ap, long); va_end(ap); return fcntl_impl(fd, cmd, arg); }

/* ---------- 4. worker thread priority ---------- */

/* Pid 0 means "the calling thread" for sched_setscheduler(), so for the caller itself the call goes out in the form the
 * seccomp policy allows (RestrictSchedTarget). Another thread as target would crash the process (SIGSYS): EPERM instead,
 * the priority stays normal, which Mesa tolerates. */
int pthread_setschedparam(pthread_t th, int policy, const struct sched_param *param) {
    if (!pthread_equal(th, pthread_self())) return EPERM;
    long r = syscall(SYS_sched_setscheduler, 0, policy, param);
    return r < 0 ? errno : 0;
}

int sched_setscheduler(pid_t pid, int policy, const struct sched_param *param) {
    if (pid != 0 && pid == (pid_t)syscall(SYS_gettid)) pid = 0;
    return (int)syscall(SYS_sched_setscheduler, pid, policy, param);
}
