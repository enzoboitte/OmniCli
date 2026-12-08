// SPDX-License-Identifier: Apache-2.0

//! Agent-mode split view above the composer: the orchestrator Todo with its dependencies and
//! running workers on the left, and the live worker activity, an inspected worker report or the
//! final summary on the right. While the user inspects a worker, the view grows to the terminal
//! height and the right column shows that worker's full history the way classic mode renders a
//! conversation.

use super::input_rows::fit_status_text;
use super::theme;
use super::tool_call::format_duration_seconds;
use super::wrap::{display_width, pad_line_to_width, wrap_plain};
use crate::agent::model::{
    AgentActivitySource, AgentLiveState, AgentLiveStatus, AgentRunPhase, AgentRunSnapshot,
    AgentTask, AgentTaskStatus, ExecutionMode,
};
use crate::app::{AgentInspection, App, WorkerEntry};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use std::time::{SystemTime, UNIX_EPOCH};

const LEFT_PERCENT: usize = 35;
const SEPARATOR: &str = " │ ";
const MIN_BODY_ROWS: usize = 4;
const MAX_BODY_ROWS: usize = 12;
/// Below this width the two columns cannot both stay readable.
const MIN_SPLIT_WIDTH: usize = 48;
const PROGRESS_CELLS: usize = 10;
/// Terminal rows left to the footer, the read-only composer row and the chat while inspecting.
const INSPECTION_RESERVED_ROWS: usize = 7;
/// Used before the terminal size is known.
const FALLBACK_TERMINAL_ROWS: usize = 24;
const VALIDATED_COLOR: Color = Color::Green;

pub(crate) fn build_agent_panel_rows(app: &mut App, width: u16) -> Vec<Line<'static>> {
    if app.session_runtime.execution_mode != ExecutionMode::Agent {
        return Vec::new();
    }
    if app.session_runtime.agent_workers.inspection.is_some()
        && usize::from(width) >= MIN_SPLIT_WIDTH
        && let Some(rows) = inspection_rows(app, width)
    {
        return rows;
    }
    let width = usize::from(width);
    let Some(run) = app.session_runtime.agent_run.as_ref() else {
        return vec![clipped_row(
            vec![
                badge(),
                Span::styled(
                    " Describe a goal: the orchestrator plans a Todo and validates isolated \
                     workers. Ctrl+T switches to classic.",
                    dim(),
                ),
            ],
            width,
        )];
    };
    let selected = app.session_runtime.agent_selected_task.filter(|index| *index < run.tasks.len());
    let now = now_ms();
    if width < MIN_SPLIT_WIDTH {
        return vec![compact_row(run, width, now)];
    }

    let left_width = width * LEFT_PERCENT / 100;
    let right_width = width.saturating_sub(left_width + display_width(SEPARATOR));
    let detail = detail_column(run, selected, right_width, now);
    let todo = todo_lines(run, selected, left_width);
    let body_rows = (todo.len() + 2).max(detail.len()).clamp(MIN_BODY_ROWS, MAX_BODY_ROWS);
    let left = todo_column(run, todo, selected, body_rows);
    let title = Line::from(Span::styled(detail.title.clone(), detail.title_style));
    let right = detail.fit(body_rows, right_width);

    let mut header = vec![
        Span::styled("◆ ", accent()),
        Span::styled("Plan · Todo", accent().add_modifier(Modifier::BOLD)),
    ];
    if !run.phase.is_finished() {
        header.push(Span::raw(" "));
        header.push(running_badge(run));
    }
    let mut rows = Vec::with_capacity(body_rows + 1);
    rows.push(join(Line::from(header), title, left_width, right_width));
    for (left, right) in left.into_iter().zip(right) {
        rows.push(join(left, right, left_width, right_width));
    }
    rows
}

/// The inspected worker's history beside the Todo, scrolled to the user's position.
fn inspection_rows(app: &mut App, width: u16) -> Option<Vec<Line<'static>>> {
    let spinner = super::SpinnerState::for_app(app);
    let terminal_rows = match usize::from(app.chat_render.terminal_height) {
        0 => FALLBACK_TERMINAL_ROWS,
        rows => rows,
    };
    let body_rows = terminal_rows.saturating_sub(INSPECTION_RESERVED_ROWS + 1).max(MIN_BODY_ROWS);
    let total_width = usize::from(width);
    let left_width = total_width * LEFT_PERCENT / 100;
    let right_width = total_width.saturating_sub(left_width + display_width(SEPARATOR));
    let runtime = &mut app.session_runtime;
    let run = runtime.agent_run.as_ref()?;
    let inspection = runtime.agent_workers.inspection.as_mut()?;
    let selected = run.tasks.iter().position(|task| task.id == inspection.task_id);
    let task = selected.and_then(|index| run.tasks.get(index))?;
    let transcript = runtime.agent_workers.transcripts.get_mut(&task.id);
    let attempt = transcript.as_ref().map_or(task.attempts, |transcript| transcript.attempt);
    let mut history = Vec::new();
    match transcript {
        Some(transcript) => {
            let history_width = u16::try_from(right_width).unwrap_or(u16::MAX);
            for entry in &mut transcript.entries {
                worker_entry_lines(entry, history_width, right_width, spinner, &mut history);
            }
        }
        None => {
            history.push(Line::from(Span::styled("No worker has started this task yet.", dim())));
        }
    }
    let rows = scrolled(history, inspection, body_rows);

    let live = run.is_running(&task.id);
    let (icon, icon_style) = status_icon(task.status);
    let mut title = vec![
        Span::styled(format!("{icon} "), icon_style),
        Span::styled(
            format!("Worker {}", task.id),
            Style::default().fg(theme::SUBAGENT_TOKEN).add_modifier(Modifier::BOLD),
        ),
        Span::styled(format!(" · attempt {}", attempt.max(1)), dim()),
    ];
    title.push(if live {
        Span::styled(format!(" · {} live", spinner.icon()), Style::default().fg(theme::RUST_ORANGE))
    } else {
        Span::styled(" · finished", dim())
    });
    if inspection.scroll_top.is_some() {
        title.push(Span::styled(
            format!(" · {}/{}", inspection.first_row() + 1, inspection.max_scroll_top + 1),
            dim(),
        ));
    }

    let left = todo_column(run, todo_lines(run, selected, left_width), selected, body_rows);
    let header = Line::from(vec![
        Span::styled("◆ ", accent()),
        Span::styled("Plan · Todo", accent().add_modifier(Modifier::BOLD)),
        Span::styled(" · inspecting", dim()),
    ]);
    let mut out = Vec::with_capacity(body_rows + 1);
    out.push(join(header, Line::from(title), left_width, right_width));
    for (left, right) in left.into_iter().zip(rows) {
        out.push(join(left, right, left_width, right_width));
    }
    Some(out)
}

