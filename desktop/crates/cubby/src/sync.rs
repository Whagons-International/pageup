//! Two-way local folder sync engine (like Google Drive Desktop) for macOS, Linux, and Windows.
//!
//! Each configured [`SyncFolderConfig`] mirrors a remote Drive root (or subfolder) into a real local folder.
//! Reconciliation is three-way (`Base` saved state vs `Local` disk vs `Remote` tree):
//! - Local additions/edits/deletions propagate to the server.
//! - Remote additions/edits/deletions propagate to disk.
//! - Local renames (same SHA-256) call `/api/move` to preserve Drive item IDs and public links.
//! - Remote renames (same item `id` or `etag`) rename locally without re-downloading.
//! - True conflicts never overwrite data: the local version is preserved as
//!   `<name> (conflict YYYY-MM-DD HH-MM-SS)<ext>` and the remote version is placed at the canonical path.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Local, Utc};
use cubby_proto::{EntryKind, TreeEntry, clean_path, join};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::api::{Api, ApiError, ErrorKind, Progress, Result};
use crate::config::{SyncFolderConfig, sync_state_dir};

const POLL_INTERVAL: Duration = Duration::from_secs(15);
const WATCH_DEBOUNCE: Duration = Duration::from_millis(750);

/// Abstract backend so the sync engine is unit-testable without a network and works against [`Api`].
pub trait SyncBackend: Send + Sync {
    fn tree<'a>(&'a self, root: &'a str) -> Pin<Box<dyn Future<Output = Result<Vec<TreeEntry>>> + Send + 'a>>;
    fn mkdir<'a>(&'a self, root: &'a str, path: &'a str) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
    fn rename<'a>(
        &'a self,
        root: &'a str,
        from: &'a str,
        to: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
    fn delete<'a>(
        &'a self,
        root: &'a str,
        paths: Vec<String>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
    fn download_file<'a>(
        &'a self,
        root: &'a str,
        path: &'a str,
        dest: &'a Path,
        progress: &'a Arc<Progress>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
    fn upload_file<'a>(
        &'a self,
        src: &'a Path,
        root: &'a str,
        path: &'a str,
        progress: &'a Arc<Progress>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
}

impl SyncBackend for Api {
    fn tree<'a>(&'a self, root: &'a str) -> Pin<Box<dyn Future<Output = Result<Vec<TreeEntry>>> + Send + 'a>> {
        Box::pin(self.tree(root))
    }
    fn mkdir<'a>(&'a self, root: &'a str, path: &'a str) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.mkdir(root, path))
    }
    fn rename<'a>(
        &'a self,
        root: &'a str,
        from: &'a str,
        to: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.rename(root, from, to))
    }
    fn delete<'a>(
        &'a self,
        root: &'a str,
        paths: Vec<String>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.delete(root, paths))
    }
    fn download_file<'a>(
        &'a self,
        root: &'a str,
        path: &'a str,
        dest: &'a Path,
        progress: &'a Arc<Progress>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.download_file(root, path, dest, progress))
    }
    fn upload_file<'a>(
        &'a self,
        src: &'a Path,
        root: &'a str,
        path: &'a str,
        progress: &'a Arc<Progress>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.upload_file(src, root, path, progress))
    }
}

/// Persisted last-synced state for a single item inside a synced folder.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncRecord {
    pub kind: EntryKind,
    pub local_mtime_ms: i64,
    pub local_size: u64,
    pub local_sha256: String,
    pub remote_size: u64,
    pub remote_modified: Option<DateTime<Utc>>,
    pub remote_etag: Option<String>,
    pub remote_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncState {
    pub version: u32,
    pub entries: BTreeMap<String, SyncRecord>,
}

