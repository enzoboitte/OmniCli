import { ArtifactFilter } from "./artifact_filter.js";
import { randomUUID } from "node:crypto";
import type {
  AccountInfo,
  AvailableModel,
  BridgeCommand,
  BridgeEvent,
  CurrentModel,
  EffortLevel,
  ExecutionMode,
  McpServerStatus,
  ModeState,
  PermissionOutcome,
  ProviderConfig,
  QuestionOutcome,
  ProviderStatus,
  RewindFilesResult,
  RewindTarget,
  SessionLaunchSettings,
  SessionUpdate,
  SettingsResult,
  StructuredModelUsageWindow,
  ToolCall,
} from "../types.js";
import { emitQuestionRequestEvent, emitSessionUpdate, listCurrentSessions, setBridgeEventTap, slashError, writeEvent } from "./events.js";
import { bridgeLogger, LOG_TARGETS } from "./logger.js";
import { contentFromPrompt } from "./message_handlers.js";
import { getSessionTranscriptMessages } from "./history.js";
import {
  catalogEntries,
  catalogEntry,
  catalogModel,
  catalogModels,
  catalogReady,
  awaitCatalogModel,
  cliProviderName,
  configureProviders,
  ensureCatalogStarted,
  onCatalogChange,
  PROVIDER_LABELS,
  providerBackend,
  resolveContextWindow,
  setCliProvider,
  type CatalogEntry,
  type CatalogModel,
  type ProviderPermissionDecision,
  type ProviderSessionHandle,
  type ProviderUserInputRequest,
  type ProviderUserInputResponse,
  type ResolvedEndpoint,
} from "./provider_catalog.js";
import { createToolCall } from "./tooling.js";
import {
  compactionNeeded,
  type ContextShaping,
  DEFAULT_CONTEXT_WINDOW,
  describeShaping,
  shapingFor,
  transcriptBudget,
  windowLabel,
  windowOf,
} from "./context_budget.js";
import {
  claudeMcpServers,
  claudeSkillDirectories,
  expandBuiltinPrompt,
  expandCustomCommand,
  providerCommands,
} from "./provider_claude_config.js";
import {
  appendStoredTurn,
  copyStoredTurns,
  hasStoredTurns,
  loadClaudeModels,
  readStoredTurns,
  rewriteStoredTurns,
  saveClaudeModels,
  setPendingRestore,
  storedTurnId,
  storedTurnUpdate,
  takePendingRestore,
  type StoredTurn,
} from "./provider_history.js";
import { checkpointStore } from "./provider_checkpoints.js";
import { closeAllSessions, createSession } from "./session_lifecycle.js";
import { handleInteractionCommand } from "./command_interactions.js";
import {
  claudeModeState,
  isClaudeBridgeMode,
  isReadOnlyAction,
  parseReview,
  policyForMode,
  providerModeState,
  reviewPrompt,
  type ReviewVerdict,
} from "./permission_policy.js";
import { asRecordOrNull } from "./shared.js";
import { AgentRun, gitDiff, type AgentRunHost } from "./orchestrator.js";
import { onMaxParallelAgentsChange, readMaxParallelAgents } from "./agent_settings.js";
import { clearAgentRun, describeSavedRun, loadAgentRun, saveAgentRun, savedRunSnapshot, type SavedAgentRun } from "./agent_run_store.js";
import { inspectSettings, mutateSetting } from "./settings_service.js";
import { jsonValue, providerToolCall, providerToolCallUpdate } from "./provider_tool_events.js";

interface ProviderRuntimeEvent {
  type: string;
  data?: unknown;
}

interface QueuedPrompt {
  kind: "prompt" | "agent" | "agent_resume" | "agent_discard" | "compact" | "context";
  messageUuid: string;
  prompt: string;
  /** Agent mode: the earlier turns, kept apart from the request the orchestrator plans. */
  context?: string;
  attachments: Array<{ type: "blob"; data: string; mimeType: string }>;
}

interface PendingProviderQuestion {
  labels: string[];
  resolve: (outcome: QuestionOutcome) => void;
}

interface TranscriptEntry {
  role: "user" | "assistant";
  text: string;
  /** "claude" or the key of the provider group that saw it first-hand. */
  origin: string;
  model: string;
}

/** One Copilot SDK session: a GitHub identity plus every BYOK provider of the catalog. */
interface ProviderGroup {
  key: string;
  handle: ProviderSessionHandle;
  copilot?: ResolvedEndpoint;
  unsubscribe: () => void;
}

interface ContextUsage {
  currentTokens: number;
  tokenLimit: number;
  systemTokens?: number;
  toolDefinitionsTokens?: number;
  mcpToolsTokens?: number;
  conversationTokens?: number;
  messages?: number;
}

/** What the app sees as one session, whichever runtime answers its prompts. */
interface LogicalSession {
  sessionId: string;
  cwd: string;
  /** A Claude session with the same id exists in the bridge. */
  claude: boolean;
  claudeModels: AvailableModel[];
  backend: "claude" | "provider";
  group?: ProviderGroup;
  /** Catalog id of the provider model in use. */
  providerModel?: string;
  /** Permission mode the app shows; Auto and Auto + Review are settled here. */
  modeId: string;
  /** Permission requests that go to the user even though the mode would settle them. */
  userPermissions: Set<string>;
  queue: QueuedPrompt[];
  activeMessageUuid?: string;
  /** The prompt whose file checkpoint is being saved: a cancel ends it before it reaches the model. */
  startingMessageUuid?: string;
  turnError?: string;
  contextPercentage?: number;
  /** The context window of the provider model answering, which `contextPercentage` measures against. */
  contextWindow?: number;
  /** The window an agent run measured `contextPercentage` against, when its runtime holds less than `contextWindow`. */
  agentContextWindow?: number;
  /** The provider runtime's last report of the context window in use. */
  contextUsage?: ContextUsage;
  /** Tokens the provider's API billed for the last request. */
  lastRequestTokens?: { input: number; output: number };
  streamedMessages: Set<string>;
  responseStarted: boolean;
  pendingPermissions: Map<string, (decision: ProviderPermissionDecision) => void>;
  pendingQuestions: Map<string, PendingProviderQuestion>;
  /** Runtime tool calls of the provider's own `ask_user` tool, shown as a question instead. */
  hiddenToolCalls: Set<string>;
  transcript: TranscriptEntry[];
  /** Per origin, how much of the transcript that runtime has already seen. */
  seen: Map<string, number>;
  assistantText: string;
  artifacts: ArtifactFilter;
  /** Reasoning was reported; the next output switches the activity back to working. */
  phase: "working" | "thinking" | "tool_input";
  /** The reply of the running turn, saved once it ends. */
  replyParts: { role: "assistant" | "event"; text: string; update?: SessionUpdate }[];
  turnOrigin?: string;
  /** The Claude runtime answers a local command: keep its output out of the shared transcript. */
  discardReply: boolean;
  effort?: EffortLevel;
  /** Provider quotas being read for the Claude usage snapshot on its way. */
  pendingUsage?: Promise<StructuredModelUsageWindow[]>;
  closing: boolean;
  /** Opened on the saved provider model: Claude starts with these settings once a Claude model is chosen. */
  claudeLaunch?: SessionLaunchSettings;
  /** Agent mode needs a provider model; a Claude backend always runs classic. */
  executionMode: ExecutionMode;
  agentRun?: AgentRun;
}

const CLAUDE_ORIGIN = "claude";
/** Turns answered by agent mode: each run starts fresh sessions, which see them as context. */
const AGENT_ORIGIN = "agent";
/** Small local models drive agent mode: they get a short excerpt of the conversation. */
const AGENT_CONTEXT_CHAR_LIMIT = 6_000;
/** Provider turns of a resumed session: no runtime of this process has seen them. */
const RESTORED_ORIGIN = "restored";
const CONTEXT_CHAR_LIMIT = 30_000;
const ENTRY_CHAR_LIMIT = 6_000;

const logicalSessions = new Map<string, LogicalSession>();
let pendingClaudeLaunch: { modeId: string } | undefined;
let wired = false;

function wire(): void {
  if (wired) return;
  wired = true;
  setBridgeEventTap(tapEvent);
  onCatalogChange(() => {
    for (const session of logicalSessions.values()) emitInventory(session);
  });
}

/** Test hook: forget every logical session. */
export function resetProviderSessionsForTests(): void {
  logicalSessions.clear();
  pendingClaudeLaunch = undefined;
  wired = false;
  setBridgeEventTap(undefined);
}

export function hasProviderSession(sessionId: string): boolean {
  const session = logicalSessions.get(sessionId);
  return session !== undefined && !session.claude;
}

/**
 * Handle a bridge command when it belongs to a provider. Returns false when the Claude
 * runtime should handle it instead.
 */
export async function handleProviderCommand(
  command: BridgeCommand,
  requestId?: string,
): Promise<boolean> {
  wire();
  switch (command.command) {
    case "configure_providers":
      // Discovery reports through updates; the lifecycle lane must not wait for it.
      void configureProviders(command.providers);
      return true;
    case "create_session":
    case "new_session":
    case "resume_session":
    case "resume_session_at": {
      ensureCatalogStarted();
      const provider = command.launch_settings.provider;
      if (command.command === "create_session" || command.command === "new_session") takePendingRestore();
      const startModel = command.launch_settings.start_model;
      delete command.launch_settings.start_model;
      const executionMode = command.launch_settings.execution_mode ?? "classic";
      delete command.launch_settings.execution_mode;
      if (command.command === "create_session" && !provider && startModel) {
        // Opening on the saved provider model skips starting Claude until a Claude model is chosen.
        const model = await awaitCatalogModel(startModel, SAVED_MODEL_WAIT_MS);
        if (model && (await startProviderSession(command.cwd, command.launch_settings, executionMode, logicalSessions.size > 0, requestId, undefined, model))) {
          return true;
        }
      }
      if (!provider && command.command === "resume_session" && (await resumeOnStoredProviderModel(command, executionMode, requestId))) {
        return true;
      }
      if (!provider) {
        await closeAllLogicalSessions();
        const requestedMode = command.launch_settings.permission_mode;
        pendingClaudeLaunch = { modeId: requestedMode ?? "default" };
        // Claude runs Auto + Review in its default mode.
        if (isClaudeBridgeMode(requestedMode)) command.launch_settings.permission_mode = "default";
        return false;
      }
      if (command.command === "resume_session" && hasStoredTurns(command.session_id)) {
        const turns = readStoredTurns(command.session_id);
        const fork = command.launch_settings.fork_session === true;
        const sessionId = fork ? randomUUID() : command.session_id;
        if (fork) copyStoredTurns(command.session_id, sessionId);
        const cwd = turns.find((turn) => turn.cwd)?.cwd || process.cwd();
        await startProviderSession(cwd, command.launch_settings, executionMode, logicalSessions.size > 0, requestId, { sessionId, turns });
        return true;
      }
      if (command.command === "resume_session" || command.command === "resume_session_at") {
        slashError(command.session_id, `${PROVIDER_LABELS[provider.kind]} sessions cannot be resumed; start a new session instead.`, requestId);
        return true;
      }
      await startProviderSession(command.cwd, command.launch_settings, executionMode, command.command === "new_session" || logicalSessions.size > 0, requestId);
      return true;
    }
    case "shutdown":
      await closeAllLogicalSessions();
      await providerBackend().shutdown();
      return false;
    case "initialize":
      return false;
    default:
      break;
  }

  const sessionId = "session_id" in command ? command.session_id : undefined;
  const session = sessionId ? logicalSessions.get(sessionId) : undefined;
  if (!session) return false;
  if (!session.claude) {
    await handleProviderOnlyCommand(session, command, requestId);
    return true;
  }
  return handleSharedCommand(session, command, requestId);
}

