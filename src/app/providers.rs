// SPDX-License-Identifier: Apache-2.0

//! AI providers saved from `/providers`: their names, kinds and URLs live in
//! `providers.json` next to the app settings; their API keys and tokens live apart in
//! `provider-secrets.json`, readable only by the user, so the store can be shared or
//! inspected without exposing them.

use crate::agent::wire::{ProviderEndpoint, ProviderKind};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const STORE_FILE: &str = "providers.json";
const SECRETS_FILE: &str = "provider-secrets.json";

/// How a provider that offers both signs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthMethod {
    /// The account signed in on this computer (GitHub login, Claude subscription).
    Account,
    /// A key or token saved with the provider.
    ApiKey,
}

/// Whether a provider uses a saved key or token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretUse {
    Required,
    Optional,
    Unused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedProvider {
    pub name: String,
    pub kind: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// GitHub login of a Copilot account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Account or API key, for GitHub Copilot and Claude.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthMethod>,
    /// Context window of the provider's models, in tokens, when the server reports none or
    /// a wrong one. Edited in `providers.json`; `/providers` keeps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

/// Kinds that sign in with an account or a key.
#[must_use]
pub const fn offers_account(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::GithubCopilot | ProviderKind::Anthropic)
}

impl SavedProvider {
    #[must_use]
    pub fn secret_use(&self) -> SecretUse {
        match (self.kind, self.auth) {
            (ProviderKind::OpenAi | ProviderKind::LibreChat | ProviderKind::Gemini, _)
            | (ProviderKind::GithubCopilot | ProviderKind::Anthropic, Some(AuthMethod::ApiKey)) => {
                SecretUse::Required
            }
            (ProviderKind::Anthropic, _) => SecretUse::Unused,
            // A Copilot account holds the token of its GitHub login; local servers rarely need a
            // key; Copilot entries saved before the choice may hold a token.
            (ProviderKind::Ollama | ProviderKind::LlamaCpp | ProviderKind::GithubCopilot, _) => {
                SecretUse::Optional
            }
        }
    }

    /// Whether the provider cannot work without a key or token.
    #[must_use]
    pub fn needs_secret(&self) -> bool {
        self.secret_use() == SecretUse::Required
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreDocument {
    #[serde(default)]
    providers: Vec<SavedProvider>,
    /// The last model chosen with `/model`, restored when a session starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_model: Option<String>,
    /// The execution mode chosen with `/mode` or the toggle key, applied when a session starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution_mode: Option<crate::agent::model::ExecutionMode>,
}

/// The store sits next to the app settings file.
#[must_use]
pub fn store_path(settings_path: Option<&Path>) -> Option<PathBuf> {
    settings_path.and_then(Path::parent).map(|dir| dir.join(STORE_FILE))
}

#[must_use]
pub fn load(store: Option<&Path>) -> Vec<SavedProvider> {
    store.map(load_from).unwrap_or_default()
}

fn load_from(path: &Path) -> Vec<SavedProvider> {
    load_document(path).providers
}

fn load_document(path: &Path) -> StoreDocument {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<StoreDocument>(&text).ok())
        .unwrap_or_default()
}

pub fn save(store: Option<&Path>, providers: &[SavedProvider]) -> Result<(), String> {
    let path = store.ok_or("no configuration directory is available")?;
    save_to(path, providers)
}

fn save_to(path: &Path, providers: &[SavedProvider]) -> Result<(), String> {
    let document = StoreDocument { providers: providers.to_vec(), ..load_document(path) };
    write_document(path, &document)
}

#[must_use]
pub fn last_model(store: Option<&Path>) -> Option<String> {
    store.and_then(|path| load_document(path).last_model)
}

pub fn set_last_model(store: Option<&Path>, model: &str) -> Result<(), String> {
    let path = store.ok_or("no configuration directory is available")?;
    let mut document = load_document(path);
    if document.last_model.as_deref() == Some(model) {
        return Ok(());
    }
    document.last_model = Some(model.to_owned());
    write_document(path, &document)
}

#[must_use]
pub fn default_execution_mode(store: Option<&Path>) -> Option<crate::agent::model::ExecutionMode> {
    store.and_then(|path| load_document(path).execution_mode)
}

pub fn set_default_execution_mode(
    store: Option<&Path>,
    mode: crate::agent::model::ExecutionMode,
) -> Result<(), String> {
    let path = store.ok_or("no configuration directory is available")?;
    let mut document = load_document(path);
    if document.execution_mode == Some(mode) {
        return Ok(());
    }
    document.execution_mode = Some(mode);
    write_document(path, &document)
}

fn write_document(path: &Path, document: &StoreDocument) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let document = serde_json::to_value(document).map_err(|error| error.to_string())?;
    crate::json_file::replace(path, &document).map_err(|error| error.to_string())
}

