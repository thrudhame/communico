//! Synchronous SQL scratch, isolated from durable file grants. The Store
//! makes admission decisions; this owner only brackets actual mutations.
use crate::checkpoint_fs::{directory, Ext4Capability, ScratchBound};
use std::collections::HashMap;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use turso_core::io::{
    clock::{DefaultClock, MonotonicInstant, WallClockInstant},
    Clock, ScratchDirectory, ScratchFilePolicy, ScratchMutation, UnixIO,
};
use turso_core::{io_error, LimboError, OpenFlags, Result, IO};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Event {
    Begin {
        bytes: u64,
        inodes: u32,
    },
    Cleanup,
    Settle {
        scratch: i64,
        root: i64,
        inodes: i64,
    },
    Uncertain,
}

type Notify = dyn Fn(Event) -> bool + Send + Sync;
type Identity = (u64, u64);

// Different Store locks can feed the same Capacity. Serialize the syscall
// and its sample across those locks, including reclaim after the last close.
// Only native workers take this lock; callbacks and ordinary reads never do.
static MUTATION: Mutex<()> = Mutex::new(());

fn with_mutation<T>(action: impl FnOnce() -> T) -> T {
    let locked = || {
        let _mutation = MUTATION.lock().unwrap();
        action()
    };
    // Both waiting for the mutex and running the synchronous action can
    // block. Yield this worker's core before either, without moving work or
    // relaxing the shared mutation/settlement boundary.
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(locked)
        }
        _ => locked(),
    }
}

pub(crate) fn runtime_id() -> u64 {
    std::ptr::addr_of!(MUTATION) as usize as u64
}

#[derive(Default)]
struct Usage {
    scratch: i64,
    root: i64,
    inodes: i64,
}

pub(crate) struct Owner {
    path: PathBuf,
    root: File,
    geometry: Mutex<Option<ScratchBound>>,
    healthy: AtomicBool, // false after loss of measurement/authority
    notify: Box<Notify>,
}

fn proc_entry(dir: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()))
}

fn identity(metadata: &Metadata) -> Identity {
    (metadata.dev(), metadata.ino())
}

fn changed() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "scratch entry identity changed")
}

fn bytes(metadata: &Metadata) -> i64 {
    // Linux st_blocks is signed blkcnt_t, in units of 512 bytes.
    i64::try_from(metadata.blocks().saturating_mul(512)).unwrap_or(i64::MAX)
}

fn same_entry(path: &Path, pinned: &File) -> io::Result<()> {
    if identity(&fs::symlink_metadata(path)?) != identity(&pinned.metadata()?) {
        return Err(changed());
    }
    Ok(())
}

impl Owner {
    pub(crate) fn check_geometry(path: &Path, measured: Option<Ext4Capability>) -> io::Result<()> {
        let root = directory(path)?;
        ScratchBound::new(&root, measured).map(|_| ())
    }

    pub(crate) fn new(
        path: PathBuf,
        measured: Option<Ext4Capability>,
        bounded: bool,
        notify: Box<Notify>,
    ) -> io::Result<Arc<Self>> {
        let root = directory(&path)?;
        let geometry = bounded
            .then(|| ScratchBound::new(&root, measured))
            .transpose()?;
        Ok(Arc::new(Self {
            path,
            root,
            geometry: Mutex::new(geometry),
            healthy: AtomicBool::new(true),
            notify,
        }))
    }

    // Runs inside the mutation bracket, before admission or an allocating
    // syscall. A statfs-derived upper bound changes with free blocks and
    // cannot use a different mount's checkpoint measurement.
    fn bound(&self, calculate: impl FnOnce(Ext4Capability) -> u64) -> Result<u64> {
        match self.geometry.lock().unwrap().as_mut() {
            None => Ok(0),
            Some(bound) => bound
                .refresh(&self.root)
                .map(calculate)
                .map_err(|e| io_error(e, "refresh scratch geometry")),
        }
    }

    pub(crate) fn qualify(&self, measured: Ext4Capability) {
        if let Some(bound) = self.geometry.lock().unwrap().as_mut() {
            bound.qualify(measured);
        }
    }

    fn begin(&self, bytes: u64, inodes: u32) -> Result<()> {
        let accepted = (self.notify)(Event::Begin { bytes, inodes });
        if !accepted {
            return Err(LimboError::DatabaseFull);
        }
        Ok(())
    }

    fn uncertain(&self) {
        self.healthy.store(false, Ordering::Relaxed);
        (self.notify)(Event::Uncertain);
    }

    fn mutate<T>(
        &self,
        bytes: u64,
        inodes: u32,
        cleanup: bool,
        action: impl FnOnce(&mut Usage) -> (io::Result<T>, io::Result<()>),
    ) -> Result<io::Result<T>> {
        with_mutation(|| self.mutate_locked(bytes, inodes, cleanup, action))
    }

    fn mutate_locked<T>(
        &self,
        bytes: u64,
        inodes: u32,
        cleanup: bool,
        action: impl FnOnce(&mut Usage) -> (io::Result<T>, io::Result<()>),
    ) -> Result<io::Result<T>> {
        if cleanup {
            // Cleanup never waits for admission, even after callback failure.
            (self.notify)(Event::Cleanup);
        } else {
            if !self.healthy.load(Ordering::Relaxed) {
                return Err(LimboError::DatabaseFull);
            }
            self.begin(bytes, inodes)?;
        }
        let mut delta = Usage::default();
        let (output, sampled) = action(&mut delta);
        // Notify uncertainty before settlement, so the allocator can hold the
        // provisional charge if the true residual could not be observed.
        if sampled.is_err() {
            self.uncertain();
        }
        if !(self.notify)(Event::Settle {
            scratch: delta.scratch,
            root: delta.root,
            inodes: delta.inodes,
        }) {
            self.uncertain();
        }
        // A kernel error stays a kernel error even if measurement also failed.
        if output.is_ok() && sampled.is_err() {
            return Err(io_error(sampled.unwrap_err(), "sample scratch allocation"));
        }
        Ok(output)
    }

