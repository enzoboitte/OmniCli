import { execFile } from "node:child_process";
import type { AgentActivityLine, AgentLiveStatus, AgentRunPhase, AgentRunSnapshot, AgentTask, AgentWorkerEvent } from "../types.js";
import type { ProviderPermissionDecision, ProviderSessionHandle } from "./provider_catalog.js";
import { providerToolCall, providerToolCallUpdate } from "./provider_tool_events.js";
import { asRecordOrNull } from "./shared.js";

/**
 * Agent mode: a read-only orchestrator plans a Todo of micro-tasks linked by dependencies, a
 * scheduler runs every ready task in a fresh worker session with every tool (up to the
 * configured number at once), the orchestrator validates the reports and a tool-less summary
 * ends the run. Built for small local models: every orchestrator message ends with the Todo
 * state, and each worker starts from an empty history.
 */

export const AGENT_LIMITS = {
  /** Orchestrator turns of one run, nudges and worker reports included. */
  orchestratorTurns: 80,
  /** Tool calls of one orchestrator turn before it is stopped. */
  orchestratorToolCalls: 25,
  /** Orchestrator turns in a row that neither plan, dispatch nor validate while no worker runs. */
  idleTurns: 3,
  /** Read-only tool calls the orchestrator may make before the Todo exists; later ones are denied. */
  explorationToolCalls: 12,
  /** Failed or empty orchestrator turns in a row, each retried in a fresh session. */
  orchestratorRecoveries: 3,
  /** Share of the context window past which the orchestrator continues in a fresh session. */
  orchestratorContextRatio: 0.75,
  tasks: 40,
  /** Orchestrator turns that may add tasks; each one ends by locking what it planned. */
  planRounds: 6,
  /** Files one micro-task may own. */
  filesPerTask: 2,
  attemptsPerTask: 3,
  /** Tool calls of one worker; later calls are denied, edits excepted, then the worker is stopped. */
  workerToolCalls: 40,
  workerAbortGrace: 5,
  /** Calls left at which a worker is told to stop investigating and make its change. */
  workerCallWarnings: [10, 3],
  /** Share of the context window past which a running orchestrator turn stops and continues in a fresh session. */
  orchestratorContextStopRatio: 0.9,
  /** Share past which a worker is told to finish and report. */
  workerContextWarnRatio: 0.8,
  /** Share past which a worker is stopped before the request overflows the window. */
  workerContextStopRatio: 0.95,
  /** Seconds without any event from the model before its turn is stopped. */
  stallSeconds: 300,
} as const;

/** Waits before each retry of a turn or session cut off by the network: about six minutes in all. */
let networkRetryDelaysMs: readonly number[] = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];

export function setNetworkRetryDelaysForTests(delays?: readonly number[]): void {
  networkRetryDelaysMs = delays ?? [2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];
}

const TRANSIENT_ERROR = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|ENETDOWN|EHOSTUNREACH|UND_ERR_[A-Z_]+|429|502|503|504)\b|fetch failed|network|connection (?:error|reset|refused|closed|lost)|socket hang up|other side closed|timed? ?out|rate.?limit|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout/i;

/** Whether an error comes from the network or an overloaded server, and may pass by waiting. */
export function isTransientError(message: string): boolean {
  return TRANSIENT_ERROR.test(message);
}

/** Rough characters per token, to turn a token window into text budgets. */
const CHARS_PER_TOKEN = 3.5;
/** How long a stopped turn may take to wind down before the run goes on without it. */
const ABORT_GRACE_MS = 2_000;
/** Minimum delay between two snapshots published for live progress alone. */
const LIVE_PUBLISH_MS = 500;

const ORCHESTRATOR_TOOLS = ["view", "grep", "glob", "create_todo", "dispatch_worker", "validate_task", "answer_directly"] as const;
const PLANNING_TOOLS: readonly string[] = ["create_todo", "dispatch_worker", "validate_task", "answer_directly"];
/** Worker tools that change files: still allowed once the tool call limit is reached, so a late edit lands. */
const EDIT_TOOLS: readonly string[] = ["edit", "create", "apply_patch"];
/** Worker tools whose identical repeats are legitimate: polling or feeding a running shell. */
const POLLING_TOOLS: readonly string[] = ["read_bash", "write_bash", "read_powershell", "write_powershell"];
const ACTIVITY_LINES = 16;
const REPORT_CHARS = 3_000;
const DIFF_CHARS = 4_000;
const DEPENDENCY_CHARS = 4_000;
const REQUEST_CHARS = 1_500;
const ACTIVITY_CHARS = 160;
/** Tool output kept in a worker's inspectable history. */
const WORKER_TOOL_OUTPUT_CHARS = 20_000;

export type AgentRole = "orchestrator" | "worker" | "summary";

/** A tool the Copilot SDK calls back; the subset of its `Tool` the agent run defines. */
export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (args: unknown) => Promise<AgentToolResult> | AgentToolResult;
  skipPermission: true;
}

export interface AgentToolResult {
  textResultForLlm: string;
  resultType: "success" | "failure";
}

export interface AgentSessionSpec {
  role: AgentRole;
  systemMessage: string;
  tools: AgentTool[];
  /** Undefined leaves every tool of the runtime available. */
  availableTools?: string[];
  onPermission: (request: Record<string, unknown>) => Promise<ProviderPermissionDecision>;
  hooks: {
    onPreToolUse?: (input: { toolName: string; toolArgs: unknown }) => { permissionDecision: "deny"; permissionDecisionReason: string } | undefined;
    onPostToolUse?: () => { additionalContext: string } | undefined;
  };
}

/** What the agent run needs from the provider session it answers for. */
export interface AgentRunHost {
  /** Open a fresh runtime session on the logical session's provider model. */
  open(spec: AgentSessionSpec): Promise<ProviderSessionHandle>;
  /** Settle a permission request of a worker the way the session's mode does. */
  settlePermission(request: Record<string, unknown>): Promise<ProviderPermissionDecision>;
  publish(snapshot: AgentRunSnapshot): void;
  /** Append one step to the history of a task's worker attempt. */
  workerEvent(taskId: string, attempt: number, event: AgentWorkerEvent): void;
  /** Stream text of the final summary into the conversation. */
  emitText(text: string): void;
  /** The changes made to `paths`. */
  diff(paths: string[]): Promise<string>;
  /** How many workers may run at once, read when the run starts; `setMaxParallel` applies later changes. */
  maxParallel(): Promise<number>;
  /** The model's context window in tokens as the server reports it, when known. */
  contextWindow(): Promise<number | undefined>;
  /** The share of the context window (0-100) used by the fullest session of the run. */
  /** The fullest agent session's share of `windowTokens`, the window it is measured against. */
  contextUsage(percent: number, windowTokens: number): void;
  /** Save the run's state to resume it after a crash or a stop; undefined once it is complete. */
  persist(state: AgentRunState | undefined): void;
}

/** What a run needs to continue in a later process. */
export interface AgentRunState {
  /** "running" while the run goes on; "interrupted" once it stopped before the end. */
  state: "running" | "interrupted";
  request: string;
  context?: string;
  tasks: AgentTask[];
  briefs: Record<string, Brief>;
}

export interface AgentRunOutcome {
  cancelled: boolean;
  error?: string;
}

interface TurnResult {
  text: string;
  error?: string;
  aborted: boolean;
  toolCalls: number;
  /** Why the run stopped the turn itself. */
  stopped?: TurnStop;
}

/** Why a turn was stopped before the model ended it. */
interface TurnStop {
  kind: "context" | "output" | "stall" | "tools" | "cancelled";
  message: string;
}

/**
 * What one model session is doing: its turn's state for the live view, how much it produced since
 * it last acted, how full its context is, and how to stop its running turn.
 */
class TurnMonitor {
  state: AgentLiveStatus["state"] = "waiting";
  detail: string | undefined;
  startedAt = 0;
  lastEventAt = 0;
  outputChars = 0;
  active = false;
  /** Stops the running turn; set by `runTurn` while it runs. */
  stop: ((stop: TurnStop) => void) | undefined;
  private usageRatio = 0;
  private billedRatio = 0;
  private tokenLimit = 0;

  constructor(private readonly window: number | undefined, private readonly changed: () => void) {}

  /** Share of the context window in use: the larger of the runtime's count and the last request's billed input. */
  get ratio(): number {
    return Math.max(this.usageRatio, this.billedRatio);
  }

  get measured(): boolean {
    return this.usageRatio > 0 || this.billedRatio > 0;
  }

  begin(): void {
    this.active = true;
    this.state = "waiting";
    this.detail = undefined;
    this.startedAt = Date.now();
    this.lastEventAt = this.startedAt;
    this.outputChars = 0;
    this.changed();
  }

