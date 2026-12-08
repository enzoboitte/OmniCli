import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AvailableModel, BridgeCommand, BridgeEventEnvelope, ProviderConfig } from "../types.js";
import { emitSessionUpdate, replaceProtocolEventWriter, setSessionListingDir, writeEvent } from "./events.js";
import {
  catalogEntries,
  catalogReady,
  claudeApiKey,
  configureProviders,
  listedContextWindow,
  providerApiKey,
  resolveCopilotAccountToken,
  setProviderBackendForTests,
  type OpenSessionOptions,
  type ProviderBackend,
  type ProviderPermissionDecision,
} from "./provider_catalog.js";
import { handleProviderCommand, resetProviderSessionsForTests } from "./provider_session.js";
import { setCheckpointStoreForTests } from "./provider_checkpoints.js";
import { readStoredTurns } from "./provider_history.js";
import { clearAgentRun, loadAgentRun, saveAgentRun } from "./agent_run_store.js";
import { setNetworkRetryDelaysForTests } from "./orchestrator.js";
import { claudeModeState } from "./permission_policy.js";

let reviewReply = "";

interface FakeSession {
  options: OpenSessionOptions;
  emit: (event: { type: string; data?: unknown }) => void;
  sent: string[];
  models: string[];
  aborted: number;
  disconnected: boolean;
  permission: (request: Record<string, unknown>) => Promise<ProviderPermissionDecision>;
  /** History compactions, with the model the runtime was on when each ran. */
  compactions: Array<{ params: unknown; model: string | undefined }>;
}

type FakeCompaction = (params: unknown) => { success: boolean; tokensRemoved: number; messagesRemoved: number };

function model(id: string, name: string): AvailableModel {
  return { id, display_name: name, supports_effort: false, supported_effort_levels: [] };
}

function installFakeBackend(copilotSignedIn = true, compact?: FakeCompaction): { sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const backend: ProviderBackend = {
    async copilotModels(endpoint) {
      if (!copilotSignedIn) throw new Error("not signed in");
      if (endpoint.token === "gho_student") return { login: "student", models: [{ id: "gpt-4.1", name: "GPT-4.1" }], api: "https://api.copilot.test" };
      return { login: "me", models: [{ id: "gpt-x", name: "GPT X" }] };
    },
    async byokModels(endpoint) {
      if (endpoint.kind === "librechat") return [{ ...model("agent_a", "Agent A"), contextWindow: 128_000 }];
      throw new Error("unreachable");
    },
    async openSession(options) {
      let handler: (event: { type: string; data?: unknown }) => void = () => {};
      const fake: FakeSession = {
        options,
        emit: (event) => handler(event),
        sent: [],
        models: [options.model],
        aborted: 0,
        disconnected: false,
        permission: options.onPermission,
        compactions: [],
      };
      sessions.push(fake);
      return {
        on: (next) => {
          handler = next;
          return () => {};
        },
        send: async ({ prompt }) => fake.sent.push(prompt),
        sendAndWait: async () => ({ data: { content: reviewReply } }),
        abort: async () => {
          fake.aborted += 1;
        },
        setModel: async (id) => {
          fake.models.push(id);
        },
        disconnect: async () => {
          fake.disconnected = true;
        },
        ...(compact
          ? {
              rpc: {
                history: {
                  compact: async (params?: unknown) => {
                    fake.compactions.push({ params, model: fake.models.at(-1) });
                    return compact(params);
                  },
                },
              },
            }
          : {}),
      };
    },
    async shutdown() {},
  };
  resetProviderSessionsForTests();
  setProviderBackendForTests(backend);
  // The git checkpoints have their own tests: here prompts start without saving the files.
  setCheckpointStoreForTests({ save: () => undefined, restore: async () => ({ can_rewind: false, files_changed: [] }) });
  return { sessions };
}

function captureEvents(t: test.TestContext): BridgeEventEnvelope[] {
  const events: BridgeEventEnvelope[] = [];
  const restoreWriter = replaceProtocolEventWriter((line) => events.push(JSON.parse(line)));
  const previousKey = process.env.LIBRECHAT_API_KEY;
  process.env.LIBRECHAT_API_KEY = "test-key";
  // Saved transcripts, checkpoints and agent runs stay out of the real profile, also those written on shutdown.
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "omnicli-provider-"));
  const previousDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = stateDir;
  t.after(async () => {
    await handleProviderCommand({ command: "shutdown" });
    restoreWriter();
    if (previousKey === undefined) delete process.env.LIBRECHAT_API_KEY;
    else process.env.LIBRECHAT_API_KEY = previousKey;
    await clearAgentRun(process.cwd());
    if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousDir;
    rmSync(stateDir, { recursive: true, force: true });
    resetProviderSessionsForTests();
    setProviderBackendForTests();
    setCheckpointStoreForTests();
  });
  return events;
}

async function startProviderOnlySession(
  t: test.TestContext,
  permissionMode?: "bypassPermissions",
): Promise<{ events: BridgeEventEnvelope[]; session: FakeSession; sessionId: string; sessions: FakeSession[] }> {
  const { sessions } = installFakeBackend();
  const events = captureEvents(t);
  const provider: ProviderConfig = { kind: "librechat", model: "agent_a", base_url: "https://example.test/v1" };
  assert.equal(
    await handleProviderCommand({
      command: "create_session",
      cwd: process.cwd(),
      launch_settings: { provider, ...(permissionMode ? { permission_mode: permissionMode } : {}) },
    }),
    true,
  );
  const connected = events.find((event) => event.event === "connected");
  const session = sessions[0];
  assert.ok(connected && session, "session connected");
  assert.equal(session.options.model, "librechat/agent_a");
  return { events, session, sessionId: connected.session_id as string, sessions };
}

function prompt(sessionId: string, messageUuid: string, text: string): Extract<BridgeCommand, { command: "prompt" }> {
  return { command: "prompt", session_id: sessionId, message_uuid: messageUuid, chunks: [{ kind: "text", value: text }] };
}

function eventNames(events: BridgeEventEnvelope[]): string[] {
  return events.map((event) =>
    event.event === "session_update" ? `update:${(event.update as { type: string }).type}` : event.event,
  );
}

test("a provider turn streams text and completes", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m1", "Hello"));
  assert.deepEqual(session.sent, ["Hello"]);
  session.emit({ type: "assistant.message_delta", data: { messageId: "a1", deltaContent: "Hi" } });
  session.emit({ type: "assistant.message", data: { messageId: "a1", content: "Hi" } });
  session.emit({ type: "assistant.message", data: { messageId: "a2", content: " there" } });
  session.emit({ type: "session.idle", data: {} });

  assert.deepEqual(eventNames(events), [
    "user_message_queued",
    "user_message_started",
    "update:session_status_update",
    "update:agent_response_started",
    "update:agent_message_chunk",
    "update:agent_message_chunk",
    "turn_complete",
    "update:session_status_update",
  ]);
  const chunks = events
    .filter((event) => (event.update as { type?: string } | undefined)?.type === "agent_message_chunk")
    .map((event) => (event.update as { content: { text: string } }).content.text);
  assert.deepEqual(chunks, ["Hi", " there"], "a streamed message is not repeated");
});

