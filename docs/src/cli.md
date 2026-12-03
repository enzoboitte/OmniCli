# CLI commands and options

Use this reference for launch syntax, option lifetimes, completions and local manuals. For a guided introduction, start with [Your first session](usage.md). Commands here run in your shell; [slash commands](commands.md) run inside the app.

## Start a session

Start a new session in the current directory:

```bash
omnicli
```

Start with an initial prompt:

```bash
omnicli "Explain this project"
```

The prompt is sent automatically after project trust, startup dialogs, and session selection are complete. The TUI stays open for follow-up messages.

Start in a specific working directory:

```bash
omnicli -C path/to/project
```

## Resume or continue

Resume a previous session:

```bash
omnicli resume
```

Resume by session id:

```bash
omnicli resume <session_id>
```

The Claude-style flags use the same resume workflow:

```bash
omnicli --resume
omnicli -r <session_id> "Continue reviewing the changes"
omnicli --continue
omnicli -c "Finish the review"
```

`--resume` without an ID opens the session picker. `--continue` selects the most recently modified SDK-visible session for the working directory, including its git worktrees; this includes sessions created by `omnicli`. If no session exists, it starts a new one. Resume accepts session IDs; name and transcript-path lookup are not supported. Use `--resume=<session_id>` to make the ID boundary explicit, or `--resume -- "prompt"` to open the picker with an initial prompt. `--resume`, `--continue`, and the `resume` subcommand cannot be combined.

## Initial session choices

Choose how the initial session starts:

Use models and agents available to your account and project. The `reviewer` name below is an example of a configured agent; `/docs agents` shows the current session's choices.

```bash
omnicli --model opus --effort high --permission-mode plan "Review this project"
omnicli --agent reviewer "Review the current changes"
omnicli resume <session_id> --model sonnet --effort medium
```

`--model`, `--effort`, `--permission-mode`, and `--agent` apply to the initial new or resumed session before its first prompt. They do not write saved preferences. Later sessions started inside the TUI use saved settings. Model aliases, full model IDs, agent names, and model-specific effort availability are resolved by the SDK. Effort values are `low`, `medium`, `high`, `xhigh`, and `max`; `max` is a session-only override. Permission modes are `default`, `auto`, `acceptEdits`, `plan`, `dontAsk`, and `bypassPermissions`.

## Name or fork a session

Name the session as you start it, or branch from an existing one:

```bash
omnicli -n "Release prep"
omnicli --continue --name "Release prep, day two"
omnicli --continue --fork-session --name "Experiment"
```

`-n, --name` names a new session or renames the session being resumed or continued. A new or forked session takes the name as its title, and the SDK reports a new session's title after its first turn. A resumed session is renamed once it has connected, through the same SDK rename as the Status tab, so a resume that fails to start, or that asks you to sign in, leaves its saved title unchanged; a rename that fails is shown as an error and the resumed session stays open. Control characters are removed and a name with no visible characters is rejected. `--fork-session` resumes under a new session ID and leaves the original conversation and its title unchanged; it requires `--resume`, `--continue` or the `resume` subcommand. With `--continue` and no earlier session in the directory, `--fork-session` has nothing to fork and a plain new session starts. The resume hint after exit shows the new session ID. Both apply to the initial session only.

## Process-wide launch configuration

Add directories, settings, MCP servers and system prompt text for a run. Replace the example paths with existing directories and files:

```bash
omnicli --add-dir ../shared --settings ./settings.json --mcp-config ./mcp.json
omnicli --settings '{"cleanupPeriodDays": 7}' --strict-mcp-config --mcp-config ./mcp.json
omnicli --system-prompt-file ./release-bot.md --append-system-prompt "Answer in German."
```

