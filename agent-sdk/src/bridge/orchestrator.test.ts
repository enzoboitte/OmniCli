import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentRunSnapshot, AgentWorkerEvent } from "../types.js";
import { readMaxParallelAgents } from "./agent_settings.js";
import { clearAgentRun, loadAgentRun, saveAgentRun } from "./agent_run_store.js";
import { AgentRun, type AgentRunHost, type AgentRunState, type AgentSessionSpec, type AgentToolResult } from "./orchestrator.js";

interface FakeAgentSession {
  spec: AgentSessionSpec;
  sent: string[];
  emit: (event: { type: string; data?: unknown }) => void;
}

function fakeHost(maxParallel: number, options: { window?: number; hangingAbort?: boolean } = {}) {
  const sessions: FakeAgentSession[] = [];
  const contextUsage: { percent: number; window: number }[] = [];
  const snapshots: AgentRunSnapshot[] = [];
  const history: { taskId: string; attempt: number; event: AgentWorkerEvent }[] = [];
  const emitted: string[] = [];
  const persisted: (AgentRunState | undefined)[] = [];
  const host: AgentRunHost = {
    open: async (spec) => {
      let handler: (event: { type: string; data?: unknown }) => void = () => {};
      const session: FakeAgentSession = { spec, sent: [], emit: (event) => handler(event) };
      sessions.push(session);
      return {
        on: (next) => {
          handler = next;
          return () => {};
        },
        send: async ({ prompt }) => session.sent.push(prompt),
        abort: async () => {
          if (options.hangingAbort) await new Promise(() => {});
          handler({ type: "session.idle", data: { aborted: true } });
        },
        setModel: async () => {},
        disconnect: async () => {},
      };
    },
    settlePermission: async () => ({ kind: "approve-once" }),
    publish: (snapshot) => snapshots.push(snapshot),
    workerEvent: (taskId, attempt, event) => history.push({ taskId, attempt, event }),
    emitText: (text) => emitted.push(text),
    diff: async (paths) => paths.map((file) => `+++ b/${file}`).join("\n"),
    maxParallel: async () => maxParallel,
    contextWindow: async () => options.window,
    contextUsage: (percent, window) => contextUsage.push({ percent, window }),
    persist: (state) => persisted.push(state),
  };
  return { host, sessions, snapshots, history, emitted, persisted, contextUsage };
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function callTool(session: FakeAgentSession, name: string, args: unknown): Promise<AgentToolResult> {
  const tool = session.spec.tools.find((entry) => entry.name === name);
  assert.ok(tool, `${name} is defined`);
  return tool.handler(args);
}

/** The task each open worker session was started on. */
function workerTasks(sessions: FakeAgentSession[]): string[] {
  return sessions
    .filter((session) => session.spec.role === "worker")
    .map((session) => /# Your task \((\w+)\)/.exec(session.sent[0] ?? "")?.[1] ?? "?");
}

function workerFor(sessions: FakeAgentSession[], taskId: string): FakeAgentSession {
  const worker = sessions.find((session) => session.spec.role === "worker" && session.sent[0]?.includes(`# Your task (${taskId})`));
  assert.ok(worker, `a worker runs ${taskId}`);
  return worker;
}

function finish(worker: FakeAgentSession): void {
  worker.emit({ type: "assistant.message", data: { content: "STATUS: done" } });
  worker.emit({ type: "session.idle", data: {} });
}

async function startRun(maxParallel: number) {
  const fake = fakeHost(maxParallel);
  const run = new AgentRun(fake.host, "Build the tasks CLI");
  const outcome = run.run();
  await waitFor(() => fake.sessions.length === 1, "the orchestrator");
  return { ...fake, run, outcome, orchestrator: fake.sessions[0] as FakeAgentSession };
}

test("the scheduler runs ready tasks in parallel up to the limit and starts dependents once they are validated", async () => {
  const { sessions, snapshots, run, outcome, orchestrator } = await startRun(2);
  const created = await callTool(orchestrator, "create_todo", { tasks: [
    { id: "a", objective: "Task model", files: ["src/task.js"], depends_on: [] },
    { id: "b", objective: "Storage", files: ["src/store.js"], depends_on: [] },
    { id: "c", objective: "Formatter", files: ["src/format.js"], depends_on: [] },
    { id: "d", objective: "CLI entry", files: ["src/cli.js"], depends_on: ["a", "b"] },
  ] });
  assert.equal(created.resultType, "success");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(workerTasks(sessions), [], "no worker starts while the orchestrator is still planning");
  assert.deepEqual(snapshots.at(-1)?.tasks.map((task) => task.status), ["planned", "planned", "planned", "planned"]);
  assert.equal(snapshots.at(-1)?.plan_round, 0);
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 2, "two workers");
  assert.deepEqual(workerTasks(sessions), ["a", "b"], "no more workers than the limit");
  assert.deepEqual(snapshots.at(-1)?.active_task_ids, ["a", "b"]);
  assert.equal(snapshots.at(-1)?.max_parallel, 2);
  assert.equal(snapshots.at(-1)?.plan_round, 1);
  assert.ok(snapshots.at(-1)?.activity.some((line) => /plan round 1\/\d+ locked: 4 new tasks/.test(line.text)), "the lock is traced");

  finish(workerFor(sessions, "a"));
  await waitFor(() => workerTasks(sessions).includes("c"), "c in the freed slot");
  assert.ok(!workerTasks(sessions).includes("d"), "d waits until a and b are validated");
  await waitFor(() => orchestrator.sent.length === 2, "the report of a");
  assert.match(orchestrator.sent[1] as string, /<worker_report task="a"[\s\S]*\+\+\+ b\/src\/task\.js/, "the report carries the task's diff");
  assert.match((await callTool(orchestrator, "validate_task", { task_id: "a", approved: true })).textResultForLlm, /VALIDATED/);
  assert.ok(!workerTasks(sessions).includes("d"), "d still waits for b");

  finish(workerFor(sessions, "b"));
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => orchestrator.sent.length === 3, "the report of b");
  assert.match((await callTool(orchestrator, "validate_task", { task_id: "b", approved: true })).textResultForLlm, /Started: d/);
  assert.deepEqual([...(snapshots.at(-1)?.active_task_ids ?? [])].sort(), ["c", "d"]);
  assert.match(workerFor(sessions, "d").sent[0] as string, /Results of the tasks this one builds on[\s\S]*## a: Task model[\s\S]*## b: Storage/, "dependency reports are injected");

  await run.cancel();
  assert.deepEqual((await outcome).cancelled, true);
  assert.deepEqual(snapshots.at(-1)?.active_task_ids, [], "cancelling stops every worker");
});

test("the plan shows up task by task while it is written and only starts once the orchestrator's turn ends", async () => {
  const { sessions, snapshots, run, outcome, orchestrator } = await startRun(3);
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] }] });
  assert.deepEqual(snapshots.at(-1)?.tasks.map((task) => [task.id, task.status]), [["a", "planned"]], "a is shown as soon as it is planned");
  assert.equal(snapshots.at(-1)?.phase, "planning");
  const second = await callTool(orchestrator, "create_todo", { tasks: [{ id: "b", objective: "Store", files: ["src/b.js"], depends_on: ["a"] }] });
  assert.match(second.textResultForLlm, /planning in progress[\s\S]*\[PLANNED \(starts once your turn ends\)\] b/);
  assert.deepEqual(snapshots.at(-1)?.tasks.map((task) => [task.id, task.status]), [["a", "planned"], ["b", "planned"]]);
  assert.match((await callTool(orchestrator, "dispatch_worker", { task_id: "a", objective: "Model with ids" })).textResultForLlm, /locked when your turn ends\./);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(workerTasks(sessions), [], "nothing starts before the plan is locked");

  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the ready task");
  assert.deepEqual(workerTasks(sessions), ["a"], "b still waits for a");
  assert.match(workerFor(sessions, "a").sent[0] as string, /Model with ids/, "a brief refined while planning is kept");
  assert.deepEqual(snapshots.at(-1)?.tasks.map((task) => task.status), ["in_progress", "pending"]);
  await run.cancel();
  await outcome;
});

