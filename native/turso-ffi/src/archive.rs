//! Production transaction-log archive observer. It never supplies an IO result
//! to Turso. On capture failure the source operation still owns its outcome.
use crate::{Failure, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering::Relaxed},
    Arc, Mutex, OnceLock,
};

const MAX_TAIL: u64 = 1024 * 1024;
const PIECE_SIZE: u64 = 64 * 1024;
const MAX_GENERATIONS: usize = 4096;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const HEADER: u64 = 56;

fn registry() -> &'static Mutex<HashMap<PathBuf, Arc<Session>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<PathBuf, Arc<Session>>>> = OnceLock::new();
    SESSIONS.get_or_init(Mutex::default)
}

fn failure(error: impl std::fmt::Display) -> Failure {
    Failure::binding(format!("archive: {error}"))
}

struct Session {
    spool: PathBuf,
    limit: u64,
    charged: AtomicU64,
    peak: AtomicU64,
    serial: AtomicU64,
    engine_opens: AtomicU64,
    drain_opens: AtomicU64,
    closes: AtomicU64,
    files: Mutex<HashMap<PathBuf, Arc<Source>>>,
}

impl Session {
    fn source(self: &Arc<Self>, path: &Path) -> Arc<Source> {
        self.files
            .lock()
            .unwrap()
            .entry(path.to_owned())
            .or_insert_with(|| {
                Arc::new(Source {
                    path: path.to_owned(),
                    paths: [
                        path.to_owned(),
                        format!("{}-log", path.display()).into(),
                        format!("{}-wal", path.display()).into(),
                    ],
                    session: Arc::downgrade(self),
                    inner: Mutex::default(),
                })
            })
            .clone()
    }

    fn reserve(&self, count: u64) -> bool {
        match self.charged.try_update(Relaxed, Relaxed, |used| {
            used.checked_add(count).filter(|total| *total <= self.limit)
        }) {
            Ok(before) => {
                self.peak.fetch_max(before + count, Relaxed);
                true
            }
            Err(_) => false,
        }
    }
}