- `--add-dir <PATH>` gives Claude access to a directory beyond the working directory; repeat it for more.
- `--settings <JSON_OR_FILE>` takes a JSON object inline (a value starting with `{`) or the path of a JSON file. It becomes the SDK's flag-settings layer, which outranks the user, project and local settings files; managed policy still outranks it. The layer reaches SDK behaviour only: `omnicli`'s own interface preferences (tips, notifications, time format, auto-scroll) are read from the saved settings files, so putting them in `--settings` does nothing. Explicit launch options such as `--model` are applied as SDK options of their own. `omnicli` lays two host restrictions over this layer: `feedbackDrafts` is always `off`, and `crossSessionInbound` is `refuse` unless the value in effect, from this layer or else the saved settings, is `accept` or `refuse`. Draft review and held peer-message review need surfaces `omnicli` does not have.
- `--mcp-config <JSON_OR_FILE>` takes the same inline-or-file form, with an object that contains `mcpServers`, and can be repeated. Servers are merged in command-line order, and a later server replaces an earlier one of the same name. The SDK validates each server definition. `--strict-mcp-config` restricts the session to the servers supplied this way, ignoring project `.mcp.json`, user settings, plugins and agent definitions; without any `--mcp-config` it starts the session with no MCP servers.
- `--system-prompt <TEXT>` or `--system-prompt-file <PATH>` replaces the default system prompt, and `--append-system-prompt <TEXT>` or `--append-system-prompt-file <PATH>` appends instructions to it. The text and file spellings of each option cannot be combined, and an empty prompt, inline or in a file, is rejected. `omnicli` keeps one instruction of its own in every system prompt, which tells Claude not to stop the bridge runtime process: appended text follows it, and a replacement prompt is followed by it.

Relative paths resolve against `--dir`, or the current directory without it. Everything is read and checked before logging, the bridge or the terminal starts: a missing directory, an unreadable or empty file, invalid JSON or an MCP config without `mcpServers` stops the launch with an error that names the flag, and nothing is renamed, written or started. Files are read once at startup, so later edits do not reach a running session. None of these flags write saved preferences, and the Config window shows the saved settings files, not the `--settings` layer.

The configuration flags in this section stay in effect for every session the process starts, including `/new-session`, sessions opened with `/resume` and a new session after login. The SDK records a conversation's system prompt on its first request where recording is enabled; a resumed or continued session then keeps the recorded prompt and ignores a different one, until compaction or a new session. Launch flags apply to interactive launches and cannot be combined with support commands.

## AI providers

Without `--provider`, a Claude session also reaches every connected AI provider. Manage them from inside the app:

| Command | Effect |
| --- | --- |
| `/providers` + Enter | Show providers and accounts with their state and model count, and open a menu: **Add an account** (pick the type, then type the name, URL or GitHub login, and the hidden key), select an account to change its key, URL or login or to remove it, or reconnect every provider. Keys and tokens are saved in `provider-secrets.json` next to `providers.json`, readable only by your user (mode `0600`); the OS keychain is never used, so no system password prompt appears. |
| `/model` + Enter | Open the interactive picker listing the models of every provider (Claude, Copilot accounts, OpenAI, Ollama, llama.cpp, LibreChat); pick one with the arrows and Enter. The conversation continues with the new model, and the choice is restored at the next start. |

Typing `/` at any step of the `/providers` menu cancels it. The mouse wheel scrolls the conversation inside the app; the prompt stays in place.

Saved providers (without secrets) live in `providers.json` next to the app settings. The GitHub account logged in with `copilot login`, `OPENAI_API_KEY` and a local Ollama server are detected automatically. A provider in error stays listed in `/providers` with its message. Switching models is refused while a provider turn is running. The default execution mode chosen with `/mode classic|agent` or `Ctrl+T` is saved in the same file as `execution_mode`.

Alternatively, run a whole session on one provider with `--provider`:

```bash
omnicli --provider openai --provider-model gpt-4.1
omnicli --provider ollama --provider-model llama3.1
omnicli --provider llama-cpp --provider-model local-model \
  --provider-base-url http://127.0.0.1:8080/v1
omnicli --provider librechat --provider-model <AGENT_ID> \
  --provider-base-url "$LIBRECHAT_BASE_URL" \
  --provider-api-key-env LIBRECHAT_API_KEY
omnicli --provider github-copilot
```

