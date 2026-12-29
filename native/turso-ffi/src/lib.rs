//! Owned JSON replies across a small C ABI. Every pointer returned by a call
//! belongs to the caller until ffi_free. Engine work runs on Tokio workers.
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::ffi::{c_char, CStr, CString};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use turso::{Connection, Database, Value};
mod archive;
mod checkpoint;
#[cfg(target_os = "linux")]
mod checkpoint_fs;
#[cfg(target_os = "linux")]
mod scratch;

#[cfg(target_os = "linux")]
type ScratchOwner = Arc<scratch::Owner>;
#[cfg(not(target_os = "linux"))]
type ScratchOwner = Arc<()>;

#[derive(Debug)]
struct Failure {
    code: i32,
    message: String,
    last_error: String,
    required_write_bytes: Option<u64>,
    open_needs_allocation: bool,
    os_errno: Option<i32>,
}

type Result<T> = std::result::Result<T, Failure>;

impl Failure {
    fn binding(message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            code: 21,
            last_error: message.clone(),
            message,
            required_write_bytes: None,
            open_needs_allocation: false,
            os_errno: None,
        }
    }
}

impl From<turso::Error> for Failure {
    fn from(error: turso::Error) -> Self {
        let code = match &error {
            turso::Error::Busy(_) => 5,
            turso::Error::BusySnapshot(_) => 517,
            turso::Error::Interrupt(_) => 9,
            turso::Error::Constraint(_) => 19,
            turso::Error::Misuse(_) => 21,
            turso::Error::Readonly(_) => 8,
            turso::Error::DatabaseFull(_) => 13,
            turso::Error::NotAdb(_) => 26,
            turso::Error::Corrupt(_) => 11,
            turso::Error::IoError(kind, _) if exhausted(*kind) => 13,
            turso::Error::IoError(..) => 10,
            _ => 1,
        };
        Self {
            code,
            message: error.to_string(),
            last_error: format!("{error:?}"),
            required_write_bytes: None,
            open_needs_allocation: false,
            os_errno: None,
        }
    }
}

fn exhausted(kind: std::io::ErrorKind) -> bool {
    matches!(
        kind,
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
    )
}

struct File {
    database: Arc<Database>,
    checkpoint: Arc<checkpoint::Observer>,
    references: usize,
    connecting: usize,
    path: PathBuf,
    managed: bool,
    scratch: Option<ScratchOwner>,
}

#[derive(Default)]
struct Opening {
    done: Mutex<bool>,
    finished: Condvar,
}

// A reservation survives failure and unwind, so waiters always retry against
// the registry after the sole initializer has either published or failed.
struct OpenReservation {
    path: PathBuf,
    opening: Arc<Opening>,
}

impl Drop for OpenReservation {
    fn drop(&mut self) {
        if let Ok(mut handles) = handles() {
            handles.opening.remove(&self.path);
        }
        if let Ok(mut done) = self.opening.done.lock() {
            *done = true;
            self.opening.finished.notify_all();
        }
    }
}

struct Connecting(u32);

impl Drop for Connecting {
    fn drop(&mut self) {
        if let Ok(mut handles) = handles() {
            if let Some(file) = handles.files.get_mut(&self.0) {
                file.connecting -= 1;
            }
        }
    }
}

type SharedConnection = Arc<tokio::sync::Mutex<Connection>>;
type ConnectionLimit = Option<Arc<checkpoint::Grant>>;

#[cfg(test)]
const FIXTURE_SIGNAL_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

struct StoreLock {
    _file: std::fs::File,
    _scratch_ancestors: Vec<std::fs::File>,
    root: PathBuf,
    #[cfg(target_os = "linux")]
    checkpoint: Mutex<Option<checkpoint_fs::RootCapability>>,
    scratch: Mutex<Option<ScratchOwner>>,
}

#[derive(Default)]
struct Handles {
    next: u32,
    files: HashMap<u32, File>,
    paths: HashMap<PathBuf, u32>,
    opening: HashMap<PathBuf, Arc<Opening>>,
    connections: HashMap<u32, (u32, SharedConnection, ConnectionLimit)>,
    locks: HashMap<u32, Arc<StoreLock>>,
}

impl Handles {
    fn id(&mut self) -> Result<u32> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| Failure::binding("handle space exhausted"))?;
        Ok(self.next)
    }
}

fn handles() -> Result<MutexGuard<'static, Handles>> {
    static HANDLES: OnceLock<Mutex<Handles>> = OnceLock::new();
    HANDLES
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| Failure::binding("handle registry poisoned"))
}

fn run<T: Send + 'static>(
    future: impl std::future::Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    static RUNTIME: OnceLock<std::result::Result<tokio::runtime::Runtime, String>> =
        OnceLock::new();
    let runtime = RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Failure::binding)?;
    runtime
        .block_on(runtime.spawn(future))
        .map_err(|e| Failure::binding(format!("runtime task: {e}")))?
}

unsafe fn text(pointer: *const c_char) -> Result<String> {
    if pointer.is_null() {
        return Err(Failure::binding("null string"));
    }
    CStr::from_ptr(pointer)
        .to_str()
        .map(str::to_owned)
        .map_err(|e| Failure::binding(e.to_string()))
}

fn reply(call: impl FnOnce() -> Result<Json>) -> *mut c_char {
    // Include serialization in the unwind boundary as well as the operation.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let value = match call() {
            Ok(value) => json!({"code": 0, "value": value}),
            Err(error) => json!({"code": error.code, "message": error.message,
                                 "last_error": error.last_error,
                                 "required_write_bytes": error.required_write_bytes,
                                 "open_needs_allocation": error.open_needs_allocation,
                                 "os_errno": error.os_errno}),
        };
        CString::new(value.to_string())
    }));
    match result {
        Ok(Ok(value)) => value.into_raw(),
        _ => CString::new(
            r#"{"code":21,"message":"Rust panic","last_error":"ABI operation panicked"}"#,
        )
        .map(CString::into_raw)
        .unwrap_or(std::ptr::null_mut()),
    }
}