test("each worker attempt streams its own history: brief, reasoning, messages and tool calls with results", async () => {
  const { sessions, history, run, outcome, orchestrator } = await startRun(1);
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Task model", files: ["src/task.js"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the worker");
  const worker = workerFor(sessions, "a");
  worker.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "Need a " } });
  worker.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "model." } });
  worker.emit({ type: "assistant.reasoning", data: { reasoningId: "r1", content: "Need a model." } });
  worker.emit({ type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "npm test" } } });
  worker.emit({ type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "1 passing" } } });
  worker.emit({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "STATUS: done" } });
  worker.emit({ type: "assistant.message", data: { messageId: "m1", content: "STATUS: done" } });

  const events = history.filter((entry) => entry.taskId === "a" && entry.attempt === 1).map((entry) => entry.event);
  assert.equal(events.length, history.length, "every step belongs to task a, attempt 1");
  assert.equal(events[0]?.kind, "prompt");
  assert.match(events[0]?.kind === "prompt" ? events[0].text : "", /# Your task \(a\)/, "the history starts with the worker's brief");
  const thinking = events.flatMap((event) => (event.kind === "thinking" ? [event.text] : [])).join("");
  assert.equal(thinking, "Need a model.", "a streamed reasoning is not repeated by its final event");
  const text = events.flatMap((event) => (event.kind === "text" ? [event.text] : [])).join("");
  assert.equal(text, "STATUS: done", "a streamed message is not repeated by its final event");
  const call = events.find((event) => event.kind === "tool_call");
  assert.equal(call?.kind === "tool_call" ? call.tool_call.kind : undefined, "execute");
  const update = events.find((event) => event.kind === "tool_call_update");
  assert.equal(update?.kind === "tool_call_update" ? update.tool_call_update.tool_call_id : undefined, "c1");
  assert.equal(update?.kind === "tool_call_update" ? update.tool_call_update.fields.raw_output : undefined, "1 passing");

  await run.cancel();
  await outcome;
});

