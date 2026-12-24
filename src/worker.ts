import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  definePlugin,
  runWorker,
  type PaperclipPlugin,
  type PluginContext,
  type PluginHealthDiagnostics,
  type ToolResult,
  type ToolRunContext,
} from "@paperclipai/plugin-sdk";
import { killActiveProbes, runProbeShell } from "./cli-probe.ts";
import { DATA_KEYS, DEFAULT_CONFIG, JOB_KEYS, STATE_KEYS, TOOL_NAMES } from "./constants.ts";
import {
  AGENT_USAGE_SQL,
  DEFAULT_WINDOW_DAYS,
  agentUsageQueryParams,
  buildAgentUsageReport,
  formatAgentUsageSummary,
  normalizeWindowDays,
  type AgentUsageQueryRow,
  type AgentUsageReport,
  type AgentUsageResult,
} from "./agent-usage.ts";
import { isCliFallbackEnabled, readPluginConfig, type PluginConfig } from "./config.ts";
import {
  TOKEN_REF_FAILURE_MESSAGES,
  isRawStringRef,
  resolveTokenRef,
  type TokenRefFailure,
} from "./token-ref.ts";
import {
  type AnthropicUsageResponse,
  type QuotaWindow,
  cleanTerminalText,
  extractAccountEmail,
  formatTimeDelta,
  friendlyErrorMessage,
  parseAnthropicResponse,
  parseClaudeCliUsageText,
} from "./parsing.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ProviderSnapshot {
  provider: string;
  source: string | null;
  account: string | null;
  ok: boolean;
  error: string | null;
  windows: QuotaWindow[];
  fetchedAt: string;
}

interface UsageHistoryEntry {
  fetchedAt: string;
  windows: QuotaWindow[];
}

// ---------------------------------------------------------------------------
// Anthropic OAuth Usage API
// ---------------------------------------------------------------------------

async function fetchAnthropicUsage(token: string): Promise<QuotaWindow[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`Anthropic usage API returned ${resp.status}`);
    const body = (await resp.json()) as AnthropicUsageResponse;
    return parseAnthropicResponse(body);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Token resolution (auto-detect from local ~/.claude credentials)
// ---------------------------------------------------------------------------

function claudeConfigDir(): string {
  const fromEnv = process.env.CLAUDE_CONFIG_DIR;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  return path.join(os.homedir(), ".claude");
}

// Last secret-ref failure seen by a poll, reported by onHealth. Holds a failure
// kind only, never the ref or any resolved value.
let tokenRefFailure: TokenRefFailure | null = null;

async function readLocalClaudeToken(
  secrets: Pick<PluginContext, "secrets">["secrets"],
  logger: Pick<PluginContext, "logger">["logger"],
  tokenRef: PluginConfig["claudeOAuthTokenRef"],
): Promise<string | null> {
  // Checked first: an operator-configured secret ref (Claude OAuth Token
  // setting). Paperclip does not pass the host environment through to plugin
  // workers, so CLAUDE_CODE_OAUTH_TOKEN set on the host is invisible here and
  // resolving through ctx.secrets is the supported way to receive a token.
  // Order stays: ref, then env var, then credentials file / Keychain.
  const result = await resolveTokenRef(secrets, tokenRef);
  if (result.status === "ok") {
    tokenRefFailure = null;
    return result.token;
  }
  if (result.status === "failed") {
    tokenRefFailure = result.failure;
    logger.warn("Claude OAuth token ref not used, falling back", {
      failure: result.failure,
    });
  } else {
    tokenRefFailure = null;
  }

  // The env var itself: a fallback for non-sandboxed usage (local development),
  // where nothing strips the ambient environment.
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof envToken === "string" && envToken.trim().length > 0) {
    return envToken.trim();
  }

  const configDir = claudeConfigDir();
  for (const filename of [".credentials.json", "credentials.json"]) {
    try {
      const raw = await fs.readFile(path.join(configDir, filename), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const oauth = parsed["claudeAiOauth"] as Record<string, unknown> | undefined;
      const token = oauth?.["accessToken"];
      if (typeof token === "string" && token.length > 0) return token;
    } catch {
      // continue
    }
  }

  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("security", [
        "find-generic-password",
        "-s",
        "Claude Code-credentials",
        "-w",
      ], { timeout: 3000 });
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      const oauth = parsed["claudeAiOauth"] as Record<string, unknown> | undefined;
      const token = oauth?.["accessToken"];
      if (typeof token === "string" && token.length > 0) return token;
    } catch {
      // continue
    }
  }

  return null;
}

