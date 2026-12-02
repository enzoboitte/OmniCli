import { execFile } from "node:child_process";
import type { AgentActivityLine, AgentRunPhase, AgentRunSnapshot, AgentTask, AgentWorkerEvent } from "../types.js";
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
  tasks: 40,
  /** Files one micro-task may own. */
  filesPerTask: 2,
  attemptsPerTask: 3,
  /** Tool calls of one worker; later calls are denied, then the worker is stopped. */
  workerToolCalls: 40,
  workerAbortGrace: 5,
} as const;

const ORCHESTRATOR_TOOLS = ["view", "grep", "glob", "create_todo", "dispatch_worker", "validate_task"] as const;
const PLANNING_TOOLS: readonly string[] = ["create_todo", "dispatch_worker", "validate_task"];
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
  /** How many workers may run at once, read when the run starts. */
  maxParallel(): Promise<number>;
}

export interface AgentRunOutcome {
  cancelled: boolean;
  error?: string;
}

interface TurnResult {
  text: string;
  error?: string;
  aborted: boolean;
}

/** The orchestrator's instructions for a task's next worker. */
interface Brief {
  objective?: string;
  context: string;
}

interface RunningWorker {
  handle?: ProviderSessionHandle;
  done: Promise<void>;
}

function orchestratorPrompt(maxParallel: number): string {
  return [
    "You are the orchestrator of a team of coding workers. You never write code, edit files or run commands yourself.",
    "Your tools: view, grep and glob to inspect the project (read-only), and create_todo, dispatch_worker and validate_task to plan and drive the work.",
    "",
    "Planning rules (mandatory):",
    "- Split the request into many micro-tasks. One task = one file or one unit responsibility: one type or model, one function or route, the unit tests of one module, one UI update, one configuration change.",
    `- Never create catch-all tasks such as "implement feature X", "build the app" or "write all the tests". A task that would touch more than ${AGENT_LIMITS.filesPerTask} files, or needs more than a few sentences to describe, must be split.`,
    "- Each task lists in files the files it creates or edits, and in depends_on the ids of the tasks it needs (an empty list when it needs none).",
    "- Two tasks that touch the same file must never run at the same time: the later one must depend on the earlier one.",
    "- Keep the graph wide: independent tasks get no dependency between them, so they run in parallel.",
    "",
    "Cycle:",
    "1. Inspect the project only as much as planning needs, then call create_todo.",
    `2. Every PENDING task whose dependencies are all VALIDATED starts automatically in a fresh worker with full tools, up to ${maxParallel} at once. Reports arrive in your next messages, sometimes several at once.`,
    "3. For each report, check the evidence (diff, test output); inspect files read-only when unsure. Call validate_task with approved=true only when the task is done and verified: this immediately starts the tasks waiting on it. Otherwise call it with approved=false and what is wrong, then dispatch_worker on that task with corrective instructions.",
    "4. Repeat until every task is VALIDATED. The final summary is written for you afterwards.",
    "If the request needs no change to the project (a question), answer it directly without creating a Todo.",
    "The <todo_state> block at the end of each message is the authoritative state of the plan.",
  ].join("\n");
}

