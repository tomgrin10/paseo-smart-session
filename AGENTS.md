# Repository instructions

## Project

- This is the trusted, unsandboxed Paseo plugin `smart-session` — note the id is `smart-session`
  while the repository and package are `paseo-smart-session`. Minimum supported Paseo is 0.14.0.
- It is three parts in one daemon process: a **meter** that records plan-usage history, a
  **governor** that reads each agent's context occupancy and compacts a session on request, and
  **Session Guard**, which pauses agents at a provider's session limit and continues them after the
  reset. Session Guard was folded in from the standalone `paseo-session-guard` plugin; see its
  section below.
- Check the current plugin docs at `https://paseo.sh/docs/plugins.md` and
  `https://paseo.sh/docs/plugins/reference.md` before changing runtime code.
- `RESEARCH.md` is the evidence base — every capability claim in `PLAN.md` and in the code comments
  points at a section of it. If you discover something that contradicts it, correct it there rather
  than working around it in code.
- Never commit credentials, plan-usage samples, transcripts, task state, daemon configuration, logs,
  or local paths.

## The data is the point

- **Invariant: Smart Session never loses session data, and changes only the files it means to.** Before it changes a
  Claude transcript it writes a full copy, checks the copy's sha256, and never deletes a backup, used or not; only the
  user removes one (a source scan in `history-shed.test.ts` holds every `unlink` to temp names, the lock, second
  names of one file, and subagent files verified in the backup; there is no `rm`). The only files that may change are
  the transcript resolved from the agent's persisted session id and the subagent files that were backed up with it.
  Ambiguity (two records, two transcripts, an unreadable plan) means no change, and nothing is ever deleted by pattern.
  `history-shed.test.ts` fingerprints every file around each step.
- **Invariant: a line written at any moment of a shed or a restore is in the result, or the change is undone with the
  line in place.** A writer the holder scan can't see (a terminal `claude -c`, which opens the file only while it
  writes) may append at any point. The original stays open and keeps a second name until the swap proves quiet; the
  size, mtime and inode check is the last thing before the rename, with no `await` between them; after the rename the
  old file must have no holder and no new byte, or it goes back under its name and anything written to the new file is
  appended after it. Tested by writing through an fd opened before the commit at every step.
- `$PASEO_HOME/plugin-data/smart-session/` holds the only copy of plan-utilization history that
  exists anywhere. `/usage` is a snapshot, Paseo's quota fetcher keeps no store, and Claude Code
  overwrites its cache in place — a percentage of a plan limit cannot be reconstructed after the
  fact. Append, never rewrite; one JSON line per observation; read back defensively so one corrupt
  line cannot cost a month of history.
- The data path is fixed and deliberately decoupled from the install id, so a second install under
  `--id something-else` cannot start a second history. It also means a second install runs a second
  recorder and a second governor over the same files.
- Preserve the on-disk shapes: `usage-YYYY-MM.jsonl`, `context-YYYY-MM.jsonl`, `accounts-YYYY-MM.jsonl`, the account-use
  logs below (`placement-`, `holds-`, `moves-`, `credits-YYYY-MM.jsonl`), `settings.json`,
  `enrolment.json`, `compactions.json`, `state/<agentId>.md`. Migrate rather than break them.
- **Invariant: every usage reading says whose it is (`usage-account-identity`).** The recorder reads only the CLI's own
  Claude login: its `~/.claude` credentials (upstream), its cache (`.claude.json`), and that login's report out of the
  daemon's listing. Paseo 0.16 lists one built-in report per login a session runs on, so under ZeroSub the seats'
  reports sit beside the CLI login's; `cliListing` (`shared/builtin-usage.ts`) picks it by the email's SHA-256 (ZeroSub's
  main Claude account), and with nothing to match only a listing with one built-in report is read. Root cause it fixes
  (2026-11): `legacyListing` named every login's report `claude` and `fromPaseoProviderUsage` took the first, so `paseo`
  rows were sometimes a seat's (weekly resets interleaved between two logins) and every row said `account: null`.
  Each row now carries `login: "cli"` and `accountId` (ZeroSub's id, `claude-main`; null without ZeroSub). Rows from
  before 3.8.0-beta.9 have neither: readers treat them as unknown, never as another account (`account-log.test.ts`).
- **Invariant: a window's reset is never shown as the next reset once it has passed (`past-reset`).** A reading with
  no reset after the held window's reset is a new window not yet started (`segmentBlocks` seals the old block; the
  row says "starts at first use"); a reset that passed with no newer reading is past tense with "no reading since"
  (`windowResetText`); a moment six days or more away names its date (`formatMoment`). Root cause it fixes
  (2026-11): ZeroSub's fresh `five_hour {pct: 0, resetsAt: null}` joined Wednesday's block, so a fresh reading read
  "5h reset · was Wed 3:59 PM", and next Friday's weekly reset read "resets Fri 4:00 AM" on a Friday morning.
- **Invariant: a pace is never measured over less than `MIN_RATE_SPAN_MS` (10 min), and a window's opening counts as
  a 0% reading** (`burnRatePctPerHour`). Whole percents a minute apart read as 20-60%/h, so an account at 1% "ran out"
  within the hour in the pool forecast (`blocks.test.ts`).
- The pool headline names each account once in its hand-off chain, at the first moment it takes work over
  (`poolHeadline`); the simulation still keeps every stream's takeover for the per-account sentences.
- A plan whose readings carry windows but no 5-hour one (Codex here reports only its week) shows "only a weekly
  limit" in place of the session-window blocks (`sessionWindowState` `none`), not "none recorded yet".
- **Invariant: every account shows everything the main account shows (`account-parity`).** One per-account model,
  `Subscription` (`shared/subscriptions.ts`), carries every window under the recorder's ids (`claudeWindowId`: ZeroSub's
  `seven_day_opus` is `weekly_model:opus`), the open window's chart points, 14 days of earlier session windows, Extra
  usage and where the history comes from (`recorded`). The server builds it the same way for every account
  (`buildView`: the main account from `usage-*.jsonl`, the others from `accounts-*.jsonl`); without ZeroSub the CLI
  login becomes the same model (`recordedAccount`). The overview draws every account through one row and one details
  fold (`AccountRow`/`AccountDetails` in `client/subscriptions-view.tsx`); main is just the account with the Main
  name or chip, pinned first. A section with no data says so instead of disappearing. Root cause it fixes (2026-11):
  the chart, earlier windows and per-model caps were drawn only in a "CLI login · history" section fed by
  `budget_status`, while a seat's row had two mini meters though its history sat in `accounts-*.jsonl`.
  `subscriptions.test.ts` holds every account to the main account's `accountSections`. Never "CLI login" in user copy:
  the main account is "Main" (`subscriptionName`), or the person's name with a Main chip (`showsMainChip`).
- Session Guard reads Paseo's listing through `cliOnlyUsage` (`server/guard/usage.ts`): Paseo 0.16 lists every login's
  Claude report as `claude`, and the guard took the first, so a main session could be held or released on a seat's
  numbers (`guard-usage.test.ts`). The CLI login's hash comes from `server/cli-login.ts`, which has no side effects:
  importing the recorder from the guard kept test processes alive.
- **The account-use logs** (`shared/account-log.ts` rules, `server/account-log.ts` writer), append-only monthly JSONL
  beside the others, ids only (agent ids, ZeroSub account ids, flags, times, numbers; never a title, prompt, email,
  generated label or path). Written on the recorder's minute tick from the agent listing and the ZeroSub snapshot it
  already reads once a tick; nothing else is read after the first tick.
  - `placement-YYYY-MM.jsonl`, one row a minute while any Claude/Codex agent is open:
    `{at, accounts: {<accountId>: {running, idle, other?}}, running: [agentId], agents?: {agentId: accountId}}`.
    `agents` (the full map) is written only when it changed and on a process's first row; carry the last one forward.
    Without ZeroSub the key is `claude-cli`/`codex-cli`; an agent ZeroSub can't place is `<family>-unknown`.
  - `holds-YYYY-MM.jsonl`, when Session Guard saves a hold starting or ending (the guard `Store`'s observer, so every
    path that writes a pause is logged): `{at, event: "start"|"end", pauseId, agentId, provider, accountId, windowId,
    reason: limit|quota-failure|idle|demo, pausedAt, resetsAt, nextRoomAt, outcome?, phase}`. After a reload an open
    hold is logged as a start again: dedupe by `pauseId`.
  - `moves-YYYY-MM.jsonl`, when ZeroSub's `state.json` shows an agent's session on another account than a minute ago
    (read only; we don't own ZeroSub): `{at, agentId, family, from, to, reason, openedAt}`; `from` null is a new
    placement; `reason` is ZeroSub's binding source (`pace`, `auto`, `balance[:<selectionReason>]`, `thread`, `user`),
    else `limit` when `from` was limited, else `unknown`. A process's first tick is a baseline, so a move during a
    reload gap is missed. `pace` is only the old fork's (history by Dec 2026); ZeroSub 1.31 binds `balance:*` for an
    agent it spread and `auto` for a failover at a limit, its own pacing moves and `move_before_limit` alike.
  - **Invariant: an `auto` move is not a forced one.** Only a move after a limit hold (or off an account whose
    `limitedUntil` was still ahead, `reason: limit`) was forced. Root cause it fixes (2026-11): the placement shadow
    counted every `auto` row as forced, so ZeroSub's pacing moves before any limit read as limits it failed to see.
  - `credits-YYYY-MM.jsonl`, per ZeroSub account (the CLI login included) when its Extra usage, credits or limit state
    changes: `{at, accountId, family, fetchedAt, extraUsage: {enabled, spend, limit, currency}|null, credits: {balance,
    unlimited}|null, limitedUntil, limitKind, signedIn, disabled}`; money in minor units.
  - `decisions-YYYY-MM.jsonl`: written by the Smart placement shadow in the 3.8.0 betas, removed before 3.8.0. Old
    files stay on disk; nothing writes or reads them.
  - Read back with `readAccountLog`, which skips a torn line or a row without a valid `at`.
- **The Accounts report: how well the accounts were used (`accounts-report`).** `shared/accounts-report.ts` is pure and
  deterministic (no clock, file or setting inside; `accounts-report.test.ts` uses small fictional histories);
  `server/accounts-report.ts` reads the logs, `smart-session.accounts.report` serves it (cached 5 min) and
  `smart_accounts_report` gives an agent the same report as text (`reportLines`). Rules:
  - Demand is counted in points, 1% of one standard account's week (`settings.accountsReport.sizes` scales a bigger
    plan): each account's weekly increase × its size, plus Session Guard hold time × the burn rate before the hold, plus
    Extra usage time × the burn rate before the limit. Whose readings are whose follows `usage-account-identity`: the
    main account is only `login: "cli"` rows, or `src: "upstream"` rows from before the labels (`trustedMainRow`);
    the `paseo` source mixed logins and is never read here.
  - The replay places that demand on N-1, N and N+1 accounts in the order ZeroSub 1.31 ranks them for a new agent
    with "Spread new agents across accounts" on (`zerosubRanking`, its `paceScore` and `mostAvailable` at v1.31.0:
    under the 5-hour gate and under 90% of the week first, then the lower of max(5-hour use projected an hour
    ahead, weekly use ÷ share of the week gone)). No agent is pending in the replay: its state is current each step.
    When ZeroSub's ranking changes, re-model `zerosubRanking` and rename `REPLAY_POLICY`; never label a stale model
    as today's behaviour. Add, drop and keep are judged against the accounts there now, each present for the whole
    window (`presentAllAlong`; an account added mid-window counts as there all along). `replay.historical` replays the
    accounts as they joined and only describes what happened; it never drives a suggestion. The replay is fluid (work splits and moves
    for free), so it is a lower bound on waiting for every account count alike; compare counts, not absolutes.
  - A reading stands for 6 h (`CARRY_MS`); past that an account is unknown, never at a limit, never room. An account
    added later is not room before its first reading. Waiting exists only since the holds log began, and the page says
    so ("waiting measured since"). A misplaced stretch from before the moves log has cause `not-logged`, never a guess;
    a stretch that runs into the moves log's start is split there.
  - **Invariant: "Switch earlier" stands only on stretches with a known cause.** Its hours, its stretch and its
    threshold count only stretches after moves were logged; a `not-logged` stretch never makes it, headline or not
    (the per-account Misplaced metric still counts every stretch). Root cause it fixes (2026-11): the headline cited
    a stretch from before moves were logged, "likely cause: … unknown", which nobody could act on.
  - **Invariant: `pacing-off` keys on what ZeroSub writes now.** A stretch's cause is `pacing-off` only when no move
    row in the week before it shows spreading (`spreading`: `pace` or `balance[:*]`); `auto` never counts. Root cause
    it fixes (2026-11): it keyed on the old fork's `pace` only, so once those rows aged out every stretch said
    "pacing was off" while 1.31's spreading was on.
  - **Invariant: the replay never counts an account as room before its first reading** (`ReplaySpec.from`). Root
    cause it fixes (2026-11): `specOf` started an account added mid-period as empty and usable from the period's
    start, so with a seat added two days ago the report replayed 14 days with it and showed no waiting.
  - An account with fewer than two full weekly windows is never suggested for dropping; it shows "verdict on <date>".
    It is "new" only when its first reading came after the family's history began (more than `CARRY_MS` later); one
    there from the first readings just lacks history ("Not enough history yet"). The verdict date lives in the
    suggestion's title, never repeated in its body. Every span the report names (the replay, the page's basis line,
    the text header) is `historyDays`, the days the readings cover, so a history younger than 14 days reads alike.
  - **Invariant: the page and `smart_accounts_report` say the same words.** Suggestions, the basis line
    (`reportBasis`) are built in `shared/` and only drawn by the client. Root cause it fixes (2026-11): the client had
    its own sentence for a report line, which said "placed 0 of 0 new sessions elsewhere" and left out what the text
    reported.
    While one added mid-window awaits its verdict, "add" never fires: the report says how much of the waiting that
    account alone would have covered and its verdict date. Every suggestion carries its numbers and its data window.
    One is shown: add, then use-better, then drop, then keep.
- **No placement of our own.** ZeroSub picks each new agent's account and moves idle agents off a paced account
  (1.31's "Spread new agents across accounts"); Session Guard moves a session only through `move_before_limit`. Smart
  placement (a shadow rule beside ZeroSub, and a live mode) was removed before 3.8.0: it disagreed with ZeroSub's
  spread on a third of new agents, its 5-hour lever never fired, and two rebalancers fight. A `placement` key in an
  old `settings.json` is ignored and dropped at the next save. Ideas for placement go to ZeroSub.
- **`window-usage.json` (`window-usage`): the main account's open 5-hour window at API prices**, for another plugin to
  say what part of the window its own calls took (Follow-up's usage page reads `costUsd`). `shared/window-usage.ts`
  rules, `server/window-usage.ts` writer, run from the recorder's minute listing (`noteWindowUsage`; no read or call
  of its own). `{v, at, account, pct, resetsAt, since, costUsd, seen}`: each agent's lifetime `totalCostUsd` is kept
  in `seen`, and only its increase while on the main account adds to `costUsd`; the first state counts nothing
  (`since` is then), an agent not in `seen` adds all of its cost only when created at or after `since` (the listing is
  paged at 200 and leaves archived agents out, so one that comes back is not new), a cost that went down starts over, a new window (reset
  moved by over 10 min, or passed) starts at 0. Rewritten whole (temp name, rename), only when it changed. It counts
  Paseo agents only: a model call that isn't one (a plugin's own CLI call) isn't in it (`window-usage.test.ts`).
- `server/store.ts` owns the one-time v0.1 `super-session` to `smart-session` directory migration.
  The old name is allowed only in that migration, its regression tests, and upgrade documentation.

## Code boundaries

- Keep `index.client.tsx` and `index.server.ts` focused on contribution wiring.
- `client/`: React Native UI and client hooks. Use `theme.colors` for text and backgrounds and
  `layout.compact` for responsive spacing.
- `server/`: Node APIs, filesystem access, daemon connections, backend behaviour.
- `shared/`: Zod RPC contracts and plain values safe in both runtimes.
- Paseo compiles the two runtime entries independently. `check-bundles.mjs` guards those directory
  boundaries and registration contracts.
- Add nothing to `dependencies`. The server bundle must compile with no installed packages or
  `paseo plugin add` breaks; `server/daemon.ts` assembles its specifier at runtime and borrows
  Paseo's own daemon client from the host for exactly that reason — which also keeps the protocol
  version identical to the daemon's. `check-gitinstall.mjs` enforces it.
- Every direct daemon connection, including `server/daemon.ts`, `server/hooklib/daemon.mjs` (what `mcp.mjs` and
  `hooks/publish-as.mjs` use), and `probe.mjs`, must pass
  the password from `server/daemon-password.mjs`. Resolution order is `PASEO_PASSWORD`, then
  `PASEO_PASSWORD_FILE`, then `~/paseo-hub/secrets/daemon-password`. Never put the password, its file
  contents, or an underlying filesystem error into logs or error messages.
