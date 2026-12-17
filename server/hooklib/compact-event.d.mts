export function handleCompactEvent(event: Record<string, unknown>, deps?: { openWork?: (agentId: string) => Promise<unknown> }): Promise<string | null>;
