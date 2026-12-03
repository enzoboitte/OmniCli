// SPDX-License-Identifier: Apache-2.0

//! Full-screen `/providers` view: list the AI providers and add, edit or remove
//! accounts with the keyboard only. Keys are typed in a masked field and saved in
//! `provider-secrets.json`.

use crate::agent::wire::ProviderKind;
use crate::app::App;
use crate::app::github_login::{self, DeviceCode, SignedIn};
use crate::app::providers::{self, AuthMethod, SavedProvider, SecretUse};
use crate::app::slash::provider_commands::{kind_label, kind_token, load_saved, store};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

pub(crate) const KINDS: [ProviderKind; 7] = [
    ProviderKind::Anthropic,
    ProviderKind::GithubCopilot,
    ProviderKind::LibreChat,
    ProviderKind::OpenAi,
    ProviderKind::Gemini,
    ProviderKind::Ollama,
    ProviderKind::LlamaCpp,
];
/// One row of the provider list.
pub(crate) struct ProviderRow {
    pub name: String,
    pub label: String,
    pub target: String,
    pub state: String,
    pub message: Option<String>,
    pub models: Option<usize>,
    pub active: bool,
    /// Saved by the user, so it can be edited or removed.
    pub saved: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ListAction {
    Add,
    Reconnect,
    Close,
}

pub(crate) const LIST_ACTIONS: [(ListAction, &str); 3] = [
    (ListAction::Add, "Add an account"),
    (ListAction::Reconnect, "Reconnect all providers"),
    (ListAction::Close, "Close"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FormRow {
    Name,
    Auth,
    Target,
    Key,
    Save,
    Remove,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProviderForm {
    pub kind: ProviderKind,
    /// The saved name when editing; `None` when adding.
    pub editing: Option<String>,
    pub name: String,
    pub target: String,
    pub key: String,
    /// Account or API key, for kinds that offer both.
    pub auth: AuthMethod,
    /// A Copilot account already signed in on github.com: saving keeps its token.
    pub signed_in: bool,
    /// The edited provider already has a saved key: an empty key keeps it.
    pub key_saved: bool,
}

impl ProviderForm {
    fn saved(&self) -> SavedProvider {
        SavedProvider {
            name: self.name.clone(),
            kind: self.kind,
            base_url: None,
            account: None,
            auth: providers::offers_account(self.kind).then_some(self.auth),
            context_window: None,
        }
    }

    pub(crate) fn rows(&self) -> Vec<FormRow> {
        let mut rows = vec![FormRow::Name];
        if providers::offers_account(self.kind) {
            rows.push(FormRow::Auth);
        }
        let account = providers::offers_account(self.kind) && self.auth == AuthMethod::Account;
        // Claude has no target; a Copilot account gets its login and token from github.com.
        if !matches!(self.kind, ProviderKind::Anthropic | ProviderKind::GithubCopilot) {
            rows.push(FormRow::Target);
        }
        let github_account = self.kind == ProviderKind::GithubCopilot && account;
        if self.saved().secret_use() != SecretUse::Unused && !github_account {
            rows.push(FormRow::Key);
        }
        rows.push(FormRow::Save);
        if self.editing.is_some() {
            rows.push(FormRow::Remove);
        }
        rows.push(FormRow::Cancel);
        rows
    }

    pub(crate) fn target_label(&self) -> &'static str {
        match self.kind {
            ProviderKind::GithubCopilot => "GitHub login",
            ProviderKind::LibreChat => "Agents API URL",
            _ => "Base URL",
        }
    }

    pub(crate) fn auth_choice_label(&self) -> &'static str {
        match (self.kind, self.auth) {
            (ProviderKind::GithubCopilot, AuthMethod::Account) => "GitHub account (github.com)",
            (ProviderKind::GithubCopilot, AuthMethod::ApiKey) => "GitHub token",
            (_, AuthMethod::Account) => "Claude account (subscription)",
            (_, AuthMethod::ApiKey) => "Anthropic API key",
        }
    }

    /// Saving signs in on github.com first: a Copilot account without its token yet.
    pub(crate) fn needs_github_login(&self) -> bool {
        self.kind == ProviderKind::GithubCopilot
            && self.auth == AuthMethod::Account
            && !self.signed_in
    }

    fn toggle_auth(&mut self) {
        self.auth = match self.auth {
            AuthMethod::Account => AuthMethod::ApiKey,
            AuthMethod::ApiKey => AuthMethod::Account,
        };
    }

    pub(crate) fn target_hint(&self) -> &'static str {
        match self.kind {
            ProviderKind::GithubCopilot => {
                "Empty: the GitHub account already logged in on this computer"
            }
            ProviderKind::LibreChat => "Required: https://<your LibreChat host>/api/agents/v1",
            ProviderKind::OpenAi => "Empty: the OpenAI API",
            ProviderKind::Ollama => "Empty: local Ollama (http://localhost:11434)",
            ProviderKind::LlamaCpp => "Required: http://127.0.0.1:8080/v1 or your server URL",
            ProviderKind::Gemini => "Empty: the Gemini API (OpenAI compatible)",
            ProviderKind::Anthropic => "",
        }
    }

    pub(crate) fn key_label(&self) -> &'static str {
        if self.kind == ProviderKind::GithubCopilot { "GitHub token" } else { "API key" }
    }