// The signed-in account lives in Claude Code's main config (`.claude.json`),
// which sits inside CLAUDE_CONFIG_DIR when that's set and at ~/.claude.json
// otherwise — a different file from the credentials read above.
async function readLocalClaudeAccount(): Promise<string | null> {
  const candidates: string[] = [];
  const fromEnv = process.env.CLAUDE_CONFIG_DIR;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    candidates.push(path.join(fromEnv.trim(), ".claude.json"));
  }
  candidates.push(path.join(os.homedir(), ".claude.json"));

  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, "utf8");
      const email = extractAccountEmail(JSON.parse(raw));
      if (email) return email;
    } catch {
      // continue
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// CLI fallback — spawns `claude /usage` and parses the terminal output
// ---------------------------------------------------------------------------

function createClaudeQuotaEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (key.startsWith("ANTHROPIC_")) continue;
    env[key] = value;
  }
  return env;
}

function quoteForShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runClaudeCliCommand(timeoutMs: number): Promise<QuotaWindow[]> {
  const feed = "(sleep 3; printf '/usage\\r'; sleep 8; printf '\\033'; sleep 1; printf '\\003'; sleep 0.5; printf '\\003')";
  const claudeCommand = "claude --tools \"\"";
  const command = process.platform === "darwin"
    ? `${feed} | script -q /dev/null ${claudeCommand}`
    : `${feed} | script -q -e -f -c ${quoteForShell(claudeCommand)} /dev/null`;

  try {
    const { stdout, stderr, ok } = await runProbeShell(command, {
      env: createClaudeQuotaEnv(),
      timeoutMs,
    });
    const output = `${stdout}${stderr}`;
    if (!ok && !cleanTerminalText(output).toLowerCase().includes("current session")) {
      throw new Error(`Command failed: sh -c ${command}\n${stderr}`);
    }

    return parseClaudeCliUsageText(output);
  } catch (error) {
    throw new Error(friendlyErrorMessage(error));
  }
}

async function fetchClaudeCliQuota(timeoutMs = 20_000): Promise<QuotaWindow[]> {
  try {
    return await runClaudeCliCommand(timeoutMs);
  } catch (firstError) {
    const msg = firstError instanceof Error ? firstError.message : String(firstError);
    console.warn(`CLI quota fetch failed on first attempt, retrying: ${msg}`);
    return await runClaudeCliCommand(timeoutMs);
  }
}


// ---------------------------------------------------------------------------
// Core fetch logic
// ---------------------------------------------------------------------------

// The I/O a poll performs, injected so the decision between the API path and
// the CLI probe can be unit-tested without a network, a keychain or a spawned
// `claude` (GitHub #101).
export interface PollDeps {
  readToken(ctx: PluginContext, config: PluginConfig): Promise<string | null>;
  readAccount(): Promise<string | null>;
  fetchApiUsage(token: string): Promise<QuotaWindow[]>;
  fetchCliUsage(): Promise<QuotaWindow[]>;
}

const livePollDeps: PollDeps = {
  readToken: (ctx, config) =>
    readLocalClaudeToken(ctx.secrets, ctx.logger, config.claudeOAuthTokenRef),
  readAccount: readLocalClaudeAccount,
  fetchApiUsage: fetchAnthropicUsage,
  fetchCliUsage: () => fetchClaudeCliQuota(),
};

// Message for the one configuration that can produce no data at all: no OAuth
// token to call the API with, and the operator has turned the probe off.
export const NO_TOKEN_WITHOUT_FALLBACK =
  "No Claude OAuth token available and the Claude CLI fallback is off. Set the Claude OAuth Token setting, or turn the fallback back on.";

// Last poll failure, reported by onHealth. Holds the same message the widget
// shows, so an install running API-only sees why its polls stopped returning
// data instead of a plugin that claims to be fine.
let lastPollError: string | null = null;

/** Health contribution from the most recent poll, or `null` when it succeeded. */
function pollHealth(): PluginHealthDiagnostics | null {
  if (!lastPollError) return null;
  return {
    status: "degraded",
    message: `Last usage poll failed: ${lastPollError}`,
    details: { lastPollError },
  };
}