/// The rows of one history step, rendered like the same content of a classic conversation.
fn worker_entry_lines(
    entry: &mut WorkerEntry,
    width: u16,
    plain_width: usize,
    spinner: super::SpinnerState,
    out: &mut Vec<Line<'static>>,
) {
    let control = super::layout_control::LayoutControl::uninterrupted();
    match entry {
        WorkerEntry::Attempt(attempt) => out.push(Line::from(Span::styled(
            format!("── Attempt {attempt} ──"),
            Style::default().fg(theme::STATUS_WARNING).add_modifier(Modifier::BOLD),
        ))),
        WorkerEntry::Prompt(block) => {
            out.push(Line::from(vec![
                Span::styled(format!("{} ", theme::PROMPT_CHAR), accent()),
                Span::styled("Brief from the orchestrator", accent().add_modifier(Modifier::BOLD)),
            ]));
            super::message::render_text_block_cached(
                block,
                width,
                Some(theme::USER_MSG_BG),
                true,
                out,
                &control,
            );
        }
        WorkerEntry::Thinking { block, .. } => {
            let style = dim().add_modifier(Modifier::ITALIC);
            out.push(Line::from(Span::styled("∴ Thinking", style.add_modifier(Modifier::BOLD))));
            for line in block.text.trim().lines() {
                out.extend(wrapped(line, plain_width, style));
            }
        }
        WorkerEntry::Text { block, .. } => {
            out.push(Line::from(Span::styled(
                format!("{} Worker", theme::ASSISTANT_MESSAGE_MARKER),
                Style::default().fg(theme::ROLE_ASSISTANT).add_modifier(Modifier::BOLD),
            )));
            super::message::render_text_block_cached(block, width, None, false, out, &control);
        }
        WorkerEntry::Tool(tool) => super::tool_call::render_tool_call_cached(
            tool,
            super::tool_call::ToolCallRenderContext::default(),
            width,
            spinner,
            out,
        ),
        WorkerEntry::Error(message) => out.extend(wrapped(
            &format!("{} {message}", theme::ICON_FAILED),
            plain_width,
            Style::default().fg(theme::STATUS_ERROR),
        )),
    }
    out.push(Line::default());
}

/// The `rows` history rows at the user's scroll position, recording the bounds the keys use.
fn scrolled(
    mut history: Vec<Line<'static>>,
    inspection: &mut AgentInspection,
    rows: usize,
) -> Vec<Line<'static>> {
    if history.last().is_some_and(|line| line.spans.is_empty()) {
        history.pop();
    }
    inspection.page_rows = rows;
    inspection.max_scroll_top = history.len().saturating_sub(rows);
    let first = inspection.first_row();
    let mut visible: Vec<_> = history.into_iter().skip(first).take(rows).collect();
    visible.resize(rows, Line::default());
    visible
}

fn join(
    left: Line<'static>,
    right: Line<'static>,
    left_width: usize,
    right_width: usize,
) -> Line<'static> {
    let mut line = pad_line_to_width(clip_line(left, left_width), left_width, Style::default());
    line.spans.push(Span::styled(SEPARATOR, dim()));
    line.spans.extend(clip_line(right, right_width).spans);
    line
}

/// Every Todo row, each tagged with its task: the task itself, then its dependency line.
fn todo_lines(
    run: &AgentRunSnapshot,
    selected: Option<usize>,
    width: usize,
) -> Vec<(usize, Line<'static>)> {
    let mut lines = Vec::with_capacity(run.tasks.len() * 2);
    for (index, task) in run.tasks.iter().enumerate() {
        lines.push((index, task_row(run, task, selected == Some(index), width)));
        if let Some(line) = dependency_row(run, task) {
            lines.push((index, line));
        }
    }
    lines
}

