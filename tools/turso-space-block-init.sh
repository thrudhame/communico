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
    /bin/python3 -B /replay.py "$data" "$(get_disk tsp-log)" "$(get_disk tsp-replay)" "$(get_disk tsp-cow)"
    sync
    umount /proof
    return
  fi
  format_fixture
  test "$(stat -c %d /fixture)" != "$(stat -c %d /proof)"
  case "$(cat /proc/cmdline)" in
    *tsp_mode=preflight*) preflight ;;
    *tsp_mode=full*) full ;;
    *) return 1 ;;
  esac
  sync
  umount /fixture /proof
}

format_fixture() {
  /sbin/mke2fs -qt ext4 -L tsp-fixture -F -m 0 -E lazy_itable_init=0,lazy_journal_init=0 "$data"
  mount -t ext4 -o data=ordered,nodelalloc,nodiscard "$data" /fixture
  mkdir -p /fixture/work/store
  chown 1000:1000 /fixture/work /fixture/work/store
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
