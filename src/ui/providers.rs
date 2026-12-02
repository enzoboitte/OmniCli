// SPDX-License-Identifier: Apache-2.0

//! Full-screen `/providers` view, laid out like `/config`.

use crate::app::App;
use crate::app::github_login::DeviceCode;
use crate::app::providers_view::{
    FormRow, GITHUB_LOGIN_ACTIONS, KINDS, LIST_ACTIONS, ProviderForm, ProviderRow, ProvidersView,
    Screen, rows,
};
use crate::app::slash::provider_commands::kind_label;
use crate::ui::config::common::{help_style, selection_line, title_style};
use crate::ui::theme;
use ratatui::{
    Frame,
    layout::{Constraint, Direction, Layout, Margin},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Paragraph, Wrap},
};

pub(crate) fn render(frame: &mut Frame, app: &App) {
    let Some(view) = &app.providers_view else { return };
    let area = frame.area();
    if area.width < 30 || area.height < 10 {
        frame.render_widget(
            Paragraph::new("Window too small. Resize to manage providers.\nEsc close")
                .wrap(Wrap { trim: false }),
            area,
        );
        return;
    }
    let inner = area.inner(Margin { vertical: 1, horizontal: 2 });
    let (message, is_error) = view.message.clone().unwrap_or_default();
    let message_height = if message.is_empty() { 0 } else { 2 };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(3),
            Constraint::Length(message_height),
            Constraint::Length(1),
        ])
        .split(inner);

    frame.render_widget(Paragraph::new(header(view)), chunks[0]);

    let (lines, selected_line) = match &view.screen {
        Screen::List => list_lines(app, view),
        Screen::Kinds => kinds_lines(view),
        Screen::Form(form) => form_lines(form, view.selected),
        Screen::ConfirmRemove(form) => confirm_lines(form, view.selected),
        Screen::GithubLogin { code, .. } => github_login_lines(code.as_ref(), view.selected),
    };
    let height = usize::from(chunks[2].height);
    let scroll = (selected_line + 1).saturating_sub(height);
    frame.render_widget(
        Paragraph::new(lines).scroll((u16::try_from(scroll).unwrap_or(0), 0)),
        chunks[2],
    );

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            message,
            Style::default().fg(if is_error { theme::STATUS_ERROR } else { theme::DIM }),
        )))
        .wrap(Wrap { trim: false }),
        chunks[3],
    );
    frame.render_widget(
        Paragraph::new(help_text(view)).style(help_style()).wrap(Wrap { trim: false }),
        chunks[4],
    );
}

fn header(view: &ProvidersView) -> Line<'static> {
    let step = match &view.screen {
        Screen::List => "Accounts".to_owned(),
        Screen::Kinds => "Add an account".to_owned(),
        Screen::Form(form) => match &form.editing {
            Some(name) => format!("Edit {name}"),
            None => format!("New {} account", kind_label(form.kind)),
        },
        Screen::ConfirmRemove(form) => {
            format!("Remove {}", form.editing.as_deref().unwrap_or_default())
        }
        Screen::GithubLogin { form, .. } => format!("Sign in {} on GitHub", form.name.trim()),
    };
    Line::from(vec![
        Span::styled(
            " AI providers ",
            Style::default().fg(Color::Black).bg(theme::RUST_ORANGE).add_modifier(Modifier::BOLD),
        ),
        Span::raw("  "),
        Span::styled(step, title_style()),
    ])
}

fn help_text(view: &ProvidersView) -> &'static str {
    match &view.screen {
        Screen::List => "Up/Down select  Enter open  Esc close",
        Screen::Kinds | Screen::ConfirmRemove(_) => "Up/Down select  Enter confirm  Esc back",
        Screen::GithubLogin { .. } => "Up/Down select  Enter confirm  Esc cancel the login",
        Screen::Form(_) => "Type to edit  Up/Down/Tab move  Enter next or confirm  Esc back",
    }
}

fn dim() -> Style {
    Style::default().fg(theme::DIM)
}

fn state_style(state: &str) -> Style {
    match state {
        "connected" => Style::default().fg(Color::Green),
        "pending" => Style::default().fg(theme::STATUS_WARNING),
        "error" => Style::default().fg(theme::STATUS_ERROR),
        _ => dim(),
    }
}

