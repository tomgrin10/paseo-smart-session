# Pause at the limit (Session Guard)

Pause at the limit (Session Guard) (the standalone Session Guard plugin, now part of Smart Session) pauses agents at their provider's session limit and continues the same conversations after the window resets, even while the Paseo app is closed. It began as the standalone [paseo-session-guard](https://github.com/tomgrin10/paseo-session-guard) plugin and now ships inside Smart Session. See the [README](../README.md) for installation.

## Turning it on

It is **off by default**. Turn it on with the **Pause at the limit** switch on the Smart Session overview, or in **Settings → Plugins → Smart Session**. With quota pausing off, it holds no quota lock and adds nothing to the pill. **Retry transient API errors** is a separate default-on switch in the same settings section.

### Moving from the standalone plugin

Smart Session never runs Session Guard while the standalone plugin is configured **and enabled** on the host, even when it could. Released versions of the standalone plugin resume every suspended session in the shared state when they are disabled or removed, whichever plugin paused it, so two enabled copies cannot share a host safely. Both keep their state in `$PASEO_HOME/plugin-data/session-guard/` and take the same `governor.lock` there, so a disabled copy that is still shutting down is waited out too.

- While the standalone plugin is enabled, Smart Session's Session Guard pauses nothing. Settings, the pill's popover and the overview say so in one line, and pauses in the overview's list are marked read-only, with no controls.
- **Disable or uninstall Session Guard** (**Settings → Plugins**, `paseo plugin disable paseo-session-guard` or `paseo plugin remove paseo-session-guard`). Smart Session takes over on its next check, about 15 seconds later. Per-session choices and waiting pauses carry over, because they are the same file. The standalone plugin releases native workers when it stops; if the quota is still full, Smart Session normally pauses that work again on its first check.
- Smart Session's settings start from defaults: the standalone plugin's settings belong to that installation and are deleted with it. Re-apply any custom threshold, timing or continuation message.
- If the standalone plugin is enabled again while Smart Session is protecting the host, Smart Session releases the sessions it suspended, keeps their confirmed waits, gives up the lock and stops. The standalone plugin does not retry its lock, so reload it to let it take over, or disable it again to hand back to Smart Session. Between enabling it and Smart Session's next check (up to the check interval) both are loaded; avoid disabling it again within that window.

Turning Session Guard off releases suspended workers immediately. A message continuation that is still waiting keeps the lock until you cancel it or turn Session Guard back on. With nothing left waiting, Smart Session releases the lock.

## Retrying transient API errors

**Retry transient API errors** is on by default, independently of **Pause at the limit**. When a working turn fails on a Cloudflare block page, HTTP 5xx, an overloaded response, a connection reset or a timeout, Session Guard sends a short continuation in the same conversation after one minute. If that retry fails transiently too, it waits three minutes, then ten minutes. After three retries, it leaves the session in error for you to inspect. Sends are spaced at least five seconds apart across sessions.

Only turns observed starting while this plugin is loaded qualify. Idle, closed, archived and pre-existing errored sessions are never started. A new turn, a new user message, a permission request, or a quota hold cancels pending transient recovery. Real authentication failures and usage limits do not qualify. Check interrupted operations before repeating them; an unconfirmed continuation is never sent again automatically.

Turn the switch off to cancel pending retries. Reloading the plugin also clears pending retries; it does not sweep old errors or wake sessions after loading. The agent's read-only `budget_status` tool reports whether recovery is on. Like the existing quota controls, this switch has no agent-facing setter.

Recovery uses its own lazy lock under `session-guard/transient-recovery/`, so duplicate Smart Session installs cannot retry together. No timer or lock is created until an observed working turn fails transiently. Each send is recorded in the existing Guard trace as `transient-resume`, with agent id, timestamp, error class, try number and delivery result, never the error body. Guard currently has no direct reporting path to Follow-up.

## Holding until the reset

While a protected session's account is at or over the pause threshold, no turn runs in it unless you explicitly resume it. The pause is a hold:

