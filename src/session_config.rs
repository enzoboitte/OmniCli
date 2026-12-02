// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Simon Peter Rothgang

//! Launch flags that configure every session the process starts.
//!
//! The flags are read here once, before logging, the runtime or the bridge start, so a typo
//! stops the launch with a command-line error instead of surfacing inside a running session.
//! Rust reads files and checks that JSON parses; the bridge is the only place that turns the
//! result into bridge runtime options.

use crate::agent::wire::{ProviderConfig, ProviderKind, SessionConfig};
use clap::Args;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

// A doc comment on this struct would replace the command's about text in `--help`.
//
// Unlike `--name` and `--fork-session`, which are for the initial session, these are kept for
// every session the process starts, including `/new` and `/resume`. Relative paths resolve
// against the session working directory.
#[derive(Args, Debug, Clone, Default)]
pub struct SessionConfigArgs {
    /// Select a non-Claude backend. Claude remains the default.
    #[arg(long, global = true, value_enum, value_name = "PROVIDER")]
    pub provider: Option<ProviderKind>,

    /// Model identifier for the selected provider; `LibreChat` requires an accessible agent ID.
    #[arg(long, global = true, value_name = "MODEL")]
    pub provider_model: Option<String>,

    /// OpenAI-compatible API base URL; `LibreChat` uses its Agents API base URL.
    #[arg(long, global = true, value_name = "URL")]
    pub provider_base_url: Option<String>,

    /// Environment variable containing the provider API key, never the key itself.
    #[arg(long, global = true, value_name = "ENV_VAR")]
    pub provider_api_key_env: Option<String>,

    /// GitHub login to use from `gh auth` for Copilot; omit to use Copilot CLI login.
    #[arg(long, global = true, value_name = "LOGIN")]
    pub copilot_account: Option<String>,

    /// Add a directory Claude may access; repeatable.
    #[arg(long = "add-dir", global = true, value_name = "PATH")]
    pub add_dirs: Vec<PathBuf>,

    /// Temporary settings as inline JSON or a JSON file.
    #[arg(long, global = true, value_name = "JSON_OR_FILE")]
    pub settings: Option<String>,

    /// MCP servers as inline JSON or a JSON file with an `mcpServers` object; repeatable.
    #[arg(long = "mcp-config", global = true, value_name = "JSON_OR_FILE")]
    pub mcp_configs: Vec<String>,

    /// Use only the MCP servers from `--mcp-config`.
    #[arg(long, global = true)]
    pub strict_mcp_config: bool,

    /// Replace the default system prompt for new sessions.
    #[arg(long, global = true, value_name = "TEXT", conflicts_with = "system_prompt_file", value_parser = parse_prompt_text)]
    pub system_prompt: Option<String>,

    /// Read the replacement system prompt from a file.
    #[arg(long, global = true, value_name = "PATH")]
    pub system_prompt_file: Option<PathBuf>,

    /// Append instructions to the system prompt for new sessions.
    #[arg(long, global = true, value_name = "TEXT", conflicts_with = "append_system_prompt_file", value_parser = parse_prompt_text)]
    pub append_system_prompt: Option<String>,

    /// Read the appended system prompt instructions from a file.
    #[arg(long, global = true, value_name = "PATH")]
    pub append_system_prompt_file: Option<PathBuf>,
}

impl SessionConfigArgs {
    /// Whether any of the flags was given.
    #[must_use]
    pub fn is_set(&self) -> bool {
        self.provider.is_some()
            || self.provider_model.is_some()
            || self.provider_base_url.is_some()
            || self.provider_api_key_env.is_some()
            || self.copilot_account.is_some()
            || !self.add_dirs.is_empty()
            || self.settings.is_some()
            || !self.mcp_configs.is_empty()
            || self.strict_mcp_config
            || self.system_prompt.is_some()
            || self.system_prompt_file.is_some()
            || self.append_system_prompt.is_some()
            || self.append_system_prompt_file.is_some()
    }

