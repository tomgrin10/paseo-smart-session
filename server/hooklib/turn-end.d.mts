export interface TurnEndRecord { at: string; cacheTtl: "5m" | "1h" | null; background: boolean; tokens: number | null }
export function turnEndPath(agentId: string): string;
export function lastUsage(transcriptPath: unknown): { tokens: number; cacheTtl: "5m" | "1h" | null } | null;
export function readTurnEnd(agentId: string): TurnEndRecord | null;
export function recordTurnEnd(event: unknown, options?: { env?: Record<string, string | undefined>; now?: number }): void;
