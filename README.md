<div align="center">
  <a href="https://github.com/lacymorrow/paperclip-plugin-agent-usage">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/lacymorrow/paperclip-plugin-agent-usage/main/.github/assets/logo-horizontal-dark.svg">
      <img src="https://raw.githubusercontent.com/lacymorrow/paperclip-plugin-agent-usage/main/.github/assets/logo-horizontal.svg" alt="paperclip-plugin-agent-usage" width="480">
    </picture>
  </a>

  <p><strong>Track AI provider usage quotas in <a href="https://docs.paperclip.ing">Paperclip</a></strong> ➔ dashboard widget, usage page, and agent tools.</p>

  <p>
    <a href="https://www.npmjs.com/package/paperclip-plugin-agent-usage"><img alt="npm version" src="https://img.shields.io/npm/v/paperclip-plugin-agent-usage?style=flat"></a>
    <a href="https://www.npmjs.com/package/paperclip-plugin-agent-usage"><img alt="npm downloads" src="https://img.shields.io/npm/dm/paperclip-plugin-agent-usage?style=flat"></a>
    <a href="https://github.com/lacymorrow/paperclip-plugin-agent-usage/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/lacymorrow/paperclip-plugin-agent-usage/ci.yml?style=flat&label=CI"></a>
    <a href="./LICENSE"><img alt="License" src="https://img.shields.io/npm/l/paperclip-plugin-agent-usage?style=flat"></a>
    <a href="https://docs.paperclip.ing"><img alt="Paperclip" src="https://img.shields.io/badge/Paperclip-plugin-db2777?style=flat"></a>
  </p>

  <img src="screenshots/dashboard-widget.png" alt="Dashboard widget showing Claude usage bars" width="700">
</div>

---