test("create_todo rejects catch-all tasks and parallel tasks sharing a file", async () => {
  const { sessions, run, outcome, orchestrator } = await startRun(3);
  const tooWide = await callTool(orchestrator, "create_todo", { tasks: [
    { id: "t1", objective: "Implement the whole feature", files: ["src/a.js", "src/b.js", "src/c.js"], depends_on: [] },
  ] });
  assert.equal(tooWide.resultType, "failure");
  assert.match(tooWide.textResultForLlm, /at most 2/);
  const noDependencies = await callTool(orchestrator, "create_todo", { tasks: [{ id: "t1", objective: "Model", files: ["src/a.js"] }] });
  assert.match(noDependencies.textResultForLlm, /needs depends_on/);
  const clash = await callTool(orchestrator, "create_todo", { tasks: [
    { id: "t1", objective: "Model", files: ["src/a.js"], depends_on: [] },
    { id: "t2", objective: "Helper", files: ["src/b.js"], depends_on: [] },
    { id: "t3", objective: "Model tests", files: ["./src/a.js"], depends_on: ["t2"] },
  ] });
  assert.equal(clash.resultType, "failure");
  assert.match(clash.textResultForLlm, /t1 and t3 both touch src\/a\.js[\s\S]*add t1 to the depends_on of t3/);
  assert.equal(workerTasks(sessions).length, 0, "a rejected Todo starts nothing");
  const chained = await callTool(orchestrator, "create_todo", { tasks: [
    { id: "t1", objective: "Model", files: ["src/a.js"], depends_on: [] },
    { id: "t2", objective: "Helper", files: ["src/b.js"], depends_on: ["t1"] },
    { id: "t3", objective: "Model tests", files: ["src/a.js"], depends_on: ["t2"] },
  ] });
  assert.equal(chained.resultType, "success", "a transitive dependency orders tasks sharing a file");
  await run.cancel();
  await outcome;
});