// --- Sessions -------------------------------------------------------------------------------

function newLogicalSession(sessionId: string, cwd: string, claude: boolean, modeId: string): LogicalSession {
  return {
    sessionId,
    cwd,
    claude,
    claudeModels: [],
    backend: claude ? "claude" : "provider",
    modeId,
    userPermissions: new Set(),
    queue: [],
    streamedMessages: new Set(),
    responseStarted: false,
    pendingPermissions: new Map(),
    pendingQuestions: new Map(),
    hiddenToolCalls: new Set(),
    discardReply: false,
    transcript: [],
    seen: new Map(),
    assistantText: "",
    artifacts: new ArtifactFilter(),
    phase: "working",
    replyParts: [],
    closing: false,
    executionMode: "classic",
  };
}

/** How long a new session waits for the provider of the saved model before using Claude. */
const SAVED_MODEL_WAIT_MS = 4000;

/**
 * Resume a conversation only a provider model answered (Claude never did) on that model,
 * as a provider-only session: its commands, modes and saved agent run are the provider's. Returns
 * false when Claude resumes it instead: a Claude conversation, `--model`, or a model now unavailable.
 */
async function resumeOnStoredProviderModel(
  command: Extract<BridgeCommand, { command: "resume_session" }>,
  executionMode: ExecutionMode,
  requestId: string | undefined,
): Promise<boolean> {
  if (command.launch_settings.model || !hasStoredTurns(command.session_id)) return false;
  const turns = readStoredTurns(command.session_id);
  const lastModel = [...turns].reverse().find((turn) => turn.model)?.model;
  if (!lastModel) return false;
  const claudeSessions = await listCurrentSessions().catch(() => undefined);
  if (!claudeSessions) return false;
  const claude = claudeSessions.find((entry) => entry.sessionId === command.session_id);
  if (claude) {
    // A Claude resume of this conversation leaves a Claude session that never answered: it does not make it Claude's.
    const messages = await getSessionTranscriptMessages(command.session_id, claude.cwd ? { dir: claude.cwd } : {}).catch(() => undefined);
    if (!messages || messages.some((message) => message.type === "assistant")) return false;
  }
  const model = await awaitCatalogModel(lastModel, SAVED_MODEL_WAIT_MS);
  if (!model) return false;
  const fork = command.launch_settings.fork_session === true;
  const sessionId = fork ? randomUUID() : command.session_id;
  const cwd = turns.find((turn) => turn.cwd)?.cwd || process.cwd();
  if (!(await startProviderSession(cwd, command.launch_settings, executionMode, logicalSessions.size > 0, requestId, { sessionId, turns }, model))) {
    return false;
  }
  if (fork) copyStoredTurns(command.session_id, sessionId);
  return true;
}

/**
 * Open a provider-only session: on `--provider`, or on `preset`, the saved model of the last
 * session, which keeps Claude for later. Returns false when the session did not open.
 */
async function startProviderSession(
  cwd: string,
  launchSettings: SessionLaunchSettings,
  executionMode: ExecutionMode,
  replacing: boolean,
  requestId: string | undefined,
  restore?: { sessionId: string; turns: StoredTurn[] },
  preset?: CatalogModel,
): Promise<boolean> {
  const config = launchSettings.provider as ProviderConfig | undefined;
  let model: CatalogModel;
  if (preset) {
    model = preset;
  } else {
    try {
      await setCliProvider(config as ProviderConfig);
      await catalogReady();
      model = initialModel(config as ProviderConfig);
    } catch (error) {
      failProviderStart(config as ProviderConfig, errorMessage(error), requestId);
      return false;
    }
  }

  const requestedMode = launchSettings.permission_mode === "bypassPermissions" ? "auto" : launchSettings.permission_mode;
  const modeId = providerModeState(requestedMode ?? "default").current_mode_id;
  const session = newLogicalSession(restore?.sessionId ?? randomUUID(), cwd, false, modeId);
  session.executionMode = executionMode;
  const historyUpdates = restore ? restore.turns.map(storedTurnUpdate) : [];
  if (restore) seedTranscript(session, historyUpdates, restore.turns);
  if (preset) {
    const { provider: _provider, ...claudeLaunch } = launchSettings;
    session.claudeLaunch = claudeLaunch;
  }
  try {
    await openGroup(session, model);
  } catch (error) {
    if (preset) {
      bridgeLogger.warn({
        target: LOG_TARGETS.APP_SESSION,
        eventName: "saved_model_start_failed",
        message: "the saved provider model did not open; starting Claude",
        outcome: "failure",
        ...(requestId ? { requestId } : {}),
        fields: { provider: preset.provider, model: preset.id, error_message: errorMessage(error) },
      });
      return false;
    }
    failProviderStart(config as ProviderConfig, errorMessage(error), requestId);
    return false;
  }

  await closeAllSessions({ reason: "provider_session_started", requestId });
  await closeAllLogicalSessions();
  logicalSessions.set(session.sessionId, session);
  bridgeLogger.info({
    target: LOG_TARGETS.APP_SESSION,
    eventName: "provider_session_started",
    message: "provider session started",
    outcome: "success",
    sessionId: session.sessionId,
    ...(requestId ? { requestId } : {}),
    fields: { provider: preset ? preset.provider : (config as ProviderConfig).kind, model: model.id },
  });
  announceProviderSession(session, model, replacing, historyUpdates, requestId);
  return true;
}

/** Tell the app about a provider session that opened or replaced the previous one. */
function announceProviderSession(
  session: LogicalSession,
  model: CatalogModel,
  replacing: boolean,
  historyUpdates: SessionUpdate[],
  requestId: string | undefined,
  restoredInput?: string,
): void {
  writeEvent(
    {
      event: replacing ? "session_replaced" : "connected",
      session_id: session.sessionId,
      cwd: session.cwd,
      current_model: currentModelFor(model),
      available_models: availableModels(session),
      mode: providerModeState(session.modeId),
      fast_mode_state: "off",
      ...(historyUpdates.length > 0 ? { history_updates: historyUpdates } : {}),
      ...(replacing && restoredInput !== undefined ? { restored_input: restoredInput } : {}),
    },
    requestId,
  );
  emitSessionUpdate(session.sessionId, { type: "providers_update", providers: providerStatuses(session) });
  emitSessionUpdate(session.sessionId, { type: "available_commands_update", commands: providerCommands(session.cwd), source: "supportedCommands", generation: 1 });
  emitSessionUpdate(session.sessionId, { type: "execution_mode_update", execution_mode: session.executionMode });
  void announceSavedAgentRun(session);
}

function failProviderStart(config: ProviderConfig, message: string, requestId: string | undefined): void {
  bridgeLogger.error({
    target: LOG_TARGETS.APP_SESSION,
    eventName: "provider_session_failed",
    message: "provider session failed to start",
    outcome: "failure",
    ...(requestId ? { requestId } : {}),
    fields: { provider: config.kind, error_message: message },
  });
  writeEvent({ event: "connection_failed", message: `${PROVIDER_LABELS[config.kind]}: ${message}` }, requestId);
}

/** The model `--provider` starts with: `--provider-model`, else Copilot's `auto`, else the first one. */
function initialModel(config: ProviderConfig): CatalogModel {
  const name = cliProviderName(config);
  const entry = catalogEntry(name);
  if (!entry) throw new Error("the provider is not configured");
  if (entry.status.state === "error") throw new Error(entry.status.message ?? "the provider is unavailable");
  if (config.model) {
    const found = entry.models.find((model) => model.id === `${name}/${config.model}`);
    if (found) return found;
    if (config.kind === "github-copilot" || config.kind === "librechat") {
      const noun = config.kind === "librechat" ? "agent" : "model";
      throw new Error(
        `${noun} "${config.model}" is not available; available: ${entry.models.map((model) => `${model.sdkId.slice(name.length + 1) || model.sdkId} (${model.display_name})`).join(", ")}`,
      );
    }
    // A local server may serve models it does not list.
    const synthetic: CatalogModel = {
      id: `${name}/${config.model}`,
      sdkId: `${name}/${config.model}`,
      provider: name,
      display_name: config.model,
      supports_effort: false,
      supported_effort_levels: [],
    };
    entry.models.push(synthetic);
    return synthetic;
  }
  const preferred = entry.models.find((model) => model.sdkId === "auto") ?? entry.models[0];
  if (!preferred) throw new Error("the provider has no models");
  return preferred;
}

/**
 * A session opened on the saved provider model switches to Claude: Claude starts under the same
 * session id, on `model`, with the conversation so far.
 */
async function startClaudeFor(session: LogicalSession, model: string, requestId: string | undefined): Promise<void> {
  const launch = session.claudeLaunch ?? {};
  logicalSessions.delete(session.sessionId);
  await closeLogicalSession(session);
  const turns = readStoredTurns(session.sessionId);
  setPendingRestore(session.sessionId, turns);
  pendingClaudeLaunch = { modeId: session.modeId };
  bridgeLogger.info({
    target: LOG_TARGETS.APP_SESSION,
    eventName: "claude_started_on_demand",
    message: "starting Claude for a Claude model chosen in a provider session",
    outcome: "start",
    sessionId: session.sessionId,
    ...(requestId ? { requestId } : {}),
    fields: { model, restored_turns: turns.length },
  });
  try {
    await createSession({
      cwd: session.cwd,
      sessionId: session.sessionId,
      // Claude runs Auto + Review in its default mode.
      launchSettings: { ...launch, model, permission_mode: (isClaudeBridgeMode(session.modeId) ? "default" : session.modeId) as SessionLaunchSettings["permission_mode"] },
      resumeUpdates: turns.map(storedTurnUpdate),
      connectEvent: "session_replaced",
      requestId,
    });
  } catch (error) {
    takePendingRestore();
    writeEvent({ event: "connection_failed", message: `Claude: ${errorMessage(error)}` }, requestId);
  }
}

async function closeAllLogicalSessions(): Promise<void> {
  const active = Array.from(logicalSessions.values());
  logicalSessions.clear();
  await Promise.all(active.map(closeLogicalSession));
}

async function closeLogicalSession(session: LogicalSession): Promise<void> {
  session.closing = true;
  rejectPendingPermissions(session);
  await session.agentRun?.cancel().catch(() => undefined);
  await closeGroup(session);
}

function rejectPendingPermissions(session: LogicalSession): void {
  for (const resolve of session.pendingPermissions.values()) {
    resolve({ kind: "reject", feedback: "Session closed." });
  }
  session.pendingPermissions.clear();
  for (const pending of session.pendingQuestions.values()) {
    pending.resolve({ outcome: "cancelled" });
  }
  session.pendingQuestions.clear();
}

async function closeGroup(session: LogicalSession): Promise<void> {
  const group = session.group;
  if (!group) return;
  session.group = undefined;
  group.unsubscribe();
  await ignoreErrors(() => group.handle.disconnect());
}

async function ignoreErrors(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch {
    // Teardown is best-effort: the session is already gone for the app.
  }
}

// --- Provider groups ------------------------------------------------------------------------

function byokEntries(): CatalogEntry[] {
  return catalogEntries().filter((entry) =>
    (entry.endpoint.kind !== "github-copilot" || entry.endpoint.copilotApi !== undefined)
    && entry.status.state === "connected" && entry.models.length > 0);
}

function copilotFor(session: LogicalSession, model: CatalogModel): ResolvedEndpoint | undefined {
  const entry = catalogEntry(model.provider);
  if (entry?.endpoint.kind === "github-copilot" && !entry.endpoint.copilotApi) return entry.endpoint;
  const connected = catalogEntries().filter((candidate) =>
    candidate.endpoint.kind === "github-copilot" && !candidate.endpoint.copilotApi && candidate.status.state === "connected");
  const current = session.group?.copilot;
  if (current && connected.some((candidate) => candidate.endpoint.name === current.name)) return current;
  return (connected.find((candidate) => !candidate.endpoint.token) ?? connected[0])?.endpoint;
}

