# Usage

The usage extension owns subscription-usage polling for Claude and Codex / ChatGPT OAuth accounts. It publishes `usage:snapshot` events for other extensions and provides the `/usage` command.

For virtual models, polling follows the most recent successful physical
assistant response on the active session branch. Until that session has a
successful response, it falls back to the selected model. Model selections,
successful responses, branch navigation, and session switches update the usage
provider without treating failed or aborted requests as physical routes.
Ordinary physical model selections switch the subscription provider immediately;
an older response does not override the user's current selection.

## One poller per provider

Any number of pi processes share one poller per subscription provider. The
process that needs a provider and holds its lease (`lease.json`, renewed each
minute) fetches usage; every other process watches the shared cache and
republishes it. The lease is released when the holder switches provider or
shuts down, and taken over when the holder exits or stops renewing it for
2.5 minutes. A holder without usable OAuth credentials releases it.

Files live under `<agentDir>/cache/usage-status/<provider>/`, where `agentDir`
is pi's agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`), so each
auth source keeps its own cache. Other local tools can read `cache.json`
without polling:

```json
{ "fetchedAt": 1760000000000, "snapshot": { "provider": "openai", "windows": [{ "label": "5h", "usedPercent": 12, "resetsAt": "2025-10-09T12:00:00.000Z" }] } }
```

`fetchedAt` is the epoch ms of the provider response. A cache that stops
updating means no pi process currently uses that provider.

## Commands

`/usage` or `/usage status` shows provider usage, the current poller, and reset times.

Usage polling reads OAuth credentials through pi's credential store, which refreshes expired tokens, then falls back to Claude Code's keychain entry or Codex CLI credentials. It calls the provider usage endpoints, does not use API keys, and the undocumented Codex endpoint may change or become unavailable.

## Claude subscription limits

When the selected model uses Anthropic OAuth, Pi holds the next chat request
if the latest usage snapshot reports 100% or more on either the 5h or weekly
window. The pending request continues at reset or when polling reports room
again. Press Esc to cancel the wait. Requests already sent are not interrupted.

Standalone subagents use the same rule and read the shared usage cache.
Use `subagent` with `action: "stop"` to cancel a worker's wait. The worker's
active work timeout still applies.

This guard does not apply to API keys, routed models, or Codex. With no usage
snapshot, Pi proceeds normally. Hosts that set `PILOT_SUBSCRIPTION_POLICY`
keep control of their own pauses.