fn todo_column(
    run: &AgentRunSnapshot,
    lines: Vec<(usize, Line<'static>)>,
    selected: Option<usize>,
    body_rows: usize,
) -> Vec<Line<'static>> {
    let task_rows = body_rows.saturating_sub(2);
    let mut rows = Vec::with_capacity(body_rows);
    if lines.is_empty() {
        rows.push(Line::from(Span::styled("Building the Todo…", dim())));
    } else {
        let focus_task = selected.or_else(|| active_index(run)).unwrap_or(0);
        let focus = lines.iter().position(|(index, _)| *index == focus_task).unwrap_or(0);
        let start = window_start(lines.len(), task_rows, focus);
        rows.extend(lines.into_iter().skip(start).take(task_rows).map(|(_, line)| line));
    }
    while rows.len() < task_rows {
        rows.push(Line::default());
    }
    rows.push(progress_row(run));
    rows.push(status_row(run));
    rows
}

fn active_index(run: &AgentRunSnapshot) -> Option<usize> {
    run.tasks
        .iter()
        .position(|task| run.is_running(&task.id))
        .or_else(|| run.tasks.iter().position(|task| task.status != AgentTaskStatus::Validated))
}

/// The first visible row, keeping `focus` inside a window of `rows` rows.
fn window_start(total: usize, rows: usize, focus: usize) -> usize {
    if rows == 0 || total <= rows {
        return 0;
    }
    focus.saturating_sub(rows / 2).min(total - rows)
}

fn task_row(
    run: &AgentRunSnapshot,
    task: &AgentTask,
    selected: bool,
    width: usize,
) -> Line<'static> {
    let (icon, icon_style) =
        if task.status == AgentTaskStatus::InProgress && !run.is_running(&task.id) {
            // The worker finished: its report waits for the orchestrator's verdict.
            ("◐", accent())
        } else {
            status_icon(task.status)
        };
    let text_style = match task.status {
        AgentTaskStatus::Planned | AgentTaskStatus::Pending => dim(),
        AgentTaskStatus::InProgress => Style::default().fg(Color::White),
        AgentTaskStatus::Validated => Style::default().fg(Color::Gray),
        AgentTaskStatus::Failed => Style::default().fg(theme::STATUS_ERROR),
    };
    let objective = task.objective.replace(['\r', '\n'], " ");
    let mut spans = vec![
        Span::styled(format!("{icon} "), icon_style),
        Span::styled(format!("{} ", task.id), text_style.add_modifier(Modifier::BOLD)),
    ];
    if let Some((label, style)) = launch_label(run, task) {
        spans.push(Span::styled(format!("{label} "), style));
    }
    spans.push(Span::styled(objective, text_style));
    let line = Line::from(spans);
    if selected {
        // Styled per span: a line-level style would also cover the column separator.
        let highlight = Style::default().bg(theme::USER_MSG_BG).add_modifier(Modifier::BOLD);
        let spans =
            clip_line(line, width).spans.into_iter().map(|span| span.patch_style(highlight));
        pad_line_to_width(Line::from(spans.collect::<Vec<_>>()), width, highlight)
    } else {
        line
    }
}

/// Where a task that has not started stands: still being planned, waiting for its
/// dependencies, or ready for a free worker slot.
fn launch_label(run: &AgentRunSnapshot, task: &AgentTask) -> Option<(&'static str, Style)> {
    match task.status {
        AgentTaskStatus::Planned => Some(("PLANNING", accent())),
        AgentTaskStatus::Pending
            if run.is_planning() || !run.unmet_dependencies(task).is_empty() =>
        {
            Some(("QUEUED", dim()))
        }
        AgentTaskStatus::Pending => Some(("READY", Style::default().fg(theme::SUBAGENT_TOKEN))),
        AgentTaskStatus::InProgress | AgentTaskStatus::Validated | AgentTaskStatus::Failed => None,
    }
}

/// What an unfinished task waits for: its unvalidated dependencies, or the ones it built on.
fn dependency_row(run: &AgentRunSnapshot, task: &AgentTask) -> Option<Line<'static>> {
    if task.depends_on.is_empty() || task.status == AgentTaskStatus::Validated {
        return None;
    }
    let unmet = run.unmet_dependencies(task);
    let (label, ids, style) = if unmet.is_empty() {
        ("après", task.depends_on.iter().map(String::as_str).collect(), dim())
    } else {
        ("attends", unmet, Style::default().fg(theme::STATUS_WARNING))
    };
    let ids = ids.iter().map(|id| format!("#{id}")).collect::<Vec<_>>().join(", ");
    Some(Line::from(vec![
        Span::styled("  ↳ ", dim()),
        Span::styled(format!("{label} {ids}"), style),
    ]))
}

fn running_badge(run: &AgentRunSnapshot) -> Span<'static> {
    let running = run.active_task_ids.len();
    let style = if running > 0 { Style::default().fg(theme::SUBAGENT_TOKEN) } else { dim() };
    Span::styled(
        format!("[Running {running}/{}]", run.max_parallel),
        style.add_modifier(Modifier::BOLD),
    )
}

const fn status_icon(status: AgentTaskStatus) -> (&'static str, Style) {
    match status {
        AgentTaskStatus::Planned => ("◌", Style::new().fg(theme::RUST_ORANGE)),
        AgentTaskStatus::Pending => ("○", Style::new().fg(theme::DIM)),
        AgentTaskStatus::InProgress => ("◐", Style::new().fg(theme::RUST_ORANGE)),
        AgentTaskStatus::Validated => (theme::ICON_COMPLETED, Style::new().fg(VALIDATED_COLOR)),
        AgentTaskStatus::Failed => (theme::ICON_FAILED, Style::new().fg(theme::STATUS_ERROR)),
    }
}

