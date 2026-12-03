import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkpointStore } from "./provider_checkpoints.js";

test("a checkpoint puts edited, deleted and created files back as they were, leaving ignored files alone", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omnicli-checkpoint-"));
  const previousDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "state");
  t.after(() => {
    if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, "project");
  mkdirSync(path.join(cwd, "src"), { recursive: true });
  writeFileSync(path.join(cwd, ".gitignore"), "*.log\n");
  writeFileSync(path.join(cwd, "src", "kept.ts"), "one\ntwo\n");
  writeFileSync(path.join(cwd, "removed.txt"), "still here\n");
  const store = checkpointStore();

  assert.equal(await store.save("session-a", cwd, "turn-1"), true);
  writeFileSync(path.join(cwd, "src", "kept.ts"), "one\nchanged\nadded\n");
  rmSync(path.join(cwd, "removed.txt"));
  mkdirSync(path.join(cwd, "src", "made", "deep"), { recursive: true });
  writeFileSync(path.join(cwd, "src", "made", "deep", "new.ts"), "new\n");
  writeFileSync(path.join(cwd, "run.log"), "ignored output\n");

  const result = await store.restore("session-a", cwd, "turn-1");

  assert.equal(result.can_rewind, true, result.error);
  assert.deepEqual(result.files_changed, ["removed.txt", "src/kept.ts", "src/made/deep/new.ts"]);
  assert.equal(readFileSync(path.join(cwd, "src", "kept.ts"), "utf8"), "one\ntwo\n");
  assert.equal(readFileSync(path.join(cwd, "removed.txt"), "utf8"), "still here\n");
  assert.equal(existsSync(path.join(cwd, "src", "made")), false, "created directories left empty are removed");
  assert.equal(readFileSync(path.join(cwd, "run.log"), "utf8"), "ignored output\n");
  assert.equal(existsSync(path.join(cwd, ".git")), false, "the project gets no repository of its own");

  const missing = await store.restore("session-a", cwd, "turn-unknown");
  assert.equal(missing.can_rewind, false);
});