/**
 * What an SDK session is opened with: a session serves another model only when the key is the same.
 * The runtime learns each model's window and the shaping of its prompt when the session opens.
 */
function groupKey(copilot: ResolvedEndpoint | undefined, byok: CatalogEntry[], shaping: ContextShaping): string {
  return [
    `${copilot?.name ?? "-"}:${shaping.tier}`,
    ...byok.map((entry) => `${entry.endpoint.name}:${entry.endpoint.baseUrl ?? ""}:${entry.models.map((model) => `${model.sdkId}@${model.contextWindow ?? ""}`).join(",")}`),
  ].join("|");
}

/** Open a Copilot SDK session that serves `model`, replacing the session's current one. */
async function openGroup(session: LogicalSession, model: CatalogModel): Promise<void> {
  const copilot = copilotFor(session, model);
  const byok = byokEntries();
  if (catalogEntry(model.provider)?.endpoint.kind !== "github-copilot" && !byok.some((entry) => entry.endpoint.name === model.provider)) {
    throw new Error(`${model.provider} is not connected`);
  }
  const shaping = shapingFor(await resolveContextWindow(model));
  const key = groupKey(copilot, byok, shaping);
  const handle = await providerBackend().openSession({
    ...sessionOptions(session, model, copilot, byok, shaping),
    onPermission: (request) => settleProviderPermission(session, request),
    onUserInput: (request) => askUser(session, request),
  });
  await closeGroup(session);
  const group: ProviderGroup = { key, handle, ...(copilot ? { copilot } : {}), unsubscribe: () => undefined };
  group.unsubscribe = handle.on((event) => {
    if (session.group === group) handleRuntimeEvent(session, event);
  });
  session.group = group;
  session.providerModel = model.id;
  session.contextWindow = shaping.window;
  // A fresh runtime holds only the bounded excerpt of the conversation: its usage is measured anew.
  session.contextUsage = undefined;
  session.contextPercentage = undefined;
  session.agentContextWindow = undefined;
  session.lastRequestTokens = undefined;
}

function sessionOptions(
  session: LogicalSession,
  model: CatalogModel,
  copilot: ResolvedEndpoint | undefined,
  byok: CatalogEntry[],
  shaping: ContextShaping,
) {
  const effort = session.effort && model.supported_effort_levels.includes(session.effort) ? session.effort : undefined;
  return {
    ...(copilot ? { copilot } : {}),
    byok: byok.map((entry) => ({ endpoint: entry.endpoint, models: entry.models })),
    model: model.sdkId,
    cwd: session.cwd,
    skillDirectories: claudeSkillDirectories(session.cwd, shaping.projectSkillsOnly),
    mcpServers: claudeMcpServers(session.cwd),
    ...(effort ? { reasoningEffort: effort } : {}),
    shaping,
  };
}

/** Point the session at a provider model, reusing its SDK session when it can serve the model. */
async function switchToProviderModel(session: LogicalSession, model: CatalogModel): Promise<void> {
  if (session.activeMessageUuid) throw new Error("wait for the current turn to finish");
  const previous = session.group ? session.contextWindow : undefined;
  const shaping = shapingFor(await resolveContextWindow(model));
  const group = session.group;
  const sameGroup = group !== undefined && group.key === groupKey(copilotFor(session, model), byokEntries(), shaping);
  // The runtime compacts on the model it runs: a conversation too large for the next one shrinks first.
  const fits = !sameGroup || previous === undefined
    || !compactionNeeded(session.contextUsage?.currentTokens, previous, shaping.window)
    || await compactForSwitch(session, group, shaping.window);
  if (sameGroup && fits) {
    const effort = session.effort && model.supported_effort_levels.includes(session.effort) ? session.effort : undefined;
    await group.handle.setModel(model.sdkId, effort ? { reasoningEffort: effort } : undefined);
    session.providerModel = model.id;
    session.contextWindow = shaping.window;
    session.lastRequestTokens = undefined;
    updateContextPercentage(session);
  } else {
    await openGroup(session, model);
  }
  announceContextWindow(session, previous, shaping);
}

/** Compact before moving to a smaller window; false when the conversation still does not fit it. */
async function compactForSwitch(session: LogicalSession, group: ProviderGroup, window: number): Promise<boolean> {
  const result = await runCompaction(session, group, { trigger: "model_switch", tokenLimit: window });
  if (!result) return false;
  const usage = session.contextUsage;
  if (usage) usage.currentTokens = Math.max(0, usage.currentTokens - result.tokensRemoved);
  emitSessionUpdate(session.sessionId, {
    type: "system_notice_update",
    severity: "info",
    message: `Conversation compacted to fit the ${windowLabel(window)}-token context of the next model (${windowLabel(result.tokensRemoved)} tokens freed).`,
  });
  return (usage?.currentTokens ?? 0) <= window;
}

/** Tell the app the window the status bar measures against, and what changed with its size. */
function announceContextWindow(session: LogicalSession, previous: number | undefined, shaping: ContextShaping): void {
  if (previous !== undefined && previous !== shaping.window) {
    const tierChanged = shapingFor(previous).tier !== shaping.tier;
    emitSessionUpdate(session.sessionId, {
      type: "system_notice_update",
      severity: "info",
      message: `Context window: ${windowLabel(previous)} → ${windowLabel(shaping.window)} tokens${tierChanged ? `; ${describeShaping(shaping)}` : ""}.`,
    });
  }
  writeEvent({ event: "context_usage", session_id: session.sessionId, ...contextUsageFields(session) });
}

function contextUsageFields(session: LogicalSession): { percentage?: number; window_tokens?: number } {
  return {
    ...(session.contextPercentage !== undefined ? { percentage: session.contextPercentage } : {}),
    ...(session.backend === "provider" && (session.agentContextWindow ?? session.contextWindow) !== undefined
      ? { window_tokens: session.agentContextWindow ?? session.contextWindow }
      : {}),
  };
}

// --- Command routing ------------------------------------------------------------------------

/** A Claude session that may answer with a provider model: route what the provider serves. */
async function handleSharedCommand(
  session: LogicalSession,
  command: BridgeCommand,
  requestId: string | undefined,
): Promise<boolean> {
  switch (command.command) {
    case "set_model": {
      const model = catalogModel(command.model);
      if (!model) {
        if (session.backend === "provider") {
          if (session.activeMessageUuid) {
            slashError(session.sessionId, "failed to set model: wait for the current turn to finish", requestId);
            return true;
          }
          session.backend = "claude";
          emitProviders(session);
          if (session.executionMode === "agent") {
            session.executionMode = "classic";
            emitSessionUpdate(session.sessionId, { type: "execution_mode_update", execution_mode: "classic" });
          }
        }
        return false;
      }
      await setProviderModel(session, model, requestId);
      return true;
    }
    case "set_mode":
      session.modeId = command.mode;
      // Claude runs Auto + Review in its default mode; its update reports it back.
      if (isClaudeBridgeMode(command.mode)) command.mode = "default";
      return false;
    case "prompt":
      if (session.backend === "provider") return enqueuePrompt(session, command, requestId);
      injectIntoClaudePrompt(session, command);
      return false;
    case "cancel_turn":
      if (!session.activeMessageUuid && session.queue.length === 0) return false;
      await cancelProviderTurn(session, requestId);
      return true;
    case "permission_response":
      if (!session.pendingPermissions.has(command.tool_call_id)) return false;
      resolvePermission(session, command.tool_call_id, command.outcome);
      return true;
    case "question_response":
      if (!session.pendingQuestions.has(command.tool_call_id)) return false;
      resolveQuestion(session, command.tool_call_id, command.outcome);
      return true;
    case "get_context_usage":
    case "get_status_snapshot":
    case "get_usage":
      // Claude reports its own limits; the provider quotas join its snapshot (tapEvent).
      session.pendingUsage = providerUsageWindows();
      return false;
    case "set_effort":
    case "side_question":
      if (session.backend !== "provider") return false;
      await handleProviderOnlyCommand(session, command, requestId);
      return true;
    case "set_execution_mode":
      setExecutionMode(session, command.execution_mode, requestId);
      return true;
    case "export_session_history":
      if (!session.transcript.some((entry) => entry.origin !== CLAUDE_ORIGIN)) return false;
      exportTranscript(session, requestId);
      return true;
    default:
      return false;
  }
}

async function setProviderModel(session: LogicalSession, model: CatalogModel, requestId: string | undefined): Promise<void> {
  try {
    await switchToProviderModel(session, model);
  } catch (error) {
    slashError(session.sessionId, `failed to set model: ${errorMessage(error)}`, requestId);
    return;
  }
  session.backend = "provider";
  emitSessionUpdate(session.sessionId, { type: "current_model_update", current_model: currentModelFor(model) }, requestId);
  emitProviders(session);
}

function setExecutionMode(session: LogicalSession, mode: ExecutionMode, requestId: string | undefined): void {
  if (session.activeMessageUuid) {
    slashError(session.sessionId, "failed to set mode: wait for the current turn to finish", requestId);
    return;
  }
  if (mode === "agent" && session.backend !== "provider") {
    slashError(session.sessionId, "Agent mode needs a provider model (Ollama, llama.cpp, OpenAI-compatible, Copilot...): pick one with /model.", requestId);
    return;
  }
  session.executionMode = mode;
  emitSessionUpdate(session.sessionId, { type: "execution_mode_update", execution_mode: mode }, requestId);
}

async function cancelProviderTurn(session: LogicalSession, requestId: string | undefined): Promise<void> {
  const stillQueued = session.queue.map((entry) => entry.messageUuid);
  session.queue = [];
  for (const [toolCallId, pending] of session.pendingQuestions) {
    session.pendingQuestions.delete(toolCallId);
    pending.resolve({ outcome: "cancelled" });
  }
  if (session.startingMessageUuid && session.startingMessageUuid === session.activeMessageUuid) {
    session.startingMessageUuid = undefined;
    finishTurn(session, true);
  } else if (session.agentRun) {
    try {
      await session.agentRun.cancel();
    } catch (error) {
      slashError(session.sessionId, `failed to interrupt turn: ${errorMessage(error)}`, requestId);
      return;
    }
  } else if (session.activeMessageUuid && session.group) {
    try {
      await session.group.handle.abort();
    } catch (error) {
      slashError(session.sessionId, `failed to interrupt turn: ${errorMessage(error)}`, requestId);
      return;
    }
  }
  writeEvent({ event: "turn_interrupt_receipt", session_id: session.sessionId, still_queued: stillQueued }, requestId);
}

