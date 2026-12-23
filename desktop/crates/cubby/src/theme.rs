//! Colors. Reads the active Omarchy theme when there is one (`~/.config/omarchy/current/theme/`), otherwise uses
//! a Tokyo Night palette (Omarchy's default theme), and maps it onto the GPUI Kit theme.
//!
//! An Omarchy theme folder holds one config file per app (alacritty.toml, kitty.conf, ghostty.conf, waybar.css,
//! walker.css, mako.ini, hyprland.conf, btop.theme, neovim.lua, ...). Newer Omarchy releases also ship a
//! `colors.toml` with the palette in one place. We read `colors.toml` first, then `alacritty.toml`, then
//! `kitty.conf`/`ghostty.conf`; anything missing falls back to Tokyo Night.

use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;

use gpui_kit::component::{Theme, ThemeConfig};
use gpui_kit::{App, Global, Hsla, Rgba};

#[derive(Debug, Clone, Copy)]
pub struct Rgb(pub u8, pub u8, pub u8);

impl Rgb {
    pub fn parse(s: &str) -> Option<Rgb> {
        let s = s.trim().trim_matches(|c| c == '"' || c == '\'');
        let hex = s.strip_prefix('#').or_else(|| s.strip_prefix("0x")).unwrap_or(s);
        if hex.len() < 6 || !hex[..6].chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let v = u32::from_str_radix(&hex[..6], 16).ok()?;
        Some(Rgb((v >> 16) as u8, (v >> 8) as u8, v as u8))
    }
    fn mix(self, other: Rgb, t: f32) -> Rgb {
        let m = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * t).round().clamp(0., 255.) as u8;
        Rgb(m(self.0, other.0), m(self.1, other.1), m(self.2, other.2))
    }
    fn luminance(self) -> f32 {
        (0.2126 * self.0 as f32 + 0.7152 * self.1 as f32 + 0.0722 * self.2 as f32) / 255.0
    }
    pub fn hex(self) -> String {
        format!("#{:02x}{:02x}{:02x}", self.0, self.1, self.2)
    }
    fn hexa(self, alpha: u8) -> String {
        format!("{}{alpha:02x}", self.hex())
    }
    pub fn hsla(self) -> Hsla {
        Rgba { r: self.0 as f32 / 255., g: self.1 as f32 / 255., b: self.2 as f32 / 255., a: 1. }.into()
    }
}

/// The handful of colors Cubby needs; everything else is derived.
#[derive(Debug, Clone)]
pub struct Palette {
    pub name: String,
    pub dark: bool,
    pub bg: Rgb,
    pub fg: Rgb,
    pub accent: Rgb,
    pub red: Rgb,
    pub green: Rgb,
    pub yellow: Rgb,
    pub blue: Rgb,
    pub magenta: Rgb,
    pub cyan: Rgb,
    pub orange: Rgb,
    pub muted: Rgb,
    pub selection: Option<Rgb>,
}

impl Global for Palette {}

impl Palette {
    pub fn tokyo_night() -> Self {
        Palette {
            name: "Tokyo Night".into(),
            dark: true,
            bg: Rgb(0x1a, 0x1b, 0x26),
            fg: Rgb(0xc0, 0xca, 0xf5),
            accent: Rgb(0x7a, 0xa2, 0xf7),
            red: Rgb(0xf7, 0x76, 0x8e),
            green: Rgb(0x9e, 0xce, 0x6a),
            yellow: Rgb(0xe0, 0xaf, 0x68),
            blue: Rgb(0x7a, 0xa2, 0xf7),
            magenta: Rgb(0xbb, 0x9a, 0xf7),
            cyan: Rgb(0x7d, 0xcf, 0xff),
            orange: Rgb(0xff, 0x9e, 0x64),
            muted: Rgb(0x56, 0x5f, 0x89),
            selection: None,
        }
    }