- **Running sessions** are paused as before: frozen in place (native) or interrupted (foreground).
- **Idle sessions are held too.** A Claude session on Linux with native coverage has its idle provider process frozen. Others (Codex, other providers, native coverage off) get a hold with nothing suspended: a turn that starts in them is stopped at once. An idle hold adds nothing to the chat; its pill shows the amber pause glyph and **Until 5:58 PM**.
- **Only live sessions.** A session counts once Paseo has it open: a dormant or closed agent is never opened or signalled to hold it. If you open one, or it starts a turn, during the window, it is held then.
- **Your message waits.** A message you send to a held session no longer ends the hold. In a frozen Claude session it sits in the provider's input and runs when the process is resumed after the reset; in a foreground hold its turn is stopped at once and the continuation after the reset carries it on. The pill and the chat card say **your message runs then**.
- **The reset.** An idle hold with no message just lets go, with no message sent. Anything held or interrupted continues once, in the same conversation.
- **The way out before the reset is explicit:** **Resume now**, **Release**, **Release and turn off**, the pill's switch, or turning Pause at the limit off. Each one also stops that session pausing at the limit, so the next turn runs.
- Native subagents are frozen with their parent. Closing, archiving or removing the agent, changing its provider, or opting it out still ends the hold.
- If native coverage can't confirm which process belongs to a session (for example two provider processes carry its id), the session is held in the foreground instead and settings show the native error. It is never left running.

## Use

There is no separate pill. Each session's Smart Session pill (the context ring) carries its protection, and says nothing about it while the session is simply protected. Press it for the **Pause at the limit** switch for that session: it shows whether the session follows your default or was changed, with **Use default** to go back. Turning the switch to match the default removes the override.

When a session is held, its pill becomes the hold: an amber pause glyph and the moment it lets go (**Until 5:58 PM**, **Reset due**, or **Check session** in red when it needs a look). Its title reads *Held at the session limit*. It stays on the composer while held even if the pill is hidden in settings. Its popover leads with **Held until 5:58 PM** and what runs then (*your message runs then*, *continues then*, *carries on in place then*, or *no turn runs before then*), with **Resume now** and **Release**, a link to all held sessions, and one line saying what each action does to what is held: on a frozen session both run a waiting message at once; on a foreground hold Resume now runs it and Release drops it. **Release and turn off** (on a pause that needs a look) lets the session go and opts it out, so the next check doesn't hold it again.

The Smart Session overview leads with held sessions while there are any ("2 sessions resume at 5:58 PM"), and lists them right under the headline, each with the session title, provider, whether native subagents are frozen or the turn was interrupted, **Open session** and the release action. Uncertain stops sort first. Search appears when the list is busy. ⌘K **Smart Session: held sessions**, a pause card and the settings screen all open the overview at this list. Sessions changed from your default are listed under the **Pause at the limit** row, each with **Use default**. While anything is held, the Smart Session sidebar row shows the count ("2 held"). Workspaces with a held session get an amber **Held** label in the left sidebar until the last one in them is released (a **Paused** label from an earlier version is swapped for it). Turn it off with **Label held workspaces** in settings; other workspace labels stay intact. On Paseo 0.17.1 and later the row shows an amber **Held** badge instead, with the time the hold ends ("Held · 5:58 PM", "Held · moves 5:06 PM", "2 held · 5:06 PM"; red **Check session** when a held session changed), and the label is no longer used: labels Session Guard put on earlier come off, labels anyone else set stay. With ZeroSub and more than one account, a second badge says which account the workspace's sessions run on. Both have a switch in the sidebar's **Show** menu ("Held sessions", "Accounts").

Confirmed holds write a **Held at the session limit** timeline entry: the reset time with a live countdown, the provider and how much of the window was used, and whether native subagents are covered. When the pause ends, the entry folds into one line ("Held at 7:57 PM · until the 9:41 PM reset"), so the chat keeps the history without a stale card. Resume, release, and uncertain-stop entries make the recovery history clear. Existing confirmed waits are backfilled when upgrading. Timeline events use the host-owned plugin IPC identity, stay outside model messages, and never start a new turn. Delivery is journaled and retried; a lost acknowledgement is checked against timeline IDs before another append. Timeline delivery failures do not undo pauses and are shown in the overview/settings.