test("the worker count comes from the saved setting, falling back to the default", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omnicli-agent-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, ".claude"));
  const settings = path.join(directory, ".claude", "settings.json");
  await fs.writeFile(settings, JSON.stringify({ agentMode: { maxParallelAgents: 5 } }));
  assert.equal(await readMaxParallelAgents(directory), 5);
  await fs.writeFile(settings, JSON.stringify({ agentMode: { maxParallelAgents: 99 } }));
  assert.equal(await readMaxParallelAgents(directory), 3);
});

test("raising the worker limit during a run starts the waiting ready tasks at once", async () => {
  const { sessions, snapshots, run, outcome, orchestrator } = await startRun(1);
  await callTool(orchestrator, "create_todo", { tasks: [
    { id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] },
    { id: "b", objective: "Store", files: ["src/b.js"], depends_on: [] },
    { id: "c", objective: "Format", files: ["src/c.js"], depends_on: [] },
  ] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "one worker");
  run.setMaxParallel(3);
  await waitFor(() => workerTasks(sessions).length === 3, "the other ready tasks");
  assert.deepEqual([...workerTasks(sessions)].sort(), ["a", "b", "c"], "no worker had to finish first");
  assert.equal(snapshots.at(-1)?.max_parallel, 3);
  run.setMaxParallel(1);
  assert.equal(workerTasks(sessions).length, 3, "a lower limit stops no running worker");
  await run.cancel();
  await outcome;
});

test("an interrupted run resumes its saved plan: validated work stays, cut-off tasks start again", async () => {
  const first = await startRun(2);
  await callTool(first.orchestrator, "create_todo", { tasks: [
    { id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] },
    { id: "b", objective: "Store", files: ["src/b.js"], depends_on: [] },
    { id: "c", objective: "CLI", files: ["src/c.js"], depends_on: ["a", "b"] },
  ] });
  first.orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(first.sessions).length === 2, "two workers");
  finish(workerFor(first.sessions, "a"));
  await waitFor(() => first.orchestrator.sent.length === 2, "the report of a");
  await callTool(first.orchestrator, "validate_task", { task_id: "a", approved: true });
  // The process dies here, while b runs: its last saved state is all that is left.
  const crashed = first.persisted.at(-1);
  assert.equal(crashed?.state, "running");
  assert.deepEqual(crashed?.tasks.map((task) => [task.id, task.status]), [["a", "validated"], ["b", "in_progress"], ["c", "pending"]]);

  const fake = fakeHost(2);
  const run = new AgentRun(fake.host, crashed?.request ?? "", crashed?.context, crashed);
  const outcome = run.run();
  await waitFor(() => workerTasks(fake.sessions).length === 1, "the cut-off task");
  assert.deepEqual(workerTasks(fake.sessions), ["b"], "validated a is not redone and c still waits for b");
  const restarted = fake.snapshots.at(-1)?.tasks.find((task) => task.id === "b");
  assert.equal(restarted?.attempts, 1, "the cut-off attempt is not counted");
  const orchestrator = fake.sessions.find((session) => session.spec.role === "orchestrator");
  const resumed = orchestrator?.sent[0] ?? "";
  assert.match(resumed, /Build the tasks CLI[\s\S]*now resumes/, "the fresh orchestrator gets the request and is told it resumes");
  assert.match(resumed, /- \[VALIDATED\] a: Model/, "and the saved plan, not a new Todo");

  await run.cancel();
  assert.equal((await outcome).cancelled, true);
  const stopped = fake.persisted.at(-1);
  assert.equal(stopped?.state, "interrupted", "a stopped run stays saved to resume later");
  assert.equal(stopped?.tasks.find((task) => task.id === "b")?.status, "pending");
});

