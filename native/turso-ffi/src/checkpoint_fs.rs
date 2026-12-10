//! Linux descriptor probes for the managed checkpoint backend.
use std::fs::{self, File, OpenOptions};
use std::io;
use std::mem::MaybeUninit;
use std::ops::Range;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;

const FS_NOCOW_FL: libc::c_int = 0x0080_0000;
const FS_PROJINHERIT_FL: libc::c_int = 0x2000_0000;
const EXT4_EXTENTS_FL: libc::c_int = 0x0008_0000;
const EXT4_INLINE_DATA_FL: libc::c_int = 0x1000_0000;
const FIEMAP_EXTENT_LAST: u32 = 1;

// Linux UAPI linux/fiemap.h: the ioctl size describes just the header; the
// one-element inline array is the storage for fm_extent_count = 1.
#[repr(C)]
#[derive(Default)]
struct Fiemap {
    start: u64,
    length: u64,
    flags: u32,
    mapped: u32,
    count: u32,
    reserved: u32,
}

#[repr(C)]
#[derive(Default)]
struct Extent {
    logical: u64,
    physical: u64,
    length: u64,
    reserved64: [u64; 2],
    flags: u32,
    reserved: [u32; 3],
}

#[repr(C)]
struct ExtentQuery {
    header: Fiemap,
    result: Extent,
}

fn first_extent(file: &File, start: u64, length: u64) -> io::Result<Option<Extent>> {
    let mut query = ExtentQuery {
        header: Fiemap {
            start,
            length,
            // Read-only discovery: FIEMAP_FLAG_SYNC can write back delayed
            // allocation before the owning checkpoint has admitted it.
            count: 1,
            ..Fiemap::default()
        },
        result: Extent::default(),
    };
    let rc = unsafe {
        libc::ioctl(
            file.as_raw_fd(),
            libc::_IOWR::<Fiemap>(b'f'.into(), 11),
            &mut query,
        )
    };
    if rc == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok((query.header.mapped == 1).then_some(query.result))
}

pub(crate) fn statfs(file: &File) -> io::Result<libc::statfs> {
    let mut result = MaybeUninit::uninit();
    if unsafe { libc::fstatfs(file.as_raw_fd(), result.as_mut_ptr()) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { result.assume_init() })
}

pub(crate) fn directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
}

