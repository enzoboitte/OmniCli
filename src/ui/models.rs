// SPDX-License-Identifier: Apache-2.0

//! Full-screen `/model` view, laid out like `/config`.

use crate::app::App;
use crate::app::models_view::groups;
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
    let Some(view) = &app.models_view else { return };
    let area = frame.area();
    if area.width < 30 || area.height < 10 {
        frame.render_widget(
            Paragraph::new("Window too small. Resize to choose a model.\nEsc close")
                .wrap(Wrap { trim: false }),
            area,
        );
        return;
    }
    let inner = area.inner(Margin { vertical: 1, horizontal: 2 });
    let (message, is_error) = view.message.clone().unwrap_or_default();
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(3),
            Constraint::Length(u16::from(!message.is_empty())),
            Constraint::Length(1),
        ])
        .split(inner);

    let groups = groups(app, &view.query);
    let total: usize = groups.iter().map(|group| group.models.len()).sum();
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(
                " Models ",
                Style::default()
                    .fg(Color::Black)
                    .bg(theme::RUST_ORANGE)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::raw("  "),
            Span::styled(format!("{total} available"), Style::default().fg(theme::DIM)),
        ])),
        chunks[0],
    );
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Search  ", title_style()),
            Span::styled(view.query.clone(), Style::default().fg(Color::White)),
            Span::styled(" ", Style::default().bg(theme::RUST_ORANGE)),
        ]))
        .style(Style::default().bg(theme::USER_MSG_BG)),
        chunks[2],
    );

    let mut lines = Vec::new();
    let mut selected_line = 0;
    let mut index = 0;
    if groups.is_empty() {
        let text = if app.sdk_inventory.available_models.is_empty() {
            "No model advertised yet: the session is still connecting."
        } else {
            "No model matches the search."
        };
        lines.push(Line::from(Span::styled(text, Style::default().fg(theme::DIM))));
    }
    for group in &groups {
        if !lines.is_empty() {
            lines.push(Line::default());
        }
        lines.push(Line::from(Span::styled(group.title.clone(), title_style())));
        for model in &group.models {
            let selected = index == view.selected;
            if selected {
                selected_line = lines.len();
            }
            let mut spans = vec![
                Span::styled(format!("{:<28}", model.name), Style::default().fg(Color::White)),
                Span::styled(model.id.clone(), Style::default().fg(theme::DIM)),
            ];
            if model.current {
                spans.push(Span::styled("  current", Style::default().fg(Color::Green)));
            }
            lines.push(selection_line(Line::from(spans), selected));
            index += 1;
        }
    }
    let height = usize::from(chunks[4].height);
    let scroll = (selected_line + 2).saturating_sub(height);
    frame.render_widget(
        Paragraph::new(lines).scroll((u16::try_from(scroll).unwrap_or(0), 0)),
        chunks[4],
    );

    frame.render_widget(
        Paragraph::new(Span::styled(
            message,
            Style::default().fg(if is_error { theme::STATUS_ERROR } else { theme::DIM }),
        )),
        chunks[5],
    );
    frame.render_widget(
        Paragraph::new("Type to search  Up/Down select  Enter switch  Ctrl+U clear  Esc close")
            .style(help_style())
            .wrap(Wrap { trim: false }),
        chunks[6],
    );
}