  end(): void {
    this.active = false;
    this.stop = undefined;
    this.changed();
  }

  observe(type: string, data: Record<string, unknown>): void {
    this.lastEventAt = Date.now();
    if (type === "assistant.reasoning_delta" || type === "assistant.message_delta") {
      this.state = type === "assistant.reasoning_delta" ? "thinking" : "writing";
      this.outputChars += stringField(data, "deltaContent")?.length ?? 0;
    } else if (type === "tool.execution_start") {
      this.state = "tool";
      this.detail = describeTool(stringField(data, "toolName") ?? "tool", data.arguments);
      this.outputChars = 0;
    } else if (type === "tool.execution_complete") {
      this.state = "waiting";
      this.detail = undefined;
    } else if (type === "session.usage_info") {
      const limit = numberField(data, "tokenLimit") ?? 0;
      const current = numberField(data, "currentTokens");
      if (limit > 0) this.tokenLimit = limit;
      const window = this.limit();
      if (window && current !== undefined) this.usageRatio = current / window;
    } else if (type === "assistant.usage") {
      const input = numberField(data, "inputTokens");
      const window = this.limit();
      if (window && input !== undefined && input > 0) this.billedRatio = input / window;
    } else {
      return;
    }
    this.changed();
  }

  live(taskId?: string): AgentLiveStatus {
    return {
      ...(taskId ? { task_id: taskId } : {}),
      state: this.state,
      ...(this.detail ? { detail: this.detail } : {}),
      started_at_ms: this.startedAt,
      output_chars: this.outputChars,
      ...(this.measured ? { context_percent: Math.min(100, Math.round(this.ratio * 100)) } : {}),
    };
  }

  /** The smaller of the server's window and the runtime's limit: a local server may hold less than the runtime assumes. */
  limit(): number | undefined {
    const limits = [this.window, this.tokenLimit].filter((value): value is number => value !== undefined && value > 0);
    return limits.length > 0 ? Math.min(...limits) : undefined;
  }
}

/** Reasoning and text a model may produce without acting before its turn is stopped. */
function outputBudget(window: number | undefined): number {
  return window ? Math.max(8_000, Math.min(32_000, Math.round(window * 1.5))) : 24_000;
}

/**
 * How the orchestrator acts: native tool calls, or JSON actions in its replies for servers whose
 * tool-call parsing drops the model's calls (it then answers nothing at all).
 */
type OrchestratorProtocol = "tools" | "text";

const TEXT_ACTIONS: readonly string[] = ["create_todo", "dispatch_worker", "validate_task", "answer_directly"];

/** The orchestrator's instructions for a task's next worker. */
export interface Brief {
  objective?: string;
  context: string;
}

interface RunningWorker {
  handle?: ProviderSessionHandle;
  monitor?: TurnMonitor;
  done: Promise<void>;
}

function orchestratorPrompt(maxParallel: number, protocol: OrchestratorProtocol): string {
  return [
    "You are the orchestrator of a team of coding workers. You never write code, edit files or run commands yourself.",
    protocol === "tools"
      ? "Your tools: view, grep and glob to inspect the project (read-only), create_todo, dispatch_worker and validate_task to plan and drive the work, and answer_directly for a pure question."
      : "You have no tools: you plan and drive the work with the JSON actions create_todo, dispatch_worker, validate_task and answer_directly described below.",
    "",
    "Planning rules (mandatory):",
    "- Split the request into many micro-tasks. One task = one file or one unit responsibility: one type or model, one function or route, the unit tests of one module, one UI update, one configuration change.",
    `- Never create catch-all tasks such as "implement feature X", "build the app" or "write all the tests". A task that would touch more than ${AGENT_LIMITS.filesPerTask} files, or needs more than a few sentences to describe, must be split.`,
    "- Each task lists in files the files it creates or edits, and in depends_on the ids of the tasks it needs (an empty list when it needs none).",
    "- Two tasks that touch the same file must never run at the same time: the later one must depend on the earlier one.",
    "- Keep the graph wide: independent tasks get no dependency between them, so they run in parallel.",
    "",
    "Cycle:",
    protocol === "tools"
      ? `1. Inspect the project only as much as planning needs (at most ${AGENT_LIMITS.explorationToolCalls} view/grep/glob calls before the Todo exists; the workers read the details themselves), then call create_todo in the same turn.`
      : "1. Call create_todo with the plan; the workers inspect the project themselves.",
    `2. Every PENDING task whose dependencies are all VALIDATED starts automatically in a fresh worker with full tools, up to ${maxParallel} at once. Reports arrive in your next messages, sometimes several at once.`,
    "3. For each report, check the evidence (diff, test output); inspect files read-only when unsure. Call validate_task with approved=true only when the task is done and verified: this immediately starts the tasks waiting on it. Otherwise call it with approved=false and what is wrong, then dispatch_worker on that task with corrective instructions.",
    "4. Repeat until every task is VALIDATED. The final summary is written for you afterwards.",
    "Acting is mandatory:",
    "- Never end a turn with a message that announces, describes or asks permission for the plan (\"I will start\", \"here is what I am going to do\", \"shall I begin?\"). The user already asked: call create_todo now; the workers start by themselves.",
    "- Tasks you create are PLANNED: no worker starts during your turn. Add every task of the plan (create_todo may be called several times, a few tasks per call), then end your turn: the plan is locked and the workers start in dependency order.",
    "- Any request that needs files created or changed, commands run or code migrated is done through create_todo, however large it is: plan the first micro-tasks now and add more with create_todo once they are validated.",
    "- Only a purely informative question that changes nothing in the project may be answered without a Todo, and only through answer_directly. A plain text reply never ends the run.",
    "The <todo_state> block at the end of each message is the authoritative state of the plan.",
    ...(protocol === "text" ? TEXT_PROTOCOL : []),
  ].join("\n");
}

const TEXT_PROTOCOL = [
  "",
  "Action format (mandatory): to call create_todo, dispatch_worker or validate_task, reply with one fenced json block holding an object with an \"action\" field and the action's arguments, or {\"actions\": [...]} for several. Examples:",
  "```json",
  "{\"action\": \"create_todo\", \"tasks\": [{\"id\": \"t1\", \"objective\": \"Create the User type\", \"files\": [\"src/user.ts\"], \"depends_on\": []}, {\"id\": \"t2\", \"objective\": \"Unit tests of the User type\", \"files\": [\"test/user.test.ts\"], \"depends_on\": [\"t1\"]}]}",
  "```",
  "```json",
  "{\"actions\": [{\"action\": \"validate_task\", \"task_id\": \"t1\", \"approved\": true, \"notes\": \"tests pass\"}, {\"action\": \"validate_task\", \"task_id\": \"t2\", \"approved\": false, \"notes\": \"the test fails\"}, {\"action\": \"dispatch_worker\", \"task_id\": \"t2\", \"objective\": \"Fix the failing assertion\"}]}",
  "```",
  "create_todo tasks need id, objective, files (1 or 2 paths) and depends_on, and may add context. dispatch_worker needs task_id and objective, and may add context_summary. validate_task needs task_id and approved, and may add notes.",
  "answer_directly needs answer: use it only for a purely informative question that changes nothing in the project.",
  "The result of your actions arrives at the start of the next message. A reply without a JSON action does nothing.",
];

const WORKER_PROMPT = [
  "You are a worker: you complete exactly one micro-task of a larger plan, with full tools (read, edit, shell).",
  "Other workers run other tasks at the same time: edit only the files of your task, and do not revert changes you did not make.",
  "Do not ask the user questions. Verify your work (build, tests or lint when they apply) before finishing.",
  `You have ${AGENT_LIMITS.workerToolCalls} tool calls: read only what the task needs, make the change early, and never repeat a call whose result you already have.`,
  "End with this report as your final message:",
  "STATUS: done | partial | blocked",
  "ACTIONS:",
  "- what you changed, file by file",
  "VERIFICATION:",
  "- each command you ran and its result",
].join("\n");

const SUMMARY_PROMPT = [
  "You write the final answer of a finished multi-step coding task, for the user who asked for it.",
  "Summarize concisely and clearly what was changed and which verifications were run, from the task reports you are given.",
  "Mention any task that was not validated. Do not invent changes the reports do not show.",
].join("\n");

