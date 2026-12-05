#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

static bool zero_tail_block(const void *data, size_t length, size_t block, uint64_t pos, uint64_t eof) {
    if (!block || length != block || pos < eof || pos % block) return false;
    const unsigned char *bytes = data;
    for (size_t i = 0; i < length; i++) {
        if (bytes[i]) return false;
    }
    return true;
}

static bool wal_commit_frame(const struct iovec *iov, int count) {
    for (int i = 0; i < count; i++) {
        const unsigned char *frame = iov[i].iov_base;
        // The second big-endian u32 is nonzero only on a commit frame.
        if (iov[i].iov_len >= 24 && (frame[4] || frame[5] || frame[6] || frame[7])) return true;
    }
    return false;
}

static bool wal_commit_written(const struct iovec *iov, int count, ssize_t bytes) {
    if (bytes <= 0) return false;
    for (int i = 0; i < count; i++) {
        if ((size_t)bytes < iov[i].iov_len) return false;
        bytes -= iov[i].iov_len;
    }
    return bytes == 0 && wal_commit_frame(iov, count);
}

static bool cold_cut_ready(bool committed, bool is_wal, int sync_result) {
    return committed && is_wal && sync_result == 0;
}

static const char *wal_sync_label(unsigned completed) {
    if (completed == 0) return "before-wal-sync";
    if (completed == 1) return "before-backfill-wal-sync";
    return NULL;
}

#ifdef TSP_TEST_BARRIER
#include <assert.h>
int main(void) {
    const unsigned char zeros[4] = {0};
    const unsigned char payload[4] = {0, 0, 0, 1};
    assert(zero_tail_block(zeros, 4, 4, 8, 8));
    assert(!zero_tail_block(zeros, 4, 4, 4, 8));
    assert(!zero_tail_block(zeros, 4, 4, 9, 8));
    assert(!zero_tail_block(zeros, 3, 4, 8, 8));
    assert(!zero_tail_block(payload, 4, 4, 8, 8));
    unsigned char frame[24] = {0, 0, 0, 1};
    struct iovec iov = {.iov_base = frame, .iov_len = sizeof frame};
    assert(!wal_commit_frame(&iov, 1));
    frame[7] = 2;
    assert(wal_commit_frame(&iov, 1));
    assert(wal_commit_written(&iov, 1, sizeof frame));
    assert(!wal_commit_written(&iov, 1, sizeof frame - 1));
    assert(!wal_commit_written(&iov, 1, -1));
    assert(!wal_commit_written(&iov, 1, sizeof frame + 1));
    assert(cold_cut_ready(true, true, 0));
    assert(!cold_cut_ready(false, true, 0));
    assert(!cold_cut_ready(true, false, 0));
    assert(!cold_cut_ready(true, true, -1));
    assert(!strcmp(wal_sync_label(0), "before-wal-sync"));
    assert(!strcmp(wal_sync_label(1), "before-backfill-wal-sync"));
    assert(wal_sync_label(2) == NULL);
}
#else
static const char database[] = "/fixture/work/store/data.db";
static const char parent[] = "/fixture/work/store";
static const char wal[] = "/fixture/work/store/data.db-wal";
static const char log_file[] = "/fixture/work/store/data.db-log";
static _Thread_local bool spilled, tail_synced, commit_seen, wal_retired, log_retired;
static _Thread_local unsigned wal_syncs;
static _Thread_local bool cold_commit_seen;
// The Deno fixture arms on its own thread; the scoped checkpoint runs on a
// native worker. After arming, only that synchronous lane touches these files.
static _Atomic bool replay_armed;
static _Atomic bool first_append_armed;
static _Thread_local bool first_log_write_seen;
static _Thread_local int pending_zero = -1;

static bool identifies(int fd, const char *expected) {
    char link[64], path[PATH_MAX];
    snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
    ssize_t n = readlink(link, path, sizeof path);
    return n >= 0 && (size_t)n == strlen(expected) && !memcmp(path, expected, n);
}

void tsp_mark(const char *label) {
    const int saved = errno;
    struct sockaddr_un address = {.sun_family = AF_UNIX, .sun_path = "/proof/t/replay-mark"};
    int socket_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    char buffer[128], ack;
    int length = snprintf(buffer, sizeof buffer, "%s\n", label);
    if (socket_fd < 0 || length < 0 || (size_t)length >= sizeof buffer
        || connect(socket_fd, (struct sockaddr *)&address, sizeof address) != 0
        || write(socket_fd, buffer, length) != length || read(socket_fd, &ack, 1) != 1
        || ack != 'Y' || close(socket_fd) != 0) {
        dprintf(STDERR_FILENO, "TSP rejected mark=%s errno=%d\n", label, errno);
        abort();
    }
    if (!strcmp(label, "checkpoint-start")) replay_armed = true;
    if (!strcmp(label, "checkpoint-end")) replay_armed = false;
    if (!strcmp(label, "first-append-start")) first_append_armed = true;
    if (!strcmp(label, "first-append-ack")) first_append_armed = false;
    if (dprintf(STDERR_FILENO, "TSP mark=%s\n", label) < 0) abort();
    errno = saved;
}

static void first_log_write(int fd) {
    if (first_append_armed && !first_log_write_seen && identifies(fd, log_file)) {
        tsp_mark("before-first-log-write");
        first_log_write_seen = true;
    }
}

static bool is_main_tail(int fd, const void *data, size_t length, uint64_t pos) {
    struct stat st;
    struct statvfs fs;
    return identifies(fd, database) && fstat(fd, &st) == 0 && fstatvfs(fd, &fs) == 0
        && zero_tail_block(data, length, fs.f_bsize, pos, st.st_size);
}