pub fn observe(path: &Path) -> Option<Arc<Source>> {
    let parent = path.parent()?;
    let roots = registry().lock().unwrap();
    let session = roots.get(parent).or_else(|| roots.get(parent.parent()?))
        .or_else(|| roots.get(parent.parent()?.parent()?));
    session.map(|session| session.source(path))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    ino: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Stamp {
    fn from_meta(meta: fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            modified: (meta.mtime(), meta.mtime_nsec()),
            changed: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}

fn stamp(path: &Path) -> io::Result<Option<Stamp>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(Stamp::from_meta(meta))),
        Ok(_) => Err(io::Error::other("archive source is not a regular file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn extent(value: &Option<Stamp>) -> u64 {
    value.as_ref().map_or(0, |value| value.size)
}

type Cursor = (u64, u64);

struct Piece {
    path: PathBuf,
    generation: u64,
    start: u64,
    end: u64,
    certificate: Stamp,
}

impl Piece {
    fn cursor(&self) -> Cursor {
        (self.generation, self.end)
    }

    fn check(&self) -> io::Result<()> {
        if stamp(&self.path)?.as_ref() != Some(&self.certificate) {
            return Err(io::Error::other(format!(
                "local segment continuity lost at {} byte {}", self.generation, self.start
            )));
        }
        Ok(())
    }

    fn check_open(&self, file: &File) -> io::Result<()> {
        if Stamp::from_meta(file.metadata()?) != self.certificate {
            return Err(io::Error::other("opened piece differs from certificate"));
        }
        Ok(())
    }

    fn read(&self, offset: u64, bytes: &mut [u8]) -> io::Result<()> {
        self.check()?;
        let mut file = File::open(&self.path)?;
        self.check_open(&file)?;
        file.seek(SeekFrom::Start(offset - self.start))?;
        file.read_exact(bytes)?;
        self.check_open(&file)?;
        self.check()
    }

    fn append(&mut self, mut output: File, buffer: &[u8]) -> io::Result<()> {
        self.check()?;
        self.check_open(&output)?;
        output.write_all(buffer)?;
        let updated = Stamp::from_meta(output.metadata()?);
        if updated.size != self.certificate.size + buffer.len() as u64 {
            return Err(io::Error::other("local piece boundary changed"));
        }
        self.certificate = updated;
        self.end = self.start + self.certificate.size;
        self.check()
    }
}

#[derive(Default)]
struct State {
    seq: u64,
    main_epoch: u64,
    arm: Option<u64>,
    gap: Option<String>,
    stamps: [Option<Stamp>; 3],
    charged: u64,
    sealed_origin: u64,
    sealed: Vec<u64>,
    pieces: VecDeque<Piece>,
    // A new file is owned from create_new onward, even if certification fails.
    pending: Option<PathBuf>,
    discarded: u64,
    released: u64,
    written: u64,
    synced: u64,
    drained: u64,
    handoffs: u64,
    drained_live: u64,
    drained_handoff: u64,
}

impl State {
    fn invalidate(&mut self, reason: impl Into<String>) {
        if self.arm.is_some() && self.gap.is_none() {
            self.gap = Some(reason.into());
        }
    }

    fn active_generation(&self) -> Option<u64> {
        self.sealed_origin
            .checked_add(u64::try_from(self.sealed.len()).ok()?)
            .filter(|&generation| generation <= MAX_SAFE_INTEGER)
    }

    fn sealed_length(&self, generation: u64) -> Option<u64> {
        let index = generation.checked_sub(self.sealed_origin)?;
        let index = usize::try_from(index).ok()?;
        self.sealed.get(index).copied()
    }

    fn generation_end(&self, generation: u64, active_end: u64) -> Option<u64> {
        if self.active_generation() == Some(generation) {
            Some(active_end)
        } else {
            self.sealed_length(generation)
        }
    }

    fn normalize_floor(&mut self) {
        if self.sealed_length(self.discarded) == Some(self.released) {
            if let Some(next) = self.discarded.checked_add(1).filter(|&g| g <= MAX_SAFE_INTEGER) {
                self.discarded = next;
                self.released = 0;
            }
        }
    }

    fn compact_sealed(&mut self) -> bool {
        let Some(keep_from) = self.discarded.checked_sub(1) else {
            return false;
        };
        let Some(evict) = keep_from.checked_sub(self.sealed_origin) else {
            return false;
        };
        let Ok(count) = usize::try_from(evict) else {
            return false;
        };
        if count == 0 || count > self.sealed.len() {
            return false;
        }
        self.sealed.drain(..count);
        self.sealed_origin = keep_from;
        self.sealed.len() < MAX_GENERATIONS
    }

    fn open_piece(&mut self, session: &Session, arm: u64, start: u64) -> io::Result<(&mut Piece, File)> {
        let generation = self.active_generation()
            .ok_or_else(|| io::Error::other("generation coordinate limit reached"))?;
        let output = if let Some(piece) = self.pieces.back().filter(|piece| {
            piece.cursor() == (generation, start) && piece.certificate.size < PIECE_SIZE
        }) {
            piece.check()?;
            OpenOptions::new().append(true).open(&piece.path)?
        } else {
            let name = if start == 0 {
                format!("{arm}-{generation}")
            } else {
                format!("{arm}-{generation}-{start}")
            };
            let path = session.spool.join(name);
            let file = OpenOptions::new().append(true).create_new(true).mode(0o600).open(&path)?;
            self.pending = Some(path.clone());
            let certificate = Stamp::from_meta(file.metadata()?);
            if certificate.size != 0 {
                return Err(io::Error::other("new archive piece not empty"));
            }
            self.pieces.push_back(Piece { path, generation, start, end: start, certificate });
            self.pending = None;
            file
        };
        let piece = self.pieces.back_mut().ok_or_else(|| io::Error::other("no archive piece"))?;
        Ok((piece, output))
    }

    // A reader can request synced bytes that are not yet staged. Its first
    // byte must exist, but the cut may end at zero after a rotation.
    fn stage_target(&self, request: &Value) -> Option<Cursor> {
        if self.arm? != request["arm"].as_u64()? || self.gap.is_some() {
            return None;
        }
        let first = safe_u64(&request["seq"])?;
        let offset = safe_u64(&request["offset"])?;
        let generation = safe_u64(&request["generation"])?;
        let end = safe_u64(&request["end"])?;
        let start = (first, offset);
        let target = (generation, end);
        let first_end = self.generation_end(first, self.synced)?;
        let target_end = self.generation_end(generation, self.synced)?;
        if start < (self.discarded, self.released)
            || start >= target
            || offset >= first_end
            || end > target_end
        {
            return None;
        }
        Some(target)
    }

    fn check_pieces(&mut self) {
        if self.gap.is_none() {
            if let Err(error) = self.pieces.iter().try_for_each(Piece::check) {
                self.invalidate(error.to_string());
            }
        }
    }

    fn validate_cursor(&self, request: &Value, slice: bool) -> Result<(Cursor, u64)> {
        if self.arm.is_none() || self.arm != request["arm"].as_u64() || self.gap.is_some() {
            return Err(failure("unavailable archive incarnation"));
        }
        let generation = safe_number(request, "seq")?;
        let offset = if !slice && request.get("offset").is_none() {
            0
        } else {
            safe_number(request, "offset")?
        };
        let end = if slice { safe_number(request, "end")? } else { offset };
        let cursor = (generation, offset);
        if !slice && generation < self.sealed_origin {
            return Ok((cursor, end));
        }
        let Some(limit) = self.generation_end(generation, self.drained) else {
            return Err(failure("invalid or unavailable archive range"));
        };
        if end > limit
            || end < offset
            || end - offset > PIECE_SIZE
            || (slice && cursor < (self.discarded, self.released))
        {
            return Err(failure("invalid or unavailable archive range"));
        }
        Ok((cursor, end))
    }

    fn read_slice(&self, (generation, mut offset): Cursor, end: u64) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0; (end - offset) as usize];
        let mut index = self.pieces.partition_point(|piece| piece.cursor() <= (generation, offset));
        while offset < end {
            let piece = self.pieces.get(index)
                .filter(|p| p.generation == generation && p.start <= offset && offset < p.end)
                .ok_or_else(|| io::Error::other("missing retained archive range"))?;
            let next = piece.end.min(end);
            let start = bytes.len() - (end - offset) as usize;
            piece.read(offset, &mut bytes[start..start + (next - offset) as usize])?;
            offset = next;
            index += 1;
        }
        Ok(bytes)
    }

    fn release(&mut self, session: &Session, through: Cursor) -> io::Result<()> {
        while let Some(piece) = self.pieces.front() {
            if piece.cursor() > through {
                break;
            }
            piece.check()?;
            fs::remove_file(&piece.path)?;
            let size = piece.certificate.size;
            self.released = piece.end;
            self.pieces.pop_front();
            self.normalize_floor();
            self.charged -= size;
            session.charged.fetch_sub(size, Relaxed);
        }
        Ok(())
    }

    fn cleanup(&self) -> io::Result<()> {
        for path in self.pieces.iter().map(|p| &p.path).chain(self.pending.iter()) {
            if let Err(error) = fs::remove_file(path) {
                if error.kind() != io::ErrorKind::NotFound {
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    fn disarm(&mut self, session: &Session) -> Result<()> {
        if self.arm.is_none() {
            return Ok(());
        }
        // Keep the arm, paths and entire reservation until all unlinks
        // succeed. A retry accepts already removed pieces.
        self.cleanup().map_err(|error| {
            self.invalidate(error.to_string());
            failure(error)
        })?;
        session.charged.fetch_sub(self.charged, Relaxed);
        self.arm = None;
        self.gap = None;
        self.charged = 0;
        self.sealed_origin = 0;
        self.sealed.clear();
        self.pieces.clear();
        self.pending = None;
        self.discarded = 0;
        self.released = 0;
        self.written = 0;
        self.synced = 0;
        self.drained = 0;
        Ok(())
    }
}

pub struct Source {
    path: PathBuf,
    paths: [PathBuf; 3],
    session: std::sync::Weak<Session>,
    inner: Mutex<State>,
}

#[derive(Clone, Copy)]
pub enum Change {
    Open,
    Backing,
    Write { pos: u64, size: u64 },
    Sync,
    Truncate(u64),
    Remove,
}

impl Source {
    pub fn closed(&self) {
        if let Some(session) = self.session.upgrade() {
            session.closes.fetch_add(1, Relaxed);
            let mut state = self.inner.lock().unwrap();
            if let Err(error) = self.check_stamps(&mut state) {
                state.invalidate(error.to_string());
            }
            // A retained log can disappear during the next open's recovery.
            // Existing closed-file certificates never need a source open.
            self.drain(&session, &mut state, true);
        }
    }

    fn check_stamps(&self, state: &mut State) -> io::Result<()> {
        for (role, path) in self.paths.iter().enumerate() {
            let current = stamp(path)?;
            if state.stamps[role] != current {
                state.seq += 1;
                if role == 0 {
                    state.main_epoch += 1;
                }
                state.invalidate(format!("unobserved file change at {}", path.display()));
                state.stamps[role] = current;
            }
        }
        Ok(())
    }

    fn drain(&self, session: &Session, state: &mut State, handoff: bool) {
        let end = state.synced;
        self.drain_to(session, state, end, handoff);
    }

    fn drain_to(&self, session: &Session, state: &mut State, end: u64, handoff: bool) {
        let Some(arm) = state.arm.filter(|_| state.gap.is_none()) else {
            return;
        };
        let amount = end.saturating_sub(state.drained);
        if amount == 0 {
            return;
        }
        if amount > MAX_TAIL {
            state.invalidate("bounded native reconciliation tail exceeded");
            return;
        }
        if !session.reserve(amount) {
            state.invalidate("native archive queue overflow");
            return;
        }
        state.charged += amount;
        if let Err(error) = self.copy_tail(session, state, arm, end) {
            state.invalidate(format!("failed to read or stage completed log: {error}"));
            return;
        }
        state.drained = end;
        if handoff {
            state.drained_handoff += amount;
        } else {
            state.drained_live += amount;
        }
    }

    fn copy_tail(&self, session: &Session, state: &mut State, arm: u64, end: u64) -> io::Result<()> {
        session.drain_opens.fetch_add(1, Relaxed);
        let mut reader = File::open(&self.paths[1])?;
        let meta = reader.metadata()?;
        if !state.stamps[1]
            .as_ref()
            .is_some_and(|old| old.dev == meta.dev() && old.ino == meta.ino())
            || meta.len() < state.synced
        {
            return Err(io::Error::other("logical log identity or extent changed"));
        }
        reader.seek(SeekFrom::Start(state.drained))?;
        let mut offset = state.drained;
        let mut buffer = [0; PIECE_SIZE as usize];
        while offset < end {
            let (piece, output) = state.open_piece(session, arm, offset)?;
            let count = (end - offset).min(PIECE_SIZE - piece.certificate.size) as usize;
            reader.read_exact(&mut buffer[..count])?;
            piece.append(output, &buffer[..count])?;
            offset = piece.end;
        }
        // A source crash discards this local session. Only the destination
        // publishes, after writing/syncing its own content and its root.
        Ok(())
    }

    pub fn track<T>(
        &self,
        role: usize,
        change: Change,
        run: impl FnOnce() -> T,
        complete: impl FnOnce(&T) -> bool,
    ) -> T {
        let Some(session) = self.session.upgrade() else {
            return run();
        };
        let mut state = self.inner.lock().unwrap();
        let path = &self.paths[role];
        if state.arm.is_some() {
            match stamp(path) {
                Ok(current) if current == state.stamps[role] => {}
                _ => state.invalidate(format!("source changed outside observed IO at {}", path.display())),
            }
        }
        let overwritten = matches!(change, Change::Write { pos, .. } if pos < state.written);
        let destroys = role == 1 &&
            (overwritten || matches!(change, Change::Truncate(_) | Change::Remove));
        if destroys {
            self.drain(&session, &mut state, true);
            if state.written > state.synced && state.written > HEADER {
                state.invalidate("destructive IO crossed unsynced transaction bytes");
            }
        }
        if matches!(change, Change::Open) {
            session.engine_opens.fetch_add(1, Relaxed);
        }
        let result = run();
        if !complete(&result) {
            state.invalidate("native IO did not complete successfully");
            return result;
        }
        let prior = state.stamps[role].clone();
        match stamp(path) {
            Ok(current) => state.stamps[role] = current,
            Err(error) => state.invalidate(error.to_string()),
        }
        if prior != state.stamps[role] || destroys {
            state.seq += 1;
            if role == 0 || destroys {
                state.main_epoch += 1;
            }
        }
        if role != 1 || state.arm.is_none() || state.gap.is_some() {
            return result;
        }
        if destroys {
            match change {
                Change::Truncate(0) | Change::Remove => {
                    if state.drained != 0 {
                        if !state.active_generation().is_some_and(|g| g < MAX_SAFE_INTEGER) {
                            state.invalidate("generation coordinate limit reached");
                        } else {
                            let end = state.drained;
                            state.sealed.push(end);
                            state.normalize_floor();
                            state.handoffs += 1;
                            if state.sealed.len() >= MAX_GENERATIONS && !state.compact_sealed() {
                                state.invalidate("generation metadata limit reached");
                            }
                        }
                    }
                    state.written = 0;
                    state.synced = 0;
                    state.drained = 0;
                }
                _ => state.invalidate("logical log was overwritten or partly truncated"),
            }
        } else {
            match change {
                Change::Write { pos, size } => {
                    let end = pos.checked_add(size).filter(|&end| end <= MAX_SAFE_INTEGER);
                    if pos == state.written && end == Some(extent(&state.stamps[1])) {
                        state.written = end.unwrap();
                    } else {
                        state.invalidate("completed append did not extend the intended range");
                    }
                }
                Change::Sync => {
                    if extent(&state.stamps[1]) != state.written {
                        state.invalidate("log sync extent differs from completed append");
                    } else if state.written > HEADER {
                        state.synced = state.written;
                    }
                }
                _ => {}
            }
        }
        result
    }

    fn retire(&self, session: &Session, state: &mut State, arm: u64) -> Result<bool> {
        if state.arm != Some(arm) {
            return Ok(false);
        }
        match fs::symlink_metadata(&self.path) {
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(failure(error)),
        }
        state.disarm(session)?;
        Ok(true)
    }

    fn inspect(&self, session: &Session, op: &str, request: &Value) -> Result<Value> {
        let mut state = self.inner.lock().unwrap();
        if op == "retire" {
            let retired = self.retire(session, &mut state, number(request, "arm")?)?;
            return Ok(json!({"retired": retired}));
        }
        if op == "stage" {
            // A release, rearm or rotation may have won the race with the
            // caller's preflight. Reject stale ranges before source IO.
            if let Some((generation, end)) = state.stage_target(request) {
                self.check_stamps(&mut state).map_err(failure)?;
                state.check_pieces();
                if state.active_generation() == Some(generation) && end > state.drained {
                    self.drain_to(session, &mut state, end, false);
                }
            }
            return Ok(self.position(&state));
        }
        // Reject stale readers and bad ranges before observing any source IO.
        if matches!(op, "slice" | "release") {
            let (cursor, end) = state.validate_cursor(request, op == "slice")?;
            self.check_stamps(&mut state).map_err(failure)?;
            if state.gap.is_some() {
                return Err(failure("uncertain archive history"));
            }
            if op == "slice" {
                let bytes = state.read_slice(cursor, end).map_err(|error| {
                    state.invalidate(error.to_string());
                    failure(error)
                })?;
                drop(state);
                return Ok(json!({"hex": hex(&bytes)}));
            }
            state.release(session, cursor).map_err(|error| {
                state.invalidate(error.to_string());
                failure(error)
            })?;
        } else {
            self.check_stamps(&mut state).map_err(failure)?;
        }
        if op == "arm" {
            if request["seq"].as_u64() != Some(state.seq)
                || extent(&state.stamps[0]) == 0
                || extent(&state.stamps[1]) != 0
                || extent(&state.stamps[2]) != 0
            {
                return Err(failure("seed requires the observed quiescent checkpoint"));
            }
            state.disarm(session)?;
            state.arm = Some(session.serial.fetch_add(1, Relaxed) + 1);
        } else if op == "drain" {
            self.drain(session, &mut state, false);
            state.check_pieces();
        } else if op == "lose" {
            state.invalidate("archive consumer refused an observed segment");
        } else if !matches!(op, "position" | "release") {
            return Err(failure("invalid observer operation"));
        }
        Ok(self.position(&state))
    }

    fn position(&self, state: &State) -> Value {
        let source = state.stamps[0].as_ref().map(|value| json!({
            "dev": value.dev, "ino": value.ino, "size": value.size,
            "modified": format!("{}:{}", value.modified.0, value.modified.1),
            "changed": format!("{}:{}", value.changed.0, value.changed.1),
        }));
        json!({
            "path": self.path, "seq": state.seq, "epoch": state.main_epoch, "arm": state.arm,
            "source": source, "log": extent(&state.stamps[1]), "wal": extent(&state.stamps[2]),
            "gap": state.gap, "sealedOrigin": state.sealed_origin, "sealed": state.sealed,
            "synced": state.synced, "discarded": state.discarded, "released": state.released,
            "drained": state.drained, "handoffs": state.handoffs, "liveBytes": state.drained_live,
            "handoffBytes": state.drained_handoff,
        })
    }
}

fn field<'a>(request: &'a Value, name: &str) -> Result<&'a str> {
    request[name].as_str().ok_or_else(|| failure(name))
}

fn number(request: &Value, name: &str) -> Result<u64> {
    request[name].as_u64().ok_or_else(|| failure(name))
}

fn safe_u64(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&n| n <= MAX_SAFE_INTEGER)
}

fn safe_number(request: &Value, name: &str) -> Result<u64> {
    safe_u64(&request[name]).ok_or_else(|| failure(name))
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 15) as usize] as char);
    }
    output
}