fn progress_row(run: &AgentRunSnapshot) -> Line<'static> {
    let total = run.tasks.len();
    let done = run.validated_count();
    let filled = if total == 0 { 0 } else { done * PROGRESS_CELLS / total };
    Line::from(vec![
        Span::styled("█".repeat(filled), accent()),
        Span::styled("░".repeat(PROGRESS_CELLS - filled), dim()),
        Span::styled(format!(" {done}/{total} validated"), dim()),
        Span::styled(plan_state(run), dim()),
    ])
}

fn plan_state(run: &AgentRunSnapshot) -> String {
    if run.is_planning() {
        " · planning".to_owned()
    } else if run.plan_round > 0 {
        format!(" · plan r{}", run.plan_round)
    } else {
        String::new()
    }
}

fn status_row(run: &AgentRunSnapshot) -> Line<'static> {
    let running = run.active_task_ids.join(", ");
    let (text, style) = match run.phase {
        AgentRunPhase::Planning if run.is_planning() => {
            let drafted = run.tasks.iter().filter(|task| task.status == AgentTaskStatus::Planned);
            (format!("Planning: {} drafted, none started", drafted.count()), accent())
        }
        AgentRunPhase::Planning => ("Orchestrator is planning…".to_owned(), accent()),
        AgentRunPhase::Working if running.is_empty() => ("Waiting for workers…".to_owned(), dim()),
        AgentRunPhase::Working => {
            (format!("Workers: {running}"), Style::default().fg(theme::SUBAGENT_TOKEN))
        }
        AgentRunPhase::Validating if running.is_empty() => {
            ("Validating reports…".to_owned(), accent())
        }
        AgentRunPhase::Validating => (format!("Validating · workers: {running}"), accent()),
        AgentRunPhase::Summarizing => ("Writing the final summary…".to_owned(), accent()),
        AgentRunPhase::Done => {
            ("All tasks validated".to_owned(), Style::default().fg(VALIDATED_COLOR))
        }
        AgentRunPhase::Failed => {
            ("Run failed".to_owned(), Style::default().fg(theme::STATUS_ERROR))
        }
        AgentRunPhase::Cancelled => ("Cancelled".to_owned(), dim()),
    };
    Line::from(Span::styled(text, style))
}

/// The right column: what it shows and whether its first or its latest rows matter.
struct Detail {
    title: String,
    title_style: Style,
    /// Rows always shown above the body: what the running turns are doing now.
    pinned: Vec<Line<'static>>,
    body: Vec<Line<'static>>,
    keep_latest: bool,
}

impl Detail {
    fn new(title: String, title_style: Style, body: Vec<Line<'static>>, keep_latest: bool) -> Self {
        Self { title, title_style, pinned: Vec::new(), body, keep_latest }
    }

    fn len(&self) -> usize {
        self.pinned.len() + self.body.len()
    }

    fn fit(self, rows: usize, width: usize) -> Vec<Line<'static>> {
        let mut pinned = self.pinned;
        pinned.truncate(rows.saturating_sub(1));
        let rows = rows - pinned.len();
        let mut body = self.body;
        if body.len() > rows {
            if self.keep_latest {
                body.drain(..body.len() - rows);
            } else {
                let hidden = body.len() - rows + 1;
                body.truncate(rows - 1);
                body.push(Line::from(Span::styled(
                    fit_status_text(&format!("… {hidden} more lines"), width),
                    dim(),
                )));
            }
        }
        body.resize(rows, Line::default());
        pinned.extend(body);
        pinned
    }
}

fn detail_column(
    run: &AgentRunSnapshot,
    selected: Option<usize>,
    width: usize,
    now_ms: u64,
) -> Detail {
    if let Some(task) = selected.and_then(|index| run.tasks.get(index)) {
        return report_detail(task, width);
    }
    if run.phase.is_finished() {
        if let Some(summary) = run.summary.as_deref().filter(|text| !text.trim().is_empty()) {
            let (title, style) = if run.phase == AgentRunPhase::Done {
                (format!("{} Summary", theme::ICON_COMPLETED), Style::default().fg(VALIDATED_COLOR))
            } else {
                ("Summary (incomplete)".to_owned(), Style::default().fg(theme::STATUS_WARNING))
            };
            return Detail::new(
                title,
                style.add_modifier(Modifier::BOLD),
                wrapped(summary, width, Style::default().fg(Color::White)),
                false,
            );
        }
        if let Some(error) = run.error.as_deref() {
            return Detail::new(
                "Run stopped".to_owned(),
                Style::default().fg(theme::STATUS_ERROR).add_modifier(Modifier::BOLD),
                wrapped(error, width, Style::default().fg(theme::STATUS_ERROR)),
                false,
            );
        }
    }
    activity_detail(run, now_ms)
}