`--provider-model` is the model name accepted by the selected provider. For LibreChat's Agents API, it must be an accessible **agent ID**, not a model name such as `gpt-4o`; list available IDs with `GET <BASE_URL>/models`; an inaccessible ID fails at startup with the list of accessible agents. The base URL is the Agents API root (ending in `/api/agents/v1`), and the bridge calls its OpenAI-compatible Responses route, which keeps tool calls working. OpenAI also uses the Responses API; Ollama and llama.cpp use Chat Completions. LibreChat authenticates with `Authorization: Bearer ...`; put the key in the environment variable named by `--provider-api-key-env`, never on the command line. OpenAI defaults to `OPENAI_API_KEY`; LibreChat defaults to `LIBRECHAT_API_KEY`.

The local providers do not use API keys. `--provider-base-url` is required for llama.cpp and LibreChat; Ollama uses its local OpenAI-compatible endpoint by default. `--copilot-account <LOGIN>` selects one of several GitHub accounts: the token comes from `OMNICLI_GITHUB_TOKEN_<LOGIN>` (login upper-cased, `-` replaced by `_`), otherwise from `gh auth token --user <LOGIN>`. Without it, Copilot uses the existing Copilot CLI login (`copilot login`). Non-Claude providers run through the GitHub Copilot SDK runtime: tools, file edits and shell commands ask for permission like Claude sessions, unless `--permission-mode bypassPermissions` is set. Their turns are saved under `~/.claude/omnicli/transcripts/` (or `$CLAUDE_CONFIG_DIR`), so resuming a session shows them again among the Claude turns and gives them back to the models as context; settings management stays Claude-only. `/rewind` also works for these sessions: before each prompt the bridge snapshots the working tree into a private git store under `~/.claude/omnicli/checkpoints/`, so restoring files puts edited, deleted and created files back (ignored files and nested repositories are left alone; prompts sent before this feature have no file checkpoint). These flags apply to sessions started by this process, including `/new`. `--model` cannot be combined with `--provider`; use `--provider-model` instead.

