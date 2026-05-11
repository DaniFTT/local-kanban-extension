import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

export interface WorktreeRecord {
  taskId: string;
  branch: string;
  worktreePath: string;
  baseBranch: string;
  prUrl?: string;
  created: string;
}

type WorktreeStore = { [taskId: string]: WorktreeRecord };

function storePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.kanban', 'worktrees.json');
}

async function readStore(workspaceRoot: string): Promise<WorktreeStore> {
  try {
    const raw = await fs.promises.readFile(storePath(workspaceRoot), 'utf-8');
    return JSON.parse(raw) as WorktreeStore;
  } catch {
    return {};
  }
}

async function writeStore(workspaceRoot: string, store: WorktreeStore): Promise<void> {
  await fs.promises.mkdir(path.join(workspaceRoot, '.kanban'), { recursive: true });
  await fs.promises.writeFile(storePath(workspaceRoot), JSON.stringify(store, null, 2) + '\n', 'utf-8');
}

export async function getWorktreeRecord(
  workspaceRoot: string,
  taskId: string,
): Promise<WorktreeRecord | undefined> {
  const store = await readStore(workspaceRoot);
  return store[taskId];
}

async function saveWorktreeRecord(workspaceRoot: string, record: WorktreeRecord): Promise<void> {
  const store = await readStore(workspaceRoot);
  store[record.taskId] = record;
  await writeStore(workspaceRoot, store);
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', () => resolve({ code: -1, stdout, stderr }));
    proc.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function sanitizeBranchSegment(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * Create a git worktree at `<workspace-parent>/<workspace-name>-<task-id>` on a
 * new branch `kanban/<task-id>` branched off the current default branch. Idempotent:
 * if a record already exists for this taskId AND the worktree path exists, returns
 * the existing record.
 */
export async function ensureWorktree(
  workspaceRoot: string,
  taskId: string,
  baseBranch: string,
): Promise<WorktreeRecord> {
  const existing = await getWorktreeRecord(workspaceRoot, taskId);
  if (existing && fs.existsSync(existing.worktreePath)) {
    return existing;
  }

  const parent = path.dirname(workspaceRoot);
  const repoName = path.basename(workspaceRoot);
  const taskSegment = sanitizeBranchSegment(taskId);
  const worktreePath = path.join(parent, `${repoName}-${taskSegment}`);
  const branch = `kanban/${taskSegment}`;

  // If branch already exists locally, check it out without -b; otherwise create it.
  const branchProbe = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], workspaceRoot);
  const branchExists = branchProbe.code === 0;

  const args = branchExists
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseBranch];

  const add = await run('git', args, workspaceRoot);
  if (add.code !== 0) {
    throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
  }

  const record: WorktreeRecord = {
    taskId,
    branch,
    worktreePath,
    baseBranch,
    created: new Date().toISOString(),
  };
  await saveWorktreeRecord(workspaceRoot, record);
  return record;
}

/**
 * Commit all changes in the worktree, push to origin, and open a PR via `gh`.
 * Records the PR URL back into worktrees.json. Returns the URL (or undefined if
 * any step failed — caller is responsible for surfacing the error).
 */
export async function commitPushAndOpenPR(
  workspaceRoot: string,
  taskId: string,
  title: string,
  body: string,
): Promise<{ prUrl?: string; error?: string }> {
  const record = await getWorktreeRecord(workspaceRoot, taskId);
  if (!record) {
    return { error: `no worktree recorded for ${taskId}` };
  }

  // Stage everything in the worktree.
  const add = await run('git', ['add', '-A'], record.worktreePath);
  if (add.code !== 0) return { error: `git add: ${add.stderr || add.stdout}` };

  // Skip commit if there's nothing staged.
  const diff = await run('git', ['diff', '--cached', '--quiet'], record.worktreePath);
  const hasStaged = diff.code !== 0; // exit 1 = staged changes exist; 0 = clean
  if (hasStaged) {
    const commit = await run('git', ['commit', '-m', title, '-m', body], record.worktreePath);
    if (commit.code !== 0) {
      return { error: `git commit: ${commit.stderr || commit.stdout}` };
    }
  }

  // Push (set upstream).
  const push = await run('git', ['push', '-u', 'origin', record.branch], record.worktreePath);
  if (push.code !== 0) return { error: `git push: ${push.stderr || push.stdout}` };

  // Check if a PR already exists for this branch.
  const existingPr = await run(
    'gh',
    ['pr', 'view', record.branch, '--json', 'url', '--jq', '.url'],
    record.worktreePath,
  );
  if (existingPr.code === 0 && existingPr.stdout.trim()) {
    const url = existingPr.stdout.trim();
    record.prUrl = url;
    await saveWorktreeRecord(workspaceRoot, record);
    return { prUrl: url };
  }

  // Create PR.
  const pr = await run(
    'gh',
    ['pr', 'create', '--base', record.baseBranch, '--head', record.branch, '--title', title, '--body', body],
    record.worktreePath,
  );
  if (pr.code !== 0) return { error: `gh pr create: ${pr.stderr || pr.stdout}` };

  // gh prints the PR URL on stdout.
  const url = pr.stdout.trim().split(/\s+/).pop() || undefined;
  if (url) {
    record.prUrl = url;
    await saveWorktreeRecord(workspaceRoot, record);
  }
  return { prUrl: url };
}
