import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AvailableCommand } from "../types.js";

/** Claude Code configuration that provider sessions reuse: commands, skills and MCP servers. */

export interface ExpandedCommand {
  prompt: string;
  source: "command" | "skill" | "builtin";
}

function claudeRoots(cwd: string, projectOnly = false): string[] {
  const roots: string[] = [];
  const home = path.resolve(homedir());
  let current = path.resolve(cwd);
  for (;;) {
    if (current !== home) roots.push(path.join(current, ".claude"));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!projectOnly) roots.push(path.join(home, ".claude"));
  return roots;
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Skill roots of the Claude configuration; `projectOnly` leaves out the user's global ones. */
export function claudeSkillDirectories(cwd: string, projectOnly = false): string[] {
  return claudeRoots(cwd, projectOnly).map((root) => path.join(root, "skills")).filter(isDirectory);
}

function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}

function splitArguments(args: string): string[] {
  const parts: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let match = pattern.exec(args); match; match = pattern.exec(args)) {
    parts.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return parts;
}

function substituteArguments(body: string, args: string): string {
  const positional = splitArguments(args);
  let used = false;
  let result = body.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, index: string) => {
    used = true;
    return positional[Number(index)] ?? "";
  });
  result = result.replace(/\$ARGUMENTS\b/g, () => {
    used = true;
    return args;
  });
  result = result.replace(/\$(\d)\b/g, (_, index: string) => {
    used = true;
    return positional[Number(index) - 1] ?? "";
  });
  if (!used && args.trim()) result = `${result}\n\nARGUMENTS: ${args.trim()}`;
  return result;
}

/** A user, project or skill command from the Claude configuration, expanded with its arguments. */
export function expandCustomCommand(cwd: string, name: string, args: string): ExpandedCommand | undefined {
  const segments = name.split(":").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) return undefined;
  for (const root of claudeRoots(cwd)) {
    const commandFile = path.join(root, "commands", ...segments) + ".md";
    const command = existsSync(commandFile) ? readText(commandFile) : undefined;
    if (command !== undefined) {
      return { prompt: substituteArguments(stripFrontmatter(command), args), source: "command" };
    }
    const skillDir = path.join(root, "skills", ...segments);
    const skill = readText(path.join(skillDir, "SKILL.md"));
    if (skill !== undefined) {
      const body = substituteArguments(stripFrontmatter(skill), args);
      return { prompt: `Base directory for this skill: ${skillDir}\n\n${body}`, source: "skill" };
    }
  }
  return undefined;
}

const BUILTIN_PROMPTS: Record<string, (args: string) => string> = {
  init: () => [
    "Analyze this codebase and create a CLAUDE.md file at the repository root (update it if it already exists).",
    "It must help a future coding agent be productive quickly. Include:",
    "1. The commands to build, lint and test, including how to run a single test.",
    "2. The high-level architecture: the big picture that needs several files to understand, not a file listing.",
    "Keep it concise, do not invent sections without evidence in the repository, and include the important parts of",
    "existing README, .cursor/rules, .cursorrules or .github/copilot-instructions.md files.",
    "Start the file with:",
    "",
    "# CLAUDE.md",
    "",
    "This file provides guidance to coding agents when working with code in this repository.",
  ].join("\n"),
  review: (args) => [
    "You are an expert code reviewer. Review a GitHub pull request:",
    args.trim()
      ? `1. Use \`gh pr view ${args.trim()}\` and \`gh pr diff ${args.trim()}\` to read it.`
      : "1. No PR number was given: run `gh pr list` and show the open pull requests, then stop.",
    "2. Analyze the changes: correctness, code quality, conventions, performance, tests and security.",
    "3. Give a clear, structured review with concrete suggestions, grouped by importance.",
  ].join("\n"),
  "security-review": (args) => [
    "Perform a security review of the pending changes on the current branch.",
    "Inspect `git status`, `git diff` and `git log` against the default branch, and read the surrounding code as needed.",
    "Report only high-confidence, exploitable vulnerabilities introduced by these changes (injection, auth bypass,",
    "secrets, unsafe deserialization, path traversal, SSRF, XSS, crypto misuse...). For each finding give the file,",
    "line, severity, an exploit scenario and a fix. Skip theoretical issues, style and denial of service.",
    args.trim() ? `Additional focus: ${args.trim()}` : "",
  ].filter(Boolean).join("\n"),
  "pr-comments": (args) => [
    "Fetch and summarize the comments of a GitHub pull request.",
    args.trim()
      ? `Use pull request ${args.trim()}.`
      : "Use the pull request of the current branch (`gh pr view --json number,url`).",
    "Use `gh pr view --comments` and `gh api repos/{owner}/{repo}/pulls/{number}/comments` for review comments.",
    "Show each comment with its author, file and line when relevant, and the diff context it refers to.",
  ].join("\n"),
};

/** Claude Code built-ins that only prompt the model: their prompt for a provider model. */
export function expandBuiltinPrompt(name: string, args: string): ExpandedCommand | undefined {
  const build = BUILTIN_PROMPTS[name];
  return build ? { prompt: build(args), source: "builtin" } : undefined;
}