    /// Resolve paths against `base`, read files and parse JSON, failing on the first flag
    /// whose input cannot be used. Nothing is written anywhere.
    pub fn resolve(&self, base: &Path) -> Result<SessionConfig, String> {
        Ok(SessionConfig {
            provider: self.provider_config()?,
            additional_directories: self
                .add_dirs
                .iter()
                .map(|dir| existing_directory(base, dir))
                .collect::<Result<_, _>>()?,
            settings: self
                .settings
                .as_deref()
                .map(|value| json_object(base, value, "--settings").map(|(object, _)| object))
                .transpose()?,
            mcp_configs: self
                .mcp_configs
                .iter()
                .map(|value| mcp_servers(base, value))
                .collect::<Result<_, _>>()?,
            strict_mcp_config: self.strict_mcp_config,
            system_prompt: prompt(
                base,
                self.system_prompt.as_deref(),
                self.system_prompt_file.as_deref(),
                "--system-prompt-file",
            )?,
            append_system_prompt: prompt(
                base,
                self.append_system_prompt.as_deref(),
                self.append_system_prompt_file.as_deref(),
                "--append-system-prompt-file",
            )?,
        })
    }

    fn provider_config(&self) -> Result<Option<ProviderConfig>, String> {
        let Some(kind) = self.provider else {
            if self.provider_model.is_some()
                || self.provider_base_url.is_some()
                || self.provider_api_key_env.is_some()
                || self.copilot_account.is_some()
            {
                return Err(
                    "provider options require --provider; API keys belong in the named environment variable"
                        .to_owned(),
                );
            }
            return Ok(None);
        };

        let needs_model = !matches!(kind, ProviderKind::GithubCopilot);
        if needs_model && self.provider_model.as_deref().is_none_or(is_blank) {
            return Err(format!("--provider {kind:?} requires --provider-model"));
        }

        let needs_base_url = matches!(kind, ProviderKind::LlamaCpp | ProviderKind::LibreChat);
        if needs_base_url && self.provider_base_url.as_deref().is_none_or(is_blank) {
            return Err(format!("--provider {kind:?} requires --provider-base-url"));
        }

        if kind == ProviderKind::Anthropic {
            return Err(
                "--provider anthropic is not supported: add a Claude API key with /providers"
                    .to_owned(),
            );
        }
        let supports_api_key =
            matches!(kind, ProviderKind::OpenAi | ProviderKind::LibreChat | ProviderKind::Gemini);
        if !supports_api_key && self.provider_api_key_env.is_some() {
            return Err(format!("--provider-api-key-env is not supported with {kind:?}"));
        }
        if matches!(kind, ProviderKind::GithubCopilot) && self.provider_base_url.is_some() {
            return Err("--provider-base-url is not supported with github-copilot".to_owned());
        }
        let api_key_env = self.provider_api_key_env.as_deref().or(match kind {
            ProviderKind::OpenAi => Some("OPENAI_API_KEY"),
            ProviderKind::LibreChat => Some("LIBRECHAT_API_KEY"),
            ProviderKind::Gemini => Some("GEMINI_API_KEY"),
            _ => None,
        });
        if let Some(name) = api_key_env
            && !is_environment_variable_name(name)
        {
            return Err(
                "--provider-api-key-env must be a valid environment variable name".to_owned()
            );
        }

        if self.copilot_account.as_deref().is_some_and(is_blank) {
            return Err("--copilot-account must not be empty".to_owned());
        }
        let copilot_account = self.copilot_account.as_deref().map(str::trim);
        if self.copilot_account.is_some() && !matches!(kind, ProviderKind::GithubCopilot) {
            return Err("--copilot-account requires --provider github-copilot".to_owned());
        }
        if let Some(login) = copilot_account
            && !login.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err("--copilot-account must be a GitHub login".to_owned());
        }

        let base_url = self
            .provider_base_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_owned);
        if let Some(url) = base_url.as_deref() {
            let parsed = reqwest::Url::parse(url)
                .map_err(|_| "--provider-base-url must be a valid HTTP(S) URL".to_owned())?;
            if !matches!(parsed.scheme(), "http" | "https")
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.fragment().is_some()
            {
                return Err(
                    "--provider-base-url must be an HTTP(S) URL without credentials or a fragment"
                        .to_owned(),
                );
            }
        }

        Ok(Some(ProviderConfig {
            kind,
            model: self
                .provider_model
                .as_deref()
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .map(str::to_owned),
            base_url,
            api_key_env: api_key_env.map(str::to_owned),
            copilot_account: copilot_account.map(str::to_owned),
        }))
    }
}

