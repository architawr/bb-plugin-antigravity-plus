BB's built-in Antigravity ACP handles basic chat, then drops the workflow you rely on in daily BB work. You fly blind without quota meters or quota-limit retries. Instructions stop refreshing after reloads. Auto mode, `/plan`, question cards, and thread forking are missing. Running `/swarm` prints a dead `alt+s` terminal hint.

Antigravity Provider + closes those gaps on your existing `agy` login, with no extra API keys. It installs side by side under `antigravity-plus` without touching existing threads, lets you hide or re-enable BB's built-in Antigravity provider in one click from Plugin Settings, and never reads your credentials or keychain.

## What changes for you

- **Stop flying blind on quotas.** See 5h above 7d quotas in BB's Usage dashboard, and let Provider Retry resume turns after a quota reset or transient 5xx outage instead of stopping quietly.
- **Keep long threads and account switches intact.** Refresh BB instructions and skills on every resume and fork, fork threads at the tip (`session/fork` on `agy 1.5.23+`), and auto-reload active workers after `agy acp --login` switches (`bb antigravity-plus reload-auth` works manually).
- **Use BB's full workflow controls.** Unlock native **Auto** (`agy 1.5.4+`), `/plan`, `ask_question` cards (`agy 1.5.18+`), `max` reasoning, verified `/compact` plus auto-compaction cards, installed `agy` plugin skills in `/`, and flat completed turns.
- **Watch `/swarm` live in BB.** Inspect the plan, worker roster, and board posts in a **Swarm** side-panel tab and composer pill on local and remote hosts.
- **Trust what commands are doing.** Read plain-English command summaries, **Outside of sandbox** badges, optional sandbox-only approval, background banners, and built-in **Install** or **Update** (`agy update`).

## Permissions, requirements, and limits

**Accept edits** asks on non-edit requests by default. **Auto** escalates edge cases and falls back to Accept edits if unavailable. **Full access** approves all requests. `/plan` is guidance only. New threads inherit your CLI sandbox unless toggled on. See the [Antigravity sandbox docs](https://antigravity.google/docs/sandbox/?tab=cli).

Requires BB 0.50+, Node.js 22+, signed-in `agy` 1.5.0+, and a Google Antigravity account on macOS, Linux, or Windows. Forks at the latest message only. Mid-thread rewind, message editing, service tiers, and archive or rename sync are unavailable.