/** A `--provider` session: there is no Claude runtime to fall back to. */
async function handleProviderOnlyCommand(
  session: LogicalSession,
  command: BridgeCommand,
  requestId: string | undefined,
): Promise<void> {
  const sessionId = session.sessionId;
  const entry = currentEntry(session);
  const label = entry ? PROVIDER_LABELS[entry.endpoint.kind] : "this provider";
  switch (command.command) {
    case "prompt":
      enqueuePrompt(session, command, requestId);
      return;
    case "cancel_turn":
      await cancelProviderTurn(session, requestId);
      return;
    case "set_effort":
      await setProviderEffort(session, command.effort, requestId);
      return;
    case "set_model": {
      const model = catalogModel(command.model);
      if (!model && session.claudeLaunch) {
        await startClaudeFor(session, command.model, requestId);
        return;
      }
      if (!model) {
        slashError(sessionId, "failed to set model: Choose an available model.", requestId);
        return;
      }
      await setProviderModel(session, model, requestId);
      return;
    }
    case "permission_response":
      resolvePermission(session, command.tool_call_id, command.outcome);
      return;
    case "set_execution_mode":
      setExecutionMode(session, command.execution_mode, requestId);
      return;
    case "set_mode": {
      const mode = providerModeState(command.mode);
      if (mode.current_mode_id !== command.mode) {
        slashError(sessionId, `unsupported mode for ${label}: ${command.mode}`, requestId);
        return;
      }
      session.modeId = mode.current_mode_id;
      emitSessionUpdate(sessionId, { type: "mode_state_update", mode }, requestId);
      return;
    }
    case "get_status_snapshot":
      writeEvent({ event: "status_snapshot", session_id: sessionId, account: accountFor(currentEntry(session)) }, requestId);
      return;
    case "get_context_usage":
      writeEvent({ event: "context_usage", session_id: sessionId, ...contextUsageFields(session) }, requestId);
      return;
    case "get_usage":
      await reportUsage(session, label, requestId);
      return;
    case "list_subagents":
      writeEvent({ event: "subagents_listed", session_id: sessionId, agent_ids: [] }, requestId);
      return;
    case "get_rewind_targets":
      writeEvent({ event: "rewind_targets", session_id: sessionId, targets: rewindTargets(sessionId) }, requestId);
      return;
    case "rewind":
      await rewindProviderSession(session, command, requestId);
      return;
    case "export_session_history":
      exportTranscript(session, requestId);
      return;
    case "inspect_settings":
    case "mutate_setting": {
      let result: SettingsResult;
      try {
        result = command.command === "inspect_settings"
          ? { persistence: "not_requested", application: "blocked", snapshot: await inspectSettings(session.cwd, availableModels(session), [], command.app_settings_path) }
          : await mutateSetting(session.cwd, command.mutation, availableModels(session), [], command.app_settings_path);
      } catch {
        result = { persistence: "not_requested", application: "blocked", error: "Cannot inspect settings for this session." };
      }
      writeEvent({ event: "settings_result", session_id: sessionId, result }, requestId);
      return;
    }
    case "mcp_status":
      writeEvent({ event: "mcp_snapshot", session_id: sessionId, servers: await mcpServers(session), auth_capabilities: { authenticate: false, clear_auth: false, submit_oauth_callback_url: false } }, requestId);
      return;
    case "side_question":
      void answerSideQuestion(session, command.btw_id, command.question, requestId);
      return;
    case "rename_session":
      emitSessionUpdate(sessionId, { type: "session_title_update", title: command.title }, requestId);
      return;
    case "question_response":
      resolveQuestion(session, command.tool_call_id, command.outcome);
      return;
    case "user_dialog_response":
    case "elicitation_response":
      return;
    default:
      slashError(sessionId, `/${command.command.replaceAll("_", "-")} is not available for ${label}.`, requestId);
  }
}

// --- Shared transcript ----------------------------------------------------------------------

function currentOrigin(session: LogicalSession): string {
  if (session.backend !== "provider" || !session.group) return CLAUDE_ORIGIN;
  return session.executionMode === "agent" ? AGENT_ORIGIN : session.group.key;
}

function currentModelId(session: LogicalSession): string {
  return session.backend === "provider" ? session.providerModel ?? "provider" : CLAUDE_ORIGIN;
}

/**
 * What the runtime about to answer has not seen: turns answered by other runtimes since it
 * last took part, most recent first when the budget runs out.
 */
function takeContext(session: LogicalSession, origin: string): string | undefined {
  // Agent mode opens fresh sessions for every prompt: they have seen no turn, their own included.
  const agent = origin === AGENT_ORIGIN;
  const from = agent ? 0 : session.seen.get(origin) ?? 0;
  const unseen = session.transcript.slice(from).filter((entry) => agent || entry.origin !== origin);
  session.seen.set(origin, session.transcript.length);
  if (unseen.length === 0) return undefined;
  const lines: string[] = [];
  let budget = transcriptBudget(session.contextWindow ?? DEFAULT_CONTEXT_WINDOW, agent ? AGENT_CONTEXT_CHAR_LIMIT : CONTEXT_CHAR_LIMIT);
  const entryLimit = Math.min(agent ? AGENT_CONTEXT_CHAR_LIMIT / 3 : ENTRY_CHAR_LIMIT, Math.round(budget / 3));
  for (let index = unseen.length - 1; index >= 0 && budget > 0; index -= 1) {
    const entry = unseen[index] as TranscriptEntry;
    const text = entry.text.length > entryLimit ? `${entry.text.slice(0, entryLimit)}\n[...]` : entry.text;
    const line = entry.role === "user" ? `User: ${text}` : `Assistant (${entry.model}): ${text}`;
    budget -= line.length;
    lines.unshift(line);
  }
  return [
    "<conversation_context>",
    agent ? "Earlier turns of this conversation. Continue from them." : "Earlier turns of this conversation, answered by other models. Continue from them.",
    "",
    lines.join("\n\n"),
    "</conversation_context>",
  ].join("\n");
}

function recordUserPrompt(session: LogicalSession, text: string, shown = text, messageUuid?: string): void {
  const origin = currentOrigin(session);
  session.turnOrigin = origin;
  if (!text.trim()) return;
  session.transcript.push({ role: "user", text, origin, model: currentModelId(session) });
  session.seen.set(origin, session.transcript.length);
  if (origin !== CLAUDE_ORIGIN && shown.trim()) {
    appendStoredTurn(session.sessionId, {
      role: "user",
      ...(messageUuid ? { id: messageUuid } : {}),
      text: shown,
      model: currentModelId(session),
      ts: Date.now(),
      cwd: session.cwd,
    });
  }
}

/** Keep the reply in order: text runs and the tool calls between them. */
function recordReplyPart(session: LogicalSession, update: SessionUpdate): void {
  const parts = session.replyParts;
  if (update.type === "agent_message_chunk" && update.content.type === "text") {
    const last = parts.at(-1);
    if (last && last.role === "assistant") last.text += update.content.text;
    else parts.push({ role: "assistant", text: update.content.text });
  } else if (update.type === "tool_call" || update.type === "tool_call_update") {
    parts.push({ role: "event", text: "", update });
  }
}

function storeReplyParts(session: LogicalSession): void {
  const parts = session.replyParts.splice(0);
  const model = currentModelId(session);
  const ts = Date.now();
  parts.forEach((part, index) => {
    if (part.role === "assistant" && !part.text.trim()) return;
    appendStoredTurn(session.sessionId, {
      role: part.role,
      text: part.role === "assistant" ? part.text.trim() : "",
      ...(part.update ? { update: part.update } : {}),
      model,
      ts: ts + index,
      cwd: session.cwd,
    });
  });
}

/** Rebuild the shared transcript of a resumed session from its history. */
function seedTranscript(session: LogicalSession, updates: SessionUpdate[], turns: StoredTurn[]): void {
  const stored = new Map(turns.map((turn) => [`${turn.role}\u0000${turn.text}`, turn]));
  let last: TranscriptEntry | undefined;
  for (const update of updates) {
    if (update.type !== "user_message_chunk" && update.type !== "agent_message_chunk") {
      last = undefined;
      continue;
    }
    if (update.content.type !== "text") continue;
    const role = update.type === "user_message_chunk" ? "user" : "assistant";
    const text = update.content.text;
    const turn = stored.get(`${role}\u0000${text}`);
    if (turn) {
      session.transcript.push({ role, text, origin: RESTORED_ORIGIN, model: turn.model || "provider" });
      last = undefined;
    } else if (last && last.role === role) {
      last.text += text;
    } else {
      last = { role, text, origin: CLAUDE_ORIGIN, model: CLAUDE_ORIGIN };
      session.transcript.push(last);
    }
  }
  // Claude remembers its own turns, not the provider ones: those reach it as context.
  session.seen.set(CLAUDE_ORIGIN, 0);
}

function injectIntoClaudePrompt(session: LogicalSession, command: Extract<BridgeCommand, { command: "prompt" }>): void {
  const context = takeContext(session, CLAUDE_ORIGIN);
  const text = contentFromPrompt(command).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
  recordUserPrompt(session, text);
  if (context) command.chunks = [{ kind: "text", value: `${context}\n\n` }, ...command.chunks];
}

function commitAssistantTurn(session: LogicalSession): void {
  const text = session.assistantText.trim();
  session.assistantText = "";
  if (session.discardReply) {
    session.discardReply = false;
    session.replyParts = [];
    return;
  }
  const origin = session.turnOrigin ?? currentOrigin(session);
  if (origin !== CLAUDE_ORIGIN) storeReplyParts(session);
  else session.replyParts = [];
  if (!text) return;
  session.transcript.push({ role: "assistant", text, origin, model: currentModelId(session) });
  if (session.seen.get(origin) === session.transcript.length - 1) session.seen.set(origin, session.transcript.length);
}

/** Observe what the app receives: register Claude sessions, add catalog models, record replies. */
function tapEvent(event: BridgeEvent): BridgeEvent | undefined {
  if (event.event === "connected" || event.event === "session_replaced") {
    if (logicalSessions.get(event.session_id)?.claude === false) return event;
    for (const [id, other] of logicalSessions) {
      if (id !== event.session_id) {
        logicalSessions.delete(id);
        void closeLogicalSession(other);
      }
    }
    let session = logicalSessions.get(event.session_id);
    if (!session) {
      session = newLogicalSession(event.session_id, event.cwd, true, pendingClaudeLaunch?.modeId ?? "default");
      logicalSessions.set(event.session_id, session);
      const restore = takePendingRestore();
      if (restore) {
        if (restore.sourceId !== event.session_id) copyStoredTurns(restore.sourceId, event.session_id);
        seedTranscript(session, event.history_updates ?? [], restore.turns);
      }
    }
    session.claudeModels = event.available_models;
    saveClaudeModels(event.available_models);
    const registered = session;
    queueMicrotask(() => {
      emitProviders(registered);
      emitSessionUpdate(registered.sessionId, { type: "execution_mode_update", execution_mode: registered.executionMode });
    });
    return { ...event, available_models: availableModels(session), mode: event.mode ? syncClaudeMode(session, event.mode) : event.mode };
  }
  if (!("session_id" in event)) return event;
  const session = logicalSessions.get(event.session_id);
  if (!session) return event;
  if (event.event === "session_update") {
    const update = event.update;
    recordReplyPart(session, update);
    if (update.type === "agent_message_chunk" && update.content.type === "text") {
      session.assistantText += update.content.text;
    } else if (update.type === "mode_state_update" && session.claude) {
      return { ...event, update: { type: "mode_state_update", mode: syncClaudeMode(session, update.mode) } };
    } else if (
      update.type === "current_model_update" &&
      session.claude &&
      session.backend === "provider" &&
      !catalogModel(update.current_model.resolved_id)
    ) {
      // Claude reports its own model while a provider model is in use: keep showing the latter.
      return { event: "session_update", session_id: event.session_id, update: { type: "current_model_update", current_model: currentModelFor(catalogModel(session.providerModel ?? "")) } };
    }
  } else if (event.event === "permission_request") {
    const toolCallId = event.request.tool_call.tool_call_id;
    if (session.userPermissions.delete(toolCallId) || policyForMode(session.modeId) === "ask") return event;
    void settleClaudePermission(session, event);
    return undefined;
  } else if (event.event === "turn_complete" || event.event === "turn_error") {
    commitAssistantTurn(session);
  } else if (event.event === "usage_snapshot" && session.pendingUsage) {
    const pending = session.pendingUsage;
    session.pendingUsage = undefined;
    void pending.then((windows) => writeEvent(mergeUsage(event, windows)));
    return undefined;
  }
  return event;
}

// --- Inventory ------------------------------------------------------------------------------

function availableModels(session: LogicalSession): AvailableModel[] {
  const models = catalogModels().map(({ sdkId: _sdkId, provider: _provider, contextWindow: _window, ...model }) => model);
  if (session.claude) return [...session.claudeModels, ...models];
  return session.claudeLaunch ? [...loadClaudeModels(), ...models] : models;
}

