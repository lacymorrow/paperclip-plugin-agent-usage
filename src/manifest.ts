import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { AGENT_USAGE_CORE_READ_TABLES, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS } from "./agent-usage.ts";
import {
  DEFAULT_CONFIG,
  EXPORT_NAMES,
  JOB_KEYS,
  PAGE_ROUTE,
  PLUGIN_ID,
  PLUGIN_VERSION,
  SLOT_IDS,
  TOOL_NAMES,
} from "./constants.ts";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Agent Usage Tracker",
  description:
    "Monitors AI provider usage quotas (Claude, etc.) and exposes real-time usage data to agents and the dashboard so they can make smart decisions based on remaining capacity.",
  author: "Paperclip Company",
  categories: ["ui", "automation"],
  capabilities: [
    "companies.read",
    "plugin.state.read",
    "plugin.state.write",
    "events.subscribe",
    "events.emit",
    "jobs.schedule",
    "http.outbound",
    "metrics.write",
    "agent.tools.register",
    "ui.dashboardWidget.register",
    "ui.page.register",
    "instance.settings.register",
    "secrets.read-ref",
    // Per-agent token usage reads the host's own recorded run usage. There is
    // no ctx.costs client in the SDK (checked through 2026.1214.0), so the only
    // route is ctx.db.query against whitelisted core tables, which needs both
    // of these plus the database block below.
    "costs.read",
    "agents.read",
    "database.namespace.read",
  ],
  // Declared only to whitelist the two core tables the per-agent usage table
  // reads. The plugin stores nothing of its own, so ./migrations holds no SQL —
  // see migrations/README.md.
  database: {
    namespaceSlug: "agent_usage",
    migrationsDir: "./migrations",
    coreReadTables: [...AGENT_USAGE_CORE_READ_TABLES],
  },
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      pollIntervalMinutes: {
        type: "number",
        title: "Poll Interval (minutes)",
        description: "How often to refresh usage data from providers.",
        default: DEFAULT_CONFIG.pollIntervalMinutes,
      },
      providers: {
        type: "array",
        title: "Providers to Track",
        items: {
          type: "string",
          enum: ["claude"],
        },
        default: DEFAULT_CONFIG.providers,
      },
      claudeOAuthTokenRef: {
        // The host picker can send either a structured
        // { type: "secret_ref", secretId, version } binding or a plain string,
        // so declaring only "string" rejects the picker shape. Only the
        // structured binding resolves: the host's secrets.resolve throws on a
        // bare string, so the worker reports pasted text (onValidateConfig and
        // the health panel) instead of using it.
        type: ["string", "object"],
        format: "secret-ref",
        title: "Claude OAuth Token",
        description:
          "A Claude Code OAuth token (generate one with `claude setup-token`), stored as a Paperclip secret. Use the secret picker; pasted text is rejected. Checked first, before any credentials file or CLAUDE_CODE_OAUTH_TOKEN environment variable — the only reliable option when Paperclip runs the plugin worker in its own sandboxed process without the host's environment.",
      },
      claudeCliFallback: {
        type: "boolean",
        title: "Claude CLI Fallback",
        description:
          "When the usage API call fails, run `claude /usage` and read the quota off its output. Turn this off to stay on the API path only: failed polls are then shown as errors on the widget and the health panel, and without a Claude OAuth Token above there is no usage data at all.",
        default: DEFAULT_CONFIG.claudeCliFallback,
      },
    },
  },
  jobs: [
    {
      jobKey: JOB_KEYS.pollUsage,
      displayName: "Poll Provider Usage",
      description:
        "Periodically fetches usage quota data from configured AI providers and stores it for agent access.",
      schedule: `*/${DEFAULT_CONFIG.pollIntervalMinutes} * * * *`,
    },
  ],
  tools: [
    {
      name: TOOL_NAMES.getUsage,
      displayName: "Get AI Provider Usage",
      description:
        "Returns current usage quota windows for configured AI providers (utilization percentages, reset times, limits). Use this to check how much capacity remains before starting expensive operations.",
      parametersSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            description: "Provider to query. Defaults to 'claude'.",
          },
        },
      },
    },
    {
      name: TOOL_NAMES.getAgentUsage,
      displayName: "Get Per-Agent Token Usage",
      description:
        "Returns token usage per agent from Paperclip's own recorded run usage: tokens for the last 24 hours and for a trailing window, plus each agent's share of the company total. Use this to see which agents are consuming a shared subscription's quota before assigning expensive work. Tokens, not money: runs on a Claude subscription are recorded at zero cost, so cost-based views read $0. Usage is recorded when a run ends, so work in flight is missing.",
      parametersSchema: {
        type: "object",
        properties: {
          windowDays: {
            type: "number",
            description: `Length of the trailing window in days. Defaults to ${DEFAULT_WINDOW_DAYS}, capped at ${MAX_WINDOW_DAYS}.`,
            default: DEFAULT_WINDOW_DAYS,
          },
          limit: {
            type: "number",
            description: "How many agents to name in the text summary. Defaults to 5. The full ranking is always in the structured result.",
          },
        },
      },
    },
    {
      name: TOOL_NAMES.getUsageSummary,
      displayName: "Get Usage Summary",
      description:
        "Returns a brief human-readable summary of current usage across all providers, including remaining capacity and reset times.",
      parametersSchema: {
        type: "object",
        properties: {},
      },
    },
  ],
  ui: {
    slots: [
      {
        type: "page",
        id: SLOT_IDS.page,
        displayName: "Agent Usage",
        exportName: EXPORT_NAMES.page,
        routePath: PAGE_ROUTE,
      },
      {
        type: "dashboardWidget",
        id: SLOT_IDS.dashboardWidget,
        displayName: "AI Usage",
        exportName: EXPORT_NAMES.dashboardWidget,
      },
    ],
  },
};

export default manifest;
