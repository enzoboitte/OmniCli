import { createHash, randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import type { AgentRunSnapshot, AgentTask } from "../types.js";
import { omnicliStateDir } from "./provider_history.js";

/** What an agent-mode run needs to continue after a crash or a stop, saved per project. */
export interface SavedAgentRun {
  version: 1;
  cwd: string;
  session_id: string;
  request: string;
  context?: string;
  /** "running" left on disk means the process died during the run. */
  state: "running" | "interrupted";
  /** Epoch milliseconds of the last save. */
  saved_at: number;
  tasks: AgentTask[];
  /** The orchestrator's latest instructions per task, given again to the task's next worker. */
  briefs: Record<string, { objective?: string; context: string }>;
}

function runFile(cwd: string): string {
  const key = createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 32);
  return path.join(omnicliStateDir(), "agent-runs", `${key}.json`);
}

/** Saves and clears of one file run in order; a save waiting behind another keeps only the latest state. */
const lanes = new Map<string, { tail: Promise<void>; latest?: SavedAgentRun | null }>();

function enqueue(file: string, next: SavedAgentRun | null): Promise<void> {
  let lane = lanes.get(file);
  if (!lane) {
    lane = { tail: Promise.resolve() };
    lanes.set(file, lane);
  }
  const queued = lane.latest !== undefined;
  lane.latest = next;
  if (queued) return lane.tail;
  const current = lane;
  current.tail = current.tail.then(async () => {
    const value = current.latest;
    current.latest = undefined;
    if (value === undefined) return;
    if (value === null) await fs.rm(file, { force: true });
    else await writeAtomically(file, `${JSON.stringify(value, null, 2)}\n`);
  }).catch(() => undefined);
  return current.tail;
}

async function writeAtomically(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, text, { mode: 0o600 });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export function saveAgentRun(run: SavedAgentRun): Promise<void> {
  return enqueue(runFile(run.cwd), run);
}

export function clearAgentRun(cwd: string): Promise<void> {
  return enqueue(runFile(cwd), null);
}

/** The interrupted run of `cwd`, after every pending save; undefined when there is none or it is unreadable. */
export async function loadAgentRun(cwd: string): Promise<SavedAgentRun | undefined> {
  const file = runFile(cwd);
  await lanes.get(file)?.tail;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const record = parsed as Partial<SavedAgentRun> | null;
  if (record?.version !== 1 || typeof record.request !== "string" || !Array.isArray(record.tasks) || record.tasks.length === 0) return undefined;
  return {
    version: 1,
    cwd: typeof record.cwd === "string" ? record.cwd : cwd,
    session_id: typeof record.session_id === "string" ? record.session_id : "",
    request: record.request,
    ...(typeof record.context === "string" ? { context: record.context } : {}),
    state: record.state === "running" ? "running" : "interrupted",
    saved_at: typeof record.saved_at === "number" ? record.saved_at : 0,
    tasks: record.tasks,
    briefs: record.briefs && typeof record.briefs === "object" ? record.briefs : {},
  };
}

/** One line for the user about a saved run. */
export function describeSavedRun(run: SavedAgentRun): string {
  const validated = run.tasks.filter((task) => task.status === "validated").length;
  const request = run.request.replace(/\s+/g, " ").trim();
  const shown = request.length > 80 ? `${request.slice(0, 79)}…` : request;
  return `${validated}/${run.tasks.length} tasks validated — "${shown}"`;
}

/** The saved run as the stopped Todo the user left, shown until it resumes or is dropped. */
export function savedRunSnapshot(run: SavedAgentRun, error: string): AgentRunSnapshot {
  return {
    phase: "cancelled",
    tasks: run.tasks.map((task) => ({ ...task, depends_on: [...task.depends_on], files: [...task.files] })),
    active_task_ids: [],
    max_parallel: 1,
    plan_round: run.tasks.some((task) => task.status !== "planned") ? 1 : 0,
    activity: [],
    live: [],
    error,
  };
}
