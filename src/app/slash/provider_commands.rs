// SPDX-License-Identifier: Apache-2.0

//! `/providers`, `/provider …` and the `/model` listing: AI providers managed from inside the app.

use super::{push_system_message, require_connection};
use crate::agent::model::{AvailableModel, ProviderStatus};
use crate::agent::wire::ProviderKind;
use crate::app::events::push_submission_feedback;
use crate::app::providers::{self, SavedProvider};
use crate::app::{App, SystemSeverity};
use std::fmt::Write as _;
use std::path::PathBuf;

const KINDS_HINT: &str = "copilot, openai, ollama, llama-cpp, librechat";

fn store(app: &App) -> Option<PathBuf> {
    providers::store_path(app.global_settings_path.as_deref())
}

fn info(app: &mut App, markdown: &str) {
    push_submission_feedback(app, SystemSeverity::Info, markdown);
}

fn cell(value: &str) -> String {
    value.trim().replace('|', "\\|").replace('\r', "").replace('\n', " - ")
}

fn status_text(status: &ProviderStatus) -> String {
    let state = match status.state.as_str() {
        "connected" => "✓ connected",
        "pending" => "… connecting",
        "error" => "✗ error",
        other => other,
    };
    match status.message.as_deref().filter(|m| !m.trim().is_empty()) {
        Some(message) => format!("{state}: {message}"),
        None => state.to_owned(),
    }
}

fn kind_label(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::GithubCopilot => "GitHub Copilot",
        ProviderKind::OpenAi => "OpenAI",
        ProviderKind::Ollama => "Ollama",
        ProviderKind::LlamaCpp => "llama.cpp",
        ProviderKind::LibreChat => "LibreChat",
    }
}

pub(super) fn handle_providers_submit(app: &mut App) -> bool {
    let markdown = providers_markdown(app);
    info(app, &markdown);
    true
}

fn providers_markdown(app: &App) -> String {
    let mut markdown = String::from("# AI providers\n\n");
    let statuses = &app.sdk_inventory.providers;
    if statuses.is_empty() {
        let saved = load_saved(app);
        if saved.is_empty() {
            markdown.push_str("No provider reported yet: the session is still connecting.\n");
        } else {
            markdown.push_str("The bridge has not reported providers yet. Saved providers:\n\n");
            markdown.push_str("| Name | Provider | Account / URL |\n| --- | --- | --- |\n");
            for provider in saved {
                let target = provider.account.or(provider.base_url).unwrap_or_default();
                let _ = writeln!(
                    markdown,
                    "| {} | {} | {} |",
                    cell(&provider.name),
                    kind_label(provider.kind),
                    cell(&target)
                );
            }
        }
    } else {
        markdown.push_str(
            "| Name | Provider | Account / URL | Status | Models | |\n| --- | --- | --- | --- | --- | --- |\n",
        );
        for status in statuses {
            let target =
                status.account.clone().or_else(|| status.base_url.clone()).unwrap_or_default();
            let mut flags = Vec::new();
            if status.active {
                flags.push("active");
            }
            if status.detected {
                flags.push("auto-detected");
            }
            let _ = writeln!(
                markdown,
                "| {} | {} | {} | {} | {} | {} |",
                cell(&status.name),
                cell(&status.label),
                cell(&target),
                cell(&status_text(status)),
                status.model_count,
                flags.join(", ")
            );
        }
    }
    markdown.push_str(
        "\nUse `/model` to list every model, `/provider add <name> <kind> [url|github-login]` to connect another provider or GitHub account (kinds: ",
    );
    markdown.push_str(KINDS_HINT);
    markdown
        .push_str("), `/provider key <name>`, `/provider remove <name>` or `/provider refresh`.\n");
    markdown
}

fn load_saved(app: &App) -> Vec<SavedProvider> {
    providers::load(store(app).as_deref())
}

/// Remember a model picked with `/model` so the next sessions start on it.
pub(crate) fn remember_model(app: &App, model_id: &str) {
    if !app.sdk_inventory.available_models.iter().any(|model| model.id == model_id) {
        return;
    }
    if let Err(error) = providers::set_last_model(store(app).as_deref(), model_id) {
        tracing::warn!(
            target: crate::logging::targets::APP_SESSION,
            event_name = "last_model_save_failed",
            message = "the chosen model could not be saved",
            outcome = "failure",
            error = %error,
        );
    }
}

