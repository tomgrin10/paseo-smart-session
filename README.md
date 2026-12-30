<img src="https://raw.githubusercontent.com/tomgrin10/paseo-smart-session/main/assets/icon.png" width="80" height="80" alt="Smart Session icon">

# Smart Session

[![npm version](https://img.shields.io/npm/v/paseo-smart-session?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-smart-session)
[![npm downloads](https://img.shields.io/npm/dm/paseo-smart-session?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-smart-session)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.14.0-8A63D2?style=for-the-badge)](https://paseo.sh/plugins/tomgrin10/smart-session)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-smart-session?style=for-the-badge&color=2563eb)](LICENSE)

Know when your plan runs out, and let agents manage their own long-running work. Smart Session records your Claude plan usage and turns it into a forecast ("Session runs out around 5:40 PM"), shows how full each session's context is, lets an agent save its task state and compact itself at a safe point, and pauses work at the session limit to continue it after the reset.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/smart-session-hero-light.png">
  <img alt="The Smart Session screen: the headline Session runs out around 8:55 PM, 44m before the 9:39 PM reset. Below it the session window at 77% with a chart of this window's usage and the projection crossing 100% before the reset, the earlier session windows of the last 14 days, the week and the Opus week, then each session's context with its compact line" src="docs/media/smart-session-hero.png">
</picture>

Screenshots use synthetic usage history and sessions.

## Install

```sh
paseo plugin install npm:paseo-smart-session
```

Or press Install on its [plugin page](https://paseo.sh/plugins/tomgrin10/smart-session).

On first load it registers its Claude Code hooks, touching only entries that point at its own scripts. Its agent tools are attached when an interactive session opens: on Paseo 0.15+ they are served through the agent's own Paseo MCP (`smart_checkpoint`, `smart_request_compaction`, …) with no process per agent, and on 0.14 each session gets its own `mcp.mjs` stdio server. Nothing is registered globally; an older version's global `smart-session` entry is removed on load, with a backup beside the file.

## Use

**Smart Session** in the sidebar opens the overview. Its headline says when the session window runs out at the current pace, or that it lasts until the reset. While sessions are paused at the limit it leads with them instead ("2 sessions resume at 5:58 PM"), and lists them first with their actions.

- **Plan limits.** Each window (the 5-hour session, the week, per-model weekly caps) shows how much is used, when it resets, and where it lands at the current pace: a faint extension of the meter, and a tick where an even pace would be. The session window adds a chart of its recorded usage and the projection to the reset, plus every session window of the last 14 days, so you can see how often you hit the limit.
- **Session context.** Every open session with its share of the context window, the line where Smart Compact asks it to compact, how fast it is filling, and whether it is enrolled. Press a row to open the session.
- **Smart Compact and Pause at the limit.** One switch each, what they will do next, and the sessions you changed from your default.
- **Tokens, last 30 days.** Billable tokens, the cache hit rate and the subagent share, per day, by hour of the week, by workspace and by model, reconstructed from Claude Code's transcripts.

Each session has one pill above its message box: a ring of its context, with a tick at each of its two compact lines. Press it to see the detail, when it last saved its task state and compacted, and to switch Smart Compact and Pause at the limit for that session. When the session is paused at the limit the same pill turns amber and says when it resumes, and it stays up even if you hide the pill.

![Pressing the context ring above the message box, then following it to the Smart Session screen and sweeping the window chart: recorded usage up to now, the projection at this pace, and the stretch after it runs out](docs/media/smart-session-flow.gif)

![Two popovers of the one pill. Left: 13% of a 1M context, task state and last compaction, the subscription the session runs on (CLI login, 5h 76%, week 46%: runs out around 2:14 AM, then ZeroSub moves it to Account 3), then the Smart Compact and Pause at the limit (Session Guard) switches for this session. Right: the same pill while paused, reading Resumes 6:27 AM, with Resume now, Dismiss pause and a link to all paused sessions](docs/media/smart-session-pill.png)

Agents get these tools:

| Tool | What it does |
| --- | --- |
| `context_status` | Current context usage, fill rate and thresholds |
| `checkpoint` | Save durable task state for this session |
| `request_compaction` | Queue `/compact`, and choose whether and how to continue afterwards |
| `defer_compaction` | Put off a compaction and record why |
| `budget_status` | Plan usage, burn rate and reset times, and whether this session pauses at the limit |

The usual flow is `context_status → checkpoint → request_compaction`, then stop or re-read the state and continue. Saved state holds the goal, current step, decisions made and approaches that failed, so a resumed agent neither redoes work nor asks how to continue. The file stays small enough to read whole: an agent can add each step as a dated entry (only the newest five stay; older ones move to a sibling `.archive.md`), retire a decision a newer one replaced, and keep the exact commands it relies on in a Commands section, by name, replaced in place. After a compaction the agent is shown the file's head (goal, commands and the newest three steps, at most 8 KB) instead of being asked to re-read it, and is warned when the file has grown past 30 KB. In the chat each call is one line ("Saved task state · Cap retries at five", "Asked to compact · …"), and the messages Smart Session sends show as small cards with the full text one press away.

![A chat after a compaction: the agent's own compaction request and the continuation as cards, a context manually compacted divider, and one-line rows for Checked plan usage and Put off compacting](docs/media/smart-session-chat.png)

## How Smart Compact works

As a session fills, hooks send context notices. Each window size has two lines. Past the first (the end-of-turn line), the agent is asked at the end of its turn whether it wants to compact. Past the second (the mid-turn line), it is asked straight away, to finish only the step it is on, checkpoint, request the compaction and end its turn so the compaction can land. The agent can compact, defer with a reason, or keep working. A request is delivered only when the agent is idle and its state file is current; `request_compaction` refuses a missing or stale one.

Smart Compact replaces Claude Code's own auto-compact in the sessions it manages: an enrolled Claude session opens with Claude Code's auto-compact off, so it is never compacted mechanically, without the agent's say. A session that keeps going past a third line, the last-resort line (55% of a large window, and never above the **Hard limit**, 90% unless you change it), is compacted by Smart Session itself when its turn ends, with its state file attached and a continuation after, even if the agent deferred. Past the hard limit an agent still in its turn is told to end it. One session can have its own lines: **Change** in the pill's pop-up, 60% for instance, and the mid-turn and last-resort lines move along; agents can do it with `context_status` when you ask. A conversation that fills up anyway ("Prompt is too long"), Claude or Codex, is compacted right away, and the messages it refused are sent again, once each and in order; if that fails, you are told. A queued compaction survives a restart: it waits for the session to come back instead of being dropped. Sessions Smart Compact doesn't manage keep Claude Code's auto-compact; a change of enrolment applies when the session next opens.

A summary is lossy: an item that lives only in its pending list (something waiting on you, a "later" idea) fades after a few compactions. So when an agent asks to compact again, the reply lists the pending items of its last summary that its state file and its Follow-up tasks (when Follow-up is installed) don't mention, each one once, and the agent records or drops them before its turn ends. The compaction still goes out as asked.

With [Follow-up](https://github.com/tomgrin10/paseo-follow-up) installed, the agent's first turn after a compaction also lists the open Follow-up tasks it owns, so work recorded there outlives the summary, and a compaction request's reply names your requests that have no task yet. Set `compactionTasks: false` in `settings.json` to turn both off.

**Compact before the prompt cache expires** (off by default) is the one compaction the agent doesn't ask for: you turn it on. Anthropic's prompt cache keeps a session's context for 5 minutes (or 1 hour) after its last request; a message after that writes the whole context into the cache again. With the setting on, an enrolled Claude session that has sat idle since its last turn, is at least the minimum size (100k tokens by default) and saved its task state within the usual freshness window of that turn is compacted once, in the last minute before its cache expires. The compaction reads the context while it is still cached, and your next message re-reads only the summary. Nothing is sent after it. It never touches a running session, one held by Pause at the limit, one waiting on background tasks, or one with a compaction already queued; if a message reaches the session while it compacts, it isn't retried. The cache lifetime is read from each session's last turn (5 minutes until it is known), or set by hand. A message that arrives after the cache already expired is not compacted first.

After compaction, the agent chooses to stop (`continue_after_compaction: false`), continue with the default prompt to re-read its state, or continue with its own `continue_message`. A `/compact` typed by a person never gets a plugin continuation.

The forecast uses the last half hour for the session window and the window's own average for a week, so a burst of work doesn't read as "the week runs out tonight".

## Every ZeroSub subscription

With [ZeroSub](https://github.com/kapybara-org/zerosub) running several Claude or Codex subscriptions, the question becomes how long all of them last, which one is next, and whether the work makes it to a reset. ZeroSub manages the accounts; Smart Session adds the time.

- **The pool, as a time.** The overview leads with "Claude · 3 subscriptions last until about 9:40 PM", or "Both Claude subscriptions are at the limit · first one back at 5:58 PM". The forecast runs each account's own pace forward and moves work the way ZeroSub does, to the account with the most room, through each account's resets.
- **A runway.** One lane per account across the next 12 hours: in use, room, at the limit. Reading down a column says who carries the work then.
- **One row per account.** The name you gave it in ZeroSub (else "CLI login" or "Account 2", never the email), the 5-hour and weekly windows with their resets, the sessions on it, when it runs out, and how old its reading is. Codex credits show when ZeroSub reports them.
- **How your accounts were used.** Over the last 14 days, per account: how much of each week it used, the time sessions waited, hours at a limit while another account had room, and Extra usage. A replay of the same work on one account fewer or more, ranked the way ZeroSub 1.31 places new agents, says whether to add or drop one. `accounts_report` gives agents the same report.
- **Everywhere else.** The sidebar row summarises the pool, amber or red only when the pool is in trouble. The pill's popover says which subscription the session runs on and what happens at its limit. `budget_status` tells agents the pooled runway and which account is next.

Smart Session keeps each account's readings in its own history (by ZeroSub's account id, never the email), so every account has a pace. ZeroSub's files are only read. A reading older than half an hour says so and adds no pace. Without ZeroSub, nothing changes.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/smart-session-subscriptions-light.png">
  <img alt="The Smart Session overview with ZeroSub: the headline Claude · 3 subscriptions last past Sat 1:05 AM, Account 3 takes over at 2:12 AM, then Personal at 10:03 AM. A runway with one lane per Claude account showing when each is in use, has room or is at the limit, a row per account with its 5-hour and weekly windows, reset times and when it runs out, and a Codex card with credits" src="docs/media/smart-session-subscriptions.png">
</picture>

## In Paseo's own usage card (Paseo 0.16+)

On Paseo 0.16 or newer, Smart Session is also one of Paseo's usage sources, named **Smart Session**. Its cards show in the context window details (the composer's context meter), in the Usage screen and in the sidebar usage summary. On older Paseo nothing changes.

- **The session's own account first,** with each window's forecast: Paseo shows "runs out in 1h 40m" where the reset line was, and the bar turns amber or red only when the pace says the window runs out before it resets. Session, Weekly and every Weekly · model window that the account reports.
- **Every other ZeroSub Claude account** as its own card: at the limit (and when it is back), set aside, next to take over, and how old its reading is when that is over half an hour.
- **The pool** on the session's card, naming the limit that runs out: "All 3 accounts · Session runs out in 6h 20m" is every account's 5-hour window, at the pace of the last half hour. Where a window runs out before it resets, its reset gets its own row ("Session resets · in 2h 10m").
- **Never older than Paseo's own card.** For each login, Smart Session's card takes the numbers Paseo's own Claude card already has for it (from the daemon's cache, never an extra fetch), so a ZeroSub reading that lags behind never shows. It takes the plan tier ("Team 5x") and the Extra usage row too.
- **Paseo's own Claude card steps aside** on web and desktop, in the composer's popover, the Usage screen and a host's settings, while Smart Session's card for the same login shows the same numbers beside it. The logins are matched by a hash of the email, so the email is never copied out of ZeroSub's files. Nothing flickers: Paseo's card is held back from its first frame for up to 1.5 seconds while Smart Session's arrives, then hidden for good or shown. When the numbers differ, the reading is stale, our card doesn't arrive, or the logins can't be matched, Paseo's card stays. Turn this off under **Display → Replace Paseo's Claude usage card**. Phones show both cards.

Paseo's card shows one thing Smart Session's card won't: the login email. Smart Session's card names the account as ZeroSub does ("CLI login", "Account 2" or the name you gave it). When Paseo has no reading for a login, the plan tier and Extra usage come from ZeroSub alone, which may not record them.

**Sidebar summary, once:** Paseo pins windows per source. To have the sidebar summary show Smart Session's windows instead of Paseo's, open **Usage**, unpin Claude's Session and Weekly, and pin Smart Session's. The choice is remembered.

## Artifacts on your main account

An artifact belongs to the Claude account of the session that publishes it. Under ZeroSub an agent may run on a seat account, and then you can't open, share or edit the pages it publishes. Smart Session hands those publishes to your main account, so agents don't have to know about it:

- **A hook on the Artifact tool.** When a session on another Claude account publishes a page, a short-lived helper agent (Haiku, in the background) on your main account publishes the same file instead. The agent gets the link back in place of its own publish, with a note that it's done and not to retry. It takes 10 to 30 seconds. The helper is archived as soon as it answers, also when it fails or times out, and only one runs at a time.
- **Updates follow.** Republishing the same file, or publishing to a url made this way, goes back to the main account and updates that page. A page the session published on its own account before keeps its owner: only that account can update it, so those calls pass through untouched. Reading a page goes to whichever account owns it.
- **You see what your main account sees.** Opening, pinning and unpinning a page, listing artifacts and quickstart run on your main account, so any link the agent shares or opens is one you can open. A page your main account can't see is never opened, updated or written to on the seat: the agent is told it's not yours and to publish the file again, which makes a copy on your main account. Reading such a page still works. Deleting stays with the session, since it needs your confirmation.
- **What stays with the helper.** Comments on such a page go to your main account, not to the agent that asked for it: the helper that published it, and its comment watch, are gone once it answers.
- **For agents too.** `publish_as` publishes a file as the main account (or another account) explicitly, and `publish_as_settings` reads or changes the setting.

- **When the main account is out of usage.** By default nothing is published and the agent is told why, with the fix, before any helper starts. Turn on **Use the main account's Extra usage when it's out** to publish on its Extra usage instead (billed to that account; needs ZeroSub 1.5.1-pace.12 or later). It stops when Extra usage is off or used up, again with the reason.

Without ZeroSub, with one Claude account, or for a session already on the main account, nothing changes. If ZeroSub's registry can't be read, the publish goes out on the session's own account and the agent is told so. Each run is logged (who asked, the helper, how long, the outcome) to `publish-as/runs-YYYY-MM.jsonl`.

## Pause at the limit (Session Guard)

When the provider's session window is spent, Smart Session pauses running sessions instead of letting them fail, and continues the same conversations once the window resets, even with the app closed. It is **off by default**: turn it on from the overview or in settings.

On Linux, Claude and Codex sessions pause in place together with their native subagents; elsewhere the turn is interrupted and one continuation is sent after the reset. A paused session's pill, its chat and its workspace say so: the chat gets a card with the time it resumes, **Resume now** and **Release**, which folds into one line once the pause ends. For Claude, a reset is confirmed from whichever is fresher, Paseo's cached usage or Smart Session's own recorder.

![A pause card in the chat with the time it resumes, Resume now and Dismiss pause, and the Smart Session screen leading with 2 sessions resume at 6:27 AM above the list of paused sessions](docs/media/smart-session-guard.png)

With ZeroSub, a held session moves to an account with room. If its background jobs hold the move back, it waits up to 10 minutes for them to end (or for its own reset, when that comes sooner), then the jobs are stopped and it moves. The agent is told which jobs to start again. Its workspace label and row say why it's still held, and **Move now** does it at once ([details](docs/session-guard.md#with-zerosub)).

With [Follow-up](https://github.com/tomgrin10/paseo-follow-up) installed, a paused session that needs a look shows in its Needs you, and the Check session badge, pill and red held count leave it to that row ([details](docs/session-guard.md#with-follow-up)). Without Follow-up nothing changes.

A session doesn't sit idle when its work was cut off: a background job that ends without its result reaching the agent (timed out, killed, lost in a restart or a move) wakes the agent once with a short note, a ZeroSub move that cut off a turn or its jobs is followed by one note to check and continue, and an idle session whose background agents a daemon restart stopped is continued once ([details](docs/session-guard.md#background-work-stopped-by-a-daemon-restart)). `wakeOnSilentJobs` and `wakeAfterMoves` in `settings.json` turn the first two off.

See the [guide](docs/session-guard.md) for timing and limits.

On a phone, the pill opens as a sheet and every screen fits one column.

![Smart Session at phone width: the overview with every subscription and its runway, the pill's sheet while paused, and the settings screen with Pause at the limit (Session Guard)](docs/media/smart-session-mobile.png)

## Shorter chat history for long-running agents

A Claude agent's chat loads its whole transcript, so an agent that has run for weeks opens slower after every compaction and scrolls back through history Claude itself no longer reads. **Move old history aside** (**off by default**) fixes that for Claude agents past 50 MB or 10 compactions:

- **What moves.** Everything before the agent's last compaction. Claude only reads what comes after it, so the agent keeps its id, its session and everything it currently knows.
- **A full copy first.** Before the transcript changes, a full copy goes to Smart Session's data folder (`~/.paseo/plugin-data/smart-session/history-shed/backups/`) and is checked byte for byte. Smart Session never deletes a copy, even one it ended up not needing, so those transcripts take about twice the disk. Remove a copy yourself once you're sure. An agent with two unused copies isn't copied again until you remove one.
- **When.** The copy is made while the agent is closed. The change happens the next time the agent loads or its chat opens, and only if nothing has the transcript open and nothing changed since. Anything written to the transcript while it changes is kept: if the old file was written to after the last check, it's put back as it was, with anything written meanwhile after it. If that undo is stopped partway, the agent's next load finishes it. Otherwise it's left as it is and tried later. Off means off: with the setting off, Smart Session doesn't read transcripts, except to run a restore you asked for or finish a change that was stopped.
- **One agent now.** The same screen lists your largest closed agents (5 MB and up), each with **Move now**: it makes and checks the full copy right away, and the older history moves aside at that agent's next load, even with the setting off. The other agents are left alone. From a script: the plugin RPC `smart-session.history_shed.prepare` with `{ "agentId": "…" }` does the same and returns the sizes, the cut and the copy's path and sha256.
- **Restore.** **Settings → Smart Session → Chat history** lists each agent it moved, with **Restore**. The full history, plus anything said since, goes back at the agent's next load, even if you've turned the setting off, and that agent is left alone from then on. Files a stopped change left beside a transcript are listed there too.
- **What you get.** A shorter chat that opens faster. In a test, a 61 MB transcript's chat went from 315 rows and 1.8 s to load to 9 rows in 0.1 s. It doesn't cut the daemon's memory much.
- **In the chat.** One row says where the older history went. Paseo keeps rows like it only until the daemon restarts; the list under **Chat history** stays.

Linux only (it checks `/proc` for anything holding the transcript open). Codex agents are never touched. The thresholds live in `settings.json` as `shedThresholds` (`minMb`, `minCompactions`).

## Settings

Everything is on one screen, **Settings → Plugins → Smart Session**, in the order a session meets it. ⌘K **Smart Session: settings** opens it.

| Section | Setting | Default | |
| --- | --- | --- | --- |
| Smart Compact | Smart Compact | On | Context notices and agent-requested compaction |
| | Enrol sessions automatically | On | Enrol a session once it writes task state |
| | Compact before the prompt cache expires | Off | Compact an idle session a minute before its prompt cache expires, so the next message re-reads a summary |
| | Prompt cache lasts | Detect | 5 minutes, 1 hour, or read from each session's last turn (5 minutes until known) |
| | Minimum session size | 100k tokens | Smaller idle sessions are left alone: re-reading them costs less than compacting |
| When to ask | 400k+ windows · end of turn | 30% | Where large windows are asked when a turn ends |
| | 400k+ windows · mid-turn | 40% | Where large windows are asked mid-turn; must be above the end-of-turn line |
| | Smaller windows · end of turn | 85% | Where smaller windows are asked when a turn ends |
| | Smaller windows · mid-turn | 90% | Where smaller windows are asked mid-turn |
| Pause at the limit (Session Guard) | Pause at the limit (Session Guard) | Off | Pause sessions at the session limit |
| | Sessions | Every session | Or only the ones you turn on from their pill |
| | Continue after the reset | On | Off, you continue each one by hand |
| | Include native subagents | On | Freeze nested workers too (Linux) |
| | Label held workspaces | On | An amber Held label in the sidebar (Paseo before 0.17.1; later versions show a Held badge with the time instead) |
| Artifacts | Publish artifacts as the main account | On | With ZeroSub: pages from sessions on other Claude accounts are published on the main one |
| | Publish as | Main account | Shown with more than one Claude account |
| | Use the main account's Extra usage when it's out | Off | While the account pages are published as is out of usage, publish on its Extra usage (billed). Off, publishing stops with the reason |
| Chat history | Move old history aside | Off | Claude agents past 50 MB or 10 compactions: history from before the last compaction moves to a full backup in Smart Session's data folder at the agent's next load. Each moved agent has **Restore**; the largest closed agents have **Move now** (works with this off) |
| Display | Sidebar row | On | |
| | Pill on every session | On | A paused session keeps its pill either way |
| | Replace Paseo's Claude usage card | On | Paseo 0.16+, web and desktop |
| Claude Code | Register the hooks | On | Keep the hooks the features that are on need: context and compaction with Smart Compact, publishing with Publish artifacts as the main account. Turning a feature off removes its hooks. Flags a ZeroSub account whose settings lack these hooks, so they miss its sessions |
| Limit timing | Pause at, check interval, wait after reset, spacing, continuation message, providers, windows | 100%, 15s, 30s, 5s | Behind **Edit**; each field is checked on its own |

Hiding the row or the pill never turns a feature off.

![The Smart Session settings screen: Smart Compact, When to ask, Pause at the limit (Session Guard), Display, Claude Code and Limit timing](docs/media/smart-session-settings.png)

## Report a bug

Settings → Help → **Report a bug**, ⌘K **Smart Session: Report a bug, idea or feedback**, or `/report-smart-session` in a chat. You say what happened; an agent writes it up with versions, Smart Session's state and recent errors, removes private names (emails, the hostname, home paths, private repositories, workspace and agent titles), shows you the exact issue, and files it on GitHub only after your yes. Agents have the same tools (`smart_report_issue`, `smart_report_send`). See [Report a bug](docs/report-issue.md).

## Data and access

Everything lives in `$PASEO_HOME/plugin-data/smart-session/`: monthly usage and context logs (and, with ZeroSub, a monthly log of each subscription's readings, keyed by account id), compaction records, history-shed plans and a monthly run log, an hourly spend index by model, workspace and agent type, `window-usage.json` (what the main account's open 5-hour window has cost at API prices, which another plugin can read to show its own part of the window), and one `state/<agentId>.md` per agent. Logs are append-only, and a damaged line is skipped rather than risking the rest.

Paseo plugins run trusted, unsandboxed code on the daemon host. Smart Session reads local Claude Code usage data, reads ZeroSub's account registry and usage readings when ZeroSub is enabled (never its account homes' credentials; of their settings it only checks that each home's `settings.json` is still a link to the main one, and says so when it isn't), and talks only to the local daemon, except when you file a bug report: then an agent uses your own `gh` sign-in to search and post to this repository's issues, only after you said yes to the exact issue. A linked `settings.json` stays a link: Smart Session writes its hooks through to the file it points at. Only your default Paseo home (`~/.paseo`) writes its hooks into your Claude settings, or, if Smart Session isn't in `~/.paseo`, the Paseo home it runs in (a custom `PASEO_HOME`). Another Paseo home, such as a test setup, writes only into a settings file inside its own `HOME` or `CLAUDE_CONFIG_DIR`, and never removes hooks that are there. With Move old history aside on, it reads Claude transcripts (under `~/.claude` and each ZeroSub home's shared `projects` folder) and rewrites only the one it backed up. Publishing as the main account starts helper agents through that daemon and asks ZeroSub to pin each one to the main account. For password-protected daemons it reads `PASEO_PASSWORD`, then `PASEO_PASSWORD_FILE`, then `~/paseo-hub/secrets/daemon-password`, and never writes or logs it.

## Development

```sh
npm ci
npm run verify
paseo plugin install .
paseo plugin reload smart-session   # after changes
```

<!-- other-plugins:start (generated from paseo-plugin-kit's other-plugins/plugins.mjs; refresh with `npm run readme:other-plugins`) -->

<!-- prettier-ignore-start -->

## Other plugins

| | Plugin | What it does |
| --- | --- | --- |
| <a href="https://paseo.sh/plugins/tomgrin10/attach-secrets"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="32" height="32" alt=""></a> | [Attach Secrets](https://paseo.sh/plugins/tomgrin10/attach-secrets) | Give an agent a key or password without pasting it into the chat. |
| <a href="https://paseo.sh/plugins/tomgrin10/edit-messages"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-edit-messages/main/assets/icon.png" width="32" height="32" alt=""></a> | [Changed my mind](https://paseo.sh/plugins/tomgrin10/edit-messages) | Edit and delete messages you already sent; the agent gets a short correction. |
| <a href="https://paseo.sh/plugins/tomgrin10/defer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-defer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Defer](https://paseo.sh/plugins/tomgrin10/defer) | Send a message to an agent later: after a delay, at a set time, or when your usage resets. |
| <a href="https://paseo.sh/plugins/tomgrin10/dictation"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/assets/icon.png" width="32" height="32" alt=""></a> | [Dictation](https://paseo.sh/plugins/tomgrin10/dictation) | Dictate with a local model, and never lose a recording. |
| <a href="https://paseo.sh/plugins/tomgrin10/follow-up"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="32" height="32" alt=""></a> | [Follow-up](https://paseo.sh/plugins/tomgrin10/follow-up) | Every agent, one inbox: what all your agents need from you, ranked. |
| <a href="https://paseo.sh/plugins/tomgrin10/switcher"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-switcher/main/assets/icon.png" width="32" height="32" alt=""></a> | [Navigator](https://paseo.sh/plugins/tomgrin10/switcher) | Back and forward through the workspaces, sessions and pages you visited. |
| <a href="https://paseo.sh/plugins/tomgrin10/voice"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-by-voice/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo by voice](https://paseo.sh/plugins/tomgrin10/voice) | Talk with one of your agents in the ChatGPT or Claude app, when your hands are busy. |
| <a href="https://paseo.sh/plugins/tomgrin10/slack"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-slack/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo for Slack](https://paseo.sh/plugins/tomgrin10/slack) | Write to your agents from Slack, and get their answers in the thread. |
| <a href="https://paseo.sh/plugins/tomgrin10/send-to-paseo"><img src="https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/plugin/assets/icon.png" width="32" height="32" alt=""></a> | [Send to Paseo](https://paseo.sh/plugins/tomgrin10/send-to-paseo) | Start an agent on the GitHub or Graphite pull request you're looking at. |
| <a href="https://paseo.sh/plugins/tomgrin10/transcript-search"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transcript-search/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transcript Search](https://paseo.sh/plugins/tomgrin10/transcript-search) | Find what was said in any past session, on every connected host. |
| <a href="https://paseo.sh/plugins/tomgrin10/transfer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transfer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transfer](https://paseo.sh/plugins/tomgrin10/transfer) | Copy or move a workspace to another host, with its history and conversations. |
| <a href="https://paseo.sh/plugins/tomgrin10/vitals"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-vitals/main/assets/icon.png" width="32" height="32" alt=""></a> | [Vitals](https://paseo.sh/plugins/tomgrin10/vitals) | CPU, RAM and disk meters, and how much memory each agent uses. |

<!-- prettier-ignore-end -->

<!-- other-plugins:end -->

## License

[MIT](LICENSE) © 2026 Tom Gringauz.
