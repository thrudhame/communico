//! Observe allocations before the pager truncates its files. JS polling
//! alone cannot see spills that are written and released in one native call.
use crate::archive::{Change, Source};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use turso_core::io::{
    clock::{MonotonicInstant, WallClockInstant},
    Clock, File, FileSyncType, PlatformIO,
};
use turso_core::{Buffer, Completion, OpenFlags, Result, IO};

pub struct Observer {
    paths: [PathBuf; 3],
    pub archive: Option<Arc<Source>>,
    pub(crate) scratch_owner: Option<crate::ScratchOwner>,
    peak: Mutex<Option<u64>>,
    open_limit: Mutex<Option<Arc<Grant>>>,
    opens: Mutex<()>,
}

pub struct Grant {
    block: u64,
    bytes: u64,
    undo: u64,
    usage: Mutex<Usage>,
}

struct Usage {
    remaining: u64,
    required_write_bytes: Option<u64>,
    creates: u32,
    refused_create: bool,
}

tokio::task_local! {
    pub static LIMIT: Option<(Arc<Grant>, bool)>;
}

impl Grant {
    pub fn new(block: u64, bytes: u64, undo: u64, creates: u32) -> Self {
        Self {
            block,
            bytes,
            undo,
            usage: Mutex::new(Usage {
                remaining: bytes,
                required_write_bytes: None,
                creates,
                refused_create: false,
            }),
        }
    }

    fn create(&self) -> Result<()> {
        let mut usage = self.usage.lock().unwrap();
        if let Some(left) = usage.creates.checked_sub(1) {
            usage.creates = left;
            Ok(())
        } else {
            usage.refused_create = true;
            Err(turso_core::LimboError::DatabaseFull)
        }
    }

    fn charge(&self, pos: u64, len: u64, cleanup: bool) -> Result<()> {
        if len == 0 {
            return Ok(());
        }
        let mut usage = self.usage.lock().unwrap();
        let cost = (pos % self.block)
            .checked_add(len)
            .and_then(|span| span.div_ceil(self.block).checked_mul(self.block));
        let floor = if cleanup { 0 } else { self.undo };
        if let Some(left) = cost
            .and_then(|n| usage.remaining.checked_sub(n))
            .filter(|left| *left >= floor)
        {
            usage.remaining = left;
            return Ok(());
        }
        if !cleanup {
            // Measure the failed charge before submitting it to the OS. Only
            // report the work footprint: the owner separately books undo.
            let spent = self.bytes - usage.remaining;
            let required = cost.and_then(|n| spent.checked_add(n));
            usage.required_write_bytes = usage.required_write_bytes.max(required);
        }
        Err(turso_core::LimboError::DatabaseFull)
    }

    pub fn required_write_bytes(&self) -> Option<u64> {
        self.usage.lock().unwrap().required_write_bytes
    }

    pub fn refused_allocation(&self) -> bool {
        let usage = self.usage.lock().unwrap();
        usage.refused_create || usage.required_write_bytes.is_some()
    }
}

impl Observer {
    pub fn new(path: &str) -> Self {
        Self {
            paths: [
                path.into(),
                format!("{path}-log").into(),
                format!("{path}-wal").into(),
            ],
            archive: None,
            scratch_owner: None,
            peak: Mutex::new(None),
            open_limit: Mutex::new(None),
            opens: Mutex::new(()),
        }
    }

    fn track<T>(
        &self,
        path: &Path,
        change: Change,
        run: impl FnOnce() -> T,
        complete: impl FnOnce(&T) -> bool,
    ) -> T {
        let Some((archive, role)) = self.archive.as_ref().zip(
            self.paths.iter().position(|owned| owned == path),
        ) else {
            return run();
        };
        archive.track(role, change, run, complete)
    }

    fn bytes(path: &Path) -> u64 {
        fs::metadata(path).map_or(0, |metadata| metadata.blocks() * 512)
    }

    fn total(&self) -> u64 {
        self.paths.iter().map(|path| Self::bytes(path)).sum()
    }

