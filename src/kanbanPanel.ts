import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  disposeAllAgents,
  launchTaskAgent,
  removeAgent,
  type LaunchDeps,
} from './agentManager';
import type { AgentState, KanbanAgent } from './agentTypes';
import type { AgentStatus } from './agentTypes';
import { TaskStorage } from './taskStorage';
import type { Task, TaskStatus, TaskType, TaskPriority } from './types';

export class KanbanPanel {
  public static current: KanbanPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly storage: TaskStorage;
  private readonly workspaceRoot: string;
  private disposables: vscode.Disposable[] = [];
  private taskWatcher: vscode.FileSystemWatcher | undefined;
  private phaseWatcher: vscode.FileSystemWatcher | undefined;
  private disposed = false;

  // ── Agent state ─────────────────────────────────────────────────────────────
  private agents = new Map<number, AgentState>();
  private nextAgentId = { current: 1 };
  private nextTerminalIndex = { current: 1 };
  private pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
  private waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private jsonlPollTimers = new Map<number, ReturnType<typeof setInterval>>();
  // Phases for which the user clicked "Start to-dos by AI" — when a task in such
  // a phase transitions to done, we re-evaluate and launch any newly-unblocked
  // tasks automatically. Reset on panel dispose; not persisted.
  private cascadePhases = new Set<string>();

