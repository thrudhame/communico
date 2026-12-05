// Linux test-only preload. Run each native fixture in its own process.
#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <limits.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

static char roots[2][PATH_MAX];
static int64_t live, peak, overlap, attempts, by_root[2];
static unsigned fault;
static _Thread_local int sampling;

static int in_root(const char *name) {
    for (int i = 0; i < 2; ++i) {
        size_t len = strlen(roots[i]);
        if (len && !strncmp(name, roots[i], len) && name[len] == '/')
            return i;
    }
    return -1;
}

static int fd_name(int fd, char name[PATH_MAX]) {
    char link[64];
    name[0] = 0;
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t len = readlink(link, name, PATH_MAX - 1);
    if (len < 0) return -1;
    name[len] = 0;
    return in_root(name);
}

static int path_owner(const char *path) {
    if (sampling || !roots[0][0]) return -1;
    const char *tail;
    int fd, end = 0;
    if (sscanf(path, "/proc/self/fd/%d/%n", &fd, &end) == 1 && end) {
        char full[PATH_MAX];
        if (fd_name(fd, full) >= 0) return in_root(full);
        // The permanent root itself is excluded, but its children are not.
        tail = path + end;
        for (int i = 0; i < 2; ++i)
            if (!strcmp(full, roots[i]) && *tail) return i;
    }
    return in_root(path);
}

static int fd_owner(int fd) {
    char name[PATH_MAX];
    return sampling || !roots[0][0] ? -1 : fd_name(fd, name);
}

static int visit(const char *name, const struct stat *st, int type, struct FTW *where) {
    int owner = in_root(name);
    assert(type != FTW_NS && type != FTW_DNR);
    if (where->level && owner >= 0) by_root[owner] += st->st_blocks * 512;
    return 0;
}

static void include_unlinked(void) {
    struct identity { dev_t dev; ino_t ino; } *seen = NULL;
    size_t count = 0;
    DIR *dir = opendir("/proc/self/fd");
    assert(dir);
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (*end || fd < 0 || fd > INT_MAX) continue;
        char name[PATH_MAX];
        int owner = fd_name((int)fd, name);
        struct stat st;
        if (owner < 0 || fstat((int)fd, &st) || st.st_nlink) continue;
        size_t i = 0;
        for (; i < count; ++i)
            if (seen[i].dev == st.st_dev && seen[i].ino == st.st_ino) break;
        if (i == count) {
            void *next = realloc(seen, (count + 1) * sizeof(*seen));
            assert(next);
            seen = next;
            seen[count++] = (struct identity){st.st_dev, st.st_ino};
            by_root[owner] += st.st_blocks * 512;
        }
    }
    closedir(dir);
    free(seen);
}

static void record(int owner, const char *op, int64_t result, int fd) {
    if (owner < 0) return;
    int saved = errno;
    ++sampling;
    by_root[0] = by_root[1] = 0;
    for (int i = 0; i < 2; ++i)
        if (nftw(roots[i], visit, 8, FTW_PHYS) != 0) abort();
    include_unlinked();
    live = by_root[0] + by_root[1];
    if (live > peak) peak = live;
    if (by_root[0] && by_root[1] && live > overlap) overlap = live;
    ++attempts;
    struct stat st;
    int measured = fd >= 0 && fstat(fd, &st) == 0;
    fprintf(stderr, "scratch-witness %s result=%ld errno=%d dev=%lu ino=%lu blocks=%ld roots=%ld,%ld\n",
        op, (long)result, result < 0 ? saved : 0, measured ? (unsigned long)st.st_dev : 0,
        measured ? (unsigned long)st.st_ino : 0, measured ? (long)st.st_blocks : 0,
        (long)by_root[0], (long)by_root[1]);
    --sampling;
    errno = saved;
}

void tsp_watch(const char *first, const char *second) {
    assert(strlen(first) < PATH_MAX && strlen(second) < PATH_MAX);
    strcpy(roots[0], first);
    strcpy(roots[1], second);
    live = peak = overlap = attempts = fault = 0;
}

int64_t tsp_sample(unsigned field) {
    switch (field) {
    case 0: return live;
    case 1: return peak;
    case 2: return overlap;
    case 3: return attempts;
    default: abort();
    }
}

void tsp_fault(unsigned mode) { fault = mode; }

#define NEXT(name, type) (__extension__ ({ type next = dlsym(RTLD_NEXT, #name); assert(next); next; }))
#define OPEN(name) \
    int name(const char *path, int flags, ...) { \
        typedef int (*fn)(const char *, int, ...); \
        int owner = path_owner(path); \
        mode_t mode = 0; \
        if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) { \
            va_list args; va_start(args, flags); mode = va_arg(args, mode_t); va_end(args); \
        } \
        int rc; \
        if (owner >= 0 && (flags & O_CREAT) && fault == 1) { fault = 0; errno = EIO; rc = -1; } \
        else rc = NEXT(name, fn)(path, flags, mode); \
        if (flags & O_CREAT) record(owner, #name, rc, rc); \
        return rc; \
    }
OPEN(open)
OPEN(open64)

int mkdir(const char *path, mode_t mode) {
    typedef int (*fn)(const char *, mode_t);
    int owner = path_owner(path), rc = NEXT(mkdir, fn)(path, mode);
    record(owner, "mkdir", rc, -1);
    return rc;
}

#define PATH_OP(name) \
    int name(const char *path) { \
        typedef int (*fn)(const char *); \
        int owner = path_owner(path), rc = NEXT(name, fn)(path); \
        record(owner, #name, rc, -1); \
        return rc; \
    }
PATH_OP(unlink)
PATH_OP(rmdir)

#define FD_OP(name, signature, args, after) \
    int name signature { \
        typedef int (*fn) signature; \
        int owner = fd_owner(fd), rc = NEXT(name, fn) args; \
        record(owner, #name, rc, after); \
        return rc; \
    }
FD_OP(close, (int fd), (fd), -1)
FD_OP(fsync, (int fd), (fd), fd)
FD_OP(fdatasync, (int fd), (fd), fd)
FD_OP(ftruncate, (int fd, off_t len), (fd, len), fd)
FD_OP(ftruncate64, (int fd, off64_t len), (fd, len), fd)

#define WRITE(name, offset_type) \
    ssize_t name(int fd, const void *buf, size_t len, offset_type offset) { \
        typedef ssize_t (*fn)(int, const void *, size_t, offset_type); \
        int owner = fd_owner(fd); \
        ssize_t rc; \
        if (owner >= 0 && fault == 3) { fault = 0; errno = EIO; rc = -1; } \
        else { \
            if (owner >= 0 && fault == 2) { assert(len == 8192); len /= 2; fault = 3; } \
            rc = NEXT(name, fn)(fd, buf, len, offset); \
        } \
        record(owner, #name, rc, fd); \
        return rc; \
    }
WRITE(pwrite, off_t)
WRITE(pwrite64, off64_t)

#define WRITEV(name, offset_type) \
    ssize_t name(int fd, const struct iovec *iov, int count, offset_type offset) { \
        typedef ssize_t (*fn)(int, const struct iovec *, int, offset_type); \
        int owner = fd_owner(fd); \
        ssize_t rc = NEXT(name, fn)(fd, iov, count, offset); \
        record(owner, #name, rc, fd); \
        return rc; \
    }
WRITEV(pwritev, off_t)
WRITEV(pwritev64, off64_t)
