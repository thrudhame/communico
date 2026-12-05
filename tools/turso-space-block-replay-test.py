"""Synthetic Linux log-writes format and inclusive replay contract tests."""

import importlib.util
import io
from pathlib import Path
import struct
import unittest

spec = importlib.util.spec_from_file_location('replay', Path(__file__).with_name('turso-space-block-replay.py'))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def entry(sector=0, flags=0, data=b'', mark=None):
    name = mark.encode() if mark else b''
    header = struct.pack('<QQQQ', sector, len(data) // r.SECTOR, flags, len(name)) + name
    return header.ljust(r.SECTOR, b'\0') + data


def image(*records):
    superblock = struct.pack('<QQQI', r.MAGIC, 1, len(records), r.SECTOR)
    return io.BytesIO(superblock.ljust(r.SECTOR, b'\0') + b''.join(records))


class ReplayTest(unittest.TestCase):
    def test_flush_and_fua_keep_order_and_overwrite_only_selected_sectors(self):
        a, b = (letter * r.SECTOR for letter in (b'a', b'b'))
        trace = image(entry(1, data=a), entry(flags=r.FLUSH), entry(1, r.FUA, b),
                      entry(flags=r.MARK, mark='dm-log-writes-end'))
        entries = r.decode(trace, trace.getbuffer().nbytes, 4 * r.SECTOR)
        self.assertEqual([e[2] for e in entries], [0, r.FLUSH, r.FUA, r.MARK])
        disk = io.BytesIO(b'_' * 4 * r.SECTOR)
        r.apply(trace, disk, entries, 0, 1)
        self.assertEqual(disk.getvalue(), b'_' * r.SECTOR + a + b'_' * 2 * r.SECTOR)
        r.apply(trace, disk, entries, 2, 3)
        self.assertEqual(disk.getvalue(), b'_' * r.SECTOR + b + b'_' * 2 * r.SECTOR)

    def test_rejects_out_of_range_and_unfinalized_log(self):
        bad = entry(4, data=b'x' * r.SECTOR)
        for trace, error in ((image(bad), 'outside replay disk'),
                             (image(entry(flags=r.FLUSH)), 'not finalized')):
            with self.assertRaisesRegex(ValueError, error):
                r.decode(trace, trace.getbuffer().nbytes, 4 * r.SECTOR)

    def test_cut_set_is_inclusive_and_rejects_retiring_log_before_wal(self):
        mark = lambda name: (0, 0, r.MARK, 0, name)
        barrier = (0, 0, r.FUA, 0, None)
        marks = r.MARKS + ('dm-log-writes-end',)
        trace = [item for label in marks for item in (mark(label), barrier)][:-1]
        names, cuts = r.cut_points(trace)
        for label in r.MARKS[1:]:
            self.assertIn(label, dict(cuts)[names[label]])
        left = names['before-wal-sync']
        self.assertIn('flush-fua', dict(cuts)[left + 1])
        self.assertIn(f'before-barrier-{left + 1}', dict(cuts)[left])
        for i in range(names['ack'] + 1, names['checkpoint-end']):
            if trace[i][2] & (r.FLUSH | r.FUA):
                self.assertIn(i, dict(cuts))
                self.assertIn(i - 1, dict(cuts))
        swapped = list(trace)
        i, j = names['before-wal-retire'], names['before-log-retire']
        swapped[i], swapped[j] = swapped[j], swapped[i]
        with self.assertRaisesRegex(ValueError, 'durability marks missing, duplicated or out of order'):
            r.cut_points(swapped)

    def test_includes_every_write_between_barriers(self):
        mark = lambda name: (0, 0, r.MARK, 0, name)
        trace = [item for label in r.MARKS + ('dm-log-writes-end',)
                 for item in (mark(label), (0, 0, r.FUA, 0, None))][:-1]
        index = 2 * r.MARKS.index('zero-tail-synced')
        trace[index:index] = [(3, 1, 0, 0, None), (4, 1, 0, 0, None)]
        _, cuts = r.cut_points(trace)
        self.assertIn(index, dict(cuts), 'recorded write cut omitted')
        self.assertIn('write', dict(cuts)[index])
        self.assertIn('write', dict(cuts)[index + 1])

    def test_requires_barrier_at_backfill_wal_sync(self):
        trace = [item for label in r.MARKS + ('dm-log-writes-end',)
                 for item in ((0, 0, r.MARK, 0, label), (0, 0, r.FLUSH, 0, None))][:-1]
        del trace[2 * r.MARKS.index('before-backfill-wal-sync') + 1]
        with self.assertRaisesRegex(ValueError, 'no durable I/O at after-backfill-wal-sync'):
            r.cut_points(trace)

    def test_first_append_requires_directory_and_log_barriers_in_order(self):
        trace = [item for label in r.FIRST_APPEND_MARKS + ('dm-log-writes-end',)
                 for item in ((0, 0, r.MARK, 0, label), (0, 0, r.FLUSH, 0, None))][:-1]

        def first_cuts(entries):
            return r.cut_points(entries, r.FIRST_APPEND_MARKS, r.FIRST_APPEND_SYNCS, 'first-append-start')

        names, cuts = first_cuts(trace)
        self.assertIn(names['first-append-start'], dict(cuts))
        for label, mode in zip(r.FIRST_APPEND_MARKS, (
                'first-seed', 'first-optional', 'first-directory', 'first-directory',
                'first-optional', 'first-acked', 'first-acked'), strict=True):
            self.assertEqual(r.first_read_mode(names[label], names), mode)
        for before, after in r.FIRST_APPEND_SYNCS:
            barrier = names[before] + 1
            self.assertIn(barrier, dict(cuts))
            with self.assertRaisesRegex(ValueError, f'no durable I/O at {after}'):
                first_cuts(trace[:barrier] + trace[barrier + 1:])
        directory, write = (names[label] for label in ('after-first-dir-sync', 'before-first-log-write'))
        trace[directory], trace[write] = trace[write], trace[directory]
        with self.assertRaisesRegex(ValueError, 'durability marks missing, duplicated or out of order'):
            first_cuts(trace)


if __name__ == '__main__':
    unittest.main()
