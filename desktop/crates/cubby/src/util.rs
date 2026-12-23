//! Formatting and file-type helpers.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::{DateTime, Datelike, Local, Utc};
use gpui_kit::assets::IconName;

use crate::theme::{Palette, Rgb};

/// The tokio runtime that runs all network I/O (GPUI has its own executor).
pub fn rt() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("cubby-net")
            .build()
            .expect("tokio runtime")
    })
}

/// Runs a future on the tokio runtime and awaits it from any executor.
pub async fn on_rt<T: Send + 'static>(f: impl Future<Output = T> + Send + 'static) -> T {
    rt().spawn(f).await.expect("network task panicked")
}

pub fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["KB", "MB", "GB", "TB", "PB"];
    if bytes < 1000 {
        return if bytes == 1 { "1 byte".into() } else { format!("{bytes} bytes") };
    }
    let mut v = bytes as f64 / 1000.0;
    let mut i = 0;
    while v >= 1000.0 && i < UNITS.len() - 1 {
        v /= 1000.0;
        i += 1;
    }
    if v < 10.0 { format!("{v:.1} {}", UNITS[i]) } else { format!("{v:.0} {}", UNITS[i]) }
}

/// "Today 14:05", "Yesterday 09:12", "Mar 3", "Mar 3, 2023".
pub fn human_time(t: DateTime<Utc>) -> String {
    human_time_at(t.with_timezone(&Local), Local::now())
}