fn pad(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count >= width {
        let mut cut: String = text.chars().take(width.saturating_sub(1)).collect();
        cut.push(' ');
        cut
    } else {
        format!("{text}{}", " ".repeat(width - count))
    }
}

fn section(title: &str) -> Line<'static> {
    Line::from(Span::styled(title.to_owned(), title_style()))
}

fn list_lines(app: &App, view: &ProvidersView) -> (Vec<Line<'static>>, usize) {
    let rows = rows(app);
    let name_width = rows.iter().map(|row| row.name.chars().count()).max().unwrap_or(4).max(4) + 2;
    let label_width =
        rows.iter().map(|row| row.label.chars().count()).max().unwrap_or(8).max(8) + 2;
    let mut lines = vec![section("Accounts"), Line::default()];
    let mut selected_line = 0;
    if rows.is_empty() {
        lines.push(Line::from(Span::styled(
            "  No provider yet: the session is still connecting.",
            dim(),
        )));
    } else {
        lines.push(Line::from(Span::styled(
            format!(
                "  {}{}{}{}{}",
                pad("Name", name_width),
                pad("Provider", label_width),
                pad("State", 15),
                pad("Models", 8),
                "Account / URL"
            ),
            dim(),
        )));
    }
    for (index, row) in rows.iter().enumerate() {
        let selected = view.selected == index;
        if selected {
            selected_line = lines.len();
        }
        lines.push(selection_line(provider_line(row, name_width, label_width), selected));
        if selected && let Some(message) = row.message.as_deref().filter(|m| !m.trim().is_empty()) {
            lines.push(Line::from(Span::styled(format!("    {}", message.trim()), dim())));
        }
    }
    lines.push(Line::default());
    lines.push(section("Actions"));
    lines.push(Line::default());
    for (offset, (_, label)) in LIST_ACTIONS.iter().enumerate() {
        let selected = view.selected == rows.len() + offset;
        if selected {
            selected_line = lines.len();
        }
        lines.push(selection_line(Line::from(Span::raw((*label).to_owned())), selected));
    }
    (lines, selected_line)
}

fn provider_line(row: &ProviderRow, name_width: usize, label_width: usize) -> Line<'static> {
    let state = if row.active { format!("{} *", row.state) } else { row.state.clone() };
    let models = row.models.map_or_else(|| "-".to_owned(), |count| count.to_string());
    let mut spans = vec![
        Span::styled(pad(&row.name, name_width), Style::default().fg(Color::White)),
        Span::raw(pad(&row.label, label_width)),
        Span::styled(pad(&state, 15), state_style(&row.state)),
        Span::raw(pad(&models, 8)),
        Span::styled(row.target.clone(), dim()),
    ];
    if !row.saved {
        spans.push(Span::styled("  (read only)", dim()));
    }
    Line::from(spans)
}

fn kinds_lines(view: &ProvidersView) -> (Vec<Line<'static>>, usize) {
    let mut lines = vec![section("Choose the provider"), Line::default()];
    let mut selected_line = 0;
    for (index, kind) in KINDS.iter().enumerate() {
        let selected = view.selected == index;
        if selected {
            selected_line = lines.len();
        }
        let line = Line::from(vec![
            Span::styled(pad(kind_label(*kind), 18), Style::default().fg(Color::White)),
            Span::styled(kind_hint(*kind), dim()),
        ]);
        lines.push(selection_line(line, selected));
    }
    lines.push(Line::default());
    let selected = view.selected == KINDS.len();
    if selected {
        selected_line = lines.len();
    }
    lines.push(selection_line(Line::from("Back"), selected));
    (lines, selected_line)
}

fn kind_hint(kind: crate::agent::wire::ProviderKind) -> &'static str {
    use crate::agent::wire::ProviderKind;
    match kind {
        ProviderKind::GithubCopilot => "A GitHub account: local login or a login with its token",
        ProviderKind::LibreChat => "LibreChat Agents API (OpenAI compatible) with an API key",
        ProviderKind::OpenAi => "OpenAI API with an API key",
        ProviderKind::Ollama => "Local or remote Ollama server",
        ProviderKind::LlamaCpp => "llama.cpp server",
        ProviderKind::Gemini => "Google Gemini API with an API key",
        ProviderKind::Anthropic => "Claude: the signed-in subscription or an API key",
    }
}