test("a provider error ends the turn with turn_error and starts the queued prompt", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  await handleProviderCommand(prompt(sessionId, "m1", "first"));
  await handleProviderCommand(prompt(sessionId, "m2", "second"));
  assert.deepEqual(session.sent, ["first"], "one turn at a time");
  events.length = 0;
  session.emit({ type: "session.error", data: { message: "401 Unauthorized" } });
  session.emit({ type: "session.idle", data: {} });

  const error = events.find((event) => event.event === "turn_error");
  assert.equal(error?.message, "401 Unauthorized");
  assert.equal(error?.queued_turn_count, 1);
  assert.deepEqual(session.sent, ["first", "second"]);
  assert.ok(events.some((event) => event.event === "user_message_started" && event.message_uuid === "m2"));
});

test("/context reports the usage against the window the provider's API exposes", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  assert.equal(session.options.byok[0]?.models[0]?.contextWindow, 128_000);
  session.emit({
    type: "session.usage_info",
    data: { currentTokens: 32_000, tokenLimit: 64_000, systemTokens: 8_000, toolDefinitionsTokens: 4_000, conversationTokens: 20_000, messagesLength: 3 },
  });
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m1", "/context"));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(session.sent, [], "the model is not prompted");
  const text = events
    .filter((event) => (event.update as { type?: string } | undefined)?.type === "agent_message_chunk")
    .map((event) => (event.update as { content: { text: string } }).content.text)
    .join("");
  assert.match(text, /\*\*Tokens:\*\* 32\.0k \/ 128k \(25%\)/);
  assert.match(text, /128,000 tokens, reported by the provider's API/);
  assert.match(text, /\| Messages \(3\) \| 20\.0k \| 15\.6% \|/);

  session.emit({ type: "assistant.usage", data: { model: "agent_a", inputTokens: 90_000, outputTokens: 2_000 } });
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m2", "/context"));
  await new Promise((resolve) => setImmediate(resolve));
  const billed = events
    .filter((event) => (event.update as { type?: string } | undefined)?.type === "agent_message_chunk")
    .map((event) => (event.update as { content: { text: string } }).content.text)
    .join("");
  assert.match(billed, /\*\*Tokens:\*\* 92\.0k \/ 128k \(72%\)/, "the server's own instructions count");
  assert.match(billed, /\| Added by the server \| 60\.0k \|/);
  assert.ok(events.some((event) => event.event === "turn_complete"));

  assert.equal(listedContextWindow({ id: "qwen", context_length: 83_456 }), 83_456);
  assert.equal(listedContextWindow({ id: "local", meta: { n_ctx: 32_768 } }), 32_768);
  // llama.cpp lists the training window, not the `n_ctx` its server runs with: `/props` tells that.
  assert.equal(listedContextWindow({ id: "qwen", meta: { n_ctx_train: 1_048_576 } }), undefined);
  assert.equal(listedContextWindow({ id: "gpt", capabilities: { limits: { max_context_window_tokens: 400_000 } } }), 400_000);
  assert.equal(listedContextWindow({ id: "gpt-4o" }), undefined);
});

test("cancel aborts the active turn and drops queued prompts", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  await handleProviderCommand(prompt(sessionId, "m1", "first"));
  await handleProviderCommand(prompt(sessionId, "m2", "second"));
  events.length = 0;
  await handleProviderCommand({ command: "cancel_turn", session_id: sessionId });
  session.emit({ type: "session.idle", data: { aborted: true } });

  assert.equal(session.aborted, 1);
  assert.deepEqual(events.find((event) => event.event === "turn_interrupt_receipt")?.still_queued, ["m2"]);
  assert.equal(events.find((event) => event.event === "turn_complete")?.terminal_reason, "aborted_streaming");
  assert.deepEqual(session.sent, ["first"]);
});

test("permission requests round-trip through the app", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  events.length = 0;
  const allowed = session.permission({ kind: "shell", toolCallId: "call-1", fullCommandText: "git status", intention: "Check status" });
  const request = events.find((event) => event.event === "permission_request")?.request as {
    tool_call: { tool_call_id: string; kind: string; title: string };
  };
  assert.equal(request.tool_call.tool_call_id, "call-1");
  assert.equal(request.tool_call.kind, "execute");
  assert.equal(request.tool_call.title, "git status");
  await handleProviderCommand({ command: "permission_response", session_id: sessionId, tool_call_id: "call-1", outcome: { outcome: "selected", option_id: "allow_once" } });
  assert.deepEqual(await allowed, { kind: "approve-once" });

  const denied = session.permission({ kind: "write", toolCallId: "call-2", fileName: "a.txt", intention: "Edit a.txt" });
  await handleProviderCommand({ command: "permission_response", session_id: sessionId, tool_call_id: "call-2", outcome: { outcome: "cancelled" } });
  assert.equal((await denied).kind, "reject");
});

test("bypassPermissions approves without asking", async (t) => {
  const { events, session } = await startProviderOnlySession(t, "bypassPermissions");
  events.length = 0;
  assert.deepEqual(await session.permission({ kind: "shell", toolCallId: "call-1" }), { kind: "approve-once" });
  assert.equal(events.length, 0);
});

