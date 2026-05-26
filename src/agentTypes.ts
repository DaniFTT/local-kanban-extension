import type * as vscode from 'vscode';

export type AgentStatus = 'idle' | 'running' | 'waiting' | 'done';

export interface AgentState {
  id: number;
  sessionId: string;
  /** Task ID linked to this agent ('' if none) */
  taskId: string;
  terminalRef?: vscode.Terminal;
  projectDir: string;
  jsonlFile: string;
  fileOffset: number;
  lineBuffer: string;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  currentTool?: string;
  status: AgentStatus;
  hookDelivered: boolean;
  hadToolsInTurn: boolean;
  /** Set when a rate/usage-limit error is detected — prevents a subsequent turn_duration from marking the task done. */
  rateLimitHit?: boolean;
  /** True when this agent is a review-mode agent — its 'waiting' status means "asking for merge approval", not "task is blocked". */
  reviewMode?: boolean;
  /** True when this agent is a plan-mode agent — when it finishes, the task should go to 'blocked' awaiting implementation, not 'done'. */
  planMode?: boolean;
  lastDataAt: number;
  name: string;
  cwd: string;
  startedAt: number;
}

/** Serializable snapshot sent to the webview */
export interface KanbanAgent {
  id: number;
  sessionId: string;
  taskId: string;
  taskTitle: string;
  status: AgentStatus;
  currentTool?: string;
  name: string;
  startedAt: number;
  lastDataAt: number;
  hasTerminal: boolean;
  reviewMode?: boolean;
  planMode?: boolean;
}
