# Release notes

What changed in each version of Smart Session, newest first.

## 3.13.0 (2026-12-30)

Smart Session is much lighter on Paseo, and agents carry on after a restart in more cases.

- **Less load on a busy host.** Smart Session asks Paseo for far less, both in the background and in the open app. The pill, account and budget numbers are now sent to the app when they change.
- **After a Paseo restart**, an agent whose background jobs died is told which ones and carries on, now also with **Pause at the limit** off. It goes with **Retry transient API errors**, which is on by default.
- That also works when Paseo was down for up to twelve hours (it was ten minutes), and for jobs started just before a crash.
- A compaction that takes longer than five minutes is no longer shown as failed, and the agent still gets its message to continue. That happens with very long conversations.
- For plugin authors: the id of every message Smart Session sends into a chat starts with `smart-session-`, so other plugins can tell it from yours.

## 3.12.3 (2026-12-29)

Fixes for bug reports, a false message about background jobs, and Windows.

- **Report a bug** now takes out every workspace and agent name. It missed workspaces without a project, their agents, and agents past the first 200. You can also send a report to those agents now.
- The same bug report isn't filed twice within a day, also when GitHub's answer got lost.
- An agent is no longer told that a background job was lost when none was. When one really is lost, the message names it and says when it started.
- On Windows, Smart Session no longer adds its hooks to Claude's settings again each time it loads. The next load removes the extra copies.

## 3.12.2 (2026-12-29)

Fixes for Paseo 0.23. Update Smart Session before you update Paseo.

- The chat shows again when Session Guard pauses an agent, and when a compaction fails.
- **Report a bug**: workspace, agent and repository names are taken out of the Open on GitHub link again. If they can't be read, no report is prepared and it says why.
- **Move old history aside** works again. If Paseo's agents can't be read, the settings page says so and nothing is moved.

## 3.12.1 (2026-12-28)

- When a usage limit is reset early, a paused agent now continues once. It was paused again for about a minute on an old usage reading and then got the message to continue a second time.

## 3.12.0 (2026-12-27)

You can now choose, for each session, when it is asked to compact.

- **Compaction percentage per session.** Open the context pill, press **Change** and enter a percentage, 60 for example. The other lines and the early reminders move along; **Use default** goes back. You can also ask an agent to change it.
- The pill's pop-up now says at which percentage Smart Session compacts a session by itself.
- Smart Session uses much less processor time on a host with many closed sessions or a long list of past compactions.

## 3.11.0 (2026-12-25)

When a conversation gets full, Smart Session now frees it and the agent carries on.

- **"Prompt is too long" no longer leaves an agent stuck.** Smart Session compacts the conversation and sends the refused messages again, once each. Pictures in them have to be attached again. For Claude and Codex.
- **New setting: Hard limit**, 90% by default (86% at most on a 200k window). Past it, a Claude agent is told to end its turn and is then compacted.
- If the compaction fails, the chat says so. Compact it yourself and the refused messages are sent again.
- Session Guard moves an agent at its limit once, not twice, to the account with the most room.
- Fixes: Haiku 5 counts as a 1M window from its first turn, and a `claude -p` that an agent runs is no longer mistaken for the agent.

<details><summary>Smaller changes in 3.11.0</summary>

- The hard limit also applies when the agent had put the compaction off.
- The chat says when a compaction an agent asked for was dropped.
- A compaction Smart Session started by itself is titled "Automatic compaction" in the chat.
- A `claude -p` that an agent runs isn't asked to compact, and it keeps Claude Code's own auto-compact.
- Archiving an agent while Session Guard holds it ends the hold for good, instead of filling Paseo's log with errors.

</details>

## 3.10.6 (2026-12-24)

Agents in every workspace get compacted, and Smart Session no longer cuts off a turn that is just starting.

- Agents in a workspace without a project are compacted and paused like any other. On Paseo 0.22 and newer they were missed: a compaction one asked for never came.
- A `/compact`, a continuation or a bug report no longer cuts off a turn that is just starting, so the message that started it isn't lost. Needs Paseo 0.18.2 or newer.
- After Paseo restarts, an agent that was waiting on a background job is told which jobs died and carries on. Needs **Pause at the limit** on.

## 3.10.5 (2026-12-23)

The sidebar stays quick with many workspaces.

- The held and account badges no longer do work on every row each time any session changes, so scrolling and switching stay smooth with hundreds of workspaces.
- A held session that moved to another workspace no longer shows its held badge on the old one too.

## 3.10.4 (2026-12-23)

Publishing from another account works again in sessions with the claude-artifacts tools, and the app stays quick with hundreds of workspaces.

- Reading, listing and publishing artifacts from another account works again in sessions where Claude Code offers the claude-artifacts tools. Those calls failed with "unexpected parameter mcp_call".
- Reading Claude's artifact guide no longer starts a helper on your main account.
- Reading one file or only the details of a page no longer counts as having seen the whole page, so a newer version isn't overwritten by mistake.
- Updating a page's stylesheet, script or other extra file, or removing one, no longer fails when the page is published as your main account.
- Creating or updating a page made from a type, such as slides or a design, no longer reports a failure after it worked.
- The app stays quick with hundreds of workspaces: Smart Session now sends it only what is on screen, a few KB instead of hundreds every half minute.
- A Codex account that isn't in use no longer fills its 14-day chart with thousands of empty session windows.

## 3.10.3 (2026-12-22)

Publishing as your main account is locked down to the one thing it was asked to do, and updates fail less often.

