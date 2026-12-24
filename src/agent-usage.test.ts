import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_USAGE_CORE_READ_TABLES,
  AGENT_USAGE_SQL,
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  agentUsageQueryParams,
  buildAgentUsageReport,
  formatAgentUsageSummary,
  formatTokens,
  normalizeWindowDays,
  type AgentUsageQueryRow,
} from "./agent-usage.ts";

const NOW = new Date("2026-12-24T12:00:00.000Z");

function row(partial: Partial<AgentUsageQueryRow> & { agentId: string }): AgentUsageQueryRow {
  return {
    agentName: "Agent",
    windowInputTokens: 0,
    windowCacheReadTokens: 0,
    windowOutputTokens: 0,
    windowRunCount: 0,
    todayInputTokens: 0,
    todayCacheReadTokens: 0,
    todayOutputTokens: 0,
    todayRunCount: 0,
    ...partial,
  };
}

/**
 * The host refuses plugin SQL it does not like at call time, so a query that
 * trips a rule fails in production and nowhere else. These mirror
 * `validatePluginRuntimeQuery` and `assertNoBannedSql` in the host's
 * `plugin-database.ts`, which is the only gate this query has to pass.
 */
describe("AGENT_USAGE_SQL satisfies the host's plugin SQL validator", () => {
  const normalized = AGENT_USAGE_SQL.replace(/\s+/g, " ").trim().toLowerCase();

  it("is exactly one statement", () => {
    assert.equal(AGENT_USAGE_SQL.includes(";"), false);
  });

  it("starts with select", () => {
    assert.ok(normalized.startsWith("select ") || normalized.startsWith("with "));
  });

  it("contains no mutation or DDL keyword", () => {
    // The host scans the whole statement, not just its head, so a column named
    // e.g. `created_at` would be fine but a bare `create` would not.
    assert.equal(/\b(insert|update|delete|alter|create|drop|truncate)\b/.test(normalized), false);
  });

  it("contains nothing on the host's banned list", () => {
    for (const banned of [
      /\bcreate\s+extension\b/,
      /\bcreate\s+(?:event\s+)?trigger\b/,
      /\bcreate\s+(?:or\s+replace\s+)?function\b/,
      /\bgrant\b/,
      /\brevoke\b/,
      /\bsecurity\s+definer\b/,
      /\bcopy\b/,
      /\bcall\b/,
    ]) {
      assert.equal(banned.test(normalized), false, `matched ${banned.source}`);
    }
  });

  it("reads public tables only after from or join, and only whitelisted ones", () => {
    const refs = [
      ...AGENT_USAGE_SQL.matchAll(
        /\b(from|join|references|into|update)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\."?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      ),
    ].map((match) => ({ keyword: match[1]!.toLowerCase(), schema: match[2]!, table: match[3]! }));

    assert.ok(refs.length > 0, "query must reference its tables schema-qualified");
    for (const ref of refs) {
      assert.equal(ref.schema, "public");
      assert.ok(["from", "join", "references"].includes(ref.keyword));
      assert.ok(
        (AGENT_USAGE_CORE_READ_TABLES as readonly string[]).includes(ref.table),
        `public.${ref.table} is not whitelisted in the manifest`,
      );
    }
  });

  it("binds every placeholder it declares, in order", () => {
    const indexes = [...AGENT_USAGE_SQL.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual([...new Set(indexes)].sort(), [1, 2, 3]);
    assert.equal(agentUsageQueryParams("company", DEFAULT_WINDOW_DAYS, NOW).length, 3);
  });

  it("scopes to one company and excludes rows with no agent", () => {
    assert.ok(normalized.includes("ce.company_id = $1"));
    assert.ok(normalized.includes("ce.agent_id is not null"));
    // Joining agents without its own company filter would let a cross-company
    // id collision name the wrong agent.
    assert.ok(normalized.includes("a.company_id = $1"));
  });
});

describe("agentUsageQueryParams", () => {
  it("spans the requested days and a trailing 24 hours", () => {
    const [companyId, windowFrom, todayFrom] = agentUsageQueryParams("c1", 7, NOW);
    assert.equal(companyId, "c1");
    assert.equal(windowFrom.toISOString(), "2026-12-17T12:00:00.000Z");
    assert.equal(todayFrom.toISOString(), "2026-12-23T12:00:00.000Z");
  });

  it("keeps the sub-window inside the window for a one-day request", () => {
    const [, windowFrom, todayFrom] = agentUsageQueryParams("c1", 1, NOW);
    assert.equal(windowFrom.getTime(), todayFrom.getTime());
  });
});

describe("normalizeWindowDays", () => {
  it("defaults when the value is missing or unusable", () => {
    for (const value of [undefined, null, "", "abc", Number.NaN, 0, -3, {}]) {
      assert.equal(normalizeWindowDays(value), DEFAULT_WINDOW_DAYS);
    }
  });

  it("accepts whole days and numeric strings", () => {
    assert.equal(normalizeWindowDays(1), 1);
    assert.equal(normalizeWindowDays(30), 30);
    assert.equal(normalizeWindowDays("14"), 14);
    assert.equal(normalizeWindowDays(7.9), 7);
  });

  it("caps the window so one bad request cannot scan all history", () => {
    assert.equal(normalizeWindowDays(5000), MAX_WINDOW_DAYS);
  });
});

describe("buildAgentUsageReport", () => {
  const rows = [
    row({
      agentId: "a2",
      agentName: "CTO",
      windowInputTokens: 100,
      windowCacheReadTokens: 200,
      windowOutputTokens: 100,
      windowRunCount: 4,
      todayInputTokens: 10,
      todayCacheReadTokens: 20,
      todayOutputTokens: 10,
      todayRunCount: 1,
    }),
    row({
      agentId: "a1",
      agentName: "Founding Engineer",
      windowInputTokens: 300,
      windowCacheReadTokens: 900,
      windowOutputTokens: 400,
      windowRunCount: 9,
      todayInputTokens: 30,
      todayCacheReadTokens: 90,
      todayOutputTokens: 40,
      todayRunCount: 2,
    }),
  ];

  it("ranks agents by window total, biggest first", () => {
    const report = buildAgentUsageReport({ rows, windowDays: 7, now: NOW });
    assert.deepEqual(
      report.agents.map((a) => a.agentName),
      ["Founding Engineer", "CTO"],
    );
  });

  it("totals each window and derives share from the company total", () => {
    const report = buildAgentUsageReport({ rows, windowDays: 7, now: NOW });
    assert.equal(report.totals.window.totalTokens, 2000);
    assert.equal(report.totals.window.runCount, 13);
    assert.equal(report.totals.today.totalTokens, 200);
    assert.equal(report.agents[0]!.window.totalTokens, 1600);
    assert.equal(report.agents[0]!.windowSharePercent, 80);
    assert.equal(report.agents[1]!.windowSharePercent, 20);
    assert.equal(
      report.agents.reduce((sum, a) => sum + a.windowSharePercent, 0),
      100,
    );
  });

  it("counts cache reads toward the total, since they consume quota", () => {
    const report = buildAgentUsageReport({ rows, windowDays: 7, now: NOW });
    const top = report.agents[0]!;
    assert.equal(top.window.cacheReadTokens, 900);
    assert.equal(top.window.totalTokens, top.window.inputTokens + 900 + top.window.outputTokens);
  });

  it("reports an empty window without dividing by zero", () => {
    const report = buildAgentUsageReport({ rows: [], windowDays: 7, now: NOW });
    assert.deepEqual(report.agents, []);
    assert.equal(report.totals.window.totalTokens, 0);
    assert.equal(report.windowDays, 7);
    assert.equal(report.asOf, NOW.toISOString());
  });

  it("gives every agent a zero share when the window has no tokens", () => {
    const report = buildAgentUsageReport({
      rows: [row({ agentId: "a1", windowRunCount: 2 })],
      windowDays: 7,
      now: NOW,
    });
    assert.equal(report.agents[0]!.windowSharePercent, 0);
    assert.equal(report.agents[0]!.window.runCount, 2);
  });

  it("keeps usage whose agent row is gone rather than losing it from the total", () => {
    const report = buildAgentUsageReport({
      rows: [row({ agentId: "a9", agentName: null, windowInputTokens: 50 })],
      windowDays: 7,
      now: NOW,
    });
    assert.equal(report.agents[0]!.agentName, "Removed agent");
    assert.equal(report.totals.window.totalTokens, 50);
  });

  it("drops a row with no agent id instead of merging agents into one line", () => {
    const report = buildAgentUsageReport({
      rows: [row({ agentId: "" as string, windowInputTokens: 10 })],
      windowDays: 7,
      now: NOW,
    });
    assert.deepEqual(report.agents, []);
    assert.equal(report.totals.window.totalTokens, 0);
  });

  it("reads bigint columns returned as strings", () => {
    const report = buildAgentUsageReport({
      rows: [row({ agentId: "a1", windowInputTokens: "1500", windowRunCount: "3" })],
      windowDays: 7,
      now: NOW,
    });
    assert.equal(report.agents[0]!.window.inputTokens, 1500);
    assert.equal(report.agents[0]!.window.runCount, 3);
  });

  it("breaks a tie by agent name so the table order is stable", () => {
    const report = buildAgentUsageReport({
      rows: [
        row({ agentId: "a1", agentName: "Zoe", windowInputTokens: 10 }),
        row({ agentId: "a2", agentName: "Ada", windowInputTokens: 10 }),
      ],
      windowDays: 7,
      now: NOW,
    });
    assert.deepEqual(
      report.agents.map((a) => a.agentName),
      ["Ada", "Zoe"],
    );
  });
});

describe("formatTokens", () => {
  it("scales to a readable unit", () => {
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(812), "812");
    assert.equal(formatTokens(1_500), "1.5K");
    assert.equal(formatTokens(27_631_887), "27.6M");
    assert.equal(formatTokens(1_223_492_940), "1.2B");
  });

  it("never renders a negative or non-finite count", () => {
    assert.equal(formatTokens(-5), "0");
    assert.equal(formatTokens(Number.NaN), "0");
  });
});

describe("formatAgentUsageSummary", () => {
  const report = buildAgentUsageReport({
    rows: Array.from({ length: 7 }, (_, i) =>
      row({ agentId: `a${i}`, agentName: `Agent ${i}`, windowInputTokens: (7 - i) * 1000 }),
    ),
    windowDays: 7,
    now: NOW,
  });

  it("ranks, caps the list and says how many were left off", () => {
    const summary = formatAgentUsageSummary(report, 5);
    assert.ok(summary.includes("Agent 0: 7.0K (25%)"));
    assert.equal(summary.split("\n").filter((l) => l.startsWith("- Agent ")).length, 5);
    assert.ok(summary.includes("plus 2 more agents"));
  });

  it("states both caveats so a reading agent is not misled", () => {
    const summary = formatAgentUsageSummary(report);
    assert.ok(summary.includes("work in flight is missing"));
    assert.ok(summary.includes("cache-creation"));
  });

  it("says so plainly when nothing was recorded", () => {
    const empty = buildAgentUsageReport({ rows: [], windowDays: 7, now: NOW });
    assert.equal(
      formatAgentUsageSummary(empty),
      "No recorded agent token usage in the last 7 days.",
    );
  });
});