fn human_time_at(t: DateTime<Local>, now: DateTime<Local>) -> String {
    let days = now.date_naive().signed_duration_since(t.date_naive()).num_days();
    match days {
        0 => format!("Today {}", t.format("%H:%M")),
        1 => format!("Yesterday {}", t.format("%H:%M")),
        _ if t.year() == now.year() => t.format("%b %-d").to_string(),
        _ => t.format("%b %-d, %Y").to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileType {
    Folder,
    Image,
    Video,
    Audio,
    Pdf,
    Document,
    Spreadsheet,
    Presentation,
    Archive,
    Code,
    Text,
    Other,
}

impl FileType {
    pub fn of(name: &str) -> FileType {
        let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
        match ext.as_str() {
            "jpg" | "jpeg" | "png" | "gif" | "webp" | "heic" | "heif" | "bmp" | "tif" | "tiff" | "svg" | "avif"
            | "raw" | "cr2" | "nef" | "dng" => FileType::Image,
            "mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" | "wmv" | "3gp" => FileType::Video,
            "mp3" | "m4a" | "wav" | "flac" | "ogg" | "opus" | "aac" | "wma" => FileType::Audio,
            "pdf" => FileType::Pdf,
            "doc" | "docx" | "odt" | "rtf" | "pages" => FileType::Document,
            "xls" | "xlsx" | "ods" | "csv" | "numbers" => FileType::Spreadsheet,
            "ppt" | "pptx" | "odp" | "key" => FileType::Presentation,
            "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "zst" | "tgz" => FileType::Archive,
            "rs" | "py" | "js" | "ts" | "go" | "c" | "h" | "cpp" | "java" | "html" | "css" | "json" | "toml"
            | "yaml" | "yml" | "sh" | "xml" => FileType::Code,
            "txt" | "md" | "log" | "ini" | "conf" => FileType::Text,
            _ => FileType::Other,
        }
    }

    pub fn icon(self) -> IconName {
        match self {
            FileType::Folder => IconName::Folder,
            FileType::Image => IconName::FileImage,
            FileType::Video => IconName::FileVideoCamera,
            FileType::Audio => IconName::FileMusic,
            FileType::Pdf => IconName::FileText,
            FileType::Document => IconName::FileText,
            FileType::Spreadsheet => IconName::FileSpreadsheet,
            FileType::Presentation => IconName::FileChartPie,
            FileType::Archive => IconName::FileArchive,
            FileType::Code => IconName::FileCode,
            FileType::Text => IconName::FileText,
            FileType::Other => IconName::File,
        }
    }

    pub fn color(self, p: &Palette) -> Rgb {
        match self {
            FileType::Folder => p.accent,
            FileType::Image => p.magenta,
            FileType::Video => p.red,
            FileType::Audio => p.orange,
            FileType::Pdf => p.red,
            FileType::Document => p.blue,
            FileType::Spreadsheet => p.green,
            FileType::Presentation => p.orange,
            FileType::Archive => p.yellow,
            FileType::Code => p.cyan,
            FileType::Text => p.fg,
            FileType::Other => p.muted,
        }
    }

    pub fn label(self, name: &str) -> String {
        match self {
            FileType::Folder => "Folder".into(),
            FileType::Image => "Picture".into(),
            FileType::Video => "Video".into(),
            FileType::Audio => "Music".into(),
            FileType::Pdf => "PDF document".into(),
            FileType::Document => "Document".into(),
            FileType::Spreadsheet => "Spreadsheet".into(),
            FileType::Presentation => "Presentation".into(),
            FileType::Archive => "Archive".into(),
            FileType::Code | FileType::Text => "Text".into(),
            FileType::Other => match name.rsplit_once('.') {
                Some((_, ext)) if !ext.is_empty() && ext.len() <= 6 => format!("{} file", ext.to_uppercase()),
                _ => "File".into(),
            },
        }
    }
}

/// `name`, or `name (1).ext`, `name (2).ext`, ... — the first that `taken` does not contain.
pub fn unique_name(name: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(name) {
        return name.to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (1..)
        .map(|i| format!("{stem} ({i}){ext}"))
        .find(|n| !taken(n))
        .expect("infinite iterator")
}

/// A free path in `dir` for `name` (adds " (1)" etc. if needed).
pub fn unique_local_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(unique_name(name, |n| dir.join(n).exists()))
}

pub fn downloads_dir() -> PathBuf {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(std::env::temp_dir)
}

/// Opens a URL in the default web browser across macOS, Linux, and Windows.
pub fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open")
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open")
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// Cross-platform machine name for User-Agent identification.
pub fn machine_name() -> String {
    #[cfg(target_os = "windows")]
    if let Ok(name) = std::env::var("COMPUTERNAME")
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    #[cfg(target_os = "linux")]
    if let Ok(name) = std::fs::read_to_string("/etc/hostname")
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    if let Ok(name) = std::env::var("HOSTNAME")
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    #[cfg(target_os = "macos")]
    if let Ok(out) = std::process::Command::new("scutil").args(["--get", "LocalHostName"]).output()
        && out.status.success()
    {
        let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !name.is_empty() {
            return name;
        }
    }
    std::env::consts::ARCH.to_string()
}

/// User-Agent for requests to the server.
pub fn user_agent() -> String {
    format!(
        "WhagonsDrive/{} ({}; {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        machine_name()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn sizes() {
        assert_eq!(human_size(0), "0 bytes");
        assert_eq!(human_size(1), "1 byte");
        assert_eq!(human_size(999), "999 bytes");
        assert_eq!(human_size(1500), "1.5 KB");
        assert_eq!(human_size(25_000_000), "25 MB");
        assert_eq!(human_size(3_200_000_000), "3.2 GB");
    }

    #[test]
    fn times() {
        let now = Local.with_ymd_and_hms(2026, 6, 10, 12, 0, 0).unwrap();
        assert_eq!(human_time_at(Local.with_ymd_and_hms(2026, 6, 10, 9, 5, 0).unwrap(), now), "Today 09:05");
        assert_eq!(human_time_at(Local.with_ymd_and_hms(2026, 6, 9, 23, 0, 0).unwrap(), now), "Yesterday 23:00");
        assert_eq!(human_time_at(Local.with_ymd_and_hms(2026, 3, 3, 1, 0, 0).unwrap(), now), "Mar 3");
        assert_eq!(human_time_at(Local.with_ymd_and_hms(2024, 3, 3, 1, 0, 0).unwrap(), now), "Mar 3, 2024");
    }

    #[test]
    fn unique() {
        let taken = ["a.txt", "a (1).txt", "noext"];
        let t = |n: &str| taken.contains(&n);
        assert_eq!(unique_name("b.txt", t), "b.txt");
        assert_eq!(unique_name("a.txt", t), "a (2).txt");
        assert_eq!(unique_name("noext", t), "noext (1)");
    }

    #[test]
    fn types() {
        assert_eq!(FileType::of("IMG_001.JPG"), FileType::Image);
        assert_eq!(FileType::of("x.tar.gz"), FileType::Archive);
        assert_eq!(FileType::of("README"), FileType::Other);
        assert_eq!(FileType::Other.label("a.xyz"), "XYZ file");
    }
}
