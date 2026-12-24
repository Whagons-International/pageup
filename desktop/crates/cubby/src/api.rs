//! HTTP client for cubby-server plus direct-to-S3 transfers over presigned URLs.
//!
//! Every error is turned into an [`ApiError`] whose `message` is safe to show to a non-technical user;
//! the technical details go to the log.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use cubby_proto::*;
use futures::{StreamExt, TryStreamExt};
use reqwest::{Method, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::auth::TokenSource;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Not signed in or session expired: go back to the login screen.
    SignIn,
    Offline,
    NotFound,
    Exists,
    BadName,
    Forbidden,
    Cancelled,
    Other,
}

#[derive(Debug, Clone)]
pub struct ApiError {
    pub kind: ErrorKind,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl ApiError {
    fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    fn from_reqwest(e: reqwest::Error, what: &str) -> Self {
        tracing::warn!("{what}: {e:?}");
        if e.is_connect() || e.is_timeout() {
            Self::new(
                ErrorKind::Offline,
                "Can't reach Whagons Drive right now. Please check your internet connection.",
            )
        } else {
            Self::new(ErrorKind::Other, "Something went wrong. Please try again in a moment.")
        }
    }

    fn io(e: std::io::Error, what: &str) -> Self {
        tracing::warn!("{what}: {e:?}");
        let msg = match e.kind() {
            std::io::ErrorKind::PermissionDenied => "Whagons Drive isn't allowed to use that file or folder.",
            std::io::ErrorKind::NotFound => "That file on your computer could not be found.",
            std::io::ErrorKind::StorageFull => "Your computer's disk is full.",
            _ => "There was a problem reading or saving a file on your computer.",
        };
        Self::new(ErrorKind::Other, msg)
    }

    pub fn cancelled() -> Self {
        Self::new(ErrorKind::Cancelled, "Cancelled")
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;

/// Shared transfer progress (written from the network task, read by the UI).
#[derive(Default)]
pub struct Progress {
    pub done: AtomicU64,
    pub total: AtomicU64,
    pub cancel: AtomicBool,
}

impl Progress {
    pub fn add(&self, n: u64) {
        self.done.fetch_add(n, Ordering::Relaxed);
    }
    pub fn fraction(&self) -> f32 {
        let total = self.total.load(Ordering::Relaxed);
        if total == 0 {
            return 0.0;
        }
        (self.done.load(Ordering::Relaxed) as f64 / total as f64).min(1.0) as f32
    }
    fn check(&self) -> Result<()> {
        if self.cancel.load(Ordering::Relaxed) { Err(ApiError::cancelled()) } else { Ok(()) }
    }
}

pub struct Api {
    base: String,
    http: reqwest::Client,
    /// Separate client for S3 transfers: no overall timeout (big files), only connect/read timeouts. Replaced
    /// by one that pins the LAN S3 host to its address when the LAN endpoint answers.
    transfer: std::sync::RwLock<reqwest::Client>,
    /// Ask for presigned URLs on the LAN S3 address (only matters when the server has a separate LAN endpoint).
    lan: AtomicBool,
    /// The transfer client pins the S3 host to its LAN address.
    lan_pinned: AtomicBool,
    pub tokens: Arc<TokenSource>,
}

fn transfer_client(pin: Option<(&str, std::net::SocketAddr)>) -> reqwest::Client {
    let mut b = reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(120));
    if let Some((host, addr)) = pin {
        b = b.resolve(host, addr);
    }
    b.build().expect("reqwest client")
}

impl Api {
    pub fn new(base: String, http: reqwest::Client, tokens: Arc<TokenSource>) -> Self {
        Self {
            base,
            http,
            transfer: std::sync::RwLock::new(transfer_client(None)),
            lan: AtomicBool::new(false),
            lan_pinned: AtomicBool::new(false),
            tokens,
        }
    }

    fn transfer(&self) -> reqwest::Client {
        self.transfer.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// If the server has a LAN S3 address and it answers from here (we are at home), use it for transfers.
    /// Home routers often cannot reach their own public IP and drop DNS answers with private addresses, so the
    /// host name is pinned to the address the server gave instead of looked up.
    pub async fn setup_lan(&self, lan: Option<&LanS3>) {
        let Some(lan) = lan else { return };
        let Ok(url) = url::Url::parse(&lan.url) else { return };
        let (Some(host), Ok(addr)) = (url.host_str(), lan.address.parse::<std::net::SocketAddr>()) else { return };
        let client = transfer_client(Some((host, addr)));
        let probe = client.get(url.as_str()).timeout(Duration::from_secs(3)).send().await;
        match probe {
            Ok(_) => {
                tracing::info!("on the home network: using {host} at {addr} for transfers");
                *self.transfer.write().unwrap_or_else(|e| e.into_inner()) = client;
                self.lan.store(true, Ordering::Relaxed);
                self.lan_pinned.store(true, Ordering::Relaxed);
            }
            Err(e) => {
                tracing::info!("LAN storage address not reachable ({e}); using the public one");
                self.lan.store(false, Ordering::Relaxed);
            }
        }
    }

    /// A transfer could not connect: if it was on the LAN address, stop using it (we may have left home), so the
    /// next try gets public URLs.
    fn transfer_failed(&self, e: &reqwest::Error) {
        if (e.is_connect() || e.is_timeout()) && self.lan_pinned.swap(false, Ordering::Relaxed) {
            tracing::warn!("LAN storage address stopped answering; switching to the public one");
            self.lan.store(false, Ordering::Relaxed);
            *self.transfer.write().unwrap_or_else(|e| e.into_inner()) = transfer_client(None);
        }
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        query: Option<&[(&str, &str)]>,
        body: Option<&(impl Serialize + Sync)>,
    ) -> Result<T> {
        if self.base.is_empty() {
            return Err(ApiError::new(
                ErrorKind::Other,
                "Whagons Drive isn't set up yet: the server address is missing.",
            ));
        }
        let mut retried = false;
        loop {
            let token = self.tokens.token(retried).await.map_err(|e| {
                tracing::info!("no token: {e:#}");
                ApiError::new(ErrorKind::SignIn, "Please sign in again.")
            })?;
            let mut req = self.http.request(method.clone(), format!("{}{path}", self.base)).bearer_auth(token);
            if self.lan.load(Ordering::Relaxed) {
                req = req.header(cubby_proto::LAN_HEADER, "1");
            }
            if let Some(q) = query {
                req = req.query(q);
            }
            if let Some(b) = body {
                req = req.json(b);
            }
            let resp = req.send().await.map_err(|e| ApiError::from_reqwest(e, path))?;
            let status = resp.status();
            if status.is_success() {
                return resp.json::<T>().await.map_err(|e| ApiError::from_reqwest(e, path));
            }
            if status == StatusCode::UNAUTHORIZED && !retried {
                retried = true;
                continue;
            }
            let err: Option<cubby_proto::ApiError> = resp.json().await.ok();
            tracing::warn!("{path}: HTTP {status}: {err:?}");
            let server_msg = err.as_ref().map(|e| e.message.clone()).unwrap_or_default();
            let code = err.map(|e| e.code).unwrap_or_default();
            return Err(match (status, code.as_str()) {
                (StatusCode::UNAUTHORIZED, _) => ApiError::new(ErrorKind::SignIn, "Please sign in again."),
                (StatusCode::FORBIDDEN, _) => ApiError::new(
                    ErrorKind::Forbidden,
                    format!("{server_msg}. Ask your Whagons administrator for access."),
                ),
                (_, "exists") => ApiError::new(ErrorKind::Exists, format!("{server_msg}. Please pick another name.")),
                (_, "bad_path") => ApiError::new(
                    ErrorKind::BadName,
                    "That name can't be used. Names can't be empty or contain / or \\.",
                ),
                (StatusCode::NOT_FOUND, _) => ApiError::new(
                    ErrorKind::NotFound,
                    "That item isn't there anymore. It may have been moved or deleted.",
                ),
                (_, "too_large") => ApiError::new(ErrorKind::Other, "This file is too large to upload."),
                _ => ApiError::new(ErrorKind::Other, "Something went wrong on the server. Please try again in a moment."),
            });
        }
    }

    pub async fn me(&self) -> Result<Me> {
        self.call(Method::GET, "/api/me", None, None::<&()>).await
    }

    pub async fn list(&self, root: &str, path: &str) -> Result<Vec<Entry>> {
        let l: Listing =
            self.call(Method::GET, "/api/list", Some(&[("root", root), ("path", path)]), None::<&()>).await?;
        Ok(l.entries)
    }

    /// Fetches the full recursive tree for `root` in a single request (`/api/tree`), falling back to
    /// recursive `/api/list` calls when talking to a server that does not expose `/api/tree`.
    pub async fn tree(&self, root: &str) -> Result<Vec<TreeEntry>> {
        match self.call::<TreeListing>(Method::GET, "/api/tree", Some(&[("root", root)]), None::<&()>).await {
            Ok(listing) => Ok(listing.entries),
            Err(e) if e.kind == ErrorKind::NotFound => {
                let mut entries = Vec::new();
                let mut stack = vec![String::new()];
                while let Some(dir) = stack.pop() {
                    for item in self.list(root, &dir).await? {
                        let rel = join(&dir, &item.name);
                        if item.kind == EntryKind::Folder {
                            stack.push(rel.clone());
                        }
                        entries.push(TreeEntry {
                            path: rel,
                            kind: item.kind,
                            size: item.size,
                            modified: item.modified,
                            etag: item.etag,
                            id: item.id,
                        });
                    }
                }
                entries.sort_by(|a, b| a.path.cmp(&b.path));
                Ok(entries)
            }
            Err(e) => Err(e),
        }
    }

    pub async fn mkdir(&self, root: &str, path: &str) -> Result<()> {
        let req = PathRequest { root: root.into(), path: path.into() };
        self.call::<serde_json::Value>(Method::POST, "/api/mkdir", None, Some(&req)).await?;
        Ok(())
    }

    pub async fn rename(&self, root: &str, from: &str, to: &str) -> Result<()> {
        let req = MoveRequest { root: root.into(), from: from.into(), to: to.into() };
        self.call::<serde_json::Value>(Method::POST, "/api/move", None, Some(&req)).await?;
        Ok(())
    }

    pub async fn delete(&self, root: &str, paths: Vec<String>) -> Result<()> {
        let req = DeleteRequest { root: root.into(), paths };
        self.call::<serde_json::Value>(Method::POST, "/api/delete", None, Some(&req)).await?;
        Ok(())
    }

    /// Downloads a file to `dest` (the caller sets `progress.total`) (written to `dest.part` first, then renamed).
    pub async fn download_file(&self, root: &str, path: &str, dest: &Path, progress: &Arc<Progress>) -> Result<()> {
        let req = PathRequest { root: root.into(), path: path.into() };
        let d: DownloadResponse = self.call(Method::POST, "/api/download", None, Some(&req)).await?;
        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| ApiError::io(e, "mkdir"))?;
        }
        let tmp_name = format!(
            ".cubby-tmp-{}-{}.part",
            std::process::id(),
            rand::random::<u64>()
        );
        let part = dest
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(tmp_name);
        let resp = self.transfer().get(&d.url).send().await.map_err(|e| {
            self.transfer_failed(&e);
            ApiError::from_reqwest(e, "download")
        })?;
        if !resp.status().is_success() {
            tracing::warn!("download {path}: S3 HTTP {}", resp.status());
            return Err(ApiError::new(ErrorKind::Other, "The download failed. Please try again."));
        }
        let mut file = tokio::fs::File::create(&part).await.map_err(|e| ApiError::io(e, "create"))?;
        let mut stream = resp.bytes_stream();
        let result: Result<()> = async {
            while let Some(chunk) = stream.next().await {
                progress.check()?;
                let chunk = chunk.map_err(|e| ApiError::from_reqwest(e, "download body"))?;
                file.write_all(&chunk).await.map_err(|e| ApiError::io(e, "write"))?;
                progress.add(chunk.len() as u64);
            }
            file.flush().await.map_err(|e| ApiError::io(e, "flush"))?;
            Ok(())
        }
        .await;
        drop(file);
        if let Err(e) = result {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(e);
        }
        tokio::fs::rename(&part, dest).await.map_err(|e| ApiError::io(e, "rename"))?;
        Ok(())
    }

    /// Uploads a local file to `root:path` (single PUT or multipart). The caller sets `progress.total`.
    pub async fn upload_file(&self, src: &Path, root: &str, path: &str, progress: &Arc<Progress>) -> Result<()> {
        let size = tokio::fs::metadata(src).await.map_err(|e| ApiError::io(e, "stat"))?.len();
        let req = UploadRequest { root: root.into(), path: path.into(), size };
        let plan: UploadPlan = self.call(Method::POST, "/api/upload", None, Some(&req)).await?;
        match plan {
            UploadPlan::Single { url } => {
                self.put_range(&url, src, 0, size, progress).await?;
                Ok(())
            }
            UploadPlan::Multipart { upload_id, part_size, part_urls } => {
                const PART_CONCURRENCY: usize = 6;
                let part_tasks: Vec<(usize, String, u64, u64)> = part_urls
                    .into_iter()
                    .enumerate()
                    .map(|(i, url)| {
                        let start = i as u64 * part_size;
                        let len = part_size.min(size - start);
                        (i, url, start, len)
                    })
                    .collect();
                let result: Result<Vec<CompletedPart>> = futures::stream::iter(part_tasks)
                    .map(|(i, url, start, len)| async move {
                        let etag = self.put_range(&url, src, start, len, progress).await?;
                        Ok(CompletedPart { number: i as u16 + 1, etag })
                    })
                    .buffer_unordered(PART_CONCURRENCY)
                    .try_collect()
                    .await;
                match result {
                    Ok(mut parts) => {
                        parts.sort_by_key(|p| p.number);
                        let req = CompleteUploadRequest {
                            root: root.into(),
                            path: path.into(),
                            upload_id,
                            parts,
                        };
                        self.call::<serde_json::Value>(Method::POST, "/api/upload/complete", None, Some(&req))
                            .await?;
                        Ok(())
                    }
                    Err(e) => {
                        let req = AbortUploadRequest { root: root.into(), path: path.into(), upload_id };
                        let _ = self
                            .call::<serde_json::Value>(Method::POST, "/api/upload/abort", None, Some(&req))
                            .await;
                        Err(e)
                    }
                }
            }
        }
    }

    /// PUTs `len` bytes of `src` starting at `start`, retrying up to 3 times. Returns the ETag.
    async fn put_range(&self, url: &str, src: &Path, start: u64, len: u64, progress: &Arc<Progress>) -> Result<String> {
        let mut attempt = 0;
        loop {
            attempt += 1;
            let sent = Arc::new(AtomicU64::new(0));
            match self.put_range_once(url, src, start, len, progress, sent.clone()).await {
                Ok(etag) => return Ok(etag),
                Err(e) if e.kind == ErrorKind::Cancelled || attempt >= 3 => {
                    return Err(e);
                }
                Err(e) => {
                    // Roll back this attempt's progress and retry.
                    progress.done.fetch_sub(sent.load(Ordering::Relaxed), Ordering::Relaxed);
                    tracing::info!("retrying upload part (attempt {attempt}): {e}");
                    tokio::time::sleep(Duration::from_secs(attempt)).await;
                }
            }
        }
    }

    async fn put_range_once(
        &self,
        url: &str,
        src: &Path,
        start: u64,
        len: u64,
        progress: &Arc<Progress>,
        sent: Arc<AtomicU64>,
    ) -> Result<String> {
        progress.check()?;
        let mut file = tokio::fs::File::open(src).await.map_err(|e| ApiError::io(e, "open"))?;
        file.seek(std::io::SeekFrom::Start(start)).await.map_err(|e| ApiError::io(e, "seek"))?;
        let reader = file.take(len);
        let p = progress.clone();
        let stream = tokio_util::io::ReaderStream::with_capacity(reader, 256 * 1024).map(move |chunk| {
            if p.cancel.load(Ordering::Relaxed) {
                return Err(std::io::Error::other("cancelled"));
            }
            if let Ok(c) = &chunk {
                sent.fetch_add(c.len() as u64, Ordering::Relaxed);
                p.add(c.len() as u64);
            }
            chunk
        });
        let resp = self
            .transfer()
            .put(url)
            .header("content-length", len.to_string())
            .body(reqwest::Body::wrap_stream(stream))
            .send()
            .await;
        progress.check()?;
        let resp = resp.map_err(|e| {
            self.transfer_failed(&e);
            ApiError::from_reqwest(e, "upload")
        })?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            tracing::warn!("upload: S3 HTTP {status}: {body}");
            return Err(ApiError::new(ErrorKind::Other, "The upload failed. Please try again."));
        }
        Ok(resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string())
    }
}
