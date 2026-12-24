export const PLUGIN_ID = "paperclip-plugin-agent-usage";
export const PLUGIN_VERSION = "0.1.5";
export const PAGE_ROUTE = "agent-usage";

export const SLOT_IDS = {
  page: "agent-usage-page",
  dashboardWidget: "agent-usage-dashboard-widget",
} as const;

export const EXPORT_NAMES = {
  page: "AgentUsagePage",
  dashboardWidget: "AgentUsageDashboardWidget",
} as const;

export const JOB_KEYS = {
  pollUsage: "poll-usage",
} as const;

export const TOOL_NAMES = {
  getUsage: "get-usage",
  getUsageSummary: "get-usage-summary",
  getAgentUsage: "get-agent-usage",
} as const;

export const DATA_KEYS = {
  latestQuota: "latest-quota",
  usageHistory: "usage-history",
  agentUsage: "agent-usage",
} as const;

export const STATE_KEYS = {
  latestQuota: "latest-quota",
  history: "usage-history",
  lastError: "last-error",
} as const;

export const DEFAULT_CONFIG = {
  pollIntervalMinutes: 15,
  providers: ["claude"] as string[],
  // On by default: an install with no OAuth token has only the CLI probe, so
  // defaulting to off would leave those installs with no usage data at all.
  claudeCliFallback: true,
} as const;