fn report_detail(task: &AgentTask, width: usize) -> Detail {
    let mut body = wrapped(&task.objective, width, Style::default().fg(Color::White));
    if let Some(failure) = task.failure.as_deref() {
        body.extend(wrapped(
            &format!("Rejected: {failure}"),
            width,
            Style::default().fg(theme::STATUS_ERROR),
        ));
    }
    match task.report.as_deref() {
        Some(report) => {
            for line in report.lines() {
                body.extend(wrapped(line, width, report_line_style(line)));
            }
        }
        None => body.push(Line::from(Span::styled("No worker report yet.", dim()))),
    }
    let (icon, icon_style) = status_icon(task.status);
    Detail::new(
        format!("{icon} Report · {}  (↑↓ browse, past the end: live)", task.id),
        icon_style.add_modifier(Modifier::BOLD),
        body,
        false,
    )
}

fn report_line_style(line: &str) -> Style {
    if line.starts_with("+++") || line.starts_with("---") || line.starts_with("diff ") {
        Style::default().fg(Color::Gray).add_modifier(Modifier::BOLD)
    } else if line.starts_with('+') {
        Style::default().fg(Color::Green)
    } else if line.starts_with('-') {
        Style::default().fg(Color::Red)
    } else if line.starts_with("@@") {
        Style::default().fg(Color::Cyan)
    } else {
        Style::default().fg(Color::Gray)
    }
}

fn activity_detail(run: &AgentRunSnapshot, now_ms: u64) -> Detail {
    let (mut title, title_style) = if run.active_task_ids.is_empty() {
        ("◆ Orchestrator · live".to_owned(), accent())
    } else {
        (
            format!("▸ Workers {} · live", run.active_task_ids.join(", ")),
            Style::default().fg(theme::SUBAGENT_TOKEN),
        )
    };
    let finished = run.phase.is_finished();
    if !finished {
        title.push_str(" · Esc stops");
    }
    let last = run.activity.len().saturating_sub(1);
    let mut body: Vec<Line<'static>> = run
        .activity
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let (marker, marker_style) = match entry.source {
                AgentActivitySource::Orchestrator => ("◆ ", accent()),
                AgentActivitySource::Worker => ("▸ ", Style::default().fg(theme::SUBAGENT_TOKEN)),
            };
            let text_style = if index == last { Style::default().fg(Color::White) } else { dim() };
            let mut spans = vec![Span::styled(marker, marker_style)];
            if let Some(task_id) = entry.task_id.as_deref() {
                spans.push(Span::styled(
                    format!("{task_id} "),
                    marker_style.add_modifier(Modifier::BOLD),
                ));
            }
            spans.push(Span::styled(entry.text.replace(['\r', '\n'], " "), text_style));
            Line::from(spans)
        })
        .collect();
    let pinned: Vec<Line<'static>> = if finished {
        Vec::new()
    } else {
        run.live.iter().map(|live| live_row(live, now_ms)).collect()
    };
    if body.is_empty() && pinned.is_empty() {
        body.push(Line::from(Span::styled("Waiting for activity…", dim())));
    }
    Detail {
        title,
        title_style: title_style.add_modifier(Modifier::BOLD),
        pinned,
        body,
        keep_latest: true,
    }
}

/// What one running turn does now, how long it has run, what it produced and how full its context is.
fn live_row(live: &AgentLiveStatus, now_ms: u64) -> Line<'static> {
    let style =
        if live.task_id.is_some() { Style::default().fg(theme::SUBAGENT_TOKEN) } else { accent() };
    let who = live.task_id.as_deref().unwrap_or("orchestrator");
    let state = match live.state {
        AgentLiveState::Waiting => "waiting for the model",
        AgentLiveState::Thinking => "thinking",
        AgentLiveState::Writing => "writing",
        AgentLiveState::Tool => live.detail.as_deref().unwrap_or("running a tool"),
    };
    let elapsed = now_ms.saturating_sub(live.started_at_ms) / 1000;
    let mut spans = vec![
        Span::styled("● ", style),
        Span::styled(format!("{who} "), style.add_modifier(Modifier::BOLD)),
        Span::styled(state.replace(['\r', '\n'], " "), Style::default().fg(Color::White)),
        Span::styled(
            format!(" · {}", format_duration_seconds(i64::try_from(elapsed).unwrap_or(i64::MAX))),
            dim(),
        ),
    ];
    if live.output_chars > 0 {
        spans.push(Span::styled(format!(" · {} chars", compact_count(live.output_chars)), dim()));
    }
    if let Some(percent) = live.context_percent {
        let color = match percent {
            90.. => theme::STATUS_ERROR,
            75..=89 => theme::STATUS_WARNING,
            _ => theme::DIM,
        };
        spans.push(Span::styled(format!(" · ctx {percent}%"), Style::default().fg(color)));
    }
    Line::from(spans)
}

fn compact_count(count: u64) -> String {
    if count < 1_000 {
        count.to_string()
    } else {
        format!("{}.{}k", count / 1_000, count % 1_000 / 100)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
}

fn wrapped(text: &str, width: usize, style: Style) -> Vec<Line<'static>> {
    wrap_plain(text, width.max(1))
        .into_iter()
        .map(|row| Line::from(Span::styled(row, style)))
        .collect()
}

fn compact_row(run: &AgentRunSnapshot, width: usize, now_ms: u64) -> Line<'static> {
    let mut spans = vec![badge()];
    spans.push(Span::styled(
        format!(" Tasks {}/{} ", run.validated_count(), run.tasks.len()),
        dim(),
    ));
    if !run.phase.is_finished() {
        spans.push(running_badge(run));
    }
    spans.push(Span::styled(" · ", dim()));
    spans.extend(status_row(run).spans);
    if !run.phase.is_finished()
        && let Some(live) = run.live.first()
    {
        spans.push(Span::styled(" · ", dim()));
        spans.extend(live_row(live, now_ms).spans.into_iter().skip(1));
    }
    clipped_row(spans, width)
}

