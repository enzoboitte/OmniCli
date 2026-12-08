import { execFile } from "node:child_process";
import type {
  AvailableModel,
  ProviderConfig,
  ProviderEndpoint,
  ProviderKind,
  ProviderStatus,
} from "../types.js";
import { EFFORT_LEVELS } from "../types.js";
import type { AgentSessionSpec, AgentTool } from "./orchestrator.js";
import { type ContextShaping, type ContextSource, systemMessageConfig, windowOf } from "./context_budget.js";
import { asRecordOrNull } from "./shared.js";

/** A model of the catalog: `id` is what the app selects, `sdkId` what the Copilot runtime selects. */
export interface CatalogModel extends AvailableModel {
  sdkId: string;
  /** Name of the catalog entry serving the model. */
  provider: string;
  /** Context window in tokens, once known. */
  contextWindow?: number;
  /** Who told `contextWindow`. */
  contextSource?: ContextSource;
}

/** The runtime's measurement of a session's context window. */
export interface ProviderContextInfo {
  systemTokens: number;
  conversationTokens: number;
  toolDefinitionsTokens: number;
  mcpToolsTokens: number;
  totalTokens: number;
  limit: number;
}

/** A model listed by an OpenAI-compatible endpoint, with its context window when exposed. */
export type ListedModel = AvailableModel & { contextWindow?: number };

/** A provider connection after secrets and defaults are resolved. */
export interface ResolvedEndpoint {
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  apiKey?: string;
  /** GitHub login (github-copilot), or undefined for the account the Copilot CLI is signed in with. */
  account?: string;
  token?: string;
  /**
   * The Copilot API base URL when the Copilot runtime offers this account no model: its
   * models are then served straight from the API, as an OpenAI-compatible provider.
   */
  copilotApi?: string;
  /** Context window set in the configuration for every model of the entry. */
  contextWindow?: number;
  detected: boolean;
  /** Why the endpoint could not be resolved (missing key or token). */
  error?: string;
}

export interface CatalogEntry {
  endpoint: ResolvedEndpoint;
  status: Omit<ProviderStatus, "active">;
  models: CatalogModel[];
}

export interface ByokProvider {
  endpoint: ResolvedEndpoint;
  models: CatalogModel[];
}

export interface ProviderSessionHandle {
  on(handler: (event: { type: string; data?: unknown }) => void): () => void;
  send(options: { prompt: string; attachments?: Array<{ type: "blob"; data: string; mimeType: string }> }): Promise<unknown>;
  abort(): Promise<unknown>;
  setModel(model: string, options?: { reasoningEffort?: string }): Promise<unknown>;
  disconnect(): Promise<unknown>;
  sendAndWait?(options: { prompt: string }, timeout?: number): Promise<{ data?: { content?: string } } | undefined>;
  /** Copilot SDK session RPCs; absent in tests. */
  rpc?: {
    history?: { compact?: (params?: { customInstructions?: string; trigger?: "manual" | "model_switch"; tokenLimit?: number }) => Promise<{ success: boolean; tokensRemoved: number; messagesRemoved: number }> };
    quota?: { get?: () => Promise<{ snapshots: Record<string, { isUnlimitedEntitlement: boolean; remainingPercentage: number; resetDateEpochMs?: number } | undefined> }> };
    mcp?: { list?: () => Promise<{ servers: Array<{ name: string; status: string; error?: string }> }> };
    metadata?: { contextInfo?: (params: { promptTokenLimit: number; outputTokenLimit: number; resolveOutputTokenLimit?: boolean }) => Promise<{ contextInfo?: ProviderContextInfo | null }> };
  };
}

export type ProviderPermissionDecision =
  | { kind: "approve-once" }
  | { kind: "reject"; feedback?: string };

export interface OpenSessionOptions {
  /** The Copilot entry whose identity the session uses; undefined disables Copilot models. */
  copilot?: ResolvedEndpoint;
  byok: ByokProvider[];
  model: string;
  cwd: string;
  onPermission: (request: Record<string, unknown>) => Promise<ProviderPermissionDecision>;
  /** Skill roots of the Claude configuration. */
  skillDirectories?: string[];
  /** MCP servers of the Claude configuration, in the Copilot SDK format. */
  mcpServers?: Record<string, unknown>;
  reasoningEffort?: string;
  /** Answers the model's `ask_user` questions; omitted, the tool is unavailable. */
  onUserInput?: (request: ProviderUserInputRequest) => Promise<ProviderUserInputResponse>;
  /** Agent mode: tools the bridge defines, the allowlist of the session's tools and its role prompt. */
  tools?: AgentTool[];
  availableTools?: string[];
  systemMessage?: string;
  hooks?: AgentSessionSpec["hooks"];
  /** The runtime prompt, tools and skills sized to the model's context window. */
  shaping?: ContextShaping;
}