- **Invariant: the daemon URL is always one valid address (`daemon-listen-list`).** Paseo accepts several
  comma-separated `daemon.listen` addresses; `daemonUrlFromListen` (`server/hooklib/daemon-url.mjs`, used by
  `server/daemon.ts` and `server/hooklib/daemon.mjs`) picks a loopback one, else the first, maps a wildcard host to
  loopback, and falls back to the default for anything unparseable. Root cause it fixes (2026-12, issue #81): the
  whole list went into `ws://<listen>/ws`, every governor and recorder tick threw "Invalid URL", and nothing compacted
  (`daemon-url.test.ts`).
- `mcp.mjs` is spawned directly by Claude Code from the plugin's own Git checkout, not by Paseo, so
  it has no module graph to borrow `@getpaseo/client` from the way `server/daemon.ts` does. Its
  `loadDaemonClient()` falls back to resolving the client from the `paseo` CLI found on `PATH`, since
  that install always has it. `check-mcp-resolve.mjs` proves this against a Git install with no
  `node_modules` of its own — this broke in production on the VM before that check existed.
- The desktop app keeps `@getpaseo/client` inside `app.asar`, which plain `node` cannot read, and its
  `paseo` is a shell wrapper with nothing to resolve from. So when the plugin runs under Electron,
  `server/install.ts` registers `mcp.mjs` on that same executable (`$APPIMAGE` for an AppImage)
  with `ELECTRON_RUN_AS_NODE=1`, and `mcp.mjs` resolves the client through `process.resourcesPath`.
  This broke on macOS after an app update; `check-mcp-resolve.mjs` covers that layout too.
- **Invariant: every way an agent or a hook runs a daemon-backed script reaches the daemon on the desktop app.**
  `launcherFor` (`server/hook-path.ts`) is the one rule for that runtime: `mcpDefinition` registers the MCP server
  with it, and `pointShimsAt` records it in `current.json` (`runtime: {command, env}`, only under Electron). The shims
  of `NEEDS_DAEMON` (`mcp.mjs`, `publish-as.mjs`) started by plain `node` run their script on it instead (same args,
  stdio and exit code; `SMART_SESSION_ON_RUNTIME` stops a loop; a runtime that is gone runs in-process as before), and
  the detached notice prints `bridgeCommand` (`server/hooklib/runtime.mjs`): `ELECTRON_RUN_AS_NODE=1 '<app runtime>'
  '<shim>'`, single-quoted, or `node '<shim>'` elsewhere. Other hooks stay in-process. Root cause it fixes (3.7.0): the
  notice said `node "<shim>" call ...`, which can't load the app's client, so every daemon-backed tool failed through
  the bridge, and the `publish-as` hook failed the same way (`bridge-runtime.test.ts`, a fake app layout).
- `mcp.mjs` refuses arguments a tool's schema doesn't take, and missing required ones (`argumentProblem` in
  `server/agent-tools.mjs`; exit 2 for `call`, a tool error over stdio): `{"continue": false}` to `request_compaction`
  was ignored, so it compacted and then started another turn. Native tools are checked by Paseo.
- **Invariant: one held daemon connection per process, closed in teardown (one-held-daemon-connection).** Every
  daemon call goes through `withDaemon`, which runs on `sharedDaemon`'s one connection (`server/daemon.ts`;
  `openDaemon` is the only place a `DaemonClient` is built). It reopens only after a real drop (the client's
  connection status, or a failed call on a socket no longer `connected`), with backoff after a failed open, and is
  replaced after `SHARED_CLIENT_MAX_MS`. Session Guard holds its own (opened on its first call for quota
  protection or an observed turn eligible for transient recovery), so its teardown can't cut a governor delivery.
  A held socket keeps the event loop alive, so `closeDaemon` runs last in `index.server.ts`'s teardown; otherwise "Stopping plugin" hangs and reload wedges for the life of the
  daemon. Every other timer and resource is released through `shared/lifecycle.ts`; `check-teardown.mjs` enforces
  both. 2026-11-18 live: a WebSocket per call meant about 13-17 hellos a minute; `daemon-connection.test.ts` pins 20
  calls to one connection.
- `server/install.ts` writes to `~/.claude/settings.json`, which the plugin does not own. It may only
  add, update or remove entries whose command points at one of our `hooks/*.mjs`; it must never
  write a path it has not confirmed exists, must not write at all when reconciling changes nothing,
  and must leave a malformed file alone rather than rewriting it from a partial parse. A symlinked settings.json is
  written through to its target (`writeTarget`), never replaced by a copy (`install.test.ts`). MCP
  attachment goes through `server.before("agent.session_open")`. Never register globally: a user-scope
  entry starts `mcp.mjs` in every Claude session on the machine. `server/mcp-registrations.ts` removes an
  older version's entry from every Claude and Codex home Paseo launches with (defaults, provider `env`,
  ZeroSub's homes), backing each file up first, and only from an install Paseo actually loads (never from a
  check's sandbox). Never edit `~/.claude.json`, which holds credentials: removal goes through
  `claude mcp remove` with `CLAUDE_CONFIG_DIR` pointing at the home.
- Nothing outside the plugin names an install directory: Paseo installs every update into a fresh
  one and deletes the old, which on 2026-11-09 left every hook failing with MODULE_NOT_FOUND for
  hours. `server/hook-path.ts` writes shims into `plugin-data/smart-session/hooks/` (the three hooks
  and `mcp.mjs`) that read `current.json` beside them and `import()` the real script, exiting 0
  silently when it is missing; `settings.json` names only those shims, each behind `if [ -f … ]`.
  The stdio MCP server and the bridge the asks name use the same shims. `resolvePluginDir()` picks
  the install whose `package.json` version is the running bundle's (`shared/version.ts`), because
  the bundle is evaluated from a string with no path of its own and `config.json` can still name the
  previous install mid-update. `install-on-load.ts` re-checks the pointer every ten minutes (stats
  only). `hook-path.test.ts` simulates the update.
- The load-time call lives in `server/install-on-load.ts`, not in `server/install.ts`. Importing the
  reconciler must stay free of side effects, or a test that imports it writes to the machine's real
  Claude Code settings — which is not hypothetical; it happened, and `install.test.ts` has the
  regression test for it.
- `hooks/*.mjs` and `mcp.mjs` are dependency-free Node scripts run by Claude Code, not by Paseo. The libraries
  they share with the server bundle (`context.mjs`, `asks.mjs`, `pointer.mjs`) live in `server/hooklib/`,
  because Paseo's compiler only bundles `client/`, `server/` and `shared/`; `hooks/` keeps re-export shims.
  They must stay runnable with no `node_modules` and must never fail the turn they are describing:
  wrap bookkeeping in `try`/`catch` and stay silent rather than erroring.
- `server/hooklib/pointer.mjs` owns the exactly-once handoff between `PostCompact` and `SessionStart`.
  `PostCompact` is **not** in Claude Code's `hookSpecificOutput` union, so anything it returns there
  is rejected wholesale and injects nothing (`RESEARCH.md` §3.3); it records and queues, and
  `SessionStart` with `source: "compact"` speaks. The two fire milliseconds apart for the same
  compaction, so the delivered-marker check is load-bearing, not defensive.
- Enrolment is resolved in `server/settings.ts`: an explicit answer in `enrolment.json` outranks the
  state-file inference in both directions. Toggling is read-modify-write over one file, so it goes
  through the serializer — concurrent toggles otherwise lose one another.
- **Invariant (`client-no-full-listing`): the client bundle never opens a full agent or workspace listing on mount;
  it reads the host's client state.** On Paseo 0.20+ (`hostAgentState` in `client/host-agents.ts`: `addComposerPillItem`,
  `ComposerPill` and the `useAgent`/`useAgents` hooks, all feature-detected) the pill is one `addComposerPillItem`
  that the host mounts per visible composer, and it and the row badges read the host's replica-backed agent state.
  The one field that state lacks, an agent's `lastUsage`, comes two ways, newest reading wins (`client/agent-usage.ts`).
  **Pushed:** while a pill is visible it subscribes to `smart-session.context.usage` (`shared/context-push.ts`; one
  subscription per agent, released when the last pill of that agent hides or unmounts). The server re-sends the reading
  the recorder's existing minute tick already took (`contextHub.publish` right after its one `readAgents`), only when
  that agent's reading changed (`server/context-push.ts`). It never reads the daemon for it, and it has no timer.
  **Read:** one `agents.ref(id).refresh()` for that agent when its pill mounts, when its turn ends (so the final value
  shows at once, not up to a minute later) and when its popover opens (`readsUsage`). An older push never replaces a
  newer read. Between readings the ring shows the last one: during a turn it moves in steps of up to a minute; at turn
  end it is exact. A daemon without plugin subscriptions (before 0.17.1) refuses the subscription, and only the reads
  remain. No poll anywhere: `agent-usage.test.ts` fails on a timer in these files, and `context-push.test.ts` fails if
  the push makes its own daemon read. Anything else that truly needs a whole list opens it only while that UI is shown
  and releases it when it closes. Root cause it fixes (2026-12-15): every app open sent `agents.list({ subscribe: {} })`
  for the composer pills, a full directory download (358 KB at 760 agents) on the same socket and daemon thread as the
  workspace being opened, while Paseo's own lists came from its cache. `check-bundles.mjs` runs the client as a 0.20+
  host and fails on any `agents.list` or `workspaces.list`; `agent-usage.test.ts` and `context-push.test.ts` pin the one-agent read, the push and that nothing polls.
- **Invariant (`push-before-poll`): a client reading the server can push is pushed, and polled only while it can't
  be.** The display document (`smart-session.display.feed`, from the server's settings subscription) and the guard
  status (`smart-session.guard.status-feed`, after each governor pass and each action; `checkedAt` alone pushes
  nothing) and what else the open app keeps on screen (`smart-session.app.feed`: enrolment, ZeroSub's subscriptions,
  the budget and the usage cards, one subscription opened after the next paint, each event only the parts that changed; `server/app-feed.ts`, `client/app-feed.ts`; told
  by the writes, by the governor's 15 s tick for task state agents write themselves, and by the recorder's minute tick,
  which hands on its own listing) are served by `ValueFeed`/`serveFeed` (`server/feed.ts`: one read per change, pushed only to subscribers whose
  last value differs, no timer). The client opens each through `openFeed` (`client/feed.ts`): while it is acknowledged
  the poll is off; when it closes (a plugin reload restarts the worker) or the host refuses it (before 0.17.1, or an
  older worker mid-reload) the client reads at once, polls as before and subscribes again (1 s for 15 tries, then
  backing off to 30 s). A feed brings the first value itself, so nothing is read at the start (`FEED_FIRST_MS` without an
  answer and it is). The chat's pause card reads the bundle's one status store (`client/guard/status.ts`), never a
  poll of its own. Root cause it fixes (2026-12-16): the sidebar row and every live pause card in view each read the
  server every 5 s while the app was open, though both values change only on a write or a pass. And (2026-12-29) every
  call to a plugin opens a daemon connection of its own on Paseo 0.23, so the three smaller polls cost more than what
  they read. `push-feeds.test.ts`
  runs the real feeds over a fake host: a change shows with no poll RPC, also after a reload, and the fallback polls;
  `guard-host.test.ts` ("push-before-poll") pins what the guard pushes.
- `client/agents.ts` owns the agent directory older hosts (before 0.20) still need, because a registration per agent
  needs every agent's workspace. It must be an owned `agents.list({ subscribe: {}, signal })` observation; bare
  `agents.subscribe()` only listens locally and does not discover new agents (`RESEARCH.md` §5.1). Do not open a
  second one for a new pill: `check-bundles.mjs` asserts the observation is released exactly once.
- `client/pill.tsx` owns Smart Session's one composer pill, `client/pill-view.ts` what it says (plain
  functions, tested in `pill.test.ts`), `client/pill-store.ts` its Smart Compact state and
  `client/guard/status.ts` its protection state (one `smart-session.guard.status` reading per bundle, pushed or polled: `push-before-poll`). Pill state lives in
  a module-level store because the pill, its popover, the Command Center item and the screens are
  all in the one client bundle; that is what makes a toggle redraw immediately instead of waiting out
  a poll. A registration bakes in the workspace and cannot be patched, so an agent that moves
  workspace needs a new one, and one that closes must be dropped. The pill is a context ring (the
  arc is the session's context, the ticks its two compact lines, muted when the session is not enrolled)
  with the percentage as its label; context comes from the agent's `lastUsage` (on 0.20+ pushed from the server's minute
  reading and read at mount, turn end and popover open, above; before 0.20 live from the shared agent directory). Pressing it opens `client/popover.tsx`: context,
  compact lines, task state, last compaction, the enrolment switch and the per-session **Pause at the
  limit** switch. While this process governs a pending pause for the session, the pill becomes the
  pause (amber glyph, "Resumes 5:58 PM") and its popover leads with it; that pill is registered even
  when the pill is hidden, so it goes on the host's own client, not through `button-visibility`.
  Only update `label`/`title` on change; a new `behavior` remounts an open popover. The label is a
  clock, not a countdown, for the same reason. There is no second pill: `check-bundles.mjs` refuses one.
- Views are screens, not surfaces: `addScreen("overview")` titled **Smart Session**, which holds the
  paused sessions (`params.focus = "paused"` opens it at that list), plus `paused-sessions`, kept as
  the overview opened at that list so old links still land, and the `addSidebarHeaderItem` row
  (trailing the session window's use, or the paused count from the status reading through
  `client/live.ts`). Settings are one screen, id `smart-compact` (the old first page's id, so links
  to it still land), titled **Settings**; ids live in `client/screens.ts`. `check-bundles.mjs` refuses
  `addSurface`, whose header shows the raw id, and a second settings screen.
- The feature keeps its name: where it is named as a feature (the settings section and its main
  switch, the overview's feature row, the popover's protection part, README and docs headings) it is
  **Pause at the limit (Session Guard)**; tight spots (pill title, chat card, toasts) may say
  "Pause at the limit", but the popover's protection part always shows "Session Guard". Don't call
  it "formerly" anything. Command Center items all start with "Smart Session"
  (`client/commands.ts`) and keep the old keywords ("guard", "session guard").
- Every ZeroSub subscription: `server/subscriptions.ts` keeps each new ZeroSub reading of an
  account other than the CLI's Claude login (which the recorder already measures) in
  `accounts-YYYY-MM.jsonl`, shaped like a usage sample plus `accountId`/`family`, keyed by ZeroSub's
  account id and never an email; it serves `smart-session.subscriptions` and `budget_status`'s
  optional `pool`. `shared/subscriptions.ts` holds the rules (`subscriptions.test.ts`): neutral names
  ("CLI login", "Account N") unless the person named the account, each account's work as its own
  stream that moves to ZeroSub's pick (an account under its 5-hour gate first, then the lowest peak, then the default,
  the CLI login, the oldest) when it fills, resets refilling windows, and stale readings (> 30 min)
  adding no pace. Rows, the lead, the runway and the popover all read their times from that one
  simulation, so they never disagree. `client/subscriptions.ts` is the one poll; without ZeroSub
  (or with a single login) every view stays as it was.
