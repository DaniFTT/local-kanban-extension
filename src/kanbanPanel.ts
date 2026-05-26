import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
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
import { readSettings, writeSettings, type WriteMode } from './kanbanSettings';
import { probeGit } from './gitProbe';
import {
  ensureWorktree,
  commitPushAndOpenPR,
  getWorktreeRecord,
  isValidWorktree,
  recreateWorktree,
  removeWorktree,
  removeWorktreeDirOnly,
} from './worktreeManager';
import { ensureWorktreeKanbanPermissions } from './claudePermissions';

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
  // Tasks for which we've already triggered the worktree commit/PR flow — prevents
  // re-firing if the agent updates the task file again after marking it done.
  private prTriggered = new Set<string>();
  // Tasks for which we've already triggered post-merge worktree cleanup.
  private worktreeCleanupTriggered = new Set<string>();
  // Tasks whose planFile field we've already attempted to backfill from disk
  // this session. Prevents re-checking the canonical plan path on every refresh.
  private planFileBackfilled = new Set<string>();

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
      const [tasks, phases, activePhase, contextExists, settings] = await Promise.all([
        this.storage.listTasks(),
        this.storage.listPhases(),
        this.storage.getActivePhase(),
        this.storage.getContext().then((c) => c !== null),
        readSettings(this.workspaceRoot),
      ]);
      if (this.disposed) return;
      // Backfill planFile from disk for tasks whose plan-mode agent finished
      // without updating the frontmatter. Done before serializing so the UI
      // immediately sees the updated value and renders the See Plan / Start
      // Implementation buttons. Idempotent — patchTask only writes on change.
      const backfilledTasks = await this.backfillPlanFiles(tasks);
      const agents = this.serializeAgents(backfilledTasks);
      void this.panel.webview.postMessage({
        type: 'state',
        tasks: backfilledTasks,
        phases,
        activePhase,
        agents,
        contextExists,
        writeMode: settings.writeMode,
        autoStartReview: settings.autoStartReview,
      });
      void this.maybeTriggerPRsForDoneTasks(backfilledTasks, settings.writeMode);
    } catch (err) {
      if (!isCancellationError(err)) throw err;
    }
  }

  /**
   * Detects tasks where the plan-mode agent finished but did not update the
   * task's `planFile` frontmatter field — without it the UI never shows the
   * "Start Implementation" button. Looks for the canonical plan file at
   * `.kanban/plans/<task-id>.md` and, when present, patches the task to point
   * at it. Returns the tasks list with the patched values reflected so the
   * caller can post fresh state to the webview without an extra round-trip.
   *
   * Only runs at most once per task per panel session (planFileBackfilled set),
   * keeping the per-refresh cost to a single Set lookup for already-checked tasks.
   */
  private async backfillPlanFiles(tasks: Task[]): Promise<Task[]> {
    const patched: Task[] = [];
    for (const task of tasks) {
      if (task.planFile) {
        this.planFileBackfilled.add(task.id);
        patched.push(task);
        continue;
      }
      if (this.planFileBackfilled.has(task.id)) {
        patched.push(task);
        continue;
      }
      const canonical = this.storage.planFilePath(task.id);
      if (!fs.existsSync(canonical)) {
        // Keep checking on subsequent refreshes — the agent may still be working.
        patched.push(task);
        continue;
      }
      const planRel = path
        .relative(this.workspaceRoot, canonical)
        .replace(/\\/g, '/');
      try {
        await this.storage.patchTask(task.id, { planFile: planRel });
        this.planFileBackfilled.add(task.id);
        patched.push({ ...task, planFile: planRel });
      } catch {
        patched.push(task);
      }
    }
    return patched;
  }

  /**
   * In worktree mode, when a task transitions to 'review' (or 'done' for legacy
   * tasks) and has a worktree record, commit the worktree, push the branch, and
   * open a PR. Records the PR URL and branch name back onto the task. Idempotent
   * via the prTriggered set — runs at most once per task per panel session.
   */
  private async maybeTriggerPRsForDoneTasks(tasks: Task[], writeMode: WriteMode): Promise<void> {
    if (writeMode !== 'worktree') return;
    for (const task of tasks) {
      if (task.status !== 'review' && task.status !== 'done') continue;
      if (this.prTriggered.has(task.id)) continue;
      const record = await getWorktreeRecord(this.workspaceRoot, task.id);
      if (!record) continue;
      if (record.prUrl) {
        this.prTriggered.add(task.id);
        // Backfill task.prUrl/branchName from the worktree record if missing.
        if (!task.prUrl || !task.branchName) {
          await this.storage.patchTask(task.id, {
            prUrl: record.prUrl,
            branchName: record.branch,
          }).catch(() => {});
        }
        continue;
      }
      this.prTriggered.add(task.id);
      const title = `${task.id}: ${task.title}`;
      const prBody = task.resolutionTrack?.trim()
        || task.description?.trim()
        || `Implemented ${task.id}.`;
      const body =
        prBody.slice(0, 4000) +
        `\n\n---\nOpened automatically by Local Kanban (worktree mode).`;
      void vscode.window.showInformationMessage(`Opening PR for ${task.id}...`);
      const taskIdForCleanup = task.id;
      void commitPushAndOpenPR(this.workspaceRoot, task.id, title, body).then(async (res) => {
        if (res.noChanges) {
          // Agent made no changes — no commits on the branch, no PR to open.
          // Keep prTriggered so this path doesn't fire again on every refresh.
          // Task stays in 'review' so the user can inspect what the agent concluded.
          void vscode.window.showInformationMessage(
            `${taskIdForCleanup}: agent made no changes — task stays in review (no PR opened).`,
          );
          void this.refresh();
        } else if (res.error) {
          this.prTriggered.delete(taskIdForCleanup); // allow retry on next refresh
          void vscode.window.showErrorMessage(`PR for ${taskIdForCleanup} failed: ${res.error}`);
        } else if (res.prUrl) {
          void vscode.window.showInformationMessage(`PR opened: ${res.prUrl}`);
          await this.storage.patchTask(taskIdForCleanup, {
            prUrl: res.prUrl,
            branchName: record.branch,
          }).catch(() => {});
          // Remove the worktree directory now that the PR is open so the branch
          // is free for manual `git checkout` in the main workspace and for a
          // fresh review-mode worktree later. The local branch is kept so the
          // review worktree can attach to it without a re-fetch.
          // The implementation agent's terminal still has the worktree dir as
          // its cwd; on Windows that keeps a handle on the directory itself
          // even after `git worktree remove` deletes the files, leaving an
          // empty orphan that breaks Start Review. Dispose any agent terminals
          // scoped to this taskId/worktree first and give the OS a moment to
          // release the cwd handle before attempting the directory removal.
          await this.disposeTerminalsForWorktree(taskIdForCleanup, record.worktreePath);
          const rm = await removeWorktreeDirOnly(this.workspaceRoot, taskIdForCleanup);
          if (rm.error) {
            void vscode.window.showWarningMessage(
              `Worktree dir cleanup for ${taskIdForCleanup} failed: ${rm.error}`,
            );
          }
          void this.refresh();
        }
      });
    }
  }

  /**
   * Close any VS Code terminals whose shell process is anchored at the given
   * worktree path so the OS can release the directory handle. On Windows, an
   * open terminal keeps its cwd locked even after the agent has finished —
   * which prevents the worktree directory from being removed (EBUSY) and
   * leaves an empty orphan that later breaks `git worktree add` on Start Review.
   *
   * Targets:
   *   1. Tracked agents whose taskId matches and whose `cwd` equals (case-
   *      insensitively, normalized) the worktree path. Also drops them from
   *      the in-memory agents map so their finished state doesn't linger.
   *   2. Any stray `vscode.window.terminals` whose name carries the `[taskId]`
   *      tag — catches terminals left over from a previous panel session
   *      where the in-memory agents map was already cleared.
   *
   * On Windows, `terminal.dispose()` asks VS Code to close the terminal but
   * the underlying pwsh.exe shell and its child `claude.exe` can survive long
   * enough to keep the cwd directory handle locked — which is what produces
   * the "process cannot access the file because it is being used by another
   * process" error from `cmd rmdir` even after the post-disposal wait. To
   * close that window we resolve `terminal.processId` BEFORE disposing and
   * run `taskkill /F /T /PID <pid>` to forcibly tear down the entire process
   * tree (shell + claude CLI + any other children). Only then do we call
   * `dispose()` and wait. The wait is 1500ms because Windows file-handle
   * cleanup after a forced-kill is asynchronous; the downstream
   * `aggressiveRmDir` retry budget covers any residual ms.
   */
  private async disposeTerminalsForWorktree(
    taskId: string,
    worktreePath: string,
  ): Promise<void> {
    const target = normalizePathForCompare(worktreePath);
    const terminalsToDispose: vscode.Terminal[] = [];
    for (const [id, agent] of [...this.agents.entries()]) {
      if (agent.taskId !== taskId) continue;
      if (normalizePathForCompare(agent.cwd) !== target) continue;
      if (agent.terminalRef) terminalsToDispose.push(agent.terminalRef);
      removeAgent(
        id,
        this.agents,
        this.pollingTimers,
        this.waitingTimers,
        this.permissionTimers,
        this.jsonlPollTimers,
      );
    }
    const tag = `[${taskId}]`;
    for (const term of vscode.window.terminals) {
      if (!term.name.includes(tag)) continue;
      if (!terminalsToDispose.includes(term)) terminalsToDispose.push(term);
    }
    if (terminalsToDispose.length === 0) return;
    if (process.platform === 'win32') {
      await Promise.all(
        terminalsToDispose.map(async (term) => {
          try {
            const pid = await term.processId;
            if (!pid) return;
            await new Promise<void>((resolve) => {
              const proc = spawn(
                'taskkill',
                ['/F', '/T', '/PID', String(pid)],
                { shell: false, windowsHide: true },
              );
              proc.on('exit', () => resolve());
              proc.on('error', () => resolve());
            });
          } catch {
            /* ignore — best-effort kill */
          }
        }),
      );
    }
    for (const term of terminalsToDispose) {
      try {
        term.dispose();
      } catch {
        /* ignore — best-effort dispose */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  /**
   * Dispose every terminal tagged with `[taskId]` and drop any tracked agents
   * for the task — regardless of where their cwd lives. Used by Resume Work
   * when no live agent is in memory for the task: any surviving terminal is
   * either holding an exited claude process (the user killed it) or hosting
   * a session whose JSONL has already gone stale, and either way the new
   * `claude --session-id` invocation would either collide with the old shell
   * or run from the wrong cwd. We kill the shell process tree on Windows
   * (so the held cwd handle is released, which matters in worktree mode
   * because the worktree dir may need to be recreated downstream) and then
   * dispose the terminal handles.
   *
   * Different from `disposeTerminalsForWorktree` in that it does NOT filter
   * by cwd — Resume Work cannot assume the existing terminal is anchored at
   * the worktree path (the original session may have been launched in a
   * different write mode, or the worktree dir may have moved between
   * sessions). The cost is small because terminal names are uniquely tagged
   * with the task ID, so the `[taskId]` substring match isolates the right
   * terminals without sweeping unrelated ones.
   */
  private async disposeStaleTerminalsForTask(taskId: string): Promise<void> {
    const terminalsToDispose: vscode.Terminal[] = [];
    for (const [id, agent] of [...this.agents.entries()]) {
      if (agent.taskId !== taskId) continue;
      if (agent.terminalRef) terminalsToDispose.push(agent.terminalRef);
      removeAgent(
        id,
        this.agents,
        this.pollingTimers,
        this.waitingTimers,
        this.permissionTimers,
        this.jsonlPollTimers,
      );
    }
    const tag = `[${taskId}]`;
    for (const term of vscode.window.terminals) {
      if (!term.name.includes(tag)) continue;
      if (!terminalsToDispose.includes(term)) terminalsToDispose.push(term);
    }
    if (terminalsToDispose.length === 0) return;
    if (process.platform === 'win32') {
      await Promise.all(
        terminalsToDispose.map(async (term) => {
          try {
            const pid = await term.processId;
            if (!pid) return;
            await new Promise<void>((resolve) => {
              const proc = spawn(
                'taskkill',
                ['/F', '/T', '/PID', String(pid)],
                { shell: false, windowsHide: true },
              );
              proc.on('exit', () => resolve());
              proc.on('error', () => resolve());
            });
          } catch {
            /* ignore — best-effort kill */
          }
        }),
      );
    }
    for (const term of terminalsToDispose) {
      try {
        term.dispose();
      } catch {
        /* ignore — best-effort dispose */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }

  /**
   * After a PR is merged and the task is marked done, remove the git worktree and
   * local branch to keep the working tree clean. Idempotent via worktreeCleanupTriggered.
   */
  private async maybeCleanupWorktree(taskId: string): Promise<void> {
    if (this.worktreeCleanupTriggered.has(taskId)) return;
    const record = await getWorktreeRecord(this.workspaceRoot, taskId).catch(() => undefined);
    if (!record) return;
    this.worktreeCleanupTriggered.add(taskId);
    void vscode.window.showInformationMessage(`Cleaning up worktree for ${taskId}...`);
    // Close the review agent's terminal first — same Windows cwd-lock issue
    // as the post-implementation cleanup path: an open terminal anchored at
    // the worktree path keeps it locked, leaving a stubborn empty dir behind.
    await this.disposeTerminalsForWorktree(taskId, record.worktreePath);
    const result = await removeWorktree(this.workspaceRoot, taskId);
    if (result.error) {
      this.worktreeCleanupTriggered.delete(taskId); // allow retry
      void vscode.window.showWarningMessage(`Worktree cleanup for ${taskId} failed: ${result.error}`);
    } else {
      void vscode.window.showInformationMessage(`Worktree for ${taskId} removed.`);
      void this.refresh();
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
      reviewMode: a.reviewMode === true,
      planMode: a.planMode === true,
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
        await this.syncStatusToTask(agent.taskId, status, agent).catch(() => {});
      }
      void this.refresh();
    };
  }

  private async syncStatusToTask(
    taskId: string,
    agentStatus: AgentStatus,
    agent: AgentState,
  ): Promise<void> {
    // Only sync transitions that the agent itself cannot reliably write:
    //   waiting → blocked  (agent is paused waiting for permission — it can't write at that moment)
    //   done    → done     (fallback in case the agent finishes without updating the frontmatter)
    //
    // We deliberately skip running/idle → in-progress because the task is already marked
    // in-progress on launch (startWork / resumeTask), and repeatedly writing it while the
    // agent is active causes "File content has changed" errors when the agent tries to edit
    // the same task file to update its own status.
    //
    // The triggering agent is passed in directly: a task may have multiple agents in the
    // map at once (e.g. a finished implementation agent left in the map alongside an
    // active review agent), so a find()-by-taskId lookup would frequently return the
    // wrong one and misclassify reviewMode/planMode/rateLimitHit.
    // Review-mode agents that go to 'waiting' are asking for merge approval — the task
    // must stay in 'review', and we let the UI signal "awaiting merge approval" via the
    // agent's status. Do NOT push the task to 'blocked' in that case.
    if (agent.reviewMode && agentStatus === 'waiting') {
      return;
    }
    let newStatus: TaskStatus;
    if (agentStatus === 'waiting') {
      newStatus = 'blocked';
    } else if (agentStatus === 'done') {
      // If a rate/usage-limit was detected, keep the task blocked so the user knows it stopped mid-work.
      if (agent.rateLimitHit) {
        newStatus = 'blocked';
      } else if (agent.planMode) {
        // Plan-mode agent finished. Task should be in 'blocked' awaiting implementation
        // (the agent itself should have written planFile and status=blocked, but ensure it).
        const existing = await this.storage.getTask(taskId).catch(() => undefined);
        if (existing && existing.status !== 'blocked') {
          newStatus = 'blocked';
        } else {
          return;
        }
      } else if (agent.reviewMode) {
        // The review agent finished. If it didn't already mark the task done (i.e. it
        // skipped merging because changes were needed), leave the task in 'review' so
        // the user sees the changes-requested indicator the agent should have written.
        const existing = await this.storage.getTask(taskId).catch(() => undefined);
        if (!existing || existing.status === 'done') {
          // PR was merged — clean up the worktree now that the task is fully done.
          void this.maybeCleanupWorktree(taskId);
          return;
        }
        return; // leave whatever status/reviewState the agent set
      } else {
        // Implementation agent finished. In worktree mode, transition to 'review'
        // instead of 'done' so the user (or a review agent) can verify the PR.
        const settings = await readSettings(this.workspaceRoot).catch(() => ({ writeMode: 'queue-write' as WriteMode }));
        if (settings.writeMode === 'worktree') {
          const record = await getWorktreeRecord(this.workspaceRoot, taskId).catch(() => undefined);
          if (record) {
            newStatus = 'review';
          } else {
            newStatus = 'done';
          }
        } else {
          newStatus = 'done';
        }
      }
    } else {
      return;
    }
    // patchTask re-reads inside the lock so concurrent agent writes are not lost.
    await this.storage.patchTask(taskId, { status: newStatus });
    if (newStatus === 'done') {
      const task = await this.storage.getTask(taskId).catch(() => undefined);
      if (task && task.phase && this.cascadePhases.has(task.phase)) {
        await this.launchEligibleTasksInPhase(task.phase).catch(() => {});
      }
    } else if (newStatus === 'review') {
      const settings = await readSettings(this.workspaceRoot).catch(() => ({ writeMode: 'queue-write' as WriteMode, autoStartReview: false }));
      if (settings.autoStartReview) {
        await this.launchReviewAgent(taskId).catch(() => {});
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
   * Resolves the launch geometry for a task: which cwd to use, which write
   * mode to apply, and how to spell the kanban-file paths (relative for
   * queue-write mode, absolute for worktree mode since the agent's cwd is
   * outside the parent workspace).
   *
   * In worktree mode, probes git/gh first. If prerequisites are missing,
   * warns the user and falls back to queue-write for this launch.
   */
  private async resolveLaunch(
    task: Task,
    dependencyTaskIds: string[],
  ): Promise<{
    cwd: string | undefined;
    writeMode: WriteMode;
    taskPath: string;
    contextPath: string | undefined;
    dependencyPaths: string[];
  }> {
    const settings = await readSettings(this.workspaceRoot);
    if (settings.writeMode === 'worktree') {
      const probe = await probeGit(this.workspaceRoot);
      if (!probe.isGitRepo || !probe.hasRemote || !probe.hasGhCli) {
        void vscode.window.showWarningMessage(
          `Worktree mode prerequisites missing (${probe.reason ?? 'unknown'}). Falling back to queue-write for ${task.id}.`,
        );
      } else {
        try {
          const record = await ensureWorktree(this.workspaceRoot, task.id, probe.defaultBranch || 'main');
          // Claude Code discovers settings.local.json by walking up from the
          // session's cwd. In worktree mode cwd is the worktree path — a
          // sibling of the workspace — so the workspace's .claude/ is not in
          // its ancestor chain. Write a settings.local.json inside the
          // worktree itself, with patterns pointing back at the workspace's
          // .kanban/ via absolute filesystem paths.
          await ensureWorktreeKanbanPermissions(record.worktreePath, this.workspaceRoot);
          const ctxExists = (await this.storage.getContext()) !== null;
          return {
            cwd: record.worktreePath,
            writeMode: 'worktree',
            taskPath: this.storage.taskFilePath(task.id).replace(/\\/g, '/'),
            contextPath: ctxExists ? this.storage.contextFilePath.replace(/\\/g, '/') : undefined,
            dependencyPaths: dependencyTaskIds.map((id) => this.storage.taskFilePath(id).replace(/\\/g, '/')),
          };
        } catch (err) {
          void vscode.window.showErrorMessage(
            `Worktree creation failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}. Falling back to queue-write.`,
          );
        }
      }
    }
    return {
      cwd: undefined,
      writeMode: 'queue-write',
      taskPath: this.taskRelPath(task.id),
      contextPath: await this.contextRelPath(),
      dependencyPaths: dependencyTaskIds.map((id) => this.taskRelPath(id)),
    };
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

    const isDependencyMet = (t: Task) =>
      (t.blockedBy || []).every((depId) => taskById.get(depId)?.status === 'done');

    let launched = 0;
    for (const task of inPhase) {
      if (task.status === 'done' || task.status === 'review') continue;
      if (this.hasActiveAgentForTask(task.id)) continue;
      if (!isDependencyMet(task)) continue;
      // Skip tasks with neither plan nor implementation model selected.
      if (!task.planModel && !task.model) continue;

      const dependencyIds = (task.blockedBy || []).filter((id) => taskById.has(id));
      const resolved = await this.resolveLaunch(task, dependencyIds);

      // Plan stage: planModel is set and plan hasn't been produced yet.
      const usePlanMode = !!task.planModel && !task.planFile;
      // Implementation continuation: plan was produced and impl model is set, but task has no live impl session yet.
      const continueToImpl = !!task.planFile && !!task.model && !task.sessionId;

      const canResume =
        !usePlanMode &&
        !continueToImpl &&
        (task.status === 'in-progress' || task.status === 'blocked') &&
        !!task.sessionId;

      if (usePlanMode) {
        await this.storage.ensurePlansDir();
        const planRelPath = path
          .relative(this.workspaceRoot, this.storage.planFilePath(task.id))
          .replace(/\\/g, '/');
        const planAbsPath = this.storage.planFilePath(task.id).replace(/\\/g, '/');
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId: task.planModel,
          taskTitle: `Plan: ${task.title}`,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planMode: true,
          planFileRelPath: resolved.cwd ? planAbsPath : planRelPath,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
      } else if (continueToImpl) {
        const planAbsPath = this.storage.planFilePath(task.id).replace(/\\/g, '/');
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId: task.model,
          taskTitle: task.title,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cascadeMode: true,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planFileToFollow: resolved.cwd ? planAbsPath : task.planFile,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
      } else if (canResume) {
        const modelId = task.model || task.planModel;
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          sessionId: task.sessionId,
          contextRelPath: resolved.contextPath,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
        });
      } else {
        const modelId = task.model || task.planModel;
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        const planAbsPath = task.planFile ? this.storage.planFilePath(task.id).replace(/\\/g, '/') : undefined;
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cascadeMode: true,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planFileToFollow: planAbsPath ? (resolved.cwd ? planAbsPath : task.planFile) : undefined,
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
          status: coerce<TaskStatus>(msg.status, ['todo', 'in-progress', 'blocked', 'review', 'done'], 'todo'),
          priority: coerce<TaskPriority>(msg.priority, ['low', 'medium', 'high'], 'medium'),
          created: now,
          updated: now,
          assignee: (msg.assignee || '').trim(),
          model: (msg.model || '').trim(),
          planModel: (msg.planModel || '').trim(),
          planFile: '',
          phase: typeof msg.phase === 'string' ? msg.phase : '',
          sessionId: '',
          blockedBy: Array.isArray(msg.blockedBy) ? msg.blockedBy : [],
          description: msg.description || '',
          resolutionTrack: typeof msg.resolutionTrack === 'string' ? msg.resolutionTrack : '',
          prUrl: '',
          branchName: '',
          reviewState: '',
          reviewSessionId: '',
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
            ['todo', 'in-progress', 'blocked', 'review', 'done'],
            existing.status,
          ),
          priority: coerce<TaskPriority>(
            msg.priority ?? existing.priority,
            ['low', 'medium', 'high'],
            existing.priority,
          ),
          assignee: (msg.assignee ?? existing.assignee).trim(),
          model: typeof msg.model === 'string' ? msg.model.trim() : existing.model,
          planModel: typeof msg.planModel === 'string' ? msg.planModel.trim() : existing.planModel,
          phase: typeof msg.phase === 'string' ? msg.phase : existing.phase,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : existing.sessionId,
          blockedBy: Array.isArray(msg.blockedBy) ? msg.blockedBy : existing.blockedBy,
          description: msg.description ?? existing.description,
          resolutionTrack: typeof msg.resolutionTrack === 'string' ? msg.resolutionTrack : existing.resolutionTrack,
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
          ['todo', 'in-progress', 'blocked', 'review', 'done'],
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
        if (!task.planModel && !task.model) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no AI model selected for plan or implementation. Edit the task and select at least one model.`,
          );
          return;
        }
        const dependencyIds = task.blockedBy || [];
        const resolved = await this.resolveLaunch(task, dependencyIds);
        // Route to plan mode if planModel is set and no plan has been produced yet.
        const usePlanMode = !!task.planModel && !task.planFile;
        if (usePlanMode) {
          await this.storage.ensurePlansDir();
          const planRelPath = path
            .relative(this.workspaceRoot, this.storage.planFilePath(task.id))
            .replace(/\\/g, '/');
          const planAbsPath = this.storage.planFilePath(task.id).replace(/\\/g, '/');
          task.status = 'in-progress';
          task.updated = new Date().toISOString();
          await this.storage.saveTask(task);
          this.prTriggered.delete(task.id);
          const agent = launchTaskAgent(this.launchDeps, {
            taskId: task.id,
            taskRelPath: resolved.taskPath,
            taskContent: '',
            modelId: task.planModel,
            taskTitle: `Plan: ${task.title}`,
            contextRelPath: resolved.contextPath,
            dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
            cwd: resolved.cwd,
            writeMode: resolved.writeMode,
            planMode: true,
            planFileRelPath: resolved.cwd ? planAbsPath : planRelPath,
          });
          task.sessionId = agent.sessionId;
          await this.storage.saveTask(task);
          await this.refresh();
          return;
        }
        // Direct implementation path.
        if (!task.model) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no implementation model. Add an implementation model or run the plan first.`,
          );
          return;
        }
        const modelId = task.model;
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        this.prTriggered.delete(task.id); // re-arm PR trigger for this task
        // No sessionId → launchTaskAgent generates a fresh UUID → isResume = false → prompt is sent
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
        await this.refresh();
        return;
      }

      case 'startImplementation': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task) return;
        if (!task.model) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no implementation model selected.`,
          );
          return;
        }
        if (!task.planFile) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no plan file recorded — run plan first.`,
          );
          return;
        }
        // Drop the old plan-agent session so a fresh implementation session can start with the new model.
        for (const a of [...this.agents.values()]) {
          if (a.taskId === task.id && a.status === 'done') {
            removeAgent(
              a.id,
              this.agents,
              this.pollingTimers,
              this.waitingTimers,
              this.permissionTimers,
              this.jsonlPollTimers,
            );
          }
        }
        const implDependencyIds = task.blockedBy || [];
        const resolved = await this.resolveLaunch(task, implDependencyIds);
        const planAbsPath = this.storage.planFilePath(task.id).replace(/\\/g, '/');
        const planRelPath = task.planFile;
        task.status = 'in-progress';
        task.sessionId = ''; // force a fresh session — we are switching models
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        this.prTriggered.delete(task.id);
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId: task.model,
          taskTitle: task.title,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planFileToFollow: resolved.cwd ? planAbsPath : planRelPath,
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
        // Live in-memory agent → just focus its terminal. A non-'done' status
        // means the JSONL is still being written to (the claude turn loop is
        // active), so spawning a duplicate would only confuse the user.
        for (const agent of this.agents.values()) {
          if (agent.taskId === task.id && agent.status !== 'done') {
            agent.terminalRef?.show();
            return;
          }
        }
        // No live agent. Any terminal still tagged with [task.id] is left
        // over from a finished or user-killed claude session — focusing it
        // would land the user at a dead pwsh prompt with no claude running.
        // Dispose those terminals BEFORE resolving the launch geometry: on
        // Windows the disposal also kills the shell process tree, which
        // releases the worktree-cwd handle so `ensureWorktree` (called from
        // `resolveLaunch` in worktree mode) can safely recreate the worktree
        // dir if needed. The taskkill+1500ms wait is what guarantees the new
        // `claude --session-id <existing>` invocation doesn't collide with
        // the previous shell's still-exiting claude process.
        await this.disposeStaleTerminalsForTask(task.id);
        // resolveLaunch in worktree mode returns the worktree path as cwd
        // (after ensuring the worktree dir exists). This is what makes the
        // new shell anchor at the same path the original session used — the
        // JSONL claude wrote during the first session lives under
        // ~/.claude/projects/<hash-of-worktree-path>/<sessionId>.jsonl, so
        // `claude --session-id <id>` only finds the existing transcript
        // when run from that same cwd. Running from the workspace root
        // instead would create a fresh session under a different project
        // hash and the user would lose all conversation history.
        const resolved = await this.resolveLaunch(task, []);
        // Detect whether the resumed session is a plan-mode session: a task
        // that has planModel set but no planFile yet was launched in plan
        // mode, so the resumed agent's in-memory `planMode` flag must carry
        // through. Without it, `syncStatusToTask`'s plan branch (which forces
        // 'blocked' on completion regardless of what the agent wrote) is
        // skipped and the host falls into the implementation branch — which
        // in worktree mode sets the task to 'review' and triggers an
        // unintended PR. The model preference also flips: a plan-mode resume
        // should keep using planModel even if the task also has an impl model
        // set (claude --resume ignores --model anyway, but the agent map
        // tracking stays consistent).
        const isPlanResume = !!task.planModel && !task.planFile;
        const modelId = isPlanResume
          ? (task.planModel || task.model || 'claude-sonnet-4-6')
          : (task.model || task.planModel || 'claude-sonnet-4-6');
        task.status = 'in-progress';
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        this.prTriggered.delete(task.id); // re-arm PR trigger for this task
        // Existing sessionId → isResume = true. resumePrompt is sent as the
        // next user turn after the session is restored so the agent re-engages
        // immediately — without it the user would have to manually type a
        // message into the terminal to wake the conversation up again.
        launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId,
          taskTitle: task.title,
          sessionId: task.sessionId,
          contextRelPath: resolved.contextPath,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planMode: isPlanResume,
          resumePrompt: 'continue the work from where you stopped',
        });
        await this.refresh();
        return;
      }

      case 'setWriteMode': {
        const mode: WriteMode = msg.mode === 'worktree' ? 'worktree' : 'queue-write';
        await writeSettings(this.workspaceRoot, { writeMode: mode });
        if (mode === 'worktree') {
          const probe = await probeGit(this.workspaceRoot);
          if (!probe.isGitRepo || !probe.hasRemote || !probe.hasGhCli) {
            void vscode.window.showWarningMessage(
              `Worktree mode selected, but prerequisites are missing: ${probe.reason ?? 'unknown'}. New tasks will fall back to queue-write until this is fixed.`,
            );
          }
        }
        await this.refresh();
        return;
      }

      case 'setAutoStartReview': {
        await writeSettings(this.workspaceRoot, { autoStartReview: msg.enabled === true });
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

      // ── Review messages ──────────────────────────────────────────────────

      case 'startReview': {
        await this.launchReviewAgent(msg.taskId);
        return;
      }

      case 'startAllReviewsByAI': {
        const hasLiveReviewAgent = (taskId: string): boolean => {
          for (const a of this.agents.values()) {
            if (a.taskId !== taskId) continue;
            if (!a.reviewMode) continue;
            if (a.status === 'done') continue;
            return true;
          }
          return false;
        };
        const reviewTasks = (await this.storage.listTasks()).filter(
          (t) => t.status === 'review' && !hasLiveReviewAgent(t.id),
        );
        if (reviewTasks.length === 0) {
          void vscode.window.showInformationMessage('Nenhuma tarefa em review sem agent ativo.');
          return;
        }
        for (const t of reviewTasks) {
          await this.launchReviewAgent(t.id);
        }
        void vscode.window.showInformationMessage(
          `Iniciados ${reviewTasks.length} agent(s) de review.`,
        );
        return;
      }

      case 'checkoutBranch': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task || !task.branchName) {
          void vscode.window.showWarningMessage('Tarefa sem branch associada.');
          return;
        }
        const result = await runGit(['checkout', task.branchName], this.workspaceRoot);
        if (result.code === 0) {
          void vscode.window.showInformationMessage(`Checked out branch: ${task.branchName}`);
        } else {
          void vscode.window.showErrorMessage(
            `git checkout ${task.branchName} failed: ${(result.stderr || result.stdout).trim()}`,
          );
        }
        return;
      }

      // ── Plan content / Improve Plan ──────────────────────────────────────

      case 'getPlanContent': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task) {
          void this.panel.webview.postMessage({
            type: 'planContent',
            taskId: msg.taskId,
            content: null,
            error: 'Task not found.',
          });
          return;
        }
        if (!task.planFile) {
          void this.panel.webview.postMessage({
            type: 'planContent',
            taskId: msg.taskId,
            content: null,
            error: 'This task has no plan file recorded.',
          });
          return;
        }
        // Plan file path stored in the task may be relative to the workspace
        // (queue-write mode) or absolute (worktree mode where the agent's cwd
        // was outside the workspace). Try the canonical .kanban/plans/<id>.md
        // location first; fall back to whatever the field says.
        const canonical = this.storage.planFilePath(task.id);
        const candidates = [canonical];
        if (task.planFile && task.planFile !== canonical) {
          candidates.push(
            path.isAbsolute(task.planFile)
              ? task.planFile
              : path.join(this.workspaceRoot, task.planFile),
          );
        }
        let content: string | null = null;
        let resolvedPath: string | null = null;
        for (const p of candidates) {
          try {
            const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(p));
            content = new TextDecoder().decode(bytes);
            resolvedPath = p;
            break;
          } catch {
            // try next
          }
        }
        if (content === null) {
          void this.panel.webview.postMessage({
            type: 'planContent',
            taskId: msg.taskId,
            content: null,
            error: `Could not read plan file (${task.planFile}).`,
          });
        } else {
          void this.panel.webview.postMessage({
            type: 'planContent',
            taskId: msg.taskId,
            content,
            planPath: resolvedPath
              ? path.relative(this.workspaceRoot, resolvedPath).replace(/\\/g, '/')
              : task.planFile,
          });
        }
        return;
      }

      case 'improvePlan': {
        const task = await this.storage.getTask(msg.taskId);
        if (!task) return;
        if (!task.planFile) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no plan to improve.`,
          );
          return;
        }
        // Improve sessions run with the planModel (planning is the activity).
        // Fall back to implementation model if no planModel is set.
        const modelId = task.planModel || task.model;
        if (!modelId) {
          void vscode.window.showWarningMessage(
            `Task ${task.id} has no model selected.`,
          );
          return;
        }
        // Drop any finished agents for this task so a fresh session can start.
        for (const a of [...this.agents.values()]) {
          if (a.taskId === task.id && a.status === 'done') {
            removeAgent(
              a.id,
              this.agents,
              this.pollingTimers,
              this.waitingTimers,
              this.permissionTimers,
              this.jsonlPollTimers,
            );
          }
        }
        const dependencyIds = task.blockedBy || [];
        const resolved = await this.resolveLaunch(task, dependencyIds);
        await this.storage.ensurePlansDir();
        const planRelPath = path
          .relative(this.workspaceRoot, this.storage.planFilePath(task.id))
          .replace(/\\/g, '/');
        const planAbsPath = this.storage.planFilePath(task.id).replace(/\\/g, '/');
        task.status = 'in-progress';
        task.sessionId = ''; // fresh session for the improve pass
        task.updated = new Date().toISOString();
        await this.storage.saveTask(task);
        this.prTriggered.delete(task.id);
        const agent = launchTaskAgent(this.launchDeps, {
          taskId: task.id,
          taskRelPath: resolved.taskPath,
          taskContent: '',
          modelId,
          taskTitle: `Improve plan: ${task.title}`,
          contextRelPath: resolved.contextPath,
          dependencyRelPaths: resolved.dependencyPaths.length > 0 ? resolved.dependencyPaths : undefined,
          cwd: resolved.cwd,
          writeMode: resolved.writeMode,
          planMode: true,
          improvePlan: true,
          planFileRelPath: resolved.cwd ? planAbsPath : planRelPath,
        });
        task.sessionId = agent.sessionId;
        await this.storage.saveTask(task);
        await this.refresh();
        return;
      }
    }
  }

  /**
   * Launches a review-mode agent for a task. The agent reads context.md and the
   * task .md, inspects the PR diff, and either marks the task as needing
   * changes or asks for permission to merge.
   */
  private async launchReviewAgent(taskId: string): Promise<void> {
    const task = await this.storage.getTask(taskId);
    if (!task) return;
    if (task.status !== 'review') {
      void vscode.window.showWarningMessage(`Task ${taskId} is not in review status.`);
      return;
    }
    // Focus an existing REVIEW-mode terminal instead of spawning a duplicate.
    // An alive implementation agent (non-review) does NOT block launching the
    // review: the impl session lives on its own track and the review agent
    // runs as a fresh, parallel session.
    for (const a of this.agents.values()) {
      if (a.taskId !== taskId) continue;
      if (!a.reviewMode) continue;
      if (a.status === 'done') continue;
      a.terminalRef?.show();
      return;
    }
    const probe = await probeGit(this.workspaceRoot);
    let record = await getWorktreeRecord(this.workspaceRoot, taskId);
    // After the PR is opened we remove the worktree directory (but keep the
    // branch + record). On Start Review, recreate the worktree so the review
    // agent has an isolated checkout. If the user's main workspace is currently
    // on the branch (e.g. they ran git checkout to inspect changes),
    // recreateWorktree switches main back to the base branch first.
    // Also recreate when the directory exists but is orphaned (no `.git` link)
    // — this happens on Windows when a prior `git worktree remove --force` got
    // partial cleanup due to held file handles, leaving a non-functional dir
    // that would otherwise cause the review agent's `git fetch` etc. to fail
    // with "fatal: not a git repository".
    if (record && !isValidWorktree(record.worktreePath)) {
      // If the worktree directory is present but orphaned (no .git), a leftover
      // VS Code terminal from the implementation agent may still hold it as its
      // cwd on Windows — that's exactly what produces the empty orphan dir that
      // `recreateWorktree` then can't rmdir (EBUSY). Dispose any matching
      // terminals first so the OS releases the directory handle.
      if (fs.existsSync(record.worktreePath)) {
        await this.disposeTerminalsForWorktree(taskId, record.worktreePath);
      }
      const re = await recreateWorktree(this.workspaceRoot, taskId);
      if (re.error) {
        void vscode.window.showErrorMessage(
          `Cannot start review for ${taskId}: ${re.error}`,
        );
        return;
      }
      record = re.record ?? record;
    }
    const ctxExists = (await this.storage.getContext()) !== null;
    const cwd = record?.worktreePath; // run inside the worktree if we have one
    if (cwd) {
      // Mirror the worktree-mode setup from resolveLaunch: write a
      // .claude/settings.local.json inside the worktree so the review agent's
      // claude session picks up the kanban permission rules.
      await ensureWorktreeKanbanPermissions(cwd, this.workspaceRoot);
    }
    const modelId = task.model || 'claude-sonnet-4-6';
    // Reset review state — agent will set changes-requested or clear it on merge.
    await this.storage.patchTask(taskId, { reviewState: '' }).catch(() => {});
    const agent = launchTaskAgent(this.launchDeps, {
      taskId: task.id,
      taskRelPath: cwd
        ? this.storage.taskFilePath(task.id).replace(/\\/g, '/')
        : this.taskRelPath(task.id),
      taskContent: '',
      modelId,
      taskTitle: `Review: ${task.title}`,
      contextRelPath: cwd
        ? (ctxExists ? this.storage.contextFilePath.replace(/\\/g, '/') : undefined)
        : (ctxExists ? path.relative(this.workspaceRoot, this.storage.contextFilePath).replace(/\\/g, '/') : undefined),
      cwd,
      writeMode: cwd ? 'worktree' : 'queue-write',
      reviewMode: true,
      prUrl: task.prUrl || record?.prUrl,
      branchName: task.branchName || record?.branch,
      baseBranch: record?.baseBranch || probe.defaultBranch || 'main',
    });
    await this.storage.patchTask(task.id, { reviewSessionId: agent.sessionId }).catch(() => {});
    await this.refresh();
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

function runGit(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('git', args, { cwd, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', () => resolve({ code: -1, stdout, stderr }));
    proc.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function coerce<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return typeof value === 'string' && (allowed as string[]).includes(value) ? (value as T) : fallback;
}

function normalizePathForCompare(p: string): string {
  if (!p) return '';
  const normalized = path.normalize(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