function frontmatterField(text: string, field: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const line = block?.split(/\r?\n/).find((entry) => entry.startsWith(`${field}:`));
  const value = line?.slice(field.length + 1).trim().replace(/^["']|["']$/g, "");
  return value || undefined;
}

function listCommandFiles(dir: string, prefix: string[], out: Map<string, AvailableCommand>): void {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listCommandFiles(full, [...prefix, entry.name], out);
    else if (entry.name.endsWith(".md")) {
      const name = [...prefix, entry.name.slice(0, -3)].join(":");
      const text = readText(full) ?? "";
      if (!out.has(name)) {
        const hint = frontmatterField(text, "argument-hint");
        out.set(name, { name, description: frontmatterField(text, "description") ?? "Custom command", ...(hint ? { input_hint: hint } : {}) });
      }
    }
  }
}

/** The commands a provider session can run: Claude built-ins that prompt the model, custom commands and skills. */
export function providerCommands(cwd: string): AvailableCommand[] {
  const commands = new Map<string, AvailableCommand>([
    ["compact", { name: "compact", description: "Summarize the conversation to free context", input_hint: "[instructions]", builtin: true }],
    ["context", { name: "context", description: "Show the context usage of the current model", builtin: true }],
    ["agent-resume", { name: "agent-resume", description: "Resume the interrupted agent-mode run of this project", builtin: true }],
    ["agent-discard", { name: "agent-discard", description: "Drop the interrupted agent-mode run of this project", builtin: true }],
    ["init", { name: "init", description: "Create a CLAUDE.md file describing the codebase", builtin: true }],
    ["review", { name: "review", description: "Review a pull request", input_hint: "[pr]", builtin: true }],
    ["security-review", { name: "security-review", description: "Security review of the pending changes", builtin: true }],
    ["pr-comments", { name: "pr-comments", description: "Show the comments of a pull request", input_hint: "[pr]", builtin: true }],
  ]);
  for (const root of claudeRoots(cwd)) {
    listCommandFiles(path.join(root, "commands"), [], commands);
    let skills: import("node:fs").Dirent[] = [];
    try {
      skills = readdirSync(path.join(root, "skills"), { withFileTypes: true });
    } catch {
      skills = [];
    }
    for (const skill of skills) {
      if (!skill.isDirectory() || commands.has(skill.name)) continue;
      const text = readText(path.join(root, "skills", skill.name, "SKILL.md"));
      if (text === undefined) continue;
      commands.set(skill.name, { name: skill.name, description: frontmatterField(text, "description") ?? "Skill" });
    }
  }
  return [...commands.values()];
}

// --- MCP --------------------------------------------------------------------------------------

export type ProviderMcpServer =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string>; workingDirectory?: string; tools: string[] }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string>; tools: string[] };

function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) =>
    process.env[name] ?? fallback ?? "");
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, item]) => [key, expandEnv(item)] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function convertMcpServer(raw: unknown): ProviderMcpServer | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.disabled === true) return undefined;
  const type = typeof record.type === "string" ? record.type : undefined;
  if ((type === "http" || type === "sse") && typeof record.url === "string") {
    const headers = stringRecord(record.headers);
    return { type, url: expandEnv(record.url), ...(headers ? { headers } : {}), tools: ["*"] };
  }
  if ((type === undefined || type === "stdio") && typeof record.command === "string") {
    const args = Array.isArray(record.args)
      ? record.args.filter((arg): arg is string => typeof arg === "string").map(expandEnv)
      : undefined;
    const env = stringRecord(record.env);
    return {
      type: "stdio",
      command: expandEnv(record.command),
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
      tools: ["*"],
    };
  }
  return undefined;
}

function readJson(file: string): Record<string, unknown> | undefined {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function serversOf(container: unknown): Array<[string, unknown]> {
  if (!container || typeof container !== "object") return [];
  const servers = (container as Record<string, unknown>).mcpServers;
  return servers && typeof servers === "object" && !Array.isArray(servers)
    ? Object.entries(servers as Record<string, unknown>)
    : [];
}

function sameDirectory(left: string, right: string): boolean {
  const normalize = (value: string) => path.resolve(value).replaceAll("\\", "/").toLowerCase();
  return normalize(left) === normalize(right);
}

/** MCP servers of the Claude configuration (user, local and project scopes), in the Copilot SDK format. */
export function claudeMcpServers(cwd: string): Record<string, ProviderMcpServer> {
  const servers: Record<string, ProviderMcpServer> = {};
  const add = (entries: Array<[string, unknown]>) => {
    for (const [name, raw] of entries) {
      const converted = convertMcpServer(raw);
      if (converted) servers[name] = converted;
    }
  };
  const user = readJson(path.join(homedir(), ".claude.json"));
  add(serversOf(user));
  add(serversOf(readJson(path.join(cwd, ".mcp.json"))));
  const projects = user?.projects;
  if (projects && typeof projects === "object") {
    for (const [dir, project] of Object.entries(projects as Record<string, unknown>)) {
      if (sameDirectory(dir, cwd)) add(serversOf(project));
    }
  }
  return servers;
}