impl SyncState {
    pub fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => Self { version: 1, entries: BTreeMap::new() },
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let data = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        std::fs::write(&tmp, &data)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncReport {
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted_remote: usize,
    pub deleted_local: usize,
    pub moved_remote: usize,
    pub moved_local: usize,
    pub mkdir_remote: usize,
    pub mkdir_local: usize,
    pub conflicts: usize,
}

impl SyncReport {
    pub fn total_changes(&self) -> usize {
        self.uploaded
            + self.downloaded
            + self.deleted_remote
            + self.deleted_local
            + self.moved_remote
            + self.moved_local
            + self.mkdir_remote
            + self.mkdir_local
            + self.conflicts
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderSyncState {
    Idle,
    Syncing { detail: String },
    Paused,
    Offline(String),
    Error(String),
}

#[derive(Debug, Clone)]
pub struct FolderStatus {
    pub id: String,
    pub root: String,
    pub remote_path: String,
    pub local_path: PathBuf,
    pub enabled: bool,
    pub state: FolderSyncState,
    pub last_sync: Option<DateTime<Utc>>,
    pub synced_files: usize,
    pub conflicts: usize,
}

/// Returns true if a file or directory name should never be synced (OS metadata, editor swaps, temp downloads).
pub fn should_ignore_name(name: &str) -> bool {
    if name.is_empty() || cubby_proto::check_name(name).is_err() {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".ds_store"
            | "thumbs.db"
            | "desktop.ini"
            | "$recycle.bin"
            | ".spotlight-v100"
            | ".trashes"
            | ".fseventsd"
            | ".temporaryitems"
            | ".git"
    ) || name.starts_with("._")
        || name.starts_with(".cubby-tmp-")
        || name.starts_with("~$")
        || (name.starts_with('#') && name.ends_with('#') && name.len() > 1)
        || (name.starts_with('.') && (lower.ends_with(".swp") || lower.ends_with(".swo") || lower.ends_with(".swx")))
        || lower.ends_with(".part")
        || lower.ends_with(".crdownload")
        || lower.ends_with(".tmp")
}

/// Checks if a relative path is safe to materialize on Windows, macOS, and Linux.
pub fn is_safe_cross_platform_path(rel: &str) -> bool {
    if clean_path(rel).is_err() {
        return false;
    }
    for seg in rel.split('/') {
        if should_ignore_name(seg) {
            return false;
        }
        #[cfg(target_os = "windows")]
        {
            if seg.ends_with(' ') || seg.ends_with('.') {
                return false;
            }
            if seg.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*')) {
                return false;
            }
            let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
            if matches!(
                stem.as_str(),
                "CON"
                    | "PRN"
                    | "AUX"
                    | "NUL"
                    | "COM1"
                    | "COM2"
                    | "COM3"
                    | "COM4"
                    | "COM5"
                    | "COM6"
                    | "COM7"
                    | "COM8"
                    | "COM9"
                    | "LPT1"
                    | "LPT2"
                    | "LPT3"
                    | "LPT4"
                    | "LPT5"
                    | "LPT6"
                    | "LPT7"
                    | "LPT8"
                    | "LPT9"
            ) {
                return false;
            }
        }
    }
    true
}

#[derive(Debug, Clone)]
struct LocalEntry {
    kind: EntryKind,
    mtime_ms: i64,
    size: u64,
    sha256: String,
}

fn system_time_to_ms(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn rel_to_local(base: &Path, rel: &str) -> PathBuf {
    let mut p = base.to_path_buf();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(seg);
    }
    p
}

fn scan_local(root: &Path, base: &BTreeMap<String, SyncRecord>) -> std::io::Result<BTreeMap<String, LocalEntry>> {
    let mut out = BTreeMap::new();
    let now_ms = system_time_to_ms(SystemTime::now());
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let rd = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for ent in rd {
            let ent = ent?;
            let name = ent.file_name().to_string_lossy().into_owned();
            if should_ignore_name(&name) {
                continue;
            }
            let ft = ent.file_type()?;
            if ft.is_symlink() {
                continue;
            }
            let child_rel = join(&rel, &name);
            if ft.is_dir() {
                out.insert(
                    child_rel.clone(),
                    LocalEntry { kind: EntryKind::Folder, mtime_ms: 0, size: 0, sha256: String::new() },
                );
                stack.push((ent.path(), child_rel));
            } else if ft.is_file() {
                let meta = ent.metadata()?;
                let size = meta.len();
                let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
                // Reuse cached sha256 only when size & exact mtime match and the file isn't
                // "racy clean" (modified within the last 2 seconds).
                let is_racy = (now_ms - mtime_ms).abs() < 2000;
                let sha256 = match base.get(&child_rel) {
                    Some(b)
                        if !is_racy
                            && b.kind == EntryKind::File
                            && b.local_size == size
                            && b.local_mtime_ms == mtime_ms
                            && !b.local_sha256.is_empty() =>
                    {
                        b.local_sha256.clone()
                    }
                    _ => sha256_file(&ent.path())?,
                };
                out.insert(child_rel, LocalEntry { kind: EntryKind::File, mtime_ms, size, sha256 });
            }
        }
    }
    Ok(out)
}

fn remote_changed(base: &SyncRecord, remote: &TreeEntry) -> bool {
    if base.kind != remote.kind {
        return true;
    }
    if base.kind == EntryKind::Folder {
        return false;
    }
    if base.remote_size != remote.size {
        return true;
    }
    if base.remote_etag.is_some() && remote.etag.is_some() {
        return base.remote_etag != remote.etag;
    }
    base.remote_modified != remote.modified
}

fn local_changed(base: &SyncRecord, local: &LocalEntry) -> bool {
    if base.kind != local.kind {
        return true;
    }
    if base.kind == EntryKind::Folder {
        return false;
    }
    if base.local_size != local.size {
        return true;
    }
    if !base.local_sha256.is_empty() && !local.sha256.is_empty() {
        return base.local_sha256 != local.sha256;
    }
    (base.local_mtime_ms - local.mtime_ms).abs() > 1500
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn conflict_path_for(dest: &Path) -> PathBuf {
    let stamp = Local::now().format("%Y-%m-%d %H-%M-%S");
    let dir = dest.parent().unwrap_or_else(|| Path::new("."));
    let name = dest.file_name().unwrap_or_default().to_string_lossy();
    let candidate = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem} (conflict {stamp}).{ext}"),
        _ => format!("{name} (conflict {stamp})"),
    };
    crate::util::unique_local_path(dir, &candidate)
}

fn filter_remote_tree(entries: Vec<TreeEntry>, remote_prefix: &str) -> BTreeMap<String, TreeEntry> {
    let mut map = BTreeMap::new();
    let prefix_slash = if remote_prefix.is_empty() {
        String::new()
    } else {
        format!("{remote_prefix}/")
    };
    for mut entry in entries {
        let rel = if remote_prefix.is_empty() {
            entry.path.clone()
        } else if let Some(stripped) = entry.path.strip_prefix(&prefix_slash) {
            stripped.to_string()
        } else {
            continue;
        };
        if rel.is_empty() || !is_safe_cross_platform_path(&rel) {
            continue;
        }
        entry.path = rel.clone();
        map.insert(rel, entry);
    }
    map
}

fn remote_full_path(remote_prefix: &str, rel: &str) -> String {
    join(remote_prefix, rel)
}

fn set_local_mtime(path: &Path, modified: Option<DateTime<Utc>>) {
    if let Some(dt) = modified
        && let Ok(f) = std::fs::File::options().write(true).open(path)
    {
        let _ = f.set_modified(SystemTime::from(dt));
    }
}