- The usage source registers only the Claude provider hint, since it discovers only Claude accounts. Reports preserve their reading time in `observedAt`; known session and weekly windows carry `durationSeconds`.
- Paseo 0.16's usage card (`shared/usage-source.ts`, `server/usage-source.ts`): one source, `smart-session`, never
  `claude`. Invariant: **Paseo's own Claude card is shown only when it may know something ours doesn't.** Ours takes
  the newer of ZeroSub's reading and the built-in's for the login (`shared/builtin-usage.ts`; read from the daemon's
  cache in our fetch, never `forceRefresh` on a `claude:*` id; logins matched by email SHA-256 in memory only), and the
  recorder's minute listing refreshes our report when the built-in moved on. Beside ours, the built-in card steps
  aside when both show the same numbers, or when it shows a reading the server knows ours is at least as new as
  (`supersedes`: a 429's last good reading, a window whose reset passed). 2026-11-11: an errored built-in card stayed
  beside ours because only equal numbers hid it. The hide (`client/usage-hide.ts`,
  rule in `shared/usage-hide.ts`) never waits on an RPC: a CSS grace animation holds the built-in back ≤1.5 s, then it is
  decided synchronously from the DOM. Prove a change frame by frame (requestAnimationFrame), cold and from cache.
- `shared/forecast.ts` turns a window reading into its moment: when it resets, when it runs out at
  this pace (the last half hour for the session, the window's own average for a week), and the
  per-hour pace that would last. Every view and `forecast.test.ts` read the same rules. Charts in
  `client/charts.tsx` are drawn with Views (plugins get no SVG library; the host `Icon` draws the
  square ring); magnitude is neutral ink, and amber/red mean a limit will bite or did.
- `client/chat.tsx` turns Smart Session's own MCP calls (`mcp__smart-session__*`, `smart-session.*`, and natively
  `mcp__paseo__smart_*`, `paseo.smart_*`)
  into one-line rows and the messages it sends (the agent's `/compact`, the continuation, Session
  Guard's continuation and Resume now) into cards. The parsing is in `shared/chat.ts` and tested in
  `chat.test.ts`; change it with the strings in `shared/governor.ts`, `mcp.mjs` and the guard engine.
- Command Center and sidebar icons go through Paseo's `resolvePluginIcon`, which **throws** on an
  unknown Lucide name and takes the whole contribution with it. Verify a name exists before using it.
- User-facing copy calls this **Smart Compact**, never "auto-compact". Claude Code ships a feature by
  that name with its own thresholds, and borrowing it makes the pill read as a switch for that one.
  `RESEARCH.md` §4.1 and `PLAN.md` do mean Claude Code's feature when they say auto-compact; leave
  those alone.
- **Compaction is agent-mandated, with one last resort.** Nothing in this plugin may decide that a session should be
  compacted, except the last resort below; `queue.add` is reached only from an agent's `request_compaction`, a person,
  the one setting a person turns on for it, "Compact before the prompt cache expires" (`idle-cache`, below), and the
  last resort (`last-resort`) for a session whose auto-compact Smart Session took over. The ask
  lives in the hooks and rides the agent's own turn. There are two lines per window profile
  (`compact` and `now` in `shared/thresholds.ts`, mirrored in `server/hooklib/context.mjs`): past the lower,
  end-of-turn line `hooks/ask-compact.mjs` asks on `Stop`; past the upper, mid-turn line
  `hooks/context-threshold.mjs` asks on `PostToolUse`, mid-turn, once per compaction epoch and again
  only after a deferral runs out. Both go through `hooks/ask.mjs` (text and guards) and
  `server/hooklib/asks.mjs` (ledger), so they never disagree about whether to speak. A saved settings file
  without `now` keeps its `compact` as the lower line and gains the default distance above it.
  User-facing words for both lines live in `shared/compact-lines.ts`.
- Smart Compact says at most two things of its own to an agent, and `sendToAgent` has exactly two call sites (both in
  `server/compaction-tick.ts`, through the tick's `io`): the `/compact` the agent asked for (or an `idle-cache`,
  `last-resort` or `full` one, through the same queue row and send), and, when that agent
  requests one, a continuation message after it lands. The third send is not its words: the messages a full
  conversation refused, sent again as they were (`resend`, `never-stuck-full`). Anything else it needs to hear comes from a hook. Adding a third is a design change, not a
  patch — if you think you need one, check `RESEARCH.md` §3.4 first, because it probably records why
  the hook route you are about to reimplement does not work. Session Guard's messages are separate
  and are listed in its own section.
- The optional continuation exists because no hook can restart a task after a compaction. The agent
  chooses whether to send it and may supply its exact text; omission preserves the state-aware
  default for compatibility. It is sent only for queue-originated compactions, so a `/compact` a
  person typed is never overridden.
- **Invariant: a confirmed compaction's continuation is never silently dropped.** A compaction the session's
  PostCompact/SessionStart:compact hook recorded after delivery is confirmed at once, whatever the agent is doing (the
  token-drop check still needs idle). From then its continuation is owed (`continuationOwed`, read from the queue, so
  a reload or a long turn doesn't lose it) until one of three things: the governor sends it at the next idle moment;
  a prompt that reached the session first carries it as `additionalContext` (`hooks/continuation.mjs`, on
  `UserPromptSubmit` through `detached.mjs`: "answer this message first, then carry on"); or `CONTINUATION_CAP_MS`
  (2 h) after the compaction passes, when it is dropped and logged. Whoever creates
  `continuations/<requestId>.json` (exclusive create, `server/hooklib/continuation.mjs`) delivers it, so the hook and
  the governor never both do; only the agent's newest delivered compaction can owe one (`supersededBy`; an older owed
  row is dropped as `stale`: beta.19 sent an agent two after its install); the queue records which (`resumedVia`: `sent`, `queued`, `prompt`, `stale`) and the popover's
  Last compaction says it (`continuationNote`). Only queue rows owe one: a `/compact` a person typed is followed by
  nothing, and a hook record more than `LANDS_WITHIN_MS` after a delivery the governor never saw land doesn't confirm
  it. Root cause it fixes (2026-11-23): landing was checked only while the agent was idle, within 5 minutes of
  delivery; a person's message right after the compaction kept it busy, the watch ran out, `settleUnlanded`
  confirmed it from the hook's record and the continuation was never sent (`continuation.test.ts`).
- **Invariant (`a-running-compaction-is-waited-for`): a delivered `/compact` is not given up while its session is
  busy**, for up to `LANDS_WITHIN_MS` (15 min); at rest with nothing compacted, five minutes. A conversation of 600k
  tokens takes five to six minutes; given up, it reads as never compacted and the continuation it owes is dropped.
  Root cause at `GRADE_WINDOW_MS` (`server/compaction-tick.ts`). Test: `continuation.test.ts`.
- **Invariant (`sends-never-replace`): nothing Smart Session sends an agent replaces a turn that is starting or
  running.** Every send in `server/` goes through `sendQueued` (`server/send-queued.ts`): Smart Compact's two, Session
  Guard's (`guardSend`), the silent-jobs and moved-work messages and a bug report. It sends `activeTurnBehavior: "queue"`,
  which starts at once on an idle agent, else waits for the turn to end, in order, a slash command alone. A sender that
  isn't an agent may queue from Paseo 0.18.2; before that the host refuses before delivering anything, and only on that
  refusal (`refusesQueue`) it goes out the older way: `steer` for text, nothing for `/compact`, which can't be steered.
  Any other error is never sent again. publish-as talks only to the helper it created and is the one exception. Root
  cause it fixes (2026-12-23): a plain send is Paseo's `interrupt`; the `/compact` arrived while the turn a person's
  first message started was still starting, replaced it, and the message was lost. Tests: `sends-never-replace.test.ts`.
- **Invariant (`queued-compact-taken-back`): a `/compact` never waits in Paseo's queue, where nothing checks it again.**
  When a turn got there first, the next tick withdraws it and then its continuation (`takeBack`), and the request is
  `pending` again with `recoveredAt`: it goes out at the next idle moment, or is settled unsent when the session was
  compacted meanwhile. One that is starting can't be withdrawn and is left alone. After `TAKE_BACK_LIMIT` it fails.
  Its continuation is queued too: a steer behind a queued `/compact` releases the whole queue and replaces the turn.
- **Invariant (`queued-continuation`): on a daemon that holds a steered message through a compaction, the continuation
  goes right behind the `/compact`, once, and never as a second one.** Paseo 0.17.0+ (`queuesContinuation`, from
  `server_info.version`; unknown, a 0.17.0 prerelease or older keeps the idle route exactly) holds a steer until a
  running `/compact` ends (`RESEARCH.md` §3.6.1). In the tick that delivers the `/compact`, the governor claims the
  continuation (`queued`) and sends it queued, or before 0.18.2 with `activeTurnBehavior: "steer"` (never without either: Paseo sends a plugin's
  plain message as `interrupt`, which cancels the compaction). It is the same second message, through the same send
  (`sendContinuation`). It is written before anyone knows whether the compaction lands, so its default text reads right
  either way (`queuedResumeInstructions`); the agent's own text goes as is. The claim keeps the idle route and the prompt
  hook out; a cancelled request's retry carries no continuation (`retryRequest`); and `hooks/cancelled.mjs` never takes
  the queued continuation for the message that replaced the turn (`isQueuedContinuation`), so a Stop stays a Stop.
  Only queue rows get one. Tests: `continuation-queued.test.ts`.
- **Invariant (`never-stuck-full`): an agent whose turn failed because its conversation is full is compacted at once, by
  itself, and then hears every message it refused, once each, in order, from whoever wrote it. If that can't be done,
  the person is told once.** Three parts:
  - **Before:** the hard limit (`settings.hardLimitPct`, default 90%, any window). It caps `lastResortLine`, and past it
    `hooks/context-threshold.mjs` tells a managed agent still in its turn to end it now, again at each further percent,
    deferral or not. The `/compact` goes out when the turn ends, like every last-resort one.
  - **After:** `agent.turn_ended` with an error `conversationFull` knows (`shared/full.ts`; the list and its examples are
    word for word Follow-up's `shared/full-words.ts`, change both) → `recoverFull` (`server/full.ts`) queues a row
    `origin: "full"`; the recorder's minute pass finds one whose event was missed. What it refused is read from the
    timeline (`planFull`), again right before the `/compact` goes out: messages with nothing after them but that error.
    A message the agent had begun to work on is carried on by the continuation instead; Follow-up's Retry and batches
    are nobody's message. Their texts wait in `resend/<rowId>.json` (0600), deleted once sent. Each goes out with a fixed
    id per row, and Paseo delivers an id once, so a crash repeats none. No continuation is queued behind this
    `/compact`: if it fails, that would only be refused too. At most `FULL_LIMIT` an hour per agent.
  - **Who does it:** whoever compacts sends the messages again. If the conversation was compacted since the failed turn,
    the row settles as done with nothing of ours sent. Follow-up reads `handlesFull`/`handlesFullFor` at the top of
    `compactions.json` and the row (`createdAt`, `state`, `confirmedAt`, `error`, `resend`), and shows its own card only
    when a row failed or none came: those names are a contract. So is Follow-up's `follow.full-conversation` ({ agentId } →
    { card, compactIds }): the chat says a failure itself unless `card` is true. The refused messages are kept after a
    failure (`failedOwing`): when somebody's `/compact` works later they go out then, unless its id is in `compactIds`.
    While Follow-up can't be asked nothing is guessed: it is asked again, and after an hour the person is told.
  - One agent's trouble stays its own: a timeline that can't be read is logged, the other rows go on, and after
    `UNREAD_MS` that row fails (`reading` in the tick).
  - A request dropped after `LOST_CAP_MS` is said in the chat (`sayInChat`, a `compaction-notice` row), never silent.
  - Codex has no hooks and compacts outside any turn: only its timeline rows say how it went (`compactOutcome`).
    A failed one also reads `completed`, with the error right behind it. Full, Codex also compacts itself on the next
    message and answers only that one; what it had refused before is still sent again (`FullPlan.left`).
  Root cause it fixes (2026-12-23) is at the code. Tests: `full.test.ts`, `hooks.test.ts`, `owns-compaction.test.ts`.
- **Invariant (`idle-cache`): "Compact before the prompt cache expires" compacts an idle session once per idle spell,
  inside its cache's last minute, and only what the person turned it on for.** Off by default (`settings.idleCompact`,
  `shared/idle-compact.ts`). The idle spell starts at the session's last main-thread turn end, which the `Stop` hook
  records with the cache lifetime read from the last usage's `cache_creation` (`turn-ends/<agentId>.json`,
  `server/hooklib/turn-end.mjs`; a turn that wrote no cache keeps the previous lifetime; unknown is 5 minutes; the
  setting can force 5 min or 1 h). The tick (`server/idle-compact.ts`) reads it from disk every pass, so a reload re-arms
  it; it queues a row (`origin: "idle-cache"`, no continuation) only between `IDLE_MARGIN_MS` (60 s) and
  `IDLE_LAST_CHANCE_MS` (15 s) before expiry, for an idle, enrolled, unarchived Claude session that is not a publish
  helper, not held by Session Guard (unreadable guard state holds everyone), not waiting on background tasks, has had no
  message since that turn end, is at or above `minTokens` (100k), has no row pending or in flight, and has no `/compact`
  delivered since that turn end (that is "once per spell", read from the queue). It keeps `request_compaction`'s state
  rule, measured at the turn end: a state file written within `freshStateMinutes` of it. The row is delivered in the
  same tick; one not sent in its minute is dropped (`IDLE_SKIPPED`), never kept for a later idle moment, and a cancel is
  never retried (`retryVerdict` `idle`; the hook mirror tells the agent so). Tests: `idle-compact.test.ts`.
- Deliver only at a turn boundary, only when task state on disk is current, and never send a second `/compact` for one
  that may have run: it is destructive and not idempotent. A send a restart cut off is re-queued only after checking
  it didn't run (below). A `/compact` Claude Code reports cancelled is different: no compaction ran, so it is retried
  (below).
- **Invariant (`every-agent-is-seen`): the daemon client declares `projectless_workspaces`.** Paseo 0.22.0+ leaves agents
  in a workspace without a project out of `fetchAgents`, and answers `fetchAgent` with null, for a client that doesn't
  (`server/daemon.ts` `clientOptions`). A missing agent looks like one a restart closed, so nothing errors: requests wait
  `LOST_CAP_MS`, and the last resort and Session Guard skip it. For such an agent the listing's `project` is null; read
  only `entries[].agent`. Root cause it fixes (2026-12-23) is at the code. Test: `daemon-connection.test.ts`. The host's
  own plugin client (`context.paseo`) doesn't declare it: never read from it who exists (`report-sees-every-name`,
  `server/report-host.ts`); null or absence there means unknown, not gone.
- **Invariant (`own-ids-say-so`): every message Smart Session sends an agent has an id that starts with
  `smart-session-`.** Another plugin (Follow-up) reads from it that a person didn't write the message. The daemon
  clients' types take only an `OwnMessageId`; make one with `ownMessageId` (`server/message-id.ts`), never with a cast.
  A message sent again stays `smart-session-resend-<row uuid>-<original id>`: it can be a person's own words, and its
  first id says whose. A bug report's Send carries it too, though the words are the person's. Tests by that name in
  `sends-never-replace.test.ts`.
- **Invariant (`cheap-agent-list`): `readAgents` names its order (`updated_at`, newest first) and passes no `filter`.**
  It is Paseo's default order, so the same agents come back, but only when named does Paseo 0.23 read just the page
  from its database: measured 18 ms against 47 for 200 agents on a large host, on its main thread. Any `filter` key,
  even `{}`, loses most of that. A question about one session uses `readAgent`. Test: `daemon-connection.test.ts`.
- **Invariant (`one-place-resolves-the-lines`): a session's end-of-turn, mid-turn and last-resort lines and its hard
  limit come from `linesFor` (`shared/session-lines.mjs`), for everyone.** Plain JavaScript, because the hooks run it as
  it is; the server and the client import the same file. One session can have its own lines (the pop-up's Change, or
  `context_status` with `compact_at`): `session-lines.json`, by agent id, read through `server/hooklib/own-lines.mjs`.
  A reader that goes to `thresholds` instead still asks, or compacts, at the defaults. When they change, the ask ledger
  is dropped (`setOwnLines`), a last-resort row queued for a lower line is cancelled by the tick (`LINE_MOVED`; the
  agent's own request isn't), and the last resort waits for a turn end after the change, so a session lowered below
  where it is gets asked first. Entries of deleted agents go after two looks a day apart (`sweepSessionLines`).
  "Compact before the prompt cache expires" has its own size setting and no line. Test: `session-lines.test.ts`.