    /// Loads the Omarchy theme if present; falls back to Tokyo Night.
    pub fn load() -> Self {
        if std::env::var("CUBBY_THEME").is_ok_and(|n| n == "tokyo-night") {
            return Self::tokyo_night();
        }
        let dir = std::env::var_os("CUBBY_OMARCHY_THEME_DIR")
            .map(std::path::PathBuf::from)
            .or_else(|| dirs::config_dir().map(|d| d.join("omarchy/current/theme")));
        match dir {
            Some(dir) if dir.is_dir() => {
                let p = Self::from_omarchy_dir(&dir);
                tracing::info!("using Omarchy theme from {} ({})", dir.display(), p.name);
                p
            }
            _ => Self::tokyo_night(),
        }
    }

    pub fn from_omarchy_dir(dir: &Path) -> Self {
        let mut c: HashMap<String, Rgb> = HashMap::new();
        if let Ok(text) = std::fs::read_to_string(dir.join("colors.toml")) {
            read_flat_toml(&text, &mut c);
        }
        if let Ok(text) = std::fs::read_to_string(dir.join("alacritty.toml")) {
            read_alacritty(&text, &mut c);
        }
        for f in ["kitty.conf", "ghostty.conf"] {
            if let Ok(text) = std::fs::read_to_string(dir.join(f)) {
                read_kv_conf(&text, &mut c);
            }
        }
        let name = std::fs::canonicalize(dir)
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "Omarchy".into());
        let base = Self::tokyo_night();
        let get = |keys: &[&str], fallback: Rgb| keys.iter().find_map(|k| c.get(*k).copied()).unwrap_or(fallback);
        let bg = get(&["background"], base.bg);
        let fg = get(&["foreground"], base.fg);
        let blue = get(&["blue", "color4"], base.blue);
        Palette {
            name,
            dark: bg.luminance() < 0.5,
            bg,
            fg,
            accent: get(&["accent"], blue),
            red: get(&["red", "color1"], base.red),
            green: get(&["green", "color2"], base.green),
            yellow: get(&["yellow", "color3"], base.yellow),
            blue,
            magenta: get(&["magenta", "color5"], base.magenta),
            cyan: get(&["cyan", "color6"], base.cyan),
            orange: get(&["orange", "bright_red", "color9"], base.orange),
            muted: get(&["bright_black", "color8"], fg.mix(bg, 0.5)),
            selection: c.get("selection_background").copied(),
        }
    }

    /// Text color readable on top of `c`.
    fn on(&self, c: Rgb) -> Rgb {
        if c.luminance() > 0.55 { Rgb(0x10, 0x10, 0x18) } else { Rgb(0xff, 0xff, 0xff) }
    }

    /// Builds a GPUI Kit theme config from this palette.
    pub fn theme_config(&self) -> ThemeConfig {
        let (bg, fg, acc) = (self.bg, self.fg, self.accent);
        let dark = self.dark;
        // Shift toward black (dark themes) or a touch darker (light themes) for chrome surfaces.
        let shade = |t: f32| if dark { bg.mix(Rgb(0, 0, 0), t) } else { bg.mix(Rgb(0, 0, 0), t * 0.6) };
        let lift = |t: f32| bg.mix(fg, t);
        let sidebar = shade(0.18);
        let border = lift(0.12);
        let hover = lift(0.07);
        let muted_fg = fg.mix(bg, 0.38);
        let selection = acc.mix(bg, 0.62);
        let acc_fg = self.on(acc);
        let j = serde_json::json!({
            "name": format!("Cubby {}", self.name),
            "mode": if dark { "dark" } else { "light" },
            "font.size": 15.0,
            "radius": 6,
            "radius.lg": 10,
            "shadow": true,
            "colors": {
                "background": bg.hex(),
                "foreground": fg.hex(),
                "border": border.hex(),
                "accent.background": hover.hex(),
                "accent.foreground": fg.hex(),
                "accordion.background": bg.hex(),
                "caret": acc.hex(),
                "ring": acc.mix(bg, 0.35).hex(),
                "input.border": lift(0.16).hex(),
                "muted.background": lift(0.10).hex(),
                "muted.foreground": muted_fg.hex(),
                "popover.background": shade(0.08).mix(fg, 0.04).hex(),
                "popover.foreground": fg.hex(),
                "primary.background": acc.hex(),
                "primary.foreground": acc_fg.hex(),
                "primary.hover.background": acc.mix(fg, 0.15).hex(),
                "primary.active.background": acc.mix(bg, 0.15).hex(),
                "secondary.background": lift(0.09).hex(),
                "secondary.foreground": fg.hex(),
                "secondary.hover.background": lift(0.14).hex(),
                "secondary.active.background": lift(0.18).hex(),
                "button.primary.background": acc.hex(),
                "button.primary.foreground": acc_fg.hex(),
                "button.primary.hover.background": acc.mix(fg, 0.15).hex(),
                "button.primary.active.background": acc.mix(bg, 0.15).hex(),
                "button.danger.background": self.red.hex(),
                "button.danger.foreground": self.on(self.red).hex(),
                "button.danger.hover.background": self.red.mix(fg, 0.15).hex(),
                "button.danger.active.background": self.red.mix(bg, 0.15).hex(),
                "danger.background": self.red.hex(),
                "danger.foreground": self.on(self.red).hex(),
                "danger.hover.background": self.red.mix(fg, 0.15).hex(),
                "danger.active.background": self.red.mix(bg, 0.15).hex(),
                "success.background": self.green.hex(),
                "success.foreground": self.on(self.green).hex(),
                "warning.background": self.yellow.hex(),
                "warning.foreground": self.on(self.yellow).hex(),
                "info.background": self.cyan.hex(),
                "info.foreground": self.on(self.cyan).hex(),
                "link": acc.hex(),
                "link.hover": acc.mix(fg, 0.2).hex(),
                "link.active": acc.hex(),
                "list.background": bg.hex(),
                "list.hover.background": hover.hex(),
                "list.active.background": selection.hexa(0xff),
                "list.active.border": acc.hex(),
                "list.even.background": bg.hex(),
                "list.head.background": bg.hex(),
                "list.highlight.foreground": acc.hex(),
                "selection.background": self.selection.unwrap_or_else(|| acc.mix(bg, 0.55)).hex(),
                "scrollbar.background": bg.hexa(0),
                "scrollbar.thumb.background": lift(0.22).hexa(0xe6),
                "scrollbar.thumb.hover.background": lift(0.32).hex(),
                "sidebar.background": sidebar.hex(),
                "sidebar.foreground": fg.hex(),
                "sidebar.border": border.hex(),
                "sidebar.accent.background": sidebar.mix(fg, 0.08).hex(),
                "sidebar.accent.foreground": fg.hex(),
                "sidebar.primary.background": acc.hex(),
                "sidebar.primary.foreground": acc_fg.hex(),
                "progress.bar.background": acc.hex(),
                "skeleton.background": lift(0.08).hex(),
                "switch.background": lift(0.2).hex(),
                "table.background": bg.hex(),
                "table.head.background": bg.hex(),
                "table.head.foreground": muted_fg.hex(),
                "table.hover.background": hover.hex(),
                "table.active.background": selection.hex(),
                "table.active.border": acc.hex(),
                "table.row.border": border.hexa(0x80),
                "title_bar.background": sidebar.hex(),
                "title_bar.border": border.hex(),
                "status_bar.background": sidebar.hex(),
                "status_bar.border": border.hex(),
                "tab_bar.background": sidebar.hex(),
                "overlay": "#00000066",
                "window.border": border.hex(),
                "drop_target.background": acc.hexa(0x22),
                "drag.border": acc.hex(),
                "base.red": self.red.hex(),
                "base.green": self.green.hex(),
                "base.yellow": self.yellow.hex(),
                "base.blue": self.blue.hex(),
                "base.magenta": self.magenta.hex(),
                "base.cyan": self.cyan.hex(),
            }
        });
        serde_json::from_value(j).expect("theme config")
    }

    pub fn apply(self, cx: &mut App) {
        let cfg = Rc::new(self.theme_config());
        Theme::update(cx, |t| t.apply_config(&cfg));
        cx.set_global(self);
    }
}

