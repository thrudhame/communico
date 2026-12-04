#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

static int armed(void) {
    const char *arm = getenv("CHECKPOINT_FAULT_ARM");
    const int saved = errno;
    int result = arm && access(arm, F_OK) == 0;
    errno = saved;
    return result;
}

static int fdpath(int fd, char path[PATH_MAX]) {
    char link[64];
    snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
    ssize_t length = readlink(link, path, PATH_MAX - 1);
    if (length < 0) return 0;
    path[length] = '\0';
    return 1;
}

static uint64_t blocks(const char *base, const char *suffix) {
    char path[PATH_MAX];
    struct stat buf;
    if (snprintf(path, sizeof path, "%s%s", base, suffix) >= (int) sizeof path) abort();
    if (stat(path, &buf) == 0) return (uint64_t) buf.st_blocks * 512;
    if (errno == ENOENT) return 0;
    abort();
}

/* Independent block trace on the synchronous Linux test backend. Trace only
 * the armed DB's syscalls; the trace itself lives outside its Store. */
static void trace(int fd, const char *operation, int64_t pos, uint64_t length,
                  int64_t result) {
    const char *output = getenv("CHECKPOINT_TRACE");
    const char *base = getenv("CHECKPOINT_TRACE_DB");
    if (!output || !base || !armed()) return;
    const int saved = errno;
    char path[PATH_MAX];
    size_t prefix = strlen(base);
    if (fdpath(fd, path) && strncmp(path, base, prefix) == 0) {
        const char *suffix = path + prefix;
        if (!*suffix || !strcmp(suffix, "-wal") || !strcmp(suffix, "-log")) {
            int out = open(output, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
            if (out < 0) abort();
            int rc = dprintf(out, "%s %s %" PRId64 " %" PRIu64 " %" PRId64
                " %d %" PRIu64 " %" PRIu64 " %" PRIu64 "\n",
                operation, *suffix ? suffix + 1 : "db", pos, length, result,
                result < 0 ? saved : 0, blocks(base, ""), blocks(base, "-wal"),
                blocks(base, "-log"));
            if (rc < 0 || close(out) < 0) abort();
        }
    }
    errno = saved;
}

/* Fault only native writes to one designated fd path, only while armed. */
static int fail(int fd, const char *operation) {
    const char *target = getenv("CHECKPOINT_FAULT_PATH");
    const char *kind = getenv("CHECKPOINT_FAULT_OPERATION");
    if (!target || !kind || strcmp(kind, operation) || !armed()) return 0;

    const int saved = errno;
    char path[PATH_MAX];
    if (fdpath(fd, path) && !strcmp(path, target)) {
        fprintf(stderr, "injected ENOSPC: %s %s\n", operation, path);
        errno = ENOSPC;
        return 1;
    }
    errno = saved;
    return 0;
}

/* Reservation initializes holes with zero blocks. Only fault the subsequent
 * pager backfill in the authoritative-WAL control. */
static int fail_write(int fd, const void *data, size_t size) {
    const char *kind = getenv("CHECKPOINT_FAULT_OPERATION");
    if (kind && !strcmp(kind, "backfill")) {
        const unsigned char *bytes = data;
        for (size_t i = 0; i < size; i++) {
            if (bytes[i]) return fail(fd, "backfill");
        }
        return 0;
    }
    return fail(fd, "pwrite");
}

#define WRITE(name, offset) \
ssize_t name(int fd, const void *data, size_t size, offset pos) { \
    ssize_t (*next)(int, const void *, size_t, offset) = dlsym(RTLD_NEXT, #name); \
    ssize_t rc = fail_write(fd, data, size) ? -1 : next(fd, data, size, pos); \
    trace(fd, "pwrite", pos, size, rc); \
    return rc; \
}

#define WRITEV(name, offset) \
ssize_t name(int fd, const struct iovec *vec, int count, offset pos) { \
    ssize_t (*next)(int, const struct iovec *, int, offset) = dlsym(RTLD_NEXT, #name); \
    ssize_t rc = fail(fd, "pwritev") ? -1 : next(fd, vec, count, pos); \
    uint64_t size = 0; \
    for (int i = 0; i < count; i++) size += vec[i].iov_len; \
    trace(fd, "pwritev", pos, size, rc); \
    return rc; \
}

#define TRUNCATE(name, offset) \
int name(int fd, offset length) { \
    int (*next)(int, offset) = dlsym(RTLD_NEXT, #name); \
    int rc = next(fd, length); \
    trace(fd, "truncate", 0, length, rc); \
    return rc; \
}

#define ALLOCATE(name, offset) \
int name(int fd, int mode, offset pos, offset length) { \
    int (*next)(int, int, offset, offset) = dlsym(RTLD_NEXT, #name); \
    int rc = next(fd, mode, pos, length); \
    trace(fd, mode & FALLOC_FL_PUNCH_HOLE ? "punch" : "allocate", pos, length, rc); \
    return rc; \
}

WRITE(pwrite, off_t)
WRITE(pwrite64, off64_t)
WRITEV(pwritev, off_t)
WRITEV(pwritev64, off64_t)
TRUNCATE(ftruncate, off_t)
TRUNCATE(ftruncate64, off64_t)
ALLOCATE(fallocate, off_t)
ALLOCATE(fallocate64, off64_t)