fn local_meta_record(path: &Path, remote: Option<&TreeEntry>, fallback_sha: String) -> SyncRecord {
    let (mtime_ms, size) = std::fs::metadata(path)
        .map(|m| (m.modified().map(system_time_to_ms).unwrap_or(0), m.len()))
        .unwrap_or((0, 0));
    SyncRecord {
        kind: EntryKind::File,
        local_mtime_ms: mtime_ms,
        local_size: size,
        local_sha256: fallback_sha,
        remote_size: remote.map(|r| r.size).unwrap_or(size),
        remote_modified: remote.and_then(|r| r.modified),
        remote_etag: remote.and_then(|r| r.etag.clone()),
        remote_id: remote.and_then(|r| r.id.clone()),
    }
}

/// Performs one full three-way sync pass between `folder.local_path` and `folder.root:folder.remote_path`.
pub async fn sync_folder_once<B: SyncBackend>(
    backend: &B,
    folder: &SyncFolderConfig,
    state_path: &Path,
) -> Result<SyncReport> {
    let remote_prefix = clean_path(&folder.remote_path).unwrap_or_default();
    tokio::fs::create_dir_all(&folder.local_path).await.map_err(|e| ApiError {
        kind: ErrorKind::Other,
        message: format!("Could not access local folder {}: {e}", folder.local_path.display()),
    })?;

    let mut state = SyncState::load(state_path);
    let remote_entries = backend.tree(&folder.root).await?;
    let mut remote = filter_remote_tree(remote_entries, &remote_prefix);
    let local_root = folder.local_path.clone();
    let base_for_scan = state.entries.clone();
    let mut local = tokio::task::spawn_blocking(move || scan_local(&local_root, &base_for_scan))
        .await
        .map_err(|_| ApiError { kind: ErrorKind::Other, message: "Local folder scan failed.".into() })?
        .map_err(|e| ApiError { kind: ErrorKind::Other, message: format!("Could not read local folder: {e}") })?;

    let mut report = SyncReport::default();
    let mut handled: HashSet<String> = HashSet::new();
    let mut remote_mutated = false;

    // 1. Detect LOCAL file renames (deleted locally + added locally with same SHA-256, unchanged remotely).
    {
        let mut deleted_local_by_sha: HashMap<String, Vec<String>> = HashMap::new();
        for (path, b) in &state.entries {
            if b.kind == EntryKind::File
                && !b.local_sha256.is_empty()
                && !local.contains_key(path)
                && remote.get(path).is_some_and(|r| !remote_changed(b, r))
            {
                deleted_local_by_sha.entry(b.local_sha256.clone()).or_default().push(path.clone());
            }
        }
        let added_local: Vec<(String, String)> = local
            .iter()
            .filter(|(p, l)| l.kind == EntryKind::File && !state.entries.contains_key(*p) && !remote.contains_key(*p))
            .map(|(p, l)| (p.clone(), l.sha256.clone()))
            .collect();
        for (new_path, sha) in added_local {
            if let Some(candidates) = deleted_local_by_sha.get_mut(&sha)
                && let Some(old_path) = candidates.pop()
            {
                let from = remote_full_path(&remote_prefix, &old_path);
                let to = remote_full_path(&remote_prefix, &new_path);
                if backend.rename(&folder.root, &from, &to).await.is_ok() {
                    if let Some(mut rec) = state.entries.remove(&old_path) {
                        if let Some(l) = local.get(&new_path) {
                            rec.local_mtime_ms = l.mtime_ms;
                            rec.local_size = l.size;
                            rec.local_sha256 = l.sha256.clone();
                        }
                        state.entries.insert(new_path.clone(), rec);
                    }
                    if let Some(mut rem) = remote.remove(&old_path) {
                        rem.path = new_path.clone();
                        remote.insert(new_path.clone(), rem);
                    }
                    handled.insert(old_path);
                    handled.insert(new_path);
                    report.moved_remote += 1;
                    remote_mutated = true;
                }
            }
        }
    }

    // 2. Detect REMOTE file renames (deleted remotely + added remotely with same id or etag, unchanged locally).
    {
        let mut deleted_remote_by_key: HashMap<String, Vec<String>> = HashMap::new();
        for (path, b) in &state.entries {
            if b.kind == EntryKind::File
                && !remote.contains_key(path)
                && local.get(path).is_some_and(|l| !local_changed(b, l))
            {
                if let Some(id) = &b.remote_id {
                    deleted_remote_by_key.entry(format!("id:{id}")).or_default().push(path.clone());
                } else if let Some(etag) = &b.remote_etag {
                    deleted_remote_by_key.entry(format!("etag:{etag}")).or_default().push(path.clone());
                }
            }
        }
        let added_remote: Vec<(String, TreeEntry)> = remote
            .iter()
            .filter(|(p, r)| r.kind == EntryKind::File && !state.entries.contains_key(*p) && !local.contains_key(*p))
            .map(|(p, r)| (p.clone(), r.clone()))
            .collect();
        for (new_path, r) in added_remote {
            let lookup = r
                .id
                .as_ref()
                .map(|id| format!("id:{id}"))
                .or_else(|| r.etag.as_ref().map(|e| format!("etag:{e}")));
            if let Some(key) = lookup
                && let Some(candidates) = deleted_remote_by_key.get_mut(&key)
                && let Some(old_path) = candidates.pop()
            {
                let old_local = rel_to_local(&folder.local_path, &old_path);
                let new_local = rel_to_local(&folder.local_path, &new_path);
                if let Some(parent) = new_local.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                if tokio::fs::rename(&old_local, &new_local).await.is_ok() {
                    let sha = state
                        .entries
                        .remove(&old_path)
                        .map(|b| b.local_sha256)
                        .unwrap_or_default();
                    state.entries.insert(new_path.clone(), local_meta_record(&new_local, Some(&r), sha));
                    if let Some(l) = local.remove(&old_path) {
                        local.insert(new_path.clone(), l);
                    }
                    handled.insert(old_path);
                    handled.insert(new_path);
                    report.moved_local += 1;
                }
            }
        }
    }

    // Collect every path across Base, Local, and Remote.
    let mut all_paths: Vec<String> = state
        .entries
        .keys()
        .chain(local.keys())
        .chain(remote.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    // Sort shallowest first for creations & file sync.
    all_paths.sort_by(|a, b| a.matches('/').count().cmp(&b.matches('/').count()).then_with(|| a.cmp(b)));

    let mut delete_remote_paths: Vec<String> = Vec::new();
    let mut delete_local_paths: Vec<(String, EntryKind)> = Vec::new();
    let mut uploaded_paths: Vec<String> = Vec::new();

    for path in &all_paths {
        if handled.contains(path) {
            continue;
        }
        let b = state.entries.get(path).cloned();
        let l = local.get(path).cloned();
        let r = remote.get(path).cloned();

        match (b, l, r) {
            // --- Only Local exists (new local file or folder) ---
            (None, Some(l), None) => {
                if l.kind == EntryKind::Folder {
                    match backend.mkdir(&folder.root, &remote_full_path(&remote_prefix, path)).await {
                        Ok(()) | Err(ApiError { kind: ErrorKind::Exists, .. }) => {
                            state.entries.insert(
                                path.clone(),
                                SyncRecord {
                                    kind: EntryKind::Folder,
                                    local_mtime_ms: 0,
                                    local_size: 0,
                                    local_sha256: String::new(),
                                    remote_size: 0,
                                    remote_modified: None,
                                    remote_etag: None,
                                    remote_id: None,
                                },
                            );
                            report.mkdir_remote += 1;
                            remote_mutated = true;
                        }
                        Err(e) => return Err(e),
                    }
                } else {
                    let src = rel_to_local(&folder.local_path, path);
                    let progress = Arc::new(Progress::default());
                    backend
                        .upload_file(&src, &folder.root, &remote_full_path(&remote_prefix, path), &progress)
                        .await?;
                    state.entries.insert(path.clone(), local_meta_record(&src, None, l.sha256));
                    uploaded_paths.push(path.clone());
                    report.uploaded += 1;
                    remote_mutated = true;
                }
            }

            // --- Only Remote exists (new remote file or folder) ---
            (None, None, Some(r)) => {
                let dest = rel_to_local(&folder.local_path, path);
                if r.kind == EntryKind::Folder {
                    tokio::fs::create_dir_all(&dest).await.map_err(|e| ApiError {
                        kind: ErrorKind::Other,
                        message: format!("Could not create folder {}: {e}", dest.display()),
                    })?;
                    state.entries.insert(
                        path.clone(),
                        SyncRecord {
                            kind: EntryKind::Folder,
                            local_mtime_ms: 0,
                            local_size: 0,
                            local_sha256: String::new(),
                            remote_size: 0,
                            remote_modified: None,
                            remote_etag: None,
                            remote_id: r.id.clone(),
                        },
                    );
                    report.mkdir_local += 1;
                } else {
                    let progress = Arc::new(Progress::default());
                    backend
                        .download_file(&folder.root, &remote_full_path(&remote_prefix, path), &dest, &progress)
                        .await?;
                    set_local_mtime(&dest, r.modified);
                    let sha = match &r.etag {
                        Some(tag) if is_hex_sha256(tag) => tag.clone(),
                        _ => sha256_file(&dest).unwrap_or_default(),
                    };
                    state.entries.insert(path.clone(), local_meta_record(&dest, Some(&r), sha));
                    report.downloaded += 1;
                }
            }

            // --- Exists on BOTH Local and Remote, not yet in Base (first sync or both added independently) ---
            (None, Some(l), Some(r)) => {
                if l.kind == EntryKind::Folder && r.kind == EntryKind::Folder {
                    state.entries.insert(
                        path.clone(),
                        SyncRecord {
                            kind: EntryKind::Folder,
                            local_mtime_ms: 0,
                            local_size: 0,
                            local_sha256: String::new(),
                            remote_size: 0,
                            remote_modified: None,
                            remote_etag: None,
                            remote_id: r.id.clone(),
                        },
                    );
                } else if l.kind == EntryKind::File && r.kind == EntryKind::File {
                    let same_content = r
                        .etag
                        .as_deref()
                        .is_some_and(|tag| is_hex_sha256(tag) && tag.eq_ignore_ascii_case(&l.sha256));
                    if same_content {
                        let dest = rel_to_local(&folder.local_path, path);
                        state.entries.insert(path.clone(), local_meta_record(&dest, Some(&r), l.sha256));
                    } else {
                        resolve_file_conflict(
                            backend,
                            folder,
                            &remote_prefix,
                            path,
                            &l,
                            &r,
                            &mut state,
                            &mut report,
                        )
                        .await?;
                    }
                }
            }

            // --- In Base, present on BOTH Local and Remote ---
            (Some(b), Some(l), Some(r)) => {
                let l_mod = local_changed(&b, &l);
                let r_mod = remote_changed(&b, &r);
                match (l_mod, r_mod) {
                    (false, false) => {}
                    (true, false) => {
                        if l.kind == EntryKind::File {
                            let src = rel_to_local(&folder.local_path, path);
                            let progress = Arc::new(Progress::default());
                            backend
                                .upload_file(&src, &folder.root, &remote_full_path(&remote_prefix, path), &progress)
                                .await?;
                            state.entries.insert(path.clone(), local_meta_record(&src, Some(&r), l.sha256));
                            uploaded_paths.push(path.clone());
                            report.uploaded += 1;
                            remote_mutated = true;
                        }
                    }
                    (false, true) => {
                        if r.kind == EntryKind::File {
                            let dest = rel_to_local(&folder.local_path, path);
                            let progress = Arc::new(Progress::default());
                            backend
                                .download_file(&folder.root, &remote_full_path(&remote_prefix, path), &dest, &progress)
                                .await?;
                            set_local_mtime(&dest, r.modified);
                            let sha = match &r.etag {
                                Some(tag) if is_hex_sha256(tag) => tag.clone(),
                                _ => sha256_file(&dest).unwrap_or_default(),
                            };
                            state.entries.insert(path.clone(), local_meta_record(&dest, Some(&r), sha));
                            report.downloaded += 1;
                        }
                    }
                    (true, true) => {
                        if l.kind == EntryKind::File && r.kind == EntryKind::File {
                            let same_content = r
                                .etag
                                .as_deref()
                                .is_some_and(|tag| is_hex_sha256(tag) && tag.eq_ignore_ascii_case(&l.sha256));
                            if same_content {
                                let dest = rel_to_local(&folder.local_path, path);
                                state.entries.insert(path.clone(), local_meta_record(&dest, Some(&r), l.sha256));
                            } else {
                                resolve_file_conflict(
                                    backend,
                                    folder,
                                    &remote_prefix,
                                    path,
                                    &l,
                                    &r,
                                    &mut state,
                                    &mut report,
                                )
                                .await?;
                            }
                        }
                    }
                }
            }

            // --- In Base, deleted Locally, still on Remote ---
            (Some(b), None, Some(r)) => {
                if remote_changed(&b, &r) && r.kind == EntryKind::File {
                    // Remote was edited after our last sync: keep remote edit instead of deleting it!
                    let dest = rel_to_local(&folder.local_path, path);
                    let progress = Arc::new(Progress::default());
                    backend
                        .download_file(&folder.root, &remote_full_path(&remote_prefix, path), &dest, &progress)
                        .await?;
                    set_local_mtime(&dest, r.modified);
                    let sha = match &r.etag {
                        Some(tag) if is_hex_sha256(tag) => tag.clone(),
                        _ => sha256_file(&dest).unwrap_or_default(),
                    };
                    state.entries.insert(path.clone(), local_meta_record(&dest, Some(&r), sha));
                    report.downloaded += 1;
                } else {
                    delete_remote_paths.push(path.clone());
                }
            }

            // --- In Base, deleted Remotely, still on Local ---
            (Some(b), Some(l), None) => {
                if local_changed(&b, &l) && l.kind == EntryKind::File {
                    // Local was edited after our last sync: preserve local work by re-uploading!
                    let src = rel_to_local(&folder.local_path, path);
                    let progress = Arc::new(Progress::default());
                    backend
                        .upload_file(&src, &folder.root, &remote_full_path(&remote_prefix, path), &progress)
                        .await?;
                    state.entries.insert(path.clone(), local_meta_record(&src, None, l.sha256));
                    uploaded_paths.push(path.clone());
                    report.uploaded += 1;
                    remote_mutated = true;
                } else {
                    delete_local_paths.push((path.clone(), l.kind));
                }
            }

            // --- In Base, missing from BOTH Local and Remote ---
            (Some(_), None, None) => {
                state.entries.remove(path);
            }

            (None, None, None) => {}
        }
    }

    // 3. Apply remote deletions (deepest first; skip children whose ancestor is also being deleted).
    if !delete_remote_paths.is_empty() {
        let mut to_delete: Vec<String> = Vec::new();
        delete_remote_paths.sort_by(|a, b| a.matches('/').count().cmp(&b.matches('/').count()).then_with(|| a.cmp(b)));
        for p in &delete_remote_paths {
            let covered_by_parent = to_delete.iter().any(|parent| p.starts_with(&format!("{parent}/")));
            if !covered_by_parent {
                to_delete.push(p.clone());
            }
        }
        let full_paths: Vec<String> = to_delete.iter().map(|p| remote_full_path(&remote_prefix, p)).collect();
        backend.delete(&folder.root, full_paths).await?;
        for p in &delete_remote_paths {
            state.entries.remove(p);
        }
        report.deleted_remote += to_delete.len();
        remote_mutated = true;
    }

    // 4. Apply local deletions (deepest first: files before folders, never delete non-empty folders).
    if !delete_local_paths.is_empty() {
        delete_local_paths.sort_by(|a, b| b.0.matches('/').count().cmp(&a.0.matches('/').count()).then_with(|| b.0.cmp(&a.0)));
        for (p, kind) in delete_local_paths {
            let target = rel_to_local(&folder.local_path, &p);
            let removed = match kind {
                EntryKind::File => tokio::fs::remove_file(&target).await.is_ok(),
                EntryKind::Folder => tokio::fs::remove_dir(&target).await.is_ok(),
            };
            if removed || !target.exists() {
                state.entries.remove(&p);
                report.deleted_local += 1;
            }
        }
    }

    // 5. Refresh remote metadata after uploads/moves so Base holds exact server etag/id/modified.
    if remote_mutated
        && !uploaded_paths.is_empty()
        && let Ok(fresh) = backend.tree(&folder.root).await
    {
        let fresh_map = filter_remote_tree(fresh, &remote_prefix);
        for p in uploaded_paths {
            if let (Some(rec), Some(r)) = (state.entries.get_mut(&p), fresh_map.get(&p)) {
                rec.remote_size = r.size;
                rec.remote_modified = r.modified;
                rec.remote_etag = r.etag.clone();
                rec.remote_id = r.id.clone();
            }
        }
    }

    let _ = state.save(state_path);
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
async fn resolve_file_conflict<B: SyncBackend>(
    backend: &B,
    folder: &SyncFolderConfig,
    remote_prefix: &str,
    path: &str,
    local: &LocalEntry,
    remote: &TreeEntry,
    state: &mut SyncState,
    report: &mut SyncReport,
) -> Result<()> {
    let dest = rel_to_local(&folder.local_path, path);
    let tmp = dest
        .parent()
        .unwrap_or(&folder.local_path)
        .join(format!(".cubby-tmp-conflict-{}.part", rand::random::<u64>()));
    let progress = Arc::new(Progress::default());
    backend
        .download_file(&folder.root, &remote_full_path(remote_prefix, path), &tmp, &progress)
        .await?;
    let remote_sha = sha256_file(&tmp).unwrap_or_default();
    if !remote_sha.is_empty() && remote_sha == local.sha256 {
        // Both sides wrote byte-identical content: converge cleanly with zero conflict copy!
        let _ = tokio::fs::remove_file(&tmp).await;
        state.entries.insert(path.to_string(), local_meta_record(&dest, Some(remote), remote_sha));
        return Ok(());
    }
    let conflict_dest = conflict_path_for(&dest);
    tokio::fs::rename(&dest, &conflict_dest).await.map_err(|e| ApiError {
        kind: ErrorKind::Other,
        message: format!("Could not save conflict copy: {e}"),
    })?;
    tokio::fs::rename(&tmp, &dest).await.map_err(|e| ApiError {
        kind: ErrorKind::Other,
        message: format!("Could not save synced file: {e}"),
    })?;
    set_local_mtime(&dest, remote.modified);
    state.entries.insert(path.to_string(), local_meta_record(&dest, Some(remote), remote_sha));
    report.conflicts += 1;
    Ok(())
}

// ---------- live SyncManager (background daemon + GUI integration) ----------

enum ManagerCmd {
    TriggerNow,
    Reload(Vec<SyncFolderConfig>),
    Shutdown,
}

pub struct SyncManager {
    tx: mpsc::UnboundedSender<ManagerCmd>,
    statuses: Arc<RwLock<Vec<FolderStatus>>>,
}

impl SyncManager {
    pub fn start(api: Arc<Api>, initial_folders: Vec<SyncFolderConfig>) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let statuses = Arc::new(RwLock::new(
            initial_folders.iter().map(initial_status).collect::<Vec<_>>(),
        ));
        let statuses_bg = statuses.clone();
        crate::util::rt().spawn(run_manager(api, initial_folders, rx, statuses_bg));
        Self { tx, statuses }
    }

    pub fn statuses(&self) -> Vec<FolderStatus> {
        self.statuses.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn trigger_now(&self) {
        let _ = self.tx.send(ManagerCmd::TriggerNow);
    }

    pub fn reload(&self, folders: Vec<SyncFolderConfig>) {
        let _ = self.tx.send(ManagerCmd::Reload(folders));
    }

    pub fn shutdown(&self) {
        let _ = self.tx.send(ManagerCmd::Shutdown);
    }
}

fn initial_status(f: &SyncFolderConfig) -> FolderStatus {
    let state_file = sync_state_dir().join(format!("{}.json", f.id));
    let saved = SyncState::load(&state_file);
    let synced_files = saved.entries.values().filter(|r| r.kind == EntryKind::File).count();
    FolderStatus {
        id: f.id.clone(),
        root: f.root.clone(),
        remote_path: f.remote_path.clone(),
        local_path: f.local_path.clone(),
        enabled: f.enabled,
        state: if f.enabled { FolderSyncState::Idle } else { FolderSyncState::Paused },
        last_sync: None,
        synced_files,
        conflicts: 0,
    }
}

fn build_watchers(
    folders: &[SyncFolderConfig],
    fs_tx: mpsc::UnboundedSender<()>,
) -> Vec<RecommendedWatcher> {
    let mut watchers = Vec::new();
    for f in folders.iter().filter(|f| f.enabled) {
        let _ = std::fs::create_dir_all(&f.local_path);
        let tx = fs_tx.clone();
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if let Ok(ev) = res {
                let ignored = !ev.paths.is_empty()
                    && ev.paths.iter().all(|p| {
                        p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(should_ignore_name)
                    });
                if !ignored {
                    let _ = tx.send(());
                }
            }
        });
        match watcher {
            Ok(mut w) => {
                if let Err(e) = w.watch(&f.local_path, RecursiveMode::Recursive) {
                    tracing::warn!("could not watch {}: {e}", f.local_path.display());
                } else {
                    watchers.push(w);
                }
            }
            Err(e) => tracing::warn!("watcher init failed for {}: {e}", f.local_path.display()),
        }
    }
    watchers
}

