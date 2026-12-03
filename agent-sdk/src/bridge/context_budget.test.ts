import assert from "node:assert/strict";
import test from "node:test";
import type { SectionOverride } from "@microsoft/copilot-sdk";
import { compactionNeeded, shapingFor, systemMessageConfig } from "./context_budget.js";

const SECTION = [
  "Prefer editing files in place.",
  "<example>",
  "user: rename foo",
  "assistant: (edits foo)",
  "</example>",
  "",
  "",
  "",
  "Never invent APIs.",
].join("\n");

async function apply(override: SectionOverride | undefined, text: string): Promise<string | undefined> {
  if (!override) return text;
  if (typeof override.action === "function") return override.action(text);
  return override.action === "replace" ? override.content : undefined;
}

test("a large window keeps the runtime's whole prompt and only appends the role prompt", () => {
  assert.deepEqual(systemMessageConfig(shapingFor(130_000), "You plan."), { mode: "append", content: "You plan." });
  assert.equal(systemMessageConfig(shapingFor(1_000_000), undefined), undefined);
});

test("a mid-sized window keeps the rules of the runtime's prompt without their examples", async () => {
  const config = systemMessageConfig(shapingFor(64_000), "You plan.");
  assert.equal(config?.mode, "customize");
  if (config?.mode !== "customize") return;
  assert.equal(config.content, "You plan.");
  assert.equal(await apply(config.sections?.guidelines, SECTION), "Prefer editing files in place.\n\nNever invent APIs.");
  assert.equal(config.sections?.safety, undefined, "safety rules stay as written");
});

test("a small window replaces the long guidance with a short one and keeps safety and custom instructions", async () => {
  const config = systemMessageConfig(shapingFor(16_000), undefined);
  if (config?.mode !== "customize") return assert.fail("customized prompt");
  const guidelines = await apply(config.sections?.guidelines, SECTION);
  assert.ok(guidelines && guidelines.length < SECTION.length && !guidelines.includes("<example>"));
  assert.equal(config.sections?.safety, undefined);
  assert.equal(config.sections?.custom_instructions, undefined);
});

test("only a conversation too large for the next, smaller window is compacted", () => {
  assert.equal(compactionNeeded(200_000, 1_000_000, 130_000), true);
  assert.equal(compactionNeeded(90_000, 1_000_000, 130_000), false, "within 75% of the new window");
  assert.equal(compactionNeeded(200_000, 130_000, 1_000_000), false, "a larger window never compacts");
  assert.equal(compactionNeeded(undefined, 1_000_000, 130_000), false, "nothing measured yet");
});
