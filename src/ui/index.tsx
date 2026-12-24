import { useEffect, useInsertionEffect, useRef, useState, type CSSProperties } from "react";
import {
  usePluginAction,
  usePluginData,
  type PluginPageProps,
  type PluginWidgetProps,
} from "@paperclipai/plugin-sdk/ui";
import {
  formatTokens,
  type AgentUsageReport,
  type AgentUsageResult,
} from "../agent-usage.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface QuotaWindow {
  label: string;
  usedPercent: number | null;
  resetsAt: string | null;
  valueLabel: string | null;
  detail: string | null;
}

interface ProviderSnapshot {
  provider: string;
  source: string | null;
  // Optional: snapshots stored before the account field existed lack it.
  account?: string | null;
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
// Design tokens — all resolve from Paperclip's host CSS variables
// ---------------------------------------------------------------------------

const t = {
  bg: "var(--background)",
  fg: "var(--foreground)",
  card: "var(--card)",
  cardFg: "var(--card-foreground)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  border: "var(--border)",
  primary: "var(--primary)",
  primaryFg: "var(--primary-foreground)",
  secondary: "var(--secondary)",
  secondaryFg: "var(--secondary-foreground)",
  destructive: "var(--destructive)",
  destructiveFg: "var(--destructive-foreground)",
  // Chart tokens used for the usage bar color ramp
  ok: "var(--chart-2)",       // teal  < 50%
  caution: "var(--chart-4)",  // yellow 50–75%
  warning: "var(--chart-5)",  // orange 75–90%
  // critical: destructive     //  red  ≥ 90%
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function barColor(percent: number): string {
  if (percent >= 90) return t.destructive;
  if (percent >= 75) return t.warning;
  if (percent >= 50) return t.caution;
  return t.ok;
}

function formatTimeUntil(isoDate: string): string {
  const delta = new Date(isoDate).getTime() - Date.now();
  if (delta <= 0) return "resetting now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `resets in ${hours}h`;
  return `resets in ${Math.round(hours / 24)}d`;
}

function formatAge(isoDate: string): string {
  const delta = Date.now() - new Date(isoDate).getTime();
  if (delta < 60_000) return "just now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

// Injected on first mount of a component that uses the spin animation. Keeps
// module evaluation side-effect free so importing this file in SSR/test
// environments doesn't mutate `document`.
function useSpinKeyframe() {
  useInsertionEffect(() => {
    if (typeof document === "undefined") return;
    if (document.getElementById("__au_kf")) return;
    const s = document.createElement("style");
    s.id = "__au_kf";
    s.textContent = "@keyframes au_spin { from { transform: rotate(0deg) } to { transform: rotate(360deg) } }";
    document.head.appendChild(s);
  }, []);
}

// ---------------------------------------------------------------------------
// Shared base styles
// ---------------------------------------------------------------------------

const base: Record<string, CSSProperties> = {
  container: {
    padding: "12px",
    fontFamily: "inherit",
    fontSize: "13px",
    color: t.fg,
    lineHeight: 1.4,
  },
  pagePadding: {
    padding: "20px",
    maxWidth: "640px",
    fontFamily: "inherit",
    fontSize: "13px",
    color: t.fg,
    lineHeight: 1.4,
  },
  heading: {
    fontSize: "14px",
    fontWeight: 600,
    color: t.fg,
    margin: 0,
    marginBottom: "8px",
  },
  pageHeading: {
    fontSize: "18px",
    fontWeight: 600,
    color: t.fg,
    margin: 0,
    marginBottom: "16px",
  },
  subheading: {
    fontSize: "13px",
    fontWeight: 600,
    color: t.fg,
    margin: 0,
    marginBottom: "12px",
  },
  meta: {
    fontSize: "11px",
    color: t.mutedFg,
    marginTop: "2px",
  },
  metaInline: {
    fontSize: "11px",
    color: t.mutedFg,
    marginLeft: "6px",
  },
  divider: {
    height: "1px",
    background: t.border,
    margin: "16px 0",
    border: "none",
  },
};

// ---------------------------------------------------------------------------
// Button variants
// ---------------------------------------------------------------------------

function btnPrimary(extra?: CSSProperties): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "6px 12px",
    fontSize: "12px",
    fontWeight: 500,
    fontFamily: "inherit",
    borderRadius: "var(--radius, 0)",
    border: "1px solid transparent",
    background: t.primary,
    color: t.primaryFg,
    cursor: "pointer",
    lineHeight: 1,
    ...extra,
  };
}

function btnSecondary(extra?: CSSProperties): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "6px 12px",
    fontSize: "12px",
    fontWeight: 500,
    fontFamily: "inherit",
    borderRadius: "var(--radius, 0)",
    border: `1px solid ${t.border}`,
    background: t.secondary,
    color: t.secondaryFg,
    cursor: "pointer",
    lineHeight: 1,
    ...extra,
  };
}

