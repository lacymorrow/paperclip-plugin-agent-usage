/**
 * Per-agent token usage, read from Paperclip's own recorded run usage.
 *
 * The quota bars elsewhere in this plugin answer "how much of the account is
 * gone". This module answers "who spent it". On a Claude subscription every run
 * is recorded with token counts but priced at zero
 * (`billing_type = 'subscription_included'`, `cost_cents = 0`), so the host's
 * cost pages and budgets — which are denominated in cents — stay silent. Tokens
 * are the only honest unit for that case, so this reports tokens and never
 * money.
 *
 * Source of truth is `public.cost_events`, joined to `public.agents` for names.
 * Both are host core tables that a plugin may read through `ctx.db.query` once
 * the manifest whitelists them under `database.coreReadTables`.
 *
 * Two caveats are inherent to the data and are surfaced in the UI rather than
 * hidden:
 *
 * 1. A run's usage is recorded when the run ends, so work in flight is missing.
 * 2. `input_tokens` already includes cache-creation ("cache write") tokens. The
 *    Claude adapter folds them in at parse time and the host's native usage
 *    accounting does the same; `reported_usage_json` is null on subscription
 *    rows, so no separate cache-write figure survives anywhere. Reporting three
 *    token columns honestly beats inventing a fourth.
 */

/** Core tables this feature reads. Must match `database.coreReadTables`. */
export const AGENT_USAGE_CORE_READ_TABLES = ["cost_events", "agents"] as const;

/**
 * Per-agent token totals for a window, plus the same agent's totals for the
 * trailing sub-window ("today").
 *
 * Token counts are returned as `double precision` rather than `bigint` so the
 * driver hands back JS numbers instead of strings. Company-wide totals here run
 * to ~1e10, far below `Number.MAX_SAFE_INTEGER`, so this loses no precision.
 *
 * `$1` company id, `$2` window start, `$3` start of the trailing sub-window.
 *
 * The host's SQL validator allows exactly one statement, requires it to start
 * with `select` or `with`, rejects any mutation or DDL keyword, and permits
 * `public.*` tables only after `from`/`join`. This query is written to satisfy
 * all four; `src/agent-usage.test.ts` asserts it still does.
 */
export const AGENT_USAGE_SQL = `
select
  ce.agent_id as "agentId",
  a.name as "agentName",
  coalesce(sum(ce.input_tokens), 0)::double precision as "windowInputTokens",
  coalesce(sum(ce.cached_input_tokens), 0)::double precision as "windowCacheReadTokens",
  coalesce(sum(ce.output_tokens), 0)::double precision as "windowOutputTokens",
  count(*)::int as "windowRunCount",
  coalesce(sum(ce.input_tokens) filter (where ce.occurred_at >= $3), 0)::double precision as "todayInputTokens",
  coalesce(sum(ce.cached_input_tokens) filter (where ce.occurred_at >= $3), 0)::double precision as "todayCacheReadTokens",
  coalesce(sum(ce.output_tokens) filter (where ce.occurred_at >= $3), 0)::double precision as "todayOutputTokens",
  count(*) filter (where ce.occurred_at >= $3)::int as "todayRunCount"
from public.cost_events ce
left join public.agents a on a.id = ce.agent_id and a.company_id = $1
where ce.company_id = $1
  and ce.agent_id is not null
  and ce.occurred_at >= $2
group by ce.agent_id, a.name
`.trim();

/** One row exactly as the query above returns it. */
export interface AgentUsageQueryRow {
  agentId: string | null;
  agentName: string | null;
  windowInputTokens: number | string | null;
  windowCacheReadTokens: number | string | null;
  windowOutputTokens: number | string | null;
  windowRunCount: number | string | null;
  todayInputTokens: number | string | null;
  todayCacheReadTokens: number | string | null;
  todayOutputTokens: number | string | null;
  todayRunCount: number | string | null;
}

/** Token counts for one agent over one window. */
export interface AgentUsageWindowTotals {
  /** Uncached input tokens **plus cache-creation tokens** — see module note 2. */
  inputTokens: number;
  /** Cache-read tokens, billed at a discount by the provider. */
  cacheReadTokens: number;
  outputTokens: number;
  /** `input + cacheRead + output`, the figure shares are computed from. */
  totalTokens: number;
  /** Recorded usage events in the window, not Paperclip runs. */
  runCount: number;
}

/** One agent's line in the table. */
export interface AgentUsageRow {
  agentId: string;
  agentName: string;
  today: AgentUsageWindowTotals;
  window: AgentUsageWindowTotals;
  /** The agent's share of the company window total, 0–100, one decimal. */
  windowSharePercent: number;
}

/** Everything the page and the agent tool render. */
export interface AgentUsageReport {
  /** When this was read, ISO 8601. */
  asOf: string;
  /** Inclusive start of the long window, ISO 8601. */
  windowFrom: string;
  /** Inclusive start of the "today" sub-window, ISO 8601. */
  todayFrom: string;
  windowDays: number;
  /** Agents with recorded usage, biggest window total first. */
  agents: AgentUsageRow[];
  /** Company totals across every returned agent. */
  totals: { today: AgentUsageWindowTotals; window: AgentUsageWindowTotals };
}

/**
 * What the `agent-usage` data handler returns.
 *
 * `report` and `error` are both nullable and exactly one is ever set. The UI
 * needs to tell "nobody used anything" from "the read failed" — rendering an
 * empty table for the second case would state something untrue.
 */
export interface AgentUsageResult {
  report: AgentUsageReport | null;
  error: string | null;
}

/** Default length of the long window. The issue asked for 7 days. */
export const DEFAULT_WINDOW_DAYS = 7;