fn inode_flags(fd: RawFd) -> io::Result<libc::c_int> {
    // FS_IOC_GETFLAGS encodes a long but the Linux VFS copies an int.
    let mut flags: libc::c_int = 0;
    if unsafe { libc::ioctl(fd, libc::_IOR::<libc::c_long>(b'f'.into(), 1), &mut flags) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(flags)
}

fn prepare_nocow_directory(directory: &File) -> io::Result<bool> {
    let fd = directory.as_raw_fd();
    let mut flags = inode_flags(fd)?;
    // Scan the pinned directory, not a second resolution of the Store path.
    // The caller owns the Store lock and has not yet created any child files.
    let empty = fs::read_dir(format!("/proc/self/fd/{fd}"))?
        .next()
        .transpose()?
        .is_none();
    if !empty || flags & FS_NOCOW_FL != 0 {
        return Ok(false);
    }
    flags |= FS_NOCOW_FL;
    if unsafe { libc::ioctl(fd, libc::_IOW::<libc::c_long>(b'f'.into(), 2), &flags) } == -1 {
        return Err(io::Error::last_os_error());
    }
    directory.sync_all()?;
    Ok(true)
}

fn open_probe(directory: &File) -> io::Result<File> {
    // A killed process cannot leave a probe entry for the Store to sweep.
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            c".".as_ptr(),
            libc::O_RDWR | libc::O_TMPFILE | libc::O_EXCL | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

#[derive(Debug)]
pub(crate) struct Probe {
    pub(crate) allocation_unit: u64,
    pub(crate) in_place: bool,
    pub(crate) prepared_nocow: bool,
    pub(crate) capability: Option<RootCapability>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct RootCapability {
    pub(crate) filesystem: Ext4Capability,
    inode: u64,
}

impl RootCapability {
    pub(crate) fn validate(self, path: &Path) -> io::Result<()> {
        let entry = directory(path)?.metadata()?;
        if (entry.dev(), entry.ino()) != (self.filesystem.device, self.inode) {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "checkpoint Store root changed",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Ext4Capability {
    device: u64,
    block: u64,
    cluster: u64,
}

impl Ext4Capability {
    pub(crate) fn matches_geometry(self, other: Self) -> bool {
        (self.device, self.block) == (other.device, other.block)
    }

    #[cfg(test)]
    pub(crate) fn with_test_cluster(self, cluster: u64) -> Self {
        Self { cluster, ..self }
    }

    fn validate(self, file: &File, entry: &fs::Metadata) -> io::Result<()> {
        validate_random_write_descriptor(file)?;
        let geometry = statfs(file)?;
        if !entry.is_file()
            || entry.dev() != self.device
            || geometry.f_type != libc::EXT4_SUPER_MAGIC
            || filesystem_block(&geometry)? != self.block
            || inode_flags(file.as_raw_fd())? & (EXT4_EXTENTS_FL | EXT4_INLINE_DATA_FL)
                != EXT4_EXTENTS_FL
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "checkpoint descriptor is not on the qualified extent-based ext4 backend",
            ));
        }
        Ok(())
    }

    pub(crate) fn allocation_bound(self) -> u64 {
        // Only one dirty filesystem block can be new per writeback, so at most
        // one data cluster is committed (mballoc speculative preallocations
        // are in-memory only). An allocation inserts one extent and the
        // unwritten writeback path may split at both conversion boundaries.
        // Per insertion ext4_ext_split allocates at most one
        // block per tree level, including possible root growth (max depth 5,
        // ext4_extents.h). A metadata allocation can cost a whole cluster too.
        const MAX_EXTENT_DEPTH: u64 = 5;
        self.cluster * (1 + 3 * MAX_EXTENT_DEPTH)
    }

    fn range_allocation_bound(self, blocks: u64) -> Option<u64> {
        // A map of k new blocks commits at most k clusters (even when
        // rounded at both ends for bigalloc). Fragmentation can require one
        // map/extent insertion per block. An unwritten conversion covers at
        // least one block, with at most two boundary splits per conversion.
        // Charge each block the full single-block bound, without assuming
        // adjacent blocks share data or tree allocations. Overflow cannot fit.
        self.allocation_bound().checked_mul(blocks)
    }
}

fn largest_admitted_run(blocks: u64, mut fits: impl FnMut(u64) -> bool) -> u64 {
    debug_assert!(blocks > 0);
    if blocks == 1 || fits(blocks) {
        return blocks;
    }
    // Bisect the interval after refusal to find the largest fitting size.
    // Always leave one block for the real admission to accept or refuse.
    let (mut low, mut high) = (1, blocks - 1);
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if fits(mid) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    low
}

fn validate_random_write_descriptor(file: &File) -> io::Result<()> {
    // Linux pwrite on O_APPEND appends regardless of the supplied offset.
    let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
    if flags == -1 {
        return Err(io::Error::last_os_error());
    }
    if flags & libc::O_ACCMODE != libc::O_RDWR || flags & libc::O_APPEND != 0 {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "checkpoint requires a read/write nonappend descriptor",
        ));
    }
    Ok(())
}

fn coalesce_ranges(mut ranges: Vec<Range<u64>>) -> Vec<Range<u64>> {
    ranges.sort_unstable_by_key(|range| range.start);
    let mut merged: Vec<Range<u64>> = Vec::new();
    for range in ranges {
        if let Some(last) = merged.last_mut() {
            if range.start <= last.end {
                last.end = last.end.max(range.end);
                continue;
            }
        }
        merged.push(range);
    }
    merged
}

fn change_allocation(file: &File, mode: libc::c_int, range: Range<u64>) -> io::Result<()> {
    // Callers use previously validated, block-aligned ranges within off_t.
    if unsafe {
        libc::fallocate(
            file.as_raw_fd(),
            mode,
            range.start as i64,
            (range.end - range.start) as i64,
        )
    } == -1
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// One file's reversible backing, under the synchronous checkpoint's
/// exclusive file guard. The caller settles/rolls back before releasing it;
/// after possible WAL publication it must not roll back either file.
pub(crate) struct LiveReservation {
    file: Arc<File>,
    capability: Ext4Capability,
    entry: fs::Metadata,
    attempted: Vec<Range<u64>>,
    tail: bool,
    needs_sync: bool,
    fresh_probe: bool,
    #[cfg(test)]
    backing_syncs: usize,
    #[cfg(test)]
    write_override: Option<fn(&File, &[u8], u64) -> io::Result<()>>,
}

impl LiveReservation {
    pub(crate) fn new(file: Arc<File>, capability: Ext4Capability) -> io::Result<Self> {
        let entry = file.metadata()?;
        capability.validate(&file, &entry)?;
        Ok(Self {
            file,
            capability,
            entry,
            attempted: Vec::new(),
            tail: false,
            needs_sync: false,
            fresh_probe: false,
            #[cfg(test)]
            backing_syncs: 0,
            #[cfg(test)]
            write_override: None,
        })
    }

    fn prepare_ranges(&self, ranges: &[Range<u64>]) -> io::Result<(Vec<Range<u64>>, bool)> {
        let mut holes = Vec::new();
        let mut grows = false;
        let block = self.capability.block;
        for range in ranges.iter().filter(|range| !range.is_empty()) {
            grows |= range.end > self.entry.len();
            for hole in live_holes(&self.file, range.clone(), block)? {
                grows |= hole.end > self.entry.len();
                holes.push(hole);
            }
        }
        if grows && !self.tail {
            guard_shrink_to_entry(&self.file, self.entry.len(), block)?;
        }
        Ok((coalesce_ranges(holes), grows))
    }

    pub(crate) fn guard_tail(&self) -> io::Result<()> {
        guard_shrink_to_entry(&self.file, self.entry.len(), self.capability.block)
    }

    pub(crate) fn growth(&self) -> io::Result<u64> {
        Ok(self
            .file
            .metadata()?
            .blocks()
            .saturating_sub(self.entry.blocks())
            * 512)
    }

    #[cfg(test)]
    fn reserve(
        &mut self,
        ranges: &[Range<u64>],
        admit: impl FnMut(u64, u64) -> io::Result<()>,
    ) -> io::Result<()> {
        self.reserve_with_probe(ranges, |_, _| true, admit)
    }

    /// `fits` is a read-only sizing probe; `admit` checks the chosen run
    /// against this file's settled growth and its transient bound. Already
    /// written blocks need no admission. The unused margin is available to
    /// later runs once the current run is synced and measured.
    pub(crate) fn reserve_with_probe(
        &mut self,
        ranges: &[Range<u64>],
        mut fits: impl FnMut(u64, u64) -> bool,
        mut admit: impl FnMut(u64, u64) -> io::Result<()>,
    ) -> io::Result<()> {
        let (holes, grows) = self.prepare_ranges(ranges)?;
        self.back_holes(holes, &mut fits, &mut admit)?;
        // A subsequent authorized external write can grow EOF inside an
        // already written partial block, even when no backing was added.
        self.tail |= grows;
        Ok(())
    }

    fn back_holes(
        &mut self,
        holes: Vec<Range<u64>>,
        fits: &mut impl FnMut(u64, u64) -> bool,
        admit: &mut impl FnMut(u64, u64) -> io::Result<()>,
    ) -> io::Result<()> {
        let block = self.capability.block;
        if holes.is_empty() {
            return Ok(());
        }
        let mut zeros = Vec::new();
        let mut before = self.file.metadata()?.blocks();
        for hole in holes {
            let mut offset = hole.start;
            while offset < hole.end {
                let growth = before.saturating_sub(self.entry.blocks()) * 512;
                let (blocks, bound) = if self.fresh_probe {
                    // The first extent of a newly created unlinked inode fits
                    // inside the inode. Conversion of its only block cannot
                    // split it. Never apply this exemption to a live file.
                    (1, self.capability.cluster)
                } else {
                    let blocks = largest_admitted_run((hole.end - offset) / block, |n| {
                        self.capability
                            .range_allocation_bound(n)
                            .is_some_and(|bound| fits(growth, bound))
                    });
                    let bound = self
                        .capability
                        .range_allocation_bound(blocks)
                        .expect("selected bound fits u64");
                    (blocks, bound)
                };
                let end = offset + blocks * block;
                admit(growth, bound)?;
                // A failing allocation or write can still change mappings
                // and EOF. Restore ownership even if neither call succeeds.
                self.attempted.push(offset..end);
                self.tail |= end > self.entry.len();
                self.needs_sync = true;
                self.fresh_probe = false;
                // Write only a true hole. Preallocating an unwritten extent
                // could merge with a neighbor before buffered conversion and
                // let ext4 zero/convert the neighbor as part of writeback.
                self.write_zero_range(&mut zeros, offset..end)?;
                #[cfg(test)]
                {
                    self.backing_syncs += 1;
                }
                self.file.sync_all()?;
                let after = self.file.metadata()?.blocks();
                if after.saturating_sub(before) * 512 > bound {
                    return Err(io::Error::new(
                        io::ErrorKind::Unsupported,
                        "checkpoint allocation exceeded its filesystem bound",
                    ));
                }
                before = after;
                offset = end;
            }
            if !live_holes(&self.file, hole, block)?.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "checkpoint allocation did not establish written coverage",
                ));
            }
        }
        Ok(())
    }

    fn write_zero_range(&self, zeros: &mut Vec<u8>, range: Range<u64>) -> io::Result<()> {
        const MAX_WRITE: u64 = 1024 * 1024;
        let mut offset = range.start;
        let chunk = (range.end - offset).min(MAX_WRITE) as usize;
        zeros.resize(zeros.len().max(chunk), 0);
        while offset < range.end {
            let len = (range.end - offset).min(chunk as u64) as usize;
            self.write_backing(&zeros[..len], offset)?;
            offset += len as u64;
        }
        Ok(())
    }

    fn write_backing(&self, zeros: &[u8], offset: u64) -> io::Result<()> {
        #[cfg(test)]
        if let Some(write) = self.write_override {
            return write(&self.file, zeros, offset);
        }
        self.file.write_all_at(zeros, offset)
    }

    // Restore data coverage and EOF, not ext4's internal tree shape. A live
    // metadata leaf can survive punching; the caller measures actual blocks.
    pub(crate) fn rollback(&mut self) -> io::Result<()> {
        if self.attempted.is_empty() && !self.tail && !self.needs_sync {
            return Ok(());
        }
        let eof = self.entry.len();
        let rounded = eof.next_multiple_of(self.capability.block);
        let holes = coalesce_ranges(std::mem::take(&mut self.attempted));
        let mut first_error = None;
        for hole in holes {
            let interior = hole.start..hole.end.min(rounded);
            if interior.is_empty() {
                continue;
            }
            let result = self.punch_entry_hole(interior.clone());
            if let Err(err) = result {
                self.attempted.push(interior);
                first_error.get_or_insert(err);
            }
        }
        if self.tail {
            // The guard proved all pre-existing mappings beyond the partial
            // entry block were absent. Even an equal-size ext4 truncate here
            // can release an allocation left off-EOF by a failed syscall.
            if let Err(err) = self.file.set_len(eof) {
                first_error.get_or_insert(err);
            }
        }
        if let Err(err) = self.file.sync_all() {
            first_error.get_or_insert(err);
        }
        match first_error {
            Some(err) => Err(err),
            None => {
                self.tail = false;
                self.needs_sync = false;
                Ok(())
            }
        }
    }

    fn punch_entry_hole(&self, hole: Range<u64>) -> io::Result<()> {
        if self.file.metadata()?.len() < hole.end {
            // A sparse partial entry block survives shrink. Give its entire
            // block an in-EOF punch: a punch crossing EOF may round to the
            // kernel page size, not the filesystem block size.
            debug_assert!(self.tail);
            self.file.set_len(hole.end)?;
        }
        change_allocation(
            &self.file,
            libc::FALLOC_FL_KEEP_SIZE | libc::FALLOC_FL_PUNCH_HOLE,
            hole,
        )
    }
}