/// Switch a new session to the saved model once that model is advertised.
pub(crate) fn restore_saved_model(app: &mut App) {
    let Some(session_id) = app.session_runtime.session_id.as_ref().map(ToString::to_string) else {
        return;
    };
    if app.saved_model_session.as_deref() == Some(session_id.as_str())
        || app.status != crate::app::AppStatus::Ready
    {
        return;
    }
    let Some(saved) = providers::last_model(store(app).as_deref()) else {
        app.saved_model_session = Some(session_id);
        return;
    };
    if !app.sdk_inventory.available_models.iter().any(|model| model.id == saved) {
        // Provider models arrive later in `available_models_update`.
        return;
    }
    app.saved_model_session = Some(session_id.clone());
    let already = app.session_runtime.current_model.as_ref().is_some_and(|current| {
        current.resolved_id == saved
            || current.catalog_id.as_deref() == Some(saved.as_str())
            || current.requested_id.as_deref() == Some(saved.as_str())
    });
    if already {
        return;
    }
    if let Some(conn) = app.session_runtime.conn.as_ref()
        && let Err(error) = conn.set_model(session_id, saved)
    {
        push_system_message(app, format!("Cannot restore the saved model: {error}."));
    }
}

/// The provider that serves a model: the prefix of `name/model` ids, Claude otherwise.
fn model_provider<'a>(model: &AvailableModel, statuses: &'a [ProviderStatus]) -> Option<&'a str> {
    let (prefix, _) = model.id.split_once('/')?;
    statuses.iter().find(|status| status.name == prefix).map(|status| status.label.as_str())
}

pub(super) fn handle_model_list_submit(app: &mut App) -> bool {
    let markdown = models_markdown(app);
    info(app, &markdown);
    true
}

fn models_markdown(app: &App) -> String {
    let models = &app.sdk_inventory.available_models;
    let statuses = &app.sdk_inventory.providers;
    let current = app.session_runtime.current_model.as_ref();
    let mut markdown = String::from("# Models\n\n");
    if models.is_empty() {
        markdown.push_str("No model advertised yet: the session is still connecting.\n");
        return markdown;
    }
    markdown.push_str("| Provider | Model | ID |\n| --- | --- | --- |\n");
    for model in models {
        let provider = model_provider(model, statuses).unwrap_or("Claude");
        let is_current = current.is_some_and(|current| {
            current.catalog_id.as_deref() == Some(model.id.as_str())
                || current.resolved_id == model.id
                || current.requested_id.as_deref() == Some(model.id.as_str())
        });
        let marker = if is_current { "▶ " } else { "" };
        let _ = writeln!(
            markdown,
            "| {} | {marker}{} | `{}` |",
            cell(provider),
            cell(&model.display_name),
            cell(&model.id)
        );
    }
    markdown
        .push_str("\nSwitch with `/model <id>`; the conversation continues with the new model.\n");
    markdown
}

pub(super) fn handle_provider_submit(app: &mut App, args: &[&str]) -> bool {
    match args {
        ["add", name, kind] => add_provider(app, name, kind, None),
        ["add", name, kind, target] => add_provider(app, name, kind, Some(target)),
        ["key", name] => request_secret(app, name),
        ["remove", name] => remove_provider(app, name),
        ["refresh"] => {
            if push_endpoints(app) {
                info(app, "Reconnecting providers; `/providers` shows their state.");
            }
            true
        }
        _ => unreachable!("validated /provider arguments"),
    }
}

fn add_provider(app: &mut App, name: &str, kind: &str, target: Option<&str>) -> bool {
    if let Err(error) = providers::validate_name(name) {
        push_system_message(app, format!("Invalid provider name \"{name}\": {error}."));
        return true;
    }
    let Some(kind) = providers::parse_kind(kind) else {
        push_system_message(
            app,
            format!("Unknown provider kind \"{kind}\". Use one of: {KINDS_HINT}."),
        );
        return true;
    };
    let target = target.map(str::to_owned);
    let (base_url, account) = match kind {
        ProviderKind::GithubCopilot => (None, target),
        ProviderKind::LibreChat if target.is_none() => {
            push_system_message(
                app,
                "LibreChat needs its Agents API URL, e.g. `/provider add librechat librechat https://chat.example.com/api/agents/v1`.",
            );
            return true;
        }
        _ => {
            if let Some(url) = target.as_deref()
                && !(url.starts_with("http://") || url.starts_with("https://"))
            {
                push_system_message(app, format!("\"{url}\" is not an http(s) URL."));
                return true;
            }
            (target, None)
        }
    };
    let provider = SavedProvider { name: name.to_owned(), kind, base_url, account };
    let store = store(app);
    let mut saved = providers::load(store.as_deref());
    let replaced = saved.iter().position(|existing| existing.name == provider.name);
    match replaced {
        Some(index) => saved[index] = provider.clone(),
        None => saved.push(provider.clone()),
    }
    if let Err(error) = providers::save(store.as_deref(), &saved) {
        push_system_message(app, format!("Cannot save the provider: {error}."));
        return true;
    }
    let verb = if replaced.is_some() { "Updated" } else { "Added" };
    if provider.needs_secret() && !providers::has_secret(&provider.name) {
        info(app, &format!("{verb} provider `{}` ({}).", provider.name, kind_label(kind)));
        return request_secret(app, name);
    }
    if push_endpoints(app) {
        info(
            app,
            &format!(
                "{verb} provider `{}` ({}). Its models appear in `/model` once connected.",
                provider.name,
                kind_label(kind)
            ),
        );
    }
    true
}