// Serialize pollAndStore so the scheduled job, the `refresh` action, and the
// tool-driven stale-snapshot fallback never read-modify-write `usage-history`
// concurrently. Each caller queues onto a shared promise chain and runs its
// own poll + append after the previous call finishes, so no history entries
// are lost. Failures don't poison the chain.
let pollChain: Promise<unknown> = Promise.resolve();

function pollAndStore(ctx: PluginContext): Promise<ProviderSnapshot> {
  const next = pollChain.then(() => runPollAndStore(ctx));
  pollChain = next.catch(() => undefined);
  return next;
}

export async function runPollAndStore(
  ctx: PluginContext,
  deps: PollDeps = livePollDeps,
): Promise<ProviderSnapshot> {
  const config = await readPluginConfig(ctx);
  const enabledProviders = config.providers ?? DEFAULT_CONFIG.providers;
  const account = await deps.readAccount();

  if (!enabledProviders.includes("claude")) {
    const snapshot: ProviderSnapshot = {
      provider: "claude",
      source: null,
      account,
      ok: false,
      error: "Provider 'claude' is not enabled in config",
      windows: [],
      fetchedAt: new Date().toISOString(),
    };
    // Not a live failure: don't leave an earlier one for onHealth to report.
    lastPollError = null;
    await ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.latestQuota }, snapshot);
    return snapshot;
  }

  const cliFallback = isCliFallbackEnabled(config);

  let snapshot: ProviderSnapshot;
  // The path a failure is attributed to, set as soon as the poll commits to
  // one, so a failed snapshot says which of the two produced the error.
  let source: string | null = null;
  try {
    const token = await deps.readToken(ctx, config);
    let windows: QuotaWindow[];

    if (token) {
      source = "anthropic-oauth";
      try {
        windows = await deps.fetchApiUsage(token);
      } catch (apiError) {
        // Fallback off: report the API failure rather than starting a `claude`
        // process the operator asked this plugin not to start (GitHub #101).
        if (!cliFallback) throw apiError;
        source = "claude-cli";
        windows = await deps.fetchCliUsage();
      }
    } else {
      if (!cliFallback) throw new Error(NO_TOKEN_WITHOUT_FALLBACK);
      source = "claude-cli";
      windows = await deps.fetchCliUsage();
    }
    snapshot = {
      provider: "claude",
      source,
      account,
      ok: true,
      error: null,
      windows,
      fetchedAt: new Date().toISOString(),
    };
    lastPollError = null;
  } catch (err) {
    const message = friendlyErrorMessage(err);
    snapshot = {
      provider: "claude",
      source,
      account,
      ok: false,
      error: message,
      windows: [],
      fetchedAt: new Date().toISOString(),
    };
    lastPollError = message;
    await ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.lastError }, message);
    ctx.logger.warn("Usage poll failed", { error: message });
  }

  await ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.latestQuota }, snapshot);

  if (snapshot.ok && snapshot.windows.length > 0) {
    const existing =
      ((await ctx.state.get({ scopeKind: "instance", stateKey: STATE_KEYS.history })) as
        | UsageHistoryEntry[]
        | null) ?? [];
    existing.unshift({ fetchedAt: snapshot.fetchedAt, windows: snapshot.windows });
    if (existing.length > 96) existing.length = 96;
    await ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.history }, existing);

    for (const w of snapshot.windows) {
      if (w.usedPercent != null) {
        await ctx.metrics.write("usage.percent", w.usedPercent, {
          provider: "claude",
          window: w.label,
        });
      }
    }
  }

  return snapshot;
}

// ---------------------------------------------------------------------------
// Human-readable summary for agent tool
// ---------------------------------------------------------------------------

// Tool handlers treat a snapshot as stale when it's older than the configured
// poll interval. Floored at 5 minutes so an aggressive `pollIntervalMinutes: 1`
// doesn't burn CLI invocations on every tool call.
async function staleThresholdMs(ctx: PluginContext): Promise<number> {
  const config = await readPluginConfig(ctx);
  const intervalMinutes = config.pollIntervalMinutes ?? DEFAULT_CONFIG.pollIntervalMinutes;
  return Math.max(intervalMinutes, 5) * 60_000;
}

