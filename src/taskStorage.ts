import * as vscode from 'vscode';
import * as path from 'path';
import { Task, TaskStatus, TaskType, TaskPriority, Phase, ReviewState, STATUSES, TYPES, PRIORITIES, REVIEW_STATES } from './types';
import { withFileLock } from './fileLock';

const KANBAN_DIR = '.kanban';
const TASKS_DIR = 'tasks';
const PHASES_FILE = 'phases.json';

interface PhasesConfig {
  phases: Phase[];
  activePhase: string;
}

export class TaskStorage {
  constructor(private readonly workspaceRoot: string) {}

  private get kanbanPath(): string {
    return path.join(this.workspaceRoot, KANBAN_DIR);
  }

  private get tasksPath(): string {
    return path.join(this.kanbanPath, TASKS_DIR);
  }

  private get phasesFilePath(): string {
    return path.join(this.kanbanPath, PHASES_FILE);
  }

  taskFilePath(id: string): string {
    return path.join(this.tasksPath, `${id}.md`);
  }

  get plansPath(): string {
    return path.join(this.kanbanPath, 'plans');
  }

  planFilePath(id: string): string {
    return path.join(this.plansPath, `${id}.md`);
  }

  async ensurePlansDir(): Promise<void> {
    const plansUri = vscode.Uri.file(this.plansPath);
    try {
      await vscode.workspace.fs.stat(plansUri);
    } catch {
      await vscode.workspace.fs.createDirectory(plansUri);
    }
  }

  get mergeWriteScriptPath(): string {
    return path.join(this.kanbanPath, 'merge-write.js');
  }

  async ensureInitialized(): Promise<void> {
    const tasksUri = vscode.Uri.file(this.tasksPath);
    let alreadyExisted = true;
    try {
      await vscode.workspace.fs.stat(tasksUri);
    } catch {
      alreadyExisted = false;
    }

    if (!alreadyExisted) {
      await vscode.workspace.fs.createDirectory(tasksUri);
      const readme = `# Local Kanban

This folder is managed by the Local Kanban VS Code extension.

- Each task is one markdown file in \`tasks/\`.
- Frontmatter holds: \`id\`, \`title\`, \`type\`, \`status\`, \`priority\`, \`phase\`, \`created\`, \`updated\`, \`assignee\`.
- Body is the description — written for you and for AI agents to read verbatim.
- Phases are stored in \`phases.json\`.

To work on a task with an AI agent, point it at the task file path.
`;
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(path.join(this.kanbanPath, 'README.md')),
        new TextEncoder().encode(readme),
      );
    }

