//! Client configuration: per-user config file (cross-platform on macOS, Linux, Windows),
//! overridable with environment variables or `--profile`.
//!
//! ```toml
//! server_url = "https://drive.whagons.com/cubby"
//! app_name = "Whagons Drive"
//!
//! [[sync_folders]]
//! id = "my-drive"
//! root = "my-drive"
//! remote_path = ""
//! local_path = "/Users/alice/Whagons Drive"
//! enabled = true
//! ```

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

pub const DEFAULT_SERVER_URL: &str = "https://drive.whagons.com/cubby";
pub const DEFAULT_APP_NAME: &str = "Whagons Drive";

static PROFILE: OnceLock<Option<String>> = OnceLock::new();

/// Sets an explicit profile name (call once at startup from `--profile`).
pub fn set_profile(profile: Option<String>) {
    let cleaned = profile.and_then(|p| {
        let trimmed = p.trim().to_string();
        (!trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .then_some(trimmed)
    });
    let _ = PROFILE.set(cleaned);
}

pub fn active_profile() -> Option<String> {
    if let Some(p) = PROFILE.get() {
        return p.clone();
    }
    std::env::var("WHAGONS_DRIVE_PROFILE")
        .or_else(|_| std::env::var("CUBBY_PROFILE"))
        .ok()
        .and_then(|p| {
            let trimmed = p.trim().to_string();
            (!trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
                .then_some(trimmed)
        })
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncFolderConfig {
    /// Stable identifier used for sync state file naming.
    #[serde(default)]
    pub id: String,
    /// Remote root id (e.g. `"my-drive"`).
    pub root: String,
    /// Optional subfolder inside the root (`""` = entire root).
    #[serde(default)]
    pub remote_path: String,
    /// Local directory on disk.
    pub local_path: PathBuf,
    /// Whether live background sync is active for this folder.
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl SyncFolderConfig {
    pub fn normalized(mut self) -> Self {
        self.remote_path = cubby_proto::clean_path(&self.remote_path).unwrap_or_default();
        self.local_path = expand_tilde(&self.local_path);
        if self.id.trim().is_empty() {
            self.id = folder_id_for(&self.root, &self.remote_path, &self.local_path);
        }
        self
    }
}

pub fn folder_id_for(root: &str, remote_path: &str, local_path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(root.as_bytes());
    h.update(b"\0");
    h.update(remote_path.as_bytes());
    h.update(b"\0");
    h.update(local_path.to_string_lossy().as_bytes());
    let hex = format!("{:x}", h.finalize());
    format!("{}-{}", cubby_proto::slug(root), &hex[..10])
}

pub fn expand_tilde(path: &Path) -> PathBuf {
    if let Some(s) = path.to_str()
        && let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\"))
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest);
    }
    if path == Path::new("~")
        && let Some(home) = dirs::home_dir()
    {
        return home;
    }
    path.to_path_buf()
}

pub fn default_local_folder(root_name: &str) -> PathBuf {
    let base = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    if root_name.eq_ignore_ascii_case("My Drive") {
        base.join("Whagons Drive")
    } else {
        base.join(format!("Whagons Drive - {root_name}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    #[serde(default = "default_server_url")]
    pub server_url: String,
    #[serde(default = "default_app_name")]
    pub app_name: String,
    /// Development: a static dev token accepted by a server with `dev_tokens` configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_token: Option<String>,
    /// Local folders kept in two-way sync with remote roots.
    #[serde(default)]
    pub sync_folders: Vec<SyncFolderConfig>,
}

fn default_server_url() -> String {
    DEFAULT_SERVER_URL.to_string()
}

fn default_app_name() -> String {
    DEFAULT_APP_NAME.to_string()
}

impl Default for Config {
    fn default() -> Self {
        Self {
            server_url: default_server_url(),
            app_name: default_app_name(),
            dev_token: None,
            sync_folders: Vec::new(),
        }
    }
}

fn base_config_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("WHAGONS_DRIVE_CONFIG_DIR").or_else(|| std::env::var_os("CUBBY_CONFIG_DIR")) {
        return PathBuf::from(dir);
    }
    dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("whagons-drive")
}

pub fn config_dir() -> PathBuf {
    let base = base_config_dir();
    match active_profile() {
        Some(p) => base.join("profiles").join(p),
        None => base,
    }
}

pub fn cache_dir() -> PathBuf {
    let base = dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join("whagons-drive");
    match active_profile() {
        Some(p) => base.join("profiles").join(p),
        None => base,
    }
}

pub fn state_dir() -> PathBuf {
    let base = dirs::state_dir()
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(cache_dir)
        .join("whagons-drive");
    match active_profile() {
        Some(p) => base.join("profiles").join(p),
        None => base,
    }
}

pub fn log_dir() -> PathBuf {
    state_dir()
}

pub fn sync_state_dir() -> PathBuf {
    state_dir().join("sync")
}

pub fn config_path() -> PathBuf {
    if let Some(p) = std::env::var_os("WHAGONS_DRIVE_CONFIG").or_else(|| std::env::var_os("CUBBY_CONFIG")) {
        return PathBuf::from(p);
    }
    config_dir().join("config.toml")
}

fn system_config_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(macos_dir) = exe.parent()
        {
            out.push(macos_dir.join("../Resources/config.toml"));
        }
        out.push(PathBuf::from("/Library/Application Support/whagons-drive/config.toml"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(dir) = exe.parent()
        {
            out.push(dir.join("config.toml"));
        }
        if let Some(pd) = std::env::var_os("ProgramData") {
            out.push(PathBuf::from(pd).join("whagons-drive").join("config.toml"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        out.push(PathBuf::from("/etc/whagons-drive/config.toml"));
        out.push(PathBuf::from("/etc/cubby/config.toml"));
    }
    out
}

impl Config {
    /// Loads `$WHAGONS_DRIVE_CONFIG` / `$CUBBY_CONFIG`, else the user config path, else
    /// a packaged system config if present, then applies environment overrides.
    pub fn load() -> Self {
        let user = config_path();
        let path = if user.exists() {
            user
        } else {
            system_config_candidates()
                .into_iter()
                .find(|p| p.exists())
                .unwrap_or(user)
        };
        let mut cfg = match std::fs::read_to_string(&path) {
            Ok(text) => toml::from_str(&text).unwrap_or_else(|e| {
                tracing::error!("ignoring invalid {}: {e}", path.display());
                Config::default()
            }),
            Err(_) => Config::default(),
        };
        if let Ok(v) = std::env::var("WHAGONS_DRIVE_SERVER").or_else(|_| std::env::var("CUBBY_SERVER")) {
            cfg.server_url = v;
        }
        if let Ok(v) = std::env::var("WHAGONS_DRIVE_APP_NAME").or_else(|_| std::env::var("CUBBY_APP_NAME"))
            && !v.trim().is_empty()
        {
            cfg.app_name = v.trim().to_string();
        }
        if let Ok(v) = std::env::var("WHAGONS_DRIVE_DEV_TOKEN").or_else(|_| std::env::var("CUBBY_DEV_TOKEN")) {
            cfg.dev_token = Some(v);
        }
        cfg.server_url = cfg.server_url.trim_end_matches('/').to_string();
        if cfg.server_url.is_empty() {
            cfg.server_url = default_server_url();
        }
        if cfg.app_name.trim().is_empty() {
            cfg.app_name = default_app_name();
        }
        cfg.sync_folders = cfg.sync_folders.into_iter().map(SyncFolderConfig::normalized).collect();
        cfg
    }

    /// Saves the configuration atomically to the user's config file.
    pub fn save(&self) -> anyhow::Result<PathBuf> {
        let path = config_path();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            }
        }
        let text = toml::to_string_pretty(self)?;
        let tmp = path.with_extension("toml.tmp");
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
        }
        #[cfg(not(unix))]
        std::fs::write(&tmp, text.as_bytes())?;
        std::fs::rename(&tmp, &path)?;
        Ok(path)
    }

    pub fn add_sync_folder(&mut self, folder: SyncFolderConfig) -> SyncFolderConfig {
        let folder = folder.normalized();
        if let Some(existing) = self.sync_folders.iter_mut().find(|f| f.local_path == folder.local_path) {
            *existing = folder.clone();
        } else {
            self.sync_folders.push(folder.clone());
        }
        folder
    }

    pub fn remove_sync_folder(&mut self, id_or_path: &str) -> bool {
        let expanded = expand_tilde(Path::new(id_or_path));
        let before = self.sync_folders.len();
        self.sync_folders.retain(|f| f.id != id_or_path && f.local_path != expanded);
        self.sync_folders.len() != before
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_points_to_whagons_drive() {
        let cfg = Config::default();
        assert_eq!(cfg.server_url, "https://drive.whagons.com/cubby");
        assert_eq!(cfg.app_name, "Whagons Drive");
    }

    #[test]
    fn roundtrip_sync_folders() {
        let mut cfg = Config::default();
        let added = cfg.add_sync_folder(SyncFolderConfig {
            id: String::new(),
            root: "my-drive".into(),
            remote_path: "/Projects/2026/".into(),
            local_path: PathBuf::from("/tmp/whagons-test"),
            enabled: true,
        });
        assert!(!added.id.is_empty());
        assert_eq!(added.remote_path, "Projects/2026");
        let serialized = toml::to_string_pretty(&cfg).unwrap();
        let parsed: Config = toml::from_str(&serialized).unwrap();
        assert_eq!(parsed.sync_folders.len(), 1);
        assert_eq!(parsed.sync_folders[0].id, added.id);
    }
}
