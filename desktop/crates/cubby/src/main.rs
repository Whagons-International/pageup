//! Whagons Drive desktop app (Cubby): file explorer and local folder sync for macOS, Linux, and Windows.
#![recursion_limit = "512"]

mod api;
mod app;
mod auth;
mod config;
mod explorer;
mod service;
mod sync;
mod theme;
mod transfers;
mod util;

use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::Arc;

use gpui_kit::*;

actions!(cubby, [Quit]);

/// Icons used by the desktop app on top of the default GPUI Kit set.
mod icons {
    gpui_kit::assets::icon_assets!(
        pub CubbyIcons,
        [
            Cloud, CloudAlert, CloudUpload, House, Users, HardDrive, Folder, FolderOpen, FolderPlus, FolderUp,
            File, FileText, FileImage, FileVideoCamera, FileMusic, FileSpreadsheet, FileChartPie, FileArchive,
            FileCode, Upload, Download, PencilLine, Trash, RefreshCw, LayoutList, LayoutGrid, LogIn, LogOut,
            SearchX, X, ExternalLink, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, ChevronRight, ChevronDown,
            Search, CircleAlert, CircleCheck,
        ]
    );
}

struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if let Some(found) = icons::CubbyIcons.load(path)? {
            return Ok(Some(found));
        }
        gpui_kit::assets::Assets.load(path)
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut all = icons::CubbyIcons.list(path)?;
        all.extend(gpui_kit::assets::Assets.list(path)?);
        Ok(all)
    }
}

fn init_logging() -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_env("WHAGONS_DRIVE_LOG")
        .or_else(|_| EnvFilter::try_from_env("CUBBY_LOG"))
        .unwrap_or_else(|_| EnvFilter::new("cubby=info,whagons_drive=info,warn"));
    let dir = config::log_dir();
    if std::fs::create_dir_all(&dir).is_ok() {
        let appender = tracing_appender::rolling::daily(&dir, "whagons-drive.log");
        let (writer, guard) = tracing_appender::non_blocking(appender);
        tracing_subscriber::fmt().with_env_filter(filter).with_writer(writer).with_ansi(false).init();
        Some(guard)
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
        None
    }
}

fn build_api(cfg: &config::Config) -> Arc<api::Api> {
    let http = reqwest::Client::builder()
        .user_agent(util::user_agent())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .expect("http client");
    let tokens = auth::TokenSource::from_config(cfg, http.clone());
    Arc::new(api::Api::new(cfg.server_url.clone(), http, tokens))
}

fn headless_sign_in(cfg: &config::Config) -> i32 {
    let api = build_api(cfg);
    let result = util::rt().block_on(api.tokens.sign_in(|url| {
        println!("Open this address in a browser on this computer to sign in:\n\n  {url}\n");
        util::open_browser(&url);
    }));
    match result {
        Ok(()) => {
            println!("Signed in to {}.", cfg.app_name);
            0
        }
        Err(e) => {
            eprintln!("Sign-in didn't finish: {e:#}");
            1
        }
    }
}

fn print_help() {
    println!(
        "Whagons Drive Desktop ({version})

USAGE:
  whagons-drive [--profile NAME] [COMMAND]

COMMANDS:
  (no command)                                  Launch the desktop app and background folder sync
  --sign-in                                     Sign in via browser without opening the GUI
  --sign-out                                    Sign out and clear the saved session
  --sync                                        Run continuous two-way local folder sync (headless)
  --sync-once                                   Run one full sync pass for all linked folders and exit
  --add-folder PATH [--root ID] [--remote-path P]
                                                Link a local folder for two-way sync (default root: my-drive)
  --remove-folder PATH_OR_ID                    Unlink a local sync folder (keeps local files)
  --list-folders                                List linked local sync folders
  --install-service                             Start local folder sync automatically on login
  --uninstall-service                           Disable automatic login sync service
  --service-status                              Show whether the login sync service is installed
  --version                                     Print version
  --help                                        Show this help",
        version = env!("CARGO_PKG_VERSION")
    );
}

fn cmd_add_folder(cfg: &mut config::Config, args: &[String]) -> i32 {
    let mut local_path: Option<PathBuf> = None;
    let mut root = "my-drive".to_string();
    let mut remote_path = String::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    root = v.clone();
                } else {
                    eprintln!("--root requires a value");
                    return 2;
                }
            }
            "--remote-path" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    remote_path = v.clone();
                } else {
                    eprintln!("--remote-path requires a value");
                    return 2;
                }
            }
            v if !v.starts_with("--") && local_path.is_none() => {
                local_path = Some(PathBuf::from(v));
            }
            other => {
                eprintln!("Unknown argument: {other}");
                return 2;
            }
        }
        i += 1;
    }
    let path = local_path.unwrap_or_else(|| config::default_local_folder(if root == "my-drive" { "My Drive" } else { &root }));
    let added = cfg.add_sync_folder(config::SyncFolderConfig {
        id: String::new(),
        root,
        remote_path,
        local_path: path,
        enabled: true,
    });
    if let Err(e) = std::fs::create_dir_all(&added.local_path) {
        eprintln!("Could not create {}: {e}", added.local_path.display());
        return 1;
    }
    match cfg.save() {
        Ok(saved) => {
            println!(
                "Linked {} <-> {}{} (id: {}, config: {})",
                added.local_path.display(),
                added.root,
                if added.remote_path.is_empty() { String::new() } else { format!("/{}", added.remote_path) },
                added.id,
                saved.display()
            );
            0
        }
        Err(e) => {
            eprintln!("Could not save config: {e:#}");
            1
        }
    }
}

