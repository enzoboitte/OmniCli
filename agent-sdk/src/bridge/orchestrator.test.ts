import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentRunSnapshot, AgentWorkerEvent } from "../types.js";
import { readMaxParallelAgents } from "./agent_settings.js";
import { AgentRun, type AgentRunHost, type AgentSessionSpec, type AgentToolResult } from "./orchestrator.js";

interface FakeAgentSession {
  spec: AgentSessionSpec;
  sent: string[];
  emit: (event: { type: string; data?: unknown }) => void;
}

function fakeHost(maxParallel: number) {
  const sessions: FakeAgentSession[] = [];
  const snapshots: AgentRunSnapshot[] = [];
  const history: { taskId: string; attempt: number; event: AgentWorkerEvent }[] = [];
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
        abort: async () => handler({ type: "session.idle", data: { aborted: true } }),
        setModel: async () => {},
        disconnect: async () => {},
      };
    },
    settlePermission: async () => ({ kind: "approve-once" }),
    publish: (snapshot) => snapshots.push(snapshot),
    workerEvent: (taskId, attempt, event) => history.push({ taskId, attempt, event }),
    emitText: () => {},
    diff: async (paths) => paths.map((file) => `+++ b/${file}`).join("\n"),
    maxParallel: async () => maxParallel,
  };
  return { host, sessions, snapshots, history };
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
  await waitFor(() => workerTasks(sessions).length === 2, "two workers");
  assert.deepEqual(workerTasks(sessions), ["a", "b"], "no more workers than the limit");
  assert.deepEqual(snapshots.at(-1)?.active_task_ids, ["a", "b"]);
  assert.equal(snapshots.at(-1)?.max_parallel, 2);
  orchestrator.emit({ type: "session.idle", data: {} });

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

test("each worker attempt streams its own history: brief, reasoning, messages and tool calls with results", async () => {
  const { sessions, history, run, outcome, orchestrator } = await startRun(1);
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "a", objective: "Task model", files: ["src/task.js"], depends_on: [] }] });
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