    pub fn begin(&self) -> Measurement<'_> {
        let mut peak = self.peak.lock().unwrap();
        assert!(peak.is_none(), "checkpoint is already observed");
        *peak = Some(self.total());
        Measurement(self)
    }

    pub fn sample(&self) -> Option<u64> {
        let mut peak = self.peak.lock().unwrap();
        if let Some(peak) = peak.as_mut() {
            *peak = (*peak).max(self.total());
        }
        *peak
    }

    pub fn limit_open(&self, grant: Option<Arc<Grant>>) {
        *self.open_limit.lock().unwrap() = grant;
    }

    fn check_checkpoint_create(&self, _path: &str) -> Result<()> {
        #[cfg(target_os = "linux")]
        owned::authorize_create(self, Path::new(_path))?;
        Ok(())
    }

    fn check_create(&self, path: &str) -> Result<()> {
        if !fs::metadata(path).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) {
            return Ok(());
        }
        LIMIT
            .try_with(|limit| limit.as_ref().map_or(Ok(()), |(grant, _)| grant.create()))
            .unwrap_or(Ok(()))?;
        self.open_limit
            .lock()
            .unwrap()
            .as_ref()
            .map_or(Ok(()), |grant| grant.create())
    }

    fn check_write(&self, pos: u64, len: u64) -> Result<()> {
        LIMIT
            .try_with(|limit| -> Result<()> {
                if let Some((grant, cleanup)) = limit {
                    grant.charge(pos, len, *cleanup)?;
                }
                Ok(())
            })
            .unwrap_or(Ok(()))?;
        if let Some(grant) = self.open_limit.lock().unwrap().as_ref() {
            grant.charge(pos, len, false)?;
        }
        Ok(())
    }
}

pub struct Measurement<'a>(&'a Observer);

impl Drop for Measurement<'_> {
    fn drop(&mut self) {
        *self.0.peak.lock().unwrap() = None;
    }
}

// Delegate to the same synchronous platform backend and keep vector writes
// intact. Only paths of this database may contribute to its checkpoint peak.
pub struct ObservedIo(pub PlatformIO, pub Arc<Observer>);

#[cfg(target_os = "linux")]
pub(crate) mod owned {
    use super::*;
    use crate::checkpoint_fs::LiveReservation;
    use std::{io, ops::Range};
    use turso_core::{io::CheckpointLease, CompletionError, LimboError};

    tokio::task_local! {
        pub(crate) static CHECKPOINT: Arc<Attempt>;
    }

    pub(crate) struct Attempt {
        observer: Arc<Observer>,
        _ownership: Arc<crate::StoreLock>,
        capability: crate::checkpoint_fs::RootCapability,
        bytes: u64,
        state: Mutex<State>,
    }

    #[derive(Default)]
    struct State {
        consumed: bool,
        refused: bool,
        create_wal: bool,
        db: Option<Reservation>,
        wal: Option<Reservation>,
    }

    struct Reservation {
        file: Arc<fs::File>,
        backing: LiveReservation,
    }

    fn filesystem_error(error: io::Error) -> LimboError {
        if crate::exhausted(error.kind()) {
            LimboError::CompletionError(CompletionError::IOError(
                error.kind(),
                "checkpoint reservation",
            ))
        } else {
            LimboError::CheckpointFailed(format!("checkpoint reservation: {error}"))
        }
    }

    fn within_ceiling(bytes: u64, other_growth: u64, growth: u64, bound: u64) -> bool {
        bytes
            .checked_sub(other_growth)
            .and_then(|left| left.checked_sub(growth))
            .is_some_and(|left| bound <= left)
    }

    impl Attempt {
        pub(crate) fn new(
            observer: Arc<Observer>,
            ownership: Arc<crate::StoreLock>,
            capability: crate::checkpoint_fs::RootCapability,
            bytes: u64,
            create_wal: bool,
        ) -> Self {
            Self {
                observer,
                _ownership: ownership,
                capability,
                bytes,
                state: Mutex::new(State { create_wal, ..State::default() }),
            }
        }

        pub(crate) fn consumed(&self) -> bool {
            self.state.lock().unwrap().consumed
        }

        pub(crate) fn refused(&self) -> bool {
            self.state.lock().unwrap().refused
        }

        fn matches(&self, observer: &Arc<Observer>) -> bool {
            Arc::ptr_eq(&self.observer, observer)
        }

        fn reservation(&self, path: &Path, file: &dyn File) -> io::Result<Reservation> {
            let unsupported = || {
                io::Error::new(
                    io::ErrorKind::Unsupported,
                    "checkpoint file role or descriptor changed",
                )
            };
            self.capability.validate(&self._ownership.root)?;
            if !path.starts_with(&self._ownership.root) || fs::canonicalize(path)? != path {
                return Err(unsupported());
            }
            let fd = file.checkpoint_descriptor().ok_or_else(unsupported)?;
            let entry = fd.metadata()?;
            let expected = fs::symlink_metadata(path)?;
            if !expected.is_file()
                || entry.nlink() != 1
                || (entry.dev(), entry.ino()) != (expected.dev(), expected.ino())
            {
                return Err(unsupported());
            }
            let backing = LiveReservation::new(fd.clone(), self.capability.filesystem)?;
            backing.guard_tail()?;
            Ok(Reservation { file: fd, backing })
        }

