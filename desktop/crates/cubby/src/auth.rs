//! Sign-in through the Cubby server. The app never talks to Google and holds no client secret:
//!
//! 1. It listens on `http://127.0.0.1:<random port>/cb` and opens the browser at
//!    `<server>/auth/login?app_redirect=…&state=…&code_challenge=<S256>`.
//! 2. The server runs Google sign-in, checks the allowlist and sends the browser back to `/cb?code=…&state=…`
//!    (or `error=…`). The loopback page then sends the browser on to `<server>/auth/result?why=…`.
//! 3. The app redeems the code with its PKCE verifier at `POST /auth/token` for a Cubby session: a short-lived
//!    access token (the API bearer) and a long-lived refresh token, kept in `~/.config/cubby/session.json`
//!    (mode 0600). Signing out ends the session on the server and deletes the file.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use cubby_proto::{LogoutRequest, TokenRequest, TokenResponse};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use crate::config::{Config, config_dir};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Session {
    refresh_token: String,
    #[serde(default)]
    email: Option<String>,
}

/// Supplies bearer tokens for the API.
pub enum TokenSource {
    /// Development: a fixed dev token.
    Static(String),
    Server(ServerAuth),
}

pub struct ServerAuth {
    server: String,
    http: reqwest::Client,
    state: Mutex<AuthState>,
}

#[derive(Default)]
struct AuthState {
    refresh_token: Option<String>,
    access: Option<(String, u64)>,
}

fn session_path() -> PathBuf {
    config_dir().join("session.json")
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn random(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::rng().fill_bytes(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}

/// PKCE S256 challenge of a verifier.
pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// The sign-in URL the browser opens.
pub fn login_url(server: &str, app_redirect: &str, state: &str, challenge: &str) -> anyhow::Result<String> {
    let mut url = url::Url::parse(&format!("{server}/auth/login"))?;
    url.query_pairs_mut()
        .append_pair("app_redirect", app_redirect)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.to_string())
}

impl TokenSource {
    pub fn from_config(cfg: &Config, http: reqwest::Client) -> Arc<Self> {
        if let Some(t) = cfg.dev_token.clone().filter(|t| !t.is_empty()) {
            return Arc::new(TokenSource::Static(t));
        }
        let session = load_session();
        Arc::new(TokenSource::Server(ServerAuth {
            server: cfg.server_url.clone(),
            http,
            state: Mutex::new(AuthState { refresh_token: session.map(|s| s.refresh_token), access: None }),
        }))
    }

    /// True if we can get a token without user interaction.
    pub async fn has_session(&self) -> bool {
        match self {
            TokenSource::Static(_) => true,
            TokenSource::Server(s) => s.state.lock().await.refresh_token.is_some(),
        }
    }

    /// A valid bearer token. `force_refresh` after the server answered 401.
    pub async fn token(&self, force_refresh: bool) -> anyhow::Result<String> {
        match self {
            TokenSource::Static(t) => Ok(t.clone()),
            TokenSource::Server(s) => s.access_token(force_refresh).await,
        }
    }

    pub async fn sign_out(&self) {
        if let TokenSource::Server(s) = self {
            let mut st = s.state.lock().await;
            if let Some(rt) = st.refresh_token.take() {
                // Best effort: end the session on the server so a copied file is useless.
                let _ = s
                    .http
                    .post(format!("{}/auth/logout", s.server))
                    .json(&LogoutRequest { refresh_token: Some(rt) })
                    .send()
                    .await;
            }
            st.access = None;
            let _ = std::fs::remove_file(session_path());
        }
    }

    /// Runs the interactive sign-in: opens the browser via `open_url` and waits for it to come back.
    pub async fn sign_in(&self, open_url: impl FnOnce(String)) -> anyhow::Result<()> {
        match self {
            TokenSource::Static(_) => Ok(()),
            TokenSource::Server(s) => s.sign_in(open_url).await,
        }
    }
}

/// Why the browser came back without a code (the server's `error=`).
#[derive(Debug)]
pub struct SignInRefused(pub String);

impl std::fmt::Display for SignInRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "sign-in refused: {}", self.0)
    }
}

impl std::error::Error for SignInRefused {}

