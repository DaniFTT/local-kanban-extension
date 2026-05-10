import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { JSONL_POLL_INTERVAL_MS } from './agentConstants';
import { readNewLines, startFileWatching } from './fileWatcher';
import { cancelTimer, type StatusListener } from './timerManager';
import type { AgentState } from './agentTypes';

export function getProjectDirPath(cwd?: string): string {
  const workspacePath = cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
  const dirName = workspacePath.replace(/[^a-zA-Z0-9-]/g, '-');
  const projectDir = path.join(os.homedir(), '.claude', 'projects', dirName);

  if (!fs.existsSync(projectDir)) {
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    try {
      if (fs.existsSync(projectsRoot)) {
        const lower = dirName.toLowerCase();
        const match = fs.readdirSync(projectsRoot).find((c) => c.toLowerCase() === lower);
        if (match) return path.join(projectsRoot, match);
      }
    } catch {
      /* ignore */
    }
  }
  return projectDir;
}

export interface LaunchDeps {
  nextAgentId: { current: number };
  nextTerminalIndex: { current: number };
  agents: Map<number, AgentState>;
  pollingTimers: Map<number, ReturnType<typeof setInterval>>;
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>;
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>;
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>;
  onStatus: StatusListener;
  onAgentCreated: (agent: AgentState) => void;
}

export interface LaunchOptions {
  /** Task ID to link this agent to (use '__context__' for the context-generation agent) */
  taskId: string;
  /** Relative path to the task's .md file — used in the initial prompt preamble */
  taskRelPath: string;
  /** Full markdown content of the task file — sent verbatim in the initial prompt */
  taskContent: string;
  /** Model ID to pass to claude --model, empty string for default */
  modelId: string;
  /** Display name for the agent terminal */
  taskTitle: string;
  /** Session ID to reuse (for resume); if empty, generates a new UUID */
  sessionId?: string;
  /**
   * When set, overrides the auto-built task prompt entirely.
   * Used for utility agents (e.g. context generation) that don't follow the task pattern.
   */
  initialPrompt?: string;
  /**
   * Relative path to the project context file.
   * When set, the task prompt will include a preamble pointing to it and a
   * closing instruction to update it after the task is complete.
   */
  contextRelPath?: string;
  /**
   * Relative paths to parent dependency task files. When set, the agent is
   * instructed to read these for additional context — they are tasks that had
   * to complete before this one could start, and may contain decisions or
   * artifacts this task should build on.
   */
  dependencyRelPaths?: string[];
  /**
   * When true, the prompt tells the agent that as soon as it marks this task
   * "done", the kanban system will automatically launch any newly-unblocked
   * dependent tasks in the same phase — so the agent should focus on finishing
   * cleanly and updating context, and need not chain itself.
   */
  cascadeMode?: boolean;
}