function currentEntry(session: LogicalSession): CatalogEntry | undefined {
  if (session.backend !== "provider" || !session.providerModel) return undefined;
  return catalogEntry(catalogModel(session.providerModel)?.provider ?? session.providerModel.split("/")[0] ?? "");
}

function providerStatuses(session: LogicalSession): ProviderStatus[] {
  const active = currentEntry(session)?.endpoint.name;
  // A session opened on the saved provider model offers Claude, which starts once chosen.
  const statuses: ProviderStatus[] = session.claude || session.claudeLaunch
    ? [{
        name: CLAUDE_ORIGIN,
        kind: "claude",
        label: PROVIDER_LABELS.claude,
        state: "connected",
        model_count: session.claude ? session.claudeModels.length : loadClaudeModels().length,
        detected: false,
        active: session.backend === "claude",
      }]
    : [];
  for (const entry of catalogEntries()) {
    statuses.push({ ...entry.status, active: entry.endpoint.name === active });
  }
  return statuses;
}

function emitProviders(session: LogicalSession): void {
  if (session.closing || !logicalSessions.has(session.sessionId)) return;
  emitSessionUpdate(session.sessionId, { type: "providers_update", providers: providerStatuses(session) });
}

function emitInventory(session: LogicalSession): void {
  if (session.closing) return;
  emitSessionUpdate(session.sessionId, { type: "available_models_update", available_models: availableModels(session) });
  emitProviders(session);
}

function currentModelFor(model: CatalogModel | undefined): CurrentModel {
  const name = model?.display_name ?? "provider";
  const entry = model ? catalogEntry(model.provider) : undefined;
  const label = entry ? PROVIDER_LABELS[entry.endpoint.kind] : "provider";
  const account = entry?.endpoint.account ? ` · ${entry.endpoint.account}` : "";
  return {
    resolved_id: model?.id ?? "provider",
    display_name_short: name,
    display_name_long: `${name} (${label}${account})`,
    supports_effort: model?.supports_effort ?? false,
    supported_effort_levels: model?.supported_effort_levels ?? [],
    is_authoritative: true,
  };
}

function accountFor(entry: CatalogEntry | undefined): AccountInfo {
  if (!entry) return {};
  const { endpoint } = entry;
  if (endpoint.kind === "github-copilot") {
    return {
      ...(endpoint.account ? { email: endpoint.account } : {}),
      subscription_type: "GitHub Copilot",
      token_source: endpoint.token ? "saved token / gh auth / environment" : "Copilot CLI login",
      api_provider: "github-copilot",
    };
  }
  let host: string | undefined;
  try {
    host = endpoint.baseUrl ? new URL(endpoint.baseUrl).host : undefined;
  } catch {
    host = undefined;
  }
  return {
    api_key_source: endpoint.apiKey ? "saved key / environment" : "none",
    api_provider: endpoint.kind,
    ...(host ? { organization: host } : {}),
  };
}

// --- Provider turns -------------------------------------------------------------------------

/** Queue a prompt for the provider; false hands it to the Claude runtime of a shared session. */
function enqueuePrompt(
  session: LogicalSession,
  command: Extract<BridgeCommand, { command: "prompt" }>,
  requestId: string | undefined,
): boolean {
  const text: string[] = [];
  const attachments: QueuedPrompt["attachments"] = [];
  for (const block of contentFromPrompt(command)) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "image") {
      attachments.push({ type: "blob", data: block.source.data, mimeType: block.source.media_type });
    }
  }
  const reject = (reason: string) => {
    writeEvent({ event: "user_message_rejected", session_id: session.sessionId, message_uuid: command.message_uuid, reason }, requestId);
    return true;
  };
  if (text.length === 0 && attachments.length === 0) return reject("prompt contained no supported content");
  let userText = text.join("\n\n");
  const typedText = userText;
  const slash = /^\s*\/([A-Za-z][\w:.-]*)(?:\s+([\s\S]*))?$/.exec(userText);
  if (slash) {
    const name = (slash[1] as string).toLowerCase();
    const args = (slash[2] ?? "").trim();
    if (name === "compact" || name === "context" || name === "agent-resume" || name === "agent-discard") {
      const kind = name === "agent-resume" ? "agent_resume" : name === "agent-discard" ? "agent_discard" : name;
      session.queue.push({ kind, messageUuid: command.message_uuid, prompt: args, attachments: [] });
      writeEvent({ event: "user_message_queued", session_id: session.sessionId, message_uuid: command.message_uuid }, requestId);
      dispatchNextPrompt(session);
      return true;
    }
    const expanded = expandBuiltinPrompt(name, args) ?? expandCustomCommand(session.cwd, slash[1] as string, args);
    if (expanded) {
      userText = expanded.prompt;
    } else if (session.claude) {
      // A Claude Code command that does not need the model (/cost, /color, /memory...): Claude runs it.
      session.discardReply = true;
      session.turnOrigin = CLAUDE_ORIGIN;
      return false;
    } else {
      const entry = currentEntry(session);
      const label = entry ? PROVIDER_LABELS[entry.endpoint.kind] : "this provider";
      return reject(`/${slash[1]} needs a Claude session and is not available in a ${label}-only session.`);
    }
  }
  const origin = currentOrigin(session);
  if (origin === AGENT_ORIGIN && attachments.length > 0) return reject("agent mode does not take images; switch to /mode classic to send them.");
  const context = takeContext(session, origin);
  recordUserPrompt(session, userText, typedText, command.message_uuid);
  if (origin === AGENT_ORIGIN) {
    session.queue.push({ kind: "agent", messageUuid: command.message_uuid, prompt: userText, ...(context ? { context } : {}), attachments });
  } else {
    const prompt = context ? `${context}\n\n${userText}` : userText;
    session.queue.push({ kind: "prompt", messageUuid: command.message_uuid, prompt, attachments });
  }
  writeEvent({ event: "user_message_queued", session_id: session.sessionId, message_uuid: command.message_uuid }, requestId);
  dispatchNextPrompt(session);
  return true;
}

function dispatchNextPrompt(session: LogicalSession): void {
  if (session.closing || session.activeMessageUuid) return;
  const next = session.queue.shift();
  if (!next) return;
  const group = session.group;
  session.activeMessageUuid = next.messageUuid;
  session.turnError = undefined;
  session.responseStarted = false;
  session.streamedMessages.clear();
  writeEvent({ event: "user_message_started", session_id: session.sessionId, message_uuid: next.messageUuid, source: "command_lifecycle" });
  emitSessionUpdate(session.sessionId, { type: "session_status_update", status: "requesting" });
  if (next.kind === "context") {
    void reportContext(session);
    return;
  }
  if (next.kind === "agent_discard") {
    void discardSavedAgentRun(session);
    return;
  }
  if (!group) {
    session.turnError = "no provider model is selected";
    finishTurn(session, false);
    return;
  }
  if (next.kind === "compact") {
    void compactProviderSession(session, group, next.prompt);
    return;
  }
  void startPrompt(session, group, next);
}

/** Save the files for `/rewind`, then answer the prompt unless it was cancelled meanwhile. */
async function startPrompt(session: LogicalSession, group: ProviderGroup, next: QueuedPrompt): Promise<void> {
  const saving = checkpointStore().save(session.sessionId, session.cwd, next.messageUuid);
  if (saving) {
    session.startingMessageUuid = next.messageUuid;
    await saving;
    if (session.startingMessageUuid !== next.messageUuid) return;
    session.startingMessageUuid = undefined;
  }
  if (session.activeMessageUuid !== next.messageUuid || session.group !== group) return;
  if (next.kind === "agent" || next.kind === "agent_resume") {
    await runAgentPrompt(session, next);
    return;
  }
  try {
    await group.handle.send({ prompt: next.prompt, ...(next.attachments.length > 0 ? { attachments: next.attachments } : {}) });
  } catch (error) {
    if (session.activeMessageUuid !== next.messageUuid) return;
    session.turnError = errorMessage(error);
    finishTurn(session, false);
  }
}

/** Answer a prompt in agent mode: orchestrator, isolated workers, then a tool-less summary. */
async function runAgentPrompt(session: LogicalSession, next: QueuedPrompt): Promise<void> {
  const model = catalogModel(session.providerModel ?? "");
  if (!model) {
    session.turnError = "no provider model is selected";
    finishTurn(session, false);
    return;
  }
  let run: AgentRun;
  const saved = await loadAgentRun(session.cwd);
  if (session.activeMessageUuid !== next.messageUuid) return;
  if (next.kind === "agent_resume") {
    if (!saved) {
      session.turnError = "no interrupted agent run to resume in this project";
      finishTurn(session, false);
      return;
    }
    if (session.executionMode !== "agent") {
      session.executionMode = "agent";
      emitSessionUpdate(session.sessionId, { type: "execution_mode_update", execution_mode: "agent" });
    }
    run = new AgentRun(agentHost(session, model), saved.request, saved.context, saved);
  } else if (saved?.session_id === session.sessionId) {
    // A new plan would overwrite the saved one: the conversation's interrupted run continues instead.
    run = new AgentRun(agentHost(session, model), saved.request, saved.context, saved, next.prompt);
  } else if (saved) {
    session.turnError = `an interrupted agent run of another conversation is saved in this project (${describeSavedRun(saved)}): /agent-resume continues it here, /agent-discard drops it`;
    finishTurn(session, false);
    return;
  } else {
    run = new AgentRun(agentHost(session, model), next.prompt, next.context);
  }
  session.agentRun = run;
  // A /config change of the worker count reaches the running plan at once.
  const unsubscribe = onMaxParallelAgentsChange(() => {
    void readMaxParallelAgents(session.cwd).then((limit) => run.setMaxParallel(limit));
  });
  let outcome: Awaited<ReturnType<AgentRun["run"]>>;
  try {
    outcome = await run.run();
  } finally {
    unsubscribe();
  }
  if (session.agentRun === run) session.agentRun = undefined;
  if (session.activeMessageUuid !== next.messageUuid) return;
  if (outcome.error) session.turnError = `agent mode: ${outcome.error}`;
  finishTurn(session, outcome.cancelled);
}

/** `/agent-discard`: forget the interrupted agent run of the project. */
async function discardSavedAgentRun(session: LogicalSession): Promise<void> {
  const messageUuid = session.activeMessageUuid;
  const saved = await loadAgentRun(session.cwd);
  if (saved) await clearAgentRun(session.cwd);
  if (session.activeMessageUuid !== messageUuid) return;
  session.discardReply = true;
  startResponse(session);
  emitText(session, saved ? `Discarded the interrupted agent run (${describeSavedRun(saved)}).` : "There is no interrupted agent run in this project.");
  finishTurn(session, false);
}

/** Tell the user an agent run of the project was interrupted and how to continue it; its conversation shows its Todo again. */
async function announceSavedAgentRun(session: LogicalSession): Promise<void> {
  const saved = await loadAgentRun(session.cwd);
  if (!saved || session.closing) return;
  const how = saved.state === "running" ? "OmniCli stopped during" : "An interruption stopped";
  const own = saved.session_id === session.sessionId;
  if (own) {
    if (session.executionMode !== "agent") {
      session.executionMode = "agent";
      emitSessionUpdate(session.sessionId, { type: "execution_mode_update", execution_mode: "agent" });
    }
    emitSessionUpdate(session.sessionId, {
      type: "agent_run_update",
      run: savedRunSnapshot(saved, "Interrupted: send a message to continue where it stopped, or /agent-discard to drop it."),
    });
  }
  emitSessionUpdate(session.sessionId, {
    type: "system_notice_update",
    severity: "warning",
    message: own
      ? `${how} this conversation's agent run: ${describeSavedRun(saved)}. Send a message (or /agent-resume) to continue it where it stopped, or /agent-discard to drop it.`
      : `${how} an agent run in this project: ${describeSavedRun(saved)}. Type /agent-resume to continue it where it stopped, or /agent-discard to drop it before starting another.`,
  });
}

