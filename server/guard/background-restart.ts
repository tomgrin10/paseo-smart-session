import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GuardClient } from "./client.ts";
import type { Agent } from "../../shared/guard/policy.ts";

/**
 * Invariant (`background-restart`): a session that was idle while its own background agents ran,
 * when the daemon restarts under it, is told once to pick its work back up.
 *
 * Paseo's `agents.resumeOnStartup` resumes only sessions whose turn was running. A session that
 * launched background agents and ended its turn is idle, so a restart (an out-of-memory kill, an
 * update) stops its agents and nothing wakes it: it waits for a person. Each pass notes which idle
 * sessions have running background agents; on the first pass under a new daemon, each one noted
 * recently, unchanged since (no new message, not archived, not held) gets one continuation.
 */
export const BACKGROUND_RESTART_TEXT = "Paseo restarted while background agents or jobs you started were still running (most likely the server ran out of memory), so they were stopped. Check how far each one got (worktrees, uncommitted or partial commits, output files), then resume or relaunch the unfinished ones and carry on with the unfinished task. If everything had already finished, do not repeat it.";
/** Noted this recently before the restart: a pass runs every few seconds, so older means stale. */
export const BACKGROUND_RECENT_MS = 10 * 60_000;

interface Noted { provider: string; lastUserMessageAt: string | null; seenAt: string }
interface Saved { version: 1; daemon: string | null; sessions: Record<string, Noted> }

export class BackgroundRestart {
  private readonly file: string;
  private readonly now: () => number;
  private readonly trace: (line: string) => void;
  constructor(directory: string, now: () => number, trace: (line: string) => void) {
    this.file = join(directory, "background-restart.json"); this.now = now; this.trace = trace;
  }
  private async read(): Promise<Saved> {
    try {
      const saved = JSON.parse(await readFile(this.file, "utf8")) as Saved;
      if (saved?.version === 1 && saved.sessions && typeof saved.sessions === "object") return saved;
    } catch { /* Missing or unreadable: start fresh, which never sends. */ }
    return { version: 1, daemon: null, sessions: {} };
  }
  private async write(saved: Saved) {
    await mkdir(join(this.file, ".."), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(saved));
    await rename(temp, this.file);
  }
  /**
   * One pass. `daemon` identifies the running daemon (it changes on every restart); `held` says
   * whether Session Guard holds the session, which then continues it itself.
   */
  async pass(client: GuardClient, agents: readonly Agent[], daemon: string | undefined, held: (agentId: string) => boolean): Promise<void> {
    if (!daemon || !client.listProviderSubagents) return;
    const saved = await this.read();
    const byId = new Map(agents.map(a => [a.id, a]));
    let changed = false;
    if (saved.daemon !== null && saved.daemon !== daemon) {
      // Journal first: a crash mid-send must never send twice on the next boot.
      const due = Object.entries(saved.sessions);
      saved.sessions = {}; saved.daemon = daemon;
      await this.write(saved);
      for (const [agentId, noted] of due) {
        const agent = byId.get(agentId);
        const seen = Date.parse(noted.seenAt);
        if (!agent || agent.archivedAt || !["closed", "idle"].includes(agent.status) || agent.provider !== noted.provider ||
          (agent.lastUserMessageAt ?? null) !== noted.lastUserMessageAt || agent.pendingPermissions?.length || held(agentId) ||
          !Number.isFinite(seen) || this.now() - seen > BACKGROUND_RECENT_MS) continue;
        try {
          await client.sendMessage(agentId, BACKGROUND_RESTART_TEXT, { messageId: `background-restart-${agentId}-${seen}`, activeTurnBehavior: "steer" });
          this.trace(`background-restart ${agentId} continued (background agents stopped by a daemon restart)`);
        } catch {
          this.trace(`background-restart ${agentId} continuation unconfirmed`);
        }
      }
      return;
    }
    if (saved.daemon !== daemon) { saved.daemon = daemon; changed = true; }
    for (const agent of agents) {
      const noted = saved.sessions[agent.id];
      let background = false;
      if (agent.status === "idle" && !agent.archivedAt) {
        try { background = (await client.listProviderSubagents(agent.id)).subagents.some(s => s.status === "running"); }
        catch { if (noted) continue; } // A failed read keeps what was known.
      }
      if (background) {
        saved.sessions[agent.id] = { provider: agent.provider, lastUserMessageAt: agent.lastUserMessageAt ?? null, seenAt: new Date(this.now()).toISOString() };
        changed = true;
      } else if (noted) {
        // Running (Paseo's own resumeOnStartup covers it), finished, closed or archived.
        delete saved.sessions[agent.id]; changed = true;
      }
    }
    for (const id of Object.keys(saved.sessions)) if (!byId.has(id)) { delete saved.sessions[id]; changed = true; }
    if (changed) await this.write(saved);
  }
}
