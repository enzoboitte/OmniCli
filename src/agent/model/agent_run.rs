// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};

/// How a provider session answers prompts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    /// One model answers with every tool.
    #[default]
    Classic,
    /// A read-only orchestrator plans a Todo and validates the work of isolated workers.
    Agent,
}

impl ExecutionMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Classic => "classic",
            Self::Agent => "agent",
        }
    }

    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        <Self as clap::ValueEnum>::from_str(value.trim(), true).ok()
    }

    #[must_use]
    pub const fn toggled(self) -> Self {
        match self {
            Self::Classic => Self::Agent,
            Self::Agent => Self::Classic,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTaskStatus {
    /// Written by the orchestrator's current turn: nothing starts until the plan is locked.
    Planned,
    Pending,
    InProgress,
    Validated,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTask {
    pub id: String,
    pub objective: String,
    /// Ids of the tasks that must be validated before this one starts.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// The files the task owns; tasks sharing a file never run at the same time.
    #[serde(default)]
    pub files: Vec<String>,
    pub status: AgentTaskStatus,
    #[serde(default)]
    pub attempts: u32,
    /// The last worker report: actions, verification and diff.
    #[serde(default)]
    pub report: Option<String>,
    /// Why the orchestrator rejected the last attempt.
    #[serde(default)]
    pub failure: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRunPhase {
    Planning,
    Working,
    Validating,
    Summarizing,
    Done,
    Failed,
    Cancelled,
}

impl AgentRunPhase {
    #[must_use]
    pub const fn is_finished(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentActivitySource {
    Orchestrator,
    Worker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentActivityLine {
    pub source: AgentActivitySource,
    #[serde(default)]
    pub task_id: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentLiveState {
    /// The request is sent and the model has answered nothing yet.
    Waiting,
    Thinking,
    Writing,
    Tool,
}

/// What the orchestrator or one running worker is doing right now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLiveStatus {
    /// The worker's task; `None` for the orchestrator.
    #[serde(default)]
    pub task_id: Option<String>,
    pub state: AgentLiveState,
    /// The running tool.
    #[serde(default)]
    pub detail: Option<String>,
    /// When the turn started, in milliseconds since the Unix epoch.
    pub started_at_ms: u64,
    /// Reasoning and text produced since the model last acted.
    #[serde(default)]
    pub output_chars: u64,
    /// Share of the context window in use, when reported.
    #[serde(default)]
    pub context_percent: Option<u8>,
}

/// The agent-mode state of the running or last prompt; each update replaces the previous one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRunSnapshot {
    pub phase: AgentRunPhase,
    #[serde(default)]
    pub tasks: Vec<AgentTask>,
    /// Tasks whose worker is running now.
    #[serde(default)]
    pub active_task_ids: Vec<String>,
    /// How many workers may run at once in this run.
    #[serde(default)]
    pub max_parallel: u32,
    /// Planning rounds locked so far; 0 while the first plan is being written.
    #[serde(default)]
    pub plan_round: u32,
    /// Recent activity of the orchestrator and the running workers.
    #[serde(default)]
    pub activity: Vec<AgentActivityLine>,
    /// What the orchestrator and each running worker are doing now.
    #[serde(default)]
    pub live: Vec<AgentLiveStatus>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// One step of a worker's history, in the order the worker produced it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum AgentWorkerEvent {
    /// The brief the worker started from.
    Prompt(String),
    /// A reasoning chunk; chunks sharing a message id continue the same block.
    Thinking {
        text: String,
        message_id: Option<String>,
    },
    /// A message chunk; chunks sharing a message id continue the same block.
    Text {
        text: String,
        message_id: Option<String>,
    },
    ToolCall(Box<super::ToolCall>),
    ToolCallUpdate(Box<super::ToolCallUpdate>),
    Error(String),
}

impl AgentRunSnapshot {
    #[must_use]
    pub fn validated_count(&self) -> usize {
        self.tasks.iter().filter(|task| task.status == AgentTaskStatus::Validated).count()
    }

    #[must_use]
    pub fn is_running(&self, task_id: &str) -> bool {
        self.active_task_ids.iter().any(|id| id == task_id)
    }

    /// Whether the orchestrator is still writing the plan: no worker starts meanwhile.
    #[must_use]
    pub fn is_planning(&self) -> bool {
        self.tasks.iter().any(|task| task.status == AgentTaskStatus::Planned)
    }

    /// The dependencies of `task` that are not validated yet.
    #[must_use]
    pub fn unmet_dependencies<'a>(&'a self, task: &'a AgentTask) -> Vec<&'a str> {
        task.depends_on
            .iter()
            .filter(|id| {
                self.tasks.iter().find(|other| other.id == **id).map(|other| other.status)
                    != Some(AgentTaskStatus::Validated)
            })
            .map(String::as_str)
            .collect()
    }
}
