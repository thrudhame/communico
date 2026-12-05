# strace -ff -y: each PID has its own file, so syscall arguments are not split
# across unfinished/resumed lines. Ignore activity on the separate proof disk.
function forbidden(line) {
  if (line !~ /\/fixture\//) return 0
  if (line ~ /^(open|openat|openat2)\(/) {
    if (line ~ /O_TRUNC|O_TMPFILE/) return 1
    # The main file and ownership lock are required to pre-exist and their
    # inode, size and block count are checked separately.
    return line ~ /O_CREAT/ && line !~ /"\/fixture\/work\/(store\/data\.db|\.store\.communico\.lock)"/
  }
  if (line ~ /^ftruncate\(.*<\/fixture\/work\/store\/data\.db-wal>, / && length(shrink)) {
    if (line ~ (", " shrink "\\) += 0$")) {
      shrinks++
      return 0
    }
  }
  if (line ~ /^mmap\(/) return line ~ /PROT_WRITE.*MAP_SHARED/
  return line ~ /^(write|writev|pwrite64|pwritev|pwritev2|fallocate|ftruncate|truncate|fsync|fdatasync|syncfs|rename|renameat|renameat2|unlink|unlinkat|link|linkat|symlink|symlinkat|mkdir|mkdirat|rmdir|creat|mknod|mknodat)\(/
}

/^(open|openat|openat2)\(.*"\/fixture\/work\/store\/data\.db".* = [0-9]+<\/fixture\/work\/store\/data\.db>/ { opened++ }
forbidden($0) { print "TSP forbidden cold-read syscall: " $0; bad = 1 }
END {
  if (!opened || shrinks != (length(shrink) ? 1 : 0)) {
    print "TSP invalid syscall witness: main-opens=" opened+0 " shrinks=" shrinks+0
    bad = 1
  }
  exit bad
}