### A helper that can only publish

- The helper that publishes as your main account can now only make the one publish or read it was started for. Anything else it tries, such as another page, another file or a command, is refused.

### Fewer failed updates

- Updating a long page your session published no longer fails with "the page changed" after the session reads part of that page.
- Updating a private page no longer fails when the helper's artifact tools change between viewing the page and publishing it (a bug in 3.10.2).
- Uploading an asset to a page that changed since your session last saw it now works; an upload doesn't overwrite the page.
- When an upload or update is refused for another reason, such as a page that doesn't allow assets, you see that reason instead of being told the page belongs to another account.

## 3.10.2 (2026-12-22)

A fix for publishing as your main account, which had stopped working for updates.

### Publishing as your main account

- Works again when that account's sessions have the claude-artifacts tools instead of the Artifact tool: new pages, updates that keep the page's link, supporting files and assets.
- Updating a page shared with your organization, or with specific people, works, and the page keeps its sharing.
- An update to a page that changed since your session last saw it is reported instead of overwriting it.

## 3.10.1 (2026-12-21)

A fix for publishing as your main account: it no longer fills your workspace list.

### Publishing as your main account

- The helper that publishes runs as a subagent of the session that published, inside that session's own workspace.
- Publishing no longer leaves a background workspace behind for every page.

## 3.10.0 (2026-12-21)

Smart Session now handles compaction itself in the sessions it manages and keeps open work alive across it, and a session paused at the limit continues reliably after the hold ends.

### Smart Session owns compaction

- Smart Compact replaces Claude Code's own auto-compact in the sessions it manages: an enrolled Claude session is compacted only when it asks, or by Smart Session.
- A session that keeps going past the last-resort line (93% of a small window, 55% of a large one) is compacted when its turn ends, with its task state attached, even if the agent put it off.
- A compaction queued before a restart is no longer dropped: it goes out when the session comes back.

### Open work survives a compaction

- With Follow-up, an agent's first turn after a compaction lists the open Follow-up tasks it owns. Set `compactionTasks: false` in settings.json to turn it off.
- When an agent asks for a compaction, the reply names your requests that have no Follow-up task yet, so it records them first.
- Before a session compacts again, its agent is shown the pending items from its last summary that nothing records yet, once each.

### Pause at the limit continues reliably

- A turn the guard stopped is always continued when the hold ends, and messages that arrived during the hold are counted in the continue message so the agent reads them.
- Background jobs are never frozen: a session waiting on background work is held for its next turn only, and moves to an account with room once the jobs end.
- A held session says what holds it and until when, and offers Move now whenever another account has room. Move now says what actually happened.
- A held session that ZeroSub moves on its own, or that Paseo closed during a restart, continues once it has room.
- When a hold ends with a session stopped mid-task and nothing sent, Follow-up's Needs you shows it.

### Fewer stuck sessions

- A background job that ends without its result reaching the agent wakes the agent once with a short note.
- When an account move cuts off a turn or background jobs, the agent gets one short note to check and continue.
- A session that was idle while its background agents worked is continued once after the Paseo daemon restarts.

### Lighter app

- On Paseo 0.20 or newer, opening Paseo no longer downloads the whole agent list, and the pill's context ring updates about once a minute during a turn.
- On Paseo 0.17.1 or newer, the sidebar row, the pill and pause cards update the moment something changes, with no polling every 5 seconds.
- Smart Session keeps what the main account's open 5-hour window has cost, so Follow-up's usage page can show its own share.

## 3.9.6 (2026-12-15)

Smart Session's icon is refreshed to match the rest of the plugin family.

### Improved

- Smart Session has a new icon, drawn to match the other plugins.

## 3.9.5 (2026-12-11)

Smart Session asks Claude for your usage less often and backs off after a refusal, so far fewer of those requests are refused.

### Improved

- Smart Session asks Claude for usage every 5 minutes instead of every 3, and each refusal in a row doubles the wait, up to 15 minutes. When Claude says how long to wait, it waits that long, up to the same 15 minutes.

## 3.9.4 (2026-12-11)

Smart Session does far less work in the background, so it uses much less CPU on a busy machine.

### Improved

- Usage history is parsed once and after that only the new lines are read, instead of weeks of history every few seconds.
- Pause at the limit no longer rebuilds the usage view on every check, and no longer rewrites its saved state when nothing changed.

## 3.9.3 (2026-12-09)

A session that stops on an API rate limit while your plan still has room now continues by itself, and on Paseo 0.20.3 the usage card keeps closer pace with Paseo's own.

### Fixed

- Retry transient errors now continues a session whose turn failed on an API rate limit (429) while the plan still has room, after 3, 10, 30 and 60 minutes. Before, nothing picked these up.

### Improved

- On Paseo 0.20.3 and later, Smart Session's usage card refreshes every minute, so it matches Paseo's own Claude card more often and the two show side by side less.
- On Paseo 0.20.3 and later, Smart Session's chat rows recognise its tools by the server and tool Paseo names on each call, whatever the provider calls them.

## 3.9.2 (2026-12-08)

With Publish artifacts as the main account on, links that sessions on other Claude accounts share now open on your main account.

### Fixed

- A session on another Claude account now opens, pins and lists artifacts as the main account, so a link it shares is one you can open.
- An agent on another Claude account no longer updates a page your main account can't open. It is told to publish the file again, which makes a copy you can open.
- Opening a page that belongs to another Claude account now says so and how to get a copy you can open, instead of opening it on that account.
- The settings page no longer warns that a ZeroSub account's settings are a copy when ZeroSub keeps them in step with the main ones.