    pub(crate) fn create(self: &Arc<Self>) -> Result<ScratchDirectory> {
        self.create_with_pin(|path| directory(path))
    }

    fn create_with_pin(
        self: &Arc<Self>,
        pin: impl FnOnce(&Path) -> io::Result<File>,
    ) -> Result<ScratchDirectory> {
        self.create_with_observation(pin, |path| fs::symlink_metadata(path))
    }

    fn create_with_observation(
        self: &Arc<Self>,
        pin: impl FnOnce(&Path) -> io::Result<File>,
        observe: impl FnOnce(&Path) -> io::Result<Metadata>,
    ) -> Result<ScratchDirectory> {
        let mut created = None;
        let subtree = with_mutation(|| {
            let bound = self.bound(|fs| fs.scratch_create_bound(true))?;
            self.mutate_locked(bound, 1, false, |delta| {
                let mut before = None;
                let output = (|| {
                    same_entry(&self.path, &self.root)?;
                    before = Some(bytes(&self.root.metadata()?));
                    let (name, anchored) = loop {
                        let mut random = [0u8; 16];
                        UnixIO::new()
                            .map_err(io::Error::other)?
                            .fill_bytes(&mut random);
                        let name = format!("turso-{:032x}", u128::from_ne_bytes(random));
                        let anchored = proc_entry(&self.root).join(&name);
                        match DirBuilder::new().mode(0o700).create(&anchored) {
                            Ok(()) => break (name, anchored),
                            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                            Err(e) => return Err(e),
                        }
                    };
                    delta.inodes += 1;
                    created = Some((anchored.clone(), None));
                    let pinned = pin(&anchored)?;
                    let metadata = pinned.metadata()?;
                    if !metadata.is_dir() {
                        return Err(changed());
                    }
                    let expected = identity(&metadata);
                    // Keep the descriptor's identity and block count even
                    // if the pathname cannot be observed for handoff.
                    created = Some((anchored.clone(), Some(metadata)));
                    if identity(&observe(&anchored)?) != expected {
                        return Err(changed());
                    }
                    Ok((self.path.join(name), pinned))
                })();
                let sampled = (|| {
                    if let Some((anchored, entry)) = &mut created {
                        if entry.is_none() {
                            // A failed pin can still leave a known directory
                            // that must be charged and then removed.
                            let metadata = fs::symlink_metadata(anchored)?;
                            if !metadata.is_dir() {
                                return Err(changed());
                            }
                            *entry = Some(metadata);
                        }
                        delta.scratch = bytes(entry.as_ref().expect("observed scratch directory"));
                    }
                    if let Some(before) = before {
                        delta.root = bytes(&self.root.metadata()?) - before;
                    }
                    Ok(())
                })();
                (output, sampled)
            })
            .and_then(|result| result.map_err(|e| io_error(e, "mkdir scratch")))
        });
        let Some((anchored, Some(entry))) = created else {
            return Err(subtree.expect_err("successful scratch mkdir records its entry"));
        };
        let (path, pinned) = match subtree {
            Ok(pair) => pair,
            Err(error) => {
                self.remove_subtree(&anchored, identity(&entry), None);
                return Err(error);
            }
        };
        Ok(ScratchDirectory {
            path: path.clone(),
            io: Arc::new(SubtreeIo(Arc::new(Subtree {
                owner: self.clone(),
                path,
                anchored,
                identity: identity(&entry),
                pinned: Some(pinned),
                files: Mutex::default(),
            }))),
        })
    }

    fn remove_subtree(&self, path: &Path, expected: Identity, pinned: Option<File>) {
        let result = self.mutate(0, 0, true, |delta| {
            let mut before = None;
            let output = (|| {
                let entry = fs::symlink_metadata(path)?;
                if identity(&entry) != expected {
                    return Err(changed());
                }
                before = Some(bytes(&self.root.metadata()?));
                fs::remove_dir(path)?;
                drop(pinned);
                delta.scratch -= bytes(&entry);
                delta.inodes -= 1;
                Ok(())
            })();
            let sampled = (|| {
                if let Some(before) = before {
                    delta.root += bytes(&self.root.metadata()?) - before;
                }
                Ok(())
            })();
            (output, sampled)
        });
        if let Err(e) = result.and_then(|r| r.map_err(|e| io_error(e, "rmdir scratch"))) {
            eprintln!("scratch cleanup retained {}: {e}", path.display());
        }
    }
}

struct Entry {
    bytes: i64,
    descriptors: u64,
    linked: bool,
}

// Files retain the subtree independently of the factory result, without a
// reverse Arc in the entries (which are only accounting metadata).
struct Subtree {
    owner: Arc<Owner>,
    path: PathBuf,
    anchored: PathBuf,
    identity: Identity,
    pinned: Option<File>,
    files: Mutex<HashMap<Identity, Entry>>,
}

struct SubtreeIo(Arc<Subtree>);

impl Subtree {
    fn pinned(&self) -> &File {
        self.pinned.as_ref().expect("live scratch directory")
    }

    fn child(&self, path: &str) -> Result<PathBuf> {
        let mut tail = Path::new(path)
            .strip_prefix(&self.path)
            .ok()
            .map(Path::components);
        if let Some(ref mut tail) = tail {
            if let (Some(Component::Normal(name)), None) = (tail.next(), tail.next()) {
                return Ok(proc_entry(self.pinned()).join(name));
            }
        }
        Err(LimboError::InvalidArgument(
            "scratch path is not a direct child".into(),
        ))
    }

