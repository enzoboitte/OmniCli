// SPDX-License-Identifier: Apache-2.0

//! Agent-mode state shown in the composer panel: the bridge's run snapshot, the task the
//! user selects with the arrow keys, and the history of each worker, which Enter opens in a
//! read-only inspection view.

use crate::agent::model::{AgentRunSnapshot, AgentWorkerEvent, ExecutionMode};
use crate::app::keys::KeyOutcome;
use crate::app::{AgentInspection, App, InvalidationLevel, TextBlock, WorkerEntry};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// Apply the execution mode the bridge confirmed; a mode the user asked for becomes the default.
pub(crate) fn apply_execution_mode(app: &mut App, mode: ExecutionMode, requested: bool) {
    if mode != app.session_runtime.execution_mode {
        app.session_runtime.agent_workers.inspection = None;
    }
    app.session_runtime.execution_mode = mode;
    if requested {
        remember_execution_mode(app, mode);
    }
    app.invalidate_layout(InvalidationLevel::Global);
}

fn remember_execution_mode(app: &App, mode: ExecutionMode) {
    let store = crate::app::slash::provider_commands::store(app);
    if let Err(error) = crate::app::providers::set_default_execution_mode(store.as_deref(), mode) {
        tracing::warn!(
            target: crate::logging::targets::APP_SESSION,
            event_name = "execution_mode_save_failed",
            message = "the chosen execution mode could not be saved",
            outcome = "failure",
            error = %error,
        );
    }
}

/// Replace the run snapshot. A new run follows live activity again and starts without the
/// previous run's worker histories.
pub(crate) fn apply_run_update(app: &mut App, run: AgentRunSnapshot) {
    let starts_new_run = app
        .session_runtime
        .agent_run
        .as_ref()
        .is_none_or(|previous| previous.phase.is_finished() && !run.phase.is_finished());
    if starts_new_run {
        app.session_runtime.reset_agent_run();
    } else if let Some(selected) = app.session_runtime.agent_selected_task
        && selected >= run.tasks.len()
    {
        app.session_runtime.agent_selected_task = None;
    }
    app.session_runtime.agent_run = Some(run);
    app.invalidate_layout(InvalidationLevel::Global);
}

/// Step the inspected task: down from live goes to the first task, up from live to the last,
/// and stepping past either end returns to live activity. Returns `false` when there is
/// nothing to navigate, so the key keeps its editor meaning.
pub(crate) fn step_task_selection(app: &mut App, down: bool) -> bool {
    if app.session_runtime.execution_mode != ExecutionMode::Agent {
        return false;
    }
    let task_count = app.session_runtime.agent_run.as_ref().map_or(0, |run| run.tasks.len());
    if task_count == 0 {
        return false;
    }
    let last = task_count - 1;
    app.session_runtime.agent_selected_task = match (app.session_runtime.agent_selected_task, down)
    {
        (None, true) => Some(0),
        (None, false) => Some(last),
        (Some(index), true) if index < last => Some(index + 1),
        (Some(index), false) if index > 0 => Some(index - 1),
        (Some(_), _) => None,
    };
    app.invalidate_layout(InvalidationLevel::Global);
    true
}

/// Append one step to the history of a task's worker.
pub(crate) fn apply_worker_update(
    app: &mut App,
    task_id: String,
    attempt: u32,
    event: AgentWorkerEvent,
) {
    let inspected = app
        .session_runtime
        .agent_workers
        .inspection
        .as_ref()
        .is_some_and(|inspection| inspection.task_id == task_id);
    let cwd_raw = app.cwd_raw.clone();
    let transcript = app.session_runtime.agent_workers.transcripts.entry(task_id).or_default();
    if transcript.attempt != attempt {
        if !transcript.entries.is_empty() {
            transcript.entries.push(WorkerEntry::Attempt(attempt));
        }
        transcript.attempt = attempt;
    }
    let entries = &mut transcript.entries;
    match event {
        AgentWorkerEvent::Prompt(text) => entries.push(WorkerEntry::Prompt(TextBlock::new(text))),
        AgentWorkerEvent::Thinking { text, message_id } => {
            if let Some(WorkerEntry::Thinking { message_id: last, block }) = entries.last_mut()
                && message_id.is_some()
                && *last == message_id
            {
                append_text(block, &text);
            } else {
                entries.push(WorkerEntry::Thinking { message_id, block: TextBlock::new(text) });
            }
        }
        AgentWorkerEvent::Text { text, message_id } => {
            if let Some(WorkerEntry::Text { message_id: last, block }) = entries.last_mut()
                && message_id.is_some()
                && *last == message_id
            {
                append_text(block, &text);
            } else {
                entries.push(WorkerEntry::Text { message_id, block: TextBlock::new(text) });
            }
        }
        AgentWorkerEvent::ToolCall(tool_call) => entries.push(WorkerEntry::Tool(Box::new(
            crate::app::events::tool_info_from_tool_call(*tool_call, &cwd_raw),
        ))),
        AgentWorkerEvent::ToolCallUpdate(update) => {
            let tool = entries.iter_mut().rev().find_map(|entry| match entry {
                WorkerEntry::Tool(tool) if tool.id == update.tool_call_id => Some(tool),
                _ => None,
            });
            if let Some(tool) = tool {
                crate::app::events::apply_tool_call_update(tool, &update, &cwd_raw);
            }
        }
        AgentWorkerEvent::Error(message) => entries.push(WorkerEntry::Error(message)),
    }
    if inspected {
        app.invalidate_layout(InvalidationLevel::Global);
    }
}