        fn reserve(&self, file: &dyn File, ranges: &[Range<u64>], main: bool) -> Result<()> {
            let mut state = self.state.lock().unwrap();
            let State {
                db, wal, refused, ..
            } = &mut *state;
            let (owner, other) = if main { (db, wal) } else { (wal, db) };
            if main && owner.is_none() {
                *owner = Some(
                    self.reservation(&self.observer.paths[0], file)
                        .map_err(filesystem_error)?,
                );
            }
            let owner = owner
                .as_mut()
                .filter(|owner| {
                    file.checkpoint_descriptor()
                        .is_some_and(|fd| Arc::ptr_eq(&fd, &owner.file))
                })
                .ok_or_else(|| {
                    LimboError::CheckpointFailed(
                        "checkpoint reservation lost its descriptor".into(),
                    )
                })?;
            let other_growth = other
                .as_ref()
                .map(|r| r.backing.growth())
                .transpose()
                .map_err(filesystem_error)?
                .unwrap_or(0);
            let mut denied = false;
            // Refused sizing probes must not mark the attempt as refused.
            let fits = |growth, bound| within_ceiling(self.bytes, other_growth, growth, bound);
            let path = &self.observer.paths[if main { 0 } else { 2 }];
            let result = self.observer.track(path, Change::Backing, || {
                owner.backing.reserve_with_probe(ranges, fits, |growth, bound| {
                    if fits(growth, bound) {
                        return Ok(());
                    }
                    denied = true;
                    Err(io::Error::other("checkpoint lease exhausted"))
                })
            }, |_| true);
            // Descriptor allocations bypass ObservedFile, including a short
            // or failed reservation. Sample before the pager aborts them.
            self.observer.sample();
            if denied {
                *refused = true;
                return Err(LimboError::DatabaseFull);
            }
            result.map_err(filesystem_error)
        }
    }

    pub(super) fn authorize_create(observer: &Observer, path: &Path) -> Result<()> {
        CHECKPOINT
            .try_with(|attempt| {
                if !std::ptr::eq(observer, attempt.observer.as_ref()) {
                    return Ok(());
                }
                match fs::symlink_metadata(path) {
                    Ok(entry) if entry.is_file() => return Ok(()),
                    Err(error) if error.kind() == io::ErrorKind::NotFound
                        && path == attempt.observer.paths[2] => {}
                    _ => return Err(LimboError::CheckpointFailed(
                        "checkpoint cannot create a noncanonical sidecar".into(),
                    )),
                }
                let mut state = attempt.state.lock().unwrap();
                if !state.consumed || !std::mem::take(&mut state.create_wal) {
                    state.refused = true;
                    return Err(LimboError::DatabaseFull);
                }
                attempt.capability.validate(&attempt._ownership.root).map_err(filesystem_error)?;
                let parent = path.parent().ok_or_else(|| {
                    LimboError::CheckpointFailed("checkpoint WAL has no parent".into())
                })?;
                if !parent.starts_with(&attempt._ownership.root)
                    || fs::canonicalize(parent).map_err(filesystem_error)? != parent
                {
                    return Err(LimboError::CheckpointFailed(
                        "checkpoint WAL parent changed".into(),
                    ));
                }
                Ok(())
            })
            .unwrap_or(Ok(()))
    }

    pub(super) fn take(observer: &Arc<Observer>) -> Option<Arc<dyn CheckpointLease>> {
        CHECKPOINT
            .try_with(|attempt| {
                if !attempt.matches(observer) {
                    return None;
                }
                let mut state = attempt.state.lock().unwrap();
                if std::mem::replace(&mut state.consumed, true) {
                    return None;
                }
                Some(attempt.clone() as Arc<dyn CheckpointLease>)
            })
            .ok()
            .flatten()
    }

    impl CheckpointLease for Attempt {
        fn begin_wal(&self, file: &dyn File) -> Result<()> {
            let mut state = self.state.lock().unwrap();
            if let Some(owner) = &state.wal {
                if file
                    .checkpoint_descriptor()
                    .is_some_and(|fd| Arc::ptr_eq(&fd, &owner.file))
                {
                    return Ok(());
                }
                return Err(LimboError::CheckpointFailed(
                    "checkpoint WAL descriptor changed".into(),
                ));
            }
            state.wal = Some(
                self.reservation(&self.observer.paths[2], file)
                    .map_err(filesystem_error)?,
            );
            Ok(())
        }