async fn run_manager(
    api: Arc<Api>,
    mut folders: Vec<SyncFolderConfig>,
    mut cmd_rx: mpsc::UnboundedReceiver<ManagerCmd>,
    statuses: Arc<RwLock<Vec<FolderStatus>>>,
) {
    let (fs_tx, mut fs_rx) = mpsc::unbounded_channel();
    let mut _watchers = build_watchers(&folders, fs_tx.clone());
    let mut poll = tokio::time::interval(POLL_INTERVAL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    // Sync right away on startup if any folders are configured.
    if !folders.is_empty() {
        sync_all_folders(&api, &folders, &statuses).await;
    }

    let mut dirty_since: Option<Instant> = None;
    loop {
        let debounce_wait = async {
            if let Some(since) = dirty_since {
                let elapsed = since.elapsed();
                if elapsed < WATCH_DEBOUNCE {
                    tokio::time::sleep(WATCH_DEBOUNCE - elapsed).await;
                }
            } else {
                std::future::pending::<()>().await;
            }
        };

        tokio::select! {
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(ManagerCmd::TriggerNow) => {
                        dirty_since = None;
                        sync_all_folders(&api, &folders, &statuses).await;
                    }
                    Some(ManagerCmd::Reload(new_folders)) => {
                        folders = new_folders;
                        *statuses.write().unwrap_or_else(|e| e.into_inner()) =
                            folders.iter().map(initial_status).collect();
                        _watchers = build_watchers(&folders, fs_tx.clone());
                        dirty_since = None;
                        sync_all_folders(&api, &folders, &statuses).await;
                    }
                    Some(ManagerCmd::Shutdown) | None => break,
                }
            }
            Some(()) = fs_rx.recv() => {
                dirty_since = Some(Instant::now());
            }
            () = debounce_wait => {
                dirty_since = None;
                sync_all_folders(&api, &folders, &statuses).await;
            }
            _ = poll.tick() => {
                if !folders.is_empty() {
                    sync_all_folders(&api, &folders, &statuses).await;
                }
            }
        }
    }
}

