export interface SummaryItem { key: string; text: string; group: string | null }
export interface SummaryItemsRecord { at: string | null; items: SummaryItem[]; surfaced: string[] }
export declare const MAX_ITEMS: number;
export declare const MAX_LISTED: number;
export function pendingItems(summary: unknown): SummaryItem[];
export function readSummaryItems(agentId: string): SummaryItemsRecord;
export function recordSummaryItems(agentId: unknown, summary: unknown, at?: string): void;
export function markSurfaced(agentId: string, keys: string[]): void;
export function idsOf(text: string): string[];
export function isMapped(item: SummaryItem, places: string[]): boolean;
export function unmappedItems(agentId: string, places: string[]): SummaryItem[];