## 3.9.1 (2026-12-08)

Pause at the limit now continues a session after every kind of limit, the weekly one included, and the context popover scrolls on Paseo 0.20.

### Fixed

- Pause at the limit now holds a session stopped by the weekly limit (or a per-model weekly cap), not only the 5-hour one, and continues it after that limit resets.
- Pause at the limit now recognizes every limit message Claude and Codex print on a failed turn ("You've hit your 5-hour limit", "weekly Opus limit", "out of usage credits"), so the session continues after the reset.
- Pause at the limit no longer gives up on a session Paseo unloads for being idle an hour into the wait: the hold stays, and the conversation is reopened and continued after the reset. Closing a session yourself still cancels its hold.
- On Paseo 0.20 the context popover scrolls when its content is taller than the popover, instead of being cut off.

## 3.9.0 (2026-12-06)

Smart Compact can compact an idle session before its prompt cache expires, an agent's task state stays small enough to read whole, and with Follow-up a paused session that needs a look shows in its Needs you.

### Compact before the prompt cache expires

- New setting, off by default: Settings → Smart Compact → Compact before the prompt cache expires. An idle session of 100k tokens or more is compacted a minute before its prompt cache expires, so your next message re-reads a short summary.
- The prompt cache lifetime is read from each session (5 minutes until known), or set to 5 minutes or 1 hour. Minimum session size is a setting too. Last compaction in the pill says "before the prompt cache expired".

### Task state stays small

- Each step can be added as a dated entry. Only the newest five stay in the file; older ones move to a sibling archive file.
- An agent can retire a decision that a newer one replaced, so an old rule no longer outranks the current practice after a compaction.
- Task state has a Commands section: exact commands kept by name and replaced in place, and the compaction summary is asked to keep them verbatim.
- After a compaction the agent sees its goal, commands and newest steps right away (at most 8 KB), and is warned when its state file is over 30 KB.

### With Follow-up

- A paused session that needs a look shows in Follow-up's Needs you, and the Check session badge, the pill's Check session and the red held count leave it to that row.
- A normal hold until the reset never goes there. Without Follow-up, or with a version too old for it, nothing changes.

### Fixed

- Smart Session works again when Paseo listens on several addresses (`daemon.listen` with commas): it connects to the loopback one, or the first, instead of failing every check with "Invalid URL" and never compacting.
- Bug reports filed by an agent say their kind in the first line, have a Workaround section, skip version rows that say only unknown, and title the issue in plain text.

## 3.8.1 (2026-11-26)

Smart Compact's "carry on" message now reaches the agent the moment a compaction finishes, and updating a page as the main account works again.

- On Paseo 0.17 or later, the carry-on message is sent right after /compact starts and Paseo holds it until the compaction finishes, so the agent picks the task back up at once. The popover says "continuation queued behind it".
- Updating a page published as the main account no longer fails with "You hadn't viewed the live version". If the page changed in between, you get its live copy to merge, and the next publish goes through.
- Asking to compact again while a cancelled compaction's retry is waiting now joins that retry, so the session gets one /compact instead of two that cancel each other.
- On the Paseo desktop app, the fallback command for detached Smart Session tools now works for every tool, including publishing as the main account. It rejects a misspelt or missing argument and lists the valid ones.

## 3.8.0 (2026-11-25)

Smart Session now tells you how well your Claude accounts are used and whether to add or drop one, shows every account the way it shows the main one, and lets you report a bug from inside Paseo. Held sessions move sooner and say why they wait, and Smart Compact never loses its "carry on" note.

### How your accounts are used (ZeroSub)

- New on the Smart Session page, "How your accounts were used": for each Claude and Codex account over 14 days, its weekly use, hours waiting, hours at a limit while another had room, Extra usage, and a day strip.
- Agents can read the same report with the read-only `smart_accounts_report` tool.
- One recommendation leads it with its reason and numbers: add an account, drop one, switch earlier (only for time at a limit with a known cause), or keep what you have.
- It replays your own logged usage with one account fewer and one more, against the accounts you have now, ranked the way ZeroSub 1.31 places new agents.
- An account under two weeks old shows how much of the waiting it would have covered and the date its verdict is ready, instead of a guess. When the readings cover fewer than 14 days, the report says how many.
- Smart Session keeps a local record of which account each agent runs on, its pauses and ZeroSub's moves, which is what the report reads.

### Every account shows what Main shows

- Every Claude account on the Smart Session page shows the session chart, earlier windows, per-model weekly limits, Extra usage and where its history comes from.
- The main account is called Main everywhere and listed first. With several accounts, its history and charts no longer pick up another account's readings, and Pause at the limit measures it on its own usage.
- The page is cleaner: one row per account with a details toggle, one meter key, a Features heading. Session context is folded and sits lower.
- Clearer account lines: "starts at first use" for a window that hasn't started, a date for a reset a week away, and no "runs out within the hour" from a single 1% step.
- Each account is named once in "takes over", and a Codex plan with only a weekly limit says so.

### Held sessions (Session Guard)

