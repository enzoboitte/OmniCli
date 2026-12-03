import type { SectionOverride, SystemMessageConfig, SystemMessageSection } from "@microsoft/copilot-sdk";

/** The context window of a model whose provider does not tell it and that no configuration sets. */
export const DEFAULT_CONTEXT_WINDOW = 130_000;

/** Switching to a smaller window compacts the conversation first when it fills more than this share of it. */
export const COMPACT_ON_SWITCH_RATIO = 0.75;

const CHARS_PER_TOKEN = 3.5;

/** Where a model's context window comes from, most authoritative first. */
export type ContextSource = "configured" | "provider" | "server" | "default";

/**
 * How much of the runtime's prompt a session can afford:
 * - `full`: the runtime's complete system prompt, every tool and skill up front;
 * - `compact`: examples dropped from the system prompt, MCP tools loaded on demand, smaller tool outputs;
 * - `minimal`: condensed guidance, every MCP tool loaded on demand, the project's skills only.
 */
export type ContextTier = "full" | "compact" | "minimal";

const TIER_FLOORS: ReadonlyArray<[ContextTier, number]> = [["full", 100_000], ["compact", 32_000], ["minimal", 0]];

/** What a session receives for its window: the runtime prompt, tools and skills sized to it. */
export interface ContextShaping {
  window: number;
  tier: ContextTier;
  /** Overrides of the runtime's system prompt sections; none in the full tier. */
  sections?: Partial<Record<SystemMessageSection, SectionOverride>>;
  /** Total tool count past which MCP and external tools wait behind tool search. */
  deferThreshold?: number;
  /** Tool outputs larger than this go to a file the model reads on demand. */
  largeOutputBytes?: number;
  /** Load only the project's skills, not the user's global ones. */
  projectSkillsOnly: boolean;
}

export function windowOf(model: { contextWindow?: number } | undefined): number {
  return model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export function contextTier(window: number): ContextTier {
  return (TIER_FLOORS.find(([, floor]) => window >= floor) ?? TIER_FLOORS[TIER_FLOORS.length - 1])?.[0] ?? "minimal";
}

/** Sections whose wording the model needs as written: never condensed. */
const VERBATIM_SECTIONS = new Set<SystemMessageSection>(["safety", "custom_instructions"]);

const CONDENSED_SECTIONS: readonly SystemMessageSection[] = [
  "preamble",
  "identity",
  "tone",
  "tool_efficiency",
  "environment_context",
  "code_change_rules",
  "guidelines",
  "tool_instructions",
  "runtime_instructions",
  "last_instructions",
];

/** The short guidance that replaces the runtime's long sections in the minimal tier. */
const MINIMAL_GUIDANCE: Partial<Record<SystemMessageSection, string>> = {
  tone: "Answer briefly and precisely.",
  tool_efficiency: "Call several independent tools at once. Read only the files you need.",
  code_change_rules: "Make focused changes that fully solve the request. Keep the project's style. Verify with its tests or build.",
  guidelines: "Inspect before changing. Do not invent facts, files or APIs. Ask only when blocked.",
};

/** A section without its examples and blank runs: the rules stay, their illustrations go. */
export function condenseSection(text: string): string {
  return text
    .replace(/<(examples?)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function shapingFor(window: number): ContextShaping {
  const tier = contextTier(window);
  if (tier === "full") return { window, tier, projectSkillsOnly: false };
  const sections: Partial<Record<SystemMessageSection, SectionOverride>> = {};
  for (const section of CONDENSED_SECTIONS) {
    if (VERBATIM_SECTIONS.has(section)) continue;
    const guidance = tier === "minimal" ? MINIMAL_GUIDANCE[section] : undefined;
    sections[section] = guidance ? { action: "replace", content: guidance } : { action: condenseSection };
  }
  return {
    window,
    tier,
    sections,
    deferThreshold: tier === "minimal" ? 0 : 12,
    largeOutputBytes: Math.min(20_480, Math.max(4_096, Math.round(window * 0.06 * CHARS_PER_TOKEN))),
    projectSkillsOnly: tier === "minimal",
  };
}

/** The runtime's system prompt for a session: shaped to its window, with the role prompt appended. */
export function systemMessageConfig(shaping: ContextShaping | undefined, append: string | undefined): SystemMessageConfig | undefined {
  if (shaping?.sections) return { mode: "customize", sections: shaping.sections, ...(append ? { content: append } : {}) };
  return append ? { mode: "append", content: append } : undefined;
}

/** Characters of earlier conversation a fresh runtime receives: at most `limit`, and 15% of its window. */
export function transcriptBudget(window: number, limit: number): number {
  return Math.min(limit, Math.round(window * 0.15 * CHARS_PER_TOKEN));
}

/** Whether a conversation of `used` tokens must be compacted before moving from window `from` to `to`. */
export function compactionNeeded(used: number | undefined, from: number, to: number): boolean {
  return to < from && used !== undefined && used > to * COMPACT_ON_SWITCH_RATIO;
}

/** A token count as people name it: `1M`, `130k`, `32.8k`. */
export function windowLabel(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1))}k`;
  return String(tokens);
}

/** What the tier changes, for the notice shown when a session's window changes. */
export function describeShaping(shaping: ContextShaping): string {
  switch (shaping.tier) {
    case "full":
      return "full system prompt, tools and skills";
    case "compact":
      return "system prompt without examples, MCP tools loaded on demand, large tool outputs kept in files";
    case "minimal":
      return "condensed system prompt, every MCP tool loaded on demand, project skills only, large tool outputs kept in files";
  }
}
