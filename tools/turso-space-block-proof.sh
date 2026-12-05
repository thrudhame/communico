#!/usr/bin/env bash
# Guest-only. QEMU owns the images; the CT never maps or mounts them.
set -euo pipefail
umask 077
export LC_ALL=C

die() { printf '%s\n' "$*" >&2; exit 1; }

check_environment() {
  [[ $(hostname -s) = communico-core-1 && $(id -un) = tester ]] || die 'requires CT 800 as tester'
  [[ $(realpath -e "${TMPDIR:?set workspace TMPDIR}") = "$workspace/t" ]] || die 'requires workspace TMPDIR'
  [[ $(findmnt -n -o FSTYPE -T "$workspace") = ext4 ]] || die 'requires disk-backed workspace'
  [[ $root = "$workspace/block" && ! -L $2 && -O $root ]] || die 'requires owned sibling block workspace'
  local tool
  for tool in qemu-system-x86_64 cpio depmod mke2fs debugfs gcc busybox \
    strace setpriv e2fsck dmsetup kmod xz deno; do
    command -v "$tool" >/dev/null || die "missing $tool"
  done
}

stage_libraries() {
  local dependency
  # ldd emits paths for both DT_NEEDED entries and the ELF interpreter.
  while read -r dependency; do
    install -D -m 755 "$dependency" "$initrd/$dependency"
  done < <(ldd "$1" | awk '$3 ~ /^\// {print $3} $1 ~ /^\// {print $1}')
}

stage_executable() {
  local exe
  exe=$(command -v "$1")
  install -m 755 "$exe" "$initrd/$2"
  stage_libraries "$exe"
}