test("a completed run clears its saved state; the store keeps one run per project", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omnicli-runs-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const task = { id: "a", objective: "Model", depends_on: [], files: ["src/a.js"], status: "validated" as const, attempts: 1, report: "STATUS: done" };
  const saved = { version: 1 as const, cwd: "/work/app", session_id: "s1", request: "Build it", state: "running" as const, saved_at: 1, tasks: [task], briefs: { a: { context: "use ESM" } } };
  void saveAgentRun({ ...saved, request: "older" });
  await saveAgentRun(saved);
  assert.deepEqual(await loadAgentRun("/work/app"), saved, "the latest save wins");
  assert.equal(await loadAgentRun("/work/other"), undefined, "another project has its own run");
  await clearAgentRun("/work/app");
  assert.equal(await loadAgentRun("/work/app"), undefined);

  const { sessions, persisted, outcome, orchestrator } = await startRun(1);
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the worker");
  finish(workerFor(sessions, "a"));
  await waitFor(() => orchestrator.sent.length === 2, "the report");
  await callTool(orchestrator, "validate_task", { task_id: "a", approved: true });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.some((session) => session.spec.role === "summary"), "the summary");
  reply(sessions.find((session) => session.spec.role === "summary") as FakeAgentSession, "Done.");
  assert.equal((await outcome).error, undefined);
  assert.equal(persisted.at(-1), undefined, "a finished run leaves nothing to resume");
});

function reply(session: FakeAgentSession, content: string): void {
  session.emit({ type: "assistant.message", data: { content } });
  session.emit({ type: "session.idle", data: {} });
}

test("an orchestrator whose tool calls come back empty continues with JSON actions in a fresh session", async () => {
  const { sessions, snapshots, outcome, orchestrator } = await startRun(1);
  orchestrator.emit({ type: "session.error", data: { message: "No response was returned" } });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length === 2, "a fresh orchestrator session");
  const text = sessions[1] as FakeAgentSession;
  assert.equal(text.spec.role, "orchestrator");
  assert.deepEqual(text.spec.tools, [], "the fresh session sends no tool for the server to drop");
  assert.deepEqual(text.spec.availableTools, []);
  assert.match(text.sent[0] as string, /<user_request>\nBuild the tasks CLI/);

  reply(text, "```json\n{\"action\": \"create_todo\", \"tasks\": [\n```");
  await waitFor(() => text.sent.length === 2, "the action error");
  assert.match(text.sent[1] as string, /^Action error: the JSON block is not valid JSON/);
  assert.equal(workerTasks(sessions).length, 0);

  reply(text, "<think>plan</think>```json\n{\"action\": \"create_todo\", \"tasks\": [{\"id\": \"a\", \"objective\": \"Task model\", \"files\": [\"src/task.js\"], \"depends_on\": []}]}\n```");
  await waitFor(() => workerTasks(sessions).length === 1, "the worker of a");
  finish(workerFor(sessions, "a"));
  await waitFor(() => text.sent.length === 3, "the report of a");
  assert.match(text.sent[2] as string, /^create_todo: Planned a\.[\s\S]*<worker_report task="a"/, "action results lead the next message");

  reply(text, "{\"action\": \"validate_task\", \"task_id\": \"a\", \"approved\": true}");
  await waitFor(() => sessions.some((session) => session.spec.role === "summary"), "the summary");
  const summary = sessions.find((session) => session.spec.role === "summary") as FakeAgentSession;
  summary.emit({ type: "session.error", data: { message: "No response was returned" } });
  summary.emit({ type: "session.idle", data: {} });
  assert.deepEqual(await outcome, { cancelled: false });
  assert.equal(snapshots.at(-1)?.phase, "done");
  assert.match(snapshots.at(-1)?.summary ?? "", /1\/1 tasks validated[\s\S]*- a \[VALIDATED\] Task model/, "a silent summary falls back to the task list");
});