    // Always ensure the merge-write script is present (re-write updates it when the
    // extension ships a newer version — it's idempotent and cheap).
    await this.ensureMergeWriteScript();
  }

  private async ensureMergeWriteScript(): Promise<void> {
    const scriptPath = this.mergeWriteScriptPath;
    const marker = '// merge-write v1';
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(scriptPath));
      if (new TextDecoder().decode(bytes).startsWith(marker)) return; // already current
    } catch {
      // file missing — write it
    }
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(scriptPath),
      new TextEncoder().encode(MERGE_WRITE_SCRIPT),
    );
  }

  // ── Phase management ────────────────────────────────────────────────────────

  async readPhasesConfig(): Promise<PhasesConfig> {
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(this.phasesFilePath));
      const raw = JSON.parse(new TextDecoder().decode(bytes));
      return {
        phases: Array.isArray(raw.phases) ? raw.phases : [],
        activePhase: typeof raw.activePhase === 'string' ? raw.activePhase : '',
      };
    } catch {
      return { phases: [], activePhase: '' };
    }
  }

  async savePhasesConfig(config: PhasesConfig): Promise<void> {
    await this.ensureInitialized();
    await withFileLock(this.phasesFilePath, () =>
      vscode.workspace.fs.writeFile(
        vscode.Uri.file(this.phasesFilePath),
        new TextEncoder().encode(JSON.stringify(config, null, 2)),
      ),
    );
  }

  async listPhases(): Promise<Phase[]> {
    const { phases } = await this.readPhasesConfig();
    return phases.slice().sort((a, b) => a.order - b.order);
  }

  async getActivePhase(): Promise<string> {
    const { activePhase } = await this.readPhasesConfig();
    return activePhase;
  }

  async setActivePhase(id: string): Promise<void> {
    const config = await this.readPhasesConfig();
    config.activePhase = id;
    await this.savePhasesConfig(config);
  }

  async createPhase(name: string): Promise<Phase> {
    const config = await this.readPhasesConfig();
    const maxOrder = config.phases.reduce((m, p) => Math.max(m, p.order), -1);
    const num = config.phases.length + 1;
    const phase: Phase = {
      id: `FASE-${String(num).padStart(3, '0')}`,
      name: name.trim() || `Fase ${num}`,
      status: 'active',
      created: new Date().toISOString(),
      order: maxOrder + 1,
    };
    // avoid id collisions (e.g. if phases were deleted)
    while (config.phases.some((p) => p.id === phase.id)) {
      phase.id = `FASE-${String(parseInt(phase.id.slice(5)) + 1).padStart(3, '0')}`;
    }
    config.phases.push(phase);
    if (!config.activePhase) config.activePhase = phase.id;
    await this.savePhasesConfig(config);
    return phase;
  }

  async updatePhase(id: string, updates: Partial<Pick<Phase, 'name' | 'status'>>): Promise<void> {
    const config = await this.readPhasesConfig();
    const idx = config.phases.findIndex((p) => p.id === id);
    if (idx === -1) return;
    config.phases[idx] = { ...config.phases[idx], ...updates };
    await this.savePhasesConfig(config);
  }

  async deletePhase(id: string): Promise<void> {
    const config = await this.readPhasesConfig();
    config.phases = config.phases.filter((p) => p.id !== id);
    if (config.activePhase === id) {
      config.activePhase = config.phases.length > 0 ? config.phases[0].id : '';
    }
    await this.savePhasesConfig(config);
  }

  // ── Task management ─────────────────────────────────────────────────────────

  async listTasks(): Promise<Task[]> {
    await this.ensureInitialized();
    const tasksUri = vscode.Uri.file(this.tasksPath);
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(tasksUri);
    } catch {
      return [];
    }
    const tasks: Task[] = [];
    for (const [name, fileType] of entries) {
      if (fileType !== vscode.FileType.File || !name.endsWith('.md')) continue;
      try {
        const filePath = path.join(this.tasksPath, name);
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
        const content = new TextDecoder().decode(bytes);
        const task = parseTask(content, name.replace(/\.md$/, ''));
        if (task) tasks.push(task);
      } catch (err) {
        console.error(`[local-kanban] failed to parse ${name}:`, err);
      }
    }
    tasks.sort((a, b) => a.id.localeCompare(b.id));
    return tasks;
  }

  async getTask(id: string): Promise<Task | undefined> {
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(this.taskFilePath(id)));
      const content = new TextDecoder().decode(bytes);
      return parseTask(content, id) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async saveTask(task: Task): Promise<void> {
    await this.ensureInitialized();
    const filePath = this.taskFilePath(task.id);
    await withFileLock(filePath, () =>
      vscode.workspace.fs.writeFile(
        vscode.Uri.file(filePath),
        new TextEncoder().encode(serializeTask(task)),
      ),
    );
  }

  /**
   * Atomically applies a partial update to a task file.
   * Re-reads the file inside the lock so that concurrent writers cannot overwrite
   * each other's changes — the last writer always merges on top of the latest state.
   */
  async patchTask(id: string, patch: Partial<Pick<Task, 'status' | 'assignee' | 'model' | 'planModel' | 'planFile' | 'phase' | 'sessionId' | 'prUrl' | 'branchName' | 'reviewState' | 'reviewSessionId' | 'resolutionTrack'>>): Promise<void> {
    const filePath = this.taskFilePath(id);
    await withFileLock(filePath, async () => {
      let bytes: Uint8Array;
      try {
        bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
      } catch {
        return; // file was deleted — nothing to patch
      }
      const task = parseTask(new TextDecoder().decode(bytes), id);
      if (!task) return;
      const hasChange = (Object.keys(patch) as (keyof typeof patch)[]).some(
        (k) => patch[k] !== undefined && patch[k] !== task[k],
      );
      if (!hasChange) return;
      Object.assign(task, patch);
      task.updated = new Date().toISOString();
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(filePath),
        new TextEncoder().encode(serializeTask(task)),
      );
    });
  }

  async deleteTask(id: string): Promise<void> {
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(this.taskFilePath(id)));
    } catch {
      // already gone
    }
  }

  async nextId(prefix = 'TASK'): Promise<string> {
    const tasks = await this.listTasks();
    let max = 0;
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    for (const t of tasks) {
      const m = re.exec(t.id);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    }
    return `${prefix}-${String(max + 1).padStart(3, '0')}`;
  }

  // ── Context file ────────────────────────────────────────────────────────────

  get contextFilePath(): string {
    return path.join(this.kanbanPath, 'context.md');
  }

  async getContext(): Promise<string | null> {
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(this.contextFilePath));
      return new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
  }

  async saveContext(content: string): Promise<void> {
    await this.ensureInitialized();
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(this.contextFilePath),
      new TextEncoder().encode(content),
    );
  }

  // ── Context setup file (written before launching the context-generation agent) ─

  get contextSetupFilePath(): string {
    return path.join(this.kanbanPath, '.context-setup.txt');
  }

  async saveContextSetup(content: string): Promise<void> {
    await this.ensureInitialized();
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(this.contextSetupFilePath),
      new TextEncoder().encode(content),
    );
  }
}