async fn sync_all_folders(
    api: &Arc<Api>,
    folders: &[SyncFolderConfig],
    statuses: &Arc<RwLock<Vec<FolderStatus>>>,
) {
    let state_dir = sync_state_dir();
    for (idx, folder) in folders.iter().enumerate() {
        if !folder.enabled {
            update_status(statuses, idx, |s| s.state = FolderSyncState::Paused);
            continue;
        }
        update_status(statuses, idx, |s| {
            s.state = FolderSyncState::Syncing { detail: "Checking changes…".into() };
        });
        let state_path = state_dir.join(format!("{}.json", folder.id));
        match sync_folder_once(api.as_ref(), folder, &state_path).await {
            Ok(report) => {
                let saved = SyncState::load(&state_path);
                let synced_files = saved.entries.values().filter(|r| r.kind == EntryKind::File).count();
                if report.total_changes() > 0 {
                    tracing::info!(
                        "synced {} ({:?}): up={} down={} del_r={} del_l={} mv_r={} mv_l={} conflicts={}",
                        folder.local_path.display(),
                        folder.root,
                        report.uploaded,
                        report.downloaded,
                        report.deleted_remote,
                        report.deleted_local,
                        report.moved_remote,
                        report.moved_local,
                        report.conflicts
                    );
                }
                update_status(statuses, idx, |s| {
                    s.state = FolderSyncState::Idle;
                    s.last_sync = Some(Utc::now());
                    s.synced_files = synced_files;
                    s.conflicts += report.conflicts;
                });
            }
            Err(e) => {
                tracing::warn!("sync failed for {}: {}", folder.local_path.display(), e.message);
                update_status(statuses, idx, |s| {
                    s.state = match e.kind {
                        ErrorKind::Offline => FolderSyncState::Offline(e.message.clone()),
                        _ => FolderSyncState::Error(e.message.clone()),
                    };
                });
            }
        }
    }
}

