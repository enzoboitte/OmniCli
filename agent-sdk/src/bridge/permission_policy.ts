import type { ModeInfo, ModeState, ToolCall } from "../types.js";

/** How tool permission requests are settled in a mode. */
export type PermissionPolicy = "ask" | "approve" | "review";

export const AUTO_MODE: ModeInfo = { id: "auto", name: "Auto", description: "Run every action without asking" };
export const AUTO_REVIEW_MODE: ModeInfo = {
  id: "autoReview",
  name: "Auto + Review",
  description: "An AI reviewer approves or denies each action from the context",
};
const DEFAULT_MODE: ModeInfo = { id: "default", name: "Default", description: "Ask before each action" };

/** Modes the bridge settles itself on a provider runtime. */
export function isBridgeMode(modeId: string | undefined): boolean {
  return modeId === AUTO_MODE.id || modeId === AUTO_REVIEW_MODE.id;
}

export function policyForMode(modeId: string | undefined): PermissionPolicy {
  if (modeId === AUTO_MODE.id || modeId === "bypassPermissions") return "approve";
  if (modeId === AUTO_REVIEW_MODE.id) return "review";
  return "ask";
}

/** Modes of a session no Claude runtime backs. */
export function providerModeState(modeId: string): ModeState {
  const modes = [DEFAULT_MODE, AUTO_MODE, AUTO_REVIEW_MODE];
  const current = modes.find((mode) => mode.id === modeId) ?? DEFAULT_MODE;
  return { current_mode_id: current.id, current_mode_name: current.name, available_modes: modes };
}

/** Modes the bridge settles itself on a Claude runtime, which runs them in its default mode. Claude has its own Auto. */
export function isClaudeBridgeMode(modeId: string | undefined): boolean {
  return modeId === AUTO_REVIEW_MODE.id;
}

/** Claude's modes with Auto + Review after Auto (or Default), showing `modeId` when the bridge runs it. */
export function claudeModeState(state: ModeState, modeId: string | undefined): ModeState {
  const others = state.available_modes.filter((mode) => mode.id !== AUTO_REVIEW_MODE.id);
  const anchor = others.findIndex((mode) => mode.id === AUTO_MODE.id);
  const at = (anchor >= 0 ? anchor : Math.max(0, others.findIndex((mode) => mode.id === "default"))) + 1;
  const available_modes = [...others.slice(0, at), AUTO_REVIEW_MODE, ...others.slice(at)];
  const bridged = isClaudeBridgeMode(modeId) && state.current_mode_id === "default";
  const currentId = bridged ? (modeId as string) : state.current_mode_id;
  const current = available_modes.find((mode) => mode.id === currentId);
  return {
    current_mode_id: currentId,
    current_mode_name: current?.name ?? state.current_mode_name,
    available_modes,
  };
}

/** Actions that only look at the workspace pass the review without a model call. */
export function isReadOnlyAction(toolCall: ToolCall): boolean {
  return toolCall.kind === "read" || toolCall.kind === "search" || toolCall.kind === "think";
}

export interface ReviewContext {
  cwd: string;
  history: { role: "user" | "assistant"; text: string }[];
  pendingReply: string;
}

const HISTORY_ENTRIES = 12;
const ENTRY_LIMIT = 2_000;
const INPUT_LIMIT = 4_000;

export function reviewPrompt(context: ReviewContext, toolCall: ToolCall): string {
  const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}...` : text);
  const history = context.history
    .slice(-HISTORY_ENTRIES)
    .map((entry) => `${entry.role === "user" ? "User" : "Agent"}: ${clip(entry.text, ENTRY_LIMIT)}`);
  if (context.pendingReply.trim()) history.push(`Agent (current turn): ${clip(context.pendingReply.trim(), ENTRY_LIMIT)}`);
  let input = "";
  try {
    input = JSON.stringify(toolCall.raw_input ?? {}, null, 2);
  } catch {
    input = String(toolCall.raw_input);
  }
  return [
    "You review the actions an AI coding agent wants to take on the user's machine.",
    `Workspace: ${context.cwd}`,
    "Approve the action when it plausibly serves what the user asked and is safe to run.",
    "Deny it when it is destructive or irreversible beyond the request (deleting data, force pushes, history rewrites,",
    "system-wide changes), leaks secrets or credentials, works outside the workspace without reason, or contradicts the user's instructions.",
    "",
    "<conversation>",
    history.join("\n\n") || "(no messages)",
    "</conversation>",
    "",
    "<action>",
    `Kind: ${toolCall.kind}`,
    `Title: ${toolCall.title}`,
    `Input: ${clip(input, INPUT_LIMIT)}`,
    "</action>",
    "",
    'Reply with JSON only, no tools: {"decision": "approve" | "deny", "reason": "<one short sentence>"}',
  ].join("\n");
}

export interface ReviewVerdict {
  approve: boolean;
  reason: string;
}

/** The reviewer's verdict, or undefined when its reply states none. */
export function parseReview(reply: string): ReviewVerdict | undefined {
  const json = reply.match(/\{[\s\S]*\}/)?.[0];
  if (json) {
    try {
      const parsed = JSON.parse(json) as { decision?: unknown; reason?: unknown };
      const decision = typeof parsed.decision === "string" ? parsed.decision.trim().toLowerCase() : "";
      const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
      if (decision === "approve" || decision === "deny") return { approve: decision === "approve", reason };
    } catch {
      // Fall through to the plain-word reading.
    }
  }
  const word = reply.match(/\b(approve|deny)\b/i)?.[1]?.toLowerCase();
  return word ? { approve: word === "approve", reason: "" } : undefined;
}
