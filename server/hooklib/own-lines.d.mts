import type { OwnLines } from "../../shared/session-lines.mjs";

export interface LinesEntry {
  readonly compact?: number;
  readonly now?: number | null;
  /** When it last changed. */
  readonly at: string;
  /** Since when Paseo knows no such agent (`sweepSessionLines`). */
  readonly missingSince?: string;
}
export type LinesFile = Record<string, LinesEntry>;
export function ownLinesPath(): string;
export function readLinesFile(): LinesFile | null;
export function ownLinesIn(file: LinesFile | null, agentId: string): OwnLines | null;
export function ownLinesOf(agentId: string | null | undefined): OwnLines | null;
