#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/statvfs.h>
#include <unistd.h>

static void check(bool ok, const char *operation) {
    if (!ok) {
        perror(operation);
        exit(EXIT_FAILURE);
    }
}

/* Consume the free extents, not just their logical length. Fall back to one
 * block if there is not enough room for the requested extent's metadata. */
static void fill(int directory) {
    int filler = openat(directory, "filler", O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    check(filler >= 0, "open filler");
    struct statvfs fs;
    off_t end = 0;
    for (;;) {
        check(fstatvfs(directory, &fs) == 0, "statvfs filler");
        if (!fs.f_bavail) break;
        off_t request = (off_t)(fs.f_bavail * fs.f_frsize);
        if (fallocate(filler, 0, end, request) < 0) {
            check(errno == ENOSPC, "allocate filler extent");
            request = (off_t)fs.f_frsize;
            check(fallocate(filler, 0, end, request) == 0, "allocate last free block");
        }
        end += request;
    }
    check(fsync(filler) == 0, "sync filler");
    check(close(filler) == 0, "close filler");
}

static void probe(int directory, bool expect_full) {
    struct statvfs fs;
    check(fstatvfs(directory, &fs) == 0, "statvfs probe");
    check((fs.f_bavail == 0) == expect_full, "unexpected f_bavail");
    int fd = openat(directory, "probe", O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    check(fd >= 0, "open allocation probe");
    int rc = fallocate(fd, 0, 0, (off_t)fs.f_frsize);
    int error = rc < 0 ? errno : 0;
    check(expect_full ? error == ENOSPC : rc == 0, "kernel allocation probe");
    check(close(fd) == 0 && unlinkat(directory, "probe", 0) == 0, "remove probe");
    printf("TSP uid=%ju f_bavail=%ju positive-allocation-errno=%d\n",
        (uintmax_t)getuid(), (uintmax_t)fs.f_bavail, error);
}

int main(int argc, char **argv) {
    check(argc == 3 && getuid() == 1000 && !strcmp(argv[2], "/fixture/work"), "wrong probe target or identity");
    int directory = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    check(directory >= 0, "open fixture directory");
    if (!strcmp(argv[1], "fill")) fill(directory);
    else if (!strcmp(argv[1], "probe")) probe(directory, true);
    else if (!strcmp(argv[1], "write")) probe(directory, false);
    else check(false, "unknown probe mode");
    check(close(directory) == 0, "close fixture directory");
}