export interface ProviderUserInputRequest {
  question: string;
  choices?: string[];
  allowFreeform?: boolean;
}

export interface ProviderUserInputResponse {
  answer: string;
  wasFreeform: boolean;
}

/** The runtime that serves provider models; the Copilot SDK in production, a fake in tests. */
export interface ProviderBackend {
  /** The signed-in login and models of a Copilot identity; throws when it cannot serve models. */
  copilotModels(endpoint: ResolvedEndpoint): Promise<{ login: string; models: Array<{ id: string; name: string; efforts?: string[]; contextWindow?: number }>; api?: string }>;
  /** The models of an OpenAI-compatible endpoint; throws when it is unreachable or refuses the key. */
  byokModels(endpoint: ResolvedEndpoint): Promise<ListedModel[]>;
  openSession(options: OpenSessionOptions): Promise<ProviderSessionHandle>;
  /** The Copilot quota of a GitHub identity, keyed by quota type; absent in tests. */
  copilotQuota?(endpoint: ResolvedEndpoint): Promise<Record<string, CopilotQuotaSnapshot | undefined>>;
  shutdown(): Promise<void>;
}

export interface CopilotQuotaSnapshot {
  isUnlimitedEntitlement: boolean;
  remainingPercentage: number;
  resetDate?: string;
}

export const PROVIDER_LABELS: Record<ProviderKind | "claude", string> = {
  claude: "Claude",
  "github-copilot": "GitHub Copilot",
  openai: "OpenAI",
  ollama: "Ollama",
  "llama-cpp": "llama.cpp",
  librechat: "LibreChat",
  gemini: "Gemini",
  anthropic: "Claude API key",
};

const DEFAULT_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  openai: "https://api.openai.com/v1",
  ollama: "http://localhost:11434/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
};