test("Auto approves alone and Auto + Review follows the reviewer model", async (t) => {
  const { events, session, sessionId } = await startProviderOnlySession(t);
  const connected = events.find((event) => event.event === "connected") as { mode?: { available_modes: { id: string }[] } };
  assert.deepEqual(connected.mode?.available_modes.map((mode) => mode.id), ["default", "auto", "autoReview"]);
  await handleProviderCommand({ command: "set_mode", session_id: sessionId, mode: "auto" });
  const update = [...events].reverse().find((event) => (event.update as { type?: string } | undefined)?.type === "mode_state_update");
  assert.ok(update);
  assert.equal((update.update as { mode: { current_mode_id: string } }).mode.current_mode_id, "auto");
  events.length = 0;
  assert.deepEqual(await session.permission({ kind: "shell", toolCallId: "c1", fullCommandText: "npm test" }), { kind: "approve-once" });
  assert.equal(events.filter((event) => event.event === "permission_request").length, 0);

  await handleProviderCommand({ command: "set_mode", session_id: sessionId, mode: "autoReview" });
  reviewReply = '{"decision": "deny", "reason": "deletes the repository"}';
  const denied = await session.permission({ kind: "shell", toolCallId: "c2", fullCommandText: "rm -rf ." });
  assert.equal(denied.kind, "reject");
  assert.match((denied as { feedback: string }).feedback, /deletes the repository/);
  reviewReply = 'Sure. {"decision": "approve", "reason": "runs the tests"}';
  assert.deepEqual(await session.permission({ kind: "shell", toolCallId: "c3", fullCommandText: "npm test" }), { kind: "approve-once" });
  reviewReply = "no idea";
  const asked = session.permission({ kind: "shell", toolCallId: "c4", fullCommandText: "npm test" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(events.some((event) => event.event === "permission_request"), "an unclear review asks the user");
  await handleProviderCommand({ command: "permission_response", session_id: sessionId, tool_call_id: "c4", outcome: { outcome: "selected", option_id: "allow_once" } });
  assert.deepEqual(await asked, { kind: "approve-once" });
});

test("Claude modes gain Auto + Review after Auto", () => {
  const claude = {
    current_mode_id: "default",
    current_mode_name: "Default",
    available_modes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ],
  };
  const state = claudeModeState(claude, "autoReview");
  assert.deepEqual(state.available_modes.map((mode) => mode.id), ["default", "auto", "autoReview", "plan"]);
  const restricted = claudeModeState({ ...claude, available_modes: claude.available_modes.filter((mode) => mode.id !== "auto") }, "default");
  assert.deepEqual(restricted.available_modes.map((mode) => mode.id), ["default", "autoReview", "plan"]);
  assert.equal(state.current_mode_id, "autoReview");
  assert.equal(claudeModeState({ ...claude, current_mode_id: "plan" }, "autoReview").current_mode_id, "plan");
});

test("a provider without its key reports connection_failed", async (t) => {
  installFakeBackend();
  const events = captureEvents(t);
  const previous = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.OPENAI_API_KEY = previous;
  });
  await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: { provider: { kind: "openai", model: "gpt-x" } } });
  assert.deepEqual(eventNames(events), ["connection_failed"]);
  assert.match(String(events[0]?.message), /^OpenAI: set the OPENAI_API_KEY/);
});

test("Copilot and Claude sign in with an account or a key; local servers take an optional key", async () => {
  const seen: Array<{ name: string; token?: string; apiKey?: string }> = [];
  setProviderBackendForTests({
    async copilotModels(endpoint) {
      seen.push({ name: endpoint.name, ...(endpoint.token ? { token: endpoint.token } : {}) });
      return { login: endpoint.token ? "token-owner" : "me", models: [] };
    },
    async byokModels(endpoint) {
      seen.push({ name: endpoint.name, ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}) });
      return [model("m", "M")];
    },
    openSession: async () => assert.fail("no session"),
    shutdown: async () => {},
  });
  await configureProviders([{ name: "claude-api", kind: "anthropic" }, { name: "gh", kind: "github-copilot", token: "ghp_x" }]);
  assert.equal(claudeApiKey(), undefined, "a Claude account entry keeps the subscription");
  assert.equal(catalogEntries().find((entry) => entry.endpoint.name === "claude-api")?.status.state, "connected");
  assert.deepEqual(seen.find((entry) => entry.name === "gh"), { name: "gh", token: "ghp_x" });
  assert.equal(catalogEntries().find((entry) => entry.endpoint.name === "gh")?.endpoint.account, "token-owner");
  assert.ok(catalogEntries().some((entry) => entry.endpoint.name === "copilot"), "a token entry leaves the signed-in account detected");

  seen.length = 0;
  await configureProviders([
    { name: "claude-api", kind: "anthropic", api_key: "sk-ant-x" },
    { name: "local", kind: "llama-cpp", base_url: "http://gpu:8080/v1" },
    { name: "secured", kind: "ollama", base_url: "http://gpu:11434/v1", api_key: "s" },
  ]);
  assert.equal(claudeApiKey(), "sk-ant-x");
  assert.deepEqual(seen.find((entry) => entry.name === "local"), { name: "local" });
  assert.deepEqual(seen.find((entry) => entry.name === "secured"), { name: "secured", apiKey: "s" });
  setProviderBackendForTests();
});

test("one session switches between Claude and provider models and shares the conversation", async (t) => {
  const { sessions } = installFakeBackend();
  const events = captureEvents(t);
  await handleProviderCommand({
    command: "configure_providers",
    providers: [{ name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k" }],
  });
  await catalogReady();
  assert.equal(await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: {} }), false);

  // The Claude runtime connects: catalog models join its own.
  writeEvent({
    event: "connected",
    session_id: "claude-1",
    cwd: process.cwd(),
    current_model: { resolved_id: "sonnet", display_name_short: "Sonnet", display_name_long: "Sonnet", supports_effort: false, supported_effort_levels: [], is_authoritative: true },
    available_models: [model("sonnet", "Sonnet")],
    mode: null,
    fast_mode_state: "off",
  });
  const connected = events.find((event) => event.event === "connected");
  assert.ok(connected);
  assert.deepEqual(
    (connected.available_models as AvailableModel[]).map((entry) => entry.id),
    ["sonnet", "lc/agent_a", "copilot/gpt-x"],
  );

  // A Claude turn.
  assert.equal(await handleProviderCommand(prompt("claude-1", "m1", "remember 42")), false);
  emitSessionUpdate("claude-1", { type: "agent_message_chunk", content: { type: "text", text: "Noted." } });
  writeEvent({ event: "turn_complete", session_id: "claude-1", queued_turn_count: 0 });

  // Switch to LibreChat: the provider sees the Claude turn.
  events.length = 0;
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "lc/agent_a" }), true);
  const update = events.find((event) => (event.update as { type?: string } | undefined)?.type === "current_model_update");
  assert.ok(update);
  assert.equal((update.update as { current_model: { resolved_id: string } }).current_model.resolved_id, "lc/agent_a");
  const providers = events.find((event) => (event.update as { type?: string } | undefined)?.type === "providers_update");
  assert.ok(providers);
  const statuses = (providers.update as { providers: Array<{ name: string; active: boolean }> }).providers;
  assert.deepEqual(statuses.filter((status) => status.active).map((status) => status.name), ["lc"]);

  const group = sessions[0];
  assert.ok(group);
  assert.equal(group.options.model, "lc/agent_a");
  assert.equal(group.options.copilot?.name, "copilot", "the signed-in Copilot identity hosts the BYOK provider");
  assert.equal(await handleProviderCommand(prompt("claude-1", "m2", "what number?")), true);
  assert.match(group.sent[0] ?? "", /<conversation_context>[\s\S]*User: remember 42[\s\S]*Assistant \(claude\): Noted\.[\s\S]*<\/conversation_context>\n\nwhat number\?$/);
  group.emit({ type: "assistant.message", data: { messageId: "a1", content: "It is 42." } });
  group.emit({ type: "session.idle", data: {} });

  // Copilot models live in the same SDK session: a native switch keeps its history.
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "copilot/gpt-x" }), true);
  assert.equal(sessions.length, 1);
  assert.deepEqual(group.models, ["lc/agent_a", "gpt-x"]);
  assert.equal(await handleProviderCommand(prompt("claude-1", "m3", "again?")), true);
  assert.equal(group.sent[1], "again?", "nothing to replay inside the same SDK session");
  group.emit({ type: "session.idle", data: {} });

  // Back to Claude: it receives only the turns it missed.
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "sonnet" }), false);
  const claudePrompt = prompt("claude-1", "m4", "and now?");
  assert.equal(await handleProviderCommand(claudePrompt), false);
  const injected = claudePrompt.chunks[0]?.value as string;
  assert.match(injected, /User: what number\?/);
  assert.match(injected, /Assistant \(lc\/agent_a\): It is 42\./);
  assert.doesNotMatch(injected, /remember 42/);
  assert.equal(claudePrompt.chunks[1]?.value, "and now?");
});