- **Invariant (`smart-session-owns-compaction`): a managed session's compactions are all Smart Session's, and none is
  ever lost to a restart.** Tom (2026-12-16): "I want compacting to be managed by smart compact completely"; Claude
  Code's auto-compact is mechanical, Smart Compact's has the agent compacting with its context and its timing.
  - **Managed** means a Claude session opened with Smart Compact on, its hooks registered and the session enrolled.
    `server/session-mcp.ts` (`compactionEnv`) launches it with `DISABLE_AUTO_COMPACT=1` and writes
    `managed/<agentId>.json`; any other Claude session opens with nothing added and its marker removed, so it keeps
    Claude Code's own. Never `DISABLE_COMPACT` (it disables `/compact` too), never `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
    (it only lowers the threshold), never a global setting (`RESEARCH.md` §3.8). Enrolment that changes mid-session
    applies at the next open.
  - **The last resort** (`server/last-resort.ts`, fed by the recorder's minute listing, no daemon read of its own):
    a marked session past `lastResortLine` (`shared/thresholds.ts`: the mid-turn line plus 3 on a small window, 93%,
    plus 15 on a large one, 55%; never above the hard limit, so 90% on a small one by default) gets a row `origin: "last-resort"` with its state file and the default
    continuation, deferral or not, unless it is archived, a publish helper, held by Session Guard, has a row pending or
    in flight, or had a row within `LAST_RESORT_COOLDOWN_MS`. The tick delivers it when the turn ends; a turn that runs
    on hits Claude Code's own block at the window less 3,000 tokens, which ends it. A cancel is retried like the
    agent's own, and the retry stays `last-resort`. It runs only while Smart Compact is on.
  - **Restarts**: a restart lists every session closed, or not at all, until it reopens. A pending row waits for its
    session; only `archivedAt`, or `LOST_CAP_MS` (6 h) with the session closed or missing, fails it (`GONE`).
    `queue.recoverLost` (startup) settles a `sending` row the session's hooks recorded a compaction after as delivered
    and confirmed, and re-queues any other (`recoveredAt`); the tick checks a recovered row again before sending it
    (a hook record since it was created, or the context already emptied) and settles it instead. It also re-queues a
    row an earlier version failed as `LEGACY_GONE`, within `LOST_CAP_MS`, when it is the agent's newest row and no
    compaction followed it.
  - Root cause (2026-12-16): a VM reset came while an agent's compaction was queued; the restarted tick saw the session
    closed, failed the row as "The target session is gone.", and Claude Code's auto-compact compacted the session 26
    minutes later. Tests: `owns-compaction.test.ts`; live against the installed Claude Code,
    `SMART_SESSION_LIVE_CLAUDE=1 node --test --experimental-strip-types auto-compact-live.test.ts`.
- **A compaction counts only once it is confirmed.** Delivering `/compact` is not a compaction: the person or the
  client can cancel it ("Compaction canceled.") or it can fail, and the request stays `sent`. Confirmed means the
  context really emptied after delivery (under 60% of `preTokens`; the governor sets `confirmedAt`) or the session's
  PostCompact/SessionStart:compact hook recorded one after delivery (`compaction-events.jsonl`). Everything that reads
  "last compaction" goes through `confirmation` in `shared/governor.ts` (the hooks' mirror is `confirmedAt` in
  `hooks/ask.mjs`, pinned to it in `compaction.test.ts`): the thrash advice, the continuation, the popover's Last
  compaction. A delivery that never lands is settled with `NOT_COMPACTED` when its watch runs out. 2026-11-11: a
  cancelled `/compact` was read as a compaction and the Stop hook told the session compacting again "would not help".
- **Invariant: a requested compaction either lands, or is retried and visibly reported; never silently dropped.**
  Paseo (0.16) can't steer a message into a slash-command turn (0.17.0 can for a steer, `RESEARCH.md` §3.6.1; an
  interrupt or a Stop still cancels), so a message that reaches an agent while its
  `/compact` runs (an agent notification, a person's message) replaces the turn and Claude Code writes
  "Compaction canceled." (`RESEARCH.md` §3.6). No hook fires for the cancel and Paseo offers plugins no way to hold a
  prompt, so it can't be prevented from here. `hooks/cancelled.mjs`, on `UserPromptSubmit` (the replacing prompt) and
  `Stop`, finds the line in the transcript while the agent has a delivered, unconfirmed `/compact`, records
  `CompactCanceled` (request id, `replaced` or `stopped`) in `compaction-events.jsonl` once, and tells the agent on the
  prompt. The governor settles that request (`queue.settleCancelled`, `server/compaction-queue.ts`) by `retryVerdict`:
  a replaced one is re-queued as the same request (`attempt`, `retryOf`; `retryLine` marks the `/compact`), at most
  `RETRY_LIMIT` (2) per agent per hour and not when another is queued; a Stop is never retried. Every ending has its
  own `compactionLine` in the popover and the card says "retry n" (`compact-retry.test.ts` walks them). A retry is the
  agent's own request again, not the plugin deciding to compact. 2026-11-11 11:27: a notification cancelled a
  delivered `/compact` nine seconds in; nothing retried it and the agent read it as a person cancelling.
- **Invariant (`no-pending-item-lives-only-in-a-summary`): every pending, waiting or later item of the summary a
  requested compaction replaces maps to a state-file line or a Follow-up task, or the agent is shown it once, before
  that compaction, to record or drop.** `hooks/post-compact.mjs` records the "Pending Tasks" bullets of each new
  summary (`compact_summary`) in `summary-items/<agentId>.json` (`server/hooklib/summary-items.mjs`: `pendingItems`,
  group labels kept). On the next `request_compaction` the handler (`server/unmapped-items.ts`) checks them against the
  state file and its archive, and, only when `follow.agent-status` answers `ok` (read-only, kit `call-plugin`), every
  Follow-up task and question; `absent` or `unknown` means the state file alone (`attention-works-without-follow-up`).
  `isMapped` is cheap and has no model call: an id the item names (`#n`, `Qn`, a hex id, a backticked name), else two
  thirds of its significant words in one line; a miss costs one listed line the agent judges. At most `MAX_LISTED`
  (12) go in the reply, and each is marked `surfaced` by key (its normalized text), so it is never listed again,
  whichever summary carries it next. Nothing blocks: the compaction is queued as before and goes out when the turn
  ends. Last-resort and `idle-cache` compactions have no agent turn to record in and list nothing. Root cause it fixes
  (2026-12): items that lived only in a summary's "waiting on the user" or "later" list, with no task, faded after
  three to five compactions. Tests: `summary-items.test.ts`.
- **Invariant (`open-tasks-survive-compaction`): the first turn after a compaction sees every open task the agent owns,
  and a requested compaction names the developer requests that have no task yet.** A summary is a cache; Follow-up's
  task list is the record. `hooks/post-compact.mjs` hands each event to `handleCompactEvent`
  (`server/hooklib/compact-event.mjs`); on the path that says or queues the pointer it makes one read,
  `follow.agent-open-work` on Follow-up (`fetchOpenWork`, `server/hooklib/open-work.mjs`, through
  `server/hooklib/daemon.mjs` with the plugin id, `OPEN_WORK_TIMEOUT_MS` 3 s), and appends `openTasksBlock`: the open
  tasks the agent owns, is linked to or holds as main (id, status, title; the rest as a count), at most
  `OPEN_WORK_MAX_BYTES` (1.5 KB), checked field by field (`readOpenWork`). Any failure, no answer, no tasks, no agent
  id, or `compactionTasks` off leaves the pointer exactly as it was; the hook exits once it has written, so an open
  socket never holds it past its timeout. On `request_compaction` (`undisposedForRequest`, `server/unmapped-items.ts`,
  kit `call-plugin`) the same read's `undisposed` turns (Follow-up's pending list of developer requests with no task,
  `every-developer-turn-has-a-disposition` there) go in the reply (`undisposedLines`): record each as a task or mark it
  answered. Advice, never a refusal: the compaction is queued as before, the text never reads as a stop, and each
  turn is named once (marked `surfaced` as `turn:<id>@<at>` in `summary-items/<agentId>.json`). Only an `ok` answer
  counts (`attention-works-without-follow-up`). `compactionTasks` (settings.json, default on) turns both off. Root
  cause it insures against (2026-12): asks lived only in the summary and the state file, both agent-written; the
  replay found no provable loss in 220 compactions, but nothing measured it. Tests:
  `open-tasks-survive-compaction.test.ts` (a forced compaction with a fake Follow-up read, the real hook with none to
  reach).
- **Invariant (`queue-parsed-once`): an unchanged `compactions.json` is parsed once, and each reader gets rows of its
  own.** The file keeps every compaction there was; the ticks read it many times a minute (2026-12-25: megabytes parsed
  each time). `load` compares the open file's inode, size and time. Test: `compaction-queue-read.test.ts`.
- **Invariant: one `/compact` in flight per agent.** An agent has at most one `pending` request: `queue.add` joins
  the one already waiting (its own earlier ask, or a retry `settleCancelled` queued) with the newest reason, state path
  and continuation, keeps its id, `attempt` and `retryOf`, and `request_compaction` tells the agent it joined. The tick
  delivers at most one `/compact` per agent per tick and none while one it delivered (`grading`) has neither landed nor
  been settled as cancelled. Root cause it fixes (2026-11-12): `add` always appended, so an agent that re-asked after a
  cancel had its retry and its new request delivered 0.8 s apart, and the second cancelled the first
  (`compact-retry.test.ts`).
