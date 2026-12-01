// SPDX-License-Identifier: Apache-2.0

//! Interactive provider management behind `/providers`: every choice is made in the
//! picker and every value (name, URL, key) is typed alone in the prompt.

use super::SlashCandidate;
use super::provider_commands::{
    add_provider, info, kind_label, kind_token, load_saved, push_endpoints, remove_provider,
    request_secret, show_providers,
};
use crate::agent::wire::ProviderKind;
use crate::app::App;
use crate::app::providers;

const KINDS: [ProviderKind; 5] = [
    ProviderKind::GithubCopilot,
    ProviderKind::LibreChat,
    ProviderKind::OpenAi,
    ProviderKind::Ollama,
    ProviderKind::LlamaCpp,
];
const DEFAULT_LIBRECHAT_URL: &str = "https://chat.michelin.com/api/agents/v1";

/// The current step; picker steps reopen the `/providers` picker after each choice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProviderWizard {
    Root,
    AddKind,
    Account(String),
    ConfirmRemove(String),
    AddName(ProviderKind),
    AddTarget { kind: ProviderKind, name: String },
    EditTarget(String),
}

impl ProviderWizard {
    const fn is_choice(&self) -> bool {
        matches!(self, Self::Root | Self::AddKind | Self::Account(_) | Self::ConfirmRemove(_))
    }

    /// Placeholder of the prompt while a value is typed.
    pub(crate) fn placeholder(&self) -> Option<&'static str> {
        match self {
            Self::AddName(_) => Some("Account name, then Enter (empty = suggested name)"),
            Self::AddTarget { kind: ProviderKind::GithubCopilot, .. } | Self::EditTarget(_) => {
                Some("Value, then Enter (empty = default) — type / to cancel")
            }
            Self::AddTarget { .. } => Some("URL, then Enter (empty = default) — type / to cancel"),
            _ => None,
        }
    }
}

fn candidate(
    value: &str,
    primary: impl Into<String>,
    secondary: impl Into<String>,
) -> SlashCandidate {
    SlashCandidate {
        insert_value: value.to_owned(),
        primary: primary.into(),
        secondary: Some(secondary.into()),
    }
}

/// Choices offered by the `/providers` picker for the current step.
pub(super) fn candidates(app: &App) -> Vec<SlashCandidate> {
    match app.provider_wizard.as_ref().unwrap_or(&ProviderWizard::Root) {
        ProviderWizard::AddKind => KINDS
            .iter()
            .map(|kind| candidate(kind_token(*kind), kind_label(*kind), kind_hint(*kind)))
            .collect(),
        ProviderWizard::Account(name) => vec![
            candidate(
                "+key",
                "Change the key / token",
                format!("Replace the secret of `{name}` (hidden input)"),
            ),
            candidate(
                "+target",
                "Change the URL / GitHub login",
                format!("Edit where `{name}` connects"),
            ),
            candidate(
                "+remove",
                "Remove this account",
                format!("Disconnect `{name}` and forget its key"),
            ),
            candidate("+back", "Back", "Return to the provider list"),
        ],
        ProviderWizard::ConfirmRemove(name) => vec![
            candidate(
                "+yes",
                format!("Yes, remove `{name}`"),
                "The key is deleted from the keychain",
            ),
            candidate("+no", "No, keep it", "Return to the account"),
        ],
        _ => root_candidates(app),
    }
}

fn root_candidates(app: &App) -> Vec<SlashCandidate> {
    let mut list = vec![candidate(
        "+add",
        "➕ Add an account",
        "GitHub Copilot, LibreChat, OpenAI, Ollama, llama.cpp",
    )];
    for provider in load_saved(app) {
        let status = app
            .sdk_inventory
            .providers
            .iter()
            .find(|status| status.name == provider.name)
            .map(|status| format!(" — {}", status.state))
            .unwrap_or_default();
        let target =
            provider.account.clone().or_else(|| provider.base_url.clone()).unwrap_or_default();
        list.push(candidate(
            &provider.name,
            format!("{} ({})", provider.name, kind_label(provider.kind)),
            format!("Edit or remove · {target}{status}"),
        ));
    }
    list.push(candidate(
        "+status",
        "Show providers and their state",
        "Accounts, connection state, models",
    ));
    list.push(candidate(
        "+refresh",
        "↻ Reconnect providers",
        "Reload the models of every provider",
    ));
    list
}