fn parameters(text: String) -> Result<Vec<Value>> {
    let values: Vec<Json> =
        serde_json::from_str(&text).map_err(|e| Failure::binding(e.to_string()))?;
    values
        .into_iter()
        .map(|value| {
            Ok(match value {
                Json::Null => Value::Null,
                Json::String(value) => Value::Text(value),
                Json::Number(value) => match value.as_i64() {
                    Some(value) => Value::Integer(value),
                    None => Value::Real(
                        value
                            .as_f64()
                            .ok_or_else(|| Failure::binding("invalid numeric parameter"))?,
                    ),
                },
                Json::Array(values) => Value::Blob(
                    values
                        .into_iter()
                        .map(|value| {
                            value
                                .as_u64()
                                .filter(|value| *value <= 255)
                                .map(|value| value as u8)
                                .ok_or_else(|| Failure::binding("invalid blob byte"))
                        })
                        .collect::<Result<Vec<_>>>()?,
                ),
                _ => return Err(Failure::binding("unsupported parameter")),
            })
        })
        .collect()
}

async fn query(connection: &Connection, sql: &str, parameters: Vec<Value>) -> Result<Json> {
    let mut statement = connection.prepare(sql).await?;
    let names = statement.column_names();
    let mut rows = statement
        .query(turso::params::Params::Positional(parameters))
        .await?;
    let mut output = Vec::new();
    while let Some(row) = rows.next().await? {
        let mut object = serde_json::Map::new();
        for (index, name) in names.iter().enumerate() {
            let value = match row.get_value(index)? {
                Value::Null => Json::Null,
                Value::Integer(value) => json!(value),
                Value::Real(value) => {
                    // serde_json maps infinities to null. Reject before that
                    // lossy boundary so callers never mistake an error for SQL NULL.
                    if !value.is_finite() {
                        return Err(Failure::binding("query returned nonfinite REAL"));
                    }
                    json!(value)
                }
                Value::Text(value) => json!(value),
                Value::Blob(value) => json!(value),
            };
            object.insert(name.clone(), value);
        }
        output.push(Json::Object(object));
    }
    Ok(json!(output))
}

fn connection(handle: u32) -> Result<(SharedConnection, ConnectionLimit)> {
    handles()?
        .connections
        .get(&handle)
        .map(|(_, value, limit)| (value.clone(), limit.clone()))
        .ok_or_else(|| Failure::binding("invalid connection"))
}

#[no_mangle]
pub extern "C" fn ffi_set_limit(
    handle: u32,
    block: u64,
    bytes: u64,
    undo: u64,
    creates: u32,
) -> *mut c_char {
    reply(|| {
        if block == 0 || undo > bytes {
            return Err(Failure::binding("invalid native grant"));
        }
        let mut handles = handles()?;
        let (_, _, limit) = handles
            .connections
            .get_mut(&handle)
            .ok_or_else(|| Failure::binding("invalid connection"))?;
        *limit = Some(Arc::new(checkpoint::Grant::new(
            block, bytes, undo, creates,
        )));
        Ok(Json::Null)
    })
}

fn run_limited<T: Send + 'static>(
    limit: ConnectionLimit,
    cleanup: bool,
    work: impl std::future::Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    let result = run(checkpoint::LIMIT.scope(limit.clone().map(|grant| (grant, cleanup)), work));
    result.map_err(|mut error| {
        if !cleanup {
            error.required_write_bytes = limit.and_then(|grant| grant.required_write_bytes());
        }
        error
    })
}

fn canonical_file(path: &str) -> Result<PathBuf> {
    let path = Path::new(path);
    if path.exists() {
        return path
            .canonicalize()
            .map_err(|e| Failure::binding(e.to_string()));
    }
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .ok_or_else(|| Failure::binding("invalid file path"))?;
    Ok(parent
        .canonicalize()
        .map_err(|e| Failure::binding(e.to_string()))?
        .join(name))
}

#[no_mangle]
pub unsafe extern "C" fn ffi_open(path: *const c_char) -> *mut c_char {
    reply(|| {
        open_file(
            canonical_file(&text(path)?)?,
            None,
            false,
            |name, observer| initialize_database(name, observer, false, false),
        )
        .map(|id| json!(id))
    })
}

/// Query enforcement on this filesystem, not the limit assigned to an identity.
/// Unsupported kernels/filesystems and denied probes report no detected quota.
#[no_mangle]
pub unsafe extern "C" fn ffi_quota_enforced(path: *const c_char) -> *mut c_char {
    reply(|| Ok(json!(quota_enforced(Path::new(&text(path)?)))))
}

/// Probe the root of an exclusively owned managed Store before creating any
/// children. A probe failure is advisory here, not a Store startup error.
#[no_mangle]
pub unsafe extern "C" fn ffi_checkpoint_filesystem_probe(
    owner: u32,
    plan: *const c_char,
) -> *mut c_char {
    reply(|| {
        let owner = handles()?
            .locks
            .get(&owner)
            .cloned()
            .ok_or_else(|| Failure::binding("invalid Store owner"))?;
        Ok(checkpoint_filesystem(&owner, &text(plan)?))
    })
}