/// Find the filesystem blocks in a write span which have no mapping at all.
/// An extent with unproven overwrite semantics is neither coverage nor a hole
/// that the checkpoint can allocate and punch on abort. Call on a descriptor
/// whose mapping is stable under the caller's exclusive ownership.
fn live_holes(file: &File, range: Range<u64>, block: u64) -> io::Result<Vec<Range<u64>>> {
    if range.is_empty() {
        return Ok(Vec::new());
    }
    let end = range
        .end
        .checked_next_multiple_of(block)
        .filter(|&end| end <= i64::MAX as u64)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid checkpoint range"))?;
    let mut cursor = range.start / block * block;
    let mut holes = Vec::new();
    while cursor < end {
        let Some(extent) = first_extent(file, cursor, end - cursor)? else {
            holes.push(cursor..end);
            break;
        };
        let extent_end = extent
            .logical
            .checked_add(extent.length)
            .filter(|&at| at > cursor);
        if !extent.logical.is_multiple_of(block)
            || !extent.length.is_multiple_of(block)
            || extent_end.is_none()
            || extent.logical >= end
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "unusable checkpoint extent geometry",
            ));
        }
        // Accept only written, initialized, unshared extents. LAST merely
        // reports end of the map; all other flags require backend-specific proof.
        if extent.physical == 0 || extent.flags & !FIEMAP_EXTENT_LAST != 0 {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "checkpoint range contains an unqualified extent",
            ));
        }
        if cursor < extent.logical {
            holes.push(cursor..extent.logical);
        }
        cursor = extent_end.expect("validated extent end");
    }
    Ok(holes)
}

fn written_extent_start(file: &File, length: u64) -> io::Result<Option<u64>> {
    match live_holes(file, 0..length, length) {
        Ok(holes) if holes.is_empty() => {
            Ok(first_extent(file, 0, length)?.map(|extent| extent.physical))
        }
        Ok(_) => Ok(None),
        Err(err) if err.kind() == io::ErrorKind::Unsupported => Ok(None),
        Err(err) => Err(err),
    }
}

fn probe_overwrite(directory: &File, plan: &ProbePlan) -> io::Result<(u64, bool)> {
    let file = Arc::new(open_probe(directory)?);
    let fs_block = plan.block;
    let entry = file.metadata()?.blocks();
    let mut reserved = None;
    if plan.btrfs {
        file.write_all_at(&[0x43], 0)?;
        file.sync_all()?;
    } else {
        let mut attempt = LiveReservation::new(
            file.clone(),
            Ext4Capability {
                device: plan.device,
                block: fs_block,
                cluster: plan.bytes,
            },
        )?;
        attempt.fresh_probe = true;
        attempt.reserve_with_probe(&[0..1], |_, _| true, |_, _| Ok(()))?;
        reserved = Some(attempt);
    }
    let unit = (file.metadata()?.blocks().saturating_sub(entry) * 512).max(fs_block);
    // Verify the backend can attest a shrink boundary as well as a written
    // mapping. An opaque/unsupported range query cannot authorize tail growth.
    guard_shrink_to_entry(&file, 1, fs_block)?;
    // A whole filesystem block avoids an inline/tail-only test. The observed
    // unit describes this fresh allocation; a backend must still qualify the
    // descriptor and ranges it actually holds before publishing a checkpoint.
    let mut data = vec![0x62; fs_block as usize];
    file.write_all_at(&data, 0)?;
    file.sync_all()?;
    let before = written_extent_start(&file, fs_block)?;
    data.fill(0xa7);
    file.write_all_at(&data, 0)?;
    file.sync_all()?;
    let after = written_extent_start(&file, fs_block)?;
    let in_place = before.is_some() && before == after;
    data.fill(0);
    file.read_exact_at(&mut data, 0)?;
    if let Some(mut attempt) = reserved {
        attempt.rollback()?;
    }
    Ok((unit, in_place && data.iter().all(|&byte| byte == 0xa7)))
}

