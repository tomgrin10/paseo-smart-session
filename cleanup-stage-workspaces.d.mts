export declare const HELPER_LABEL: { readonly key: string; readonly value: string };
export declare function stageDirOf(paseoHome: string): string;
export interface LeakedWorkspace { workspaceId: string; agents: number; lastCreatedAt: string | null }
export declare function selectLeaked(
  workspaces: readonly unknown[],
  agents: readonly unknown[],
  stageDir: string,
  home?: string,
): { picked: LeakedWorkspace[]; skipped: { notStage: number; noAgents: number; otherAgents: number; helperLive: number } };