// ── merge-write.js script ─────────────────────────────────────────────────────
// Shipped into every workspace's .kanban/ folder so agents can perform
// cooperative 3-way merges when multiple agents edit the same file.

const MERGE_WRITE_SCRIPT = `// merge-write v1
// Cooperative merge-write protocol for concurrent Claude Code agents.
//
// USAGE (run via the Bash tool inside your agent session):
//
//   PowerShell:
//     $id = (node .kanban/merge-write.js snapshot src/Foo.tsx)
//     # ... edit src/Foo.tsx.edit-$id using your file tools ...
//     node .kanban/merge-write.js commit src/Foo.tsx $id
//
//   bash / sh:
//     id=$(node .kanban/merge-write.js snapshot src/Foo.tsx)
//     # ... edit src/Foo.tsx.edit-$id using your file tools ...
//     node .kanban/merge-write.js commit src/Foo.tsx $id
//
// WHY: if two agents both edit the same file, the second writer normally
// overwrites the first.  This script prevents that by using a 3-way merge
// (git merge-file) so both sets of changes are preserved.
'use strict';
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const cp   = require('child_process');
const cry  = require('crypto');

const [,, cmd, targetArg, sessionId] = process.argv;
if (!cmd || !targetArg) {
  process.stderr.write('Usage:\\n  node merge-write.js snapshot <file>\\n  node merge-write.js commit <file> <id>\\n');
  process.exit(1);
}

const absTarget = path.resolve(targetArg);
const lockFile  = absTarget + '.lock';
const STALE_TTL = 15_000;
const MAX_WAIT  = 8_000;

function acquireLock() {
  const deadline = Date.now() + MAX_WAIT;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(Date.now()), { flag: 'wx', encoding: 'utf8' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const ts = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
        if (!isNaN(ts) && Date.now() - ts > STALE_TTL) {
          try { fs.unlinkSync(lockFile); } catch {}
          continue;
        }
      } catch { continue; }
      if (Date.now() >= deadline) {
        process.stderr.write('[merge-write] Timeout acquiring lock for ' + targetArg + '\\n');
        process.exit(1);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function releaseLock() { try { fs.unlinkSync(lockFile); } catch {} }
function baseFile(id) { return path.join(os.tmpdir(), 'kanban-base-' + id); }
function editFile(id) { return absTarget + '.edit-' + id; }

// ── snapshot ─────────────────────────────────────────────────────────────────
if (cmd === 'snapshot') {
  const id = cry.randomUUID();
  let base = '';
  try { base = fs.readFileSync(absTarget, 'utf8'); } catch {}
  fs.writeFileSync(baseFile(id), base, 'utf8');
  fs.writeFileSync(editFile(id), base, 'utf8');
  process.stderr.write('[merge-write] Working copy: ' + path.relative(process.cwd(), editFile(id)) + '\\n');
  process.stdout.write(id + '\\n');
  process.exit(0);
}

// ── commit ────────────────────────────────────────────────────────────────────
if (cmd === 'commit') {
  if (!sessionId) { process.stderr.write('[merge-write] commit requires <id>\\n'); process.exit(1); }
  const ef = editFile(sessionId);
  const bf = baseFile(sessionId);
  let mine;
  try { mine = fs.readFileSync(ef, 'utf8'); }
  catch { process.stderr.write('[merge-write] Working copy not found: ' + ef + '\\n'); process.exit(1); }
  let base = '';
  try { base = fs.readFileSync(bf, 'utf8'); } catch {}
  acquireLock();
  let ok = false;
  try {
    let theirs = '';
    try { theirs = fs.readFileSync(absTarget, 'utf8'); } catch {}
    if (theirs === mine) {
      ok = true;
      process.stderr.write('[merge-write] Already up to date.\\n');
    } else if (theirs === base || theirs === '') {
      fs.writeFileSync(absTarget, mine, 'utf8');
      ok = true;
      process.stderr.write('[merge-write] Written (no concurrent changes).\\n');
    } else {
      const t  = Date.now();
      const tm = path.join(os.tmpdir(), 'kw-mine-'   + t);
      const tb = path.join(os.tmpdir(), 'kw-base-'   + t);
      const tt = path.join(os.tmpdir(), 'kw-theirs-' + t);
      fs.writeFileSync(tm, mine,   'utf8');
      fs.writeFileSync(tb, base,   'utf8');
      fs.writeFileSync(tt, theirs, 'utf8');
      let conflict = false;
      try {
        cp.execSync('git merge-file -L "mine" -L "base" -L "theirs" "' + tm + '" "' + tb + '" "' + tt + '"', { stdio: 'pipe' });
      } catch { conflict = true; }
      fs.writeFileSync(absTarget, fs.readFileSync(tm, 'utf8'), 'utf8');
      ok = true;
      try { fs.unlinkSync(tm); } catch {}
      try { fs.unlinkSync(tb); } catch {}
      try { fs.unlinkSync(tt); } catch {}
      if (conflict) process.stderr.write('[merge-write] Conflicts in ' + targetArg + ' — resolve markers then continue.\\n');
      else          process.stderr.write('[merge-write] Merged concurrent changes into ' + targetArg + '.\\n');
    }
  } finally {
    releaseLock();
    if (ok) {
      try { fs.unlinkSync(ef); } catch {}
      try { fs.unlinkSync(bf); } catch {}
    }
  }
  process.exit(0);
}

process.stderr.write('[merge-write] Unknown command: ' + cmd + '\\n');
process.exit(1);
`;

