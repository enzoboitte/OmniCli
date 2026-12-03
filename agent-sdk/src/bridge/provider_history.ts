import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AvailableModel, SessionListEntry, SessionUpdate } from "../types.js";
import { asRecordOrNull } from "./shared.js";

/**
 * Provider turns never reach the Claude session file: they are saved beside it, one JSON line
 * per prompt or reply, so a resumed session shows them again.
 */
export interface StoredTurn {
  /** `event` records a tool call or its result, replayed as the saved update. */
  role: "user" | "assistant" | "event";
  /** User prompts: the message id `/rewind` targets and its file checkpoint is saved under. */
  id?: string;
  text: string;
  update?: SessionUpdate;
  model: string;
  /** Epoch milliseconds. */
  ts: number;
  cwd: string;
}

const SESSION_ID = /^[0-9a-f-]{36}$/i;

/** Where OmniCli keeps what the Claude session files cannot hold. */
export function omnicliStateDir(): string {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(claudeDir, "omnicli");
}

function historyDir(): string {
  return path.join(omnicliStateDir(), "transcripts");
}

function historyFile(sessionId: string): string | undefined {
  return SESSION_ID.test(sessionId) ? path.join(historyDir(), `${sessionId}.jsonl`) : undefined;
}

export function appendStoredTurn(sessionId: string, turn: StoredTurn): void {
  const file = historyFile(sessionId);
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(turn)}\n`, "utf8");
  } catch {
    // Losing the saved copy must not break the live turn.
  }
}

export function readStoredTurns(sessionId: string): StoredTurn[] {
  const file = historyFile(sessionId);
  if (!file || !existsSync(file)) return [];
  const turns: StoredTurn[] = [];
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = asRecordOrNull(JSON.parse(line));
      if (
        record &&
        (record.role === "user" || record.role === "assistant" || record.role === "event") &&
        typeof record.text === "string" &&
        typeof record.ts === "number"
      ) {
        const update = asRecordOrNull(record.update);
        if (record.role === "event" && typeof update?.type !== "string") continue;
        turns.push({
          role: record.role,
          ...(record.role === "user" && typeof record.id === "string" ? { id: record.id } : {}),
          text: record.text,
          ...(record.role === "event" ? { update: update as unknown as SessionUpdate } : {}),
          model: typeof record.model === "string" ? record.model : "",
          ts: record.ts,
          cwd: typeof record.cwd === "string" ? record.cwd : "",
        });
      }
    } catch {
      // A torn last line from a crash: keep the rest.
    }
  }
  return turns;
}

/** `/rewind`: keep only the turns before the message rewound to. */
export function rewriteStoredTurns(sessionId: string, turns: StoredTurn[]): void {
  const file = historyFile(sessionId);
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, turns.map((turn) => `${JSON.stringify(turn)}\n`).join(""), "utf8");
}

/** The id `/rewind` uses for a saved prompt; prompts saved before ids existed use their position. */
export function storedTurnId(turn: StoredTurn, index: number): string {
  return turn.id ?? `stored-${index}`;
}

export function hasStoredTurns(sessionId: string): boolean {
  const file = historyFile(sessionId);
  return file !== undefined && existsSync(file);
}

/** A fork keeps the provider turns of the session it came from. */
export function copyStoredTurns(fromSessionId: string, toSessionId: string): void {
  const from = historyFile(fromSessionId);
  const to = historyFile(toSessionId);
  if (!from || !to || from === to || !existsSync(from) || existsSync(to)) return;
  try {
    copyFileSync(from, to);
  } catch {
    // The fork still works; it only misses the copy.
  }
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Sessions known only from their provider turns: Claude never wrote a file for them. */
export function listStoredSessions(dir: string | undefined, known: ReadonlySet<string>): SessionListEntry[] {
  let names: string[];
  try {
    names = readdirSync(historyDir());
  } catch {
    return [];
  }
  const entries: SessionListEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!SESSION_ID.test(sessionId) || known.has(sessionId)) continue;
    const turns = readStoredTurns(sessionId);
    const first = turns.find((turn) => turn.role === "user");
    if (!first) continue;
    const cwd = turns.find((turn) => turn.cwd)?.cwd;
    if (dir && cwd && !samePath(dir, cwd)) continue;
    let size = 0;
    let modified = turns.at(-1)?.ts ?? first.ts;
    try {
      const stat = statSync(path.join(historyDir(), name));
      size = stat.size;
      modified = stat.mtimeMs;
    } catch {
      // Keep the values from the content.
    }
    const prompt = first.text.replace(/\s+/g, " ").trim().slice(0, 200);
    entries.push({
      session_id: sessionId,
      summary: prompt,
      last_modified_ms: Math.round(modified),
      file_size_bytes: size,
      ...(cwd ? { cwd } : {}),
      first_prompt: prompt,
    });
  }
  return entries;
}

export function storedTurnUpdate(turn: StoredTurn): SessionUpdate {
  if (turn.role === "event" && turn.update) return turn.update;
  // Its own message id keeps a saved prompt apart from a Claude prompt right before it.
  return turn.role === "user"
    ? { type: "user_message_chunk", content: { type: "text", text: turn.text }, source_message_uuid: `omnicli-${turn.ts}` }
    : { type: "agent_message_chunk", content: { type: "text", text: turn.text } };
}

let pendingRestore: { sourceId: string; turns: StoredTurn[] } | undefined;

/** The session being resumed: the next connect seeds its shared transcript from these turns. */
export function setPendingRestore(sourceId: string, turns: StoredTurn[]): void {
  pendingRestore = { sourceId, turns };
}

export function takePendingRestore(): { sourceId: string; turns: StoredTurn[] } | undefined {
  const restore = pendingRestore;
  pendingRestore = undefined;
  return restore;
}

function updateSourceUuid(update: SessionUpdate): string | undefined {
  const record = update as unknown as Record<string, unknown>;
  if (typeof record.source_message_uuid === "string") return record.source_message_uuid;
  const nested = asRecordOrNull(record.tool_call) ?? asRecordOrNull(record.tool_call_update);
  return typeof nested?.source_message_uuid === "string" ? nested.source_message_uuid : undefined;
}

/** Interleave saved provider turns with the Claude history, by time. */
export function mergeStoredTurns(
  messages: SessionMessage[],
  updates: SessionUpdate[],
  turns: StoredTurn[],
): SessionUpdate[] {
  if (turns.length === 0) return updates;
  const times = new Map<string, number>();
  for (const message of messages) {
    const stamp = (message as unknown as Record<string, unknown>).timestamp;
    const ms = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN;
    if (typeof message.uuid === "string" && Number.isFinite(ms)) times.set(message.uuid, ms);
  }
  const pending = [...turns].sort((a, b) => a.ts - b.ts);
  const merged: SessionUpdate[] = [];
  let index = 0;
  for (const update of updates) {
    const uuid = updateSourceUuid(update);
    const ts = uuid ? times.get(uuid) : undefined;
    if (ts !== undefined) {
      while (index < pending.length && (pending[index] as StoredTurn).ts < ts) {
        merged.push(storedTurnUpdate(pending[index] as StoredTurn));
        index += 1;
      }
    }
    merged.push(update);
  }
  for (; index < pending.length; index += 1) merged.push(storedTurnUpdate(pending[index] as StoredTurn));
  return merged;
}

function claudeModelsFile(): string {
  return path.join(historyDir(), "..", "claude-models.json");
}

/** Claude's model list, kept so a session that opens on a provider model can offer Claude too. */
export function saveClaudeModels(models: AvailableModel[]): void {
  if (models.length === 0) return;
  try {
    mkdirSync(path.dirname(claudeModelsFile()), { recursive: true });
    writeFileSync(claudeModelsFile(), JSON.stringify(models));
  } catch {
    // Only the next start without Claude misses the list.
  }
}

const CLAUDE_MODEL_ALIASES: AvailableModel[] = [
  { id: "default", display_name: "Default (recommended)", supports_effort: true, supported_effort_levels: ["low", "medium", "high"] },
  { id: "opus", display_name: "Opus", supports_effort: true, supported_effort_levels: ["low", "medium", "high"] },
  { id: "sonnet", display_name: "Sonnet", supports_effort: true, supported_effort_levels: ["low", "medium", "high"] },
  { id: "haiku", display_name: "Haiku", supports_effort: false, supported_effort_levels: [] },
];

/** The last Claude model list seen, or the model aliases Claude always accepts. */
export function loadClaudeModels(): AvailableModel[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(claudeModelsFile(), "utf8"));
    if (Array.isArray(parsed)) {
      const models = parsed.filter(
        (entry): entry is AvailableModel =>
          typeof asRecordOrNull(entry)?.id === "string" && typeof asRecordOrNull(entry)?.display_name === "string",
      );
      if (models.length > 0) return models;
    }
  } catch {
    // Use the aliases.
  }
  return CLAUDE_MODEL_ALIASES;
}