function agentHost(session: LogicalSession, model: CatalogModel): AgentRunHost {
  return {
    open: (spec) => providerBackend().openSession({
      ...sessionOptions(session, model, copilotFor(session, model), byokEntries(), shapingFor(windowOf(model))),
      onPermission: spec.onPermission,
      tools: spec.tools,
      ...(spec.availableTools ? { availableTools: spec.availableTools } : {}),
      systemMessage: spec.systemMessage,
      hooks: spec.hooks,
    }),
    settlePermission: (request) => settleProviderPermission(session, request),
    publish: (snapshot) => {
      if (!session.closing) emitSessionUpdate(session.sessionId, { type: "agent_run_update", run: snapshot });
    },
    workerEvent: (taskId, attempt, event) => {
      if (!session.closing) emitSessionUpdate(session.sessionId, { type: "agent_worker_update", task_id: taskId, attempt, event });
    },
    emitText: (text) => {
      startResponse(session);
      emitText(session, text);
    },
    diff: (paths) => gitDiff(session.cwd, paths),
    maxParallel: () => readMaxParallelAgents(session.cwd),
    contextWindow: () => resolveContextWindow(model),
    // Agent sessions are not the logical session's: the status bar shows the run's fullest one.
    contextUsage: (percent, windowTokens) => {
      session.contextPercentage = percent;
      session.agentContextWindow = windowTokens;
    },
    persist: (state) => {
      const saved: SavedAgentRun | undefined = state && {
        version: 1,
        cwd: session.cwd,
        session_id: session.sessionId,
        request: state.request,
        ...(state.context ? { context: state.context } : {}),
        state: state.state,
        saved_at: Date.now(),
        tasks: state.tasks,
        briefs: state.briefs,
      };
      void (saved ? saveAgentRun(saved) : clearAgentRun(session.cwd));
    },
  };
}

async function compactProviderSession(session: LogicalSession, group: ProviderGroup, instructions: string): Promise<void> {
  await runCompaction(session, group, { trigger: "manual", ...(instructions ? { customInstructions: instructions } : {}) });
  if (session.group === group) finishTurn(session, false);
}

/** Compact the runtime's history, reporting it as the app's compaction; undefined when it failed. */
async function runCompaction(
  session: LogicalSession,
  group: ProviderGroup,
  params: { trigger: "manual" | "model_switch"; customInstructions?: string; tokenLimit?: number },
): Promise<{ tokensRemoved: number } | undefined> {
  const id = session.sessionId;
  const compact = group.handle.rpc?.history?.compact;
  emitSessionUpdate(id, { type: "compaction_update", phase: "started" });
  const started = Date.now();
  try {
    if (!compact) throw new Error("this provider runtime cannot compact its history");
    const result = await compact(params);
    if (!result.success) throw new Error("the conversation could not be compacted");
    emitSessionUpdate(id, {
      type: "compaction_update",
      phase: "boundary",
      trigger: params.trigger === "manual" ? "manual" : "auto",
      pre_tokens: result.tokensRemoved,
      duration_ms: Date.now() - started,
    });
    emitSessionUpdate(id, { type: "compaction_update", phase: "finished", result: "success" });
    session.seen.set(group.key, session.transcript.length);
    return { tokensRemoved: result.tokensRemoved };
  } catch (error) {
    emitSessionUpdate(id, { type: "compaction_update", phase: "finished", result: "failed", error_code: "unknown", error: errorMessage(error) });
    return undefined;
  }
}

const CONTEXT_SOURCES = {
  configured: "set in providers.json",
  provider: "reported by the provider's API",
  server: "reported by the server",
  default: "OmniCli's default: the provider does not report it (set context_window in providers.json)",
} as const;

/** `/context` of a provider model: its usage against the window the provider's API reports. */
async function reportContext(session: LogicalSession): Promise<void> {
  const messageUuid = session.activeMessageUuid;
  const model = catalogModel(session.providerModel ?? "");
  const entry = currentEntry(session);
  let window = model ? await resolveContextWindow(model) : undefined;
  const source = model?.contextSource ? CONTEXT_SOURCES[model.contextSource] : undefined;
  let usage = session.contextUsage;
  try {
    const info = (await session.group?.handle.rpc?.metadata?.contextInfo?.({
      promptTokenLimit: window ?? 0,
      outputTokenLimit: 0,
      resolveOutputTokenLimit: false,
    }))?.contextInfo;
    if (info) {
      usage = {
        currentTokens: info.totalTokens,
        tokenLimit: info.limit,
        systemTokens: info.systemTokens,
        toolDefinitionsTokens: info.toolDefinitionsTokens,
        mcpToolsTokens: info.mcpToolsTokens,
        conversationTokens: info.conversationTokens,
        ...(usage?.messages !== undefined ? { messages: usage.messages } : {}),
      };
    }
  } catch {
    // The last usage report stands in for the measurement.
  }
  let reported: string | undefined = source;
  if (!window && usage && usage.tokenLimit > 0) {
    window = usage.tokenLimit;
    reported = "assumed by the runtime";
  }
  if (session.activeMessageUuid !== messageUuid) return;
  session.discardReply = true;
  emitText(session, contextReport(session, model, entry, window, reported, usage, session.lastRequestTokens));
  finishTurn(session, false);
}

/** Tokens the server adds to each request (LibreChat agent instructions), seen only in what its API bills. */
function serverAddedTokens(usage: ContextUsage | undefined, billed: { input: number; output: number } | undefined): number {
  if (!usage || !billed) return 0;
  const added = billed.input + billed.output - usage.currentTokens;
  return added > Math.max(1_000, usage.currentTokens * 0.1) ? added : 0;
}

/** The status bar's share of the context window in use. */
function updateContextPercentage(session: LogicalSession): void {
  const usage = session.contextUsage;
  if (!usage) return;
  const window = session.contextWindow ?? usage.tokenLimit;
  const used = usage.currentTokens + serverAddedTokens(usage, session.lastRequestTokens);
  if (window > 0) {
    session.contextPercentage = Math.min(100, Math.round((used / window) * 100));
    session.agentContextWindow = undefined;
  }
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
  return String(count);
}

function contextReport(
  session: LogicalSession,
  model: CatalogModel | undefined,
  entry: CatalogEntry | undefined,
  window: number | undefined,
  source: string | undefined,
  usage: ContextUsage | undefined,
  billed: { input: number; output: number } | undefined,
): string {
  const label = entry ? PROVIDER_LABELS[entry.endpoint.kind] : "provider";
  const account = entry?.endpoint.account ? ` · ${entry.endpoint.account}` : "";
  const lines = [
    "## Context Usage",
    "",
    `**Model:** ${model?.display_name ?? session.providerModel ?? "provider"} (${label} · ${entry?.endpoint.name ?? "?"}${account})`,
  ];
  const addedByServer = serverAddedTokens(usage, billed);
  const used = usage ? usage.currentTokens + addedByServer : billed ? billed.input + billed.output : undefined;
  if (window) {
    const pct = used !== undefined ? ` (${Math.min(100, Math.round((used / window) * 100))}%)` : "";
    lines.push(`**Tokens:** ${used !== undefined ? formatTokens(used) : "?"} / ${formatTokens(window)}${pct}`);
    lines.push(`**Context window:** ${window.toLocaleString("en-US")} tokens, ${source}`);
  } else {
    lines.push(`**Tokens:** ${used !== undefined ? formatTokens(used) : "?"} / unknown`);
    lines.push("**Context window:** unknown, the provider's API does not expose it");
  }
  if (billed) lines.push(`**Last request:** ${formatTokens(billed.input)} input + ${formatTokens(billed.output)} output tokens, reported by the provider's API`);
  if (!usage) {
    if (!billed) lines.push("", "The usage is measured from the first request sent to this model.");
    return lines.join("\n");
  }
  const mcp = usage.mcpToolsTokens ?? 0;
  const rows: Array<[string, number | undefined]> = [
    ["System prompt", usage.systemTokens],
    ["Tool definitions", usage.toolDefinitionsTokens !== undefined ? usage.toolDefinitionsTokens - mcp : undefined],
    ["MCP tools", mcp > 0 ? mcp : undefined],
    [usage.messages !== undefined ? `Messages (${usage.messages})` : "Messages", usage.conversationTokens],
    ["Added by the server", addedByServer > 0 ? addedByServer : undefined],
  ];
  lines.push("", "| Category | Tokens | Share |", "|---|---:|---:|");
  const share = (count: number) => (window ? `${((count / window) * 100).toFixed(1)}%` : "");
  for (const [name, count] of rows) {
    if (count !== undefined) lines.push(`| ${name} | ${formatTokens(count)} | ${share(count)} |`);
  }
  const free = window ? Math.max(0, window - (used ?? 0)) : 0;
  if (window) lines.push(`| Free space | ${formatTokens(free)} | ${share(free)} |`);
  return lines.join("\n");
}

function emitText(session: LogicalSession, text: string): void {
  if (text) emitSessionUpdate(session.sessionId, { type: "agent_message_chunk", content: { type: "text", text } });
}

function flushText(session: LogicalSession): void {
  emitText(session, session.artifacts.flush());
}

function finishTurn(session: LogicalSession, aborted: boolean): void {
  if (!session.activeMessageUuid) return;
  flushText(session);
  session.activeMessageUuid = undefined;
  session.phase = "working";
  if (session.closing) return;
  const queued = session.queue.length;
  if (session.turnError && !aborted) {
    writeEvent({ event: "turn_error", session_id: session.sessionId, message: session.turnError, queued_turn_count: queued, error_kind: "other", recoverable: true });
  } else {
    writeEvent({ event: "turn_complete", session_id: session.sessionId, queued_turn_count: queued, ...(aborted ? { terminal_reason: "aborted_streaming" as const } : {}) });
  }
  session.turnError = undefined;
  emitSessionUpdate(session.sessionId, { type: "session_status_update", status: "idle" });
  dispatchNextPrompt(session);
}

function startResponse(session: LogicalSession): void {
  if (session.responseStarted) return;
  session.responseStarted = true;
  emitSessionUpdate(session.sessionId, { type: "agent_response_started" });
}

function setPhase(session: LogicalSession, phase: "working" | "thinking" | "tool_input"): void {
  if (session.phase === phase) return;
  session.phase = phase;
  emitSessionUpdate(session.sessionId, { type: "agent_activity_update", phase });
}