export class AgentRun {
  private readonly tasks: AgentTask[] = [];
  private readonly briefs = new Map<string, Brief>();
  private readonly running = new Map<string, RunningWorker>();
  /** Tasks whose report the orchestrator has not been sent yet. */
  private readonly reported: string[] = [];
  private activity: AgentActivityLine[] = [];
  private phase: AgentRunPhase = "planning";
  private summary = "";
  private error: string | undefined;
  private progressed = false;
  private cancelled = false;
  /** Set once the plan stops: no worker starts and running ones are interrupted. */
  private stopping = false;
  /** The orchestrator or summary session, while one of its turns runs. */
  private current: ProviderSessionHandle | undefined;
  private wake: (() => void) | undefined;
  /** Waits for the network to come back; cancelling the run ends them at once. */
  private readonly naps = new Set<() => void>();
  /** Network retries of each task's current attempt. */
  private readonly networkRetries = new Map<string, number>();
  private maxParallel = 1;
  /** The model's context window as the server reports it. */
  private window: number | undefined;
  /** The orchestrator session's turns, live state and context use. */
  private monitor: TurnMonitor = this.newMonitor();
  private livePublish: ReturnType<typeof setTimeout> | undefined;
  /** Read-only tool calls made before the Todo exists. */
  private explorationCalls = 0;
  /** The answer to a purely informative request, given through answer_directly. */
  private directAnswer: string | undefined;

  /** Set when the run continues the saved state of an interrupted one. */
  private readonly resumed: boolean;
  /** Plans locked so far: tasks planned in a turn start only once that turn ends. */
  private planRound = 0;

  constructor(
    private readonly host: AgentRunHost,
    private readonly request: string,
    private readonly context?: string,
    saved?: Pick<AgentRunState, "tasks" | "briefs">,
    /** A message the user sent to the conversation of an interrupted run: it continues that run. */
    private readonly followUp?: string,
  ) {
    this.resumed = saved !== undefined && saved.tasks.length > 0;
    for (const task of saved?.tasks ?? []) {
      const restored: AgentTask = { ...task, depends_on: [...task.depends_on], files: [...task.files] };
      if (restored.status === "in_progress") {
        if (restored.report === undefined) {
          // Its worker was cut off: the attempt does not count and the task starts again.
          restored.status = "pending";
          restored.attempts = Math.max(0, restored.attempts - 1);
          this.activity.push({ source: "worker", task_id: restored.id, text: "interrupted: restarting" });
        } else {
          this.reported.push(restored.id);
        }
      }
      this.tasks.push(restored);
    }
    for (const [id, brief] of Object.entries(saved?.briefs ?? {})) this.briefs.set(id, { ...brief });
    if (this.tasks.some((task) => task.status !== "planned")) this.planRound = 1;
  }

