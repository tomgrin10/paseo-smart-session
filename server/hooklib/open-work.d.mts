export interface OpenWork {
  tasks: Array<{ id: string; title: string; status: string }>;
  more: number;
  undisposed: Array<{ turn: string; at: string; words: string }>;
}
export declare const FOLLOW_UP: string;
export declare const OPEN_WORK_METHOD: string;
export declare const OPEN_WORK_MAX_BYTES: number;
export declare const OPEN_WORK_TIMEOUT_MS: number;
export function compactionTasksOn(): boolean;
export function readOpenWork(value: unknown): OpenWork | null;
export function openTasksBlock(value: unknown): string | null;
export function undisposedLines(turns: unknown): string[];
export function fetchOpenWork(agentId: unknown): Promise<unknown>;