fn is_environment_variable_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|first| first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// A prompt with no visible text would silently do nothing, so text and files share one rule.
/// Session titles and names are user text that the Status tab writes to the terminal, so
/// control characters are stripped and the result trimmed, here, once. `None` means nothing
/// visible is left.
pub(crate) fn sanitize_session_title(text: &str) -> Option<String> {
    let text: String = text.chars().filter(|ch| !ch.is_control()).collect();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

fn parse_prompt_text(value: &str) -> Result<String, String> {
    if is_blank(value) {
        return Err("the prompt text must not be empty".to_owned());
    }
    Ok(value.to_owned())
}

fn absolute(base: &Path, path: &Path, flag: &str) -> Result<PathBuf, String> {
    std::path::absolute(base.join(path))
        .map_err(|error| format!("{flag}: cannot resolve {}: {error}", path.display()))
}

fn existing_directory(base: &Path, dir: &Path) -> Result<String, String> {
    let path = absolute(base, dir, "--add-dir")?;
    if !path.is_dir() {
        return Err(format!("--add-dir: {} is not an existing directory", path.display()));
    }
    path.into_os_string()
        .into_string()
        .map_err(|path| format!("--add-dir: {} is not valid UTF-8", path.to_string_lossy()))
}

fn read_text(path: &Path, flag: &str) -> Result<String, String> {
    std::fs::read_to_string(path)
        .map_err(|error| format!("{flag}: cannot read {}: {error}", path.display()))
}

/// The text of whichever spelling was given; clap keeps the two mutually exclusive.
fn prompt(
    base: &Path,
    text: Option<&str>,
    file: Option<&Path>,
    file_flag: &str,
) -> Result<Option<String>, String> {
    if let Some(text) = text {
        return Ok(Some(text.to_owned()));
    }
    let Some(file) = file else {
        return Ok(None);
    };
    let path = absolute(base, file, file_flag)?;
    let text = read_text(&path, file_flag)?;
    if is_blank(&text) {
        return Err(format!("{file_flag}: {} is empty", path.display()));
    }
    Ok(Some(text))
}

/// A JSON object given inline (a value starting with `{`) or as a file, with the source's
/// name for error messages.
fn json_object(
    base: &Path,
    value: &str,
    flag: &str,
) -> Result<(Map<String, Value>, String), String> {
    let (text, source) = if value.trim_start().starts_with('{') {
        (value.to_owned(), "the inline value".to_owned())
    } else {
        let path = absolute(base, Path::new(value), flag)?;
        (read_text(&path, flag)?, path.display().to_string())
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(object)) => Ok((object, source)),
        Ok(_) => Err(format!("{flag}: {source} must be a JSON object")),
        Err(error) => Err(format!("{flag}: {source} is not valid JSON: {error}")),
    }
}

/// The `mcpServers` object of one `--mcp-config`. The bridge merges the objects of all
/// configs in command-line order; the SDK validates each server definition.
fn mcp_servers(base: &Path, value: &str) -> Result<Map<String, Value>, String> {
    let (mut config, source) = json_object(base, value, "--mcp-config")?;
    let Some(Value::Object(servers)) = config.remove("mcpServers") else {
        return Err(format!("--mcp-config: {source} must contain an \"mcpServers\" object"));
    };
    if let Some(name) =
        servers.iter().find_map(|(name, server)| (!server.is_object()).then_some(name))
    {
        return Err(format!("--mcp-config: {source}: MCP server \"{name}\" must be an object"));
    }
    Ok(servers)
}

#[cfg(test)]
mod tests {
    use super::sanitize_session_title;
    use crate::Cli;
    use clap::Parser;
    use serde_json::json;