fn append_text(block: &mut TextBlock, text: &str) {
    block.text.push_str(text);
    block.cache.invalidate();
}

/// Open the history of the selected task's worker. Only an empty composer opens it, so Enter
/// keeps submitting typed prompts.
pub(crate) fn open_inspection(app: &mut App) -> bool {
    if app.session_runtime.execution_mode != ExecutionMode::Agent || !app.input.is_empty() {
        return false;
    }
    let Some(task_id) = selected_task_id(app) else {
        return false;
    };
    app.session_runtime.agent_workers.inspection = Some(AgentInspection::new(task_id));
    app.invalidate_layout(InvalidationLevel::Global);
    true
}

fn selected_task_id(app: &App) -> Option<String> {
    let index = app.session_runtime.agent_selected_task?;
    app.session_runtime.agent_run.as_ref()?.tasks.get(index).map(|task| task.id.clone())
}

/// Keys of the inspection view. `None` leaves the key to the blocked-composer bindings, such
/// as quitting.
pub(crate) fn handle_inspection_key(app: &mut App, key: KeyEvent) -> Option<KeyOutcome> {
    let inspection = app.session_runtime.agent_workers.inspection.as_mut()?;
    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let page = isize::try_from(inspection.page_rows.max(1)).unwrap_or(isize::MAX);
    match key.code {
        KeyCode::Esc | KeyCode::Char('q' | 'Q') if !ctrl => {
            app.session_runtime.agent_workers.inspection = None;
        }
        KeyCode::Char('c' | 'C') if ctrl => app.session_runtime.agent_workers.inspection = None,
        // Plain arrows switch the inspected worker; any modifier keeps them for the history.
        KeyCode::Up | KeyCode::Down if key.modifiers.is_empty() => {
            if !step_inspected_task(app, key.code == KeyCode::Down) {
                return Some(KeyOutcome::Handled(false));
            }
        }
        KeyCode::Up => inspection.scroll_by(-1),
        KeyCode::Down => inspection.scroll_by(1),
        KeyCode::PageUp => inspection.scroll_by(-page),
        KeyCode::PageDown => inspection.scroll_by(page),
        KeyCode::Home => inspection.scroll_by(isize::MIN),
        KeyCode::End => inspection.scroll_top = None,
        _ if ctrl || key.modifiers.contains(KeyModifiers::ALT) => return None,
        _ => return Some(KeyOutcome::Handled(false)),
    }
    app.invalidate_layout(InvalidationLevel::Global);
    Some(KeyOutcome::Handled(true))
}

/// Scroll the open inspection by `delta` rows. Returns `false` when no inspection is open,
/// leaving the scroll to the conversation.
pub(crate) fn scroll_inspection(app: &mut App, delta: isize) -> bool {
    let Some(inspection) = app.session_runtime.agent_workers.inspection.as_mut() else {
        return false;
    };
    inspection.scroll_by(delta);
    app.invalidate_layout(InvalidationLevel::Global);
    true
}

/// Inspect the previous or next task, stopping at either end.
fn step_inspected_task(app: &mut App, next: bool) -> bool {
    let task_count = app.session_runtime.agent_run.as_ref().map_or(0, |run| run.tasks.len());
    let Some(current) = app.session_runtime.agent_selected_task else {
        return false;
    };
    let target = if next { current + 1 } else { current.wrapping_sub(1) };
    if target >= task_count {
        return false;
    }
    app.session_runtime.agent_selected_task = Some(target);
    let Some(task_id) = selected_task_id(app) else {
        return false;
    };
    app.session_runtime.agent_workers.inspection = Some(AgentInspection::new(task_id));
    true
}

#[cfg(test)]
mod tests {
    use super::{apply_run_update, apply_worker_update, step_task_selection};
    use crate::agent::model::{
        self, AgentRunPhase, AgentRunSnapshot, AgentTask, AgentTaskStatus, AgentWorkerEvent,
        ExecutionMode,
    };
    use crate::app::{AgentInspection, App, WorkerEntry};

    fn run(phase: AgentRunPhase, ids: &[&str]) -> AgentRunSnapshot {
        AgentRunSnapshot {
            phase,
            tasks: ids
                .iter()
                .map(|id| AgentTask {
                    id: (*id).to_owned(),
                    objective: format!("do {id}"),
                    depends_on: Vec::new(),
                    files: Vec::new(),
                    status: AgentTaskStatus::Pending,
                    attempts: 0,
                    report: None,
                    failure: None,
                })
                .collect(),
            active_task_ids: Vec::new(),
            max_parallel: 3,
            plan_round: 1,
            live: Vec::new(),
            activity: Vec::new(),
            summary: None,
            error: None,
        }
    }