fn kind_hint(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::GithubCopilot => "A GitHub account (local login or a token)",
        ProviderKind::LibreChat => "LibreChat Agents API with an API key",
        ProviderKind::OpenAi => "OpenAI API with an API key",
        ProviderKind::Ollama => "Local or remote Ollama server",
        ProviderKind::LlamaCpp => "llama.cpp server",
    }
}

/// Bare `/providers`: show the state and open the picker.
pub(super) fn open(app: &mut App) -> bool {
    show_providers(app);
    app.provider_wizard = Some(ProviderWizard::Root);
    true
}

/// A choice made in the `/providers` picker.
pub(super) fn choose(app: &mut App, token: &str) -> bool {
    let step = app.provider_wizard.take().unwrap_or(ProviderWizard::Root);
    let next = match (&step, token) {
        (ProviderWizard::Root, "+add") => Some(ProviderWizard::AddKind),
        (ProviderWizard::Root, "+status") => {
            show_providers(app);
            Some(ProviderWizard::Root)
        }
        (ProviderWizard::Root, "+refresh") => {
            if push_endpoints(app) {
                info(app, "Reconnecting providers; choose *Show providers* to see their state.");
            }
            None
        }
        (ProviderWizard::Root, name) if load_saved(app).iter().any(|p| p.name == name) => {
            Some(ProviderWizard::Account(name.to_owned()))
        }
        (ProviderWizard::AddKind, kind) => match providers::parse_kind(kind) {
            Some(kind) => {
                let suggested = suggested_name(app, kind);
                info(
                    app,
                    &format!(
                        "New {} account: type its name and press Enter (empty = `{suggested}`). The name prefixes its models in `/model`.",
                        kind_label(kind)
                    ),
                );
                Some(ProviderWizard::AddName(kind))
            }
            None => Some(step.clone()),
        },
        (ProviderWizard::Account(name), "+key") => {
            request_secret(app, name);
            None
        }
        (ProviderWizard::Account(name), "+target") => {
            info(app, &target_question(app, name));
            Some(ProviderWizard::EditTarget(name.clone()))
        }
        (ProviderWizard::Account(name), "+remove") => {
            Some(ProviderWizard::ConfirmRemove(name.clone()))
        }
        (ProviderWizard::Account(_), "+back") => Some(ProviderWizard::Root),
        (ProviderWizard::ConfirmRemove(name), "+yes") => {
            remove_provider(app, name);
            None
        }
        (ProviderWizard::ConfirmRemove(name), "+no") => Some(ProviderWizard::Account(name.clone())),
        // An unknown entry keeps the same step so the picker opens again.
        _ if step.is_choice() => Some(step.clone()),
        _ => None,
    };
    app.provider_wizard = next;
    true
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
    (2..).map(|index| format!("{base}-{index}")).find(|name| !taken(name)).unwrap_or_default()
}

fn default_target(kind: ProviderKind) -> Option<&'static str> {
    (kind == ProviderKind::LibreChat).then_some(DEFAULT_LIBRECHAT_URL)
}

fn target_prompt(kind: ProviderKind, name: &str) -> String {
    match kind {
        ProviderKind::GithubCopilot => format!(
            "GitHub login of `{name}`, then Enter. Empty uses the GitHub account already logged in on this computer; a login asks for its token next."
        ),
        ProviderKind::LibreChat => {
            format!("Agents API URL of `{name}`, then Enter (empty = `{DEFAULT_LIBRECHAT_URL}`).")
        }
        ProviderKind::OpenAi => {
            format!("Base URL of `{name}`, then Enter (empty = the OpenAI API).")
        }
        ProviderKind::Ollama => format!("Base URL of `{name}`, then Enter (empty = local Ollama)."),
        ProviderKind::LlamaCpp => {
            format!("Base URL of `{name}`, then Enter (empty = local llama.cpp server).")
        }
    }
}

fn target_question(app: &App, name: &str) -> String {
    let kind = load_saved(app)
        .into_iter()
        .find(|provider| provider.name == name)
        .map_or(ProviderKind::OpenAi, |provider| provider.kind);
    target_prompt(kind, name)
}

/// Clears a stale picker step when another submission is made.
pub(crate) fn forget_unless_providers(app: &mut App, text: &str) {
    let is_providers = text.trim_start().split_whitespace().next() == Some("/providers");
    if !is_providers && app.provider_wizard.as_ref().is_some_and(ProviderWizard::is_choice) {
        app.provider_wizard = None;
    }
}