/** A Claude session whose provider models come from `providers`, switched to `first`. */
async function switchFromClaude(
  t: test.TestContext,
  providers: Extract<BridgeCommand, { command: "configure_providers" }>["providers"],
  first: string,
  compact?: FakeCompaction,
): Promise<{ events: BridgeEventEnvelope[]; sessions: FakeSession[] }> {
  const { sessions } = installFakeBackend(true, compact);
  const events = captureEvents(t);
  await handleProviderCommand({ command: "configure_providers", providers });
  await catalogReady();
  await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: {} });
  writeEvent({
    event: "connected",
    session_id: "claude-1",
    cwd: process.cwd(),
    current_model: { resolved_id: "sonnet", display_name_short: "Sonnet", display_name_long: "Sonnet", supports_effort: false, supported_effort_levels: [], is_authoritative: true },
    available_models: [model("sonnet", "Sonnet")],
    mode: null,
    fast_mode_state: "off",
  });
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: first }), true);
  return { events, sessions };
}

function notices(events: BridgeEventEnvelope[]): string[] {
  return events
    .map((event) => event.update as { type?: string; message?: string } | undefined)
    .filter((update) => update?.type === "system_notice_update")
    .map((update) => update?.message ?? "");
}

test("switching to a model with a smaller window compacts the conversation first, on the current model", async (t) => {
  const { events, sessions } = await switchFromClaude(
    t,
    [{ name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k", context_window: 1_000_000 }],
    "lc/agent_a",
    () => ({ success: true, tokensRemoved: 150_000, messagesRemoved: 12 }),
  );
  const group = sessions[0];
  assert.ok(group);
  assert.equal(group.options.shaping?.window, 1_000_000, "the configured window overrides the 128k the provider lists");
  group.emit({ type: "session.usage_info", data: { currentTokens: 200_000, tokenLimit: 1_000_000, messagesLength: 40 } });

  events.length = 0;
  // GPT X reports no window: it gets the default one.
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "copilot/gpt-x" }), true);
  assert.equal(sessions.length, 1, "the SDK session keeps its compacted history");
  assert.deepEqual(group.compactions, [{ params: { trigger: "model_switch", tokenLimit: 130_000 }, model: "lc/agent_a" }]);
  assert.deepEqual(group.models, ["lc/agent_a", "gpt-x"]);
  assert.ok(notices(events).some((message) => /compacted/i.test(message) && message.includes("130k")), notices(events).join("\n"));
  assert.ok(notices(events).some((message) => message.includes("1M → 130k")), notices(events).join("\n"));
  const usage = events.filter((event) => event.event === "context_usage").at(-1);
  assert.deepEqual(usage && { percentage: usage.percentage, window: usage.window_tokens }, { percentage: 38, window: 130_000 });

  // The status bar's request names the window too.
  await handleProviderCommand({ command: "get_context_usage", session_id: "claude-1" });
  assert.equal(events.filter((event) => event.event === "context_usage").at(-1)?.window_tokens, 130_000);
});

test("a conversation that still does not fit the smaller window moves to a fresh runtime", async (t) => {
  const { sessions } = await switchFromClaude(
    t,
    [{ name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k", context_window: 1_000_000 }],
    "lc/agent_a",
    () => ({ success: true, tokensRemoved: 10_000, messagesRemoved: 1 }),
  );
  const group = sessions[0];
  assert.ok(group);
  group.emit({ type: "session.usage_info", data: { currentTokens: 400_000, tokenLimit: 1_000_000, messagesLength: 80 } });
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "copilot/gpt-x" }), true);
  assert.equal(group.compactions.length, 1);
  assert.deepEqual(group.models, ["lc/agent_a"], "the oversized history never reaches the smaller model");
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1]?.options.model, "gpt-x");
  assert.equal(group.disconnected, true);
});

test("a model with a small window gets a runtime shaped to it, with a bounded excerpt of the conversation", async (t) => {
  const { events, sessions } = await switchFromClaude(
    t,
    [
      { name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k" },
      { name: "tiny", kind: "librechat", base_url: "https://tiny.test/v1", api_key: "k", context_window: 16_000 },
    ],
    "lc/agent_a",
  );
  const group = sessions[0];
  assert.ok(group);
  assert.equal(group.options.shaping?.tier, "full");
  assert.equal(await handleProviderCommand(prompt("claude-1", "m1", "x".repeat(50_000))), true);
  group.emit({ type: "assistant.message", data: { messageId: "a1", content: "y".repeat(50_000) } });
  group.emit({ type: "session.idle", data: {} });

  events.length = 0;
  assert.equal(await handleProviderCommand({ command: "set_model", session_id: "claude-1", model: "tiny/agent_a" }), true);
  assert.equal(sessions.length, 2, "a smaller tier reopens the runtime with the shaped prompt");
  const small = sessions[1];
  assert.ok(small);
  assert.equal(small.options.shaping?.tier, "minimal");
  assert.equal(small.options.shaping?.projectSkillsOnly, true);
  assert.equal(small.options.shaping?.deferThreshold, 0, "MCP tools wait behind tool search");
  assert.ok(notices(events).some((message) => message.includes("128k → 16k") && /project skills only/.test(message)), notices(events).join("\n"));

  assert.equal(await handleProviderCommand(prompt("claude-1", "m2", "next")), true);
  const sent = small.sent[0] ?? "";
  assert.match(sent, /<conversation_context>[\s\S]*<\/conversation_context>\n\nnext$/);
  assert.ok(sent.length < 16_000 * 3.5 * 0.2, `the excerpt fits the small window (${sent.length} chars)`);
});

test("a new session opens on the saved provider model without Claude, and on Claude once it is gone", async (t) => {
  const { sessions } = installFakeBackend();
  const events = captureEvents(t);
  await handleProviderCommand({
    command: "configure_providers",
    providers: [{ name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k" }],
  });
  assert.equal(
    await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: { start_model: "lc/agent_a" } }),
    true,
  );
  const connected = events.find((event) => event.event === "connected");
  assert.ok(connected);
  assert.equal((connected.current_model as { resolved_id: string }).resolved_id, "lc/agent_a");
  assert.equal(sessions[0]?.options.model, "lc/agent_a");
  const ids = (connected.available_models as AvailableModel[]).map((entry) => entry.id);
  assert.ok(ids.indexOf("lc/agent_a") > 0, "Claude models stay on offer before the catalog ones");

  const launch: Extract<BridgeCommand, { command: "create_session" }> = {
    command: "create_session",
    cwd: process.cwd(),
    launch_settings: { start_model: "lc/removed" },
  };
  const started = Date.now();
  assert.equal(await handleProviderCommand(launch), false, "a missing model falls back to Claude");
  assert.ok(Date.now() - started < 1000, "a settled catalog does not wait");
  assert.equal(launch.launch_settings.start_model, undefined, "Claude never sees start_model");
});

test("a Copilot account without runtime models is served straight from the Copilot API", async (t) => {
  const { sessions } = installFakeBackend();
  const events = captureEvents(t);
  await handleProviderCommand({
    command: "configure_providers",
    providers: [{ name: "stu", kind: "github-copilot", token: "gho_student" }],
  });
  assert.equal(
    await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: { start_model: "stu/gpt-4.1" } }),
    true,
  );
  assert.ok(events.some((event) => event.event === "connected"));
  const options = sessions[0]?.options;
  assert.equal(options?.model, "stu/gpt-4.1");
  assert.equal(options?.copilot?.name, "copilot", "the runtime identity stays the signed-in account");
  const direct = options?.byok.find((entry) => entry.endpoint.name === "stu");
  assert.equal(direct?.endpoint.copilotApi, "https://api.copilot.test");
  assert.equal(direct?.endpoint.token, "gho_student");
});