Choose **Release** on an active pause or restart-recovery timeline item to release it **without sending a message**. This cancels its scheduled continuation, turns protection off for that session, clears its active pause from the overview and workspace label when applicable, and collapses the original card to a short acknowledgement. Existing suspended workers are released and may continue their current work. The release is saved before the workers are let go so it survives restarts; partial release retries without sending. Historical cards cannot dismiss a newer pause. **Resume now** remains available when you want Guard to continue interrupted work immediately.

Settings live in the **Pause at the limit** and **Limit timing** sections of **Settings → Plugins → Smart Session** (⌘K **Smart Session: settings**). **Sessions** can be changed from **Every session** to **Only ones I turn on**. Explicit overrides survive that change. Native subagents inherit their parent session's protection and opt-out. Paseo-created child sessions have their own protection and pill, like every other session.

| Setting | Default | Range / meaning |
|---|---|---|
| Enabled | No | Off releases suspended workers; message continuations stay on hold |
| Default protection | All sessions | Can switch to opt in |
| Automatic continuation | Yes | Off lets you continue manually |
| Include native subagents | Yes | Linux Claude/Codex process-tree suspension; off uses foreground interruption |
| Pause threshold | 100% | 1–100% |
| Check interval | 15 seconds | 5–300 seconds |
| Grace after reset | 30 seconds | 0–600 seconds |
| Continuation spacing | 5 seconds | 0–300 seconds; delivered on scheduler checks |
| Providers | All reporting session usage | Optional comma-separated provider IDs |
| Session windows | `five_hour, session` | IDs in preference order |
| Continuation message | Resume unfinished work from conversation and workspace | Editable, 1–8,000 characters |

With native coverage enabled on Linux, the plugin suspends the session's Claude or Codex provider process and its nested workers/tools using `SIGSTOP`. This preserves the current parent turn and native subagents, including background work under an idle parent. After a confirmed reset, `SIGCONT` resumes that same process tree; no new message is needed. A quota rejection already in flight can still finish the original turn after resumption; that matching failed turn gets one recovery message after reset.

Other providers, and Claude/Codex with native coverage turned off, use foreground interruption followed by one continuation message in the existing conversation. The plugin never compacts, clears context, switches models, or creates replacement agents. Interrupted tools may need recovery; the default continuation asks the agent to inspect their state before retrying.

Native coverage currently requires **Linux**, access to `/proc`, and a uniquely identified provider child of the connected local daemon. Ownership is checked using the daemon PID and its injected `PASEO_AGENT_ID`; each signal rechecks the process birth identity to avoid PID reuse. Other sessions, the daemon, the plugin, and workers already stopped by a person are excluded. Ambiguous ownership is reported in settings and the session is held in the foreground instead, without claiming native protection succeeded. On an unsupported host sessions are held in the foreground; turn off native coverage to stop the notice. Native work running in external services outside the provider's process tree cannot be suspended.

Suspension does not undo an API request or external action already sent. Network calls can time out while paused, and tools can retain locks. Resumption preserves local process state, but a provider's ordinary network/tool error still requires normal recovery; Session Guard automatically recovers only matching quota failures. Outstanding permission prompts remain for the person to answer.

The pill's icon carries the pause: the context ring normally, an amber pause while paused, and a red warning when the session needs a look. A confirmed pause timeline entry offers **Resume now** while that exact pause is still waiting. This resumes owned native workers in place, or sends one manual continuation for an interrupted turn, and opts that session out so a still-full quota cannot immediately pause it again. Restore protection from the pill when ready. Resuming does not restore provider capacity: requests can still be rejected before reset. Historical entries cannot resume a newer pause, and unconfirmed message delivery is left for inspection without a blind retry.