/** Widest window we will read. Keeps one UI mistake from scanning all history. */
export const MAX_WINDOW_DAYS = 90;

function toCount(value: number | string | null | undefined): number {
  // `double precision` arrives as a number and `bigint` as a string, depending
  // on driver settings the plugin does not control. Negative or non-finite
  // values cannot occur (the table has a non-negative check constraint) but
  // clamping costs nothing and keeps a bad row from poisoning every share.
  const parsed = typeof value === "string" ? Number(value) : (value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function emptyTotals(): AgentUsageWindowTotals {
  return { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, runCount: 0 };
}

function totals(
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  runCount: number,
): AgentUsageWindowTotals {
  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    runCount,
  };
}

function addTotals(target: AgentUsageWindowTotals, source: AgentUsageWindowTotals): void {
  target.inputTokens += source.inputTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.outputTokens += source.outputTokens;
  target.totalTokens += source.totalTokens;
  target.runCount += source.runCount;
}

/**
 * Clamp a caller-supplied window to something the query can serve.
 *
 * Both the agent tool and the UI can pass this, so it fails soft: a missing,
 * fractional, or absurd value becomes the default rather than an error, because
 * refusing to render the table teaches the caller less than rendering 7 days.
 */
export function normalizeWindowDays(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return DEFAULT_WINDOW_DAYS;
  const whole = Math.floor(parsed);
  if (whole < 1) return DEFAULT_WINDOW_DAYS;
  return Math.min(whole, MAX_WINDOW_DAYS);
}

/**
 * The three bound parameters for {@link AGENT_USAGE_SQL}.
 *
 * "Today" is the trailing 24 hours, not midnight local time. The worker has no
 * reliable company timezone, and a window that silently resets at the host's
 * UTC midnight would read as broken to anyone in another zone. The UI labels
 * the column "Last 24h" to match.
 */
export function agentUsageQueryParams(
  companyId: string,
  windowDays: number,
  now: Date,
): [string, Date, Date] {
  const windowFrom = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const todayFrom = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return [companyId, windowFrom, todayFrom];
}

/**
 * Turn raw query rows into the report the UI and the tool render.
 *
 * Sorted by window total descending so the answer to "who is burning the quota"
 * is the first row, with the agent name as a stable tiebreak for a readable
 * table when two agents tie.
 */
export function buildAgentUsageReport(input: {
  rows: readonly AgentUsageQueryRow[];
  windowDays: number;
  now: Date;
}): AgentUsageReport {
  const { rows, windowDays, now } = input;
  const [, windowFrom, todayFrom] = agentUsageQueryParams("", windowDays, now);

  const report: AgentUsageReport = {
    asOf: now.toISOString(),
    windowFrom: windowFrom.toISOString(),
    todayFrom: todayFrom.toISOString(),
    windowDays,
    agents: [],
    totals: { today: emptyTotals(), window: emptyTotals() },
  };

  for (const row of rows) {
    // `agent_id is not null` in the query means this should never fire, but a
    // null id would otherwise collapse several agents into one unnamed line.
    if (!row.agentId) continue;
    const agent: AgentUsageRow = {
      agentId: row.agentId,
      // A null name means the agent row was removed while its usage survived.
      // Keep the usage visible; hiding it would understate the company total.
      agentName: row.agentName ?? "Removed agent",
      today: totals(
        toCount(row.todayInputTokens),
        toCount(row.todayCacheReadTokens),
        toCount(row.todayOutputTokens),
        toCount(row.todayRunCount),
      ),
      window: totals(
        toCount(row.windowInputTokens),
        toCount(row.windowCacheReadTokens),
        toCount(row.windowOutputTokens),
        toCount(row.windowRunCount),
      ),
      windowSharePercent: 0,
    };
    report.agents.push(agent);
    addTotals(report.totals.today, agent.today);
    addTotals(report.totals.window, agent.window);
  }

  const companyWindowTotal = report.totals.window.totalTokens;
  for (const agent of report.agents) {
    agent.windowSharePercent =
      companyWindowTotal > 0
        ? Math.round((agent.window.totalTokens / companyWindowTotal) * 1000) / 10
        : 0;
  }

  report.agents.sort(
    (a, b) => b.window.totalTokens - a.window.totalTokens || a.agentName.localeCompare(b.agentName),
  );
  return report;
}

/** Compact token count for a table cell: 1_234_567 → "1.2M". */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

/**
 * The report as a few lines of text for an agent tool result.
 *
 * A manager agent asking "who is consuming quota before I assign work" wants a
 * ranked list it can act on, so this leads with the share and caps the list —
 * the long tail is in the structured payload alongside it.
 */
export function formatAgentUsageSummary(report: AgentUsageReport, limit = 5): string {
  if (report.agents.length === 0) {
    return `No recorded agent token usage in the last ${report.windowDays} days.`;
  }
  const lines = [
    `Token usage by agent, last ${report.windowDays} days ` +
      `(company total ${formatTokens(report.totals.window.totalTokens)} tokens, ` +
      `${formatTokens(report.totals.today.totalTokens)} in the last 24h):`,
  ];
  for (const agent of report.agents.slice(0, limit)) {
    lines.push(
      `- ${agent.agentName}: ${formatTokens(agent.window.totalTokens)} ` +
        `(${agent.windowSharePercent}%), last 24h ${formatTokens(agent.today.totalTokens)}`,
    );
  }
  const remaining = report.agents.length - Math.min(limit, report.agents.length);
  if (remaining > 0) lines.push(`- plus ${remaining} more agent${remaining === 1 ? "" : "s"}`);
  lines.push(
    "Recorded at run end, so work in flight is missing. Input includes cache-creation tokens.",
  );
  return lines.join("\n");
}