`--mode agent` selects the orchestrator execution mode for non-Claude providers (see [`/mode`](commands.md#execution-modes)). It applies to every session this process starts and overrides the saved default without writing it. Claude sessions always run in `classic` mode.

### Features with provider models

Provider models (Copilot, OpenAI, Ollama, llama.cpp, LibreChat) share these features with Claude models:

- Questions: when the model asks the user something (the `ask_user` tool), the same inline question UI as Claude's opens; pick a choice or type an answer.
- Custom commands and skills from `.claude/commands` and `.claude/skills` (project, parent directories and `~/.claude`) run with their arguments (`$ARGUMENTS`, `$1`...). Skills are also offered to the model, and `CLAUDE.md`/`AGENTS.md` instructions are loaded.
- `/init`, `/review`, `/security-review` and `/pr-comments` send equivalent prompts to the provider model; `/compact` compacts the provider conversation.
- `/btw` answers a side question with the current provider model, without tools.
- `/agent-resume` continues the interrupted agent-mode run saved for the project, and `/agent-discard` drops it (see [agent mode](commands.md)).
- `/config` reads and edits the saved settings, such as the agent-mode worker count.
- `/effort` sets the reasoning effort of models that support it (Copilot models that advertise it, OpenAI reasoning models, LibreChat).
- `/usage` shows the quota of every connected GitHub Copilot account next to the Claude limits, and names the providers that expose no quota (OpenAI, LibreChat, Ollama, llama.cpp); `/export` exports the whole conversation, including turns answered by provider models.
- MCP servers configured for Claude (`~/.claude.json`, `.mcp.json`) are passed to the provider session.

### Context window of provider models

Each provider model has a context window, taken from the first source that knows it: a `context_window` set on its entry in `providers.json` (for example `"context_window": 32768` for a llama.cpp server started with `-c 32768`), the size the provider's model list reports, the size an Ollama (`/api/show`) or llama.cpp (`/props`) server reports, and otherwise a default of 130 000 tokens. The status bar shows `Context: X% of <window>` against that window (`Context: <window>` until the first usage is measured), and `/context` says where the window comes from.

The runtime's prompt is sized to the window:

| Window | System prompt | MCP tools | Skills | Large tool outputs |
| --- | --- | --- | --- | --- |
| 100k tokens and more | complete | all loaded | project and `~/.claude` | runtime default |
| 32k to 100k | rules without their examples | loaded on demand (tool search) past 12 tools | project and `~/.claude` | kept in a file past ~6% of the window |
| under 32k | condensed guidance; safety and project instructions unchanged | all loaded on demand | project only | kept in a file past ~6% of the window |

The orchestrator and worker tools of agent mode are always loaded. Switching to a model with a smaller window compacts the conversation first, on the current model, when it fills more than 75% of the new window; if it still does not fit, or the new window needs a different prompt size, the new model starts a fresh runtime that receives an excerpt of the conversation sized to its window. A notice names the old and new windows and each automatic compaction.

In a Claude session, other Claude Code commands that do not call the model (`/cost`, `/color`, `/memory`...) still run through Claude while a provider model is selected. In a `--provider` session they are unavailable, and so are Anthropic account commands such as `/login` and `/extra-usage`.

## Argument and path validation

An initial prompt whose text matches a subcommand name can be passed after `--`, for example `omnicli -- "doctor"`. Startup arguments cannot be combined with support commands such as `doctor`, `logs`, `config`, or `completions`.

`--dir` and `--bridge-script` are checked before the terminal, trust prompt, or bridge start. A missing path, a file where a directory is expected, a directory where the script is expected, a path behind a directory that cannot be searched, a directory without read or search (execute) permission, or a script that cannot be read prints an error naming the flag and exits with status 2. Nothing is saved. Support commands do not refuse them: `omnicli --bridge-script <PATH> doctor` reports the same bridge script problem as a failed check instead.

A relative `--dir` is resolved against the current directory to its absolute path, with `.` and `..` resolved (following symlinks on Unix, lexically on Windows), before it is used for the session, shown as `Loc:`, or read by `config` and `doctor`. An absolute `--dir` is used as given. `omnicli --dir .` shows and uses the current directory's path, not `.`.

After the TUI exits, the app prints a resume hint whenever a session was established, using the active or most recently established session id.

## CLI Options

The installed `omnicli --help` command exposes these options:

Use `-h` or `--help` for help and `-V` or `--version` for the installed version. `omnicli help <command>` shows a subcommand's help.

| Option | Purpose |
| --- | --- |
| `-r, --resume [ID]` | Resume by session ID, or open the picker without an ID. |
| `-c, --continue` | Continue the latest session for the working directory and its git worktrees; start new if none exists. |
| `--model <MODEL>` | Set the initial session model without changing saved preferences. |
| `--effort <LEVEL>` | Set the initial session effort; availability depends on the model. |
| `--permission-mode <MODE>` | Set the initial session permission mode without changing saved preferences. |
| `--agent <NAME>` | Select the main-thread agent for the initial session. |
| `--mode <MODE>` | Start sessions in `classic` or `agent` execution mode without changing the saved default. |
| `-n, --name <TEXT>` | Name a new session, or rename the session being resumed. |
| `--fork-session` | Resume under a new session ID, leaving the original unchanged. |
| `--provider <PROVIDER>` | Select `github-copilot`, `openai`, `ollama`, `llama-cpp`, or `librechat`; Claude is the default. |
| `--provider-model <MODEL>` | Set the selected provider's model identifier (an agent ID for LibreChat). |
| `--provider-base-url <URL>` | Set an OpenAI-compatible API base URL. |
| `--provider-api-key-env <ENV_VAR>` | Name the environment variable containing the OpenAI or LibreChat API key. |
| `--copilot-account <LOGIN>` | Choose a GitHub account available through `gh auth`. |
| `--add-dir <PATH>` | Add a directory Claude may access; repeatable. |
| `--settings <JSON_OR_FILE>` | Apply temporary settings as inline JSON or a JSON file. |
| `--mcp-config <JSON_OR_FILE>` | Add MCP servers from inline JSON or a file with an `mcpServers` object; repeatable. |
| `--strict-mcp-config` | Use only the MCP servers from `--mcp-config`. |
| `--system-prompt <TEXT>` | Replace the default system prompt for new sessions. |
| `--system-prompt-file <PATH>` | Read the replacement system prompt from a file. |
| `--append-system-prompt <TEXT>` | Append instructions to the system prompt for new sessions. |
| `--append-system-prompt-file <PATH>` | Read the appended system prompt instructions from a file. |
| `--no-update-check` | Disable startup update checks. |
| `-C, --dir <DIR>` | Run in a specific working directory, which must exist and be readable and searchable. |
| `--bridge-script <PATH>` | Use a specific Agent SDK bridge script, which must be a readable file. |
| `--enable-logs` | Add detailed info-level diagnostics to the always-on warning and error log. |
| `--diagnostics-preset <runtime\|session\|render\|bridge\|full>` | Use a named diagnostics filter. |
| `--log-file <PATH>` | Write tracing diagnostics to a specific file. |
| `--log-filter <FILTER>` | Use explicit tracing filter directives. |
| `--log-append` | Append to an explicit log file; without `--log-file`, use the legacy shared default log. |

See [Diagnostics](diagnostics.md) before enabling verbose logs.

## Support And Diagnostics

Use support commands when you need a repeatable snapshot of the local environment or diagnostic logs.

| Command | Purpose |
| --- | --- |
| `omnicli doctor` | Run installation, runtime, config path, log path, npm metadata, and credential checks. |
| `omnicli doctor --json` | Emit the diagnostics report as JSON. |
| `omnicli logs` | Show diagnostics log locations and useful follow-up commands. |
| `omnicli logs --tail <LINES>` | Print redacted lines from the latest discovered log. |
| `omnicli logs --bundle --yes` | Write a redacted ZIP debug bundle. |
| `omnicli config` | Show resolved config paths and file states. |
| `omnicli config show` | Show a concise redacted config summary. |
| `omnicli config export --output <PATH>` | Write a redacted config export without overwriting existing files. |

See [Diagnostics](diagnostics.md) for command options, logging presets, bundle contents and sharing guidance. These support commands do not open the chat UI.

## Shell Completions

`omnicli completions <shell>` prints a completion script for `bash`, `zsh`, `fish`, `powershell`, or `elvish`. It works with script, npm, archive, and source installations and does not start the bridge or require credentials. All five scripts suggest CLI commands and flags. Bash, Zsh, and Fish also suggest fixed choices such as effort levels; the generated PowerShell and Elvish scripts currently complete command and option names. They do not query live session IDs, model catalogs, or agents. The TUI's slash-command completion is separate.

For PowerShell, enable completions in the current session:

```powershell
omnicli completions powershell | Out-String | Invoke-Expression
```

Put that same line in your PowerShell `$PROFILE` to enable completions in future sessions. For Bash, run the following and add it to `~/.bashrc` for future shells:

```bash
source <(omnicli completions bash)
```

For Zsh, generate the script:

```zsh
mkdir -p ~/.zfunc
omnicli completions zsh > ~/.zfunc/_omnicli
```

Add `fpath=(~/.zfunc $fpath)` to `~/.zshrc` before its completion initialization. If completion is not already initialized, add `autoload -Uz compinit` followed by `compinit` after the `fpath` line.

For Fish:

```fish
mkdir -p ~/.config/fish/completions
omnicli completions fish > ~/.config/fish/completions/omnicli.fish
```

Regenerate scripts saved to disk after upgrading `omnicli`. The PowerShell and Bash startup lines above generate completions from the currently installed binary each time the shell starts.

## Man Pages

A man page is a local command reference opened in a terminal with the Unix `man` viewer.

Unix release archives include generated manuals under `share/man/man1/`, including a root page and pages for visible subcommands. The Unix installer links them into `share/man/man1/` beside the installation's `bin` directory, normally `~/.local/share/man/man1/`. Open the manual with:

```bash
man omnicli
man omnicli-config-show
```

If your man viewer does not search that directory, use `MANPATH="$HOME/.local/share/man:" man omnicli`; the trailing colon preserves its default search paths. Custom `--bin-dir` installations use the corresponding sibling `share/man` directory. Uninstall removes only manual links pointing into the script installation.

For npm, source, or manually extracted installations, generate the pages locally with the packaging command:

```bash
omnicli man ./man-pages
man ./man-pages/omnicli.1
```

The `man` generator is hidden from normal command help because it is primarily a packaging utility. It works on Windows too, although viewing the output requires a Unix-compatible man viewer. Help, completion scripts, and manual pages all derive from the same CLI definitions.