fn checkpoint_filesystem(_owner: &StoreLock, _plan: &str) -> Json {
    #[cfg(target_os = "linux")]
    {
        // Keep the descriptor identity opaque to JavaScript (u64 inodes).
        if _plan.is_empty() {
            return match checkpoint_fs::checkpoint_probe_plan(&_owner.root) {
                Ok(plan) => json!({"bytes": plan.bytes, "plan": plan.encode()}),
                Err(error) => json!({"unavailable": error.to_string()}),
            };
        }
        let Some(plan) = checkpoint_fs::ProbePlan::decode(_plan) else {
            return json!({"unavailable": "invalid checkpoint probe plan"});
        };
        let mut capability = _owner.checkpoint.lock().unwrap();
        *capability = None;
        return match checkpoint_fs::probe_checkpoint_directory(&_owner.root, plan) {
            Ok(probe) => {
                *capability = probe.capability;
                drop(capability);
                if let Some(measured) = probe.capability {
                    if let Some(scratch) = _owner.scratch.lock().unwrap().as_ref() {
                        scratch.qualify(measured.filesystem);
                    }
                }
                json!({"allocationUnit": probe.allocation_unit,
                    "inPlace": probe.in_place, "preparedNoCow": probe.prepared_nocow})
            }
            Err(error) if matches!(error.raw_os_error(), Some(libc::ENOSPC | libc::EDQUOT)) => {
                json!({"deferred": error.to_string()})
            }
            Err(error) => json!({"unavailable": error.to_string()}),
        };
    }
    #[cfg(not(target_os = "linux"))]
    json!({"unavailable": "checkpoint filesystem probe requires Linux"})
}

fn quota_enforced(_path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        // O_PATH selects the actual filesystem without opening file contents
        // or needing access to its block device (e.g. inside a container).
        let Ok(file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
            .open(_path)
        else {
            return false;
        };
        // Linux uapi dqblk_xfs.h: fs_quota_statv v1 is a fixed 160 bytes;
        // qs_flags is a native-endian u16 at offset 2. Querying any supported
        // quota type returns flags for all three types.
        const Q_XGETQSTATV: libc::c_uint = (b'X' as libc::c_uint) << 8 | 8;
        const ENFORCED: u16 = (1 << 1) | (1 << 3) | (1 << 5);
        for kind in 0..3 {
            let mut status = [0u8; 160];
            status[0] = 1;
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_quotactl_fd,
                    file.as_raw_fd(),
                    (Q_XGETQSTATV << 8) | kind,
                    0 as libc::c_uint,
                    status.as_mut_ptr(),
                )
            };
            if rc == 0 {
                return u16::from_ne_bytes([status[2], status[3]]) & ENFORCED != 0;
            }
        }
    }
    false
}

#[no_mangle]
pub unsafe extern "C" fn ffi_open_bounded(
    path: *const c_char,
    block: u64,
    bytes: u64,
    creates: u32,
) -> *mut c_char {
    open_bounded(path, block, bytes, creates, None, false)
}

#[no_mangle]
pub unsafe extern "C" fn ffi_open_existing(path: *const c_char) -> *mut c_char {
    open_bounded(path, 1, 0, 0, None, true)
}

type ScratchCallback = unsafe extern "C" fn(u32, u64, u32, i64, i64, i64) -> bool;

/// Owners feeding the same Capacity must serialize on the same native lock.
#[no_mangle]
pub extern "C" fn ffi_store_scratch_runtime() -> u64 {
    #[cfg(target_os = "linux")]
    return scratch::runtime_id();
    #[cfg(not(target_os = "linux"))]
    return 0;
}

#[no_mangle]
pub extern "C" fn ffi_store_scratch_geometry(owner: u32) -> *mut c_char {
    reply(|| {
        let owner = handles()?
            .locks
            .get(&owner)
            .cloned()
            .ok_or_else(|| Failure::binding("invalid Store owner"))?;
        #[cfg(target_os = "linux")]
        return Ok(
            match scratch::Owner::check_geometry(
                &owner.root.join(".scratch"),
                scratch_checkpoint_geometry(&owner),
            ) {
                Ok(()) => Json::Null,
                Err(error) => json!(error.to_string()),
            },
        );
        #[cfg(not(target_os = "linux"))]
        {
            let _ = owner;
            Ok(json!("synchronous Store scratch requires Linux"))
        }
    })
}

#[cfg(target_os = "linux")]
fn scratch_checkpoint_geometry(owner: &StoreLock) -> Option<checkpoint_fs::Ext4Capability> {
    owner
        .checkpoint
        .lock()
        .unwrap()
        .map(|capability| capability.filesystem)
}

