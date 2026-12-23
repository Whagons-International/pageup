//! Request and response types shared by `cubby-server` and the `cubby` desktop app.
//!
//! Paths are always relative to a root, use `/` as the separator, and never start or end with `/`.
//! The empty string is the root itself. [`clean_path`] is the one place that decides what is allowed.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Uploads at or below this size use a single presigned PUT; larger ones use multipart.
/// Kept small so one request finishes well inside proxy read timeouts (Traefik v3: 60 s) on a slow uplink.
pub const SINGLE_PUT_LIMIT: u64 = 8 * 1024 * 1024;
/// Part size for multipart uploads (S3 requires >= 5 MiB except for the last part).
pub const PART_SIZE: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RootInfo {
    /// Stable id used in requests (a slug of the name).
    pub id: String,
    /// Display name, e.g. "My Files" or "Family".
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Me {
    pub email: String,
    pub roots: Vec<RootInfo>,
    /// A faster S3 address for clients on the server's LAN, if the server has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_s3: Option<LanS3>,
}

/// The LAN S3 endpoint: `url` (https, a real certificate for its host name) and the `ip:port` to connect to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LanS3 {
    pub url: String,
    #[serde(default)]
    pub address: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Folder,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub name: String,
    pub kind: EntryKind,
    /// Bytes; 0 for folders.
    pub size: u64,
    /// Last modification time; folders have none.
    pub modified: Option<DateTime<Utc>>,
    /// Content hash or revision tag for fast sync change detection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    /// Stable server-side item id (used for rename detection in Drive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TreeEntry {
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    pub modified: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeListing {
    pub root: String,
    pub entries: Vec<TreeEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListQuery {
    pub root: String,
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathRequest {
    pub root: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveRequest {
    pub root: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteRequest {
    pub root: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadResponse {
    pub url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadRequest {
    pub root: String,
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum UploadPlan {
    /// PUT the whole body to `url`.
    Single { url: String },
    /// PUT part `i` (bytes `i*part_size ..`) to `part_urls[i]`, then call `/api/upload/complete`.
    Multipart {
        upload_id: String,
        part_size: u64,
        part_urls: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletedPart {
    pub number: u16,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompleteUploadRequest {
    pub root: String,
    pub path: String,
    pub upload_id: String,
    pub parts: Vec<CompletedPart>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AbortUploadRequest {
    pub root: String,
    pub path: String,
    pub upload_id: String,
}

/// Error body for every non-2xx response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    /// Machine-readable code: `unauthorized`, `forbidden`, `not_found`, `exists`, `bad_path`, `storage`.
    pub code: String,
    /// Short human message (safe to show).
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathError {
    Empty,
    BadSegment(String),
}

impl std::fmt::Display for PathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PathError::Empty => write!(f, "a name is required"),
            PathError::BadSegment(s) => write!(f, "\"{s}\" is not an allowed name"),
        }
    }
}

impl std::error::Error for PathError {}

/// Checks one file or folder name.
pub fn check_name(name: &str) -> Result<(), PathError> {
    if name.is_empty() || name.trim().is_empty() {
        return Err(PathError::Empty);
    }
    let bad = name == "."
        || name == ".."
        || name.len() > 255
        || name.chars().any(|c| c == '/' || c == '\\' || c.is_control());
    if bad {
        return Err(PathError::BadSegment(name.to_string()));
    }
    Ok(())
}

/// Normalizes a relative path: trims surrounding `/`, rejects `..`, `.`, empty segments, backslashes and
/// control characters. Returns `""` for the root.
pub fn clean_path(path: &str) -> Result<String, PathError> {
    let trimmed = path.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    for seg in trimmed.split('/') {
        check_name(seg)?;
    }
    Ok(trimmed.to_string())
}

/// Like [`clean_path`] but the root itself is not allowed (for operations on an item).
pub fn clean_item_path(path: &str) -> Result<String, PathError> {
    let p = clean_path(path)?;
    if p.is_empty() {
        return Err(PathError::Empty);
    }
    Ok(p)
}

pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map(|(p, _)| p).unwrap_or("")
}

pub fn file_name(path: &str) -> &str {
    path.rsplit_once('/').map(|(_, n)| n).unwrap_or(path)
}

/// Turns a display name into a root id.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean() {
        assert_eq!(clean_path("").unwrap(), "");
        assert_eq!(clean_path("/a/b/").unwrap(), "a/b");
        assert!(clean_path("a/../b").is_err());
        assert!(clean_path("..").is_err());
        assert!(clean_path("a//b").is_err());
        assert!(clean_path("a/./b").is_err());
        assert!(clean_path("a\\..\\b").is_err());
        assert!(clean_path("a/\u{0}").is_err());
        assert!(clean_item_path("/").is_err());
        assert_eq!(clean_path("Fotos 2024/día 1.jpg").unwrap(), "Fotos 2024/día 1.jpg");
    }

    #[test]
    fn helpers() {
        assert_eq!(join("", "a"), "a");
        assert_eq!(join("a", "b"), "a/b");
        assert_eq!(parent("a/b/c"), "a/b");
        assert_eq!(parent("a"), "");
        assert_eq!(file_name("a/b/c"), "c");
        assert_eq!(slug("My Files"), "my-files");
    }
}

// ---------- sign-in ----------

/// `POST /auth/token`: redeem a one-time sign-in code (with the PKCE verifier) or a refresh token.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "grant_type", rename_all = "snake_case")]
pub enum TokenRequest {
    AuthorizationCode { code: String, code_verifier: String },
    RefreshToken { refresh_token: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenResponse {
    /// Bearer token for `/api/*`, valid `expires_in` seconds.
    pub access_token: String,
    pub expires_in: u64,
    /// Long-lived; only returned when a session is created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    pub email: String,
}

/// `POST /auth/logout` body (alternatively a bearer access token).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LogoutRequest {
    #[serde(default)]
    pub refresh_token: Option<String>,
}

/// Header the app sends when it can reach the LAN S3 address; presigned URLs then point there.
pub const LAN_HEADER: &str = "x-cubby-lan";
