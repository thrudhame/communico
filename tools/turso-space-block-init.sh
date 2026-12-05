#!/bin/sh
# PID 1 inside tsp-block, never on the CT. Virtio serial identifies disks.
set -eu
export PATH=/bin:/sbin

exit_guest() {
  rc=$?
  trap - EXIT
  if [ "$rc" -eq 0 ]; then echo 'TSP outcome=ok'; else echo "TSP outcome=failed rc=$rc"; fi
  sync
  poweroff -f
}

get_disk() {
  expected=$1
  match=
  for dev in /sys/block/vd*; do
    if [ "$(cat "$dev/serial")" = "$expected" ]; then
      test -z "$match" || return 1
      match=/dev/${dev##*/}
    fi
  done
  test -b "$match" || return 1
  printf '%s\n' "$match"
}

as_tester() { /bin/as-uid --reuid 1000 --regid 1000 --clear-groups -- "$@"; }

preflight() {
  as_tester fill-probe fill /fixture/work
  as_tester fill-probe probe /fixture/work
  as_tester rm /fixture/work/filler
  as_tester fill-probe write /fixture/work
}

run_guest() {
  trap exit_guest EXIT
  mount -t devtmpfs devtmpfs /dev
  mount -t proc proc /proc
  mount -t sysfs sysfs /sys
  hostname tsp-block
  modprobe virtio_blk
  modprobe ext4
  modprobe dm-log-writes
  modprobe dm-snapshot
  proof=$(get_disk tsp-proof)
  data=$(get_disk tsp-fixture)
  test "$proof" != "$data"
  test "$(blockdev --getsize64 "$data")" -eq $((64 * 1024 * 1024))
  mount -t ext4 -o nodiscard "$proof" /proof
  echo "TSP target=$data extent=$(blockdev --getsize64 "$data") proof=$proof dm-log-writes=loaded"
  chown 1000:1000 /proof/t /proof/out
  export TMPDIR=/proof/t DENO_DIR=/proof/t/deno TURSO_TMPDIR=/proof/t
  export HOME=/proof/t NO_COLOR=1
  if grep -qw tsp_mode=replay /proc/cmdline; then
    (cd /proof && sha256sum -c inputs.sha256)
    workload=$(sed -n 's/.*tsp_workload=\([^ ]*\).*/\1/p' /proc/cmdline)
    /bin/python3 -B /replay.py "$data" "$(get_disk tsp-log)" "$(get_disk tsp-replay)" "$(get_disk tsp-cow)" "$workload"
    sync
    umount /proof
    return
  fi
  case "$(cat /proc/cmdline)" in
    *tsp_mode=preflight*) format_fixture; preflight ;;
    *tsp_mode=full*tsp_workload=cold-open*) cold_full ;;
    *tsp_mode=full*) format_fixture; full ;;
    *) return 1 ;;
  esac
  sync
  umount /fixture /proof
}

format_fixture() {
  /sbin/mke2fs -qt ext4 -L tsp-fixture -F -m 0 -E lazy_itable_init=0,lazy_journal_init=0 "$data"
  mount_fixture
  mkdir -p /fixture/work/store
  chown 1000:1000 /fixture/work /fixture/work/store
}

mount_fixture() {
  mount -t ext4 -o data=ordered,nodelalloc,nodiscard "$data" /fixture
  test "$(stat -c %d /fixture)" != "$(stat -c %d /proof)"
}

pressure_fixture() {
  flow=$1
  rc=0
  as_tester strace -o "/proof/out/syscalls-$flow" -f -y -s 8 \
    -e trace=fallocate,pwrite64,pwritev,pwritev2,ftruncate,fsync,fdatasync \
    -E LD_PRELOAD=/proof/barrier.so /proof/deno run --no-config --cached-only \
    --allow-read --allow-write --allow-env --allow-ffi \
    --allow-sys=uid,umask,ca,statfs /proof/fixture.js "$flow" || rc=$?
  grep -m 1 -E 'pwrite64\([^<]*</fixture/work/store/data\.db>.*= -1 ENOSPC' \
    "/proof/out/syscalls-$flow" || { echo 'TSP missing kernel ENOSPC on the main reservation'; return 1; }
  return "$rc"
}

cold_fixture() {
  trace=/proof/out/syscalls-$1
  cold_rc=0
  as_tester strace -o "$trace" -ff -y -s 8 \
    -e trace=%file,write,writev,pwrite64,pwritev,pwritev2,fallocate,ftruncate,fsync,fdatasync,syncfs,mmap \
    -E LD_PRELOAD=/proof/barrier.so /proof/deno run --no-config --cached-only \
    --allow-read --allow-write --allow-env --allow-ffi \
    --allow-sys=uid,umask,ca,statfs /proof/fixture.js "$1" || cold_rc=$?
  cat "$trace".* > "$trace" || return 1
  rm "$trace".*
  return "$cold_rc"
}

