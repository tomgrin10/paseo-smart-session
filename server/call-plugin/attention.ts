// Vendored from paseo-plugin-kit v0.5.1-beta.7 (call-plugin/attention.ts). Do not edit; change the kit and run `paseo-kit vendor call-plugin <dir>`.
import type { CallPlugin } from "./index.ts";

/**
 * Hands the few items that need a person to Follow-up's Needs you (`follow.attention-set`), when Follow-up is there.
 *
 * A plugin works the same without Follow-up: only an `ok` answer makes `taken()` name an item, and only a taken item may
 * lose the plugin's own loud surface. `absent` (not installed, or too old for the RPC) and `unknown` (timeout, no
 * connection, an error) leave every surface as it was.
 *
 * No polling: a set is sent when it changes, and resent at half the TTL only while it holds an item, so a row Follow-up
 * shows never outlives the plugin by more than the TTL. Each send replaces the whole set; [] clears it. `hold()` stops the
 * resends without clearing (the plugin stopped knowing, e.g. it stopped sampling): the rows then expire on their own.
 */
export interface AttentionItem {
  key: string;
  workspaceId?: string;
  agentId?: string;
  title: string;
  detail?: string;
  severity: "warning" | "critical";
  action?: AttentionAction;
}

/** The row's one button: calls `plugin`/`rpc` (the sender's own) with `input`. */
export interface AttentionAction {
  label: string;
  plugin: string;
  rpc: string;
  input?: unknown;
  /** "link": the RPC answers `{ url }` (https) and the press opens it, so a link is minted fresh on every press. */
  opens?: "link";
  /** One input on the row, merged into `input` under `name` for that one call. The value is never kept by Follow-up. */
  field?: { name: string; label: string; placeholder?: string; secret?: boolean; /** The button's words once the field has text. */ submitLabel?: string };
  /** Called on the same plugin when the row is removed; without it Remove only hides the row. */
  dismissRpc?: string;
}

export const ATTENTION_PLUGIN = "follow-up";
export const ATTENTION_RPC = "follow.attention-set";
const DEFAULT_TTL_MS = 15 * 60_000;
const CALL_TIMEOUT_MS = 2_000;

export interface AttentionReporterOptions {
  source: string;
  call: CallPlugin;
  ttlMs?: number;
  /** Called when `taken()` changes, so a surface can redraw. */
  onTaken?: (taken: ReadonlySet<string>) => void;
  setTimer?: (run: () => void, ms: number) => { cancel(): void };
}

const realTimer = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  (handle as { unref?: () => void }).unref?.(); // a number where DOM or React types replace Node's setTimeout
  return { cancel: () => clearTimeout(handle) };
};

export class AttentionReporter {
  private readonly ttlMs: number;
  private readonly setTimer: NonNullable<AttentionReporterOptions["setTimer"]>;
  private wanted: AttentionItem[] = [];
  private wantedSig: string | null = null;
  private sentSig: string | null = null;
  private takenKeys: ReadonlySet<string> = new Set();
  private sending: Promise<void> | null = null;
  private again = false;
  private resend: { cancel(): void } | null = null;
  private stopped = false;
  private held = false;
  /** The last outcome, for diagnostics: "ok", "absent", "unknown", or null before the first send. */
  lastStatus: "ok" | "absent" | "unknown" | null = null;

  private readonly options: AttentionReporterOptions;

  constructor(options: AttentionReporterOptions) {
    this.options = options;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.setTimer = options.setTimer ?? realTimer;
  }

  /** Keys Follow-up confirmed it shows. Empty unless the last send answered `ok`. */
  taken(): ReadonlySet<string> { return this.takenKeys; }

  /** The current set. Sends only when it differs from what was last sent (the first call always sends, clearing leftovers). */
  update(items: readonly AttentionItem[]): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.held = false;
    const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const sig = JSON.stringify(sorted);
    if (sig === this.wantedSig) return this.sending ?? Promise.resolve();
    this.wanted = sorted;
    this.wantedSig = sig;
    // A changed set: the items it drops aren't taken any more, whatever Follow-up answers next.
    this.setTaken(new Set([...this.takenKeys].filter(k => sorted.some(i => i.key === k))));
    return this.flush();
  }

  /** Stops resending until the next `update`; Follow-up drops the rows when their TTL runs out. */
  hold(): void {
    this.held = true;
    this.resend?.cancel();
    this.resend = null;
    this.wantedSig = null; // the next update sends, even with the same set
  }

  stop(): void {
    this.stopped = true;
    this.resend?.cancel();
    this.resend = null;
  }

  private flush(): Promise<void> {
    if (this.sending) { this.again = true; return this.sending; }
    this.sending = (async () => {
      do {
        this.again = false;
        await this.sendOnce();
      } while (this.again && !this.stopped);
    })().finally(() => { this.sending = null; });
    return this.sending;
  }

  private async sendOnce(): Promise<void> {
    const items = this.wanted;
    const sig = this.wantedSig;
    const result = await this.options.call(ATTENTION_PLUGIN, ATTENTION_RPC, { source: this.options.source, ttlMs: this.ttlMs, items }, { timeoutMs: CALL_TIMEOUT_MS });
    if (this.stopped) return;
    this.lastStatus = result.status;
    this.sentSig = sig;
    if (sig === this.wantedSig) this.setTaken(result.status === "ok" ? new Set(items.map(i => i.key)) : new Set());
    this.resend?.cancel();
    this.resend = null;
    // While an item is open, resend before Follow-up lets it expire; also retries an `unknown` answer.
    if (items.length > 0 && !this.held) this.resend = this.setTimer(() => { this.resend = null; if (this.sentSig === this.wantedSig) void this.flush(); }, Math.floor(this.ttlMs / 2));
  }

  private setTaken(next: ReadonlySet<string>) {
    const same = next.size === this.takenKeys.size && [...next].every(k => this.takenKeys.has(k));
    if (same) return;
    this.takenKeys = next;
    this.options.onTaken?.(next);
  }
}
