export type AgentToolsContext = {
  agentId: string | null;
  call: (method: string, input: unknown) => Promise<any>;
  home?: string;
  stateFile?: string;
  /** Served natively (`smart_` names); the stdio fallback leaves it unset. */
  native?: boolean;
};
export type AgentTool = {
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<string>;
};
export declare const AGENT_SCOPED: Set<string>;
export declare const REPORT_DESCRIPTION: string;
export declare const ACCOUNTS_REPORT_DESCRIPTION: string;
export declare function agentTools(context: AgentToolsContext): Record<"context_status" | "budget_status" | "checkpoint" | "request_compaction" | "defer_compaction" | "report_issue" | "report_send" | "accounts_report", AgentTool>;
export declare const TOOL_SHAPES: { name: string; description: string; inputSchema: Record<string, unknown> }[];
export declare function named(text: string, native?: boolean): string;
export function unmappedLines(unmapped: unknown): string[];