    fn open(
        &self,
        path: &Path,
        options: OpenOptions,
        create: bool,
        key: &Mutex<Option<Identity>>,
    ) -> Result<File> {
        with_mutation(|| self.open_locked(path, options, create, key))
    }

    fn open_locked(
        &self,
        path: &Path,
        options: OpenOptions,
        create: bool,
        key: &Mutex<Option<Identity>>,
    ) -> Result<File> {
        // Lookups, creations, unlink and close all use the same lock. Do not
        // spend a create grant when opening an existing sidecar.
        same_entry(&self.anchored, self.pinned())
            .map_err(|e| io_error(e, "scratch directory identity"))?;
        let old = match fs::symlink_metadata(path) {
            Ok(m) if m.is_file() && m.nlink() == 1 => Some(m),
            Ok(_) => return Err(io_error(changed(), "scratch open identity")),
            Err(e) if e.kind() == io::ErrorKind::NotFound && create => None,
            Err(e) => return Err(io_error(e, "scratch open identity")),
        };
        let mut files = self.files.lock().unwrap();
        if old
            .as_ref()
            .is_some_and(|m| !files.contains_key(&identity(m)))
        {
            return Err(io_error(changed(), "scratch open unowned file"));
        }
        let mut options = options;
        options
            .custom_flags(libc::O_NOFOLLOW | libc::O_SYNC | libc::O_NONBLOCK)
            .mode(0o600);
        let new = old.is_none();
        let before = self
            .pinned()
            .metadata()
            .map(|m| bytes(&m))
            .map_err(|e| io_error(e, "scratch parent"))?;
        let mut action = |delta: &mut Usage| {
            let output = options.create(false).create_new(new).open(path);
            delta.inodes = i64::from(output.is_ok() && new);
            let descriptor = (|| {
                if let Ok(ref file) = output {
                    let metadata = file.metadata()?;
                    let id = identity(&metadata);
                    if old.as_ref().is_some_and(|m| identity(m) != id)
                        || !metadata.is_file()
                        || metadata.nlink() != 1
                    {
                        return Err(changed());
                    }
                    let entry = files.entry(id).or_insert(Entry {
                        bytes: 0,
                        descriptors: 0,
                        linked: true,
                    });
                    if new {
                        entry.bytes = bytes(&metadata);
                        delta.scratch += entry.bytes;
                    } else if entry.bytes != bytes(&metadata) {
                        return Err(changed());
                    }
                    same_entry(path, file)?;
                    return Ok(Some(id));
                }
                Ok(None)
            })();
            let parent = self.pinned().metadata().map(|m| {
                delta.scratch += bytes(&m) - before;
            });
            let sampled = descriptor.and_then(|id| {
                parent?;
                if let Some(id) = id {
                    files.get_mut(&id).expect("owned scratch inode").descriptors += 1;
                    *key.lock().unwrap() = Some(id);
                }
                Ok(())
            });
            (output, sampled)
        };
        let opened = if new {
            let bound = self.owner.bound(|fs| fs.scratch_create_bound(false))?;
            self.owner.mutate_locked(bound, 1, false, action)?
        } else {
            // A non-creating open has no capacity claim. Still check that we
            // can account for the descriptor before letting it escape.
            let (output, sampled) = action(&mut Usage::default());
            if let Err(err) = sampled {
                self.owner.uncertain();
                if output.is_ok() {
                    return Err(io_error(err, "sample scratch reopen"));
                }
            }
            output
        };
        opened.map_err(|e| io_error(e, "open scratch"))
    }

    fn unlink(&self, path: &Path) -> Result<()> {
        self.owner
            .mutate(0, 0, true, |delta| {
                let mut before = None;
                let output = (|| {
                    same_entry(&self.anchored, self.pinned())?;
                    let entry = fs::symlink_metadata(path)?;
                    let id = identity(&entry);
                    let mut files = self.files.lock().unwrap();
                    let current = files
                        .get_mut(&id)
                        .filter(|_| entry.nlink() == 1)
                        .ok_or_else(changed)?;
                    before = Some(bytes(&self.pinned().metadata()?));
                    fs::remove_file(path)?;
                    current.linked = false;
                    if current.descriptors == 0 {
                        delta.scratch -= current.bytes;
                        delta.inodes -= 1;
                        files.remove(&id);
                    }
                    Ok(())
                })();
                let sampled = (|| {
                    if let Some(before) = before {
                        delta.scratch += bytes(&self.pinned().metadata()?) - before;
                    }
                    Ok(())
                })();
                (output, sampled)
            })?
            .map_err(|e| io_error(e, "unlink scratch"))
    }
}

impl Drop for Subtree {
    fn drop(&mut self) {
        for entry in fs::read_dir(proc_entry(self.pinned()))
            .into_iter()
            .flatten()
            .flatten()
        {
            let _ = self.unlink(&entry.path());
        }
        let pinned = self.pinned.take().expect("live scratch directory");
        self.owner
            .remove_subtree(&self.anchored, self.identity, Some(pinned));
    }
}

impl Clock for SubtreeIo {
    fn current_time_monotonic(&self) -> MonotonicInstant {
        DefaultClock.current_time_monotonic()
    }
    fn current_time_wall_clock(&self) -> WallClockInstant {
        DefaultClock.current_time_wall_clock()
    }
}

impl IO for SubtreeIo {
    fn lazy_temp_transaction(&self) -> bool {
        true
    }