- A held session that could move to an account with room no longer waits indefinitely for its background jobs: after 10 minutes they are stopped and it moves, unless its own account resets sooner.
- The agent is told exactly which jobs were stopped. Settings → Limit timing → "Stop background work to move a held session after" sets the wait.
- Held workspaces and the Held sessions list say why a session is still held and when it moves, with Move now. Agents can do the same with `guard_move_now`.
- On Paseo 0.17.1 and later, a workspace's sidebar row shows an amber Held badge with when the hold ends ("Held · 5:58 PM", "2 held · 5:06 PM"), replacing the Held label there.
- With several accounts, a muted badge names the account ("Main", "Account 2", "2 accounts"). Each badge has its own switch in the sidebar's Show menu. Older Paseo keeps the label.
- Works with newer ZeroSub releases that no longer queue a move: a held session moves as soon as its turn or job ends. A move that landed on a different account than the one with room is never reported as moved.
- Session Guard retries working turns cut off by temporary API errors (after 1, 3 and 10 minutes, at most three times). The new switch is on by default and independent of quota pausing.
- Running harness-slot commands are let finish during a quota pause, so they release shared slots.

### Smart Compact

- A message you send right after a compaction now carries the agent's "carry on" note: it answers you first, then picks the task back up. Before, the task stopped there.
- A session that stays busy after compacting still gets its continuation at the next idle moment. One still waiting two hours later is dropped rather than restarting old work.
- After two compactions in a row, only the newest continuation is sent.
- The popover's Last compaction line says how the continuation went: sent, added to the next message, still waiting, or dropped as stale.

### Report a bug

- Report a bug, idea or feedback from Settings → Help → Report a bug, ⌘K, or /report-smart-session in a chat. An agent writes it up, shows you the exact issue with private names removed, and files it on GitHub only after your yes.

### Publishing as Main

- A session that moved to another account can still update the pages it published; reads and updates run on the account that owns the page, and a page changed since the session saw it is handed back to merge instead of overwritten.
- A signed-out main account stops a publish with the reason instead of landing on the session's own account. A quota maximum set in ZeroSub is named plainly; Extra usage doesn't lift it.
- Settings → Artifacts shows whether publishing as Main is ready and your recent publishes; the session popover says "Publish as Main".

### Move old history aside (new, off by default)

- Settings → Smart Session → Chat history → Move old history aside. Claude agents past 50 MB or 10 compactions then open with only the history since their last compaction. The agent keeps its id and everything it knows.
- The older part moves into a checked, never-deleted backup in Smart Session's data folder, so those transcripts take about twice the disk.
- Each moved agent is listed with Restore. Move now does one large closed agent at once, even with the setting off.
- A change interrupted at any point (a crash, a full disk, a write during the move) is finished or undone safely at the agent's next load.

### Under the hood

- Smart Session keeps one connection to the Paseo daemon instead of opening one for every read (about 15 a minute before).
- A second Smart Session on another Paseo home (a test setup sharing your Claude settings) no longer adds or removes Claude Code hooks for the main install, and a custom `PASEO_HOME` keeps its hooks after upgrading.
- Paseo's usage forecasts get Smart Session's reading times and quota periods.

### Upgrading from 3.7

- No manual steps. Move old history aside starts off, so it changes nothing until you turn it on.
- Background jobs of a held session are now stopped after 10 minutes when another account has room. Set "Stop background work to move a held session after" to 0 to keep the old behavior.
- Works with Paseo 0.14 and later; the sidebar badges need Paseo 0.17.1.

## 3.7.0 (2026-11-16)

Pause at the limit now really holds a session until its account has room again, and under ZeroSub it lets ZeroSub move the session to another account first. Smart Session also shows its usage forecast in Paseo's own usage card and can publish pages from your main account.

### Pause at the limit (Session Guard)

- A held session stays held until the reset. A message you send to it waits and runs after the reset, instead of ending the pause.
- Idle sessions on an account at the limit are held too, so a message sent to one never starts work on paid Extra usage. Resume now, Release or the pill's switch still let one go early.
- With ZeroSub, a session whose account reaches its limit is not held while another account has room. ZeroSub moves it, and a turn that was running carries on there right away.
- A held session is let go for ZeroSub to move as soon as another account gets room. It is held only when no account has room, automatic switching is off, or ZeroSub can't move it within two minutes.
- When every account is at the limit, a held session shows the closest reset across them and names that account ("moves to Account 3").
- When that account resets, ZeroSub moves the session there and it continues there, never on the account still at the limit.
- Resume now moves a held session to an account with room first, when there is one, and continues it there. Otherwise it resumes where it is, as before.
- With a pause threshold below 100%, a session at the threshold moves to an account with room instead of being held: Smart Session asks ZeroSub to move it.
- After ZeroSub moves a held session, its continuation says the session moved to an account with room, not that the usage window reset. The chat card reads "Continue on another account".
- A session whose provider process couldn't be confirmed is paused in the foreground instead of being left running at the limit.
- A held session says Held everywhere: the sidebar count, the amber workspace label and the overview list. Its pill shows when it lets go ("Until 5:58 PM"), and its popover says when your message runs.
- Dismiss pause is now Release, and the line under the buttons says what each action does to a waiting message.
- After Resume now or Release, the pill's popover closes, so a second click can't land on the controls that replace the buttons and turn pausing straight back on.
- Every hold, release, resume and protection change writes one line to the daemon log, naming the control that changed protection, so an unexpected hold can be traced.

### Usage in Paseo's own usage card (Paseo 0.16+)