A disposable, empty session labelled `session_guard_demo=true` can exercise the real native pause/release path through the `smart-session.guard.demo-pause` RPC (`node probe.mjs rpc smart-session.guard.demo-pause '{"agentId":"…"}'`). It must have no user messages, active turn, or pending permissions. Its timeline explicitly says **Test pause**, makes no quota claim, and waits for your action even when capacity resets. The demo never sends a task or changes provider quota reports.

## With Follow-up

When Follow-up is installed, a paused session that needs a look (it changed while held, so it won't continue on its own) also shows in Follow-up's Needs you, and the workspace's "Check session" badge leaves it to that row. The pill, the chat card and this screen stay as they are. A normal hold until the reset needs nothing from you and never goes there. Without Follow-up, or with a version too old for it, nothing changes.

## Timing and persistence

The governor reads `provider.usage.list` through Paseo's own daemon client. For Claude it also uses Smart Session's recorder, which asks Anthropic directly every three minutes: whichever reading the provider produced more recently wins, so a reset is usually confirmed before Paseo's cache refreshes. Claude's `five_hour` and Codex's `session` windows work by default; any other provider reporting a matching window also qualifies. A percentage of remaining capacity is converted when a used percentage is absent. Weekly usage alone does not pause work under the defaults.

Paseo caches upstream quota reports (the current service defaults to five minutes). The check interval cannot force an upstream refresh: for providers other than Claude, pause detection and reset confirmation follow the reports Paseo actually exposes. A quota rejection can also register interrupted work if the session window is reported at the threshold. Ordinary errors and sessions stopped by a person do not register continuations.

Reset requires a **newer usage observation below the threshold**, plus the configured grace. Millisecond differences in reset timestamps are treated as the same window, using Defer's 60-second tolerance. If the reset time is missing, fresh below-threshold usage after the grace period releases the pause. If usage is unavailable, work waits and checks retry automatically.

Confirmed pauses and session overrides persist in `$PASEO_HOME/plugin-data/session-guard/state.json`; host settings use Paseo's versioned settings API. Native process identities are journaled before signals. A plugin crash/restart preserves confirmed suspension; recovery releases an unconfirmed partial freeze, and safely retries an interrupted process release. Graceful plugin unload releases suspended workers immediately and preserves the confirmed wait on disk. A full daemon or VM restart ends the old workers, but keeps the paused session in the overview, its original reset schedule, and the same conversation. Once fresh provider usage confirms the reset, Session Guard sends one continuation to that conversation. Its timeline explains the recovery; Resume now remains available. New user messages, an explicit stop, closed sessions, and opt-outs cancel automatic recovery. In-memory native subagents cannot survive a full restart; the parent conversation resumes its unfinished task. Foreground message continuations also survive reloads and daemon restarts. Confirmed state writes are flushed to disk before actions. Governor ownership uses the VM boot and process birth identity, so a reboot or reused PID does not retain a stale lock. Only one governor can own this data path, whether it is Smart Session, the standalone plugin, or either installed twice under different IDs. Gracefully closed snapshots reopen only when the saved daemon identity changes; closing a session in the same daemon cancels its continuation.

A new user message or another turn does not cancel a waiting hold: the message waits for the reset (see "Holding until the reset"). Closing, archiving or removing the agent, a provider change, an explicit stop of a frozen turn, or opting out ends it and releases owned suspended workers. A pause that is not yet confirmed (pausing, or one that needs attention) still gives way to a new message, and the next check holds the session again. Pending permissions are left for the person to answer. Message continuations are sent only into idle sessions, or a quota-error session that the plugin registered. Rechecks immediately precede interruption, suspension, and delivery; Paseo 0.10.1 has no conditional atomic “send only if this turn is unchanged” operation, so a simultaneous user action can still race that final recheck.

If a reload or connection loss interrupts an unconfirmed stop/send, the pill reads **Check session**. Delivery acceptance may be ambiguous, so the plugin leaves that session for manual inspection instead of retrying a message that might already have arrived. Confirmed waiting work continues automatically.

## With ZeroSub

[ZeroSub](https://github.com/kapybara-org/zerosub) runs Claude and Codex agents on several subscription accounts. When an account hits a limit, ZeroSub moves the agent to another account and continues it. It switches only on the CLI's own limit notice, so an agent the guard interrupts or freezes first never switches. Paseo and the recorder also measure only the CLI's own login. When ZeroSub is enabled on the host, Pause at the limit reads ZeroSub's registry and usage readings from `$PASEO_HOME/zerosub/` and changes its behaviour as follows:

- **Each agent is measured on its own account.**
  - An agent on an account ZeroSub added is paused only when *that* account reaches the threshold.
  - The CLI login keeps Paseo's and the recorder's reading.
- **ZeroSub switches first; the hold is the fallback.** When a Claude session's own account is at the threshold and ZeroSub can move it to another account with room (automatic switching on, and a fresh reading of that account showing room), the session isn't held while ZeroSub moves it. An idle session is left alone; a running turn is stopped at once in the foreground (never frozen, so ZeroSub can reopen the session) and continues on the new account as soon as ZeroSub has reopened it there. A held session whose own account is still full is let go the same way once another account gets room. ZeroSub gets two minutes; a session still on the full account after that is held as usual. With no account with room, automatic switching off, Codex, native background work, or without ZeroSub, a session is held exactly as before. This needs ZeroSub 1.5.1-pace.10 or later, which moves agents off an account a reading finds full: with Extra usage on, the CLI never shows a limit notice, so an older ZeroSub never moves them and they are held after the two minutes. When the pause threshold is below 100%, ZeroSub doesn't count the account as out yet, so the guard asks ZeroSub to move the session to the account with the most room (ZeroSub 1.5.1-pace.13 or later). It asks only once in the two minutes, and never when ZeroSub has already recorded the limit itself.
- **A move that waits for background work waits only while that's short.** ZeroSub doesn't move a session while it has background jobs running (a test run, a CI watch), since moving it ends them. When that holds a session back while another account has room:
  - If the session's own account resets within the grace (Settings → Limit timing → "Stop background work to move a held session after", default 10 minutes), it waits for that reset and no job is stopped.
  - Otherwise it waits up to the grace for the jobs to end, which they often do. Then the guard asks ZeroSub to stop them and move the session, and the session continues on the other account. Its continuation names each stopped job (its description, or its command with secret-looking values masked) and asks it to start again the ones it still needs. Jobs that only watch something (Paseo's "monitor" kind) don't wait for the grace.
  - It never stops work for a session you pinned to its account in ZeroSub, a session whose protection you set by hand, a closed or archived session, with automatic switching off, or with the setting at 0. Then it waits for the jobs to end or for the reset.
  - The workspace label says which: "Held · moving soon", "Held · until reset" or "Held · until its jobs end". The Held sessions row says when, for example "Moves at 5:06 PM unless its background job "Run the test suite" ends first", and has **Move now**, which stops the jobs and moves the session at once. Agents get the same through `guard_move_now`, and `budget_status` says it too. Labels never carry a time: Paseo's labels are named, host-wide, and a new name would be a new label in every filter.
  - This needs ZeroSub 1.5.1-pace.14 or later, which says why a move waits and can stop the jobs. An older ZeroSub waits for the jobs to end, and the row says "Moves to an account with room once its turn or background work ends". Work Paseo itself runs for a session (heartbeats, pull request watches) survives the move, and pace.14 no longer waits for it.
- **Every account out pauses, whichever side sees it first.** An account is out when it's at or over the threshold, at a limit ZeroSub recorded, or has any full window, including the weekly one. When the guard's reading gets there first, it pauses ahead of the CLI as usual. When the CLI gets there first, Claude ends the turn with its "You've hit your … limit" reply rather than an error. The guard reads that reply the way ZeroSub does and records a waiting pause once ZeroSub has recorded the limit. A pause racing that reply is kept, not released and taken again.
- **A hold waits for the closest reset, and names it.** When every account a Claude session could move to is out, the hold, the composer pill, the paused list and the "at the limit" forecast show the earliest moment any of them has room again, and which account that is (the name you gave it in ZeroSub, or "CLI login" / "Account 2"…, never an email). When that is another account, ZeroSub moves the session there as soon as it resets, and the session continues there; it never runs a turn on the account that is still out. **Resume now** does the same while an account with room exists: the session moves first and continues there; if ZeroSub hasn't moved it within two minutes, it resumes where it is, as before. With automatic switching off, Codex, a hold the CLI's limit notice started, or without ZeroSub, a hold shows its own account's reset, as before. ZeroSub 1.5.1-pace.11 or later reads an account as soon as it resets and ranks it by what is left, so its move lands on that account.
- **Its own account getting room continues it, once,** confirmed by a ZeroSub reading taken after the pause. With automatic continuation off (`autoResume`), the pause waits for you as before.
- **A moved session is told it moved.** Its continuation says the session moved to another account with room, not that the usage window reset, and the chat shows it as "Continue on another account". A custom continuation keeps its words after that first line.
- **A moved session continues sooner.** An interrupted session that ZeroSub reopens on an account with room is continued right away, as long as that account's reading is under 30 minutes old. It doesn't wait for the old account's reset.
- **Codex tasks aren't continued twice.** When ZeroSub carries a Codex task on in another tab, the old tab's waiting continuation is cancelled.

The guard only reads account ids, flags, timestamps and percentages. It never writes ZeroSub's files and never opens an account's credential home. Without ZeroSub, or when its files can't be read, nothing changes.

## Trace

Every hold, release, resume and protection change writes one line to the daemon log (Paseo's plugin output), starting `[smart-session] guard`:

- `hold <agent> pause <id> kind=interrupt|idle|quota|background frozen=yes|no override=default|on|off <pct>% resets <time>`, plus `zerosub=moving` and `shows <time> (<account>)` when they apply.
- `resume-now <agent> pause <id> in-place|moving`, `release …`, `dismiss …`, `resumed … thawed at the reset|continuation sent|idle hold let go`, `cancel … : <reason>`.
- `ask-move <agent> -> <account>[ stop-work]: moved|waiting|already|refused`, with `(background, <n> job(s))` or `(turn)` when it waits and `stopped <n> job(s)` when it moved by stopping them, or `failed (<error>)`.
- `move-held <agent> pause <id> stopping <n> job(s) after <m>m` when the grace ran out, and `move-now <agent> pause <id>` for Move now.
- `protection <agent> <before> -> <after> (<source>)`, where the source is the control that sent it: `popover-switch`, `popover-use-default`, `overview-use-default`, or `rpc` for a caller that didn't say.

Lines carry ids, kinds and times only, never a session title, a prompt or an email. To see why a session was held, search the log for its agent id.

## Daemon authentication

For password-protected daemons, Smart Session reads `PASEO_PASSWORD`, then `PASEO_PASSWORD_FILE`, then `~/paseo-hub/secrets/daemon-password`. It never logs or stores the password. Provider usage comes through Paseo; provider credentials are not read directly.

## Client API limits

Workspace labels support text and color. Session Guard uses the short amber label **Paused**; a vector pause icon in that label needs Paseo client support. The normal desktop/mobile composer Send action cannot currently be intercepted by a plugin. Automatic “send after reset or unpause?” confirmation is not implemented in this version; adding it requires a Paseo composer send hook. Existing pause, resume, timeline, and workspace-label behavior does not depend on such a hook.

## Agents

Inside Paseo, the `budget_status` tool adds one line about the calling session: whether it pauses at the limit and continues afterwards, or whether it is paused now. It covers only the caller, never other sessions or continuation text, and it cannot turn protection off or resume a pause. Under ZeroSub, `budget_status` names the Claude account the session runs on. For an account ZeroSub added, it reports ZeroSub's reading of that account in place of the CLI login's history, and it says when ZeroSub has another account with room.