fn strip_comment(line: &str) -> &str {
    // `#` starts a comment unless it is the start of a quoted/bare hex color.
    let mut in_quote = false;
    for (i, ch) in line.char_indices() {
        match ch {
            '"' | '\'' => in_quote = !in_quote,
            '#' if !in_quote => {
                let before = line[..i].trim_end();
                if !(before.ends_with('=') || before.ends_with(':') || before.split_whitespace().count() == 1 && !before.is_empty() && !before.contains('=')) {
                    return &line[..i];
                }
            }
            _ => {}
        }
    }
    line
}

/// `colors.toml`: flat `key = "#rrggbb"`.
fn read_flat_toml(text: &str, out: &mut HashMap<String, Rgb>) {
    if let Ok(v) = text.parse::<toml::Table>() {
        for (k, v) in v {
            if let Some(c) = v.as_str().and_then(Rgb::parse) {
                out.entry(k).or_insert(c);
            }
        }
    }
}

/// alacritty.toml: `[colors.primary] background/foreground`, `[colors.normal] red...`, `[colors.bright] black...`,
/// `[colors.selection] background`.
fn read_alacritty(text: &str, out: &mut HashMap<String, Rgb>) {
    let Ok(t) = text.parse::<toml::Table>() else { return };
    let Some(colors) = t.get("colors").and_then(|c| c.as_table()) else { return };
    let mut put = |k: String, v: &toml::Value| {
        if let Some(c) = v.as_str().and_then(Rgb::parse) {
            out.entry(k).or_insert(c);
        }
    };
    if let Some(p) = colors.get("primary").and_then(|v| v.as_table()) {
        for (k, v) in p {
            if k == "background" || k == "foreground" {
                put(k.clone(), v);
            }
        }
    }
    if let Some(n) = colors.get("normal").and_then(|v| v.as_table()) {
        for (k, v) in n {
            put(k.clone(), v);
        }
    }
    if let Some(b) = colors.get("bright").and_then(|v| v.as_table()) {
        for (k, v) in b {
            put(format!("bright_{k}"), v);
        }
    }
    if let Some(s) = colors.get("selection").and_then(|v| v.as_table())
        && let Some(v) = s.get("background")
    {
        put("selection_background".into(), v);
    }
}