pub fn command(request: Value) -> Result<Value> {
    let root: PathBuf = field(&request, "root")?.into();
    let op = field(&request, "op")?;
    if op == "start" {
        let spool: PathBuf = field(&request, "spool")?.into();
        let limit = request["limit"].as_u64().ok_or_else(|| failure("limit"))?;
        let mut sessions = registry().lock().unwrap();
        let spool_parent = spool.parent().ok_or_else(|| failure("missing scratch parent"))?;
        let spool_overlaps = sessions.values().any(|active| {
            active.spool == spool || active.spool.parent() == Some(spool_parent)
        });
        if !root.is_absolute() || !spool.is_absolute() || spool.starts_with(&root)
            || sessions.contains_key(&root) || spool_overlaps
            || limit > 32 * 1024 * 1024 || limit == 0
        {
            return Err(failure("invalid or overlapping archive session"));
        }
        let marker = spool_parent.join("dirty");
        let previous_dirty = marker.try_exists().map_err(failure)?;
        let mut record = OpenOptions::new().write(true).truncate(true).create(true)
            .mode(0o600).open(&marker).map_err(failure)?;
        writeln!(record, "{}", spool.display()).map_err(failure)?;
        record.sync_all().map_err(failure)?;
        File::open(marker.parent().unwrap()).and_then(|dir| dir.sync_all()).map_err(failure)?;
        sessions.insert(root, Arc::new(Session {
            spool, limit, charged: 0.into(), peak: 0.into(), serial: 0.into(),
            engine_opens: 0.into(), drain_opens: 0.into(), closes: 0.into(), files: Mutex::default(),
        }));
        return Ok(json!({"previousDirty": previous_dirty}));
    }
    let session = registry().lock().unwrap().get(&root).cloned()
        .ok_or_else(|| failure("unknown archive session"))?;
    if op == "stats" {
        return Ok(json!({
            "charged": session.charged.load(Relaxed), "peak": session.peak.load(Relaxed),
            "engineOpens": session.engine_opens.load(Relaxed),
            "drainOpens": session.drain_opens.load(Relaxed),
            "closes": session.closes.load(Relaxed),
            "sources": session.files.lock().unwrap().len(), "limit": session.limit,
        }));
    }
    if op == "drain-active" {
        let sources: Vec<_> = session.files.lock().unwrap().values().cloned().collect();
        for source in sources {
            let mut state = source.inner.lock().unwrap();
            if state.gap.is_none() && state.synced > state.drained {
                if let Err(error) = source.check_stamps(&mut state) {
                    state.invalidate(error.to_string());
                }
                source.drain(&session, &mut state, false);
            }
        }
        return Ok(Value::Null);
    }
    if op == "stop" {
        // Caller has closed all source handles and settled local publishers.
        let marker = session.spool.parent().unwrap().join("dirty");
        match fs::remove_file(&marker) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(failure(error)),
        }
        File::open(marker.parent().unwrap()).and_then(|dir| dir.sync_all()).map_err(failure)?;
        registry().lock().unwrap().remove(&root);
        return Ok(Value::Null);
    }
    if op == "positions" {
        let paths = request["paths"].as_array().ok_or_else(|| failure("missing paths"))?;
        let mut values = Vec::with_capacity(paths.len());
        for path in paths {
            let path = path.as_str().ok_or_else(|| failure("invalid path"))?;
            let path = Path::new(path);
            if !path.starts_with(&root) {
                return Err(failure("source outside archive root"));
            }
            values.push(session.source(path).inspect(&session, "position", &request)?);
        }
        return Ok(Value::Array(values));
    }
    let path = Path::new(field(&request, "path")?);
    if !path.starts_with(&root) {
        return Err(failure("source outside archive root"));
    }
    session.source(path).inspect(&session, op, &request)
}