        fn authorize_wal_write(&self, file: &dyn File, offset: u64, len: u64) -> Result<()> {
            let end = offset.checked_add(len).ok_or_else(|| {
                LimboError::CheckpointFailed("checkpoint WAL range overflow".into())
            })?;
            self.reserve_wal_commit(file, offset..end)
        }

        fn reserve_wal_commit(&self, file: &dyn File, range: Range<u64>) -> Result<()> {
            self.reserve(file, &[range], false)
        }

        fn reserve_backfill(
            &self,
            file: Arc<dyn File>,
            ranges: &[Range<u64>],
            final_size: u64,
        ) -> Result<()> {
            if ranges.iter().any(|r| r.start > r.end || r.end > final_size) {
                return Err(LimboError::CheckpointFailed(
                    "backfill exceeds final database size".into(),
                ));
            }
            self.reserve(file.as_ref(), ranges, true)
        }

        fn abort_reservations(&self) -> Result<()> {
            self.observer.sample();
            let mut state = self.state.lock().unwrap();
            let db = self.observer.track(&self.observer.paths[0], Change::Backing, || {
                state.db.as_mut().map(|r| r.backing.rollback()).transpose()
            }, io::Result::is_ok);
            let wal = self.observer.track(&self.observer.paths[2], Change::Backing, || {
                state.wal.as_mut().map(|r| r.backing.rollback()).transpose()
            }, io::Result::is_ok);
            if db.is_err() || wal.is_err() {
                return Err(LimboError::CheckpointFailed(format!(
                    "checkpoint reservation rollback: main={db:?}; WAL={wal:?}"
                )));
            }
            Ok(())
        }
    }

    #[test]
    fn tsp_checkpoint_ceiling_includes_both_files_and_next_transient_charge() {
        assert!(within_ceiling(23, 12, 7, 4));
        assert!(!within_ceiling(22, 12, 7, 4));
        assert!(!within_ceiling(u64::MAX, u64::MAX, 1, 0));
    }

    #[test]
    fn tsp_checkpoint_sidecar_guard_refuses_unowned_creation_and_symlinks() {
        use crate::checkpoint_fs::tests::{run_probe, Root};
        use std::os::unix::fs::symlink;

        let root = Root::new("sidecar-target");
        let db = root.0.join("db");
        fs::write(&db, b"existing").unwrap();
        let observer = Arc::new(Observer::new(db.to_str().unwrap()));
        let capability = run_probe(&root.0).unwrap().capability.unwrap();
        let lock = Arc::new(crate::StoreLock {
            _scratch_ancestors: Vec::new(),
            _file: fs::File::open(&db).unwrap(),
            root: root.0.clone(),
            checkpoint: Mutex::new(Some(capability)),
            scratch: Mutex::default(),
        });
        let linked = root.0.join("linked");
        let missing = root.0.join("absent");
        let dangling = root.0.join("dangling");
        symlink(&db, &linked).unwrap();
        symlink(&missing, &dangling).unwrap();
        let attempt = Arc::new(Attempt::new(observer.clone(), lock, capability, 0, false));
        CHECKPOINT.sync_scope(attempt, || {
            observer
                .check_checkpoint_create(db.to_str().unwrap())
                .unwrap();
            for unowned in [&missing, &linked, &dangling] {
                assert!(
                    matches!(
                        observer.check_checkpoint_create(unowned.to_str().unwrap()),
                        Err(LimboError::CheckpointFailed(_))
                    ),
                    "checkpoint accepted an unowned create path {}",
                    unowned.display()
                );
            }
        });
        assert!(!missing.exists());
        observer
            .check_checkpoint_create(dangling.to_str().unwrap())
            .unwrap();
    }
}

impl Clock for ObservedIo {
    fn current_time_monotonic(&self) -> MonotonicInstant {
        self.0.current_time_monotonic()
    }

    fn current_time_wall_clock(&self) -> WallClockInstant {
        self.0.current_time_wall_clock()
    }
}

impl IO for ObservedIo {
    fn lazy_temp_transaction(&self) -> bool {
        self.1.scratch_owner.is_some()
    }

