import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { RewindFilesResult } from "../types.js";
import { omnicliStateDir } from "./provider_history.js";

/**
 * Provider sessions keep no file history of their own: before each prompt the working tree is
 * saved as a tree in a git store beside the session transcripts, so `/rewind` can put the
 * files back as they were before that message. `.gitignore` is honored; the user's own
 * repository is never touched.
 */

const GIT_TIMEOUT_MS = 20_000;

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function storeDir(sessionId: string): string {
  return path.join(omnicliStateDir(), "checkpoints", `${sessionId}.git`);
}

function refName(turnId: string): string {
  return `refs/omnicli/${turnId.replace(/[^\w-]/g, "_")}`;
}

function git(store: string, cwd: string, args: string[], index?: string, input?: string): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}) };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", ...(index ? [] : ["GIT_INDEX_FILE"])]) delete env[name];
  return run(["--git-dir", store, "--work-tree", cwd, "-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off", ...args], cwd, env, input);
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

/** Save the working tree as a tree object; undefined when git cannot read it. */
async function writeWorktree(store: string, cwd: string): Promise<string | undefined> {
  const index = path.join(store, `index-${randomUUID()}`);
  try {
    const added = await git(store, cwd, ["add", "--all", "--ignore-errors", "--", "."], index);
    if (!added.ok && !existsSync(index)) return undefined;
    const tree = await git(store, cwd, ["write-tree"], index);
    return tree.ok ? tree.stdout.trim() : undefined;
  } finally {
    rmSync(index, { force: true });
  }
}

/** Save the files as they are before the prompt `turnId` runs. Best-effort: false when not saved. */
async function saveCheckpoint(sessionId: string, cwd: string, turnId: string): Promise<boolean> {
  const store = storeDir(sessionId);
  try {
    if (!existsSync(path.join(store, "HEAD"))) {
      mkdirSync(store, { recursive: true });
      const init = await run(["init", "--bare", "--quiet", store], cwd, process.env);
      if (!init.ok) return false;
    }
  } catch {
    return false;
  }
  const tree = await writeWorktree(store, cwd);
  if (!tree) return false;
  return (await git(store, cwd, ["update-ref", refName(turnId), tree])).ok;
}

function unavailable(error: string): RewindFilesResult {
  return { can_rewind: false, error, files_changed: [] };
}

/** Put the files back as they were before the prompt `turnId`, removing the ones created since. */
async function restoreCheckpoint(sessionId: string, cwd: string, turnId: string): Promise<RewindFilesResult> {
  const store = storeDir(sessionId);
  if (!existsSync(path.join(store, "HEAD"))) return unavailable("no file checkpoint was saved for this session");
  const target = await git(store, cwd, ["rev-parse", "--verify", "--quiet", `${refName(turnId)}^{tree}`]);
  if (!target.ok) return unavailable("no file checkpoint was saved for that message");
  const saved = target.stdout.trim();
  const current = await writeWorktree(store, cwd);
  if (!current) return unavailable("the current files could not be read");

  const [status, numstat] = await Promise.all([
    git(store, cwd, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", current, saved]),
    git(store, cwd, ["diff-tree", "-r", "-z", "--no-renames", "--numstat", current, saved]),
  ]);
  if (!status.ok) return unavailable(status.stderr.trim() || "the file changes could not be compared");
  const created: string[] = [];
  const restored: string[] = [];
  const fields = status.stdout.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const kind = fields[index] as string;
    const file = fields[index + 1] as string;
    if (kind === "D") created.push(file);
    else restored.push(file);
  }

  if (restored.length > 0) {
    const index = path.join(store, `index-${randomUUID()}`);
    try {
      const read = await git(store, cwd, ["read-tree", saved], index);
      const checkout = read.ok
        ? await git(store, cwd, ["checkout-index", "--force", "-z", "--stdin"], index, `${restored.join("\0")}\0`)
        : read;
      if (!checkout.ok) return unavailable(checkout.stderr.trim() || "the files could not be restored");
    } finally {
      rmSync(index, { force: true });
    }
  }
  for (const file of created) removeCreated(cwd, file);

  let insertions = 0;
  let deletions = 0;
  // -z numstat: "added\tdeleted\tpath\0"; binary files report "-".
  for (const record of numstat.stdout.split("\0")) {
    const [added, deleted] = record.split("\t");
    insertions += Number.parseInt(added ?? "", 10) || 0;
    deletions += Number.parseInt(deleted ?? "", 10) || 0;
  }
  return { can_rewind: true, files_changed: [...restored, ...created].sort(), insertions, deletions };
}

/** Remove a file created after the checkpoint, then its directories left empty. */
function removeCreated(cwd: string, file: string): void {
  const root = path.resolve(cwd);
  let target = path.resolve(root, file);
  if (!target.startsWith(root + path.sep)) return;
  rmSync(target, { force: true });
  for (target = path.dirname(target); target !== root && target.startsWith(root + path.sep); target = path.dirname(target)) {
    try {
      if (readdirSync(target).length > 0) return;
      rmdirSync(target);
    } catch {
      return;
    }
  }
}

export interface CheckpointStore {
  /** Undefined when nothing is saved, so the prompt starts without waiting. */
  save(sessionId: string, cwd: string, turnId: string): Promise<boolean> | undefined;
  restore(sessionId: string, cwd: string, turnId: string): Promise<RewindFilesResult>;
}

const GIT_STORE: CheckpointStore = { save: saveCheckpoint, restore: restoreCheckpoint };
let activeStore = GIT_STORE;

export function checkpointStore(): CheckpointStore {
  return activeStore;
}

export function setCheckpointStoreForTests(store?: CheckpointStore): void {
  activeStore = store ?? GIT_STORE;
}
