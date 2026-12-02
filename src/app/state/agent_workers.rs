// SPDX-License-Identifier: Apache-2.0

//! The inspectable history of agent-mode workers, kept per task for the current run.

use super::messages::TextBlock;
use super::tool_call_info::ToolCallInfo;
use std::collections::HashMap;

/// Everything a task's workers did, attempt after attempt.
#[derive(Default)]
pub struct WorkerTranscript {
    /// The attempt the latest entries belong to.
    pub attempt: u32,
    pub entries: Vec<WorkerEntry>,
}

/// One rendered step of a worker's history.
pub enum WorkerEntry {
    /// Separates the history of a retried attempt from the previous one.
    Attempt(u32),
    /// The brief the worker started from.
    Prompt(TextBlock),
    Thinking {
        message_id: Option<String>,
        block: TextBlock,
    },
    Text {
        message_id: Option<String>,
        block: TextBlock,
    },
    Tool(Box<ToolCallInfo>),
    Error(String),
}

/// The worker the user reads in full; the composer is blocked while it is open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentInspection {
    pub task_id: String,
    /// First history row shown; `None` follows the end of a live worker.
    pub scroll_top: Option<usize>,
    /// Largest useful `scroll_top` and the page height, from the last render.
    pub max_scroll_top: usize,
    pub page_rows: usize,
}

impl AgentInspection {
    #[must_use]
    pub fn new(task_id: String) -> Self {
        Self { task_id, scroll_top: None, max_scroll_top: 0, page_rows: 1 }
    }

    /// The first row to render, clamped to the current history height.
    #[must_use]
    pub fn first_row(&self) -> usize {
        self.scroll_top.map_or(self.max_scroll_top, |top| top.min(self.max_scroll_top))
    }

    /// Scroll by `delta` rows; reaching the end follows the live worker again.
    pub fn scroll_by(&mut self, delta: isize) {
        let top = self.first_row().saturating_add_signed(delta);
        self.scroll_top = (top < self.max_scroll_top).then_some(top);
    }
}

/// Agent-mode worker state of the current run.
#[derive(Default)]
pub struct AgentWorkers {
    pub transcripts: HashMap<String, WorkerTranscript>,
    pub inspection: Option<AgentInspection>,
}

#[cfg(test)]
mod tests {
    use super::AgentInspection;

    #[test]
    fn scrolling_back_to_the_end_follows_the_live_worker_again() {
        let mut inspection = AgentInspection::new("t1".to_owned());
        inspection.max_scroll_top = 10;
        assert_eq!(inspection.first_row(), 10, "a new inspection follows the end");
        inspection.scroll_by(-3);
        assert_eq!(inspection.scroll_top, Some(7));
        inspection.max_scroll_top = 20;
        assert_eq!(inspection.first_row(), 7, "new output does not move a scrolled view");
        inspection.scroll_by(isize::MIN);
        assert_eq!(inspection.scroll_top, Some(0));
        inspection.scroll_by(50);
        assert_eq!(inspection.scroll_top, None, "reaching the end follows again");
        assert_eq!(inspection.first_row(), 20);
    }
}
