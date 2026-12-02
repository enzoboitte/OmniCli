// SPDX-License-Identifier: Apache-2.0

//! Provider helpers shared by the `/providers` and `/model` views.

use super::push_system_message;
use crate::agent::wire::ProviderKind;
use crate::app::App;
use crate::app::providers::{self, SavedProvider};
use std::path::PathBuf;

pub(crate) fn store(app: &App) -> Option<PathBuf> {
    providers::store_path(app.global_settings_path.as_deref())
}

pub(crate) fn kind_label(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::GithubCopilot => "GitHub Copilot",
        ProviderKind::OpenAi => "OpenAI",
        ProviderKind::Ollama => "Ollama",
        ProviderKind::LlamaCpp => "llama.cpp",
        ProviderKind::LibreChat => "LibreChat",
        ProviderKind::Gemini => "Gemini",
        ProviderKind::Anthropic => "Claude",
    }
}

pub(crate) fn kind_token(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::GithubCopilot => "copilot",
        ProviderKind::OpenAi => "openai",
        ProviderKind::Ollama => "ollama",
        ProviderKind::LlamaCpp => "llama-cpp",
        ProviderKind::LibreChat => "librechat",
        ProviderKind::Gemini => "gemini",
        ProviderKind::Anthropic => "claude-api",
    }
}

pub(crate) fn load_saved(app: &App) -> Vec<SavedProvider> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::model;
    use crate::agent::wire::BridgeCommand;
    use crate::app::test_support::app_with_connection;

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
}