test("provider keys and account tokens come from the environment", async () => {
  assert.equal(providerApiKey({ kind: "librechat", model: "a" }, { LIBRECHAT_API_KEY: " k " }), "k");
  assert.equal(providerApiKey({ kind: "openai", model: "a", api_key_env: "MY_KEY" }, { MY_KEY: "x" }), "x");
  assert.throws(() => providerApiKey({ kind: "openai", model: "a" }, {}), /OPENAI_API_KEY/);
  assert.equal(providerApiKey({ kind: "ollama", model: "a" }, {}), undefined);

  assert.equal(
    await resolveCopilotAccountToken("work-account", { OMNICLI_GITHUB_TOKEN_WORK_ACCOUNT: "tok" }, async () => "gh"),
    "tok",
  );
  assert.equal(await resolveCopilotAccountToken("me", {}, async () => "gh-token\n"), "gh-token");
  await assert.rejects(
    resolveCopilotAccountToken("me", {}, async () => {
      throw new Error("not logged in");
    }),
    /OMNICLI_GITHUB_TOKEN_ME/,
  );
});

// --- Agent mode -----------------------------------------------------------------------------

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function callTool(session: FakeSession, name: string, args: unknown): Promise<{ textResultForLlm: string; resultType: string }> {
  const tool = session.options.tools?.find((entry) => entry.name === name);
  assert.ok(tool, `${name} is defined`);
  return tool.handler(args);
}

function lastRun(events: BridgeEventEnvelope[]): { phase: string; tasks: Array<{ id: string; status: string; report?: string }> } | undefined {
  const update = events.filter((event) => (event.update as { type?: string } | undefined)?.type === "agent_run_update").at(-1)?.update;
  return (update as { run: { phase: string; tasks: Array<{ id: string; status: string; report?: string }> } } | undefined)?.run;
}

async function startAgentSession(t: test.TestContext) {
  const started = await startProviderOnlySession(t, "bypassPermissions");
  await handleProviderCommand({ command: "set_execution_mode", session_id: started.sessionId, execution_mode: "agent" });
  const update = started.events.filter((event) => (event.update as { type?: string } | undefined)?.type === "execution_mode_update").at(-1);
  assert.ok(update);
  assert.equal((update.update as { execution_mode: string }).execution_mode, "agent");
  return started;
}

test("agent mode plans read-only, runs each task in a fresh worker and summarizes without tools", async (t) => {
  const { events, sessionId, sessions } = await startAgentSession(t);
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m1", "Add a greeting command"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const orchestrator = sessions[1] as FakeSession;
  assert.deepEqual(orchestrator.options.availableTools, ["view", "grep", "glob", "create_todo", "dispatch_worker", "validate_task", "answer_directly"]);
  assert.deepEqual((await orchestrator.permission({ kind: "write", fileName: "src/a.rs" })).kind, "reject", "the orchestrator cannot write");
  assert.equal((await orchestrator.permission({ kind: "shell", fullCommandText: "rm -rf ." })).kind, "reject", "the orchestrator cannot run commands");
  assert.match(orchestrator.sent[0] as string, /Add a greeting command[\s\S]*<\/todo_state>$/, "the Todo state ends the message");

  await callTool(orchestrator, "create_todo", { tasks: [
    { id: "t1", objective: "Add the greet function", files: ["src/greet.rs"], depends_on: [] },
    { id: "t2", objective: "Wire greet into the CLI", files: ["src/main.rs"], depends_on: ["t1"] },
  ] });
  assert.match((await callTool(orchestrator, "dispatch_worker", { task_id: "t2", objective: "Call greet() from main" })).textResultForLlm, /starts once t1/, "dependencies come first");
  orchestrator.emit({ type: "session.idle", data: {} });

  await waitFor(() => sessions.length === 3, "the first worker");
  const first = sessions[2] as FakeSession;
  assert.equal(first.options.availableTools, undefined, "workers keep every tool");
  assert.match(first.sent[0] as string, /Add the greet function[\s\S]*Files of this task: src\/greet\.rs/);
  first.emit({ type: "tool.execution_start", data: { toolCallId: "w1", toolName: "create", arguments: { path: "src/greet.rs" } } });
  first.emit({ type: "assistant.message", data: { messageId: "r1", content: "STATUS: done\nACTIONS:\n- created greet() in src/greet.rs" } });
  first.emit({ type: "session.idle", data: {} });

  await waitFor(() => orchestrator.sent.length === 2, "the first report");
  assert.ok(first.disconnected, "a worker's session closes with its task");
  assert.match(orchestrator.sent[1] as string, /<worker_report task="t1"[\s\S]*created greet\(\)[\s\S]*<\/todo_state>$/);
  assert.equal(sessions.length, 3, "a task waits for the validation of its dependencies");
  assert.match((await callTool(orchestrator, "validate_task", { task_id: "t1", approved: true })).textResultForLlm, /Started: t2/);
  orchestrator.emit({ type: "session.idle", data: {} });

  await waitFor(() => sessions.length === 4, "the second worker");
  const second = sessions[3] as FakeSession;
  assert.equal(second.sent.length, 1, "a worker starts from an empty history");
  assert.match(second.sent[0] as string, /Call greet\(\) from main/, "the orchestrator's brief reaches the worker");
  assert.match(second.sent[0] as string, /created greet\(\) in src\/greet\.rs/, "the report of the task it depends on is injected");
  second.emit({ type: "assistant.message", data: { messageId: "r2", content: "STATUS: done\nVERIFICATION:\n- cargo test: ok" } });
  second.emit({ type: "session.idle", data: {} });

  await waitFor(() => orchestrator.sent.length === 3, "the second report");
  await callTool(orchestrator, "validate_task", { task_id: "t2", approved: true });
  orchestrator.emit({ type: "session.idle", data: {} });

  await waitFor(() => sessions.length === 5, "the summary");
  const summary = sessions[4] as FakeSession;
  assert.deepEqual(summary.options.availableTools, [], "the summary runs without tools");
  assert.match(summary.sent[0] as string, /cargo test: ok/);
  summary.emit({ type: "assistant.message_delta", data: { messageId: "s1", deltaContent: "Added greet()." } });
  summary.emit({ type: "session.idle", data: {} });

  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the end of the turn");
  const chunks = events
    .filter((event) => (event.update as { type?: string } | undefined)?.type === "agent_message_chunk")
    .map((event) => (event.update as { content: { text: string } }).content.text);
  assert.deepEqual(chunks, ["Added greet()."], "only the summary reaches the conversation");
  const run = lastRun(events);
  assert.equal(run?.phase, "done");
  assert.deepEqual(run?.tasks.map((task) => task.status), ["validated", "validated"]);
});