pub(crate) struct ProbePlan {
    pub(crate) bytes: u64,
    device: u64,
    inode: u64,
    block: u64,
    btrfs: bool,
}

impl ProbePlan {
    pub(crate) fn encode(&self) -> String {
        serde_json::json!([self.bytes, self.device, self.inode, self.block, self.btrfs]).to_string()
    }

    pub(crate) fn decode(encoded: &str) -> Option<Self> {
        let (bytes, device, inode, block, btrfs) = serde_json::from_str(encoded).ok()?;
        Some(Self {
            bytes,
            device,
            inode,
            block,
            btrfs,
        })
    }
}

pub(crate) fn filesystem_block(geometry: &libc::statfs) -> io::Result<u64> {
    u64::try_from(geometry.f_bsize)
        .ok()
        .filter(|bytes| bytes.is_power_of_two())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid filesystem block size"))
}

fn ext4_probe_bytes(block: u64, unclamped_free_blocks: Option<u64>) -> u64 {
    // EXT4_MAX_CLUSTER_LOG_SIZE in fs/ext4/ext4.h. A project quota can clamp
    // f_bfree in filesystem blocks rather than clusters. Without that clamp,
    // ext4_statfs reports a multiple of its (power of two) cluster ratio.
    // The lowest set bit is an upper bound, not the measured allocation unit.
    const MAX_CLUSTER: u64 = 1 << 30;
    match unclamped_free_blocks {
        Some(free) if free != 0 => (free & free.wrapping_neg())
            .saturating_mul(block)
            .min(MAX_CLUSTER),
        _ => MAX_CLUSTER,
    }
}

#[derive(Debug)]
pub(crate) struct ScratchBound {
    best: Ext4Capability,
    measured: bool,
}

impl ScratchBound {
    pub(crate) fn new(dir: &File, measured: Option<Ext4Capability>) -> io::Result<Self> {
        let pinned = scratch_filesystem(dir)?;
        if let Some(best) = measured.filter(|m| pinned.matches_geometry(*m)) {
            return Ok(Self {
                best,
                measured: true,
            });
        }
        let cluster = scratch_cluster_bound(dir, pinned)?.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::Unsupported,
                "no unclamped ext4 scratch geometry",
            )
        })?;
        Ok(Self {
            best: Ext4Capability { cluster, ..pinned },
            measured: false,
        })
    }

    pub(crate) fn refresh(&mut self, dir: &File) -> io::Result<Ext4Capability> {
        if !self.measured && self.best.cluster > self.best.block {
            let pinned = scratch_filesystem(dir)?;
            if !self.best.matches_geometry(pinned) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "scratch geometry changed",
                ));
            }
            if let Some(cluster) = scratch_cluster_bound(dir, pinned)? {
                self.best.cluster = self.best.cluster.min(cluster);
            }
        }
        Ok(self.best)
    }

    pub(crate) fn qualify(&mut self, measured: Ext4Capability) {
        if self.best.matches_geometry(measured) && measured.cluster <= self.best.cluster {
            self.best = measured;
            self.measured = true;
        }
    }

    #[cfg(test)]
    pub(crate) fn set_test_cluster(&mut self, cluster: u64) {
        self.best.cluster = cluster;
    }
}

fn scratch_filesystem(dir: &File) -> io::Result<Ext4Capability> {
    let geometry = statfs(dir)?;
    let block = filesystem_block(&geometry)?;
    if geometry.f_type != libc::EXT4_SUPER_MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "unqualified scratch allocation geometry",
        ));
    }
    Ok(Ext4Capability {
        device: dir.metadata()?.dev(),
        block,
        cluster: 0,
    })
}

fn scratch_cluster_bound(dir: &File, pinned: Ext4Capability) -> io::Result<Option<u64>> {
    if let Some(free) = unclamped_ext4_free_blocks(dir)? {
        return Ok(Some(ext4_probe_bytes(pinned.block, Some(free))));
    }
    // The cluster ratio belongs to the filesystem, not the project. Walk
    // from the pinned directory, never using a different device. This is
    // read-only; actual byte/inode admission still samples the scratch root.
    let mut current = dir.try_clone()?;
    loop {
        let fd = unsafe {
            libc::openat(
                current.as_raw_fd(),
                c"..".as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd == -1 {
            return Ok(None);
        }
        let parent = unsafe { File::from_raw_fd(fd) };
        let here = current.metadata()?;
        let entry = parent.metadata()?;
        if entry.dev() != pinned.device || entry.ino() == here.ino() {
            return Ok(None);
        }
        if !scratch_filesystem(&parent)?.matches_geometry(pinned) {
            return Ok(None);
        }
        if let Some(free) = unclamped_ext4_free_blocks(&parent)? {
            if free != 0 {
                return Ok(Some(ext4_probe_bytes(pinned.block, Some(free))));
            }
        }
        current = parent;
    }
}

fn unclamped_ext4_free_blocks(dir: &File) -> io::Result<Option<u64>> {
    #[cfg(test)]
    if let Some((free, _available, project)) = scratch_observation(dir)? {
        return Ok((!project).then_some(free));
    }
    // ext4_statfs_project can clamp f_bfree and f_bavail independently;
    // neither their values nor their difference can qualify geometry.
    if inode_flags(dir.as_raw_fd())? & FS_PROJINHERIT_FL != 0 {
        return Ok(None);
    }
    let free = statfs(dir)?.f_bfree;
    Ok((inode_flags(dir.as_raw_fd())? & FS_PROJINHERIT_FL == 0).then_some(free))
}

impl Ext4Capability {
    pub(crate) fn scratch_write_bound(self, offset: u64, len: u64) -> u64 {
        if len == 0 {
            return 0;
        }
        (offset % self.block)
            .saturating_add(len)
            .div_ceil(self.block)
            .saturating_mul(self.allocation_bound())
    }

    pub(crate) fn scratch_create_bound(self, mkdir: bool) -> u64 {
        // ext4's large_dir htree has at most three interior levels. An
        // insertion can split one leaf and each level, and on conversion
        // from a linear directory it can add both an index and a data block.
        // Also cover the new directory's first block and inherited xattrs.
        const DX_MAX_LEVELS: u64 = 3;
        (DX_MAX_LEVELS + 2 + u64::from(mkdir) + 1) * self.allocation_bound()
    }
}

#[cfg(test)]
fn scratch_observation(dir: &File) -> io::Result<Option<(u64, u64, bool)>> {
    let entry = dir.metadata()?;
    Ok(SCRATCH_SAMPLE.with(|sample| sample.get().and_then(|fake| fake(entry.dev(), entry.ino()))))
}

#[cfg(test)]
type ScratchSample = fn(u64, u64) -> Option<(u64, u64, bool)>;
#[cfg(test)]
thread_local! {
    pub(crate) static SCRATCH_SAMPLE: std::cell::Cell<Option<ScratchSample>> = const { std::cell::Cell::new(None) };
}

pub(crate) fn checkpoint_probe_plan(path: &Path) -> io::Result<ProbePlan> {
    let dir = directory(path)?;
    let geometry = statfs(&dir)?;
    let block = filesystem_block(&geometry)?;
    let bytes = match geometry.f_type {
        libc::EXT4_SUPER_MAGIC => ext4_probe_bytes(block, unclamped_ext4_free_blocks(&dir)?),
        // The sentinel writes at most one sector of a fresh inode. Btrfs
        // reports its sector size as f_bsize; this is not a guarantee about
        // its private metadata pools or live overwrite behavior.
        libc::BTRFS_SUPER_MAGIC => block,
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "no bounded checkpoint probe for this filesystem",
            ))
        }
    };
    let entry = dir.metadata()?;
    Ok(ProbePlan {
        bytes,
        device: entry.dev(),
        inode: entry.ino(),
        block,
        btrfs: geometry.f_type == libc::BTRFS_SUPER_MAGIC,
    })
}