function btnIcon(extra?: CSSProperties): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "3px",
    fontFamily: "inherit",
    borderRadius: "var(--radius, 0)",
    border: "1px solid transparent",
    background: "transparent",
    color: t.mutedFg,
    cursor: "pointer",
    lineHeight: 1,
    flexShrink: 0,
    ...extra,
  };
}

function RefreshIcon({ size = 13, spin = false }: { size?: number; spin?: boolean }) {
  useSpinKeyframe();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={spin ? { animation: "au_spin 0.7s linear infinite" } : undefined}
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Error card
// ---------------------------------------------------------------------------

function ErrorCard({
  message,
  onRetry,
  retrying,
}: {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div
      role="alert"
      style={{
        padding: "10px 12px",
        borderRadius: "var(--radius, 0)",
        border: `1px solid ${t.destructive}`,
        background: t.card,
        marginBottom: "8px",
      }}
    >
      <div
        style={{
          fontSize: "12px",
          color: t.destructive,
          fontWeight: 500,
          marginBottom: "8px",
        }}
      >
        {message}
      </div>
      <button style={btnSecondary()} onClick={onRetry} disabled={retrying}>
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skeleton
// ---------------------------------------------------------------------------

function SkeletonRect({ w, h }: { w: string | number; h: number }) {
  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: "3px",
        background: t.muted,
        opacity: 0.8,
      }}
    />
  );
}

function SkeletonBar() {
  return (
    <div style={{ marginBottom: "10px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          marginBottom: "4px",
        }}
      >
        <SkeletonRect w={90} h={11} />
        <SkeletonRect w={48} h={11} />
      </div>
      <SkeletonRect w="100%" h={8} />
    </div>
  );
}