fn request_secret(app: &mut App, name: &str) -> bool {
    let Some(provider) = load_saved(app).into_iter().find(|provider| provider.name == name) else {
        push_system_message(
            app,
            format!("No saved provider \"{name}\". Add it first with `/provider add`."),
        );
        return true;
    };
    let what = if provider.kind == ProviderKind::GithubCopilot {
        "GitHub token (gho_… / ghp_… / github_pat_…)"
    } else {
        "API key"
    };
    app.provider_secret_prompt = Some(provider.name.clone());
    info(
        app,
        &format!(
            "Paste the {what} for `{}` and press Enter. The input is hidden and the key is stored in the OS keychain; type a `/` command to cancel.",
            provider.name
        ),
    );
    true
}

/// Store the key typed after `/provider key`, then reconnect the providers.
pub(crate) fn store_provider_secret(app: &mut App, name: &str, secret: &str) {
    if let Err(error) = providers::set_secret(name, secret) {
        push_system_message(app, format!("Key not saved: {error}."));
        return;
    }
    if push_endpoints(app) {
        info(app, &format!("Key saved for `{name}`. Connecting; `/providers` shows the result."));
    }
}

fn remove_provider(app: &mut App, name: &str) -> bool {
    let store = store(app);
    let mut saved = providers::load(store.as_deref());
    let Some(index) = saved.iter().position(|provider| provider.name == name) else {
        push_system_message(
            app,
            format!(
                "No saved provider \"{name}\". Auto-detected providers (local Copilot login, OPENAI_API_KEY, local Ollama) cannot be removed."
            ),
        );
        return true;
    };
    let removed = saved.remove(index);
    if let Err(error) = providers::save(store.as_deref(), &saved) {
        push_system_message(app, format!("Cannot save the providers: {error}."));
        return true;
    }
    if removed.needs_secret() {
        providers::delete_secret(&removed.name);
    }
    if app.provider_secret_prompt.as_deref() == Some(name) {
        app.provider_secret_prompt = None;
    }
    if push_endpoints(app) {
        info(app, &format!("Removed provider `{name}` and forgot its key."));
    }
    true
}

