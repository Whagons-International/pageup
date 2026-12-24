//! Upload and download jobs for whole files or folders. They run on the tokio runtime.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use cubby_proto::{EntryKind, join};
use futures::{StreamExt, TryStreamExt};

use crate::api::{Api, ApiError, ErrorKind, Progress, Result};

const FILE_CONCURRENCY: usize = 4;

/// Uploads a local file or folder (recursively) to `root:dest`. Returns the number of files uploaded.
pub async fn upload(api: Arc<Api>, local: PathBuf, root: String, dest: String, progress: Arc<Progress>) -> Result<usize> {
    let meta = tokio::fs::metadata(&local).await.map_err(|e| io_err(e, &local))?;
    if !meta.is_dir() {
        progress.total.store(meta.len(), Ordering::Relaxed);
        api.upload_file(&local, &root, &dest, &progress).await?;
        return Ok(1);
    }
    // Folder: collect everything first so the progress bar has a stable total.
    let (dirs, files) = tokio::task::spawn_blocking({
        let local = local.clone();
        move || walk_local(&local)
    })
    .await
    .map_err(|_| ApiError { kind: ErrorKind::Other, message: "Upload failed.".into() })??;
    let total: u64 = files.iter().map(|(_, _, size)| size).sum();
    progress.total.store(total, Ordering::Relaxed);
    mkdir_ok(&api, &root, &dest).await?;
    for rel in &dirs {
        mkdir_ok(&api, &root, &join(&dest, rel)).await?;
    }
    let count = files.len();
    futures::stream::iter(files)
        .map(|(path, rel, _)| {
            let api = api.clone();
            let root = root.clone();
            let remote = join(&dest, &rel);
            let progress = progress.clone();
            async move { api.upload_file(&path, &root, &remote, &progress).await }
        })
        .buffer_unordered(FILE_CONCURRENCY)
        .try_collect::<Vec<()>>()
        .await?;
    Ok(count)
}

async fn mkdir_ok(api: &Api, root: &str, path: &str) -> Result<()> {
    match api.mkdir(root, path).await {
        Err(e) if e.kind == ErrorKind::Exists => Ok(()),
        other => other,
    }
}

fn io_err(e: std::io::Error, p: &Path) -> ApiError {
    tracing::warn!("{}: {e}", p.display());
    ApiError {
        kind: ErrorKind::Other,
        message: format!("Couldn't read \"{}\" on your computer.", p.file_name().unwrap_or_default().to_string_lossy()),
    }
}

/// Relative folder paths and (absolute path, relative path, size) of files under `root`. Skips symlinks.
#[allow(clippy::type_complexity)]
fn walk_local(root: &Path) -> Result<(Vec<String>, Vec<(PathBuf, String, u64)>)> {
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let rd = std::fs::read_dir(&dir).map_err(|e| io_err(e, &dir))?;
        for ent in rd {
            let ent = ent.map_err(|e| io_err(e, &dir))?;
            let name = ent.file_name().to_string_lossy().into_owned();
            if cubby_proto::check_name(&name).is_err() {
                continue;
            }
            let ft = ent.file_type().map_err(|e| io_err(e, &ent.path()))?;
            let child_rel = join(&rel, &name);
            if ft.is_dir() {
                dirs.push(child_rel.clone());
                stack.push((ent.path(), child_rel));
            } else if ft.is_file() {
                let size = ent.metadata().map(|m| m.len()).unwrap_or(0);
                files.push((ent.path(), child_rel, size));
            }
        }
    }
    dirs.sort();
    Ok((dirs, files))
}

/// Downloads `root:path` (a file, or a folder recursively) to the local path `dest`.
pub async fn download(
    api: Arc<Api>,
    root: String,
    path: String,
    kind: EntryKind,
    size: u64,
    dest: PathBuf,
    progress: Arc<Progress>,
) -> Result<usize> {
    if kind == EntryKind::File {
        progress.total.store(size, Ordering::Relaxed);
        api.download_file(&root, &path, &dest, &progress).await?;
        return Ok(1);
    }
    // Folder: list recursively first.
    let mut files = Vec::new();
    let mut dirs = vec![String::new()];
    let mut queue = vec![String::new()];
    while let Some(rel) = queue.pop() {
        for e in api.list(&root, &join(&path, &rel)).await? {
            let child = join(&rel, &e.name);
            match e.kind {
                EntryKind::Folder => {
                    dirs.push(child.clone());
                    queue.push(child);
                }
                EntryKind::File => files.push((child, e.size)),
            }
        }
    }
    progress.total.store(files.iter().map(|f| f.1).sum(), Ordering::Relaxed);
    for d in &dirs {
        let p = local_join(&dest, d);
        tokio::fs::create_dir_all(&p).await.map_err(|e| io_err(e, &p))?;
    }
    let count = files.len();
    futures::stream::iter(files)
        .map(|(rel, _)| {
            let api = api.clone();
            let root = root.clone();
            let remote = join(&path, &rel);
            let local_dest = local_join(&dest, &rel);
            let progress = progress.clone();
            async move { api.download_file(&root, &remote, &local_dest, &progress).await }
        })
        .buffer_unordered(FILE_CONCURRENCY)
        .try_collect::<Vec<()>>()
        .await?;
    Ok(count)
}

fn local_join(base: &Path, rel: &str) -> PathBuf {
    let mut p = base.to_path_buf();
    // Names come from the server, which already rejects them, but never let a remote name climb out of `base`.
    for seg in rel.split('/').filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains('\\')) {
        p.push(seg);
    }
    p
}