    #[cfg(target_os = "linux")]
    fn create_sync_scratch(&self) -> Result<Option<turso_core::io::ScratchDirectory>> {
        self.1
            .scratch_owner
            .as_ref()
            .map(|owner| owner.create())
            .transpose()
    }

    fn open_file(&self, path: &str, flags: OpenFlags, direct: bool) -> Result<Arc<dyn File>> {
        let _open = self.1.opens.lock().unwrap();
        let creates = flags.contains(OpenFlags::Create) && !flags.contains(OpenFlags::ReadOnly);
        if creates {
            self.1.check_checkpoint_create(path)?;
        }
        if creates {
            self.1.check_create(path)?;
        }
        let file = self.1.track(
            Path::new(path), Change::Open, || self.0.open_file(path, flags, direct), Result::is_ok,
        )?;
        Ok(Arc::new(ObservedFile(file, self.1.clone(), path.into())))
    }

    fn supports_deferred_sidecars(&self) -> bool {
        self.0.supports_deferred_sidecars()
    }

    fn sync_sidecar_parent(&self, path: &str) -> Result<()> {
        self.0.sync_sidecar_parent(path)
    }

    fn remove_file(&self, path: &str) -> Result<()> {
        let _open = self.1.opens.lock().unwrap();
        if self.1.paths.iter().any(|owned| owned == Path::new(path)) {
            self.1.sample();
        }
        self.1.track(Path::new(path), Change::Remove, || self.0.remove_file(path), Result::is_ok)
    }

    fn open_shared_wal_file(&self, path: &str) -> Result<Arc<dyn File>> {
        let _open = self.1.opens.lock().unwrap();
        self.1.check_checkpoint_create(path)?;
        self.1.check_create(path)?;
        let file = self.1.track(
            Path::new(path), Change::Open, || self.0.open_shared_wal_file(path), Result::is_ok,
        )?;
        Ok(Arc::new(ObservedFile(file, self.1.clone(), path.into())))
    }

    fn supports_shared_wal_coordination(&self) -> bool {
        self.0.supports_shared_wal_coordination()
    }

    #[cfg(target_os = "linux")]
    fn take_checkpoint_lease(&self) -> Option<Arc<dyn turso_core::io::CheckpointLease>> {
        owned::take(&self.1)
    }
}

struct ObservedFile(Arc<dyn File>, Arc<Observer>, PathBuf);

impl ObservedFile {
    fn track(&self, change: Change, run: impl FnOnce() -> Result<Completion>) -> Result<Completion> {
        self.1.track(&self.2, change, run, |result| {
            result.as_ref().is_ok_and(|done| done.finished() && done.succeeded())
        })
    }
}

impl File for ObservedFile {
    #[cfg(target_os = "linux")]
    fn checkpoint_descriptor(&self) -> Option<Arc<fs::File>> {
        self.0.checkpoint_descriptor()
    }

    fn lock_file(&self, exclusive: bool) -> Result<()> {
        self.0.lock_file(exclusive)
    }

    fn unlock_file(&self) -> Result<()> {
        self.0.unlock_file()
    }

    fn pread(&self, pos: u64, completion: Completion) -> Result<Completion> {
        self.0.pread(pos, completion)
    }

    fn pwrite(&self, pos: u64, buffer: Arc<Buffer>, completion: Completion) -> Result<Completion> {
        self.1.check_write(pos, buffer.len() as u64)?;
        let size = buffer.len() as u64;
        self.track(Change::Write { pos, size }, || self.0.pwrite(pos, buffer, completion))
    }

    fn pwritev(
        &self,
        pos: u64,
        buffers: Vec<Arc<Buffer>>,
        completion: Completion,
    ) -> Result<Completion> {
        let size = buffers.iter().map(|b| b.len() as u64).sum();
        self.1.check_write(pos, size)?;
        self.track(Change::Write { pos, size }, || self.0.pwritev(pos, buffers, completion))
    }

    fn sync(&self, completion: Completion, sync_type: FileSyncType) -> Result<Completion> {
        self.track(Change::Sync, || self.0.sync(completion, sync_type))
    }

    fn size(&self) -> Result<u64> {
        self.0.size()
    }

    fn truncate(&self, len: u64, completion: Completion) -> Result<Completion> {
        if LIMIT.try_with(Option::is_some).unwrap_or(false)
            || self.1.open_limit.lock().unwrap().is_some()
        {
            let old_size = self.0.size()?;
            self.1.check_write(old_size, len.saturating_sub(old_size))?;
        }
        self.1.sample();
        self.track(Change::Truncate(len), || self.0.truncate(len, completion))
    }
}