test("agent mode stops a worker past its tool-call limit and reports it", async (t) => {
  const { sessionId, sessions } = await startAgentSession(t);
  await handleProviderCommand(prompt(sessionId, "m1", "Refactor everything"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const orchestrator = sessions[1] as FakeSession;
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "t1", objective: "Refactor", files: ["src/lib.rs"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length === 3, "the worker");
  const worker = sessions[2] as FakeSession;
  const preToolUse = worker.options.hooks?.onPreToolUse;
  assert.ok(preToolUse);
  for (let call = 0; call < 50; call += 1) {
    worker.emit({ type: "tool.execution_start", data: { toolCallId: `c${call}`, toolName: "bash", arguments: { command: "ls" } } });
  }
  assert.equal(preToolUse({ toolName: "bash", toolArgs: {} })?.permissionDecision, "deny", "calls past the limit are denied");
  assert.ok(worker.aborted >= 1, "a worker that keeps calling tools is stopped");
  worker.emit({ type: "session.idle", data: { aborted: true } });
  await waitFor(() => orchestrator.sent.length === 2, "the report");
  assert.match(orchestrator.sent[1] as string, /stopped after \d+ tool calls/);
});

test("agent mode waits out network errors: the orchestrator keeps its tools and a cut-off worker attempt does not count", async (t) => {
  setNetworkRetryDelaysForTests([1, 1, 1]);
  t.after(() => setNetworkRetryDelaysForTests());
  const { events, sessionId, sessions } = await startAgentSession(t);
  await handleProviderCommand(prompt(sessionId, "m1", "Add a greeting command"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const cut = sessions[1] as FakeSession;
  cut.emit({ type: "session.error", data: { message: "fetch failed: ECONNRESET" } });
  cut.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length === 3, "a fresh orchestrator once the network is back");
  const orchestrator = sessions[2] as FakeSession;
  assert.ok(orchestrator.options.availableTools?.includes("create_todo"), "a network error does not switch the orchestrator to JSON actions");
  assert.match(orchestrator.sent[0] as string, /Add a greeting command/, "the fresh session still has the request");

  await callTool(orchestrator, "create_todo", { tasks: [{ id: "t1", objective: "Add greet()", files: ["src/lib.rs"], depends_on: [] }] });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length === 4, "the worker");
  const failing = sessions[3] as FakeSession;
  failing.emit({ type: "session.error", data: { message: "503 Service Unavailable" } });
  failing.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length === 5, "the same task in a fresh worker");
  assert.match(sessions[4]?.sent[0] ?? "", /# Your task \(t1\)/);
  assert.equal(orchestrator.sent.length, 1, "the orchestrator gets no report of a cut-off attempt");
  assert.equal(lastRun(events)?.tasks[0]?.status, "in_progress");
  assert.equal((lastRun(events)?.tasks[0] as { attempts?: number } | undefined)?.attempts, 1, "the cut-off attempt does not count");

  await handleProviderCommand({ command: "cancel_turn", session_id: sessionId });
  for (const session of sessions.slice(2)) session.emit({ type: "session.idle", data: { aborted: true } });
  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the stopped run");
});

test("agent mode stops retrying once the network stays down and keeps the run to resume", async (t) => {
  setNetworkRetryDelaysForTests([1]);
  t.after(() => setNetworkRetryDelaysForTests());
  const { events, sessionId, sessions } = await startAgentSession(t);
  await handleProviderCommand(prompt(sessionId, "m1", "Add a greeting command"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const orchestrator = sessions[1] as FakeSession;
  await callTool(orchestrator, "create_todo", { tasks: [{ id: "t1", objective: "Add greet()", files: ["src/lib.rs"], depends_on: [] }] });
  orchestrator.emit({ type: "session.error", data: { message: "connect ECONNREFUSED 127.0.0.1:8080" } });
  orchestrator.emit({ type: "session.idle", data: {} });
  await waitFor(() => sessions.length >= 3, "the retry");
  const retried = sessions.find((session, index) => index >= 2 && session.options.availableTools?.includes("create_todo")) as FakeSession;
  retried.emit({ type: "session.error", data: { message: "connect ECONNREFUSED 127.0.0.1:8080" } });
  retried.emit({ type: "session.idle", data: {} });
  for (const session of sessions.slice(2)) if (session !== retried) session.emit({ type: "session.idle", data: { aborted: true } });
  await waitFor(() => events.some((event) => event.event === "turn_error"), "the failed run");
  assert.match(String(events.find((event) => event.event === "turn_error")?.message), /ECONNREFUSED[\s\S]*1 network retries/);
  const saved = await loadAgentRun(process.cwd());
  assert.equal(saved?.state, "interrupted", "the run stays saved for the next message");
  assert.deepEqual(saved?.tasks.map((task) => task.id), ["t1"]);
});

test("agent mode ends a run whose orchestrator makes no progress", async (t) => {
  const { events, sessionId, sessions } = await startAgentSession(t);
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m1", "Do something"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const orchestrator = sessions[1] as FakeSession;
  const inspectOnly = () => {
    orchestrator.emit({ type: "tool.execution_start", data: { toolCallId: "v", toolName: "view", arguments: { path: "src" } } });
    orchestrator.emit({ type: "session.idle", data: {} });
  };
  inspectOnly();
  for (let turn = 2; turn <= 3; turn += 1) {
    await waitFor(() => orchestrator.sent.length === turn, `nudge ${turn}`);
    assert.match(orchestrator.sent[turn - 1] as string, /Call create_todo now[\s\S]*<\/todo_state>$/);
    inspectOnly();
  }
  await waitFor(() => events.some((event) => event.event === "turn_error"), "the failed turn");
  assert.equal(orchestrator.sent.length, 3, "no orchestrator turn past the idle limit");
  assert.equal(sessions.length, 2, "no worker or summary runs without a Todo");
  const error = events.find((event) => event.event === "turn_error");
  assert.match(String(error?.message), /no progress/);
  assert.equal(error?.recoverable, true, "the session takes the next prompt after a failed run");
  assert.equal(lastRun(events)?.phase, "failed");
});

test("an interrupted agent run is announced, resumes with /agent-resume where it stopped, and /agent-discard drops it", async (t) => {
  const { events, sessions } = await startProviderOnlySession(t, "bypassPermissions");
  const task = (id: string, status: "validated" | "in_progress" | "pending", depends_on: string[] = []) => ({
    id, objective: `Task ${id}`, depends_on, files: [`src/${id}.js`], status, attempts: status === "pending" ? 0 : 1,
    ...(status === "validated" ? { report: "STATUS: done" } : {}),
  });
  await saveAgentRun({
    version: 1, cwd: process.cwd(), session_id: "old", request: "Port the app", state: "running", saved_at: Date.now(),
    tasks: [task("a", "validated"), task("b", "in_progress"), task("c", "pending", ["b"])], briefs: {},
  });
  await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: { provider: { kind: "librechat", model: "agent_a", base_url: "https://example.test/v1" } } });
  const reopened = events.filter((event) => event.event === "connected" || event.event === "session_replaced").at(-1);
  const sessionId = reopened?.session_id as string;
  const notice = events.find((event) => (event.update as { type?: string } | undefined)?.type === "system_notice_update");
  assert.match((notice?.update as { message?: string } | undefined)?.message ?? "", /1\/3 tasks validated[\s\S]*\/agent-resume[\s\S]*\/agent-discard/, "a new session offers to resume the run");

  await handleProviderCommand({ command: "set_execution_mode", session_id: sessionId, execution_mode: "agent" });
  await handleProviderCommand(prompt(sessionId, "m0", "Write the docs"));
  await waitFor(() => events.some((event) => event.event === "turn_error"), "the refused prompt");
  assert.match(String(events.find((event) => event.event === "turn_error")?.message), /another conversation[\s\S]*\/agent-resume/);
  assert.equal((await loadAgentRun(process.cwd()))?.request, "Port the app", "a prompt of another conversation does not overwrite the saved run");

  const opened = sessions.length;
  await handleProviderCommand(prompt(sessionId, "m1", "/agent-resume"));
  await waitFor(() => sessions.length === opened + 2, "the orchestrator and the worker of the cut-off task");
  const mode = events.filter((event) => (event.update as { type?: string } | undefined)?.type === "execution_mode_update").at(-1);
  assert.equal((mode?.update as { execution_mode?: string } | undefined)?.execution_mode, "agent", "resuming switches to agent mode");
  assert.match(sessions.slice(opened).map((session) => session.sent[0] ?? "").join("\n"), /# Your task \(b\)/, "only b restarts: a stays validated and c waits for b");
  assert.equal(lastRun(events)?.tasks.find((entry) => entry.id === "a")?.status, "validated");
  await handleProviderCommand({ command: "cancel_turn", session_id: sessionId });
  for (const session of sessions.slice(opened)) session.emit({ type: "session.idle", data: { aborted: true } });
  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the stopped run");
  assert.equal((await loadAgentRun(process.cwd()))?.state, "interrupted", "a stopped run stays saved");

  await handleProviderCommand(prompt(sessionId, "m2", "/agent-discard"));
  await waitFor(() => events.filter((event) => event.event === "turn_complete").length === 2, "the discard");
  assert.equal(await loadAgentRun(process.cwd()), undefined);
});

test("reopening the conversation of an interrupted agent run shows its Todo, and the next message continues it", async (t) => {
  const { events, session, sessionId, sessions } = await startProviderOnlySession(t, "bypassPermissions");
  await handleProviderCommand(prompt(sessionId, "m0", "Hello"));
  session.emit({ type: "assistant.message", data: { messageId: "a0", content: "Hi" } });
  session.emit({ type: "session.idle", data: {} });
  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the stored turn");
  const task = (id: string, status: "validated" | "in_progress" | "pending", depends_on: string[] = []) => ({
    id, objective: `Task ${id}`, depends_on, files: [`src/${id}.js`], status, attempts: status === "pending" ? 0 : 1,
    ...(status === "validated" ? { report: "STATUS: done" } : {}),
  });
  await saveAgentRun({
    version: 1, cwd: process.cwd(), session_id: sessionId, request: "Port the app", state: "interrupted", saved_at: Date.now(),
    tasks: [task("a", "validated"), task("b", "in_progress"), task("c", "pending", ["b"])], briefs: {},
  });

  events.length = 0;
  const provider: ProviderConfig = { kind: "librechat", model: "agent_a", base_url: "https://example.test/v1" };
  await handleProviderCommand({ command: "resume_session", session_id: sessionId, launch_settings: { provider, permission_mode: "bypassPermissions" } });
  await waitFor(() => lastRun(events) !== undefined, "the saved Todo");
  const mode = events.filter((event) => (event.update as { type?: string } | undefined)?.type === "execution_mode_update").at(-1);
  assert.equal((mode?.update as { execution_mode?: string } | undefined)?.execution_mode, "agent", "the conversation returns to agent mode");
  assert.equal(lastRun(events)?.phase, "cancelled");
  assert.deepEqual(lastRun(events)?.tasks.map((entry) => `${entry.id}:${entry.status}`), ["a:validated", "b:in_progress", "c:pending"]);

  const opened = sessions.length;
  await handleProviderCommand(prompt(sessionId, "m1", "pick up where you stopped"));
  await waitFor(() => sessions.length === opened + 2, "the orchestrator and the worker of the cut-off task");
  const first = sessions.slice(opened).map((entry) => entry.sent[0] ?? "");
  assert.match(first.join("\n"), /<user_request>\nPort the app\n<\/user_request>\n<user_follow_up>\npick up where you stopped\n<\/user_follow_up>/, "the message continues the saved request");
  assert.match(first.join("\n"), /# Your task \(b\)/, "only the cut-off task restarts");
  assert.equal(lastRun(events)?.tasks.find((entry) => entry.id === "a")?.status, "validated", "validated work is kept");
  assert.equal((await loadAgentRun(process.cwd()))?.request, "Port the app", "the saved run is not replaced by a new plan");
  await handleProviderCommand({ command: "cancel_turn", session_id: sessionId });
  for (const entry of sessions.slice(opened)) entry.emit({ type: "session.idle", data: { aborted: true } });
  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the stopped run");
});

test("resuming a conversation only a provider model answered reopens it on that model, without --provider", async (t) => {
  const { sessions } = installFakeBackend();
  const events = captureEvents(t);
  await handleProviderCommand({
    command: "configure_providers",
    providers: [{ name: "lc", kind: "librechat", base_url: "https://example.test/v1", api_key: "k" }],
  });
  await handleProviderCommand({ command: "create_session", cwd: process.cwd(), launch_settings: { start_model: "lc/agent_a" } });
  const sessionId = String(events.find((event) => event.event === "connected")?.session_id);
  await handleProviderCommand(prompt(sessionId, "m0", "Hello"));
  sessions[0]?.emit({ type: "assistant.message", data: { messageId: "a0", content: "Hi" } });
  sessions[0]?.emit({ type: "session.idle", data: {} });
  await waitFor(() => events.some((event) => event.event === "turn_complete"), "the stored turn");
  await saveAgentRun({
    version: 1, cwd: process.cwd(), session_id: sessionId, request: "Port the app", state: "interrupted", saved_at: Date.now(),
    tasks: [{ id: "a", objective: "Task a", depends_on: [], files: ["src/a.js"], status: "in_progress", attempts: 1 }], briefs: {},
  });

  // An earlier reopening went through Claude: it left a Claude session of this id that never answered.
  setSessionListingDir(process.cwd());
  t.after(() => setSessionListingDir(undefined));
  writeClaudeSession(sessionId, false);

  events.length = 0;
  const resume: Extract<BridgeCommand, { command: "resume_session" }> = { command: "resume_session", session_id: sessionId, launch_settings: {} };
  assert.equal(await handleProviderCommand(resume), true, "Claude does not resume it");
  const connected = events.find((event) => event.event === "connected" || event.event === "session_replaced");
  assert.ok(connected);
  assert.equal(connected.session_id, sessionId);
  assert.equal((connected.current_model as { resolved_id: string }).resolved_id, "lc/agent_a");
  assert.ok((connected.mode as { available_modes: { id: string }[] }).available_modes.some((mode) => mode.id === "auto"), "the provider's Auto mode is offered");
  const commands = events.map((event) => event.update as { type?: string; commands?: { name: string }[] } | undefined)
    .find((update) => update?.type === "available_commands_update")?.commands?.map((command) => command.name) ?? [];
  assert.ok(commands.includes("agent-resume") && commands.includes("agent-discard"), commands.join(", "));
  await waitFor(() => lastRun(events) !== undefined, "the saved Todo");
  assert.deepEqual(lastRun(events)?.tasks.map((entry) => `${entry.id}:${entry.status}`), ["a:in_progress"]);

  writeClaudeSession(sessionId, true);
  assert.equal(
    await handleProviderCommand({ command: "resume_session", session_id: sessionId, launch_settings: {} }),
    false,
    "a conversation Claude answered in is Claude's to resume",
  );
});

/** A Claude transcript of `sessionId` in the test profile, with a reply of Claude when `answered`. */
function writeClaudeSession(sessionId: string, answered: boolean): void {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR as string, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const base = { sessionId, cwd: process.cwd(), isSidechain: false, userType: "external", timestamp: new Date().toISOString() };
  const lines: Record<string, unknown>[] = [{ ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Hello" } }];
  if (answered) {
    lines.push({ ...base, type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", model: "claude-sonnet", content: [{ type: "text", text: "Hi" }] } });
  }
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

test("/rewind goes back to a saved prompt: earlier turns stay, the prompt returns to the input, files follow on request", async (t) => {
  const { events, session, sessionId, sessions } = await startProviderOnlySession(t);
  for (const [uuid, question, answer] of [["m1", "First question", "First answer"], ["m2", "Second question", "Second answer"]] as const) {
    await handleProviderCommand(prompt(sessionId, uuid, question));
    session.emit({ type: "assistant.message", data: { messageId: `a-${uuid}`, content: answer } });
    session.emit({ type: "session.idle", data: {} });
  }

  events.length = 0;
  await handleProviderCommand({ command: "get_rewind_targets", session_id: sessionId });
  const listed = events.find((event) => event.event === "rewind_targets");
  assert.ok(listed);
  assert.deepEqual(
    (listed.targets as Array<{ uuid: string; input_text: string }>).map((target) => [target.uuid, target.input_text]),
    [["m2", "Second question"], ["m1", "First question"]],
  );

  events.length = 0;
  await handleProviderCommand({ command: "rewind", session_id: sessionId, target_user_message_id: "m2", restore_mode: "conversation", launch_settings: {} });
  const replaced = events.find((event) => event.event === "session_replaced");
  assert.ok(replaced, "the app replays the shortened conversation");
  assert.equal(replaced.session_id, sessionId);
  assert.equal(replaced.restored_input, "Second question");
  const replayed = JSON.stringify(replaced.history_updates);
  assert.ok(replayed.includes("First question") && replayed.includes("First answer"));
  assert.ok(!replayed.includes("Second"), "the rewound turn and its answer are gone");
  assert.ok(!events.some((event) => event.event === "rewind_result"), "a conversation rewind touches no file");
  assert.deepEqual(readStoredTurns(sessionId).map((turn) => turn.text), ["First question", "First answer"]);

  const fresh = sessions.at(-1);
  assert.ok(fresh && fresh !== session && session.disconnected, "a fresh runtime forgets the later turns");
  await handleProviderCommand(prompt(sessionId, "m3", "Try again"));
  const sent = fresh.sent.at(-1) ?? "";
  assert.ok(sent.includes("First answer") && sent.endsWith("Try again") && !sent.includes("Second"));
  fresh.emit({ type: "session.idle", data: {} });

  const restored: string[] = [];
  setCheckpointStoreForTests({
    save: () => undefined,
    restore: async (_session, _cwd, turnId) => {
      restored.push(turnId);
      return { can_rewind: true, files_changed: ["src/app.ts"], insertions: 2, deletions: 1 };
    },
  });
  events.length = 0;
  await handleProviderCommand({ command: "rewind", session_id: sessionId, target_user_message_id: "m1", restore_mode: "both", launch_settings: {} });
  assert.deepEqual(restored, ["m1"], "the files go back to before that prompt");
  assert.deepEqual(eventNames(events).filter((name) => !name.startsWith("update:")), ["session_replaced", "rewind_result"]);
  const result = events.find((event) => event.event === "rewind_result");
  assert.ok(result);
  assert.equal(result.status, "success");
  assert.deepEqual((result.file_result as { files_changed: string[] }).files_changed, ["src/app.ts"]);
  assert.equal(events.find((event) => event.event === "session_replaced")?.restored_input, "First question");
  assert.deepEqual(readStoredTurns(sessionId), []);
});
