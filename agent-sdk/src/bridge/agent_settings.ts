import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";

/** How many agent-mode workers run at once; `/config` edits it, every agent run reads it. */
export const MAX_PARALLEL_AGENTS_SETTING = "agentMode.maxParallelAgents";
export const MAX_PARALLEL_AGENTS = { min: 1, max: 8, default: 3 } as const;

/** Why `value` is not a valid worker count, or undefined when it is. */
export function maxParallelAgentsError(value: unknown): string | undefined {
  return Number.isInteger(value) && Number(value) >= MAX_PARALLEL_AGENTS.min && Number(value) <= MAX_PARALLEL_AGENTS.max
    ? undefined
    : `Enter a whole number of workers from ${MAX_PARALLEL_AGENTS.min} to ${MAX_PARALLEL_AGENTS.max}.`;
}

/** The saved worker count for `cwd`; the default when unset or hand-edited out of range. */
export async function readMaxParallelAgents(cwd: string): Promise<number> {
  try {
    const { effective } = await resolveSettings({ cwd, settingSources: ["user", "project", "local"] });
    const value = MAX_PARALLEL_AGENTS_SETTING.split(".").reduce<unknown>(
      (node, key) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined),
      effective,
    );
    return maxParallelAgentsError(value) === undefined ? Number(value) : MAX_PARALLEL_AGENTS.default;
  } catch {
    return MAX_PARALLEL_AGENTS.default;
  }
}

const maxParallelListeners = new Set<() => void>();

/** Call `listener` after every `/config` change of the worker count; returns the unsubscribe function. */
export function onMaxParallelAgentsChange(listener: () => void): () => void {
  maxParallelListeners.add(listener);
  return () => {
    maxParallelListeners.delete(listener);
  };
}

export function notifyMaxParallelAgentsChange(): void {
  for (const listener of maxParallelListeners) listener();
}