test("the orchestrator continues in a fresh session once its context nears the window", async () => {
  const { sessions, outcome, run, orchestrator } = await startRun(1);
  orchestrator.emit({ type: "session.usage_info", data: { currentTokens: 80_000, tokenLimit: 100_000 } });
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Task model", files: ["src/task.js"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the worker");
  finish(workerFor(sessions, "a"));
  await waitFor(() => sessions.filter((session) => session.spec.role === "orchestrator").length === 2, "the fresh session");
  const fresh = sessions.filter((session) => session.spec.role === "orchestrator")[1] as FakeAgentSession;
  await waitFor(() => fresh.sent.length === 1, "the resumed message");
  assert.equal(orchestrator.sent.length, 1, "the full session gets no further turn");
  assert.ok(fresh.spec.tools.some((tool) => tool.name === "validate_task"), "working tool calls are kept");
  assert.match(fresh.sent[0] as string, /<user_request>\nBuild the tasks CLI[\s\S]*<worker_report task="a"[\s\S]*IN_PROGRESS \(report awaiting validation\)/);
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("an orchestrator that keeps answering nothing ends the run after its recoveries", async () => {
  const { sessions, outcome } = await startRun(1);
  for (let session = 1; session <= 4; session += 1) {
    await waitFor(() => sessions.length === session && (sessions[session - 1]?.sent.length ?? 0) === 1, `orchestrator session ${session}`);
    (sessions[session - 1] as FakeAgentSession).emit({ type: "session.idle", data: {} });
  }
  assert.deepEqual(await outcome, { cancelled: false, error: "orchestrator: the model returned no response" });
  assert.equal(sessions.length, 4, "no session past the recovery limit");
});

test("an orchestrator that only announces the work is sent back to create the Todo instead of ending the run", async () => {
  const { sessions, emitted, outcome, orchestrator } = await startRun(1);
  reply(orchestrator, "J'ai analysé le projet. C'est bon, je vais commencer la migration.");
  await waitFor(() => orchestrator.sent.length === 2, "the reminder");
  assert.match(orchestrator.sent[1] as string, /^SYSTEM: the run is not finished[\s\S]*only announced[\s\S]*Call create_todo now/);
  assert.deepEqual(emitted, [], "the announcement is not handed to the user as an answer");
  assert.equal(workerTasks(sessions).length, 0);

  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Port the model", files: ["src/model.ts"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the worker the reminder led to");
  finish(workerFor(sessions, "a"));
  await waitFor(() => orchestrator.sent.length === 3, "the report");
  await callTool(orchestrator, "validate_task", { task_id: "a", approved: true });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.some((session) => session.spec.role === "summary"), "the summary");
  reply(sessions.find((session) => session.spec.role === "summary") as FakeAgentSession, "Model ported.");
  assert.deepEqual(await outcome, { cancelled: false });
});

test("an orchestrator that keeps announcing without a Todo stops with an error, never with its announcement", async () => {
  const { emitted, outcome, orchestrator } = await startRun(1);
  for (let turn = 1; turn <= 3; turn += 1) {
    await waitFor(() => orchestrator.sent.length === turn, `turn ${turn}`);
    reply(orchestrator, "Je vais commencer.");
  }
  const result = await outcome;
  assert.match(result.error ?? "", /never created the Todo/);
  assert.deepEqual(emitted, []);
});

test("only answer_directly ends a run without a Todo", async () => {
  const { emitted, snapshots, outcome, orchestrator } = await startRun(1);
  assert.equal((await callTool(orchestrator, "answer_directly", { answer: "The CLI stores tasks in tasks.json." })).resultType, "success");
  reply(orchestrator, "The CLI stores tasks in tasks.json.");
  assert.deepEqual(await outcome, { cancelled: false });
  assert.deepEqual(emitted, ["The CLI stores tasks in tasks.json."]);
  assert.equal(snapshots.at(-1)?.summary, "The CLI stores tasks in tasks.json.");
});

