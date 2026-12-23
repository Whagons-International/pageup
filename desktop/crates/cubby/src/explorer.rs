//! The file explorer: sidebar with places and a folder tree, path bar, toolbar, list/grid of files,
//! transfers panel and status bar.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use cubby_proto::{Entry, EntryKind, Me, check_name, file_name, join, parent};
use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::DialogFooter;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::progress::Progress as ProgressBar;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{
    ActiveTheme as _, Disableable as _, Icon, Selectable as _, Sizable as _, StyledExt as _, WindowExt as _,
    h_flex, v_flex,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::api::{Api, ApiError, ErrorKind, Progress};
use crate::config::{Config, SyncFolderConfig};
use crate::sync::{FolderStatus, FolderSyncState, SyncManager};
use crate::theme::Palette;
use crate::util::{FileType, downloads_dir, human_size, human_time, on_rt, unique_local_path, unique_name};

actions!(
    explorer,
    [
        OpenSelected,
        GoUp,
        GoBack,
        GoForward,
        DeleteSelected,
        RenameSelected,
        NewFolder,
        FocusSearch,
        SelectPrev,
        SelectNext,
        ExtendPrev,
        ExtendNext,
        SelectFirst,
        SelectLast,
        SelectAll,
        Refresh,
        UploadFiles,
        DownloadSelected,
        ClearSelection,
        ToggleView
    ]
);

type BoxedOp = std::pin::Pin<Box<dyn std::future::Future<Output = crate::api::Result<()>> + Send>>;
type MenuAction = Rc<dyn Fn(&mut Explorer, &mut Window, &mut Context<Explorer>)>;

const LIST: &str = "FileList";
const EXPLORER: &str = "Explorer";

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("enter", OpenSelected, Some(LIST)),
        KeyBinding::new("backspace", GoUp, Some(LIST)),
        KeyBinding::new("alt-up", GoUp, Some(EXPLORER)),
        KeyBinding::new("cmd-up", GoUp, Some(EXPLORER)),
        KeyBinding::new("alt-left", GoBack, Some(EXPLORER)),
        KeyBinding::new("cmd-[", GoBack, Some(EXPLORER)),
        KeyBinding::new("alt-right", GoForward, Some(EXPLORER)),
        KeyBinding::new("cmd-]", GoForward, Some(EXPLORER)),
        KeyBinding::new("delete", DeleteSelected, Some(LIST)),
        KeyBinding::new("f2", RenameSelected, Some(LIST)),
        KeyBinding::new("secondary-n", NewFolder, Some(EXPLORER)),
        KeyBinding::new("secondary-shift-n", NewFolder, Some(EXPLORER)),
        KeyBinding::new("secondary-f", FocusSearch, Some(EXPLORER)),
        KeyBinding::new("up", SelectPrev, Some(LIST)),
        KeyBinding::new("down", SelectNext, Some(LIST)),
        KeyBinding::new("left", SelectPrev, Some(LIST)),
        KeyBinding::new("right", SelectNext, Some(LIST)),
        KeyBinding::new("shift-up", ExtendPrev, Some(LIST)),
        KeyBinding::new("shift-down", ExtendNext, Some(LIST)),
        KeyBinding::new("home", SelectFirst, Some(LIST)),
        KeyBinding::new("end", SelectLast, Some(LIST)),
        KeyBinding::new("secondary-a", SelectAll, Some(LIST)),
        KeyBinding::new("escape", ClearSelection, Some(LIST)),
        KeyBinding::new("f5", Refresh, Some(EXPLORER)),
        KeyBinding::new("secondary-r", Refresh, Some(EXPLORER)),
        KeyBinding::new("secondary-u", UploadFiles, Some(EXPLORER)),
        KeyBinding::new("secondary-d", DownloadSelected, Some(EXPLORER)),
        KeyBinding::new("secondary-g", ToggleView, Some(EXPLORER)),
    ]);
}

const ROW_H: f32 = 36.;
const TREE_ROW_H: f32 = 30.;
const COL_SIZE: f32 = 96.;
const COL_MODIFIED: f32 = 150.;
const COL_KIND: f32 = 130.;
const TILE_W: f32 = 120.;
const TILE_H: f32 = 116.;
const MAX_OPEN_AT_ONCE: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Loc {
    pub root: String,
    pub path: String,
}

pub enum ExplorerEvent {
    SignedOut,
    SessionExpired,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SortKey {
    Name,
    Size,
    Modified,
    Kind,
}

enum LoadState {
    Loading,
    Ready,
    Error(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TransferKind {
    Upload,
    Download,
    Open,
}

enum TransferState {
    Running,
    Done,
    Failed(String),
    Cancelled,
}

struct Transfer {
    id: u64,
    kind: TransferKind,
    name: String,
    progress: Arc<Progress>,
    state: TransferState,
}

enum DialogKind {
    NewFolder,
    Rename(String),
}

pub struct Explorer {
    api: Arc<Api>,
    me: Me,
    cfg: Config,
    sync: SyncManager,
    sync_statuses: Vec<FolderStatus>,
    service_installed: bool,
    loc: Loc,
    entries: Vec<Entry>,
    /// Indices into `entries`, filtered and sorted.
    view: Vec<usize>,
    load_state: LoadState,
    load_seq: u64,
    selected: HashSet<String>,
    cursor: Option<String>,
    anchor: Option<String>,
    sort: SortKey,
    sort_asc: bool,
    grid: bool,
    back: Vec<Loc>,
    forward: Vec<Loc>,
    /// Child folder names per folder, filled lazily for the sidebar tree.
    tree: HashMap<Loc, Vec<String>>,
    expanded: HashSet<Loc>,
    search: Entity<InputState>,
    filter: String,
    list_focus: FocusHandle,
    scroll: UniformListScrollHandle,
    grid_scroll: ScrollHandle,
    transfers: Vec<Transfer>,
    next_transfer: u64,
    show_transfers: bool,
    ticking: bool,
    /// Position of the last mouse-down handled by a row, so the background handler can tell
    /// "clicked on empty space" from "clicked on a row".
    row_press: Option<Point<Pixels>>,
    dialog: Option<(DialogKind, Entity<InputState>)>,
    sem: Arc<tokio::sync::Semaphore>,
    _subs: Vec<Subscription>,
}

impl EventEmitter<ExplorerEvent> for Explorer {}

impl Focusable for Explorer {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.list_focus.clone()
    }
}

fn friendly_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b))
}

