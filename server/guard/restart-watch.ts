import type { BackgroundRestart } from "./background-restart.ts";
import { openAgents, type Connect } from "./client.ts";

/** Between two passes: a job noted once is enough, and one that ran shorter than this needs no waking. */
export const WATCH_MS = 60_000;

/**
 * `background-restart` while **Pause at the limit** is off. With it on, the guard's own pass does this; with it off
 * there is no guard pass, so this runs one of its own: list the open agents, note what the idle ones have running, and
 * after a restart wake those whose work died. Same file and same rules, so turning Pause at the limit on or off
 * between a note and a restart loses nothing.
 *
 * It holds a lock of its own, so two installs never both wake an agent, and takes it only once there is something to
 * note: a host where no agent runs background work gets no lock and no file.
 */
export class RestartWatch {
  private readonly restart: BackgroundRestart;
  private readonly connect: Connect;
  private readonly options: {
    daemonIdentity: () => Promise<string | undefined>;
    /** Whether Session Guard still holds the session; its hold continues it. */
    held: () => Promise<(agentId: string) => boolean>;
    claim: () => Promise<() => Promise<void>>;
    schedule?: (callback: () => void, delay: number) => () => void;
  };
  private on = false;
  private cancel: (() => void) | null = null;
  private release: (() => Promise<void>) | null = null;
  private current: Promise<void> | null = null;

  constructor(restart: BackgroundRestart, connect: Connect, options: RestartWatch["options"]) {
    this.restart = restart; this.connect = connect; this.options = options;
  }

  /** Off resolves once no pass runs and the lock is free, so the guard's pass can take over the file. */
  async set(on: boolean): Promise<void> {
    if (on === this.on) return;
    this.on = on;
    if (on) { this.next(0); return; }
    this.cancel?.(); this.cancel = null;
    await this.current;
    const release = this.release;
    this.release = null;
    await release?.();
  }

  private next(delay: number) {
    const schedule = this.options.schedule ?? ((callback, ms) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); });
    this.cancel = schedule(() => {
      this.cancel = null;
      // Off waits for the pass before it, so this one starts after that.
      this.current = (this.current ?? Promise.resolve()).then(() => this.pass()).catch(() => undefined).then(() => {
        if (this.on && this.cancel === null) this.next(WATCH_MS);
      });
    }, delay);
  }

  private async pass() {
    if (!this.on) return;
    const daemon = await this.options.daemonIdentity();
    if (!daemon) return;
    await this.connect(async (client) => {
      const agents = await openAgents(client, () => !this.on);
      if (!this.on || (!this.release && !await this.restart.matters(client, agents, daemon))) return;
      // Held by another install: it does the waking, and this one asks again next time.
      this.release ??= await this.options.claim();
      if (this.on) await this.restart.pass(client, agents, daemon, await this.options.held());
    });
  }
}
