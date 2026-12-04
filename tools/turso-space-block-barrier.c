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
}
#else
/* The preload changes only when the independent pressure process runs. The
 * original syscall always runs; strace records the kernel's own return. */
static void before_reservation(int fd, const void *data, size_t length, uint64_t pos) {
    static const char database[] = "/fixture/work/store/data.db";
    const int saved = errno;
    if (access("/proof/out/armed", F_OK) == 0) {
        struct stat st;
        struct statvfs fs;
        char link[64], path[PATH_MAX];
        snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
        ssize_t n = readlink(link, path, sizeof path - 1);
        if (n == (ssize_t)(sizeof database - 1) && !memcmp(path, database, sizeof database - 1)
            && fstat(fd, &st) == 0 && fstatvfs(fd, &fs) == 0
            && zero_tail_block(data, length, fs.f_bsize, pos, st.st_size)) {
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
    before_reservation(fd, data, size, pos); \
    return next(fd, data, size, pos); \
}

WRITE(pwrite, off_t)
WRITE(pwrite64, off64_t)
#endif