fn update_status(statuses: &Arc<RwLock<Vec<FolderStatus>>>, idx: usize, f: impl FnOnce(&mut FolderStatus)) {
    let mut guard = statuses.write().unwrap_or_else(|e| e.into_inner());
    if let Some(st) = guard.get_mut(idx) {
        f(st);
    }
}

/// Runs a headless continuous sync daemon (used by `whagons-drive --sync` and OS login services).
pub async fn run_daemon(api: Arc<Api>, folders: Vec<SyncFolderConfig>) -> anyhow::Result<()> {
    if folders.is_empty() {
        anyhow::bail!("No local sync folders configured. Add one with: whagons-drive --add-folder ~/WhagonsDrive");
    }
    let (tx, mut rx) = mpsc::unbounded_channel::<()>();
    let _watchers = build_watchers(&folders, tx);
    let statuses = Arc::new(RwLock::new(folders.iter().map(initial_status).collect::<Vec<_>>()));
    let mut poll = tokio::time::interval(POLL_INTERVAL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    tracing::info!("Whagons Drive sync daemon started ({} folder(s))", folders.len());
    sync_all_folders(&api, &folders, &statuses).await;

    let mut dirty_since: Option<Instant> = None;
    loop {
        let debounce_wait = async {
            if let Some(since) = dirty_since {
                let elapsed = since.elapsed();
                if elapsed < WATCH_DEBOUNCE {
                    tokio::time::sleep(WATCH_DEBOUNCE - elapsed).await;
                }
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("stopping sync daemon");
                return Ok(());
            }
            Some(()) = rx.recv() => {
                dirty_since = Some(Instant::now());
            }
            () = debounce_wait => {
                dirty_since = None;
                sync_all_folders(&api, &folders, &statuses).await;
            }
            _ = poll.tick() => {
                sync_all_folders(&api, &folders, &statuses).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Clone)]
    struct MockItem {
        id: String,
        kind: EntryKind,
        bytes: Vec<u8>,
        modified: DateTime<Utc>,
    }

    #[derive(Default)]
    struct MockBackend {
        items: Mutex<BTreeMap<String, MockItem>>,
        next_id: Mutex<u64>,
        moves: Mutex<Vec<(String, String)>>,
    }

    impl MockBackend {
        fn put_file(&self, path: &str, bytes: &[u8]) {
            let mut id_g = self.next_id.lock().unwrap();
            *id_g += 1;
            let id = format!("f-{}", *id_g);
            self.items.lock().unwrap().insert(
                path.to_string(),
                MockItem { id, kind: EntryKind::File, bytes: bytes.to_vec(), modified: Utc::now() },
            );
        }
        fn put_folder(&self, path: &str) {
            let mut id_g = self.next_id.lock().unwrap();
            *id_g += 1;
            let id = format!("d-{}", *id_g);
            self.items.lock().unwrap().insert(
                path.to_string(),
                MockItem { id, kind: EntryKind::Folder, bytes: Vec::new(), modified: Utc::now() },
            );
        }
        fn get_bytes(&self, path: &str) -> Option<Vec<u8>> {
            self.items.lock().unwrap().get(path).map(|i| i.bytes.clone())
        }
    }

    impl SyncBackend for MockBackend {
        fn tree<'a>(&'a self, _root: &'a str) -> Pin<Box<dyn Future<Output = Result<Vec<TreeEntry>>> + Send + 'a>> {
            Box::pin(async move {
                let g = self.items.lock().unwrap();
                let mut out = Vec::new();
                for (path, item) in g.iter() {
                    let etag = (item.kind == EntryKind::File)
                        .then(|| format!("{:x}", Sha256::digest(&item.bytes)));
                    out.push(TreeEntry {
                        path: path.clone(),
                        kind: item.kind,
                        size: item.bytes.len() as u64,
                        modified: (item.kind == EntryKind::File).then_some(item.modified),
                        etag,
                        id: Some(item.id.clone()),
                    });
                }
                Ok(out)
            })
        }

        fn mkdir<'a>(&'a self, _root: &'a str, path: &'a str) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                self.put_folder(path);
                Ok(())
            })
        }

        fn rename<'a>(
            &'a self,
            _root: &'a str,
            from: &'a str,
            to: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                let mut g = self.items.lock().unwrap();
                if let Some(mut item) = g.remove(from) {
                    item.modified = Utc::now();
                    g.insert(to.to_string(), item);
                    self.moves.lock().unwrap().push((from.to_string(), to.to_string()));
                }
                Ok(())
            })
        }

        fn delete<'a>(
            &'a self,
            _root: &'a str,
            paths: Vec<String>,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                let mut g = self.items.lock().unwrap();
                for p in paths {
                    g.retain(|k, _| k != &p && !k.starts_with(&format!("{p}/")));
                }
                Ok(())
            })
        }

        fn download_file<'a>(
            &'a self,
            _root: &'a str,
            path: &'a str,
            dest: &'a Path,
            _progress: &'a Arc<Progress>,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                let bytes = self.get_bytes(path).ok_or_else(|| ApiError {
                    kind: ErrorKind::NotFound,
                    message: "not found".into(),
                })?;
                if let Some(parent) = dest.parent() {
                    tokio::fs::create_dir_all(parent).await.unwrap();
                }
                tokio::fs::write(dest, &bytes).await.unwrap();
                Ok(())
            })
        }

        fn upload_file<'a>(
            &'a self,
            src: &'a Path,
            _root: &'a str,
            path: &'a str,
            _progress: &'a Arc<Progress>,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                let bytes = tokio::fs::read(src).await.unwrap();
                let mut g = self.items.lock().unwrap();
                if let Some(existing) = g.get_mut(path) {
                    existing.bytes = bytes;
                    existing.modified = Utc::now();
                } else {
                    drop(g);
                    self.put_file(path, &bytes);
                }
                Ok(())
            })
        }
    }

    fn temp_dir(label: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("whagons-sync-{label}-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[tokio::test]
    async fn bidirectional_sync_rename_delete_and_conflict() {
        let dir = temp_dir("full");
        let local = dir.join("WhagonsDrive");
        let state = dir.join("state.json");
        let cfg = SyncFolderConfig {
            id: "test".into(),
            root: "my-drive".into(),
            remote_path: String::new(),
            local_path: local.clone(),
            enabled: true,
        };
        let backend = MockBackend::default();
        backend.put_folder("Docs");
        backend.put_file("Docs/welcome.txt", b"remote hello");

        // 1. Initial pull from remote + push local file.
        std::fs::create_dir_all(&local).unwrap();
        std::fs::write(local.join("local.txt"), b"local hello").unwrap();
        std::fs::write(local.join(".DS_Store"), b"junk").unwrap();
        let r1 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r1.mkdir_local, 1);
        assert_eq!(r1.downloaded, 1);
        assert_eq!(r1.uploaded, 1);
        assert_eq!(std::fs::read(local.join("Docs/welcome.txt")).unwrap(), b"remote hello");
        assert_eq!(backend.get_bytes("local.txt").unwrap(), b"local hello");
        assert!(backend.get_bytes(".DS_Store").is_none());

        // 2. Second pass with no changes is a pure no-op.
        let r2 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r2.total_changes(), 0);

        // 3. Local rename calls backend.rename instead of delete+upload!
        std::fs::rename(local.join("local.txt"), local.join("renamed.txt")).unwrap();
        let r3 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r3.moved_remote, 1);
        assert_eq!(r3.uploaded, 0);
        assert_eq!(backend.get_bytes("renamed.txt").unwrap(), b"local hello");
        assert!(backend.get_bytes("local.txt").is_none());
        assert_eq!(backend.moves.lock().unwrap().as_slice(), &[("local.txt".into(), "renamed.txt".into())]);

        // 4. Conflict: both local and remote edit Docs/welcome.txt differently -> conflict copy kept!
        std::fs::write(local.join("Docs/welcome.txt"), b"local divergent edit").unwrap();
        backend.put_file("Docs/welcome.txt", b"remote divergent edit");
        let r4 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r4.conflicts, 1);
        assert_eq!(std::fs::read(local.join("Docs/welcome.txt")).unwrap(), b"remote divergent edit");
        let conflict_files: Vec<_> = std::fs::read_dir(local.join("Docs"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("(conflict "))
            .collect();
        assert_eq!(conflict_files.len(), 1);
        assert_eq!(std::fs::read(conflict_files[0].path()).unwrap(), b"local divergent edit");

        // 5. Local delete propagates to remote.
        std::fs::remove_file(local.join("renamed.txt")).unwrap();
        let r5 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r5.deleted_remote, 1);
        assert!(backend.get_bytes("renamed.txt").is_none());

        // 6. Remote delete propagates locally.
        backend.items.lock().unwrap().remove("Docs/welcome.txt");
        let r6 = sync_folder_once(&backend, &cfg, &state).await.unwrap();
        assert_eq!(r6.deleted_local, 1);
        assert!(!local.join("Docs/welcome.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignore_rules_filter_os_and_temp_files() {
        assert!(should_ignore_name(".DS_Store"));
        assert!(should_ignore_name("._photo.jpg"));
        assert!(should_ignore_name("Thumbs.db"));
        assert!(should_ignore_name("~$report.docx"));
        assert!(should_ignore_name(".cubby-tmp-123.part"));
        assert!(should_ignore_name("download.crdownload"));
        assert!(!should_ignore_name("Quarterly Plan.pdf"));
        assert!(!should_ignore_name(".env.example"));
    }
}
