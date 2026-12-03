BB's built-in Antigravity ACP provider gives you basic chat, manual `/compact`, and `low` through `xhigh` reasoning, without quota meters, Auto mode, `/plan`, question cards, thread forking, `/swarm` visibility, or account-switch reloads. Antigravity Provider + uses your existing `agy` login (no extra API keys) and turns it into a full native BB provider.

## What you get

- **Quota tracking and retries.** Shows 5-hour quotas above 7-day quotas in BB's Usage dashboard. Quota exhaustion fails as a rate limit so BB's Provider Retry continues after the reported reset when within `maximumWait`.
- **Reload-safe instructions and account switching.** Sends BB instructions directly on `session/new` and refreshes current instructions and skills on resume and fork. Detects `agy acp --login` switches via non-secret auth metadata to reload active workers and quotas on the next turn without losing history (`bb antigravity-plus reload-auth` stays available manually).
- **Native workflow controls.** Adds **Auto** mode (`agy 1.5.4+`), `/plan`, native `ask_question` cards (`agy 1.5.18+`), `max` reasoning, tip forking, verified `/compact` plus auto-compaction cards, workspace `.mcp.json` servers, flat completed turns, and a quiet persistent sidebar error icon.
- **Live `/swarm` board.** Opens a **Swarm** side-panel tab and composer status pill to inspect the plan, worker roster, and posts on local and remote hosts.
- **Readable cards and CLI management.** Adds command summaries, **Outside of sandbox** badges, sandbox-only auto-approval, live background task banners across restarts, personal and ancestor workspace skills, and built-in **Install** / **Update** (`agy update`) and sign-in checks (`agy acp --login`).

## Permissions and safety

**Accept edits** applies workspace edits and asks on other requests by default (configurable in plugin settings). **Auto** lets Antigravity review calls and escalate edge cases; if unavailable, BB warns once and falls back to Accept edits. **Full access** auto-approves every request. `/plan` overrides Auto as guidance, not read-only enforcement. New threads inherit your CLI sandbox unless you enable the sandbox toggle. See the [Antigravity sandbox docs](https://antigravity.google/docs/sandbox/?tab=cli).

## Requirements

Requires BB 0.50+, Node.js 22+, Antigravity CLI 1.5.0+ (`1.5.4+` Auto, `1.5.14+` `/compact`, `1.5.18+` `ask_question`) signed in on the target host, and a Google Antigravity account. Verified on macOS, Linux, and Windows.

## Limits

Installs side by side under `antigravity-plus` without touching existing threads. Forks at the latest message only. Mid-thread rewind, message editing, service tiers, and archive or rename sync are unavailable.