const WORKER_PROMPT = [
  "You are a worker: you complete exactly one micro-task of a larger plan, with full tools (read, edit, shell).",
  "Other workers run other tasks at the same time: edit only the files of your task, and do not revert changes you did not make.",
  "Do not ask the user questions. Verify your work (build, tests or lint when they apply) before finishing.",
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
  private maxParallel = 1;

  constructor(
    private readonly host: AgentRunHost,
    private readonly request: string,
    private readonly context?: string,
  ) {}

  snapshot(): AgentRunSnapshot {
    return {
      phase: this.phase,
      tasks: this.tasks.map((task) => ({ ...task, depends_on: [...task.depends_on], files: [...task.files] })),
      active_task_ids: [...this.running.keys()],
      max_parallel: this.maxParallel,
      activity: this.activity.map((line) => ({ ...line })),
      ...(this.summary ? { summary: this.summary } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.wakeUp();
    const handles = [this.current, ...[...this.running.values()].map((worker) => worker.handle)]
      .filter((handle): handle is ProviderSessionHandle => handle !== undefined);
    await Promise.all(handles.map((handle) => handle.abort()));
  }

  async run(): Promise<AgentRunOutcome> {
    let incomplete: string | undefined;
    try {
      this.maxParallel = await this.host.maxParallel();
      this.publish();
      if (this.cancelled) return this.end("cancelled");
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
    const handle = await this.host.open({
      role: "orchestrator",
      systemMessage: orchestratorPrompt(this.maxParallel),
      tools: this.orchestratorTools(),
      availableTools: [...ORCHESTRATOR_TOOLS],
      onPermission: (request) => (stringField(request, "kind") === "read"
        ? this.host.settlePermission(request)
        : Promise.resolve({ kind: "reject", feedback: "The orchestrator is read-only: plan a task for this." })),
      hooks: {
        onPreToolUse: ({ toolName }) => ((ORCHESTRATOR_TOOLS as readonly string[]).includes(toolName)
          ? undefined
          : { permissionDecision: "deny", permissionDecisionReason: "The orchestrator is read-only: plan a task for this." }),
        onPostToolUse: () => ({ additionalContext: this.todoState() }),
      },
    });
    try {
      let message = this.firstMessage();
      let idleTurns = 0;
      for (let turn = 1; turn <= AGENT_LIMITS.orchestratorTurns; turn += 1) {
        this.progressed = false;
        this.setPhase(this.tasks.length === 0 ? "planning" : "validating");
        const result = await this.orchestratorTurn(handle, `${message}\n\n${this.todoState()}`);
        if (this.cancelled) return undefined;
        if (result.error) throw new Error(`orchestrator: ${result.error}`);
        if (this.allValidated()) return undefined;
        if (this.tasks.length === 0 && !this.progressed && result.text.trim()) {
          // A question: the orchestrator answered it without planning.
          this.summary = result.text.trim();
          this.host.emitText(this.summary);
          return undefined;
        }
        const stuck = this.tasks.find((task) => task.status === "failed" && task.attempts >= AGENT_LIMITS.attemptsPerTask);
        if (stuck) return `task ${stuck.id} failed ${stuck.attempts} times`;
        if (this.running.size > 0 || this.reported.length > 0) {
          idleTurns = 0;
          message = await this.nextReports();
          if (this.cancelled) return undefined;
          continue;
        }
        idleTurns = this.progressed ? 0 : idleTurns + 1;
        if (idleTurns >= AGENT_LIMITS.idleTurns) return `the orchestrator made no progress for ${idleTurns} turns`;
        message = this.nudge();
      }
      return `the orchestrator reached its limit of ${AGENT_LIMITS.orchestratorTurns} turns`;
    } finally {
      await this.stopWorkers();
      await disconnect(handle);
    }
  }

  private async orchestratorTurn(handle: ProviderSessionHandle, prompt: string): Promise<TurnResult> {
    let toolCalls = 0;
    this.current = handle;
    try {
      return await runTurn(handle, prompt, (type, data) => {
        if (type === "assistant.message") {
          const content = stringField(data, "content")?.trim();
          if (content) this.addActivity({ source: "orchestrator", text: content });
        } else if (type === "tool.execution_start") {
          toolCalls += 1;
          const name = stringField(data, "toolName") ?? "tool";
          if (!PLANNING_TOOLS.includes(name)) {
            this.addActivity({ source: "orchestrator", text: `→ ${describeTool(name, data.arguments)}` });
          }
          if (toolCalls > AGENT_LIMITS.orchestratorToolCalls) void handle.abort();
        }
      });
    } finally {
      this.current = undefined;
    }
  }

  private firstMessage(): string {
    return [
      this.context ?? "",
      "<user_request>",
      this.request,
      "</user_request>",
      "Plan this request with create_todo as micro-tasks with their files and dependencies. If it is only a question, answer it directly.",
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
    const reports = ids.flatMap((id) => {
      const task = this.tasks.find((entry) => entry.id === id);
      return task?.report === undefined ? [] : [
        `<worker_report task="${task.id}" attempt="${task.attempts}">`,
        task.report,
        "</worker_report>",
      ];
    });
    return [
      ...reports,
      `Check this evidence (inspect files read-only if needed), then call validate_task for ${ids.join(", ")}.`,
    ].join("\n");
  }

  private nudge(): string {
    if (this.tasks.length === 0) return "You have not created the Todo yet. Call create_todo now, or answer directly if the request needs no change.";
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
        description: `Create the Todo of micro-tasks (or add tasks to it). One task = one file or one unit responsibility, owning at most ${AGENT_LIMITS.filesPerTask} files. Ready tasks start automatically.`,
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
    ];
  }

  private createTodo(args: unknown): AgentToolResult {
    const entries = asRecordOrNull(args)?.tasks;
    if (!Array.isArray(entries) || entries.length === 0) return failure("tasks must be a non-empty array.");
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
      const task: AgentTask = { id, objective, depends_on: [...new Set(dependsOn)], files: unique, status: "pending", attempts: 0 };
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
    this.tasks.push(...added);
    for (const [id, context] of contexts) this.briefs.set(id, { context });
    this.progressed = true;
    this.schedule();
    this.publish();
    return success(`Todo updated. Ready tasks are starting, up to ${this.maxParallel} at once; their reports arrive as they finish.\n${this.todoState()}`);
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
    task.status = "pending";
    this.progressed = true;
    this.schedule();
    this.publish();
    if (this.running.has(task.id)) return success(`Worker started on task ${task.id}. Its report arrives in a later message.`);
    const unmet = this.unmetDependencies(task);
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
      const status = task.status === "in_progress"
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
        : `Tasks: ${validated}/${this.tasks.length} validated · workers running: ${this.running.size}/${this.maxParallel}`,
      ...lines,
      "</todo_state>",
    ].join("\n");
  }

  // --- Scheduler and workers ---------------------------------------------------------------

  /** Start every PENDING task whose dependencies are VALIDATED, while worker slots are free. */
  private schedule(): void {
    if (this.stopping || this.cancelled) return;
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
    let toolCalls = 0;
    let stopped = false;
    let result: TurnResult;
    try {
      const handle = await this.host.open({
        role: "worker",
        systemMessage: WORKER_PROMPT,
        tools: [],
        onPermission: (request) => this.host.settlePermission(request),
        hooks: {
          onPreToolUse: () => (toolCalls >= AGENT_LIMITS.workerToolCalls
            ? { permissionDecision: "deny", permissionDecisionReason: "Tool call limit reached: stop now and write your report." }
            : undefined),
        },
      });
      worker.handle = handle;
      try {
        result = this.stopping ? { text: "", aborted: true } : await runTurn(handle, prompt, (type, data) => {
          if (type === "tool.execution_start") {
            toolCalls += 1;
            const name = stringField(data, "toolName") ?? "tool";
            for (const path of toolPaths(data.arguments)) touched.add(path);
            this.addActivity({ source: "worker", task_id: task.id, text: `→ ${describeTool(name, data.arguments)}` });
            const toolCall = providerToolCall(data);
            if (toolCall) history({ kind: "tool_call", tool_call: toolCall });
            if (toolCalls > AGENT_LIMITS.workerToolCalls + AGENT_LIMITS.workerAbortGrace && !stopped) {
              stopped = true;
              void handle.abort();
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
        });
      } finally {
        worker.handle = undefined;
        await disconnect(handle);
      }
    } catch (error) {
      result = { text: "", error: errorMessage(error), aborted: false };
    }
    const diff = this.stopping ? "" : await this.host.diff([...touched]).catch(() => "");
    if (this.stopping) {
      // The plan stopped while this worker ran: its task was not attempted to the end.
      task.status = "pending";
      history({ kind: "error", message: "The run stopped before this worker finished." });
      return;
    }
    const header = stopped
      ? `The worker was stopped after ${toolCalls} tool calls (limit ${AGENT_LIMITS.workerToolCalls}).`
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
    const workers = [...this.running.values()];
    await Promise.all(workers.map((worker) => worker.handle?.abort().catch(() => undefined)));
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
    const handle = await this.host.open({
      role: "summary",
      systemMessage: SUMMARY_PROMPT,
      tools: [],
      availableTools: [],
      onPermission: () => Promise.resolve({ kind: "reject", feedback: "No tool is available while summarizing." }),
      hooks: {},
    });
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
    let result: TurnResult;
    try {
      result = await runTurn(handle, prompt, (type, data) => {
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
      });
    } finally {
      this.current = undefined;
      await disconnect(handle);
    }
    if (result.error) throw new Error(`summary: ${result.error}`);
  }

  // --- State -------------------------------------------------------------------------------

  private end(phase: AgentRunPhase, error?: string): AgentRunOutcome {
    this.error = error;
    this.setPhase(phase);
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

  private publish(): void {
    this.host.publish(this.snapshot());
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

/** Send one prompt and wait until the runtime goes idle. */
function runTurn(
  handle: ProviderSessionHandle,
  prompt: string,
  observe: (type: string, data: Record<string, unknown>) => void,
): Promise<TurnResult> {
  return new Promise((resolve) => {
    let text = "";
    let error: string | undefined;
    let settled = false;
    const settle = (value: TurnResult) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve(value);
    };
    const unsubscribe = handle.on((event) => {
      const data = asRecordOrNull(event.data) ?? {};
      observe(event.type, data);
      if (event.type === "assistant.message") {
        const content = stringField(data, "content");
        if (content?.trim()) text = content;
      } else if (event.type === "session.error") {
        error = stringField(data, "message") ?? "the provider reported an error";
      } else if (event.type === "session.idle") {
        settle({ text, ...(error ? { error } : {}), aborted: data.aborted === true });
      }
    });
    handle.send({ prompt }).catch((cause: unknown) => settle({ text, error: errorMessage(cause), aborted: false }));
  });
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

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