/// kitty.conf / ghostty.conf: `background #1a1b26`, `color4 #7aa2f7`, `palette = 4=#7aa2f7`.
fn read_kv_conf(text: &str, out: &mut HashMap<String, Rgb>) {
    for line in text.lines() {
        let line = strip_comment(line).trim();
        let (k, v) = match line.split_once('=') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => match line.split_once(char::is_whitespace) {
                Some((k, v)) => (k.trim(), v.trim()),
                None => continue,
            },
        };
        if k == "palette" {
            if let Some((n, c)) = v.split_once('=')
                && let (Ok(n), Some(c)) = (n.trim().parse::<u8>(), Rgb::parse(c))
            {
                out.entry(format!("color{n}")).or_insert(c);
            }
            continue;
        }
        let key = k.replace('-', "_");
        if let Some(c) = Rgb::parse(v) {
            out.entry(key).or_insert(c);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_alacritty_theme() {
        let dir = std::env::temp_dir().join(format!("cubby-theme-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("alacritty.toml"),
            r##"
[colors.primary]
background = "#24273a"
foreground = "#cad3f5"
[colors.normal]
red = "#ed8796"
blue = "0x8aadf4"
[colors.bright]
black = "#5b6078"
[colors.selection]
background = "#f4dbd6"
"##,
        )
        .unwrap();
        std::fs::write(dir.join("kitty.conf"), "background #000000\nactive_border_color #c6a0f6\n").unwrap();
        let p = Palette::from_omarchy_dir(&dir);
        assert_eq!(p.bg.hex(), "#24273a"); // alacritty wins over kitty
        assert_eq!(p.fg.hex(), "#cad3f5");
        assert_eq!(p.accent.hex(), "#8aadf4");
        assert_eq!(p.red.hex(), "#ed8796");
        assert_eq!(p.muted.hex(), "#5b6078");
        assert!(p.dark);
        let _ = p.theme_config();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn colors_toml_wins() {
        let dir = std::env::temp_dir().join(format!("cubby-theme-test2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("colors.toml"), "accent = \"#ff00ff\"\nbackground = \"#fafafa\"\nforeground = \"#111111\"\n").unwrap();
        let p = Palette::from_omarchy_dir(&dir);
        assert_eq!(p.accent.hex(), "#ff00ff");
        assert!(!p.dark);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