impl ServerAuth {
    async fn access_token(&self, force_refresh: bool) -> anyhow::Result<String> {
        let mut st = self.state.lock().await;
        if !force_refresh
            && let Some((tok, exp)) = &st.access
            && *exp > now() + 60
        {
            return Ok(tok.clone());
        }
        let refresh = st.refresh_token.clone().ok_or_else(|| anyhow!("not signed in"))?;
        let resp = self
            .http
            .post(format!("{}/auth/token", self.server))
            .json(&TokenRequest::RefreshToken { refresh_token: refresh })
            .send()
            .await
            .context("refreshing the session")?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED || resp.status() == reqwest::StatusCode::FORBIDDEN {
            // Ended on the server (signed out elsewhere, revoked, or no longer invited): show the login screen.
            tracing::warn!("session refresh refused: HTTP {}", resp.status());
            st.refresh_token = None;
            st.access = None;
            let _ = std::fs::remove_file(session_path());
            bail!("session ended");
        }
        let tr: TokenResponse = resp.error_for_status()?.json().await?;
        st.access = Some((tr.access_token.clone(), now() + tr.expires_in));
        Ok(tr.access_token)
    }

    async fn sign_in(&self, open_url: impl FnOnce(String)) -> anyhow::Result<()> {
        if self.server.is_empty() {
            bail!("server_url is not configured");
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let app_redirect = format!("http://127.0.0.1:{port}/cb");
        let verifier = random(32);
        let state = random(24);
        open_url(login_url(&self.server, &app_redirect, &state, &challenge(&verifier))?);

        // Wait for the browser to come back (10 minutes max). Ignore stray requests like /favicon.ico.
        let server = self.server.clone();
        let code = tokio::time::timeout(Duration::from_secs(600), async {
            loop {
                let (mut sock, _) = listener.accept().await?;
                let mut req = vec![0u8; 8192];
                let n = sock.read(&mut req).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let parsed = url::Url::parse(&format!("http://localhost{target}"))?;
                let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
                if parsed.path() != "/cb" || q.get("state") != Some(&state) {
                    let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                }
                let why = match (q.get("code"), q.get("error")) {
                    (Some(_), None) => "ok".to_string(),
                    (_, Some(e)) => e.clone(),
                    (None, None) => "failed".to_string(),
                };
                // Send the browser to the server's friendly result page.
                let location = format!("{server}/auth/result?why={}", url::form_urlencoded::byte_serialize(why.as_bytes()).collect::<String>());
                let resp = format!(
                    "HTTP/1.1 303 See Other\r\nLocation: {location}\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
                return match q.get("code") {
                    Some(code) if why == "ok" => Ok::<_, anyhow::Error>(code.clone()),
                    _ => Err(SignInRefused(why).into()),
                };
            }
        })
        .await
        .map_err(|_| anyhow!("sign-in timed out"))??;

        let resp = self
            .http
            .post(format!("{}/auth/token", self.server))
            .json(&TokenRequest::AuthorizationCode { code, code_verifier: verifier })
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            bail!("redeeming the sign-in code failed: HTTP {status}");
        }
        let tr: TokenResponse = resp.json().await?;
        let refresh = tr.refresh_token.ok_or_else(|| anyhow!("server returned no refresh token"))?;
        save_session(&Session { refresh_token: refresh.clone(), email: Some(tr.email) })?;
        let mut st = self.state.lock().await;
        st.refresh_token = Some(refresh);
        st.access = Some((tr.access_token, now() + tr.expires_in));
        Ok(())
    }
}

fn load_session() -> Option<Session> {
    let text = std::fs::read_to_string(session_path()).ok()?;
    serde_json::from_str::<Session>(&text).ok().filter(|s| !s.refresh_token.is_empty())
}

fn save_session(s: &Session) -> anyhow::Result<()> {
    let dir = config_dir();
    std::fs::create_dir_all(&dir)?;
    let path = session_path();
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(s)?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&data)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    std::fs::write(&tmp, &data)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_rfc7636_example() {
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn login_url_carries_the_app_request() {
        let u = login_url("https://cubby.example.com", "http://127.0.0.1:5000/cb", "st8te-value", "ch").unwrap();
        let u = url::Url::parse(&u).unwrap();
        assert_eq!(u.path(), "/auth/login");
        let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q["app_redirect"], "http://127.0.0.1:5000/cb");
        assert_eq!(q["state"], "st8te-value");
        assert_eq!(q["code_challenge"], "ch");
        assert_eq!(q["code_challenge_method"], "S256");
    }
}