fn cmd_sync_once(cfg: &config::Config) -> i32 {
    if cfg.sync_folders.is_empty() {
        eprintln!("No local sync folders configured. Add one with: whagons-drive --add-folder ~/WhagonsDrive");
        return 2;
    }
    let api = build_api(cfg);
    let state_dir = config::sync_state_dir();
    let mut exit_code = 0;
    for folder in &cfg.sync_folders {
        if !folder.enabled {
            continue;
        }
        let state_path = state_dir.join(format!("{}.json", folder.id));
        match util::rt().block_on(sync::sync_folder_once(api.as_ref(), folder, &state_path)) {
            Ok(rep) => {
                println!(
                    "synced {} (up={} down={} del_remote={} del_local={} mv_remote={} mv_local={} mkdir_remote={} mkdir_local={} conflicts={})",
                    folder.local_path.display(),
                    rep.uploaded,
                    rep.downloaded,
                    rep.deleted_remote,
                    rep.deleted_local,
                    rep.moved_remote,
                    rep.moved_local,
                    rep.mkdir_remote,
                    rep.mkdir_local,
                    rep.conflicts
                );
            }
            Err(e) => {
                eprintln!("sync failed for {}: {}", folder.local_path.display(), e.message);
                exit_code = 1;
            }
        }
    }
    exit_code
}

fn main() {
    let mut raw_args: Vec<String> = std::env::args().skip(1).collect();
    if raw_args.len() >= 2 && raw_args[0] == "--profile" {
        let profile = raw_args.remove(1);
        raw_args.remove(0);
        config::set_profile(Some(profile));
    }

    let _log_guard = init_logging();
    let mut cfg = config::Config::load();
    tracing::info!("starting {} {} (server {:?})", cfg.app_name, env!("CARGO_PKG_VERSION"), cfg.server_url);

    // Handle CLI commands before initializing GPUI (works cleanly on headless servers and login agents).
    if let Some(cmd) = raw_args.first().map(String::as_str) {
        let code = match cmd {
            "--help" | "-h" => {
                print_help();
                0
            }
            "--version" | "-v" => {
                println!("{} {}", cfg.app_name, env!("CARGO_PKG_VERSION"));
                0
            }
            "--sign-in" => {
                let _ = util::rt();
                headless_sign_in(&cfg)
            }
            "--sign-out" => {
                let _ = util::rt();
                let http = reqwest::Client::new();
                util::rt().block_on(auth::TokenSource::from_config(&cfg, http).sign_out());
                println!("Signed out.");
                0
            }
            "--add-folder" => cmd_add_folder(&mut cfg, &raw_args[1..]),
            "--remove-folder" => match raw_args.get(1) {
                Some(target) => {
                    if cfg.remove_sync_folder(target) {
                        match cfg.save() {
                            Ok(_) => {
                                println!("Unlinked {target} (local files were kept).");
                                0
                            }
                            Err(e) => {
                                eprintln!("Could not save config: {e:#}");
                                1
                            }
                        }
                    } else {
                        eprintln!("No synced folder matching {target}");
                        1
                    }
                }
                None => {
                    eprintln!("Usage: whagons-drive --remove-folder <PATH_OR_ID>");
                    2
                }
            },
            "--list-folders" => {
                if cfg.sync_folders.is_empty() {
                    println!("No local sync folders configured.");
                } else {
                    for f in &cfg.sync_folders {
                        println!(
                            "{}\t{}\t{}{}\t{}",
                            f.id,
                            f.local_path.display(),
                            f.root,
                            if f.remote_path.is_empty() { String::new() } else { format!("/{}", f.remote_path) },
                            if f.enabled { "enabled" } else { "paused" }
                        );
                    }
                }
                0
            }
            "--sync-once" => {
                let _ = util::rt();
                cmd_sync_once(&cfg)
            }
            "--sync" => {
                let _ = util::rt();
                let api = build_api(&cfg);
                match util::rt().block_on(sync::run_daemon(api, cfg.sync_folders.clone())) {
                    Ok(()) => 0,
                    Err(e) => {
                        eprintln!("{e:#}");
                        1
                    }
                }
            }
            "--install-service" => match service::install() {
                Ok(p) => {
                    println!("Installed background login sync service: {}", p.display());
                    0
                }
                Err(e) => {
                    eprintln!("Could not install login service: {e:#}");
                    1
                }
            },
            "--uninstall-service" => match service::uninstall() {
                Ok(()) => {
                    println!("Removed background login sync service.");
                    0
                }
                Err(e) => {
                    eprintln!("Could not remove login service: {e:#}");
                    1
                }
            },
            "--service-status" => {
                println!(
                    "Login sync service: {}",
                    if service::is_installed() { "installed" } else { "not installed" }
                );
                0
            }
            other => {
                eprintln!("Unknown option: {other}\nRun with --help for usage.");
                2
            }
        };
        std::process::exit(code);
    }

    let _ = util::rt();
    let app_name = cfg.app_name.clone();
    gpui_kit::application().with_assets(Assets).run(move |cx| {
        gpui_kit::init(cx);
        theme::Palette::load().apply(cx);
        explorer::bind_keys(cx);
        cx.bind_keys([KeyBinding::new("secondary-q", Quit, None)]);
        cx.on_action(|_: &Quit, cx| cx.quit());

        let bounds = Bounds::centered(None, size(px(1180.), px(760.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            app_id: Some("whagons-drive".into()),
            titlebar: Some(TitlebarOptions { title: Some(app_name.clone().into()), ..Default::default() }),
            window_min_size: Some(size(px(720.), px(460.))),
            ..Default::default()
        };
        gpui_kit::open_window(options, cx, |window, cx| cx.new(|cx| app::CubbyApp::new(cfg, window, cx)))
            .expect("failed to open the Whagons Drive window");
        cx.activate(true);
    });
}