/* The preload changes only when the independent pressure process runs. The
 * original syscall always runs; strace records the kernel's own return. */
static void before_reservation(int fd, const void *data, size_t length, uint64_t pos) {
    const int saved = errno;
    if (access("/proof/out/armed", F_OK) == 0 && is_main_tail(fd, data, length, pos)) {
        struct stat st;
        if (fstat(fd, &st) == 0) {
            if (unlink("/proof/out/armed") != 0) abort();
            if (dprintf(STDERR_FILENO, "TSP before-main-reservation eof=%jd pos=%ju length=%ju\n",
                        (intmax_t)st.st_size, (uintmax_t)pos, (uintmax_t)length) < 0) abort();
            for (size_t i = 0; i < 2; i++) {
                pid_t child = fork();
                if (child < 0) abort();
                if (child == 0) {
                    execl("/bin/fill-probe", "fill-probe", i == 0 ? "fill" : "probe", "/fixture/work", NULL);
                    _exit(127);
                }
                int status;
                if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status)) abort();
            }
        }
    }
    errno = saved;
}

#define WRITE(name, offset) \
ssize_t name(int fd, const void *data, size_t size, offset pos) { \
    ssize_t (*next)(int, const void *, size_t, offset) = dlsym(RTLD_NEXT, #name); \
    const int saved = errno; \
    bool tail = replay_armed && !tail_synced && is_main_tail(fd, data, size, pos); \
    first_log_write(fd); \
    errno = saved; \
    before_reservation(fd, data, size, pos); \
    ssize_t n = next(fd, data, size, pos); \
    if (tail && n >= 0 && (size_t)n == size) pending_zero = fd; \
    return n; \
}

WRITE(pwrite, off_t)
WRITE(pwrite64, off64_t)

ssize_t pwritev(int fd, const struct iovec *iov, int count, off_t pos) {
    ssize_t (*next)(int, const struct iovec *, int, off_t) = dlsym(RTLD_NEXT, "pwritev");
    const int before = errno;
    first_log_write(fd);
    errno = before;
    ssize_t n = next(fd, iov, count, pos);
    const int saved = errno;
    if (identifies(fd, wal) && wal_commit_written(iov, count, n)
        && access("/proof/out/cold-cut-armed", F_OK) == 0) {
        cold_commit_seen = true;
    }
    if (replay_armed && n > 0 && identifies(fd, wal)) {
        if (wal_commit_frame(iov, count)) {
            if (!spilled || !tail_synced) {
                dprintf(STDERR_FILENO, "TSP unexpected WAL commit offset=%jd spill=%d synced-tail=%d\n",
                        (intmax_t)pos, spilled, tail_synced);
                abort();
            }
            commit_seen = true;
        } else if (!spilled) {
            spilled = true;
            tsp_mark("spill");
        }
    }
    errno = saved;
    return n;
}

static const char *sync_before(int fd) {
    if (first_append_armed) {
        if (identifies(fd, parent)) return "before-first-dir-sync";
        if (identifies(fd, log_file)) return "before-first-log-sync";
    }
    if (!replay_armed) return NULL;
    if (identifies(fd, wal)) {
        if (wal_retired) return "before-wal-retire-sync";
        if (commit_seen) {
            const char *label = wal_sync_label(wal_syncs);
            if (label == NULL) abort();
            return label;
        }
    }
    if (commit_seen && identifies(fd, database)) return "before-db-sync";
    if (log_retired && identifies(fd, log_file)) return "before-log-retire-sync";
    return NULL;
}

static void sync_after(int fd, const char *before) {
    if (pending_zero == fd && !tail_synced) {
        if (!spilled || commit_seen) abort();
        tail_synced = true;
        pending_zero = -1;
        tsp_mark("zero-tail-synced");
    }
    if (before != NULL) {
        if (!strcmp(before, "before-wal-sync") || !strcmp(before, "before-backfill-wal-sync")) wal_syncs++;
        char after[64];
        snprintf(after, sizeof after, "after-%s", before + strlen("before-"));
        tsp_mark(after);
    }
}

#define SYNC(name) \
int name(int fd) { \
    int (*next)(int) = dlsym(RTLD_NEXT, #name); \
    const int saved = errno; \
    const char *before = sync_before(fd); \
    if (before != NULL) tsp_mark(before); \
    errno = saved; \
    int rc = next(fd); \
    if (cold_cut_ready(cold_commit_seen, identifies(fd, wal), rc)) { \
        dprintf(STDERR_FILENO, "TSP cold cut after WAL commit sync, before DB backfill\n"); \
        _exit(73); \
    } \
    if (rc == 0 && (replay_armed || first_append_armed)) sync_after(fd, before); \
    return rc; \
}
SYNC(fsync)
SYNC(fdatasync)

#define TRUNCATE(name, offset) \
int name(int fd, offset length) { \
    int (*next)(int, offset) = dlsym(RTLD_NEXT, #name); \
    const int saved = errno; \
    bool retire_wal = replay_armed && !length && identifies(fd, wal); \
    bool retire_log = replay_armed && !length && identifies(fd, log_file); \
    if (retire_wal) tsp_mark("before-wal-retire"); \
    if (retire_log) tsp_mark("before-log-retire"); \
    errno = saved; \
    int rc = next(fd, length); \
    if (rc == 0 && retire_wal) { wal_retired = true; tsp_mark("after-wal-retire"); } \
    if (rc == 0 && retire_log) { log_retired = true; tsp_mark("after-log-retire"); } \
    return rc; \
}
TRUNCATE(ftruncate, off_t)
TRUNCATE(ftruncate64, off64_t)
#endif