function handleRuntimeEvent(session: LogicalSession, event: ProviderRuntimeEvent): void {
  if (session.closing) return;
  const data = asRecordOrNull(event.data) ?? {};
  const id = session.sessionId;
  if (event.type === "assistant.message_delta" || event.type === "assistant.message" || event.type === "tool.execution_start") {
    setPhase(session, "working");
  }
  switch (event.type) {
    case "assistant.message_delta": {
      const text = stringField(data, "deltaContent");
      if (!text) return;
      startResponse(session);
      const messageId = stringField(data, "messageId");
      if (messageId) session.streamedMessages.add(messageId);
      emitText(session, session.artifacts.push(text));
      return;
    }
    case "assistant.reasoning_delta":
      startResponse(session);
      setPhase(session, "thinking");
      return;
    case "assistant.tool_call_delta":
      if ((event as { agentId?: string }).agentId === undefined && !isAskUserTool(stringField(data, "toolName") ?? "")) {
        startResponse(session);
        setPhase(session, "tool_input");
      }
      return;
    case "assistant.message": {
      const messageId = stringField(data, "messageId");
      const content = stringField(data, "content");
      if (content && !(messageId && session.streamedMessages.has(messageId))) {
        startResponse(session);
        emitText(session, session.artifacts.push(content) + session.artifacts.flush());
      }
      return;
    }
    case "tool.execution_start": {
      flushText(session);
      const toolCall = providerToolCall(data);
      if (!toolCall) return;
      if (isAskUserTool(stringField(data, "toolName") ?? "")) {
        session.hiddenToolCalls.add(toolCall.tool_call_id);
        return;
      }
      startResponse(session);
      emitSessionUpdate(id, { type: "tool_call", tool_call: toolCall });
      return;
    }
    case "tool.execution_complete": {
      const update = providerToolCallUpdate(data);
      if (!update || session.hiddenToolCalls.delete(update.tool_call_id)) return;
      emitSessionUpdate(id, { type: "tool_call_update", tool_call_update: update });
      return;
    }
    case "assistant.usage": {
      const input = typeof data.inputTokens === "number" ? data.inputTokens : undefined;
      if (input !== undefined && input > 0) {
        session.lastRequestTokens = { input, output: typeof data.outputTokens === "number" ? data.outputTokens : 0 };
        updateContextPercentage(session);
      }
      return;
    }
    case "session.usage_info": {
      const count = (value: unknown) => (typeof value === "number" && value >= 0 ? value : undefined);
      const limit = count(data.tokenLimit) ?? 0;
      const current = count(data.currentTokens) ?? 0;
      const systemTokens = count(data.systemTokens);
      const toolDefinitionsTokens = count(data.toolDefinitionsTokens);
      const conversationTokens = count(data.conversationTokens);
      session.contextUsage = {
        currentTokens: current,
        tokenLimit: limit,
        ...(systemTokens !== undefined ? { systemTokens } : {}),
        ...(toolDefinitionsTokens !== undefined ? { toolDefinitionsTokens } : {}),
        ...(conversationTokens !== undefined ? { conversationTokens } : {}),
        messages: count(data.messagesLength) ?? 0,
      };
      updateContextPercentage(session);
      return;
    }
    case "session.title_changed": {
      const title = stringField(data, "title");
      if (title && !session.claude) emitSessionUpdate(id, { type: "session_title_update", title });
      return;
    }
    case "session.error":
      session.turnError = stringField(data, "message") ?? "The provider reported an error.";
      if (!session.activeMessageUuid) slashError(id, session.turnError);
      return;
    case "session.idle":
      finishTurn(session, data.aborted === true);
      return;
    default:
  }
}

// --- Session features -----------------------------------------------------------------------

async function setProviderEffort(session: LogicalSession, effort: EffortLevel | null, requestId: string | undefined): Promise<void> {
  const model = catalogModel(session.providerModel ?? "");
  if (effort !== null && (!model?.supports_effort || !model.supported_effort_levels.includes(effort))) {
    slashError(session.sessionId, "failed to set effort: Choose an effort level supported by the current model.", requestId);
    return;
  }
  if (session.activeMessageUuid) {
    slashError(session.sessionId, "failed to set effort: wait for the current turn to finish", requestId);
    return;
  }
  try {
    if (model && session.group) await session.group.handle.setModel(model.sdkId, effort ? { reasoningEffort: effort } : undefined);
  } catch (error) {
    slashError(session.sessionId, `failed to set effort: ${errorMessage(error)}`, requestId);
    return;
  }
  session.effort = effort ?? undefined;
  emitSessionUpdate(session.sessionId, { type: "config_option_update", option_id: "effortLevel", value: effort }, requestId);
}

/** The quota of every connected Copilot account. Other providers expose none. */
async function providerUsageWindows(): Promise<StructuredModelUsageWindow[]> {
  const backend = providerBackend();
  if (!backend.copilotQuota) return [];
  const accounts = catalogEntries().filter((entry) => entry.endpoint.kind === "github-copilot" && entry.status.state !== "error");
  const results = await Promise.all(accounts.map(async (entry) => {
    try {
      const snapshots = await (backend.copilotQuota as NonNullable<typeof backend.copilotQuota>)(entry.endpoint);
      const who = entry.status.account || entry.endpoint.account || entry.status.name;
      const windows: StructuredModelUsageWindow[] = [];
      for (const [name, snapshot] of Object.entries(snapshots)) {
        if (!snapshot || snapshot.isUnlimitedEntitlement) continue;
        windows.push({
          display_name: `${entry.status.label} (${who}) · ${name.replaceAll("_", " ")}`,
          utilization: Math.max(0, Math.min(100, 100 - snapshot.remainingPercentage)),
          ...(snapshot.resetDate ? { resets_at: new Date(snapshot.resetDate).toISOString() } : {}),
        });
      }
      return windows;
    } catch {
      return [];
    }
  }));
  return results.flat();
}

/** Connected providers that report no quota, named in the subscription line. */
function quotaLessProviders(): string[] {
  const names = catalogEntries()
    .filter((entry) => entry.endpoint.kind !== "github-copilot" && entry.status.state !== "error")
    .map((entry) => entry.status.label);
  return Array.from(new Set(names));
}

function mergeUsage(
  event: Extract<BridgeEvent, { event: "usage_snapshot" }>,
  windows: StructuredModelUsageWindow[],
): Extract<BridgeEvent, { event: "usage_snapshot" }> {
  const others = quotaLessProviders();
  const suffix = others.length > 0 ? ` + ${others.join(", ")} (no quota)` : "";
  if (event.snapshot) {
    const claudeLimits = event.snapshot.rate_limits_available !== false;
    return {
      ...event,
      snapshot: {
        ...event.snapshot,
        subscription_type: `${event.snapshot.subscription_type ?? "Claude"}${suffix}`,
        rate_limits_available: claudeLimits || windows.length > 0,
        model_scoped: [...(claudeLimits ? event.snapshot.model_scoped ?? [] : []), ...windows],
      },
    };
  }
  if (windows.length === 0) return event;
  return {
    event: "usage_snapshot",
    session_id: event.session_id,
    snapshot: { subscription_type: `GitHub Copilot${suffix}`, rate_limits_available: true, model_scoped: windows },
  };
}

async function reportUsage(session: LogicalSession, label: string, requestId: string | undefined): Promise<void> {
  const sessionId = session.sessionId;
  const windows = await providerUsageWindows();
  const others = quotaLessProviders();
  if (windows.length === 0) {
    writeEvent({ event: "usage_snapshot", session_id: sessionId, error: `${others.length > 0 ? others.join(", ") : label} does not report usage limits.` }, requestId);
    return;
  }
  const suffix = others.length > 0 ? ` + ${others.join(", ")} (no quota)` : "";
  writeEvent({
    event: "usage_snapshot",
    session_id: sessionId,
    snapshot: { subscription_type: `GitHub Copilot${suffix}`, rate_limits_available: true, model_scoped: windows },
  }, requestId);
}

// --- Rewind ---------------------------------------------------------------------------------

/** The saved prompts of a provider session, most recent first. */
function rewindTargets(sessionId: string): RewindTarget[] {
  const targets: RewindTarget[] = [];
  readStoredTurns(sessionId).forEach((turn, index) => {
    const firstText = turn.text.replace(/\s+/g, " ").trim();
    if (turn.role !== "user" || !firstText) return;
    targets.push({ uuid: storedTurnId(turn, index), first_text: firstText, input_text: turn.text, index });
  });
  return targets.reverse();
}

/**
 * Go back to a saved prompt: the files first when asked, then the conversation, which a fresh
 * runtime continues from the turns before it. The prompt goes back into the input.
 */
async function rewindProviderSession(
  session: LogicalSession,
  command: Extract<BridgeCommand, { command: "rewind" }>,
  requestId: string | undefined,
): Promise<void> {
  const sessionId = session.sessionId;
  const mode = command.restore_mode;
  if (session.activeMessageUuid || session.queue.length > 0) {
    slashError(sessionId, "failed to rewind: wait for the current turn to finish", requestId);
    return;
  }
  const turns = readStoredTurns(sessionId);
  const index = turns.findIndex((turn, at) => turn.role === "user" && storedTurnId(turn, at) === command.target_user_message_id);
  const target = turns[index];
  const model = catalogModel(session.providerModel ?? "");
  if (!target) {
    slashError(sessionId, `failed to rewind: unknown rewind target: ${command.target_user_message_id}`, requestId);
    return;
  }
  if (!model && mode !== "code") {
    slashError(sessionId, "failed to rewind: no provider model is selected", requestId);
    return;
  }
  let fileResult: RewindFilesResult | undefined;
  if (mode !== "conversation") {
    fileResult = await checkpointStore().restore(sessionId, session.cwd, storedTurnId(target, index));
    if (!fileResult.can_rewind) {
      slashError(sessionId, `failed to restore files: ${fileResult.error ?? "no checkpoint"}`, requestId);
      return;
    }
  }
  if (mode !== "code" && model) {
    try {
      // A fresh runtime forgets the later turns; the kept ones reach it as context.
      await openGroup(session, model);
    } catch (error) {
      const message = `the conversation could not be rewound: ${errorMessage(error)}`;
      if (fileResult) writeEvent({ event: "rewind_result", session_id: sessionId, restore_mode: mode, status: "partial_failure", file_result: fileResult, message: `Files were restored, but ${message}` }, requestId);
      else slashError(sessionId, `failed to rewind: ${message}`, requestId);
      return;
    }
    const kept = turns.slice(0, index);
    rewriteStoredTurns(sessionId, kept);
    const historyUpdates = kept.map(storedTurnUpdate);
    session.transcript = [];
    session.seen = new Map();
    seedTranscript(session, historyUpdates, kept);
    announceProviderSession(session, model, true, historyUpdates, requestId, target.text);
  }
  if (fileResult || mode === "code") {
    writeEvent({ event: "rewind_result", session_id: sessionId, restore_mode: mode, status: "success", ...(fileResult ? { file_result: fileResult } : {}) }, requestId);
  }
}

function exportTranscript(session: LogicalSession, requestId: string | undefined): void {
  const updates: SessionUpdate[] = session.transcript.map((entry) => entry.role === "user"
    ? { type: "user_message_chunk", content: { type: "text", text: entry.text } }
    : { type: "agent_message_chunk", content: { type: "text", text: entry.text } });
  writeEvent({ event: "session_history_export", session_id: session.sessionId, updates, last: true, omitted_updates: 0 }, requestId);
}

const MCP_STATES: ReadonlySet<string> = new Set(["connected", "failed", "needs-auth", "pending", "disabled"]);

async function mcpServers(session: LogicalSession): Promise<McpServerStatus[]> {
  const configured = claudeMcpServers(session.cwd);
  let live: Array<{ name: string; status: string; error?: string }> = [];
  try {
    live = (await session.group?.handle.rpc?.mcp?.list?.())?.servers ?? [];
  } catch {
    live = [];
  }
  return Object.keys(configured).map((name) => {
    const state = live.find((server) => server.name === name);
    const status = state && MCP_STATES.has(state.status) ? state.status as McpServerStatus["status"] : "pending";
    return { name, status, ...(state?.error ? { error: state.error } : {}), tools: [] };
  });
}