A [Paperclip](https://docs.paperclip.ing) plugin that tracks AI provider usage quotas and exposes real-time data to your agents and the dashboard. Agents can check remaining capacity *before* committing to an expensive call.

## Features

- **Dashboard widget** — current Claude usage (session, weekly, per-model) with color-coded bars
- **Full usage page** — detailed view with usage history
- **Tokens by agent** — which agents spent the quota, from Paperclip's own recorded run usage
- **Agent tools** — `get-usage`, `get-usage-summary` and `get-agent-usage` so agents can self-throttle
- **Scheduled polling** — fetches usage every 15 minutes (configurable)
- **Auto-detection** — reads Claude OAuth tokens from `~/.claude` or the macOS Keychain
- **Reset times** — see when each quota window rolls over

## Supported providers

| Provider | Method |
|---|---|
| **Claude** (Anthropic) | OAuth usage API · CLI fallback |

More providers planned. Adding one? See [CONTRIBUTING](.github/CONTRIBUTING.md).

## Install

Install through your Paperclip instance's Plugin Manager UI, or via the REST API:

```http
# From npm
POST /api/plugins/install
Content-Type: application/json

{ "packageName": "paperclip-plugin-agent-usage" }
```

```http
# From a local path (development)
POST /api/plugins/install
Content-Type: application/json

{ "packageName": "/path/to/paperclip-plugin-agent-usage", "isLocalPath": true }
```

### Installing from a git ref

If you install from a git ref (for example `github:lacymorrow/paperclip-plugin-agent-usage`) instead of the npm registry, the package builds itself through its `prepare` script (`npm run build`). npm 11.20 and later warn that this script isn't covered by `allowScripts`:

```
npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:
npm warn install-scripts   paperclip-plugin-agent-usage@0.1.5 (prepare: npm run build)
```

The build still runs, so the install works. To silence the warning, approve the script after the first install:

```bash
npm install github:lacymorrow/paperclip-plugin-agent-usage
npm install-scripts approve --no-allow-scripts-pin paperclip-plugin-agent-usage
```

Two things to know. `approve` only matches a package that is already installed, so running it on a fresh project exits with `ENOMATCH`. And `--no-allow-scripts-pin` matters if you track a branch: without it npm records the approval against the exact commit it installed, and the warning returns the next time that branch moves.

Installs from the npm registry ship a prebuilt `dist/` and aren't affected.

## Screenshots

### Detailed usage page

Per-model quota bars, reset times, and historical usage.

![Usage page](screenshots/agent-usage-page-loaded.png)

### Color-coded bars

Bars shift green → purple → red as usage approaches limits, so you spot trouble at a glance.

![Color-coded quota bars](screenshots/usage-colors.png)

### Plugin settings

Configuration lives on Paperclip's own generated settings form (Instance Settings → Plugins → Agent Usage Tracker), including a secret picker for the Claude OAuth token — this plugin doesn't ship a custom settings page, so that form is never hidden. Connection status (provider, account, token source) is shown on the main **Agent Usage** page and the dashboard widget instead.

## Configuration

| Field | Description | Default |
|---|---|---|
| `pollIntervalMinutes` | How often to refresh usage data | `15` |
| `providers` | Which providers to track | `["claude"]` |
| `claudeOAuthTokenRef` | A Claude Code OAuth token (`claude setup-token`), stored as a Paperclip secret. Checked first. | *(unset)* |
| `claudeCliFallback` | Run the Claude CLI (`claude /usage`) when the usage API call fails | `true` |

OAuth credentials are auto-detected in this order: the `claudeOAuthTokenRef`
secret, the `CLAUDE_CODE_OAUTH_TOKEN` environment variable, then your local
Claude install (`~/.claude` or macOS Keychain). Token lifecycle is managed by
Paperclip.

**If Paperclip runs the plugin worker in its own sandboxed process** (the
default when Paperclip itself manages the plugin, not just a bare Node
process) — the host does not pass its own environment through to plugin
workers, by design, so `CLAUDE_CODE_OAUTH_TOKEN` being set on the Paperclip
host/container itself is invisible to the plugin no matter how it's
configured there. Set `claudeOAuthTokenRef` in this plugin's settings
instead — it uses Paperclip's own secret store, resolved by the host at
call time, and is the only mechanism that reaches the worker process under
that sandboxing model. Generate a token with `claude setup-token`, then
select it in the secret picker for this field. Use the picker: pasted text is not resolved (the host refuses a bare string), and the plugin reports it in its health panel and rejects it when you save, rather than silently falling back.

### Turning off the CLI fallback

By default a failed usage API call falls back to the CLI probe: the plugin runs
`claude /usage` under `script` and reads the quota off the terminal output. On
an install where the plugin worker shares a container with agent runs, that is
often more than you want from a usage widget. It starts a full Claude Code
process on every poll for as long as the API path keeps failing, under whatever
Claude login the worker can see.

Set `claudeCliFallback` to `false` and the plugin stays on the API path. A
failed poll then produces `ok: false` with the API error (and `source:
"anthropic-oauth"`, so you can tell which path failed), shown on the widget and
reported as `degraded` on the health panel. The last good history entry is kept.
Pair it with `claudeOAuthTokenRef`: with the fallback off and no token
configured, there is no source left and every poll reports that.

## Agent tools

### `get-usage`

Returns raw quota data (JSON) for a provider. Use this when an agent needs to decide whether to proceed with an expensive operation — call it first, branch on the result.

### `get-usage-summary`

Returns a human-readable summary of remaining capacity across all configured providers, including reset times. Good for narrative responses ("you have 47% of your weekly quota left, resetting in 2 days").

### `get-agent-usage`

Returns token usage per agent, ranked, with each agent's share of the company total. For a manager agent deciding who to hand expensive work to. Takes `windowDays` (default 7, capped at 90) and `limit` (how many agents to name in the text; the full ranking is always in the structured result).

## Tokens by agent

The quota bars answer "how much of the account is gone". This section answers "who spent it".

It exists because cost-based views cannot answer that on a subscription. Paperclip records every run on a Claude subscription with its token counts but prices it at zero (`billingType: subscription_included`), so cost pages show $0 and budgets — which are denominated in cents — never trigger. Tokens are the only honest unit for that case, so this reports tokens and no money.

The data is Paperclip's own: the plugin reads the host core tables `cost_events` and `agents` through `ctx.db.query`, scoped to the company the host authorized for the viewer. It sends nothing anywhere and stores nothing of its own.

### What it cannot tell you

- **Work in flight is missing.** A run's usage is recorded when the run ends, so an agent mid-run shows its previous total.
- **Sub-agent tokens are missing** where Claude Code does not report them back to Paperclip.
- **Input includes cache-creation tokens.** The Claude adapter folds "cache write" into `input_tokens` before Paperclip stores it, and subscription rows carry no raw usage JSON, so no separate cache-write figure survives anywhere. The table shows input (including cache writes), cache read, and output — three columns, not four.
- **Tokens are not cost.** Cache reads are cheaper per token than fresh input, so an agent's share of tokens is not its share of the bill. On a flat subscription there is no bill to apportion, which is the point.

### Capabilities and upgrading

This section needs `costs.read`, `agents.read` and `database.namespace.read`, plus the manifest's `database` block that whitelists the two core tables. The `migrations/` directory it points at is intentionally empty — the plugin stores nothing; the block exists only because the host provisions the namespace that `ctx.db.query` requires from it.

Upgrading from a version before this feature adds capabilities, so the host may ask the operator to re-consent. Until the namespace is active the section shows a short message saying so rather than an empty table, because "no agent used anything" and "could not read usage" mean opposite things.

## Development

```bash
npm install
npm run dev          # esbuild watch
npm run build        # bundle to dist/
npm run typecheck
```

Cloning the repo and running `npm install` also runs `prepare` (the build). See [Installing from a git ref](#installing-from-a-git-ref) if npm 11.20+ warns about `allowScripts`.

Releases are managed by [shipx](https://github.com/lacymorrow/shipx):

```bash
npm run release           # interactive
npm run release:beta      # pre-release with --tag beta
```

## Related

- [Paperclip](https://docs.paperclip.ing) — the AI agent platform this plugin extends.
- Other projects by the author: [shipx](https://github.com/lacymorrow/shipx).

## License

[MIT](./LICENSE) © [Lacy Morrow](https://lacymorrow.com)

<div align="center">
  <sub>If this saved your agent some quota, consider <a href="https://github.com/sponsors/lacymorrow">sponsoring on GitHub</a>, <a href="https://patreon.com/lacymorrow">supporting on Patreon</a>, or <a href="https://buymeacoffee.com/lm">buying a coffee</a>.</sub>
</div>