    fn open_file(
        &self,
        path: &str,
        flags: OpenFlags,
        _direct: bool,
    ) -> Result<Arc<dyn turso_core::io::File>> {
        let child = self.0.child(path)?;
        let create = flags.contains(OpenFlags::Create) && !flags.contains(OpenFlags::ReadOnly);
        let policy = Arc::new(Descriptor {
            subtree: self.0.clone(),
            key: Mutex::default(),
        });
        UnixIO::open_scratch_file(path, flags, policy.clone(), |opts| {
            self.0.open(&child, opts, create, &policy.key)
        })
    }

    fn remove_file(&self, path: &str) -> Result<()> {
        self.0.unlink(&self.0.child(path)?)
    }

    fn create_sync_scratch(&self) -> Result<Option<ScratchDirectory>> {
        self.0.owner.create().map(Some)
    }

    fn open_shared_wal_file(&self, _: &str) -> Result<Arc<dyn turso_core::io::File>> {
        Err(LimboError::InvalidArgument(
            "shared WAL is unavailable for scratch".into(),
        ))
    }
}

struct Descriptor {
    subtree: Arc<Subtree>,
    key: Mutex<Option<Identity>>,
}

impl Descriptor {
    fn key(&self) -> Identity {
        self.key.lock().unwrap().expect("owned scratch descriptor")
    }

    fn sample(&self, file: &File, entry: &mut Entry, delta: &mut Usage) -> io::Result<()> {
        let metadata = file.metadata()?;
        if identity(&metadata) != self.key() || metadata.nlink() != u64::from(entry.linked) {
            return Err(changed());
        }
        let measured = bytes(&metadata);
        delta.scratch += measured - entry.bytes;
        entry.bytes = measured;
        Ok(())
    }
}

impl Descriptor {
    fn mutate_locked(
        &self,
        file: &File,
        op: ScratchMutation,
        syscall: &mut dyn FnMut() -> io::Result<isize>,
    ) -> Result<io::Result<isize>> {
        let owner = &self.subtree.owner;
        let (bound, cleanup) = match op {
            ScratchMutation::Write { len: 0, .. } | ScratchMutation::Writev { len: 0, .. } => {
                (0, false)
            }
            ScratchMutation::Write { offset, len } | ScratchMutation::Writev { offset, len } => (
                owner.bound(|fs| fs.scratch_write_bound(offset, len as u64))?,
                false,
            ),
            // Extension can zero the tail of the existing end block. Shrink
            // can split an extent but must remain available to reclaim space.
            ScratchMutation::Truncate { len } => {
                let cleanup = len
                    <= file
                        .metadata()
                        .map_err(|e| io_error(e, "scratch truncate size"))?
                        .len();
                let bound = if cleanup {
                    0
                } else {
                    owner.bound(Ext4Capability::allocation_bound)?
                };
                (bound, cleanup)
            }
            // O_SYNC makes regular writes settle data allocation in the write
            // call. Still bracket and sample explicit sync, including errors.
            ScratchMutation::Sync => (0, false),
        };
        self.subtree
            .owner
            .mutate_locked(bound, 0, cleanup, |delta| {
                let mut files = self.subtree.files.lock().unwrap();
                let entry = files.get_mut(&self.key()).expect("owned scratch inode");
                let output = syscall();
                let sampled = self.sample(file, entry, delta);
                (output, sampled)
            })
    }
}

impl ScratchFilePolicy for Descriptor {
    fn mutate(
        &self,
        file: &File,
        op: ScratchMutation,
        syscall: &mut dyn FnMut() -> io::Result<isize>,
    ) -> Result<io::Result<isize>> {
        with_mutation(|| self.mutate_locked(file, op, syscall))
    }