pub(crate) fn probe_checkpoint_directory(path: &Path, plan: ProbePlan) -> io::Result<Probe> {
    let dir = directory(path)?;
    let entry = dir.metadata()?;
    let geometry = statfs(&dir)?;
    let expected_type = if plan.btrfs {
        libc::BTRFS_SUPER_MAGIC
    } else {
        libc::EXT4_SUPER_MAGIC
    };
    if (
        entry.dev(),
        entry.ino(),
        geometry.f_type,
        filesystem_block(&geometry)?,
    ) != (plan.device, plan.inode, expected_type, plan.block)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "checkpoint probe root changed after planning",
        ));
    }
    let prepared_nocow = plan.btrfs && prepare_nocow_directory(&dir)?;
    let (allocation_unit, in_place) = probe_overwrite(&dir, &plan)?;
    if allocation_unit > plan.bytes {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "checkpoint probe exceeded its filesystem allocation bound",
        ));
    }
    Ok(Probe {
        allocation_unit,
        in_place,
        prepared_nocow,
        capability: (!plan.btrfs && in_place).then_some(RootCapability {
            filesystem: Ext4Capability {
                device: plan.device,
                block: plan.block,
                cluster: allocation_unit,
            },
            inode: plan.inode,
        }),
    })
}

pub(crate) fn guard_shrink_to_entry(file: &File, entry_eof: u64, fs_block: u64) -> io::Result<()> {
    use io::ErrorKind::{InvalidInput, Unsupported};
    // A partial final filesystem block survives shrink. Do not round by the
    // allocation cluster here: ftruncate can remove separately mapped blocks
    // in that same cluster as well as an independent extent further out.
    let start = entry_eof
        .checked_next_multiple_of(fs_block)
        .filter(|&offset| offset < i64::MAX as u64)
        .ok_or_else(|| io::Error::new(InvalidInput, "invalid checkpoint entry EOF"))?;
    if first_extent(file, start, i64::MAX as u64 - start)?.is_some() {
        return Err(io::Error::new(
            Unsupported,
            "checkpoint cannot restore pre-existing allocation beyond EOF",
        ));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;

    pub(crate) struct Root(pub(crate) PathBuf);

    impl Root {
        pub(crate) fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("tsp-{name}-XXXXXX"));
            let mut template = std::ffi::CString::new(root.as_os_str().as_bytes())
                .unwrap()
                .into_bytes_with_nul();
            // mkdtemp exclusively creates a private directory and rewrites
            // the suffix in the supplied writable, NUL-terminated buffer.
            let created = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
            assert!(!created.is_null(), "{}", io::Error::last_os_error());
            template.pop();
            Self(std::ffi::OsString::from_vec(template).into())
        }
    }

    impl Drop for Root {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    pub(crate) fn run_probe(path: &Path) -> io::Result<Probe> {
        probe_checkpoint_directory(path, checkpoint_probe_plan(path)?)
    }

    fn batch_fixture(root: &Root) -> (Arc<File>, Ext4Capability) {
        let file = Arc::new(open_probe(&directory(&root.0).unwrap()).unwrap());
        let capability = run_probe(&root.0).unwrap().capability.unwrap().filesystem;
        (file, capability)
    }

    #[test]
    fn tsp_checkpoint_batch_backs_256_blocks_with_one_sync() {
        let root = Root::new("batch-syncs");
        let (file, capability) = batch_fixture(&root);
        let range = 0..256 * capability.block;
        let mut reservation = LiveReservation::new(file.clone(), capability).unwrap();
        reservation
            .reserve(std::slice::from_ref(&range), |_, _| Ok(()))
            .unwrap();
        assert!(live_holes(&file, range, capability.block)
            .unwrap()
            .is_empty());
        assert!(reservation.growth().unwrap() <= 256 * capability.allocation_bound());
        assert_eq!(reservation.backing_syncs, 1);
    }

    #[test]
    fn tsp_checkpoint_range_bound_is_the_sum_and_rejects_overflow() {
        let capability = Ext4Capability {
            device: 0,
            block: 4096,
            cluster: 65536,
        };
        let single = capability.allocation_bound();
        assert_eq!(capability.range_allocation_bound(1), Some(single));
        assert_eq!(capability.range_allocation_bound(256), Some(256 * single));
        assert_eq!(capability.range_allocation_bound(u64::MAX), None);
    }

    #[test]
    fn tsp_checkpoint_range_sizing_finds_the_largest_prefix() {
        for blocks in 1..=32 {
            for headroom in 0..=blocks {
                assert_eq!(
                    largest_admitted_run(blocks, |n| n <= headroom),
                    headroom.max(1)
                );
            }
        }
    }

    #[test]
    fn tsp_checkpoint_batch_shrinks_then_admits_against_settled_growth() {
        let root = Root::new("batch-headroom");
        let (file, capability) = batch_fixture(&root);
        let block = capability.block;
        let bound = capability.allocation_bound();
        let range = 0..5 * block;
        let mut reservation = LiveReservation::new(file.clone(), capability).unwrap();
        let ceiling = 3 * bound;
        let fits = |growth: u64, bound: u64| growth + bound <= ceiling;
        let mut charges = Vec::new();
        reservation
            .reserve_with_probe(std::slice::from_ref(&range), fits, |growth, charge| {
                charges.push((growth, charge));
                assert!(fits(growth, charge));
                Ok(())
            })
            .unwrap();
        assert_eq!(charges[0], (0, 3 * bound));
        assert_eq!(charges.len(), 2);
        assert!(charges[1].0 > 0);
        assert_eq!(charges[1].1, 2 * bound);
        assert_eq!(reservation.backing_syncs, charges.len());
        assert!(live_holes(&file, range, block).unwrap().is_empty());

        let more = 5 * block..9 * block;
        let mut denials = Vec::new();
        let err = reservation
            .reserve_with_probe(
                std::slice::from_ref(&more),
                |_, _| false,
                |growth, charge| {
                    denials.push((growth, charge));
                    Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "checkpoint lease exhausted",
                    ))
                },
            )
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(err.to_string(), "checkpoint lease exhausted");
        assert_eq!(denials, vec![(reservation.growth().unwrap(), bound)]);
        assert_eq!(reservation.backing_syncs, 2);
        assert_eq!(file.metadata().unwrap().len(), more.start);
        assert_eq!(live_holes(&file, more.clone(), block).unwrap(), vec![more]);
    }

    #[test]
    fn tsp_checkpoint_batch_rolls_back_a_partial_write() {
        let root = Root::new("batch-partial");
        let (file, capability) = batch_fixture(&root);
        let block = capability.block;
        let entry_eof = 2 * block;
        file.set_len(entry_eof).unwrap();
        file.write_all_at(b"keep", 0).unwrap();
        file.sync_all().unwrap();
        let range = block..5 * block;
        let mut reservation = LiveReservation::new(file.clone(), capability).unwrap();
        reservation.write_override = Some(|file, zeros, offset| {
            file.write_all_at(&zeros[..zeros.len() / 2], offset)?;
            file.sync_all()?;
            Err(io::Error::from_raw_os_error(libc::ENOSPC))
        });
        let err = reservation
            .reserve(std::slice::from_ref(&range), |_, _| Ok(()))
            .unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::ENOSPC));
        let attempted = reservation.attempted.clone();
        reservation.rollback().unwrap();
        let mut marker = [0; 4];
        file.read_exact_at(&mut marker, 0).unwrap();
        assert_eq!(&marker, b"keep");
        assert_eq!(file.metadata().unwrap().len(), entry_eof);
        assert_eq!(
            live_holes(&file, range.clone(), block).unwrap(),
            vec![range.clone()]
        );
        assert_eq!(attempted, vec![range]);
    }

    #[test]
    fn tsp_checkpoint_batch_rolls_back_a_bound_violation() {
        let root = Root::new("batch-bound");
        let (file, capability) = batch_fixture(&root);
        let block = capability.block;
        let range = 0..2 * block;
        let mut reservation =
            LiveReservation::new(file.clone(), capability.with_test_cluster(1)).unwrap();
        let err = reservation
            .reserve(std::slice::from_ref(&range), |_, _| Ok(()))
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        assert_eq!(
            err.to_string(),
            "checkpoint allocation exceeded its filesystem bound"
        );
        let backed = file.metadata().unwrap().len();
        reservation.rollback().unwrap();
        assert_eq!(file.metadata().unwrap().len(), 0);
        assert_eq!(
            live_holes(&file, range.clone(), block).unwrap(),
            vec![range.clone()]
        );
        assert_eq!(backed, range.end);
    }

    #[test]
    fn tsp_checkpoint_test_roots_do_not_reuse_an_existing_name() {
        let first = Root::new("same-name");
        let marker = first.0.join("keep");
        fs::write(&marker, b"first").unwrap();
        let second = Root::new("same-name");
        assert_ne!(first.0, second.0);
        let second_path = second.0.clone();
        drop(second);
        assert!(!second_path.exists());
        assert_eq!(fs::read(marker).unwrap(), b"first");
    }

    #[test]
    fn tsp_checkpoint_rollback_preserves_data_when_ext4_retains_tree_metadata() {
        let root = Root::new("extent-metadata");
        let file = Arc::new(open_probe(&directory(&root.0).unwrap()).unwrap());
        let block = filesystem_block(&statfs(&file).unwrap()).unwrap();
        let capability = run_probe(&root.0).unwrap().capability.unwrap().filesystem;
        let stride = 2 * capability.cluster;
        let eof = 6 * stride;
        for n in 0..4 {
            file.write_all_at(&[n as u8 + 1], n * stride).unwrap();
        }
        file.set_len(eof).unwrap();
        file.sync_all().unwrap();
        let entry = file.metadata().unwrap().blocks();
        let mut backing = LiveReservation::new(file.clone(), capability).unwrap();
        let hole = 4 * stride..4 * stride + block;
        let mut admitted = false;
        let error = backing
            .reserve(&[hole.clone(), 5 * stride..5 * stride + block], |_, _| {
                if std::mem::replace(&mut admitted, true) {
                    Err(io::Error::from(io::ErrorKind::WouldBlock))
                } else {
                    Ok(())
                }
            })
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        let reserved = file.metadata().unwrap().blocks();
        backing.rollback().unwrap();
        let settled = file.metadata().unwrap();
        eprintln!(
            "extent tree: {entry} -> {reserved} -> {} sectors",
            settled.blocks()
        );
        assert!(reserved > entry);
        assert!(settled.blocks() < reserved);
        assert_eq!(settled.len(), eof);
        assert_eq!(live_holes(&file, hole.clone(), block).unwrap(), vec![hole]);
        for n in 0..4 {
            let mut value = [0];
            file.read_exact_at(&mut value, n * stride).unwrap();
            assert_eq!(value, [n as u8 + 1]);
        }
    }

    #[test]
    fn tsp_checkpoint_bootstrap_ext4_bound_uses_clusters_not_statfs_blocks() {
        assert_eq!(ext4_probe_bytes(4096, Some(16 * 5)), 65536);
        assert_eq!(ext4_probe_bytes(4096, Some(16 * 4)), 262144);
        assert_eq!(ext4_probe_bytes(4096, Some(33)), 4096);
        assert_eq!(ext4_probe_bytes(4096, None), 1 << 30);
        assert_eq!(ext4_probe_bytes(4096, Some(0)), 1 << 30);
    }

    #[test]
    fn tsp_checkpoint_probe_rejects_a_replaced_root() {
        let first = Root::new("planned");
        let second = Root::new("replacement");
        let plan = ProbePlan::decode(&checkpoint_probe_plan(&first.0).unwrap().encode()).unwrap();
        assert_eq!(
            probe_checkpoint_directory(&second.0, plan)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(fs::read_dir(&second.0).unwrap().count(), 0);
    }

    #[test]
    fn tsp_checkpoint_ext4_measures_and_overwrites_without_a_path() {
        let root = Root::new("measure");
        let dir = directory(&root.0).unwrap();
        let geometry = statfs(&dir).unwrap();
        if geometry.f_type != libc::EXT4_SUPER_MAGIC {
            return;
        }
        let observed = run_probe(&root.0).unwrap();
        let expected = std::env::var("TSP_EXPECT_EXT4_UNIT")
            .ok()
            .map_or(geometry.f_bsize as u64, |bytes| bytes.parse().unwrap());
        assert_eq!(observed.allocation_unit, expected);
        assert!(observed.in_place);
        assert!(!observed.prepared_nocow);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn tsp_checkpoint_btrfs_empty_root_sets_nocow_and_overwrites_in_place() {
        let root = Root::new("empty");
        let dir = directory(&root.0).unwrap();
        if std::env::var_os("TSP_EXPECT_BTRFS").is_none() {
            return;
        }
        assert_eq!(statfs(&dir).unwrap().f_type, libc::BTRFS_SUPER_MAGIC);
        let observed = run_probe(&root.0).unwrap();
        assert!(
            observed.prepared_nocow,
            "empty Btrfs root did not acquire NOCOW"
        );
        assert!(
            observed.in_place,
            "NOCOW did not retain the synced physical mapping: {observed:?}"
        );
        assert_ne!(inode_flags(dir.as_raw_fd()).unwrap() & FS_NOCOW_FL, 0);
        let child = root.0.join("server");
        fs::create_dir(&child).unwrap();
        let file = File::create_new(child.join("db")).unwrap();
        assert_ne!(inode_flags(file.as_raw_fd()).unwrap() & FS_NOCOW_FL, 0);
        assert!(!run_probe(&root.0).unwrap().prepared_nocow);
    }

    #[test]
    fn tsp_checkpoint_btrfs_leaves_nonempty_root_and_store_files_unchanged() {
        let root = Root::new("existing");
        let dir = directory(&root.0).unwrap();
        if std::env::var_os("TSP_EXPECT_BTRFS").is_none() {
            return;
        }
        assert_eq!(statfs(&dir).unwrap().f_type, libc::BTRFS_SUPER_MAGIC);
        let file = File::create_new(root.0.join("db")).unwrap();
        file.write_all_at(b"old", 0).unwrap();
        let old_dir_flags = inode_flags(dir.as_raw_fd()).unwrap();
        let old_file_flags = inode_flags(file.as_raw_fd()).unwrap();
        let observed = run_probe(&root.0).unwrap();
        assert!(!observed.prepared_nocow && !observed.in_place);
        assert_eq!(inode_flags(dir.as_raw_fd()).unwrap(), old_dir_flags);
        assert_eq!(inode_flags(file.as_raw_fd()).unwrap(), old_file_flags);
        assert_eq!(fs::read(root.0.join("db")).unwrap(), b"old");
    }

    #[test]
    fn tsp_checkpoint_tail_guard_refuses_to_discard_old_off_eof_allocation() {
        let root = Root::new("tail");
        let file = File::create_new(root.0.join("db")).unwrap();
        let fs = statfs(&file).unwrap();
        if fs.f_type != libc::EXT4_SUPER_MAGIC {
            return;
        }
        let block = fs.f_bsize as u64;
        file.write_all_at(b"committed", 0).unwrap();
        file.sync_all().unwrap();
        let eof = file.metadata().unwrap().len();
        guard_shrink_to_entry(&file, eof, block).unwrap();
        let offset = 3 * block;
        assert_eq!(
            unsafe {
                libc::fallocate(
                    file.as_raw_fd(),
                    libc::FALLOC_FL_KEEP_SIZE,
                    offset as i64,
                    block as i64,
                )
            },
            0
        );
        file.sync_all().unwrap();
        let mapped = first_extent(&file, offset, block).unwrap().unwrap();
        assert!(
            guard_shrink_to_entry(&file, eof, block).is_err(),
            "permit would discard an old extent during attempt cleanup"
        );
        assert_eq!(file.metadata().unwrap().len(), eof);
        assert_eq!(
            first_extent(&file, offset, block)
                .unwrap()
                .unwrap()
                .physical,
            mapped.physical
        );
    }

    #[test]
    fn tsp_checkpoint_ext4_live_coverage_distinguishes_holes_from_unwritten() {
        let root = Root::new("coverage");
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(root.0.join("db"))
            .unwrap();
        let geometry = statfs(&file).unwrap();
        assert_eq!(geometry.f_type, libc::EXT4_SUPER_MAGIC);
        let block = filesystem_block(&geometry).unwrap();
        let unit = run_probe(&root.0).unwrap().allocation_unit;
        file.write_all_at(b"first", 0).unwrap();
        file.write_all_at(b"last", 3 * unit).unwrap();
        let unwritten = unit;
        assert_eq!(
            unsafe {
                libc::fallocate(
                    file.as_raw_fd(),
                    libc::FALLOC_FL_KEEP_SIZE,
                    unwritten as i64,
                    block as i64,
                )
            },
            0
        );
        file.sync_all().unwrap();
        let entry = file.metadata().unwrap();
        let original = first_extent(&file, unwritten, block).unwrap().unwrap();
        assert_eq!(
            live_holes(&file, 2 * unit + 1..3 * unit + 2, block).unwrap(),
            vec![2 * unit..3 * unit],
            "written data at the end of an unaligned span is not a hole"
        );
        assert!(live_holes(&file, 1..3, block).unwrap().is_empty());
        assert_eq!(
            live_holes(&file, unwritten + 1..unwritten + 2, block)
                .unwrap_err()
                .kind(),
            io::ErrorKind::Unsupported,
            "old unwritten reservation must not be converted or punched"
        );
        let after = first_extent(&file, unwritten, block).unwrap().unwrap();
        assert_eq!(
            (after.physical, after.flags),
            (original.physical, original.flags)
        );
        assert_eq!(file.metadata().unwrap().blocks(), entry.blocks());
    }

    #[test]
    fn tsp_checkpoint_reservation_restores_sparse_entry_on_held_inode() {
        let root = Root::new("reserve-old");
        let path = root.0.join("db");
        let file = Arc::new(
            OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&path)
                .unwrap(),
        );
        let geometry = statfs(&file).unwrap();
        assert_eq!(geometry.f_type, libc::EXT4_SUPER_MAGIC);
        let block = filesystem_block(&geometry).unwrap();
        let probe = run_probe(&root.0).unwrap();
        let unit = probe.allocation_unit;
        file.write_all_at(b"old", 0).unwrap();
        // Sparse partial final block, and (with bigalloc) other holes in the
        // same allocation cluster as an old written block.
        let eof = 2 * unit + 17;
        file.set_len(eof).unwrap();
        file.sync_all().unwrap();
        let entry = file.metadata().unwrap();
        let old_mapping = first_extent(&file, 0, block).unwrap().unwrap().physical;
        fs::rename(&path, root.0.join("old")).unwrap();
        fs::write(&path, b"replacement").unwrap();
        let mut reservation = LiveReservation::new(
            file.clone(),
            Ext4Capability {
                device: entry.dev(),
                block,
                cluster: unit,
            },
        )
        .unwrap();
        let range = block - 1..eof + block + 9;
        reservation
            .reserve(std::slice::from_ref(&range), |_, _| Ok(()))
            .unwrap();
        assert!(live_holes(&file, range, block).unwrap().is_empty());
        assert!(file.metadata().unwrap().blocks() > entry.blocks());
        reservation.rollback().unwrap();
        reservation.rollback().unwrap();
        assert_eq!(file.metadata().unwrap().len(), eof);
        assert_eq!(
            file.metadata().unwrap().blocks(),
            entry.blocks(),
            "abort retained attempt-owned interior or partial-EOF blocks"
        );
        assert_eq!(
            first_extent(&file, 0, block).unwrap().unwrap().physical,
            old_mapping
        );
        assert_eq!(
            live_holes(&file, block..eof, block).unwrap(),
            vec![block..eof.next_multiple_of(block)]
        );
        let mut bytes = vec![0; eof as usize];
        file.read_exact_at(&mut bytes, 0).unwrap();
        assert_eq!(&bytes[..3], b"old");
        assert!(bytes[3..].iter().all(|&byte| byte == 0));
        assert_eq!(fs::read(&path).unwrap(), b"replacement");
    }

    #[test]
    fn tsp_checkpoint_reservation_refusal_preserves_unwritten_neighbor() {
        let root = Root::new("reserve-refuse");
        let file = Arc::new(open_probe(&directory(&root.0).unwrap()).unwrap());
        let block = filesystem_block(&statfs(&file).unwrap()).unwrap();
        let cluster = run_probe(&root.0).unwrap().allocation_unit;
        let offset = cluster + block;
        file.set_len(4 * cluster).unwrap();
        change_allocation(&file, libc::FALLOC_FL_KEEP_SIZE, offset..offset + block).unwrap();
        file.sync_all().unwrap();
        let entry = file.metadata().unwrap();
        let old = first_extent(&file, offset, block).unwrap().unwrap();
        let capability = Ext4Capability {
            device: entry.dev(),
            block,
            cluster,
        };
        let mut reservation = LiveReservation::new(file.clone(), capability).unwrap();
        let first = cluster..offset;
        let refused = 3 * cluster..3 * cluster + block;
        let mut admitted = Vec::new();
        let err = reservation
            .reserve(
                &[refused.clone(), first.clone(), first.clone()],
                |spent, bound| {
                    admitted.push((spent, bound));
                    if admitted.len() == 1 {
                        Ok(())
                    } else {
                        Err(io::Error::from(io::ErrorKind::WouldBlock))
                    }
                },
            )
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(admitted[0], (0, capability.allocation_bound()));
        assert_eq!(
            admitted[1].0,
            (file.metadata().unwrap().blocks() - entry.blocks()) * 512
        );
        assert!(live_holes(&file, first.clone(), block).unwrap().is_empty());
        reservation
            .reserve(std::slice::from_ref(&first), |_, _| {
                panic!("covered region charged twice")
            })
            .unwrap();
        assert_eq!(
            live_holes(&file, refused.clone(), block).unwrap(),
            vec![refused]
        );
        reservation.rollback().unwrap();
        let after = first_extent(&file, offset, block).unwrap().unwrap();
        assert_eq!((after.physical, after.flags), (old.physical, old.flags));
        assert_eq!(file.metadata().unwrap().blocks(), entry.blocks());
        assert_eq!(file.metadata().unwrap().len(), entry.len());
        assert_eq!(
            live_holes(&file, first.clone(), block).unwrap(),
            vec![first]
        );
    }

    #[test]
    fn tsp_checkpoint_reservation_refuses_tail_before_first_mutation() {
        let root = Root::new("reserve-tail");
        let file = Arc::new(open_probe(&directory(&root.0).unwrap()).unwrap());
        let block = filesystem_block(&statfs(&file).unwrap()).unwrap();
        let cluster = run_probe(&root.0).unwrap().allocation_unit;
        file.set_len(cluster + 7).unwrap();
        change_allocation(&file, libc::FALLOC_FL_KEEP_SIZE, 4 * cluster..5 * cluster).unwrap();
        file.sync_all().unwrap();
        let entry = file.metadata().unwrap();
        let old = first_extent(&file, 4 * cluster, cluster).unwrap().unwrap();
        let mut reservation = LiveReservation::new(
            file.clone(),
            Ext4Capability {
                device: entry.dev(),
                block,
                cluster,
            },
        )
        .unwrap();
        assert_eq!(
            reservation
                .reserve(std::slice::from_ref(&(0..2 * cluster)), |_, _| panic!(
                    "unqualified tail admitted"
                ))
                .unwrap_err()
                .kind(),
            io::ErrorKind::Unsupported
        );
        reservation.rollback().unwrap();
        assert_eq!(file.metadata().unwrap().len(), entry.len());
        assert_eq!(file.metadata().unwrap().blocks(), entry.blocks());
        assert_eq!(
            first_extent(&file, 4 * cluster, cluster)
                .unwrap()
                .unwrap()
                .physical,
            old.physical
        );
        assert!(first_extent(&file, 0, entry.len()).unwrap().is_none());
    }

    #[test]
    fn tsp_checkpoint_reservation_requires_writable_nonappend_descriptor() {
        let root = Root::new("reserve-mode");
        let path = root.0.join("file");
        fs::write(&path, b"original").unwrap();
        let entry = fs::metadata(&path).unwrap();
        let file = File::open(&path).unwrap();
        let capability = Ext4Capability {
            device: entry.dev(),
            block: filesystem_block(&statfs(&file).unwrap()).unwrap(),
            cluster: run_probe(&root.0).unwrap().allocation_unit,
        };
        let append = OpenOptions::new()
            .read(true)
            .append(true)
            .open(&path)
            .unwrap();
        for descriptor in [file, append] {
            assert!(
                matches!(LiveReservation::new(Arc::new(descriptor), capability),
                    Err(error) if error.kind() == io::ErrorKind::Unsupported),
                "checkpoint accepted a descriptor that cannot write exact offsets"
            );
        }
        assert_eq!(fs::read(&path).unwrap(), b"original");
    }
}