  snapshot(): AgentRunSnapshot {
    return {
      phase: this.phase,
      tasks: this.tasks.map((task) => ({ ...task, depends_on: [...task.depends_on], files: [...task.files] })),
      active_task_ids: [...this.running.keys()],
      max_parallel: this.maxParallel,
      plan_round: this.planRound,
      activity: this.activity.map((line) => ({ ...line })),
      live: [
        ...(this.monitor.active ? [this.monitor.live()] : []),
        ...[...this.running].flatMap(([id, worker]) => (worker.monitor?.active ? [worker.monitor.live(id)] : [])),
      ],
      ...(this.summary ? { summary: this.summary } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.wakeUp();
    this.endNaps();
    // A runtime that never answers the abort must not hold the run: its turns end now.
    const stop: TurnStop = { kind: "cancelled", message: "cancelled" };
    this.monitor.stop?.(stop);
    for (const worker of this.running.values()) worker.monitor?.stop?.(stop);
    const handles = [this.current, ...[...this.running.values()].map((worker) => worker.handle)]
      .filter((handle): handle is ProviderSessionHandle => handle !== undefined);
    await abortWithin(handles);
  }

  async run(): Promise<AgentRunOutcome> {
    let incomplete: string | undefined;
    try {
      this.maxParallel = await this.host.maxParallel();
      this.window = await this.host.contextWindow().catch(() => undefined);
      this.monitor = this.newMonitor();
      this.publish();
      if (this.cancelled) return this.end("cancelled");
      this.schedule();
      incomplete = await this.orchestrate();
    } catch (error) {
      return this.end("failed", errorMessage(error));
    }
    if (this.cancelled) return this.end("cancelled");
    if (this.tasks.length === 0) return incomplete === undefined ? this.end("done") : this.end("failed", incomplete);
    try {
      await this.summarize(incomplete);
    } catch (error) {
      return this.end("failed", errorMessage(error));
    }
    if (this.cancelled) return this.end("cancelled");
    return incomplete === undefined ? this.end("done") : this.end("failed", incomplete);
  }

  // --- Orchestrator ------------------------------------------------------------------------

  /** Drive the orchestrator; returns why the plan stopped short, or undefined once it is complete. */
  private async orchestrate(): Promise<string | undefined> {
    let protocol: OrchestratorProtocol = "tools";
    if (this.allValidated()) return undefined;
    let handle = await this.openOrchestrator(protocol);
    try {
      let message = this.firstMessage();
      let sessionTurns = 0;
      let idleTurns = 0;
      let recoveries = 0;
      let networkRetries = 0;
      for (let turn = 1; turn <= AGENT_LIMITS.orchestratorTurns; turn += 1) {
        if (this.monitor.ratio >= AGENT_LIMITS.orchestratorContextRatio) {
          this.addActivity({ source: "orchestrator", text: `context ${Math.round(this.monitor.ratio * 100)}% full: continuing in a fresh session` });
          await disconnect(handle);
          handle = await this.openOrchestrator(protocol);
          message = this.resumeMessage(message);
          sessionTurns = 0;
        }
        this.progressed = false;
        this.setPhase(this.tasks.length === 0 || this.planning() ? "planning" : "validating");
        const result = await this.orchestratorTurn(handle, `${message}\n\n${this.todoState()}`);
        sessionTurns += 1;
        if (this.cancelled) return undefined;
        const actions = protocol === "text" ? this.applyTextActions(result.text) : undefined;
        const silent = !result.text.trim() && result.toolCalls === 0 && !this.progressed;
        // A turn stopped for its context, its endless reasoning or its silence is retried in a fresh session.
        const halted = result.stopped && result.stopped.kind !== "tools" ? result.stopped : undefined;
        if (result.error && !halted && isTransientError(result.error)) {
          // The network, not the model, failed: wait for it, then go on in a fresh session.
          if (!(await this.waitOutNetwork(result.error, networkRetries, { source: "orchestrator" }))) {
            if (this.cancelled) return undefined;
            throw new Error(`orchestrator: ${result.error} (still failing after ${networkRetries} network retries)`);
          }
          networkRetries += 1;
          turn -= 1;
          await disconnect(handle);
          handle = await this.openOrchestrator(protocol);
          message = this.resumeMessage(message);
          sessionTurns = 0;
          continue;
        }
        if (result.error || halted || silent) {
          const reason = result.error ?? halted?.message ?? "the model returned no response";
          recoveries += 1;
          if (recoveries > AGENT_LIMITS.orchestratorRecoveries) throw new Error(`orchestrator: ${reason}`);
          // A fresh session that answers nothing has its tool calls dropped by the server.
          if (sessionTurns === 1 && !halted) protocol = "text";
          this.addActivity({ source: "orchestrator", text: `${reason}: retrying in a fresh session${protocol === "text" ? " with JSON actions" : ""}` });
          await disconnect(handle);
          handle = await this.openOrchestrator(protocol);
          message = this.resumeMessage(message, halted);
          sessionTurns = 0;
          continue;
        }
        recoveries = 0;
        networkRetries = 0;
        // Workers start only from a finished plan: what this turn planned is locked now.
        this.lockPlan();
        if (this.allValidated()) return undefined;
        if (this.directAnswer !== undefined && this.tasks.length === 0) {
          this.summary = this.directAnswer;
          this.host.emitText(this.summary);
          return undefined;
        }
        const feedback = actions ? `${actions}\n\n` : "";
        const stuck = this.tasks.find((task) => task.status === "failed" && task.attempts >= AGENT_LIMITS.attemptsPerTask);
        if (stuck) return `task ${stuck.id} failed ${stuck.attempts} times`;
        if (this.running.size > 0 || this.reported.length > 0) {
          idleTurns = 0;
          message = feedback + await this.nextReports();
          if (this.cancelled) return undefined;
          continue;
        }
        idleTurns = this.progressed ? 0 : idleTurns + 1;
        if (idleTurns >= AGENT_LIMITS.idleTurns) {
          return this.tasks.length === 0
            ? `the orchestrator never created the Todo (no progress for ${idleTurns} turns)`
            : `the orchestrator made no progress for ${idleTurns} turns`;
        }
        // A reply that only announces the work never ends the run: the orchestrator is sent back to act.
        message = feedback + this.nudge(result.text);
      }
      return `the orchestrator reached its limit of ${AGENT_LIMITS.orchestratorTurns} turns`;
    } finally {
      await this.stopWorkers();
      await disconnect(handle);
    }
  }

  private openOrchestrator(protocol: OrchestratorProtocol): Promise<ProviderSessionHandle> {
    this.monitor = this.newMonitor();
    const systemMessage = orchestratorPrompt(this.maxParallel, protocol);
    return this.openRetrying({ source: "orchestrator" }, () => this.host.open(this.orchestratorSpec(protocol, systemMessage)));
  }

  private orchestratorSpec(protocol: OrchestratorProtocol, systemMessage: string): Parameters<AgentRunHost["open"]>[0] {
    if (protocol === "text") {
      return {
        role: "orchestrator",
        systemMessage,
        tools: [],
        availableTools: [],
        onPermission: () => Promise.resolve({ kind: "reject", feedback: "The orchestrator acts through JSON actions only." }),
        hooks: {},
      };
    }
    return {
      role: "orchestrator",
      systemMessage,
      tools: this.orchestratorTools(),
      availableTools: [...ORCHESTRATOR_TOOLS],
      onPermission: (request) => (stringField(request, "kind") === "read"
        ? this.host.settlePermission(request)
        : Promise.resolve({ kind: "reject", feedback: "The orchestrator is read-only: plan a task for this." })),
      hooks: {
        onPreToolUse: ({ toolName }) => {
          if (!(ORCHESTRATOR_TOOLS as readonly string[]).includes(toolName)) {
            return { permissionDecision: "deny", permissionDecisionReason: "The orchestrator is read-only: plan a task for this." };
          }
          if (PLANNING_TOOLS.includes(toolName) || this.tasks.length > 0) return undefined;
          this.explorationCalls += 1;
          if (this.explorationCalls <= AGENT_LIMITS.explorationToolCalls) return undefined;
          return {
            permissionDecision: "deny",
            permissionDecisionReason: `Exploration budget spent (${AGENT_LIMITS.explorationToolCalls} reads). Call create_todo now with what you know; the workers read the details themselves.`,
          };
        },
        onPostToolUse: () => ({ additionalContext: this.todoState() }),
      },
    };
  }

  /** Open a session, waiting out network failures. */
  private async openRetrying(
    source: Pick<AgentActivityLine, "source" | "task_id">,
    open: () => Promise<ProviderSessionHandle>,
  ): Promise<ProviderSessionHandle> {
    for (let retry = 0; ; retry += 1) {
      try {
        return await open();
      } catch (error) {
        if (!(await this.waitOutNetwork(errorMessage(error), retry, source))) throw error;
      }
    }
  }

  /** Wait before retry `retry` after `error`; false when the error is not the network's, retries are spent or the run stops. */
  private async waitOutNetwork(error: string, retry: number, source: Pick<AgentActivityLine, "source" | "task_id">): Promise<boolean> {
    const delay = networkRetryDelaysMs[retry];
    if (delay === undefined || !isTransientError(error) || this.cancelled || this.stopping) return false;
    this.addActivity({ ...source, text: `network error (${error}): retry ${retry + 1}/${networkRetryDelaysMs.length} in ${Math.ceil(delay / 1000)}s` });
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.naps.delete(done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      this.naps.add(done);
    });
    return !this.cancelled && !this.stopping;
  }

  private endNaps(): void {
    for (const nap of [...this.naps]) nap();
  }

  /** `message` for an orchestrator session that has not seen the request yet, after the turn `halted` stopped. */
  private resumeMessage(message: string, halted?: TurnStop): string {
    const warning = halted?.kind === "context"
      ? "SYSTEM: the previous session ran out of context and was replaced by this one. Keep your reasoning short."
      : halted ? `SYSTEM: your previous attempt was stopped (${halted.message}). Keep your reasoning short and act now with a tool call.` : "";
    if (message.includes("<user_request>")) return [warning, message].filter(Boolean).join("\n");
    return [
      warning,
      "<user_request>",
      this.request,
      "</user_request>",
      "You continue this run in a fresh session: the <todo_state> at the end of this message is the plan so far.",
      "",
      message,
    ].filter((line, index) => index > 0 || line).join("\n");
  }

  /**
   * Run the JSON actions of a text-protocol reply through the same handlers as the tools.
   * Returns their results for the next message, or undefined when the reply holds no action.
   */
  private applyTextActions(text: string): string | undefined {
    const parsed = parseActions(text);
    if (parsed === undefined) return undefined;
    if (typeof parsed === "string") return `Action error: ${parsed}`;
    return parsed.map((action) => {
      const name = stringField(action, "action") ?? "";
      const result = name === "create_todo"
        ? this.createTodo(action)
        : name === "dispatch_worker"
          ? this.dispatchWorker(action)
          : name === "answer_directly"
            ? this.answerDirectly(action)
            : this.validateTask(action);
      return `${name}: ${result.textResultForLlm}`;
    }).join("\n");
  }

  private async orchestratorTurn(handle: ProviderSessionHandle, prompt: string): Promise<TurnResult> {
    let toolCalls = 0;
    this.current = handle;
    const monitor = this.monitor;
    const budget = outputBudget(this.window);
    try {
      return await runTurn(handle, prompt, monitor, (type, data) => {
        if (type === "assistant.message") {
          const content = stringField(data, "content")?.trim();
          if (content) this.addActivity({ source: "orchestrator", text: content });
        } else if (type === "tool.execution_start") {
          toolCalls += 1;
          const name = stringField(data, "toolName") ?? "tool";
          if (!PLANNING_TOOLS.includes(name)) {
            this.addActivity({ source: "orchestrator", text: `→ ${describeTool(name, data.arguments)}` });
          }
          if (toolCalls > AGENT_LIMITS.orchestratorToolCalls) return { kind: "tools", message: `more than ${AGENT_LIMITS.orchestratorToolCalls} tool calls in one turn` };
        }
        if (monitor.ratio >= AGENT_LIMITS.orchestratorContextStopRatio) {
          return { kind: "context", message: `context ${Math.round(monitor.ratio * 100)}% full` };
        }
        return monitor.outputChars > budget
          ? { kind: "output", message: `${monitor.outputChars} characters of reasoning without acting` }
          : undefined;
      });
    } finally {
      this.current = undefined;
    }
  }

  private firstMessage(): string {
    if (this.resumed) {
      return [
        this.context ?? "",
        "<user_request>",
        this.request,
        "</user_request>",
        ...(this.followUp?.trim() ? ["<user_follow_up>", this.followUp, "</user_follow_up>"] : []),
        "This run was interrupted and now resumes: the <todo_state> at the end of this message is the plan so far.",
        ...(this.followUp?.trim() ? ["Take the <user_follow_up> into account: add or redirect tasks only where it asks for a change."] : []),
        "VALIDATED tasks are done. Do not create the Todo again; ready tasks restart automatically once your turn ends.",
        "Validate the reported tasks, dispatch the FAILED ones again, and add a task with create_todo only if the plan misses one.",
      ].filter(Boolean).join("\n");
    }
    return [
      this.context ?? "",
      "<user_request>",
      this.request,
      "</user_request>",
      "Plan this request with create_todo as micro-tasks with their files and dependencies, in this turn: do not announce the plan, create it. Only a purely informative question goes to answer_directly.",
    ].filter(Boolean).join("\n");
  }

  /** Wait until at least one worker reports, then hand every report received so far to the orchestrator. */
  private async nextReports(): Promise<string> {
    this.setPhase("working");
    while (this.reported.length === 0 && this.running.size > 0 && !this.cancelled) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    const ids = this.reported.splice(0);
    if (ids.length === 0) return this.nudge();
    // Reports arriving together share a third of a small window, so the batch never fills it alone.
    const share = this.window ? Math.max(800, Math.floor((this.window * CHARS_PER_TOKEN) / 3 / ids.length)) : undefined;
    const reports = ids.flatMap((id) => {
      const task = this.tasks.find((entry) => entry.id === id);
      return task?.report === undefined ? [] : [
        `<worker_report task="${task.id}" attempt="${task.attempts}">`,
        share ? clip(task.report, share) : task.report,
        "</worker_report>",
      ];
    });
    return [
      ...reports,
      `Check this evidence (inspect files read-only if needed), then call validate_task for ${ids.join(", ")}.`,
    ].join("\n");
  }

  private nudge(reply = ""): string {
    if (this.tasks.length === 0) {
      return [
        "SYSTEM: the run is not finished. No Todo exists, so no worker has started and nothing was changed.",
        reply.trim() ? "Your last reply only announced or described the work: announcing it does nothing." : "",
        this.explorationCalls >= AGENT_LIMITS.explorationToolCalls ? "Your exploration budget is spent: do not read more files." : "",
        "Call create_todo now, in this turn, with the micro-tasks of the request (their files and depends_on). Do not ask for confirmation and do not describe the plan in text.",
        "Only if the request is a purely informative question that changes nothing, call answer_directly instead.",
      ].filter(Boolean).join("\n");
    }
    const awaiting = this.tasks.filter((task) => task.status === "in_progress" && !this.running.has(task.id)).map((task) => task.id);
    if (awaiting.length > 0) return `Reports waiting for validation: ${awaiting.join(", ")}. Call validate_task for each.`;
    const retry = this.tasks.find((task) => task.status === "failed" && task.attempts < AGENT_LIMITS.attemptsPerTask);
    if (retry) return `Task ${retry.id} is FAILED: call dispatch_worker for task ${retry.id} with what to fix.`;
    return "Continue the plan: validate the reported tasks or dispatch the failed ones again.";
  }

  private allValidated(): boolean {
    return this.tasks.length > 0 && this.tasks.every((task) => task.status === "validated");
  }

  private unmetDependencies(task: AgentTask): string[] {
    return task.depends_on.filter((id) => this.tasks.find((other) => other.id === id)?.status !== "validated");
  }

  private orchestratorTools(): AgentTool[] {
    return [
      {
        name: "create_todo",
        description: `Add micro-tasks to the plan. One task = one file or one unit responsibility, owning at most ${AGENT_LIMITS.filesPerTask} files. Tasks stay PLANNED until your turn ends; then the plan is locked and ready tasks start automatically.`,
        parameters: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Short unique id, such as t1." },
                  objective: { type: "string", description: "One precise, verifiable outcome. Never a whole feature." },
                  files: {
                    type: "array",
                    items: { type: "string" },
                    minItems: 1,
                    maxItems: AGENT_LIMITS.filesPerTask,
                    description: "Project-relative paths the task creates or edits.",
                  },
                  depends_on: {
                    type: "array",
                    items: { type: "string" },
                    description: "Ids of the tasks that must be VALIDATED first, listed earlier; [] when none. Required when another task touches the same file.",
                  },
                  context: { type: "string", description: "Optional facts the worker needs: conventions, signatures, findings." },
                },
                required: ["id", "objective", "files", "depends_on"],
              },
            },
          },
          required: ["tasks"],
        },
        skipPermission: true,
        handler: (args) => this.createTodo(args),
      },
      {
        name: "dispatch_worker",
        description: "Run a FAILED task again with corrective instructions, or refine the brief of a PENDING task. The task starts as soon as its dependencies are validated and a worker slot is free.",
        parameters: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            objective: { type: "string", description: "Precise instructions for the worker; for a retry, what to fix." },
            context_summary: { type: "string", description: "What the worker must know: files, conventions, findings." },
          },
          required: ["task_id", "objective"],
        },
        skipPermission: true,
        handler: (args) => this.dispatchWorker(args),
      },
      {
        name: "validate_task",
        description: "Record your verdict on a worker's report: approved=true marks the task VALIDATED and starts the tasks waiting on it, approved=false marks it FAILED with the notes for the retry.",
        parameters: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            approved: { type: "boolean" },
            notes: { type: "string", description: "Why the task is rejected, or what was verified." },
          },
          required: ["task_id", "approved"],
        },
        skipPermission: true,
        handler: (args) => this.validateTask(args),
      },
      {
        name: "answer_directly",
        description: "Answer a purely informative question that needs no change to the project, and end the run. Never use it for work to do: plan that with create_todo.",
        parameters: {
          type: "object",
          properties: { answer: { type: "string", description: "The complete answer for the user." } },
          required: ["answer"],
        },
        skipPermission: true,
        handler: (args) => this.answerDirectly(args),
      },
    ];
  }

  private answerDirectly(args: unknown): AgentToolResult {
    if (this.tasks.length > 0) return failure("a Todo exists: continue the plan instead of answering directly.");
    const answer = stringField(asRecordOrNull(args) ?? {}, "answer")?.trim();
    if (!answer) return failure("answer must be the complete answer for the user.");
    this.directAnswer = answer;
    this.progressed = true;
    return success("Answer recorded: end your turn now.");
  }

  private createTodo(args: unknown): AgentToolResult {
    const entries = asRecordOrNull(args)?.tasks;
    if (!Array.isArray(entries) || entries.length === 0) return failure("tasks must be a non-empty array.");
    if (this.planRound >= AGENT_LIMITS.planRounds) {
      return failure(`the plan was already extended ${AGENT_LIMITS.planRounds} times: finish it with the tasks it has (validate_task, dispatch_worker).`);
    }
    const added: AgentTask[] = [];
    const contexts = new Map<string, string>();
    const byId = new Map(this.tasks.map((task) => [task.id, task]));
    for (const entry of entries) {
      const record = asRecordOrNull(entry) ?? {};
      const id = stringField(record, "id")?.trim();
      const objective = stringField(record, "objective")?.trim();
      if (!id || !objective) return failure("each task needs an id and an objective.");
      if (byId.has(id)) return failure(`task id ${id} is already used.`);
      const files = stringList(record.files)?.map(normalizePath).filter(Boolean);
      if (!files || files.length === 0) return failure(`task ${id} needs files: the project paths it creates or edits.`);
      const unique = [...new Set(files)];
      if (unique.length > AGENT_LIMITS.filesPerTask) {
        return failure(`task ${id} owns ${unique.length} files; a micro-task owns at most ${AGENT_LIMITS.filesPerTask}. Split it into one task per file or responsibility.`);
      }
      const dependsOn = stringList(record.depends_on);
      if (!dependsOn) return failure(`task ${id} needs depends_on: the ids of its prerequisite tasks, or [] when it has none.`);
      const unknown = dependsOn.find((dependency) => !byId.has(dependency));
      if (unknown) return failure(`task ${id} depends on unknown task ${unknown}; list dependencies before the tasks that need them.`);
      const task: AgentTask = { id, objective, depends_on: [...new Set(dependsOn)], files: unique, status: "planned", attempts: 0 };
      const required = ancestors(task, byId);
      const clash = [...byId.values()].find((other) => !required.has(other.id) && other.files.some((file) => unique.includes(file)));
      if (clash) {
        const shared = clash.files.filter((file) => unique.includes(file)).join(", ");
        return failure(`tasks ${clash.id} and ${id} both touch ${shared} and could run at the same time; add ${clash.id} to the depends_on of ${id}.`);
      }
      byId.set(id, task);
      added.push(task);
      const context = stringField(record, "context")?.trim();
      if (context) contexts.set(id, context);
    }
    if (this.tasks.length + added.length > AGENT_LIMITS.tasks) {
      return failure(`the Todo is limited to ${AGENT_LIMITS.tasks} tasks; plan the next part once these are validated.`);
    }
    for (const [id, context] of contexts) this.briefs.set(id, { context });
    this.progressed = true;
    this.phase = "planning";
    // Each task shows up on its own, as the plan is written.
    for (const task of added) {
      this.tasks.push(task);
      const deps = task.depends_on.length > 0 ? ` (after ${task.depends_on.join(", ")})` : "";
      this.addActivity({ source: "orchestrator", text: `planned ${task.id}: ${task.objective}${deps}` });
    }
    return success(`Planned ${added.map((task) => task.id).join(", ")}. Add any missing task now; when the plan is complete, end your turn: it is locked and the ready tasks start, up to ${this.maxParallel} at once.\n${this.todoState()}`);
  }

  private dispatchWorker(args: unknown): AgentToolResult {
    const record = asRecordOrNull(args) ?? {};
    const taskId = stringField(record, "task_id")?.trim() ?? "";
    const task = this.tasks.find((entry) => entry.id === taskId);
    if (!task) return failure(`unknown task ${taskId || "(none)"}; create it with create_todo first.`);
    if (task.status === "validated") return failure(`task ${task.id} is already validated.`);
    if (this.running.has(task.id)) return failure(`a worker is already running task ${task.id}; wait for its report.`);
    if (task.status === "in_progress") return failure(`task ${task.id} has a report waiting: call validate_task first.`);
    if (task.attempts >= AGENT_LIMITS.attemptsPerTask) return failure(`task ${task.id} already used its ${AGENT_LIMITS.attemptsPerTask} attempts.`);
    const previous = this.briefs.get(task.id);
    const objective = stringField(record, "objective")?.trim();
    const context = stringField(record, "context_summary")?.trim();
    this.briefs.set(task.id, {
      ...(objective ? { objective } : previous?.objective ? { objective: previous.objective } : {}),
      context: context || previous?.context || "",
    });
    if (task.status !== "planned") task.status = "pending";
    this.progressed = true;
    this.schedule();
    this.publish();
    const unmet = this.unmetDependencies(task);
    if (this.planning()) {
      const after = unmet.length > 0 ? `, then starts once ${unmet.join(", ")} are VALIDATED` : "";
      return success(`Task ${task.id} is queued: the plan is locked when your turn ends${after}.`);
    }
    if (this.running.has(task.id)) return success(`Worker started on task ${task.id}. Its report arrives in a later message.`);
    return success(unmet.length > 0
      ? `Task ${task.id} is queued: it starts once ${unmet.join(", ")} are VALIDATED.`
      : `Task ${task.id} is queued: all ${this.maxParallel} worker slots are busy; it starts when one frees up.`);
  }

  private validateTask(args: unknown): AgentToolResult {
    const record = asRecordOrNull(args) ?? {};
    const taskId = stringField(record, "task_id")?.trim() ?? "";
    const task = this.tasks.find((entry) => entry.id === taskId);
    if (!task) return failure(`unknown task ${taskId || "(none)"}.`);
    if (typeof record.approved !== "boolean") return failure("approved must be true or false.");
    if (task.status !== "in_progress" || task.report === undefined || this.running.has(task.id)) {
      return failure(`task ${task.id} has no worker report to validate.`);
    }
    const notes = stringField(record, "notes")?.trim();
    const before = new Set(this.running.keys());
    if (record.approved) {
      task.status = "validated";
      delete task.failure;
      this.activity = this.activity.filter((line) => line.task_id !== task.id);
      this.schedule();
    } else {
      task.status = "failed";
      task.failure = notes || "rejected by the orchestrator";
    }
    this.progressed = true;
    this.publish();
    const started = [...this.running.keys()].filter((id) => !before.has(id));
    const next = this.allValidated()
      ? "Every task is validated: stop here, the summary is written next."
      : task.status === "failed"
        ? task.attempts < AGENT_LIMITS.attemptsPerTask
          ? `Call dispatch_worker for task ${task.id} with what to fix.`
          : `Task ${task.id} used all its attempts.`
        : started.length > 0 ? `Started: ${started.join(", ")}.` : "";
    return success(`Task ${task.id} is ${task.status.toUpperCase()}. ${next}\n${this.todoState()}`);
  }

  /** The compact Todo every orchestrator message ends with. */
  todoState(): string {
    const validated = this.tasks.filter((task) => task.status === "validated").length;
    const lines = this.tasks.map((task) => {
      const unmet = this.unmetDependencies(task);
      const status = task.status === "planned"
        ? "PLANNED (starts once your turn ends)"
        : task.status === "in_progress"
        ? this.running.has(task.id) ? "IN_PROGRESS (worker running)" : "IN_PROGRESS (report awaiting validation)"
        : task.status === "pending" && unmet.length > 0 ? `PENDING (waits for ${unmet.join(", ")})` : task.status.toUpperCase();
      const deps = task.depends_on.length > 0 ? ` (after ${task.depends_on.join(", ")})` : "";
      const attempts = task.attempts > 0 ? ` [attempt ${task.attempts}/${AGENT_LIMITS.attemptsPerTask}]` : "";
      const failure = task.status === "failed" && task.failure ? ` — rejected: ${clip(task.failure, 200)}` : "";
      return `- [${status}] ${task.id}: ${task.objective} {${task.files.join(", ")}}${deps}${attempts}${failure}`;
    });
    return [
      "<todo_state>",
      this.tasks.length === 0
        ? "No Todo yet."
        : `Tasks: ${validated}/${this.tasks.length} validated · workers running: ${this.running.size}/${this.maxParallel} · ${this.planning() ? "planning in progress: nothing starts before your turn ends" : `plan locked (round ${this.planRound})`}`,
      ...lines,
      "</todo_state>",
    ].join("\n");
  }

  // --- Scheduler and workers ---------------------------------------------------------------

  /** Whether the orchestrator's current turn is still writing the plan. */
  private planning(): boolean {
    return this.tasks.some((task) => task.status === "planned");
  }

  /** Lock what the last orchestrator turn planned, then start the ready tasks. */
  private lockPlan(): void {
    const planned = this.tasks.filter((task) => task.status === "planned");
    if (planned.length > 0) {
      for (const task of planned) task.status = "pending";
      this.planRound += 1;
      const ready = this.tasks.filter((task) => task.status === "pending" && this.unmetDependencies(task).length === 0).length;
      this.addActivity({
        source: "orchestrator",
        text: `plan round ${this.planRound}/${AGENT_LIMITS.planRounds} locked: ${planned.length} new tasks, ${this.tasks.length} in total, ${ready} ready`,
      });
    }
    this.schedule();
    this.publish();
  }

  /** Start every PENDING task whose dependencies are VALIDATED, while worker slots are free. */
  private schedule(): void {
    if (this.stopping || this.cancelled || this.planning()) return;
    for (const task of this.tasks) {
      if (this.running.size >= this.maxParallel) return;
      if (task.status === "pending" && this.unmetDependencies(task).length === 0) this.startWorker(task);
    }
  }

  private startWorker(task: AgentTask): void {
    task.status = "in_progress";
    task.attempts += 1;
    delete task.report;
    const worker: RunningWorker = { done: Promise.resolve() };
    this.running.set(task.id, worker);
    this.activity = this.activity.filter((line) => line.task_id !== task.id);
    worker.done = this.runWorker(task, worker).finally(() => {
      this.running.delete(task.id);
      this.schedule();
      this.publish();
      this.wakeUp();
    });
  }

  /** Run one worker in a fresh session and record its report; never rejects. */
  private async runWorker(task: AgentTask, worker: RunningWorker): Promise<void> {
    const brief = this.briefs.get(task.id);
    const objective = brief?.objective ?? task.objective;
    const attempt = task.attempts;
    const history = (event: AgentWorkerEvent) => this.host.workerEvent(task.id, attempt, event);
    const prompt = this.workerPrompt(task, objective, brief?.context ?? "");
    history({ kind: "prompt", text: prompt });
    this.addActivity({ source: "worker", task_id: task.id, text: `started: ${objective}` });
    const touched = new Set(task.files);
    const streamed = new Set<string>();
    const monitor = this.newMonitor();
    const budget = outputBudget(this.window);
    let toolCalls = 0;
    let warned = false;
    let lastCall: string | undefined;
    const callWarnings: number[] = [...AGENT_LIMITS.workerCallWarnings];
    let result: TurnResult;
    try {
      const handle = await this.host.open({
        role: "worker",
        systemMessage: WORKER_PROMPT,
        tools: [],
        onPermission: (request) => this.host.settlePermission(request),
        hooks: {
          onPreToolUse: ({ toolName, toolArgs }) => {
            const call = `${toolName}\0${JSON.stringify(toolArgs ?? null)}`;
            const repeated = call === lastCall && !POLLING_TOOLS.includes(toolName);
            lastCall = call;
            if (toolCalls >= AGENT_LIMITS.workerToolCalls && !EDIT_TOOLS.includes(toolName)) {
              return {
                permissionDecision: "deny",
                permissionDecisionReason: "Tool call limit reached: no more reads or commands. Make your change now with edit or create if it is not made yet, then write your report.",
              };
            }
            if (!repeated) return undefined;
            this.addActivity({ source: "worker", task_id: task.id, text: `repeated ${toolName} call denied` });
            return {
              permissionDecision: "deny",
              permissionDecisionReason: "You just made this exact call: its result is the one above. Use it, or do something else.",
            };
          },
          onPostToolUse: () => {
            const notes: string[] = [];
            const left = AGENT_LIMITS.workerToolCalls - toolCalls;
            if (callWarnings.length > 0 && left <= (callWarnings[0] as number)) {
              while (callWarnings.length > 0 && left <= (callWarnings[0] as number)) callWarnings.shift();
              this.addActivity({ source: "worker", task_id: task.id, text: `${Math.max(0, left)} tool calls left: asked to make its change` });
              notes.push(`${Math.max(0, left)} tool calls left: stop investigating, make your change now, then verify it once and write your report.`);
            }
            if (!warned && monitor.ratio >= AGENT_LIMITS.workerContextWarnRatio) {
              warned = true;
              this.addActivity({ source: "worker", task_id: task.id, text: `context ${Math.round(monitor.ratio * 100)}% full: asked to finish` });
              notes.push(`Your context is ${Math.round(monitor.ratio * 100)}% full: read nothing more, finish the change you are making and write your report now.`);
            }
            return notes.length > 0 ? { additionalContext: notes.join("\n") } : undefined;
          },
        },
      });
      worker.handle = handle;
      worker.monitor = monitor;
      try {
        result = this.stopping ? { text: "", aborted: true, toolCalls: 0 } : await runTurn(handle, prompt, monitor, (type, data) => {
          if (type === "tool.execution_start") {
            toolCalls += 1;
            const name = stringField(data, "toolName") ?? "tool";
            for (const path of toolPaths(data.arguments)) touched.add(path);
            this.addActivity({ source: "worker", task_id: task.id, text: `→ ${describeTool(name, data.arguments)}` });
            const toolCall = providerToolCall(data);
            if (toolCall) history({ kind: "tool_call", tool_call: toolCall });
            if (toolCalls > AGENT_LIMITS.workerToolCalls + AGENT_LIMITS.workerAbortGrace) {
              return { kind: "tools", message: `stopped after ${toolCalls} tool calls (limit ${AGENT_LIMITS.workerToolCalls})` };
            }
          } else if (type === "tool.execution_complete") {
            const update = providerToolCallUpdate(data, WORKER_TOOL_OUTPUT_CHARS);
            if (update) history({ kind: "tool_call_update", tool_call_update: update });
            if (data.success === false) {
              const error = stringField(asRecordOrNull(data.error) ?? {}, "message") ?? "tool failed";
              this.addActivity({ source: "worker", task_id: task.id, text: `✗ ${error}` });
            }
          } else if (type === "assistant.reasoning_delta" || type === "assistant.message_delta") {
            const text = stringField(data, "deltaContent");
            const id = stringField(data, type === "assistant.reasoning_delta" ? "reasoningId" : "messageId");
            if (!text) return;
            if (id) streamed.add(id);
            history({ kind: type === "assistant.reasoning_delta" ? "thinking" : "text", text, ...(id ? { message_id: id } : {}) });
          } else if (type === "assistant.reasoning") {
            const content = stringField(data, "content");
            const id = stringField(data, "reasoningId");
            if (content?.trim() && !(id && streamed.has(id))) history({ kind: "thinking", text: content, ...(id ? { message_id: id } : {}) });
          } else if (type === "assistant.message") {
            const content = stringField(data, "content")?.trim();
            const id = stringField(data, "messageId");
            if (content) {
              this.addActivity({ source: "worker", task_id: task.id, text: content });
              if (!(id && streamed.has(id))) history({ kind: "text", text: content, ...(id ? { message_id: id } : {}) });
            }
          } else if (type === "session.error") {
            history({ kind: "error", message: stringField(data, "message") ?? "the provider reported an error" });
          }
          if (monitor.ratio >= AGENT_LIMITS.workerContextStopRatio) {
            return { kind: "context", message: `stopped with its context ${Math.round(monitor.ratio * 100)}% full` };
          }
          return monitor.outputChars > budget
            ? { kind: "output", message: `stopped after ${monitor.outputChars} characters of reasoning without acting` }
            : undefined;
        });
      } finally {
        worker.handle = undefined;
        await disconnect(handle);
      }
    } catch (error) {
      result = { text: "", error: errorMessage(error), aborted: false, toolCalls: 0 };
    }
    const diff = this.stopping ? "" : await this.host.diff([...touched]).catch(() => "");
    if (this.stopping) {
      // The plan stopped while this worker ran: its task was not attempted to the end.
      task.status = "pending";
      history({ kind: "error", message: "The run stopped before this worker finished." });
      return;
    }
    if (result.error && !result.stopped && isTransientError(result.error)) {
      const retry = this.networkRetries.get(task.id) ?? 0;
      history({ kind: "error", message: `Network error: ${result.error}` });
      if (await this.waitOutNetwork(result.error, retry, { source: "worker", task_id: task.id })) {
        // The network cut the attempt off: it does not count and the task starts again.
        this.networkRetries.set(task.id, retry + 1);
        task.status = "pending";
        task.attempts = Math.max(0, task.attempts - 1);
        return;
      }
      if (this.stopping) {
        task.status = "pending";
        return;
      }
    }
    this.networkRetries.delete(task.id);
    const header = result.stopped && result.stopped.kind !== "cancelled"
      ? `The worker was ${result.stopped.message}.`
      : result.error
        ? `The worker failed: ${result.error}`
        : result.aborted ? "The worker was interrupted." : "";
    if (header) history({ kind: "error", message: header });
    const body = clip(result.text.trim() || "STATUS: blocked\n(the worker wrote no report)", REPORT_CHARS);
    task.report = [header, body, diff ? `DIFF:\n${clip(diff, DIFF_CHARS)}` : "DIFF: (no file change detected)"].filter(Boolean).join("\n\n");
    this.reported.push(task.id);
    this.addActivity({ source: "worker", task_id: task.id, text: "report sent for validation" });
  }

  private workerPrompt(task: AgentTask, objective: string, context: string): string {
    const dependencies = task.depends_on
      .map((id) => this.tasks.find((entry) => entry.id === id))
      .filter((entry): entry is AgentTask => entry?.report !== undefined)
      .map((entry) => `## ${entry.id}: ${entry.objective}\n${entry.report as string}`);
    const sections = [
      `# Your task (${task.id})`,
      objective,
      ...(objective !== task.objective ? [`Task objective in the plan: ${task.objective}`] : []),
      `Files of this task: ${task.files.join(", ")}`,
      ...(task.failure ? ["", "# Why the previous attempt was rejected", task.failure] : []),
      ...(context ? ["", "# Context from the orchestrator", context] : []),
      ...(dependencies.length > 0 ? ["", "# Results of the tasks this one builds on", clip(dependencies.join("\n\n"), DEPENDENCY_CHARS)] : []),
      "",
      "# Overall request, for reference only: do just your task",
      clip(this.request, REQUEST_CHARS),
    ];
    return sections.join("\n");
  }

  /** Stop scheduling, interrupt the running workers and wait until their sessions are closed. */
  private async stopWorkers(): Promise<void> {
    this.stopping = true;
    this.wakeUp();
    this.endNaps();
    const workers = [...this.running.values()];
    const stop: TurnStop = { kind: "cancelled", message: "the run stopped" };
    for (const worker of workers) worker.monitor?.stop?.(stop);
    await abortWithin(workers.flatMap((worker) => (worker.handle ? [worker.handle] : [])));
    await Promise.allSettled(workers.map((worker) => worker.done));
  }

  private wakeUp(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  // --- Summary -----------------------------------------------------------------------------

  private async summarize(incomplete: string | undefined): Promise<void> {
    this.setPhase("summarizing");
    const handle = await this.openRetrying({ source: "orchestrator" }, () => this.host.open({
      role: "summary",
      systemMessage: SUMMARY_PROMPT,
      tools: [],
      availableTools: [],
      onPermission: () => Promise.resolve({ kind: "reject", feedback: "No tool is available while summarizing." }),
      hooks: {},
    }));
    const reports = this.tasks.map((task) => [
      `## ${task.id} [${task.status.toUpperCase()}]: ${task.objective}`,
      task.report ? clip(task.report, REPORT_CHARS) : "(no report)",
    ].join("\n"));
    const prompt = [
      "<user_request>",
      clip(this.request, REQUEST_CHARS),
      "</user_request>",
      ...(incomplete ? [`The run stopped before every task was validated: ${incomplete}.`] : []),
      "<task_reports>",
      ...reports,
      "</task_reports>",
      "Write the final summary now.",
    ].join("\n");
    const streamed = new Set<string>();
    this.current = handle;
    this.monitor = this.newMonitor();
    let result: TurnResult;
    try {
      result = await runTurn(handle, prompt, this.monitor, (type, data) => {
        const messageId = stringField(data, "messageId");
        if (type === "assistant.message_delta") {
          const text = stringField(data, "deltaContent");
          if (!text) return;
          if (messageId) streamed.add(messageId);
          this.summary += text;
          this.host.emitText(text);
          this.publish();
        } else if (type === "assistant.message") {
          const content = stringField(data, "content");
          if (!content || (messageId && streamed.has(messageId))) return;
          this.summary += content;
          this.host.emitText(content);
          this.publish();
        }
        return undefined;
      });
    } finally {
      this.current = undefined;
      await disconnect(handle);
    }
    if (result.error) this.addActivity({ source: "orchestrator", text: `summary: ${result.error}` });
    if (!this.summary.trim()) {
      // A model that answers nothing still leaves the user an account of the run.
      this.summary = this.fallbackSummary(incomplete);
      this.host.emitText(this.summary);
      this.publish();
    }
  }

  private fallbackSummary(incomplete: string | undefined): string {
    const validated = this.tasks.filter((task) => task.status === "validated").length;
    return [
      `${validated}/${this.tasks.length} tasks validated${incomplete ? ` (the run stopped: ${incomplete})` : ""}. The model wrote no summary; the tasks were:`,
      ...this.tasks.map((task) => `- ${task.id} [${task.status.toUpperCase()}] ${task.objective} (${task.files.join(", ")})`),
    ].join("\n");
  }

  // --- State -------------------------------------------------------------------------------

  /** Apply a new worker limit to the running plan: a higher one starts ready tasks now. */
  setMaxParallel(limit: number): void {
    if (limit === this.maxParallel || this.phase === "done" || this.phase === "failed" || this.phase === "cancelled") return;
    this.maxParallel = limit;
    this.addActivity({ source: "orchestrator", text: `max parallel agents set to ${limit}` });
    this.schedule();
    this.publish();
  }

  private end(phase: AgentRunPhase, error?: string): AgentRunOutcome {
    clearTimeout(this.livePublish);
    this.livePublish = undefined;
    this.error = error;
    this.setPhase(phase);
    if (this.tasks.length > 0) this.host.persist(phase === "done" ? undefined : this.state("interrupted"));
    return { cancelled: phase === "cancelled", ...(phase === "failed" && error ? { error } : {}) };
  }

  private setPhase(phase: AgentRunPhase): void {
    this.phase = phase;
    this.publish();
  }

  private addActivity(line: AgentActivityLine): void {
    const text = oneLine(line.text, ACTIVITY_CHARS);
    if (!text) return;
    this.activity.push({ ...line, text });
    if (this.activity.length > ACTIVITY_LINES) this.activity.splice(0, this.activity.length - ACTIVITY_LINES);
    this.publish();
  }

  private newMonitor(): TurnMonitor {
    return new TurnMonitor(this.window, () => this.liveChanged());
  }

  /** Publish live progress at most every LIVE_PUBLISH_MS: reasoning streams in many small chunks. */
  private liveChanged(): void {
    if (this.livePublish !== undefined) return;
    this.livePublish = setTimeout(() => {
      this.livePublish = undefined;
      this.publish();
    }, LIVE_PUBLISH_MS);
    this.livePublish.unref();
  }

  private publish(): void {
    const monitors = [this.monitor, ...[...this.running.values()].map((worker) => worker.monitor)]
      .filter((monitor): monitor is TurnMonitor => monitor?.measured === true);
    const fullest = monitors.reduce<TurnMonitor | undefined>((best, monitor) => (best && best.ratio >= monitor.ratio ? best : monitor), undefined);
    const window = fullest?.limit();
    if (fullest && window) this.host.contextUsage(Math.min(100, Math.round(fullest.ratio * 100)), window);
    this.host.publish(this.snapshot());
    const finished = this.phase === "done" || this.phase === "failed" || this.phase === "cancelled";
    if (this.tasks.length > 0 && !finished) this.host.persist(this.state("running"));
  }

  private state(state: AgentRunState["state"]): AgentRunState {
    return {
      state,
      request: this.request,
      ...(this.context ? { context: this.context } : {}),
      tasks: this.tasks.map((task) => ({ ...task, depends_on: [...task.depends_on], files: [...task.files] })),
      briefs: Object.fromEntries([...this.briefs].map(([id, brief]) => [id, { ...brief }])),
    };
  }
}