test("the orchestrator's reads are denied past the exploration budget until the Todo exists", async () => {
  const { orchestrator, run, outcome } = await startRun(1);
  const pre = orchestrator.spec.hooks.onPreToolUse;
  assert.ok(pre);
  for (let read = 1; read <= 12; read += 1) assert.equal(pre({ toolName: read % 2 ? "view" : "grep", toolArgs: {} }), undefined, `read ${read}`);
  assert.match(pre({ toolName: "glob", toolArgs: {} })?.permissionDecisionReason ?? "", /Exploration budget spent[\s\S]*create_todo/);
  assert.equal(pre({ toolName: "create_todo", toolArgs: {} }), undefined, "planning stays allowed");
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Port the model", files: ["src/model.ts"], depends_on: [] }] });
  assert.equal(pre({ toolName: "view", toolArgs: {} }), undefined, "reports can be checked once the Todo exists");
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("the status bar's share comes with the window it measures, when the runtime holds less than the model's window", async () => {
  const fake = fakeHost(2, { window: 1_000_000 });
  const run = new AgentRun(fake.host, "Build the tasks CLI");
  const outcome = run.run();
  await waitFor(() => fake.sessions.length === 1, "the orchestrator");
  const first = fake.sessions[0] as FakeAgentSession;
  first.emit({ type: "session.usage_info", data: { currentTokens: 64_000, tokenLimit: 128_000 } });
  await waitFor(() => fake.contextUsage.length > 0, "a context report");
  assert.deepEqual(fake.contextUsage.at(-1), { percent: 50, window: 128_000 }, "50% of 128k, not of the 1M the model could hold");
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("a turn whose context nearly fills the server's window stops and continues in a fresh session with the plan", async () => {
  const fake = fakeHost(2, { window: 10_000 });
  const run = new AgentRun(fake.host, "Build the tasks CLI");
  const outcome = run.run();
  await waitFor(() => fake.sessions.length === 1, "the orchestrator");
  const first = fake.sessions[0] as FakeAgentSession;
  await callTool(first, "create_todo", { tasks: [{ id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] }] });
  // The runtime assumes a far larger window than the local server holds.
  first.emit({ type: "session.usage_info", data: { currentTokens: 9_300, tokenLimit: 128_000 } });
  await waitFor(() => fake.sessions.filter((session) => session.spec.role === "orchestrator").length === 2, "a fresh orchestrator");
  const fresh = fake.sessions[1] as FakeAgentSession;
  await waitFor(() => fresh.sent.length === 1, "the fresh session's message");
  assert.match(fresh.sent[0] as string, /ran out of context[\s\S]*<user_request>[\s\S]*Build the tasks CLI[\s\S]*PLANNED[^\n]*\ba\b/, "the fresh session gets the request and the plan so far");
  assert.ok(fake.contextUsage.some(({ percent, window }) => percent === 93 && window === 10_000), "the status bar shows the share of the server's window");
  assert.ok(fake.snapshots.at(-1)?.activity.some((line) => /context 93% full: retrying in a fresh session/.test(line.text)));
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("the live status shows the orchestrator thinking, and endless reasoning is stopped and retried", async () => {
  const { snapshots, sessions, run, outcome, orchestrator } = await startRun(1);
  orchestrator.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r", deltaContent: "Let me think." } });
  await waitFor(() => snapshots.at(-1)?.live[0]?.state === "thinking", "the live thinking state");
  const live = snapshots.at(-1)?.live[0];
  assert.equal(live?.task_id, undefined, "the orchestrator's status has no task");
  assert.equal(live?.output_chars, "Let me think.".length);
  assert.ok((live?.started_at_ms ?? 0) > 0 && (live?.started_at_ms ?? 0) <= Date.now());
  orchestrator.emit({ type: "assistant.reasoning_delta", data: { reasoningId: "r", deltaContent: "x".repeat(25_000) } });
  await waitFor(() => sessions.length === 2, "a fresh orchestrator");
  await waitFor(() => (sessions[1] as FakeAgentSession).sent.length === 1, "the retry message");
  assert.match((sessions[1] as FakeAgentSession).sent[0] as string, /stopped \(\d+ characters of reasoning without acting\)[\s\S]*act now with a tool call/);
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("cancelling ends the run even when the runtime never acknowledges the abort", async () => {
  const fake = fakeHost(1, { hangingAbort: true });
  const run = new AgentRun(fake.host, "Build the tasks CLI");
  const outcome = run.run();
  await waitFor(() => fake.sessions.length === 1, "the orchestrator");
  const cancelled = run.cancel();
  assert.equal((await outcome).cancelled, true);
  await cancelled;
  assert.equal(fake.snapshots.at(-1)?.phase, "cancelled");
  assert.deepEqual(fake.snapshots.at(-1)?.live, [], "no turn is shown running anymore");
});

test("a worker whose context fills up is told to finish, then stopped with a report saying why", async () => {
  const { sessions, run, outcome, orchestrator } = await startRun(1);
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(sessions).length === 1, "the worker");
  const worker = workerFor(sessions, "a");
  worker.emit({ type: "session.usage_info", data: { currentTokens: 85, tokenLimit: 100 } });
  assert.match(worker.spec.hooks.onPostToolUse?.()?.additionalContext ?? "", /85% full[\s\S]*write your report now/);
  worker.emit({ type: "session.usage_info", data: { currentTokens: 97, tokenLimit: 100 } });
  await waitFor(() => orchestrator.sent.length === 2, "the report");
  assert.match(orchestrator.sent[1] as string, /<worker_report task="a"[^>]*>\nThe worker was stopped with its context 97% full\./);
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

async function startWorker() {
  const started = await startRun(1);
  await callTool(started.orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Model", files: ["src/a.js"], depends_on: [] }] });
  started.orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => workerTasks(started.sessions).length === 1, "the worker");
  return { ...started, worker: workerFor(started.sessions, "a") };
}

/** Runs one worker tool call through its hooks, as the runtime does. */
function workerCall(worker: FakeAgentSession, toolName: string, toolArgs: unknown, id: string) {
  const denied = worker.spec.hooks?.onPreToolUse?.({ toolName, toolArgs });
  worker.emit({ type: "tool.execution_start", data: { toolCallId: id, toolName, arguments: toolArgs } });
  const post = denied ? undefined : worker.spec.hooks?.onPostToolUse?.();
  return { denied: denied?.permissionDecisionReason, note: post?.additionalContext };
}

test("a worker's call identical to its previous one is denied, while polling a shell and calls in between stay allowed", async () => {
  const { worker, run, outcome } = await startWorker();
  const build = { command: "cmake --build build" };
  assert.equal(workerCall(worker, "bash", build, "c1").denied, undefined);
  assert.match(workerCall(worker, "bash", build, "c2").denied ?? "", /exact call/);
  assert.equal(workerCall(worker, "edit", { path: "src/a.js" }, "c3").denied, undefined);
  assert.equal(workerCall(worker, "bash", build, "c4").denied, undefined, "a rebuild after an edit is a new call");
  assert.equal(workerCall(worker, "read_bash", { shellId: "1" }, "c5").denied, undefined);
  assert.equal(workerCall(worker, "read_bash", { shellId: "1" }, "c6").denied, undefined, "polling a shell repeats legitimately");
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});

test("a worker is told to make its change before its tool calls run out, and may still edit at the limit", async () => {
  const { worker, run, outcome } = await startWorker();
  const notes: string[] = [];
  for (let call = 1; call <= 40; call += 1) {
    const { denied, note } = workerCall(worker, "view", { path: `src/file${call}.js` }, `c${call}`);
    assert.equal(denied, undefined, `call ${call}`);
    if (note) notes.push(note);
  }
  assert.equal(notes.length, 2, "one warning at each threshold");
  assert.match(notes[0] ?? "", /10 tool calls left: stop investigating, make your change now/);
  assert.match(notes[1] ?? "", /3 tool calls left/);
  assert.match(workerCall(worker, "bash", { command: "ls" }, "c41").denied ?? "", /limit reached[\s\S]*edit or create/);
  assert.equal(workerCall(worker, "edit", { path: "src/a.js" }, "c42").denied, undefined, "the change still lands");
  await run.cancel();
  assert.equal((await outcome).cancelled, true);
});
