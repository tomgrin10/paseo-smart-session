/**
 * One answer from the daemon kept for a while (`a-pass-asks-only-what-moved`).
 *
 * A guard pass runs every 15 s and again at every turn start and end, so on a busy host whatever a pass asks is asked
 * many times a minute. An answer that can't have moved since is taken from here instead. A failed read is never kept,
 * and neither is an answer read for an earlier `forget()`.
 */
export class Kept<T> {
  private value: { at: number; answer: T } | null = null;
  private generation = 0;
  private readonly forMs: number;
  private readonly now: () => number;
  constructor(forMs: number, now: () => number = Date.now) { this.forMs = forMs; this.now = now; }

  async get(read: () => Promise<T>): Promise<T> {
    const age = this.value === null ? Infinity : this.now() - this.value.at;
    // A clock set back makes the age negative: read again.
    if (this.value !== null && age >= 0 && age < this.forMs) return this.value.answer;
    const mine = this.generation;
    const at = this.now();
    const answer = await read();
    if (mine === this.generation) this.value = { at, answer };
    return answer;
  }

  /** The next `get` reads. */
  forget(): void { this.generation += 1; this.value = null; }
}
