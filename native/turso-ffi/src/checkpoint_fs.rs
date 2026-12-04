//! Linux descriptor probes for the managed checkpoint backend.
use std::fs::{self, File, OpenOptions};
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;

const FS_NOCOW_FL: libc::c_int = 0x0080_0000;
const FIEMAP_FLAG_SYNC: u32 = 1;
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
            flags: FIEMAP_FLAG_SYNC,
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

fn statfs(file: &File) -> io::Result<libc::statfs> {
    let mut result = MaybeUninit::uninit();
    if unsafe { libc::fstatfs(file.as_raw_fd(), result.as_mut_ptr()) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { result.assume_init() })
}

fn directory(path: &Path) -> io::Result<File> {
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
}

fn written_extent_start(file: &File, length: u64) -> io::Result<Option<u64>> {
    Ok(first_extent(file, 0, length)?.and_then(|extent| {
        (extent.logical == 0
            && extent.length >= length
            && extent.physical != 0
            && extent.flags & !FIEMAP_EXTENT_LAST == 0)
            .then_some(extent.physical)
    }))
}

fn probe_overwrite(directory: &File, fs_block: u64) -> io::Result<(u64, bool)> {
    let file = open_probe(directory)?;
    let entry = file.metadata()?.blocks();
    file.write_all_at(&[0x43], 0)?;
    file.sync_all()?;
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
    Ok((unit, in_place && data.iter().all(|&byte| byte == 0xa7)))
}

pub(crate) fn probe_checkpoint_directory(path: &Path) -> io::Result<Probe> {
    let directory = directory(path)?;
    let geometry = statfs(&directory)?;
    let prepared_nocow = if geometry.f_type == libc::BTRFS_SUPER_MAGIC {
        prepare_nocow_directory(&directory)?
    } else {
        false
    };
    let block = geometry
        .f_bsize
        .try_into()
        .ok()
        .filter(|&bytes| bytes > 0)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "invalid filesystem block size")
        })?;
    let (allocation_unit, in_place) = probe_overwrite(&directory, block)?;
    Ok(Probe {
        allocation_unit,
        in_place,
        prepared_nocow,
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
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Root(PathBuf);

    impl Root {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("tsp-{name}-{}", std::process::id()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Root {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn tsp_checkpoint_ext4_measures_and_overwrites_without_a_path() {
        let root = Root::new("measure");
        let dir = directory(&root.0).unwrap();
        let geometry = statfs(&dir).unwrap();
        if geometry.f_type != libc::EXT4_SUPER_MAGIC {
            return;
        }
        let observed = probe_checkpoint_directory(&root.0).unwrap();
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
        let observed = probe_checkpoint_directory(&root.0).unwrap();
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
        assert!(!probe_checkpoint_directory(&root.0).unwrap().prepared_nocow);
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
        let observed = probe_checkpoint_directory(&root.0).unwrap();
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
}