const KEY_ENV: Partial<Record<ProviderKind, string>> = {
  openai: "OPENAI_API_KEY",
  librechat: "LIBRECHAT_API_KEY",
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

/** Kinds that cannot connect without an API key. */
const KEYED_KINDS: ReadonlySet<ProviderKind> = new Set(["openai", "librechat", "gemini"]);

/** OpenAI lists embedding, audio and image models that cannot drive a coding session. */
const NON_CHAT_OPENAI_MODEL = /(embedding|tts|whisper|dall-e|davinci|babbage|moderation|image|audio|realtime|transcribe|search|computer-use)/i;
/** Gemini also lists embedding, image, video and speech models. */
const NON_CHAT_GEMINI_MODEL = /(embedding|imagen|veo|tts|aqa|image|audio|live|learnlm)/i;

// --- Catalog --------------------------------------------------------------------------------

let backend: ProviderBackend = createCopilotBackend();
let configured: ProviderEndpoint[] = [];
let cliProvider: ProviderConfig | undefined;
let entries: CatalogEntry[] = [];
let discovery: Promise<void> = Promise.resolve();
let generation = 0;
const listeners = new Set<() => void>();

/** Test hook: replace the Copilot SDK backend with a fake. */
export function setProviderBackendForTests(fake?: ProviderBackend): void {
  backend = fake ?? createCopilotBackend();
  configured = [];
  cliProvider = undefined;
  entries = [];
  discovery = Promise.resolve();
  listeners.clear();
}

export function providerBackend(): ProviderBackend {
  return backend;
}

export function onCatalogChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function catalogEntries(): readonly CatalogEntry[] {
  return entries;
}

export function catalogModels(): CatalogModel[] {
  return entries.flatMap((entry) => entry.models);
}

export function catalogModel(id: string): CatalogModel | undefined {
  return catalogModels().find((model) => model.id === id);
}

export function catalogEntry(name: string): CatalogEntry | undefined {
  return entries.find((entry) => entry.endpoint.name === name);
}

/** The Claude API key saved in the app; Claude sessions use the subscription without one. */
export function claudeApiKey(): string | undefined {
  return entries.find((entry) => entry.endpoint.kind === "anthropic" && entry.endpoint.apiKey)?.endpoint.apiKey
    ?? configured.find((endpoint) => endpoint.kind === "anthropic" && endpoint.api_key)?.api_key;
}

/** Wait for the discovery in progress, including one started while waiting. */
export async function catalogReady(): Promise<void> {
  let current: Promise<void>;
  do {
    current = discovery;
    await current;
  } while (current !== discovery);
}

/**
 * The catalog model `id` (`name/model`) once its provider has answered, or undefined when
 * the provider fails, does not list it, or takes longer than `timeoutMs`.
 */
export function awaitCatalogModel(id: string, timeoutMs: number): Promise<CatalogModel | undefined> {
  const name = id.slice(0, id.indexOf("/"));
  const settled = (): CatalogModel | undefined | null => {
    const entry = catalogEntry(name);
    if (!entry || entry.status.state === "pending") return null;
    return entry.models.find((model) => model.id === id);
  };
  const now = settled();
  if (now !== null) return Promise.resolve(now);
  return new Promise((resolve) => {
    const finish = (model: CatalogModel | undefined): void => {
      clearTimeout(timer);
      unsubscribe();
      resolve(model);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const unsubscribe = onCatalogChange(() => {
      const model = settled();
      if (model !== null) finish(model);
    });
  });
}

/** Discover the auto-detected providers when the app has not configured any yet. */
export function ensureCatalogStarted(): void {
  if (generation === 0) void rediscover();
}

/** Replace the providers saved in the app and discover their models again. */
export function configureProviders(providers: ProviderEndpoint[]): Promise<void> {
  configured = providers;
  return rediscover();
}

/** Add the provider of `--provider` to the catalog. */
export function setCliProvider(config: ProviderConfig | undefined): Promise<void> {
  const changed = JSON.stringify(config) !== JSON.stringify(cliProvider);
  cliProvider = config;
  return changed ? rediscover() : catalogReady();
}

/** The catalog name of the `--provider` connection. */
export function cliProviderName(config: ProviderConfig): string {
  if (config.kind === "github-copilot") return config.copilot_account ?? "copilot";
  return config.kind;
}

function rediscover(): Promise<void> {
  const current = ++generation;
  discovery = discover(current);
  return discovery;
}

async function discover(current: number): Promise<void> {
  const endpoints = await resolveEndpoints();
  if (current !== generation) return;
  entries = endpoints.map((endpoint) => ({
    endpoint,
    status: baseStatus(endpoint, "pending"),
    models: [],
  }));
  notify();
  // Each provider is published as soon as it answers, so a fast one is not held by a slow one.
  const discovered = await Promise.all(
    endpoints.map(async (endpoint, index) => {
      const entry = await discoverEntry(endpoint);
      if (current === generation) {
        entries = entries.map((existing, position) => (position === index ? entry : existing));
        notify();
      }
      return entry;
    }),
  );
  if (current !== generation) return;
  // An auto-detected provider that is not running is simply absent.
  entries = discovered.filter((entry) => !(entry.endpoint.detected && entry.status.state === "error" && entry.endpoint.kind !== "github-copilot"));
  notify();
}

function notify(): void {
  for (const listener of listeners) listener();
}

const REASONING_MODEL = /^(o\d|gpt-5|gpt-6)/i;
const GEMINI_THINKING_MODEL = /^gemini-(2\.5|[3-9])/i;

function effortSupport(efforts: string[]): Pick<CatalogModel, "supports_effort" | "supported_effort_levels"> {
  const levels = EFFORT_LEVELS.filter((level) => efforts.includes(level));
  return { supports_effort: levels.length > 0, supported_effort_levels: levels };
}

function baseStatus(endpoint: ResolvedEndpoint, state: ProviderStatus["state"]): Omit<ProviderStatus, "active"> {
  return {
    name: endpoint.name,
    kind: endpoint.kind,
    label: PROVIDER_LABELS[endpoint.kind],
    ...(endpoint.account ? { account: endpoint.account } : {}),
    ...(endpoint.baseUrl ? { base_url: endpoint.baseUrl } : {}),
    state,
    model_count: 0,
    detected: endpoint.detected,
  };
}

async function discoverEntry(endpoint: ResolvedEndpoint): Promise<CatalogEntry> {
  try {
    if (endpoint.error) throw new Error(endpoint.error);
    if (endpoint.kind === "github-copilot") {
      const { login, models, api } = await backend.copilotModels(endpoint);
      const resolved = { ...endpoint, account: endpoint.account ?? login, ...(api ? { copilotApi: api } : {}) };
      const catalog = models.map((model): CatalogModel => ({
        id: `${endpoint.name}/${model.id}`,
        // Models of the direct API are served as an inference provider named after the entry.
        sdkId: api ? `${endpoint.name}/${model.id}` : model.id,
        provider: endpoint.name,
        display_name: model.name || model.id,
        description: `${PROVIDER_LABELS[endpoint.kind]} (${login}${api ? ", direct API" : ""})`,
        ...effortSupport(model.efforts ?? []),
        ...windowFields(endpoint, `${endpoint.name}/${model.id}`, model.contextWindow),
      }));
      return { endpoint: resolved, status: { ...baseStatus(resolved, "connected"), model_count: catalog.length }, models: catalog };
    }
    if (KEYED_KINDS.has(endpoint.kind) && !endpoint.apiKey) {
      throw new Error(`no API key: run /provider key ${endpoint.name}`);
    }
    if (endpoint.kind === "anthropic") {
      // Claude's own models serve this entry; new Claude sessions use its key, or the subscription without one.
      const message = endpoint.apiKey
        ? "new Claude sessions use this API key"
        : "Claude account: the subscription signed in with `claude /login`";
      return { endpoint, status: { ...baseStatus(endpoint, "connected"), message }, models: [] };
    }
    let listed = await backend.byokModels(endpoint);
    if (endpoint.kind === "openai") listed = listed.filter((model) => !NON_CHAT_OPENAI_MODEL.test(model.id));
    if (endpoint.kind === "gemini") {
      listed = listed
        .map((model) => ({ ...model, id: model.id.replace(/^models\//, "") }))
        .filter((model) => /^gemini/i.test(model.id) && !NON_CHAT_GEMINI_MODEL.test(model.id));
    }
    const host = endpoint.baseUrl ? safeHost(endpoint.baseUrl) : undefined;
    const catalog = listed.map(({ contextWindow, ...model }): CatalogModel => ({
      ...model,
      ...windowFields(endpoint, `${endpoint.name}/${model.id}`, contextWindow),
      ...(REASONING_MODEL.test(model.id) || endpoint.kind === "librechat" || GEMINI_THINKING_MODEL.test(model.id) ? effortSupport(["low", "medium", "high"]) : {}),
      id: `${endpoint.name}/${model.id}`,
      sdkId: `${endpoint.name}/${model.id}`,
      provider: endpoint.name,
      description: [PROVIDER_LABELS[endpoint.kind] + (host ? ` (${host})` : ""), model.description]
        .filter(Boolean)
        .join(" - "),
    }));
    return { endpoint, status: { ...baseStatus(endpoint, "connected"), model_count: catalog.length }, models: catalog };
  } catch (error) {
    return {
      endpoint,
      status: { ...baseStatus(endpoint, "error"), message: errorMessage(error) },
      models: [],
    };
  }
}

/** Windows the servers of models reported once probed (`name/model` ids): they outlive catalog refreshes. */
const serverWindows = new Map<string, number | undefined>();

/** A model's context window: configured, listed by the provider, then as its server reported it. */
function windowFields(endpoint: ResolvedEndpoint, id: string, listed: number | undefined): Pick<CatalogModel, "contextWindow" | "contextSource"> {
  if (endpoint.contextWindow) return { contextWindow: endpoint.contextWindow, contextSource: "configured" };
  if (listed) return { contextWindow: listed, contextSource: "provider" };
  if (!serverWindows.has(id)) return {};
  const probed = serverWindows.get(id);
  return probed ? { contextWindow: probed, contextSource: "server" } : { contextSource: "default" };
}

/**
 * The window of a model, probing its server once when neither the configuration nor the provider
 * tells it, with `DEFAULT_CONTEXT_WINDOW` when nothing does.
 */
export async function resolveContextWindow(model: CatalogModel): Promise<number> {
  if (!model.contextSource) {
    const entry = catalogEntry(model.provider);
    const probed = entry ? await probeContextWindow(entry.endpoint, model.id.slice(model.provider.length + 1)) : undefined;
    serverWindows.set(model.id, probed);
    if (probed) model.contextWindow = probed;
    model.contextSource = probed ? "server" : "default";
  }
  return windowOf(model);
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

async function resolveEndpoints(): Promise<ResolvedEndpoint[]> {
  const resolved = new Map<string, ResolvedEndpoint>();
  const add = (endpoint: ResolvedEndpoint) => {
    if (!resolved.has(endpoint.name)) resolved.set(endpoint.name, endpoint);
  };

  if (cliProvider) {
    try {
      add(await resolveCliProvider(cliProvider));
    } catch (error) {
      add({ name: cliProviderName(cliProvider), kind: cliProvider.kind, detected: false, error: errorMessage(error) });
    }
  }
  for (const endpoint of configured) add(await resolveConfigured(endpoint));

  const has = (kind: ProviderKind) => [...resolved.values()].some((entry) => entry.kind === kind);
  // The account the Copilot CLI is signed in with, unless an entry already uses it.
  if (![...resolved.values()].some((entry) => entry.kind === "github-copilot" && !entry.account && !entry.token)) {
    add({ name: "copilot", kind: "github-copilot", detected: true });
  }
  if (!has("openai") && process.env.OPENAI_API_KEY?.trim()) {
    add({ name: "openai", kind: "openai", baseUrl: DEFAULT_BASE_URLS.openai, apiKey: process.env.OPENAI_API_KEY.trim(), detected: true });
  }
  if (!has("gemini") && process.env.GEMINI_API_KEY?.trim()) {
    add({ name: "gemini", kind: "gemini", baseUrl: DEFAULT_BASE_URLS.gemini, apiKey: process.env.GEMINI_API_KEY.trim(), detected: true });
  }
  if (!has("ollama")) {
    add({ name: "ollama", kind: "ollama", baseUrl: DEFAULT_BASE_URLS.ollama, detected: true });
  }
  return [...resolved.values()];
}

async function resolveConfigured(endpoint: ProviderEndpoint): Promise<ResolvedEndpoint> {
  const base: ResolvedEndpoint = {
    name: endpoint.name,
    kind: endpoint.kind,
    ...(endpoint.context_window && endpoint.context_window > 0 ? { contextWindow: endpoint.context_window } : {}),
    detected: false,
  };
  if (endpoint.kind === "github-copilot") {
    // A token alone signs in its own GitHub account.
    if (endpoint.token) return { ...base, ...(endpoint.account ? { account: endpoint.account } : {}), token: endpoint.token };
    if (!endpoint.account) return base;
    let token = endpoint.token;
    if (!token) {
      try {
        token = await resolveCopilotAccountToken(endpoint.account);
      } catch {
        // Discovery reports the missing token for this entry.
      }
    }
    return { ...base, account: endpoint.account, ...(token ? { token } : {}) };
  }
  const envKey = KEY_ENV[endpoint.kind];
  const apiKey = endpoint.api_key ?? (envKey ? process.env[envKey]?.trim() || undefined : undefined);
  const baseUrl = (endpoint.base_url ?? DEFAULT_BASE_URLS[endpoint.kind])?.replace(/\/+$/, "");
  return { ...base, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
}

async function resolveCliProvider(config: ProviderConfig): Promise<ResolvedEndpoint> {
  const name = cliProviderName(config);
  if (config.kind === "github-copilot") {
    if (!config.copilot_account) return { name, kind: config.kind, detected: false };
    const token = await resolveCopilotAccountToken(config.copilot_account);
    return { name, kind: config.kind, account: config.copilot_account, token, detected: false };
  }
  return {
    name,
    kind: config.kind,
    baseUrl: providerBaseUrl(config),
    ...(providerApiKey(config) ? { apiKey: providerApiKey(config) } : {}),
    detected: false,
  };
}

// --- Credentials ----------------------------------------------------------------------------

/** The GitHub token for `--copilot-account`: an explicit env var, then `gh auth`. */
export async function resolveCopilotAccountToken(
  login: string,
  env: NodeJS.ProcessEnv = process.env,
  ghToken: (login: string) => Promise<string> = ghAuthToken,
): Promise<string> {
  const envName = `OMNICLI_GITHUB_TOKEN_${login.toUpperCase().replaceAll("-", "_")}`;
  const fromEnv = env[envName]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const token = (await ghToken(login)).trim();
    if (token) return token;
  } catch {
    // Reported below with both options.
  }
  throw new Error(
    `no GitHub token for account "${login}": run /provider key, set ${envName} or run \`gh auth login\` for that account`,
  );
}

function ghAuthToken(login: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["auth", "token", "--hostname", "github.com", "--user", login],
      { timeout: 10_000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** Resolve the API key of a BYOK provider from the environment variable named in the config. */
export function providerApiKey(
  config: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const envName = config.api_key_env ?? KEY_ENV[config.kind];
  if (!envName) return undefined;
  const key = env[envName]?.trim();
  if (!key) throw new Error(`set the ${envName} environment variable to the API key`);
  return key;
}

export function providerBaseUrl(config: ProviderConfig): string {
  const url = config.base_url ?? DEFAULT_BASE_URLS[config.kind];
  if (!url) throw new Error("a base URL is required (--provider-base-url)");
  return url.replace(/\/+$/, "");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Copilot SDK backend --------------------------------------------------------------------

type CopilotSdk = typeof import("@microsoft/copilot-sdk");
type CopilotClient = InstanceType<CopilotSdk["CopilotClient"]>;

/**
 * The SDK launches its bundled runtime unless COPILOT_CLI_PATH names another one; a value
 * inherited from a Copilot CLI that started this app points at an incompatible launcher.
 */
function copilotRuntimeEnv(): Record<string, string | undefined> {
  const { COPILOT_CLI_PATH: _ignored, ...env } = process.env;
  return env;
}

/** A positive token count, or undefined. */
function tokenCount(value: unknown): number | undefined {
  const count = typeof value === "string" ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : undefined;
}

/** The context window an OpenAI-compatible `/models` entry exposes, under the field its server uses. */
export function listedContextWindow(model: Record<string, unknown>): number | undefined {
  const meta = asRecordOrNull(model.meta);
  const limits = asRecordOrNull(asRecordOrNull(model.capabilities)?.limits);
  return tokenCount(model.context_length)
    ?? tokenCount(model.context_window)
    ?? tokenCount(model.max_context_length)
    ?? tokenCount(model.max_model_len)
    ?? tokenCount(model.inputTokenLimit)
    ?? tokenCount(limits?.max_context_window_tokens)
    // Not `meta.n_ctx_train` (llama.cpp): the model's training window, often far beyond the `n_ctx` its server
    // runs with, which `probeContextWindow` reads from `/props`.
    ?? tokenCount(meta?.n_ctx);
}

/**
 * The context window a local server runs a model with, when `/models` does not say:
 * Ollama's `/api/show`, then llama.cpp's `/props`.
 */
async function probeContextWindow(endpoint: ResolvedEndpoint, modelId: string): Promise<number | undefined> {
  if (!endpoint.baseUrl || (endpoint.kind !== "ollama" && endpoint.kind !== "llama-cpp")) return undefined;
  const root = endpoint.baseUrl.replace(/\/v1$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
  };
  const json = async (url: string, init: RequestInit = {}) => {
    try {
      const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(5_000) });
      return response.ok ? asRecordOrNull(await response.json()) : null;
    } catch {
      return null;
    }
  };
  if (endpoint.kind === "ollama") {
    const show = await json(`${root}/api/show`, { method: "POST", body: JSON.stringify({ model: modelId }) });
    const info = asRecordOrNull(show?.model_info);
    const key = info ? Object.keys(info).find((name) => name.endsWith(".context_length")) : undefined;
    return key ? tokenCount(info?.[key]) : undefined;
  }
  const props = await json(`${root}/props?model=${encodeURIComponent(modelId)}`);
  return tokenCount(asRecordOrNull(props?.default_generation_settings)?.n_ctx) ?? tokenCount(props?.n_ctx);
}

async function listOpenAiModels(baseUrl: string, apiKey: string | undefined, timeoutMs: number): Promise<ListedModel[]> {
  const response = await fetch(`${baseUrl}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(response.status === 401 || response.status === 403
      ? `the API key was refused (HTTP ${response.status})`
      : `GET /models failed (HTTP ${response.status})`);
  }
  const body = asRecordOrNull(await response.json());
  const data = Array.isArray(body?.data) ? body.data : [];
  return data.flatMap((entry): ListedModel[] => {
    const record = asRecordOrNull(entry);
    const id = typeof record?.id === "string" ? record.id : undefined;
    if (!record || !id) return [];
    const name = typeof record.name === "string" && record.name ? record.name : id;
    const description = typeof record.description === "string" && record.description ? record.description : undefined;
    const contextWindow = listedContextWindow(record);
    return [{
      id,
      display_name: name,
      ...(description ? { description } : {}),
      supports_effort: false,
      supported_effort_levels: [],
      ...(contextWindow ? { contextWindow } : {}),
    }];
  });
}

export const COPILOT_API_HEADERS = { "Copilot-Integration-Id": "copilot-developer-cli" } as const;

/** The chat models the Copilot API really serves to a token: the listed ones that answer a probe. */
async function copilotDirectModels(token: string): Promise<{ api: string; models: Array<{ id: string; name: string; contextWindow?: number }> }> {
  const headers = { Authorization: `Bearer ${token}`, "User-Agent": "omnicli", ...COPILOT_API_HEADERS };
  const user = asRecordOrNull(await (await fetch("https://api.github.com/copilot_internal/user", {
    headers: { Authorization: `token ${token}`, "User-Agent": "omnicli" },
    signal: AbortSignal.timeout(10_000),
  })).json().catch(() => null));
  const endpoints = asRecordOrNull(user?.endpoints);
  const api = (typeof endpoints?.api === "string" ? endpoints.api : "https://api.githubcopilot.com").replace(/\/+$/, "");
  const response = await fetch(`${api}/models`, { headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET /models failed (HTTP ${response.status})`);
  const body = asRecordOrNull(await response.json());
  const candidates = (Array.isArray(body?.data) ? body.data : []).flatMap((entry) => {
    const model = asRecordOrNull(entry);
    const capabilities = asRecordOrNull(model?.capabilities);
    const supports = asRecordOrNull(capabilities?.supports);
    const policy = asRecordOrNull(model?.policy);
    const endpointsList = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : undefined;
    const id = typeof model?.id === "string" ? model.id : undefined;
    if (!id || capabilities?.type !== "chat" || supports?.tool_calls !== true) return [];
    // Dated snapshots, internal search models and legacy previews duplicate the useful ones.
    if (policy?.state === "disabled" || /-\d{4}(-\d{2}-\d{2})?$|^copilot-|^gpt-3\.5|preview/.test(id)) return [];
    if (endpointsList && !endpointsList.includes("/chat/completions")) return [];
    const contextWindow = model ? listedContextWindow(model) : undefined;
    return [{ id, name: typeof model?.name === "string" && model.name ? model.name : id, ...(contextWindow ? { contextWindow } : {}) }];
  });
  const served = await Promise.all(candidates.map(async (model) => {
    try {
      const probe = await fetch(`${api}/chat/completions`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: "ok" }], max_tokens: 1 }),
        signal: AbortSignal.timeout(15_000),
      });
      await probe.body?.cancel();
      return probe.ok ? model : undefined;
    } catch {
      return undefined;
    }
  }));
  return { api, models: served.filter((model): model is (typeof candidates)[number] => model !== undefined) };
}

function createCopilotBackend(): ProviderBackend {
  const clients = new Map<string, Promise<CopilotClient>>();

  const client = (token: string | undefined): Promise<CopilotClient> => {
    const key = token ?? "";
    let started = clients.get(key);
    if (!started) {
      started = (async () => {
        const sdk = await import("@microsoft/copilot-sdk");
        const instance = new sdk.CopilotClient({
          mode: "coding-agent",
          runtime: sdk.RuntimeConnection.forSpawnedStdio({ env: copilotRuntimeEnv() }),
          ...(token ? { github: { token, useLoggedInUser: false } } : {}),
        } as ConstructorParameters<CopilotSdk["CopilotClient"]>[0]);
        await instance.start();
        return instance;
      })();
      clients.set(key, started);
      started.catch(() => clients.delete(key));
    }
    return started;
  };

  return {
    async copilotModels(endpoint) {
      if (endpoint.account && !endpoint.token) {
        await resolveCopilotAccountToken(endpoint.account);
      }
      const instance = await client(endpoint.token);
      const auth = await instance.getAuthStatus();
      if (!auth.isAuthenticated) {
        throw new Error(endpoint.account
          ? `GitHub account "${endpoint.account}" is not authorized for Copilot`
          : "not signed in: run `copilot login`, or add an account with /provider add");
      }
      const models = (await instance.listModels()).map((model) => {
        const contextWindow = listedContextWindow(model as unknown as Record<string, unknown>);
        return {
          id: model.id,
          name: model.name,
          efforts: (model as { supportedReasoningEfforts?: string[] }).supportedReasoningEfforts ?? [],
          ...(contextWindow ? { contextWindow } : {}),
        };
      });
      const login = auth.login ?? endpoint.account ?? "GitHub";
      if (models.length > 0 || !endpoint.token) return { login, models };
      // Some plans (Copilot for students) get no model in the runtime picker while the API
      // still serves part of them: offer those through the API.
      const direct = await copilotDirectModels(endpoint.token);
      if (direct.models.length === 0) throw new Error(`GitHub offers no usable Copilot model to "${login}"`);
      return { login, ...direct };
    },
    async copilotQuota(endpoint) {
      const instance = await client(endpoint.token);
      const rpc = (instance as unknown as { rpc: { account: { getQuota(params: object): Promise<{ quotaSnapshots: Record<string, CopilotQuotaSnapshot | undefined> }> } } }).rpc;
      return (await rpc.account.getQuota({})).quotaSnapshots;
    },
    byokModels(endpoint) {
      // Auto-detection probes a local server that is usually absent: fail fast.
      return listOpenAiModels(endpoint.baseUrl as string, endpoint.apiKey, endpoint.detected ? 1_500 : 10_000);
    },
    async openSession(options) {
      const instance = await client(options.copilot?.token);
      const shaping = options.shaping;
      const systemMessage = systemMessageConfig(shaping, options.systemMessage);
      const toolOptions = {
        // The bridge's own tools are the role's whole job: never hidden behind tool search.
        ...(options.tools && options.tools.length > 0 ? { definitions: options.tools.map((tool) => ({ ...tool, defer: "never" as const })) } : {}),
        ...(options.availableTools ? { availableTools: options.availableTools } : {}),
        ...(shaping?.deferThreshold !== undefined ? { search: { enabled: true, deferThreshold: shaping.deferThreshold } } : {}),
        ...(shaping?.largeOutputBytes !== undefined ? { largeOutput: { maxSizeBytes: shaping.largeOutputBytes } } : {}),
      };
      const session = await instance.createSession({
        model: options.model,
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        workingDirectory: options.cwd,
        ...(options.skillDirectories && options.skillDirectories.length > 0 ? { skills: { directories: options.skillDirectories } } : {}),
        ...(options.mcpServers && Object.keys(options.mcpServers).length > 0 ? { mcp: { servers: options.mcpServers } } : {}),
        permissions: { onRequest: async (request: unknown) => options.onPermission(asRecordOrNull(request) ?? {}) },
        events: { streaming: true },
        ...(Object.keys(toolOptions).length > 0 ? { tools: toolOptions } : {}),
        ...(systemMessage ? { systemMessage } : {}),
        ...(options.hooks && (options.hooks.onPreToolUse || options.hooks.onPostToolUse) ? { hooks: { handlers: options.hooks } } : {}),
        ...(options.onUserInput
          ? {
              interaction: {
                onUserInputRequest: (request: ProviderUserInputRequest) => (options.onUserInput as NonNullable<OpenSessionOptions["onUserInput"]>)({
                  question: request.question,
                  ...(request.choices ? { choices: request.choices } : {}),
                  ...(request.allowFreeform !== undefined ? { allowFreeform: request.allowFreeform } : {}),
                }),
              },
            }
          : {}),
        ...(options.copilot ? {} : { github: { capi: { enabled: false } } }),
        ...(options.byok.length > 0
          ? {
              inference: {
                providers: options.byok.map(({ endpoint }) => endpoint.copilotApi
                  ? {
                      name: endpoint.name,
                      type: "openai",
                      baseUrl: endpoint.copilotApi,
                      wireApi: "completions",
                      bearerToken: endpoint.token,
                      headers: { ...COPILOT_API_HEADERS },
                    }
                  : {
                      name: endpoint.name,
                      type: "openai",
                      baseUrl: endpoint.baseUrl,
                      // Chat Completions drops tool definitions on LibreChat's Agents API; Responses keeps them.
                      wireApi: endpoint.kind === "openai" || endpoint.kind === "librechat" ? "responses" : "completions",
                      ...(endpoint.apiKey ? { bearerToken: endpoint.apiKey } : { apiKey: "local" }),
                    }),
                models: options.byok.flatMap(({ endpoint, models }) =>
                  models.map((model) => ({
                    id: model.sdkId.slice(endpoint.name.length + 1),
                    provider: endpoint.name,
                    name: model.display_name,
                    // The runtime sizes compaction and its usage reports to this window.
                    maxContextWindowTokens: windowOf(model),
                  }))),
              },
            }
          : {}),
      } as Parameters<CopilotClient["createSession"]>[0]);
      return session as unknown as ProviderSessionHandle;
    },
    async shutdown() {
      const started = [...clients.values()];
      clients.clear();
      await Promise.all(started.map(async (pending) => {
        try {
          await (await pending).stop();
        } catch {
          // Best-effort: the process is exiting.
        }
      }));
    },
  };
}
