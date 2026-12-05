"""Replay the Linux dm-log-writes v1 format on tsp-block's private disks.

The kernel queues normal writes at PREFLUSH, FUA writes at completion, and
marks independently (Documentation/admin-guide/device-mapper/log-writes.rst).
Follow recorded entry order, not syscall times. Never put mount recovery or
SQL verification writes on the accumulating replay device.
"""

import contextlib
import os
from pathlib import Path
import socket
import stat
import struct
import subprocess
import sys
import threading

SECTOR = 512  # virtio devices in this fixture
MEDIA = 64 * 1024**2
MAGIC = 0x6A736677736872
FLUSH, FUA, DISCARD, MARK, META = (1 << n for n in range(5))
MARKS = (
    'before-ack', 'ack', 'checkpoint-start', 'spill', 'zero-tail-synced',
    'before-wal-sync', 'after-wal-sync', 'before-backfill-wal-sync',
    'after-backfill-wal-sync', 'before-db-sync', 'after-db-sync',
    'before-wal-retire', 'after-wal-retire', 'before-wal-retire-sync',
    'after-wal-retire-sync', 'before-log-retire', 'after-log-retire',
    'before-log-retire-sync', 'after-log-retire-sync', 'checkpoint-end',
)
CHECKPOINT_SYNCS = (
    ('before-ack', 'ack'), ('spill', 'zero-tail-synced'),
    ('before-wal-sync', 'after-wal-sync'), ('before-backfill-wal-sync', 'after-backfill-wal-sync'),
    ('before-db-sync', 'after-db-sync'), ('before-wal-retire-sync', 'after-wal-retire-sync'),
    ('before-log-retire-sync', 'after-log-retire-sync'),
)
FIRST_APPEND_MARKS = (
    'first-append-start', 'before-first-dir-sync', 'after-first-dir-sync',
    'before-first-log-write', 'before-first-log-sync', 'after-first-log-sync', 'first-append-ack',
)
FIRST_APPEND_SYNCS = (
    ('before-first-dir-sync', 'after-first-dir-sync'),
    ('before-first-log-sync', 'after-first-log-sync'),
)
OUT = Path('/proof/out')
SOCK = '/proof/t/replay-mark'
FILESYSTEM = ('-t', 'ext4', '-o', 'data=ordered,nodelalloc,nodiscard')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def decode(log, log_size, media_size):
    """Return (sector, count, flags, payload offset, mark) entries."""
    log.seek(0)
    magic, version, count, sector_size = struct.unpack_from('<QQQI', log.read(SECTOR))
    require((magic, version, sector_size) == (MAGIC, 1, SECTOR), 'invalid dm-log-writes superblock')
    require(0 < count < log_size // SECTOR, 'invalid entry count')
    result = []
    pos = SECTOR
    for _ in range(count):
        log.seek(pos)
        raw = log.read(SECTOR)
        sector, blocks, flags, length = struct.unpack_from('<QQQQ', raw)
        pos += SECTOR
        require(not flags & ~(FLUSH | FUA | DISCARD | MARK | META), 'unknown entry flags')
        require(not flags & DISCARD, 'unexpected discard on nodiscard fixture')
        require(sector + blocks <= media_size // SECTOR, 'entry outside replay disk')
        require(pos + blocks * SECTOR <= log_size, 'entry outside log disk')
        name = None
        if flags & MARK:
            require(flags == MARK and not blocks and 0 < length <= SECTOR - 32, 'invalid mark')
            name = raw[32:32 + length].decode('ascii')
        else:
            require(length == 0 and (blocks or flags & (FLUSH | FUA)), 'invalid block entry')
        result.append((sector, blocks, flags, pos, name))
        pos += blocks * SECTOR
    require(result[-1][-1] == 'dm-log-writes-end', 'log not finalized')
    return result


def cut_points(entries, marks=MARKS, syncs=CHECKPOINT_SYNCS, start='ack'):
    names = {entry[-1]: i for i, entry in enumerate(entries) if entry[-1] is not None}
    required = marks + ('dm-log-writes-end',)
    require(tuple(names) == required and sum(e[-1] is not None for e in entries) == len(required),
            f'durability marks missing, duplicated or out of order: {list(names)}')
    barriers = [i for i, e in enumerate(entries) if e[2] & (FLUSH | FUA)]
    for before, after in syncs:
        require(any(names[before] < i < names[after] for i in barriers), f'no durable I/O at {after}')
    points = {names[name]: [name] for name in marks[marks.index(start):]}
    # Every recorded write, plus both sides of every durability barrier. This
    # includes all per-block main reservation syncs, not just selected marks.
    for i in range(names[start] + 1, names[marks[-1]]):
        if entries[i][1]:
            points.setdefault(i, []).append('write')
        if entries[i][2] & (FLUSH | FUA):
            points.setdefault(i - 1, []).append(f'before-barrier-{i}')
            points.setdefault(i, []).append('flush-fua')
    return names, sorted(points.items())


def apply(log, replay, entries, start, end):
    for sector, blocks, _, pos, _ in entries[start:end + 1]:
        if blocks:
            log.seek(pos)
            data = log.read(blocks * SECTOR)
            require(len(data) == blocks * SECTOR, 'truncated write data')
            replay.seek(sector * SECTOR)
            require(replay.write(data) == len(data), 'short replay write')
    replay.flush()


def run(*command, **kwargs):
    return subprocess.run(command, check=True, **kwargs)


def fixture(mode, **kwargs):
    return run(*fixture_command(mode), **kwargs)


@contextlib.contextmanager
def mounted(device):
    run('mount', *FILESYSTEM, device, '/fixture')
    try:
        yield
    finally:
        run('umount', '/fixture')


@contextlib.contextmanager
def mapped(name, target):
    run('dmsetup', 'create', '--noudevsync', name, '--table', f'0 {MEDIA // SECTOR} {target}')
    try:
        run('dmsetup', 'mknodes', name)
        yield f'/dev/mapper/{name}'
    finally:
        run('dmsetup', 'remove', '--noudevsync', name)


def relay_marks(listener, done, name, marks, expected):
    # Only these proof marks are accepted. No command is delegated to UID 1000.
    while len(marks) < len(expected):
        conn, _ = listener.accept()
        with conn, conn.makefile('rb') as request:
            raw = request.readline(128)
            label = raw.rstrip(b'\n').decode('ascii')
            if done.is_set():
                return
            if label != expected[len(marks)] or not raw.endswith(b'\n'):
                conn.sendall(b'N')
                return
            result = subprocess.run(('dmsetup', 'message', name, '0', 'mark', label))
            conn.sendall(b'Y' if result.returncode == 0 else b'N')
            if result.returncode:
                return
            marks.append(label)


def record(name, device, out, mode, expected):
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(SOCK)
        os.chmod(SOCK, 0o600)
        os.chown(SOCK, 1000, 1000)
        listener.listen()
        done = threading.Event()
        marks = []
        worker = threading.Thread(target=relay_marks, args=(listener, done, name, marks, expected))
        worker.start()
        try:
            with mounted(device), (out / 'record.log').open('wb') as output:
                run('strace', '-f', '-y', '-s', '8', '-o', str(out / 'record-syscalls'),
                    '-e', 'trace=openat,pwrite64,pwritev,pwritev2,ftruncate,fsync,fdatasync',
                    '-E', 'LD_PRELOAD=/proof/barrier.so', *fixture_command(mode),
                    stdout=output, stderr=subprocess.STDOUT)
        finally:
            done.set()
            # Release accept() also when the fixture crashed before the last mark.
            with socket.socket(socket.AF_UNIX) as wake:
                wake.connect(SOCK)
            worker.join()
            os.unlink(SOCK)
    require(tuple(marks) == expected, f'missing or unordered application marks: {marks}')


def check_snapshot(out, label, replay, cow, mode, *, managed=False, lost=False):
    snap = f'tsp-cut-{label}'
    log = out / f'cut-{label}.log'
    with log.open('wb') as output, mapped(snap, f'snapshot {replay} {cow} N 8') as view:
        with mounted(view):
            pass  # Replay the ext4 journal before the read-only consistency check.
        run('e2fsck', '-fn', view, stdout=output, stderr=subprocess.STDOUT)
        with mounted(view):
            result = subprocess.run(fixture_command(mode, managed), stdout=output, stderr=subprocess.STDOUT)
    text = log.read_text()
    if lost:
        require(result.returncode != 0 and 'ACK_LOST replay durable write' in text,
                'skipped-durable-write control did not detect missing ACK')
    else:
        require(result.returncode == 0 and 'integrity=ok' in text, f'cut {label} failed: {text[-500:]}')


def fixture_command(mode, managed=False):
    return ('/bin/as-uid', '--reuid', '1000', '--regid', '1000', '--clear-groups', '--',
            '/proof/deno', 'run', '--no-config', '--cached-only', '--allow-read', '--allow-write',
            '--allow-env', '--allow-ffi', '--allow-sys=uid,umask,ca,statfs', '/proof/fixture.js', mode,
            'managed' if managed else 'default')


def device_size(path):
    require(stat.S_ISBLK(os.stat(path).st_mode), f'not a block device: {path}')
    return int(run('blockdev', '--getsize64', path, stdout=subprocess.PIPE).stdout)


def replay_all(data, log_device, replay_device, cow, workload):
    require(workload in ('checkpoint', 'cold-open'), 'unknown replay workload')
    require(Path('/sys/class/dmi/id/product_name').read_text().strip().startswith('Standard PC'),
            'requires nested QEMU fixture')
    for path, serial in zip((data, log_device, replay_device, cow),
                            ('tsp-fixture', 'tsp-log', 'tsp-replay', 'tsp-cow'), strict=True):
        require(Path(f'/sys/block/{Path(path).name}/serial').read_text().strip() == serial,
                f'wrong virtio serial for {path}')
    require(device_size(data) == device_size(replay_device) == device_size(cow) == MEDIA,
            'fixture, replay and COW extents differ')
    log_size = device_size(log_device)
    managed = workload == 'cold-open'
    if managed:
        replay_case(data, log_device, replay_device, cow, log_size, managed=True, first=True)
    replay_case(data, log_device, replay_device, cow, log_size, managed=managed)


def first_read_mode(point, names):
    if point == names['first-append-start']:
        return 'first-seed'
    if names['after-first-dir-sync'] <= point <= names['before-first-log-write']:
        return 'first-directory'
    if point >= names['after-first-log-sync']:
        return 'first-acked'
    return 'first-optional'


def replay_case(data, log_device, replay_device, cow, log_size, *, managed, first=False):
    out = OUT / 'first-append' if first else OUT
    out.mkdir(exist_ok=True)
    marks, syncs, start = (FIRST_APPEND_MARKS, FIRST_APPEND_SYNCS, 'first-append-start') if first else (
        MARKS, CHECKPOINT_SYNCS, 'ack')
    seed_mode = 'replay-verify-first-seed' if first else 'replay-verify-seed'
    acked_mode = 'replay-verify-first-acked' if first else 'replay-verify-acked'
    expected_rows = 1 if first else 129
    run('mke2fs', '-qt', 'ext4', '-b', '4096', '-F', '-m', '0',
        '-E', 'lazy_itable_init=0,lazy_journal_init=0', data)
    with mounted(data):
        Path('/fixture/work/store').mkdir(parents=True)
        for path in ('/fixture/work', '/fixture/work/store'):
            os.chown(path, 1000, 1000)
        fixture('replay-seed')
        if first:
            for sidecar in ('data.db-wal', 'data.db-log'):
                path = Path('/fixture/work/store') / sidecar
                require(path.stat().st_size == 0, f'seed sidecar is not empty: {path}')
                path.unlink()
    # Pristine unmounted origin copied before recording onto a separate device.
    run('dd', f'if={data}', f'of={replay_device}', 'bs=1M', 'conv=fsync', 'status=none')
    check_snapshot(out, 'seed', replay_device, cow, seed_mode, managed=managed)
    name = f'tsp-log-writes-{os.getpid()}'
    with mapped(name, f'log-writes {data} {log_device}') as device:
        record(name, device, out, 'replay-first-record' if first else 'replay-record', marks)
    with open(log_device, 'rb') as log, open(replay_device, 'r+b', buffering=0) as replay:
        entries = decode(log, log_size, MEDIA)
        names, points = cut_points(entries, marks, syncs, start)
        with (out / 'entries.tsv').open('w') as ledger:
            for i, (sector, blocks, flags, pos, mark) in enumerate(entries):
                print(i, sector, blocks, flags, pos, mark or '-', sep='\t', file=ledger)
        prior = names['first-append-start' if first else 'before-ack']
        apply(log, replay, entries, 0, prior)
        os.fsync(replay.fileno())
        # Same ACK cut, first excluding just the records spanning the ACK write.
        # Both cases start from the same prefix; recovery runs on separate COWs.
        check_snapshot(out, 'ack-skipped', replay_device, cow, acked_mode, managed=managed, lost=True)
        with (out / 'results.tsv').open('w', buffering=1) as results:
            for checked, (point, labels) in enumerate(points, 1):
                apply(log, replay, entries, prior + 1, point)
                os.fsync(replay.fileno())
                mode = f'replay-verify-{first_read_mode(point, names)}' if first else acked_mode
                check_snapshot(out, str(point), replay_device, cow, mode, managed=managed)
                verdict = f'rows={expected_rows} integrity=ok mode={mode}'
                print(point, ','.join(sorted(set(labels))), verdict, sep='\t', file=results)
                print(f'TSP cut={point} checked={checked}/{len(points)} {verdict}', flush=True)
                prior = point
    print(f'TSP replay cuts={len(points)} entries={len(entries)} rows={expected_rows} '
          f'managed={managed} first-append={first} positive-control=ACK_LOST', flush=True)


if __name__ == '__main__':
    replay_all(*sys.argv[1:])
