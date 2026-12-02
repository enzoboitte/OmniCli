import type { Json, ToolCall, ToolCallUpdate } from "../types.js";

/**
 * The wire form of a provider runtime's tool events, shared by the classic conversation and
 * the agent-mode workers so both render the same tool cards.
 */

/** The `tool_call` of a `tool.execution_start` event; undefined without a tool call id. */
export function providerToolCall(data: Record<string, unknown>): ToolCall | undefined {
  const toolCallId = stringField(data, "toolCallId");
  if (!toolCallId) return undefined;
  const toolName = stringField(data, "toolName") ?? "tool";
  return {
    tool_call_id: toolCallId,
    title: stringField(data, "toolTitle") ?? toolName,
    kind: toolKind(toolName),
    status: "in_progress",
    content: [],
    raw_input: jsonValue(data.arguments),
    locations: [],
  };
}

/** The `tool_call_update` of a `tool.execution_complete` event; undefined without a tool call id. */
export function providerToolCallUpdate(data: Record<string, unknown>, outputLimit?: number): ToolCallUpdate | undefined {
  const toolCallId = stringField(data, "toolCallId");
  if (!toolCallId) return undefined;
  const result = record(data.result);
  const error = record(data.error);
  let output = data.success === false
    ? stringField(error, "message") ?? "Tool failed."
    : stringField(result, "detailedContent") ?? stringField(result, "content") ?? "";
  if (outputLimit !== undefined && output.length > outputLimit) output = `${output.slice(0, outputLimit)}\n[...]`;
  return {
    tool_call_id: toolCallId,
    fields: {
      status: data.success === false ? "failed" : "completed",
      raw_output: output,
      ...(output ? { content: [{ type: "content", content: { type: "text", text: output } }] } : {}),
    },
  };
}

export function toolKind(toolName: string): string {
  const name = toolName.toLowerCase();
  if (/(shell|bash|powershell|command|terminal)/.test(name)) return "execute";
  if (/(edit|write|create|apply_patch|str_replace)/.test(name)) return "edit";
  if (/(view|read)/.test(name)) return "read";
  if (/(grep|glob|search|find)/.test(name)) return "search";
  if (/(fetch|web|url)/.test(name)) return "fetch";
  return "other";
}

export function jsonValue(value: unknown): Json | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as Json;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
