// SPDX-License-Identifier: Apache-2.0

//! GitHub device login for Copilot accounts: GitHub shows a code, the user enters it on
//! github.com/login/device with the account already signed in there, and the app receives a
//! token for that account.

use crate::agent::events::ClientEvent;
use crate::app::App;
use reqwest::header::{ACCEPT, AUTHORIZATION, USER_AGENT};
use serde::Deserialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// OAuth app of the GitHub Copilot CLI (`copilot login`). Its `gho_` tokens unlock the
/// CLI model picker; tokens of the editor-plugin GitHub App list no selectable model.
const CLIENT_ID: &str = "Ov23ctDVkRmgkPke0Mmm";
const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const USER_URL: &str = "https://api.github.com/user";
const AGENT: &str = concat!("omnicli/", env!("CARGO_PKG_VERSION"));

/// The login in progress; a newer attempt or a cancel stops the older one.
static CURRENT_ATTEMPT: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceCode {
    pub user_code: String,
    pub verification_uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedIn {
    pub login: String,
    pub token: String,
}

#[derive(Deserialize)]
struct DeviceCodeResponse {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct UserResponse {
    login: String,
}

/// Start a device login; its progress arrives as `GithubLoginCode` then `GithubLoginFinished`.
pub(crate) fn start(app: &App) -> u64 {
    let attempt = CURRENT_ATTEMPT.fetch_add(1, Ordering::SeqCst) + 1;
    let event_tx = app.event_tx.clone();
    tokio::task::spawn_local(async move {
        let code_tx = event_tx.clone();
        let result = run(attempt, |code| {
            let tx = code_tx.clone();
            async move {
                let _ = tx.send(ClientEvent::GithubLoginCode { attempt, code }).await;
            }
        })
        .await;
        if is_current(attempt) {
            let _ = event_tx.send(ClientEvent::GithubLoginFinished { attempt, result }).await;
        }
    });
    attempt
}

/// Stop the login in progress, if any.
pub(crate) fn cancel() {
    CURRENT_ATTEMPT.fetch_add(1, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn start_for_tests() -> u64 {
    CURRENT_ATTEMPT.fetch_add(1, Ordering::SeqCst) + 1
}

pub(crate) fn is_current(attempt: u64) -> bool {
    CURRENT_ATTEMPT.load(Ordering::SeqCst) == attempt
}

async fn run<F, Fut>(attempt: u64, on_code: F) -> Result<SignedIn, String>
where
    F: FnOnce(DeviceCode) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| format!("cannot start the HTTP client: {error}"))?;
    let device: DeviceCodeResponse = client
        .post(DEVICE_CODE_URL)
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, AGENT)
        .form(&[("client_id", CLIENT_ID), ("scope", "read:user")])
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("GitHub did not give a login code: {error}"))?
        .json()
        .await
        .map_err(|error| format!("unexpected GitHub answer: {error}"))?;
    on_code(DeviceCode { user_code: device.user_code, verification_uri: device.verification_uri })
        .await;

    let mut interval = device.interval.max(1);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(device.expires_in);
    let token = loop {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        if !is_current(attempt) {
            return Err("cancelled".to_owned());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err("the code expired; try again".to_owned());
        }
        let answer = client
            .post(ACCESS_TOKEN_URL)
            .header(ACCEPT, "application/json")
            .header(USER_AGENT, AGENT)
            .form(&[
                ("client_id", CLIENT_ID),
                ("device_code", device.device_code.as_str()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ])
            .send()
            .await;
        // A network hiccup while waiting is retried at the next tick.
        let Ok(answer) = answer else { continue };
        let Ok(answer) = answer.json::<TokenResponse>().await else { continue };
        match (answer.access_token, answer.error.as_deref()) {
            (Some(token), _) if !token.is_empty() => break token,
            (_, Some("authorization_pending")) => {}
            (_, Some("slow_down")) => interval = answer.interval.unwrap_or(interval + 5),
            (_, Some("expired_token")) => return Err("the code expired; try again".to_owned()),
            (_, Some("access_denied")) => return Err("the login was denied on GitHub".to_owned()),
            (_, error) => {
                return Err(answer
                    .error_description
                    .or_else(|| error.map(str::to_owned))
                    .unwrap_or_else(|| "GitHub returned no token".to_owned()));
            }
        }
    };

    let user: UserResponse = client
        .get(USER_URL)
        .header(ACCEPT, "application/vnd.github+json")
        .header(USER_AGENT, AGENT)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("cannot read the GitHub account: {error}"))?
        .json()
        .await
        .map_err(|error| format!("unexpected GitHub answer: {error}"))?;
    Ok(SignedIn { login: user.login, token })
}