    fn resolve(
        base: &std::path::Path,
        flags: &[&str],
    ) -> Result<crate::agent::wire::SessionConfig, String> {
        let command_line = std::iter::once("omnicli").chain(flags.iter().copied());
        Cli::try_parse_from(command_line).expect("parse").session_config.resolve(base)
    }

    #[test]
    fn added_directories_resolve_against_the_base_and_must_exist() {
        let project = tempfile::tempdir().expect("project");
        let shared = tempfile::tempdir().expect("shared");
        std::fs::create_dir(project.path().join("docs")).expect("docs");
        std::fs::write(project.path().join("notes.txt"), "notes").expect("file");
        let shared_path = shared.path().to_str().expect("UTF-8 path");
        let config = resolve(project.path(), &["--add-dir", "docs", "--add-dir", shared_path])
            .expect("existing directories");
        assert_eq!(
            config.additional_directories,
            [project.path().join("docs").to_str().expect("path"), shared_path]
        );
        for target in ["absent", "notes.txt"] {
            let error = resolve(project.path(), &["--add-dir", "docs", "--add-dir", target])
                .expect_err(target);
            for detail in ["--add-dir", target, "directory"] {
                assert!(error.contains(detail), "{error}");
            }
        }
    }

    #[test]
    fn settings_come_from_inline_json_or_a_file_and_must_be_an_object() {
        let project = tempfile::tempdir().expect("project");
        for (file, contents, category) in [
            ("absent.json", None, "read"),
            ("list.json", Some("[1]"), "object"),
            ("scalar.json", Some("42"), "object"),
            ("broken.json", Some("{\"a\":"), "JSON"),
        ] {
            if let Some(contents) = contents {
                std::fs::write(project.path().join(file), contents).expect("invalid settings");
            }
            let error = resolve(project.path(), &["--settings", file]).expect_err(file);
            for detail in ["--settings", file, category] {
                assert!(error.contains(detail), "{error}");
            }
            std::fs::write(
                project.path().join(file),
                r#"{"permissions":{"allow":["Read"]},"cleanupPeriodDays":7}"#,
            )
            .expect("correct settings");
            let corrected =
                resolve(project.path(), &["--settings", file]).expect("corrected settings");
            assert_eq!(
                corrected.settings,
                json!({"permissions":{"allow":["Read"]},"cleanupPeriodDays":7})
                    .as_object()
                    .cloned()
            );
        }
        let error = resolve(project.path(), &["--settings", " {\"a\":"]).expect_err("inline JSON");
        for detail in ["--settings", "inline", "JSON"] {
            assert!(error.contains(detail), "{error}");
        }
        for (text, expected) in
            [("  {\"model\":\"haiku\"}", json!({"model":"haiku"})), (" {}", json!({}))]
        {
            assert_eq!(
                resolve(project.path(), &["--settings", text]).expect("inline object").settings,
                expected.as_object().cloned()
            );
        }
    }