impl Explorer {
    pub fn new(api: Arc<Api>, me: Me, cfg: Config, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search this folder"));
        let sub = cx.subscribe_in(&search, window, |this, input, ev: &InputEvent, window, cx| match ev {
            InputEvent::Change => {
                this.filter = input.read(cx).value().trim().to_lowercase();
                this.recompute_view();
                cx.notify();
            }
            InputEvent::PressEnter { .. } => {
                if this.cursor.is_none()
                    && let Some(&i) = this.view.first()
                {
                    let name = this.entries[i].name.clone();
                    this.select_only(&name);
                }
                this.list_focus.focus(window, cx);
                cx.notify();
            }
            _ => {}
        });
        let root = me.roots.first().map(|r| r.id.clone()).unwrap_or_default();
        let sync = SyncManager::start(api.clone(), cfg.sync_folders.clone());
        let sync_statuses = sync.statuses();
        let service_installed = crate::service::is_installed();
        let mut this = Self {
            api,
            me,
            cfg,
            sync,
            sync_statuses,
            service_installed,
            loc: Loc { root, path: String::new() },
            entries: Vec::new(),
            view: Vec::new(),
            load_state: LoadState::Loading,
            load_seq: 0,
            selected: HashSet::new(),
            cursor: None,
            anchor: None,
            sort: SortKey::Name,
            sort_asc: true,
            grid: false,
            back: Vec::new(),
            forward: Vec::new(),
            tree: HashMap::new(),
            expanded: HashSet::new(),
            search,
            filter: String::new(),
            list_focus: cx.focus_handle(),
            scroll: UniformListScrollHandle::new(),
            grid_scroll: ScrollHandle::new(),
            transfers: Vec::new(),
            next_transfer: 1,
            show_transfers: false,
            ticking: false,
            row_press: None,
            dialog: None,
            sem: Arc::new(tokio::sync::Semaphore::new(3)),
            _subs: vec![sub],
        };
        // Show every place's top-level folders in the sidebar right away.
        let roots: Vec<Loc> =
            this.me.roots.iter().map(|r| Loc { root: r.id.clone(), path: String::new() }).collect();
        for l in roots {
            this.expanded.insert(l.clone());
            this.fetch_tree(l, cx);
        }
        this.load(cx);
        // Poll sync status for live sidebar & status-bar feedback.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let keep = this.update(cx, |this, cx| {
                    let latest = this.sync.statuses();
                    let changed = latest.len() != this.sync_statuses.len()
                        || latest.iter().zip(this.sync_statuses.iter()).any(|(a, b)| {
                            a.state != b.state || a.last_sync != b.last_sync || a.synced_files != b.synced_files
                        });
                    if changed {
                        let finished_sync = latest.iter().zip(this.sync_statuses.iter()).any(|(a, b)| {
                            matches!(b.state, FolderSyncState::Syncing { .. })
                                && matches!(a.state, FolderSyncState::Idle)
                                && a.last_sync != b.last_sync
                        });
                        this.sync_statuses = latest;
                        if finished_sync {
                            this.load(cx);
                        }
                        cx.notify();
                    }
                });
                if keep.is_err() {
                    break;
                }
            }
        })
        .detach();
        this
    }

    pub fn focus_list(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.list_focus.focus(window, cx);
    }

    fn root_name(&self, id: &str) -> String {
        self.me.roots.iter().find(|r| r.id == id).map(|r| r.name.clone()).unwrap_or_else(|| id.to_string())
    }

    fn root_icon(&self, id: &str) -> IconName {
        let idx = self.me.roots.iter().position(|r| r.id == id).unwrap_or(0);
        let name = self.root_name(id).to_lowercase();
        if idx == 0 {
            IconName::House
        } else if name.contains("family") || name.contains("shared") {
            IconName::Users
        } else {
            IconName::HardDrive
        }
    }

    // ---------- loading & navigation ----------

    fn load(&mut self, cx: &mut Context<Self>) {
        self.load_seq += 1;
        let seq = self.load_seq;
        let loc = self.loc.clone();
        if !matches!(self.load_state, LoadState::Ready) || self.entries.is_empty() {
            self.load_state = LoadState::Loading;
        }
        cx.notify();
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let (root, path) = (loc.root.clone(), loc.path.clone());
            let result = on_rt(async move { api.list(&root, &path).await }).await;
            let _ = this.update(cx, |this, cx| {
                if this.load_seq != seq {
                    return;
                }
                match result {
                    Ok(entries) => {
                        let mut folders: Vec<String> = entries
                            .iter()
                            .filter(|e| e.kind == EntryKind::Folder)
                            .map(|e| e.name.clone())
                            .collect();
                        folders.sort_by(|a, b| friendly_cmp(a, b));
                        this.tree.insert(loc.clone(), folders);
                        this.entries = entries;
                        this.load_state = LoadState::Ready;
                        let names: HashSet<&str> = this.entries.iter().map(|e| e.name.as_str()).collect();
                        this.selected.retain(|n| names.contains(n.as_str()));
                        if this.cursor.as_deref().is_some_and(|c| !names.contains(c)) {
                            this.cursor = None;
                        }
                        this.recompute_view();
                    }
                    Err(e) => this.handle_error(e, true, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn handle_error(&mut self, e: ApiError, for_listing: bool, cx: &mut Context<Self>) {
        if e.kind == ErrorKind::SignIn {
            cx.emit(ExplorerEvent::SessionExpired);
            return;
        }
        if for_listing {
            self.entries.clear();
            self.view.clear();
            self.load_state = LoadState::Error(match e.kind {
                ErrorKind::NotFound => "This folder isn't there anymore. It may have been moved or deleted.".into(),
                _ => e.message,
            });
        }
    }

    fn notify_error(&mut self, e: ApiError, what: &str, window: &mut Window, cx: &mut Context<Self>) {
        if e.kind == ErrorKind::SignIn {
            cx.emit(ExplorerEvent::SessionExpired);
            return;
        }
        if e.kind == ErrorKind::Cancelled {
            return;
        }
        window.push_notification(Notification::error(e.message).title(what.to_string()), cx);
    }

    fn fetch_tree(&mut self, loc: Loc, cx: &mut Context<Self>) {
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let (root, path) = (loc.root.clone(), loc.path.clone());
            let result = on_rt(async move { api.list(&root, &path).await }).await;
            let _ = this.update(cx, |this, cx| {
                if let Ok(entries) = result {
                    let mut folders: Vec<String> =
                        entries.into_iter().filter(|e| e.kind == EntryKind::Folder).map(|e| e.name).collect();
                    folders.sort_by(|a, b| friendly_cmp(a, b));
                    this.tree.insert(loc, folders);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn navigate(&mut self, loc: Loc, window: &mut Window, cx: &mut Context<Self>) {
        if loc == self.loc {
            self.load(cx);
            return;
        }
        let old = std::mem::replace(&mut self.loc, loc);
        self.back.push(old);
        self.forward.clear();
        self.after_move(window, cx);
    }

    fn after_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Reveal the folder in the sidebar tree.
        let mut p = self.loc.path.clone();
        loop {
            let ancestor = Loc { root: self.loc.root.clone(), path: p.clone() };
            if ancestor != self.loc {
                self.expanded.insert(ancestor);
            }
            if p.is_empty() {
                break;
            }
            p = parent(&p).to_string();
        }
        self.expanded.insert(Loc { root: self.loc.root.clone(), path: String::new() });
        self.entries.clear();
        self.view.clear();
        self.selected.clear();
        self.cursor = None;
        self.anchor = None;
        self.load_state = LoadState::Loading;
        if !self.filter.is_empty() {
            self.filter.clear();
            self.search.update(cx, |s, cx| s.set_value("", window, cx));
        }
        self.scroll.scroll_to_item(0, ScrollStrategy::Top);
        self.load(cx);
    }

    fn go_up(&mut self, _: &GoUp, window: &mut Window, cx: &mut Context<Self>) {
        if self.loc.path.is_empty() {
            return;
        }
        let child = file_name(&self.loc.path).to_string();
        let up = Loc { root: self.loc.root.clone(), path: parent(&self.loc.path).to_string() };
        self.navigate(up, window, cx);
        // Keep the folder we came from selected, like a normal file manager.
        self.selected.insert(child.clone());
        self.cursor = Some(child.clone());
        self.anchor = Some(child);
    }

    fn go_back(&mut self, _: &GoBack, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(prev) = self.back.pop() {
            let cur = std::mem::replace(&mut self.loc, prev);
            self.forward.push(cur);
            self.after_move(window, cx);
        }
    }

    fn go_forward(&mut self, _: &GoForward, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(next) = self.forward.pop() {
            let cur = std::mem::replace(&mut self.loc, next);
            self.back.push(cur);
            self.after_move(window, cx);
        }
    }

    fn refresh(&mut self, _: &Refresh, _: &mut Window, cx: &mut Context<Self>) {
        self.load(cx);
        let l = self.loc.clone();
        self.fetch_tree(l, cx);
    }

    // ---------- view model ----------

    fn recompute_view(&mut self) {
        let f = &self.filter;
        let mut v: Vec<usize> = (0..self.entries.len())
            .filter(|&i| f.is_empty() || self.entries[i].name.to_lowercase().contains(f.as_str()))
            .collect();
        let (key, asc) = (self.sort, self.sort_asc);
        let e = &self.entries;
        v.sort_by(|&a, &b| {
            let (a, b) = (&e[a], &e[b]);
            // Folders always first.
            let folders = (b.kind == EntryKind::Folder).cmp(&(a.kind == EntryKind::Folder));
            if folders != std::cmp::Ordering::Equal {
                return folders;
            }
            let ord = match key {
                SortKey::Name => friendly_cmp(&a.name, &b.name),
                SortKey::Size => a.size.cmp(&b.size).then_with(|| friendly_cmp(&a.name, &b.name)),
                SortKey::Modified => a.modified.cmp(&b.modified).then_with(|| friendly_cmp(&a.name, &b.name)),
                SortKey::Kind => FileType::of(&a.name)
                    .label(&a.name)
                    .cmp(&FileType::of(&b.name).label(&b.name))
                    .then_with(|| friendly_cmp(&a.name, &b.name)),
            };
            if asc { ord } else { ord.reverse() }
        });
        self.view = v;
    }

    fn set_sort(&mut self, key: SortKey, cx: &mut Context<Self>) {
        if self.sort == key {
            self.sort_asc = !self.sort_asc;
        } else {
            self.sort = key;
            self.sort_asc = key == SortKey::Name || key == SortKey::Kind;
        }
        self.recompute_view();
        cx.notify();
    }

    fn entry_at(&self, view_ix: usize) -> &Entry {
        &self.entries[self.view[view_ix]]
    }

    fn view_index_of(&self, name: &str) -> Option<usize> {
        self.view.iter().position(|&i| self.entries[i].name == name)
    }

    /// Selected entries in display order.
    fn selection(&self) -> Vec<Entry> {
        self.view
            .iter()
            .map(|&i| &self.entries[i])
            .filter(|e| self.selected.contains(&e.name))
            .cloned()
            .collect()
    }

    fn select_only(&mut self, name: &str) {
        self.selected.clear();
        self.selected.insert(name.to_string());
        self.cursor = Some(name.to_string());
        self.anchor = Some(name.to_string());
    }

    fn select_range_to(&mut self, name: &str) {
        let anchor = self.anchor.clone().unwrap_or_else(|| name.to_string());
        let (Some(a), Some(b)) = (self.view_index_of(&anchor), self.view_index_of(name)) else {
            self.select_only(name);
            return;
        };
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        self.selected = (lo..=hi).map(|i| self.entry_at(i).name.clone()).collect();
        self.cursor = Some(name.to_string());
    }

    fn click_entry(&mut self, name: &str, mods: Modifiers, click_count: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.list_focus.focus(window, cx);
        if mods.shift {
            self.select_range_to(name);
        } else if mods.control || mods.platform {
            if !self.selected.remove(name) {
                self.selected.insert(name.to_string());
            }
            self.cursor = Some(name.to_string());
            self.anchor = Some(name.to_string());
        } else if click_count >= 2 {
            self.select_only(name);
            self.open_selected(&OpenSelected, window, cx);
            return;
        } else {
            self.select_only(name);
        }
        cx.notify();
    }

    fn move_cursor(&mut self, delta: isize, extend: bool, cx: &mut Context<Self>) {
        if self.view.is_empty() {
            return;
        }
        let cur = self.cursor.as_deref().and_then(|c| self.view_index_of(c));
        let next = match cur {
            None => {
                if delta >= 0 {
                    0
                } else {
                    self.view.len() - 1
                }
            }
            Some(i) => (i as isize + delta).clamp(0, self.view.len() as isize - 1) as usize,
        };
        let name = self.entry_at(next).name.clone();
        if extend {
            if self.anchor.is_none() {
                self.anchor = cur.map(|i| self.entry_at(i).name.clone());
            }
            self.select_range_to(&name);
        } else {
            self.select_only(&name);
        }
        self.reveal(next);
        cx.notify();
    }

    fn reveal(&mut self, ix: usize) {
        if self.grid {
            // The grid is a plain scroll view; let GPUI bring the tile into view on the next frame.
            self.grid_scroll.scroll_to_item(ix);
        } else {
            self.scroll.scroll_to_item(ix, ScrollStrategy::Nearest);
        }
    }

    fn select_prev(&mut self, _: &SelectPrev, _: &mut Window, cx: &mut Context<Self>) {
        self.move_cursor(-1, false, cx);
    }
    fn select_next(&mut self, _: &SelectNext, _: &mut Window, cx: &mut Context<Self>) {
        self.move_cursor(1, false, cx);
    }
    fn extend_prev(&mut self, _: &ExtendPrev, _: &mut Window, cx: &mut Context<Self>) {
        self.move_cursor(-1, true, cx);
    }
    fn extend_next(&mut self, _: &ExtendNext, _: &mut Window, cx: &mut Context<Self>) {
        self.move_cursor(1, true, cx);
    }
    fn select_first(&mut self, _: &SelectFirst, _: &mut Window, cx: &mut Context<Self>) {
        self.cursor = None;
        self.move_cursor(1, false, cx);
    }
    fn select_last(&mut self, _: &SelectLast, _: &mut Window, cx: &mut Context<Self>) {
        self.cursor = None;
        self.move_cursor(-1, false, cx);
    }
    fn select_all(&mut self, _: &SelectAll, _: &mut Window, cx: &mut Context<Self>) {
        self.selected = self.view.iter().map(|&i| self.entries[i].name.clone()).collect();
        cx.notify();
    }
    fn clear_selection(&mut self, _: &ClearSelection, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected.is_empty() && !self.filter.is_empty() {
            self.search.update(cx, |s, cx| s.set_value("", window, cx));
            self.filter.clear();
            self.recompute_view();
        }
        self.selected.clear();
        self.anchor = None;
        cx.notify();
    }
    fn focus_search(&mut self, _: &FocusSearch, window: &mut Window, cx: &mut Context<Self>) {
        self.search.update(cx, |s, cx| {
            s.focus(window, cx);
            s.select_all(window, cx);
        });
    }
    fn toggle_view(&mut self, _: &ToggleView, _: &mut Window, cx: &mut Context<Self>) {
        self.grid = !self.grid;
        cx.notify();
    }

    // ---------- actions ----------

    fn open_selected(&mut self, _: &OpenSelected, window: &mut Window, cx: &mut Context<Self>) {
        let sel = self.selection();
        if let Some(folder) = sel.iter().find(|e| e.kind == EntryKind::Folder)
            && sel.len() == 1
        {
            let loc = Loc { root: self.loc.root.clone(), path: join(&self.loc.path, &folder.name) };
            self.navigate(loc, window, cx);
            return;
        }
        let files: Vec<Entry> = sel.into_iter().filter(|e| e.kind == EntryKind::File).take(MAX_OPEN_AT_ONCE).collect();
        for f in files {
            self.open_file(f, window, cx);
        }
    }

    /// Downloads a file into the cache and opens it with the default app.
    fn open_file(&mut self, entry: Entry, window: &mut Window, cx: &mut Context<Self>) {
        let remote = join(&self.loc.path, &entry.name);
        let mut dest = crate::config::cache_dir().join("open").join(&self.loc.root);
        for seg in remote.split('/') {
            dest.push(seg);
        }
        let job_dest = dest.clone();
        let (api, root) = (self.api.clone(), self.loc.root.clone());
        self.start_transfer(TransferKind::Open, entry.name.clone(), window, cx, move |progress| async move {
            crate::transfers::download(api, root, remote, EntryKind::File, entry.size, job_dest, progress).await
        }, move |_, _, cx| {
            cx.open_with_system(&dest);
        });
    }

    fn download_selected(&mut self, _: &DownloadSelected, window: &mut Window, cx: &mut Context<Self>) {
        let sel = self.selection();
        if sel.is_empty() {
            window.push_notification(Notification::info("Select the files you want to download first."), cx);
            return;
        }
        let dir = downloads_dir();
        for e in sel {
            let dest = unique_local_path(&dir, &e.name);
            let remote = join(&self.loc.path, &e.name);
            let (api, root) = (self.api.clone(), self.loc.root.clone());
            let shown = dest.clone();
            let job_dest = dest.clone();
            self.start_transfer(TransferKind::Download, e.name.clone(), window, cx, move |progress| async move {
                crate::transfers::download(api, root, remote, e.kind, e.size, job_dest, progress).await
            }, move |_, window, cx| {
                let name = shown.file_name().unwrap_or_default().to_string_lossy().into_owned();
                let folder = shown.parent().map(|p| p.to_path_buf()).unwrap_or_default();
                window.push_notification(
                    Notification::success(format!("Saved \u{201c}{name}\u{201d} to your Downloads folder."))
                        .action(move |_, _, _| {
                            let folder = folder.clone();
                            Button::new("show-downloads")
                                .label("Show")
                                .small()
                                .on_click(move |_, _, cx| cx.open_with_system(&folder))
                        }),
                    cx,
                );
            });
        }
    }

    fn upload_files(&mut self, _: &UploadFiles, window: &mut Window, cx: &mut Context<Self>) {
        self.pick_and_upload(false, window, cx);
    }

    fn pick_and_upload(&mut self, folders: bool, window: &mut Window, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: !folders,
            directories: folders,
            multiple: true,
            prompt: Some(if folders { "Upload folder" } else { "Upload" }.into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            match rx.await {
                Ok(Ok(Some(paths))) if !paths.is_empty() => {
                    let _ = this.update_in(cx, |this, window, cx| this.upload_paths(paths, window, cx));
                }
                Ok(Err(e)) => tracing::warn!("file picker failed: {e:#}"),
                _ => {}
            }
        })
        .detach();
    }

    pub fn upload_paths(&mut self, paths: Vec<PathBuf>, window: &mut Window, cx: &mut Context<Self>) {
        let dest = self.loc.clone();
        let mut taken: HashSet<String> = self.entries.iter().map(|e| e.name.clone()).collect();
        for local in paths {
            let Some(name) = local.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
            if check_name(&name).is_err() {
                continue;
            }
            // Never overwrite: "photo.jpg" becomes "photo (1).jpg" if the name is taken.
            let name = unique_name(&name, |n| taken.contains(n));
            taken.insert(name.clone());
            let remote = join(&dest.path, &name);
            let (api, root) = (self.api.clone(), dest.root.clone());
            let dest_loc = dest.clone();
            self.start_transfer(TransferKind::Upload, name, window, cx, move |progress| async move {
                crate::transfers::upload(api, local, root, remote, progress).await
            }, move |this, _, cx| {
                if this.loc == dest_loc {
                    this.load(cx);
                }
                this.fetch_tree(dest_loc.clone(), cx);
            });
        }
        self.show_transfers = true;
    }

    /// Runs a transfer job on the network runtime and tracks it in the transfers panel.
    fn start_transfer<F, Fut>(
        &mut self,
        kind: TransferKind,
        name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
        job: F,
        on_done: impl FnOnce(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) where
        F: FnOnce(Arc<Progress>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = crate::api::Result<usize>> + Send + 'static,
    {
        let id = self.next_transfer;
        self.next_transfer += 1;
        let progress = Arc::new(Progress::default());
        self.transfers.push(Transfer {
            id,
            kind,
            name: name.clone(),
            progress: progress.clone(),
            state: TransferState::Running,
        });
        self.ensure_ticker(cx);
        let sem = self.sem.clone();
        cx.spawn_in(window, async move |this, cx| {
            let result = on_rt(async move {
                let _permit = sem.acquire_owned().await;
                job(progress).await
            })
            .await;
            let _ = this.update_in(cx, |this, window, cx| {
                let what = match kind {
                    TransferKind::Upload => format!("Couldn't upload \u{201c}{name}\u{201d}"),
                    TransferKind::Download => format!("Couldn't download \u{201c}{name}\u{201d}"),
                    TransferKind::Open => format!("Couldn't open \u{201c}{name}\u{201d}"),
                };
                let state = match result {
                    Ok(_) => TransferState::Done,
                    Err(e) if e.kind == ErrorKind::Cancelled => TransferState::Cancelled,
                    Err(e) => {
                        let msg = e.message.clone();
                        this.notify_error(e, &what, window, cx);
                        TransferState::Failed(msg)
                    }
                };
                let ok = matches!(state, TransferState::Done);
                if let Some(t) = this.transfers.iter_mut().find(|t| t.id == id) {
                    t.state = state;
                }
                if ok {
                    on_done(this, window, cx);
                }
                // Opening a file is quick: don't leave it in the panel.
                if ok && kind == TransferKind::Open {
                    this.transfers.retain(|t| t.id != id);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn ensure_ticker(&mut self, cx: &mut Context<Self>) {
        if self.ticking {
            return;
        }
        self.ticking = true;
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(200)).await;
                let keep = this
                    .update(cx, |this, cx| {
                        cx.notify();
                        let running = this.transfers.iter().any(|t| matches!(t.state, TransferState::Running));
                        if !running {
                            this.ticking = false;
                        }
                        running
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
        .detach();
    }

    fn new_folder(&mut self, _: &NewFolder, window: &mut Window, cx: &mut Context<Self>) {
        let taken: HashSet<String> = self.entries.iter().map(|e| e.name.clone()).collect();
        let name = unique_name("New folder", |n| taken.contains(n));
        self.open_name_dialog(DialogKind::NewFolder, name, window, cx);
    }

    fn rename_selected(&mut self, _: &RenameSelected, window: &mut Window, cx: &mut Context<Self>) {
        let sel = self.selection();
        if sel.len() != 1 {
            return;
        }
        let name = sel[0].name.clone();
        self.open_name_dialog(DialogKind::Rename(name.clone()), name, window, cx);
    }

    fn open_name_dialog(&mut self, kind: DialogKind, value: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(value.clone()));
        // Select the name without its extension, like file managers do.
        let stem_len = match (&kind, value.rfind('.')) {
            (DialogKind::Rename(_), Some(dot)) if dot > 0 => dot,
            _ => value.len(),
        };
        input.update(cx, |s, cx| {
            s.focus(window, cx);
            s.set_selected_range(0..stem_len, cx);
        });
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.submit_dialog(window, cx);
            }
        });
        self._subs.push(sub);
        let (title, ok, icon) = match &kind {
            DialogKind::NewFolder => ("New folder", "Create", IconName::FolderPlus),
            DialogKind::Rename(_) => ("Rename", "Rename", IconName::PencilLine),
        };
        let view = cx.entity().downgrade();
        let dialog_input = input.clone();
        self.dialog = Some((kind, input));
        window.open_dialog(cx, move |dialog, _, cx| {
            let view_ok = view.clone();
            dialog
                .title(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .child(Icon::new(icon).text_color(cx.theme().primary))
                        .child(title),
                )
                .w(px(420.))
                .child(v_flex().gap_2().child(Input::new(&dialog_input)))
                .footer(
                    DialogFooter::new()
                        .child(Button::new("dlg-cancel").label("Cancel").on_click(|_, window, cx| {
                            window.close_dialog(cx);
                        }))
                        .child(Button::new("dlg-ok").primary().label(ok).on_click(move |_, window, cx| {
                            let _ = view_ok.update(cx, |this, cx| this.submit_dialog(window, cx));
                        })),
                )
                .on_close({
                    let view = view.clone();
                    move |_, _, cx| {
                        let _ = view.update(cx, |this, _| this.dialog = None);
                    }
                })
        });
    }

    fn submit_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((kind, input)) = self.dialog.as_ref() else { return };
        let name = input.read(cx).value().trim().to_string();
        if let Err(e) = check_name(&name) {
            let msg = match e {
                cubby_proto::PathError::Empty => "Please type a name.".to_string(),
                _ => "That name can't be used. Names can't contain / or \\.".to_string(),
            };
            window.push_notification(Notification::warning(msg), cx);
            return;
        }
        let (root, dir) = (self.loc.root.clone(), self.loc.path.clone());
        let api = self.api.clone();
        let (what, fut): (&str, BoxedOp) =
            match kind {
                DialogKind::NewFolder => {
                    let path = join(&dir, &name);
                    ("Couldn't create the folder", Box::pin(async move { api.mkdir(&root, &path).await }))
                }
                DialogKind::Rename(old) => {
                    if *old == name {
                        window.close_dialog(cx);
                        return;
                    }
                    let (from, to) = (join(&dir, old), join(&dir, &name));
                    ("Couldn't rename", Box::pin(async move { api.rename(&root, &from, &to).await }))
                }
            };
        let is_rename = matches!(kind, DialogKind::Rename(_));
        window.close_dialog(cx);
        self.dialog = None;
        let what = what.to_string();
        cx.spawn_in(window, async move |this, cx| {
            let result = on_rt(fut).await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(()) => {
                        this.select_only(&name);
                        if let Some(ix) = this.view_index_of(&name) {
                            this.reveal(ix);
                        }
                        this.load(cx);
                        let l = this.loc.clone();
                        this.fetch_tree(l, cx);
                        let _ = is_rename;
                    }
                    Err(e) => this.notify_error(e, &what, window, cx),
                }
                this.list_focus.focus(window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn delete_selected(&mut self, _: &DeleteSelected, window: &mut Window, cx: &mut Context<Self>) {
        let sel = self.selection();
        if sel.is_empty() {
            return;
        }
        let title = if sel.len() == 1 {
            format!("Delete \u{201c}{}\u{201d}?", sel[0].name)
        } else {
            format!("Delete {} items?", sel.len())
        };
        let has_folder = sel.iter().any(|e| e.kind == EntryKind::Folder);
        let shared = self.me.roots.iter().position(|r| r.id == self.loc.root).unwrap_or(0) > 0;
        let mut desc = String::new();
        if has_folder {
            desc.push_str("Everything inside will be deleted too. ");
        }
        if shared {
            desc.push_str("Everyone who shares this place will lose it. ");
        }
        desc.push_str("This can't be undone.");
        let names: Vec<String> = sel.into_iter().map(|e| e.name).collect();
        let view = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |alert, _, cx| {
            let view = view.clone();
            let names = names.clone();
            alert
                .icon(Icon::new(IconName::Trash).text_color(cx.theme().danger))
                .title(title.clone())
                .description(desc.clone())
                .ok_text("Delete")
                .ok_variant(ButtonVariant::Danger)
                .cancel_text("Cancel")
                .show_cancel(true)
                .on_ok(move |_, window, cx| {
                    let names = names.clone();
                    let _ = view.update(cx, |this, cx| this.delete_now(names, window, cx));
                    true
                })
        });
    }

    fn delete_now(&mut self, names: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        let (api, root) = (self.api.clone(), self.loc.root.clone());
        let paths: Vec<String> = names.iter().map(|n| join(&self.loc.path, n)).collect();
        // Optimistically hide them.
        let gone: HashSet<&String> = names.iter().collect();
        self.entries.retain(|e| !gone.contains(&e.name));
        self.selected.clear();
        self.recompute_view();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = on_rt(async move { api.delete(&root, paths).await }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if let Err(e) = result {
                    this.notify_error(e, "Couldn't delete", window, cx);
                }
                this.load(cx);
                let l = this.loc.clone();
                this.fetch_tree(l, cx);
                this.list_focus.focus(window, cx);
            });
        })
        .detach();
    }

    fn sign_out(&mut self, cx: &mut Context<Self>) {
        self.sync.shutdown();
        let tokens = self.api.tokens.clone();
        cx.spawn(async move |this, cx| {
            on_rt(async move { tokens.sign_out().await }).await;
            let _ = this.update(cx, |_, cx| cx.emit(ExplorerEvent::SignedOut));
        })
        .detach();
    }

    fn link_local_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let root = self.loc.root.clone();
        let remote_path = self.loc.path.clone();
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose a local folder to sync with Whagons Drive".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = rx.await
                && let Some(local_path) = paths.into_iter().next()
            {
                let _ = this.update_in(cx, |this, window, cx| {
                    let added = this.cfg.add_sync_folder(SyncFolderConfig {
                        id: String::new(),
                        root,
                        remote_path,
                        local_path,
                        enabled: true,
                    });
                    match this.cfg.save() {
                        Ok(_) => {
                            this.sync.reload(this.cfg.sync_folders.clone());
                            this.sync_statuses = this.sync.statuses();
                            window.push_notification(
                                Notification::success(format!(
                                    "Syncing {} with Whagons Drive",
                                    added.local_path.display()
                                )),
                                cx,
                            );
                        }
                        Err(e) => {
                            window.push_notification(
                                Notification::error(format!("Could not save sync folder: {e}")),
                                cx,
                            );
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn toggle_sync_folder(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(f) = self.cfg.sync_folders.iter_mut().find(|f| f.id == id) {
            f.enabled = !f.enabled;
            let enabled = f.enabled;
            if let Err(e) = self.cfg.save() {
                window.push_notification(Notification::error(format!("Could not save config: {e}")), cx);
                return;
            }
            self.sync.reload(self.cfg.sync_folders.clone());
            self.sync_statuses = self.sync.statuses();
            window.push_notification(
                Notification::info(if enabled { "Resumed folder sync" } else { "Paused folder sync" }),
                cx,
            );
            cx.notify();
        }
    }

    fn unlink_sync_folder(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.cfg.remove_sync_folder(&id) {
            if let Err(e) = self.cfg.save() {
                window.push_notification(Notification::error(format!("Could not save config: {e}")), cx);
                return;
            }
            self.sync.reload(self.cfg.sync_folders.clone());
            self.sync_statuses = self.sync.statuses();
            window.push_notification(Notification::info("Stopped syncing folder (local files were kept)"), cx);
            cx.notify();
        }
    }

    fn toggle_login_service(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let res = if self.service_installed {
            crate::service::uninstall().map(|()| false)
        } else {
            crate::service::install().map(|_| true)
        };
        match res {
            Ok(installed) => {
                self.service_installed = installed;
                window.push_notification(
                    Notification::success(if installed {
                        "Background sync will now start automatically at login"
                    } else {
                        "Disabled automatic background sync at login"
                    }),
                    cx,
                );
            }
            Err(e) => {
                window.push_notification(Notification::error(format!("Could not update login sync: {e}")), cx);
            }
        }
        cx.notify();
    }

    fn toggle_tree(&mut self, loc: Loc, cx: &mut Context<Self>) {
        if !self.expanded.remove(&loc) {
            if !self.tree.contains_key(&loc) {
                self.fetch_tree(loc.clone(), cx);
            }
            self.expanded.insert(loc);
        }
        cx.notify();
    }

    // ---------- rendering ----------

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme().clone();
        let mut rows: Vec<AnyElement> = Vec::new();
        let roots: Vec<(String, String)> = self.me.roots.iter().map(|r| (r.id.clone(), r.name.clone())).collect();
        for (id, name) in roots {
            let loc = Loc { root: id.clone(), path: String::new() };
            let icon = self.root_icon(&id);
            self.tree_rows(loc, name, icon, 0, &mut rows, cx);
        }
        let email = self.me.email.clone();
        v_flex()
            .w(px(248.))
            .h_full()
            .flex_shrink_0()
            .bg(theme.sidebar)
            .border_r_1()
            .border_color(theme.sidebar_border)
            .child(
                h_flex()
                    .h(px(56.))
                    .px_4()
                    .gap_2p5()
                    .items_center()
                    .child(
                        div()
                            .size(px(30.))
                            .rounded(px(8.))
                            .bg(theme.primary)
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(Icon::new(IconName::Cloud).size(px(18.)).text_color(theme.primary_foreground)),
                    )
                    .child(div().text_lg().font_semibold().child(self.cfg.app_name.clone())),
            )
            .child(
                div()
                    .px_4()
                    .pt_2()
                    .pb_1()
                    .text_xs()
                    .font_semibold()
                    .text_color(theme.muted_foreground)
                    .child("PLACES"),
            )
            .child(
                v_flex()
                    .id("tree")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px_2()
                    .pb_2()
                    .children(rows),
            )
            .child(self.render_sync_sidebar(cx))
            .child(
                h_flex()
                    .h(px(52.))
                    .px_3()
                    .gap_2()
                    .items_center()
                    .border_t_1()
                    .border_color(theme.sidebar_border)
                    .child(
                        div()
                            .size(px(28.))
                            .rounded_full()
                            .bg(theme.sidebar_accent)
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_sm()
                            .font_semibold()
                            .child(email.chars().next().unwrap_or('?').to_uppercase().to_string()),
                    )
                    .child(div().flex_1().min_w_0().text_sm().truncate().text_color(theme.muted_foreground).child(email))
                    .child(
                        Button::new("sign-out")
                            .ghost()
                            .small()
                            .icon(IconName::LogOut)
                            .tooltip("Sign out")
                            .on_click(cx.listener(|this, _, _, cx| this.sign_out(cx))),
                    ),
            )
    }

    fn render_sync_sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme().clone();
        let folder_rows: Vec<AnyElement> = self
            .sync_statuses
            .iter()
            .map(|st| {
                let id_toggle = st.id.clone();
                let id_remove = st.id.clone();
                let open_path = st.local_path.clone();
                let name = st
                    .local_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| st.local_path.display().to_string());
                let (badge, subtitle): (AnyElement, String) = match &st.state {
                    FolderSyncState::Syncing { detail } => (Spinner::new().xsmall().into_any_element(), detail.clone()),
                    FolderSyncState::Idle => {
                        let place = if st.remote_path.is_empty() {
                            self.root_name(&st.root)
                        } else {
                            format!("{} / {}", self.root_name(&st.root), st.remote_path)
                        };
                        (
                            Icon::new(IconName::CircleCheck).size(px(14.)).text_color(theme.success).into_any_element(),
                            format!(
                                "{place} · {} {}",
                                st.synced_files,
                                if st.synced_files == 1 { "file" } else { "files" }
                            ),
                        )
                    }
                    FolderSyncState::Paused => (
                        Icon::new(IconName::Cloud).size(px(14.)).text_color(theme.muted_foreground).into_any_element(),
                        "Paused".into(),
                    ),
                    FolderSyncState::Offline(_) => (
                        Icon::new(IconName::CloudAlert).size(px(14.)).text_color(theme.warning).into_any_element(),
                        "Offline".into(),
                    ),
                    FolderSyncState::Error(_) => (
                        Icon::new(IconName::CircleAlert).size(px(14.)).text_color(theme.danger).into_any_element(),
                        "Sync error".into(),
                    ),
                };
                h_flex()
                    .id(ElementId::Name(format!("sync-row:{}", st.id).into()))
                    .px_2()
                    .py_1()
                    .gap_1p5()
                    .items_center()
                    .rounded(theme.radius)
                    .hover(|s| s.bg(theme.sidebar_accent.opacity(0.6)))
                    .child(badge)
                    .child(
                        v_flex()
                            .id(ElementId::Name(format!("sync-open:{}", st.id).into()))
                            .flex_1()
                            .min_w_0()
                            .cursor_pointer()
                            .on_click(move |_, _, cx| cx.open_with_system(&open_path))
                            .child(div().text_sm().truncate().child(name))
                            .child(div().text_xs().truncate().text_color(theme.muted_foreground).child(subtitle)),
                    )
                    .child(
                        Button::new(ElementId::Name(format!("sync-toggle:{}", st.id).into()))
                            .ghost()
                            .xsmall()
                            .icon(if st.enabled { IconName::RefreshCw } else { IconName::Cloud })
                            .tooltip(if st.enabled { "Pause sync" } else { "Resume sync" })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.toggle_sync_folder(id_toggle.clone(), window, cx)
                            })),
                    )
                    .child(
                        Button::new(ElementId::Name(format!("sync-unlink:{}", st.id).into()))
                            .ghost()
                            .xsmall()
                            .icon(IconName::X)
                            .tooltip("Stop syncing folder (keeps local files)")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.unlink_sync_folder(id_remove.clone(), window, cx)
                            })),
                    )
                    .into_any_element()
            })
            .collect();

        v_flex()
            .border_t_1()
            .border_color(theme.sidebar_border)
            .px_2()
            .py_2()
            .gap_1()
            .child(
                h_flex()
                    .px_2()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_xs()
                            .font_semibold()
                            .text_color(theme.muted_foreground)
                            .child("LOCAL FOLDERS"),
                    )
                    .child(
                        h_flex()
                            .gap_0p5()
                            .when(!self.sync_statuses.is_empty(), |el| {
                                el.child(
                                    Button::new("sync-now")
                                        .ghost()
                                        .xsmall()
                                        .icon(IconName::RefreshCw)
                                        .tooltip("Sync all local folders now")
                                        .on_click(cx.listener(|this, _, _, _| this.sync.trigger_now())),
                                )
                            })
                            .child(
                                Button::new("add-sync-folder")
                                    .ghost()
                                    .xsmall()
                                    .icon(IconName::FolderPlus)
                                    .tooltip("Link a local folder to sync with the current Drive folder")
                                    .on_click(cx.listener(|this, _, window, cx| this.link_local_folder(window, cx))),
                            ),
                    ),
            )
            .when(folder_rows.is_empty(), |el| {
                el.child(
                    Button::new("add-first-sync-folder")
                        .ghost()
                        .small()
                        .w_full()
                        .icon(IconName::FolderPlus)
                        .label("Link a local folder")
                        .on_click(cx.listener(|this, _, window, cx| this.link_local_folder(window, cx))),
                )
            })
            .when(!folder_rows.is_empty(), |el| {
                el.child(v_flex().max_h(px(160.)).id("sync-folders-list").overflow_y_scroll().children(folder_rows))
                    .child(
                        Button::new("toggle-login-sync")
                            .ghost()
                            .xsmall()
                            .w_full()
                            .icon(if self.service_installed { IconName::CircleCheck } else { IconName::Cloud })
                            .label(if self.service_installed {
                                "Background sync on login: On"
                            } else {
                                "Start sync on login"
                            })
                            .on_click(cx.listener(|this, _, window, cx| this.toggle_login_service(window, cx))),
                    )
            })
    }

    fn tree_rows(
        &self,
        loc: Loc,
        label: String,
        icon: IconName,
        depth: usize,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        let theme = cx.theme().clone();
        let expanded = self.expanded.contains(&loc);
        let children = self.tree.get(&loc);
        let has_children = children.is_none_or(|c| !c.is_empty());
        let active = loc == self.loc;
        let id = SharedString::from(format!("tree:{}:{}", loc.root, loc.path));
        let toggle_loc = loc.clone();
        let nav_loc = loc.clone();
        let fg = if active { theme.primary } else { theme.sidebar_foreground };
        out.push(
            h_flex()
                .id(ElementId::Name(id.clone()))
                .h(px(TREE_ROW_H))
                .pl(px(6. + depth as f32 * 16.))
                .pr_2()
                .gap_1p5()
                .items_center()
                .rounded(theme.radius)
                .cursor_pointer()
                .text_sm()
                .when(active, |el| el.bg(theme.sidebar_accent).font_semibold())
                .when(!active, |el| el.hover(|s| s.bg(theme.sidebar_accent.opacity(0.6))))
                .child(
                    div()
                        .id(ElementId::Name(format!("{id}:chev").into()))
                        .size(px(18.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(4.))
                        .when(has_children, |el| {
                            el.hover(|s| s.bg(theme.sidebar_accent))
                                .child(
                                    Icon::new(if expanded { IconName::ChevronDown } else { IconName::ChevronRight })
                                        .size(px(14.))
                                        .text_color(theme.muted_foreground),
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.toggle_tree(toggle_loc.clone(), cx)
                                }))
                        }),
                )
                .child(Icon::new(icon).size(px(16.)).text_color(if active { theme.primary } else { theme.muted_foreground }))
                .child(div().flex_1().min_w_0().truncate().text_color(fg).child(label))
                .on_click(cx.listener(move |this, _, window, cx| this.navigate(nav_loc.clone(), window, cx)))
                .into_any_element(),
        );
        if expanded && let Some(children) = children {
            for c in children.clone() {
                let child = Loc { root: loc.root.clone(), path: join(&loc.path, &c) };
                let icon = if self.expanded.contains(&child) { IconName::FolderOpen } else { IconName::Folder };
                self.tree_rows(child, c, icon, depth + 1, out, cx);
            }
        }
    }

    fn render_pathbar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let mut crumbs: Vec<AnyElement> = Vec::new();
        let root_name = self.root_name(&self.loc.root);
        let segs: Vec<String> = if self.loc.path.is_empty() {
            vec![]
        } else {
            self.loc.path.split('/').map(String::from).collect()
        };
        let total = segs.len() + 1;
        for i in 0..total {
            let label = if i == 0 { root_name.clone() } else { segs[i - 1].clone() };
            let path = segs[..i].join("/");
            let last = i + 1 == total;
            if i > 0 {
                crumbs.push(
                    Icon::new(IconName::ChevronRight)
                        .size(px(14.))
                        .text_color(theme.muted_foreground)
                        .into_any_element(),
                );
            }
            if last {
                crumbs.push(
                    div()
                        .px_2()
                        .text_base()
                        .font_semibold()
                        .truncate()
                        .child(label)
                        .into_any_element(),
                );
            } else {
                let loc = Loc { root: self.loc.root.clone(), path };
                crumbs.push(
                    Button::new(ElementId::Name(format!("crumb-{i}").into()))
                        .ghost()
                        .label(label)
                        .when(i == 0, |b| b.icon(self.root_icon(&self.loc.root)))
                        .on_click(cx.listener(move |this, _, window, cx| this.navigate(loc.clone(), window, cx)))
                        .into_any_element(),
                );
            }
        }
        if total == 1 {
            // Root: show its icon next to the bold name.
            crumbs.insert(
                0,
                Icon::new(self.root_icon(&self.loc.root))
                    .size(px(18.))
                    .text_color(theme.primary)
                    .into_any_element(),
            );
        }
        h_flex()
            .h(px(56.))
            .px_3()
            .gap_1()
            .items_center()
            .border_b_1()
            .border_color(theme.border)
            .child(
                Button::new("back")
                    .ghost()
                    .icon(IconName::ArrowLeft)
                    .tooltip("Back (Alt+Left)")
                    .disabled(self.back.is_empty())
                    .on_click(cx.listener(|this, _, window, cx| this.go_back(&GoBack, window, cx))),
            )
            .child(
                Button::new("forward")
                    .ghost()
                    .icon(IconName::ArrowRight)
                    .tooltip("Forward (Alt+Right)")
                    .disabled(self.forward.is_empty())
                    .on_click(cx.listener(|this, _, window, cx| this.go_forward(&GoForward, window, cx))),
            )
            .child(
                Button::new("up")
                    .ghost()
                    .icon(IconName::ArrowUp)
                    .tooltip("Up one folder (Backspace)")
                    .disabled(self.loc.path.is_empty())
                    .on_click(cx.listener(|this, _, window, cx| this.go_up(&GoUp, window, cx))),
            )
            .child(div().w(px(6.)))
            .child(h_flex().flex_1().min_w_0().gap_0p5().items_center().overflow_hidden().children(crumbs))
            .child(
                div().w(px(240.)).child(
                    Input::new(&self.search)
                        .prefix(Icon::new(IconName::Search).size(px(15.)).text_color(theme.muted_foreground))
                        .cleanable(true),
                ),
            )
    }

    fn render_toolbar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let n = self.selected.len();
        let sep = || div().w(px(1.)).h(px(20.)).mx_1().bg(cx.theme().border);
        h_flex()
            .h(px(52.))
            .px_3()
            .gap_1p5()
            .items_center()
            .border_b_1()
            .border_color(theme.border)
            .child(
                Button::new("upload")
                    .primary()
                    .icon(IconName::Upload)
                    .label("Upload")
                    .tooltip("Upload files from your computer (Ctrl+U)")
                    .on_click(cx.listener(|this, _, window, cx| this.upload_files(&UploadFiles, window, cx))),
            )
            .child(
                Button::new("new-folder")
                    .outline()
                    .icon(IconName::FolderPlus)
                    .label("New folder")
                    .tooltip("Create a folder here (Ctrl+N)")
                    .on_click(cx.listener(|this, _, window, cx| this.new_folder(&NewFolder, window, cx))),
            )
            .child(sep())
            .child(
                Button::new("download")
                    .ghost()
                    .icon(IconName::Download)
                    .label("Download")
                    .tooltip("Save to your Downloads folder (Ctrl+D)")
                    .disabled(n == 0)
                    .on_click(cx.listener(|this, _, window, cx| this.download_selected(&DownloadSelected, window, cx))),
            )
            .child(
                Button::new("rename")
                    .ghost()
                    .icon(IconName::PencilLine)
                    .label("Rename")
                    .tooltip("Rename (F2)")
                    .disabled(n != 1)
                    .on_click(cx.listener(|this, _, window, cx| this.rename_selected(&RenameSelected, window, cx))),
            )
            .child(
                Button::new("delete")
                    .ghost()
                    .icon(IconName::Trash)
                    .label("Delete")
                    .tooltip("Delete (Delete key)")
                    .disabled(n == 0)
                    .on_click(cx.listener(|this, _, window, cx| this.delete_selected(&DeleteSelected, window, cx))),
            )
            .child(div().flex_1())
            .child(
                Button::new("refresh")
                    .ghost()
                    .icon(IconName::RefreshCw)
                    .tooltip("Refresh (F5)")
                    .on_click(cx.listener(|this, _, window, cx| this.refresh(&Refresh, window, cx))),
            )
            .child(
                h_flex()
                    .gap_0p5()
                    .p_0p5()
                    .rounded(theme.radius)
                    .bg(theme.muted)
                    .child(
                        Button::new("view-list")
                            .ghost()
                            .small()
                            .icon(IconName::LayoutList)
                            .tooltip("List view")
                            .selected(!self.grid)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.grid = false;
                                cx.notify()
                            })),
                    )
                    .child(
                        Button::new("view-grid")
                            .ghost()
                            .small()
                            .icon(IconName::LayoutGrid)
                            .tooltip("Grid view")
                            .selected(self.grid)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.grid = true;
                                cx.notify()
                            })),
                    ),
            )
    }

    fn render_list_header(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let (sort, asc) = (self.sort, self.sort_asc);
        let col = |id: &'static str, label: &'static str, key: SortKey, cx: &mut Context<Self>| {
            let active = sort == key;
            h_flex()
                .id(id)
                .gap_1()
                .items_center()
                .cursor_pointer()
                .hover(|s| s.text_color(cx.theme().foreground))
                .when(active, |el| el.text_color(cx.theme().foreground))
                .child(label)
                .when(active, |el| {
                    el.child(Icon::new(if asc { IconName::ArrowUp } else { IconName::ArrowDown }).size(px(12.)))
                })
                .on_click(cx.listener(move |this, _, _, cx| this.set_sort(key, cx)))
        };
        h_flex()
            .h(px(34.))
            .mx_2()
            .px_3()
            .gap_3()
            .items_center()
            .text_xs()
            .font_semibold()
            .text_color(theme.muted_foreground)
            .border_b_1()
            .border_color(theme.border)
            .child(div().w(px(20.)))
            .child(div().flex_1().min_w_0().child(col("h-name", "Name", SortKey::Name, cx)))
            .child(div().w(px(COL_SIZE)).flex().justify_end().child(col("h-size", "Size", SortKey::Size, cx)))
            .child(div().w(px(COL_MODIFIED)).pl_4().child(col("h-mod", "Modified", SortKey::Modified, cx)))
            .child(div().w(px(COL_KIND)).child(col("h-kind", "Type", SortKey::Kind, cx)))
    }

    fn row_mouse_down(&mut self, name: String, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.row_press = Some(ev.position);
        match ev.button {
            MouseButton::Left => self.click_entry(&name, ev.modifiers, ev.click_count, window, cx),
            MouseButton::Right => {
                self.list_focus.focus(window, cx);
                if !self.selected.contains(&name) {
                    self.select_only(&name);
                }
                cx.notify();
            }
            _ => {}
        }
    }

    fn background_mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let on_row = self.row_press.take() == Some(ev.position);
        self.list_focus.focus(window, cx);
        if !on_row && !ev.modifiers.control && !ev.modifiers.shift {
            self.selected.clear();
            self.cursor = None;
            self.anchor = None;
            cx.notify();
        }
    }

    fn render_rows(&mut self, range: Range<usize>, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let theme = cx.theme().clone();
        let palette = cx.global::<Palette>().clone();
        range
            .map(|ix| {
                let e = self.entry_at(ix).clone();
                let selected = self.selected.contains(&e.name);
                let is_cursor = self.cursor.as_deref() == Some(e.name.as_str());
                let ft = if e.kind == EntryKind::Folder { FileType::Folder } else { FileType::of(&e.name) };
                let name = e.name.clone();
                let name_r = e.name.clone();
                let muted = theme.muted_foreground;
                let row = h_flex()
                    .id(("row", ix))
                    .w_full()
                    .h(px(ROW_H))
                    .px_3()
                    .gap_3()
                    .items_center()
                    .rounded(theme.radius)
                    .border_1()
                    .border_color(transparent_black())
                    .when(selected, |el| el.bg(theme.list_active))
                    .when(selected && is_cursor, |el| el.border_color(theme.list_active_border.opacity(0.6)))
                    .when(!selected, |el| el.hover(|s| s.bg(theme.list_hover)))
                    .child(Icon::new(ft.icon()).size(px(20.)).text_color(ft.color(&palette).hsla()))
                    .child(div().flex_1().min_w_0().truncate().child(e.name.clone()))
                    .child(
                        div()
                            .w(px(COL_SIZE))
                            .text_right()
                            .text_sm()
                            .text_color(muted)
                            .child(if e.kind == EntryKind::Folder { String::new() } else { human_size(e.size) }),
                    )
                    .child(
                        div()
                            .w(px(COL_MODIFIED))
                            .pl_4()
                            .text_sm()
                            .text_color(muted)
                            .truncate()
                            .child(e.modified.map(human_time).unwrap_or_default()),
                    )
                    .child(
                        div().w(px(COL_KIND)).text_sm().text_color(muted).truncate().child(ft.label(&e.name)),
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            this.row_mouse_down(name.clone(), ev, window, cx)
                        }),
                    )
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            this.row_mouse_down(name_r.clone(), ev, window, cx)
                        }),
                    );
                div().w_full().px_2().child(row).into_any_element()
            })
            .collect()
    }

    fn render_grid(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme().clone();
        let palette = cx.global::<Palette>().clone();
        let tiles: Vec<AnyElement> = (0..self.view.len())
            .map(|ix| {
                let e = self.entry_at(ix).clone();
                let selected = self.selected.contains(&e.name);
                let ft = if e.kind == EntryKind::Folder { FileType::Folder } else { FileType::of(&e.name) };
                let name = e.name.clone();
                let name_r = e.name.clone();
                v_flex()
                    .id(("tile", ix))
                    .w(px(TILE_W))
                    .h(px(TILE_H))
                    .p_2()
                    .gap_2()
                    .items_center()
                    .justify_center()
                    .rounded(theme.radius_lg)
                    .border_1()
                    .border_color(transparent_black())
                    .when(selected, |el| el.bg(theme.list_active).border_color(theme.list_active_border.opacity(0.5)))
                    .when(!selected, |el| el.hover(|s| s.bg(theme.list_hover)))
                    .child(Icon::new(ft.icon()).size(px(44.)).text_color(ft.color(&palette).hsla()))
                    .child(
                        div()
                            .w_full()
                            .h(px(36.))
                            .text_sm()
                            .text_center()
                            .line_clamp(2)
                            .overflow_hidden()
                            .child(e.name.clone()),
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            this.row_mouse_down(name.clone(), ev, window, cx)
                        }),
                    )
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            this.row_mouse_down(name_r.clone(), ev, window, cx)
                        }),
                    )
                    .into_any_element()
            })
            .collect();
        div()
            .id("grid")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.grid_scroll)
            .p_3()
            .child(h_flex().flex_wrap().gap_2().children(tiles))
    }

    fn render_empty(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let filtered = !self.filter.is_empty();
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap_3()
            .child(
                div()
                    .size(px(84.))
                    .rounded_full()
                    .bg(theme.muted)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        Icon::new(if filtered { IconName::SearchX } else { IconName::FolderOpen })
                            .size(px(40.))
                            .text_color(theme.muted_foreground),
                    ),
            )
            .child(div().text_lg().font_semibold().child(if filtered {
                "Nothing matches your search"
            } else {
                "This folder is empty"
            }))
            .child(div().text_color(theme.muted_foreground).child(if filtered {
                "Try a different word, or clear the search box."
            } else {
                "Drag files here from your computer, or click Upload."
            }))
            .when(!filtered, |el| {
                el.child(
                    Button::new("empty-upload")
                        .primary()
                        .icon(IconName::Upload)
                        .label("Upload files")
                        .on_click(cx.listener(|this, _, window, cx| this.upload_files(&UploadFiles, window, cx))),
                )
            })
    }

    fn render_message(&mut self, message: String, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap_3()
            .child(Icon::new(IconName::CloudAlert).size(px(48.)).text_color(theme.warning))
            .child(div().max_w(px(420.)).text_center().child(message))
            .child(
                h_flex()
                    .gap_2()
                    .child(
                        Button::new("retry")
                            .primary()
                            .icon(IconName::RefreshCw)
                            .label("Try again")
                            .on_click(cx.listener(|this, _, _, cx| this.load(cx))),
                    )
                    .when(!self.loc.path.is_empty(), |el| {
                        el.child(Button::new("go-home").outline().icon(IconName::House).label("Go to the top").on_click(
                            cx.listener(|this, _, window, cx| {
                                let l = Loc { root: this.loc.root.clone(), path: String::new() };
                                this.navigate(l, window, cx)
                            }),
                        ))
                    }),
            )
    }

    fn render_content(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let _ = window;
        match &self.load_state {
            LoadState::Loading if self.entries.is_empty() => v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap_3()
                .child(Spinner::new().large())
                .child(div().text_color(cx.theme().muted_foreground).child("Loading…"))
                .into_any_element(),
            LoadState::Error(msg) => {
                let msg = msg.clone();
                self.render_message(msg, cx).into_any_element()
            }
            _ if self.view.is_empty() => self.render_empty(cx).into_any_element(),
            _ if self.grid => self.render_grid(cx).into_any_element(),
            _ => v_flex()
                .size_full()
                .child(self.render_list_header(cx))
                .child(
                    uniform_list("files", self.view.len(), cx.processor(|this, range, _, cx| this.render_rows(range, cx)))
                        .flex_1()
                        .pt_1()
                        .pb_2()
                        .track_scroll(&self.scroll),
                )
                .into_any_element(),
        }
    }

    fn context_menu(&self, menu: PopupMenu, view: WeakEntity<Self>, cx: &App) -> PopupMenu {
        let Some(this) = view.upgrade() else { return menu };
        let this = this.read(cx);
        let sel = this.selection();
        let n = sel.len();
        let act = |label: &str, icon: IconName, f: MenuAction| {
            let view = view.clone();
            PopupMenuItem::new(label.to_string()).icon(icon).on_click(move |_, window, cx| {
                let f = f.clone();
                let _ = view.update(cx, |this, cx| f(this, window, cx));
            })
        };
        if n == 0 {
            return menu
                .item(act("New folder", IconName::FolderPlus, Rc::new(|t, w, c| t.new_folder(&NewFolder, w, c))))
                .item(act("Upload files…", IconName::Upload, Rc::new(|t, w, c| t.pick_and_upload(false, w, c))))
                .item(act("Upload a folder…", IconName::FolderUp, Rc::new(|t, w, c| t.pick_and_upload(true, w, c))))
                .separator()
                .item(act("Refresh", IconName::RefreshCw, Rc::new(|t, w, c| t.refresh(&Refresh, w, c))));
        }
        let single_folder = n == 1 && sel[0].kind == EntryKind::Folder;
        let open_label = if n == 1 { "Open" } else { "Open all" };
        let mut menu = menu.item(act(
            open_label,
            if single_folder { IconName::FolderOpen } else { IconName::ExternalLink },
            Rc::new(|t, w, c| t.open_selected(&OpenSelected, w, c)),
        ));
        menu = menu.item(act(
            "Download",
            IconName::Download,
            Rc::new(|t, w, c| t.download_selected(&DownloadSelected, w, c)),
        ));
        if n == 1 {
            menu = menu.item(act("Rename", IconName::PencilLine, Rc::new(|t, w, c| t.rename_selected(&RenameSelected, w, c))));
        }
        menu.separator().item({
            let view = view.clone();
            PopupMenuItem::new(if n == 1 { "Delete".to_string() } else { format!("Delete {n} items") })
                .icon(IconName::Trash)
                .danger()
                .on_click(move |_, window, cx| {
                    let _ = view.update(cx, |this, cx| this.delete_selected(&DeleteSelected, window, cx));
                })
        })
    }

    fn render_status(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let total = self.view.len();
        let left = if self.selected.is_empty() {
            if total == 1 { "1 item".to_string() } else { format!("{total} items") }
        } else {
            let sel = self.selection();
            let bytes: u64 = sel.iter().filter(|e| e.kind == EntryKind::File).map(|e| e.size).sum();
            let mut s = format!("{} of {total} selected", sel.len());
            if bytes > 0 {
                s.push_str(&format!(" · {}", human_size(bytes)));
            }
            s
        };
        let running: Vec<&Transfer> =
            self.transfers.iter().filter(|t| matches!(t.state, TransferState::Running)).collect();
        let failed = self.transfers.iter().filter(|t| matches!(t.state, TransferState::Failed(_))).count();
        let right: AnyElement = if !running.is_empty() {
            let (done, tot) = running.iter().fold((0u64, 0u64), |(d, t), x| {
                (d + x.progress.done.load(Ordering::Relaxed), t + x.progress.total.load(Ordering::Relaxed))
            });
            let pct = if tot > 0 { (done as f64 / tot as f64 * 100.0) as f32 } else { 0.0 };
            let ups = running.iter().filter(|t| t.kind == TransferKind::Upload).count();
            let label = match (ups, running.len() - ups) {
                (0, d) => format!("Downloading {d} {}", if d == 1 { "item" } else { "items" }),
                (u, 0) => format!("Uploading {u} {}", if u == 1 { "item" } else { "items" }),
                (u, d) => format!("Uploading {u}, downloading {d}"),
            };
            h_flex()
                .gap_2()
                .items_center()
                .child(Spinner::new().small())
                .child(label)
                .child(div().w(px(120.)).child(ProgressBar::new("status-progress").value(pct)))
                .child(format!("{pct:.0}%"))
                .into_any_element()
        } else if failed > 0 {
            h_flex()
                .gap_1p5()
                .items_center()
                .text_color(theme.danger)
                .child(Icon::new(IconName::CircleAlert).size(px(14.)))
                .child(if failed == 1 { "1 transfer failed".to_string() } else { format!("{failed} transfers failed") })
                .into_any_element()
        } else if !self.transfers.is_empty() {
            h_flex()
                .gap_1p5()
                .items_center()
                .child(Icon::new(IconName::CircleCheck).size(px(14.)).text_color(theme.success))
                .child("All transfers finished")
                .into_any_element()
        } else if !self.sync_statuses.is_empty() {
            let any_syncing = self.sync_statuses.iter().any(|s| matches!(s.state, FolderSyncState::Syncing { .. }));
            let any_err = self.sync_statuses.iter().find_map(|s| match &s.state {
                FolderSyncState::Error(m) | FolderSyncState::Offline(m) => Some(m.clone()),
                _ => None,
            });
            let total_files: usize = self.sync_statuses.iter().map(|s| s.synced_files).sum();
            if any_syncing {
                h_flex()
                    .gap_1p5()
                    .items_center()
                    .child(Spinner::new().small())
                    .child("Syncing local folders…")
                    .into_any_element()
            } else if let Some(msg) = any_err {
                h_flex()
                    .gap_1p5()
                    .items_center()
                    .text_color(theme.danger)
                    .child(Icon::new(IconName::CloudAlert).size(px(14.)))
                    .child(msg)
                    .into_any_element()
            } else {
                h_flex()
                    .gap_1p5()
                    .items_center()
                    .child(Icon::new(IconName::CircleCheck).size(px(14.)).text_color(theme.success))
                    .child(format!(
                        "Synced {} local {} ({total_files} {})",
                        self.sync_statuses.len(),
                        if self.sync_statuses.len() == 1 { "folder" } else { "folders" },
                        if total_files == 1 { "file" } else { "files" },
                    ))
                    .into_any_element()
            }
        } else {
            div().into_any_element()
        };
        let has_transfers = !self.transfers.is_empty();
        h_flex()
            .h(px(32.))
            .px_4()
            .gap_3()
            .items_center()
            .justify_between()
            .text_xs()
            .text_color(theme.muted_foreground)
            .bg(theme.status_bar)
            .border_t_1()
            .border_color(theme.status_bar_border)
            .child(left)
            .child(
                h_flex()
                    .id("status-transfers")
                    .px_2()
                    .h_full()
                    .items_center()
                    .when(has_transfers, |el| {
                        el.cursor_pointer().hover(|s| s.bg(cx.theme().muted)).on_click(cx.listener(|this, _, _, cx| {
                            this.show_transfers = !this.show_transfers;
                            cx.notify();
                        }))
                    })
                    .child(right),
            )
    }

    fn render_transfers(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let rows: Vec<AnyElement> = self
            .transfers
            .iter()
            .rev()
            .map(|t| {
                let id = t.id;
                let frac = t.progress.fraction();
                let (done, total) =
                    (t.progress.done.load(Ordering::Relaxed), t.progress.total.load(Ordering::Relaxed));
                let (status, color): (String, Hsla) = match &t.state {
                    TransferState::Running if total == 0 => ("Waiting…".into(), theme.muted_foreground),
                    TransferState::Running => (
                        format!("{} of {}", human_size(done), human_size(total)),
                        theme.muted_foreground,
                    ),
                    TransferState::Done => ("Done".into(), theme.success),
                    TransferState::Cancelled => ("Cancelled".into(), theme.muted_foreground),
                    TransferState::Failed(m) => (m.clone(), theme.danger),
                };
                let running = matches!(t.state, TransferState::Running);
                let icon = match t.kind {
                    TransferKind::Upload => IconName::Upload,
                    TransferKind::Download | TransferKind::Open => IconName::Download,
                };
                let progress = t.progress.clone();
                h_flex()
                    .gap_3()
                    .px_3()
                    .py_1p5()
                    .items_center()
                    .child(Icon::new(icon).size(px(16.)).text_color(theme.muted_foreground))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_1()
                            .child(
                                h_flex()
                                    .gap_2()
                                    .child(div().flex_1().min_w_0().truncate().text_sm().child(t.name.clone()))
                                    .child(div().text_xs().text_color(color).truncate().max_w(px(320.)).child(status)),
                            )
                            .when(running, |el| {
                                el.child(ProgressBar::new(("tp", id as usize)).value(frac * 100.))
                            }),
                    )
                    .when(running, |el| {
                        el.child(
                            Button::new(("cancel", id as usize))
                                .ghost()
                                .xsmall()
                                .icon(IconName::X)
                                .tooltip("Cancel")
                                .on_click(move |_, _, _| progress.cancel.store(true, Ordering::Relaxed)),
                        )
                    })
                    .into_any_element()
            })
            .collect();
        v_flex()
            .max_h(px(240.))
            .border_t_1()
            .border_color(theme.border)
            .bg(theme.sidebar)
            .child(
                h_flex()
                    .h(px(36.))
                    .px_3()
                    .items_center()
                    .justify_between()
                    .child(div().text_sm().font_semibold().child("Transfers"))
                    .child(
                        h_flex()
                            .gap_1()
                            .child(
                                Button::new("clear-transfers")
                                    .ghost()
                                    .xsmall()
                                    .label("Clear finished")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.transfers.retain(|t| matches!(t.state, TransferState::Running));
                                        if this.transfers.is_empty() {
                                            this.show_transfers = false;
                                        }
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("hide-transfers")
                                    .ghost()
                                    .xsmall()
                                    .icon(IconName::ChevronDown)
                                    .tooltip("Hide")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.show_transfers = false;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(v_flex().id("transfer-list").overflow_y_scroll().pb_2().children(rows))
    }
}

impl Render for Explorer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme().clone();
        let view = cx.entity().downgrade();
        let folder_name = if self.loc.path.is_empty() {
            self.root_name(&self.loc.root)
        } else {
            file_name(&self.loc.path).to_string()
        };
        let content = self.render_content(window, cx);
        let main = v_flex()
            .flex_1()
            .min_w_0()
            .h_full()
            .bg(theme.background)
            .child(self.render_pathbar(cx))
            .child(self.render_toolbar(cx))
            .child(
                div()
                    .id("drop-zone")
                    .group("drop-zone")
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .track_focus(&self.list_focus)
                    .key_context(LIST)
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, ev, window, cx| this.background_mouse_down(ev, window, cx)))
                    .on_mouse_down(MouseButton::Right, cx.listener(|this, ev, window, cx| this.background_mouse_down(ev, window, cx)))
                    .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| {
                        this.upload_paths(paths.paths().to_vec(), window, cx)
                    }))
                    .child(
                        div()
                            .size_full()
                            .context_menu(move |menu, _, cx| {
                                let v = view.clone();
                                match v.upgrade() {
                                    Some(e) => e.read(cx).context_menu(menu, v, cx),
                                    None => menu,
                                }
                            })
                            .child(content),
                    )
                    .child(
                        // Shown only while files are dragged over the window.
                        v_flex()
                            .absolute()
                            .inset_2()
                            .items_center()
                            .justify_center()
                            .gap_2()
                            .rounded(theme.radius_lg)
                            .border_2()
                            .border_dashed()
                            .border_color(theme.primary)
                            .bg(theme.background.opacity(0.92))
                            .invisible()
                            .group_drag_over::<ExternalPaths>("drop-zone", |s| s.visible())
                            .child(Icon::new(IconName::CloudUpload).size(px(48.)).text_color(theme.primary))
                            .child(div().text_lg().font_semibold().child(format!("Drop to upload to \u{201c}{folder_name}\u{201d}"))),
                    ),
            )
            .when(self.show_transfers && !self.transfers.is_empty(), |el| el.child(self.render_transfers(cx)))
            .child(self.render_status(cx));

        h_flex()
            .size_full()
            .key_context(EXPLORER)
            .text_color(theme.foreground)
            .on_action(cx.listener(Self::open_selected))
            .on_action(cx.listener(Self::go_up))
            .on_action(cx.listener(Self::go_back))
            .on_action(cx.listener(Self::go_forward))
            .on_action(cx.listener(Self::delete_selected))
            .on_action(cx.listener(Self::rename_selected))
            .on_action(cx.listener(Self::new_folder))
            .on_action(cx.listener(Self::focus_search))
            .on_action(cx.listener(Self::select_prev))
            .on_action(cx.listener(Self::select_next))
            .on_action(cx.listener(Self::extend_prev))
            .on_action(cx.listener(Self::extend_next))
            .on_action(cx.listener(Self::select_first))
            .on_action(cx.listener(Self::select_last))
            .on_action(cx.listener(Self::select_all))
            .on_action(cx.listener(Self::clear_selection))
            .on_action(cx.listener(Self::refresh))
            .on_action(cx.listener(Self::upload_files))
            .on_action(cx.listener(Self::download_selected))
            .on_action(cx.listener(Self::toggle_view))
            .child(self.render_sidebar(cx))
            .child(main)
    }
}