- Smart Session appears in Paseo's usage card: the context window details, the Usage screen and the sidebar summary. On older Paseo nothing changes.
- The session's own Claude account comes first, with each window's forecast ("runs out in 50m"), then every other ZeroSub Claude account.
- The lead card carries the pool line, naming the limit that runs out ("Both accounts · Session runs out in 2h 38m").
- In the forecast, "Then · X takes over" sits on the account whose work moves and "Takes over · when Y runs out" on the account that receives it.
- The forecast moves work where ZeroSub moves it: to an account under 80% of its 5 hours before one past it.
- A stale reading says its age ("57m old") and shows no forecast. The plan tier ("Team 5x") and Extra usage come over from Paseo's card for the same login.
- On web and desktop, Paseo's own Claude card steps aside before it is drawn whenever Smart Session's card for the same login is at least as fresh. Settings → Display → Replace Paseo's Claude usage card turns that off.
- Smart Session's card is never older than Paseo's: it takes Paseo's latest reading for the same login, and keeps its own when that is newer.
- Logins are matched without copying any email address out of ZeroSub's files. Phones and other native apps show both cards.

### Publishing as your main account (ZeroSub)

- A page an agent publishes from a session on another Claude account is published from your main account instead, so you can open and share it.
- On by default. Settings → Artifacts turns it off or picks the account. Agents get `smart_publish_as` and `smart_publish_as_settings`.
- Publishing as your main account while it is out of usage stops right away and tells the agent why and how to fix it, instead of failing after a helper started.
- New setting, off by default: Settings → Artifacts → Use the main account's Extra usage when it's out. On, those pages are published on its Extra usage (billed) while it lasts. Agents can change it with `smart_publish_as_settings`.
- Settings flags a ZeroSub account home whose settings file no longer links to your main one, and says how to fix it.

### Restarted sessions

- When a plugin reload or an account move restarts a session and ends a background job the agent started, the agent is told which jobs ended and asked to rerun them or say why not, once per job.
- After a Smart Session update, a session whose `smart_*` tools went missing is told how to reach them (the bridge command) the first time a hook runs.
- It is also told that the tools come back when the session reopens for a prompt that arrives while it is idle.

### Smart Compact

- A compaction counts only once it is confirmed. A cancelled or failed `/compact` no longer reads as one, and the popover says "Didn't compact" or "Not confirmed".
- A compaction a message cancelled mid-run (an agent notification, say) is sent again once the session is idle, at most twice an hour. A cancel by Stop is never retried.
- The agent is told when an incoming message cancelled its compaction. The popover and the timeline card say when a compaction was interrupted, retried or not retried, and why.

### Hooks

- Claude Code hooks follow the features that need them: Smart Compact's hooks while Smart Compact is on, the end-of-turn hook whenever any Smart Session feature is on, and the Artifact hook while publishing as your main account is on.
- A symlinked Claude Code settings file is written through to its target, never replaced by a copy.

### Upgrading from 3.6

- Requires Paseo 0.14 or newer. The usage card needs Paseo 0.16; native agent tools need 0.15.
- Pause at the limit stays off unless you turned it on. If it is on, idle sessions at the limit are now held too, and a message you send to a held session waits for the reset.
- The ZeroSub behaviour (switch first, hold as the fallback) needs ZeroSub 1.5.1-pace.10 or later. With an older ZeroSub, a session that could move is held after two minutes, as before.
- Moving to the account with the closest reset needs ZeroSub 1.5.1-pace.11 or later.
- Publishing on the main account's Extra usage needs ZeroSub 1.5.1-pace.12 or later, and moving a session at a threshold below 100% needs 1.5.1-pace.13.
- Betas publish to npm's `beta` tag, so `paseo plugin install paseo-smart-session` keeps installing the latest stable.
- Saved data keeps its shape. A held session may carry three new optional fields (the account it waits for, when, and the account it was paused on); the standalone Session Guard plugin drops them, as it drops `idle`.

## 3.6.2 (2026-11-10)

- Smart Session's own tool calls (saving task state, context and budget checks, compaction requests) stay inside Paseo's grouped tool-call rows in chat instead of splitting each group into loose lines.

## 3.6.1 (2026-11-09)

- Claude Code hooks keep working across plugin updates. After the 3.6.0 update every hook could fail until the plugin was reloaded, because they pointed at the install folder Paseo had just deleted.
- Hooks now run through small launchers in Smart Session's data folder that always find the current install, and do nothing if it is missing.
- Hook entries left by older versions are moved to the launchers on load, and a stale pointer is repaired within 10 minutes.

## 3.6.0 (2026-11-09)

Smart Session's agent tools no longer start a separate Node process (about 50 MB each) for every open Claude or Codex session. On Paseo 0.15 and newer, Paseo serves them.

### Agent tools

- On Paseo 0.15+, sessions get `smart_context_status`, `smart_budget_status`, `smart_checkpoint`, `smart_request_compaction` and `smart_defer_compaction`, run inside the plugin.
- On Paseo 0.14, or with Paseo's agent MCP turned off, each session still gets its own Smart Session MCP server, as before.
- Smart Compact's asks name the tools the session actually has. Sessions opened before the update keep the old names until they reopen.
- A plugin update no longer strands a running turn: until the session reopens, the asks and any failed tool call point the agent to a one-call fallback command.
- Chat rows recognise the new tool names.

### Cleanup

- An older version's machine-wide `smart-session` MCP entry made every Claude session start (or fail to start) the MCP server. It is removed on first load from every Claude and Codex home Paseo uses, including ZeroSub's account homes.
- Each file is backed up beside the original before that removal. MCP entries you added yourself are left alone.

