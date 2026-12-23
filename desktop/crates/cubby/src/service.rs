//! Cross-platform background auto-start service installer for local folder sync:
//! - macOS: LaunchAgent (`~/Library/LaunchAgents/com.whagons.drive.sync.plist`)
//! - Linux: systemd user service (`~/.config/systemd/user/whagons-drive-sync.service`)
//! - Windows: Startup folder VBS launcher (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Whagons Drive Sync.vbs`)

use std::path::PathBuf;

use anyhow::{Context, Result};

use crate::config::active_profile;

fn service_label() -> String {
    match active_profile() {
        Some(p) => format!("whagons-drive-sync-{p}"),
        None => "whagons-drive-sync".into(),
    }
}

fn current_exe_and_args() -> Result<(PathBuf, Vec<String>)> {
    let exe = std::env::current_exe().context("locating whagons-drive executable")?;
    let mut args = Vec::new();
    if let Some(p) = active_profile() {
        args.push("--profile".into());
        args.push(p);
    }
    args.push("--sync".into());
    Ok((exe, args))
}

#[cfg(target_os = "macos")]
fn service_file_path() -> Result<PathBuf> {
    let home = dirs::home_dir().context("locating home directory")?;
    let id = match active_profile() {
        Some(p) => format!("com.whagons.drive.sync.{p}.plist"),
        None => "com.whagons.drive.sync.plist".into(),
    };
    Ok(home.join("Library/LaunchAgents").join(id))
}

#[cfg(target_os = "linux")]
fn service_file_path() -> Result<PathBuf> {
    let cfg = dirs::config_dir().context("locating config directory")?;
    Ok(cfg.join("systemd/user").join(format!("{}.service", service_label())))
}

#[cfg(target_os = "windows")]
fn service_file_path() -> Result<PathBuf> {
    let appdata = std::env::var_os("APPDATA").context("reading APPDATA")?;
    let name = match active_profile() {
        Some(p) => format!("Whagons Drive Sync ({p}).vbs"),
        None => "Whagons Drive Sync.vbs".into(),
    };
    Ok(PathBuf::from(appdata)
        .join(r"Microsoft\Windows\Start Menu\Programs\Startup")
        .join(name))
}

pub fn is_installed() -> bool {
    service_file_path().map(|p| p.exists()).unwrap_or(false)
}

pub fn install() -> Result<PathBuf> {
    let path = service_file_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let (exe, args) = current_exe_and_args()?;

    #[cfg(target_os = "macos")]
    {
        let label = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let mut prog_args = format!("    <string>{}</string>\n", xml_escape(&exe.to_string_lossy()));
        for a in &args {
            prog_args.push_str(&format!("    <string>{}</string>\n", xml_escape(a)));
        }
        let log_dir = crate::config::log_dir();
        let _ = std::fs::create_dir_all(&log_dir);
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{prog_args}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{stdout}</string>
  <key>StandardErrorPath</key>
  <string>{stderr}</string>
</dict>
</plist>
"#,
            stdout = xml_escape(&log_dir.join("sync-stdout.log").to_string_lossy()),
            stderr = xml_escape(&log_dir.join("sync-stderr.log").to_string_lossy()),
        );
        std::fs::write(&path, plist)?;
        let _ = std::process::Command::new("launchctl").args(["unload", &path.to_string_lossy()]).status();
        let _ = std::process::Command::new("launchctl").args(["load", "-w", &path.to_string_lossy()]).status();
    }

    #[cfg(target_os = "linux")]
    {
        let exec = std::iter::once(quote_systemd(&exe.to_string_lossy()))
            .chain(args.iter().map(|a| quote_systemd(a)))
            .collect::<Vec<_>>()
            .join(" ");
        let unit = format!(
            "[Unit]\nDescription=Whagons Drive local folder sync\nAfter=network-online.target\n\n\
             [Service]\nType=simple\nExecStart={exec}\nRestart=on-failure\nRestartSec=5\n\n\
             [Install]\nWantedBy=default.target\n"
        );
        std::fs::write(&path, unit)?;
        let unit_name = format!("{}.service", service_label());
        let _ = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).status();
        let _ = std::process::Command::new("systemctl")
            .args(["--user", "enable", "--now", &unit_name])
            .status();
    }

    #[cfg(target_os = "windows")]
    {
        let cmd = std::iter::once(format!("\"\"{}\"\"", exe.to_string_lossy().replace('"', "\"\"")))
            .chain(args.iter().map(|a| format!("\"\"{}\"\"", a.replace('"', "\"\""))))
            .collect::<Vec<_>>()
            .join(" ");
        // Run hidden (0) without blocking (False) on Windows login.
        let vbs = format!(
            "Set WshShell = CreateObject(\"WScript.Shell\")\r\nWshShell.Run \"{cmd}\", 0, False\r\n"
        );
        std::fs::write(&path, vbs)?;
    }

    Ok(path)
}

pub fn uninstall() -> Result<()> {
    let path = service_file_path()?;
    #[cfg(target_os = "macos")]
    {
        if path.exists() {
            let _ = std::process::Command::new("launchctl").args(["unload", "-w", &path.to_string_lossy()]).status();
        }
    }
    #[cfg(target_os = "linux")]
    {
        let unit_name = format!("{}.service", service_label());
        let _ = std::process::Command::new("systemctl")
            .args(["--user", "disable", "--now", &unit_name])
            .status();
    }
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).status();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(target_os = "linux")]
fn quote_systemd(s: &str) -> String {
    if s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.' | ':')) {
        s.to_string()
    } else {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    }
}