/** `/btw`: answer from a throwaway session that sees the conversation but cannot touch the workspace. */
async function answerSideQuestion(session: LogicalSession, btwId: string, question: string, requestId: string | undefined): Promise<void> {
  const sessionId = session.sessionId;
  const fail = (error: string) =>
    writeEvent({ event: "btw_failed", session_id: sessionId, btw_id: btwId, question, error }, requestId);
  const model = catalogModel(session.providerModel ?? "");
  if (!model) {
    fail("no provider model is selected");
    return;
  }
  let handle: ProviderSessionHandle | undefined;
  try {
    handle = await providerBackend().openSession({
      ...sessionOptions(session, model, copilotFor(session, model), byokEntries(), shapingFor(windowOf(model))),
      mcpServers: {},
      skillDirectories: [],
      onPermission: () => Promise.resolve({ kind: "reject", feedback: "Side questions cannot use tools." }),
    });
    if (!handle.sendAndWait) throw new Error("this provider runtime cannot answer side questions");
    const history = session.transcript.slice(-40).map((entry) =>
      `${entry.role === "user" ? "User" : "Assistant"}: ${entry.text.slice(0, ENTRY_CHAR_LIMIT)}`).join("\n\n");
    const prompt = [
      history ? `<conversation_context>\n${history}\n</conversation_context>\n` : "",
      "This is a quick side question about the conversation above. Answer it directly and briefly, without using tools.",
      "",
      question,
    ].join("\n");
    const reply = await handle.sendAndWait({ prompt }, 180_000);
    const answer = reply?.data?.content?.trim();
    if (!answer) throw new Error("the model returned no answer");
    writeEvent({ event: "btw_result", session_id: sessionId, btw_id: btwId, question, answer, metadata: { synthetic: false } }, requestId);
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    if (handle) await ignoreErrors(() => (handle as ProviderSessionHandle).disconnect());
  }
}

// --- Permissions ----------------------------------------------------------------------------

function requestPermission(
  session: LogicalSession,
  request: Record<string, unknown>,
): Promise<ProviderPermissionDecision> {
  if (session.closing) return Promise.resolve({ kind: "reject", feedback: "Session closed." });
  const toolCallId = stringField(request, "toolCallId") ?? `permission-${randomUUID()}`;
  const toolCall = permissionToolCall(toolCallId, request);
  return new Promise((resolve) => {
    session.pendingPermissions.set(toolCallId, resolve);
    session.userPermissions.add(toolCallId);
    writeEvent({
      event: "permission_request",
      session_id: session.sessionId,
      request: {
        tool_call: toolCall,
        options: [
          { option_id: "allow_once", name: "Allow once", kind: "allow_once" },
          { option_id: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  });
}

/** A provider permission request, settled by the session's mode or by the user. */
async function settleProviderPermission(
  session: LogicalSession,
  request: Record<string, unknown>,
): Promise<ProviderPermissionDecision> {
  const policy = policyForMode(session.modeId);
  if (policy === "approve") return { kind: "approve-once" };
  if (policy === "review") {
    const toolCallId = stringField(request, "toolCallId") ?? `permission-${randomUUID()}`;
    const verdict = await reviewAction(session, permissionToolCall(toolCallId, request));
    if (verdict?.approve) return { kind: "approve-once" };
    if (verdict) return { kind: "reject", feedback: `An AI reviewer denied this action: ${verdict.reason || "no reason given"}` };
  }
  return requestPermission(session, request);
}

/** A Claude permission request the session's mode settles, falling back to the user. */
async function settleClaudePermission(
  session: LogicalSession,
  event: Extract<BridgeEvent, { event: "permission_request" }>,
): Promise<void> {
  const { request } = event;
  const toolCallId = request.tool_call.tool_call_id;
  const option = (kind: string) =>
    request.options.find((entry) => entry.kind === `${kind}_once`) ?? request.options.find((entry) => entry.kind.startsWith(kind));
  const allow = option("allow");
  const reject = option("reject");
  const forward = () => {
    session.userPermissions.add(toolCallId);
    writeEvent(event);
  };
  // Claude registers the request before announcing it; answer after that.
  await Promise.resolve();
  if (!allow) {
    forward();
    return;
  }
  const verdict: ReviewVerdict | undefined =
    policyForMode(session.modeId) === "review" ? await reviewAction(session, request.tool_call) : { approve: true, reason: "" };
  const chosen = verdict && (verdict.approve ? allow : reject);
  if (!chosen) {
    forward();
    return;
  }
  handleInteractionCommand({
    command: "permission_response",
    session_id: session.sessionId,
    tool_call_id: toolCallId,
    outcome: { outcome: "selected", option_id: chosen.option_id },
  });
}

/** Asks a model whether the action fits the conversation; undefined leaves the decision to the user. */
async function reviewAction(session: LogicalSession, toolCall: ToolCall): Promise<ReviewVerdict | undefined> {
  if (isReadOnlyAction(toolCall)) return { approve: true, reason: "" };
  const notice = (message: string) =>
    emitSessionUpdate(session.sessionId, { type: "system_notice_update", severity: "warning", message });
  const model = catalogModel(session.providerModel ?? "") ?? catalogModels()[0];
  if (!model) {
    notice(`Auto + Review: no provider model is connected to review "${toolCall.title}"; asking you instead.`);
    return undefined;
  }
  let handle: ProviderSessionHandle | undefined;
  try {
    handle = await providerBackend().openSession({
      ...sessionOptions(session, model, copilotFor(session, model), byokEntries(), shapingFor(windowOf(model))),
      mcpServers: {},
      skillDirectories: [],
      onPermission: () => Promise.resolve({ kind: "reject", feedback: "The reviewer cannot use tools." }),
    });
    if (!handle.sendAndWait) throw new Error("this provider runtime cannot review actions");
    const prompt = reviewPrompt({ cwd: session.cwd, history: session.transcript, pendingReply: session.assistantText }, toolCall);
    const reply = await handle.sendAndWait({ prompt }, 120_000);
    const verdict = parseReview(reply?.data?.content ?? "");
    if (!verdict) throw new Error("the reviewer gave no decision");
    bridgeLogger.info({
      target: LOG_TARGETS.BRIDGE_PERMISSION,
      eventName: "permission_reviewed",
      message: "AI reviewer settled a permission request",
      outcome: "success",
      sessionId: session.sessionId,
      toolCallId: toolCall.tool_call_id,
      fields: { approved: verdict.approve, reviewer_model: model.id },
    });
    if (!verdict.approve) notice(`Reviewer denied "${toolCall.title}": ${verdict.reason || "no reason given"}`);
    return verdict;
  } catch (error) {
    notice(`Auto + Review could not review "${toolCall.title}" (${errorMessage(error)}); asking you instead.`);
    return undefined;
  } finally {
    if (handle) await ignoreErrors(() => (handle as ProviderSessionHandle).disconnect());
  }
}

/** Keeps the bridge's mode across Claude mode reports and adds its modes to Claude's. */
function syncClaudeMode(session: LogicalSession, state: ModeState): ModeState {
  if (state.current_mode_id !== "default" || !isClaudeBridgeMode(session.modeId)) session.modeId = state.current_mode_id;
  return claudeModeState(state, session.modeId);
}

// --- Questions ------------------------------------------------------------------------------

function isAskUserTool(toolName: string): boolean {
  return /^(ask_user|askuser|ask_user_question|askuserquestion)$/i.test(toolName);
}

/** Show the provider's `ask_user` question with the same inline UI as Claude's AskUserQuestion. */
async function askUser(session: LogicalSession, request: ProviderUserInputRequest): Promise<ProviderUserInputResponse> {
  const declined = { answer: "The user declined to answer.", wasFreeform: true };
  if (session.closing) return declined;
  const toolCallId = `ask-user-${randomUUID()}`;
  const labels = (request.choices ?? []).filter((choice) => choice.trim().length > 0);
  const question = request.question.trim() || "The assistant has a question.";
  const options = labels.map((label) => ({ label, description: "" }));
  const toolCall = createToolCall(toolCallId, "AskUserQuestion", {
    questions: [{ question, header: "Question", multiSelect: false, options }],
  });
  startResponse(session);
  flushText(session);
  emitSessionUpdate(session.sessionId, { type: "tool_call", tool_call: { ...toolCall, status: "in_progress" } });
  const outcome = await new Promise<QuestionOutcome>((resolve) => {
    session.pendingQuestions.set(toolCallId, { labels, resolve });
    emitQuestionRequestEvent(session.sessionId, {
      tool_call: toolCall,
      prompt: {
        question,
        header: "Question",
        multi_select: false,
        options: labels.map((label, index) => ({ option_id: `question_${index}`, label, description: "" })),
      },
      question_index: 0,
      total_questions: 1,
    });
  });
  if (outcome.outcome !== "answered") {
    emitQuestionResult(session, toolCallId, "failed", "Question cancelled");
    return declined;
  }
  const chosen = outcome.selected_option_ids
    .map((id) => labels[Number(id.replace("question_", ""))])
    .filter((label): label is string => typeof label === "string");
  const notes = outcome.annotation?.notes?.trim();
  let response: ProviderUserInputResponse;
  if (notes) {
    response = { answer: chosen.length > 0 ? `${chosen.join(", ")}: ${notes}` : notes, wasFreeform: true };
  } else if (chosen.length > 0) {
    response = { answer: chosen.join(", "), wasFreeform: false };
  } else {
    response = { answer: "The user skipped this question.", wasFreeform: true };
  }
  emitQuestionResult(session, toolCallId, "completed", `${question}\n-> ${response.answer}`);
  return response;
}

function emitQuestionResult(session: LogicalSession, toolCallId: string, status: "completed" | "failed", text: string): void {
  emitSessionUpdate(session.sessionId, {
    type: "tool_call_update",
    tool_call_update: {
      tool_call_id: toolCallId,
      fields: { status, raw_output: text, content: [{ type: "content", content: { type: "text", text } }] },
    },
  });
}

function resolveQuestion(session: LogicalSession, toolCallId: string, outcome: QuestionOutcome): void {
  const pending = session.pendingQuestions.get(toolCallId);
  if (!pending) return;
  session.pendingQuestions.delete(toolCallId);
  pending.resolve(outcome);
}

function resolvePermission(session: LogicalSession, toolCallId: string, outcome: PermissionOutcome): void {
  const resolve = session.pendingPermissions.get(toolCallId);
  if (!resolve) return;
  session.pendingPermissions.delete(toolCallId);
  const allowed = outcome.outcome === "selected" && outcome.option_id.startsWith("allow");
  resolve(allowed ? { kind: "approve-once" } : { kind: "reject", feedback: "The user denied this action." });
}

function permissionToolCall(toolCallId: string, request: Record<string, unknown>): ToolCall {
  const kind = stringField(request, "kind") ?? "custom-tool";
  const intention = stringField(request, "intention");
  let title: string;
  let toolKindName: string;
  let rawInput: unknown = request;
  const locations: ToolCall["locations"] = [];
  switch (kind) {
    case "shell":
      title = stringField(request, "fullCommandText") ?? intention ?? "Run a command";
      toolKindName = "execute";
      rawInput = { command: stringField(request, "fullCommandText") ?? "", description: intention ?? "" };
      break;
    case "write": {
      const fileName = stringField(request, "fileName") ?? "";
      title = intention ?? `Edit ${fileName}`;
      toolKindName = "edit";
      rawInput = { file_path: fileName, diff: stringField(request, "diff") ?? "" };
      if (fileName) locations.push({ path: fileName });
      break;
    }
    case "read": {
      const path = stringField(request, "path") ?? "";
      title = intention ?? `Read ${path}`;
      toolKindName = "read";
      rawInput = { file_path: path };
      if (path) locations.push({ path });
      break;
    }
    case "url":
      title = intention ?? `Fetch ${stringField(request, "url") ?? ""}`;
      toolKindName = "fetch";
      rawInput = { url: stringField(request, "url") ?? "" };
      break;
    case "mcp":
      title = stringField(request, "toolTitle") ?? stringField(request, "toolName") ?? "MCP tool";
      toolKindName = "other";
      rawInput = jsonValue(request.args) ?? {};
      break;
    default:
      title = intention ?? stringField(request, "toolName") ?? kind;
      toolKindName = "other";
  }
  return {
    tool_call_id: toolCallId,
    title,
    kind: toolKindName,
    status: "pending",
    content: [],
    raw_input: jsonValue(rawInput),
    locations,
  };
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