/// Keys and tokens by provider name.
#[derive(Debug, Default, Serialize, Deserialize)]
struct SecretsDocument {
    #[serde(default)]
    providers: BTreeMap<String, String>,
}

fn secrets_path(store: &Path) -> PathBuf {
    store.with_file_name(SECRETS_FILE)
}

fn load_secrets(store: Option<&Path>) -> BTreeMap<String, String> {
    store
        .and_then(|path| std::fs::read_to_string(secrets_path(path)).ok())
        .and_then(|text| serde_json::from_str::<SecretsDocument>(&text).ok())
        .map(|document| document.providers)
        .unwrap_or_default()
}

fn write_secrets(store: Option<&Path>, secrets: BTreeMap<String, String>) -> Result<(), String> {
    let path = secrets_path(store.ok_or("no configuration directory is available")?);
    let document = serde_json::to_value(SecretsDocument { providers: secrets })
        .map_err(|error| error.to_string())?;
    crate::json_file::replace(&path, &document).map_err(|error| error.to_string())
}

pub fn set_secret(store: Option<&Path>, name: &str, secret: &str) -> Result<(), String> {
    let mut secrets = load_secrets(store);
    secrets.insert(name.to_owned(), secret.to_owned());
    write_secrets(store, secrets).map_err(|error| format!("cannot save the key: {error}"))
}

pub fn delete_secret(store: Option<&Path>, name: &str) -> Result<(), String> {
    let mut secrets = load_secrets(store);
    if secrets.remove(name).is_none() {
        return Ok(());
    }
    write_secrets(store, secrets).map_err(|error| format!("cannot delete the key: {error}"))
}

#[must_use]
pub fn has_secret(store: Option<&Path>, name: &str) -> bool {
    load_secrets(store).get(name).is_some_and(|value| !value.trim().is_empty())
}

/// The saved providers with their secrets, ready for the bridge.
#[must_use]
pub fn endpoints(store: Option<&Path>) -> Vec<ProviderEndpoint> {
    let mut secrets = load_secrets(store);
    load(store)
        .into_iter()
        .map(|provider| {
            let secret = if provider.secret_use() == SecretUse::Unused {
                None
            } else {
                secrets.remove(&provider.name).filter(|value| !value.trim().is_empty())
            };
            let is_copilot = provider.kind == ProviderKind::GithubCopilot;
            ProviderEndpoint {
                name: provider.name,
                kind: provider.kind,
                base_url: provider.base_url,
                api_key: if is_copilot { None } else { secret.clone() },
                account: provider.account,
                token: if is_copilot { secret } else { None },
                context_window: provider.context_window,
            }
        })
        .collect()
}

/// A provider name is also the prefix of its model ids (`name/model`).
pub fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return Err("use letters, digits, '.', '_' or '-' for the provider name".to_owned());
    }
    if name.eq_ignore_ascii_case("claude") {
        return Err("\"claude\" is reserved".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_round_trips_without_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join(STORE_FILE);
        let providers = vec![
            SavedProvider {
                name: "work".into(),
                kind: ProviderKind::LibreChat,
                base_url: Some("https://chat.example/api/agents/v1".into()),
                account: None,
                auth: None,
                context_window: None,
            },
            SavedProvider {
                name: "perso".into(),
                kind: ProviderKind::GithubCopilot,
                base_url: None,
                account: Some("me".into()),
                auth: None,
                context_window: None,
            },
        ];
        save_to(&path, &providers).unwrap();
        assert_eq!(load_from(&path), providers);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("api_key") && !text.contains("token"));
    }

    #[test]
    fn secrets_are_saved_apart_from_the_store_and_reach_the_endpoints() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join(STORE_FILE);
        let providers = vec![SavedProvider {
            name: "local".into(),
            kind: ProviderKind::LlamaCpp,
            base_url: Some("http://127.0.0.1:8080/v1".into()),
            account: None,
            auth: None,
            context_window: Some(32_768),
        }];
        save_to(&store, &providers).unwrap();
        set_secret(Some(&store), "local", "sk-local").unwrap();

        assert!(has_secret(Some(&store), "local"));
        assert!(!std::fs::read_to_string(&store).unwrap().contains("sk-local"));
        let secrets = dir.path().join(SECRETS_FILE);
        assert!(std::fs::read_to_string(&secrets).unwrap().contains("sk-local"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&secrets).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(endpoints(Some(&store))[0].api_key.as_deref(), Some("sk-local"));
        assert_eq!(endpoints(Some(&store))[0].context_window, Some(32_768));

        delete_secret(Some(&store), "local").unwrap();
        assert!(!has_secret(Some(&store), "local"));
        assert_eq!(endpoints(Some(&store))[0].api_key, None);
    }

    #[test]
    fn names_are_validated() {
        assert!(validate_name("lc-1.prod").is_ok());
        assert!(validate_name("a/b").is_err());
        assert!(validate_name("Claude").is_err());
    }
}