cold_seed() {
  format_fixture
  rc=0
  cold_fixture cold-seed || rc=$?
  test "$rc" -eq 73 || { printf 'TSP cold seed did not reach commit sync: %s\n' "$rc"; return 1; }
  as_tester rm /proof/out/cold-cut-armed
  as_tester touch /fixture/work/.store.communico.lock
  as_tester fill-probe fill /fixture/work
  umount /fixture
  dd if="$data" of="$seed" bs=1M conv=fsync
  sha256sum "$seed" | awk '{print $1}' > /proof/out/filled.sha256
}

cold_restore() {
  dd if="$seed" of="$data" bs=1M conv=fsync || return 1
  test "$(sha256sum "$data" | awk '{print $1}')" = "$filled" || return 1
  mount_fixture || return 1
  as_tester fill-probe probe /fixture/work
}

cold_read_proof() {
  lock=/fixture/work/.store.communico.lock
  lock_inode=$(stat -c %i "$lock") || return 1
  cold_fixture "$1" || return 1
  test "$(stat -c %i "$lock")" = "$lock_inode" || return 1
  awk -v shrink="${2-}" -f /proof/cold-syscalls.awk "/proof/out/syscalls-$1" || return 1
  echo "TSP $1 syscall oracle=ok"
}

cold_tail_proof() {
  # Do this on a clone, without repeating the destructive controls on it.
  as_tester rm /fixture/work/filler || return 1
  wal=/fixture/work/store/data.db-wal
  prefix=$(stat -c %s "$wal") || return 1
  sha256sum /fixture/work/store/data.db "$wal" /fixture/work/store/data.db-log > /proof/out/prefix.sha256 || return 1
  as_tester sh -c 'printf partial >> "$1"' sh "$wal" || return 1
  as_tester fill-probe fill /fixture/work || return 1
  as_tester fill-probe probe /fixture/work || return 1
  cold_read_proof cold-tail "$prefix" || return 1
  test "$(stat -c %s "$wal")" = "$prefix" || return 1
  sha256sum -c /proof/out/prefix.sha256 || return 1
  echo "TSP exact committed prefix=$prefix bytes"
}

cold_absent_proof() {
  test "$(stat -c %s /fixture/work/store/data.db-wal)" = 0 || return 1
  test "$(stat -c %s /fixture/work/store/data.db-log)" = 0 || return 1
  as_tester rm /fixture/work/store/data.db-wal /fixture/work/store/data.db-log || return 1
  as_tester fill-probe fill /fixture/work || return 1
  as_tester fill-probe probe /fixture/work || return 1
  cold_read_proof cold-absent || return 1
  as_tester fill-probe probe /fixture/work
}

cold_full() {
  (cd /proof && sha256sum -c inputs.sha256)
  seed=$(get_disk tsp-seed)
  test "$seed" != "$data" && test "$seed" != "$proof"
  test "$(blockdev --getsize64 "$seed")" -eq "$(blockdev --getsize64 "$data")"
  if ! grep -qw tsp_seed=restored /proc/cmdline; then cold_seed; fi
  filled=$(cat /proof/out/filled.sha256)
  test "$(sha256sum "$seed" | awk '{print $1}')" = "$filled"
  echo "TSP immutable filled image sha256=$filled"
  cold_restore
  verdict=0
  cold_read_proof cold-managed || verdict=1
  # Repeat from another process while the same filler remains in place.
  cold_read_proof cold-repeat || verdict=1
  as_tester fill-probe probe /fixture/work
  umount /fixture
  # A default open can already have overwritten some backed pages before
  # ENOSPC. Each default process starts with a byte-identical filled image.
  for mode in cold-legacy cold-legacy-repeat; do
    cold_restore
    rc=0
    cold_fixture "$mode" || rc=$?
    test "$rc" -ne 0
    grep -m 1 -E 'pwrite(v|64)\([^<]*</fixture/work/store/data\.db>.*= -1 ENOSPC' \
      "/proof/out/syscalls-$mode" || return 1
    umount /fixture
  done
  cold_restore
  as_tester rm /fixture/work/filler
  retry_ok=0
  cold_fixture cold-retry && retry_ok=1
  if test "$retry_ok" -eq 1; then
    cold_absent_proof || verdict=1
  else
    verdict=1
  fi
  umount /fixture
  # This control must read the seed successfully even on the unchanged parent.
  cold_restore
  as_tester rm /fixture/work/filler
  cold_fixture cold-legacy-retry || return 1
  umount /fixture
  cold_restore
  cold_tail_proof || verdict=1
  test "$(sha256sum "$seed" | awk '{print $1}')" = "$filled"
  return "$verdict"
}

full() {
  (cd /proof && sha256sum -c inputs.sha256)
  verdict=0
  pressure_fixture pressure || verdict=1
  as_tester mv /proof/out/acks.json /proof/out/acks-retry.json
  umount /fixture
  format_fixture
  pressure_fixture pressure-cold || verdict=1
  # The ownership lock must be released, but the filler must survive opening
  # the failed checkpoint's image in a fresh process.
  filler=$(stat -c %i /fixture/work/filler)
  as_tester /proof/deno run --no-config --cached-only --allow-read --allow-write \
    --allow-env --allow-ffi --allow-sys=uid,umask,ca,statfs /proof/fixture.js cold || verdict=1
  test "$(stat -c %i /fixture/work/filler)" = "$filler"
  return "$verdict"
}

run_guest