/// Register one callback on the Store lock before opening its files. The
/// caller must keep the callback alive until successful Store lock close.
#[no_mangle]
pub unsafe extern "C" fn ffi_store_scratch(
    owner: u32,
    callback: Option<ScratchCallback>,
    bounded: bool,
) -> *mut c_char {
    reply(|| {
        #[cfg(target_os = "linux")]
        {
            let callback = callback.ok_or_else(|| Failure::binding("missing scratch callback"))?;
            let handles = handles()?;
            let owner = handles
                .locks
                .get(&owner)
                .ok_or_else(|| Failure::binding("invalid Store owner"))?;
            let mut slot = owner.scratch.lock().unwrap();
            if slot.is_some() {
                return Err(Failure::binding("Store already has a scratch callback"));
            }
            *slot = Some(
                scratch::Owner::new(
                    owner.root.join(".scratch"),
                    scratch_checkpoint_geometry(owner),
                    bounded,
                    Box::new(move |event| {
                        use scratch::Event;
                        match event {
                            Event::Begin { bytes, inodes } => callback(0, bytes, inodes, 0, 0, 0),
                            Event::Settle {
                                scratch,
                                root,
                                inodes,
                            } => callback(1, 0, 0, scratch, root, inodes),
                            Event::Uncertain => callback(2, 0, 0, 0, 0, 0),
                            Event::Cleanup => callback(3, 0, 0, 0, 0, 0),
                        }
                    }),
                )
                .map_err(|e| Failure::binding(e.to_string()))?,
            );
            Ok(Json::Null)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (owner, callback, bounded);
            Err(Failure::binding("synchronous Store scratch requires Linux"))
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn ffi_open_store(
    path: *const c_char,
    block: u64,
    bytes: u64,
    creates: u32,
    owner: u32,
    existing: bool,
) -> *mut c_char {
    open_bounded(path, block, bytes, creates, Some(owner), existing)
}

unsafe fn open_bounded(
    path: *const c_char,
    block: u64,
    bytes: u64,
    creates: u32,
    owner: Option<u32>,
    defer_checkpoint: bool,
) -> *mut c_char {
    reply(|| {
        if block == 0 {
            return Err(Failure::binding("invalid native grant"));
        }
        let path = canonical_file(&text(path)?)?;
        let scratch_owner = owner
            .map(|handle| store_scratch(handle, &path))
            .transpose()?;
        open_file(path, scratch_owner, true, |name, observer| {
            let grant = Arc::new(checkpoint::Grant::new(block, bytes, 0, creates));
            observer.limit_open(Some(grant.clone()));
            let result = initialize_database(name, observer.clone(), true, defer_checkpoint);
            observer.limit_open(None);
            result.map_err(|mut error| {
                error.required_write_bytes = grant.required_write_bytes();
                error.open_needs_allocation = error.code == 13 && grant.refused_allocation();
                error
            })
        })
        .map(|id| json!(id))
    })
}

fn store_scratch(handle: u32, path: &Path) -> Result<ScratchOwner> {
    let handles = handles()?;
    let owner = handles
        .locks
        .get(&handle)
        .ok_or_else(|| Failure::binding("invalid Store owner"))?;
    if !path.starts_with(&owner.root) || path.starts_with(owner.root.join(".scratch")) {
        return Err(Failure::binding(
            "managed database is outside its Store data paths",
        ));
    }
    let scratch = owner.scratch.lock().unwrap().clone();
    scratch.ok_or_else(|| Failure::binding("Store has no scratch callback"))
}

#[no_mangle]
pub extern "C" fn ffi_recovery_state(file: u32) -> *mut c_char {
    reply(|| {
        let database = handles()?
            .files.get(&file)
            .ok_or_else(|| Failure::binding("invalid database"))?
            .database.clone();
        let (wal_missing, log_missing) = database.deferred_sidecars_missing()?;
        Ok(
            json!({"pending": database.has_committed_wal()?, "walMissing": wal_missing, "logMissing": log_missing}),
        )
    })
}

#[no_mangle]
pub unsafe extern "C" fn ffi_archive(request: *const c_char) -> *mut c_char {
    reply(|| {
        let value: Json = serde_json::from_str(&text(request)?)
            .map_err(|error| Failure::binding(error.to_string()))?;
        if matches!(value["op"].as_str(), Some("start" | "stop")) {
            let root = Path::new(value["root"].as_str().ok_or_else(|| Failure::binding("archive root missing"))?);
            let open = handles()?;
            if open.paths.keys().chain(open.opening.keys()).any(|path| path.starts_with(root)) {
                return Err(Failure::binding("archive lifecycle requires closed source handles"));
            }
            return archive::command(value);
        }
        archive::command(value)
    })
}

fn initialize_database(
    name: String,
    observer: Arc<checkpoint::Observer>,
    managed: bool,
    defer_checkpoint: bool,
) -> Result<Database> {
    run(async move {
        let io = turso_core::io::PlatformIO::new().map_err(|e| Failure::binding(e.to_string()))?;
        let database = turso::Builder::new_local(&name)
            .with_io_impl(Arc::new(checkpoint::ObservedIo(io, observer)))
            .with_deferred_mvcc_open_checkpoint(defer_checkpoint)
            .build()
            .await?;
        let connection = database.connect()?;
        query(&connection, "PRAGMA journal_mode=mvcc", vec![]).await?;
        query(&connection, "PRAGMA synchronous=FULL", vec![]).await?;
        if managed {
            // A group leader can write a peer's frame under its task-local
            // grant, then report the peer's refusal after writing its own.
            // Keep one log pwrite + sync per managed commit, and leave all
            // checkpoint writes to the explicit maintenance path.
            query(&connection, "PRAGMA mvcc_group_commit=off", vec![]).await?;
            query(&connection, "PRAGMA mvcc_checkpoint_threshold=-1", vec![]).await?;
        }
        Ok(database)
    })
}

fn open_file(
    path: PathBuf,
    scratch_owner: Option<ScratchOwner>,
    managed: bool,
    initialize: impl FnOnce(String, Arc<checkpoint::Observer>) -> Result<Database>,
) -> Result<u32> {
    let reservation = loop {
        let mut handles = handles()?;
        if let Some(handle) = handles.paths.get(&path).copied() {
            let file = handles
                .files
                .get_mut(&handle)
                .ok_or_else(|| Failure::binding("missing file handle"))?;
            let same_owner = match (&file.scratch, &scratch_owner) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            };
            if file.managed != managed || !same_owner {
                return Err(Failure::binding(
                    "database already open in a different capacity mode",
                ));
            }
            file.references += 1;
            return Ok(handle);
        }
        if let Some(opening) = handles.opening.get(&path).cloned() {
            drop(handles);
            let done = opening
                .done
                .lock()
                .map_err(|_| Failure::binding("opening reservation poisoned"))?;
            drop(
                opening
                    .finished
                    .wait_while(done, |done| !*done)
                    .map_err(|_| Failure::binding("opening reservation poisoned"))?,
            );
            continue;
        }
        let opening = Arc::new(Opening::default());
        handles.opening.insert(path.clone(), opening.clone());
        break OpenReservation {
            path: path.clone(),
            opening,
        };
    };
    let name = path
        .to_str()
        .ok_or_else(|| Failure::binding("non-UTF8 path"))?
        .to_owned();
    let mut observer = checkpoint::Observer::new(&name);
    observer.scratch_owner = scratch_owner.clone();
    observer.archive = archive::observe(&path);
    let checkpoint = Arc::new(observer);
    let database = Arc::new(initialize(name, checkpoint.clone())?);
    let handle = {
        let mut handles = handles()?;
        let handle = handles.id()?;
        handles.paths.insert(path.clone(), handle);
        handles.files.insert(
            handle,
            File {
                database,
                checkpoint,
                references: 1,
                connecting: 0,
                path,
                managed,
                scratch: scratch_owner,
            },
        );
        handle
    };
    drop(reservation);
    Ok(handle)
}

#[cfg(test)]
mod registry_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn decoded(pointer: *mut c_char) -> Json {
        let result = unsafe { text(pointer) }.unwrap();
        unsafe { ffi_free(pointer) };
        serde_json::from_str(&result).unwrap()
    }

    #[test]
    fn same_mode_shares_but_mixed_mode_cannot_borrow_a_handle() {
        let dir = PathBuf::from(std::env::var("TMPDIR").unwrap())
            .join(format!("registry-mode-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        for managed in [false, true] {
            let path = CString::new(
                dir.join(if managed { "managed" } else { "plain" })
                    .to_str()
                    .unwrap(),
            )
            .unwrap();
            let open = |bounded| unsafe {
                decoded(if bounded {
                    ffi_open_bounded(path.as_ptr(), 4096, 1024 * 1024, 3)
                } else {
                    ffi_open(path.as_ptr())
                })
            };
            let first = open(managed);
            assert_eq!(first["code"], 0, "{first}");
            let id = first["value"].as_u64().unwrap() as u32;
            assert_eq!(open(managed), first);
            let mixed = open(!managed);
            if mixed["code"] == 0 {
                decoded(ffi_close(mixed["value"].as_u64().unwrap() as u32, 0, false));
            }
            for _ in 0..2 {
                assert_eq!(decoded(ffi_close(id, 0, false))["code"], 0);
            }
            assert_eq!(mixed["code"], 21, "{mixed}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn native_io_distinguishes_quota_from_other_io_errors() {
        use std::io::ErrorKind;
        for kind in [ErrorKind::StorageFull, ErrorKind::QuotaExceeded] {
            assert_eq!(
                Failure::from(turso::Error::IoError(kind, "pwrite")).code,
                13
            );
        }
        assert_eq!(
            Failure::from(turso::Error::IoError(ErrorKind::PermissionDenied, "pwrite")).code,
            10
        );
    }

    #[test]
    fn publication_distinguishes_errno_without_reclassifying_io() {
        for (errno, code) in [
            (libc::EDQUOT, 13),
            (libc::ENOSPC, 13),
            (libc::EEXIST, 19),
            (libc::EACCES, 10),
        ] {
            let failure =
                publication_failure(std::io::Error::from_raw_os_error(errno)).unwrap_err();
            assert_eq!(failure.code, code);
            assert!(failure.last_error.contains(&format!("code: {errno},")));
        }
        assert_eq!(
            publication_failure(std::io::Error::from_raw_os_error(libc::EXDEV)).unwrap(),
            json!(false)
        );
    }

    #[test]
    fn slow_open_does_not_block_unrelated_registry_work() {
        let (entered, ready) = mpsc::channel();
        let (release, held) = mpsc::channel();
        let slow = std::thread::spawn(move || {
            open_file(
                PathBuf::from("slow-registry-test"),
                None,
                false,
                |_, _| {
                    entered.send(()).unwrap();
                    held.recv().unwrap();
                    Err(Failure::binding("injected initialization failure"))
                },
            )
        });
        ready.recv_timeout(FIXTURE_SIGNAL_WAIT).unwrap();
        let (completed, result) = mpsc::channel();
        let fast = std::thread::spawn(move || {
            let outcome = open_file(
                PathBuf::from("other-registry-test"),
                None,
                false,
                |_, _| Err(Failure::binding("independent initialization")),
            );
            completed.send(outcome.is_err()).unwrap();
        });
        let independent = result.recv_timeout(Duration::from_secs(1));
        release.send(()).unwrap();
        assert!(slow.join().unwrap().is_err());
        fast.join().unwrap();
        assert_eq!(
            independent.ok(),
            Some(true),
            "registry held during initialization"
        );
    }

    #[test]
    fn same_path_has_one_initializer_and_failure_releases_waiters() {
        let (entered, ready) = mpsc::channel();
        let (release, held) = mpsc::channel();
        let first = std::thread::spawn(move || {
            open_file(
                PathBuf::from("same-registry-test"),
                None,
                false,
                |_, _| {
                    entered.send(()).unwrap();
                    held.recv().unwrap();
                    Err(Failure::binding("first initialization fails"))
                },
            )
        });
        ready.recv_timeout(FIXTURE_SIGNAL_WAIT).unwrap();
        let (entered_second, second_ready) = mpsc::channel();
        let second = std::thread::spawn(move || {
            open_file(
                PathBuf::from("same-registry-test"),
                None,
                false,
                |_, _| {
                    entered_second.send(()).unwrap();
                    Err(Failure::binding("retry initialization fails"))
                },
            )
        });
        let premature = second_ready.recv_timeout(Duration::from_millis(100));
        release.send(()).unwrap();
        assert!(first.join().unwrap().is_err());
        assert!(second.join().unwrap().is_err());
        assert!(premature.is_err(), "same path initialized concurrently");
        second_ready.recv_timeout(FIXTURE_SIGNAL_WAIT).unwrap();
        assert!(!handles()
            .unwrap()
            .opening
            .contains_key(&PathBuf::from("same-registry-test")));
    }

    #[test]
    fn connecting_releases_registry_but_reserves_file_lifetime() {
        let dir = std::path::PathBuf::from(std::env::var("TMPDIR").unwrap())
            .join(format!("registry-connect-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let handle = open_file(dir.join("data.db"), None, false, |name, observer| {
            initialize_database(name, observer, false, false)
        })
        .unwrap();
        let (entered, ready) = mpsc::channel();
        let (release, held) = mpsc::channel();
        let connecting = std::thread::spawn(move || {
            connect_file(handle, None, |connection| {
                entered.send(()).unwrap();
                held.recv().unwrap();
                Ok(connection)
            })
        });
        ready.recv_timeout(FIXTURE_SIGNAL_WAIT).unwrap();
        let (completed, result) = mpsc::channel();
        let closing = std::thread::spawn(move || {
            let pointer = ffi_close(handle, 0, false);
            let result = unsafe { text(pointer) }.unwrap();
            unsafe { ffi_free(pointer) };
            completed
                .send(serde_json::from_str::<Json>(&result).unwrap())
                .unwrap();
        });
        let close_result = result.recv_timeout(Duration::from_secs(1));
        release.send(()).unwrap();
        let connection = connecting.join().unwrap().unwrap();
        closing.join().unwrap();
        unsafe { ffi_free(ffi_close(connection, 1, false)) };
        unsafe { ffi_free(ffi_close(handle, 0, false)) };
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(close_result.unwrap()["code"], 21);
    }
}

#[no_mangle]
pub extern "C" fn ffi_connect(handle: u32) -> *mut c_char {
    connect(handle, None)
}

#[no_mangle]
pub extern "C" fn ffi_connect_bounded(handle: u32) -> *mut c_char {
    connect(handle, Some(Arc::new(checkpoint::Grant::new(1, 0, 0, 0))))
}

fn connect(handle: u32, limit: ConnectionLimit) -> *mut c_char {
    reply(|| {
        let startup_limit = limit.clone();
        connect_file(handle, limit, |connection| {
            run_limited(startup_limit, false, async move {
                query(&connection, "PRAGMA synchronous=FULL", vec![]).await?;
                Ok(connection)
            })
        })
        .map(|id| json!(id))
    })
}

fn connect_file(
    handle: u32,
    limit: ConnectionLimit,
    initialize: impl FnOnce(Connection) -> Result<Connection>,
) -> Result<u32> {
    let (database, connecting) = {
        let mut handles = handles()?;
        let file = handles
            .files
            .get_mut(&handle)
            .ok_or_else(|| Failure::binding("invalid database"))?;
        file.connecting += 1;
        (file.database.clone(), Connecting(handle))
    };
    let connection = checkpoint::LIMIT
        .sync_scope(limit.clone().map(|grant| (grant, false)), || {
            initialize(database.connect()?)
        })?;
    let id = {
        let mut handles = handles()?;
        let id = handles.id()?;
        handles.connections.insert(
            id,
            (handle, Arc::new(tokio::sync::Mutex::new(connection)), limit),
        );
        id
    };
    drop(connecting);
    Ok(id)
}

#[no_mangle]
pub unsafe extern "C" fn ffi_exec(handle: u32, sql: *const c_char) -> *mut c_char {
    reply(|| {
        let (connection, limit) = connection(handle)?;
        let sql = text(sql)?;
        run_limited(limit, false, async move {
            connection.lock().await.execute_batch(sql).await?;
            Ok(Json::Null)
        })
    })
}

// The pin does not decode SQL-escaped path literals. Keep every SQL path
// controlled, even when the real store/staging ancestors contain quote marks.
#[no_mangle]
pub unsafe extern "C" fn ffi_vacuum_into(handle: u32, staging: *const c_char) -> *mut c_char {
    reply(|| {
        let staging = PathBuf::from(text(staging)?);
        if !std::fs::symlink_metadata(&staging)
            .map_err(|error| Failure::binding(error.to_string()))?
            .is_dir()
        {
            return Err(Failure::binding("backup staging must be a real directory"));
        }
        let directory =
            std::fs::File::open(&staging).map_err(|error| Failure::binding(error.to_string()))?;
        let sql = format!(
            "VACUUM INTO '/proc/self/fd/{}/data.db'",
            directory.as_raw_fd()
        );
        let (connection, limit) = connection(handle)?;
        run_limited(limit, false, async move {
            let connection = connection.lock().await;
            if !connection.is_autocommit()? {
                return Err(Failure::binding("backup snapshot requires autocommit"));
            }
            connection.execute_batch(sql).await?;
            drop(directory);
            Ok(Json::Null)
        })
    })
}

// Atomic no-replace publication; false means the caller must stage a copy on
// the destination filesystem. Never emulate no-replace with stat + rename.
#[no_mangle]
pub unsafe extern "C" fn ffi_rename_noreplace(
    source: *const c_char,
    destination: *const c_char,
) -> *mut c_char {
    unsafe extern "C" {
        fn renameat2(
            olddirfd: i32,
            oldpath: *const c_char,
            newdirfd: i32,
            newpath: *const c_char,
            flags: u32,
        ) -> i32;
    }
    reply(|| {
        let source =
            CString::new(text(source)?).map_err(|error| Failure::binding(error.to_string()))?;
        let destination = CString::new(text(destination)?)
            .map_err(|error| Failure::binding(error.to_string()))?;
        if renameat2(-100, source.as_ptr(), -100, destination.as_ptr(), 1) == 0 {
            return Ok(json!(true));
        }
        publication_failure(std::io::Error::last_os_error())
    })
}

fn publication_failure(error: std::io::Error) -> Result<Json> {
    let os_errno = error.raw_os_error();
    let code = match os_errno {
        Some(libc::EXDEV) => return Ok(json!(false)),
        Some(libc::EEXIST) => 19,
        _ if exhausted(error.kind()) => 13,
        _ => 10,
    };
    Err(Failure {
        code,
        message: format!("no-replace publication failed: {error}"),
        last_error: format!("{error:?}"),
        required_write_bytes: None,
        open_needs_allocation: false,
        os_errno,
    })
}

fn lock_store_file(path: &Path, shared: bool) -> Result<std::fs::File> {
    unsafe extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(0o400000)
        .open(path)
        .map_err(|error| Failure::binding(format!("store ownership lock: {error}")))?;
    if !file
        .metadata()
        .map_err(|error| Failure::binding(error.to_string()))?
        .is_file()
    {
        return Err(Failure::binding("store ownership lock must be a regular file"));
    }
    if unsafe { flock(file.as_raw_fd(), (if shared { 1 } else { 2 }) | 4) } != 0 {
        let message = if shared {
            "scratch overlaps an owned Store"
        } else {
            "store is already owned"
        };
        return Err(Failure::binding(format!(
            "{message}: {}",
            std::io::Error::last_os_error()
        )));
    }
    Ok(file)
}

// A Store under another root's .scratch must prevent that root from taking
// exclusive ownership and sweeping it, including from a different process.
fn lock_scratch_ancestors(root: &Path) -> Result<Vec<std::fs::File>> {
    let mut guards = Vec::new();
    for scratch in root
        .ancestors()
        .filter(|p| p.file_name() == Some(".scratch".as_ref()))
    {
        let Some(outer) = scratch.parent() else {
            continue;
        };
        if let Some((parent, name)) = outer.parent().zip(outer.file_name()) {
            let mut lock = std::ffi::OsString::from(".");
            lock.push(name);
            lock.push(".communico.lock");
            guards.push(lock_store_file(&parent.join(lock), true)?);
        }
    }
    Ok(guards)
}

#[no_mangle]
pub unsafe extern "C" fn ffi_lock_store(path: *const c_char, root: *const c_char) -> *mut c_char {
    reply(|| {
        let path = text(path)?;
        let root = PathBuf::from(text(root)?);
        let name = root
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| Failure::binding("invalid Store root"))?;
        let parent = root
            .parent()
            .filter(|p| p.is_absolute())
            .ok_or_else(|| Failure::binding("Store root is not absolute"))?;
        if std::fs::canonicalize(parent).ok().as_deref() != Some(parent)
            || Path::new(&path) != parent.join(format!(".{name}.communico.lock"))
        {
            return Err(Failure::binding("ownership lock does not match Store root"));
        }
        let scratch_ancestors = lock_scratch_ancestors(&root)?;
        let file = lock_store_file(Path::new(&path), false)?;
        let mut handles = handles()?;
        let id = handles.id()?;
        handles.locks.insert(
            id,
            Arc::new(StoreLock {
                _file: file,
                _scratch_ancestors: scratch_ancestors,
                root,
                #[cfg(target_os = "linux")]
                checkpoint: Mutex::default(),
                scratch: Mutex::default(),
            }),
        );
        Ok(json!(id))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ffi_execute(
    handle: u32,
    sql: *const c_char,
    params: *const c_char,
) -> *mut c_char {
    reply(|| {
        let (connection, limit) = connection(handle)?;
        let sql = text(sql)?;
        let params = parameters(text(params)?)?;
        run_limited(limit, false, async move {
            let count = connection
                .lock()
                .await
                .execute(sql, turso::params::Params::Positional(params))
                .await?;
            Ok(json!(count))
        })
    })
}

#[no_mangle]
pub unsafe extern "C" fn ffi_query(
    handle: u32,
    sql: *const c_char,
    params: *const c_char,
) -> *mut c_char {
    reply(|| {
        let (connection, limit) = connection(handle)?;
        let sql = text(sql)?;
        let params = parameters(text(params)?)?;
        run_limited(limit, false, async move {
            query(&*connection.lock().await, &sql, params).await
        })
    })
}

fn control(handle: u32, sql: &'static str) -> Result<Json> {
    let (connection, limit) = connection(handle)?;
    run_limited(limit, false, async move {
        query(&*connection.lock().await, sql, vec![]).await
    })
}

#[no_mangle]
pub extern "C" fn ffi_begin(handle: u32, mode: u32) -> *mut c_char {
    reply(|| {
        control(
            handle,
            match mode {
                0 => "BEGIN",
                1 => "BEGIN IMMEDIATE",
                2 => "BEGIN CONCURRENT",
                _ => return Err(Failure::binding("invalid begin mode")),
            },
        )
    })
}

#[no_mangle]
pub extern "C" fn ffi_commit(handle: u32) -> *mut c_char {
    reply(|| control(handle, "COMMIT"))
}

#[no_mangle]
pub extern "C" fn ffi_rollback(handle: u32, owned_checkpoint: bool) -> *mut c_char {
    reply(|| {
        let (connection, limit) = connection(handle)?;
        run_limited(
            if owned_checkpoint { None } else { limit },
            true,
            async move {
                let connection = connection.lock().await;
                if !connection.is_autocommit()? {
                    query(&connection, "ROLLBACK", vec![]).await?;
                }
                Ok(Json::Null)
            },
        )
    })
}

#[no_mangle]
pub extern "C" fn ffi_checkpoint(handle: u32, mode: u32) -> *mut c_char {
    reply(|| {
        control(
            handle,
            match mode {
                0 => "PRAGMA wal_checkpoint(PASSIVE)",
                1 => "PRAGMA wal_checkpoint(FULL)",
                2 => "PRAGMA wal_checkpoint(RESTART)",
                3 => "PRAGMA wal_checkpoint(TRUNCATE)",
                _ => return Err(Failure::binding("invalid checkpoint mode")),
            },
        )
    })
}

#[no_mangle]
pub extern "C" fn ffi_bounded_checkpoint(_handle: u32, _owner: u32, _bytes: u64, _create_wal: bool) -> *mut c_char {
    reply(|| {
        #[cfg(not(target_os = "linux"))]
        return Ok(json!({"peakBytes": 0, "unavailable": "bounded checkpoint requires Linux"}));
        #[cfg(target_os = "linux")]
        bounded_checkpoint(_handle, _owner, _bytes, _create_wal)
    })
}

#[cfg(target_os = "linux")]
fn bounded_checkpoint(handle: u32, owner: u32, bytes: u64, create_wal: bool) -> Result<Json> {
    let (connection, observer, owner) = {
        let handles = handles()?;
        let (file, connection, limit) = handles
            .connections
            .get(&handle)
            .ok_or_else(|| Failure::binding("invalid connection"))?;
        let file = handles
            .files
            .get(file)
            .ok_or_else(|| Failure::binding("invalid database"))?;
        let owner = handles
            .locks
            .get(&owner)
            .ok_or_else(|| Failure::binding("invalid Store owner"))?;
        // Managed pooled connections carry an ordinary limit even when idle.
        // This fixed opcode uses only CHECKPOINT, not that connection limit.
        if !file.managed || limit.is_none() || !file.path.starts_with(&owner.root) {
            return Err(Failure::binding("bounded checkpoint requires the managed file's maintenance connection and Store owner"));
        }
        (connection.clone(), file.checkpoint.clone(), owner.clone())
    };
    let capability = *owner.checkpoint.lock().unwrap();
    let Some(capability) = capability else {
        return Ok(
            json!({"peakBytes": 0, "unavailable": "no qualified live checkpoint filesystem"}),
        );
    };
    let attempt = Arc::new(checkpoint::owned::Attempt::new(
        observer.clone(),
        owner,
        capability,
        bytes,
        create_wal,
    ));
    run(async move {
        let connection = connection.lock().await;
        let _measurement = observer.begin();
        let result = checkpoint::owned::CHECKPOINT
            .scope(
                attempt.clone(),
                query(&connection, "PRAGMA wal_checkpoint(TRUNCATE)", vec![]),
            )
            .await;
        let peak = observer.sample();
        // Report the peak even if the pager failed. JS owns rollback and
        // decides whether this connection is safe to return to the pool.
        Ok(match result {
            Ok(rows) if attempt.consumed() => json!({"peakBytes": peak, "rows": rows}),
            Ok(_) => {
                return Err(Failure::binding(
                    "owned TRUNCATE did not take its checkpoint lease",
                ))
            }
            Err(error) if error.code == 13 && attempt.refused() => {
                json!({"peakBytes": peak, "refused": true})
            }
            Err(error) => json!({"peakBytes": peak, "error": {
                "code": error.code, "message": error.message, "lastError": error.last_error,
            }}),
        })
    })
}

#[no_mangle]
pub extern "C" fn ffi_close(handle: u32, kind: u32, owned_checkpoint: bool) -> *mut c_char {
    reply(|| {
        let mut handles = handles()?;
        match kind {
            2 => {
                let owner = handles
                    .locks
                    .get(&handle)
                    .ok_or_else(|| Failure::binding("invalid store lock"))?;
                if owner
                    .scratch
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|owner| Arc::strong_count(owner) != 1)
                {
                    return Err(Failure::binding(
                        "Store scratch still has live native references",
                    ));
                }
                handles
                    .locks
                    .remove(&handle)
                    .ok_or_else(|| Failure::binding("invalid store lock"))?;
            }
            1 => {
                let (_, connection, limit) = handles
                    .connections
                    .remove(&handle)
                    .ok_or_else(|| Failure::binding("invalid connection"))?;
                drop(handles);
                return run_limited(
                    if owned_checkpoint { None } else { limit },
                    true,
                    async move {
                        drop(connection);
                        Ok(Json::Null)
                    },
                );
            }
            0 | 3 => {
                let file = handles
                    .files
                    .get(&handle)
                    .ok_or_else(|| Failure::binding("invalid database"))?;
                if file.references == 1
                    && (file.connecting > 0
                        || handles.connections.values().any(|(id, _, _)| *id == handle))
                {
                    return Err(Failure::binding("database has live connections"));
                }
                if file.references == 1 {
                    let path = file.path.clone();
                    // Final drop is cleanup, not an implicit checkpoint or a
                    // second opportunity to grow files after a grant ended.
                    let limit =
                        (kind == 3).then(|| (Arc::new(checkpoint::Grant::new(1, 0, 0, 0)), true));
                    let archive = file.checkpoint.archive.clone();
                    checkpoint::LIMIT.sync_scope(limit, || drop(handles.files.remove(&handle)));
                    if let Some(archive) = archive {
                        archive.closed();
                    }
                    handles.paths.remove(&path);
                } else if let Some(file) = handles.files.get_mut(&handle) {
                    file.references -= 1;
                }
            }
            _ => return Err(Failure::binding("invalid handle kind")),
        }
        Ok(Json::Null)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ffi_free(pointer: *mut c_char) {
    let _ = std::panic::catch_unwind(|| {
        if !pointer.is_null() {
            drop(CString::from_raw(pointer));
        }
    });
}

// The library states what it is. These are compile-time env! reads: a build
// without tools/native-build.sh's variables fails to compile, so a plain
// cargo build cannot produce a loadable library.
fn build_list(value: &str) -> Vec<String> {
    value
        .split(',')
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

#[no_mangle]
pub unsafe extern "C" fn ffi_build_info() -> *mut c_char {
    reply(|| {
        Ok(json!({
            "turso_version": env!("COMMUNICO_TURSO_VERSION"),
            "turso_rev": env!("COMMUNICO_TURSO_REV"),
            "patches": build_list(env!("COMMUNICO_TURSO_PATCHES")),
            "default_features": env!("COMMUNICO_TURSO_DEFAULT_FEATURES") == "true",
            "features": build_list(env!("COMMUNICO_TURSO_FEATURES")),
        }))
    })
}