    fn close(&self, file: File) {
        let _ = self.subtree.owner.mutate(0, 0, true, |delta| {
            let mut files = self.subtree.files.lock().unwrap();
            let key = self.key();
            let entry = files.get_mut(&key).expect("owned scratch inode");
            let sampled = self.sample(&file, entry, delta);
            drop(file);
            entry.descriptors -= 1;
            if sampled.is_ok() && !entry.linked && entry.descriptors == 0 {
                delta.scratch -= entry.bytes;
                delta.inodes -= 1;
                files.remove(&key);
            }
            (Ok(()), sampled)
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoint::{ObservedIo, Observer};
    use crate::checkpoint_fs::tests::{run_probe, Root};
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use turso_core::{
        Buffer, Completion, Database, DatabaseOpts, PlatformIO, SqliteDialect, StepResult,
    };

    #[derive(Default)]
    struct Recorder {
        deny: AtomicBool,
        changes: Mutex<Vec<Event>>,
    }

    impl Recorder {
        fn notify(&self, event: Event) -> bool {
            self.changes.lock().unwrap().push(event);
            !self.deny.load(Ordering::Relaxed)
                || !matches!(event, Event::Begin { bytes, .. } if bytes > 0)
        }

        fn live(&self) -> (i64, i64) {
            self.changes
                .lock()
                .unwrap()
                .iter()
                .fold((0, 0), |(bytes, count), event| match event {
                    Event::Settle {
                        scratch, inodes, ..
                    } => (bytes + scratch, count + inodes),
                    Event::Uncertain => panic!("allocation measurement was lost"),
                    _ => (bytes, count),
                })
        }

        fn peak(&self) -> i64 {
            self.changes
                .lock()
                .unwrap()
                .iter()
                .scan(0, |live, event| {
                    if let Event::Settle { scratch, .. } = event {
                        *live += scratch;
                    }
                    Some(*live)
                })
                .max()
                .unwrap_or_default()
        }
    }

    // Only the CT proof runner preloads this witness. It observes kernel state
    // independently of the owner; uninstrumented tests still exercise the same IO.
    struct Witness {
        watch: unsafe extern "C" fn(*const libc::c_char, *const libc::c_char),
        sample: unsafe extern "C" fn(u32) -> i64,
        fault: unsafe extern "C" fn(u32),
    }

    impl Witness {
        fn load() -> Option<Self> {
            unsafe {
                let watch = libc::dlsym(libc::RTLD_DEFAULT, c"tsp_watch".as_ptr());
                if watch.is_null() {
                    assert!(std::env::var_os("TSP_SCRATCH_WITNESS").is_none());
                    return None;
                }
                let sample = libc::dlsym(libc::RTLD_DEFAULT, c"tsp_sample".as_ptr());
                let fault = libc::dlsym(libc::RTLD_DEFAULT, c"tsp_fault".as_ptr());
                assert!(!sample.is_null() && !fault.is_null());
                Some(Self {
                    watch: std::mem::transmute::<
                        *mut libc::c_void,
                        unsafe extern "C" fn(*const libc::c_char, *const libc::c_char),
                    >(watch),
                    sample: std::mem::transmute::<
                        *mut libc::c_void,
                        unsafe extern "C" fn(u32) -> i64,
                    >(sample),
                    fault: std::mem::transmute::<*mut libc::c_void, unsafe extern "C" fn(u32)>(
                        fault,
                    ),
                })
            }
        }

        fn watch(&self, first: &Path, second: &Path) {
            let first = CString::new(first.as_os_str().as_bytes()).unwrap();
            let second = CString::new(second.as_os_str().as_bytes()).unwrap();
            unsafe { (self.watch)(first.as_ptr(), second.as_ptr()) }
        }

        fn sample(&self, field: u32) -> i64 {
            unsafe { (self.sample)(field) }
        }

        fn fault(&self, mode: u32) {
            unsafe { (self.fault)(mode) }
        }
    }

    fn fixture(name: &str) -> (Root, Arc<Owner>, Arc<Recorder>) {
        let root = Root::new(name);
        let probe = run_probe(&root.0).unwrap();
        let events = Arc::new(Recorder::default());
        let callback = events.clone();
        let owner = Owner::new(
            root.0.clone(),
            probe.capability.map(|x| x.filesystem),
            true,
            Box::new(move |event| callback.notify(event)),
        )
        .unwrap();
        (root, owner, events)
    }

    #[test]
    fn tsp_scratch_deferred_probe_updates_the_attached_owner() {
        let root = Root::new("scratch-deferred");
        let path = root.0.join(".scratch");
        fs::create_dir(&path).unwrap();
        let probe = run_probe(&root.0).unwrap();
        let measured = probe.capability.unwrap().filesystem;
        let bound = measured.scratch_create_bound(true);
        let scratch = Owner::new(
            path,
            Some(measured.with_test_cluster(bound)),
            true,
            Box::new(move |event| !matches!(event, Event::Begin { bytes, .. } if bytes > bound)),
        )
        .unwrap();
        let owner = crate::StoreLock {
            _file: directory(&root.0).unwrap(),
            _scratch_ancestors: Vec::new(),
            root: root.0.clone(),
            checkpoint: Mutex::default(),
            scratch: Mutex::new(Some(scratch.clone())),
        };
        assert!(matches!(scratch.create(), Err(LimboError::DatabaseFull)));
        let plan = crate::checkpoint_fs::checkpoint_probe_plan(&root.0).unwrap();
        let result = crate::checkpoint_filesystem(&owner, &plan.encode());
        assert_eq!(result["inPlace"], true);
        assert!(
            scratch.create().is_ok(),
            "later qualification releases the provisional bound"
        );
    }

    #[test]
    fn tsp_scratch_provisional_bound_recovers_without_a_checkpoint_probe() {
        let root = Root::new("scratch-provisional");
        let path = root.0.join(".scratch");
        fs::create_dir(&path).unwrap();
        let scratch_dir = directory(&path).unwrap();
        let mut provisional = ScratchBound::new(&scratch_dir, None).unwrap();
        // A deliberately pessimistic test sample exceeds even the largest
        // cluster ext4 can report. Actual statfs on this descriptor fits.
        let bound = provisional
            .refresh(&scratch_dir)
            .unwrap()
            .with_test_cluster(1 << 30)
            .scratch_create_bound(true);
        let scratch = Owner::new(
            path,
            None,
            true,
            Box::new(move |event| !matches!(event, Event::Begin { bytes, .. } if bytes > bound)),
        )
        .unwrap();
        scratch
            .geometry
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .set_test_cluster(1 << 31);
        let _subtree = scratch
            .create()
            .expect("fresh bound allows scratch creation");
        assert_eq!(fs::read_dir(&scratch.path).unwrap().count(), 1);
    }

    thread_local! {
        static GEOMETRY_FIXTURE: std::cell::Cell<(u64, u64, u64)> = const { std::cell::Cell::new((0, 0, 0)) };
    }

    fn scratch_fixture_sample(_dev: u64, inode: u64) -> Option<(u64, u64, bool)> {
        GEOMETRY_FIXTURE.with(|fixture| {
            let (scratch, ancestor, blocks) = fixture.get();
            if inode == scratch && ancestor != 0 {
                // New ext4 kernels clamp these independently. The odd
                // free count is not evidence of a one-block cluster.
                Some((257, 256, true))
            } else if inode == scratch || inode == ancestor {
                Some((blocks, blocks - 1, false))
            } else {
                None
            }
        })
    }

    #[test]
    fn tsp_scratch_project_quota_uses_unclamped_same_filesystem_geometry() {
        let root = Root::new("scratch-project");
        let path = root.0.join(".scratch");
        fs::create_dir(&path).unwrap();
        let dir = directory(&path).unwrap();
        let block =
            crate::checkpoint_fs::filesystem_block(&crate::checkpoint_fs::statfs(&dir).unwrap())
                .unwrap();
        let scratch_inode = dir.metadata().unwrap().ino();
        let ancestor_inode = fs::metadata(&root.0).unwrap().ino();
        let mut plain = ScratchBound::new(&dir, None).unwrap();
        let four_blocks = plain.refresh(&dir).unwrap().with_test_cluster(4 * block);
        let limit = four_blocks.scratch_create_bound(true);
        GEOMETRY_FIXTURE.set((scratch_inode, ancestor_inode, 260));
        crate::checkpoint_fs::SCRATCH_SAMPLE.set(Some(scratch_fixture_sample));
        let scratch = Owner::new(
            path,
            None,
            true,
            Box::new(move |event| !matches!(event, Event::Begin { bytes, .. } if bytes > limit)),
        )
        .unwrap();
        assert_eq!(
            scratch.bound(Ext4Capability::allocation_bound).unwrap(),
            four_blocks.allocation_bound()
        );
        let _subtree = scratch
            .create()
            .expect("quota root can use its admitted scratch space");
    }

    #[test]
    fn tsp_scratch_tight_bound_survives_later_aligned_samples() {
        let root = Root::new("scratch-aligned");
        let dir = directory(&root.0).unwrap();
        let inode = dir.metadata().unwrap().ino();
        GEOMETRY_FIXTURE.set((inode, 0, 264));
        crate::checkpoint_fs::SCRATCH_SAMPLE.set(Some(scratch_fixture_sample));
        let scratch = Owner::new(root.0.clone(), None, true, Box::new(|_| true)).unwrap();
        let initial = scratch.bound(Ext4Capability::allocation_bound).unwrap();
        GEOMETRY_FIXTURE.set((inode, 0, 260));
        let tight = scratch.bound(Ext4Capability::allocation_bound).unwrap();
        assert_eq!(tight * 2, initial);
        GEOMETRY_FIXTURE.set((inode, 0, 272));
        assert_eq!(
            scratch.bound(Ext4Capability::allocation_bound).unwrap(),
            tight
        );
        let resolved = scratch
            .geometry
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .refresh(&dir)
            .unwrap();
        scratch.qualify(resolved.with_test_cluster(tight));
        assert_eq!(
            scratch.bound(Ext4Capability::allocation_bound).unwrap(),
            tight
        );
    }

    fn quota_clamped_sample(_dev: u64, _inode: u64) -> Option<(u64, u64, bool)> {
        Some((257, 257, true))
    }

    #[test]
    fn tsp_scratch_quota_without_unclamped_geometry_stays_advisory() {
        let root = Root::new("scratch-no-unclamped-sample");
        crate::checkpoint_fs::SCRATCH_SAMPLE.set(Some(quota_clamped_sample));
        assert_eq!(
            Owner::check_geometry(&root.0, None).unwrap_err().kind(),
            io::ErrorKind::Unsupported
        );
        let scratch = Owner::new(root.0.clone(), None, false, Box::new(|_| true)).unwrap();
        let _subtree = scratch
            .create()
            .expect("unqualified quota root can still use advisory scratch");
        assert_eq!(scratch.bound(Ext4Capability::allocation_bound).unwrap(), 0);
    }

    #[test]
    fn tsp_scratch_stalled_mutation_leaves_runtime_available() {
        let root = Root::new("scratch-runtime");
        let (entered, started) = std::sync::mpsc::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let (complete, read_finished) = std::sync::mpsc::channel();
        let resume = Mutex::new(resume);
        let scratch = Owner::new(
            root.0.clone(),
            None,
            false,
            Box::new(move |event| {
                if matches!(event, Event::Begin { .. }) {
                    entered.send(()).unwrap();
                    // Dropping the test's sender also releases the callback
                    // if the fixture fails before it reaches the read.
                    let _ = resume.lock().unwrap().recv();
                }
                true
            }),
        )
        .unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .build()
            .unwrap();
        let (db, _) = observed_db(&root.0.join("unrelated.db"), scratch.clone());
        let conn = db.connect().unwrap();
        let write = runtime.spawn(async move { drop(scratch.create().unwrap()) });
        if let Err(error) = started.recv_timeout(crate::FIXTURE_SIGNAL_WAIT) {
            let _ = release.send(());
            panic!("scratch did not enter the controlled mutation: {error}");
        }
        // An actual scalar read runs on the runtime before the controlled
        // scratch syscall is released, without an elapsed-time assertion.
        let query = runtime.spawn(async move {
            let mut statement = conn.prepare("SELECT 19").unwrap();
            assert!(matches!(statement.step().unwrap(), StepResult::Row));
            let _ = complete.send(());
        });
        let finished_before_release = read_finished.recv_timeout(crate::FIXTURE_SIGNAL_WAIT);
        release.send(()).unwrap();
        runtime.block_on(async {
            query.await.unwrap();
            write.await.unwrap();
        });
        finished_before_release.expect("scalar read must finish while scratch is still blocked");
    }

    fn open(scratch: &ScratchDirectory, name: &str) -> (String, Arc<dyn turso_core::io::File>) {
        let path = scratch
            .path
            .join(name)
            .into_os_string()
            .into_string()
            .unwrap();
        let file = scratch
            .io
            .open_file(&path, OpenFlags::Create | OpenFlags::NoLock, false)
            .unwrap();
        (path, file)
    }

    fn blocks(path: impl AsRef<Path>) -> i64 {
        bytes(&fs::metadata(path).unwrap())
    }

    fn observed_db(path: &Path, owner: Arc<Owner>) -> (Arc<Database>, Arc<dyn IO>) {
        let path = path.to_str().unwrap();
        let mut observer = Observer::new(path);
        observer.scratch_owner = Some(owner);
        let io: Arc<dyn IO> = Arc::new(ObservedIo(PlatformIO::new().unwrap(), Arc::new(observer)));
        let db = Database::open_file_with_flags(
            io.clone(),
            path,
            OpenFlags::Create,
            DatabaseOpts::new(),
            None,
            Arc::new(SqliteDialect),
        )
        .unwrap();
        (db, io)
    }

    #[test]
    fn tsp_scratch_spilling_sort_and_hash_share_one_simultaneous_peak() {
        let (first, sorter_owner, events) = fixture("sort-owner");
        let second = Root::new("hash-owner");
        let durable = Root::new("sort-durable");
        let recorder = events.clone();
        let hash_owner = Owner::new(
            second.0.clone(),
            None,
            true,
            Box::new(move |event| recorder.notify(event)),
        )
        .unwrap();
        let witness = Witness::load();
        if let Some(witness) = &witness {
            witness.watch(&first.0, &second.0);
        }
        let (db, _) = observed_db(&durable.0.join("sort.db"), sorter_owner);
        let (hash_db, _) = observed_db(&durable.0.join("hash.db"), hash_owner);
        let conn = db.connect().unwrap();
        for sql in ["PRAGMA temp_store=FILE", "PRAGMA cache_size=-800",
            "CREATE TABLE records(n INTEGER, payload TEXT)",
            "WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<2048) INSERT INTO records SELECT n, hex(zeroblob(256)) FROM nums"] {
            conn.execute(sql).unwrap();
        }
        let join_conn = hash_db.connect().unwrap();
        for sql in ["PRAGMA temp_store=FILE", "CREATE TABLE build_side(k TEXT)",
            "CREATE TABLE probe_side(k TEXT)",
            "INSERT INTO build_side SELECT printf('%06d', value) || hex(zeroblob(24576)) FROM generate_series(1,1536)",
            "INSERT INTO probe_side SELECT printf('%06d', value) FROM generate_series(1,4096)",
            "INSERT INTO probe_side SELECT k FROM build_side WHERE rowid BETWEEN 1 AND 2",
            "ANALYZE"] {
            join_conn.execute(sql).unwrap();
        }
        let join_sql = "SELECT b.rowid FROM build_side b CROSS JOIN probe_side p WHERE b.k = p.k";
        let mut plan = join_conn
            .query(format!("EXPLAIN {join_sql}"))
            .unwrap()
            .unwrap();
        let mut hash_build = false;
        while matches!(plan.step().unwrap(), StepResult::Row) {
            hash_build |= plan.row().unwrap().get::<&str>(1).unwrap() == "HashBuild";
        }
        assert!(hash_build, "the fixture must plan a hash join");
        let mut sort = conn
            .query("SELECT n FROM records ORDER BY payload DESC, n DESC")
            .unwrap()
            .unwrap();
        assert!(matches!(sort.step().unwrap(), StepResult::Row));
        assert_eq!(sort.row().unwrap().get::<i64>(0).unwrap(), 2048);
        let sort_only = events.live().0;
        assert!(
            sort_only
                > blocks(
                    fs::read_dir(&first.0)
                        .unwrap()
                        .next()
                        .unwrap()
                        .unwrap()
                        .path()
                )
        );

        // Both SQL statements are suspended mid-results, so the two actual
        // spills coexist. The wide build keys exceed the hash memory budget.
        let mut hash = join_conn.query(join_sql).unwrap().unwrap();
        assert!(matches!(hash.step().unwrap(), StepResult::Row));
        assert!([1, 2].contains(&hash.row().unwrap().get::<i64>(0).unwrap()));
        let hash_dir = fs::read_dir(&second.0)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(events.live().0 > sort_only + blocks(hash_dir));
        if let Some(witness) = &witness {
            assert_eq!(witness.sample(0), events.live().0);
            assert_eq!(witness.sample(1), events.peak());
            assert_eq!(
                witness.sample(2),
                events.peak(),
                "peak must include both owners"
            );
        }
        drop(sort); // Cancel remaining rows; the other owner's spill stays live.
        assert_eq!(fs::read_dir(&first.0).unwrap().count(), 0);
        assert!(events.live().0 > 0);
        drop(hash);
        assert_eq!(fs::read_dir(&second.0).unwrap().count(), 0);
        assert_eq!(events.live(), (0, 0));
        if let Some(witness) = &witness {
            assert_eq!(witness.sample(0), 0);
            assert_eq!(witness.sample(1), events.peak());
            eprintln!("scratch simultaneous peak: {} bytes", events.peak());
        }
    }

    #[test]
    fn tsp_scratch_witness_sees_partial_write_failure_and_pre_io_refusal() {
        let Some(witness) = Witness::load() else {
            return;
        };
        let (root, owner, events) = fixture("scratch-faults");
        let other = Root::new("scratch-fault-control");
        witness.watch(&root.0, &other.0);
        let scratch = owner.create().unwrap();
        let path = scratch.path.join("fault").to_str().unwrap().to_owned();
        let count = witness.sample(3);
        events.deny.store(true, Ordering::Relaxed);
        assert!(matches!(
            scratch.io.open_file(&path, OpenFlags::Create, false),
            Err(LimboError::DatabaseFull)
        ));
        assert_eq!(
            witness.sample(3),
            count,
            "refusal attempted an open syscall"
        );
        events.deny.store(false, Ordering::Relaxed);
        witness.fault(1);
        assert!(scratch
            .io
            .open_file(&path, OpenFlags::Create, false)
            .is_err());
        assert_eq!(witness.sample(3), count + 1);
        assert_eq!(events.live().1, 1);
        assert!(!Path::new(&path).exists());

        let (_, file) = open(&scratch, "fault");
        let count = witness.sample(3);
        events.deny.store(true, Ordering::Relaxed);
        assert!(matches!(
            file.pwrite(
                0,
                Arc::new(Buffer::new_temporary(8192)),
                Completion::new_write(|_| {})
            ),
            Err(LimboError::DatabaseFull)
        ));
        assert_eq!(
            witness.sample(3),
            count,
            "refusal attempted a write syscall"
        );
        events.deny.store(false, Ordering::Relaxed);
        witness.fault(2);
        assert!(file
            .pwrite(
                0,
                Arc::new(Buffer::new_temporary(8192)),
                Completion::new_write(|_| {})
            )
            .is_err());
        assert_eq!(witness.sample(3), count + 2);
        assert_eq!(file.size().unwrap(), 4096);
        assert_eq!(events.live().0, witness.sample(0));
        assert_eq!(events.peak(), witness.sample(1));
        scratch.io.remove_file(&path).unwrap();
        assert_eq!(events.live().0, witness.sample(0));
        assert!(witness.sample(0) > blocks(&scratch.path));
        drop(scratch);
        drop(file);
        assert_eq!(events.live(), (0, 0));
        assert_eq!(witness.sample(0), 0);
    }

    #[test]
    fn tsp_scratch_advisory_owner_allocates_without_a_geometry_bound() {
        let root = Root::new("owner-advisory");
        let events = Arc::new(Recorder::default());
        let callback = events.clone();
        let owner = Owner::new(
            root.0.clone(),
            None,
            false,
            Box::new(move |event| {
                if let Event::Begin { bytes, .. } = event {
                    assert_eq!(bytes, 0);
                }
                callback.notify(event)
            }),
        )
        .unwrap();
        let scratch = owner.create().unwrap();
        let (path, file) = open(&scratch, "test");
        file.pwrite(
            0,
            Arc::new(Buffer::new_temporary(4096)),
            Completion::new_write(|_| {}),
        )
        .unwrap();
        assert_eq!(fs::metadata(path).unwrap().len(), 4096);
        assert_eq!(events.live().1, 2);
        drop(file);
        drop(scratch);
        assert_eq!(events.live(), (0, 0));
    }

    #[test]
    fn tsp_scratch_unlinked_blocks_stay_until_last_descriptor_close() {
        let (_root, owner, events) = fixture("owner-live");
        let scratch = owner.create().unwrap();
        let (path, first) = open(&scratch, "data.db");
        let (_, second) = open(&scratch, "data.db");
        let clone = first.clone();
        first
            .pwrite(
                0,
                Arc::new(Buffer::new_temporary(4096)),
                Completion::new_write(|_| {}),
            )
            .unwrap();
        let dir = blocks(&scratch.path);
        let file = blocks(&path);
        assert!(file > 0);
        assert_eq!(events.live(), (dir + file, 2));
        scratch.io.remove_file(&path).unwrap();
        assert!(!Path::new(&path).exists());
        assert_eq!(events.live(), (dir + file, 2));
        drop(first);
        drop(second);
        let path = scratch.path.clone();
        drop(scratch);
        assert!(path.exists());
        assert_eq!(events.live(), (dir + file, 2));
        drop(clone);
        assert!(!path.exists());
        assert_eq!(events.live(), (0, 0));
    }

    #[test]
    fn tsp_scratch_nested_factory_and_sidecars_obey_one_refusal() {
        let (root, owner, events) = fixture("owner-refuse");
        let scratch = owner.create().unwrap();
        let (main, file) = open(&scratch, "tursodb-temp.db");
        let sidecar = format!("{main}-wal");
        events.deny.store(true, Ordering::Relaxed);
        assert!(matches!(
            scratch.io.create_sync_scratch(),
            Err(LimboError::DatabaseFull)
        ));
        assert!(matches!(
            scratch.io.open_file(&sidecar, OpenFlags::Create, false),
            Err(LimboError::DatabaseFull)
        ));
        assert!(!Path::new(&sidecar).exists());
        assert!(matches!(
            file.pwrite(
                0,
                Arc::new(Buffer::new_temporary(4096)),
                Completion::new_write(|_| {})
            ),
            Err(LimboError::DatabaseFull)
        ));
        assert_eq!(fs::metadata(main).unwrap().len(), 0);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
        assert!(!scratch.io.supports_deferred_sidecars());
        assert!(scratch.io.open_shared_wal_file(&sidecar).is_err());
        drop(file);
        drop(scratch);
        assert_eq!(events.live(), (0, 0));
    }

    #[test]
    fn tsp_scratch_failed_first_child_observation_releases_created_directory() {
        let (root, scratch, _) = fixture("scratch-first-observation");
        let result = scratch.create_with_observation(directory, |_| {
            Err(io::Error::other("first scratch path observation failed"))
        });
        assert!(result.is_err());
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn tsp_scratch_failed_directory_pin_releases_created_directory() {
        let (root, owner, events) = fixture("directory-pin");
        assert!(owner
            .create_with_pin(|_| Err(io::Error::from_raw_os_error(libc::EMFILE)))
            .is_err());
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
        assert_eq!(events.live(), (0, 0));
        let scratch = owner.create().unwrap();
        assert!(scratch.path.is_dir());
    }

    #[test]
    fn tsp_scratch_failed_cleanup_retains_directory_bytes() {
        let (_root, owner, events) = fixture("owner-residual");
        let scratch = owner.create().unwrap();
        let directory_bytes = blocks(&scratch.path);
        // An unowned child must not be removed by scratch cleanup.
        let unowned = scratch.path.join("unowned");
        fs::write(&unowned, b"outside the owner").unwrap();
        drop(scratch);
        assert_eq!(fs::read(unowned).unwrap(), b"outside the owner");
        assert_eq!(events.live(), (directory_bytes, 1));
    }
}