    #[test]
    fn mcp_configs_keep_command_line_order_and_need_an_mcp_servers_object() {
        let project = tempfile::tempdir().expect("project");
        std::fs::write(
            project.path().join("mcp.json"),
            r#"{"mcpServers":{"docs":{"command":"docs-mcp"}}}"#,
        )
        .expect("mcp file");
        let inline = r#"{"mcpServers":{"docs":{"command":"override"}}}"#;

        let config = resolve(
            project.path(),
            &["--mcp-config", "mcp.json", "--mcp-config", inline, "--strict-mcp-config"],
        )
        .expect("two configs");
        assert!(config.strict_mcp_config);
        assert_eq!(
            config.mcp_configs,
            [
                json!({"docs": {"command": "docs-mcp"}}).as_object().cloned().expect("object"),
                json!({"docs": {"command": "override"}}).as_object().cloned().expect("object"),
            ]
        );

        for (text, detail) in [
            (r#"{"servers":{}}"#, "mcpServers"),
            (r#"{"mcpServers":[]}"#, "mcpServers"),
            (r#"{"mcpServers":{"docs":"x"}}"#, "docs"),
        ] {
            for source in [text, "invalid-mcp.json"] {
                std::fs::write(project.path().join("invalid-mcp.json"), text)
                    .expect("invalid MCP file");
                let error = resolve(project.path(), &["--mcp-config", source]).expect_err("shape");
                for part in [
                    "--mcp-config",
                    detail,
                    "object",
                    if source == text { "inline" } else { "invalid-mcp.json" },
                ] {
                    assert!(error.contains(part), "{error}");
                }
            }
            std::fs::write(
                project.path().join("invalid-mcp.json"),
                r#"{"mcpServers":{"docs":{"command":"repaired"}}}"#,
            )
            .expect("repair");
            assert_eq!(
                resolve(project.path(), &["--mcp-config", "invalid-mcp.json"])
                    .expect("corrected MCP")
                    .mcp_configs,
                [json!({"docs":{"command":"repaired"}}).as_object().cloned().expect("object")]
            );
        }
        assert_eq!(
            resolve(project.path(), &["--mcp-config", r#"{"mcpServers":{}}"#])
                .expect("empty valid config")
                .mcp_configs,
            [serde_json::Map::new()]
        );
    }

    #[test]
    fn prompt_files_are_read_whole_and_an_empty_one_is_rejected() {
        let project = tempfile::tempdir().expect("project");
        std::fs::write(
            project.path().join("replace.md"),
            "You are a release bot.\nGr\u{fc}\u{df}e.\n",
        )
        .expect("replacement file");
        std::fs::write(
            project.path().join("append.md"),
            "Append these notes:\n\u{65e5}\u{672c}\u{8a9e}\n",
        )
        .expect("append file");
        let first = resolve(
            project.path(),
            &[
                "--system-prompt-file",
                "replace.md",
                "--append-system-prompt",
                " Answer in German. ",
            ],
        )
        .expect("file/text");
        assert_eq!(
            first.system_prompt.as_deref(),
            Some("You are a release bot.\nGr\u{fc}\u{df}e.\n")
        );
        assert_eq!(first.append_system_prompt.as_deref(), Some(" Answer in German. "));
        let second = resolve(
            project.path(),
            &[
                "--system-prompt",
                "Text replacement.\nKeep this line.\n",
                "--append-system-prompt-file",
                "append.md",
            ],
        )
        .expect("text/file");
        assert_eq!(second.system_prompt.as_deref(), Some("Text replacement.\nKeep this line.\n"));
        assert_eq!(
            second.append_system_prompt.as_deref(),
            Some("Append these notes:\n\u{65e5}\u{672c}\u{8a9e}\n")
        );
        for flag in ["--system-prompt-file", "--append-system-prompt-file"] {
            for (file, content, category) in [
                ("empty.md", Some(""), "empty"),
                ("blank.md", Some(" \n\t\n"), "empty"),
                ("absent.md", None, "read"),
            ] {
                if let Some(content) = content {
                    std::fs::write(project.path().join(file), content).expect("invalid file");
                }
                let error = resolve(project.path(), &[flag, file]).expect_err("invalid prompt");
                for part in [flag, file, category] {
                    assert!(error.contains(part), "{error}");
                }
            }
        }
    }

    #[test]
    fn session_titles_lose_control_characters_and_surrounding_space() {
        assert_eq!(
            sanitize_session_title("  Re\x1b[31mlease\n prep \t").as_deref(),
            Some("Re[31mlease prep")
        );
        assert_eq!(sanitize_session_title(" \x07\n "), None);
    }

    #[test]
    fn blank_inline_prompts_are_rejected_by_the_parser() {
        let project = tempfile::tempdir().expect("project");
        for flag in ["--system-prompt", "--append-system-prompt"] {
            for blank in ["", "  ", "\n\t\u{2003}"] {
                let error =
                    Cli::try_parse_from(["omnicli", flag, blank]).expect_err("blank prompt");
                assert_eq!(error.kind(), clap::error::ErrorKind::ValueValidation);
                assert!(error.to_string().contains(flag), "{error}");
            }
            let text = " \nGr\u{fc}\u{df}e \u{65e5}\u{672c}\u{8a9e}\t ";
            let config = resolve(project.path(), &[flag, text]).expect("visible prompt");
            if flag == "--system-prompt" {
                assert_eq!(config.system_prompt.as_deref(), Some(text));
                assert!(config.append_system_prompt.is_none());
            } else {
                assert_eq!(config.append_system_prompt.as_deref(), Some(text));
                assert!(config.system_prompt.is_none());
            }
        }
    }

    #[test]
    fn provider_configuration_requires_the_expected_model_and_endpoint() {
        let project = tempfile::tempdir().expect("project");
        let cases = [
            (&["--provider", "openai"][..], "--provider-model"),
            (&["--provider", "llama-cpp", "--provider-model", "local"][..], "--provider-base-url"),
            (
                &["--provider", "librechat", "--provider-model", "agent_abc123"][..],
                "--provider-base-url",
            ),
        ];
        for (flags, expected_error) in cases {
            assert!(
                resolve(project.path(), flags)
                    .expect_err("missing required option")
                    .contains(expected_error),
                "expected {expected_error} for {flags:?}"
            );
        }

        let ollama =
            resolve(project.path(), &["--provider", "ollama", "--provider-model", "llama3.1"])
                .expect("Ollama default endpoint");
        assert_eq!(
            ollama.provider.expect("provider selected").kind,
            crate::agent::wire::ProviderKind::Ollama
        );

        let config = resolve(
            project.path(),
            &[
                "--provider",
                "librechat",
                "--provider-model",
                "agent_abc123",
                "--provider-base-url",
                "https://chat.example/api/agents/v1",
                "--provider-api-key-env",
                "MICHELIN_API_KEY",
            ],
        )
        .expect("valid LibreChat configuration");
        let provider = config.provider.expect("provider selected");
        assert_eq!(provider.kind, crate::agent::wire::ProviderKind::LibreChat);
        assert_eq!(provider.model.as_deref(), Some("agent_abc123"));
        assert_eq!(provider.base_url.as_deref(), Some("https://chat.example/api/agents/v1"));
        assert_eq!(provider.api_key_env.as_deref(), Some("MICHELIN_API_KEY"));
    }

    #[test]
    fn provider_api_keys_are_environment_variable_names_only() {
        let project = tempfile::tempdir().expect("project");
        let error = resolve(
            project.path(),
            &[
                "--provider",
                "openai",
                "--provider-model",
                "gpt-4.1",
                "--provider-api-key-env",
                "sk-not-an-env-name",
            ],
        )
        .expect_err("secret-shaped value");
        assert!(error.contains("environment variable"), "{error}");

        let error = resolve(
            project.path(),
            &[
                "--provider",
                "ollama",
                "--provider-model",
                "llama3",
                "--provider-api-key-env",
                "OLLAMA_API_KEY",
            ],
        )
        .expect_err("local provider key");
        assert!(error.contains("not supported with Ollama"), "{error}");
    }

    #[test]
    fn copilot_provider_rejects_misleading_account_and_endpoint_options() {
        let project = tempfile::tempdir().expect("project");
        for flags in [
            &["--provider", "github-copilot", "--copilot-account", " "][..],
            &["--provider", "github-copilot", "--provider-base-url", "https://example.com/v1"][..],
        ] {
            assert!(resolve(project.path(), flags).is_err(), "unexpectedly accepted {flags:?}");
        }
    }

    #[test]
    fn provider_kinds_use_stable_cli_and_wire_names() {
        use crate::agent::wire::ProviderKind;

        for (name, kind) in [
            ("github-copilot", ProviderKind::GithubCopilot),
            ("openai", ProviderKind::OpenAi),
            ("ollama", ProviderKind::Ollama),
            ("llama-cpp", ProviderKind::LlamaCpp),
            ("librechat", ProviderKind::LibreChat),
        ] {
            let parsed =
                Cli::try_parse_from(["omnicli", "--provider", name]).expect("parse provider");
            assert_eq!(parsed.session_config.provider, Some(kind));
            assert_eq!(
                serde_json::to_string(&kind).expect("serialize provider"),
                format!("\"{name}\"")
            );
        }
    }
}