function LoadingSkeleton({ bars = 2 }: { bars?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading usage data">
      {Array.from({ length: bars }).map((_, i) => (
        <SkeletonBar key={i} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// UsageBar component — ARIA progressbar
// ---------------------------------------------------------------------------

function UsageBar({ window: w }: { window: QuotaWindow }) {
  const percent = w.usedPercent;
  const clampedPct = percent != null ? Math.min(100, Math.max(0, percent)) : null;

  return (
    <div style={{ marginBottom: "10px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          marginBottom: "3px",
          fontSize: "12px",
        }}
      >
        <span style={{ color: t.fg }}>{w.label}</span>
        <span style={{ color: t.mutedFg }}>
          {percent != null ? `${percent}%` : w.valueLabel ?? "—"}
        </span>
      </div>
      {clampedPct != null && (
        <div
          role="progressbar"
          aria-valuenow={clampedPct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${w.label}: ${clampedPct}% used`}
          style={{
            height: "8px",
            borderRadius: "4px",
            background: t.muted,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              borderRadius: "4px",
              width: `${clampedPct}%`,
              background: barColor(clampedPct),
              transition: "width 0.35s ease",
            }}
          />
        </div>
      )}
      {(w.resetsAt || w.detail) && (
        <div style={base.meta}>
          {w.resetsAt && formatTimeUntil(w.resetsAt)}
          {w.detail && (w.resetsAt ? ` · ${w.detail}` : w.detail)}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Refresh hook — shared across widget + page
// ---------------------------------------------------------------------------

function useRefresh(...dataRefreshers: Array<() => void>) {
  const refresh = usePluginAction("refresh");
  const [refreshing, setRefreshing] = useState(false);
  const [didRefresh, setDidRefresh] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const didRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (didRefreshTimerRef.current != null) {
        clearTimeout(didRefreshTimerRef.current);
        didRefreshTimerRef.current = null;
      }
    };
  }, []);

  const handleRefresh = async () => {
    if (didRefreshTimerRef.current != null) {
      clearTimeout(didRefreshTimerRef.current);
      didRefreshTimerRef.current = null;
    }
    setRefreshing(true);
    setDidRefresh(false);
    setError(null);
    try {
      await refresh({});
      if (!mountedRef.current) return;
      for (const r of dataRefreshers) r();
      setDidRefresh(true);
      didRefreshTimerRef.current = setTimeout(() => {
        didRefreshTimerRef.current = null;
        setDidRefresh(false);
      }, 2500);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  return { refreshing, didRefresh, error, handleRefresh };
}

// ---------------------------------------------------------------------------
// Inline refresh-error banner — surfaces failures from useRefresh
// ---------------------------------------------------------------------------

function RefreshErrorBanner({ message }: { message: string }) {
  return (
    <div
      role="alert"
      style={{
        padding: "8px 10px",
        marginBottom: "8px",
        borderRadius: "var(--radius, 0)",
        border: `1px solid ${t.destructive}`,
        background: t.card,
        color: t.destructive,
        fontSize: "12px",
      }}
    >
      Refresh failed: {message}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dashboard Widget
// ---------------------------------------------------------------------------

export function AgentUsageDashboardWidget(_props: PluginWidgetProps) {
  const { data: snapshot, loading, refresh: refreshSnapshot } = usePluginData<ProviderSnapshot | null>(
    "latest-quota",
    {}
  );
  const { refreshing, didRefresh, error: refreshError, handleRefresh } = useRefresh(refreshSnapshot);

  if (loading) {
    return (
      <div style={base.container}>
        <LoadingSkeleton bars={2} />
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div style={base.container}>
        {refreshError && <RefreshErrorBanner message={refreshError} />}
        <div
          style={{
            padding: "12px",
            textAlign: "center",
            color: t.mutedFg,
            fontSize: "12px",
            marginBottom: "8px",
          }}
        >
          No usage data yet. Waiting for first poll.
        </div>
        <button
          style={btnSecondary({ width: "100%" })}
          onClick={handleRefresh}
          disabled={refreshing}
        >
          {refreshing ? "Fetching…" : "Fetch Now"}
        </button>
      </div>
    );
  }

  if (!snapshot.ok) {
    return (
      <div style={base.container}>
        <ErrorCard
          message={snapshot.error ?? "Unknown error"}
          onRetry={handleRefresh}
          retrying={refreshing}
        />
      </div>
    );
  }

  return (
    <div style={base.container}>
      {refreshError && <RefreshErrorBanner message={refreshError} />}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "10px",
        }}
      >
        <span style={{ ...base.heading, marginBottom: 0 }}>Claude Usage</span>
        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
          <span style={{ fontSize: "11px", color: didRefresh ? t.ok : t.mutedFg }}>
            {didRefresh ? "Just updated" : formatAge(snapshot.fetchedAt)}
          </span>
          <button
            style={btnIcon({ color: didRefresh ? t.ok : t.mutedFg })}
            onClick={handleRefresh}
            disabled={refreshing}
            title={refreshing ? "Refreshing…" : didRefresh ? "Just updated" : "Refresh"}
            aria-label="Refresh usage data"
          >
            <RefreshIcon spin={refreshing} size={13} />
          </button>
        </div>
      </div>
      {snapshot.account && (
        <div style={{ ...base.meta, marginTop: 0, marginBottom: "10px" }}>
          Signed in as {snapshot.account}
        </div>
      )}
      {snapshot.windows.map((w, i) => (
        <UsageBar key={i} window={w} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Full Page
// ---------------------------------------------------------------------------

export function AgentUsagePage({ context }: PluginPageProps) {
  const { data: snapshot, loading, refresh: refreshSnapshot } = usePluginData<ProviderSnapshot | null>(
    "latest-quota",
    {}
  );
  const { data: history, refresh: refreshHistory } = usePluginData<UsageHistoryEntry[]>(
    "usage-history",
    {}
  );
  // The host overwrites companyId with the one it authorized for this viewer,
  // so sending it here only tells the worker which page is asking.
  const {
    data: agentUsage,
    loading: agentUsageLoading,
    refresh: refreshAgentUsage,
  } = usePluginData<AgentUsageResult>("agent-usage", {
    companyId: context.companyId,
    windowDays: AGENT_USAGE_WINDOW_DAYS,
  });
  const { refreshing, didRefresh, error: refreshError, handleRefresh } = useRefresh(
    refreshSnapshot,
    refreshHistory,
    refreshAgentUsage
  );

  return (
    <div style={base.pagePadding}>
      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "16px" }}>
        <h2 style={{ ...base.pageHeading, marginBottom: 0 }}>AI Provider Usage</h2>
        <button
          style={btnIcon({ color: didRefresh ? t.ok : t.mutedFg })}
          onClick={handleRefresh}
          disabled={refreshing}
          title={refreshing ? "Refreshing…" : didRefresh ? "Just updated" : "Refresh"}
          aria-label="Refresh usage data"
        >
          <RefreshIcon spin={refreshing} size={15} />
        </button>
      </div>

      {refreshError && <RefreshErrorBanner message={refreshError} />}

      {loading && <LoadingSkeleton bars={3} />}

      {!loading && !snapshot && (
        <div
          style={{
            padding: "24px",
            textAlign: "center",
            color: t.mutedFg,
            fontSize: "13px",
            border: `1px dashed ${t.border}`,
            borderRadius: "var(--radius, 0)",
            marginBottom: "16px",
          }}
        >
          No usage data collected yet.
          <br />
          <span style={{ fontSize: "12px" }}>
            Use the refresh button or wait for the next scheduled poll.
          </span>
        </div>
      )}

      {!loading && snapshot && !snapshot.ok && (
        <ErrorCard
          message={snapshot.error ?? "Unknown error fetching usage data"}
          onRetry={handleRefresh}
          retrying={refreshing}
        />
      )}

      {snapshot?.ok && (
        <section style={{ marginBottom: "16px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              gap: "6px",
              marginBottom: "12px",
            }}
          >
            <h3 style={base.subheading}>
              Current Quota — {snapshot.provider}
            </h3>
            <span style={base.metaInline}>
              {snapshot.account && <>{snapshot.account} · </>}
              via {snapshot.source} ·{" "}
              {didRefresh ? (
                <span style={{ color: t.ok }}>just updated</span>
              ) : (
                formatAge(snapshot.fetchedAt)
              )}
            </span>
          </div>
          {snapshot.windows.map((w, i) => (
            <UsageBar key={i} window={w} />
          ))}
        </section>
      )}

      <section style={{ marginTop: "28px" }}>
        <hr style={base.divider} />
        <h3 style={{ ...base.subheading, marginBottom: "8px" }}>
          Tokens by Agent
          <span style={{ ...base.metaInline, fontWeight: 400 }}>
            last {AGENT_USAGE_WINDOW_DAYS} days
          </span>
        </h3>
        <AgentUsageSection result={agentUsage} loading={agentUsageLoading} />
      </section>

      {history && history.length > 0 && (
        <section style={{ marginTop: "28px" }}>
          <hr style={base.divider} />
          <h3 style={{ ...base.subheading, marginBottom: "8px" }}>
            Recent History
            <span style={{ ...base.metaInline, fontWeight: 400 }}>
              {history.length} snapshot{history.length !== 1 ? "s" : ""}
            </span>
          </h3>
          <HistoryTable history={history} />
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// History table — striped rows
// ---------------------------------------------------------------------------

function HistoryTable({ history }: { history: UsageHistoryEntry[] }) {
  const thStyle: CSSProperties = {
    textAlign: "left",
    padding: "6px 8px",
    fontSize: "11px",
    fontWeight: 600,
    color: t.mutedFg,
    borderBottom: `1px solid ${t.border}`,
    background: t.muted,
    whiteSpace: "nowrap",
  };

  return (
    <table
      style={{
        width: "100%",
        fontSize: "12px",
        borderCollapse: "collapse",
        borderRadius: "var(--radius, 0)",
        overflow: "hidden",
        border: `1px solid ${t.border}`,
      }}
    >
      <thead>
        <tr>
          <th style={thStyle}>Time</th>
          <th style={thStyle}>Session</th>
          <th style={thStyle}>Week</th>
        </tr>
      </thead>
      <tbody>
        {history.slice(0, 20).map((entry, i) => {
          const session = entry.windows.find((w) =>
            w.label.toLowerCase().includes("session")
          );
          const week = entry.windows.find((w) =>
            w.label.toLowerCase().includes("all models")
          );
          const sessionPct = session?.usedPercent;
          const weekPct = week?.usedPercent;

          const rowStyle: CSSProperties = {
            background: i % 2 === 0 ? t.card : t.muted,
          };

          const cellStyle: CSSProperties = {
            padding: "6px 8px",
            borderBottom: `1px solid ${t.border}`,
            color: t.fg,
          };

          return (
            <tr key={i} style={rowStyle}>
              <td style={cellStyle}>{formatAge(entry.fetchedAt)}</td>
              <td style={cellStyle}>
                {sessionPct != null ? (
                  <UsagePill percent={sessionPct} />
                ) : (
                  <span style={{ color: t.mutedFg }}>—</span>
                )}
              </td>
              <td style={cellStyle}>
                {weekPct != null ? (
                  <UsagePill percent={weekPct} />
                ) : (
                  <span style={{ color: t.mutedFg }}>—</span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function UsagePill({ percent }: { percent: number }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        fontSize: "11px",
      }}
    >
      <span
        style={{
          display: "inline-block",
          width: "6px",
          height: "6px",
          borderRadius: "50%",
          background: barColor(percent),
          flexShrink: 0,
        }}
      />
      {percent}%
    </span>
  );
}

// Settings editing lives on the host's auto-generated config form now (see
// CHANGELOG) — this file no longer declares a custom settingsPage slot,
// since doing so suppressed that form entirely, including its secret-picker
// widget for claudeOAuthTokenRef. Status/account/source are already shown
// on the main page above.

// ---------------------------------------------------------------------------
// Tokens by agent
//
// This answers the one question the quota bars above cannot: when the weekly
// bar is red, who spent it. On a Claude subscription every run is recorded at
// zero cost, so the host's cost pages read $0 and this is the only honest
// unit — hence tokens everywhere here and no money column.
//
// Deliberately not here: a per-model split, a date picker, a chart, and a
// "top 3" line on the dashboard widget. Each is a second thing to read on a
// page whose job is "who is burning the quota", and the answer to that is the
// first row.
// ---------------------------------------------------------------------------

/** Trailing window the page reads. The issue asked for 7 days. */
const AGENT_USAGE_WINDOW_DAYS = 7;

function AgentUsageSection({
  result,
  loading,
}: {
  result: AgentUsageResult | null | undefined;
  loading: boolean;
}) {
  if (loading && !result) return <LoadingSkeleton bars={2} />;

  // A read failure must not render as an empty table: "no agent used anything"
  // and "could not read usage" look identical and mean opposite things.
  if (result?.error) {
    return (
      <div
        style={{
          padding: "14px 16px",
          fontSize: "12px",
          lineHeight: 1.5,
          color: t.mutedFg,
          border: `1px solid ${t.border}`,
          borderRadius: "var(--radius, 0)",
          background: t.muted,
        }}
      >
        {result.error}
      </div>
    );
  }

  const report = result?.report ?? null;
  if (!report || report.agents.length === 0) {
    return (
      <div
        style={{
          padding: "24px",
          textAlign: "center",
          color: t.mutedFg,
          fontSize: "13px",
          border: `1px dashed ${t.border}`,
          borderRadius: "var(--radius, 0)",
        }}
      >
        No agent token usage recorded in the last {AGENT_USAGE_WINDOW_DAYS} days.
        <br />
        <span style={{ fontSize: "12px" }}>
          Usage is recorded when a run ends, so a company whose agents have not run yet shows
          nothing here.
        </span>
      </div>
    );
  }

  return (
    <>
      <AgentUsageTable report={report} />
      <p
        style={{
          margin: "8px 0 0",
          fontSize: "11px",
          lineHeight: 1.5,
          color: t.mutedFg,
        }}
      >
        Recorded when a run ends, so work in flight is missing, and sub-agent tokens that Claude
        Code does not report back to Paperclip are not counted. Input includes cache-creation
        tokens — the provider reports them folded together, so they cannot be split back out.
      </p>
    </>
  );
}

function AgentUsageTable({ report }: { report: AgentUsageReport }) {
  const thStyle: CSSProperties = {
    textAlign: "left",
    padding: "6px 8px",
    fontSize: "11px",
    fontWeight: 600,
    color: t.mutedFg,
    borderBottom: `1px solid ${t.border}`,
    background: t.muted,
    whiteSpace: "nowrap",
  };
  const thNum: CSSProperties = { ...thStyle, textAlign: "right" };
  const cell: CSSProperties = {
    padding: "6px 8px",
    borderBottom: `1px solid ${t.border}`,
    color: t.fg,
  };
  const cellNum: CSSProperties = {
    ...cell,
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  };

  return (
    <table
      style={{
        width: "100%",
        fontSize: "12px",
        borderCollapse: "collapse",
        borderRadius: "var(--radius, 0)",
        overflow: "hidden",
        border: `1px solid ${t.border}`,
      }}
    >
      <thead>
        <tr>
          <th style={thStyle}>Agent</th>
          <th style={thNum}>Last 24h</th>
          <th style={thNum}>Last {report.windowDays}d</th>
          <th style={{ ...thStyle, width: "28%" }}>Share</th>
        </tr>
      </thead>
      <tbody>
        {report.agents.map((agent, i) => (
          <tr key={agent.agentId} style={{ background: i % 2 === 0 ? t.card : t.muted }}>
            <td style={cell}>
              <div style={{ fontWeight: 500 }}>{agent.agentName}</div>
              {/* The input / cache read / output split the issue asked for.
                  As its own columns this table would be seven wide; as one
                  muted line it stays scannable and loses nothing. */}
              <div style={{ fontSize: "11px", color: t.mutedFg, marginTop: "2px" }}>
                in {formatTokens(agent.window.inputTokens)} · cache read{" "}
                {formatTokens(agent.window.cacheReadTokens)} · out{" "}
                {formatTokens(agent.window.outputTokens)}
              </div>
            </td>
            <td style={cellNum}>{formatTokens(agent.today.totalTokens)}</td>
            <td style={cellNum}>{formatTokens(agent.window.totalTokens)}</td>
            <td style={cell}>
              <ShareBar percent={agent.windowSharePercent} />
            </td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr style={{ background: t.card }}>
          <td style={{ ...cell, borderBottom: "none", fontWeight: 600 }}>
            All agents
            <div style={{ fontSize: "11px", color: t.mutedFg, fontWeight: 400, marginTop: "2px" }}>
              {report.agents.length} agent{report.agents.length === 1 ? "" : "s"} ·{" "}
              {report.totals.window.runCount.toLocaleString()} recorded run
              {report.totals.window.runCount === 1 ? "" : "s"}
            </div>
          </td>
          <td style={{ ...cellNum, borderBottom: "none", fontWeight: 600 }}>
            {formatTokens(report.totals.today.totalTokens)}
          </td>
          <td style={{ ...cellNum, borderBottom: "none", fontWeight: 600 }}>
            {formatTokens(report.totals.window.totalTokens)}
          </td>
          <td style={{ ...cell, borderBottom: "none" }} />
        </tr>
      </tfoot>
    </table>
  );
}

/**
 * Share of the company window total.
 *
 * The bar is decoration for the number beside it, so it is hidden from the
 * accessibility tree rather than given a redundant label of its own.
 */
function ShareBar({ percent }: { percent: number }) {
  const width = Math.max(0, Math.min(100, percent));
  return (
    <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
      <span
        aria-hidden="true"
        style={{
          flex: 1,
          minWidth: "40px",
          height: "6px",
          background: t.muted,
          borderRadius: "999px",
          overflow: "hidden",
        }}
      >
        <span
          style={{
            display: "block",
            width: `${width}%`,
            height: "100%",
            background: t.fg,
            opacity: 0.55,
          }}
        />
      </span>
      <span
        style={{
          fontSize: "11px",
          color: t.mutedFg,
          fontVariantNumeric: "tabular-nums",
          minWidth: "38px",
          textAlign: "right",
        }}
      >
        {percent.toFixed(1)}%
      </span>
    </span>
  );
}