### Upgrading from 3.5

- Requires Paseo 0.14 or newer; the native tools need 0.15.
- Agents open during the update keep working. Their tools return when each session reopens, which Paseo does before the agent's next prompt.
- No saved data changes shape.

## 3.5.0 (2026-11-08)

Smart Compact has two lines per window size instead of one, so an agent that keeps filling its context is asked to stop mid-turn, not only at the end of a turn.

### Smart Compact

- End-of-turn line (the old compact line; default 30% of a 1M window, 85% of a smaller one): past it, the agent is asked at the end of a turn whether to compact, as before.
- Mid-turn line (new; default 40% and 90%): past it, the agent is asked straight away to finish its step, save its task state, request a compaction that continues afterwards, and end its turn.
- The agent can still defer, but it is told this is the line where it should not push on. Compaction is still always the agent's own request.

### What you see

- The pill ring and context meters show both lines: amber past the end-of-turn line, red past the mid-turn line.
- The popover, overview and pill title say which line a session is past and when it reaches each.
- Settings has both lines for large and small windows, and keeps the mid-turn line above the end-of-turn line.
- `context_status` names both lines.

### Upgrading from 3.4

- Your existing compact line becomes the end-of-turn line, and the mid-turn line keeps the default gap above it. Nothing is rewritten on disk.

## 3.4.0 (2026-11-08)

With ZeroSub installed, Smart Session shows all your subscriptions together as time: how long the pool lasts and which account takes over next.

### Subscriptions

- Overview → Subscriptions: one card per provider with a 12-hour runway chart (in use, room, at the limit), when the pool runs out and which account takes over next.
- Each card has per-account 5-hour and weekly meters with their resets.
- The overview's lead line reads, for example, "Claude · 3 subscriptions last until about 9:40 PM", or when every account is out, when the first one is back.
- The sidebar shows a short pool summary ("3 of 3", "out 9:40 PM", "back 5:58 PM").
- The pill popover says which account the session runs on and what happens when it runs out ("ZeroSub moves it to Account 3" or "Smart Session pauses it until its reset").
- `budget_status` gains an optional pool summary for agents.
- Accounts are named by your ZeroSub label, else "CLI login" or "Account N". Email addresses never reach Smart Session, and ZeroSub's files are only read.
- Without ZeroSub, or with a single login, nothing changes.

### Naming

- The feature is called "Pause at the limit (Session Guard)" everywhere in the app and docs.

### Upgrading from 3.3

- Account history is stored in new monthly files beside the existing ones. Older history loads unchanged.

## 3.3.0 (2026-11-05)

With ZeroSub, a session pauses when every subscription is out and continues as soon as any one account has room again.

### Pause at the limit with ZeroSub

- Every account out now pauses. Claude ends a turn at the limit with a normal "You've hit your limit" reply, which the guard used to miss; it now recognises that reply and records one waiting pause.
- A waiting pause continues when its own account resets, or when another account of the same provider shows room in a reading taken after the pause.
- When the room is on another account, ZeroSub moves the session there and carries on. You may see both plugins' continuation messages, but the work runs once.
- More limits count as out: limits ZeroSub recorded on the CLI login, and full weekly windows. A lagging reading below 100% no longer hides them.
- No double pause when the guard interrupts at the same moment the limit reply ends the turn.
- Without ZeroSub, nothing changes.

## 3.2.0 (2026-11-05)

Session Guard is now part of Smart Session rather than a second plugin inside it, with one pill, one settings screen and one overview. In the app it is called "Pause at the limit".

### One pill

- The context ring is the only Smart Session pill. A protected session adds nothing to it.
- A paused session turns the ring into an amber pause showing "Resumes 6:27 AM", visible even if you hide the pill.
- The popover has a per-session Pause at the limit switch with Use default. While a session is paused, the popover leads with Resume now and Dismiss pause.

### One settings screen and one overview

- Settings is one screen, in this order: Smart Compact, When to ask, Pause at the limit, Display, Claude Code, Limit timing. Limit timing sits behind Edit.
- Paused sessions moved into the overview. While anything is paused, its headline says when work resumes, with the list underneath.
- Every Command Center item starts with "Smart Session". The old keywords (quota, limit, pause, guard, session guard) still find them.
- The paused-session chat card matches Smart Session's other chat cards.

### Upgrading from 3.1

- The separate Session Guard and Display settings pages are gone; their options are on the one Settings screen. Old links to the paused-sessions screen open the overview at that list.
- Dismiss pause replaces Cancel continuation. It lets the session go without a message and stops pausing that session at the limit.
- No data or settings changes.

## 3.1.0 (2026-11-05)

Session Guard works with ZeroSub, which runs agents on several Claude and ChatGPT subscriptions and switches accounts at the limit.

### Pause at the limit with ZeroSub

- Each agent is measured on the account it actually runs on, not on the CLI login. Smart Session reads this from ZeroSub's files without writing to them.
- ZeroSub switches first: while another account of the same provider has room, Session Guard leaves the agent alone, and releases one it already froze so ZeroSub can move it.
- An agent ZeroSub moved continues as soon as its new account has room.
- A Codex task that ZeroSub already continued in another tab is not continued twice.
- `budget_status` tells each agent which account it is on and gives that account's numbers.
- When every account is out, Session Guard pauses and resumes as before. Without ZeroSub, nothing changes.
- Smart Session never opens credential files and never stores or reports email addresses.

## 3.0.0 (2026-11-05)