fn clipped_row(spans: Vec<Span<'static>>, width: usize) -> Line<'static> {
    clip_line(Line::from(spans), width)
}

/// Clip a line to `width` cells, ending with an ellipsis when content is cut.
fn clip_line(line: Line<'static>, width: usize) -> Line<'static> {
    let mut remaining = width;
    let mut spans = Vec::with_capacity(line.spans.len());
    for span in line.spans {
        let span_width = display_width(&span.content);
        if span_width <= remaining {
            remaining -= span_width;
            spans.push(span);
            continue;
        }
        spans.push(Span::styled(fit_status_text(&span.content, remaining), span.style));
        break;
    }
    Line::from(spans).style(line.style)
}

fn badge() -> Span<'static> {
    Span::styled("[Agent]", accent().add_modifier(Modifier::BOLD))
}

const fn accent() -> Style {
    Style::new().fg(theme::AGENT_ACCENT)
}

const fn dim() -> Style {
    Style::new().fg(theme::DIM)
}

#[cfg(test)]
mod tests {
    use super::{build_agent_panel_rows, now_ms};
    use crate::agent::model::{
        AgentActivityLine, AgentActivitySource, AgentLiveState, AgentLiveStatus, AgentRunPhase,
        AgentRunSnapshot, AgentTask, AgentTaskStatus, ExecutionMode,
    };
    use crate::app::App;
    use ratatui::text::Line;

    const WIDTH: u16 = 100;
    const LEFT_WIDTH: usize = 35;

    fn text(line: &Line<'_>) -> String {
        line.spans.iter().map(|span| span.content.as_ref()).collect()
    }

    /// The left and right column text of a row, split at the separator.
    fn columns(line: &Line<'_>) -> (String, String) {
        let text = text(line);
        let (left, right) = text.split_once(" │ ").expect("split row");
        (left.trim_end().to_owned(), right.trim_end().to_owned())
    }

    fn task(id: &str, status: AgentTaskStatus, report: Option<&str>) -> AgentTask {
        AgentTask {
            id: id.to_owned(),
            objective: format!("objective of {id}"),
            depends_on: Vec::new(),
            files: vec![format!("src/{id}.rs")],
            status,
            attempts: 1,
            report: report.map(str::to_owned),
            failure: None,
        }
    }

    fn agent_app(run: AgentRunSnapshot) -> App {
        let mut app = App::test_default();
        app.session_runtime.execution_mode = ExecutionMode::Agent;
        app.session_runtime.agent_run = Some(run);
        app
    }

    fn working_run() -> AgentRunSnapshot {
        AgentRunSnapshot {
            phase: AgentRunPhase::Working,
            tasks: vec![
                task("t1", AgentTaskStatus::Validated, Some("STATUS: done\n+added line")),
                task("t2", AgentTaskStatus::InProgress, None),
                task("t3", AgentTaskStatus::Pending, None),
            ],
            active_task_ids: vec!["t2".to_owned()],
            max_parallel: 3,
            plan_round: 1,
            live: Vec::new(),
            activity: vec![
                AgentActivityLine {
                    source: AgentActivitySource::Orchestrator,
                    task_id: None,
                    text: "dispatching t2".to_owned(),
                },
                AgentActivityLine {
                    source: AgentActivitySource::Worker,
                    task_id: Some("t2".to_owned()),
                    text: "edit src/lib.rs".to_owned(),
                },
            ],
            summary: None,
            error: None,
        }
    }

    #[test]
    fn running_turns_stay_pinned_above_the_activity_with_their_elapsed_time_output_and_context() {
        let mut run = working_run();
        run.live = vec![
            AgentLiveStatus {
                task_id: None,
                state: AgentLiveState::Thinking,
                detail: None,
                started_at_ms: now_ms() - 75_000,
                output_chars: 3_400,
                context_percent: Some(93),
            },
            AgentLiveStatus {
                task_id: Some("t2".to_owned()),
                state: AgentLiveState::Tool,
                detail: Some("bash cargo test".to_owned()),
                started_at_ms: now_ms() - 5_000,
                output_chars: 0,
                context_percent: None,
            },
        ];
        // More activity than the column holds: the oldest lines go, the live rows stay.
        run.activity = (0..30)
            .map(|index| AgentActivityLine {
                source: AgentActivitySource::Worker,
                task_id: Some("t2".to_owned()),
                text: format!("step {index}"),
            })
            .collect();
        let mut app = agent_app(run);
        let rows = build_agent_panel_rows(&mut app, WIDTH);
        let right: Vec<String> = rows.iter().map(|row| columns(row).1).collect();

        assert!(right[0].contains("Esc stops"), "the header tells how to stop: {}", right[0]);
        assert!(right[1].starts_with("● orchestrator thinking · 1m 1"), "{}", right[1]);
        assert!(right[1].ends_with("· 3.4k chars · ctx 93%"), "{}", right[1]);
        assert!(right[2].starts_with("● t2 bash cargo test · 5s"), "{}", right[2]);
        assert!(!right[2].contains("ctx"), "no context share before the runtime reports one");
        assert_eq!(
            right.last().map(String::as_str),
            Some("▸ t2 step 29"),
            "the latest activity stays visible"
        );
        assert!(!right.iter().any(|line| line.ends_with("step 0")));

        app.session_runtime.agent_run.as_mut().expect("run").phase = AgentRunPhase::Cancelled;
        let rows = build_agent_panel_rows(&mut app, WIDTH);
        assert!(
            !rows.iter().any(|row| columns(row).1.contains("● orchestrator")),
            "a finished run shows no running turn"
        );
    }

    #[test]
    fn classic_mode_has_no_agent_panel() {
        let mut app = agent_app(working_run());
        app.session_runtime.execution_mode = ExecutionMode::Classic;
        assert!(build_agent_panel_rows(&mut app, WIDTH).is_empty());
    }

    #[test]
    fn todo_statuses_sit_in_the_left_column_and_live_worker_activity_in_the_right() {
        let rows = build_agent_panel_rows(&mut agent_app(working_run()), WIDTH);
        let split: Vec<_> = rows.iter().map(columns).collect();
        for row in &rows {
            let text = text(row);
            let boundary = text.find(" │ ").expect("separator");
            assert_eq!(super::display_width(&text[..boundary]), LEFT_WIDTH, "column boundary");
        }
        let left_of = |needle: &str| {
            split.iter().find(|(left, _)| left.contains(needle)).map(|(left, _)| left.clone())
        };
        assert!(left_of("t1").expect("t1").starts_with("✓ t1"));
        assert!(left_of("t2").expect("t2").starts_with("◐ t2"));
        assert!(left_of("t3").expect("t3").starts_with("○ t3"));
        assert!(left_of("1/3 validated").is_some());
        assert!(left_of("Workers: t2").is_some());
        assert!(split[0].1.contains("Workers t2"));
        assert!(split.iter().any(|(_, right)| right == "▸ t2 edit src/lib.rs"));
        assert!(split.iter().all(|(left, _)| !left.contains("edit src/lib.rs")));
    }

    #[test]
    fn dependencies_and_parallel_workers_show_under_their_tasks() {
        let mut run = working_run();
        run.tasks.push(task("t4", AgentTaskStatus::InProgress, None));
        run.tasks[2].depends_on = vec!["t1".to_owned(), "t2".to_owned()];
        run.tasks[3].depends_on = vec!["t1".to_owned()];
        run.active_task_ids = vec!["t2".to_owned(), "t4".to_owned()];
        run.activity.push(AgentActivityLine {
            source: AgentActivitySource::Worker,
            task_id: Some("t4".to_owned()),
            text: "bash cargo test".to_owned(),
        });
        let lefts: Vec<String> = build_agent_panel_rows(&mut agent_app(run), WIDTH)
            .iter()
            .map(|row| columns(row).0)
            .collect();
        let below = |task: &str| {
            let index =
                lefts.iter().position(|left| left.contains(&format!(" {task} "))).expect(task);
            lefts[index + 1].clone()
        };
        assert!(lefts[0].ends_with("[Running 2/3]"), "header: {}", lefts[0]);
        assert_eq!(
            below("t3").trim(),
            "↳ attends #t2",
            "only the unvalidated dependency blocks t3"
        );
        assert_eq!(below("t4").trim(), "↳ après #t1");
        assert!(!below("t1").contains('↳'), "a task without dependencies has no dependency row");
        assert!(lefts.iter().any(|left| left == "Workers: t2, t4"));
    }

    #[test]
    fn tasks_show_whether_they_are_still_planned_queued_or_ready_to_start() {
        let left_of = |run: AgentRunSnapshot, id: &str| {
            build_agent_panel_rows(&mut agent_app(run), WIDTH)
                .iter()
                .map(|row| columns(row).0)
                .find(|left| left.contains(&format!(" {id} ")))
                .expect(id)
        };
        let mut planning = working_run();
        planning.phase = AgentRunPhase::Planning;
        planning.tasks[2].status = AgentTaskStatus::Planned;
        planning.tasks.push(task("t4", AgentTaskStatus::Pending, None));
        assert!(left_of(planning.clone(), "t3").contains("t3 PLANNING objective of t3"));
        assert!(
            left_of(planning.clone(), "t4").contains("t4 QUEUED"),
            "nothing is ready while the plan is still written"
        );
        let lefts: Vec<String> = build_agent_panel_rows(&mut agent_app(planning), WIDTH)
            .iter()
            .map(|row| columns(row).0)
            .collect();
        assert!(lefts.iter().any(|left| left.contains("Planning: 1 drafted, none started")));

        let mut locked = working_run();
        locked.plan_round = 2;
        locked.tasks.push(task("t4", AgentTaskStatus::Pending, None));
        locked.tasks[3].depends_on = vec!["t2".to_owned()];
        assert!(left_of(locked.clone(), "t3").contains("t3 READY"));
        assert!(left_of(locked.clone(), "t4").contains("t4 QUEUED"), "t2 is not validated");
        let lefts: Vec<String> = build_agent_panel_rows(&mut agent_app(locked), WIDTH)
            .iter()
            .map(|row| columns(row).0)
            .collect();
        assert!(lefts.iter().any(|left| left.contains("1/4 validated · plan r2")));
    }

    #[test]
    fn a_selected_task_shows_its_worker_report_instead_of_live_activity() {
        let mut app = agent_app(working_run());
        app.session_runtime.agent_selected_task = Some(0);
        let split: Vec<_> = build_agent_panel_rows(&mut app, WIDTH).iter().map(columns).collect();
        assert!(split[0].1.contains("Report · t1"));
        assert!(split.iter().any(|(_, right)| right == "+added line"));
        assert!(split.iter().all(|(_, right)| !right.contains("edit src/lib.rs")));
    }

    #[test]
    fn the_selected_task_highlight_stops_at_the_column_separator() {
        use ratatui::buffer::Buffer;
        use ratatui::layout::Rect;
        use ratatui::widgets::Widget as _;

        let mut app = agent_app(working_run());
        app.session_runtime.agent_selected_task = Some(0);
        let rows = build_agent_panel_rows(&mut app, WIDTH);
        let row = rows.iter().find(|row| columns(row).0.contains(" t1 ")).expect("t1 row");
        let area = Rect::new(0, 0, WIDTH, 1);
        let mut buffer = Buffer::empty(area);
        row.clone().render(area, &mut buffer);
        let separator = u16::try_from(LEFT_WIDTH + 1).expect("column");
        let highlight = crate::ui::theme::USER_MSG_BG;
        assert_eq!(buffer[(0, 0)].bg, highlight, "the selected task is highlighted");
        assert_eq!(buffer[(separator, 0)].symbol(), "│");
        assert_ne!(buffer[(separator, 0)].bg, highlight, "the separator keeps its own style");
        assert_ne!(buffer[(WIDTH - 1, 0)].bg, highlight, "the right column is not highlighted");
    }

    #[test]
    fn a_finished_run_shows_the_final_summary() {
        let mut run = working_run();
        run.phase = AgentRunPhase::Done;
        run.tasks.iter_mut().for_each(|task| task.status = AgentTaskStatus::Validated);
        run.summary = Some("Added the parser and its tests.".to_owned());
        let split: Vec<_> =
            build_agent_panel_rows(&mut agent_app(run), WIDTH).iter().map(columns).collect();
        assert!(split[0].1.contains("Summary"));
        assert!(split.iter().any(|(_, right)| right == "Added the parser and its tests."));
        assert!(split.iter().any(|(left, _)| left.contains("3/3 validated")));
    }

    #[test]
    fn long_todos_keep_the_selected_task_visible_and_rows_within_width() {
        let mut run = working_run();
        run.tasks = (1..=20)
            .map(|index| task(&format!("task-{index:02}"), AgentTaskStatus::Pending, None))
            .collect();
        let mut app = agent_app(run);
        app.session_runtime.agent_selected_task = Some(19);
        let rows = build_agent_panel_rows(&mut app, WIDTH);
        assert!(rows.iter().any(|row| columns(row).0.contains("task-20")));
        assert!(rows.iter().all(|row| super::display_width(&text(row)) <= usize::from(WIDTH)));
    }

    #[test]
    fn an_inspected_worker_shows_its_history_beside_the_highlighted_task() {
        use crate::agent::model::{
            AgentWorkerEvent, ToolCall, ToolCallStatus, ToolCallUpdate, ToolCallUpdateFields,
            ToolKind,
        };
        let mut app = agent_app(working_run());
        app.chat_render.terminal_height = 40;
        let mut step = |event| {
            crate::app::agent_view::apply_worker_update(&mut app, "t2".to_owned(), 1, event);
        };
        step(AgentWorkerEvent::Thinking {
            text: "Check the parser first.".to_owned(),
            message_id: Some("r1".to_owned()),
        });
        let mut call = ToolCall::new("c1", "cargo test");
        call.kind = ToolKind::Execute;
        call.raw_input = Some(serde_json::json!({"command": "cargo test"}));
        step(AgentWorkerEvent::ToolCall(Box::new(call)));
        step(AgentWorkerEvent::ToolCallUpdate(Box::new(ToolCallUpdate::new(
            "c1",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output("test result: ok. 3 passed".into()),
        ))));
        step(AgentWorkerEvent::Text { text: "STATUS: done".to_owned(), message_id: None });
        app.session_runtime.agent_selected_task = Some(1);
        assert!(crate::app::agent_view::open_inspection(&mut app));

        let rows = build_agent_panel_rows(&mut app, WIDTH);
        assert_eq!(
            rows.len(),
            40 - super::INSPECTION_RESERVED_ROWS,
            "the view grows to the terminal"
        );
        let split: Vec<_> = rows.iter().map(columns).collect();
        assert!(split[0].1.contains("Worker t2"), "title: {}", split[0].1);
        let right = |needle: &str| split.iter().position(|(_, right)| right.contains(needle));
        let thinking = right("Check the parser first.").expect("reasoning");
        let output = right("test result: ok. 3 passed").expect("tool output");
        let message = right("STATUS: done").expect("worker message");
        assert!(thinking < output && output < message, "history keeps its order");
        assert!(split.iter().all(|(left, _)| !left.contains("Check the parser")));

        let highlighted = rows
            .iter()
            .find(|row| columns(row).0.contains(" t2 "))
            .expect("t2 row")
            .spans
            .iter()
            .any(|span| span.style.bg == Some(crate::ui::theme::USER_MSG_BG));
        assert!(highlighted, "the inspected task stays selected in the Todo");
    }
}