/** Every task `task` transitively depends on, through the tasks in `byId`. */
function ancestors(task: AgentTask, byId: Map<string, AgentTask>): Set<string> {
  const seen = new Set<string>();
  const stack = [...task.depends_on];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.depends_on ?? []));
  }
  return seen;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()) : undefined;
}

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/**
 * Send one prompt and wait until the runtime goes idle. `observe` sees every event and returns why
 * the turn must stop, if it must; a turn whose model sends nothing for `stallSeconds` stops too.
 * A stopped turn ends once the runtime acknowledges the abort, or after a short grace if it never does.
 */
function runTurn(
  handle: ProviderSessionHandle,
  prompt: string,
  monitor: TurnMonitor,
  observe: (type: string, data: Record<string, unknown>) => TurnStop | undefined,
): Promise<TurnResult> {
  return new Promise((resolve) => {
    let text = "";
    let error: string | undefined;
    let toolCalls = 0;
    let settled = false;
    let stopped: TurnStop | undefined;
    const result = (aborted: boolean): TurnResult => ({ text, ...(error ? { error } : {}), aborted, toolCalls, ...(stopped ? { stopped } : {}) });
    const settle = (value: TurnResult) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      unsubscribe();
      monitor.end();
      resolve(value);
    };
    const stop = (reason: TurnStop) => {
      if (stopped || settled) return;
      stopped = reason;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise((done) => {
        timer = setTimeout(done, reason.kind === "cancelled" ? 0 : ABORT_GRACE_MS);
      });
      void Promise.race([handle.abort().catch(() => undefined), grace]).then(() => {
        clearTimeout(timer);
        settle(result(true));
      });
    };
    const watchdog = setInterval(() => {
      const silentFor = Date.now() - monitor.lastEventAt;
      if (silentFor >= AGENT_LIMITS.stallSeconds * 1000) {
        stop({ kind: "stall", message: `no answer from the model for ${AGENT_LIMITS.stallSeconds} s` });
      }
    }, 1_000);
    // The watchdog must not keep the process alive on its own.
    watchdog.unref();
    monitor.begin();
    monitor.stop = stop;
    const unsubscribe = handle.on((event) => {
      const data = asRecordOrNull(event.data) ?? {};
      monitor.observe(event.type, data);
      const reason = observe(event.type, data);
      if (reason) stop(reason);
      if (event.type === "assistant.message") {
        const content = withoutThinking(stringField(data, "content") ?? "");
        if (content.trim()) text = content;
      } else if (event.type === "tool.execution_start") {
        toolCalls += 1;
      } else if (event.type === "session.error") {
        error = stringField(data, "message") ?? "the provider reported an error";
      } else if (event.type === "session.idle") {
        settle(result(data.aborted === true || stopped !== undefined));
      }
    });
    handle.send({ prompt }).catch((cause: unknown) => {
      error = errorMessage(cause);
      settle(result(false));
    });
  });
}