- Same features as 2.2.0, published again as a major version a few minutes later. See 2.2.0 for what changed.

## 2.2.0 (2026-11-05)

Smart Session says when your session runs out, not just how much is left.

### Forecast

- The Smart Session screen leads with a forecast from recorded usage, for example "Session runs out around 5:17 PM, 40m before the 5:58 PM reset."
- Plan-limit meters show the projection to the reset and an even-pace tick, with a chart of the open session window and the last 14 days of session windows.
- The session forecast uses the last half hour; the week uses its own average, so a short burst no longer says the week runs out tonight.
- The sidebar row shows when the session window runs out ("out 5:17 PM"), or how many sessions are paused.

### Context ring

- The composer pill is a ring of the session's context with a tick at its compact line and the percentage as its label.
- Pressing it opens a popover with tokens, the compact line, task state age, the last compaction and the enrolment switch.

### Chat

- Smart Session's tool calls read as one-line rows, such as "Saved task state" or "Compaction not queued · task state is out of date".
- The compaction request, the continuation and Session Guard's messages become cards with the full text one press away.

### Session Guard and settings

- Paused sessions is a titled screen whose headline is the moment ("2 sessions resume at 5:58 PM").
- The pause card leads with the reset time and a countdown and folds into one line once the pause ends. The pill reads "Paused · reset due" instead of a past time.
- Settings → Plugins → Smart Session gains a Smart Compact screen (thresholds, auto-enrol, pill, hooks). Display options are "Sidebar row" and "Composer pills".

## 2.1.0 (2026-11-03)

Session Guard is built in: Smart Session can pause agents at the provider's session limit and continue them after the window resets.

### Session Guard

- Off by default. Turn it on in Settings → Plugins → Smart Session → Session Guard.
- Protected sessions are paused at your threshold (100% by default). On Linux, Claude and Codex processes and their subagents are frozen in place and resumed once a fresh usage reading confirms the reset.
- Timeline cards with Resume now and Dismiss pause, an amber Paused workspace label, a Paused sessions screen, a per-session composer pill and Command Center entries.
- For Claude, the reset is confirmed from whichever reading is newer, Paseo's or Smart Session's own, so resumes are usually confirmed sooner.
- `budget_status` tells the calling agent whether its session is protected and paused.

### Also

- The plugin has an icon in Paseo's plugin list.

### Upgrading from 2.0

- Smart Session never guards while the standalone Session Guard plugin is installed and enabled, so sessions are never paused twice.
- To switch, turn Session Guard on in Smart Session, then disable or uninstall the standalone plugin. Per-session choices and waiting pauses carry over.
- The standalone plugin's settings (threshold, timing, continuation message) are not imported; set them again if you changed them.
- Agents that called `session_guard_status` use `budget_status` once the standalone plugin is removed.

## 2.0.0 (2026-10-29)

Smart Session's agent tools attach to each Claude or Codex session on its own, instead of through a machine-wide MCP registration.

### Agent tools

- The Smart Session MCP attaches automatically when an interactive Claude or Codex session opens, including on resume, refresh and import.
- Normal plugin startup no longer registers a global Claude MCP. Existing global entries are left in place.
- The connection respects a custom daemon listen address.

### Navigation

- The Smart Session screen and its settings link to each other, and settings open directly from the Command Center.
- Settings → Display can hide the header button and the composer pill separately.

### Upgrading from 1.2

- Requires Paseo 0.14 or newer.
- Usage history, checkpoints and settings are preserved.

## 1.2.6 (2026-09-27)

- Smart Session's agent tools work on the Paseo desktop app, where every call used to fail with "Cannot resolve @getpaseo/client/internal/daemon-client".
- On the desktop app, the MCP server runs on the app's own runtime, and AppImage installs use their stable path. If it still cannot start, the error says how to fix it.

### Upgrading from 1.2

- Reload the plugin so it registers the MCP server again, then start a new Claude Code session. A running session keeps the MCP command it started with.

## 1.2.5 (2026-09-23)

- Composer pills appear on agents created after the plugin loaded, and disappear from agents that are gone.

## 1.2.4 (2026-09-23)

- README only: npm version badge and links to the other published Paseo plugins.

## 1.2.3 (2026-09-22)

- The Claude MCP registration follows the plugin to its current install path after an npm or Git update, so agent tools no longer disconnect while the plugin looks healthy.

## 1.2.2 (2026-09-22)

- README only: install examples follow the latest published version instead of pinning one.

## 1.2.1 (2026-09-22)

- Smart Session is published on npm: `paseo plugin install npm:paseo-smart-session`. Installing from npm needs Paseo 0.9 or newer; Paseo 0.8 can keep installing from Git.
- Rebuilding usage history from transcripts reads oversized transcript records in bounded chunks, so a large unread tail no longer uses unbounded memory.

## 1.2.0 (2026-09-16)

Smart Compact thresholds are configurable, so large and small context windows can each compact at a percentage that fits your work.

- Separate compact thresholds for large and small windows, in whole percentages from 1% to 99%.
- Changes save immediately and refresh the live context readings.
- The compact threshold always wins; earlier notice bands move down when needed.

## 1.1.0 (2026-09-11)

The agent asking for a compaction decides whether work continues afterwards, and with what message.

- `request_compaction` takes `continue_after_compaction`, so a finished task can compact without an unneeded continue turn.
- `continue_message` replaces the default follow-up with the agent's own text.
- Leaving both out keeps the previous behaviour: continue and re-read the task state.
- Smart Compact's hook guidance, settings and docs explain the choice.