  static createOrShow(context: vscode.ExtensionContext, workspaceRoot: string) {
    const column = vscode.window.activeTextEditor?.viewColumn;
    if (KanbanPanel.current) {
      KanbanPanel.current.panel.reveal(column);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'localKanban',
      'Kanban',
      column ?? vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'media'))],
      },
    );
    KanbanPanel.current = new KanbanPanel(panel, context, workspaceRoot);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    workspaceRoot: string,
  ) {
    this.panel = panel;
    this.workspaceRoot = workspaceRoot;
    this.storage = new TaskStorage(workspaceRoot);
    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg) => this.handleMessage(msg),
      null,
      this.disposables,
    );

    const refresh = () => this.refresh();
    this.taskWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(workspaceRoot), '.kanban/tasks/*.md'),
    );
    this.taskWatcher.onDidChange(refresh, null, this.disposables);
    this.taskWatcher.onDidCreate(refresh, null, this.disposables);
    this.taskWatcher.onDidDelete(refresh, null, this.disposables);

    this.phaseWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(workspaceRoot), '.kanban/phases.json'),
    );
    this.phaseWatcher.onDidChange(refresh, null, this.disposables);
    this.phaseWatcher.onDidCreate(refresh, null, this.disposables);

    void this.refresh();
  }

  dispose() {
    this.disposed = true;
    KanbanPanel.current = undefined;
    disposeAllAgents(
      this.agents,
      this.pollingTimers,
      this.waitingTimers,
      this.permissionTimers,
      this.jsonlPollTimers,
    );
    this.panel.dispose();
    this.taskWatcher?.dispose();
    this.phaseWatcher?.dispose();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }

  async refresh() {
    if (this.disposed) return;
    try {
      const [tasks, phases, activePhase, contextExists] = await Promise.all([
        this.storage.listTasks(),
        this.storage.listPhases(),
        this.storage.getActivePhase(),
        this.storage.getContext().then((c) => c !== null),
      ]);
      if (this.disposed) return;
      const agents = this.serializeAgents(tasks);
      void this.panel.webview.postMessage({
        type: 'state',
        tasks,
        phases,
        activePhase,
        agents,
        contextExists,
      });
    } catch (err) {
      if (!isCancellationError(err)) throw err;
    }
  }

  // ── Agent serialization ──────────────────────────────────────────────────
  private serializeAgents(tasks: Task[]): KanbanAgent[] {
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    return [...this.agents.values()].map((a) => ({
      id: a.id,
      sessionId: a.sessionId,
      taskId: a.taskId,
      taskTitle: taskMap.get(a.taskId)?.title ?? a.taskId,
      status: a.status,
      currentTool: a.currentTool,
      name: a.name,
      startedAt: a.startedAt,
      lastDataAt: a.lastDataAt,
      hasTerminal: !!a.terminalRef,
    }));
  }

  // ── Agent → Task status sync ─────────────────────────────────────────────
  private agentStatusCallback(): (id: number, status: AgentStatus, tool?: string) => void {
    return async (id, status, tool) => {
      if (this.disposed) return;
      const agent = this.agents.get(id);
      if (!agent) return;
      agent.status = status;
      agent.currentTool = tool;
      if (agent.taskId) {
        await this.syncStatusToTask(agent.taskId, status).catch(() => {});
      }
      void this.refresh();
    };
  }

  private async syncStatusToTask(taskId: string, agentStatus: AgentStatus): Promise<void> {
    // Only sync transitions that the agent itself cannot reliably write:
    //   waiting → blocked  (agent is paused waiting for permission — it can't write at that moment)
    //   done    → done     (fallback in case the agent finishes without updating the frontmatter)
    //
    // We deliberately skip running/idle → in-progress because the task is already marked
    // in-progress on launch (startWork / resumeTask), and repeatedly writing it while the
    // agent is active causes "File content has changed" errors when the agent tries to edit
    // the same task file to update its own status.
    let newStatus: TaskStatus;
    if (agentStatus === 'waiting') newStatus = 'blocked';
    else if (agentStatus === 'done') newStatus = 'done';
    else return;
    // patchTask re-reads inside the lock so concurrent agent writes are not lost.
    await this.storage.patchTask(taskId, { status: newStatus });
    if (newStatus === 'done') {
      const task = await this.storage.getTask(taskId).catch(() => undefined);
      if (task && task.phase && this.cascadePhases.has(task.phase)) {
        await this.launchEligibleTasksInPhase(task.phase).catch(() => {});
      }
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────
  private async contextRelPath(): Promise<string | undefined> {
    const exists = (await this.storage.getContext()) !== null;
    if (!exists) return undefined;
    return path.relative(this.workspaceRoot, this.storage.contextFilePath).replace(/\\/g, '/');
  }

  private taskRelPath(taskId: string): string {
    return path
      .relative(this.workspaceRoot, this.storage.taskFilePath(taskId))
      .replace(/\\/g, '/');
  }

  /**
   * Returns true when an agent for this task is currently active (running,
   * waiting on permission, or idle between turns). A 'done' agent or no agent
   * at all means the task can be (re)launched.
   */
  private hasActiveAgentForTask(taskId: string): boolean {
    for (const a of this.agents.values()) {
      if (a.taskId !== taskId) continue;
      if (a.status !== 'done') return true;
    }
    return false;
  }

  /**
   * Finds all tasks in the given phase that are ready to run right now:
   *   - status is 'todo', 'in-progress', or 'blocked'
   *   - no agent is actively working on them
   *   - every dependency in blockedBy is done
   * Then launches a fresh agent (startWork) for todo tasks, or resumes the
   * existing session for in-progress/blocked tasks that already have one.
   */
  private async launchEligibleTasksInPhase(phaseId: string): Promise<number> {
    const allTasks = await this.storage.listTasks();
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const inPhase = allTasks.filter((t) => t.phase === phaseId);
    const contextRel = await this.contextRelPath();

    const isDependencyMet = (t: Task) =>
      (t.blockedBy || []).every((depId) => taskById.get(depId)?.status === 'done');

    let launched = 0;
    for (const task of inPhase) {
      if (task.status === 'done') continue;
      if (this.hasActiveAgentForTask(task.id)) continue;
      if (!isDependencyMet(task)) continue;

      const rel = this.taskRelPath(task.id);
      const modelId = task.model || 'claude-sonnet-4-6';
      const dependencyRelPaths = (task.blockedBy || [])
        .filter((id) => taskById.has(id))
        .map((id) => this.taskRelPath(id));

      const canResume =
        (task.status === 'in-progress' || task.status === 'blocked') && !!task.sessionId;

      task.status = 'in-progress';
      task.updated = new Date().toISOString();
      await this.storage.saveTask(task);

      if (canResume) {
        launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: rel,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          sessionId: task.sessionId,
          contextRelPath: contextRel,
        });
      } else {
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: rel,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          contextRelPath: contextRel,
          dependencyRelPaths: dependencyRelPaths.length > 0 ? dependencyRelPaths : undefined,
          cascadeMode: true,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
      }
      launched++;
    }
    if (launched > 0) await this.refresh();
    return launched;
  }

  // ── Message dispatch ──────────────────────────────────────────────────────
  private async handleMessage(msg: any): Promise<void> {
    if (this.disposed) return;
    try {
      await this._dispatch(msg);
    } catch (err) {
      if (!isCancellationError(err)) throw err;
    }
  }

  private get launchDeps(): LaunchDeps {
    return {
      nextAgentId: this.nextAgentId,
      nextTerminalIndex: this.nextTerminalIndex,
      agents: this.agents,
      pollingTimers: this.pollingTimers,
      waitingTimers: this.waitingTimers,
      permissionTimers: this.permissionTimers,
      jsonlPollTimers: this.jsonlPollTimers,
      onStatus: this.agentStatusCallback(),
      onAgentCreated: () => this.refresh(),
    };
  }

  private async _dispatch(msg: any): Promise<void> {
    switch (msg?.type) {
      case 'ready':
        await this.refresh();
        return;

      // ── Phase messages ────────────────────────────────────────────────────

      case 'createPhase': {
        await this.storage.createPhase(msg.name || '');
        await this.refresh();
        return;
      }
      case 'switchPhase': {
        await this.storage.setActivePhase(msg.id ?? '');
        await this.refresh();
        return;
      }
      case 'updatePhase': {
        await this.storage.updatePhase(msg.id, { name: msg.name, status: msg.status });
        await this.refresh();
        return;
      }
      case 'deletePhase': {
        await this.storage.deletePhase(msg.id);
        await this.refresh();
        return;
      }

      // ── Task messages ─────────────────────────────────────────────────────

      case 'create': {
        const id = await this.storage.nextId();
        const now = new Date().toISOString();
        const task: Task = {
          id,
          title: (msg.title || '').trim() || '(untitled)',
          type: coerce<TaskType>(msg.taskType, ['task', 'story', 'bug'], 'task'),
          status: coerce<TaskStatus>(msg.status, ['todo', 'in-progress', 'blocked', 'done'], 'todo'),
          priority: coerce<TaskPriority>(msg.priority, ['low', 'medium', 'high'], 'medium'),
          created: now,
          updated: now,
          assignee: (msg.assignee || '').trim(),
          model: (msg.model || '').trim(),
          phase: typeof msg.phase === 'string' ? msg.phase : '',
          sessionId: '',
          blockedBy: Array.isArray(msg.blockedBy) ? msg.blockedBy : [],
          description: msg.description || '',
        };
        await this.storage.saveTask(task);
        await this.refresh();
        return;
      }

      case 'update': {
        const existing = await this.storage.getTask(msg.id);
        if (!existing) return;
        const updated: Task = {
          ...existing,
          title: (msg.title ?? existing.title).trim() || '(untitled)',
          type: coerce<TaskType>(msg.taskType ?? existing.type, ['task', 'story', 'bug'], existing.type),
          status: coerce<TaskStatus>(
            msg.status ?? existing.status,
            ['todo', 'in-progress', 'blocked', 'done'],
            existing.status,
          ),
          priority: coerce<TaskPriority>(
            msg.priority ?? existing.priority,
            ['low', 'medium', 'high'],
            existing.priority,
          ),
          assignee: (msg.assignee ?? existing.assignee).trim(),
          model: typeof msg.model === 'string' ? msg.model.trim() : existing.model,
          phase: typeof msg.phase === 'string' ? msg.phase : existing.phase,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : existing.sessionId,
          blockedBy: Array.isArray(msg.blockedBy) ? msg.blockedBy : existing.blockedBy,
          description: msg.description ?? existing.description,
          updated: new Date().toISOString(),
        };
        await this.storage.saveTask(updated);
        await this.refresh();
        return;
      }

      case 'move': {
        const existing = await this.storage.getTask(msg.id);
        if (!existing) return;
        existing.status = coerce<TaskStatus>(
          msg.status,
          ['todo', 'in-progress', 'blocked', 'done'],
          existing.status,
        );
        existing.updated = new Date().toISOString();
        await this.storage.saveTask(existing);
        await this.refresh();
        return;
      }

      case 'delete':
        await this.storage.deleteTask(msg.id);
        await this.refresh();
        return;

      case 'openFile': {
        const fileUri = vscode.Uri.file(this.storage.taskFilePath(msg.id));
        await vscode.window.showTextDocument(fileUri, { preview: false });
        return;
      }

      case 'copyPrompt': {
        const filePath = this.storage.taskFilePath(msg.id);
        const rel = path.relative(this.workspaceRoot, filePath).replace(/\\/g, '/');
        const prompt = `Read ${rel} and implement the task described there. Update the file's frontmatter status to "in-progress" when you start and "done" when you finish.`;
        await vscode.env.clipboard.writeText(prompt);
        void vscode.window.showInformationMessage('Agent prompt copied to clipboard.');
        return;
      }

      // ── Agent messages ────────────────────────────────────────────────────

      case 'startWork': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task) return;
        const taskFilePath = this.storage.taskFilePath(task.id);
        const rel = path.relative(this.workspaceRoot, taskFilePath).replace(/\\/g, '/');
        const modelId = task.model || 'claude-sonnet-4-6';
        const contextRelPath = await this.contextRelPath();
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        // No sessionId → launchTaskAgent generates a fresh UUID → isResume = false → prompt is sent
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: rel,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          contextRelPath,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
        await this.refresh();
        return;
      }

      case 'startAllByAI': {
        const phaseId: string = typeof msg.phaseId === 'string' ? msg.phaseId : '';
        if (!phaseId) {
          void vscode.window.showWarningMessage(
            'Selecione uma fase específica antes de iniciar to-dos by AI.',
          );
          return;
        }
        this.cascadePhases.add(phaseId);
        const launched = await this.launchEligibleTasksInPhase(phaseId);
        if (launched === 0) {
          void vscode.window.showInformationMessage(
            'Nenhuma tarefa elegível nesta fase. (Sem dependências pendentes ou agents já ativos.)',
          );
        } else {
          void vscode.window.showInformationMessage(
            `Iniciados ${launched} agent(s). Dependentes serão lançados automaticamente conforme as tarefas forem concluídas.`,
          );
        }
        return;
      }

      case 'resumeTask': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task || !task.sessionId) return;
        const taskFilePath = this.storage.taskFilePath(task.id);
        const rel = path.relative(this.workspaceRoot, taskFilePath).replace(/\\/g, '/');
        const modelId = task.model || 'claude-sonnet-4-6';
        const contextRelPath = await this.contextRelPath();
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        // Existing sessionId → isResume = true → no initial prompt (session history exists)
        launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: rel,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          sessionId: task.sessionId,
          contextRelPath,
        });
        await this.refresh();
        return;
      }

      // ── Context messages ──────────────────────────────────────────────────

      case 'getContext': {
        const content = await this.storage.getContext();
        void this.panel.webview.postMessage({ type: 'contextContent', content });
        return;
      }

      case 'saveContext': {
        await this.storage.saveContext(msg.content ?? '');
        await this.refresh();
        return;
      }

      case 'generateContext': {
        const userDescription: string = (msg.userDescription ?? '').trim();
        const modelId = 'claude-sonnet-4-6';
        const contextPath = this.storage.contextFilePath;
        const contextRel = path.relative(this.workspaceRoot, contextPath).replace(/\\/g, '/');
        // Write the full instructions (multiline) to a setup file so the prompt
        // passed to the agent can stay single-line, avoiding PowerShell arg issues.
        const setupContent =
          `The user wants to set up a project context file for AI agents.\n\n` +
          `Here is what the user wrote about this project:\n\n---\n${userDescription}\n---\n\n` +
          `Your task:\n` +
          `1. Rewrite and improve the user description into clear, concise language optimized for AI agents.\n` +
          `2. Analyze the project files. If code exists, add technical sections (architecture, tech stack, key files, main features). Skip those sections if no code exists yet.\n` +
          `3. Write the result to \`${contextRel}\` with these sections: Overview, Goals, Architecture (if code), Tech Stack (if code), Key Features (if code), File Structure (if code), Recent Changes (leave empty).\n\n` +
          `Be thorough but concise. This file will be read by AI agents before every task.`;
        await this.storage.saveContextSetup(setupContent);
        const setupRel = path.relative(this.workspaceRoot, this.storage.contextSetupFilePath).replace(/\\/g, '/');
        // Single-line prompt — references the setup file so no multiline arg is needed
        const prompt = `Read '${setupRel}' and execute the instructions there to create the project context file.`;
        launchTaskAgent(this.launchDeps, {
          taskId: '__context__',
          taskRelPath: contextRel,
          taskContent: '',
          modelId,
          taskTitle: 'Generate Project Context',
          initialPrompt: prompt,
        });
        await this.refresh();
        return;
      }

      case 'focusAgent': {
        const agent = this.agents.get(msg.agentId as number);
        agent?.terminalRef?.show();
        return;
      }

      case 'removeAgent': {
        const agent = this.agents.get(msg.agentId as number);
        if (agent) {
          removeAgent(
            agent.id,
            this.agents,
            this.pollingTimers,
            this.waitingTimers,
            this.permissionTimers,
            this.jsonlPollTimers,
          );
        }
        await this.refresh();
        return;
      }
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const mediaRoot = vscode.Uri.file(path.join(this.context.extensionPath, 'media'));
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'kanban.css'));
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'kanban.js'));
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${cssUri}">
<title>Kanban</title>
</head>
<body>
<div id="app">
  <div id="view-tabs"></div>
  <div id="phase-bar"></div>
  <div id="board"></div>
  <div id="agent-board"></div>
</div>
<div id="modal-backdrop" class="hidden"><div id="modal"></div></div>
<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}

function isCancellationError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'Canceled' || err.message === 'Canceled' || err.name === 'CancellationError')
  );
}

function coerce<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return typeof value === 'string' && (allowed as string[]).includes(value) ? (value as T) : fallback;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