/** Abort `handles`, waiting at most ABORT_GRACE_MS for runtimes that never acknowledge it. */
async function abortWithin(handles: ProviderSessionHandle[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborts = Promise.all(handles.map((handle) => handle.abort().catch(() => undefined)));
  await Promise.race([aborts, new Promise((done) => {
    timer = setTimeout(done, ABORT_GRACE_MS);
  })]);
  clearTimeout(timer);
}

async function disconnect(handle: ProviderSessionHandle): Promise<void> {
  try {
    await handle.disconnect();
  } catch {
    // The run is over; a session that does not close cleanly holds nothing it needs.
  }
}

const PATH_KEYS = ["path", "file_path", "filePath", "fileName"] as const;

/** Files a tool call names: the worker's edits are diffed from them. */
function toolPaths(args: unknown): string[] {
  const record = asRecordOrNull(args);
  if (!record) return [];
  return PATH_KEYS.flatMap((key) => {
    const value = record[key];
    return typeof value === "string" && value.trim() ? [value.trim()] : [];
  });
}

function describeTool(name: string, args: unknown): string {
  const record = asRecordOrNull(args) ?? {};
  const detail = ["command", ...PATH_KEYS, "pattern", "query"]
    .map((key) => record[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return detail ? `${name} ${oneLine(detail, 80)}` : name;
}

/** The worktree changes of `paths`, with new files listed; empty outside Git. */
export async function gitDiff(cwd: string, paths: string[]): Promise<string> {
  if (paths.length === 0) return "";
  const [diff, untracked] = await Promise.all([
    git(cwd, ["diff", "--no-color", "HEAD", "--", ...paths]),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ...paths]),
  ]);
  const created = untracked.trim() ? `New files:\n${untracked.trim()}` : "";
  return [diff.trim(), created].filter(Boolean).join("\n\n");
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

function success(text: string): AgentToolResult {
  return { textResultForLlm: text, resultType: "success" };
}

function failure(text: string): AgentToolResult {
  return { textResultForLlm: `Error: ${text}`, resultType: "failure" };
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n[...]` : text;
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Reply text without the reasoning some local models leave inline. */
function withoutThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
}

/**
 * The JSON actions of a text-protocol reply: undefined when it holds none, a message when the
 * JSON it holds is not a valid action list.
 */
function parseActions(text: string): Record<string, unknown>[] | string | undefined {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1] ?? "");
  const start = text.search(/[[{]/);
  const candidates = fenced.length > 0 ? fenced : start >= 0 ? [text.slice(start, Math.max(text.lastIndexOf("}"), text.lastIndexOf("]")) + 1)] : [];
  if (!candidates.some((candidate) => candidate.includes("\"action\""))) return undefined;
  const actions: Record<string, unknown>[] = [];
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      if (candidate.includes("\"action\"")) return "the JSON block is not valid JSON; send it again.";
      continue;
    }
    const record = asRecordOrNull(value);
    const list = Array.isArray(value) ? value : Array.isArray(record?.actions) ? record.actions : [value];
    for (const entry of list) {
      const action = asRecordOrNull(entry);
      const name = action ? stringField(action, "action") : undefined;
      if (!action || !name || !TEXT_ACTIONS.includes(name)) {
        return `each action needs "action": one of ${TEXT_ACTIONS.join(", ")}.`;
      }
      actions.push(action);
    }
  }
  return actions.length > 0 ? actions : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
