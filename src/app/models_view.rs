// SPDX-License-Identifier: Apache-2.0

//! Full-screen `/model` view: every model grouped by provider and account, with a
//! search field. Enter switches the session to the highlighted model.

use crate::app::App;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ModelsView {
    pub query: String,
    /// Index among the models matching the query.
    pub selected: usize,
    pub message: Option<(String, bool)>,
}

/// A group of models served by one provider account.
pub(crate) struct ModelGroup {
    pub title: String,
    pub models: Vec<ModelEntry>,
}

pub(crate) struct ModelEntry {
    pub id: String,
    pub name: String,
    pub current: bool,
}

fn is_current(app: &App, id: &str) -> bool {
    app.session_runtime.current_model.as_ref().is_some_and(|current| {
        current.catalog_id.as_deref() == Some(id)
            || current.resolved_id == id
            || current.requested_id.as_deref() == Some(id)
    })
}

/// Models matching `query`, grouped by provider account in the order they are advertised.
pub(crate) fn groups(app: &App, query: &str) -> Vec<ModelGroup> {
    let query = query.trim().to_lowercase();
    let statuses = &app.sdk_inventory.providers;
    let mut groups: Vec<(String, ModelGroup)> = Vec::new();
    for model in &app.sdk_inventory.available_models {
        let status = model
            .id
            .split_once('/')
            .and_then(|(prefix, _)| statuses.iter().find(|status| status.name == prefix));
        let (key, title) = match status {
            Some(status) => {
                let account = status
                    .account
                    .clone()
                    .or_else(|| status.base_url.clone())
                    .filter(|value| !value.is_empty());
                let title = match account {
                    Some(account) => format!("{}  {}  ({account})", status.label, status.name),
                    None => format!("{}  {}", status.label, status.name),
                };
                (status.name.clone(), title)
            }
            None => ("claude".to_owned(), "Claude".to_owned()),
        };
        let matches = query.is_empty()
            || model.display_name.to_lowercase().contains(&query)
            || model.id.to_lowercase().contains(&query)
            || title.to_lowercase().contains(&query);
        if !matches {
            continue;
        }
        let entry = ModelEntry {
            id: model.id.clone(),
            name: model.display_name.clone(),
            current: is_current(app, &model.id),
        };
        match groups.iter_mut().find(|(existing, _)| *existing == key) {
            Some((_, group)) => group.models.push(entry),
            None => groups.push((key, ModelGroup { title, models: vec![entry] })),
        }
    }
    groups.into_iter().map(|(_, group)| group).collect()
}

fn model_ids(app: &App, query: &str) -> Vec<String> {
    groups(app, query)
        .into_iter()
        .flat_map(|group| group.models.into_iter().map(|model| model.id))
        .collect()
}

pub(crate) fn open(app: &mut App) {
    let ids = model_ids(app, "");
    let selected = ids.iter().position(|id| is_current(app, id)).unwrap_or(0);
    app.models_view = Some(ModelsView { selected, ..ModelsView::default() });
    crate::app::view::set_fullscreen_view(app, crate::app::FullscreenView::Models);
}

fn close(app: &mut App) {
    app.models_view = None;
    crate::app::view::set_chat_surface(app);
}

pub(crate) fn handle_paste(app: &mut App, text: &str) -> bool {
    let Some(view) = app.models_view.as_mut() else { return false };
    view.query.extend(text.chars().filter(|ch| !ch.is_control()));
    view.selected = 0;
    true
}

pub(crate) fn handle_key(app: &mut App, key: KeyEvent) {
    let Some(mut view) = app.models_view.take() else {
        crate::app::view::set_chat_surface(app);
        return;
    };
    let ids = model_ids(app, &view.query);
    let total = ids.len();
    match (key.code, key.modifiers) {
        (KeyCode::Esc, _) => {
            close(app);
            return;
        }
        (KeyCode::Up | KeyCode::BackTab, _) if total > 0 => {
            view.selected = if view.selected == 0 { total - 1 } else { view.selected - 1 };
        }
        (KeyCode::Down | KeyCode::Tab, _) if total > 0 => {
            view.selected = (view.selected + 1) % total;
        }
        (KeyCode::PageUp, _) => view.selected = view.selected.saturating_sub(10),
        (KeyCode::PageDown, _) if total > 0 => {
            view.selected = (view.selected + 10).min(total - 1);
        }
        (KeyCode::Enter, _) => {
            let Some(id) = ids.get(view.selected.min(total.saturating_sub(1))).cloned() else {
                view.message = Some(("No model matches the search.".to_owned(), true));
                app.models_view = Some(view);
                return;
            };
            if app.is_agent_turn_active() {
                view.message = Some((
                    "Wait for the current turn to finish to switch models.".to_owned(),
                    true,
                ));
                app.models_view = Some(view);
                return;
            }
            close(app);
            crate::app::slash::switch_model(app, &id);
            return;
        }
        (KeyCode::Backspace, _) => {
            view.query.pop();
            view.selected = 0;
        }
        (KeyCode::Char('u'), KeyModifiers::CONTROL) => {
            view.query.clear();
            view.selected = 0;
        }
        (KeyCode::Char(ch), KeyModifiers::NONE | KeyModifiers::SHIFT) => {
            view.query.push(ch);
            view.selected = 0;
        }
        _ => {}
    }
    view.message = None;
    app.models_view = Some(view);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::model::{AvailableModel, ProviderStatus};

    fn status(name: &str, label: &str, account: &str) -> ProviderStatus {
        ProviderStatus {
            name: name.into(),
            kind: "github-copilot".into(),
            label: label.into(),
            account: Some(account.into()),
            base_url: None,
            state: "connected".into(),
            message: None,
            model_count: 1,
            detected: false,
            active: false,
        }
    }

    #[test]
    fn models_are_grouped_by_account_and_filtered_by_the_search() {
        let mut app = App::test_default();
        app.sdk_inventory.providers = vec![
            status("copilot", "GitHub Copilot", "work"),
            status("copilot-2", "GitHub Copilot", "perso"),
        ];
        app.sdk_inventory.available_models = vec![
            AvailableModel::new("sonnet", "Sonnet"),
            AvailableModel::new("copilot/gpt-x", "GPT X"),
            AvailableModel::new("copilot-2/gpt-x", "GPT X"),
            AvailableModel::new("copilot/opus", "Opus"),
        ];
        let all = groups(&app, "");
        let titles: Vec<_> = all.iter().map(|group| group.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Claude", "GitHub Copilot  copilot  (work)", "GitHub Copilot  copilot-2  (perso)"]
        );
        assert_eq!(all[1].models.len(), 2);

        assert_eq!(model_ids(&app, "gpt"), ["copilot/gpt-x", "copilot-2/gpt-x"]);
        assert_eq!(model_ids(&app, "perso"), ["copilot-2/gpt-x"]);

        open(&mut app);
        for ch in "opus".chars() {
            handle_key(&mut app, KeyEvent::new(KeyCode::Char(ch), KeyModifiers::NONE));
        }
        assert_eq!(app.models_view.as_ref().map(|view| view.query.as_str()), Some("opus"));
        handle_key(&mut app, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert!(app.models_view.is_none());
    }
}