## 1.0.4 (2026-09-10)

- User-facing text says "Smart Compact" consistently: pill label, toast, settings section, agent tool text and hooks.

## 1.0.3 (2026-09-10)

- Agent tools that need the daemon, such as `budget_status`, work on a managed `paseo plugin add` install. They used to fail with "Cannot find package '@getpaseo/client'".

## 1.0.2 (2026-09-10)

- Smart Session works on password-protected Paseo daemons: usage recording, Smart Compact, context readings, agent tools and the development probe.
- The password is read from `PASEO_PASSWORD`, `PASEO_PASSWORD_FILE` or the standard daemon password file, and is never logged or stored.

## 1.0.1 (2026-09-10)

- Installs correctly from Paseo's Git installer, which could reject 1.0.0.

## 1.0.0 (2026-09-10)

Smart Session runs on Paseo 0.8. Use 1.0.1 instead: Paseo's Git installer can reject this version.

- Built for Paseo 0.8's separate app and daemon plugin entries.
- Usage history, settings, enrolment, hook ownership and compaction records carry over.

### Upgrading from 0.3

- Requires Paseo 0.8 or newer; Paseo 0.7 is no longer supported. Upgrade Paseo before updating the plugin. No data migration.

## 0.3.0 (2026-09-07)

Compaction is always the agent's own decision. Smart Session only asks, at a moment when acting is safe, and the agent answers with its own tool call.

### Smart Compact

- The ask comes from a Claude Code Stop hook, at the agent's own turn boundary rather than mid-work.
- It asks once per session, asks again after another 10 points of growth, and at most three times between compactions.
- It stays quiet while background tasks run, while a compaction is queued, or just after a compaction.
- After a queued compaction lands, the session gets its task state back and carries on. A `/compact` you type yourself is never followed up.
- `defer_compaction` lets an agent decline with a reason and not be asked again for a while.
- `request_compaction` refuses when task state is missing or stale and tells the agent to call `checkpoint` first, which it can do in the same turn.

### Settings and pill

- A master Smart Compact switch, with Enrol sessions automatically, Show the pill and Register the hooks under it, dimmed when it is off.
- The pill has two states, enrolled or not, and is not drawn with Smart Compact off.

### Automatic setup

- On load the plugin adds its four hook entries to Claude Code's settings and registers its MCP server through Claude Code's own CLI.
- It only touches entries that point at its own hooks, never writes a path it has not checked, and leaves a malformed settings file alone.
- It backs up Claude Code's settings file before the first change and never touches the file that holds Claude Code's credentials.
- Turning off Register the hooks removes every entry it added. Without the Stop hook, nothing asks a session to compact.

### Upgrading from 0.2

- The autopilot is gone. The plugin no longer compacts a session on its own when it crosses a threshold; the Stop hook asks and the agent decides.
- Settings migrate on read (the autopilot switch becomes the Smart Compact switch). No other data changes.
- On a managed install, the MCP registration is only written when absent; re-register it after an update if agent tools stop connecting.

## 0.2.0 (2026-09-06)

Super Session is renamed Smart Session. The meter, governor, pill, thresholds and stored history carry on under the new name.

- The sidebar, package, plugin id (`smart-session`), MCP server, environment variables and repository (`tomgrin10/paseo-smart-session`) all use the new name.
- On first start, the plugin moves its data folder from `super-session` to `smart-session`. If both already hold data, it leaves both alone and logs the conflict.

### Upgrading from 0.1

- Remove the old plugin with `paseo plugin remove super-session`, then install `tomgrin10/paseo-smart-session`.
- Replace the Claude MCP registration with `smart-session`, update hook paths to the renamed checkout, and rename any `SUPER_SESSION_*` variables to `SMART_SESSION_*`.
- The old repository URL redirects, and the 0.1 tags stay available.

## 0.1.2 (2026-09-06)

- The composer pill is called Smart compact instead of Auto-compact, so it no longer reads as a switch for Claude Code's own auto-compact. Its tooltip reads Smart compact on, paused or off.

## 0.1.1 (2026-09-06)

- The pill's tooltip shows when you point anywhere on the pill, not only over its icon.

## 0.1.0 (2026-09-06)

First release, then called Super Session: a meter that keeps the plan-usage history nothing else keeps, and a governor that lets an agent see how full its context is and be compacted when it will not lose work.

### Meter

- Records the 5-hour and weekly plan windows every minute from load, whether or not anything is open, because no other tool keeps that history.
- Reads plan usage directly from Anthropic rather than from a cached copy that can be minutes or hours behind.
- Rebuilds 30 days of token spend from transcripts, including subagent transcripts: tokens per day, by hour of the week, by workspace and by model, plus the cache hit ratio.

### Governor

- Three agent tools: how full is my context, what does the plan budget look like, and compact me. Each acts only on the calling agent's own session.
- Claude Code hooks show the agent the same information without it asking, and carry its task state across a compaction.
- Compaction thresholds depend on the window size, not one percentage: 30% of a 1M window is already heavier than 85% of a 200k one.
- Autopilot is off by default. When on, it acts only at a turn boundary, above the threshold, and only when the session's task state is current. A request interrupted by a restart is dropped, never retried.
- A composer pill shows whether the governor is watching the session and switches it on or off. Hide it from the Command Center.

### Data

- Everything is stored under Paseo's plugin data folder, one line per observation, never rewritten. Nothing leaves the machine.