function parseTask(content: string, fallbackId: string): Task | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return null;
  const fm: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    fm[m[1]] = value;
  }
  const status = (STATUSES as string[]).includes(fm.status) ? (fm.status as TaskStatus) : 'todo';
  const type = (TYPES as string[]).includes(fm.type) ? (fm.type as TaskType) : 'task';
  const priority = (PRIORITIES as string[]).includes(fm.priority)
    ? (fm.priority as TaskPriority)
    : 'medium';
  const reviewState = (REVIEW_STATES as string[]).includes(fm.reviewState)
    ? (fm.reviewState as ReviewState)
    : '';
  const body = match[2].replace(/^\r?\n/, '');
  const resRe = /(^|\r?\n)## Resolution Track\r?\n([\s\S]*)$/;
  const resMatch = resRe.exec(body);
  let description = body;
  let resolutionTrack = '';
  if (resMatch) {
    description = body.slice(0, resMatch.index).replace(/\r?\n+$/, '');
    resolutionTrack = resMatch[2].replace(/^\r?\n/, '').replace(/\s+$/, '');
  }
  return {
    id: fm.id || fallbackId,
    title: fm.title || '(untitled)',
    type,
    status,
    priority,
    created: fm.created || new Date().toISOString(),
    updated: fm.updated || new Date().toISOString(),
    assignee: fm.assignee || '',
    model: fm.model || '',
    planModel: fm.planModel || '',
    planFile: fm.planFile || '',
    phase: fm.phase || '',
    sessionId: fm.sessionId || '',
    blockedBy: fm.blockedBy ? fm.blockedBy.split(',').map((s) => s.trim()).filter(Boolean) : [],
    description,
    resolutionTrack,
    prUrl: fm.prUrl || '',
    branchName: fm.branchName || '',
    reviewState,
    reviewSessionId: fm.reviewSessionId || '',
  };
}

function serializeTask(task: Task): string {
  return `---
id: ${task.id}
title: ${quote(task.title)}
type: ${task.type}
status: ${task.status}
priority: ${task.priority}
phase: ${task.phase}
model: ${task.model}
planModel: ${task.planModel || ''}
planFile: ${quote(task.planFile || '')}
sessionId: ${task.sessionId}
created: ${task.created}
updated: ${task.updated}
assignee: ${quote(task.assignee)}
blockedBy: ${quote(task.blockedBy.join(','))}
prUrl: ${quote(task.prUrl || '')}
branchName: ${quote(task.branchName || '')}
reviewState: ${task.reviewState || ''}
reviewSessionId: ${task.reviewSessionId || ''}
---

${task.description}${task.resolutionTrack && task.resolutionTrack.trim() ? `\n\n## Resolution Track\n\n${task.resolutionTrack.trim()}\n` : ''}`;
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
