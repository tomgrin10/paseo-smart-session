# Smart Session

**Know when your plan runs out, and let agents manage their own long-running work.**

Smart Session records your Claude plan usage and turns it into a forecast ("Session runs out around 5:40 PM"), shows
how full each session's context is, lets an agent save its task state and compact itself at a safe point, and can pause
work at the session limit and continue it after the reset.

## What it does

- **Plan limits.** Each window (the 5-hour session, the week, per-model weekly caps) shows how much is used, when it
  resets and where it lands at the current pace, with the last 14 days of session windows. On Paseo 0.16 and later the
  same forecast shows in Paseo's own usage card.
- **Session context.** One ring above each message box shows how full the session's context is, with a tick at each of
  its two compact lines.
- **Smart Compact.** Past the first line, the agent is asked at the end of its turn whether to compact; past the second,
  straight away. It saves its goal, current step and decisions first, so it picks up where it left off.
- **Tools for agents.** `context_status`, `checkpoint`, `request_compaction`, `defer_compaction` and `budget_status`.
  Set the agent label `plugin-tools/enabled` to `"false"` to turn them off.
- **Pause at the limit** (off by default) pauses protected sessions at the session limit and continues the same
  conversation once usage has reset. With Follow-up installed, a paused session that needs you shows in its Needs you.
- **Every ZeroSub subscription.** With several Claude accounts, it shows how long all of them last at the current pace
  and which account takes over next, and reports over 14 days whether to add or drop one.
- **Tokens, last 30 days.** Billable tokens, cache hit rate and subagent share, by day, hour, workspace and model.

## What it never does on its own

Compaction is the agent's decision: it can compact, put it off or keep working. Optional features (Pause at the limit,
compact before the prompt cache expires, move old chat history aside) stay off until you turn them on. A bug report is
filed only after you approve the exact issue.

## Requirements

Paseo 0.14 or newer. Usage tracking, hooks and Smart Compact are for Claude Code; Codex sessions get the agent tools.
Moving old history aside and native pausing need Linux. Everything it stores lives in
`$PASEO_HOME/plugin-data/smart-session/`.
