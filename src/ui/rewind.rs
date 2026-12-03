// SPDX-License-Identifier: Apache-2.0

//! Full-screen prompt picker opened by a double Esc: the prompts sent in the conversation, then
//! the three ways back to the chosen one.

use crate::app::App;
use crate::app::rewind_view::{RESTORE_OPTIONS, RewindView};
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
    let Some(view) = &app.rewind_view else { return };
    let area = frame.area();
    if area.width < 30 || area.height < 10 {
        frame.render_widget(
            Paragraph::new("Window too small. Resize to choose a prompt.\nEsc close")
                .wrap(Wrap { trim: false }),
            area,
        );
        return;
    }
    let inner = area.inner(Margin { vertical: 1, horizontal: 2 });
    let message = view.message.clone().unwrap_or_default();
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(3),
            Constraint::Length(u16::from(!message.is_empty())),
            Constraint::Length(1),
        ])
        .split(inner);

    let targets = &app.sdk_inventory.rewind_targets;
    let width = usize::from(chunks[2].width).saturating_sub(8).max(10);
    let subtitle = if view.choosing.is_some() {
        "Choose what to restore".to_owned()
    } else {
        format!("{} prompts, latest first", targets.len())
    };
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(
                " Rewind ",
                Style::default()
                    .fg(Color::Black)
                    .bg(theme::RUST_ORANGE)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::raw("  "),
            Span::styled(subtitle, Style::default().fg(theme::DIM)),
        ])),
        chunks[0],
    );

    let (lines, selected_line) = body_lines(app, view, width);
    let height = usize::from(chunks[2].height);
    let scroll = (selected_line + 2).saturating_sub(height);
    frame.render_widget(
        Paragraph::new(lines).scroll((u16::try_from(scroll).unwrap_or(0), 0)),
        chunks[2],
    );
    frame.render_widget(
        Paragraph::new(Span::styled(message, Style::default().fg(theme::STATUS_ERROR))),
        chunks[3],
    );
    let help = if view.choosing.is_some() {
        "Up/Down choose  Enter or 1-3 restore  Esc back"
    } else {
        "Up/Down select  Enter choose what to restore  Esc close"
    };
    frame.render_widget(
        Paragraph::new(help).style(help_style()).wrap(Wrap { trim: false }),
        chunks[4],
    );
}

/// The rows of the list or of the restore options, with the row of the highlighted entry.
fn body_lines(app: &App, view: &RewindView, width: usize) -> (Vec<Line<'static>>, usize) {
    let targets = &app.sdk_inventory.rewind_targets;
    let mut lines = Vec::new();
    let mut selected_line = 0;
    if let Some(option) = view.choosing {
        if let Some(target) = targets.get(view.selected) {
            lines.push(Line::from(Span::styled("Prompt", title_style())));
            lines.push(Line::from(Span::styled(
                truncate(&target.first_text, width),
                Style::default().fg(Color::White),
            )));
            lines.push(Line::default());
        }
        for (index, (_, label, detail)) in RESTORE_OPTIONS.iter().enumerate() {
            let selected = index == option;
            if selected {
                selected_line = lines.len();
            }
            lines.push(selection_line(
                Line::from(Span::styled(
                    format!("{}. {label}", index + 1),
                    Style::default().fg(Color::White),
                )),
                selected,
            ));
            lines.push(Line::from(Span::styled(
                format!("     {detail}"),
                Style::default().fg(theme::DIM),
            )));
        }
    } else if targets.is_empty() {
        let text = if app.sdk_inventory.rewind_targets_in_flight {
            "Loading the prompts of this conversation...".to_owned()
        } else if let Some(error) = &app.sdk_inventory.rewind_targets_error {
            error.clone()
        } else {
            "No prompt to go back to in this conversation yet.".to_owned()
        };
        lines.push(Line::from(Span::styled(text, Style::default().fg(theme::DIM))));
    } else {
        let total = targets.len();
        for (index, target) in targets.iter().enumerate() {
            let selected = index == view.selected;
            if selected {
                selected_line = lines.len();
            }
            lines.push(selection_line(
                Line::from(vec![
                    Span::styled(
                        format!("#{:<3} ", total - index),
                        Style::default().fg(theme::DIM),
                    ),
                    Span::styled(
                        truncate(&target.first_text, width),
                        Style::default().fg(Color::White),
                    ),
                ]),
                selected,
            ));
        }
    }
    (lines, selected_line)
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(width.saturating_sub(1)).collect();
    out.push('…');
    out
}
