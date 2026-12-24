// Tests for the poll path's choice between the OAuth usage API and the CLI probe.
//   GH #101 / LAC-10731 — `runPollAndStore` always fell back to
//     `fetchClaudeCliQuota` when the API call failed, with no way to turn that
//     off. On a self-hosted install where agents share a container with the
//     plugin worker, that spawns a full Claude Code process every poll for as
//     long as the API path keeps failing. The `claudeCliFallback` setting
//     (default `true`) turns the fallback off, and these tests pin that a
//     disabled fallback never reaches the probe.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STATE_KEYS } from "./constants.ts";
import type { QuotaWindow } from "./parsing.ts";
import plugin, { NO_TOKEN_WITHOUT_FALLBACK, runPollAndStore, type PollDeps } from "./worker.ts";

const WINDOWS: QuotaWindow[] = [
  { label: "Current session", usedPercent: 42, valueLabel: null, resetsAt: null, detail: null },
];

interface StubOptions {
  config?: Record<string, unknown>;
  token?: string | null;
  apiError?: Error;
  cliError?: Error;
}

function stub(options: StubOptions) {
  const calls = { api: 0, cli: 0 };
  const state = new Map<string, unknown>();
  const logs: { level: string; message: string }[] = [];

  const ctx = {
    config: { async get() { return options.config ?? {}; } },
    companies: { async list() { return [{ id: "company-1" }]; } },
    logger: {
      debug(message: string) { logs.push({ level: "debug", message }); },
      info(message: string) { logs.push({ level: "info", message }); },
      warn(message: string) { logs.push({ level: "warn", message }); },
      error(message: string) { logs.push({ level: "error", message }); },
    },
    state: {
      async get({ stateKey }: { stateKey: string }) { return state.get(stateKey) ?? null; },
      async set({ stateKey }: { stateKey: string }, value: unknown) { state.set(stateKey, value); },
    },
    metrics: { async write() {} },
    secrets: { async resolve() { throw new Error("not used"); } },
  };

  const deps: PollDeps = {
    async readAccount() { return "dev@example.com"; },
    async readToken() { return options.token === undefined ? "token-abc" : options.token; },
    async fetchApiUsage() {
      calls.api += 1;
      if (options.apiError) throw options.apiError;
      return WINDOWS;
    },
    async fetchCliUsage() {
      calls.cli += 1;
      if (options.cliError) throw options.cliError;
      return WINDOWS;
    },
  };

  // The fake carries only the slice of PluginContext the poll path touches.
  return { ctx: ctx as unknown as Parameters<typeof runPollAndStore>[0], deps, calls, state, logs };
}

describe("runPollAndStore — CLI fallback setting", () => {
  it("falls back to the CLI when the API fails and the setting is unset", async () => {
    const { ctx, deps, calls } = stub({ apiError: new Error("Anthropic usage API returned 429") });

    const snapshot = await runPollAndStore(ctx, deps);

    assert.equal(calls.api, 1);
    assert.equal(calls.cli, 1);
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.source, "claude-cli");
  });

  it("never calls the CLI probe on an API failure when the fallback is off", async () => {
    const { ctx, deps, calls } = stub({
      config: { claudeCliFallback: false },
      apiError: new Error("Anthropic usage API returned 429"),
    });

    const snapshot = await runPollAndStore(ctx, deps);

    assert.equal(calls.cli, 0);
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.error, "Anthropic usage API returned 429");
    // The failure is attributed to the path that produced it, so the widget and
    // the agent tool can tell an API failure from a CLI one.
    assert.equal(snapshot.source, "anthropic-oauth");
    assert.deepEqual(snapshot.windows, []);
  });

  it("never calls the CLI probe when there is no token and the fallback is off", async () => {
    const { ctx, deps, calls } = stub({ config: { claudeCliFallback: false }, token: null });

    const snapshot = await runPollAndStore(ctx, deps);

    assert.equal(calls.api, 0);
    assert.equal(calls.cli, 0);
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.error, NO_TOKEN_WITHOUT_FALLBACK);
  });

  it("keeps the last good history entry when a fallback-off poll fails", async () => {
    const { ctx, deps, state } = stub({
      config: { claudeCliFallback: false },
      apiError: new Error("Anthropic usage API returned 429"),
    });
    state.set(STATE_KEYS.history, [{ fetchedAt: "2026-12-01T00:00:00.000Z", windows: WINDOWS }]);

    await runPollAndStore(ctx, deps);

    assert.deepEqual(state.get(STATE_KEYS.history), [
      { fetchedAt: "2026-12-01T00:00:00.000Z", windows: WINDOWS },
    ]);
  });

  it("still uses the API when the fallback is off and the API works", async () => {
    const { ctx, deps, calls } = stub({ config: { claudeCliFallback: false } });

    const snapshot = await runPollAndStore(ctx, deps);

    assert.equal(calls.api, 1);
    assert.equal(calls.cli, 0);
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.source, "anthropic-oauth");
    assert.deepEqual(snapshot.windows, WINDOWS);
  });

  it("clears a reported failure when claude is no longer an enabled provider", async () => {
    const failing = stub({
      config: { claudeCliFallback: false },
      apiError: new Error("Anthropic usage API returned 429"),
    });
    await runPollAndStore(failing.ctx, failing.deps);
    assert.equal((await lastPollHealth()).status, "degraded");

    const disabled = stub({ config: { providers: [] } });
    await runPollAndStore(disabled.ctx, disabled.deps);

    // Turning the provider off is a config choice, not a live fault.
    assert.equal((await lastPollHealth()).status, "ok");
  });

  it("reports a failed poll on the health panel and clears it on the next success", async () => {
    const failing = stub({
      config: { claudeCliFallback: false },
      apiError: new Error("Anthropic usage API returned 429"),
    });
    await runPollAndStore(failing.ctx, failing.deps);

    const degraded = await lastPollHealth();
    assert.equal(degraded.status, "degraded");
    assert.match(degraded.message ?? "", /429/);

    const working = stub({ config: { claudeCliFallback: false } });
    await runPollAndStore(working.ctx, working.deps);

    const ok = await lastPollHealth();
    assert.equal(ok.status, "ok");
  });
});

async function lastPollHealth() {
  const health = await plugin.definition.onHealth?.();
  assert.ok(health, "plugin exposes onHealth");
  return health;
}