- **Invariant: no agent ends a turn idle while a job the restart killed was never rerun or reported.** Paseo (0.16)
  closes the Claude process on every session reopen (the first prompt after a plugin reload, any refresh such as a
  ZeroSub account move), and that kills its `run_in_background` shells and Monitors (`RESEARCH.md` §3.7). Claude Code's
  "killed" notice dies with the process; the next one says "didn't finish before the previous session ended" once.
  `server/hooklib/killed-jobs.mjs` reads that notice and, on `UserPromptSubmit` (`detached.mjs`) or `Stop` (`ask-compact.mjs`,
  before its background-tasks check, as `additionalContext` so the turn goes on), names each job not started again since,
  once per job (latch `killed-jobs/<agentId>.json`), with "rerun it now or report why not". `Stop` therefore rides any
  feature, not only Smart Compact. A refresh with no prompt fires no hook at all; that gap is closed only by not
  reopening busy agents (reload-gate's `background-busy` check, ZeroSub). 2026-11-11: a render job died in a ZeroSub
  refresh and its agent sat idle 25 minutes (`killed-jobs.test.ts`).
- **Invariant (`every-background-job-reports-its-outcome`): every background job that ends reaches its agent, as its
  own task notification or as one short message, and an agent that already got its result is never woken.** Claude
  Code reports a job's end with a task notification that starts a turn; Claude's own background timeout, a restart or
  move that kills the job, or a kill from outside sends none, and the agent waits idle for a result that never comes.
  `server/silent-jobs.ts` (rules in `shared/silent-jobs.ts`) is fed by the recorder's minute listing: no subscription,
  no timer, memory only for the agents listed now. An agent whose row changed while Paseo counts background work for it
  has its job list read once (`listAgentBackgroundWork`; an agent that only waits is not read), so jobs are known by id.
  Paseo's own items (`PASEO_OWN`: a pull request watch, a heartbeat) end without a notification and never count. When a
  known job is gone and the agent has then been idle `SILENT_IDLE_MS` (60 s), its timeline is read back to when the job
  was last seen (`timelineSince`; can't be read that far = nothing is sent). A `task_notification` or the agent's own
  stop call with that job's id accounts for it; what nothing accounts for gets, by name and start time,
  one message (`silentJobsText`), never retried. A notification that arrived counts as delivered whatever happened to
  its turn: Session Guard's continuation names one it stopped (`hold-ends-accounted`), so nothing here repeats it. Never
  into a held session (its drop waits for the hold to end), a closed or archived one, Codex (no notifications), or a
  publish helper; a drop not checked within `SILENT_LOOK_BACK_MS` (2 h) is forgotten. This send is its own, neither
  Smart Compact's `sendToAgent` nor a Session Guard message. `wakeOnSilentJobs` (default on) turns it off. Root cause
  (2026-12): about 5% of background jobs ended with no notification and their agents sat idle, up to many hours.
  Until 3.13 it compared counts, not jobs: every merged pull request an agent watched read as a lost job (2026-12-28).
  Tests: `silent-jobs.test.ts` (a Layer A replay of that shape, plus the "job ended inside a hold" case).
- **Invariant (`a-move-never-drops-work`): a ZeroSub move that cut off a running turn or ended background jobs is
  followed by exactly one moved continuation once the agent is idle, unless someone already carried on.** A move
  reopens the session, which ends the turn and its jobs; ZeroSub continues only a turn it moved at a limit, and Session
  Guard only the holds it governs (`a-guard-hold-always-hands-back`). The recorder's minute tick hands the moves it
  already diffs for the moves log (`logAccountUse`) to the same watcher as `every-background-job-reports-its-outcome`
  (`SilentJobs.handBackMoves`, `server/silent-jobs.ts`), with the agent's row from the listing before. A move that
  found it running or with jobs waits until it is idle `SILENT_IDLE_MS`; then one timeline read (`movedLoss`) says
  whether the turn was cut mid-way (its last entry before the reopen is not an answer, and nothing answered since) and
  which jobs ended unheard, and one message (`movedText`) names both. Nothing is sent when a new message arrived
  since (ZeroSub's continue, a person, another agent), the session is held (the guard owns it), it is gone or archived,
  or the move is older than `SILENT_LOOK_BACK_MS`. A job drop within `MOVE_COVERS_MS` (10 min) of such a move is the
  move's, never a second message. `wakeAfterMoves` (default on) turns it off. Root cause (2026-12-16): a wave of moves
  reopened working sessions and the agents sat idle mid-task. Tests: `move-never-drops-work.test.ts`.
- `settings.enabled` is the master switch; `showPill` and `autoEnrol` qualify it and mean nothing
  while it is off. There is no third pill state — a session is enrolled or it is not. With Smart
  Compact off the pill is drawn only while Pause at the limit runs here (muted ring, no tick).
- Do not log secrets, tokens, task-state contents, or message bodies. Credentials are read-only.
- **Report a bug** (`docs/report-issue.md`). `server/report-issue/` is vendored from paseo-plugin-kit: never edit it
  here (`npm run check` runs `paseo-kit vendor --check`); change the kit, bump the pin, run `paseo-kit vendor
  report-issue server/report-issue`. Invariant `report-issue-never-carries-secrets`: diagnostics rows are switches and
  counts, never an account name, email, path or title, and everything an issue carries passes the module's
  `Redactor` (`report-issue.test.ts` feeds it an account email, the hostname, home and a private repo). Invariant
  `report-issue-files-only-after-confirm`: nothing is posted before the agent's confirm with the dry run's `planId`,
  and the caller comes from the transport, never the arguments. Invariant `report-issue-costs-no-standing-context`:
  `report_issue`'s description is the kit's one line and no hook mentions reporting. The sheet's Send and
  `report_send` deliver the person's own words to an agent through the host API; that is neither Smart Compact's
  `sendToAgent` nor a Session Guard message, and it runs only from a person's Send or an agent's `report_send`.

## Session Guard

- Code lives in `server/guard/`, `client/guard/` and `shared/guard/`; `server/guard/index.ts` is its
  wiring, `server/guard/engine.ts` decides what to pause and when to continue. The behaviour guide
  for users is `docs/session-guard.md`.
- **Invariant: Smart Session works the same without Follow-up (`attention-works-without-follow-up`).** A hold in
  `attention` (the guard can't continue it alone) goes to Follow-up's Needs you through `follow.attention-set`
  (`shared/guard/attention.ts`, kit `call-plugin` with its `attention.ts`). Only an `ok` answer puts its key in the
  status's `inbox`, and only then are the loud asks left to that row: the workspace badge (`badgePauses`), the composer
  pill goes back to its context ring (`pillPause`) and the sidebar row drops it from its red held count (`heldCounts`).
  The chat card, the pill's popover and Pause at the limit's screen still list it. `absent` (Follow-up missing or too old) and `unknown` (timeout, no
  connection, an error) leave everything as it was. A normal plan-limit pause is never sent. No polling: the set goes
  when the state file changes, and is resent at half the TTL only while it holds an item. `attention.test.ts`.
- Quota pausing is **off by default** (`shared/guard/policy.ts`). Off, it holds no quota lock, creates no quota directory,
  draws no quota pill and touches no session for quota protection. Do not change that default: an upgrade must never start
  freezing processes.
- Its state deliberately stays in `$PASEO_HOME/plugin-data/session-guard/`, the standalone plugin's
  directory, not under `plugin-data/smart-session/`. Both plugins take the same `governor.lock` there,
  which is the only thing that stops a host running both from pausing a session twice; and the
  standalone plugin's per-session overrides and confirmed waits carry over because they are the same
  `state.json`. Keep `StateSchema`, `PauseSchema`, the lock token format, the notification ids and the
  `quota-pause` timeline kind identical to the standalone plugin's while it can still be installed:
  its Zod parse strips unknown fields on every write.
- Never govern while the standalone plugin is configured and enabled, even with the lock free
  (`server/guard/standalone.ts`, matched by id, npm package, Git remote, manifest id or package
  name). Its released versions call `engine.stop()` on disable or uninstall without checking the
  lock, which resumes every suspended session in the shared state and rewrites it. A disabled copy
  has already run that teardown and is safe. If it becomes enabled while this process governs,
  `handBack()` releases suspended workers (keeping confirmed waits), gives up the lock and defers.
  If the plugin list cannot be read, do not take the lock.
- Exactly one process governs. Otherwise `server/guard/index.ts` takes the lock; a `LockHeldError`
  means another live governor and is a deferral, retried every 15 s, never a failure. Turned off,
  it gives the lock back only once no pause is pending. A deferring process must never call
  `engine.stop()` or otherwise touch the other governor's pauses or workers, and the UI must not
  offer actions on pauses it does not govern.
- Teardown must always give the lock back and must never stop other features' teardowns:
  `engine.releaseWorkers()` releases each pause independently, and `index.server.ts` runs every
  teardown through `runTeardowns`.
- Session Guard does speak to agents, separately from Smart Compact: it interrupts a turn
  (`cancelAgent`), suspends and resumes provider process trees with `SIGSTOP`/`SIGCONT` on Linux, and
  sends the configured continuation after a confirmed reset, the **Resume now** message a person
  asked for, a short continuation after a confirmed transient API failure of an observed working
  turn, and one continuation to an idle session whose background agents or jobs a daemon restart stopped
  (`background-restart`). It never compacts, never retries an unconfirmed send,
  and never sends into a session whose user message or turn changed.
- **Invariant: while a protected session's account is at or over the pause threshold, no turn runs
  in it unless a person explicitly resumes it** (Resume now, Release, Release and turn off, the
  pill's switch, or turning Session Guard off). So a pause is a hold: idle live sessions are held as
  well as running ones (`shared/guard/hold.ts`); a person's message joins a waiting hold instead of
  cancelling it (foreground: its turn is interrupted at once; frozen Claude: the message waits in the
  stopped CLI, RESEARCH.md "Messages to a stopped provider"); a session whose native ownership can't
  be confirmed falls back to the foreground, never to no pause (the 2026-11-11 bug: two provider
  processes with one `PASEO_AGENT_ID`, the session ran on Extra usage); and room on another ZeroSub
  account never releases a hold by running a turn on the full account (it releases it to ZeroSub to move). Never wake, open or signal a closed or dormant agent to hold it.
  Every new path that skips a protected session at the limit is a bug against this invariant.
- Every hold, release, resume and protection change is traced to the daemon log (`Engine.trace`,
  `docs/session-guard.md` "Trace"), and a protection change names the control that sent it (`source`
  on `smart-session.guard.protection`): the daemon doesn't tell a plugin who called. Keep new paths
  that change a hold or an override traced, with ids only.
- A shared-resource run marked by `HARNESS_SLOT_HELD` or a `harness-slot` ancestor,
  including descendants that clear the marker, must stay runnable during a quota pause so it
  can finish and release its lock. Never journal excluded workers as suspended or resume them.
- **Invariant (`background-restart`): a daemon restart never strands an idle session's background agents or jobs.** Paseo's
  `agents.resumeOnStartup` resumes only sessions whose turn was running, so a session that launched background agents
  and went idle sat stopped after an out-of-memory restart until a person noticed (2026-12, 17 hours). With
  `retryTransientErrors` on, each guard pass (`server/guard/background-restart.ts`) notes idle sessions with running
  provider subagents or background jobs (`listAgentBackgroundWork`, read only while `backgroundWork` counts any; ids
  starting `heartbeat:` or `daemon:` are Paseo's own and come back with it, so they never count) in
  `session-guard/background-restart.json` with the daemon identity; the first pass under a new
  identity moves each one noted within `BACKGROUND_RECENT_MS` (12 h: the note is as old as the outage, and a stalled host that then rebooted took 24 minutes) to `waiting` in that file. Work
  started after the last pass (`passAt`, about a minute exact) is in no note, so a Stop hook record written since then
  with work still running (`turn-ends/`, `endedSince`) counts like one, without the names. One whose last user
  message, provider and archive state are unchanged, with no pending permission and no hold, then gets
  `backgroundRestartText` once, which names what died. At most `WAKES_PER_PASS` (3) per pass, `WAKE_GAP_MS` (30 s) apart,
  the first one gap after the restart: about 20 agents starting at once stalled a host for minutes. The rest wait on
  disk through a reload or another restart. Each is journaled before its send, so a crash mid-send never sends twice.
  With **Pause at the limit** off there is no guard pass, so `RestartWatch` (`server/guard/restart-watch.ts`) runs this
  alone every `WATCH_MS` (60 s) on the open agents: same file, a lock of its own under `background-restart/`, taken with
  the first note, so a host with no background work gets neither. Only one of the two runs at a time: `pass` in
  `server/guard/index.ts` waits for the watch to stop before the engine's pass. A close with no new identity (the idle collector) never sends, and a
  session seen running is dropped (resumeOnStartup's). Tests: `background-restart.test.ts`, and the wiring in
  `guard-engine.test.ts` and `restart-watch.test.ts`.
- **Invariant (`restart-check-asks-what-moved`): the `background-restart` check looks at every idle session's row on every
  pass, and asks the daemon what it runs only when that can have changed.** A restart is Paseo's own and unannounced, so
  the work must be noted before it; waiting for one to be due would miss it. A session is asked again when its row moved
  (`updatedAt`, last user message, provider, `backgroundWork`), for `WORK_SETTLE_MS` (20 s) after that, on every pass
  while it had running subagents (the row doesn't carry them), and else once per `WORK_RECHECK_MS` (60 s). Answers live in
  memory, per daemon. What is left: a subagent that starts in a quiet idle session without a turn, a message or any
  change to its row can be noted up to a minute late. Root cause (2026-12-29): every pass asked about every idle session,
  the most frequent requests on a busy daemon. Tests by that name in `background-restart.test.ts`.
- **Invariant: a transient API error never strands a working agent; nothing dormant is woken.**
  `retryTransientErrors` is on by default and independent of quota pausing. Only a matching live
  turn-start/failed-turn pair establishes unfinished work. `shared/guard/transient.ts` owns ordered
  classification (real auth and usage limits excluded), delays of 1, 3 and 10 minutes, and the
  three-send cap per incident. `server/guard/transient.ts` rechecks error status, user-message
  identity, permissions and quota holds before sending, spaces sends by 5 seconds, never retries
  unconfirmed delivery, and cancels timers on disable/unload. A separate lazy lock under
  `session-guard/transient-recovery/` prevents duplicate installs from retrying together. Pending
  incidents live only in this process; a reload never scans or wakes old errored agents.
- Process signals are identity-checked by PID birth time and limited to direct children of this
  daemon carrying the agent's `PASEO_AGENT_ID`. Never widen that.
- Usage comes from Paseo's `provider.usage.list`, merged for Claude with the recorder's freshest
  accepted reading (`server/guard/usage.ts`). Only a reading with a provider `fetchedAt` may be
  merged: `resetReady` relies on it to prove a report is newer than the pause.
- Both of those measure only the CLI's own login. When ZeroSub is enabled, `shared/guard/zerosub.ts`
  measures each agent on its ZeroSub account (`docs/session-guard.md`, "With ZeroSub"). **Switch
  first, hold as the fallback: the guard never holds a Claude session ZeroSub can move to an account
  with room** (`failsOver`) until `ZEROSUB_MOVE_GRACE_MS` (`shared/guard/hold.ts`) has passed with it
  still on the full account; then it holds as usual. Within the grace an idle session is left alone and
  a running turn is interrupted in the foreground (a SIGSTOPped process can't be reopened elsewhere),
  then continued once ZeroSub has reopened it on an account with room (`movedSince`). With no room
  anywhere, autoSwitch off, Codex, native background work or without ZeroSub the hold is unchanged.
  **Invariant (seam C): the guard never holds a session at its threshold while ZeroSub could move it.** Below
  100% ZeroSub sees no limit and moves nothing, so the guard asks: `Engine.askMove` calls
  `zerosub.agents.move_before_limit` (ZeroSub 1.5.1-pace.13+) with `moveTarget` (another account with room by the
  guard's rule, lowest usage), after the turn is stopped, and again by `moveAskDue` (`move-contract` below). Never when ZeroSub has recorded a limit on
  the agent's account: ZeroSub moves it itself, and asking too would move it twice. An older ZeroSub fails the call
  and the grace and hold stay as they were (`guard-zerosub-limits.test.ts`, "seam C").
  **Invariant (seam D): a continuation says what ended the hold.** A pause records the ZeroSub account it was held
  on (`accountId`, optional); a continuation sent on another account leads with `MOVED_LEAD` ("…moved to another
  account with room"), never "the usage window has now reset" (`continuationText`, `shared/guard/hold.ts`), and the
  chat shows it as "Continue on another account". After a reset it is the configured continuation, unchanged.
  ZeroSub (pace.10+) moves agents off an account its own reading finds full, not only on the CLI's
  limit notice, which never comes while Extra usage is on. **A hold shows the closest reset and lands
  there** (Tom, 2026-11-12): a hold's displayed reset (`heldUntil`) is the earliest moment any account
  the session could move to has room again (`nextRoom`/`roomAt`), named (`resetAccount`); at that reset
  the account has room (a rolled-over window counts as empty in `hasRoom`), so the switch-first path
  above releases it to ZeroSub, which moves it there (pace.11 ranks the just-reset account first), and
  it continues there, never on the account still out. `nextRoomAt` and `resetAccount` are display only:
  `anchorResetsAt` stays the session's own account's reset, because `resetReady` reads it to tell its
  own window rolled over; pointing it at another account let a stale low reading release a hold.
  **The newest reading decides** (`newest-reading-decides`): for the main account Paseo's row and ZeroSub's reading
  are both at hand, and `accountView` uses the newer, for starting a hold as for ending one. Else an early reset ends
  a hold on the one and starts it again on the other.
  Resume now moves first too while an account has room (`resumeOnMove`), else resumes in place. ZeroSub's files are read-only
  and parsed defensively. Never copy an email or a generated (`autoLabel`) label out of them, and
  never open an account home.
- **Invariant (`held-background-work`): a held session's move waits for background work only while that's short.**
  ZeroSub defers a move while the agent has background jobs (a reload would end them). Root cause (2026-11-22): two
  held sessions with one job each sat stopped up to 43 min while another account had room, the sidebar showing
  Paseo's "running" beside a bare "Held". Now `Engine.moveHeld` learns why from `move_before_limit`'s reply
  (`waitingFor`, `backgroundWork`; asked again each `ASK_AGAIN_MS`), keeps the plan on the hold (`Pause.moveWait`,
  `moveWaitPlan` in `shared/guard/hold.ts`): wait for the own account's reset when it comes within the grace
  (`stopBackgroundWorkAfterMinutes`, default 10) of the move; otherwise move at `since + grace` (at once when every
  job is a `monitor`) with `stopBackgroundWork: true`, and the continuation names every stopped job
  (`stoppedJobsLine`, secrets masked by `jobName`). Never for a frozen, idle, closed or archived session, a ZeroSub
  pin (`source: user`), a protection override, automatic switching off, or the setting at 0. ZeroSub's option is
  feature-detected from its reply (`waitingFor` present), never by version; without it the hold waits and says so
  (`why: unsupported`). The label is one of `HELD_LABELS` (Paseo labels are named host-wide entities, so never a
  time in a name); the page row (`moveWaitLine`), Move now (`smart-session.guard.move-now`) and `guard_move_now`
  carry the rest. Tests: "held-background-work" in `guard-zerosub-limits.test.ts` and `guard-labels.test.ts`.
- **Invariant (`move-contract`): the guard asks again while it still wants a move, bounded by the answer, and never
  shows a move that landed elsewhere as moved.** ZeroSub 1.31.0+ (and the fork's 1.31.0-pace.16) queues NOTHING on
  `waiting`, answers `pending` for a reload still in flight, and says `reason`, `retryable` and `accountId` (where the
  live session runs). Every reply goes through `readMoveReply` (`shared/guard/move-reply.ts`): `moved`/`already` with
  another `accountId` is `refused` + `landed_elsewhere`; an unknown outcome or `reason` is a refusal not worth retrying.
  `moveAskDue` paces the next ask: a turn ZeroSub waited for, on the next pass once it isn't running (10 s apart at
  least); background work each minute, during a `move` plan too (so "unless its job ends first" stays true); `pending`
  and `in_progress` after 2 min (ZeroSub's state shows the landing, `movedSince`); `switch_guard` after 5 min; a final
  refusal to the same account after 10 min; another target at once, unless a move is being applied. An idle hold is let go only when ZeroSub says it
  moves (`moved`, `already`, `pending`). An older ZeroSub (no `retryable`: pace.15's `waiting` queued the move, and a
  repeat ask is the same move, with no second pin, switch-guard count or row) keeps today's cadence. Root cause
  (2026-11-25): ZeroSub's reviewed contract stopped queueing, so a held session the guard thought "moves when the
  turn ends" would have stayed put. Tests: "move-contract" in `guard-zerosub-limits.test.ts`.
- **Invariant (`a-refused-message-reaches-once`): the same words from the same author are one message.** Somebody who sees
  a message refused types it again, with a new id, before or after the compaction. So what a full conversation owes is
  counted by author and words, not only by id (`eachOnce`), and before the messages go out the chat is read once more for
  what was written since the compaction (`writtenSince`). The same words from another agent, and pictures without words,
  stay messages of their own. Tests by that name in `full.test.ts`.
- **Invariant (`gone-agents-are-left-alone`): nothing is asked of, or sent to, an archived or deleted agent again and
  again.** Paseo appends nothing to its chat ("Unknown agent"), and a message sent to it unarchives and wakes it. So a
  hold ends with its agent, also with the guard off or waiting for a person's check; a chat row still unsent is settled
  as `sent` with a trace (`Engine.gone`; the state file's shape is frozen, and not being able to ask is never "gone"); a
  full conversation's refused messages go only to an agent in the listing; a label of a workspace that is gone is
  forgotten. Whatever keeps an agent id and tries again asks this first. Root cause (2026-12-24): the "released" row of
  a hold on an agent archived a minute later was tried every 10 s for ever. Tests by that name in
  `guard-engine.test.ts`, `full.test.ts` and `guard-labels.test.ts`.
- **Invariant (`pass-costs-the-open-agents`): a guard pass costs what the open agents cost, not every agent there ever
  was.** It lists only the open statuses (`OPEN_STATUSES`) and reads a closed agent by id, only when a pending hold, an
  unattended stop or a `background-restart` note is about it. One that can't be read is left as it is until the next
  pass, never taken as gone. Root cause (2026-12-25): every 15 s it listed them all, megabytes for a handful of open ones. Test
  hosts filter as Paseo does (`listedBy` in `test-listing.ts`). Tests: `guard-engine.test.ts`.
- **Invariant (`a-pass-asks-only-what-moved`): a guard pass doesn't ask the daemon again for what can't have moved.**
  A pass runs every 15 s and at every turn start and end. While it governs it goes by the last plugin list without an
  enabled standalone plugin for 5 minutes (`STANDALONE_RECHECK_MS`) and by the last `provider.usage.list` for one
  (`USAGE_RECHECK_MS`; Paseo keeps each report for five), both through `Kept` (`server/guard/keep.ts`). A guard that
  doesn't govern always asks for the plugin list, so the lock is never taken on an old answer; a settings change asks
  both again and a failed turn the usage. The cost: a standalone plugin turned on while this one governs is noticed up
  to 5 minutes later. It pauses nothing meanwhile (one lock), but turned off again before that, its teardown lets
  paused sessions go. Root cause (2026-12-29): on a busy daemon these two were among the most frequent slow requests.
  Tests by that name in `guard-host.test.ts`.
- **Invariant (`one-move-per-hold`): one hold moves a session once.** A hold that can end where the session is now
  (`ready`: ZeroSub moved it, or its own account has room) is never asked about again, and after `moved`, `pending` or
  `in_progress` no other target is asked for `IN_FLIGHT_MS`: ZeroSub's state may still name the old account. Resume now
  and Move now leave a moved session where it is. Root cause (2026-12-24): the pass after a move asked before it looked
  whether the hold was over; with three accounts one more always had room, so the session moved on 0.2 s later. Tests:
  "one-move-per-hold" in `guard-zerosub-limits.test.ts`.
- **Invariant (`idle-jobs-run`): Session Guard never freezes background work a session is waiting on.** Background jobs
  use no model quota; frozen ones block what they hold (harness slots, ports, locks) and keep the session from moving,
  because ZeroSub waits for a session's jobs before it reloads it. Root cause (2026-12-16): an account's weekly window
  reached 100%, ZeroSub moved its idle sessions off it except two waiting on jobs, and after the 2-minute grace the guard
  held those two as `idle` and SIGSTOPped their whole tree (`freezesIdle`), jobs included. The jobs never ended, so
  ZeroSub never moved them; `moveHeld` skips frozen and idle holds and `askMove` has no target while ZeroSub records the
  limit on the own account, so they sat frozen for hours of a day-long wait while other accounts had room. Now `freezes`
  (`shared/guard/hold.ts`) decides: a session `waitsOnBackground` (Paseo's `backgroundWork` running count, heartbeats
  apart; else the Stop hook's `turn-ends` record via `Engine.endedWithTasks`) is held in the foreground (`jobsRun`): an
  idle one only for its next turn, a running one interrupted, never frozen; only native subagents, which spend quota,
  still freeze. A frozen hold whose session is found waiting on jobs is thawed and kept in the foreground. While another
  account has room the guard asks ZeroSub again as `moveAskDue` paces it, so the session moves once its jobs end; the turn
  a finished job starts on the full account is interrupted and continues where it moved. Decision: hold the next turn
  rather than move at once, because a move needs a reload that ends the jobs. Tests: "idle-jobs-run" in
  `guard-zerosub-limits.test.ts`.
- **Invariant (`hold-ends-accounted`): no hold ends without a recorded continue or a recorded reason, and a turn the
  guard stopped is never taken as finished.** `turnEnded` never sets `idle` from a `completed` outcome: Paseo reports a
  Claude turn the guard interrupted (a frozen turn thawed and stopped for a move, a turn a notification started during
  the hold) as `completed` too, so it can't tell stopped work from finished work. Only a hold that started idle is idle,
  and only an idle hold with no held message ends with nothing sent. Every turn the guard stops in a hold counts in
  `heldMessages`, and the continuation names them (`heldMessagesLine`), so a notification's result is acted on instead
  of lost. Every ending records `followUp` on the pause (`Engine.settle`): `sent`, `continued`, `unconfirmed`, or
  `skipped` with the reason `cancel` is given (a person's choice: `opted-out`, `released-by-person`, `dismissed`,
  `stopped-by-person`; a change outside the guard: `closed`, `archived`, `released-outside`, `turn-changed`;
  `continued-elsewhere`; `nothing-running`). Root cause it fixes (2026-12-16): an account-limit wave froze running
  turns; when another account got room the guard thawed and stopped them, Paseo reported each `completed`, the holds
  flipped to idle and were let go to ZeroSub's move with no continuation, and notifications that arrived meanwhile
  started turns that were stopped and never mentioned; agents sat idle mid-task until noticed by hand. Opting out,
  Release and Dismiss still send nothing (the person continues it). Tests: "hold-ends-accounted" in
  `guard-zerosub-limits.test.ts` and `guard-engine.test.ts`.
- **Invariant (`a-guard-hold-always-hands-back`): a hold that stopped a turn ends in one continuation, a ZeroSub move
  the guard didn't ask for included, or the stop is shown in Follow-up's Needs you.** Paseo lists a session ZeroSub
  reopens on another account as closed for a moment. Within `MOVING_CLOSED_MS` of the guard's own ask that was already
  a move; otherwise it read as a person's close and the hold ended with nothing sent. Now a closed session ZeroSub moved
  since the pause (`movedSince`) keeps a mid-task hold for up to `MOVED_REOPEN_MS` (10 min) and gets the moved
  continuation once it is idle there (`ready`, `MOVED_LEAD`, stopped jobs and held messages named), through the same
  one send. One that stays closed is never opened by the guard: it ends `closed-after-move`. A mid-task hold that ends
  with nothing sent for a reason no person chose (`UNATTENDED`: `closed-after-move`, `released-outside`) is marked
  `unattended` and goes to Needs you ("Session stopped mid-task", `guardAttentionItems`) until the session runs again,
  gets a message, is archived, or `UNATTENDED_SHOWN_MS` (24 h) passes. A person's choice, an idle hold, a person's close
  with no move and ZeroSub continuing it never count. `handBackAfterMove` (default on) turns both off. Root cause
  (2026-12-16): ZeroSub's own mover, and moves landing later than five minutes after the ask, ended mid-task holds as
  `closed` and the agents sat idle until someone noticed. Tests: "a-guard-hold-always-hands-back" in
  `guard-zerosub-limits.test.ts`.
- **Invariant (`closed-hold-reopens-with-room`): a held session Paseo closed continues as soon as any account has
  room.** A hold kept through a restart or the idle collector (`closedOnRestart`) has no live session for ZeroSub to
  move, and ZeroSub keeps no session record for it, so the guard read it as on Main and waited for that account's
  reset. Now another account with room (`roomSince` "elsewhere", fresh reading) makes it `ready`: its one continuation
  reopens it and ZeroSub opens a resumed Claude session on an account with room. Never for an idle or frozen hold, a
  ZeroSub pin, automatic switching off, or a hold a person stopped. Root cause (2026-12-16 to 12-20): a subagent closed
  by a restart sat held 3.5 days as "reset due" while two accounts had room. Tests: "closed-hold-reopens-with-room" in
  `guard-zerosub-limits.test.ts`.
- **Invariant (`hold-says-why`): a hold says what holds it and until when, never a silent idle.** `heldLine`
  (`shared/guard/presentation.ts`): "Held until <time>, account at its weekly limit", then "its background jobs keep
  running" and "another account has room: Move now moves it there", on the page row, the workspace row badge's full
  sentence and the pill's title. `limitWindow` names the window that actually put the account at its limit: ZeroSub
  records a weekly limit on the account and `withOut` shows the session window full until it ends, so `windowId` says
  `five_hour` while the reset is the weekly one (a "five_hour" hold with a reset days away). `nextRoomAt` stays null while
  another account has room now: that is a move, not a reset to wait for, and `roomElsewhere` says so. Move now is offered
  for every hold with `roomElsewhere`, not only a `moveWait`.
- **Invariant (`move-now-says-what-happened`): Move now and `guard_move_now` never contradict what happened.** `moveNow`
  returns `{outcome: moved|already|pending|held|not-held, detail}` and never throws for an answer it can give: a
  thawed session says so, a hold that ended says when and how (`holdEndedLine`, from the pause's `note`: `ENDED_MOVED`
  or `ENDED_ROOM` on an idle hold let go), the agent tool passes the latest pause so the guard can say it. A person's Move
  now asks ZeroSub for `roomTarget` even while ZeroSub records the limit on the own account (its own mover waits for the
  jobs; stopping them is the one move it doesn't make by itself). Root cause (2026-12-16): Move now thawed a frozen hold,
  found no target, said "ZeroSub didn't answer. Try again."; ZeroSub moved it a second later and the retry said "isn't
  holding". Tests: "move-now-says-what-happened" in `guard-zerosub-limits.test.ts`.
- **Row badges (`row-badges`, Paseo 0.17.1+).** `client/row-badges.tsx` registers two `addWorkspaceRowBadgeItem` items,
  `held` (icon `Pause`) and `account` (icon `UserRound`); their words are pure in `shared/guard/row-badge.ts`
  (`row-badge.test.ts`). Held: pending pauses this process governs, by the agent's workspace (host state on 0.20+,
  else the agent directory; else the
  pause's `workspaceId`): one hold says when it ends ("Held · 5:58 PM", "Held · moves 5:06 PM", `HELD_LABELS` where
  there's no time), several say "2 held · <first end>", a hold in `attention` turns it `danger`. Account: with ZeroSub
  and more than one account, the open sessions' accounts by `subscriptionName` ("Main", "2 accounts"), never an email.
  No new poll: both read the guard status reading, the subscriptions poll and the host's agents (0.20+) or the directory.
  **Invariant: a sidebar row costs nothing when some other session changes (`row-costs-nothing`).** The host runs every
  mounted `useAgents` over every agent on every agent change, so one per row was rows x agents (400,000 looks per change at
  200 rows and 1,000 agents; 2026-12-23). `client/row-store.tsx` keeps one grouped `useAgents` for all rows, carried by the
  first row on screen and mounted only while something is held or there are accounts to name; a row draws again only when
  its own badge changed. Never put `useAgents`/`useWorkspaces` in anything drawn per row or per agent; `useAgent(id)` is a
  map read and fine. `usePluginClientStateSource` is not exported to plugins. Test: `row-rows.test.ts`. Feature-detected (the
  method and `WorkspaceRowBadge`): on an older host nothing registers. **Invariant: a held workspace says it once.**
  On a daemon whose `server_info.version` is 0.17.1 or later (`supportsRowBadges`, read once in `WorkspaceLabels` and
  only while something is held) no held label is assigned and the labels in our own record (`labelledWorkspaces`) come
  off; a label we never journaled is never touched. Unknown version, a 0.17.1 prerelease or an older daemon keep the
  label. Trade-off: an app older than 0.17.1 on a newer daemon shows neither (`guard-labels.test.ts`, "row-badges").
  `check-bundles.mjs` runs the client as an old and a 0.17.1+ host and pins the ids and icons.
- The pill shows protection only while this process is the active governor; a pending pause keeps
  a session's pill up (even with the pill hidden) only while this process governs it.
- Agents see it only through `budget_status` (`server/agent-tools.mjs`), which asks
  `smart-session.guard.agent` about the calling agent (the daemon's caller id natively, `PASEO_AGENT_ID` in `mcp.mjs`). It is read-only: no agent-facing
  path may opt a session out or resume a pause.

## Verify changes

Never restart the Paseo daemon; it kills every running agent, including the one doing the work.
Reloading the plugin is safe.

### 1. Local checks

```sh
npm ci
npm run verify
```

`verify` is typecheck, the unit tests, and three structural checks, each guarding something typecheck
cannot see.

| Check | Guards |
| --- | --- |
| `check-bundles.mjs` | The dual-bundle boundary, plus the app's own registration validation, so a contribution Paseo would reject at install time fails here instead. |
| `check-gitinstall.mjs` | That both bundles still compile with no installed dependencies, which is what `paseo plugin add` does. |
| `check-teardown.mjs` | That the subprocess actually exits after cleanup, with defaults and with Session Guard on. A leaked timer wedges plugin reload. |
| `check-mcp-resolve.mjs` | That `mcp.mjs` can still reach the daemon client on a managed Git install, where `@getpaseo/client` exists only inside the global `paseo` CLI's own dependencies, not in this checkout's (nonexistent) `node_modules` — and inside the desktop app, where it exists only under `app.asar`. |

Hook behaviour is verified against the Claude Code binary *and* a live session, never against the
public docs — `RESEARCH.md` §3.4 records four answers the schemas alone got wrong. Extract with
`strings` on `~/.local/share/claude/versions/<v>`, then confirm with a throwaway `claude -p` session
under `--settings` pointing at logging hooks.

Tests run on Node's own runner with type stripping (`node --test --experimental-strip-types`). A new
test must fail on the unfixed code for the reason it claims — delete the line it covers and watch it
fail before believing it.

A test file that makes temp folders imports `./test-tmp.ts` first: its folders then sit in one folder of its own,
removed when its process ends, also after a failure (a full run used to leave 376 in `/tmp`). `test-tmp.test.ts`
fails for a file that forgets it.

### 2. Load it

```sh
~/paseo-harness/tools/reload-gate run smart-session -- paseo plugin reload smart-session
paseo plugin ls
paseo plugin logs smart-session | tail -20
```

On Tom's VM every live `paseo plugin update|reload|install|enable` goes through `~/paseo-harness/tools/reload-gate`
(Tom's rule, 2026-11-11: at most one live reload window every 30 min, machine-wide, because each reload makes every
live agent pay a close+resume on its next message). Installing a published beta:
`~/paseo-harness/tools/reload-gate npm-beta smart-session paseo-smart-session` (exit 10 = already on it). Bypass only
with `RELOAD_GATE_BYPASS="<Tom's words>, <when>"`. Harness daemons (temp `PASEO_HOME`) are exempt.

Clean logs means no `[paseo]` error lines and no stack traces around the reload.

**A harness run never shares a live login: no symlink, hard link, copy or env var.** Claude keeps its refresh lock
in its config dir, so two processes with different `CLAUDE_CONFIG_DIR`s that share one login can refresh at the same
time. The refresh token is single-use, so one of them burns it and the live session is signed out. This happened on
2026-11-17. A temp config dir with `.credentials.json` symlinked in: the harness Claude refreshed, wrote its own file
over the link, and the real file was left with a dead token. A live run (real Claude or Codex agents) waits for a
harness-only login that Tom makes (e.g. `claude setup-token`) and approves first.
`~/paseo-harness/tools/no-shared-login.mjs` refuses a run whose temp dirs hold a link to, a hard link of, or a
possible copy of a real login file, or whose env carries a login. It uses stat only and never opens a login file.
Never read a login file's contents, not even to check this.

### 3. Backend, over the protocol

`probe.mjs` calls any plugin RPC without a UI, against the running daemon:

```sh
node probe.mjs rpc smart-session.budget '{}'
node probe.mjs rpc smart-session.context '{}'
node probe.mjs rpc smart-session.settings.get '{}'
node probe.mjs rpc smart-session.enrolment.state '{}'
node probe.mjs rpc smart-session.guard.status '{}'
node probe.mjs agents            # id, status and lastUsage for every agent
```

Round-trip anything that writes, and put the setting back afterwards. Nothing here should be run
against a daemon whose agents you do not own.

### 4. The agent-facing side

Hooks are plain stdin/stdout programs, so exercise them directly rather than by waiting for a
session to hit a threshold:

```sh
echo '{"session_id":"s1","transcript_path":"/tmp/t.jsonl","cwd":"/tmp"}' \
  | PASEO_HOME=$(mktemp -d) node hooks/context-threshold.mjs
```

`hooks.test.ts` drives every hook this way. Remember that Claude Code validates
`hookSpecificOutput.hookEventName` against a *smaller* union than its list of events, and rejects the
whole output on a name outside it.

### 5. The UI

The screens, the pills, the chat rows and the Command Center items can only be checked by looking. Say so plainly
when you have not looked, and never describe a screenshot you did not take.

## Create a release

- Release user-facing features, bug fixes, compatibility changes, data migrations, or installer
  changes. Documentation-only edits normally do not need a release.
- Use SemVer: patch for compatible fixes, minor for backward-compatible features, major for breaking
  behaviour, storage, or compatibility changes. Anything that changes an on-disk shape is major
  unless it migrates.
- Update the version in `package.json` and its lockfile, `PLUGIN_VERSION` in `shared/version.ts`
  (`version.test.ts` fails until they match), plus the pinned npm and Git versions in the README
  install section. Keep badge styles consistent; update the Paseo minimum only when
  compatibility changes.
- **Release notes: one format for every GitHub release**, shared with Tom's other plugins (Follow-up). The publish
  workflow builds the body with `release-notes.mjs` from git at the tag and creates (or rewrites) the GitHub release,
  titled `Smart Session vX.Y.Z`, after npm is verified. Never write a release body by hand. The layout:
  `## What's new` (the notes), `## Install` (install and update commands; a prerelease also names npm's `beta`
  dist-tag and the current stable; then the Paseo minimum), and one line saying the release passed verification.
  - **A PR that changes something users see adds `changes/<branch>.md`**: "- " bullets saying what the user gets
    (rules in `changes/README.md`; `npm run verify` lints them: no em dash, emoji, PR numbers, or bullet over 240
    characters).
  - **A beta's notes** are the fragments its tag added since the previous release tag. A beta that changes nothing a
    user runs says "Maintenance release; no user-visible changes."; one that changes runtime code with no fragment
    fails the release.
  - **rc and stable notes are curated, never a dump.** Before an rc or stable, run `node release-notes.mjs prepare
    X.Y.Z`: it moves the pending fragments into a new `## X.Y.Z (date)` section of `CHANGELOG.md` and deletes them.
    Then rewrite that section by hand: a one- or two-sentence lead, bullets grouped under `### <what the user gets>`,
    biggest first, and a closing `### Upgrading from X.Y` for breaking changes, migrations, security notes or manual
    steps. Every `X.Y.Z-rc.N` carries X.Y.Z's section; for a minor or major, that rc is where Tom approves the notes
    (below).
  - The workflow refuses, before anything reaches npm, when the notes are missing, empty or boilerplate only ("Bug
    fixes", "See commits"). `node release-notes.mjs body vX.Y.Z` prints the body it will publish; `release-notes.test.ts`
    holds the rules and pins the workflow to them.
  - In-app What's new stays for majors only; the GitHub release always carries the notes.
- Before pushing the release tag, require a clean current `main`, verified GitHub and npm ownership,
  passing checks, `npm pack --dry-run`, a successful plugin reload, clean logs, and a secret audit
  of the exact release snapshot.
- Tag the exact release commit as `vX.Y.Z` and push the tag. `.github/workflows/publish-npm.yml`
  verifies that the tag matches `package.json`, reruns the release checks, inspects the package,
  and publishes through npm Trusted Publishing; do not run `npm publish` manually except to
  recover from a diagnosed workflow failure.
- **Betas only by default.** `release-tag.mjs` picks the npm dist-tag before anything else: a
  prerelease version (`X.Y.Z-beta.N`) publishes to `beta`, and a stable version fails the workflow
  unless someone runs it by hand (`workflow_dispatch`) with `allow_latest=true`. Moving `latest` is
  always a deliberate manual run, allowed only under the permission rule below. The workflow then checks that the release sits on its tag and that
  a beta never moved `latest`. `release-tag.test.ts` holds the rules and pins the workflow to them.
  A prerelease's GitHub release is marked pre-release.
- **Release permission** (Tom, 2026-12-08: "Please don't release minor version before me approving the release
  notes in an rc" / "patch versions are fine, I trust you"). No agent releases outside these rules. Features and fixes
  ship to a beta by default (`X.Y.Z-beta.N`, npm `beta` dist-tag); betas need no ask.
  - **A minor or major stable** (`X.Y.0`, and its `allow_latest` run) ships only after an rc (`X.Y.0-rc.N`) carried its
    final curated notes, was installed, and Tom approved those notes. Cut the rc, install it, tell him, and wait. His
    OK naming the version is not enough on its own. Quote his approval of the notes in the release commit body.
  - **A patch** (fixes only) needs no per-version ask: beta first, then tell Tom it shipped. A hotfix is a patch too
    and needs no ask either (Tom, 2026-12-05: "If it's not that hard I give you perms to release a patch by
    yourself"); it may skip its own beta when the fixed code already ran live in a beta. Tell Tom after it ships.
- Wait for the publish workflow and npm registry propagation, then verify installation with
  `paseo plugin install npm:paseo-smart-session@X.Y.Z` on Paseo 0.9 or newer. Check the GitHub release the
  workflow published, and test the public tag-pinned installer and badge URLs.

Never move or rewrite a published tag. Ship corrections as a new patch release.

## Automated publishing recovery

The npm release workflow supports `workflow_dispatch` with an existing `tag` for recovery without rewriting tags. It checks that the checked-out tag is on `main` and matches package versions. Use Node 24 and npm 11.20.0 with GitHub OIDC; do not set `registry-url` on setup-node or configure token-placeholder authentication. Retrying an already-published package requires its registry integrity to match the packed snapshot. A new publish is verified against the registry before downstream release steps continue.

## Agent tools

The tools live in `server/agent-tools.mjs`, shared by both transports. `server/session-mcp.ts` attaches them only to
interactive Claude/Codex sessions:

- **Native (Paseo 0.15+).** `server/native-tools.ts` puts them on `request.tools` as `smart_*`; the daemon serves them
  through the agent's own Paseo MCP and calls them in this process (`index.server.ts` records every RPC handler so
  they run in-process). The caller's id is the daemon's. Names keep the `smart_` prefix: a collision with Paseo's own
  tools fails the agent's whole Paseo tool list.
- **Stdio fallback** for this launch only, when `request.tools` is absent (0.14), the daemon's MCP or its injection
  is off, or the provider's `paseoTools` disables them.
- `SMART_SESSION_TOOLS=native|stdio` in the agent env tells the hooks which names to use (`named`/`forTools` in
  `server/hooklib/context.mjs`); sessions opened before the change keep the bare names.
- **Updates detach native tools.** A plugin reload drops them from open sessions until each reopens. Paseo (0.15-0.16)
  reopens a session only for a prompt that arrives while the agent is idle; messages to a busy agent run on the
  detached session, so a busy agent can stay detached for hours (the cause is Paseo's: tools are bound to the worker
  instance and re-bound only by a session open). The worker records its instance
  (`tools-instance.json`) and each attach its instance (`tools/native-<agentId>.json`); a mismatch is "detached", and the
  agent is pointed at the bridge (`bridgeCommand` ... `mcp.mjs call <tool> '<json>'`, on the desktop app's runtime there) meanwhile.
- **Invariant `hooks-act-only-for-the-agents-own-session`**: `PASEO_AGENT_ID` doesn't prove a hook runs in the agent. A
  `claude -p` started from the agent's shell inherits it. Every hook that speaks to or records for the agent checks
  `isNested` (`server/hooklib/nested.mjs`) first; `hooks/name-session.mjs` and `NO_SHELL` in `server/session-mcp.ts` give it what
  it reads. `publish-as.mjs` doesn't: it is about the account, which the child shares.
- **Invariant: a detached session is told once per worker instance, through a hook that actually fires.**
  `detachedOnce`/`markDetachedTold` (`server/hooklib/context.mjs`, latch `tools/told-<agentId>.json`) gate it; it rides
  `PostToolUse` on any tool (`context-threshold.mjs`), `PostToolUseFailure` on `mcp__paseo__smart_.*` and
  `UserPromptSubmit` (`hooks/detached.mjs`). A failed MCP call raises `PostToolUseFailure`, never `PostToolUse`
  (`RESEARCH.md` §3.5), and a client that re-listed its tools never calls `smart_*` at all. The asks still append the
  notice, since they name the tools. 2026-11-11: the notice sat on `PostToolUse` for a failed `smart_*` call and never
  reached a session.

`check-native-tools.mjs` (`npm run test:native`, in CI) proves it against an isolated daemon: no per-agent server,
the tools answer as the calling agent, and across a plugin reload the native call fails mid-turn, the bridge works,
and the native call works again after the next prompt. `--start-time` measures opening an unloaded Claude agent with
no tools, the stdio server and native tools (local only; needs a logged-in `claude`).

## Publishing as the main account

- An artifact belongs to the account of the session that publishes it. `hooks/publish-as.mjs` (a `PreToolUse` hook,
  matcher `Artifact|ArtifactData|ArtifactComments`, timeout 180 s; logic in `server/hooklib/publish-as.mjs`) asks the
  plugin (`smart-session.publish_as.start`/`.wait`) whether to take a call over, and when it does answers "deny" with
  the result. That reason leads with the success and says not to retry; `publish-as.test.ts` pins the wording. The same
  script as a `PostToolUse` hook on `Artifact` (timeout 15 s) sends every direct publish and read to
  `smart-session.publish_as.record`, which writes the session's account and the version into `publish-as/pages.json`.
- The decisions are pure, in `shared/publish-as.ts`. A new page goes to the target when the caller is on another
  account. A call on an existing page (a republish or asset upload, an Artifact `read` or `list` of files/assets, any
  ArtifactData or ArtifactComments call) goes to the page's recorded owner, which may be the target or a seat. A url
  nobody recorded, from a caller off the target, is a guess at the target. Everything else passes through.
  ZeroSub unreadable: pass, with a note.
- **Invariant: what the person sees is the target's (`publish-as-show`).** The person opens every page as the publish-as
  target, so `open`, `pin` and `unpin` (`show` in `classify`) run on the target, and only for a page the target owns: a
  page recorded as another account's is refused before any helper (`not-target-page`, whoever asks), and a url nobody
  recorded that the target can't see is denied (`noFallback` on the result), never run on the caller's account the
  way a read falls back. `list` without a url and `quickstart` (`account`) are the target's too, so a seat never hands the
  person a seat page out of its own listing. `delete` stays the caller's (it needs the person's confirmation). A
  publish's auto-open happens in the session that publishes, which is the helper on the target. `mayRoute` in
  `server/hooklib/publish-as.mjs` mirrors `classify`. Root cause it fixes (2026-12-08): these actions passed through,
  so a seat session checked, showed and listed pages with the seat's sign-in; the CLI's `open` asks with the session's
  own credentials. `publish-as-routing.test.ts` (class 7).
- **Invariant: a page a session published stays editable from whatever account the session moves to.** Every publish
  and read has an owner row (helper, `PostToolUse` record), and routing goes by the newest row for the url, never by
  the caller's current account. Root cause it fixes (2026-11-10 to 11-17, the most common failure): a session published
  directly on main, pace or a limit moved it to a seat, and its next update failed with "deleted or no write access"
  because only helper-made pages were recorded. `publish-as-routing.test.ts` (class 1) runs that move.
- **Invariant: only a read falls back to the caller's account; an update never does (`no-update-fallback`).** When
  the target can't see a page (`not-owner`) or can't take a guess (signed out, set aside, out of usage), a read (an
  Artifact `read` or file/asset listing, an ArtifactData or ArtifactComments `read`/`list`/`get`/`query`:
  `isReadCall`) runs as it was on the caller's account, since nothing it does reaches the person and a legacy seat page
  stays readable. Anything else (a republish, an asset upload, a data or comment write, and `open`/`pin`/`unpin`) is
  denied with "publish the file again without url" (`notTargetPageReason`, `noFallback` on the result), so a main copy
  gets made. Root cause it fixes (2026-12-08): an update the target couldn't see ran on the seat and made or kept a
  seat page whose link reached the person. `publish-as-routing.test.ts` (class 1).
- **Invariant: a seat never publishes a page meant for the main account.** A signed-out or set-aside target is a
  refusal (`target-unusable`) with the reason and the fix, not a pass-through onto the seat; only a read of a guess
  may fall back (above). A sign-in failure in the helper (`auth`) is
  retried once in a fresh helper after 10 s (Claude's refresh tokens rotate; the loser of a refresh race fails and a
  later process reads the winner's token), then reported as such (class 5).
- **Invariant: a helper never overwrites a version its caller didn't see.** A republish is two turns of one helper:
  `readPrompt` (view the live version, never Read the saved page), then `publishPrompt` only when the live version is
  the one the caller last published or read (`versionId` on its row). Otherwise the outcome is `conflict`: the live copy
  is saved under `publish-as/live/` and the caller is told to merge and publish again; its row then holds the live
  version, so the next publish goes through, and the helper's own viewed version keeps Artifact's native guard for a
  change between the two turns. Rows without `versionId` (older ones) aren't checked. A
  claude-artifacts read of a long page returns one part and marks its version `<id>#part`: that is never recorded
  (`partial`), so the caller's own publish stays on record and an unseen change is still a conflict. Root cause (2026-11-17): the old
  prompt read the page in full first, which marked the newest version viewed and switched the native guard off, so two
  helpers overwrote a concurrent change within a minute (class 3).
- **Invariant: a refusal for an unviewed live version is a conflict, and one publish after it goes through.** Since
  2026-11-24 the Artifact tool counts a read as viewing a page the session didn't publish only once its saved file is
  Read in full ("counts as viewed only once you have Read every line"). So once the version check passes, and only
  then, `publishPrompt` has the helper Read that file before it publishes (`readToView` in `readTurn`). A publish
  refused with "You hadn't viewed the live version" (`liveRefusal`, every known wording) is outcome `conflict`, never
  `failed`: the live copy from the refusal is kept under `publish-as/live/`, its version goes on the caller's row,
  and the caller is told to merge (or, when it is the version the caller saw, `unchanged`, to publish again as is).
  Root cause (2026-11-24 to 11-26): the read prompt forbids Reading the saved file, so every republish was refused,
  logged `failed`, and each retry was a fresh helper refused the same way; after 2-3 tries callers published a new
  page instead (`publish-as-routing.test.ts`, class 6, the real refusal text).
- **Invariant: a publish-as helper runs none of Smart Session.** Every hook returns at once for
  `SMART_SESSION_PUBLISH_HELPER=1` (`isPublishHelper` in `server/hooklib/context.mjs`); `session_open` gives a helper
  (by label or env) no tools, and the helper is created with `plugin-tools/enabled=false`. What a helper did is read
  from its tool calls on the daemon timeline (`turnItems`, `readTurn`), not from its last message. Root cause
  (2026-11-17): the context hooks fired inside a helper at 97% after it read a whole page, it asked for compaction, its
  last message was prose, and a real publish was logged as "reported no url" (class 4).
- **Invariant (`helper-is-a-subagent`): a publish adds no workspace; the helper is the caller's subagent.** A helper
  with a caller is created with `callerAgentId` (Paseo places it in the caller's workspace and folder) and Claude's
  `additionalDirectories: [stage folder]`; staged copies are absolute paths. It carries Paseo's `paseo.parent-agent-id`
  label with the caller's id. Only with no caller, or one the daemon refuses, does it go to the one background stage
  workspace helpers share (its id in `publish-as/stage-workspace.json`, for the stage folder). A shared workspace the
  daemon refuses (gone, or anything else: the publish comes first) is replaced by the next helper's own; one
  that can't be recorded is archived with its helper. The caller's workspace is never archived. `cleanup-stage-workspaces.mjs` archives the workspaces earlier
  versions left (one per publish), only those whose helpers are all gone and logged in `runs-*.jsonl`, never the
  shared one. Root cause (2026-12-21): Paseo put each helper in a new background workspace, hundreds in a month, listed
  in Paseo and in Follow-up's Home. Tests: `helper-leaves-nothing-behind.test.ts`.
- **Invariant (`helper-tool-agnostic`): a helper works with whichever artifact tools its session has, and nothing in it
  depends on one tool name.** Claude Code turns the Artifact tools off for some logins and gives the claude-artifacts
  MCP tools instead, and it can switch between two turns of one session. Every helper prompt (`callLines` in
  `shared/publish-as.ts`) offers the Artifact-family call as the caller made it and, for a session without it, its
  claude-artifacts equivalent translated in code (`mcpView` get_artifact, `mcpPublish` publish_files or upload_asset,
  `mcpAccess` read_artifact, list_files, list_assets), named tools only, never a wildcard; with no equivalent it says to
  call nothing. `readTurn` reads either (`via`). A republish sends the version the view step saw as `base_version`
  (plus `shared_live`, and `artifact_title` for a public page); a 409 is a `conflict`, never retried or overwritten.
  `shared_live` comes from whichever view ran: get_artifact's `read`, or the Artifact read header (`sharedFromHeader`),
  since the view and the publish can run on different tools. A refusal that names the sharing it wants
  (`mcpSharedNeeded`) goes once more with it: stating it changes nothing, so sharing is never changed by a publish. A
  claude-artifacts publish may Read only the files it publishes (the tool reads what it sends). A new page's title is the
  caller's, else the page's own `<title>`. With neither tool, or a call with no equivalent (a typed page, a file copied
  from another artifact, ArtifactData or ArtifactComments), the result says so in one line. Root cause (2026-12-22): the
  main account's sessions lost Artifact, the prompt allowed no other tool, and every republish failed. Tests:
  `publish-as-artifact-tools.test.ts`.
- **Invariant (`mcp-call-rebuilt`): what a hook is shown for a claude-artifacts call is never run.** Claude Code (seen in
  2.1.354, undocumented) shows hooks each `mcp__claude-artifacts__*` call as the Artifact, ArtifactData or
  ArtifactComments call it resembles, with the call itself in `mcp_call` and `unread: true` when it couldn't show it
  whole. The look-alike loses things (a stylesheet-only publish names the stylesheet as `file_path`, the page;
  base_version, removals and read ranges are gone), so `callerCall` rebuilds the Artifact call from the original. A
  parameter or tool it doesn't know makes the call `unsupported`: it runs as it is on the caller's account, with
  `notRoutedNote`, never with something dropped. An update without the
  page (`filesOnly`) sends a data file as `file_path`: right for a page made from a type, refused by a plain page, and an
  HTML file is never sent that way because it could replace the page. Calls about no page (`NO_PAGE_TOOLS`, mirrored in the hook) pass at
  once. The caller's `base_version` is the version it saw. In the owner record only a whole `read_artifact` counts as
  seeing the page: not get_artifact, one file, or a `#part`. Root cause (2026-12-23): the extra parameter went to the
  helper's Artifact tool, which refused every such call. Tests: `publish-as-routing.test.ts`, `mcp-call-rebuilt`.
- A helper's session has seen none of a page's supporting files, and the Artifact tool refuses to replace or remove an
  unseen one. When the live version is the one the caller saw, and only then, `runHelper` names the caller's own `files`
  in `overwrite_unread`. A page made from a type answers "Created a new Artifact at" and "Updated the Artifact at", not
  "Published" (`MADE`): read as failures, they had callers publish twice (both found live 2026-12-23).
- **Invariant (`small-replies`): what the open app reads on its own doesn't grow with history or the number of sessions.**
  The bundle's standing reads ask for only what is drawn: `guard.status {app: true}` and its feed carry pending holds
  (`appPauses`), `subscriptions {brief: true}` and `budget {brief: true}` leave out the charts' data, and
  `enrolment.state {since}` sends the enrolled list only when it changed. What one open thing needs, it reads itself: an
  open account row its charts (`{accountId}`), a chat card how its finished hold ended (`guard.settled`, once). A bare
  call still gets everything, for other callers. An idle login's reset slides with the clock, so `finishedWindows` drops
  blocks that were replaced before their reset with nothing used. Root cause (2026-12-23): 340 KB, 231 KB and 95 KB a
  read on a host with 450 workspaces. Tests: `small-replies.test.ts`.
- **Invariant (`helper-limits`): a helper's limits hold outside the helper, never only in its prompt.** It runs in mode
  `default` with `permissions.ask: ["*"]`, so every tool call it makes, one the person's or the folder's settings allow
  included, waits as a permission request, and `step` in `server/publish-as.ts` answers it from the turn's `HelperGate`
  (`gateAnswer`): the job's one call, once a turn, always with the job's own input in place of what the helper wrote; a
  Read of a staged file, or of the live copy a republish must view; a ToolSearch rewritten to load only the offered
  tools. Anything else is refused at once, so nothing waits for a person, and a background agent's requests notify
  nobody. A turn that made no job call says which tools it tried (`deniedReason`); `MAX_REFUSED` ends one that keeps
  asking. A claude-artifacts publish asks with a reference in place of each file (`artifact-file://<store>/<sha256>`) and
  refuses an approval that changes them, so `fileRefs` keeps them, only when each is a staged file by name and content.
  With the ask rule on, Claude Code gives a login that has only claude-artifacts the Artifact tool back, so that path is a
  fallback: check it live without the rule. Never `bypassPermissions`, never `allowedTools` (an allowed tool skips the check of its input), in any of the
  three placements. `NEVER_NEEDED` only keeps useless tools out of the session; the gate is what holds, so a new tool
  needs no entry. Not covered, because no tool call is involved: the folder's CLAUDE.md, its hooks and its MCP servers
  still load with the session, and what a page says can still reach the helper's words. So a link in its reply counts only
  beside a call that ran, or when the timeline couldn't be read.
  If the plugin stops mid-publish, a waiting request stays unanswered, never allowed. Root cause (2026-12-22): the
  helper had every permission on the main account, limited by prompt text only, while it reads content other people can
  write. Tests: `publish-as-limits.test.ts`.
- Only an ownership signal is `not-owner` (`isNoAccess`): a 403 that names another reason (an undeclared capability) is
  `failed` with the tool's own words. An asset upload replaces nothing, so the version check doesn't stop it, and the
  caller's row keeps the version it last saw.
- `server/publish-as.ts` runs the helper: create (background, Haiku, chosen id, label `smart-session.helper=publish-as`,
  env `SMART_SESSION_PUBLISH_HELPER=1`, in the caller's own workspace as its subagent), pin with ZeroSub's `zerosub.agents.account`, reopen with our own
  `refreshAgent` (ZeroSub's CLI reload doesn't find a new background agent), confirm ZeroSub's session record says the
  target, then prompt, wait (capped), and archive in a `finally`. One at a time; each run is logged. Never prompt a
  helper that isn't confirmed on the target, and never read a credential file.
- **Invariant: the helper never runs on an account other than the publish owner, and it only runs on a limited owner
  when "Use the main account's Extra usage when it's out" (`publishAsExtraUsage`, off by default) is on and credits
  remain** (`publish-as.test.ts`). `limitedTarget` decides from ZeroSub's `limitedUntil`/`limitKind` and the reading's
  `extraUsage`. Refused (setting off, Extra usage off, or used up) means no helper starts: the hook denies
  with `refuseReason` (reason and fix, pinned), the run log records `refused`. Allowed means the pin carries
  `allowLimited`, which ZeroSub 1.5.1-pace.12+ honours for one-shot helpers only (no routing swap, no failover move or
  continue); an older ZeroSub ignores it and the account check fails with `wrong-account`. The account is checked again
  after the turn, so a helper moved mid-turn is never a success. With the setting on and no Extra usage reading yet, the
  helper tries (a publish is worth a dollar; ZeroSub turns a spent account into a budget limit), and each run logs
  `extraUsage`. `publish-as-zerosub-e2e.test.ts` runs ZeroSub's real routing and pin schema against our pin when
  `ZEROSUB_DIR` names a ZeroSub install (skipped in CI). Root cause it fixes (2026-11-13): with the owner
  limited, ZeroSub's routing swapped the pin for the seat and every publish failed with `wrong-account` after a spent
  helper.
- Hooks follow features (`managedFor` in `server/install.ts`): the compaction hooks are registered while Smart Compact is
  on (except `Stop`, which also names killed background jobs and rides any feature), the publish-as `PreToolUse` and `PostToolUse(Artifact)` while publishing as the main account is on, and each is removed when its feature is turned
  off. So "Register the hooks" stays usable with Smart Compact off, and a fresh install with Smart Compact off still gets
  the Artifact hook (`install.test.ts`).
- A hook is ours only when it runs a shim in this load's own data directory (or an old install's `hooks/`). Another
  Paseo home's shims are that home's: a sandbox load (temp `PASEO_HOME`, real `HOME`) once stripped the real
  install's hooks from `~/.claude/settings.json` with `installHooks` off (2026-11-17). `install.test.ts` pins it.
- **Invariant: the default home always ends with exactly its own hook set; a sandbox never writes the person's
  settings.** `ownsSettings`: the default Paseo home (the account's `~/.paseo`, from the passwd entry, not `$HOME`)
  owns the Claude settings it naturally uses. Any other home writes only a settings file named inside its own `HOME`
  or `CLAUDE_CONFIG_DIR`, and never one whose real path is in the person's `~/.claude` (a link included). The owner
  manages its own entries whatever else is there, keeps a live home's, and removes a gone home's (shim folder
  missing): it never defers to another home. 3.8.0-beta.3 deferred to any other home's entries, so a file holding
  only a sandbox's got none of the real home's, and with both, features off then on left the real home with none.
  `install.test.ts` checks the three cases and 400 random sequences of loads, sandbox loads and feature toggles.
- **Invariant: a load never removes working hooks it doesn't own, its own included; a single custom home is the
  owner.** A non-owner changes nothing in the file (the report says `managedBy`). When `~/.paseo` has no Smart
  Session (no `plugin-data/smart-session/hooks`), any home owns the person's settings: a custom `PASEO_HOME` such as
  `/data/paseo` is then the only home there is. A sandbox on such a machine may add guarded entries (a missing shim is a
  no-op) that the owner removes once their shim folder is gone. Real paths are resolved by hand through a link whose
  target doesn't exist yet (`realOr`), so a sandbox's `settings.json` linked to the person's not-yet-written file is
  still the person's. 3.8.0-beta.4 made a custom home a non-owner that took its own entries out: an upgrade from 3.7.0
  went from 7 hooks to 0. `install.test.ts` runs that upgrade with and without Smart Session in `~/.paseo`.
- Owner names come from `ownerName`: the person's own label or a neutral name, never an email or a generated label.
- **Invariant: hooks installed in the main settings reach seat sessions, and the check says so only when they don't.**
  A seat session reads its ZeroSub home's `settings.json`. Since ZeroSub 1.6 that is a file ZeroSub generates (home
  marked by `settings.account.json`): main's settings with the account's overrides on top, each `hooks` event's list
  joined with main's entries first, rewritten whenever a session starts on that account (30 s TTL), and a link there is
  replaced with it. Older ZeroSub linked it to the main file. So Smart Session writes only the main file and never
  into those homes. `server/settings-links.ts` (read-only) flags a generated file only when it lacks one of main's hook
  entries (`stale`; fix: start a session there), a non-generated copy (`copy`), a link elsewhere and a missing file;
  `install()` reports them in `homes`, shown on the settings page and by `publish_as_settings`. Root cause it fixes
  (2026-12-08): every generated home was flagged as a copy with an `ln -sf` fix that ZeroSub would undo
  (`settings-links.test.ts`).

## Moving old history aside (`shedHistory`, off by default)

A long-lived Claude agent's chat replays its whole transcript (`transcript-history.js` reads `<sid>.jsonl` and
`<sid>/subagents/**`), although Claude itself reads only what follows the last compaction. With the setting on, the
records before that point move into a backup and the transcript keeps the rest, in place, under the same session id.

- **Invariant: an agent's id and its post-compaction context survive a shed.** Same agent record, same session id,
  same file path; the chain Claude loads (leaf back to the newest boundary, with the preserved segment relinked) is
  byte-for-byte what it was. `planCut` (`shared/history-shed.ts`) recomputes the chain on the planned result and
  refuses on any difference.
- **Invariant (`shed-asks-the-daemon`): the agent's saved session comes from the daemon** (`persistence` on the agent it
  returns), never from Paseo's files: 0.23.0 moved those into its database, and every move stopped without a word. An
  agent the daemon doesn't know, or no answer, is an error that is logged or shown and changes nothing. The open hook
  waits 5 s for the answer. Tests: `history-shed-daemon.test.ts`, which runs without an `agents` folder.
- **Opt-in only.** `shedHistory` is true only when the stored value is exactly `true`. No migration, default flip or
  prompt turns it on; fresh installs and upgrades stay off (`history-shed.test.ts`). Codex and other providers are
  never touched.
- **The cut** (`planCut`): the earliest of the newest `compact_boundary`, the live chain's records and the boundary's
  `preservedMessages`. Only chain and per-request types move (`MOVABLE_TYPES`); metadata records before the cut stay.
  Refuses with no boundary, a boundary as the last line, a broken chain, or less than 1 MB to move.
- **Two phases.** `prepare` (agent closed, 5 s after `agent.closed` and in a 15 min sweep over closed agents; never
  wakes one; refuses while anything holds the file) indexes, plans, and writes a verified full copy to
  `$PASEO_HOME/plugin-data/smart-session/history-shed/backups/<project folder>-<hash>/<sid>/<plan>/`, plus subagent
  files older than the boundary. Backups never go under `~/.claude/projects`: Claude Code's `cleanupPeriodDays`, a
  removed ZeroSub account home and recursive `.jsonl` scanners all reach there. 3.8.0-beta.1 kept them at
  `<project>/<sid>/shed/`; `migrateBackups` copies those over, verifies each file, repoints the plan, and leaves the old
  folder as it was. `commit` runs only in `agent.session_open` for a resume, import or history view (`openIsSafe`;
  never on create or refresh, where the old runtime is still alive).
- **Invariant: a subagent the kept history names stays.** A subagent file leaves `subagents/` only when its newest
  record predates the boundary and neither its agent id nor its `.meta.json` `toolUseId` occurs in the kept bytes.
- **The open hook** (`server/history-shed-open.ts`): Paseo gives a hook 30 s, then sends `hook.cancel` (the hook's
  `signal` aborts) and fails the open. The budget (12 s before any rename) counts from the hook's entry, and the
  signal is checked up to the rename. One piece of work per agent: an open that arrives while an earlier one is still
  working aborts it, waits, and changes nothing. After a canceled open (`overranAt`), the next open leaves the files
  alone. It never throws.
- **Invariant: off means off.** With `shedHistory` false an open reads no transcript and moves no subagent. It only
  runs what the person asked for (a restore, or a shed requested for that agent), or finishes a commit, restore or
  rollback a kill interrupted (`needsRecovery`: the plan's state, its rollback record, or a stat of its second
  names), so no line is stranded. For those no subagent moves (`settle(..., { moveSubagents: false })`). The sweep
  doesn't run at all.
- **Invariant: only a requested plan commits while the setting is off.** `history_shed.prepare { agentId }`
  (`requestShed`) prepares one closed Claude agent whatever the setting says: the same refusals as the sweep, plus
  `not-closed` (Paseo's row) and `restore-pending`, and no size thresholds (still 1 MB moved at least). Its plan is
  marked `requested`; a plan the sweep already made for that session is marked instead of a second backup. At the
  agent's next safe open a requested plan commits like a sweep plan with the setting on; a sweep plan with it off
  never does. The status gives each plan's `origin` (`requested` or `sweep`). Pinned by the beta.4 review tests in
  `history-shed.test.ts`.
- **Commit checks, under a lock file beside the plan**: no unreadable plan for the agent; the resolved path is the
  planned one; no process holds the file open or carries the session id on its command line (Linux `/proc`; elsewhere
  it refuses); the open file matches the original stamp (size, mtime, inode, sha256); the backup and every moved
  subagent's backup still verify; no subagent file changed or appeared. It writes a temp file with the transcript's
  mode from the open file, checks its sha256, checks holders again, saves the plan as `committing`, links the
  original to `.<sid>.jsonl.shed-<plan>.orig`, then does the last look and the rename synchronously (`swapNow`).
  After the rename, holders of the old inode (matched by inode through `/proc/*/fd`) and its size decide: quiet
  drops the second name, otherwise a rollback. A drop that fails (the original changed after the check) is a late
  write too, never ignored: those bytes would sit only under the second name. Subagent sources go one by one, each
  after re-verifying its copy.
- **Invariant: a rollback killed at any step is finished by the next settle.** `startRollback` saves a record on the
  plan (`rollback`: kind, the replacement's size, the original's verified size, bytes copied) before its first step.
  `finishRollback` works from the files and the record, each step safe to repeat: it links the replacement as `.new`,
  or reuses a `.new` that has the transcript's inode; renames the original back; appends the replacement's whole
  lines past its planned size in one `O_APPEND` write (not interleaved with another writer's), exactly once
  (`appendOnce`): the record notes the transcript's size before each write (`appendFloor`); the next pass finds an
  earlier write by the chunk's first line, compares byte by byte and appends only the rest. 3.8.0-beta.3 looked for
  the whole chunk, so a replacement that grew after a kill between write and record got its first lines twice.
- **Invariant: a torn tail is cut only with proof it is the rollback's own short write.** A torn tail is waited on
  first (half a second: another writer may be mid-line). It is cut back to its last whole line only when the pass
  whose write came back short recorded where its bytes landed (`shortWrite`: start, length, offset in the chunk;
  recorded only when the file then ended exactly there) and those bytes are still exactly the file's end. Anything
  else torn (another writer's line that looks like the chunk's start, a write a kill interrupted) is never cut: the
  rollback stays pending, the log says why and `.new` keeps every line. 3.8.0-beta.4 took `appendFloor` as proof, so
  after a kill before the write it cut another writer's torn line. Then it drops `.new` once
  no process holds it. A torn last line stays in `.new` and the log says so. Only then is a shed discarded or a
  restore committed again. Before 3.8.0-beta.3, a rollback killed after its link made every later settle fail on
  `link()` with EEXIST, which the lock took for contention (stuck in `committing`), and one killed after its rename
  stranded the replacement's lines when settle discarded the grown original.
- **The lock**: an exclusive file beside the plan with the owner's pid; only the lock's own `open()` EEXIST means
  another holder. An error from the work inside is the work's.
- **Crash recovery** (`settle`) first finishes a rollback (a record, or a `.new` 3.8.0-beta.2 left without one),
  before any other decision. A committed plan with a second name beside the transcript drops it when it is the backup
  byte for byte, and rolls back when it is the backup grown (moved subagents are copied back). Then it reads the files to decide: two names of one file lose the second; the planned result
  (by prefix: Claude may have appended since) means finish, or roll back if the old file was written to; the original
  means try again later; the original plus new lines discards the plan and keeps its backup. Anything else is left
  alone. A restore interrupted after its rename is finished the same way. `env.step` is the crash seam at every step.
- **Bounded, since nothing is deleted:** an agent with two unused backups (plans its transcript moved past before the
  commit) is not prepared again (`unused-backups`) until the user removes one.
- **Restore** (settings, per agent; also a `committing` plan) runs at the agent's next safe open: it copies the current
  file aside first, writes backup plus everything appended since, and swaps it in exactly as a commit does, last look
  and rollback included. Moved subagents are copied back. A restored agent is not shed again. Every check after a
  rename is by prefix: Claude, or a stray writer, may append to the new file at once (`race-check.mjs` in the harness
  found restore comparing the whole file).
- Plans are written to a temp name, synced, renamed, and the folder synced; backup folders are synced too. A plan file
  that doesn't parse is logged (`plan-unreadable`), listed in the status RPC, and its agent is left alone.
- The status RPC lists `leftovers` (`leftoverFiles`: `.shed-*` / `.restore-*` second names beside any planned
  transcript, by stat) and `rollbackPending` per plan. A canary checks both are empty first.
- The gain is load time and chat length. Disk use goes up by the moved part, because the copy stays.
- Runs log to `history-shed/runs-YYYY-MM.jsonl`, plans live in `history-shed/plans/<agentId>/`.
- The chat row goes through the host API only an RPC handler receives (`server/host-api.ts`, `host-api-inside-its-call`:
  used only while that handler runs, since Paseo 0.23 closes it after; the guard and the compaction notices do the same). `notedAt` records it; a commit that outlived its process gets the row at the next open. Paseo keeps a
  Claude agent's plugin rows in memory only, so the row is gone after a daemon restart; the settings list is the record.

## Chat timeline

Timeline transforms must not break Paseo's grouping. Paseo groups only tool_call and thought items, and a transform can
only return plugin items, so a transformed call always leaves the group and renders loose. Every agent tool is
classified in `TOOL_PRESENTATION` (`shared/chat.ts`); routine bookkeeping returns null and stays Paseo's own call, and
only a moment the developer must see becomes a row. Classify a new tool there (`chat-grouping.test.ts` fails otherwise).

## Public repo: no real identifiers

This repository is public, and so is everything built from it: npm packages, release files, PR and issue text. A name that lands in a commit stays in git history and in every published package, and removing it later takes a history rewrite, npm unpublishes and GitHub Support. Keep real-world identifiers out of everything you write here.

- **Never write** the developer's employer or its domain, GitHub org or repo names, Slack or Linear workspace URLs, cloud project, service, registry or deploy-label names, customer names, colleagues' GitHub logins, work email addresses, real machine hostnames, or absolute home paths. This covers code, defaults, tests, fixtures, docs, screenshots, commit messages, PR titles and descriptions, review replies and issues.
- **Use fictional stand-ins:** org `example`, repo `example/app`, project `acme`, host `dev-box`, email `alice@example.com`, path `/home/user`. Ticket keys such as `ABC-123` and first names on their own are fine.
- **Machine-specific values live on the machine.** Which services to watch, who reviews, local paths: read them from local settings. Never ship them as defaults in the code.
- **Output from real data stays local.** Logs, sample results and screenshots from a run on the developer's real setup don't go into a commit or PR as-is. Describe them, or swap every real value for a fictional one first.
- **Commit only source.** Never commit symlinks, `node_modules`, or anything that points into the local machine. Before every commit, read `git diff --cached` for absolute paths and real names.
- **Found one already in the repo?** Fix it in a commit whose message doesn't quote the value (for example "replace a real name with a fictional one"), and tell the developer so they can decide whether history and npm need cleaning too.

## Screenshots

Screenshots live in one place, so nobody has to hunt for them and nothing stray ships in the package.

- **README and listing images** (cover, plugin page media, release-note images): `docs/media/`, shipped in the package.
- **Every other screenshot** (PR evidence, before/after pairs, review renders): `docs/screenshots/<topic>/`, not in
  package.json `files`. Never `docs/pr/`, `docs/evidence/`, `.github/pr-media/` or a new folder per feature.
- Both use synthetic data only (see above).