/// Send the saved providers to the bridge, which rediscovers models in the background.
fn push_endpoints(app: &mut App) -> bool {
    let Some(conn) = require_connection(app, "Saved; providers connect when the session starts.")
    else {
        return false;
    };
    let endpoints = providers::endpoints(store(app).as_deref());
    if let Err(error) = conn.configure_providers(endpoints) {
        push_system_message(app, format!("Cannot reach the bridge: {error}."));
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::model;
    use crate::agent::wire::BridgeCommand;
    use crate::app::test_support::app_with_connection;

    fn last_text(app: &App) -> String {
        let message = app.transcript.messages.last().expect("feedback");
        let Some(crate::app::MessageBlock::Text(text)) = message.blocks.first() else {
            panic!("text feedback")
        };
        text.text.clone()
    }

    fn submit(app: &mut App, input: &str) {
        app.input.set_text(input);
        crate::app::input_submit::submit_input(app);
    }

    fn status(name: &str, label: &str, active: bool) -> ProviderStatus {
        ProviderStatus {
            name: name.into(),
            kind: "librechat".into(),
            label: label.into(),
            account: None,
            base_url: Some("https://chat.example/api/agents/v1".into()),
            state: "error".into(),
            message: Some("401 unauthorized".into()),
            model_count: 2,
            detected: false,
            active,
        }
    }

    #[test]
    fn providers_and_models_list_every_provider() {
        let mut app = App::test_default();
        app.sdk_inventory.providers = vec![status("lc", "LibreChat", true)];
        app.sdk_inventory.available_models = vec![
            model::AvailableModel::new("sonnet", "Sonnet"),
            model::AvailableModel::new("lc/agent_a", "Agent A"),
        ];
        submit(&mut app, "/providers");
        let text = last_text(&app);
        assert!(text.contains("| lc | LibreChat |"), "{text}");
        assert!(text.contains("✗ error: 401 unauthorized") && text.contains("active"), "{text}");

        submit(&mut app, "/model");
        let text = last_text(&app);
        assert!(text.contains("| Claude | Sonnet | `sonnet` |"), "{text}");
        assert!(text.contains("| LibreChat | Agent A | `lc/agent_a` |"), "{text}");
    }

    #[test]
    fn add_and_remove_save_the_store_and_reconfigure_the_bridge() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, mut rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));

        submit(&mut app, "/provider add local ollama http://gpu:11434/v1");
        let saved = load_saved(&app);
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].kind, ProviderKind::Ollama);
        assert_eq!(saved[0].base_url.as_deref(), Some("http://gpu:11434/v1"));
        let Ok(envelope) = rx.try_recv() else { panic!("configure_providers sent") };
        let BridgeCommand::ConfigureProviders { providers } = envelope.command else {
            panic!("expected configure_providers")
        };
        assert_eq!(providers.len(), 1);
        assert_eq!(providers[0].name, "local");

        submit(&mut app, "/provider remove local");
        assert!(load_saved(&app).is_empty());
        let Ok(envelope) = rx.try_recv() else { panic!("configure_providers sent") };
        assert!(
            matches!(envelope.command, BridgeCommand::ConfigureProviders { providers } if providers.is_empty())
        );
    }

    #[test]
    fn invalid_providers_are_rejected_without_saving() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, mut rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        for input in [
            "/provider add claude ollama",
            "/provider add a/b ollama",
            "/provider add x gemini",
            "/provider add lc librechat",
            "/provider add o openai not-a-url",
        ] {
            submit(&mut app, input);
            assert!(load_saved(&app).is_empty(), "{input}");
        }
        assert!(rx.try_recv().is_err());
        submit(&mut app, "/provider key missing");
        assert!(app.provider_secret_prompt.is_none());
    }

    #[test]
    fn chosen_model_is_saved_and_restored_once_it_is_advertised() {
        let home = tempfile::tempdir().expect("config dir");
        let settings = home.path().join("settings.json");
        let models = vec![
            model::AvailableModel::new("sonnet", "Sonnet"),
            model::AvailableModel::new("copilot/gpt-x", "GPT X"),
        ];
        let (mut app, mut rx) = app_with_connection();
        app.global_settings_path = Some(settings.clone());
        app.sdk_inventory.available_models = models.clone();
        remember_model(&app, "unknown");
        assert_eq!(providers::last_model(store(&app).as_deref()), None);
        remember_model(&app, "copilot/gpt-x");
        assert_eq!(providers::last_model(store(&app).as_deref()).as_deref(), Some("copilot/gpt-x"));
        while rx.try_recv().is_ok() {}

        let (mut next, mut rx) = app_with_connection();
        next.global_settings_path = Some(settings);
        next.sdk_inventory.available_models = models[..1].to_vec();
        restore_saved_model(&mut next);
        assert!(rx.try_recv().is_err(), "waits until the provider model is advertised");
        next.sdk_inventory.available_models = models;
        restore_saved_model(&mut next);
        let Ok(envelope) = rx.try_recv() else { panic!("set_model sent") };
        assert!(
            matches!(envelope.command, BridgeCommand::SetModel { model, .. } if model == "copilot/gpt-x")
        );
        restore_saved_model(&mut next);
        assert!(rx.try_recv().is_err(), "restored once per session");
    }

    #[test]
    fn secret_entry_is_cancelled_by_a_slash_command_and_never_echoed() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, _rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));
        let store = store(&app);
        providers::save(
            store.as_deref(),
            &[SavedProvider {
                name: "lc".into(),
                kind: ProviderKind::LibreChat,
                base_url: Some("https://chat.example/api/agents/v1".into()),
                account: None,
            }],
        )
        .expect("save");
        submit(&mut app, "/provider key lc");
        assert_eq!(app.provider_secret_prompt.as_deref(), Some("lc"));
        submit(&mut app, "/providers");
        assert!(app.provider_secret_prompt.is_none());
        assert!(
            app.transcript
                .messages
                .iter()
                .all(|message| message.role != crate::app::MessageRole::User)
        );
    }
}