export function launchTaskAgent(deps: LaunchDeps, opts: LaunchOptions): AgentState {
  const folders = vscode.workspace.workspaceFolders;
  const cwd = folders?.[0]?.uri.fsPath || os.homedir();
  const idx = deps.nextTerminalIndex.current++;
  const id = deps.nextAgentId.current++;

  const sessionId = opts.sessionId || crypto.randomUUID();
  const isResume = !!opts.sessionId;

  const terminalName = `Kanban Agent #${idx} — ${opts.taskTitle.slice(0, 30)}`;
  const terminal = vscode.window.createTerminal({ name: terminalName, cwd });
  terminal.show();

  const modelFlag = opts.modelId ? ` --model ${opts.modelId}` : '';

  if (isResume) {
    // Resume: just reopen the session, Claude will restore the conversation
    terminal.sendText(`claude --session-id ${sessionId}${modelFlag}`);
  } else {
    // Build a SINGLE-LINE prompt that references file paths rather than embedding
    // content.  Single-line avoids the PowerShell 5.1 bug where multiline strings
    // are split into separate argv entries when passed to native executables.
    let taskPrompt: string;
    if (opts.initialPrompt !== undefined) {
      taskPrompt = opts.initialPrompt; // callers guarantee this is already single-line
    } else {
      const parts: string[] = [];
      if (opts.contextRelPath) {
        parts.push(`read '${opts.contextRelPath}' for project context`);
      }
      if (opts.dependencyRelPaths && opts.dependencyRelPaths.length > 0) {
        const list = opts.dependencyRelPaths.map((p) => `'${p}'`).join(', ');
        parts.push(`read ${list} — these are parent dependency task(s) that were completed before this one, study them for context on decisions and artifacts you should build on`);
      }
      parts.push(`read '${opts.taskRelPath}' and implement the task described there`);
      parts.push(`set the frontmatter status to in-progress when starting and done when finishing`);
      parts.push(
        `for every project file you need to modify use the cooperative merge protocol: ` +
        `(1) run the Bash tool: on PowerShell '$id = (node .kanban/merge-write.js snapshot <file>)', on bash 'id=$(node .kanban/merge-write.js snapshot <file>)' — this creates a working copy <file>.edit-$id and saves the base state; ` +
        `(2) make all your edits to <file>.edit-$id using your file tools (NOT to <file> directly); ` +
        `(3) run 'node .kanban/merge-write.js commit <file> $id' — this acquires a lock, 3-way merges your edits with any concurrent changes from other agents, and writes the result to <file>`
      );
      if (opts.contextRelPath) {
        parts.push(`after completing add a brief entry under ## Recent Changes in '${opts.contextRelPath}'`);
      }
      if (opts.cascadeMode) {
        parts.push(`once you mark this task done the kanban will automatically launch a new agent session for any task that was blocked only by this one — you do not need to chain manually, just finish cleanly`);
      }
      taskPrompt = parts.join(', then ');
    }

    // Wrap in single quotes so the shell treats it as a literal string.
    // Single-quoted strings are literal in both PowerShell and bash — no
    // interpolation, no backslash escaping, no newline splitting.
    // The only character that cannot appear inside is a single quote itself;
    // escape it by ending the string, inserting a literal quote, and reopening.
    const escapedPrompt =
      process.platform === 'win32'
        ? taskPrompt.replace(/'/g, "''")        // PowerShell: '' inside single-quoted string
        : taskPrompt.replace(/'/g, "'\\''");    // bash: end-quote \ re-open
    terminal.sendText(`claude --session-id ${sessionId}${modelFlag} '${escapedPrompt}'`);
  }

  const projectDir = getProjectDirPath(cwd);
  const jsonlFile = path.join(projectDir, `${sessionId}.jsonl`);

  const agent: AgentState = {
    id,
    sessionId,
    taskId: opts.taskId,
    terminalRef: terminal,
    projectDir,
    jsonlFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    status: 'idle',
    hookDelivered: false,
    hadToolsInTurn: false,
    lastDataAt: Date.now(),
    name: terminalName,
    cwd,
    startedAt: Date.now(),
  };

  deps.agents.set(id, agent);
  deps.onAgentCreated(agent);

  let pollCount = 0;
  const pollTimer = setInterval(() => {
    pollCount++;
    try {
      if (fs.existsSync(agent.jsonlFile)) {
        clearInterval(pollTimer);
        deps.jsonlPollTimers.delete(id);
        startFileWatching(
          id,
          deps.agents,
          deps.pollingTimers,
          deps.waitingTimers,
          deps.permissionTimers,
          deps.onStatus,
        );
        readNewLines(id, deps.agents, deps.waitingTimers, deps.permissionTimers, deps.onStatus);
      } else if (pollCount > 60) {
        clearInterval(pollTimer);
        deps.jsonlPollTimers.delete(id);
      }
    } catch {
      /* ignore */
    }
  }, JSONL_POLL_INTERVAL_MS);
  deps.jsonlPollTimers.set(id, pollTimer);

  return agent;
}

export function removeAgent(
  agentId: number,
  agents: Map<number, AgentState>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  if (!agents.has(agentId)) return;
  const jp = jsonlPollTimers.get(agentId);
  if (jp) clearInterval(jp);
  jsonlPollTimers.delete(agentId);
  const pt = pollingTimers.get(agentId);
  if (pt) clearInterval(pt);
  pollingTimers.delete(agentId);
  cancelTimer(agentId, waitingTimers);
  cancelTimer(agentId, permissionTimers);
  agents.delete(agentId);
}

export function disposeAllAgents(
  agents: Map<number, AgentState>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  for (const id of [...agents.keys()]) {
    removeAgent(id, agents, pollingTimers, waitingTimers, permissionTimers, jsonlPollTimers);
  }
}