stage_initrd() {
  mkdir -p "$initrd"/{bin,sbin,etc,dev,proc,sys,proof,fixture}
  install -m 755 "$(command -v busybox)" "$initrd/bin/busybox"
  local applet
  for applet in sh mount umount poweroff sync hostname mkdir ls cat grep awk \
    stat blockdev rm mv touch chown sha256sum dd head sed; do
    ln -s busybox "$initrd/bin/$applet"
  done
  stage_executable mke2fs sbin/mke2fs
  stage_executable strace bin/strace
  stage_executable setpriv bin/as-uid
  stage_executable e2fsck sbin/e2fsck
  stage_executable dmsetup sbin/dmsetup
  stage_executable kmod sbin/kmod
  ln -s kmod "$initrd/sbin/modprobe"
  install -m 644 /etc/mke2fs.conf "$initrd/etc/mke2fs.conf"
  if [[ $mode = full || $mode = replay ]]; then
    stage_libraries "$(command -v deno)"
    stage_libraries "$library"
  fi
  if [[ $mode = replay ]]; then
    local stdlib
    stdlib=$(python3 -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')
    stage_executable python3 bin/python3
    mkdir -p "$initrd/$(dirname -- "$stdlib")"
    cp -a "$stdlib" "$initrd/$stdlib"
    install -m 644 tools/turso-space-block-replay.py "$initrd/replay.py"
  fi
  mkdir -p "$initrd/lib/modules"
  cp -a "$root/kernel/usr/lib/modules/$release" "$initrd/lib/modules/"
  find "$initrd/lib/modules" -name '*.ko.xz' -exec xz -d -- {} +
  depmod -b "$initrd" "$release"
  install -m 755 tools/turso-space-block-init.sh "$initrd/init"
  gcc -Wall -Wextra -Werror -O2 -o "$initrd/bin/fill-probe" \
    tools/turso-space-block-fill.c
  (cd "$initrd" && find . -print0 | cpio --null -o -H newc --quiet) | gzip -1 > "$run/initrd.gz"
}

stage_proof_disk() {
  local stage=$run/stage
  mkdir -p "$stage/t" "$stage/out"
  if [[ $mode = full || $mode = replay ]]; then
    install -m 755 "$(command -v deno)" "$stage/deno"
    install -m 644 "$library" "$stage/libturso_ffi.so"
    gcc -Wall -Wextra -Werror -O2 -DTSP_TEST_BARRIER \
      -o "$run/barrier-test" tools/turso-space-block-barrier.c
    "$run/barrier-test"
    gcc -Wall -Wextra -Werror -O2 -shared -fPIC \
      -o "$stage/barrier.so" tools/turso-space-block-barrier.c -ldl
    deno bundle --platform=deno --frozen -o "$stage/fixture.js" tools/turso-space-block-fixture.ts
    if [[ $workload = cold-open ]]; then
      sh tools/turso-space-cold-syscalls-test.sh tools/turso-space-cold-syscalls.awk
      install -m 644 tools/turso-space-cold-syscalls.awk "$stage/cold-syscalls.awk"
      if [[ -n $seed_run ]]; then
        cp "$seed_run/out/out/acks.json" "$stage/out/acks.json"
        chmod 644 "$stage/out/acks.json"
        cp "$seed_run/out/out/filled.sha256" "$stage/out/filled.sha256"
        chmod 644 "$stage/out/filled.sha256"
      fi
    fi
    (cd "$stage" && sha256sum libturso_ffi.so barrier.so fixture.js) > "$stage/inputs.sha256"
  fi
  mke2fs -qt ext4 -F -m 0 -L tsp-proof -d "$stage" "$run/proof.img" 224M
}

run_vm() {
  local serial=$run/serial.log
  local disk image identity
  local -a disks=(proof fixture) drives=()
  local -A seen=()
  local seed_arg=''
  if [[ $mode = replay ]]; then disks+=(log replay cow); fi
  if [[ $mode = full && $workload = cold-open ]]; then disks+=(seed); fi
  for disk in "${disks[@]}"; do
    image=$run/$disk.img
    [[ -f $image && ! -L $image && -O $image && $(stat -c %h "$image") = 1 ]] || die 'disk image is not private'
    identity=$(stat -c %d:%i "$image")
    [[ ! ${seen[$identity]+x} ]] || die 'disk identities collide'
    seen[$identity]=1
    local access=''
    if [[ $disk = seed && -n $seed_run ]]; then
      seed_arg=tsp_seed=restored
      access=',readonly=on'
    fi
    drives+=(-drive "if=none,format=raw,id=$disk,file=$image,cache=writeback$access"
      -device "virtio-blk-pci,drive=$disk,serial=tsp-$disk")
  done
  qemu-system-x86_64 -name tsp-block -nodefaults -no-user-config -no-reboot \
    -machine q35,accel=tcg -cpu max -smp 2 -m 768 -nic none \
    -display none -monitor none -serial "file:$serial" \
    -kernel "$kernel" -initrd "$run/initrd.gz" \
    -append "console=ttyS0 quiet panic=-1 hostname=tsp-block tsp_mode=$mode tsp_workload=$workload $seed_arg" \
    "${drives[@]}" || return
  mkdir "$run/out" || return
  debugfs -R "rdump /out $run/out" "$run/proof.img" > "$run/extract.log" 2>&1 || return
  tr -d '\r' < "$serial" > "$run/serial.txt" || return
  grep -E '^(TSP |AssertionError:)' "$run/serial.txt" | tail -9 || true
  grep -Fxq 'TSP outcome=ok' "$run/serial.txt"
}

main() {
  [[ $# -ge 2 ]] || die "usage: $0 preflight BLOCK | {full,replay} BLOCK LIB {checkpoint,cold-open} [prior cold-full run]"
  local mode=$1 root workspace run initrd kernel library='' workload=${4:-checkpoint} seed_run=''
  local release=6.12.117+deb13-amd64
  root=$(realpath -e -- "$2")
  workspace=$(dirname -- "$(pwd -P)")
  check_environment "$@"
  case "$mode:$#" in
    preflight:2) ;;
    full:4|full:5|replay:4)
      [[ $workload = checkpoint || $workload = cold-open ]] || die 'unknown workload'
      [[ -f $root/preflight.ok ]] || die 'run preflight first'
      library=$(realpath -e -- "$3")
      [[ $library = "$PWD/.native/libturso_ffi.so" ]] || die 'requires exact tree library'
      if [[ $# = 5 ]]; then
        seed_run=$(realpath -e -- "$5")
        [[ $workload = cold-open && $(dirname -- "$seed_run") = "$root" && -O $seed_run ]] \
          || die 'requires an owned cold-full run in the block workspace'
      fi
      ;;
    *) die "unsupported mode: $mode" ;;
  esac
  kernel=$root/kernel/boot/vmlinuz-$release
  [[ -f $kernel && -d $root/kernel/usr/lib/modules/$release ]] || die 'missing extracted pinned kernel'
  local avail unit required=$((224 + 64 + 64))
  if [[ $mode = full && $workload = cold-open ]]; then
    required=$((required + 64))
  fi
  if [[ $mode = replay ]]; then
    command -v python3 >/dev/null || die 'missing python3'
    required=$((required + 128 + 2 * 64 + 48))
  fi
  read -r avail unit < <(stat -f -c '%a %S' "$root")
  # Require space for both private images at their apparent size, plus initrd and extracted logs.
  ((avail * unit > required * 1024 * 1024)) || die 'not enough space for owned images'
  run=$(mktemp -d "$root/$mode.XXXXXX")
  initrd=$run/init
  printf 'TSP run=%s mode=%s\n' "$run" "$mode"
  truncate -s 64M "$run/fixture.img"
  if [[ $mode = full && $workload = cold-open ]]; then
    if [[ -n $seed_run ]]; then
      cp --sparse=always "$seed_run/seed.img" "$run/seed.img"
    else
      truncate -s 64M "$run/seed.img"
    fi
  fi
  if [[ $mode = replay ]]; then
    python3 -B tools/turso-space-block-replay-test.py
    truncate -s 128M "$run/log.img"
    truncate -s 64M "$run/replay.img" "$run/cow.img"
  fi
  stage_initrd
  stage_proof_disk
  if run_vm; then
    if [[ $mode = preflight ]]; then printf '%s\n' "$run" > "$root/preflight.ok"; fi
  else
    return 1
  fi
}

main "$@"