fn form_lines(form: &ProviderForm, selected: usize) -> (Vec<Line<'static>>, usize) {
    let mut lines = vec![section(kind_label(form.kind)), Line::default()];
    let mut selected_line = 0;
    let mut buttons_started = false;
    for (index, row) in form.rows().into_iter().enumerate() {
        let is_selected = index == selected;
        let field = match row {
            FormRow::Name => Some((
                "Name",
                form.name.clone(),
                if form.editing.is_some() {
                    "Cannot be changed".to_owned()
                } else {
                    "Prefix of its models in /model".to_owned()
                },
            )),
            FormRow::Target => {
                Some((form.target_label(), form.target.clone(), form.target_hint().to_owned()))
            }
            FormRow::Key => {
                Some((form.key_label(), "*".repeat(form.key.chars().count()), form.key_hint()))
            }
            FormRow::Auth => Some((
                "Sign in with",
                form.auth_choice_label().to_owned(),
                "Enter or Left/Right to switch".to_owned(),
            )),
            _ => None,
        };
        if let Some((label, value, hint)) = field {
            if is_selected {
                selected_line = lines.len();
            }
            let editable =
                !(row == FormRow::Name && form.editing.is_some()) && row != FormRow::Auth;
            let mut spans = vec![
                Span::styled(pad(label, 16), Style::default().fg(Color::White)),
                Span::raw("["),
                Span::styled(value, Style::default().fg(Color::White)),
            ];
            if is_selected && editable {
                spans.push(Span::styled(
                    " ",
                    Style::default().bg(theme::RUST_ORANGE).fg(Color::Black),
                ));
            }
            spans.push(Span::raw("]"));
            lines.push(selection_line(Line::from(spans), is_selected));
            lines.push(Line::from(Span::styled(format!("    {hint}"), dim())));
            continue;
        }
        if !buttons_started {
            buttons_started = true;
            lines.push(Line::default());
        }
        if is_selected {
            selected_line = lines.len();
        }
        let label = match row {
            FormRow::Save => "Save",
            FormRow::Remove => "Remove this account",
            _ => "Cancel",
        };
        let style = if row == FormRow::Remove {
            Style::default().fg(theme::STATUS_ERROR)
        } else {
            Style::default().fg(Color::White)
        };
        lines.push(selection_line(Line::from(Span::styled(label, style)), is_selected));
    }
    (lines, selected_line)
}

fn github_login_lines(code: Option<&DeviceCode>, selected: usize) -> (Vec<Line<'static>>, usize) {
    let mut lines = vec![section("GitHub Copilot account"), Line::default()];
    match code {
        Some(code) => {
            lines.push(Line::from(vec![
                Span::raw("1. Open  "),
                Span::styled(code.verification_uri.clone(), Style::default().fg(Color::Cyan)),
                Span::styled("  (with the account signed in on github.com)", dim()),
            ]));
            lines.push(Line::default());
            lines.push(Line::from(vec![
                Span::raw("2. Enter the code  "),
                Span::styled(
                    format!(" {} ", code.user_code),
                    Style::default()
                        .fg(Color::Black)
                        .bg(theme::RUST_ORANGE)
                        .add_modifier(Modifier::BOLD),
                ),
            ]));
            lines.push(Line::default());
            lines.push(Line::from(Span::styled(
                "3. Authorize the app: this view saves the account once GitHub confirms.",
                dim(),
            )));
        }
        None => lines.push(Line::from(Span::styled("Asking GitHub for a code...", dim()))),
    }
    lines.push(Line::default());
    let first = lines.len();
    for (index, label) in GITHUB_LOGIN_ACTIONS.iter().enumerate() {
        lines.push(selection_line(Line::from(*label), index == selected));
    }
    (lines, first + selected)
}

fn confirm_lines(form: &ProviderForm, selected: usize) -> (Vec<Line<'static>>, usize) {
    let name = form.editing.clone().unwrap_or_default();
    let lines = vec![
        section(&format!("Remove the account {name}?")),
        Line::from(Span::styled("Its key is deleted from the OS keychain.", dim())),
        Line::default(),
        selection_line(
            Line::from(Span::styled("Yes, remove it", Style::default().fg(theme::STATUS_ERROR))),
            selected == 0,
        ),
        selection_line(Line::from("No, keep it"), selected == 1),
    ];
    (lines, 3 + selected)
}