function buildSummary(snapshot: ProviderSnapshot): string {
  if (!snapshot.ok) return `Claude usage unavailable: ${snapshot.error}`;
  if (snapshot.windows.length === 0) return "No usage data available.";

  const accountSuffix = snapshot.account ? ` for ${snapshot.account}` : "";
  const lines: string[] = [`Claude usage${accountSuffix} (as of ${snapshot.fetchedAt}):`];
  for (const w of snapshot.windows) {
    let line = `  ${w.label}: `;
    if (w.usedPercent != null) {
      const remaining = 100 - w.usedPercent;
      line += `${remaining}% remaining`;
    } else if (w.valueLabel) {
      line += w.valueLabel;
    } else {
      line += "unknown";
    }
    if (w.resetsAt) {
      line += ` (resets in ${formatTimeDelta(w.resetsAt)})`;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Per-agent token usage
// ---------------------------------------------------------------------------

/**
 * Read per-agent token totals for one company.
 *
 * `companyId` must come from a host-authorized source: `runCtx.companyId` for a
 * tool, or the `companyId` the bridge injects into a getData handler. The host
 * overwrites any `companyId` the UI puts in `params` with the one it authorized
 * (see `handleGetData` in the SDK), so the handler below can trust its own
 * argument — but only because it reads that field and not a second copy of it.
 */
export async function readAgentUsage(
  ctx: Pick<PluginContext, "db">,
  companyId: string,
  windowDays: number,
  now = new Date(),
): Promise<AgentUsageReport> {
  const rows = await ctx.db.query<AgentUsageQueryRow>(
    AGENT_USAGE_SQL,
    agentUsageQueryParams(companyId, windowDays, now),
  );
  return buildAgentUsageReport({ rows, windowDays, now });
}

/**
 * Why a failure here is reported rather than swallowed.
 *
 * `ctx.db.query` throws when the plugin's database namespace is not active —
 * which is what an operator sees if they upgraded from a version without the
 * `database` block and the host has not yet provisioned the namespace. A blank
 * table would read as "no agents used anything", which is a lie. The UI shows
 * this message instead.
 */
export const AGENT_USAGE_UNAVAILABLE =
  "Could not read recorded run usage. This needs the plugin's database namespace to be active and the costs.read, agents.read and database.namespace.read capabilities to be granted. Reinstall or upgrade the plugin if it was installed before per-agent usage was added.";

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const plugin: PaperclipPlugin = definePlugin({
  async setup(ctx: PluginContext) {
    ctx.data.register("latest-quota", async () => {
      const snapshot = (await ctx.state.get({
        scopeKind: "instance",
        stateKey: STATE_KEYS.latestQuota,
      })) as ProviderSnapshot | null;
      return snapshot;
    });

    ctx.data.register("usage-history", async () => {
      const history = (await ctx.state.get({
        scopeKind: "instance",
        stateKey: STATE_KEYS.history,
      })) as UsageHistoryEntry[] | null;
      return history ?? [];
    });

    ctx.data.register(DATA_KEYS.agentUsage, async (params): Promise<AgentUsageResult> => {
      // The bridge overwrites this with the company it authorized the caller
      // for, so it is not the UI's to choose. Absent means the page was opened
      // outside a company context and there is nothing to scope a read to.
      const companyId = typeof params["companyId"] === "string" ? params["companyId"] : null;
      if (!companyId) {
        return { report: null, error: "No company context for this page." };
      }
      const windowDays = normalizeWindowDays(params["windowDays"]);
      try {
        return { report: await readAgentUsage(ctx, companyId, windowDays), error: null };
      } catch (error) {
        ctx.logger.warn("Per-agent usage read failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { report: null, error: AGENT_USAGE_UNAVAILABLE };
      }
    });

    ctx.actions.register("refresh", async () => {
      const snapshot = await pollAndStore(ctx);
      return snapshot;
    });

    ctx.jobs.register(JOB_KEYS.pollUsage, async () => {
      const jobConfig = await readPluginConfig(ctx);
      const intervalMinutes = jobConfig.pollIntervalMinutes ?? DEFAULT_CONFIG.pollIntervalMinutes;

      const lastSnapshot = (await ctx.state.get({
        scopeKind: "instance",
        stateKey: STATE_KEYS.latestQuota,
      })) as ProviderSnapshot | null;

      if (lastSnapshot) {
        const elapsedMs = Date.now() - new Date(lastSnapshot.fetchedAt).getTime();
        if (elapsedMs < intervalMinutes * 60_000 * 0.9) {
          ctx.logger.info("Skipping poll — configured interval not yet elapsed", { intervalMinutes });
          return;
        }
      }

      ctx.logger.info("Running scheduled usage poll");
      await pollAndStore(ctx);
    });

    ctx.tools.register(
      TOOL_NAMES.getUsage,
      {
        displayName: "Get AI Provider Usage",
        description:
          "Returns current usage quota windows for configured AI providers.",
        parametersSchema: {
          type: "object",
          properties: {
            provider: { type: "string" },
          },
        },
      },
      async (params: unknown, _runCtx: ToolRunContext): Promise<ToolResult> => {
        const { provider } = (params ?? {}) as { provider?: string };
        const requestedProvider = provider?.trim().toLowerCase() || "claude";

        if (requestedProvider !== "claude") {
          return {
            content: JSON.stringify({
              ok: false,
              error: `Provider '${requestedProvider}' is not supported. Currently only 'claude' is available.`,
            }),
          };
        }

        let snapshot = (await ctx.state.get({
          scopeKind: "instance",
          stateKey: STATE_KEYS.latestQuota,
        })) as ProviderSnapshot | null;

        const thresholdMs = await staleThresholdMs(ctx);
        if (
          !snapshot ||
          Date.now() - new Date(snapshot.fetchedAt).getTime() > thresholdMs
        ) {
          snapshot = await pollAndStore(ctx);
        }

        return { content: JSON.stringify(snapshot, null, 2) };
      },
    );

    ctx.tools.register(
      TOOL_NAMES.getUsageSummary,
      {
        displayName: "Get Usage Summary",
        description:
          "Returns a brief human-readable summary of current usage across all providers.",
        parametersSchema: {
          type: "object",
          properties: {},
        },
      },
      async (_params: unknown, _runCtx: ToolRunContext): Promise<ToolResult> => {
        let snapshot = (await ctx.state.get({
          scopeKind: "instance",
          stateKey: STATE_KEYS.latestQuota,
        })) as ProviderSnapshot | null;

        const thresholdMs = await staleThresholdMs(ctx);
        if (
          !snapshot ||
          Date.now() - new Date(snapshot.fetchedAt).getTime() > thresholdMs
        ) {
          snapshot = await pollAndStore(ctx);
        }

        return { content: buildSummary(snapshot) };
      },
    );

    ctx.tools.register(
      TOOL_NAMES.getAgentUsage,
      {
        displayName: "Get Per-Agent Token Usage",
        description:
          "Returns token usage per agent from Paperclip's recorded run usage, with each agent's share of the company total. Tokens, not money.",
        parametersSchema: {
          type: "object",
          properties: {
            windowDays: { type: "number", default: DEFAULT_WINDOW_DAYS },
            limit: { type: "number" },
          },
        },
      },
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const { windowDays, limit } = (params ?? {}) as { windowDays?: unknown; limit?: unknown };
        const days = normalizeWindowDays(windowDays);
        // A calling agent asking for "the top few" should not be able to ask
        // for a thousand lines of text; the structured payload carries the rest.
        const named =
          typeof limit === "number" && Number.isFinite(limit) && limit >= 1
            ? Math.min(Math.floor(limit), 25)
            : 5;

        let report: AgentUsageReport;
        try {
          report = await readAgentUsage(ctx, runCtx.companyId, days);
        } catch (error) {
          ctx.logger.warn("Per-agent usage tool read failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return { error: AGENT_USAGE_UNAVAILABLE };
        }

        // Ranked text for the agent to read, full ranking in `data` so a caller
        // that wants the tail does not have to parse prose.
        return { content: formatAgentUsageSummary(report, named), data: report };
      },
    );

    ctx.logger.info("Agent Usage plugin initialized");
  },

  async onShutdown() {
    killActiveProbes();
  },

  async onHealth(): Promise<PluginHealthDiagnostics> {
    if (tokenRefFailure) {
      return {
        status: "degraded",
        message: TOKEN_REF_FAILURE_MESSAGES[tokenRefFailure],
        details: { claudeOAuthTokenRef: tokenRefFailure },
      };
    }
    return pollHealth() ?? { status: "ok", message: "Agent Usage plugin running" };
  },

  async onValidateConfig(config) {
    if (isRawStringRef(config["claudeOAuthTokenRef"])) {
      return { ok: false, errors: [TOKEN_REF_FAILURE_MESSAGES["raw-string"]] };
    }
    return { ok: true };
  },
});

export default plugin;

runWorker(plugin, import.meta.url);
