//! The window's root view: a loading screen, the sign-in screen, or the explorer.

use std::sync::Arc;

use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Icon, Sizable as _, StyledExt as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::api::{Api, ErrorKind};
use crate::config::Config;
use crate::explorer::{Explorer, ExplorerEvent};
use crate::util::on_rt;

enum Screen {
    Loading,
    SignIn { busy: bool, error: Option<String> },
    Problem { message: String },
    Explorer(Entity<Explorer>),
}

pub struct CubbyApp {
    cfg: Config,
    api: Arc<Api>,
    screen: Screen,
    _subs: Vec<Subscription>,
}

impl CubbyApp {
    pub fn new(cfg: Config, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(crate::util::user_agent())
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .expect("http client");
        let tokens = crate::auth::TokenSource::from_config(&cfg, http.clone());
        let api = Arc::new(Api::new(cfg.server_url.clone(), http, tokens));
        let empty_server = cfg.server_url.is_empty();
        let mut this = Self { cfg, api, screen: Screen::Loading, _subs: Vec::new() };
        if empty_server {
            this.screen = Screen::Problem {
                message: "Whagons Drive isn't set up yet (the server address is missing).".into(),
            };
        } else {
            this.start(window, cx);
        }
        this
    }

    /// Tries to open the explorer with the saved session; shows sign-in if there is none.
    fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.screen = Screen::Loading;
        cx.notify();
        let api = self.api.clone();
        cx.spawn_in(window, async move |this, cx| {
            let tokens = api.tokens.clone();
            let has_session = on_rt(async move { tokens.has_session().await }).await;
            if !has_session {
                let _ = this.update(cx, |this, cx| {
                    this.screen = Screen::SignIn { busy: false, error: None };
                    cx.notify();
                });
                return;
            }
            let api2 = api.clone();
            let me = on_rt(async move {
                let me = api2.me().await;
                if let Ok(me) = &me {
                    api2.setup_lan(me.lan_s3.as_ref()).await;
                }
                me
            })
            .await;
            let _ = this.update_in(cx, |this, window, cx| {
                match me {
                    Ok(me) => {
                        let cfg = this.cfg.clone();
                        let explorer = cx.new(|cx| Explorer::new(this.api.clone(), me, cfg, window, cx));
                        let sub = cx.subscribe_in(&explorer, window, |this, _, ev: &ExplorerEvent, window, cx| {
                            match ev {
                                ExplorerEvent::SignedOut => {
                                    this.screen = Screen::SignIn { busy: false, error: None };
                                    cx.notify();
                                }
                                ExplorerEvent::SessionExpired => {
                                    this.screen = Screen::SignIn {
                                        busy: false,
                                        error: Some("Please sign in again.".into()),
                                    };
                                    let _ = window;
                                    cx.notify();
                                }
                            }
                        });
                        this._subs = vec![sub];
                        explorer.update(cx, |e, cx| e.focus_list(window, cx));
                        this.screen = Screen::Explorer(explorer);
                    }
                    Err(e) if e.kind == ErrorKind::SignIn => {
                        this.screen = Screen::SignIn { busy: false, error: None };
                    }
                    Err(e) => this.screen = Screen::Problem { message: e.message },
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn sign_in(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.screen = Screen::SignIn { busy: true, error: None };
        cx.notify();
        let tokens = self.api.tokens.clone();
        // The browser has to be opened from the UI thread; the auth task sends the URL back over a channel.
        let (tx, rx) = futures::channel::oneshot::channel::<String>();
        cx.spawn(async move |_, cx| {
            if let Ok(url) = rx.await {
                cx.update(|cx| cx.open_url(&url));
            }
        })
        .detach();
        cx.spawn_in(window, async move |this, cx| {
            let result = on_rt(async move {
                tokens
                    .sign_in(move |url| {
                        let _ = tx.send(url);
                    })
                    .await
            })
            .await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(()) => {
                    window.activate_window();
                    this.start(window, cx)
                }
                Err(e) => {
                    tracing::warn!("sign-in failed: {e:#}");
                    let why = e.downcast_ref::<crate::auth::SignInRefused>().map(|r| r.0.as_str());
                    let message = match why {
                        Some("denied") => {
                            "That account isn't invited to Whagons Drive. Try again with an approved Whagons account."
                        }
                        Some("cancelled") => "Sign-in was cancelled. Press the button to try again.",
                        Some("unverified") => "Google didn't confirm that account's email. Try another account.",
                        _ => "Sign-in didn't finish. Please try again.",
                    };
                    this.screen = Screen::SignIn { busy: false, error: Some(message.into()) };
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn render_center(&self, content: impl IntoElement, cx: &mut Context<Self>) -> Div {
        let theme = cx.theme();
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .bg(theme.sidebar)
            .child(content)
    }

    fn logo(cx: &App) -> impl IntoElement {
        let theme = cx.theme();
        div()
            .size(px(72.))
            .rounded(px(20.))
            .bg(theme.primary.opacity(0.15))
            .flex()
            .items_center()
            .justify_center()
            .child(Icon::new(IconName::Cloud).size(px(40.)).text_color(theme.primary))
    }
}

impl Render for CubbyApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let _ = window;
        match &self.screen {
            Screen::Explorer(e) => div().size_full().child(e.clone()),
            Screen::Loading => self.render_center(
                v_flex()
                    .gap_4()
                    .items_center()
                    .child(Self::logo(cx))
                    .child(h_flex().gap_2().items_center().child(Spinner::new()).child(
                        div().text_color(cx.theme().muted_foreground).child("Opening your files…"),
                    )),
                cx,
            ),
            Screen::Problem { message } => {
                let message = message.clone();
                self.render_center(
                    v_flex()
                        .gap_4()
                        .items_center()
                        .max_w(px(420.))
                        .child(Self::logo(cx))
                        .child(div().text_xl().font_semibold().child(format!("Can't open {}", self.cfg.app_name)))
                        .child(
                            div()
                                .text_center()
                                .text_color(cx.theme().muted_foreground)
                                .child(message),
                        )
                        .child(
                            Button::new("retry")
                                .primary()
                                .large()
                                .icon(IconName::RefreshCw)
                                .label("Try again")
                                .on_click(cx.listener(|this, _, window, cx| this.start(window, cx))),
                        ),
                    cx,
                )
            }
            Screen::SignIn { busy, error } => {
                let busy = *busy;
                let error = error.clone();
                let theme = cx.theme();
                let card = v_flex()
                    .w(px(400.))
                    .p_8()
                    .gap_5()
                    .items_center()
                    .rounded(px(16.))
                    .bg(theme.background)
                    .border_1()
                    .border_color(theme.border)
                    .shadow_lg()
                    .child(Self::logo(cx))
                    .child(
                        v_flex()
                            .items_center()
                            .gap_1()
                            .child(div().text_2xl().font_semibold().child(format!("Welcome to {}", self.cfg.app_name)))
                            .child(
                                div()
                                    .text_color(theme.muted_foreground)
                                    .text_center()
                                    .child("Browse your drive and sync local folders on Mac, Linux, and Windows."),
                            ),
                    )
                    .child(
                        Button::new("google")
                            .primary()
                            .large()
                            .w_full()
                            .icon(IconName::LogIn)
                            .label(if busy { "Waiting for the browser…" } else { "Sign in to Whagons Drive" })
                            .loading(busy)
                            .disabled(busy)
                            .on_click(cx.listener(|this, _, window, cx| this.sign_in(window, cx))),
                    )
                    .when(busy, |el| {
                        el.child(
                            div()
                                .text_sm()
                                .text_center()
                                .text_color(theme.muted_foreground)
                                .child("A browser window opened. Sign in with Google or your passkey and approve the desktop app, then come back here."),
                        )
                    })
                    .when_some(error, |el, err| {
                        el.child(
                            h_flex()
                                .gap_2()
                                .items_center()
                                .text_sm()
                                .text_color(theme.danger)
                                .child(Icon::new(IconName::CircleAlert).small())
                                .child(err),
                        )
                    });
                self.render_center(card, cx)
            }
        }
    }
}
