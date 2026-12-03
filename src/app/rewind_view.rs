// SPDX-License-Identifier: Apache-2.0

//! Full-screen list of the prompts sent in the conversation, opened by a double Esc (or Space on
//! an empty input). Enter on a prompt offers the three ways back to it.

use crate::agent::types::RewindRestoreMode;
use crate::app::App;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// The restore choices, in the order they are offered.
pub(crate) const RESTORE_OPTIONS: [(RewindRestoreMode, &str, &str); 3] = [
    (
        RewindRestoreMode::Conversation,
        "Restore the conversation only",
        "go back to this prompt and put it in the input; files stay as they are",
    ),
    (
        RewindRestoreMode::Both,
        "Restore the conversation and the code",
        "go back to this prompt and undo the file changes made since",
    ),
    (
        RewindRestoreMode::Code,
        "Restore the code only",
        "put the files back as they were at this prompt; the conversation stays as it is",
    ),
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RewindView {
    /// Highlighted prompt in `app.sdk_inventory.rewind_targets` (latest first).
    pub selected: usize,
    /// Highlighted restore option once a prompt is chosen.
    pub choosing: Option<usize>,
    pub message: Option<String>,
}

pub(crate) fn open(app: &mut App) {
    if app.session_runtime.session_id.is_none() || app.session_runtime.conn.is_none() {
        crate::app::events::push_system_message_with_severity(
            app,
            Some(crate::app::SystemSeverity::Warning),
            "Cannot rewind: no active session.",
        );
        return;
    }
    app.rewind_view = Some(Box::default());
    // Prompts sent since the last load must be listed too.
    crate::app::slash::request_rewind_targets(app, true);
    crate::app::view::set_fullscreen_view(app, crate::app::FullscreenView::Rewind);
}

fn close(app: &mut App) {
    app.rewind_view = None;
    crate::app::view::set_chat_surface(app);
}

pub(crate) fn handle_key(app: &mut App, key: KeyEvent) {
    let Some(mut view) = app.rewind_view.take() else {
        crate::app::view::set_chat_surface(app);
        return;
    };
    let total = app.sdk_inventory.rewind_targets.len();
    view.selected = view.selected.min(total.saturating_sub(1));
    if let Some(option) = view.choosing {
        match (key.code, key.modifiers) {
            (KeyCode::Esc | KeyCode::Left, _) => view.choosing = None,
            (KeyCode::Up, _) => {
                view.choosing = Some(option.checked_sub(1).unwrap_or(RESTORE_OPTIONS.len() - 1));
            }
            (KeyCode::Down, _) => view.choosing = Some((option + 1) % RESTORE_OPTIONS.len()),
            (KeyCode::Char(digit @ '1'..='3'), KeyModifiers::NONE) => {
                view.choosing = Some(usize::from(digit as u8 - b'1'));
                return restore(app, view);
            }
            (KeyCode::Enter, _) => return restore(app, view),
            _ => {}
        }
        view.message = None;
        app.rewind_view = Some(view);
        return;
    }
    match (key.code, key.modifiers) {
        (KeyCode::Esc, _) => return close(app),
        (KeyCode::Up, _) => view.selected = view.selected.saturating_sub(1),
        (KeyCode::Down, _) => view.selected = (view.selected + 1).min(total.saturating_sub(1)),
        (KeyCode::PageUp, _) => view.selected = view.selected.saturating_sub(10),
        (KeyCode::PageDown, _) => view.selected = (view.selected + 10).min(total.saturating_sub(1)),
        (KeyCode::Home, _) => view.selected = 0,
        (KeyCode::End, _) => view.selected = total.saturating_sub(1),
        (KeyCode::Enter | KeyCode::Right, _) if total > 0 => view.choosing = Some(0),
        _ => {}
    }
    view.message = None;
    app.rewind_view = Some(view);
}

fn restore(app: &mut App, mut view: Box<RewindView>) {
    let option = view.choosing.unwrap_or(0).min(RESTORE_OPTIONS.len() - 1);
    let target =
        app.sdk_inventory.rewind_targets.get(view.selected).map(|target| target.uuid.clone());
    let Some(target) = target else {
        view.choosing = None;
        app.rewind_view = Some(view);
        return;
    };
    if app.is_agent_turn_active() {
        view.message = Some("Wait for the current turn to finish to rewind.".to_owned());
        app.rewind_view = Some(view);
        return;
    }
    close(app);
    crate::app::slash::start_rewind(app, target, RESTORE_OPTIONS[option].0);
}