    #[test]
    fn arrows_cycle_through_tasks_and_back_to_live_activity() {
        let mut app = App::test_default();
        app.session_runtime.execution_mode = ExecutionMode::Agent;
        apply_run_update(&mut app, run(AgentRunPhase::Working, &["a", "b"]));

        assert!(step_task_selection(&mut app, true));
        assert_eq!(app.session_runtime.agent_selected_task, Some(0));
        assert!(step_task_selection(&mut app, true));
        assert_eq!(app.session_runtime.agent_selected_task, Some(1));
        assert!(step_task_selection(&mut app, true));
        assert_eq!(app.session_runtime.agent_selected_task, None);
        assert!(step_task_selection(&mut app, false));
        assert_eq!(app.session_runtime.agent_selected_task, Some(1));
    }

    #[test]
    fn arrows_keep_their_editor_meaning_without_agent_tasks() {
        let mut app = App::test_default();
        app.session_runtime.execution_mode = ExecutionMode::Agent;
        assert!(!step_task_selection(&mut app, true));
        apply_run_update(&mut app, run(AgentRunPhase::Working, &["a"]));
        app.session_runtime.execution_mode = ExecutionMode::Classic;
        assert!(!step_task_selection(&mut app, true));
    }

    #[test]
    fn a_new_run_drops_the_previous_selection() {
        let mut app = App::test_default();
        app.session_runtime.execution_mode = ExecutionMode::Agent;
        apply_run_update(&mut app, run(AgentRunPhase::Done, &["a", "b"]));
        assert!(step_task_selection(&mut app, false));
        assert_eq!(app.session_runtime.agent_selected_task, Some(1));

        apply_run_update(&mut app, run(AgentRunPhase::Planning, &[]));
        assert_eq!(app.session_runtime.agent_selected_task, None);
    }

    fn text(text: &str, id: Option<&str>) -> AgentWorkerEvent {
        AgentWorkerEvent::Text { text: text.to_owned(), message_id: id.map(str::to_owned) }
    }

    fn summary(app: &App, task_id: &str) -> Vec<String> {
        app.session_runtime.agent_workers.transcripts[task_id]
            .entries
            .iter()
            .map(|entry| match entry {
                WorkerEntry::Attempt(attempt) => format!("attempt {attempt}"),
                WorkerEntry::Prompt(block) => format!("prompt {}", block.text),
                WorkerEntry::Thinking { block, .. } => format!("thinking {}", block.text),
                WorkerEntry::Text { block, .. } => format!("text {}", block.text),
                WorkerEntry::Tool(tool) => format!("tool {} {:?}", tool.id, tool.status),
                WorkerEntry::Error(message) => format!("error {message}"),
            })
            .collect()
    }

    #[test]
    fn worker_history_joins_streamed_chunks_completes_tools_and_separates_attempts() {
        let mut app = App::test_default();
        apply_run_update(&mut app, run(AgentRunPhase::Working, &["a"]));
        let mut step =
            |attempt, event| apply_worker_update(&mut app, "a".to_owned(), attempt, event);
        step(1, AgentWorkerEvent::Prompt("brief".to_owned()));
        step(1, text("STATUS: ", Some("m1")));
        step(1, text("done", Some("m1")));
        step(1, text("other", Some("m2")));
        let tool_call = model::ToolCall::new("c1", "bash");
        step(1, AgentWorkerEvent::ToolCall(Box::new(tool_call)));
        let update = model::ToolCallUpdate::new(
            "c1",
            model::ToolCallUpdateFields::new().status(model::ToolCallStatus::Completed),
        );
        step(1, AgentWorkerEvent::ToolCallUpdate(Box::new(update)));
        step(2, AgentWorkerEvent::Prompt("retry".to_owned()));
        assert_eq!(
            summary(&app, "a"),
            [
                "prompt brief",
                "text STATUS: done",
                "text other",
                "tool c1 Completed",
                "attempt 2",
                "prompt retry"
            ]
        );
    }

    #[test]
    fn a_new_run_forgets_worker_histories_and_closes_the_inspection() {
        let mut app = App::test_default();
        app.session_runtime.execution_mode = ExecutionMode::Agent;
        apply_run_update(&mut app, run(AgentRunPhase::Done, &["a"]));
        apply_worker_update(&mut app, "a".to_owned(), 1, text("old", None));
        app.session_runtime.agent_workers.inspection = Some(AgentInspection::new("a".to_owned()));

        apply_run_update(&mut app, run(AgentRunPhase::Planning, &[]));
        assert!(app.session_runtime.agent_workers.transcripts.is_empty());
        assert_eq!(app.session_runtime.agent_workers.inspection, None);
    }
}