/// After a `/providers` choice, put the picker back in the prompt for the next step.
pub(crate) fn reopen_picker(app: &mut App) {
    if !app.provider_wizard.as_ref().is_some_and(ProviderWizard::is_choice) {
        return;
    }
    app.input.set_text("/providers ");
    super::navigation::request_completion(app);
}

/// A value typed for the current step. Returns whether the submission was consumed.
pub(crate) fn take_typed_value(app: &mut App) -> bool {
    let Some(step) = app.provider_wizard.as_ref().filter(|step| !step.is_choice()).cloned() else {
        return false;
    };
    let text = app.input.text();
    if text.trim_start().starts_with('/') {
        // A command abandons the wizard and runs normally.
        app.provider_wizard = None;
        return false;
    }
    app.input.clear();
    let value = text.trim();
    app.provider_wizard = None;
    match step {
        ProviderWizard::AddName(kind) => {
            let name = if value.is_empty() { suggested_name(app, kind) } else { value.to_owned() };
            if let Err(error) = providers::validate_name(&name) {
                info(app, &format!("Invalid name: {error}. Type another name."));
                app.provider_wizard = Some(ProviderWizard::AddName(kind));
            } else if load_saved(app).iter().any(|provider| provider.name == name) {
                info(app, &format!("`{name}` already exists. Type another name."));
                app.provider_wizard = Some(ProviderWizard::AddName(kind));
            } else {
                info(app, &target_prompt(kind, &name));
                app.provider_wizard = Some(ProviderWizard::AddTarget { kind, name });
            }
        }
        ProviderWizard::AddTarget { kind, name } => {
            let target = if value.is_empty() { default_target(kind) } else { Some(value) };
            add_provider(app, &name, kind_token(kind), target);
        }
        ProviderWizard::EditTarget(name) => {
            if let Some(provider) = load_saved(app).into_iter().find(|p| p.name == name) {
                let target =
                    if value.is_empty() { default_target(provider.kind) } else { Some(value) };
                add_provider(app, &name, kind_token(provider.kind), target);
            }
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::wire::BridgeCommand;
    use crate::app::test_support::app_with_connection;

    fn type_and_submit(app: &mut App, input: &str) {
        app.input.set_text(input);
        crate::app::input_submit::submit_input(app);
    }

    #[test]
    fn an_account_is_added_edited_and_removed_only_through_the_picker() {
        let home = tempfile::tempdir().expect("config dir");
        let (mut app, mut rx) = app_with_connection();
        app.global_settings_path = Some(home.path().join("settings.json"));

        type_and_submit(&mut app, "/providers");
        assert_eq!(app.provider_wizard, Some(ProviderWizard::Root));
        assert_eq!(app.input.text(), "/providers ", "the picker stays open");
        type_and_submit(&mut app, "/providers +add");
        assert!(candidates(&app).iter().any(|c| c.insert_value == "ollama"));
        type_and_submit(&mut app, "/providers ollama");
        type_and_submit(&mut app, "");
        assert!(
            matches!(&app.provider_wizard, Some(ProviderWizard::AddTarget { name, .. }) if name == "ollama")
        );
        type_and_submit(&mut app, "http://gpu:11434/v1");
        let saved = load_saved(&app);
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].base_url.as_deref(), Some("http://gpu:11434/v1"));
        assert!(app.provider_wizard.is_none());
        assert!(matches!(
            rx.try_recv().map(|e| e.command),
            Ok(BridgeCommand::ConfigureProviders { .. })
        ));

        type_and_submit(&mut app, "/providers ollama");
        assert_eq!(app.provider_wizard, Some(ProviderWizard::Account("ollama".into())));
        type_and_submit(&mut app, "/providers +target");
        type_and_submit(&mut app, "http://other:11434/v1");
        assert_eq!(load_saved(&app)[0].base_url.as_deref(), Some("http://other:11434/v1"));

        type_and_submit(&mut app, "/providers ollama");
        type_and_submit(&mut app, "/providers +remove");
        type_and_submit(&mut app, "/providers +yes");
        assert!(load_saved(&app).is_empty());
        assert!(
            app.transcript.messages.iter().all(|m| m.role != crate::app::MessageRole::User),
            "typed values are never sent to the model"
        );
    }
}
