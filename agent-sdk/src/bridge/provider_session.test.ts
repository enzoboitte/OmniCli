import assert from "node:assert/strict";
import test from "node:test";
import type { AvailableModel, BridgeCommand, BridgeEventEnvelope, ProviderConfig } from "../types.js";
import { emitSessionUpdate, replaceProtocolEventWriter, writeEvent } from "./events.js";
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
}

function model(id: string, name: string): AvailableModel {
  return { id, display_name: name, supports_effort: false, supported_effort_levels: [] };
}

function installFakeBackend(copilotSignedIn = true): { sessions: FakeSession[] } {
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
      };
    },
    async shutdown() {},
  };
  resetProviderSessionsForTests();
  setProviderBackendForTests(backend);
  return { sessions };
}

function captureEvents(t: test.TestContext): BridgeEventEnvelope[] {
  const events: BridgeEventEnvelope[] = [];
  const restoreWriter = replaceProtocolEventWriter((line) => events.push(JSON.parse(line)));
  const previousKey = process.env.LIBRECHAT_API_KEY;
  process.env.LIBRECHAT_API_KEY = "test-key";
  t.after(async () => {
    await handleProviderCommand({ command: "shutdown" });
    restoreWriter();
    if (previousKey === undefined) delete process.env.LIBRECHAT_API_KEY;
    else process.env.LIBRECHAT_API_KEY = previousKey;
    resetProviderSessionsForTests();
    setProviderBackendForTests();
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
  assert.equal(listedContextWindow({ id: "local", meta: { n_ctx_train: 32_768 } }), 32_768);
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
  assert.equal((update?.update as { mode: { current_mode_id: string } }).mode.current_mode_id, "auto");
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
  assert.deepEqual(orchestrator.options.availableTools, ["view", "grep", "glob", "create_todo", "dispatch_worker", "validate_task"]);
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

test("agent mode ends a run whose orchestrator makes no progress", async (t) => {
  const { events, sessionId, sessions } = await startAgentSession(t);
  events.length = 0;
  await handleProviderCommand(prompt(sessionId, "m1", "Do something"));
  await waitFor(() => sessions.length === 2, "the orchestrator");
  const orchestrator = sessions[1] as FakeSession;
  orchestrator.emit({ type: "session.idle", data: {} });
  for (let turn = 2; turn <= 3; turn += 1) {
    await waitFor(() => orchestrator.sent.length === turn, `nudge ${turn}`);
    assert.match(orchestrator.sent[turn - 1] as string, /Call create_todo now[\s\S]*<\/todo_state>$/);
    orchestrator.emit({ type: "session.idle", data: {} });
  }
  await waitFor(() => events.some((event) => event.event === "turn_error"), "the failed turn");
  assert.equal(orchestrator.sent.length, 3, "no orchestrator turn past the idle limit");
  assert.equal(sessions.length, 2, "no worker or summary runs without a Todo");
  assert.match(String(events.find((event) => event.event === "turn_error")?.message), /no progress/);
  assert.equal(lastRun(events)?.phase, "failed");
});
