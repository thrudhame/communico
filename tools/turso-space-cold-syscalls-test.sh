#!/bin/sh
set -eu
oracle=$1
main='openat(AT_FDCWD</>, "/fixture/work/store/data.db", O_RDWR|O_CREAT|O_CLOEXEC, 0666) = 21</fixture/work/store/data.db>'
wal='/fixture/work/store/data.db-wal'
check() { printf '%s\n' "$main" "$@" | awk -f "$oracle"; }
reject() {
  if check "$1" >/dev/null; then echo "oracle accepted $1" >&2; return 1; fi
}
check 'write(9</proof/out/ledger>, "ok", 2) = 2' \
  "openat(AT_FDCWD</>, \"$wal\", O_RDWR) = -1 ENOENT (No such file or directory)"
reject "openat(AT_FDCWD</>, \"$wal\", O_RDWR|O_CREAT, 0666) = -1 ENOSPC (No space left on device)"
reject "pwritev(24<$wal>, [...], 1, 32) = 24"
reject 'fsync(24</fixture/work/store>) = 0'
reject "ftruncate(24<$wal>, 32) = 0"
shrink="ftruncate(24<$wal>, 32) = 0"
printf '%s\n' "$main" "$shrink" | awk -v shrink=32 -f "$oracle"
if printf '%s\n' "$main" "$shrink" "$shrink" | awk -v shrink=32 -f "$oracle" >/dev/null; then exit 1; fi
if printf '%s\n' 'write(1, "ok", 2) = 2' | awk -f "$oracle" >/dev/null; then exit 1; fi