    pub(crate) fn key_hint(&self) -> String {
        match (self.kind, self.key_saved, self.saved().secret_use()) {
            (_, true, _) => "Saved. Empty: keep it".to_owned(),
            (ProviderKind::GithubCopilot, false, _) => {
                "Required: gho_, ghp_ or github_pat_ with Copilot access".to_owned()
            }
            (ProviderKind::Anthropic, false, _) => "Required: sk-ant-...".to_owned(),
            (_, false, SecretUse::Optional) => {
                "Optional: only if the server requires one".to_owned()
            }
            _ => "Required".to_owned(),
        }
    }

    fn field_mut(&mut self, row: FormRow) -> Option<&mut String> {
        match row {
            FormRow::Name if self.editing.is_none() => Some(&mut self.name),
            FormRow::Target => Some(&mut self.target),
            FormRow::Key => Some(&mut self.key),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Screen {
    List,
    Kinds,
    Form(ProviderForm),
    ConfirmRemove(ProviderForm),
    /// Waiting for the code typed on github.com/login/device.
    GithubLogin {
        form: ProviderForm,
        code: Option<DeviceCode>,
        attempt: u64,
    },
}

pub(crate) const GITHUB_LOGIN_ACTIONS: [&str; 2] = ["Open the page again", "Cancel"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProvidersView {
    pub screen: Screen,
    pub selected: usize,
    pub message: Option<(String, bool)>,
}

pub(crate) fn open(app: &mut App) {
    app.providers_view = Some(ProvidersView { screen: Screen::List, selected: 0, message: None });
    crate::app::view::set_fullscreen_view(app, crate::app::FullscreenView::Providers);
}

fn close(app: &mut App) {
    app.providers_view = None;
    crate::app::view::set_chat_surface(app);
}

/// Saved providers first, then providers reported by the bridge only (Claude, auto-detected).
pub(crate) fn rows(app: &App) -> Vec<ProviderRow> {
    let statuses = &app.sdk_inventory.providers;
    let status_of = |name: &str| statuses.iter().find(|status| status.name == name);
    let mut rows: Vec<ProviderRow> = load_saved(app)
        .into_iter()
        .map(|provider| {
            let status = status_of(&provider.name);
            ProviderRow {
                label: kind_label(provider.kind).to_owned(),
                target: provider.account.or(provider.base_url).unwrap_or_default(),
                state: status.map_or_else(|| "not connected".to_owned(), |s| s.state.clone()),
                message: status.and_then(|s| s.message.clone()),
                models: status.map(|s| s.model_count),
                active: status.is_some_and(|s| s.active),
                saved: true,
                name: provider.name,
            }
        })
        .collect();
    for status in statuses {
        if rows.iter().any(|row| row.name == status.name) {
            continue;
        }
        let mut label = status.label.clone();
        if status.detected {
            label.push_str(" (auto)");
        }
        rows.push(ProviderRow {
            name: status.name.clone(),
            label,
            target: status.account.clone().or_else(|| status.base_url.clone()).unwrap_or_default(),
            state: status.state.clone(),
            message: status.message.clone(),
            models: Some(status.model_count),
            active: status.active,
            saved: false,
        });
    }
    rows
}

fn row_count(app: &App, view: &ProvidersView) -> usize {
    match &view.screen {
        Screen::List => rows(app).len() + LIST_ACTIONS.len(),
        Screen::Kinds => KINDS.len() + 1,
        Screen::Form(form) => form.rows().len(),
        Screen::ConfirmRemove(_) => 2,
        Screen::GithubLogin { .. } => GITHUB_LOGIN_ACTIONS.len(),
    }
}

fn set_screen(view: &mut ProvidersView, screen: Screen) {
    view.screen = screen;
    view.selected = 0;
}

pub(crate) fn handle_paste(app: &mut App, text: &str) -> bool {
    let Some(view) = app.providers_view.as_mut() else { return false };
    let Screen::Form(form) = &mut view.screen else { return false };
    let Some(row) = form.rows().get(view.selected).copied() else { return false };
    let Some(field) = form.field_mut(row) else { return false };
    field.extend(text.chars().filter(|ch| !ch.is_control()));
    true
}

pub(crate) fn handle_key(app: &mut App, key: KeyEvent) {
    let Some(mut view) = app.providers_view.take() else {
        crate::app::view::set_chat_surface(app);
        return;
    };
    let total = row_count(app, &view);
    let typing = matches!(&view.screen, Screen::Form(form)
        if form.rows().get(view.selected).is_some_and(|row| form.clone().field_mut(*row).is_some()));
    match (key.code, key.modifiers) {
        (KeyCode::Esc, _) => {
            match view.screen.clone() {
                Screen::List => {
                    close(app);
                    return;
                }
                Screen::ConfirmRemove(form) => set_screen(&mut view, Screen::Form(form)),
                Screen::GithubLogin { form, .. } => {
                    github_login::cancel();
                    set_screen(&mut view, Screen::Form(form));
                }
                Screen::Kinds | Screen::Form(_) => set_screen(&mut view, Screen::List),
            }
            view.message = None;
        }
        (KeyCode::Up | KeyCode::BackTab, _) => {
            view.selected = if view.selected == 0 { total - 1 } else { view.selected - 1 };
        }
        (KeyCode::Down | KeyCode::Tab, _) => {
            view.selected = (view.selected + 1) % total.max(1);
        }
        (KeyCode::Left | KeyCode::Right | KeyCode::Char(' '), _) if on_auth_row(&view) => {
            if let Screen::Form(form) = &mut view.screen {
                form.toggle_auth();
            }
        }
        (KeyCode::Enter, _) => {
            if !activate(app, &mut view) {
                return;
            }
        }
        (KeyCode::Backspace, _) if typing => {
            if let Screen::Form(form) = &mut view.screen
                && let Some(row) = form.rows().get(view.selected).copied()
                && let Some(field) = form.field_mut(row)
            {
                field.pop();
            }
        }
        (KeyCode::Char(ch), KeyModifiers::NONE | KeyModifiers::SHIFT) if typing => {
            if let Screen::Form(form) = &mut view.screen
                && let Some(row) = form.rows().get(view.selected).copied()
                && let Some(field) = form.field_mut(row)
            {
                field.push(ch);
            }
        }
        _ => {}
    }
    app.providers_view = Some(view);
}

/// Enter on the selected row. Returns false when the view was closed.
fn activate(app: &mut App, view: &mut ProvidersView) -> bool {
    view.message = None;
    match view.screen.clone() {
        Screen::List => {
            let rows = rows(app);
            if let Some(row) = rows.get(view.selected) {
                let saved = load_saved(app).into_iter().find(|p| p.name == row.name);
                match saved {
                    Some(provider) => {
                        let key_saved =
                            providers::has_secret(store(app).as_deref(), &provider.name);
                        set_screen(view, Screen::Form(edit_form(provider, key_saved)));
                    }
                    None => {
                        view.message = Some((
                            format!(
                                "`{}` is built in or auto-detected and cannot be edited here.",
                                row.name
                            ),
                            false,
                        ));
                    }
                }
                return true;
            }
            match LIST_ACTIONS.get(view.selected - rows.len()).map(|(action, _)| *action) {
                Some(ListAction::Add) => set_screen(view, Screen::Kinds),
                Some(ListAction::Reconnect) => {
                    view.message = Some(match reconnect(app) {
                        Ok(()) => ("Reconnecting every provider.".to_owned(), false),
                        Err(error) => (error, true),
                    });
                }
                Some(ListAction::Close) | None => {
                    close(app);
                    return false;
                }
            }
        }
        Screen::Kinds => match KINDS.get(view.selected) {
            Some(kind) => {
                let form = ProviderForm {
                    kind: *kind,
                    editing: None,
                    name: suggested_name(app, *kind),
                    target: String::new(),
                    key: String::new(),
                    auth: AuthMethod::Account,
                    signed_in: false,
                    key_saved: false,
                };
                set_screen(view, Screen::Form(form));
            }
            None => set_screen(view, Screen::List),
        },
        Screen::Form(form) => match form.rows().get(view.selected).copied() {
            Some(FormRow::Name | FormRow::Target | FormRow::Key) => {
                view.selected += 1;
            }
            Some(FormRow::Auth) => {
                if let Screen::Form(form) = &mut view.screen {
                    form.toggle_auth();
                }
            }
            Some(FormRow::Save) if form.needs_github_login() => match check_name(app, &form) {
                Ok(()) => {
                    let attempt = github_login::start(app);
                    set_screen(view, Screen::GithubLogin { form, code: None, attempt });
                    view.message = Some(("Asking GitHub for a login code...".to_owned(), false));
                }
                Err(error) => view.message = Some((error, true)),
            },
            Some(FormRow::Save) => match save(app, &form) {
                Ok(message) => {
                    set_screen(view, Screen::List);
                    view.message = Some((message, false));
                }
                Err(error) => view.message = Some((error, true)),
            },
            Some(FormRow::Remove) => set_screen(view, Screen::ConfirmRemove(form)),
            Some(FormRow::Cancel) | None => set_screen(view, Screen::List),
        },
        Screen::GithubLogin { form, code, .. } => github_login_action(view, form, code),
        Screen::ConfirmRemove(form) => {
            if view.selected == 0 {
                let name = form.editing.clone().unwrap_or_default();
                let result = remove(app, &name);
                set_screen(view, Screen::List);
                view.message = Some(match result {
                    Ok(()) => (format!("Removed `{name}` and forgot its key."), false),
                    Err(error) => (error, true),
                });
            } else {
                set_screen(view, Screen::Form(form));
            }
        }
    }
    true
}

fn github_login_action(view: &mut ProvidersView, form: ProviderForm, code: Option<DeviceCode>) {
    if view.selected == 0 {
        if let Some(code) = code {
            show_code(view, &code);
        }
    } else {
        github_login::cancel();
        set_screen(view, Screen::Form(form));
    }
}

fn on_auth_row(view: &ProvidersView) -> bool {
    matches!(&view.screen, Screen::Form(form) if form.rows().get(view.selected) == Some(&FormRow::Auth))
}

fn edit_form(provider: SavedProvider, key_saved: bool) -> ProviderForm {
    let auth = provider.auth.unwrap_or(
        if provider.kind == ProviderKind::GithubCopilot && provider.account.is_none() && key_saved {
            AuthMethod::ApiKey
        } else {
            AuthMethod::Account
        },
    );
    ProviderForm {
        kind: provider.kind,
        target: provider.account.or(provider.base_url).unwrap_or_default(),
        signed_in: provider.kind == ProviderKind::GithubCopilot
            && provider.auth == Some(AuthMethod::Account)
            && key_saved,
        key_saved,
        editing: Some(provider.name.clone()),
        name: provider.name,
        key: String::new(),
        auth,
    }
}

fn suggested_name(app: &App, kind: ProviderKind) -> String {
    let base = kind_token(kind);
    let saved = load_saved(app);
    let taken = |name: &str| {
        saved.iter().any(|p| p.name == name)
            || app.sdk_inventory.providers.iter().any(|status| status.name == name)
    };
    if !taken(base) {
        return base.to_owned();
    }
    (2..1000).map(|index| format!("{base}-{index}")).find(|name| !taken(name)).unwrap_or_default()
}

fn check_name(app: &App, form: &ProviderForm) -> Result<(), String> {
    let name = form.name.trim();
    providers::validate_name(name).map_err(|error| format!("Invalid name: {error}."))?;
    if form.editing.is_none() && load_saved(app).iter().any(|p| p.name == name) {
        return Err(format!("`{name}` already exists. Choose another name."));
    }
    Ok(())
}

pub(crate) fn github_login_event(app: &mut App, event: crate::agent::events::ClientEvent) {
    use crate::agent::events::ClientEvent;
    match event {
        ClientEvent::GithubLoginCode { attempt, code } => github_login_code(app, attempt, code),
        ClientEvent::GithubLoginFinished { attempt, result } => {
            github_login_finished(app, attempt, result);
        }
        _ => {}
    }
}

/// GitHub gave the login code: open the page and show the code.
fn github_login_code(app: &mut App, attempt: u64, code: DeviceCode) {
    let Some(view) = app.providers_view.as_mut() else { return };
    if !matches!(&view.screen, Screen::GithubLogin { attempt: current, .. } if *current == attempt)
    {
        return;
    }
    show_code(view, &code);
    if let Screen::GithubLogin { code: slot, .. } = &mut view.screen {
        *slot = Some(code);
    }
}

fn show_code(view: &mut ProvidersView, code: &DeviceCode) {
    let opened = crate::app::config::mcp::auth::open_url_in_browser(&code.verification_uri).is_ok();
    let copied = crate::app::clipboard::copy_text(&code.user_code).is_ok();
    view.message = Some((
        match (opened, copied) {
            (true, true) => "Browser opened, code copied: paste it on the GitHub page.".to_owned(),
            (true, false) => "Browser opened: type the code on the GitHub page.".to_owned(),
            (false, _) => format!("Open {} and type the code.", code.verification_uri),
        },
        false,
    ));
}

/// The device login ended: save the account with its token, or go back to the form.
fn github_login_finished(app: &mut App, attempt: u64, result: Result<SignedIn, String>) {
    let Some(mut view) = app.providers_view.take() else { return };
    let Screen::GithubLogin { form, attempt: current, .. } = view.screen.clone() else {
        app.providers_view = Some(view);
        return;
    };
    if current != attempt {
        app.providers_view = Some(view);
        return;
    }
    match result {
        Ok(signed_in) => {
            let name = form.name.trim().to_owned();
            let form = ProviderForm {
                target: signed_in.login.clone(),
                signed_in: true,
                key_saved: true,
                ..form
            };
            let outcome = providers::set_secret(store(app).as_deref(), &name, &signed_in.token)
                .map_err(|error| format!("Token not saved: {error}."))
                .and_then(|()| save(app, &form));
            match outcome {
                Ok(message) => {
                    set_screen(&mut view, Screen::List);
                    view.message =
                        Some((format!("Signed in as {}. {message}", signed_in.login), false));
                }
                Err(error) => {
                    set_screen(&mut view, Screen::Form(form));
                    view.message = Some((error, true));
                }
            }
        }
        Err(error) => {
            set_screen(&mut view, Screen::Form(form));
            view.message = Some((format!("GitHub login failed: {error}."), true));
        }
    }
    app.providers_view = Some(view);
}

fn save(app: &mut App, form: &ProviderForm) -> Result<String, String> {
    check_name(app, form)?;
    let name = form.name.trim().to_owned();
    let store = store(app);
    let mut saved = providers::load(store.as_deref());
    let rows = form.rows();
    let github_account =
        form.kind == ProviderKind::GithubCopilot && form.auth == AuthMethod::Account;
    let target =
        if rows.contains(&FormRow::Target) || github_account { form.target.trim() } else { "" };
    if target.is_empty() && form.kind == ProviderKind::LibreChat {
        return Err("The Agents API URL of the LibreChat instance is required.".to_owned());
    }
    if target.is_empty() && form.kind == ProviderKind::LlamaCpp {
        return Err(
            "The URL of the llama.cpp server is required (for example http://127.0.0.1:8080/v1)."
                .to_owned(),
        );
    }
    let target = (!target.is_empty()).then(|| target.to_owned());
    let (base_url, account) = if form.kind == ProviderKind::GithubCopilot {
        (None, target)
    } else {
        if let Some(url) = target.as_deref()
            && !(url.starts_with("http://") || url.starts_with("https://"))
        {
            return Err(format!("`{url}` is not an http(s) URL."));
        }
        (target, None)
    };
    // The form does not edit the context window: an edit keeps the one set in `providers.json`.
    let context_window = form
        .editing
        .as_deref()
        .and_then(|editing| saved.iter().find(|p| p.name == editing))
        .and_then(|p| p.context_window);
    let provider =
        SavedProvider { name: name.clone(), base_url, account, context_window, ..form.saved() };
    let key = if rows.contains(&FormRow::Key) { form.key.trim() } else { "" };
    if provider.needs_secret() && key.is_empty() && !providers::has_secret(store.as_deref(), &name)
    {
        return Err(format!("The {} is required.", form.key_label()));
    }
    if form.kind == ProviderKind::Anthropic
        && saved.iter().any(|p| p.kind == ProviderKind::Anthropic && p.name != name)
    {
        return Err(
            "A Claude entry already exists: edit it to switch between account and API key."
                .to_owned(),
        );
    }
    match saved.iter().position(|p| p.name == name) {
        Some(index) => saved[index] = provider.clone(),
        None => saved.push(provider.clone()),
    }
    providers::save(store.as_deref(), &saved)
        .map_err(|error| format!("Cannot save the provider: {error}."))?;
    if !key.is_empty() {
        providers::set_secret(store.as_deref(), &name, key)
            .map_err(|error| format!("Key not saved: {error}."))?;
    } else if provider.secret_use() == SecretUse::Unused {
        providers::delete_secret(store.as_deref(), &name)
            .map_err(|error| format!("Key not deleted: {error}."))?;
    }
    let verb = if form.editing.is_some() { "Updated" } else { "Added" };
    Ok(match reconnect(app) {
        Ok(()) => format!("{verb} `{name}` ({}). Connecting.", kind_label(form.kind)),
        Err(error) => format!("{verb} `{name}`. {error}"),
    })
}

fn remove(app: &mut App, name: &str) -> Result<(), String> {
    let store = store(app);
    let mut saved = providers::load(store.as_deref());
    let Some(index) = saved.iter().position(|p| p.name == name) else {
        return Err(format!("No saved provider `{name}`."));
    };
    saved.remove(index);
    providers::save(store.as_deref(), &saved)
        .map_err(|error| format!("Cannot save the providers: {error}."))?;
    providers::delete_secret(store.as_deref(), name)
        .map_err(|error| format!("Cannot delete the key: {error}."))?;
    let _ = reconnect(app);
    Ok(())
}

fn reconnect(app: &App) -> Result<(), String> {
    let Some(conn) = app.session_runtime.conn.as_ref() else {
        return Err("Providers connect when the session starts.".to_owned());
    };
    conn.configure_providers(providers::endpoints(store(app).as_deref()))
        .map_err(|error| format!("Cannot reach the bridge: {error}."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::wire::BridgeCommand;
    use crate::app::test_support::app_with_connection;

    fn press(app: &mut App, code: KeyCode) {
        handle_key(app, KeyEvent::new(code, KeyModifiers::NONE));
    }

    fn type_text(app: &mut App, text: &str) {
        for ch in text.chars() {
            press(app, KeyCode::Char(ch));
        }
    }

    #[test]
    fn a_llama_cpp_server_is_saved_only_with_its_url() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, _rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        open(&mut app);
        press(&mut app, KeyCode::Enter);
        // Kinds: llama.cpp is the seventh.
        for _ in 0..6 {
            press(&mut app, KeyCode::Down);
        }
        press(&mut app, KeyCode::Enter);
        // Name, empty Base URL, optional API key, Save.
        press(&mut app, KeyCode::Down);
        for _ in 0..3 {
            press(&mut app, KeyCode::Enter);
        }
        assert!(load_saved(&app).is_empty(), "an empty URL has no server to reach");
        let message = app.providers_view.as_ref().and_then(|view| view.message.clone());
        assert!(
            message.clone().is_some_and(|(text, error)| error && text.contains("llama.cpp")),
            "{message:?}"
        );

        let Some(Screen::Form(mut form)) =
            app.providers_view.as_ref().map(|view| view.screen.clone())
        else {
            panic!("the form stays open");
        };
        assert_eq!(form.kind, ProviderKind::LlamaCpp);
        form.target = "https://llm.example/v1".to_owned();
        let saved = save(&mut app, &form).map(|_| load_saved(&app));
        assert_eq!(
            saved.ok().and_then(|s| s.first()?.base_url.clone()).as_deref(),
            Some("https://llm.example/v1")
        );
    }

    #[test]
    fn an_account_is_added_edited_and_removed_from_the_full_screen_view() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, mut rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        open(&mut app);
        assert_eq!(app.surface_mode.fullscreen_view(), Some(crate::app::FullscreenView::Providers));

        // List: Add, Reconnect, Close.
        press(&mut app, KeyCode::Enter);
        // Kinds: Ollama is the sixth.
        for _ in 0..5 {
            press(&mut app, KeyCode::Down);
        }
        press(&mut app, KeyCode::Enter);
        // Form: Name (suggested), Base URL, optional API key, Save, Cancel.
        press(&mut app, KeyCode::Down);
        type_text(&mut app, "http://gpu:11434/v1");
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        let saved = load_saved(&app);
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name, "ollama");
        assert_eq!(saved[0].base_url.as_deref(), Some("http://gpu:11434/v1"));
        assert!(matches!(
            rx.try_recv().map(|e| e.command),
            Ok(BridgeCommand::ConfigureProviders { .. })
        ));

        // A context window set by hand in providers.json survives an edit from the form.
        let mut hand_edited = load_saved(&app);
        hand_edited[0].context_window = Some(32_768);
        providers::save(store(&app).as_deref(), &hand_edited).unwrap();

        // The saved account is the first row; edit its URL.
        let view = app.providers_view.as_mut().unwrap();
        assert_eq!(view.screen, Screen::List);
        view.selected = 0;
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Down);
        for _ in 0..3 {
            press(&mut app, KeyCode::Backspace);
        }
        type_text(&mut app, "v2");
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        assert_eq!(load_saved(&app)[0].base_url.as_deref(), Some("http://gpu:11434v2"));
        assert_eq!(load_saved(&app)[0].context_window, Some(32_768));

        // Remove with confirmation: Name, URL, Key, Save, Remove.
        app.providers_view.as_mut().unwrap().selected = 0;
        press(&mut app, KeyCode::Enter);
        app.providers_view.as_mut().unwrap().selected = 4;
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        assert!(load_saved(&app).is_empty());

        press(&mut app, KeyCode::Esc);
        assert!(app.providers_view.is_none());
        assert_eq!(app.surface_mode, crate::app::SurfaceMode::Chat);
    }

    #[test]
    fn a_key_is_required_before_saving_an_openai_account() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, _rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        let form = ProviderForm {
            kind: ProviderKind::OpenAi,
            editing: None,
            name: "openai-test-required".into(),
            target: String::new(),
            key: String::new(),
            auth: AuthMethod::Account,
            signed_in: false,
            key_saved: false,
        };
        assert!(save(&mut app, &form).unwrap_err().contains("API key"));
        assert!(load_saved(&app).is_empty());
    }

    fn form(kind: ProviderKind, auth: AuthMethod) -> ProviderForm {
        ProviderForm {
            kind,
            editing: None,
            name: "n".into(),
            target: String::new(),
            key: String::new(),
            auth,
            signed_in: false,
            key_saved: false,
        }
    }

    #[test]
    fn copilot_and_claude_sign_in_with_an_account_or_a_key_and_local_servers_take_an_optional_key()
    {
        use FormRow::{Auth, Cancel, Key, Name, Save, Target};
        assert_eq!(
            form(ProviderKind::GithubCopilot, AuthMethod::Account).rows(),
            [Name, Auth, Save, Cancel]
        );
        assert_eq!(
            form(ProviderKind::GithubCopilot, AuthMethod::ApiKey).rows(),
            [Name, Auth, Key, Save, Cancel]
        );
        assert_eq!(
            form(ProviderKind::Anthropic, AuthMethod::Account).rows(),
            [Name, Auth, Save, Cancel]
        );
        assert_eq!(
            form(ProviderKind::Anthropic, AuthMethod::ApiKey).rows(),
            [Name, Auth, Key, Save, Cancel]
        );
        assert_eq!(
            form(ProviderKind::LlamaCpp, AuthMethod::Account).rows(),
            [Name, Target, Key, Save, Cancel]
        );

        let home = tempfile::tempdir().expect("config dir");
        let (mut app, _rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        let mut claude = form(ProviderKind::Anthropic, AuthMethod::ApiKey);
        claude.name = "claude-api-test-required".into();
        assert!(save(&mut app, &claude).unwrap_err().contains("API key"));
        claude.auth = AuthMethod::Account;
        save(&mut app, &claude).expect("a Claude account needs no key");
        let mut local = form(ProviderKind::Ollama, AuthMethod::Account);
        local.name = "ollama-test-no-key".into();
        save(&mut app, &local).expect("a local server needs no key");
        let saved = load_saved(&app);
        assert_eq!(saved[0].auth, Some(AuthMethod::Account));
        assert_eq!(saved[1].auth, None);
        assert_eq!(saved[1].secret_use(), SecretUse::Optional);
    }

    #[test]
    fn a_copilot_account_signs_in_on_github_and_a_failed_login_returns_to_the_form() {
        let (mut app, _rx) = app_with_connection();
        let mut account = form(ProviderKind::GithubCopilot, AuthMethod::Account);
        assert!(account.needs_github_login());
        account.signed_in = true;
        assert!(!account.needs_github_login(), "a stored token is kept");
        account.signed_in = false;

        let login = |attempt| ProvidersView {
            screen: Screen::GithubLogin { form: account.clone(), code: None, attempt },
            selected: 0,
            message: None,
        };
        app.providers_view = Some(login(7));
        github_login_finished(&mut app, 6, Err("late".into()));
        assert!(matches!(app.providers_view.as_ref().unwrap().screen, Screen::GithubLogin { .. }));

        github_login_finished(&mut app, 7, Err("the login was denied on GitHub".into()));
        let view = app.providers_view.as_ref().unwrap();
        assert_eq!(view.screen, Screen::Form(account.clone()));
        let (message, is_error) = view.message.clone().unwrap();
        assert!(is_error && message.contains("denied"));

        app.providers_view = Some(login(github_login::start_for_tests()));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.providers_view.as_ref().unwrap().screen, Screen::Form(account));
    }
}
